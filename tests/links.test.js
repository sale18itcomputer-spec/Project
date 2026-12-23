// Every link says what it opens, and leads to a page that exists.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, ROOT } = require('./support/app');

const files = dir => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(f => f.isDirectory() ? files(`${dir}/${f.name}`) : /\.tsx?$/.test(f.name) ? [`${dir}/${f.name}`] : []);
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
/** The text of each handleNavigation({ ... }) call. */
const calls = source => [...source.matchAll(/handleNavigation\(\{/g)].map(m => {
    let depth = 0, i = m.index + m[0].length - 1;
    for (; i < source.length; i++) { if (source[i] === '{') depth++; if (source[i] === '}' && --depth === 0) break; }
    return source.slice(m.index + m[0].length, i);
});
const top = call => { let out = call, prev; do { prev = out; out = out.replace(/\{[^{}]*\}/g, ''); } while (out !== prev); return out; };
const SOURCES = ['components', 'app', 'contexts'].flatMap(files);

test('a link that carries a document also says what to do with it', () => {
    let seen = 0;
    for (const file of SOURCES) for (const call of calls(read(file))) {
        if (!/\bpayload\b/.test(top(call))) continue;
        seen++;
        assert.match(top(call), /\baction:/, `${file}: ${call.trim().replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    assert.ok(seen >= 6);
});

test('every link leads to a page that exists', () => {
    const pages = new Set(files('app').filter(f => f.endsWith('/page.tsx')).map(f => '/' + f.split('/').slice(1, -1).filter(p => !p.startsWith('(')).join('/')));
    const { ROUTE_META } = startApp().load('lib/routes');
    for (const route of Object.keys(ROUTE_META)) assert.ok(pages.has(route), `${route} has a name but no page`);
    const views = Object.fromEntries([...read('contexts/NavigationContext.tsx').matchAll(/^\s+'([a-z0-9-]+)': '(\/[a-z0-9-]*)'/gm)].map(m => [m[1], m[2]]));
    for (const [view, route] of Object.entries(views)) assert.ok(pages.has(route), view);
    for (const file of SOURCES) for (const m of read(file).matchAll(/(?:link: |handleNavigation\()\{\s*view: '([a-z0-9-]+)'/g)) assert.ok(views[m[1]], `${file} links to ${m[1]}`);
});

test('a notification opens its own document', () => {
    const source = read('contexts/NotificationContext.tsx');
    for (const view of ['quotations', 'sale-orders', 'invoices']) for (const m of source.matchAll(new RegExp(`link: \\{ view: '${view}'[^}]*\\}`, 'g'))) assert.match(m[0], /action: 'view', id: /, m[0]);
    assert.match(read('components/layout/Header.tsx'), /handleNavigation\(notification\.link\)/);
});

test('Esc only closes what is open', () => {
    assert.doesNotMatch(read('components/providers/AppProviders.tsx'), /Escape/);
});

test('the search in the Telegram app finds every kind of document and can open it', () => {
    const { searchDocuments } = startApp().load('lib/miniapp/search');
    const co = { 'Company Name': 'Alpha' };
    const hits = searchDocuments({
        quotations: [{ ...co, 'Quote No': 'Q-1', Amount: 1000 }], saleOrders: [{ ...co, 'SO No': 'SO-1', 'Total Amount': '1,200.5' }], invoices: [{ ...co, 'Inv No': 'INV-1', Amount: 5 }],
        deliveryOrders: [{ ...co, 'DO No': 'DN-1' }], receipts: [{ ...co, 'RV No': 'OR-1', Amount: 5 }, { 'RV No': 'OR-2', 'Company Name': null }],
    }, 'alpha');
    assert.deepEqual(hits.map(h => [h.label, h.meta]), [['Q-1', '1,000.00'], ['SO-1', '1,200.50'], ['INV-1', '5.00'], ['DN-1', undefined], ['OR-1', '5.00']]);
    for (const h of hits) assert.deepEqual([h.open.action, h.open.payload.data['Company Name'], fs.existsSync(path.join(ROOT, `app/(miniapp)/miniapp/sales/${h.open.view}/page.tsx`))], ['view', 'Alpha', true]);
    assert.deepEqual(searchDocuments({ receipts: [{ 'RV No': 'OR-2' }] }, 'or-2').map(h => h.label), ['OR-2']);
    assert.deepEqual(searchDocuments({ quotations: [{ 'Quote No': 'Q-1' }] }, 'q'), []);
});

test('converting a sale order issues nothing by itself, and never starts a second invoice', () => {
    const form = read('components/features/sales/invoice/InvoiceCreator.tsx'), from = form.indexOf('} else if (initialData?.soData) {');
    assert.match(form.slice(from, form.indexOf('initialData?.duplicateOf', from)), /'Status': 'Draft'/);
    assert.equal([...form.matchAll(/(?<!onConfirm=\{\(\) => \{ setAskSave\(false\); void )handleSave\(\)/g)].length, 0, 'the form only saves when Save is pressed');
    assert.match(read('components/dashboards/sales/InvoiceDashboard.tsx'), /\.eq\('SO No', soNo\)\.neq\('Status', 'Cancel'\)/);
});
