/** Local evidence for cloud retention. A receipt is historical, not a live S3 check. */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { MANIFEST_VERSION } from './archiveIntegrity.js';
import { objectUrl, sha256Hex } from './s3Signing.js';

const DIGEST = /^[a-f0-9]{64}$/i;
// Only version 2 proves which configured destination was verified by HEAD.
export const UPLOAD_RECEIPT_VERSION = 2;
export const DEFAULT_S3_REGION = 'ap-south-1';
const RECEIPT_FIELDS = [
    'uploadReceiptVersion', 'uploadedAt', 's3Key', 'uploadedBytes', 'uploadedSha256', 'uploadedDestinationSha256',
] as const;

export interface StoredManifest {
    fields: Record<string, unknown>;
    stat: Stats;
}

export interface ArchiveSeal {
    bytes: number;
    sha256: string;
}

export type LocalBackupReceipt =
    | { status: 'verified' }
    | { status: 'missing' | 'invalid'; reason: string };

export function regularFileStat(file: string, label: string): Stats {
    const stat = lstatSync(file);
    if (!stat.isFile()) throw new Error(label + ' is not a regular file');
    return stat;
}

function sameFileVersion(a: Stats, b: Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
        a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

export function assertFileUnchanged(file: string, stat: Stats, label: string): void {
    if (!sameFileVersion(stat, regularFileStat(file, label))) {
        throw new Error(label + ' changed during verification');
    }
}

export function readStoredManifest(file: string): StoredManifest {
    let stat: Stats;
    try {
        stat = regularFileStat(file, 'archive manifest');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('archive manifest is missing');
        throw error;
    }
    let raw: unknown;
    try {
        const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || !sameFileVersion(stat, opened)) throw new Error('archive manifest changed');
            raw = JSON.parse(readFileSync(fd, 'utf8'));
            if (!sameFileVersion(stat, fstatSync(fd))) throw new Error('archive manifest changed');
        } finally {
            closeSync(fd);
        }
    } catch {
        throw new Error('archive manifest is unreadable or malformed');
    }
    assertFileUnchanged(file, stat, 'archive manifest');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('archive manifest is malformed');
    return { fields: raw as Record<string, unknown>, stat };
}

export function readArchiveSeal(manifest: StoredManifest, actualBytes: number): ArchiveSeal {
    const { manifestVersion, archiveSizeBytes, archiveSha256 } = manifest.fields;
    if (manifestVersion !== MANIFEST_VERSION) {
        throw new Error('archive manifest is legacy or has an unsupported version');
    }
    if (typeof archiveSizeBytes !== 'number' || !Number.isSafeInteger(archiveSizeBytes) || archiveSizeBytes <= 0 ||
        typeof archiveSha256 !== 'string' || !DIGEST.test(archiveSha256)) {
        throw new Error('archive manifest has no valid size and checksum');
    }
    if (archiveSizeBytes !== actualBytes) throw new Error('local archive size differs from the manifest');
    return { bytes: archiveSizeBytes, sha256: archiveSha256.toLowerCase() };
}

export function archiveObjectKey(storageRoot: string, archivePath: string): string {
    const key = relative(storageRoot, archivePath).split(sep).join('/');
    if (!key.startsWith('archives/') || !key.endsWith('.tar.gz')) {
        throw new Error('file is outside the archive directory or is not an archive');
    }
    return key;
}

interface BackupDestination {
    s3Key: string;
    url: URL;
    sha256: string;
}

/** Resolve the exact unsigned object URL without storing potentially sensitive endpoint text. */
export function archiveBackupDestination(
    bucket: string,
    key: string,
    region: string,
    endpoint: string,
): BackupDestination {
    if (!/^[a-z0-9][a-z0-9.-]*$/i.test(bucket)) {
        throw new Error('backup destination requires a valid configured S3_BUCKET');
    }
    if (!endpoint && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(region)) {
        throw new Error('backup destination requires a valid S3_REGION');
    }
    if (endpoint) {
        const authority = /^https?:\/\/([^/]+)/i.exec(endpoint)?.[1];
        if (!authority || authority.includes('@') || /[?#\\\s]/.test(endpoint)) {
            throw new Error('backup destination requires an HTTP(S) endpoint without credentials, query or fragment');
        }
    }
    let url: URL;
    try {
        url = objectUrl({ bucket, key, region, endpoint });
    } catch {
        throw new Error('backup destination URL is not valid');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error('backup destination requires an HTTP(S) endpoint without credentials, query or fragment');
    }
    return { s3Key: 's3://' + bucket + '/' + key, url, sha256: sha256Hex(url.href) };
}

function validReceiptTime(value: unknown): boolean {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
    const time = Date.parse(value);
    if (!Number.isFinite(time) || time > Date.now()) return false;
    const canonical = new Date(time).toISOString();
    return canonical === value || canonical.replace(/\.000Z$/, 'Z') === value;
}

export function classifyBackupReceipt(
    manifest: StoredManifest,
    seal: ArchiveSeal,
    destination: BackupDestination,
): LocalBackupReceipt {
    const fields = manifest.fields;
    if (!RECEIPT_FIELDS.some((field) => Object.hasOwn(fields, field))) {
        return { status: 'missing', reason: 'no verified cloud receipt' };
    }
    if (fields.uploadReceiptVersion !== UPLOAD_RECEIPT_VERSION) {
        return { status: 'invalid', reason: 'cloud receipt predates strict upload verification for this destination or has an unsupported version' };
    }
    if (!validReceiptTime(fields.uploadedAt)) {
        return { status: 'invalid', reason: 'cloud receipt timestamp is missing or invalid' };
    }
    if (fields.s3Key !== destination.s3Key || fields.uploadedDestinationSha256 !== destination.sha256) {
        return { status: 'invalid', reason: 'cloud receipt records a different or unknown backup destination' };
    }
    if (fields.uploadedBytes !== seal.bytes) {
        return { status: 'invalid', reason: 'cloud receipt size is missing or differs from the manifest' };
    }
    if (typeof fields.uploadedSha256 !== 'string' || !DIGEST.test(fields.uploadedSha256) ||
        fields.uploadedSha256.toLowerCase() !== seal.sha256) {
        return { status: 'invalid', reason: 'cloud receipt checksum is missing or differs from the manifest' };
    }
    return { status: 'verified' };
}

/** Stream the sealed file and pin the opened inode during verification. */
export async function verifyLocalArchive(archivePath: string, stat: Stats, seal: ArchiveSeal): Promise<void> {
    const handle = await open(archivePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fstatSync(handle.fd);
        if (!opened.isFile() || !sameFileVersion(stat, opened)) throw new Error('local archive changed before verification');
        const sha256 = createHash('sha256');
        let bytes = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
            bytes += chunk.length;
            if (bytes > seal.bytes) throw new Error('local archive grew during verification');
            sha256.update(chunk);
        }
        if (bytes !== seal.bytes || sha256.digest('hex') !== seal.sha256) {
            throw new Error('local archive checksum does not match the verified backup receipt');
        }
        if (!sameFileVersion(stat, fstatSync(handle.fd))) throw new Error('local archive changed during verification');
        assertFileUnchanged(archivePath, stat, 'local archive');
    } finally {
        await handle.close();
    }
}
