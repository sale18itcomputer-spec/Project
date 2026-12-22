// What is typed in is complete and written one way; what is shown looks the same on every page.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, sourceOf, ROOT } = require('./support/app');

const read = sourceOf;
const files = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(`${dir}/${f.name}`) : f.name.endsWith('.tsx') ? [`${dir}/${f.name}`] : []);
const rules = () => startApp().load('lib/purchaseOrderRules');
const goods = (over = {}) => ({ line_number: 1, item_number: 'A1', model_name: 'Notebook', category: 'Laptops & Notebooks', qty: 2, unit_price: 500, warranty_months: 24, serial_number: 'SN1\nSN2', ...over });

test('no order is given a sample address, and old ones show the real one', () => {
    const { shipToOf, COMPANY_SHIP_TO } = rules();
    for (const sample of ['Limperial Co., Ltd.\nNo. 123, St. 456, Phnom Penh, Cambodia', 'No. 123, St. 456, Phnom Penh, Cambodia', '', null, undefined]) assert.equal(shipToOf(sample), COMPANY_SHIP_TO);
    assert.equal(shipToOf('Warehouse 2'), 'Warehouse 2');
    for (const form of ['components/windows/content/PurchaseOrderWindowContent.tsx', 'components/miniapp/forms/MobilePurchaseOrderForm.tsx']) {
        assert.doesNotMatch(read(form), /St\. ?456/, form);
        assert.match(read(form), /purchaseOrderProblem\((formData|doc), existingPO\?\.status\)/, form);
        assert.match(read(form), /tax_type: 'NON-VAT'/, form);
    }
});

test('a new order needs a payment term and sensible dates; a completed one can always be saved', () => {
    const { purchaseOrderProblem } = rules();
    const po = { order_date: '2026-12-10', payment_term: 'COD', delivery_date: '2026-12-12' };
    assert.equal(purchaseOrderProblem(po), null);
    assert.equal(purchaseOrderProblem({ ...po, delivery_date: '' }), null);
    assert.match(purchaseOrderProblem({ ...po, payment_term: '' }), /payment term/);
    assert.match(purchaseOrderProblem({ ...po, delivery_date: '2026-12-09' }), /before the order date/);
    assert.match(purchaseOrderProblem({ ...po, order_date: '' }), /order date/);
    assert.equal(purchaseOrderProblem({ order_date: '2026-03-12', delivery_date: '2026-02-12' }, 'Completed'), null);
});

test('the form points at what is missing, and says nothing about a complete order', () => {
    const { purchaseOrderWarnings } = rules();
    const list = [{ Code: 'A1' }], po = { order_date: '2026-12-10', status: 'Completed' };
    assert.deepEqual(purchaseOrderWarnings(po, [goods(), { is_promotion: true, description: 'Cashback', qty: 1, unit_price: -5 }], list), []);
    const found = purchaseOrderWarnings(po, [goods({ serial_number: 'SN1' }), goods({ model_name: 'Mouse', category: 'Accessories', item_number: 'ZZ', serial_number: '', warranty_months: null, unit_price: 0 }), goods({ model_name: 'Screen', category: 'Monitors & Displays', serial_number: '' })], list);
    assert.deepEqual(found, ['Notebook: 1 serial number for 2 units.', 'No serial numbers: Screen.', 'No warranty: Mouse.', 'Item code not in the pricelist: ZZ.'.replace('ZZ', 'Mouse'), 'Price is 0: Mouse.']);
    assert.deepEqual(purchaseOrderWarnings(po, [goods({ warranty_months: 0 })], []), [], 'no warranty at all is an answer too');
});

test('a duplicate is a clean draft: no serial numbers, no names or dates of the first order', () => {
    const { duplicateOrder } = rules();
    const { header, items } = duplicateOrder({ id: 'x', po_number: 'PO-1', status: 'Completed', order_date: '2026-01-01', delivery_date: '2026-01-02', vendor_id: 'v', vendor_name: 'Vendor', payment_term: 'COD', tax_type: 'VAT', created_by: 'A', created_at: 'then', approved_by: 'B', bill_state: 'Paid' }, [{ id: 'i', po_id: 'x', ...goods() }], '2026-12-22');
    assert.deepEqual([header.status, header.order_date, header.delivery_date, header.vendor_id, header.tax_type], ['Draft', '2026-12-22', '', 'v', 'VAT']);
    for (const k of ['id', 'po_number', 'created_by', 'created_at', 'approved_by', 'bill_state']) assert.ok(!(k in header), k);
    assert.deepEqual([items[0].serial_number, 'id' in items[0], 'po_id' in items[0], items[0].qty], ['', false, false, 2]);
    assert.match(read('components/dashboards/sales/PurchaseOrderDashboard.tsx'), /\.eq\('po_id', poId\)/);
});

test('the bill column says where the supplier stands', () => {
    const { billState } = rules();
    const done = { status: 'Completed' }, bill = (status, due_date) => ({ bill_number: 'B', status, due_date });
    assert.deepEqual([undefined, bill('paid'), bill('draft'), bill('posted', '2026-12-01'), bill('posted', '2026-12-22'), bill('posted', null)].map(b => billState(done, b, '2026-12-22')), ['No bill', 'Paid', 'Draft', 'Overdue', 'Unpaid', 'Unpaid']);
    assert.equal(billState({ status: 'Draft' }, undefined, '2026-12-22'), '');
});

test('phone numbers are written one way, and nothing is lost', () => {
    const { formatPhone } = startApp().load('utils/phone');
    for (const same of ['012 345 678', '012345678', '(+855) 12 345 678', '+855 12 345 678', '(+855)\u202c 12 345 678', '(+855) 12 34 56 78', '(+855) 012 345 678', '0123-45-678']) assert.equal(formatPhone(same), '(+855) 12 345 678', same);
    assert.equal(formatPhone('096 123 4567'), '(+855) 96 123 4567');
    assert.equal(formatPhone('012 345 678 / 096 123 4567'), '(+855) 12 345 678 | (+855) 96 123 4567');
    for (const kept of ['+65 6123 4567', '012 345 678 ext 5', '1234', '012 345 678 | 5']) assert.equal(formatPhone(kept), kept);
    for (const empty of ['', null, undefined, '(+855)', ' ']) assert.equal(formatPhone(empty), '');
});

test('a vendor term of "14" means the same as on the documents', () => {
    const { toPaymentTerm, PAYMENT_TERMS } = startApp().load('utils/standardLists');
    assert.deepEqual(['14', '7', 'Net 30', 'Credit 14days', '0', '', null, 'COD', 'Credit 14days after delivery', 'Half now'].map(toPaymentTerm), ['Credit 14days', 'Credit 7days', 'Credit 30days', 'Credit 14days', 'COD', '', '', 'COD', 'Credit 14days after delivery', 'Half now']);
    assert.ok(PAYMENT_TERMS.includes(toPaymentTerm('14')));
});

test('every page uses the same badge, headings and sign for "nothing"', () => {
    const { resolveStatusTone, statusLabel } = startApp().load('lib/statusTones');
    assert.deepEqual([statusLabel('Cancel'), statusLabel('Cancelled'), statusLabel('Close (Win)')], ['Cancelled', 'Cancelled', 'Close (Win)']);
    assert.deepEqual(['Sent', 'Pre-Order', 'Available', 'Overdue', 'Unpaid', 'Damaged', 'whatever'].map(resolveStatusTone), ['info', 'warning', 'success', 'danger', 'warning', 'danger', 'neutral']);
    const ownBadge = ['operations/PipelineDashboard', 'inventory/ConsignmentDashboard', 'sales/WeeklyReportDashboard']; // their own stages
    for (const page of files('components/dashboards')) {
        const source = read(page);
        if (!ownBadge.some(p => page.includes(p))) assert.doesNotMatch(source, /(const|function) StatusBadge\b/, page);
        assert.doesNotMatch(source, page.includes('SiteSurvey') ? /header: 'Taxable'/ : /header: '(Taxable|Company|Contact|Quote No\.|Create Date|RV No|PO Number)'/, page);
        assert.doesNotMatch(source, /'N\/A'|>(-|–|N\/A)<\/span>/, page);
    }
});

test('Excel gets real dates and the words of the page', () => {
    const { exportCell } = startApp().load('utils/exportCell');
    const day = v => exportCell('Date', v).toISOString().slice(0, 10);
    assert.equal(day('2026-12-08'), '2026-12-08');
    assert.equal(day('2026-12-08T00:00:00+00:00'), '2026-12-08');
    assert.equal(day(new Date(2026, 11, 8)), '2026-12-08', 'a day never moves to the one before');
    assert.deepEqual([exportCell('Status', 'Cancel'), exportCell('Tax Type', 'No'), exportCell('Amount', 12.5), exportCell('Model', 'X-2026-12-08')], ['Cancelled', 'NON-VAT', 12.5, 'X-2026-12-08']);
    assert.match(read('components/common/DataTable.tsx'), /exportCell\(col\.header, row\[col\.accessorKey\]\)/);
});

test('the payment term comes from the vendor, else from the latest order, on the computer and the phone', () => {
    const { vendorTerm } = rules();
    const orders = [{ vendor_id: 'v1', payment_term: 'COD', order_date: '2026-01-05' }, { vendor_id: 'v1', payment_term: 'Credit 30days', order_date: '2026-12-08' }, { vendor_id: 'v1', payment_term: 'Credit 7days', order_date: null }, { vendor_id: 'v2', payment_term: 'Credit 21days', order_date: '2026-12-20' }];
    assert.equal(vendorTerm({ id: 'v1', payment_terms: '14' }, orders), 'Credit 14days');
    assert.equal(vendorTerm({ id: 'v1', payment_terms: null }, orders), 'Credit 30days');
    assert.equal(vendorTerm({ id: 'v3', payment_terms: '' }, null), '');
});

test('both order forms wait for the lines, and never store what a list only shows', () => {
    for (const form of ['components/windows/content/PurchaseOrderWindowContent.tsx', 'components/miniapp/forms/MobilePurchaseOrderForm.tsx']) {
        const text = read(form), save = text.slice(text.indexOf('const handleSave'));
        assert.ok(save.indexOf('if (!itemsReady)') > 0 && save.indexOf('if (!itemsReady)') < save.indexOf('savePurchaseOrder('), form);
        assert.match(text, /vendorTerm\(v(endor)?, purchaseOrders\)/, form);
    }
    // The phone lists add "_amount" and "_date" to a row. The database has no such columns and refuses the save.
    for (const page of ['purchase-orders', 'quotations']) assert.doesNotMatch(read(`app/(miniapp)/miniapp/sales/${page}/page.tsx`), /data: item\b/, page);
    // The phone app loads a list only when a screen asks for it: without this the vendor and company pickers are empty.
    for (const [form, needs] of [['PurchaseOrder', /'Vendors', 'Raw'/], ['Quotation', /'Company List', 'Contact_List', 'Raw'/], ['SaleOrder', /'Company List', 'Contact_List'/]]) assert.match(read(`components/miniapp/forms/Mobile${form}Form.tsx`), needs, form);
    assert.match(read('components/dashboards/sales/PurchaseOrderDashboard.tsx'), /po-duplicate-\$\{copyOf\}/, 'a second copy gets its own window');
});

test('a quotation or sale order edited on the phone keeps its commission, notes and promotions', () => {
    const app = startApp(), { openLines, linesTotal, lineAmount, renumber } = app.load('lib/miniapp/lines'), { invoiceLine } = app.load('utils/docRules');
    const stored = [
        { id: 'a', no: 1, itemCode: 'A1', modelName: 'Notebook', description: '', qty: 2, unitPrice: 500, commission: '25', amount: 1050 },
        { id: 'n', no: 0, itemCode: '', modelName: '', description: 'Note', qty: 0, unitPrice: 0, commission: 0, amount: 0 },
        { id: 'p', no: 0, itemCode: '', modelName: '', description: 'Cashback', qty: 0, unitPrice: 0, commission: 0, amount: -50, isPromotion: true },
        { id: 'b', no: 2, itemCode: 'M1', modelName: 'Mouse', description: '', qty: 1, unitPrice: 10, commission: 0, amount: 10 },
    ];
    assert.deepEqual(openLines(JSON.stringify(stored)), stored, 'opening and saving changes nothing');
    assert.equal(linesTotal(openLines(stored)), 1010);
    assert.equal(lineAmount({ ...stored[0], qty: 3 }), 1575);
    // The invoice shows one price per unit, and its total is that of the quotation.
    assert.deepEqual(stored.map(invoiceLine).map(l => [l.unitPrice, l.commission, l.amount]), [[525, 0, 1050], [0, 0, 0], [0, 0, -50], [10, 0, 10]]);
    assert.match(read('components/features/sales/SaleOrderCreator.tsx'), /commission: item\.commission \|\| 0,\n.*\n.*quotedPrice\(item\)/, 'picking the quotation on a sale order keeps its total');
    assert.equal(read('components/features/sales/invoice/InvoiceCreator.tsx').match(/\.\.\.invoiceLine\(item\)/g).length, 2);
    assert.equal(read('components/miniapp/forms/MobileInvoiceForm.tsx').match(/parsed\.map\(invoiceLine\)/g).length, 2);
    assert.deepEqual(renumber(stored.slice(1)).map(l => l.no), [0, 0, 1]);
    assert.deepEqual([openLines('broken'), openLines(null)], [[], []]);
    for (const form of ['Quotation', 'SaleOrder']) assert.match(read(`components/miniapp/forms/Mobile${form}Form.tsx`), /openLines\(existing/, form);
    assert.doesNotMatch(read('components/miniapp/forms/MobileSaleOrderForm.tsx'), /'Commission': '0'|'File': ''/);
});

test('a new quotation or sale order takes its number from the shared counter, wherever it is made', () => {
    const forms = 'components/miniapp/forms/', desktop = read('components/features/sales/SaleOrderCreator.tsx');
    assert.match(read(forms + 'MobileSaleOrderForm.tsx'), /'SO No'\] \|\| \(newNo\.current \?\?= await generateSaleOrderNo\(\)\)/);
    assert.match(read(forms + 'MobileQuotationForm.tsx'), /'Quote No'\] \|\| \(newNo\.current \?\?= await generateQuoteNo\(\)\)/);
    assert.match(desktop, /savedNo\.current \?\? await generateSaleOrderNo\(isB2B\)/);
    // Saving and converting share one routine, so the row in the list always has its lines.
    assert.equal(desktop.match(/createSaleOrderSheet\(/g).length, 1);
    assert.equal(desktop.match(/setSaleOrders\(/g).length, 1);
    assert.match(desktop, /'ItemsJSON': items,\n\s+\} as unknown as SaleOrder;/);
    assert.match(read(forms + 'MobileSaleOrderForm.tsx'), /row = payload as unknown as SaleOrder/);
});
