/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { MessageStore } from "@webpack/common";

import { settings } from "../settings";
import { proseOf } from "../utils/message";
import type { ContextEntry } from "./prompt";

const MAX_CONTEXT_ENTRIES = 6;
const MAX_SNIPPET_CHARS = 220;
const MAX_TOTAL_CONTEXT_CHARS = 1200;

interface StoreMessageLike {
    id: string;
    content?: string;
    author?: { id?: string; };
    messageReference?: { message_id?: string; };
    referencedMessage?: { id?: string; content?: string; author?: { id?: string; }; };
}

function compareSnowflake(a: string, b: string): number {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
}

function snippetOf(content: string | undefined): string {
    if (!content) return "";
    const cleaned = proseOf(content).replace(/\s+/g, " ").trim();
    if (!cleaned) return "";
    return cleaned.length > MAX_SNIPPET_CHARS ? cleaned.slice(0, MAX_SNIPPET_CHARS - 1) + "…" : cleaned;
}

// Collects up to MAX_CONTEXT_ENTRIES preceding messages and reply targets with anonymized speaker IDs (U1, U2...).
export function buildConversationContext(channelId: string, batchMessageIds: string[]): ContextEntry[] {
    if (!channelId || settings.store.useContext === false) return [];
    const storeMessages = MessageStore?.getMessages?.(channelId);
    if (!storeMessages) return [];

    const all: StoreMessageLike[] = [
        ...(storeMessages._array ?? []),
        ...(storeMessages._after?._messages ?? [])
    ];
    if (!all.length) return [];

    const byId = new Map<string, StoreMessageLike>();
    for (const msg of all) {
        if (msg?.id) byId.set(msg.id, msg);
    }

    const batchSet = new Set(batchMessageIds.filter(Boolean));
    const sorted = Array.from(byId.values()).sort((a, b) => compareSnowflake(a.id, b.id));

    let earliestBatchId: string | null = null;
    for (const id of batchSet) {
        if (!earliestBatchId || compareSnowflake(id, earliestBatchId) < 0) earliestBatchId = id;
    }

    const selected: StoreMessageLike[] = [];
    const selectedIds = new Set<string>();

    // Include reply targets referenced by messages in this batch first.
    for (const id of batchSet) {
        const msg = byId.get(id);
        const refId = msg?.messageReference?.message_id ?? msg?.referencedMessage?.id;
        if (!refId || batchSet.has(refId) || selectedIds.has(refId)) continue;
        const target = byId.get(refId) ?? (msg?.referencedMessage?.id ? msg.referencedMessage as StoreMessageLike : undefined);
        if (target && snippetOf(target.content)) {
            selected.push(target);
            selectedIds.add(target.id);
        }
        if (selected.length >= 2) break;
    }

    // Collect recent preceding messages before the earliest message in the batch (or tail for outgoing drafts).
    const preceding: StoreMessageLike[] = [];
    for (let i = sorted.length - 1; i >= 0 && preceding.length < MAX_CONTEXT_ENTRIES; i--) {
        const msg = sorted[i];
        if (batchSet.has(msg.id) || selectedIds.has(msg.id)) continue;
        if (earliestBatchId && compareSnowflake(msg.id, earliestBatchId) >= 0) continue;
        if (!snippetOf(msg.content)) continue;
        preceding.push(msg);
        selectedIds.add(msg.id);
    }

    const combined = [...selected, ...preceding]
        .sort((a, b) => compareSnowflake(a.id, b.id))
        .slice(-MAX_CONTEXT_ENTRIES);

    const speakers = new Map<string, string>();
    const speakerLabel = (authorId: string | undefined) => {
        if (!authorId) return "U?";
        let label = speakers.get(authorId);
        if (!label) {
            label = `U${speakers.size + 1}`;
            speakers.set(authorId, label);
        }
        return label;
    };

    const entries: ContextEntry[] = [];
    let totalChars = 0;
    for (const msg of combined) {
        const text = snippetOf(msg.content);
        if (!text) continue;
        if (totalChars + text.length > MAX_TOTAL_CONTEXT_CHARS && entries.length > 0) break;
        const refId = msg.messageReference?.message_id ?? msg.referencedMessage?.id;
        const refAuthor = refId ? byId.get(refId)?.author?.id : undefined;
        entries.push({
            speaker: speakerLabel(msg.author?.id),
            text,
            ...(refAuthor ? { replyTo: speakerLabel(refAuthor) } : {})
        });
        totalChars += text.length;
    }

    return entries;
}
