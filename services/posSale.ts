/**
 * A sale at the counter: invoice, receipt, stock, serials and both journal entries in one save.
 * POS sales are always kept in the B2C books.
 */
import { PosCartItem, PosPaymentEntry, PosSessionForm } from '../types';
import { buildReceiptEntry } from './accountingApi';
import { prepareRow } from './api';
import { planInvoice, retryIfStockMoved } from './issueInvoice';
import { fingerprint, saveAll, SaveStep } from './saveAll';

export interface PosSaleParams {
    ticket: string;
    cart: PosCartItem[];
    session: PosSessionForm;
    payments: PosPaymentEntry[];
    totals: { grandTotal: number; tax: number };
    /** Change handed back, always in cash. */
    change: number;
    /** yyyy-mm-dd */
    date: string;
    brandByCode: Map<string, string>;
}

export interface PosSale { invNo: string; rvNo: string; invoice: Record<string, any>; receipt: Record<string, any> }

export async function planPosSale(p: PosSaleParams): Promise<{ steps: SaveStep[]; invoice: Record<string, any>; receipt: Record<string, any> }> {
    const year = new Date().getFullYear();
    const customer = p.session.contactName || p.session.companyName || 'Walk-In Customer';
    const items = p.cart.map((item, i) => ({
        id: item.id, no: i + 1, itemCode: item.itemCode, modelName: item.modelName, description: item.description,
        qty: item.qty, unitPrice: item.unitPrice, amount: item.amount, serialNumber: item.serialNumber || '',
    }));
    const invoice = {
        'Inv Date': p.date, 'SO No': null, 'Company Name': customer, 'Contact Name': p.session.contactName || '', 'Phone Number': p.session.phoneNumber || '',
        Amount: p.totals.grandTotal, Taxable: p.session.taxType === 'VAT' ? 'VAT' : 'NON-VAT', 'Tax Type': p.session.taxType, Status: 'Completed',
        Currency: p.session.currency, 'Created By': p.session.createdBy, ItemsJSON: items,
    };
    const { steps } = await planInvoice({
        ticket: p.ticket, row: invoice, items, draft: null, isService: false, isB2B: false, date: p.date, totals: p.totals,
        brandByCode: p.brandByCode, createdBy: p.session.createdBy, series: { prefix: `POS-${year}-`, digits: 4 }, everyUnitNeedsItsSerial: true,
    });

    // Change is given from cash, so the cash line is what stays in the drawer.
    const kept = p.payments
        .map(e => ({ method: e.method as string, amount: e.method === 'Cash' ? (e.amount || 0) - p.change : (e.amount || 0) }))
        .filter(e => e.amount > 0.005);
    const receipt = {
        'RV Date': p.date, 'Inv No': '{{inv}}', 'SO No': null, 'Company Name': customer, 'Contact Name': p.session.contactName || '', 'Phone Number': p.session.phoneNumber || '',
        Amount: p.totals.grandTotal, Currency: p.session.currency, 'Payment Method': p.payments.map(e => e.method).join(' + '), 'Tax Type': p.session.taxType,
        Status: 'Issued', 'Created By': p.session.createdBy, ItemsJSON: items,
    };
    steps.push({ do: 'number', prefix: `POSRV-${year}-`, digits: 4, as: 'rv' });
    steps.push({ do: 'insert', table: 'receipts', row: prepareRow('Receipts', { ...receipt, 'RV No': '{{rv}}' }, false) });
    steps.push({ do: 'not_overpaid', table: 'invoices', inv_no: '{{inv}}' });
    const entry = buildReceiptEntry({
        rvNo: '{{rv}}', entryDate: p.date, amount: p.totals.grandTotal, paymentMethod: kept[0]?.method ?? 'Cash',
        payments: kept.length ? kept : undefined, createdBy: p.session.createdBy,
    });
    if (entry) steps.push({ do: 'entry', as: 'receipt_entry', ...entry });
    return { steps, invoice, receipt };
}

export async function recordPosSale(p: PosSaleParams): Promise<PosSale> {
    const about = ['pos sale', p.totals.grandTotal, p.date, fingerprint([p.cart, p.payments, p.session])].join(' | ');
    return retryIfStockMoved(async () => {
        const { steps, invoice, receipt } = await planPosSale(p);
        const { numbers } = await saveAll(p.ticket, about, steps, ['Invoices', 'Receipts', 'Inventory', 'Serial Numbers']);
        return {
            invNo: numbers.inv, rvNo: numbers.rv,
            invoice: { ...invoice, 'Inv No': numbers.inv }, receipt: { ...receipt, 'Inv No': numbers.inv, 'RV No': numbers.rv },
        };
    });
}
