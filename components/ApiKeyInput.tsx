/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import ErrorBoundary from "@components/ErrorBoundary";
import { Heading as FormTitle } from "@components/Heading";
import { TextInput, useEffect, useState } from "@webpack/common";

import { requestChat } from "../api/chatRequest";
import { translateBatchWithGemini } from "../api/gemini";
import { CHAT_PROVIDERS, type ChatProvider } from "../api/providers";
import { settings } from "../settings";

function GeminiApiKeyInput({ setValue }: { setValue: (val: string) => void }) {
    const { geminiApiKey, geminiModel } = settings.use(["geminiApiKey", "geminiModel"]);
    const [show, setShow] = useState(false);
    const [validating, setValidating] = useState(false);
    const [status, setStatus] = useState<"idle"|"success"|"error">("idle");
    const [errorMsg, setErrorMsg] = useState("");

    useEffect(() => setStatus("idle"), [geminiModel]);

    const handleValidate = async () => {
        if (!geminiApiKey) return;
        setValidating(true);
        setStatus("idle");
        try {
            await translateBatchWithGemini("0", [{ id: "0", text: "hello" }], "ko", geminiApiKey, "", geminiModel);
            setStatus("success");
            setErrorMsg("");
        } catch (e) {
            setStatus("error");
            setErrorMsg((e as Error)?.message || "Invalid API Key");
        }
        setValidating(false);
    };

    return (
        <section style={{ marginBottom: "20px" }}>
            <FormTitle>Gemini API Key</FormTitle>
        <div style={{ marginTop: "8px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
                <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                    <TextInput
                        type={show ? "text" : "password"}
                        value={geminiApiKey}
                        onChange={(val: string) => {
                            settings.store.geminiApiKey = val;
                            setValue(val);
                            setStatus("idle");
                        }}
                        placeholder="Enter API Key..."
                    />
                </div>
                <Button
                    size="small"
                    variant="secondary"
                    onClick={() => setShow(!show)}
                    style={{ height: "40px", minWidth: "80px", padding: "0 16px" }}
                >
                    {show ? "Hide" : "Show"}
                </Button>
                <Button
                    size="small"
                    variant={status === "success" ? "positive" : status === "error" ? "dangerPrimary" : "primary"}
                    onClick={handleValidate}
                    disabled={validating || !geminiApiKey}
                    style={{ height: "40px", minWidth: "80px", padding: "0 16px" }}
                >
                    {validating ? "Testing..." : (status === "success" ? "Valid!" : (status === "error" ? "Failed" : "Test Key"))}
                </Button>
            </div>
            {status === "error" && (
                <div style={{ marginTop: "8px", color: "var(--text-danger)" }}>
                    {errorMsg}
                </div>
            )}
            {status === "success" && (
                <div style={{ marginTop: "8px", color: "var(--text-positive)" }}>
                    Key verified.
                </div>
            )}


        </div>
        </section>
    );
}

function ChatApiKeyInput({ provider }: { provider: ChatProvider; }) {
    const keys = { apiKey: `${provider}ApiKey`, baseUrl: `${provider}BaseUrl`, model: `${provider}Model` } as const;
    const values = settings.use([keys.apiKey, keys.baseUrl, keys.model]);
    const apiKey: string = values[keys.apiKey];
    const baseUrl: string = values[keys.baseUrl];
    const model: string = values[keys.model];
    const defaults = CHAT_PROVIDERS[provider];
    const [show, setShow] = useState(false);
    const [validating, setValidating] = useState(false);
    const [status, setStatus] = useState<"idle"|"success"|"error">("idle");
    const [errorMsg, setErrorMsg] = useState("");

    useEffect(() => setStatus("idle"), [model]);

    const handleValidate = async () => {
        if (!apiKey) return;
        setValidating(true);
        setStatus("idle");
        try {
            const modelName = model || defaults.model;
            await requestChat(provider, {
                model: modelName,
                messages: [{ role: "user", content: "hello" }]
            }, apiKey, modelName, baseUrl || defaults.endpoint);
            setStatus("success");
            setErrorMsg("");
        } catch (e) {
            setStatus("error");
            setErrorMsg((e as Error)?.message || "Invalid API Key");
        }
        setValidating(false);
    };

    return (
        <section style={{ marginBottom: "20px" }}>
            <FormTitle>{defaults.name} API Key</FormTitle>
        <div style={{ marginTop: "8px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
                <div style={{ flex: "1 1 180px", minWidth: 0 }}>
                    <TextInput
                        type={show ? "text" : "password"}
                        value={apiKey}
                        onChange={(val: string) => {
                            settings.store[keys.apiKey] = val;
                            setStatus("idle");
                        }}
                        placeholder="Enter API Key..."
                    />
                </div>
                <Button
                    size="small"
                    variant="secondary"
                    onClick={() => setShow(!show)}
                    style={{ height: "40px", minWidth: "80px", padding: "0 16px" }}
                >
                    {show ? "Hide" : "Show"}
                </Button>
                <Button
                    size="small"
                    variant={status === "success" ? "positive" : status === "error" ? "dangerPrimary" : "primary"}
                    onClick={handleValidate}
                    disabled={validating || !apiKey}
                    style={{ height: "40px", minWidth: "80px", padding: "0 16px" }}
                >
                    {validating ? "Testing..." : (status === "success" ? "Valid!" : (status === "error" ? "Failed" : "Test Key"))}
                </Button>
            </div>
            {status === "error" && (
                <div style={{ marginTop: "8px", color: "var(--text-danger)" }}>
                    {errorMsg}
                </div>
            )}
            {status === "success" && (
                <div style={{ marginTop: "8px", color: "var(--text-positive)" }}>
                    Key verified.
                </div>
            )}

            <div style={{ marginTop: "16px", marginBottom: "4px", fontSize: "12px", color: "var(--text-muted)", textTransform: "uppercase", fontWeight: 700 }}>
                Base URL
            </div>
            <TextInput
                type="text"
                value={baseUrl}
                onChange={(val: string) => {
                    settings.store[keys.baseUrl] = val;
                    setStatus("idle");
                }}
                placeholder={defaults.endpoint}
            />

        </div>
        </section>
    );
}

export const ApiKeysManager = ErrorBoundary.wrap(function ApiKeysManager() {
    const [expanded, setExpanded] = useState(false);
    const { geminiModel, deepseekModel, openaiModel } = settings.use(["geminiModel", "deepseekModel", "openaiModel"]);
    const engines = [
        { name: "Gemini", model: geminiModel, setModel: (value: string) => { settings.store.geminiModel = value; }, input: <GeminiApiKeyInput setValue={() => {}} /> },
        { name: "DeepSeek", model: deepseekModel, setModel: (value: string) => { settings.store.deepseekModel = value; }, input: <ChatApiKeyInput provider="deepseek" /> },
        { name: "OpenAI", model: openaiModel, setModel: (value: string) => { settings.store.openaiModel = value; }, input: <ChatApiKeyInput provider="openai" /> },
    ];

    return (
        <section className="bat-settings-section" aria-label="API keys">
            <Button size="small" variant="secondary"
                aria-expanded={expanded} aria-controls="bat-api-keys"
                onClick={() => setExpanded(value => !value)}>
                {expanded ? "▾ API keys" : "▸ API keys"}
            </Button>
            <div id="bat-api-keys" hidden={!expanded}>
                {engines.map(({ name, model, setModel, input }) => (
                    <section key={name} style={{ padding: "16px 0", borderBottom: "1px solid var(--border-subtle)" }}>
                        {input}
                        {setModel && (
                            <div>
                                <FormTitle>Model</FormTitle>
                                <TextInput value={model} onChange={setModel} placeholder="Model ID" />
                            </div>
                        )}
                    </section>
                ))}
            </div>
        </section>
    );
}, { noop: true });
