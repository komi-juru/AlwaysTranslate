/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { TRANSLATION_PROMPT_REVISION } from "../api/geminiPrompt";
import { getChannelConfig, settings } from "../settings";
import { CACHE_KEY_PREFIX } from "./cachePolicy";

/**
 * A fast 64-bit fingerprint (two independent 32-bit hashes, cyrb53-style) as 16 hex characters.
 * Used only to tell cache entries and backoff scopes apart; it is not a security hash.
 */
export function fingerprint(value: string): string {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        h1 = Math.imul(h1 ^ code, 2654435761);
        h2 = Math.imul(h2 ^ code, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

export function getCacheKey(
    channelId: string,
    engine: string,
    targetLang: string,
    sourceText: string
): string {
    const config = channelId ? getChannelConfig(channelId).config : null;
    const model = engine.startsWith("gemini") ? settings.store.geminiModel
        : engine.startsWith("deepseek") ? settings.store.deepseekModel : "";
    const endpoint = engine.startsWith("deepseek") ? settings.store.deepseekBaseUrl : "";
    const context = JSON.stringify([
        engine, model, endpoint, targetLang, config?.aiCustomPrompt || "",
        settings.store.hideEmojis,
        settings.store.hideMentions, TRANSLATION_PROMPT_REVISION
    ]);
    // Keep settings and prompts out of the persistent cache while retaining exact-content matching.
    return CACHE_KEY_PREFIX + fingerprint(context) + ":" + sourceText;
}

export function getChannelCachePrefix(channelId: string): string {
    return CACHE_KEY_PREFIX + "channel:" + channelId + ":";
}
