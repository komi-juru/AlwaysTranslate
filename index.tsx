/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./styles.css";

import { addMessageAccessory, removeMessageAccessory } from "@api/MessageAccessories";
import { Divider } from "@components/Divider";
import { Heading as FormTitle } from "@components/Heading";
import definePlugin from "@utils/types";

import { loadDailyLocks } from "./api/backoff";
import { handleOutgoingTranslation, resetOutgoingTranslations } from "./api/outgoing";
import { isNativeAvailable } from "./api/platform";
import { resetAllWorkers } from "./api/worker";
import { ApiKeysManager } from "./components/ApiKeyInput";
import { ChannelManager } from "./components/ChannelManager";
import { ClearCacheButton } from "./components/ClearCacheButton";
import { ColorPickerInput } from "./components/ColorPickerInput";
import { GlossaryEditor } from "./components/GlossaryEditor";
import { TranslateHeaderButton } from "./components/HeaderBarIcon";
import { PluginLinks } from "./components/PluginLinks";
import { TranslationAccessory } from "./components/TranslationAccessory";
import { MESSAGE_VISIBILITY_REFRESH_EVENT, restoreAllMessageVisibility } from "./hooks/useMessageVisibility";
import { normalizeTranslationEngines, settings } from "./settings";
import { TranslationCache } from "./utils/cache";
import { Logger } from "./utils/logger";
import { toast } from "./utils/toast";


const SettingsHeader = ({ title }: { title: string }) => (
    <>
        <Divider style={{ marginTop: 24, marginBottom: 16 }} />
        <FormTitle tag="h2">{title}</FormTitle>
    </>
);

// Wire up dynamic COMPONENT settings (avoids circular imports)
settings.def.ui_githubLink.component = () => <PluginLinks pluginName="AlwaysTranslate" repo="https://github.com/komi-juru/AlwaysTranslate" />;
settings.def.header_translation.component = () => <SettingsHeader title="Translation" />;
settings.def.header_management.component = () => <SettingsHeader title="Channels & Outgoing Messages" />;
settings.def.header_design.component = () => <SettingsHeader title="Appearance" />;
settings.def.channelManager.component = ChannelManager;
settings.def.ui_glossary.component = () => <GlossaryEditor />;
settings.def.ui_apiKeys.component = () => <ApiKeysManager />;


settings.def.ui_translationColor.component = ColorPickerInput;
settings.def.ui_clearCache.component = ClearCacheButton;

export let pluginStarted = false;

let lifecycleGeneration = 0;

export default definePlugin({
    name: "AlwaysTranslate",
    description: "Real-time AI translation.",
    authors: [{ name: "komi-juru", id: 682762388143210549n }],
    github: "https://github.com/komi-juru/AlwaysTranslate",
    settings,

    async start() {
        const generation = ++lifecycleGeneration;
        document.body.classList.remove("bat-disabled");
        resetAllWorkers();
        if (!isNativeAvailable()) {
            pluginStarted = false;
            try {
                toast("AlwaysTranslate requires the Discord desktop app (Vencord native).", "critical");
            } catch { }
            return;
        }
        normalizeTranslationEngines();
        await Promise.all([TranslationCache.getInstance().init(), loadDailyLocks()]);
        if (generation !== lifecycleGeneration) return;
        pluginStarted = true;
        addMessageAccessory("AlwaysTranslate", props => <TranslationAccessory message={props.message} />, 0);
        window.dispatchEvent(new Event(MESSAGE_VISIBILITY_REFRESH_EVENT));
    },

    async stop() {
        lifecycleGeneration++;
        resetOutgoingTranslations();
        pluginStarted = false;
        resetAllWorkers();
        removeMessageAccessory("AlwaysTranslate");
        restoreAllMessageVisibility();
        // Existing accessories stay mounted until Discord re-renders them. Hide them with CSS rather than
        // removing React-owned nodes, which could make React's next unmount fail.
        document.body.classList.add("bat-disabled");
        try {
            await TranslationCache.getInstance().flush();
        } catch (error) {
            Logger.warn("AlwaysTranslate", "Failed to flush the translation cache while stopping", error);
        }
    },

    patches: [
        {
            find: '?"BACK_FORWARD_NAVIGATION":',
            replacement: {
                match: /(trailing:.{0,50}?\i\.Fragment,\{children:\[)/,
                replace: "$1$self.renderTranslateButton(),",
            },
        },
    ],

    // TranslateHeaderButton is wrapped in an ErrorBoundary.
    renderTranslateButton() {
        return isNativeAvailable() ? <TranslateHeaderButton /> : null;
    },

    async onBeforeMessageSend(channelId, message) {
        if (!pluginStarted) return;
        const generation = lifecycleGeneration;
        return handleOutgoingTranslation(channelId, message, () => pluginStarted && generation === lifecycleGeneration);
    },
});
