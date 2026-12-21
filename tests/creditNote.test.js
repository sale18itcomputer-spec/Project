// A customer pays less than the invoice because of a credit note, which the supplier may refund.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, balance, unbalanced } = require('./support/app');

const year = new Date().getFullYear();
const start = (over = {}) => {
    const app = startApp({
        b2b_invoices: [{ 'Inv No': 'INV-1', 'Company Name': 'Alpha', Amount: 1100, Status: 'Processing', Currency: 'USD', Taxable: 'NON-VAT', ...over }],
        journal_entries: [{ id: 'sale', entry_number: 'JE-0001', reference: 'INV-1', source: 'invoice', is_posted: true, description: '' }],
        journal_entry_lines: [{ journal_entry_id: 'sale', account_number: '11900', debit: 1100, credit: 0 }, { journal_entry_id: 'sale', account_number: '40100', debit: 0, credit: 1100 }],
        document_sequences: [{ prefix: 'BILL-', last_seq: 76 }],
    });
    app.credit = (amount, more = {}) => ({
        ticket: crypto.randomUUID(), invoice: structuredClone(app.db.rows('b2b_invoices')[0]), date: '2026-12-21', settles: true, createdBy: 'Test', isB2B: true, reason: 'Price protection',
        receipt: { 'Inv No': 'INV-1', 'Company Name': 'Alpha', Amount: amount, Status: 'Issued' }, ...more,
    });
    return app;
};
const outstanding = ({ db, load }) => load('utils/collection').computeInvoiceAR(db.rows('b2b_invoices')[0], db.rows('b2b_receipts')).outstanding;

test('a credit note refunded by the supplier settles the invoice and costs us nothing', async () => {
    const app = start(), { db, load, credit } = app;
    await load('services/recordPayment').recordPayment({ ...credit(900, { settles: false }), receipt: { 'Inv No': 'INV-1', Amount: 900, Status: 'Issued', 'Payment Method': 'ABA' } });
    const done = await load('services/creditNote').recordCreditNote(credit(200, { supplier: { name: 'Vendor', reference: 'CN-9' } }));
    assert.deepEqual([done.memoNo, done.rvNo, done.billNo, done.completed], [`CM${year}-00001`, `OR${year}-00002`, 'BILL-0077', true]);
    assert.equal(outstanding(app), 0);
    assert.deepEqual([balance(db, '11900'), balance(db, '11100'), balance(db, '41100'), balance(db, '70200'), balance(db, '20000')], [0, 900, 200, -200, 200]);
    const [bill] = db.rows('bills');
    assert.deepEqual([bill.total_amount, bill.status, bill.vendor_reference], [-200, 'posted', 'CN-9']);
    assert.ok(db.rows('journal_entry_lines').every(l => l.debit >= 0 && l.credit >= 0), 'no negative amounts in the ledger');
    const invoiced = db.rows('b2b_invoices').reduce((s, i) => s + i.Amount, 0);
    assert.equal(invoiced, -(balance(db, '40100') + balance(db, '41100')), 'invoices and ledger show the same revenue');

    const { creditStanding } = load('utils/creditMemo'), memo = db.rows('b2b_invoices')[1];
    assert.equal(creditStanding(memo, db.rows('b2b_receipts')).remaining, 0, 'the credit is used up');

    await load('services/billsApi').markBillPaid(crypto.randomUUID(), bill.id, { paymentDate: '2026-12-22', paymentMethod: 'ABA', createdBy: 'Test' });
    assert.deepEqual([balance(db, '20000'), balance(db, '11100')], [0, 1100], 'the refund arrives in the bank');
    assert.deepEqual(unbalanced(db), []);
});

test('our own discount books no supplier credit, and VAT is given back with it', async () => {
    const { db, load, credit } = start({ Taxable: 'VAT' });
    await load('services/creditNote').recordCreditNote(credit(110, { settles: false }));
    assert.deepEqual(['41100', '23000', '11900'].map(a => balance(db, a)), [100, 10, 990]);
    assert.deepEqual([db.rows('bills').length, db.rows('b2b_invoices')[0].Status], [0, 'Processing']);
});

test('a credit note higher than what is owed saves nothing, and a lost answer saves one', async () => {
    const app = start(), { db, load, credit } = app, { recordCreditNote } = load('services/creditNote');
    const before = JSON.stringify(db.tables);
    await assert.rejects(recordCreditNote(credit(1200, { supplier: { name: 'Vendor' } })), /overpaid/);
    assert.equal(JSON.stringify(db.tables), before);
    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' });
    await recordCreditNote(credit(100, { supplier: { name: 'Vendor' }, settles: false }));
    assert.deepEqual([db.rows('b2b_receipts').length, db.rows('bills').length, outstanding(app)], [1, 1, 1000]);
});
