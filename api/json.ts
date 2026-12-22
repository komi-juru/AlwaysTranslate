/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/**
 * Reads the JSON a model was asked to return. Models sometimes wrap it in reasoning tags, code fences or a
 * sentence, and occasionally leave raw newlines or quotes inside `"text"` strings; all of that is tolerated.
 * Throws when nothing parseable is left.
 */
export function parseModelJson(text: string): unknown {
    let body = text
        .replace(/<think>[\s\S]*?<\/think>/gi, "")
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();
    try {
        return JSON.parse(body);
    } catch { }

    // Surrounding prose: keep the outermost array of objects, or else the outermost object.
    const span = body.match(/\[\s*\{[\s\S]*\}\s*\]/)?.[0] ?? body.match(/\{[\s\S]*\}/)?.[0];
    if (span) {
        try {
            return JSON.parse(span);
        } catch { }
        body = span;
    }
    return JSON.parse(repairMalformedJson(body));
}

function escapeJsonValue(value: string): string {
    return value
        .replace(/\\"/g, '"')
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t");
}

/** Escapes raw quotes, newlines and tabs inside string values of array or object JSON responses. */
function repairMalformedJson(json: string): string {
    const repairedArray = json.replace(/"text"\s*:\s*"([\s\S]*?)"(?=\s*(?:\}|,\s*"id"\s*:))/g, (_, value: string) =>
        `"text": "${escapeJsonValue(value)}"`
    );
    try {
        JSON.parse(repairedArray);
        return repairedArray;
    } catch { }

    return json.replace(/"([^"\\]+)"\s*:\s*"([\s\S]*?)"(?=\s*(?:,\s*"[^"\\]+"\s*:|\s*\}))/g, (_, key: string, value: string) =>
        `"${key}": "${escapeJsonValue(value)}"`
    );
}
