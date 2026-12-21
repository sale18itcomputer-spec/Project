/**
 * Voids an issued invoice: its units go back to the purchases they came from, its serial numbers are
 * In Stock again, its journal entries are cancelled out by a new one, and it is marked Cancel. All
 * of it in one save, or nothing. The invoice is kept, so its number stays in the sequence.
 */
import { supabase } from '../lib/supabase';
import { Invoice } from '../types';
import { resolveTableByBase } from './api';
import { computeInvoiceEditDelta } from './reconcileInvoiceEdit';
import { saveAll, SaveStep } from './saveAll';
import { planReturn } from './stock';

type Row = Record<string, any>;
const cents = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Everything that books, corrects or cancels the sale itself. */
const SALE_SOURCES = ['invoice', 'cogs_backfill', 'invoice-edit-adjustment', 'invoice-void'];

async function rows(query: PromiseLike<{ data: any[] | null; error: { message: string } | null }>, what: string): Promise<Row[]> {
    const { data, error } = await query;
    if (error) throw new Error(`Could not read ${what}: ${error.message}. Nothing was changed.`);
    return data ?? [];
}

/** Why this invoice may not be voided, or null. A payment has to be settled first, or it is left without its sale. */
export function voidProblem(invNo: string, status: string | undefined, receipts: Row[] | null | undefined): string | null {
    if (status === 'Cancel') return `${invNo} is already cancelled.`;
    const live = (receipts ?? []).filter(r => r.Status !== 'Cancelled' && r.Status !== 'Draft' && Math.abs(Number(r.Amount) || 0) > 0.005);
    const list = (found: Row[]) => found.map(r => `${r['RV No']} (${money(Number(r.Amount))})`).join(', ');
    const paid = live.filter(r => r['Inv No'] === invNo), used = live.filter(r => r.credit_memo_no === invNo);
    if (paid.length) return `${invNo} has been paid: ${list(paid)}. It cannot be voided. If the account was wrong, use Change Account on the receipt. If the money was given back, use Cancel Receipt first.`;
    if (used.length) return `Credit note ${invNo} is used on ${[...new Set(used.map(r => r['Inv No']))].join(', ')}: ${list(used)}. Cancel that receipt first.`;
    return null;
}

export interface VoidParams { ticket: string; invoice: Invoice; createdBy: string; brandByCode: Map<string, string>; isB2B?: boolean }
export interface VoidResult { restocked: boolean; serialsReverted: boolean; entry?: string }

export async function planVoid(p: VoidParams): Promise<{ steps: SaveStep[]; restocked: boolean; serialsReverted: boolean }> {
    const invNo = p.invoice['Inv No'], invoices = resolveTableByBase('invoices', p.isB2B), receipts = resolveTableByBase('receipts', p.isB2B);
    const [row] = await rows(supabase.from(invoices).select('*').eq('Inv No', invNo), 'the invoice');
    if (!row) throw new Error(`${invNo} no longer exists`);
    const problem = voidProblem(invNo, row.Status, [
        ...await rows(supabase.from(receipts).select('*').eq('Inv No', invNo), 'its receipts'),
        ...await rows(supabase.from(receipts).select('*').eq('credit_memo_no', invNo), 'its receipts'),
    ]);
    if (problem) throw new Error(problem);
    if (row.Status === 'Draft') throw new Error(`${invNo} is a draft: delete it instead`);

    let items: any[] = [];
    try { items = typeof row.ItemsJSON === 'string' ? JSON.parse(row.ItemsJSON) : row.ItemsJSON ?? []; } catch { throw new Error(`The items of ${invNo} cannot be read. Nothing was changed.`); }
    const delta = computeInvoiceEditDelta(items, [], p.brandByCode);
    const steps: SaveStep[] = [];

    const back = new Map<string, { qty: number; unitCost: number }>();
    for (const { code, model, delta: d, removed } of delta.units) {
        if (d >= 0) continue;
        for (const r of await planReturn({ docNo: invNo, code, model, qty: -d, serials: removed })) {
            back.set(r.lotId, { qty: (back.get(r.lotId)?.qty ?? 0) + r.qty, unitCost: r.unitCost });
        }
    }
    const lots = back.size ? await rows(supabase.from('inventory').select('id, qty').in('id', [...back.keys()]), 'stock') : [];
    for (const lot of lots) {
        const { qty, unitCost } = back.get(lot.id)!;
        steps.push({ do: 'update', table: 'inventory', match: { id: lot.id, qty: lot.qty }, set: { qty: Number(lot.qty) + qty, status: 'In Stock', updated_at: new Date().toISOString() } });
        steps.push({ do: 'insert', table: 'stock_moves', row: { doc_no: invNo, inventory_id: lot.id, qty, unit_price: unitCost, by_user: p.createdBy } });
    }

    // Only units still linked to this sale, never one that was sold again on another document.
    const serials = delta.removedSerials.length ? await rows(supabase.from('serial_numbers').select('id, stock_status, so_no').in('serial_number', delta.removedSerials), 'serial numbers') : [];
    const ours = serials.filter(s => s.stock_status === 'Sold' && (!s.so_no || s.so_no === invNo || s.so_no === row['SO No'] || (!row['SO No'] && String(s.so_no).startsWith('SO-'))));
    for (const s of ours) {
        steps.push({ do: 'update', table: 'serial_numbers', match: { id: s.id, stock_status: 'Sold' }, set: { stock_status: 'In Stock', so_no: '', company_name: '', contact_name: '', warranty_start_date: null, warranty_end_date: null } });
    }

    // The exact opposite of what the ledger holds for this sale, whatever was corrected since.
    const entries = (await rows(supabase.from('journal_entries').select('id, entry_number, source, is_posted').eq('reference', invNo).in('source', SALE_SOURCES), 'its journal entries')).filter(e => e.is_posted);
    const lines = entries.length ? await rows(supabase.from('journal_entry_lines').select('account_number, debit, credit').in('journal_entry_id', entries.map(e => e.id)), 'its journal lines') : [];
    const net = new Map<string, number>();
    for (const l of lines) net.set(l.account_number, cents((net.get(l.account_number) ?? 0) + cents(l.debit) - cents(l.credit)));
    const open = [...net].filter(([, v]) => Math.abs(v) > 0.004);
    if (open.length) {
        const sale = entries.find(e => e.source === 'invoice')?.entry_number ?? invNo;
        steps.push({ do: 'entry', as: 'void', header: {
            entry_date: String(row['Inv Date'] || new Date().toISOString()).slice(0, 10), description: `Void: Invoice ${invNo} (reverse ${sale})`, reference: invNo, created_by: p.createdBy, is_posted: true, source: 'invoice-void',
        }, lines: open.map(([account_number, v]) => ({ account_number, description: `Void ${invNo} — reverse ${sale}`, debit: v < 0 ? -v : 0, credit: v > 0 ? v : 0 })) });
    }
    steps.push({ do: 'update', table: invoices, match: { 'Inv No': invNo, Status: row.Status }, set: { Status: 'Cancel' } });
    return { steps, restocked: lots.length > 0, serialsReverted: ours.length > 0 };
}

export async function voidInvoice(p: VoidParams): Promise<VoidResult> {
    const { steps, restocked, serialsReverted } = await planVoid(p);
    const { numbers } = await saveAll(p.ticket, `void | ${p.invoice['Inv No']} | ${p.invoice.Amount}`, steps, ['Invoices', ...(restocked ? ['Inventory'] : []), ...(serialsReverted ? ['Serial Numbers'] : [])]);
    return { restocked, serialsReverted, entry: numbers.void };
}
