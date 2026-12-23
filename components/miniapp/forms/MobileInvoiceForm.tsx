'use client';

import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { Invoice, SaleOrder } from '@/types';
import { invoiceLine, invoiceStatusChoices } from '@/utils/docRules';
import { useData } from '@/contexts/MiniAppDataContext';
import { useAuth } from '@/contexts/AuthContext';
import { useToast } from '@/contexts/ToastContext';
import { createRecord, updateRecord, generateInvNo } from '@/services/api';
import { findStockShortfalls, stockShortfallMessage } from '@/services/inventoryApi';
import { formatToSheetDate, formatToInputDate, calcDueDate, dueDateForTerm } from '@/utils/time';
import { paymentTermOptions } from '@/utils/standardLists';
import {
    MobileFormHeader, MobileFormSection, MobileField,
    MobileInput, MobileTextarea, MobileSelect, MobileSearchSelect,
    MobileLineItemCard, MobileAddItemBtn, MobileTotals, MiniLineItem,
} from './MobileFormBase';
// Accent follows the active theme (and the user's accent picker) instead
// of the per-form hardcoded hex this file used to declare.
const ACCENT = 'hsl(var(--primary))';

const STATUS_OPTIONS = ['Draft', 'Processing', 'Completed', 'Cancel'];
const TAXABLE_OPTIONS = ['VAT', 'NON-VAT', 'Commercial Invoice'];
const CURRENCY_OPTIONS = ['USD', 'KHR'];

const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};


interface Props {
    onBack: () => void;
    existingInvoice: Invoice | null;
    initialData?: { action?: string; soData?: SaleOrder };
}

export default function MobileInvoiceForm({ onBack, existingInvoice, initialData }: Props) {
    const { invoices, setInvoices, companies, contacts, saleOrders, refetchModule } = useData();
    const { currentUser } = useAuth();
    const { addToast } = useToast();
    const [isSaving, setIsSaving] = useState(false);

    const [doc, setDoc] = useState<Partial<Invoice>>({});
    const [items, setItems] = useState<MiniLineItem[]>([
        { id: `i-${Date.now()}`, no: 1, itemCode: '', modelName: '', description: '', qty: 1, unitPrice: 0, amount: 0 },
    ]);

    const set = (k: string, v: any) => {
        setDoc(p => {
            const updated = { ...p, [k]: v };
            // Recalculate Due Date whenever Inv Date or Payment Term changes
            if (k === 'Inv Date' || k === 'Payment Term') {
                const invDate = k === 'Inv Date' ? v : p['Inv Date'];
                const paymentTerm = k === 'Payment Term' ? v : p['Payment Term'];
                const dueDate = k === 'Payment Term' ? dueDateForTerm(invDate, paymentTerm) : calcDueDate(invDate, paymentTerm) || null;
                if (dueDate !== null) updated['Due Date'] = dueDate;
            }
            return updated;
        });
        // When Taxable type changes, re-fetch the global next number across B2C+B2B
        if (k === 'Taxable' && !existingInvoice) {
            generateInvNo(v)
                .then(newNo => setDoc(p => ({ ...p, 'Inv No': newNo })))
                .catch(() => {/* keep current */});
        }
    };

    useEffect(() => {
        if (existingInvoice) {
            const loadedInvDate = existingInvoice['Inv Date'] ? formatToInputDate(existingInvoice['Inv Date']) : today();
            // Backfill Due Date for older/edited invoices that have a Payment
            // Term with credit days but were saved before Due Date existed.
            const loadedDueDate = existingInvoice['Due Date']
                ? formatToInputDate(existingInvoice['Due Date'])
                : calcDueDate(loadedInvDate, existingInvoice['Payment Term']);
            setDoc({
                ...existingInvoice,
                'Inv Date': loadedInvDate,
                'Due Date': loadedDueDate,
            });
            try {
                const parsed = typeof existingInvoice.ItemsJSON === 'string'
                    ? JSON.parse(existingInvoice.ItemsJSON)
                    : existingInvoice.ItemsJSON;
                if (Array.isArray(parsed) && parsed.length) setItems(parsed.map((it: any, i: number) => ({
                    id: it.id || `i-${Date.now()}-${i}`, no: it.no ?? i + 1,
                    itemCode: it.itemCode || '', modelName: it.modelName || '',
                    description: it.description || '', qty: it.qty ?? 1,
                    unitPrice: it.unitPrice ?? 0, amount: it.amount ?? 0,
                })));
            } catch { }
        } else {
            const so = initialData?.soData;
            const initialTaxable = so?.['Bill Invoice'] || 'VAT';
            const co = so ? companies?.find(c => c['Company Name'] === so['Company Name']) : null;
            const initialInvDate = today();
            const initialDueDate = calcDueDate(initialInvDate, so?.['Payment Term']);
            // Fetch next invoice number from BOTH b2c + b2b tables for a unique sequence
            generateInvNo(initialTaxable).then(nextNo => {
            setDoc(p => p['Inv No'] ? p : {
                'Inv No': nextNo,
                'Inv Date': initialInvDate,
                'Due Date': initialDueDate,
                'Status': 'Draft',
                'Currency': so?.Currency || 'USD',
                'Taxable': initialTaxable,
                'SO No': so?.['SO No'] || '',
                'Company Name': so?.['Company Name'] || '',
                'Contact Name': so?.['Contact Name'] || '',
                'Phone Number': so?.['Phone Number'] || '',
                'Email': so?.Email || '',
                'Company Address': co?.['Address (English)'] || '',
                'Tin No': co?.['Tin No'] || co?.['Patent'] || '',
                'Payment Term': so?.['Payment Term'] || '',
                'Prepared By': currentUser?.Name || '',
                'Prepared By Position': currentUser
                    ? [currentUser.Role, [currentUser['Phone 1'], currentUser['Phone 2']].filter(Boolean).join(' | '), currentUser.Email].filter(Boolean).join(' | ')
                    : '',
            });
            // load SO items
            if (so?.ItemsJSON) {
                try {
                    const parsed = typeof so.ItemsJSON === 'string' ? JSON.parse(so.ItemsJSON) : so.ItemsJSON;
                    if (Array.isArray(parsed) && parsed.length) setItems(parsed.map(invoiceLine).map((it: any, i: number) => ({
                        id: it.id || `i-${Date.now()}-${i}`, no: it.no ?? i + 1,
                        itemCode: it.itemCode || '', modelName: it.modelName || '',
                        description: it.description || '', qty: it.qty ?? 1,
                        unitPrice: it.unitPrice ?? 0, amount: it.amount ?? 0,
                    })));
                } catch { }
            }
            }).catch(() => {/* keep empty — user can type manually */});
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [existingInvoice, initialData, companies, currentUser]);

    const totals = useMemo(() => {
        const sub = items.reduce((s, i) => s + (Number(i.qty) * Number(i.unitPrice)), 0);
        const tax = doc['Taxable'] === 'VAT' ? sub * 0.1 : 0;
        return { subTotal: sub, tax, grandTotal: sub + tax };
    }, [items, doc['Taxable']]);

    const handleCompanySelect = useCallback((name: string) => {
        const co = companies?.find(c => c['Company Name'] === name);
        const ct = contacts?.find(c => c['Company Name'] === name);
        setDoc(p => {
            const paymentTerm = co?.['Payment Term'] || p['Payment Term'] || '';
            const dueDate = dueDateForTerm(p['Inv Date'], paymentTerm);
            return {
                ...p,
                'Company Name': name,
                'Contact Name': ct?.Name || p['Contact Name'] || '',
                'Phone Number': co?.['Phone Number'] || ct?.['Tel (1)'] || p['Phone Number'] || '',
                'Email': co?.Email || ct?.Email || p['Email'] || '',
                'Company Address': co?.['Address (English)'] || p['Company Address'] || '',
                'Tin No': co?.['Tin No'] || co?.['Patent'] || p['Tin No'] || '',
                'Payment Term': paymentTerm,
                ...(dueDate !== null ? { 'Due Date': dueDate } : {}),
            };
        });
    }, [companies, contacts]);

    const handleSOSelect = useCallback((soNo: string) => {
        const so = saleOrders?.find(s => s['SO No'] === soNo);
        if (!so) { set('SO No', soNo); return; }
        const co = companies?.find(c => c['Company Name'] === so['Company Name']);
        setDoc(p => {
            const paymentTerm = so['Payment Term'] || p['Payment Term'];
            const dueDate = dueDateForTerm(p['Inv Date'], paymentTerm);
            return {
                ...p,
                'SO No': soNo,
                'Company Name': so['Company Name'] || p['Company Name'],
                'Contact Name': so['Contact Name'] || p['Contact Name'],
                'Phone Number': so['Phone Number'] || p['Phone Number'],
                'Email': so.Email || p['Email'],
                'Taxable': so['Bill Invoice'] || 'NON-VAT',
                'Currency': so.Currency || 'USD',
                'Payment Term': paymentTerm,
                'Company Address': co?.['Address (English)'] || p['Company Address'],
                ...(dueDate !== null ? { 'Due Date': dueDate } : {}),
            };
        });
        try {
            const parsed = typeof so.ItemsJSON === 'string' ? JSON.parse(so.ItemsJSON) : so.ItemsJSON;
            if (Array.isArray(parsed) && parsed.length) setItems(parsed.map(invoiceLine).map((it: any, i: number) => ({
                id: it.id || `i-${Date.now()}-${i}`, no: it.no ?? i + 1,
                itemCode: it.itemCode || '', modelName: it.modelName || '',
                description: it.description || '', qty: it.qty ?? 1,
                unitPrice: it.unitPrice ?? 0, amount: it.amount ?? 0,
            })));
        } catch { }
        addToast(`Loaded from SO ${soNo}`, 'success');
    }, [saleOrders, companies, addToast]);

    const handleItemChange = (id: string, field: keyof MiniLineItem, value: any) => {
        setItems(prev => prev.map(it => {
            if (it.id !== id) return it;
            const upd = { ...it, [field]: value };
            upd.amount = (Number(upd.qty) || 0) * (Number(upd.unitPrice) || 0);
            return upd;
        }));
    };
    const addItem = () => {
        const no = items.length ? Math.max(...items.map(i => i.no)) + 1 : 1;
        setItems(p => [...p, { id: `i-${Date.now()}`, no, itemCode: '', modelName: '', description: '', qty: 1, unitPrice: 0, amount: 0 }]);
    };
    const removeItem = (id: string) => {
        if (items.length === 1) return;
        setItems(p => p.filter(i => i.id !== id).map((it, idx) => ({ ...it, no: idx + 1 })));
    };

    const handleSave = async () => {
        if (!doc['Inv No'] || !doc['Company Name']) {
            addToast('Please fill in Inv No. and Company Name', 'error');
            return;
        }
        // An invoice may only be issued against stock (PO converted to inventory). Draft/Cancel
        // saves and edits of an already-issued invoice are not an issue.
        const targetStatus = String(doc['Status'] || 'Draft');
        const isDeposit = (Number(doc['Deposit']) || 0) > 0.005; // deposit / lead-time orders are exempt
        const isIssuing = targetStatus !== 'Draft' && targetStatus !== 'Cancel' && !isDeposit
            && (!existingInvoice || existingInvoice['Status'] === 'Draft');
        if (isIssuing) {
            let shortfalls: Awaited<ReturnType<typeof findStockShortfalls>>;
            try { shortfalls = await findStockShortfalls(items); }
            catch (e: any) {
                addToast(`${e?.message || 'Could not verify stock'}. The invoice was NOT issued; try again.`, 'error');
                return;
            }
            if (shortfalls.length > 0) {
                addToast(stockShortfallMessage(shortfalls), 'error');
                return;
            }
        }
        setIsSaving(true);
        try {
            const payload = {
                ...doc,
                'Inv Date': doc['Inv Date'] ? formatToSheetDate(doc['Inv Date']) : null,
                'Due Date': doc['Due Date'] ? formatToSheetDate(doc['Due Date']) : null,
                'Amount': totals.grandTotal,
                'ItemsJSON': items,
                'Created By': doc['Created By'] || currentUser?.Name || '',
            };
            if (existingInvoice) {
                await updateRecord('Invoices', existingInvoice['Inv No'], payload);
                setInvoices(cur => cur ? cur.map(i => i['Inv No'] === doc['Inv No'] ? payload as Invoice : i) : [payload as Invoice]);
            } else {
                await createRecord('Invoices', payload);
                setInvoices(cur => cur ? [payload as Invoice, ...cur] : [payload as Invoice]);
            }
            refetchModule('Invoices');
            addToast(`Invoice ${doc['Inv No']} saved!`, 'success');
            onBack();
        } catch (err: any) {
            addToast(err.message || 'Failed to save', 'error');
        } finally {
            setIsSaving(false);
        }
    };

    const companyOptions = useMemo(() =>
        companies ? [...new Set(companies.map(c => c['Company Name']).filter(Boolean))].sort() as string[] : [],
        [companies]
    );
    const soOptions = useMemo(() =>
        saleOrders ? saleOrders.map(s => s['SO No']).filter(Boolean).sort().reverse() : [],
        [saleOrders]
    );
    const currSym = doc['Currency'] === 'KHR' ? '៛' : '$';

    return (
        <div className="flex flex-col h-full overflow-hidden" style={{ background: 'hsl(var(--background))' }}>
            <MobileFormHeader
                title={existingInvoice ? `Edit ${doc['Inv No'] || ''}` : 'New Invoice'}
                subtitle={doc['Company Name'] || 'No company selected'}
                onBack={onBack}
                unsaved={[doc, items]}
                onSave={handleSave}
                isSaving={isSaving}
            />

            <div className="flex-1 overflow-y-auto py-4 space-y-5 pb-10">

                <MobileFormSection title="Invoice Info">
                    <MobileField label="Inv No." last={false}>
                        <MobileInput value={doc['Inv No']} onChange={v => set('Inv No', v)} readOnly />
                    </MobileField>
                    <MobileField label="Invoice Date" last={false}>
                        <MobileInput type="date" value={doc['Inv Date']} onChange={v => set('Inv Date', v)} />
                    </MobileField>
                    <MobileField label="Due Date" last={false}>
                        <MobileInput type="date" value={doc['Due Date']} onChange={v => set('Due Date', v)} />
                    </MobileField>
                    <MobileField label="Status" last={false}>
                        <MobileSelect value={doc['Status']} onChange={v => set('Status', v)} options={invoiceStatusChoices(existingInvoice?.['Status'], STATUS_OPTIONS)} placeholder="Status" />
                    </MobileField>
                    <MobileField label="Tax Type" last={false}>
                        <MobileSelect value={doc['Taxable']} onChange={v => set('Taxable', v)} options={TAXABLE_OPTIONS} placeholder="VAT" />
                    </MobileField>
                    <MobileField label="Currency" last={false}>
                        <MobileSelect value={doc['Currency']} onChange={v => set('Currency', v)} options={CURRENCY_OPTIONS} placeholder="USD" />
                    </MobileField>
                    <MobileField label="SO Reference" last={false}>
                        <MobileSearchSelect
                            value={doc['SO No'] || ''}
                            onChange={handleSOSelect}
                            options={soOptions}
                            placeholder="Link to sale order..."
                        />
                    </MobileField>
                    <MobileField label="Payment Term" last={true}>
                        <MobileSelect value={doc['Payment Term']} onChange={v => set('Payment Term', v)} options={paymentTermOptions(doc['Payment Term'])} placeholder="Choose a term" />
                    </MobileField>
                </MobileFormSection>

                <MobileFormSection title="Customer">
                    <MobileField label="Company" last={false}>
                        <MobileSearchSelect
                            value={doc['Company Name'] || ''}
                            onChange={handleCompanySelect}
                            options={companyOptions}
                            placeholder="Select company..."
                        />
                    </MobileField>
                    <MobileField label="Contact" last={false}>
                        <MobileInput value={doc['Contact Name']} onChange={v => set('Contact Name', v)} placeholder="Contact name" />
                    </MobileField>
                    <MobileField label="Phone" last={false}>
                        <MobileInput value={doc['Phone Number']} onChange={v => set('Phone Number', v)} placeholder="Phone" />
                    </MobileField>
                    <MobileField label="Email" last={false}>
                        <MobileInput type="email" value={doc['Email']} onChange={v => set('Email', v)} placeholder="Email" />
                    </MobileField>
                    <MobileField label="TIN No." last={false}>
                        <MobileInput value={doc['Tin No']} onChange={v => set('Tin No', v)} placeholder="Tax ID" />
                    </MobileField>
                    <MobileField label="Address" last={true}>
                        <MobileTextarea value={doc['Company Address']} onChange={v => set('Company Address', v)} rows={2} />
                    </MobileField>
                </MobileFormSection>

                <div>
                    <p className="text-[10px] font-bold uppercase tracking-widest px-4 mb-2"
                        style={{ color: 'hsl(var(--muted-foreground) / 0.5)' }}>Line Items</p>
                    <div className="px-3">
                        {items.map(it => (
                            <MobileLineItemCard
                                key={it.id} item={it}
                                onChange={handleItemChange} onRemove={removeItem} currency={currSym}
                            />
                        ))}
                        <MobileAddItemBtn onAdd={addItem} />
                    </div>
                </div>

                <MobileTotals subTotal={totals.subTotal} tax={totals.tax} grandTotal={totals.grandTotal} currency={currSym} />

                <MobileFormSection title="Preparation">
                    <MobileField label="Prepared By" last={false}>
                        <MobileInput value={doc['Prepared By']} onChange={v => set('Prepared By', v)} />
                    </MobileField>
                    <MobileField label="Position" last={false}>
                        <MobileInput value={doc['Prepared By Position']} onChange={v => set('Prepared By Position', v)} />
                    </MobileField>
                    <MobileField label="Approved By" last={false}>
                        <MobileInput value={doc['Approved By']} onChange={v => set('Approved By', v)} />
                    </MobileField>
                    <MobileField label="App. Position" last={true}>
                        <MobileInput value={doc['Approved By Position']} onChange={v => set('Approved By Position', v)} />
                    </MobileField>
                </MobileFormSection>

                <MobileFormSection title="Additional">
                    <MobileField label="Deposit" last={false}>
                        <div className="flex items-center gap-2">
                            <div className="flex-1"><MobileInput type="number" value={doc['Deposit']} onChange={v => set('Deposit', v)} placeholder="0.00" /></div>
                            <button
                                type="button"
                                onClick={() => set('Deposit', Number((totals.subTotal * 0.2).toFixed(2)))}
                                className="text-[11px] font-bold uppercase tracking-wide px-2 py-1 rounded-md flex-shrink-0"
                                style={{ color: ACCENT, border: `1px solid ${`color-mix(in srgb, ${ACCENT} 33%, transparent)`}` }}
                            >
                                20%
                            </button>
                        </div>
                    </MobileField>
                    <MobileField label="Remark" last={true}>
                        <MobileTextarea value={doc['Remark']} onChange={v => set('Remark', v)} rows={3} />
                    </MobileField>
                </MobileFormSection>
            </div>
        </div>
    );
}
