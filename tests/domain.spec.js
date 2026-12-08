/**
 * W07 — shared contract: batches keep their valid records, rejections are
 * explicit, and unknown values stay null instead of being invented.
 */

import { partitionObservations, normalizeDate } from '../dist/domain/jobSchema.js';

const LONG = 'We are hiring a platform engineer to run our Kubernetes platform, own incident response and improve reliability across three regions. '.repeat(2);

function observation(id, overrides = {}) {
    return {
        candidate: {
            source: 'greenhouse',
            sourceNamespace: 'greenhouse:acme',
            sourceJobId: id,
            url: `https://boards.example.com/acme/jobs/${id}`,
            title: 'Platform Engineer',
            company: 'Acme',
            discoveredAt: '2026-12-01T10:00:00.000Z',
        },
        description: LONG,
        descriptionFormat: 'text',
        applyUrl: `https://boards.example.com/acme/jobs/${id}#apply`,
        remoteMode: 'hybrid',
        locations: ['Bengaluru, IN'],
        compensation: { annualMin: 2400000, annualMax: 3200000, currency: 'INR', period: 'year', evidence: 'posted range' },
        experience: '3-6 years',
        postedAt: '2026-11-28T00:00:00.000Z',
        updatedAt: null,
        evidence: { description: 'div.job-description', title: 'h1' },
        completeness: 0.9,
        ...overrides,
    };
}

const tests = [];

tests.push({
    name: 'valid-invalid-valid keeps both valid observations and names the rejection',
    run: async () => {
        const records = [
            observation('1001'),
            observation('1002', { description: '', evidence: {} }),
            observation('1003'),
        ];
        const { accepted, rejected } = partitionObservations(records);
        if (accepted.length !== 2) throw new Error(`accepted ${accepted.length}, expected 2`);
        if (rejected.length !== 1) throw new Error(`rejected ${rejected.length}, expected 1`);
        if (rejected[0].sourceJobId !== '1002') throw new Error('rejection must name the source id');
        if (!rejected[0].reason.includes('description')) throw new Error(`unexpected reason: ${rejected[0].reason}`);
        if (accepted[0].candidate.sourceJobId !== '1001' || accepted[1].candidate.sourceJobId !== '1003') {
            throw new Error('accepted records lost their identity or order');
        }
    },
});

tests.push({
    name: 'a listing without evidence cannot count as a hydrated vacancy',
    run: async () => {
        const { accepted, rejected } = partitionObservations([observation('2001', { evidence: {} })]);
        if (accepted.length !== 0 || rejected.length !== 1) throw new Error('stub was accepted');
        if (!rejected[0].reason.includes('evidence')) throw new Error(`reason: ${rejected[0].reason}`);
    },
});

tests.push({
    name: 'an unparseable date becomes null without rejecting the record',
    run: async () => {
        const { accepted, rejected } = partitionObservations([observation('3001', { postedAt: 'not-a-date' })]);
        if (accepted.length !== 1 || rejected.length !== 0) throw new Error('record was rejected for a date');
        if (accepted[0].postedAt !== null) throw new Error('invalid date must be null');
        if (normalizeDate('2026-02-30T00:00:00Z').invalid !== true) throw new Error('impossible date accepted');
    },
});

tests.push({
    name: 'identity, URLs and the description survive a JSON round trip',
    run: async () => {
        const original = observation('4001');
        const { accepted } = partitionObservations([JSON.parse(JSON.stringify(original))]);
        const stored = JSON.parse(JSON.stringify(accepted[0]));
        if (stored.candidate.sourceJobId !== '4001') throw new Error('stable id lost');
        if (stored.candidate.url !== original.candidate.url) throw new Error('canonical url lost');
        if (stored.applyUrl !== original.applyUrl) throw new Error('apply url lost');
        if (stored.description !== LONG) throw new Error('description was rewritten');
    },
});

tests.push({
    name: 'a stub description is never replaced with invented text',
    run: async () => {
        const { accepted, rejected } = partitionObservations([observation('5001', { description: 'Apply now.' })]);
        if (accepted.length !== 0) throw new Error('a stub description passed');
        if (!rejected[0].reason.includes('description')) throw new Error('rejection did not cite the description');
    },
});

export default tests;
