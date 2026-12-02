import * as React from "react";
import {useMemo, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {TabStrip, TabStripDropTarget, TabStripItem} from "@/ui-components/TabStrip";
import {TerminalSessionDetail, TerminalSessionSummary} from "@/UCloud/TerminalSessionsApi";
import {PaneProcMeta} from "@/Terminal/Layout";
import {buildTabStripItems, startPointerDrag} from "@/Terminal/Shared";

function formatShortJobId(jobId: string): string {
    return jobId.length > 8 ? `#${jobId.slice(-6)}` : `#${jobId}`;
}

export function VerticalTabSidebar({
    placement,
    width,
    onResizeWidth,
    switcher,
    activeSession,
    sessions,
    activeTabId,
    activeTabItems,
    procMetaByPane,
    oscTitleByPane,
    closeTabTooltip,
    onSelectSession,
    onSelectSessionTab,
    onCreateTabForSession,
    onCloseSessionTab,
    onReorderSessionTabs,
    onTabContextMenu,
    onOpenHelp,
    onOpenSettings,
    helpTooltip,
    settingsTooltip,
    newTabTooltip,
    dropTarget,
    activeTabsListRef,
}: {
    placement: "left" | "right";
    width: number;
    onResizeWidth: (nextWidth: number) => void;
    switcher: React.ReactNode;
    activeSession: TerminalSessionDetail | null;
    sessions: TerminalSessionSummary[];
    activeTabId?: string;
    activeTabItems: TabStripItem[];
    procMetaByPane: Record<string, PaneProcMeta>;
    oscTitleByPane: Record<string, string>;
    closeTabTooltip: string;
    onSelectSession: (sessionId: string) => void;
    onSelectSessionTab: (sessionId: string, tabId: string) => void;
    onCreateTabForSession: (sessionId: string) => void;
    onCloseSessionTab: (sessionId: string, tabId: string) => void;
    onReorderSessionTabs: (sessionId: string, tabIds: string[]) => void;
    onTabContextMenu: (tabId: string, position: {x: number; y: number}) => void;
    onOpenHelp: () => void;
    onOpenSettings: () => void;
    helpTooltip: string;
    settingsTooltip: string;
    newTabTooltip: string;
    dropTarget: TabStripDropTarget | null;
    activeTabsListRef: React.RefObject<HTMLDivElement | null>;
}): React.ReactNode {
    const [collapsedSessions, setCollapsedSessions] = useState<Set<string>>(() => new Set());

    const sortedSessions = useMemo(() => {
        const list = [...sessions];
        if (activeSession && !list.some(s => s.id === activeSession.id)) list.push(activeSession);
        return list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }, [sessions, activeSession]);

    const toggleCollapse = (sessionId: string) => {
        setCollapsedSessions(prev => {
            const next = new Set(prev);
            if (next.has(sessionId)) next.delete(sessionId);
            else next.add(sessionId);
            return next;
        });
    };

    const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
        const startX = event.clientX;
        const startWidth = width;
        startPointerDrag(event, moveEvent => {
            const delta = placement === "left" ? moveEvent.clientX - startX : startX - moveEvent.clientX;
            onResizeWidth(Math.max(180, Math.min(420, Math.round(startWidth + delta))));
        });
    };

    return <aside className={VerticalSidebarClass} data-placement={placement} style={{width: `${width}px`}}>
        <div className="vsidebar-header">
            <div className="vsidebar-switcher-wrap">{switcher}</div>
        </div>

        <div className="vsidebar-scroll">
            {sortedSessions.length === 0 ? (
                <div className="vsidebar-empty">No active sessions</div>
            ) : sortedSessions.map(summary => {
                const isCurrent = activeSession?.id === summary.id;
                const collapsed = collapsedSessions.has(summary.id);
                const items = isCurrent
                    ? activeTabItems
                    : buildTabStripItems({tabs: summary.tabs ?? [], procMetaByPane, oscTitleByPane, closeTabTooltip});

                return <div key={summary.id} className="vsession-group" data-active={isCurrent}>
                    <div className="vsession-heading">
                        <button
                            type="button"
                            className="vsession-icon-btn"
                            aria-expanded={!collapsed}
                            onClick={() => toggleCollapse(summary.id)}
                            title={collapsed ? "Expand session" : "Collapse session"}
                        >
                            <Icon name={collapsed ? "heroChevronRight" : "heroChevronDown"} size={12} />
                        </button>
                        <button
                            type="button"
                            className="vsession-title-btn"
                            onClick={() => { if (!isCurrent) onSelectSession(summary.id); }}
                            title={`${summary.title} (${formatShortJobId(summary.jobId)})`}
                        >
                            <span className="vsession-title">{summary.title}</span>
                            <span className="vsession-job-id">{formatShortJobId(summary.jobId)}</span>
                        </button>
                        <button
                            type="button"
                            className="vsession-icon-btn vsession-add-btn"
                            title={newTabTooltip}
                            onClick={e => { e.stopPropagation(); onCreateTabForSession(summary.id); }}
                        >
                            <Icon name="heroPlus" size={12} />
                        </button>
                    </div>

                    {!collapsed ? <div className="vsession-tabs">
                        {!isCurrent && items.length === 0 ? <div className="vtab-placeholder">0 tabs</div> : <TabStrip
                            items={items}
                            activeId={isCurrent ? activeTabId : undefined}
                            orientation="vertical"
                            autoSize={false}
                            disableShortcuts
                            dropTarget={isCurrent ? dropTarget : null}
                            stripRef={isCurrent ? activeTabsListRef : undefined}
                            onActivate={tid => onSelectSessionTab(summary.id, tid)}
                            onClose={tid => onCloseSessionTab(summary.id, tid)}
                            onContextMenu={isCurrent ? onTabContextMenu : undefined}
                            onReorder={ids => onReorderSessionTabs(summary.id, ids)}
                        />}
                    </div> : null}
                </div>;
            })}
        </div>

        <div className="vsidebar-footer">
            <IconButton tooltip={helpTooltip} icon="heroQuestionMarkCircle" onClick={onOpenHelp} />
            <IconButton tooltip={settingsTooltip} icon="heroCog6Tooth" onClick={onOpenSettings} />
        </div>

        <div className="vsidebar-resize-handle" data-placement={placement} onPointerDown={startResize} onDoubleClick={() => onResizeWidth(256)} />
    </aside>;
}

const VerticalSidebarClass = injectStyle("terminal-vertical-sidebar", k => `
    ${k} {
        position: relative;
        flex: none;
        display: flex;
        flex-direction: column;
        min-height: 0;
        height: 100%;
        box-sizing: border-box;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 8px;
        background: var(--ws-surface, var(--backgroundCard));
        color: var(--ws-fg, var(--textPrimary));
        user-select: none;
        -webkit-user-select: none;
        overflow: visible;
    }
    ${k} .vsidebar-header {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--ws-border, var(--borderColor));
        flex: none;
        min-width: 0;
    }
    ${k} .vsidebar-switcher-wrap {
        flex: 1;
        min-width: 0;
        display: flex;
    }
    ${k} .vsidebar-switcher-wrap > * {
        width: 100%;
        min-width: 0;
    }
    ${k} .vsidebar-scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    ${k} .vsidebar-footer {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 4px;
        padding: 4px 6px;
        border-top: 1px solid var(--ws-border, var(--borderColor));
    }
    ${k} .vsidebar-empty {
        padding: 16px 8px;
        font-size: 12px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        text-align: center;
    }

    ${k} .vsession-group,
    ${k} .vsession-tabs {
        display: flex;
        flex-direction: column;
    }
    ${k} .vsession-group {
        gap: 4px;
    }
    ${k} .vsession-heading {
        display: flex;
        align-items: center;
        gap: 2px;
        height: 26px;
        padding: 0 2px;
        border-radius: 6px;
    }
    ${k} .vsession-heading:hover {
        background: var(--ws-hover, var(--rowHover));
    }
    ${k} .vsession-icon-btn {
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: none;
    }
    ${k} .vsession-icon-btn:hover {
        background: var(--ws-active, var(--borderColorHover));
        color: var(--ws-fg, var(--textPrimary));
    }
    ${k} .vsession-add-btn {
        opacity: 0.65;
    }
    ${k} .vsession-heading:hover .vsession-add-btn {
        opacity: 1;
    }
    ${k} .vsession-title-btn {
        flex: 1;
        min-width: 0;
        height: 100%;
        padding: 0 4px;
        border: 0;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
    }
    ${k} .vsession-group[data-active="true"] .vsession-title-btn {
        color: var(--ws-fg, var(--textPrimary));
    }
    ${k} .vsession-title {
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
    }
    ${k} .vsession-job-id {
        flex: none;
        font-size: 10.5px;
        font-weight: 400;
        font-family: var(--monospace);
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.8;
    }
    ${k} .vtab-placeholder {
        padding: 4px 6px;
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.75;
    }

    ${k} .vsidebar-resize-handle {
        position: absolute;
        top: 6px;
        bottom: 6px;
        width: 7px;
        cursor: col-resize;
        z-index: 6;
        touch-action: none;
    }
    ${k} .vsidebar-resize-handle[data-placement="left"] {
        right: -5px;
    }
    ${k} .vsidebar-resize-handle[data-placement="right"] {
        left: -5px;
    }
    ${k} .vsidebar-resize-handle::after {
        content: "";
        position: absolute;
        top: 10px;
        bottom: 10px;
        left: 2.5px;
        width: 2px;
        border-radius: 2px;
        background: transparent;
        transition: background-color 120ms ease;
    }
    ${k} .vsidebar-resize-handle:hover::after {
        background: var(--linkColor);
    }
`);
