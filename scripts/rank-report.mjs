#!/usr/bin/env node
/**
 * W22 — print the evidence behind the ranking: how much feedback exists, what it
 * measures (precision@10, MRR) and which weights it currently implies.
 *
 *   node scripts/rank-report.mjs           # report only
 *   node scripts/rank-report.mjs --learn   # also persist learned weights
 */
import { pathToFileURL } from 'node:url';

const ranking = await import(pathToFileURL(new URL('../dist/utils/ranking.js', import.meta.url).pathname).href);

const events = ranking.readFeedback();
const quality = ranking.rankingQuality(events);
const learned = ranking.learnWeights(events);

console.log(`feedback samples: ${events.length} (ranked: ${quality.samples})`);
console.log(`precision@10:     ${quality.precisionAt10}`);
console.log(`MRR:              ${quality.mrr}`);
console.log('weights in use:');
for (const [key, value] of Object.entries(ranking.loadWeights())) console.log(`  ${key.padEnd(12)} ${value}`);
console.log('weights implied by feedback:');
for (const [key, value] of Object.entries(learned)) console.log(`  ${key.padEnd(12)} ${value}`);

if (process.argv.includes('--learn')) {
    if (events.length === 0) {
        console.error('refusing to learn from zero feedback');
        process.exit(2);
    }
    console.log('saved: ' + ranking.saveWeights(learned));
}
