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
        if (!/commitScan\(/.test(source)) throw new Error('scanner does not use the commit step');
        if (!/if \(!opts\.dryRun\)/.test(source)) throw new Error('dry run is not honoured');
        if (!/saved\.added === 0/.test(source)) throw new Error('CLI does not report an empty save honestly');
    },
});

export default tests;
