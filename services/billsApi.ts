'use client';

import { supabase } from '../lib/supabase';
import { Bill, BillLine } from '../types';
import { selectInChunks } from '../lib/inChunks';
import { createJournalEntry, getNextEntryNumber, PAYMENT_METHOD_TO_ACCOUNT } from './accountingApi';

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

export const createBill = async (
    header: Omit<Bill, 'id' | 'lines' | 'created_at' | 'updated_at'>,
    lines: Omit<BillLine, 'id' | 'bill_id' | 'created_at'>[],
): Promise<Bill> => {
    const { data: bill, error } = await supabase
        .from('bills')
        .insert(header)
        .select()
        .single();
    if (error) throw new Error(error.message);

    if (lines.length > 0) {
        const { data: createdLines, error: linesErr } = await supabase
            .from('bill_lines')
            .insert(lines.map(l => ({ ...l, bill_id: bill.id })))
            .select();
        if (linesErr) throw new Error(linesErr.message);
        return { ...bill, lines: createdLines ?? [] };
    }
    return { ...bill, lines: [] };
};

export const updateBill = async (
    id: string,
    updates: Partial<Bill>,
    lines?: Omit<BillLine, 'id' | 'bill_id' | 'created_at'>[],
): Promise<Bill> => {
    const { data: bill, error } = await supabase
        .from('bills')
        .update(updates)
        .eq('id', id)
        .select()
        .single();
    if (error) throw new Error(error.message);

    if (lines !== undefined) {
        await supabase.from('bill_lines').delete().eq('bill_id', id);
        if (lines.length > 0) {
            await supabase.from('bill_lines').insert(lines.map(l => ({ ...l, bill_id: id })));
        }
    }

    const { data: updatedLines } = await supabase.from('bill_lines').select('*').eq('bill_id', id);
    return { ...bill, lines: updatedLines ?? [] };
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

export const postBill = async (id: string, createdBy: string): Promise<Bill> => {
    const { data: bill, error: billErr } = await supabase
        .from('bills').select('*').eq('id', id).single();
    if (billErr) throw new Error(billErr.message);
    if (bill.status !== 'draft') throw new Error('Bill is already posted.');

    const { data: lines, error: linesErr } = await supabase
        .from('bill_lines').select('*').eq('bill_id', id);
    if (linesErr) throw new Error(linesErr.message);
    if (!lines?.length) throw new Error('Add at least one line before posting.');

    const discountLines = lines.filter((l: BillLine) => l.account_number === '70200');
    const itemLines     = lines.filter((l: BillLine) => l.account_number !== '70200');
    const grossTotal    = itemLines.reduce((s: number, l: BillLine) => s + Number(l.amount), 0);
    const discountTotal = discountLines.reduce((s: number, l: BillLine) => s + Number(l.amount), 0);
    const netTotal      = grossTotal - discountTotal;
    if (netTotal <= 0) throw new Error('Net bill amount must be greater than zero.');

    // Self-healing idempotency: a bill JE for this reference may already exist —
    // e.g. a prior post whose status update failed, or an unpost that stranded the
    // JE (a JE update that silently no-op'd, or one re-toggled to posted from the
    // Journal Entries tab). Rather than dead-ending "already has a journal entry",
    // RECONCILE: if the existing JE's AP total matches this bill, re-link and mark
    // posted (flipping is_posted back on if it was an unpost leftover). Only refuse
    // when the amounts disagree — that means the JE is stale and needs a manual
    // look — so we never silently double-book. This is what stranded BILL-0015.
    const { data: existingJe } = await supabase
        .from('journal_entries')
        .select('id, entry_number, is_posted')
        .eq('source', 'bill')
        .eq('reference', bill.bill_number)
        .maybeSingle();
    if (existingJe?.id) {
        const { data: apLines } = await supabase
            .from('journal_entry_lines')
            .select('debit, credit')
            .eq('journal_entry_id', existingJe.id)
            .eq('account_number', '20000');
        const apNet = (apLines ?? []).reduce((s, l) => s + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0);
        if (Math.abs(apNet - netTotal) > 0.01) {
            throw new Error(
                `${bill.bill_number} already has ${existingJe.entry_number}, but its AP total ($${apNet.toFixed(2)}) doesn't match this bill ($${netTotal.toFixed(2)}). The entry is stale — reconcile ${existingJe.entry_number} before posting.`
            );
        }
        if (!existingJe.is_posted) {
            await supabase.from('journal_entries').update({ is_posted: true }).eq('id', existingJe.id);
        }
        const { data: healed, error: healErr } = await supabase
            .from('bills')
            .update({ status: 'posted', journal_entry_id: existingJe.id, total_amount: netTotal })
            .eq('id', id)
            .select()
            .single();
        if (healErr) throw new Error(healErr.message);
        return { ...healed, lines };
    }

    // If this bill references a PO that already has a purchase_order JE
    // (draft OR posted), reuse it — creating a bill JE too would double-book
    // inventory + AP once the accountant posts the PO draft.
    let jeId: string | null = null;
    let skipJe = false;
    if (bill.po_reference) {
        const { data: existingPOJe } = await supabase
            .from('journal_entries')
            .select('id')
            .eq('source', 'purchase_order')
            .eq('reference', bill.po_reference)
            .maybeSingle();
        if (existingPOJe?.id) {
            // Reuse the existing PO JE — do not double-book AP/Inventory
            jeId = existingPOJe.id;
            skipJe = true;
        }
    }

    if (!skipJe) {
        // DR inventory/expense accounts (gross), CR 70200 Purchase Discount (if any), CR AP 20000 (net)
        const jeLines = [
            ...itemLines.map((l: BillLine) => ({
                account_number: l.account_number,
                description: `${l.description || bill.description} — ${bill.bill_number}`,
                debit: Number(l.amount),
                credit: 0,
            })),
            ...discountLines.map((l: BillLine) => ({
                account_number: '70200',
                description: `Purchase Discount — ${bill.bill_number}`,
                debit: 0,
                credit: Number(l.amount),
            })),
            {
                account_number: '20000',
                description: `AP — ${bill.vendor_name || bill.description} — ${bill.bill_number}`,
                debit: 0,
                credit: netTotal,
            },
        ];

        const entryNumber = await getNextEntryNumber();
        const je = await createJournalEntry(
            {
                entry_number: entryNumber,
                entry_date: bill.bill_date,
                // Include the vendor's invoice ref in the DESCRIPTION (searchable) —
                // never in `reference`, which is the bill's idempotency key and is
                // DB-locked (20260902_lock_bill_je_identity.sql). Editing the
                // reference is what double-booked BILL-0021..0030.
                description: `Bill — ${bill.vendor_name || bill.description} — ${bill.bill_number}${bill.vendor_reference ? ` — ${bill.vendor_reference}` : ''}`,
                reference: bill.bill_number,
                created_by: createdBy,
                is_posted: true,
                source: 'bill',
            },
            jeLines,
        );
        jeId = je.id;
    }

    const { data: updated, error: updateErr } = await supabase
        .from('bills')
        .update({ status: 'posted', journal_entry_id: jeId, total_amount: netTotal })
        .eq('id', id)
        .select()
        .single();
    if (updateErr) throw new Error(updateErr.message);
    return { ...updated, lines };
};

export const unpostBill = async (id: string): Promise<Bill> => {
    const { data: bill, error: billErr } = await supabase
        .from('bills').select('*').eq('id', id).single();
    if (billErr) throw new Error(billErr.message);
    if (bill.status !== 'posted') throw new Error('Bill is not posted.');

    if (bill.journal_entry_id) {
        // Only unpost the JE if it belongs to this bill. A purchase_order JE is
        // shared with the PO flow — unposting it here would silently pull the
        // PO's inventory + AP out of the books. Detach only in that case.
        const { data: je } = await supabase
            .from('journal_entries')
            .select('source')
            .eq('id', bill.journal_entry_id)
            .maybeSingle();
        if (je?.source === 'bill') {
            const { error: unpostErr } = await supabase
                .from('journal_entries')
                .update({ is_posted: false })
                .eq('id', bill.journal_entry_id);
            if (unpostErr) throw new Error(`Could not unpost ${bill.bill_number}'s journal entry: ${unpostErr.message}`);
            // Verify it actually flipped. A silent no-op (RLS on posted entries, a
            // 0-row match) must NOT leave a posted JE behind while the bill reverts
            // to draft — that draft+live-JE mismatch is exactly what stranded
            // BILL-0015. Abort before touching the bill if the JE is still posted.
            const { data: check } = await supabase
                .from('journal_entries')
                .select('is_posted')
                .eq('id', bill.journal_entry_id)
                .maybeSingle();
            if (check?.is_posted) throw new Error(
                `${bill.bill_number}'s journal entry could not be unposted (still posted). Aborting so the bill isn't left as a draft with a live journal entry.`
            );
        }
    }

    const { data: updated, error } = await supabase
        .from('bills')
        .update({ status: 'draft', journal_entry_id: null })
        .eq('id', id)
        .select()
        .single();
    if (error) throw new Error(error.message);
    const { data: lines } = await supabase.from('bill_lines').select('*').eq('bill_id', id);
    return { ...updated, lines: lines ?? [] };
};

export const markBillPaid = async (
    id: string,
    params: { paymentDate: string; paymentMethod: string; paymentReference?: string; createdBy: string },
): Promise<Bill> => {
    const { data: bill, error: billErr } = await supabase
        .from('bills').select('*').eq('id', id).single();
    if (billErr) throw new Error(billErr.message);
    if (bill.status !== 'posted') throw new Error('Bill must be posted before marking as paid.');

    // Idempotency guard: catch duplicate payment posts even if the status
    // update failed previously (same failure class as duplicate bill posts).
    const { data: existingPayJes } = await supabase
        .from('journal_entries')
        .select('id, entry_number')
        .eq('source', 'bill')
        .eq('reference', bill.bill_number)
        .like('description', 'Bill Payment —%')
        .limit(1);
    if (existingPayJes?.[0]?.id) throw new Error(
        `${bill.bill_number} already has a payment journal entry (${existingPayJes[0].entry_number}). Refresh the page — the bill may already be paid.`
    );

    const bankAccount = PAYMENT_METHOD_TO_ACCOUNT[params.paymentMethod] ?? '11100';
    const entryNumber = await getNextEntryNumber();

    const je = await createJournalEntry(
        {
            entry_number: entryNumber,
            entry_date: params.paymentDate,
            description: `Bill Payment — ${bill.vendor_name || bill.description} — ${bill.bill_number}`,
            reference: bill.bill_number,
            created_by: params.createdBy,
            is_posted: true,
            source: 'bill',
        },
        [
            { account_number: '20000',      description: `AP cleared — ${bill.bill_number}`, debit: Number(bill.total_amount), credit: 0 },
            { account_number: bankAccount,  description: `Payment — ${bill.bill_number}`,    debit: 0, credit: Number(bill.total_amount) },
        ],
    );

    const { data: updated, error } = await supabase
        .from('bills')
        .update({
            status: 'paid',
            payment_journal_id: je.id,
            payment_date: params.paymentDate,
            payment_method: params.paymentMethod,
            payment_reference: params.paymentReference ?? null,
        })
        .eq('id', id)
        .select()
        .single();
    if (error) throw new Error(error.message);
    const { data: lines } = await supabase.from('bill_lines').select('*').eq('bill_id', id);
    return { ...updated, lines: lines ?? [] };
};
