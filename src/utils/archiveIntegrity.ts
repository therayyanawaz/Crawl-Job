/**
 * W37 — archives are immutable, verified and restorable.
 *
 * An archive is the only surviving copy of a dataset shard once the original
 * is deleted, so the checksum written next to it has to mean something. These
 * helpers are pure: they decide whether an archive is trustworthy (right
 * members, right bytes, right checksum) and what a restore would write, without
 * touching the disk.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const MANIFEST_VERSION = 2;

export function sha256File(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** The manifest always sits next to its archive as `<name>.manifest.json`. */
export function manifestPathFor(archivePath: string): string {
    return archivePath.endsWith('.tar.gz')
        ? archivePath.replace(/\.tar\.gz$/, '.manifest.json')
        : `${archivePath}.manifest.json`;
}

/** Normalises one tar member name (strips a leading ./ and surrounding space). */
export function normalizeMember(name: string): string {
    return name.trim().replace(/^\.\//, '');
}

/** Parses `tar -tzf` output into member names. */
export function parseTarMembers(stdout: string): string[] {
    return stdout
        .split(/\r?\n/)
        .map(normalizeMember)
        .filter((l) => l.length > 0 && !l.endsWith('/'));
}

/** True when a manifest path could escape the restore directory. */
export function isUnsafeMemberPath(originalPath: string): boolean {
    const parts = originalPath.replace(/\\/g, '/').split('/');
    return parts.some((p) => p === '..') || /^[A-Za-z]:/.test(originalPath) || originalPath.startsWith('/');
}

export function expectedMembers(manifest: { files: { originalPath: string }[] }): string[] {
    return manifest.files
        .map((f) => (f.originalPath.replace(/\\/g, '/').split('/').pop() ?? ''))
        .filter(Boolean);
}

/**
 * An archive is only as good as its members: a tar that dropped a shard would
 * silently lose data the moment the originals are removed.
 */
export function compareMembers(expected: string[], actual: string[]): { missing: string[]; extra: string[]; ok: boolean } {
    const have = new Set(actual);
    const want = new Set(expected);
    const missing = [...want].filter((m) => !have.has(m)).sort();
    const extra = [...have].filter((m) => !want.has(m)).sort();
    return { missing, extra, ok: missing.length === 0 && extra.length === 0 && have.size === actual.length && want.size === expected.length };
}

export interface ManifestLike {
    manifestVersion?: number;
    archiveSha256?: string;
    archiveSizeBytes?: number;
    totalRecords?: number;
    files: { originalPath: string; sizeBytes?: number; sha256?: string }[];
}

export interface VerifyOutcome {
    ok: boolean;
    /** Every reason the archive cannot be trusted, in plain words. */
    problems: string[];
    members: { expected: string[]; missing: string[]; extra: string[] };
}

export function verifyArchive(input: {
    manifest: ManifestLike;
    archiveSha256: string;
    archiveSizeBytes: number;
    tarMembers: string[];
}): VerifyOutcome {
    const problems: string[] = [];
    const expected = expectedMembers(input.manifest);
    // Callers may hand over raw `tar -tzf` lines; a "./" prefix is noise, not a member.
    const members = compareMembers(expected, input.tarMembers.map(normalizeMember));

    if (!input.manifest.manifestVersion || input.manifest.manifestVersion < MANIFEST_VERSION) {
        problems.push('manifest predates checksum verification, so the archive cannot be trusted');
    }
    if (!input.manifest.archiveSha256) {
        problems.push('manifest records no archive checksum');
    } else if (input.manifest.archiveSha256 !== input.archiveSha256) {
        problems.push('archive checksum does not match the manifest (the file changed or is corrupt)');
    }
    if (typeof input.manifest.archiveSizeBytes === 'number' && input.manifest.archiveSizeBytes !== input.archiveSizeBytes) {
        problems.push(`archive size ${input.archiveSizeBytes} does not match the manifest (${input.manifest.archiveSizeBytes})`);
    }
    if (new Set(expected).size !== expected.length || new Set(input.tarMembers).size !== input.tarMembers.length) {
        problems.push('duplicate archive member names');
    }
    if (members.missing.length > 0) problems.push(`archive is missing ${members.missing.length} expected member(s): ${members.missing.join(', ')}`);
    if (members.extra.length > 0) problems.push(`archive contains ${members.extra.length} unexpected member(s): ${members.extra.join(', ')}`);

    return { ok: problems.length === 0, problems, members: { expected, missing: members.missing, extra: members.extra } };
}

/** A restore plan states exactly which files would be written, and refuses on any doubt. */
export interface RestorePlan {
    ok: boolean;
    targetDir: string;
    files: { name: string; targetPath: string; existsAlready: boolean }[];
    refused: string | null;
}

export function planRestore(input: {
    verification: VerifyOutcome;
    manifest: ManifestLike;
    targetDir: string;
    existingNames: string[];
}): RestorePlan {
    const existing = new Set(input.existingNames);
    const files = expectedMembers(input.manifest).map((name) => ({
        name,
        targetPath: `${input.targetDir.replace(/[\\/]+$/, '')}/${name}`,
        existsAlready: existing.has(name),
    }));
    const collision = files.find(file => file.existsAlready);
    if (collision) return { ok: false, targetDir: input.targetDir, files, refused: "Restore target already contains " + collision.name };
    if (!input.verification.ok) {
        return { ok: false, targetDir: input.targetDir, files, refused: input.verification.problems[0] };
    }
    if (files.length === 0) {
        return { ok: false, targetDir: input.targetDir, files, refused: 'manifest lists no files to restore' };
    }
    const unsafe = input.manifest.files.find((f) => isUnsafeMemberPath(f.originalPath));
    if (unsafe) {
        return { ok: false, targetDir: input.targetDir, files, refused: `manifest contains an unsafe member path: ${unsafe.originalPath}` };
    }
    return { ok: true, targetDir: input.targetDir, files, refused: null };
}

/** Archives are read-only once sealed; a sealed file cannot be replaced in place. */
export const SEALED_MODE = 0o444;

export function isSealed(mode: number): boolean {
    return (mode & 0o222) === 0;
}
