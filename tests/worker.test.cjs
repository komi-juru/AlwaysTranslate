/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, path, test, ts, tick, deferred, environment, task } = require("./harness.cjs");

test("messages queued within the batch window share one request that later messages cannot delay", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => { calls++; return messages.map(m => ({ id: m.id, text: "translated" })); };
    const { AiChannelWorker, aiWorkers } = e.load("api/worker.ts");
    const worker = new AiChannelWorker("123"); aiWorkers.set("123", worker);
    const first = task("first"), second = task("second"); worker.enqueue(first);
    t.mock.timers.tick(150); worker.enqueue(second);
    t.mock.timers.tick(49); assert.equal(calls, 0); assert.equal(worker.registry.size, 2);
    t.mock.timers.tick(1); assert.deepEqual(await Promise.all([first.result, second.result]), ["translated", "translated"]); await tick();
    assert.equal(worker.registry.size, 0); assert.equal(aiWorkers.size, 0); assert.equal(calls, 1);
});

test("hung AI requests abort at the task deadline and ignore late completion", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const engine of ["gemini", "deepseek"]) {
        const e = environment(); const pending = deferred(); let signal;
        e.mocks["api/batch.ts"].translateBatch = (_, abort) => { signal = abort; return pending.promise; };
        const workers = e.load("api/worker.ts");
        const worker = new workers.AiChannelWorker("123");
        const job = task(engine); job.target = { ...job.target, provider: engine }; worker.enqueue(job); worker.flushNow(); await tick();
        t.mock.timers.tick(20000); assert.equal(signal.aborted, false);
        t.mock.timers.tick(39999); assert.equal(signal.aborted, false);
        t.mock.timers.tick(1); assert.equal(await job.result, ""); assert.ok(signal.aborted);
        pending.resolve([{ id: engine, text: "late" }]);
        await tick(); assert.equal(worker.registry.size, 0); assert.equal(worker.state, "IDLE");
    }
});

test("native IPC hangs are bounded and cancellation is forwarded", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(); const cancelled = [];
    e.native.batCancelRequest = async id => cancelled.push(id);
    const { nativeRequest } = e.load("api/nativeRequest.ts");
    let id;
    const promise = nativeRequest(requestId => { id = requestId; return new Promise(() => {}); });
    const rejection = assert.rejects(promise, /timed out/);
    t.mock.timers.tick(60000); await rejection;
    assert.deepEqual(cancelled, [id]);
});

test("reset cancels a worker waiting for a request slot without sending", async () => {
    const e = environment(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async () => { calls++; return []; };
    const { AiChannelWorker } = e.load("api/worker.ts");
    const { aiRequestLimiters } = e.load("api/requestLimiter.ts");
    const releases = await Promise.all([aiRequestLimiters.gemini.acquire(), aiRequestLimiters.gemini.acquire()]);
    const w = new AiChannelWorker("123"); const t = task("a"); w.enqueue(t); w.flushNow(); w.reset(); releases.forEach(release => release());
    assert.equal(await t.result, ""); await tick(); assert.equal(calls, 0);
});

test("reset aborts active requests and cancels chunks waiting for a slot", async () => {
    const e = environment(); e.mocks["constants.ts"] = { MAX_BATCH_MESSAGES: 1, MAX_TRANSLATION_CHARS: 6000, BATCH_DEBOUNCE_MS: 200 };
    const signals = []; let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async (_, signal) => { calls++; signals.push(signal); return new Promise(() => {}); };
    const { AiChannelWorker } = e.load("api/worker.ts");
    const worker = new AiChannelWorker("123"), jobs = [task("a"), task("b"), task("c")];
    jobs.forEach(job => worker.enqueue(job)); worker.flushNow();
    await tick(); assert.equal(calls, 2); worker.reset(); assert.ok(signals.every(signal => signal.aborted));
    assert.deepEqual(await Promise.all(jobs.map(job => job.result)), ["", "", ""]); await tick(); assert.equal(calls, 2);
});

test("queued requests retain their model and complete custom prompt after settings change", async () => {
    const e = environment({ channelList: [{ id: "123", aiCustomPrompt: "formal|||keep names" }] }); let received;
    e.mocks["api/batch.ts"].translateBatch = async request => { received = request; return request.messages.map(m => ({ id: m.id, text: "result" })); };
    const { translate } = e.load("api/translate.ts");
    const result = translate("hello", { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: "gemini" });
    e.store.geminiModel = "changed-model";
    e.load("api/worker.ts").aiWorkers.get("123").flushNow();
    assert.equal(await result, "result"); assert.equal(received.customPrompt, "formal|||keep names"); assert.equal(received.target.model, "gemini-a");
});

test("AI engines have separate bounded concurrency and cancelled waiters release their place", async () => {
    const e = environment();
    const { AiChannelWorker } = e.load("api/worker.ts");
    const held = deferred(); let geminiActive = 0, peak = 0, deepseekCalls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ target, messages }) => {
        if (target.provider === "deepseek") { deepseekCalls++; return messages.map(m => ({ id: m.id, text: "independent" })); }
        peak = Math.max(peak, ++geminiActive); await held.promise; geminiActive--;
        return messages.map(m => ({ id: m.id, text: "done" }));
    };
    const workers = ["1", "2", "3", "4"].map(id => new AiChannelWorker(id));
    const jobs = workers.map((w, i) => { const job = task("job" + i); w.enqueue(job); w.flushNow(); return job; });
    await tick(); assert.equal(geminiActive, 2);
    workers[2].reset(); assert.equal(await jobs[2].result, "");
    const separate = new AiChannelWorker("5"), other = task("deepseek"); other.target = { ...other.target, provider: "deepseek" };
    separate.enqueue(other); separate.flushNow(); assert.equal(await other.result, "independent"); assert.equal(deepseekCalls, 1);
    held.resolve(); assert.deepEqual(await Promise.all(jobs.map(j => j.result)), ["done", "done", "", "done"]);
    assert.equal(peak, 2); await tick(); assert.equal(geminiActive, 0);
});

test("a new batch can start while an earlier request is still running when a provider slot is free", async () => {
    const e = environment(); const first = deferred(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        calls++; if (calls === 1) await first.promise;
        return messages.map(m => ({ id: m.id, text: m.text }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const a = task("a"), b = task("b"); worker.enqueue(a); worker.flushNow(); await tick();
    worker.enqueue(b); worker.flushNow(); await tick(); assert.equal(calls, 2, "b is not held behind a while a slot is free");
    assert.equal(await b.result, "b");
    first.resolve(); assert.equal(await a.result, "a"); await tick();
    assert.equal(calls, 2); assert.equal(worker.registry.size, 0);
});

test("API failures propagate through the worker to message retries, including reported errors", async () => {
    for (const handled of [false, true]) {
        const e = environment(); if (handled) e.mocks["api/notify.ts"].reportTranslationError = () => {};
        e.mocks["api/batch.ts"].translateBatch = async () => { throw Error("Invalid API key"); };
        const { safeTranslate } = e.load("api/translate.ts");
        await assert.rejects(safeTranslate("hello", { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" }), /Invalid API key/);
        await tick(); assert.equal(e.load("api/worker.ts").aiWorkers.size, 0);
        e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => messages.map(m => ({ id: m.id, text: "translated" }));
        assert.equal(await safeTranslate("hello", { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" }), "translated");
    }
});

test("worker deadlines expose a timeout reason and release the request slot", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(); let signal;
    e.mocks["api/batch.ts"].translateBatch = (_, abort) => { signal = abort; return new Promise(() => {}); };
    const { safeTranslate } = e.load("api/translate.ts");
    const translating = safeTranslate("hello", { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" });
    const rejected = assert.rejects(translating, /timed out/); await tick();
    t.mock.timers.tick(60000); await rejected; await tick(); assert.equal(signal.aborted, true);
    assert.equal(e.load("api/worker.ts").aiWorkers.size, 0);
});

test("batch packing respects both total characters and message count without splitting short messages", () => {
    const { batchTranslationTasks } = environment().load("utils/batching.ts");
    const tasks = [3000, 3000, 1, 5999, 6000].map((length, id) => ({ id, text: "x".repeat(length) }));
    const batches = batchTranslationTasks(tasks);
    assert.deepEqual(batches.map(b => b.length), [2, 2, 1]); assert.deepEqual(batches.flat(), tasks);
    assert.ok(batches.every(b => b.reduce((total, task) => total + task.text.length, 0) <= 6000));
    assert.deepEqual(batchTranslationTasks(tasks, 6000, 1).map(b => b.length), [1, 1, 1, 1, 1]);
});

test("workers cap each API batch at 6000 characters for both AI engines", async () => {
    for (const engine of ["gemini", "deepseek"]) {
        const e = environment(), requests = [];
        e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
            requests.push(messages); return messages.map(m => ({ id: m.id, text: "done" }));
        };
        const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
        const tasks = [task("a", "a".repeat(4000)), task("b", "b".repeat(4000)), task("c", "c".repeat(4000))];
        tasks.forEach(job => { job.target = { ...job.target, provider: engine }; worker.enqueue(job); }); worker.flushNow();
        assert.deepEqual(await Promise.all(tasks.map(job => job.result)), ["done", "done", "done"]);
        assert.equal(requests.length, 3); assert.ok(requests.every(batch => batch.reduce((sum, m) => sum + m.text.length, 0) <= 6000));
    }
});

test("long message translations reassemble in source order and retain code and links", async () => {
    for (const engine of ["gemini", "deepseek"]) {
        const e = environment(), batches = [];
        e.mocks["api/batch.ts"].translateBatch = async ({ messages, targetLang: target, customPrompt: prompt }) => {
            assert.equal(target, "ko"); assert.equal(prompt, "keep tone"); batches.push(messages);
            return messages.map(m => ({ id: m.id, text: m.text.toUpperCase() }));
        };
        const { safeTranslate } = e.load("api/translate.ts");
        const text = "a".repeat(3500) + "\n\n" + "b".repeat(3500) + "\n" + "c".repeat(3500) + " \u0060code stays lowercase\u0060 https://example.test/path";
        const result = await safeTranslate(text, { targetLang: "ko", engine: engine, channelId: "123", messageId: "", customPrompt: "keep tone" });
        const expected = "A".repeat(3500) + "\n\n" + "B".repeat(3500) + "\n" + "C".repeat(3500) + " \u0060code stays lowercase\u0060 https://example.test/path";
        assert.equal(result, expected); assert.ok(batches.length >= 2);
        assert.ok(batches.every(batch => batch.reduce((sum, m) => sum + m.text.length, 0) <= 6000));
    }
});

test("a failed long-message fragment rejects the complete translation without returning partial text", async () => {
    const e = environment(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        if (++calls === 2) throw Error("second fragment failed");
        return messages.map(m => ({ id: m.id, text: "partial translation" }));
    };
    const { safeTranslate } = e.load("api/translate.ts");
    await assert.rejects(safeTranslate("a".repeat(4000) + "\n\n" + "b".repeat(4000), { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" }), /second fragment failed/);
    assert.equal(calls, 2); await tick(); assert.equal(e.load("api/worker.ts").aiWorkers.size, 0);
});

test("expired active requests abort even when newer work is queued", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(); let firstSignal, calls = 0;
    e.mocks["api/batch.ts"].translateBatch = ({ messages }, signal) => {
        if (++calls > 1) return Promise.resolve(messages.map(m => ({ id: m.id, text: "new result" })));
        firstSignal = signal;
        return new Promise((resolve, reject) => firstSignal.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const old = task("old"); worker.enqueue(old);
    await tick(); t.mock.timers.tick(1000); await tick(); assert.ok(firstSignal);
    t.mock.timers.tick(45000); const next = task("next"); worker.enqueue(next);
    t.mock.timers.tick(5000);
    // "next" uses the other provider slot and finishes before the old request's dispatch-based deadline.
    assert.equal(await next.result, "new result"); await tick();
    // old was dispatched at t≈1s (after ticks run, the request starts), so its deadline expires at t≈61s.
    t.mock.timers.tick(10001); assert.equal(await old.result, ""); await tick();
    assert.equal(firstSignal.aborted, true); assert.equal(worker.registry.size, 0);
});

test("three normal 8-second batches finish within the total deadline in FIFO order", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(); const order = []; let active = 0, peak = 0;
    e.mocks["api/batch.ts"].translateBatch = ({ messages }, signal) => {
        order.push(messages[0].id); peak = Math.max(peak, ++active);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { active--; resolve(messages.map(message => ({ id: message.id, text: "done" }))); }, 8000);
            signal.addEventListener("abort", () => { clearTimeout(timer); active--; reject(Error("aborted")); }, { once: true });
        });
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const jobs = [task("a", "a".repeat(4000)), task("b", "b".repeat(4000)), task("c", "c".repeat(4000))];
    jobs[1].dmPrompt = "different prompt";
    jobs.forEach(job => worker.enqueue(job)); worker.flushNow(); await tick(); assert.deepEqual(order, ["a", "b"]);
    t.mock.timers.tick(8000); await tick(); assert.deepEqual(order, ["a", "b", "c"]);
    t.mock.timers.tick(8000); await tick(); assert.deepEqual(await Promise.all(jobs.map(job => job.result)), ["done", "done", "done"]);
    assert.equal(peak, 2); assert.equal(active, 0); assert.equal(worker.registry.size, 0);
});

test("work arriving during an active wave retains its original accumulation time", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = ({ messages }) => {
        calls++;
        return new Promise(resolve => setTimeout(() => resolve(messages.map(message => ({ id: message.id, text: "done" }))), calls === 1 ? 16000 : 0));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const first = task("first"), next = task("next"); worker.enqueue(first); worker.flushNow(); await tick();
    t.mock.timers.tick(5000); worker.enqueue(next);
    t.mock.timers.tick(11000); await tick(); assert.equal(await first.result, "done"); assert.equal(calls, 2);
    t.mock.timers.tick(1); await tick(); assert.equal(await next.result, "done");
});

test("a failed batch does not discard other batches using the same engine", async () => {
    const e = environment(), calls = [];
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        calls.push(messages[0].id);
        if (messages[0].id === "bad") throw Error("malformed response");
        return messages.map(message => ({ id: message.id, text: "done" }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const jobs = [task("bad", "a".repeat(4000)), task("good", "b".repeat(4000)), task("waiting", "c".repeat(4000))];
    jobs.forEach(job => worker.enqueue(job)); worker.flushNow();
    assert.deepEqual(await Promise.all(jobs.map(job => job.result)), ["", "done", "done"]);
    assert.deepEqual(calls, ["bad", "good", "waiting"]); await tick(); assert.equal(worker.registry.size, 0);
});

test("work arriving during a failed batch remains queued and can run", async () => {
    const e = environment(), failing = deferred();
    e.mocks["api/batch.ts"].translateBatch = ({ target, messages }) => target.provider === "gemini" ? failing.promise
        : Promise.resolve(messages.map(m => ({ id: m.id, text: "translated:" + m.text })));
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const first = task("first"), next = task("next"); next.target = { ...next.target, provider: "deepseek" };
    worker.enqueue(first); worker.flushNow(); await tick(); worker.enqueue(next);
    failing.reject(Error("Gemini failed")); assert.equal(await first.result, ""); await tick();
    assert.equal(worker.registry.has("next"), true); worker.flushNow();
    assert.equal(await next.result, "translated:next"); await tick(); assert.equal(worker.registry.size, 0);
});

test("an unavailable error notification cannot strand queued translations", async () => {
    const e = environment();
    e.mocks["api/notify.ts"].reportTranslationError = () => { throw Error("toast unavailable"); };
    e.mocks["api/batch.ts"].translateBatch = async ({ target, messages }) => {
        if (target.provider === "gemini") throw Error("API failed");
        return messages.map(m => ({ id: m.id, text: "translated:" + m.text }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const a = task("a"), b = task("b"); b.target = { ...b.target, provider: "deepseek" };
    worker.enqueue(a); worker.enqueue(b); worker.flushNow();
    assert.deepEqual(await Promise.all([a.result, b.result]), ["", "translated:b"]);
    await tick(); assert.equal(worker.state, "IDLE"); assert.equal(worker.registry.size, 0);
});

test("a channel backlog does not monopolize all global request slots", async () => {
    const e = environment(), a = deferred(), b = deferred(), order = [];
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        const id = messages[0].id; order.push(id);
        if (id === "a") await a.promise;
        if (id === "b") await b.promise;
        return messages.map(message => ({ id: message.id, text: "done" }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), busy = new AiChannelWorker("123"), other = new AiChannelWorker("456");
    const jobs = ["a", "b", "c", "d"].map(id => task(id, id.repeat(4000)));
    jobs.forEach(job => busy.enqueue(job)); busy.flushNow(); await tick(); assert.deepEqual(order, ["a", "b"]);
    const waiting = task("other"); other.enqueue(waiting); other.flushNow(); await tick();
    a.resolve(); await tick(); assert.equal(order[2], "other"); assert.equal(await waiting.result, "done");
    b.resolve(); assert.deepEqual(await Promise.all(jobs.map(job => job.result)), ["done", "done", "done", "done"]);
    await tick(); assert.equal(busy.registry.size, 0); assert.equal(other.registry.size, 0);
});

test("a failed long translation cancels only its own remaining chunks for both engines", async () => {
    for (const engine of ["gemini", "deepseek"]) {
        const e = environment(), first = deferred(), second = deferred(), requests = [];
        e.mocks["api/batch.ts"].translateBatch = (...args) => {
            requests.push(args);
            if (requests.length === 1) return first.promise;
            if (requests.length === 2) return second.promise;
            return Promise.resolve(args[0].messages.map(m => ({ id: m.id, text: "other translated" })));
        };
        const { translate } = e.load("api/translate.ts"), workers = e.load("api/worker.ts");
        const long = translate("x".repeat(30000), { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: engine });
        const failed = assert.rejects(long, /first chunk failed/);
        const other = translate("other", { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: engine });
        workers.aiWorkers.get("123").flushNow(); await tick(); assert.equal(requests.length, 2);
        first.reject(Error("first chunk failed")); await failed; await tick();
        assert.equal(await other, "other translated"); assert.equal(requests.length, 3);
        assert.equal(requests[1][1].aborted, true);
        second.resolve(requests[1][0].messages.map(m => ({ id: m.id, text: "late" }))); await tick();
        assert.equal(workers.aiWorkers.size, 0);
    }
});

test("cancelling a chunk preserves other messages in its active batch", async () => {
    const e = environment(), first = deferred(), mixed = deferred(), requests = [];
    e.mocks["api/batch.ts"].translateBatch = (...args) => { requests.push(args); return requests.length === 1 ? first.promise : mixed.promise; };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const jobs = [task("first", "x".repeat(6000)), task("sibling", "x".repeat(3000)), task("other", "y".repeat(1000)), task("queued", "x".repeat(6000))];
    for (const job of jobs) { if (job.id !== "other") job.groupId = "long-message"; worker.enqueue(job); }
    worker.flushNow(); await tick(); assert.equal(requests.length, 2);
    first.reject(Error("failed")); await tick();
    assert.equal(requests[1][1].aborted, false); assert.equal(worker.registry.size, 1); assert.equal(worker.registry.has("other"), true);
    mixed.resolve([{ id: "sibling", text: "late" }, { id: "other", text: "success" }]);
    assert.deepEqual(await Promise.all(jobs.map(job => job.result)), ["", "", "success", ""]);
    await tick(); assert.equal(requests.length, 2); assert.equal(worker.registry.size, 0);
});

test("empty chunk results cancel sibling chunks without waiting for a hung request", async () => {
    const e = environment(), first = deferred(), requests = [];
    e.mocks["api/batch.ts"].translateBatch = (...args) => { requests.push(args); return requests.length === 1 ? first.promise : new Promise(() => {}); };
    const { translate } = e.load("api/translate.ts"), workers = e.load("api/worker.ts");
    const result = translate("x".repeat(18000), { channelId: "123", messageId: "", targetLang: "ko", engine: "gemini" });
    const failed = assert.rejects(result, /no result/);
    await tick(); first.resolve(requests[0][0].messages.map(m => ({ id: m.id, text: "" }))); await failed; await tick();
    assert.equal(requests.length, 2); assert.equal(requests[1][1].aborted, true); assert.equal(workers.aiWorkers.size, 0);
});

test("a chunk deadline cancels its siblings and releases all worker state", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(), signals = [];
    e.mocks["api/batch.ts"].translateBatch = (_, signal) => { signals.push(signal); return new Promise(() => {}); };
    const { translate } = e.load("api/translate.ts"), workers = e.load("api/worker.ts");
    const result = translate("x".repeat(30000), { channelId: "123", messageId: "", targetLang: "ko", engine: "gemini" });
    const failed = assert.rejects(result, /timed out/); await tick();
    t.mock.timers.tick(60000); await failed; await tick();
    assert.equal(signals.length, 2); assert.ok(signals.every(signal => signal.aborted)); assert.equal(workers.aiWorkers.size, 0);
});

test("resetting a grouped translation retains the existing empty-result cancellation behavior", async () => {
    const e = environment(), { translate } = e.load("api/translate.ts"), workers = e.load("api/worker.ts");
    const result = translate("x".repeat(18000), { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: "gemini" });
    workers.resetAllWorkers(); assert.equal(await result, ""); assert.equal(workers.aiWorkers.size, 0);
});

test("a timed-out batch records provider backoff and the next batch is not sent while paused", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(), requests = [], reports = [];
    delete e.mocks["api/batch.ts"];
    e.native.batGeminiFetch = () => { requests.push(1); return new Promise(() => { }); };
    e.native.batCancelRequest = async () => { };
    e.mocks["api/notify.ts"].reportTranslationError = (engine, error) => reports.push(error);
    const { translate } = e.load("api/translate.ts"), workers = e.load("api/worker.ts");

    const first = translate("one", { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: "gemini" });
    workers.aiWorkers.get("123").flushNow(); await tick(); assert.equal(requests.length, 1);
    const rejected = assert.rejects(first, /timed out/);
    t.mock.timers.tick(60000); await rejected; await tick();

    assert.equal(requests.length, 1);
    assert.equal(reports.length, 1); assert.match(reports[0].message, /timed out/);
    assert.ok(reports[0].backoffUntil > Date.now(), "the timeout is recorded as a provider pause");
    assert.equal(workers.aiWorkers.size, 0);

    // The next message reaches the worker, but the request layer refuses to call the paused provider.
    const second = translate("two", { channelId: "123", messageId: "123456789012345678", targetLang: "ko", engine: "gemini" });
    const secondRejected = assert.rejects(second, /Try again/);
    workers.aiWorkers.get("123")?.flushNow(); await tick();
    await secondRejected;
    assert.equal(requests.length, 1, "a paused provider receives no second network request");
    assert.equal(workers.aiWorkers.size, 0);
});

test("waiting for a request slot does not consume the 60-second request deadline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(), { aiRequestLimiters } = e.load("api/requestLimiter.ts");
    const releases = await Promise.all([aiRequestLimiters.gemini.acquire(), aiRequestLimiters.gemini.acquire()]);
    let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => {
        calls++; return messages.map(message => ({ id: message.id, text: message.text }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123"), job = task("queued");
    worker.enqueue(job); worker.flushNow(); await tick(); assert.equal(calls, 0);

    t.mock.timers.tick(60000); await tick();
    let settled = false; job.result.then(() => { settled = true; }); await tick();
    assert.equal(calls, 0); assert.equal(settled, false, "the task is still waiting and has not timed out");

    releases.forEach(release => release()); await tick();
    assert.equal(await job.result, "queued"); assert.equal(calls, 1);
    await tick(); assert.equal(worker.registry.size, 0);
});

test("a slow provider batch does not block a fast provider batch in the same channel", async () => {
    const e = environment(), slow = deferred(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ target, messages }) => {
        calls++; if (target.provider === "gemini") await slow.promise;
        return messages.map(message => ({ id: message.id, text: message.text }));
    };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123");
    const a = task("slow"), b = task("fast");
    b.target = { ...b.target, provider: "deepseek", endpoint: "https://example.test" };
    worker.enqueue(a); worker.flushNow(); await tick(); assert.equal(calls, 1);
    worker.enqueue(b); worker.flushNow(); await tick(); assert.equal(calls, 2);
    assert.equal(await b.result, "fast");
    slow.resolve(); assert.equal(await a.result, "slow"); await tick();
    assert.equal(worker.registry.size, 0);
});

test("a batch waiting for a global request slot is still bounded by the queue deadline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const e = environment(), { aiRequestLimiters } = e.load("api/requestLimiter.ts"), { QUEUE_TIMEOUT_MS } = e.load("api/errors.ts");
    const releases = await Promise.all([aiRequestLimiters.gemini.acquire(), aiRequestLimiters.gemini.acquire()]);
    let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async () => { calls++; return []; };
    const { AiChannelWorker } = e.load("api/worker.ts"), worker = new AiChannelWorker("123"), result = deferred();
    const base = task("waiting");
    const job = { ...base, resolve: result.resolve, reject: result.reject };
    worker.enqueue(job); worker.flushNow(); await tick(); assert.equal(calls, 0);
    const rejection = assert.rejects(result.promise, /waited too long/);
    t.mock.timers.tick(QUEUE_TIMEOUT_MS); await rejection; await tick();
    assert.equal(calls, 0); assert.equal(worker.registry.size, 0);
    releases.forEach(release => release()); await tick();
    assert.equal(calls, 0, "a task rejected by the queue deadline never reaches the provider");
});
