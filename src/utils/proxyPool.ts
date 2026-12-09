/**
 * W25 — a live proxy pool that selection actually reads from.
 *
 * The old pool was bound once at startup and rotation replaced the local
 * array, so whatever was crawled kept using the proxies discovered first and
 * dead ones stayed in rotation. This pool is mutable and the selection
 * function reads it on every request.
 *
 * Health is learned from real outcomes rather than a timed synthetic probe: a
 * proxy that succeeds is credited, a proxy that fails is quarantined with a
 * doubling backoff, and a quarantined proxy returns once its backoff expires.
 */

export interface ProxyPoolOptions {
    /** Minimum number of healthy proxies before the pool asks for a refill. */
    minCount?: number;
    /** First quarantine period after a failure; doubles per consecutive failure. */
    baseBackoffMs?: number;
    maxBackoffMs?: number;
    /** A proxy is dropped entirely after this many consecutive failures. */
    maxConsecutiveFailures?: number;
    now?: () => number;
}

interface Entry {
    url: string;
    consecutiveFailures: number;
    quarantinedUntil: number;
    successes: number;
    failures: number;
    addedAt: number;
}

export interface ProxyPoolStats {
    total: number;
    available: number;
    down: number;
    dropped: number;
    needsRefill: boolean;
    entries: Array<{ url: string; successes: number; failures: number; state: 'up' | 'down' | 'quarantined' }>;
}

/** Masks credentials in a proxy URL, which is otherwise a password in a log. */
export function maskProxyUrl(url: string): string {
    try {
        const parsed = new URL(url);
        if (parsed.username || parsed.password) {
            parsed.username = '***';
            parsed.password = '***';
        }
        return parsed.toString();
    } catch {
        return '[invalid proxy url]';
    }
}

export class ProxyPool {
    private readonly entries = new Map<string, Entry>();
    private readonly minCount: number;
    private readonly baseBackoffMs: number;
    private readonly maxBackoffMs: number;
    private readonly maxConsecutiveFailures: number;
    private readonly now: () => number;
    private cursor = 0;
    private dropped = 0;

    constructor(urls: string[] = [], options: ProxyPoolOptions = {}) {
        this.minCount = Math.max(1, options.minCount ?? Number(process.env.PROXY_MIN_COUNT ?? 5));
        this.baseBackoffMs = options.baseBackoffMs ?? 30_000;
        this.maxBackoffMs = options.maxBackoffMs ?? 30 * 60_000;
        this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 5;
        this.now = options.now ?? Date.now;
        this.replaceAll(urls);
    }

    /** Union of new urls; existing entries keep their health history. */
    add(urls: string[]): number {
        let added = 0;
        for (const url of urls) {
            if (!url || this.entries.has(url)) continue;
            this.entries.set(url, {
                url,
                consecutiveFailures: 0,
                quarantinedUntil: 0,
                successes: 0,
                failures: 0,
                addedAt: this.now(),
            });
            added++;
        }
        return added;
    }

    replaceAll(urls: string[]): void {
        this.entries.clear();
        this.add(urls);
    }

    remove(url: string): boolean {
        this.dropped++;
        return this.entries.delete(url);
    }

    get size(): number {
        return this.entries.size;
    }

    private isAvailable(entry: Entry, now: number): boolean {
        return entry.quarantinedUntil <= now;
    }

    /** Round-robin over currently available proxies; null when none is up. */
    choose(): string | null {
        const now = this.now();
        const available = [...this.entries.values()].filter((e) => this.isAvailable(e, now));
        if (available.length === 0) return null;
        const pick = available[this.cursor % available.length];
        this.cursor = (this.cursor + 1) % available.length;
        return pick.url;
    }

    recordSuccess(url: string): void {
        const entry = this.entries.get(url);
        if (!entry) return;
        entry.successes++;
        entry.consecutiveFailures = 0;
        entry.quarantinedUntil = 0;
    }

    recordFailure(url: string, reason = 'unknown'): void {
        const entry = this.entries.get(url);
        if (!entry) return;
        entry.failures++;
        entry.consecutiveFailures++;
        if (entry.consecutiveFailures >= this.maxConsecutiveFailures) {
            this.remove(url);
            return;
        }
        const backoff = Math.min(
            this.maxBackoffMs,
            this.baseBackoffMs * Math.pow(2, entry.consecutiveFailures - 1)
        );
        void reason;
        entry.quarantinedUntil = this.now() + backoff;
    }

    /** Earliest moment any quarantined proxy returns, or null. */
    nextRecoveryAt(): number | null {
        const pending = [...this.entries.values()]
            .map((e) => e.quarantinedUntil)
            .filter((t) => t > this.now());
        return pending.length > 0 ? Math.min(...pending) : null;
    }

    needsRefill(): boolean {
        return this.availableCount() < this.minCount;
    }

    availableCount(): number {
        const now = this.now();
        return [...this.entries.values()].filter((e) => this.isAvailable(e, now)).length;
    }

    urls(): string[] {
        return [...this.entries.keys()];
    }

    stats(): ProxyPoolStats {
        const now = this.now();
        const list = [...this.entries.values()];
        return {
            total: list.length,
            available: list.filter((e) => this.isAvailable(e, now)).length,
            down: list.filter((e) => !this.isAvailable(e, now)).length,
            dropped: this.dropped,
            needsRefill: this.needsRefill(),
            entries: list.map((e) => ({
                url: maskProxyUrl(e.url),
                successes: e.successes,
                failures: e.failures,
                state: this.isAvailable(e, now) ? 'up' : 'quarantined',
            })),
        };
    }
}

/** The process-wide pool, so rotation and selection can never diverge. */
export const proxyPool = new ProxyPool();
