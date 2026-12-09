/** W33 — report numbering and artifact references are one identity. */

const tests = [];

async function withReportsDir(fn) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crawljob-reports-'));
    const reportsDir = path.join(root, 'reports');
    fs.mkdirSync(reportsDir, { recursive: true });
    try {
        const ra = await import('../dist/utils/reportArtifacts.js');
        return await fn({ ra, root, reportsDir, fs });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

const nameFor = (num) => `${num}-acme-2026-01-02.md`;

tests.push({
    name: 'the number, the filename and the link are created in one atomic step',
    run: async () => {
        await withReportsDir(async ({ ra, reportsDir, fs }) => {
            const a = ra.allocateReportNumber(reportsDir, nameFor);
            if (a.number !== 1) throw new Error('first allocation = ' + a.number);
            const files = fs.readdirSync(reportsDir);
            if (files.length !== 1 || !/^001-/.test(files[0])) throw new Error('report file not created atomically: ' + files.join(','));
            const body = fs.readFileSync(a.reportFile, 'utf8');
            if (!body.startsWith('# Placeholder report 001')) throw new Error('placeholder content missing');
            const b = ra.allocateReportNumber(reportsDir, nameFor);
            if (b.number !== 2) throw new Error('concurrent allocation collided: ' + b.number);
            a.release();
            b.release();
            if (fs.readdirSync(reportsDir).length !== 0) throw new Error('released numbers were not removed');
        });
    },
});

tests.push({
    name: 'a committed allocation is never removed by release',
    run: async () => {
        await withReportsDir(async ({ ra, reportsDir, fs }) => {
            const a = ra.allocateReportNumber(reportsDir, nameFor);
            fs.writeFileSync(a.reportFile, '# Evaluation: Acme\n');
            a.commit();
            a.release();
            if (!fs.existsSync(a.reportFile)) throw new Error('a written report was deleted');
        });
    },
});

tests.push({
    name: 'allocation skips numbers already used by report files',
    run: async () => {
        await withReportsDir(async ({ ra, reportsDir, fs }) => {
            fs.writeFileSync(`${reportsDir}/007-acme-2026-01-01.md`, 'x');
            const a = ra.allocateReportNumber(reportsDir, nameFor);
            if (a.number !== 8) throw new Error('allocated ' + a.number + ' despite 007 existing');
            a.release();
        });
    },
});

tests.push({
    name: 'artifact references resolve to the file that exists, or say why not',
    run: async () => {
        await withReportsDir(async ({ ra, root, reportsDir, fs }) => {
            fs.writeFileSync(`${reportsDir}/035-acme-2026-01-02.md`, '# Evaluation');
            const roots = { projectRoot: root, reportsDir };
            const cases = [
                ['[035](reports/035-acme-2026-01-02.md)', true],
                ['[035](035-acme-2026-01-02.md)', true],
                ['[035](reports/035-missing-2026-01-02.md)', false],
                ['[site](https://example.com)', null],
                ['', false],
            ];
            for (const [ref, expectFound] of cases) {
                const resolved = ra.resolveArtifactReference(ref, roots);
                if (expectFound === null) continue;
                if (expectFound && !resolved.path) throw new Error(ref + ' did not resolve: ' + resolved.reason);
                if (!expectFound && resolved.path) throw new Error(ref + ' resolved to a non-existent file');
            }
            const missing = ra.resolveArtifactReference('[9](reports/999-nope.md)', roots);
            if (!/no file matches/.test(missing.reason)) throw new Error('dangling reason is not explicit: ' + missing.reason);
        });
    },
});

tests.push({
    name: 'the audit reports dangling links and unwritten placeholder reports',
    run: async () => {
        await withReportsDir(async ({ ra, root, reportsDir, fs }) => {
            fs.writeFileSync(`${reportsDir}/001-acme-2026-01-02.md`, '# Evaluation: Acme');
            const allocation = ra.allocateReportNumber(reportsDir, (n) => `${n}-beta-2026-01-03.md`);
            const tracker = `${root}/applications.md`;
            fs.writeFileSync(tracker, [
                '| # | Date | Company | Role | Score | Status | PDF | Report | Notes |',
                '|---|---|---|---|---|---|---|---|---|',
                '| 1 | 2026-01-02 | Acme | SWE | 4/5 | Evaluated | ❌ | [001](reports/001-acme-2026-01-02.md) | |',
                '| 2 | 2026-01-02 | Ghost | QA | 3/5 | Evaluated | ❌ | [042](reports/042-ghost-2026-01-02.md) | |',
            ].join('\n'));
            const audit = ra.auditArtifacts([tracker], { projectRoot: root, reportsDir });
            if (audit.checked !== 2) throw new Error('checked=' + audit.checked);
            if (audit.dangling.length !== 1 || !audit.dangling[0].reference.includes('042')) {
                throw new Error('dangling links: ' + JSON.stringify(audit.dangling));
            }
            if (audit.placeholders.length !== 1) throw new Error('unwritten placeholder reports: ' + JSON.stringify(audit.placeholders));
            allocation.commit();
        });
    },
});

tests.push({
    name: 'the evaluator allocates through this module, not a bare sentinel',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/services/jdEvaluator.ts', 'utf8');
        if (/RESERVED\.md/.test(source)) throw new Error('sentinel allocation still present');
        if (!/allocateReportNumber\(/.test(source)) throw new Error('evaluator does not use the allocator');
    },
});

export default tests;
