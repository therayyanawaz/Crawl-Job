/**
 * W48 — a bounded crash and recovery drill on disposable data.
 *
 * A real child process writes dead-letter entries and is SIGKILLed mid-run.
 * A second process then reads what survived and replays it. The point is not
 * speed: it is that a hard kill loses no complete record, and that corrupt
 * lines are reported rather than deleted.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MODULE = pathToFileURL(path.resolve('dist/utils/persistenceDeadLetter.js')).href;

const tests = [];

const TEST_GUARD = "const guard = async () => ({ check: async () => {}, release: async () => {} });";

const JOB = {
    title: 'Backend Engineer',
    company: 'Example',
    location: 'Remote',
    url: 'https://example.invalid/jobs/1',
    source: 'fixture',
    description: 'x'.repeat(40),
};

function tempState() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'crash-'));
    const file = path.join(dir, 'persistence-failures.jsonl');
    return { dir, file };
}

function runNode(args, env) {
    return spawnSync(process.execPath, args, {
        cwd: process.cwd(),
        env: { ...process.env, ...env },
        encoding: 'utf8',
    });
}

tests.push({
    name: 'a hard kill mid-write loses no complete dead-letter record',
    run: async () => {
        const { dir, file } = tempState();
        const worker = path.join(dir, 'worker.mjs');
        writeFileSync(worker, [
            "import { recordFailure } from " + JSON.stringify(MODULE) + ";",
            'const job = ' + JSON.stringify(JOB) + ';',
            'for (let i = 0; i < 500; i++) {',
            "    recordFailure({ ...job, url: job.url + '?i=' + i }, { outcome: 'failed', reason: 'db down' }, 'crash-run');",
            "    if (i === 200) process.kill(process.pid, 'SIGKILL');",
            '}',
        ].join('\n'), 'utf8');

        const killed = runNode([worker], { PERSIST_DEAD_LETTER: file });
        if (killed.signal === null && killed.status === 0) throw new Error('the worker was not killed');
        if (!existsSync(file)) throw new Error('the worker wrote nothing: ' + killed.stderr);

        const text = readFileSync(file, 'utf8');
        if (!text.endsWith('\n')) throw new Error('the last record was cut mid-line');
        const lines = text.split('\n').filter(Boolean);
        if (lines.length < 201) throw new Error('only ' + lines.length + ' records survived');
        for (const [index, line] of lines.entries()) {
            let entry;
            try {
                entry = JSON.parse(line);
            } catch {
                throw new Error('line ' + (index + 1) + ' is not whole');
            }
            if (entry.runId !== 'crash-run') throw new Error('line ' + (index + 1) + ' is not the record that was written');
        }

        // A fresh process replays: all of them recover, and the file is removed.
        const replay = path.join(dir, 'replay.mjs');
        writeFileSync(replay, [
            "import { replayFailures, readFailures } from " + JSON.stringify(MODULE) + ";",
            TEST_GUARD,
            "const before = readFailures().length;",
            "const summary = await replayFailures({}, async () => ({ outcome: 'inserted' }), guard);",
            "console.log(JSON.stringify({ before, summary }));",
        ].join('\n'), 'utf8');
        const replayed = runNode([replay], { PERSIST_DEAD_LETTER: file });
        if (replayed.status !== 0) throw new Error('replay failed: ' + replayed.stderr);
        const out = JSON.parse(replayed.stdout.trim().split('\n').pop());
        if (out.before !== lines.length) throw new Error('replay saw ' + out.before + ' of ' + lines.length);
        if (out.summary.recovered !== lines.length || out.summary.remaining !== 0) {
            throw new Error('replay summary: ' + JSON.stringify(out.summary));
        }
        if (existsSync(file)) throw new Error('the replayed file was not cleared');
    },
});

tests.push({
    name: 'a corrupt dead-letter line survives replay and an interrupted replay keeps the queue',
    run: async () => {
        const { dir, file } = tempState();
        const script = path.join(dir, 'corrupt.mjs');
        writeFileSync(script, [
            "import { recordFailure, readFailures, replayFailures } from " + JSON.stringify(MODULE) + ";",
            'const job = ' + JSON.stringify(JOB) + ';',
            "recordFailure(job, { outcome: 'failed', reason: 'db down' }, 'corrupt-run');",
            "recordFailure({ ...job, url: job.url + '?2' }, { outcome: 'failed' }, 'corrupt-run');",
            "const fs = await import('node:fs');",
            "fs.appendFileSync(process.env.PERSIST_DEAD_LETTER, '{\"truncated\": ');",
            TEST_GUARD,
            'const before = readFailures().length;',
            "const good = await replayFailures({}, async () => ({ outcome: 'already_present' }), guard);",
            "const left = fs.readFileSync(process.env.PERSIST_DEAD_LETTER, 'utf8');",
            "const keep = await replayFailures({}, async () => ({ outcome: 'failed', reason: 'still down' }), guard);",
            'console.log(JSON.stringify({ before, good, left, keep, reread: readFailures().length }));',
        ].join('\n'), 'utf8');

        const result = runNode([script], { PERSIST_DEAD_LETTER: file });
        if (result.status !== 0) throw new Error('the drill failed: ' + result.stderr + result.stdout);
        const out = JSON.parse(result.stdout.trim().split('\n').pop());
        if (out.before !== 2) throw new Error('read ' + out.before + ' valid records, expected 2');
        if (out.good.recovered !== 2 || out.good.remaining !== 0) throw new Error('replay summary: ' + JSON.stringify(out.good));
        if (!out.left.includes('{"truncated": ')) throw new Error('the corrupt line was deleted by replay');
        if (out.keep.attempted !== 0) throw new Error('the corrupt line was replayed as a record');
        if (out.reread !== 0) throw new Error('the corrupt line became a record');
        if (!existsSync(file)) throw new Error('the queue file disappeared with the corrupt line in it');
    },
});

export default tests;
