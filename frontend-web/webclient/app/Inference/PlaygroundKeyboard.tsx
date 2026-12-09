import * as React from "react";
import {createContext, useCallback, useContext, useEffect, useMemo, useRef, useState} from "react";
import {isLikelyMac, isLikelySafari} from "@/UtilityFunctions";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {injectStyle} from "@/Unstyled";
import {isModalOpen, useShortcutReveal} from "@/Applications/KeyboardNavigation";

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

interface PlaygroundShortcutBinding {
    code: string;
    label: string;
}

const PLAYGROUND_SHORTCUTS: Record<PlaygroundShortcutAction, PlaygroundShortcutBinding> = {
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
        .map(([action, binding]) => [binding.code, action]),
);

const ACTION_BY_ZONE: Record<PlaygroundFocusZone, PlaygroundShortcutAction> = {
    composer: "focusComposer",
    conversation: "focusConversation",
    sidebar: "focusSidebar",
    tasks: "toggleTasks",
};

const ESCAPE_STOP_WINDOW_MS = 1500;

function compactChord(label: string): string {
    return isLikelyMac ? `⌘⌥${label}` : `ca-${label.toLowerCase()}`;
}

export function playgroundShortcutCompact(action: PlaygroundShortcutAction): string {
    return compactChord(PLAYGROUND_SHORTCUTS[action].label);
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
    settingsOpen: boolean;
    settingsTab: PlaygroundSettingsTab;
    openSettings: (tab?: PlaygroundSettingsTab) => void;
    setSettingsTab: (tab: PlaygroundSettingsTab) => void;
    closeSettings: () => void;
    escapeStopArmed: boolean;
    armEscapeStop: () => boolean;
    clearEscapeStop: () => void;
    triggerAction: (action: PlaygroundShortcutAction) => boolean;
    focusZone: (zone: PlaygroundFocusZone) => void;
}

type RegisterActionFn = (action: PlaygroundShortcutAction, handler: () => void) => () => void;

const noop = () => undefined;
const PlaygroundActionRegistryContext = createContext<RegisterActionFn>(() => noop);
const PlaygroundKeyboardContext = createContext<PlaygroundKeyboardContextValue>({
    activeZone: null,
    setActiveZone: noop,
    settingsOpen: false,
    settingsTab: "instructions",
    openSettings: noop,
    setSettingsTab: noop,
    closeSettings: noop,
    escapeStopArmed: false,
    armEscapeStop: () => false,
    clearEscapeStop: noop,
    triggerAction: () => false,
    focusZone: noop,
});

export function usePlaygroundKeyboard(): PlaygroundKeyboardContextValue {
    return useContext(PlaygroundKeyboardContext);
}

export function usePlaygroundShortcutAction(
    action: PlaygroundShortcutAction,
    handler: () => void,
    enabled = true,
): void {
    const registerAction = useContext(PlaygroundActionRegistryContext);
    const handlerRef = useRef(handler);
    handlerRef.current = handler;

    useEffect(() => {
        if (!enabled) return;
        return registerAction(action, () => handlerRef.current());
    }, [action, enabled, registerAction]);
}

export function PlaygroundKeyboardProvider({children}: {children: React.ReactNode}): React.ReactNode {
    const [activeZone, setActiveZone] = useState<PlaygroundFocusZone | null>(null);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsTab, setSettingsTab] = useState<PlaygroundSettingsTab>("instructions");
    const [escapeStopArmed, setEscapeStopArmed] = useState(false);
    const settingsStateRef = useRef({open: false, tab: "instructions" as PlaygroundSettingsTab});
    settingsStateRef.current = {open: settingsOpen, tab: settingsTab};
    const escapeStopTimerRef = useRef<number | null>(null);
    const escapeStopArmedRef = useRef(false);
    const actionsRef = useRef<Partial<Record<PlaygroundShortcutAction, () => void>>>({});

    const openSettings = useCallback((tab?: PlaygroundSettingsTab) => {
        if (tab) setSettingsTab(tab);
        setSettingsOpen(true);
    }, []);

    const closeSettings = useCallback(() => setSettingsOpen(false), []);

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
        if (escapeStopTimerRef.current !== null) window.clearTimeout(escapeStopTimerRef.current);
        escapeStopTimerRef.current = window.setTimeout(() => {
            escapeStopTimerRef.current = null;
            escapeStopArmedRef.current = false;
            setEscapeStopArmed(false);
        }, ESCAPE_STOP_WINDOW_MS);
        return false;
    }, [clearEscapeStop]);

    useEffect(() => () => {
        if (escapeStopTimerRef.current !== null) window.clearTimeout(escapeStopTimerRef.current);
    }, []);

    const registerAction = useCallback<RegisterActionFn>((action, handler) => {
        actionsRef.current[action] = handler;
        return () => {
            if (actionsRef.current[action] === handler) delete actionsRef.current[action];
        };
    }, []);

    const triggerAction = useCallback((action: PlaygroundShortcutAction) => {
        const handler = actionsRef.current[action];
        if (!handler) return false;
        handler();
        return true;
    }, []);

    const focusZone = useCallback((zone: PlaygroundFocusZone) => {
        triggerAction(ACTION_BY_ZONE[zone]);
    }, [triggerAction]);

    useEffect(() => {
        const dispatch = (event: KeyboardEvent, action: PlaygroundShortcutAction): boolean => {
            const handler = actionsRef.current[action];
            if (!handler) return false;
            event.preventDefault();
            event.stopPropagation();
            handler();
            return true;
        };

        const onKeyDown = (event: KeyboardEvent) => {
            if (playgroundIsPrimaryAltChord(event) && CODE_TO_ACTION[event.code] === "showControls") {
                const {open, tab} = settingsStateRef.current;
                if (open && tab === "controls") {
                    event.preventDefault();
                    event.stopPropagation();
                    setSettingsOpen(false);
                    return;
                }
                if (!isModalOpen()) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSettingsTab("controls");
                    setSettingsOpen(true);
                    return;
                }
            }

            if (isModalOpen()) return;

            if (!isLikelyMac && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.getModifierState("AltGraph")) {
                if (event.code === "PageUp") { dispatch(event, "prevThread"); return; }
                if (event.code === "PageDown") { dispatch(event, "nextThread"); return; }
            }

            if (!playgroundIsPrimaryAltChord(event)) {
                if (event.key !== "Escape" && escapeStopArmedRef.current) clearEscapeStop();
                return;
            }

            if (isLikelyMac && event.code === "BracketLeft") { dispatch(event, "prevThread"); return; }
            if (isLikelyMac && event.code === "BracketRight") { dispatch(event, "nextThread"); return; }

            const action = CODE_TO_ACTION[event.code];
            if (action) dispatch(event, action);
        };

        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [clearEscapeStop]);

    const value = useMemo<PlaygroundKeyboardContextValue>(() => ({
        activeZone,
        setActiveZone,
        settingsOpen,
        settingsTab,
        openSettings,
        setSettingsTab,
        closeSettings,
        escapeStopArmed,
        armEscapeStop,
        clearEscapeStop,
        triggerAction,
        focusZone,
    }), [activeZone, settingsOpen, settingsTab, openSettings, closeSettings, escapeStopArmed, armEscapeStop, clearEscapeStop, triggerAction, focusZone]);

    return <PlaygroundActionRegistryContext.Provider value={registerAction}>
        <PlaygroundKeyboardContext.Provider value={value}>
            {children}
        </PlaygroundKeyboardContext.Provider>
    </PlaygroundActionRegistryContext.Provider>;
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
    const hintsVisible = useShortcutReveal();
    const text = label !== undefined ? label : action ? PLAYGROUND_SHORTCUTS[action].label : "";
    if (!text) return null;
    return <span
        className={PlaygroundShortcutHintClass}
        data-overlay={overlay ? "true" : undefined}
        data-visible={hintsVisible ? "true" : undefined}
        aria-hidden="true"
    >
        <span className={`${ShortcutClass} playground-jump-keycap`}>{text}</span>
    </span>;
}

const DEL_KEY = isLikelyMac ? "⌘⌫" : "Del";
const CONTROL_GROUPS: Array<[string, Array<[string, string[], string[]?]>]> = [
    ["Chats", [
        ["Previous chat in workbench", [playgroundShortcutCompact("prevThread")], [isLikelyMac ? compactChord("[") : "Alt+Shift+PgUp"]],
        ["Next chat in workbench", [playgroundShortcutCompact("nextThread")], [isLikelyMac ? compactChord("]") : "Alt+Shift+PgDn"]],
        ["New thread", [playgroundShortcutCompact("newThread")]],
        ["New workbench", [playgroundShortcutCompact("newWorkbench")]],
        ["Current workbench settings", [playgroundShortcutCompact("workbenchSettings")]],
        ["Switch project", [playgroundShortcutCompact("switchProject")]],
        ["Back to main chat (from sub-agent)", [playgroundShortcutCompact("backToMain")], ["Esc"]],
    ]],
    ["Focus & Panels", [
        ["Reveal jump target badges", [isLikelyMac ? "Hold ⌘⌥" : "Hold Ctrl+Alt"]],
        ["Focus composer", [playgroundShortcutCompact("focusComposer")], ["Esc"]],
        ["Focus chat (scroll up and down)", [playgroundShortcutCompact("focusConversation")]],
        ["Focus sidebar", [playgroundShortcutCompact("focusSidebar")]],
        ["Toggle tasks overview", [playgroundShortcutCompact("toggleTasks")]],
        ["Show keyboard shortcuts", [playgroundShortcutCompact("showControls")]],
    ]],
    ["Composer", [
        ["Send message", ["Enter"]],
        ["Insert new line", ["Shift+Enter"]],
        ["Stop generation / interrupt", ["Esc ×2"], [playgroundShortcutCompact("stop")]],
        ["Select model", [playgroundShortcutCompact("selectModel")]],
        ["Select reasoning effort", [playgroundShortcutCompact("selectReasoning")]],
        ["Attach file", [playgroundShortcutCompact("attachFile")]],
        ["Navigate options in prompt/approval", ["↑", "↓"], ["j", "k"]],
        ["Quick-pick option in prompt/approval", ["1-9"]],
        ["Switch question tab", ["Tab"], ["←", "→", "h", "l"]],
        ["Submit / approve prompt", [compactChord("Enter")], ["Enter"]],
        ["Dismiss / decline prompt", ["Esc"]],
    ]],
    ["Sidebar", [
        ["Move selection", ["↑", "↓"], ["j", "k"]],
        ["Jump to top / bottom", ["g", "G"], ["Home", "End"]],
        ["Open thread and focus composer", ["Enter"]],
        ["Open thread and stay in sidebar", ["Space"]],
        ["Jump to section header / collapse workbench", ["←"], ["h"]],
        ["Expand workbench / enter threads", ["→"], ["l"]],
        ["Open thread or workbench actions menu", ["x"]],
        ["New thread in focused workbench", ["n"]],
        ["Rename focused thread", ["r"], ["F2"]],
        ["Delete focused thread", [DEL_KEY]],
    ]],
    ["Tasks", [
        ["Move task selection", ["↑", "↓"], ["j", "k"]],
        ["Open sub-agent / toggle process details", ["Enter"], ["x"]],
        ["Interrupt focused task", [DEL_KEY]],
        ["Close tasks overview", ["Esc"]],
    ]],
];

export function PlaygroundControlsPanel(): React.ReactNode {
    return <div className={PlaygroundControlsModalClass}>
        <div className="controls-modal-body">
            {CONTROL_GROUPS.map(([group, items]) => (
                <div key={group} className="controls-group">
                    <div className="controls-group-head">
                        <span>{group}</span>
                        <span className="controls-col-label">Primary</span>
                        <span className="controls-col-label">Secondary</span>
                    </div>
                    {items.map(([label, primary, secondary]) => (
                        <div key={label} className="controls-row">
                            <span className="controls-action-label">{label}</span>
                            <span className="controls-key-chips">
                                {primary.map((k, idx) => <span key={`${k}-${idx}`} className={ShortcutClass}>{k}</span>)}
                            </span>
                            <span className="controls-key-chips">
                                {(secondary ?? []).map((k, idx) => <span key={`${k}-${idx}`} className={ShortcutClass}>{k}</span>)}
                            </span>
                        </div>
                    ))}
                </div>
            ))}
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

    ${k}[data-overlay="true"] {
        position: absolute;
        top: -7px;
        right: -4px;
        z-index: 12;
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

    ${k}[data-overlay="true"] .playground-jump-keycap {
        font-size: 10px;
        line-height: 15px;
        opacity: 1;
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

    ${k} .controls-group-head,
    ${k} .controls-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 130px 130px;
        align-items: center;
        gap: 8px;
    }

    ${k} .controls-group-head {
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
