/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, ts, tick, deferred, environment, task, languageEnvironment } = require("./harness.cjs");

/** A resolved provider for calling the request layer directly. */
const target = provider => ({ provider, apiKey: "key", model: "model", endpoint: provider === "gemini" ? "" : "https://example.test" });

test("API errors distinguish credentials, permissions, balance, quota, service and malformed responses", () => {
    const { describeApiError, httpError } = environment().load("api/errors.ts");
    assert.match(describeApiError(403, null, "Permission denied"), /Access denied/);
    assert.match(describeApiError(400, "API_KEY_INVALID", "Bad key"), /Invalid API key/);
    assert.match(describeApiError(402, null, ""), /balance/);
    assert.match(describeApiError(404, null, ""), /Model or API endpoint/);
    assert.match(describeApiError(429, null, ""), /rate limit/);
    assert.match(describeApiError(456, null, ""), /quota/);
    assert.match(describeApiError(503, null, ""), /server/);
    assert.match(describeApiError(-1, null, "fetch failed"), /Network/);
    assert.match(describeApiError(null, null, "missing content"), /no translation/);
    assert.match(describeApiError(null, null, "Failed to parse JSON"), /Invalid API response/);
    assert.match(describeApiError(null, null, "Translation timed out (60s)"), /timed out/);
    const error = httpError(403, '{"error":{"message":"Forbidden"}}');
    assert.equal(error.status, 403); assert.match(error.message, /Access denied/);
});

test("native cancellation aborts HTTP and is scoped to the requesting renderer", async () => {
    const e = environment(); const native = e.load("native.ts"); const previous = global.fetch; let signal;
    global.fetch = (_, options) => new Promise((resolve, reject) => {
        signal = options.signal; signal.addEventListener("abort", () => reject(Error("aborted")), { once: true });
    });
    try {
        const request = native.batGeminiFetch({ sender: { id: 1 } }, "gemini-a", "key", "{}", "request");
        await native.batCancelRequest({ sender: { id: 2 } }, "request"); assert.equal(signal.aborted, false);
        await native.batCancelRequest({ sender: { id: 1 } }, "request"); assert.equal(signal.aborted, true);
        assert.equal((await request).ok, false);
    } finally { global.fetch = previous; }
});

test("AI APIs reject missing, duplicate, unknown and malformed translation entries", async () => {
    const messages = [{ id: "a", text: "hello" }, { id: "b", text: "world" }];
    const valid = [{ id: "b", text: "two" }, { id: "a", text: "one" }];
    const invalid = [null, [], [{ id: "a", text: "one" }],
        [{ id: "a", text: "one" }, { id: "a", text: "again" }],
        [{ id: "a", text: "one" }, { id: "c", text: "unknown" }],
        [{ id: "a", text: "one" }, { id: "b", text: 123 }],
        [{ id: "a", text: "one" }, { id: "b", text: " " }]];
    for (const engine of ["gemini", "deepseek"]) {
        const e = environment(); delete e.mocks["api/batch.ts"];
        let response;
        if (engine === "gemini") e.native.batGeminiFetch = async () => ({ ok: true, data: JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(response) }] } }] }) });
        else e.native.batChatFetch = async () => ({ ok: true, data: JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }) });
        const { translateBatch } = e.load("api/batch.ts");
        const call = () => translateBatch({ target: target(engine), messages, targetLang: "ko", customPrompt: "" });
        response = valid; assert.deepEqual(await call(), [{ id: "a", text: "one" }, { id: "b", text: "two" }]);
        for (response of invalid) await assert.rejects(call(), /response|parse|translation/i);
        if (engine === "deepseek") {
            response = { b: "two", a: "one" }; assert.equal((await call())[0].text, "one");
            response = { a: "one" }; await assert.rejects(call(), /missing translations/);
        }
    }
});

test("Gemini errors and quota failures do not cancel an active DeepSeek batch", async () => {
    for (const quota of [false, true]) {
        const e = environment(), deepseek = deferred(); let signal;
        e.mocks["api/batch.ts"].translateBatch = async ({ target }, abort) => {
            if (target.provider === "gemini") throw Object.assign(Error("Gemini failed"), quota ? { status: 429, dailyQuota: true } : {});
            signal = abort; return deepseek.promise;
        };
        const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
        const a = task("a"), b = task("b"); b.target = { ...b.target, provider: "deepseek" };
        worker.enqueue(a); worker.enqueue(b); worker.flushNow();
        assert.equal(await a.result, ""); await tick(); assert.equal(signal.aborted, false); assert.equal(worker.registry.has("b"), true);
        deepseek.resolve([{ id: "b", text: "DeepSeek succeeded" }]);
        assert.equal(await b.result, "DeepSeek succeeded"); await tick(); assert.equal(worker.registry.size, 0);
    }
});

test("backoff honors Retry-After, isolates credentials and models, and probes recovery only once", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { withRequestBackoff } = environment().load("api/backoff.ts");
    const scope = { engine: "deepseek", apiKey: "key", model: "model", endpoint: "https://example.test" };
    let calls = 0;
    const limited = () => withRequestBackoff(scope, async () => { calls++; throw Object.assign(Error("rate limited"), { status: 429, retryAfterMs: 30000 }); });
    await assert.rejects(limited(), /rate limited/); await assert.rejects(limited(), /30s/); assert.equal(calls, 1);
    assert.equal(await withRequestBackoff({ ...scope, model: "other" }, async () => "other model"), "other model");
    assert.equal(await withRequestBackoff({ ...scope, apiKey: "other" }, async () => "other key"), "other key");
    t.mock.timers.tick(30000); const recovering = deferred();
    const probe = withRequestBackoff(scope, () => { calls++; return recovering.promise; });
    await assert.rejects(withRequestBackoff(scope, async () => { calls++; }), /recovery check/);
    recovering.resolve("recovered"); assert.equal(await probe, "recovered");
    assert.equal(await withRequestBackoff(scope, async () => "normal"), "normal"); assert.equal(calls, 2);
});

test("temporary failures increase the pause; cancellation does not block healthy requests", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const { withRequestBackoff } = environment().load("api/backoff.ts");
    const scope = { engine: "gemini", apiKey: "key", model: "model", endpoint: "url" };
    const failure = () => withRequestBackoff(scope, async () => { throw Object.assign(Error("server unavailable"), { status: 503 }); });
    await assert.rejects(failure(), /server/); await assert.rejects(failure(), /2s/);
    t.mock.timers.tick(2000); await assert.rejects(failure(), /server/); await assert.rejects(failure(), /4s/);
    t.mock.timers.tick(4000); await assert.rejects(withRequestBackoff(scope, async () => { throw Object.assign(Error("cancelled"), { name: "AbortError" }); }), /cancelled/);
    assert.equal(await withRequestBackoff(scope, async () => "recovered"), "recovered");
});

test("repeated DeepSeek 429 failures issue only one network request across channels", async () => {
    const e = environment(); delete e.mocks["api/batch.ts"]; let calls = 0;
    e.native.batChatFetch = async () => { calls++; return { ok: false, status: 429, retryAfter: "60", data: '{"error":{"message":"rate limit"}}' }; };
    const { safeTranslate } = e.load("api/translate.ts");
    for (const channel of ["1", "2", "3"]) await assert.rejects(safeTranslate("hello", { targetLang: "ko", engine: "deepseek", channelId: channel, messageId: "" }), /rate limit/i);
    assert.equal(calls, 1);
});

test("HTTP Retry-After values survive IPC and support seconds and dates", async () => {
    const e = environment(), previous = global.fetch;
    global.fetch = async () => ({ ok: false, status: 429, text: async () => "rate limited", headers: { get: () => "120" } });
    try {
        const response = await e.load("native.ts").batChatFetch({ sender: { id: 1 } }, "https://example.test", "key", "{}", "id");
        assert.equal(response.retryAfter, "120");
        const { parseRetryAfter } = e.load("api/errors.ts");
        assert.equal(parseRetryAfter(response.retryAfter), 120000); assert.equal(parseRetryAfter("garbage"), 0);
        const future = new Date(Date.now() + 60000).toUTCString(); assert.ok(parseRetryAfter(future) >= 58000);
    } finally { global.fetch = previous; }
});

test("Gemini preserves valid JSON field order, escapes and wrapped responses", async () => {
    const expected = [{ id: "a", text: 'Quotes "hello", slash \u005c, newline\n tab\t and JSON {"id":"data"}' }, { id: "b", text: "second" }];
    for (const reversed of [false, true]) {
        for (const wrapped of [false, true]) {
            const e = environment(); delete e.mocks["api/batch.ts"];
            const response = expected.map(row => reversed ? { text: row.text, id: row.id } : row);
            const json = JSON.stringify(response), text = wrapped ? "Here is the result:\n" + json + "\nDone." : json;
            e.native.batGeminiFetch = async () => ({ ok: true, data: JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) });
            const actual = await e.load("api/batch.ts").translateBatch({ target: target("gemini"), messages: [{ id: "a", text: "one" }, { id: "b", text: "two" }], targetLang: "ko", customPrompt: "" });
            assert.deepEqual(actual, expected);
        }
    }
});

test("Gemini still repairs literal newlines and unescaped quotes in malformed JSON", async () => {
    const e = environment(); delete e.mocks["api/batch.ts"];
    const text = '[{"id":"a","text":"line one\nHe said "hello"."}]';
    e.native.batGeminiFetch = async () => ({ ok: true, data: JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) });
    assert.deepEqual(await e.load("api/batch.ts").translateBatch({ target: target("gemini"), messages: [{ id: "a", text: "original" }], targetLang: "ko", customPrompt: "" }),
        [{ id: "a", text: 'line one\nHe said "hello".' }]);
});

test("toast deduplication stays bounded while retaining recent repeats", () => {
 const e=environment(), shown=[]; delete e.mocks['api/notify.ts']; e.mocks['utils/toast.ts']={toast:text=>shown.push(text)};
 const {showApiToast}=e.load('api/notify.ts');
 for(let i=0;i<101;i++)showApiToast('gemini','error '+i);
 showApiToast('gemini','error 100'); assert.equal(shown.length,101);
 showApiToast('gemini','error 0'); assert.equal(shown.length,102);
});

test("Gemini daily quota pauses only that key and model until Pacific midnight and survives a restart", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 29, 12) });
    const e = environment();
    const { withRequestBackoff, getNextPacificMidnight, QUOTA_STORE_KEY } = e.load("api/backoff.ts");
    const scope = { engine: "gemini", apiKey: "key", model: "model", endpoint: "url" };
    let calls = 0;
    const exhausted = () => withRequestBackoff(scope, async () => { calls++; throw Object.assign(Error("Daily quota reached."), { status: 429, dailyQuota: true }); });
    await assert.rejects(exhausted(), /Daily quota/); await assert.rejects(exhausted(), /Resets/); assert.equal(calls, 1);
    assert.equal(await withRequestBackoff({ ...scope, model: "other" }, async () => "other model"), "other model");
    await tick();
    const locks = Object.entries(e.dataStore.values.get(QUOTA_STORE_KEY));
    assert.equal(locks.length, 1); assert.match(locks[0][0], /^[0-9a-f]{16}$/); assert.equal(locks[0][1], getNextPacificMidnight());
    assert.ok(!JSON.stringify(locks).includes("key"));
    const restarted = environment(); restarted.dataStore.values.set(QUOTA_STORE_KEY, e.dataStore.values.get(QUOTA_STORE_KEY));
    await restarted.load("api/backoff.ts").loadDailyLocks();
    await assert.rejects(restarted.load("api/backoff.ts").withRequestBackoff(scope, async () => { calls++; }), /Daily quota/); assert.equal(calls, 1);
    t.mock.timers.tick(getNextPacificMidnight() - Date.now());
    assert.equal(await restarted.load("api/backoff.ts").withRequestBackoff(scope, async () => "reset"), "reset");
});

test("Gemini 429 details become a daily quota flag or a retry delay", async () => {
    const e = environment();
    const responses = {
        daily: { error: { message: "Quota exceeded", details: [{ violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] } },
        minute: { error: { message: "Quota exceeded", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "37s" }] } }
    };
    let kind;
    e.native.batGeminiFetch = async () => ({ ok: false, status: 429, retryAfter: null, data: JSON.stringify(responses[kind]) });
    const { complete } = e.load("api/client.ts");
    const request = { system: "", user: "" };
    kind = "daily"; const daily = await complete({ ...target("gemini"), model: "model-a" }, request).catch(error => error);
    assert.equal(daily.dailyQuota, true); assert.match(daily.message, /Daily quota/);
    kind = "minute"; const minute = await complete({ ...target("gemini"), model: "model-b" }, request).catch(error => error);
    assert.equal(minute.dailyQuota, false); assert.equal(minute.retryAfterMs, 37000);
});

test("paused-request toasts appear once per pause instead of once per failed batch", () => {
    const e = environment(), shown = []; delete e.mocks["api/notify.ts"]; e.mocks["utils/toast.ts"] = { toast: text => shown.push(text) };
    const { reportTranslationError } = e.load("api/notify.ts");
    for (let seconds = 30; seconds > 20; seconds--) {
        reportTranslationError("gemini", Object.assign(Error(`API rate limit exceeded Try again in ${seconds}s.`), { backoffUntil: Date.now() + seconds * 1000, backoffReason: "API rate limit exceeded" }));
    }
    assert.deepEqual(shown, ["Gemini: API rate limit exceeded Try again in 30s."]);
});

test("Gemini API keys are sent in a header to the fixed Google host", async () => {
    const e = environment(), previous = global.fetch; let url, headers, calls = 0;
    global.fetch = async (target, options) => { calls++; url = target; headers = options.headers; return { ok: true, status: 200, text: async () => "{}", headers: { get: () => null } }; };
    try {
        const native = e.load("native.ts");
        await native.batGeminiFetch({ sender: { id: 1 } }, "gemini-3.1-flash-lite", "secret", "{}", "id");
        assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent");
        assert.equal(headers["x-goog-api-key"], "secret");
        for (const model of ["../../evil", "a/b", "x?y", "", 5]) assert.equal((await native.batGeminiFetch({ sender: { id: 1 } }, model, "secret", "{}", "id")).ok, false);
        assert.equal(calls, 1);
    } finally { global.fetch = previous; }
});

test("DeepSeek endpoints must be plain https URLs", async () => {
    const e = environment(), previous = global.fetch; let calls = 0;
    global.fetch = async () => { calls++; return { ok: true, status: 200, text: async () => "{}", headers: { get: () => null } }; };
    try {
        const native = e.load("native.ts");
        assert.equal((await native.batChatFetch({ sender: { id: 1 } }, "https://api.deepseek.com/chat/completions", "key", "{}", "id")).ok, true);
        for (const url of ["http://api.deepseek.com/chat", "file:///etc/passwd", "https://user:pw@example.com/", "not a url", ""]) {
            assert.equal((await native.batChatFetch({ sender: { id: 1 } }, url, "key", "{}", "id")).ok, false, url);
        }
        assert.equal(calls, 1);
    } finally { global.fetch = previous; }
});

test("OpenAI engine sends a Chat Completions request to the OpenAI endpoint", async () => {
    const e = environment({ openaiApiKey: "sk-test", openaiModel: "gpt-5.6-luna", openaiBaseUrl: "https://api.openai.com/v1/chat/completions" });
    delete e.mocks["api/batch.ts"]; let call;
    e.native.batChatFetch = async (endpoint, key, payload) => {
        call = { endpoint, key, payload: JSON.parse(payload) };
        const ids = Object.keys(JSON.parse(call.payload.messages[1].content.match(/<target_messages>\n(.*)\n<\/target_messages>/s)[1]));
        const content = JSON.stringify(ids.map(id => ({ id, text: "안녕" })));
        return { ok: true, status: 200, data: JSON.stringify({ choices: [{ message: { content } }] }) };
    };
    const { safeTranslate } = e.load("api/translate.ts");
    assert.equal(await safeTranslate("hello", { targetLang: "ko", engine: "openai", channelId: "123", messageId: "" }), "안녕");
    assert.equal(call.endpoint, "https://api.openai.com/v1/chat/completions"); assert.equal(call.key, "sk-test");
    assert.equal(call.payload.model, "gpt-5.6-luna"); assert.equal(call.payload.reasoning_effort, "none");
    assert.equal(call.payload.max_tokens, undefined); assert.equal(call.payload.temperature, undefined); assert.equal(call.payload.thinking, undefined);
    const oSeries = e.load("api/client.ts").buildChatPayload("openai", "o4-mini", "s", "u", 100);
    assert.equal(oSeries.reasoning_effort, "low"); assert.equal(oSeries.max_completion_tokens, 4196);
    const legacy = e.load("api/client.ts").buildChatPayload("openai", "gpt-4o-mini", "s", "u", 100);
    assert.equal(legacy.reasoning_effort, undefined); assert.equal(legacy.temperature, 0.3); assert.equal(legacy.max_completion_tokens, 100);
});

test("Deploy's DeepSeek endpoint gets reasoning_effort none and no response_format", async () => {
    const e = environment();
    const deploy = "https://api-cdn.deploy.com/api/v1/chat/completions";
    const model = "deepseek-ai/deepseek-v4.1-flash-1214";
    let call;
    e.native.batChatFetch = async (endpoint, key, payload) => {
        call = { endpoint, key, payload: JSON.parse(payload) };
        return { ok: true, status: 200, data: JSON.stringify({ choices: [{ message: { content: "OK" } }] }) };
    };
    const { complete } = e.load("api/client.ts");
    assert.equal(await complete({ provider: "deepseek", apiKey: "key", model, endpoint: deploy }, { system: "s", user: "u" }), "OK");
    assert.equal(call.endpoint, deploy); assert.equal(call.payload.model, model);
    assert.equal(call.payload.reasoning_effort, "none"); assert.equal(call.payload.max_tokens, 1024);
    assert.equal(call.payload.response_format, undefined); assert.equal(call.payload.thinking, undefined);

    const official = e.load("api/client.ts").buildChatPayload("deepseek", "deepseek-v4-flash", "s", "u", 100, true, 0.3, "https://api.deepseek.com/chat/completions");
    assert.equal(official.reasoning_effort, undefined); assert.equal(official.response_format.type, "json_object"); assert.equal(official.thinking.type, "disabled");
});

test("malformed provider error payloads are classified instead of throwing a TypeError", () => {
    const { describeApiError, httpError } = environment().load("api/errors.ts");
    for (const raw of ['{"error":{"message":123}}', '{"error":{"message":{"detail":"slow down"}}}', '{"message":null}']) {
        assert.doesNotThrow(() => httpError(400, raw));
    }
    assert.match(httpError(400, '{"error":{"message":123}}').message, /Invalid API request/);
    assert.match(httpError(429, '{"error":{"message":{"detail":"slow down"}}}').message, /rate limit/);
    assert.match(describeApiError(null, null, 42), /Translation failed/);
    assert.equal(describeApiError(null, null, null), "Translation failed");
});

test("Retry-After and provider retry delays are capped at five minutes", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const e = environment(), { parseRetryAfter, MAX_RETRY_AFTER_MS } = e.load("api/errors.ts");
    assert.equal(MAX_RETRY_AFTER_MS, 5 * 60_000);
    assert.equal(parseRetryAfter("999999999"), MAX_RETRY_AFTER_MS);
    assert.equal(parseRetryAfter(new Date(Date.now() + 86_400_000).toUTCString()), MAX_RETRY_AFTER_MS);
    assert.equal(parseRetryAfter("-10"), 0); assert.equal(parseRetryAfter("garbage"), 0);

    const { withRequestBackoff } = e.load("api/backoff.ts");
    const scope = { engine: "deepseek", apiKey: "key", model: "model", endpoint: "https://example.test" };
    await assert.rejects(withRequestBackoff(scope, async () => {
        throw Object.assign(Error("rate limited"), { status: 429, retryAfterMs: 86_400_000 });
    }), /rate limited/);
    let paused;
    try { await withRequestBackoff(scope, async () => "should not run"); } catch (error) { paused = error; }
    assert.ok(paused?.backoffUntil);
    assert.ok(paused.backoffUntil - Date.now() <= MAX_RETRY_AFTER_MS);
    assert.match(paused.message, /5m/);
});

test("the web build imports safely and reports a clear desktop-only error", async () => {
    const e = environment({}, { web: true });
    assert.equal(e.load("api/platform.ts").isNativeAvailable(), false);
    await assert.rejects(e.load("api/nativeRequest.ts").nativeRequest(async () => "should not run"), /Discord desktop app/);
    await assert.rejects(e.load("api/client.ts").complete(
        { provider: "gemini", apiKey: "key", model: "model", endpoint: "" }, { system: "", user: "" }
    ), /Discord desktop app/);
});

test("a concurrent timeout cannot shorten a longer Retry-After pause", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const e = environment(), { withRequestBackoff, recordRequestFailure } = e.load("api/backoff.ts");
    const scope = { engine: "deepseek", apiKey: "key", model: "model", endpoint: "https://example.test" };
    await assert.rejects(withRequestBackoff(scope, async () => {
        throw Object.assign(Error("rate limited"), { status: 429, retryAfterMs: 300_000 });
    }), /rate limited/);
    const afterTimeout = recordRequestFailure(scope, Error("Translation timed out (60s)"));
    assert.ok(afterTimeout.until - Date.now() >= 299_000, "the five-minute pause is kept, not replaced with a 4s timeout pause");
    let paused;
    try { await withRequestBackoff(scope, async () => "should not run"); } catch (error) { paused = error; }
    assert.match(paused.message, /5m/); assert.match(paused.message, /rate limited/);
});

test("a later timeout cannot shorten an active daily quota lock", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 10, 29, 12) });
    const e = environment();
    const { withRequestBackoff, recordRequestFailure, requestScope, getNextPacificMidnight } = e.load("api/backoff.ts");
    const target = { provider: "gemini", apiKey: "key", model: "model", endpoint: "" };
    await assert.rejects(withRequestBackoff(requestScope(target), async () => {
        throw Object.assign(Error("Daily quota reached."), { status: 429, dailyQuota: true });
    }), /Daily quota/);
    const timeout = recordRequestFailure(requestScope(target), Error("Translation timed out (60s)"));
    assert.equal(timeout.until, getNextPacificMidnight());
    assert.match(timeout.reason, /Daily quota/);
    await assert.rejects(withRequestBackoff(requestScope(target), async () => "should not run"), /Resets/);
});

test("Auto detection never silently bills another provider for an unknown engine", async () => {
    const e = languageEnvironment(); let calls = 0;
    e.mocks["api/client.ts"] = { complete: async () => { calls++; return ""; } };
    e.messages._array = [{ id: "100", content: "こんにちは、元気ですか", author: { id: "other" } }];
    const { detectOutgoingLanguage } = e.load("api/detectLanguage.ts");
    assert.equal(await detectOutgoingLanguage("123", "disable", new AbortController().signal), null);
    assert.equal(calls, 0);
});
