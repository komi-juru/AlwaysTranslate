/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

"use strict";

const { assert, test, ts, environment } = require("./harness.cjs");

test("translation ignores legacy glossary settings and preserves tokens and custom prompts", async () => {
    const e = environment({ customDictionary: { hello: "replacement" }, dictionaryCaseSensitive: false });
    const received = [];
    e.mocks["api/batch.ts"].translateBatch = async ({ messages, customPrompt }) => {
        received.push({ text: messages[0].text, prompt: customPrompt });
        return messages.map(m => ({ id: m.id, text: "translated:" + m.text }));
    };
    const { safeTranslate } = e.load("api/translate.ts");
    const text = "hello <@123> https://example.test \u0060code\u0060";
    for (const engine of ["gemini", "deepseek"]) {
        assert.equal(await safeTranslate(text, { targetLang: "ko", engine: engine, channelId: "123", messageId: "", customPrompt: "keep tone" }), "translated:" + text);
    }
    assert.deepEqual(received, [
        { text: "hello [token0] [token1] [token2]", prompt: "keep tone" },
        { text: "hello [token0] [token1] [token2]", prompt: "keep tone" }
    ]);
});

test("removed engine settings become Off while channel preferences and AI engines are preserved", () => {
    const e = environment({ translationEngine: "removed-engine", channelList: [
        { id: "1", engine: "removed-engine", lang: "ja", outgoingCustomPrompt: "casual" },
        { id: "2", engine: "gemini" }, { id: "3", engine: "deepseek" }, { id: "4", engine: "default" }
    ] });
    delete e.mocks["settings.ts"];
    e.mocks["@api/Settings"] = { definePluginSettings: def => ({ def, store: e.store }) };
    e.mocks["@utils/types"] = { OptionType: {} };
    const { normalizeTranslationEngines } = e.load("settings.ts"); normalizeTranslationEngines();
    assert.equal(e.store.translationEngine, "disable");
    assert.deepEqual(e.store.channelList[0], { id: "1", engine: "disable", lang: "ja", outgoingCustomPrompt: "casual" });
    assert.deepEqual(e.store.channelList.slice(1).map(c => c.engine), ["gemini", "deepseek", "default"]);
    e.store.translationEngine = "deepseek"; normalizeTranslationEngines(); assert.equal(e.store.translationEngine, "deepseek");
});

test("text splitting preserves paragraph and sentence separators, Unicode and protected tokens", () => {
    const { splitTranslationText } = environment().load("utils/batching.ts");
    const paragraph = "a".repeat(3000) + "\n\n" + "b".repeat(3500);
    const sentence = "a".repeat(3500) + ". " + "b".repeat(3500);
    const cases = [paragraph, sentence, "a".repeat(5999) + "😀" + "b".repeat(1000),
        "a".repeat(5997) + "[token0]" + "b".repeat(1000), "x".repeat(13000), " ".repeat(8000) + "text", "short"];
    for (const text of cases) {
        const pieces = splitTranslationText(text);
        assert.equal(pieces.map(p => p.text + p.separator).join(""), text);
        assert.ok(pieces.every(p => p.text.length <= 6000));
        assert.ok(pieces.every(p => !/[\uD800-\uDBFF]$/.test(p.text) && !/^[\uDC00-\uDFFF]/.test(p.text)));
    }
    assert.equal(splitTranslationText(paragraph)[0].separator, "\n\n");
    assert.equal(splitTranslationText(sentence)[0].text, "a".repeat(3500) + ".");
    assert.equal(splitTranslationText(cases[3])[1].text.startsWith("[token0]"), true);
});

test("language filtering admits supported scripts and ambiguous Latin text", () => {
 const {shouldTranslate}=environment().load("utils/message.ts");
 for(const [text,target] of [["مرحبا بك","ko"],["Καλημέρα","ko"],["Bonjour tout le monde","en"],["hello 안녕","ko"],["你好","ja"]]) assert.equal(shouldTranslate(text,target),true);
 for(const text of ["12345","https://example.test","😀"]) assert.equal(shouldTranslate(text,"ko"),false);
 assert.equal(shouldTranslate("안녕하세요","ko"),false);
});

test("literal placeholders survive token restoration without becoming links", async () => {
 for(const engine of ["gemini","deepseek"]){
 const e=environment(),{safeTranslate}=e.load("api/translate.ts");
 const source="Keep [token0] and [token1] and [ TOKEN2 ] with https://example.test";
 assert.equal(await safeTranslate(source, { targetLang: "ko", engine: engine, channelId: "123", messageId: "" }),"translated:"+source);
 }
});

test("appearance filters preserve code contents while removing outside mentions and emojis", async () => {
 const e=environment({hideEmojis:true,hideMentions:true});
 const source='Read '+String.fromCharCode(96)+'😀 <@123>'+String.fromCharCode(96)+' <@456> 😀';
 const result=await e.load("api/translate.ts").safeTranslate(source, { targetLang: "ko", engine: "gemini", channelId: "123", messageId: "" });
 assert.ok(result.includes(String.fromCharCode(96)+'😀 <@123>'+String.fromCharCode(96))); assert.equal(result.includes('<@456>'),false);
});

test("damaged protected tokens reject translations instead of silently losing or duplicating links", async () => {
 for(const response of ['translated','translated [token0] [token0]','translated [token9]']){
 const e=environment(); e.mocks["api/batch.ts"].translateBatch=async({messages})=>messages.map(m=>({id:m.id,text:response}));
 await assert.rejects(e.load('api/translate.ts').safeTranslate('Visit https://example.test', { targetLang: 'ko', engine: 'gemini', channelId: '123', messageId: '' }),/protected content/);
 }
});

test("quoted handles skip translation without skipping actual quoted prose", async () => {
 const e=environment(),{shouldTranslate}=e.load('utils/message.ts');let requests=0;
 e.mocks["api/batch.ts"].translateBatch=async({messages})=>{requests++;return messages.map(m=>({id:m.id,text:'translated'}));};
 const {safeTranslate}=e.load('api/translate.ts');
 for(const text of ['"@game"','  "@game"  ','“@game”','‘@game’',String.fromCharCode(39)+'@game'+String.fromCharCode(39)]){
 assert.equal(shouldTranslate(text,'ko'),false);assert.equal(await safeTranslate(text, { targetLang: 'ko', engine: 'gemini', channelId: '123', messageId: '' }),null);
 }
 assert.equal(requests,0);
 for(const text of ['"hello"','"@game" hello','hello "@game"','"@game hello"'])assert.equal(shouldTranslate(text,'ko'),true);
});

test("plain handles are skipped alone and preserved inside translated sentences", async () => {
 const e=environment(),{shouldTranslate}=e.load('utils/message.ts');
 for(const text of ['@game','"@game"','@game @friend','@게임','(@game)!'])assert.equal(shouldTranslate(text,'ko'),false);
 const result=await e.load('api/translate.ts').safeTranslate('hello @game and @friend', { targetLang: 'ko', engine: 'gemini', channelId: '123', messageId: '' });
 assert.equal(result,'translated:hello @game and @friend');
 assert.equal(shouldTranslate('hello @game','ko'),true);
});

test("game mentions retain raw identity for Discord native rendering", async () => {
 const e=environment(),{safeTranslate}=e.load('api/translate.ts');
 const source='<@$425438403819995145> hello';
 assert.equal(await safeTranslate(source, { targetLang: 'ko', engine: 'gemini', channelId: '123', messageId: '' }),'translated:'+source);
 assert.equal(e.load('utils/message.ts').shouldTranslate('"<@$425438403819995145>"','ko'),false);
 await e.load('utils/cache.ts').TranslationCache.getInstance().flush();
});
