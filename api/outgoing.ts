/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { MessageObject } from "@api/MessageEvents";
import { ComponentDispatch, DraftStore, DraftType, ReactDOM, SelectedChannelStore } from "@webpack/common";

import { type ChannelConfig, effectiveEngine, getChannelConfig, settings } from "../settings";
import { TranslationCache } from "../utils/cache";
import { isAlreadyInLanguage, mayAlreadyBeInLanguage, shouldTranslate } from "../utils/message";
import { toast } from "../utils/toast";
import { clearDetectedLanguages, detectOutgoingLanguage } from "./detectLanguage";
import { TRANSLATION_TIMEOUT_MS } from "./errors";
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
    private readonly previews = new Map<string, { text: string; expires: number; }>();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private watching = false;
    private readonly check = () => this.sync();

    /** Whether the user is sending the preview shown in this channel, unchanged. */
    isPreview(channelId: string, text: string) {
        return this.previews.get(channelId)?.text === text;
    }

    remember(channelId: string, text: string) {
        this.previews.delete(channelId);
        this.previews.set(channelId, { text, expires: Date.now() + PREVIEW_LIFETIME_MS });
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
    } catch {
        // Anything unexpected must still keep the message in the draft; never let it fall through to Discord's send.
        return CANCEL;
    }
}

async function translateOutgoingMessage(channelId: string, message: MessageObject, isActive: () => boolean): Promise<SendResult> {
    if (!settings.store.translateOutgoing || !message.content) return;
    const { allowed, config } = getChannelConfig(channelId);
    if (!allowed) return;

    if (previews.isPreview(channelId, message.content)) {
        previews.forget(channelId);
        return;
    }
    previews.forget(channelId);

    const { ignorePrefix } = settings.store;
    if (ignorePrefix && message.content.startsWith(ignorePrefix)) {
        message.content = message.content.slice(ignorePrefix.length);
        return;
    }

    const engine = effectiveEngine(config);
    const channelLanguage = config?.lang || "auto";
    if (engine === "disable" || !needsTranslation(message.content, channelLanguage)) return;
    if (pending.has(channelId)) return CANCEL;

    const token = new AbortController();
    pending.set(channelId, token);
    const current = () => isActive() && !token.signal.aborted;
    try {
        document.body.classList.add("bat-translating-active");
        return await translateBeforeSending({ channelId, message, config, engine, channelLanguage, preview: settings.store.previewOutgoing, token, current });
    } catch {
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
}

async function translateBeforeSending({ channelId, message, config, engine, channelLanguage, preview, token, current }: SendContext): Promise<SendResult> {
    const original = message.content;
    const originalDraft = DraftStore.getDraft(channelId, DraftType.ChannelMessage);

    let targetLang = channelLanguage;
    if (targetLang === "auto") {
        const detected = await detectWithTimeout(channelId, engine, token);
        if (!current()) return CANCEL;
        if (!detected) {
            toast("Could not detect the other person's language. Set a channel language before sending.", "critical");
            return CANCEL;
        }
        targetLang = detected;
        if (!needsTranslation(original, targetLang)) return;
    }

    const result = await safeTranslate(original, {
        targetLang, engine, channelId, customPrompt: config?.outgoingCustomPrompt?.trim() || "", outgoing: true
    });
    if (!current()) return CANCEL;
    if (!result) return CANCEL;
    if (result === original) {
        // We already know the text was not in the target language, so leaving it unchanged was not a translation.
        if (!mayAlreadyBeInLanguage(original, targetLang)) return CANCEL;
        return;
    }
    TranslationCache.getInstance().setOutgoing(channelId, result, original);

    if (!preview) {
        message.content = result;
        return;
    }
    schedulePreview(channelId, result, originalDraft, current);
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
    const timer = setTimeout(() => token.abort(), TRANSLATION_TIMEOUT_MS);
    try {
        return await detectOutgoingLanguage(channelId, engine, token.signal);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Replaces the draft with the translation once the send that was cancelled has finished, unless the user
 * meanwhile switched channels or edited the draft.
 */
function schedulePreview(channelId: string, text: string, originalDraft: string, current: () => boolean) {
    const insertion = setTimeout(() => {
        scheduledInsertions.delete(insertion);
        try {
            if (!current()) return;
            if (SelectedChannelStore.getChannelId() !== channelId || DraftStore.getDraft(channelId, DraftType.ChannelMessage) !== originalDraft) {
                return;
            }
            ReactDOM.flushSync(() => ComponentDispatch.dispatchToLastSubscribed("CLEAR_TEXT"));
            ComponentDispatch.dispatchToLastSubscribed("INSERT_TEXT", { rawText: text, plainText: text });
            previews.remember(channelId, text);
        } catch {
            // Keep the cancelled send as is when the preview cannot be inserted.
        }
    }, 0);
    scheduledInsertions.add(insertion);
}
