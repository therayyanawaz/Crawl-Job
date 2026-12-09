/** W41 — one answer to the question of where state lives, plus a durable alert journal. */

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tests = [];

tests.push({
    name: 'CRAWLEE_STORAGE_DIR moves every state file, not just the archives',
    run: async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'state-'));
        const storage = path.join(root, 'elsewhere');
        process.env.CRAWLEE_STORAGE_DIR = storage;
        process.env.CRAWL_JOB_TRACKER_DIR = root;
        const sp = await import('../dist/utils/statePaths.js');

        const all = sp.describeStateRoots();
        if (all.length < 12) throw new Error('only ' + all.length + ' roots are described');
        for (const p of [sp.metricsSnapshotFile(), sp.healthReportFile(), sp.deadLetterFile(), sp.costLedgerFile(),
            sp.alertJournalFile(), sp.archivesRoot(), sp.dedupStoreFile(), sp.llmCacheDir()]) {
            if (!p.startsWith(storage)) throw new Error('state escaped the configured storage root: ' + p);
        }
        if (!sp.reportsDir().startsWith(root)) throw new Error('reports left the project root: ' + sp.reportsDir());
        if (!sp.pipelineFile().startsWith(root)) throw new Error('pipeline left the project root');
    },
});

tests.push({
    name: 'no module computes its own storage root any more',
    run: async () => {
        const offenders = [];
        const walk = (dir) => {
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) { walk(full); continue; }
                if (!entry.name.endsWith('.ts')) continue;
                if (full.endsWith(path.join('utils', 'statePaths.ts'))) continue;
                const text = readFileSync(full, 'utf8');
                if (/process\.cwd\(\),\s*['\"]storage['\"]/.test(text)) offenders.push(full);
            }
        };
        walk('src');
        if (offenders.length > 0) throw new Error('modules still hard-code cwd/storage: ' + offenders.join(', '));
    },
});

tests.push({
    name: 'the metrics snapshot is read from the configured root, not from the cwd',
    run: async () => {
        // A fresh process: modules resolve their paths once, at import.
        const { execFileSync } = await import('node:child_process');
        const root = mkdtempSync(path.join(os.tmpdir(), 'metrics-root-'));
        const storage = path.join(root, 'custom-storage');
        mkdirSync(storage, { recursive: true });
        writeFileSync(path.join(storage, 'metrics-snapshot.json'), JSON.stringify({
            snapshotAt: new Date().toISOString(), requestsStarted: 2, requestsSucceeded: 2, requestsFailed: 0,
            jobsExtracted: 5, jobsDeduplicated: 0,
        }));
        const script = "import('./dist/utils/metrics.js').then((m) => { const s = m.currentOrStoredSnapshot(); console.log(JSON.stringify({ source: s.source, jobs: s.jobsExtracted })); })";
        const out = execFileSync(process.execPath, ['-e', script], {
            env: { ...process.env, CRAWLEE_STORAGE_DIR: storage },
            encoding: 'utf8',
        }).trim();
        const parsed = JSON.parse(out.split(/\r?\n/).pop());
        if (parsed.source !== 'file') throw new Error('the snapshot in the configured storage root was not found (source=' + parsed.source + ')');
        if (parsed.jobs !== 5) throw new Error('wrong snapshot read: ' + out);
    },
});
tests.push({
    name: 'an alert is journalled even when no channel is configured',
    run: async () => {
        const root = mkdtempSync(path.join(os.tmpdir(), 'alerts-'));
        const journal = path.join(root, 'nested', 'alerts.jsonl');
        process.env.ALERT_JOURNAL_PATH = journal;
        process.env.ENABLE_ALERTS = 'true';
        process.env.SLACK_WEBHOOK = '';
        process.env.GENERIC_WEBHOOK = '';
        process.env.ALERT_EMAIL = '';
        const alerts = await import('../dist/utils/alerts.js');

        await alerts.sendAlert('critical', 'Disk full in /var/log', { disk: '98%' });
        const read = alerts.readAlertJournal(journal);
        if (read.malformed !== 0) throw new Error('the journal is malformed');
        if (read.entries.length !== 1) throw new Error('expected one journalled alert, got ' + read.entries.length);
        const entry = read.entries[0];
        if (entry.severity !== 'critical') throw new Error('severity was not recorded');
        if (!('channels' in entry)) throw new Error('per-channel delivery was not recorded');
        if (!/Disk full/.test(String(entry.message))) throw new Error('message was not recorded');

        writeFileSync(journal, readFileSync(journal, 'utf8') + 'not json at all\n');
        const after = alerts.readAlertJournal(journal);
        if (after.malformed !== 1) throw new Error('a malformed journal line was silently ignored');
        if (after.entries.length !== 1) throw new Error('a malformed line discarded good entries');
    },
});

export default tests;
