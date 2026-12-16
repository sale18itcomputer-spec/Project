// A payment is the receipt, its journal entry and the invoice's status: all saved, or none.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, balance, unbalanced } = require('./support/app');

const year = new Date().getFullYear();
const start = (over = {}) => startApp({
    b2b_invoices: [{ 'Inv No': 'INV-1', 'Company Name': 'Alpha', Amount: 1000, Deposit: 200, Status: 'Processing', Currency: 'USD', ...over }],
    b2b_receipts: [{ 'RV No': `OR${year}-00009`, 'Inv No': 'INV-1', Amount: 200, Status: 'Issued', receipt_type: 'deposit' }],
    service_tickets: [{ ticket_no: 'T-1', status: 'In Progress' }, { ticket_no: 'T-2', status: 'In Progress' }],
    document_sequences: [{ prefix: `OR${year}-`, last_seq: 9 }],
});
const payment = (db, amount, over = {}) => ({
    ticket: crypto.randomUUID(), invoice: structuredClone(db.rows('b2b_invoices')[0]), date: '2026-12-10', createdBy: 'Test', isB2B: true, settles: amount >= 800,
    receipt: { 'Inv No': 'INV-1', Amount: amount, Status: 'Issued', 'Payment Method': 'ABA' }, ...over,
});
const state = db => JSON.stringify(db.tables);

test('a part payment saves the receipt and its entry, and leaves the invoice open', async () => {
    const { db, load } = start();
    const { recordPayment } = load('services/recordPayment');
    const result = await recordPayment(payment(db, 300, { bankAccount: '11200' }));
    assert.equal(result.rvNo, `OR${year}-00010`);
    assert.equal(result.receipt['RV No'], result.rvNo);
    assert.deepEqual([balance(db, '11200'), balance(db, '11900')], [300, -300]);
    assert.equal(db.rows('journal_entries')[0].reference, result.rvNo);
    assert.equal(db.rows('b2b_invoices')[0].Status, 'Processing');
    assert.deepEqual(unbalanced(db), []);
});

test('the last payment also completes the invoice and its service ticket', async () => {
    const { db, load } = start();
    const { SERVICE_REMARK_PREFIX } = load('utils/serviceInvoice');
    db.rows('b2b_invoices')[0].Remark = `${SERVICE_REMARK_PREFIX}T-1`;
    const result = await load('services/recordPayment').recordPayment(payment(db, 800));
    assert.deepEqual([result.completed, result.ticketNo], [true, 'T-1']);
    assert.equal(db.rows('b2b_invoices')[0].Status, 'Completed');
    assert.deepEqual(db.rows('service_tickets').map(t => t.status), ['Resolved', 'In Progress']);
});

test('if any part is refused, nothing is saved and no number is used', async () => {
    const { db, load } = start();
    const { recordPayment } = load('services/recordPayment');
    const before = state(db);
    await assert.rejects(recordPayment(payment(db, 900)), /overpaid/);
    const seenEarlier = payment(db, 800);
    seenEarlier.invoice.Status = 'Draft'; // another person changed it in the meantime
    await assert.rejects(recordPayment(seenEarlier), /changed/);
    assert.equal(state(db), before);
});

test('two people recording the same payment: the second is refused', async () => {
    const { db, load } = start();
    const { recordPayment } = load('services/recordPayment');
    const second = payment(db, 800);
    await recordPayment(payment(db, 800));
    await assert.rejects(recordPayment(second));
    assert.equal(db.rows('b2b_receipts').length, 2);
});

test('when the answer is lost, the payment is recorded exactly once', async () => {
    for (const moment of ['lost before', 'lost after']) {
        const { db, load } = start();
        db.failures.push({ table: 'save_all', op: moment, message: 'Failed to fetch' });
        const result = await load('services/recordPayment').recordPayment(payment(db, 300));
        assert.equal(result.rvNo, `OR${year}-00010`, moment);
        assert.equal(result.receipt['RV No'], result.rvNo);
        assert.equal(db.rows('b2b_receipts').length, 2, moment);
        assert.equal(db.rows('journal_entries').length, 1, moment);
    }
});

test('pressing Save again after the connection failed twice does not pay twice', async () => {
    const { db, load } = start();
    const { recordPayment } = load('services/recordPayment');
    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' }, { table: 'save_all', op: 'lost before', message: 'Failed to fetch' });
    const pay = payment(db, 300);
    await assert.rejects(recordPayment(pay), /cannot be saved twice/);
    await assert.rejects(recordPayment({ ...pay, receipt: { ...pay.receipt, Amount: 310 } }), /already saved/, 'the form was changed after it went through');
    assert.equal((await recordPayment(pay)).rvNo, `OR${year}-00010`);
    assert.equal(db.rows('b2b_receipts').length, 2);
});

test('a credit memo payment books no money and cannot overspend the memo', async () => {
    const { db, load } = start();
    const { recordPayment } = load('services/recordPayment');
    const credit = amount => payment(db, amount, { receipt: { 'Inv No': 'INV-1', Amount: amount, Status: 'Issued', 'Payment Method': 'Credit Memo', credit_memo_no: 'CM-1' }, creditMemo: { no: 'CM-1', total: 240 } });
    await recordPayment(credit(200));
    assert.equal(db.rows('journal_entries').length, 0);
    await assert.rejects(recordPayment(credit(50)), /has been used/);
    await recordPayment(credit(40));
    await assert.rejects(recordPayment({ ...credit(1), creditMemo: undefined }), /credit memo/i);
});

test('a receipt typed in the form is booked, and must name its invoice', async () => {
    const { db, load } = start();
    const { saveNewReceipt } = load('services/recordPayment');
    const form = over => ({
        ticket: crypto.randomUUID(), date: '2026-12-10', createdBy: 'Test', isB2B: true, invoices: structuredClone(db.rows('b2b_invoices')), receipts: structuredClone(db.rows('b2b_receipts')),
        receipt: { 'Inv No': 'INV-1', Amount: 800, Status: 'Issued', 'Payment Method': 'Cash', ...over },
    });
    await assert.rejects(saveNewReceipt(form({ 'Inv No': '' })), /Choose the invoice/);
    const draft = await saveNewReceipt(form({ Status: 'Draft' }));
    assert.equal(db.rows('journal_entries').length, 0, 'a draft is not booked');
    db.rows('b2b_receipts').find(r => r['RV No'] === draft.rvNo).Status = 'Cancelled';
    const issued = await saveNewReceipt(form());
    assert.equal(issued.completed, true);
    assert.equal(balance(db, '10100'), 800);
});

test('the new way books exactly what the old way booked', async () => {
    for (const method of ['Cash', 'Cheque', 'ABA', 'Bank Transfer', 'KHQR', 'Other']) {
        const old = startApp(), now = start();
        await old.load('services/accountingApi').autoPostReceiptJournal({ rvNo: `OR${year}-00010`, entryDate: '2026-12-10', amount: 333.33, paymentMethod: method, createdBy: 'Test' });
        await now.load('services/recordPayment').recordPayment(payment(now.db, 333.33, { receipt: { 'Inv No': 'INV-1', Amount: 333.33, Status: 'Issued', 'Payment Method': method } }));
        const view = db => [db.rows('journal_entries').map(({ id, created_at, ...e }) => e), db.rows('journal_entry_lines').map(l => [l.account_number, l.description, l.debit, l.credit])];
        assert.deepEqual(view(now.db), view(old.db), method);
    }
});
