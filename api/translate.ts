/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { getChannelConfig, settings } from "../settings";
import { splitTranslationText } from "../utils/batching";
import { IS_CUSTOM_EMOJI, IS_USER_MENTION, PROTECTED_CONTENT, shouldTranslate, UNICODE_EMOJI } from "../utils/message";
import { AiChannelWorker, aiWorkers, resetAllWorkers } from "./worker";

export function resetTranslationQueues() {
    resetAllWorkers();
}

/**
 * Unified translation entry point with concurrency control.
 */
export async function translate(
    channelId: string,
    messageId: string,
    text: string,
    _sourceLang: string,
    targetLang: string,
    engine: string,
    apiKeys: { gemini: string, deepseek: string },
    customPrompt?: string
): Promise<string> {
    const parts = splitTranslationText(text);
    const groupId = parts.length > 1 ? crypto.randomUUID() : undefined;
    const requests = parts.map(part => part.text.trim() ? translateChunk(channelId, messageId, part.text, _sourceLang,
        targetLang, engine, apiKeys, customPrompt, groupId) : Promise.resolve(part.text));
    if (!messageId) aiWorkers.get(channelId)?.flushNow();
    const results = await Promise.all(requests);
    if (results.some((result, index) => !result && parts[index].text.trim())) return "";
    return results.map((result, index) => result + parts[index].separator).join("");
}

async function translateChunk(
    channelId: string,
    messageId: string,
    text: string,
    _sourceLang: string,
    targetLang: string,
    engine: string,
    apiKeys: { gemini: string, deepseek: string },
    customPrompt?: string,
    groupId?: string
): Promise<string> {
    if (engine?.startsWith("gemini") || engine?.startsWith("deepseek")) {
        const isDeepSeek = engine.startsWith("deepseek");
        const engineKey = isDeepSeek ? apiKeys.deepseek : apiKeys.gemini;

        const result = await new Promise<string>((resolve, reject) => {
            const { config } = getChannelConfig(channelId);
            const dmPrompt = customPrompt ?? config?.aiCustomPrompt ?? "";

            if (!aiWorkers.has(channelId)) {
                aiWorkers.set(channelId, new AiChannelWorker(channelId));
            }

            const worker = aiWorkers.get(channelId)!;
            const taskId = crypto.randomUUID();
            worker.enqueue({
                id: taskId, groupId, messageId, channelId, text, resolve, reject, targetLang, apiKey: engineKey, engine, dmPrompt,
                model: isDeepSeek ? settings.store.deepseekModel : settings.store.geminiModel,
                endpoint: isDeepSeek ? settings.store.deepseekBaseUrl : undefined
            });
        });

        return result;
    }

    // Default fallback (should not be reached unless engine is unknown)
    return Promise.resolve("");
}



// --- Tokenizer Helpers ---

function tokenizeText(text: string, hideEmojis: boolean, hideMentions: boolean): { textToTranslate: string, tokens: string[] } {
    const tokens: string[] = [];
    let textToTranslate = text.replace(PROTECTED_CONTENT, match => {
        if (hideMentions && IS_USER_MENTION.test(match)) return "";
        if (hideEmojis && IS_CUSTOM_EMOJI.test(match)) return "";
        const id = tokens.length;
        tokens.push(match);
        return `[token${id}]`;
    });
    if (hideEmojis) textToTranslate = textToTranslate.replace(UNICODE_EMOJI, "");

    return { textToTranslate, tokens };
}

function restoreTokens(text: string, tokens: string[]): string {
    const seen = new Set<number>();
    const restored = text.replace(/\[\s*token(\d+)\s*\]/gi, (match, idStr) => {
        const id = parseInt(idStr, 10);
        if (tokens[id] === undefined || seen.has(id)) throw new Error("Invalid translation: damaged protected content");
        seen.add(id);
        return tokens[id];
    });
    if (seen.size !== tokens.length) throw new Error("Invalid translation: missing protected content");
    return restored;
}

export async function safeTranslate(
    content: string,
    sourceLang: string,
    targetLang: string,
    engine: string,
    apiKeys: { gemini: string, deepseek: string },
    channelId?: string,
    messageId?: string,
    customPrompt?: string,
    outgoing = false,
    onUnchanged?: () => void
): Promise<string | null> {
    if (!shouldTranslate(content, targetLang)) return null;

    // 1. Tokenize (Extract mentions, code blocks, emojis)
    const { textToTranslate, tokens } = tokenizeText(content.trim(), !outgoing && settings.store.hideEmojis, !outgoing && settings.store.hideMentions);

    const result = await translate(
        channelId || "",
        messageId || "",
        textToTranslate,
        sourceLang,
        targetLang,
        engine,
        apiKeys,
        customPrompt
    );

    if (!result) return null;
    if (result === textToTranslate) {
        if (!outgoing) onUnchanged?.();
        return outgoing ? content : null;
    }

    // Restore tokens
    return restoreTokens(result, tokens);
}
