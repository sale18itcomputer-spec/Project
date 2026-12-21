// Stock and serial numbers: nothing sold twice, nothing appearing or disappearing.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, ROOT } = require('./support/app');

test('serials typed with commas on an invoice are separate units', async () => {
    const { load } = startApp();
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
