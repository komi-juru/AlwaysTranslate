/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { showToast } from "@webpack/common";

/** Discord's own toast. Without a variant it is a plain message. */
export function toast(text: string, variant?: "success" | "critical") {
    showToast({ text, variant });
}
