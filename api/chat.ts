/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger } from "../utils/logger";
import { validateBatchTranslations } from "./batchResponse";
import { requestChat } from "./chatRequest";
import { buildChatSystemPrompt, buildChatUserPrompt } from "./geminiPrompt";
import { CHAT_PROVIDERS, type ChatProvider, providerConfig } from "./providers";

type ChatMessage = { role: "system" | "user"; content: string; };

/** Builds a Chat Completions payload with each provider's quirks. */
export function buildChatPayload(provider: ChatProvider, model: string, system: string, user: string, maxTokens: number): Record<string, unknown> {
    if (provider === "openai") {
        // Reasoning models (gpt-5*, o-series) reject temperature/max_tokens and need a low effort to stay fast.
        const reasoning = /^(gpt-5|o\d)/i.test(model);
        return {
            model,
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
            response_format: { type: "json_object" },
            max_completion_tokens: reasoning ? maxTokens + 4096 : maxTokens,
            ...(reasoning ? { reasoning_effort: "low" } : { temperature: 0.3 })
        };
    }

    // R1/Reasoner models often do NOT support the "system" role or response_format depending on provider.
    // Merge system instructions into the user message instead if it's R1.
    const isR1 = model.toLowerCase().includes("r1") || model.toLowerCase().includes("reasoner");
    const messages: ChatMessage[] = isR1
        ? [{ role: "user", content: `${system}\n\n${user}` }]
        : [{ role: "system", content: system }, { role: "user", content: user }];
    const payload: Record<string, unknown> = { model, messages, stream: false, temperature: 0.3, max_tokens: maxTokens };
    if (!isR1) {
        payload.response_format = { type: "json_object" };
        payload.thinking = { type: "disabled" }; // Explicitly disable thinking for DeepSeek V4 API
    }
    return payload;
}

export async function translateBatchWithChat(
    channelId: string,
    messages: { id: string; text: string }[],
    targetLang: string,
    apiKey: string,
    dmPrompt: string,
    modelName: string,
    signal?: AbortSignal,
    baseUrl?: string,
    provider: ChatProvider = "deepseek"
): Promise<{ id: string; text: string }[]> {
    if (!messages.length) return [];
    if (!apiKey) throw new Error("API key missing");

    const systemPrompt = buildChatSystemPrompt();
    const userPrompt = buildChatUserPrompt(targetLang, dmPrompt, messages);

    const defaults = CHAT_PROVIDERS[provider];
    const config = providerConfig(provider);
    const endpoint = baseUrl || config.endpoint || defaults.endpoint;
    const actualModelName = modelName || config.model || defaults.model;
    const payload = buildChatPayload(provider, actualModelName, systemPrompt, userPrompt, 8192);

    const res = await requestChat(provider, payload, apiKey, actualModelName, endpoint, signal);

    const resultText = (() => {
        try {
            return JSON.parse(res.data).choices?.[0]?.message?.content;
        } catch {
            return null;
        }
    })();

    if (!resultText) {
        throw new Error(`Empty response from ${defaults.name} API`);
    }

    try {
        let cleanJson = resultText.trim();
        cleanJson = cleanJson.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

        if (cleanJson.startsWith("```json")) {
            cleanJson = cleanJson.replace(/^```json\s*/, "").replace(/\s*```$/, "");
        } else if (cleanJson.startsWith("```")) {
            cleanJson = cleanJson.replace(/^```\s*/, "").replace(/\s*```$/, "");
        }

        const parsed = JSON.parse(cleanJson);

        return validateBatchTranslations(parsed, messages, true);
    } catch (e) {
        Logger.error(defaults.name, "Failed to parse JSON response", e);
        throw new Error(`Failed to parse ${defaults.name} JSON response: ` + (e as Error)?.message);
    }
}
