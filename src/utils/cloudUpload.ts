/**
 * src/utils/cloudUpload.ts
 *
 * OPTIONAL — Only used when CLOUD_UPLOAD_ENABLED=true.
 *
 * Uploads archived .tar.gz files to any S3-compatible object store
 * using ONLY Node.js built-ins (https, crypto, fs).
 *
 * NO aws-sdk DEPENDENCY — implements AWS Signature Version 4 manually.
 * This keeps the package.json lean. For production workloads with many
 * concurrent uploads, consider adding @aws-sdk/client-s3.
 *
 * SUPPORTED BACKENDS
 * ──────────────────
 *  • AWS S3:              S3_ENDPOINT=          (leave blank — auto-detected)
 *  • DigitalOcean Spaces: S3_ENDPOINT=https://sgp1.digitaloceanspaces.com
 *  • MinIO (self-hosted): S3_ENDPOINT=http://your-minio-server:9000
 *  • Cloudflare R2:       S3_ENDPOINT=https://<accountid>.r2.cloudflarestorage.com
 *
 * WHY MANUAL SigV4?
 * ─────────────────
 * The aws-sdk v3 adds ~40 MB to node_modules (after tree-shaking ~3–5 MB).
 * For a student project that uploads weekly, the overhead isn't worth it.
 * SigV4 for a single PUT request is ~60 lines of crypto code — tractable.
 *
 * USAGE
 * ──────
 *   import { uploadArchive, uploadAllPendingArchives } from './utils/cloudUpload.js';
 *
 *   // Upload one file:
 *   await uploadArchive('/opt/crawl-job/storage/archives/2026/02/2026-02-14_jobs_001-010.tar.gz');
 *
 *   // Upload everything not yet uploaded:
 *   await uploadAllPendingArchives();
 */

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import * as http from 'http';
import { log } from 'crawlee';
import { buildPlan, executePlan } from './operationPlan.js';
import type { ArchiveManifest } from './archive.js';
import 'dotenv/config';

// ─── Config ───────────────────────────────────────────────────────────────────

const ENABLED = process.env.CLOUD_UPLOAD_ENABLED === 'true';
const S3_BUCKET = process.env.S3_BUCKET ?? '';
const S3_REGION = process.env.S3_REGION ?? 'ap-south-1'; // Mumbai — closest to India
const ACCESS_KEY = process.env.S3_ACCESS_KEY ?? '';
const SECRET_KEY = process.env.S3_SECRET_KEY ?? '';
const ENDPOINT = process.env.S3_ENDPOINT ?? ''; // blank = AWS S3

const STORAGE_DIR = process.env.CRAWLEE_STORAGE_DIR ?? path.join(process.cwd(), 'storage');
const ARCHIVES_ROOT = path.join(STORAGE_DIR, 'archives');

// ─── SigV4 Implementation ─────────────────────────────────────────────────────
// W38: signing lives in s3Signing.ts and is derived from the URL actually sent.

import { compareBackupIdentity, md5Hex, objectUrl, sha256Hex, signRequest } from './s3Signing.js';

/**
 * Signs a PUT of `body` to `bucket/key` and returns everything needed to send it.
 * The canonical URI comes from the same URL that will be requested, so
 * path-style endpoints sign /<bucket>/<key> instead of /<key>.
 */
export function buildPutRequest(input: {
    bucket: string;
    objectKey: string;
    region: string;
    endpoint?: string | null;
    accessKey: string;
    secretKey: string;
    body: Buffer;
    sha256: string;
    now?: Date;
}): { url: URL; headers: Record<string, string>; signature: string } {
    const url = objectUrl({ bucket: input.bucket, key: input.objectKey, region: input.region, endpoint: input.endpoint });
    const signed = signRequest({
        method: 'PUT',
        url,
        headers: {
            'Content-Type': 'application/gzip',
            'Content-Length': String(input.body.length),
            'x-amz-storage-class': 'STANDARD_IA',
            // Recorded so a multipart ETag can still be checked against it.
            'x-amz-meta-sha256': input.sha256,
        },
        payloadHash: input.sha256,
        accessKey: input.accessKey,
        secretKey: input.secretKey,
        region: input.region,
        now: input.now,
    });
    return { url, headers: signed.headers, signature: signed.signature };
}

/** Signs a HEAD of an uploaded object, so the identity of the backup can be read back. */
function buildHeadRequest(input: {
    bucket: string;
    objectKey: string;
    region: string;
    endpoint?: string | null;
    accessKey: string;
    secretKey: string;
    now?: Date;
}): { url: URL; headers: Record<string, string> } {
    const url = objectUrl({ bucket: input.bucket, key: input.objectKey, region: input.region, endpoint: input.endpoint });
    const signed = signRequest({
        method: 'HEAD',
        url,
        headers: {},
        payloadHash: sha256Hex(''),
        accessKey: input.accessKey,
        secretKey: input.secretKey,
        region: input.region,
        now: input.now,
    });
    return { url, headers: signed.headers };
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

interface RawResponse {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
}

function requestWith(url: URL, method: string, headers: Record<string, string>, body?: Buffer): Promise<number> {
    return sendRequest(url, method, headers, body).then((res) => {
        if (res.status >= 300) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 200)}`);
        return res.status;
    });
}

function sendRequest(url: URL, method: string, headers: Record<string, string>, body?: Buffer): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const isHttps = url.protocol === 'https:';
        const transport = isHttps ? https : http;
        const opts = {
            hostname: url.hostname,
            port: url.port || (isHttps ? 443 : 80),
            path: url.pathname + url.search,
            method,
            headers,
            timeout: 120_000, // 2 min — large archives on slow connections
        };
        const req = transport.request(opts, (res) => {
            let data = '';
            res.on('data', (c) => (data += c));
            res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, headers: res.headers as any, body: data }),
            );
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error(`${method} timed out`));
        });
        if (body) req.write(body);
        req.end();
    });
}

/** Reads back the stored object's size, checksum and metadata. */
async function headObject(
    url: URL,
    headers: Record<string, string>,
): Promise<{ contentLength: number | null; etag: string | null; metadataSha256: string | null }> {
    const res = await sendRequest(url, 'HEAD', headers);
    if (res.status >= 300) throw new Error(`HEAD HTTP ${res.status}`);
    const header = (name: string): string | null => {
        const value = res.headers[name];
        return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
    };
    const length = header('content-length');
    return {
        contentLength: length === null ? null : Number(length),
        etag: header('etag'),
        metadataSha256: header('x-amz-meta-sha256'),
    };
}

// ─── Main Exports ──────────────────────────────────────────────────────────────

/**
 * Uploads a single .tar.gz archive to the configured S3-compatible bucket.
 *
 * The object key mirrors the archive's local path structure:
 *   archives/2026/02/2026-02-14_jobs_001-010.tar.gz
 *
 * On success, writes `uploadedAt` into the companion manifest — this is
 * what cleanup.ts checks before allowing local deletion.
 */
export async function uploadArchive(archivePath: string): Promise<boolean> {
    if (!ENABLED) {
        log.debug('[CloudUpload] Cloud upload disabled. Skipping.');
        return false;
    }

    if (!S3_BUCKET || !ACCESS_KEY || !SECRET_KEY) {
        log.warning('[CloudUpload] S3_BUCKET, S3_ACCESS_KEY, or S3_SECRET_KEY not set in .env. Skipping upload.');
        return false;
    }

    if (!fs.existsSync(archivePath)) {
        log.error(`[CloudUpload] Archive not found: ${archivePath}`);
        return false;
    }

    const fileBuffer = fs.readFileSync(archivePath);
    const objectKey = path.relative(STORAGE_DIR, archivePath).split(path.sep).join('/');
    const relPath = path.relative(process.cwd(), archivePath);
    const sha256 = sha256Hex(fileBuffer);

    log.info(`[CloudUpload] Uploading ${relPath} → s3://${S3_BUCKET}/${objectKey} (${(fileBuffer.length / 1_048_576).toFixed(2)} MB)…`);

    try {
        const request = buildPutRequest({
            bucket: S3_BUCKET,
            objectKey,
            region: S3_REGION,
            endpoint: ENDPOINT,
            accessKey: ACCESS_KEY,
            secretKey: SECRET_KEY,
            body: fileBuffer,
            sha256,
        });

        const statusCode = await requestWith(request.url, 'PUT', request.headers, fileBuffer);
        log.info(`[CloudUpload] PUT ${relPath} → HTTP ${statusCode}. Verifying the stored object…`);

        // W38: an accepted PUT is not a backup. Read the object back and prove it
        // is the file we sent before the manifest is stamped as uploaded.
        const head = buildHeadRequest({
            bucket: S3_BUCKET,
            objectKey,
            region: S3_REGION,
            endpoint: ENDPOINT,
            accessKey: ACCESS_KEY,
            secretKey: SECRET_KEY,
        });
        const observed = await headObject(head.url, head.headers);
        const identity = compareBackupIdentity(
            { objectKey, localBytes: fileBuffer.length, localMd5: md5Hex(fileBuffer) },
            observed,
            sha256,
        );
        if (!identity.ok) {
            log.error(
                `[CloudUpload] ✗ ${relPath} was accepted but is not verifiably stored: ${identity.problems.join('; ')}. ` +
                'The manifest was left unstamped so the upload is retried.',
            );
            return false;
        }

        log.info(`[CloudUpload] ✓ Verified ${relPath} at s3://${S3_BUCKET}/${objectKey} (ETag ${observed.etag ?? 'n/a'}).`);

        // Stamp the manifest so cleanup.ts knows this archive is backed up.
        // W37 sealed the manifest read-only, so it is unsealed for the stamp and
        // sealed again immediately.
        const manifestPath = archivePath.replace(/\.tar\.gz$/, '.manifest.json');
        if (fs.existsSync(manifestPath)) {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as ArchiveManifest & {
                uploadedAt?: string;
                s3Key?: string;
                uploadedSha256?: string;
                uploadedBytes?: number;
            };
            manifest.uploadedAt = new Date().toISOString();
            manifest.s3Key = `s3://${S3_BUCKET}/${objectKey}`;
            manifest.uploadedSha256 = sha256;
            manifest.uploadedBytes = fileBuffer.length;
            try { fs.chmodSync(manifestPath, 0o644); } catch { /* Windows */ }
            const tmp = `${manifestPath}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf-8');
            fs.renameSync(tmp, manifestPath);
            try { fs.chmodSync(manifestPath, 0o444); } catch { /* Windows */ }
        }

        return true;
    } catch (err: any) {
        log.error(`[CloudUpload] Upload failed for ${relPath}: ${err.message}`);
        return false;
    }
}

/**
 * Finds all local archives that have NOT yet been uploaded (no uploadedAt in manifest)
 * and uploads them sequentially.
 *
 * Sequential (not parallel) to avoid saturating the server NIC.
 */
export async function uploadAllPendingArchives(): Promise<{ uploaded: number; failed: number }> {
    if (!ENABLED) {
        log.info('[CloudUpload] CLOUD_UPLOAD_ENABLED=false — skipping.');
        return { uploaded: 0, failed: 0 };
    }

    const findArchiveFiles = (dir: string): string[] => {
        if (!fs.existsSync(dir)) return [];
        const results: string[] = [];
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) results.push(...findArchiveFiles(full));
            else if (entry.isFile() && entry.name.endsWith('.tar.gz')) results.push(full);
        }
        return results;
    };

    const allArchives = findArchiveFiles(ARCHIVES_ROOT);
    const pending = allArchives.filter((fp) => {
        const mp = fp.replace('.tar.gz', '.manifest.json');
        if (!fs.existsSync(mp)) return true; // no manifest → treat as pending
        try {
            const m: any = JSON.parse(fs.readFileSync(mp, 'utf-8'));
            return !m.uploadedAt; // uploadedAt missing → not yet uploaded
        } catch {
            return true;
        }
    });

    log.info(`[CloudUpload] ${pending.length} archive(s) pending upload out of ${allArchives.length} total.`);

    // W39: one plan, executed item by item; a failure stops the rest so a
    // half-uploaded set is not reported as a clean run.
    const plan = buildPlan(
        'upload',
        'apply',
        null,
        pending.map((fp) => ({
            id: path.relative(ARCHIVES_ROOT, fp).split(path.sep).join('/'),
            path: fp,
            sizeBytes: fs.statSync(fp).size,
        })),
    );
    const byId = new Map(pending.map((fp) => [path.relative(ARCHIVES_ROOT, fp).split(path.sep).join('/'), fp]));
    log.info(`[CloudUpload] Plan ${plan.hash.slice(0, 12)}: ${plan.items.length} object(s).`);

    const report = await executePlan(plan, async (item) => {
        const ok = await uploadArchive(byId.get(item.id)!);
        if (!ok) throw new Error(`upload of ${item.id} did not verify`);
    });

    let uploaded = 0;
    let failed = 0;
    for (const outcome of report.outcomes) {
        if (outcome.status === 'applied') uploaded++;
        else if (outcome.status === 'failed') {
            failed++;
            log.error(`[CloudUpload] ${outcome.id}: ${outcome.error}`);
        } else {
            log.warning(`[CloudUpload] ${outcome.id} was not attempted because an earlier upload failed.`);
            failed++;
        }
    }

    log.info(`[CloudUpload] Done. Uploaded: ${uploaded} | Failed: ${failed}.`);
    return { uploaded, failed };
}
