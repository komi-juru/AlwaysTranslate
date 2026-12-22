/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { BATCH_DEBOUNCE_MS } from "../constants";
import { batchTranslationTasks } from "../utils/batching";
import { Logger } from "../utils/logger";
import { recordRequestFailure, requestScope } from "./backoff";
import { translateBatch } from "./batch";
import { buildConversationContext } from "./context";
import { CANCEL_MESSAGE, markErrorReported, QUEUE_TIMEOUT_MESSAGE, QUEUE_TIMEOUT_MS, TIMEOUT_MESSAGE, TRANSLATION_TIMEOUT_MS } from "./errors";
import { reportTranslationError, showApiToast } from "./notify";
import { type Provider, type ProviderTarget } from "./providers";
import { AI_REQUEST_CONCURRENCY, aiRequestLimiters } from "./requestLimiter";

export interface TranslationTask {
    id: string;
    /** Chunks of one long message share a group; when one fails, the rest are cancelled. */
    groupId?: string;
    messageId: string;
    channelId: string;
    text: string;
    targetLang: string;
    dmPrompt: string;
    tone?: string;
    glossary?: string;
    target: ProviderTarget;
    resolve(result: string): void;
    reject(error: Error): void;
    status?: "QUEUED" | "PROCESSING";
    queuedAt?: number;
    /** True once the batch has acquired a request slot and its request deadline is running. */
    started?: boolean;
}

type WorkerState = "IDLE" | "ACCUMULATING" | "PROCESSING";

/**
 * Schedules translation batches for one channel.
 *
 * Each provider gets its own small scheduler: up to AI_REQUEST_CONCURRENCY batches may run for it at once.
 * A slow provider therefore never holds up a fast one, and messages arriving while a request is running are
 * dispatched as soon as their own batch window ends and a slot is free. Request deadlines start when the
 * request is actually sent, not while it waits in a queue; a separate long queue deadline still bounds waits.
 */
export class AiChannelWorker {
    public channelId: string;
    public registry = new Map<string, TranslationTask>();
    public state: WorkerState = "IDLE";
    private timer: NodeJS.Timeout | null = null;
    private queueTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private activeBatches = new Map<AbortController, Set<string>>();
    private activeByProvider = new Map<Provider, number>();
    private generation = 0;

    constructor(channelId: string) {
        this.channelId = channelId;
    }

    public enqueue(task: TranslationTask) {
        task.status = "QUEUED";
        task.queuedAt = Date.now();
        this.registry.set(task.id, task);
        const timer = setTimeout(() => this.expireQueued(task), QUEUE_TIMEOUT_MS);
        this.queueTimers.set(task.id, timer);
        this.schedule();
    }

    private expireQueued(task: TranslationTask) {
        this.queueTimers.delete(task.id);
        if (this.registry.get(task.id) !== task || task.started) return;
        const error = new Error(QUEUE_TIMEOUT_MESSAGE);
        this.cancelSiblings(task, error);
        task.reject(error);
        this.removeTask(task.id, error);
        try {
            showApiToast(task.target.provider, QUEUE_TIMEOUT_MESSAGE);
        } catch (toastError) {
            Logger.warn("Translate", "Failed to report queue timeout", toastError);
        } finally {
            markErrorReported(error);
        }
        this.refreshState();
        this.schedule();
        this.cleanupIfIdle();
    }

    private removeTask(id: string, reason?: Error, abortBatch = true) {
        this.registry.delete(id);
        const queueTimer = this.queueTimers.get(id);
        if (queueTimer) {
            clearTimeout(queueTimer);
            this.queueTimers.delete(id);
        }
        for (const [controller, ids] of this.activeBatches) {
            if (ids.delete(id) && ids.size === 0 && abortBatch) controller.abort(reason ?? new Error(CANCEL_MESSAGE));
        }
    }

    private cancelSiblings(task: TranslationTask, error: Error) {
        if (!task.groupId || this.registry.get(task.id) !== task) return;
        const siblings = Array.from(this.registry.values()).filter(other => other !== task && other.groupId === task.groupId);
        // Remove all siblings first so their rejection cannot recursively cancel the group.
        for (const sibling of siblings) this.removeTask(sibling.id, error);
        for (const sibling of siblings) sibling.reject(error);
    }

    private activeFor(provider: Provider) {
        return this.activeByProvider.get(provider) ?? 0;
    }

    private hasCapacityForQueued() {
        for (const task of this.registry.values()) {
            if (task.status === "QUEUED" && this.activeFor(task.target.provider) < AI_REQUEST_CONCURRENCY) return true;
        }
        return false;
    }

    private refreshState() {
        if (this.activeBatches.size > 0) this.state = "PROCESSING";
        else if (this.timer || Array.from(this.registry.values()).some(task => task.status === "QUEUED")) this.state = "ACCUMULATING";
        else this.state = "IDLE";
    }

    private cleanupIfIdle() {
        if (this.registry.size || this.activeBatches.size) return;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.state = "IDLE";
        if (aiWorkers.get(this.channelId) === this) aiWorkers.delete(this.channelId);
    }

    private schedule() {
        if (this.registry.size === 0 && this.activeBatches.size === 0) {
            this.cleanupIfIdle();
            return;
        }
        if (this.timer) return;
        let oldest = Infinity;
        for (const task of this.registry.values()) {
            if (task.status === "QUEUED") oldest = Math.min(oldest, task.queuedAt ?? Date.now());
        }
        if (oldest === Infinity) {
            this.refreshState();
            return;
        }
        const delay = oldest + BATCH_DEBOUNCE_MS - Date.now();
        if (delay <= 0) {
            // Work that has waited long enough is sent at once when a slot is free; otherwise a finishing
            // batch will pick it up. Never loop here: dispatchQueued calls schedule() when it is done.
            if (this.hasCapacityForQueued()) this.dispatchQueued(false);
            else this.refreshState();
            return;
        }
        this.refreshState();
        const timer = setTimeout(() => {
            if (this.timer === timer) this.timer = null;
            // The window whose timer fired has ended; every queued task joins this dispatch (the same
            // fixed-window behavior as before). Fake-timer tests may not have advanced Date.now().
            this.dispatchQueued(true);
        }, delay);
        this.timer = timer;
    }

    /** Dispatches batches whose accumulation window has passed, or every queued batch when forced. */
    private dispatchQueued(force: boolean) {
        const now = Date.now();
        const queued = Array.from(this.registry.values())
            .filter(task => task.status === "QUEUED")
            .sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0));
        if (!queued.length) {
            this.refreshState();
            this.cleanupIfIdle();
            return;
        }
        // A fixed window from the oldest message: everything still queued when it ends joins the batch, so a
        // message arriving one millisecond before the deadline is not pushed into a second request.
        const oldest = queued[0].queuedAt ?? now;
        if (!force && oldest + BATCH_DEBOUNCE_MS > now) {
            this.refreshState();
            return;
        }

        const { generation } = this;
        const grouped = new Map<string, TranslationTask[]>();
        for (const task of queued) {
            const key = JSON.stringify([task.targetLang, task.dmPrompt, task.tone ?? "", task.glossary ?? "", task.target]);
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key)!.push(task);
        }
        const order = new Map(queued.map((task, index) => [task, index]));
        const batches = Array.from(grouped.values()).flatMap(tasks => batchTranslationTasks(tasks));
        batches.sort((a, b) => order.get(a[0])! - order.get(b[0])!);

        const capacity = new Map<Provider, number>();
        const selected: TranslationTask[][] = [];
        for (const batch of batches) {
            const { provider } = batch[0].target;
            const available = AI_REQUEST_CONCURRENCY - this.activeFor(provider) - (capacity.get(provider) ?? 0);
            if (available <= 0) continue;
            capacity.set(provider, (capacity.get(provider) ?? 0) + 1);
            selected.push(batch);
        }
        if (!selected.length) {
            this.refreshState();
            return;
        }

        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        for (const batch of selected) {
            for (const task of batch) {
                task.status = "PROCESSING";
            }
            const { provider } = batch[0].target;
            this.activeByProvider.set(provider, this.activeFor(provider) + 1);
        }
        for (const batch of selected) void this.runBatch(batch, generation);
        this.refreshState();
        this.schedule();
    }

    private async runBatch(batch: TranslationTask[], generation: number) {
        const { targetLang, dmPrompt, tone, glossary, target } = batch[0];
        const { provider } = target;
        const isLive = (task: TranslationTask) => this.registry.get(task.id) === task;
        const controller = new AbortController();
        let release: (() => void) | null = null;
        let onAbort: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
            if (generation !== this.generation) return;
            const live = batch.filter(isLive);
            if (!live.length) return;
            this.activeBatches.set(controller, new Set(live.map(task => task.id)));
            this.refreshState();

            release = await aiRequestLimiters[provider].acquire(controller.signal);
            if (!release || generation !== this.generation || !batch.some(isLive)) return;

            // The queue deadline covered the wait for a slot; from here on the request deadline applies.
            for (const task of batch) {
                task.started = true;
                const queueTimer = this.queueTimers.get(task.id);
                if (queueTimer) {
                    clearTimeout(queueTimer);
                    this.queueTimers.delete(task.id);
                }
            }
            // The deadline starts only now, when the request is actually being sent.
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort(new Error(TIMEOUT_MESSAGE));
            }, TRANSLATION_TIMEOUT_MS);
            const aborted = new Promise<never>((_, reject) => {
                onAbort = () => reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error(CANCEL_MESSAGE));
                controller.signal.addEventListener("abort", onAbort, { once: true });
            });
            const liveTasks = batch.filter(isLive);
            const messages = liveTasks.map(task => ({ id: task.id, text: task.text }));
            const context = buildConversationContext(this.channelId, liveTasks.map(t => t.messageId).filter(Boolean));
            const request = translateBatch({ target, messages, targetLang, customPrompt: dmPrompt, tone, glossary, context }, controller.signal);
            const results = await Promise.race([request, aborted]);
            if (generation !== this.generation) return;

            const resultMap = new Map(results.map(result => [result.id, result.text]));
            for (const task of batch) {
                if (!isLive(task)) continue;
                const text = resultMap.get(task.id) || "";
                task.resolve(text);
                if (!text) this.cancelSiblings(task, new Error("Translation returned no result"));
                // A completed request must not be aborted: that would notify its signal listeners twice.
                this.removeTask(task.id, undefined, false);
            }
        } catch (error) {
            if (generation !== this.generation) return;
            const failureError = timedOut ? new Error(TIMEOUT_MESSAGE) : error instanceof Error ? error : new Error(String(error));
            const live = batch.filter(isLive);
            if (!live.length && !timedOut) return;

            if (timedOut) {
                let failureState: ReturnType<typeof recordRequestFailure>;
                try {
                    failureState = recordRequestFailure(requestScope(target), failureError);
                } catch (backoffError) {
                    Logger.warn("Translate", "Failed to record a timeout in backoff", backoffError);
                }
                if (failureState) {
                    // Let the toast use the pause-aware cooldown and describe a paused request correctly.
                    Object.assign(failureError, { backoffUntil: failureState.until, backoffReason: failureState.reason });
                }
            }
            Logger.error("Translate", "AI batch translation error", failureError);
            for (const task of live) {
                if (!isLive(task)) continue;
                task.reject(failureError);
                this.cancelSiblings(task, failureError);
                this.removeTask(task.id, failureError);
            }
            try {
                reportTranslationError(provider, failureError);
            } catch (notificationError) {
                Logger.warn("Translate", "Failed to report translation error", notificationError);
            } finally {
                markErrorReported(failureError);
            }
        } finally {
            if (timer) clearTimeout(timer);
            if (onAbort) controller.signal.removeEventListener("abort", onAbort);
            this.activeBatches.delete(controller);
            release?.();
            const remaining = this.activeFor(provider) - 1;
            if (remaining > 0) this.activeByProvider.set(provider, remaining);
            else this.activeByProvider.delete(provider);
            this.refreshState();
            if (generation === this.generation) {
                // This batch may have freed a slot for work waiting behind it.
                this.dispatchQueued(false);
            }
            this.cleanupIfIdle();
        }
    }

    public flushNow() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.dispatchQueued(true);
    }

    private clearPendingTasks(error?: Error) {
        const tasks = Array.from(this.registry.values());
        this.registry.clear();
        for (const timer of this.queueTimers.values()) clearTimeout(timer);
        this.queueTimers.clear();
        tasks.forEach(task => error ? task.reject(error) : task.resolve(""));
    }

    public reset(error?: Error) {
        this.generation++;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        for (const controller of this.activeBatches.keys()) controller.abort(error ?? new Error(CANCEL_MESSAGE));
        this.activeBatches.clear();
        this.clearPendingTasks(error);
        this.state = "IDLE";
        if (aiWorkers.get(this.channelId) === this) aiWorkers.delete(this.channelId);
    }
}

export const aiWorkers = new Map<string, AiChannelWorker>();

export function resetAllWorkers() {
    aiWorkers.forEach(w => w.reset());
    aiWorkers.clear();
}
