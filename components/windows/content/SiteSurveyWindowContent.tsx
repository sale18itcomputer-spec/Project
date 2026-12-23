'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { SiteSurveyLog, ProspectStatus } from '@/types';
import { createRecord, updateRecord, deleteRecord, readRecordById } from '@/services/api';
import { composeRemark, splitPastedNames, surveyProspects, surveySummary } from '@/utils/siteSurvey';
import StatusSelect from '@/components/dashboards/operations/site-survey/StatusSelect';
import { FormSection, FormInput, FormTextarea } from '@/components/common/FormControls';
import { useAuth } from '@/contexts/AuthContext';
import { useData } from '@/contexts/DataContext';
import { useToast } from '@/contexts/ToastContext';
import { useWindowManager } from '@/contexts/WindowManagerContext';
import { useUnsavedWork } from '@/hooks/useUnsavedWork';
import { formatToSheetDate, formatToInputDate } from '@/utils/time';
import { Trash2, Check, Loader2, Plus, X } from 'lucide-react';
import ConfirmationModal from '@/components/modals/ConfirmationModal';

const getTodayDateString = () => {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
};

/** A company row being edited; `key` keeps React inputs stable while rows are removed. */
interface ProspectDraft {
    key: number;
    name: string;
    note: string;
    status: ProspectStatus;
}

interface SiteSurveyWindowContentProps {
    windowId: string;
    siteId: string | null;
}

const SiteSurveyWindowContent: React.FC<SiteSurveyWindowContentProps> = ({
    windowId,
    siteId,
}) => {
    const { currentUser } = useAuth();
    const { siteSurveys, setSiteSurveys } = useData();
    const { addToast } = useToast();
    const { closeWindow, requestClose, updateWindow } = useWindowManager();

    const [formData, setFormData] = useState<Partial<SiteSurveyLog>>({});
    const [prospects, setProspects] = useState<ProspectDraft[]>([]);
    const [newName, setNewName] = useState('');
    const [isLoaded, setIsLoaded] = useState(false);
    useUnsavedWork([formData, prospects, newName], { ready: !siteId || isLoaded });
    const [loadError, setLoadError] = useState<string | null>(null);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isDeleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const nextKey = useRef(0);
    const initialised = useRef(false);

    const isEditMode = !!siteId;
    const existingData = useMemo(() => siteSurveys?.find(s => s['Site ID'] === siteId) || null, [siteSurveys, siteId]);

    const previousValues = useCallback(
        (field: 'Location' | 'Responsible By') => [...new Set((siteSurveys ?? []).map(s => String(s[field] || '').trim()).filter(Boolean))].sort(),
        [siteSurveys],
    );

    const toDrafts = useCallback(
        (list: { name: string; note: string; status: ProspectStatus }[]) => list.map(p => ({ ...p, key: nextKey.current++ })),
        [],
    );

    const getInitialState = useCallback((): Partial<SiteSurveyLog> => {
        let nextId = 'S00000001';
        if (siteSurveys && siteSurveys.length > 0) {
            const nums = siteSurveys.map(s => s['Site ID']).filter(id => id?.startsWith('S')).map(id => parseInt(id!.substring(1), 10)).filter(n => !isNaN(n));
            if (nums.length > 0) nextId = `S${String(Math.max(...nums) + 1).padStart(8, '0')}`;
        }
        return { 'Site ID': nextId, 'Date': getTodayDateString(), 'Responsible By': currentUser?.Name || '' };
    }, [siteSurveys, currentUser]);

    // Fill the form ONCE. Refilling whenever the store refreshes would wipe what is being typed.
    useEffect(() => {
        if (initialised.current) return;
        if (!isEditMode) {
            if (!siteSurveys) return; // the next Site ID needs the existing ones
            initialised.current = true;
            setFormData(getInitialState());
            setIsLoaded(true);
            return;
        }
        initialised.current = true;
        // Edit from a fresh read: saving a cached copy could reset follow-up statuses.
        readRecordById('Site_Survey_Logs', siteId!)
            .then((row: SiteSurveyLog) => {
                setFormData({ ...row, 'Date': formatToInputDate(row.Date), 'Remark': surveySummary(row) });
                setProspects(toDrafts(surveyProspects(row)));
                setIsLoaded(true);
            })
            .catch((err: any) => setLoadError(err.message));
    }, [isEditMode, siteId, siteSurveys, getInitialState, toDrafts]);

    const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
        const { name, value } = e.target;
        setFormData(prev => ({ ...prev, [name]: value }));
    }, []);

    // ── Companies found ──────────────────────────────────────────────────────
    const addNames = (names: string[]) => {
        if (names.length === 0) return;
        setProspects(prev => [...prev, ...toDrafts(names.map(name => ({ name, note: '', status: 'New' as const })))]);
        setNewName('');
    };
    const patchProspect = (key: number, patch: Partial<ProspectDraft>) =>
        setProspects(prev => prev.map(p => (p.key === key ? { ...p, ...patch } : p)));
    const removeProspect = (key: number) => setProspects(prev => prev.filter(p => p.key !== key));

    const handleAddKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        addNames(splitPastedNames(newName));
    };
    const handleAddPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
        const text = e.clipboardData.getData('text');
        if (!/\n/.test(text)) return; // a single name pastes normally
        e.preventDefault();
        addNames(splitPastedNames(text));
    };
    const stopEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };

    const duplicateNames = useMemo(() => {
        const seen = new Set<string>();
        const repeated = new Set<string>();
        for (const p of prospects) {
            const key = p.name.trim().toLowerCase();
            if (!key) continue;
            if (seen.has(key)) repeated.add(p.name.trim());
            seen.add(key);
        }
        return [...repeated];
    }, [prospects]);

    const handleSubmit = useCallback(async (e?: React.FormEvent) => {
        if (e) e.preventDefault();
        if (!isLoaded) return;
        setIsSubmitting(true);

        // A name still sitting in the "add" box counts.
        const list = [
            ...prospects.map(p => ({ name: p.name.trim(), note: p.note.trim(), status: p.status })),
            ...splitPastedNames(newName).map(name => ({ name, note: '', status: 'New' as const })),
        ].filter(p => p.name);

        // Only real columns: anything else makes the insert fail.
        const submissionData: Partial<SiteSurveyLog> = {
            'Site ID': formData['Site ID'],
            'Location': (formData.Location || '').trim(),
            'Responsible By': (formData['Responsible By'] || '').trim(),
            'Date': formatToSheetDate(formData.Date),
            'Start Time': formData['Start Time'] || '',
            'End Time': formData['End Time'] || '',
            'Remark': composeRemark(formData.Remark || '', list),
            'Next Action (If Any)': formData['Next Action (If Any)'] || '',
            'Prospects': list,
        };

        try {
            if (isEditMode) {
                const updated: SiteSurveyLog = await updateRecord('Site_Survey_Logs', siteId!, submissionData);
                setSiteSurveys(cur => cur ? cur.map(s => s['Site ID'] === siteId ? updated : s) : [updated]);
                addToast('Survey updated!', 'success');
            } else {
                const created: SiteSurveyLog = await createRecord('Site_Survey_Logs', submissionData);
                setSiteSurveys(cur => cur ? [created, ...cur.filter(s => s['Site ID'] !== created['Site ID'])] : [created]);
                addToast('Survey created!', 'success');
            }
            closeWindow(windowId);
        } catch (err: any) {
            addToast(`Failed to ${isEditMode ? 'update' : 'create'}: ${err.message}`, 'error');
            setIsSubmitting(false);
        }
    }, [formData, prospects, newName, isLoaded, isEditMode, siteId, setSiteSurveys, addToast, closeWindow, windowId]);

    const handleDelete = async () => {
        if (!existingData?.['Site ID']) return;
        const originalSurveys = siteSurveys ? [...siteSurveys] : [];
        const id = existingData['Site ID'];
        setDeleteConfirmOpen(false);
        setSiteSurveys(cur => cur ? cur.filter(s => s['Site ID'] !== id) : null);
        try {
            await deleteRecord('Site_Survey_Logs', id);
            addToast('Survey deleted!', 'success');
            closeWindow(windowId);
        } catch (err: any) {
            addToast(`Failed to delete: ${err.message}`, 'error');
            setSiteSurveys(originalSurveys);
        }
    };

    // Dynamic title & footer
    useEffect(() => {
        const title = isEditMode ? `Site Survey: ${siteId}` : 'Create New Site Survey';
        const footer = isEditMode ? (
            <div className="flex justify-between items-center w-full">
                <button type="button" onClick={() => setDeleteConfirmOpen(true)} className="flex items-center gap-2 font-semibold py-2 px-4 rounded-lg border border-rose-500/50 text-rose-500 hover:bg-rose-500/10 text-sm">
                    <Trash2 size={16} /> Delete
                </button>
                <div className="flex items-center gap-3">
                    <button type="button" onClick={() => requestClose(windowId)} className="font-semibold py-2 px-4 rounded-lg border border-border bg-card text-foreground hover:bg-muted text-sm">Close</button>
                    <button type="submit" form={`site-survey-window-form-${windowId}`} disabled={isSubmitting || !isLoaded} className="bg-primary hover:brightness-110 text-primary-foreground font-semibold py-2 px-4 rounded-md flex items-center text-sm disabled:opacity-50">
                        {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Check className="w-4 h-4 mr-1.5" />}
                        Save Changes
                    </button>
                </div>
            </div>
        ) : (
            <div className="flex justify-end gap-3 w-full">
                <button type="button" onClick={() => requestClose(windowId)} className="bg-card hover:bg-muted text-foreground font-semibold py-2 px-4 rounded-md border border-border transition text-sm">Cancel</button>
                <button type="submit" form={`site-survey-window-form-${windowId}`} disabled={isSubmitting || !isLoaded} className="bg-primary hover:brightness-110 text-primary-foreground font-semibold py-2 px-4 rounded-md flex items-center text-sm disabled:opacity-50">
                    {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Check className="w-4 h-4 mr-1.5" />}
                    Save Survey
                </button>
            </div>
        );
        updateWindow(windowId, { title, footer });
    }, [windowId, siteId, isEditMode, isSubmitting, isLoaded, updateWindow, closeWindow]);

    const inputClass = 'w-full rounded-md border border-border bg-input px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring';

    return (
        <>
            {loadError && (
                <p role="alert" className="m-2 rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-600">
                    Could not load this survey: {loadError}. Close the window and open it again.
                </p>
            )}
            {isEditMode && !isLoaded && !loadError && (
                <p className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading survey…</p>
            )}
            <form id={`site-survey-window-form-${windowId}`} onSubmit={handleSubmit} className={`space-y-4 max-h-full overflow-y-auto p-1 pr-2 custom-scrollbar ${isLoaded ? '' : 'hidden'}`}>
                <FormSection title={`Visit ${formData['Site ID'] ? `· ${formData['Site ID']}` : ''}`}>
                    <div className="md:col-span-2">
                        <FormInput name="Location" label="Location Area / District" value={formData.Location} onChange={handleChange} required list={`ss-areas-${windowId}`} datalistOptions={previousValues('Location')} />
                    </div>
                    <FormInput name="Date" label="Date" value={formData.Date} onChange={handleChange} type="date" required />
                    <FormInput name="Responsible By" label="Responsible By" value={formData['Responsible By']} onChange={handleChange} required list={`ss-people-${windowId}`} datalistOptions={previousValues('Responsible By')} />
                    <FormInput name="Start Time" label="Start Time" value={formData['Start Time']} onChange={handleChange} type="time" />
                    <FormInput name="End Time" label="End Time" value={formData['End Time']} onChange={handleChange} type="time" />
                </FormSection>

                <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-muted-foreground">Companies found ({prospects.length})</h3>
                    <p className="mt-1 text-xs text-muted-foreground">Type a name and press Enter. Paste a list and each line becomes a company.</p>

                    <div className="mt-3 flex gap-2">
                        <input
                            aria-label="Add a company"
                            className={inputClass}
                            value={newName}
                            onChange={e => setNewName(e.target.value)}
                            onKeyDown={handleAddKeyDown}
                            onPaste={handleAddPaste}
                            placeholder="Company name…"
                        />
                        <button type="button" onClick={() => addNames(splitPastedNames(newName))} className="flex flex-shrink-0 items-center gap-1 rounded-md border border-border bg-card px-3 text-sm font-semibold text-foreground hover:bg-muted">
                            <Plus size={16} aria-hidden="true" /> Add
                        </button>
                    </div>

                    {duplicateNames.length > 0 && (
                        <p className="mt-2 text-xs text-amber-600">Listed more than once: {duplicateNames.join(', ')}</p>
                    )}

                    {prospects.length > 0 && (
                        <ul className="mt-3 space-y-2">
                            {prospects.map((p, i) => (
                                <li key={p.key} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                                    <span className="w-6 flex-shrink-0 text-right text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                                    <input aria-label={`Company ${i + 1} name`} className={`${inputClass} sm:flex-[3]`} value={p.name} onChange={e => patchProspect(p.key, { name: e.target.value })} onKeyDown={stopEnter} />
                                    <input aria-label={`Company ${i + 1} note`} className={`${inputClass} sm:flex-[2]`} value={p.note} onChange={e => patchProspect(p.key, { note: e.target.value })} onKeyDown={stopEnter} placeholder="Note (e.g. under construction)" />
                                    <StatusSelect label={`Status for ${p.name}`} value={p.status} onChange={status => patchProspect(p.key, { status })} />
                                    <button type="button" onClick={() => removeProspect(p.key)} aria-label={`Remove ${p.name || 'company'}`} className="flex-shrink-0 rounded p-1.5 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500">
                                        <X size={15} aria-hidden="true" />
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>

                <FormSection title="Observations">
                    <div className="md:col-span-2">
                        <FormTextarea name="Remark" label="What you saw in the area" value={formData.Remark} onChange={handleChange} rows={4} />
                    </div>
                </FormSection>
                <FormSection title="Next Action">
                    <div className="md:col-span-2">
                        <FormTextarea name="Next Action (If Any)" label="What happens next, and by when" value={formData['Next Action (If Any)']} onChange={handleChange} rows={2} />
                    </div>
                </FormSection>
            </form>

            {isEditMode && (
                <ConfirmationModal isOpen={isDeleteConfirmOpen} onClose={() => setDeleteConfirmOpen(false)} onConfirm={handleDelete} title="Delete Site Survey" confirmText="Delete">
                    Are you sure you want to delete this survey? This action cannot be undone.
                </ConfirmationModal>
            )}
        </>
    );
};

export default SiteSurveyWindowContent;
