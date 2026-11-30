/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { BATCH_DEBOUNCE_MS } from "../constants";
import { batchTranslationTasks } from "../utils/batching";
import { Logger } from "../utils/logger";
import { translateBatchWithChat } from "./chat";
import { TRANSLATION_TIMEOUT_MS } from "./errors";
import { translateBatchWithGemini } from "./gemini";
import { reportTranslationError, showApiToast } from "./notify";
import { providerOf } from "./providers";
import { AI_REQUEST_CONCURRENCY, aiRequestLimiters } from "./requestLimiter";

function limitTask(task: TranslationTask, expire: () => void, fail: (error: Error) => void) {
    const { resolve, reject } = task;
    let settled = false;
    const timer = setTimeout(() => {
        if (settled) return;
        task.reject!(new Error("Translation timed out (60s)"));
        expire();
        showApiToast(task.engine, "Translation timed out (60s)");
    }, TRANSLATION_TIMEOUT_MS);
    task.resolve = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
        if (!result) fail(new Error("Translation returned no result"));
    };
    task.reject = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (reject) reject(error);
        else resolve("");
        fail(error);
    };
}

export interface TranslationTask {
    id: string;
    groupId?: string;
    messageId: string;
    channelId: string;
    text: string;
    resolve: (res: string) => void;
    reject?: (error: Error) => void;
    targetLang: string;
    apiKey: string;
    engine: string;
    dmPrompt: string;
    status?: "QUEUED" | "PROCESSING";
    queuedAt?: number;
    model?: string;
    endpoint?: string;
}

export type WorkerState = "IDLE" | "ACCUMULATING" | "PROCESSING";

export class AiChannelWorker {
    public channelId: string;
    public registry = new Map<string, TranslationTask>();
    public state: WorkerState = "IDLE";
    private timer: NodeJS.Timeout | null = null;
    private activeBatches = new Map<AbortController, Set<string>>();
    private generation = 0;

    constructor(channelId: string) {
        this.channelId = channelId;
    }

    public getQueuedCount() {
        let count = 0;
        for (const t of this.registry.values()) {
            if (t.status === "QUEUED" || !t.status) count++;
        }
        return count;
    }

    public enqueue(task: TranslationTask) {
        limitTask(task, () => {
            this.removeTask(task.id);
            if (this.registry.size === 0) this.reset();
        }, error => this.cancelSiblings(task, error));
        task.status = "QUEUED";
        task.queuedAt = Date.now();
        this.registry.set(task.id, task);
        this.schedule();
    }

    private removeTask(id: string) {
        this.registry.delete(id);
        for (const [controller, ids] of this.activeBatches) {
            if (ids.delete(id) && ids.size === 0) controller.abort();
        }
    }

    private cancelSiblings(task: TranslationTask, error: Error) {
        if (!task.groupId || this.registry.get(task.id) !== task) return;
        const siblings = Array.from(this.registry.values()).filter(other => other !== task && other.groupId === task.groupId);
        // Remove all siblings first so their rejection cannot recursively cancel the group.
        for (const sibling of siblings) this.removeTask(sibling.id);
        for (const sibling of siblings) sibling.reject!(error);
    }

    private schedule() {
        if (this.registry.size === 0) {
            if (this.timer) clearTimeout(this.timer);
            this.timer = null;
            this.state = "IDLE";
            if (aiWorkers.get(this.channelId) === this) aiWorkers.delete(this.channelId);
            return;
        }
        // A fixed window from the oldest queued message: later messages join the batch without delaying it.
        if (this.state === "PROCESSING" || this.timer) return;
        let oldest = Infinity;
        for (const task of this.registry.values()) {
            if (task.status === "QUEUED") oldest = Math.min(oldest, task.queuedAt ?? Date.now());
        }
        if (oldest === Infinity) return;
        this.state = "ACCUMULATING";
        // Work that already waited while a request was running is not delayed again.
        const delay = oldest + BATCH_DEBOUNCE_MS - Date.now();
        if (delay <= 0) {
            void this.process();
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.process();
        }, delay);
    }

    private async process() {
        if (this.registry.size === 0 || this.state === "PROCESSING") return;
        const { generation } = this;
        const currentTasks = Array.from(this.registry.values()).filter(task => task.status === "QUEUED");
        if (!currentTasks.length) return;
        currentTasks.forEach(task => { task.status = "PROCESSING"; });
        this.state = "PROCESSING";

        const grouped = new Map<string, TranslationTask[]>();
        for (const task of currentTasks) {
            const key = JSON.stringify([task.targetLang, task.apiKey, task.engine, task.dmPrompt, task.model, task.endpoint]);
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key)!.push(task);
        }
        const order = new Map(currentTasks.map((task, index) => [task, index]));
        const batches = Array.from(grouped.values()).flatMap(tasks => batchTranslationTasks(tasks));
        batches.sort((a, b) => order.get(a[0])! - order.get(b[0])!);
        // One queue per provider, so a slow or rate-limited provider never blocks another.
        const queues = (["gemini", "deepseek", "openai"] as const)
            .map(provider => batches.filter(batch => (providerOf(batch[0].engine) ?? "gemini") === provider));
        await Promise.all(queues.flatMap(queue => {
            let next = 0;
            const consume = async () => {
                while (next < queue.length && generation === this.generation) {
                    await this.processBatch(queue[next++], generation);
                }
            };
            return Array.from({ length: Math.min(queue.length, AI_REQUEST_CONCURRENCY) }, consume);
        }));
        if (generation !== this.generation) return;

        this.state = "IDLE";
        this.schedule();
    }

    private async processBatch(batch: TranslationTask[], generation: number) {
        const isLive = (task: TranslationTask) => this.registry.get(task.id) === task;
        if (generation !== this.generation || !batch.some(isLive)) return;
        const { targetLang, apiKey, engine, dmPrompt, model, endpoint } = batch[0];
        const controller = new AbortController();
        this.activeBatches.set(controller, new Set(batch.filter(isLive).map(task => task.id)));
        const provider = providerOf(engine) ?? "gemini";
        const limiter = aiRequestLimiters[provider];
        let release: (() => void) | null = null;
        let onAbort: (() => void) | undefined;
        try {
            release = await limiter.acquire(controller.signal);
            if (!release || generation !== this.generation || !batch.some(isLive)) return;
            const aborted = new Promise<never>((_, reject) => {
                onAbort = () => reject(new Error("Translation timed out or cancelled"));
                controller.signal.addEventListener("abort", onAbort, { once: true });
            });
            const messages = batch.filter(isLive).map(task => ({ id: task.id, text: task.text }));
            const request = provider === "gemini"
                ? translateBatchWithGemini(this.channelId, messages, targetLang, apiKey, dmPrompt, model!, controller.signal)
                : translateBatchWithChat(this.channelId, messages, targetLang, apiKey, dmPrompt, model!, controller.signal, endpoint, provider);
            const results = await Promise.race([request, aborted]);
            if (generation !== this.generation) return;
            const resultMap = new Map(results.map(result => [result.id, result.text]));
            for (const task of batch.filter(isLive)) {
                task.resolve(resultMap.get(task.id) || "");
                this.registry.delete(task.id);
            }
        } catch (error) {
            if (generation !== this.generation || !batch.some(isLive)) return;
            const reason = error instanceof Error ? error.message : String(error);
            Logger.error("Translate", "AI batch translation error", error);
            for (const task of batch.filter(isLive)) {
                task.reject!(new Error(reason));
                this.registry.delete(task.id);
            }
            try {
                reportTranslationError(provider, error);
            } catch (notificationError) {
                Logger.warn("Translate", "Failed to report translation error", notificationError);
            }
        } finally {
            if (onAbort) controller.signal.removeEventListener("abort", onAbort);
            this.activeBatches.delete(controller);
            release?.();
        }
    }

    public flushNow() {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.getQueuedCount() > 0 && this.state !== "PROCESSING") {
            this.process();
        }
    }

    private clearPendingTasks(error?: Error) {
        const tasks = Array.from(this.registry.values());
        this.registry.clear();
        tasks.forEach(t => error && t.reject ? t.reject(error) : t.resolve(""));
    }

    public reset(error?: Error) {
        this.generation++;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        for (const controller of this.activeBatches.keys()) controller.abort();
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
