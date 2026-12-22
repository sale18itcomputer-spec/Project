'use client';

import React, { useState, useMemo, useEffect } from 'react';
import { PurchaseOrder } from "../../../types";
import { useData } from "../../../contexts/DataContext";
import DataTable, { ColumnDef, CellWrapStyle } from "../../common/DataTable";
import { calcDueDate, formatDisplayDate, formatToInputDate, toYmd } from "../../../utils/time";
import { useWindowManager } from "../../../contexts/WindowManagerContext";
import PurchaseOrderWindowContent from "../../windows/content/PurchaseOrderWindowContent";
import { formatCurrencySmartly } from "../../../utils/formatters";
import { ClipboardList, Pencil, Plus, Trash2, Copy, Loader2, Warehouse } from 'lucide-react';
import { DataTableColumnToggle } from "../../common/DataTableColumnToggle";
import { useToast } from "../../../contexts/ToastContext";
import { useAuth } from "../../../contexts/AuthContext";
import { supabase } from "../../../lib/supabase";
import { savePurchaseOrder } from "../../../services/purchaseOrder";
import { newTicket } from "../../../services/saveAll";
import ConfirmationModal from "../../modals/ConfirmationModal";
import { StatusBadge } from "../../ui/status-badge";
import { billState, duplicateOrder, purchaseOrderProblem, OrderBill } from "../../../lib/purchaseOrderRules";
import { localStorageGet, localStorageSet } from '../../../utils/storage';
import { PermissionGate } from '../../common/PermissionGate';
import RowActionMenuItems from "../../common/RowActionMenuItems";
import { DropdownMenuItem } from "../../ui/dropdown-menu";
import DashboardHeader from "../../common/DashboardHeader";
import SearchInput from "../../common/SearchInput";
import CellWrapToggle from "../../common/CellWrapToggle";
import ErrorState from "../../common/ErrorState";
import IconButton from "../../ui/icon-button";
import { Button } from "../../ui/button";
import { usePermissions } from "../../../hooks/usePermissions";
import { useDebouncedValue } from "../../../hooks/useDebouncedValue";

const PURCHASE_ORDER_COLUMNS_VISIBILITY_KEY = 'limperial-purchase-order-columns-visibility-v2';

type PurchaseOrderRow = PurchaseOrder & { bill_state: string };

const PurchaseOrderDashboard: React.FC<{ initialPayload?: any }> = () => {
    const { purchaseOrders, setPurchaseOrders, pricelist, vendorPricelist, loading, error } = useData();
    const [searchQuery, setSearchQuery] = useState('');
    const debouncedSearch = useDebouncedValue(searchQuery);
    const { openWindow } = useWindowManager();
    const { addToast } = useToast();
    const [cellWrapStyle, setCellWrapStyle] = useState<CellWrapStyle>('nowrap');
    const [poToDelete, setPoToDelete] = useState<PurchaseOrder | null>(null);
    const [isDuplicating, setIsDuplicating] = useState(false);
    const { currentUser } = useAuth();
    const { can, canView } = usePermissions();
    const canCreate = can('purchase_orders', 'create');
    const canEdit = can('purchase_orders', 'edit');
    const canDelete = can('purchase_orders', 'delete');

    const openPOWindow = (poId: string | null, initialData?: Partial<PurchaseOrder>, copyOf = '') => {
        // One window per copied order, or a second copy would get the first one's vendor.
        const id = poId ? `po-${poId}` : (initialData ? `po-duplicate-${copyOf}` : 'po-new');
        openWindow({
            id,
            title: poId ? 'Edit Purchase Order' : 'New Purchase Order',
            content: <PurchaseOrderWindowContent windowId={id} poId={poId} initialData={initialData} />,
            draggable: true,
            initialWidth: 1100,
            initialHeight: 750,
            minWidth: 850,
            minHeight: 550,
        });
    };

    const fetchPOItems = async (poId: string) => {
        const { data, error } = await supabase
            .from('purchase_order_items')
            .select('*')
            .eq('po_id', poId)
            .order('line_number', { ascending: true });
        if (error) throw error;
        return data;
    };

    const handleDuplicatePO = async (po: PurchaseOrder) => {
        setIsDuplicating(true);
        try {
            const copy = duplicateOrder(po, await fetchPOItems(po.id!), toYmd(new Date()));
            sessionStorage.setItem('duplicate_purchase_order_items', JSON.stringify(copy.items));
            openPOWindow(null, copy.header, po.id);
            addToast('Duplicating purchase order...', 'info');
        } catch (err: any) {
            addToast(`Failed to duplicate: ${err.message}`, 'error');
        } finally {
            setIsDuplicating(false);
        }
    };

    const handleNewPO = () => openPOWindow(null);

    const handleEditPO = (po: PurchaseOrder) => openPOWindow(po.id!);

    const handleDeleteRequest = (po: PurchaseOrder) => {
        setPoToDelete(po);
    };

    const handleConfirmDelete = async () => {
        if (!poToDelete) return;

        const poId = poToDelete.id;
        try {
            // Its stock and bill would stay behind without the order they came from.
            const [{ count: lots }, { count: bills }] = await Promise.all([
                supabase.from('inventory').select('id', { count: 'exact', head: true }).eq('po_id', poId),
                supabase.from('bills').select('id', { count: 'exact', head: true }).eq('po_reference', poToDelete.po_number),
            ]);
            if (lots !== 0 || bills !== 0) {
                addToast(`${poToDelete.po_number} has stock or a bill and cannot be deleted.`, 'error');
                return;
            }
            const { error } = await supabase
                .from('purchase_orders')
                .delete()
                .eq('id', poId);

            if (error) throw error;

            addToast('Purchase Order deleted!', 'success');
            setPurchaseOrders(current => current ? current.filter(p => p.id !== poId) : null);
            setPoToDelete(null);
        } catch (err: any) {
            addToast('Failed to delete purchase order.', 'error');
            console.error(err);
        }
    };

    // ── Convert PO → Inventory ────────────────────────────────────────────────
    const [convertingId, setConvertingId] = useState<string | null>(null);

    const handleConvertToInventory = async (po: PurchaseOrder) => {
        if (!po.id) return;
        const problem = purchaseOrderProblem(po, po.status);
        if (problem) { addToast(`${po.po_number}: ${problem}`, 'error'); return; }
        setConvertingId(po.id);
        try {
            // Fetch line items for this PO
            const { data: items, error: itemsErr } = await supabase
                .from('purchase_order_items')
                .select('*')
                .eq('po_id', po.id)
                .order('line_number', { ascending: true });

            if (itemsErr) throw itemsErr;
            if (!items || items.length === 0) {
                addToast('No line items found on this PO.', 'error');
                return;
            }

            // The goods and, when it is not booked yet, the supplier's bill are saved together.
            const { count } = await supabase.from('inventory').select('id', { count: 'exact', head: true }).eq('po_id', po.id);
            if (count) { addToast(`${po.po_number} is already in Inventory.`, 'info'); return; }
            const { data: bills } = await supabase.from('bills').select('bill_number, status').eq('po_reference', po.po_number);
            const saved = await savePurchaseOrder({
                ticket: newTicket(), po: { ...po, status: 'Completed' }, items, pricelist, vendorPricelist,
                createdBy: currentUser?.Name ?? 'System', addToStock: true,
                bill: bills?.some(b => b.status !== 'draft') ? null : { date: formatToInputDate(po.order_date), dueDate: calcDueDate(formatToInputDate(po.order_date), po.payment_term) },
            });
            addToast(saved.stockLines
                ? `${saved.stockLines} item(s) from ${po.po_number} added to Inventory${saved.billNo ? `, ${saved.billNo} booked` : ''}`
                : 'No line items with quantity > 0 found on this PO.', saved.stockLines ? 'success' : 'error');
            setPurchaseOrders(current => current?.map(x => x.id === po.id ? { ...x, status: 'Completed' } : x) ?? null);
        } catch (err: any) {
            addToast(`Failed to convert to inventory: ${err.message}`, 'error');
        } finally {
            setConvertingId(null);
        }
    };

    // ── What the list shows beside the order itself ───────────────────────────
    const [bills, setBills] = useState<Map<string, OrderBill> | null>(null);
    const [goods, setGoods] = useState<Map<string, string> | null>(null);
    useEffect(() => {
        let alive = true;
        supabase.from('bills').select('po_reference, bill_number, status, due_date').neq('po_reference', '').then(({ data, error: failed }) => {
            if (!alive || failed) return;
            const byOrder = new Map<string, OrderBill>();
            // A draft never hides a bill that is booked.
            for (const b of data ?? []) if (b.po_reference && (byOrder.get(b.po_reference)?.status ?? 'draft') === 'draft') byOrder.set(b.po_reference, b);
            setBills(byOrder);
        });
        // The goods of each order that are in Inventory, as text to search in.
        (async () => {
            const text = new Map<string, string>();
            for (let from = 0; ; from += 1000) {
                const { data, error: failed } = await supabase.from('inventory').select('id, po_id, code, brand, model_name, serial_number').not('po_id', 'is', null).order('id').range(from, from + 999);
                if (!alive || failed) return;
                for (const i of data ?? []) text.set(i.po_id, `${text.get(i.po_id) ?? ''} ${i.code ?? ''} ${i.brand ?? ''} ${i.model_name ?? ''} ${i.serial_number ?? ''}`.toLowerCase());
                if ((data ?? []).length < 1000) break;
            }
            setGoods(text);
        })();
        return () => { alive = false; };
    }, [purchaseOrders]);

    const canConvert = (po: PurchaseOrder) => canEdit && !!goods && (po.status === 'Approved' || po.status === 'Completed') && !goods.has(po.id!);

    /** The order as it is stored, without the fields that were added for the list. */
    const stored = (row: PurchaseOrder) => purchaseOrders?.find(p => p.id === row.id) ?? row;

    const filteredData = useMemo<PurchaseOrderRow[]>(() => {
        const today = toYmd(new Date());
        const rows = (purchaseOrders || []).map(po => ({ ...po, bill_state: bills ? billState(po, bills.get(po.po_number), today) : '' }));
        const q = debouncedSearch.trim().toLowerCase();
        if (!q) return rows;
        return rows.filter(po =>
            [po.po_number, po.vendor_name, po.created_by, po.payment_term, po.tax_type, po.status, po.bill_state, bills?.get(po.po_number)?.bill_number, po.remarks]
                .some(v => String(v ?? '').toLowerCase().includes(q)) || !!goods?.get(po.id!)?.includes(q)
        );
    }, [purchaseOrders, debouncedSearch, bills, goods]);

    const allColumns = useMemo<ColumnDef<PurchaseOrderRow>[]>(() => [
        { accessorKey: 'po_number', header: 'PO No', isSortable: true, cell: (value: string) => <span className="font-semibold text-foreground">{value}</span> },
        { accessorKey: 'order_date', header: 'Order Date', isSortable: true, cell: (value: string) => formatDisplayDate(value) },
        { accessorKey: 'delivery_date', header: 'Delivery Date', isSortable: true, cell: (value: string) => formatDisplayDate(value) },
        { accessorKey: 'vendor_name', header: 'Vendor', isSortable: true, cell: (value: string) => <span className="font-medium text-foreground">{value}</span> },
        { accessorKey: 'grand_total', header: 'Amount', isSortable: true, cell: (value: number, row) => <span className="font-semibold text-foreground">{formatCurrencySmartly(value, row.currency)}</span> },
        { accessorKey: 'tax_type', header: 'Tax Type', isSortable: true },
        { accessorKey: 'payment_term', header: 'Payment Term', isSortable: true },
        { accessorKey: 'status', header: 'Status', isSortable: true, cell: (value: string) => <StatusBadge status={value} /> },
        { accessorKey: 'bill_state', header: 'Bill', isSortable: true, cell: (value: string) => <StatusBadge status={value} /> },
        { accessorKey: 'created_by', header: 'Created By', isSortable: true },
    ], []);

    const [visibleColumns, setVisibleColumns] = useState<Set<string>>(() => {
        try {
            const saved = localStorageGet(PURCHASE_ORDER_COLUMNS_VISIBILITY_KEY);
            if (saved) return new Set(JSON.parse(saved));
        } catch { }
        return new Set(allColumns.map(c => c.accessorKey as string).filter(Boolean));
    });

    const handleColumnToggle = (columnKey: string) => {
        setVisibleColumns(prev => {
            const newSet = new Set(prev);
            if (newSet.has(columnKey)) {
                if (newSet.size > 1) newSet.delete(columnKey);
            } else {
                newSet.add(columnKey);
            }
            localStorageSet(PURCHASE_ORDER_COLUMNS_VISIBILITY_KEY, JSON.stringify(Array.from(newSet)));
            return newSet;
        });
    };

    const displayedColumns = useMemo(() => {
        return allColumns.filter(c => c.accessorKey && visibleColumns.has(c.accessorKey as string));
    }, [allColumns, visibleColumns]);

    if (!canView('purchase_orders')) {
        return (
            <div className="h-full flex flex-col items-center justify-center p-8 text-center text-muted-foreground">
                <ClipboardList className="w-16 h-16 text-muted-foreground/30 mb-4" />
                <h2 className="text-xl font-bold mb-2 text-foreground">Access Restricted</h2>
                <p className="max-w-md">You don't have permission to view Purchase Orders.</p>
            </div>
        );
    }

    if (error) {
        return <ErrorState title="Could not load purchase orders" message={error} />;
    }

    return (
        <div className="h-full flex flex-col">
            <DashboardHeader
                title="Purchase Orders"
                icon={<ClipboardList />}
                subtitle={`${filteredData.length} items`}
            >
                <SearchInput
                    value={searchQuery}
                    onValueChange={setSearchQuery}
                    placeholder="Search PO, vendor, item, serial..."
                    label="Search purchase orders"
                />

                <CellWrapToggle value={cellWrapStyle} onChange={setCellWrapStyle} />

                <DataTableColumnToggle allColumns={allColumns} visibleColumns={visibleColumns} onColumnToggle={handleColumnToggle} />

                <PermissionGate module="purchase_orders" action="create">
                  <Button onClick={handleNewPO} aria-label="New purchase order">
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    <span className="hidden sm:inline">New PO</span>
                  </Button>
                </PermissionGate>
            </DashboardHeader>

            <div className="flex-1 overflow-hidden p-4">
                <DataTable<PurchaseOrderRow>
                    tableId="purchase-order-table"
                    data={filteredData}
                    columns={displayedColumns}
                    loading={loading}
                    onRowClick={handleEditPO}
                    initialSort={{ key: 'order_date', direction: 'descending' }}
                    cellWrapStyle={cellWrapStyle}
                    mobilePrimaryColumns={['po_number', 'vendor_name', 'grand_total', 'status']}
                    emptyState={{
                        title: debouncedSearch ? 'No purchase order matches' : 'No purchase orders yet',
                        description: debouncedSearch ? 'Try a PO number, vendor, item or serial number.' : 'Purchase orders you raise will appear here.',
                    }}
                    renderRowActions={(row) => (
                        <div className="flex items-center gap-1">
                            {/* Only while its goods are not in Inventory yet */}
                            {canConvert(row) && (
                                <IconButton
                                    label="Convert to Inventory"
                                    onClick={(e) => { e.stopPropagation(); handleConvertToInventory(stored(row)); }}
                                    disabled={convertingId === row.id}
                                >
                                    {convertingId === row.id
                                        ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                                        : <Warehouse size={16} aria-hidden="true" />}
                                </IconButton>
                            )}
                            <IconButton
                                label={canEdit ? 'Edit purchase order' : 'View purchase order'}
                                tone="primary"
                                onClick={(e) => { e.stopPropagation(); handleEditPO(row); }}
                            >
                                <Pencil size={16} aria-hidden="true" />
                            </IconButton>
                            {canCreate && <IconButton
                                label="Duplicate purchase order"
                                onClick={(e) => { e.stopPropagation(); handleDuplicatePO(stored(row)); }}
                                disabled={isDuplicating}
                            >
                                {isDuplicating ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                            </IconButton>}
                            {canDelete && <IconButton
                                label="Delete purchase order"
                                tone="danger"
                                onClick={(e) => { e.stopPropagation(); handleDeleteRequest(row); }}
                            >
                                <Trash2 size={16} aria-hidden="true" />
                            </IconButton>}
                        </div>
                    )}
                    renderRowContextMenu={(row) => (
                        <RowActionMenuItems
                            onOpenWindow={() => openPOWindow(row.id!)}
                            onEdit={canEdit ? () => handleEditPO(row) : undefined}
                            onDelete={canDelete ? () => handleDeleteRequest(row) : undefined}
                        >
                            {canConvert(row) && (
                                <DropdownMenuItem disabled={convertingId === row.id} onClick={() => handleConvertToInventory(stored(row))}>
                                    <Warehouse className="mr-2 h-4 w-4" /> Convert to Inventory
                                </DropdownMenuItem>
                            )}
                            {canCreate && <DropdownMenuItem disabled={isDuplicating} onClick={() => handleDuplicatePO(stored(row))}>
                                <Copy className="mr-2 h-4 w-4" /> Duplicate
                            </DropdownMenuItem>}
                        </RowActionMenuItems>
                    )}
                />
            </div>

            <ConfirmationModal
                isOpen={!!poToDelete}
                onClose={() => setPoToDelete(null)}
                onConfirm={handleConfirmDelete}
                title="Delete Purchase Order"
                variant="danger"
            >
                Are you sure you want to delete PO "{poToDelete?.po_number}"? This cannot be undone.
            </ConfirmationModal>
        </div>
    );
};

export default PurchaseOrderDashboard;

