/**
 * `npm run config` — print the effective configuration with secrets redacted.
 */

import { env, describeEnv } from './env.js';
import { isDirectExecution } from '../utils/entrypoint.js';

export function main(): void {
    const json = process.argv.includes('--json');
    const describe = describeEnv(env);
    if (json) {
        console.log(JSON.stringify(describe, null, 2));
        return;
    }
    const width = Math.max(...Object.keys(describe).map((k) => k.length));
    console.log('Effective configuration (secrets redacted):');
    for (const [key, value] of Object.entries(describe)) {
        console.log(`  ${key.padEnd(width)}  ${String(value)}`);
    }
}

if (isDirectExecution(import.meta.url)) {
    main();
}
