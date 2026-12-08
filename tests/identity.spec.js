import { buildIdentity, canonicalizeUrl, isMergeSafe } from '../dist/domain/identity.js';

const tests = [];

tests.push({
    name: 'the source namespace and job id win over everything else',
    run: async () => {
        const a = buildIdentity({ source: 'Greenhouse', sourceJobId: '123', url: 'https://x.example/j/123?utm_source=a', title: 'Engineer', company: 'Acme' });
        const b = buildIdentity({ source: 'greenhouse', sourceJobId: '123', url: 'https://y.example/other', title: 'Different title', company: 'Acme' });
        if (a.key !== b.key) throw new Error('source identity is not stable');
        if (a.basis !== 'source_id' || a.confidence !== 'exact') throw new Error('wrong basis');
        if (!isMergeSafe(a)) throw new Error('exact identity must be merge-safe');
    },
});

tests.push({
    name: 'tracking parameters and casing do not create a second identity',
    run: async () => {
        const a = buildIdentity({ source: 'x', url: 'https://Jobs.Example.com/role/AbC/?utm_campaign=z#apply', title: 'Engineer', company: 'Acme' });
        const b = buildIdentity({ source: 'x', url: 'https://jobs.example.com/role/AbC', title: 'Engineer', company: 'Acme' });
        if (a.key !== b.key) throw new Error('canonical URL mismatch');
        if (canonicalizeUrl('javascript:alert(1)') !== null) throw new Error('non-http scheme accepted');
    },
});

tests.push({
    name: 'the same title at different companies is never the same identity',
    run: async () => {
        const a = buildIdentity({ source: 'x', url: '', title: 'Software Engineer', company: 'Acme Ltd' });
        const b = buildIdentity({ source: 'x', url: '', title: 'Software Engineer', company: 'Globex' });
        if (a.key === b.key) throw new Error('different companies collided');
    },
});

tests.push({
    name: 'a content match is a candidate, not a safe merge',
    run: async () => {
        const weak = buildIdentity({ source: 'x', url: 'not-a-url', title: 'Engineer', company: 'Acme' });
        if (weak.basis !== 'content' || weak.confidence !== 'weak') throw new Error('expected weak content identity');
        if (isMergeSafe(weak)) throw new Error('weak identity must not overwrite stored data');
    },
});

export default tests;
