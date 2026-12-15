// Loads the app's real TypeScript for a test, with lib/supabase swapped for the pretend database.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { FakeDb } = require('./fakeDb');
const { oldBugs } = require('./oldBugs');

const ROOT = path.resolve(__dirname, '../..');
const compiled = new Map();

// `npm run test:prove` sets this: the named old bug is put back in memory, never in the file.
const bug = process.env.OLD_BUG ? oldBugs.find(b => b.name === process.env.OLD_BUG) : null;
if (process.env.OLD_BUG && !bug) throw new Error(`Unknown OLD_BUG ${process.env.OLD_BUG}`);

function compile(file) {
    if (!compiled.has(file)) {
        let source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
        if (bug && path.resolve(ROOT, bug.file) === file) {
            if (!source.includes(bug.now)) throw new Error(`Old bug "${bug.name}": its code in ${bug.file} has changed, update tests/support/oldBugs.js`);
            source = source.replaceAll(bug.now, () => bug.before);
        }
        compiled.set(file, ts.transpileModule(source, {
            fileName: file,
            compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
        }).outputText);
    }
    return compiled.get(file);
}

/** One isolated copy of the app: `app.load('utils/collection')`, with its own `app.db`. */
function startApp(tables) {
    const db = new FakeDb(tables);
    const modules = new Map([[path.join(ROOT, 'lib/supabase.ts'), { exports: { supabase: db } }]]);
    const find = base => [base, `${base}.ts`, path.join(base, 'index.ts')].find(f => fs.existsSync(f) && fs.statSync(f).isFile());
    const load = file => {
        if (modules.has(file)) return modules.get(file).exports;
        const mod = { exports: {} };
        modules.set(file, mod);
        const req = id => {
            const base = id.startsWith('@/') ? path.join(ROOT, id.slice(2)) : id.startsWith('.') ? path.resolve(path.dirname(file), id) : null;
            if (!base) return require(id);
            const found = find(base);
            if (!found) throw new Error(`Cannot find ${id} from ${file}`);
            return load(found);
        };
        new Function('module', 'exports', 'require', `${compile(file)}\n//# sourceURL=${file.replace(/\\/g, '/')}`)(mod, mod.exports, req);
        return mod.exports;
    };
    return { db, load: rel => load(path.join(ROOT, `${rel}.ts`)) };
}

/** Balance of an account across posted entries: debits minus credits. */
function balance(db, account) {
    const posted = new Set(db.rows('journal_entries').filter(e => e.is_posted).map(e => e.id));
    const cents = db.rows('journal_entry_lines')
        .filter(l => l.account_number === account && posted.has(l.journal_entry_id))
        .reduce((s, l) => s + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);
    return cents / 100;
}

/** Journal entries whose debits and credits differ. Must always be empty. */
const unbalanced = db => db.rows('journal_entries').filter(e => Math.abs(
    db.rows('journal_entry_lines').filter(l => l.journal_entry_id === e.id).reduce((s, l) => s + l.debit - l.credit, 0)) > 0.005);

module.exports = { startApp, balance, unbalanced, ROOT };
