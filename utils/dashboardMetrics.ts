/**
 * The counting rules behind the Overview Dashboard, in one place so every widget agrees.
 */
import { normalizeBrand } from '../services/accountingApi';

const toNum = (v: unknown): number => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    const n = parseFloat(String(v ?? '').replace(/,/g, ''));
    return Number.isFinite(n) ? n : 0;
};

// ── Revenue ──────────────────────────────────────────────────────────────────

/**
 * Does this invoice count as revenue?
 * Issued (not draft / cancelled / void), and not a deposit invoice that has since been finalised:
 * the final invoice carries the WHOLE sale, so counting both books the same order twice
 * (TI2026-00002 + TI2026-00004, $208,868). Collection and the Invoices page already do this.
 */
export function isRevenueInvoice(inv: any): boolean {
    const status = String(inv?.Status || '').trim().toLowerCase();
    if (status === '' || ['draft', 'cancel', 'cancelled', 'void', 'voided'].includes(status)) return false;
    return !inv?.deposit_finalized_by;
}

const squash = (name: unknown): string => String(name || '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '');

/**
 * Customers who ask to be invoiced under another name. The invoices keep the name they asked
 * for; only customer totals treat them as one. Keys and values are squashed names.
 */
const SAME_CUSTOMER: Record<string, string> = {
    itsolutionpartner: 'itsolutiondigitalcoltd', // IT Solution Digital (confirmed 2026-12-15)
};

/** "PROXY SOLUTIONS Co.,LTD" and "PROXY SOLUTIONS CO., LTD." are one customer. */
export const companyKey = (name: unknown): string => SAME_CUSTOMER[squash(name)] ?? squash(name);

export interface NamedValue { name: string; value: number }

/** Customers by revenue, largest first. Shows the spelling used on most of their invoices. */
export function revenueByCustomer(invoices: any[]): NamedValue[] {
    const map = new Map<string, { value: number; spellings: Map<string, number> }>();
    for (const inv of invoices) {
        const name = String(inv['Company Name'] || '').trim() || 'Unknown';
        const key = companyKey(name) || name;
        const row = map.get(key) ?? { value: 0, spellings: new Map<string, number>() };
        row.value += toNum(inv.Amount);
        row.spellings.set(name, (row.spellings.get(name) ?? 0) + 1);
        map.set(key, row);
    }
    return [...map.values()]
        .map(({ value, spellings }) => ({ name: [...spellings].sort((a, b) => b[1] - a[1])[0][0], value: Math.round(value * 100) / 100 }))
        .sort((a, b) => b.value - a.value);
}

/** Lines that are accounting adjustments, not something that was sold. */
const NOT_A_PRODUCT = new Set(['deposit', 'vatout', 'promo']);

const NAMED_BRANDS = ['ASUS', 'Lenovo', 'MSI', 'Dell', 'HP', 'Acer', 'Epson', 'Ruijie', 'Vertiv'];

/** Brand of one invoice line: the catalogue, then stock records, then the product's own name. */
const lineBrand = (line: any, codeToBrand: Record<string, string>): string => {
    const code = String(line.itemCode || '').trim().toLowerCase();
    const listed = codeToBrand[code] || String(line.Brand || line.brand || '').trim();
    if (listed) return normalizeBrand(listed);
    const name = String(line.modelName || '');
    if (line.isPCBuild || /\b(pc build|custom (desktop|pc))/i.test(name)) return 'PC Build';
    const named = NAMED_BRANDS.find(brand => new RegExp(`\\b${brand}\\b`, 'i').test(name));
    return named ? normalizeBrand(named) : 'Other';
};

const parseLines = (inv: any): any[] => {
    let lines: any = inv?.ItemsJSON;
    if (typeof lines === 'string') {
        try { lines = JSON.parse(lines); } catch { return []; }
    }
    return Array.isArray(lines) ? lines : [];
};

/**
 * Revenue by brand. Each invoice's actual total (VAT added, cashback and deposit offsets taken
 * off) is shared over its product lines, so the brands always add up to the same revenue the
 * other widgets show. Summing raw line amounts did not: it ignored cashback and counted
 * QuickBooks "VAT Out" lines as if they were products. A credit note reduces its own brand; a
 * discount note tied to no product is shared across all brands.
 */
export function revenueByBrand(invoices: any[], codeToBrand: Record<string, string>): NamedValue[] {
    const map = new Map<string, number>();
    const add = (brand: string, value: number) => map.set(brand, (map.get(brand) ?? 0) + value);
    let unattached = 0; // discounts that belong to no product
    for (const inv of invoices) {
        const total = toNum(inv.Amount);
        if (total === 0) continue;
        const sign = Math.sign(total);
        const lines = parseLines(inv)
            .filter(li => li && !li.isPromotion && !NOT_A_PRODUCT.has(String(li.itemCode || '').trim().toLowerCase()))
            .map(li => ({ li, amount: toNum(li.amount) }))
            .filter(l => l.amount * sign > 0);
        const gross = lines.reduce((s, l) => s + l.amount, 0);
        if (lines.length === 0) {
            if (total < 0) unattached += total; else add('Unassigned', total);
            continue;
        }
        for (const l of lines) add(lineBrand(l.li, codeToBrand), total * (l.amount / gross));
    }
    const attributed = [...map.values()].reduce((s, v) => s + v, 0);
    const scale = attributed > 0 ? (attributed + unattached) / attributed : 1;
    const result = [...map.entries()]
        .map(([name, value]) => ({ name, value: Math.round(value * scale * 100) / 100 }))
        .filter(d => d.value > 0)
        .sort((a, b) => b.value - a.value);
    // Put any rounding penny on the largest brand so the chart total matches revenue exactly.
    if (result.length) {
        const drift = Math.round((attributed + unattached) * 100) - result.reduce((s, d) => s + Math.round(d.value * 100), 0);
        result[0].value = (Math.round(result[0].value * 100) + drift) / 100;
    }
    return result;
}

// ── Pipelines ────────────────────────────────────────────────────────────────
// The app writes "Closure (Win)"; imported rows say "Close (Win)" (172 of 175 B2B pipelines).
// Both mean the same, and matching only the first showed won deals as pending work.

const PIPELINE_CLOSED = /^\s*clos(?:e|ure)\s*\(\s*(win|lose)\s*\)/i;

export const isPipelineWon = (status: unknown): boolean =>
    PIPELINE_CLOSED.exec(String(status || ''))?.[1].toLowerCase() === 'win';

export const isPipelineClosed = (status: unknown): boolean => PIPELINE_CLOSED.test(String(status || ''));

/** One label per meaning, so the status chart does not show two "won" slices. */
export const pipelineStatusLabel = (status: unknown): string => {
    const match = PIPELINE_CLOSED.exec(String(status || ''));
    if (match) return match[1].toLowerCase() === 'win' ? 'Closure (Win)' : 'Closure (Lose)';
    return String(status || '').trim() || 'Active';
};
