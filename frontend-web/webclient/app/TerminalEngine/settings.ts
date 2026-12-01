import {useEffect, useState} from "react";
import {isLikelyMac} from "@/UtilityFunctions";
import {DEFAULT_TERMINAL_FONT_FAMILY} from "@/TerminalEngine/fonts";
import {
    findTerminalThemeById,
    notifyTerminalThemeListeners,
    registerTerminalThemeResolver,
    TerminalThemeDefinition,
    UCLOUD_DARK_THEME_ID,
    UCLOUD_LIGHT_THEME_ID,
} from "@/TerminalEngine/themes";

export const TERMINAL_SETTINGS_STORAGE_KEY = "ucloud.terminal.settings.v1";

export type TerminalCursorStyle = "block" | "bar" | "underline";
export type TerminalTabStripPlacement = "top" | "bottom" | "left" | "right";

export interface TerminalKeyCombo {
    code: string;
    ctrl?: boolean;
    alt?: boolean;
    shift?: boolean;
    meta?: boolean;
}

export type TerminalShortcutGroupId = "Panes" | "Tabs" | "Sessions" | "Terminal";

export type TerminalShortcutActionId =
    | "splitLeft"
    | "splitRight"
    | "splitUp"
    | "splitDown"
    | "focusLeft"
    | "focusRight"
    | "focusUp"
    | "focusDown"
    | "resizeLeft"
    | "resizeRight"
    | "resizeUp"
    | "resizeDown"
    | "toggleMaximize"
    | "closePane"
    | "renamePane"
    | "newTab"
    | "prevTab"
    | "nextTab"
    | "closeTab"
    | "renameTab"
    | "sessionSwitcher"
    | "openSettings"
    | "showShortcuts"
    | "search"
    | "fontZoomIn"
    | "fontZoomOut"
    | "fontZoomReset";

export type TerminalShortcutPair = [TerminalKeyCombo | null, TerminalKeyCombo | null];
export type TerminalShortcutBindings = Record<TerminalShortcutActionId, TerminalShortcutPair>;

export interface TerminalShortcutActionMeta {
    id: TerminalShortcutActionId;
    group: TerminalShortcutGroupId;
    label: string;
    hint?: string;
}

export const TERMINAL_SHORTCUT_ACTIONS: TerminalShortcutActionMeta[] = [
    {id: "splitLeft", group: "Panes", label: "Split pane left"},
    {id: "splitRight", group: "Panes", label: "Split pane right"},
    {id: "splitUp", group: "Panes", label: "Split pane up"},
    {id: "splitDown", group: "Panes", label: "Split pane down"},
    {id: "focusLeft", group: "Panes", label: "Focus pane left"},
    {id: "focusRight", group: "Panes", label: "Focus pane right"},
    {id: "focusUp", group: "Panes", label: "Focus pane up"},
    {id: "focusDown", group: "Panes", label: "Focus pane down"},
    {id: "resizeLeft", group: "Panes", label: "Resize pane left", hint: "Drag divider"},
    {id: "resizeRight", group: "Panes", label: "Resize pane right", hint: "Drag divider"},
    {id: "resizeUp", group: "Panes", label: "Resize pane up", hint: "Drag divider"},
    {id: "resizeDown", group: "Panes", label: "Resize pane down", hint: "Drag divider"},
    {id: "toggleMaximize", group: "Panes", label: "Maximize / restore pane"},
    {id: "closePane", group: "Panes", label: "Close focused pane"},
    {id: "renamePane", group: "Panes", label: "Rename focused pane", hint: "Double-click pane title"},
    {id: "newTab", group: "Tabs", label: "New tab"},
    {id: "prevTab", group: "Tabs", label: "Previous tab"},
    {id: "nextTab", group: "Tabs", label: "Next tab"},
    {id: "closeTab", group: "Tabs", label: "Close active tab", hint: "Middle-click tab"},
    {id: "renameTab", group: "Tabs", label: "Rename active tab", hint: "Tab context menu"},
    {id: "sessionSwitcher", group: "Sessions", label: "Open session switcher", hint: "Click session bar"},
    {id: "openSettings", group: "Sessions", label: "Open terminal settings", hint: "Click gear icon"},
    {id: "showShortcuts", group: "Sessions", label: "Show keyboard shortcuts", hint: "Click ? icon"},
    {id: "search", group: "Terminal", label: "Search scrollback"},
    {id: "fontZoomIn", group: "Terminal", label: "Increase font size"},
    {id: "fontZoomOut", group: "Terminal", label: "Decrease font size"},
    {id: "fontZoomReset", group: "Terminal", label: "Reset font size"},
];

export interface TerminalSettings {
    cursorStyle: TerminalCursorStyle;
    cursorBlink: boolean;
    fontFamily: string;
    fontSize: number;
    fontWeight: number;
    lineHeight: number;
    fontLigatures: boolean;
    localFontsEnabled: boolean;
    lightThemeId: string;
    darkThemeId: string;
    customThemes: TerminalThemeDefinition[];
    tabStripPlacement: TerminalTabStripPlacement;
    sidebarWidth: number;
    shortcuts: Partial<TerminalShortcutBindings>;
}

export const TERMINAL_SETTINGS_DEFAULTS: TerminalSettings = {
    cursorStyle: "block",
    cursorBlink: true,
    fontFamily: DEFAULT_TERMINAL_FONT_FAMILY,
    fontSize: 15,
    fontWeight: 400,
    lineHeight: 1.2,
    fontLigatures: true,
    localFontsEnabled: false,
    lightThemeId: UCLOUD_LIGHT_THEME_ID,
    darkThemeId: UCLOUD_DARK_THEME_ID,
    customThemes: [],
    tabStripPlacement: "top",
    sidebarWidth: 256,
    shortcuts: {},
};

function modCombo(
    isMac: boolean,
    code: string,
    extra: {alt?: boolean; shift?: boolean} = {},
): TerminalKeyCombo {
    return {
        code,
        meta: isMac || undefined,
        ctrl: !isMac || undefined,
        alt: extra.alt || undefined,
        shift: extra.shift || undefined,
    };
}

export function getDefaultTerminalShortcuts(isMac: boolean = isLikelyMac): TerminalShortcutBindings {
    return {
        splitLeft: [{code: "ArrowLeft", ctrl: true, shift: true}, {code: "KeyH", ctrl: true, shift: true}],
        splitRight: [{code: "ArrowRight", ctrl: true, shift: true}, {code: "KeyL", ctrl: true, shift: true}],
        splitUp: [{code: "ArrowUp", ctrl: true, shift: true}, {code: "KeyK", ctrl: true, shift: true}],
        splitDown: [{code: "ArrowDown", ctrl: true, shift: true}, {code: "KeyJ", ctrl: true, shift: true}],
        focusLeft: [{code: "ArrowLeft", alt: true, shift: true}, {code: "KeyH", alt: true, shift: true}],
        focusRight: [{code: "ArrowRight", alt: true, shift: true}, {code: "KeyL", alt: true, shift: true}],
        focusUp: [{code: "ArrowUp", alt: true, shift: true}, {code: "KeyK", alt: true, shift: true}],
        focusDown: [{code: "ArrowDown", alt: true, shift: true}, {code: "KeyJ", alt: true, shift: true}],
        resizeLeft: [modCombo(isMac, "ArrowLeft", {alt: true, shift: true}), modCombo(isMac, "KeyH", {alt: true, shift: true})],
        resizeRight: [modCombo(isMac, "ArrowRight", {alt: true, shift: true}), modCombo(isMac, "KeyL", {alt: true, shift: true})],
        resizeUp: [modCombo(isMac, "ArrowUp", {alt: true, shift: true}), modCombo(isMac, "KeyK", {alt: true, shift: true})],
        resizeDown: [modCombo(isMac, "ArrowDown", {alt: true, shift: true}), modCombo(isMac, "KeyJ", {alt: true, shift: true})],
        toggleMaximize: [modCombo(isMac, "Enter", {alt: true}), null],
        closePane: [modCombo(isMac, "KeyW", {alt: true}), null],
        renamePane: [modCombo(isMac, "KeyR", {alt: true, shift: true}), null],
        newTab: [modCombo(isMac, "KeyT", {alt: true}), modCombo(isMac, "Equal", {alt: true})],
        prevTab: [
            modCombo(isMac, "PageUp", {alt: true}),
            isMac ? modCombo(true, "BracketLeft", {alt: true}) : {code: "PageUp", alt: true, shift: true},
        ],
        nextTab: [
            modCombo(isMac, "PageDown", {alt: true}),
            isMac ? modCombo(true, "BracketRight", {alt: true}) : {code: "PageDown", alt: true, shift: true},
        ],
        closeTab: [modCombo(isMac, "KeyW", {alt: true, shift: true}), null],
        renameTab: [modCombo(isMac, "KeyR", {alt: true}), null],
        sessionSwitcher: [modCombo(isMac, "KeyS", {alt: true}), null],
        openSettings: [modCombo(isMac, "Comma", {alt: true}), null],
        showShortcuts: [modCombo(isMac, "Slash", {alt: true}), null],
        search: [
            modCombo(isMac, "KeyF", {alt: true}),
            isMac ? {code: "KeyF", meta: true} : {code: "KeyF", ctrl: true, shift: true},
        ],
        fontZoomIn: [modCombo(isMac, "Equal"), modCombo(isMac, "NumpadAdd")],
        fontZoomOut: [modCombo(isMac, "Minus"), modCombo(isMac, "NumpadSubtract")],
        fontZoomReset: [modCombo(isMac, "Digit0"), modCombo(isMac, "Numpad0")],
    };
}

export function resolveTerminalShortcuts(
    settings: TerminalSettings,
    isMac: boolean = isLikelyMac,
): TerminalShortcutBindings {
    const defaults = getDefaultTerminalShortcuts(isMac);
    const resolved = {...defaults};
    for (const action of TERMINAL_SHORTCUT_ACTIONS) {
        const override = settings.shortcuts[action.id];
        if (override) {
            resolved[action.id] = [override[0] ?? null, override[1] ?? null];
        }
    }
    return resolved;
}

const MODIFIER_CODES = new Set([
    "ShiftLeft",
    "ShiftRight",
    "ControlLeft",
    "ControlRight",
    "AltLeft",
    "AltRight",
    "MetaLeft",
    "MetaRight",
    "CapsLock",
    "OSLeft",
    "OSRight",
]);

export function comboFromKeyboardEvent(event: KeyboardEvent): TerminalKeyCombo | null {
    if (!event.code || MODIFIER_CODES.has(event.code)) return null;
    const code = event.code === "NumpadEnter" ? "Enter" : event.code;
    return {
        code,
        ctrl: event.ctrlKey || undefined,
        alt: event.altKey || undefined,
        shift: event.shiftKey || undefined,
        meta: event.metaKey || undefined,
    };
}

export function comboEquals(a: TerminalKeyCombo | null | undefined, b: TerminalKeyCombo | null | undefined): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return (
        a.code === b.code &&
        Boolean(a.ctrl) === Boolean(b.ctrl) &&
        Boolean(a.alt) === Boolean(b.alt) &&
        Boolean(a.shift) === Boolean(b.shift) &&
        Boolean(a.meta) === Boolean(b.meta)
    );
}

export function matchesKeyCombo(event: KeyboardEvent, combo: TerminalKeyCombo | null | undefined): boolean {
    if (!combo) return false;
    const eventCode = event.code === "NumpadEnter" ? "Enter" : event.code;
    const comboCode = combo.code === "NumpadEnter" ? "Enter" : combo.code;
    if (eventCode !== comboCode) return false;
    return (
        Boolean(event.ctrlKey) === Boolean(combo.ctrl) &&
        Boolean(event.altKey) === Boolean(combo.alt) &&
        Boolean(event.shiftKey) === Boolean(combo.shift) &&
        Boolean(event.metaKey) === Boolean(combo.meta)
    );
}

export function matchTerminalShortcutAction(
    event: KeyboardEvent,
    bindings: TerminalShortcutBindings,
): TerminalShortcutActionId | null {
    for (const action of TERMINAL_SHORTCUT_ACTIONS) {
        const pair = bindings[action.id];
        if (matchesKeyCombo(event, pair[0]) || matchesKeyCombo(event, pair[1])) {
            return action.id;
        }
    }
    return null;
}

export function formatKeyCodeLabel(code: string): string {
    if (code.startsWith("Key") && code.length === 4) return code.slice(3);
    if (code.startsWith("Digit") && code.length === 6) return code.slice(5);
    switch (code) {
        case "ArrowLeft": return "←";
        case "ArrowRight": return "→";
        case "ArrowUp": return "↑";
        case "ArrowDown": return "↓";
        case "Enter":
        case "NumpadEnter": return "Enter";
        case "Space": return "Space";
        case "Backspace": return "Backspace";
        case "Delete": return "Del";
        case "Tab": return "Tab";
        case "PageUp": return "PgUp";
        case "PageDown": return "PgDn";
        case "Home": return "Home";
        case "End": return "End";
        case "Minus":
        case "NumpadSubtract": return "-";
        case "Equal": return "=";
        case "NumpadAdd": return "+";
        case "Numpad0": return "Num0";
        case "BracketLeft": return "[";
        case "BracketRight": return "]";
        case "Backslash": return "\\";
        case "Semicolon": return ";";
        case "Quote": return "'";
        case "Comma": return ",";
        case "Period": return ".";
        case "Slash": return "/";
        case "Backquote": return "`";
        default: return code;
    }
}

export function formatKeyComboParts(combo: TerminalKeyCombo, isMac: boolean = isLikelyMac): string[] {
    const parts: string[] = [];
    if (combo.ctrl) parts.push(isMac ? "⌃" : "Ctrl");
    if (combo.alt) parts.push(isMac ? "⌥" : "Alt");
    if (combo.shift) parts.push(isMac ? "⇧" : "Shift");
    if (combo.meta) parts.push(isMac ? "⌘" : "Super");
    parts.push(formatKeyCodeLabel(combo.code));
    return parts;
}

export function formatKeyComboString(combo: TerminalKeyCombo | null | undefined, isMac: boolean = isLikelyMac): string {
    if (!combo) return "";
    const parts = formatKeyComboParts(combo, isMac);
    if (isMac) {
        const mods = parts.slice(0, -1);
        const key = parts[parts.length - 1];
        return `${mods.join("")}${key}`;
    }
    return parts.join("+");
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
    if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
    return Math.min(max, Math.max(min, val));
}

function sanitizeCombo(raw: unknown): TerminalKeyCombo | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.code !== "string" || !obj.code.trim()) return null;
    return {
        code: obj.code.trim(),
        ctrl: obj.ctrl ? true : undefined,
        alt: obj.alt ? true : undefined,
        shift: obj.shift ? true : undefined,
        meta: obj.meta ? true : undefined,
    };
}

function sanitizeSettings(raw: unknown): TerminalSettings {
    if (!raw || typeof raw !== "object") return {...TERMINAL_SETTINGS_DEFAULTS};
    const obj = raw as Record<string, unknown>;

    const cursorStyle: TerminalCursorStyle =
        obj.cursorStyle === "block" || obj.cursorStyle === "bar" || obj.cursorStyle === "underline"
            ? obj.cursorStyle
            : TERMINAL_SETTINGS_DEFAULTS.cursorStyle;

    const tabStripPlacement: TerminalTabStripPlacement =
        obj.tabStripPlacement === "top" ||
        obj.tabStripPlacement === "bottom" ||
        obj.tabStripPlacement === "left" ||
        obj.tabStripPlacement === "right"
            ? obj.tabStripPlacement
            : TERMINAL_SETTINGS_DEFAULTS.tabStripPlacement;

    const customThemes: TerminalThemeDefinition[] = [];
    if (Array.isArray(obj.customThemes)) {
        for (const item of obj.customThemes) {
            if (!item || typeof item !== "object") continue;
            const t = item as Record<string, unknown>;
            if (typeof t.id !== "string" || typeof t.name !== "string" || !t.palette || typeof t.palette !== "object") continue;
            customThemes.push({
                id: t.id,
                name: t.name,
                mode: t.mode === "light" ? "light" : "dark",
                palette: t.palette as TerminalThemeDefinition["palette"],
            });
        }
    }

    const shortcuts: Partial<TerminalShortcutBindings> = {};
    if (obj.shortcuts && typeof obj.shortcuts === "object") {
        const rawShortcuts = obj.shortcuts as Record<string, unknown>;
        for (const action of TERMINAL_SHORTCUT_ACTIONS) {
            const pair = rawShortcuts[action.id];
            if (Array.isArray(pair) && pair.length >= 2) {
                shortcuts[action.id] = [sanitizeCombo(pair[0]), sanitizeCombo(pair[1])];
            }
        }
    }

    return {
        cursorStyle,
        cursorBlink: typeof obj.cursorBlink === "boolean" ? obj.cursorBlink : TERMINAL_SETTINGS_DEFAULTS.cursorBlink,
        fontFamily: typeof obj.fontFamily === "string" && obj.fontFamily.trim()
            ? obj.fontFamily.trim()
            : TERMINAL_SETTINGS_DEFAULTS.fontFamily,
        fontSize: Math.round(clampNumber(obj.fontSize, TERMINAL_SETTINGS_DEFAULTS.fontSize, 10, 28)),
        fontWeight: Math.round(clampNumber(obj.fontWeight, TERMINAL_SETTINGS_DEFAULTS.fontWeight, 100, 900) / 100) * 100,
        lineHeight: Number(clampNumber(obj.lineHeight, TERMINAL_SETTINGS_DEFAULTS.lineHeight, 1.0, 1.8).toFixed(2)),
        fontLigatures: typeof obj.fontLigatures === "boolean" ? obj.fontLigatures : TERMINAL_SETTINGS_DEFAULTS.fontLigatures,
        localFontsEnabled: typeof obj.localFontsEnabled === "boolean"
            ? obj.localFontsEnabled
            : TERMINAL_SETTINGS_DEFAULTS.localFontsEnabled,
        lightThemeId: typeof obj.lightThemeId === "string" && obj.lightThemeId ? obj.lightThemeId : UCLOUD_LIGHT_THEME_ID,
        darkThemeId: typeof obj.darkThemeId === "string" && obj.darkThemeId ? obj.darkThemeId : UCLOUD_DARK_THEME_ID,
        customThemes,
        tabStripPlacement,
        sidebarWidth: Math.round(clampNumber(obj.sidebarWidth, TERMINAL_SETTINGS_DEFAULTS.sidebarWidth, 180, 420)),
        shortcuts,
    };
}

function loadSettingsFromStorage(): TerminalSettings {
    if (typeof window === "undefined") return {...TERMINAL_SETTINGS_DEFAULTS};
    try {
        const raw = window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY);
        if (!raw) return {...TERMINAL_SETTINGS_DEFAULTS};
        return sanitizeSettings(JSON.parse(raw));
    } catch {
        return {...TERMINAL_SETTINGS_DEFAULTS};
    }
}

let cachedSettings: TerminalSettings = loadSettingsFromStorage();
const settingsListeners = new Set<(settings: TerminalSettings) => void>();

registerTerminalThemeResolver(isLight => {
    const themeId = isLight ? cachedSettings.lightThemeId : cachedSettings.darkThemeId;
    const found = findTerminalThemeById(themeId, cachedSettings.customThemes);
    return found ? found.palette : null;
});

function emitSettingsChanged(themeMayHaveChanged: boolean): void {
    for (const listener of settingsListeners) {
        listener(cachedSettings);
    }
    if (themeMayHaveChanged) {
        notifyTerminalThemeListeners();
    }
}

if (typeof window !== "undefined") {
    window.addEventListener("storage", event => {
        if (event.key !== TERMINAL_SETTINGS_STORAGE_KEY && event.key !== null) return;
        cachedSettings = loadSettingsFromStorage();
        emitSettingsChanged(true);
    });
}

export function getTerminalSettings(): TerminalSettings {
    return cachedSettings;
}

export function updateTerminalSettings(
    updater: Partial<TerminalSettings> | ((prev: TerminalSettings) => TerminalSettings),
): TerminalSettings {
    const prev = cachedSettings;
    const nextRaw = typeof updater === "function" ? updater(prev) : {...prev, ...updater};
    const next = sanitizeSettings(nextRaw);
    cachedSettings = next;
    if (typeof window !== "undefined") {
        try {
            window.localStorage.setItem(TERMINAL_SETTINGS_STORAGE_KEY, JSON.stringify(next));
        } catch {
            // ignore quota errors
        }
    }
    const themeChanged =
        prev.lightThemeId !== next.lightThemeId ||
        prev.darkThemeId !== next.darkThemeId ||
        prev.customThemes !== next.customThemes;
    emitSettingsChanged(themeChanged);
    return next;
}

export function subscribeTerminalSettings(listener: (settings: TerminalSettings) => void): () => void {
    settingsListeners.add(listener);
    return () => {
        settingsListeners.delete(listener);
    };
}

export function useTerminalSettings(): TerminalSettings {
    const [settings, setSettings] = useState<TerminalSettings>(() => getTerminalSettings());
    useEffect(() => {
        setSettings(getTerminalSettings());
        return subscribeTerminalSettings(setSettings);
    }, []);
    return settings;
}
