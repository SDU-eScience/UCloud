import * as React from "react";
import {useEffect} from "react";
import ReactModal from "react-modal";
import {injectStyle} from "@/Unstyled";
import Button from "@/ui-components/Button";
import {CardClass} from "@/ui-components/Card";
import * as Heading from "@/ui-components/Heading";
import Icon from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {isLikelyMac} from "@/UtilityFunctions";
import {
    formatKeyComboParts,
    resolveTerminalShortcuts,
    TERMINAL_SHORTCUT_ACTIONS,
    TerminalKeyCombo,
    TerminalShortcutGroupId,
    useTerminalSettings,
} from "@/TerminalEngine/settings";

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

function KeyComboChips({combo, isMac}: {combo: TerminalKeyCombo | null | undefined; isMac: boolean}): React.ReactNode {
    if (!combo) {
        return <span className="shortcut-unbound">Unbound</span>;
    }
    const parts = formatKeyComboParts(combo, isMac);
    return <span className="shortcut-keys">
        {parts.map((part, idx) => <span key={`${part}-${idx}`} className={ShortcutClass}>{part}</span>)}
    </span>;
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

const GROUP_ORDER: TerminalShortcutGroupId[] = ["Panes", "Tabs", "Sessions", "Terminal"];

export function TerminalShortcutsModal({
    open,
    onClose,
    onCustomize,
}: {
    open: boolean;
    onClose: () => void;
    onCustomize?: () => void;
}): React.ReactNode {
    const settings = useTerminalSettings();
    const bindings = resolveTerminalShortcuts(settings, isLikelyMac);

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

    const copyMods: TerminalModifier[] = isLikelyMac ? ["mod"] : ["ctrl", "shift"];
    const jumpTabMods: TerminalModifier[] = isLikelyMac ? ["alt", "mod"] : ["ctrl", "alt"];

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
                <div className="shortcuts-header-actions">
                    {onCustomize ? <Button
                        type="button"
                        color="ghost"
                        onClick={() => {
                            onClose();
                            onCustomize();
                        }}
                    >
                        <Icon name="heroCog6Tooth" size={14} />
                        <span>Customize controls</span>
                    </Button> : null}
                    <IconButton icon="heroXMark" tooltip="Close" onClick={onClose} />
                </div>
            </div>
            <div className="shortcuts-body">
                {GROUP_ORDER.map(groupTitle => {
                    const actions = TERMINAL_SHORTCUT_ACTIONS.filter(a => a.group === groupTitle);
                    return <section key={groupTitle} className="shortcut-section">
                        <Heading.h5 className="shortcut-section-title">{groupTitle}</Heading.h5>
                        <div className="shortcut-list">
                            {actions.map(action => {
                                const [primary, secondary] = bindings[action.id];
                                return <div key={action.id} className="shortcut-row">
                                    <span className="shortcut-action">{action.label}</span>
                                    <div className="shortcut-primary">
                                        <div className="shortcut-line">
                                            <KeyComboChips combo={primary} isMac={isLikelyMac} />
                                        </div>
                                    </div>
                                    <div className="shortcut-alternatives">
                                        {secondary ? <div className="shortcut-line">
                                            <KeyComboChips combo={secondary} isMac={isLikelyMac} />
                                        </div> : null}
                                        {action.hint ? <div className="shortcut-line">
                                            <span className="shortcut-text">{action.hint}</span>
                                        </div> : null}
                                    </div>
                                </div>;
                            })}
                            {groupTitle === "Panes" ? <div className="shortcut-row">
                                <span className="shortcut-action">Reset split ratio to 50/50</span>
                                <div className="shortcut-primary">
                                    <div className="shortcut-line">
                                        <span className="shortcut-text">Double-click divider</span>
                                    </div>
                                </div>
                                <div className="shortcut-alternatives" />
                            </div> : null}
                            {groupTitle === "Tabs" ? <>
                                <div className="shortcut-row">
                                    <span className="shortcut-action">Jump to tab 1–8</span>
                                    <div className="shortcut-primary">
                                        <div className="shortcut-line">
                                            <span className="shortcut-keys">
                                                {jumpTabMods.map(m => <span key={m} className={ShortcutClass}>{modifierLabel(m, isLikelyMac)}</span>)}
                                                <span className={ShortcutClass}>1–8</span>
                                            </span>
                                        </div>
                                    </div>
                                    <div className="shortcut-alternatives">
                                        <div className="shortcut-line">
                                            <span className="shortcut-text">Hold modifiers to show numbers</span>
                                        </div>
                                    </div>
                                </div>
                                <div className="shortcut-row">
                                    <span className="shortcut-action">Jump to last tab</span>
                                    <div className="shortcut-primary">
                                        <div className="shortcut-line">
                                            <span className="shortcut-keys">
                                                {jumpTabMods.map(m => <span key={m} className={ShortcutClass}>{modifierLabel(m, isLikelyMac)}</span>)}
                                                <span className={ShortcutClass}>9</span>
                                            </span>
                                        </div>
                                    </div>
                                    <div className="shortcut-alternatives" />
                                </div>
                            </> : null}
                            {groupTitle === "Terminal" ? <div className="shortcut-row">
                                <span className="shortcut-action">Copy / paste</span>
                                <div className="shortcut-primary">
                                    <div className="shortcut-line">
                                        <span className="shortcut-keys">
                                            {copyMods.map(m => <span key={m} className={ShortcutClass}>{modifierLabel(m, isLikelyMac)}</span>)}
                                            <span className={ShortcutClass}>C</span>
                                        </span>
                                        <span className="shortcut-text">/</span>
                                        <span className="shortcut-keys">
                                            {copyMods.map(m => <span key={m} className={ShortcutClass}>{modifierLabel(m, isLikelyMac)}</span>)}
                                            <span className={ShortcutClass}>V</span>
                                        </span>
                                    </div>
                                </div>
                                <div className="shortcut-alternatives" />
                            </div> : null}
                        </div>
                    </section>;
                })}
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

    ${k} .shortcuts-header-actions {
        display: flex;
        align-items: center;
        gap: 8px;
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
        grid-template-columns: minmax(200px, 1fr) minmax(220px, 1fr) minmax(240px, 1.15fr);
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
        opacity: 0.88;
    }

    ${k} .shortcut-line {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
        min-height: 20px;
    }

    ${k} .shortcut-keys {
        display: inline-flex;
        align-items: center;
        gap: 3px;
    }

    ${k} .shortcut-text {
        font-size: 12px;
        color: var(--textSecondary);
        white-space: nowrap;
    }

    ${k} .shortcut-unbound {
        font-size: 12px;
        color: var(--textSecondary);
        opacity: 0.6;
        font-style: italic;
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
