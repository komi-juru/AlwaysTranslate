/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { plugins } from "@api/PluginManager";
import ErrorBoundary from "@components/ErrorBoundary";
import { openPluginModal } from "@components/settings";
import { findComponentByCodeLazy } from "@webpack";
import { Menu, Popout, SelectedChannelStore, useRef, useStateFromStores } from "@webpack/common";
import type { ComponentType, SVGProps } from "react";

import { type Provider, providerOf } from "../api/providers";
import { CHANNEL_ENGINE_OPTIONS, GLOBAL_ENGINE_OPTIONS, LANGUAGES } from "../constants";
import { addChannel, effectiveEngine, settings, updateChannel } from "../settings";
import { DeepSeekIcon, GeminiIcon, OpenAIIcon, TranslateIcon } from "./Icons";

const HeaderBarIconNative = findComponentByCodeLazy(
    ".HEADER_BAR_BADGE_BOTTOM,",
    'position:"bottom"'
);

const SCOPE_OPTIONS = [
    { label: "All channels", value: "global" },
    { label: "Selected channels only", value: "whitelist" },
] as const;

const PROVIDER_ICONS: Record<Provider, ComponentType<SVGProps<SVGSVGElement>>> = { gemini: GeminiIcon, deepseek: DeepSeekIcon, openai: OpenAIIcon };

/** The active engine's logo, or the generic translate icon when translation is off here. */
function EngineIcon({ engine }: { engine: string | null; }) {
    const provider = providerOf(engine ?? undefined);
    const Icon = provider ? PROVIDER_ICONS[provider] : TranslateIcon;
    return <Icon />;
}

export const TranslateHeaderButton = ErrorBoundary.wrap(function TranslateHeaderButton() {
    const buttonRef = useRef(null);

    // Reactively update when channel changes
    const channelId = useStateFromStores([SelectedChannelStore], () => SelectedChannelStore.getChannelId());

    // Reactively update when settings change
    const {
        channelList = [],
        translationEngine = "gemini",
        translateOutgoing = false,
        hideOriginal = false,
        translationMode = "global"
    } = settings.use(["channelList", "translationEngine", "translateOutgoing", "hideOriginal", "translationMode"]);

    const channelConfig = channelList.find(c => c.id === channelId);
    const isChannelListed = !!channelConfig;
    const activeEngine = effectiveEngine(channelConfig);
    const isActive = activeEngine !== "disable" && (translationMode === "global" || isChannelListed);

    const iconEngine = isActive ? activeEngine : null;

    const renderMenu = (closePopout: () => void) => {
        if (!channelId) return null;
        const engineLabel = (value: string) => value === "disable" ? "Off" : GLOBAL_ENGINE_OPTIONS.find(o => o.value === value)?.label ?? value;
        const currentEngine = channelConfig?.engine || "default";
        const currentLanguage = channelConfig?.lang || "auto";
        return (
            <Menu.Menu navId="bat-translate-menu" onClose={closePopout} aria-label="AlwaysTranslate settings">
                <Menu.MenuGroup label="This channel">
                    <Menu.MenuItem id="bat-engine" label={`Automatic translation: ${isActive ? engineLabel(activeEngine) : "Off"}`}>
                        {CHANNEL_ENGINE_OPTIONS.map(opt => (
                            <Menu.MenuRadioItem key={opt.value} id={`bat-engine-${opt.value}`} group="bat-auto-engine"
                                label={opt.value === "default" ? `Follow default (${engineLabel(translationEngine)})` : engineLabel(opt.value)}
                                checked={!isChannelListed && translationMode !== "global" ? opt.value === "disable" : currentEngine === opt.value}
                                dontCloseOnActionIf={() => true}
                                action={() => {
                                    addChannel(channelId, "auto");
                                    updateChannel(channelId, { engine: opt.value === "default" ? undefined : opt.value });
                                }} />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuItem id="bat-language" label={`Channel language: ${LANGUAGES.find(l => l.value === currentLanguage)?.label ?? currentLanguage}`}>
                        {LANGUAGES.map(lang => (
                            <Menu.MenuRadioItem key={lang.value} id={`bat-language-${lang.value}`} group="bat-channel-language"
                                label={lang.label} checked={currentLanguage === lang.value} dontCloseOnActionIf={() => true}
                                action={() => {
                                    const exists = settings.store.channelList.some(c => c.id === channelId);
                                    addChannel(channelId, lang.value);
                                    // Keep excluded channels off when saving a language.
                                    updateChannel(channelId, { lang: lang.value,
                                        ...(!exists && settings.store.translationMode !== "global" ? { engine: "disable" } : {}) });
                                }} />
                        ))}
                    </Menu.MenuItem>
                </Menu.MenuGroup>
                <Menu.MenuSeparator />
                <Menu.MenuGroup label="All channels">
                    <Menu.MenuItem id="bat-scope" label={`Scope: ${translationMode === "global" ? "All channels" : "Selected channels only"}`}>
                        {SCOPE_OPTIONS.map(opt => (
                            <Menu.MenuRadioItem key={opt.value} id={`bat-scope-${opt.value}`} group="bat-scope"
                                label={opt.label} checked={translationMode === opt.value} dontCloseOnActionIf={() => true}
                                action={() => { settings.store.translationMode = opt.value; }} />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuCheckboxItem id="bat-outgoing" label="Translate outgoing messages" checked={translateOutgoing}
                        dontCloseOnActionIf={() => true} action={() => { settings.store.translateOutgoing = !settings.store.translateOutgoing; }} />
                    <Menu.MenuCheckboxItem id="bat-hide-original" label="Hide original messages" checked={hideOriginal}
                        dontCloseOnActionIf={() => true} action={() => { settings.store.hideOriginal = !settings.store.hideOriginal; }} />
                </Menu.MenuGroup>
                <Menu.MenuSeparator />
                <Menu.MenuItem id="bat-open-settings" label="Open full settings" action={() => {
                    closePopout();
                    openPluginModal(plugins.AlwaysTranslate);
                }} />
            </Menu.Menu>
        );
    };
    return (
        <Popout
            position="bottom"
            align="right"
            animation={Popout.Animation.NONE}
            targetElementRef={buttonRef}
            renderPopout={({ closePopout }) => renderMenu(closePopout)}
            // Same as Discord's own header popouts: clicks outside only close the menu.
            {...{ clickTrap: true }}
        >
            {(popoutProps, { isShown }) => (
                <HeaderBarIconNative
                    {...popoutProps}
                    ref={buttonRef}
                    tooltip={isShown ? null : "AlwaysTranslate"}
                    icon={() => <EngineIcon engine={iconEngine} />}
                    selected={isShown}
                />
            )}
        </Popout>
    );
}, { noop: true });
