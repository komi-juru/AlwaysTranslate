/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect, useRef, useState } from "@webpack/common";

import { safeTranslate } from "../api/translate";
import { TranslationCache } from "../utils/cache";
import { Logger } from "../utils/logger";

interface UseTranslationExecutionProps {
    messageId: string;
    channelId: string;
    content: string;
    cacheKey: string;
    currentEngine: string;
    resolvedTarget: string;
    shouldTranslateContent: boolean;
    allowed: boolean;
    skipMessage: boolean;
    /** The active provider's API key; a new key retries messages that failed. */
    apiKey?: string;
    cachedTranslated: string | undefined;
    /** Bumped when the cache is cleared, so messages translate again. */
    cacheRevision: number;
}

/** Failed messages listen on this event; the retry button of any of them retries all of them in the channel. */
const retryEvent = (channelId: string) => "bat-retry-failed-" + channelId;

/**
 * Translates one message: uses the cache when it can, shares in-flight requests for the same text,
 * stores results, and exposes a retry for failures.
 */
export function useTranslationExecution({
    messageId,
    channelId,
    content,
    cacheKey,
    currentEngine,
    resolvedTarget,
    shouldTranslateContent,
    allowed,
    skipMessage,
    apiKey,
    cachedTranslated,
    cacheRevision
}: UseTranslationExecutionProps) {
    const [translatedText, setTranslatedText] = useState<string | null>(cachedTranslated ?? null);
    const [isTranslating, setIsTranslating] = useState(false);
    const [failure, setFailure] = useState<{ key: string; message: string; } | null>(null);
    const [retryVersion, setRetryVersion] = useState(0);
    const inFlight = useRef(false);

    /** Identifies this message's request; a failure only belongs to the request that produced it. */
    const requestKey = cacheKey + ":" + messageId;
    const eligible = allowed && !skipMessage && shouldTranslateContent && currentEngine !== "disable";

    // A cached translation (possibly from another message with the same text) shows right away.
    useEffect(() => {
        if (cachedTranslated && allowed && currentEngine !== "disable") {
            const cache = TranslationCache.getInstance();
            if (cache.get(cacheKey) === cachedTranslated) cache.rememberDisplayed(channelId, messageId, content, resolvedTarget, cacheKey);
        }
        if (cachedTranslated && translatedText !== cachedTranslated) {
            setTranslatedText(cachedTranslated);
            setIsTranslating(false);
            setFailure(null);
        }
    }, [cachedTranslated, cacheKey, allowed, currentEngine, channelId, messageId, content, resolvedTarget]);

    // Otherwise, request a translation.
    useEffect(() => {
        setFailure(null);
        inFlight.current = false;
        if (cachedTranslated) return;

        const cache = TranslationCache.getInstance();
        // "" in the cache means the model returned this text unchanged: nothing to show, nothing to request.
        if (cache.peek(cacheKey) === "") {
            cache.get(cacheKey);
            setIsTranslating(false);
            setTranslatedText(null);
            return;
        }
        if (!content || !eligible) {
            setIsTranslating(false);
            setTranslatedText(null);
            return;
        }

        let cancelled = false;
        void (async () => {
            setTranslatedText(null);
            inFlight.current = true;

            const isCurrent = cache.generationGuard();
            let promise = cache.getPending(cacheKey, content);
            if (!promise) {
                promise = safeTranslate(content, {
                    targetLang: resolvedTarget, engine: currentEngine, channelId, messageId,
                    onUnchanged: () => { if (isCurrent()) cache.set(cacheKey, "", currentEngine); }
                });
                cache.setPending(cacheKey, content, promise);
            }

            setIsTranslating(true);
            try {
                const result = await promise;
                if (!isCurrent()) return;
                if (result) cache.set(cacheKey, result, currentEngine);
                if (cancelled) return;
                if (result) cache.rememberDisplayed(channelId, messageId, content, resolvedTarget, cacheKey);
                setTranslatedText(result);
            } catch (e) {
                Logger.warn("Translate", "Translation request failed", e);
                if (!cancelled && isCurrent()) setFailure({ key: requestKey, message: e instanceof Error ? e.message : "Translation failed" });
            } finally {
                if (!cancelled) {
                    inFlight.current = false;
                    setIsTranslating(false);
                }
            }
        })();

        return () => {
            cancelled = true;
            inFlight.current = false;
        };
    }, [cacheKey, requestKey, retryVersion, cacheRevision, content, eligible, resolvedTarget, currentEngine, apiKey, cachedTranslated, channelId, messageId]);

    const failed = !translatedText && failure?.key === requestKey;

    // While failed, retry whenever any failed message in the channel asks to.
    useEffect(() => {
        if (!failed) return;
        const retryFailed = () => {
            if (inFlight.current || !eligible) return;
            inFlight.current = true;
            setFailure(null);
            setRetryVersion(version => version + 1);
        };
        const event = retryEvent(channelId);
        window.addEventListener(event, retryFailed);
        return () => window.removeEventListener(event, retryFailed);
    }, [failed, channelId, eligible]);

    return {
        translatedText,
        isTranslating,
        error: failed ? failure!.message : null,
        retry: () => {
            if (inFlight.current || !failed || !eligible) return;
            window.dispatchEvent(new Event(retryEvent(channelId)));
        }
    };
}
