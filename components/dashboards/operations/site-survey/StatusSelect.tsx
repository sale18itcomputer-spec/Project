'use client';

import React from 'react';
import { cn } from '../../../../lib/utils';
import { PROSPECT_STATUSES } from '../../../../utils/siteSurvey';
import type { ProspectStatus } from '../../../../types';

export const STATUS_TONE: Record<ProspectStatus, string> = {
    'New': 'border-primary/30 bg-primary/10 text-primary',
    'Contacted': 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400',
    'Interested': 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
    'Not interested': 'border-border bg-muted text-muted-foreground',
};

interface StatusSelectProps {
    value: ProspectStatus;
    onChange: (status: ProspectStatus) => void;
    /** Without edit rights the status is shown, not changed. */
    readOnly?: boolean;
    label: string;
}

const StatusSelect: React.FC<StatusSelectProps> = ({ value, onChange, readOnly, label }) => {
    const base = cn('rounded-full border px-2.5 py-1 text-xs font-semibold', STATUS_TONE[value]);
    if (readOnly) return <span className={cn(base, 'whitespace-nowrap')}>{value}</span>;
    return (
        <select
            aria-label={label}
            value={value}
            onChange={e => onChange(e.target.value as ProspectStatus)}
            onClick={e => e.stopPropagation()}
            onKeyDown={e => e.stopPropagation()}
            className={cn(base, 'cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring')}
        >
            {PROSPECT_STATUSES.map(s => (
                <option key={s} value={s} className="bg-card text-foreground">{s}</option>
            ))}
        </select>
    );
};

export default StatusSelect;
