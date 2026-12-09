/** W36 — liveness decisions are evidence-based and never destructive. */

const tests = [];

tests.push({
    name: 'a page that redirected to the board index is not proof of anything',
    run: async () => {
        const { checkIdentity, applyIdentityToVerdict } = await import('../dist/utils/livenessPolicy.js');
        const id = checkIdentity({
            expectedTitle: 'Senior Backend Engineer',
            pageTitle: 'Careers at Acme',
            bodyText: 'Browse all open roles at Acme.',
            requestedUrl: 'https://boards.greenhouse.io/acme/jobs/12345',
            finalUrl: 'https://boards.greenhouse.io/acme',
        });
        if (id.verdict !== 'different') throw new Error('verdict=' + JSON.stringify(id));
        const applied = applyIdentityToVerdict({ status: 'live', reason: 'ok', statusCode: 200 }, id);
        if (applied.status !== 'uncertain') throw new Error('a live-looking index page became ' + applied.status);
    },
});

tests.push({
    name: 'identity never turns an uncertain page into a closure',
    run: async () => {
        const { applyIdentityToVerdict } = await import('../dist/utils/livenessPolicy.js');
        for (const status of ['expired', 'bot_challenge', 'uncertain', 'rate_limited', 'unavailable']) {
            const out = applyIdentityToVerdict({ status, reason: 'r', statusCode: 404 }, { verdict: 'different', reason: 'x' });
            if (out.status !== status) throw new Error(status + ' was rewritten to ' + out.status);
        }
        const same = applyIdentityToVerdict({ status: 'live', reason: 'apply button', statusCode: 200 }, { verdict: 'same', reason: 'ok' });
        if (same.status !== 'live') throw new Error('a matching page was downgraded to ' + same.status);
    },
});

tests.push({
    name: 'a page that still describes the same job stays live',
    run: async () => {
        const { checkIdentity } = await import('../dist/utils/livenessPolicy.js');
        const id = checkIdentity({
            expectedTitle: 'Senior Backend Engineer',
            pageTitle: 'Senior Backend Engineer — Acme',
            bodyText: 'We are hiring a Senior Backend Engineer to build APIs. Apply now.',
            requestedUrl: 'https://acme.com/jobs/1',
            finalUrl: 'https://acme.com/jobs/1',
        });
        if (id.verdict !== 'same') throw new Error(JSON.stringify(id));
        const unknown = checkIdentity({
            pageTitle: 'Some page', bodyText: 'text', requestedUrl: 'https://a.b/1', finalUrl: 'https://a.b/1',
        });
        if (unknown.verdict !== 'unknown') throw new Error('missing expectation should be unknown, got ' + unknown.verdict);
    },
});

tests.push({
    name: 'transient verdicts retry soon, settled ones do not',
    run: async () => {
        const { retrySchedule, nextAttempt } = await import('../dist/utils/livenessPolicy.js');
        const rate = retrySchedule('rate_limited', 1);
        const challenge = retrySchedule('bot_challenge', 1);
        const live = retrySchedule('live', 1);
        const expired = retrySchedule('expired', 1);
        if (!(rate.nextCheckInHours < live.nextCheckInHours)) throw new Error('a 429 waits as long as a live check');
        if (!(challenge.nextCheckInHours < live.nextCheckInHours)) throw new Error('a challenge waits as long as a live check');
        if (!(expired.nextCheckInHours > live.nextCheckInHours)) throw new Error('closed rows are rechecked too eagerly');
        const backoff = retrySchedule('rate_limited', 2);
        if (!(backoff.nextCheckInHours > rate.nextCheckInHours)) throw new Error('backoff does not grow');
        if (retrySchedule('rate_limited', 12).nextCheckInHours > 12) throw new Error('backoff is unbounded');
        if (nextAttempt('rate_limited', 'rate_limited') !== 2) throw new Error('repeated transient failure did not accumulate');
        if (nextAttempt('live', 'rate_limited') !== 1) throw new Error('a fresh failure inherited a stale backoff');
    },
});

tests.push({
    name: 'the coverage summary cannot imply a full sweep',
    run: async () => {
        const { summarizeCoverage } = await import('../dist/utils/livenessPolicy.js');
        const now = Date.parse('2026-02-01T00:00:00Z');
        const rows = [
            { liveness_status: 'live', last_verified_at: '2026-01-31T00:00:00Z' },
            { liveness_status: 'expired', last_verified_at: '2026-01-10T00:00:00Z' },
            { liveness_status: null, last_verified_at: null },
            { liveness_status: null, last_verified_at: null },
        ];
        const c = summarizeCoverage(rows, now);
        if (c.total !== 4 || c.verified !== 2 || c.neverVerified !== 2) throw new Error(JSON.stringify(c));
        if (c.staleOlderThan7Days !== 1) throw new Error('stale=' + c.staleOlderThan7Days);
        if (c.coveragePercent !== 50) throw new Error('coverage=' + c.coveragePercent);
        if (!/2 of 4/.test(c.statement) || !/batch, not the whole corpus/.test(c.statement)) {
            throw new Error('statement overstates coverage: ' + c.statement);
        }
        const empty = summarizeCoverage([], now);
        if (empty.total !== 0 || empty.coveragePercent !== 0) throw new Error('empty corpus misreported');
    },
});

tests.push({
    name: 'the checker applies identity, schedules retries, and never deletes',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/livenessChecker.ts', 'utf8');
        if (/DELETE\s+FROM\s+jobs/i.test(source)) throw new Error('liveness still deletes rows');
        if (!/applyIdentityToVerdict\(/.test(source)) throw new Error('identity verdict is not applied before storing');
        if (!/retrySchedule\(/.test(source)) throw new Error('retries are not scheduled');
        if (!/next_check_at/.test(source)) throw new Error('the schedule is not persisted');
        if (!/summarizeCoverage\(/.test(source)) throw new Error('the report does not state coverage');
    },
});

export default tests;
