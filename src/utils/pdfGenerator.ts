/**
 * src/utils/pdfGenerator.ts
 *
 * HTML → PDF via Playwright (Chromium headless).
 * Ported from career-ops/generate-pdf.mjs.
 *
 * Features:
 * - ATS-safe text normalization (replaces Unicode with ASCII equivalents)
 * - CV section order validation against cv.md
 * - Local font inlining (base64 data URLs)
 * - Page counting from PDF structure
 *
 * Commands:
 *   tracker pdf <input.html> <output.pdf> [--format=letter|a4]
 *
 * Exports (for programmatic use):
 *   renderHtmlToPdf(html, outputPath, opts)
 *   normalizeTextForATS(html)
 *   inlineLocalFonts(html)
 */

import { assertValidArtifact, validateRenderableHtml } from './artifactValidation.js';
import { chromium } from 'playwright';
import { resolve, dirname, relative, isAbsolute } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// ─── Paths ───────────────────────────────────────────────────────────────────

const PROJECT_ROOT = process.env.CRAWL_JOB_TRACKER_DIR || process.cwd();
const CV_FILE = process.env.CRAWL_JOB_CV_FILE || resolve(PROJECT_ROOT, 'cv.md');
const FONTS_DIR = resolve(PROJECT_ROOT, 'fonts');

// ─── ATS text normalization ──────────────────────────────────────────────────

interface NormalizationResult {
    html: string;
    replacements: Record<string, number>;
}

/**
 * Normalize text for ATS compatibility by converting problematic Unicode.
 *
 * ATS parsers and legacy systems often fail on em-dashes, smart quotes,
 * zero-width characters, and non-breaking spaces. These cause mojibake,
 * parsing errors, or display issues.
 *
 * Only touches body text — preserves CSS, JS, tag attributes, and URLs.
 */
export function normalizeTextForATS(html: string): NormalizationResult {
    const replacements: Record<string, number> = {};
    const bump = (key: string, n: number) => { replacements[key] = (replacements[key] || 0) + n; };

    // Mask style/script content
    const masks: string[] = [];
    const masked = html.replace(
        /<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi,
        (match) => {
            const token = `\u0000MASK${masks.length}\u0000`;
            masks.push(match);
            return token;
        }
    );

    let out = '';
    let i = 0;
    while (i < masked.length) {
        const lt = masked.indexOf('<', i);
        if (lt === -1) { out += sanitizeText(masked.slice(i)); break; }
        out += sanitizeText(masked.slice(i, lt));
        const gt = masked.indexOf('>', lt);
        if (gt === -1) { out += masked.slice(lt); break; }
        out += masked.slice(lt, gt + 1);
        i = gt + 1;
    }

    const restored = out.replace(/\u0000MASK(\d+)\u0000/g, (_, n) => masks[Number(n)]);
    return { html: restored, replacements };

    function sanitizeText(text: string): string {
        if (!text) return text;
        let t = text;
        t = t.replace(/\u2014/g, () => { bump('em-dash', 1); return '-'; });
        t = t.replace(/\u2013/g, () => { bump('en-dash', 1); return '-'; });
        t = t.replace(/[\u201C\u201D\u201E\u201F]/g, () => { bump('smart-double-quote', 1); return '"'; });
        t = t.replace(/[\u2018\u2019\u201A\u201B]/g, () => { bump('smart-single-quote', 1); return "'"; });
        t = t.replace(/\u2026/g, () => { bump('ellipsis', 1); return '...'; });
        t = t.replace(/[\u200B\u200C\u200D\u2060\uFEFF]/g, () => { bump('zero-width', 1); return ''; });
        t = t.replace(/\u00A0/g, () => { bump('nbsp', 1); return ' '; });
        t = t.replace(/\s*\u2192\s*/g, () => { bump('right-arrow', 1); return ' to '; });
        t = t.replace(/\s*\u2190\s*/g, () => { bump('left-arrow', 1); return ' from '; });
        t = t.replace(/\s*[\u2191\u2193]\s*/g, () => { bump('vert-arrow', 1); return ' '; });
        t = t.replace(/\s*\u00B7\s*/g, () => { bump('middot', 1); return ' | '; });
        t = t.replace(/\s*\u2022\s*/g, () => { bump('bullet', 1); return ' | '; });
        t = t.replace(/\u20AC/g, () => { bump('euro', 1); return 'EUR '; });
        t = t.replace(/\u00A3/g, () => { bump('pound', 1); return 'GBP '; });
        return t;
    }
}

// ─── CV section order validation ─────────────────────────────────────────────

const SECTION_ALIASES = new Map<string, string>([
    ['summary', 'summary'],
    ['professional summary', 'summary'],
    ['competencies', 'competencies'],
    ['core competencies', 'competencies'],
    ['experience', 'experience'],
    ['work experience', 'experience'],
    ['professional experience', 'experience'],
    ['projects', 'projects'],
    ['selected projects', 'projects'],
    ['personal projects', 'projects'],
    ['education', 'education'],
    ['education & certifications', 'education'],
    ['certifications', 'certifications'],
    ['skills', 'skills'],
    ['technical skills', 'skills'],
]);

interface SectionInfo {
    key: string;
    title: string;
}

function normalizeSectionTitle(text: string): string {
    return text
        .replace(/<[^>]+>/g, ' ')
        .replace(/\{\{[^}]+\}\}/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function sectionKey(text: string): string {
    const normalized = normalizeSectionTitle(text);
    return SECTION_ALIASES.get(normalized) ?? normalized;
}

function extractRenderedSectionOrder(html: string): SectionInfo[] {
    const titleMatches = [...html.matchAll(/class=["'][^"']*\bsection-title\b[^"']*["'][^>]*>([\s\S]*?)<\/[^>]+>/gi)];
    const sections: SectionInfo[] = [];
    for (const match of titleMatches) {
        const text = normalizeSectionTitle(match[1]);
        if (!text) continue;
        sections.push({ key: sectionKey(text), title: text });
    }
    return sections;
}

function extractSourceSectionOrder(markdown: string): SectionInfo[] {
    const sections: SectionInfo[] = [];
    for (const line of markdown.split(/\r?\n/)) {
        const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (!heading) continue;
        const text = normalizeSectionTitle(heading[2]);
        if (!text) continue;
        sections.push({ key: sectionKey(text), title: text });
    }
    return sections;
}

export function validateCvSectionOrder(html: string, cvMarkdown: string): void {
    const rendered = extractRenderedSectionOrder(html);
    const source = extractSourceSectionOrder(cvMarkdown);
    if (rendered.length < 2 || source.length < 2) return;

    const sourcePositions = new Map(source.map((section, index) => [section.key, index]));
    const renderedComparable = rendered.filter(section => sourcePositions.has(section.key));
    if (renderedComparable.length < 2) return;

    for (let i = 1; i < renderedComparable.length; i++) {
        const previous = renderedComparable[i - 1];
        const current = renderedComparable[i];
        if ((sourcePositions.get(current.key) ?? 0) < (sourcePositions.get(previous.key) ?? 0)) {
            const renderedOrder = renderedComparable.map(s => s.title).join(' -> ');
            const sourceOrder = source
                .filter(s => renderedComparable.some(rs => rs.key === s.key))
                .map(s => s.title)
                .join(' -> ');
            throw new Error(`CV section order diverges from cv.md: rendered ${renderedOrder}; cv.md ${sourceOrder}`);
        }
    }
}

// ─── Font inlining ───────────────────────────────────────────────────────────

const MIME_TYPES: Record<string, string> = {
    woff2: 'font/woff2',
    woff: 'font/woff',
    otf: 'font/otf',
    ttf: 'font/ttf',
};

/**
 * Inline url('./fonts/...') references as base64 data: URLs.
 *
 * Chromium refuses to load file:// subresources from a setContent() page
 * (the document stays at about:blank), so fonts referenced by path are
 * silently dropped and PDFs fall back to system fonts. data: URLs carry
 * no origin restriction, so they load from any page.
 */
export async function inlineLocalFonts(html: string): Promise<string> {
    const FONT_REF = /url\(\s*(['"]?)\.\/fonts\/([^'")\s]+)\1\s*\)/g;
    const names = [...new Set([...html.matchAll(FONT_REF)].map(m => m[2]))];
    const dataUrls = new Map<string, string>();

    for (const name of names) {
        const fontPath = resolve(FONTS_DIR, name);
        const rel = relative(FONTS_DIR, fontPath);
        if (rel.startsWith('..') || isAbsolute(rel)) {
            console.warn(`⚠️  Font reference escapes fonts/, keeping original reference: ${name}`);
            continue;
        }
        try {
            const buf = await readFile(fontPath);
            const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
            dataUrls.set(name, `url('data:${MIME_TYPES[ext] || 'application/octet-stream'};base64,${buf.toString('base64')}')`);
        } catch (err: any) {
            if (err?.code !== 'ENOENT') throw err;
            console.warn(`⚠️  Font file not found, keeping original reference: fonts/${name}`);
        }
    }

    return html.replace(FONT_REF, (match, _quote, name) => dataUrls.get(name) || match);
}

// ─── PDF rendering ───────────────────────────────────────────────────────────

export interface PdfRenderOptions {
    format?: 'a4' | 'letter';
    baseDir?: string;
}

export interface PdfRenderResult {
    outputPath: string;
    pageCount: number;
    size: number;
}

/**
 * Render an HTML string to a PDF file via headless Chromium.
 *
 * Local url('./fonts/...') references are inlined as data: URLs first so
 * fonts render regardless of page origin (see inlineLocalFonts).
 */
export async function renderHtmlToPdf(
    html: string,
    outputPath: string,
    opts: PdfRenderOptions = {},
): Promise<PdfRenderResult> {
    const format = opts.format || 'a4';
    const baseDir = opts.baseDir || process.cwd();

    mkdirSync(dirname(outputPath), { recursive: true });

    // W42: the HTML handed to Chromium is generated (or read from a file a model
    // or a scraper produced). Scripts, frames, forms and inline handlers have no
    // place in a CV or cover letter, and Chromium would execute them.
    assertValidArtifact('PDF source', validateRenderableHtml(html));

    html = await inlineLocalFonts(html);

    const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
    try {
        const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block', offline: true });
        await context.route('**/*', route => route.abort());
        const page = await context.newPage();

        await page.setContent(html, {
            waitUntil: 'load',
            baseURL: `${pathToFileURL(baseDir).href}/`,
        } as any);

        // Wait for fonts to load
        await page.evaluate(() => (document as any).fonts.ready);

        const pdfBuffer = await page.pdf({
            format: format as 'a4' | 'letter',
            printBackground: true,
            margin: {
                top: '0.6in',
                right: '0.6in',
                bottom: '0.6in',
                left: '0.6in',
            },
            preferCSSPageSize: false,
        });

        await writeFile(outputPath, pdfBuffer);

        // Count pages (approximate from PDF structure)
        const pdfString = pdfBuffer.toString('latin1');
        const pageCount = (pdfString.match(/\/Type\s*\/Page[^s]/g) || []).length;

        console.log(`✅ PDF generated: ${outputPath}`);
        console.log(`📊 Pages: ${pageCount}`);
        console.log(`📦 Size: ${(pdfBuffer.length / 1024).toFixed(1)} KB`);

        return { outputPath, pageCount, size: pdfBuffer.length };
    } finally {
        await browser.close();
    }
}

// ─── Main entry ──────────────────────────────────────────────────────────────

export async function generatePdf(args: string[] = []): Promise<void> {
    if (args.includes('--help') || args.includes('-h') || args.length < 2) {
        console.log(`\n╔══════════════════════════════════════════════════════════╗
║      Crawl-Job — PDF Generator (Playwright)              ║
╚══════════════════════════════════════════════════════════╝

  Convert HTML to ATS-safe PDF via headless Chromium.

  USAGE
    tracker pdf <input.html> <output.pdf> [options]

  OPTIONS
    --format=letter|a4   Page size (default: a4)
    --help               Show this help

  EXAMPLES
    tsx src/utils/pipeline.ts tracker pdf cv.html cv.pdf
    tsx src/utils/pipeline.ts tracker pdf resume.html resume.pdf --format=letter
`);
        return;
    }

    // Parse arguments
    let inputPath: string | undefined;
    let outputPath: string | undefined;
    let format: 'a4' | 'letter' = 'a4';

    for (const arg of args) {
        if (arg.startsWith('--format=')) {
            const f = arg.split('=')[1].toLowerCase();
            if (f === 'letter' || f === 'a4') format = f;
            else { console.error(`Invalid format "${f}". Use: a4, letter`); process.exit(1); }
        } else if (!inputPath) {
            inputPath = arg;
        } else if (!outputPath) {
            outputPath = arg;
        }
    }

    if (!inputPath || !outputPath) {
        console.error('Usage: tracker pdf <input.html> <output.pdf> [--format=letter|a4]');
        process.exit(1);
    }

    inputPath = resolve(inputPath);
    outputPath = resolve(outputPath);

    console.log(`📄 Input:  ${inputPath}`);
    console.log(`📁 Output: ${outputPath}`);
    console.log(`📏 Format: ${format.toUpperCase()}`);

    let html: string;
    try {
        html = await readFile(inputPath, 'utf-8');
    } catch (err: any) {
        console.error(`❌  Cannot read input file: ${err.message}`);
        process.exit(1);
    }

    // CV section order validation
    let cvMarkdown = '';
    try {
        cvMarkdown = await readFile(CV_FILE, 'utf-8');
    } catch { /* cv.md is optional */ }
    validateCvSectionOrder(html, cvMarkdown);

    // Normalize text for ATS compatibility
    const normalized = normalizeTextForATS(html);
    html = normalized.html;
    const totalReplacements = Object.values(normalized.replacements).reduce((a, b) => a + b, 0);
    if (totalReplacements > 0) {
        const breakdown = Object.entries(normalized.replacements).map(([k, v]) => `${k}=${v}`).join(', ');
        console.log(`🧹 ATS normalization: ${totalReplacements} replacements (${breakdown})`);
    }

    await renderHtmlToPdf(html, outputPath, { format, baseDir: dirname(inputPath) });
}
