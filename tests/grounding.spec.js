/** W27 — model output is grounded in the page and the job description. */

const tests = [];

const page = [
    '<html><body><h1>Fresher Software Engineer</h1>',
    '<p>Acme Corp is hiring in Pune. Apply now.</p>',
    '<a href="https://jobs.example/1">details</a>',
    '</body></html>',
].join('\n');

tests.push({
    name: 'a record whose title appears in the page is grounded',
    run: async () => {
        const { groundExtraction } = await import('../dist/services/grounding.js');
        const report = groundExtraction([
            { title: 'Fresher Software Engineer', company: 'Acme Corp', applyLink: 'https://jobs.example/1' },
        ], { html: page, pageUrl: 'https://jobs.example' });
        if (report.accepted.length !== 1) throw new Error('record rejected: ' + JSON.stringify(report.rejected));
        if (report.checked !== 1) throw new Error('checked=' + report.checked);
    },
});

tests.push({
    name: 'a fabricated record is rejected with the reason',
    run: async () => {
        const { groundExtraction } = await import('../dist/services/grounding.js');
        const report = groundExtraction([
            { title: 'Senior Data Scientist', company: 'Ghost Ltd', applyLink: 'https://elsewhere.example/9' },
        ], { html: page, pageUrl: 'https://jobs.example' });
        if (report.accepted.length !== 0) throw new Error('fabricated record accepted');
        if (report.rejected[0].reason !== 'title not found in the crawled page') throw new Error(report.rejected[0].reason);
    },
});

tests.push({
    name: 'matching ignores tags, punctuation and case but not words',
    run: async () => {
        const { groundExtraction } = await import('../dist/services/grounding.js');
        const report = groundExtraction([
            { title: '  FRESHER   software-engineer! ', company: 'Acme', applyLink: 'https://jobs.example/1' },
            { title: 'Fresher Software Engineer II', company: 'Acme', applyLink: 'https://jobs.example/2' },
        ], { html: page, pageUrl: 'https://jobs.example' });
        if (report.accepted.length !== 1) throw new Error('expected exactly the matching title, got ' + report.accepted.length);
    },
});

tests.push({
    name: 'a record with no title is rejected rather than guessed',
    run: async () => {
        const { groundExtraction } = await import('../dist/services/grounding.js');
        const report = groundExtraction([{ title: '', company: 'Acme', applyLink: 'https://jobs.example/1' }], { html: page, pageUrl: 'https://jobs.example' });
        if (report.accepted.length !== 0 || report.rejected[0].reason !== 'missing title') throw new Error(JSON.stringify(report));
    },
});

tests.push({
    name: 'evaluation quotes are checked against the job description',
    run: async () => {
        const { auditEvaluationGrounding } = await import('../dist/services/grounding.js');
        const jd = 'We require 2+ years of experience with TypeScript and PostgreSQL. Salary is competitive.';
        const honest = auditEvaluationGrounding('The role asks for "2+ years of experience with TypeScript".', jd);
        if (honest.supported !== 1 || honest.fabricated) throw new Error(JSON.stringify(honest));

        const fabricated = auditEvaluationGrounding('They promise "a fully remote four day week with equity".', jd);
        if (!fabricated.fabricated) throw new Error('fabricated quote not detected');
        if (fabricated.unsupported.length !== 1) throw new Error(JSON.stringify(fabricated));

        const mixed = auditEvaluationGrounding('It wants "2+ years of experience with TypeScript" and "free housing".', jd);
        if (mixed.fabricated) throw new Error('one unsupported quote should not fail a partly grounded evaluation');
        if (mixed.unsupported.length !== 1) throw new Error(JSON.stringify(mixed));
    },
});

tests.push({
    name: 'extraction drops ungrounded records before caching and evaluation refuses fabricated citations',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const extractor = readFileSync('src/services/llmExtractor.ts', 'utf8');
        if (!/groundExtraction\(sanitized/.test(extractor)) throw new Error('extraction is not grounded');
        if (!/setCachedResult\(html, grounded\.accepted/.test(extractor)) throw new Error('cache still stores ungrounded records');
        const evaluator = readFileSync('src/services/jdEvaluator.ts', 'utf8');
        if (!/auditEvaluationGrounding\(evaluationText, jdText\)/.test(evaluator)) throw new Error('evaluation is not audited');
        if (!/refusing to report it/.test(evaluator)) throw new Error('fabricated evaluation is not refused');
    },
});

export default tests;
