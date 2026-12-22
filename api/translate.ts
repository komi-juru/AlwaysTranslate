/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getChannelConfig, providerTarget, settings } from "../settings";
import { splitTranslationText } from "../utils/batching";
import { IS_CUSTOM_EMOJI, IS_USER_MENTION, PROTECTED_CONTENT, shouldTranslate, UNICODE_EMOJI } from "../utils/message";
import { providerOf } from "./providers";
import { AiChannelWorker, aiWorkers } from "./worker";

export interface TranslateRequest {
    targetLang: string;
    /** Engine setting value, e.g. "gemini". */
    engine: string;
    channelId?: string;
    /** Empty for text that is not a sent message (outgoing drafts); such text is sent without waiting for a batch. */
    messageId?: string;
    /** Overrides the channel's incoming translation preferences. */
    customPrompt?: string;
}

export interface SafeTranslateRequest extends TranslateRequest {
    /** Text the user is about to send: emojis and mentions are always kept, and unchanged text is returned as is. */
    outgoing?: boolean;
    /** Called when the model returned the text unchanged (it was already in the target language). */
    onUnchanged?(): void;
}

/**
 * Translates message text, keeping mentions, links, code and emojis out of the model's hands.
 * Returns null when there is nothing to translate or no result, and the translated text otherwise.
 */
export async function safeTranslate(content: string, request: SafeTranslateRequest): Promise<string | null> {
    const { targetLang, outgoing = false, onUnchanged } = request;
    if (!shouldTranslate(content, targetLang)) return null;

    const { text, tokens } = tokenizeText(content.trim(), !outgoing && settings.store.hideEmojis, !outgoing && settings.store.hideMentions);
    const run = async () => {
        const result = await translate(text, request);
        if (!result) return null;
        if (result === text) {
            if (!outgoing) onUnchanged?.();
            return outgoing ? content : null;
        }
        return restoreTokens(result, tokens);
    };
    try {
        return await run();
    } catch (error) {
        // Retry incoming messages once if the model damaged a [tokenN] placeholder.
        if (outgoing || !(error instanceof Error) || !/protected content/i.test(error.message)) throw error;
        return run();
    }
}

/**
 * Queues text for translation on its channel's worker. Long text is split into chunks that are translated
 * together and reassembled; if any chunk fails, the whole text fails. Returns "" when there is no result.
 */
export async function translate(text: string, request: TranslateRequest): Promise<string> {
    const { channelId = "", messageId = "" } = request;
    const parts = splitTranslationText(text);
    const groupId = parts.length > 1 ? crypto.randomUUID() : undefined;
    const results = parts.map(part => part.text.trim() ? translateChunk(part.text, request, groupId) : Promise.resolve(part.text));
    // Outgoing text is waited on by the sender, so it skips the batching window.
    if (!messageId) aiWorkers.get(channelId)?.flushNow();
    const translated = await Promise.all(results);
    if (translated.some((result, index) => !result && parts[index].text.trim())) return "";
    return translated.map((result, index) => result + parts[index].separator).join("");
}

function translateChunk(text: string, request: TranslateRequest, groupId?: string): Promise<string> {
    const provider = providerOf(request.engine);
    if (!provider) return Promise.resolve("");
    const { channelId = "", messageId = "", targetLang } = request;
    const dmPrompt = request.customPrompt ?? getChannelConfig(channelId).config?.aiCustomPrompt ?? "";
    const tone = settings.store.translationTone || "natural";
    const glossary = settings.store.glossary || "";
    const target = providerTarget(provider);

    let worker = aiWorkers.get(channelId);
    if (!worker) aiWorkers.set(channelId, worker = new AiChannelWorker(channelId));
    return new Promise<string>((resolve, reject) => worker.enqueue({
        id: crypto.randomUUID(), groupId, messageId, channelId, text, targetLang, dmPrompt, tone, glossary,
        // Resolved now, so a queued request keeps the settings it was made with.
        target,
        resolve, reject
    }));
}

// ─── Protected content ───

/** Swaps mentions, links, code and custom emojis for `[tokenN]` placeholders the model must leave alone. */
function tokenizeText(text: string, hideEmojis: boolean, hideMentions: boolean): { text: string; tokens: string[]; } {
    const tokens: string[] = [];
    let result = text.replace(PROTECTED_CONTENT, match => {
        if (hideMentions && IS_USER_MENTION.test(match)) return "";
        if (hideEmojis && IS_CUSTOM_EMOJI.test(match)) return "";
        tokens.push(match);
        return `[token${tokens.length - 1}]`;
    });
    if (hideEmojis) result = result.replace(UNICODE_EMOJI, "");
    return { text: result, tokens };
}

/** Puts the protected content back; a missing, duplicated or unknown placeholder fails the translation. */
function restoreTokens(text: string, tokens: string[]): string {
    const seen = new Set<number>();
    const restored = text.replace(/\[\s*token(\d+)\s*\]/gi, (_, index: string) => {
        const id = parseInt(index, 10);
        if (tokens[id] === undefined || seen.has(id)) throw new Error("Invalid translation: damaged protected content");
        seen.add(id);
        return tokens[id];
    });
    if (seen.size !== tokens.length) throw new Error("Invalid translation: missing protected content");
    return restored;
}
