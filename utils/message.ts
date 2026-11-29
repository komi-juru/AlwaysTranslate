/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { settings } from "../settings";

/**
 * Text helpers shared by incoming translation, outgoing translation and language detection,
 * so every path agrees on what counts as protected content and as "already in the target language".
 */

export const PLAIN_MENTION_PATTERN = /(?<![\p{L}\p{N}_.@])@[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;

/** Discord markup (mentions, channels, custom emojis, timestamps), URLs and code. */
const MARKUP_URL_CODE = /<[^>]+>|https?:\/\/[^\s]+|```[\s\S]*?```|`[^`]+`/;

/** Everything the model must return untouched; earlier alternatives win, so placeholders and code stay whole. */
export const PROTECTED_CONTENT = new RegExp(/\[\s*token\d+\s*\]|/.source + MARKUP_URL_CODE.source + "|" + PLAIN_MENTION_PATTERN.source, "gimu");

export const CUSTOM_EMOJI = /<a?:\w+:\d+>/g;
export const UNICODE_EMOJI = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu;
export const URL = /https?:\/\/[^\s>]+/g;
/** Whole-token checks (not global, so safe to use with .test). */
export const IS_USER_MENTION = /^<@[!&]?\d+>$/;
export const IS_CUSTOM_EMOJI = /^<a?:\w+:\d+>$/;

/** The natural-language part of a message: markup, URLs, code, handles and emojis removed. */
export function proseOf(text: string): string {
    return text
        .replace(new RegExp(MARKUP_URL_CODE.source, "g"), " ")
        .replace(PLAIN_MENTION_PATTERN, " ")
        .replace(UNICODE_EMOJI, " ")
        .replace(/[ \t]+/g, " ")
        .trim();
}

const NATIVE_SCRIPTS: Record<string, { native: RegExp; extra?: RegExp }> = {
    ko: { native: /\p{Script=Hangul}/u },
    ja: { native: /[\p{Script=Hiragana}\p{Script=Katakana}]/u, extra: /\p{Script=Han}/u },
    ar: { native: /\p{Script=Arabic}/u },
    el: { native: /\p{Script=Greek}/u }
};

/**
 * Whether text is clearly written in the target language already. Latin words (names, brands, abbreviations)
 * may appear alongside the native script, as long as at least a third of the letters are native.
 * Languages without a distinctive script are never assumed, except that the sender's own ASCII-only text
 * can be taken as English (`asciiIsEnglish`); received ASCII text could be any Latin-script language.
 */
export function isAlreadyInLanguage(text: string, target: string, asciiIsEnglish = false): boolean {
    const letters = Array.from(proseOf(text).matchAll(/\p{L}/gu), match => match[0]);
    if (!letters.length) return false;
    if (target === "en") return asciiIsEnglish && letters.every(letter => /[a-z]/i.test(letter));
    const script = NATIVE_SCRIPTS[target];
    if (!script || !letters.some(letter => script.native.test(letter))) return false;
    let native = 0;
    for (const letter of letters) {
        if (script.native.test(letter) || script.extra?.test(letter)) native++;
        else if (!/[a-z]/i.test(letter)) return false;
    }
    return native * 3 >= letters.length;
}

/** Resolves the "auto" reading language to Discord's UI language. */
export function resolveReadingLanguage(target: string): string {
    return target === "auto" ? document.documentElement.lang.split("-")[0] || "en" : target;
}

export function shouldTranslate(content: string, targetLang: string): boolean {
    const text = content.trim();
    if (!text) return false;

    const { ignorePrefix } = settings.store;
    if (ignorePrefix && text.startsWith(ignorePrefix)) return false;

    if (!/\p{L}/u.test(proseOf(text))) return false;
    return !isAlreadyInLanguage(text, resolveReadingLanguage(targetLang));
}
