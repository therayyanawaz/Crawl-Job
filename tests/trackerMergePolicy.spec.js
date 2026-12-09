/** W31 — merging duplicate tracker rows preserves evidence. */

const row = (over = {}) => ({
    num: 1, date: '2026-01-01', company: 'Acme Technologies Pvt Ltd', role: 'Software Engineer',
    score: '3/5', status: 'Evaluated', pdf: '❌', report: '—', notes: '', ...over,
});

const tests = [];

tests.push({
    name: 'exact report identity makes two rows duplicates regardless of role wording',
    run: async () => {
        const { classifyDuplicate } = await import('../dist/utils/trackerMergePolicy.js');
        const verdict = classifyDuplicate(row({ report: '004' }), row({ num: 2, role: 'Backend Engineer', report: '004 — 004_acme.md' }));
        if (!verdict.duplicate || verdict.confidence !== 'exact') throw new Error(JSON.stringify(verdict));
    },
});

tests.push({
    name: 'different companies are never merged',
    run: async () => {
        const { classifyDuplicate } = await import('../dist/utils/trackerMergePolicy.js');
        const verdict = classifyDuplicate(row(), row({ num: 2, company: 'Globex' }));
        if (verdict.duplicate) throw new Error('cross-company merge: ' + verdict.reason);
    },
});

tests.push({
    name: 'the surviving row inherits status, report, pdf, score and notes',
    run: async () => {
        const { mergeCluster } = await import('../dist/utils/trackerMergePolicy.js');
        const outcome = mergeCluster([
            row({ num: 2, score: '4/5', status: 'Offer', report: '—', pdf: '✅', notes: 'referred by a friend' }),
            row({ num: 1, score: '2/5', status: 'Evaluated', report: '007', pdf: '❌', notes: '' }),
        ]);
        const k = outcome.keeper;
        if (k.status !== 'Offer') throw new Error('status lost: ' + k.status);
        if (k.report !== '007') throw new Error('report lost: ' + k.report);
        if (k.pdf !== '✅') throw new Error('pdf marker lost: ' + k.pdf);
        if (k.score !== '4/5') throw new Error('score lost: ' + k.score);
        if (!k.notes.includes('referred by a friend')) throw new Error('notes lost: ' + k.notes);
        if (outcome.merged.length !== 1) throw new Error('merged count wrong');
        if (outcome.merged[0].num !== 2) throw new Error('discarded row not recorded');
        const trail = outcome.provenance.join('; ');
        for (const expected of ['status Offer from #2', 'score 4/5 from #2', 'notes from #2']) {
            if (!trail.includes(expected)) throw new Error('provenance missing "' + expected + '": ' + trail);
        }
    },
});

tests.push({
    name: 'the row that carries a report link is the one kept',
    run: async () => {
        const { mergeCluster } = await import('../dist/utils/trackerMergePolicy.js');
        const outcome = mergeCluster([
            row({ num: 5, report: '—', score: '5/5' }),
            row({ num: 9, report: '012', score: '2/5' }),
        ]);
        if (outcome.keeper.num !== 9) throw new Error('kept #' + outcome.keeper.num + ' and lost the report identity');
    },
});

tests.push({
    name: 'weak matches are held for the operator unless explicitly allowed',
    run: async () => {
        const { planMerges } = await import('../dist/utils/trackerMergePolicy.js');
        const rows = [
            row({ num: 1, role: 'Software Engineer' }),
            row({ num: 2, role: 'Marketing Engineer' }),
        ];
        const strict = planMerges(rows);
        if (strict.outcomes.length !== 0) throw new Error('weak match merged without permission');
        if (strict.held.length !== 1) throw new Error('weak match not reported: ' + JSON.stringify(strict.held));
        const permissive = planMerges(rows, { includeWeak: true });
        if (permissive.outcomes.length !== 1) throw new Error('includeWeak was ignored');
    },
});

tests.push({
    name: 'every discarded row is named in the audit trail',
    run: async () => {
        const { planMerges, describeMerges } = await import('../dist/utils/trackerMergePolicy.js');
        const { outcomes } = planMerges([row({ num: 1 }), row({ num: 2 }), row({ num: 3, status: 'Offer' })]);
        const trail = describeMerges(outcomes).join('\n');
        if (!trail.includes('#2') || !trail.includes('#3')) throw new Error('audit trail incomplete: ' + trail);
        if (!trail.includes('into #1')) throw new Error('keeper not identified: ' + trail);
    },
});

tests.push({
    name: 'dedup applies the shared policy and changes the kept line, not just the status',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/trackerDedup.ts', 'utf8');
        if (!/planMerges\(candidates\)/.test(source)) throw new Error('dedup does not use the shared policy');
        if (!/parts\[8\] = outcome\.keeper\.report/.test(source)) throw new Error('report column is not rewritten');
        if (!/parts\[9\] = outcome\.keeper\.notes/.test(source)) throw new Error('notes column is not rewritten');
    },
});

export default tests;
