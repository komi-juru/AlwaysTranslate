/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * The AI providers and their defaults. This is the only list of providers: settings, the request layer,
 * the worker's queues and the UI all read it, so adding a provider starts here.
 * (No imports from settings: settings reads the defaults from this file.)
 */
export const PROVIDERS = ["gemini", "deepseek", "openai"] as const;
export type Provider = typeof PROVIDERS[number];
/** Providers that speak the OpenAI Chat Completions format, so any compatible endpoint works. */
export type ChatProvider = Exclude<Provider, "gemini">;

export interface ProviderInfo {
    name: string;
    model: string;
    /** Chat Completions URL; Gemini's host is fixed in the main process. */
    endpoint?: string;
}

export const PROVIDER_INFO: Record<Provider, ProviderInfo> = {
    gemini: { name: "Gemini", model: "gemini-3.5-flash-lite" },
    deepseek: { name: "DeepSeek", model: "deepseek-v4-flash", endpoint: "https://api.deepseek.com/chat/completions" },
    openai: { name: "OpenAI", model: "gpt-5.6-luna", endpoint: "https://api.openai.com/v1/chat/completions" }
};

/** The provider behind an engine setting, or null for "disable", "default" and unknown values. */
export function providerOf(engine: string | undefined): Provider | null {
    return PROVIDERS.find(provider => engine?.startsWith(provider)) ?? null;
}

export function isChatProvider(provider: Provider): provider is ChatProvider {
    return provider !== "gemini";
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** True for local LLM servers (Ollama, LM Studio, vLLM, etc.) on loopback without embedded credentials. */
export function isLoopbackEndpoint(endpoint: string): boolean {
    if (!endpoint) return false;
    try {
        const url = new URL(endpoint);
        return (url.protocol === "http:" || url.protocol === "https:")
            && !url.username
            && !url.password
            && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
    } catch {
        return false;
    }
}

/** Everything needed to call one provider: resolved once, so a request keeps its settings even if they change. */
export interface ProviderTarget {
    provider: Provider;
    apiKey: string;
    model: string;
    /** Empty for Gemini. */
    endpoint: string;
}
