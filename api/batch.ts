/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { GEMINI_TEMPERATURE } from "../constants";
import { Logger } from "../utils/logger";
import { complete, type CompletionRequest } from "./client";
import { ApiError } from "./errors";
import { parseModelJson } from "./json";
import { buildBatchTranslationPrompt, buildBatchUserPromptContext, buildChatSystemPrompt, buildChatUserPrompt, type ContextEntry } from "./prompt";
import { isChatProvider, PROVIDER_INFO, type ProviderTarget } from "./providers";

export interface BatchMessage {
    id: string;
    text: string;
}

export interface BatchRequest {
    target: ProviderTarget;
    messages: BatchMessage[];
    targetLang: string;
    /** The channel's translation preferences, if any. */
    customPrompt: string;
    tone?: string;
    glossary?: string;
    context?: ContextEntry[];
}

/** Gemini can be held to an exact schema: an array of `{ id, text }`. */
const GEMINI_BATCH_SCHEMA = {
    type: "ARRAY",
    items: {
        type: "OBJECT",
        properties: { id: { type: "STRING" }, text: { type: "STRING" } },
        required: ["id", "text"]
    }
};

/** Translates several messages in one request; the result has one entry per message, in the same order. */
export async function translateBatch({ target, messages, targetLang, customPrompt, tone, glossary, context }: BatchRequest, signal?: AbortSignal): Promise<BatchMessage[]> {
    if (!messages.length) return [];
    const chat = isChatProvider(target.provider);
    const promptOptions = { tone, glossary, context };
    // Gemini gets an array schema; Chat Completions only guarantee a JSON object, so those map IDs to text.
    const request: CompletionRequest = chat
        ? { system: buildChatSystemPrompt(), user: buildChatUserPrompt(targetLang, customPrompt, messages, promptOptions), json: true, maxTokens: 8192 }
        : {
            system: buildBatchTranslationPrompt(targetLang, customPrompt, promptOptions), user: buildBatchUserPromptContext(messages, context),
            json: true, geminiSchema: GEMINI_BATCH_SCHEMA, temperature: GEMINI_TEMPERATURE
        };

    const attempt = async (retryTransport: boolean): Promise<BatchMessage[]> => {
        const text = await complete(target, { ...request, retry: retryTransport }, signal);
        let parsed: unknown;
        try {
            parsed = parseModelJson(text);
        } catch (error) {
            const { name } = PROVIDER_INFO[target.provider];
            Logger.error(name, `Failed to parse JSON response: ${text.slice(0, 120)}`, error);
            throw new ApiError(`Failed to parse ${name} JSON response: ${(error as Error)?.message}`);
        }
        return validateBatchTranslations(parsed, messages, chat);
    };

    try {
        return await attempt(true);
    } catch (error) {
        // Retry once when the model returned malformed JSON or invalid batch structure (HTTP 200).
        const isFormatError = error instanceof ApiError && error.status === null && /parse|invalid api response/i.test(error.message);
        if (!isFormatError || signal?.aborted) throw error;
        return attempt(false);
    }
}

/** Checks that the model returned exactly one nonempty translation per message, and returns them in message order. */
export function validateBatchTranslations(value: unknown, messages: { id: string; }[], allowObject = false): BatchMessage[] {
    const entries = allowObject && value !== null && typeof value === "object" && !Array.isArray(value)
        ? Object.entries(value).map(([id, text]) => ({ id, text })) : value;
    if (!Array.isArray(entries)) throw new ApiError("Invalid API response: expected a translation array");
    const expected = new Set(messages.map(m => m.id));
    const results = new Map<string, string>();
    for (const entry of entries) {
        if (!entry || typeof entry.id !== "string" || typeof entry.text !== "string" || !entry.text.trim()) {
            throw new ApiError("Invalid API response: translation id and nonempty text must be strings");
        }
        if (!expected.has(entry.id)) throw new ApiError("Invalid API response: unexpected translation id");
        if (results.has(entry.id)) throw new ApiError("Invalid API response: duplicate translation id");
        results.set(entry.id, entry.text);
    }
    if (results.size !== expected.size) throw new ApiError("Invalid API response: missing translations");
    return messages.map(m => ({ id: m.id, text: results.get(m.id)! }));
}
