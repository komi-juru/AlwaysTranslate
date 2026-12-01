/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { TextInput, useState } from "@webpack/common";

import { requestChat } from "../api/chatRequest";
import { translateBatchWithGemini } from "../api/gemini";
import { CHAT_PROVIDERS, type Provider, PROVIDER_NAMES, providerOf } from "../api/providers";
import { settings } from "../settings";
import { ApiKeyField, ChoiceButtons, Expandable, FieldLabel } from "../shared/ui";

const PROVIDERS: Provider[] = ["gemini", "deepseek", "openai"];
const DEFAULT_MODELS: Record<Provider, string> = {
    gemini: "gemini-3.5-flash-lite",
    deepseek: CHAT_PROVIDERS.deepseek.model,
    openai: CHAT_PROVIDERS.openai.model
};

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
    const set = (key: string, value: string) => { (settings.store as Record<string, unknown>)[key] = value; };

    return (
        <div>
            <FieldLabel>API key</FieldLabel>
            <ApiKeyField value={apiKey} onChange={value => set(keys.apiKey, value)} resetOn={`${provider}|${model}|${baseUrl}`}
                onTest={key => testKey(provider, key, model || DEFAULT_MODELS[provider], baseUrl)} />

            <FieldLabel>Model</FieldLabel>
            <TextInput value={model} placeholder={DEFAULT_MODELS[provider]} onChange={(value: string) => set(keys.model, value)} />

            {provider !== "gemini" && <>
                <FieldLabel>Base URL (any OpenAI-compatible API)</FieldLabel>
                <TextInput value={baseUrl} placeholder={CHAT_PROVIDERS[provider].endpoint} onChange={(value: string) => set(keys.baseUrl, value)} />
            </>}
        </div>
    );
}

function ApiKeysContent() {
    const { translationEngine, geminiApiKey, deepseekApiKey, openaiApiKey } =
        settings.use(["translationEngine", "geminiApiKey", "deepseekApiKey", "openaiApiKey"]);
    const hasKey: Record<Provider, boolean> = { gemini: !!geminiApiKey, deepseek: !!deepseekApiKey, openai: !!openaiApiKey };
    const [selected, setSelected] = useState<Provider>(providerOf(translationEngine) ?? "gemini");

    return (
        <>
            <ChoiceButtons<Provider> value={selected} onChange={setSelected}
                options={PROVIDERS.map(provider => ({ value: provider, label: PROVIDER_NAMES[provider] + (hasKey[provider] ? " ✓" : "") }))} />
            <ProviderSettings provider={selected} />
        </>
    );
}

export const ApiKeysManager = ErrorBoundary.wrap(function ApiKeysManager() {
    return (
        <Expandable header="API keys">
            <ApiKeysContent />
        </Expandable>
    );
}, { noop: true });
