/**
 * W34 — follow-ups are due from what actually happened.
 *
 * The cadence engine used to measure every deadline from the tracker's date
 * column. Two rows written on the same day but applied weeks apart got the same
 * follow-up date, and a first follow-up was still scheduled from the tracker
 * row even though the application had been sent much earlier.
 *
 * The due date is now derived from the best evidence available, in this order:
 * a recorded `applied YYYY-MM-DD` note, the status-history event that entered an
 * actionable state, and only then the tracker row date.
 */

export type DueDateSource = 'note' | 'status-event' | 'tracker-row';

export interface StatusEventLike {
    status: string;
    date: string;
}

export interface DueDateResolution {
    /** YYYY-MM-DD the cadence clock starts from. */
    appliedDate: string | null;
    source: DueDateSource | null;
    /** Set when the chosen evidence disagrees with the tracker row, for the report. */
    evidenceNote: string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function appliedDateFromNotes(notes: string | null | undefined): string | null {
    if (!notes) return null;
    const matches = [...String(notes).matchAll(/\bapplied\s+(\d{4}-\d{2}-\d{2})/gi)];
    if (matches.length === 0) return null;
    // The earliest recorded application attempt is the one that starts the clock.
    return matches.map((m) => m[1]).filter((d) => ISO.test(d)).sort()[0] ?? null;
}

export function actionableEventDate(
    events: StatusEventLike[],
    isActionable: (status: string) => boolean,
): string | null {
    const relevant = events
        .filter((e) => ISO.test(e.date) && isActionable(String(e.status ?? '').toLowerCase()))
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return relevant.length > 0 ? relevant[0].date : null;
}

/**
 * Resolves the date the follow-up cadence runs from, and says which evidence it
 * used so the summary can explain the deadline instead of asserting it.
 */
export function resolveDueDate(
    input: { date: string | null | undefined; notes?: string | null; statusEvents?: StatusEventLike[] },
    isActionable: (status: string) => boolean,
): DueDateResolution {
    const row = ISO.test(String(input.date ?? '')) ? String(input.date) : null;
    const note = appliedDateFromNotes(input.notes);
    const event = actionableEventDate(input.statusEvents ?? [], isActionable);

    if (note) {
        return {
            appliedDate: note,
            source: 'note',
            evidenceNote: row && note !== row ? `applied ${note} per notes; tracker row says ${row}` : null,
        };
    }
    if (event) {
        return {
            appliedDate: event,
            source: 'status-event',
            evidenceNote: row && event !== row ? `status changed on ${event}; tracker row says ${row}` : null,
        };
    }
    return { appliedDate: row, source: row ? 'tracker-row' : null, evidenceNote: null };
}

/**
 * Follow-ups due before their own application date are meaningless: the clock
 * never runs backwards, and neither does the due date.
 */
export function clampDueDate(dueDate: string | null, appliedDate: string | null): string | null {
    if (!dueDate) return null;
    if (!appliedDate || !ISO.test(dueDate) || !ISO.test(appliedDate)) return dueDate;
    return dueDate < appliedDate ? appliedDate : dueDate;
}

export function summarizeSources(resolutions: DueDateResolution[]): Record<DueDateSource | 'none', number> {
    const out: Record<DueDateSource | 'none', number> = { note: 0, 'status-event': 0, 'tracker-row': 0, none: 0 };
    for (const r of resolutions) {
        if (r.source) out[r.source] += 1;
        else out.none += 1;
    }
    return out;
}
