// Stock and serial numbers: nothing sold twice, nothing appearing or disappearing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, ROOT } = require('./support/app');

const po = { id: 'po1', po_number: 'PO-1', vendor_name: 'Vendor', currency: 'USD', tax_type: 'NON-VAT' };
const line = (over = {}) => ({ item_number: 'A1', model_name: 'Notebook', brand: 'ASUS', qty: 2, unit_price: 500, warranty_months: 24, serial_number: 'SN1\nSN2', ...over });
const options = { pricelist: [{ Code: 'A1', Model: 'Notebook', Brand: 'ASUS', warranty_months: '' }], vendorPricelist: [], createdBy: 'Test' };
const stock = db => db.rows('inventory').reduce((s, r) => s + r.qty, 0);
const serials = db => db.rows('serial_numbers').map(s => s.serial_number).sort();

test('completing a purchase order adds its stock and one record per serial', async () => {
    const { db, load } = startApp();
    await load('services/inventoryApi').convertPurchaseOrderToInventory(po, [line()], options);
    assert.equal(stock(db), 2);
    assert.deepEqual(serials(db), ['SN1', 'SN2']);
    assert.equal(db.rows('serial_numbers')[0].warranty_period_months, 24);
});

test('saving a completed purchase order again never brings sold stock back', async () => {
    const { db, load } = startApp();
    const { convertPurchaseOrderToInventory, syncPurchaseOrderSerialsToInventory } = load('services/inventoryApi');
    await convertPurchaseOrderToInventory(po, [line()], options);
    Object.assign(db.rows('inventory')[0], { qty: 0, status: 'Out of Stock' });
    db.rows('serial_numbers').forEach(s => { s.stock_status = 'Sold'; });
    const edited = line({ unit_price: 510, serial_number: 'SN1\nSN2\nSN3' });
    await convertPurchaseOrderToInventory(po, [edited], options);
    await syncPurchaseOrderSerialsToInventory('po1', [edited]);
    assert.equal(stock(db), 0);
    assert.equal(db.rows('inventory')[0].unit_price, 510, 'the corrected cost still comes through');
    assert.ok(db.rows('serial_numbers').every(s => s.stock_status === 'Sold'));
});

test('serials typed with commas are separate units', async () => {
    const { db, load } = startApp();
    await load('services/inventoryApi').convertPurchaseOrderToInventory(po, [line({ qty: 3, serial_number: 'SN1, SN2,SN3' })], options);
    assert.deepEqual(serials(db), ['SN1', 'SN2', 'SN3']);

    const { computeInvoiceEditDelta } = load('services/reconcileInvoiceEdit');
    const sold = (qty, serialNumber) => [{ itemCode: 'A1', qty, amount: qty, serialNumber }];
    const delta = computeInvoiceEditDelta(sold(1, 'SN1'), sold(2, 'SN1, SN2'), new Map());
    assert.deepEqual(delta.addedSerials.map(s => s.serial), ['SN2']);
    assert.deepEqual(delta.removedSerials, []);
});

test('the invoice and delivery forms split serials the same way', () => {
    for (const file of ['invoice/InvoiceCreator', 'DeliveryOrderCreator']) {
        const source = fs.readFileSync(path.join(ROOT, `components/features/sales/${file}.tsx`), 'utf8');
        assert.doesNotMatch(source, /serialNumber \|\| ''\)\s*\.split\(/, file);
    }
});

test('a line with a blank warranty still adds its stock and its serials', async () => {
    for (const warranty_months of ['', null, undefined]) {
        const { db, load } = startApp();
        const api = load('services/inventoryApi');
        await api.convertPurchaseOrderToInventory(po, [line({ warranty_months })], options);
        assert.equal(stock(db), 2);
        assert.deepEqual(serials(db), ['SN1', 'SN2']);
        await api.syncPurchaseOrderSerialsToInventory('po1', [line({ warranty_months, serial_number: 'SN1\nSN2\nSN9' })]);
        assert.deepEqual(serials(db), ['SN1', 'SN2', 'SN9'], 'a serial added later');
    }
});

test('discount and promotion lines never become stock', async () => {
    const { db, load } = startApp();
    const { convertPurchaseOrderToInventory } = load('services/inventoryApi');
    const discount = line({ item_number: 'DISC', qty: 1, unit_price: -200, serial_number: '', is_promotion: false });
    await convertPurchaseOrderToInventory(po, [line(), discount], options);
    await convertPurchaseOrderToInventory(po, [line(), discount], options);
    assert.equal(db.rows('inventory').length, 1);
});

test('each serial stays with its own product', async () => {
    const { db, load } = startApp();
    const insert = db.insert.bind(db); // the database may return inserted rows in any order
    db.insert = (table, rows, skip) => {
        const result = insert(table, rows, skip);
        if (table === 'inventory') result.data?.reverse();
        return result;
    };
    await load('services/inventoryApi').convertPurchaseOrderToInventory(po, [
        line({ qty: 1, serial_number: 'AAA' }),
        line({ item_number: 'B1', model_name: 'Monitor', qty: 1, serial_number: 'BBB' }),
    ], options);
    const model = sn => db.rows('serial_numbers').find(s => s.serial_number === sn).model_name;
    assert.deepEqual([model('AAA'), model('BBB')], ['Notebook', 'Monitor']);
});

test('an invoice cannot be issued for more than is in stock', async () => {
    const { load } = startApp({ inventory: [{ code: 'A1', model_name: 'Notebook', qty: 2, status: 'In Stock' }] });
    const { findStockShortfalls } = load('services/inventoryApi');
    const want = qty => ({ itemCode: 'A1', modelName: 'Notebook', qty });
    assert.deepEqual(await findStockShortfalls([want(1), want(1)]), []);
    assert.equal((await findStockShortfalls([want(2), want(1)]))[0]?.requested, 3, 'two lines of one item are added together');
});

test('when stock cannot be checked, nothing is issued', async () => {
    const { db, load } = startApp();
    db.failNext('inventory', 'select', 'offline');
    await assert.rejects(load('services/inventoryApi').findStockShortfalls([{ itemCode: 'A1', qty: 1 }]), /Could not verify stock/);
});

test('a delivery order leaves stock alone once its invoice is issued', () => {
    const { invoiceAlreadyMovedStock } = startApp().load('utils/docRules');
    for (const status of ['Processing', 'Completed']) assert.equal(invoiceAlreadyMovedStock(status), true, status);
    for (const status of ['Draft', 'Cancel', undefined, '']) assert.equal(invoiceAlreadyMovedStock(status), false, String(status));
    const form = fs.readFileSync(path.join(ROOT, 'components/features/sales/DeliveryOrderCreator.tsx'), 'utf8');
    assert.match(form, /!wasAlreadyDelivered && !invoiceAlreadyMovedStock\(linkedInvStatus\)/, 'the form must use the rule');
});

test('a serial cannot be used twice or outnumber the quantity', () => {
    const { findSerialProblem } = startApp().load('utils/serials');
    assert.equal(findSerialProblem([{ label: 'L1', qty: 2, serialNumber: 'A,B' }]), null);
    assert.match(findSerialProblem([{ label: 'L1', qty: 1, serialNumber: 'A, B' }]) ?? '', /quantity is 1/);
    assert.match(findSerialProblem([{ label: 'L1', qty: 1, serialNumber: 'A' }, { label: 'L2', qty: 1, serialNumber: 'a' }]) ?? '', /both/);
});

test('a unit already sold on another order is not taken', async () => {
    const { db, load } = startApp({ serial_numbers: [{ serial_number: 'SN1', stock_status: 'Sold', so_no: 'SO-1' }] });
    const result = await load('services/reconcileInvoiceEdit').markSerialsSold(
        [{ serial: 'SN1', info: { warrantyMonths: 12 } }], { startDate: '2026-12-01', soNo: 'SO-2', createdBy: 'Test' });
    assert.equal(db.rows('serial_numbers')[0].so_no, 'SO-1');
    assert.deepEqual(result?.conflicts, [{ serial: 'SN1', soNo: 'SO-1' }]);

    const edit = await load('services/reconcileInvoiceEdit').reconcileIssuedInvoiceEdit({
        invNo: 'INV-2', invoiceDate: '2026-12-01', isVAT: false, soNo: 'SO-2', companyName: '', contactName: '', createdBy: 'Test',
        oldItems: [{ itemCode: 'A1', qty: 1, amount: 100 }], newItems: [{ itemCode: 'A1', qty: 1, amount: 100, serialNumber: 'SN1' }], brandByCode: new Map(),
    });
    assert.deepEqual(edit.serialConflicts, [{ serial: 'SN1', soNo: 'SO-1' }], 'the person editing must be told');
    assert.equal(edit.serialsChanged, false);
});
