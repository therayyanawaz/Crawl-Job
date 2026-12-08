/**
 * src/utils/retention.ts
 *
 * One validated definition of a retention window, shared by archive, cleanup,
 * liveness and the maintenance CLI.
 *
 * A retention value derived from user input or the environment must never be
 * coerced: `NaN` comparisons silently evaluate false, which turns "keep data
 * for 90 days" into "delete everything".
 */

export class InvalidRetentionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'InvalidRetentionError';
    }
}

/** Upper bound (~27 years) that catches accidental unit slips. */
export const MAX_RETENTION_DAYS = 10_000;

/**
 * Validates a retention window in whole days.
 *
 * @throws InvalidRetentionError for non-numeric, non-finite, fractional,
 *         negative or absurdly large values.
 */
export function validateRetentionDays(value: unknown, label = 'retention days'): number {
    const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
        throw new InvalidRetentionError(`${label} must be a finite number (received ${JSON.stringify(value)})`);
    }
    if (!Number.isInteger(parsed)) {
        throw new InvalidRetentionError(`${label} must be a whole number of days (received ${parsed})`);
    }
    if (parsed < 0) {
        throw new InvalidRetentionError(`${label} must not be negative (received ${parsed})`);
    }
    if (parsed > MAX_RETENTION_DAYS) {
        throw new InvalidRetentionError(`${label} must not exceed ${MAX_RETENTION_DAYS} (received ${parsed})`);
    }
    return parsed;
}
