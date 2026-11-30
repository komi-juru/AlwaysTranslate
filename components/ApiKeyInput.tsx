/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { TextInput, useEffect, useState } from "@webpack/common";

import { requestChat } from "../api/chatRequest";
import { translateBatchWithGemini } from "../api/gemini";
import { CHAT_PROVIDERS, type Provider, PROVIDER_NAMES, providerOf } from "../api/providers";
import { settings } from "../settings";

const PROVIDERS: Provider[] = ["gemini", "deepseek", "openai"];
const DEFAULT_MODELS: Record<Provider, string> = {
    gemini: "gemini-3.5-flash-lite",
    deepseek: CHAT_PROVIDERS.deepseek.model,
    openai: CHAT_PROVIDERS.openai.model
};

type Status = { state: "idle" | "testing" | "ok" | "error"; message?: string; };

async function testKey(provider: Provider, apiKey: string, model: string, baseUrl: string) {
    if (provider === "gemini") {
        await translateBatchWithGemini("0", [{ id: "0", text: "hello" }], "ko", apiKey, "", model);
        return;
    }
    await requestChat(provider, { model, messages: [{ role: "user", content: "hello" }] },
        apiKey, model, baseUrl || CHAT_PROVIDERS[provider].endpoint);
}

function ProviderSettings({ provider }: { provider: Provider; }) {
    const keys = { apiKey: `${provider}ApiKey`, model: `${provider}Model`, baseUrl: `${provider}BaseUrl` } as const;
    const store = settings.use(["geminiApiKey", "geminiModel", "deepseekApiKey", "deepseekModel", "deepseekBaseUrl", "openaiApiKey", "openaiModel", "openaiBaseUrl"]);
    const values: Record<string, string | undefined> = store;
    const apiKey = values[keys.apiKey] ?? "";
    const model = values[keys.model] ?? "";
    const baseUrl = values[keys.baseUrl] ?? "";
    const [show, setShow] = useState(false);
    const [status, setStatus] = useState<Status>({ state: "idle" });

    useEffect(() => setStatus({ state: "idle" }), [provider, apiKey, model, baseUrl]);

    const set = (key: string, value: string) => { (settings.store as Record<string, unknown>)[key] = value; };
    const runTest = async () => {
        setStatus({ state: "testing" });
        try {
            await testKey(provider, apiKey.trim(), model || DEFAULT_MODELS[provider], baseUrl);
            setStatus({ state: "ok" });
        } catch (e) {
            setStatus({ state: "error", message: (e as Error)?.message || "Invalid API key" });
        }
    };

    return (
        <div className="bat-provider">
            <label className="bat-provider-label">API key</label>
            <div className="bat-provider-row">
                <div className="bat-provider-grow">
                    <TextInput type={show ? "text" : "password"} value={apiKey} placeholder="Enter API key..."
                        onChange={(value: string) => set(keys.apiKey, value)} />
                </div>
                <Button size="small" variant="secondary" onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</Button>
                <Button size="small"
                    variant={status.state === "ok" ? "positive" : status.state === "error" ? "dangerPrimary" : "primary"}
                    disabled={!apiKey || status.state === "testing"} onClick={runTest}>
                    {status.state === "testing" ? "Testing..." : status.state === "ok" ? "Valid" : status.state === "error" ? "Failed" : "Test"}
                </Button>
            </div>
            {status.state === "error" && <div className="bat-provider-error">{status.message}</div>}

            <label className="bat-provider-label">Model</label>
            <TextInput value={model} placeholder={DEFAULT_MODELS[provider]} onChange={(value: string) => set(keys.model, value)} />

            {provider !== "gemini" && (
                <details className="bat-provider-advanced" open={!!baseUrl && baseUrl !== CHAT_PROVIDERS[provider].endpoint}>
                    <summary>Advanced</summary>
                    <label className="bat-provider-label">Base URL (any OpenAI-compatible API)</label>
                    <TextInput value={baseUrl} placeholder={CHAT_PROVIDERS[provider].endpoint} onChange={(value: string) => set(keys.baseUrl, value)} />
                </details>
            )}
        </div>
    );
}

export const ApiKeysManager = ErrorBoundary.wrap(function ApiKeysManager() {
    const { translationEngine, geminiApiKey, deepseekApiKey, openaiApiKey } =
        settings.use(["translationEngine", "geminiApiKey", "deepseekApiKey", "openaiApiKey"]);
    const hasKey: Record<Provider, boolean> = { gemini: !!geminiApiKey, deepseek: !!deepseekApiKey, openai: !!openaiApiKey };
    const [expanded, setExpanded] = useState(false);
    const [selected, setSelected] = useState<Provider>(providerOf(translationEngine) ?? "gemini");

    return (
        <section className="bat-settings-section" aria-label="API keys">
            <Button size="small" variant="secondary" aria-expanded={expanded} aria-controls="bat-api-keys"
                onClick={() => setExpanded(value => !value)}>
                {expanded ? "▾ API keys" : "▸ API keys"}
            </Button>
            <div id="bat-api-keys" hidden={!expanded}>
                <div className="bat-provider-tabs" role="tablist">
                    {PROVIDERS.map(provider => (
                        <Button key={provider} size="small" role="tab" aria-selected={selected === provider}
                            variant={selected === provider ? "primary" : "secondary"} onClick={() => setSelected(provider)}>
                            {PROVIDER_NAMES[provider]}{hasKey[provider] ? " ✓" : ""}
                        </Button>
                    ))}
                </div>
                <ProviderSettings provider={selected} />
            </div>
        </section>
    );
}, { noop: true });
