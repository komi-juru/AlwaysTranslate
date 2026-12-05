/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PluginNative } from "@utils/types";

import { CANCEL_MESSAGE, TIMEOUT_MESSAGE, TRANSLATION_TIMEOUT_MS } from "./errors";

const Native = VencordNative.pluginHelpers.AlwaysTranslate as PluginNative<typeof import("../native")>;

/**
 * Runs a request in the main process and forwards cancellation to it. The main process enforces the timeout on
 * the HTTP request itself; this timer only guards against the IPC call itself never answering.
 */
export async function nativeRequest<T>(request: (id: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    let rejectAbort!: (reason: Error) => void;
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => {
        void Native.batCancelRequest(id).catch(() => {});
        rejectAbort(new Error(CANCEL_MESSAGE));
    };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
        void Native.batCancelRequest(id).catch(() => {});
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
