import * as React from "react";
import {useEffect} from "react";
import ReactModal from "react-modal";
import {injectStyle} from "@/Unstyled";
import {CardClass} from "@/ui-components/Card";
import Icon from "@/ui-components/Icon";
import {Operation} from "@/ui-components/Operation";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {TabStripItem} from "@/ui-components/TabStrip";
import {createKeyboardShortcut, isLikelyMac} from "@/UtilityFunctions";
import {formatKeyComboParts, TerminalKeyCombo} from "@/Terminal/Settings";
import {PaneProcMeta, resolvePaneDisplayTitle} from "@/Terminal/Layout";
import {TabProcessIconCluster} from "@/Terminal/ProcessIcons";
import {TerminalSessionTab} from "@/UCloud/TerminalSessionsApi";

export function startPointerDrag(
    event: React.PointerEvent,
    onMove: (moveEvent: PointerEvent) => void,
    onEnd?: (endEvent: PointerEvent) => void,
    onCancel?: () => void,
): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const cleanup = () => {
        window.removeEventListener("pointermove", handleMove, true);
        window.removeEventListener("pointerup", handleUp, true);
        window.removeEventListener("pointercancel", handleCancel, true);
        window.removeEventListener("keydown", handleKey, true);
        window.removeEventListener("blur", handleCancel);
    };
    const handleMove = (e: PointerEvent) => { if (e.pointerId === pointerId) onMove(e); };
    const handleUp = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        cleanup();
        onEnd?.(e);
    };
    const handleCancel = (e?: PointerEvent | Event) => {
        if (e && "pointerId" in e && e.pointerId !== pointerId) return;
        cleanup();
        onCancel?.();
    };
    const handleKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        cleanup();
        onCancel?.();
    };
    window.addEventListener("pointermove", handleMove, true);
    window.addEventListener("pointerup", handleUp, true);
    window.addEventListener("pointercancel", handleCancel, true);
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("blur", handleCancel);
}

export function TerminalModal({
    open,
    onClose,
    contentLabel,
    width,
    height,
    maxHeight = "calc(100vh - 48px)",
    disableEscape = false,
    zIndex = 101,
    children,
}: {
    open: boolean;
    onClose: () => void;
    contentLabel: string;
    width: string;
    height?: string;
    maxHeight?: string;
    disableEscape?: boolean;
    zIndex?: number;
    children: React.ReactNode;
}): React.ReactNode {
    useEffect(() => {
        if (!open || disableEscape) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [open, disableEscape, onClose]);

    const modalStyle: ReactModal.Styles = {
        content: {
            borderRadius: "6px",
            width,
            height,
            maxHeight,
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
        overlay: {backgroundColor: "var(--modalShadow)", zIndex},
    };

    return <ReactModal
        isOpen={open}
        onRequestClose={onClose}
        shouldCloseOnEsc={false}
        shouldCloseOnOverlayClick
        ariaHideApp={false}
        contentLabel={contentLabel}
        className={CardClass}
        style={modalStyle}
    >
        {children}
    </ReactModal>;
}

export function KeyComboChips({
    combo,
    isMac = isLikelyMac,
}: {
    combo: TerminalKeyCombo | null | undefined;
    isMac?: boolean;
}): React.ReactNode {
    if (!combo) return <span className="shortcut-unbound">Unbound</span>;
    const parts = formatKeyComboParts(combo, isMac);
    return <span className={KeyComboChipsClass}>
        {parts.map((part, idx) => <span key={`${part}-${idx}`} className={ShortcutClass}>{part}</span>)}
    </span>;
}

export function NodeRankPopover({
    title,
    replicas,
    anchorRef,
    onSelectRank,
    onClose,
}: {
    title: string;
    replicas: number;
    anchorRef: React.RefObject<HTMLElement | null>;
    onSelectRank: (rank: number) => void;
    onClose: () => void;
}): React.ReactNode {
    useEffect(() => {
        const onMouseDown = (event: MouseEvent) => {
            if (!anchorRef.current?.contains(event.target as Node)) onClose();
        };
        window.addEventListener("mousedown", onMouseDown);
        return () => window.removeEventListener("mousedown", onMouseDown);
    }, [anchorRef, onClose]);

    return <div className={`${NodeRankPopoverClass} rank-popover`} onClick={e => e.stopPropagation()}>
        <div className="rank-popover-title">{title}</div>
        {Array.from({length: replicas}, (_, r) => <button key={r} type="button" className="rank-option" onClick={() => onSelectRank(r)}>
            <Icon name="heroServer" size={12} />
            <span>Node {r + 1}</span>
        </button>)}
    </div>;
}

export function buildTabStripItems({
    tabs,
    procMetaByPane,
    oscTitleByPane,
    closeTabTooltip,
    activeTabId,
    activityTabIds,
    altJumpActive = false,
}: {
    tabs: TerminalSessionTab[];
    procMetaByPane: Record<string, PaneProcMeta>;
    oscTitleByPane: Record<string, string>;
    closeTabTooltip: string;
    activeTabId?: string;
    activityTabIds?: Set<string>;
    altJumpActive?: boolean;
}): TabStripItem[] {
    return tabs.map((tab, idx) => {
        const panes = tab.panes ?? [];
        const activePane = (tab.activePaneId ? panes.find(p => p.id === tab.activePaneId) : undefined) ?? panes[0];
        const paneEntries = panes.map(p => ({id: p.id, command: procMetaByPane[p.id]?.command || p.lastCommand || undefined}));
        const hasActivity = Boolean(activityTabIds?.has(tab.id)) && tab.id !== activeTabId;

        let plainTitle = tab.title;
        let titleNode: React.ReactNode = tab.title;
        if (tab.titlePinned && tab.title.trim()) {
            plainTitle = tab.title.trim();
            titleNode = plainTitle;
        } else if (activePane) {
            const paneMeta: PaneProcMeta | undefined = procMetaByPane[activePane.id] ?? (
                activePane.lastCommand || activePane.lastCwd
                    ? {command: activePane.lastCommand ?? "", cwd: activePane.lastCwd ?? "", busy: false}
                    : undefined
            );
            const resolved = resolvePaneDisplayTitle(activePane, paneMeta, oscTitleByPane[activePane.id]);
            plainTitle = [resolved.title, resolved.path].filter(Boolean).join(" ") || tab.title;
            if (resolved.title || resolved.path) {
                titleNode = <>
                    {resolved.title ? <span>{resolved.title}</span> : null}
                    {resolved.title && resolved.path ? " " : null}
                    {resolved.path ? <span className="tab-title-path">{resolved.path}</span> : null}
                </>;
            }
        }

        const jumpNumber = altJumpActive ? (idx < 8 ? idx + 1 : idx === tabs.length - 1 ? 9 : null) : null;
        const jumpLabel = jumpNumber !== null ? createKeyboardShortcut(String(jumpNumber), ["ctrl", "alt"], true) : null;

        return {
            id: tab.id,
            title: titleNode,
            tooltip: plainTitle,
            icon: paneEntries.length > 0
                ? <TabProcessIconCluster panes={paneEntries} activePaneId={activePane?.id ?? null} hasActivity={hasActivity} />
                : <Icon name="heroCommandLine" size={14} />,
            trailing: jumpLabel ? <span className={`${ShortcutClass} tab-jump-keycap`} aria-hidden="true">{jumpLabel}</span> : undefined,
            closeLabel: `Close ${plainTitle}`,
            closeTooltip: closeTabTooltip,
        };
    });
}

export function createTabCloseOperations<T>(
    tabs: T[],
    index: number,
    onCloseTabs: (toClose: T[]) => void,
    extra: Operation<void>[] = [],
): Operation<void>[] {
    const others = tabs.filter((_, i) => i !== index);
    const toRight = tabs.slice(index + 1);
    return [
        ...extra,
        {text: "Close tab", enabled: () => true, onClick: () => onCloseTabs([tabs[index]])},
        {text: "Close others", enabled: () => others.length > 0, onClick: () => onCloseTabs(others)},
        {text: "Close to the right", enabled: () => toRight.length > 0, onClick: () => onCloseTabs(toRight)},
    ];
}

const KeyComboChipsClass = injectStyle("terminal-key-combo-chips", k => `
    ${k} {
        display: inline-flex;
        align-items: center;
        gap: 3px;
    }
    ${k} .${ShortcutClass} {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
    }
`);

const NodeRankPopoverClass = injectStyle("terminal-node-rank-popover", k => `
    ${k} {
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
        font-family: var(--sansSerif);
        font-size: 13px;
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
        background: color-mix(in srgb, var(--textPrimary) 8%, transparent);
    }
`);
