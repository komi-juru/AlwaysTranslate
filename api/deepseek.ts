/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { settings } from "../settings";
import { Logger } from "../utils/logger";
import { validateBatchTranslations } from "./batchResponse";
import { requestDeepSeek } from "./deepseekRequest";
import { buildDeepSeekSystemPrompt, buildDeepSeekUserPrompt } from "./geminiPrompt";

const Native = VencordNative.pluginHelpers.AlwaysTranslate as PluginNative<typeof import("../native")>;

export async function translateBatchWithDeepSeek(
    channelId: string,
    messages: { id: string; text: string }[],
    targetLang: string,
    apiKey: string,
    dmPrompt: string,
    modelName: string,
    signal?: AbortSignal,
    baseUrl?: string
): Promise<{ id: string; text: string }[]> {
    if (!messages.length) return [];
    if (!apiKey) throw new Error("API key missing");

    const systemPrompt = buildDeepSeekSystemPrompt();
    const userPrompt = buildDeepSeekUserPrompt(targetLang, dmPrompt, messages);

    const endpoint = baseUrl || settings.store.deepseekBaseUrl || "https://api.deepseek.com/chat/completions";
    const actualModelName = modelName || settings.store.deepseekModel || "deepseek-v4-flash";

    const isR1 = actualModelName.toLowerCase().includes("r1") || actualModelName.toLowerCase().includes("reasoner");

    // R1/Reasoner models often do NOT support the "system" role or response_format depending on provider.
    // Merge system instructions into the user message instead if it's R1.
    const chatMessages = isR1
        ? [{ role: "user", content: `${systemPrompt}\n\n${userPrompt}` }]
        : [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
        ];

    const payload: Record<string, unknown> = {
        model: actualModelName,
        messages: chatMessages,
        stream: false,
        temperature: 0.3,
        max_tokens: 8192
    };

    if (!isR1) {
        payload.response_format = { type: "json_object" };
        payload.thinking = { type: "disabled" }; // Explicitly disable thinking for DeepSeek V4 API
    }

    const res = await requestDeepSeek(payload, apiKey, actualModelName, endpoint, signal);

    const resultText = (() => {
        try {
            return JSON.parse(res.data).choices?.[0]?.message?.content;
        } catch {
            return null;
        }
    })();

    if (!resultText) {
        throw new Error("Empty response from DeepSeek API");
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
        Logger.error("DeepSeek", "Failed to parse JSON response", e);
        throw new Error("Failed to parse DeepSeek JSON response: " + (e as Error)?.message);
    }
}

export async function getDeepSeekBalance(apiKey: string): Promise<string | null> {
    if (!apiKey) return null;
    try {
        const response = await Native.batDeepSeekBalanceFetch(apiKey);
        if (!response.ok) {
            Logger.warn("DeepSeek", `Balance request failed (HTTP ${response.status})`);
            return null;
        }
        const data = JSON.parse(response.data);
        const info = data?.is_available ? data.balance_infos?.[0] : null;
        return info ? `${info.total_balance} ${info.currency}` : null;
    } catch (e) {
        Logger.warn("DeepSeek", "Balance request failed", e);
        return null;
    }
}
