// ── Form drafts: DISABLED (save only on explicit Save) ───────────────────────
// The sales team asked for this: an unfinished document lives only in the open form and is not
// brought back after a reload. The system warns before such a form is closed or reloaded instead
// (hooks/useUnsavedWork.ts).

/** Draft recovery is disabled: always null, so forms start empty. */
export function readFormDraft<T>(_key: string): T | null {
    return null;
}
