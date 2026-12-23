/** Which open forms hold work that has not been saved. The browser asks before leaving while any do. */
const unsaved = new Set<string>();

const askBeforeLeaving = (e: BeforeUnloadEvent) => {
    e.preventDefault();
    e.returnValue = ''; // older browsers only ask when this is set
};

export function setUnsaved(id: string, on: boolean): void {
    if (unsaved.has(id) === on) return;
    if (on) unsaved.add(id); else unsaved.delete(id);
    if (typeof window === 'undefined') return;
    // Only listening while needed keeps normal page changes instant.
    if (on && unsaved.size === 1) window.addEventListener('beforeunload', askBeforeLeaving);
    if (!on && unsaved.size === 0) window.removeEventListener('beforeunload', askBeforeLeaving);
}

export const isUnsaved = (id: string): boolean => unsaved.has(id);

/**
 * A form's contents as text, to tell whether they changed. An empty box and a missing value are
 * the same thing, and so are 5 and "5": forms swap between them without the user changing anything.
 * `ignore` leaves out the document's own number, which the system fills in by itself.
 */
export function snapshot(value: unknown, ignore?: string): string {
    return JSON.stringify(value, (key, v) => {
        if (v === null || v === '' || (ignore && key === ignore)) return undefined;
        return typeof v === 'number' ? String(v) : v;
    }) ?? '';
}
