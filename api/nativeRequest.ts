/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { CANCEL_MESSAGE, DESKTOP_ONLY_MESSAGE, TIMEOUT_MESSAGE, TRANSLATION_TIMEOUT_MS } from "./errors";
import { getNativePlugin } from "./platform";

type NativeBridge = PluginNative<typeof import("../native")>;

function nativeBridge(): NativeBridge {
    const bridge = getNativePlugin() as NativeBridge | null;
    if (!bridge) throw new Error(DESKTOP_ONLY_MESSAGE);
    return bridge;
}

function cancelNativeRequest(id: string) {
    try {
        const bridge = getNativePlugin() as NativeBridge | null;
        void bridge?.batCancelRequest(id).catch(() => { });
    } catch { }
}

/**
 * Runs a request in the main process and forwards cancellation to it. The main process enforces the timeout on
 * the HTTP request itself; this timer only guards against the IPC call itself never answering.
 */
export async function nativeRequest<T>(request: (id: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    nativeBridge();
    const id = crypto.randomUUID();
    let rejectAbort!: (reason: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => {
        cancelNativeRequest(id);
        rejectAbort(new Error(CANCEL_MESSAGE));
    };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
        cancelNativeRequest(id);
        rejectAbort(new Error(TIMEOUT_MESSAGE));
    }, TRANSLATION_TIMEOUT_MS);
    try {
        const result = await Promise.race([request(id), aborted]);
        signal?.throwIfAborted();
        return result;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
    }
}
