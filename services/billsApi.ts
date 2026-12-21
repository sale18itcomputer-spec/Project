'use client';

import { supabase } from '../lib/supabase';
import { Bill, BillLine } from '../types';
import { selectInChunks } from '../lib/inChunks';
import { PAYMENT_METHOD_TO_ACCOUNT } from './accountingApi';
import { fingerprint, saveAll, SaveStep } from './saveAll';

export const getNextBillNumber = async (): Promise<string> => {
    const { data, error } = await supabase
        .from('bills')
        .select('bill_number')
        .like('bill_number', 'BILL-%');
    if (error || !data?.length) return 'BILL-0001';
    const max = data.reduce((m, row) => {
        const match = row.bill_number.match(/^BILL-(\d+)$/);
        const n = match ? parseInt(match[1], 10) : 0;
        return Math.max(m, n);
    }, 0);
    return `BILL-${String(max + 1).padStart(4, '0')}`;
};

/** Posted/paid bills whose AP is genuinely absent from the GL — a real
 *  integrity drift (BILL-0010/0011 before repair). Reads the precise
 *  bills_missing_journal_entry view (20260720_guard_bill_je_deletion.sql),
 *  which excludes bills that still have a journal entry referencing them by
 *  bill_number even if their link column was nulled — so a stale link on an
 *  already-booked bill (e.g. a paid QB import) does NOT false-alarm. The DB
 *  trigger prevents new drift; this surfaces any legacy case so it can't hide. */
export const fetchOrphanedBills = async (): Promise<{ bill_number: string; total_amount: number }[]> => {
    const { data, error } = await supabase
        .from('bills_missing_journal_entry')
        .select('bill_number, total_amount');
    if (error) return []; // view may not exist yet on an un-migrated env — fail quiet, don't block the tab
    return (data ?? []) as { bill_number: string; total_amount: number }[];
};

export const fetchBills = async (): Promise<Bill[]> => {
    const { data: bills, error } = await supabase
        .from('bills')
        .select('*')
        .order('bill_date', { ascending: false });
    if (error) throw new Error(error.message);
    if (!bills?.length) return [];

    const ids = bills.map(b => b.id);
    // Batched: a single .in() with every id overflows the request URL as bills grow.
    const lines = await selectInChunks<BillLine>(ids, chunk => supabase
        .from('bill_lines')
        .select('*')
        .in('bill_id', chunk));

    return bills.map(bill => ({
        ...bill,
        lines: lines.filter((l: BillLine) => l.bill_id === bill.id),
    }));
};

export type BillLineInput = Omit<BillLine, 'id' | 'bill_id' | 'created_at' | 'description'> & { description: string };
type BillHeader = Omit<Bill, 'id' | 'lines' | 'created_at' | 'updated_at'>;
const cents = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;

/** What is owed: the lines, less the Purchase Discount ones. Negative = a credit from the supplier. */
export const billTotal = (lines: Pick<BillLine, 'account_number' | 'amount'>[]): number =>
    cents(lines.reduce((s, l) => s + (l.account_number === '70200' ? -1 : 1) * Number(l.amount), 0));

/** The journal entry of a bill: DR stock/expense, CR Purchase Discount, CR Accounts Payable. A supplier credit debits Accounts Payable. */
export function buildBillEntry(
    bill: Pick<Bill, 'bill_number' | 'bill_date' | 'vendor_name' | 'description' | 'vendor_reference'>,
    lines: Pick<BillLine, 'account_number' | 'amount' | 'description'>[], createdBy: string,
) {
    const name = bill.vendor_name || bill.description, total = billTotal(lines);
    return {
        header: {
            entry_date: bill.bill_date,
            // The supplier's own number goes in the description, never in `reference`: that is the
            // bill's number, and changing it is what booked BILL-0021..0030 twice.
            description: `Bill — ${name} — ${bill.bill_number}${bill.vendor_reference ? ` — ${bill.vendor_reference}` : ''}`,
            reference: bill.bill_number, created_by: createdBy, is_posted: true, source: 'bill',
        },
        lines: [
            ...lines.filter(l => l.account_number !== '70200').map(l => ({ account_number: l.account_number, description: `${l.description || bill.description} — ${bill.bill_number}`, debit: Number(l.amount), credit: 0 })),
            ...lines.filter(l => l.account_number === '70200').map(l => ({ account_number: '70200', description: `Purchase Discount — ${bill.bill_number}`, debit: 0, credit: Number(l.amount) })),
            { account_number: '20000', description: `AP — ${name} — ${bill.bill_number}`, debit: total < 0 ? -total : 0, credit: total < 0 ? 0 : total },
        ],
    };
}

async function loadBill(match: { id: string } | { bill_number: string }): Promise<Bill> {
    const { data: bill, error } = await supabase.from('bills').select('*').match(match).single();
    if (error) throw new Error(error.message);
    const { data: lines, error: linesErr } = await supabase.from('bill_lines').select('*').eq('bill_id', bill.id);
    if (linesErr) throw new Error(linesErr.message);
    return { ...bill, lines: lines ?? [] };
}

/** One purchase order has one bill. Completing the order may have booked it already. */
async function refuseSecondBill(po: string | undefined, ownId?: string): Promise<void> {
    if (!po?.trim()) return;
    const { data, error } = await supabase.from('bills').select('id, bill_number, status, total_amount').eq('po_reference', po);
    if (error) throw new Error(error.message);
    const other = (data ?? []).find(b => b.id !== ownId && Number(b.total_amount) >= 0);
    if (other) throw new Error(`${po} already has a bill: ${other.bill_number} (${other.status})`);
}

const lineSteps = (id: string, lines: BillLineInput[]): SaveStep[] => lines.map(l => ({ do: 'insert', table: 'bill_lines', row: { ...l, bill_id: id } }));

/** A new bill, as a draft. Its number is given by the database. */
export const createBill = async (ticket: string, header: BillHeader, lines: BillLineInput[]): Promise<Bill> => {
    await refuseSecondBill(header.po_reference);
    const id = crypto.randomUUID();
    const { numbers } = await saveAll(ticket, `bill | new | ${header.vendor_name} | ${header.total_amount} | ${fingerprint([header, lines])}`, [
        { do: 'number', prefix: 'BILL-', digits: 4, as: 'bill' },
        { do: 'insert', table: 'bills', row: { ...header, id, bill_number: '{{bill}}', status: 'draft' } },
        ...lineSteps(id, lines),
    ]);
    return loadBill({ bill_number: numbers.bill });
};

export const updateBill = async (ticket: string, id: string, updates: Partial<Bill>, lines: BillLineInput[]): Promise<Bill> => {
    await refuseSecondBill(updates.po_reference, id);
    const { bill_number: _n, status: _s, journal_entry_id: _j, payment_journal_id: _p, lines: _l, ...set } = updates;
    await saveAll(ticket, `bill | ${updates.bill_number} | ${updates.total_amount} | ${fingerprint([set, lines])}`, [
        { do: 'update', table: 'bills', match: { id, status: 'draft' }, set, message: 'This bill is no longer a draft. Nothing was saved. Reload and try again.' },
        { do: 'delete', table: 'bill_lines', match: { bill_id: id }, rows: null },
        ...lineSteps(id, lines),
    ]);
    return loadBill({ id });
};

export const deleteBill = async (id: string): Promise<void> => {
    const { data: bill, error: checkErr } = await supabase
        .from('bills').select('status').eq('id', id).maybeSingle();
    if (checkErr) throw new Error(checkErr.message);
    if (bill?.status !== 'draft') throw new Error('Only draft bills can be deleted.');
    await supabase.from('bill_lines').delete().eq('bill_id', id);
    const { error } = await supabase.from('bills').delete().eq('id', id);
    if (error) throw new Error(error.message);
};

const POST_CHANGED = 'was changed by someone else. Nothing was saved. Reload and try again.';

export const postBill = async (ticket: string, id: string, createdBy: string): Promise<Bill> => {
    const bill = await loadBill({ id });
    if (bill.status !== 'draft') throw new Error('Bill is already posted.');
    const lines = bill.lines ?? [], total = billTotal(lines);
    if (!lines.length) throw new Error('Add at least one line before posting.');
    if (Math.abs(total) < 0.005) throw new Error('The bill total cannot be zero.');

    // An older purchase order may have its own journal entry: use that one, or stock and the
    // amount owed would be booked twice.
    let poEntry: string | undefined;
    if (bill.po_reference) {
        await refuseSecondBill(bill.po_reference, id);
        const { data, error } = await supabase.from('journal_entries').select('id').eq('source', 'purchase_order').eq('reference', bill.po_reference).maybeSingle();
        if (error) throw new Error(error.message);
        poEntry = data?.id;
    }
    const steps: SaveStep[] = poEntry ? [] : [{ do: 'entry', as: 'bill_entry', replace: true, ...buildBillEntry(bill, lines, createdBy) }];
    steps.push({ do: 'update', table: 'bills', match: { id, status: 'draft' }, set: { status: 'posted', journal_entry_id: poEntry ?? '{{bill_entry_id}}', total_amount: total }, message: `${bill.bill_number} ${POST_CHANGED}` });
    await saveAll(ticket, `post bill | ${bill.bill_number} | ${total}`, steps);
    return loadBill({ id });
};

/** Back to a draft for correction. Its journal entry is unposted with it, and filled in again when the bill is posted. */
export const unpostBill = async (ticket: string, id: string): Promise<Bill> => {
    const bill = await loadBill({ id });
    if (bill.status !== 'posted') throw new Error('Bill is not posted.');
    const steps: SaveStep[] = [{ do: 'update', table: 'bills', match: { id, status: 'posted' }, set: { status: 'draft', journal_entry_id: null }, message: `${bill.bill_number} ${POST_CHANGED}` }];
    if (bill.journal_entry_id) {
        const { data: je, error } = await supabase.from('journal_entries').select('source').eq('id', bill.journal_entry_id).maybeSingle();
        if (error) throw new Error(error.message);
        // The entry of an older purchase order is shared with that order: leave it.
        if (je?.source === 'bill') steps.push({ do: 'update', table: 'journal_entries', match: { id: bill.journal_entry_id }, set: { is_posted: false } });
    }
    await saveAll(ticket, `unpost bill | ${bill.bill_number}`, steps);
    return loadBill({ id });
};

/** Pays a bill. For a supplier credit it is the money received back, or taken off the next payment. */
export const markBillPaid = async (
    ticket: string, id: string,
    params: { paymentDate: string; paymentMethod: string; paymentReference?: string; bankAccount?: string; createdBy: string },
): Promise<Bill> => {
    const bill = await loadBill({ id });
    if (bill.status !== 'posted') throw new Error('Bill must be posted before marking as paid.');
    const total = Number(bill.total_amount), side = (owed: number) => ({ debit: owed > 0 ? owed : 0, credit: owed < 0 ? -owed : 0 });
    await saveAll(ticket, `pay bill | ${bill.bill_number} | ${total} | ${fingerprint(params)}`, [
        { do: 'entry', as: 'payment', header: {
            entry_date: params.paymentDate, description: `Bill Payment — ${bill.vendor_name || bill.description} — ${bill.bill_number}`,
            reference: bill.bill_number, created_by: params.createdBy, is_posted: true, source: 'bill',
        }, lines: [
            { account_number: '20000', description: `AP cleared — ${bill.bill_number}`, ...side(total) },
            { account_number: params.bankAccount || PAYMENT_METHOD_TO_ACCOUNT[params.paymentMethod] || '11100', description: `Payment — ${bill.bill_number}`, ...side(-total) },
        ] },
        { do: 'update', table: 'bills', match: { id, status: 'posted' }, set: {
            status: 'paid', payment_journal_id: '{{payment_id}}', payment_date: params.paymentDate, payment_method: params.paymentMethod, payment_reference: params.paymentReference ?? null,
        }, message: `${bill.bill_number} ${POST_CHANGED}` },
    ]);
    return loadBill({ id });
};
