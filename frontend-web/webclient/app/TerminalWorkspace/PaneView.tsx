import * as React from "react";
import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import {TerminalEngineHandle, TerminalFrameColors, useTerminalEngine} from "@/TerminalEngine/engine";
import {TerminalSearchBar} from "@/TerminalEngine/SearchBar";
import {getActiveTerminalTheme, subscribeTerminalThemeChange, TerminalPalette, terminalThemes} from "@/TerminalEngine/themes";
import {formatKeyComboString, resolveTerminalShortcuts, useTerminalSettings} from "@/TerminalEngine/settings";
import {ProcessIcon} from "@/TerminalWorkspace/processIcons";
import {TerminalSessionPane, TerminalSessionSplitDirection} from "@/UCloud/TerminalSessionsApi";

const PANE_BODY_TOP_PAD = 5;

export interface PaneRuntimeInfo {
    warning: string;
    fallbackShell: boolean;
    error: string;
}

function linearizeChannel(channel: number): number {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function parseRgbColor(color: string): [number, number, number] | null {
    const rgbMatch = color.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
        return [
            Number.parseInt(rgbMatch[1], 10),
            Number.parseInt(rgbMatch[2], 10),
            Number.parseInt(rgbMatch[3], 10),
        ];
    }
    if (/^#[0-9a-f]{6}$/i.test(color)) {
        return [
            Number.parseInt(color.slice(1, 3), 16),
            Number.parseInt(color.slice(3, 5), 16),
            Number.parseInt(color.slice(5, 7), 16),
        ];
    }
    if (/^#[0-9a-f]{3}$/i.test(color)) {
        return [
            Number.parseInt(color[1] + color[1], 16),
            Number.parseInt(color[2] + color[2], 16),
            Number.parseInt(color[3] + color[3], 16),
        ];
    }
    return null;
}

function isColorLight(color: string): boolean | null {
    const rgb = parseRgbColor(color);
    if (!rgb) return null;
    const [r, g, b] = rgb;
    const luminance = 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
    return luminance > 0.19;
}

function pickMaximizeAccentColors(palette: TerminalPalette): {bg: string; fg: string} {
    const brightRgb = parseRgbColor(palette.brightBlue);
    const baseRgb = parseRgbColor(palette.blue);
    const brightChroma = brightRgb ? Math.max(...brightRgb) - Math.min(...brightRgb) : 0;
    const baseChroma = baseRgb ? Math.max(...baseRgb) - Math.min(...baseRgb) : 0;
    const bg = brightRgb && (brightChroma >= 25 || brightChroma >= baseChroma)
        ? palette.brightBlue
        : palette.blue || palette.brightBlue;

    const bgRgb = parseRgbColor(bg);
    if (!bgRgb) return {bg, fg: "#ffffff"};
    const perceivedLuma = (0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2]) / 255;
    if (perceivedLuma > 0.56) {
        const themeBgRgb = parseRgbColor(palette.background);
        const themeBgLuma = themeBgRgb
            ? (0.299 * themeBgRgb[0] + 0.587 * themeBgRgb[1] + 0.114 * themeBgRgb[2]) / 255
            : 1;
        return {bg, fg: themeBgLuma < 0.25 ? palette.background : "#111418"};
    }
    return {bg, fg: "#ffffff"};
}

export const TerminalPaneView = React.memo(function TerminalPaneView({
    pane,
    command,
    displayTitle,
    displayPath,
    replicas,
    isFocused,
    isMaximized,
    isVisible,
    isDraggingSource = false,
    searchOpen,
    runtimeInfo,
    keyInterceptor,
    onFocus,
    onStartDrag,
    onCloseSearch,
    onRegisterHandle,
    onMeasured,
    onData,
    onResize,
    onOscTitle,
    onBell,
    onRenamePane,
    onSplitPane,
    onToggleMaximize,
    onClosePane,
}: {
    pane: TerminalSessionPane;
    command?: string;
    displayTitle?: string;
    displayPath?: string;
    replicas: number;
    isFocused: boolean;
    isMaximized: boolean;
    isVisible: boolean;
    isDraggingSource?: boolean;
    searchOpen: boolean;
    runtimeInfo: PaneRuntimeInfo | undefined;
    keyInterceptor: (event: KeyboardEvent) => boolean;
    onFocus: (paneId: string) => void;
    onStartDrag?: (paneId: string, event: React.PointerEvent<HTMLDivElement>) => void;
    onCloseSearch: () => void;
    onRegisterHandle: (paneId: string, handle: TerminalEngineHandle | null) => void;
    onMeasured?: (paneId: string) => void;
    onData: (paneId: string, data: string) => void;
    onResize: (paneId: string, cols: number, rows: number) => void;
    onOscTitle: (paneId: string, title: string) => void;
    onBell?: (paneId: string) => void;
    onRenamePane: (paneId: string, title: string) => void;
    onSplitPane: (paneId: string, direction: TerminalSessionSplitDirection, rank?: number) => void;
    onToggleMaximize: (paneId: string) => void;
    onClosePane: (paneId: string) => void;
}): React.ReactNode {
    const {termRef, handle, ready} = useTerminalEngine({
        autofit: true,
        visible: isVisible,
        cursorVisible: isFocused,
        cursorBlink: isFocused && isVisible,
        keyInterceptor,
    });

    const [editingTitle, setEditingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState(pane.title);
    const [dismissedWarning, setDismissedWarning] = useState(false);
    const [frameColors, setFrameColors] = useState<TerminalFrameColors | null>(null);
    const [activeTheme, setActiveTheme] = useState<TerminalPalette>(() => getActiveTerminalTheme());
    const [rankPickerDir, setRankPickerDir] = useState<TerminalSessionSplitDirection | null>(null);
    const controlsRef = useRef<HTMLDivElement | null>(null);
    const titleEditCancelledRef = useRef(false);
    const terminalSettings = useTerminalSettings();
    const resolvedShortcuts = resolveTerminalShortcuts(terminalSettings);

    useEffect(() => {
        setActiveTheme(getActiveTerminalTheme());
        return subscribeTerminalThemeChange(() => {
            setActiveTheme(getActiveTerminalTheme());
        });
    }, []);

    useEffect(() => {
        if (!rankPickerDir) return;
        const onMouseDown = (event: MouseEvent) => {
            if (!controlsRef.current?.contains(event.target as Node)) {
                setRankPickerDir(null);
            }
        };
        window.addEventListener("mousedown", onMouseDown);
        return () => window.removeEventListener("mousedown", onMouseDown);
    }, [rankPickerDir]);

    useEffect(() => {
        onRegisterHandle(pane.id, handle);
        return () => onRegisterHandle(pane.id, null);
    }, [pane.id, handle, onRegisterHandle]);

    useEffect(() => {
        const unsubData = handle.onData(data => onData(pane.id, data));
        const unsubResize = handle.onResize(dims => onResize(pane.id, dims.cols, dims.rows));
        const unsubMeasured = handle.onMeasured(() => onMeasured?.(pane.id));
        const unsubTitle = handle.onTitleChange(title => onOscTitle(pane.id, title));
        const unsubBell = handle.onBell(() => onBell?.(pane.id));
        const unsubFrame = handle.onFrameColorsChange(colors => setFrameColors(colors));
        return () => {
            unsubData();
            unsubResize();
            unsubMeasured();
            unsubTitle();
            unsubBell();
            unsubFrame();
        };
    }, [handle, pane.id, onData, onResize, onMeasured, onOscTitle, onBell]);

    useEffect(() => {
        handle.setCursorVisible(isFocused);
        handle.setCursorBlink(isFocused && isVisible);
        if (!isFocused) {
            handle.blur();
        }
    }, [handle, isFocused, isVisible, ready]);

    useLayoutEffect(() => {
        handle.setVisible(isVisible);
    }, [isVisible, handle]);

    useLayoutEffect(() => {
        if (isVisible) {
            handle.fit();
        }
    }, [isMaximized, handle]);

    useEffect(() => {
        if (isVisible && isFocused) {
            handle.focus();
        }
    }, [isVisible, isFocused, handle]);

    const hasWarning = Boolean(runtimeInfo?.fallbackShell && runtimeInfo?.warning);
    const hasMultiNode = replicas > 1;

    const cardBg = activeTheme.background;
    const headerBg = frameColors?.top ?? activeTheme.background;
    const headerLight = headerBg ? isColorLight(headerBg) : null;
    const maximizeAccent = pickMaximizeAccentColors(activeTheme);
    const headerStyle = headerBg
        ? ({
            backgroundColor: headerBg,
            color: headerLight === null ? undefined : headerLight ? "#1f2328" : "#e6edf3",
            "--pane-header-fg-secondary": headerLight === null
                ? undefined
                : headerLight
                    ? "rgba(31, 35, 40, 0.68)"
                    : "rgba(230, 237, 243, 0.68)",
            "--pane-header-hover": headerLight === null
                ? undefined
                : headerLight
                    ? "rgba(31, 35, 40, 0.10)"
                    : "rgba(230, 237, 243, 0.12)",
            "--pane-header-border": headerLight === null
                ? undefined
                : headerLight
                    ? "rgba(31, 35, 40, 0.26)"
                    : "rgba(230, 237, 243, 0.26)",
            "--pane-btn-active-bg": maximizeAccent.bg,
            "--pane-btn-active-fg": maximizeAccent.fg,
        } as React.CSSProperties)
        : undefined;

    const splitRightHint = formatKeyComboString(resolvedShortcuts.splitRight[0] ?? resolvedShortcuts.splitRight[1]);
    const splitDownHint = formatKeyComboString(resolvedShortcuts.splitDown[0] ?? resolvedShortcuts.splitDown[1]);
    const maxHint = formatKeyComboString(resolvedShortcuts.toggleMaximize[0] ?? resolvedShortcuts.toggleMaximize[1]);
    const closeHint = formatKeyComboString(resolvedShortcuts.closePane[0] ?? resolvedShortcuts.closePane[1]);

    return <div
        className={PaneCardClass}
        data-focused={isFocused}
        data-dragging-source={isDraggingSource ? "true" : undefined}
        style={{backgroundColor: cardBg}}
        onMouseDown={() => {
            if (!isFocused) onFocus(pane.id);
        }}
    >
        <div
            className="pane-header"
            style={headerStyle}
            onPointerDown={e => {
                if (!onStartDrag || editingTitle || e.button !== 0) return;
                const target = e.target as HTMLElement | null;
                if (target?.closest(".pane-controls, button, input, form, .rank-popover")) return;
                onStartDrag(pane.id, e);
            }}
        >
            <div className="pane-header-left">
                <TooltipV2 tooltip={hasWarning ? runtimeInfo?.warning : (command || "Terminal pane")} triggerClassName="pane-icon-trigger">
                    <span className={`pane-icon ${hasWarning ? "warning" : ""}`}>
                        {hasWarning ? (
                            <Icon name="heroExclamationTriangle" size={14} />
                        ) : (
                            <ProcessIcon command={command} size={14} />
                        )}
                    </span>
                </TooltipV2>
                {editingTitle ? (
                    <form
                        className="title-edit-form"
                        onSubmit={e => {
                            e.preventDefault();
                            titleEditCancelledRef.current = true;
                            const trimmed = titleDraft.trim();
                            if (trimmed) {
                                if (!pane.titlePinned || trimmed !== pane.title) {
                                    onRenamePane(pane.id, trimmed);
                                }
                            } else if (pane.titlePinned) {
                                onRenamePane(pane.id, "");
                            }
                            setEditingTitle(false);
                            handle.focus();
                        }}
                    >
                        <input
                            type="text"
                            className="title-input"
                            placeholder="Pane title (empty to reset)"
                            value={titleDraft}
                            autoFocus
                            onChange={e => setTitleDraft(e.target.value)}
                            onBlur={() => {
                                if (titleEditCancelledRef.current) {
                                    titleEditCancelledRef.current = false;
                                    return;
                                }
                                const trimmed = titleDraft.trim();
                                if (trimmed) {
                                    if (!pane.titlePinned || trimmed !== pane.title) {
                                        onRenamePane(pane.id, trimmed);
                                    }
                                } else if (pane.titlePinned) {
                                    onRenamePane(pane.id, "");
                                }
                                setEditingTitle(false);
                            }}
                            onKeyDown={e => {
                                if (e.key === "Escape") {
                                    e.stopPropagation();
                                    titleEditCancelledRef.current = true;
                                    setEditingTitle(false);
                                    handle.focus();
                                }
                            }}
                        />
                    </form>
                ) : (
                    <TooltipV2 tooltip="Double-click to rename pane" triggerClassName="pane-title-trigger">
                        <span
                            className="pane-title"
                            onDoubleClick={() => {
                                titleEditCancelledRef.current = false;
                                setTitleDraft(pane.titlePinned ? pane.title : "");
                                setEditingTitle(true);
                            }}
                        >
                            {displayTitle ? <span>{displayTitle}</span> : null}
                            {displayTitle && displayPath ? " " : null}
                            {displayPath ? <span className="pane-title-path">{displayPath}</span> : null}
                            {!displayTitle && !displayPath ? pane.title : null}
                        </span>
                    </TooltipV2>
                )}
                {hasMultiNode ? <span className="node-badge">Node {pane.rank + 1}</span> : null}
            </div>

            <div className="pane-controls" ref={controlsRef}>
                <TooltipV2 tooltip={splitRightHint ? `Split right (${splitRightHint})` : "Split right"} triggerClassName="pane-icon-trigger">
                    <button
                        type="button"
                        className="pane-btn"
                        onClick={e => {
                            e.stopPropagation();
                            if (hasMultiNode) {
                                setRankPickerDir(prev => prev === "horizontal" ? null : "horizontal");
                            } else {
                                onSplitPane(pane.id, "horizontal");
                            }
                        }}
                    >
                        <Icon name="heroViewColumns" size={13} />
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={splitDownHint ? `Split down (${splitDownHint})` : "Split down"} triggerClassName="pane-icon-trigger">
                    <button
                        type="button"
                        className="pane-btn"
                        onClick={e => {
                            e.stopPropagation();
                            if (hasMultiNode) {
                                setRankPickerDir(prev => prev === "vertical" ? null : "vertical");
                            } else {
                                onSplitPane(pane.id, "vertical");
                            }
                        }}
                    >
                        <span className="split-down-icon">
                            <Icon name="heroViewColumns" size={13} />
                        </span>
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={isMaximized ? (maxHint ? `Restore split view (${maxHint})` : "Restore split view") : (maxHint ? `Maximize pane (${maxHint})` : "Maximize pane")} triggerClassName="pane-icon-trigger">
                    <button
                        type="button"
                        className="pane-btn"
                        data-active={isMaximized ? "true" : undefined}
                        onClick={e => {
                            e.stopPropagation();
                            onToggleMaximize(pane.id);
                        }}
                    >
                        <Icon name={isMaximized ? "heroArrowsPointingIn" : "heroArrowsPointingOut"} size={13} />
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={closeHint ? `Close pane (${closeHint})` : "Close pane"} triggerClassName="pane-icon-trigger">
                    <button
                        type="button"
                        className="pane-btn close"
                        onClick={e => {
                            e.stopPropagation();
                            onClosePane(pane.id);
                        }}
                    >
                        <Icon name="close" size={11} />
                    </button>
                </TooltipV2>

                {rankPickerDir ? <div className="rank-popover" onClick={e => e.stopPropagation()}>
                    <div className="rank-popover-title">Split on node</div>
                    {Array.from({length: replicas}, (_, r) => <button
                        key={r}
                        type="button"
                        className="rank-option"
                        onClick={() => {
                            const dir = rankPickerDir;
                            setRankPickerDir(null);
                            onSplitPane(pane.id, dir, r);
                        }}
                    >
                        <Icon name="heroServer" size={12} />
                        <span>Node {r + 1}</span>
                    </button>)}
                </div> : null}
            </div>
        </div>

        {hasWarning && !dismissedWarning ? <div className="pane-banner warning">
            <Icon name="heroExclamationTriangle" size={14} />
            <span>{runtimeInfo?.warning}</span>
            <button type="button" className="banner-dismiss" onClick={() => setDismissedWarning(true)}>
                <Icon name="close" size={10} />
            </button>
        </div> : null}

        {runtimeInfo?.error ? <div className="pane-banner error">
            <Icon name="heroExclamationTriangle" size={14} />
            <span>{runtimeInfo.error}</span>
        </div> : null}

        <div className="pane-body">
            {frameColors && frameColors.canvasHeight > 0 ? (
                <>
                    <div
                        className="pane-edge pane-edge-top"
                        style={{
                            height: `${PANE_BODY_TOP_PAD + 1}px`,
                            background: frameColors.top,
                        }}
                    />
                    <div
                        className="pane-edge pane-edge-bottom"
                        style={{
                            top: `${Math.max(0, PANE_BODY_TOP_PAD + Math.floor(frameColors.canvasHeight) - 1)}px`,
                            background: frameColors.bottom,
                        }}
                    />
                    <div
                        className="pane-edge pane-edge-left"
                        style={{
                            top: `${PANE_BODY_TOP_PAD}px`,
                            width: `${8 + frameColors.canvasLeft + 2}px`,
                            height: `${Math.ceil(frameColors.canvasHeight)}px`,
                            background: frameColors.leftBackground,
                        }}
                    />
                    <div
                        className="pane-edge pane-edge-right"
                        style={{
                            top: `${PANE_BODY_TOP_PAD}px`,
                            left: `${Math.max(0, 8 + frameColors.canvasLeft + frameColors.canvasWidth - 2)}px`,
                            height: `${Math.ceil(frameColors.canvasHeight)}px`,
                            background: frameColors.rightBackground,
                        }}
                    />
                </>
            ) : null}
            <TerminalSearchBar
                terminal={handle}
                open={searchOpen}
                onClose={onCloseSearch}
            />
            <div ref={termRef} className="pane-terminal" />
        </div>
    </div>;
});

const PaneCardClass = injectStyle("terminal-pane-card", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100%;
        min-width: 0;
        min-height: 0;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 8px;
        background: ${terminalThemes.light.background};
        overflow: hidden;
        box-sizing: border-box;
        transition: border-color 120ms ease, opacity 140ms ease;
    }

    html.dark ${k} {
        background: ${terminalThemes.dark.background};
    }

    ${k}[data-focused="false"] {
        opacity: 0.50;
    }

    ${k}[data-focused="false"]:hover {
        opacity: 0.7;
    }

    ${k}[data-focused="true"] {
        opacity: 1;
    }

    ${k}[data-dragging-source="true"] {
        opacity: 0.38;
    }

    ${k} .pane-header {
        height: 28px;
        flex: none;
        padding: 0 8px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        background: ${terminalThemes.light.background};
        font-family: var(--sansSerif);
        font-size: 13px;
        color: var(--textPrimary);
        user-select: none;
        touch-action: none;
        cursor: move;
        transition: background-color 120ms ease, color 120ms ease;
    }

    html.dark ${k} .pane-header {
        background: ${terminalThemes.dark.background};
    }

    ${k} .pane-header-left {
        min-width: 0;
        flex: 1;
        display: flex;
        align-items: center;
        gap: 6px;
    }

    ${k} .pane-icon-trigger {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: none;
    }

    ${k} .pane-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
        color: inherit;
        flex: none;
    }

    ${k} .pane-icon.warning {
        color: #d29922;
    }

    ${k} .pane-title-trigger {
        min-width: 0;
        overflow: hidden;
        display: flex;
    }

    ${k} .pane-title {
        display: block;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        font-weight: 500;
    }

    ${k} .pane-title-path {
        color: var(--pane-header-fg-secondary, var(--ws-fg-secondary, var(--textSecondary)));
        font-weight: 400;
    }

    ${k} .title-edit-form {
        flex: 1;
        min-width: 0;
        cursor: default;
    }

    ${k} .title-input {
        width: 100%;
        padding: 1px 5px;
        border-radius: 4px;
        border: 1px solid var(--linkColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        font: inherit;
        outline: none;
        cursor: text;
    }

    ${k} .node-badge {
        flex: none;
        padding: 1px 6px;
        border-radius: 999px;
        border: 1px solid var(--pane-header-border, var(--ws-border, var(--borderColor)));
        font-size: 10.5px;
        color: var(--pane-header-fg-secondary, var(--ws-fg-secondary, var(--textSecondary)));
    }

    ${k} .pane-controls {
        position: relative;
        display: flex;
        align-items: center;
        gap: 2px;
        flex: none;
        cursor: default;
    }

    ${k} .pane-btn {
        width: 22px;
        height: 22px;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: inherit;
        opacity: 0.72;
        cursor: pointer;
    }

    ${k} .pane-btn:hover {
        background: var(--pane-header-hover, var(--ws-hover, var(--rowHover)));
        opacity: 1;
    }

    ${k} .pane-btn[data-active="true"] {
        background: var(--pane-btn-active-bg, var(--linkColor));
        color: var(--pane-btn-active-fg, var(--fixedWhite));
        opacity: 1;
    }

    ${k} .pane-btn[data-active="true"]:hover {
        background: var(--pane-btn-active-bg, var(--linkColor));
        color: var(--pane-btn-active-fg, var(--fixedWhite));
        filter: brightness(1.08);
    }

    ${k} .pane-btn.close:hover {
        background: rgba(229, 83, 75, 0.16);
        color: var(--errorMain);
    }

    ${k} .split-down-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transform: rotate(90deg);
    }

    ${k} .rank-popover {
        position: absolute;
        top: calc(100% + 4px);
        right: 0;
        z-index: 30;
        min-width: 150px;
        padding: 4px;
        border-radius: 6px;
        background: var(--backgroundCard);
        border: 1px solid var(--ws-border, var(--borderColor));
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .rank-popover-title {
        padding: 4px 6px;
        font-size: 11px;
        color: var(--textSecondary);
    }

    ${k} .rank-option {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 8px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        cursor: pointer;
        font: inherit;
        text-align: left;
    }

    ${k} .rank-option:hover {
        background: var(--rowHover);
    }

    ${k} .pane-banner {
        flex: none;
        padding: 5px 10px;
        display: flex;
        align-items: center;
        gap: 6px;
        font-family: var(--sansSerif);
        font-size: 12px;
    }

    ${k} .pane-banner.warning {
        background: rgba(210, 153, 34, 0.14);
        border-bottom: 1px solid rgba(210, 153, 34, 0.35);
        color: var(--textPrimary);
    }

    ${k} .pane-banner.error {
        background: rgba(229, 83, 75, 0.14);
        border-bottom: 1px solid rgba(229, 83, 75, 0.35);
        color: var(--textPrimary);
    }

    ${k} .pane-banner span {
        flex: 1;
    }

    ${k} .banner-dismiss {
        border: 0;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
        padding: 2px;
        display: inline-flex;
    }

    ${k} .pane-body {
        position: relative;
        flex: 1;
        min-height: 0;
        min-width: 0;
        padding: ${PANE_BODY_TOP_PAD}px 8px 6px;
        box-sizing: border-box;
        overflow: hidden;
    }

    ${k} .pane-edge {
        position: absolute;
        pointer-events: none;
        z-index: 0;
    }

    ${k} .pane-edge-top {
        top: 0;
        left: 0;
        right: 0;
    }

    ${k} .pane-edge-left {
        left: 0;
    }

    ${k} .pane-edge-right {
        right: 0;
    }

    ${k} .pane-edge-bottom {
        left: 0;
        right: 0;
        bottom: 0;
    }

    ${k} .pane-terminal {
        position: relative;
        z-index: 1;
        width: 100%;
        height: 100%;
        min-width: 0;
        min-height: 0;
        display: flex;
        justify-content: center;
        align-items: flex-start;
        caret-color: transparent;
        outline: none;
    }

    ${k} .pane-terminal * {
        caret-color: transparent;
    }
`);
