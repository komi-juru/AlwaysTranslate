/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { proseOf } from "./message";

const MAX_EMBED_EXTRACT_CHARS = 2000;

export interface EmbedLike {
    type?: string;
    rawTitle?: string;
    title?: string;
    rawDescription?: string;
    description?: string;
    fields?: { rawName?: string; name?: string; rawValue?: string; value?: string; }[];
}

export interface TranslatableMessageLike {
    content?: string;
    messageSnapshots?: { message?: { content?: string; embeds?: EmbedLike[]; }; }[];
    embeds?: EmbedLike[];
}

function extractFromEmbeds(embeds: EmbedLike[] | undefined): string {
    if (!embeds?.length) return "";
    const parts: string[] = [];
    let total = 0;

    for (const embed of embeds) {
        if (!embed || embed.type === "gifv" || embed.type === "image" || embed.type === "video") continue;
        const lines: string[] = [];
        const title = (embed.rawTitle ?? embed.title ?? "").trim();
        const desc = (embed.rawDescription ?? embed.description ?? "").trim();
        if (title) lines.push(title);
        if (desc) lines.push(desc);
        if (embed.fields?.length) {
            for (const field of embed.fields.slice(0, 6)) {
                const name = (field.rawName ?? field.name ?? "").trim();
                const value = (field.rawValue ?? field.value ?? "").trim();
                if (name && value) lines.push(`${name}: ${value}`);
                else if (value) lines.push(value);
            }
        }
        const block = lines.join("\n").trim();
        if (!block || !/\p{L}/u.test(proseOf(block))) continue;
        if (total + block.length > MAX_EMBED_EXTRACT_CHARS && parts.length > 0) break;
        parts.push(block.slice(0, MAX_EMBED_EXTRACT_CHARS - total));
        total += block.length;
        if (total >= MAX_EMBED_EXTRACT_CHARS) break;
    }

    return parts.join("\n\n").trim();
}

// Picks the primary translatable text of a Discord message: normal content first, then forwarded snapshots or rich embeds.
export function extractTranslatableText(
    message: TranslatableMessageLike,
    includeEmbeds = true
): { text: string; isSecondary: boolean; } {
    const content = message.content ?? "";
    if (content && /\p{L}/u.test(proseOf(content))) {
        return { text: content, isSecondary: false };
    }
    if (!includeEmbeds) {
        return { text: content, isSecondary: false };
    }

    const snapshotMessage = message.messageSnapshots?.[0]?.message;
    const snapshotContent = snapshotMessage?.content?.trim() ?? "";
    if (snapshotContent && /\p{L}/u.test(proseOf(snapshotContent))) {
        return { text: snapshotContent, isSecondary: true };
    }

    const embedText = extractFromEmbeds(message.embeds) || extractFromEmbeds(snapshotMessage?.embeds);
    if (embedText) {
        return { text: embedText, isSecondary: true };
    }

    return { text: content, isSecondary: false };
}
