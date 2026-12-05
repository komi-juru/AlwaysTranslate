/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * A map that keeps its most recently used entries within an entry count and a byte budget.
 * Iteration and eviction go from least to most recently used.
 */
export class ByteLru<V> {
    private readonly map = new Map<string, { value: V; bytes: number; }>();
    private total = 0;

    constructor(
        private readonly maxEntries: number,
        private readonly maxBytes: number,
        /** Larger entries are not stored at all. */
        private readonly maxEntryBytes = maxBytes
    ) { }

    get size() {
        return this.map.size;
    }

    has(key: string) {
        return this.map.has(key);
    }

    /** Reads without counting as a use. */
    peek(key: string): V | undefined {
        return this.map.get(key)?.value;
    }

    /** Reads and marks the entry as most recently used. */
    get(key: string): V | undefined {
        const entry = this.map.get(key);
        if (!entry) return;
        this.map.delete(key);
        this.map.set(key, entry);
        return entry.value;
    }

    /**
     * Stores the entry as most recently used, replacing any old value, then evicts the least recently used
     * entries over the limits. Returns how many entries were removed (the old value and evictions included).
     */
    set(key: string, value: V, bytes: number): number {
        let removed = this.delete(key) ? 1 : 0;
        if (bytes > this.maxEntryBytes) return removed;
        this.map.set(key, { value, bytes });
        this.total += bytes;
        while (this.map.size > this.maxEntries || this.total > this.maxBytes) {
            this.delete(this.map.keys().next().value!);
            removed++;
        }
        return removed;
    }

    delete(key: string): boolean {
        const entry = this.map.get(key);
        if (!entry) return false;
        this.total -= entry.bytes;
        return this.map.delete(key);
    }

    clear() {
        this.map.clear();
        this.total = 0;
    }

    *entries(): IterableIterator<[string, V]> {
        for (const [key, entry] of this.map) yield [key, entry.value];
    }
}
