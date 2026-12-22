/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, ts, tick, deferred, environment, translationHookRunner, translationHookProps } = require("./harness.cjs");

test("automatic execution skips excluded channels and disabled engines and shares pending work", async () => {
    for (const mode of ["excluded", "disabled", "pending", "translate"]) {
        const e = environment(); const effects = [], writes = [], states = [];
        let calls = 0;
        const result = deferred();
        e.mocks["@webpack/common"].useState = value => [value, next => states.push(next)];
        e.mocks["@webpack/common"].useEffect = fn => effects.push(fn);
        e.mocks["api/translate.ts"] = { safeTranslate: () => { calls++; return result.promise; } };
        e.mocks["utils/cache.ts"] = { TranslationCache: { getInstance: () => ({
            peek: () => undefined, generationGuard: () => () => true, getPending: () => mode === "pending" ? result.promise : undefined,
            setPending() {}, rememberDisplayed() {}, set: (...args) => writes.push(args)
        }) } };
        const { useTranslationExecution } = e.load("hooks/useTranslationExecution.ts");
        useTranslationExecution({ messageId: "123456789012345678", channelId: "123", content: "hello", cacheKey: "key",
            currentEngine: mode === "disabled" ? "disable" : "gemini", resolvedTarget: "ko",
            shouldTranslateContent: true, allowed: mode !== "excluded", skipMessage: false, cachedTranslated: undefined, cacheRevision: 0 });
        effects.forEach(fn => fn());
        assert.equal(calls, mode === "translate" ? 1 : 0);
        result.resolve("translated"); await tick();
        assert.equal(writes.length, ["pending", "translate"].includes(mode) ? 1 : 0);
        if (writes.length) assert.ok(states.includes("translated"));
    }
});

test("failed messages retry once per click and replace their error with a successful translation", async () => {
    const e = environment(), first = deferred(), second = deferred(), requests = [];
    e.mocks["api/translate.ts"] = { safeTranslate: (...args) => { requests.push(args); return requests.length === 1 ? first.promise : second.promise; } };
    const cache = e.load("utils/cache.ts").TranslationCache.getInstance();
    cache.set("v3:123:other", "already translated", "gemini");
    const runner = translationHookRunner(e, translationHookProps()); runner.render();
    assert.equal(runner.render().isTranslating, true);
    first.reject(Error("API rate limit exceeded")); await tick();
    const failed = runner.render(); assert.equal(failed.error, "API rate limit exceeded"); assert.equal(failed.isTranslating, false);
    failed.retry(); failed.retry(); runner.render(); assert.equal(requests.length, 2);
    const loading = runner.render(); assert.equal(loading.error, null); assert.equal(loading.isTranslating, true);
    second.resolve("안녕하세요"); await tick();
    const succeeded = runner.render(); assert.equal(succeeded.error, null); assert.equal(succeeded.translatedText, "안녕하세요");
    succeeded.retry(); runner.render(); assert.equal(requests.length, 2);
    assert.deepEqual(requests.map(args => args[1].messageId), ["123456789012345678", "123456789012345678"]);
    assert.equal(cache.peek("v3:123:other"), "already translated"); await cache.flush(); runner.unmount();
});

test("cancellation and unchanged translations show no retry error; late failures never affect a new message", async () => {
    const e = environment(), first = deferred(); let calls = 0;
    e.mocks["api/translate.ts"] = { safeTranslate: () => ++calls === 1 ? first.promise : Promise.resolve(null) };
    const runner = translationHookRunner(e, translationHookProps()); runner.render();
    runner.render({ cacheKey: "v3:123:edited", content: "edited" });
    first.reject(Error("old request failed")); await tick();
    const current = runner.render(); assert.equal(current.error, null); assert.equal(current.translatedText, null);
    runner.render({ allowed: false }); const disabled = runner.render(); disabled.retry(); runner.render(); assert.equal(calls, 2);
    runner.unmount();
});

test("channel manager groups channels in expandable sections with per-channel details", () => {
 const e=environment({channelList:[{id:'123456789012345678',lang:'ja'},{id:'223456789012345678',lang:'en'}]});
 for(const [key,name]of [['@components/Button','Button'],['@components/Paragraph','Paragraph']])e.mocks[key]={[name]:name};
 e.mocks['components/ui.ts']={cl:name=>name,Expandable:'Expandable',FieldLabel:'FieldLabel',Section:'Section'};
 e.mocks['react/jsx-runtime']={jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props}),Fragment:'Fragment'};
 e.mocks['utils/toast.ts']={toast(){}};Object.assign(e.mocks['settings.ts'],{addChannel(){},updateChannel(){},removeChannel(){}});e.mocks['settings.ts'].settings.use=()=>e.store;
 Object.assign(e.mocks['@webpack/common'],{useState:initial=>[initial,()=>{}],useEffect(){},useStateFromStores:(_,fn)=>fn(),SelectedChannelStore:{getChannelId:()=> '123456789012345678'},ChannelStore:{getChannel:id=>id.startsWith('1')?{name:'general',guild_id:'guild'}:{name:'Alice'},getSortedPrivateChannels:()=>[],getMutableGuildChannelsForGuild:()=>({})},GuildStore:{getGuild:()=>({name:'Test server'}),getGuilds:()=>({})},UserStore:{},TextInput:'TextInput',SearchableSelect:'Select'});
 const {ChannelManager}=e.load('components/ChannelManager.tsx');
 const nodes=value=>!value||typeof value!=='object'?[]:Array.isArray(value)?value.flatMap(nodes):[value,...nodes(value.props?.children)];
 const text=node=>nodes(node).flatMap(n=>[n.props?.children].flat()).filter(c=>typeof c==='string'||typeof c==='number').join('');
 const groups=nodes(ChannelManager()).filter(n=>n.type==='Expandable'&&nodes(n.props.children).some(c=>c.type==='Expandable'));
 assert.equal(groups.length,2);
 const server=groups.find(g=>text(g.props.header).includes('Test server'));
 const channels=nodes(server.props.children).filter(n=>n.type==='Expandable');
 assert.equal(channels.length,1);assert.ok(text(channels[0].props.header).includes('#general'));
 const detail=nodes(channels[0].props.children);
 assert.ok(detail.some(n=>n.type==='FieldLabel'&&n.props.children==='Translation engine'));
 assert.ok(detail.some(n=>n.type==='Button'&&n.props.children==='Remove'));
});

test("channel retry events retry failures only and ignore other channels and successful messages", async () => {
 const e=environment();let calls=0;
 e.mocks['api/translate.ts']={safeTranslate:async()=>{if(++calls===1)throw Error('failed');return 'success';}};
 const runner=translationHookRunner(e,translationHookProps());runner.render();await tick();runner.render();
 e.window.dispatchEvent(new Event('bat-retry-failed-other'));runner.render();assert.equal(calls,1);
 e.window.dispatchEvent(new Event('bat-retry-failed-123'));e.window.dispatchEvent(new Event('bat-retry-failed-123'));runner.render();await tick();
 assert.equal(runner.render().translatedText,'success');assert.equal(calls,2);
 e.window.dispatchEvent(new Event('bat-retry-failed-123'));runner.render();assert.equal(calls,2);
 runner.unmount();await e.load('utils/cache.ts').TranslationCache.getInstance().flush();
});

test("empty work never marks content as unchanged", async () => {
 const e=environment();let marks=0;e.mocks["api/batch.ts"].translateBatch=async({messages})=>messages.map(m=>({id:m.id,text:''}));
 assert.equal(await e.load('api/translate.ts').safeTranslate('hello', { targetLang: 'ko', engine: 'gemini', channelId: '123', messageId: '', outgoing: false, onUnchanged: ()=>marks++ }),null);assert.equal(marks,0);
});

function uiEnvironment() {
    const e = environment();
    e.mocks["@components/Button"] = { Button: "Button" };
    e.mocks["@components/Card"] = { Card: "Card" };
    e.mocks["@components/Heading"] = { Heading: "Heading" };
    e.mocks["@components/Paragraph"] = { Paragraph: "Paragraph" };
    e.mocks["@components/Icons"] = { DownArrow: "DownArrow", RightArrow: "RightArrow" };
    e.mocks["@utils/css"] = { classNameFactory: prefix => name => prefix + name };
    e.mocks["react/jsx-runtime"] = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: "Fragment" };
    Object.assign(e.mocks["@webpack/common"], { Clickable: "Clickable", TextInput: "TextInput" });
    return e;
}

function uiRunner(e, exportName, initialProps) {
    const slots = []; let cursor = 0, effects = [], props = initialProps, result;
    Object.assign(e.mocks["@webpack/common"], {
        useState: initial => {
            const i = cursor++;
            if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
            return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
        },
        useRef: initial => { const i = cursor++; return slots[i] ??= { current: initial }; },
        useEffect: (effect, deps) => {
            const i = cursor++;
            const previous = slots[i];
            if (!previous || deps.some((value, index) => value !== previous.deps[index])) effects.push(() => {
                previous?.cleanup?.(); slots[i] = { deps, cleanup: effect() };
            });
        }
    });
    const Component = e.load("components/ui.tsx")[exportName];
    return {
        render: (updates = {}) => {
            props = { ...props, ...updates }; cursor = 0; effects = [];
            result = Component(props); effects.forEach(effect => effect()); return result;
        },
        unmount: () => slots.forEach(slot => slot?.cleanup?.())
    };
}

const uiNodes = value => !value || typeof value !== "object" ? [] : Array.isArray(value) ? value.flatMap(uiNodes) : [value, ...uiNodes(value.props?.children)];
const uiText = node => uiNodes(node).flatMap(n => [n.props?.children].flat()).filter(c => typeof c === "string" || typeof c === "number").join("");

test("API key testing ignores stale results and does not allow whitespace-only tests", async () => {
    const e = uiEnvironment();
    let whitespaceTests = 0;
    const whitespace = uiRunner(e, "ApiKeyField", { value: "   ", onChange() { }, onTest: async () => { whitespaceTests++; } });
    const whitespaceTree = whitespace.render();
    const whitespaceButton = uiNodes(whitespaceTree).find(n => n.type === "Button" && uiText(n) === "Test");
    assert.equal(whitespaceButton.props.disabled, true);
    whitespace.unmount();
    assert.equal(whitespaceTests, 0);

    const first = deferred(), second = deferred();
    let calls = 0;
    const runner = uiRunner(e, "ApiKeyField", {
        value: "key-one", onChange() { }, onTest: () => { calls++; return calls === 1 ? first.promise : second.promise; }
    });
    const testButton = () => {
        const button = uiNodes(runner.render()).find(n => n.type === "Button" && ["Test", "Testing...", "Valid", "Failed"].includes(uiText(n)));
        assert.ok(button, "the Test button is present"); return button;
    };
    runner.render(); testButton().props.onClick();
    assert.ok(uiText(runner.render()).includes("Testing..."));
    // Editing the key starts a new test; the slower old response must not overwrite the new one.
    runner.render({ value: "key-two" }); testButton().props.onClick();
    second.resolve("OK"); await tick();
    const current = runner.render();
    assert.ok(uiText(current).includes("Valid"));
    first.reject(Error("old key failed")); await tick();
    const afterOld = runner.render();
    assert.ok(uiText(afterOld).includes("Valid")); assert.equal(uiText(afterOld).includes("Failed"), false);
    assert.equal(calls, 2);
    runner.unmount();
});

test("an expandable exposes its controlled region and hides collapsed content", () => {
    const e = uiEnvironment();
    const runner = uiRunner(e, "Expandable", { header: "Details", children: "Body" });
    const closed = runner.render();
    const closedHeader = uiNodes(closed).find(n => n.type === "Clickable");
    const closedRegion = uiNodes(closed).find(n => n.props?.id === closedHeader.props["aria-controls"]);
    assert.ok(closedHeader.props["aria-controls"]); assert.equal(closedHeader.props["aria-expanded"], false);
    assert.ok(closedRegion); assert.equal(closedRegion.props.hidden, true); assert.equal(uiText(closedRegion), "Body");
    closedHeader.props.onClick(); const open = runner.render();
    const openHeader = uiNodes(open).find(n => n.type === "Clickable");
    assert.equal(openHeader.props["aria-expanded"], true);
    assert.equal(uiNodes(open).find(n => n.props?.id === openHeader.props["aria-controls"]).props.hidden, false);
    runner.unmount();
});

test("message visibility restores the exact node it hid, even after React detached it", () => {
    const e = environment(), node = { style: { display: "flex" } }, cleanups = [];
    e.elements.set("message-content-1", node);
    Object.assign(e.mocks["@webpack/common"], { useEffect: effect => { const cleanup = effect(); if (typeof cleanup === "function") cleanups.push(cleanup); } });
    const { useMessageVisibility } = e.load("hooks/useMessageVisibility.ts");
    useMessageVisibility({ messageId: "1", allowed: true, hideOriginal: true, isTranslating: false, translatedText: "번역" });
    assert.equal(node.style.display, "none");
    e.elements.delete("message-content-1"); // React detached it before the passive cleanup ran
    cleanups.pop()();
    assert.equal(node.style.display, "flex", "the previous inline value is restored on the captured node");
});

test("message visibility moves to a replacement node on refresh and restores only its own changes", () => {
    const e = environment(), first = { style: { display: "" } }, second = { style: { display: "block" } };
    e.elements.set("message-content-1", first);
    let cleanup;
    Object.assign(e.mocks["@webpack/common"], { useEffect: effect => { cleanup = effect(); } });
    const { useMessageVisibility, MESSAGE_VISIBILITY_REFRESH_EVENT } = e.load("hooks/useMessageVisibility.ts");
    useMessageVisibility({ messageId: "1", allowed: true, hideOriginal: true, isTranslating: false, translatedText: "번역" });
    assert.equal(first.style.display, "none");
    e.elements.set("message-content-1", second);
    e.window.dispatchEvent(new Event(MESSAGE_VISIBILITY_REFRESH_EVENT));
    assert.equal(first.style.display, "", "the detached old node is restored instead of leaked");
    assert.equal(second.style.display, "none");
    cleanup();
    assert.equal(second.style.display, "block", "the replacement's original inline display is preserved");
});
