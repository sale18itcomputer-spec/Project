// Runs every tests/*.test.js. `npm run build` runs this first, so a failing test stops a release.
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const files = readdirSync(__dirname).filter(f => f.endsWith('.test.js')).map(f => join(__dirname, f));
if (files.length === 0) { console.error('No tests found'); process.exit(1); }
process.exit(spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status ?? 1);
