/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, tick, deferred, environment, translationHookRunner, translationHookProps } = require("./harness.cjs");

test("cache keys use fingerprints and never persist prompts or message text", async () => {
    const e = environment(); const { getCacheKey, fingerprint } = e.load("utils/hash.ts");
    const key = (channel = "1", engine = "gemini", target = "ko", source = "hello") => getCacheKey(channel, engine, target, source);
    const original = key();
    assert.equal(fingerprint("abc"), fingerprint("abc")); assert.notEqual(fingerprint("abc"), fingerprint("abd"));
    assert.match(fingerprint(""), /^[0-9a-f]{16}$/);
    assert.match(original, /^v6:[0-9a-f]{16}:[0-9a-f]{32}$/); assert.equal(original, key("2"));
    assert.equal(original.includes("hello"), false);
    assert.notEqual(original, key("1", "gemini", "ko", "hello!")); assert.equal(original, key("1", "gemini", "ko", "hello"));
    assert.notEqual(original, key("1", "deepseek")); assert.notEqual(original, key("1", "gemini", "en"));
    e.store.geminiModel = "gemini-b"; assert.notEqual(original, key()); e.store.geminiModel = "gemini-a";
    e.store.channelList = [{ id: "1", aiCustomPrompt: "formal private prompt" }]; assert.notEqual(original, key()); assert.equal(key().includes("formal private prompt"), false); e.store.channelList = [];
    e.store.hideEmojis = true; assert.notEqual(original, key());

    // The actual persisted snapshot must not contain the source message in readable form.
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set(original, "translated", "gemini"); await cache.flush();
    const snapshot = JSON.stringify(stored(e));
    assert.equal(snapshot.includes("hello"), false);
    assert.equal(snapshot.includes("formal private prompt"), false);
});

test("cache clear invalidates in-flight results and rejected pending requests are cleaned", async () => {
    const e = environment(); const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const isCurrent = cache.generationGuard(); cache.clearAll(); assert.equal(isCurrent(), false); assert.equal(cache.generationGuard()(), true);
    const rejected = Promise.reject(Error("network")); cache.setPending("v5:settings:key", "source", rejected);
    await tick(); assert.equal(cache.getPending("v5:settings:key", "source"), undefined); await cache.flush();
});

const stored = e => e.dataStore.values.get("AlwaysTranslate_cache");

test("cache failed saves remain dirty and can be retried", async () => {
    const e = environment(); let calls = 0; const set = e.dataStore.set;
    e.dataStore.set = async (...args) => { if (++calls === 1) throw Error("quota"); return set(...args); };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v5:settings:key", "translation", "gemini");
    await cache.flush(); assert.equal(stored(e), undefined);
    await cache.flush(); assert.equal(calls, 2); assert.deepEqual(stored(e), { version: 6, entries: [["v5:settings:key", "translation"]] });
    await cache.flush(); assert.equal(calls, 2);
});

test("legacy caches are not reused; version 6 survives reload", async () => {
    for (const [version, key] of [[3, "v3:123:key"], [5, "v5:settings:key"], [5, "v6:settings:key"], [6, "v5:settings:key"], [6, "v6:settings:key"]]) {
        const e = environment(); e.dataStore.values.set("AlwaysTranslate_cache", { version, entries: [[key, "saved"]] });
        const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); await cache.init();
        const kept = version === 6 && key.startsWith("v6:");
        assert.equal(cache.peek(key), kept ? "saved" : undefined, `${version} ${key}`);
        // Legacy or invalid entries are replaced in storage before init() resolves, not left for a debounce.
        if (!kept) assert.deepEqual(stored(e), { version: 6, entries: [] });
        await cache.flush();
    }
});

test("concurrent initialization waits for the same cache load and keeps newer entries", async () => {
    const e = environment(); const loading = deferred(); let calls = 0;
    e.dataStore.get = () => { calls++; return loading.promise; };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const a = cache.init(), b = cache.init(); assert.equal(a, b); assert.equal(calls, 1);
    cache.set("v6:settings:key", "new", "gemini");
    loading.resolve({ version: 6, entries: [["v6:settings:key", "old"], ["v6:settings:other", "other"]] }); await Promise.all([a, b]);
    assert.equal(cache.peek("v6:settings:key"), "new"); assert.equal(cache.peek("v6:settings:other"), "other");
    await cache.flush(); assert.deepEqual(stored(e).entries, [["v6:settings:other", "other"], ["v6:settings:key", "new"]]);
});

test("cache persists once per flush and refreshes visible entries for LRU", async () => {
    const e = environment(); let writes = 0; const set = e.dataStore.set;
    e.dataStore.set = async (...args) => { writes++; return set(...args); };
    e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 2, CACHE_SAVE_DEBOUNCE: 5000 };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v3:123:a", "hello", "gemini"); cache.set("v3:123:b", "other", "gemini"); await cache.flush();
    const runner = translationHookRunner(e, { ...translationHookProps(), cacheKey: "v3:123:a", cachedTranslated: "hello" }); runner.render();
    cache.set("v3:123:c", "new", "gemini"); await cache.flush();
    assert.equal(cache.peek("v3:123:a"), "hello"); assert.equal(cache.peek("v3:123:b"), undefined);
    assert.deepEqual(stored(e).entries.map(([key]) => key).sort(), ["v3:123:a", "v3:123:c"]); runner.unmount();
    cache.set("v3:123:c", "new", "gemini"); await cache.flush(); assert.equal(writes, 2);
});

test("large caches are byte-bounded", async () => {
    const e = environment(); const policy = e.load("utils/cachePolicy.ts");
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    for (let i = 0; i < 50000; i++) cache.set("v3:123:" + JSON.stringify([i, "x".repeat(300)]), "y".repeat(300), "gemini");
    await cache.flush();
    assert.ok(cache.size < 15000); assert.ok(cache.size > 0); assert.equal(stored(e).entries.length, cache.size);
    assert.ok(stored(e).entries.reduce((sum, [key, value]) => sum + policy.cacheEntryBytes(key, value), 0) <= policy.CACHE_BYTE_BUDGET);
});

test("a failed save cannot lose a newer value queued during the write", async () => {
    const e = environment(), first = deferred(); let calls = 0; const set = e.dataStore.set;
    e.dataStore.set = async (...args) => { if (++calls === 1) { await first.promise; throw Error("failed"); } return set(...args); };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:key", "old", "gemini");
    const saving = cache.flush(); await tick(); cache.set("v3:1:key", "new", "gemini"); first.resolve(); await saving;
    await cache.flush(); assert.deepEqual(stored(e).entries, [["v3:1:key", "new"]]); assert.equal(cache.peek("v3:1:key"), "new");
});

test("clearing or evicting during a save is written by the next save", async () => {
    for (const evict of [false, true]) {
        const e = environment(), first = deferred(); let calls = 0; const set = e.dataStore.set;
        if (evict) e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 1, CACHE_SAVE_DEBOUNCE: 5000 };
        e.dataStore.set = async (...args) => { if (++calls === 1) await first.promise; return set(...args); };
        const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:old", "old", "gemini");
        const saving = cache.flush(); await tick(); if (!evict) cache.clearAll(); cache.set("v3:1:new", "new", "gemini"); first.resolve(); await saving;
        await cache.flush(); assert.deepEqual(stored(e).entries, [["v3:1:new", "new"]]); assert.equal(cache.size, 1);
    }
});

test("cache save failures retry in the background without new translations", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(); let calls = 0; const set = e.dataStore.set;
    e.dataStore.set = async (...args) => { if (++calls === 1) throw Error("failed"); return set(...args); };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:key", "saved", "gemini");
    t.mock.timers.tick(5000); await tick(); await tick(); assert.equal(calls, 1);
    t.mock.timers.tick(5000); await tick(); await tick(); assert.equal(calls, 2);
    assert.equal(cache.peek("v3:1:key"), "saved"); await cache.flush(); assert.equal(calls, 2);
});

test("displayed translations retain their original cache key across settings and remounts", async () => {
    const e = environment(); let calls = 0;
    e.mocks["api/translate.ts"] = { safeTranslate: async () => { calls++; return "new translation"; } };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const props = translationHookProps();
    cache.set(props.cacheKey, "original translation", "gemini");
    const first = translationHookRunner(e, { ...props, cachedTranslated: "original translation" }); first.render(); first.unmount();
    const displayed = cache.getDisplayed(props.channelId, props.messageId, props.content, props.resolvedTarget);
    assert.deepEqual(displayed, { cacheKey: props.cacheKey, text: "original translation" });
    const second = translationHookRunner(e, { ...props, cacheKey: displayed.cacheKey, cachedTranslated: displayed.text, currentEngine: "deepseek" });
    second.render(); await tick();
    assert.equal(second.render().translatedText, "original translation"); assert.equal(calls, 0);
    assert.equal(cache.peek("v3:123:new-engine"), undefined);
    assert.equal(cache.getDisplayed(props.channelId, props.messageId, "edited", props.resolvedTarget), undefined);
    second.unmount(); await cache.flush();
});

test("displayed references isolate languages and are removed by cache clearing and eviction", async () => {
    const e = environment(), cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const remember = (channel, target, key) => { cache.set(key, target, "gemini"); cache.rememberDisplayed(channel, "message", "hello", target, key); };
    remember("123", "ko", "v3:123:ko"); remember("123", "ja", "v3:123:ja"); remember("456", "ko", "v3:456:ko");
    assert.equal(cache.getDisplayed("123", "message", "hello", "ko").text, "ko");
    assert.equal(cache.getDisplayed("123", "message", "hello", "ja").text, "ja");
    assert.equal(cache.getDisplayed("123", "message", "hello", "en"), undefined);
    assert.ok(cache.getDisplayed("456", "message", "hello", "ko"));
    cache.remove("v3:456:ko"); assert.equal(cache.getDisplayed("456", "message", "hello", "ko"), undefined);
    remember("123", "ko", "v3:123:ko"); cache.clearAll();
    assert.equal(cache.getDisplayed("123", "message", "hello", "ko"), undefined); await cache.flush();
});

test("language changes translate anew and late results never replace the displayed language", async () => {
    const e = environment(), old = deferred(); let calls = 0;
    e.mocks["api/translate.ts"] = { safeTranslate: () => ++calls === 1 ? old.promise : Promise.resolve("Japanese") };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(), props = translationHookProps();
    const runner = translationHookRunner(e, props); runner.render();
    runner.render({ cacheKey: "v3:123:ja", resolvedTarget: "ja" }); await tick();
    old.resolve("Korean"); await tick();
    assert.equal(runner.render().translatedText, "Japanese");
    assert.equal(cache.peek(props.cacheKey), "Korean"); assert.equal(cache.peek("v3:123:ja"), "Japanese");
    assert.equal(cache.getDisplayed("123", props.messageId, "hello", "ko"), undefined);
    assert.equal(cache.getDisplayed("123", props.messageId, "hello", "ja").cacheKey, "v3:123:ja");
    runner.unmount(); await cache.flush();
});

test("accessory uses displayed cache identity after engine and model changes, but new messages use current settings", async () => {
    const e = environment({ translationEngine: "gemini", targetLang: "ko", channelList: [] }); let execution, visibility;
    e.mocks["settings.ts"].settings.use = () => e.store;
    e.mocks["settings.ts"].getChannelConfig = () => ({ allowed: true, config: null });
    e.mocks["@components/ErrorBoundary"] = { wrap: fn => fn };
    e.mocks["@webpack"] = { findCssClassesLazy: () => ({ markup: "markup" }) };
    e.mocks["react/jsx-runtime"] = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    Object.assign(e.mocks["@webpack/common"], { UserStore: { getCurrentUser: () => ({ id: "me" }) }, Parser: { parse: text => text } });
    e.mocks["index.ts"] = { pluginStarted: true };
    e.mocks["components/LoadingIndicator.ts"] = { LoadingIndicator() {} };
    e.mocks["hooks/useMessageVisibility.ts"] = { useMessageVisibility: props => { visibility = props; } };
    e.mocks["hooks/useTranslationExecution.ts"] = { useTranslationExecution: props => {
        execution = props; return { translatedText: props.cachedTranslated, isTranslating: false, error: null };
    } };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const { TranslationAccessoryContent: TranslationAccessory } = e.load("components/TranslationAccessory.tsx");
    const message = { id: "123456789012345678", channel_id: "123", content: "hello", author: { id: "other" } };
    TranslationAccessory({ message }); const originalKey = execution.cacheKey;
    cache.set(originalKey, "Korean", "gemini"); cache.rememberDisplayed("123", message.id, "hello", "ko", originalKey);
    e.store.translationEngine = "deepseek"; e.store.deepseekModel = "another-model";
    TranslationAccessory({ message }); assert.equal(execution.cacheKey, originalKey); assert.equal(execution.cachedTranslated, "Korean");
    TranslationAccessory({ message: { ...message, id: "123456789012345679" } });
    assert.notEqual(execution.cacheKey, originalKey); assert.equal(execution.cachedTranslated, undefined);
    e.store.targetLang = "ja"; TranslationAccessory({ message }); assert.notEqual(execution.cacheKey, originalKey);
    assert.equal(execution.cachedTranslated, undefined);
    e.store.translationEngine = "disable"; assert.equal(TranslationAccessory({ message }), null); assert.equal(visibility.allowed, false);
    await cache.flush();
});

test("1000 mixed cache writes, deletions and save failures converge without stale entries", async () => {
    const e = environment(); let writes = 0, recovered = false; const set = e.dataStore.set;
    e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 8, CACHE_SAVE_DEBOUNCE: 5000 };
    e.dataStore.set = async (...args) => { if (!recovered && ++writes % 4 === 0) throw Error("failed"); return set(...args); };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); let seed = 12345;
    for (let i = 0; i < 1000; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; const key = "v3:" + (seed % 5) + ":" + (seed % 17);
        if (seed % 19 === 0) cache.clearAll(); else if (seed % 7 === 0) cache.remove(key); else cache.set(key, "value " + i, "gemini");
        if (i % 3 === 0) await cache.flush();
    }
    recovered = true; await cache.flush();
    assert.deepEqual(stored(e).entries, [...cache.persistentCache.entries()]);
    assert.equal(cache.dirty, false); assert.equal(cache.saveTimeout, null);
});

test("unchanged results persist as bounded cache entries and skip requests on remount", async () => {
    const e = environment(); let calls = 0;
    e.mocks["api/batch.ts"].translateBatch = async ({ messages }) => { calls++; return messages.map(m => ({ id: m.id, text: m.text })); };
    const props = { ...translationHookProps(), messageId: "", cacheKey: "v6:settings:key" };
    const first = translationHookRunner(e, props); first.render(); await tick(); first.unmount();
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); assert.equal(cache.peek(props.cacheKey), ""); await cache.flush();
    const second = translationHookRunner(e, props); second.render(); await tick(); assert.equal(calls, 1); assert.equal(second.render().isTranslating, false); second.unmount();
    const restored = environment(); restored.dataStore.values.set("AlwaysTranslate_cache", stored(e));
    const loaded = restored.load("utils/cache.ts").TranslationCache.getInstance(); await loaded.init(); assert.equal(loaded.peek(props.cacheKey), "");
    cache.clearAll(); const third = translationHookRunner(e, props); third.render(); await tick(); assert.equal(calls, 2); third.unmount(); await cache.flush(); await loaded.flush();
});

test("byte-bounded LRU evicts least recently used entries by count and size and skips oversized ones", () => {
    const { ByteLru } = environment().load("utils/lru.ts");
    const lru = new ByteLru(3, 10, 6);
    assert.equal(lru.set("a", 1, 3), 0); lru.set("b", 2, 3); lru.set("c", 3, 3);
    lru.get("a");
    assert.equal(lru.set("d", 4, 3), 1, "a 4th entry pushes out b, the least recently used (a was just read)");
    assert.deepEqual([...lru.entries()], [["c", 3], ["a", 1], ["d", 4]]);
    assert.equal(lru.set("e", 5, 5), 2, "9 + 5 bytes is over 10: c and then a go");
    assert.deepEqual([...lru.entries()], [["d", 4], ["e", 5]]);
    assert.equal(lru.set("d", 6, 7), 1, "an oversized value is not stored, and the old one is removed");
    assert.equal(lru.has("d"), false); assert.equal(lru.peek("e"), 5);
    lru.clear(); assert.equal(lru.size, 0); lru.set("x", 1, 10); assert.equal(lru.size, 0, "budget 6 per entry");
});

test("outgoing originals are tied to one sent message, not matched by text alone", async () => {
    const e = environment(), cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const sentAt = Date.UTC(2026, 5, 1, 12, 0, 0);
    const messageId = (time, sequence = 1n) => (((BigInt(time - 1420070400000) << 22n) | sequence).toString());

    cache.setOutgoing("123", "Hello", "안녕하세요", sentAt);
    // No message identity, a much later plain "Hello", and an unrelated id cannot claim the old record.
    assert.equal(cache.getOutgoing("123", "Hello"), undefined);
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 60 * 60_000)), undefined);
    // A message created around the send time claims the original once ...
    const sentMessageId = messageId(sentAt + 400);
    assert.equal(cache.getOutgoing("123", "Hello", sentMessageId), "안녕하세요");
    // ... keeps it across remounts ...
    assert.equal(cache.getOutgoing("123", "Hello", sentMessageId), "안녕하세요");
    // ... and cannot label a second message with the same text.
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 900, 2n)), undefined);

    // A different original sent later with the same translated text gets its own identity.
    cache.setOutgoing("123", "Hello", "반갑습니다", sentAt + 10_000);
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 10_500, 3n)), "반갑습니다");
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 60 * 60_000, 4n)), undefined);

    // Two close sends with the same final text are claimed in send order, not by nearest timestamp.
    cache.setOutgoing("123", "Hello", "첫 번째", sentAt + 20_000);
    cache.setOutgoing("123", "Hello", "두 번째", sentAt + 22_000);
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 22_500, 6n)), "첫 번째");
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 23_000, 7n)), "두 번째");

    // Clearing the cache also clears outgoing originals.
    await cache.clearAll();
    assert.equal(cache.getOutgoing("123", "Hello", messageId(sentAt + 10_600, 5n)), undefined);
});

test("clearAll resolves only after storage confirms the empty cache and reports failures", async () => {
    const e = environment(), cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v6:settings:key", "translation", "gemini");
    assert.equal(await cache.flush(), true);
    const set = e.dataStore.set;
    let fail = true;
    e.dataStore.set = async (...args) => { if (fail) throw Error("quota"); return set(...args); };

    assert.equal(await cache.clearAll(), false);
    assert.equal(cache.size, 0);
    assert.equal(stored(e).entries.length, 1, "the old snapshot is still there after a failed clear");
    // Retrying is safe and only then reports success.
    fail = false;
    assert.equal(await cache.clearAll(), true);
    assert.deepEqual(stored(e), { version: 6, entries: [] });
    assert.equal(cache.dirty, false);
});

test("clearAll does not report completion while the storage write is still pending", async () => {
    const e = environment(), cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v6:settings:key", "translation", "gemini");
    await cache.flush();
    const baseSet = e.dataStore.set, gate = deferred();
    e.dataStore.set = async (...args) => { await gate.promise; return baseSet(...args); };
    let done = false;
    const clearing = cache.clearAll().then(ok => { done = true; return ok; });
    await tick();
    assert.equal(done, false); assert.equal(cache.size, 0);
    gate.resolve();
    assert.equal(await clearing, true); assert.equal(done, true);
    assert.deepEqual(stored(e).entries, []);
});
