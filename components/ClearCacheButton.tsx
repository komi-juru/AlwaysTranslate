/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { useEffect, useState } from "@webpack/common";

import { clearBackoff } from "../api/backoff";
import { settings } from "../settings";
import { TranslationCache } from "../utils/cache";
import { Logger } from "../utils/logger";
import { toast } from "../utils/toast";
import { Section } from "./ui";

export function ClearCacheButton() {
    const cache = TranslationCache.getInstance();
    const [count, setCount] = useState(() => cache.getTotalCount());
    const [clearing, setClearing] = useState(false);

    useEffect(() => {
        setCount(cache.getTotalCount());
        return cache.subscribe(() => setCount(cache.getTotalCount()));
    }, [cache]);

    const clear = async () => {
        if (clearing) return;
        setClearing(true);
        let notify: (text: string, variant?: "success" | "critical") => void = () => { };
        try {
            notify = (text, variant) => {
                try { toast(text, variant); } catch (error) { Logger.warn("Cache", "Failed to show a clear-cache notification", error); }
            };
            // clearAll removes memory immediately and resolves only after the empty snapshot has been written.
            const saved = cache.clearAll();
            clearBackoff();
            settings.store._cacheVersion = (settings.store._cacheVersion || 0) + 1;
            setCount(cache.getTotalCount());
            if (!(await saved)) {
                notify("Translation memory was cleared, but saving the empty cache failed. Try Clear All again in a moment.", "critical");
                return;
            }
            notify("All translation caches have been cleared.", "success");
        } catch (error) {
            Logger.warn("Cache", "Failed to clear the translation cache", error);
            notify("Couldn't clear the translation caches. Please try again.", "critical");
        } finally {
            setClearing(false);
        }
    };

    return (
        <Section title="Clear Cache">
            <Button
                variant="dangerPrimary"
                disabled={clearing}
                onClick={clear}
            >
                {clearing ? "Clearing..." : `Clear All Caches (${count})`}
            </Button>
        </Section>
    );
}
