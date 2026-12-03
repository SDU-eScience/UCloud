import {useEffect, useState} from "react";
import {isLikelyMac} from "@/UtilityFunctions";
import jetBrainsMonoUrl from "@/Assets/TerminalFonts/JetBrainsMono-Variable.woff2";
import firaCodeUrl from "@/Assets/TerminalFonts/FiraCode-Variable.woff2";
import geistMonoUrl from "@/Assets/TerminalFonts/GeistMono-Variable.woff2";
import sourceCodeProUrl from "@/Assets/TerminalFonts/SourceCodePro-Variable.woff2";
import {
    findTerminalThemeById,
    notifyTerminalThemeListeners,
    registerTerminalThemeResolver,
    TerminalThemeDefinition,
    UCLOUD_DARK_THEME_ID,
    UCLOUD_LIGHT_THEME_ID,
} from "@/Terminal/Themes";

export interface BundledTerminalFont {
    id: string;
    name: string;
    family: string;
    url: string;
    weightRange: string;
    ligatures: boolean;
    description: string;
}

export const DEFAULT_TERMINAL_FONT_FAMILY = "JetBrains Mono";

export const BUNDLED_TERMINAL_FONTS: BundledTerminalFont[] = [
    {id: "jetbrains-mono", name: "JetBrains Mono", family: "JetBrains Mono", url: jetBrainsMonoUrl, weightRange: "100 800", ligatures: true, description: "Default crisp coding font with ligatures"},
    {id: "fira-code", name: "Fira Code", family: "Fira Code", url: firaCodeUrl, weightRange: "300 700", ligatures: true, description: "Popular monospace with rich operator ligatures"},
    {id: "geist-mono", name: "Geist Mono", family: "Geist Mono", url: geistMonoUrl, weightRange: "100 900", ligatures: true, description: "Clean geometric monospace by Vercel"},
    {id: "source-code-pro", name: "Source Code Pro", family: "Source Code Pro", url: sourceCodeProUrl, weightRange: "200 900", ligatures: false, description: "Balanced technical monospace by Adobe"},
];

interface LocalFontData {
    family: string;
    style?: string;
    blob?: () => Promise<Blob>;
}

export interface SystemFontEntry {
    family: string;
    monospace: boolean;
}

declare global {
    interface Window {
        queryLocalFonts?: () => Promise<LocalFontData[]>;
    }
}

const loadedFontPromises = new Map<string, Promise<void>>();
const loadedLocalFontPromises = new Map<string, Promise<void>>();
let cachedLocalFontsByFamily: Map<string, LocalFontData[]> | null = null;
let cachedSystemFonts: SystemFontEntry[] | null = null;
let inFlightLocalQuery: Promise<SystemFontEntry[]> | null = null;

const WEIGHT_PATTERNS: Array<[RegExp, string]> = [
    [/thin|hairline/, "100"],
    [/extra\s*light|ultra\s*light/, "200"],
    [/light/, "300"],
    [/medium/, "500"],
    [/semi\s*bold|demi\s*bold|\bdemi\b/, "600"],
    [/extra\s*bold|ultra\s*bold|heavy/, "800"],
    [/black|\bultra\b/, "900"],
    [/bold/, "700"],
];

function stripQuotes(value: string): string {
    return value.trim().replace(/^["']|["']$/g, "");
}

export function getTerminalFontFeatureSettings(fontFamily: string, ligaturesEnabled: boolean): string {
    if (!ligaturesEnabled) return '"calt" 0, "liga" 0';
    const primary = stripQuotes(fontFamily.split(",")[0] ?? "").toLowerCase();
    if (primary.startsWith("monaspace")) {
        return '"calt" 1, "liga" 1, "ss01" 1, "ss02" 1, "ss03" 1, "ss04" 1, "ss05" 1, "ss06" 1, "ss07" 1, "ss08" 1, "ss09" 1';
    }
    return '"calt" 1, "liga" 1';
}

export function buildTerminalFontFamilyCss(fontFamily: string): string {
    const trimmed = fontFamily.trim();
    const fallback = `"JetBrains Mono", "Ubuntu Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    if (!trimmed) return fallback;
    if (trimmed.includes(",")) return `${trimmed}, ${fallback}`;
    return `"${stripQuotes(trimmed)}", ${fallback}`;
}

export function supportsLocalFontAccess(): boolean {
    return typeof window !== "undefined" && typeof window.queryLocalFonts === "function";
}

export function getCachedSystemFonts(): SystemFontEntry[] | null {
    return cachedSystemFonts;
}

export async function querySystemFonts(options?: {forceRefresh?: boolean}): Promise<SystemFontEntry[]> {
    if (!supportsLocalFontAccess()) return [];
    if (!options?.forceRefresh && cachedSystemFonts) return cachedSystemFonts;
    if (!options?.forceRefresh && inFlightLocalQuery) return inFlightLocalQuery;

    const request = (async () => {
        const fonts = await window.queryLocalFonts!();
        const byFamily = new Map<string, LocalFontData[]>();
        const displayByKey = new Map<string, string>();
        for (const font of fonts) {
            const family = font.family?.trim();
            if (!family) continue;
            const key = family.toLowerCase();
            if (!displayByKey.has(key)) displayByKey.set(key, family);
            const bucket = byFamily.get(key);
            if (bucket) bucket.push(font);
            else byFamily.set(key, [font]);
        }
        const ctx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null;
        const probes = ["WWWWW", "MMMMM", "00000", "     "];
        const nameMonoRe = /\bmono\b|mono(?=[a-z0-9]|$)|code|consol|courier|menlo|monaco|meslo|iosevka|inconsolata|cascadia|caskaydia|jetbrains|pragmata|monaspace|hasklig|fantasque|lilex|profont|terminus|fixedsys|andale|nerd font/i;
        const entries: SystemFontEntry[] = Array.from(displayByKey.values())
            .map(family => {
                let measured = false;
                if (ctx) {
                    ctx.font = `16px "${stripQuotes(family)}", sans-serif`;
                    const wi = ctx.measureText("iiiii").width;
                    measured = wi > 0 && probes.every(s => Math.abs(wi - ctx.measureText(s).width) < 0.5);
                }
                return {family, monospace: measured || nameMonoRe.test(family)};
            })
            .sort((a, b) => a.family.localeCompare(b.family, undefined, {sensitivity: "base"}));
        if (entries.length > 0) {
            cachedLocalFontsByFamily = byFamily;
            cachedSystemFonts = entries;
        }
        return entries;
    })();

    inFlightLocalQuery = request;
    try {
        return await request;
    } finally {
        if (inFlightLocalQuery === request) inFlightLocalQuery = null;
    }
}

export function ensureTerminalFontLoaded(
    fontFamily: string,
    options?: {allowLocalFontQuery?: boolean},
): Promise<void> {
    if (typeof document === "undefined" || typeof FontFace === "undefined") return Promise.resolve();

    const normalized = stripQuotes(fontFamily).toLowerCase();
    const bundled = BUNDLED_TERMINAL_FONTS.find(f => f.family.toLowerCase() === normalized || f.id === normalized);
    if (bundled) {
        const existing = loadedFontPromises.get(bundled.id);
        if (existing) return existing;
        const promise = (async () => {
            try {
                const face = new FontFace(bundled.family, `url(${bundled.url}) format("woff2")`, {
                    weight: bundled.weightRange,
                    style: "normal",
                    display: "swap",
                    featureSettings: getTerminalFontFeatureSettings(bundled.family, true),
                });
                document.fonts.add(await face.load());
            } catch {
                loadedFontPromises.delete(bundled.id);
            }
        })();
        loadedFontPromises.set(bundled.id, promise);
        return promise;
    }

    const clean = stripQuotes(fontFamily);
    if (!normalized) return Promise.resolve();
    const existingLocal = loadedLocalFontPromises.get(normalized);
    if (existingLocal) return existingLocal;
    if (!cachedLocalFontsByFamily?.has(normalized) && (!options?.allowLocalFontQuery || !supportsLocalFontAccess())) {
        return Promise.resolve();
    }

    const promise = (async () => {
        try {
            if (!cachedLocalFontsByFamily && options?.allowLocalFontQuery) {
                await querySystemFonts().catch(() => []);
            }
            const faces = cachedLocalFontsByFamily?.get(normalized);
            if (!faces || faces.length === 0) {
                loadedLocalFontPromises.delete(normalized);
                return;
            }
            const featureSettings = getTerminalFontFeatureSettings(clean, true);
            const seen = new Set<string>();
            for (const faceData of faces) {
                if (typeof faceData.blob !== "function") continue;
                const rawStyle = (faceData.style ?? "").toLowerCase();
                if (/condensed|narrow|compressed/.test(rawStyle)) continue;
                const style = rawStyle.includes("italic") ? "italic" : rawStyle.includes("oblique") ? "oblique" : "normal";
                const weight = faces.length === 1 ? "100 900" : (WEIGHT_PATTERNS.find(([re]) => re.test(rawStyle))?.[1] ?? "400");
                const key = `${weight}|${style}`;
                if (seen.has(key)) continue;
                seen.add(key);
                try {
                    const buf = await (await faceData.blob()).arrayBuffer();
                    const face = new FontFace(clean, buf, {weight, style, display: "swap", featureSettings});
                    document.fonts.add(await face.load());
                } catch {}
            }
        } catch {
            loadedLocalFontPromises.delete(normalized);
        }
    })();

    loadedLocalFontPromises.set(normalized, promise);
    return promise;
}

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

export const TERMINAL_SHORTCUT_GROUPS = ["Panes", "Tabs", "Sessions", "Terminal"] as const;
export type TerminalShortcutGroupId = typeof TERMINAL_SHORTCUT_GROUPS[number];

export const TERMINAL_SHORTCUT_ACTIONS = [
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
    {id: "folders", group: "Sessions", label: "Attach or detach folders", hint: "Click folder icon"},
    {id: "openSettings", group: "Sessions", label: "Open terminal settings", hint: "Click gear icon"},
    {id: "showShortcuts", group: "Sessions", label: "Show keyboard shortcuts", hint: "Click ? icon"},
    {id: "search", group: "Terminal", label: "Search scrollback"},
    {id: "fontZoomIn", group: "Terminal", label: "Increase font size"},
    {id: "fontZoomOut", group: "Terminal", label: "Decrease font size"},
    {id: "fontZoomReset", group: "Terminal", label: "Reset font size"},
] as const;

export type TerminalShortcutActionId = typeof TERMINAL_SHORTCUT_ACTIONS[number]["id"];
export type TerminalShortcutPair = [TerminalKeyCombo | null, TerminalKeyCombo | null];
export type TerminalShortcutBindings = Record<TerminalShortcutActionId, TerminalShortcutPair>;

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

function modCombo(isMac: boolean, code: string, extra: {alt?: boolean; shift?: boolean} = {}): TerminalKeyCombo {
    return {
        code,
        meta: isMac || undefined,
        ctrl: !isMac || undefined,
        alt: extra.alt || undefined,
        shift: extra.shift || undefined,
    };
}

function dirPair(arrow: string, hjkl: string, mods: Omit<TerminalKeyCombo, "code">): TerminalShortcutPair {
    return [{code: arrow, ...mods}, {code: hjkl, ...mods}];
}

export function getDefaultTerminalShortcuts(isMac: boolean = isLikelyMac): TerminalShortcutBindings {
    const resizeMods: Omit<TerminalKeyCombo, "code"> = {
        meta: isMac || undefined,
        ctrl: !isMac || undefined,
        alt: true,
        shift: true,
    };
    return {
        splitLeft: dirPair("ArrowLeft", "KeyH", {ctrl: true, shift: true}),
        splitRight: dirPair("ArrowRight", "KeyL", {ctrl: true, shift: true}),
        splitUp: dirPair("ArrowUp", "KeyK", {ctrl: true, shift: true}),
        splitDown: dirPair("ArrowDown", "KeyJ", {ctrl: true, shift: true}),
        focusLeft: dirPair("ArrowLeft", "KeyH", {alt: true, shift: true}),
        focusRight: dirPair("ArrowRight", "KeyL", {alt: true, shift: true}),
        focusUp: dirPair("ArrowUp", "KeyK", {alt: true, shift: true}),
        focusDown: dirPair("ArrowDown", "KeyJ", {alt: true, shift: true}),
        resizeLeft: dirPair("ArrowLeft", "KeyH", resizeMods),
        resizeRight: dirPair("ArrowRight", "KeyL", resizeMods),
        resizeUp: dirPair("ArrowUp", "KeyK", resizeMods),
        resizeDown: dirPair("ArrowDown", "KeyJ", resizeMods),
        toggleMaximize: [modCombo(isMac, "Enter", {alt: true}), null],
        closePane: [modCombo(isMac, "KeyW", {alt: true}), null],
        renamePane: [modCombo(isMac, "KeyR", {alt: true, shift: true}), null],
        newTab: [modCombo(isMac, "KeyT", {alt: true}), modCombo(isMac, "Equal", {alt: true})],
        prevTab: [modCombo(isMac, "PageUp", {alt: true}), isMac ? modCombo(true, "BracketLeft", {alt: true}) : {code: "PageUp", alt: true, shift: true}],
        nextTab: [modCombo(isMac, "PageDown", {alt: true}), isMac ? modCombo(true, "BracketRight", {alt: true}) : {code: "PageDown", alt: true, shift: true}],
        closeTab: [modCombo(isMac, "KeyW", {alt: true, shift: true}), null],
        renameTab: [modCombo(isMac, "KeyR", {alt: true}), null],
        sessionSwitcher: [modCombo(isMac, "KeyS", {alt: true}), null],
        folders: [modCombo(isMac, "KeyM", {alt: true}), null],
        openSettings: [modCombo(isMac, "Comma", {alt: true}), null],
        showShortcuts: [modCombo(isMac, "Slash", {alt: true}), null],
        search: [modCombo(isMac, "KeyF", {alt: true}), isMac ? {code: "KeyF", meta: true} : {code: "KeyF", ctrl: true, shift: true}],
        fontZoomIn: [modCombo(isMac, "Equal"), modCombo(isMac, "NumpadAdd")],
        fontZoomOut: [modCombo(isMac, "Minus"), modCombo(isMac, "NumpadSubtract")],
        fontZoomReset: [modCombo(isMac, "Digit0"), modCombo(isMac, "Numpad0")],
    };
}

export function resolveTerminalShortcuts(settings: TerminalSettings, isMac: boolean = isLikelyMac): TerminalShortcutBindings {
    const resolved = {...getDefaultTerminalShortcuts(isMac)};
    for (const action of TERMINAL_SHORTCUT_ACTIONS) {
        const override = settings.shortcuts[action.id];
        if (override) resolved[action.id] = [override[0] ?? null, override[1] ?? null];
    }
    return resolved;
}

const MODIFIER_CODE_RE = /^(Shift|Control|Alt|Meta|OS)(Left|Right)$|^CapsLock$/;

export function comboFromKeyboardEvent(event: KeyboardEvent): TerminalKeyCombo | null {
    if (!event.code || MODIFIER_CODE_RE.test(event.code)) return null;
    return {
        code: event.code === "NumpadEnter" ? "Enter" : event.code,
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
        (a.code === "NumpadEnter" ? "Enter" : a.code) === (b.code === "NumpadEnter" ? "Enter" : b.code) &&
        Boolean(a.ctrl) === Boolean(b.ctrl) &&
        Boolean(a.alt) === Boolean(b.alt) &&
        Boolean(a.shift) === Boolean(b.shift) &&
        Boolean(a.meta) === Boolean(b.meta)
    );
}

export function matchesKeyCombo(event: KeyboardEvent, combo: TerminalKeyCombo | null | undefined): boolean {
    return combo ? comboEquals(comboFromKeyboardEvent(event), combo) : false;
}

export function matchTerminalShortcutAction(event: KeyboardEvent, bindings: TerminalShortcutBindings): TerminalShortcutActionId | null {
    const actual = comboFromKeyboardEvent(event);
    if (!actual) return null;
    for (const action of TERMINAL_SHORTCUT_ACTIONS) {
        const pair = bindings[action.id];
        if (comboEquals(actual, pair[0]) || comboEquals(actual, pair[1])) return action.id;
    }
    return null;
}

const KEY_CODE_LABELS: Record<string, string> = {
    ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
    Enter: "Enter", NumpadEnter: "Enter", Space: "Space", Backspace: "Backspace",
    Delete: "Del", Tab: "Tab", PageUp: "PgUp", PageDown: "PgDn", Home: "Home", End: "End",
    Minus: "-", NumpadSubtract: "-", Equal: "=", NumpadAdd: "+", Numpad0: "Num0",
    BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
    Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`",
};

export function formatKeyComboParts(combo: TerminalKeyCombo, isMac: boolean = isLikelyMac): string[] {
    const parts: string[] = [];
    if (combo.ctrl) parts.push(isMac ? "⌃" : "Ctrl");
    if (combo.alt) parts.push(isMac ? "⌥" : "Alt");
    if (combo.shift) parts.push(isMac ? "⇧" : "Shift");
    if (combo.meta) parts.push(isMac ? "⌘" : "Super");
    const label = combo.code.startsWith("Key") && combo.code.length === 4
        ? combo.code.slice(3)
        : combo.code.startsWith("Digit") && combo.code.length === 6
            ? combo.code.slice(5)
            : (KEY_CODE_LABELS[combo.code] ?? combo.code);
    parts.push(label);
    return parts;
}

export function formatKeyComboString(combo: TerminalKeyCombo | null | undefined, isMac: boolean = isLikelyMac): string {
    if (!combo) return "";
    const parts = formatKeyComboParts(combo, isMac);
    return isMac ? parts.join("") : parts.join("+");
}

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
    return typeof val === "number" && Number.isFinite(val) ? Math.min(max, Math.max(min, val)) : fallback;
}

function sanitizeCombo(raw: unknown): TerminalKeyCombo | null {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.code !== "string" || !o.code.trim()) return null;
    return {code: o.code.trim(), ctrl: o.ctrl ? true : undefined, alt: o.alt ? true : undefined, shift: o.shift ? true : undefined, meta: o.meta ? true : undefined};
}

function sanitizeSettings(raw: unknown): TerminalSettings {
    const d = TERMINAL_SETTINGS_DEFAULTS;
    if (!raw || typeof raw !== "object") return {...d};
    const o = raw as Record<string, unknown>;

    const customThemes: TerminalThemeDefinition[] = Array.isArray(o.customThemes)
        ? o.customThemes.flatMap(item => {
            if (!item || typeof item !== "object") return [];
            const t = item as Record<string, unknown>;
            if (typeof t.id !== "string" || typeof t.name !== "string" || !t.palette || typeof t.palette !== "object") return [];
            return [{id: t.id, name: t.name, mode: t.mode === "light" ? "light" as const : "dark" as const, palette: t.palette as TerminalThemeDefinition["palette"]}];
        })
        : [];

    const shortcuts: Partial<TerminalShortcutBindings> = {};
    if (o.shortcuts && typeof o.shortcuts === "object") {
        const rawShortcuts = o.shortcuts as Record<string, unknown>;
        for (const action of TERMINAL_SHORTCUT_ACTIONS) {
            const pair = rawShortcuts[action.id];
            if (Array.isArray(pair) && pair.length >= 2) {
                shortcuts[action.id] = [sanitizeCombo(pair[0]), sanitizeCombo(pair[1])];
            }
        }
    }

    return {
        cursorStyle: o.cursorStyle === "bar" || o.cursorStyle === "underline" || o.cursorStyle === "block" ? o.cursorStyle : d.cursorStyle,
        cursorBlink: typeof o.cursorBlink === "boolean" ? o.cursorBlink : d.cursorBlink,
        fontFamily: typeof o.fontFamily === "string" && o.fontFamily.trim() ? o.fontFamily.trim() : d.fontFamily,
        fontSize: Math.round(clampNum(o.fontSize, d.fontSize, 10, 28)),
        fontWeight: Math.round(clampNum(o.fontWeight, d.fontWeight, 100, 900) / 100) * 100,
        lineHeight: Number(clampNum(o.lineHeight, d.lineHeight, 1.0, 1.8).toFixed(2)),
        fontLigatures: typeof o.fontLigatures === "boolean" ? o.fontLigatures : d.fontLigatures,
        localFontsEnabled: typeof o.localFontsEnabled === "boolean" ? o.localFontsEnabled : d.localFontsEnabled,
        lightThemeId: typeof o.lightThemeId === "string" && o.lightThemeId.trim() ? o.lightThemeId.trim() : UCLOUD_LIGHT_THEME_ID,
        darkThemeId: typeof o.darkThemeId === "string" && o.darkThemeId.trim() ? o.darkThemeId.trim() : UCLOUD_DARK_THEME_ID,
        customThemes,
        tabStripPlacement: o.tabStripPlacement === "bottom" || o.tabStripPlacement === "left" || o.tabStripPlacement === "right" || o.tabStripPlacement === "top" ? o.tabStripPlacement : d.tabStripPlacement,
        sidebarWidth: Math.round(clampNum(o.sidebarWidth, d.sidebarWidth, 180, 420)),
        shortcuts,
    };
}

function loadSettingsFromStorage(): TerminalSettings {
    if (typeof window === "undefined") return {...TERMINAL_SETTINGS_DEFAULTS};
    try {
        const raw = window.localStorage.getItem(TERMINAL_SETTINGS_STORAGE_KEY);
        return raw ? sanitizeSettings(JSON.parse(raw)) : {...TERMINAL_SETTINGS_DEFAULTS};
    } catch {
        return {...TERMINAL_SETTINGS_DEFAULTS};
    }
}

let cachedSettings: TerminalSettings = loadSettingsFromStorage();
const settingsListeners = new Set<(settings: TerminalSettings) => void>();

registerTerminalThemeResolver(isLight => {
    const themeId = isLight ? cachedSettings.lightThemeId : cachedSettings.darkThemeId;
    return findTerminalThemeById(themeId, cachedSettings.customThemes)?.palette ?? null;
});

function emitSettingsChanged(themeMayHaveChanged: boolean): void {
    for (const listener of settingsListeners) listener(cachedSettings);
    if (themeMayHaveChanged) notifyTerminalThemeListeners();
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
    const next = sanitizeSettings(typeof updater === "function" ? updater(prev) : {...prev, ...updater});
    cachedSettings = next;
    if (typeof window !== "undefined") {
        try {
            window.localStorage.setItem(TERMINAL_SETTINGS_STORAGE_KEY, JSON.stringify(next));
        } catch {}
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
