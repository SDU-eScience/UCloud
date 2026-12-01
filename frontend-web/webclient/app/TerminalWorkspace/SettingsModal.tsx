import * as React from "react";
import {useEffect, useMemo, useRef, useState} from "react";
import ReactModal from "react-modal";
import {injectStyle} from "@/Unstyled";
import Button from "@/ui-components/Button";
import ButtonGroup from "@/ui-components/ButtonGroup";
import {CardClass} from "@/ui-components/Card";
import * as Heading from "@/ui-components/Heading";
import Icon from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import Input from "@/ui-components/Input";
import RangeInput from "@/ui-components/RangeInput";
import Select from "@/ui-components/Select";
import {Toggle} from "@/ui-components/Toggle";
import Warning from "@/ui-components/Warning";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {isLikelyMac} from "@/UtilityFunctions";
import {
    BUNDLED_TERMINAL_FONTS,
    buildTerminalFontFamilyCss,
    ensureTerminalFontLoaded,
    getCachedSystemFonts,
    getTerminalFontFeatureSettings,
    querySystemFonts,
    supportsLocalFontAccess,
    SystemFontEntry,
} from "@/TerminalEngine/fonts";
import {
    applyCanvasLigatureSettings,
    isLigaturePunctCodepoint,
    measureTerminalFontMetrics,
} from "@/TerminalEngine/engine";
import {
    curatedTerminalThemes,
    findTerminalThemeById,
    isTerminalLightTheme,
    normalizeHexColor,
    parseImportedTerminalTheme,
    TerminalPalette,
    TerminalThemeDefinition,
    UCLOUD_DARK_THEME_ID,
    UCLOUD_LIGHT_THEME_ID,
} from "@/TerminalEngine/themes";
import {
    comboEquals,
    comboFromKeyboardEvent,
    formatKeyComboParts,
    getDefaultTerminalShortcuts,
    resolveTerminalShortcuts,
    TERMINAL_SETTINGS_DEFAULTS,
    TERMINAL_SHORTCUT_ACTIONS,
    TerminalCursorStyle,
    TerminalKeyCombo,
    TerminalSettings,
    TerminalShortcutActionId,
    TerminalShortcutGroupId,
    TerminalTabStripPlacement,
    updateTerminalSettings,
    useTerminalSettings,
} from "@/TerminalEngine/settings";

export type SettingsTabId = "themes" | "fonts" | "cursor" | "controls" | "layout";

const SETTINGS_TABS: Array<{id: SettingsTabId; label: string}> = [
    {id: "themes", label: "Themes"},
    {id: "fonts", label: "Fonts"},
    {id: "cursor", label: "Cursor"},
    {id: "controls", label: "Controls"},
    {id: "layout", label: "Layout"},
];

function SettingsTabIcon({tabId}: {tabId: SettingsTabId}): React.ReactNode {
    switch (tabId) {
        case "themes":
            return <Icon name="heroSwatch" size={15} />;
        case "fonts":
            return <svg viewBox="0 0 24 24" width={15} height={15} fill="currentColor" aria-hidden="true" style={{flex: "none"}}>
                <path d="M4.5 4.25A1.25 1.25 0 0 1 5.75 3h12.5a1.25 1.25 0 0 1 1.25 1.25v3a1 1 0 1 1-2 0V5.5H13.25v13.25h2.25a1 1 0 1 1 0 2h-7a1 1 0 1 1 0-2h2.25V5.5H6.5v1.75a1 1 0 1 1-2 0v-3Z" />
            </svg>;
        case "cursor":
            return <svg viewBox="0 0 24 24" width={15} height={15} fill="currentColor" aria-hidden="true" style={{flex: "none"}}>
                <path d="M7.5 3.25a1 1 0 0 1 1-1h7a1 1 0 1 1 0 2H13v15.5h2.5a1 1 0 1 1 0 2h-7a1 1 0 1 1 0-2H11V4.25H8.5a1 1 0 0 1-1-1Z" />
            </svg>;
        case "controls":
            return <Icon name="keyboardSolid" size={15} />;
        case "layout":
            return <Icon name="heroSquares2X2" size={15} />;
    }
}

const SHORTCUT_GROUPS: TerminalShortcutGroupId[] = ["Panes", "Tabs", "Sessions", "Terminal"];

const CORE_PALETTE_FIELDS: Array<{key: keyof TerminalPalette; label: string}> = [
    {key: "background", label: "Background"},
    {key: "foreground", label: "Foreground"},
    {key: "cursor", label: "Cursor"},
    {key: "cursorAccent", label: "Cursor text"},
    {key: "selectionBackground", label: "Selection"},
    {key: "selectionForeground", label: "Selection text"},
];

const ANSI_NORMAL_FIELDS: Array<{key: keyof TerminalPalette; label: string}> = [
    {key: "black", label: "Black"},
    {key: "red", label: "Red"},
    {key: "green", label: "Green"},
    {key: "yellow", label: "Yellow"},
    {key: "blue", label: "Blue"},
    {key: "magenta", label: "Magenta"},
    {key: "cyan", label: "Cyan"},
    {key: "white", label: "White"},
];

const ANSI_BRIGHT_FIELDS: Array<{key: keyof TerminalPalette; label: string}> = [
    {key: "brightBlack", label: "Bright Black"},
    {key: "brightRed", label: "Bright Red"},
    {key: "brightGreen", label: "Bright Green"},
    {key: "brightYellow", label: "Bright Yellow"},
    {key: "brightBlue", label: "Bright Blue"},
    {key: "brightMagenta", label: "Bright Magenta"},
    {key: "brightCyan", label: "Bright Cyan"},
    {key: "brightWhite", label: "Bright White"},
];

const WEIGHT_OPTIONS = [
    {value: 300, label: "Light"},
    {value: 400, label: "Regular"},
    {value: 500, label: "Medium"},
    {value: 600, label: "SemiBold"},
    {value: 700, label: "Bold"},
    {value: 800, label: "Extra"},
];

const settingsModalStyle: ReactModal.Styles = {
    content: {
        borderRadius: "6px",
        width: "min(980px, calc(100vw - 24px))",
        height: "min(740px, calc(100vh - 36px))",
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
        zIndex: 102,
    },
};

interface PreviewSpan {
    text: string;
    fg: string;
    bg?: string;
    bold?: boolean;
}

interface PreviewCell {
    ch: string;
    fg: string;
    bg?: string;
    bold: boolean;
}

function spansToCells(spans: PreviewSpan[]): PreviewCell[] {
    const cells: PreviewCell[] = [];
    for (const span of spans) {
        for (const ch of span.text) {
            cells.push({
                ch,
                fg: span.fg,
                bg: span.bg,
                bold: Boolean(span.bold),
            });
        }
    }
    return cells;
}

function LiveTerminalPreview({
    palette,
    settings,
}: {
    palette: TerminalPalette;
    settings: TerminalSettings;
}): React.ReactNode {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [blinkOn, setBlinkOn] = useState(true);
    const [fontEpoch, setFontEpoch] = useState(0);

    useEffect(() => {
        if (!settings.cursorBlink) {
            setBlinkOn(true);
            return;
        }
        setBlinkOn(true);
        const id = window.setInterval(() => {
            setBlinkOn(prev => !prev);
        }, 530);
        return () => window.clearInterval(id);
    }, [settings.cursorBlink]);

    useEffect(() => {
        let cancelled = false;
        void ensureTerminalFontLoaded(settings.fontFamily, {
            allowLocalFontQuery: settings.localFontsEnabled,
        }).then(() => {
            if (!cancelled) setFontEpoch(n => n + 1);
        });
        return () => {
            cancelled = true;
        };
    }, [settings.fontFamily, settings.localFontsEnabled]);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const fontFamilyCss = buildTerminalFontFamilyCss(settings.fontFamily);
        applyCanvasLigatureSettings(canvas, ctx, fontFamilyCss, settings.fontLigatures);
        const metrics = measureTerminalFontMetrics(
            ctx,
            fontFamilyCss,
            settings.fontSize,
            settings.fontWeight,
            settings.lineHeight,
        );
        const cw = metrics.width;
        const ch = metrics.height;
        const baseline = metrics.baseline;

        const rows: PreviewCell[][] = [
            spansToCells([
                {text: "ucloud@node-01", fg: palette.green, bold: true},
                {text: ":", fg: palette.foreground},
                {text: "~/workspace/app", fg: palette.blue, bold: true},
                {text: " (main)", fg: palette.magenta},
                {text: " $ git status -sb", fg: palette.foreground},
            ]),
            spansToCells([
                {text: " M ", fg: palette.yellow},
                {text: "src/engine.ts", fg: palette.foreground},
                {text: "  ", fg: palette.foreground},
                {text: "selected text", fg: palette.selectionForeground, bg: palette.selectionBackground},
            ]),
            spansToCells([
                {text: "const", fg: palette.cyan},
                {text: " ok = a !== b && x >= 0 ? fn => a -> b : std::ok;", fg: palette.foreground},
            ]),
            spansToCells([
                {text: "ERR", fg: palette.red},
                {text: " ", fg: palette.foreground},
                {text: "OK", fg: palette.green},
                {text: " ", fg: palette.foreground},
                {text: "WARN", fg: palette.yellow},
                {text: " ", fg: palette.foreground},
                {text: "INFO", fg: palette.blue},
                {text: " ", fg: palette.foreground},
                {text: "DBG", fg: palette.magenta},
                {text: " ", fg: palette.foreground},
                {text: "TRACE", fg: palette.cyan},
                {text: "  $ ", fg: palette.foreground},
                {text: "a", fg: palette.foreground},
            ]),
        ];

        const cursorRow = 3;
        const cursorCol = rows[3].length - 1;
        const maxCols = Math.max(58, ...rows.map(r => r.length + 2));
        const cssW = maxCols * cw;
        const cssH = rows.length * ch;
        const dpr = window.devicePixelRatio || 1;

        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        canvas.width = Math.max(1, Math.round(cssW * dpr));
        canvas.height = Math.max(1, Math.round(cssH * dpr));

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        applyCanvasLigatureSettings(canvas, ctx, fontFamilyCss, settings.fontLigatures);
        ctx.textBaseline = "alphabetic";
        ctx.textAlign = "left";
        ctx.fillStyle = palette.background;
        ctx.fillRect(0, 0, cssW, cssH);

        const normalWeight = settings.fontWeight;
        const boldWeight = Math.min(900, Math.max(600, normalWeight + 300));
        const normalFont = `${normalWeight} ${settings.fontSize}px ${fontFamilyCss}`;
        const boldFont = `${boldWeight} ${settings.fontSize}px ${fontFamilyCss}`;

        for (let r = 0; r < rows.length; r++) {
            const cells = rows[r];
            const yPx = r * ch;

            for (let c = 0; c < cells.length; c++) {
                if (cells[c].bg) {
                    ctx.fillStyle = cells[c].bg!;
                    ctx.fillRect(c * cw, yPx, cw, ch);
                }
            }

            let currentFont = "";
            let currentFill = "";
            for (let c = 0; c < cells.length; c++) {
                const cell = cells[c];
                if (cell.ch === " ") continue;
                const isCursorBlockCell = r === cursorRow && c === cursorCol && blinkOn && settings.cursorStyle === "block";
                if (isCursorBlockCell) continue;

                const font = cell.bold ? boldFont : normalFont;
                if (font !== currentFont) {
                    ctx.font = font;
                    currentFont = font;
                }
                if (cell.fg !== currentFill) {
                    ctx.fillStyle = cell.fg;
                    currentFill = cell.fg;
                }

                const cp = cell.ch.codePointAt(0) ?? 0;
                if (settings.fontLigatures && isLigaturePunctCodepoint(cp)) {
                    let endCol = c + 1;
                    let token = cell.ch;
                    while (endCol < cells.length) {
                        const next = cells[endCol];
                        const nextCp = next.ch.codePointAt(0) ?? 0;
                        if (
                            next.bold !== cell.bold ||
                            next.fg !== cell.fg ||
                            next.bg !== cell.bg ||
                            !isLigaturePunctCodepoint(nextCp)
                        ) {
                            break;
                        }
                        token += next.ch;
                        endCol++;
                    }
                    if (endCol > c + 1) {
                        ctx.fillText(token, c * cw, yPx + baseline);
                        c = endCol - 1;
                        continue;
                    }
                }

                ctx.fillText(cell.ch, c * cw, yPx + baseline);
            }
        }

        if (blinkOn) {
            const cx = cursorCol * cw;
            const cy = cursorRow * ch;
            ctx.fillStyle = palette.cursor;
            if (settings.cursorStyle === "block") {
                ctx.fillRect(cx, cy, cw, ch);
                ctx.font = normalFont;
                ctx.fillStyle = palette.cursorAccent;
                ctx.fillText(rows[cursorRow][cursorCol].ch, cx, cy + baseline);
            } else if (settings.cursorStyle === "bar") {
                ctx.fillRect(cx, cy, 2, ch);
            } else {
                ctx.fillRect(cx, cy + ch - 2, cw, 2);
            }
        }
    }, [palette, settings, blinkOn, fontEpoch]);

    return <div
        className="live-preview-shell"
        style={{background: palette.background}}
    >
        <canvas ref={canvasRef} className="live-preview-canvas" />
    </div>;
}

export function TerminalSettingsModal({
    open,
    initialTab = "themes",
    onClose,
}: {
    open: boolean;
    initialTab?: SettingsTabId;
    onClose: () => void;
}): React.ReactNode {
    const settings = useTerminalSettings();
    const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
    const [showImportPanel, setShowImportPanel] = useState(false);
    const [importText, setImportText] = useState("");
    const [importError, setImportError] = useState("");
    const [editingTheme, setEditingTheme] = useState<TerminalThemeDefinition | null>(null);

    const [systemFonts, setSystemFonts] = useState<SystemFontEntry[] | null>(() => getCachedSystemFonts());
    const [systemFontView, setSystemFontView] = useState<"monospace" | "all">("monospace");
    const [systemFontFilter, setSystemFontFilter] = useState("");
    const [loadingSystemFonts, setLoadingSystemFonts] = useState(false);
    const [systemFontError, setSystemFontError] = useState("");

    const [controlsQuery, setControlsQuery] = useState("");
    const [recordingSlot, setRecordingSlot] = useState<{actionId: TerminalShortcutActionId; slot: 0 | 1} | null>(null);
    const [conflictInfo, setConflictInfo] = useState<{
        actionId: TerminalShortcutActionId;
        slot: 0 | 1;
        otherActionId: TerminalShortcutActionId;
        otherSlot: 0 | 1;
        combo: TerminalKeyCombo;
    } | null>(null);

    const fileInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (!open) return;
        setActiveTab(initialTab);
        setRecordingSlot(null);
        setConflictInfo(null);
    }, [open, initialTab]);

    useEffect(() => {
        if (!open || activeTab !== "fonts") return;
        for (const font of BUNDLED_TERMINAL_FONTS) {
            void ensureTerminalFontLoaded(font.family);
        }
    }, [open, activeTab]);

    useEffect(() => {
        if (!open || activeTab !== "fonts") return;
        if (!settings.localFontsEnabled || systemFonts !== null || !supportsLocalFontAccess()) return;
        let cancelled = false;
        setLoadingSystemFonts(true);
        void querySystemFonts().then(list => {
            if (cancelled) return;
            if (list.length > 0) {
                setSystemFonts(list);
            }
        }).catch(() => undefined).finally(() => {
            if (!cancelled) setLoadingSystemFonts(false);
        });
        return () => {
            cancelled = true;
        };
    }, [open, activeTab, settings.localFontsEnabled, systemFonts]);

    useEffect(() => {
        if (!open) return;
        if (recordingSlot) {
            const onRecordKeyDown = (event: KeyboardEvent) => {
                event.preventDefault();
                event.stopPropagation();
                if (event.key === "Escape" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
                    setRecordingSlot(null);
                    return;
                }
                const combo = comboFromKeyboardEvent(event);
                if (!combo) return;

                const resolved = resolveTerminalShortcuts(settings, isLikelyMac);
                let foundConflict: {otherActionId: TerminalShortcutActionId; otherSlot: 0 | 1} | null = null;
                for (const action of TERMINAL_SHORTCUT_ACTIONS) {
                    const pair = resolved[action.id];
                    for (const s of [0, 1] as const) {
                        if (action.id === recordingSlot.actionId && s === recordingSlot.slot) continue;
                        if (comboEquals(pair[s], combo)) {
                            foundConflict = {otherActionId: action.id, otherSlot: s};
                            break;
                        }
                    }
                    if (foundConflict) break;
                }

                const currentPair = resolved[recordingSlot.actionId];
                const nextPair: [TerminalKeyCombo | null, TerminalKeyCombo | null] = [currentPair[0], currentPair[1]];
                nextPair[recordingSlot.slot] = combo;

                updateTerminalSettings(prev => ({
                    ...prev,
                    shortcuts: {
                        ...prev.shortcuts,
                        [recordingSlot.actionId]: nextPair,
                    },
                }));

                if (foundConflict) {
                    setConflictInfo({
                        actionId: recordingSlot.actionId,
                        slot: recordingSlot.slot,
                        otherActionId: foundConflict.otherActionId,
                        otherSlot: foundConflict.otherSlot,
                        combo,
                    });
                } else {
                    setConflictInfo(null);
                }
                setRecordingSlot(null);
            };
            window.addEventListener("keydown", onRecordKeyDown, true);
            return () => window.removeEventListener("keydown", onRecordKeyDown, true);
        }

        const onEsc = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onEsc, true);
        return () => window.removeEventListener("keydown", onEsc, true);
    }, [open, onClose, recordingSlot, settings]);

    const allThemes = useMemo<TerminalThemeDefinition[]>(() => [
        ...curatedTerminalThemes,
        ...settings.customThemes,
    ], [settings.customThemes]);

    const themesByMode = useMemo(() => {
        const sortMode = (mode: "dark" | "light") => allThemes
            .filter(t => t.mode === mode)
            .sort((a, b) => (a.builtIn ? 1 : 0) - (b.builtIn ? 1 : 0));
        return {
            dark: sortMode("dark"),
            light: sortMode("light"),
        };
    }, [allThemes]);

    const orderedThemeModes: Array<"dark" | "light"> = isTerminalLightTheme() ? ["light", "dark"] : ["dark", "light"];

    const previewTheme = useMemo<TerminalThemeDefinition>(() => {
        if (activeTab === "themes" && editingTheme) {
            return editingTheme;
        }
        const targetMode = isTerminalLightTheme() ? "light" : "dark";
        const targetId = targetMode === "light" ? settings.lightThemeId : settings.darkThemeId;
        return findTerminalThemeById(targetId, settings.customThemes)
            ?? curatedTerminalThemes.find(t => t.id === (targetMode === "light" ? UCLOUD_LIGHT_THEME_ID : UCLOUD_DARK_THEME_ID))
            ?? curatedTerminalThemes[0];
    }, [activeTab, editingTheme, settings.customThemes, settings.darkThemeId, settings.lightThemeId]);

    const handleApplyImportToEditor = (text: string, fileName?: string) => {
        const parsed = parseImportedTerminalTheme(text, fileName);
        if ("error" in parsed) {
            setImportError(parsed.error);
            return;
        }
        setEditingTheme(prev => prev ? {
            ...prev,
            name: parsed.name || prev.name,
            mode: parsed.mode,
            palette: parsed.palette,
        } : prev);
        setImportError("");
        setImportText("");
        setShowImportPanel(false);
    };

    const handleImportFile = async (file: File) => {
        const text = await file.text();
        setImportText(text);
        handleApplyImportToEditor(text, file.name);
    };

    const handleStartCreateTheme = (base?: TerminalThemeDefinition, mode?: "dark" | "light") => {
        const targetMode = base?.mode ?? mode ?? (isTerminalLightTheme() ? "light" : "dark");
        const fallbackId = targetMode === "light" ? settings.lightThemeId : settings.darkThemeId;
        const source = base
            ?? findTerminalThemeById(fallbackId, settings.customThemes)
            ?? curatedTerminalThemes.find(t => t.id === (targetMode === "light" ? UCLOUD_LIGHT_THEME_ID : UCLOUD_DARK_THEME_ID))
            ?? curatedTerminalThemes[0];
        setEditingTheme({
            id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            name: base ? `${base.name} Copy` : "My Custom Theme",
            mode: targetMode,
            palette: {...source.palette},
        });
        setShowImportPanel(false);
        setImportText("");
        setImportError("");
    };

    const handleSaveEditedTheme = () => {
        if (!editingTheme) return;
        const cleanTheme: TerminalThemeDefinition = {
            ...editingTheme,
            name: editingTheme.name.trim() || "Custom Theme",
        };
        updateTerminalSettings(prev => {
            const exists = prev.customThemes.some(t => t.id === cleanTheme.id);
            const nextCustom = exists
                ? prev.customThemes.map(t => t.id === cleanTheme.id ? cleanTheme : t)
                : [...prev.customThemes, cleanTheme];
            return {
                ...prev,
                customThemes: nextCustom,
                ...(cleanTheme.mode === "light" ? {lightThemeId: cleanTheme.id} : {darkThemeId: cleanTheme.id}),
            };
        });
        setEditingTheme(null);
        setShowImportPanel(false);
        setImportText("");
        setImportError("");
    };

    const handleDeleteCustomTheme = (themeId: string) => {
        updateTerminalSettings(prev => ({
            ...prev,
            customThemes: prev.customThemes.filter(t => t.id !== themeId),
            lightThemeId: prev.lightThemeId === themeId ? UCLOUD_LIGHT_THEME_ID : prev.lightThemeId,
            darkThemeId: prev.darkThemeId === themeId ? UCLOUD_DARK_THEME_ID : prev.darkThemeId,
        }));
        if (editingTheme?.id === themeId) {
            setEditingTheme(null);
        }
    };

    const handleBrowseSystemFonts = async () => {
        setLoadingSystemFonts(true);
        setSystemFontError("");
        try {
            const list = await querySystemFonts({forceRefresh: true});
            if (list.length > 0) {
                setSystemFonts(list);
                if (!settings.localFontsEnabled) {
                    updateTerminalSettings({localFontsEnabled: true});
                }
            } else {
                setSystemFontError("No local fonts were returned or permission was dismissed.");
            }
        } catch {
            setSystemFontError("Could not access system fonts (browser permission denied or unavailable).");
        } finally {
            setLoadingSystemFonts(false);
        }
    };

    const resolvedShortcuts = useMemo(
        () => resolveTerminalShortcuts(settings, isLikelyMac),
        [settings],
    );
    const defaultShortcuts = useMemo(
        () => getDefaultTerminalShortcuts(isLikelyMac),
        [],
    );

    const handleClearShortcutSlot = (actionId: TerminalShortcutActionId, slot: 0 | 1) => {
        const pair = resolvedShortcuts[actionId];
        const nextPair: [TerminalKeyCombo | null, TerminalKeyCombo | null] = [pair[0], pair[1]];
        nextPair[slot] = null;
        updateTerminalSettings(prev => ({
            ...prev,
            shortcuts: {
                ...prev.shortcuts,
                [actionId]: nextPair,
            },
        }));
        if (conflictInfo && (conflictInfo.actionId === actionId || conflictInfo.otherActionId === actionId)) {
            setConflictInfo(null);
        }
    };

    const handleResetActionShortcuts = (actionId: TerminalShortcutActionId) => {
        updateTerminalSettings(prev => {
            const nextShortcuts = {...prev.shortcuts};
            delete nextShortcuts[actionId];
            return {...prev, shortcuts: nextShortcuts};
        });
    };

    const showPreview = activeTab === "themes" && Boolean(editingTheme);

    const {visibleFonts, totalMatchingFonts, monospaceFontCount, allFontCount} = useMemo(() => {
        const bundledEntries: Array<{family: string; label: string; monospace: boolean; bundled: boolean}> = BUNDLED_TERMINAL_FONTS.map(f => ({
            family: f.family,
            label: f.name,
            monospace: true,
            bundled: true,
        }));
        const seen = new Set(bundledEntries.map(f => f.family.toLowerCase()));
        const combined = [...bundledEntries];
        if (systemFonts) {
            for (const entry of systemFonts) {
                const key = entry.family.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                combined.push({
                    family: entry.family,
                    label: entry.family,
                    monospace: entry.monospace,
                    bundled: false,
                });
            }
            combined.sort((a, b) => a.label.localeCompare(b.label, undefined, {sensitivity: "base"}));
        }
        const monoCount = combined.filter(f => f.monospace).length;
        const pool = systemFonts && systemFontView === "all" ? combined : combined.filter(f => f.monospace);
        const q = systemFontFilter.trim().toLowerCase();
        const matches = q ? pool.filter(f => f.label.toLowerCase().includes(q) || f.family.toLowerCase().includes(q)) : pool;
        return {
            visibleFonts: matches.slice(0, 5000),
            totalMatchingFonts: matches.length,
            monospaceFontCount: monoCount,
            allFontCount: combined.length,
        };
    }, [systemFonts, systemFontView, systemFontFilter]);

    const activeTabLabel = SETTINGS_TABS.find(t => t.id === activeTab)?.label ?? "";
    const lineHeightStep = Math.round((settings.lineHeight - 1.0) / 0.05);
    const fontCardThemeStyle = useMemo(() => ({
        background: previewTheme.palette.background,
        color: previewTheme.palette.foreground,
        "--font-card-fg": previewTheme.palette.foreground,
        "--font-card-fg-muted": `color-mix(in srgb, ${previewTheme.palette.foreground} 68%, ${previewTheme.palette.background})`,
    } as React.CSSProperties), [previewTheme.palette.background, previewTheme.palette.foreground]);

    return <ReactModal
        isOpen={open}
        onRequestClose={() => {
            if (recordingSlot) {
                setRecordingSlot(null);
                return;
            }
            onClose();
        }}
        shouldCloseOnEsc={false}
        shouldCloseOnOverlayClick
        ariaHideApp={false}
        contentLabel="Terminal settings"
        className={CardClass}
        style={settingsModalStyle}
    >
        <div className={SettingsModalClass}>
            <div className="settings-layout">
                <nav className="settings-nav" aria-label="Settings categories">
                    {SETTINGS_TABS.map(tab => <button
                        key={tab.id}
                        type="button"
                        className="settings-nav-item"
                        data-active={activeTab === tab.id}
                        onClick={() => {
                            setActiveTab(tab.id);
                            setRecordingSlot(null);
                        }}
                    >
                        <SettingsTabIcon tabId={tab.id} />
                        <span>{tab.label}</span>
                    </button>)}
                </nav>

                <div className="settings-content">
                    <div className="settings-content-header">
                        <Heading.h3>{activeTabLabel}</Heading.h3>
                        <IconButton icon="heroXMark" tooltip="Close" onClick={onClose} />
                    </div>

                    {showPreview ? <div className="preview-section">
                        <div className="preview-section-header">
                            <span className="preview-label">Live preview</span>
                            <div className="preview-meta">
                                <span>{previewTheme.name}</span>
                                <span>{settings.fontFamily}, {settings.fontSize}px</span>
                            </div>
                        </div>
                        <LiveTerminalPreview palette={previewTheme.palette} settings={settings} />
                    </div> : null}

                    {activeTab === "themes" ? <div className="tab-panel">
                        {editingTheme ? <div className="subpanel-card">
                            <div className="subpanel-header">
                                <Heading.h5>
                                    {settings.customThemes.some(t => t.id === editingTheme.id) ? "Edit custom theme" : "New custom theme"}
                                </Heading.h5>
                                <div className="theme-toolbar-actions">
                                    <input
                                        ref={fileInputRef}
                                        type="file"
                                        style={{display: "none"}}
                                        onChange={e => {
                                            const file = e.target.files?.[0];
                                            if (file) void handleImportFile(file);
                                            e.target.value = "";
                                        }}
                                    />
                                    <Button
                                        type="button"
                                        color="ghost"
                                        height="25px"
                                        onClick={() => {
                                            setShowImportPanel(prev => !prev);
                                            setImportError("");
                                        }}
                                    >
                                        <Icon name="heroArrowUpTray" size={14} />
                                        <span>Import</span>
                                    </Button>
                                </div>
                            </div>

                            {showImportPanel ? <div className="import-inline-box">
                                <div className="subpanel-header">
                                    <span className="muted-hint">Supports Ghostty config, iTerm2 (.itermcolors), and JSON</span>
                                    <Button
                                        type="button"
                                        color="ghost"
                                        height="25px"
                                        onClick={() => fileInputRef.current?.click()}
                                    >
                                        <Icon name="heroArrowUpTray" size={14} />
                                        <span>Choose file</span>
                                    </Button>
                                </div>
                                <Input
                                    as="textarea"
                                    rows={4}
                                    resize="vertical"
                                    className="mono-textarea"
                                    placeholder={"background = #1a1b26\nforeground = #c0caf5\npalette = 0=#15161e\n..."}
                                    value={importText}
                                    onChange={e => {
                                        setImportText(e.target.value);
                                        setImportError("");
                                    }}
                                />
                                {importError ? <div className="error-text">{importError}</div> : null}
                                <div className="subpanel-footer">
                                    <Button
                                        type="button"
                                        color="ghost"
                                        height="25px"
                                        onClick={() => {
                                            setShowImportPanel(false);
                                            setImportError("");
                                        }}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        type="button"
                                        color="linkColor"
                                        textColor="fixedWhite"
                                        height="25px"
                                        onClick={() => handleApplyImportToEditor(importText)}
                                    >
                                        Apply import
                                    </Button>
                                </div>
                            </div> : null}

                            <div className="inline-row">
                                <div className="inline-input-grow">
                                    <Input
                                        type="text"
                                        placeholder="Theme name"
                                        value={editingTheme.name}
                                        onChange={e => setEditingTheme({...editingTheme, name: e.target.value})}
                                    />
                                </div>
                                <ButtonGroup>
                                    <Button
                                        type="button"
                                        color={editingTheme.mode === "dark" ? "linkColor" : "ghost"}
                                        textColor={editingTheme.mode === "dark" ? "fixedWhite" : undefined}
                                        onClick={() => setEditingTheme({...editingTheme, mode: "dark"})}
                                    >
                                        Dark
                                    </Button>
                                    <Button
                                        type="button"
                                        color={editingTheme.mode === "light" ? "linkColor" : "ghost"}
                                        textColor={editingTheme.mode === "light" ? "fixedWhite" : undefined}
                                        onClick={() => setEditingTheme({...editingTheme, mode: "light"})}
                                    >
                                        Light
                                    </Button>
                                </ButtonGroup>
                            </div>

                            <Heading.h5 className="palette-group-title">Base colors</Heading.h5>
                            <div className="palette-grid">
                                {CORE_PALETTE_FIELDS.map(field => <ColorField
                                    key={field.key}
                                    label={field.label}
                                    value={editingTheme.palette[field.key]}
                                    onChange={val => setEditingTheme({
                                        ...editingTheme,
                                        palette: {...editingTheme.palette, [field.key]: val},
                                    })}
                                />)}
                            </div>

                            <Heading.h5 className="palette-group-title">ANSI normal (0–7)</Heading.h5>
                            <div className="palette-grid">
                                {ANSI_NORMAL_FIELDS.map(field => <ColorField
                                    key={field.key}
                                    label={field.label}
                                    value={editingTheme.palette[field.key]}
                                    onChange={val => setEditingTheme({
                                        ...editingTheme,
                                        palette: {...editingTheme.palette, [field.key]: val},
                                    })}
                                />)}
                            </div>

                            <Heading.h5 className="palette-group-title">ANSI bright (8–15)</Heading.h5>
                            <div className="palette-grid">
                                {ANSI_BRIGHT_FIELDS.map(field => <ColorField
                                    key={field.key}
                                    label={field.label}
                                    value={editingTheme.palette[field.key]}
                                    onChange={val => setEditingTheme({
                                        ...editingTheme,
                                        palette: {...editingTheme.palette, [field.key]: val},
                                    })}
                                />)}
                            </div>

                            <div className="subpanel-footer">
                                <Button
                                    type="button"
                                    color="ghost"
                                    onClick={() => {
                                        setEditingTheme(null);
                                        setShowImportPanel(false);
                                        setImportText("");
                                        setImportError("");
                                    }}
                                >
                                    Cancel
                                </Button>
                                <Button type="button" color="linkColor" textColor="fixedWhite" onClick={handleSaveEditedTheme}>
                                    Save theme
                                </Button>
                            </div>
                        </div> : (
                            <div className="theme-sections">
                                {orderedThemeModes.map(mode => {
                                    const sectionThemes = themesByMode[mode];
                                    const selectedId = mode === "light" ? settings.lightThemeId : settings.darkThemeId;
                                    const selectTheme = (themeId: string) => updateTerminalSettings(
                                        mode === "light" ? {lightThemeId: themeId} : {darkThemeId: themeId},
                                    );
                                    return <div key={mode} className="theme-section">
                                        <div className="theme-section-header">
                                            <Heading.h4>{mode === "dark" ? "Dark mode themes" : "Light mode themes"}</Heading.h4>
                                            <Button
                                                type="button"
                                                color="ghost"
                                                height="25px"
                                                onClick={() => handleStartCreateTheme(undefined, mode)}
                                            >
                                                <Icon name="heroPlus" size={14} />
                                                <span>New theme</span>
                                            </Button>
                                        </div>
                                        <div className="theme-grid">
                                            {sectionThemes.map(theme => {
                                                const selected = theme.id === selectedId;
                                                const isCustom = !theme.builtIn;
                                                const cardStyle = {
                                                    background: theme.palette.background,
                                                    color: theme.palette.foreground,
                                                    "--theme-card-bg": theme.palette.background,
                                                    "--theme-card-fg": theme.palette.foreground,
                                                    "--textSecondary": `color-mix(in srgb, ${theme.palette.foreground} 74%, ${theme.palette.background})`,
                                                    "--rowHover": `color-mix(in srgb, ${theme.palette.foreground} 14%, transparent)`,
                                                } as React.CSSProperties;
                                                const swatchColors = [
                                                    theme.palette.red,
                                                    theme.palette.yellow,
                                                    theme.palette.green,
                                                    theme.palette.cyan,
                                                    theme.palette.blue,
                                                    theme.palette.magenta,
                                                ];
                                                return <div
                                                    key={theme.id}
                                                    className="theme-card"
                                                    data-selected={selected}
                                                    style={cardStyle}
                                                    onClick={() => selectTheme(theme.id)}
                                                    role="button"
                                                    tabIndex={0}
                                                    onKeyDown={e => {
                                                        if (e.key === "Enter" || e.key === " ") {
                                                            e.preventDefault();
                                                            selectTheme(theme.id);
                                                        }
                                                    }}
                                                >
                                                    <div className="theme-card-top">
                                                        <span className="theme-card-name">{theme.name}</span>
                                                        <div className="theme-card-actions" onClick={e => e.stopPropagation()}>
                                                            {isCustom ? (
                                                                <>
                                                                    <IconButton
                                                                        compact
                                                                        icon="heroPencilSquare"
                                                                        tooltip="Edit theme"
                                                                        onClick={() => {
                                                                            setEditingTheme({...theme, palette: {...theme.palette}});
                                                                            setShowImportPanel(false);
                                                                            setImportText("");
                                                                            setImportError("");
                                                                        }}
                                                                    />
                                                                    <IconButton
                                                                        compact
                                                                        icon="heroTrash"
                                                                        tooltip="Delete theme"
                                                                        onClick={() => handleDeleteCustomTheme(theme.id)}
                                                                    />
                                                                </>
                                                            ) : (
                                                                <IconButton
                                                                    compact
                                                                    icon="fork"
                                                                    tooltip="Fork and customize"
                                                                    onClick={() => handleStartCreateTheme(theme)}
                                                                />
                                                            )}
                                                        </div>
                                                    </div>
                                                    <div className="theme-card-specimen">
                                                        <div className="theme-specimen-glyph">
                                                            <span>Aa</span>
                                                            <span
                                                                className="theme-specimen-cursor"
                                                                style={{background: theme.palette.cursor}}
                                                            />
                                                        </div>
                                                        <div className="theme-specimen-tokens">
                                                            <div>
                                                                <span style={{color: theme.palette.magenta}}>λ</span>{" "}
                                                                <span style={{color: theme.palette.blue}}>fn</span>{" "}
                                                                <span style={{color: theme.palette.cyan}}>=&gt;</span>
                                                            </div>
                                                            <div>
                                                                <span style={{color: theme.palette.green}}>+ok</span>{" "}
                                                                <span style={{color: theme.palette.yellow}}>42</span>{" "}
                                                                <span style={{color: theme.palette.red}}>!=</span>
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <div className="theme-card-bottom">
                                                        <div className="theme-swatch-dots">
                                                            {swatchColors.map((c, idx) => <span
                                                                key={idx}
                                                                className="swatch-dot"
                                                                style={{
                                                                    background: c,
                                                                    zIndex: swatchColors.length - idx,
                                                                }}
                                                            />)}
                                                        </div>
                                                        {isCustom ? <span className="theme-card-custom-label">Custom</span> : null}
                                                    </div>
                                                </div>;
                                            })}
                                        </div>
                                    </div>;
                                })}
                            </div>
                        )}
                    </div> : null}

                    {activeTab === "fonts" ? <div className="tab-panel">
                        <div className="theme-section">
                            <div className="theme-section-header">
                                <Heading.h4>Font settings</Heading.h4>
                            </div>

                            <div className="settings-rows">
                                <div className="setting-row">
                                    <div className="setting-row-copy">
                                        <span className="setting-row-title">Font size</span>
                                        <span className="setting-row-desc">Character size in terminal panes</span>
                                    </div>
                                    <div className="setting-row-control setting-range-control">
                                        <div className="compact-range">
                                            <RangeInput
                                                min={10}
                                                max={28}
                                                value={settings.fontSize}
                                                thumbColor="var(--linkColor)"
                                                ariaLabel="Font size"
                                                onChange={val => updateTerminalSettings({fontSize: val})}
                                            />
                                        </div>
                                        <span className="setting-range-value">{settings.fontSize}px</span>
                                    </div>
                                </div>

                                <div className="setting-row">
                                    <div className="setting-row-copy">
                                        <span className="setting-row-title">Line height</span>
                                        <span className="setting-row-desc">Vertical spacing between terminal rows</span>
                                    </div>
                                    <div className="setting-row-control setting-range-control">
                                        <div className="compact-range">
                                            <RangeInput
                                                min={0}
                                                max={16}
                                                value={lineHeightStep}
                                                thumbColor="var(--linkColor)"
                                                ariaLabel="Line height"
                                                onChange={step => updateTerminalSettings({
                                                    lineHeight: Number((1.0 + step * 0.05).toFixed(2)),
                                                })}
                                            />
                                        </div>
                                        <span className="setting-range-value">{settings.lineHeight.toFixed(2)}</span>
                                    </div>
                                </div>

                                <div className="setting-row">
                                    <label className="setting-row-copy" htmlFor="terminal-font-weight-select">
                                        <span className="setting-row-title">Font weight</span>
                                        <span className="setting-row-desc">Stroke weight for regular terminal text</span>
                                    </label>
                                    <div className="setting-row-control">
                                        <Select
                                            id="terminal-font-weight-select"
                                            width="160px"
                                            value={String(settings.fontWeight)}
                                            onChange={e => updateTerminalSettings({fontWeight: Number(e.target.value)})}
                                        >
                                            {WEIGHT_OPTIONS.map(opt => (
                                                <option key={opt.value} value={String(opt.value)}>
                                                    {opt.label}
                                                </option>
                                            ))}
                                        </Select>
                                    </div>
                                </div>

                                <div
                                    className="setting-row setting-row-clickable"
                                    onClick={() => updateTerminalSettings({fontLigatures: !settings.fontLigatures})}
                                >
                                    <div className="setting-row-copy">
                                        <span className="setting-row-title">Font ligatures</span>
                                        <span className="setting-row-desc">
                                            Combine multi-character operators like =&gt;, !==, &lt;=, -&gt; when supported by the font
                                        </span>
                                    </div>
                                    <div className="setting-row-control">
                                        <Toggle
                                            checked={settings.fontLigatures}
                                            height={22}
                                            ariaLabel="Font ligatures"
                                            onChange={prev => updateTerminalSettings({fontLigatures: !prev})}
                                        />
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="theme-section">
                            <div className="theme-section-header">
                                <Heading.h4>Fonts</Heading.h4>
                                {systemFonts && systemFonts.length > 0 ? (
                                    <ButtonGroup>
                                        <Button
                                            type="button"
                                            height="25px"
                                            color={systemFontView === "monospace" ? "linkColor" : "ghost"}
                                            textColor={systemFontView === "monospace" ? "fixedWhite" : undefined}
                                            onClick={() => setSystemFontView("monospace")}
                                        >
                                            Monospace ({monospaceFontCount})
                                        </Button>
                                        <Button
                                            type="button"
                                            height="25px"
                                            color={systemFontView === "all" ? "linkColor" : "ghost"}
                                            textColor={systemFontView === "all" ? "fixedWhite" : undefined}
                                            onClick={() => setSystemFontView("all")}
                                        >
                                            All fonts ({allFontCount})
                                        </Button>
                                    </ButtonGroup>
                                ) : supportsLocalFontAccess() ? (
                                    <Button
                                        type="button"
                                        color="ghost"
                                        height="25px"
                                        disabled={loadingSystemFonts}
                                        onClick={() => void handleBrowseSystemFonts()}
                                    >
                                        {loadingSystemFonts ? "Loading..." : "Load system fonts"}
                                    </Button>
                                ) : null}
                            </div>

                            {systemFonts && systemFonts.length > 0 ? (
                                <Input
                                    type="text"
                                    placeholder={systemFontView === "monospace"
                                        ? `Filter ${monospaceFontCount} monospace fonts...`
                                        : `Filter ${allFontCount} fonts...`}
                                    value={systemFontFilter}
                                    onChange={e => setSystemFontFilter(e.target.value)}
                                />
                            ) : null}

                            {visibleFonts.length > 0 ? (
                                <div className={systemFonts && systemFonts.length > 0 ? "system-fonts-scroll" : undefined}>
                                    <div className="font-grid">
                                        {visibleFonts.map(entry => {
                                            const active = settings.fontFamily.toLowerCase() === entry.family.toLowerCase();
                                            const fontCss = buildTerminalFontFamilyCss(entry.family);
                                            const specimenStyle: React.CSSProperties = {
                                                fontFamily: fontCss,
                                                fontWeight: settings.fontWeight,
                                                fontVariantLigatures: settings.fontLigatures ? "contextual common-ligatures" : "none",
                                                fontFeatureSettings: getTerminalFontFeatureSettings(entry.family, settings.fontLigatures),
                                            };
                                            return <button
                                                key={entry.family}
                                                type="button"
                                                className="font-card"
                                                data-selected={active}
                                                style={fontCardThemeStyle}
                                                onClick={() => {
                                                    void ensureTerminalFontLoaded(entry.family, {allowLocalFontQuery: !entry.bundled});
                                                    updateTerminalSettings({fontFamily: entry.family});
                                                }}
                                            >
                                                <div className="font-card-top">
                                                    <span className="font-card-name" style={{fontFamily: fontCss}}>{entry.label}</span>
                                                </div>
                                                <div className="font-card-specimen" style={specimenStyle}>
                                                    <span className="font-specimen-glyph">Aa</span>
                                                    <div className="font-specimen-tokens">
                                                        <div>
                                                            <span style={{color: previewTheme.palette.blue}}>fn</span>{" "}
                                                            <span style={{color: previewTheme.palette.cyan}}>=&gt;</span>{" "}
                                                            <span style={{color: previewTheme.palette.magenta}}>::</span>
                                                        </div>
                                                        <div>
                                                            <span style={{color: previewTheme.palette.yellow}}>01</span>{" "}
                                                            <span style={{color: previewTheme.palette.red}}>!==</span>{" "}
                                                            <span style={{color: previewTheme.palette.green}}>-&gt;</span>
                                                        </div>
                                                    </div>
                                                </div>
                                            </button>;
                                        })}
                                    </div>
                                </div>
                            ) : (
                                <div className="system-fonts-empty">
                                    <span className="muted-hint">No matching fonts in this view.</span>
                                </div>
                            )}

                            {totalMatchingFonts > visibleFonts.length ? (
                                <div className="muted-hint">
                                    Showing {visibleFonts.length} of {totalMatchingFonts} fonts. Filter to narrow down.
                                </div>
                            ) : null}
                            {systemFontError ? <div className="error-text">{systemFontError}</div> : null}
                        </div>
                    </div> : null}

                    {activeTab === "cursor" ? <div className="tab-panel">
                        <div className="theme-section">
                            <div className="theme-section-header">
                                <Heading.h4>Cursor shape</Heading.h4>
                            </div>
                            <div className="cursor-shape-grid">
                                {([
                                    {id: "block", label: "Block", desc: "Solid character cell"},
                                    {id: "bar", label: "Line", desc: "Vertical insertion bar"},
                                    {id: "underline", label: "Underline", desc: "Horizontal bottom bar"},
                                ] as Array<{id: TerminalCursorStyle; label: string; desc: string}>).map(opt => <button
                                    key={opt.id}
                                    type="button"
                                    className="shape-card"
                                    data-selected={settings.cursorStyle === opt.id}
                                    onClick={() => updateTerminalSettings({cursorStyle: opt.id})}
                                >
                                    <div
                                        className="shape-glyph-box"
                                        style={{fontFamily: buildTerminalFontFamilyCss(settings.fontFamily)}}
                                    >
                                        <span className="shape-prompt">$</span>
                                        <span className="shape-cmd">ls -l</span>
                                        <span
                                            className={`shape-demo shape-demo-${opt.id}`}
                                            data-blinking={settings.cursorBlink ? "true" : undefined}
                                        >
                                            a
                                        </span>
                                    </div>
                                    <strong>{opt.label}</strong>
                                    <span className="shape-card-desc">{opt.desc}</span>
                                </button>)}
                            </div>
                        </div>

                        <div className="settings-rows">
                            <div
                                className="setting-row setting-row-clickable"
                                onClick={() => updateTerminalSettings({cursorBlink: !settings.cursorBlink})}
                            >
                                <div className="setting-row-copy">
                                    <span className="setting-row-title">Cursor blinking</span>
                                    <span className="setting-row-desc">Blink the cursor in the focused terminal pane</span>
                                </div>
                                <div className="setting-row-control">
                                    <Toggle
                                        checked={settings.cursorBlink}
                                        height={22}
                                        ariaLabel="Cursor blinking"
                                        onChange={prev => updateTerminalSettings({cursorBlink: !prev})}
                                    />
                                </div>
                            </div>
                        </div>
                    </div> : null}

                    {activeTab === "controls" ? <div className="tab-panel">
                        <div className="inline-row">
                            <div className="inline-input-grow">
                                <Input
                                    type="text"
                                    placeholder="Filter actions..."
                                    value={controlsQuery}
                                    onChange={e => setControlsQuery(e.target.value)}
                                />
                            </div>
                            <Button
                                type="button"
                                color="ghost"
                                onClick={() => {
                                    updateTerminalSettings({shortcuts: {}});
                                    setConflictInfo(null);
                                    setRecordingSlot(null);
                                }}
                            >
                                <Icon name="heroArrowPath" size={14} />
                                <span>Reset all defaults</span>
                            </Button>
                        </div>

                        <div className="muted-hint">
                            Click any binding slot and press your desired key combination. Press Esc to cancel recording.
                        </div>

                        {conflictInfo ? <Warning
                            centered
                            mb="0"
                            trailing={<div className="conflict-actions">
                                <Button
                                    type="button"
                                    color="ghost"
                                    height="25px"
                                    onClick={() => {
                                        handleClearShortcutSlot(conflictInfo.otherActionId, conflictInfo.otherSlot);
                                        setConflictInfo(null);
                                    }}
                                >
                                    Unbind other
                                </Button>
                                <Button
                                    type="button"
                                    color="ghost"
                                    height="25px"
                                    onClick={() => setConflictInfo(null)}
                                >
                                    Dismiss
                                </Button>
                            </div>}
                        >
                            Shortcut already used by{" "}
                            <strong>
                                {TERMINAL_SHORTCUT_ACTIONS.find(a => a.id === conflictInfo.otherActionId)?.label}
                            </strong>
                            .
                        </Warning> : null}

                        <div className="controls-list">
                            {SHORTCUT_GROUPS.map(groupName => {
                                const q = controlsQuery.trim().toLowerCase();
                                const actions = TERMINAL_SHORTCUT_ACTIONS.filter(
                                    a => a.group === groupName && (!q || a.label.toLowerCase().includes(q)),
                                );
                                if (actions.length === 0) return null;
                                return <div key={groupName} className="controls-group">
                                    <div className="controls-group-head">
                                        <span>{groupName}</span>
                                        <span className="controls-col-label">Primary</span>
                                        <span className="controls-col-label">Secondary</span>
                                        <span />
                                    </div>
                                    {actions.map(action => {
                                        const pair = resolvedShortcuts[action.id];
                                        const defPair = defaultShortcuts[action.id];
                                        const isModified = !comboEquals(pair[0], defPair[0]) || !comboEquals(pair[1], defPair[1]);

                                        return <div key={action.id} className="controls-row">
                                            <span className="controls-action-label">{action.label}</span>
                                            {([0, 1] as const).map(slot => {
                                                const isRecording = recordingSlot?.actionId === action.id && recordingSlot.slot === slot;
                                                const combo = pair[slot];
                                                return <div key={slot} className="binding-slot-wrap">
                                                    <button
                                                        type="button"
                                                        className="binding-slot-btn"
                                                        data-recording={isRecording}
                                                        data-empty={!combo}
                                                        onClick={() => setRecordingSlot(isRecording ? null : {actionId: action.id, slot})}
                                                    >
                                                        {isRecording ? (
                                                            <span className="recording-label">Press keys...</span>
                                                        ) : combo ? (
                                                            <span className="binding-chips">
                                                                {formatKeyComboParts(combo, isLikelyMac).map((p, idx) => (
                                                                    <span key={`${p}-${idx}`} className={ShortcutClass}>{p}</span>
                                                                ))}
                                                            </span>
                                                        ) : (
                                                            <span className="binding-empty">Not set</span>
                                                        )}
                                                    </button>
                                                    {combo && !isRecording ? <button
                                                        type="button"
                                                        className="binding-clear-btn"
                                                        title="Clear binding"
                                                        onClick={() => handleClearShortcutSlot(action.id, slot)}
                                                    >
                                                        <Icon name="close" size={9} />
                                                    </button> : null}
                                                </div>;
                                            })}
                                            <div className="controls-reset-cell">
                                                {isModified ? <IconButton
                                                    compact
                                                    icon="heroArrowPath"
                                                    tooltip="Reset to default"
                                                    onClick={() => handleResetActionShortcuts(action.id)}
                                                /> : null}
                                            </div>
                                        </div>;
                                    })}
                                </div>;
                            })}
                        </div>
                    </div> : null}

                    {activeTab === "layout" ? <div className="tab-panel">
                        <div className="theme-section">
                            <div className="theme-section-header">
                                <Heading.h4>Tab strip placement</Heading.h4>
                            </div>
                            <div className="placement-grid">
                                {([
                                    {id: "top", label: "Top", desc: "Horizontal tab bar at the top"},
                                    {id: "bottom", label: "Bottom", desc: "Horizontal tab bar at the bottom"},
                                    {id: "left", label: "Left", desc: "Vertical sidebar on the left"},
                                    {id: "right", label: "Right", desc: "Vertical sidebar on the right"},
                                ] as Array<{id: TerminalTabStripPlacement; label: string; desc: string}>).map(opt => <button
                                    key={opt.id}
                                    type="button"
                                    className="placement-card"
                                    data-selected={settings.tabStripPlacement === opt.id}
                                    onClick={() => updateTerminalSettings({tabStripPlacement: opt.id})}
                                >
                                    <div className={`placement-wireframe placement-${opt.id}`}>
                                        <span className="wire-bar" />
                                        <span className="wire-body" />
                                    </div>
                                    <strong>{opt.label}</strong>
                                    <span>{opt.desc}</span>
                                </button>)}
                            </div>
                        </div>

                        {settings.tabStripPlacement === "left" || settings.tabStripPlacement === "right" ? (
                            <div className="settings-rows">
                                <div className="setting-row">
                                    <div className="setting-row-copy">
                                        <span className="setting-row-title">Sidebar width</span>
                                        <span className="setting-row-desc">
                                            You can also drag the inner edge of the vertical sidebar directly to resize it.
                                        </span>
                                    </div>
                                    <div className="setting-row-control setting-range-control">
                                        <div className="compact-range">
                                            <RangeInput
                                                min={180}
                                                max={420}
                                                value={settings.sidebarWidth}
                                                thumbColor="var(--linkColor)"
                                                ariaLabel="Sidebar width"
                                                onChange={val => updateTerminalSettings({sidebarWidth: val})}
                                            />
                                        </div>
                                        <span className="setting-range-value">{settings.sidebarWidth}px</span>
                                    </div>
                                </div>
                            </div>
                        ) : null}

                        <div className="field-section field-actions-left">
                            <Button
                                type="button"
                                color="ghost"
                                onClick={() => updateTerminalSettings({
                                    tabStripPlacement: TERMINAL_SETTINGS_DEFAULTS.tabStripPlacement,
                                    sidebarWidth: TERMINAL_SETTINGS_DEFAULTS.sidebarWidth,
                                })}
                            >
                                <Icon name="heroArrowPath" size={14} />
                                <span>Reset layout to default</span>
                            </Button>
                        </div>
                    </div> : null}
                </div>
            </div>
        </div>
    </ReactModal>;
}

function ColorField({
    label,
    value,
    onChange,
}: {
    label: string;
    value: string;
    onChange: (nextHex: string) => void;
}): React.ReactNode {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);
    const normalizedHex = normalizeHexColor(value) ?? "#000000";

    return <div className="color-field">
        <label className="color-swatch-well" style={{background: normalizedHex}} title={`Pick ${label.toLowerCase()} color`}>
            <input
                type="color"
                className="color-swatch-input"
                value={normalizedHex}
                onChange={e => onChange(e.target.value)}
            />
        </label>
        <span className="color-field-label">{label}</span>
        <input
            type="text"
            className="color-hex-input"
            aria-label={`${label} hex color`}
            value={draft}
            onChange={e => {
                setDraft(e.target.value);
                const normalized = normalizeHexColor(e.target.value);
                if (normalized) onChange(normalized);
            }}
            onBlur={() => setDraft(value)}
        />
    </div>;
}

const SettingsModalClass = injectStyle("terminal-settings-modal", k => `
    @keyframes terminal-cursor-block-blink {
        0%, 49% { background: var(--textPrimary); color: var(--backgroundDefault); }
        50%, 100% { background: transparent; color: var(--textPrimary); }
    }

    @keyframes terminal-cursor-bar-blink {
        0%, 49% { opacity: 1; }
        50%, 100% { opacity: 0; }
    }

    ${k} {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        font-family: var(--sansSerif);
        color: var(--textPrimary);
    }

    ${k} .settings-layout {
        display: flex;
        flex: 1 1 auto;
        min-height: 0;
    }

    ${k} .settings-nav {
        width: 180px;
        flex: none;
        padding: 16px 8px 16px 12px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        box-sizing: border-box;
    }

    ${k} .settings-nav-item {
        display: flex;
        align-items: center;
        gap: 9px;
        width: 100%;
        padding: 9px 12px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        font: inherit;
        font-size: 13.5px;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
        transition: background-color 110ms ease, color 110ms ease;
    }

    ${k} .settings-nav-item:hover {
        background: var(--rowHover);
        color: var(--textPrimary);
    }

    ${k} .settings-nav-item[data-active="true"] {
        background: var(--rowHover);
        color: var(--textPrimary);
        font-weight: 600;
    }

    ${k} .settings-nav-item[data-active="true"] svg {
        color: var(--linkColor);
    }

    ${k} .settings-content {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        padding: 18px 22px 24px 14px;
        display: flex;
        flex-direction: column;
        gap: 16px;
    }

    ${k} .settings-content-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex: none;
    }

    ${k} .preview-section {
        display: flex;
        flex-direction: column;
        gap: 6px;
        flex: none;
    }

    ${k} .preview-section-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 12px;
        color: var(--textSecondary);
    }

    ${k} .preview-label {
        font-weight: 600;
        color: var(--textPrimary);
    }

    ${k} .preview-meta {
        display: inline-flex;
        align-items: center;
        gap: 12px;
    }

    ${k} .live-preview-shell {
        padding: 12px 14px;
        border-radius: 6px;
        border: 1px solid var(--borderColor);
        overflow-x: auto;
        user-select: none;
    }

    ${k} .live-preview-canvas {
        display: block;
    }

    ${k} .tab-panel {
        display: flex;
        flex-direction: column;
        gap: 14px;
    }

    ${k} .theme-sections {
        display: flex;
        flex-direction: column;
        gap: 22px;
    }

    ${k} .theme-section {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }

    ${k} .theme-section-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
    }

    ${k} .import-inline-box {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 12px;
        border-radius: 6px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundCard);
    }

    ${k} .theme-toolbar-actions,
    ${k} .conflict-actions {
        display: flex;
        align-items: center;
        gap: 8px;
    }

    ${k} .inline-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
    }

    ${k} .inline-input-grow {
        flex: 1 1 200px;
        min-width: 160px;
    }

    ${k} .mono-textarea {
        font-family: var(--monospace);
        font-size: 12px;
    }

    ${k} .subpanel-card {
        padding: 14px;
        border-radius: 6px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        display: flex;
        flex-direction: column;
        gap: 12px;
    }

    ${k} .subpanel-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
    }

    ${k} .subpanel-footer {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
    }

    ${k} .muted-hint {
        font-size: 12px;
        color: var(--textSecondary);
    }

    ${k} .error-text {
        font-size: 12px;
        color: var(--errorMain);
    }

    ${k} .palette-group-title {
        margin-top: 2px;
    }

    ${k} .palette-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
        gap: 14px 12px;
    }

    ${k} .color-field {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
    }

    ${k} .color-swatch-well {
        position: relative;
        display: block;
        width: 100%;
        height: 44px;
        border-radius: 10px;
        box-shadow: inset 0 0 0 1px rgba(128, 128, 128, 0.24);
        cursor: pointer;
        overflow: hidden;
        transition: transform 120ms ease, box-shadow 120ms ease;
    }

    ${k} .color-swatch-well:hover {
        transform: translateY(-1px);
        box-shadow: inset 0 0 0 1px rgba(128, 128, 128, 0.4), 0 3px 10px rgba(0, 0, 0, 0.16);
    }

    ${k} .color-swatch-input {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        opacity: 0;
        padding: 0;
        border: 0;
        cursor: pointer;
    }

    ${k} .color-field-label {
        font-size: 12px;
        font-weight: 500;
        color: var(--textPrimary);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        margin-top: 2px;
    }

    ${k} .color-hex-input {
        width: 100%;
        min-width: 0;
        padding: 1px 0 2px;
        border: 0;
        border-bottom: 1px solid transparent;
        background: transparent;
        color: var(--textSecondary);
        font-family: var(--monospace);
        font-size: 11.5px;
        outline: none;
        box-sizing: border-box;
        transition: border-color 120ms ease, color 120ms ease;
    }

    ${k} .color-hex-input:hover {
        border-bottom-color: var(--borderColorHover);
    }

    ${k} .color-hex-input:focus {
        border-bottom-color: var(--linkColor);
        color: var(--textPrimary);
    }

    ${k} .theme-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(215px, 1fr));
        gap: 12px;
    }

    ${k} .theme-card {
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        aspect-ratio: 16 / 9;
        padding: 10px 12px;
        box-sizing: border-box;
        border-radius: 8px;
        border: 1px solid var(--borderColor);
        overflow: hidden;
        cursor: pointer;
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    ${k} .theme-card:hover {
        border-color: var(--borderColorHover);
    }

    ${k} .theme-card[data-selected="true"] {
        border-color: var(--linkColor);
        box-shadow: 0 0 0 1.5px var(--linkColor);
    }

    ${k} .theme-card-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        min-height: 22px;
    }

    ${k} .theme-card-name {
        font-size: 13px;
        font-weight: 600;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    ${k} .theme-card-actions {
        display: flex;
        align-items: center;
        flex: none;
        margin-right: -4px;
    }

    ${k} .theme-card-specimen {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        font-family: var(--monospace);
        user-select: none;
    }

    ${k} .theme-specimen-glyph {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        font-size: 24px;
        font-weight: 700;
        line-height: 1;
        letter-spacing: -0.02em;
    }

    ${k} .theme-specimen-cursor {
        display: inline-block;
        width: 2.5px;
        height: 22px;
        border-radius: 1px;
        opacity: 0.9;
    }

    ${k} .theme-specimen-tokens {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 2px;
        font-size: 11.5px;
        line-height: 1.3;
        font-weight: 500;
    }

    ${k} .theme-card-bottom {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
    }

    ${k} .theme-card-custom-label {
        font-size: 11.5px;
        font-weight: 500;
        color: var(--theme-card-fg);
    }

    ${k} .theme-swatch-dots {
        display: inline-flex;
        align-items: center;
    }

    ${k} .swatch-dot {
        position: relative;
        width: 16px;
        height: 16px;
        border-radius: 999px;
        box-shadow: 0 0 0 2px var(--theme-card-bg);
        transition: margin-left 170ms cubic-bezier(0.22, 1, 0.36, 1), transform 170ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    ${k} .swatch-dot + .swatch-dot {
        margin-left: -5px;
    }

    ${k} .theme-card:hover .swatch-dot + .swatch-dot {
        margin-left: -1px;
    }

    ${k} .theme-card:hover .swatch-dot {
        transform: scale(1.04);
    }

    ${k} .field-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    ${k} .field-actions-left {
        align-items: flex-start;
    }

    ${k} .font-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(215px, 1fr));
        gap: 12px;
    }

    ${k} .font-card {
        display: flex;
        flex-direction: column;
        justify-content: space-between;
        gap: 10px;
        min-height: 104px;
        padding: 10px 12px;
        box-sizing: border-box;
        border-radius: 8px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        text-align: left;
        cursor: pointer;
        font: inherit;
        overflow: hidden;
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    ${k} .font-card:hover {
        border-color: var(--borderColorHover);
    }

    ${k} .font-card[data-selected="true"] {
        border-color: var(--linkColor);
        box-shadow: 0 0 0 1.5px var(--linkColor);
    }

    ${k} .font-card-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        min-width: 0;
    }

    ${k} .font-card-name {
        font-size: 13px;
        font-weight: 600;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    ${k} .font-card-specimen {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        user-select: none;
    }

    ${k} .font-specimen-glyph {
        font-size: 24px;
        font-weight: 600;
        line-height: 1;
        color: var(--font-card-fg, var(--textPrimary));
    }

    ${k} .font-specimen-tokens {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 2px;
        font-size: 11.5px;
        line-height: 1.3;
        color: var(--font-card-fg-muted, var(--textSecondary));
    }

    ${k} .system-fonts-scroll {
        max-height: 290px;
        overflow-y: auto;
        padding: 2px;
    }

    ${k} .system-fonts-empty {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 12px;
        border-radius: 8px;
        border: 1px dashed var(--borderColor);
    }

    ${k} .settings-rows {
        display: flex;
        flex-direction: column;
    }

    ${k} .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 20px;
        padding: 12px 0;
        border-top: 1px solid var(--borderColor);
    }

    ${k} .setting-row:first-child {
        border-top: 0;
        padding-top: 4px;
    }

    ${k} .setting-row-clickable {
        cursor: pointer;
    }

    ${k} .setting-row-copy {
        flex: 1 1 auto;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .setting-row-title {
        font-size: 13.5px;
        font-weight: 600;
        color: var(--textPrimary);
    }

    ${k} .setting-row-desc {
        font-size: 12px;
        color: var(--textSecondary);
    }

    ${k} .setting-row-control {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 10px;
    }

    ${k} .setting-range-control {
        width: 210px;
    }

    ${k} .setting-range-control .compact-range {
        flex: 1 1 auto;
        min-width: 0;
    }

    ${k} .setting-range-value {
        min-width: 42px;
        text-align: right;
        font-size: 12.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: var(--textPrimary);
    }

    ${k} .compact-range > div {
        --rangeInputHeight: 24px;
        --rangeTrackHeight: 8px;
        --rangeThumbSize: 16px;
    }

    ${k} .compact-range input[type="range"] {
        padding: 8px 0;
    }

    ${k} .cursor-shape-grid,
    ${k} .placement-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 10px;
    }

    ${k} .shape-card,
    ${k} .placement-card {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 6px;
        padding: 12px;
        border-radius: 8px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        cursor: pointer;
        font: inherit;
        text-align: left;
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    ${k} .shape-card:hover,
    ${k} .placement-card:hover {
        border-color: var(--borderColorHover);
    }

    ${k} .shape-card .shape-card-desc,
    ${k} .placement-card span {
        font-size: 12px;
        color: var(--textSecondary);
    }

    ${k} .shape-card[data-selected="true"],
    ${k} .placement-card[data-selected="true"] {
        border-color: var(--linkColor);
        box-shadow: 0 0 0 1.5px var(--linkColor);
    }

    ${k} .shape-glyph-box {
        width: 100%;
        height: 40px;
        padding: 0 10px;
        box-sizing: border-box;
        border-radius: 6px;
        border: 1px solid var(--borderColor);
        display: flex;
        align-items: center;
        justify-content: flex-start;
        font-family: var(--monospace);
        font-size: 14px;
        color: var(--textPrimary);
        white-space: pre;
    }

    ${k} .shape-prompt {
        color: var(--textSecondary);
        margin-right: 6px;
    }

    ${k} .shape-cmd {
        color: var(--textPrimary);
    }

    ${k} .shape-demo {
        position: relative;
        display: inline-block;
        line-height: 1.25;
        color: var(--textPrimary);
    }

    ${k} .shape-demo-block {
        background: var(--textPrimary);
        color: var(--backgroundDefault);
        padding: 0 2px;
        border-radius: 1px;
    }

    ${k} .shape-demo-block[data-blinking="true"] {
        animation: terminal-cursor-block-blink 1.06s steps(1, end) infinite;
    }

    ${k} .shape-demo-bar {
        padding-left: 2px;
    }

    ${k} .shape-demo-bar::before {
        content: "";
        position: absolute;
        left: 0;
        top: 1px;
        bottom: 1px;
        width: 2px;
        background: var(--textPrimary);
    }

    ${k} .shape-demo-bar[data-blinking="true"]::before {
        animation: terminal-cursor-bar-blink 1.06s steps(1, end) infinite;
    }

    ${k} .shape-demo-underline {
        padding: 0 1px;
    }

    ${k} .shape-demo-underline::after {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 2px;
        background: var(--textPrimary);
    }

    ${k} .shape-demo-underline[data-blinking="true"]::after {
        animation: terminal-cursor-bar-blink 1.06s steps(1, end) infinite;
    }

    ${k} .placement-wireframe {
        width: 64px;
        height: 40px;
        border-radius: 5px;
        border: 1px solid var(--borderColorHover);
        padding: 3px;
        box-sizing: border-box;
        display: flex;
        gap: 3px;
    }

    ${k} .placement-top {
        flex-direction: column;
    }

    ${k} .placement-bottom {
        flex-direction: column-reverse;
    }

    ${k} .placement-left {
        flex-direction: row;
    }

    ${k} .placement-right {
        flex-direction: row-reverse;
    }

    ${k} .placement-top .wire-bar,
    ${k} .placement-bottom .wire-bar {
        height: 8px;
        width: 100%;
        border-radius: 2px;
        background: var(--linkColor);
        opacity: 0.8;
    }

    ${k} .placement-left .wire-bar,
    ${k} .placement-right .wire-bar {
        width: 16px;
        height: 100%;
        border-radius: 2px;
        background: var(--linkColor);
        opacity: 0.8;
    }

    ${k} .wire-body {
        flex: 1;
        border-radius: 2px;
        background: var(--rowHover);
    }

    ${k} .controls-list {
        display: flex;
        flex-direction: column;
        gap: 14px;
    }

    ${k} .controls-group {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .controls-group-head,
    ${k} .controls-row {
        display: grid;
        grid-template-columns: minmax(170px, 1fr) minmax(165px, 0.9fr) minmax(165px, 0.9fr) 30px;
        align-items: center;
        gap: 8px;
    }

    ${k} .controls-group-head {
        padding: 4px 6px 6px;
        border-bottom: 1px solid var(--borderColor);
        font-size: 12.5px;
        font-weight: 600;
        color: var(--textPrimary);
    }

    ${k} .controls-col-label {
        font-weight: 500;
        color: var(--textSecondary);
    }

    ${k} .controls-row {
        padding: 4px 6px;
        border-radius: 6px;
    }

    ${k} .controls-row:hover {
        background: var(--rowHover);
    }

    ${k} .controls-action-label {
        font-size: 13px;
    }

    ${k} .binding-slot-wrap {
        position: relative;
        display: flex;
        align-items: center;
    }

    ${k} .binding-slot-btn {
        width: 100%;
        min-height: 30px;
        padding: 4px 24px 4px 8px;
        border-radius: 5px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        display: flex;
        align-items: center;
        font: inherit;
        font-size: 12.5px;
        cursor: pointer;
        text-align: left;
    }

    ${k} .binding-slot-btn:hover {
        border-color: var(--borderColorHover);
    }

    ${k} .binding-slot-btn[data-recording="true"] {
        border-color: var(--linkColor);
        background: var(--rowActive);
    }

    ${k} .recording-label {
        font-size: 12px;
        font-weight: 500;
        color: var(--linkColor);
    }

    ${k} .binding-chips {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        flex-wrap: wrap;
    }

    ${k} .binding-empty {
        font-size: 12px;
        color: var(--textSecondary);
        opacity: 0.65;
    }

    ${k} .binding-clear-btn {
        position: absolute;
        right: 5px;
        width: 18px;
        height: 18px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--textSecondary);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        opacity: 0.6;
    }

    ${k} .binding-clear-btn:hover {
        background: var(--rowHover);
        color: var(--textPrimary);
        opacity: 1;
    }

    ${k} .controls-reset-cell {
        display: flex;
        justify-content: center;
    }

    ${k} .${ShortcutClass} {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
    }

    @media (max-width: 720px) {
        ${k} .settings-layout {
            flex-direction: column;
        }
        ${k} .settings-nav {
            width: 100%;
            flex-direction: row;
            overflow-x: auto;
            padding: 10px 12px 4px;
        }
        ${k} .settings-nav-item {
            width: auto;
        }
        ${k} .setting-row {
            flex-wrap: wrap;
        }
        ${k} .controls-group-head,
        ${k} .controls-row {
            grid-template-columns: minmax(120px, 1fr) 1fr 1fr 28px;
        }
    }
`);
