// What customers owe, what was collected, and what the dashboard calls revenue.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('./support/app');

const { load } = startApp();
const { computeInvoiceAR, computeCollectionRows, totalOutstanding, paidInRange } = load('utils/collection');
const { isRevenueInvoice, revenueByBrand, revenueByCustomer, isPipelineWon, isPipelineClosed } = load('utils/dashboardMetrics');
const { loadedLineAmount } = load('utils/docRules');
const { creditStanding, openCreditMemos } = load('utils/creditMemo');

const today = new Date(2026, 11, 15);
const invoice = (over = {}) => ({ 'Inv No': 'INV-1', 'Company Name': 'Alpha Co., Ltd.', 'Inv Date': '12/01/2026', 'Payment Term': 'Net 30', Amount: 10000, Deposit: 0, Status: 'Processing', ...over });
const receipt = (over = {}) => ({ 'RV No': 'OR-1', 'Inv No': 'INV-1', 'RV Date': '2026-12-10T00:00:00+00:00', Amount: 0, Status: 'Issued', 'Payment Method': 'ABA', ...over });

test('a deposit is taken off the balance once, with or without its receipt', () => {
    const inv = invoice({ Deposit: 1000 });
    assert.equal(computeInvoiceAR(inv, [], today).outstanding, 9000);
    assert.equal(computeInvoiceAR(inv, [receipt({ Amount: 1000, receipt_type: 'deposit' })], today).outstanding, 9000);
});

test('payments after the deposit come off the balance, cancelled receipts do not', () => {
    const receipts = [
        receipt({ Amount: 1000, receipt_type: 'deposit' }),
        receipt({ 'RV No': 'OR-2', Amount: 4000 }),
        receipt({ 'RV No': 'OR-3', Amount: 5000, Status: 'Cancelled' }),
        receipt({ 'RV No': 'OR-4', 'Inv No': 'INV-2', Amount: 700 }),
    ];
    const ar = computeInvoiceAR(invoice({ Deposit: 1000 }), receipts, today);
    assert.equal(ar.outstanding, 5000);
    assert.equal(ar.collectionStatus, 'Partial');
});

test('a deposit invoice and its final invoice are not both owed', () => {
    const rows = computeCollectionRows([
        invoice({ 'Inv No': 'TI-2', Deposit: 2000, deposit_finalized_by: 'TI-4' }),
        invoice({ 'Inv No': 'TI-4', Deposit: 2000 }),
    ], [], today);
    assert.equal(totalOutstanding(rows), 8000);
});

test('cancelled and draft invoices owe nothing', () => {
    assert.equal(computeInvoiceAR(invoice({ Status: 'Cancel' }), [], today).outstanding, 0);
    assert.equal(computeCollectionRows([invoice({ Status: 'Draft' })], [], today).length, 0);
});

test('the due date saved on the invoice decides whether it is overdue', () => {
    const ar = computeInvoiceAR(invoice({ 'Payment Term': '', 'Due Date': '2026-12-31' }), [], today);
    assert.equal(ar.collectionStatus, 'Pending');
    assert.equal(computeInvoiceAR(invoice({ 'Due Date': '2026-12-14' }), [], today).collectionStatus, 'Overdue');
});

test('credit that counts from delivery is not overdue before the goods arrive', () => {
    const time = load('utils/time');
    const waiting = invoice({ 'Payment Term': 'Credit 14days after delivery', 'Due Date': null, Deposit: 2000 });
    const before = computeInvoiceAR(waiting, [], new Date(2027, 5, 1));
    assert.equal(before.collectionStatus, 'Pending');
    assert.equal(before.dueDate, null);
    assert.equal(before.outstanding, 8000, 'the money is still owed');
    assert.equal(time.calcDueDate('2026-12-01', waiting['Payment Term']), '');
    assert.equal(time.dueDateForTerm('2026-12-01', waiting['Payment Term']), '', 'choosing the term clears the old due date');

    const due = time.dueDateFromDelivery('2026-12-28', waiting['Payment Term']);
    assert.equal(due, '2027-01-11');
    const delivered = { ...waiting, 'Due Date': due };
    assert.equal(computeInvoiceAR(delivered, [], new Date(2027, 0, 11)).collectionStatus, 'Pending');
    assert.equal(computeInvoiceAR(delivered, [], new Date(2027, 0, 12)).collectionStatus, 'Overdue');
    for (const term of ['Credit 14days', 'COD', 'Cash on delivery', '', undefined]) assert.equal(time.isDueAfterDelivery(term), false, String(term));
});

test('days overdue are counted in whole days from the saved due date', () => {
    const days = due => computeInvoiceAR(invoice({ 'Due Date': `${due}T00:00:00+00:00` }), [], today).daysPastDue; // as the database sends it
    assert.deepEqual(['2026-12-12', '2026-12-14', '2026-12-15', '2026-12-16'].map(days), [3, 1, 0, -1]);
    assert.equal(computeInvoiceAR(invoice({ 'Due Date': '2026-12-14T00:00:00+00:00' }), [], today).collectionStatus, 'Overdue');
});

test('a 14-day credit from 1 December is due on 15 December, in any time zone', () => {
    const { calcDueDate } = load('utils/time');
    assert.equal(calcDueDate('2026-12-01', 'Credit 14days'), '2026-12-15');
    assert.equal(calcDueDate('2026-12-20', 'Net 30'), '2027-01-19');
});

test('"Collected" counts receipts whose date carries a time, and not credit memos', () => {
    const rows = computeCollectionRows([invoice()], [
        receipt({ Amount: 4000 }),
        receipt({ 'RV No': 'OR-2', Amount: 300, 'Payment Method': 'Credit Memo', credit_memo_no: 'CM-1' }),
    ], today);
    assert.equal(paidInRange(rows, new Date(2026, 11, 1), new Date(2026, 11, 31, 23, 59)), 4000);
});

test('a credit memo can only be used up to its value, and a cancelled use gives it back', () => {
    const memo = invoice({ 'Inv No': 'CM-1', Amount: -500, Status: 'Completed' });
    const used = receipt({ Amount: 200, credit_memo_no: 'CM-1' });
    assert.equal(creditStanding(memo, [used]).remaining, 300);
    assert.equal(creditStanding(memo, [{ ...used, Status: 'Cancelled' }]).remaining, 500);
    assert.equal(openCreditMemos([memo], [receipt({ Amount: 500, credit_memo_no: 'CM-1' })]).length, 0);
});

test('revenue counts a finalised deposit sale once and skips drafts and voids', () => {
    const list = [
        invoice({ 'Inv No': 'TI-2', deposit_finalized_by: 'TI-4' }), invoice({ 'Inv No': 'TI-4' }),
        invoice({ 'Inv No': 'TI-5', Status: 'Draft' }), invoice({ 'Inv No': 'TI-6', Status: 'Cancel' }),
    ];
    assert.deepEqual(list.filter(isRevenueInvoice).map(i => i['Inv No']), ['TI-4']);
});

test('brands and customers each add up to exactly the same revenue', () => {
    const line = (itemCode, amount, more) => ({ itemCode, amount, qty: 1, ...more });
    const list = [
        invoice({ Amount: 1078.33, ItemsJSON: [line('A1', 600), line('L1', 400), line('promo', -20, { isPromotion: true }), line('VAT Out', 98.33)] }),
        invoice({ 'Company Name': 'ALPHA CO.,LTD', Amount: 333.33, ItemsJSON: JSON.stringify([line('A1', 100), line('L1', 100), line('X9', 100)]) }),
        invoice({ 'Company Name': 'Beta', Amount: -50, ItemsJSON: [] }),
    ];
    const total = rows => Math.round(rows.reduce((s, r) => s + r.value, 0) * 100) / 100;
    const brands = revenueByBrand(list, { a1: 'ASUS', l1: 'Lenovo' });
    assert.equal(total(brands), 1361.66);
    assert.equal(total(revenueByCustomer(list)), 1361.66);
    assert.ok(!brands.some(b => /vat|promo/i.test(b.name)));
    assert.equal(revenueByCustomer(list).length, 2, 'two spellings of one customer are one customer');
});

test('both spellings of a won pipeline count as won', () => {
    for (const status of ['Closure (Win)', 'Close (Win)', 'close (win)']) assert.ok(isPipelineWon(status) && isPipelineClosed(status), status);
    assert.ok(isPipelineClosed('Close (Lose)') && !isPipelineWon('Close (Lose)'));
    assert.ok(!isPipelineClosed('Quotation'));
});

test('opening a document keeps its cashback and recalculates normal lines', () => {
    assert.equal(loadedLineAmount({ isPromotion: true, amount: '-120.50' }, 0), -120.5);
    assert.equal(loadedLineAmount({ amount: 999 }, 250), 250);
});
