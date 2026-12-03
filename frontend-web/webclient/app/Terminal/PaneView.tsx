import * as React from "react";
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import {TerminalEngineHandle, TerminalSearchMatch, useTerminalEngine} from "@/Terminal/Engine";
import {pickMaximizeAccentColors, terminalThemes, useTerminalTheme} from "@/Terminal/Themes";
import {formatKeyComboString, resolveTerminalShortcuts, useTerminalSettings} from "@/Terminal/Settings";
import {ProcessIcon} from "@/Terminal/ProcessIcons";
import {NodeRankPopover} from "@/Terminal/Shared";
import {TerminalSessionPane, TerminalSessionSplitDirection} from "@/UCloud/TerminalSessionsApi";

const PANE_BODY_TOP_PAD = 5;

export interface PaneRuntimeInfo {
    warning: string;
    fallbackShell: boolean;
    error: string;
}

export function TerminalSearchBar({
    terminal,
    open,
    onClose,
}: {
    terminal: TerminalEngineHandle;
    open: boolean;
    onClose: () => void;
}): React.ReactNode {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [query, setQuery] = useState("");
    const [caseSensitive, setCaseSensitive] = useState(false);
    const [matches, setMatches] = useState<TerminalSearchMatch[]>([]);
    const [activeIndex, setActiveIndex] = useState(-1);
    const palette = useTerminalTheme();

    const clearSearch = useCallback(() => {
        setActiveIndex(-1);
        terminal.setSearchHighlights([], -1);
        terminal.clearSelection();
    }, [terminal]);

    const runSearch = useCallback((nextQuery: string, nextCase: boolean, jumpLast: boolean) => {
        if (!nextQuery) {
            setMatches([]);
            clearSearch();
            return;
        }
        const found = terminal.search(nextQuery, nextCase);
        setMatches(found);
        if (found.length === 0) {
            clearSearch();
            return;
        }
        const idx = jumpLast ? found.length - 1 : 0;
        setActiveIndex(idx);
        terminal.setSearchHighlights(found, idx);
        terminal.jumpToMatch(found[idx]);
    }, [clearSearch, terminal]);

    useEffect(() => {
        if (!open) {
            terminal.setSearchHighlights([], -1);
            terminal.clearSelection();
            return;
        }
        if (query) runSearch(query, caseSensitive, true);
        window.requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
        });
    }, [open, terminal]);

    const stepMatch = useCallback((delta: number) => {
        if (matches.length === 0) {
            runSearch(query, caseSensitive, delta < 0);
            return;
        }
        const nextIndex = (activeIndex + delta + matches.length) % matches.length;
        setActiveIndex(nextIndex);
        terminal.setSearchHighlights(matches, nextIndex);
        terminal.jumpToMatch(matches[nextIndex]);
    }, [activeIndex, caseSensitive, matches, query, runSearch, terminal]);

    if (!open) return null;

    const closeAndFocus = () => {
        onClose();
        terminal.focus();
    };

    return <div
        className={`${TerminalSearchBarClass} pane-search-bar`}
        style={{"--find-accent": palette.blue, "--find-error": palette.red} as React.CSSProperties}
        onMouseDown={e => e.stopPropagation()}
    >
        <div className="search-input-wrap">
            <input
                ref={inputRef}
                type="text"
                className="search-input"
                placeholder="Find in terminal..."
                value={query}
                onChange={e => {
                    setQuery(e.target.value);
                    runSearch(e.target.value, caseSensitive, true);
                }}
                onKeyDown={e => {
                    if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        closeAndFocus();
                    } else if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        stepMatch(e.shiftKey ? -1 : 1);
                    }
                }}
            />
            {query ? <span className="search-count" data-empty={matches.length === 0 ? "true" : undefined}>
                {matches.length === 0 ? "0/0" : `${activeIndex + 1}/${matches.length}`}
            </span> : null}
            <TooltipV2 tooltip="Match case">
                <button
                    type="button"
                    className={`search-btn search-case-btn ${caseSensitive ? "active" : ""}`}
                    onClick={() => {
                        const next = !caseSensitive;
                        setCaseSensitive(next);
                        runSearch(query, next, true);
                    }}
                >
                    Aa
                </button>
            </TooltipV2>
        </div>
        <span className="search-divider" aria-hidden="true" />
        <div className="search-nav-actions">
            <TooltipV2 tooltip="Previous match (Shift+Enter)">
                <button type="button" className="search-btn" disabled={matches.length === 0} onClick={() => stepMatch(-1)}>
                    <Icon name="heroChevronUp" size={14} />
                </button>
            </TooltipV2>
            <TooltipV2 tooltip="Next match (Enter)">
                <button type="button" className="search-btn" disabled={matches.length === 0} onClick={() => stepMatch(1)}>
                    <Icon name="heroChevronDown" size={14} />
                </button>
            </TooltipV2>
            <TooltipV2 tooltip="Close search (Esc)">
                <button type="button" className="search-btn" onClick={closeAndFocus}>
                    <Icon name="close" size={11} />
                </button>
            </TooltipV2>
        </div>
    </div>;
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
    onManageFolders,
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
    onManageFolders?: () => void;
    onClosePane: (paneId: string) => void;
}): React.ReactNode {
    const cardRef = useRef<HTMLDivElement | null>(null);
    const controlsRef = useRef<HTMLDivElement | null>(null);
    const titleEditCancelledRef = useRef(false);

    const {termRef, handle, ready} = useTerminalEngine({
        autofit: true,
        visible: isVisible,
        cursorVisible: isFocused,
        cursorBlink: isFocused && isVisible,
        keyInterceptor,
        frameTargetRef: cardRef,
    });

    const [editingTitle, setEditingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState(pane.title);
    const [dismissedWarning, setDismissedWarning] = useState(false);
    const [rankPickerDir, setRankPickerDir] = useState<TerminalSessionSplitDirection | null>(null);
    const activeTheme = useTerminalTheme();
    const resolvedShortcuts = resolveTerminalShortcuts(useTerminalSettings());

    useEffect(() => {
        onRegisterHandle(pane.id, handle);
        return () => onRegisterHandle(pane.id, null);
    }, [pane.id, handle, onRegisterHandle]);

    useEffect(() => {
        const unsubs = [
            handle.onData(data => onData(pane.id, data)),
            handle.onResize(dims => onResize(pane.id, dims.cols, dims.rows)),
            handle.onMeasured(() => onMeasured?.(pane.id)),
            handle.onTitleChange(title => onOscTitle(pane.id, title)),
            handle.onBell(() => onBell?.(pane.id)),
        ];
        return () => { for (const unsub of unsubs) unsub(); };
    }, [handle, pane.id, onData, onResize, onMeasured, onOscTitle, onBell]);

    useEffect(() => {
        handle.setCursorVisible(isFocused);
        handle.setCursorBlink(isFocused && isVisible);
        if (!isFocused) handle.blur();
    }, [handle, isFocused, isVisible, ready]);

    useLayoutEffect(() => { handle.setVisible(isVisible); }, [isVisible, handle]);
    useLayoutEffect(() => { if (isVisible) handle.fit(); }, [isMaximized, handle]);
    useEffect(() => { if (isVisible && isFocused) handle.focus(); }, [isVisible, isFocused, handle]);

    const commitTitle = (focusTerminal: boolean) => {
        const trimmed = titleDraft.trim();
        if (trimmed) {
            if (!pane.titlePinned || trimmed !== pane.title) onRenamePane(pane.id, trimmed);
        } else if (pane.titlePinned) {
            onRenamePane(pane.id, "");
        }
        setEditingTitle(false);
        if (focusTerminal) handle.focus();
    };

    const hasWarning = Boolean(runtimeInfo?.fallbackShell && runtimeInfo?.warning);
    const hasMultiNode = replicas > 1;
    const maximizeAccent = pickMaximizeAccentColors(activeTheme);

    const hint = (id: "splitRight" | "splitDown" | "toggleMaximize" | "closePane" | "folders", label: string) => {
        const key = formatKeyComboString(resolvedShortcuts[id][0] ?? resolvedShortcuts[id][1]);
        return key ? `${label} (${key})` : label;
    };

    const triggerSplit = (dir: TerminalSessionSplitDirection) => {
        if (hasMultiNode) setRankPickerDir(prev => prev === dir ? null : dir);
        else onSplitPane(pane.id, dir);
    };

    return <div
        ref={cardRef}
        className={PaneCardClass}
        data-focused={isFocused}
        data-dragging-source={isDraggingSource ? "true" : undefined}
        style={{
            backgroundColor: activeTheme.background,
            "--pane-btn-active-bg": maximizeAccent.bg,
            "--pane-btn-active-fg": maximizeAccent.fg,
        } as React.CSSProperties}
        onMouseDown={() => { if (!isFocused) onFocus(pane.id); }}
    >
        <div
            className="pane-header"
            onPointerDown={e => {
                if (!onStartDrag || editingTitle || e.button !== 0) return;
                if ((e.target as HTMLElement | null)?.closest(".pane-controls, button, input, form, .rank-popover")) return;
                onStartDrag(pane.id, e);
            }}
        >
            <div className="pane-header-left">
                <TooltipV2 tooltip={hasWarning ? runtimeInfo?.warning : (command || "Terminal pane")} triggerClassName="pane-icon-trigger">
                    <span className={`pane-icon ${hasWarning ? "warning" : ""}`}>
                        {hasWarning ? <Icon name="heroExclamationTriangle" size={14} /> : <ProcessIcon command={command} size={14} />}
                    </span>
                </TooltipV2>
                {editingTitle ? <form
                    className="title-edit-form"
                    onSubmit={e => {
                        e.preventDefault();
                        titleEditCancelledRef.current = true;
                        commitTitle(true);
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
                            if (titleEditCancelledRef.current) { titleEditCancelledRef.current = false; return; }
                            commitTitle(false);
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
                </form> : <TooltipV2 tooltip="Double-click to rename pane" triggerClassName="pane-title-trigger">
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
                </TooltipV2>}
                {hasMultiNode ? <span className="node-badge">Node {pane.rank + 1}</span> : null}
            </div>

            <div className="pane-controls" ref={controlsRef}>
                {onManageFolders ? <TooltipV2 tooltip={hint("folders", "Attach or detach folders")} triggerClassName="pane-icon-trigger">
                    <button type="button" className="pane-btn" onClick={e => { e.stopPropagation(); onManageFolders(); }}>
                        <Icon name="heroFolderOpen" size={13} />
                    </button>
                </TooltipV2> : null}
                <TooltipV2 tooltip={hint("splitRight", "Split right")} triggerClassName="pane-icon-trigger">
                    <button type="button" className="pane-btn" onClick={e => { e.stopPropagation(); triggerSplit("horizontal"); }}>
                        <Icon name="heroViewColumns" size={13} />
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={hint("splitDown", "Split down")} triggerClassName="pane-icon-trigger">
                    <button type="button" className="pane-btn" onClick={e => { e.stopPropagation(); triggerSplit("vertical"); }}>
                        <span className="split-down-icon"><Icon name="heroViewColumns" size={13} /></span>
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={hint("toggleMaximize", isMaximized ? "Restore split view" : "Maximize pane")} triggerClassName="pane-icon-trigger">
                    <button
                        type="button"
                        className="pane-btn"
                        data-active={isMaximized ? "true" : undefined}
                        onClick={e => { e.stopPropagation(); onToggleMaximize(pane.id); }}
                    >
                        <Icon name={isMaximized ? "heroArrowsPointingIn" : "heroArrowsPointingOut"} size={13} />
                    </button>
                </TooltipV2>
                <TooltipV2 tooltip={hint("closePane", "Close pane")} triggerClassName="pane-icon-trigger">
                    <button type="button" className="pane-btn close" onClick={e => { e.stopPropagation(); onClosePane(pane.id); }}>
                        <Icon name="close" size={11} />
                    </button>
                </TooltipV2>

                {rankPickerDir ? <NodeRankPopover
                    title="Split on node"
                    replicas={replicas}
                    anchorRef={controlsRef}
                    onClose={() => setRankPickerDir(null)}
                    onSelectRank={rank => {
                        const dir = rankPickerDir;
                        setRankPickerDir(null);
                        onSplitPane(pane.id, dir, rank);
                    }}
                /> : null}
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
            <div className="pane-edge pane-edge-top" />
            <div className="pane-edge pane-edge-bottom" />
            <div className="pane-edge pane-edge-left" />
            <div className="pane-edge pane-edge-right" />
            <TerminalSearchBar terminal={handle} open={searchOpen} onClose={onCloseSearch} />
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
        opacity: 0.5;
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
        background: var(--pane-header-bg, var(--ws-bg, ${terminalThemes.light.background}));
        color: var(--pane-header-fg, var(--ws-fg, var(--textPrimary)));
        font-family: var(--sansSerif);
        font-size: 13px;
        user-select: none;
        touch-action: none;
        cursor: move;
        transition: background-color 120ms ease, color 120ms ease;
    }
    ${k} .pane-header-left {
        min-width: 0;
        flex: 1;
        display: flex;
        align-items: center;
        gap: 6px;
    }
    ${k} .pane-icon-trigger,
    ${k} .pane-icon,
    ${k} .split-down-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: none;
    }
    ${k} .pane-icon {
        line-height: 0;
        color: inherit;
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
        color: color-mix(in srgb, currentColor 68%, transparent);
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
        border: 1px solid color-mix(in srgb, currentColor 26%, transparent);
        font-size: 10.5px;
        color: color-mix(in srgb, currentColor 68%, transparent);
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
        background: color-mix(in srgb, currentColor 11%, transparent);
        opacity: 1;
    }
    ${k} .pane-btn[data-active="true"] {
        background: var(--pane-btn-active-bg, var(--linkColor));
        color: var(--pane-btn-active-fg, var(--fixedWhite));
        opacity: 1;
    }
    ${k} .pane-btn[data-active="true"]:hover {
        filter: brightness(1.08);
    }
    ${k} .pane-btn.close:hover {
        background: rgba(229, 83, 75, 0.16);
        color: var(--errorMain);
    }
    ${k} .split-down-icon {
        transform: rotate(90deg);
    }

    ${k} .pane-banner {
        flex: none;
        padding: 5px 10px;
        display: flex;
        align-items: center;
        gap: 6px;
        font-family: var(--sansSerif);
        font-size: 12px;
        color: var(--textPrimary);
    }
    ${k} .pane-banner.warning {
        background: rgba(210, 153, 34, 0.14);
        border-bottom: 1px solid rgba(210, 153, 34, 0.35);
    }
    ${k} .pane-banner.error {
        background: rgba(229, 83, 75, 0.14);
        border-bottom: 1px solid rgba(229, 83, 75, 0.35);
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
        display: none;
    }
    ${k}[data-has-frame="true"] .pane-edge {
        display: block;
    }
    ${k} .pane-edge-top {
        top: 0;
        left: 0;
        right: 0;
        height: ${PANE_BODY_TOP_PAD + 1}px;
        background: var(--pane-header-bg);
    }
    ${k} .pane-edge-bottom {
        top: calc(${PANE_BODY_TOP_PAD}px + var(--pane-canvas-h, 0px) - 1px);
        left: 0;
        right: 0;
        bottom: 0;
        background: var(--pane-edge-bottom);
    }
    ${k} .pane-edge-left {
        top: ${PANE_BODY_TOP_PAD}px;
        left: 0;
        width: calc(8px + var(--pane-canvas-left, 0px) + 2px);
        height: var(--pane-canvas-h, 0px);
        background: var(--pane-edge-left);
    }
    ${k} .pane-edge-right {
        top: ${PANE_BODY_TOP_PAD}px;
        left: calc(8px + var(--pane-canvas-left, 0px) + var(--pane-canvas-w, 0px) - 2px);
        right: 0;
        height: var(--pane-canvas-h, 0px);
        background: var(--pane-edge-right);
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
    ${k} .pane-terminal canvas {
        display: block;
    }
`);

const TerminalSearchBarClass = injectStyle("terminal-search-bar", k => `
    ${k} {
        position: absolute;
        top: 8px;
        right: 12px;
        z-index: 6;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 6px;
        border-radius: 8px;
        background: var(--ws-surface, var(--backgroundCard));
        border: 1px solid var(--ws-border, var(--borderColor));
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        font-family: var(--sansSerif);
        font-size: 12px;
        color: var(--ws-fg, var(--textPrimary));
    }
    ${k} .search-input-wrap {
        display: flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 0 3px 0 8px;
        border-radius: 6px;
        border: 1px solid var(--ws-border, var(--borderColor));
        background: var(--ws-bg, var(--backgroundDefault));
        box-sizing: border-box;
    }
    ${k} .search-input-wrap:focus-within {
        border-color: var(--find-accent, var(--linkColor));
    }
    ${k} .search-input {
        width: 175px;
        padding: 0;
        border: 0;
        background: transparent;
        color: inherit;
        font: inherit;
        outline: none;
    }
    ${k} .search-input::placeholder {
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.75;
    }
    ${k} .search-count {
        padding: 0 4px;
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
    }
    ${k} .search-count[data-empty="true"] {
        color: var(--find-error, var(--errorMain));
    }
    ${k} .search-divider {
        width: 1px;
        height: 16px;
        background: var(--ws-border, var(--borderColor));
        flex: none;
    }
    ${k} .search-nav-actions {
        display: flex;
        align-items: center;
        gap: 2px;
    }
    ${k} .search-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        height: 24px;
        padding: 0 5px;
        border: 1px solid transparent;
        border-radius: 5px;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        cursor: pointer;
        font: inherit;
    }
    ${k} .search-case-btn {
        height: 20px;
        min-width: 22px;
        padding: 0 4px;
        font-size: 11px;
        font-weight: 600;
        border-radius: 4px;
    }
    ${k} .search-btn:hover:not(:disabled) {
        background: var(--ws-hover, var(--rowHover));
        color: var(--ws-fg, var(--textPrimary));
    }
    ${k} .search-btn:disabled {
        opacity: 0.35;
        cursor: default;
    }
    ${k} .search-btn.active {
        border-color: var(--find-accent, var(--linkColor));
        background: color-mix(in srgb, var(--find-accent, var(--linkColor)) 18%, transparent);
        color: var(--find-accent, var(--linkColor));
    }
`);
