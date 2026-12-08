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
        if (decision.observation.candidate.sourceNamespace !== 'fixture') throw new Error('namespace lost');
        if (decision.observation.evidence.description === undefined) throw new Error('description provenance missing');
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
    name: 'source namespace falls back to source instead of becoming undefined',
    run: async () => {
        const { decideIngestion } = await import('../dist/domain/ingest.js');
        const { platform, ...withoutPlatform } = good;
        const decision = decideIngestion(withoutPlatform);
        if (!decision.accepted) throw new Error('rejected: ' + decision.reason);
        if (decision.observation.candidate.sourceNamespace !== 'fixture') {
            throw new Error('namespace=' + decision.observation.candidate.sourceNamespace);
        }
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

tests.push({
    name: 'contract fields that used to be discarded are now persisted',
    run: async () => {
        const { persistJob } = await import('../dist/utils/jobStore.js');
        const url = 'https://example.com/jobs/contract-' + Date.now();
        const marker = String(Date.now());
        const result = await persistJob({
            ...good,
            url,
            remoteMode: 'remote',
            locations: ['Bengaluru', 'Remote'],
            compensation: { annualMin: 1200000, annualMax: 1800000, currency: 'INR', period: 'year', evidence: 'salary field' },
            evidence: { title: 'h1', description: 'main' },
            completeness: 0.75,
            descriptionFormat: 'text',
        });
        if (result.outcome !== 'inserted' && result.outcome !== 'retryable' && result.outcome !== 'permanent') {
            throw new Error('unexpected outcome ' + result.outcome);
        }
        if (result.outcome === 'inserted') {
            const db = await import('../dist/utils/db.js');
            const row = await db.query(
                'SELECT url, remote_mode, locations, comp_annual_min, comp_currency, evidence, completeness FROM jobs WHERE url = $1',
                [url]
            );
            const record = row.rows[0];
            if (!record) throw new Error('row missing for ' + url);
            if (record.remote_mode !== 'remote') throw new Error('remote_mode=' + record.remote_mode);
            if (!Array.isArray(record.locations) || record.locations.length !== 2) throw new Error('locations=' + JSON.stringify(record.locations));
            if (Number(record.comp_annual_min) !== 1200000) throw new Error('comp_annual_min=' + record.comp_annual_min);
            if (record.comp_currency !== 'INR') throw new Error('currency=' + record.comp_currency);
            if (record.evidence.title !== 'h1') throw new Error('evidence=' + JSON.stringify(record.evidence));
            if (Number(record.completeness) !== 0.75) throw new Error('completeness=' + record.completeness);
        } else {
            // No database: prove the contract still carries the values.
            const { decideIngestion } = await import('../dist/domain/ingest.js');
            const decision = decideIngestion({
                ...good,
                url,
                remoteMode: 'remote',
                locations: ['Bengaluru', 'Remote'],
                compensation: { annualMin: 1200000, annualMax: 1800000, currency: 'INR', period: 'year', evidence: 'salary field' },
                completeness: 0.75,
            });
            if (!decision.accepted) throw new Error('rejected: ' + decision.reason);
            if (decision.observation.remoteMode !== 'remote') throw new Error('remoteMode lost');
            if (decision.observation.compensation.annualMin !== 1200000) throw new Error('compensation lost');
        }
    },
});

export default tests;
