import * as React from "react";
import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from "react";
import {isLikelyMac, isLikelySafari} from "@/UtilityFunctions";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {injectStyle} from "@/Unstyled";
import {isModalOpen} from "@/Applications/KeyboardNavigation";

export type PlaygroundFocusZone = "composer" | "conversation" | "sidebar" | "tasks";
export type PlaygroundSettingsTab = "instructions" | "skills" | "controls";

export type PlaygroundShortcutAction =
    | "focusComposer"
    | "focusConversation"
    | "focusSidebar"
    | "toggleTasks"
    | "newThread"
    | "newWorkbench"
    | "workbenchSettings"
    | "prevThread"
    | "nextThread"
    | "selectModel"
    | "selectReasoning"
    | "attachFile"
    | "switchProject"
    | "stop"
    | "backToMain"
    | "showControls";

export interface PlaygroundShortcutBinding {
    code: string;
    label: string;
}

export const PLAYGROUND_SHORTCUTS: Record<PlaygroundShortcutAction, PlaygroundShortcutBinding> = {
    focusComposer: {code: "Digit1", label: "1"},
    focusConversation: {code: "Digit2", label: "2"},
    focusSidebar: {code: "Digit3", label: "3"},
    toggleTasks: {code: "Digit4", label: "4"},
    newThread: {code: "KeyN", label: "N"},
    newWorkbench: isLikelyMac ? {code: "KeyG", label: "G"} : {code: "KeyW", label: "W"},
    workbenchSettings: {code: "Comma", label: ","},
    prevThread: {code: "PageUp", label: "PgUp"},
    nextThread: {code: "PageDown", label: "PgDn"},
    selectModel: isLikelyMac && isLikelySafari ? {code: "Period", label: "."} : {code: "KeyM", label: "M"},
    selectReasoning: {code: "KeyR", label: "R"},
    attachFile: {code: "KeyA", label: "A"},
    switchProject: {code: "KeyP", label: "P"},
    stop: {code: "KeyX", label: "X"},
    backToMain: isLikelyMac ? {code: "KeyZ", label: "Z"} : {code: "KeyB", label: "B"},
    showControls: {code: "Slash", label: "/"},
};

const CODE_TO_ACTION: Record<string, PlaygroundShortcutAction> = Object.fromEntries(
    (Object.entries(PLAYGROUND_SHORTCUTS) as [PlaygroundShortcutAction, PlaygroundShortcutBinding][])
        .filter(([, binding]) => binding.code !== "")
        .map(([action, binding]) => [binding.code, action]),
);

const ESCAPE_STOP_WINDOW_MS = 1500;

export function playgroundCompactChord(label: string): string {
    return isLikelyMac ? `⌘⌥${label}` : `ca-${label.toLowerCase()}`;
}

export function playgroundShortcutCompact(action: PlaygroundShortcutAction): string {
    return playgroundCompactChord(PLAYGROUND_SHORTCUTS[action].label);
}

export function playgroundIsPrimaryAltChord(event: KeyboardEvent): boolean {
    if (event.getModifierState("AltGraph")) return false;
    const primary = isLikelyMac ? event.metaKey : event.ctrlKey;
    const otherPrimary = isLikelyMac ? event.ctrlKey : event.metaKey;
    return primary && event.altKey && !otherPrimary && !event.shiftKey;
}

export function playgroundIsDeleteKey(event: KeyboardEvent | React.KeyboardEvent): boolean {
    if (isLikelyMac) {
        return event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "Backspace";
    }
    return !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key === "Delete";
}

export function playgroundDeleteKeyLabel(): string {
    return isLikelyMac ? "⌘⌫" : "Del";
}

export function playgroundIsEditableElement(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    if (target.isContentEditable) return true;
    const tag = target.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT") return true;
    if (tag === "INPUT") {
        const type = (target as HTMLInputElement).type;
        return type !== "button" && type !== "submit" && type !== "checkbox" && type !== "radio";
    }
    return false;
}

export interface PlaygroundKeyboardContextValue {
    activeZone: PlaygroundFocusZone | null;
    setActiveZone: (zone: PlaygroundFocusZone | null) => void;
    hintsVisible: boolean;
    controlsOpen: boolean;
    setControlsOpen: (open: boolean) => void;
    settingsOpen: boolean;
    settingsTab: PlaygroundSettingsTab;
    openSettings: (tab?: PlaygroundSettingsTab) => void;
    setSettingsTab: (tab: PlaygroundSettingsTab) => void;
    closeSettings: () => void;
    escapeStopArmed: boolean;
    armEscapeStop: () => boolean;
    clearEscapeStop: () => void;
    registerAction: (action: PlaygroundShortcutAction, handler: () => void) => () => void;
    triggerAction: (action: PlaygroundShortcutAction) => boolean;
    focusZone: (zone: PlaygroundFocusZone) => void;
}

const defaultContextValue: PlaygroundKeyboardContextValue = {
    activeZone: null,
    setActiveZone: () => undefined,
    hintsVisible: false,
    controlsOpen: false,
    setControlsOpen: () => undefined,
    settingsOpen: false,
    settingsTab: "instructions",
    openSettings: () => undefined,
    setSettingsTab: () => undefined,
    closeSettings: () => undefined,
    escapeStopArmed: false,
    armEscapeStop: () => false,
    clearEscapeStop: () => undefined,
    registerAction: () => () => undefined,
    triggerAction: () => false,
    focusZone: () => undefined,
};

const PlaygroundKeyboardContext = createContext<PlaygroundKeyboardContextValue>(defaultContextValue);

export function usePlaygroundKeyboard(): PlaygroundKeyboardContextValue {
    return useContext(PlaygroundKeyboardContext);
}

export function usePlaygroundShortcutAction(
    action: PlaygroundShortcutAction,
    handler: () => void,
    enabled = true,
): void {
    const {registerAction} = usePlaygroundKeyboard();
    const handlerRef = useRef(handler);
    handlerRef.current = handler;

    useEffect(() => {
        if (!enabled) return;
        return registerAction(action, () => handlerRef.current());
    }, [action, enabled, registerAction]);
}

export function PlaygroundKeyboardProvider({
    children,
}: {
    children: React.ReactNode;
}): React.ReactNode {
    const [activeZone, setActiveZone] = useState<PlaygroundFocusZone | null>(null);
    const [hintsVisible, setHintsVisible] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsTab, setSettingsTab] = useState<PlaygroundSettingsTab>("instructions");
    const [escapeStopArmed, setEscapeStopArmed] = useState(false);
    const escapeStopTimerRef = useRef<number | null>(null);
    const escapeStopArmedRef = useRef(false);
    const actionsRef = useRef<Partial<Record<PlaygroundShortcutAction, () => void>>>({});

    const openSettings = useCallback((tab?: PlaygroundSettingsTab) => {
        if (tab) setSettingsTab(tab);
        setSettingsOpen(true);
    }, []);

    const closeSettings = useCallback(() => {
        setSettingsOpen(false);
    }, []);

    const setControlsOpen = useCallback((open: boolean) => {
        if (open) {
            setSettingsTab("controls");
            setSettingsOpen(true);
        } else {
            setSettingsOpen(false);
        }
    }, []);

    const clearEscapeStop = useCallback(() => {
        if (escapeStopTimerRef.current !== null) {
            window.clearTimeout(escapeStopTimerRef.current);
            escapeStopTimerRef.current = null;
        }
        escapeStopArmedRef.current = false;
        setEscapeStopArmed(false);
    }, []);

    const armEscapeStop = useCallback(() => {
        if (escapeStopArmedRef.current) {
            clearEscapeStop();
            return true;
        }
        escapeStopArmedRef.current = true;
        setEscapeStopArmed(true);
        if (escapeStopTimerRef.current !== null) {
            window.clearTimeout(escapeStopTimerRef.current);
        }
        escapeStopTimerRef.current = window.setTimeout(() => {
            escapeStopTimerRef.current = null;
            escapeStopArmedRef.current = false;
            setEscapeStopArmed(false);
        }, ESCAPE_STOP_WINDOW_MS);
        return false;
    }, [clearEscapeStop]);

    useEffect(() => () => {
        if (escapeStopTimerRef.current !== null) {
            window.clearTimeout(escapeStopTimerRef.current);
        }
    }, []);

    const registerAction = useCallback((action: PlaygroundShortcutAction, handler: () => void) => {
        actionsRef.current[action] = handler;
        return () => {
            if (actionsRef.current[action] === handler) {
                delete actionsRef.current[action];
            }
        };
    }, []);

    const triggerAction = useCallback((action: PlaygroundShortcutAction) => {
        const handler = actionsRef.current[action];
        if (!handler) return false;
        handler();
        return true;
    }, []);

    const focusZone = useCallback((zone: PlaygroundFocusZone) => {
        const actionByZone: Record<PlaygroundFocusZone, PlaygroundShortcutAction> = {
            composer: "focusComposer",
            conversation: "focusConversation",
            sidebar: "focusSidebar",
            tasks: "toggleTasks",
        };
        triggerAction(actionByZone[zone]);
    }, [triggerAction]);

    useEffect(() => {
        const syncHints = (event: KeyboardEvent) => {
            if (isModalOpen()) {
                setHintsVisible(false);
                return;
            }
            setHintsVisible(playgroundIsPrimaryAltChord(event));
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (isModalOpen()) {
                setHintsVisible(false);
                return;
            }

            if (!isLikelyMac && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.getModifierState("AltGraph")) {
                if (event.code === "PageUp" && actionsRef.current.prevThread) {
                    event.preventDefault();
                    event.stopPropagation();
                    actionsRef.current.prevThread();
                    return;
                }
                if (event.code === "PageDown" && actionsRef.current.nextThread) {
                    event.preventDefault();
                    event.stopPropagation();
                    actionsRef.current.nextThread();
                    return;
                }
            }

            if (!playgroundIsPrimaryAltChord(event)) {
                if (event.key !== "Escape" && escapeStopArmedRef.current) {
                    clearEscapeStop();
                }
                return;
            }

            setHintsVisible(true);

            if (isLikelyMac && event.code === "BracketLeft" && actionsRef.current.prevThread) {
                event.preventDefault();
                event.stopPropagation();
                actionsRef.current.prevThread();
                return;
            }
            if (isLikelyMac && event.code === "BracketRight" && actionsRef.current.nextThread) {
                event.preventDefault();
                event.stopPropagation();
                actionsRef.current.nextThread();
                return;
            }

            const action = CODE_TO_ACTION[event.code];
            if (!action) return;
            if (action === "showControls") {
                event.preventDefault();
                event.stopPropagation();
                setHintsVisible(false);
                setSettingsOpen(prev => {
                    if (prev && settingsTab === "controls") return false;
                    setSettingsTab("controls");
                    return true;
                });
                return;
            }
            const handler = actionsRef.current[action];
            if (!handler) return;
            event.preventDefault();
            event.stopPropagation();
            handler();
        };

        const onKeyUp = (event: KeyboardEvent) => {
            syncHints(event);
        };

        const hideHints = () => {
            setHintsVisible(false);
        };

        const onVisibilityChange = () => {
            if (document.hidden) setHintsVisible(false);
        };

        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", onKeyUp, true);
        window.addEventListener("blur", hideHints);
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", onKeyUp, true);
            window.removeEventListener("blur", hideHints);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [clearEscapeStop, settingsTab]);

    const value = useMemo<PlaygroundKeyboardContextValue>(() => ({
        activeZone,
        setActiveZone,
        hintsVisible,
        controlsOpen: settingsOpen && settingsTab === "controls",
        setControlsOpen,
        settingsOpen,
        settingsTab,
        openSettings,
        setSettingsTab,
        closeSettings,
        escapeStopArmed,
        armEscapeStop,
        clearEscapeStop,
        registerAction,
        triggerAction,
        focusZone,
    }), [activeZone, hintsVisible, settingsOpen, settingsTab, setControlsOpen, openSettings, closeSettings, escapeStopArmed, armEscapeStop, clearEscapeStop, registerAction, triggerAction, focusZone]);

    return <PlaygroundKeyboardContext.Provider value={value}>
        {children}
    </PlaygroundKeyboardContext.Provider>;
}

export function PlaygroundShortcutHint({
    action,
    label,
    overlay = false,
}: {
    action?: PlaygroundShortcutAction;
    label?: string;
    overlay?: boolean;
}): React.ReactNode {
    const {hintsVisible} = usePlaygroundKeyboard();
    const text = label !== undefined
        ? label
        : action ? PLAYGROUND_SHORTCUTS[action].label : "";
    if (!text) return null;
    return <span
        className={overlay ? PlaygroundOverlayHintClass : PlaygroundShortcutHintClass}
        data-visible={hintsVisible ? "true" : undefined}
        aria-hidden="true"
    >
        <span className={`${ShortcutClass} playground-jump-keycap`}>{text}</span>
    </span>;
}

interface PlaygroundControlRow {
    group: "Chats" | "Focus & Panels" | "Composer" | "Sidebar" | "Tasks";
    label: string;
    primary: string[];
    secondary?: string[];
}

function buildControlRows(): PlaygroundControlRow[] {
    const del = playgroundDeleteKeyLabel();
    return [
        {
            group: "Chats",
            label: "Previous chat in workbench",
            primary: [playgroundShortcutCompact("prevThread")],
            secondary: [isLikelyMac ? playgroundCompactChord("[") : "Alt+Shift+PgUp"],
        },
        {
            group: "Chats",
            label: "Next chat in workbench",
            primary: [playgroundShortcutCompact("nextThread")],
            secondary: [isLikelyMac ? playgroundCompactChord("]") : "Alt+Shift+PgDn"],
        },
        {group: "Chats", label: "New thread", primary: [playgroundShortcutCompact("newThread")]},
        {group: "Chats", label: "New workbench", primary: [playgroundShortcutCompact("newWorkbench")]},
        {group: "Chats", label: "Current workbench settings", primary: [playgroundShortcutCompact("workbenchSettings")]},
        {group: "Chats", label: "Switch project", primary: [playgroundShortcutCompact("switchProject")]},
        {
            group: "Chats",
            label: "Back to main chat (from sub-agent)",
            primary: [playgroundShortcutCompact("backToMain")],
            secondary: ["Esc"],
        },

        {group: "Focus & Panels", label: "Reveal jump target badges", primary: [isLikelyMac ? "Hold ⌘⌥" : "Hold Ctrl+Alt"]},
        {group: "Focus & Panels", label: "Focus composer", primary: [playgroundShortcutCompact("focusComposer")], secondary: ["Esc"]},
        {group: "Focus & Panels", label: "Focus chat (scroll up and down)", primary: [playgroundShortcutCompact("focusConversation")]},
        {group: "Focus & Panels", label: "Focus sidebar", primary: [playgroundShortcutCompact("focusSidebar")]},
        {group: "Focus & Panels", label: "Toggle tasks overview", primary: [playgroundShortcutCompact("toggleTasks")]},
        {group: "Focus & Panels", label: "Show keyboard shortcuts", primary: [playgroundShortcutCompact("showControls")]},

        {group: "Composer", label: "Send message", primary: ["Enter"]},
        {group: "Composer", label: "Insert new line", primary: ["Shift+Enter"]},
        {group: "Composer", label: "Stop generation / interrupt", primary: ["Esc ×2"], secondary: [playgroundShortcutCompact("stop")]},
        {group: "Composer", label: "Select model", primary: [playgroundShortcutCompact("selectModel")]},
        {group: "Composer", label: "Select reasoning effort", primary: [playgroundShortcutCompact("selectReasoning")]},
        {group: "Composer", label: "Attach file", primary: [playgroundShortcutCompact("attachFile")]},
        {group: "Composer", label: "Navigate options in prompt/approval", primary: ["↑", "↓"], secondary: ["j", "k"]},
        {group: "Composer", label: "Quick-pick option in prompt/approval", primary: ["1-9"]},
        {group: "Composer", label: "Switch question tab", primary: ["Tab"], secondary: ["←", "→", "h", "l"]},
        {group: "Composer", label: "Submit / approve prompt", primary: [playgroundCompactChord("Enter")], secondary: ["Enter"]},
        {group: "Composer", label: "Dismiss / decline prompt", primary: ["Esc"]},

        {group: "Sidebar", label: "Move selection", primary: ["↑", "↓"], secondary: ["j", "k"]},
        {group: "Sidebar", label: "Jump to top / bottom", primary: ["g", "G"], secondary: ["Home", "End"]},
        {group: "Sidebar", label: "Open thread and focus composer", primary: ["Enter"]},
        {group: "Sidebar", label: "Open thread and stay in sidebar", primary: ["Space"]},
        {group: "Sidebar", label: "Jump to section header / collapse workbench", primary: ["←"], secondary: ["h"]},
        {group: "Sidebar", label: "Expand workbench / enter threads", primary: ["→"], secondary: ["l"]},
        {group: "Sidebar", label: "Open thread or workbench actions menu", primary: ["x"]},
        {group: "Sidebar", label: "New thread in focused workbench", primary: ["n"]},
        {group: "Sidebar", label: "Rename focused thread", primary: ["r"], secondary: ["F2"]},
        {group: "Sidebar", label: "Delete focused thread", primary: [del]},

        {group: "Tasks", label: "Move task selection", primary: ["↑", "↓"], secondary: ["j", "k"]},
        {group: "Tasks", label: "Open sub-agent / toggle process details", primary: ["Enter"], secondary: ["x"]},
        {group: "Tasks", label: "Interrupt focused task", primary: [del]},
        {group: "Tasks", label: "Close tasks overview", primary: ["Esc"]},
    ];
}

const CONTROL_GROUPS: PlaygroundControlRow["group"][] = ["Chats", "Focus & Panels", "Composer", "Sidebar", "Tasks"];

export function PlaygroundControlsPanel(): React.ReactNode {
    const rows = useMemo(() => buildControlRows(), []);

    return <div className={PlaygroundControlsModalClass}>
        <div className="controls-modal-body">
            {CONTROL_GROUPS.map(group => {
                const items = rows.filter(r => r.group === group);
                if (items.length === 0) return null;
                return <div key={group} className="controls-group">
                    <div className="controls-group-head">
                        <span>{group}</span>
                        <span className="controls-col-label">Primary</span>
                        <span className="controls-col-label">Secondary</span>
                    </div>
                    {items.map(item => (
                        <div key={`${item.group}-${item.label}`} className="controls-row">
                            <span className="controls-action-label">{item.label}</span>
                            <span className="controls-key-chips">
                                {item.primary.map((k, idx) => <span key={`${k}-${idx}`} className={ShortcutClass}>{k}</span>)}
                            </span>
                            <span className="controls-key-chips">
                                {(item.secondary ?? []).map((k, idx) => <span key={`${k}-${idx}`} className={ShortcutClass}>{k}</span>)}
                            </span>
                        </div>
                    ))}
                </div>;
            })}
        </div>
    </div>;
}

const PlaygroundShortcutHintClass = injectStyle("playground-shortcut-hint", k => `
    ${k} {
        display: none;
        flex: 0 0 auto;
        align-items: center;
        pointer-events: none;
    }

    ${k}[data-visible="true"] {
        display: inline-flex;
    }

    ${k} .playground-jump-keycap {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 11px;
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        box-sizing: border-box;
        white-space: nowrap;
        opacity: 0.82;
    }
`);

const PlaygroundOverlayHintClass = injectStyle("playground-shortcut-overlay-hint", k => `
    ${k} {
        display: none;
        position: absolute;
        top: -7px;
        right: -4px;
        z-index: 12;
        pointer-events: none;
    }

    ${k}[data-visible="true"] {
        display: inline-flex;
    }

    ${k} .playground-jump-keycap {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 10px;
        line-height: 15px;
        height: 16px;
        padding: 0 4px;
        box-sizing: border-box;
        white-space: nowrap;
        box-shadow: var(--defaultShadow);
    }
`);

const PlaygroundControlsModalClass = injectStyle("playground-controls-modal", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        color: var(--textPrimary);
    }

    ${k} .controls-modal-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 4px 0 16px 0;
        display: flex;
        flex-direction: column;
        gap: 14px;
    }

    ${k} .controls-group {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }

    ${k} .controls-group-head {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 130px 130px;
        align-items: center;
        gap: 8px;
        padding: 4px 6px;
        font-size: 11px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
        color: var(--textSecondary);
        border-bottom: 1px solid var(--borderColor);
    }

    ${k} .controls-col-label {
        font-weight: 500;
        text-transform: none;
        letter-spacing: normal;
    }

    ${k} .controls-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 130px 130px;
        align-items: center;
        gap: 8px;
        padding: 6px;
        border-radius: 6px;
        font-size: 13px;
    }

    ${k} .controls-row:hover {
        background: var(--rowHover);
    }

    ${k} .controls-action-label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    ${k} .controls-key-chips {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-wrap: wrap;
    }

    ${k} .${ShortcutClass} {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
    }
`);
