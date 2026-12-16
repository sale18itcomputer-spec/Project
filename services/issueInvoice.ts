/**
 * Saves an invoice that has not been issued yet: as a draft, issued, or cancelled. Everything that
 * belongs to it is saved in one go or not at all: its number, the invoice, the stock it uses, its
 * serial numbers, the deposit entry and receipt, and its journal entry.
 *
 * Changing an invoice that is already issued goes through reconcileInvoiceEdit.
 */
import { Invoice, Receipt } from '../types';
import { supabase } from '../lib/supabase';
import { buildDepositEntry, buildInvoiceEntry, normalizeBrand } from './accountingApi';
import { invoicePrefix, prepareRow, resolveTableByBase } from './api';
import { buildDepositReceipt } from './depositReceipt';
import { stockShortfallMessage, taxTypeOrFilter, wantTaxTypeFor } from './inventoryApi';
import { fingerprint, saveAll, SaveStep } from './saveAll';
import { allocate, countByLot, lotsOnHand, placeSerials, StockLot, StockTake } from './stock';
import { parseSerials } from '../utils/serials';
import { toYmd } from '../utils/time';

export interface IssueInvoiceParams {
    ticket: string;
    /** The invoice row as it will be stored. A new invoice gets its number from the database. */
    row: Record<string, any>;
    items: any[];
    /** The saved draft, or null for a new invoice. */
    draft?: Invoice | null;
    isService: boolean;
    isB2B?: boolean;
    /** yyyy-mm-dd */
    date: string;
    totals: { grandTotal: number; tax: number };
    /** item code -> brand, from the pricelist */
    brandByCode: Map<string, string>;
    createdBy: string;
    /** Cash or bank account the deposit went into. Required when a deposit invoice is issued. */
    depositAccount?: string;
    /** Number series, when it is not the one of the invoice type (POS sales). */
    series?: { prefix: string; digits: number };
    /** Refuse a sale that leaves more serial numbers in stock than units. */
    everyUnitNeedsItsSerial?: boolean;
}

export interface IssuedInvoice {
    invNo: string;
    depositReceipt?: Receipt;
    stockChanged: boolean;
    serialsChanged: boolean;
}

interface SerialRow { id: string; serial_number: string; stock_status: string; so_no: string | null; warranty_period_months: number | null; inventory_id: string | null }
interface SerialUse { serial: string; brand: string; modelName: string; description: string; lotId: string | null; months: number }

const STOCK_CHANGED = 'changed while this invoice was being saved';

const addMonths = (date: string, months: number): string => {
    const d = new Date(date + 'T00:00:00');
    d.setMonth(d.getMonth() + (Number(months) || 0));
    return toYmd(d);
};

/** What the deposit receipt says, from the account it went into. */
const methodOf = (account?: string) => account === '10100' ? 'Cash' : account === '11800' ? 'Cheque' : 'Bank Transfer';

const parseItems = (raw: unknown): any[] => {
    try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return Array.isArray(v) ? v : []; } catch { return []; }
};

/** Every serial on a document, including the parts of PC builds. */
const serialsOf = (items: any[]): string[] => items.filter(i => !i.isPromotion)
    .flatMap(i => i.isPCBuild ? (i.buildComponents || []).flatMap((c: any) => parseSerials(c.serialNumber)) : parseSerials(i.serialNumber));

async function readSerials(serials: string[]): Promise<Map<string, SerialRow>> {
    const found = new Map<string, SerialRow>();
    const wanted = [...new Set(serials)];
    for (let i = 0; i < wanted.length; i += 150) {
        const { data, error } = await supabase.from('serial_numbers')
            .select('id, serial_number, stock_status, so_no, warranty_period_months, inventory_id').in('serial_number', wanted.slice(i, i + 150));
        if (error) throw new Error(`Could not read serial numbers: ${error.message}`);
        for (const r of (data ?? []) as SerialRow[]) found.set(r.serial_number, r);
    }
    return found;
}

/** The stock a document uses. Lines share the same purchases, so one unit is never counted twice. */
class StockUse {
    private lots = new Map<string, StockLot & { left: number }>();
    private queries = new Map<string, string[]>();
    constructor(private taxFilter: string, private ownLot: Map<string, string>) {}

    async take(code: string | undefined, model: string | undefined, qty: number, serials: string[]) {
        const key = JSON.stringify([code, model]);
        if (!this.queries.has(key)) {
            const found = await lotsOnHand(code, model, this.taxFilter);
            for (const l of found) if (!this.lots.has(l.id)) this.lots.set(l.id, { ...l, left: Number(l.qty) });
            this.queries.set(key, found.map(l => l.id));
        }
        const lots = this.queries.get(key)!.map(id => this.lots.get(id)!);
        const own = new Map(serials.filter(s => this.ownLot.has(s)).map(s => [s, this.ownLot.get(s)!]));
        const { takes, short } = allocate(lots.map(l => ({ ...l, qty: l.left })), qty, countByLot(own.values()));
        for (const t of takes) this.lots.get(t.lotId)!.left -= t.qty;
        return { takes, short, lotOfSerial: placeSerials(serials, own, takes), brand: takes.find(t => t.brand)?.brand ?? null };
    }

    /** A unit with a serial number on file must be sold by that number, or the serial stays on sale without its unit. */
    async checkSerials(sold: string[]): Promise<void> {
        const used = [...this.lots.values()].filter(l => l.left !== Number(l.qty));
        if (!used.length) return;
        const { data, error } = await supabase.from('serial_numbers').select('serial_number, inventory_id').in('inventory_id', used.map(l => l.id)).in('stock_status', ['In Stock', 'Reserved']);
        if (error) throw new Error(`Could not read serial numbers: ${error.message}`);
        for (const l of used) {
            const left = (data ?? []).filter(r => r.inventory_id === l.id && !sold.includes(r.serial_number)).length;
            if (left > l.left) throw new Error(`Choose the serial number of each ${l.model_name || l.code || 'unit'} being sold. Nothing was saved.`);
        }
    }

    steps(docNo: string, by: string): SaveStep[] {
        return [...this.lots.values()].filter(l => l.left !== Number(l.qty)).flatMap((l): SaveStep[] => [
            {
                do: 'update', table: 'inventory', match: { id: l.id, qty: l.qty }, set: { qty: l.left, status: l.left > 0 ? 'In Stock' : 'Out of Stock' },
                message: `The stock of ${l.code || 'an item'} ${STOCK_CHANGED}. Nothing was saved. Please try again.`,
            },
            { do: 'insert', table: 'stock_moves', row: { doc_no: docNo, inventory_id: l.id, qty: l.left - Number(l.qty), unit_price: Number(l.unit_price) || 0, by_user: by } },
        ]);
    }
}

/** Reads what is needed and works out every step. Saves nothing. */
export async function planInvoice(p: IssueInvoiceParams): Promise<{ steps: SaveStep[]; stockChanged: boolean; serialsChanged: boolean }> {
    if (p.draft && p.draft.Status !== 'Draft') throw new Error(`${p.draft['Inv No']} has already been issued`);
    const table = resolveTableByBase('invoices', p.isB2B);
    const status = p.row.Status;
    const soNo = p.row['SO No'] || '';
    const invNo = p.draft ? String(p.draft['Inv No']) : '{{inv}}';
    const row = prepareRow('Invoices', { ...p.row, 'Inv No': invNo }, p.isB2B);

    const steps: SaveStep[] = p.draft
        ? [{ do: 'update', table, match: { 'Inv No': invNo, Status: 'Draft' }, set: row, message: `${invNo} was changed or issued by someone else. Nothing was saved. Reload to see it.` }]
        : [{ do: 'number', ...(p.series ?? { prefix: invoicePrefix(p.isService ? 'Service' : p.row.Taxable || 'NON-VAT') }), as: 'inv' }, { do: 'insert', table, row }];

    const before = serialsOf(parseItems(p.draft?.ItemsJSON)), now = status === 'Cancel' ? [] : serialsOf(p.items);
    const onFile = await readSerials([...before, ...now]);
    const buyer = { company_name: p.row['Company Name'] || '', contact_name: p.row['Contact Name'] || '' };
    /** Changes serials only if they still have the status they were read with. */
    const setSerials = (list: SerialRow[], set: Record<string, any>) => {
        if (list.length) steps.push({
            do: 'update', table: 'serial_numbers', match: { id: list.map(r => r.id), stock_status: [...new Set(list.map(r => r.stock_status))] }, set, rows: list.length,
            message: `A serial number ${STOCK_CHANGED}. Nothing was saved. Please try again.`,
        });
    };

    // Serials this draft was holding and no longer uses are free again.
    const released = [...new Set(before)].filter(s => !now.includes(s)).map(s => onFile.get(s)).filter((r): r is SerialRow => r?.stock_status === 'Reserved');
    setSerials(released, { stock_status: 'In Stock', so_no: '', company_name: '', contact_name: '' });

    if (status === 'Cancel') return { steps, stockChanged: false, serialsChanged: released.length > 0 };
    if (status === 'Draft') {
        const hold = [...new Set(now)].map(s => onFile.get(s)).filter((r): r is SerialRow => r?.stock_status === 'In Stock');
        setSerials(hold, { stock_status: 'Reserved', so_no: soNo || invNo, ...buyer });
        return { steps, stockChanged: false, serialsChanged: released.length + hold.length > 0 };
    }

    // ── Issuing ──────────────────────────────────────────────────────────────
    for (const sn of new Set(now)) {
        const r = onFile.get(sn);
        if (r?.so_no && r.so_no !== soNo && r.so_no !== p.draft?.['Inv No'] && (r.stock_status === 'Sold' || r.stock_status === 'Reserved')) {
            throw new Error(`Serial ${sn} is already ${r.stock_status === 'Sold' ? 'sold' : 'reserved'} on ${r.so_no}. Nothing was saved.`);
        }
    }

    const deposit = Math.round((Number(p.row.Deposit) || 0) * 100) / 100;
    const stock = new StockUse(taxTypeOrFilter(wantTaxTypeFor(p.row.Taxable)), new Map([...onFile].filter(([, r]) => r.inventory_id).map(([sn, r]) => [sn, r.inventory_id!])));
    const revenue: Record<string, number> = {};
    const costs: { brand: string; qty: number; unit_price: number; cogsBrand?: string; label?: string }[] = [];
    const uses: SerialUse[] = [];
    const missing: { label: string; requested: number; available: number }[] = [];
    const earn = (brand: string, amount: number) => { revenue[brand] = (revenue[brand] ?? 0) + amount; };

    const take = async (line: any, qty: number, serials: string[]) => {
        const code = line.itemCode?.trim() || undefined, model = line.modelName?.trim() || undefined;
        if (serials.length > qty) throw new Error(`${model || code}: ${serials.length} serial numbers for ${qty} unit${qty === 1 ? '' : 's'}. Nothing was saved.`);
        if (!code && !model) return null;
        const used = await stock.take(code, model, qty, serials);
        // Only a deposit invoice may be issued ahead of its goods.
        if (code && used.short > 0 && !(deposit > 0.005)) missing.push({ label: model || code, requested: qty, available: qty - used.short });
        return used.takes.length ? used : null;
    };
    /** The stock account to credit is the one the purchase was booked in, whatever the pricelist says today. */
    const heldUnder = (t: StockTake) => normalizeBrand(t.brand || 'Other Accessories');
    const monthsOf = (takes: StockTake[] | undefined, lotId?: string) => takes?.find(t => t.lotId === lotId)?.warrantyMonths ?? 12;

    for (const item of p.items) {
        if (item.isPromotion) continue;

        // A PC build is one line of revenue, but every part leaves its own stock and keeps its own warranty.
        if (item.isPCBuild) {
            if (Number(item.amount) > 0) earn('PC Build', Number(item.amount));
            for (const part of item.buildComponents || []) {
                const qty = Number(part.qty) || 0;
                if (qty <= 0) continue;
                const serials = parseSerials(part.serialNumber), code = part.itemCode?.trim();
                const used = await take(part, qty, serials);
                const listed = code && p.brandByCode.get(code);
                for (const t of used?.takes ?? []) costs.push({ brand: heldUnder(t), qty: t.qty, unit_price: t.unitCost, cogsBrand: 'PC Build', label: code || part.modelName });
                for (const serial of serials) uses.push({ serial, brand: listed || used?.brand || part.brand || '', modelName: part.modelName || '', description: item.description || '', lotId: used?.lotOfSerial.get(serial) ?? null, months: part.warrantyMonths ?? 12 });
            }
            continue;
        }

        const qty = Number(item.qty) || 0;
        if (qty <= 0) continue;
        const serials = parseSerials(item.serialNumber), code = item.itemCode?.trim(), model = item.modelName?.trim();
        const listed = code && p.brandByCode.get(code);
        // Service work never comes from stock. If it was outsourced, its cost is owed to the vendor.
        const used = p.isService ? null : await take(item, qty, serials);
        if (p.isService) {
            earn('Service', Number(item.amount) || 0);
            if (Number(item.vendorCost) > 0) costs.push({ brand: 'Service', qty: 1, unit_price: Number(item.vendorCost), cogsBrand: 'Service' });
        } else {
            const brand = code || model ? normalizeBrand(listed || used?.brand || 'Other Accessories') : 'Other Accessories';
            earn(brand, Number(item.amount) || 0);
            // Free items still leave stock, so they are in the entry too, at $0.00.
            for (const t of used?.takes ?? []) costs.push({ brand: heldUnder(t), qty: t.qty, unit_price: t.unitCost, cogsBrand: brand, label: code || model });
        }
        for (const serial of serials) {
            const lotId = used?.lotOfSerial.get(serial);
            uses.push({ serial, brand: listed || used?.brand || '', modelName: item.modelName || '', description: item.description || '', lotId: lotId ?? null, months: monthsOf(used?.takes, lotId) });
        }
    }
    if (missing.length) throw new Error(stockShortfallMessage(missing));

    if (p.everyUnitNeedsItsSerial) await stock.checkSerials(now);
    const stockSteps = stock.steps(invNo, p.createdBy);
    steps.push(...stockSteps);

    // Serials become Sold, with the customer and the warranty. Equal changes are sent together.
    const sale = (u: SerialUse, months: number) => ({
        brand: u.brand, model_name: u.modelName, description: u.description, inventory_id: u.lotId, so_no: soNo, ...buyer,
        warranty_start_date: p.date, warranty_period_months: months, warranty_end_date: addMonths(p.date, months), status: 'Active', stock_status: 'Sold',
    });
    const groups = new Map<string, { set: Record<string, any>; rows: SerialRow[] }>();
    for (const u of new Map(uses.map(u => [u.serial, u])).values()) {
        const r = onFile.get(u.serial);
        if (!r) { steps.push({ do: 'insert', table: 'serial_numbers', row: { serial_number: u.serial, ...sale(u, u.months), created_by: p.createdBy } }); continue; }
        const set = sale(u, r.warranty_period_months ?? u.months); // a warranty recorded at purchase wins
        const key = JSON.stringify(set);
        if (!groups.has(key)) groups.set(key, { set, rows: [] });
        groups.get(key)!.rows.push(r);
    }
    for (const g of groups.values()) setSerials(g.rows, g.set);

    if (deposit > 0.005) {
        if (!p.depositAccount) throw new Error('Choose the account the deposit was received in');
        steps.push({ do: 'entry', as: 'deposit_entry', ...buildDepositEntry({ invNo, depositAmount: deposit, entryDate: p.date, createdBy: p.createdBy, bankAccount: p.depositAccount }) });
        steps.push({ do: 'number', prefix: `OR${new Date().getFullYear()}-`, as: 'rv' });
        const receipt = buildDepositReceipt({ invoice: p.row, invNo, amount: deposit, isB2B: !!p.isB2B, createdBy: p.createdBy, date: p.date, paymentMethod: methodOf(p.depositAccount) });
        steps.push({ do: 'insert', table: resolveTableByBase('receipts', p.isB2B), row: prepareRow('Receipts', { ...receipt, 'RV No': '{{rv}}' }, p.isB2B), as: 'deposit_receipt' });
    }

    const cashback = p.items.filter(i => i.isPromotion).reduce((s, i) => s + (Number(i.amount) || 0), 0);
    steps.push({ do: 'entry', ...buildInvoiceEntry({
        invNo, entryDate: p.date, grandTotal: p.totals.grandTotal, taxAmount: p.totals.tax, isVAT: p.row.Taxable === 'VAT', createdBy: p.createdBy,
        brandAmounts: Object.entries(revenue).map(([brand, subtotal]) => ({ brand, subtotal })).filter(b => b.subtotal > 0.005),
        cashbackTotal: cashback || undefined, costItems: costs.length ? costs : undefined, depositAmount: deposit > 0.005 ? deposit : undefined,
    }) });
    return { steps, stockChanged: stockSteps.length > 0, serialsChanged: released.length + uses.length > 0 };
}

/** Someone sold from the same stock a moment earlier: look at what is left and try again. */
export async function retryIfStockMoved<T>(save: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try { return await save(); } catch (e: any) {
            if (attempt === 3 || !String(e?.message).includes(STOCK_CHANGED)) throw e;
        }
    }
}

export async function issueInvoice(p: IssueInvoiceParams): Promise<IssuedInvoice> {
    const about = ['invoice', p.draft?.['Inv No'] ?? 'new', p.row['Company Name'], p.totals.grandTotal, p.row.Status, p.date, fingerprint([p.row, p.items])].join(' | ');
    return retryIfStockMoved(async () => {
        const { steps, stockChanged, serialsChanged } = await planInvoice(p);
        const saved = await saveAll(p.ticket, about, steps, ['Invoices', ...(stockChanged ? ['Inventory'] : []), ...(serialsChanged ? ['Serial Numbers'] : []), ...(Number(p.row.Deposit) > 0 ? ['Receipts'] : [])]);
        return { invNo: p.draft ? String(p.draft['Inv No']) : saved.numbers.inv, depositReceipt: saved.rows.deposit_receipt as Receipt | undefined, stockChanged, serialsChanged };
    });
}
