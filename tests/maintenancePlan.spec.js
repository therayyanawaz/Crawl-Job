/** W39 — one plan drives preview and execution; dry runs never write. */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];

tests.push({
    name: 'cleanup never deletes in preview, and deletes exactly the planned set in apply',
    run: async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-plan-'));
        const archives = path.join(root, 'storage', 'archives', '2026', '01');
        mkdirSync(archives, { recursive: true });
        const old = new Date(Date.now() - 200 * 86_400_000);
        const fresh = new Date();
        const make = (name, when) => {
            const file = path.join(archives, name);
            writeFileSync(file, 'x'.repeat(64));
            utimesSync(file, when, when);
            return file;
        };
        const stale = make('old.tar.gz', old);
        const keep = make('new.tar.gz', fresh);

        process.env.CRAWLEE_STORAGE_DIR = path.join(root, 'storage');
        const { cleanupArchives } = await import('../dist/utils/cleanup.js');

        const preview = await cleanupArchives(90, true);
        if (!existsSync(stale) || !existsSync(keep)) throw new Error('a dry run deleted a file');
        if (preview.deletedArchives !== 0) throw new Error('a dry run reported deletions');

        const applied = await cleanupArchives(90, false);
        if (applied.deletedArchives !== 1) throw new Error('expected exactly one deletion, got ' + applied.deletedArchives);
        if (existsSync(stale)) throw new Error('the expired archive survived the apply');
        if (!existsSync(keep)) throw new Error('a fresh archive past the cutoff was deleted');
    },
});

tests.push({
    name: 'cleanup, upload and reconcile all select through the shared plan',
    run: async () => {
        const cleanup = readFileSync('src/utils/cleanup.ts', 'utf8');
        const upload = readFileSync('src/utils/cloudUpload.ts', 'utf8');
        if (!/buildPlan\(\s*'cleanup'/.test(cleanup)) throw new Error('cleanup does not build a plan');
        if (!/executePlan\(plan/.test(cleanup)) throw new Error('cleanup does not execute its plan');
        if (!/buildPlan\(\s*'upload'/.test(upload)) throw new Error('uploads do not build a plan');
        if (!/executePlan\(plan/.test(upload)) throw new Error('uploads do not execute their plan');
        // The dry-run branch must come after the plan is executed in preview mode,
        // never a second hand-rolled loop.
        if (/for \(const c of eligible\)/.test(cleanup)) throw new Error('cleanup still has a second deletion loop');
    },
});

tests.push({
    name: 'a dry run of executor never calls the mutator',
    run: async () => {
        const { buildPlan, executePlan } = await import('../dist/utils/operationPlan.js');
        const plan = buildPlan('cleanup', 'preview', 0, [{ id: 'a' }, { id: 'b' }]);
        let calls = 0;
        const report = await executePlan(plan, async () => { calls++; });
        if (calls !== 0) throw new Error('the mutator ran ' + calls + ' time(s) in preview mode');
        if (!report.outcomes.every((o) => o.status === 'skipped')) throw new Error('preview did not report every item as skipped');
        if (report.exitCode !== 0) throw new Error('a clean preview must not fail');
    },
});

tests.push({
    name: 'reconcile --fix --dry-run is read-only, --fix repairs, and archives are compared with their backups',
    run: async () => {
        // One root for both concerns: reconcilePipeline resolves its paths at
        // import time, so a single import must see a single consistent tree.
        const root = mkdtempSync(path.join(os.tmpdir(), 'recon-'));
        const dataDir = path.join(root, 'data');
        const batchDir = path.join(root, 'batch');
        const reportsDir = path.join(root, 'reports');
        const archDir = path.join(root, 'storage', 'archives', '2026', '02');
        for (const d of [dataDir, batchDir, reportsDir, archDir]) mkdirSync(d, { recursive: true });

        const pipeline = path.join(dataDir, 'pipeline.md');
        const state = path.join(batchDir, 'batch-state.tsv');
        writeFileSync(path.join(reportsDir, '003-acme-engineer.md'), '**Score:** 4.5/5\n**PDF:** not generated\n');
        writeFileSync(state, 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries\n' +
            'b1\thttps://jobs.example.com/1\tcompleted\t2026-02-01\t2026-02-02\t003\t4.5\t-\t0\n');
        writeFileSync(pipeline, [
            '# Pipeline',
            '',
            '## Pendientes',
            '- [ ] https://jobs.example.com/1 | Acme | Engineer',
            '',
            '## Procesadas',
            '',
        ].join('\n'));

        const archive = (name, manifest) => {
            const file = path.join(archDir, name);
            writeFileSync(file, 'archive-bytes');
            if (manifest) writeFileSync(file.replace('.tar.gz', '.manifest.json'), JSON.stringify(manifest));
        };
        archive('backed-up.tar.gz', { uploadedAt: '2026-02-01T00:00:00Z', uploadedBytes: 13 });
        archive('never-uploaded.tar.gz', null);
        archive('size-drift.tar.gz', { uploadedAt: '2026-02-01T00:00:00Z', uploadedBytes: 999 });

        process.env.CRAWL_JOB_TRACKER_DIR = root;
        process.env.CRAWLEE_STORAGE_DIR = path.join(root, 'storage');
        const { reconcileAll } = await import('../dist/utils/reconcilePipeline.js');

        const before = { pipeline: readFileSync(pipeline, 'utf8'), mtime: statSync(pipeline).mtimeMs };
        const dry = await reconcileAll(false);

        if (readFileSync(pipeline, 'utf8') !== before.pipeline) throw new Error('a dry run rewrote pipeline.md');
        if (statSync(pipeline).mtimeMs !== before.mtime) throw new Error('a dry run touched pipeline.md');
        if (readdirSync(dataDir).some((f) => f.includes('pre-reconcile.bak'))) throw new Error('a dry run left a backup file');
        const pending = dry.checks.find((c) => c.name === 'Pending reconciliation');
        if (!pending || !/pending reconciliation/.test(pending.message)) {
            throw new Error('the dry run did not report the reconciliation it withheld: ' + JSON.stringify(pending));
        }

        const parity = dry.checks.find((c) => c.name === 'Archive backup parity');
        if (!parity) throw new Error('no archive parity check');
        if (parity.status !== 'warn') throw new Error('unbacked and drifted archives were not flagged: ' + parity.message);
        if (!/1 missing_remote/.test(parity.message)) throw new Error('missing backups not counted: ' + parity.message);
        if (!/1 size_mismatch/.test(parity.message)) throw new Error('size drift not counted: ' + parity.message);
        if (!/Cloud availability was not checked/.test(parity.message)) throw new Error('local claims were presented as verified cloud state');

        const fixed = await reconcileAll(true);
        const after = readFileSync(pipeline, 'utf8');
        if (after === before.pipeline) throw new Error('--fix did not reconcile the pipeline');
        if (!/^## Procesadas[\s\S]*- \[x\] \[3\]/m.test(after)) throw new Error('the entry was not moved with its report: ' + after);
        if (!fixed.checks.some((c) => c.name.includes('Auto-fix applied'))) throw new Error('--fix was not reported');
    },
});

export default tests;
