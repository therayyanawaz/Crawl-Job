/**
 * src/providers/arbeitsagentur.ts
 *
 * Arbeitsagentur (Bundesagentur für Arbeit) jobs provider — hits the public
 * Jobsuche REST API (the same endpoint arbeitsagentur.de uses in its UI).
 * Ported from career-ops/providers/arbeitsagentur.mjs.
 *
 * This is an explicit-only provider (no detect()). Configure via:
 *
 *   - name: Arbeitsagentur — ML/KI Deutschland
 *     provider: arbeitsagentur
 *     arbeitsagentur:
 *       keywords: ["Machine Learning Engineer", "Data Scientist"]  # required
 *       wo: Berlin              # optional anchor city; omit for nationwide
 *       umkreis: 50             # km radius around `wo` (default 50)
 *       days: 30                # recency window in days (default 30)
 *       size: 100               # results per keyword (1–100, default 100)
 *       remoteNationwide: true  # also run a nationwide pass keeping remote-titled hits
 *
 * Features:
 *   - Keyword-based search with optional location radius
 *   - Two-pass fetch for remote roles flagged at far-away HQ
 *   - Internal dedup by refnr across keywords
 *   - SSRF-safe: API URL is hardcoded constant + redirect: 'error'
 */

import type { Job, Provider, ProviderEntry, ProviderContext } from './_types.js';

// ─── Constants ───────────────────────────────────────────────────────────────

const API_URL = 'https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc/v4/jobs';
const API_KEY = 'jobboerse-jobsuche'; // Public client key the arbeitsagentur.de UI uses
const DETAIL_BASE = 'https://www.arbeitsagentur.de/jobsuche/jobdetail/';
const REMOTE_RE = /(remote|homeoffice|home[\s-]?office|ortsunabh|deutschlandweit|bundesweit|100\s*%|full[\s-]?remote|fully remote)/i;

// ─── Config types ────────────────────────────────────────────────────────────

interface ArbeitsagenturConfig {
    keywords: string[];
    wo: string;
    umkreis: number;
    days: number;
    size: number;
    remoteNationwide: boolean;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Clamps a runtime integer into [min, max], falling back to `def` for NaN,
 * preventing pathological values from user config.
 */
function intInRange(val: unknown, def: number, min: number, max: number): number {
    const n = Number(val);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Reads and sanitizes the entry's `arbeitsagentur:` config block.
 */
function parseArbeitsagenturConfig(entry: ProviderEntry): ArbeitsagenturConfig {
    const cfg = (entry.arbeitsagentur as Record<string, unknown>) ?? {};
    const rawKeywords = Array.isArray(cfg.keywords)
        ? cfg.keywords.filter(k => typeof k === 'string' && k.trim()).map(k => k.trim())
        : [];

    return {
        keywords: rawKeywords,
        wo: typeof cfg.wo === 'string' ? cfg.wo.trim() : '',
        umkreis: intInRange(cfg.umkreis, 50, 0, 1000),
        days: intInRange(cfg.days, 30, 1, 1000),
        size: intInRange(cfg.size, 100, 1, 100),
        remoteNationwide: cfg.remoteNationwide === true,
    };
}

/**
 * Assembles a human-readable location from the API's `arbeitsort` object.
 * Most postings are in Germany; only a non-DE country is appended so the
 * downstream location_filter can act on it.
 */
function buildLocation(arbeitsort: Record<string, unknown> | null | undefined): string {
    if (!arbeitsort || typeof arbeitsort !== 'object') return '';
    const parts: string[] = [];
    if (typeof arbeitsort.ort === 'string') parts.push(arbeitsort.ort);
    if (typeof arbeitsort.region === 'string') parts.push(arbeitsort.region);
    const loc = parts.join(', ');
    const land = arbeitsort.land;
    if (typeof land === 'string' && !/deutschland|germany/i.test(land)) {
        return loc ? `${loc}, ${land}` : land;
    }
    return loc;
}

/**
 * Normalizes one raw Arbeitsagentur posting into a Job plus its `refnr`
 * (kept for dedup, stripped before the provider returns).
 */
function normalizeJob(job: Record<string, unknown>): Job & { refnr: string } | null {
    const refnr = job?.refnr;
    const title = String(job?.titel ?? '').trim();
    if (!refnr || !title) return null;

    return {
        title,
        url: DETAIL_BASE + encodeURIComponent(String(refnr)),
        sourceJobId: String(refnr),
        company: String(job?.arbeitgeber ?? '').trim(),
        location: buildLocation(job?.arbeitsort as Record<string, unknown> | undefined),
        refnr: String(refnr),
        source: 'arbeitsagentur',
    } as Job & { refnr: string };
}

// ─── Provider ────────────────────────────────────────────────────────────────

const provider: Provider = {
    id: 'arbeitsagentur',

    async fetch(entry: ProviderEntry, ctx: ProviderContext): Promise<Job[]> {
        const { keywords, wo, umkreis, days, size, remoteNationwide } =
            parseArbeitsagenturConfig(entry);

        if (!keywords.length) {
            throw new Error(
                `arbeitsagentur: entry "${entry.name || '(unnamed)'}" has no arbeitsagentur.keywords[]`
            );
        }

        const fetchKeyword = async (was: string, extra: Record<string, string> = {}) => {
            const params = new URLSearchParams({
                was,
                size: String(size),
                page: '1',
                angebotsart: '1', // 1 = ARBEIT (employment; excludes Ausbildung/Selbständigkeit)
                veroeffentlichtseit: String(days),
                ...extra,
            });

            const json = await ctx.fetchJson(`${API_URL}?${params.toString()}`, {
                headers: { 'X-API-Key': API_KEY, accept: 'application/json' },
                redirect: 'error',
                timeoutMs: 12_000,
            } as any);

            return Array.isArray(json?.stellenangebote) ? json.stellenangebote : [];
        };

        const byRef = new Map<string, Job & { refnr: string }>();
        const errors: string[] = [];
        let succeeded = 0; // keywords whose primary pass successfully completed

        for (const kw of keywords) {
            let primary: Record<string, unknown>[];
            try {
                // Pass A: commutable radius around `wo`, or a single nationwide pass
                primary = wo
                    ? await fetchKeyword(kw, { wo, umkreis: String(umkreis) })
                    : await fetchKeyword(kw);
                succeeded++;
            } catch (err: any) {
                errors.push(`"${kw}": ${(err?.message as string) ?? String(err)}`);
                continue;
            }

            // Pass B (optional): nationwide, keep only explicitly remote-titled hits
            // (captures remote roles hosted at a far HQ). Failure must NOT discard
            // the primary results already fetched above.
            let wide: Record<string, unknown>[] = [];
            if (wo && remoteNationwide) {
                try {
                    wide = (await fetchKeyword(kw)).filter((j: Record<string, unknown>) =>
                        REMOTE_RE.test(String(j?.titel ?? ''))
                    );
                } catch (err: any) {
                    errors.push(
                        `"${kw}" (remote pass): ${(err?.message as string) ?? String(err)}`
                    );
                }
            }

            for (const raw of [...primary, ...wide]) {
                const job = normalizeJob(raw);
                if (job && !byRef.has(job.refnr)) {
                    byRef.set(job.refnr, job);
                }
            }
        }

        // Total outage = every primary request failed. A keyword that answered with
        // zero results is not an outage, so key off the success count, not the
        // deduped result size — otherwise a legitimately-empty search throws.
        if (succeeded === 0 && errors.length) {
            throw new Error(
                `arbeitsagentur: all ${keywords.length} keyword request(s) failed — ${errors[0]}`
            );
        }

        // Strip refnr before returning — it's only used for internal dedup
        return [...byRef.values()].map(({ refnr: _refnr, ...job }) => job);
    },
};

export default provider;
