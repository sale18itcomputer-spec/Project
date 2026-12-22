import { Quotation } from '../types';

/**
 * Opens a quotation in its own browser tab. Call it straight from a click: a tab opened after a page
 * change can be blocked as a pop-up. Without a number it is a new one, filled in with `initialData`.
 */
export function openQuotationTab(quoteNo: string | null, initialData?: Partial<Quotation> & Record<string, unknown>): void {
    let url = quoteNo ? `/standalone/quotation/${encodeURIComponent(quoteNo)}` : '/standalone/quotation/new';
    // Prefill data is handed over via localStorage (shared between tabs, unlike sessionStorage), under
    // a one-time key the new tab reads and clears. Duplicating a quotation leaves its items in
    // sessionStorage just before calling us: fold those in too.
    if (!quoteNo && initialData) {
        let items: unknown;
        try { const s = sessionStorage.getItem('duplicate_quotation_items'); if (s) items = JSON.parse(s); } catch { /* ignore */ }
        const key = `quote-draft-${Date.now()}`;
        try {
            localStorage.setItem(key, JSON.stringify({ initialData, items }));
            sessionStorage.removeItem('duplicate_quotation_items');
            url += `?draft=${encodeURIComponent(key)}`;
        } catch { /* a plain new tab without prefill */ }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
}
