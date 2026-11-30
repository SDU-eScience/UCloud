import * as React from "react";
import {useEffect} from "react";
import ReactModal from "react-modal";
import {injectStyle} from "@/Unstyled";
import {CardClass} from "@/ui-components/Card";
import * as Heading from "@/ui-components/Heading";
import {IconButton} from "@/ui-components/IconButton";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {isLikelyMac} from "@/UtilityFunctions";

export type TerminalModifier = "mod" | "ctrl" | "alt" | "shift";

function modifierLabel(modifier: TerminalModifier, isMac: boolean): string {
    switch (modifier) {
        case "mod": return isMac ? "⌘" : "Ctrl";
        case "ctrl": return isMac ? "⌃" : "Ctrl";
        case "alt": return isMac ? "⌥" : "Alt";
        case "shift": return isMac ? "⇧" : "Shift";
    }
}

export function formatTerminalShortcut(modifiers: TerminalModifier[], key: string): string {
    const labels = modifiers.map(m => modifierLabel(m, isLikelyMac));
    if (isLikelyMac) {
        return `${labels.join("")}${key}`;
    }
    return [...labels, key].join("+");
}

type BindingPart =
    | {kind: "combo"; modifiers?: TerminalModifier[]; keys: string[]}
    | {kind: "keys"; keys: string[]}
    | {kind: "text"; text: string};

interface ShortcutRow {
    action: string;
    primary: BindingPart[];
    alternatives?: BindingPart[][];
}

interface ShortcutGroup {
    title: string;
    rows: ShortcutRow[];
}

const ARROW_KEYS = ["←", "↑", "↓", "→"];
const VIM_KEYS = ["H", "J", "K", "L"];

function buildShortcutGroups(isMac: boolean): ShortcutGroup[] {
    const copyMods: TerminalModifier[] = isMac ? ["mod"] : ["ctrl", "shift"];

    return [
        {
            title: "Panes",
            rows: [
                {
                    action: "Split pane in direction",
                    primary: [
                        {kind: "combo", modifiers: ["ctrl", "shift"], keys: ARROW_KEYS},
                    ],
                    alternatives: [
                        [{kind: "combo", modifiers: ["ctrl", "shift"], keys: VIM_KEYS}],
                        [
                            {kind: "combo", modifiers: ["mod", "alt"], keys: ["D"]},
                            {kind: "text", text: "right,"},
                            {kind: "combo", modifiers: ["mod", "alt", "shift"], keys: ["D"]},
                            {kind: "text", text: "down"},
                        ],
                    ],
                },
                {
                    action: "Move focus between panes",
                    primary: [
                        {kind: "combo", modifiers: ["alt", "shift"], keys: ARROW_KEYS},
                    ],
                    alternatives: [
                        [{kind: "combo", modifiers: ["alt", "shift"], keys: VIM_KEYS}],
                    ],
                },
                {
                    action: "Resize focused pane",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt", "shift"], keys: ARROW_KEYS},
                    ],
                    alternatives: [
                        [{kind: "combo", modifiers: ["mod", "alt", "shift"], keys: VIM_KEYS}],
                        [{kind: "text", text: "Drag divider"}],
                    ],
                },
                {
                    action: "Reset split ratio to 50/50",
                    primary: [
                        {kind: "text", text: "Double-click divider"},
                    ],
                },
                {
                    action: "Maximize / restore focused pane",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["Enter"]},
                    ],
                },
                {
                    action: "Close focused pane",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["W"]},
                    ],
                },
                {
                    action: "Rename focused pane",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt", "shift"], keys: ["R"]},
                    ],
                    alternatives: [
                        [{kind: "text", text: "Double-click pane title"}],
                    ],
                },
            ],
        },
        {
            title: "Tabs",
            rows: [
                {
                    action: "New tab",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["T"]},
                    ],
                    alternatives: [
                        [{kind: "combo", modifiers: ["mod", "alt"], keys: ["="]}],
                    ],
                },
                {
                    action: "Previous / next tab",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["PgUp", "PgDn"]},
                    ],
                    alternatives: isMac
                        ? [
                            [{kind: "combo", modifiers: ["mod", "alt"], keys: ["[", "]"]}],
                            [{kind: "combo", modifiers: ["alt", "shift"], keys: ["PgUp", "PgDn"]}],
                        ]
                        : [
                            [{kind: "combo", modifiers: ["alt", "shift"], keys: ["PgUp", "PgDn"]}],
                        ],
                },
                {
                    action: "Close entire tab",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt", "shift"], keys: ["W"]},
                    ],
                    alternatives: [
                        [{kind: "text", text: "Middle-click tab"}],
                    ],
                },
                {
                    action: "Rename active tab",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["R"]},
                    ],
                    alternatives: [
                        [{kind: "text", text: "Tab context menu"}],
                    ],
                },
            ],
        },
        {
            title: "Sessions",
            rows: [
                {
                    action: "Open session switcher",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["S"]},
                    ],
                    alternatives: [
                        [{kind: "text", text: "Click session bar"}],
                    ],
                },
                {
                    action: "Show keyboard shortcuts",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["/"]},
                    ],
                    alternatives: [
                        [{kind: "text", text: "Click ? in top bar"}],
                    ],
                },
            ],
        },
        {
            title: "Terminal",
            rows: [
                {
                    action: "Search scrollback",
                    primary: [
                        {kind: "combo", modifiers: ["mod", "alt"], keys: ["F"]},
                    ],
                    alternatives: [
                        [{kind: "combo", modifiers: isMac ? ["mod"] : ["ctrl", "shift"], keys: ["F"]}],
                    ],
                },
                {
                    action: "Copy / paste",
                    primary: [
                        {kind: "combo", modifiers: copyMods, keys: ["C"]},
                        {kind: "text", text: "/"},
                        {kind: "combo", modifiers: copyMods, keys: ["V"]},
                    ],
                },
                {
                    action: "Font size zoom in / out / reset",
                    primary: [
                        {kind: "combo", modifiers: ["mod"], keys: ["+"]},
                        {kind: "combo", modifiers: ["mod"], keys: ["-"]},
                        {kind: "combo", modifiers: ["mod"], keys: ["0"]},
                    ],
                },
            ],
        },
    ];
}

function BindingParts({parts, isMac}: {parts: BindingPart[]; isMac: boolean}): React.ReactNode {
    return <>
        {parts.map((part, idx) => {
            if (part.kind === "text") {
                return <span key={idx} className="shortcut-text">{part.text}</span>;
            }
            if (part.kind === "keys") {
                return <span key={idx} className="shortcut-keys">
                    {part.keys.map(k => <span key={k} className={ShortcutClass}>{k}</span>)}
                </span>;
            }
            const mods = (part.modifiers ?? []).map(m => modifierLabel(m, isMac));
            const multiKey = part.keys.length > 1;
            return <span key={idx} className="shortcut-chord">
                {mods.length > 0 ? <span className="shortcut-keys">
                    {mods.map((m, i) => <span key={`${m}-${i}`} className={ShortcutClass}>{m}</span>)}
                </span> : null}
                {mods.length > 0 && multiKey ? <span className="shortcut-plus">+</span> : null}
                <span className="shortcut-keys">
                    {part.keys.map(k => <span key={k} className={ShortcutClass}>{k}</span>)}
                </span>
            </span>;
        })}
    </>;
}

const shortcutsModalStyle: ReactModal.Styles = {
    content: {
        borderRadius: "6px",
        width: "min(920px, calc(100vw - 24px))",
        maxHeight: "calc(100vh - 48px)",
        position: "fixed",
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
        outline: "none",
        padding: 0,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
    },
    overlay: {
        backgroundColor: "var(--modalShadow)",
        zIndex: 101,
    },
};

export function TerminalShortcutsModal({
    open,
    onClose,
}: {
    open: boolean;
    onClose: () => void;
}): React.ReactNode {
    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [open, onClose]);

    const groups = buildShortcutGroups(isLikelyMac);

    return <ReactModal
        isOpen={open}
        onRequestClose={onClose}
        shouldCloseOnEsc
        shouldCloseOnOverlayClick
        ariaHideApp={false}
        contentLabel="Keyboard shortcuts"
        className={CardClass}
        style={shortcutsModalStyle}
    >
        <div className={ShortcutsModalClass}>
            <div className="shortcuts-header">
                <Heading.h3>Keyboard shortcuts</Heading.h3>
                <IconButton icon="heroXMark" tooltip="Close" onClick={onClose} />
            </div>
            <div className="shortcuts-body">
                {groups.map(group => <section key={group.title} className="shortcut-section">
                    <Heading.h5 className="shortcut-section-title">{group.title}</Heading.h5>
                    <div className="shortcut-list">
                        {group.rows.map(row => <div key={row.action} className="shortcut-row">
                            <span className="shortcut-action">{row.action}</span>
                            <div className="shortcut-primary">
                                <div className="shortcut-line">
                                    <BindingParts parts={row.primary} isMac={isLikelyMac} />
                                </div>
                            </div>
                            <div className="shortcut-alternatives">
                                {row.alternatives?.map((alt, idx) => <div key={idx} className="shortcut-line">
                                    <BindingParts parts={alt} isMac={isLikelyMac} />
                                </div>)}
                            </div>
                        </div>)}
                    </div>
                </section>)}
            </div>
        </div>
    </ReactModal>;
}

const ShortcutsModalClass = injectStyle("terminal-shortcuts-modal", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        min-height: 0;
        height: 100%;
        font-family: var(--sansSerif);
        color: var(--textPrimary);
    }

    ${k} .shortcuts-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 20px 24px 12px;
        flex-shrink: 0;
    }

    ${k} .shortcuts-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 4px 24px 20px;
        display: flex;
        flex-direction: column;
        gap: 20px;
    }

    ${k} .shortcut-section {
        display: flex;
        flex-direction: column;
    }

    ${k} .shortcut-section-title {
        padding-bottom: 6px;
        margin-bottom: 6px;
        border-bottom: 1px solid var(--borderColor);
        color: var(--textPrimary);
    }

    ${k} .shortcut-list {
        display: flex;
        flex-direction: column;
    }

    ${k} .shortcut-row {
        display: grid;
        grid-template-columns: minmax(200px, 1fr) minmax(250px, 1.15fr) minmax(260px, 1.25fr);
        align-items: start;
        gap: 16px;
        padding: 6px 8px;
        margin: 0 -8px;
        border-radius: 6px;
    }

    ${k} .shortcut-row:hover {
        background: var(--rowHover);
    }

    ${k} .shortcut-action {
        font-size: 13px;
        line-height: 20px;
        color: var(--textPrimary);
        min-width: 0;
    }

    ${k} .shortcut-primary,
    ${k} .shortcut-alternatives {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 5px;
        min-width: 0;
    }

    ${k} .shortcut-alternatives {
        opacity: 0.85;
    }

    ${k} .shortcut-line {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        min-height: 20px;
    }

    ${k} .shortcut-chord {
        display: inline-flex;
        align-items: center;
        gap: 3px;
    }

    ${k} .shortcut-keys {
        display: inline-flex;
        align-items: center;
        gap: 3px;
    }

    ${k} .shortcut-plus,
    ${k} .shortcut-text {
        font-size: 12px;
        color: var(--textSecondary);
        white-space: nowrap;
    }

    ${k} .${ShortcutClass} {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
    }

    @media (max-width: 760px) {
        ${k} .shortcut-row {
            grid-template-columns: minmax(0, 1fr);
            gap: 6px;
        }
    }
`);
