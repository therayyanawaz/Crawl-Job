import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFailures, recordFailure, replayFailures } from '../dist/utils/persistenceDeadLetter.js';
import { acquireReplayGuard, advisoryKey } from '../dist/utils/runLock.js';

const job = n => ({ title: n, url: 'https://example.invalid/' + n });
const append = n => recordFailure(job(n), { outcome: 'retryable' }, 'offline');
const ok = async () => ({outcome: 'already_present'});
const guard = async () => ({check: async () => {}, release: async () => {}});
const cases = [];
function scenario(name, run) {
    cases.push({name, run: async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-queue-'));
        const file = path.join(dir, 'queue.jsonl');
        const original = process.env.PERSIST_DEAD_LETTER;
        process.env.PERSIST_DEAD_LETTER = file;
        try { await run(file); } finally {
            if (original === undefined) delete process.env.PERSIST_DEAD_LETTER;
            else process.env.PERSIST_DEAD_LETTER = original;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }});
}
for (const retainFailure of [false, true]) {
    scenario('append during replay survives ' + (retainFailure ? 'partial' : 'complete') + ' recovery', async file => {
        append('seed');
        if (retainFailure) append('refused');
        const originalMode = fs.statSync(file).mode & 0o777;
        let appended = false;
        const summary = await replayFailures({}, async entry => {
            if (!appended) { append('next'); appended = true; }
            return { outcome: entry.title === 'refused' ? 'permanent' : 'inserted' };
        }, guard);
        assert.deepEqual(summary, {attempted: retainFailure ? 2 : 1, recovered: 1, remaining: retainFailure ? 2 : 1});
        assert.deepEqual(readFailures().map(e => e.job.title), retainFailure ? ['refused','next'] : ['next']);
        assert.equal(fs.statSync(file).mode & 0o777, originalMode);
        const next = await replayFailures({}, ok, guard);
        assert.equal(next.recovered, summary.remaining);
        assert.equal(fs.existsSync(file), false);
    });
}
scenario('duplicate lines remain distinct and malformed bytes are preserved verbatim', async file => {
    const duplicate = Buffer.from(JSON.stringify({job: job('dupe')}) + '\r\n');
    const invalid = Buffer.from([0xff,0x00,0x0d,0x0a]);
    fs.writeFileSync(file, Buffer.concat([duplicate, invalid, duplicate, Buffer.from('null\n{"job":{}}\n{"torn": ')]));
    let count = 0;
    const result = await replayFailures({}, async () => {
        if (++count === 1) append('later');
        return {outcome: count === 1 ? 'already_present' : 'retryable'};
    }, guard);
    assert.deepEqual(result, {attempted: 2, recovered: 1, remaining: 2});
    const next = fs.readFileSync(file);
    const prefix = Buffer.concat([invalid, duplicate, Buffer.from('null\n{"job":{}}\n{"torn": \n')]);
    assert.ok(next.subarray(0, prefix.length).equals(prefix));
    assert.deepEqual(readFailures().map(e => e.job.title), ['dupe','later']);
});
for (const action of ['truncate', 'replace', 'remove']) {
    scenario('refuses to consume a queue changed by ' + action, async file => {
        append('old');
        const before = fs.readFileSync(file);
        let released = false;
        await assert.rejects(replayFailures({}, async () => {
            if (action === 'replace') { fs.renameSync(file, file + '.old'); fs.writeFileSync(file, before); }
            if (action === 'truncate') fs.writeFileSync(file, 'replacement');
            if (action === 'remove') fs.unlinkSync(file);
            return {outcome: 'inserted'};
        }, async () => ({check: async () => {}, release: async () => { released = true; }})), /refusing to rewrite/);
        assert.ok(released);
        if (action === 'remove') assert.equal(fs.existsSync(file), false);
        else assert.deepEqual(fs.readFileSync(file), action === 'replace' ? before : Buffer.from('replacement'));
    });
}
scenario('contention, failed persistence and lost lock cannot remove data', async file => {
    append('seed');
    const before = fs.readFileSync(file);
    let releaseCount = 0, calls = 0;
    const reject = async () => { throw Error('refused'); };
    await assert.rejects(replayFailures({}, async () => {calls++; return ok();}, reject), /refused/);
    assert.equal(calls, 0);
    const lease = check => async () => ({check, release: async () => {releaseCount++;}});
    await assert.rejects(replayFailures({}, reject, lease(async () => {})), /refused/);
    await assert.rejects(replayFailures({}, ok, lease(reject)), /refused/);
    assert.equal(releaseCount, 2);
    assert.deepEqual(fs.readFileSync(file), before);
});
scenario('no work needs no connection, including malformed-only CLI input', async file => {
    const noConnection = async () => { throw Error('unexpected lock'); };
    assert.equal((await replayFailures({}, ok, noConnection)).attempted, 0);
    const text = 'not json\nnull\n';
    fs.writeFileSync(file, text);
    const result = spawnSync(process.execPath,['scripts/replay-failures.mjs'], {
        encoding:'utf8', env:{...process.env, DATABASE_URL:'postgres://nobody@127.0.0.1:1/not_used'}
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout,/no replayable failures/);
    assert.equal(fs.readFileSync(file,'utf8'),text);
});
scenario('CLI loads the alternate dotenv queue and honors an exported path first', async file => {
    const configured = path.join(path.dirname(file), 'custom.env');
    fs.writeFileSync(configured, 'PERSIST_DEAD_LETTER=' + JSON.stringify(file) + '\n');
    fs.writeFileSync(file, 'not json\n');
    const env = { ...process.env, DOTENV_CONFIG_PATH: configured, DOTENV_CONFIG_OVERRIDE: 'false' };
    delete env.PERSIST_DEAD_LETTER;
    const run = overrides => spawnSync(process.execPath, ['scripts/replay-failures.mjs'], {
        encoding: 'utf8',
        env: { ...env, ...overrides },
    });
    const fromConfig = run({});
    assert.equal(fromConfig.status, 0, fromConfig.stderr);
    assert.match(fromConfig.stdout + fromConfig.stderr, /line 1 is not a replayable record/);
    assert.match(fromConfig.stdout, /no replayable failures/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'not json\n');
    const fromShell = run({ PERSIST_DEAD_LETTER: file + '.missing' });
    assert.equal(fromShell.status, 0, fromShell.stderr);
    assert.match(fromShell.stdout, /no replayable failures/);
    assert.doesNotMatch(fromShell.stdout + fromShell.stderr, /not a replayable record/);
});
scenario('dedicated session uses crawl namespace and ends on refusal, error and release', async () => {
    for (const state of ['busy','query-error','connect-error','lost','ok']) {
        const client = new EventEmitter();
        const queries = [];
        let ended = 0;
        client.connect = async () => { if (state === 'connect-error') throw Error(state); };
        client.end = async () => {ended++; client.emit('end');};
        client.query = async (sql, args) => {
            queries.push([sql,args]);
            if (state === 'query-error') throw Error(state);
            return {rows:[{ok:state !== 'busy'}]};
        };
        if (['busy','query-error','connect-error'].includes(state)) {
            await assert.rejects(acquireReplayGuard(() => client));
        } else {
            const lease = await acquireReplayGuard(() => client);
            assert.deepEqual(queries[0], ['SELECT pg_try_advisory_lock($1) AS ok',[advisoryKey('crawl')]]);
            if (state === 'lost') {
                client.emit('error',new Error('session lost'));
                await assert.rejects(lease.check(),/lost the writer lock/);
            } else await lease.check();
            await lease.release();
        }
        assert.equal(ended,1,state);
    }
});
export default cases;
