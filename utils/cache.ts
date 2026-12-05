/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";

import { providerOf } from "../api/providers";
import { CACHE_MAX_SIZE, CACHE_PERSISTENT_MAX_SIZE, CACHE_SAVE_DEBOUNCE } from "../constants";
import { CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT, CACHE_KEY_PREFIX, CACHE_VERSION, cacheEntryBytes, DISPLAY_CACHE_BYTE_BUDGET, OUTGOING_CACHE_BYTE_BUDGET } from "./cachePolicy";
import { getChannelCachePrefix } from "./hash";
import { Logger } from "./logger";
import { ByteLru } from "./lru";

/** Translations are persisted in Vencord's DataStore (IndexedDB), oldest entry first. */
const CACHE_STORE_KEY = "AlwaysTranslate_cache";
interface StoredCache { version: number; entries: [string, string][]; }

/**
 * Three caches, each bounded by entry count and bytes:
 * - persistent: translations by cache key (settings fingerprint + source text), saved across restarts;
 * - outgoing: the original text of messages you sent translated, so your own messages show what you wrote;
 * - displayed: which cache key each message on screen used, so it keeps its translation if settings change.
 */
export class TranslationCache {
    private static instance: TranslationCache | null = null;
    private persistentCache = new ByteLru<string>(CACHE_PERSISTENT_MAX_SIZE, CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT);
    private outgoingCache = new ByteLru<string>(CACHE_MAX_SIZE, OUTGOING_CACHE_BYTE_BUDGET, CACHE_ENTRY_BYTE_LIMIT);
    private displayed = new ByteLru<{ cacheKey: string; source: string; }>(CACHE_MAX_SIZE, DISPLAY_CACHE_BYTE_BUDGET);
    private dirty = false;
    private initPromise: Promise<void> | null = null;
    private globalGeneration = 0;
    private pending = new Map<string, { source: string; promise: Promise<string | null> }>();
    private saveTimeout: ReturnType<typeof setTimeout> | null = null;
    private savePromise: Promise<void> = Promise.resolve();
    private saveFailures = 0;
    private constructor() {}

    public static getInstance(): TranslationCache {
        return this.instance ??= new TranslationCache();
    }

    public init(): Promise<void> {
        return this.initPromise ??= this.initialize();
    }

    private async initialize() {
        const generation = this.globalGeneration;
        try {
            const stored = await DataStore.get<StoredCache>(CACHE_STORE_KEY);
            if (generation !== this.globalGeneration) return;
            if (stored?.version === CACHE_VERSION && Array.isArray(stored.entries)) {
                // Entries written before loading finished are newer, so they go after (in front of) the saved ones.
                const current = Array.from(this.persistentCache.entries());
                this.persistentCache.clear();
                let evicted = 0;
                for (const item of stored.entries) {
                    if (!Array.isArray(item)) continue;
                    const [key, value] = item;
                    if (typeof key !== "string" || !key.startsWith(CACHE_KEY_PREFIX) || typeof value !== "string") continue;
                    evicted += this.persistentCache.set(key, value, cacheEntryBytes(key, value));
                }
                for (const [key, value] of current) {
                    const replaced = this.persistentCache.has(key) ? 1 : 0;
                    evicted += this.persistentCache.set(key, value, cacheEntryBytes(key, value)) - replaced;
                }
                if (evicted) this.dirty = true;
            } else if (stored != null) {
                this.dirty = true; // Drop caches written by older versions.
            }
        } catch (error) { Logger.warn("Cache", "Failed to load cache", error); }
        finally {
            window.addEventListener("beforeunload", this.handleBeforeUnload);
            this.saveToStorage();
        }
    }

    private handleBeforeUnload = () => { void this.persist(); };

    /** Returns a check that turns false once the cache is cleared, so in-flight results are not written back. */
    public generationGuard(): () => boolean {
        const generation = this.globalGeneration;
        return () => generation === this.globalGeneration;
    }

    private remove(key: string) {
        if (this.persistentCache.delete(key)) this.dirty = true;
    }

    public setOutgoing(channelId: string, text: string, original: string) {
        const key = getChannelCachePrefix(channelId) + text.trim();
        this.outgoingCache.set(key, original, cacheEntryBytes(key, original));
    }

    public getOutgoing(channelId: string, text: string): string | undefined {
        return this.outgoingCache.get(getChannelCachePrefix(channelId) + text.trim());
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

    private persist(): Promise<void> {
        this.savePromise = this.savePromise.then(async () => {
            if (this.initPromise) await this.initPromise;
            if (this.saveTimeout) { clearTimeout(this.saveTimeout); this.saveTimeout = null; }
            if (!this.dirty) return;
            this.dirty = false;
            const snapshot: StoredCache = { version: CACHE_VERSION, entries: Array.from(this.persistentCache.entries()) };
            try {
                await DataStore.set(CACHE_STORE_KEY, snapshot);
                this.saveFailures = 0;
            } catch (error) {
                this.dirty = true;
                this.saveFailures++;
                Logger.warn("Cache", "Failed to save cache", error);
                this.saveToStorage(Math.min(60000, CACHE_SAVE_DEBOUNCE * 2 ** Math.min(this.saveFailures - 1, 4)));
            }
        });
        return this.savePromise;
    }

    private saveToStorage(delay = CACHE_SAVE_DEBOUNCE) {
        if (!this.dirty || this.saveTimeout) return;
        this.saveTimeout = setTimeout(() => { this.saveTimeout = null; void this.persist(); }, delay);
    }

    public async flush(): Promise<void> {
        if (this.saveTimeout) { clearTimeout(this.saveTimeout); this.saveTimeout = null; }
        await this.persist();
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
    }

    has(key: string): boolean { return this.persistentCache.has(key); }

    public clearAll() {
        this.persistentCache.clear();
        this.outgoingCache.clear();
        this.displayed.clear();
        this.pending.clear(); this.dirty = true;
        this.globalGeneration++;
        this.saveToStorage();
    }

    public getTotalCount(): number { return this.persistentCache.size; }
    get size(): number { return this.persistentCache.size; }
}
