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
 e.mocks['utils/toast.ts']={showTranslationToast(){}};Object.assign(e.mocks['settings.ts'],{addChannel(){},updateChannel(){},removeChannel(){}});e.mocks['settings.ts'].settings.use=()=>e.store;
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
