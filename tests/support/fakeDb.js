// A pretend Supabase that lives in memory. It answers the query shapes the app uses and enforces
// the database rules that mattered in past incidents. It never connects to anything.
const { randomUUID } = require('node:crypto');

const UNIQUE = {
    journal_entries: 'entry_number', serial_numbers: 'serial_number', invoices: 'Inv No', b2b_invoices: 'Inv No',
    receipts: 'RV No', b2b_receipts: 'RV No',
};
const INTEGER = { inventory: ['warranty_months'], purchase_order_items: ['warranty_months'], serial_numbers: ['warranty_period_months'] };
const DEFAULTS = { serial_numbers: { stock_status: 'In Stock', status: 'Active', so_no: '' } };
const MAX_URL = 24_000; // the API gateway answers "Bad Request" above this
const MAX_ROWS = 1000;  // the API never returns more than this per request

const bare = c => String(c).replace(/^"|"$/g, '');
const same = (a, b) => (a ?? null) === b || (a != null && b != null && String(a) === String(b));
const like = pattern => new RegExp('^' + String(pattern).split('%').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'is');

class FakeDb {
    constructor(tables = {}) {
        this.tables = {};
        this.calls = [];
        this.failures = [];
        this.clock = 0;
        for (const [name, rows] of Object.entries(tables)) for (const row of rows) this.add(name, row);
    }
    rows(table) { return (this.tables[table] ??= []); }
    add(table, row) {
        const full = { ...DEFAULTS[table], id: randomUUID(), created_at: new Date(Date.UTC(2026, 0, 1) + this.clock++ * 1000).toISOString(), ...structuredClone(row) };
        this.rows(table).push(full);
        return full;
    }
    /** Make the next matching write fail, like a dropped connection would. */
    failNext(table, op, message = 'simulated failure') { this.failures.push({ table, op, message }); }

    problem(table, rows) {
        for (const row of rows) {
            for (const col of INTEGER[table] ?? []) if (row[col] === '') return `invalid input syntax for type integer: "" (${table}.${col})`;
            const key = UNIQUE[table];
            if (key && row[key] != null && this.rows(table).some(r => r[key] === row[key])) return `duplicate key value violates unique constraint on ${table}.${key}`;
        }
        return null;
    }
    insert(table, input, skipExisting = false) {
        const list = [].concat(input), key = UNIQUE[table];
        const wanted = skipExisting ? list.filter(row => !this.rows(table).some(r => r[key] === row[key])) : list;
        const problem = this.problem(table, wanted);
        return problem ? { error: { message: problem } } : { data: wanted.map(row => this.add(table, row)) };
    }

    from(table) { return new Query(this, table); }
    rpc(name, args) {
        this.calls.push({ table: 'rpc', op: name, args });
        const run = () => {
            if (name === 'next_document_seq') {
                let row = this.rows('document_sequences').find(r => r.prefix === args.p_key);
                if (!row) row = this.add('document_sequences', { prefix: args.p_key, last_seq: 0 });
                return { data: ++row.last_seq, error: null };
            }
            if (name === 'create_journal_entry_atomic') {
                const sum = side => args.p_lines.reduce((s, l) => s + l[side], 0);
                if (Math.abs(sum('debit') - sum('credit')) > 0.005) return { data: null, error: { code: 'P0001', message: 'unbalanced journal entry' } };
                const made = this.insert('journal_entries', args.p_header);
                if (made.error) return { data: null, error: { code: '23505', ...made.error } };
                this.insert('journal_entry_lines', args.p_lines.map(l => ({ ...l, journal_entry_id: made.data[0].id })));
                return { data: structuredClone(made.data[0]), error: null };
            }
            throw new Error(`fakeDb: rpc ${name} is not supported`);
        };
        const result = Promise.resolve().then(run);
        result.maybeSingle = () => result;
        result.single = () => result;
        return result;
    }
}

class Query {
    constructor(db, table) { Object.assign(this, { db, table, op: 'select', tests: [], sorts: [], url: 0 }); }
    test(col, fn) { this.tests.push(row => fn(row[bare(col)])); return this; }
    select() { this.returning = true; return this; }
    insert(body) { this.op = 'insert'; this.body = body; return this; }
    upsert(body, opts) { this.op = 'insert'; this.body = body; this.skip = !!opts?.ignoreDuplicates; return this; }
    update(body) { this.op = 'update'; this.body = body; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) { return this.test(c, x => same(x, v)); }
    neq(c, v) { return this.test(c, x => x != null && !same(x, v)); }
    gt(c, v) { return this.test(c, x => x > v); }
    gte(c, v) { return this.test(c, x => x >= v); }
    lte(c, v) { return this.test(c, x => x <= v); }
    is(c, v) { return this.test(c, x => (x ?? null) === v); }
    not(c, op, v) { if (op !== 'is') throw new Error(`fakeDb: not.${op} is not supported`); return this.test(c, x => (x ?? null) !== v); }
    like(c, p) { return this.test(c, x => like(p).test(x ?? '')); }
    ilike(c, p) { return this.test(c, x => like(p).test(x ?? '')); }
    in(c, list) { this.url += list.join(',').length; return this.test(c, x => list.some(v => same(x, v))); }
    or(text) {
        const parts = text.split(',').map(p => p.split('.'));
        this.tests.push(row => parts.some(([c, op, v]) => (op === 'is' ? (row[c] ?? null) === null : same(row[c], v))));
        return this;
    }
    order(c, o) { this.sorts.push([bare(c), o?.ascending === false ? -1 : 1]); return this; }
    limit(n) { this.max = n; return this; }
    range(a, b) { this.span = [a, b]; return this; }
    single() { this.one = 'must'; return this; }
    maybeSingle() { this.one = 'may'; return this; }
    then(ok, bad) { return Promise.resolve().then(() => this.run()).then(ok, bad); }

    run() {
        const { db, table, op } = this;
        db.calls.push({ table, op });
        const planned = db.failures.findIndex(f => f.table === table && f.op === op);
        if (planned >= 0) return { data: null, error: { message: db.failures.splice(planned, 1)[0].message } };
        if (this.url > MAX_URL) return { data: null, error: { message: 'Bad Request' } };

        let rows;
        if (op === 'insert') {
            const made = db.insert(table, this.body, this.skip);
            if (made.error) return { data: null, error: made.error };
            rows = made.data;
        } else {
            rows = db.rows(table).filter(row => this.tests.every(t => t(row)));
            if (op === 'update') {
                for (const col of INTEGER[table] ?? []) if (this.body[col] === '') return { data: null, error: { message: `invalid input syntax for type integer: "" (${table}.${col})` } };
                rows.forEach(row => Object.assign(row, structuredClone(this.body)));
            }
            if (op === 'delete') db.tables[table] = db.rows(table).filter(row => !rows.includes(row));
            for (const [c, dir] of [...this.sorts].reverse()) rows = [...rows].sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * dir);
            if (this.span) rows = rows.slice(this.span[0], this.span[1] + 1);
            rows = rows.slice(0, Math.min(this.max ?? MAX_ROWS, MAX_ROWS));
        }
        if (op !== 'select' && !this.returning) return { data: null, error: null };
        const data = structuredClone(rows);
        if (!this.one) return { data, error: null };
        if (data.length > 1 || (this.one === 'must' && data.length === 0)) return { data: null, error: { code: 'PGRST116', message: `expected one row, got ${data.length}` } };
        return { data: data[0] ?? null, error: null };
    }
}

module.exports = { FakeDb };
