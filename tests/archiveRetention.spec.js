import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const maintenance = resolve('dist/maintenance.js');
const { backupManifestPayload } = await import('../dist/utils/archiveBackupReceipt.js');
const bucket = 'fixture-bucket';
const fixtureEndpoint = 'https://storage.invalid';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const fakeCloud = [
    'import fs from "node:fs";',
    'import { createHash } from "node:crypto";',
    'import { EventEmitter } from "node:events";',
    'import http from "node:http";',
    'import https from "node:https";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const objects = new Map();',
    'http.request = https.request = (options, receive) => {',
    '  fs.appendFileSync(process.env.FIXTURE_NETWORK_TRACE, options.method + "\\n");',
    '  const mode = process.env.FIXTURE_NETWORK_MODE;',
    '  if (!mode) throw new Error("offline upload fixture rejected the request");',
    '  const request = new EventEmitter();',
    '  const isManifest = options.path.endsWith(".manifest.json");',
    '  request.write = (buffer) => {',
    '    const payload = Buffer.from(buffer);',
    '    objects.set(options.path, payload);',
    '    if (process.env.FIXTURE_OBJECTS) {',
    '      const filename = options.path.split("/").at(-1);',
    '      fs.writeFileSync(process.env.FIXTURE_OBJECTS + "/" + filename, payload);',
    '    }',
    '  };',
    '  request.end = () => queueMicrotask(() => {',
    '    const response = new EventEmitter();',
    '    response.statusCode = 200;',
    '    response.headers = {};',
    '    if (options.method === "HEAD") {',
    '      const payload = objects.get(options.path);',
    '      if (!payload) throw new Error("HEAD checked the wrong object key");',
    '      if (mode !== "missing-size" && !(isManifest && mode === "missing-manifest-size")) response.headers["content-length"] = String(payload.length);',
    '      response.headers.etag = mode === "missing-multipart-digest" ? "abc-2" : createHash("md5").update(payload).digest("hex");',
    '    }',
    '    if (isManifest && options.method === "PUT" && mode === "manifest-put-error") response.statusCode = 503;',
    '    receive(response);',
    '    response.emit("end");',
    '  });',
    '  return request;',
    '};',
    'syncBuiltinESMExports();',
].join('\n');

function createFixture(run) {
    const root = mkdtempSync(join(tmpdir(), 'archive-retention-proof-'));
    try {
        const storage = join(root, 'storage');
        const archiveDir = join(storage, 'archives', '2026', '01');
        const trace = join(root, 'network-trace');
        const objects = join(root, 'objects');
        mkdirSync(objects);
        const mock = join(root, 'network-mock.mjs');
        mkdirSync(archiveDir, { recursive: true });
        writeFileSync(mock, fakeCloud);
        const archive = (name, options = {}) => {
            const file = join(archiveDir, name + '.tar.gz');
            const manifestPath = join(archiveDir, name + '.manifest.json');
            const fixtureData = '{"title":"fixture data"}\n';
            if (options.bytes !== undefined) writeFileSync(file, options.bytes);
            else {
                const shard = join(root, '000001.json');
                writeFileSync(shard, fixtureData);
                const tar = spawnSync('tar', ['-czf', file, '000001.json'], { cwd: root, encoding: 'utf8' });
                assert.equal(tar.status, 0, tar.stderr);
            }
            const sealed = options.sealedBytes ?? readFileSync(file);
            const old = new Date(Date.now() - 180 * 86_400_000);
            utimesSync(file, old, old);
            const record = {
                manifestVersion: 2,
                archiveSizeBytes: Buffer.byteLength(sealed),
                archiveSha256: sha(sealed),
                totalRecords: 42,
                files: [{ originalPath: 'datasets/default/000001.json', sizeBytes: Buffer.byteLength(fixtureData), sha256: sha(fixtureData) }],
            };
            if (options.stamp) {
                const archiveKey = 'archives/2026/01/' + name + '.tar.gz';
                const body = backupManifestPayload({ fields: record }, archiveKey);
                Object.assign(record, {
                uploadReceiptVersion: 3,
                uploadedManifestBytes: body.length,
                uploadedManifestSha256: sha(body),
                uploadedManifestDestinationSha256: sha(fixtureEndpoint + '/' + bucket + '/' + archiveKey.replace(/\.tar\.gz$/, '.manifest.json')),

                uploadedAt: '2020-01-05T10:01:00Z',
                s3Key: 's3://' + bucket + '/archives/2026/01/' + name + '.tar.gz',
                uploadedBytes: Buffer.byteLength(sealed),
                uploadedSha256: sha(sealed),
                uploadedDestinationSha256: sha(fixtureEndpoint + '/' + bucket + '/archives/2026/01/' + name + '.tar.gz'),
                });
            }
            Object.assign(record, options.fields);
            if (options.manifest !== false) writeFileSync(manifestPath, JSON.stringify(record));
            return { file, manifestPath };
        };
        const cli = (args, config = {}) => {
            const result = spawnSync(process.execPath, ['--import', pathToFileURL(mock).href, maintenance, ...args], {
                cwd: root,
                encoding: 'utf8',
                timeout: 15_000,
                env: {
                    PATH: process.env.PATH,
                    HOME: root,
                    NODE_NO_WARNINGS: '1',
                    DOTENV_CONFIG_PATH: devNull,
                    CRAWLEE_STORAGE_DIR: storage,
                    CRAWL_JOB_TRACKER_DIR: root,
                    CLOUD_UPLOAD_ENABLED: 'true',
                    S3_BUCKET: bucket,
                    S3_ACCESS_KEY: 'synthetic-key-not-a-credential',
                    S3_SECRET_KEY: 'synthetic-secret-not-a-credential',
                    S3_ENDPOINT: fixtureEndpoint,
                    FIXTURE_NETWORK_TRACE: trace,
                    FIXTURE_OBJECTS: objects,
                    ...config,
                },
            });
            if (result.error) throw result.error;
            return { status: result.status, output: result.stdout + result.stderr };
        };
        const calls = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [];
        run({ archive, cli, calls, root, storage, objects });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

export default [
    {
        name: 'cloud retention locally proves all three byte identities, never deleting doubtful archives',
        run: () => createFixture(({ archive, cli, calls }) => {
            const valid = archive('verified', { stamp: true });
            const legacy = archive('legacy', { fields: { manifestVersion: 1, uploadedAt: '2020-01-05' } });
            const absent = archive('no-receipt');
            const oldComplete = archive('complete-legacy-receipt', { stamp: true, fields: { uploadReceiptVersion: undefined } });
            const oldVersion = archive('v1-receipt', { stamp: true, fields: { uploadReceiptVersion: 1 } });
            const stale = archive('same-size-modified', { stamp: true, bytes: 'archive-v2', sealedBytes: 'archive-v1' });
            const wrongSize = archive('different-size-receipt', { stamp: true, fields: { uploadedBytes: 15 } });
            const missingHash = archive('missing-receipt-digest', { stamp: true, fields: { uploadedSha256: undefined } });
            const invalidTime = archive('invalid-timestamp', { stamp: true, fields: { uploadedAt: { corrupt: true } } });
            const wrongKey = archive('unexpected-key', { stamp: true, fields: { s3Key: 's3://fixture-bucket/archives/other.tar.gz' } });
            const wrongBucket = archive('unexpected-bucket', {
                stamp: true,
                fields: { s3Key: 's3://wrong-bucket/archives/2026/01/unexpected-bucket.tar.gz' },
            });
            const preview = cli(['cleanup', '--dry-run']);
            assert.equal(preview.status, 0, preview.output);
            assert.match(preview.output, /Would delete 1 archive/);
            assert.equal(existsSync(valid.file), true);
            const apply = cli(['cleanup']);
            assert.equal(apply.status, 0, apply.output);
            assert.equal(existsSync(valid.file), false);
            assert.equal(existsSync(valid.manifestPath), false);
            for (const target of [legacy, absent, oldComplete, oldVersion, stale, wrongSize, missingHash, invalidTime, wrongKey, wrongBucket]) {
                assert.ok(existsSync(target.file), 'unverified archive was removed: ' + target.file);
                assert.ok(existsSync(target.manifestPath), 'unverified manifest was removed: ' + target.manifestPath);
            }
            assert.match(apply.output, /checksum/);
            assert.match(apply.output, /manifest/);
            assert.match(apply.output, /predates strict upload verification/);
            assert.deepEqual(calls(), []);
        }),
    },
    {
        name: 'cloud disabled retains its existing local-only cleanup policy',
        run: () => createFixture(({ archive, cli, calls }) => {
            const invalid = archive('local-only-legacy', { fields: { manifestVersion: 1 } });
            const run = cli(['cleanup'], { CLOUD_UPLOAD_ENABLED: 'false' });
            assert.equal(run.status, 0, run.output);
            assert.equal(existsSync(invalid.file), false);
            assert.deepEqual(calls(), []);
        }),
    },
    {
        name: 'standalone upload previews call neither the uploader nor deletion',
        run: () => createFixture(({ archive, cli, calls }) => {
            const pending = archive('pending');
            const oldVerified = archive('old-verified', { stamp: true });
            const before = readFileSync(pending.manifestPath);
            for (const flag of ['--dry-run', '--preview']) {
                const run = cli(['upload', flag]);
                assert.equal(run.status, 0, run.output);
                assert.match(run.output, /dry-run.*Skipping upload/i);
            }
            assert.deepEqual(calls(), []);
            assert.equal(existsSync(oldVerified.file), true);
            assert.equal(existsSync(pending.file), true);
            assert.deepEqual(readFileSync(pending.manifestPath), before);
        }),
    },
    {
        name: 'an attempted upload error is nonzero and full maintenance skips cleanup',
        run: () => createFixture(({ archive, cli, calls }) => {
            const oldVerified = archive('eligible-for-cleanup', { stamp: true });
            const pending = archive('pending');
            const before = readFileSync(pending.manifestPath);
            const upload = cli(['upload']);
            assert.equal(upload.status, 1, upload.output);
            assert.deepEqual(calls(), ['PUT']);
            const run = cli(['maintenance']);
            assert.equal(run.status, 1, run.output);
            assert.match(run.output, /Skipping cleanup.*upload/);
            assert.equal(existsSync(oldVerified.file), true);
            assert.equal(existsSync(oldVerified.manifestPath), true);
            assert.equal(existsSync(pending.file), true);
            assert.deepEqual(readFileSync(pending.manifestPath), before);
            assert.deepEqual(calls(), ['PUT', 'PUT']);
        }),
    },
    ...[
        ['missing manifest', { manifest: false }],
        ['same-size changed local file', { bytes: 'archive-v2', sealedBytes: 'archive-v1' }],
        ['old ambiguous receipt', { fields: { uploadedAt: '2020-01-05T10:01:00Z' } }],
        ['old complete but unproven receipt', { stamp: true, fields: { uploadReceiptVersion: undefined } }],
    ].map(([kind, options]) => ({
        name: 'refuses PUT and retains archive when local proof is unsafe: ' + kind,
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('unsafe', options);
            const before = existsSync(target.manifestPath) ? readFileSync(target.manifestPath) : undefined;
            const result = cli(['upload']);
            assert.equal(result.status, 1, result.output);
            assert.equal(existsSync(target.file), true);
            if (before) assert.deepEqual(readFileSync(target.manifestPath), before);
            else assert.equal(existsSync(target.manifestPath), false);
            assert.deepEqual(calls(), []);
        }),
    })),
    {
        name: 'a verified fake upload stamps a reusable receipt and a second run makes no request',
        run: () => createFixture(({ archive, cli, calls, objects }) => {
            const target = archive('fresh-receipt');
            const before = JSON.parse(readFileSync(target.manifestPath, 'utf8'));
            const first = cli(['upload'], { FIXTURE_NETWORK_MODE: 'success' });
            assert.equal(first.status, 0, first.output);
            const {
                uploadReceiptVersion, uploadedAt, s3Key, uploadedSha256, uploadedBytes, uploadedDestinationSha256,
                uploadedManifestBytes, uploadedManifestSha256, uploadedManifestDestinationSha256, ...manifest
            } =
                JSON.parse(readFileSync(target.manifestPath, 'utf8'));
            assert.equal(uploadReceiptVersion, 3);
            assert.equal(uploadedDestinationSha256, sha(fixtureEndpoint + '/' + bucket + '/archives/2026/01/fresh-receipt.tar.gz'));
            assert.ok(Number.isFinite(Date.parse(uploadedAt)));
            assert.equal(s3Key, 's3://fixture-bucket/archives/2026/01/fresh-receipt.tar.gz');
            assert.equal(uploadedSha256, before.archiveSha256);
            assert.equal(uploadedBytes, before.archiveSizeBytes);
            const cloudManifest = readFileSync(join(objects, 'fresh-receipt.manifest.json'));
            assert.equal(uploadedManifestBytes, cloudManifest.length);
            assert.equal(uploadedManifestSha256, sha(cloudManifest));
            assert.equal(uploadedManifestDestinationSha256, sha(fixtureEndpoint + '/' + bucket + '/archives/2026/01/fresh-receipt.manifest.json'));
            assert.deepEqual(manifest, before);
            assert.ok(!readdirSync(dirname(target.manifestPath)).some((entry) => entry.endsWith('.tmp')));
            assert.deepEqual(calls(), ['PUT', 'HEAD', 'PUT', 'HEAD']);
            const second = cli(['upload'], { FIXTURE_NETWORK_MODE: 'success' });
            assert.equal(second.status, 0, second.output);
            assert.deepEqual(calls(), ['PUT', 'HEAD', 'PUT', 'HEAD']);
            const preview = cli(['cleanup', '--dry-run']);
            assert.match(preview.output, /Would delete 1 archive/);
            assert.equal(existsSync(target.file), true);
        }),
    },
    ...['missing-size', 'missing-multipart-digest'].map((mode) => ({
        name: 'incomplete HEAD is not stamped as a verified receipt: ' + mode,
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('incomplete-head');
            const before = readFileSync(target.manifestPath);
            const upload = cli(['upload'], { FIXTURE_NETWORK_MODE: mode });
            assert.equal(upload.status, 1, upload.output);
            assert.match(upload.output, /HEAD did not confirm/);
            assert.deepEqual(readFileSync(target.manifestPath), before);
            assert.deepEqual(calls(), ['PUT', 'HEAD']);
            assert.equal(existsSync(target.file), true);
        }),
    })),
    ...[
        ['unset bucket', { S3_BUCKET: '' }],
        ['same bucket on another host', { S3_ENDPOINT: 'https://other.invalid' }],
        ['same bucket under another endpoint path', { S3_ENDPOINT: 'https://storage.invalid/gateway' }],
        ['same bucket on another port', { S3_ENDPOINT: 'https://storage.invalid:8443' }],
    ].map(([reason, config]) => ({
        name: 'retains the archive if backup destination is uncertain: ' + reason,
        run: () => createFixture(({ archive, cli, calls }) => {
            const current = archive('current-destination', { stamp: true });
            const v1 = archive('legacy-destination', { stamp: true, fields: { uploadReceiptVersion: 1 } });
            const preview = cli(['cleanup', '--dry-run'], config);
            assert.match(preview.output, /Would delete 0 archive/);
            const result = cli(['cleanup'], config);
            assert.equal(result.status, 0, result.output);
            assert.match(result.output, /destination|S3_BUCKET/);
            for (const target of [current, v1]) {
                assert.equal(existsSync(target.file), true);
                assert.equal(existsSync(target.manifestPath), true);
            }
            assert.deepEqual(calls(), []);
        }),
    })),
    ...[
        ['canonical custom path', 'https://STORAGE.invalid:443/gateway/', 'https://storage.invalid/gateway', 'ap-south-1',
            'https://storage.invalid/gateway/fixture-bucket/archives/2026/01/destination-proof.tar.gz'],
        ['AWS regional host', '', '', 'ap-south-1', 'https://fixture-bucket.s3.ap-south-1.amazonaws.com/archives/2026/01/destination-proof.tar.gz'],
    ].map(([mode, firstEndpoint, equivalentEndpoint, region, expectedUrl]) => ({
        name: 'new receipt binds the canonical configured destination: ' + mode,
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('destination-proof');
            const upload = cli(['upload'], { S3_ENDPOINT: firstEndpoint, S3_REGION: region, FIXTURE_NETWORK_MODE: 'success' });
            assert.equal(upload.status, 0, upload.output);
            const stored = JSON.parse(readFileSync(target.manifestPath, 'utf8'));
            assert.equal(stored.uploadReceiptVersion, 3);
            assert.equal(stored.uploadedDestinationSha256, sha(expectedUrl));
            assert.doesNotMatch(JSON.stringify(stored), /https?:|gateway|synthetic-secret/);
            const same = cli(['cleanup', '--dry-run'], { S3_ENDPOINT: equivalentEndpoint, S3_REGION: region });
            assert.match(same.output, /Would delete 1 archive/);
            if (!firstEndpoint) {
                const otherRegion = cli(['cleanup', '--dry-run'], { S3_ENDPOINT: '', S3_REGION: 'us-east-1' });
                assert.match(otherRegion.output, /Would delete 0 archive/);
            }
            assert.equal(existsSync(target.file), true);
            assert.deepEqual(calls(), ['PUT', 'HEAD', 'PUT', 'HEAD']);
        }),
    })),
    ...[
        'https://fake-user:fake-token@storage.invalid/gateway',
        'https://storage.invalid/gateway?token=fake-token',
        'https://storage.invalid/gateway#fake-token',
    ].map((endpoint, index) => ({
        name: 'rejects unsafe destination without disclosing its config or calling cloud: ' + index,
        run: () => createFixture(({ archive, cli, calls }) => {
            const pending = archive('no-receipt');
            const before = readFileSync(pending.manifestPath);
            const upload = cli(['upload'], { S3_ENDPOINT: endpoint });
            assert.equal(upload.status, 1, upload.output);
            assert.match(upload.output, /endpoint without credentials, query or fragment/);
            assert.doesNotMatch(upload.output, /fake-token|fake-user/);
            const verified = archive('local-copy', { stamp: true });
            const cleanup = cli(['cleanup'], { S3_ENDPOINT: endpoint });
            assert.equal(cleanup.status, 0, cleanup.output);
            assert.doesNotMatch(cleanup.output, /fake-token|fake-user/);
            assert.equal(existsSync(verified.file), true);
            assert.deepEqual(readFileSync(pending.manifestPath), before);
            assert.deepEqual(calls(), []);
        }),
    })),
    {
        name: 'archive-only receipt remains local without blocking a fresh pair',
        run: () => createFixture(({ archive, cli, calls }) => {
            const old = archive('archive-only', { stamp: true, fields: { uploadReceiptVersion: 2 } });
            const fresh = archive('fresh');
            const upload = cli(['upload'], { FIXTURE_NETWORK_MODE: 'success' });
            assert.equal(upload.status, 0, upload.output);
            assert.deepEqual(calls(), ['PUT', 'HEAD', 'PUT', 'HEAD']);
            assert.equal(JSON.parse(readFileSync(old.manifestPath, 'utf8')).uploadReceiptVersion, 2);
            assert.equal(JSON.parse(readFileSync(fresh.manifestPath, 'utf8')).uploadReceiptVersion, 3);
            assert.equal(cli(['cleanup']).status, 0);
            assert.equal(existsSync(old.file), true);
            assert.equal(existsSync(old.manifestPath), true);
            assert.equal(existsSync(fresh.file), false);
        }),
    },
    {
        name: 'a sealed tar with a stale shard checksum cannot be sent to cloud',
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('restore-divergence');
            const manifest = JSON.parse(readFileSync(target.manifestPath, 'utf8'));
            manifest.files[0].sha256 = sha('stale shard description');
            writeFileSync(target.manifestPath, JSON.stringify(manifest));
            const result = cli(['upload'], { FIXTURE_NETWORK_MODE: 'success' });
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, /local backup pair did not restore/);
            assert.equal(existsSync(target.file), true);
            assert.deepEqual(calls(), []);
        }),
    },
    {
        name: 'a changed restore manifest cannot authorize retention',
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('changed-manifest', { stamp: true });
            const manifest = JSON.parse(readFileSync(target.manifestPath, 'utf8'));
            manifest.files[0].sha256 = sha('unexpected replacement');
            writeFileSync(target.manifestPath, JSON.stringify(manifest));
            const cleanup = cli(['cleanup']);
            assert.equal(cleanup.status, 0, cleanup.output);
            assert.match(cleanup.output, /does not prove the matching restore manifest/);
            assert.equal(existsSync(target.file), true);
            assert.equal(existsSync(target.manifestPath), true);
            assert.deepEqual(calls(), []);
        }),
    },
    ...[['manifest-put-error', ['PUT', 'HEAD', 'PUT']], ['missing-manifest-size', ['PUT', 'HEAD', 'PUT', 'HEAD']]].map(([mode, expected]) => ({
        name: 'incomplete remote pair is held locally: ' + mode,
        run: () => createFixture(({ archive, cli, calls }) => {
            const target = archive('incomplete-pair');
            const before = readFileSync(target.manifestPath);
            const result = cli(['maintenance'], { FIXTURE_NETWORK_MODE: mode });
            assert.equal(result.status, 1, result.output);
            assert.match(result.output, /Skipping cleanup.*upload/);
            assert.deepEqual(calls(), expected);
            assert.equal(existsSync(target.file), true);
            assert.deepEqual(readFileSync(target.manifestPath), before);
        }),
    })),
    {
        name: 'restores the data after local archive and manifest removal using the actual backed-up pair',
        run: () => createFixture(({ cli, storage, root, objects, calls }) => {
            const dataDir = join(storage, 'datasets', 'default');
            mkdirSync(dataDir, { recursive: true });
            const shards = new Map([['000000001.json','{"title":"fixture one"}\n'], ['000000002.json','{"title":"fixture two"}\n']]);
            for (const [file, content] of shards) {
                const shard = join(dataDir, file);
                writeFileSync(shard, content);
                const old = new Date(Date.now() - 180 * 86_400_000);
                utimesSync(shard, old, old);
            }
            const made = cli(['archive']);
            assert.equal(made.status, 0, made.output);
            assert.deepEqual(readdirSync(dataDir), []);
            assert.equal(cli(['upload'], { FIXTURE_NETWORK_MODE: 'success' }).status, 0);
            assert.deepEqual(calls(), ['PUT', 'HEAD', 'PUT', 'HEAD']);
            const archiveName = readdirSync(objects).find(file => file.endsWith('.tar.gz'));
            assert.ok(archiveName);
            const manifestName = archiveName.replace(/\.tar\.gz$/, '.manifest.json');
            assert.deepEqual(readdirSync(objects).sort(), [archiveName, manifestName].sort());
            const cloudManifest = JSON.parse(readFileSync(join(objects, manifestName), 'utf8'));
            assert.equal(cloudManifest.archivePath, basename(archiveName));
            assert.equal(Object.hasOwn(cloudManifest, 'uploadedAt'), false);
            const within = readdirSync(join(storage, 'archives')).flatMap(year =>
                readdirSync(join(storage, 'archives', year)).map(month => join(storage, 'archives', year, month)));
            const liveArchive = within.map(dir => join(dir, archiveName)).find(file => existsSync(file));
            assert.ok(liveArchive);
            const oldArchive = new Date(Date.now() - 180 * 86_400_000);
            utimesSync(liveArchive, oldArchive, oldArchive);
            const advanced = cli(['cleanup']);

            assert.equal(advanced.status, 0, advanced.output);
            assert.match(advanced.output, /Deleted: 1 archives/);
            const target = join(root, 'restore');
            const archived = join(objects, archiveName);
            const preview = cli(['archive:restore', archived, '--to=' + target, '--dry-run']);
            assert.equal(preview.status, 0, preview.output);
            assert.equal(existsSync(target), false);
            for (const args of [
                ['archive:restore', archived, '--to'],
                ['archive:restore', archived, '--to', target, '--to=' + target],
                ['archive:restore', archived, '--to', target, '--unknown'],
                ['archive:restore', archived, archived, '--to', target],
            ]) {
                const invalid = cli(args);
                assert.equal(invalid.status, 2, invalid.output);
                assert.equal(existsSync(target), false);
            }
            const restored = cli(['archive:restore', join(objects, archiveName), '--to', target]);
            assert.equal(restored.status, 0, restored.output);
            for (const [name, content] of shards) assert.equal(readFileSync(join(target, name), 'utf8'), content);
        }),
    },
    {
        name: 'a symlink cannot supply a cloud receipt',
        run: () => {
            if (process.platform === 'win32') return;
            createFixture(({ archive, cli, calls }) => {
                const target = archive('link', { stamp: true });
                const outside = join(dirname(target.manifestPath), 'other.json');
                writeFileSync(outside, readFileSync(target.manifestPath));
                rmSync(target.manifestPath);
                symlinkSync(outside, target.manifestPath);
                const result = cli(['cleanup']);
                assert.equal(result.status, 0, result.output);
                assert.equal(existsSync(target.file), true);
                assert.equal(existsSync(outside), true);
                assert.deepEqual(calls(), []);
            });
        },
    },
];
