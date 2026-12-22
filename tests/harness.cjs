/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Shared test setup. Run every test file from a Vencord checkout with:
//   node --test "src/userplugins/alwaysTranslate/tests/*.test.cjs"
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const ts = require(process.env.ALWAYS_TRANSLATE_TYPESCRIPT || "typescript");
const root = path.resolve(__dirname, "..");
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };

function environment(extra = {}, options = {}) {
    const store = { geminiApiKey: "key", deepseekApiKey: "key", geminiModel: "gemini-a", deepseekModel: "deepseek-a", deepseekBaseUrl: "https://example.test", channelList: [], ...extra };
    const native = {};
    const dataStore = { values: new Map(), get: async key => dataStore.values.get(key), set: async (key, value) => { dataStore.values.set(key, structuredClone(value)); } };
    const mocks = {
        "@api/DataStore": dataStore,
        "settings.ts": {
            settings: { store },
            getChannelConfig: id => ({ allowed: true, config: store.channelList.find(c => c.id === id) }),
            effectiveEngine: config => !config?.engine || config.engine === "default" ? store.translationEngine : config.engine,
            // Same resolution as settings.ts: trimmed fields, provider defaults for empty ones.
            providerTarget: provider => {
                const info = load("api/providers.ts").PROVIDER_INFO[provider];
                return {
                    provider, apiKey: (store[provider + "ApiKey"] ?? "").trim(), model: (store[provider + "Model"] ?? "").trim() || info.model,
                    endpoint: provider === "gemini" ? "" : (store[provider + "BaseUrl"] ?? "").trim() || info.endpoint
                };
            }
        },
        "utils/logger.ts": { Logger: { warn() {}, error() {}, info() {} } },
        "api/notify.ts": { reportTranslationError() {}, showApiToast() {}, describeTranslationError: error => error?.backoffUntil ? error.message : load("api/errors.ts").describeApiError(error?.status ?? null, error?.code ?? null, error?.message ?? String(error)) },
        // translateBatch({ target, messages, targetLang, customPrompt }, signal)
        "api/batch.ts": { translateBatch: async ({ messages }) => messages.map(m => ({ id: m.id, text: "translated:" + m.text })) },
        "@webpack/common": {
            useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
            useEffect: () => {},
            useRef: value => ({ current: value }),
            useStateFromStores: (_, fn) => fn(),
            ApplicationStore: { getApplication: () => undefined }
        },
        "electron": {}
    };
    const modules = new Map();
    const window = new EventTarget();
    const elements = new Map();
    const document = { documentElement: { lang: "ko" }, body: { classList: { add() {}, remove() {} } }, getElementById: id => elements.get(id) ?? null };
    function load(file) {
        if (mocks[file]) return mocks[file];
        if (modules.has(file)) return modules.get(file).exports;
        const module = { exports: {} }; modules.set(file, module);
        const filename = path.join(root, file);
        const code = ts.transpileModule(fs.readFileSync(filename, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
        function localRequire(id) {
            if (mocks[id]) return mocks[id];
            if (!id.startsWith(".")) return require(id);
            let relative = path.relative(root, path.resolve(path.dirname(filename), id)).replaceAll("\\", "/");
            if (!path.extname(relative)) relative += ".ts";
            return load(relative);
        }
        const bridge = options.web ? { pluginHelpers: {} } : { pluginHelpers: { AlwaysTranslate: native } };
        new Function("require", "module", "exports", "window", "VencordNative", "document", code)(localRequire, module, module.exports, window, bridge, document);
        return module.exports;
    }
    return { store, native, dataStore, mocks, load, window, document, elements };
}

function task(id, text = id, messageId = "123456789012345678") {
    const result = deferred();
    // A failed task resolves to "" here, so tests can await `result` for both outcomes.
    return {
        id, text, messageId, channelId: "123", targetLang: "ko", dmPrompt: "",
        target: { provider: "gemini", apiKey: "key", model: "gemini-a", endpoint: "" },
        resolve: result.resolve, reject: () => result.resolve(""), result: result.promise
    };
}

function outgoingEnvironment() {
    const e = environment({ translateOutgoing: true, previewOutgoing: true, targetLang: "ko", translationEngine: "gemini", channelList: [{ id: "123", lang: "en" }] });
    let selected = "123", draft = "안녕하세요", calls = 0, notices = [];
    const actions = [], requests = [], pending = deferred(), outgoingWrites = [];
    Object.assign(e.mocks["@webpack/common"], {
        SelectedChannelStore: { getChannelId: () => selected },
        DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => draft, addChangeListener() {}, removeChangeListener() {} },
        ReactDOM: { flushSync: fn => fn() },
        ComponentDispatch: { dispatchToLastSubscribed: (event, data) => {
            actions.push([event, data]); draft = event === "CLEAR_TEXT" ? "" : draft + data.rawText;
        } }
    });
    e.mocks["api/translate.ts"] = { safeTranslate: (...args) => { calls++; requests.push(args); return pending.promise; } };
    e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    e.mocks["utils/cache.ts"] = { TranslationCache: { getInstance: () => ({ setOutgoing: (...args) => outgoingWrites.push(args) }) } };
    const handler = e.load("api/outgoing.ts");
    return { ...e, ...handler, pending, actions, requests, notices, outgoingWrites, get draft() { return draft; }, get calls() { return calls; },
        select: channel => { selected = channel; }, edit: text => { draft = text; } };
}


function languageEnvironment() {
    const e = environment({ geminiApiKey: "gemini-key", deepseekApiKey: "deepseek-key" });
    const messages = { _array: [], _after: { _messages: [] }, hasMoreAfter: false };
    e.mocks["@webpack/common"].MessageStore = { getMessages: channel => { assert.equal(channel, "123"); return messages; } };
    e.mocks["@webpack/common"].UserStore = { getCurrentUser: () => ({ id: "me" }) };
    return { ...e, messages };
}


function translationHookRunner(e, initialProps) {
    const slots = []; let cursor = 0, effects = [], props = initialProps;
    Object.assign(e.mocks["@webpack/common"], {
        useState: initial => {
            const i = cursor++;
            if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
            return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
        },
        useRef: initial => { const i = cursor++; return slots[i] ??= { current: initial }; },
        useEffect: (effect, deps) => {
            const i = cursor++, previous = slots[i];
            if (!previous || deps.some((value, index) => value !== previous.deps[index])) effects.push(() => {
                previous?.cleanup?.(); slots[i] = { deps, cleanup: effect() };
            });
        }
    });
    const { useTranslationExecution } = e.load("hooks/useTranslationExecution.ts");
    return {
        render: (updates = {}) => {
            props = { ...props, ...updates }; cursor = 0; effects = [];
            const result = useTranslationExecution(props); effects.forEach(effect => effect()); return result;
        },
        unmount: () => slots.forEach(slot => slot?.cleanup?.())
    };
}

function translationHookProps() {
    return { messageId: "123456789012345678", channelId: "123", content: "hello", cacheKey: "v3:123:key",
        currentEngine: "gemini", resolvedTarget: "ko", shouldTranslateContent: true,
        allowed: true, skipMessage: false, cachedTranslated: undefined, cacheRevision: 0 };
}

module.exports = { assert, fs, path, test, ts, root, tick, deferred, environment, task, outgoingEnvironment, languageEnvironment, translationHookRunner, translationHookProps };
