/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

interface LoadingIndicatorProps {
    displayColor?: string;
    topMargin: number;
    showSeparator: boolean;
}

export function LoadingIndicator({ displayColor, topMargin, showSeparator }: LoadingIndicatorProps) {
    return (
        <div className="bat-translation" style={{ marginTop: topMargin }}>
            {showSeparator && <div className="bat-separator" />}
            <div className="bat-loading-wrapper" role="status" aria-label="Translating" style={{ color: displayColor }}>
                <div className="bat-loading-dots">
                    <div className="bat-dot" />
                    <div className="bat-dot" />
                    <div className="bat-dot" />
                </div>
            </div>
        </div>
    );
}
