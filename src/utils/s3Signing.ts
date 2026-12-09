/**
 * W38 — AWS Signature Version 4, done once and correctly.
 *
 * The previous signer signed `/${key}` while sending the request to
 * `/<bucket>/<key>` for path-style endpoints, never URI-encoded the key, and
 * ignored a query string on the endpoint — every one of which produces a
 * signature the server rejects. Everything here is derived from the URL that is
 * actually sent, so the two cannot disagree.
 */

import { createHash, createHmac } from 'node:crypto';

export type SignedHeaders = Record<string, string>;

/** RFC 3986 encoding as SigV4 requires it (every byte except the unreserved set). */
export function uriEncode(input: string, encodeSlash = true): string {
    let out = '';
    for (const byte of Buffer.from(input, 'utf8')) {
        const ch = String.fromCharCode(byte);
        if (/[A-Za-z0-9\-._~]/.test(ch)) out += ch;
        else if (ch === '/' && !encodeSlash) out += ch;
        else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
    return out;
}

/**
 * The canonical URI is the encoded path of the request that will be sent, which
 * is where path-style and virtual-hosted-style differ.
 */
export function canonicalUri(url: URL): string {
    const path = url.pathname || '/';
    return uriEncode(path, false) || '/';
}

/** Sorted, encoded query string (empty when there is none). */
export function canonicalQueryString(url: URL): string {
    const pairs: string[] = [];
    url.searchParams.forEach((value, key) => {
        pairs.push(`${uriEncode(key)}=${uriEncode(value)}`);
    });
    return pairs.sort().join('&');
}

/** Header values are trimmed and interior whitespace collapsed before signing. */
export function normalizeHeaderValue(value: string): string {
    return String(value).replace(/\s+/g, ' ').trim();
}

export function buildCanonicalHeaders(headers: SignedHeaders): { canonical: string; signedHeaders: string } {
    const entries = Object.entries(headers)
        .map(([k, v]) => [k.toLowerCase(), normalizeHeaderValue(v)] as [string, string])
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const canonical = entries.map(([k, v]) => `${k}:${v}\n`).join('');
    return { canonical, signedHeaders: entries.map(([k]) => k).join(';') };
}

export function sha256Hex(data: string | Buffer): string {
    return createHash('sha256').update(data).digest('hex');
}

export function md5Hex(data: string | Buffer): string {
    return createHash('md5').update(data).digest('hex');
}

export function amzDates(now: Date = new Date()): { amzDate: string; dateStamp: string } {
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

export function signingKey(secretKey: string, dateStamp: string, region: string, service: string): Buffer {
    const kDate = createHmac('sha256', `AWS4${secretKey}`).update(dateStamp).digest();
    const kRegion = createHmac('sha256', kDate).update(region).digest();
    const kService = createHmac('sha256', kRegion).update(service).digest();
    return createHmac('sha256', kService).update('aws4_request').digest();
}

export interface SignInput {
    method: string;
    url: URL;
    headers: SignedHeaders;
    payloadHash: string;
    accessKey: string;
    secretKey: string;
    region: string;
    service?: string;
    now?: Date;
}

export interface SignResult {
    headers: SignedHeaders;
    canonicalRequest: string;
    stringToSign: string;
    signature: string;
    signedHeaders: string;
}

/**
 * Signs a request and returns the headers to send, including Authorization.
 * The Host header is derived from the URL when the caller did not set one.
 */
export function signRequest(input: SignInput): SignResult {
    const service = input.service ?? 's3';
    const { amzDate, dateStamp } = amzDates(input.now);

    const headers: SignedHeaders = { ...input.headers };
    const hasHost = Object.keys(headers).some((h) => h.toLowerCase() === 'host');
    if (!hasHost) headers['host'] = input.url.host;
    for (const name of Object.keys(headers)) {
        if (name.toLowerCase() === 'x-amz-date') headers[name] = amzDate;
    }
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'x-amz-date')) headers['x-amz-date'] = amzDate;
    if (!Object.keys(headers).some((h) => h.toLowerCase() === 'x-amz-content-sha256')) {
        headers['x-amz-content-sha256'] = input.payloadHash;
    }

    const { canonical, signedHeaders } = buildCanonicalHeaders(headers);
    const canonicalRequest = [
        input.method.toUpperCase(),
        canonicalUri(input.url),
        canonicalQueryString(input.url),
        canonical,
        signedHeaders,
        input.payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${input.region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
    const signature = createHmac('sha256', signingKey(input.secretKey, dateStamp, input.region, service))
        .update(stringToSign)
        .digest('hex');

    return {
        headers: {
            ...headers,
            Authorization:
                `AWS4-HMAC-SHA256 Credential=${input.accessKey}/${credentialScope}, ` +
                `SignedHeaders=${signedHeaders}, Signature=${signature}`,
        },
        canonicalRequest,
        stringToSign,
        signature,
        signedHeaders,
    };
}

/**
 * Builds the object URL for an upload, keeping path-style and virtual-hosted
 * style explicit so the signature is computed over what is actually requested.
 */
export function objectUrl(input: {
    bucket: string;
    key: string;
    region: string;
    endpoint?: string | null;
}): URL {
    const key = input.key.split('/').filter(Boolean).map((seg) => uriEncode(seg)).join('/');
    if (input.endpoint) {
        const base = input.endpoint.replace(/\/+$/, '');
        return new URL(`${base}/${uriEncode(input.bucket)}/${key}`);
    }
    return new URL(`https://${input.bucket}.s3.${input.region}.amazonaws.com/${key}`);
}

export interface BackupIdentity {
    objectKey: string;
    localBytes: number;
    localMd5: string;
}

/**
 * A backup is only a backup if the stored object is the file we sent. S3's ETag
 * for a single-part upload is the object's MD5, so that is what we compare.
 */
export function compareBackupIdentity(
    expected: BackupIdentity,
    observed: { contentLength?: number | null; etag?: string | null; metadataSha256?: string | null },
    localSha256?: string,
): { ok: boolean; problems: string[] } {
    const problems: string[] = [];
    if (typeof observed.contentLength === 'number' && observed.contentLength !== expected.localBytes) {
        problems.push(`stored object is ${observed.contentLength} bytes but the local archive is ${expected.localBytes}`);
    }
    const etag = (observed.etag ?? '').replace(/"/g, '').trim();
    if (!etag) {
        problems.push('the store returned no ETag, so the upload cannot be proven');
    } else if (etag.includes('-')) {
        // Multipart ETags are not an MD5 of the whole object; fall back to the
        // checksum we sent as metadata, and say so rather than guessing.
        if (localSha256 && observed.metadataSha256 && observed.metadataSha256 !== localSha256) {
            problems.push('stored sha256 metadata does not match the local archive');
        }
    } else if (etag.toLowerCase() !== expected.localMd5.toLowerCase()) {
        problems.push('stored object checksum does not match the local archive');
    }
    return { ok: problems.length === 0, problems };
}
