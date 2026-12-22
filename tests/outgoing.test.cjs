/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, ts, tick, deferred, environment, task, outgoingEnvironment, languageEnvironment } = require("./harness.cjs");

test("AI requests sharing a message ID, including outgoing messages, all settle", async () => {
    const e = environment(); const { AiChannelWorker } = e.load("api/worker.ts");
    const w = new AiChannelWorker("123");
    const tasks = [task("a"), task("b"), task("c", "outgoing", ""), task("d", "another", "")];
    tasks.forEach(t => w.enqueue(t)); w.flushNow();
    assert.deepEqual(await Promise.all(tasks.map(t => t.result)), tasks.map(t => "translated:" + t.text));
    assert.equal(w.registry.size, 0);
});

test("incoming and outgoing prompts stay separate across channels, including blank outgoing prompts", async () => {
    const e = environment({ channelList: [
        { id: "123", aiCustomPrompt: "incoming A", outgoingCustomPrompt: "outgoing A" },
        { id: "456", aiCustomPrompt: "incoming B", outgoingCustomPrompt: "" }
    ] });
    const received = [];
    e.mocks["api/batch.ts"].translateBatch = async ({ messages, customPrompt }) => {
        received.push(customPrompt);
        return messages.map(m => ({ id: m.id, text: "result" }));
    };
    const { translate } = e.load("api/translate.ts");
    for (const channel of e.store.channelList) {
        await translate("hello", { channelId: channel.id, messageId: "", targetLang: "ko", engine: "gemini" });
        await translate("hello", { channelId: channel.id, messageId: "", targetLang: "en", engine: "gemini", customPrompt: channel.outgoingCustomPrompt });
    }
    assert.deepEqual(received, ["incoming A", "outgoing A", "incoming B", ""]);
});

test("preview cancels the send, preserves attachments and sends reviewed text without translating again", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = outgoingEnvironment();
    const message = { content: "안녕하세요", attachments: [{ id: "file" }] };
    const result = e.handleOutgoingTranslation("123", message, () => true);
    assert.deepEqual(await e.handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(e.calls, 1); e.pending.resolve("Hello"); assert.deepEqual(await result, { cancel: true });
    assert.equal(message.content, "안녕하세요"); assert.equal(message.attachments.length, 1);
    t.mock.timers.tick(1); assert.equal(e.draft, "Hello");
    assert.deepEqual(e.actions.map(a => a[0]), ["CLEAR_TEXT", "INSERT_TEXT"]);
    assert.deepEqual(e.outgoingWrites, [], "showing a preview is not a send and must not create an outgoing identity yet");
    assert.equal(await e.handleOutgoingTranslation("123", { content: "Hello" }, () => true), undefined);
    assert.equal(e.calls, 1);
    assert.deepEqual(e.outgoingWrites, [["123", "Hello", "안녕하세요"]], "the identity is recorded when the preview is actually sent");
});

test("preview never overwrites a different channel, changed draft or stopped plugin", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const change of ["channel", "draft", "stop"]) {
        const e = outgoingEnvironment(); let active = true;
        const result = e.handleOutgoingTranslation("123", { content: "안녕하세요" }, () => active);
        e.pending.resolve("Hello"); assert.deepEqual(await result, { cancel: true });
        if (change === "channel") e.select("456");
        if (change === "draft") e.edit("새 메시지");
        if (change === "stop") active = false;
        t.mock.timers.tick(1); assert.equal(e.actions.length, 0);
        assert.equal(e.draft, change === "draft" ? "새 메시지" : "안녕하세요");
    }
});

test("outgoing translation cancels on failure or stop; preview-off replaces text for sending", async () => {
    for (const mode of ["empty", "error", "stop", "send"]) {
        const e = outgoingEnvironment(); e.store.previewOutgoing = false; let active = true;
        const message = { content: "안녕하세요" };
        const result = e.handleOutgoingTranslation("123", message, () => active);
        if (mode === "stop") active = false;
        if (mode === "error") e.pending.resolve(Promise.reject(Error("network")));
        else e.pending.resolve(mode === "empty" ? null : "Hello");
        assert.deepEqual(await result, mode === "send" ? undefined : { cancel: true });
        assert.equal(message.content, mode === "send" ? "Hello" : "안녕하세요");
        assert.deepEqual(e.outgoingWrites, mode === "send" ? [["123", "Hello", "안녕하세요"]] : []);
    }
});

test("automatic rendering follows channel engines and scope and retains own outgoing originals", () => {
    const e = environment({ translationEngine: "deepseek", targetLang: "ko", skipOwnMessages: true,
        manualTranslationEngine: "gemini", channelList: [] });
    let parserOptions, outgoingArgs;
    let execution, allowed = true, engine, failure = null, retries = 0;
    e.mocks["settings.ts"].settings.use = () => e.store;
    e.mocks["settings.ts"].getChannelConfig = () => ({ allowed, config: engine ? { engine } : null });
    e.mocks["@components/ErrorBoundary"] = { wrap: fn => fn };
    e.mocks["@webpack"] = { findCssClassesLazy: () => ({ markup: "markup" }) };
    e.mocks["react/jsx-runtime"] = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    e.mocks["@webpack/common"].UserStore = { getCurrentUser: () => ({ id: "me" }) };
    e.mocks["@webpack/common"].Parser = { parse: (text, inline, options) => { parserOptions = options; return text; } };
    e.mocks["index.ts"] = { pluginStarted: true };
    e.mocks["components/LoadingIndicator.ts"] = { LoadingIndicator() {} };
    e.mocks["hooks/useMessageVisibility.ts"] = { useMessageVisibility() {} };
    e.mocks["hooks/useTranslationExecution.ts"] = { useTranslationExecution: props => {
        execution = props; return { translatedText: failure ? null : props.cachedTranslated ?? "translated", isTranslating: false, error: failure, retry: () => { retries++; } };
    } };
    e.mocks["utils/cache.ts"] = { TranslationCache: { getInstance: () => ({
        getDisplayed: () => undefined,
        peek: key => key.includes('"gemini"') ? "old manual translation" : undefined,
        getOutgoing: (...args) => { outgoingArgs = args; return "my original message"; }
    }) } };
    const { TranslationAccessoryContent: TranslationAccessory } = e.load("components/TranslationAccessory.tsx");
    const message = { id: "123456789012345678", channel_id: "123", content: "hello", author: { id: "other" } };
    assert.ok(TranslationAccessory({ message })); assert.equal(execution.currentEngine, "deepseek"); assert.equal(execution.cachedTranslated, undefined);
    assert.equal(parserOptions.allowGameMentions, true); assert.equal(parserOptions.authorId, "other");
    engine = "gemini"; TranslationAccessory({ message }); assert.equal(execution.currentEngine, "gemini");
    engine = "default"; TranslationAccessory({ message }); assert.equal(execution.currentEngine, "deepseek");
    engine = "disable"; assert.equal(TranslationAccessory({ message }), null);
    engine = "deepseek"; allowed = false; assert.equal(TranslationAccessory({ message }), null); assert.equal(execution.allowed, false);
    allowed = true; message.author.id = "me"; assert.ok(TranslationAccessory({ message }));
    assert.equal(execution.skipMessage, true); assert.equal(execution.cachedTranslated, "my original message");
    assert.deepEqual(outgoingArgs, ["123", "hello", message.id], "the accessory identifies the message, not just its text");
    message.author.id = "other"; failure = "API rate limit exceeded";
    const retryButton = TranslationAccessory({ message });
    assert.equal(retryButton.type, "button"); assert.equal(retryButton.props.title, failure);
    assert.equal(retryButton.props.className, "bat-translation-retry"); retryButton.props.onClick(); assert.equal(retries, 1);
});

test("Auto language sample picks the newest meaningful message from another person", () => {
    const e = languageEnvironment();
    const message = (id, content, author = { id: "other" }, type = 0) => ({ id, content, author, type });
    e.messages._array = [message("100", "古いメッセージ"), message("600", "my own text", { id: "me" }),
        message("200", "最近のメッセージ"), message("300", "https://example.test <@123> 😀"),
        message("400", "system notice", { id: "other" }, 7), message("500", "bot message", { id: "bot", bot: true }),
        message("700", "\u0060\u0060\u0060const example = true;\u0060\u0060\u0060")];
    const { getRecentLanguageSample } = e.load("api/detectLanguage.ts");
    assert.deepEqual(getRecentLanguageSample("123"), { id: "200", text: "最近のメッセージ" });
    e.messages._after._messages.push(message("800", "最新の返信", { id: "other" }, 19));
    assert.equal(getRecentLanguageSample("123").id, "800");
    e.messages.hasMoreAfter = true; assert.equal(getRecentLanguageSample("123"), null);
    e.messages.hasMoreAfter = false; e.messages._array = []; e.messages._after._messages = [];
    assert.equal(getRecentLanguageSample("123"), null);
});

test("Auto language detection supports all engines and reuses only the current sample", async () => {
    for (const engine of ["gemini", "deepseek"]) {
        const e = languageEnvironment(); let calls = 0;
        e.messages._array = [{ id: "100", content: "こんにちは、元気ですか", author: { id: "other" } }];
        e.native.batGeminiFetch = async (model, key, payload) => {
            calls++; assert.match(JSON.parse(payload).contents[0].parts[0].text, /こんにちは/);
            return { ok: true, data: JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"language":"ja","confident":true}' }] } }] }) };
        };
        e.native.batChatFetch = async () => {
            calls++; return { ok: true, data: JSON.stringify({ choices: [{ message: { content: '{"language":"ja","confident":true}' } }] }) };
        };
        const { detectOutgoingLanguage, clearDetectedLanguages } = e.load("api/detectLanguage.ts");
        const signal = new AbortController().signal;
        assert.equal(await detectOutgoingLanguage("123", engine, signal), "ja");
        assert.equal(await detectOutgoingLanguage("123", engine, signal), "ja"); assert.equal(calls, 1);
        e.messages._array[0].content += "？";
        assert.equal(await detectOutgoingLanguage("123", engine, signal), "ja"); assert.equal(calls, 2);
        clearDetectedLanguages(); assert.equal(await detectOutgoingLanguage("123", engine, signal), "ja"); assert.equal(calls, 3);
    }
});

test("Auto detection rejects uncertain and unsupported languages and normalizes supported codes", async () => {
    const e = languageEnvironment(); let response;
    e.messages._array = [{ id: "100", content: "some words", author: { id: "other" } }];
    e.mocks["api/client.ts"] = { complete: async () => JSON.stringify(response) };
    const { detectOutgoingLanguage, clearDetectedLanguages } = e.load("api/detectLanguage.ts");
    for (const [language, confident, expected] of [["en", false, null], ["unknown", true, null], ["xx", true, null],
        [123, true, null], ["EN-US", true, "en"], ["ZH", true, "zh-CN"], ["zh-TW", true, "zh-TW"]]) {
        clearDetectedLanguages(); response = { language, confident };
        assert.equal(await detectOutgoingLanguage("123", "gemini", new AbortController().signal), expected);
    }
});

test("Auto outgoing targets the detected language instead of the reading language", async () => {
    const e = outgoingEnvironment(); e.store.previewOutgoing = false; e.store.channelList[0].lang = "auto";
    let detected = 0;
    e.load("api/detectLanguage.ts").detectOutgoingLanguage = async (channel, engine) => {
        detected++; assert.equal(channel, "123"); assert.equal(engine, "gemini"); return "ja";
    };
    const message = { content: "안녕하세요" };
    const sending = e.handleOutgoingTranslation("123", message, () => true); await tick();
    assert.equal(e.requests[0][1].targetLang, "ja"); e.pending.resolve("こんにちは");
    assert.equal(await sending, undefined); assert.equal(message.content, "こんにちは"); assert.equal(detected, 1);
});

test("Auto outgoing blocks an undetected language; explicit languages bypass detection", async () => {
    const e = outgoingEnvironment(); let detected = 0;
    e.load("api/detectLanguage.ts").detectOutgoingLanguage = async () => { detected++; return null; };
    e.store.channelList[0].lang = "auto"; const message = { content: "안녕하세요" };
    assert.deepEqual(await e.handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(e.calls, 0); assert.equal(message.content, "안녕하세요"); assert.match(e.notices[0], /Set a channel language/);
    e.store.channelList[0].lang = "en"; e.store.previewOutgoing = false;
    const sending = e.handleOutgoingTranslation("123", message, () => true);
    e.pending.resolve("Hello"); assert.equal(await sending, undefined); assert.equal(detected, 1);
    assert.equal(e.requests[0][1].targetLang, "en");
});

test("Auto detection failures are reported and keep the draft", async () => {
    const e = outgoingEnvironment(); e.store.channelList[0].lang = "auto";
    e.load("api/detectLanguage.ts").detectOutgoingLanguage = async () => {
        throw Object.assign(Error("Network connection failed"), { status: -1 });
    };
    const message = { content: "안녕하세요" };
    assert.deepEqual(await e.handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(message.content, "안녕하세요"); assert.equal(e.calls, 0);
    assert.equal(e.notices.length, 1); assert.match(e.notices[0], /detect/i); assert.match(e.notices[0], /network/i);
});

test("an Auto-detection timeout pauses the provider instead of retrying on the next send", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment({ translateOutgoing: true, previewOutgoing: false, translationEngine: "gemini",
        geminiApiKey: "key", channelList: [{ id: "123", lang: "auto" }] });
    delete e.mocks["api/notify.ts"]; delete e.mocks["api/batch.ts"];
    let calls = 0;
    e.native.batGeminiFetch = () => { calls++; return new Promise(() => { }); };
    e.native.batCancelRequest = async () => { };
    e.mocks["@webpack/common"].MessageStore = {
        getMessages: () => ({ _array: [{ id: "100", content: "こんにちは、元気ですか", author: { id: "other" } }], _after: { _messages: [] }, hasMoreAfter: false })
    };
    e.mocks["@webpack/common"].UserStore = { getCurrentUser: () => ({ id: "me" }) };
    const notices = [];
    Object.assign(e.mocks["@webpack/common"], {
        DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => "안녕하세요" }, SelectedChannelStore: { getChannelId: () => "123" }
    });
    e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    const outgoing = e.load("api/outgoing.ts");

    const first = outgoing.handleOutgoingTranslation("123", { content: "안녕하세요" }, () => true);
    await tick(); assert.equal(calls, 1);
    t.mock.timers.tick(60000);
    assert.deepEqual(await first, { cancel: true });
    assert.equal(notices.length, 1); assert.match(notices[0], /timed out/);

    // The timeout was recorded against the detection target, so the next send pauses before the network.
    const second = outgoing.handleOutgoingTranslation("123", { content: "안녕하세요" }, () => true);
    assert.deepEqual(await second, { cancel: true });
    assert.equal(calls, 1, "detection is paused after the timeout, so no second network request is made");
    assert.equal(notices.length, 2); assert.match(notices[1], /Try again|timed out/i);
    outgoing.resetOutgoingTranslations();
});

test("stopping or timing out Auto detection cancels the send and the detection request", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const stop of [true, false]) {
        const e = outgoingEnvironment(); e.store.channelList[0].lang = "auto"; let signal, active = true;
        e.load("api/detectLanguage.ts").detectOutgoingLanguage = (_, __, requestSignal) => {
            signal = requestSignal; return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
        };
        const sending = e.handleOutgoingTranslation("123", { content: "안녕하세요" }, () => active);
        if (stop) { active = false; e.resetOutgoingTranslations(); } else t.mock.timers.tick(60000);
        assert.deepEqual(await sending, { cancel: true }); assert.equal(signal.aborted, true); assert.equal(e.calls, 0);
        if (stop) assert.deepEqual(e.notices, [], "stopping the plugin stays quiet");
        else { assert.equal(e.notices.length, 1); assert.match(e.notices[0], /detect/i); assert.match(e.notices[0], /timed out/); }
    }
});

test("Auto sends emoji and link-only messages without detecting a language", async () => {
    const e = outgoingEnvironment(); e.store.channelList[0].lang = "auto";
    e.load("api/detectLanguage.ts").detectOutgoingLanguage = async () => { throw Error("detection should not run"); };
    for (const content of ["👍", "https://example.test", "<@123>"]) {
        const message = { content };
        assert.equal(await e.handleOutgoingTranslation("123", message, () => true), undefined);
        assert.equal(message.content, content);
    }
    assert.equal(e.calls, 0); assert.equal(e.notices.length, 0);
});

test("unchanged successful outgoing translations send the original without a preview or failure", async () => {
    for (const engine of ["gemini", "deepseek"]) {
        for (const preview of [false, true]) {
            const e = environment({ translateOutgoing: true, previewOutgoing: preview, translationEngine: engine,
                geminiApiKey: "key", deepseekApiKey: "key", channelList: [{ id: "123", lang: "ru" }] });
            const original = "  Привет https://example.test  ", notices = [], actions = []; let cacheWrites = 0;
            Object.assign(e.mocks["@webpack/common"], {
                DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => original },
                ComponentDispatch: { dispatchToLastSubscribed: (...args) => actions.push(args) }
            });
            e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
            e.mocks["utils/cache.ts"] = { TranslationCache: { getInstance: () => ({ setOutgoing: () => { cacheWrites++; } }) } };
            e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => messages.map(m => ({ id: m.id, text: m.text }));
            const message = { content: original, attachments: [{ id: "file" }] };
            assert.equal(await e.load("api/outgoing.ts").handleOutgoingTranslation("123", message, () => true), undefined);
            assert.equal(message.content, original); assert.deepEqual(message.attachments, [{ id: "file" }]);
            assert.deepEqual(notices, []); assert.deepEqual(actions, []); assert.equal(cacheWrites, 0);
        }
    }
});

test("outgoing responses that only echo the source are kept back with clear feedback", async () => {
    for (const preview of [false, true]) {
        const e = outgoingEnvironment(); e.store.previewOutgoing = preview;
        const message = { content: "안녕하세요" };
        const pending = e.handleOutgoingTranslation("123", message, () => true);
        e.pending.resolve("안녕하세요");
        assert.deepEqual(await pending, { cancel: true });
        assert.equal(message.content, "안녕하세요");
        assert.equal(e.notices.length, 1); assert.match(e.notices[0], /unchanged/);
    }
});

test("an echoed batch response keeps the draft for English channels", async () => {
    const e = environment({ translateOutgoing: true, previewOutgoing: false, translationEngine: "gemini",
        geminiApiKey: "key", channelList: [{ id: "123", lang: "en" }] });
    const notices = [];
    Object.assign(e.mocks["@webpack/common"], {
        DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => "안녕하세요" },
        SelectedChannelStore: { getChannelId: () => "123" }
    });
    e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => messages.map(m => ({ id: m.id, text: m.text }));
    const message = { content: "안녕하세요" };
    assert.deepEqual(await e.load("api/outgoing.ts").handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(message.content, "안녕하세요"); assert.equal(notices.length, 1); assert.match(notices[0], /unchanged/);
});

test("protected-content damage after a successful worker response is reported without sending", async () => {
    const e = environment({ translateOutgoing: true, previewOutgoing: false, translationEngine: "gemini",
        geminiApiKey: "key", channelList: [{ id: "123", lang: "en" }] });
    const original = "こんにちは https://example.test", notices = [];
    Object.assign(e.mocks["@webpack/common"], {
        DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => original }, SelectedChannelStore: { getChannelId: () => "123" }
    });
    e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        calls++; return messages.map(m => ({ id: m.id, text: "Hello" })); // drops the link placeholder
    };
    const message = { content: original };
    assert.deepEqual(await e.load("api/outgoing.ts").handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(calls, 1); assert.equal(message.content, original);
    assert.equal(notices.length, 1); assert.match(notices[0], /damaged|link or code|placeholder/i);
    assert.equal(message.content.includes("Hello"), false);
});

test("a worker-reported provider failure produces exactly one outgoing toast", async () => {
    const e = environment({ translateOutgoing: true, previewOutgoing: false, translationEngine: "gemini",
        geminiApiKey: "key", channelList: [{ id: "123", lang: "en" }] });
    delete e.mocks["api/notify.ts"]; delete e.mocks["api/batch.ts"];
    const notices = [];
    Object.assign(e.mocks["@webpack/common"], {
        DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => "안녕하세요" }, SelectedChannelStore: { getChannelId: () => "123" }
    });
    e.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    e.native.batGeminiFetch = async () => ({ ok: false, status: 500, data: '{"error":{"message":"server unavailable"}}', retryAfter: null });
    const message = { content: "안녕하세요" };
    assert.deepEqual(await e.load("api/outgoing.ts").handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(message.content, "안녕하세요");
    assert.equal(notices.length, 1); assert.match(notices[0], /Gemini: API server unavailable/);
});

test("unexpected failures and broken toasts never let the outgoing message fall through", async () => {
    const brokenDraft = outgoingEnvironment();
    Object.assign(brokenDraft.mocks["@webpack/common"].DraftStore, { getDraft: () => { throw Error("draft store unavailable"); } });
    const message = { content: "안녕하세요" };
    assert.deepEqual(await brokenDraft.handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(message.content, "안녕하세요");

    const brokenToast = outgoingEnvironment(); brokenToast.store.previewOutgoing = false;
    brokenToast.mocks["utils/toast.ts"].toast = () => { throw Error("toast unavailable"); };
    const pending = brokenToast.handleOutgoingTranslation("123", message, () => true);
    brokenToast.pending.reject(Error("network failed"));
    assert.deepEqual(await pending, { cancel: true });
    assert.equal(message.content, "안녕하세요");
});

test("unchanged responses remain hidden for reading; actual outgoing API errors still cancel sending", async () => {
    const e = environment();
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => messages.map(m => ({ id: m.id, text: m.text }));
    const { safeTranslate } = e.load("api/translate.ts");
    assert.equal(await safeTranslate("Привет", { targetLang: "ru", engine: "gemini", channelId: "123", messageId: "" }), null);
    const f = environment({ translateOutgoing: true, previewOutgoing: false, translationEngine: "gemini", geminiApiKey: "key", channelList: [{ id: "123", lang: "ru" }] });
    Object.assign(f.mocks["@webpack/common"], { DraftType: { ChannelMessage: 0 }, DraftStore: { getDraft: () => "Привет" } });
    const notices = []; f.mocks["utils/toast.ts"] = { toast: text => notices.push(text) };
    f.mocks["api/batch.ts"].translateBatch = async () => { throw Error("network failed"); };
    const message = { content: "Привет" };
    assert.deepEqual(await f.load("api/outgoing.ts").handleOutgoingTranslation("123", message, () => true), { cancel: true });
    assert.equal(message.content, "Привет"); assert.deepEqual(notices, []);
});

test("500 discarded previews leave no draft listeners; expiry and stop detach monitoring", async t => {
 t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.now()});
 const e=outgoingEnvironment(),listeners=new Set();
 Object.assign(e.mocks['@webpack/common'].DraftStore,{addChangeListener:fn=>listeners.add(fn),removeChangeListener:fn=>listeners.delete(fn)});
 e.pending.resolve('Hello');
 for(let i=0;i<500;i++){
 e.edit('안녕하세요');await e.handleOutgoingTranslation('123',{content:'안녕하세요'},()=>true);t.mock.timers.tick(1);
 assert.equal(listeners.size,1);e.edit('');for(const fn of [...listeners])fn();assert.equal(listeners.size,0);
 }
 e.edit('안녕하세요');await e.handleOutgoingTranslation('123',{content:'안녕하세요'},()=>true);t.mock.timers.tick(1);
 t.mock.timers.tick(600000);assert.equal(listeners.size,0);
 e.edit('안녕하세요');await e.handleOutgoingTranslation('123',{content:'안녕하세요'},()=>true);t.mock.timers.tick(1);
 e.resetOutgoingTranslations();assert.equal(listeners.size,0);t.mock.timers.tick(600000);assert.equal(listeners.size,0);
});

test("outgoing reset cancels pending results even before the caller lifecycle changes", async () => {
 const e=outgoingEnvironment(),message={content:'안녕하세요'};
 e.store.previewOutgoing=false;const result=e.handleOutgoingTranslation('123',message,()=>true);
 e.resetOutgoingTranslations();e.pending.resolve('Hello');
 assert.deepEqual(await result,{cancel:true});assert.equal(message.content,'안녕하세요');assert.deepEqual(e.notices,[]);
});

test("outgoing reset clears deferred preview insertions", async t => {
 t.mock.timers.enable({apis:['setTimeout']});const e=outgoingEnvironment();
 const result=e.handleOutgoingTranslation('123',{content:'안녕하세요'},()=>true);e.pending.resolve('Hello');await result;
 e.resetOutgoingTranslations();t.mock.timers.tick(1);assert.deepEqual(e.actions,[]);
});

test("English outgoing text bypasses translation immediately for English channels", async () => {
 const e=outgoingEnvironment();
 for(const text of ["Hello, how are you?", "I'm ready! 😀", 'Check https://example.test now']) {
 const message={content:text};assert.equal(await e.handleOutgoingTranslation('123',message,()=>true),undefined);assert.equal(message.content,text);
 }
 assert.equal(e.calls,0);
 const pending=e.handleOutgoingTranslation('123',{content:'안녕하세요'},()=>true);assert.equal(e.calls,1);e.pending.resolve('Hello');await pending;e.resetOutgoingTranslations();
});

test("outgoing language bypass handles Japanese and Korean with English abbreviations", async () => {
 for(const [lang,text] of [['ja','今日はDiscordで遊びます！'],['ko','오늘 Discord에서 만나자'],['ar','مرحبا Discord'],['el','Καλημέρα Discord']]){
 const e=outgoingEnvironment();e.store.channelList=[{id:'123',lang}];
 assert.equal(await e.handleOutgoingTranslation('123',{content:text},()=>true),undefined);assert.equal(e.calls,0);
 }
 const e=outgoingEnvironment();e.store.channelList=[{id:'123',lang:'ja'}];
 const result=e.handleOutgoingTranslation('123',{content:'오늘 만나요'},()=>true);assert.equal(e.calls,1);e.pending.resolve('今日は会いましょう');await result;e.resetOutgoingTranslations();
});

test("outgoing messages preserve mentions and emojis regardless of appearance settings", async () => {
 for(const engine of ['gemini','deepseek'])for(const preview of [false,true]){
 const e=environment({translateOutgoing:true,previewOutgoing:preview,translationEngine:engine,hideEmojis:true,hideMentions:true,channelList:[{id:'123',lang:'en'}]});
 const original='<@123> <@&456> 안녕하세요 😀 <:wave:789>',notices=[];let draft=original;
 Object.assign(e.mocks['@webpack/common'],{DraftType:{ChannelMessage:0},DraftStore:{getDraft:()=>draft,addChangeListener(){},removeChangeListener(){}},SelectedChannelStore:{getChannelId:()=> '123'},ReactDOM:{flushSync:fn=>fn()},ComponentDispatch:{dispatchToLastSubscribed:(event,data)=>{draft=event==='CLEAR_TEXT'?'':draft+data.rawText;}}});
 e.mocks['utils/toast.ts']={toast:text=>notices.push(text)};
 e.mocks['api/batch.ts'].translateBatch=async({messages})=>messages.map(m=>({id:m.id,text:m.text.replace('안녕하세요','Hello')}));
 const outgoing=e.load('api/outgoing.ts'),message={content:original};
 const outcome=await outgoing.handleOutgoingTranslation('123',message,()=>true);
 if(preview){assert.deepEqual(outcome,{cancel:true});await new Promise(resolve=>setTimeout(resolve,5));assert.equal(draft,original.replace('안녕하세요','Hello'));}
 else {assert.equal(outcome,undefined);assert.equal(message.content,original.replace('안녕하세요','Hello'));}
 assert.deepEqual(notices,[]);outgoing.resetOutgoingTranslations();await e.load('utils/cache.ts').TranslationCache.getInstance().flush();
 }
});

test("outgoing failures preserve the draft and report errors not already reported by the worker", async () => {
 for(const error of [
 Error('Invalid API response: missing translations'),
 Error('Invalid API key'),
 Error('Translation timed out (60s)'),
 Error('Network connection failed'),
 Error('Invalid translation: missing protected content'),
 Object.assign(Error('denied'),{status:403})]){
 const e=outgoingEnvironment(),message={content:'안녕하세요'};
 const pending=e.handleOutgoingTranslation('123',message,()=>true);e.pending.reject(error);
 assert.deepEqual(await pending,{cancel:true});assert.equal(message.content,'안녕하세요');
 assert.equal(e.notices.length,1);assert.ok(e.notices[0].length>0);
 }
 // A worker-reported error already showed a toast; the outgoing path must not show a second one.
 const e=outgoingEnvironment(),error=Error('Network connection failed');e.load('api/errors.ts').markErrorReported(error);
 const message={content:'안녕하세요'},pending=e.handleOutgoingTranslation('123',message,()=>true);e.pending.reject(error);
 assert.deepEqual(await pending,{cancel:true});assert.equal(message.content,'안녕하세요');assert.deepEqual(e.notices,[]);
});

test("incoming and outgoing paths share one definition of text already in the target language", () => {
    const { isAlreadyInLanguage, shouldTranslate } = environment().load("utils/message.ts");
    for (const [text, lang] of [["오늘 Discord에서 만나자", "ko"], ["今日はDiscordで遊びます！", "ja"], ["Καλημέρα Discord", "el"], ["<@123> 안녕 https://example.test", "ko"]]) {
        assert.equal(isAlreadyInLanguage(text, lang), true); assert.equal(shouldTranslate(text, lang), false);
    }
    for (const [text, lang] of [["hello everyone 안녕", "ko"], ["你好", "ja"], ["안녕 Привет", "ko"], ["Bonjour", "en"]]) assert.equal(isAlreadyInLanguage(text, lang), false);
    assert.equal(isAlreadyInLanguage("Bonjour", "en", true), true);
});

test("mixed-script echoes are never accepted as translations, with or without preview", async () => {
    for (const [target, original] of [["en", "API 사용법"], ["ko", "hello everyone 안녕"], ["es", "Hello"], ["fr", "Hello, how are you?"]]) {
        for (const preview of [false, true]) {
            const e = outgoingEnvironment(); e.store.previewOutgoing = preview; e.store.channelList[0].lang = target;
            const message = { content: original };
            const pending = e.handleOutgoingTranslation("123", message, () => true);
            e.pending.resolve(original);
            assert.deepEqual(await pending, { cancel: true });
            assert.equal(message.content, original);
            assert.equal(e.notices.length, 1); assert.match(e.notices[0], /unchanged/);
            if (preview) assert.deepEqual(e.actions, []);
            e.resetOutgoingTranslations();
        }
    }
});

test("unchanged text is accepted only for a distinctive target script, never for an ambiguous Latin target", () => {
    const { mayAlreadyBeInLanguage } = environment().load("utils/message.ts");
    assert.equal(mayAlreadyBeInLanguage("  Привет https://example.test  ", "ru"), true);
    assert.equal(mayAlreadyBeInLanguage("Привет Discord", "ru"), true);
    assert.equal(mayAlreadyBeInLanguage("Hello there", "en"), false);
    assert.equal(mayAlreadyBeInLanguage("Hello", "es"), false);
    assert.equal(mayAlreadyBeInLanguage("Bonjour", "fr"), false);
    assert.equal(mayAlreadyBeInLanguage("API 사용법", "en"), false);
    assert.equal(mayAlreadyBeInLanguage("hello everyone 안녕", "ko"), false);
    assert.equal(mayAlreadyBeInLanguage("hello everyone こんにちは", "ja"), false);
});

test("ignorePrefix skips translation without cutting the prefix out of the message", async () => {
    const e = outgoingEnvironment(); e.store.previewOutgoing = false;
    for (const prefix of ["!", "?"]) {
        e.store.ignorePrefix = prefix;
        const message = { content: prefix + "안녕하세요" };
        assert.equal(await e.handleOutgoingTranslation("123", message, () => true), undefined);
        assert.equal(message.content, prefix + "안녕하세요");
        assert.equal(e.calls, 0); assert.deepEqual(e.notices, []);
        e.resetOutgoingTranslations();
    }
});

test("a second send while translation is pending is kept with feedback instead of silently ignored", async () => {
    const e = outgoingEnvironment(); e.store.previewOutgoing = false;
    const firstMessage = { content: "안녕하세요" };
    const first = e.handleOutgoingTranslation("123", firstMessage, () => true);
    await tick();
    const secondMessage = { content: "반갑습니다" };
    assert.deepEqual(await e.handleOutgoingTranslation("123", secondMessage, () => true), { cancel: true });
    assert.equal(secondMessage.content, "반갑습니다"); assert.equal(e.calls, 1);
    assert.equal(e.notices.length, 1); assert.match(e.notices[0], /already being prepared/);
    e.pending.resolve("Hello"); assert.equal(await first, undefined); assert.equal(firstMessage.content, "Hello");
    e.resetOutgoingTranslations();
});

test("an empty translation keeps the draft and tells the user", async () => {
    const e = outgoingEnvironment(); e.store.previewOutgoing = false;
    const message = { content: "안녕하세요" };
    const pending = e.handleOutgoingTranslation("123", message, () => true);
    e.pending.resolve(null);
    assert.deepEqual(await pending, { cancel: true });
    assert.equal(message.content, "안녕하세요");
    assert.equal(e.notices.length, 1); assert.match(e.notices[0], /no result/);
    e.resetOutgoingTranslations();
});

test("a failed preview insertion restores the original draft and reports the failure", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = outgoingEnvironment(); let insertAttempts = 0;
    Object.assign(e.mocks["@webpack/common"].ComponentDispatch, {
        dispatchToLastSubscribed: (event, data) => {
            e.actions.push([event, data]);
            if (event === "CLEAR_TEXT") { e.edit(""); return; }
            insertAttempts++;
            if (insertAttempts === 1) throw Error("insert failed");
            e.edit(e.draft + data.rawText);
        }
    });
    const message = { content: "안녕하세요" };
    const pending = e.handleOutgoingTranslation("123", message, () => true);
    e.pending.resolve("Hello"); assert.deepEqual(await pending, { cancel: true });
    t.mock.timers.tick(1);

    assert.equal(insertAttempts, 2, "the original draft is inserted back after the failed translation insert");
    assert.equal(e.draft, "안녕하세요"); assert.equal(message.content, "안녕하세요");
    assert.deepEqual(e.actions.map(action => action[0]), ["CLEAR_TEXT", "INSERT_TEXT", "CLEAR_TEXT", "INSERT_TEXT"]);
    assert.equal(e.notices.length, 1); assert.match(e.notices[0], /restored/);
    e.resetOutgoingTranslations();
});
