/**
 * src/utils/followupCadence.ts
 *
 * Follow-up Cadence Tracker — application timing and follow-up scheduling.
 * Ported from career-ops/followup-cadence.mjs.
 *
 * Parses applications.md + follow-ups.md, calculates follow-up cadence
 * for active applications, extracts contacts, and flags overdue entries.
 *
 * Commands:
 *   tracker cadence                    JSON to stdout
 *   tracker cadence --summary          Human-readable dashboard
 *   tracker cadence --overdue-only     Only urgent/overdue entries
 *   tracker cadence --applied-days 10  Override applied_first cadence
 *
 * Environment:
 *   CRAWL_JOB_TRACKER      — path to applications.md
 *   CRAWL_JOB_FOLLOWUPS    — path to follow-ups.md
 *   CRAWL_JOB_TRACKER_DIR  — project root for template/profile lookups
 */

import { clampDueDate, resolveDueDate, summarizeSources, type DueDateResolution, type DueDateSource } from './dueDatePolicy.js';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import * as yaml from 'js-yaml';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const APPS_FILE = process.env.CRAWL_JOB_TRACKER || resolve(PROJECT_ROOT, 'data', 'applications.md');
const FOLLOWUPS_FILE = process.env.CRAWL_JOB_FOLLOWUPS || resolve(PROJECT_ROOT, 'data', 'follow-ups.md');
const PROFILE_FILE = resolve(PROJECT_ROOT, 'config', 'profile.yml');

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TrackerEntry {
    num: number;
    date: string;
    company: string;
    role: string;
    score: string;
    status: string;
    pdf: string;
    report: string;
    notes: string;
    statusEvents?: { status: string; date: string }[];
}

export interface FollowupEntry {
    num: number;
    appNum: number;
    date: string;
    company: string;
    role: string;
    channel: string;
    contact: string;
    notes: string;
}

export interface ContactInfo {
    email: string;
    name: string | null;
}

export interface CadenceConfig {
    applied_first: number;
    applied_subsequent: number;
    applied_max_followups: number;
    responded_initial: number;
    responded_subsequent: number;
    interview_thankyou: number;
}

export interface CadenceEntry {
    num: number;
    date: string;
    appliedDate: string;
    company: string;
    role: string;
    status: string;
    score: string;
    notes: string;
    reportPath: string | null;
    contacts: ContactInfo[];
    daysSinceApplication: number;
    daysSinceLastFollowup: number | null;
    followupCount: number;
    urgency: 'urgent' | 'overdue' | 'waiting' | 'cold';
    nextFollowupDate: string | null;
    daysUntilNext: number | null;
    /** Which evidence the deadline was computed from (W34). */
    dueDateSource: DueDateSource | null;
    /** Set when the evidence disagrees with the tracker row. */
    dueDateEvidence: string | null;
}

export interface CadenceResult {
    metadata: {
        analysisDate: string;
        totalTracked: number;
        actionable: number;
        overdue: number;
        urgent: number;
        cold: number;
        waiting: number;
        dueDateSources: Record<DueDateSource | 'none', number>;
    };
    entries: CadenceEntry[];
    cadenceConfig: CadenceConfig;
}

// ─── Cadence config ──────────────────────────────────────────────────────────

export const DEFAULT_CADENCE: CadenceConfig = {
    applied_first: 7,
    applied_subsequent: 7,
    applied_max_followups: 2,
    responded_initial: 1,
    responded_subsequent: 3,
    interview_thankyou: 1,
};

const PROFILE_CADENCE_KEYS: Record<string, keyof CadenceConfig> = {
    applied_first_days: 'applied_first',
    applied_subsequent_days: 'applied_subsequent',
    applied_max_followups: 'applied_max_followups',
    responded_initial_days: 'responded_initial',
    responded_subsequent_days: 'responded_subsequent',
    interview_thankyou_days: 'interview_thankyou',
};

function positiveInteger(value: unknown): number | null {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function loadProfileCadence(profilePath: string = PROFILE_FILE): Partial<CadenceConfig> {
    if (!profilePath || !existsSync(profilePath)) return {};
    let raw: Record<string, unknown>;
    try {
        const source = readFileSync(profilePath, 'utf-8');
        // js-yaml v5 throws on empty input; an empty profile has no cadence.
        raw = (source.trim() ? yaml.load(source) : {}) as Record<string, unknown>;     } catch {
        return {};
    }
    const source = (raw.followup_cadence as Record<string, unknown>) || {};
    const cadence: Partial<CadenceConfig> = {};
    for (const [profileKey, cadenceKey] of Object.entries(PROFILE_CADENCE_KEYS)) {
        const parsed = positiveInteger(source[profileKey]);
        if (parsed !== null) cadence[cadenceKey] = parsed;
    }
    return cadence;
}

export function resolveCadenceConfig(options: { profilePath?: string; appliedDays?: string | number | null } = {}): CadenceConfig {
    const cadence: CadenceConfig = { ...DEFAULT_CADENCE, ...loadProfileCadence(options.profilePath) };
    const cliApplied = positiveInteger(options.appliedDays ?? null);
    if (cliApplied !== null) cadence.applied_first = cliApplied;
    return cadence;
}

// ─── Status normalization ─────────────────────────────────────────────────────

const ALIASES: Record<string, string> = {
    'evaluada': 'evaluated', 'condicional': 'evaluated', 'hold': 'evaluated',
    'evaluar': 'evaluated', 'verificar': 'evaluated',
    'aplicado': 'applied', 'enviada': 'applied', 'aplicada': 'applied',
    'applied': 'applied', 'sent': 'applied',
    'respondido': 'responded',
    'entrevista': 'interview',
    'oferta': 'offer',
    'rechazado': 'rejected', 'rechazada': 'rejected',
    'descartado': 'discarded', 'descartada': 'discarded',
    'cerrada': 'discarded', 'cancelada': 'discarded',
    'no aplicar': 'skip', 'no_aplicar': 'skip', 'monitor': 'skip', 'geo blocker': 'skip',
};

const ACTIONABLE_STATUSES = ['applied', 'responded', 'interview'];

export function normalizeStatus(raw: string | null | undefined): string {
    if (!raw) return '';
    const clean = String(raw).replace(/\*\*/g, '').trim().toLowerCase()
        .replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '').trim();
    return ALIASES[clean] || clean;
}

// ─── Date helpers ─────────────────────────────────────────────────────────────

function today(): Date {
    return new Date(new Date().toISOString().split('T')[0]);
}

export function parseDate(dateStr: string | null | undefined): Date | null {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) return null;
    return new Date(String(dateStr).trim());
}

export function parseAppliedDate(notes: string | null | undefined): string | null {
    if (!notes) return null;
    const m = String(notes).match(/\bapplied\s+(\d{4}-\d{2}-\d{2})/i);
    return m ? m[1] : null;
}

export function daysBetween(d1: Date, d2: Date): number {
    return Math.floor((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24));
}

export function addDays(date: Date, days: number): string {
    const result = new Date(date);
    result.setUTCDate(result.getUTCDate() + days);
    return result.toISOString().split('T')[0];
}

// ─── Parse applications.md ───────────────────────────────────────────────────

function parseTracker(): TrackerEntry[] {
    if (!existsSync(APPS_FILE)) return [];
    const content = readFileSync(APPS_FILE, 'utf-8');
    const entries: TrackerEntry[] = [];
    for (const line of content.split('\n')) {
        if (!line.startsWith('|')) continue;
        const parts = line.split('|').map(s => s.trim());
        if (parts.length < 9) continue;
        const num = parseInt(parts[1], 10);
        if (isNaN(num)) continue;
        entries.push({
            num, date: parts[2], company: parts[3], role: parts[4],
            score: parts[5], status: parts[6], pdf: parts[7], report: parts[8],
            notes: parts[9] || '',
        });
    }
    return entries;
}

// ─── Parse follow-ups.md ─────────────────────────────────────────────────────

function parseFollowups(): FollowupEntry[] {
    if (!existsSync(FOLLOWUPS_FILE)) return [];
    const content = readFileSync(FOLLOWUPS_FILE, 'utf-8');
    const entries: FollowupEntry[] = [];
    for (const line of content.split('\n')) {
        if (!line.startsWith('|')) continue;
        const parts = line.split('|').map(s => s.trim());
        if (parts.length < 8) continue;
        const num = parseInt(parts[1], 10);
        if (isNaN(num)) continue;
        entries.push({
            num,
            appNum: parseInt(parts[2], 10),
            date: parts[3],
            company: parts[4],
            role: parts[5],
            channel: parts[6],
            contact: parts[7],
            notes: parts[8] || '',
        });
    }
    return entries;
}

// ─── Extract contacts from notes ──────────────────────────────────────────────

function extractContacts(notes: string | null | undefined): ContactInfo[] {
    if (!notes) return [];
    const contacts: ContactInfo[] = [];
    const emailRegex = /[\w.-]+@[\w.-]+\.\w+/g;
    const emails = String(notes).match(emailRegex) || [];
    for (const email of emails) {
        let name: string | null = null;
        const beforeEmail = String(notes).substring(0, String(notes).indexOf(email));
        const nameMatch = beforeEmail.match(/(?:Emailed|emailed|contact[::\s]+|to\s+)([A-Z][a-z]+ ?[A-Z]?[a-z]*)\s*(?:at|@|$)/i);
        if (nameMatch) name = nameMatch[1].trim();
        contacts.push({ email, name });
    }
    return contacts;
}

// ─── Resolve report path ──────────────────────────────────────────────────────

function resolveReportPath(reportField: string | null | undefined): string | null {
    if (!reportField) return null;
    const match = String(reportField).match(/\]\(([^)]+)\)/);
    if (!match) return null;
    const fullPath = join(dirname(APPS_FILE), match[1]);
    return existsSync(fullPath) ? match[1] : null;
}

// ─── Compute urgency ─────────────────────────────────────────────────────────

export function computeUrgency(
    status: string,
    daysSinceApp: number,
    daysSinceLastFollowup: number | null,
    followupCount: number,
    cadence: CadenceConfig,
): 'urgent' | 'overdue' | 'waiting' | 'cold' {
    if (status === 'applied') {
        if (followupCount >= cadence.applied_max_followups) return 'cold';
        if (followupCount === 0 && daysSinceApp >= cadence.applied_first) return 'overdue';
        if (followupCount > 0 && daysSinceLastFollowup !== null && daysSinceLastFollowup >= cadence.applied_subsequent) return 'overdue';
        return 'waiting';
    }
    if (status === 'responded') {
        if (daysSinceApp < cadence.responded_initial) return 'urgent';
        if (daysSinceApp >= cadence.responded_subsequent) return 'overdue';
        return 'waiting';
    }
    if (status === 'interview') {
        if (daysSinceApp >= cadence.interview_thankyou) return 'overdue';
        return 'waiting';
    }
    return 'waiting';
}

// ─── Compute next follow-up date ──────────────────────────────────────────────

export function computeNextFollowupDate(
    status: string,
    appDate: string,
    lastFollowupDate: string | null,
    followupCount: number,
    cadence: CadenceConfig,
): string | null {
    if (status === 'applied') {
        if (followupCount >= cadence.applied_max_followups) return null; // cold
        if (followupCount === 0) return addDays(parseDate(appDate)!, cadence.applied_first);
        if (lastFollowupDate) return addDays(parseDate(lastFollowupDate)!, cadence.applied_subsequent);
        return addDays(parseDate(appDate)!, cadence.applied_first);
    }
    if (status === 'responded') {
        if (lastFollowupDate) return addDays(parseDate(lastFollowupDate)!, cadence.responded_subsequent);
        return addDays(parseDate(appDate)!, cadence.responded_subsequent);
    }
    if (status === 'interview') {
        return addDays(parseDate(appDate)!, cadence.interview_thankyou);
    }
    return null;
}

// ─── Main analysis ────────────────────────────────────────────────────────────

export function analyzeCadence(options: { profilePath?: string; appliedDays?: string | number | null } = {}): CadenceResult {
    const apps = parseTracker();
    if (apps.length === 0) {
        return {
            metadata: {
                analysisDate: today().toISOString().split('T')[0],
                totalTracked: 0,
                actionable: 0,
                overdue: 0,
                urgent: 0,
                cold: 0,
                waiting: 0,
                dueDateSources: { note: 0, 'status-event': 0, 'tracker-row': 0, none: 0 },
            },
            entries: [],
            cadenceConfig: resolveCadenceConfig(options),
        };
    }

    const followups = parseFollowups();
    const cadence = resolveCadenceConfig(options);

    // Group follow-ups by app number
    const followupsByApp = new Map<number, FollowupEntry[]>();
    for (const fu of followups) {
        if (!followupsByApp.has(fu.appNum)) followupsByApp.set(fu.appNum, []);
        followupsByApp.get(fu.appNum)!.push(fu);
    }

    const now = today();
    const entries: CadenceEntry[] = [];
    const dueDateEvidence: DueDateResolution[] = [];

    for (const app of apps) {
        const normalized = normalizeStatus(app.status);
        if (!ACTIONABLE_STATUSES.includes(normalized)) continue;

        // W34: one due-date policy — recorded application evidence first, the
        // tracker row only as a last resort.
        const resolution = resolveDueDate(
            { date: app.date, notes: app.notes, statusEvents: app.statusEvents ?? [] },
            (status) => ACTIONABLE_STATUSES.includes(normalizeStatus(status)),
        );
        const appliedDate = resolution.appliedDate;
        const appDate = appliedDate ? parseDate(appliedDate) : null;
        if (!appDate || !appliedDate) continue;
        dueDateEvidence.push(resolution);

        const daysSinceApp = daysBetween(appDate, now);
        const appFollowups = followupsByApp.get(app.num) || [];
        const followupCount = appFollowups.length;

        // Find most recent follow-up
        let lastFollowupDate: string | null = null;
        let daysSinceLastFollowup: number | null = null;
        if (appFollowups.length > 0) {
            const sorted = [...appFollowups].sort((a, b) => (a.date > b.date ? -1 : 1));
            lastFollowupDate = sorted[0].date;
            const lastDate = parseDate(lastFollowupDate);
            if (lastDate) daysSinceLastFollowup = daysBetween(lastDate, now);
        }

        const urgency = computeUrgency(normalized, daysSinceApp, daysSinceLastFollowup, followupCount, cadence);
        const nextFollowupDate = clampDueDate(
            computeNextFollowupDate(normalized, appliedDate, lastFollowupDate, followupCount, cadence),
            appliedDate,
        );
        const nextDate = nextFollowupDate ? parseDate(nextFollowupDate) : null;
        const daysUntilNext = nextDate ? daysBetween(now, nextDate) : null;

        const contacts = extractContacts(app.notes);
        const reportPath = resolveReportPath(app.report);

        entries.push({
            num: app.num,
            date: app.date,
            appliedDate,
            company: app.company,
            role: app.role,
            status: normalized,
            score: app.score,
            notes: app.notes,
            reportPath,
            contacts,
            daysSinceApplication: daysSinceApp,
            daysSinceLastFollowup,
            followupCount,
            urgency,
            nextFollowupDate,
            daysUntilNext,
            dueDateSource: resolution.source,
            dueDateEvidence: resolution.evidenceNote,
        });
    }

    // Sort by urgency priority: urgent > overdue > waiting > cold
    const urgencyOrder: Record<string, number> = { urgent: 0, overdue: 1, waiting: 2, cold: 3 };
    entries.sort((a, b) => (urgencyOrder[a.urgency] ?? 9) - (urgencyOrder[b.urgency] ?? 9));

    return {
        metadata: {
            analysisDate: now.toISOString().split('T')[0],
            totalTracked: apps.length,
            actionable: entries.length,
            overdue: entries.filter(e => e.urgency === 'overdue').length,
            urgent: entries.filter(e => e.urgency === 'urgent').length,
            cold: entries.filter(e => e.urgency === 'cold').length,
            waiting: entries.filter(e => e.urgency === 'waiting').length,
            dueDateSources: summarizeSources(dueDateEvidence),
        },
        entries,
        cadenceConfig: cadence,
    };
}

// ─── Summary dashboard ────────────────────────────────────────────────────────

export function printSummary(result: CadenceResult): void {
    const { metadata, entries } = result;

    if (metadata.totalTracked === 0) {
        console.log(`\n  No applications found in tracker.\n`);
        return;
    }

    console.log(`\n${'='.repeat(70)}`);
    console.log(`  Follow-up Cadence Dashboard — ${metadata.analysisDate}`);
    console.log(`  ${metadata.totalTracked} total applications, ${metadata.actionable} actionable`);
    console.log(`${'='.repeat(70)}\n`);

    if (entries.length === 0) {
        console.log('  No active applications to track. Apply to some roles first.\n');
        return;
    }

    // Status summary
    console.log(`  ${metadata.urgent} urgent | ${metadata.overdue} overdue | ${metadata.waiting} waiting | ${metadata.cold} cold\n`);

    // Table header
    console.log('  ' + '#'.padEnd(5) + 'Company'.padEnd(16) + 'Status'.padEnd(12) + 'Days'.padEnd(6) + 'F/U'.padEnd(5) + 'Next'.padEnd(13) + 'Urgency'.padEnd(10) + 'Contact');
    console.log('  ' + '-'.repeat(80));

    const urgencyIcon: Record<string, string> = { urgent: 'URGENT', overdue: 'OVERDUE', waiting: 'waiting', cold: 'COLD' };

    for (const e of entries) {
        const urgLabel = urgencyIcon[e.urgency] || e.urgency;
        const nextStr = e.nextFollowupDate || '-';
        const contactStr = e.contacts.length > 0 ? e.contacts[0].email : '-';
        console.log(
            '  ' +
            String(e.num).padEnd(5) +
            e.company.substring(0, 15).padEnd(16) +
            e.status.padEnd(12) +
            String(e.daysSinceApplication).padEnd(6) +
            String(e.followupCount).padEnd(5) +
            nextStr.padEnd(13) +
            urgLabel.padEnd(10) +
            contactStr
        );
    }

    console.log('');
}

// ─── CLI entry point (called from pipeline.ts) ────────────────────────────────

export async function cadenceTracker(args: string[] = []): Promise<void> {
    const summaryMode = args.includes('--summary');
    const overdueOnly = args.includes('--overdue-only');

    const appliedDaysIdx = args.indexOf('--applied-days');
    const appliedDays = appliedDaysIdx !== -1 ? args[appliedDaysIdx + 1] : null;

    const result = analyzeCadence({ appliedDays });

    if (result.metadata.totalTracked === 0) {
        console.error('No applications found in tracker.');
        process.exit(0);
    }

    const filtered = overdueOnly
        ? { ...result, entries: result.entries.filter(e => e.urgency === 'overdue' || e.urgency === 'urgent') }
        : result;

    if (summaryMode) {
        printSummary(filtered);
    } else {
        console.log(JSON.stringify(filtered, null, 2));
    }
}
