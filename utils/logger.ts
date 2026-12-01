/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Logger as VencordLogger } from "@utils/Logger";

const logger = new VencordLogger("AlwaysTranslate");
const extra = (error: unknown) => error === undefined ? [] : [error];

/** Vencord's logger with a context tag in front of each message. */
export const Logger = {
    info(context: string, message: string, ...args: unknown[]) {
        logger.info(`[${context}] ${message}`, ...args);
    },
    warn(context: string, message: string, error?: unknown) {
        logger.warn(`[${context}] ${message}`, ...extra(error));
    },
    error(context: string, message: string, error?: unknown) {
        logger.error(`[${context}] ${message}`, ...extra(error));
    }
};
