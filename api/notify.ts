/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showTranslationToast } from "../utils/toast";
import type { BackoffDetails } from "./backoff";
import { describeApiError } from "./errors";
import { PROVIDER_NAMES, providerOf } from "./providers";

const recentToasts = new Map<string, number>();
const TOAST_DEDUP_WINDOW_MS = 1500;
const MAX_PAUSE_TOAST_COOLDOWN_MS = 10 * 60_000;

/** Shows a toast unless the same one (by key) was shown within the cooldown. */
export function showApiToast(engine: string, message: string, cooldown = TOAST_DEDUP_WINDOW_MS, key = engine + ":" + message) {
    const now = Date.now();
    if (now - (recentToasts.get(key) ?? 0) < cooldown) return;
    recentToasts.delete(key);
    recentToasts.set(key, now);
    if (recentToasts.size > 100) recentToasts.delete(recentToasts.keys().next().value!);
    const provider = providerOf(engine);
    showTranslationToast(`${provider ? PROVIDER_NAMES[provider] : engine}: ${message}`);
}

/** User-facing text for any translation error, keeping the wait time of paused requests. */
export function describeTranslationError(error: unknown): string {
    const details = error as Partial<BackoffDetails> & { status?: number; code?: string; message?: string } | null;
    if (details?.backoffUntil) return details.message ?? "Translation paused";
    return describeApiError(details?.status ?? null, details?.code ?? null, details?.message ?? String(error));
}

export function reportTranslationError(engine: string, error: unknown) {
    const details = error as Partial<BackoffDetails> | null;
    const message = describeTranslationError(error);
    if (details?.backoffUntil && details.backoffReason) {
        // While requests are paused every batch fails fast; announce the pause once instead of on every batch.
        const cooldown = Math.min(MAX_PAUSE_TOAST_COOLDOWN_MS, Math.max(TOAST_DEDUP_WINDOW_MS, details.backoffUntil - Date.now()));
        showApiToast(engine, message, cooldown, engine + ":paused:" + details.backoffReason);
    } else {
        showApiToast(engine, message);
    }
}
