// Correcting a recorded payment: the wrong account, or a receipt that must be cancelled.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, balance, unbalanced, ROOT } = require('./support/app');

const start = async (receipt = {}) => {
    const app = startApp({
        b2b_invoices: [{ 'Inv No': 'INV-1', 'Company Name': 'Alpha', Amount: 1000, Status: 'Processing', Currency: 'USD' }],
        chart_of_accounts: ['10100', '11100', '11200', '11800'].map(account_number => ({ account_number, account_type: 'Bank' })).concat({ account_number: '11900', account_type: 'Accounts Receivable' }),
    });
    const { rvNo } = await app.load('services/recordPayment').recordPayment({
        ticket: crypto.randomUUID(), invoice: structuredClone(app.db.rows('b2b_invoices')[0]), date: '2026-12-11', createdBy: 'Test', isB2B: true, settles: true, bankAccount: '11200',
        receipt: { 'Inv No': 'INV-1', Amount: 1000, Status: 'Issued', 'Payment Method': 'Bank Transfer', ...receipt },
    });
    const service = app.load('services/correctReceipt');
    return Object.assign(app, {
        rvNo, row: () => app.db.rows('b2b_receipts')[0], service,
        change: (account, over = {}) => service.changeReceiptAccount({ ticket: crypto.randomUUID(), rvNo, account, isB2B: true, ...over }),
        cancel: (over = {}) => service.cancelReceipt({ ticket: crypto.randomUUID(), rvNo, reason: 'Recorded twice', date: '2026-12-21', createdBy: 'Test', isB2B: true, ...over }),
        owed: () => app.load('utils/collection').computeInvoiceAR(app.db.rows('b2b_invoices')[0], app.db.rows('b2b_receipts')).outstanding,
    });
};

test('changing the account moves the money in the same entry and touches nothing else', async () => {
    const app = await start(), { db } = app, number = db.rows('journal_entries')[0].entry_number, invoice = JSON.stringify(db.rows('b2b_invoices'));
    await app.change('10100');
    assert.deepEqual(['11200', '10100', '11900'].map(a => balance(db, a)), [0, 1000, -1000]);
    assert.deepEqual([db.rows('journal_entries').length, db.rows('journal_entries')[0].entry_number, db.rows('journal_entries')[0].is_posted], [1, number, true]);
    assert.deepEqual([app.row()['Payment Method'], app.row().Status, app.owed()], ['Cash', 'Issued', 0]);
    assert.equal(JSON.stringify(db.rows('b2b_invoices')), invoice);
    await app.change('11100');
    assert.deepEqual([app.row()['Payment Method'], balance(db, '11100')], ['Bank Transfer', 1000]);
    await assert.rejects(app.change('11100'), /already in 11100/);
    assert.deepEqual(unbalanced(db), []);
});

test('cancelling a receipt reverses its entry and opens the invoice again', async () => {
    const app = await start(), { db } = app;
    await assert.rejects(app.cancel({ reason: ' ' }), /why/);
    await assert.rejects(app.cancel({ date: '2026-12-01' }), /before the payment/);
    await app.cancel();
    assert.deepEqual(['11200', '11900'].map(a => balance(db, a)), [0, 0]);
    assert.deepEqual([app.row().Status, app.owed(), db.rows('journal_entries').map(e => e.reference)], ['Cancelled', 1000, [app.rvNo, `${app.rvNo}-CANCEL`]]);
    assert.match(app.row().Remark, /Recorded twice/);
    await assert.rejects(app.cancel(), /is cancelled and cannot be changed/);
    await app.load('services/voidInvoice').voidInvoice({ ticket: crypto.randomUUID(), invoice: { 'Inv No': 'INV-1' }, createdBy: 'Test', isB2B: true, brandByCode: new Map() });
    assert.equal(db.rows('b2b_invoices')[0].Status, 'Cancel', 'the invoice can be voided now');
});

test('a lost answer or a second press corrects once', async () => {
    const app = await start(), { db } = app;
    db.failures.push({ table: 'save_all', op: 'lost after', message: 'Failed to fetch' });
    await app.cancel();
    assert.deepEqual([db.rows('journal_entries').length, balance(db, '11200')], [2, 0]);
});

test('what cannot be corrected here is refused, and nothing changes', async () => {
    const app = await start(), { db } = app, line = db.rows('journal_entry_lines')[0];
    const refused = async (run, message) => { const before = JSON.stringify(db.tables); await assert.rejects(run, message); assert.equal(JSON.stringify(db.tables), before); };
    line.debit = 600; db.add('journal_entry_lines', { journal_entry_id: line.journal_entry_id, account_number: '10100', debit: 400, credit: 0 });
    await refused(app.change('11100'), /not received in one single account/);
    db.rows('journal_entries')[0].is_posted = false;
    await refused(app.cancel(), /is unposted/);
    Object.assign(app.row(), { receipt_type: 'deposit' });
    Object.assign(db.rows('journal_entries')[0], { is_posted: true, source: 'deposit_receipt', reference: 'INV-1' });
    await refused(app.cancel(), /is the deposit of INV-1/);
});

test('the account of a deposit can be changed; a later transfer of the money is pointed out', async () => {
    const app = await start(), { db } = app;
    Object.assign(app.row(), { receipt_type: 'deposit' });
    Object.assign(db.rows('journal_entries')[0], { source: 'deposit_receipt', reference: 'INV-1' });
    const transfer = db.add('journal_entries', { entry_number: 'JE-0009', source: 'manual', is_posted: true, description: 'Payment from Alpha INV-1' });
    db.add('journal_entry_lines', { journal_entry_id: transfer.id, account_number: '11200', debit: 0, credit: 1000 });
    assert.deepEqual((await app.service.readRecordedPayment(app.rvNo, true)).movedOn.map(m => m.entry_number), ['JE-0009']);
    await app.change('11100');
    assert.equal(balance(db, '11100'), 1000);
});

test('a used credit memo can be given back, but has no account', async () => {
    const app = await start(), { db } = app;
    Object.assign(app.row(), { 'Payment Method': 'Credit Memo', credit_memo_no: 'CM-1' });
    await assert.rejects(app.change('11100'), /no money was received/);
    await app.cancel();
    assert.deepEqual([app.row().Status, db.rows('journal_entries').length], ['Cancelled', 1]);
});

test('the mobile form cannot change what an issued receipt says about money', () => {
    const form = fs.readFileSync(path.join(ROOT, 'components/miniapp/forms/MobileReceiptForm.tsx'), 'utf8');
    assert.match(form, /'Amount', 'Currency', 'Payment Method', 'Status', 'ItemsJSON'\] as const\)/);
    assert.match(form, /STATUS_OPTIONS\.filter\(o => o !== 'Cancelled'\)/);
});
