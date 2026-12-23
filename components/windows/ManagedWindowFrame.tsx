'use client';

import React, { useState, useEffect, useCallback, useRef, useId } from 'react';
import { Minus, X, ExternalLink } from 'lucide-react';
import { ManagedWindow, SnapZone, useWindowManager } from '../../contexts/WindowManagerContext';
import { useIsMobile } from '../../hooks/useIsMobile';
import { UnsavedScopeContext, useUnsavedScope } from '../../hooks/useUnsavedWork';
import ErrorBoundary from '../common/ErrorBoundary';

const SNAP_MARGIN = 24;

/**
 * Chrome (title bar, drag/resize/snap, content + footer areas) for a single
 * managed window. Rendered by WindowManagerRoot inside its single portal —
 * adapted from ResizableModal's drag/resize/snap logic, but driven by
 * WindowManagerContext state instead of local component state.
 */
const ManagedWindowFrame: React.FC<{ win: ManagedWindow; isFocused: boolean }> = React.memo(({ win, isFocused }) => {
    const { updateWindow, requestClose, removeWindow, minimizeWindow, focusWindow } = useWindowManager();
    const { scope, handlers } = useUnsavedScope(win.id);

    // Below the app-shell breakpoint the desktop floating-window model (drag,
    // resize, snap, cascade, pop-out) is unusable on touch, so windows render as
    // full-screen sheets instead. Kept in sync with AppShell / DataTable (<1024).
    const isMobile = useIsMobile();

    const [isShowing, setIsShowing] = useState(false);
    const [isDragging, setIsDragging] = useState(false);
    const [isResizing, setIsResizing] = useState(false);
    const [resizeDir, setResizeDir] = useState<string | null>(null);
    const [snapPreview, setSnapPreview] = useState<SnapZone>(null);

    const titleId = `managed-window-title-${useId()}`;
    const frameRef = useRef<HTMLDivElement>(null);
    const dragStartRef = useRef<{ startX: number; startY: number; startLeft: number; startTop: number } | null>(null);
    const resizeStartRef = useRef<{ startX: number; startY: number; startWidth: number; startHeight: number; startLeft: number; startTop: number } | null>(null);

    useEffect(() => {
        const timer = setTimeout(() => setIsShowing(true), 10);
        return () => clearTimeout(timer);
    }, []);

    // Dialog focus management: move keyboard focus into the window on open (unless
    // its content already claimed focus via autofocus), and restore focus to the
    // element that opened it on close — standard dialog behaviour that was missing.
    useEffect(() => {
        const opener = document.activeElement as HTMLElement | null;
        const timer = setTimeout(() => {
            if (frameRef.current && !frameRef.current.contains(document.activeElement)) {
                frameRef.current.focus({ preventScroll: true });
            }
        }, 20);
        return () => {
            clearTimeout(timer);
            if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
        };
    }, []);

    // Play the same fade/scale transition in reverse, then unmount once it finishes.
    useEffect(() => {
        if (!win.isClosing) return;
        setIsShowing(false);
        const timer = setTimeout(() => removeWindow(win.id), 200);
        return () => clearTimeout(timer);
    }, [win.isClosing, win.id, removeWindow]);

    // ── Resize ──────────────────────────────────────────────────────────────
    const handleResizeStart = useCallback((dir: string) => (e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault();
        e.stopPropagation();
        focusWindow(win.id);
        setIsResizing(true);
        setResizeDir(dir);
        resizeStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            startWidth: win.rect.width,
            startHeight: win.rect.height,
            startLeft: win.rect.x,
            startTop: win.rect.y,
        };
    }, [win.id, win.rect, focusWindow]);

    const handleResizeMove = useCallback((e: MouseEvent) => {
        if (!isResizing || !resizeStartRef.current || !resizeDir) return;
        const dx = e.clientX - resizeStartRef.current.startX;
        const dy = e.clientY - resizeStartRef.current.startY;
        const { startWidth, startHeight, startLeft, startTop } = resizeStartRef.current;

        let newWidth = startWidth;
        let newHeight = startHeight;
        let newX = startLeft;
        let newY = startTop;

        if (resizeDir.includes('e')) newWidth = Math.max(win.minWidth, startWidth + dx);
        if (resizeDir.includes('s')) newHeight = Math.max(win.minHeight, startHeight + dy);
        if (resizeDir.includes('w')) {
            newWidth = Math.max(win.minWidth, startWidth - dx);
            newX = startLeft + (startWidth - newWidth);
        }
        if (resizeDir.includes('n')) {
            newHeight = Math.max(win.minHeight, startHeight - dy);
            newY = startTop + (startHeight - newHeight);
        }

        updateWindow(win.id, { rect: { x: newX, y: newY, width: newWidth, height: newHeight } });
    }, [isResizing, resizeDir, win.id, win.minWidth, win.minHeight, updateWindow]);

    const handleResizeEnd = useCallback(() => {
        setIsResizing(false);
        setResizeDir(null);
        resizeStartRef.current = null;
    }, []);

    useEffect(() => {
        if (isResizing) {
            document.body.style.cursor = 'nwse-resize';
            document.body.style.userSelect = 'none';
            document.addEventListener('mousemove', handleResizeMove);
            document.addEventListener('mouseup', handleResizeEnd);
        }
        return () => {
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', handleResizeMove);
            document.removeEventListener('mouseup', handleResizeEnd);
        };
    }, [isResizing, handleResizeMove, handleResizeEnd]);

    // ── Drag + edge snapping ───────────────────────────────────────────────
    const handleDragStart = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        if (!win.draggable) return;
        if ((e.target as HTMLElement).closest('button')) return;
        e.preventDefault();
        focusWindow(win.id);
        if (win.snapped) updateWindow(win.id, { snapped: null });
        setIsDragging(true);
        dragStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            startLeft: win.rect.x,
            startTop: win.rect.y,
        };
    }, [win.draggable, win.snapped, win.id, win.rect.x, win.rect.y, focusWindow, updateWindow]);

    const handleDragMove = useCallback((e: MouseEvent) => {
        if (!isDragging || !dragStartRef.current) return;
        const dx = e.clientX - dragStartRef.current.startX;
        const dy = e.clientY - dragStartRef.current.startY;
        // Clamp so the title bar always stays on-screen and grabbable — never let
        // a window be dragged fully off the bottom/right edge (a classic "my form
        // vanished and I can't get it back" trap for non-technical staff).
        const EDGE = 48;
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
        const x = Math.min(Math.max(dragStartRef.current.startLeft + dx, EDGE - win.rect.width), vw - EDGE);
        const y = Math.min(Math.max(dragStartRef.current.startTop + dy, 0), vh - EDGE);
        updateWindow(win.id, { rect: { ...win.rect, x, y } });

        let zone: SnapZone = null;
        if (e.clientY <= SNAP_MARGIN) zone = 'maximize';
        else if (e.clientX <= SNAP_MARGIN) zone = 'left';
        else if (e.clientX >= window.innerWidth - SNAP_MARGIN) zone = 'right';
        setSnapPreview(zone);
    }, [isDragging, win.id, win.rect, updateWindow]);

    const handleDragEnd = useCallback(() => {
        if (!isDragging) return;
        setIsDragging(false);
        if (snapPreview) updateWindow(win.id, { snapped: snapPreview });
        setSnapPreview(null);
        dragStartRef.current = null;
    }, [isDragging, snapPreview, win.id, updateWindow]);

    useEffect(() => {
        if (isDragging) {
            document.body.style.cursor = 'grabbing';
            document.body.style.userSelect = 'none';
            document.addEventListener('mousemove', handleDragMove);
            document.addEventListener('mouseup', handleDragEnd);
        }
        return () => {
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            document.removeEventListener('mousemove', handleDragMove);
            document.removeEventListener('mouseup', handleDragEnd);
        };
    }, [isDragging, handleDragMove, handleDragEnd]);

    const frameStyle: React.CSSProperties =
        isMobile ? {
            // Full-screen sheet: fill the viewport, honouring notch/home-bar safe
            // areas. rect / snapped are ignored entirely on mobile.
            position: 'fixed', inset: 0,
            paddingTop: 'env(safe-area-inset-top)',
            paddingBottom: 'env(safe-area-inset-bottom)',
        }
        : win.snapped === 'maximize' ? { position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh' }
        : win.snapped === 'left' ? { position: 'fixed', top: 0, left: 0, width: '50vw', height: '100vh' }
        : win.snapped === 'right' ? { position: 'fixed', top: 0, left: '50vw', width: '50vw', height: '100vh' }
        : { position: 'fixed', top: win.rect.y, left: win.rect.x, width: win.rect.width, height: win.rect.height };

    // Sheet slides up on mobile; scales in on desktop.
    const shapeClass = isMobile ? 'rounded-none shadow-none' : 'rounded-xl shadow-2xl';
    const animClass = isMobile
        ? (isShowing ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-full')
        : (isShowing ? 'opacity-100 scale-100' : 'opacity-0 scale-95');

    const snapPreviewRect: React.CSSProperties | null =
        snapPreview === 'maximize' ? { top: 0, left: 0, width: '100vw', height: '100vh' }
        : snapPreview === 'left' ? { top: 0, left: 0, width: '50vw', height: '100vh' }
        : snapPreview === 'right' ? { top: 0, left: '50vw', width: '50vw', height: '100vh' }
        : null;

    return (
        <>
            {snapPreviewRect && (
                <div
                    className="fixed bg-primary/20 border-2 border-primary rounded-lg pointer-events-none transition-all duration-150"
                    style={{ ...snapPreviewRect, zIndex: win.zIndex + 1 }}
                />
            )}
            <div
                ref={frameRef}
                style={{ ...frameStyle, zIndex: win.zIndex, display: win.isMinimized ? 'none' : undefined }}
                onMouseDown={() => focusWindow(win.id)}
                className={`window-frame-glow ${isFocused ? 'window-focused' : ''} bg-card ${shapeClass} flex flex-col ${animClass} ${isDragging || isResizing ? 'transition-none' : 'transition-all duration-200'}`}
                aria-labelledby={titleId}
                role="dialog"
                aria-modal={isMobile || undefined}
                tabIndex={-1}
            >
                <div
                    onMouseDown={isMobile ? undefined : handleDragStart}
                    className={`flex-shrink-0 bg-card/80 backdrop-blur-sm p-4 flex justify-between items-center rounded-t-xl border-b border-border ${win.draggable && !isMobile ? 'cursor-grab active:cursor-grabbing select-none' : ''}`}
                >
                    <h2 id={titleId} className="text-base font-bold text-foreground truncate">{win.title}</h2>
                    <div className="flex items-center gap-1">
                        {/* Pop-out (window.open) and minimize are desktop-only —
                            on a full-screen mobile sheet, Close is the sole control. */}
                        {win.detachUrl && !isMobile && (
                            <button
                                onClick={() => {
                                    const rect = frameRef.current?.getBoundingClientRect();
                                    const left = Math.round(rect?.left ?? win.rect.x) + window.screenX;
                                    const top  = Math.round(rect?.top  ?? win.rect.y) + window.screenY;
                                    const w    = Math.round(win.rect.width);
                                    const h    = Math.round(win.rect.height);
                                    window.open(
                                        win.detachUrl,
                                        `pip-${win.id}`,
                                        `popup=yes,width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=no`,
                                    );
                                }}
                                className="p-1.5 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
                                aria-label="Pop out"
                                title="Pop out to floating window"
                            >
                                <ExternalLink size={14} />
                            </button>
                        )}
                        {!isMobile && (
                            <button
                                onClick={() => {
                                    const r = frameRef.current?.getBoundingClientRect();
                                    minimizeWindow(win.id, r
                                        ? { x: r.left, y: r.top, width: r.width, height: r.height }
                                        : { x: win.rect.x, y: win.rect.y, width: win.rect.width, height: win.rect.height });
                                }}
                                className="p-1.5 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors" aria-label="Minimize" title="Minimize"
                            >
                                <Minus size={16} />
                            </button>
                        )}
                        <button onClick={() => requestClose(win.id, win.onClose)} className={`${isMobile ? 'p-2.5' : 'p-1.5'} rounded-full text-muted-foreground hover:bg-muted hover:text-foreground transition-colors`} aria-label="Close" title="Close">
                            <X size={isMobile ? 22 : 18} />
                        </button>
                    </div>
                </div>

                <div {...handlers} className={`@container flex-1 overflow-y-auto scrollbar-thin scrollbar-thumb-border ${win.noPadding ? 'p-0' : 'p-6'}`}>
                    <UnsavedScopeContext.Provider value={scope}>
                        <ErrorBoundary name="This window">{win.content}</ErrorBoundary>
                    </UnsavedScopeContext.Provider>
                </div>

                {win.footer && (
                    <div className="flex-shrink-0 bg-card/80 backdrop-blur-sm pt-4 pb-4 border-t border-border px-6 rounded-b-xl">
                        {win.footer}
                    </div>
                )}

                {!win.snapped && !isMobile && (
                    <>
                        {/* Edge handles */}
                        <div onMouseDown={handleResizeStart('n')}  className="absolute top-0 left-2 right-2 h-1 cursor-n-resize" />
                        <div onMouseDown={handleResizeStart('s')}  className="absolute bottom-0 left-2 right-2 h-1 cursor-s-resize" />
                        <div onMouseDown={handleResizeStart('e')}  className="absolute top-2 bottom-2 right-0 w-1 cursor-e-resize" />
                        <div onMouseDown={handleResizeStart('w')}  className="absolute top-2 bottom-2 left-0 w-1 cursor-w-resize" />
                        {/* Corner handles */}
                        <div onMouseDown={handleResizeStart('nw')} className="absolute top-0 left-0 w-3 h-3 cursor-nw-resize" />
                        <div onMouseDown={handleResizeStart('ne')} className="absolute top-0 right-0 w-3 h-3 cursor-ne-resize" />
                        <div onMouseDown={handleResizeStart('sw')} className="absolute bottom-0 left-0 w-3 h-3 cursor-sw-resize" />
                        <div onMouseDown={handleResizeStart('se')} className="absolute bottom-0 right-0 w-3 h-3 cursor-se-resize" />
                    </>
                )}
            </div>
        </>
    );
});

export default ManagedWindowFrame;
