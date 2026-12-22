/** Lines of a quotation or sale order on the phone. What the phone does not show (commission, promotion) is kept as it was. */
import type { MiniLineItem } from '../../components/miniapp/forms/MobileFormBase';

export type PhoneLine = MiniLineItem & { commission?: number | string; isPromotion?: boolean };
const num = (v: unknown) => parseFloat(String(v ?? '')) || 0;

/** The same sum as on the computer: the commission is part of the price. A promotion keeps its own amount. */
export const lineAmount = (i: PhoneLine): number => i.isPromotion ? num(i.amount) : num(i.qty) * (num(i.unitPrice) + num(i.commission));
export const linesTotal = (items: PhoneLine[]): number => items.reduce((sum, i) => sum + lineAmount(i), 0);

const asList = (stored: unknown): any[] => {
    try { const list = typeof stored === 'string' ? JSON.parse(stored) : stored; return Array.isArray(list) ? list : []; } catch { return []; }
};

/** The stored lines, ready to edit. */
export const openLines = (stored: unknown): PhoneLine[] => asList(stored).map((it, i) => ({
    ...it, id: it.id || `i-${Date.now()}-${i}`, no: it.no ?? i + 1, itemCode: it.itemCode || '', modelName: it.modelName || '',
    description: it.description || '', qty: it.qty ?? 1, unitPrice: it.unitPrice ?? 0, amount: it.amount ?? 0,
}));

/** Counts again after a line was removed. Notes and promotions have no number. */
export const renumber = <T extends PhoneLine>(items: T[]): T[] => { let n = 0; return items.map(i => i.no === 0 || i.isPromotion ? { ...i, no: 0 } : { ...i, no: ++n }); };
