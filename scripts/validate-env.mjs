#!/usr/bin/env node

// Delegates to the single configuration bootstrap (src/config/env.ts). Keeping
// two validators in sync was how `.env` and the running process disagreed.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (!existsSync('dist/config/show.js')) {
    console.error('Build first: npm run build');
    process.exit(2);
}

const result = spawnSync(process.execPath, ['dist/config/show.js', '--json'], { stdio: 'inherit' });
process.exit(result.status ?? 1);
