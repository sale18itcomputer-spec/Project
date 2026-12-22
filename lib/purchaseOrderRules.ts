/** What a purchase order must hold before it is saved, and what is worth a second look. Used by the desktop and the phone form. */
import { PricelistItem, PurchaseOrder, PurchaseOrderItem, Vendor } from '../types';
import { toPaymentTerm } from '../utils/standardLists';
import { parseSerials } from '../utils/serials';

export const COMPANY_SHIP_TO = '#B15 (Ground Floor and 1st Floor), East Railway (139), Phum 1, Sangkat Srah Chak, Khan Daun Penh, Phnom Penh.';

/** Older orders were given a sample address by the form. Show the real one in its place. */
export const shipToOf = (address?: string | null): string =>
    !address?.trim() || /No\. ?123, St\. ?456/i.test(address) ? COMPANY_SHIP_TO : address;

/** The term agreed with a vendor: from the vendor's own record, else from the latest order. */
export function vendorTerm(vendor: Pick<Vendor, 'id' | 'payment_terms'>, orders?: PurchaseOrder[] | null): string {
    const latest = (orders ?? []).filter(o => o.vendor_id === vendor.id && o.payment_term).sort((a, b) => String(b.order_date ?? '').localeCompare(String(a.order_date ?? '')))[0];
    return toPaymentTerm(vendor.payment_terms) || latest?.payment_term || '';
}

type Items = Partial<PurchaseOrderItem>[];
const isProduct = (i: Partial<PurchaseOrderItem>) => !i.is_promotion && !!(i.item_number || i.model_name || i.description);
const nameOf = (i: Partial<PurchaseOrderItem>) => i.model_name || i.item_number || `line ${i.line_number}`;

/** The first thing that stops a new or unfinished order from being saved. A completed one can always be saved. */
export function purchaseOrderProblem(po: Partial<PurchaseOrder>, savedStatus?: string): string | null {
    if (savedStatus === 'Completed' || po.status === 'Cancelled') return null;
    if (!po.order_date) return 'Fill in the order date.';
    if (!po.payment_term) return 'Choose the payment term. The due date of the bill follows from it.';
    if (po.delivery_date && po.delivery_date < po.order_date) return 'The delivery date is before the order date.';
    return null;
}

/** Shown on the form. None of these stops the order from being saved. */
export function purchaseOrderWarnings(po: Partial<PurchaseOrder>, items: Items, pricelist?: PricelistItem[] | null): string[] {
    const out: string[] = [];
    const say = (list: Items, text: (names: string) => string) => {
        if (list.length) out.push(text(list.length > 3 ? `${list.slice(0, 3).map(nameOf).join(', ')} and ${list.length - 3} more` : list.map(nameOf).join(', ')));
    };
    const products = items.filter(isProduct);
    if (po.delivery_date && po.order_date && po.delivery_date < po.order_date) out.push('The delivery date is before the order date.');
    for (const i of products) {
        const typed = parseSerials(i.serial_number).length;
        if (typed && typed !== Number(i.qty)) out.push(`${nameOf(i)}: ${typed} serial number${typed === 1 ? '' : 's'} for ${Number(i.qty) || 0} units.`);
    }
    if (po.status === 'Completed') say(products.filter(i => /laptop|desktop|monitor/i.test(i.category ?? '') && !parseSerials(i.serial_number).length), n => `No serial numbers: ${n}.`);
    say(products.filter(i => i.warranty_months === null || i.warranty_months === undefined || String(i.warranty_months) === ''), n => `No warranty: ${n}.`);
    const codes = new Set((pricelist ?? []).map(p => (p.Code ?? '').trim().toLowerCase()));
    if (pricelist?.length) say(products.filter(i => i.item_number?.trim() && !codes.has(i.item_number.trim().toLowerCase())), n => `Item code not in the pricelist: ${n}.`);
    say(products.filter(i => !i.item_number?.trim()), n => `No item code: ${n}.`);
    say(products.filter(i => !Number(i.unit_price)), n => `Price is 0: ${n}.`);
    return out;
}

/** A new draft with the same vendor and goods. Whatever belongs to the first order alone is left out. */
export function duplicateOrder(po: PurchaseOrder, items: PurchaseOrderItem[], today: string): { header: Partial<PurchaseOrder>; items: PurchaseOrderItem[] } {
    const keep = ['vendor_id', 'vendor_name', 'vendor_address', 'vendor_contact', 'vendor_phone', 'vendor_email', 'payment_term', 'tax_type', 'currency'] as const;
    const header: Partial<PurchaseOrder> = { status: 'Draft', order_date: today, delivery_date: '', ship_to_address: shipToOf(po.ship_to_address) };
    for (const k of keep) if (po[k]) (header as any)[k] = po[k];
    return {
        header,
        items: items.map((i, n) => ({
            line_number: i.is_promotion ? i.line_number : n + 1, item_number: i.item_number, model_name: i.model_name, brand: i.brand, category: i.category,
            description: i.description, qty: i.qty, unit_price: i.unit_price, warranty_months: i.warranty_months, is_promotion: i.is_promotion, serial_number: '',
        })),
    };
}

export interface OrderBill { bill_number: string; status: string; due_date?: string | null }

/** One word for where the supplier's bill stands. */
export function billState(po: Pick<PurchaseOrder, 'status'>, bill: OrderBill | undefined, today: string): 'Paid' | 'Overdue' | 'Unpaid' | 'Draft' | 'No bill' | '' {
    if (!bill) return po.status === 'Completed' ? 'No bill' : '';
    if (bill.status === 'paid') return 'Paid';
    if (bill.status === 'draft') return 'Draft';
    return bill.due_date && bill.due_date < today ? 'Overdue' : 'Unpaid';
}
