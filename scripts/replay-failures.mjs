#!/usr/bin/env node
// W11: replay records that failed to persist in an earlier run.
import { replayFailures, readFailures } from '../dist/utils/persistenceDeadLetter.js';

const before = readFailures().length;
if (before === 0) {
    console.log('[Replay] no recorded failures.');
    process.exit(0);
}
const summary = await replayFailures();
console.log(`[Replay] attempted=${summary.attempted} recovered=${summary.recovered} remaining=${summary.remaining}`);
process.exit(summary.remaining === 0 ? 0 : 1);
