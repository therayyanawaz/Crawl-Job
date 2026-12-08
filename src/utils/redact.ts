/**
 * src/utils/redact.ts
 *
 * Central redaction for anything that reaches logs, console output or reports.
 *
 * Two rules:
 *   1. A secret value is never rendered. Presence is reported as a boolean or
 *      as a length, never as a prefix/suffix fragment.
 *   2. URLs and connection strings lose their userinfo and any query parameter
 *      whose name looks like a credential.
 */

/** Query parameters treated as credentials regardless of provider. */
const SENSITIVE_PARAM = /^(key|api[_-]?key|apikey|token|access[_-]?token|auth|authorization|password|passwd|secret|sig|signature|session|code)$/i;

/** Bare secret-looking tokens in free text (common provider prefixes). */
const SECRET_TOKEN = /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g;

/**
 * Returns true when a value looks like a credential. Use for conditional
 * logging; never log the value itself.
 */
export function isSecretName(name: string): boolean {
    return /(api[_-]?key|token|secret|password|passwd|private[_-]?key|credential)/i.test(name);
}

/** Masks a URL's userinfo and sensitive query parameters. */
export function redactUrl(input: string): string {
    let parsed: URL;
    try {
        parsed = new URL(input);
    } catch {
        return redactText(input);
    }

    if (parsed.username || parsed.password) {
        parsed.username = parsed.username ? '***' : '';
        parsed.password = parsed.password ? '***' : '';
    }
    for (const key of [...parsed.searchParams.keys()]) {
        if (SENSITIVE_PARAM.test(key)) parsed.searchParams.set(key, '***');
    }
    return parsed.toString();
}

/** Redacts URLs and well-known secret token shapes inside arbitrary text. */
export function redactText(input: string): string {
    return input
        .replace(/\b(https?:\/\/)([^\s/@]+)@/gi, '$1***@')
        .replace(/\b(https?:\/\/[^\s?#]+\?[^\s#]*)/gi, (match) => {
            try {
                return redactUrl(match);
            } catch {
                return '[redacted-url]';
            }
        })
        .replace(SECRET_TOKEN, '[redacted-secret]');
}

/**
 * Redacts a `DATABASE_URL`-style connection string (not a URL with a scheme,
 * e.g. `postgres://user:pass@host/db` is handled by redactUrl).
 */
export function redactConnectionString(input: string): string {
    return redactUrl(input);
}

/** Redacts every string in a shallow object, preserving key names. */
export function redactFields(fields: Record<string, string | number | boolean | undefined>): Record<string, string | number | boolean | undefined> {
    const out: Record<string, string | number | boolean | undefined> = {};
    for (const [key, value] of Object.entries(fields)) {
        if (typeof value === 'string') {
            out[key] = isSecretName(key) ? '***' : redactText(value);
        } else {
            out[key] = value;
        }
    }
    return out;
}
