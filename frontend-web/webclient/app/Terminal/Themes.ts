import type {CSSProperties} from "react";
import {useEffect, useState} from "react";
import {isLightThemeStored, toggleCssColors} from "@/UtilityFunctions";
import {addThemeListener} from "@/ui-components/theme";

export interface TerminalPalette {
    background: string;
    foreground: string;
    cursor: string;
    cursorAccent: string;
    selectionBackground: string;
    selectionForeground: string;
    black: string;
    red: string;
    green: string;
    yellow: string;
    blue: string;
    magenta: string;
    cyan: string;
    white: string;
    brightBlack: string;
    brightRed: string;
    brightGreen: string;
    brightYellow: string;
    brightBlue: string;
    brightMagenta: string;
    brightCyan: string;
    brightWhite: string;
}

export interface TerminalThemeDefinition {
    id: string;
    name: string;
    mode: "dark" | "light";
    builtIn?: boolean;
    palette: TerminalPalette;
}

export const UCLOUD_DARK_THEME_ID = "ucloud-dark";
export const UCLOUD_LIGHT_THEME_ID = "ucloud-light";

export const PALETTE_ANSI_KEYS: Array<keyof TerminalPalette> = [
    "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];

type ThemeSpec = [
    id: string,
    name: string,
    mode: "dark" | "light",
    base: [string, string, string, string, string, string, string, string, string, string, string, string, string, string],
    bright6?: [string, string, string, string, string, string],
    overrides?: {cursorAccent?: string; selectionForeground?: string},
];

function buildTheme([id, name, mode, c, b, ov]: ThemeSpec): TerminalThemeDefinition {
    const [background, foreground, cursor, selectionBackground, black, red, green, yellow, blue, magenta, cyan, white, brightBlack, brightWhite] = c;
    return {
        id,
        name,
        mode,
        builtIn: true,
        palette: {
            background,
            foreground,
            cursor,
            cursorAccent: ov?.cursorAccent ?? background,
            selectionBackground,
            selectionForeground: ov?.selectionForeground ?? foreground,
            black,
            red,
            green,
            yellow,
            blue,
            magenta,
            cyan,
            white,
            brightBlack,
            brightRed: b?.[0] ?? red,
            brightGreen: b?.[1] ?? green,
            brightYellow: b?.[2] ?? yellow,
            brightBlue: b?.[3] ?? blue,
            brightMagenta: b?.[4] ?? magenta,
            brightCyan: b?.[5] ?? cyan,
            brightWhite,
        },
    };
}

const THEME_SPECS: ThemeSpec[] = [
    [UCLOUD_DARK_THEME_ID, "UCloud Default (Dark)", "dark", ["#000000", "#f0f3f6", "#58a6ff", "#264f78", "#1c2128", "#ff7b72", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#c9d1d9", "#6e7681", "#ffffff"], ["#ffa198", "#7ee787", "#f2cc60", "#a5d6ff", "#e2c5ff", "#7ce0e8"], {selectionForeground: "#ffffff"}],
    [UCLOUD_LIGHT_THEME_ID, "UCloud Default (Light)", "light", ["#ffffff", "#1f2328", "#0969da", "#b6d7ff", "#24292f", "#cf222e", "#1a7f37", "#9a6700", "#0969da", "#8250df", "#1b7c83", "#6e7781", "#57606a", "#8c959f"], ["#a40e26", "#2da44e", "#bf8700", "#218bff", "#a475f9", "#3192aa"]],
    ["tokyo-night", "Tokyo Night", "dark", ["#1a1b26", "#c0caf5", "#c0caf5", "#33467c", "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6", "#414868", "#c0caf5"]],
    ["tokyo-night-storm", "Tokyo Night Storm", "dark", ["#24283b", "#c0caf5", "#c0caf5", "#364a82", "#1d202f", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6", "#414868", "#c0caf5"]],
    ["catppuccin-mocha", "Catppuccin Mocha", "dark", ["#1e1e2e", "#cdd6f4", "#f5e0dc", "#585b70", "#45475a", "#f38ba8", "#a6e3a1", "#f9e2af", "#89b4fa", "#f5c2e7", "#94e2d5", "#bac2de", "#585b70", "#a6adc8"]],
    ["catppuccin-macchiato", "Catppuccin Macchiato", "dark", ["#24273a", "#cad3f5", "#f4dbd6", "#5b6078", "#494d64", "#ed8796", "#a6da95", "#eed49f", "#8aadf4", "#f5bde6", "#8bd5ca", "#b8c0e0", "#5b6078", "#a5adcb"]],
    ["gruvbox-dark", "Gruvbox Dark", "dark", ["#282828", "#ebdbb2", "#ebdbb2", "#504945", "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984", "#928374", "#ebdbb2"], ["#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c"]],
    ["nord", "Nord", "dark", ["#2e3440", "#d8dee9", "#d8dee9", "#4c566a", "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0", "#4c566a", "#eceff4"], ["#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb"], {selectionForeground: "#eceff4"}],
    ["dracula", "Dracula", "dark", ["#282a36", "#f8f8f2", "#f8f8f2", "#44475a", "#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2", "#6272a4", "#ffffff"], ["#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff"]],
    ["one-dark", "One Dark", "dark", ["#282c34", "#abb2bf", "#528bff", "#3e4451", "#282c34", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#abb2bf", "#5c6370", "#ffffff"]],
    ["rose-pine", "Rosé Pine", "dark", ["#191724", "#e0def4", "#524f67", "#403d52", "#26233a", "#eb6f92", "#31748f", "#f6c177", "#9ccfd8", "#c4a7e7", "#ebbcba", "#e0def4", "#6e6a86", "#e0def4"], undefined, {cursorAccent: "#e0def4"}],
    ["kanagawa", "Kanagawa Wave", "dark", ["#1f1f28", "#dcd7ba", "#c8c093", "#2d4f67", "#090618", "#c34043", "#76946a", "#c0a36e", "#7e9cd8", "#957fb8", "#6a9589", "#c8c093", "#727169", "#dcd7ba"], ["#e82424", "#98bb6c", "#e6c384", "#7fb4ca", "#938aa9", "#7aa89f"], {selectionForeground: "#c8c093"}],
    ["solarized-dark", "Solarized Dark", "dark", ["#002b36", "#839496", "#93a1a1", "#073642", "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#586e75", "#fdf6e3"], ["#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1"], {selectionForeground: "#93a1a1"}],
    ["everforest-dark", "Everforest Dark", "dark", ["#2d353b", "#d3c6aa", "#d3c6aa", "#543a48", "#475258", "#e67e80", "#a7c080", "#dbbc7f", "#7fbbb3", "#d699b6", "#83c092", "#d3c6aa", "#56635f", "#e6d8be"]],
    ["ayu-dark", "Ayu Dark", "dark", ["#0b0e14", "#bfbdb6", "#e6b450", "#1b3a5b", "#11151c", "#ea6c73", "#7fd962", "#f9af4f", "#53bdfa", "#cda1fa", "#90e1c6", "#c7c7c7", "#686868", "#ffffff"], ["#f07178", "#aad94c", "#ffb454", "#59c2ff", "#d2a6ff", "#95e6cb"]],
    ["catppuccin-latte", "Catppuccin Latte", "light", ["#eff1f5", "#4c4f69", "#dc8a78", "#acb0be", "#5c5f77", "#d20f39", "#40a02b", "#df8e1d", "#1e66f5", "#ea76cb", "#179299", "#acb0be", "#6c6f85", "#bcc0cc"]],
    ["tokyo-night-day", "Tokyo Night Day", "light", ["#e1e2e7", "#3760bf", "#3760bf", "#b6bfe2", "#b4b5b9", "#f52a65", "#587539", "#8c6c3e", "#2e7de9", "#9854f1", "#007197", "#6172b0", "#a1a6c5", "#3760bf"]],
    ["gruvbox-light", "Gruvbox Light", "light", ["#fbf1c7", "#3c3836", "#3c3836", "#d5c4a1", "#fbf1c7", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#7c6f64", "#928374", "#3c3836"], ["#9d0006", "#79740e", "#b57614", "#076678", "#8f3f71", "#427b58"]],
    ["solarized-light", "Solarized Light", "light", ["#fdf6e3", "#657b83", "#586e75", "#eee8d5", "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5", "#002b36", "#fdf6e3"], ["#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1"], {selectionForeground: "#586e75"}],
    ["rose-pine-dawn", "Rosé Pine Dawn", "light", ["#faf4ed", "#575279", "#cecacd", "#dfdad9", "#f2e9e1", "#b4637a", "#286983", "#ea9d34", "#56949f", "#907aa9", "#d7827e", "#575279", "#9893a5", "#575279"], undefined, {cursorAccent: "#575279"}],
    ["one-light", "One Light", "light", ["#fafafa", "#383a42", "#526fff", "#d4d7de", "#383a42", "#e45649", "#50a14f", "#c18401", "#4078f2", "#a626a4", "#0184bc", "#a0a1a7", "#696c77", "#383a42"]],
    ["ayu-light", "Ayu Light", "light", ["#f8f9fa", "#5c6166", "#ffaa33", "#d1e4f4", "#000000", "#f07171", "#6cbf43", "#eba400", "#399ee6", "#a37acc", "#4cbf99", "#c7c7c7", "#686868", "#5c6166"], ["#f07171", "#86b300", "#f2ae49", "#399ee6", "#a37acc", "#4cbf99"]],
];

export const curatedTerminalThemes: TerminalThemeDefinition[] = THEME_SPECS.map(buildTheme);

export const terminalThemes: {light: TerminalPalette; dark: TerminalPalette} = {
    dark: curatedTerminalThemes[0].palette,
    light: curatedTerminalThemes[1].palette,
};

export function normalizeHexColor(value: string): string | null {
    const t = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(t)) return t.toLowerCase();
    if (/^[0-9a-f]{6}$/i.test(t)) return `#${t.toLowerCase()}`;
    if (/^#[0-9a-f]{3}$/i.test(t)) return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
    if (/^#[0-9a-f]{8}$/i.test(t)) return t.slice(0, 7).toLowerCase();
    const rgb = t.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgb) return null;
    const h = (n: string) => Math.max(0, Math.min(255, Number.parseInt(n, 10))).toString(16).padStart(2, "0");
    return `#${h(rgb[1])}${h(rgb[2])}${h(rgb[3])}`;
}

export function parseHexRgb(color: string): [number, number, number] | null {
    const hex = normalizeHexColor(color);
    if (!hex) return null;
    return [
        Number.parseInt(hex.slice(1, 3), 16),
        Number.parseInt(hex.slice(3, 5), 16),
        Number.parseInt(hex.slice(5, 7), 16),
    ];
}

export function isHexColorLight(color: string): boolean {
    const rgb = parseHexRgb(color);
    if (!rgb) return false;
    return (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 > 0.56;
}

export function buildTerminalWorkspaceThemeStyle(palette: TerminalPalette): CSSProperties {
    const themeIsLight = isHexColorLight(palette.background);
    return {
        backgroundColor: palette.background,
        color: palette.foreground,
        "--ws-bg": palette.background,
        "--ws-fg": palette.foreground,
        "--ws-fg-secondary": `color-mix(in srgb, ${palette.foreground} 66%, ${palette.background})`,
        "--ws-surface": `color-mix(in srgb, ${palette.foreground} ${themeIsLight ? "4%" : "5%"}, ${palette.background})`,
        "--ws-border": `color-mix(in srgb, ${palette.foreground} ${themeIsLight ? "24%" : "26%"}, ${palette.background})`,
        "--ws-border-hover": `color-mix(in srgb, ${palette.foreground} ${themeIsLight ? "40%" : "42%"}, ${palette.background})`,
        "--ws-hover": `color-mix(in srgb, ${palette.foreground} ${themeIsLight ? "7%" : "9%"}, ${palette.background})`,
        "--ws-active": `color-mix(in srgb, ${palette.foreground} ${themeIsLight ? "12%" : "15%"}, ${palette.background})`,
    } as CSSProperties;
}

export function isRelativeColorLight(color: string): boolean | null {
    const rgb = parseHexRgb(color);
    if (!rgb) return null;
    const lin = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]) > 0.19;
}

export function pickMaximizeAccentColors(palette: TerminalPalette): {bg: string; fg: string} {
    const brightRgb = parseHexRgb(palette.brightBlue);
    const baseRgb = parseHexRgb(palette.blue);
    const brightChroma = brightRgb ? Math.max(...brightRgb) - Math.min(...brightRgb) : 0;
    const baseChroma = baseRgb ? Math.max(...baseRgb) - Math.min(...baseRgb) : 0;
    const bg = brightRgb && (brightChroma >= 25 || brightChroma >= baseChroma)
        ? palette.brightBlue
        : palette.blue || palette.brightBlue;

    if (isHexColorLight(bg)) {
        const bgRgb = parseHexRgb(palette.background);
        const bgLuma = bgRgb ? (0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2]) / 255 : 1;
        return {bg, fg: bgLuma < 0.25 ? palette.background : "#111418"};
    }
    return {bg, fg: "#ffffff"};
}

const IMPORT_BASE_KEYS: Record<string, keyof TerminalPalette> = {
    background: "background",
    bg: "background",
    "background color": "background",
    foreground: "foreground",
    fg: "foreground",
    "foreground color": "foreground",
    cursor: "cursor",
    cursorcolor: "cursor",
    "cursor-color": "cursor",
    "cursor color": "cursor",
    cursoraccent: "cursorAccent",
    cursortext: "cursorAccent",
    "cursor-text": "cursorAccent",
    "cursor-accent": "cursorAccent",
    "cursor text color": "cursorAccent",
    selectionbackground: "selectionBackground",
    "selection-background": "selectionBackground",
    selection: "selectionBackground",
    "selection color": "selectionBackground",
    selectionforeground: "selectionForeground",
    "selection-foreground": "selectionForeground",
    "selected text color": "selectionForeground",
    purple: "magenta",
    brightpurple: "brightMagenta",
};

function resolveImportKey(rawKey: string): keyof TerminalPalette | undefined {
    const lower = rawKey.trim().toLowerCase();
    if (IMPORT_BASE_KEYS[lower]) return IMPORT_BASE_KEYS[lower];
    const ansiIdx = PALETTE_ANSI_KEYS.findIndex(k => k.toLowerCase() === lower);
    if (ansiIdx >= 0) return PALETTE_ANSI_KEYS[ansiIdx];
    const m = lower.match(/^(?:color|ansi)\s*(\d+)(?:\s+color)?$/);
    if (m) {
        const idx = Number.parseInt(m[1], 10);
        if (idx >= 0 && idx < 16) return PALETTE_ANSI_KEYS[idx];
    }
    return undefined;
}

function finalizeThemeImport(
    partial: Partial<TerminalPalette>,
    name: string,
    fileName?: string,
    explicitMode?: "dark" | "light",
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | null {
    if (Object.values(partial).filter(Boolean).length < 2) return null;
    const mode: "dark" | "light" = explicitMode
        ?? (partial.background ? (isHexColorLight(partial.background) ? "light" : "dark") : "dark");
    const fallback = mode === "light" ? terminalThemes.light : terminalThemes.dark;
    const palette: TerminalPalette = {
        ...fallback,
        ...partial,
        cursor: partial.cursor ?? partial.foreground ?? fallback.cursor,
        cursorAccent: partial.cursorAccent ?? partial.background ?? fallback.cursorAccent,
        selectionForeground: partial.selectionForeground ?? partial.foreground ?? fallback.selectionForeground,
    };
    const fallbackName = fileName
        ? (fileName.replace(/\.(itermcolors|json|conf|txt)$/i, "").replace(/[-_]+/g, " ").trim() || "Imported Theme")
        : "Imported Theme";
    return {name: name.trim() || fallbackName, mode, palette};
}

function parseJsonTheme(raw: string, fileName?: string) {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const root = parsed as Record<string, unknown>;
    const src = (root.palette && typeof root.palette === "object" ? root.palette : root) as Record<string, unknown>;
    const partial: Partial<TerminalPalette> = {};
    for (const obj of [root, src]) {
        for (const [k, v] of Object.entries(obj)) {
            if (typeof v !== "string") continue;
            const target = resolveImportKey(k);
            const hex = target ? normalizeHexColor(v) : null;
            if (target && hex) partial[target] = hex;
        }
    }
    if (Array.isArray(root.colors)) {
        for (let i = 0; i < Math.min(16, root.colors.length); i++) {
            const hex = typeof root.colors[i] === "string" ? normalizeHexColor(root.colors[i]) : null;
            if (hex) partial[PALETTE_ANSI_KEYS[i]] = hex;
        }
    }
    const mode = root.mode === "light" || root.mode === "dark" ? root.mode : undefined;
    return finalizeThemeImport(partial, typeof root.name === "string" ? root.name : "", fileName, mode);
}

function parseItermColorsTheme(raw: string, fileName?: string) {
    if ((!raw.includes("<plist") && !raw.includes("Red Component")) || typeof DOMParser === "undefined") return null;
    const doc = new DOMParser().parseFromString(raw, "application/xml");
    const rootDict = doc.querySelector("parsererror") ? null : doc.querySelector("plist > dict");
    if (!rootDict) return null;

    const partial: Partial<TerminalPalette> = {};
    const children = Array.from(rootDict.children);
    for (let i = 0; i < children.length - 1; i++) {
        if (children[i].tagName !== "key" || children[i + 1].tagName !== "dict") continue;
        const target = resolveImportKey(children[i].textContent ?? "");
        if (!target) continue;
        const sub = Array.from(children[i + 1].children);
        const rgb: [number | null, number | null, number | null] = [null, null, null];
        for (let j = 0; j < sub.length - 1; j++) {
            if (sub[j].tagName !== "key") continue;
            const key = sub[j].textContent?.trim();
            const val = Number.parseFloat(sub[j + 1].textContent?.trim() ?? "");
            if (!Number.isFinite(val)) continue;
            if (key === "Red Component") rgb[0] = val;
            else if (key === "Green Component") rgb[1] = val;
            else if (key === "Blue Component") rgb[2] = val;
        }
        if (rgb[0] !== null && rgb[1] !== null && rgb[2] !== null) {
            const h = (c: number) => Math.max(0, Math.min(255, Math.round(c * 255))).toString(16).padStart(2, "0");
            partial[target] = `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
        }
    }
    return finalizeThemeImport(partial, "", fileName);
}

function parseGhosttyTheme(raw: string, fileName?: string) {
    const partial: Partial<TerminalPalette> = {};
    let parsedName = "";
    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("#")) {
            const hint = line.match(/^#\s*(?:theme|name)\s*:\s*(.+)$/i);
            if (hint && !parsedName) parsedName = hint[1].trim();
            continue;
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx < 0) continue;
        const key = line.slice(0, eqIdx).trim().toLowerCase();
        const val = line.slice(eqIdx + 1).trim();
        if (key === "palette") {
            const palEq = val.indexOf("=");
            if (palEq < 0) continue;
            const idx = Number.parseInt(val.slice(0, palEq).trim(), 10);
            const hex = normalizeHexColor(val.slice(palEq + 1).trim());
            if (hex && idx >= 0 && idx < 16) partial[PALETTE_ANSI_KEYS[idx]] = hex;
            continue;
        }
        const target = resolveImportKey(key);
        const hex = target ? normalizeHexColor(val) : null;
        if (target && hex) partial[target] = hex;
    }
    return finalizeThemeImport(partial, parsedName, fileName);
}

export function parseImportedTerminalTheme(
    rawText: string,
    fileName?: string,
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | {error: string} {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return {error: "Paste theme content or upload a Ghostty, iTerm2 (.itermcolors), or JSON file."};
    }
    return (
        parseJsonTheme(trimmed, fileName)
        ?? parseItermColorsTheme(trimmed, fileName)
        ?? parseGhosttyTheme(trimmed, fileName)
        ?? {error: "Could not parse theme. Supported formats: Ghostty config, iTerm2 (.itermcolors), and JSON."}
    );
}

export function findTerminalThemeById(
    themeId: string,
    customThemes: TerminalThemeDefinition[] = [],
): TerminalThemeDefinition | undefined {
    return customThemes.find(t => t.id === themeId) ?? curatedTerminalThemes.find(t => t.id === themeId);
}

export function isTerminalLightTheme(): boolean {
    if (typeof document !== "undefined") {
        if (document.documentElement.classList.contains("dark")) return false;
        if (document.documentElement.classList.contains("light")) return true;
    }
    return isLightThemeStored();
}

type ThemeOverrideResolver = (isLight: boolean) => TerminalPalette | null;
let activeThemeResolver: ThemeOverrideResolver | null = null;
const themeListeners = new Set<() => void>();
let domObserversInstalled = false;

export function registerTerminalThemeResolver(resolver: ThemeOverrideResolver): void {
    activeThemeResolver = resolver;
}

export function notifyTerminalThemeListeners(): void {
    for (const listener of themeListeners) listener();
}

export function getActiveTerminalTheme(): TerminalPalette {
    const isLight = isTerminalLightTheme();
    return activeThemeResolver?.(isLight) ?? (isLight ? terminalThemes.light : terminalThemes.dark);
}

function readCssColor(variable: string, fallback: string, element?: HTMLElement | null): string {
    if (typeof document === "undefined") return fallback;
    const target = element ?? document.documentElement;
    const raw = getComputedStyle(target).getPropertyValue(variable).trim();
    return normalizeHexColor(raw) ?? fallback;
}

export function getSurfaceTerminalTheme(element?: HTMLElement | null): TerminalPalette {
    const isLight = isTerminalLightTheme();
    const base = isLight ? terminalThemes.light : terminalThemes.dark;
    const background = readCssColor("--backgroundCard", base.background, element);
    const foreground = readCssColor("--textPrimary", base.foreground, element);
    return {
        ...base,
        background,
        foreground,
        cursor: foreground,
        cursorAccent: background,
    };
}

function ensureDomThemeObservers(): void {
    if (domObserversInstalled || typeof window === "undefined") return;
    domObserversInstalled = true;
    addThemeListener("terminal-engine-theme-global", notifyTerminalThemeListeners);
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
        new MutationObserver(notifyTerminalThemeListeners).observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["class"],
        });
    }
    window.addEventListener("storage", event => {
        if (event.key !== "theme" && event.key !== null) return;
        toggleCssColors(isLightThemeStored());
        notifyTerminalThemeListeners();
    });
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    mq?.addEventListener?.("change", () => {
        if (window.localStorage.getItem("theme") !== null) return;
        toggleCssColors(isLightThemeStored());
        notifyTerminalThemeListeners();
    });
}

export function subscribeTerminalThemeChange(listener: () => void): () => void {
    ensureDomThemeObservers();
    themeListeners.add(listener);
    return () => {
        themeListeners.delete(listener);
    };
}

export function useTerminalTheme(): TerminalPalette {
    const [palette, setPalette] = useState<TerminalPalette>(() => getActiveTerminalTheme());
    useEffect(() => {
        setPalette(getActiveTerminalTheme());
        return subscribeTerminalThemeChange(() => setPalette(getActiveTerminalTheme()));
    }, []);
    return palette;
}
