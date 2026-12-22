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

const PLAIN_MENTION_PATTERN = /(?<![\p{L}\p{N}_.@])@[\p{L}\p{N}_]+(?:[.-][\p{L}\p{N}_]+)*/gu;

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

/** A script a translation into this language could plausibly already be written in. */
const LANGUAGE_SCRIPTS: Record<string, RegExp> = {
    ar: /\p{Script=Arabic}/u,
    bg: /\p{Script=Cyrillic}/u,
    "zh-CN": /\p{Script=Han}/u,
    "zh-TW": /\p{Script=Han}/u,
    cs: /\p{Script=Latin}/u,
    da: /\p{Script=Latin}/u,
    nl: /\p{Script=Latin}/u,
    en: /\p{Script=Latin}/u,
    fi: /\p{Script=Latin}/u,
    fr: /\p{Script=Latin}/u,
    de: /\p{Script=Latin}/u,
    el: /\p{Script=Greek}/u,
    hu: /\p{Script=Latin}/u,
    id: /\p{Script=Latin}/u,
    it: /\p{Script=Latin}/u,
    ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
    ko: /\p{Script=Hangul}/u,
    lt: /\p{Script=Latin}/u,
    no: /\p{Script=Latin}/u,
    pl: /\p{Script=Latin}/u,
    pt: /\p{Script=Latin}/u,
    ro: /\p{Script=Latin}/u,
    ru: /\p{Script=Cyrillic}/u,
    es: /\p{Script=Latin}/u,
    sv: /\p{Script=Latin}/u,
    tr: /\p{Script=Latin}/u,
    uk: /\p{Script=Cyrillic}/u
};

/** Languages written in Latin script: a script check cannot tell them apart from the source text. */
const LATIN_SCRIPT_TARGETS = new Set(["cs", "da", "nl", "en", "fi", "fr", "de", "hu", "id", "it", "lt", "no", "pl", "pt", "ro", "es", "sv", "tr"]);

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

/**
 * Whether an API response that leaves the text unchanged can plausibly be a real translation.
 * Latin-script targets (English, Spanish, French, ...) cannot be told apart from their source by script, so
 * an unchanged echo is never accepted for them. Targets with a distinctive script require that script to
 * dominate: a stray "API" does not make "API 사용법" English, and "안녕" does not make a mostly-English
 * message Korean.
 */
export function mayAlreadyBeInLanguage(text: string, target: string): boolean {
    if (LATIN_SCRIPT_TARGETS.has(target) || !LANGUAGE_SCRIPTS[target]) return false;
    if (NATIVE_SCRIPTS[target]) return isAlreadyInLanguage(text, target);
    const letters = Array.from(proseOf(text).matchAll(/\p{L}/gu), match => match[0]);
    if (!letters.length) return false;
    const script = LANGUAGE_SCRIPTS[target];
    let native = 0;
    for (const letter of letters) {
        if (script.test(letter)) native++;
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
