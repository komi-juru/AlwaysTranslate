/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { Message } from "@vencord/discord-types";
import { findCssClassesLazy } from "@webpack";
import { Parser, UserStore } from "@webpack/common";

import { providerOf } from "../api/providers";
import { useMessageVisibility } from "../hooks/useMessageVisibility";
import { useTranslationExecution } from "../hooks/useTranslationExecution";
import { pluginStarted } from "../index";
import { effectiveEngine, getChannelConfig, providerTarget, settings } from "../settings";
import { TranslationCache } from "../utils/cache";
import { extractTranslatableText } from "../utils/extract";
import { getCacheKey } from "../utils/hash";
import { CUSTOM_EMOJI, resolveReadingLanguage, shouldTranslate, UNICODE_EMOJI, URL } from "../utils/message";
import { LoadingIndicator } from "./LoadingIndicator";

const CodeContainerClasses = findCssClassesLazy("markup");

export const TranslationAccessory = ErrorBoundary.wrap(function TranslationAccessory({ message }: { message: Message }) {
    // Keep this check outside the hook-using component so hooks always run in the same order.
    return pluginStarted ? <TranslationAccessoryContent message={message} /> : null;
}, { noop: true });

export function TranslationAccessoryContent({ message }: { message: Message }) {
    const {
        hideOriginal,
        showSeparator,
        translationColor,
        targetLang = "auto",
        skipOwnMessages,
        hideEmojis,
        _cacheVersion
    } = settings.use([
        "hideOriginal",
        "showSeparator",
        "translationColor",
        "translationEngine",
        "translationTone",
        "glossary",
        "useContext",
        "targetLang",
        "geminiApiKey",
        "deepseekApiKey",
        "openaiApiKey",
        "skipOwnMessages",
        "channelList",
        "translationMode",
        "hideEmojis",
        "geminiModel",
        "deepseekModel",
        "deepseekBaseUrl",
        "openaiModel",
        "openaiBaseUrl",
        "hideMentions",
        "_cacheVersion"
    ]);

    const { allowed, config } = getChannelConfig(message.channel_id);

    const resolvedTarget = resolveReadingLanguage(targetLang);
    const { text: sourceText, isSecondary } = extractTranslatableText(message);

    // Quick skip checks for own messages and optimistic messages
    const isOwnMessage = skipOwnMessages && message.author?.id === UserStore.getCurrentUser()?.id;
    const isOptimistic = !/^\d{17,20}$/.test(message.id) || message.state === "SENDING";
    const skipMessage = isOwnMessage || isOptimistic || !sourceText;
    const shouldTranslateContent = !skipMessage && shouldTranslate(sourceText, resolvedTarget);

    const activeEngine = effectiveEngine(config);
    const provider = providerOf(activeEngine);

    const cache = TranslationCache.getInstance();
    const displayed = cache.getDisplayed(message.channel_id, message.id, sourceText, resolvedTarget);
    const cacheKey = displayed?.cacheKey ?? getCacheKey(message.channel_id, activeEngine, resolvedTarget, sourceText);
    let cachedTranslated = displayed?.text ?? cache.peek(cacheKey);

    // Outgoing cache fast-path: instantly display own sent translations
    if (!isSecondary && !cachedTranslated && message.author?.id === UserStore.getCurrentUser()?.id) {
        const outgoingHit = TranslationCache.getInstance().getOutgoing(message.channel_id, sourceText, message.id);
        if (outgoingHit) {
            cachedTranslated = outgoingHit;
        }
    }

    // Execution Hook
    const { translatedText, isTranslating, error, retry } = useTranslationExecution({
        messageId: message.id,
        channelId: message.channel_id,
        content: sourceText,
        cacheKey,
        currentEngine: activeEngine,
        resolvedTarget,
        shouldTranslateContent,
        allowed,
        skipMessage,
        apiKey: provider ? providerTarget(provider).apiKey : "",
        cachedTranslated,
        cacheRevision: _cacheVersion
    });

    const effectiveHideOriginal = !isSecondary && hideOriginal;

    // Visibility Hook (DOM side-effects)
    useMessageVisibility({
        messageId: message.id,
        allowed: allowed && activeEngine !== "disable",
        hideOriginal: effectiveHideOriginal,
        isTranslating,
        translatedText
    });

    // If channel is disabled or no translation yet, render nothing
    if (activeEngine === "disable") return null;
    if (!allowed) return null;
    if (error && !isTranslating) {
        return (
            <button className="bat-translation-retry" type="button" title={error}
                aria-label={`Retry all failed translations in this channel. Error: ${error}`} onClick={retry}>
                Translation failed <span aria-hidden="true">↻</span>
            </button>
        );
    }
    if (!translatedText && !isTranslating) return null;

    const customColor = translationColor || "#9aff99";
    const displayColor = effectiveHideOriginal ? undefined : customColor;
    const topMargin = effectiveHideOriginal ? 0 : 4;

    const containerClasses = `bat-translation ${effectiveHideOriginal ? CodeContainerClasses.markup : ""}`.trim();

    if (isTranslating && !translatedText) {
        return (
            <LoadingIndicator
                displayColor={customColor}
                topMargin={topMargin}
                showSeparator={!effectiveHideOriginal && showSeparator}
            />
        );
    }

    let displayText = translatedText || "";

    if (!effectiveHideOriginal) {
        if (hideEmojis) {
            displayText = displayText.replace(CUSTOM_EMOJI, "").replace(UNICODE_EMOJI, "");
        }
        // The original message above already shows links; repeating them adds noise.
        displayText = displayText.replace(URL, "");
    }

    return (
        <div className={containerClasses} style={{ color: displayColor, marginTop: topMargin }}>
            {(!effectiveHideOriginal && showSeparator) && <div className="bat-separator" />}
            {Parser.parse(displayText, true, {
                channelId: message.channel_id,
                messageId: message.id,
                authorId: message.author?.id,
                allowGameMentions: true
            })}
        </div>
    );
}
