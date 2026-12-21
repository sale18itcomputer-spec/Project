/**
 * Corrects a payment that was already recorded: the wrong account was chosen, or it has to be
 * cancelled. The receipt and its journal entry change together or not at all. The invoice, its stock
 * and its serial numbers are never touched.
 */
import { supabase } from '../lib/supabase';
import { Receipt } from '../types';
import { prepareRow, resolveTableByBase } from './api';
import { saveAll, SaveStep } from './saveAll';
import { CREDIT_MEMO_METHOD } from '../utils/creditMemo';

type Row = Record<string, any>;

async function rows(query: PromiseLike<{ data: any[] | null; error: { message: string } | null }>, what: string): Promise<Row[]> {
    const { data, error } = await query;
    if (error) throw new Error(`Could not read ${what}: ${error.message}. Nothing was changed.`);
    return data ?? [];
}

export interface RecordedPayment {
    receipt: Row;
    /** Null for a credit memo: no money came in, so nothing was booked. */
    entry: Row | null;
    lines: Row[];
    /** The one line that says where the money went, if there is exactly one. */
    bankLine: Row | null;
    /** Later entries that moved this same money on to another account. */
    movedOn: { entry_number: string; description: string }[];
}

/** The receipt as it is now, with its journal entry. Throws when it cannot be corrected here. */
export async function readRecordedPayment(rvNo: string, isB2B?: boolean): Promise<RecordedPayment> {
    const [receipt] = await rows(supabase.from(resolveTableByBase('receipts', isB2B)).select('*').eq('RV No', rvNo), 'the receipt');
    if (!receipt) throw new Error(`${rvNo} no longer exists`);
    if (receipt.Status !== 'Issued') throw new Error(`${rvNo} is ${String(receipt.Status).toLowerCase()} and cannot be changed`);
    if (receipt['Payment Method'] === CREDIT_MEMO_METHOD) return { receipt, entry: null, lines: [], bankLine: null, movedOn: [] };

    // The deposit of an invoice is booked under the invoice's number.
    const deposit = receipt.receipt_type === 'deposit';
    const [entry, ...more] = await rows(supabase.from('journal_entries').select('*').eq('reference', deposit ? receipt['Inv No'] : rvNo).eq('source', deposit ? 'deposit_receipt' : 'receipt'), 'its journal entry');
    if (!entry || more.length) throw new Error(`${rvNo} has ${entry ? 'more than one journal entry' : 'no journal entry of its own'}. Ask for it to be checked first`);
    if (!entry.is_posted) throw new Error(`${entry.entry_number} of ${rvNo} is unposted. Post it first in Journal Entries`);
    const lines = await rows(supabase.from('journal_entry_lines').select('*').eq('journal_entry_id', entry.id), 'its journal lines');
    const banks = await rows(supabase.from('chart_of_accounts').select('account_number').eq('account_type', 'Bank'), 'the accounts');
    const money = lines.filter(l => Number(l.debit) > 0.005 && banks.some(b => b.account_number === l.account_number));
    const bankLine = money.length === 1 ? money[0] : null;

    const movedOn: RecordedPayment['movedOn'] = [];
    if (bankLine && receipt['Inv No']) {
        const manual = await rows(supabase.from('journal_entries').select('id, entry_number, description').eq('source', 'manual').eq('is_posted', true).ilike('description', `%${receipt['Inv No']}%`), 'later transfers');
        const out = manual.length ? await rows(supabase.from('journal_entry_lines').select('journal_entry_id, account_number, credit').in('journal_entry_id', manual.map(m => m.id)).eq('account_number', bankLine.account_number), 'later transfers') : [];
        for (const m of manual) if (out.some(l => l.journal_entry_id === m.id && Number(l.credit) > 0.005)) movedOn.push({ entry_number: m.entry_number, description: m.description });
    }
    return { receipt, entry, lines, bankLine, movedOn };
}

const methodFor = (account: string, now: string): string =>
    account === '10100' ? 'Cash' : account === '11800' ? 'Cheque' : now === 'Cash' || now === 'Cheque' ? 'Bank Transfer' : now;

/** The money went into another account than the one that was chosen. */
export async function changeReceiptAccount(p: { ticket: string; rvNo: string; account: string; isB2B?: boolean }): Promise<Partial<Receipt>> {
    const { receipt, entry, lines, bankLine } = await readRecordedPayment(p.rvNo, p.isB2B);
    if (!entry) throw new Error(`${p.rvNo} was settled with a credit memo: no money was received`);
    if (!bankLine) throw new Error(`${p.rvNo} was not received in one single account. Correct ${entry.entry_number} in Journal Entries`);
    if (bankLine.account_number === p.account) throw new Error(`${p.rvNo} is already in ${p.account}`);
    const method = methodFor(p.account, receipt['Payment Method'] || 'Bank Transfer'), changed = { 'Payment Method': method as Receipt['Payment Method'] };
    const steps: SaveStep[] = [
        // Unposted, filled in again and posted in one go: it keeps its number, and the audit trail shows both versions.
        { do: 'update', table: 'journal_entries', match: { id: entry.id, is_posted: true }, set: { is_posted: false } },
        { do: 'entry', replace: true, header: {
            entry_date: String(entry.entry_date).slice(0, 10), description: entry.description, reference: entry.reference, created_by: entry.created_by, is_posted: true, source: entry.source,
        }, lines: lines.map(l => l === bankLine
            ? { account_number: p.account, description: `${method} — ${p.rvNo}`, debit: Number(l.debit), credit: 0 }
            : { account_number: l.account_number, description: l.description ?? '', debit: Number(l.debit) || 0, credit: Number(l.credit) || 0 }) },
        { do: 'update', table: resolveTableByBase('receipts', p.isB2B), match: { 'RV No': p.rvNo, Status: 'Issued' }, set: prepareRow('Receipts', changed, p.isB2B) },
    ];
    await saveAll(p.ticket, `receipt account | ${p.rvNo} | ${p.account}`, steps, ['Receipts']);
    return changed;
}

/** The money was given back, or the payment was never made. The invoice is open again for this amount. */
export async function cancelReceipt(p: { ticket: string; rvNo: string; reason: string; date: string; createdBy: string; isB2B?: boolean }): Promise<Partial<Receipt>> {
    if (!p.reason.trim()) throw new Error('Write why this receipt is cancelled');
    const { receipt, entry, lines } = await readRecordedPayment(p.rvNo, p.isB2B);
    if (receipt.receipt_type === 'deposit') throw new Error(`${p.rvNo} is the deposit of ${receipt['Inv No']} and belongs to that invoice. It cannot be cancelled by itself`);
    if (entry && p.date < String(entry.entry_date).slice(0, 10)) throw new Error('The date cannot be before the payment itself');
    const changed = { Status: 'Cancelled' as const, Remark: [receipt.Remark, `Cancelled ${p.date} by ${p.createdBy}: ${p.reason.trim()}`].filter(Boolean).join(' — ') };
    const steps: SaveStep[] = [];
    if (entry) steps.push({ do: 'entry', header: {
        entry_date: p.date, description: `Cancelled: Receipt ${p.rvNo} (reverse ${entry.entry_number}) — ${p.reason.trim()}`, reference: `${p.rvNo}-CANCEL`, created_by: p.createdBy, is_posted: true, source: 'receipt',
    }, lines: lines.map(l => ({ account_number: l.account_number, description: `Cancel ${p.rvNo} — reverse ${entry.entry_number}`, debit: Number(l.credit) || 0, credit: Number(l.debit) || 0 })) });
    steps.push({ do: 'update', table: resolveTableByBase('receipts', p.isB2B), match: { 'RV No': p.rvNo, Status: 'Issued' }, set: prepareRow('Receipts', changed, p.isB2B) });
    await saveAll(p.ticket, `cancel receipt | ${p.rvNo} | ${receipt.Amount}`, steps, ['Receipts']);
    return changed;
}
