/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Shared by komi-juru's plugins (AlwaysTranslate, ChatSummaries). Keep this file identical in both.

import "./ui.css";

import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Heading } from "@components/Heading";
import { DownArrow, RightArrow } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import { Clickable, showToast, TextInput, useEffect, useState } from "@webpack/common";
import type { ReactNode } from "react";

export const cl = classNameFactory("vc-komi-");

/** Discord's own toast. Without a variant it is a plain message. */
export function toast(text: string, variant?: "success" | "critical") {
    showToast({ text, variant });
}

/** A titled block in a settings page or modal, like Vencord's own settings. */
export function Section({ title, description, children }: { title: string; description?: ReactNode; children?: ReactNode; }) {
    return (
        <section className={cl("section")}>
            <Heading tag="h5" className={cl("section-title")}>{title}</Heading>
            {description && <Paragraph className={cl("section-description")}>{description}</Paragraph>}
            {children}
        </section>
    );
}

/**
 * A card that expands to show its content, looking like Vencord's ExpandableSection.
 * Unlike that one, the content is rendered in place, so inputs inside keep focus while typing.
 */
export function Expandable({ header, children, initialExpanded = false, onToggle }: {
    header: ReactNode;
    children: ReactNode;
    initialExpanded?: boolean;
    onToggle?(expanded: boolean): void;
}) {
    const [expanded, setExpanded] = useState(initialExpanded);
    const Icon = expanded ? DownArrow : RightArrow;
    const toggle = () => {
        setExpanded(!expanded);
        onToggle?.(!expanded);
    };

    return (
        <Card className={cl("expandable")} data-expanded={expanded}>
            <Clickable className={cl("expandable-header")} aria-expanded={expanded} onClick={toggle}>
                <span className={cl("expandable-title")}>{header}</span>
                <Icon className={cl("expandable-icon")} />
            </Clickable>
            {expanded && <div className={cl("expandable-content")}>{children}</div>}
        </Card>
    );
}

/** A small uppercase label above an input. */
export function FieldLabel({ children }: { children: ReactNode; }) {
    return <div className={cl("label")}>{children}</div>;
}

/** Two or more mutually exclusive choices shown as buttons, like a segmented control. */
export function ChoiceButtons<T extends string>({ value, options, onChange, disabled }: {
    value: T;
    options: { value: T; label: ReactNode; }[];
    onChange(value: T): void;
    disabled?: boolean;
}) {
    return (
        <div className={cl("row")} role="radiogroup">
            {options.map(option => (
                <Button key={option.value} size="small" role="radio" aria-checked={value === option.value}
                    variant={value === option.value ? "primary" : "secondary"}
                    onClick={() => onChange(option.value)} disabled={disabled}>
                    {option.label}
                </Button>
            ))}
        </div>
    );
}

type TestState = { state: "idle" | "testing" | "ok" | "error"; message?: string; };

/** API key input with Show/Hide and an optional Test button. The test result resets when `resetOn` changes. */
export function ApiKeyField({ value, onChange, onTest, resetOn }: {
    value: string;
    onChange(value: string): void;
    onTest?(key: string): Promise<unknown>;
    resetOn?: unknown;
}) {
    const [show, setShow] = useState(false);
    const [test, setTest] = useState<TestState>({ state: "idle" });

    useEffect(() => setTest({ state: "idle" }), [value, resetOn]);

    const runTest = async () => {
        setTest({ state: "testing" });
        try {
            await onTest!(value.trim());
            setTest({ state: "ok" });
        } catch (e) {
            setTest({ state: "error", message: (e as Error)?.message || "Invalid API key" });
        }
    };

    return (
        <div>
            <div className={cl("row")}>
                <div className={cl("grow")}>
                    <TextInput type={show ? "text" : "password"} value={value} placeholder="Enter API key..." onChange={onChange} />
                </div>
                <Button size="small" variant="secondary" onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</Button>
                {onTest && (
                    <Button size="small" disabled={!value || test.state === "testing"} onClick={runTest}
                        variant={test.state === "ok" ? "positive" : test.state === "error" ? "dangerPrimary" : "primary"}>
                        {test.state === "testing" ? "Testing..." : test.state === "ok" ? "Valid" : test.state === "error" ? "Failed" : "Test"}
                    </Button>
                )}
            </div>
            {test.state === "error" && <div className={cl("error")}>{test.message}</div>}
            {test.state === "ok" && <div className={cl("success")}>Key verified.</div>}
        </div>
    );
}
