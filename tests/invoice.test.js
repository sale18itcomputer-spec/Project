// Issuing an invoice: number, invoice, stock, serials, deposit and journal entry. All saved, or none.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, balance, unbalanced } = require('./support/app');

const year = new Date().getFullYear();
const lot = (id, qty, unit_price, over = {}) => ({ id, code: 'A1', model_name: 'Notebook', brand: 'ASUS', qty, unit_price, status: 'In Stock', tax_type: 'NON-VAT', warranty_months: 24, ...over });
const sn = (serial_number, inventory_id, over = {}) => ({ serial_number, inventory_id, stock_status: 'In Stock', warranty_period_months: 24, ...over });
const start = (over = {}) => startApp({
    inventory: [lot('old', 2, 100), lot('new', 5, 120), lot('pad', 9, 0, { code: 'P1', model_name: 'Mousepad' })],
    serial_numbers: [sn('o1', 'old'), sn('o2', 'old'), sn('n1', 'new'), sn('n2', 'new')],
    document_sequences: [{ prefix: `INV${year}-`, last_seq: 60 }, { prefix: `TI${year}-`, last_seq: 5 }, { prefix: `OR${year}-`, last_seq: 88 }],
    ...over,
});
const line = (over = {}) => ({ no: 1, itemCode: 'A1', modelName: 'Notebook', description: 'A laptop', qty: 3, unitPrice: 200, amount: 600, serialNumber: 'o1\nn1', ...over });
function invoice(items, row = {}, over = {}) {
    const sub = items.reduce((s, i) => s + i.amount, 0), tax = row.Taxable === 'VAT' ? sub * 0.1 : 0;
    return {
        ticket: crypto.randomUUID(), items, draft: null, isService: false, isB2B: true, date: '2026-12-10', totals: { grandTotal: sub + tax, tax }, createdBy: 'Test', depositAccount: '11200', brandByCode: new Map([['A1', 'ASUS']]),
        row: { 'Company Name': 'Alpha', 'Contact Name': 'Mr. A', 'SO No': 'SO-9', Amount: sub + tax, Taxable: 'NON-VAT', Status: 'Completed', ItemsJSON: items, ...row }, ...over,
    };
}
const onHand = db => Object.fromEntries(db.rows('inventory').map(l => [l.id, Number(l.qty)]));
const state = db => JSON.stringify(db.tables);

test('an issued invoice saves everything that belongs to it', async () => {
    const { db, load } = start();
    const result = await load('services/issueInvoice').issueInvoice(invoice([line(), line({ itemCode: 'P1', modelName: 'Mousepad', amount: 0, serialNumber: '' }), { isPromotion: true, qty: 0, amount: -50 }]));
    assert.equal(result.invNo, `INV${year}-00061`);
    assert.equal(db.rows('b2b_invoices')[0]['Inv No'], result.invNo);
    assert.deepEqual(onHand(db), { old: 0, new: 4, pad: 6 });
    assert.deepEqual(db.rows('stock_moves').map(m => [m.doc_no, m.inventory_id, m.qty, m.unit_price]), [[result.invNo, 'old', -2, 100], [result.invNo, 'new', -1, 120], [result.invNo, 'pad', -3, 0]]);
    const sold = db.rows('serial_numbers').filter(s => s.stock_status === 'Sold');
    assert.deepEqual(sold.map(s => [s.serial_number, s.inventory_id, s.so_no, s.company_name, s.warranty_end_date]), [['o1', 'old', 'SO-9', 'Alpha', '2028-12-10'], ['n1', 'new', 'SO-9', 'Alpha', '2028-12-10']]);
    assert.deepEqual(['11900', '40100', '41100', '50100', '12100'].map(a => balance(db, a)), [550, -600, 50, 320, -320]);
    assert.ok(db.rows('journal_entry_lines').some(l => /P1 ×3 @ \$0\.00/.test(l.description)), 'the free item is in the entry');
    assert.deepEqual(unbalanced(db), []);
});

test('a VAT invoice with a deposit books the deposit, its receipt and all the VAT', async () => {
    const { db, load } = start({ inventory: [lot('v', 5, 100, { tax_type: 'VAT' }), lot('n', 5, 90)], serial_numbers: [] });
    const result = await load('services/issueInvoice').issueInvoice(invoice([line({ serialNumber: '' })], { Taxable: 'VAT', Deposit: 110 }));
    assert.equal(result.invNo, `TI${year}-00006`);
    assert.deepEqual(onHand(db), { v: 2, n: 5 });
    assert.equal(result.depositReceipt['RV No'], `OR${year}-00089`);
    assert.deepEqual([db.rows('b2b_receipts')[0].receipt_type, db.rows('b2b_receipts')[0]['Inv No'], db.rows('b2b_receipts')[0].Amount], ['deposit', result.invNo, 110]);
    assert.deepEqual(['11900', '25000', '23000', '11200', '11100'].map(a => balance(db, a)), [550, 0, -60, 110, 0]);
    assert.deepEqual(db.rows('journal_entries').map(j => [j.source, j.reference]), [['deposit_receipt', result.invNo], ['invoice', result.invNo]]);
});

test('whatever goes wrong, nothing is half saved and no number is used', async () => {
    const { db, load } = start({ invoices: [] });
    const { issueInvoice } = load('services/issueInvoice');
    db.rows('serial_numbers').find(s => s.serial_number === 'n2').stock_status = 'Sold';
    Object.assign(db.rows('serial_numbers').find(s => s.serial_number === 'n2'), { so_no: 'SO-1' });
    const before = state(db);
    await assert.rejects(issueInvoice(invoice([line({ serialNumber: 'n2' })])), /n2 is already sold on SO-1/);
    await assert.rejects(issueInvoice(invoice([line({ qty: 5, serialNumber: '' }), line({ qty: 3, serialNumber: '' })])), /need 3, 2 in stock/, 'two lines share the same units');
    const wrong = invoice([line()]);
    wrong.totals.grandTotal = 999; // does not match its lines: the entry cannot balance
    await assert.rejects(issueInvoice(wrong), /not balanced/);
    assert.equal(state(db), before);
});

test('the account of a deposit is chosen, never assumed', async () => {
    const { db, load } = start();
    const { issueInvoice } = load('services/issueInvoice');
    await assert.rejects(issueInvoice(invoice([line()], { Deposit: 100 }, { depositAccount: undefined })), /Choose the account/);
    assert.equal(db.rows('b2b_invoices').length, 0);
    await issueInvoice(invoice([line()], { Deposit: 100 }, { depositAccount: '10100' }));
    assert.deepEqual([balance(db, '10100'), db.rows('b2b_receipts')[0]['Payment Method']], [100, 'Cash']);
    await issueInvoice(invoice([line({ serialNumber: '' })], { Deposit: 100, Status: 'Draft' }, { depositAccount: undefined })); // a draft books nothing yet
});

test('a deposit invoice may be issued ahead of its goods', async () => {
    const { db, load } = start();
    await load('services/issueInvoice').issueInvoice(invoice([line({ itemCode: 'ZZ', modelName: 'Not here yet', serialNumber: '' })], { Deposit: 100 }));
    assert.deepEqual(onHand(db), { old: 2, new: 5, pad: 9 });
    assert.equal(balance(db, '11900'), 500);
});

test('when someone sells from the same stock at that moment, it looks again and still balances', async () => {
    const { db, load } = start();
    const { issueInvoice } = load('services/issueInvoice');
    const rpc = db.rpc.bind(db);
    let disturbed = false;
    db.rpc = (name, args) => {
        if (name === 'save_all' && !disturbed) { disturbed = true; db.rows('inventory')[0].qty = 1; }
        return rpc(name, args);
    };
    await issueInvoice(invoice([line({ serialNumber: '' })]));
    assert.deepEqual(onHand(db), { old: 0, new: 3, pad: 9 });
    assert.equal(balance(db, '50100'), 100 + 2 * 120);
});

test('a lost answer or a second press never creates a second invoice', async () => {
    const { db, load } = start();
    const { issueInvoice } = load('services/issueInvoice');
    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' });
    const p = invoice([line()]);
    assert.equal((await issueInvoice(p)).invNo, `INV${year}-00061`);
    assert.deepEqual([db.rows('b2b_invoices').length, db.rows('journal_entries').length, onHand(db).new], [1, 1, 4]);
    await assert.rejects(issueInvoice({ ...p, row: { ...p.row, Remark: 'changed' } }), /already|sold/i);
    assert.equal(db.rows('b2b_invoices').length, 1);
});

test('a draft holds its serials, lets go of removed ones, and sells them when issued', async () => {
    const { db, load } = start();
    const { issueInvoice } = load('services/issueInvoice');
    const status = () => Object.fromEntries(db.rows('serial_numbers').map(s => [s.serial_number, s.stock_status]));
    const { invNo } = await issueInvoice(invoice([line({ serialNumber: 'o1,o2' })], { Status: 'Draft', 'SO No': null }));
    assert.deepEqual(status(), { o1: 'Reserved', o2: 'Reserved', n1: 'In Stock', n2: 'In Stock' });
    assert.equal(db.rows('serial_numbers')[0].so_no, invNo);
    assert.deepEqual([db.rows('journal_entries').length, onHand(db).old], [0, 2], 'a draft moves no stock and books nothing');
    await assert.rejects(issueInvoice(invoice([line({ qty: 1, amount: 200, serialNumber: 'o1' })])), /o1 is already reserved on/);

    const draft = () => structuredClone(db.rows('b2b_invoices')[0]);
    await issueInvoice(invoice([line({ serialNumber: 'o1,n1' })], { Status: 'Draft', 'SO No': null }, { draft: draft() }));
    assert.deepEqual(status(), { o1: 'Reserved', o2: 'In Stock', n1: 'Reserved', n2: 'In Stock' });

    const stale = draft();
    await issueInvoice(invoice([line({ serialNumber: 'o1,n1' })], { 'SO No': null }, { draft: draft() }));
    assert.deepEqual(status(), { o1: 'Sold', o2: 'In Stock', n1: 'Sold', n2: 'In Stock' });
    assert.equal(db.rows('b2b_invoices').length, 1);
    await assert.rejects(issueInvoice(invoice([line({ serialNumber: '' })], {}, { draft: stale })), /issued by someone else/);
    await assert.rejects(issueInvoice(invoice([line()], {}, { draft: draft() })), /already been issued/);
});

test('cancelling a draft sells nothing', async () => {
    const { db, load } = start();
    const { issueInvoice } = load('services/issueInvoice');
    const items = [line({ serialNumber: 'o1' })];
    await issueInvoice(invoice(items, { Status: 'Draft' }));
    await issueInvoice(invoice(items, { Status: 'Cancel' }, { draft: structuredClone(db.rows('b2b_invoices')[0]) }));
    assert.equal(db.rows('b2b_invoices')[0].Status, 'Cancel');
    assert.deepEqual([db.rows('journal_entries').length, onHand(db).old, db.rows('serial_numbers')[0].stock_status], [0, 2, 'In Stock']);
});

test('a PC build books one line of revenue and the cost of every part', async () => {
    const { db, load } = start();
    const build = { no: 1, isPCBuild: true, modelName: 'PC', qty: 1, amount: 900, buildComponents: [{ itemCode: 'A1', modelName: 'Notebook', qty: 3, serialNumber: 'n2', warrantyMonths: 12 }, { itemCode: 'P1', modelName: 'Mousepad', qty: 1 }] };
    await load('services/issueInvoice').issueInvoice(invoice([build]));
    assert.deepEqual(onHand(db), { old: 0, new: 4, pad: 8 });
    assert.deepEqual(['40900', '50900', '12100'].map(a => balance(db, a)), [-900, 320, -320]);
});

test('stock is credited to the account its purchase is in, revenue and cost to the product brand', async () => {
    const { db, load } = start({ inventory: [lot('m', 4, 5, { code: 'M1', model_name: 'Mouse', brand: 'Other' })], serial_numbers: [] });
    await load('services/issueInvoice').issueInvoice(invoice([line({ itemCode: 'M1', modelName: 'Mouse', qty: 2, amount: 20, serialNumber: '' })], {}, { brandByCode: new Map([['M1', 'ASUS']]) }));
    assert.deepEqual(['40100', '50100', '12600', '12100'].map(a => balance(db, a)), [-20, 10, -10, 0]);
});

test('a service invoice touches no stock and owes the vendor', async () => {
    const { db, load } = start();
    const result = await load('services/issueInvoice').issueInvoice(invoice([line({ amount: 80, vendorCost: 30, serialNumber: '' })], {}, { isService: true }));
    assert.equal(result.invNo, `SI${year}-00001`);
    assert.deepEqual(onHand(db), { old: 2, new: 5, pad: 9 });
    assert.deepEqual(['40950', '50950', '20000'].map(a => balance(db, a)), [-80, 30, -30]);
});
