/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { settings } from "../settings";

export type Provider = "gemini" | "deepseek" | "openai";
export type ChatProvider = Exclude<Provider, "gemini">;
export type ApiKeys = Partial<Record<Provider, string>>;

// Both speak the OpenAI Chat Completions format, so any compatible endpoint (OpenRouter, Groq, Ollama...) works.
export const CHAT_PROVIDERS: Record<ChatProvider, { name: string; endpoint: string; model: string; }> = {
    deepseek: { name: "DeepSeek", endpoint: "https://api.deepseek.com/chat/completions", model: "deepseek-v4-flash" },
    openai: { name: "OpenAI", endpoint: "https://api.openai.com/v1/chat/completions", model: "gpt-5.6-luna" }
};

export const PROVIDER_NAMES: Record<Provider, string> = { gemini: "Gemini", deepseek: "DeepSeek", openai: "OpenAI" };

export function providerOf(engine: string | undefined): Provider | null {
    if (engine?.startsWith("gemini")) return "gemini";
    if (engine?.startsWith("deepseek")) return "deepseek";
    if (engine?.startsWith("openai")) return "openai";
    return null;
}

export function providerConfig(provider: Provider): { apiKey: string; model: string; endpoint?: string; } {
    const s = settings.store;
    switch (provider) {
        case "gemini": return { apiKey: s.geminiApiKey, model: s.geminiModel };
        case "deepseek": return { apiKey: s.deepseekApiKey, model: s.deepseekModel, endpoint: s.deepseekBaseUrl };
        case "openai": return { apiKey: s.openaiApiKey, model: s.openaiModel, endpoint: s.openaiBaseUrl };
    }
}
