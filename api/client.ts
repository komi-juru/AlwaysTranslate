/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { Logger } from "../utils/logger";
import { requestScope, withRequestBackoff } from "./backoff";
import { ApiError, DESKTOP_ONLY_MESSAGE, httpError } from "./errors";
import { nativeRequest } from "./nativeRequest";
import { getNativePlugin } from "./platform";
import { type ChatProvider, isChatProvider, isLoopbackEndpoint, PROVIDER_INFO, type ProviderTarget } from "./providers";

type NativeBridge = PluginNative<typeof import("../native")>;

function nativeBridge(): NativeBridge {
    const bridge = getNativePlugin() as NativeBridge | null;
    if (!bridge) throw new ApiError(DESKTOP_ONLY_MESSAGE);
    return bridge;
}

/** One prompt for one provider. Each provider's request format and quirks stay inside this file. */
export interface CompletionRequest {
    system: string;
    user: string;
    /** Ask for JSON output. */
    json?: boolean;
    /** Gemini only: the exact JSON shape to return. */
    geminiSchema?: object;
    /** Chat providers only. */
    maxTokens?: number;
    temperature?: number;
    /** Automatically retry once on transient server/network/empty errors (default true). */
    retry?: boolean;
}

function isRetryableTransportError(error: unknown): boolean {
    if (!(error instanceof ApiError)) return false;
    if (error.status !== null && error.status >= 500) return true;
    if (error.status === -1 && !/timed out|cancel|abort/i.test(error.message)) return true;
    return error.status === null && /empty response/i.test(error.message);
}

/**
 * Sends a prompt and returns the model's text. Requests go through the main process (so API keys never touch
 * page-level fetch), are paused by the backoff while a provider is failing, and throw `ApiError` on failure.
 */
export async function complete(target: ProviderTarget, request: CompletionRequest, signal?: AbortSignal): Promise<string> {
    const { provider, apiKey, endpoint } = target;
    if (!apiKey && !(isChatProvider(provider) && isLoopbackEndpoint(endpoint))) {
        throw new ApiError(`${PROVIDER_INFO[provider].name} API key missing`);
    }
    nativeBridge();
    const run = () => isChatProvider(provider)
        ? completeChat({ ...target, provider }, request, signal)
        : completeGemini(target, request, signal);

    return withRequestBackoff(requestScope(target), async () => {
        try {
            return await run();
        } catch (error) {
            if (request.retry === false || signal?.aborted || !isRetryableTransportError(error)) throw error;
            return run();
        }
    });
}

// ─── Gemini ───

interface GeminiResponse {
    candidates?: { content?: { parts?: { text?: string; }[]; }; finishReason?: string; }[];
    promptFeedback?: { blockReason?: string; };
}

function geminiThinkingConfig(model: string): { thinkingBudget: number } | { thinkingLevel: string } | undefined {
    if (/pro/i.test(model)) return undefined;
    if (/^gemini-3/i.test(model)) return { thinkingLevel: "MINIMAL" };
    if (/^gemini-2\.5/i.test(model)) return { thinkingBudget: 0 };
    return undefined;
}

async function completeGemini({ apiKey, model }: ProviderTarget, request: CompletionRequest, signal?: AbortSignal): Promise<string> {
    const thinkingConfig = geminiThinkingConfig(model);
    const payload = {
        systemInstruction: { parts: [{ text: request.system }] },
        contents: [{ role: "user", parts: [{ text: request.user }] }],
        generationConfig: {
            temperature: request.temperature ?? 0.3,
            ...(thinkingConfig && { thinkingConfig }),
            ...(request.json && { responseMimeType: "application/json" }),
            ...(request.geminiSchema && { responseSchema: request.geminiSchema })
        }
    };
    const res = await nativeRequest(id => nativeBridge().batGeminiFetch(model, apiKey, JSON.stringify(payload), id), signal);
    if (!res.ok) {
        throw res.status === 429 ? geminiRateLimitError(String(res.data), res.retryAfter) : httpError(res.status, String(res.data), res.retryAfter);
    }

    const data = parseBody<GeminiResponse>(res.data, "Gemini");
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) {
        Logger.warn("Gemini", "Safety filter triggered or empty response", data);
        const blocked = data?.promptFeedback?.blockReason || ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST"].includes(data?.candidates?.[0]?.finishReason ?? "");
        throw new ApiError(blocked ? "Response blocked by safety filters" : "Empty response from Gemini API");
    }
    return text.trim();
}

/** Gemini reports per-day quota exhaustion and its own retry delay inside the 429 error details. */
function geminiRateLimitError(raw: string, retryAfter: string | null): ApiError {
    const error = httpError(429, raw, retryAfter);
    let details = raw;
    try {
        const body = JSON.parse(raw);
        details = String(body?.error?.message ?? "") + " " + JSON.stringify(body?.error?.details ?? []);
    } catch { }
    const retryDelay = details.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
    if (retryDelay) error.retryAfterMs = Math.max(error.retryAfterMs, Number(retryDelay[1]) * 1000);
    if (/per ?day|daily/i.test(details)) {
        error.dailyQuota = true;
        error.message = "Daily quota reached.";
    }
    return error;
}

// ─── Chat Completions (DeepSeek, OpenAI and compatible APIs) ───

type ChatMessage = { role: "system" | "user"; content: string; };

/** Deploy's OpenAI-compatible API rejects response_format and uses reasoning_effort instead of DeepSeek's thinking switch. */
function isDeployEndpoint(endpoint: string): boolean {
    try {
        return /(^|\.)deploy\.com$/i.test(new URL(endpoint).hostname);
    } catch {
        return false;
    }
}

/** A Chat Completions payload, with each provider's quirks. */
export function buildChatPayload(provider: ChatProvider, model: string, system: string, user: string, maxTokens: number, json = true, temperature = 0.3, endpoint = ""): Record<string, unknown> {
    if (provider === "openai") {
        // Disable reasoning on gpt-5*; o-series rejects "none" so keep "low" as minimum.
        const isGpt5 = /^gpt-5/i.test(model);
        const isOSeries = /^o\d/i.test(model);
        const reasoning = isGpt5 || isOSeries;
        return {
            model,
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
            ...(json && { response_format: { type: "json_object" } }),
            max_completion_tokens: isOSeries ? maxTokens + 4096 : maxTokens,
            ...(reasoning ? { reasoning_effort: isGpt5 ? "none" : "low" } : { temperature })
        };
    }

    // R1/Reasoner models often reject the system role and response_format, so instructions go into the user message.
    const reasoner = /r1|reasoner/i.test(model);
    const messages: ChatMessage[] = reasoner
        ? [{ role: "user", content: `${system}\n\n${user}` }]
        : [{ role: "system", content: system }, { role: "user", content: user }];
    const payload: Record<string, unknown> = { model, messages, stream: false, temperature, max_tokens: maxTokens };
    if (!reasoner) {
        if (isDeployEndpoint(endpoint)) {
            payload.reasoning_effort = "none"; // Deploy defaults to thinking high and rejects response_format.
        } else {
            if (json) payload.response_format = { type: "json_object" };
            payload.thinking = { type: "disabled" }; // DeepSeek V4 thinks by default; translations don't need it.
        }
    }
    return payload;
}

async function completeChat(target: ProviderTarget & { provider: ChatProvider; }, request: CompletionRequest, signal?: AbortSignal): Promise<string> {
    const { provider, apiKey, model, endpoint } = target;
    const payload = buildChatPayload(provider, model, request.system, request.user, request.maxTokens ?? 1024, request.json, request.temperature, endpoint);
    const res = await nativeRequest(id => nativeBridge().batChatFetch(endpoint, apiKey, JSON.stringify(payload), id), signal);
    if (!res.ok) throw httpError(res.status, String(res.data), res.retryAfter);

    const content = parseBody<{ choices?: { message?: { content?: string; }; }[]; }>(res.data, PROVIDER_INFO[provider].name)?.choices?.[0]?.message?.content;
    if (!content?.trim()) throw new ApiError(`Empty response from ${PROVIDER_INFO[provider].name} API`);
    return content.trim();
}

function parseBody<T>(data: string, name: string): T | null {
    try {
        return JSON.parse(data);
    } catch (error) {
        Logger.warn(name, "Failed to parse API response", error);
        throw new ApiError(`${name} returned an invalid response: ${error instanceof Error ? error.message : error}`);
    }
}
