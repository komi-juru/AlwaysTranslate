/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PROVIDER_INFO, PROVIDERS } from "./api/providers";

export const CACHE_MAX_SIZE = 1000;
export const CACHE_PERSISTENT_MAX_SIZE = 50000;
export const CACHE_SAVE_DEBOUNCE = 5000; // ms
/** Most messages in one translation request. */
export const MAX_BATCH_MESSAGES = 1000;
export const MAX_TRANSLATION_CHARS = 6000;
export const GEMINI_TEMPERATURE = 0.3;
export const BATCH_DEBOUNCE_MS = 200; // ms – messages arriving within this window share one request

export const LANGUAGES = [
    { label: "Auto Detect", value: "auto" },
    { label: "Arabic", value: "ar" },
    { label: "Bulgarian", value: "bg" },
    { label: "Chinese (Simplified)", value: "zh-CN" },
    { label: "Chinese (Traditional, Taiwan)", value: "zh-TW" },
    { label: "Czech", value: "cs" },
    { label: "Danish", value: "da" },
    { label: "Dutch", value: "nl" },
    { label: "English", value: "en" },
    { label: "Finnish", value: "fi" },
    { label: "French", value: "fr" },
    { label: "German", value: "de" },
    { label: "Greek", value: "el" },
    { label: "Hungarian", value: "hu" },
    { label: "Indonesian", value: "id" },
    { label: "Italian", value: "it" },
    { label: "Japanese", value: "ja" },
    { label: "Korean", value: "ko" },
    { label: "Lithuanian", value: "lt" },
    { label: "Norwegian", value: "no" },
    { label: "Polish", value: "pl" },
    { label: "Portuguese", value: "pt" },
    { label: "Romanian", value: "ro" },
    { label: "Russian", value: "ru" },
    { label: "Spanish", value: "es" },
    { label: "Swedish", value: "sv" },
    { label: "Turkish", value: "tr" },
    { label: "Ukrainian", value: "uk" },
] as const;

export const GLOBAL_ENGINE_OPTIONS = [
    { label: "Disable", value: "disable" },
    ...PROVIDERS.map(provider => ({ label: PROVIDER_INFO[provider].name, value: provider as string }))
];

export const CHANNEL_ENGINE_OPTIONS = [
    { label: "Disable", value: "disable" },
    { label: "Default", value: "default" },
    ...GLOBAL_ENGINE_OPTIONS.filter(o => o.value !== "disable")
];

export const TONE_PRESETS = [
    { label: "Match original (default)", value: "natural" },
    { label: "Casual / friendly", value: "casual" },
    { label: "Polite / formal", value: "polite" },
    { label: "Literal / faithful", value: "literal" },
] as const;

export type TranslationTone = typeof TONE_PRESETS[number]["value"];
