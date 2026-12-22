/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, environment, languageEnvironment } = require("./harness.cjs");

test("JSON parser repairs malformed Chat object maps and reversed array entries", () => {
    const { parseModelJson } = environment().load("api/json.ts");
    const chatMalformed = '{"msg-1": "line one\nHe said "hi" there", "msg-2": "second\tline"}';
    assert.deepEqual(parseModelJson(chatMalformed), {
        "msg-1": 'line one\nHe said "hi" there',
        "msg-2": "second\tline"
    });
    const reversedArray = '[{"text":"Say "hello"\nnow","id":"a"}]';
    assert.deepEqual(parseModelJson(reversedArray), [{ text: 'Say "hello"\nnow', id: "a" }]);
});

test("loopback endpoints allow HTTP and optional API keys while remote HTTP stays blocked", async () => {
    const e = environment();
    const previous = global.fetch;
    const seen = [];
    global.fetch = async (url, options) => {
        seen.push({ url, headers: options.headers });
        return { ok: true, status: 200, text: async () => '{"choices":[{"message":{"content":"OK"}}]}', headers: { get: () => null } };
    };
    try {
        const native = e.load("native.ts");
        for (const url of [
            "http://localhost:11434/v1/chat/completions",
            "http://127.0.0.1:1234/v1/chat/completions",
            "http://[::1]:8000/v1/chat/completions"
        ]) {
            const res = await native.batChatFetch({ sender: { id: 1 } }, url, "", "{}", "req");
            assert.equal(res.ok, true, url);
        }
        assert.equal(seen[0].headers.Authorization, undefined, "empty key omits Authorization header on localhost");

        // Remote HTTP and loopback with embedded credentials must still be rejected.
        for (const bad of [
            "http://example.com/v1/chat/completions",
            "http://user:pass@localhost:11434/v1/chat/completions",
            "https://api.openai.com/v1/chat/completions"
        ]) {
            const res = await native.batChatFetch({ sender: { id: 1 } }, bad, "", "{}", "req");
            assert.equal(res.ok, false, bad);
        }

        // Client layer allows empty apiKey on loopback chat endpoints.
        e.native.batChatFetch = (endpoint, key, payload, id) => native.batChatFetch({ sender: { id: 1 } }, endpoint, key, payload, id);
        const { complete } = e.load("api/client.ts");
        const reply = await complete(
            { provider: "openai", apiKey: "", model: "llama3", endpoint: "http://localhost:11434/v1/chat/completions" },
            { system: "s", user: "u" }
        );
        assert.equal(reply, "OK");
    } finally {
        global.fetch = previous;
    }
});

test("scrolled-up auto language detection reuses cached channel language", async () => {
    const e = languageEnvironment();
    let calls = 0;
    e.messages._array = [{ id: "100", content: "Bonjour tout le monde", author: { id: "other" } }];
    e.mocks["api/client.ts"] = { complete: async () => { calls++; return '{"language":"fr","confident":true}'; } };
    const { detectOutgoingLanguage } = e.load("api/detectLanguage.ts");
    const signal = new AbortController().signal;

    assert.equal(await detectOutgoingLanguage("123", "gemini", signal), "fr");
    assert.equal(calls, 1);

    // User scrolls up into older history: cached channel language still resolves cleanly.
    e.messages.hasMoreAfter = true;
    assert.equal(await detectOutgoingLanguage("123", "gemini", signal), "fr");
    assert.equal(calls, 1);
});

test("conversation context collects anonymized recent messages and reply targets without batch entries", () => {
    const e = environment({ useContext: true });
    e.mocks["@webpack/common"].MessageStore = {
        getMessages: () => ({
            _array: [
                { id: "100", content: "Did you push the PR?", author: { id: "alice-secret-id" } },
                { id: "101", content: "Yes, just merged it", author: { id: "bob-secret-id" }, messageReference: { message_id: "100" } },
                { id: "102", content: "Nice work!", author: { id: "alice-secret-id" } },
                { id: "103", content: "Target message being translated", author: { id: "bob-secret-id" } }
            ],
            _after: { _messages: [] }
        })
    };
    const { buildConversationContext } = e.load("api/context.ts");
    const context = buildConversationContext("123", ["103"]);
    assert.equal(context.length, 3);
    assert.equal(context[0].speaker, "U1");
    assert.equal(context[1].speaker, "U2");
    assert.equal(context[1].replyTo, "U1");
    assert.equal(context[2].speaker, "U1");
    assert.ok(!JSON.stringify(context).includes("alice-secret-id"));
    assert.ok(!JSON.stringify(context).includes("Target message being translated"));

    e.store.useContext = false;
    assert.deepEqual(buildConversationContext("123", ["103"]), []);
});

test("tone presets and glossary appear in prompts and invalidate cache keys without leaking text", () => {
    const e = environment({ translationTone: "natural", glossary: "" });
    const { buildBatchTranslationPrompt, buildChatUserPrompt } = e.load("api/prompt.ts");
    const { getCacheKey } = e.load("utils/hash.ts");

    const baseKey = getCacheKey("1", "gemini", "ko", "hello");
    e.store.translationTone = "polite";
    const politeKey = getCacheKey("1", "gemini", "ko", "hello");
    assert.notEqual(baseKey, politeKey);

    e.store.glossary = "SecretProject = 비밀프로젝트";
    const glossaryKey = getCacheKey("1", "gemini", "ko", "hello");
    assert.notEqual(politeKey, glossaryKey);
    assert.equal(glossaryKey.includes("SecretProject"), false);

    const prompt = buildBatchTranslationPrompt("ko", "", { tone: "polite", glossary: "GG = 지지" });
    assert.match(prompt, /polite, respectful, formal/i);
    assert.match(prompt, /GG = 지지/);

    const chatUser = buildChatUserPrompt("ko", "", [{ id: "1", text: "hi" }], {
        tone: "casual",
        glossary: "Raid = 레이드",
        context: [{ speaker: "U1", text: "Ready?" }]
    });
    assert.match(chatUser, /<context>\n\[U1\]: Ready\?\n<\/context>/);
    assert.match(chatUser, /Raid = 레이드/);
    assert.match(chatUser, /casual, conversational/i);
});

test("transient 5xx, network, malformed JSON, and damaged-token failures retry once automatically", async () => {
    // 1. Transient 503 retries once inside complete() and succeeds without triggering backoff.
    {
        const e = environment();
        let calls = 0;
        e.native.batGeminiFetch = async () => {
            calls++;
            if (calls === 1) return { ok: false, status: 503, retryAfter: null, data: "unavailable" };
            return { ok: true, status: 200, retryAfter: null, data: JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"id":"a","text":"안녕"}]' }] } }] }) };
        };
        delete e.mocks["api/batch.ts"];
        const { translateBatch } = e.load("api/batch.ts");
        const out = await translateBatch({
            target: { provider: "gemini", apiKey: "key", model: "gemini-a", endpoint: "" },
            messages: [{ id: "a", text: "hello" }],
            targetLang: "ko",
            customPrompt: ""
        });
        assert.deepEqual(out, [{ id: "a", text: "안녕" }]);
        assert.equal(calls, 2);
    }

    // 2. Malformed JSON retries once and fails after 2 total attempts if still broken.
    {
        const e = environment();
        let calls = 0;
        e.native.batGeminiFetch = async () => {
            calls++;
            const text = calls === 1 ? "not valid json at all" : '[{"id":"a","text":"복구됨"}]';
            return { ok: true, status: 200, retryAfter: null, data: JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) };
        };
        delete e.mocks["api/batch.ts"];
        const { translateBatch } = e.load("api/batch.ts");
        const out = await translateBatch({
            target: { provider: "gemini", apiKey: "key", model: "gemini-a", endpoint: "" },
            messages: [{ id: "a", text: "hello" }],
            targetLang: "ko",
            customPrompt: ""
        });
        assert.deepEqual(out, [{ id: "a", text: "복구됨" }]);
        assert.equal(calls, 2);
    }

    // 3. Damaged protected placeholder retries once in safeTranslate().
    {
        const e = environment();
        let calls = 0;
        e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
            calls++;
            return messages.map(m => ({ id: m.id, text: calls === 1 ? "dropped placeholder" : "방문 [token0]" }));
        };
        const { safeTranslate } = e.load("api/translate.ts");
        const out = await safeTranslate("Visit https://example.test", { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" });
        assert.equal(out, "방문 https://example.test");
        assert.equal(calls, 2);
    }

    // 4. Non-retryable errors (401, 429) do NOT retry and only make 1 request.
    for (const status of [401, 429]) {
        const e = environment();
        let calls = 0;
        e.native.batChatFetch = async () => {
            calls++;
            return { ok: false, status, retryAfter: null, data: '{"error":{"message":"err"}}' };
        };
        const { complete } = e.load("api/client.ts");
        await assert.rejects(complete(
            { provider: "deepseek", apiKey: "key", model: "m", endpoint: "https://example.test" },
            { system: "s", user: "u" }
        ));
        assert.equal(calls, 1, `status ${status} should not retry`);
    }
});

test("embed and forwarded snapshot extraction handles content, snapshots, embeds and skips media-only cards", () => {
    const { extractTranslatableText } = environment().load("utils/extract.ts");

    // Primary prose wins.
    assert.deepEqual(extractTranslatableText({
        content: "Hello there",
        embeds: [{ title: "Ignored embed" }]
    }), { text: "Hello there", isSecondary: false });

    // Forwarded message snapshot when content is empty.
    assert.deepEqual(extractTranslatableText({
        content: "",
        messageSnapshots: [{ message: { content: "Forwarded hello" } }]
    }), { text: "Forwarded hello", isSecondary: true });

    // URL-only message falls through to article embed.
    assert.deepEqual(extractTranslatableText({
        content: "https://example.com/news",
        embeds: [{ type: "article", rawTitle: "Breaking News", rawDescription: "Details here" }]
    }), { text: "Breaking News\nDetails here", isSecondary: true });

    // GIF/image embeds without text are ignored.
    assert.deepEqual(extractTranslatableText({
        content: "",
        embeds: [{ type: "gifv", title: "Funny gif" }]
    }), { text: "", isSecondary: false });

    // Respects includeEmbeds = false.
    assert.deepEqual(extractTranslatableText({
        content: "",
        embeds: [{ type: "rich", title: "Bot notice", description: "Server restart" }]
    }, false), { text: "", isSecondary: false });
});

test("Gemini 3 Flash uses thinkingLevel MINIMAL, Gemini 2.5 Flash uses thinkingBudget 0, and Pro/legacy omit thinkingConfig", async () => {
    const e = environment();
    const seen = [];
    e.native.batGeminiFetch = async (model, _key, payload) => {
        seen.push({ model, config: JSON.parse(payload).generationConfig });
        return { ok: true, status: 200, retryAfter: null, data: JSON.stringify({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }) };
    };
    const { complete } = e.load("api/client.ts");
    for (const model of ["gemini-3.5-flash-lite", "gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"]) {
        await complete({ provider: "gemini", apiKey: "key", model, endpoint: "" }, { system: "s", user: "u" });
    }
    assert.deepEqual(seen[0].config.thinkingConfig, { thinkingLevel: "MINIMAL" });
    assert.deepEqual(seen[1].config.thinkingConfig, { thinkingBudget: 0 });
    assert.equal(seen[2].config.thinkingConfig, undefined);
    assert.equal(seen[3].config.thinkingConfig, undefined);
});
