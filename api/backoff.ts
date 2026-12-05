/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";

import { fingerprint as hashScope } from "../utils/hash";
import { errorInfo } from "./errors";

/**
 * The single place that decides when an API may be called again.
 * Every failure that should pause requests (rate limits, outages, bad configuration, daily quotas)
 * is recorded here per engine + key + model + endpoint, so one bad scope never blocks another.
 */

interface RequestScope {
    engine: string;
    apiKey: string;
    model: string;
    endpoint: string;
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

export async function withRequestBackoff<T>(scope: RequestScope, request: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([scope.engine, scope.apiKey.trim(), scope.model, scope.endpoint]);
    const fingerprint = hashScope(key);
    const dailyUntil = persistedDailyLock(fingerprint);
    if (dailyUntil && !states.has(key)) {
        states.set(key, { until: dailyUntil, failures: 1, probing: false, reason: "Daily quota reached.", daily: true });
    }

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
        const details = errorInfo(error);
        const { message } = details;
        const status = details.status ?? 0;
        const cancelled = details.name === "AbortError" || /cancelled|canceled/i.test(message);
        const rateLimited = status === 429;
        const temporary = status === -1 || status >= 500 || /network|fetch failed|timed out/i.test(message);
        const configuration = [400, 401, 402, 403, 404, 422].includes(status);

        if (!cancelled && details.dailyQuota) {
            const until = getNextPacificMidnight();
            states.delete(key);
            states.set(key, { until, failures: 1, probing: false, reason: "Daily quota reached.", daily: true });
            persistDailyLock(fingerprint, until);
        } else if (!cancelled && (rateLimited || temporary || configuration)) {
            const failures = (states.get(key)?.failures ?? 0) + 1;
            const delay = configuration ? 60_000 : Math.min(rateLimited ? 120_000 : 30_000,
                (rateLimited ? 10_000 : 2_000) * 2 ** Math.min(failures - 1, 6));
            states.delete(key);
            states.set(key, { until: Date.now() + Math.max(delay, details.retryAfterMs), failures, probing: false, reason: message || "API unavailable." });
        } else if (previous && states.get(key) === previous) {
            if (cancelled) previous.probing = false;
            else states.delete(key);
        }
        if (states.size > 100) states.delete(states.keys().next().value!);
        throw error;
    }
}
