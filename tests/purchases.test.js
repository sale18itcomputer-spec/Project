// One sale can take its units from several purchases, each with its own cost.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, balance, unbalanced, ROOT } = require('./support/app');

const lot = (id, qty, unit_price, over = {}) => ({ id, code: 'A1', model_name: 'Notebook', brand: 'ASUS', qty, unit_price, status: qty > 0 ? 'In Stock' : 'Out of Stock', tax_type: 'NON-VAT', ...over });
const serial = (serial_number, inventory_id, over = {}) => ({ serial_number, inventory_id, stock_status: 'In Stock', ...over });
const threePurchases = () => startApp({
    inventory: [lot('old', 3, 100), lot('mid', 2, 110), lot('new', 5, 120)],
    serial_numbers: ['o1', 'o2', 'o3'].map(s => serial(s, 'old')).concat(['m1', 'm2'].map(s => serial(s, 'mid')), ['n1', 'n2', 'n3', 'n4', 'n5'].map(s => serial(s, 'new'))),
});
const onHand = db => Object.fromEntries(db.rows('inventory').map(l => [l.id, Number(l.qty)]));
const cost = takes => takes.reduce((s, t) => s + t.qty * t.unitCost, 0);
const value = db => db.rows('inventory').reduce((s, l) => s + l.qty * l.unit_price, 0);

test('a sale of more units than the oldest purchase holds continues into the next ones', async () => {
    const { db, load } = threePurchases();
    const before = value(db);
    const { takes, short } = await load('services/stock').takeStock({ docNo: 'INV-1', code: 'A1', qty: 7 });
    assert.deepEqual(onHand(db), { old: 0, mid: 0, new: 3 });
    assert.deepEqual(takes.map(t => [t.lotId, t.qty, t.unitCost]), [['old', 3, 100], ['mid', 2, 110], ['new', 2, 120]]);
    assert.equal(cost(takes), 760);
    assert.equal(before - value(db), 760, 'the cost booked is the value that left stock');
    assert.equal(short, 0);
    assert.deepEqual(db.rows('inventory').map(l => l.status), ['Out of Stock', 'Out of Stock', 'In Stock']);
});

test('a unit with a serial leaves the purchase it arrived in, the rest the oldest', async () => {
    const { db, load } = threePurchases();
    const { takes, lotOfSerial } = await load('services/stock').takeStock({ docNo: 'INV-1', code: 'A1', qty: 4, serials: ['n2', 'm1', 'unknown'] });
    assert.deepEqual(onHand(db), { old: 1, mid: 1, new: 4 });
    assert.equal(cost(takes), 2 * 100 + 110 + 120);
    assert.deepEqual([...lotOfSerial], [['n2', 'new'], ['m1', 'mid'], ['unknown', 'old']]);
});

test('units that are not in stock are reported, never invented', async () => {
    const { db, load } = threePurchases();
    const { takeStock } = load('services/stock');
    const { takes, short } = await takeStock({ docNo: 'INV-1', code: 'A1', qty: 12 });
    assert.equal(short, 2);
    assert.equal(takes.reduce((s, t) => s + t.qty, 0), 10);
    assert.deepEqual(onHand(db), { old: 0, mid: 0, new: 0 });
    assert.deepEqual(await takeStock({ docNo: 'INV-2', code: 'A1', qty: 1 }), { takes: [], short: 1, lotOfSerial: new Map() });
});

test('a VAT sale skips purchases it may not use, and a name never mixes two products', async () => {
    const { db, load } = startApp({ inventory: [lot('a', 2, 100), lot('b', 2, 105, { tax_type: 'VAT' }), lot('c', 2, 109, { tax_type: null }), lot('x', 1, 9, { code: 'Z9', model_name: 'Mouse Pad' }), lot('y', 5, 9, { code: 'Z8', model_name: 'Mouse Pad XL' })] });
    const { takeStock } = load('services/stock');
    await takeStock({ docNo: 'TI-1', code: 'A1', qty: 3, taxFilter: 'tax_type.eq.VAT,tax_type.is.null' });
    const { short } = await takeStock({ docNo: 'TI-1', model: 'Mouse Pad', qty: 3 });
    assert.deepEqual(onHand(db), { a: 2, b: 0, c: 1, x: 0, y: 5 });
    assert.equal(short, 2);
});

test('two sales at the same moment never take the same unit', async () => {
    const { db, load } = threePurchases();
    const { takeStock } = load('services/stock');
    const results = await Promise.all(['INV-1', 'INV-2', 'INV-3'].map(docNo => takeStock({ docNo, code: 'A1', qty: 4 })));
    assert.deepEqual(onHand(db), { old: 0, mid: 0, new: 0 });
    assert.equal(results.reduce((s, r) => s + r.takes.reduce((n, t) => n + t.qty, 0), 0), 10);
    assert.equal(results.reduce((s, r) => s + r.short, 0), 2);
});

test('voiding puts every unit back into its own purchase', async () => {
    const { db, load } = threePurchases();
    const start = onHand(db);
    await load('services/stock').takeStock({ docNo: 'INV-1', code: 'A1', qty: 7, serials: ['n5'] });
    await load('services/stock').takeStock({ docNo: 'INV-2', code: 'A1', qty: 2 });
    const void_ = docNo => {
        db.add('invoices', { 'Inv No': docNo, 'Inv Date': '2026-12-02', Status: 'Processing', ItemsJSON: [{ itemCode: 'A1', modelName: 'Notebook', qty: docNo === 'INV-1' ? 7 : 2, amount: 1, serialNumber: docNo === 'INV-1' ? 'n5' : '' }] });
        return load('services/voidInvoice').voidInvoice({ ticket: crypto.randomUUID(), invoice: { 'Inv No': docNo }, createdBy: 'T', isB2B: false, brandByCode: new Map() });
    };
    await void_('INV-1');
    await void_('INV-2');
    assert.deepEqual(onHand(db), start);
    assert.equal(db.rows('stock_moves').reduce((s, m) => s + m.qty, 0), 0);
});

test('a sale from before movements were recorded goes back by serial, then to the oldest', async () => {
    const { db, load } = startApp({ inventory: [lot('old', 0, 100), lot('new', 0, 120)], serial_numbers: [serial('n1', 'new', { stock_status: 'Sold' })] });
    await load('services/stock').returnStock({ docNo: 'INV-OLD', code: 'A1', qty: 3, serials: ['n1'] });
    assert.deepEqual(onHand(db), { old: 2, new: 1 });
});

test('editing an issued invoice moves the right purchases and their cost', async () => {
    const { db, load } = threePurchases();
    const { autoPostInvoiceJournal } = load('services/accountingApi');
    const { takes } = await load('services/stock').takeStock({ docNo: 'INV-1', code: 'A1', qty: 3, serials: ['o1', 'o2', 'o3'] });
    await autoPostInvoiceJournal({ invNo: 'INV-1', entryDate: '2026-12-01', grandTotal: 600, taxAmount: 0, isVAT: false, createdBy: 'T', brandAmounts: [{ brand: 'ASUS', subtotal: 600 }], costItems: takes.map(t => ({ brand: 'ASUS', qty: t.qty, unit_price: t.unitCost })) });
    const items = (qty, sns) => [{ itemCode: 'A1', modelName: 'Notebook', qty, amount: qty * 200, serialNumber: sns }];
    const edit = (a, b) => load('services/reconcileInvoiceEdit').reconcileIssuedInvoiceEdit({ invNo: 'INV-1', invoiceDate: '2026-12-01', isVAT: false, soNo: 'SO-1', companyName: '', contactName: '', createdBy: 'T', brandByCode: new Map([['A1', 'ASUS']]), oldItems: a, newItems: b });

    await edit(items(3, 'o1,o2,o3'), items(3, 'o1,o2,n1')); // one serial replaced, same quantity
    assert.deepEqual(onHand(db), { old: 1, mid: 2, new: 4 });
    assert.equal(balance(db, '50100'), 320);
    await edit(items(3, 'o1,o2,n1'), items(5, 'o1,o2,n1,m1')); // two more, one with a serial
    assert.deepEqual(onHand(db), { old: 0, mid: 1, new: 4 });
    assert.equal(balance(db, '50100'), 530);
    assert.equal(-balance(db, '12100'), 530, 'stock value and ledger move together');
    assert.deepEqual(unbalanced(db), []);
});

test('every screen that sells takes stock through the one rule', () => {
    for (const file of ['components/features/sales/DeliveryOrderCreator.tsx', 'services/finalizeDepositInvoice.ts', 'services/reconcileInvoiceEdit.ts']) {
        const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(source, /takeStock\(/, file);
        assert.doesNotMatch(source, /from\('inventory'\)\s*\.update/, `${file} changes stock by itself`);
    }
    for (const [file, saves] of [['components/features/sales/invoice/InvoiceCreator.tsx', /await issueInvoice\(/], ['components/pos/PosTerminal.tsx', /await recordPosSale\(/]]) {
        const form = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(form, saves);
        assert.doesNotMatch(form, /createRecord|autoPost|takeStock|\.insert\(|\.update\(/, `${file} must not save anything piece by piece`);
    }
});
