/**
 * W20 — per-run accounting of page outcomes.
 *
 * Every extractor result is counted here, so a run can say how many pages were
 * real, empty, blocked or drifted. Without this a blocked board looks exactly
 * like a board with no jobs.
 */

import type { PageOutcome, PageOutcomeKind } from '../extractors/outcome.js';

export interface PageOutcomeSummary {
    pages: number;
    byKind: Record<PageOutcomeKind, number>;
    bySource: Record<string, Record<PageOutcomeKind, number>>;
    skippedRecords: number;
    lastOutcomes: Array<{
        source: string;
        pageType: 'hub' | 'detail';
        kind: PageOutcomeKind;
        reason?: string;
        url: string;
    }>;
}

const KINDS: PageOutcomeKind[] = [
    'completed',
    'completed_empty',
    'partial',
    'blocked',
    'drift',
    'navigation'
];

function emptyKinds(): Record<PageOutcomeKind, number> {
    return KINDS.reduce(
        (acc, kind) => {
            acc[kind] = 0;
            return acc;
        },
        {} as Record<PageOutcomeKind, number>
    );
}

let summary: PageOutcomeSummary = {
    pages: 0,
    byKind: emptyKinds(),
    bySource: {},
    skippedRecords: 0,
    lastOutcomes: []
};

export function recordPageOutcome(
    outcome: Pick<PageOutcome, 'kind' | 'source' | 'pageType' | 'url' | 'reason' | 'counts'>
): void {
    summary.pages += 1;
    summary.byKind[outcome.kind] += 1;

    const perSource = (summary.bySource[outcome.source] ??= emptyKinds());
    perSource[outcome.kind] += 1;

    summary.skippedRecords += outcome.counts.skipped;

    summary.lastOutcomes.push({
        source: outcome.source,
        pageType: outcome.pageType,
        kind: outcome.kind,
        reason: outcome.reason,
        url: outcome.url
    });

    if (summary.lastOutcomes.length > 50) {
        summary.lastOutcomes.shift();
    }
}

export function getPageOutcomeSummary(): PageOutcomeSummary {
    return {
        ...summary,
        byKind: { ...summary.byKind },
        bySource: Object.fromEntries(
            Object.entries(summary.bySource).map(([source, kinds]) => [source, { ...kinds }])
        ),
        lastOutcomes: [...summary.lastOutcomes]
    };
}

export function resetPageOutcomes(): void {
    summary = {
        pages: 0,
        byKind: emptyKinds(),
        bySource: {},
        skippedRecords: 0,
        lastOutcomes: []
    };
}
