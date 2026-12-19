/** W38 — cloud upload signing and backup identity. */

const tests = [];

tests.push({
    name: 'signature matches the AWS documented test vector',
    run: async () => {
        const s3 = await import('../dist/utils/s3Signing.js');
        const r = s3.signRequest({
            method: 'GET',
            url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
            headers: { Range: 'bytes=0-9' },
            payloadHash: s3.sha256Hex(''),
            accessKey: 'AKIAIOSFODNN7EXAMPLE',
            secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
            region: 'us-east-1',
            now: new Date('2013-05-24T00:00:00Z'),
        });
        const expected = 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41';
        if (r.signature !== expected) throw new Error('signature ' + r.signature + ' != ' + expected);
        if (!r.headers.Authorization.includes('Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request')) {
            throw new Error('credential scope wrong: ' + r.headers.Authorization);
        }
    },
});

tests.push({
    name: 'path-style endpoints sign the bucket in the canonical URI',
    run: async () => {
        const s3 = await import('../dist/utils/s3Signing.js');
        const virtual = s3.objectUrl({ bucket: 'b', key: 'a/x.tar.gz', region: 'us-east-1' });
        const pathStyle = s3.objectUrl({ bucket: 'b', key: 'a/x.tar.gz', region: 'us-east-1', endpoint: 'https://minio.local:9000' });
        if (s3.canonicalUri(virtual) !== '/a/x.tar.gz') throw new Error('virtual uri=' + s3.canonicalUri(virtual));
        if (s3.canonicalUri(pathStyle) !== '/b/a/x.tar.gz') throw new Error('path-style uri=' + s3.canonicalUri(pathStyle));
        if (pathStyle.search !== '') throw new Error('path-style url has a query');
    },
});

tests.push({
    name: 'object keys and query strings are encoded the way SigV4 requires',
    run: async () => {
        const s3 = await import('../dist/utils/s3Signing.js');
        if (s3.uriEncode("a b+c~d") !== 'a%20b%2Bc~d') throw new Error('uriEncode=' + s3.uriEncode('a b+c~d'));
        const url = s3.objectUrl({ bucket: 'b', key: 'jobs/2026-01-02 report.tar.gz', region: 'us-east-1' });
        if (url.pathname !== '/jobs/2026-01-02%20report.tar.gz') throw new Error('pathname=' + url.pathname);
        const q = new URL('https://h.example/x?b=2&a=1&a=0');
        if (s3.canonicalQueryString(q) !== 'a=0&a=1&b=2') throw new Error('query=' + s3.canonicalQueryString(q));
    },
});

tests.push({
    name: 'a path-style and a virtual-hosted request never share a signature',
    run: async () => {
        const s3 = await import('../dist/utils/s3Signing.js');
        const now = new Date('2026-01-02T03:04:05Z');
        const base = { method: 'PUT', payloadHash: s3.sha256Hex('x'), accessKey: 'AK', secretKey: 'SK', region: 'us-east-1', now };
        const a = s3.signRequest({ ...base, url: s3.objectUrl({ bucket: 'b', key: 'k.gz', region: 'us-east-1' }) });
        const b = s3.signRequest({ ...base, url: s3.objectUrl({ bucket: 'b', key: 'k.gz', region: 'us-east-1', endpoint: 'https://e.example' }) });
        if (a.signature === b.signature) throw new Error('different requests produced the same signature');
        if (!a.headers.Authorization.includes('Signature=' + a.signature)) throw new Error('authorization header missing signature');
        if (!a.signedHeaders.includes('host')) throw new Error('host is not signed');
    },
});

tests.push({
    name: 'backup identity is proven by size and checksum, not by HTTP 200',
    run: async () => {
        const s3 = await import('../dist/utils/s3Signing.js');
        const body = Buffer.from('archive-bytes');
        const expected = { objectKey: 'archives/x.tar.gz', localBytes: body.length, localMd5: s3.md5Hex(body) };
        const good = s3.compareBackupIdentity(expected, { contentLength: body.length, etag: `"${s3.md5Hex(body)}"` });
        if (!good.ok) throw new Error('a matching object failed: ' + good.problems.join('; '));
        const wrongSize = s3.compareBackupIdentity(expected, { contentLength: body.length + 1, etag: s3.md5Hex(body) });
        if (wrongSize.ok) throw new Error('a size mismatch passed');
        const wrongHash = s3.compareBackupIdentity(expected, { contentLength: body.length, etag: s3.md5Hex('other') });
        if (wrongHash.ok) throw new Error('a checksum mismatch passed');
        const noEtag = s3.compareBackupIdentity(expected, { contentLength: body.length, etag: null });
        if (noEtag.ok) throw new Error('a missing ETag was accepted');
        const multipartUnknown = s3.compareBackupIdentity(expected, { contentLength: body.length, etag: 'abc-3' });
        if (!multipartUnknown.ok) throw new Error('a multipart ETag with no metadata should still pass on size');
        const multipartBad = s3.compareBackupIdentity(expected, { contentLength: body.length, etag: 'abc-3', metadataSha256: 'deadbeef' }, 'goodsha');
        if (multipartBad.ok) throw new Error('metadata mismatch under a multipart ETag passed');
    },
});

tests.push({
    name: 'the uploader signs what it sends and verifies before atomically publishing a sealed receipt',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/cloudUpload.ts', 'utf8');
        const body = source.slice(source.indexOf('export async function uploadArchive('),
            source.indexOf('export async function uploadAllPendingArchives('));
        const verify = source.slice(source.indexOf('async function storeVerifiedObject('),
            source.indexOf('export async function uploadArchive('));
        for (const [section, steps] of [
            [verify, ['buildPutRequest({', 'await requestWith(', 'await headObject(',
                'observed.contentLength', 'compareBackupIdentity(']],
            [body, ['await storeVerifiedObject(objectKey', 'await storeVerifiedObject(destinations.manifestKey',
                'uploadReceiptVersion: UPLOAD_RECEIPT_VERSION', 'fs.renameSync(tmp, manifestPath)']],
        ]) {
            let previous = -1;
            for (const step of steps) {
                const at = section.indexOf(step);
                if (at <= previous) throw new Error('upload receipt step missing or out of order: ' + step);
                previous = at;
            }
        }
        if (/function buildSigningKey/.test(source)) throw new Error('a second, hand-rolled signer is still present');
        if (!/signRequest\(/.test(source)) throw new Error('uploader does not use the shared signer');
        if (!/fs.openSync\(tmp, 'wx', 0o444\)/.test(body)) throw new Error('receipt was not staged exclusively and sealed');
        if (/chmodSync\(manifestPath/.test(body)) throw new Error('the original sealed manifest was made writable');
    },
});

export default tests;
