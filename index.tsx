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
import { resetAllWorkers } from "./api/worker";
import { ApiKeysManager } from "./components/ApiKeyInput";
import { ChannelManager } from "./components/ChannelManager";
import { ClearCacheButton } from "./components/ClearCacheButton";
import { ColorPickerInput } from "./components/ColorPickerInput";
import { TranslateHeaderButton } from "./components/HeaderBarIcon";
import { PluginLinks } from "./components/PluginLinks";
import { TranslationAccessory } from "./components/TranslationAccessory";
import { normalizeTranslationEngines, settings } from "./settings";
import { TranslationCache } from "./utils/cache";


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
        resetAllWorkers();
        normalizeTranslationEngines();
        await Promise.all([TranslationCache.getInstance().init(), loadDailyLocks()]);
        if (generation !== lifecycleGeneration) return;
        pluginStarted = true;
        addMessageAccessory("AlwaysTranslate", props => <TranslationAccessory message={props.message} />, 0);
    },

    stop() {
        lifecycleGeneration++;
        resetOutgoingTranslations();
        pluginStarted = false;
        TranslationCache.getInstance().flush();
        resetAllWorkers();
        removeMessageAccessory("AlwaysTranslate");

        // Messages already on screen keep their accessory until Discord re-renders them,
        // so show hidden originals and remove translations right away.
        document.querySelectorAll<HTMLElement>('[id^="message-content-"]').forEach(el => { el.style.display = ""; });
        document.querySelectorAll(".bat-translation").forEach(el => el.remove());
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
        return <TranslateHeaderButton />;
    },

    async onBeforeMessageSend(channelId, message) {
        if (!pluginStarted) return;
        const generation = lifecycleGeneration;
        return handleOutgoingTranslation(channelId, message, () => pluginStarted && generation === lifecycleGeneration);
    },
});
