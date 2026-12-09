/** W34 — one due-date policy derived from what actually happened. */

const tests = [];
const actionable = (s) => ['applied', 'responded', 'interview'].includes(s);

tests.push({
    name: 'a recorded application date beats the tracker row date',
    run: async () => {
        const { resolveDueDate } = await import('../dist/utils/dueDatePolicy.js');
        const r = resolveDueDate({ date: '2026-02-01', notes: 'applied 2026-01-10, referred' }, actionable);
        if (r.appliedDate !== '2026-01-10') throw new Error('used ' + r.appliedDate);
        if (r.source !== 'note') throw new Error('source=' + r.source);
        if (!r.evidenceNote || !r.evidenceNote.includes('2026-02-01')) throw new Error('disagreement not reported: ' + r.evidenceNote);
    },
});

tests.push({
    name: 'a status event into an actionable state is used when there is no note',
    run: async () => {
        const { resolveDueDate } = await import('../dist/utils/dueDatePolicy.js');
        const r = resolveDueDate({
            date: '2026-02-01',
            notes: '',
            statusEvents: [{ status: 'Evaluated', date: '2026-01-05' }, { status: 'applied', date: '2026-01-20' }],
        }, actionable);
        if (r.appliedDate !== '2026-01-20' || r.source !== 'status-event') throw new Error(JSON.stringify(r));
    },
});

tests.push({
    name: 'the earliest application attempt wins over later ones',
    run: async () => {
        const { resolveDueDate } = await import('../dist/utils/dueDatePolicy.js');
        const r = resolveDueDate({ date: '2026-02-01', notes: 'applied 2026-01-20; re-applied 2026-01-25' }, actionable);
        if (r.appliedDate !== '2026-01-20') throw new Error('used ' + r.appliedDate);
    },
});

tests.push({
    name: 'without evidence the tracker row is used, and the source says so',
    run: async () => {
        const { resolveDueDate, summarizeSources } = await import('../dist/utils/dueDatePolicy.js');
        const r = resolveDueDate({ date: '2026-02-01' }, actionable);
        if (r.appliedDate !== '2026-02-01' || r.source !== 'tracker-row') throw new Error(JSON.stringify(r));
        const none = resolveDueDate({ date: 'not-a-date' }, actionable);
        if (none.appliedDate !== null || none.source !== null) throw new Error('accepted a malformed date: ' + JSON.stringify(none));
        const counts = summarizeSources([r, none]);
        if (counts['tracker-row'] !== 1 || counts.none !== 1) throw new Error(JSON.stringify(counts));
    },
});

tests.push({
    name: 'a due date can never precede its own application date',
    run: async () => {
        const { clampDueDate } = await import('../dist/utils/dueDatePolicy.js');
        if (clampDueDate('2026-01-01', '2026-01-10') !== '2026-01-10') throw new Error('clamped backwards date not corrected');
        if (clampDueDate('2026-01-17', '2026-01-10') !== '2026-01-17') throw new Error('a legitimate date was moved');
        if (clampDueDate(null, '2026-01-10') !== null) throw new Error('null date invented');
    },
});

tests.push({
    name: 'two rows written the same day no longer share a deadline when they were applied apart',
    run: async () => {
        const { resolveDueDate } = await import('../dist/utils/dueDatePolicy.js');
        const a = resolveDueDate({ date: '2026-02-01', notes: 'applied 2026-01-10' }, actionable);
        const b = resolveDueDate({ date: '2026-02-01', notes: 'applied 2026-01-28' }, actionable);
        if (a.appliedDate === b.appliedDate) throw new Error('both rows still share the tracker row date');
    },
});

tests.push({
    name: 'the cadence engine uses the shared policy',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/followupCadence.ts', 'utf8');
        if (!/resolveDueDate\(/.test(source)) throw new Error('cadence does not use the policy');
        if (!/clampDueDate\(/.test(source)) throw new Error('cadence does not clamp due dates');
        if (/parseAppliedDate\(app\.notes\) \|\| app\.date/.test(source)) throw new Error('old note-or-row shortcut still present');
    },
});

export default tests;
