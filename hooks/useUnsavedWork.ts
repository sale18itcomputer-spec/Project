import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { setUnsaved, snapshot } from '../lib/unsavedWork';

interface Scope { id: string; touched: RefObject<boolean> }

/** The window a form is shown in, so the window knows whether it may close without asking. */
export const UnsavedScopeContext = createContext<Scope | null>(null);

/** For whatever frames a form: spread `handlers` on its container and pass `scope` to the context. */
export function useUnsavedScope(id: string) {
    const touched = useRef(false);
    return useMemo(() => {
        const touch = () => { touched.current = true; };
        return { scope: { id, touched }, handlers: { onPointerDownCapture: touch, onKeyDownCapture: touch, onDropCapture: touch } };
    }, [id]);
}

interface Options {
    /** Unsaved from the start, e.g. a new invoice already filled in from a sale order. */
    startsUnsaved?: boolean;
    /** False while the record is still loading; what loads is not the user's work. */
    ready?: boolean;
    /** The document's own number field, which fills itself in. */
    ignore?: string;
}

/**
 * Watches a form for work that would be lost. Only changes made after the user first touches the
 * form count, so a form that fills itself in on opening closes without a question.
 */
export function useUnsavedWork(value: unknown, { startsUnsaved = false, ready = true, ignore }: Options = {}) {
    const scope = useContext(UnsavedScopeContext);
    const ownId = useId();
    const ownTouched = useRef(false);
    const id = scope?.id ?? ownId;
    const touched = scope?.touched ?? ownTouched;

    const now = snapshot(value, ignore);
    const latest = useRef(now);
    latest.current = now;
    const baseline = useRef(now);
    const wasReady = useRef(false);
    const savedOnce = useRef(false);
    const [dirty, setDirty] = useState(false);

    useEffect(() => {
        if (scope) return;
        const touch = () => { ownTouched.current = true; };
        document.addEventListener('pointerdown', touch, true);
        document.addEventListener('keydown', touch, true);
        return () => {
            document.removeEventListener('pointerdown', touch, true);
            document.removeEventListener('keydown', touch, true);
        };
    }, [scope]);

    useEffect(() => {
        if (!wasReady.current || !touched.current) baseline.current = now;
        wasReady.current = ready;
        setDirty((startsUnsaved && !savedOnce.current) || now !== baseline.current);
    }, [now, ready, startsUnsaved, touched]);

    useEffect(() => {
        setUnsaved(id, dirty);
        return () => setUnsaved(id, false);
    }, [id, dirty]);

    /** Call once the form is saved. */
    const markSaved = useCallback(() => {
        baseline.current = latest.current;
        touched.current = false;
        savedOnce.current = true;
        setDirty(false);
        setUnsaved(id, false);
    }, [id, touched]);

    return { dirty, markSaved };
}
