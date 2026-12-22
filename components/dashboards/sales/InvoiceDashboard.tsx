'use client';


import React, { useState, useMemo, useEffect, useRef } from 'react';
import { Invoice } from "../../../types";
import { useData } from "../../../contexts/DataContext";
import DataTable, { ColumnDef, CellWrapStyle } from "../../common/DataTable";
import { formatDisplayDate, calcDueDate, isDueAfterDelivery, toYmd } from "../../../utils/time";
import { useNavigation } from "../../../contexts/NavigationContext";
import { useWindowManager } from "../../../contexts/WindowManagerContext";
import { formatCurrencySmartly } from "../../../utils/formatters";
import { FileText, Table, Columns, Info, Pencil, Plus, Ban, Trash2, Copy, Printer, Wallet, Truck, BookOpen, Send, Ticket } from 'lucide-react';
import { DataTableColumnToggle } from "../../common/DataTableColumnToggle";
import Spinner from "../../common/Spinner";
import InvoiceWindowContent from "../../windows/content/InvoiceWindowContent";
import { useIsMobile } from '../../../hooks/useIsMobile';
import { deleteRecord, resolveTableByBase } from "../../../services/api";
import { reserveInvoiceSerials } from "../../../services/reconcileInvoiceEdit";
import { voidInvoice, voidProblem } from "../../../services/voidInvoice";
import { newTicket } from "../../../services/saveAll";
import { finalizeDepositInvoice } from "../../../services/finalizeDepositInvoice";
import { autoPostInvoiceJournal, normalizeBrand } from "../../../services/accountingApi";
import { supabase } from "../../../lib/supabase";
import { useAuth } from "../../../contexts/AuthContext";
import { generatePDF, sendPdfToTelegramChat } from "../../../lib/pdfClient";
import ConfirmationModal from "../../modals/ConfirmationModal";
import { useToast } from "../../../contexts/ToastContext";
import { localStorageGet, localStorageSet } from '../../../utils/storage';
import { PermissionGate } from '../../common/PermissionGate';
import { DropdownMenuItem } from "../../ui/dropdown-menu";
import { StatusBadge } from "../../ui/status-badge";
import RowActionMenuItems from "../../common/RowActionMenuItems";
import QuickPaymentModal from "../../modals/QuickPaymentModal";
import ApplyCreditModal from "../../modals/ApplyCreditModal";
import { openCreditMemos, creditsForInvoice } from "../../../utils/creditMemo";
import { computeInvoiceAR, InvoiceAR } from "../../../utils/collection";
import { isServiceInvoice } from "../../../utils/serviceInvoice";
import { getUserTelegramChatId } from "../../../utils/telegram";
import DashboardHeader from "../../common/DashboardHeader";
import SearchInput from "../../common/SearchInput";
import ViewToggle from "../../common/ViewToggle";
import CellWrapToggle from "../../common/CellWrapToggle";
import ErrorState from "../../common/ErrorState";
import StatusFilterBar from "../../common/StatusFilterBar";
import IconButton from "../../ui/icon-button";
import { Button } from "../../ui/button";
import { useDebouncedValue } from "../../../hooks/useDebouncedValue";
import { unitsUsed } from '@/services/stock';
import { formatPhone } from '../../../utils/phone';

interface InvoiceDashboardProps {
    initialPayload?: any;
}

const INVOICE_COLUMNS_VISIBILITY_KEY = 'limperial-invoices-columns-visibility';
type ViewMode = 'table' | 'detail';

const InvoiceDashboard: React.FC<InvoiceDashboardProps> = ({ initialPayload }) => {
    const { invoices = [], setInvoices, companies, receipts, pricelist, loading, error, refetchModule, fetchModule } = useData();
    // Receipts are a LAZY-loaded sheet. The Due/Overdue column derives payment
    // from them (outstanding = Amount − Deposit − receipts); without them every
    // fully-paid Completed invoice reads as $0 paid → shows "overdue". Load them
    // on mount (and re-load on B2B/B2C flip, when fetchModule's ref changes).
    useEffect(() => { fetchModule('Receipts'); }, [fetchModule]);
    const { currentUser } = useAuth();
    const { addToast } = useToast();
    const [invoiceToDelete, setInvoiceToDelete] = useState<Invoice | null>(null);
    const voidTicket = useRef(newTicket());
    const [paymentTarget, setPaymentTarget] = useState<InvoiceAR | null>(null);
    const [creditTarget, setCreditTarget] = useState<InvoiceAR | null>(null);
    const openMemos = useMemo(() => openCreditMemos(invoices, receipts), [invoices, receipts]);
    const [financeTarget, setFinanceTarget] = useState<Invoice | null>(null);
    const [isFinalizing, setIsFinalizing] = useState(false);
    // Invoice numbers that already have a SALE journal entry (source='invoice').
    // A deposit/pre-order invoice (Deposit > 0) that is NOT in this set has only
    // had its deposit booked — the sale is still to be recognized ("finalized").
    const [finalizedRefs, setFinalizedRefs] = useState<Set<string>>(new Set());
    useEffect(() => {
        let active = true;
        supabase.from('journal_entries').select('reference').eq('source', 'invoice').then(({ data }) => {
            if (active) setFinalizedRefs(new Set((data ?? []).map((r: any) => String(r.reference))));
        });
        return () => { active = false; };
    }, [invoices]);
    const isAwaitingFinal = (inv: Invoice) =>
        Number(inv['Deposit']) > 0.005 && inv['Status'] !== 'Cancel'
        && !(inv as any)['deposit_finalized_by']
        && !finalizedRefs.has(String(inv['Inv No']));
    const [searchQuery, setSearchQuery] = useState('');
    const debouncedSearch = useDebouncedValue(searchQuery);
    const [statusFilter, setStatusFilter] = useState<string | null>(null);
    const [viewMode, setViewMode] = useState<ViewMode>('table');
    const [cellWrapStyle, setCellWrapStyle] = useState<CellWrapStyle>('nowrap');
    const { handleNavigation, navigation } = useNavigation();
    const { openWindow } = useWindowManager();
    const isMobile = useIsMobile();

    const selectedInvoiceId = useMemo(() => {
        if (navigation.action === 'view') return navigation.id || null;
        if (initialPayload?.action === 'view' && initialPayload?.data?.['Inv No']) return initialPayload.data['Inv No'];
        return null;
    }, [navigation.action, navigation.id, initialPayload]);

    useEffect(() => {
        if (navigation.action === 'view') setViewMode('detail');
    }, [navigation.action]);

    const openInvoiceWindow = (invNo: string | null, initialData?: { action: string; soData?: any; duplicateOf?: Invoice; ticketData?: any }) => {
        const id = invNo ? `invoice-${invNo}` : `invoice-new-${Date.now()}`;
        openWindow({
            id,
            title: invNo ? `Invoice: ${invNo}` : 'New Invoice',
            content: <InvoiceWindowContent windowId={id} invNo={invNo} initialData={initialData} />,
            noPadding: true,
            initialWidth: 1200,
            initialHeight: 820,
            minWidth: 900,
            minHeight: 600,
            detachUrl: invNo ? `/standalone/invoice/${encodeURIComponent(invNo)}` : undefined,
        });
    };

    // Auto-open window when navigated from another page with create/edit action
    const lastNavKeyRef = useRef('');
    useEffect(() => {
        // Reset the dedup key when the action clears so a repeat create/edit fires
        // (create's key is always "create:" with no id — otherwise it only opens once).
        if (!navigation.action || navigation.action === 'view') { lastNavKeyRef.current = ''; return; }
        const key = `${navigation.action}:${navigation.id ?? ''}`;
        if (lastNavKeyRef.current === key) return;
        lastNavKeyRef.current = key;

        if (navigation.action === 'create') {
            const payload = navigation.payload;
            const initData = payload?.soData
                ? { action: 'create', soData: payload.soData }
                : payload?.action === 'duplicate' || payload?.duplicateOf
                ? { action: 'duplicate', duplicateOf: payload.duplicateOf }
                : payload?.ticketData
                ? { action: 'create', ticketData: payload.ticketData }
                : undefined;
            const soNo = payload?.soData?.['SO No'];
            if (soNo) {
                // An order that was converted before opens its invoice instead of starting a second one.
                supabase.from(resolveTableByBase('invoices')).select('"Inv No", "Status"').eq('SO No', soNo).neq('Status', 'Cancel').limit(1).then(({ data, error }) => {
                    const made = data?.[0];
                    if (error) addToast(`Could not check whether ${soNo} has an invoice already. Please try again.`, 'error');
                    else if (made) {
                        addToast(`${soNo} already has invoice ${made['Inv No']} (${made['Status']}).`, 'info');
                        openInvoiceWindow(made['Inv No']);
                    } else openInvoiceWindow(null, initData);
                });
            } else openInvoiceWindow(null, initData);
        } else if (navigation.action === 'edit' && navigation.id) {
            openInvoiceWindow(navigation.id);
        }
        handleNavigation({ view: 'invoices', filter: navigation.filter });
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [navigation.action, navigation.id]);

    const handleNewInvoice = () => openInvoiceWindow(null);

    const handleEditInvoice = (invoice: Invoice) => openInvoiceWindow(invoice['Inv No']);

    const handleViewInvoice = (invoice: Invoice) => openInvoiceWindow(invoice['Inv No']);

    const handleDeleteRequest = (invoice: Invoice) => {
        const problem = invoice['Status'] === 'Draft' ? null : voidProblem(invoice['Inv No'], invoice['Status'], receipts);
        if (problem) { addToast(problem, 'error'); return; }
        voidTicket.current = newTicket();
        setInvoiceToDelete(invoice);
    };

    const handleConfirmFinalize = async () => {
        if (!financeTarget || isFinalizing) return;
        const inv = financeTarget;
        setIsFinalizing(true);
        try {
            const parseItems = (raw: any) => { try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; } };
            const items = parseItems(inv.ItemsJSON);
            const brandByCode = new Map<string, string>((pricelist ?? []).map((p: any) => [p['Code'], p['Brand']]));
            const res = await finalizeDepositInvoice({
                depositInvoice: inv,
                items,
                brandByCode,
                createdBy: currentUser?.Name || 'system',
                dueDateFromTerm: (d, term) => calcDueDate(d, term),
            });
            // The deposit invoice stays as-is but is now linked (drops out of open A/R);
            // the new final invoice carries the sale. Refetch to pull both in.
            setInvoices(prev => prev ? prev.map(i => i['Inv No'] === inv['Inv No'] ? ({ ...i, deposit_finalized_by: res.finalInvNo } as any) : i) : prev);
            setFinalizedRefs(prev => new Set(prev).add(res.finalInvNo));
            addToast(`${res.summary}.`, 'success');
            if (res.serialConflicts.length > 0) {
                addToast(`Skipped already-sold serial number(s): ${res.serialConflicts.map(c => `${c.serial} (sold on ${c.soNo})`).join(', ')}`, 'error');
            }
            refetchModule?.('Invoices');
            refetchModule?.('Inventory');
            refetchModule?.('Serial Numbers');
        } catch (e: any) {
            addToast(`Failed to issue final invoice: ${e.message}`, 'error');
        } finally {
            setIsFinalizing(false);
            setFinanceTarget(null);
        }
    };

    const handleConfirmDelete = async () => {
        if (!invoiceToDelete) return;
        const inv = invoiceToDelete;
        const invoiceId = inv['Inv No'];
        const isDraft = inv['Status'] === 'Draft';
        const originalInvoices = invoices ? [...invoices] : [];
        setInvoiceToDelete(null);
        try {
            if (isDraft) {
                // A draft never posted a JE or relieved stock — safe to remove. But
                // first free any serials it had RESERVED, so they return to stock and
                // can be picked again (draft never marked them Sold).
                try {
                    const parseItems = (raw: any) => { try { return typeof raw === 'string' ? JSON.parse(raw) : (raw || []); } catch { return []; } };
                    const items = parseItems(inv.ItemsJSON);
                    if (JSON.stringify(items).includes('serialNumber')) {
                        const brandByCode = new Map<string, string>((pricelist ?? []).map((p: any) => [p['Code'], p['Brand']]));
                        const res = await reserveInvoiceSerials({ oldItems: items, newItems: [], brandByCode });
                        if (res.changed) refetchModule?.('Serial Numbers');
                    }
                } catch (e: any) { console.warn('[InvoiceDashboard] freeing draft serials failed:', e.message); }
                setInvoices(prev => prev ? prev.filter(i => i['Inv No'] !== invoiceId) : null);
                await deleteRecord('Invoices', invoiceId);
                addToast('Draft invoice deleted.', 'success');
                return;
            }
            // Issued invoice → VOID, never hard-delete: reverse its journal entry and
            // return stock/serials, then mark the row Cancelled and KEEP it so the
            // number stays in sequence (no gap, no orphaned JE — the recurring bug).
            const brandByCode = new Map<string, string>((pricelist ?? []).map((p: any) => [p['Code'], p['Brand']]));
            const res = await voidInvoice({ ticket: voidTicket.current, invoice: inv, createdBy: currentUser?.Name || 'system', brandByCode });
            setInvoices(prev => prev ? prev.map(i => i['Inv No'] === invoiceId ? ({ ...i, Status: 'Cancel' } as Invoice) : i) : prev);
            const bits = [res.entry ? `sale reversed (${res.entry})` : null, res.restocked ? 'stock restored' : null, res.serialsReverted ? 'serials returned' : null].filter(Boolean).join(', ');
            addToast(`Invoice ${invoiceId} voided${bits ? ' — ' + bits : ''}.`, 'success');
            refetchModule?.('Inventory');
            refetchModule?.('Serial Numbers');
        } catch (e: any) {
            setInvoices(originalInvoices);
            addToast(`Failed to ${isDraft ? 'delete' : 'void'} invoice: ${e.message}`, 'error');
        }
    };

    const handleRecordPayment = (invoice: Invoice) => {
        setPaymentTarget(computeInvoiceAR(invoice, receipts));
    };

    const handleApplyCredit = (invoice: Invoice) => {
        setCreditTarget(computeInvoiceAR(invoice, receipts));
    };

    const handleCreateDeliveryOrder = (invoice: Invoice) => {
        handleNavigation({ view: 'delivery-orders', action: 'create', payload: { invoiceData: invoice } });
    };

    const handleDuplicateInvoice = (invoice: Invoice) => {
        openInvoiceWindow(null, { action: 'duplicate', duplicateOf: invoice });
        addToast('Duplicating invoice...', 'info');
    };

    const handlePostToJournal = async (invoice: Invoice) => {
        let items: any[] = [];
        if (typeof invoice.ItemsJSON === 'string') {
            try { items = JSON.parse(invoice.ItemsJSON); } catch { /* ignore */ }
        } else {
            items = invoice.ItemsJSON || [];
        }

        const isVAT = invoice['Taxable'] === 'VAT' || invoice['Taxable'] === 'Yes';
        const pl = pricelist ?? [];
        const codeMap  = new Map(pl.map((p: any) => [p['Code'],  p['Brand']]));
        const modelMap = new Map(pl.map((p: any) => [p['Model'], p['Brand']]));
        const brandTotals: Record<string, number> = {};
        const costItems: { brand: string; qty: number; unit_price: number; label?: string }[] = [];
        let grossSubTotal = 0;
        let cashbackTotal = 0;

        for (const item of items) {
            if (item.isPromotion) {
                cashbackTotal += Number(item.amount) || 0;
                continue;
            }
            const amt = Number(item.amount) || 0;
            grossSubTotal += amt;
            const qty = Number(item.qty) || 0;
            const code  = item.itemCode?.trim();
            const model = item.modelName?.trim();

            // Try to resolve brand from inventory (same source as COGS) so revenue + COGS always agree
            let resolvedBrand: string | null = null;
            if (code || model) {
                let invRows: any[] | null = null;
                if (code) {
                    const { data } = await supabase.from('inventory').select('unit_price, brand').eq('code', code).order('created_at', { ascending: true }).limit(1);
                    invRows = data;
                }
                if ((!invRows || !invRows.length) && model) {
                    const { data } = await supabase.from('inventory').select('unit_price, brand').ilike('model_name', `%${model}%`).order('created_at', { ascending: true }).limit(1);
                    invRows = data;
                }
                if (invRows?.length) {
                    const inv = invRows[0];
                    resolvedBrand = normalizeBrand((code && codeMap.get(code)) || inv.brand?.trim() || 'Other Accessories');
                    const unitCost = Number(inv.unit_price) || 0;
                    if (qty > 0) {
                        // The purchases this sale really took its units from, when that was recorded.
                        const used = await unitsUsed(String(invoice['Inv No']), code, model);
                        if (used.length) for (const u of used) costItems.push({ brand: resolvedBrand, qty: u.qty, unit_price: u.unitCost, label: code || model });
                        else costItems.push({ brand: resolvedBrand, qty, unit_price: unitCost, label: code || model });
                    }
                }
            }
            // Fall back to pricelist brand if no inventory match
            const brand = resolvedBrand ?? normalizeBrand(
                (code && codeMap.get(code)) || item.brand || (model && modelMap.get(model)) || 'Other Accessories'
            );
            brandTotals[brand] = (brandTotals[brand] ?? 0) + amt;
        }

        const taxAmount = isVAT ? grossSubTotal * 0.1 : 0;
        const grandTotal = grossSubTotal + cashbackTotal + taxAmount;
        const brandAmounts = Object.entries(brandTotals)
            .map(([brand, subtotal]) => ({ brand, subtotal }))
            .filter(b => b.subtotal > 0.005);

        const today = new Date();
        const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

        try {
            const created = await autoPostInvoiceJournal({
                invNo: invoice['Inv No'],
                entryDate: invoice['Inv Date'] || todayStr,
                grandTotal,
                taxAmount,
                isVAT,
                createdBy: currentUser?.Name || 'system',
                brandAmounts: brandAmounts.length > 0 ? brandAmounts : undefined,
                cashbackTotal: cashbackTotal < 0 ? cashbackTotal : 0,
                costItems: costItems.length > 0 ? costItems : undefined,
            });
            addToast(created ? 'Journal entry posted with COGS!' : 'Already posted — no duplicate created.', 'success');
        } catch (err: any) {
            addToast(`Failed to post journal: ${err.message}`, 'error');
        }
    };

    const buildPdfPayload = (invoice: Invoice) => {
        let items: any[] = [];
        if (typeof invoice.ItemsJSON === 'string') {
            try { items = JSON.parse(invoice.ItemsJSON); } catch { /* ignore malformed JSON */ }
        } else {
            items = invoice.ItemsJSON || [];
        }

        const subTotal = items.reduce((sum: number, item: any) => sum + (Number(item.amount) || 0), 0);
        const tax = invoice.Taxable === 'VAT' ? subTotal * 0.1 : 0;
        const grandTotal = subTotal + tax;

        const taxable = invoice['Taxable'] || 'NON-VAT';
        let pdfType: 'Tax Invoice' | 'Invoice' | 'Commercial Invoice';
        let filePrefix = 'Invoice';
        if (taxable === 'VAT') { pdfType = 'Tax Invoice'; filePrefix = 'TaxInvoice'; }
        else if (taxable === 'Commercial Invoice') { pdfType = 'Commercial Invoice'; filePrefix = 'CommercialInvoice'; }
        else { pdfType = 'Invoice'; filePrefix = 'Invoice'; }

        return {
            type: pdfType,
            headerData: {
                ...invoice,
                'Company Name (Khmer)': invoice['Company Name (Khmer)'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Company Name (Khmer)'] || '',
                'Company Address': invoice['Company Address'] || companies?.find(c => c['Company Name'] === invoice['Company Name'])?.['Address (English)'] || '',
            },
            items: items.filter((item: any) => item.no > 0 || item.isPromotion).map((item: any) => ({
                no: item.no,
                itemCode: item.itemCode,
                modelName: item.modelName,
                description: item.description,
                qty: item.qty,
                unitPrice: item.unitPrice,
                amount: item.amount,
                isPromotion: item.isPromotion,
            })),
            totals: { subTotal, tax, grandTotal },
            currency: (invoice.Currency as 'USD' | 'KHR') || 'USD',
            filename: `${filePrefix}_${invoice['Inv No']}.pdf`,
        };
    };

    const handlePrintInvoice = async (invoice: Invoice) => {
        try {
            await generatePDF(buildPdfPayload(invoice));
        } catch (err: any) {
            addToast(`Failed to generate PDF: ${err.message}`, 'error');
        }
    };

    const handleSendToTelegram = async (invoice: Invoice) => {
        const chatId = getUserTelegramChatId(currentUser);
        if (!chatId) {
            addToast('No Telegram Chat ID on your user profile. Ask an admin to add it in User Management.', 'error');
            return;
        }
        addToast('Sending to your Telegram...', 'info');
        try {
            await sendPdfToTelegramChat({
                ...buildPdfPayload(invoice),
                chatId,
                caption: `<b>Invoice ${invoice['Inv No']}</b>\n${invoice['Company Name'] ?? ''}`,
            });
            addToast('Sent to your Telegram.', 'success');
        } catch (err: any) {
            addToast(`Telegram send failed: ${err.message}`, 'error');
        }
    };

    const filteredData = useMemo(() => {
        let dataToFilter = (invoices || []).filter(inv => !isServiceInvoice(inv));
        if (statusFilter) {
            dataToFilter = dataToFilter.filter(item => {
                if (statusFilter === 'Processing') return item.Status === 'Processing';
                if (statusFilter === 'Completed') return item.Status === 'Completed';
                if (statusFilter === 'Overdue') return computeInvoiceAR(item, receipts).collectionStatus === 'Overdue';
                return true;
            });
        }
        if (!debouncedSearch) return dataToFilter;
        return dataToFilter.filter(item =>
            ['Inv No', 'Company Name', 'Contact Name', 'Status', 'Taxable', 'Created By', 'SO No'].some(key =>
                String(item[key as keyof Invoice] ?? '').toLowerCase().includes(debouncedSearch.toLowerCase())
            )
        );
    }, [invoices, debouncedSearch, statusFilter, receipts]);

    const overdueCount = useMemo(
        () => (invoices || []).filter(inv => !isServiceInvoice(inv) && computeInvoiceAR(inv, receipts).collectionStatus === 'Overdue').length,
        [invoices, receipts],
    );

    const allColumns = useMemo<ColumnDef<Invoice>[]>(() => [
        {
            accessorKey: 'Inv No',
            header: 'Inv No',
            isSortable: true,
            cell: (value: string) => (
                <div className="font-semibold text-muted-foreground/80">{value}</div>
            )
        },
        {
            accessorKey: 'Inv Date',
            header: 'Inv Date',
            isSortable: true,
            cell: (value: string) => formatDisplayDate(value),
        },
        {
            accessorKey: 'Company Name',
            header: 'Company Name',
            isSortable: true,
        },
        {
            accessorKey: 'Contact Name',
            header: 'Contact Name',
            isSortable: true,
        },
        {
            accessorKey: 'Amount',
            header: 'Amount',
            isSortable: true,
            cell: (value: string, row: Invoice) => (
                <span className="text-sm font-medium text-foreground text-right block w-full">
                    {formatCurrencySmartly(value, row.Currency)}
                </span>
            )
        },
        {
            accessorKey: 'Taxable',
            header: 'Tax Type',
            isSortable: true,
            cell: (value: string | undefined) => {
                if (!value) return <span className="text-muted-foreground/30">—</span>;
                const display = value === 'Yes' ? 'VAT' : value === 'No' ? 'NON-VAT' : value;
                return <span className="font-medium text-foreground">{display}</span>;
            }
        },
        {
            accessorKey: 'Created By',
            header: 'Created By',
            isSortable: true,
        },
        {
            accessorKey: 'Status',
            header: 'Status',
            isSortable: true,
            cell: (value: Invoice['Status']) => <StatusBadge status={value} />
        },
        {
            accessorKey: 'Due Date',
            header: 'Due / Overdue',
            isSortable: true,
            cell: (_: any, row: Invoice) => {
                const ar = computeInvoiceAR(row, receipts);
                if (!ar.dueDate) return isDueAfterDelivery(row['Payment Term']) ? <span className="text-xs text-muted-foreground">After delivery</span> : <span className="text-muted-foreground/30 text-xs">COD</span>;
                if (ar.outstanding <= 0.005) {
                    return <span className="text-xs text-muted-foreground">{formatDisplayDate(row['Due Date'] || toYmd(ar.dueDate))}</span>;
                }
                if (ar.daysPastDue > 0) {
                    return <span className="text-xs font-bold text-rose-600 dark:text-rose-400">{ar.daysPastDue}d overdue</span>;
                }
                return <span className="text-xs text-muted-foreground">in {Math.abs(ar.daysPastDue)}d</span>;
            },
        }
    ], [invoices, receipts]);

    const [visibleColumns, setVisibleColumns] = useState<Set<string>>(() => {
        try {
            const saved = localStorageGet(INVOICE_COLUMNS_VISIBILITY_KEY);
            if (saved) {
                const set = new Set<string>(JSON.parse(saved));
                // Surface the newly-added overdue column for users with an older saved set.
                set.add('Due Date');
                return set;
            }
        } catch { }
        return new Set(allColumns.map(c => c.accessorKey || (c as any).id).filter(Boolean));
    });

    const handleColumnToggle = (columnKey: string) => {
        setVisibleColumns(prev => {
            const newSet = new Set(prev);
            if (newSet.has(columnKey)) {
                if (newSet.size > 1) newSet.delete(columnKey);
            } else {
                newSet.add(columnKey);
            }
            localStorageSet(INVOICE_COLUMNS_VISIBILITY_KEY, JSON.stringify(Array.from(newSet)));
            return newSet;
        });
    };

    const displayedColumns = useMemo(() => {
        return allColumns.filter(c => (c.accessorKey && visibleColumns.has(c.accessorKey as string)) || ((c as any).id && visibleColumns.has((c as any).id)));
    }, [allColumns, visibleColumns]);

    const VIEW_OPTIONS: { id: ViewMode; label: string; icon: React.ReactNode }[] = [
        { id: 'table', label: 'Table', icon: <Table /> },
        { id: 'detail', label: 'Detail', icon: <Columns /> },
    ];

    if (error) {
        return <ErrorState title="Could not load invoices" message={error} />;
    }

    return (
        <div className="h-full flex flex-col">
            <DashboardHeader title="Invoices" icon={<FileText />}>
                <SearchInput
                    id="invoice-search"
                    value={searchQuery}
                    onValueChange={setSearchQuery}
                    placeholder="Search invoices..."
                    label="Search invoices"
                />

                <ViewToggle<ViewMode>
                    views={VIEW_OPTIONS}
                    activeView={viewMode}
                    onViewChange={setViewMode}
                />

                <CellWrapToggle value={cellWrapStyle} onChange={setCellWrapStyle} />

                <DataTableColumnToggle
                    allColumns={allColumns}
                    visibleColumns={visibleColumns}
                    onColumnToggle={handleColumnToggle}
                />

                <PermissionGate module="invoices" action="create">
                    <Button onClick={handleNewInvoice} aria-label="New invoice">
                        <Plus className="h-4 w-4" aria-hidden="true" />
                        <span className="hidden sm:inline">New Invoice</span>
                    </Button>
                </PermissionGate>
            </DashboardHeader>
            <div className="flex-1 min-h-0 overflow-hidden p-4">
                {loading ? <Spinner /> : viewMode === 'table' ? (
                    <DataTable
                        tableId="invoice-table" data={filteredData} columns={displayedColumns} loading={loading}
                        onRowClick={handleViewInvoice} initialSort={{ key: 'Inv Date', direction: 'descending' }}
                        mobilePrimaryColumns={['Inv No', 'Company Name', 'Amount', 'Status']}
                        cellWrapStyle={cellWrapStyle}
                        emptyState={{
                            title: 'No invoices yet',
                            description: 'Invoices you create will appear here.',
                        }}
                        renderRowActions={(row) => (
                            <div className="flex items-center justify-center gap-1">
                                <IconButton
                                    label="View invoice"
                                    tone="primary"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleViewInvoice(row);
                                    }}
                                >
                                    <Info size={16} aria-hidden="true" />
                                </IconButton>
                                <IconButton
                                    label="Edit invoice"
                                    tone="primary"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleEditInvoice(row);
                                    }}
                                >
                                    <Pencil size={16} aria-hidden="true" />
                                </IconButton>
                                <IconButton
                                    label={row['Status'] === 'Draft' ? 'Delete draft' : 'Void invoice'}
                                    tone="danger"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDeleteRequest(row);
                                    }}
                                >
                                    {row['Status'] === 'Draft' ? <Trash2 size={16} aria-hidden="true" /> : <Ban size={16} aria-hidden="true" />}
                                </IconButton>
                            </div>
                        )}
                        renderRowContextMenu={(row) => {
                            const ar = computeInvoiceAR(row, receipts);
                            const canRecordPayment = (row.Status === 'Processing' || row.Status === 'Completed') && ar.outstanding > 0.005;
                            const canCreateDO = row.Status === 'Processing' || row.Status === 'Completed';
                            return (
                                <RowActionMenuItems
                                    onOpenWindow={() => openInvoiceWindow(row['Inv No'])}
                                    onView={() => handleViewInvoice(row)}
                                    onEdit={() => handleEditInvoice(row)}
                                    onDelete={() => handleDeleteRequest(row)}
                                    deleteLabel={row['Status'] === 'Draft' ? 'Delete draft' : 'Void'}
                                >
                                    {canCreateDO && (
                                        <DropdownMenuItem onClick={() => handleCreateDeliveryOrder(row)}>
                                            <Truck className="mr-2 h-4 w-4" /> Create Delivery Order
                                        </DropdownMenuItem>
                                    )}
                                    <DropdownMenuItem onClick={() => handlePrintInvoice(row)}>
                                        <Printer className="mr-2 h-4 w-4" /> Print
                                    </DropdownMenuItem>
                                    <DropdownMenuItem onClick={() => handleSendToTelegram(row)}>
                                        <Send className="mr-2 h-4 w-4" /> Send to my Telegram
                                    </DropdownMenuItem>
                                    <DropdownMenuItem onClick={() => handleDuplicateInvoice(row)}>
                                        <Copy className="mr-2 h-4 w-4" /> Duplicate
                                    </DropdownMenuItem>
                                    {isAwaitingFinal(row) && (
                                        <DropdownMenuItem onClick={() => setFinanceTarget(row)}>
                                            <BookOpen className="mr-2 h-4 w-4" /> Issue Final Invoice
                                        </DropdownMenuItem>
                                    )}
                                    {canRecordPayment && (
                                        <DropdownMenuItem onClick={() => handleRecordPayment(row)}>
                                            <Wallet className="mr-2 h-4 w-4" /> Record Payment
                                        </DropdownMenuItem>
                                    )}
                                    {canRecordPayment && creditsForInvoice(row, openMemos).length > 0 && (
                                        <DropdownMenuItem onClick={() => handleApplyCredit(row)}>
                                            <Ticket className="mr-2 h-4 w-4" /> Apply Credit Memo
                                        </DropdownMenuItem>
                                    )}
                                    <DropdownMenuItem onClick={() => handlePostToJournal(row)}>
                                        <BookOpen className="mr-2 h-4 w-4" /> Post to Journal
                                    </DropdownMenuItem>
                                </RowActionMenuItems>
                            );
                        }}
                    />
                ) : (
                    <div className="h-full flex flex-col md:flex-row divide-y md:divide-y-0 md:divide-x divide-border">
                        {/* Summary List */}
                        <div className="w-full md:w-80 flex-shrink-0 bg-card overflow-y-auto">
                            {filteredData.map(inv => (
                                <button
                                    key={inv['Inv No']}
                                    onClick={() => handleNavigation({ view: 'invoices', filter: navigation.filter, action: 'view', id: inv['Inv No'] })}
                                    className={`w-full text-left p-4 border-b hover:bg-muted transition-colors ${selectedInvoiceId === inv['Inv No'] ? 'bg-primary/10 border-r-4 border-r-primary' : 'border-border'}`}
                                >
                                    <div className="flex justify-between items-start mb-1">
                                        <span className="font-bold text-foreground">{inv['Inv No']}</span>
                                        <StatusBadge status={inv.Status} />
                                    </div>
                                    <div className="text-sm font-medium text-foreground/80 truncate">{inv['Company Name']}</div>
                                    <div className="text-xs text-muted-foreground mt-1">{inv['Inv Date']}</div>
                                    <div className="text-sm font-bold text-primary mt-2">{formatCurrencySmartly(inv.Amount, inv.Currency)}</div>
                                </button>
                            ))}
                            {filteredData.length === 0 && <div className="p-8 text-center text-muted-foreground">No invoices found</div>}
                        </div>

                        {/* Detail Content */}
                        <div className="flex-1 overflow-y-auto p-4 md:p-8">
                            {selectedInvoiceId ? (
                                (() => {
                                    const selectedInv = invoices.find(i => i['Inv No'] === selectedInvoiceId);
                                    if (!selectedInv) return null;
                                    return (
                                        <div className="max-w-4xl mx-auto space-y-6">
                                            <div className="bg-card rounded-xl shadow-sm border border-border overflow-hidden">
                                                <div className="px-6 py-4 bg-muted border-b border-border flex justify-between items-center">
                                                    <h2 className="text-lg font-bold text-foreground">Invoice Details</h2>
                                                    <div className="flex items-center gap-4">
                                                        <button
                                                            onClick={() => handleEditInvoice(selectedInv)}
                                                            className="flex items-center gap-2 text-primary font-semibold hover:underline"
                                                        >
                                                            <Pencil size={16} /> Edit
                                                        </button>
                                                        <button
                                                            onClick={() => handleDeleteRequest(selectedInv)}
                                                            className="flex items-center gap-2 text-rose-500 font-semibold hover:underline"
                                                        >
                                                            {selectedInv['Status'] === 'Draft' ? <Trash2 size={16} /> : <Ban size={16} />} {selectedInv['Status'] === 'Draft' ? 'Delete draft' : 'Void'}
                                                        </button>
                                                    </div>
                                                </div>
                                                <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-8">
                                                    <div className="space-y-4">
                                                        <div>
                                                            <label className="text-xs font-bold text-muted-foreground/60 uppercase tracking-wider">Invoice Info</label>
                                                            <div className="mt-1 grid grid-cols-2 gap-4">
                                                                <div>
                                                                    <p className="text-xs text-muted-foreground">Invoice No.</p>
                                                                    <p className="font-bold text-foreground">{selectedInv['Inv No']}</p>
                                                                </div>
                                                                <div>
                                                                    <p className="text-xs text-muted-foreground">Date</p>
                                                                    <p className="font-semibold text-foreground/80">{selectedInv['Inv Date']}</p>
                                                                </div>
                                                                <div>
                                                                    <p className="text-xs text-muted-foreground">SO Ref</p>
                                                                    <p className="font-medium text-foreground/80">{selectedInv['SO No'] || '—'}</p>
                                                                </div>
                                                                <div>
                                                                    <p className="text-xs text-muted-foreground">Taxable</p>
                                                                    <p className="font-medium text-foreground/80">
                                                                        {selectedInv['Taxable'] === 'Yes' ? 'VAT' : selectedInv['Taxable'] === 'No' ? 'NON-VAT' : selectedInv['Taxable'] || '—'}
                                                                    </p>
                                                                </div>
                                                            </div>
                                                        </div>
                                                        <div>
                                                            <label className="text-xs font-bold text-muted-foreground/60 uppercase tracking-wider">Financials</label>
                                                            <div className="mt-1">
                                                                <p className="text-xs text-muted-foreground">Total Amount</p>
                                                                <p className="text-2xl font-bold text-primary">{formatCurrencySmartly(selectedInv.Amount, selectedInv.Currency)}</p>
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <div className="space-y-4">
                                                        <div>
                                                            <label className="text-xs font-bold text-muted-foreground/60 uppercase tracking-wider">Customer</label>
                                                            <p className="mt-1 font-bold text-foreground text-lg leading-tight">{selectedInv['Company Name']}</p>
                                                            <p className="text-sm text-muted-foreground mt-1">{selectedInv['Company Address']}</p>
                                                            {selectedInv['Tin No'] && <p className="text-xs text-muted-foreground mt-1">TIN: {selectedInv['Tin No']}</p>}
                                                        </div>
                                                        <div>
                                                            <label className="text-xs font-bold text-muted-foreground/60 uppercase tracking-wider">Contact</label>
                                                            <div className="mt-1 space-y-1">
                                                                <p className="text-sm font-semibold text-foreground/80">{selectedInv['Contact Name']}</p>
                                                                <p className="text-sm text-muted-foreground">{formatPhone(selectedInv['Phone Number'])}</p>
                                                                <p className="text-sm text-muted-foreground">{selectedInv['Email']}</p>
                                                            </div>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>

                                            {selectedInv['Attachment'] && (
                                                <div className="bg-card rounded-xl shadow-sm border border-border p-6">
                                                    <h3 className="font-bold text-foreground mb-4 flex items-center gap-2">
                                                        <FileText size={18} className="text-primary" />
                                                        Attachment
                                                    </h3>
                                                    <a
                                                        href={selectedInv['Attachment']}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="inline-flex items-center gap-2 px-4 py-2 bg-primary/10 text-primary border border-primary/20 rounded-lg hover:bg-primary/20 transition-colors font-semibold"
                                                    >
                                                        View Document
                                                    </a>
                                                </div>
                                            )}
                                        </div>
                                    );
                                })()
                            ) : (
                                <div className="h-full flex flex-col items-center justify-center text-muted-foreground/30">
                                    <FileText size={48} className="mb-4 opacity-20" />
                                    <p className="text-lg">Select an invoice to view details</p>
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </div>
            <StatusFilterBar
                options={[
                    { value: 'Processing', label: 'Processing' },
                    { value: 'Completed', label: 'Completed' },
                    { value: 'Overdue', label: 'Overdue', count: overdueCount > 0 ? overdueCount : undefined },
                ]}
                active={statusFilter}
                onChange={setStatusFilter}
                summary={`${filteredData.length} records`}
            />
            <ConfirmationModal
                isOpen={!!invoiceToDelete}
                onClose={() => setInvoiceToDelete(null)}
                onConfirm={handleConfirmDelete}
                title={invoiceToDelete && invoiceToDelete['Status'] !== 'Draft' ? 'Void Invoice' : 'Delete Draft Invoice'}
                confirmText={invoiceToDelete && invoiceToDelete['Status'] !== 'Draft' ? 'Void' : 'Delete'}
                variant="danger"
            >
                {invoiceToDelete && invoiceToDelete['Status'] !== 'Draft'
                    ? <>Void invoice {invoiceToDelete?.['Inv No']}? This reverses its journal entry and returns its stock/serials to inventory. The invoice is kept and marked <strong>Cancelled</strong> so its number stays in sequence — it is not deleted.</>
                    : <>Delete draft invoice {invoiceToDelete?.['Inv No']}? This action cannot be undone.</>}
            </ConfirmationModal>

            <ConfirmationModal
                isOpen={!!financeTarget}
                onClose={() => !isFinalizing && setFinanceTarget(null)}
                onConfirm={handleConfirmFinalize}
                title="Issue Final Invoice"
                confirmText={isFinalizing ? 'Issuing…' : 'Issue Final Invoice'}
                variant="warning"
            >
                {financeTarget && (() => {
                    const grand = Number(financeTarget['Amount']) || 0;
                    const dep = Number(financeTarget['Deposit']) || 0;
                    return <>Goods have arrived for deposit invoice <strong>{financeTarget['Inv No']}</strong>. This issues a <strong>new final invoice</strong> (next number in the series) for the full <strong>{grand.toLocaleString()}</strong>: it recognizes revenue + COGS, relieves inventory, marks serials Sold, and applies the <strong>{dep.toLocaleString()}</strong> deposit — customer balance due <strong>{(grand - dep).toLocaleString()}</strong>. {financeTarget['Taxable'] === 'VAT' && <>VAT already declared on the deposit is not declared again. </>}The deposit invoice stays as-is and drops out of open A/R.</>;
                })()}
            </ConfirmationModal>

            {paymentTarget && (
                <QuickPaymentModal
                    ar={paymentTarget}
                    onClose={() => setPaymentTarget(null)}
                />
            )}

            {creditTarget && (
                <ApplyCreditModal
                    ar={creditTarget}
                    onClose={() => setCreditTarget(null)}
                />
            )}
        </div>
    );
};

export default InvoiceDashboard;
