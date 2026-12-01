import {isLightThemeStored, toggleCssColors} from "@/UtilityFunctions";
import {addThemeListener, removeThemeListener} from "@/ui-components/theme";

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

export const terminalThemes: {light: TerminalPalette; dark: TerminalPalette} = {
    dark: {
        background: "#000000",
        foreground: "#f0f3f6",
        cursor: "#58a6ff",
        cursorAccent: "#000000",
        selectionBackground: "#264f78",
        selectionForeground: "#ffffff",
        black: "#1c2128",
        red: "#ff7b72",
        green: "#56d364",
        yellow: "#e3b341",
        blue: "#79c0ff",
        magenta: "#d2a8ff",
        cyan: "#56d4dd",
        white: "#c9d1d9",
        brightBlack: "#6e7681",
        brightRed: "#ffa198",
        brightGreen: "#7ee787",
        brightYellow: "#f2cc60",
        brightBlue: "#a5d6ff",
        brightMagenta: "#e2c5ff",
        brightCyan: "#7ce0e8",
        brightWhite: "#ffffff",
    },
    light: {
        background: "#ffffff",
        foreground: "#1f2328",
        cursor: "#0969da",
        cursorAccent: "#ffffff",
        selectionBackground: "#b6d7ff",
        selectionForeground: "#1f2328",
        black: "#24292f",
        red: "#cf222e",
        green: "#1a7f37",
        yellow: "#9a6700",
        blue: "#0969da",
        magenta: "#8250df",
        cyan: "#1b7c83",
        white: "#6e7781",
        brightBlack: "#57606a",
        brightRed: "#a40e26",
        brightGreen: "#2da44e",
        brightYellow: "#bf8700",
        brightBlue: "#218bff",
        brightMagenta: "#a475f9",
        brightCyan: "#3192aa",
        brightWhite: "#8c959f",
    },
};

export const curatedTerminalThemes: TerminalThemeDefinition[] = [
    {
        id: UCLOUD_DARK_THEME_ID,
        name: "UCloud Default (Dark)",
        mode: "dark",
        builtIn: true,
        palette: terminalThemes.dark,
    },
    {
        id: UCLOUD_LIGHT_THEME_ID,
        name: "UCloud Default (Light)",
        mode: "light",
        builtIn: true,
        palette: terminalThemes.light,
    },
    {
        id: "tokyo-night",
        name: "Tokyo Night",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#1a1b26",
            foreground: "#c0caf5",
            cursor: "#c0caf5",
            cursorAccent: "#1a1b26",
            selectionBackground: "#33467c",
            selectionForeground: "#c0caf5",
            black: "#15161e",
            red: "#f7768e",
            green: "#9ece6a",
            yellow: "#e0af68",
            blue: "#7aa2f7",
            magenta: "#bb9af7",
            cyan: "#7dcfff",
            white: "#a9b1d6",
            brightBlack: "#414868",
            brightRed: "#f7768e",
            brightGreen: "#9ece6a",
            brightYellow: "#e0af68",
            brightBlue: "#7aa2f7",
            brightMagenta: "#bb9af7",
            brightCyan: "#7dcfff",
            brightWhite: "#c0caf5",
        },
    },
    {
        id: "tokyo-night-storm",
        name: "Tokyo Night Storm",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#24283b",
            foreground: "#c0caf5",
            cursor: "#c0caf5",
            cursorAccent: "#24283b",
            selectionBackground: "#364a82",
            selectionForeground: "#c0caf5",
            black: "#1d202f",
            red: "#f7768e",
            green: "#9ece6a",
            yellow: "#e0af68",
            blue: "#7aa2f7",
            magenta: "#bb9af7",
            cyan: "#7dcfff",
            white: "#a9b1d6",
            brightBlack: "#414868",
            brightRed: "#f7768e",
            brightGreen: "#9ece6a",
            brightYellow: "#e0af68",
            brightBlue: "#7aa2f7",
            brightMagenta: "#bb9af7",
            brightCyan: "#7dcfff",
            brightWhite: "#c0caf5",
        },
    },
    {
        id: "catppuccin-mocha",
        name: "Catppuccin Mocha",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#1e1e2e",
            foreground: "#cdd6f4",
            cursor: "#f5e0dc",
            cursorAccent: "#1e1e2e",
            selectionBackground: "#585b70",
            selectionForeground: "#cdd6f4",
            black: "#45475a",
            red: "#f38ba8",
            green: "#a6e3a1",
            yellow: "#f9e2af",
            blue: "#89b4fa",
            magenta: "#f5c2e7",
            cyan: "#94e2d5",
            white: "#bac2de",
            brightBlack: "#585b70",
            brightRed: "#f38ba8",
            brightGreen: "#a6e3a1",
            brightYellow: "#f9e2af",
            brightBlue: "#89b4fa",
            brightMagenta: "#f5c2e7",
            brightCyan: "#94e2d5",
            brightWhite: "#a6adc8",
        },
    },
    {
        id: "catppuccin-macchiato",
        name: "Catppuccin Macchiato",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#24273a",
            foreground: "#cad3f5",
            cursor: "#f4dbd6",
            cursorAccent: "#24273a",
            selectionBackground: "#5b6078",
            selectionForeground: "#cad3f5",
            black: "#494d64",
            red: "#ed8796",
            green: "#a6da95",
            yellow: "#eed49f",
            blue: "#8aadf4",
            magenta: "#f5bde6",
            cyan: "#8bd5ca",
            white: "#b8c0e0",
            brightBlack: "#5b6078",
            brightRed: "#ed8796",
            brightGreen: "#a6da95",
            brightYellow: "#eed49f",
            brightBlue: "#8aadf4",
            brightMagenta: "#f5bde6",
            brightCyan: "#8bd5ca",
            brightWhite: "#a5adcb",
        },
    },
    {
        id: "gruvbox-dark",
        name: "Gruvbox Dark",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#282828",
            foreground: "#ebdbb2",
            cursor: "#ebdbb2",
            cursorAccent: "#282828",
            selectionBackground: "#504945",
            selectionForeground: "#ebdbb2",
            black: "#282828",
            red: "#cc241d",
            green: "#98971a",
            yellow: "#d79921",
            blue: "#458588",
            magenta: "#b16286",
            cyan: "#689d6a",
            white: "#a89984",
            brightBlack: "#928374",
            brightRed: "#fb4934",
            brightGreen: "#b8bb26",
            brightYellow: "#fabd2f",
            brightBlue: "#83a598",
            brightMagenta: "#d3869b",
            brightCyan: "#8ec07c",
            brightWhite: "#ebdbb2",
        },
    },
    {
        id: "nord",
        name: "Nord",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#2e3440",
            foreground: "#d8dee9",
            cursor: "#d8dee9",
            cursorAccent: "#2e3440",
            selectionBackground: "#4c566a",
            selectionForeground: "#eceff4",
            black: "#3b4252",
            red: "#bf616a",
            green: "#a3be8c",
            yellow: "#ebcb8b",
            blue: "#81a1c1",
            magenta: "#b48ead",
            cyan: "#88c0d0",
            white: "#e5e9f0",
            brightBlack: "#4c566a",
            brightRed: "#bf616a",
            brightGreen: "#a3be8c",
            brightYellow: "#ebcb8b",
            brightBlue: "#81a1c1",
            brightMagenta: "#b48ead",
            brightCyan: "#8fbcbb",
            brightWhite: "#eceff4",
        },
    },
    {
        id: "dracula",
        name: "Dracula",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#282a36",
            foreground: "#f8f8f2",
            cursor: "#f8f8f2",
            cursorAccent: "#282a36",
            selectionBackground: "#44475a",
            selectionForeground: "#f8f8f2",
            black: "#21222c",
            red: "#ff5555",
            green: "#50fa7b",
            yellow: "#f1fa8c",
            blue: "#bd93f9",
            magenta: "#ff79c6",
            cyan: "#8be9fd",
            white: "#f8f8f2",
            brightBlack: "#6272a4",
            brightRed: "#ff6e6e",
            brightGreen: "#69ff94",
            brightYellow: "#ffffa5",
            brightBlue: "#d6acff",
            brightMagenta: "#ff92df",
            brightCyan: "#a4ffff",
            brightWhite: "#ffffff",
        },
    },
    {
        id: "one-dark",
        name: "One Dark",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#282c34",
            foreground: "#abb2bf",
            cursor: "#528bff",
            cursorAccent: "#282c34",
            selectionBackground: "#3e4451",
            selectionForeground: "#abb2bf",
            black: "#282c34",
            red: "#e06c75",
            green: "#98c379",
            yellow: "#e5c07b",
            blue: "#61afef",
            magenta: "#c678dd",
            cyan: "#56b6c2",
            white: "#abb2bf",
            brightBlack: "#5c6370",
            brightRed: "#e06c75",
            brightGreen: "#98c379",
            brightYellow: "#e5c07b",
            brightBlue: "#61afef",
            brightMagenta: "#c678dd",
            brightCyan: "#56b6c2",
            brightWhite: "#ffffff",
        },
    },
    {
        id: "rose-pine",
        name: "Rosé Pine",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#191724",
            foreground: "#e0def4",
            cursor: "#524f67",
            cursorAccent: "#e0def4",
            selectionBackground: "#403d52",
            selectionForeground: "#e0def4",
            black: "#26233a",
            red: "#eb6f92",
            green: "#31748f",
            yellow: "#f6c177",
            blue: "#9ccfd8",
            magenta: "#c4a7e7",
            cyan: "#ebbcba",
            white: "#e0def4",
            brightBlack: "#6e6a86",
            brightRed: "#eb6f92",
            brightGreen: "#31748f",
            brightYellow: "#f6c177",
            brightBlue: "#9ccfd8",
            brightMagenta: "#c4a7e7",
            brightCyan: "#ebbcba",
            brightWhite: "#e0def4",
        },
    },
    {
        id: "kanagawa",
        name: "Kanagawa Wave",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#1f1f28",
            foreground: "#dcd7ba",
            cursor: "#c8c093",
            cursorAccent: "#1f1f28",
            selectionBackground: "#2d4f67",
            selectionForeground: "#c8c093",
            black: "#090618",
            red: "#c34043",
            green: "#76946a",
            yellow: "#c0a36e",
            blue: "#7e9cd8",
            magenta: "#957fb8",
            cyan: "#6a9589",
            white: "#c8c093",
            brightBlack: "#727169",
            brightRed: "#e82424",
            brightGreen: "#98bb6c",
            brightYellow: "#e6c384",
            brightBlue: "#7fb4ca",
            brightMagenta: "#938aa9",
            brightCyan: "#7aa89f",
            brightWhite: "#dcd7ba",
        },
    },
    {
        id: "solarized-dark",
        name: "Solarized Dark",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#002b36",
            foreground: "#839496",
            cursor: "#93a1a1",
            cursorAccent: "#002b36",
            selectionBackground: "#073642",
            selectionForeground: "#93a1a1",
            black: "#073642",
            red: "#dc322f",
            green: "#859900",
            yellow: "#b58900",
            blue: "#268bd2",
            magenta: "#d33682",
            cyan: "#2aa198",
            white: "#eee8d5",
            brightBlack: "#586e75",
            brightRed: "#cb4b16",
            brightGreen: "#586e75",
            brightYellow: "#657b83",
            brightBlue: "#839496",
            brightMagenta: "#6c71c4",
            brightCyan: "#93a1a1",
            brightWhite: "#fdf6e3",
        },
    },
    {
        id: "everforest-dark",
        name: "Everforest Dark",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#2d353b",
            foreground: "#d3c6aa",
            cursor: "#d3c6aa",
            cursorAccent: "#2d353b",
            selectionBackground: "#543a48",
            selectionForeground: "#d3c6aa",
            black: "#475258",
            red: "#e67e80",
            green: "#a7c080",
            yellow: "#dbbc7f",
            blue: "#7fbbb3",
            magenta: "#d699b6",
            cyan: "#83c092",
            white: "#d3c6aa",
            brightBlack: "#56635f",
            brightRed: "#e67e80",
            brightGreen: "#a7c080",
            brightYellow: "#dbbc7f",
            brightBlue: "#7fbbb3",
            brightMagenta: "#d699b6",
            brightCyan: "#83c092",
            brightWhite: "#e6d8be",
        },
    },
    {
        id: "ayu-dark",
        name: "Ayu Dark",
        mode: "dark",
        builtIn: true,
        palette: {
            background: "#0b0e14",
            foreground: "#bfbdb6",
            cursor: "#e6b450",
            cursorAccent: "#0b0e14",
            selectionBackground: "#1b3a5b",
            selectionForeground: "#bfbdb6",
            black: "#11151c",
            red: "#ea6c73",
            green: "#7fd962",
            yellow: "#f9af4f",
            blue: "#53bdfa",
            magenta: "#cda1fa",
            cyan: "#90e1c6",
            white: "#c7c7c7",
            brightBlack: "#686868",
            brightRed: "#f07178",
            brightGreen: "#aad94c",
            brightYellow: "#ffb454",
            brightBlue: "#59c2ff",
            brightMagenta: "#d2a6ff",
            brightCyan: "#95e6cb",
            brightWhite: "#ffffff",
        },
    },
    {
        id: "catppuccin-latte",
        name: "Catppuccin Latte",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#eff1f5",
            foreground: "#4c4f69",
            cursor: "#dc8a78",
            cursorAccent: "#eff1f5",
            selectionBackground: "#acb0be",
            selectionForeground: "#4c4f69",
            black: "#5c5f77",
            red: "#d20f39",
            green: "#40a02b",
            yellow: "#df8e1d",
            blue: "#1e66f5",
            magenta: "#ea76cb",
            cyan: "#179299",
            white: "#acb0be",
            brightBlack: "#6c6f85",
            brightRed: "#d20f39",
            brightGreen: "#40a02b",
            brightYellow: "#df8e1d",
            brightBlue: "#1e66f5",
            brightMagenta: "#ea76cb",
            brightCyan: "#179299",
            brightWhite: "#bcc0cc",
        },
    },
    {
        id: "tokyo-night-day",
        name: "Tokyo Night Day",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#e1e2e7",
            foreground: "#3760bf",
            cursor: "#3760bf",
            cursorAccent: "#e1e2e7",
            selectionBackground: "#b6bfe2",
            selectionForeground: "#3760bf",
            black: "#b4b5b9",
            red: "#f52a65",
            green: "#587539",
            yellow: "#8c6c3e",
            blue: "#2e7de9",
            magenta: "#9854f1",
            cyan: "#007197",
            white: "#6172b0",
            brightBlack: "#a1a6c5",
            brightRed: "#f52a65",
            brightGreen: "#587539",
            brightYellow: "#8c6c3e",
            brightBlue: "#2e7de9",
            brightMagenta: "#9854f1",
            brightCyan: "#007197",
            brightWhite: "#3760bf",
        },
    },
    {
        id: "gruvbox-light",
        name: "Gruvbox Light",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#fbf1c7",
            foreground: "#3c3836",
            cursor: "#3c3836",
            cursorAccent: "#fbf1c7",
            selectionBackground: "#d5c4a1",
            selectionForeground: "#3c3836",
            black: "#fbf1c7",
            red: "#cc241d",
            green: "#98971a",
            yellow: "#d79921",
            blue: "#458588",
            magenta: "#b16286",
            cyan: "#689d6a",
            white: "#7c6f64",
            brightBlack: "#928374",
            brightRed: "#9d0006",
            brightGreen: "#79740e",
            brightYellow: "#b57614",
            brightBlue: "#076678",
            brightMagenta: "#8f3f71",
            brightCyan: "#427b58",
            brightWhite: "#3c3836",
        },
    },
    {
        id: "solarized-light",
        name: "Solarized Light",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#fdf6e3",
            foreground: "#657b83",
            cursor: "#586e75",
            cursorAccent: "#fdf6e3",
            selectionBackground: "#eee8d5",
            selectionForeground: "#586e75",
            black: "#073642",
            red: "#dc322f",
            green: "#859900",
            yellow: "#b58900",
            blue: "#268bd2",
            magenta: "#d33682",
            cyan: "#2aa198",
            white: "#eee8d5",
            brightBlack: "#002b36",
            brightRed: "#cb4b16",
            brightGreen: "#586e75",
            brightYellow: "#657b83",
            brightBlue: "#839496",
            brightMagenta: "#6c71c4",
            brightCyan: "#93a1a1",
            brightWhite: "#fdf6e3",
        },
    },
    {
        id: "rose-pine-dawn",
        name: "Rosé Pine Dawn",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#faf4ed",
            foreground: "#575279",
            cursor: "#cecacd",
            cursorAccent: "#575279",
            selectionBackground: "#dfdad9",
            selectionForeground: "#575279",
            black: "#f2e9e1",
            red: "#b4637a",
            green: "#286983",
            yellow: "#ea9d34",
            blue: "#56949f",
            magenta: "#907aa9",
            cyan: "#d7827e",
            white: "#575279",
            brightBlack: "#9893a5",
            brightRed: "#b4637a",
            brightGreen: "#286983",
            brightYellow: "#ea9d34",
            brightBlue: "#56949f",
            brightMagenta: "#907aa9",
            brightCyan: "#d7827e",
            brightWhite: "#575279",
        },
    },
    {
        id: "one-light",
        name: "One Light",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#fafafa",
            foreground: "#383a42",
            cursor: "#526fff",
            cursorAccent: "#fafafa",
            selectionBackground: "#d4d7de",
            selectionForeground: "#383a42",
            black: "#383a42",
            red: "#e45649",
            green: "#50a14f",
            yellow: "#c18401",
            blue: "#4078f2",
            magenta: "#a626a4",
            cyan: "#0184bc",
            white: "#a0a1a7",
            brightBlack: "#696c77",
            brightRed: "#e45649",
            brightGreen: "#50a14f",
            brightYellow: "#c18401",
            brightBlue: "#4078f2",
            brightMagenta: "#a626a4",
            brightCyan: "#0184bc",
            brightWhite: "#383a42",
        },
    },
    {
        id: "ayu-light",
        name: "Ayu Light",
        mode: "light",
        builtIn: true,
        palette: {
            background: "#f8f9fa",
            foreground: "#5c6166",
            cursor: "#ffaa33",
            cursorAccent: "#f8f9fa",
            selectionBackground: "#d1e4f4",
            selectionForeground: "#5c6166",
            black: "#000000",
            red: "#f07171",
            green: "#6cbf43",
            yellow: "#eba400",
            blue: "#399ee6",
            magenta: "#a37acc",
            cyan: "#4cbf99",
            white: "#c7c7c7",
            brightBlack: "#686868",
            brightRed: "#f07171",
            brightGreen: "#86b300",
            brightYellow: "#f2ae49",
            brightBlue: "#399ee6",
            brightMagenta: "#a37acc",
            brightCyan: "#4cbf99",
            brightWhite: "#5c6166",
        },
    },
];

export const PALETTE_ANSI_KEYS: Array<keyof TerminalPalette> = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
];

export function normalizeHexColor(value: string): string | null {
    const trimmed = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
        return trimmed.toLowerCase();
    }
    if (/^[0-9a-f]{6}$/i.test(trimmed)) {
        return `#${trimmed.toLowerCase()}`;
    }
    if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
        return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
    }
    if (/^#[0-9a-f]{8}$/i.test(trimmed)) {
        return trimmed.slice(0, 7).toLowerCase();
    }
    const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        const toHex = (n: string) => Math.max(0, Math.min(255, Number.parseInt(n, 10))).toString(16).padStart(2, "0");
        return `#${toHex(rgbMatch[1])}${toHex(rgbMatch[2])}${toHex(rgbMatch[3])}`;
    }
    return null;
}

export function isHexColorLight(hex: string): boolean {
    const normalized = normalizeHexColor(hex);
    if (!normalized) return false;
    const r = Number.parseInt(normalized.slice(1, 3), 16);
    const g = Number.parseInt(normalized.slice(3, 5), 16);
    const b = Number.parseInt(normalized.slice(5, 7), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.56;
}

function finalizeImportedPalette(
    partial: Partial<TerminalPalette>,
    explicitMode?: "dark" | "light",
): {mode: "dark" | "light"; palette: TerminalPalette} {
    const inferredMode: "dark" | "light" = explicitMode
        ?? (partial.background ? (isHexColorLight(partial.background) ? "light" : "dark") : "dark");
    const fallback = inferredMode === "light" ? terminalThemes.light : terminalThemes.dark;
    const palette: TerminalPalette = {
        background: partial.background ?? fallback.background,
        foreground: partial.foreground ?? fallback.foreground,
        cursor: partial.cursor ?? partial.foreground ?? fallback.cursor,
        cursorAccent: partial.cursorAccent ?? partial.background ?? fallback.cursorAccent,
        selectionBackground: partial.selectionBackground ?? fallback.selectionBackground,
        selectionForeground: partial.selectionForeground ?? partial.foreground ?? fallback.selectionForeground,
        black: partial.black ?? fallback.black,
        red: partial.red ?? fallback.red,
        green: partial.green ?? fallback.green,
        yellow: partial.yellow ?? fallback.yellow,
        blue: partial.blue ?? fallback.blue,
        magenta: partial.magenta ?? fallback.magenta,
        cyan: partial.cyan ?? fallback.cyan,
        white: partial.white ?? fallback.white,
        brightBlack: partial.brightBlack ?? fallback.brightBlack,
        brightRed: partial.brightRed ?? fallback.brightRed,
        brightGreen: partial.brightGreen ?? fallback.brightGreen,
        brightYellow: partial.brightYellow ?? fallback.brightYellow,
        brightBlue: partial.brightBlue ?? fallback.brightBlue,
        brightMagenta: partial.brightMagenta ?? fallback.brightMagenta,
        brightCyan: partial.brightCyan ?? fallback.brightCyan,
        brightWhite: partial.brightWhite ?? fallback.brightWhite,
    };
    return {mode: inferredMode, palette};
}

function defaultNameFromFile(fileName?: string): string {
    if (!fileName) return "Imported Theme";
    const stripped = fileName.replace(/\.(itermcolors|json|conf|txt)$/i, "").replace(/[-_]+/g, " ").trim();
    return stripped || "Imported Theme";
}

function parseJsonTheme(
    raw: string,
    fileName?: string,
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const root = parsed as Record<string, unknown>;
    const src = (root.palette && typeof root.palette === "object" ? root.palette : root) as Record<string, unknown>;

    const readHex = (...keys: string[]): string | undefined => {
        for (const key of keys) {
            const val = src[key] ?? root[key];
            if (typeof val === "string") {
                const hex = normalizeHexColor(val);
                if (hex) return hex;
            }
        }
        return undefined;
    };

    const partial: Partial<TerminalPalette> = {
        background: readHex("background", "bg"),
        foreground: readHex("foreground", "fg"),
        cursor: readHex("cursor", "cursorColor", "cursor-color"),
        cursorAccent: readHex("cursorAccent", "cursorText", "cursor-text"),
        selectionBackground: readHex("selectionBackground", "selection-background", "selection"),
        selectionForeground: readHex("selectionForeground", "selection-foreground"),
        black: readHex("black", "color0", "ansi0"),
        red: readHex("red", "color1", "ansi1"),
        green: readHex("green", "color2", "ansi2"),
        yellow: readHex("yellow", "color3", "ansi3"),
        blue: readHex("blue", "color4", "ansi4"),
        magenta: readHex("magenta", "purple", "color5", "ansi5"),
        cyan: readHex("cyan", "color6", "ansi6"),
        white: readHex("white", "color7", "ansi7"),
        brightBlack: readHex("brightBlack", "color8", "ansi8"),
        brightRed: readHex("brightRed", "color9", "ansi9"),
        brightGreen: readHex("brightGreen", "color10", "ansi10"),
        brightYellow: readHex("brightYellow", "color11", "ansi11"),
        brightBlue: readHex("brightBlue", "color12", "ansi12"),
        brightMagenta: readHex("brightMagenta", "brightPurple", "color13", "ansi13"),
        brightCyan: readHex("brightCyan", "color14", "ansi14"),
        brightWhite: readHex("brightWhite", "color15", "ansi15"),
    };

    if (Array.isArray(root.colors)) {
        for (let i = 0; i < Math.min(16, root.colors.length); i++) {
            const val = root.colors[i];
            if (typeof val === "string") {
                const hex = normalizeHexColor(val);
                if (hex) partial[PALETTE_ANSI_KEYS[i]] = hex;
            }
        }
    }

    const foundCount = Object.values(partial).filter(Boolean).length;
    if (foundCount < 2) return null;

    const explicitMode = root.mode === "light" || root.mode === "dark" ? root.mode : undefined;
    const name = typeof root.name === "string" && root.name.trim() ? root.name.trim() : defaultNameFromFile(fileName);
    const {mode, palette} = finalizeImportedPalette(partial, explicitMode);
    return {name, mode, palette};
}

function parseItermColorsTheme(
    raw: string,
    fileName?: string,
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | null {
    if (!raw.includes("<plist") && !raw.includes("Red Component")) return null;
    if (typeof DOMParser === "undefined") return null;

    const doc = new DOMParser().parseFromString(raw, "application/xml");
    if (doc.querySelector("parsererror")) return null;
    const rootDict = doc.querySelector("plist > dict");
    if (!rootDict) return null;

    const parseColorDict = (dictEl: Element): string | null => {
        const children = Array.from(dictEl.children);
        let r: number | null = null;
        let g: number | null = null;
        let b: number | null = null;
        for (let i = 0; i < children.length - 1; i++) {
            if (children[i].tagName !== "key") continue;
            const key = children[i].textContent?.trim();
            const val = Number.parseFloat(children[i + 1].textContent?.trim() ?? "");
            if (!Number.isFinite(val)) continue;
            if (key === "Red Component") r = val;
            else if (key === "Green Component") g = val;
            else if (key === "Blue Component") b = val;
        }
        if (r === null || g === null || b === null) return null;
        const toHex = (c: number) => Math.max(0, Math.min(255, Math.round(c * 255))).toString(16).padStart(2, "0");
        return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    };

    const keyMap: Record<string, keyof TerminalPalette> = {
        "Background Color": "background",
        "Foreground Color": "foreground",
        "Cursor Color": "cursor",
        "Cursor Text Color": "cursorAccent",
        "Selection Color": "selectionBackground",
        "Selected Text Color": "selectionForeground",
        "Ansi 0 Color": "black",
        "Ansi 1 Color": "red",
        "Ansi 2 Color": "green",
        "Ansi 3 Color": "yellow",
        "Ansi 4 Color": "blue",
        "Ansi 5 Color": "magenta",
        "Ansi 6 Color": "cyan",
        "Ansi 7 Color": "white",
        "Ansi 8 Color": "brightBlack",
        "Ansi 9 Color": "brightRed",
        "Ansi 10 Color": "brightGreen",
        "Ansi 11 Color": "brightYellow",
        "Ansi 12 Color": "brightBlue",
        "Ansi 13 Color": "brightMagenta",
        "Ansi 14 Color": "brightCyan",
        "Ansi 15 Color": "brightWhite",
    };

    const partial: Partial<TerminalPalette> = {};
    const children = Array.from(rootDict.children);
    for (let i = 0; i < children.length - 1; i++) {
        if (children[i].tagName !== "key") continue;
        const keyName = children[i].textContent?.trim() ?? "";
        const target = keyMap[keyName];
        if (!target || children[i + 1].tagName !== "dict") continue;
        const hex = parseColorDict(children[i + 1]);
        if (hex) partial[target] = hex;
    }

    if (Object.values(partial).filter(Boolean).length < 2) return null;
    const {mode, palette} = finalizeImportedPalette(partial);
    return {
        name: defaultNameFromFile(fileName),
        mode,
        palette,
    };
}

function parseGhosttyTheme(
    raw: string,
    fileName?: string,
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | null {
    const partial: Partial<TerminalPalette> = {};
    let parsedName = "";

    for (const rawLine of raw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("#")) {
            const nameHint = line.match(/^#\s*(?:theme|name)\s*:\s*(.+)$/i);
            if (nameHint && !parsedName) parsedName = nameHint[1].trim();
            continue;
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx < 0) continue;
        const key = line.slice(0, eqIdx).trim().toLowerCase();
        const val = line.slice(eqIdx + 1).trim();

        if (key === "palette") {
            const palEq = val.indexOf("=");
            if (palEq < 0) continue;
            const index = Number.parseInt(val.slice(0, palEq).trim(), 10);
            const hex = normalizeHexColor(val.slice(palEq + 1).trim());
            if (hex && index >= 0 && index < 16) {
                partial[PALETTE_ANSI_KEYS[index]] = hex;
            }
            continue;
        }

        const hex = normalizeHexColor(val);
        if (!hex) continue;
        if (key === "background") partial.background = hex;
        else if (key === "foreground") partial.foreground = hex;
        else if (key === "cursor-color" || key === "cursor") partial.cursor = hex;
        else if (key === "cursor-text" || key === "cursor-accent") partial.cursorAccent = hex;
        else if (key === "selection-background") partial.selectionBackground = hex;
        else if (key === "selection-foreground") partial.selectionForeground = hex;
    }

    if (Object.values(partial).filter(Boolean).length < 2) return null;
    const {mode, palette} = finalizeImportedPalette(partial);
    return {
        name: parsedName || defaultNameFromFile(fileName),
        mode,
        palette,
    };
}

export function parseImportedTerminalTheme(
    rawText: string,
    fileName?: string,
): {name: string; mode: "dark" | "light"; palette: TerminalPalette} | {error: string} {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return {error: "Paste theme content or upload a Ghostty, iTerm2 (.itermcolors), or JSON file."};
    }

    const fromJson = parseJsonTheme(trimmed, fileName);
    if (fromJson) return fromJson;

    const fromIterm = parseItermColorsTheme(trimmed, fileName);
    if (fromIterm) return fromIterm;

    const fromGhostty = parseGhosttyTheme(trimmed, fileName);
    if (fromGhostty) return fromGhostty;

    return {error: "Could not parse theme. Supported formats: Ghostty config, iTerm2 (.itermcolors), and JSON."};
}

export function exportTerminalThemeAsGhostty(theme: TerminalThemeDefinition): string {
    const p = theme.palette;
    const lines = [
        `# name: ${theme.name}`,
        `background = ${p.background}`,
        `foreground = ${p.foreground}`,
        `cursor-color = ${p.cursor}`,
        `cursor-text = ${p.cursorAccent}`,
        `selection-background = ${p.selectionBackground}`,
        `selection-foreground = ${p.selectionForeground}`,
    ];
    PALETTE_ANSI_KEYS.forEach((key, idx) => {
        lines.push(`palette = ${idx}=${p[key]}`);
    });
    return lines.join("\n");
}

export function exportTerminalThemeAsJson(theme: TerminalThemeDefinition): string {
    return JSON.stringify({
        name: theme.name,
        mode: theme.mode,
        palette: theme.palette,
    }, null, 2);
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
const manualThemeListeners = new Set<() => void>();

export function registerTerminalThemeResolver(resolver: ThemeOverrideResolver): void {
    activeThemeResolver = resolver;
}

export function notifyTerminalThemeListeners(): void {
    for (const listener of manualThemeListeners) {
        listener();
    }
}

export function getActiveTerminalTheme(): TerminalPalette {
    const isLight = isTerminalLightTheme();
    const resolved = activeThemeResolver?.(isLight);
    if (resolved) return resolved;
    return isLight ? terminalThemes.light : terminalThemes.dark;
}

let themeListenerSeq = 0;

export function subscribeTerminalThemeChange(listener: () => void): () => void {
    const key = `terminal-engine-theme-${++themeListenerSeq}`;
    addThemeListener(key, listener);
    manualThemeListeners.add(listener);

    let observer: MutationObserver | null = null;
    if (typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => {
            listener();
        });
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["class"],
        });
    }

    const onStorage = (event: StorageEvent) => {
        if (event.key !== "theme" && event.key !== null) return;
        toggleCssColors(isLightThemeStored());
        listener();
    };
    if (typeof window !== "undefined") {
        window.addEventListener("storage", onStorage);
    }

    const mediaQuery = typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const onMediaChange = () => {
        if (window.localStorage.getItem("theme") !== null) return;
        toggleCssColors(isLightThemeStored());
        listener();
    };
    mediaQuery?.addEventListener?.("change", onMediaChange);

    return () => {
        removeThemeListener(key);
        manualThemeListeners.delete(listener);
        observer?.disconnect();
        if (typeof window !== "undefined") {
            window.removeEventListener("storage", onStorage);
        }
        mediaQuery?.removeEventListener?.("change", onMediaChange);
    };
}
