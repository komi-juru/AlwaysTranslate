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

/** Translations are persisted in Vencord's DataStore (IndexedDB), oldest entry first. */
export const CACHE_STORE_KEY = "AlwaysTranslate_cache";
type Entry = { value: string; bytes: number };
interface StoredCache { version: number; entries: [string, string][]; }

export class TranslationCache {
    private static instance: TranslationCache | null = null;
    private persistentCache = new Map<string, Entry>();
    private persistentBytes = 0;
    private outgoingCache = new Map<string, Entry>();
    private outgoingBytes = 0;
    private displayed = new Map<string, { cacheKey: string; source: string; bytes: number }>();
    private displayedBytes = 0;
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
                // Entries written before loading finished are newer, so keep them in front of the saved ones.
                const current = Array.from(this.persistentCache);
                this.persistentCache.clear(); this.persistentBytes = 0;
                for (const item of stored.entries) {
                    if (!Array.isArray(item)) continue;
                    const [key, value] = item;
                    if (typeof key !== "string" || !key.startsWith(CACHE_KEY_PREFIX) || typeof value !== "string") continue;
                    const bytes = cacheEntryBytes(key, value);
                    if (bytes > CACHE_ENTRY_BYTE_LIMIT) continue;
                    this.persistentCache.set(key, { value, bytes }); this.persistentBytes += bytes;
                }
                for (const [key, entry] of current) {
                    this.persistentBytes -= this.persistentCache.get(key)?.bytes ?? 0;
                    this.persistentCache.delete(key);
                    this.persistentCache.set(key, entry); this.persistentBytes += entry.bytes;
                }
                this.trim();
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
        const entry = this.persistentCache.get(key);
        if (entry) this.persistentBytes -= entry.bytes;
        if (this.persistentCache.delete(key)) this.dirty = true;
    }

    private trim() {
        while (this.persistentCache.size > CACHE_PERSISTENT_MAX_SIZE || this.persistentBytes > CACHE_BYTE_BUDGET) {
            this.remove(this.persistentCache.keys().next().value!);
        }
    }

    public setOutgoing(channelId: string, text: string, original: string) {
        const key = getChannelCachePrefix(channelId) + text.trim();
        this.outgoingBytes -= this.outgoingCache.get(key)?.bytes ?? 0;
        this.outgoingCache.delete(key);
        const bytes = cacheEntryBytes(key, original);
        if (bytes <= CACHE_ENTRY_BYTE_LIMIT) {
            this.outgoingCache.set(key, { value: original, bytes }); this.outgoingBytes += bytes;
        }
        while (this.outgoingCache.size > CACHE_MAX_SIZE || this.outgoingBytes > OUTGOING_CACHE_BYTE_BUDGET) {
            const oldest = this.outgoingCache.keys().next().value!;
            this.outgoingBytes -= this.outgoingCache.get(oldest)!.bytes; this.outgoingCache.delete(oldest);
        }
    }

    public getOutgoing(channelId: string, text: string): string | undefined {
        const key = getChannelCachePrefix(channelId) + text.trim(), entry = this.outgoingCache.get(key);
        if (entry) { this.outgoingCache.delete(key); this.outgoingCache.set(key, entry); }
        return entry?.value;
    }

    public getDisplayed(channelId: string, messageId: string, source: string, target: string): { cacheKey: string; text: string } | undefined {
        const key = JSON.stringify([channelId, messageId, target]);
        const entry = this.displayed.get(key);
        if (!entry) return;
        const text = this.peek(entry.cacheKey);
        if (entry.source !== source || !text) {
            this.displayedBytes -= entry.bytes;
            this.displayed.delete(key);
            return;
        }
        return { cacheKey: entry.cacheKey, text };
    }

    public rememberDisplayed(channelId: string, messageId: string, source: string, target: string, cacheKey: string) {
        if (!this.has(cacheKey)) return;
        const key = JSON.stringify([channelId, messageId, target]);
        this.displayedBytes -= this.displayed.get(key)?.bytes ?? 0;
        this.displayed.delete(key);
        const bytes = cacheEntryBytes(key, source) + cacheEntryBytes(cacheKey, "");
        if (bytes <= DISPLAY_CACHE_BYTE_BUDGET) {
            this.displayed.set(key, { cacheKey, source, bytes });
            this.displayedBytes += bytes;
        }
        while (this.displayed.size > CACHE_MAX_SIZE || this.displayedBytes > DISPLAY_CACHE_BYTE_BUDGET) {
            const oldest = this.displayed.keys().next().value!;
            this.displayedBytes -= this.displayed.get(oldest)!.bytes;
            this.displayed.delete(oldest);
        }
    }

    private persist(): Promise<void> {
        this.savePromise = this.savePromise.then(async () => {
            if (this.initPromise) await this.initPromise;
            if (this.saveTimeout) { clearTimeout(this.saveTimeout); this.saveTimeout = null; }
            if (!this.dirty) return;
            this.dirty = false;
            const snapshot: StoredCache = { version: CACHE_VERSION, entries: Array.from(this.persistentCache, ([key, entry]) => [key, entry.value]) };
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

    get(key: string): string | undefined {
        const entry = this.persistentCache.get(key);
        if (entry) { this.persistentCache.delete(key); this.persistentCache.set(key, entry); }
        return entry?.value;
    }

    public peek(key: string): string | undefined { return this.persistentCache.get(key)?.value; }

    set(key: string, translated: string, engine: string) {
        if (!providerOf(engine)) return;
        if (this.peek(key) === translated) { this.get(key); return; }
        this.remove(key);
        const bytes = cacheEntryBytes(key, translated);
        if (bytes <= CACHE_ENTRY_BYTE_LIMIT) {
            this.persistentCache.set(key, { value: translated, bytes }); this.persistentBytes += bytes;
            this.dirty = true; this.trim();
        }
        this.saveToStorage();
    }

    has(key: string): boolean { return this.persistentCache.has(key); }

    public clearAll() {
        this.persistentCache.clear(); this.persistentBytes = 0;
        this.outgoingCache.clear(); this.outgoingBytes = 0;
        this.displayed.clear(); this.displayedBytes = 0;
        this.pending.clear(); this.dirty = true;
        this.globalGeneration++;
        this.saveToStorage();
    }

    public getTotalCount(): number { return this.persistentCache.size; }
    get size(): number { return this.persistentCache.size; }
}
