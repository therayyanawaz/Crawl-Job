import assert from 'node:assert/strict';
import remotive from '../dist/providers/remotive.js';
import remoteok from '../dist/providers/remoteok.js';
import workingNomads from '../dist/providers/workingnomads.js';
import { fetchEntryResult } from '../dist/providers/index.js';

const url = 'https://jobs.example.invalid/listing';
const apply = 'https://jobs.example.invalid/apply';
const legalHeader = { last_updated: 1_750_000_000, legal: 'Fixture attribution terms' };
const sample = { title: 'Test engineer', url };
const fixtures = [
    {
        provider: remotive,
        wrap: rows => ({ jobs: rows }),
        badEnvelopes: [null, [], {}, { jobs: null }, { jobs: {} }, { jobs: '[]' }],
        envelopeError: /Remotive response.*jobs array/,
    },
    {
        provider: remoteok,
        wrap: rows => rows,
        badEnvelopes: [null, {}, { jobs: [] }, '[]'],
        envelopeError: /RemoteOK response.*array/,
    },
    {
        provider: workingNomads,
        wrap: rows => rows,
        badEnvelopes: [null, {}, { jobs: [] }, '[]'],
        envelopeError: /Working Nomads response.*array/,
    },
];
const badRows = [
    null, false, 'unrecognized', {},
    { ...sample, title: 42 },
    { ...sample, title: ' \t ' },
    { ...sample, url: 'https:// ' },
    { ...sample, url: '/relative' },
    { ...sample, url: 'ftp://jobs.example.invalid/listing' },
    { title: 'Apply only', apply_url: apply },
];
const unusable = /none had a usable title and posting URL/;
const entryFor = (provider) => ({ name: 'Example feed', provider: provider.id });
const fetchFixture = ({ provider }, payload) => provider.fetch(entryFor(provider), {
    fetchJson: async () => payload,
});

const tests = fixtures.flatMap(fixture => {
    const { provider, wrap, badEnvelopes, envelopeError } = fixture;
    return [
        {
            name: provider.id + ' preserves an intentional empty feed',
            run: async () => {
                assert.deepEqual(await fetchFixture(fixture, wrap([])), []);
            },
        },
        {
            name: provider.id + ' exposes malformed envelopes after one request',
            run: async () => {
                for (const input of badEnvelopes) {
                    let calls = 0;
                    await assert.rejects(() => provider.fetch(entryFor(provider), {
                        fetchJson: async () => { calls++; return input; },
                    }), envelopeError);
                    assert.equal(calls, 1);
                }
            },
        },
        {
            name: provider.id + ' rejects nonempty feeds of wholly unusable postings',
            run: async () => {
                await assert.rejects(() => fetchFixture(fixture, wrap(badRows)), unusable);
            },
        },
        {
            name: provider.id + ' keeps valid first and last postings in a mixed response',
            run: async () => {
                const secondUrl = url + '-2';
                const jobs = await fetchFixture(fixture, wrap([sample, ...badRows, {
                    title: 'Another role', url: '  ' + secondUrl + '  ',
                }]));
                assert.deepEqual(jobs.map(job => [job.title, job.url, job.source]), [
                    [sample.title, url, provider.id],
                    ['Another role', secondUrl, provider.id],
                ]);
            },
        },
        {
            name: provider.id + ' preserves the distinction between empty and failed in fetchEntryResult',
            run: async () => {
                const fetchResult = payload => fetchEntryResult(entryFor(provider), {
                    ...provider,
                    fetch: resolvedEntry => provider.fetch(resolvedEntry, {
                        fetchJson: async () => payload,
                    }),
                });
                const empty = await fetchResult(wrap([]));
                assert.equal(empty.resolution.outcome, 'resolved');
                assert.deepEqual(empty.jobs, []);
                assert.equal(empty.error, undefined);
                const malformed = await fetchResult({ error: 'fixture error' });
                assert.equal(malformed.resolution.outcome, 'resolved');
                assert.deepEqual(malformed.jobs, []);
                assert.match(malformed.error, envelopeError);
                const noValidRows = await fetchResult(wrap(badRows));
                assert.deepEqual(noValidRows.jobs, []);
                assert.match(noValidRows.error, unusable);
            },
        },
        {
            name: provider.id + ' propagates a non-retryable transport error unchanged',
            run: async () => {
                const failure = new Error('Synthetic fetch failure');
                let calls = 0;
                await assert.rejects(() => provider.fetch(entryFor(provider), {
                    fetchJson: async () => { calls++; throw failure; },
                }), error => error === failure);
                assert.equal(calls, 1);
            },
        },
    ];
});

tests.push(
    {
        name: 'remoteok does not discard a sole posting that has no slug or header',
        run: async () => {
            const jobs = await fetchFixture(fixtures[1], [sample]);
            assert.deepEqual(jobs.map(job => [job.title, job.url]), [[sample.title, url]]);
        },
    },
    {
        name: 'remoteok accepts recognizable header-only feeds and rejects an invalid posting after the header',
        run: async () => {
            assert.deepEqual(await fetchFixture(fixtures[1], [legalHeader]), []);
            assert.deepEqual(await fetchFixture(fixtures[1], [{ legal: 'Terms' }]), []);
            await assert.rejects(() => fetchFixture(fixtures[1], [legalHeader, null]), unusable);
            await assert.rejects(() => fetchFixture(fixtures[1], [legalHeader, { ...legalHeader }]), unusable);
            await assert.rejects(() => fetchFixture(fixtures[1], [{ legal: 'Terms', title: null }]), unusable);
            await assert.rejects(() => fetchFixture(fixtures[1], [{}]), unusable);
        },
    },
    {
        name: 'remoteok reads position when title is unusable and keeps remote optional fields',
        run: async () => {
            const [posting] = await fetchFixture(fixtures[1], [legalHeader, {
                title: ' ', position: 'Position fallback', url, apply_url: apply,
                slug: 'fallback-id', id: {}, epoch: 'bad epoch', date: '2026-10-01T12:00:00Z',
                company: 'Fixture', location: 'Anywhere', description: '<p>Optional details</p>',
            }]);
            assert.equal(posting.title, 'Position fallback');
            assert.equal(posting.applyUrl, apply);
            assert.equal(posting.sourceJobId, 'fallback-id');
            assert.equal(posting.postedAt, Date.parse('2026-10-01T12:00:00Z'));
            assert.equal(posting.company, 'Fixture');
            assert.deepEqual(posting.locations, ['Anywhere']);
            assert.equal(posting.description, '<p>Optional details</p>');
            const [withEpoch] = await fetchFixture(fixtures[1], [
                { ...sample, epoch: '1750000000', date: '2026-10-01T12:00:00Z', id: 0, apply_url: 'http-invalid' },
            ]);
            assert.equal(withEpoch.postedAt, 1_750_000_000_000);
            assert.equal(withEpoch.sourceJobId, '0');
            assert.equal(withEpoch.applyUrl, undefined);
        },
    },
    {
        name: 'remotive preserves supported metadata and ignores wrong-typed optional fields',
        run: async () => {
            const [normal, malformedOptional] = await fetchFixture(fixtures[0], { jobs: [
                { ...sample, id: 17, company_name: 'Fixture', candidate_required_location: 'Worldwide',
                    description: '<p>Safe fixture</p>', salary: '$75,000', job_type: 'full_time',
                    publication_date: '2026-10-01T12:00:00Z' },
                { ...sample, salary: { value: 75000 }, publication_date: 'invalid', candidate_required_location: [] },
            ] });
            assert.equal(normal.sourceJobId, '17');
            assert.equal(normal.company, 'Fixture');
            assert.deepEqual(normal.locations, ['Worldwide']);
            assert.equal(normal.description, '<p>Safe fixture</p>');
            assert.equal(normal.salary, '$75,000');
            assert.equal(normal.jobType, 'full_time');
            assert.equal(normal.postedAt, Date.parse('2026-10-01T12:00:00Z'));
            assert.equal(malformedOptional.salary, '');
            assert.equal(malformedOptional.postedAt, undefined);
            assert.deepEqual(malformedOptional.locations, ['Remote']);
            assert.equal(malformedOptional.remoteMode, 'remote');
        },
    },
    {
        name: 'workingnomads preserves valid company and date fallbacks',
        run: async () => {
            const [normal, fallback] = await fetchFixture(fixtures[2], [
                { ...sample, company: 'Fixture', company_name: 'Alternate', id: 17,
                    published_at: '2026-10-01T12:00:00Z', location: 'EU', description: '<p>Details</p>' },
                { ...sample, company: 42, company_name: 'Alternate', published_at: [],
                    pub_date: '2026-10-02T12:00:00Z' },
            ]);
            assert.equal(normal.company, 'Fixture');
            assert.equal(normal.sourceJobId, '17');
            assert.equal(normal.postedAt, Date.parse('2026-10-01T12:00:00Z'));
            assert.deepEqual(normal.locations, ['EU']);
            assert.equal(normal.description, '<p>Details</p>');
            assert.equal(fallback.company, 'Alternate');
            assert.equal(fallback.postedAt, Date.parse('2026-10-02T12:00:00Z'));
            assert.deepEqual(fallback.locations, ['Remote']);
        },
    },
    {
        name: 'workingnomads keeps its two bounded transport retries',
        run: async () => {
            const original = globalThis.setTimeout;
            const delays = [];
            const failures = [new Error('HTTP 500'), new Error('fixture timeout')];
            const fetches = [];
            try {
                globalThis.setTimeout = (fn, delay, ...args) => {
                    delays.push(delay);
                    return original(fn, 0, ...args);
                };
                const jobs = await workingNomads.fetch(entryFor(workingNomads), {
                    fetchJson: async (_url, opts) => {
                        fetches.push(opts.timeoutMs);
                        if (failures.length > 0) throw failures.shift();
                        return [sample];
                    },
                });
                assert.equal(jobs[0].url, url);
                assert.deepEqual(fetches, [15_000, 15_000, 15_000]);
                assert.equal(delays.length, 2);
                assert.ok(delays[0] >= 2_000 && delays[0] < 4_000);
                assert.ok(delays[1] >= 4_000 && delays[1] < 6_000);
            } finally {
                globalThis.setTimeout = original;
            }
        },
    },
);

export default tests;
