/** Small document rules shared by the sales forms, kept here so tests/ can check them. */

/**
 * Issuing an invoice already deducts its stock and marks its serials Sold. A delivery order for
 * that invoice must not deduct again: it would take a second unit from another lot.
 */
export const invoiceAlreadyMovedStock = (invoiceStatus?: string | null): boolean =>
    !!invoiceStatus && invoiceStatus !== 'Draft' && invoiceStatus !== 'Cancel';

/** The unit price the customer sees: the commission is part of it. */
export const quotedPrice = (item: { unitPrice?: unknown; commission?: unknown }): number =>
    Math.round(((parseFloat(String(item.unitPrice)) || 0) + (parseFloat(String(item.commission)) || 0)) * 100) / 100;

/** A sale order line as it goes on an invoice. An invoice knows no commission, only the one price. */
export const invoiceLine = <T extends { qty?: unknown; unitPrice?: unknown; commission?: unknown; isPromotion?: boolean }>(item: T): T =>
    item.isPromotion || !(parseFloat(String(item.commission)) || 0) ? item
        : { ...item, unitPrice: quotedPrice(item), commission: 0, amount: Math.round((parseFloat(String(item.qty)) || 0) * quotedPrice(item) * 100) / 100 };

/**
 * A line's amount when a saved document is opened. Normal lines are recalculated; a cashback or
 * promotion row has qty 0 and keeps its own (negative) amount, or opening the document wipes it.
 */
export const loadedLineAmount = (
    item: { isPromotion?: boolean; amount?: unknown },
    recalculated: number,
): number => (item.isPromotion ? (parseFloat(String(item.amount)) || 0) : recalculated);

/**
 * The statuses an invoice may be given in the form. Cancelling an issued invoice also moves stock and
 * the ledger, so that is done with Void; and neither a cancelled nor an issued one can go back.
 */
export const invoiceStatusChoices = <T extends string>(current: string | null | undefined, all: readonly T[]): T[] =>
    all.filter(s => !current || current === 'Draft' ? true : current === 'Cancel' ? s === 'Cancel' : s === 'Processing' || s === 'Completed');
