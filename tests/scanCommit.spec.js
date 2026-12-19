/** W35 — the ATS scan commit is durable, incremental and consistent. */

const tests = [];
const offer = (url, title = 'Engineer', company = 'Acme') => ({ url, title, company, source: 'gh-full', location: 'Remote' });

tests.push({
    name: 'offers already in pipeline.md are not added a second time',
    run: async () => {
        const sc = await import('../dist/utils/scanCommit.js');
        const existing = '# Pipeline\n\n## Pendientes\n- [ ] https://x/1 | Acme | Engineer\n';
        const { fresh, duplicates } = sc.newOffersForPipeline(
            [offer('https://x/1'), offer('https://x/2')], existing, new Set());
        if (fresh.length !== 1 || fresh[0].url !== 'https://x/2') throw new Error('fresh=' + JSON.stringify(fresh));
        if (duplicates !== 1) throw new Error('duplicates=' + duplicates);
    },
});

tests.push({
    name: 'an interrupted run that re-runs adds nothing twice',
    run: async () => {
        const sc = await import('../dist/utils/scanCommit.js');
        const base = '# Pipeline\n\n## Pendientes\n';
        const first = sc.insertPipelineLines(base, [offer('https://x/1'), offer('https://x/2')].map(sc.pipelineLine));
        const second = sc.insertPipelineLines(first, [offer('https://x/1'), offer('https://x/3')].map(sc.pipelineLine));
        const urls = sc.parsePipelineRows(second).map((r) => r.url);
        if (urls.length !== 3) throw new Error('rows=' + urls.join(','));
        if (new Set(urls).size !== urls.length) throw new Error('duplicate rows written: ' + urls.join(','));
        const rows = sc.parsePipelineRows(second);
        if (rows[0].company !== 'Acme' || rows[0].role !== 'Engineer') throw new Error('row fields mangled: ' + JSON.stringify(rows[0]));
    },
});

tests.push({
    name: 'history rows are keyed by date and url',
    run: async () => {
        const sc = await import('../dist/utils/scanCommit.js');
        const once = sc.appendHistoryRows('', [offer('https://x/1')], '2026-01-02');
        const twice = sc.appendHistoryRows(once, [offer('https://x/1'), offer('https://x/2')], '2026-01-02');
        const lines = twice.trim().split('\n');
        if (lines[0] !== 'date\tsource\tcompany\ttitle\turl\tlocation') throw new Error('header=' + lines[0]);
        if (lines.length !== 3) throw new Error('history rows=' + (lines.length - 1) + ': ' + twice);
        const nextDay = sc.appendHistoryRows(twice, [offer('https://x/1')], '2026-01-03');
        if (nextDay.trim().split('\n').length !== 4) throw new Error('same URL on a new day was not recorded');
    },
});

tests.push({
    name: 'tabs and pipes from scraped titles cannot break a row',
    run: async () => {
        const sc = await import('../dist/utils/scanCommit.js');
        const line = sc.pipelineLine(offer('https://x/1', 'Engineer | Senior\tRemote', 'Acme|Inc'));
        if (line.split('|').length !== 3) throw new Error('row broke into extra cells: ' + line);
        const history = sc.appendHistoryRows('', [offer('https://x/1', 'A\tB')], '2026-01-02');
        const cells = history.trim().split('\n')[1].split('\t');
        if (cells.length !== 6) throw new Error('history row broke: ' + JSON.stringify(cells));
    },
});

tests.push({
    name: 'commitScan writes atomically and only what changed',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const sc = await import('../dist/utils/scanCommit.js');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crawljob-scan-'));
        try {
            const a = path.join(dir, 'pipeline.md');
            const b = path.join(dir, 'history.tsv');
            fs.writeFileSync(a, 'same');
            const written = sc.commitScan([
                { file: a, content: 'same' },
                { file: b, content: 'first' },
            ]);
            if (written.length !== 1 || written[0] !== b) throw new Error('wrote ' + JSON.stringify(written));
            if (fs.readFileSync(b, 'utf8') !== 'first') throw new Error('content not written');
            if (fs.readdirSync(dir).some((f) => f.endsWith('.tmp'))) throw new Error('temp file left behind');
            // A failing write must not leave a truncated file.
            let threw = false;
            try {
                sc.commitScan([{ file: b, content: 'second' }], () => { throw new Error('disk full'); });
            } catch { threw = true; }
            if (!threw) throw new Error('write failure was swallowed');
            if (fs.readFileSync(b, 'utf8') !== 'first') throw new Error('previous content lost');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'the scanner commits through this module and reports what it saved',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/reverseAtsScanner.ts', 'utf8');
        if (/appendToPipeline|appendToScanHistory/.test(source)) throw new Error('old append helpers still present');
        if (!/commitScanBatch\(/.test(source)) throw new Error('scanner does not use the recoverable commit step');
        if (!/saved\.added === 0/.test(source)) throw new Error('CLI does not report an empty save honestly');
    },
});


const pendingDate = '2026-01-02';
const accepted = { url: 'https://example.test/jobs/fresh', company: 'Example', title: 'Engineer', source: 'fixture' };

async function withScanFiles(run) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const sc = await import('../dist/utils/scanCommit.js');
    // Keep failure-injection paths physical even when the OS aliases its temporary directory.
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crawl-recovery-')));
    const paths = {
        pipeline: path.join(dir, 'data', 'pipeline.md'),
        history: path.join(dir, 'data', 'scan-history.tsv'),
        seen: path.join(dir, 'data', 'cache', 'seen-urls.json'),
        pending: path.join(dir, 'data', 'cache', 'ats-scan.pending.json'),
    };
    try {
        return await run({ fs, sc, paths, dir });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

for (const point of ['pending', 'pipeline', 'history', 'seen', 'remove']) {
    tests.push({
        name: 'ATS scan restart after interruption at ' + point,
        run: () => withScanFiles(async ({ fs, sc, paths }) => {
            const assert = (await import('node:assert/strict')).default;
            const io = {
                write(file, contents, options) {
                    if (file === paths[point]) throw Error('interrupted');
                    sc.writeFileAtomicSync(file, contents, options);
                },
                remove(file) {
                    if (point === 'remove') throw Error('interrupted');
                    fs.unlinkSync(file);
                },
            };
            assert.throws(() => sc.commitScanBatch(paths, [accepted], pendingDate, io), /interrupted/);
            if (point === 'pending') {
                for (const file of Object.values(paths)) assert.equal(fs.existsSync(file), false);
                // A failure before recording intent requires the normal scan to find the offer again.
                assert.deepEqual(sc.commitScanBatch(paths, [accepted], pendingDate), { added: 1, duplicates: 0 });
            } else {
                assert.equal(fs.existsSync(paths.pending), true);
                assert.equal(fs.existsSync(paths.seen), point === 'remove');
                assert.equal(sc.recoverPendingScan(paths), 1);
            }

            const pipeline = fs.readFileSync(paths.pipeline, 'utf8');
            const history = fs.readFileSync(paths.history, 'utf8');
            assert.deepEqual(sc.parsePipelineRows(pipeline).map(row => row.url), [accepted.url]);
            assert.deepEqual(history.trim().split('\n').slice(1).map(row => row.split('\t')[0]), [pendingDate]);
            assert.deepEqual(sc.readScanSeen(paths.seen), [accepted.url]);
            assert.equal(fs.existsSync(paths.pending), false);
            assert.equal(sc.recoverPendingScan(paths), 0);
            assert.deepEqual(sc.commitScanBatch(paths, [accepted], '2026-01-03'), { added: 0, duplicates: 1 });
            assert.equal(fs.readFileSync(paths.pipeline, 'utf8'), pipeline);
            assert.equal(fs.readFileSync(paths.history, 'utf8'), history);
        }),
    });
}

tests.push({
    name: 'ATS recovery keeps existing manual rows, prior history, and seen URLs without duplicating entries',
    run: () => withScanFiles(async ({ fs, sc, paths }) => {
        const assert = (await import('node:assert/strict')).default;
        const manual = '- [x] https://example.test/jobs/manual | Hand written | Preserve me';
        const manualUrl = 'https://example.test/jobs/manual';
        const prior = { url: 'https://example.test/jobs/prior', title: 'Prior entry' };
        const item = { ...accepted, company: 'Example\tGroup', location: 'India\nRemote', description: 'discard from journal' };
        const priorHistory = sc.appendHistoryRows('', [prior, item], pendingDate);
        const io = {
            write(file, content, options) {
                if (file === paths.pipeline) throw Error('interrupted');
                sc.writeFileAtomicSync(file, content, options);
            },
            remove: fs.unlinkSync,
        };
        sc.writeFileAtomicSync(paths.pipeline, '# Pipeline\n\n## Pendientes\n' + manual + '\n');
        sc.writeFileAtomicSync(paths.history, priorHistory);
        sc.writeFileAtomicSync(paths.seen, JSON.stringify([prior.url]));
        assert.throws(() => sc.commitScanBatch(paths, [item, item, { ...item, url: manualUrl }], pendingDate, io), /interrupted/);
        const savedJournal = fs.readFileSync(paths.pending, 'utf8');
        assert.equal(JSON.parse(savedJournal).offers.length, 1);
        assert.doesNotMatch(savedJournal, /discard from journal/);
        assert.equal(sc.recoverPendingScan(paths), 1);
        const pipeline = fs.readFileSync(paths.pipeline, 'utf8');
        assert.ok(pipeline.includes(manual));
        assert.deepEqual(sc.parsePipelineRows(pipeline).map(row => row.url).sort(), [accepted.url, manualUrl].sort());
        assert.equal(fs.readFileSync(paths.history, 'utf8'), priorHistory);
        assert.deepEqual(sc.readScanSeen(paths.seen), [prior.url, accepted.url]);
    }),
});

tests.push({
    name: 'ATS recovery refuses incompatible state and cannot replace an existing journal',
    run: () => withScanFiles(async ({ fs, sc, paths }) => {
        const assert = (await import('node:assert/strict')).default;
        for (const raw of [
            '{"partial":',
            JSON.stringify({ version: 2, date: pendingDate, offers: [accepted] }),
            JSON.stringify({ version: 1, date: '2026-02-31', offers: [accepted] }),
            JSON.stringify({ version: 1, date: pendingDate, offers: [{ ...accepted, title: 3 }] }),
        ]) {
            sc.writeFileAtomicSync(paths.pending, raw);
            assert.throws(() => sc.recoverPendingScan(paths), /Invalid or unsupported pending ATS scan/);
            assert.throws(() => sc.commitScanBatch(paths, [accepted], pendingDate), /pending ATS scan/);
            assert.throws(() => sc.writeFileAtomicSync(paths.pending, 'would replace', { exclusive: true }), { code: 'EEXIST' });
            assert.equal(fs.readFileSync(paths.pending, 'utf8'), raw);
            [paths.pipeline, paths.history, paths.seen].forEach(file => assert.equal(fs.existsSync(file), false));
        }
        const valid = JSON.stringify({ version: 1, date: pendingDate, offers: [accepted] });
        sc.writeFileAtomicSync(paths.pending, valid);
        sc.writeFileAtomicSync(paths.seen, '["previous", 42]');
        assert.throws(() => sc.recoverPendingScan(paths), /Invalid seen-URL cache/);
        assert.equal(fs.readFileSync(paths.pending, 'utf8'), valid);
        assert.equal(fs.readFileSync(paths.seen, 'utf8'), '["previous", 42]');
        assert.equal(fs.existsSync(paths.pipeline), false);
        assert.equal(fs.existsSync(paths.history), false);
    }),
});

tests.push({
    name: 'ATS entry point preserves dry-run state and recovers before a zero-feed run on a later date',
    run: () => withScanFiles(async ({ fs, sc, paths, dir }) => {
        const assert = (await import('node:assert/strict')).default;
        const { spawnSync } = await import('node:child_process');
        const record = JSON.stringify({ version: 1, date: pendingDate, offers: [accepted] });
        sc.writeFileAtomicSync(paths.pending, record);
        const launch = (dryRun) => spawnSync(process.execPath, ['--input-type=module', '-e', [
            "globalThis.fetch = () => { throw new Error('Network not allowed') };",
            "const { reverseAtsScan } = await import('./dist/utils/reverseAtsScanner.js');",
            "const scan = await reverseAtsScan({ ats: [], dryRun: " + dryRun + " });",
            "if (scan.totalCompanies !== 0) process.exitCode = 1;",
        ].join('\n')], {
            env: { ...process.env, CRAWL_JOB_TRACKER_DIR: dir },
            encoding: 'utf8',
            timeout: 10_000,
        });
        assert.equal(launch(true).status, 0);
        assert.equal(fs.readFileSync(paths.pending, 'utf8'), record);
        [paths.pipeline, paths.history, paths.seen].forEach(file => assert.equal(fs.existsSync(file), false));

        assert.equal(launch(false).status, 0);
        assert.equal(fs.existsSync(paths.pending), false, 'pending batch must finish without rediscovery');
        assert.deepEqual(sc.parsePipelineRows(fs.readFileSync(paths.pipeline, 'utf8')).map(row => row.url), [accepted.url]);
        assert.ok(fs.readFileSync(paths.history, 'utf8').includes(pendingDate + '\t'));
        assert.deepEqual(sc.readScanSeen(paths.seen), [accepted.url]);
    }),
});

tests.push({
    name: 'ATS state replacement preserves existing modes; journal and new cache are owner-only',
    run: () => withScanFiles(async ({ fs, sc, paths }) => {
        const assert = (await import('node:assert/strict')).default;
        if (process.platform === 'win32') {
            const { SkipError } = await import('./harness.mjs');
            throw new SkipError('POSIX permission modes are not available');
        }
        const mode = (file) => fs.statSync(file).mode & 0o777;
        const io = {
            write: sc.writeFileAtomicSync,
            remove() { throw Error('interrupted'); },
        };
        sc.writeFileAtomicSync(paths.pipeline, '# Pipeline\n\n## Pendientes\n');
        fs.chmodSync(paths.pipeline, 0o640);
        assert.throws(() => sc.commitScanBatch(paths, [accepted], pendingDate, io), /interrupted/);
        assert.equal(mode(paths.pending), 0o600);
        assert.equal(mode(paths.seen), 0o600);
        assert.equal(mode(paths.pipeline), 0o640);
        assert.equal(sc.recoverPendingScan(paths), 1);
        const next = { ...accepted, url: 'https://example.test/jobs/second' };
        assert.deepEqual(sc.commitScanBatch(paths, [next], pendingDate), { added: 1, duplicates: 0 });
        assert.equal(mode(paths.seen), 0o600);
        assert.equal(mode(paths.pipeline), 0o640);
    }),
});

tests.push({
    name: 'pipeline identity is the posting URL in pending, manually checked and processed report rows',
    run: () => withScanFiles(async ({ sc }) => {
        const assert = (await import('node:assert/strict')).default;
        const pending = 'https://example.test/jobs/pending';
        const manual = 'https://example.test/jobs/manual';
        const processed = 'https://example.test/jobs/a%2Fb?q=a%7Cb#not-the-report';
        const lines = [
            '# Pipeline',
            '## Pending',
            '- [ ] ' + pending + ' | Empresa | Developer',
            '- [X] ' + manual + ' | 東京 | Engineer',
            '## Processed',
            '- [x] [7](reports/007-equipo.md) | ' + processed + ' | Müller | Técnico | 4/5 | PDF ✅',
            '- [ ] [7](reports/007-equipo.md) | https://example.test/jobs/unchecked-link | A | R',
            '- [x] [8](reports/009-unmatched.md) | https://example.test/jobs/unmatched | A | R',
            '- [x] [9](elsewhere/009-not-a-report.md) | https://example.test/jobs/wrong-path | A | R',
            '- [x] [ten](reports/010-ten.md) | https://example.test/jobs/nonnumeric | A | R',
            '- [x] [11](reports/011-missing-role.md) | https://example.test/jobs/missing-role | A',
            '- [x] [12](reports/012-invalid-url.md) | http:// | A | R',
            '- [x] [13](reports/013-ambiguous.md) | | https://example.test/jobs/shifted-url | R',
            '- [x] [14](reports/014-empty-labels.md) | https://example.test/jobs/empty-labels |  |  | 1/5 | PDF ❌',
            '',
        ];
        const existing = lines.join('\r\n');
        assert.deepEqual(sc.parsePipelineRows(existing), [
            { url: pending, company: 'Empresa', role: 'Developer' },
            { url: manual, company: '東京', role: 'Engineer' },
            { url: processed, company: 'Müller', role: 'Técnico' },
            { url: 'https://example.test/jobs/empty-labels', company: '', role: '' },
        ]);
        const offer = { ...accepted, url: processed };
        assert.deepEqual(sc.newOffersForPipeline([offer], existing, new Set()), { fresh: [], duplicates: 1 });
        assert.equal(sc.insertPipelineLines(existing, [sc.pipelineLine(offer)]), existing);
    }),
});

tests.push({
    name: 'fresh offers use the existing English or Spanish pending heading and line endings',
    run: () => withScanFiles(async ({ sc }) => {
        const assert = (await import('node:assert/strict')).default;
        for (const { heading, eol } of [{ heading: 'Pending', eol: '\r\n' }, { heading: 'Pendientes', eol: '\n' }]) {
            const before = ['# Tracker', '## ' + heading, '', 'Unrelated café note', '## Processed', ''].join(eol);
            assert.equal(sc.insertPipelineLines(before, [sc.pipelineLine(accepted)]),
                ['# Tracker', '## ' + heading, sc.pipelineLine(accepted), '', 'Unrelated café note', '## Processed', ''].join(eol));
        }
    }),
});

tests.push({
    name: 'recovery finishes history for an offer reconciled after the interrupted pipeline write',
    run: () => withScanFiles(async ({ fs, sc, paths, dir }) => {
        const assert = (await import('node:assert/strict')).default;
        const { spawnSync } = await import('node:child_process');
        const { devNull } = await import('node:os');
        const { join } = await import('node:path');
        const reportDir = join(dir, 'reports');
        const state = join(dir, 'batch-state.tsv');
        const item = { ...accepted, title: 'Ingénieur', company: 'São Paulo' };
        const manual = '- [x] https://example.test/jobs/manual | Hand written | Keep exactly';
        sc.writeFileAtomicSync(paths.pipeline, '# Pipeline\n\n## Pendientes\n' + manual + '\n\n## Procesadas\n');
        fs.mkdirSync(reportDir);
        fs.writeFileSync(join(reportDir, '007-role.md'), '# Report\n\n**PDF:** available\n');
        fs.writeFileSync(state, 'id\turl\tstatus\tstarted_at\tcompleted_at\treport_num\tscore\terror\tretries\n' +
            'row\t' + item.url + '\tcompleted\t\t\t007\t4\t\t0\n');

        const io = {
            write(file, content, options) {
                if (file === paths.history) throw Error('interrupted after pipeline write');
                sc.writeFileAtomicSync(file, content, options);
            },
            remove: fs.unlinkSync,
        };
        assert.throws(() => sc.commitScanBatch(paths, [item], pendingDate, io), /interrupted/);
        assert.equal(fs.existsSync(paths.pending), true);
        assert.equal(fs.existsSync(paths.history), false);
        assert.equal(fs.existsSync(paths.seen), false);

        // A hand-edited pending row can legitimately have blank labels; reconcile
        // copies those cells as-is into its checked report row.
        const partial = fs.readFileSync(paths.pipeline, 'utf8');
        assert.ok(partial.includes(sc.pipelineLine(item)));
        fs.writeFileSync(paths.pipeline, partial.replace(sc.pipelineLine(item), '- [ ] ' + item.url + ' |  | '));

        const out = spawnSync(process.execPath, [
            'dist/utils/pipeline.js', 'tracker', 'reconcile', '--state', state, '--pipeline', paths.pipeline,
        ], {
            encoding: 'utf8',
            timeout: 10_000,
            env: {
                ...process.env, DOTENV_CONFIG_PATH: devNull,
                CRAWL_JOB_TRACKER_DIR: dir, CRAWL_JOB_REPORTS_DIR: reportDir,
            },
        });
        assert.equal(out.status, 0, out.error?.message || out.stderr || out.stdout);
        const reconciled = fs.readFileSync(paths.pipeline);
        const rendered = reconciled.toString('utf8');
        const checked = '- [x] [7](reports/007-role.md) | ' + item.url + ' |  |  | 4/5 | PDF ✅';
        assert.ok(rendered.includes(checked), rendered);
        assert.ok(rendered.includes(manual), rendered);
        assert.doesNotMatch(rendered, /^- \[ \]/m);

        assert.equal(sc.recoverPendingScan(paths), 1);
        assert.deepEqual(fs.readFileSync(paths.pipeline), reconciled);
        const history = fs.readFileSync(paths.history, 'utf8');
        assert.deepEqual(history.split('\n').slice(1, -1).map(line => line.split('\t')), [
            [pendingDate, item.source, item.company, item.title, item.url, ''],
        ]);
        assert.deepEqual(sc.readScanSeen(paths.seen), [item.url]);
        assert.equal(sc.recoverPendingScan(paths), 0);

        fs.unlinkSync(paths.seen);
        assert.deepEqual(sc.commitScanBatch(paths, [item], '2026-01-03'), { added: 0, duplicates: 1 });
        assert.deepEqual(fs.readFileSync(paths.pipeline), reconciled);
        assert.equal(fs.readFileSync(paths.history, 'utf8'), history);
        assert.equal(fs.existsSync(paths.seen), false);
    }),
});

export default tests;
