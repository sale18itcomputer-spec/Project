// A completed purchase order: the order, its stock, serials and the supplier's bill. All saved, or none.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, balance, unbalanced, ROOT } = require('./support/app');

const year = new Date().getFullYear();
const pricelist = [{ Code: 'A1', Model: 'Notebook', Brand: 'ASUS', warranty_months: '' }, { Code: 'M1', Model: 'Mouse', Brand: 'Forev' }];
const start = () => startApp({ document_sequences: [{ prefix: `PO-${year}-`, last_seq: 7 }, { prefix: 'BILL-', last_seq: 41 }] });
const line = (over = {}) => ({ line_number: 1, item_number: 'A1', model_name: 'Notebook', description: '<p>Laptop</p>', brand: 'ASUS', qty: 2, unit_price: 500, warranty_months: 24, serial_number: 'SN1\nSN2', ...over });
const mouse = (over = {}) => line({ line_number: 2, item_number: 'M1', model_name: 'M1', brand: '', qty: 3, unit_price: 10, serial_number: '', warranty_months: '', ...over });
const discount = { line_number: 0, item_number: '', description: 'Cashback', qty: 1, unit_price: -30, is_promotion: true };
const order = (items, over = {}, po = {}) => ({
    ticket: crypto.randomUUID(), items, pricelist, vendorPricelist: [], createdBy: 'Test', addToStock: true, bill: { date: '2026-12-10', dueDate: '2027-01-09', vendorReference: 'KH-1' },
    po: { po_number: 'PO-GUESS', vendor_id: 'v1', vendor_name: 'Vendor', order_date: '2026-12-10', tax_type: 'NON-VAT', currency: 'USD', status: 'Completed', ...po }, ...over,
});
const again = (db, change = {}, over = {}) => { // what the form holds after loading the saved order
    const { items: edit = i => i, ...po } = change;
    return order(edit(structuredClone(db.rows('purchase_order_items')).sort((a, b) => a.line_number - b.line_number)), { bill: null, ...over }, { ...structuredClone(db.rows('purchase_orders')[0]), ...po });
};
const service = load => load('services/purchaseOrder');
const serials = db => db.rows('serial_numbers').map(s => s.serial_number).sort();
const stock = db => db.rows('inventory').reduce((s, r) => s + Number(r.qty), 0);
const stockValue = db => db.rows('inventory').reduce((s, r) => s + r.qty * r.unit_price, 0);
const ledgerStock = db => ['12100', '12600', '12700'].reduce((s, a) => s + balance(db, a), 0);

test('completing an order saves its lines, stock, serials, bill and entry together', async () => {
    const { db, load } = start();
    const done = await service(load).savePurchaseOrder(order([line(), mouse(), discount]));
    assert.deepEqual([done.poNumber, done.billNo, done.stockLines, done.billTotal], [`PO-${year}-008`, 'BILL-0042', 2, 1000]);
    assert.deepEqual(db.rows('purchase_order_items').map(i => [i.po_id === done.poId, i.model_name, i.brand, i.warranty_months]), [[true, 'Notebook', 'ASUS', 24], [true, 'Mouse', 'Forev', null], [true, '', '', null]]);
    assert.deepEqual(db.rows('inventory').map(l => [l.po_number, l.qty, l.brand]), [[done.poNumber, 2, 'ASUS'], [done.poNumber, 3, 'Forev']]);
    assert.deepEqual(db.rows('serial_numbers').map(s => [s.serial_number, s.inventory_id === db.rows('inventory')[0].id, s.warranty_period_months, s.stock_status]), [['SN1', true, 24, 'In Stock'], ['SN2', true, 24, 'In Stock']]);
    const [bill] = db.rows('bills'), [entry] = db.rows('journal_entries');
    assert.deepEqual([bill.status, bill.total_amount, bill.po_reference, bill.vendor_reference, bill.journal_entry_id === entry.id, entry.reference], ['posted', 1000, done.poNumber, 'KH-1', true, 'BILL-0042']);
    assert.equal(db.rows('bill_lines').length, 3);
    assert.deepEqual(['12100', '12600', '70200', '20000'].map(a => balance(db, a)), [1000, 30, -30, -1000]);
    assert.equal(ledgerStock(db), stockValue(db), 'the ledger holds the value that came in');
    assert.deepEqual(unbalanced(db), []);
});

test('VAT on a purchase is booked as input VAT, not as stock', async () => {
    const { db, load } = start();
    await service(load).savePurchaseOrder(order([line()], {}, { tax_type: 'VAT' }));
    assert.deepEqual(['12100', '13000', '20000'].map(a => balance(db, a)), [1000, 100, -1100]);
    assert.equal(db.rows('purchase_orders')[0].grand_total, 1100);
});

test('a refused or lost save never leaves half an order, or two', async () => {
    const { db, load } = start();
    const { savePurchaseOrder } = service(load);
    db.add('serial_numbers', { serial_number: 'SN2', stock_status: 'Sold' });
    const before = JSON.stringify(db.tables);
    await assert.rejects(savePurchaseOrder(order([line()])), /SN2 is already in the system/);
    await assert.rejects(savePurchaseOrder(order([line({ serial_number: 'SN8' })])), /1 serial numbers for 2 units/);
    await assert.rejects(savePurchaseOrder(order([line({ serial_number: 'SN7\nSN8\nSN9' })])), /quantity is 2/);
    assert.equal(JSON.stringify(db.tables), before);

    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' });
    const p = order([line({ serial_number: 'SN5, SN6' })]);
    const done = await savePurchaseOrder(p);
    assert.equal(done.poNumber, `PO-${year}-008`);
    assert.equal(done.poId, db.rows('purchase_orders')[0].id, 'the saved order is found again');
    assert.deepEqual(['purchase_orders', 'inventory', 'bills', 'journal_entries'].map(t => db.rows(t).length), [1, 1, 1, 1]);
    assert.deepEqual(serials(db), ['SN2', 'SN5', 'SN6'], 'serials typed with commas are separate units');
});

test('a draft order adds nothing; goods received before are not added again', async () => {
    const { db, load } = start();
    const { savePurchaseOrder } = service(load);
    await savePurchaseOrder(order([line()], {}, { status: 'Draft' }));
    assert.deepEqual([stock(db), db.rows('bills').length], [0, 0]);
    await savePurchaseOrder(again(db, { status: 'Completed' }, { addToStock: false, bill: { date: '2026-12-10' } }));
    assert.deepEqual([stock(db), db.rows('bills').length, db.rows('purchase_orders')[0].status], [0, 0, 'Completed']);
});

test('saving a completed order again never brings sold stock back', async () => {
    const { db, load } = start();
    const { savePurchaseOrder } = service(load);
    await savePurchaseOrder(order([line(), mouse()]));
    Object.assign(db.rows('inventory')[0], { qty: 0, status: 'Out of Stock' });
    db.rows('serial_numbers').forEach(s => { s.stock_status = 'Sold'; });
    await savePurchaseOrder(again(db, { remarks: 'checked', items: i => i.map(x => x.item_number === 'A1' ? { ...x, description: 'New text', warranty_months: 36 } : x) }));
    const [lot] = db.rows('inventory');
    assert.deepEqual([lot.qty, lot.description, lot.warranty_months, db.rows('purchase_orders')[0].remarks], [0, 'New text', 36, 'checked']);
    assert.ok(db.rows('serial_numbers').every(s => s.stock_status === 'Sold'));
    assert.deepEqual([db.rows('bills').length, db.rows('journal_entries').length], [1, 1]);
});

test('a booked order keeps its quantities and prices until the bill is unposted', async () => {
    const { db, load } = start();
    const { savePurchaseOrder } = service(load), { unpostBill } = load('services/billsApi');
    await savePurchaseOrder(order([line(), mouse()]));
    const dearer = i => i.map(x => x.item_number === 'M1' ? { ...x, qty: 4, unit_price: 12 } : x);
    const before = JSON.stringify(db.tables);
    await assert.rejects(savePurchaseOrder(again(db, { items: dearer })), /already booked on BILL-0042/);
    await assert.rejects(savePurchaseOrder(again(db, { items: i => i.map(x => ({ ...x, brand: 'MSI' })) })), /already booked/);
    await assert.rejects(savePurchaseOrder(again(db, { items: i => i.slice(1) })), /already in stock and cannot be removed/);
    await assert.rejects(savePurchaseOrder(again(db, { status: 'Draft' })), /stays Completed/);
    assert.equal(JSON.stringify(db.tables), before);

    await unpostBill(crypto.randomUUID(), db.rows('bills')[0].id);
    assert.equal(balance(db, '20000'), 0);
    const done = await savePurchaseOrder(again(db, { items: dearer }, { bill: { date: '2026-12-11' } }));
    assert.equal(done.billNo, 'BILL-0042', 'the same bill is corrected and posted again');
    assert.deepEqual([db.rows('bills').length, db.rows('bills')[0].total_amount, db.rows('bill_lines').length, db.rows('journal_entries').length], [1, 1048, 2, 1]);
    assert.deepEqual([stock(db), ledgerStock(db), stockValue(db), balance(db, '20000')], [6, 1048, 1048, -1048]);

    await unpostBill(crypto.randomUUID(), db.rows('bills')[0].id);
    db.rows('inventory')[1].qty = 1; // three sold
    await assert.rejects(savePurchaseOrder(again(db, { items: i => i.map(x => x.item_number === 'M1' ? { ...x, unit_price: 9 } : x) })), /units of it have been sold/);
});

test('an old order with a wrong number of serials can still be saved when that line is not touched', async () => {
    const { db, load } = start();
    await service(load).savePurchaseOrder(order([line(), mouse()]));
    db.rows('purchase_order_items')[0].serial_number = 'SN1\nSN2\nOLD';
    await service(load).savePurchaseOrder(again(db, { remarks: 'ok' }));
    assert.equal(db.rows('purchase_orders')[0].remarks, 'ok');
});

test('serials typed later, or corrected, reach the right stock', async () => {
    const { db, load } = start();
    const { savePurchaseOrder } = service(load);
    const type = text => ({ items: i => i.map(x => x.item_number === 'A1' ? { ...x, serial_number: text } : x) });
    await savePurchaseOrder(order([line({ serial_number: '' }), mouse()]));
    await assert.rejects(savePurchaseOrder(again(db, type('SN1'))), /2 in stock, but that would make 1/);
    await savePurchaseOrder(again(db, type('SN1\nSNX')));
    await savePurchaseOrder(again(db, type('SN1\nSN2')));
    assert.deepEqual(serials(db), ['SN1', 'SN2'], 'a typing mistake is corrected, not added');
    assert.equal(db.rows('inventory')[0].serial_number, 'SN1, SN2');
    await assert.rejects(savePurchaseOrder(again(db, type('SN1'))), /Serial SN2 is in stock/);
    db.rows('serial_numbers').find(s => s.serial_number === 'SN1').stock_status = 'Sold';
    db.rows('inventory')[0].qty = 1;
    await assert.rejects(savePurchaseOrder(again(db, type('SN9\nSN2'))), /SN1 is already sold/);
    await assert.rejects(savePurchaseOrder(again(db, type('SN1\nSN2\nSN3'))), /quantity is 2/);
});

test('a line with a blank warranty still adds its stock and its serials', async () => {
    for (const warranty_months of ['', null, undefined]) {
        const { db, load } = start();
        await service(load).savePurchaseOrder(order([line({ warranty_months })]));
        assert.deepEqual([stock(db), serials(db), db.rows('serial_numbers')[0].warranty_period_months], [2, ['SN1', 'SN2'], 12]);
    }
});

test('a discount that lost its promotion mark is still a discount, never stock', async () => {
    const { db, load } = start();
    await service(load).savePurchaseOrder(order([line(), line({ line_number: 2, item_number: 'DISC', qty: 1, unit_price: -200, serial_number: '' })]));
    assert.equal(db.rows('inventory').length, 1);
    assert.deepEqual(['12100', '70200', '20000'].map(a => balance(db, a)), [1000, -200, -800]);
});

test('an order gets one bill, and a bill is paid once from the chosen account', async () => {
    const { db, load } = start();
    const bills = load('services/billsApi'), pay = { paymentDate: '2026-12-20', paymentMethod: 'ABA', bankAccount: '11200', createdBy: 'Test' };
    const { poNumber } = await service(load).savePurchaseOrder(order([line()]));
    const form = { bill_number: '', bill_type: 'vendor', vendor_name: 'Vendor', po_reference: poNumber, bill_date: '2026-12-11', description: '', status: 'draft', total_amount: 1000 };
    const lines = [{ description: 'Laptop', account_number: '12100', qty: 1, unit_price: 1000, amount: 1000 }];
    await assert.rejects(bills.createBill(crypto.randomUUID(), form, lines), /already has a bill: BILL-0042/);

    const { id } = db.rows('bills')[0], ticket = crypto.randomUUID();
    assert.equal((await bills.markBillPaid(ticket, id, pay)).status, 'paid');
    await assert.rejects(bills.markBillPaid(ticket, id, pay), /must be posted/);
    assert.deepEqual([balance(db, '20000'), balance(db, '11200'), db.rows('journal_entries').length], [0, -1000, 2]);

    const own = await bills.createBill(crypto.randomUUID(), { ...form, po_reference: '', bill_type: 'inter' }, lines);
    assert.deepEqual([own.bill_number, own.status, own.lines.length], ['BILL-0043', 'draft', 1]);
    const edited = await bills.updateBill(crypto.randomUUID(), own.id, { ...form, po_reference: '', total_amount: 900 }, [{ ...lines[0], amount: 900 }]);
    assert.deepEqual([edited.bill_number, edited.total_amount, edited.lines.map(l => l.amount)], ['BILL-0043', 900, [900]]);
});

test('no purchase screen saves piece by piece', () => {
    for (const file of ['components/windows/content/PurchaseOrderWindowContent.tsx', 'components/miniapp/forms/MobilePurchaseOrderForm.tsx']) {
        const form = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(form, /await savePurchaseOrder\(/);
        assert.doesNotMatch(form, /\.insert\(|\.update\(|\.delete\(/, file);
    }
});
