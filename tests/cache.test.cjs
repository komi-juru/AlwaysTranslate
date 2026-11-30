/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, fs, path, test, ts, tick, deferred, environment, translationHookRunner, translationHookProps } = require("./harness.cjs");

test("cache keys use a settings fingerprint without storing prompts", async () => {
    const e = environment(); const { getCacheKey, fingerprint } = e.load("utils/hash.ts");
    const key = (channel = "1", engine = "gemini", target = "ko") => getCacheKey(channel, engine, target, "hello");
    const original = key();
    assert.equal(fingerprint("abc"), fingerprint("abc")); assert.notEqual(fingerprint("abc"), fingerprint("abd"));
    assert.match(fingerprint(""), /^[0-9a-f]{16}$/);
    assert.match(original, /^v5:[0-9a-f]{16}:hello$/); assert.equal(original, key("2"));
    assert.notEqual(original, key("1", "deepseek")); assert.notEqual(original, key("1", "gemini", "en"));
    e.store.geminiModel = "gemini-b"; assert.notEqual(original, key()); e.store.geminiModel = "gemini-a";
    e.store.channelList = [{ id: "1", aiCustomPrompt: "formal private prompt" }]; assert.notEqual(original, key()); assert.equal(key().includes("formal private prompt"), false); e.store.channelList = [];
    e.store.hideEmojis = true; assert.notEqual(original, key());
});

test("cache clear invalidates in-flight results and rejected pending requests are cleaned", async () => {
    const e = environment(); const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    const isCurrent = cache.generationGuard(); cache.clearAll(); assert.equal(isCurrent(), false); assert.equal(cache.generationGuard()(), true);
    const rejected = Promise.reject(Error("network")); cache.setPending("v5:settings:key", "source", rejected);
    await tick(); assert.equal(cache.getPending("v5:settings:key", "source"), undefined); await cache.flush();
});

test("cache failed saves remain dirty and can be retried", async () => {
    const e = environment(); let calls = 0, saved;
    e.native.batCacheSave = async value => { saved = value; return ++calls > 1; };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v5:settings:key", "translation", "gemini");
    await cache.flush(); await cache.flush(); assert.equal(calls, 2); assert.equal(saved.version, 5);
});

test("legacy caches are not reused; version 5 survives reload", async () => {
    for (const [version, key] of [[3, "v3:123:key"], [4, "v4:settings:key"], [4, "v5:settings:key"], [5, "v4:settings:key"], [5, "v5:settings:key"]]) {
        const e = environment(); e.native.batCacheLoad = async () => JSON.stringify({ version, entries: { [key]: "saved" } });
        const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); await cache.init();
        assert.equal(cache.peek(key), version === 5 && key.startsWith("v5:") ? "saved" : undefined, `${version} ${key}`);
    }
});

test("concurrent initialization waits for the same cache load", async () => {
    for (const [file, name, method] of [["utils/cache.ts", "TranslationCache", "batCacheLoad"]]) {
        const e = environment(); const loading = deferred(); let calls = 0;
        e.native[method] = () => { calls++; return loading.promise; };
        const instance = e.load(file)[name].getInstance();
        const a = instance.init(), b = instance.init(); assert.equal(a, b); assert.equal(calls, 1);
        loading.resolve(null); await Promise.all([a, b]);
    }
});

test("cache sends only changed entries, persists once per flush and refreshes visible entries for LRU", async () => {
    const e = environment(), saved = new Map(), patches = [];
    e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 2, CACHE_SAVE_DEBOUNCE: 5000 };
    e.native.batCacheSave = async patch => { patches.push(structuredClone(patch)); if (patch.clear) saved.clear(); for (const [key, value] of patch.entries) value === null ? saved.delete(key) : saved.set(key, value); return true; };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v3:123:a", "hello", "gemini"); cache.set("v3:123:b", "other", "gemini"); await cache.flush();
    const runner = translationHookRunner(e, { ...translationHookProps(), cacheKey: "v3:123:a", cachedTranslated: "hello" }); runner.render();
    cache.set("v3:123:c", "new", "gemini"); await cache.flush();
    assert.equal(cache.peek("v3:123:a"), "hello"); assert.equal(cache.peek("v3:123:b"), undefined);
    assert.deepEqual(patches[1].entries, [["v3:123:c", "new"], ["v3:123:b", null]]);
    assert.deepEqual(Array.from(saved.keys()).sort(), ["v3:123:a", "v3:123:c"]); runner.unmount();
    cache.set("v3:123:c", "new", "gemini"); await cache.flush(); assert.equal(patches.length, 2);
});

test("large caches are byte-bounded and use bounded incremental IPC patches", async t => {
    const e = environment(), patches = [];
    const policy = e.load("utils/cachePolicy.ts");
    e.native.batCacheSave = async patch => { patches.push({ count: patch.entries.length, persist: patch.persist, bytes: patch.entries.reduce((total, [key, value]) => total + policy.cacheEntryBytes(key, value ?? ""), 0) }); return true; };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    for (let i = 0; i < 50000; i++) cache.set("v3:123:" + JSON.stringify([i, "x".repeat(300)]), "y".repeat(300), "gemini");
    const start = performance.now(); await cache.flush();
    assert.ok(cache.size < 15000); assert.ok(cache.size > 0);
    assert.ok(patches.every(p => p.count <= policy.CACHE_PATCH_ENTRY_LIMIT && p.bytes <= policy.CACHE_PATCH_BYTE_LIMIT));
    assert.equal(patches.filter(p => p.persist).length, 1);
    assert.ok(patches.reduce((sum, p) => sum + p.bytes, 0) <= policy.CACHE_BYTE_BUDGET);
    t.diagnostic(JSON.stringify({ entries: cache.size, patches: patches.length, rendererPatchPreparationMs: +(performance.now() - start).toFixed(1) }));
    const before = patches.length; cache.set("v3:123:one", "one changed entry", "gemini"); await cache.flush();
    assert.ok(patches.slice(before).reduce((sum, p) => sum + p.count, 0) <= 2);
});

test("cache save failure cannot overwrite a newer value queued during the write", async () => {
    const e = environment(), first = deferred(), saved = new Map(); let calls = 0;
    e.native.batCacheSave = async patch => { if (++calls === 1) return first.promise; for (const [key, value] of patch.entries) value === null ? saved.delete(key) : saved.set(key, value); return true; };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:key", "old", "gemini");
    const saving = cache.flush(); await tick(); cache.set("v3:1:key", "new", "gemini"); first.resolve(false); await saving;
    await cache.flush(); assert.equal(saved.get("v3:1:key"), "new"); assert.equal(cache.peek("v3:1:key"), "new");
});

test("clearing cache during a save dominates the old snapshot and preserves later additions", async () => {
    const e = environment(), first = deferred(), saved = new Map(); let calls = 0;
    e.native.batCacheSave = async patch => {
        if (++calls === 1) await first.promise;
        if (patch.clear) saved.clear(); for (const [key, value] of patch.entries) value === null ? saved.delete(key) : saved.set(key, value); return true;
    };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:old", "old", "gemini");
    const saving = cache.flush(); await tick(); cache.clearAll(); cache.set("v3:1:new", "new", "gemini"); first.resolve(); await saving;
    assert.deepEqual(Array.from(saved), [["v3:1:new", "new"]]); assert.equal(cache.size, 1);
});

test("native cache patches commit atomically and a failed rename preserves the previous file", async t => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "always-translate-cache-"));
    const destination = path.join(dir, "AlwaysTranslateCache.json"), realFs = require("node:fs/promises");
    fs.writeFileSync(destination, JSON.stringify({ version: 3, entries: { "v3:1:old": "old" } }));
    const e = environment(); e.mocks.electron.app.getPath = () => dir; let fail = true;
    e.mocks["fs/promises"] = { ...realFs, rename: async (...args) => { if (fail) throw Error("rename denied"); return realFs.rename(...args); } };
    const native = e.load("native.ts");
    try {
        assert.equal(await native.batCacheSave({}, { version: 5, clear: false, entries: [["v5:settings:new", "new"]], persist: false }), true);
        assert.equal(JSON.parse(fs.readFileSync(destination, "utf8")).entries["v5:settings:new"], undefined);
        const quiet = t.mock.method(console, "error", () => {});
        assert.equal(await native.batCacheSave({}, { version: 5, clear: false, entries: [["v5:settings:old", null]], persist: true }), false);
        quiet.mock.restore(); assert.equal(JSON.parse(fs.readFileSync(destination, "utf8")).entries["v3:1:old"], "old");
        assert.equal(fs.existsSync(destination + ".tmp"), false);
        fail = false;
        assert.equal(await native.batCacheSave({}, { version: 5, clear: false, entries: [["v5:settings:old", null]], persist: true }), true);
        assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")).entries, { "v5:settings:new": "new" });
    } finally { for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file)); fs.rmdirSync(dir); }
});

test("cache save failures retry in the background without new translations", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const e = environment(); let calls = 0;
    e.native.batCacheSave = async () => ++calls > 1;
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:key", "saved", "gemini");
    t.mock.timers.tick(5000); await tick(); assert.equal(calls, 1);
    t.mock.timers.tick(5000); await tick(); assert.equal(calls, 2);
    assert.equal(cache.peek("v3:1:key"), "saved"); await cache.flush(); assert.equal(calls, 2);
});

test("eviction while an entry is in flight sends a deletion after that write completes", async () => {
    const e = environment(), first = deferred(), saved = new Map(); let calls = 0;
    e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 1, CACHE_SAVE_DEBOUNCE: 5000 };
    e.native.batCacheSave = async patch => {
        if (++calls === 1) await first.promise;
        for (const [key, value] of patch.entries) value === null ? saved.delete(key) : saved.set(key, value); return true;
    };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance(); cache.set("v3:1:old", "old", "gemini");
    const saving = cache.flush(); await tick(); cache.set("v3:1:new", "new", "gemini"); first.resolve(); await saving;
    assert.deepEqual(Array.from(saved), [["v3:1:new", "new"]]); assert.equal(cache.peek("v3:1:old"), undefined);
});

test("native cache writes serialize concurrent callers without losing either update", async () => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "always-translate-cache-"));
    const destination = path.join(dir, "AlwaysTranslateCache.json"), realFs = require("node:fs/promises"), hold = deferred(), started = deferred();
    const e = environment(); e.mocks.electron.app.getPath = () => dir; const operations = [];
    e.mocks["fs/promises"] = { ...realFs, writeFile: async (...args) => {
        operations.push("write"); if (operations.length === 1) { started.resolve(); await hold.promise; } return realFs.writeFile(...args);
    }, rename: async (...args) => { operations.push("rename"); return realFs.rename(...args); } };
    const native = e.load("native.ts");
    try {
        const first = native.batCacheSave({}, { version: 5, clear: false, entries: [["v5:settings:a", "a"]], persist: true });
        const second = native.batCacheSave({}, { version: 5, clear: false, entries: [["v5:settings:b", "b"]], persist: true });
        await started.promise; assert.deepEqual(operations, ["write"]);
        hold.resolve(); assert.deepEqual(await Promise.all([first, second]), [true, true]);
        assert.deepEqual(operations, ["write", "rename", "write", "rename"]);
        assert.deepEqual(JSON.parse(fs.readFileSync(destination, "utf8")).entries, { "v5:settings:a": "a", "v5:settings:b": "b" });
    } finally { hold.resolve(); for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file)); fs.rmdirSync(dir); }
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

test("eviction after a rejected save sends a deletion for the possibly applied entry", async () => {
    const e = environment(), saved = new Map(), patches = []; let fail = true;
    e.mocks["constants.ts"] = { CACHE_MAX_SIZE: 1000, CACHE_PERSISTENT_MAX_SIZE: 1, CACHE_SAVE_DEBOUNCE: 5000 };
    e.native.batCacheSave = async patch => {
        patches.push(patch); for (const [key, value] of patch.entries) value === null ? saved.delete(key) : saved.set(key, value);
        if (fail) { fail = false; throw Error("IPC response lost"); } return true;
    };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v3:123:old", "old", "gemini"); await cache.flush();
    cache.set("v3:123:new", "new", "gemini"); await cache.flush();
    assert.deepEqual([...saved], [["v3:123:new", "new"]]);
    assert.ok(patches[1].entries.some(([key, value]) => key === "v3:123:old" && value === null));
});

test("1000 mixed cache writes, deletions and save failures converge without stale entries", async () => {
 const e=environment(),stored=new Map();let writes=0,recovered=false;
 e.mocks['constants.ts']={CACHE_MAX_SIZE:1000,CACHE_PERSISTENT_MAX_SIZE:8,CACHE_SAVE_DEBOUNCE:5000};
 e.native.batCacheSave=async patch=>{
 if(patch.clear)stored.clear();for(const [key,value]of patch.entries)value===null?stored.delete(key):stored.set(key,value);
 return recovered||++writes%4!==0;
 };
 const cache=e.load('utils/cache.ts').TranslationCache.getInstance();let seed=12345;
 for(let i=0;i<1000;i++){
 seed=(Math.imul(seed,1664525)+1013904223)>>>0;const channel=String(seed%5),key='v3:'+channel+':'+(seed%17);
 if(seed%19===0)cache.clearAll();else if(seed%7===0)cache.remove(key);else cache.set(key,'value '+i,'gemini');
 if(i%3===0)await cache.flush();
 }
 recovered=true;await cache.flush();
 assert.deepEqual([...stored].sort(),[...cache.persistentCache].map(([key,entry])=>[key,entry.value]).sort());
 assert.equal(cache.changes.size,0);assert.equal(cache.inFlightKeys.size,0);assert.equal(cache.saveTimeout,null);
});

test("unchanged results persist as bounded cache entries and skip requests on remount", async () => {
 const e=environment();let calls=0,snapshot={version:5,entries:{}};
 e.native.batCacheSave=async patch=>{if(patch.clear)snapshot.entries={};for(const [key,value]of patch.entries)value===null?delete snapshot.entries[key]:snapshot.entries[key]=value;return true;};
 e.mocks['api/gemini.ts'].translateBatchWithGemini=async(_,messages)=>{calls++;return messages.map(m=>({id:m.id,text:m.text}));};
 const props={...translationHookProps(),messageId:'',cacheKey:'v5:settings:key'};
 const first=translationHookRunner(e,props);first.render();await tick();first.unmount();
 const cache=e.load('utils/cache.ts').TranslationCache.getInstance();assert.equal(cache.peek(props.cacheKey),'');await cache.flush();
 const second=translationHookRunner(e,props);second.render();await tick();assert.equal(calls,1);assert.equal(second.render().isTranslating,false);second.unmount();
 const restored=environment();restored.native.batCacheLoad=async()=>JSON.stringify(snapshot);
 const loaded=restored.load('utils/cache.ts').TranslationCache.getInstance();await loaded.init();assert.equal(loaded.peek(props.cacheKey),'');
 cache.clearAll();const third=translationHookRunner(e,props);third.render();await tick();assert.equal(calls,2);third.unmount();await cache.flush();await loaded.flush();
});
