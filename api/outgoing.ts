/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { MessageObject } from "@api/MessageEvents";
import { ComponentDispatch, DraftStore, DraftType, ReactDOM, SelectedChannelStore } from "@webpack/common";

import { type ChannelConfig, effectiveEngine, getChannelConfig, providerTarget, settings } from "../settings";
import { TranslationCache } from "../utils/cache";
import { Logger } from "../utils/logger";
import { isAlreadyInLanguage, mayAlreadyBeInLanguage, shouldTranslate } from "../utils/message";
import { toast } from "../utils/toast";
import { recordRequestFailure, requestScope } from "./backoff";
import { clearDetectedLanguages, detectOutgoingLanguage } from "./detectLanguage";
import { isErrorReported, TIMEOUT_MESSAGE, TRANSLATION_TIMEOUT_MS } from "./errors";
import { describeTranslationError } from "./notify";
import { providerOf } from "./providers";
import { safeTranslate } from "./translate";

/**
 * Translating messages before they are sent. With preview on, the translation replaces the draft and the send
 * is cancelled; sending that draft again sends it as is. With preview off, the message is replaced in place.
 */

type SendResult = { cancel: true; } | undefined;
const CANCEL = { cancel: true } as const;
const PREVIEW_LIFETIME_MS = 10 * 60_000;
const MAX_PREVIEWS = 100;

// ─── Previews waiting to be sent ───

/**
 * Translations placed in a draft, per channel. A preview is forgotten once it expires or its draft changes,
 * and the draft store is only watched while at least one preview is waiting.
 */
class PreviewTracker {
    private readonly previews = new Map<string, { text: string; original: string; expires: number; }>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private watching = false;
    private readonly check = () => this.sync();

    /** Whether the user is sending the preview shown in this channel, unchanged. */
    take(channelId: string, text: string) {
        const entry = this.previews.get(channelId);
        if (entry?.text !== text || entry.expires <= Date.now()) return undefined;
        this.previews.delete(channelId);
        this.sync(false);
        return entry;
    }

    remember(channelId: string, text: string, original: string) {
        this.previews.delete(channelId);
        this.previews.set(channelId, { text, original, expires: Date.now() + PREVIEW_LIFETIME_MS });
        if (this.previews.size > MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
        // The draft was just set to the preview, so there is nothing to compare yet.
        this.sync(false);
    }

    forget(channelId: string) {
        this.previews.delete(channelId);
        this.sync();
    }

    clear() {
        this.previews.clear();
        this.sync();
    }

    private sync(checkDrafts = true) {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        for (const [channel, entry] of this.previews) {
            const edited = checkDrafts && DraftStore.getDraft(channel, DraftType.ChannelMessage) !== entry.text;
            if (entry.expires <= Date.now() || edited) this.previews.delete(channel);
        }
        if (!this.previews.size) {
            if (this.watching) DraftStore.removeChangeListener(this.check);
            this.watching = false;
            return;
        }
        if (!this.watching) DraftStore.addChangeListener(this.check);
        this.watching = true;
        const nextExpiry = Math.min(...Array.from(this.previews.values(), entry => entry.expires));
        this.timer = setTimeout(this.check, Math.max(1, nextExpiry - Date.now()));
    }
}

const previews = new PreviewTracker();
/** One translation per channel at a time. */
const pending = new Map<string, AbortController>();
const scheduledInsertions = new Set<ReturnType<typeof setTimeout>>();

export function resetOutgoingTranslations() {
    for (const timer of scheduledInsertions) clearTimeout(timer);
    scheduledInsertions.clear();
    previews.clear();
    pending.forEach(controller => controller.abort());
    pending.clear();
    clearDetectedLanguages();
    document.body.classList.remove("bat-translating-active");
}

// ─── Sending ───

/**
 * Called before a message is sent. Returns `{ cancel: true }` to stop the send (to show a preview, or because
 * translation failed), or nothing to let it go out, possibly with `message.content` replaced.
 * `isActive` turns false when the plugin stops, so late results are dropped.
 */
export async function handleOutgoingTranslation(channelId: string, message: MessageObject, isActive: () => boolean): Promise<SendResult> {
    try {
        return await translateOutgoingMessage(channelId, message, isActive);
    } catch (error) {
        Logger.warn("Outgoing", "Outgoing translation failed unexpectedly", error);
        // Anything unexpected must still keep the message in the draft; never let it fall through to Discord's send.
        return CANCEL;
    }
}

async function translateOutgoingMessage(channelId: string, message: MessageObject, isActive: () => boolean): Promise<SendResult> {
    if (!settings.store.translateOutgoing || !message.content) return;
    const { allowed, config } = getChannelConfig(channelId);
    if (!allowed) return;

    const preview = previews.take(channelId, message.content);
    if (preview) {
        // The send was cancelled for the preview; this second send is the moment the message actually goes out.
        rememberOutgoing(channelId, preview.text, preview.original);
        return;
    }
    previews.forget(channelId);

    const { ignorePrefix } = settings.store;
    if (ignorePrefix && message.content.startsWith(ignorePrefix)) {
        // Skip translation but never silently remove part of what the user wrote.
        return;
    }

    const engine = effectiveEngine(config);
    const channelLanguage = config?.lang || "auto";
    if (engine === "disable" || !needsTranslation(message.content, channelLanguage)) return;
    if (pending.has(channelId)) {
        notifyOutgoing("A translation is already being prepared in this channel. Your message was kept; wait a moment and try again.");
        return CANCEL;
    }

    const token = new AbortController();
    pending.set(channelId, token);
    const current = () => isActive() && !token.signal.aborted;
    try {
        document.body.classList.add("bat-translating-active");
        return await translateBeforeSending({ channelId, message, config, engine, channelLanguage, preview: settings.store.previewOutgoing, token, current, isActive });
    } catch (error) {
        // Worker-reported errors already showed a toast. Errors after a successful request (for example
        // damaged protected content during restoration) have not, so explain why the message stayed in the draft.
        if (current() && !isErrorReported(error)) {
            let reason = "translation failed";
            try { reason = describeTranslationError(error); } catch { }
            notifyOutgoing(`Couldn't translate your message (${reason}). Your draft was kept.`, "critical");
        }
        return CANCEL;
    } finally {
        if (pending.get(channelId) === token) pending.delete(channelId);
        if (pending.size === 0) document.body.classList.remove("bat-translating-active");
    }
}

interface SendContext {
    channelId: string;
    message: MessageObject;
    config: ChannelConfig | null;
    engine: string;
    /** The channel's language setting; "auto" follows the other person's language. */
    channelLanguage: string;
    /** Show the translation in the draft instead of sending it. */
    preview: boolean;
    token: AbortController;
    /** False once the send was cancelled or the plugin stopped. */
    current(): boolean;
    /** True while the plugin instance that started this send is still active. */
    isActive(): boolean;
}

async function translateBeforeSending({ channelId, message, config, engine, channelLanguage, preview, token, current, isActive }: SendContext): Promise<SendResult> {
    const original = message.content;
    const originalDraft = DraftStore.getDraft(channelId, DraftType.ChannelMessage);

    let targetLang = channelLanguage;
    if (targetLang === "auto") {
        const detectionProvider = providerOf(engine);
        const detectionScope = detectionProvider ? requestScope(providerTarget(detectionProvider)) : null;
        let detected: string | null;
        try {
            detected = await detectWithTimeout(channelId, engine, token);
        } catch (error) {
            const timedOut = token.signal.reason instanceof Error && token.signal.reason.message === TIMEOUT_MESSAGE;
            if (!isActive() || (!timedOut && !current())) return CANCEL;
            if (timedOut && detectionScope) {
                // nativeRequest reports an aborted IPC call as "cancelled", so the request layer cannot tell
                // this timeout apart from a user cancellation. Record the provider failure here so the next
                // send pauses and probes instead of hammering a hanging detection provider again.
                try { recordRequestFailure(detectionScope, new Error(TIMEOUT_MESSAGE)); } catch { }
            }
            let reason = timedOut ? "timed out after 60s" : "detection failed";
            if (!timedOut) {
                try { reason = describeTranslationError(error); } catch { }
            }
            notifyOutgoing(`Could not detect the other person's language (${reason}). Your message was kept; set a channel language or try again.`, "critical");
            return CANCEL;
        }
        if (!current()) return CANCEL;
        if (!detected) {
            notifyOutgoing("Could not detect the other person's language. Set a channel language before sending.", "critical");
            return CANCEL;
        }
        targetLang = detected;
        if (!needsTranslation(original, targetLang)) return;
    }

    const result = await safeTranslate(original, {
        targetLang, engine, channelId, customPrompt: config?.outgoingCustomPrompt?.trim() || "", outgoing: true
    });
    if (!current()) return CANCEL;
    if (!result) {
        notifyOutgoing("Couldn't translate your message: the translator returned no result. Your message was kept.");
        return CANCEL;
    }
    if (result === original) {
        // The model left the text as it was. That is only a valid translation when the text could genuinely
        // already be written in the target language (for example Russian text whose URL was tokenized).
        if (mayAlreadyBeInLanguage(original, targetLang)) return;
        notifyOutgoing("The translator returned your message unchanged, so it wasn't sent. Your draft was kept; try another engine or language.", "critical");
        return CANCEL;
    }

    if (!preview) {
        // The message goes out unchanged from here, so this is the send boundary the outgoing cache records.
        rememberOutgoing(channelId, result, original);
        message.content = result;
        return;
    }
    schedulePreview(channelId, result, originalDraft, original, current);
    return CANCEL;
}

/**
 * Whether outgoing text should be translated into `targetLang` ("auto" until the other person's language
 * is known): it has words, and is not already in that language.
 */
function needsTranslation(content: string, targetLang: string): boolean {
    if (targetLang === "auto") return shouldTranslate(content, "und");
    return !isAlreadyInLanguage(content, targetLang, true) && shouldTranslate(content, targetLang);
}

async function detectWithTimeout(channelId: string, engine: string, token: AbortController): Promise<string | null> {
    const timer = setTimeout(() => token.abort(new Error(TIMEOUT_MESSAGE)), TRANSLATION_TIMEOUT_MS);
    try {
        return await detectOutgoingLanguage(channelId, engine, token.signal);
    } finally {
        clearTimeout(timer);
    }
}

/** User feedback must never be able to strand or send a draft. */
function notifyOutgoing(text: string, variant?: "success" | "critical") {
    try {
        toast(text, variant);
    } catch (error) {
        Logger.warn("Outgoing", "Failed to show an outgoing message notification", error);
    }
}

/** Remembering the original is a display nicety; a cache failure must never block the send itself. */
function rememberOutgoing(channelId: string, translated: string, original: string) {
    try {
        TranslationCache.getInstance().setOutgoing(channelId, translated, original);
    } catch (error) {
        Logger.warn("Outgoing", "Failed to remember an outgoing original", error);
    }
}

/**
 * Replaces the draft with the translation once the send that was cancelled has finished, unless the user
 * meanwhile switched channels or edited the draft.
 */
function schedulePreview(channelId: string, text: string, originalDraft: string, original: string, current: () => boolean) {
    const insertion = setTimeout(() => {
        scheduledInsertions.delete(insertion);
        let cleared = false;
        try {
            if (!current()) return;
            if (SelectedChannelStore.getChannelId() !== channelId || DraftStore.getDraft(channelId, DraftType.ChannelMessage) !== originalDraft) {
                return;
            }
            ReactDOM.flushSync(() => ComponentDispatch.dispatchToLastSubscribed("CLEAR_TEXT"));
            cleared = true;
            ComponentDispatch.dispatchToLastSubscribed("INSERT_TEXT", { rawText: text, plainText: text });
            previews.remember(channelId, text, original);
        } catch (error) {
            previews.forget(channelId);
            let restored = false;
            if (cleared) {
                // CLEAR_TEXT may already have succeeded before INSERT_TEXT failed: put the user's draft back.
                try {
                    ComponentDispatch.dispatchToLastSubscribed("CLEAR_TEXT");
                    ComponentDispatch.dispatchToLastSubscribed("INSERT_TEXT", { rawText: originalDraft, plainText: originalDraft });
                    restored = true;
                } catch (restoreError) {
                    Logger.warn("Outgoing", "Failed to restore the draft after a preview failure", restoreError);
                }
            }
            Logger.warn("Outgoing", "Failed to insert the preview", error);
            notifyOutgoing(restored
                ? "Couldn't show the translation preview, so your original draft was restored."
                : cleared
                    ? "Couldn't show the translation preview. Your original draft may have been cleared; check the chat box before typing again."
                    : "Couldn't show the translation preview. Your draft was kept.",
                "critical");
        }
    }, 0);
    scheduledInsertions.add(insertion);
}
