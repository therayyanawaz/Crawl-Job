/**
 * tests/providerParsers.spec.js
 *
 * Unit tests for exported parser functions from provider modules.
 * Tests the low-level parsing logic for glints (parseGlintsItem) and
 * jobstreet (parseJobstreetItem) without making real HTTP calls.
 *
 * Run: node tests/run.mjs (discovers this file automatically)
 */

import { parseGlintsItem } from '../dist/providers/glints.js';
import { parseJobstreetItem } from '../dist/providers/jobstreet.js';

// ─── Helper ────────────────────────────────────────────────────────────

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

// ─── Test Suite ────────────────────────────────────────────────────────

const tests = [];

// ─── glints: parseGlintsItem ───────────────────────────────────────────

const GLINTS_BASE = 'https://glints.com';

tests.push({
    name: 'parseGlintsItem returns null for null/undefined input',
    run: () => {
        assert(parseGlintsItem(null, GLINTS_BASE, 'TestCo') === null,
            'Expected null for null input');
        assert(parseGlintsItem(undefined, GLINTS_BASE, 'TestCo') === null,
            'Expected null for undefined input');
        assert(parseGlintsItem('not-an-object', GLINTS_BASE, 'TestCo') === null,
            'Expected null for non-object input');
    },
});

tests.push({
    name: 'parseGlintsItem returns null for empty/missing title',
    run: () => {
        const item = { url: 'https://glints.com/job/123' };
        assert(parseGlintsItem(item, GLINTS_BASE, 'TestCo') === null,
            'Expected null for missing title');

        const item2 = { title: '', url: 'https://glints.com/job/123' };
        assert(parseGlintsItem(item2, GLINTS_BASE, 'TestCo') === null,
            'Expected null for empty title');
    },
});

tests.push({
    name: 'parseGlintsItem returns null for missing/empty url',
    run: () => {
        const item = { title: 'Engineer' };
        assert(parseGlintsItem(item, GLINTS_BASE, 'TestCo') === null,
            'Expected null for missing url');

        const item2 = { title: 'Engineer', url: '' };
        assert(parseGlintsItem(item2, GLINTS_BASE, 'TestCo') === null,
            'Expected null for empty url');
    },
});

tests.push({
    name: 'parseGlintsItem returns null for non-glints hostname in url',
    run: () => {
        const item = { title: 'Engineer', url: 'https://evil.com/job/123' };
        assert(parseGlintsItem(item, GLINTS_BASE, 'TestCo') === null,
            'Expected null for non-glints hostname');
    },
});

tests.push({
    name: 'parseGlintsItem parses a valid job correctly',
    run: () => {
        const item = {
            title: 'Software Engineer',
            url: 'https://glints.com/job/abc123',
            company: { name: 'TechCorp' },
            location: 'Jakarta',
            postedAt: '2026-06-15T00:00:00Z',
        };
        const result = parseGlintsItem(item, GLINTS_BASE, 'FallbackCo');
        assert(result !== null, 'Expected non-null result');
        assert(result.title === 'Software Engineer', `Expected title "Software Engineer", got "${result.title}"`);
        assert(result.url === 'https://glints.com/job/abc123', `Unexpected url: ${result.url}`);
        assert(result.company === 'TechCorp', `Expected company "TechCorp", got "${result.company}"`);
        assert(result.location === 'Jakarta', `Expected location "Jakarta", got "${result.location}"`);
        assert(result.source === 'glints', `Expected source "glints", got "${result.source}"`);
        assert(typeof result.postedAt === 'number', `Expected postedAt to be a number, got ${typeof result.postedAt}`);
    },
});

tests.push({
    name: 'parseGlintsItem uses fallbackCompany when company.name is missing',
    run: () => {
        const item = {
            title: 'Engineer',
            url: 'https://glints.com/job/456',
        };
        const result = parseGlintsItem(item, GLINTS_BASE, 'FallbackCo');
        assert(result !== null, 'Expected non-null result');
        assert(result.company === 'FallbackCo', `Expected company "FallbackCo", got "${result.company}"`);
    },
});

tests.push({
    name: 'parseGlintsItem resolves relative URLs',
    run: () => {
        const item = {
            title: 'Engineer',
            url: '/job/789',
            company: { name: 'TestCo' },
        };
        const result = parseGlintsItem(item, GLINTS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null result');
        assert(result.url === 'https://glints.com/job/789',
            `Expected full URL, got "${result.url}"`);
    },
});

tests.push({
    name: 'parseGlintsItem allows glints.com subdomains in URLs',
    run: () => {
        const item = {
            title: 'Engineer',
            url: 'https://sg.glints.com/job/101',
            company: { name: 'TestCo' },
        };
        const result = parseGlintsItem(item, GLINTS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null for sg.glints.com subdomain');
        assert(result.url === 'https://sg.glints.com/job/101',
            `Expected correct url, got "${result.url}"`);
    },
});

tests.push({
    name: 'parseGlintsItem allows glints.id hostname',
    run: () => {
        const item = {
            title: 'Engineer',
            url: 'https://glints.id/job/202',
            company: { name: 'TestCo' },
        };
        const result = parseGlintsItem(item, 'https://glints.id', 'Fallback');
        assert(result !== null, 'Expected non-null for glints.id');
        assert(result.url === 'https://glints.id/job/202',
            `Expected correct url, got "${result.url}"`);
    },
});

tests.push({
    name: 'parseGlintsItem returns null for NaN postedAt',
    run: () => {
        const item = {
            title: 'Engineer',
            url: 'https://glints.com/job/303',
            company: { name: 'Co' },
            postedAt: 'not-a-date',
        };
        const result = parseGlintsItem(item, GLINTS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null');
        assert(result.postedAt === undefined,
            'Expected postedAt to be undefined for invalid date');
    },
});

// ─── jobstreet: parseJobstreetItem ──────────────────────────────────────

const JS_BASE = 'https://id.jobstreet.com';

tests.push({
    name: 'parseJobstreetItem returns null for null/undefined input',
    run: () => {
        assert(parseJobstreetItem(null, JS_BASE, 'TestCo') === null,
            'Expected null for null input');
        assert(parseJobstreetItem(undefined, JS_BASE, 'TestCo') === null,
            'Expected null for undefined input');
        assert(parseJobstreetItem('string', JS_BASE, 'TestCo') === null,
            'Expected null for string input');
    },
});

tests.push({
    name: 'parseJobstreetItem returns null for missing/empty title',
    run: () => {
        const item = { jobUrl: '/id/job/123' };
        assert(parseJobstreetItem(item, JS_BASE, 'TestCo') === null,
            'Expected null for missing title');

        const item2 = { title: '', jobUrl: '/id/job/123' };
        assert(parseJobstreetItem(item2, JS_BASE, 'TestCo') === null,
            'Expected null for empty title');
    },
});

tests.push({
    name: 'parseJobstreetItem returns null for missing/empty jobUrl',
    run: () => {
        const item = { title: 'Engineer' };
        assert(parseJobstreetItem(item, JS_BASE, 'TestCo') === null,
            'Expected null for missing jobUrl');

        const item2 = { title: 'Engineer', jobUrl: '' };
        assert(parseJobstreetItem(item2, JS_BASE, 'TestCo') === null,
            'Expected null for empty jobUrl');
    },
});

tests.push({
    name: 'parseJobstreetItem returns null for non-allowed hostname',
    run: () => {
        const item = { title: 'Engineer', jobUrl: 'https://evil.com/job/123' };
        assert(parseJobstreetItem(item, JS_BASE, 'TestCo') === null,
            'Expected null for non-jobstreet hostname');
    },
});

tests.push({
    name: 'parseJobstreetItem parses a valid job correctly',
    run: () => {
        const item = {
            title: 'Data Scientist',
            jobUrl: '/id/job/456',
            branding: { companyName: 'TechCorp' },
            location: 'Jakarta Selatan',
            listingDate: '2026-06-15T00:00:00Z',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'FallbackCo');
        assert(result !== null, 'Expected non-null result');
        assert(result.title === 'Data Scientist', `Expected "Data Scientist", got "${result.title}"`);
        assert(result.url === 'https://id.jobstreet.com/id/job/456',
            `Expected full URL, got "${result.url}"`);
        assert(result.company === 'TechCorp', `Expected "TechCorp", got "${result.company}"`);
        assert(result.location === 'Jakarta Selatan', `Unexpected location: "${result.location}"`);
        assert(result.source === 'jobstreet', `Expected source "jobstreet", got "${result.source}"`);
        assert(typeof result.postedAt === 'number', `Expected postedAt number, got ${typeof result.postedAt}`);
    },
});

tests.push({
    name: 'parseJobstreetItem uses companyName field when branding is absent',
    run: () => {
        const item = {
            title: 'Engineer',
            jobUrl: '/id/job/789',
            companyName: 'DirectCompany',
            location: 'Jakarta',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null');
        assert(result.company === 'DirectCompany',
            `Expected "DirectCompany", got "${result.company}"`);
    },
});

tests.push({
    name: 'parseJobstreetItem uses advertiser.description when branding and companyName are absent',
    run: () => {
        const item = {
            title: 'Engineer',
            jobUrl: '/id/job/101',
            advertiser: { description: 'AdvertCo' },
            location: 'Jakarta',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null');
        assert(result.company === 'AdvertCo',
            `Expected "AdvertCo", got "${result.company}"`);
    },
});

tests.push({
    name: 'parseJobstreetItem falls back to entry name when no company is found',
    run: () => {
        const item = {
            title: 'Engineer',
            jobUrl: '/id/job/202',
            location: 'Jakarta',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'EntryNameCo');
        assert(result !== null, 'Expected non-null');
        assert(result.company === 'EntryNameCo',
            `Expected "EntryNameCo", got "${result.company}"`);
    },
});

tests.push({
    name: 'parseJobstreetItem resolves absolute URLs directly',
    run: () => {
        const item = {
            title: 'Engineer',
            jobUrl: 'https://www.jobstreet.com/id/job/303',
            location: 'Jakarta',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null');
        assert(result.url === 'https://www.jobstreet.com/id/job/303',
            `Expected absolute URL, got "${result.url}"`);
    },
});

tests.push({
    name: 'parseJobstreetItem returns null for NaN listingDate',
    run: () => {
        const item = {
            title: 'Engineer',
            jobUrl: '/id/job/404',
            companyName: 'Co',
            location: 'Jakarta',
            listingDate: 'not-a-date',
        };
        const result = parseJobstreetItem(item, JS_BASE, 'Fallback');
        assert(result !== null, 'Expected non-null');
        assert(result.postedAt === undefined,
            'Expected postedAt undefined for invalid date');
    },
});

export default tests;
