// Runs every tests/*.test.js. `npm run build` runs this first, so a failing test stops a release.
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const files = readdirSync(__dirname).filter(f => f.endsWith('.test.js')).map(f => join(__dirname, f));
if (files.length === 0) { console.error('No tests found'); process.exit(1); }
// In Cambodia's time zone, where staff use the app: date faults hide on a server that runs in UTC.
process.exit(spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: { ...process.env, TZ: 'Asia/Phnom_Penh' } }).status ?? 1);
