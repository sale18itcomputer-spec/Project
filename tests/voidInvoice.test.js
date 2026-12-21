// Voiding an issued invoice: stock, serials, ledger and status together, and never when it is paid.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, balance, unbalanced, ROOT } = require('./support/app');

const start = async () => {
    const app = startApp({
        inventory: [{ id: 'lot', code: 'A1', model_name: 'Notebook', brand: 'ASUS', qty: 2, unit_price: 900, status: 'In Stock', tax_type: 'NON-VAT' }],
        serial_numbers: [{ id: 's1', serial_number: 'SN1', inventory_id: 'lot', stock_status: 'In Stock' }, { id: 's2', serial_number: 'SN2', inventory_id: 'lot', stock_status: 'In Stock' }],
    });
    const items = [{ id: '1', no: 1, itemCode: 'A1', modelName: 'Notebook', qty: 1, unitPrice: 1000, amount: 1000, serialNumber: 'SN1' }], brandByCode = new Map([['A1', 'ASUS']]);
    const { invNo } = await app.load('services/issueInvoice').issueInvoice({
        ticket: crypto.randomUUID(), items, draft: null, isService: false, isB2B: true, date: '2026-12-10', totals: { grandTotal: 1000, tax: 0 }, brandByCode, createdBy: 'Test',
        row: { 'Inv Date': '2026-12-10', 'SO No': 'SO-1', 'Company Name': 'Alpha', Amount: 1000, Taxable: 'NON-VAT', 'Tax Type': 'NON-VAT', Status: 'Processing', Currency: 'USD', ItemsJSON: items },
    });
    app.invNo = invNo;
    app.void = (over = {}) => app.load('services/voidInvoice').voidInvoice({ ticket: crypto.randomUUID(), invoice: structuredClone(app.db.rows('b2b_invoices')[0]), createdBy: 'Test', isB2B: true, brandByCode, ...over });
    app.pay = () => app.load('services/recordPayment').recordPayment({
        ticket: crypto.randomUUID(), invoice: structuredClone(app.db.rows('b2b_invoices')[0]), date: '2026-12-11', createdBy: 'Test', isB2B: true, settles: true, receipt: { 'Inv No': invNo, Amount: 1000, Status: 'Issued', 'Payment Method': 'ABA' },
    });
    return app;
};
const ACCOUNTS = ['11900', '40100', '50100', '12100'];

test('a void puts back stock, serial and ledger, and keeps the invoice', async () => {
    const app = await start(), { db } = app;
    await app.void();
    assert.deepEqual([db.rows('inventory')[0].qty, db.rows('serial_numbers').map(s => s.stock_status), db.rows('b2b_invoices')[0].Status], [2, ['In Stock', 'In Stock'], 'Cancel']);
    assert.deepEqual(ACCOUNTS.map(a => balance(db, a)), [0, 0, 0, 0]);
    assert.deepEqual(unbalanced(db), []);
    await assert.rejects(app.void(), /already cancelled/);
});

test('a paid invoice cannot be voided, and nothing moves', async () => {
    const app = await start(), { db } = app;
    const { rvNo } = await app.pay();
    const before = JSON.stringify(db.tables);
    await assert.rejects(app.void(), new RegExp(`has been paid: ${rvNo} \\(\\$1,000.00\\)`));
    assert.equal(JSON.stringify(db.tables), before);
    db.rows('b2b_receipts')[0].Status = 'Cancelled'; // the money was given back
    await app.void();
    assert.equal(db.rows('b2b_invoices')[0].Status, 'Cancel');
});

test('a void cancels later corrections too, also after an earlier void was undone', async () => {
    const app = await start(), { db } = app;
    const book = (source, lines) => {
        const e = db.add('journal_entries', { entry_number: `JE-9${db.rows('journal_entries').length}`, reference: app.invNo, source, is_posted: true, description: '' });
        lines.forEach(([account_number, debit, credit]) => db.add('journal_entry_lines', { journal_entry_id: e.id, account_number, debit, credit }));
    };
    const sale = [['11900', 1000, 0], ['40100', 0, 1000], ['50100', 900, 0], ['12100', 0, 900]], opposite = sale.map(([a, d, c]) => [a, c, d]);
    book('invoice-void', opposite); book('invoice-void', sale); // voided by mistake, then restored
    book('cogs_backfill', [['50100', 5, 0], ['12100', 0, 5]]);
    await app.void();
    assert.deepEqual(ACCOUNTS.map(a => balance(db, a)), [0, 0, 0, 0]);
});

test('a used credit note cannot be voided', async () => {
    const { voidProblem } = startApp().load('services/voidInvoice');
    assert.match(voidProblem('CM-1', 'Completed', [{ 'RV No': 'OR-1', 'Inv No': 'INV-1', credit_memo_no: 'CM-1', Amount: 216, Status: 'Issued' }]) ?? '', /used on INV-1/);
    assert.equal(voidProblem('INV-2', 'Processing', [{ 'RV No': 'OR-1', 'Inv No': 'INV-2', Amount: 5, Status: 'Cancelled' }, { 'RV No': 'OR-2', 'Inv No': 'INV-1', Amount: 5, Status: 'Issued' }]), null);
});

test('the status list cannot cancel, reopen or un-issue an invoice', () => {
    const { invoiceStatusChoices } = startApp().load('utils/docRules'), all = ['Draft', 'Processing', 'Completed', 'Cancel'];
    assert.deepEqual([undefined, 'Draft', 'Processing', 'Completed', 'Cancel'].map(s => invoiceStatusChoices(s, all).join()), [all.join(), all.join(), 'Processing,Completed', 'Processing,Completed', 'Cancel']);
    for (const file of ['components/features/sales/invoice/InvoiceCreator.tsx', 'components/miniapp/forms/MobileInvoiceForm.tsx']) assert.match(fs.readFileSync(path.join(ROOT, file), 'utf8'), /invoiceStatusChoices\(existingInvoice/, file);
    for (const file of ['sales/InvoiceDashboard', 'service/ServiceInvoiceDashboard']) assert.match(fs.readFileSync(path.join(ROOT, `components/dashboards/${file}.tsx`), 'utf8'), /await voidInvoice\(/, file);
});
