/**
 * Taking units out of stock, and putting them back.
 *
 * One sale can need units from several purchases ("lots"), each with its own cost. The rule, for
 * every screen: a unit with a serial number comes from the purchase that serial arrived in; the
 * rest comes from the oldest purchase onward.
 */
import { supabase } from '../lib/supabase';

export interface StockLot {
    id: string;
    code?: string | null;
    model_name?: string | null;
    qty: number | string;
    unit_price?: number | string | null;
    brand?: string | null;
    warranty_months?: number | null;
}

/** Units taken from (or returned to) one purchase. */
export interface StockTake { lotId: string; qty: number; unitCost: number; brand: string | null; warrantyMonths: number | null }

const num = (v: unknown) => Number(v) || 0;
const takeOf = (lot: StockLot, qty: number): StockTake => ({
    lotId: lot.id, qty, unitCost: num(lot.unit_price), brand: lot.brand?.trim() || null, warrantyMonths: lot.warranty_months ?? null,
});

/**
 * Spreads `qty` over the lots, which must be in the order to use them. `wanted` says how many units
 * must come from a particular lot (its serials). `short` is what could not be covered.
 */
export function allocate(lots: StockLot[], qty: number, wanted: Map<string, number> = new Map()): { takes: StockTake[]; short: number } {
    const taken = new Map<string, number>();
    let left = qty;
    const take = (lot: StockLot, most: number) => {
        const n = Math.min(left, most, num(lot.qty) - (taken.get(lot.id) ?? 0));
        if (n > 0) { taken.set(lot.id, (taken.get(lot.id) ?? 0) + n); left -= n; }
    };
    for (const lot of lots) take(lot, wanted.get(lot.id) ?? 0);
    for (const lot of lots) take(lot, left);
    return { takes: lots.filter(l => taken.has(l.id)).map(l => takeOf(l, taken.get(l.id)!)), short: left };
}

const LOT_COLUMNS = 'id, code, model_name, qty, unit_price, brand, warranty_months';

/** Purchases with units on hand, oldest first. A model name is only used when the code finds nothing. */
export async function lotsOnHand(code?: string, model?: string, taxFilter?: string | null): Promise<StockLot[]> {
    const query = () => {
        const q = supabase.from('inventory').select(LOT_COLUMNS).eq('status', 'In Stock').gt('qty', 0);
        return taxFilter ? q.or(taxFilter) : q;
    };
    const read = async (q: any): Promise<StockLot[]> => {
        const { data, error } = await q.order('created_at', { ascending: true });
        if (error) throw new Error(`Could not read stock: ${error.message}`);
        return data ?? [];
    };
    const byCode = code ? await read(query().eq('code', code)) : [];
    if (byCode.length || !model) return byCode;
    // A name can match more than one product. Stay with the first one it finds.
    const byName = await read(query().ilike('model_name', `%${model}%`));
    return byName.filter(l => l.code === byName[0].code);
}

/** serial number -> the purchase it belongs to */
export async function lotsOfSerials(serials: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (let i = 0; i < serials.length; i += 150) {
        const { data, error } = await supabase.from('serial_numbers').select('serial_number, inventory_id').in('serial_number', serials.slice(i, i + 150));
        if (error) throw new Error(`Could not read serial numbers: ${error.message}`);
        for (const s of data ?? []) if (s.inventory_id) found.set(s.serial_number, s.inventory_id);
    }
    return found;
}

/** For each item code, the serial numbers that can be sold now. Codes without serials give an empty list. */
export async function serialsOnSale(codes: string[]): Promise<Record<string, string[]>> {
    const { data: lots, error } = await supabase.from('inventory').select('id, code').in('code', codes).eq('status', 'In Stock').gt('qty', 0);
    if (error) throw new Error(`Could not read stock: ${error.message}`);
    const result: Record<string, string[]> = Object.fromEntries(codes.map(c => [c, []]));
    if (!lots?.length) return result;
    const { data: serials, error: serialError } = await supabase.from('serial_numbers').select('serial_number, inventory_id').in('inventory_id', lots.map(l => l.id)).eq('stock_status', 'In Stock');
    if (serialError) throw new Error(`Could not read serial numbers: ${serialError.message}`);
    for (const s of serials ?? []) result[lots.find(l => l.id === s.inventory_id)!.code].push(s.serial_number);
    return result;
}

export const countByLot = (lotIds: Iterable<string>) => {
    const counts = new Map<string, number>();
    for (const id of lotIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
};

/** Writes a new quantity only if nobody changed it since it was read. */
async function setQty(lot: StockLot, qty: number): Promise<boolean> {
    const { data, error } = await supabase.from('inventory')
        .update({ qty, status: qty > 0 ? 'In Stock' : 'Out of Stock' })
        .eq('id', lot.id).eq('qty', lot.qty).select('id');
    if (error) throw new Error(`Could not update stock: ${error.message}`);
    return !!data?.length;
}

async function logMoves(docNo: string, moves: StockTake[], sign: 1 | -1, by?: string): Promise<void> {
    if (!moves.length) return;
    const { error } = await supabase.from('stock_moves')
        .insert(moves.map(m => ({ doc_no: docNo, inventory_id: m.lotId, qty: sign * m.qty, unit_price: m.unitCost, by_user: by ?? null })));
    if (error) console.error('[stock] the movement was not recorded:', error.message);
}

const merge = (moves: StockTake[]): StockTake[] => {
    const byLot = new Map<string, StockTake>();
    for (const m of moves) {
        const seen = byLot.get(m.lotId);
        if (seen) seen.qty += m.qty; else byLot.set(m.lotId, { ...m });
    }
    return [...byLot.values()];
};

/** Which purchase each serial is booked under: its own, and serials not on file in the units left over. */
export function placeSerials(serials: string[], own: Map<string, string>, takes: StockTake[]): Map<string, string> {
    const room = new Map(takes.map(t => [t.lotId, t.qty]));
    const placed = new Map<string, string>();
    const place = (sn: string, lotId?: string) => {
        if (!lotId || !((room.get(lotId) ?? 0) > 0)) return false;
        room.set(lotId, room.get(lotId)! - 1);
        placed.set(sn, lotId);
        return true;
    };
    const left = serials.filter(sn => !place(sn, own.get(sn)));
    for (const sn of left) place(sn, takes.find(t => (room.get(t.lotId) ?? 0) > 0)?.lotId);
    return placed;
}

export interface TakenStock {
    takes: StockTake[];
    /** Units that are not in stock (only possible for a deposit invoice issued ahead of its goods). */
    short: number;
    /** The purchase behind each serial number. */
    lotOfSerial: Map<string, string>;
}

export async function takeStock(p: {
    docNo: string; code?: string; model?: string; qty: number; serials?: string[];
    /** PostgREST `or` filter for the stock this document may use. */
    taxFilter?: string | null; by?: string;
}): Promise<TakenStock> {
    const serials = p.serials ?? [];
    const own = serials.length ? await lotsOfSerials(serials) : new Map<string, string>();
    const wanted = countByLot(own.values());
    const done: StockTake[] = [];
    let left = p.qty, { code, model } = p;
    for (let round = 0; left > 0; round++) {
        const onHand = await lotsOnHand(code, model, p.taxFilter);
        if (onHand[0]?.code) { code = onHand[0].code; model = undefined; } // found by name once: never drift to a similar product
        const { takes } = allocate(onHand, left, wanted);
        if (!takes.length) break;
        if (round === 10) throw new Error('Stock is being changed by someone else. Please try again.');
        for (const t of takes) {
            const lot = onHand.find(l => l.id === t.lotId)!;
            if (!(await setQty(lot, num(lot.qty) - t.qty))) continue; // changed meanwhile: look again
            done.push(t);
            left -= t.qty;
            wanted.set(t.lotId, Math.max(0, (wanted.get(t.lotId) ?? 0) - t.qty));
        }
    }
    const takes = merge(done);
    await logMoves(p.docNo, takes, -1, p.by);

    const lotOfSerial = placeSerials(serials, own, takes);
    return { takes, short: left, lotOfSerial };
}

/** Units a document still has out, by purchase, for one product. Empty when its movements were not recorded. */
export async function unitsUsed(docNo: string, code?: string, model?: string): Promise<StockTake[]> {
    const { data: moves, error } = await supabase.from('stock_moves').select('inventory_id, qty').eq('doc_no', docNo);
    if (error) throw new Error(`Could not read stock movements: ${error.message}`);
    if (!moves?.length) return [];
    const { data: lots, error: lotError } = await supabase.from('inventory').select(LOT_COLUMNS).in('id', [...new Set(moves.map(m => m.inventory_id))]);
    if (lotError) throw new Error(`Could not read stock: ${lotError.message}`);
    return (lots ?? [])
        .filter((l: any) => code ? l.code === code : l.model_name === model)
        .map((l: any) => takeOf(l, -moves.filter(m => m.inventory_id === l.id).reduce((s, m) => s + num(m.qty), 0)))
        .filter(t => t.qty > 0);
}

/**
 * Puts units of a sale back, into the purchases they were taken from. Sales made before movements
 * were recorded go back by serial number, and otherwise to the oldest purchase.
 */
interface ReturnParams { docNo: string; code?: string; model?: string; qty: number; serials?: string[]; by?: string }

/** Which purchases the units go back to, without moving anything. */
export async function planReturn(p: ReturnParams): Promise<StockTake[]> {
    const wanted = countByLot((await lotsOfSerials(p.serials ?? [])).values());

    const all = async (apply: (q: any) => any): Promise<StockLot[]> => {
        const { data, error } = await apply(supabase.from('inventory').select(LOT_COLUMNS)).order('created_at', { ascending: true });
        if (error) throw new Error(`Could not read stock: ${error.message}`);
        return data ?? [];
    };
    let lots = p.code ? await all(q => q.eq('code', p.code)) : [];
    if (!lots.length && p.model) {
        const byName = await all(q => q.ilike('model_name', `%${p.model}%`));
        lots = byName.filter(l => l.code === byName[0].code);
    }
    if (!lots.length || !(p.qty > 0)) return [];

    const { data: moves, error } = await supabase.from('stock_moves').select('inventory_id, qty').eq('doc_no', p.docNo);
    if (error) throw new Error(`Could not read stock movements: ${error.message}`);
    const out = new Map<string, number>();
    for (const m of moves ?? []) out.set(m.inventory_id, (out.get(m.inventory_id) ?? 0) - num(m.qty));

    // Last taken, first returned, so a part return leaves the sale on the oldest purchase.
    const { takes, short } = allocate([...lots].reverse().map(l => ({ ...l, qty: Math.max(0, out.get(l.id) ?? 0) })), p.qty, wanted);
    const back = [...takes];
    if (short > 0) {
        const bySerial = allocate(lots.map(l => ({ ...l, qty: wanted.get(l.id) ?? 0 })), short);
        back.push(...bySerial.takes);
        if (bySerial.short > 0) back.push(takeOf(lots[0], bySerial.short));
    }
    return merge(back);
}

export async function returnStock(p: ReturnParams): Promise<StockTake[]> {
    const returns = await planReturn(p);
    for (const r of returns) {
        for (let round = 0; ; round++) {
            const { data, error } = await supabase.from('inventory').select(LOT_COLUMNS).eq('id', r.lotId);
            if (error) throw new Error(`Could not read stock: ${error.message}`);
            const [lot] = (data ?? []) as StockLot[];
            if (lot && await setQty(lot, num(lot.qty) + r.qty)) break;
            if (!lot || round === 10) throw new Error('Stock is being changed by someone else. Please try again.');
        }
    }
    await logMoves(p.docNo, returns, 1, p.by);
    return returns;
}
