import { statusLabel } from '../lib/statusTones';
import { formatToInputDate, toYmd } from './time';

/** What a table cell becomes in Excel: real dates, and the same words as on the page. */
export function exportCell(header: string, value: unknown): unknown {
    const ymd = value instanceof Date ? (isNaN(value.getTime()) ? '' : toYmd(value))
        : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}.*)?$/.test(value) ? formatToInputDate(value) : '';
    if (ymd) return new Date(`${ymd}T00:00:00Z`); // Excel files hold dates in UTC
    if (header === 'Status' && typeof value === 'string') return statusLabel(value);
    if (header === 'Tax Type' && (value === 'Yes' || value === 'No')) return value === 'Yes' ? 'VAT' : 'NON-VAT';
    return value;
}
