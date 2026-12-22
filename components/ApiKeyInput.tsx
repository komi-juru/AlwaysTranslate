/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { TextInput, useState } from "@webpack/common";

import { complete } from "../api/client";
import { isLoopbackEndpoint, type Provider, PROVIDER_INFO, providerOf, PROVIDERS } from "../api/providers";
import { PROVIDER_SETTINGS, providerTarget, settings } from "../settings";
import { ApiKeyField, ChoiceButtons, Expandable, FieldLabel } from "./ui";

/** A tiny request with the key being typed and the saved model and endpoint; throws if the provider refuses it. */
async function testKey(provider: Provider, apiKey: string) {
    await complete({ ...providerTarget(provider), apiKey: apiKey.trim() }, { system: "Reply with OK.", user: "hello", maxTokens: 16 });
}

const ALL_PROVIDER_SETTINGS = PROVIDERS.flatMap(provider => Object.values(PROVIDER_SETTINGS[provider]).filter(key => key !== null));

function ProviderSettings({ provider }: { provider: Provider; }) {
    const keys = PROVIDER_SETTINGS[provider];
    const values = settings.use(ALL_PROVIDER_SETTINGS) as unknown as Record<string, string | undefined>;
    const apiKey = values[keys.apiKey] ?? "";
    const model = values[keys.model] ?? "";
    const baseUrl = keys.endpoint ? values[keys.endpoint] ?? "" : "";
    const set = (key: string, value: string) => { (settings.store as unknown as Record<string, unknown>)[key] = value; };
    const isLocal = !!keys.endpoint && isLoopbackEndpoint(baseUrl.trim());

    return (
        <div>
            <FieldLabel>API key</FieldLabel>
            <ApiKeyField value={apiKey} onChange={value => set(keys.apiKey, value)} resetOn={`${provider}|${model}|${baseUrl}`}
                allowEmptyTest={isLocal} onTest={key => testKey(provider, key)} />

            <FieldLabel>Model</FieldLabel>
            <TextInput value={model} placeholder={PROVIDER_INFO[provider].model} onChange={(value: string) => set(keys.model, value)} />

            {keys.endpoint && <>
                <FieldLabel>Base URL</FieldLabel>
                <TextInput value={baseUrl} placeholder={PROVIDER_INFO[provider].endpoint} onChange={(value: string) => set(keys.endpoint, value)} />
            </>}
        </div>
    );
}

function ApiKeysContent() {
    const values = settings.use(["translationEngine", ...PROVIDERS.map(provider => PROVIDER_SETTINGS[provider].apiKey)]);
    const { translationEngine } = values;
    const hasKey = (provider: Provider) => !!(values as unknown as Record<string, string | undefined>)[PROVIDER_SETTINGS[provider].apiKey]?.trim();
    const [selected, setSelected] = useState<Provider>(providerOf(translationEngine) ?? "gemini");

    return (
        <>
            <ChoiceButtons<Provider> value={selected} onChange={setSelected} label="Translation provider"
                options={PROVIDERS.map(provider => ({ value: provider, label: PROVIDER_INFO[provider].name + (hasKey(provider) ? " ✓" : "") }))} />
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
