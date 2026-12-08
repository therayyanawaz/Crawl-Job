/**
 * W07 — the storage boundary is enforced, not documented.
 */

const good = {
    url: 'https://example.com/jobs/1',
    title: 'Platform Engineer',
    company: 'Acme',
    source: 'fixture',
    platform: 'fixture',
    description: 'A sufficiently long description of the role, its team and its responsibilities, including the on-call rotation and the tech stack.',
    scrapedAt: '2026-01-01T00:00:00.000Z',
};

const tests = [];

tests.push({
    name: 'a complete record is accepted',
    run: async () => {
        const { decideIngestion } = await import('../dist/domain/ingest.js');
        const decision = decideIngestion(good);
        if (!decision.accepted) throw new Error('rejected a valid record: ' + decision.reason);
        if (decision.record.platform !== 'fixture') throw new Error('platform lost');
    },
});

tests.push({
    name: 'a stub description is refused with a reason',
    run: async () => {
        const { decideIngestion } = await import('../dist/domain/ingest.js');
        const decision = decideIngestion({ ...good, description: 'Apply now' });
        if (decision.accepted) throw new Error('accepted a stub description');
        if (decision.outcome !== 'permanent') throw new Error('stub must be permanent');
        if (!decision.reason.includes('description')) throw new Error('reason does not name the field: ' + decision.reason);
    },
});

tests.push({
    name: 'missing title, missing company and relative URL are each refused',
    run: async () => {
        const { decideIngestion } = await import('../dist/domain/ingest.js');
        for (const [field, value] of [['title', ''], ['company', '   '], ['url', '/jobs/1']]) {
            const decision = decideIngestion({ ...good, [field]: value });
            if (decision.accepted) throw new Error(`${field} was accepted`);
            if (!decision.reason.includes(field)) throw new Error(`${field} reason: ${decision.reason}`);
        }
    },
});

tests.push({
    name: 'platform falls back to source instead of becoming undefined',
    run: async () => {
        const { decideIngestion } = await import('../dist/domain/ingest.js');
        const { platform, ...withoutPlatform } = good;
        const decision = decideIngestion(withoutPlatform);
        if (!decision.accepted) throw new Error('rejected: ' + decision.reason);
        if (decision.record.platform !== 'fixture') throw new Error('platform=' + decision.record.platform);
    },
});

tests.push({
    name: 'persistJob refuses an invalid record before touching storage',
    run: async () => {
        const { persistJob } = await import('../dist/utils/jobStore.js');
        const results = await Promise.all([
            persistJob({ ...good, description: 'too short' }),
            persistJob({ ...good, url: 'not a url' }),
            persistJob({ ...good, title: '' }),
        ]);
        for (const result of results) {
            if (result.outcome !== 'permanent') throw new Error('expected permanent, got ' + result.outcome);
        }
    },
});

tests.push({
    name: 'the retired saveJobToDb path still cannot report an invalid record as stored',
    run: async () => {
        const { saveJobToDb } = await import('../dist/utils/jobStore.js');
        const id = await saveJobToDb({ ...good, description: 'no' });
        if (id !== null && id !== undefined) throw new Error('invalid record produced an id');
    },
});

export default tests;
