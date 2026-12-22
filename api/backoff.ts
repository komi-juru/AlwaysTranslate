/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";

import { fingerprint as hashScope } from "../utils/hash";
import { errorInfo, MAX_RETRY_AFTER_MS } from "./errors";
import { isChatProvider, type ProviderTarget } from "./providers";

/**
 * The single place that decides when an API may be called again.
 * Every failure that should pause requests (rate limits, outages, bad configuration, daily quotas)
 * is recorded here per engine + key + model + endpoint, so one bad scope never blocks another.
 */

export interface RequestScope {
    engine: string;
    apiKey: string;
    model: string;
    endpoint: string;
}

/** The backoff scope of a resolved provider request; shared by the request layer and the worker deadlines. */
export function requestScope(target: ProviderTarget): RequestScope {
    return {
        engine: target.provider,
        apiKey: target.apiKey,
        model: target.model,
        endpoint: isChatProvider(target.provider) ? target.endpoint : "gemini:" + target.model
    };
}

interface BackoffState {
    until: number;
    failures: number;
    probing: boolean;
    reason: string;
    daily?: boolean;
}

/** Thrown instead of calling an API that is paused; says why and until when. */
export class PausedError extends Error {
    constructor(message: string, readonly backoffUntil: number, readonly backoffReason: string) {
        super(message);
        this.name = "PausedError";
    }
}

const states = new Map<string, BackoffState>();

// ─── Daily quota (kept in DataStore so a restart does not hammer an exhausted key) ───

/** Scope fingerprint → time the daily quota resets. */
export const QUOTA_STORE_KEY = "AlwaysTranslate_quotaLocks";
let dailyLocks: Record<string, number> = {};

/** Loads daily quota locks saved by an earlier session. Call once when the plugin starts. */
export async function loadDailyLocks() {
    const saved = await DataStore.get<Record<string, number>>(QUOTA_STORE_KEY).catch(() => undefined);
    const now = Date.now();
    for (const [key, until] of Object.entries(saved ?? {})) {
        if (typeof until === "number" && until > now) dailyLocks[key] = Math.max(dailyLocks[key] ?? 0, until);
    }
}

function saveDailyLocks() {
    void DataStore.set(QUOTA_STORE_KEY, dailyLocks).catch(() => {});
}

export function clearBackoff() {
    states.clear();
    dailyLocks = {};
    saveDailyLocks();
}

function persistedDailyLock(fingerprint: string): number {
    const until = dailyLocks[fingerprint];
    return typeof until === "number" && until > Date.now() ? until : 0;
}

function persistDailyLock(fingerprint: string, until: number) {
    const now = Date.now();
    // Expired locks are dropped whenever a new one is written.
    dailyLocks = Object.fromEntries(Object.entries(dailyLocks).filter(([, value]) => value > now));
    dailyLocks[fingerprint] = until;
    saveDailyLocks();
}

function getTimeZoneOffsetMinutes(date: Date, timeZone: string) {
    const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
        .formatToParts(date).find(part => part.type === "timeZoneName")?.value ?? "GMT";
    const match = offset.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/i);
    if (!match) return 0;
    return (match[1] === "-" ? -1 : 1) * (parseInt(match[2], 10) * 60 + (match[3] ? parseInt(match[3], 10) : 0));
}

/** Gemini daily quotas reset at midnight Pacific time. */
export function getNextPacificMidnight(now = Date.now()) {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" })
        .formatToParts(new Date(now));
    const part = (type: string) => Number(parts.find(p => p.type === type)?.value);
    const utcGuess = Date.UTC(part("year"), part("month") - 1, part("day") + 1);
    return utcGuess - getTimeZoneOffsetMinutes(new Date(utcGuess), "America/Los_Angeles") * 60_000;
}

function describeReset(until: number) {
    const now = new Date(), target = new Date(until);
    const dayDiff = Math.round((new Date(target).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000);
    const day = dayDiff === 0 ? "today" : dayDiff === 1 ? "tomorrow"
        : new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(target);
    return `Resets ${day} at ${new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(target)}.`;
}

function formatWait(ms: number) {
    const seconds = Math.max(1, Math.ceil(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.ceil(seconds / 60);
    return minutes < 60 ? `${minutes}m` : `${Math.ceil(minutes / 60)}h`;
}

function pausedError(state: BackoffState) {
    const message = state.probing ? "API recovery check in progress. Try again shortly."
        : state.daily ? `${state.reason} ${describeReset(state.until)}`
            : `${state.reason} Try again in ${formatWait(state.until - Date.now())}.`;
    return new PausedError(message, state.until, state.reason);
}

// ─── Request wrapper ───

function stateKey(scope: RequestScope) {
    return JSON.stringify([scope.engine, scope.apiKey.trim(), scope.model, scope.endpoint]);
}

function ensureDailyLock(key: string, fingerprint: string) {
    const dailyUntil = persistedDailyLock(fingerprint);
    if (dailyUntil && (states.get(key)?.until ?? 0) < dailyUntil) {
        states.set(key, { until: dailyUntil, failures: 1, probing: false, reason: "Daily quota reached.", daily: true });
    }
}

/**
 * Records a failed request in the same per-scope state used by withRequestBackoff. The worker calls this
 * for requests that timed out, because the abort path deliberately treats an abort as a cancellation.
 * Returns the resulting pause, if any, so callers can describe it to the user.
 */
export function recordRequestFailure(scope: RequestScope, error: unknown): Pick<BackoffState, "until" | "reason"> | undefined {
    const key = stateKey(scope);
    const fingerprint = hashScope(key);
    ensureDailyLock(key, fingerprint);
    const previous = states.get(key);
    // A timeout from another in-flight request must not shorten a daily quota lock.
    if (previous?.daily && previous.until > Date.now()) return { until: previous.until, reason: previous.reason };
    const details = errorInfo(error);
    const { message } = details;
    const status = details.status ?? 0;
    const cancelled = details.name === "AbortError" || /cancelled|canceled/i.test(message);
    const rateLimited = status === 429;
    const temporary = status === -1 || status >= 500 || /network|fetch failed|timed out/i.test(message);
    const configuration = [400, 401, 402, 403, 404, 422].includes(status);

    if (cancelled) {
        if (previous && states.get(key) === previous) previous.probing = false;
    } else if (details.dailyQuota) {
        const until = getNextPacificMidnight();
        states.delete(key);
        states.set(key, { until, failures: 1, probing: false, reason: "Daily quota reached.", daily: true });
        persistDailyLock(fingerprint, until);
    } else if (rateLimited || temporary || configuration) {
        const failures = (states.get(key)?.failures ?? 0) + 1;
        const delay = configuration ? 60_000 : Math.min(rateLimited ? 120_000 : 30_000,
            (rateLimited ? 10_000 : 2_000) * 2 ** Math.min(failures - 1, 6));
        const retryAfter = Math.min(Math.max(0, details.retryAfterMs), MAX_RETRY_AFTER_MS);
        const until = Date.now() + Math.max(delay, retryAfter);
        // Another in-flight request may already have earned a longer pause (for example a 429 with a long
        // Retry-After followed by a timeout). Never shorten it; keep the reason that explains the longer wait.
        if (previous && previous.until > Date.now() && previous.until >= until) {
            return { until: previous.until, reason: previous.reason };
        }
        states.delete(key);
        states.set(key, { until, failures, probing: false, reason: message || "API unavailable." });
    } else if (previous && states.get(key) === previous) {
        states.delete(key);
    }
    if (states.size > 100) states.delete(states.keys().next().value!);
    const state = states.get(key);
    return state && { until: state.until, reason: state.reason };
}

export async function withRequestBackoff<T>(scope: RequestScope, request: () => Promise<T>): Promise<T> {
    const key = stateKey(scope);
    const fingerprint = hashScope(key);
    ensureDailyLock(key, fingerprint);

    const previous = states.get(key);
    if (previous && (previous.until > Date.now() || previous.probing)) {
        throw pausedError(previous);
    }
    // After a pause, only one request checks whether the API recovered.
    if (previous) previous.probing = true;

    try {
        const result = await request();
        if (states.get(key) === previous) states.delete(key);
        return result;
    } catch (error) {
        recordRequestFailure(scope, error);
        throw error;
    }
}
