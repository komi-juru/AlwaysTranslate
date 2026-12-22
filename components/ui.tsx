/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { Button } from "@components/Button";
import { Card } from "@components/Card";
import { Heading } from "@components/Heading";
import { DownArrow, RightArrow } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { classNameFactory } from "@utils/css";
import { Clickable, TextInput, useEffect, useRef, useState } from "@webpack/common";
import type { KeyboardEvent, ReactNode } from "react";

export const cl = classNameFactory("bat-");
let nextExpandableId = 0;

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
    const [contentId] = useState(() => "bat-expandable-content-" + ++nextExpandableId);
    const Icon = expanded ? DownArrow : RightArrow;
    const toggle = () => {
        setExpanded(!expanded);
        onToggle?.(!expanded);
    };

    return (
        <Card className={cl("expandable")} data-expanded={expanded}>
            <Clickable className={cl("expandable-header")} aria-expanded={expanded} aria-controls={contentId} onClick={toggle}>
                <span className={cl("expandable-title")}>{header}</span>
                <Icon className={cl("expandable-icon")} />
            </Clickable>
            <div id={contentId} className={cl("expandable-content")} hidden={!expanded}>{children}</div>
        </Card>
    );
}

/** A small uppercase label above an input. */
export function FieldLabel({ children }: { children: ReactNode; }) {
    return <div className={cl("label")}>{children}</div>;
}

/** Two or more mutually exclusive choices shown as buttons, like a segmented control. */
export function ChoiceButtons<T extends string>({ value, options, onChange, disabled, label }: {
    value: T;
    options: { value: T; label: ReactNode; }[];
    onChange(value: T): void;
    disabled?: boolean;
    label?: string;
}) {
    const move = (event: KeyboardEvent<HTMLDivElement>, delta: number) => {
        if (disabled || !options.length) return;
        const current = Math.max(0, options.findIndex(option => option.value === value));
        const next = (current + delta + options.length) % options.length;
        const buttons = event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]');
        buttons[next]?.focus();
        onChange(options[next].value);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === "ArrowRight" || event.key === "ArrowDown") { event.preventDefault(); move(event, 1); }
        else if (event.key === "ArrowLeft" || event.key === "ArrowUp") { event.preventDefault(); move(event, -1); }
    };

    return (
        <div className={cl("row")} role="radiogroup" aria-label={label ?? "Options"} onKeyDown={onKeyDown}>
            {options.map((option, index) => (
                <Button key={option.value} size="small" role="radio" aria-checked={value === option.value}
                    tabIndex={value === option.value || (index === 0 && !options.some(o => o.value === value)) ? 0 : -1}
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
export function ApiKeyField({ value, onChange, onTest, resetOn, allowEmptyTest = false }: {
    value: string;
    onChange(value: string): void;
    onTest?(key: string): Promise<unknown>;
    resetOn?: unknown;
    allowEmptyTest?: boolean;
}) {
    const [show, setShow] = useState(false);
    const [test, setTest] = useState<TestState>({ state: "idle" });
    const testSequence = useRef(0);
    const mounted = useRef(true);

    // Ignore results that arrive after unmount, a later edit, or a newer test click.
    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; testSequence.current++; };
    }, []);
    useEffect(() => {
        testSequence.current++;
        setTest({ state: "idle" });
    }, [value, resetOn]);

    const runTest = async () => {
        if (!onTest) return;
        const key = value.trim();
        if ((!key && !allowEmptyTest) || test.state === "testing") return;
        const sequence = ++testSequence.current;
        setTest({ state: "testing" });
        try {
            await onTest(key);
            if (mounted.current && sequence === testSequence.current) setTest({ state: "ok" });
        } catch (e) {
            if (mounted.current && sequence === testSequence.current) setTest({ state: "error", message: (e as Error)?.message || "Invalid API key" });
        }
    };

    return (
        <div>
            <div className={cl("row")}>
                <div className={cl("grow")}>
                    <TextInput type={show ? "text" : "password"} value={value} placeholder={allowEmptyTest ? "Optional for localhost..." : "Enter API key..."} onChange={onChange} />
                </div>
                <Button size="small" variant="secondary" onClick={() => setShow(!show)}>{show ? "Hide" : "Show"}</Button>
                {onTest && (
                    <Button size="small" disabled={(!value.trim() && !allowEmptyTest) || test.state === "testing"} onClick={runTest}
                        variant={test.state === "ok" ? "positive" : test.state === "error" ? "dangerPrimary" : "primary"}>
                        {test.state === "testing" ? "Testing..." : test.state === "ok" ? "Valid" : test.state === "error" ? "Failed" : "Test"}
                    </Button>
                )}
            </div>
            {test.state === "error" && <div className={cl("error")} role="status" aria-live="polite">{test.message}</div>}
            {test.state === "ok" && <div className={cl("success")} role="status" aria-live="polite">{allowEmptyTest && !value.trim() ? "Endpoint verified." : "Key verified."}</div>}
        </div>
    );
}
