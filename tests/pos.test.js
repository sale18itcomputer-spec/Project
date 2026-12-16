// A counter sale: invoice, receipt, stock, serials and both entries. All saved, or none.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, balance, unbalanced } = require('./support/app');

const year = new Date().getFullYear();
const start = () => startApp({
    inventory: [
        { id: 'nb1', code: 'A1', model_name: 'Notebook', brand: 'ASUS', qty: 1, unit_price: 100, status: 'In Stock', tax_type: 'NON-VAT' },
        { id: 'nb2', code: 'A1', model_name: 'Notebook', brand: 'ASUS', qty: 2, unit_price: 120, status: 'In Stock', tax_type: 'NON-VAT' },
        { id: 'ms', code: 'M1', model_name: 'Mouse', brand: 'Other', qty: 9, unit_price: 5, status: 'In Stock', tax_type: 'NON-VAT' },
    ],
    serial_numbers: [['s1', 'nb1'], ['s2', 'nb2'], ['s3', 'nb2']].map(([serial_number, inventory_id]) => ({ serial_number, inventory_id, stock_status: 'In Stock' })),
    document_sequences: [{ prefix: `POS-${year}-`, last_seq: 4 }, { prefix: `POSRV-${year}-`, last_seq: 6 }],
});
const item = (over = {}) => ({ id: crypto.randomUUID(), itemCode: 'A1', modelName: 'Notebook', description: '', brand: 'ASUS', qty: 2, unitPrice: 200, amount: 400, serialNumber: 's1\ns3', ...over });
const mouse = (over = {}) => item({ itemCode: 'M1', modelName: 'Mouse', brand: 'ASUS', qty: 3, unitPrice: 10, amount: 30, serialNumber: '', ...over });
const sale = (cart, over = {}) => {
    const total = cart.reduce((s, i) => s + i.amount, 0);
    return { ticket: crypto.randomUUID(), cart, session: { taxType: 'NON-VAT', currency: 'USD', createdBy: 'Cashier', contactName: '', companyName: '', phoneNumber: '' }, payments: [{ method: 'Cash', amount: total }], change: 0, totals: { grandTotal: total, tax: 0 }, date: '2026-12-16', brandByCode: new Map([['A1', 'ASUS'], ['M1', 'ASUS']]), ...over };
};
const onHand = db => Object.fromEntries(db.rows('inventory').map(l => [l.id, Number(l.qty)]));

test('a sale saves the invoice, the receipt, the stock and both entries', async () => {
    const { db, load } = start();
    const done = await load('services/posSale').recordPosSale(sale([item(), mouse()], { payments: [{ method: 'ABA', amount: 300 }, { method: 'Cash', amount: 150 }], change: 20 }));
    assert.deepEqual([done.invNo, done.rvNo], [`POS-${year}-0005`, `POSRV-${year}-0007`]);
    assert.deepEqual([db.rows('invoices')[0].Taxable, db.rows('receipts')[0]['Inv No'], db.rows('receipts')[0]['Payment Method']], ['NON-VAT', done.invNo, 'ABA + Cash']);
    assert.deepEqual(onHand(db), { nb1: 0, nb2: 1, ms: 6 });
    assert.deepEqual(db.rows('serial_numbers').map(s => s.stock_status), ['Sold', 'In Stock', 'Sold']);
    assert.deepEqual(['11100', '10100', '11900', '40100', '50100', '12100', '12600'].map(a => balance(db, a)), [300, 130, 0, -430, 235, -220, -15]);
    assert.deepEqual(unbalanced(db), []);
});

test('a product with serial numbers is not sold without them', async () => {
    const { db, load } = start();
    const { recordPosSale } = load('services/posSale');
    const before = JSON.stringify(db.tables);
    await assert.rejects(recordPosSale(sale([item({ serialNumber: '' })])), /Choose the serial number of each Notebook/);
    await assert.rejects(recordPosSale(sale([item({ serialNumber: 's1' })])), /Choose the serial number/);
    await assert.rejects(recordPosSale(sale([item({ qty: 1, amount: 200 })])), /2 serial numbers for 1 unit/);
    assert.equal(JSON.stringify(db.tables), before);
    assert.deepEqual(await load('services/stock').serialsOnSale(['A1', 'M1']), { A1: ['s1', 's2', 's3'], M1: [] });
});

test('out of stock, or a lost answer, never leaves half a sale or a second one', async () => {
    const { db, load } = start();
    const { recordPosSale } = load('services/posSale');
    const before = JSON.stringify(db.tables);
    await assert.rejects(recordPosSale(sale([mouse({ qty: 10, amount: 100 })])), /need 10, 9 in stock/);
    assert.equal(JSON.stringify(db.tables), before);
    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' });
    const p = sale([mouse()]);
    assert.equal((await recordPosSale(p)).invNo, `POS-${year}-0005`);
    assert.deepEqual([db.rows('invoices').length, db.rows('receipts').length, db.rows('journal_entries').length, onHand(db).ms], [1, 1, 2, 6]);
});

test('a VAT sale declares its VAT', async () => {
    const { db, load } = start();
    db.rows('inventory').forEach(l => { l.tax_type = 'VAT'; });
    const p = sale([mouse()], { totals: { grandTotal: 33, tax: 3 }, payments: [{ method: 'Cash', amount: 50 }], change: 17 });
    p.session.taxType = 'VAT';
    await load('services/posSale').recordPosSale(p);
    assert.deepEqual(['10100', '23000', '40100', '11900'].map(a => balance(db, a)), [33, -3, -30, 0]);
    assert.equal(db.rows('invoices')[0].Taxable, 'VAT');
});
