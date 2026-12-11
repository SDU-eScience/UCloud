import * as React from "react";
import {useEffect, useRef, useState} from "react";
import {Feature, hasFeature} from "@/Features";
import {useBackendFeatures} from "@/Features/backend";
import {isLikelyMac} from "@/UtilityFunctions";
import {FitAddon as XtermFitAddon} from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {Terminal as XtermTerminal} from "@xterm/xterm";
import type {GhosttyCell, Terminal as GhosttyTerminalType} from "ghostty-web";
import ghosttyWasmUrl from "ghostty-web/ghostty-vt.wasm?url";
import {
    getActiveTerminalTheme,
    getSurfaceTerminalTheme,
    isHexColorLight,
    isRelativeColorLight,
    PALETTE_ANSI_KEYS,
    parseHexRgb,
    subscribeTerminalThemeChange,
    TerminalPalette,
} from "@/Terminal/Themes";
import {
    buildTerminalFontFamilyCss,
    ensureTerminalFontLoaded,
    getTerminalFontFeatureSettings,
    getTerminalSettings,
    subscribeTerminalSettings,
    TerminalCursorStyle,
} from "@/Terminal/Settings";

export const TERMINAL_DEFAULT_FONT_SIZE = 15;
export const TERMINAL_MIN_FONT_SIZE = 10;
export const TERMINAL_MAX_FONT_SIZE = 28;

export interface TerminalSearchMatch {
    lineIndex: number;
    col: number;
    length: number;
}

export interface TerminalEngineHandle {
    readonly cols: number;
    readonly rows: number;
    readonly measured: boolean;
    write(data: string | Uint8Array): void;
    writeReplay(data: string | Uint8Array): void;
    appendText(text: string): void;
    reset(): void;
    focus(): void;
    blur(): void;
    resize(cols: number, rows: number): void;
    fit(): void;
    setVisible(visible: boolean): void;
    setCursorVisible(visible: boolean): void;
    setCursorBlink(enabled: boolean): void;
    setFontSize(size: number): void;
    getFontSize(): number;
    search(query: string, caseSensitive: boolean): TerminalSearchMatch[];
    setSearchHighlights(matches: TerminalSearchMatch[], activeIndex: number): void;
    jumpToMatch(match: TerminalSearchMatch): void;
    clearSelection(): void;
    onData(listener: (data: string) => void): () => void;
    onResize(listener: (dims: {cols: number; rows: number}) => void): () => void;
    onMeasured(listener: () => void): () => void;
    onTitleChange(listener: (title: string) => void): () => void;
    onBell(listener: () => void): () => void;
    onOsc777(listener: (data: string) => void): () => void;
}

export interface UseTerminalEngineOptions {
    autofit?: boolean;
    readOnly?: boolean;
    visible?: boolean;
    cursorVisible?: boolean;
    cursorBlink?: boolean;
    fontSize?: number;
    theme?: "settings" | "surface";
    preventFocusScroll?: boolean;
    keyInterceptor?: (event: KeyboardEvent) => boolean;
    frameTargetRef?: React.RefObject<HTMLElement | null>;
}

export interface UseTerminalEngineResult {
    termRef: React.RefObject<HTMLDivElement | null>;
    handle: TerminalEngineHandle;
    ready: boolean;
    engine: "ghostty" | "xterm";
}

type GhosttyModule = typeof import("ghostty-web");
type RgbTuple = [number, number, number];
type GhosttyColorRemap = Map<number, RgbTuple>;
type HoverLinkRange = {startX: number; startY: number; endX: number; endY: number};

interface GhosttyRenderConfig {
    fontWeight: number;
    lineHeight: number;
    fontLigatures: boolean;
}

interface SearchHighlightsState {
    byLine: Map<number, Array<{col: number; endCol: number; active: boolean}>>;
    version: number;
}

interface GhosttyRendererInternal {
    ctx?: CanvasRenderingContext2D;
    canvas?: HTMLCanvasElement;
    devicePixelRatio?: number;
    metrics?: {width: number; height: number; baseline: number};
    fontSize?: number;
    fontFamily?: string;
    measureFont?: () => {width: number; height: number; baseline: number};
    remeasureFont?: () => void;
    setFontFamily?: (family: string) => void;
    setFontSize?: (size: number) => void;
    setCursorStyle?: (style: TerminalCursorStyle) => void;
    setCursorBlink?: (enabled: boolean) => void;
    setTheme?: (theme: TerminalPalette) => void;
    theme?: {background: string; selectionBackground: string; selectionForeground: string; cursor: string};
    currentBuffer?: {getGraphemeString?(row: number, col: number): string} | null;
    currentSelectionCoords?: {startRow: number; startCol: number; endRow: number; endCol: number} | null;
    isInSelection?: (col: number, row: number) => boolean;
    renderLine?: (cells: GhosttyCell[], row: number, cols: number) => void;
    renderScrollbar?: (viewportY: number, scrollbackLength: number, rows: number, opacity?: number) => void;
    render?: (buffer: unknown, forceAll?: boolean, viewportY?: number, scrollbackProvider?: unknown, scrollbarOpacity?: number) => void;
    resize?: (cols: number, rows: number) => void;
    cursorVisible?: boolean;
    hoveredHyperlinkId?: number;
    previousHoveredHyperlinkId?: number;
    hoveredLinkRange?: HoverLinkRange | null;
    previousHoveredLinkRange?: unknown;
    selectionManager?: {hasSelection(): boolean; getDirtySelectionRows(): Set<number>};
}

interface EngineBackend {
    readonly cols: number;
    readonly rows: number;
    start(): void;
    write(data: string | Uint8Array): void;
    writeReplay(data: string | Uint8Array): void;
    reset(): void;
    focus(): void;
    blur(): void;
    resize(cols: number, rows: number): void;
    fit(): void;
    setVisible(visible: boolean): void;
    applyCursorVisible(visible: boolean, blink: boolean): void;
    applyCursorBlink(enabled: boolean): void;
    applyFontSize(size: number): void;
    search(query: string, caseSensitive: boolean): TerminalSearchMatch[];
    onSearchHighlightsChanged(): void;
    jumpToMatch(match: TerminalSearchMatch): void;
    clearSelection(): void;
    dispose(): void;
}

let ghosttyModulePromise: Promise<GhosttyModule> | null = null;
const REMAP_PALETTE_KEYS: Array<keyof TerminalPalette> = ["background", "foreground", ...PALETTE_ANSI_KEYS];
const LIGATURE_PUNCT_CODES = new Set(Array.from("!#$%&*+-./:;<=>?@[\\]^_{|}~", ch => ch.charCodeAt(0)));
const oscDecoder = new TextDecoder();

function subscribeSet<T>(set: Set<T>, listener: T): () => void {
    set.add(listener);
    return () => { set.delete(listener); };
}

function clampFontSize(size: number): number {
    return Math.min(TERMINAL_MAX_FONT_SIZE, Math.max(TERMINAL_MIN_FONT_SIZE, size));
}

function themeWithCursor(base: TerminalPalette, cursorVisible: boolean): TerminalPalette {
    return {...base, cursor: cursorVisible ? base.cursor : "transparent"};
}

function isClipboardShortcut(event: KeyboardEvent, code: "KeyC" | "KeyV"): boolean {
    if (event.type !== "keydown" || event.getModifierState("AltGraph") || event.code !== code) return false;
    return isLikelyMac
        ? (event.metaKey && !event.ctrlKey && !event.altKey)
        : (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey);
}

function isReadOnlyAllowedKey(event: KeyboardEvent): boolean {
    if (isClipboardShortcut(event, "KeyC")) return true;
    return !event.ctrlKey && !event.metaKey && !event.altKey && event.shiftKey && (event.key === "PageUp" || event.key === "PageDown");
}

function patchFocusPreventScroll(element: HTMLElement): () => void {
    const originalFocus = element.focus;
    element.focus = () => originalFocus.call(element, {preventScroll: true});
    return () => {
        element.focus = originalFocus;
    };
}

function scanOsc777(data: string | Uint8Array, state: {carry: string}, listeners: Set<(payload: string) => void>): void {
    if (listeners.size === 0) return;
    const combined = state.carry + (typeof data === "string" ? data : oscDecoder.decode(data));
    const prefix = "\x1b]777;";
    let from = 0;
    while (true) {
        const start = combined.indexOf(prefix, from);
        if (start === -1) {
            state.carry = combined.slice(Math.max(0, combined.length - prefix.length));
            return;
        }
        const payloadStart = start + prefix.length;
        const bel = combined.indexOf("\x07", payloadStart);
        const st = combined.indexOf("\x1b\\", payloadStart);
        const useBel = bel !== -1 && (st === -1 || bel < st);
        const end = useBel ? bel : st;
        if (end === -1) {
            state.carry = combined.slice(start);
            return;
        }
        const payload = combined.slice(payloadStart, end);
        for (const fn of listeners) fn(payload);
        from = end + (useBel ? 1 : 2);
    }
}

function searchBufferLines(
    totalLines: number,
    getLine: (lineIndex: number) => string,
    query: string,
    caseSensitive: boolean,
): TerminalSearchMatch[] {
    if (!query) return [];
    const needle = caseSensitive ? query : query.toLowerCase();
    const matches: TerminalSearchMatch[] = [];
    for (let lineIndex = 0; lineIndex < totalLines; lineIndex++) {
        const text = getLine(lineIndex);
        if (!text) continue;
        const hay = caseSensitive ? text : text.toLowerCase();
        let pos = 0;
        while (pos <= hay.length - needle.length) {
            const found = hay.indexOf(needle, pos);
            if (found === -1) break;
            matches.push({lineIndex, col: found, length: query.length});
            pos = found + Math.max(1, needle.length);
            if (matches.length >= 2000) return matches;
        }
    }
    return matches;
}

function buildGhosttyColorRemap(from: TerminalPalette, to: TerminalPalette): GhosttyColorRemap | null {
    if (from === to) return null;
    const map: GhosttyColorRemap = new Map();
    for (const key of REMAP_PALETTE_KEYS) {
        const src = parseHexRgb(from[key]);
        const dst = parseHexRgb(to[key]);
        if (src && dst) map.set((src[0] << 16) | (src[1] << 8) | src[2], dst);
    }
    return map;
}

function resolveCellRgb(cell: GhosttyCell, isFg: boolean, remap: GhosttyColorRemap | null): RgbTuple {
    const useFg = isFg !== ((cell.flags & 16) !== 0);
    const r = useFg ? cell.fg_r : cell.bg_r;
    const g = useFg ? cell.fg_g : cell.bg_g;
    const b = useFg ? cell.fg_b : cell.bg_b;
    return remap?.get((r << 16) | (g << 8) | b) ?? [r, g, b];
}

function cellBgCss(cell: GhosttyCell, defaultBg: string, remap: GhosttyColorRemap | null): string {
    const [r, g, b] = resolveCellRgb(cell, false, remap);
    return r === 0 && g === 0 && b === 0 ? defaultBg : `rgb(${r},${g},${b})`;
}

function inLinkRange(range: HoverLinkRange | null | undefined, row: number, col: number): boolean {
    if (!range) return false;
    return (
        (row === range.startY && col >= range.startX && (row < range.endY || col <= range.endX)) ||
        (row > range.startY && row < range.endY) ||
        (row === range.endY && col <= range.endX && (row > range.startY || col >= range.startX))
    );
}

function buildBandGradient(rowColors: string[], rowHeight: number, fallback: string): string {
    if (rowColors.length === 0) return fallback;
    const stops: Array<{color: string; start: number; end: number}> = [];
    for (let y = 0; y < rowColors.length; y++) {
        const prev = stops[stops.length - 1];
        if (prev && prev.color === rowColors[y]) prev.end = y + 1;
        else stops.push({color: rowColors[y], start: y, end: y + 1});
    }
    if (stops.length === 1) return stops[0].color;
    return `linear-gradient(to bottom, ${stops.map((s, i) =>
        `${s.color} ${(s.start * rowHeight).toFixed(2)}px, ${s.color} ${i === stops.length - 1 ? "100%" : `${(s.end * rowHeight).toFixed(2)}px`}`,
    ).join(", ")})`;
}

function applyGhosttyFrameColorsToDom(
    term: GhosttyTerminalType,
    containerEl: HTMLDivElement | null,
    targetEl: HTMLElement | null,
    defaultBg: string,
    remap: GhosttyColorRemap | null,
    lastKey: {value: string},
): void {
    if (!targetEl) return;
    const cols = term.cols;
    const rows = term.rows;
    const cw = term.renderer?.charWidth ?? 0;
    const ch = term.renderer?.charHeight ?? 0;
    const canvasWidth = cols * cw;
    const canvasHeight = rows * ch;
    const canvasLeft = containerEl ? Math.floor(Math.max(0, containerEl.clientWidth - canvasWidth) / 2) : 0;

    let top = defaultBg;
    let bottom = defaultBg;
    let leftBg = defaultBg;
    let rightBg = defaultBg;

    if (term.wasmTerm && cols > 0 && rows > 0) {
        term.wasmTerm.update();
        const viewport = term.wasmTerm.getViewport();
        const sbLen = term.getScrollbackLength();
        const vpOff = Math.floor(term.getViewportY());

        const rowSlice = (y: number): {cells: GhosttyCell[] | null; start: number; len: number} => {
            if (vpOff > 0 && y < vpOff) {
                const idx = sbLen - vpOff + y;
                const line = idx >= 0 && idx < sbLen ? term.getScrollbackLine(idx) : null;
                return {cells: line, start: 0, len: line?.length ?? 0};
            }
            const screenRow = y - vpOff;
            const start = screenRow * cols;
            if (screenRow < 0 || screenRow >= rows || start + cols > viewport.length) return {cells: null, start: 0, len: 0};
            return {cells: viewport, start, len: cols};
        };

        const dominantBg = (y: number): string => {
            const {cells, start, len} = rowSlice(y);
            if (!cells || len <= 0) return defaultBg;
            const counts = new Map<string, number>();
            let first = defaultBg;
            let firstSet = false;
            for (let i = 0; i < len; i++) {
                const c = cells[start + i];
                if (!c || c.width === 0) continue;
                const col = cellBgCss(c, defaultBg, remap);
                if (!firstSet) { first = col; firstSet = true; }
                counts.set(col, (counts.get(col) ?? 0) + Math.max(1, c.width));
            }
            let best = first;
            let bestN = -1;
            let tied = false;
            for (const [col, n] of counts) {
                if (n > bestN) { bestN = n; best = col; tied = false; }
                else if (n === bestN) tied = true;
            }
            return tied ? first : best;
        };

        top = dominantBg(0);
        bottom = dominantBg(rows - 1);
        const leftRows = new Array<string>(rows);
        const rightRows = new Array<string>(rows);
        for (let y = 0; y < rows; y++) {
            const {cells, start, len} = rowSlice(y);
            let lc = defaultBg;
            let rc = defaultBg;
            if (cells && len > 0) {
                for (let i = 0; i < len; i++) {
                    const c = cells[start + i];
                    if (c && c.width !== 0) { lc = cellBgCss(c, defaultBg, remap); break; }
                }
                for (let i = len - 1; i >= 0; i--) {
                    const c = cells[start + i];
                    if (c && c.width !== 0) { rc = cellBgCss(c, defaultBg, remap); break; }
                }
            }
            leftRows[y] = lc;
            rightRows[y] = rc;
        }
        leftBg = buildBandGradient(leftRows, ch, defaultBg);
        rightBg = buildBandGradient(rightRows, ch, defaultBg);
    }

    const key = `${top}|${bottom}|${leftBg}|${rightBg}|${canvasLeft}|${canvasWidth.toFixed(1)}|${canvasHeight.toFixed(1)}`;
    if (key === lastKey.value) return;
    lastKey.value = key;

    const headerLight = isRelativeColorLight(top);
    const s = targetEl.style;
    s.setProperty("--pane-header-bg", top);
    if (headerLight !== null) s.setProperty("--pane-header-fg", headerLight ? "#1f2328" : "#e6edf3");
    s.setProperty("--pane-edge-bottom", bottom);
    s.setProperty("--pane-edge-left", leftBg);
    s.setProperty("--pane-edge-right", rightBg);
    s.setProperty("--pane-canvas-left", `${canvasLeft}px`);
    s.setProperty("--pane-canvas-w", `${canvasWidth}px`);
    s.setProperty("--pane-canvas-h", `${Math.ceil(canvasHeight)}px`);
    targetEl.dataset.hasFrame = canvasHeight > 0 ? "true" : "false";
}

function installGhosttyRendererPatches(
    term: GhosttyTerminalType,
    getColorRemap: () => GhosttyColorRemap | null,
    getVisible: () => boolean,
    getRenderConfig: () => GhosttyRenderConfig,
    getSearchHighlights: () => SearchHighlightsState,
    getTheme: () => TerminalPalette,
): void {
    const renderer = term.renderer as unknown as GhosttyRendererInternal | undefined;
    if (!renderer) return;

    const measureCtx = document.createElement("canvas").getContext("2d");
    if (measureCtx && typeof renderer.measureFont === "function") {
        renderer.measureFont = () => {
            const cfg = getRenderConfig();
            const fontSize = renderer.fontSize ?? 15;
            measureCtx.font = `${cfg.fontWeight} ${fontSize}px ${renderer.fontFamily ?? "monospace"}`;
            const m = measureCtx.measureText("M");
            const ascent = m.actualBoundingBoxAscent || fontSize * 0.8;
            const descent = m.actualBoundingBoxDescent || fontSize * 0.2;
            const glyphH = ascent + descent;
            const height = Math.max(Math.ceil(glyphH) + 2, Math.round(fontSize * cfg.lineHeight));
            return {width: Math.max(1, Math.ceil(m.width)), height, baseline: Math.round((height - glyphH) / 2 + ascent)};
        };
        renderer.remeasureFont?.();
    }

    if (typeof renderer.renderLine === "function" && renderer.ctx && renderer.metrics && renderer.theme) {
        renderer.renderLine = (cells: GhosttyCell[], row: number, cols: number) => {
            const ctx = renderer.ctx!;
            const {width: cw, height: ch, baseline} = renderer.metrics!;
            const theme = renderer.theme!;
            const cfg = getRenderConfig();
            const yPx = row * ch;
            const remap = getColorRemap();
            const hasSel = renderer.currentSelectionCoords != null;
            const defaultBg = theme.background;

            ctx.fillStyle = defaultBg;
            ctx.fillRect(0, yPx, cols * cw, ch);

            let runColor = "";
            let runStart = -1;
            let runCols = 0;
            const flushBg = () => {
                if (runStart === -1) return;
                ctx.fillStyle = runColor;
                ctx.fillRect(runStart * cw, yPx, runCols * cw, ch);
                runStart = -1;
                runCols = 0;
            };
            for (let col = 0; col < cells.length; col++) {
                const cell = cells[col];
                if (cell.width === 0) continue;
                let bg = "";
                if (hasSel && renderer.isInSelection?.(col, row)) {
                    bg = theme.selectionBackground;
                } else {
                    const css = cellBgCss(cell, defaultBg, remap);
                    if (css !== defaultBg) bg = css;
                }
                if (bg && runStart !== -1 && bg === runColor && runStart + runCols === col) {
                    runCols += cell.width;
                } else {
                    flushBg();
                    if (bg) { runColor = bg; runStart = col; runCols = cell.width; }
                }
            }
            flushBg();

            const fontSize = renderer.fontSize ?? 15;
            const fontFamily = renderer.fontFamily ?? "monospace";
            if (renderer.canvas) {
                const variant = cfg.fontLigatures ? "contextual common-ligatures" : "none";
                const features = getTerminalFontFeatureSettings(fontFamily, cfg.fontLigatures);
                if (renderer.canvas.style.fontVariantLigatures !== variant) renderer.canvas.style.fontVariantLigatures = variant;
                if (renderer.canvas.style.fontFeatureSettings !== features) renderer.canvas.style.fontFeatureSettings = features;
            }
            const ctxExt = ctx as CanvasRenderingContext2D & {textRendering?: string};
            const textRendering = cfg.fontLigatures ? "optimizeLegibility" : "auto";
            if (ctxExt.textRendering !== textRendering) ctxExt.textRendering = textRendering;

            const boldW = Math.min(900, Math.max(600, cfg.fontWeight + 300));
            const fonts = [
                `${cfg.fontWeight} ${fontSize}px ${fontFamily}`,
                `${boldW} ${fontSize}px ${fontFamily}`,
                `italic ${cfg.fontWeight} ${fontSize}px ${fontFamily}`,
                `italic ${boldW} ${fontSize}px ${fontFamily}`,
            ];

            let curFont = "";
            let curFill = "";
            let curAlpha = 1;
            const hoveredId = renderer.hoveredHyperlinkId || 0;
            const hoveredRange = renderer.hoveredLinkRange;
            const buf = renderer.currentBuffer;

            const cellFg = (cell: GhosttyCell, col: number) => {
                if (hasSel && renderer.isInSelection?.(col, row)) return theme.selectionForeground;
                const [r, g, b] = resolveCellRgb(cell, true, remap);
                return `rgb(${r},${g},${b})`;
            };

            const drawDecor = (cell: GhosttyCell, col: number, fill: string, link: boolean, hover: boolean) => {
                const flags = cell.flags;
                const x = col * cw;
                const w = cw * cell.width;
                const line = (y: number, color: string) => {
                    if (curAlpha !== 1) { ctx.globalAlpha = 1; curAlpha = 1; }
                    ctx.strokeStyle = color;
                    ctx.lineWidth = 1;
                    ctx.beginPath();
                    ctx.moveTo(x, y);
                    ctx.lineTo(x + w, y);
                    ctx.stroke();
                };
                if ((flags & 4) !== 0) line(yPx + baseline + 2, fill);
                if ((flags & 8) !== 0) line(yPx + ch / 2, fill);
                if (link || hover) line(yPx + baseline + 2, "#4A90E2");
            };

            for (let col = 0; col < cells.length; col++) {
                const cell = cells[col];
                if (cell.width === 0 || (cell.flags & 32) !== 0) continue;
                const cp = cell.codepoint;
                const link = hoveredId > 0 && cell.hyperlink_id === hoveredId;
                const hover = inLinkRange(hoveredRange, row, col);
                const blank = cell.grapheme_len === 0 && (cp === 0 || cp === 32);
                if (blank && (cell.flags & 12) === 0 && !link && !hover) continue;

                const fill = cellFg(cell, col);
                if (!blank) {
                    const styleKey = cell.flags & 3;
                    const font = fonts[styleKey];
                    if (font !== curFont) { ctx.font = font; curFont = font; }
                    if (fill !== curFill) { ctx.fillStyle = fill; curFill = fill; }
                    const alpha = (cell.flags & 128) !== 0 ? 0.5 : 1;
                    if (alpha !== curAlpha) { ctx.globalAlpha = alpha; curAlpha = alpha; }

                    if (cfg.fontLigatures && cell.width === 1 && cell.grapheme_len === 0 && LIGATURE_PUNCT_CODES.has(cp)) {
                        let end = col + 1;
                        let token = String.fromCodePoint(cp);
                        while (end < cells.length) {
                            const nc = cells[end];
                            if (
                                nc.width !== 1 || nc.grapheme_len !== 0 || (nc.flags & 32) !== 0 ||
                                (nc.flags & 3) !== styleKey || ((nc.flags & 128) !== 0 ? 0.5 : 1) !== alpha ||
                                !LIGATURE_PUNCT_CODES.has(nc.codepoint) || cellFg(nc, end) !== fill
                            ) break;
                            token += String.fromCodePoint(nc.codepoint);
                            end++;
                        }
                        if (end > col + 1) {
                            ctx.fillText(token, col * cw, yPx + baseline);
                            for (let c = col; c < end; c++) {
                                drawDecor(cells[c], c, fill, hoveredId > 0 && cells[c].hyperlink_id === hoveredId, inLinkRange(hoveredRange, row, c));
                            }
                            col = end - 1;
                            continue;
                        }
                    }

                    const str = cell.grapheme_len > 0 && buf?.getGraphemeString
                        ? buf.getGraphemeString(row, col)
                        : String.fromCodePoint(cp);
                    ctx.fillText(str, col * cw, yPx + baseline);
                }
                drawDecor(cell, col, fill, link, hover);
            }
            if (curAlpha !== 1) ctx.globalAlpha = 1;
        };
    }

    if (typeof renderer.renderScrollbar === "function" && renderer.ctx && renderer.canvas) {
        renderer.renderScrollbar = (viewportY: number, scrollbackLength: number, rows: number, opacity = 1) => {
            if (opacity <= 0 || scrollbackLength <= 0) return;
            const ctx = renderer.ctx!;
            const canvas = renderer.canvas!;
            const dpr = renderer.devicePixelRatio || window.devicePixelRatio || 1;
            const trackH = canvas.height / dpr - 8;
            if (trackH <= 0) return;
            const barX = canvas.width / dpr - 12;
            const thumbH = Math.max(20, (rows / (scrollbackLength + rows)) * trackH);
            const thumbY = 4 + (trackH - thumbH) * (1 - viewportY / scrollbackLength);
            ctx.fillStyle = `rgba(128,128,128,${0.1 * opacity})`;
            ctx.fillRect(barX, 4, 8, trackH);
            ctx.fillStyle = `rgba(128,128,128,${(viewportY > 0 ? 0.5 : 0.3) * opacity})`;
            ctx.fillRect(barX, thumbY, 8, thumbH);
        };
    }

    if (typeof renderer.render === "function") {
        const originalRender = renderer.render.bind(renderer);
        let lastKey = "";
        const rowCache: GhosttyCell[][] = [];

        renderer.render = (buffer: unknown, forceAll = false, viewportY = 0, scrollbackProvider?: unknown, scrollbarOpacity = 0) => {
            if (!getVisible()) return;
            const wasmBuf = buffer as {
                update(): number;
                getCursor(): {x: number; y: number; visible: boolean};
                getDimensions(): {cols: number; rows: number};
                getViewport(): GhosttyCell[];
                getLine(row: number): GhosttyCell[] | null;
            };
            const dirtyState = wasmBuf.update();
            const dims = wasmBuf.getDimensions();
            const cursor = wasmBuf.getCursor();
            const sbLen = (scrollbackProvider as {getScrollbackLength(): number} | undefined)?.getScrollbackLength() ?? 0;
            const snappedY = Math.max(0, Math.min(sbLen, Math.floor(viewportY)));
            const selMgr = renderer.selectionManager;
            const hasSel = Boolean(selMgr?.hasSelection());
            const dirtySel = Boolean(selMgr && selMgr.getDirtySelectionRows().size > 0);
            const hoverChanged =
                renderer.hoveredHyperlinkId !== renderer.previousHoveredHyperlinkId ||
                renderer.hoveredLinkRange !== renderer.previousHoveredLinkRange;
            const searchState = getSearchHighlights();
            const stateKey = `${snappedY}|${sbLen}|${scrollbarOpacity}|${dims.cols}|${dims.rows}|${cursor.x}|${cursor.y}|${cursor.visible}|${Boolean(renderer.cursorVisible)}|${hasSel}|${searchState.version}`;

            if (!forceAll && dirtyState === 0 && !dirtySel && !hoverChanged && !hasSel && stateKey === lastKey) return;
            const prevParts = lastKey.split("|");
            const effectiveForce = forceAll || prevParts[0] !== String(snappedY) || prevParts[2] !== String(scrollbarOpacity) || prevParts[10] !== String(searchState.version);
            lastKey = stateKey;

            const origGetLine = wasmBuf.getLine;
            let cachedVp: GhosttyCell[] | null = null;
            wasmBuf.getLine = (row: number): GhosttyCell[] | null => {
                if (row < 0 || row >= dims.rows) return null;
                if (cachedVp === null) cachedVp = wasmBuf.getViewport();
                const start = row * dims.cols;
                if (start + dims.cols > cachedVp.length) return null;
                let slice = rowCache[row];
                if (!slice) { slice = new Array<GhosttyCell>(dims.cols); rowCache[row] = slice; }
                slice.length = dims.cols;
                for (let c = 0; c < dims.cols; c++) slice[c] = cachedVp[start + c];
                return slice;
            };

            try {
                originalRender(buffer, effectiveForce, snappedY, scrollbackProvider, scrollbarOpacity);
            } finally {
                wasmBuf.getLine = origGetLine;
            }

            if (searchState.byLine.size > 0 && renderer.ctx && renderer.metrics) {
                const {width: cw, height: ch} = renderer.metrics;
                const accentHex = getTheme().yellow || "#e3b341";
                const [yr, yg, yb] = parseHexRgb(accentHex) ?? [227, 179, 65];
                const ctx = renderer.ctx;
                ctx.save();
                for (let row = 0; row < dims.rows; row++) {
                    const spans = searchState.byLine.get(sbLen - snappedY + row);
                    if (!spans) continue;
                    for (const span of spans) {
                        const x = span.col * cw;
                        const y = row * ch;
                        const w = (span.endCol - span.col) * cw;
                        ctx.fillStyle = span.active ? `rgba(${yr},${yg},${yb},0.55)` : `rgba(${yr},${yg},${yb},0.28)`;
                        ctx.fillRect(x, y, w, ch);
                        if (span.active) {
                            ctx.strokeStyle = accentHex;
                            ctx.lineWidth = 1.5;
                            ctx.strokeRect(x + 0.75, y + 0.75, Math.max(0, w - 1.5), Math.max(0, ch - 1.5));
                        }
                    }
                }
                ctx.restore();
            }
        };
    }

    const internal = term as unknown as {
        cols: number; rows: number; isDisposed: boolean; isOpen: boolean; viewportY: number;
        resizeEmitter?: {fire(dims: {cols: number; rows: number}): void};
    };
    term.resize = (nextCols: number, nextRows: number) => {
        if (internal.isDisposed || !internal.isOpen || (nextCols === internal.cols && nextRows === internal.rows)) return;
        internal.cols = nextCols;
        internal.rows = nextRows;
        term.wasmTerm?.resize(nextCols, nextRows);
        renderer.resize?.(nextCols, nextRows);
        internal.resizeEmitter?.fire({cols: nextCols, rows: nextRows});
        if (term.wasmTerm && getVisible()) renderer.render?.(term.wasmTerm, true, internal.viewportY, term);
    };
}

interface ControllerState {
    backend: EngineBackend | null;
    measured: boolean;
    visible: boolean;
    cursorVisible: boolean;
    cursorBlink: boolean;
    cursorBlinkSetting: boolean;
    typingBlinkPause: boolean;
    typingBlinkTimer: number | null;
    fontSize: number;
    lastSettingFontSize: number;
    autofit: boolean;
    readOnly: boolean;
    theme: "settings" | "surface";
    preventFocusScroll: boolean;
    keyInterceptor?: (event: KeyboardEvent) => boolean;
    frameTargetRef?: React.RefObject<HTMLElement | null>;
    pendingWrites: Array<{data: string | Uint8Array; replay: boolean}>;
    pendingSize: {cols: number; rows: number} | null;
    pendingFocus: boolean;
    oscState: {carry: string};
    searchHighlights: SearchHighlightsState;
    dataListeners: Set<(data: string) => void>;
    resizeListeners: Set<(dims: {cols: number; rows: number}) => void>;
    measuredListeners: Set<() => void>;
    titleListeners: Set<(title: string) => void>;
    bellListeners: Set<() => void>;
    osc777Listeners: Set<(payload: string) => void>;
}

function createTerminalController(options: UseTerminalEngineOptions): {
    state: ControllerState;
    handle: TerminalEngineHandle;
    effectiveBlink: () => boolean;
    pauseBlinkForTyping: () => void;
    clearBlinkTimer: () => void;
    markMeasured: () => void;
    resolveTheme: (element?: HTMLElement | null) => TerminalPalette;
    wireCommonEvents: (
        term: {
            onData: (cb: (data: string) => void) => {dispose(): void};
            onResize: (cb: (dims: {cols: number; rows: number}) => void) => {dispose(): void};
            onTitleChange: (cb: (title: string) => void) => {dispose(): void};
            onBell: (cb: () => void) => {dispose(): void};
        },
        isReplaying: () => boolean,
    ) => Array<{dispose(): void}>;
    flushPending: (backend: EngineBackend) => void;
} {
    const initial = getTerminalSettings();
    const state: ControllerState = {
        backend: null,
        measured: false,
        visible: options.visible !== false,
        cursorVisible: options.cursorVisible ?? !options.readOnly,
        cursorBlink: options.cursorBlink ?? !options.readOnly,
        cursorBlinkSetting: initial.cursorBlink,
        typingBlinkPause: false,
        typingBlinkTimer: null,
        fontSize: clampFontSize(options.fontSize ?? initial.fontSize ?? TERMINAL_DEFAULT_FONT_SIZE),
        lastSettingFontSize: initial.fontSize,
        autofit: options.autofit !== false,
        readOnly: Boolean(options.readOnly),
        theme: options.theme ?? "settings",
        preventFocusScroll: Boolean(options.preventFocusScroll),
        keyInterceptor: options.keyInterceptor,
        frameTargetRef: options.frameTargetRef,
        pendingWrites: [],
        pendingSize: null,
        pendingFocus: false,
        oscState: {carry: ""},
        searchHighlights: {byLine: new Map(), version: 0},
        dataListeners: new Set(),
        resizeListeners: new Set(),
        measuredListeners: new Set(),
        titleListeners: new Set(),
        bellListeners: new Set(),
        osc777Listeners: new Set(),
    };

    const effectiveBlink = () =>
        !state.readOnly && state.cursorVisible && state.cursorBlink && state.cursorBlinkSetting && !state.typingBlinkPause;

    const resolveTheme = (element?: HTMLElement | null) =>
        state.theme === "surface" ? getSurfaceTerminalTheme(element) : getActiveTerminalTheme();

    const clearBlinkTimer = () => {
        if (state.typingBlinkTimer !== null) {
            window.clearTimeout(state.typingBlinkTimer);
            state.typingBlinkTimer = null;
        }
        state.typingBlinkPause = false;
    };

    const pauseBlinkForTyping = () => {
        state.typingBlinkPause = true;
        state.backend?.applyCursorBlink(false);
        if (state.typingBlinkTimer !== null) window.clearTimeout(state.typingBlinkTimer);
        state.typingBlinkTimer = window.setTimeout(() => {
            state.typingBlinkTimer = null;
            state.typingBlinkPause = false;
            if (state.backend && effectiveBlink()) state.backend.applyCursorBlink(true);
        }, 550);
    };

    const markMeasured = () => {
        if (state.measured) return;
        state.measured = true;
        for (const fn of state.measuredListeners) fn();
    };

    const wireCommonEvents = (
        term: {
            onData: (cb: (data: string) => void) => {dispose(): void};
            onResize: (cb: (dims: {cols: number; rows: number}) => void) => {dispose(): void};
            onTitleChange: (cb: (title: string) => void) => {dispose(): void};
            onBell: (cb: () => void) => {dispose(): void};
        },
        isReplaying: () => boolean,
    ) => [
        term.onData(data => {
            if (state.readOnly || isReplaying()) return;
            pauseBlinkForTyping();
            for (const fn of state.dataListeners) fn(data);
        }),
        term.onResize(dims => { for (const fn of state.resizeListeners) fn(dims); }),
        term.onTitleChange(title => { for (const fn of state.titleListeners) fn(title); }),
        term.onBell(() => {
            if (!isReplaying()) for (const fn of state.bellListeners) fn();
        }),
    ];

    const flushPending = (backend: EngineBackend) => {
        if (state.pendingWrites.length > 0) {
            const queued = state.pendingWrites;
            state.pendingWrites = [];
            for (const item of queued) {
                if (item.replay) backend.writeReplay(item.data);
                else backend.write(item.data);
            }
        }
        if (state.pendingFocus) {
            state.pendingFocus = false;
            backend.focus();
        }
    };

    const handle: TerminalEngineHandle = {
        get cols() { return state.backend?.cols ?? state.pendingSize?.cols ?? 80; },
        get rows() { return state.backend?.rows ?? state.pendingSize?.rows ?? 24; },
        get measured() { return state.measured; },
        write(data) {
            if (data.length === 0) return;
            scanOsc777(data, state.oscState, state.osc777Listeners);
            if (state.backend) state.backend.write(data);
            else state.pendingWrites.push({data, replay: false});
        },
        writeReplay(data) {
            if (data.length === 0) return;
            if (state.backend) state.backend.writeReplay(data);
            else state.pendingWrites.push({data, replay: true});
        },
        appendText(text) { this.write(text.replace(/\n/g, "\r\n")); },
        reset() {
            state.oscState.carry = "";
            if (state.backend) state.backend.reset();
            else state.pendingWrites = [];
        },
        focus() {
            if (state.backend) state.backend.focus();
            else state.pendingFocus = true;
        },
        blur() { state.backend?.blur(); },
        resize(cols, rows) {
            const c = Math.max(1, Math.floor(cols));
            const r = Math.max(1, Math.floor(rows));
            state.pendingSize = {cols: c, rows: r};
            state.backend?.resize(c, r);
        },
        fit() { state.backend?.fit(); },
        setVisible(visible) {
            if (state.backend) state.backend.setVisible(visible);
            else state.visible = visible;
        },
        setCursorVisible(visible) {
            if (state.cursorVisible === visible) return;
            state.cursorVisible = visible;
            state.backend?.applyCursorVisible(visible, effectiveBlink());
        },
        setCursorBlink(enabled) {
            state.cursorBlink = enabled;
            state.backend?.applyCursorBlink(effectiveBlink());
        },
        setFontSize(size) {
            const clamped = clampFontSize(size);
            if (state.fontSize === clamped) return;
            state.fontSize = clamped;
            state.backend?.applyFontSize(clamped);
        },
        getFontSize() { return state.fontSize; },
        search(query, caseSensitive) { return state.backend?.search(query, caseSensitive) ?? []; },
        setSearchHighlights(matches, activeIndex) {
            const byLine = new Map<number, Array<{col: number; endCol: number; active: boolean}>>();
            for (let i = 0; i < matches.length; i++) {
                const m = matches[i];
                const span = {col: m.col, endCol: m.col + m.length, active: i === activeIndex};
                const bucket = byLine.get(m.lineIndex);
                if (bucket) bucket.push(span);
                else byLine.set(m.lineIndex, [span]);
            }
            state.searchHighlights = {byLine, version: state.searchHighlights.version + 1};
            state.backend?.onSearchHighlightsChanged();
        },
        jumpToMatch(match) { state.backend?.jumpToMatch(match); },
        clearSelection() { state.backend?.clearSelection(); },
        onData: fn => subscribeSet(state.dataListeners, fn),
        onResize: fn => subscribeSet(state.resizeListeners, fn),
        onMeasured(fn) {
            const unsub = subscribeSet(state.measuredListeners, fn);
            if (state.measured) fn();
            return unsub;
        },
        onTitleChange: fn => subscribeSet(state.titleListeners, fn),
        onBell: fn => subscribeSet(state.bellListeners, fn),
        onOsc777: fn => subscribeSet(state.osc777Listeners, fn),
    };

    return {state, handle, effectiveBlink, pauseBlinkForTyping, clearBlinkTimer, markMeasured, resolveTheme, wireCommonEvents, flushPending};
}

async function mountGhosttyBackend(
    container: HTMLDivElement,
    ctrl: ReturnType<typeof createTerminalController>,
    isDisposed: () => boolean,
): Promise<EngineBackend | null> {
    if (ghosttyModulePromise === null) ghosttyModulePromise = import("ghostty-web");
    const mod = await ghosttyModulePromise;
    if (isDisposed()) return null;
    const ghostty = await mod.Ghostty.load(ghosttyWasmUrl);
    if (isDisposed()) return null;

    const {state} = ctrl;
    const curSettings = getTerminalSettings();
    let fontFamilyCss = buildTerminalFontFamilyCss(curSettings.fontFamily);
    let renderConfig: GhosttyRenderConfig = {
        fontWeight: curSettings.fontWeight,
        lineHeight: curSettings.lineHeight,
        fontLigatures: curSettings.fontLigatures,
    };
    let cursorStyle: TerminalCursorStyle = curSettings.cursorStyle;
    state.cursorBlinkSetting = curSettings.cursorBlink;

    const initialPalette = ctrl.resolveTheme(container);
    const term = new mod.Terminal({
        ghostty,
        theme: themeWithCursor(initialPalette, state.cursorVisible),
        fontFamily: fontFamilyCss,
        fontSize: state.fontSize,
        scrollback: 10000,
        cursorStyle,
        cursorBlink: ctrl.effectiveBlink(),
    });

    term.attachCustomKeyEventHandler(event => {
        if (state.keyInterceptor?.(event)) return true;
        if (isClipboardShortcut(event, "KeyC") && term.hasSelection()) {
            const selected = term.getSelection();
            if (selected) void navigator.clipboard?.writeText(selected);
            event.preventDefault();
            return true;
        }
        if (isClipboardShortcut(event, "KeyV") && !state.readOnly && navigator.clipboard?.readText) {
            event.preventDefault();
            void navigator.clipboard.readText().then(t => { if (t) term.paste(t); }).catch(() => undefined);
            return true;
        }
        return state.readOnly ? !isReadOnlyAllowedKey(event) : false;
    });

    const focusRestorers: Array<() => void> = [];
    if (state.preventFocusScroll) focusRestorers.push(patchFocusPreventScroll(container));
    term.open(container);
    if (state.preventFocusScroll && term.textarea) focusRestorers.push(patchFocusPreventScroll(term.textarea));
    let colorRemap: GhosttyColorRemap | null = null;
    installGhosttyRendererPatches(term, () => colorRemap, () => state.visible, () => renderConfig, () => state.searchHighlights, () => ctrl.resolveTheme(container));

    container.removeAttribute("contenteditable");
    container.style.caretColor = "transparent";
    container.style.outline = "none";
    if (term.textarea) term.textarea.style.caretColor = "transparent";

    const renderer = term.renderer as unknown as GhosttyRendererInternal | undefined;
    const forceRender = () => {
        if (term.renderer && term.wasmTerm) term.renderer.render(term.wasmTerm, true, term.getViewportY(), term);
    };

    const lastFrameKey = {value: ""};
    let frameTimerId: number | null = null;
    const emitFrameColors = () => {
        if (isDisposed() || !state.visible || !state.frameTargetRef?.current) return;
        applyGhosttyFrameColorsToDom(term, container, state.frameTargetRef.current, ctrl.resolveTheme(container).background, colorRemap, lastFrameKey);
    };
    const scheduleFrameColors = () => {
        if (isDisposed() || !state.visible || !state.frameTargetRef?.current || frameTimerId !== null) return;
        frameTimerId = window.setTimeout(() => { frameTimerId = null; emitFrameColors(); }, 80);
    };

    let replaying = false;
    const disposables = [
        ...ctrl.wireCommonEvents(term, () => replaying),
        term.onResize(emitFrameColors),
        term.onScroll(scheduleFrameColors),
    ];

    let rafId: number | null = null;
    let dirtyWhileHidden = !state.visible;
    let needsFitOnShow = false;
    let lastW = -1;
    let lastH = -1;
    let lastFont = -1;

    const loopTerm = term as unknown as {animationFrameId?: number; startRenderLoop?: () => void};
    const pauseLoop = () => {
        if (loopTerm.animationFrameId !== undefined) {
            window.cancelAnimationFrame(loopTerm.animationFrameId);
            loopTerm.animationFrameId = undefined;
        }
    };
    const resumeLoop = () => {
        if (loopTerm.animationFrameId === undefined) loopTerm.startRenderLoop?.();
    };
    if (!state.visible) pauseLoop();

    const applyTheme = (cursorVisible: boolean, emitFrame: boolean) => {
        const base = ctrl.resolveTheme(container);
        colorRemap = buildGhosttyColorRemap(initialPalette, base);
        term.renderer?.setTheme(themeWithCursor(base, cursorVisible));
        if (state.visible) {
            forceRender();
            if (emitFrame) emitFrameColors();
        } else {
            dirtyWhileHidden = true;
        }
    };

    const fitNow = (force = false) => {
        if (isDisposed() || container.clientWidth === 0 || container.clientHeight === 0) return;
        const w = container.clientWidth;
        const h = container.clientHeight;
        if (!force && state.measured && w === lastW && h === lastH && state.fontSize === lastFont) return;
        const metrics = term.renderer?.getMetrics();
        if (!metrics || metrics.width <= 0 || metrics.height <= 0) return;
        const style = window.getComputedStyle(container);
        const padH = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
        const padV = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
        const cols = Math.max(2, Math.floor(Math.max(0, w - padH) / metrics.width));
        const rows = Math.max(1, Math.floor(Math.max(0, h - padV) / metrics.height));
        lastW = w;
        lastH = h;
        lastFont = state.fontSize;
        if (cols !== term.cols || rows !== term.rows) {
            term.resize(cols, rows);
            if (!state.visible) dirtyWhileHidden = true;
        }
        if (state.visible) emitFrameColors();
        else dirtyWhileHidden = true;
        ctrl.markMeasured();
    };

    const applyFontAndMetrics = () => {
        if (isDisposed() || !renderer) return;
        renderer.setFontFamily?.(fontFamilyCss);
        renderer.setFontSize?.(state.fontSize);
        renderer.remeasureFont?.();
        renderer.resize?.(term.cols, term.rows);
        if (state.autofit) {
            if (state.visible) fitNow(true);
            else { needsFitOnShow = true; dirtyWhileHidden = true; }
        }
        if (state.visible && term.wasmTerm) {
            forceRender();
            emitFrameColors();
        } else {
            dirtyWhileHidden = true;
        }
    };

    let resizeObserver: ResizeObserver | null = null;

    const unsubTheme = subscribeTerminalThemeChange(() => {
        if (!isDisposed()) applyTheme(state.cursorVisible, true);
    });

    let lastLocalFonts = curSettings.localFontsEnabled;
    const unsubSettings = subscribeTerminalSettings(next => {
        if (isDisposed()) return;
        const nextFamilyCss = buildTerminalFontFamilyCss(next.fontFamily);
        const familyChanged = nextFamilyCss !== fontFamilyCss;
        const localNewlyEnabled = next.localFontsEnabled && !lastLocalFonts;
        lastLocalFonts = next.localFontsEnabled;
        const sizeChanged = next.fontSize !== state.lastSettingFontSize;
        if (sizeChanged) {
            state.lastSettingFontSize = next.fontSize;
            state.fontSize = clampFontSize(next.fontSize);
            term.options.fontSize = state.fontSize;
        }
        const metricsChanged = familyChanged || sizeChanged || renderConfig.fontWeight !== next.fontWeight || renderConfig.lineHeight !== next.lineHeight;
        const ligChanged = renderConfig.fontLigatures !== next.fontLigatures;
        const styleChanged = cursorStyle !== next.cursorStyle;
        const blinkChanged = state.cursorBlinkSetting !== next.cursorBlink;

        fontFamilyCss = nextFamilyCss;
        renderConfig = {fontWeight: next.fontWeight, lineHeight: next.lineHeight, fontLigatures: next.fontLigatures};
        cursorStyle = next.cursorStyle;
        state.cursorBlinkSetting = next.cursorBlink;

        if (styleChanged) {
            term.options.cursorStyle = next.cursorStyle;
            renderer?.setCursorStyle?.(next.cursorStyle);
        }
        if (blinkChanged) {
            const b = ctrl.effectiveBlink();
            term.options.cursorBlink = b;
            term.renderer?.setCursorBlink(b);
        }
        if (familyChanged || localNewlyEnabled) {
            if (familyChanged) term.options.fontFamily = nextFamilyCss;
            void ensureTerminalFontLoaded(next.fontFamily, {allowLocalFontQuery: next.localFontsEnabled}).then(() => {
                if (!isDisposed()) applyFontAndMetrics();
            });
        }
        if (metricsChanged) applyFontAndMetrics();
        else if ((ligChanged || styleChanged) && term.wasmTerm) {
            if (state.visible) forceRender();
            else dirtyWhileHidden = true;
        }
    });

    return {
        get cols() { return term.cols; },
        get rows() { return term.rows; },
        start() {
            if (state.autofit) {
                fitNow(false);
                if (typeof ResizeObserver !== "undefined") {
                    resizeObserver = new ResizeObserver(() => {
                        if (!state.autofit || isDisposed()) return;
                        if (!state.visible) { needsFitOnShow = true; return; }
                        if (rafId !== null) return;
                        rafId = window.requestAnimationFrame(() => { rafId = null; fitNow(false); });
                    });
                    resizeObserver.observe(container);
                }
            } else {
                if (state.pendingSize) term.resize(state.pendingSize.cols, state.pendingSize.rows);
                ctrl.markMeasured();
            }
            if (typeof document !== "undefined" && document.fonts?.ready) {
                void document.fonts.ready.then(() => {
                    if (isDisposed()) return;
                    term.renderer?.remeasureFont();
                    if (state.visible) fitNow(true);
                    else { needsFitOnShow = true; dirtyWhileHidden = true; }
                });
            }
            void ensureTerminalFontLoaded(curSettings.fontFamily, {allowLocalFontQuery: curSettings.localFontsEnabled}).then(() => {
                if (!isDisposed()) applyFontAndMetrics();
            });
            emitFrameColors();
        },
        write(data) {
            term.write(data);
            if (!state.visible) dirtyWhileHidden = true;
            scheduleFrameColors();
        },
        writeReplay(data) {
            replaying = true;
            try { term.write(data); } finally { replaying = false; }
            if (!state.visible) dirtyWhileHidden = true;
            scheduleFrameColors();
        },
        reset() {
            term.clearSelection();
            if (term.wasmTerm) {
                term.wasmTerm.write("\x1bc\x1b[2J\x1b[3J\x1b[H");
                term.wasmTerm.update();
            }
            if (state.visible && term.renderer && term.wasmTerm) term.renderer.render(term.wasmTerm, true, 0, term);
            else dirtyWhileHidden = true;
            emitFrameColors();
        },
        focus: () => term.focus(),
        blur: () => term.blur(),
        resize: (c, r) => term.resize(c, r),
        fit: () => fitNow(),
        setVisible(nextVisible) {
            if (state.visible === nextVisible) return;
            state.visible = nextVisible;
            if (!nextVisible) { pauseLoop(); return; }
            if (needsFitOnShow) { needsFitOnShow = false; fitNow(true); }
            if (dirtyWhileHidden) { dirtyWhileHidden = false; forceRender(); emitFrameColors(); }
            resumeLoop();
        },
        applyCursorVisible(visible, blink) {
            term.options.cursorBlink = blink;
            term.renderer?.setCursorBlink(blink);
            applyTheme(visible, false);
        },
        applyCursorBlink(enabled) {
            if (term.options.cursorBlink === enabled) return;
            term.options.cursorBlink = enabled;
            term.renderer?.setCursorBlink(enabled);
        },
        applyFontSize(size) {
            term.options.fontSize = size;
            renderer?.setFontSize?.(size);
            term.renderer?.remeasureFont();
            if (state.autofit) fitNow(true);
            else if (term.renderer && term.wasmTerm) {
                term.renderer.resize(term.cols, term.rows);
                if (state.visible) forceRender();
            }
        },
        search(query, caseSensitive) {
            const sbLen = term.getScrollbackLength();
            return searchBufferLines(
                sbLen + term.rows,
                i => {
                    if (i < sbLen) {
                        const cells = term.getScrollbackLine(i);
                        if (!cells) return "";
                        let out = "";
                        for (let c = 0; c < cells.length; c++) out += cells[c].codepoint === 0 ? " " : String.fromCodePoint(cells[c].codepoint);
                        return out;
                    }
                    return term.buffer.active.getLine(i)?.translateToString(false) ?? "";
                },
                query,
                caseSensitive,
            );
        },
        onSearchHighlightsChanged() {
            if (state.visible) forceRender();
            else dirtyWhileHidden = true;
        },
        jumpToMatch(match) {
            const sbLen = term.getScrollbackLength();
            term.scrollToLine(Math.max(0, Math.min(sbLen, sbLen + Math.floor(term.rows / 3) - match.lineIndex)));
            if (state.visible) forceRender();
        },
        clearSelection: () => term.clearSelection(),
        dispose() {
            pauseLoop();
            if (rafId !== null) window.cancelAnimationFrame(rafId);
            if (frameTimerId !== null) window.clearTimeout(frameTimerId);
            resizeObserver?.disconnect();
            unsubTheme();
            unsubSettings();
            for (const restoreFocus of focusRestorers) restoreFocus();
            for (const d of disposables) d.dispose();
            term.dispose();
        },
    };
}

function mountXtermBackend(
    container: HTMLDivElement,
    ctrl: ReturnType<typeof createTerminalController>,
    isDisposed: () => boolean,
): EngineBackend {
    const {state} = ctrl;
    const curSettings = getTerminalSettings();
    void ensureTerminalFontLoaded(curSettings.fontFamily, {allowLocalFontQuery: curSettings.localFontsEnabled});
    const fitAddon = new XtermFitAddon();
    const term = new XtermTerminal({
        theme: themeWithCursor(ctrl.resolveTheme(container), state.cursorVisible),
        fontFamily: buildTerminalFontFamilyCss(curSettings.fontFamily),
        fontSize: state.fontSize,
        fontWeight: String(curSettings.fontWeight) as "normal" | "bold" | "100" | "200" | "300" | "400" | "500" | "600" | "700" | "800" | "900",
        lineHeight: curSettings.lineHeight,
        cursorStyle: curSettings.cursorStyle,
        cursorBlink: ctrl.effectiveBlink(),
    });
    term.loadAddon(fitAddon);
    term.attachCustomKeyEventHandler(event => {
        if (state.keyInterceptor?.(event)) return false;
        return state.readOnly ? isReadOnlyAllowedKey(event) : true;
    });
    term.open(container);
    if (state.readOnly && term.textarea) term.textarea.readOnly = true;

    let replayDepth = 0;
    const disposables = [
        ...ctrl.wireCommonEvents(term, () => replayDepth > 0),
        term.parser.registerOscHandler(1, title => {
            for (const fn of state.titleListeners) fn(title);
            return true;
        }),
    ];

    const fitIfSized = () => {
        if (state.autofit && container.clientWidth > 0 && container.clientHeight > 0) {
            fitAddon.fit();
            ctrl.markMeasured();
        }
    };
    let resizeObserver: ResizeObserver | null = null;

    const unsubTheme = subscribeTerminalThemeChange(() => {
        if (!isDisposed()) term.options.theme = themeWithCursor(ctrl.resolveTheme(container), state.cursorVisible);
    });
    const unsubSettings = subscribeTerminalSettings(next => {
        if (isDisposed()) return;
        void ensureTerminalFontLoaded(next.fontFamily, {allowLocalFontQuery: next.localFontsEnabled});
        term.options.fontFamily = buildTerminalFontFamilyCss(next.fontFamily);
        if (next.fontSize !== state.lastSettingFontSize) {
            state.lastSettingFontSize = next.fontSize;
            state.fontSize = clampFontSize(next.fontSize);
            term.options.fontSize = state.fontSize;
        }
        term.options.fontWeight = String(next.fontWeight) as "normal" | "bold" | "100" | "200" | "300" | "400" | "500" | "600" | "700" | "800" | "900";
        term.options.lineHeight = next.lineHeight;
        term.options.cursorStyle = next.cursorStyle;
        state.cursorBlinkSetting = next.cursorBlink;
        term.options.cursorBlink = ctrl.effectiveBlink();
        if (state.autofit) fitAddon.fit();
    });

    return {
        get cols() { return term.cols; },
        get rows() { return term.rows; },
        start() {
            window.addEventListener("resize", fitIfSized);
            if (state.autofit) {
                fitIfSized();
                if (typeof ResizeObserver !== "undefined") {
                    resizeObserver = new ResizeObserver(fitIfSized);
                    resizeObserver.observe(container);
                }
                document.fonts?.ready?.then(() => { if (!isDisposed()) fitIfSized(); });
            } else {
                if (state.pendingSize) term.resize(state.pendingSize.cols, state.pendingSize.rows);
                ctrl.markMeasured();
            }
        },
        write: data => term.write(data),
        writeReplay(data) {
            replayDepth += 1;
            term.write(data, () => { replayDepth = Math.max(0, replayDepth - 1); });
        },
        reset: () => term.reset(),
        focus: () => term.focus(),
        blur: () => term.blur(),
        resize: (c, r) => term.resize(c, r),
        fit: () => fitAddon.fit(),
        setVisible(visible) { state.visible = visible; },
        applyCursorVisible(visible, blink) {
            term.options.theme = themeWithCursor(ctrl.resolveTheme(container), visible);
            term.options.cursorBlink = blink;
        },
        applyCursorBlink(enabled) {
            if (term.options.cursorBlink !== enabled) term.options.cursorBlink = enabled;
        },
        applyFontSize(size) {
            term.options.fontSize = size;
            if (state.autofit) fitAddon.fit();
        },
        search(query, caseSensitive) {
            const active = term.buffer.active;
            return searchBufferLines(active.length, i => active.getLine(i)?.translateToString(false) ?? "", query, caseSensitive);
        },
        onSearchHighlightsChanged() {},
        jumpToMatch(match) {
            term.scrollToLine(Math.max(0, match.lineIndex - Math.floor(term.rows / 3)));
            term.select(match.col, match.lineIndex, match.length);
        },
        clearSelection: () => term.clearSelection(),
        dispose() {
            window.removeEventListener("resize", fitIfSized);
            resizeObserver?.disconnect();
            unsubTheme();
            unsubSettings();
            for (const d of disposables) d.dispose();
            term.dispose();
        },
    };
}

export function useTerminalEngine(options: UseTerminalEngineOptions = {}): UseTerminalEngineResult {
    useBackendFeatures();
    const useGhostty = hasFeature(Feature.TERMINAL_V2);
    const termRef = useRef<HTMLDivElement | null>(null);
    const [ready, setReady] = useState(false);

    const ctrlRef = useRef<ReturnType<typeof createTerminalController> | null>(null);
    if (ctrlRef.current === null) ctrlRef.current = createTerminalController(options);
    const ctrl = ctrlRef.current;

    ctrl.state.keyInterceptor = options.keyInterceptor;
    ctrl.state.readOnly = Boolean(options.readOnly);
    ctrl.state.autofit = options.autofit !== false;
    ctrl.state.theme = options.theme ?? "settings";
    ctrl.state.preventFocusScroll = Boolean(options.preventFocusScroll);
    ctrl.state.frameTargetRef = options.frameTargetRef;

    useEffect(() => {
        const container = termRef.current;
        if (!container) return;

        let disposed = false;
        ctrl.state.measured = false;
        setReady(false);

        const activate = (backend: EngineBackend | null) => {
            if (!backend || disposed) {
                backend?.dispose();
                return;
            }
            ctrl.state.backend = backend;
            backend.start();
            ctrl.flushPending(backend);
            setReady(true);
        };

        if (useGhostty) {
            void mountGhosttyBackend(container, ctrl, () => disposed).then(activate);
        } else {
            activate(mountXtermBackend(container, ctrl, () => disposed));
        }

        return () => {
            disposed = true;
            ctrl.state.measured = false;
            ctrl.clearBlinkTimer();
            ctrl.state.backend?.dispose();
            ctrl.state.backend = null;
        };
    }, [useGhostty, ctrl]);

    return {termRef, handle: ctrl.handle, ready, engine: useGhostty ? "ghostty" : "xterm"};
}
