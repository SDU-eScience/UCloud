import * as React from "react";
import {useEffect, useMemo, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import {callAPI} from "@/Authentication/DataHook";
import Icon from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {TabStrip, TabStripDropTarget, TabStripItem} from "@/ui-components/TabStrip";
import {
    TerminalSessionDetail,
    terminalSessionsApi,
    TerminalSessionSummary,
    TerminalSessionTabSummary,
} from "@/UCloud/TerminalSessionsApi";
import {TerminalSessionSwitcher} from "@/TerminalWorkspace/SessionSwitcher";
import {TabProcessIconCluster} from "@/TerminalWorkspace/processIcons";
import {PaneProcMeta, resolvePaneDisplayTitle} from "@/TerminalWorkspace/layout";

function formatShortJobId(jobId: string): string {
    return jobId.length > 8 ? `#${jobId.slice(-6)}` : `#${jobId}`;
}

function buildInactiveTabItems(
    tabs: TerminalSessionTabSummary[],
    procMetaByPane: Record<string, PaneProcMeta>,
    oscTitleByPane: Record<string, string>,
    closeTabTooltip: string,
): TabStripItem[] {
    return tabs.map(tab => {
        const panes = tab.panes ?? [];
        const activePane = (tab.activePaneId ? panes.find(p => p.id === tab.activePaneId) : undefined) ?? panes[0];
        const paneEntries = panes.map(p => ({
            id: p.id,
            command: procMetaByPane[p.id]?.command || p.lastCommand || undefined,
        }));

        let titleNode: React.ReactNode;
        let plainTitle: string;

        if (tab.titlePinned && tab.title.trim()) {
            plainTitle = tab.title.trim();
            titleNode = plainTitle;
        } else if (activePane) {
            const paneMeta: PaneProcMeta | undefined = procMetaByPane[activePane.id] ?? (
                activePane.lastCommand || activePane.lastCwd
                    ? {command: activePane.lastCommand ?? "", cwd: activePane.lastCwd ?? "", busy: false}
                    : undefined
            );
            const resolved = resolvePaneDisplayTitle(
                activePane,
                paneMeta,
                oscTitleByPane[activePane.id],
            );
            plainTitle = [resolved.title, resolved.path].filter(Boolean).join(" ") || tab.title;
            titleNode = (resolved.title || resolved.path) ? (
                <>
                    {resolved.title ? <span>{resolved.title}</span> : null}
                    {resolved.title && resolved.path ? " " : null}
                    {resolved.path ? <span className="tab-title-path">{resolved.path}</span> : null}
                </>
            ) : tab.title;
        } else {
            plainTitle = tab.title;
            titleNode = tab.title;
        }

        const icon = paneEntries.length > 0 ? (
            <TabProcessIconCluster
                panes={paneEntries}
                activePaneId={activePane?.id ?? null}
                hasActivity={false}
            />
        ) : (
            <Icon name="heroCommandLine" size={14} />
        );

        return {
            id: tab.id,
            title: titleNode,
            tooltip: plainTitle,
            icon,
            closeLabel: `Close ${plainTitle}`,
            closeTooltip: closeTabTooltip,
        };
    });
}

export function VerticalTabSidebar({
    placement,
    width,
    onResizeWidth,
    activeSession,
    sessions,
    activeTabId,
    activeTabItems,
    procMetaByPane,
    oscTitleByPane,
    closeTabTooltip,
    switcherOpen,
    onSwitcherOpenChange,
    onSelectSession,
    onSelectSessionTab,
    onCreateSession,
    onRenameSession,
    onShutdownSession,
    onRefreshSessions,
    onSelectTab,
    onCreateTabForSession,
    onCloseTab,
    onCloseSessionTab,
    onReorderTabs,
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
    activeSession: TerminalSessionDetail | null;
    sessions: TerminalSessionSummary[];
    activeTabId?: string;
    activeTabItems: TabStripItem[];
    procMetaByPane: Record<string, PaneProcMeta>;
    oscTitleByPane: Record<string, string>;
    closeTabTooltip: string;
    switcherOpen: boolean;
    onSwitcherOpenChange: (open: boolean) => void;
    onSelectSession: (sessionId: string) => void;
    onSelectSessionTab: (sessionId: string, tabId: string) => void;
    onCreateSession: (jobId: string, rank?: number) => void;
    onRenameSession: (sessionId: string, title: string) => void;
    onShutdownSession: (sessionId: string) => void;
    onRefreshSessions: () => void;
    onSelectTab: (tabId: string) => void;
    onCreateTabForSession: (sessionId: string) => void;
    onCloseTab: (tabId: string) => void;
    onCloseSessionTab: (sessionId: string, tabId: string) => void;
    onReorderTabs: (tabIds: string[]) => void;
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
    const [hydratedTabsBySession, setHydratedTabsBySession] = useState<Record<string, TerminalSessionTabSummary[]>>({});
    const requestedHydrationRef = useRef<Set<string>>(new Set());

    const sortedSessions = useMemo(() => {
        const list = [...sessions];
        if (activeSession && !list.some(s => s.id === activeSession.id)) {
            list.push({
                id: activeSession.id,
                jobId: activeSession.jobId,
                jobTitle: activeSession.jobTitle,
                applicationName: activeSession.applicationName,
                applicationTitle: activeSession.applicationTitle,
                providerId: activeSession.providerId,
                replicas: activeSession.replicas,
                title: activeSession.title,
                tabCount: activeSession.tabs.length,
                paneCount: activeSession.tabs.reduce((sum, t) => sum + t.panes.length, 0),
                revision: activeSession.revision,
                createdAt: activeSession.createdAt,
                updatedAt: activeSession.updatedAt,
                lastAccessedAt: activeSession.lastAccessedAt,
                tabs: activeSession.tabs.map(t => ({
                    id: t.id,
                    title: t.title,
                    titlePinned: t.titlePinned,
                    position: t.position,
                    activePaneId: t.activePaneId,
                    paneCount: t.panes.length,
                    panes: t.panes.map(p => ({
                        id: p.id,
                        title: p.title,
                        titlePinned: p.titlePinned,
                        rank: p.rank,
                    })),
                })),
            });
        }
        list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        return list;
    }, [sessions, activeSession]);

    useEffect(() => {
        for (const s of sortedSessions) {
            if (activeSession && s.id === activeSession.id) continue;
            if (s.tabs && s.tabs.length > 0) continue;
            if (requestedHydrationRef.current.has(s.id)) continue;
            requestedHydrationRef.current.add(s.id);
            void callAPI(terminalSessionsApi.retrieve(s.id)).then(detail => {
                setHydratedTabsBySession(prev => ({
                    ...prev,
                    [s.id]: detail.tabs.map(t => ({
                        id: t.id,
                        title: t.title,
                        titlePinned: t.titlePinned,
                        position: t.position,
                        activePaneId: t.activePaneId,
                        paneCount: t.panes.length,
                        panes: t.panes.map(p => ({
                            id: p.id,
                            title: p.title,
                            titlePinned: p.titlePinned,
                            rank: p.rank,
                        })),
                    })),
                }));
            }).catch(() => {
                requestedHydrationRef.current.delete(s.id);
            });
        }
    }, [sortedSessions, activeSession]);

    const toggleCollapse = (sessionId: string) => {
        setCollapsedSessions(prev => {
            const next = new Set(prev);
            if (next.has(sessionId)) next.delete(sessionId);
            else next.add(sessionId);
            return next;
        });
    };

    const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        const onMove = (moveEvent: PointerEvent) => {
            const delta = placement === "left" ? moveEvent.clientX - startX : startX - moveEvent.clientX;
            const clamped = Math.max(180, Math.min(420, Math.round(startWidth + delta)));
            onResizeWidth(clamped);
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    };

    return <aside
        className={VerticalSidebarClass}
        data-placement={placement}
        style={{width: `${width}px`}}
    >
        <div className="vsidebar-header">
            <div className="vsidebar-switcher-wrap">
                <TerminalSessionSwitcher
                    open={switcherOpen}
                    onOpenChange={onSwitcherOpenChange}
                    activeSession={activeSession}
                    sessions={sessions}
                    onSelectSession={onSelectSession}
                    onCreateSession={onCreateSession}
                    onRenameSession={onRenameSession}
                    onShutdownSession={onShutdownSession}
                    onRefreshSessions={onRefreshSessions}
                />
            </div>
        </div>

        <div className="vsidebar-scroll">
            {sortedSessions.length === 0 ? (
                <div className="vsidebar-empty">No active sessions</div>
            ) : (
                sortedSessions.map(summary => {
                    const isCurrentSession = activeSession?.id === summary.id;
                    const collapsed = collapsedSessions.has(summary.id);
                    const otherTabs = summary.tabs ?? hydratedTabsBySession[summary.id] ?? [];

                    return <div key={summary.id} className="vsession-group" data-active={isCurrentSession}>
                        <div className="vsession-heading">
                            <button
                                type="button"
                                className="vsession-collapse-btn"
                                aria-expanded={!collapsed}
                                onClick={() => toggleCollapse(summary.id)}
                                title={collapsed ? "Expand session" : "Collapse session"}
                            >
                                <Icon name={collapsed ? "heroChevronRight" : "heroChevronDown"} size={12} />
                            </button>
                            <button
                                type="button"
                                className="vsession-title-btn"
                                onClick={() => {
                                    if (!isCurrentSession) onSelectSession(summary.id);
                                }}
                                title={`${summary.title} (${formatShortJobId(summary.jobId)})`}
                            >
                                <span className="vsession-title">{summary.title}</span>
                                <span className="vsession-job-id">{formatShortJobId(summary.jobId)}</span>
                            </button>
                            <button
                                type="button"
                                className="vsession-add-btn"
                                title={newTabTooltip}
                                onClick={e => {
                                    e.stopPropagation();
                                    onCreateTabForSession(summary.id);
                                }}
                            >
                                <Icon name="heroPlus" size={12} />
                            </button>
                        </div>

                        {!collapsed ? (
                            <div className="vsession-tabs">
                                {isCurrentSession ? (
                                    <TabStrip
                                        items={activeTabItems}
                                        activeId={activeTabId}
                                        orientation="vertical"
                                        autoSize={false}
                                        disableShortcuts
                                        dropTarget={dropTarget}
                                        stripRef={activeTabsListRef}
                                        onActivate={onSelectTab}
                                        onClose={onCloseTab}
                                        onContextMenu={onTabContextMenu}
                                        onReorder={onReorderTabs}
                                    />
                                ) : otherTabs.length === 0 ? (
                                    <div className="vtab-placeholder">
                                        {summary.tabCount === 1 ? "1 tab" : `${summary.tabCount} tabs`}
                                    </div>
                                ) : (
                                    <TabStrip
                                        items={buildInactiveTabItems(otherTabs, procMetaByPane, oscTitleByPane, closeTabTooltip)}
                                        activeId={undefined}
                                        orientation="vertical"
                                        autoSize={false}
                                        disableShortcuts
                                        onActivate={tid => onSelectSessionTab(summary.id, tid)}
                                        onClose={tid => onCloseSessionTab(summary.id, tid)}
                                        onReorder={ids => onReorderSessionTabs(summary.id, ids)}
                                    />
                                )}
                            </div>
                        ) : null}
                    </div>;
                })
            )}
        </div>

        <div className="vsidebar-footer">
            <IconButton
                tooltip={helpTooltip}
                icon="heroQuestionMarkCircle"
                onClick={onOpenHelp}
            />
            <IconButton
                tooltip={settingsTooltip}
                icon="heroCog6Tooth"
                onClick={onOpenSettings}
            />
        </div>

        <div
            className="vsidebar-resize-handle"
            data-placement={placement}
            onPointerDown={startResize}
            onDoubleClick={() => onResizeWidth(256)}
        />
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
        padding: 0;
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

    ${k} .vsession-group {
        display: flex;
        flex-direction: column;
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

    ${k} .vsession-collapse-btn,
    ${k} .vsession-add-btn {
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

    ${k} .vsession-collapse-btn:hover,
    ${k} .vsession-add-btn:hover {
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

    ${k} .vsession-tabs {
        display: flex;
        flex-direction: column;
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
