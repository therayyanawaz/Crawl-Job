import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

// Run the real launcher with one synthetic spec. No application modules, secrets,
// database, or network are involved, even when this regression fails.
export default [{
    name: 'default runner protects inherited storage and ignores caller dotenv',
    run() {
        const root = mkdtempSync(join(tmpdir(), 'runner-isolation-'));
        try {
            const specs = join(root, 'tests');
            const caller = join(root, 'caller');
            mkdirSync(specs);
            mkdirSync(caller);
            mkdirSync(join(root, 'dist'));
            writeFileSync(join(root, 'dist', 'main.js'), '');
            writeFileSync(join(root, 'package.json'), '{"type":"module"}');
            writeFileSync(join(caller, 'dedup-store.json'), 'keep this');
            copyFileSync(new URL('./run.mjs', import.meta.url), join(specs, 'run.mjs'));
            // Model the harness capturing its storage path at import time.
            writeFileSync(join(specs, 'harness.mjs'), `
                import { writeFileSync } from 'node:fs';
                export class SkipError extends Error {}
                writeFileSync('observed.json', JSON.stringify({
                    storage: process.env.CRAWLEE_STORAGE_DIR,
                    dotenv: process.env.DOTENV_CONFIG_PATH,
                }));
            `);
            writeFileSync(join(specs, 'only.spec.js'), `
                import { writeFileSync } from 'node:fs';
                import { join } from 'node:path';
                export default [{name: 'write only the fixture', run() {
                    writeFileSync(join(process.env.CRAWLEE_STORAGE_DIR, 'dedup-store.json'), 'test state');
                }}];
            `);

            const run = spawnSync(process.execPath, ['tests/run.mjs'], {
                cwd: root, encoding: 'utf8', timeout: 10_000,
                env: { CRAWLEE_STORAGE_DIR: caller, DOTENV_CONFIG_PATH: join(caller, 'caller.env') },
            });
            assert.equal(run.status, 0, run.error?.message || run.stderr || run.stdout);
            const seen = JSON.parse(readFileSync(join(root, 'observed.json'), 'utf8'));
            assert.equal(readFileSync(join(caller, 'dedup-store.json'), 'utf8'), 'keep this');
            assert.notEqual(seen.storage, caller);
            assert.equal(seen.dotenv, devNull);
            assert.equal(existsSync(seen.storage), false, 'runner must remove its own scratch directory');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    },
}];
