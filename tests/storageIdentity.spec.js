/**
 * W08 — the storage key is the source-aware identity.
 */

const base = {
    title: 'Platform Engineer',
    company: 'Acme',
    source: 'fixture',
    platform: 'fixture',
    description: 'A sufficiently long description of the role, its team and its responsibilities, including on-call.',
    scrapedAt: '2026-01-01T00:00:00.000Z',
    url: 'https://example.com/jobs/1',
};

const tests = [];

tests.push({
    name: 'a retitled relist of the same URL is the same vacancy',
    run: async () => {
        const { isSameVacancy } = await import('../dist/domain/identity.js');
        const relist = { ...base, title: 'Platform Engineer II' };
        if (!isSameVacancy(base, relist)) throw new Error('retitled relist treated as a new vacancy');
    },
});

tests.push({
    name: 'tracking parameters and trailing slashes do not create a new vacancy',
    run: async () => {
        const { isSameVacancy } = await import('../dist/domain/identity.js');
        const tracked = { ...base, url: 'https://Example.com/jobs/1/?utm_source=linkedin&utm_medium=feed' };
        if (!isSameVacancy(base, tracked)) throw new Error('tracking variant created a new vacancy');
    },
});

tests.push({
    name: 'different URLs for different roles are not merged',
    run: async () => {
        const { isSameVacancy } = await import('../dist/domain/identity.js');
        if (isSameVacancy(base, { ...base, url: 'https://example.com/jobs/2' })) throw new Error('distinct roles merged');
    },
});

tests.push({
    name: 'same title and company from different sources stay separate unless content matches merge-safely',
    run: async () => {
        const { identityForRecord } = await import('../dist/domain/identity.js');
        const a = identityForRecord(base);
        const b = identityForRecord({ ...base, platform: 'other', url: 'https://other.example/jobs/9' });
        if (a.key === b.key) throw new Error('different sources collided');
        if (a.confidence !== 'strong') throw new Error('URL identity should be strong, got ' + a.confidence);
    },
});

tests.push({
    name: 'the platform job id wins over the URL',
    run: async () => {
        const { identityForRecord } = await import('../dist/domain/identity.js');
        const withId = identityForRecord({ ...base, platformJobId: 'abc-123' });
        const moved = identityForRecord({ ...base, platformJobId: 'abc-123', url: 'https://example.com/jobs/999' });
        if (withId.basis !== 'source_id') throw new Error('basis=' + withId.basis);
        if (withId.key !== moved.key) throw new Error('source id did not govern identity');
    },
});

tests.push({
    name: 'a content-only match is weak and never auto-merged',
    run: async () => {
        const { identityForRecord, isSameVacancy, isMergeSafe } = await import('../dist/domain/identity.js');
        const a = identityForRecord({ ...base, url: 'not a url' });
        const b = identityForRecord({ ...base, url: 'still not a url' });
        if (a.basis !== 'content') throw new Error('basis=' + a.basis);
        if (isMergeSafe(a)) throw new Error('content identity claimed merge safety');
        if (isSameVacancy({ ...base, url: 'x' }, { ...base, url: 'y' })) throw new Error('weak match merged');
    },
});

tests.push({
    name: 'persistJob stores one row for a retitled relist (fingerprint uses identity)',
    run: async () => {
        const { persistJob } = await import('../dist/utils/jobStore.js');
        const unique = { ...base, url: 'https://example.com/jobs/relist-' + Date.now() };
        const first = await persistJob(unique);
        const second = await persistJob({ ...unique, title: 'Platform Engineer (Senior)' });
        // Without a database both fail permanently; with one they must agree.
        if (first.outcome === 'inserted') {
            if (second.outcome !== 'already_present') throw new Error('relist created a second row: ' + second.outcome);
            if (second.jobId !== first.jobId) throw new Error('different ids for the same vacancy');
        } else if (!['retryable', 'permanent'].includes(first.outcome)) {
            throw new Error('unexpected outcome ' + first.outcome);
        }
    },
});

tests.push({
    name: 'the in-memory dedup store uses the same identity, not a content hash',
    run: async () => {
        const { isDuplicateJob, markJobAsStored, clearDedupStore } = await import('../dist/utils/dedup.js');
        const { clearDedupStore: resetStore } = await import('../dist/utils/dedupStore.js');
        resetStore();
        const original = { ...base, url: 'https://example.com/jobs/dedup-1' };
        await markJobAsStored(original);
        const relist = await isDuplicateJob({ ...original, title: 'Platform Engineer (Senior)' });
        if (!relist.isDuplicate) throw new Error('retitled relist not recognised by dedup');
        if (relist.reason !== 'identity') throw new Error('reason=' + relist.reason);
        const other = await isDuplicateJob({ ...original, url: 'https://example.com/jobs/dedup-2' });
        if (other.isDuplicate) throw new Error('distinct role treated as duplicate');
        resetStore();
    },
});

tests.push({
    name: 'a weak content-only match is never a duplicate verdict',
    run: async () => {
        const { isDuplicateJob, markJobAsStored } = await import('../dist/utils/dedup.js');
        const { clearDedupStore: resetStore } = await import('../dist/utils/dedupStore.js');
        resetStore();
        const unfetchable = { ...base, url: 'not a url', platform: 'fixture' };
        await markJobAsStored(unfetchable);
        const decision = await isDuplicateJob({ ...unfetchable, url: 'still not a url' });
        if (decision.isDuplicate) throw new Error('weak content match reported as duplicate');
        resetStore();
    },
});

export default tests;
