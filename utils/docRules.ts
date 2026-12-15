/** Small document rules shared by the sales forms, kept here so tests/ can check them. */

/**
 * Issuing an invoice already deducts its stock and marks its serials Sold. A delivery order for
 * that invoice must not deduct again: it would take a second unit from another lot.
 */
export const invoiceAlreadyMovedStock = (invoiceStatus?: string | null): boolean =>
    !!invoiceStatus && invoiceStatus !== 'Draft' && invoiceStatus !== 'Cancel';

/**
 * A line's amount when a saved document is opened. Normal lines are recalculated; a cashback or
 * promotion row has qty 0 and keeps its own (negative) amount, or opening the document wipes it.
 */
export const loadedLineAmount = (
    item: { isPromotion?: boolean; amount?: unknown },
    recalculated: number,
): number => (item.isPromotion ? (parseFloat(String(item.amount)) || 0) : recalculated);
