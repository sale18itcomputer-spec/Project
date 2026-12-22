import * as React from 'react';
import { cn } from '../../lib/utils';
import { resolveStatusTone, statusLabel, StatusTone } from '../../lib/statusTones';

export { resolveStatusTone, statusLabel };
export type { StatusTone };

/**
 * Canonical status badge for the whole app.
 *
 * Before this existed, most list/detail dashboards each declared their own local
 * `StatusBadge` + `statusConfig` map. The colors drifted (e.g. "Cancel" was rose
 * in Invoices/Sale Orders but violet in Quotations) and the padding/radius varied
 * between modules. This component is the single source of truth: a status string
 * resolves to a semantic tone, and every tone renders identically everywhere.
 *
 * Usage:
 *   <StatusBadge status={invoice.Status} />        // tone inferred from the word
 *   <StatusBadge status="Custom" tone="warning" /> // explicit tone override
 *   <StatusBadge status="Active" dot size="sm" />  // with leading dot, compact
 */


/** Background + text classes per tone. Matches the app's long-standing
 *  `bg-{color}-500/10` tint, with text dark enough to read on a light page. */
const TONE_CLASSES: Record<StatusTone, string> = {
    success: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    warning: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
    danger:  'bg-rose-500/10 text-rose-700 dark:text-rose-400',
    info:    'bg-sky-500/10 text-sky-700 dark:text-sky-400',
    accent:  'bg-violet-500/10 text-violet-700 dark:text-violet-400',
    neutral: 'bg-muted text-muted-foreground',
};

const DOT_CLASSES: Record<StatusTone, string> = {
    success: 'bg-emerald-500',
    warning: 'bg-amber-500',
    danger:  'bg-rose-500',
    info:    'bg-sky-500',
    accent:  'bg-violet-500',
    neutral: 'bg-muted-foreground/60',
};

export interface StatusBadgeProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, 'children'> {
    /** The raw status text. Also used as the label unless `children` is provided. */
    status?: string | null;
    /** Force a tone instead of inferring it from `status`. */
    tone?: StatusTone;
    /** `md` (default) matches the historical dashboard badge; `sm` is compact for dense tables. */
    size?: 'sm' | 'md';
    /** Show a leading colored dot. */
    dot?: boolean;
    /** Override the visible label (defaults to `status`). */
    children?: React.ReactNode;
}

export function StatusBadge({
    status,
    tone,
    size = 'md',
    dot = false,
    className,
    children,
    ...rest
}: StatusBadgeProps) {
    const resolvedTone = tone ?? resolveStatusTone(status);
    const label = children ?? (status ? statusLabel(status) : '—');
    const sizeCls = size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-3 py-1 text-xs';

    return (
        <span
            className={cn(
                'inline-flex items-center gap-1.5 font-semibold rounded-md whitespace-nowrap',
                sizeCls,
                TONE_CLASSES[resolvedTone],
                className,
            )}
            {...rest}
        >
            {dot && <span className={cn('h-1.5 w-1.5 rounded-full', DOT_CLASSES[resolvedTone])} />}
            {label}
        </span>
    );
}

export default StatusBadge;
