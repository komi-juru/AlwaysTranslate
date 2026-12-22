/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";

import { settings } from "../settings";
import { cl, Expandable } from "./ui";

function GlossaryContent() {
    const { glossary = "" } = settings.use(["glossary"]);
    return (
        <textarea
            className="bat-textarea"
            rows={4}
            value={glossary}
            placeholder={"source = target"}
            onChange={e => { settings.store.glossary = e.currentTarget.value; }}
            aria-label="Glossary"
        />
    );
}

export const GlossaryEditor = ErrorBoundary.wrap(function GlossaryEditor() {
    const { glossary = "" } = settings.use(["glossary"]);
    const count = glossary.split(/\r?\n/).filter(line => line.trim()).length;
    return (
        <Expandable header={<>Glossary {count > 0 && <span className={cl("muted")}>· {Math.min(count, 50)}</span>}</>}>
            <GlossaryContent />
        </Expandable>
    );
}, { noop: true });
