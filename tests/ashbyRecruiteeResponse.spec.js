import assert from 'node:assert/strict';
import ashby from '../dist/providers/ashby.js';
import recruitee from '../dist/providers/recruitee.js';
import { fetchEntryResult } from '../dist/providers/index.js';

const ashbyUrl = 'https://jobs.ashbyhq.com/example-company';
const recruiteeUrl = 'https://example-company.recruitee.com';
const fixtures = [
    {
        provider: ashby,
        careersUrl: ashbyUrl,
        field: 'jobs',
        row: { title: 'Engineer', jobUrl: ashbyUrl + '/engineer' },
        badUrl: { title: 'Invalid link', jobUrl: 'http-not-a-url' },
        url: ashbyUrl + '/engineer',
    },
    {
        provider: recruitee,
        careersUrl: recruiteeUrl,
        field: 'offers',
        row: { title: 'Engineer', careers_url: recruiteeUrl + '/o/engineer' },
        badUrl: { title: 'Invalid link', careers_url: 'https://example.invalid/o/engineer' },
        url: recruiteeUrl + '/o/engineer',
    },
];

function fetchFixture({ provider, careersUrl }, payload) {
    return provider.fetch({ name: 'Example', careers_url: careersUrl }, {
        fetchJson: async () => payload,
    });
}

const suite = fixtures.flatMap((fixture) => {
    const { provider, careersUrl, field, row, badUrl, url } = fixture;
    const malformedRows = [null, false, 'unexpected', {}, { ...row, title: 42 }, { ...row, title: '  ' }, badUrl];
    const envelopeError = new RegExp('did not contain an? ' + field + ' array', 'i');
    return [
        {
            name: provider.id + ' accepts an explicit empty list',
            run: async () => assert.deepEqual(await fetchFixture(fixture, { [field]: [] }), []),
        },
        {
            name: provider.id + ' flags malformed envelopes without repeating the request',
            run: async () => {
                for (const payload of [null, [], {}, { [field]: null }, { [field]: {} }, { [field]: '[]' }]) {
                    let requests = 0;
                    await assert.rejects(
                        () => provider.fetch({ name: 'Example', careers_url: careersUrl }, {
                            fetchJson: async () => { requests++; return payload; },
                        }),
                        envelopeError,
                    );
                    assert.equal(requests, 1);
                }
            },
        },
        {
            name: provider.id + ' flags a nonempty response with no usable posting',
            run: async () => {
                await assert.rejects(
                    () => fetchFixture(fixture, { [field]: malformedRows }),
                    /none had a usable title and posting URL/,
                );
            },
        },
        {
            name: provider.id + ' keeps usable postings alongside malformed rows',
            run: async () => {
                const jobs = await fetchFixture(fixture, { [field]: [...malformedRows, row] });
                assert.deepEqual(jobs.map(job => [job.title, job.url, job.source]), [
                    ['Engineer', url, provider.id],
                ]);
            },
        },
        {
            name: provider.id + ' exposes schema failures separately from empty results in fetchEntryResult',
            run: async () => {
                const entry = { name: 'Example', careers_url: careersUrl };
                const fetchResult = (payload) => fetchEntryResult(entry, {
                    ...provider,
                    fetch: (resolvedEntry) => provider.fetch(resolvedEntry, {
                        fetchJson: async () => payload,
                    }),
                });
                const malformed = await fetchResult({ [field]: false });
                assert.equal(malformed.resolution.outcome, 'resolved');
                assert.match(malformed.error, envelopeError);
                assert.deepEqual(malformed.jobs, []);

                const empty = await fetchResult({ [field]: [] });
                assert.equal(empty.resolution.outcome, 'resolved');
                assert.equal(empty.error, undefined);
                assert.deepEqual(empty.jobs, []);
            },
        },
        {
            name: provider.id + ' does not reclassify a transport error as an empty list',
            run: async () => {
                const failure = new Error('Fixture transport failed');
                await assert.rejects(() => provider.fetch({ name: 'Example', careers_url: careersUrl }, {
                    fetchJson: async () => { throw failure; },
                }), err => err === failure);
            },
        },
    ];
});

suite.push(
    {
        name: 'ashby treats explicitly unlisted postings as an intentional empty list',
        run: async () => {
            const unlisted = { isListed: false };
            assert.deepEqual(await fetchFixture(fixtures[0], {
                jobs: [unlisted, { ...fixtures[0].row, isListed: false }],
            }), []);
            await assert.rejects(() => fetchFixture(fixtures[0], { jobs: [unlisted, {}] }),
                /none had a usable title and posting URL/);
        },
    },
    {
        name: 'ashby preserves jobUrl without id and falls back only for usable ids',
        run: async () => {
            const jobs = await fetchFixture(fixtures[0], { jobs: [
                { ...fixtures[0].row, jobUrl: '  ' + fixtures[0].url + '  ', publishedAt: 'not a date' },
                { title: 'String id', id: 'role-42', jobUrl: 'broken', updatedAt: '2026-12-18T10:00:00Z' },
                { title: 'Numeric id', id: 0 },
                { title: 'Object id', id: {} },
                { title: 'Blank id', id: '  ' },
                { title: 'Dot segment', id: '..' },
                { title: 'Apply link alone', applyUrl: ashbyUrl + '/application' },
            ] });
            assert.deepEqual(jobs.map(job => [job.url, job.sourceJobId]), [
                [fixtures[0].url, undefined],
                [ashbyUrl + '/role-42', 'role-42'],
                [ashbyUrl + '/0', '0'],
            ]);
            assert.equal(jobs[0].postedAt, undefined);
            assert.equal(jobs[1].updatedAt, Date.parse('2026-12-18T10:00:00Z'));
        },
    },
    {
        name: 'recruitee falls back to an allowed posting URL without broadening host policy',
        run: async () => {
            const primary = recruiteeUrl + '/o/preferred';
            const alternate = recruiteeUrl + '/o/alternate';
            const jobs = await fetchFixture(fixtures[1], { offers: [
                { title: 'Preferred', careers_url: '  ' + primary + '  ', url: alternate, published_at: 'not a date' },
                { title: 'Fallback', careers_url: 'https://example.invalid/o/job', url: alternate },
                { title: 'Not an HTTPS posting', url: 'http://example-company.recruitee.com/o/not-https' },
                { title: 'Apply link alone', careers_apply_url: recruiteeUrl + '/o/apply/c/new' },
                { title: 'No posting link' },
            ] });
            assert.deepEqual(jobs.map(job => job.url), [primary, alternate]);
            assert.equal(jobs[0].postedAt, undefined);
        },
    },
);

export default suite;
