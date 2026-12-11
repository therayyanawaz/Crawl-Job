/**
 * W14 — secrets must not leak into logs or child processes.
 *
 * Two boundaries: text that is about to be logged, and the environment handed
 * to a spawned local script. Both default to withholding rather than exposing.
 */

const SECRET_KEY = /(api[_-]?key|token|secret|password|passwd|pwd|credential|authorization|cookie|session|private[_-]?key)/i;

/** Environment variables never passed to a child process. */
export function isSensitiveEnvKey(key: string): boolean {
    if (/^(DATABASE_URL|PROXY_URLS|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|ALERT_.*WEBHOOK.*|MODEL_SELECT_FILE_PASSPHRASE)$/i.test(key) || SECRET_KEY.test(key)) return true;
    // Database and cloud credentials have their own prefixes.
    return /^(PG|POSTGRES|SUPABASE|AWS|AZURE|GCP|R2|S3|SMTP|SERPER|JSEARCH|OPENAI|ANTHROPIC|GITHUB|GH)_/i.test(key);
}

/**
 * A copy of the environment with credential-bearing variables removed.
 * PATH and locale stay, because a script needs them to run at all.
 */
export function scrubbedEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(source)) {
        if (isSensitiveEnvKey(key)) continue;
        out[key] = value;
    }
    return out;
}

/**
 * Masks anything that looks like a credential inside a log line: bearer
 * tokens, query-string keys, and long opaque values.
 */
export function redactText(input: string): string {
    return input
        .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/-]+=*/gi, '$1 [redacted]')
        .replace(/([?&](?:api[_-]?key|key|token|access_token|apikey|code)=)[^&\s"']+/gi, '$1[redacted]')
        .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, '[redacted]');
}

/** True when a variable name looks like it carries a credential. */
export function isSecretName(name: string): boolean {
    return isSensitiveEnvKey(name);
}

/**
 * Removes userinfo and secret query parameters from a URL for logging.
 * Unparseable input is redacted wholesale rather than echoed.
 */
export function redactUrl(raw: string): string {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return redactText(raw);
    }
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
        if (SECRET_KEY.test(key) || /^(sig|signature|code)$/i.test(key)) {
            url.searchParams.set(key, '[redacted]');
        }
    }
    return redactText(url.toString());
}
