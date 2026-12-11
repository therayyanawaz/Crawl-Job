/**
 * src/utils/archive.ts
 *
 * Moves and compresses Crawlee dataset JSON shards that are older than a
 * configurable number of days into dated gzip archives, then writes a
 * JSON manifest so the archived content can be inspected without
 * decompressing the file.
 *
 * STORAGE TIERS
 * ─────────────
 *   Hot  (0 – ARCHIVE_AFTER_DAYS)   → storage/datasets/default/*.json
 *          Crawlee reads/writes here. Fast, uncompressed, on local SSD.
 *
 *   Warm (ARCHIVE_AFTER_DAYS – DELETE_AFTER_DAYS)
 *          → storage/archives/YYYY/MM/YYYY-MM-DD_jobs_NNN-NNN.tar.gz
 *          Gzip-compressed, on local disk. Readable with tar -tzf.
 *          ~70-80% smaller than raw JSON (job text compresses very well).
 *
 *   Cold (older than DELETE_AFTER_DAYS)
 *          → optionally uploaded to S3/Spaces/MinIO before local deletion.
 *          cleanup.ts handles the local deletion step.
 *
 * CRAWLEE SHARD FORMAT
 * ─────────────────────
 * Crawlee writes its dataset as sequentially numbered JSON files:
 *   storage/datasets/default/000000001.json
 *   storage/datasets/default/000000002.json
 *   ...
 * Each file is one or more JSON records (one per line — JSONL format).
 * We archive by FILE mtime, not by the job's scraped timestamp.
 *
 * WHY tar.gz AND NOT zip?
 * ─────────────────────────
 * tar.gz is the standard on Linux systems, available without any npm
 * dependency (Node's built-in zlib + tar child process). It preserves
 * file metadata, streams well, and is natively readable by every CLI
 * tool (tar, zcat, zgrep). zip would require a third-party npm package.
 *
 * USAGE
 * ──────
 *   import { archiveOldDatasets } from './utils/archive.js';
 *   await archiveOldDatasets(7);  // archive shards older than 7 days
 *
 * Or via CLI:
 *   npx ts-node src/maintenance.ts --archive 7
 */

import { storageRoot } from './statePaths.js';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { log } from 'crawlee';
import { validateRetentionDays } from './retention.js';

const execFileAsync = promisify(execFile);
import { scrubbedEnv } from './redact.js';
import { MANIFEST_VERSION, SEALED_MODE, manifestPathFor, parseTarMembers, planRestore, sha256File, verifyArchive } from './archiveIntegrity.js';
import 'dotenv/config';

// ─── Paths ────────────────────────────────────────────────────────────────────

const STORAGE_DIR = storageRoot();
const DATASET_DIR = path.join(STORAGE_DIR, 'datasets', 'default');
const ARCHIVES_ROOT = path.join(STORAGE_DIR, 'archives');

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ArchiveManifestEntry {
    originalPath: string;
    sizeBytes: number;
    recordCount: number;
    mtimeIso: string;
    /** W37: checksum of the original shard, so a restore can be proven exact. */
    sha256?: string;
}

export interface ArchiveManifest {
    /** W37: 1 = legacy (no checksum), 2 = checksummed and verified before deletion. */
    manifestVersion: number;
    createdAt: string;
    archivePath: string;
    archiveSizeBytes: number;
    /** W37: sha256 of the archive file itself. */
    archiveSha256: string;
    compressionRatio: string;
    totalRecords: number;
    totalOriginalBytes: number;
    files: ArchiveManifestEntry[];
}

export interface ArchiveResult {
    archivedFiles: number;
    skippedFiles: number;
    archivesCreated: string[];
    totalRecords: number;
    savedBytes: number;
    /** Number of files that could not be archived (permission, corruption, …). */
    errors: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Age gate: returns true if the file's mtime is older than daysOld days. */
function isOlderThan(filePath: string, daysOld: number): boolean {
    const stat = fs.statSync(filePath);
    const ageMs = Date.now() - stat.mtimeMs;
    const ageDays = ageMs / (1000 * 60 * 60 * 24);
    return ageDays >= daysOld;
}

/** Count the number of JSON records (lines) in a shard file. */
function countRecords(filePath: string): number {
    try {
        const content = fs.readFileSync(filePath, 'utf-8').trim();
        if (!content) return 0;
        return content.split('\n').filter((l) => l.trim().startsWith('{')).length;
    } catch {
        return 0;
    }
}

/**
 * Returns the archive directory path for a given date.
 * e.g. 2026-02-21 → storage/archives/2026/02
 */
function archiveDirForDate(date: Date): string {
    const year = date.getFullYear().toString();
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    return path.join(ARCHIVES_ROOT, year, month);
}

/**
 * Produces a human-readable file size string.
 */
function humanSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1_048_576).toFixed(2)} MB`;
}

/**
 * Runs the system tar with cwd set and only relative paths in argv.
 * GNU tar reads "C:\\..." as a remote host spec, so an absolute Windows path
 * made every archive fail with "Cannot connect to C:" — the paths are made
 * relative to the working directory instead.
 */
async function runTar(cwd: string, args: string[]): Promise<{ stdout: string }> {
    const result = await execFileAsync('tar', args, {
        cwd,
        maxBuffer: 50 * 1024 * 1024,
        env: scrubbedEnv(),
    });
    return { stdout: String(result.stdout ?? '') };
}

/** Path of `to` expressed relative to `from`, so tar never sees a drive letter. */
function relativeTarPath(from: string, to: string): string {
    return path.relative(from, to).split(path.sep).join('/');
}

// ─── Main Export ──────────────────────────────────────────────────────────────

/**
 * Archives Crawlee dataset shards older than `daysOld` days.
 *
 * Shards are grouped by calendar day (based on file mtime) and packed
 * into a single .tar.gz per day per run:
 *   storage/archives/2026/02/2026-02-14_jobs_001-010.tar.gz
 *
 * After a successful archive, originals are removed from the dataset dir.
 * A JSON manifest is written alongside the archive for quick inspection.
 *
 * @param daysOld  Minimum age in days for a shard to be eligible.
 *                 Set to 0 for a dry-run simulation (no files moved).
 * @param dryRun   If true, log what WOULD be archived without touching files.
 */
export async function archiveOldDatasets(
    daysOld: number = Number(process.env.ARCHIVE_AFTER_DAYS ?? 7),
    dryRun = false
): Promise<ArchiveResult> {
    // Fail closed: an invalid window must never be coerced into a destructive one.
    daysOld = validateRetentionDays(daysOld, 'archive window (days)');

    log.info(`[Archive] Scanning ${DATASET_DIR} for shards older than ${daysOld} day(s)…`);

    if (!fs.existsSync(DATASET_DIR)) {
        log.warning('[Archive] Dataset directory does not exist — nothing to archive.');
        return { archivedFiles: 0, skippedFiles: 0, archivesCreated: [], totalRecords: 0, savedBytes: 0, errors: 0 };
    }

    // Collect all .json shard files
    const allShards = fs.readdirSync(DATASET_DIR)
        .filter((f) => f.endsWith('.json') && f !== 'dedup-store.json')
        .map((f) => path.join(DATASET_DIR, f))
        .filter((fp) => fs.statSync(fp).isFile());

    // Split into eligible (old enough) and skip (too recent)
    const eligible = allShards.filter((fp) => isOlderThan(fp, daysOld));
    const skipped = allShards.length - eligible.length;

    log.info(`[Archive] ${allShards.length} total shards | ${eligible.length} eligible | ${skipped} too recent.`);

    if (eligible.length === 0) {
        log.info('[Archive] No shards eligible for archival. Done.');
        return { archivedFiles: 0, skippedFiles: skipped, archivesCreated: [], totalRecords: 0, savedBytes: 0, errors: 0 };
    }

    // Group eligible shards by their mtime calendar day
    const byDay = new Map<string, string[]>();
    for (const fp of eligible) {
        const mtime = fs.statSync(fp).mtime;
        const dayKey = mtime.toISOString().slice(0, 10); // "YYYY-MM-DD"
        if (!byDay.has(dayKey)) byDay.set(dayKey, []);
        byDay.get(dayKey)!.push(fp);
    }

    // Sort days oldest-first so archives are created in chronological order
    const sortedDays = [...byDay.keys()].sort();

    const result: ArchiveResult = {
        archivedFiles: 0,
        skippedFiles: skipped,
        archivesCreated: [],
        totalRecords: 0,
        savedBytes: 0,
        errors: 0,
    };

    for (const dayKey of sortedDays) {
        const shards = byDay.get(dayKey)!.sort(); // alphabetical = shard order
        const dayDate = new Date(dayKey);
        const archiveDir = archiveDirForDate(dayDate);

        // Derive a readable name from the first and last shard numbers
        const firstNum = path.basename(shards[0]).replace('.json', '');
        const lastNum = path.basename(shards[shards.length - 1]).replace('.json', '');
        const archiveName = `${dayKey}_jobs_${firstNum}-${lastNum}.tar.gz`;
        const archivePath = path.join(archiveDir, archiveName);
        const manifestPath = manifestPathFor(archivePath);

        // Gather metadata before archiving
        const entries: ArchiveManifestEntry[] = shards.map((fp) => {
            const stat = fs.statSync(fp);
            return {
                // W37: recorded relative to the storage root, not the cwd, so
                // the manifest never embeds "..\.." and stays portable.
                originalPath: path.relative(STORAGE_DIR, fp).split(path.sep).join('/'),
                sizeBytes: stat.size,
                recordCount: countRecords(fp),
                mtimeIso: stat.mtime.toISOString(),
                sha256: sha256File(fp),
            };
        });

        const totalRecords = entries.reduce((s, e) => s + e.recordCount, 0);
        const totalOriginalBytes = entries.reduce((s, e) => s + e.sizeBytes, 0);

        log.info(
            `[Archive] Day ${dayKey}: ${shards.length} shards, ` +
            `${totalRecords} records, ${humanSize(totalOriginalBytes)} uncompressed.`
        );

        if (dryRun) {
            log.info(`[Archive] DRY-RUN: Would create ${archivePath}`);
            log.info(`[Archive] DRY-RUN: Would delete ${shards.length} source shards.`);
            result.archivedFiles += shards.length;
            result.totalRecords += totalRecords;
            continue;
        }

        // W37: an archive is immutable. If one already exists for this day the
        // originals stay where they are rather than being dropped into a file
        // that would silently replace it.
        fs.mkdirSync(archiveDir, { recursive: true });
        if (fs.existsSync(archivePath)) {
            log.error(
                `[Archive] Refusing to overwrite existing archive ${path.relative(process.cwd(), archivePath)} — ` +
                'originals were kept.',
            );
            result.errors++;
            continue;
        }

        // Build tar.gz using the system `tar` binary — zero npm dependencies.
        // Equivalent: tar -czf archivePath -C DATASET_DIR shard1.json shard2.json ...
        try {
            await runTar(DATASET_DIR, [
                '-czf', relativeTarPath(DATASET_DIR, archivePath),
                ...shards.map((fp) => path.basename(fp)),
            ]);
        } catch (err: any) {
            log.error(`[Archive] tar.create failed for ${archivePath}: ${err.message}`);
            result.errors++;
            continue; // Skip this day — original files remain untouched
        }

        // Measure compressed size and checksum the archive
        const archiveStat = fs.statSync(archivePath);
        const archiveSizeBytes = archiveStat.size;
        const savedBytes = totalOriginalBytes - archiveSizeBytes;
        const archiveSha256 = sha256File(archivePath);

        // Write manifest
        const manifest: ArchiveManifest = {
            manifestVersion: MANIFEST_VERSION,
            createdAt: new Date().toISOString(),
            archivePath: path.relative(process.cwd(), archivePath),
            archiveSizeBytes,
            archiveSha256,
            compressionRatio: `${((1 - archiveSizeBytes / totalOriginalBytes) * 100).toFixed(1)}%`,
            totalRecords,
            totalOriginalBytes,
            files: entries,
        };

        // W37: prove the archive before the originals are deleted. A tar that
        // exits 0 can still be truncated or miss a member; deleting first and
        // discovering that later loses the data for good.
        let tarMembers: string[] = [];
        try {
            const listed = await runTar(path.dirname(archivePath), ['-tzf', path.basename(archivePath)]);
            tarMembers = parseTarMembers(listed.stdout);
        } catch (err: any) {
            log.error(`[Archive] Could not list ${archivePath}: ${err.message} — originals kept.`);
            try { fs.unlinkSync(archivePath); } catch { /* best effort */ }
            result.errors++;
            continue;
        }

        const verification = verifyArchive({
            manifest,
            archiveSha256: sha256File(archivePath),
            archiveSizeBytes: fs.statSync(archivePath).size,
            tarMembers,
        });
        if (!verification.ok) {
            log.error(`[Archive] Verification failed for ${archivePath}: ${verification.problems.join('; ')} — originals kept.`);
            try { fs.unlinkSync(archivePath); } catch { /* best effort */ }
            result.errors++;
            continue;
        }

        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');

        // Seal both files: read-only, so a later write cannot silently edit a
        // record of data that no longer exists anywhere else.
        for (const file of [archivePath, manifestPath]) {
            try { fs.chmodSync(file, SEALED_MODE); } catch { /* best effort on Windows */ }
        }

        log.info(
            `[Archive] ✓ Created ${path.relative(process.cwd(), archivePath)} ` +
            `(${humanSize(archiveSizeBytes)} compressed, ${manifest.compressionRatio} savings, ` +
            `${totalRecords} records).`
        );

        // Remove original shards only after confirmed archive creation
        for (const fp of shards) {
            try {
                fs.unlinkSync(fp);
            } catch (err: any) {
                log.warning(`[Archive] Could not delete ${fp}: ${err.message}`);
                result.errors++;
            }
        }

        result.archivedFiles += shards.length;
        result.totalRecords += totalRecords;
        result.savedBytes += savedBytes;
        result.archivesCreated.push(archivePath);
    }

    log.info(
        `[Archive] Done. ` +
        `${result.archivedFiles} shards archived into ${result.archivesCreated.length} archive(s). ` +
        `Total: ${result.totalRecords} records | ${humanSize(result.savedBytes)} disk space recovered.`
    );

    return result;
}

// ─── Verify and restore (W37) ───────────────────────────────────────────────

export interface ArchiveVerification {
    archivePath: string;
    ok: boolean;
    problems: string[];
    manifestPath: string | null;
}

/**
 * Checks an existing archive against its manifest: checksum, size and members.
 * An archive that fails here is reported, never repaired or deleted.
 */
export async function verifyStoredArchive(archivePath: string): Promise<ArchiveVerification> {
    const manifestPath = manifestPathFor(archivePath);
    const problems: string[] = [];
    if (!fs.existsSync(archivePath)) {
        return { archivePath, ok: false, problems: ['archive file is missing'], manifestPath: null };
    }
    if (!fs.existsSync(manifestPath)) {
        return { archivePath, ok: false, problems: ['manifest is missing, so contents cannot be verified'], manifestPath: null };
    }
    let manifest: ArchiveManifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch (err: any) {
        return { archivePath, ok: false, problems: [`manifest is unreadable: ${err.message}`], manifestPath };
    }
    let members: string[] = [];
    try {
        const listed = await runTar(path.dirname(archivePath), ['-tzf', path.basename(archivePath)]);
        members = parseTarMembers(listed.stdout);
    } catch (err: any) {
        problems.push(`archive cannot be listed: ${err.message}`);
    }
    const outcome = verifyArchive({
        manifest,
        archiveSha256: sha256File(archivePath),
        archiveSizeBytes: fs.statSync(archivePath).size,
        tarMembers: members,
    });
    return { archivePath, ok: outcome.ok && problems.length === 0, problems: [...problems, ...outcome.problems], manifestPath };
}

/**
 * Verifies every stored archive. Read-only: nothing is repaired or removed.
 */
export async function verifyAllArchives(): Promise<{ checked: number; failed: number; results: ArchiveVerification[] }> {
    const archives = collectArchives();
    const results: ArchiveVerification[] = [];
    for (const archivePath of archives) {
        const result = await verifyStoredArchive(archivePath);
        results.push(result);
        const rel = path.relative(process.cwd(), archivePath);
        if (result.ok) {
            log.info(`[Archive] ✓ ${rel}`);
        } else {
            log.error(`[Archive] ✗ ${rel} — ${result.problems.join('; ')}`);
        }
    }
    return { checked: archives.length, failed: results.filter((r) => !r.ok).length, results };
}

/** Every .tar.gz under the archives root. */
export function collectArchives(): string[] {
    const found: string[] = [];
    const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.isFile() && entry.name.endsWith('.tar.gz')) found.push(full);
        }
    };
    walk(ARCHIVES_ROOT);
    return found.sort();
}

export interface RestoreResult {
    ok: boolean;
    archivePath: string;
    targetDir: string;
    restored: string[];
    refused: string | null;
    problems: string[];
}

/**
 * Restores an archive only after proving it, and proves the restored bytes
 * against the manifest. A refused restore writes nothing.
 */
export async function restoreArchive(
    archivePath: string,
    options: { targetDir: string; dryRun?: boolean } = { targetDir: DATASET_DIR },
): Promise<RestoreResult> {
    const targetDir = options.targetDir;
    const verification = await verifyStoredArchive(archivePath);
    const manifest: ArchiveManifest = verification.manifestPath
        ? JSON.parse(fs.readFileSync(verification.manifestPath, 'utf-8'))
        : { manifestVersion: 0, files: [], createdAt: '', archivePath, archiveSizeBytes: 0, archiveSha256: '', compressionRatio: '', totalRecords: 0, totalOriginalBytes: 0 };
    const existingNames = fs.existsSync(targetDir) ? fs.readdirSync(targetDir) : [];
    const plan = planRestore({
        verification: {
            ok: verification.ok,
            problems: verification.problems,
            members: { expected: [], missing: [], extra: [] },
        },
        manifest,
        targetDir,
        existingNames,
    });
    if (!plan.ok) {
        return { ok: false, archivePath, targetDir, restored: [], refused: plan.refused ?? 'restore refused', problems: verification.problems };
    }
    if (options.dryRun) {
        return { ok: true, archivePath, targetDir, restored: [], refused: null, problems: [] };
    }

    fs.mkdirSync(targetDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(targetDir, '.restore-'));
    const restored: string[] = [];
    try {
        const archiveArg = relativeTarPath(staging, archivePath);
        const listing = await runTar(staging, ['-tvzf', archiveArg]);
        const members = listing.stdout.trim().split(/\r?\n/).filter(Boolean);
        if (members.length !== plan.files.length || members.some(line => !line.startsWith('-'))) {
            throw new Error('Restore requires one regular archive member per expected file');
        }
        await runTar(staging, ['-xzf', archiveArg]);
        if (fs.readdirSync(staging).length !== plan.files.length) throw new Error("Unexpected staged files");
        for (const [index, entry] of manifest.files.entries()) {
            const name = plan.files[index].name;
            const staged = path.join(staging, name);
            if (!fs.lstatSync(staged).isFile() || (entry.sha256 && sha256File(staged) !== entry.sha256)) {
                throw new Error(name + " failed restore verification");
            }
        }
        for (const { name } of plan.files) {
            fs.linkSync(path.join(staging, name), path.join(targetDir, name));
            restored.push(name);
        }
        return { ok: true, archivePath, targetDir, restored, refused: null, problems: [] };
    } catch (error) {
        for (const name of restored) fs.unlinkSync(path.join(targetDir, name));
        const reason = error instanceof Error ? error.message : String(error);
        return { ok: false, archivePath, targetDir, restored: [], refused: reason, problems: [reason] };
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

/**
 * Lists all archives with their manifest data — printed as a table.
 * Use for: npm run archive:status
 */
export function listArchives(): void {
    if (!fs.existsSync(ARCHIVES_ROOT)) {
        log.info('[Archive] No archives directory found.');
        return;
    }

    const manifests: string[] = [];
    const walkDir = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walkDir(full);
            else if (entry.isFile() && entry.name.endsWith('.manifest.json')) manifests.push(full);
        }
    };
    walkDir(ARCHIVES_ROOT);

    if (manifests.length === 0) {
        log.info('[Archive] No archive manifests found.');
        return;
    }

    let totalRecords = 0;
    let totalBytes = 0;

    console.log('\n┌──────────────────────────────────────────────────────────────────────────────┐');
    console.log('│  Archive Inventory                                                           │');
    console.log('├──────────────────────┬──────────────┬──────────────┬────────────────────────┤');
    console.log('│ Archive              │ Records      │ Size         │ Savings                │');
    console.log('├──────────────────────┼──────────────┼──────────────┼────────────────────────┤');

    let unverified = 0;
    for (const mp of manifests.sort()) {
        const m: ArchiveManifest = JSON.parse(fs.readFileSync(mp, 'utf-8'));
        totalRecords += m.totalRecords;
        totalBytes += m.archiveSizeBytes;
        const name = path.basename(mp).replace('.manifest.json', '').slice(0, 20);
        // W37: an archive without a checksum predates verification, and the
        // inventory says so instead of implying everything here is proven.
        if (!m.archiveSha256) unverified++;
        console.log(
            `│ ${name.padEnd(20)} │ ${String(m.totalRecords).padEnd(12)} │ ` +
            `${humanSize(m.archiveSizeBytes).padEnd(12)} │ ${m.compressionRatio.padEnd(22)} │`
        );
    }

    console.log('├──────────────────────┼──────────────┼──────────────┼────────────────────────┤');
    console.log(
        `│ ${'TOTAL'.padEnd(20)} │ ${String(totalRecords).padEnd(12)} │ ` +
        `${humanSize(totalBytes).padEnd(12)} │ ${String(manifests.length) + ' archives'.padEnd(22)} │`
    );
    console.log('└──────────────────────┴──────────────┴──────────────┴────────────────────────┘');
    if (unverified > 0) {
        console.log(
            `\n⚠  ${unverified} archive(s) have no recorded checksum. They were created before ` +
            'verification existed; run --archive-verify to check them now.\n',
        );
    } else {
        console.log('\nAll archives record a checksum; run --archive-verify to re-check them.\n');
    }
}
