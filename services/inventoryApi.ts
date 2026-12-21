import { supabase } from '../lib/supabase';
import { PurchaseOrder, PurchaseOrderItem, PricelistItem, VendorPricelistItem } from '../types';
import { stripHtml } from '../utils/formatters';

/** Collapse a multi-line/comma serial field into a single comma-separated string. */
export const normalizeSerials = (raw?: string | null): string =>
    (raw ?? '')
        .split(/[\n,]/)
        .map(s => s.trim())
        .filter(Boolean)
        .join(', ');

/** The tax type a sale draws: VAT documents draw VAT stock, everything else non-VAT. */
export const wantTaxType = (isVAT: boolean): 'VAT' | 'NON-VAT' => (isVAT ? 'VAT' : 'NON-VAT');

/** Stock a document may draw. A Commercial Invoice is neither a VAT nor a Non-VAT document, so it may
 *  draw either kind ('ANY'); VAT documents draw VAT stock; everything else draws non-VAT stock. */
export type StockTaxWant = 'VAT' | 'NON-VAT' | 'ANY';
export const wantTaxTypeFor = (taxable?: string | null): StockTaxWant =>
    taxable === 'Commercial Invoice' ? 'ANY' : (taxable === 'VAT' || taxable === 'Yes') ? 'VAT' : 'NON-VAT';

/** A lot is eligible for a document of `want` tax type when its own tax_type matches,
 *  or it is unclassified (NULL — legacy stock with no PO tax type). Used as a Supabase
 *  `.or()` filter fragment on the inventory query. */
export const taxTypeOrFilter = (want: StockTaxWant): string =>
    want === 'ANY' ? 'tax_type.eq.VAT,tax_type.eq.NON-VAT,tax_type.is.null' : `tax_type.eq.${want},tax_type.is.null`;

/**
 * Enforce "VAT stock sells on VAT invoices only" (and non-VAT on non-VAT).
 *
 * Pre-flight run BEFORE any inventory is deducted or a number minted. For every
 * coded line it checks the required qty can be met from stock of the matching tax
 * type (or unclassified). If a line's need can only be covered by WRONG-tax-type
 * stock, it returns a human-readable block message; otherwise null (proceed).
 * Lines with no tracked stock (services, untracked) are ignored.
 */
export async function checkInventoryTaxMatch(
    items: any[],
    isVAT: boolean | 'ANY',
): Promise<string | null> {
    if (isVAT === 'ANY') return null; // Commercial Invoice: either kind of stock is fine
    const want = wantTaxType(isVAT);
    const other = want === 'VAT' ? 'NON-VAT' : 'VAT';
    const need = new Map<string, number>();
    const addNeed = (code?: string, qty?: number) => {
        const c = (code || '').trim(); const q = Number(qty) || 0;
        if (c && q > 0) need.set(c, (need.get(c) || 0) + q);
    };
    for (const it of items || []) {
        if (it?.isPromotion) continue;
        if (it?.isPCBuild) { for (const comp of it.buildComponents || []) addNeed(comp.itemCode, comp.qty); continue; }
        addNeed(it?.itemCode, it?.qty);
    }
    for (const [code, qty] of need) {
        const { data } = await supabase.from('inventory')
            .select('qty, tax_type').eq('code', code).eq('status', 'In Stock').gt('qty', 0);
        if (!data || !data.length) continue; // untracked / service — not guarded here
        const eligible = data.filter(r => r.tax_type === want || r.tax_type == null).reduce((s, r) => s + (Number(r.qty) || 0), 0);
        const wrong    = data.filter(r => r.tax_type === other).reduce((s, r) => s + (Number(r.qty) || 0), 0);
        if (eligible < qty && wrong > 0) {
            return `${code}: this is a ${want} document, but ${wrong} of the ${qty} unit(s) in stock are ${other}-purchased. ${want} stock can only be sold on ${want} invoices — issue this as a ${other} invoice, or add ${want} stock. (${want}-eligible on hand: ${eligible}.)`;
        }
    }
    return null;
}

export interface StockShortfall { label: string; requested: number; available: number }

/**
 * Invoice ↔ inventory rule: an invoice may only be issued when every stocked line is backed
 * by inventory (i.e. its purchase order has been converted to stock). Returns the lines that
 * are NOT covered — empty array means the invoice may be issued.
 *
 * Matching mirrors the stock deduction: exact item code first, then the fuzzy model_name
 * fallback, counting only `In Stock` rows. Demand is totalled per item first, so two lines of
 * the same item cannot both be satisfied by one unit. Cashback/promotion lines and lines with
 * no item code (free-text / service lines such as delivery or installation) carry no stock and
 * are skipped; every catalogue item carries a code, so stocked goods are always checked.
 */
export async function findStockShortfalls(items: any[]): Promise<StockShortfall[]> {
    const need = new Map<string, { code?: string; model?: string; qty: number; label: string }>();
    const add = (code: string | undefined, model: string | undefined, qty: number, label: string) => {
        const c = (code || '').trim(); const m = (model || '').trim();
        if (!c || !(qty > 0)) return;
        const key = c.toLowerCase();
        const cur = need.get(key);
        if (cur) cur.qty += qty; else need.set(key, { code: c, model: m || undefined, qty, label });
    };
    for (const it of items || []) {
        if (it?.isPromotion) continue;
        if (it?.isPCBuild) {
            for (const comp of it.buildComponents || []) {
                add(comp.itemCode, comp.modelName, Number(comp.qty) || 0,
                    `${it.modelName || 'PC Build'} — ${comp.modelName || comp.itemCode || 'component'}`);
            }
            continue;
        }
        add(it?.itemCode, it?.modelName, Number(it?.qty) || 0, (it?.modelName || '').trim() || (it?.itemCode || '').trim() || 'item');
    }

    const shortfalls: StockShortfall[] = [];
    for (const n of need.values()) {
        let available = 0;
        // A failed lookup must NOT read as "0 in stock" (wrong message) or as "fine" (silent pass):
        // throw, so the caller reports that stock could not be verified and nothing is issued.
        if (n.code) {
            const { data, error } = await supabase.from('inventory').select('qty').eq('status', 'In Stock').eq('code', n.code);
            if (error) throw new Error(`Could not verify stock for ${n.label}: ${error.message}`);
            available = (data ?? []).reduce((s, r) => s + (Number(r.qty) || 0), 0);
        }
        if (available === 0 && n.model) {
            const { data, error } = await supabase.from('inventory').select('qty').eq('status', 'In Stock').ilike('model_name', `%${n.model}%`);
            if (error) throw new Error(`Could not verify stock for ${n.label}: ${error.message}`);
            available = (data ?? []).reduce((s, r) => s + (Number(r.qty) || 0), 0);
        }
        if (available < n.qty) shortfalls.push({ label: n.label, requested: n.qty, available });
    }
    return shortfalls;
}

/** User-facing text for a blocked issue. */
export function stockShortfallMessage(shortfalls: StockShortfall[]): string {
    const list = shortfalls.map(s => `  • ${s.label} — need ${s.requested}, ${s.available} in stock`).join('\n');
    return `Cannot issue: ${shortfalls.length} item(s) are not in inventory yet:\n${list}\n\n` +
        `An invoice can only be issued against stock. Enter the purchase order and set it to Completed ` +
        `(so it converts to inventory) first. Until then keep this invoice as Draft.`;
}

/** Returns true if any inventory rows are already linked to this PO. */
export const hasInventoryForPO = async (poId: string): Promise<boolean> => {
    const { data, error } = await supabase
        .from('inventory')
        .select('id')
        .eq('po_id', poId)
        .limit(1);
    if (error) throw new Error(error.message);
    return !!data && data.length > 0;
};

/** Warranty months for an integer column. The pricelist store normalises null columns to '',
 *  and '' is not nullish, so `a ?? b` let it through to Postgres ("invalid input syntax for
 *  type integer") and the whole inventory insert failed. Blank / non-numeric -> null. */
export function toWarrantyMonths(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
}

/** Resolve one PO line item into the inventory-row shape (brand/category/model/
 *  code cascade against the pricelist + vendor pricelist). See services/purchaseOrder.ts. */
export function buildInventoryRow(
    item: PurchaseOrderItem,
    po: PurchaseOrder,
    poId: string,
    pricelist: PricelistItem[],
    vendorPricelist: VendorPricelistItem[] | null,
    createdBy?: string,
) {
    const code = (item.item_number ?? '').trim();
    const hasPOBrand = !!(item.brand ?? '').trim();
    const hasPOModel = !!(item.model_name ?? '').trim();

    let plMatch = (pricelist ?? []).find(
        p => (p.Code && p.Code.toLowerCase() === code.toLowerCase())
            || (p.Model && p.Model.toLowerCase() === code.toLowerCase())
    );
    const vplMatch = (vendorPricelist ?? []).find(
        v => v.model_name && v.model_name.toLowerCase() === code.toLowerCase()
    );
    if (!plMatch && vplMatch?.model_name) {
        plMatch = (pricelist ?? []).find(
            p => p.Model && p.Model.toLowerCase() === vplMatch.model_name.toLowerCase()
        );
    }

    const resolvedBrand = hasPOBrand ? item.brand!
        : plMatch?.Brand ? plMatch.Brand : vplMatch?.brand ? vplMatch.brand : '';
    const resolvedCategory = (item.category ?? '').trim() ? item.category!
        : plMatch?.Category ? plMatch.Category : 'General';
    const cleanDesc = stripHtml(item.description ?? '');
    const resolvedModel = hasPOModel ? item.model_name!
        : plMatch?.Model ? plMatch.Model : vplMatch?.model_name ? vplMatch.model_name
        : code || cleanDesc.substring(0, 80) || 'N/A';
    const resolvedDesc = cleanDesc || plMatch?.Description || vplMatch?.specification || '';
    // Align to the sales pricelist's Code when matched (join key for DO deduction).
    const resolvedCode = plMatch?.Code ? plMatch.Code : code;

    return {
        po_id:       poId,
        po_number:   po.po_number,
        vendor_id:   po.vendor_id ?? null,
        vendor_name: po.vendor_name ?? '',
        category:    resolvedCategory,
        code:        resolvedCode,
        brand:       resolvedBrand,
        model_name:  resolvedModel,
        description: resolvedDesc,
        serial_number: normalizeSerials(item.serial_number),
        // PO line is the real, per-purchase value; the pricelist is the default.
        warranty_months: toWarrantyMonths(item.warranty_months) ?? toWarrantyMonths(plMatch?.warranty_months),
        qty:         item.qty,
        po_ordered_qty: item.qty, // baseline ordered qty, for edit re-sync deltas
        unit_price:  item.unit_price ?? 0,
        currency:    po.currency ?? 'USD',
        status:      'In Stock',
        tax_type:    (po as any).tax_type ?? null, // VAT | NON-VAT — gates sale-time deduction
        created_by:  createdBy ?? 'System',
        created_at:  new Date().toISOString(),
        updated_at:  new Date().toISOString(),
    };
}

/**
 * Push a serial typed on an inventory row back to its source PO line item, so
 * the two stay consistent. Matches within the inventory row's po_id by
 * item_number → model_name → single-line PO. No-op when the row has no po_id or
 * no serial. Returns true if a PO line item was updated.
 */
export const syncInventorySerialToPurchaseOrder = async (inv: {
    po_id?: string | null;
    code?: string;
    model_name?: string;
    serial_number?: string;
}): Promise<boolean> => {
    const serial = normalizeSerials(inv.serial_number);
    if (!inv.po_id || !serial) return false;

    const { data: poItems, error } = await supabase
        .from('purchase_order_items')
        .select('id, item_number, model_name')
        .eq('po_id', inv.po_id);
    if (error || !poItems || poItems.length === 0) return false;

    const code = (inv.code ?? '').trim().toLowerCase();
    const model = (inv.model_name ?? '').trim().toLowerCase();
    let target = code ? poItems.find(p => (p.item_number ?? '').toLowerCase() === code) : undefined;
    if (!target && model) target = poItems.find(p => (p.model_name ?? '').toLowerCase() === model);
    if (!target && poItems.length === 1) target = poItems[0];
    if (!target) return false;

    const { error: uErr } = await supabase
        .from('purchase_order_items')
        .update({ serial_number: serial })
        .eq('id', target.id);
    return !uErr;
};
