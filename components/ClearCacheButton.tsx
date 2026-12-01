/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { useState } from "@webpack/common";

import { clearBackoff } from "../api/backoff";
import { settings } from "../settings";
import { Section } from "../shared/ui";
import { TranslationCache } from "../utils/cache";
import { showTranslationToast } from "../utils/toast";

export function ClearCacheButton() {
    const [count, setCount] = useState(() => TranslationCache.getInstance().getTotalCount());

    return (
        <Section title="Clear Cache" description="Clears all saved translation data from memory and storage.">
            <Button
                variant="dangerPrimary"
                onClick={() => {
                    TranslationCache.getInstance().clearAll();
                    clearBackoff();
                    settings.store._cacheVersion = (settings.store._cacheVersion || 0) + 1;
                    setCount(0);
                    showTranslationToast("All translation caches have been cleared.", "success");
                }}
            >
                Clear All Caches ({count})
            </Button>
        </Section>
    );
}
