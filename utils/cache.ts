/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";

import { providerOf } from "../api/providers";
import { CACHE_MAX_SIZE, CACHE_PERSISTENT_MAX_SIZE, CACHE_SAVE_DEBOUNCE } from "../constants";
import { CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT, CACHE_KEY_PREFIX, CACHE_VERSION, cacheEntryBytes, DISPLAY_CACHE_BYTE_BUDGET, OUTGOING_CACHE_BYTE_BUDGET } from "./cachePolicy";
import { Logger } from "./logger";
import { ByteLru } from "./lru";

/** Translations are persisted in Vencord's DataStore (IndexedDB), oldest entry first. */
const CACHE_STORE_KEY = "AlwaysTranslate_cache";
interface StoredCache { version: number; entries: [string, string][]; }

/**
 * How close a sent translation has to be to the Discord message's snowflake timestamp to be considered
 * the same message. The message object passed to the send hook has no ID, so this is the identity link.
 */
const OUTGOING_MATCH_WINDOW_MS = 2 * 60_000;

interface OutgoingRecord {
    channelId: string;
    /** The translated text that was sent as the message content. */
    translated: string;
    /** What the user actually wrote; this is what we show as their original message. */
    original: string;
    sentAt: number;
    sequence: number;
    /** Set once a message has claimed this record, so one send can never label a second message. */
    matchedMessageId?: string;
}

/** Discord snowflake timestamp in milliseconds, or null for an optimistic/non-standard message ID. */
function snowflakeTimestamp(id: string): number | null {
    if (!/^\d{17,20}$/.test(id)) return null;
    const time = Number((BigInt(id) >> 22n) + 1420070400000n);
    return Number.isFinite(time) ? time : null;
}

/**
 * Three caches, each bounded by entry count and bytes:
 * - persistent: translations by cache key (fingerprints of settings and source text), saved across restarts;
 * - outgoing: identities of messages you sent translated, so your own messages show what you wrote;
 * - displayed: which cache key each message on screen used, so it keeps its translation if settings change.
 */
export class TranslationCache {
    private static instance: TranslationCache | null = null;
    private persistentCache = new ByteLru<string>(CACHE_PERSISTENT_MAX_SIZE, CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT);
    private outgoingCache = new ByteLru<OutgoingRecord>(CACHE_MAX_SIZE, OUTGOING_CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT);
    private displayed = new ByteLru<{ cacheKey: string; source: string; }>(CACHE_MAX_SIZE, DISPLAY_CACHE_BYTE_BUDGET);
    private dirty = false;
    private initPromise: Promise<void> | null = null;
    private globalGeneration = 0;
    private pending = new Map<string, { source: string; promise: Promise<string | null> }>();
    private saveTimeout: ReturnType<typeof setTimeout> | null = null;
    private savePromise: Promise<boolean> = Promise.resolve(true);
    private saveFailures = 0;
    private outgoingSequence = 0;
    private readonly listeners = new Set<() => void>();
    private constructor() {}

    public static getInstance(): TranslationCache {
        return this.instance ??= new TranslationCache();
    }

    public init(): Promise<void> {
        return this.initPromise ??= this.initialize();
    }

    /** Subscribe to changes in the number or identity of cached translations (used by settings UI). */
    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private emit() {
        for (const listener of this.listeners) {
            try { listener(); } catch (error) { Logger.warn("Cache", "Cache listener failed", error); }
        }
    }

    private async initialize() {
        const generation = this.globalGeneration;
        let mustRewrite = false;
        try {
            const stored = await DataStore.get<StoredCache>(CACHE_STORE_KEY);
            if (generation === this.globalGeneration) {
                if (stored?.version === CACHE_VERSION && Array.isArray(stored.entries)) {
                    // Entries written before loading finished are newer, so they go after (in front of) the saved ones.
                    const current = Array.from(this.persistentCache.entries());
                    this.persistentCache.clear();
                    let evicted = 0;
                    let dropped = 0;
                    for (const item of stored.entries) {
                        if (!Array.isArray(item)) { dropped++; continue; }
                        const [key, value] = item;
                        if (typeof key !== "string" || !key.startsWith(CACHE_KEY_PREFIX) || typeof value !== "string") { dropped++; continue; }
                        evicted += this.persistentCache.set(key, value, cacheEntryBytes(key, value));
                    }
                    for (const [key, value] of current) {
                        const replaced = this.persistentCache.has(key) ? 1 : 0;
                        evicted += this.persistentCache.set(key, value, cacheEntryBytes(key, value)) - replaced;
                    }
                    if (evicted || dropped) { this.dirty = true; mustRewrite = true; }
                } else if (stored != null) {
                    // Drop caches written by an older version (they may contain plain message text in keys).
                    this.dirty = true;
                    mustRewrite = true;
                }
            }
        } catch (error) { Logger.warn("Cache", "Failed to load cache", error); }

        // Replacing a legacy/plaintext snapshot is a privacy cleanup, so write it before initialization ends
        // (not after the normal five-second debounce).
        if (mustRewrite && generation === this.globalGeneration) {
            const snapshot: StoredCache = { version: CACHE_VERSION, entries: Array.from(this.persistentCache.entries()) };
            this.dirty = false;
            try {
                await DataStore.set(CACHE_STORE_KEY, snapshot);
            } catch (error) {
                this.dirty = true;
                Logger.warn("Cache", "Failed to replace an outdated cache", error);
            }
        }
        window.addEventListener("beforeunload", this.handleBeforeUnload);
        this.saveToStorage();
        this.emit();
    }

    private handleBeforeUnload = () => { void this.persist(); };

    /** Returns a check that turns false once the cache is cleared, so in-flight results are not written back. */
    public generationGuard(): () => boolean {
        const generation = this.globalGeneration;
        return () => generation === this.globalGeneration;
    }

    private remove(key: string) {
        if (this.persistentCache.delete(key)) {
            this.dirty = true;
            this.emit();
        }
    }

    private outgoingBytes(record: OutgoingRecord) {
        return cacheEntryBytes(JSON.stringify([record.channelId, record.translated]), JSON.stringify([record.original, record.matchedMessageId ?? ""]));
    }

    /**
     * Records a translated message that is actually being sent. `sentAt` is captured at the send boundary
     * and is later matched to the Discord snowflake of the resulting message.
     */
    public setOutgoing(channelId: string, text: string, original: string, sentAt = Date.now()) {
        const sequence = ++this.outgoingSequence;
        const record: OutgoingRecord = { channelId, translated: text.trim(), original, sentAt, sequence };
        this.outgoingCache.set("outgoing:" + sequence, record, this.outgoingBytes(record));
    }

    /**
     * Returns the user's original for a message this client sent translated. Matching uses channel, exact
     * translated content, a nearby send time and a one-message claim, so an old translation can never label
     * an unrelated later message that happens to contain the same target-language text.
     */
    public getOutgoing(channelId: string, text: string, messageId: string): string | undefined {
        if (!messageId) return undefined;
        const translated = text.trim();

        // A message may be rendered again (scroll, remount): keep returning its original.
        for (const [key, record] of this.outgoingCache.entries()) {
            if (record.channelId === channelId && record.matchedMessageId === messageId) {
                if (record.translated !== translated) return undefined;
                this.outgoingCache.get(key);
                return record.original;
            }
        }

        const messageTime = snowflakeTimestamp(messageId);
        if (messageTime === null) return undefined;
        let bestRecord: OutgoingRecord | undefined;
        for (const [, record] of this.outgoingCache.entries()) {
            if (record.channelId !== channelId || record.translated !== translated || record.matchedMessageId) continue;
            const delta = Math.abs(record.sentAt - messageTime);
            if (delta > OUTGOING_MATCH_WINDOW_MS) continue;
            // Same-text sends are claimed in send order. Picking the nearest timestamp instead would swap the
            // originals of two close sends before either message mounts.
            if (!bestRecord || record.sentAt < bestRecord.sentAt || (record.sentAt === bestRecord.sentAt && record.sequence < bestRecord.sequence)) {
                bestRecord = record;
            }
        }
        if (!bestRecord) return undefined;
        const claimed: OutgoingRecord = { ...bestRecord, matchedMessageId: messageId };
        this.outgoingCache.set("outgoing:" + claimed.sequence, claimed, this.outgoingBytes(claimed));
        return claimed.original;
    }

    public getDisplayed(channelId: string, messageId: string, source: string, target: string): { cacheKey: string; text: string; } | undefined {
        const key = JSON.stringify([channelId, messageId, target]);
        const entry = this.displayed.peek(key);
        if (!entry) return;
        const text = this.peek(entry.cacheKey);
        if (entry.source !== source || !text) {
            this.displayed.delete(key);
            return;
        }
        return { cacheKey: entry.cacheKey, text };
    }

    public rememberDisplayed(channelId: string, messageId: string, source: string, target: string, cacheKey: string) {
        if (!this.has(cacheKey)) return;
        const key = JSON.stringify([channelId, messageId, target]);
        this.displayed.set(key, { cacheKey, source }, cacheEntryBytes(key, source) + cacheEntryBytes(cacheKey, ""));
    }

    /** Persists the current snapshot. Resolves true once the latest state is saved, false if a save failed. */
    private persist(): Promise<boolean> {
        this.savePromise = this.savePromise.then(async () => {
            if (this.initPromise) await this.initPromise;
            if (this.saveTimeout) { clearTimeout(this.saveTimeout); this.saveTimeout = null; }
            if (!this.dirty) return true;
            this.dirty = false;
            const snapshot: StoredCache = { version: CACHE_VERSION, entries: Array.from(this.persistentCache.entries()) };
            try {
                await DataStore.set(CACHE_STORE_KEY, snapshot);
                this.saveFailures = 0;
                return true;
            } catch (error) {
                this.dirty = true;
                this.saveFailures++;
                Logger.warn("Cache", "Failed to save cache", error);
                this.saveToStorage(Math.min(60000, CACHE_SAVE_DEBOUNCE * 2 ** Math.min(this.saveFailures - 1, 4)));
                return false;
            }
        });
        return this.savePromise;
    }

    private saveToStorage(delay = CACHE_SAVE_DEBOUNCE) {
        if (!this.dirty || this.saveTimeout) return;
        this.saveTimeout = setTimeout(() => { this.saveTimeout = null; void this.persist(); }, delay);
    }

    /** Writes pending changes now. True means the latest snapshot is durably written. */
    public async flush(): Promise<boolean> {
        if (this.saveTimeout) { clearTimeout(this.saveTimeout); this.saveTimeout = null; }
        return this.persist();
    }

    getPending(key: string, source: string): Promise<string | null> | undefined {
        const entry = this.pending.get(key);
        return entry?.source === source ? entry.promise : undefined;
    }

    setPending(key: string, source: string, promise: Promise<string | null>) {
        this.pending.set(key, { source, promise });
        const cleanup = () => { if (this.pending.get(key)?.promise === promise) this.pending.delete(key); };
        void promise.then(cleanup, cleanup);
    }

    /** Reads a translation and marks it as recently used. */
    get(key: string): string | undefined {
        return this.persistentCache.get(key);
    }

    public peek(key: string): string | undefined {
        return this.persistentCache.peek(key);
    }

    /** Stores a translation ("" marks text the model returned unchanged). Only real engines are cached. */
    set(key: string, translated: string, engine: string) {
        if (!providerOf(engine)) return;
        if (this.peek(key) === translated) {
            this.get(key);
            return;
        }
        const existed = this.persistentCache.has(key);
        const bytes = cacheEntryBytes(key, translated);
        this.persistentCache.set(key, translated, bytes);
        if (existed || bytes <= CACHE_ENTRY_BYTE_LIMIT) this.dirty = true;
        this.saveToStorage();
        this.emit();
    }

    has(key: string): boolean { return this.persistentCache.has(key); }

    /**
     * Clears everything from memory immediately and waits for the empty snapshot to reach storage. The
     * returned promise resolves false when storage could not be written, so callers can report the failure
     * instead of claiming success. A retry (calling clearAll again) is safe.
     */
    public clearAll(): Promise<boolean> {
        this.persistentCache.clear();
        this.outgoingCache.clear();
        this.displayed.clear();
        this.pending.clear();
        this.dirty = true;
        this.globalGeneration++;
        this.emit();
        return this.flush();
    }

    public getTotalCount(): number { return this.persistentCache.size; }
    get size(): number { return this.persistentCache.size; }
}
