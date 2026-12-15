import { supabase } from '../lib/supabase';
import { createJournalEntry, getNextEntryNumber, normalizeBrand, BRAND_ACCOUNT_MAP } from './accountingApi';
import { createRecord, updateRecord, generateInvNo } from './api';
import { computeInvoiceEditDelta, markSerialsSold } from './reconcileInvoiceEdit';
import { wantTaxType, taxTypeOrFilter, findStockShortfalls, stockShortfallMessage } from './inventoryApi';

/**
 * Issue the FINAL invoice for a deposit / pre-order invoice once the goods land.
 *
 * The deposit invoice (e.g. TI2026-00002) stays exactly as-is — it keeps its
 * deposit-receipt JE. This creates a
 * SEPARATE final invoice with the NEXT number in the VAT/INV series (e.g.
 * TI2026-00003) that carries the WHOLE sale:
 *   • recognizes full revenue + COGS, relieves inventory + marks serials Sold,
 *   • releases exactly what the deposit's own journal entry holds in 25000, and
 *     declares the VAT that entry did not declare. Deposits are booked whole today;
 *     older ones split their VAT out (TI2026-00002). Reading the entry suits both,
 *   • leaves the customer owing the balance (grand total − deposit),
 *   • links back to the deposit invoice and stamps `deposit_finalized_by` on it
 *     so it drops out of open A/R (no double-count).
 */
const addMonths = (d: string, m: number) => { const x = new Date(d); x.setMonth(x.getMonth() + (Number(m) || 0)); return x.toISOString().slice(0, 10); };

export interface IssueFinalResult {
    finalInvNo: string;
    balanceDue: number;
    summary: string;
    /** Serials that were skipped because another order already sold them. */
    serialConflicts: { serial: string; soNo: string }[];
}

/** What the deposit's posted journal entry really holds: the liability (25000) and any VAT (23000). */
async function bookedDeposit(invNo: string): Promise<{ held: number; vat: number }> {
    const { data: entries, error } = await supabase.from('journal_entries')
        .select('id').eq('reference', invNo).eq('source', 'deposit_receipt').eq('is_posted', true);
    if (error) throw new Error(`Could not read the deposit entry of ${invNo}: ${error.message}`);
    if (!entries?.length) return { held: 0, vat: 0 };
    const { data: lines, error: linesError } = await supabase.from('journal_entry_lines')
        .select('account_number, debit, credit').in('journal_entry_id', entries.map(e => e.id));
    if (linesError) throw new Error(`Could not read the deposit entry of ${invNo}: ${linesError.message}`);
    const credited = (account: string) => Math.round((lines ?? [])
        .filter(l => l.account_number === account)
        .reduce((sum, l) => sum + (Number(l.credit) || 0) - (Number(l.debit) || 0), 0) * 100) / 100;
    return { held: credited('25000'), vat: credited('23000') };
}

export async function finalizeDepositInvoice(params: {
    depositInvoice: any;           // the full deposit invoice row (stays as-is)
    items: any[];
    brandByCode: Map<string, string>;
    createdBy: string;
    dueDateFromTerm?: (invDate: string, term: string) => string; // optional Due Date calc
}): Promise<IssueFinalResult> {
    const dep = params.depositInvoice;
    const depositInvNo = String(dep['Inv No']);
    const taxable = dep['Taxable'] || 'NON-VAT';
    const isVAT = taxable === 'VAT';

    // ── Idempotency: this deposit invoice must not already be finalized ──────
    if (dep['deposit_finalized_by']) {
        throw new Error(`${depositInvNo} was already finalized into ${dep['deposit_finalized_by']}.`);
    }

    // ── Invoice ↔ inventory rule: the final invoice relieves stock, so every stocked line must
    // already be in inventory (PO converted). Checked BEFORE minting a number / creating the row.
    const shortfalls = await findStockShortfalls(params.items);
    if (shortfalls.length > 0) throw new Error(stockShortfallMessage(shortfalls));

    // ── Amounts (the deposit is VAT-inclusive) ───────────────────────────────
    const subtotal = params.items.reduce((s: number, it: any) => s + (Number(it.amount) || 0), 0);
    const grandTotal = isVAT ? Math.round(subtotal * 1.1 * 100) / 100 : subtotal;
    const fullVAT = isVAT ? Math.round(subtotal * 0.1 * 100) / 100 : 0;
    const deposit = Number(dep['Deposit']) || 0;
    const booked = await bookedDeposit(depositInvNo);
    if (Math.abs(booked.held + booked.vat - deposit) > 0.01) {
        throw new Error(
            `${depositInvNo} shows a deposit of $${deposit.toFixed(2)}, but its posted deposit entry holds $${(booked.held + booked.vat).toFixed(2)}. ` +
            `Correct the deposit entry first. Nothing was changed.`,
        );
    }
    const remainingVAT = Math.round((fullVAT - booked.vat) * 100) / 100;
    const balanceDue = Math.round((grandTotal - deposit) * 100) / 100;

    // Backfill brand for any item the pricelist doesn't cover. PO/inventory-only
    // codes (e.g. Lenovo units bought via PO but never added to the sales pricelist)
    // resolve to no brand → the JE would misroute revenue/COGS/inventory to the
    // "Other Accessories" default. Fill those from the inventory brand so every line
    // posts under the correct brand accounts.
    const brandByCode = new Map(params.brandByCode);
    const missingCodes = [...new Set(
        params.items.map((it: any) => String(it.itemCode || '').trim()).filter((c: string) => c && !brandByCode.get(c)),
    )];
    if (missingCodes.length) {
        const { data: invBrands } = await supabase.from('inventory').select('code, brand').in('code', missingCodes);
        for (const r of invBrands || []) {
            const c = String(r.code || '').trim();
            if (c && r.brand && !brandByCode.get(c)) brandByCode.set(c, r.brand);
        }
    }
    const delta = computeInvoiceEditDelta([], params.items, brandByCode);

    // Cashback lines are booked as a sale discount, the same way a normal invoice books them.
    // Checked here, before anything is written: an entry that cannot balance must not leave an
    // invoice and a stock deduction behind it.
    const cashback = -params.items.filter((it: any) => it.isPromotion).reduce((s: number, it: any) => s + (Number(it.amount) || 0), 0);
    const revenue = Object.values(delta.revDeltaByBrand).filter(amt => amt > 0.005).reduce((s, amt) => s + amt, 0);
    if (Math.abs(revenue - cashback - subtotal) > 0.01 || cashback < -0.005 || remainingVAT < -0.005 || balanceDue < -0.005) {
        throw new Error(`The lines, VAT and deposit of ${depositInvNo} do not add up, so it cannot be posted. Nothing was changed.`);
    }

    // ── 1. Mint the next number in the series + create the final invoice row ─
    const finalInvNo = await generateInvNo(taxable);
    const today = new Date().toISOString().slice(0, 10);
    const invDate = today;
    const dueDate = params.dueDateFromTerm ? params.dueDateFromTerm(invDate, dep['Payment Term'] || '') : '';
    const payload: Record<string, any> = {
        'Inv No': finalInvNo,
        'Inv Date': invDate,
        'Due Date': dueDate || null,
        'SO No': dep['SO No'] || null,
        'Company Name': dep['Company Name'] || '',
        'Company Name (Khmer)': dep['Company Name (Khmer)'] || '',
        'Company Address': dep['Company Address'] || '',
        'Contact Name': dep['Contact Name'] || '',
        'Phone Number': dep['Phone Number'] || '',
        'Email': dep['Email'] || '',
        'Tin No': dep['Tin No'] || '',
        'Payment Term': dep['Payment Term'] || '',
        'Taxable': taxable,
        'Tax Type': taxable,
        'Currency': dep['Currency'] || 'USD',
        'Exchange Rate': dep['Exchange Rate'] || null,
        'Amount': grandTotal,
        'Deposit': deposit,
        'Status': 'Completed',
        'ItemsJSON': params.items,
        'Created By': params.createdBy,
        'Remark': `Final invoice for deposit invoice ${depositInvNo}. Deposit ${deposit.toLocaleString()} applied; balance due ${balanceDue.toLocaleString()}.`,
    };
    await createRecord('Invoices', payload);
    // Flag it as a FINAL invoice so the PDF renders the deposit-deducted footer
    // (Total Less Deposit + VAT on the remainder). Best-effort: set separately so a
    // lagging migration for this column can't fail the invoice creation above.
    try { await updateRecord('Invoices', finalInvNo, { finalized_from_deposit: depositInvNo } as any); }
    catch (e: any) { console.warn('[finalizeDepositInvoice] finalized_from_deposit not set (run migration?):', e?.message); }

    // ── 2. Relieve inventory (FIFO) + collect COGS, mark serials Sold ────────
    // Only relieve stock of the deposit invoice's tax type (or unclassified) — a VAT
    // final invoice can't draw non-VAT stock and vice-versa.
    const wantTax = taxable === 'Commercial Invoice' ? 'ANY' as const : wantTaxType(isVAT);
    const costItems: { brand: string; qty: number; unit_price: number; label?: string }[] = [];
    for (const { code, model, brand, delta: qty } of delta.qtyDeltas) {
        if (qty <= 0) continue;
        let rows: any[] | null = null;
        if (code) {
            const { data } = await supabase.from('inventory').select('id, qty, unit_price')
                .eq('status', 'In Stock').gt('qty', 0).eq('code', code).or(taxTypeOrFilter(wantTax))
                .order('created_at', { ascending: true }).limit(1);
            rows = data;
        }
        if ((!rows || !rows.length) && model) {
            const { data } = await supabase.from('inventory').select('id, qty, unit_price')
                .eq('status', 'In Stock').gt('qty', 0).ilike('model_name', `%${model}%`).or(taxTypeOrFilter(wantTax))
                .order('created_at', { ascending: true }).limit(1);
            rows = data;
        }
        if (!rows || !rows.length) continue;
        const lot = rows[0];
        const newQty = Math.max(0, Number(lot.qty) - qty);
        await supabase.from('inventory').update({ qty: newQty, status: newQty <= 0 ? 'Out of Stock' : 'In Stock' }).eq('id', lot.id);
        const unitCost = Number(lot.unit_price) || 0;
        costItems.push({ brand: normalizeBrand(brand), qty, unit_price: unitCost, label: code || model });
    }
    // Batched — a per-serial round-trip here froze the finalize when many serials
    // were captured. markSerialsSold skips any unit already Sold to a different SO.
    const { conflicts } = await markSerialsSold(delta.addedSerials, {
        startDate: invDate,
        soNo: dep['SO No'] || finalInvNo,
        companyName: dep['Company Name'] || '',
        contactName: dep['Contact Name'] || '',
        createdBy: params.createdBy,
    });

    // ── 3. Post the final-invoice JE ─────────────────────────────────────────
    //   DR AR (balance)  DR 25000 (deposit held)  DR 41100 (cashback)
    //   CR revenue/brand  CR VAT (not yet declared)   [+ COGS DR / Inventory CR]
    const lines: { account_number: string; description: string; debit: number; credit: number }[] = [];
    if (balanceDue > 0.005) lines.push({ account_number: '11900', description: `AR — ${finalInvNo}`, debit: balanceDue, credit: 0 });
    if (booked.held > 0.005) lines.push({ account_number: '25000', description: `Deposit applied (from ${depositInvNo}) — ${finalInvNo}`, debit: booked.held, credit: 0 });
    if (cashback > 0.005) lines.push({ account_number: '41100', description: `Sale Discount — ${finalInvNo}`, debit: cashback, credit: 0 });
    for (const [rawBrand, amt] of Object.entries(delta.revDeltaByBrand)) {
        if (amt <= 0.005) continue;
        const brand = normalizeBrand(rawBrand);
        lines.push({ account_number: BRAND_ACCOUNT_MAP[brand]?.revenue ?? '40600', description: `Revenue ${brand} — ${finalInvNo}`, debit: 0, credit: amt });
    }
    if (isVAT && remainingVAT > 0.005) lines.push({ account_number: '23000', description: `VAT Output${booked.vat > 0.005 ? ' (net of deposit VAT)' : ''} — ${finalInvNo}`, debit: 0, credit: remainingVAT });
    for (const { brand: rawBrand, qty, unit_price, label } of costItems) {
        const cost = qty * unit_price;
        const isZero = cost <= 0.005; // free / zero-cost stock still left inventory: journal it at $0.00
        const brand = normalizeBrand(rawBrand);
        const entry = BRAND_ACCOUNT_MAP[brand];
        const note = isZero ? ` · ${label ?? 'item'} ×${qty} @ $0.00 (no cost)` : '';
        lines.push({ account_number: entry?.cogs ?? '50600', description: `COGS ${brand} — ${finalInvNo}${note}`, debit: isZero ? 0 : cost, credit: 0 });
        lines.push({ account_number: entry?.payable ?? entry?.inventory ?? '12600', description: `${entry?.payable ? 'Payable' : 'Inventory out'} ${brand} — ${finalInvNo}${note}`, debit: 0, credit: isZero ? 0 : cost });
    }
    const entryNumber = await getNextEntryNumber();
    await createJournalEntry(
        { entry_number: entryNumber, entry_date: invDate, description: `Auto: Invoice ${finalInvNo} (final of deposit ${depositInvNo})`, reference: finalInvNo, created_by: params.createdBy, is_posted: true, source: 'invoice' } as any,
        lines,
    );

    // ── 4. Stamp the deposit invoice so it drops out of open A/R ─────────────
    await updateRecord('Invoices', depositInvNo, { deposit_finalized_by: finalInvNo });

    return {
        finalInvNo,
        balanceDue,
        serialConflicts: conflicts,
        summary: `${finalInvNo} issued — full sale recognized, deposit ${deposit.toLocaleString()} applied, VAT ${remainingVAT.toLocaleString()}${booked.vat > 0.005 ? ' (net of deposit VAT)' : ''}, balance due ${balanceDue.toLocaleString()}`,
    };
}
