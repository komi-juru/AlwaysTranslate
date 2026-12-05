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
import { DeepSeekIcon, GeminiIcon, OpenAIIcon } from "./Icons";

const HeaderBarIconNative = findComponentByCodeLazy(
    ".HEADER_BAR_BADGE_BOTTOM,",
    'position:"bottom"'
);

function TranslateIcon(props: SVGProps<SVGSVGElement>) {
    return (
        <svg aria-hidden="true" role="img" viewBox="0 0 24 24" width={18} height={18} fill="currentColor" {...props}>
            <path d="M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z" />
        </svg>
    );
}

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
                    <Menu.MenuItem id="bat-engine" label={`Automatic translation: ${isActive ? engineLabel(activeEngine) : "Off"}`}
                        subtext={!isChannelListed && translationMode !== "global" ? "Select an engine to enable." : "Off preserves channel settings."}>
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
                    <Menu.MenuItem id="bat-language" label={`Channel language: ${LANGUAGES.find(l => l.value === currentLanguage)?.label ?? currentLanguage}`}
                        subtext="Auto uses the latest message from another person.">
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
                <Menu.MenuGroup label="All channels — shared settings">
                    <Menu.MenuItem id="bat-scope" label={`Automatic scope: ${translationMode === "global" ? "All channels" : "Selected channels only"}`}>
                        {SCOPE_OPTIONS.map(opt => (
                            <Menu.MenuRadioItem key={opt.value} id={`bat-scope-${opt.value}`} group="bat-scope"
                                label={opt.label} checked={translationMode === opt.value} dontCloseOnActionIf={() => true}
                                action={() => { settings.store.translationMode = opt.value; }} />
                        ))}
                    </Menu.MenuItem>
                    <Menu.MenuCheckboxItem id="bat-outgoing" label="Translate my outgoing messages" checked={translateOutgoing}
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
