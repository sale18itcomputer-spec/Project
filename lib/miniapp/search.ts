/** Search over the documents already loaded in the Telegram app. Each result says how to open it. */
import { NavigationState } from '../../contexts/NavigationContext';

type Row = Record<string, any>;
export interface DocumentHit { module: string; label: string; sublabel: string; meta?: string; open: NavigationState }

const MODULES = [
    { module: 'Quotations', key: 'quotations', view: 'quotations', no: 'Quote No', amount: 'Amount' },
    { module: 'Sale Orders', key: 'saleOrders', view: 'sale-orders', no: 'SO No', amount: 'Total Amount' },
    { module: 'Invoices', key: 'invoices', view: 'invoices', no: 'Inv No', amount: 'Amount' },
    { module: 'Delivery Orders', key: 'deliveryOrders', view: 'delivery-orders', no: 'DO No' },
    { module: 'Receipts', key: 'receipts', view: 'receipts', no: 'RV No', amount: 'Amount' },
] as const;

const money = (v: unknown) => {
    const n = parseFloat(String(v ?? '').replace(/,/g, ''));
    return isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : undefined;
};

export function searchDocuments(data: Partial<Record<typeof MODULES[number]['key'], Row[] | null>>, text: string, max = 50): DocumentHit[] {
    const q = text.trim().toLowerCase();
    if (q.length < 2) return [];
    const has = (v: unknown) => String(v ?? '').toLowerCase().includes(q);
    return MODULES.flatMap(m => (data[m.key] ?? []).filter(r => r[m.no] && (has(r[m.no]) || has(r['Company Name']))).map(r => ({
        module: m.module, label: String(r[m.no]), sublabel: String(r['Company Name'] ?? ''), meta: 'amount' in m ? money(r[m.amount]) : undefined,
        // The document goes along, exactly as when it is tapped in its own list.
        open: { view: m.view, action: 'view', payload: { action: 'view', data: r } },
    }))).slice(0, max);
}
