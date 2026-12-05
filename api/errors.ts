/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

/** How long one translation may take, end to end. */
export const TRANSLATION_TIMEOUT_MS = 60_000;
export const TIMEOUT_MESSAGE = "Translation timed out (60s)";
export const CANCEL_MESSAGE = "Translation cancelled";

/** A failed API call, with what the request layer and the backoff need to react to it. */
export class ApiError extends Error {
    constructor(
        message: string,
        readonly status: number | null = null,
        readonly code: string | null = null,
        public retryAfterMs = 0,
        /** The provider's daily quota is used up, not just the per-minute rate. */
        public dailyQuota = false
    ) {
        super(message);
        this.name = "ApiError";
    }
}

/** The parts of any thrown value the error handling looks at; also accepts errors built elsewhere. */
export interface ErrorInfo {
    message: string;
    name?: string;
    status: number | null;
    code: string | null;
    retryAfterMs: number;
    dailyQuota: boolean;
    backoffUntil?: number;
    backoffReason?: string;
}

export function errorInfo(error: unknown): ErrorInfo {
    const value = (error ?? {}) as Partial<ErrorInfo>;
    return {
        message: typeof value.message === "string" ? value.message : String(error),
        name: value.name,
        status: typeof value.status === "number" ? value.status : null,
        code: typeof value.code === "string" ? value.code : null,
        retryAfterMs: typeof value.retryAfterMs === "number" ? value.retryAfterMs : 0,
        dailyQuota: value.dailyQuota === true,
        backoffUntil: value.backoffUntil,
        backoffReason: value.backoffReason
    };
}

export function describeApiError(status: number | null, code: string | null, message: string): string {
    const text = message.toLowerCase();
    if (/timeout|timed out|time limit/.test(text)) return TIMEOUT_MESSAGE;
    if (/api key.*missing|missing api key/.test(text)) return "API key missing";
    if (code === "API_KEY_INVALID" || /api.?key.*(?:invalid|not valid)|invalid.*api.?key|invalid auth/.test(text) || status === 401) return "Invalid API key";
    if (status === 403 || /access denied/.test(text)) return "Access denied: check API permissions or region";
    if (status === 402 || /insufficient.*balance/.test(text)) return "Insufficient API balance";
    if (status === 404 || /model or api endpoint not found/.test(text)) return "Model or API endpoint not found";
    if (status === 456 || /quota exceeded|daily|per day/.test(text)) return "API quota exceeded";
    if (status === 429 || code === "RESOURCE_EXHAUSTED" || /rate limit|too many requests/.test(text)) return "API rate limit exceeded";
    if ((status !== null && status >= 500) || /api server unavailable/.test(text)) return "API server unavailable";
    if (status === -1 || /network|fetch failed|enotfound|econnreset|failed to fetch/.test(text)) return "Network connection failed";
    if (/safety|blocked/.test(text)) return "Translation blocked by content filter";
    if (/empty response|missing content/.test(text)) return "API returned no translation";
    if (/missing translations/.test(text)) return "API response is missing translations";
    if (/duplicate translation id/.test(text)) return "API response contains duplicate translations";
    if (/unexpected translation id/.test(text)) return "API response contains unexpected translations";
    if (/protected content/.test(text)) return "API response damaged a link or code placeholder";
    if (/parse|invalid (?:api )?response|json/.test(text)) return "Invalid API response";
    if (status === 400 || status === 422) return "Invalid API request: check model and language";
    if (/abort|cancel/.test(text)) return CANCEL_MESSAGE;
    return status ? `API request failed (HTTP ${status})` : "Translation failed";
}

/** An `ApiError` for an HTTP error response, with the provider's own message and reason code when it sent one. */
export function httpError(status: number, raw: string, retryAfter?: string | null): ApiError {
    let code: string | null = null;
    let message = raw;
    try {
        const body = JSON.parse(raw);
        message = body.error?.message ?? body.message ?? raw;
        code = body.error?.details?.find((detail: { reason?: string; }) => detail.reason)?.reason ?? body.error?.code ?? null;
    } catch { }
    return new ApiError(describeApiError(status, code, message), status, typeof code === "string" ? code : null, parseRetryAfter(retryAfter));
}

/** Retry-After in milliseconds, from either seconds or an HTTP date. */
export function parseRetryAfter(value?: string | null): number {
    if (!value?.trim()) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
