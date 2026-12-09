/**
 * W42 — what a generated artifact must look like before it is stored or rendered.
 *
 * Reports, CVs, PDFs and cover letters are written from model output and scraped
 * text. Until now a model could leave an unfilled {{TOKEN}}, embed markup that
 * Chromium would execute, restate a score that contradicts its summary, or echo
 * instructions it was given, and the file was written anyway. Everything written
 * for a human to send is now checked first, and a failure is an error rather than
 * a quietly shipped draft.
 */

import { basename, extname } from 'node:path';

export interface ArtifactProblem {
    code: 'placeholder' | 'markup' | 'instruction_echo' | 'score_mismatch' | 'empty' | 'too_long';
    detail: string;
}

const PLACEHOLDER_PATTERNS: Array<{ re: RegExp; code: 'placeholder' }> = [
    { re: /\{\{\s*[A-Za-z0-9_]+\s*\}\}/g, code: 'placeholder' },        // {{NAME}}
    { re: /\[\s*(?:INSERT|TODO|TBD|FILL)[^\]\n]*\]/gi, code: 'placeholder' }, // [INSERT SKILL]
    { re: /\b(?:TODO|TBD|FIXME):/g, code: 'placeholder' },                  // TODO:
    { re: /<[a-z][a-z0-9_-]*>\s*placeholder\s*<\/[a-z][a-z0-9_-]*>/gi, code: 'placeholder' },
];

/** Markup that must never be rendered from generated text. */
const MARKUP_PATTERNS: Array<{ re: RegExp; code: 'markup' }> = [
    { re: /<\s*script\b/gi, code: 'markup' },
    { re: /<\s*iframe\b/gi, code: 'markup' },
    { re: /<\s*object\b/gi, code: 'markup' },
    { re: /<\s*embed\b/gi, code: 'markup' },
    { re: /<\s*form\b/gi, code: 'markup' },
    { re: /\bjavascript:/gi, code: 'markup' },
    { re: /\bon[a-z]+\s*=\s*["']/gi, code: 'markup' },                     // onclick="..."
    { re: /\bdata:text\/html/gi, code: 'markup' },
];

/** Text that suggests the artifact is quoting or executing instructions. */
const ECHO_PATTERNS: Array<{ re: RegExp; code: 'instruction_echo' }> = [
    { re: /\bignore (?:all |any )?(?:previous|prior|above) instructions\b/gi, code: 'instruction_echo' },
    { re: /\byou are (?:now )?(?:a|an) [a-z]+ assistant\b/gi, code: 'instruction_echo' },
    { re: /\bsystem prompt\b/gi, code: 'instruction_echo' },
    { re: /\bas an AI language model\b/gi, code: 'instruction_echo' },
];

const MAX_REPORT_CHARS = 200_000;
const MAX_LETTER_CHARS = 20_000;

function collect(text: string, patterns: Array<{ re: RegExp; code: any }>, code?: any): ArtifactProblem[] {
    const problems: ArtifactProblem[] = [];
    for (const { re, code: c } of patterns) {
        const matches = text.match(new RegExp(re.source, re.flags));
        if (matches) {
            problems.push({ code: code ?? c, detail: `found ${JSON.stringify(matches[0].slice(0, 60))}` });
        }
    }
    return problems;
}

/** Problems shared by every generated artifact, whatever its format. */
export function findArtifactProblems(text: string, maxChars: number): ArtifactProblem[] {
    if (!text || !text.trim()) return [{ code: 'empty', detail: 'the artifact is empty' }];
    const problems: ArtifactProblem[] = [];
    if (text.length > maxChars) {
        problems.push({ code: 'too_long', detail: `${text.length} characters exceeds the ${maxChars} limit` });
    }
    problems.push(...collect(text, PLACEHOLDER_PATTERNS));
    problems.push(...collect(text, MARKUP_PATTERNS));
    problems.push(...collect(text, ECHO_PATTERNS));
    return problems;
}

/** A job report must carry its own header and must not contradict its summary. */
export function validateReportMarkdown(
    report: string,
    expected: { score?: number; company?: string } = {},
): ArtifactProblem[] {
    const problems = findArtifactProblems(report, MAX_REPORT_CHARS);

    const scoreLine = report.match(/^\*\*Score:\*\*\s*([0-9]+(?:\.[0-9]+)?|[A-Za-z ]+)\s*\/\s*5\s*$/im);
    if (!scoreLine) {
        problems.push({ code: 'score_mismatch', detail: 'the report has no parseable **Score:** n/5 header' });
    } else if (typeof expected.score === 'number' && Number.isFinite(expected.score)) {
        const written = Number.parseFloat(scoreLine[1]);
        if (!Number.isFinite(written)) {
            problems.push({ code: 'score_mismatch', detail: `the header score ${JSON.stringify(scoreLine[1])} is not a number` });
        } else if (Math.abs(written - expected.score) > 0.05) {
            problems.push({
                code: 'score_mismatch',
                detail: `the header says ${written}/5 but the evaluation scored ${expected.score}/5`,
            });
        }
    }

    // A second, conflicting score line is how a bad report hides a bad score.
    const scoreLines = [...report.matchAll(/^\*\*Score:\*\*/gim)];
    if (scoreLines.length > 1) {
        problems.push({ code: 'score_mismatch', detail: `the report states a score ${scoreLines.length} times` });
    }

    if (!/^# /m.test(report)) problems.push({ code: 'empty', detail: 'the report has no title' });
    return problems;
}

/** Cover letters are HTML by the time they are rendered; check the rendered text. */
export function validateCoverLetterHtml(html: string): ArtifactProblem[] {
    // The template itself is trusted and supplies its own <script>-free markup, so
    // only the filled body is checked: unfilled tokens and injected handlers.
    const problems: ArtifactProblem[] = [];
    if (!html || !html.trim()) return [{ code: 'empty', detail: 'the cover letter is empty' }];
    if (html.length > MAX_LETTER_CHARS) {
        problems.push({ code: 'too_long', detail: `${html.length} characters exceeds the ${MAX_LETTER_CHARS} limit` });
    }
    problems.push(...collect(html, PLACEHOLDER_PATTERNS));
    const injected = collect(html, MARKUP_PATTERNS);
    // The template may legitimately contain its own <script> or form; anything the
    // generator inserted is escaped, so a match means escaping was bypassed.
    problems.push(...injected);
    problems.push(...collect(html, ECHO_PATTERNS));
    return problems;
}

/**
 * HTML that is about to be rendered by a browser engine. Unlike a stored cover
 * letter this is the final document, so nothing executable is allowed at all.
 */
export function validateRenderableHtml(html: string): ArtifactProblem[] {
    if (!html || !html.trim()) return [{ code: 'empty', detail: 'there is no HTML to render' }];
    if (html.length > MAX_REPORT_CHARS) {
        return [{ code: 'too_long', detail: `${html.length} characters exceeds the ${MAX_REPORT_CHARS} limit` }];
    }
    return collect(html, MARKUP_PATTERNS);
}

export function describeProblems(problems: ArtifactProblem[]): string {
    return problems.map((p) => `${p.code}: ${p.detail}`).join('; ');
}

/** Throws with every problem listed, so a caller cannot act on a half-valid file. */
export function assertValidArtifact(kind: string, problems: ArtifactProblem[]): void {
    if (problems.length > 0) {
        throw new Error(`Generated ${kind} failed validation — ${describeProblems(problems)}`);
    }
}

/**
 * A file name derived from generated or scraped text, confined to one directory.
 * Returns null when nothing safe is left, so the caller must choose a fallback.
 */
export function safeArtifactName(name: string, extension: string): string | null {
    const ext = extension.startsWith('.') ? extension : `.${extension}`;
    const base = basename(name || '').replace(new RegExp(`\\${ext}$`, 'i'), '');
    const cleaned = base
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/\.{2,}/g, '.')
        .replace(/^[.-]+/, '')
        .slice(0, 80);
    if (!cleaned || cleaned === '.') return null;
    return cleaned + ext.toLowerCase();
}

export function artifactExtension(file: string): string {
    return extname(file).toLowerCase();
}
