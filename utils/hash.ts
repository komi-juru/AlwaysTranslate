/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { TRANSLATION_PROMPT_REVISION } from "../api/prompt";
import { providerOf } from "../api/providers";
import { getChannelConfig, providerTarget, settings } from "../settings";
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

/**
 * A 128-bit, non-cryptographic content fingerprint. Cache keys must stay short and must not put chat text
 * into persisted storage in readable form, so the full source is hashed instead of appended verbatim.
 * This hides text from casual inspection of storage; it is not encryption or a security boundary.
 */
export function sourceFingerprint(source: string): string {
    return fingerprint("source:a\0" + source) + fingerprint("source:b\0" + source);
}

export function getCacheKey(
    channelId: string,
    engine: string,
    targetLang: string,
    sourceText: string
): string {
    const config = channelId ? getChannelConfig(channelId).config : null;
    const provider = providerOf(engine);
    const { model = "", endpoint = "" } = provider ? providerTarget(provider) : {};
    const context = JSON.stringify([
        engine, model, endpoint, targetLang, config?.aiCustomPrompt || "",
        settings.store.translationTone || "natural",
        settings.store.glossary || "",
        settings.store.hideEmojis,
        settings.store.hideMentions, TRANSLATION_PROMPT_REVISION
    ]);
    // Settings, prompts and the source text stay out of keys; only their fingerprints are persisted.
    return CACHE_KEY_PREFIX + fingerprint(context) + ":" + sourceFingerprint(sourceText);
}
