'use client';

import React from 'react';
import ErrorState from './ErrorState';

interface ErrorBoundaryProps {
    children: React.ReactNode;
    /** What this part is, in the user's terms: "Revenue chart". */
    name?: string;
    className?: string;
}

/** Page code that no longer exists on the server: the tab is older than the last release. */
const isOutdatedTab = (error: Error) =>
    error.name === 'ChunkLoadError' || /loading (css )?chunk|dynamically imported module|importing a module script failed/i.test(error.message || '');

/**
 * Contains a crash to the part that failed. Without it, one broken chart or window replaces the
 * whole app with the full-page error, including anything being typed elsewhere.
 */
export default class ErrorBoundary extends React.Component<ErrorBoundaryProps, { error: Error | null }> {
    state: { error: Error | null } = { error: null };

    static getDerivedStateFromError(error: Error) {
        return { error };
    }

    componentDidCatch(error: Error, info: React.ErrorInfo) {
        console.error(`[ErrorBoundary] ${this.props.name || 'screen'} failed:`, error, info.componentStack);
    }

    render() {
        const { error } = this.state;
        if (!error) return this.props.children;
        if (isOutdatedTab(error)) {
            return (
                <ErrorState
                    className={this.props.className}
                    title="The app has been updated"
                    message="Reload to continue with the new version."
                    onRetry={() => window.location.reload()}
                />
            );
        }
        return (
            <ErrorState
                className={this.props.className}
                title={`${this.props.name || 'This screen'} could not be shown`}
                message={`The rest of the app still works. Details: ${error.message || 'unknown error'}`}
                onRetry={() => this.setState({ error: null })}
            />
        );
    }
}
