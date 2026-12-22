// The auto-lock time that was chosen is the one used, and pages follow the permissions that were set.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, ROOT } = require('./support/app');

const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('each auto-lock choice has its own time, and anything unknown means one hour', () => {
    const { autoLockMs, AUTO_LOCK_OPTIONS } = startApp().load('utils/security');
    assert.deepEqual(AUTO_LOCK_OPTIONS.map(o => [o.value, autoLockMs(o.value)]),
        [['off', Infinity], ['1m', 60000], ['5m', 300000], ['1h', 3600000], ['5h', 18000000], ['1d', 86400000]]);
    for (const unknown of [undefined, null, '', '2w']) assert.equal(autoLockMs(unknown), 3600000);
});

test('the app reads the saved auto-lock time and hears when it changes', () => {
    const shell = read('components/layout/AppShell.tsx');
    assert.match(shell, /from\('user_passcodes'\)\.select\('AutoLockTimeout'\)/);
    assert.match(shell, /addEventListener\(SECURITY_UPDATED_EVENT/);
    assert.match(read('components/modals/SecurityModal.tsx'), /new CustomEvent\(SECURITY_UPDATED_EVENT\)/);
});

test('a page is opened by permission, not by the name of a role', () => {
    const pages = { 'sales/PurchaseOrderDashboard': 'purchase_orders', 'inventory/B2BPricelistDashboard': 'b2b_pricelist', 'inventory/InventoryDashboard': 'inventory' };
    for (const [page, module] of Object.entries(pages)) {
        const source = read(`components/dashboards/${page}.tsx`);
        assert.ok(source.includes(`canView('${module}')`), page);
        assert.doesNotMatch(source, /Role\b[^\n]*[!=]==/, page);
    }
});

test('staff who may only look at purchase orders cannot save one', () => {
    const source = read('components/windows/content/PurchaseOrderWindowContent.tsx');
    assert.match(source, /handleSave = async \(\) => \{\s*if \(!canSave\) return;/);
});
