import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const tests = [];

// Exercise the compiled entrypoints without loading real provider, DB or crawler
// modules. An unexpected import or attempted I/O fails the isolated fixture.
async function fixtureProcess() {
    const { readFileSync } = await import('node:fs');
    const { pathToFileURL } = await import('node:url');
    const vm = await import('node:vm');
    const options = JSON.parse(readFileSync(0, 'utf8'));
    const trace = { reads: 0, detects: [], unexpected: [] };
    function forbid(name) {
        trace.unexpected.push(name);
        throw new Error('unexpected I/O in fixture: ' + name);
    }
    function readSnapshot() {
        trace.reads++;
        if (trace.reads > 1) {
            return { source: 'file', statement: 'a later flush', jobsExtracted: 2, successRatePct: 0, uptimeSeconds: null };
        }
        if (options.source === 'none') {
            return { source: 'none', statement: 'no measurements', jobsExtracted: 0, successRatePct: null, uptimeSeconds: null };
        }
        return { source: options.source, statement: 'first sample', jobsExtracted: 17, successRatePct: 100, uptimeSeconds: null };
    }
    const context = vm.createContext({ options, trace, forbid, readSnapshot, process: { argv: [] } });
    const blockedModules = {
        'node:path': ['resolve', 'join'],
        './db.js': ['query', 'pingDb', 'closeDb'],
        './portalVerifier.js': ['verifyPortalSlugs', 'printVerificationResults', 'runAddCommand'],
        './portalValidator.js': ['validatePortalsFile', 'printValidationResult', 'runSelfTest'],
        './applicationTracker.js': ['syncTracker', 'queryTracker', 'historyTracker', 'exportTracker'],
        './trackerMerge.js': ['mergeTrackerAdditions'],
        './trackerDedup.js': ['dedupTracker'],
        './followupCadence.js': ['cadenceTracker'],
        './reconcilePipeline.js': ['reconcileTracker'],
        '../services/jdEvaluator.js': ['evaluateTracker'],
        './pdfGenerator.js': ['generatePdf'],
        './coverLetterGenerator.js': ['generateCoverLetter'],
        './patternAnalyzer.js': ['analyzePatterns'],
        './reverseAtsScanner.js': ['scanAts'],
        './reportNumReserver.js': ['reserveNumCli'],
        './livenessChecker.js': ['checkLiveness'],
    };
    const mocks = Object.fromEntries(Object.entries(blockedModules).map(([name, fields]) => [
        name, fields.map((key) => 'export const ' + key + ' = () => forbid(' + JSON.stringify(name + ':' + key) + ');').join('\n'),
    ]));
    Object.assign(mocks, {
        '../config/env.js': '',
        'dotenv/config': '',
        'node:fs': 'export const existsSync = () => false; export const readFileSync = mkdirSync; function mkdirSync() { return forbid("fs"); } export { mkdirSync }; export const writeFileSync = statSync; function statSync() { return forbid("fs"); } export { statSync };',
        'crawlee': 'export const log = {};',
        './entrypoint.js': 'export const isDirectExecution = () => false;',
        './statePaths.js': 'export const healthReportFile = () => "/fixture/health-report.json";',
        './metrics.js': 'export const currentOrStoredSnapshot = readSnapshot;',
        './healthCheck.js': 'export const evaluateHealthSnapshot = (snapshot) => ({ snapshot, severity: snapshot.source === "none" ? "degraded" : snapshot.successRatePct === 0 ? "critical" : "healthy", checks: [] }); export const getHealthStatus = () => evaluateHealthSnapshot(readSnapshot());',
        './dedup.js': 'export const getDedupStats = () => ({ storeSize: 0 });',
        './dedupStore.js': 'export const getStoreSize = () => 0;',
        './domainQueue.js': 'export const getAllDomainStats = () => [];',
        './rateLimitHandler.js': 'export const getViolationHistory = () => [];',
        '../providers/index.js': [
            'export const fetchJobsForEntry = () => forbid("provider fetch");',
            'export async function loadProviders() {',
            '  if (options.loadFailure) throw Error("synthetic adapter load failure");',
            '  return ["greenhouse", "lever", "ashby", "workday", "other"].map(id => ({',
            '    id, fetch() { return forbid("adapter fetch"); },',
            '    detect(entry) { trace.detects.push(id);',
            '       if (options.detectFailure && id === "lever") throw Error("synthetic detection failure");',
            '       return { api: entry.careers_url }; }',
            '  }));',
            '}',
        ].join('\n'),
    });

    const entry = new vm.SourceTextModule(readFileSync(options.file, 'utf8'), {
        context,
        initializeImportMeta(meta) { meta.url = pathToFileURL(options.file).href; },
    });
    await entry.link((name) => {
        if (!Object.hasOwn(mocks, name)) throw new Error('unmocked fixture import: ' + name);
        return new vm.SourceTextModule(mocks[name], { context });
    });
    await entry.evaluate();
    const result = await entry.namespace[options.invoke](options.strict);
    console.log(JSON.stringify({ result, trace }));
}

function runFixture(options) {
    const run = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '-e', '(' + fixtureProcess + ')()'], {
        input: JSON.stringify(options), encoding: 'utf8',
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.deepEqual(out.trace.unexpected, []);
    return out;
}

tests.push({
    name: 'monitor computes health from the same live, stored or unavailable sample it displays',
    run: () => {
        for (const source of ['live', 'file', 'none']) {
            const { result, trace } = runFixture({ file: 'dist/utils/reportGenerator.js', invoke: 'generateMonitorReport', source });
            assert.equal(trace.reads, 1);
            assert.equal(result.dataSource, source);
            assert.deepEqual(result.health.snapshot, result.metrics);
            assert.equal(result.summary.successRatePct, result.health.snapshot.successRatePct);
            assert.equal(result.summary.severity, source === 'none' ? 'degraded' : 'healthy');
        }
    },
});

tests.push({
    name: 'provider verification reports fixture evidence without contacting providers',
    run: () => {
        const opt = { file: 'dist/utils/pipeline.js', invoke: 'verifyProviders' };
        const { result, trace } = runFixture(opt);
        assert.deepEqual(trace.detects, ['greenhouse', 'lever', 'ashby', 'workday']);
        assert.deepEqual(result.evidence, { mode: 'adapter-fixture', liveChecked: false, sampleDetectionChecks: 4 });
        assert.equal(result.errors, 0);
        assert.equal(result.warnings, 0);
        assert.equal(result.passes, 10);

        const strict = runFixture({ ...opt, strict: true, detectFailure: true });
        assert.equal(strict.result.errors, 1);
        assert.equal(strict.result.evidence.sampleDetectionChecks, 4);

        const failed = runFixture({ ...opt, loadFailure: true });
        assert.equal(failed.result.errors, 1);
        assert.deepEqual(failed.result.evidence, { mode: 'adapter-fixture', liveChecked: false, sampleDetectionChecks: 0 });
        assert.deepEqual(failed.trace.detects, []);
    },
});

export default tests;
