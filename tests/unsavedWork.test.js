// Closing or reloading a form with unsaved work asks first, and an unsaved invoice has no PDF.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const { startApp, sourceOf } = require('./support/app');

const windowsDir = join(__dirname, '..', 'components', 'windows', 'content');
const forms = readdirSync(windowsDir).map(f => `components/windows/content/${f}`);
const creators = {
    'components/windows/content/DeliveryOrderWindowContent.tsx': 'components/features/sales/DeliveryOrderCreator.tsx',
    'components/windows/content/InvoiceWindowContent.tsx': 'components/features/sales/invoice/InvoiceCreator.tsx',
    'components/windows/content/QuotationWindowContent.tsx': 'components/features/sales/QuotationCreator.tsx',
    'components/windows/content/SaleOrderWindowContent.tsx': 'components/features/sales/SaleOrderCreator.tsx',
};

test('a form swapping 5 for "5", or empty for missing, is not a change', () => {
    const { snapshot } = startApp({}).load('lib/unsavedWork');
    assert.equal(snapshot({ qty: 5, note: '' }), snapshot({ qty: '5', note: null }));
    assert.equal(snapshot({ qty: 5 }), snapshot({ qty: 5, note: undefined }));
    assert.notEqual(snapshot({ qty: 5 }), snapshot({ qty: 6 }));
    assert.notEqual(snapshot({ done: false }), snapshot({ done: true }));
    assert.notEqual(snapshot([{ a: 1 }]), snapshot([{ a: 1 }, { a: 2 }]));
});

test('the number the system fills in is not the user\'s work', () => {
    const { snapshot } = startApp({}).load('lib/unsavedWork');
    assert.equal(snapshot([{ 'Inv No': 'INV-1' }, []], 'Inv No'), snapshot([{}, []], 'Inv No'));
    assert.notEqual(snapshot([{ 'Inv No': 'INV-1' }, []]), snapshot([{}, []]));
});

test('the browser asks before leaving only while a form holds unsaved work', () => {
    const listening = new Set();
    const had = global.window;
    global.window = { addEventListener: (t) => listening.add(t), removeEventListener: (t) => listening.delete(t) };
    try {
        const { setUnsaved, isUnsaved } = startApp({}).load('lib/unsavedWork');
        setUnsaved('a', true); setUnsaved('a', true); setUnsaved('b', true);
        assert.ok(listening.has('beforeunload'));
        setUnsaved('a', false);
        assert.ok(listening.has('beforeunload'), 'form b is still open');
        assert.ok(isUnsaved('b') && !isUnsaved('a'));
        setUnsaved('b', false);
        assert.ok(!listening.has('beforeunload'));
    } finally { global.window = had; }
});

test('every form window watches for unsaved work, and its Close, Cancel and Back ask first', () => {
    for (const f of forms) {
        assert.match(sourceOf(creators[f] ?? f), /useUnsavedWork\(/, f);
        assert.doesNotMatch(sourceOf(f), /on(Click|Back)=\{\(\) => \{?\s*closeWindow\(/, f);
        const cancel = sourceOf(f).match(/handleCancelClick = useCallback\(\(\) => \{[\s\S]*?\}, \[/)?.[0] ?? '';
        assert.doesNotMatch(cancel, /closeWindow\(/, f);
    }
    assert.match(sourceOf('components/features/sales/ReceiptCreator.tsx'), /useUnsavedWork\([\s\S]*onBack=\{leave\}/);
    assert.match(sourceOf('components/common/useLeaveConfirm.tsx'), /if \(dirty\) setAsking\(true\); else onLeave\(\)/);
    assert.match(sourceOf('components/windows/ManagedWindowFrame.tsx'), /requestClose\(win\.id, win\.onClose\)/);
});

test('phone forms ask before Back', () => {
    assert.match(sourceOf('components/miniapp/forms/MobileFormBase.tsx'), /useLeaveConfirm\(dirty, onBack\)[\s\S]*leave\(\); \}\}/);
    for (const f of ['Invoice', 'Quotation', 'SaleOrder', 'DeliveryOrder', 'Receipt', 'PurchaseOrder'])
        assert.match(sourceOf(`components/miniapp/forms/Mobile${f}Form.tsx`), /unsaved=\{\[doc, items\]\}/, f);
});

test('an invoice that is not saved cannot be downloaded or printed', () => {
    const src = sourceOf('components/features/sales/invoice/InvoiceCreator.tsx');
    assert.match(src, /notSaved = dirty \|\| \(!existingInvoice && !successInfo\)/);
    assert.match(src, /handleDownloadPDF = \(\) => \{\s*if \(notSaved\) \{ setAskSave\(true\); return; \}/);
    assert.match(src, /\{notSaved \? <p>[^<]*<\/p> : <PrintableInvoice/);
});
