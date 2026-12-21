// Journal entries: balanced, posted once, and refused when something does not match.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, balance, unbalanced } = require('./support/app');

const by = { createdBy: 'Test', entryDate: '2026-12-01' };
const sale = { ...by, invNo: 'TI-1', grandTotal: 1100, taxAmount: 100, isVAT: true, brandAmounts: [{ brand: 'ASUS', subtotal: 1000 }], costItems: [{ brand: 'ASUS', qty: 2, unit_price: 400 }] };

test('an invoice entry is balanced and saving again does not post it twice', async () => {
    const { db, load } = startApp();
    const { autoPostInvoiceJournal } = load('services/accountingApi');
    assert.equal(await autoPostInvoiceJournal(sale), true);
    assert.equal(await autoPostInvoiceJournal(sale), false);
    assert.equal(db.rows('journal_entries').length, 1);
    assert.deepEqual(unbalanced(db), []);
    assert.deepEqual(['11900', '40100', '23000', '50100', '12100'].map(a => balance(db, a)), [1100, -1000, -100, 800, -800]);
});

test('an entry already using the invoice number with another amount stops the post', async () => {
    const { db, load } = startApp();
    const { autoPostInvoiceJournal, autoPostReceiptJournal } = load('services/accountingApi');
    await autoPostInvoiceJournal(sale);
    await assert.rejects(autoPostInvoiceJournal({ ...sale, grandTotal: 33600, taxAmount: 0, brandAmounts: [{ brand: 'ASUS', subtotal: 33600 }] }), /doesn't match/);
    const pay = { ...by, rvNo: 'OR-1', amount: 500, paymentMethod: 'ABA' };
    await autoPostReceiptJournal(pay);
    await autoPostReceiptJournal(pay);
    assert.equal(db.rows('journal_entries').length, 2);
    await assert.rejects(autoPostReceiptJournal({ ...pay, amount: 900 }), /doesn't match/);
});

test('deposit, invoice and payment together leave nothing owed and no deposit held', async () => {
    const { db, load } = startApp();
    const { autoPostDepositReceiptJournal, autoPostInvoiceJournal, autoPostReceiptJournal } = load('services/accountingApi');
    const deposit = { ...by, invNo: 'TI-1', depositAmount: 220 };
    await autoPostDepositReceiptJournal(deposit);
    await autoPostDepositReceiptJournal(deposit);
    await autoPostInvoiceJournal({ ...sale, depositAmount: 220 });
    assert.equal(balance(db, '11900'), 880);
    await autoPostReceiptJournal({ ...by, rvNo: 'OR-2', amount: 880, paymentMethod: 'ABA' });
    assert.deepEqual(['11900', '25000', '11100', '23000'].map(a => balance(db, a)), [0, 0, 1100, -100]);
    assert.deepEqual(unbalanced(db), []);
});

test('cashback is booked as a discount and the entry still balances', async () => {
    const { db, load } = startApp();
    await load('services/accountingApi').autoPostInvoiceJournal({ ...by, invNo: 'INV-1', grandTotal: 950, taxAmount: 0, isVAT: false, cashbackTotal: -50, brandAmounts: [{ brand: 'MSI', subtotal: 1000 }] });
    assert.equal(balance(db, '41100'), 50);
    assert.deepEqual(unbalanced(db), []);
});

test('a free item still appears in the entry, at $0.00', async () => {
    const { db, load } = startApp();
    await load('services/accountingApi').autoPostInvoiceJournal({ ...sale, costItems: [...sale.costItems, { brand: 'ASUS', qty: 1, unit_price: 0, label: 'Mousepad' }] });
    assert.equal(db.rows('journal_entry_lines').filter(l => /Mousepad ×1 @ \$0\.00/.test(l.description)).length, 2);
    assert.deepEqual(unbalanced(db), []);
});

test('an unbalanced entry is refused', async () => {
    const { db, load } = startApp();
    const { createJournalEntry } = load('services/accountingApi');
    await assert.rejects(createJournalEntry({ entry_number: 'JE-1', is_posted: true }, [{ account_number: '11100', debit: 100, credit: 0 }, { account_number: '11900', debit: 0, credit: 99 }]), /not balanced/);
    assert.equal(db.rows('journal_entries').length, 0);
});

test('a posted entry cannot be edited or deleted', async () => {
    const { db, load } = startApp({ journal_entries: [{ id: 'je', entry_number: 'JE-0001', is_posted: true }] });
    const { updateJournalEntry, deleteJournalEntry } = load('services/accountingApi');
    await assert.rejects(updateJournalEntry('je', {}, []), /posted/);
    await assert.rejects(deleteJournalEntry('je'), /posted/);
    assert.equal(db.rows('journal_entries').length, 1);
});

const bill = { id: 'b1', bill_number: 'BILL-1', status: 'draft', bill_date: '2026-12-01', vendor_name: 'Vendor', description: 'Stock', vendor_reference: 'V-77', po_reference: null };
const billLine = { bill_id: 'b1', account_number: '12100', amount: 600, description: 'Notebook' };

test('a bill posts once, even if its status was changed back by hand', async () => {
    const { db, load } = startApp({ bills: [bill], bill_lines: [billLine] });
    const { postBill } = load('services/billsApi');
    await postBill(crypto.randomUUID(), 'b1', 'Test');
    db.rows('bills')[0].status = 'draft';
    await assert.rejects(postBill(crypto.randomUUID(), 'b1', 'Test'), /already has a journal entry/);
    assert.equal(db.rows('journal_entries').length, 1);
    assert.equal(balance(db, '20000'), -600);
    assert.equal(db.rows('journal_entries')[0].reference, 'BILL-1', 'the vendor number must never become the reference');
});

test('a bill for a purchase order that is already booked does not book it again', async () => {
    const { db, load } = startApp({ bills: [{ ...bill, po_reference: 'PO-1' }], bill_lines: [billLine] });
    await load('services/accountingApi').autoPostPurchaseOrderJournal({ ...by, poNumber: 'PO-1', items: [{ brand: 'ASUS', qty: 1, unit_price: 600 }] });
    await load('services/billsApi').postBill(crypto.randomUUID(), 'b1', 'Test');
    assert.equal(db.rows('journal_entries').length, 1);
});

test('the ledger loads every line when there are far more entries than fit in one request', async () => {
    const ids = Array.from({ length: 900 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const { load } = startApp({
        journal_entries: ids.map((id, i) => ({ id, entry_number: `JE-${i}`, entry_date: '2026-12-01', is_posted: true })),
        journal_entry_lines: ids.flatMap(id => [{ journal_entry_id: id, debit: 1, credit: 0 }, { journal_entry_id: id, debit: 0, credit: 1 }]),
    });
    const entries = await load('services/accountingApi').fetchJournalEntries();
    assert.equal(entries.reduce((s, e) => s + e.lines.length, 0), 1800);
});

test('one failed batch stops the report instead of giving a partial total', async () => {
    const { selectInChunks } = startApp().load('lib/inChunks');
    let batch = 0;
    await assert.rejects(selectInChunks(['a', 'b', 'c'], async () => (++batch === 2 ? { data: null, error: { message: 'dropped' } } : { data: [1], error: null }), 1), /dropped/);
});

test('voiding an invoice returns its stock and serials and cancels its entry out', async () => {
    const { db, load } = startApp({
        inventory: [{ id: 'lot', code: 'A1', qty: 0, status: 'Out of Stock' }],
        serial_numbers: [{ serial_number: 'SN1', stock_status: 'Sold', so_no: 'SO-1' }, { serial_number: 'SN2', stock_status: 'Sold', so_no: 'SO-1' }],
    });
    await load('services/accountingApi').autoPostInvoiceJournal(sale);
    db.add('invoices', { 'Inv No': 'TI-1', 'Inv Date': '2026-12-02', 'SO No': 'SO-1', Status: 'Completed', Amount: 1100, ItemsJSON: [{ itemCode: 'A1', qty: 2, amount: 1000, serialNumber: 'SN1, SN2' }] });
    await load('services/voidInvoice').voidInvoice({ ticket: crypto.randomUUID(), invoice: { 'Inv No': 'TI-1' }, createdBy: 'Test', isB2B: false, brandByCode: new Map([['A1', 'ASUS']]) });
    assert.equal(db.rows('invoices')[0].Status, 'Cancel');
    assert.equal(db.rows('inventory')[0].qty, 2);
    assert.deepEqual(db.rows('serial_numbers').map(s => s.stock_status), ['In Stock', 'In Stock']);
    for (const account of ['11900', '40100', '23000', '50100', '12100']) assert.equal(balance(db, account), 0, account);
});

// Deposits are booked whole today; older ones split their VAT out. Both must end the same.
const whole = [['11100', 220, 0], ['25000', 0, 220]];
const split = [['11100', 220, 0], ['25000', 0, 200], ['23000', 0, 20]];
const notebook = { itemCode: 'A1', modelName: 'Notebook', qty: 1, amount: 1000 };

function depositInvoice(items, depositLines) {
    const { db, load } = startApp({
        inventory: [{ code: 'A1', brand: 'ASUS', qty: 1, unit_price: 800, status: 'In Stock', tax_type: 'VAT' }],
        invoices: [{ 'Inv No': 'TI-1', Deposit: 220, Taxable: 'VAT' }],
        document_sequences: [{ prefix: `TI${new Date().getFullYear()}-`, last_seq: 1 }],
        journal_entries: depositLines.length ? [{ id: 'dep', entry_number: 'JE-0001', reference: 'TI-1', source: 'deposit_receipt', is_posted: true }] : [],
        journal_entry_lines: depositLines.map(([account_number, debit, credit]) => ({ journal_entry_id: 'dep', account_number, debit, credit })),
    });
    const finalise = () => load('services/finalizeDepositInvoice').finalizeDepositInvoice({
        depositInvoice: structuredClone(db.rows('invoices')[0]), items, createdBy: 'Test', brandByCode: new Map([['A1', 'ASUS']]),
    });
    return { db, finalise };
}

test('a finalised VAT deposit declares all the VAT once and leaves no deposit held', async () => {
    for (const [lines, vatOnFinal] of [[whole, 100], [split, 80]]) {
        const { db, finalise } = depositInvoice([notebook], lines);
        const { finalInvNo, balanceDue } = await finalise();
        assert.equal(balanceDue, 880);
        assert.deepEqual(['11900', '25000', '23000', '40100'].map(a => balance(db, a)), [880, 0, -100, -1000]);
        const entry = db.rows('journal_entries').find(e => e.reference === finalInvNo);
        assert.equal(db.rows('journal_entry_lines').find(l => l.journal_entry_id === entry.id && l.account_number === '23000').credit, vatOnFinal);
        assert.deepEqual(unbalanced(db), []);
        assert.equal(db.rows('invoices')[0].deposit_finalized_by, finalInvNo);
    }
});

test('a finalised invoice with cashback still balances', async () => {
    const { db, finalise } = depositInvoice([notebook, { isPromotion: true, qty: 0, amount: -50 }], whole);
    await finalise();
    assert.deepEqual(['11900', '41100', '25000', '23000', '40100'].map(a => balance(db, a)), [825, 50, 0, -95, -1000]);
    assert.deepEqual(unbalanced(db), []);
});

test('a deposit never booked, or booked for another amount, stops before anything is written', async () => {
    for (const lines of [[], [['11100', 100, 0], ['25000', 0, 100]]]) {
        const { db, finalise } = depositInvoice([notebook], lines);
        await assert.rejects(finalise(), /Nothing was changed/);
        assert.equal(db.rows('invoices').length, 1);
        assert.equal(db.rows('inventory')[0].qty, 1);
        assert.equal(db.rows('document_sequences')[0].last_seq, 1, 'no invoice number is used up');
    }
});
