/**
 * All-or-nothing saves. Collect every step of one business action and send them together: the
 * database saves all of them or none (see supabase/migrations/20261221_purchases_and_credit_notes.sql).
 */
import { supabase } from '../lib/supabase';
import { broadcastDataChange } from '../lib/dataSync';
import { withTimeout } from '../utils/promise';

type Row = Record<string, any>;
export type SaveStep =
    /** Take the next number of a series. Later steps write it as {{as}}. */
    | { do: 'number'; prefix: string; as: string; digits?: number }
    | { do: 'insert'; table: string; row: Row; as?: string }
    /** `match` must still describe the row as the app saw it. `rows: null` = any number of rows. */
    | { do: 'update'; table: string; match: Row; set: Row; rows?: number | null; message?: string; as?: string }
    /** Lines of a purchase order or bill only. */
    | { do: 'delete'; table: 'purchase_order_items' | 'bill_lines'; match: Row; rows?: number | null }
    /**
     * A journal entry. Its number is given by the database; later steps write its id as {{as_id}}.
     * `replace` fills in again an entry that was unposted for correction.
     */
    | { do: 'entry'; header: Row; lines: { account_number: string; description: string; debit: number; credit: number }[]; as?: string; replace?: boolean }
    | { do: 'not_overpaid'; table: string; inv_no: string }
    | { do: 'credit_left'; table: string; memo: string; total: number };

export interface SaveResult {
    numbers: Record<string, string>;
    rows: Record<string, Row>;
    /** True when this ticket had been saved already and nothing was written now. */
    repeated: boolean;
}

/** One ticket per business action. Keep it until the action succeeds, also when the user presses Save again. */
export const newTicket = (): string => crypto.randomUUID();

/** A short code for the content of a form, to tell "pressed Save again" from "changed, then saved". */
export function fingerprint(value: unknown): string {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (const ch of JSON.stringify(value) ?? '') {
        const n = ch.codePointAt(0)!;
        a = Math.imul(a ^ n, 2654435761);
        b = Math.imul(b ^ n, 1597334677);
    }
    return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

const TIMEOUT_MS = 30_000;
/** The database always gives its refusals a code. Anything else means the answer got lost on the way. */
const isConnectionProblem = (error: { code?: string }) => !error.code;

/**
 * Saves all steps, or none. If the answer gets lost, the same ticket is sent once more: the
 * database then either saves it or reports what it saved the first time.
 *
 * `about` names what is being saved (invoice, amount, date). The same ticket with another `about` is
 * refused: the first save went through and the form was changed afterwards.
 */
export async function saveAll(ticket: string, about: string, steps: SaveStep[], changed: string[] = []): Promise<SaveResult> {
    for (let attempt = 1; ; attempt++) {
        let error: { message: string; code?: string } | null = null;
        try {
            const answer = await withTimeout(
                Promise.resolve(supabase.rpc('save_all', { p_key: ticket, p_about: about, p_steps: steps })),
                TIMEOUT_MS, 'The save timed out');
            if (!answer.error) {
                changed.forEach(broadcastDataChange);
                return answer.data as SaveResult;
            }
            error = answer.error;
        } catch (e: any) {
            error = { message: e?.message || 'The save failed' };
        }
        if (!isConnectionProblem(error)) throw new Error(error.message); // the database refused it: nothing was saved
        if (attempt === 2) throw new Error('No connection to the server. Press Save again when it is back: it cannot be saved twice.');
        await new Promise(resolve => setTimeout(resolve, 1500));
    }
}
