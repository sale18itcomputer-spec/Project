export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'accent';

/**
 * Canonical status → tone map (keys are lowercased). This is where the "what
 * color is 'Pending'?" question is answered once for the entire app. Add new
 * domain statuses here rather than in individual dashboards.
 */
export const STATUS_TONE_MAP: Record<string, StatusTone> = {
    // ── Positive / done ──
    'completed': 'success',
    'complete': 'success',
    'close (win)': 'success',
    'win': 'success',
    'won': 'success',
    'issued': 'success',
    'delivered': 'success',
    'active': 'success',
    'paid': 'success',
    'confirmed': 'success',
    'approved': 'success',
    'done': 'success',
    'received': 'success',
    'in stock': 'success',
    'available': 'success',
    'resolved': 'success',
    'quoted': 'success',
    'good': 'success',

    // ── In progress / awaiting action ──
    'pending': 'warning',
    'processing': 'warning',
    'in progress': 'warning',
    'partial': 'warning',
    'partially paid': 'warning',
    'on hold': 'warning',
    'low stock': 'warning',
    'reserved': 'warning',
    'pre-order': 'warning',
    'pending parts': 'warning',
    'returned': 'warning',
    'transferred back': 'warning',
    'unpaid': 'warning',
    'fair': 'warning',
    'high': 'warning',

    // ── Informational / new / draft ──
    'draft': 'info',
    'open': 'info',
    'new': 'info',
    'submitted': 'info',
    'sent': 'info',
    'posted': 'info',
    'in service': 'info',
    'normal': 'info',

    // ── Negative ──
    'close (lose)': 'danger',
    'lose': 'danger',
    'lost': 'danger',
    'cancel': 'danger',
    'cancelled': 'danger',
    'canceled': 'danger',
    'rejected': 'danger',
    'overdue': 'danger',
    'void': 'danger',
    'out of stock': 'danger',
    'failed': 'danger',
    'damaged': 'danger',
    'poor': 'danger',
    'blocked': 'danger',
    'urgent': 'danger',
    'critical': 'danger',

    // ── Muted / inactive ──
    'inactive': 'neutral',
    'close': 'neutral',
    'closed': 'neutral',
    'sold': 'neutral',
    'discontinued': 'neutral',
    'retired': 'neutral',
    'written off': 'neutral',
    'low': 'neutral',
    'no bill': 'neutral',
    'archived': 'neutral',
};

/** Resolve a raw status string to a semantic tone. Unknown statuses fall back to neutral. */
export function resolveStatusTone(status: string | null | undefined): StatusTone {
    if (!status) return 'neutral';
    return STATUS_TONE_MAP[status.trim().toLowerCase()] ?? 'neutral';
}

/** Some tables store "Cancel" and others "Cancelled". Both are shown as the same word. */
export const statusLabel = (status: string): string => /^(cancel|canceled)$/i.test(status.trim()) ? 'Cancelled' : status;
