#!/usr/bin/env node
// W11: replay records that failed to persist in an earlier run.
// Load .env (or DOTENV_CONFIG_PATH) before resolving the queue and DB configuration.
import 'dotenv/config';
import { replayFailures } from '../dist/utils/persistenceDeadLetter.js';
import { closeDb } from '../dist/utils/db.js';

try {
    const summary = await replayFailures();
    if (summary.attempted === 0) console.log('[Replay] no replayable failures.');
    else console.log(`[Replay] attempted=${summary.attempted} recovered=${summary.recovered} remaining=${summary.remaining}`);
    process.exitCode = summary.remaining === 0 ? 0 : 1;
} catch (error) {
    console.error('[Replay]', error.message);
    process.exitCode = 1;
} finally {
    await closeDb();
}
