// A pretend Supabase that lives in memory. It answers the query shapes the app uses and enforces
// the database rules that mattered in past incidents. It never connects to anything.
const { randomUUID } = require('node:crypto');

const UNIQUE = {
    journal_entries: 'entry_number', serial_numbers: 'serial_number', invoices: 'Inv No', b2b_invoices: 'Inv No',
    receipts: 'RV No', b2b_receipts: 'RV No', bills: 'bill_number', purchase_orders: 'po_number',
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

    /** The rules of save_all in supabase/migrations/20261221_purchases_and_credit_notes.sql: all steps or none. */
    saveAll(key, about, steps) {
        const planned = this.failures.findIndex(f => f.table === 'save_all');
        const failure = planned >= 0 ? this.failures.splice(planned, 1)[0] : null;
        if (failure?.op === 'lost before') return { data: null, error: { message: failure.message } };
        const done = (this.tickets ??= new Map()).get(key);
        if (done) return done.about === about ? { data: { numbers: done.numbers, rows: {}, repeated: true }, error: null } : { data: null, error: { code: 'P0001', message: 'This was already saved' } };
        const before = structuredClone(this.tables), numbers = {}, rows = {};
        try {
            for (const raw of steps) {
                const step = JSON.parse(Object.entries(numbers).reduce((s, [k, n]) => s.replaceAll(`{{${k}}}`, n), JSON.stringify(raw)));
                const fits = (row, [c, v]) => (Array.isArray(v) ? v.some(x => same(row[c], x)) : same(row[c], v) || ((row[c] ?? null) === null && v === null));
                if (step.do === 'number') {
                    let s = this.rows('document_sequences').find(r => r.prefix === step.prefix);
                    if (!s) s = this.add('document_sequences', { prefix: step.prefix, last_seq: 0 });
                    numbers[step.as] = step.prefix + String(++s.last_seq).padStart(step.digits ?? 5, '0');
                } else if (step.do === 'insert') {
                    const made = this.insert(step.table, step.row);
                    if (made.error) throw new Error(made.error.message);
                    if (step.as) rows[step.as] = structuredClone(made.data[0]);
                } else if (step.do === 'update') {
                    const hit = this.rows(step.table).filter(row => Object.entries(step.match).every(m => fits(row, m)));
                    const want = 'rows' in step ? step.rows : 1;
                    if (want !== null && hit.length !== want) throw new Error(step.message ?? `${step.table} changed while you were working`);
                    hit.forEach(row => Object.assign(row, structuredClone(step.set)));
                    if (step.as) rows[step.as] = structuredClone(hit[0]);
                } else if (step.do === 'delete') {
                    if (!['purchase_order_items', 'bill_lines'].includes(step.table)) throw new Error(`save_all may not delete from ${step.table}`);
                    const hit = this.rows(step.table).filter(row => Object.entries(step.match).every(m => fits(row, m)));
                    const want = 'rows' in step ? step.rows : 1;
                    if (want !== null && hit.length !== want) throw new Error(`${step.table} changed while you were working`);
                    this.tables[step.table] = this.rows(step.table).filter(row => !hit.includes(row));
                } else if (step.do === 'entry') {
                    const sum = side => step.lines.reduce((s, l) => s + l[side], 0);
                    if (Math.abs(sum('debit') - sum('credit')) > 0.001) throw new Error('Journal entry is not balanced');
                    const payment = d => String(d).startsWith('Bill Payment —'), as = step.as ?? 'entry';
                    const there = this.rows('journal_entries').find(j => j.reference === step.header.reference && j.source === step.header.source && payment(j.description) === payment(step.header.description));
                    const once = ['invoice', 'receipt', 'deposit_receipt', 'bill', 'purchase_order', 'delivery_order'].includes(step.header.source);
                    if (there && once && !(step.replace && !there.is_posted)) throw new Error(`${step.header.reference} already has a journal entry`);
                    if (there && once) {
                        this.tables.journal_entry_lines = this.rows('journal_entry_lines').filter(l => l.journal_entry_id !== there.id);
                        step.lines.forEach(l => this.add('journal_entry_lines', { ...l, journal_entry_id: there.id }));
                        Object.assign(there, step.header);
                        Object.assign(numbers, { [as]: there.entry_number, [`${as}_id`]: there.id });
                        continue;
                    }
                    const last = Math.max(0, ...this.rows('journal_entries').map(j => Number(/^JE-(\d+)$/.exec(j.entry_number)?.[1] ?? 0)));
                    const entry = this.add('journal_entries', { ...step.header, entry_number: `JE-${String(last + 1).padStart(4, '0')}` });
                    step.lines.forEach(l => this.add('journal_entry_lines', { ...l, journal_entry_id: entry.id }));
                    Object.assign(numbers, { [as]: entry.entry_number, [`${as}_id`]: entry.id });
                } else if (step.do === 'not_overpaid') {
                    const inv = this.rows(step.table).find(i => i['Inv No'] === step.inv_no && i.Status !== 'Cancel');
                    if (!inv) throw new Error(`${step.inv_no} is not an invoice that can be paid`);
                    const paid = this.rows(step.table.replace('invoices', 'receipts')).filter(r => r['Inv No'] === step.inv_no && r.Status !== 'Cancelled' && r.receipt_type !== 'deposit').reduce((s, r) => s + Number(r.Amount), 0);
                    if (inv.Amount - (inv.Deposit || 0) - paid < -0.01) throw new Error(`${step.inv_no} would be overpaid`);
                } else if (step.do === 'credit_left') {
                    const used = this.rows(step.table).filter(r => r.credit_memo_no === step.memo && r.Status !== 'Cancelled').reduce((s, r) => s + Number(r.Amount), 0);
                    if (step.total - used < -0.01) throw new Error(`Credit memo ${step.memo} has been used`);
                } else throw new Error(`unknown step ${step.do}`);
            }
        } catch (e) {
            this.tables = before;
            return { data: null, error: { code: 'P0001', message: e.message } };
        }
        this.tickets.set(key, { about, numbers });
        if (failure?.op === 'lost after') return { data: null, error: { message: failure.message } }; // saved, but the answer never arrived
        return { data: { numbers, rows, repeated: false }, error: null };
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
            if (name === 'save_all') return this.saveAll(args.p_key, args.p_about, args.p_steps);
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
    match(all) { Object.entries(all).forEach(([c, v]) => this.eq(c, v)); return this; }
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
