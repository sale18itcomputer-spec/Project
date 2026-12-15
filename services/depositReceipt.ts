/**
 * Every deposit gets an official receipt.
 *
 * Called when an invoice carrying a deposit is issued. The cash is already booked by the
 * deposit journal entry (autoPostDepositReceiptJournal), so this receipt posts NO journal —
 * a second one would book the same money twice (INV2026-00049).
 */
import { supabase } from '../lib/supabase';
import { createRecord } from './api';
import { Invoice, Receipt } from '../types';
import { formatToSheetDate } from '../utils/time';

export const DEPOSIT_RECEIPT_TYPE = 'deposit';

export async function createDepositReceipt(params: {
    invoice: Partial<Invoice> & { [key: string]: any };
    invNo: string;
    amount: number;
    isB2B: boolean;
    createdBy: string;
    preparedByPosition?: string;
    /** yyyy-mm-dd; the same date as the deposit journal entry. */
    date: string;
    paymentMethod?: string;
}): Promise<Receipt | null> {
    const { invoice, invNo, amount, isB2B } = params;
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

    const prefix = `OR${new Date().getFullYear()}-`;
    const { data: seq, error: seqError } = await supabase.rpc('next_document_seq', { p_key: prefix });
    if (seqError || seq == null) throw new Error(seqError?.message || 'Could not get a receipt number');
    const rvNo = `${prefix}${String(seq).padStart(5, '0')}`;

    const taxable = invoice['Taxable'];
    const payload = {
        'RV No': rvNo,
        'RV Date': formatToSheetDate(params.date),
        'Inv No': invNo,
        'SO No': invoice['SO No'] || null,
        'Company Name': invoice['Company Name'],
        'Company Address': invoice['Company Address'] || '',
        'Contact Name': invoice['Contact Name'] || '',
        'Phone Number': invoice['Phone Number'] || '',
        'Email': invoice['Email'] || '',
        'Amount': amount,
        'Currency': invoice['Currency'] || 'USD',
        'Payment Method': params.paymentMethod || 'Bank Transfer',
        'Tax Type': taxable === 'Commercial Invoice' ? 'Commercial Invoice' : taxable === 'VAT' ? 'VAT' : 'NON-VAT',
        'Status': 'Issued',
        'Payment Term': invoice['Payment Term'] || '',
        'Tin No': invoice['Tin No'] || '',
        'Prepared By': params.createdBy,
        'Prepared By Position': params.preparedByPosition || '',
        'Approved By': '',
        'Approved By Position': '',
        'Remark': `Deposit for Invoice ${invNo}`,
        'Created By': params.createdBy,
        'receipt_type': DEPOSIT_RECEIPT_TYPE,
        'ItemsJSON': JSON.stringify([{
            id: `dep-${Date.now()}`, no: 1, itemCode: '', modelName: 'Deposit',
            description: `Deposit for Invoice ${invNo}`, qty: 1, unitPrice: amount, amount,
        }]),
    };

    return await createRecord('Receipts', payload, isB2B) as Receipt;
}
