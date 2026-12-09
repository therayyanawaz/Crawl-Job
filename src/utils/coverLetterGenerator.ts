/**
 * src/utils/coverLetterGenerator.ts
 *
 * Cover letter generator — fills templates/cover-letter-template.html with a
 * payload (candidate + letter data) and renders the result to PDF via the
 * same Playwright pipeline used for CVs (pdfGenerator.ts).
 *
 * Ported from career-ops/generate-cover-letter.mjs.
 *
 * Usage:
 *   tracker cover-letter <payload.json> [--out output.pdf]
 *
 * Exports (for programmatic use / testing):
 *   buildHtml(payload)  — pure function, no Playwright dependency
 */

import { assertValidArtifact, validateCoverLetterHtml } from './artifactValidation.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, basename, join, isAbsolute, relative } from 'node:path';

// ─── Constants ───────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const TEMPLATE_PATH = resolve(PROJECT_ROOT, 'templates', 'cover-letter-template.html');
const OUTPUT_ROOT = resolve(PROJECT_ROOT, 'output');

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface CandidateInfo {
    name?: string;
    location?: string;
    email?: string;
    phone?: string;
    linkedin?: string;
    github?: string;
    credentials?: string[];
}

interface LetterContent {
    role_title?: string;
    company?: string;
    city?: string;
    date?: string;
    greeting?: string;
    opening?: string;
    profile_intro?: string;
    achievements?: Array<{ lead?: string; impact?: string }>;
    problems_section?: string;
    closing?: string;
    language_closing?: string;
    footnotes?: Array<string | { marker?: string; text?: string; url?: string }>;
}

interface CoverLetterPayload {
    candidate?: CandidateInfo;
    letter?: LetterContent;
    output_path?: string;
}

function safeOutputPath(raw: string): string {
    const filename = basename(raw).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/\.{2,}/g, '-');
    return join(OUTPUT_ROOT, filename);
}

function requireFields(obj: any, keys: string[], context: string): void {
    for (const key of keys) {
        if (!obj || typeof obj !== 'object' || !(key in obj)) {
            throw new Error(`Missing required field: ${context}.${key}`);
        }
    }
}

function escapeHtml(text: string | undefined | null): string {
    if (!text) return '';
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function asUrl(value: string): string {
    return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function buildContactLine(candidate: CandidateInfo): string {
    const parts: string[] = [];
    if (candidate.location) parts.push(escapeHtml(candidate.location));
    if (candidate.email) {
        const email = escapeHtml(candidate.email);
        parts.push(`<a href="mailto:${email}">${email}</a>`);
    }
    if (candidate.phone) parts.push(escapeHtml(candidate.phone));
    if (candidate.linkedin) {
        parts.push(`<a href="${escapeHtml(asUrl(candidate.linkedin))}">LinkedIn</a>`);
    }
    if (candidate.github) {
        const display = candidate.github.replace(/^https?:\/\//, '');
        parts.push(`<a href="${escapeHtml(asUrl(candidate.github))}">${escapeHtml(display)}</a>`);
    }
    return parts.join(' &nbsp;|&nbsp; ');
}

function buildCredentialsBlock(candidate: CandidateInfo): string {
    const credentials = candidate.credentials || [];
    if (!credentials.length) return '';
    return `<div class="credentials">${credentials.map(escapeHtml).join(' &nbsp;|&nbsp; ')}</div>`;
}

function buildDateline(letter: LetterContent): string {
    const parts = [letter.company, letter.city, letter.date].filter(Boolean).map(escapeHtml);
    return parts.join(' &nbsp;&nbsp; ');
}

function buildAchievementsBlock(achievements: Array<{ lead?: string; impact?: string }> | undefined): string {
    if (!achievements || !achievements.length) return '';
    const items = achievements.map(ach => {
        const lead = escapeHtml(ach.lead || '');
        const impact = escapeHtml(ach.impact || '');
        return `    <li><b>${lead},</b> ${impact}</li>`;
    }).join('\n');
    return `<ul class="achievements">\n${items}\n  </ul>`;
}

function buildFootnotesBlock(footnotes: Array<string | { marker?: string; text?: string; url?: string }> | undefined): string {
    if (!footnotes || !footnotes.length) return '';
    const lines = footnotes.map(fn => {
        if (typeof fn === 'object' && fn !== null) {
            const marker = escapeHtml(fn.marker || '');
            const text = escapeHtml(fn.text || '');
            const url = fn.url
                ? ` <a href="${escapeHtml(fn.url)}">${escapeHtml(fn.url)}</a>`
                : '';
            return `    <p>${marker} ${text}${url}</p>`;
        }
        return `    <p>${escapeHtml(fn)}</p>`;
    }).join('\n');
    return `<div class="footnotes">\n${lines}\n  </div>`;
}

// ─── Core render function (pure, no Playwright) ──────────────────────────────

export function buildHtml(payload: CoverLetterPayload): string {
    requireFields(payload, ['candidate', 'letter'], 'payload');
    const candidate = payload.candidate!;
    const letter = payload.letter!;
    requireFields(candidate, ['name'], 'candidate');
    requireFields(letter, ['role_title', 'opening', 'profile_intro'], 'letter');

    if (!existsSync(TEMPLATE_PATH)) {
        throw new Error(`Cover letter template not found at ${TEMPLATE_PATH}`);
    }

    let html = readFileSync(TEMPLATE_PATH, 'utf-8');

    // Optional blocks
    const greetingBlock = letter.greeting
        ? `<p class="greeting">${escapeHtml(letter.greeting)}</p>`
        : '';
    const closingBlock = letter.closing
        ? `<p>${escapeHtml(letter.closing)}</p>`
        : '';
    const languageClosingBlock = letter.language_closing
        ? `<p class="language-closing">${escapeHtml(letter.language_closing)}</p>`
        : '';
    const problemsBlock = letter.problems_section
        ? `<p>${escapeHtml(letter.problems_section)}</p>`
        : '';

    const replacements: Record<string, string> = {
        '{{NAME}}': escapeHtml(candidate.name),
        '{{CONTACT_LINE}}': buildContactLine(candidate),
        '{{CREDENTIALS_BLOCK}}': buildCredentialsBlock(candidate),
        '{{ROLE_TITLE}}': escapeHtml(letter.role_title),
        '{{DATELINE}}': buildDateline(letter),
        '{{GREETING_BLOCK}}': greetingBlock,
        '{{OPENING}}': escapeHtml(letter.opening),
        '{{PROFILE_INTRO}}': escapeHtml(letter.profile_intro),
        '{{ACHIEVEMENTS_BLOCK}}': buildAchievementsBlock(letter.achievements),
        '{{PROBLEMS_BLOCK}}': problemsBlock,
        '{{CLOSING_BLOCK}}': closingBlock,
        '{{LANGUAGE_CLOSING_BLOCK}}': languageClosingBlock,
        '{{FOOTNOTES_BLOCK}}': buildFootnotesBlock(letter.footnotes),
    };

    // Single-pass substitution: each {{TOKEN}} is replaced exactly once against
    // the original template. A single regex pass (rather than iterative
    // split/join) ensures a substituted value that itself contains a {{TOKEN}}
    // sequence is left literal instead of being re-interpreted as a placeholder.
    // Tokens with no entry in the map are left untouched.
    return html.replace(/\{\{[A-Z_]+\}\}/g, (token) => replacements[token] ?? token);
}

// ─── CLI entry point ─────────────────────────────────────────────────────────

export async function generateCoverLetter(args: string[] = []): Promise<void> {
    if (args.includes('--help') || args.includes('-h') || args.length < 1 || !args.some(a => a.endsWith('.json'))) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — Cover Letter Generator              ║
╚══════════════════════════════════════════════════════════╝

  Generate a cover letter PDF from a JSON payload.

  USAGE
    tracker cover-letter <payload.json> [options]

  OPTIONS
    --out <path>     Override output PDF path (default: output/{company}-{role}-cover.pdf)
    --help           Show this help

  EXAMPLES
    tracker cover-letter payload.json
    tracker cover-letter payload.json --out my-cover-letter.pdf

  PAYLOAD FORMAT
    {
      "candidate": {
        "name": "Jane Doe",
        "location": "San Francisco, CA",
        "email": "jane@example.com",
        "phone": "+1 555-0123",
        "linkedin": "linkedin.com/in/janedoe",
        "github": "github.com/janedoe",
        "credentials": ["M.Sc. Computer Science", "PMP"]
      },
      "letter": {
        "role_title": "Senior Software Engineer at Acme Corp",
        "company": "Acme Corp",
        "city": "San Francisco, CA",
        "date": "June 25, 2026",
        "greeting": "Dear Jane Smith,",
        "opening": "I am writing to express...",
        "profile_intro": "With over 8 years of experience...",
        "achievements": [
          { "lead": "Led a team of 5 engineers", "impact": "delivering 3x output" }
        ],
        "problems_section": "I understand Acme is...",
        "closing": "I look forward to...",
        "language_closing": "Je parle couramment le français.",
        "footnotes": [
          { "marker": "1.", "text": "Portfolio available at", "url": "https://portfolio.example.com" }
        ]
      }
    }
`);
        return;
    }

    // Parse arguments
    let payloadPath: string | undefined;
    let outputOverride: string | undefined;

    for (const arg of args) {
        if (arg.startsWith('--out=')) {
            const v = arg.split('=')[1];
            if (v) outputOverride = v;
        } else if (arg === '--out') {
            // handled below
        } else if (arg.endsWith('.json')) {
            payloadPath = arg;
        }
    }

    // Check for --out <value> form
    const outIndex = args.indexOf('--out');
    if (outIndex !== -1 && outIndex + 1 < args.length) {
        outputOverride = args[outIndex + 1];
    }

    if (!payloadPath) {
        console.error('ERROR: No payload JSON file specified. Usage: tracker cover-letter <payload.json>');
        process.exit(1);
    }

    payloadPath = resolve(payloadPath);

    if (!existsSync(payloadPath)) {
        console.error(`ERROR: Payload file not found: ${payloadPath}`);
        process.exit(1);
    }

    let payload: CoverLetterPayload;
    try {
        payload = JSON.parse(readFileSync(payloadPath, 'utf-8'));
    } catch (err: any) {
        console.error(`ERROR: Failed to parse payload JSON: ${err.message}`);
        process.exit(1);
    }

    if (outputOverride) {
        payload.output_path = outputOverride;
    }

    if (!payload.output_path) {
        const company = (payload.letter?.company || 'company').toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const role = (payload.letter?.role_title || 'role').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 30);
        payload.output_path = join(OUTPUT_ROOT, `${company}-${role}-cover.pdf`);
    } else {
        payload.output_path = safeOutputPath(payload.output_path);
    }

    if (!existsSync(OUTPUT_ROOT)) {
        mkdirSync(OUTPUT_ROOT, { recursive: true });
    }

    // Lazy import: buildHtml is pure (no Playwright). renderHtmlToPdf is
    // imported here so the module can be loaded for testing without Chromium.
    const { renderHtmlToPdf } = await import('./pdfGenerator.js');

    try {
        console.log(`📄 Template: ${TEMPLATE_PATH}`);
        console.log(`📝 Building HTML...`);

        const html = buildHtml(payload);
        // W42: the output path comes from a JSON payload, which may be generated.
        // A path outside the project would let a payload choose where to write.
        const outputPath = resolve(payload.output_path);
        const projectRoot = resolve(PROJECT_ROOT);
        const rel = relative(projectRoot, outputPath);
        if (rel.startsWith('..') || isAbsolute(rel)) {
            throw new Error(`Refusing to write a cover letter outside the project root: ${outputPath}`);
        }

        // Write intermediate HTML for debugging
            const htmlPath = outputPath.replace(/\.pdf$/i, '.html');
            writeFileSync(htmlPath, html, 'utf-8');
        console.log(`📄 Intermediate HTML: ${htmlPath}`);

        console.log(`🖨️  Rendering to PDF...`);
        await renderHtmlToPdf(html, outputPath, { format: 'a4' });
        console.log(`\n✅ Cover letter PDF: ${payload.output_path}`);
    } catch (err: any) {
        console.error('ERROR generating cover letter PDF:');
        console.error(err.message);
        process.exit(1);
    }
}
