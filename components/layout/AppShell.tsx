'use client';

import React, { useState, useCallback, useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Sidebar from './Sidebar';
import Header from './Header';
import MobileBottomNav from './MobileBottomNav';
import GlobalSearch from '@/components/common/GlobalSearch';
import AiChatWidget from '@/components/common/AiChatWidget';
import ErrorBoundary from '@/components/common/ErrorBoundary';
import { useAuth } from '@/contexts/AuthContext';
import { useIsMobile } from '@/hooks/useIsMobile';
import { Z } from '@/lib/zIndex';
import BrandedLoader from '@/components/common/DashboardSkeleton';
import { UNLOCK_STORAGE_KEY, SECURITY_UPDATED_EVENT, autoLockMs } from '@/utils/security';
import { supabase } from '@/lib/supabase';
import { buildAllowedPaths, getDefaultRoute } from '@/utils/permissions';

/**
 * @deprecated Use buildAllowedPaths(user) from utils/permissions instead.
 * Kept temporarily for any imports that still reference this export.
 */
export const FINANCE_ALLOWED_PATHS = ['/invoices', '/delivery-orders', '/receipts', '/collection'];

const SIDEBAR_WIDTH_STORAGE_KEY = 'limperial-sidebar-width';
const SIDEBAR_COLLAPSED_WIDTH = 0;
const SIDEBAR_INITIAL_WIDTH = 220;
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 500;

const CONSTRAINED_ROUTES = [
    '/projects', '/companies', '/contacts', '/contact-logs',
    '/site-surveys', '/meetings', '/pricelist', '/b2b-pricelist',
    '/quotations', '/sale-orders', '/invoices', '/delivery-orders',
    '/receipts', '/collection', '/users', '/vendors', '/vendor-pricelist',
    '/purchase-orders', '/weekly-report', '/inventory', '/inquiries', '/consignment',
    '/service-tickets', '/service-invoices', '/pdi-records', '/serial-numbers', '/spare-parts',
    '/pos', '/assistant',
    '/',
];

export default function AppShell({ children }: { children: React.ReactNode }) {
    const { isAuthenticated, isAuthLoading, currentUser } = useAuth();
    const pathname = usePathname();
    const router = useRouter();
    // Was `useWindowSize().width < 1024`, and useWindowSize started at width 0 —
    // so this evaluated true on the first client render and every desktop
    // session mounted the entire mobile shell (bottom tab bar, mobile padding,
    // card-list tables) before swapping to the desktop tree one frame later.
    // Because the two branches are structurally different that was a full
    // subtree remount, not a re-render. useIsMobile resolves synchronously
    // before paint.
    const isMobile = useIsMobile();

    const [isSidebarOpen, setSidebarOpen] = useState(false);
    const [isSidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [sidebarWidth, setSidebarWidth] = useState(() => {
        if (typeof window === 'undefined') return SIDEBAR_INITIAL_WIDTH;
        try {
            const saved = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
            if (saved) {
                const parsed = parseInt(saved, 10);
                return Math.max(SIDEBAR_MIN_WIDTH, Math.min(parsed, SIDEBAR_MAX_WIDTH));
            }
        } catch { }
        return SIDEBAR_INITIAL_WIDTH;
    });
    const [isResizing, setIsResizing] = useState(false);
    const sidebarWidthRef = useRef(sidebarWidth);
    sidebarWidthRef.current = sidebarWidth;

    // Auth redirect — preserve the intended URL so after login the user
    // lands back on the page they requested, not always on /dashboard.
    useEffect(() => {
        if (isAuthLoading) return;
        if (!isAuthenticated) {
            const redirect = encodeURIComponent(pathname);
            router.replace(`/login?redirect=${redirect}`);
        }
    }, [isAuthenticated, isAuthLoading, router, pathname]);

    // In local development, auto-set the unlock flag so the passcode lock
    // never blocks navigation. Controlled by NEXT_PUBLIC_DEV_BYPASS_LOCK in
    // .env.development — that file is never loaded in production builds.
    const isDevBypass =
        process.env.NODE_ENV === 'development' &&
        process.env.NEXT_PUBLIC_DEV_BYPASS_LOCK === 'true';

    // Local Passcode Lock logic
    useEffect(() => {
        if (isAuthLoading || !isAuthenticated) return;

        // Skip lock check if on unlock or login routes
        if (pathname.startsWith('/unlock') || pathname === '/login') return;

        // Dev bypass: auto-unlock so local development is never blocked
        if (isDevBypass) {
            sessionStorage.setItem(UNLOCK_STORAGE_KEY, 'true');
            return;
        }

        const checkLock = () => {
            const isUnlocked = sessionStorage.getItem(UNLOCK_STORAGE_KEY) === 'true';
            if (!isUnlocked) {
                router.replace('/unlock');
            }
        };

        checkLock();

        // Listen for lock events or focus
        window.addEventListener('focus', checkLock);
        return () => window.removeEventListener('focus', checkLock);
    }, [isAuthLoading, isAuthenticated, pathname, router, isDevBypass]);

    // The time the user chose under Security. One hour until it is known, or if it cannot be read.
    const [lockAfterMs, setLockAfterMs] = useState(() => autoLockMs());
    const userId = currentUser?.UserID;
    useEffect(() => {
        if (!userId) return;
        let current = true;
        const load = async () => {
            const { data, error } = await supabase
                .from('user_passcodes').select('AutoLockTimeout').eq('UserID', userId).maybeSingle();
            if (current && !error) setLockAfterMs(autoLockMs(data?.AutoLockTimeout));
        };
        load();
        window.addEventListener(SECURITY_UPDATED_EVENT, load);
        return () => { current = false; window.removeEventListener(SECURITY_UPDATED_EVENT, load); };
    }, [userId]);

    // Auto-lock monitor (moved from PasscodeLock)
    useEffect(() => {
        if (isAuthLoading || !isAuthenticated || pathname.startsWith('/unlock')) return;

        // Dev bypass: skip auto-lock timer so the session never expires locally
        if (isDevBypass) return;

        let lastActivity = Date.now();

        const lockIfIdle = () => {
            if (Date.now() - lastActivity <= lockAfterMs) return false;
            sessionStorage.removeItem(UNLOCK_STORAGE_KEY);
            router.replace('/unlock');
            return true;
        };
        // Checked first: moving the mouse after a long break (or waking the computer) must not extend the time.
        const handleActivity = () => { if (!lockIfIdle()) lastActivity = Date.now(); };
        const events = ['mousedown', 'keydown', 'touchstart', 'mousemove'];
        events.forEach(e => window.addEventListener(e, handleActivity));

        const interval = setInterval(lockIfIdle, 15000);

        return () => {
            events.forEach(e => window.removeEventListener(e, handleActivity));
            clearInterval(interval);
        };
    }, [isAuthLoading, isAuthenticated, pathname, router, isDevBypass, lockAfterMs]);

    // Permission-based route guard — replaces the old Finance-only hardcoded guard.
    // Runs whenever the user, auth state, or pathname changes.
    // Skips special routes (/unlock, /login, /miniapp) that don't need module permissions.
    useEffect(() => {
        if (isAuthLoading || !isAuthenticated || !currentUser) return;

        const skipPrefixes = ['/unlock', '/login', '/miniapp', '/assistant'];
        if (skipPrefixes.some(p => pathname.startsWith(p))) return;

        // Root redirect is handled by the dashboard layout; skip it here
        if (pathname === '/') return;

        const allowedPaths = buildAllowedPaths(currentUser);

        // Check if the current path matches any allowed route (exact or prefix match)
        const isAllowed = allowedPaths.some(
            p => pathname === p || pathname.startsWith(p + '/')
        );

        if (!isAllowed) {
            const fallback = getDefaultRoute(currentUser);
            router.replace(fallback);
        }
    }, [isAuthLoading, isAuthenticated, currentUser, pathname, router]);

    const handleMouseDown = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsResizing(true);
    };

    const handleMouseMove = useCallback((e: MouseEvent) => {
        if (isResizing) {
            const clamped = Math.max(SIDEBAR_MIN_WIDTH, Math.min(e.clientX, SIDEBAR_MAX_WIDTH));
            setSidebarWidth(clamped);
            if (isSidebarCollapsed) setSidebarCollapsed(false);
        }
    }, [isResizing, isSidebarCollapsed]);

    const handleMouseUp = useCallback(() => {
        setIsResizing(false);
        try { localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(sidebarWidthRef.current)); } catch { }
    }, []);

    useEffect(() => {
        if (isResizing) {
            document.addEventListener('mousemove', handleMouseMove);
            document.addEventListener('mouseup', handleMouseUp);
        }
        return () => {
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
        };
    }, [isResizing, handleMouseMove, handleMouseUp]);

    useEffect(() => {
        document.body.style.cursor = isResizing ? 'col-resize' : '';
        document.body.style.userSelect = isResizing ? 'none' : '';

        const handleManualLock = () => {
            sessionStorage.removeItem(UNLOCK_STORAGE_KEY);
            router.replace('/unlock');
        };
        // The mobile bottom bar's "More" tab opens the full nav drawer — the
        // tab bar only surfaces four of the app's thirty-two modules.
        const handleOpenSidebar = () => setSidebarOpen(true);
        window.addEventListener('lock-app', handleManualLock);
        window.addEventListener('open-sidebar', handleOpenSidebar);

        return () => {
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            window.removeEventListener('lock-app', handleManualLock);
            window.removeEventListener('open-sidebar', handleOpenSidebar);
        };
    }, [isResizing, router]);

    if (isAuthLoading) return <BrandedLoader />;
    if (!isAuthenticated) return <>{children}</>;

    const effectiveSidebarWidth = isSidebarCollapsed ? SIDEBAR_COLLAPSED_WIDTH : sidebarWidth;
    const isConstrained = CONSTRAINED_ROUTES.some(r => pathname === r || pathname.startsWith(r + '/'));
    const handleToggleCollapse = () => setSidebarCollapsed(prev => !prev);
    const closeSidebar = () => setSidebarOpen(false);
    const handleNavigate = (path: string) => { 
        router.push(path); 
        // Close sidebar after push so the navigation isn't delayed by a
        // simultaneous state update competing with router.push
        requestAnimationFrame(() => closeSidebar());
    };

    if (isMobile) {
        return (
            <div className="relative min-h-dvh">
                <Header onMenuClick={() => setSidebarOpen(!isSidebarOpen)} isSidebarOpen={isSidebarOpen} isMobile={true} />
                {isSidebarOpen && (
                    <div onClick={closeSidebar} style={{ zIndex: Z.NAV_SCRIM }} className="fixed inset-0 bg-black/50 backdrop-blur-[2px] lg:hidden" aria-hidden="true" />
                )}
                <Sidebar
                    isSidebarOpen={isSidebarOpen} width={280} isResizing={false} isCollapsed={false}
                    onToggleCollapse={() => {}} onNavigate={handleNavigate}
                    onResizeMouseDown={() => {}} onResizeDoubleClick={() => {}}
                />
                <main className="mobile-content px-3">
                    <div key={pathname} className="animate-slide-up"><ErrorBoundary>{children}</ErrorBoundary></div>
                </main>
                <MobileBottomNav />
                <GlobalSearch />
                <AiChatWidget />
            </div>
        );
    }

    return (
        <div
            className="relative h-dvh max-h-dvh flex overflow-hidden"
            style={{ '--sidebar-width': `${effectiveSidebarWidth}px` } as React.CSSProperties}
        >
            <Sidebar
                isSidebarOpen={isSidebarOpen} width={effectiveSidebarWidth} isResizing={isResizing}
                isCollapsed={isSidebarCollapsed} onToggleCollapse={handleToggleCollapse}
                onNavigate={handleNavigate} onResizeMouseDown={handleMouseDown}
                onResizeDoubleClick={handleToggleCollapse}
            />
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden transition-[margin] duration-300 ease-in-out ml-[var(--sidebar-width)]">
                <Header onMenuClick={() => {}} isSidebarOpen={false} isMobile={false} isSidebarCollapsed={isSidebarCollapsed} onToggleSidebar={handleToggleCollapse} />
                <main className={`flex-1 min-h-0 ${isConstrained ? 'overflow-hidden' : 'overflow-y-auto overflow-x-hidden'} ${!isConstrained ? 'p-3 md:p-4 lg:p-5' : ''}`}>
                    <div key={pathname} className={`${isConstrained ? 'h-full' : ''} animate-slide-up`}>
                        <ErrorBoundary>{children}</ErrorBoundary>
                    </div>
                </main>
            </div>
            <GlobalSearch />
            <AiChatWidget />
        </div>
    );
}
