/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect } from "@webpack/common";

/** Re-applies the current visibility state after the plugin starts again without remounting accessories. */
export const MESSAGE_VISIBILITY_REFRESH_EVENT = "bat-visibility-refresh";

interface UseMessageVisibilityProps {
    messageId: string;
    allowed: boolean;
    hideOriginal: boolean;
    isTranslating: boolean;
    translatedText: string | null;
}

/** Only touch inline display values this plugin itself changed, and remember what to restore. */
const originalDisplay = new WeakMap<HTMLElement, string>();
const hiddenNodes = new Set<HTMLElement>();

function hideNode(node: HTMLElement) {
    if (!hiddenNodes.has(node)) {
        originalDisplay.set(node, node.style.display);
        hiddenNodes.add(node);
    }
    node.style.display = "none";
}

function restoreNode(node: HTMLElement) {
    if (!hiddenNodes.has(node)) return;
    node.style.display = originalDisplay.get(node) ?? "";
    originalDisplay.delete(node);
    hiddenNodes.delete(node);
}

/** Restores every message hidden by this plugin, e.g. when the plugin stops. */
export function restoreAllMessageVisibility() {
    for (const node of hiddenNodes) {
        node.style.display = originalDisplay.get(node) ?? "";
        originalDisplay.delete(node);
    }
    hiddenNodes.clear();
}

/**
 * Hides or restores the original Discord message content for one message. Cleanup only undoes this hook's
 * own change instead of clearing inline styles that another feature or plugin may own.
 */
export function useMessageVisibility({
    messageId,
    allowed,
    hideOriginal,
    isTranslating,
    translatedText
}: UseMessageVisibilityProps) {
    useEffect(() => {
        let hidden: HTMLElement | null = null;
        const apply = () => {
            const contentNode = document.getElementById(`message-content-${messageId}`);
            if (!contentNode) {
                if (hidden) { restoreNode(hidden); hidden = null; }
                return;
            }
            if (hidden && hidden !== contentNode) {
                restoreNode(hidden);
                hidden = null;
            }
            const shouldHideOriginal = allowed && hideOriginal && (isTranslating || translatedText);
            if (shouldHideOriginal) {
                hideNode(contentNode);
                hidden = contentNode;
            } else {
                restoreNode(contentNode);
                hidden = null;
            }
        };
        apply();
        window.addEventListener(MESSAGE_VISIBILITY_REFRESH_EVENT, apply);
        return () => {
            window.removeEventListener(MESSAGE_VISIBILITY_REFRESH_EVENT, apply);
            // Restore the exact node this effect hid, even if React detached it before cleanup ran.
            if (hidden) restoreNode(hidden);
            hidden = null;
        };
    }, [hideOriginal, translatedText, isTranslating, messageId, allowed]);
}
