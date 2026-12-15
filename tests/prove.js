// Puts each old bug back (in memory, never in a file) and checks that at least one test fails.
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { oldBugs } = require('./support/oldBugs');

let missed = 0;
for (const { name } of oldBugs) {
    const run = spawnSync(process.execPath, [join(__dirname, 'run.js')], { env: { ...process.env, OLD_BUG: name }, encoding: 'utf8' });
    const output = run.stdout + run.stderr;
    const failed = [...new Set([...output.matchAll(/^(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm)].map(m => m[1]))].filter(t => !/failing tests/.test(t));
    const stale = /its code in .+ has changed/.test(output);
    const caught = run.status !== 0 && !stale && failed.length > 0;
    if (!caught) missed++;
    console.log(`${caught ? 'caught' : stale ? 'STALE ' : 'MISSED'}  ${name}${caught ? `  ->  ${failed[0]}` : ''}`);
}
console.log(`\n${oldBugs.length - missed} of ${oldBugs.length} old bugs are caught.`);
process.exit(missed ? 1 : 0);
