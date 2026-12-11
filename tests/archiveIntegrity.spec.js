/** W37 — archives are immutable, verified and restorable. */

const tests = [];
const manifestFor = (names) => ({
    manifestVersion: 2,
    archiveSha256: 'abc',
    archiveSizeBytes: 100,
    totalRecords: 4,
    files: names.map((n) => ({ originalPath: `storage/datasets/default/${n}`, sizeBytes: 10, sha256: 'x' })),
});

tests.push({
    name: 'an archive that is missing a member is not trustworthy',
    run: async () => {
        const ai = await import('../dist/utils/archiveIntegrity.js');
        const outcome = ai.verifyArchive({
            manifest: manifestFor(['1.json', '2.json']),
            archiveSha256: 'abc',
            archiveSizeBytes: 100,
            tarMembers: ['1.json'],
        });
        if (outcome.ok) throw new Error('a tar missing a shard was accepted');
        if (!outcome.members.missing.includes('2.json')) throw new Error(JSON.stringify(outcome));
        if (!outcome.problems.some((p) => p.includes('missing'))) throw new Error('problem not stated');
    },
});

tests.push({
    name: 'a changed archive or an unchecksummed manifest is rejected',
    run: async () => {
        const ai = await import('../dist/utils/archiveIntegrity.js');
        const members = ['1.json', '2.json'];
        const changed = ai.verifyArchive({
            manifest: manifestFor(members), archiveSha256: 'different', archiveSizeBytes: 100, tarMembers: members,
        });
        if (changed.ok || !changed.problems.some((p) => /checksum/.test(p))) throw new Error('checksum mismatch accepted');
        const legacy = ai.verifyArchive({
            manifest: { ...manifestFor(members), manifestVersion: 1, archiveSha256: '' },
            archiveSha256: 'abc', archiveSizeBytes: 100, tarMembers: members,
        });
        if (legacy.ok) throw new Error('an unchecksummed legacy archive was called verified');
        if (legacy.problems.length < 2) throw new Error('legacy problems understated: ' + legacy.problems.join(','));
        const good = ai.verifyArchive({
            manifest: manifestFor(members), archiveSha256: 'abc', archiveSizeBytes: 100, tarMembers: ['./1.json', '2.json'],
        });
        if (!good.ok) throw new Error('a good archive failed: ' + good.problems.join(','));
    },
});

tests.push({
    name: 'a restore plan refuses on any doubt and names the reason',
    run: async () => {
        const ai = await import('../dist/utils/archiveIntegrity.js');
        const ok = { ok: true, problems: [], members: { expected: [], missing: [], extra: [] } };
        const plan = ai.planRestore({
            verification: ok, manifest: manifestFor(['1.json']), targetDir: '/tmp/x', existingNames: ['1.json'],
        });
        if (plan.ok || !/already contains/.test(plan.refused)) throw new Error('an existing target was not refused');
        if (!plan.files[0].existsAlready) throw new Error('existing target not reported');
        if (plan.files[0].targetPath !== '/tmp/x/1.json') throw new Error('target path=' + plan.files[0].targetPath);
        const bad = ai.planRestore({
            verification: { ok: false, problems: ['archive is missing 1 member'], members: { expected: [], missing: [], extra: [] } },
            manifest: manifestFor(['1.json']), targetDir: '/tmp/x', existingNames: [],
        });
        if (bad.ok || !/missing/.test(bad.refused)) throw new Error('verification failure did not refuse the restore');
        const traversal = ai.planRestore({
            verification: ok, manifest: { files: [{ originalPath: '../evil.json' }] }, targetDir: '/tmp/x', existingNames: [],
        });
        if (traversal.ok) throw new Error('a member escaping the target dir was accepted');
    },
});

tests.push({
    name: 'sealed archives are read-only',
    run: async () => {
        const ai = await import('../dist/utils/archiveIntegrity.js');
        if (!ai.isSealed(ai.SEALED_MODE)) throw new Error('the sealed mode is still writable');
        if (ai.isSealed(0o644) || ai.isSealed(0o755)) throw new Error('a writable mode was called sealed');
    },
});

tests.push({
    name: 'tar listing parsing handles prefixes, directories and blank lines',
    run: async () => {
        const ai = await import('../dist/utils/archiveIntegrity.js');
        const members = ai.parseTarMembers('./a.json\r\nb.json\n\nfolder/\n');
        if (members.join(',') !== 'a.json,b.json') throw new Error('parsed=' + members.join(','));
    },
});

tests.push({
    name: 'the archiver verifies before deleting and never overwrites a sealed archive',
    run: async () => {
        const { readFileSync } = await import('node:fs');
        const source = readFileSync('src/utils/archive.ts', 'utf8');
        const verifyAt = source.indexOf('verifyArchive({');
        const deleteAt = source.indexOf('fs.unlinkSync(fp)');
        if (verifyAt < 0) throw new Error('the archiver does not verify what it writes');
        if (!(verifyAt < deleteAt)) throw new Error('originals are deleted before the archive is verified');
        if (!/Refusing to overwrite existing archive/.test(source)) throw new Error('an existing archive can be overwritten');
        if (!/chmodSync\(file, SEALED_MODE\)/.test(source)) throw new Error('archives are not sealed');
        if (!/manifestVersion: MANIFEST_VERSION/.test(source)) throw new Error('manifest is not versioned');
        if (!/sha256File\(fp\)/.test(source)) throw new Error('per-shard checksums are not recorded');
    },
});

tests.push({
    name: 'a real archive round-trips: create, verify, restore, compare bytes',
    run: async () => {
        const fs = await import('node:fs');
        const os = await import('node:os');
        const path = await import('node:path');
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crawljob-arch-'));
        const originalEnv = process.env.CRAWLEE_STORAGE_DIR;
        try {
            process.env.CRAWLEE_STORAGE_DIR = path.join(root, 'storage');
            const datasetDir = path.join(root, 'storage', 'datasets', 'default');
            fs.mkdirSync(datasetDir, { recursive: true });
            const body = '{"url":"https://x/1"}\n{"url":"https://x/2"}\n';
            fs.writeFileSync(path.join(datasetDir, '000000001.json'), body);
            fs.writeFileSync(path.join(datasetDir, '000000002.json'), body);
            const old = Date.now() / 1000 - 30 * 86400;
            for (const f of fs.readdirSync(datasetDir)) fs.utimesSync(path.join(datasetDir, f), old, old);

            const archive = await import('../dist/utils/archive.js');
            const result = await archive.archiveOldDatasets(7, false);
            if (result.errors !== 0) throw new Error('archive reported ' + result.errors + ' error(s)');
            if (result.archivedFiles !== 2) throw new Error('archived ' + result.archivedFiles);
            if (fs.readdirSync(datasetDir).length !== 0) throw new Error('originals were not removed after a verified archive');

            const archivePath = result.archivesCreated[0];
            const manifestPath = `${archivePath.replace(/\.tar\.gz$/, '')}.manifest.json`;
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            if (manifest.manifestVersion !== 2 || !manifest.archiveSha256) throw new Error('manifest is not checksummed');
            if (!manifest.files.every((f) => f.sha256)) throw new Error('per-shard checksums missing');

            const verification = await archive.verifyStoredArchive(archivePath);
            if (!verification.ok) throw new Error('verification failed: ' + verification.problems.join('; '));

            const target = path.join(root, 'restored');
            const dry = await archive.restoreArchive(archivePath, { targetDir: target, dryRun: true });
            if (!dry.ok || fs.existsSync(target)) throw new Error('a dry run wrote files');

            const restored = await archive.restoreArchive(archivePath, { targetDir: target });
            if (!restored.ok) throw new Error('restore failed: ' + restored.problems.join('; '));
            for (const name of ['000000001.json', '000000002.json']) {
                if (fs.readFileSync(path.join(target, name), 'utf8') !== body) throw new Error(name + ' did not round-trip');
            }

            // Tampering must be caught, and must refuse the restore.
            fs.chmodSync(archivePath, 0o644);
            fs.appendFileSync(archivePath, 'garbage');
            const tampered = await archive.verifyStoredArchive(archivePath);
            if (tampered.ok) throw new Error('a tampered archive passed verification');
            const refused = await archive.restoreArchive(archivePath, { targetDir: path.join(root, 'refused') });
            if (refused.ok) throw new Error('a tampered archive was restored');
            if (fs.existsSync(path.join(root, 'refused'))) throw new Error('a refused restore still wrote files');
        } finally {
            if (originalEnv === undefined) delete process.env.CRAWLEE_STORAGE_DIR;
            else process.env.CRAWLEE_STORAGE_DIR = originalEnv;
            fs.rmSync(root, { recursive: true, force: true });
        }
    },
});

export default tests;
