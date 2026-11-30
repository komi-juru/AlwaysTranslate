/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { GEMINI_TEMPERATURE } from "../constants";
import { settings } from "../settings";
import { Logger } from "../utils/logger";
import { withRequestBackoff } from "./backoff";
import { validateBatchTranslations } from "./batchResponse";
import { httpError } from "./errors";
import { buildBatchTranslationPrompt, buildBatchUserPromptContext } from "./geminiPrompt";
import { nativeRequest } from "./nativeRequest";

const Native = VencordNative.pluginHelpers.AlwaysTranslate as PluginNative<typeof import("../native")>;

export interface PartialMessage {
    id: string;
    content: string;
    author?: { username?: string };
}

const getApiUrl = (modelName?: string) => {
    const model = modelName || settings.store.geminiModel || "gemini-3.1-flash-lite";
    return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
};


/** The request body sent to generateContent (contents, generation config, safety settings). */
type GeminiPayload = Record<string, unknown>;

interface GeminiResponse {
    candidates?: { content?: { parts?: { text?: string; }[]; }; finishReason?: string; }[];
    promptFeedback?: { blockReason?: string; };
}

/** Gemini reports per-day quota exhaustion and its own retry delay inside the 429 error details. */
function geminiRateLimitError(raw: string, retryAfter: string | null) {
    const error = httpError(429, raw, retryAfter) as ReturnType<typeof httpError> & { dailyQuota?: boolean };
    let details = "";
    try {
        const body = JSON.parse(raw);
        details = String(body?.error?.message ?? "") + " " + JSON.stringify(body?.error?.details ?? []);
    } catch {
        details = raw;
    }
    const retryDelay = details.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
    if (retryDelay) error.retryAfterMs = Math.max(error.retryAfterMs, Number(retryDelay[1]) * 1000);
    if (/per ?day|daily/i.test(details)) {
        error.dailyQuota = true;
        error.message = "Daily quota reached.";
    }
    return error;
}

// --- Helper: Unified API Fetch & Error Handling ---
export function fetchGeminiAPI(payload: GeminiPayload, engine: string, apiKey: string, signal?: AbortSignal): Promise<string> {
    apiKey = apiKey.trim();
    return withRequestBackoff({ engine: "gemini", apiKey, model: engine || settings.store.geminiModel, endpoint: getApiUrl(engine) },
        () => fetchGeminiResponse(payload, engine, apiKey, signal));
}

async function fetchGeminiResponse(payload: GeminiPayload, engine: string, apiKey: string, signal?: AbortSignal): Promise<string> {
    if (!apiKey) throw new Error("Gemini API Key is missing.");

    const apiUrl = getApiUrl(engine);

    let res;
    try {
        res = await nativeRequest(id => Native.batGeminiFetch(apiUrl, apiKey, JSON.stringify(payload), id), signal);
    } catch (e) {
        Logger.warn("Gemini", "Network error during fetch", e);
        throw e;
    }

    if (!res.ok) {
        throw res.status === 429 ? geminiRateLimitError(String(res.data), res.retryAfter) : httpError(res.status, String(res.data), res.retryAfter);
    }

    let data: GeminiResponse | null;
    try {
        data = JSON.parse(res.data);
    } catch (e) {
        Logger.warn("Gemini", "Failed to parse API response", e);
        throw new Error(`Gemini returned an invalid response: ${e instanceof Error ? e.message : e}`);
    }
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
        Logger.warn("Gemini", "Safety filter triggered or empty response", data);
        const blocked = data?.promptFeedback?.blockReason || ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST"].includes(data?.candidates?.[0]?.finishReason ?? "");
        throw new Error(blocked ? "Response blocked by safety filters" : "Empty response from Gemini API");
    }
    return text.trim();
}

export async function translateBatchWithGemini(
    channelId: string,
    messagesToTranslate: { id: string, text: string }[],
    targetLang: string,
    apiKey: string,
    customPrompt: string,
    engine: string,
    signal?: AbortSignal
): Promise<{ id: string, text: string }[]> {
    const systemInstruction = buildBatchTranslationPrompt(targetLang, customPrompt);
    const userPrompt = buildBatchUserPromptContext(messagesToTranslate);

    const payload = {
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        generationConfig: {
            temperature: GEMINI_TEMPERATURE,
            responseMimeType: "application/json",
            responseSchema: {
                type: "ARRAY",
                items: {
                    type: "OBJECT",
                    properties: {
                        id: { type: "STRING" },
                        text: { type: "STRING" }
                    },
                    required: ["id", "text"]
                }
            }
        }
    };

    const text = await fetchGeminiAPI(payload, engine, apiKey, signal);

    // Extract JSON array using regex to bypass conversational filler
    let jsonStr = text;
    const match = text.match(/\[\s*\{[\s\S]*\}\s*\]/);
    if (match) {
        jsonStr = match[0];
    } else {
        // Fallback: aggressive trim
        jsonStr = text.replace(/^[\s\S]*?(?=\[\s*\{)/, "").replace(/\][\s\S]*$/, "]");
    }

    try {
        let parsed: unknown;
        try {
            parsed = JSON.parse(jsonStr.trim());
        } catch {
            jsonStr = jsonStr.replace(/"text"\s*:\s*"([\s\S]*?)"(?=\s*\})/g, (match, p1) => {
                const fixedText = p1
                    .replace(/\\"/g, '"') // Unescape already escaped quotes to avoid double escaping
                    .replace(/"/g, '\\"') // Escape all quotes
                    .replace(/\n/g, "\\n") // Escape literal newlines
                    .replace(/\r/g, "\\r") // Escape literal carriage returns
                    .replace(/\t/g, "\\t"); // Escape literal tabs
                return `"text": "${fixedText}"`;
            });

            parsed = JSON.parse(jsonStr.trim());
        }
        return validateBatchTranslations(parsed, messagesToTranslate);
    } catch (e) {
        Logger.error(
            "GeminiBatch",
            `JSON parse error for batch array. Matched text: ${jsonStr.slice(0, 120)} | Raw text: ${text.slice(0, 120)}`,
            e
        );
        throw new Error(`Failed to parse Gemini API batch array: ${(e as Error)?.message}. Extracted: ${jsonStr.slice(0, 50)}...`);
    }
}
