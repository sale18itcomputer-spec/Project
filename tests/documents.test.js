// Numbers, receipts, dates and the labels carried between documents.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, ROOT } = require('./support/app');

const year = new Date().getFullYear();
const counter = last_seq => ({ document_sequences: [{ prefix: `OR${year}-`, last_seq }] });
const deposit = { invoice: { 'Company Name': 'Alpha', Taxable: 'VAT' }, invNo: 'TI-1', amount: 220, isB2B: true, createdBy: 'Test', date: '2026-12-01' };

test('a deposit gets one receipt, and the receipt posts no journal entry', async () => {
    const { db, load } = startApp(counter(87));
    const { createDepositReceipt } = load('services/depositReceipt');
    assert.equal((await createDepositReceipt(deposit))['RV No'], `OR${year}-00088`);
    assert.equal(await createDepositReceipt(deposit), null);
    assert.equal(db.rows('b2b_receipts').length, 1);
    assert.equal(db.rows('b2b_receipts')[0].receipt_type, 'deposit');
    assert.equal(db.rows('journal_entries').length, 0);
    assert.equal(db.rows('document_sequences')[0].last_seq, 88);
});

test('a receipt number is given back when the save fails', async () => {
    const { db, load } = startApp(counter(87));
    const { createDepositReceipt } = load('services/depositReceipt');
    db.failNext('b2b_receipts', 'insert');
    const quiet = console.error;
    console.error = () => {};
    await assert.rejects(createDepositReceipt(deposit), /simulated failure/).finally(() => { console.error = quiet; });
    assert.equal((await createDepositReceipt(deposit))['RV No'], `OR${year}-00088`);
});

test('a number that was used, or overtaken, is never given back', async () => {
    const { db, load } = startApp({ ...counter(88), receipts: [{ 'RV No': `OR${year}-00088` }] });
    const { releaseReceiptNoIfUnused } = load('services/api');
    await releaseReceiptNoIfUnused(`OR${year}-00088`); // it was saved after all
    await releaseReceiptNoIfUnused(`OR${year}-00087`); // someone has taken a later one
    assert.equal(db.rows('document_sequences')[0].last_seq, 88);
});

test('payment windows leave the receipt number to the save itself', () => {
    for (const name of ['QuickPaymentModal', 'ApplyCreditModal']) {
        const source = fs.readFileSync(path.join(ROOT, `components/modals/${name}.tsx`), 'utf8');
        assert.ok(!source.includes('next_document_seq'), name);
        assert.ok(!source.includes('generateReceiptNo'), name);
        assert.ok(source.indexOf('recordPayment({') > source.indexOf('const handleSubmit = async'), name);
    }
});

test('each invoice type has its own number series', async () => {
    const { generateInvNo } = startApp().load('services/api');
    assert.equal(await generateInvNo('VAT'), `TI${year}-00001`);
    assert.equal(await generateInvNo('NON-VAT'), `INV${year}-00001`);
    assert.equal(await generateInvNo('Commercial Invoice'), `YC${year}-00001`);
    assert.equal(await generateInvNo('VAT'), `TI${year}-00002`);
});

test('a new quotation is valid for 7 days, across month and year ends', () => {
    const { defaultQuoteValidity } = startApp().load('utils/time');
    assert.equal(defaultQuoteValidity('2026-12-28'), '2027-01-04');
    assert.equal(defaultQuoteValidity('2028-02-25'), '2028-03-03');
});

test('every date on screen looks like 18 Aug 2026', () => {
    const { formatDay, formatDisplayDate, formatDayShort } = startApp().load('utils/time');
    for (const saved of ['2026-08-18', '2026-08-18T00:00:00+00:00', '8/18/2026']) assert.equal(formatDisplayDate(saved), '18 Aug 2026', saved);
    assert.equal(formatDay(new Date('2026-09-01T00:00:00+07:00')), '1 Sep 2026');
    assert.equal(formatDayShort(new Date('2026-12-31T20:00:00Z')), '1 Jan', 'by the calendar in Cambodia');
    assert.equal(formatDisplayDate(''), null);

    // Screens must use these helpers: a hand-written day format is how the styles drifted apart.
    const screens = [];
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(f => {
        const full = path.join(dir, f.name);
        if (f.isDirectory()) return f.name === 'pdf' ? undefined : walk(full); // printed documents have their own layout
        if (f.name.endsWith('.tsx')) screens.push(full);
    });
    walk(path.join(ROOT, 'components')); walk(path.join(ROOT, 'app'));
    assert.ok(screens.length > 100);
    const own = screens.filter(f => [...fs.readFileSync(f, 'utf8').matchAll(/toLocaleDateString\(([^)]*)\)/g)]
        .some(([, args]) => !args.includes('en-CA') && !args.includes('options') && !args.includes('weekday') && (args === '' || /day:/.test(args))));
    const byHand = screens.filter(f => /getFullYear\(\)\}-\$\{p\(/.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual([...own, ...byHand].map(f => path.relative(ROOT, f)), []);
});

test('a duplicate linked to another record is no longer listed', async () => {
    const { load } = startApp({
        companies: [{ 'Company ID': 'C1', 'Company Name': 'Alpha' }, { 'Company ID': 'C2', 'Company Name': 'ALPHA', merged_into: 'C1' }],
        vendors: [{ id: 'V1' }],
    });
    const { readRecords } = load('services/api');
    assert.deepEqual((await readRecords('Company List', false)).map(c => c['Company ID']), ['C1']);
    assert.equal((await readRecords('Vendors', false)).length, 1);
});

test('payment terms are chosen from one list, on every form', () => {
    const { PAYMENT_TERMS, paymentTermOptions, brandOptions } = startApp().load('utils/standardLists');
    assert.deepEqual(paymentTermOptions('COD'), [...PAYMENT_TERMS]);
    assert.equal(paymentTermOptions('Credit 45days')[0], 'Credit 45days', "a customer's special term stays selectable");
    assert.deepEqual(brandOptions([{ Brand: 'MSI' }, { Brand: 'ASUS' }, { Brand: 'MSI ' }, { Brand: null }]), ['ASUS', 'MSI']);
    for (const dir of ['components/features/sales', 'components/features/sales/invoice', 'components/miniapp/forms']) {
        for (const f of fs.readdirSync(path.join(ROOT, dir)).filter(n => n.endsWith('.tsx'))) {
            assert.doesNotMatch(fs.readFileSync(path.join(ROOT, dir, f), 'utf8'), /<(FormInput|MobileInput)[^>\n]*Payment Term/, f);
        }
    }
});

test('a Commercial Invoice never turns into a NON-VAT one', () => {
    const { carryTaxType } = startApp().load('lib/docTaxType');
    assert.deepEqual(['VAT', 'Yes', 'Commercial Invoice', 'NON-VAT', undefined].map(carryTaxType), ['VAT', 'VAT', 'Commercial Invoice', 'NON-VAT', 'NON-VAT']);
});

test('the link columns reach the screens', () => {
    // Columns missing from these lists are dropped before any screen sees them.
    const { INVOICE_HEADERS, RECEIPT_HEADERS } = startApp().load('schemas');
    for (const c of ['Deposit', 'Due Date', 'deposit_finalized_by', 'finalized_from_deposit']) assert.ok(INVOICE_HEADERS.includes(c), c);
    for (const c of ['receipt_type', 'credit_memo_no', 'Status']) assert.ok(RECEIPT_HEADERS.includes(c), c);
});

test('a whole specification pasted into Model is noticed', () => {
    const { isModelNameTooLong } = startApp().load('utils/modelNameGuard');
    assert.ok(isModelNameTooLong('x'.repeat(120), ''));
    assert.ok(!isModelNameTooLong('ExpertBook B1', ''));
});
