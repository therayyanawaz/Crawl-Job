#!/usr/bin/env node
/**
 * W46 — documentation that cannot drift away from the code quietly.
 *
 * A guide is worth what its references are worth. These checks make the
 * machine-checkable part of that claim hold: every local link resolves, every
 * documented npm script exists, every documented dist command has a source,
 * the capability page is the rendered registry, every capability names files
 * and tests that exist, and the improvement ledger does not claim more than
 * it holds.
 *
 * Usage:
 *   node scripts/check-docs.mjs          # verify
 *   node scripts/check-docs.mjs --write  # regenerate docs/CAPABILITIES.md
 *   node scripts/check-docs.mjs --json
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const checked = [];

const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => existsSync(path.join(ROOT, rel));

const GUIDES = [
    'README.md',
    'docs/ARCHITECTURE.md',
    'docs/CONFIGURATION.md',
    'docs/OPERATIONS.md',
    'docs/PERFORMANCE.md',
    'docs/RUNTIME.md',
    'docs/FIRST_RUN.md',
    'docs/CAPABILITIES.md',
].filter(exists);

const pkg = JSON.parse(read('package.json'));
const scripts = pkg.scripts ?? {};

function check(name, fn) {
    checked.push(name);
    try {
        fn();
    } catch (err) {
        problems.push(name + ': ' + err.message);
    }
}

check('local links resolve', () => {
    const broken = [];
    for (const guide of GUIDES) {
        const text = read(guide);
        // Inline code and fenced blocks mention paths that are examples, not links.
        const withoutCode = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
        for (const match of withoutCode.matchAll(/\]\(([^)\s]+)\)/g)) {
            const target = match[1];
            if (/^(https?:|mailto:|#)/.test(target)) continue;
            const rel = target.split('#')[0];
            if (!rel) continue;
            const resolved = rel.startsWith('/') ? rel.slice(1) : path.posix.join(path.posix.dirname(guide), rel);
            if (!exists(resolved)) broken.push(guide + ' -> ' + target);
        }
    }
    if (broken.length > 0) throw new Error('broken links: ' + broken.join(', '));
});

check('documented npm scripts exist', () => {
    const missing = new Set();
    for (const guide of GUIDES) {
        for (const match of read(guide).matchAll(/npm run ([a-z][a-z0-9:-]*)/g)) {
            if (!(match[1] in scripts)) missing.add(guide + ': npm run ' + match[1]);
        }
    }
    if (missing.size > 0) throw new Error('scripts that do not exist: ' + [...missing].join(', '));
});

check('documented dist commands are built from source', () => {
    const missing = new Set();
    for (const guide of GUIDES) {
        for (const match of read(guide).matchAll(/node dist\/([A-Za-z0-9_/.-]+?)\.js/g)) {
            const source = 'src/' + match[1] + '.ts';
            if (!exists('dist/' + match[1] + '.js') && !exists(source)) missing.add(guide + ': dist/' + match[1] + '.js');
        }
    }
    if (missing.size > 0) throw new Error('commands with no source: ' + [...missing].join(', '));
});

const registry = JSON.parse(read('docs/CAPABILITIES.json'));
const STATUSES = ['implemented', 'partial', 'manual', 'not_implemented'];

check('every capability is evidence-backed and honest', () => {
    if (!Array.isArray(registry.capabilities) || registry.capabilities.length === 0) throw new Error('the registry is empty');
    const ids = new Set();
    for (const cap of registry.capabilities) {
        if (!cap.id) throw new Error('a capability has no id');
        if (ids.has(cap.id)) throw new Error(cap.id + ' is registered twice');
        ids.add(cap.id);
        if (!STATUSES.includes(cap.status)) throw new Error(cap.id + ' has status ' + cap.status);
        if (!Array.isArray(cap.where) || cap.where.length === 0) throw new Error(cap.id + ' names no implementation file');
        for (const file of cap.where) {
            if (!exists(file)) throw new Error(cap.id + ' points at ' + file + ', which does not exist');
        }
        if (!Array.isArray(cap.verified_by)) throw new Error(cap.id + ' has no verified_by list');
        for (const suite of cap.verified_by) {
            if (!exists(suite)) throw new Error(cap.id + ' claims ' + suite + ', which does not exist');
        }
        if (cap.status === 'implemented' && cap.verified_by.length === 0) {
            throw new Error(cap.id + ' is called implemented without a test');
        }
        if (cap.status !== 'implemented' && (!Array.isArray(cap.limitations) || cap.limitations.length === 0)) {
            throw new Error(cap.id + ' is ' + cap.status + ' but names no limitation');
        }
    }
});

const BT = String.fromCharCode(96);
const code = (text) => BT + text + BT;

function renderRegistry() {
    const lines = [
        '<!-- Generated by scripts/check-docs.mjs from docs/CAPABILITIES.json.',
             'Edit the JSON and run `npm run docs:write`; do not hand-edit this page. -->',
        '',
        '# Capabilities',
        '',
        'What this repository actually does, what proves it and where it stops.',
        'Status: `implemented` works and is tested; `partial` works with a documented',
        'limit; `manual` needs a human step; `not_implemented` does not exist.',
        '',
        '| Capability | Status | Implementation | Proven by |',
        '| --- | --- | --- | --- |',
    ];
    for (const cap of registry.capabilities) {
        const where = cap.where.map(code).join('<br>');
        const tests = cap.verified_by.length > 0 ? cap.verified_by.map(code).join('<br>') : '-';
        lines.push('| **' + cap.name + '**<br>' + code(cap.id) + ' | ' + cap.status + ' | ' + where + ' | ' + tests + ' |');
    }
    lines.push('', '## Limitations', '');
    for (const cap of registry.capabilities) {
        lines.push('### ' + cap.name + ' (' + code(cap.id) + ')', '');
        lines.push('- Status: **' + cap.status + '**');
        for (const limitation of cap.limitations ?? []) lines.push('- ' + limitation);
        lines.push('');
    }
    return lines.join('\n') + '\n';
}

const CAPABILITIES_MD = 'docs/CAPABILITIES.md';

if (process.argv.includes('--write')) {
    writeFileSync(path.join(ROOT, CAPABILITIES_MD), renderRegistry(), 'utf8');
    console.log('wrote ' + CAPABILITIES_MD + ' (' + registry.capabilities.length + ' capabilities)');
    process.exit(0);
}

check('the capability page is the registry, not a copy', () => {
    if (!exists(CAPABILITIES_MD)) throw new Error(CAPABILITIES_MD + ' is missing; run npm run docs:write');
    const rendered = renderRegistry();
    const actual = read(CAPABILITIES_MD);
    if (rendered !== actual) {
        throw new Error(CAPABILITIES_MD + ' does not match the registry; run npm run docs:write');
    }
    for (const cap of registry.capabilities) {
        if (!actual.includes(cap.id)) throw new Error(cap.id + ' is not shown on the capability page');
    }
});

check('the improvement ledger only claims what it holds', () => {
    const ledger = JSON.parse(read('docs/IMPROVEMENT_STATUS.json'));
    const verified = (ledger.work_packages ?? []).filter((w) => w.status === 'verified');
    // Report every gap at once: fixing one at a time hides how much is missing.
    const gaps = [];
    for (const work of verified) {
        if (!work.commit) gaps.push(work.task_id + ' is verified without a commit');
        if (!work.changes?.length) gaps.push(work.task_id + ' is verified without recorded changes');
        if (!work.tests?.length) gaps.push(work.task_id + ' is verified without recorded tests');
        if (!work.evidence_paths?.length) gaps.push(work.task_id + ' is verified without evidence paths');
        for (const evidence of work.evidence_paths ?? []) {
            if (!exists(evidence)) gaps.push(work.task_id + ' cites ' + evidence + ', which does not exist');
        }
    }
    if (verified.length === 0) gaps.push('the ledger records no verified package');
    if (gaps.length > 0) throw new Error(gaps.join('; '));
});

check('guides do not ship placeholders', () => {
    for (const guide of GUIDES) {
        const text = read(guide);
        if (/\b(TODO|TBD)\b/i.test(text) || /lorem ipsum/i.test(text)) throw new Error(guide + ' still contains a placeholder');
        if (text.includes('\uFFFD')) throw new Error(guide + ' contains replacement characters');
    }
});

const asJson = process.argv.includes('--json');
const summary = checked.length + ' documentation agreement(s) hold across ' + GUIDES.length + ' guides and ' + registry.capabilities.length + ' capabilities';
if (asJson) {
    console.log(JSON.stringify({ ok: problems.length === 0, guides: GUIDES.length, capabilities: registry.capabilities.length, checked: checked.length, problems }, null, 2));
} else {
    for (const problem of problems) console.log('  x ' + problem);
    console.log(problems.length === 0 ? 'OK ' + summary : problems.length + ' documentation problem(s); ' + summary);
}
process.exit(problems.length === 0 ? 0 : 1);
