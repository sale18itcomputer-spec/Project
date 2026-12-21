'use client';

import React from 'react';
import { Info, Maximize2, Pencil, Ban, Trash2 } from 'lucide-react';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu';

interface RowActionMenuItemsProps {
    onOpenWindow?: () => void;
    onView?: () => void;
    onEdit?: () => void;
    onDelete?: () => void;
    /** What the last item is called, when it does not delete (e.g. "Void"). */
    deleteLabel?: string;
    /** Dashboard-specific items rendered between Edit and Delete. */
    children?: React.ReactNode;
}

/**
 * Standard body for a DataTable row context menu: Open in Window / View / Edit / [extras] /
 * Delete. Omit a handler to hide its item, e.g. when the action is not
 * permitted for the current user or not supported by the dashboard.
 */
export default function RowActionMenuItems({ onOpenWindow, onView, onEdit, onDelete, deleteLabel = 'Delete', children }: RowActionMenuItemsProps) {
    return (
        <>
            {onOpenWindow && (
                <DropdownMenuItem onClick={onOpenWindow}>
                    <Maximize2 className="mr-2 h-4 w-4" /> Open in Window
                </DropdownMenuItem>
            )}
            {onView && (
                <DropdownMenuItem onClick={onView}>
                    <Info className="mr-2 h-4 w-4" /> View
                </DropdownMenuItem>
            )}
            {onEdit && (
                <DropdownMenuItem onClick={onEdit}>
                    <Pencil className="mr-2 h-4 w-4" /> Edit
                </DropdownMenuItem>
            )}
            {children}
            {onDelete && (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={onDelete} className="text-destructive focus:text-destructive focus:bg-destructive/10">
                        {deleteLabel === 'Void' ? <Ban className="mr-2 h-4 w-4" /> : <Trash2 className="mr-2 h-4 w-4" />} {deleteLabel}
                    </DropdownMenuItem>
                </>
            )}
        </>
    );
}
