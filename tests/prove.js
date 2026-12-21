// Puts each old bug back (in memory, never in a file) and checks that at least one test fails.
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const os = require('node:os');
const { oldBugs } = require('./support/oldBugs');

const run = name => new Promise(done => {
    const child = spawn(process.execPath, [join(__dirname, 'run.js')], { env: { ...process.env, OLD_BUG: name } });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('close', status => done({ status, output }));
});

(async () => {
    let missed = 0;
    const queue = [...oldBugs];
    const work = async () => {
        for (let bug; (bug = queue.shift());) {
            const { status, output } = await run(bug.name);
            const failed = [...new Set([...output.matchAll(/^(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm)].map(m => m[1]))].filter(t => !/failing tests/.test(t));
            const stale = /its code in .+ has changed/.test(output);
            const caught = status !== 0 && !stale && failed.length > 0;
            if (!caught) missed++;
            console.log(`${caught ? 'caught' : stale ? 'STALE ' : 'MISSED'}  ${bug.name}${caught ? `  ->  ${failed[0]}` : ''}`);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(4, os.cpus().length >> 2)) }, work));
    console.log(`\n${oldBugs.length - missed} of ${oldBugs.length} old bugs are caught.`);
    process.exit(missed ? 1 : 0);
})();
