/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Settings } from "@api/Settings";
import { FavoriteButton, GithubButton, WebsiteButton } from "@components/settings/tabs/plugins/PluginModalButtons";
import { ReactDOM, useEffect, useRef, useState } from "@webpack/common";

// Vencord hides these buttons for user plugins, so render the same ones into the modal header ourselves.
export function PluginLinks({ pluginName, repo }: { pluginName: string; repo: string; }) {
    const anchor = useRef<HTMLSpanElement>(null);
    const [header, setHeader] = useState<Element | null>(null);
    const [favorite, setFavorite] = useState(() => !!Settings.plugins[pluginName]?.isFavorite);

    useEffect(() => {
        let observer: MutationObserver | undefined;
        const findTarget = () => (anchor.current?.closest('[role="dialog"]') ?? document).querySelector(".vc-plugin-modal-header");
        const attach = () => {
            const target = findTarget();
            if (!target) return false;
            if (!target.querySelector(".vc-settings-modal-links")) setHeader(target);
            return true;
        };
        if (attach()) return;
        // The modal header can appear after our effect runs; attach when it does instead of giving up.
        if (typeof MutationObserver !== "undefined") {
            observer = new MutationObserver(() => { if (attach()) observer?.disconnect(); });
            observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true });
        }
        return () => observer?.disconnect();
    }, []);

    const toggleFavorite = () => {
        const plugin = Settings.plugins[pluginName];
        if (!plugin) return;
        plugin.isFavorite = !favorite;
        setFavorite(!favorite);
    };

    return (
        <span ref={anchor} hidden>
            {header && ReactDOM.createPortal(
                <div className="vc-settings-modal-links">
                    <FavoriteButton isFavorite={favorite} onClick={toggleFavorite} />
                    <WebsiteButton text="View more info" href={`${repo}#readme`} />
                    <GithubButton text="View source code" href={repo} />
                </div>,
                header
            )}
        </span>
    );
}
