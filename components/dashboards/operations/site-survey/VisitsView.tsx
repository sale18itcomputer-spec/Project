'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Building2, CalendarDays, Clock, Flag, Pencil, Trash2, User } from 'lucide-react';
import { cn } from '../../../../lib/utils';
import { parseDate } from '../../../../utils/time';
import { PROSPECT_STATUSES, surveyProspects, surveySummary } from '../../../../utils/siteSurvey';
import type { ProspectStatus, SiteSurveyLog } from '../../../../types';
import { Button } from '../../../ui/button';
import EmptyState from '../../../common/EmptyState';
import StatusSelect, { STATUS_TONE } from './StatusSelect';

const fmt = (value: string, options: Intl.DateTimeFormatOptions) => {
    const d = parseDate(value);
    return d ? d.toLocaleDateString('en-GB', options) : 'No date';
};

const timeRange = (s: SiteSurveyLog) => [s['Start Time'], s['End Time']].filter(Boolean).join(' – ');

interface VisitsViewProps {
    /** Already filtered by the search box. */
    surveys: SiteSurveyLog[];
    loading: boolean;
    selectedId: string | null;
    onSelect: (siteId: string | null) => void;
    onEdit?: (survey: SiteSurveyLog) => void;
    onDelete?: (survey: SiteSurveyLog) => void;
    canChangeStatus: boolean;
    onStatusChange: (siteId: string, index: number, name: string, status: ProspectStatus) => void;
}

const VisitsView: React.FC<VisitsViewProps> = ({
    surveys, loading, selectedId, onSelect, onEdit, onDelete, canChangeStatus, onStatusChange,
}) => {
    const [statusFilter, setStatusFilter] = useState<ProspectStatus | null>(null);

    const sorted = useMemo(
        () => [...surveys].sort((a, b) =>
            (parseDate(b.Date)?.getTime() ?? 0) - (parseDate(a.Date)?.getTime() ?? 0)
            || String(b['Site ID']).localeCompare(String(a['Site ID']))),
        [surveys],
    );

    // Desktop shows the newest visit beside the list; a phone shows the list until one is tapped.
    const selected = sorted.find(s => s['Site ID'] === selectedId) ?? null;
    const shown = selected ?? sorted[0] ?? null;

    useEffect(() => { setStatusFilter(null); }, [shown?.['Site ID']]);

    if (loading && sorted.length === 0) {
        return <div className="p-8 text-sm text-muted-foreground">Loading surveys…</div>;
    }
    if (!shown) {
        return <EmptyState title="No site surveys found" description="Site visits you log will appear here." />;
    }

    const prospects = surveyProspects(shown);
    const summary = surveySummary(shown);
    const nextAction = String(shown['Next Action (If Any)'] || '').trim();
    const visible = prospects
        .map((p, index) => ({ ...p, index }))
        .filter(p => !statusFilter || p.status === statusFilter);

    let month = '';

    return (
        <div className="grid h-full min-h-0 gap-4 lg:grid-cols-[minmax(280px,360px)_1fr]">
            {/* ── Visit list ─────────────────────────────────────────────── */}
            <ul className={cn('min-h-0 overflow-y-auto rounded-lg border border-border bg-card', selected && 'hidden lg:block')}>
                {sorted.map(s => {
                    const list = surveyProspects(s);
                    const fresh = list.filter(p => p.status === 'New').length;
                    const keen = list.filter(p => p.status === 'Interested').length;
                    const active = s['Site ID'] === shown['Site ID'];
                    const heading = fmt(s.Date, { month: 'long', year: 'numeric' });
                    const showHeading = heading !== month;
                    month = heading;
                    return (
                        <React.Fragment key={s['Site ID']}>
                            {showHeading && (
                                <li className="sticky top-0 border-b border-border bg-muted px-3 py-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                                    {heading}
                                </li>
                            )}
                            <li>
                                <button
                                    type="button"
                                    onClick={() => onSelect(s['Site ID'] || null)}
                                    aria-current={active}
                                    className={cn(
                                        'flex w-full gap-3 border-b border-border px-3 py-3 text-left transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                                        active && 'lg:bg-primary/10 lg:hover:bg-primary/10',
                                    )}
                                >
                                    <span className="flex w-11 flex-shrink-0 flex-col items-center rounded-md border border-border bg-background py-1 leading-none">
                                        <span className="text-lg font-bold text-foreground">{fmt(s.Date, { day: '2-digit' })}</span>
                                        <span className="text-[10px] font-semibold uppercase text-muted-foreground">{fmt(s.Date, { weekday: 'short' })}</span>
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span className="block truncate text-sm font-semibold text-foreground">{s.Location}</span>
                                        <span className="block truncate text-xs text-muted-foreground">
                                            {[timeRange(s), s['Responsible By']].filter(Boolean).join(' · ')}
                                        </span>
                                        <span className="mt-1 flex flex-wrap items-center gap-1 text-[11px] font-semibold">
                                            <span className="text-muted-foreground">{list.length} {list.length === 1 ? 'company' : 'companies'}</span>
                                            {fresh > 0 && <span className={cn('rounded-full border px-1.5', STATUS_TONE.New)}>{fresh} new</span>}
                                            {keen > 0 && <span className={cn('rounded-full border px-1.5', STATUS_TONE.Interested)}>{keen} interested</span>}
                                            {String(s['Next Action (If Any)'] || '').trim() && <Flag className="h-3 w-3 text-amber-500" aria-label="Has a next action" />}
                                        </span>
                                    </span>
                                </button>
                            </li>
                        </React.Fragment>
                    );
                })}
            </ul>

            {/* ── Selected visit ─────────────────────────────────────────── */}
            <section className={cn('min-h-0 flex-col overflow-y-auto rounded-lg border border-border bg-card', selected ? 'flex' : 'hidden lg:flex')}>
                <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border p-4">
                    <div className="min-w-0">
                        <button type="button" onClick={() => onSelect(null)} className="mb-2 flex items-center gap-1 text-xs font-semibold text-primary lg:hidden">
                            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> All visits
                        </button>
                        <h2 className="text-lg font-bold text-foreground">{shown.Location}</h2>
                        <p className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                            <span className="flex items-center gap-1"><CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />{fmt(shown.Date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</span>
                            {timeRange(shown) && <span className="flex items-center gap-1"><Clock className="h-3.5 w-3.5" aria-hidden="true" />{timeRange(shown)}</span>}
                            <span className="flex items-center gap-1"><User className="h-3.5 w-3.5" aria-hidden="true" />{shown['Responsible By']}</span>
                            <span>{shown['Site ID']}</span>
                        </p>
                    </div>
                    <div className="flex gap-2">
                        {onEdit && (
                            <Button size="sm" variant="outline" onClick={() => onEdit(shown)}>
                                <Pencil className="h-4 w-4" aria-hidden="true" /> Edit
                            </Button>
                        )}
                        {onDelete && (
                            <Button size="sm" variant="ghostDanger" onClick={() => onDelete(shown)} aria-label="Delete survey">
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                            </Button>
                        )}
                    </div>
                </header>

                <div className="space-y-4 p-4">
                    {nextAction && (
                        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                            <h3 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                                <Flag className="h-3.5 w-3.5" aria-hidden="true" /> Next action
                            </h3>
                            <p className="mt-1 whitespace-pre-line text-sm text-foreground">{nextAction}</p>
                        </div>
                    )}

                    {summary && (
                        <div>
                            <h3 className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">Observations</h3>
                            <p className="mt-1 max-w-prose whitespace-pre-line text-sm leading-relaxed text-foreground">{summary}</p>
                        </div>
                    )}

                    <div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                                <Building2 className="h-3.5 w-3.5" aria-hidden="true" /> Companies found ({prospects.length})
                            </h3>
                            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter companies by status">
                                {PROSPECT_STATUSES.map(status => {
                                    const count = prospects.filter(p => p.status === status).length;
                                    if (!count) return null;
                                    return (
                                        <button
                                            key={status}
                                            type="button"
                                            aria-pressed={statusFilter === status}
                                            onClick={() => setStatusFilter(f => (f === status ? null : status))}
                                            className={cn('rounded-full border px-2 py-0.5 text-[11px] font-semibold', STATUS_TONE[status], statusFilter === status && 'ring-2 ring-ring')}
                                        >
                                            {status} {count}
                                        </button>
                                    );
                                })}
                            </div>
                        </div>

                        {prospects.length === 0 ? (
                            <p className="mt-2 text-sm text-muted-foreground">No companies recorded for this visit.</p>
                        ) : (
                            <ul className="mt-2 divide-y divide-border rounded-lg border border-border">
                                {visible.map(p => (
                                    <li key={`${p.index}-${p.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 sm:flex-nowrap">
                                        <span className="w-6 flex-shrink-0 text-right text-xs tabular-nums text-muted-foreground">{p.index + 1}</span>
                                        <span className="min-w-0 flex-1 basis-3/4 sm:basis-0">
                                            <span className="block text-sm font-medium text-foreground">{p.name}</span>
                                            {p.note && <span className="block text-xs text-muted-foreground">{p.note}</span>}
                                        </span>
                                        <span className="ml-9 sm:ml-0">
                                        <StatusSelect
                                            label={`Status for ${p.name}`}
                                            value={p.status}
                                            readOnly={!canChangeStatus}
                                            onChange={status => onStatusChange(shown['Site ID']!, p.index, p.name, status)}
                                        />
                                        </span>
                                    </li>
                                ))}
                                {visible.length === 0 && <li className="px-3 py-3 text-sm text-muted-foreground">No company has this status.</li>}
                            </ul>
                        )}
                    </div>
                </div>
            </section>
        </div>
    );
};

export default VisitsView;
