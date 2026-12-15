'use client';


import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Invoice, SaleOrder, ServiceTicket } from "../../../../types";
import { useData } from "../../../../contexts/DataContext";
import { useB2B } from "../../../../contexts/B2BContext";
import { useAuth } from "../../../../contexts/AuthContext";
import { createRecord, updateRecord, uploadFile, generateInvNo, generateServiceInvNo, peekInvNo, peekServiceInvNo, releaseInvNoIfUnused } from "../../../../services/api";
import { reconcileIssuedInvoiceEdit, reserveInvoiceSerials } from "../../../../services/reconcileInvoiceEdit";
import { usePeriodLock } from "../../../../hooks/usePeriodLock";
import { isServiceInvoice, SERVICE_REMARK_PREFIX, SERVICE_REMARK_PLAIN } from "../../../../utils/serviceInvoice";
import { autoPostInvoiceJournal, autoPostDepositReceiptJournal, normalizeBrand } from "../../../../services/accountingApi";
import { checkInventoryTaxMatch, findStockShortfalls, stockShortfallMessage, taxTypeOrFilter, wantTaxTypeFor } from "../../../../services/inventoryApi";
import { supabase } from "../../../../lib/supabase";
import { createDepositReceipt } from "../../../../services/depositReceipt";
import { formatToSheetDate, formatToInputDate, calcDueDate, dueDateForTerm } from "../../../../utils/time";
import { friendlyDbError, hasLineItemContent } from "../../../../utils/formatters";
import PrintableInvoice from "../../../pdf/PrintableInvoice";
import SuccessModal from "../../../modals/SuccessModal";
import Spinner from "../../../common/Spinner";
import DocumentEditorContainer from "../../../layout/DocumentEditorContainer";
import { FileText, Download, PanelRight } from 'lucide-react';
import { generatePDF } from "../../../../lib/pdfClient";
import { useColumnWidths } from "@/hooks/useColumnWidths";
import { ColumnWidthPopover } from "../ColumnWidthPopover";
import { readFormDraft, useFormDraft } from "../../../../hooks/useFormDraft";
import { useToast } from "../../../../contexts/ToastContext";

interface InvoiceCreatorProps {
    onBack: () => void;
    existingInvoice: Invoice | null;
    initialData?: {
        action: string;
        soData?: SaleOrder;
        duplicateOf?: Invoice;
        ticketData?: ServiceTicket;
    };
}

import { LineItem, BuildComponent } from "./types";
import { InvoicePreview } from "./InvoicePreview";
import { InvoiceForm } from "./InvoiceForm";
import { carryTaxType } from "../../../../lib/docTaxType";
import { findSerialProblem, parseSerials, type SerialLine } from '@/utils/serials';



const getTodayDateString = () => {
    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

const STATUS_OPTIONS: Invoice['Status'][] = ['Draft', 'Processing', 'Completed', 'Cancel'];
const TAXABLE_OPTIONS = ['VAT', 'NON-VAT', 'Commercial Invoice'];
const CURRENCY_OPTIONS: ('USD' | 'KHR')[] = ['USD', 'KHR'];

const getCurrencySymbol = (currency?: 'USD' | 'KHR'): string => {
    switch (currency) {
        case 'USD': return '$';
        case 'KHR': return '៛';
        default: return '$';
    }
};

const InvoiceCreator: React.FC<InvoiceCreatorProps> = ({ onBack, existingInvoice, initialData }) => {
    const { isB2B } = useB2B();
    const { invoices, setInvoices, companies, contacts, saleOrders, pricelist, serviceTickets, fetchModule, refetchModule, setSerialNumbers } = useData();
    const { currentUser } = useAuth();
    const { addToast } = useToast();

    const [isSubmitting, setIsSubmitting] = useState(false);
    const { lockError } = usePeriodLock();
    const [successInfo, setSuccessInfo] = useState<{ invNo: string } | null>(null);
    const [isUploading, setIsUploading] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);

    const draftKey = existingInvoice ? `inv-edit-${existingInvoice['Inv No']}` : 'inv-new';
    const draft = useRef(readFormDraft<{ invoice: Partial<Invoice & { [key: string]: any }>; items: LineItem[] }>(draftKey)).current;
    const hasDraft = useRef(!!draft);
    const submitted = useRef(false);
    const [hasDraftState, setHasDraftState] = useState(!!draft);
    const { save: saveDraft, clear: clearDraft } = useFormDraft(draftKey);
    const autoSavedFromSORef = useRef(false);
    // Persistent (non-toast) banner for when the SO→Invoice auto-save doesn't
    // complete — e.g. the stock-shortfall confirm() below gets cancelled/missed.
    // A toast alone was easy to miss right as the window opens; this stays
    // visible until the invoice is actually saved.
    const [autoSaveIncomplete, setAutoSaveIncomplete] = useState<string | null>(null);

    const [items, setItems] = useState<LineItem[]>(() => draft?.items ?? [{ id: `item-${Date.now()}`, no: 1, itemCode: '', modelName: '', description: '', qty: 1, unitPrice: 0, amount: 0 }]);

    const [invoice, setInvoice] = useState<Partial<Invoice & { [key: string]: any }>>(() => draft?.invoice ?? {});

    const [showFormPanel, setShowFormPanel] = useState(true);
    const [signaturePadding, setSignaturePadding] = useState(0);
    const [labelPadding, setLabelPadding] = useState(200);
    const [hideKhmer, setHideKhmer] = useState(false);
    const [hideSerials, setHideSerials] = useState(false);
    const [colWidths, setColWidths, resetColWidths] = useColumnWidths('invoice');

    // Service invoices are a separate document series (SI numbers, own PDF
    // title). Detected from the creation source or, when editing, the record.
    const isService = useMemo(() =>
        initialData?.action === 'service-new' ||
        !!initialData?.ticketData ||
        (initialData?.duplicateOf ? isServiceInvoice(initialData.duplicateOf) : false) ||
        (existingInvoice ? isServiceInvoice(existingInvoice) : false),
    [initialData, existingInvoice]);

    // Next invoice number — fetched async from BOTH b2c+b2b tables so the
    // sequence is globally unique regardless of which mode the user is in.
    const [nextInvNo, setNextInvNo] = useState('');
    useEffect(() => {
        if (existingInvoice) return;
        const taxable: string = initialData?.soData?.['Bill Invoice'] || initialData?.duplicateOf?.['Taxable'] || 'VAT';
        // PEEK (non-consuming): show a provisional number while editing. The real
        // number is minted at save time from the final taxable (see handleSave),
        // so opening the form / toggling VAT never burns a number or creates gaps.
        const gen = isService ? peekServiceInvNo() : peekInvNo(taxable);
        gen.then(setNextInvNo).catch(() => {
            // Fallback: derive from current-mode cache if the DB query fails
            const year = new Date().getFullYear().toString();
            let prefix = `INV${year}-`;
            if (isService) prefix = `SI${year}-`;
            else if (taxable === 'VAT') prefix = `TI${year}-`;
            else if (taxable === 'Commercial Invoice') prefix = `YC${year}-`;
            const filtered = (invoices || []).filter(i => (i as any)['Inv No']?.startsWith(prefix));
            const max = filtered.reduce((m, i) => {
                const n = parseInt((i as any)['Inv No'].slice(prefix.length), 10);
                return isNaN(n) ? m : Math.max(m, n);
            }, 1);
            setNextInvNo(`${prefix}${String(max + 1).padStart(5, '0')}`);
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [existingInvoice, initialData, isService]);

    useEffect(() => {
        if (hasDraft.current) return;
        if (existingInvoice) {
            const loadedInvDate = existingInvoice['Inv Date'] ? formatToInputDate(existingInvoice['Inv Date']) : getTodayDateString();
            // Backfill Due Date for older/edited invoices that have a Payment
            // Term with credit days but were saved before Due Date existed.
            const loadedDueDate = existingInvoice['Due Date']
                ? formatToInputDate(existingInvoice['Due Date'])
                : calcDueDate(loadedInvDate, existingInvoice['Payment Term']);
            setInvoice({
                ...existingInvoice,
                'Inv Date': loadedInvDate,
                'Due Date': loadedDueDate,
            });

            let fetchedItems = [];
            if (typeof existingInvoice.ItemsJSON === 'string') {
                try { fetchedItems = JSON.parse(existingInvoice.ItemsJSON); } catch { }
            } else {
                fetchedItems = existingInvoice.ItemsJSON || [];
            }
            if (fetchedItems.length > 0) setItems(fetchedItems);
        } else if (initialData?.soData) {
            const so = initialData.soData;
            const company = companies?.find(c => c['Company Name'] === so['Company Name']);
            const invDate = getTodayDateString();
            const dueDate = calcDueDate(invDate, so['Payment Term']);

            setInvoice({
                'Inv No': nextInvNo,
                'Inv Date': invDate,
                'SO No': so['SO No'],
                'Company Name': so['Company Name'],
                'Contact Name': so['Contact Name'],
                'Phone Number': so['Phone Number'],
                'Email': so.Email,
                'Amount': so['Total Amount'],
                'Taxable': so['Bill Invoice'] || 'NON-VAT',
                'Status': 'Processing',
                'Currency': so.Currency || 'USD',
                'Payment Term': so['Payment Term'],
                'Due Date': dueDate,
                'Company Address': company?.['Address (English)'] || '',
                'Tin No': company?.['Tin No'] || company?.['Patent'] || '',
            });

            let soItems = [];
            if (typeof so.ItemsJSON === 'string') {
                try { soItems = JSON.parse(so.ItemsJSON); } catch { }
            } else {
                soItems = so.ItemsJSON || [];
            }
            if (soItems.length > 0) {
                setItems(soItems.map((item: any) => ({
                    ...item,
                    id: item.id || `item-${Math.random()}`
                })));
            }
        } else if (initialData?.duplicateOf) {
            const src = initialData.duplicateOf;
            const invDate = getTodayDateString();
            const dueDate = calcDueDate(invDate, src['Payment Term']);

            const {
                'Inv No': _srcInvNo,
                'Created By': _srcCreatedBy,
                'Attachment': _srcAttachment,
                'created_at': _srcCreatedAt,
                'updated_at': _srcUpdatedAt,
                ...rest
            } = src;

            setInvoice({
                ...rest,
                'Inv No': nextInvNo,
                'Inv Date': invDate,
                'Due Date': dueDate,
                'Status': 'Draft',
            });

            let srcItems = [];
            if (typeof src.ItemsJSON === 'string') {
                try { srcItems = JSON.parse(src.ItemsJSON); } catch { }
            } else {
                srcItems = src.ItemsJSON || [];
            }
            if (srcItems.length > 0) {
                setItems(srcItems.map((item: any) => ({
                    ...item,
                    id: `item-${Math.random()}`
                })));
            }
        } else if (initialData?.ticketData) {
            const ticket = initialData.ticketData;
            const company = companies?.find(c => c['Company Name'] === ticket.company_name);
            const invDate = getTodayDateString();

            setInvoice({
                'Inv No': nextInvNo,
                'Inv Date': invDate,
                'Due Date': invDate,
                'Company Name': ticket.company_name,
                'Company Name (Khmer)': company?.['Company Name (Khmer)'] || '',
                'Company Address': company?.['Address (English)'] || '',
                'Tin No': company?.['Tin No'] || company?.['Patent'] || '',
                'Contact Name': ticket.contact_name,
                'Phone Number': ticket.contact_phone,
                'Amount': ticket.repair_cost || 0,
                'Taxable': 'NON-VAT',
                'Status': 'Processing',
                'Currency': ticket.currency || 'USD',
                'Remark': `Service Ticket: ${ticket.ticket_no}`,
            });

            const serviceDesc = [
                ticket.ticket_type,
                ticket.serial_number ? `S/N: ${ticket.serial_number}` : '',
            ].filter(Boolean).join(' — ');
            const modelLabel = [ticket.brand, ticket.model_name].filter(Boolean).join(' ') || 'Service';

            setItems([{
                id: `item-${Date.now()}`,
                no: 1,
                itemCode: ticket.ticket_no,
                modelName: modelLabel,
                description: serviceDesc,
                qty: 1,
                unitPrice: ticket.repair_cost || 0,
                amount: ticket.repair_cost || 0,
            }]);
        } else if (initialData?.action === 'service-new') {
            setInvoice(prev => {
                if (Object.keys(prev).length > 0 && prev['Inv No']) return prev;
                return {
                    'Inv No': nextInvNo,
                    'Inv Date': getTodayDateString(),
                    'Status': 'Processing',
                    'Currency': 'USD',
                    'Taxable': 'NON-VAT',
                    'Remark': 'Service Invoice',
                };
            });
        } else {
            setInvoice(prev => {
                if (Object.keys(prev).length > 0 && prev['Inv No']) return prev;
                return {
                    'Inv No': nextInvNo,
                    'Inv Date': getTodayDateString(),
                    'Status': 'Draft',
                    'Currency': 'USD',
                    'Taxable': 'VAT',
                };
            });
        }
    }, [existingInvoice, initialData, nextInvNo]);

    // Server-owned flags (`finalized_from_deposit`, `deposit_finalized_by`) are set by
    // the finalize / void flows and are never edited in this form. Always overlay them
    // from the persisted record — even when a local draft is restored (which otherwise
    // short-circuits the load effect above). A stale draft saved before the invoice was
    // finalized would otherwise hide the flag and render the deposit footer instead of
    // the deposit-deducted (final) footer. Idempotent: returns prev when unchanged.
    useEffect(() => {
        if (!existingInvoice) return;
        const flag = (existingInvoice as any)['finalized_from_deposit'] ?? null;
        const conv = (existingInvoice as any)['deposit_finalized_by'] ?? null;
        setInvoice(prev => (
            (prev as any)['finalized_from_deposit'] === flag && (prev as any)['deposit_finalized_by'] === conv
                ? prev
                : { ...prev, finalized_from_deposit: flag, deposit_finalized_by: conv }
        ));
    }, [existingInvoice]);

    // Backfill the customer VAT TIN from the company when the invoice has none —
    // e.g. the company's TIN was added AFTER this invoice was first created, so the
    // snapshot on the invoice is empty and the TIN row is hidden on the PDF. Only
    // fills a blank; never overwrites a TIN already on the invoice.
    useEffect(() => {
        if (invoice['Taxable'] !== 'VAT') return; // VAT TIN only applies to VAT invoices
        if (invoice['Tin No']) return;
        const companyName = invoice['Company Name'];
        if (!companyName) return;
        const co = companies?.find(c => c['Company Name'] === companyName);
        const coTin = co?.['Tin No'] || co?.['Patent'];
        if (coTin) setInvoice(prev => (prev['Tin No'] ? prev : { ...prev, 'Tin No': coTin }));
    }, [companies, invoice['Company Name'], invoice['Tin No'], invoice['Taxable']]);

    useEffect(() => {
        if (!invoice['Inv No']) return;
        if (submitted.current) return;
        saveDraft({ invoice, items });
        setHasDraftState(true);
    }, [invoice, items, saveDraft]);

    const totals = useMemo(() => {
        const subTotal = items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
        const isTaxable = invoice.Taxable === 'VAT';
        const tax = isTaxable ? subTotal * 0.1 : 0;
        const grandTotal = subTotal + tax;
        return { subTotal, tax, grandTotal };
    }, [items, invoice.Taxable]);

    const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
        const { name, value } = e.target;
        setInvoice(prev => {
            const updated = { ...prev, [name]: value };
            // Recalculate Due Date whenever Inv Date or Payment Term changes
            if (name === 'Inv Date' || name === 'Payment Term') {
                const invDate = name === 'Inv Date' ? value : prev['Inv Date'];
                const paymentTerm = name === 'Payment Term' ? value : prev['Payment Term'];
                const dueDate = name === 'Payment Term' ? dueDateForTerm(invDate, paymentTerm) : calcDueDate(invDate, paymentTerm) || null;
                if (dueDate !== null) updated['Due Date'] = dueDate;
            }
            return updated;
        });
        // When Taxable type changes on a new invoice, refresh the PROVISIONAL
        // number so the displayed prefix (TI / INV / CI) tracks the choice.
        // Non-consuming peek — the real number is minted at save. Service
        // invoices keep their SI number — the series doesn't depend on tax type.
        if (name === 'Taxable' && !existingInvoice && !isService) {
            peekInvNo(value)
                .then(newNo => setInvoice(prev => ({ ...prev, 'Inv No': newNo })))
                .catch(() => {/* keep current number if query fails */});
        }
    };

    const handleCompanySelect = (companyName: string) => {
        const company = companies?.find(c => c['Company Name'] === companyName);
        const contact = contacts?.find(c => c['Company Name'] === companyName);

        if (company) {
            setInvoice(prev => {
                const paymentTerm = company['Payment Term'] || prev['Payment Term'];
                const invDate = prev['Inv Date'];
                const dueDate = dueDateForTerm(invDate, paymentTerm);
                return {
                    ...prev,
                    'Company Name': companyName,
                    'Company Name (Khmer)': company['Company Name (Khmer)'] || '',
                    'Payment Term': paymentTerm,
                    'Company Address': company['Address (English)'] || '',
                    'Fax': company['Fax'] || prev['Fax'],
                    'Phone Number': company['Phone Number'] || (contact ? contact['Phone Number'] : prev['Phone Number']),
                    'Email': company['Email'] || (contact ? contact.Email : prev.Email),
                    'Contact Name': contact ? contact.Name : prev['Contact Name'],
                    'Tin No': company['Tin No'] || company['Patent'] || prev['Tin No'],
                    ...(dueDate !== null ? { 'Due Date': dueDate } : {}),
                };
            });
        } else {
            setInvoice(prev => ({ ...prev, 'Company Name': companyName }));
        }
    };

    // Service mode: load tickets for the Service Ticket reference selector.
    useEffect(() => {
        if (isService) fetchModule('Service Tickets');
    }, [isService, fetchModule]);

    // Inventory is a lazy sheet — load it so the line-item search can offer
    // in-stock items that aren't in the pricelist catalog (e.g. LAC00050).
    useEffect(() => { fetchModule('Inventory'); }, [fetchModule]);

    const serviceTicketOptions = useMemo(
        () => serviceTickets
            ? [...new Set(serviceTickets.map(t => t.ticket_no).filter(Boolean))].sort().reverse() as string[]
            : [],
        [serviceTickets]
    );

    // Ticket reference shown in the form — derived from the Remark marker.
    const serviceTicketRef = invoice['Remark']?.startsWith(SERVICE_REMARK_PREFIX)
        ? invoice['Remark'].slice(SERVICE_REMARK_PREFIX.length)
        : '';

    const handleServiceTicketSelect = (ticketNo: string) => {
        const ticket = serviceTickets?.find(t => t.ticket_no === ticketNo);
        setInvoice(prev => ({
            ...prev,
            'Remark': ticketNo ? `${SERVICE_REMARK_PREFIX}${ticketNo}` : SERVICE_REMARK_PLAIN,
            ...(ticket ? {
                'Company Name': prev['Company Name'] || ticket.company_name,
                'Contact Name': prev['Contact Name'] || ticket.contact_name,
                'Phone Number': prev['Phone Number'] || ticket.contact_phone,
            } : {}),
        }));
    };

    const handleSOSelect = (soNo: string) => {
        const so = saleOrders?.find(s => s['SO No'] === soNo);
        if (so) {
            setInvoice(prev => {
                const paymentTerm = so['Payment Term'] || prev['Payment Term'];
                const dueDate = dueDateForTerm(prev['Inv Date'], paymentTerm);
                return {
                    ...prev,
                    'SO No': soNo,
                    'Company Name': so['Company Name'] || prev['Company Name'],
                    'Contact Name': so['Contact Name'] || prev['Contact Name'],
                    'Phone Number': so['Phone Number'] || prev['Phone Number'],
                    'Email': so.Email || prev.Email,
                    'Taxable': so['Bill Invoice'] || 'NON-VAT',
                    'Currency': so.Currency || prev.Currency,
                    'Payment Term': paymentTerm,
                    'Company Address': companies?.find(c => c['Company Name'] === so['Company Name'])?.['Address (English)'] || prev['Company Address'],
                    ...(dueDate !== null ? { 'Due Date': dueDate } : {}),
                };
            });

            let soItems = [];
            if (typeof so.ItemsJSON === 'string') {
                try { soItems = JSON.parse(so.ItemsJSON); } catch { }
            } else {
                soItems = so.ItemsJSON || [];
            }
            if (soItems.length > 0) {
                setItems(soItems.map((item: any) => ({
                    ...item,
                    id: item.id || `item-${Math.random()}`
                })));
            }
            // Attaching an SO copies its VAT/Non-VAT type into Taxable, so refresh
            // the provisional number's prefix to match (this is what was missing
            // when a Non-VAT SO produced a "TI" invoice number). Non-consuming;
            // the authoritative number is minted at save from the final taxable.
            if (!existingInvoice && !isService) {
                peekInvNo(so['Bill Invoice'] || 'NON-VAT')
                    .then(newNo => setInvoice(prev => ({ ...prev, 'Inv No': newNo })))
                    .catch(() => {/* keep current provisional number */});
            }
            addToast(`Loaded information from SO ${soNo}`, 'success');
        } else {
            setInvoice(prev => ({ ...prev, 'SO No': soNo }));
        }
    };

    const handlePricelistItemSelect = (item: LineItem, p: any) => {
        // p is the combobox's normalized pick { Code, Model, Description, Brand,
        // unitPrice }; fall back to raw pricelist column names for safety. The
        // pricelist's real price column is 'End User Price' (NOT the old
        // 'Selling Price (Include VAT)', which never existed → Unit Price 0).
        const unit = Number(p.unitPrice ?? p['End User Price'] ?? p['Selling Price (Include VAT)'] ?? 0) || 0;
        setItems(prev => prev.map(i => i.id === item.id ? {
            ...i,
            itemCode: p.Code || p['Code'] || p['Item Code'] || '',
            modelName: p.Model || p.model || '',
            description: p.Description || p['Description'] || p.Specification || '',
            unitPrice: unit,
            amount: unit * (Number(i.qty) || 0),
            brand: p.Brand || p.brand || '',
        } : i));
    };

    const renumberItems = (list: LineItem[]): LineItem[] => {
        let num = 0;
        return list.map(item => {
            if (item.isPromotion) return { ...item, no: 0 };
            num++;
            return { ...item, no: num };
        });
    };

    const handleItemChange = (id: string, field: keyof Omit<LineItem, 'id' | 'amount' | 'no'>, value: string | number) => {
        setItems(prev => prev.map(item => {
            if (item.id === id) {
                const newItem = { ...item, [field]: value };
                if (!newItem.isPromotion) {
                    newItem.amount = (Number(newItem.qty) || 0) * (Number(newItem.unitPrice) || 0);
                }
                return newItem;
            }
            return item;
        }));
    };

    const handlePromoAmountChange = (id: string, value: string) => {
        const abs = Math.abs(parseFloat(value) || 0);
        setItems(prev => prev.map(item => item.id === id ? { ...item, amount: -abs } : item));
    };

    const addItem = () => {
        setItems(prev => renumberItems([...prev, { id: `item-${Date.now()}`, no: 0, itemCode: '', modelName: '', description: '', qty: 1, unitPrice: 0, amount: 0 }]));
    };

    const removeItem = (id: string) => {
        if (items.length === 1) return;
        setItems(prev => renumberItems(prev.filter(item => item.id !== id)));
    };

    const addPromoRow = () => {
        setItems(prev => [...prev, { id: `promo-${Date.now()}`, no: 0, itemCode: '', modelName: '', description: '', qty: 0, unitPrice: 0, amount: 0, isPromotion: true }]);
    };

    const addPCBuildRow = () => {
        setItems(prev => renumberItems([...prev, {
            id: `item-${Date.now()}`, no: 0, itemCode: '', modelName: '', description: '',
            qty: 1, unitPrice: 0, amount: 0, isPCBuild: true, buildComponents: [],
        }]));
    };

    // Each component now prints as its own row (itemCode, qty, warranty,
    // serial) on the Invoice/SO/DO — see PrintableInvoice/PrintableSaleOrder/
    // PrintableDO and their matching lib/pdf/build*.ts builders. The
    // description field is no longer auto-generated from components; it's a
    // free, optional note the rep can type (or leave blank).
    const handleBuildComponentsChange = (id: string, components: BuildComponent[]) => {
        setItems(prev => prev.map(item => item.id === id ? { ...item, buildComponents: components } : item));
    };

    const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        setIsUploading(true);
        try {
            const { url } = await uploadFile(file);
            setInvoice(prev => ({ ...prev, Attachment: url }));
            addToast('File uploaded successfully', 'success');
        } catch (err: any) {
            addToast(`Upload failed: ${err.message}`, 'error');
        } finally {
            setIsUploading(false);
        }
    };

    // Returns true once the invoice is actually persisted, false on any abort/
    // failure — so a caller (the SO auto-save effect) can tell a silent-looking
    // return apart from a real save, instead of just firing-and-forgetting.
    const handleSave = async (): Promise<boolean> => {
        if (!invoice['Inv No'] || !invoice['Company Name']) {
            addToast('Please fill in Invoice No. and Company Name', 'error');
            return false;
        }

        const emptyBuild = items.find(i => i.isPCBuild && (!i.buildComponents || i.buildComponents.length === 0));
        if (emptyBuild) {
            addToast(`PC Build line "${emptyBuild.modelName || 'Untitled'}" has no components — add at least one part.`, 'error');
            return false;
        }

        if (!hasLineItemContent(items)) {
            addToast('Add at least one line item before saving.', 'error');
            return false;
        }

        // Serials must match quantities: every serial on a line is marked sold on save, while stock
        // is only deducted by qty — extra serials would leave units "sold" that never left stock.
        const serialProblem = findSerialProblem(items.flatMap((it): SerialLine[] => {
            if (it.isPromotion) return [];
            const name = it.modelName || it.itemCode || 'item';
            if (it.isPCBuild) {
                return (it.buildComponents || []).map(c => ({
                    label: `Line ${it.no} (PC build) – ${c.modelName || c.itemCode}`,
                    qty: c.qty,
                    serialNumber: c.serialNumber,
                }));
            }
            return [{ label: `Line ${it.no} – ${name}`, qty: it.qty, serialNumber: it.serialNumber }];
        }));
        if (serialProblem) {
            addToast(serialProblem, 'error');
            return false;
        }

        // Period lock: refuse before minting a number / posting any JE, so a locked
        // month can't be touched (the DB enforces this too — this is the clean early exit).
        const invLockMsg = lockError(invoice['Inv Date']);
        if (invLockMsg) { addToast(invLockMsg, 'error'); return false; }

        setIsSubmitting(true);

        try {
            const toNum = (v: any) => {
                if (v === '' || v === null || v === undefined) return null;
                const n = Number(v);
                return isNaN(n) ? null : n;
            };

            const addMonths = (dateStr: string, months: number): string => {
                const d = new Date(dateStr + 'T00:00:00');
                d.setMonth(d.getMonth() + months);
                return d.toISOString().slice(0, 10);
            };

            const payload = {
                ...invoice,
                'SO No': invoice['SO No'] || null,
                'Inv Date': invoice['Inv Date'] ? formatToSheetDate(invoice['Inv Date']) : null,
                'Due Date': invoice['Due Date'] ? formatToSheetDate(invoice['Due Date']) : null,
                'Amount': totals.grandTotal,
                'Deposit': toNum(invoice['Deposit']),
                'Exchange Rate': toNum(invoice['Exchange Rate']),
                'ItemsJSON': items,
                'Created By': invoice['Created By'] || currentUser?.Name || '',
                // `Taxable` is the source of truth. b2b_invoices."Tax Type" defaults to
                // 'VAT' in the DB, so leaving it unset tagged every NON-VAT B2B invoice (and
                // the receipts/DOs copied from it) as VAT.
                'Tax Type': carryTaxType(invoice['Taxable']), // Commercial keeps its own tag
            };

            // Guarantee a Due Date so a credit-term sale never shows instantly
            // overdue when the term wasn't carried onto the invoice (e.g. via SO
            // conversion). Falls back to the selected company's Payment Term.
            if (!payload['Due Date']) {
                const hasTerm = !!(payload['Payment Term'] && String(payload['Payment Term']).trim());
                const coTerm = companies?.find(c => c['Company Name'] === payload['Company Name'])?.['Payment Term'] || '';
                const term = hasTerm ? payload['Payment Term'] : coTerm;
                if (!hasTerm && term) payload['Payment Term'] = term;
                const due = calcDueDate(invoice['Inv Date'], term);
                if (due) payload['Due Date'] = formatToSheetDate(due);
            }

            // ── When Invoice is issued (Draft → non-Draft): deduct inventory qty ──
            // Mirrors the deduction in DeliveryOrderCreator (DO Status === 'Delivered'),
            // but keyed off the Invoice's Draft → issued transition since not every
            // sale gets a Delivery Order. Only fires once, on the transition, so
            // re-saving an already-issued invoice doesn't deduct twice.
            const wasDraft = !existingInvoice || existingInvoice['Status'] === 'Draft';
            const isNowIssued = invoice['Status'] !== 'Draft';
            let deductedInventory = false;
            let syncedSerials = false;

            // Sum cashback/promo deductions (negative amounts) for 14400 DR line

            // Sum cashback/promo deductions (negative amounts) for 14400 DR line
            const cashbackTotal = items
                .filter(item => item.isPromotion)
                .reduce((sum, item) => sum + (Number(item.amount) || 0), 0);

            // Stock guard (HARD RULE, all roles): an invoice may only be issued against stock.
            // Issuing recognises the sale (revenue + COGS) and deducts inventory, so every stocked
            // line must already be in inventory, i.e. its purchase order converted to stock.
            // INV2026-00045 was issued with no PO/stock behind it (the old confirm could be clicked
            // through) and posted with no COGS. No override: enter the PO first, or keep it Draft.
            // The one exception is a deposit invoice (see below).
            // Cancelling a Draft is not an issue, so it is exempt; so are service invoices (no stock).
            if (wasDraft && isNowIssued && invoice['Status'] !== 'Cancel' && !isService) {
                // VAT integrity: a VAT invoice may only draw VAT-purchased stock (and a
                // non-VAT invoice only non-VAT). Block BEFORE minting a number/deducting.
                const taxBlock = await checkInventoryTaxMatch(items, invoice['Taxable'] === 'Commercial Invoice' ? 'ANY' : invoice['Taxable'] === 'VAT');
                if (taxBlock) { addToast(taxBlock, 'error'); setIsSubmitting(false); return false; }

                let shortfalls: Awaited<ReturnType<typeof findStockShortfalls>>;
                try { shortfalls = await findStockShortfalls(items); }
                catch (e: any) {
                    // Fail closed AND loud: if stock can't be verified, nothing is issued.
                    addToast(`${e?.message || 'Could not verify stock'}. The invoice was NOT issued; try again.`, 'error');
                    setIsSubmitting(false);
                    return false;
                }
                if (shortfalls.length > 0) {
                    // Exception: a DEPOSIT invoice (Deposit > 0) may be issued before the stock
                    // arrives (supplier lead-time orders). It still asks for a deliberate confirm;
                    // the final invoice, issued once the goods land, is hard-blocked again.
                    if (toNum(invoice['Deposit']) > 0.005) {
                        const list = shortfalls.map(s => `  • ${s.label} — need ${s.requested}, ${s.available} in stock`).join('\n');
                        const ok = window.confirm(
                            `Deposit invoice: the stock is not in inventory yet:\n\n${list}\n\n` +
                            `This is allowed for a deposit / lead-time order. Issue the deposit invoice?`
                        );
                        if (!ok) { setIsSubmitting(false); return false; }
                    } else {
                        addToast(stockShortfallMessage(shortfalls), 'error');
                        setIsSubmitting(false);
                        return false;
                    }
                }
            }

            // Mint the AUTHORITATIVE invoice number now, from the FINAL taxable
            // type. The number shown while editing was a non-consuming peek, so
            // this is the single point a real number is consumed — guaranteeing
            // the prefix matches the invoice's actual VAT status (no more Non-VAT
            // invoices with a "TI" number) and no gaps from abandoned drafts.
            // Placed after all validation/confirms so a cancelled save burns none.
            const finalInvNo = existingInvoice
                ? (invoice['Inv No'] as string)
                : (isService ? await generateServiceInvNo() : await generateInvNo(invoice['Taxable'] || 'NON-VAT'));
            payload['Inv No'] = finalInvNo;

            if (existingInvoice) {
                await updateRecord('Invoices', existingInvoice['Inv No'], payload);
                setInvoices(current => current ? current.map(inv => inv['Inv No'] === invoice['Inv No'] ? (payload as unknown as Invoice) : inv) : [payload as unknown as Invoice]);
            } else {
                try {
                    await createRecord('Invoices', payload);
                } catch (insErr) {
                    // generateInvNo already consumed finalInvNo above; the row did
                    // NOT persist, so release the number instead of leaving a
                    // permanent gap in the invoice sequence (mint-before-persist).
                    // Best-effort — never let a release error mask the real failure.
                    await releaseInvNoIfUnused(finalInvNo).catch(() => {});
                    throw insErr;
                }
                setInvoices(current => current ? [payload as unknown as Invoice, ...current] : [payload as unknown as Invoice]);
                // Reflect the minted number in form state (success screen, PDF, title).
                setInvoice(prev => ({ ...prev, 'Inv No': finalInvNo }));
            }

            if (wasDraft && isNowIssued) {
                // For each line item, find the matching in-stock inventory lot
                // (oldest first / FIFO) and deduct its qty. Prefer an exact match
                // on inventory.code, falling back to a fuzzy model_name match for
                // legacy rows. Also sync any captured serial number(s) into the
                // serial_numbers table, linked to the matched inventory row, so
                // warranty tracking stays in sync with what's sold. Non-fatal:
                // if nothing matches / nothing to sync, skip silently.
                const brandMap = new Map((pricelist ?? []).map(p => [p['Code'], p['Brand']]));
                const warrantyStart = invoice['Inv Date'] || getTodayDateString();

                const costItems: { brand: string; qty: number; unit_price: number; cogsBrand?: string; label?: string }[] = [];
                const brandTotals: Record<string, number> = {};
                const conflictSerials: { serial: string; soNo: string }[] = [];

                // Finds the oldest matching in-stock inventory lot (code first, then
                // fuzzy model fallback) and deducts qty from it. Shared by both normal
                // line items and PC-build components — same FIFO matching either way.
                // Only draws lots of the document's tax type (or unclassified): a VAT
                // invoice can't consume non-VAT stock and vice-versa (the pre-flight
                // check above already blocked the impossible cases).
                const wantTax = wantTaxTypeFor(invoice['Taxable']);
                const deductInventoryFIFO = async (code: string | undefined, model: string | undefined, qty: number) => {
                    let invRows: any[] | null = null;
                    if (code) {
                        const { data } = await supabase
                            .from('inventory').select('id, qty, unit_price, brand, warranty_months')
                            .eq('status', 'In Stock').gt('qty', 0).eq('code', code).or(taxTypeOrFilter(wantTax))
                            .order('created_at', { ascending: true }).limit(1);
                        invRows = data;
                    }
                    if ((!invRows || invRows.length === 0) && model) {
                        const { data } = await supabase
                            .from('inventory').select('id, qty, unit_price, brand, warranty_months')
                            .eq('status', 'In Stock').gt('qty', 0).ilike('model_name', `%${model}%`).or(taxTypeOrFilter(wantTax))
                            .order('created_at', { ascending: true }).limit(1);
                        invRows = data;
                    }
                    if (!invRows || invRows.length === 0) return null;
                    const inv = invRows[0];
                    const newQty = Math.max(0, Number(inv.qty) - qty);
                    await supabase.from('inventory').update({
                        qty: newQty,
                        status: newQty <= 0 ? 'Out of Stock' : 'In Stock',
                    }).eq('id', inv.id);
                    deductedInventory = true;
                    return {
                        id: inv.id as string,
                        brand: (inv.brand?.trim() || null) as string | null,
                        unitCost: Number(inv.unit_price) || 0,
                        warrantyMonths: (inv.warranty_months ?? null) as number | null,
                    };
                };

                // Collect sold-serial writes during the item loop, then flush them in
                // ONE batched pass after the loop (see the flush block below). A
                // per-serial SELECT+UPDATE round-trip here froze the save once
                // "Select all" could add hundreds of serials at once.
                const serialOps: { sn: string; brand: string; modelName: string; description: string; inventoryId: string | null; warrantyMonths: number }[] = [];
                const syncSerial = (sn: string, opts: { brand: string; modelName: string; description: string; inventoryId: string | null; warrantyMonths: number }) => {
                    serialOps.push({ sn, ...opts });
                };

                try {
                    for (const item of items) {
                        if (item.isPromotion) continue;

                        // PC Build: revenue recognises as ONE line under the 'PC Build'
                        // brand (routes to 40900), but each component is relieved from
                        // its OWN real inventory account and keeps its own warranty —
                        // components were purchased and serialed individually via PO.
                        if (item.isPCBuild) {
                            const buildTotal = Number(item.amount) || 0;
                            if (buildTotal > 0) {
                                brandTotals['PC Build'] = (brandTotals['PC Build'] ?? 0) + buildTotal;
                            }
                            for (const comp of item.buildComponents || []) {
                                const compQty = Number(comp.qty) || 0;
                                if (compQty <= 0) continue;
                                const code  = comp.itemCode?.trim();
                                const model = comp.modelName?.trim();

                                const matched = (code || model) ? await deductInventoryFIFO(code, model, compQty) : null;
                                const resolvedBrand = normalizeBrand((code && brandMap.get(code)) || matched?.brand || comp.brand || 'Other Accessories');
                                const unitCost = matched?.unitCost ?? 0;
                                // Any component that actually left stock is journalled, even at $0 cost.
                                if (matched) {
                                    costItems.push({ brand: resolvedBrand, qty: compQty, unit_price: unitCost, cogsBrand: 'PC Build', label: code || model || comp.modelName });
                                }

                                const serials = parseSerials(comp.serialNumber);
                                for (const sn of serials) {
                                    await syncSerial(sn, {
                                        brand: (code && brandMap.get(code)) || matched?.brand || comp.brand || '',
                                        modelName: comp.modelName || '',
                                        description: item.description || '',
                                        inventoryId: matched?.id ?? null,
                                        warrantyMonths: comp.warrantyMonths ?? 12,
                                    });
                                }
                            }
                            continue;
                        }

                        const qty = Number(item.qty) || 0;
                        if (qty <= 0) continue;
                        const code  = item.itemCode?.trim();
                        const model = item.modelName?.trim();

                        // Service lines never come from inventory — route revenue to
                        // Service Income and, if a vendor cost was entered (job was
                        // outsourced), book it as COGS against Accounts Payable
                        // instead of matching against product stock. Serial-number
                        // syncing below still runs unchanged (a repaired device may
                        // carry a serial the user wants logged against the ticket).
                        const matched = (!isService && (code || model)) ? await deductInventoryFIFO(code, model, qty) : null;

                        if (isService) {
                            brandTotals['Service'] = (brandTotals['Service'] ?? 0) + (Number(item.amount) || 0);
                            const vendorCost = Number(item.vendorCost) || 0;
                            if (vendorCost > 0) {
                                costItems.push({ brand: 'Service', qty: 1, unit_price: vendorCost, cogsBrand: 'Service' });
                            }
                        } else if (matched) {
                            // Brand resolved with inventory fallback — used for BOTH COGS and revenue
                            const resolvedBrand = normalizeBrand((code && brandMap.get(code)) || matched.brand || 'Other Accessories');
                            // Free / zero-cost stock still leaves inventory, so it is journalled too (at $0.00).
                            costItems.push({ brand: resolvedBrand, qty, unit_price: matched.unitCost, label: code || model });
                            // Accumulate revenue total under same brand as COGS
                            brandTotals[resolvedBrand] = (brandTotals[resolvedBrand] ?? 0) + (Number(item.amount) || 0);
                        } else if (code || model) {
                            // No inventory match — use pricelist brand only (no inventory fallback available)
                            const plBrand = normalizeBrand((code && brandMap.get(code)) || 'Other Accessories');
                            brandTotals[plBrand] = (brandTotals[plBrand] ?? 0) + (Number(item.amount) || 0);
                        } else {
                            // No code/model — fall through as Other Accessories revenue
                            brandTotals['Other Accessories'] = (brandTotals['Other Accessories'] ?? 0) + (Number(item.amount) || 0);
                        }

                        const serials = parseSerials(item.serialNumber);

                        for (const sn of serials) {
                            await syncSerial(sn, {
                                brand: (code && brandMap.get(code)) || matched?.brand || '',
                                modelName: item.modelName || '',
                                description: item.description || '',
                                inventoryId: matched?.id ?? null,
                                warrantyMonths: matched?.warrantyMonths ?? 12,
                            });
                        }
                    }
                    // Flush all queued serials in ONE batched pass: a single classify
                    // read, then grouped .in() writes. Preserves inventory_id linkage,
                    // the "already sold to another SO" conflict guard, and any real
                    // warranty term already recorded at PO intake.
                    if (serialOps.length > 0) {
                        const chunkSer = <X,>(a: X[], n: number): X[][] => { const o: X[][] = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
                        const soNo = invoice['SO No'] || '';
                        const opBySn = new Map(serialOps.map(o => [o.sn, o]));
                        const allSns = [...opBySn.keys()];
                        const existRows: any[] = [];
                        for (const b of chunkSer(allSns, 150)) {
                            const { data } = await supabase.from('serial_numbers')
                                .select('id, serial_number, stock_status, so_no, warranty_period_months').in('serial_number', b);
                            if (data) existRows.push(...data);
                        }
                        const exBySn = new Map(existRows.map((r: any) => [r.serial_number, r]));
                        const updGroups = new Map<string, { patch: any; ids: string[] }>();
                        const insRows: any[] = [];
                        for (const sn of allSns) {
                            const op = opBySn.get(sn)!;
                            const ex = exBySn.get(sn);
                            // Never reassign a unit already Sold to a different SO.
                            if (ex && ex.stock_status === 'Sold' && ex.so_no && ex.so_no !== soNo) {
                                conflictSerials.push({ serial: sn, soNo: ex.so_no });
                                continue;
                            }
                            if (ex) {
                                // Keep a real warranty term already on file; group identical
                                // patches so hundreds of rows collapse into a few writes.
                                const months = ex.warranty_period_months ?? op.warrantyMonths;
                                const key = `${op.brand}|${op.modelName}|${op.description}|${op.inventoryId ?? ''}|${months}`;
                                if (!updGroups.has(key)) updGroups.set(key, {
                                    patch: {
                                        brand: op.brand, model_name: op.modelName, description: op.description, inventory_id: op.inventoryId,
                                        so_no: soNo, company_name: invoice['Company Name'] || '', contact_name: invoice['Contact Name'] || '',
                                        warranty_start_date: warrantyStart, warranty_period_months: months, warranty_end_date: addMonths(warrantyStart, months),
                                        status: 'Active', stock_status: 'Sold',
                                    },
                                    ids: [],
                                });
                                updGroups.get(key)!.ids.push(ex.id);
                            } else {
                                insRows.push({
                                    serial_number: sn, brand: op.brand, model_name: op.modelName, description: op.description, inventory_id: op.inventoryId,
                                    so_no: soNo, company_name: invoice['Company Name'] || '', contact_name: invoice['Contact Name'] || '',
                                    warranty_start_date: warrantyStart, warranty_period_months: op.warrantyMonths, warranty_end_date: addMonths(warrantyStart, op.warrantyMonths),
                                    status: 'Active', stock_status: 'Sold', created_by: currentUser?.Name || '',
                                });
                            }
                        }
                        const changed: any[] = [];
                        for (const { patch, ids } of updGroups.values())
                            for (const b of chunkSer(ids, 150)) {
                                const { data } = await supabase.from('serial_numbers').update(patch).in('id', b).select();
                                if (data) changed.push(...data);
                            }
                        for (const b of chunkSer(insRows, 150)) {
                            const { data } = await supabase.from('serial_numbers').insert(b).select();
                            if (data) changed.push(...data);
                        }
                        if (changed.length > 0) {
                            syncedSerials = true;
                            setSerialNumbers(prev => {
                                const m = new Map((prev ?? []).map((s: any) => [s.id, s]));
                                for (const r of changed) m.set(r.id, r);
                                return [...m.values()];
                            });
                        }
                    }
                } catch (invErr: any) {
                    console.warn('[InvoiceCreator] inventory/serial sync failed:', invErr.message);
                }

                if (conflictSerials.length > 0) {
                    const list = conflictSerials.map(c => `${c.serial} (sold on ${c.soNo})`).join(', ');
                    addToast(`Skipped already-sold serial number(s): ${list}`, 'error');
                }

                // Auto-post deposit receipt JE first (DR Bank / CR 25000) so COA
                // 25000 holds the credit before the invoice JE applies it to AR.
                const depositAmt = toNum(invoice['Deposit']);
                // MUST be awaited: both journals take "max entry number + 1", so running
                // them at the same time hands both the same JE number and the unique
                // constraint silently drops one (INV2026-00049 lost its invoice JE this way).
                if (depositAmt > 0.005) {
                    try {
                        await autoPostDepositReceiptJournal({
                            invNo:         finalInvNo,
                            depositAmount: depositAmt,
                            entryDate:     invoice['Inv Date'] || getTodayDateString(),
                            createdBy:     currentUser?.Name || 'system',
                        });
                    } catch (err: any) {
                        console.warn('[InvoiceCreator] deposit receipt journal failed:', err);
                        addToast(`Invoice saved, but the deposit journal entry failed: ${err.message}`, 'error');
                    }
                    // The customer's receipt for that money. Posts no journal of its own.
                    try {
                        const receipt = await createDepositReceipt({
                            invoice,
                            invNo: finalInvNo as string,
                            amount: depositAmt,
                            isB2B,
                            createdBy: currentUser?.Name || 'system',
                            date: invoice['Inv Date'] || getTodayDateString(),
                        });
                        if (receipt) {
                            refetchModule('Receipts');
                            addToast(`Deposit receipt ${receipt['RV No']} created`, 'success');
                        }
                    } catch (err: any) {
                        console.warn('[InvoiceCreator] deposit receipt failed:', err);
                        addToast(`Invoice saved, but the deposit receipt failed: ${err.message}`, 'error');
                    }
                }

                // Auto-post invoice journal with COGS after inventory loop
                // (idempotent — safe for both new invoices and Draft → Issued updates)
                try {
                    await autoPostInvoiceJournal({
                        invNo:         finalInvNo,
                        entryDate:     invoice['Inv Date'] || getTodayDateString(),
                        grandTotal:    totals.grandTotal,
                        taxAmount:     totals.tax,
                        isVAT:         invoice['Taxable'] === 'VAT',
                        createdBy:     currentUser?.Name || 'system',
                        brandAmounts:  Object.entries(brandTotals).map(([brand, subtotal]) => ({ brand, subtotal })).filter(b => b.subtotal > 0.005),
                        cashbackTotal: cashbackTotal !== 0 ? cashbackTotal : undefined,
                        costItems:     costItems.length > 0 ? costItems : undefined,
                        depositAmount: depositAmt > 0.005 ? depositAmt : undefined,
                    });
                } catch (err: any) {
                    console.warn('[InvoiceCreator] auto-post journal failed:', err);
                    addToast(`Invoice saved, but its journal entry failed: ${err.message}`, 'error');
                }
            } else if (existingInvoice && isNowIssued) {
                // Editing an ALREADY-ISSUED invoice: the block above intentionally
                // skips (so the originals aren't deducted twice). Reconcile only the
                // DELTA vs the last saved items, so lines/serials/qty added or removed
                // on this edit are reflected in stock, the serial register and the GL.
                try {
                    const parseItems = (raw: any) => {
                        try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; }
                    };
                    const brandByCode = new Map<string, string>((pricelist ?? []).map(p => [p['Code'], p['Brand']]));
                    const res = await reconcileIssuedInvoiceEdit({
                        invNo: finalInvNo,
                        invoiceDate: (invoice['Inv Date'] as string) || getTodayDateString(),
                        isVAT: invoice['Taxable'] === 'VAT',
                        anyStock: invoice['Taxable'] === 'Commercial Invoice',
                        soNo: (invoice['SO No'] as string) || '',
                        companyName: (invoice['Company Name'] as string) || '',
                        contactName: (invoice['Contact Name'] as string) || '',
                        createdBy: currentUser?.Name || 'system',
                        oldItems: parseItems(existingInvoice.ItemsJSON),
                        newItems: items,
                        brandByCode,
                    });
                    if (res.serialConflicts.length > 0) {
                        addToast(`Skipped already-sold serial number(s): ${res.serialConflicts.map(c => `${c.serial} (sold on ${c.soNo})`).join(', ')}`, 'error');
                    }
                    if (res.inventoryChanged) refetchModule('Inventory');
                    if (res.serialsChanged) refetchModule('Serial Numbers');
                    if (res.inventoryChanged || res.serialsChanged || res.glAdjusted) {
                        addToast(`Edit reconciled: ${res.summary}.`, 'success');
                    }
                } catch (reconErr: any) {
                    console.warn('[InvoiceCreator] edit reconciliation failed:', reconErr.message);
                    addToast(`Invoice saved, but edit reconciliation failed: ${reconErr.message}`, 'error');
                }
            } else if (!isNowIssued) {
                // Draft (not issued): reserve its serials so they can't be picked on
                // another document, and free any removed from the draft. Serials
                // become 'Sold' later, at issue. See reserveInvoiceSerials.
                try {
                    const parseItems = (raw: any) => { try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; } };
                    const brandByCode = new Map<string, string>((pricelist ?? []).map((p: any) => [p['Code'], p['Brand']]));
                    const res = await reserveInvoiceSerials({
                        soNo: (invoice['SO No'] as string) || (finalInvNo as string),
                        companyName: (invoice['Company Name'] as string) || '',
                        contactName: (invoice['Contact Name'] as string) || '',
                        oldItems: parseItems(existingInvoice?.ItemsJSON),
                        newItems: items,
                        brandByCode,
                    });
                    if (res.changed) refetchModule('Serial Numbers');
                } catch (resErr: any) {
                    console.warn('[InvoiceCreator] serial reservation failed:', resErr.message);
                }
            }

            refetchModule('Invoices');
            if (deductedInventory) refetchModule('Inventory');
            if (syncedSerials) refetchModule('Serial Numbers');

            submitted.current = true;
            clearDraft();
            setHasDraftState(false);
            setAutoSaveIncomplete(null);
            setSuccessInfo({ invNo: finalInvNo });
            return true;
        } catch (err: any) {
            addToast(friendlyDbError(err, 'invoice number') || 'Failed to save invoice', 'error');
            return false;
        } finally {
            setIsSubmitting(false);
        }
    };

    // Auto-save when navigated here via "Convert to Invoice" from a Sale Order.
    // Fires once after nextInvNo resolves and the form is fully populated. If it
    // doesn't actually complete (e.g. the stock-shortfall confirm() below gets
    // cancelled or missed), a plain toast is easy to miss right as the window
    // opens — so a false result also raises a persistent on-screen banner that
    // stays until the invoice is genuinely saved.
    useEffect(() => {
        if (!initialData?.soData) return;
        if (!invoice['Inv No'] || !invoice['Company Name']) return;
        if (autoSavedFromSORef.current) return;
        autoSavedFromSORef.current = true;
        handleSave().then(ok => {
            if (!ok) {
                setAutoSaveIncomplete(
                    'This invoice was NOT saved yet — review it below and click Save to finish converting the Sale Order.'
                );
            }
        });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [invoice['Inv No'], invoice['Company Name']]);

    const handleDownloadPDF = () => {
        const taxable = invoice['Taxable'] || 'NON-VAT';

        let pdfType: 'Tax Invoice' | 'Invoice' | 'Commercial Invoice' | 'Service Invoice';
        let filePrefix = 'Invoice';

        if (isService) {
            pdfType = 'Service Invoice';
            filePrefix = 'ServiceInvoice';
        } else if (taxable === 'VAT') {
            pdfType = 'Tax Invoice';
            filePrefix = 'TaxInvoice';
        } else if (taxable === 'Commercial Invoice') {
            pdfType = 'Commercial Invoice';
            filePrefix = 'CommercialInvoice';
        } else {
            pdfType = 'Invoice';
            filePrefix = 'Invoice';
        }

        generatePDF({
            type: pdfType as any,
            headerData: {
                ...invoice,
                'Company Name': invoice['Company Name'],
                'Company Name (Khmer)': invoice['Company Name (Khmer)'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Company Name (Khmer)'] || '',
                'Company Address': invoice['Company Address'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Address (English)'] || '',
                'Contact Name': invoice['Contact Name'],
                'Phone Number': invoice['Phone Number'],
                'Email': invoice['Email'],
                'Payment Term': invoice['Payment Term'],
                'Tin No.': invoice['Tin No'],
                'Tin No': invoice['Tin No'],
                'SO No.': invoice['SO No'],
                'SO No': invoice['SO No'],
                'Inv Date': invoice['Inv Date'],
                'Inv No.': invoice['Inv No'],
                'Inv No': invoice['Inv No'],
                'Invoice No': invoice['Inv No'],
                'Due Date': invoice['Due Date'] || '',
                'Deposit': invoice['Deposit'] || 0,
                'Exchange Rate': invoice['Exchange Rate'] || '',
            },
            items: items.filter(item => item.no > 0 || item.isPromotion).map(item => ({
                no: item.no,
                itemCode: item.itemCode,
                modelName: item.modelName,
                description: item.description,
                qty: item.qty,
                unitPrice: item.unitPrice,
                amount: item.amount,
                isPromotion: item.isPromotion,
                isPCBuild: item.isPCBuild,
                buildComponents: item.buildComponents,
                serialNumber: item.serialNumber,
                serialNumbers: item.serialNumbers,
            })),
            totals: {
                subTotal: totals.subTotal,
                tax: totals.tax,
                grandTotal: totals.grandTotal
            },
            currency: (invoice.Currency as 'USD' | 'KHR') || 'USD',
            signaturePadding,
            labelPadding,
            hideKhmer,
            hideSerials,
            previewMode: false,
            filename: `${filePrefix}_${invoice['Inv No']}.pdf`,
            columnWidths: colWidths,
        });
    };

    const companyOptions = useMemo(() => companies ? [...new Set(companies.map(c => c['Company Name']).filter(Boolean))].sort() as string[] : [], [companies]);
    const soOptions = useMemo(() => saleOrders ? [...new Set(saleOrders.map(s => s['SO No']).filter(Boolean))].sort().reverse() as string[] : [], [saleOrders]);

    const printableProps = {
        headerData: {
            ...invoice,
            'Company Address': invoice['Company Address'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Address (English)'] || '',
            'Company Name (Khmer)': invoice['Company Name (Khmer)'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Company Name (Khmer)'] || '',
        },
        items,
        totals,
        currency: (invoice.Currency as 'USD' | 'KHR') || 'USD',
        signaturePadding,
        labelPadding,
        hideKhmer,
        hideSerials,
    };

    const headerLeft = (
        <div className="flex items-center gap-2 ml-4">
            <div className="flex items-center gap-2 px-3 py-1.5 bg-muted rounded-lg border border-border text-sm font-bold text-muted-foreground">
                <FileText className="w-4 h-4" /> {isService ? 'Service Invoice' : 'Invoice'}
            </div>
        </div>
    );

    const headerRight = (
        <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 border-r border-border pr-3 mr-1">
                <button
                    onClick={() => setShowFormPanel(!showFormPanel)}
                    className={`flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-md transition-all ${showFormPanel ? 'bg-muted text-foreground shadow-inner' : 'bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground border border-border shadow-sm'}`}
                    title="Toggle Form Panel"
                >
                    <PanelRight className="w-4 h-4" />
                    <span className="hidden lg:inline">{showFormPanel ? 'Hide Form' : 'Form'}</span>
                </button>
            </div>

            <div className="flex items-center gap-2">
                <ColumnWidthPopover
                    docType="invoice"
                    widths={colWidths}
                    onChange={setColWidths}
                    onReset={resetColWidths}
                />
                <button onClick={() => handleDownloadPDF()} className="flex items-center gap-2 px-6 py-2 text-sm font-bold bg-card text-primary border border-primary/30 rounded-md hover:bg-primary/10 hover:border-primary/50 shadow-sm transition-all active:scale-95">
                    <Download className="w-4 h-4" />
                    Download PDF
                </button>
            </div>

            <button
                onClick={handleSave}
                disabled={isSubmitting}
                className="bg-primary hover:brightness-110 text-primary-foreground font-bold py-2 px-6 rounded-md transition shadow-md text-sm disabled:opacity-50 min-w-[120px] flex items-center justify-center"
            >
                {isSubmitting ? <Spinner size="sm" color="current" /> : 'Save Invoice'}
            </button>
        </div>
    );

    return (
        <>
            <DocumentEditorContainer
                title={existingInvoice
                    ? `Edit ${isService ? 'Service ' : ''}Invoice: ${invoice['Inv No']}`
                    : isService ? 'New Service Invoice' : 'New Invoice'}
                onBack={onBack}
                onSave={handleSave}
                isSubmitting={isSubmitting}
                leftActions={headerLeft}
                rightActions={headerRight}
                draftBadge={hasDraftState ? (
                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-amber-600 dark:text-amber-400 bg-amber-500/10 border border-amber-500/30 rounded-full px-2.5 py-0.5 whitespace-nowrap">
                        <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
                        Unsaved draft
                        <button
                            type="button"
                            title="Discard draft and reload"
                            className="ml-0.5 text-amber-500/70 hover:text-rose-500 transition-colors leading-none"
                            onClick={() => {
                                clearDraft();
                                setHasDraftState(false);
                                hasDraft.current = false;
                            }}
                        >✕</button>
                    </span>
                ) : undefined}
            >
                <div className="screen-only h-full flex relative overflow-hidden">
                    {autoSaveIncomplete && (
                        <div className="absolute top-0 left-0 right-0 z-20 flex items-center justify-between gap-3 px-4 py-2.5 bg-rose-500/15 border-b-2 border-rose-500 text-rose-700 dark:text-rose-300 text-sm font-semibold">
                            <span>⚠ {autoSaveIncomplete}</span>
                            <button
                                type="button"
                                onClick={() => setAutoSaveIncomplete(null)}
                                className="text-rose-700/70 dark:text-rose-300/70 hover:text-rose-700 dark:hover:text-rose-300 flex-shrink-0"
                                aria-label="Dismiss"
                            >✕</button>
                        </div>
                    )}
                    {/* Center area: PDF Preview */}
                    <div className="flex-1 flex flex-col relative overflow-hidden">
                        <InvoicePreview
                            previewMode="invoice"
                            invoice={invoice}
                            items={items}
                            printableProps={printableProps}
                            signaturePadding={signaturePadding}
                            onSignaturePaddingChange={setSignaturePadding}
                            labelPadding={labelPadding}
                            onLabelPaddingChange={setLabelPadding}
                            hideKhmer={hideKhmer}
                            onHideKhmerChange={setHideKhmer}
                            hideSerials={hideSerials}
                            onHideSerialsChange={setHideSerials}
                            columnWidths={colWidths}
                        />
                    </div>

                    {/* Right Panel: Form Sidebar */}
                    <InvoiceForm invoice={invoice} setInvoice={setInvoice} items={items} setItems={setItems} handleInputChange={handleInputChange} handleSOSelect={handleSOSelect} soOptions={soOptions} handleCompanySelect={handleCompanySelect} companyOptions={companyOptions} removeItem={removeItem} handleItemChange={handleItemChange} handlePricelistItemSelect={handlePricelistItemSelect} addItem={addItem} addPromoRow={addPromoRow} addPCBuildRow={addPCBuildRow} handleBuildComponentsChange={handleBuildComponentsChange} handlePromoAmountChange={handlePromoAmountChange} totals={totals} fileInputRef={fileInputRef} handleFileUpload={handleFileUpload} isUploading={isUploading} showFormPanel={showFormPanel} setShowFormPanel={setShowFormPanel} STATUS_OPTIONS={STATUS_OPTIONS} TAXABLE_OPTIONS={isService ? TAXABLE_OPTIONS.filter(t => t !== 'Commercial Invoice') : TAXABLE_OPTIONS} CURRENCY_OPTIONS={CURRENCY_OPTIONS} getCurrencySymbol={getCurrencySymbol} isService={isService} serviceTicketOptions={serviceTicketOptions} serviceTicketRef={serviceTicketRef} handleServiceTicketSelect={handleServiceTicketSelect} />
                </div>

                <div className="print-only">
                    <PrintableInvoice {...printableProps} />
                </div>

                {successInfo && (
                    <SuccessModal
                        isOpen={!!successInfo}
                        onClose={onBack}
                        title="Invoice Saved!"
                        message={`Invoice ${successInfo.invNo} has been saved successfully.`}
                        extraActions={undefined}
                    />
                )}
            </DocumentEditorContainer>

        </>
    );
};

export default InvoiceCreator;

