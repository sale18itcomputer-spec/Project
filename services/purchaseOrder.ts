/**
 * Saves a purchase order. When it is completed, its stock, serial numbers and the supplier's bill
 * with its journal entry are saved with it: all of them, or nothing.
 */
import { supabase } from '../lib/supabase';
import { selectInChunks } from '../lib/inChunks';
import { PricelistItem, PurchaseOrder, PurchaseOrderItem, VendorPricelistItem } from '../types';
import { stripHtml } from '../utils/formatters';
import { findSerialProblem, parseSerials } from '../utils/serials';
import { BRAND_ACCOUNT_MAP, normalizeBrand } from './accountingApi';
import { BillLineInput, billTotal, buildBillEntry } from './billsApi';
import { buildInventoryRow, normalizeSerials, toWarrantyMonths } from './inventoryApi';
import { fingerprint, saveAll, SaveStep } from './saveAll';

type Row = Record<string, any>;
const cents = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;

/** The stock account of a brand. Unknown brands go to 12600 Other Accessories. */
export const stockAccount = (brand?: string | null) => BRAND_ACCOUNT_MAP[normalizeBrand(brand ?? '')]?.inventory ?? '12600';

/** A line that brings units into stock. A discount never does, also when it lost its promotion mark. */
const isStock = (i: Pick<PurchaseOrderItem, 'qty' | 'is_promotion' | 'unit_price'>) => Number(i.qty) > 0 && !i.is_promotion && Number(i.unit_price) >= 0;
const labelOf = (i: Row) => i.model_name || i.item_number || stripHtml(i.description ?? '').slice(0, 40) || 'line';

export function purchaseTotals(items: Pick<PurchaseOrderItem, 'qty' | 'unit_price'>[], taxType?: string) {
    const sub_total = cents(items.reduce((s, i) => s + (Number(i.qty) || 0) * (Number(i.unit_price) || 0), 0));
    const vat_amount = taxType === 'VAT' ? cents(sub_total * 0.1) : 0;
    return { sub_total, vat_amount, grand_total: cents(sub_total + vat_amount) };
}

/** What the supplier's bill for this order looks like. */
export function purchaseBillLines(items: PurchaseOrderItem[], brandOf: (i: PurchaseOrderItem) => string | null | undefined, vat: number): BillLineInput[] {
    const lines: BillLineInput[] = items.filter(i => Number(i.qty) > 0).map(i => {
        const discount = i.is_promotion || Number(i.unit_price) < 0;
        return {
            description: stripHtml(i.description ?? '') || i.model_name || i.item_number || (discount ? 'Discount' : ''),
            account_number: discount ? '70200' : stockAccount(brandOf(i)),
            qty: Number(i.qty), unit_price: Math.abs(Number(i.unit_price) || 0), amount: Math.abs(cents(Number(i.qty) * Number(i.unit_price))),
        };
    });
    if (vat > 0.005) lines.push({ description: 'VAT', account_number: '13000', qty: 1, unit_price: vat, amount: vat });
    return lines;
}
const byAccount = (lines: BillLineInput[]) => {
    const sums: Record<string, number> = {};
    for (const l of lines) sums[l.account_number] = cents((sums[l.account_number] ?? 0) + l.amount);
    return JSON.stringify(Object.entries(sums).filter(([, v]) => v !== 0).sort());
};

export interface PurchaseParams {
    ticket: string;
    /** With `id` when it already exists. */
    po: Partial<PurchaseOrder>;
    items: PurchaseOrderItem[];
    pricelist?: PricelistItem[] | null;
    vendorPricelist?: VendorPricelistItem[] | null;
    createdBy: string;
    /** Completing it adds the goods to stock. False: they were received and booked before. */
    addToStock: boolean;
    /** Book the supplier's bill as well. */
    bill?: { date: string; dueDate?: string; vendorReference?: string } | null;
}

export interface PurchaseResult { poId: string; poNumber: string; stockLines: number; billNo?: string; billTotal: number }

async function rows(query: PromiseLike<{ data: any[] | null; error: { message: string } | null }>, what: string): Promise<Row[]> {
    const { data, error } = await query;
    if (error) throw new Error(`Could not read ${what}: ${error.message}`);
    return data ?? [];
}

const LOT_FIELDS = ['vendor_id', 'vendor_name', 'category', 'brand', 'model_name', 'description', 'warranty_months', 'unit_price', 'currency', 'tax_type', 'qty', 'po_ordered_qty'] as const;

export async function planPurchase(p: PurchaseParams): Promise<{ steps: SaveStep[]; stockLines: number; billed: number; billNo?: string }> {
    const { po } = p;
    const pricelist = p.pricelist?.length ? p.pricelist : await rows(supabase.from('pricelist').select('*'), 'the pricelist') as PricelistItem[]; // empty in B2B mode
    const priceOf = (code?: string) => code ? pricelist.find(x => x.Code && x.Code.toLowerCase() === code.trim().toLowerCase()) : undefined;
    const existing = !!po.id;
    const poId = po.id ?? crypto.randomUUID();

    const before = existing ? (await rows(supabase.from('purchase_orders').select('*').eq('id', poId), 'the purchase order'))[0] : undefined;
    if (existing && !before) throw new Error('This purchase order no longer exists');
    const poNumber = existing ? before!.po_number : '{{po}}';
    const oldItems = existing ? await rows(supabase.from('purchase_order_items').select('*').eq('po_id', poId).order('line_number'), 'the purchase order lines') : [];
    const lots = existing ? await rows(supabase.from('inventory').select('*').eq('po_id', poId).order('created_at').order('id'), 'stock') : [];
    const bills = existing ? await rows(supabase.from('bills').select('*').eq('po_reference', poNumber), 'bills') : [];
    const poEntries = existing ? await rows(supabase.from('journal_entries').select('entry_number').eq('reference', poNumber).eq('source', 'purchase_order'), 'journal entries') : [];
    const booked: string | undefined = bills.find(b => b.status !== 'draft')?.bill_number ?? poEntries[0]?.entry_number;
    const draftBill = bills.find(b => b.status === 'draft');

    const { items: _i, id: _id, created_at: _c, updated_at: _u, po_number: _n, ...header } = po as Row;
    const totals = purchaseTotals(p.items, header.tax_type);
    const lines = p.items.map(item => {
        const listed = item.is_promotion ? undefined : priceOf(item.item_number);
        const typed = (item.model_name ?? '').trim(), code = (item.item_number ?? '').trim();
        return {
            id: existing && oldItems.some(o => o.id === item.id) ? item.id! : undefined,
            row: {
                line_number: item.line_number, item_number: item.item_number ?? '',
                // A model equal to the code means the lookup never ran: take the real model.
                model_name: (!item.is_promotion && (!typed || typed.toLowerCase() === code.toLowerCase()) ? listed?.Model : undefined) || item.model_name || '',
                description: item.description ?? '', qty: Number(item.qty) || 0, unit_price: Number(item.unit_price) || 0,
                brand: item.brand?.trim() || listed?.Brand || '', category: item.category?.trim() || listed?.Category || '',
                serial_number: item.serial_number ?? '', warranty_months: toWarrantyMonths(item.warranty_months) ?? toWarrantyMonths(listed?.warranty_months),
                is_promotion: item.is_promotion ?? false,
            },
        };
    });

    // ── The order itself ──
    const steps: SaveStep[] = [];
    const orderRow = {
        ...header, ...totals, order_date: header.order_date || null, delivery_date: header.delivery_date || null, vendor_id: header.vendor_id || null,
        created_by: header.created_by || p.createdBy, updated_at: new Date().toISOString(),
    };
    if (existing) {
        steps.push({ do: 'update', table: 'purchase_orders', match: { id: poId, status: before!.status }, set: orderRow, message: `${poNumber} was changed by someone else. Nothing was saved. Reload and try again.` });
        for (const old of oldItems) if (!lines.some(l => l.id === old.id)) steps.push({ do: 'delete', table: 'purchase_order_items', match: { id: old.id, po_id: poId } });
    } else {
        steps.push({ do: 'number', prefix: `PO-${new Date().getFullYear()}-`, digits: 3, as: 'po' });
        steps.push({ do: 'insert', table: 'purchase_orders', row: { ...orderRow, id: poId, po_number: poNumber }, as: 'order' });
    }
    for (const l of lines) {
        if (!l.id) steps.push({ do: 'insert', table: 'purchase_order_items', row: { ...l.row, id: crypto.randomUUID(), po_id: poId } });
        else {
            const old = oldItems.find(o => o.id === l.id)!;
            if (Object.entries(l.row).some(([k, v]) => String(old[k] ?? '') !== String(v ?? ''))) steps.push({ do: 'update', table: 'purchase_order_items', match: { id: l.id, po_id: poId }, set: l.row });
        }
    }

    // ── Stock ──
    const status = header.status, received = lots.length > 0;
    if (received && status !== 'Completed') throw new Error(`${poNumber} has already added its goods to stock, so it stays Completed. Correct the stock in Inventory instead`);
    if (booked && status === 'Cancelled') throw new Error(`${poNumber} is booked on ${booked}. Unpost that first`);
    const order = { ...header, po_number: poNumber } as PurchaseOrder;
    const lotRow = (item: Row, of: PurchaseOrder = order) => buildInventoryRow(item as PurchaseOrderItem, of, poId, pricelist, p.vendorPricelist ?? null, p.createdBy);
    const newSerials: { sn: string; lotId: string; lot: Row; warranty: number }[] = [];
    let stockLines = 0;
    const receive = (item: Row) => {
        const lot = { id: crypto.randomUUID(), ...lotRow(item) } as Row, serials = parseSerials(item.serial_number);
        if (serials.length && serials.length < lot.qty) throw new Error(`${labelOf(item)}: ${serials.length} serial numbers for ${lot.qty} units. Type all of them, or leave them out until you have them`);
        steps.push({ do: 'insert', table: 'inventory', row: lot });
        for (const sn of serials) newSerials.push({ sn, lotId: lot.id, lot, warranty: toWarrantyMonths(lot.warranty_months) ?? 12 });
        stockLines++;
    };
    // Old lines that nobody touched are left as they are.
    const touched = lines.filter(l => { const old = oldItems.find(o => o.id === l.id); return isStock(l.row) && !(old && old.serial_number === l.row.serial_number && Number(old.qty) === l.row.qty && (received || status !== 'Completed')); });
    const problem = findSerialProblem(touched.map(l => ({ label: labelOf(l.row), qty: l.row.qty, serialNumber: l.row.serial_number })));
    if (problem) throw new Error(problem);

    if (!received && status === 'Completed' && p.addToStock) lines.filter(l => isStock(l.row)).forEach(l => receive(l.row));
    if (received) {
        const known = await selectInChunks(lots.map(l => l.id), ids => supabase.from('serial_numbers').select('id, serial_number, inventory_id, stock_status').in('inventory_id', ids)) as Row[];
        const free = [...lots];
        const claim = (fits: (l: Row) => boolean) => { const i = free.findIndex(fits); return i < 0 ? undefined : free.splice(i, 1)[0]; };
        const lower = (v: unknown) => String(v ?? '').trim().toLowerCase();
        for (const old of oldItems.filter(o => isStock(o as PurchaseOrderItem))) {
            const was = lotRow(old, before as PurchaseOrder);
            const lot = claim(l => !!lower(l.code) && (lower(l.code) === lower(was.code) || lower(l.code) === lower(old.item_number))) ?? claim(l => !!lower(old.model_name) && lower(l.model_name) === lower(old.model_name));
            if (!lot) continue; // received outside this order: nothing here to keep in step
            const now = lines.find(l => l.id === old.id)?.row;
            if (!now || !isStock(now)) throw new Error(`${labelOf(old)} is already in stock and cannot be removed from ${poNumber}. Correct the stock in Inventory instead`);
            const next = lotRow(now) as Row;
            if ((Number(now.qty) !== Number(old.qty) || cents(now.unit_price) !== cents(old.unit_price)) && Number(lot.qty) !== Number(old.qty)) {
                throw new Error(`${labelOf(old)}: units of it have been sold, so its quantity and price cannot change any more`);
            }
            // Only what was changed on the order goes to stock. Units sold meanwhile never come back.
            const set: Row = {};
            for (const f of LOT_FIELDS) if (String((was as Row)[f] ?? '') !== String(next[f] ?? '')) set[f] = next[f];

            const prev = parseSerials(old.serial_number), want = parseSerials(now.serial_number), here = known.filter(s => s.inventory_id === lot.id);
            const added = want.filter(s => !prev.includes(s) && !here.some(k => k.serial_number === s));
            const removed = prev.filter(s => !want.includes(s)).map(s => here.find(k => k.serial_number === s)).filter(Boolean) as Row[];
            if (removed.length > added.length) throw new Error(`Serial ${removed[added.length].serial_number} is in stock. Replace it with the right number, or correct it in Inventory`);
            removed.forEach((r, i) => { // a corrected typing mistake
                if (r.stock_status !== 'In Stock') throw new Error(`Serial ${r.serial_number} is already ${String(r.stock_status).toLowerCase()} and cannot be changed here`);
                steps.push({ do: 'update', table: 'serial_numbers', match: { id: r.id, stock_status: 'In Stock' }, set: { serial_number: added[i] } });
            });
            const units = Number(set.qty ?? lot.qty), onHand = here.filter(s => ['In Stock', 'Reserved'].includes(s.stock_status)).length, extra = units > 0 ? added.slice(removed.length) : [];
            if ((extra.length || 'qty' in set) && onHand + extra.length > 0 && onHand + extra.length !== units) {
                throw new Error(`${labelOf(old)}: ${units} in stock, but that would make ${onHand + extra.length} serial numbers. Type one for each unit still in stock`);
            }
            for (const sn of extra) newSerials.push({ sn, lotId: lot.id, lot: next, warranty: toWarrantyMonths(next.warranty_months) ?? 12 });
            if (added.length && units > 0) set.serial_number = normalizeSerials(now.serial_number);
            if (Object.keys(set).length) steps.push({ do: 'update', table: 'inventory', match: { id: lot.id, qty: lot.qty }, set });
        }
        lines.filter(l => !l.id && isStock(l.row)).forEach(l => receive(l.row));
    }
    const replacing = steps.flatMap(s => s.do === 'update' && s.table === 'serial_numbers' ? [s.set.serial_number as string] : []);
    const taken = await selectInChunks([...newSerials.map(s => s.sn), ...replacing], list => supabase.from('serial_numbers').select('serial_number, stock_status').in('serial_number', list)) as Row[];
    if (taken.length) throw new Error(`Serial ${taken.map(t => t.serial_number).join(', ')} is already in the system (${taken[0].stock_status}). If you just pressed Save, reload first: the order may be saved already`);
    for (const { sn, lotId, lot, warranty } of newSerials) {
        steps.push({ do: 'insert', table: 'serial_numbers', row: {
            serial_number: sn, brand: lot.brand ?? '', model_name: lot.model_name ?? '', description: lot.description ?? '', inventory_id: lotId,
            warranty_period_months: warranty, status: 'Active', stock_status: 'In Stock', so_no: '', company_name: '', contact_name: '', created_by: p.createdBy,
        } });
    }

    // ── The supplier's bill ──
    const linesFor = (list: Row[], of: PurchaseOrder, vat: number) => purchaseBillLines(list as PurchaseOrderItem[], i => isStock(i) ? lotRow(i, of).brand : i.brand, vat);
    const billLines = linesFor(lines.map(l => l.row), order, totals.vat_amount);
    const oldLines = existing ? linesFor(oldItems, before as PurchaseOrder, purchaseTotals(oldItems as PurchaseOrderItem[], before!.tax_type).vat_amount) : [];
    const changed = byAccount(billLines) !== byAccount(oldLines);
    if (booked && changed) throw new Error(`${poNumber} is already booked on ${booked}. Unpost that in Accounting first, then change quantities, prices or brands here`);
    const total = billTotal(billLines);
    const bookNow = !!p.bill && !booked && status === 'Completed' && total > 0.005 && (received || stockLines > 0);
    if (bookNow || (draftBill && changed)) {
        const billNo = draftBill?.bill_number ?? '{{bill}}', billId = draftBill?.id ?? crypto.randomUUID();
        const bill: Row = {
            vendor_name: header.vendor_name ?? '', po_reference: poNumber, total_amount: total,
            ...(bookNow ? { bill_date: p.bill!.date, due_date: p.bill!.dueDate || null, vendor_reference: p.bill!.vendorReference?.trim() || draftBill?.vendor_reference || '', status: 'posted', journal_entry_id: '{{bill_entry_id}}' } : {}),
        };
        if (!draftBill) steps.push({ do: 'number', prefix: 'BILL-', digits: 4, as: 'bill' });
        if (bookNow) steps.push({ do: 'entry', as: 'bill_entry', replace: true, ...buildBillEntry({ ...bill, bill_number: billNo, description: draftBill?.description ?? '' } as any, billLines, p.createdBy) });
        if (draftBill) {
            steps.push({ do: 'update', table: 'bills', match: { id: billId, status: 'draft' }, set: bill });
            steps.push({ do: 'delete', table: 'bill_lines', match: { bill_id: billId }, rows: null });
        } else steps.push({ do: 'insert', table: 'bills', row: { ...bill, id: billId, bill_number: billNo, bill_type: 'vendor', description: '', notes: '', created_by: p.createdBy } });
        for (const l of billLines) steps.push({ do: 'insert', table: 'bill_lines', row: { ...l, bill_id: billId } });
    }
    return { steps, stockLines, billed: bookNow ? total : 0, billNo: bookNow ? draftBill?.bill_number : undefined };
}

export async function savePurchaseOrder(p: PurchaseParams): Promise<PurchaseResult> {
    const { steps, stockLines, billed, billNo } = await planPurchase(p);
    const about = ['purchase', p.po.po_number && p.po.id ? p.po.po_number : 'new', p.po.vendor_name, p.po.status, fingerprint([p.po, p.items, p.addToStock, p.bill])].join(' | ');
    const saved = await saveAll(p.ticket, about, steps, ['Purchase Orders', 'Inventory', 'Serial Numbers']);
    const poNumber = p.po.id ? String(p.po.po_number) : saved.numbers.po;
    const poId = p.po.id ?? (saved.rows.order?.id as string) ?? (await rows(supabase.from('purchase_orders').select('id').eq('po_number', poNumber), 'the purchase order'))[0]?.id;
    return { poId, poNumber, stockLines, billNo: billed ? billNo ?? saved.numbers.bill : undefined, billTotal: billed };
}

/** Remembers the prices paid on the vendor's pricelist. Returns how many items were new to it. */
export async function rememberVendorPrices(po: Partial<PurchaseOrder>, items: PurchaseOrderItem[], pricelist: PricelistItem[] | null | undefined, createdBy: string): Promise<number> {
    if (!po.vendor_id) return 0;
    const wanted = items.filter(i => !i.is_promotion && Number(i.unit_price) >= 0 && (i.item_number || i.description)).map(i => ({
        vendor_id: po.vendor_id,
        // Never a blank brand: such a row hides the main pricelist entry in the item picker.
        brand: i.brand?.trim() || (pricelist ?? []).find(x => x.Code && x.Code.toLowerCase() === (i.item_number ?? '').toLowerCase())?.Brand || '',
        model_name: i.item_number || stripHtml(i.description).substring(0, 50) || 'N/A',
        specification: stripHtml(i.description), dealer_price: i.unit_price, currency: po.currency || 'USD', status: 'Available' as const, created_by: createdBy,
    }));
    if (!wanted.length) return 0;
    const there = await rows(supabase.from('vendor_pricelist').select('model_name').eq('vendor_id', po.vendor_id).in('model_name', wanted.map(w => w.model_name)), 'the vendor pricelist');
    const fresh = wanted.filter((w, i) => !there.some(t => t.model_name === w.model_name) && wanted.findIndex(x => x.model_name === w.model_name) === i);
    if (fresh.length) {
        const { error } = await supabase.from('vendor_pricelist').insert(fresh);
        if (error) throw new Error(error.message);
    }
    return fresh.length;
}
