/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { IpcMainInvokeEvent } from "electron";

import { CANCEL_MESSAGE, TIMEOUT_MESSAGE, TRANSLATION_TIMEOUT_MS } from "./api/errors";
import { isLoopbackEndpoint } from "./api/providers";

const requests = new Map<string, AbortController>();
const MAX_PAYLOAD_LENGTH = 4 * 1024 * 1024;

const isText = (value: unknown, max = 1024): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function invalid(message: string) {
    return { ok: false, status: -1, data: message, retryAfter: null };
}

/** Chat Completions endpoints are user configurable: plain HTTPS for remote hosts, or HTTP/HTTPS on loopback. */
function chatEndpoint(value: unknown): string | null {
    if (!isText(value, 2048)) return null;
    try {
        const url = new URL(value);
        if (url.username || url.password) return null;
        if (url.protocol === "https:") return url.href;
        return isLoopbackEndpoint(value) ? url.href : null;
    } catch {
        return null;
    }
}

async function translationFetch(event: IpcMainInvokeEvent, requestId: string, url: string, init: RequestInit) {
    const key = event.sender.id + ":" + requestId;
    const controller = new AbortController();
    requests.set(key, controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, TRANSLATION_TIMEOUT_MS);
    try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        return { ok: res.ok, status: res.status, data: await res.text(), retryAfter: res.headers?.get("retry-after") ?? null };
    } catch {
        return { ok: false, status: -1, data: timedOut ? TIMEOUT_MESSAGE : controller.signal.aborted ? CANCEL_MESSAGE : "Network connection failed", retryAfter: null };
    } finally {
        clearTimeout(timer);
        requests.delete(key);
    }
}

export async function batCancelRequest(event: IpcMainInvokeEvent, requestId: string) {
    if (!isText(requestId, 100)) return;
    requests.get(event.sender.id + ":" + requestId)?.abort();
}

export async function batGeminiFetch(event: IpcMainInvokeEvent, model: string, apiKey: string, payload: string, requestId: string) {
    if (!isText(model, 100) || !/^[\w.-]+$/.test(model)) return invalid("Invalid Gemini model name");
    if (!isText(apiKey) || !isText(payload, MAX_PAYLOAD_LENGTH) || !isText(requestId, 100)) return invalid("Invalid request");
    // The host is fixed here; the key goes in a header so it never appears in URLs, proxies or request logs.
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    return translationFetch(event, requestId, url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: payload
    });
}

export async function batChatFetch(event: IpcMainInvokeEvent, endpoint: string, apiKey: string, payload: string, requestId: string) {
    const url = chatEndpoint(endpoint);
    if (!url) return invalid("API endpoint must be an https:// URL (or http://localhost)");
    const local = isLoopbackEndpoint(url);
    const validKey = local ? (typeof apiKey === "string" && apiKey.length <= 1024) : isText(apiKey);
    if (!validKey || !isText(payload, MAX_PAYLOAD_LENGTH) || !isText(requestId, 100)) return invalid("Invalid request");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return translationFetch(event, requestId, url, {
        method: "POST",
        headers,
        body: payload
    });
}
