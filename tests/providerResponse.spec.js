import assert from 'node:assert/strict';
import greenhouse from '../dist/providers/greenhouse.js';
import lever from '../dist/providers/lever.js';

const cases = [
    {
        provider: greenhouse,
        api: 'https://boards-api.greenhouse.io/v1/boards/example/jobs',
        wrap: (jobs) => ({ jobs }),
        malformed: [null, {}, { jobs: null }, [], { jobs: 'unexpected' }],
        row: { title: 'Software Engineer', absolute_url: 'https://example.com/jobs/42' },
        invalid: { title: 'Engineer', absolute_url: '' },
        wrongTypes: { title: 42, absolute_url: 'https://example.com/jobs/42' },
        badEnvelope: /did not contain a jobs array/,
    },
    {
        provider: lever,
        api: 'https://api.lever.co/v0/postings/example?mode=json',
        wrap: (jobs) => jobs,
        malformed: [null, {}, { postings: [] }, 'unexpected'],
        row: { text: 'Software Engineer', hostedUrl: 'https://example.com/jobs/42' },
        invalid: { text: 'Engineer', hostedUrl: '  ' },
        wrongTypes: { text: 'Engineer', hostedUrl: 42 },
        badEnvelope: /was not an array of postings/,
    },
];

export default cases.flatMap(({ provider, api, wrap, malformed, row, invalid, wrongTypes, badEnvelope }) => {
    const fetchPayload = (payload) => provider.fetch(
        { name: 'Example', api },
        { fetchJson: async () => payload },
    );
    return [
        {
            name: `${provider.id} accepts a genuine empty response`,
            run: async () => assert.deepEqual(await fetchPayload(wrap([])), []),
        },
        {
            name: `${provider.id} rejects malformed response envelopes`,
            run: async () => {
                for (const payload of malformed) {
                    await assert.rejects(() => fetchPayload(payload), badEnvelope);
                }
            },
        },
        {
            name: `${provider.id} rejects nonempty responses with no usable rows`,
            run: async () => {
                await assert.rejects(() => fetchPayload(wrap([null, {}, invalid, wrongTypes])),
                    /none had a usable title and URL/);
            },
        },
        {
            name: `${provider.id} preserves usable rows in mixed responses`,
            run: async () => {
                const jobs = await fetchPayload(wrap([null, invalid, row, wrongTypes]));
                assert.equal(jobs.length, 1);
                assert.equal(jobs[0].title, 'Software Engineer');
                assert.equal(jobs[0].url, 'https://example.com/jobs/42');
                assert.equal(jobs[0].source, provider.id);
            },
        },
    ];
});
