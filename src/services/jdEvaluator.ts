/**
 * src/services/jdEvaluator.ts
 *
 * LLM-powered Job Description evaluator — the core of the career-ops pipeline.
 *
 * Evaluates a job posting against the candidate's profile using a structured
 * A–G scoring methodology. LLM-agnostic: works with any provider configured
 * through Crawl-Job's model-select system (Gemini, OpenAI, Anthropic, Ollama,
 * Groq, etc.).
 *
 * Commands:
 *   tracker evaluate "<JD text>"
 *   tracker evaluate --file ./jds/my-job.txt
 *   tracker evaluate --model gemini-2.5-flash "<JD text>"
 *   tracker evaluate --no-save
 *
 * Environment:
 *   CRAWL_JOB_TRACKER_DIR       — project root for config/profile.yml lookup
 *   CRAWL_JOB_CV_FILE           — path to cv.md (optional, default: cv.md)
 *   CRAWL_JOB_EVAL_MODEL        — override the LLM model ID
 *   GEMINI_API_KEY / others     — API key per the model-select provider
 *
 * Output:
 *   - Evaluation report saved to reports/{num}-{company}-{date}.md
 *   - Tracker addition saved to batch/tracker-additions/{num}-{company}.tsv
 *   - Automatically merged into applications.md via merge-tracker
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { loadLLMConfig, type LLMProviderConfig } from '../utils/modelSelectBridge.js';
import * as yaml from 'js-yaml';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const PROFILE_FILE = resolve(PROJECT_ROOT, 'config', 'profile.yml');
const CV_FILE = process.env.CRAWL_JOB_CV_FILE || resolve(PROJECT_ROOT, 'cv.md');
const REPORTS_DIR = resolve(PROJECT_ROOT, 'reports');
const TRACKER_ADDITIONS_DIR = resolve(PROJECT_ROOT, 'batch', 'tracker-additions');

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ScoreSummary {
    company: string;
    role: string;
    score: number;
    archetype: string;
    legitimacy: 'High Confidence' | 'Proceed with Caution' | 'Suspicious';
}

export interface EvaluateOptions {
    modelName?: string;
    saveReport?: boolean;
    noMerge?: boolean;
}

export interface EvaluateResult {
    evaluationText: string;
    summary: ScoreSummary;
    reportFile: string | null;
    trackerFile: string | null;
}

// ─── Profile / CV loading ────────────────────────────────────────────────────

function readOptional(path: string, label: string): string {
    if (!existsSync(path)) {
        console.warn(`⚠️   ${label} not found at: ${path}`);
        return '';
    }
    return readFileSync(path, 'utf-8').trim();
}

interface CandidateProfile {
    name: string;
    email: string;
    phone: string;
    location: string;
    linkedin: string;
    portfolio: string;
    github: string;
    targetRoles: string[];
    compensation: string;
    narrative: string;
}

function loadProfile(): CandidateProfile {
    const profile: CandidateProfile = {
        name: '',
        email: '',
        phone: '',
        location: '',
        linkedin: '',
        portfolio: '',
        github: '',
        targetRoles: [],
        compensation: '',
        narrative: '',
    };

    // Read config/profile.yml
    if (existsSync(PROFILE_FILE)) {
        try {
            const raw = yaml.load(readFileSync(PROFILE_FILE, 'utf-8')) as Record<string, unknown> || {};
            const candidate = (raw.candidate as Record<string, unknown>) || {};
            const targetRoles = raw.target_roles as string[] || [];
            const comp = raw.compensation as Record<string, unknown> || {};
            const loc = raw.location as Record<string, unknown> || {};

            profile.name = String(candidate.name || '');
            profile.email = String(candidate.email || '');
            profile.phone = String(candidate.phone || '');
            profile.location = String(loc.current_city || loc.location || '');
            profile.linkedin = String(candidate.linkedin || '');
            profile.portfolio = String(candidate.portfolio || '');
            profile.github = String(candidate.github || '');
            profile.targetRoles = targetRoles;

            const compRange = comp.target_range as Record<string, unknown> || {};
            const min = compRange.min;
            const max = compRange.max;
            const currency = String(comp.currency || 'USD');
            if (min || max) profile.compensation = `${currency} ${min || '?'} – ${max || '?'}`;
        } catch (err) {
            console.warn(`⚠️  Could not parse profile.yml: ${(err as Error).message}`);
        }
    }

    // Read cv.md for the full resume
    const cvText = readOptional(CV_FILE, 'cv.md');
    if (cvText) profile.narrative = cvText;

    return profile;
}

// ─── Evaluation prompt builder ───────────────────────────────────────────────

function buildSystemPrompt(profile: CandidateProfile): string {
    const profileSection = [
        profile.name ? `Name: ${profile.name}` : '',
        profile.email ? `Email: ${profile.email}` : '',
        profile.phone ? `Phone: ${profile.phone}` : '',
        profile.location ? `Location: ${profile.location}` : '',
        profile.linkedin ? `LinkedIn: ${profile.linkedin}` : '',
        profile.portfolio ? `Portfolio: ${profile.portfolio}` : '',
        profile.github ? `GitHub: ${profile.github}` : '',
        profile.targetRoles.length > 0 ? `Target roles: ${profile.targetRoles.join(', ')}` : '',
        profile.compensation ? `Compensation target: ${profile.compensation}` : '',
    ].filter(Boolean).join('\n');

    const cvSection = profile.narrative || '[No CV provided. Rely on profile.yml fields above.]';

    return `You are an expert job search strategist and career advisor. Evaluate the provided Job Description against the candidate's profile using the structured A–G methodology below.

══════════════════════════════════════════════════════════════════
CANDIDATE PROFILE
══════════════════════════════════════════════════════════════════
${profileSection}

CANDIDATE RESUME / BACKGROUND:
${cvSection}

══════════════════════════════════════════════════════════════════
EVALUATION METHODOLOGY — Complete ALL blocks A through G
══════════════════════════════════════════════════════════════════

First, detect the PRIMARY ARCHETYPE from these categories:
- FDE (Founding / Early-Stage Engineer): High ownership, small team, full-stack generalist
- SA (Staff+ / Architect): IC leadership, large-scale systems, cross-team influence
- PM (Technical AI PM): AI/ML product management, strategy, stakeholder management
- LLMOps: LLM infrastructure, prompt engineering, RAG pipelines, model serving
- Agentic / Automation: AI agents, workflow automation, tool-building
- Transformation: Organizational change, platform migrations, modernization

Then generate Blocks A through G:

### Block A — Role Summary
Provide structured overview: domain, function, seniority (Junior/Mid/Senior/Staff/Principal), team size context, reporting structure (if inferable), and a 2–3 sentence summary of what the role actually does day-to-day.

### Block B — Match with CV
For each major requirement in the JD, map it to specific experience in the candidate's CV:
- ✅ Strong match: specific project, tech stack, or outcome
- ⚠️ Partial match: adjacent experience that can be positioned
- ❌ Gap: no direct experience — propose a mitigation strategy
Include an overall fit percentage estimate.

### Block C — Level and Strategy
Analyze the seniority level and propose a positioning strategy:
- Does the candidate meet, exceed, or fall short of the expected level?
- What narrative positions the candidate best for THIS specific role?
- If under-leveled, what growth angle to pitch? If over-leveled, what strategic value to emphasize?

### Block D — Compensation & Demand
Provide salary range estimates based on the role, seniority, location, and market:
- Estimated base salary range
- Total compensation range (including equity/bonus if applicable)
- Market demand signals (hot, neutral, cold)
- Note: these are estimates based on training data

### Block E — Customization Plan
Top 3–5 specific changes to make to the CV and/or LinkedIn profile to align with this role:
- Which projects to emphasize
- Which keywords to add
- What to de-emphasize or remove

### Block F — Interview Plan
Outline 6–10 STAR+R stories (Situation, Task, Action, Result + Reflection) aligned with the archetype and the role's key requirements. Each story should include:
- What signal it demonstrates
- Which JD requirement it addresses

### Block G — Posting Legitimacy
Assess whether the posting is a real, active opening:
- High Confidence: Fresh posting (< 30 days), detailed description, named company, specific requirements
- Proceed with Caution: Vague description, very broad requirements, unusual email domain, repost
- Suspicious: "Too good to be true" compensation, no company details, solicits payment, generic language

══════════════════════════════════════════════════════════════════
OUTPUT FORMAT RULES
══════════════════════════════════════════════════════════════════
1. Generate all Blocks A through G in full, in English (unless the JD is in another language).
2. At the very end, include a machine-readable summary block in EXACTLY this format:

---SCORE_SUMMARY---
COMPANY: <company name>
ROLE: <role title>
SCORE: <global score as decimal, e.g. 3.8>
ARCHETYPE: <detected archetype>
LEGITIMACY: <High Confidence | Proceed with Caution | Suspicious>
---END_SUMMARY---

The SCORE must be 0–5 based on: CV match, North Star alignment, compensation fit, cultural signals, red flags.`;
}

function buildUserPrompt(jdText: string): string {
    return `JOB DESCRIPTION TO EVALUATE:\n\n${jdText}`;
}

// ─── Output validation ───────────────────────────────────────────────────────

export function validateEvaluationShape(text: string): void {
    const issues: string[] = [];

    const requiredBlocks: Array<[string, RegExp]> = [
        ['A', /(?:^|\n)#{1,3}\s*(?:A[).:-]?|Block A\b)/im],
        ['B', /(?:^|\n)#{1,3}\s*(?:B[).:-]?|Block B\b)/im],
        ['C', /(?:^|\n)#{1,3}\s*(?:C[).:-]?|Block C\b)/im],
        ['D', /(?:^|\n)#{1,3}\s*(?:D[).:-]?|Block D\b)/im],
        ['E', /(?:^|\n)#{1,3}\s*(?:E[).:-]?|Block E\b)/im],
        ['F', /(?:^|\n)#{1,3}\s*(?:F[).:-]?|Block F\b)/im],
        ['G', /(?:^|\n)#{1,3}\s*(?:G[).:-]?|Block G\b)/im],
    ];

    for (const [label, pattern] of requiredBlocks) {
        if (!pattern.test(text)) issues.push(`missing Block ${label}`);
    }

    const summary = text.match(/---SCORE_SUMMARY---\s*([\s\S]*?)---END_SUMMARY---/);
    if (!summary) {
        issues.push('missing SCORE_SUMMARY block');
    } else {
        const block = summary[1];
        for (const key of ['COMPANY', 'ROLE', 'ARCHETYPE', 'LEGITIMACY']) {
            const field = block.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'mi'));
            const value = field?.[1]?.trim() ?? '';
            if (!value || (key !== 'COMPANY' && value.toLowerCase() === 'unknown')) {
                issues.push(`SCORE_SUMMARY ${key} is required`);
            }
        }

        const score = block.match(/^\s*SCORE:\s*([0-9]+(?:\.[0-9]+)?)/mi);
        const scoreValue = score ? Number(score[1]) : NaN;
        if (!Number.isFinite(scoreValue) || scoreValue < 0 || scoreValue > 5) {
            issues.push('SCORE_SUMMARY score must be a number between 0 and 5');
        }
    }

    if (issues.length > 0) {
        throw new Error(`LLM returned an invalid evaluation report: ${issues.join('; ')}`);
    }
}

export function parseScoreSummary(text: string): ScoreSummary {
    const summary = text.match(/---SCORE_SUMMARY---\s*([\s\S]*?)---END_SUMMARY---/);
    if (!summary) throw new Error('No SCORE_SUMMARY found in evaluation text');

    const block = summary[1];
    const extract = (key: string): string => {
        const prefix = `${key}:`;
        for (const line of block.split('\n')) {
            const trimmed = line.trimStart();
            if (trimmed.startsWith(prefix)) {
                return trimmed.slice(prefix.length).trim();
            }
        }
        return 'unknown';
    };

    const scoreStr = extract('SCORE');
    const score = parseFloat(scoreStr);
    const legitimacy = extract('LEGITIMACY') as ScoreSummary['legitimacy'];

    return {
        company: extract('COMPANY'),
        role: extract('ROLE'),
        score: Number.isFinite(score) ? score : 0,
        archetype: extract('ARCHETYPE'),
        legitimacy: ['High Confidence', 'Proceed with Caution', 'Suspicious'].includes(legitimacy)
            ? legitimacy
            : 'Proceed with Caution',
    };
}

// ─── Saving helpers ──────────────────────────────────────────────────────────

function slugify(value: string): string {
    return String(value || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'unknown';
}

function tsvSafe(value: string | number | null | undefined): string {
    return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

function nextReportNumber(): string {
    // Atomic reservation using O_CREAT|O_EXCL sentinel to prevent race
    // conditions when parallel workers compute max()+1 independently.
    // Directly inlined here (sync context) rather than async-importing
    // the reportNumReserver module.
    const pad = (n: number) => String(n).padStart(3, '0');

    if (!existsSync(REPORTS_DIR)) mkdirSync(REPORTS_DIR, { recursive: true });

    // Get current max slot
    const files = readdirSync(REPORTS_DIR);
    let max = 0;
    for (const name of files) {
        const m = name.match(/^(\d{3})-/);
        if (m) max = Math.max(max, parseInt(m[1], 10));
    }

    // Try slots starting from max+1. flag:'wx' is the authoritative guard —
    // no need for a secondary exists check.
    let candidate = max + 1;
    for (let tries = 0; tries < 10; tries++) {
        const sentinel = join(REPORTS_DIR, `${pad(candidate)}-RESERVED.md`);
        try {
            writeFileSync(sentinel, '', { flag: 'wx' });
            return pad(candidate);
        } catch (err: any) {
            if (err.code !== 'EEXIST') throw err;
            candidate++;
        }
    }

    // Fallback: best-effort max()+1 (no sentinel)
    return pad(candidate);
}

function saveReport(
    evaluationText: string,
    summary: ScoreSummary,
    modelName: string,
): string {
    mkdirSync(REPORTS_DIR, { recursive: true });

    const num = nextReportNumber();
    const today = new Date().toISOString().split('T')[0];
    const companySlug = slugify(summary.company);
    const filename = `${num}-${companySlug}-${today}.md`;
    const reportPath = join(REPORTS_DIR, filename);

    const cleanEval = evaluationText
        .replace(/---SCORE_SUMMARY---[\s\S]*?---END_SUMMARY---/, '')
        .trim();

    const reportContent = [
        `# Evaluation: ${summary.company} — ${summary.role}\n`,
        `**Date:** ${today}`,
        `**Archetype:** ${summary.archetype}`,
        `**Score:** ${summary.score}/5`,
        `**Legitimacy:** ${summary.legitimacy}`,
        `**PDF:** pending`,
        `**Tool:** ${modelName}\n`,
        `---\n`,
        cleanEval,
    ].join('\n');

    writeFileSync(reportPath, reportContent, 'utf-8');
    console.log(`✅  Report saved: reports/${filename}`);

    return filename;
}

function saveTrackerAddition(
    summary: ScoreSummary,
    reportNum: string,
    filename: string,
): string {
    mkdirSync(TRACKER_ADDITIONS_DIR, { recursive: true });

    const today = new Date().toISOString().split('T')[0];
    const companySlug = slugify(summary.company);
    const tsvPath = join(TRACKER_ADDITIONS_DIR, `${reportNum}-${companySlug}.tsv`);

    const fields = [
        reportNum,
        today,
        tsvSafe(summary.company),
        tsvSafe(summary.role),
        'Evaluated',
        `${summary.score}/5`,
        '❌',
        `[${reportNum}](reports/${filename})`,
        'LLM evaluation',
    ];
    writeFileSync(tsvPath, `${fields.join('\t')}\n`, 'utf-8');
    console.log(`📊  Tracker addition saved: batch/tracker-additions/${reportNum}-${companySlug}.tsv`);

    return tsvPath;
}

function normalizedScore(score: number): string {
    return `${score}/5`;
}

// ─── LLM call ────────────────────────────────────────────────────────────────

async function callLLM(
    systemPrompt: string,
    userPrompt: string,
    config: LLMProviderConfig,
): Promise<string> {
    if (config.apiFormat === 'gemini') {
        return callGemini(systemPrompt, userPrompt, config);
    }
    if (config.apiFormat === 'anthropic') {
        return callAnthropic(systemPrompt, userPrompt, config);
    }
    if (config.apiFormat === 'ollama') {
        return callOllama(systemPrompt, userPrompt, config);
    }
    // Default: OpenAI-compatible
    return callOpenAI(systemPrompt, userPrompt, config);
}

function buildHeaders(config: LLMProviderConfig): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...config.extraHeaders,
    };
    if (config.authHeader && config.apiKey) {
        headers[config.authHeader] = config.authHeader === 'Authorization'
            ? `Bearer ${config.apiKey}`
            : config.apiKey;
    }
    return headers;
}

async function callOpenAI(
    systemPrompt: string,
    userPrompt: string,
    config: LLMProviderConfig,
): Promise<string> {
    const url = `${config.baseUrl.replace(/\/+$/, '')}/v1/chat/completions`;
    const headers = buildHeaders(config);

    const body = {
        model: config.modelName,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
        temperature: 0.4,
        max_tokens: 8192,
        stream: false,
    };

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`LLM API error (${config.provider}): ${res.status} ${res.statusText} — ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content?.trim() || '';
}

async function callAnthropic(
    systemPrompt: string,
    userPrompt: string,
    config: LLMProviderConfig,
): Promise<string> {
    const url = `${config.baseUrl.replace(/\/+$/, '')}/v1/messages`;
    const headers = buildHeaders(config);

    const body = {
        model: config.modelName,
        system: systemPrompt,
        messages: [{ role: 'user', content: userPrompt }],
        max_tokens: 8192,
        temperature: 0.4,
    };

    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`LLM API error (${config.provider}): ${res.status} ${res.statusText} — ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as { content?: Array<{ type: string; text?: string }> };
    const textBlocks = data.content?.filter(b => b.type === 'text') || [];
    return textBlocks.map(b => b.text || '').join('\n').trim();
}

async function callGemini(
    systemPrompt: string,
    userPrompt: string,
    config: LLMProviderConfig,
): Promise<string> {
    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    const model = encodeURIComponent(config.modelName);
    // The provider's own resolved credential only — no ambient fallback.
    const apiKey = config.apiKey ?? '';
    if (!apiKey) throw new Error('Gemini API key missing — set GEMINI_API_KEY in .env');

    const url = `${baseUrl}/v1beta/models/${model}:generateContent?key=${apiKey}`;

    const body = {
        contents: [
            {
                role: 'user',
                parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }],
            },
        ],
        generationConfig: {
            temperature: 0.4,
            maxOutputTokens: 8192,
        },
    };

    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Gemini API error: ${res.status} ${res.statusText} — ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const parts = data.candidates?.[0]?.content?.parts || [];
    return parts.map(p => p.text || '').join('\n').trim();
}

async function callOllama(
    systemPrompt: string,
    userPrompt: string,
    config: LLMProviderConfig,
): Promise<string> {
    const url = `${config.baseUrl.replace(/\/+$/, '')}/api/chat`;

    const body = {
        model: config.modelName,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ],
        options: {
            temperature: 0.4,
            num_predict: 8192,
        },
        stream: false,
    };

    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Ollama API error: ${res.status} ${res.statusText} — ${errText.slice(0, 200)}`);
    }

    const data = await res.json() as { message?: { content?: string } };
    return data.message?.content?.trim() || '';
}

// ─── Main evaluation function ────────────────────────────────────────────────

export async function evaluateJobDescription(
    jdText: string,
    options: EvaluateOptions = {},
): Promise<EvaluateResult> {
    const save = options.saveReport !== false;

    // Load LLM config
    const config = loadLLMConfig();
    if (config.configError) {
        throw new Error(`LLM configuration is unusable: ${config.configError}`);
    }
    const effectiveModelName = options.modelName || config.modelId;

    // Override model if specified
    const activeConfig: LLMProviderConfig = options.modelName
        ? { ...config, modelName: options.modelName }
        : config;

    // Load candidate profile
    console.log('\n📂  Loading candidate profile...');
    const profile = loadProfile();

    // Build prompts
    console.log('🤖  Building evaluation prompt...');
    const systemPrompt = buildSystemPrompt(profile);
    const userPrompt = buildUserPrompt(jdText);

    // Call LLM
    console.log(`🤖  Calling LLM (${effectiveModelName})... this may take 30–60 seconds.\n`);
    const evaluationText = await callLLM(systemPrompt, userPrompt, activeConfig);

    // Display
    console.log('\n' + '═'.repeat(66));
    console.log('  CRAWL-JOB EVALUATION');
    console.log('═'.repeat(66) + '\n');
    console.log(evaluationText);

    // Validate
    console.log('\n🔍  Validating evaluation output...');
    validateEvaluationShape(evaluationText);

    // Parse
    const summary = parseScoreSummary(evaluationText);
    console.log(`📊  Score: ${summary.score}/5  |  Archetype: ${summary.archetype}  |  Legitimacy: ${summary.legitimacy}`);

    let reportFile: string | null = null;
    let trackerFile: string | null = null;

    if (save) {
        try {
            reportFile = saveReport(evaluationText, summary, effectiveModelName);
            const num = (reportFile.match(/^(\d+)/) || [])[1] || '001';
            trackerFile = saveTrackerAddition(summary, num, reportFile);
            console.log('📊  Run `tracker merge` to add this evaluation to your tracker.');
        } catch (err) {
            console.warn(`⚠️  Could not save report: ${(err as Error).message}`);
        }
    }

    return { evaluationText, summary, reportFile, trackerFile };
}

// ─── CLI entry point (called from pipeline.ts) ────────────────────────────────

export async function evaluateTracker(args: string[] = []): Promise<void> {
    if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — JD Evaluator (LLM-powered)             ║
╚══════════════════════════════════════════════════════════╝

  Evaluate a job offer using the configured LLM provider.

  USAGE
    tracker evaluate "<JD text>"
    tracker evaluate --file ./jds/my-job.txt
    tracker evaluate --model gemini-2.5-flash "<JD text>"
    tracker evaluate --no-save
    tracker evaluate --help

  OPTIONS
    --file <path>    Read JD from a file instead of inline text
    --model <name>   Override the LLM model (default: from model-select config)
    --no-save        Do not save report to reports/ directory
    --help           Show this help

  SETUP
    1. Configure your LLM provider: npm run setup
    2. Fill in config/profile.yml with your details
    3. Optionally create cv.md with your full resume

  EXAMPLES
    tsx src/utils/pipeline.ts tracker evaluate "We are looking for a Senior AI Engineer..."
    tsx src/utils/pipeline.ts tracker evaluate --file ./jds/my-job.txt
`);
        process.exit(0);
    }

    let jdText = '';
    let modelName: string | undefined;
    let saveReport = true;

    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--file' && args[i + 1]) {
            const filePath = args[++i];
            if (!existsSync(filePath)) {
                console.error(`❌  File not found: ${filePath}`);
                process.exit(1);
            }
            jdText = readFileSync(filePath, 'utf-8').trim();
        } else if (args[i] === '--model' && args[i + 1]) {
            modelName = args[++i];
        } else if (args[i] === '--no-save') {
            saveReport = false;
        } else if (!args[i].startsWith('--')) {
            jdText += (jdText ? '\n' : '') + args[i];
        }
    }

    if (!jdText) {
        console.error('❌  No Job Description provided. Run with --help for usage.');
        process.exit(1);
    }

    try {
        await evaluateJobDescription(jdText, { modelName, saveReport });
    } catch (err) {
        const message = (err as Error).message;
        console.error(`\n❌  Evaluation failed: ${message}`);
        if (message.includes('API_KEY') || message.includes('apiKey')) {
            console.error('    Check your API key in .env or run: npm run setup');
        } else if (message.includes('quota') || message.includes('rate') || message.includes('429')) {
            console.error('    Rate limit hit. Wait 60s and retry, or switch to a different provider.');
        }
        process.exit(1);
    }
}
