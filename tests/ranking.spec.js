/** W22 — ranking is explainable and its feedback is measurable. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tests = [];
const DAY = 86_400_000;
const now = Date.UTC(2026, 0, 15);

const base = { source: 'test', company: 'Acme' };
const strong = { ...base, title: 'Senior Backend Engineer', url: 'https://x.test/1', location: 'Berlin', description: 'x'.repeat(400), postedAt: now - DAY, compensation: { annualMin: 90000, annualMax: 120000, currency: 'EUR', period: 'year', evidence: 'adapter:description' } };
const weak = { ...base, title: 'Office Manager', url: 'https://x.test/2' };

tests.push({
    name: 'a matching, fresh, complete job outranks a stale unrelated one',
    run: async () => {
        const { rankJobs } = await import('../dist/utils/ranking.js');
        const ranked = rankJobs([weak, strong], { titles: ['backend engineer'], locations: ['Berlin'], now });
        if (ranked[0].job.url !== strong.url) throw new Error('wrong job ranked first');
        if (!(ranked[0].score > ranked[1].score)) throw new Error('scores not ordered');
        for (const key of ['title', 'location', 'freshness', 'salary', 'completeness']) {
            if (typeof ranked[0].components[key] !== 'number') throw new Error('missing component ' + key);
        }
    },
});

tests.push({
    name: 'freshness decays by half every two weeks and undated jobs are neutral',
    run: async () => {
        const { scoreJob } = await import('../dist/utils/ranking.js');
        const freshnessOnly = { title: 0, location: 0, freshness: 1, salary: 0, completeness: 0 };
        const fresh = scoreJob({ ...strong, postedAt: now }, { now }, freshnessOnly);
        const stale = scoreJob({ ...strong, postedAt: now - 14 * DAY }, { now }, freshnessOnly);
        const undated = scoreJob({ ...weak }, { now }, freshnessOnly);
        if (Math.abs(fresh.score - 1) > 0.001) throw new Error('fresh=' + fresh.score);
        if (Math.abs(stale.score - 0.5) > 0.001) throw new Error('stale=' + stale.score);
        if (Math.abs(undated.score - 0.5) > 0.001) throw new Error('undated=' + undated.score);
    },
});

tests.push({
    name: 'equal scores are ordered by URL, so repeated runs agree',
    run: async () => {
        const { rankJobs } = await import('../dist/utils/ranking.js');
        const a = { ...weak, url: 'https://x.test/b' };
        const b = { ...weak, url: 'https://x.test/a' };
        const first = rankJobs([a, b], { now }).map((r) => r.job.url).join(',');
        const second = rankJobs([b, a], { now }).map((r) => r.job.url).join(',');
        if (first !== second) throw new Error('order depends on input order: ' + first + ' vs ' + second);
    },
});

tests.push({
    name: 'feedback changes weights only in proportion to evidence',
    run: async () => {
        const { learnWeights, DEFAULT_WEIGHTS } = await import('../dist/utils/ranking.js');
        const none = learnWeights([]);
        if (JSON.stringify(none) !== JSON.stringify(DEFAULT_WEIGHTS)) throw new Error('weights moved without evidence');
        const components = { title: 0.1, location: 0.1, freshness: 0.1, salary: 1, completeness: 0.1 };
        const events = Array.from({ length: 12 }, (_, i) => ({ url: 'u' + i, verdict: i < 6 ? 'applied' : 'rejected', components, at: now }));
        const learned = learnWeights(events);
        const sum = Object.values(learned).reduce((a, b) => a + b, 0);
        if (Math.abs(sum - 1) > 0.01) throw new Error('weights do not sum to 1: ' + sum);
        for (const key of Object.keys(DEFAULT_WEIGHTS)) {
            if (Math.abs(learned[key] - 0.2) > 0.01) throw new Error(key + ' should collapse to the uniform 0.2: ' + learned[key]);
        }
    },
});

tests.push({
    name: 'feedback persists, survives a corrupt line, and yields quality metrics',
    run: async () => {
        const { appendFeedback, readFeedback, rankingQuality } = await import('../dist/utils/ranking.js');
        const dir = mkdtempSync(join(tmpdir(), 'rank-'));
        const path = join(dir, 'feedback.jsonl');
        try {
            appendFeedback({ url: 'https://x.test/1', verdict: 'rejected', rank: 1 }, path);
            appendFeedback({ url: 'https://x.test/2', verdict: 'applied', rank: 4 }, path);
            appendFeedback({ url: 'https://x.test/3', verdict: 'applied', rank: 9 }, path);
            const { appendFileSync } = await import('node:fs');
            appendFileSync(path, 'not json\n', 'utf8');
            const events = readFeedback(path);
            if (events.length !== 3) throw new Error('corrupt line was not skipped: ' + events.length);
            const quality = rankingQuality(events);
            if (quality.samples !== 3) throw new Error('samples=' + quality.samples);
            if (Math.abs(quality.precisionAt10 - 0.667) > 0.01) throw new Error('precision=' + quality.precisionAt10);
            if (Math.abs(quality.mrr - 0.25) > 0.001) throw new Error('mrr=' + quality.mrr);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

tests.push({
    name: 'saved weights round-trip and a corrupt file falls back to defaults',
    run: async () => {
        const { saveWeights, loadWeights, DEFAULT_WEIGHTS } = await import('../dist/utils/ranking.js');
        const dir = mkdtempSync(join(tmpdir(), 'weights-'));
        const path = join(dir, 'weights.json');
        try {
            saveWeights({ title: 0.4, location: 0.2, freshness: 0.2, salary: 0.1, completeness: 0.1 }, path);
            const loaded = loadWeights(path);
            if (loaded.title !== 0.4) throw new Error('round-trip lost the weight');
            const { writeFileSync } = await import('node:fs');
            writeFileSync(path, '{broken', 'utf8');
            if (loadWeights(path).title !== DEFAULT_WEIGHTS.title) throw new Error('corrupt weights accepted');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    },
});

export default tests;
