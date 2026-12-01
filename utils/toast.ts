/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { toast } from "../components/ui";

export function showTranslationToast(text: string, variant: "critical" | "success" = "critical") {
    toast(text, variant);
}
