/**
 * Records money received: the receipt, its journal entry and the invoice's status, all or nothing.
 * Every screen that creates a receipt for an invoice goes through here.
 */
import { Invoice, Receipt } from '../types';
import { buildReceiptEntry } from './accountingApi';
import { prepareRow, resolveTableByBase } from './api';
import { saveAll, SaveStep } from './saveAll';
import { computeInvoiceAR } from '../utils/collection';
import { CREDIT_MEMO_METHOD } from '../utils/creditMemo';
import { SERVICE_REMARK_PREFIX } from '../utils/serviceInvoice';

const OPEN_TICKETS = ['Open', 'In Progress', 'Pending Parts'];

export interface PaymentParams {
    ticket: string;
    /** The receipt without its number; the database gives that. */
    receipt: Partial<Receipt>;
    invoice: Invoice;
    /** yyyy-mm-dd */
    date: string;
    /** This payment clears the whole balance. */
    settles: boolean;
    createdBy: string;
    bankAccount?: string;
    /** Paid with a credit memo instead of money: no journal entry, the memo's own entry holds it. */
    creditMemo?: { no: string; total: number };
    isB2B?: boolean;
}

export interface PaymentResult { rvNo: string; receipt: Receipt; completed: boolean; ticketNo?: string }

const about = (r: Partial<Receipt>) => ['receipt', r['Inv No'], r.Amount, r['Payment Method'], r['RV Date'], r.Status].join(' | ');

/** The steps, without sending them. */
export function planPayment(p: PaymentParams): { steps: SaveStep[]; completed: boolean; ticketNo?: string } {
    const { invoice } = p;
    const amount = Math.round((Number(p.receipt.Amount) || 0) * 100) / 100;
    if (!(amount > 0.005)) throw new Error('Enter an amount');
    if (!!p.creditMemo !== (p.receipt['Payment Method'] === CREDIT_MEMO_METHOD)) throw new Error('A credit memo payment needs its credit memo');
    const receipts = resolveTableByBase('receipts', p.isB2B), invoices = resolveTableByBase('invoices', p.isB2B);

    const steps: SaveStep[] = [
        { do: 'number', prefix: `OR${new Date().getFullYear()}-`, as: 'rv' },
        { do: 'insert', table: receipts, row: prepareRow('Receipts', { ...p.receipt, 'RV No': '{{rv}}', Amount: amount }, p.isB2B), as: 'receipt' },
        { do: 'not_overpaid', table: invoices, inv_no: invoice['Inv No'] },
    ];
    if (p.creditMemo) {
        steps.push({ do: 'credit_left', table: receipts, memo: p.creditMemo.no, total: p.creditMemo.total });
    } else {
        steps.push({ do: 'entry', ...buildReceiptEntry({
            rvNo: '{{rv}}', entryDate: p.date, amount, paymentMethod: p.receipt['Payment Method'] || 'Bank Transfer',
            bankAccount: p.bankAccount, createdBy: p.createdBy,
        })! });
    }

    const completed = p.settles && invoice.Status !== 'Completed';
    if (completed) {
        steps.push({ do: 'update', table: invoices, match: { 'Inv No': invoice['Inv No'], Status: invoice.Status }, set: prepareRow('Invoices', { Status: 'Completed' }, p.isB2B) });
    }
    // A service invoice raised from a ticket resolves the ticket once it is paid.
    const remark = String((invoice as any).Remark ?? '');
    const ticketNo = completed && remark.startsWith(SERVICE_REMARK_PREFIX) ? remark.slice(SERVICE_REMARK_PREFIX.length).trim() : '';
    if (ticketNo) steps.push({ do: 'update', table: 'service_tickets', match: { ticket_no: ticketNo, status: OPEN_TICKETS }, set: { status: 'Resolved' }, rows: null });
    return { steps, completed, ticketNo: ticketNo || undefined };
}

export async function recordPayment(p: PaymentParams): Promise<PaymentResult> {
    const { steps, completed, ticketNo } = planPayment(p);
    const saved = await saveAll(p.ticket, about(p.receipt), steps, ['Receipts', ...(completed ? ['Invoices'] : [])]);
    const rvNo = saved.numbers.rv;
    return { rvNo, receipt: (saved.rows.receipt ?? { ...p.receipt, 'RV No': rvNo }) as Receipt, completed, ticketNo };
}

/** Screen state after a payment: the invoice and its service ticket, without reloading. */
export function applyPaymentToLists(
    result: PaymentResult, invNo: string,
    set: { setInvoices: (fn: (prev: any) => any) => void; setServiceTickets?: (fn: (prev: any) => any) => void },
): void {
    if (result.completed) set.setInvoices(prev => prev?.map((i: Invoice) => i['Inv No'] === invNo ? { ...i, Status: 'Completed' } : i) ?? prev);
    if (result.ticketNo) set.setServiceTickets?.(prev => prev?.map((t: any) => t.ticket_no === result.ticketNo && OPEN_TICKETS.includes(t.status) ? { ...t, status: 'Resolved' } : t) ?? prev);
}

/**
 * A receipt typed in the receipt form (desktop or mobile). An issued one must name its invoice, and
 * is booked like any other payment; a draft is only stored.
 */
export async function saveNewReceipt(p: {
    ticket: string; receipt: Partial<Receipt>; date: string; createdBy: string;
    invoices: Invoice[] | null | undefined; receipts: Receipt[] | null | undefined; isB2B?: boolean;
}): Promise<PaymentResult> {
    if (p.receipt.Status !== 'Issued') {
        const steps: SaveStep[] = [
            { do: 'number', prefix: `OR${new Date().getFullYear()}-`, as: 'rv' },
            { do: 'insert', table: resolveTableByBase('receipts', p.isB2B), row: prepareRow('Receipts', { ...p.receipt, 'RV No': '{{rv}}' }, p.isB2B), as: 'receipt' },
        ];
        const saved = await saveAll(p.ticket, about(p.receipt), steps, ['Receipts']);
        return { rvNo: saved.numbers.rv, receipt: (saved.rows.receipt ?? { ...p.receipt, 'RV No': saved.numbers.rv }) as Receipt, completed: false };
    }
    const invoice = p.invoices?.find(i => i['Inv No'] === p.receipt['Inv No']);
    if (!invoice) throw new Error('Choose the invoice this payment is for');
    const owed = computeInvoiceAR(invoice, p.receipts).outstanding;
    return recordPayment({ ...p, invoice, settles: (Number(p.receipt.Amount) || 0) >= owed - 0.005 });
}
