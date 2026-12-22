/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Vencord's browser build exposes `pluginHelpers: {}` instead of a native plugin bridge. Access the helper
 * lazily so importing this plugin on the web never throws; the UI and request layer can then disable cleanly.
 */
export function getNativePlugin() {
    const helpers = typeof VencordNative === "undefined" ? undefined : VencordNative?.pluginHelpers;
    return (helpers as Record<string, unknown> | undefined)?.AlwaysTranslate ?? null;
}

export function isNativeAvailable(): boolean {
    return getNativePlugin() !== null;
}
