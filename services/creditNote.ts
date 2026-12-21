/**
 * Settles (part of) an invoice with a credit note instead of money: a price reduction for the
 * customer. When the supplier refunds it to us, their credit is booked in the same save, so the
 * profit of the sale stays right.
 *
 * The credit note is a negative invoice with its own CM number (see utils/creditMemo.ts), used up at
 * once on the invoice. Revenue, Collection and the ledger therefore all go down by the same amount.
 */
import { Invoice, Receipt } from '../types';
import { prepareRow, resolveTableByBase } from './api';
import { buildBillEntry } from './billsApi';
import { planPayment, PaymentResult } from './recordPayment';
import { saveAll, SaveStep } from './saveAll';
import { CREDIT_MEMO_METHOD } from '../utils/creditMemo';

export interface CreditNoteParams {
    ticket: string;
    invoice: Invoice;
    /** The receipt without its number, method and memo. */
    receipt: Partial<Receipt>;
    /** yyyy-mm-dd */
    date: string;
    settles: boolean;
    reason?: string;
    /** The supplier who gives this amount back to us. Leave out when it is our own discount. */
    supplier?: { name: string; reference?: string };
    createdBy: string;
    isB2B?: boolean;
}

export type CreditNoteResult = PaymentResult & { memo?: Invoice; memoNo: string; billNo?: string };

export function planCreditNote(p: CreditNoteParams): { steps: SaveStep[]; completed: boolean; ticketNo?: string } {
    const amount = Math.round((Number(p.receipt.Amount) || 0) * 100) / 100, invNo = p.invoice['Inv No'];
    const isVAT = p.invoice.Taxable === 'VAT' || p.invoice.Taxable === 'Yes';
    const net = isVAT ? Math.round((amount / 1.1) * 100) / 100 : amount, vat = Math.round((amount - net) * 100) / 100;
    const text = `Credit note for ${invNo}${p.reason?.trim() ? ` — ${p.reason.trim()}` : ''}`;
    const memo = {
        'Inv No': '{{cm}}', 'Inv Date': p.date, 'SO No': p.invoice['SO No'] || null, 'Company Name': p.invoice['Company Name'], 'Contact Name': p.invoice['Contact Name'] || '',
        'Phone Number': p.invoice['Phone Number'] || '', 'Company Address': p.invoice['Company Address'] || '', Amount: -amount, Taxable: p.invoice.Taxable, 'Tax Type': p.invoice['Tax Type'],
        Currency: p.invoice.Currency || 'USD', Status: 'Completed', Remark: text, 'Created By': p.createdBy,
        ItemsJSON: [{ id: 'credit', no: 1, itemCode: '', modelName: 'Credit note', description: text, qty: 1, unitPrice: -net, amount: -net }],
    };
    const settle = planPayment({
        ticket: p.ticket, invoice: p.invoice, date: p.date, settles: p.settles, createdBy: p.createdBy, isB2B: p.isB2B,
        receipt: { ...p.receipt, 'Payment Method': CREDIT_MEMO_METHOD, credit_memo_no: '{{cm}}' }, creditMemo: { no: '{{cm}}', total: amount },
    });
    const steps: SaveStep[] = [
        { do: 'number', prefix: `CM${new Date().getFullYear()}-`, as: 'cm' },
        { do: 'insert', table: resolveTableByBase('invoices', p.isB2B), row: prepareRow('Invoices', memo, p.isB2B), as: 'memo' },
        { do: 'entry', as: 'memo_entry', header: { entry_date: p.date, description: `Auto: ${text}`, reference: '{{cm}}', created_by: p.createdBy, is_posted: true, source: 'invoice' }, lines: [
            { account_number: '41100', description: text, debit: net, credit: 0 },
            ...(vat > 0.005 ? [{ account_number: '23000', description: `VAT — ${text}`, debit: vat, credit: 0 }] : []),
            { account_number: '11900', description: `AR — ${text}`, debit: 0, credit: amount },
        ] },
        ...settle.steps,
    ];
    if (p.supplier) {
        const id = crypto.randomUUID(), line = { description: `Refund from ${p.supplier.name} for ${invNo}`, account_number: '70200', qty: 1, unit_price: amount, amount };
        const bill = { bill_number: '{{bill}}', bill_date: p.date, vendor_name: p.supplier.name, vendor_reference: p.supplier.reference?.trim() || '', description: line.description };
        steps.push({ do: 'number', prefix: 'BILL-', digits: 4, as: 'bill' });
        steps.push({ do: 'entry', as: 'bill_entry', ...buildBillEntry(bill, [line], p.createdBy) });
        steps.push({ do: 'insert', table: 'bills', row: { ...bill, id, bill_type: 'vendor', status: 'posted', total_amount: -amount, journal_entry_id: '{{bill_entry_id}}', notes: '', created_by: p.createdBy } });
        steps.push({ do: 'insert', table: 'bill_lines', row: { ...line, bill_id: id } });
    }
    return { steps, completed: settle.completed, ticketNo: settle.ticketNo };
}

export async function recordCreditNote(p: CreditNoteParams): Promise<CreditNoteResult> {
    const { steps, completed, ticketNo } = planCreditNote(p);
    const about = ['credit note', p.invoice['Inv No'], p.receipt.Amount, p.date, p.supplier?.name ?? '', p.supplier?.reference ?? ''].join(' | ');
    const { numbers, rows } = await saveAll(p.ticket, about, steps, ['Invoices', 'Receipts']);
    return {
        rvNo: numbers.rv, memoNo: numbers.cm, billNo: numbers.bill, completed, ticketNo, memo: rows.memo as Invoice | undefined,
        receipt: (rows.receipt ?? { ...p.receipt, 'RV No': numbers.rv, 'Payment Method': CREDIT_MEMO_METHOD, credit_memo_no: numbers.cm }) as Receipt,
    };
}
