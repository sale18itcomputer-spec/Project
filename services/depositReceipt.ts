/**
 * Every deposit gets an official receipt.
 *
 * Called when an invoice carrying a deposit is issued. The cash is already booked by the
 * deposit journal entry (autoPostDepositReceiptJournal), so this receipt posts NO journal —
 * a second one would book the same money twice (INV2026-00049).
 */
import { supabase } from '../lib/supabase';
import { createRecord, generateReceiptNo, releaseReceiptNoIfUnused } from './api';
import { Invoice, Receipt } from '../types';
import { formatToSheetDate } from '../utils/time';

export const DEPOSIT_RECEIPT_TYPE = 'deposit';

export interface DepositReceiptParams {
    invoice: Partial<Invoice> & { [key: string]: any };
    invNo: string;
    amount: number;
    isB2B: boolean;
    createdBy: string;
    preparedByPosition?: string;
    /** yyyy-mm-dd; the same date as the deposit journal entry. */
    date: string;
    paymentMethod?: string;
}

/** The receipt of a deposit, without its number. */
export function buildDepositReceipt(p: DepositReceiptParams): Partial<Receipt> {
    const { invoice } = p;
    const taxable = invoice['Taxable'];
    return {
        'RV Date': formatToSheetDate(p.date),
        'Inv No': p.invNo,
        'SO No': invoice['SO No'] || null,
        'Company Name': invoice['Company Name'],
        'Company Address': invoice['Company Address'] || '',
        'Contact Name': invoice['Contact Name'] || '',
        'Phone Number': invoice['Phone Number'] || '',
        'Email': invoice['Email'] || '',
        'Amount': p.amount,
        'Currency': invoice['Currency'] || 'USD',
        'Payment Method': (p.paymentMethod || 'Bank Transfer') as Receipt['Payment Method'],
        'Tax Type': taxable === 'Commercial Invoice' ? 'Commercial Invoice' : taxable === 'VAT' ? 'VAT' : 'NON-VAT',
        'Status': 'Issued',
        'Payment Term': invoice['Payment Term'] || '',
        'Tin No': invoice['Tin No'] || '',
        'Prepared By': p.createdBy,
        'Prepared By Position': p.preparedByPosition || '',
        'Approved By': '',
        'Approved By Position': '',
        'Remark': `Deposit for Invoice ${p.invNo}`,
        'Created By': p.createdBy,
        'receipt_type': DEPOSIT_RECEIPT_TYPE,
        'ItemsJSON': JSON.stringify([{
            id: `dep-${Date.now()}`, no: 1, itemCode: '', modelName: 'Deposit',
            description: `Deposit for Invoice ${p.invNo}`, qty: 1, unitPrice: p.amount, amount: p.amount,
        }]),
    };
}

export async function createDepositReceipt(params: DepositReceiptParams): Promise<Receipt | null> {
    const { invNo, amount, isB2B } = params;
    if (!(amount > 0.005)) return null;

    // Idempotent: re-saving or re-issuing must not receipt the same deposit twice.
    const table = isB2B ? 'b2b_receipts' : 'receipts';
    const { data: existing, error: readError } = await supabase
        .from(table)
        .select('"RV No"')
        .eq('"Inv No"', invNo)
        .eq('receipt_type', DEPOSIT_RECEIPT_TYPE)
        .neq('Status', 'Cancelled')
        .limit(1);
    if (readError) throw new Error(readError.message);
    if (existing && existing.length > 0) return null;

    const rvNo = await generateReceiptNo();

    const payload = { 'RV No': rvNo, ...buildDepositReceipt(params) };
    try {
        return await createRecord('Receipts', payload, isB2B) as Receipt;
    } catch (err) {
        await releaseReceiptNoIfUnused(rvNo).catch(() => { /* the number stays used */ });
        throw err;
    }
}
