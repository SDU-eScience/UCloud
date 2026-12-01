import * as React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {useNavigate, useParams} from "react-router-dom";
import {injectStyle} from "@/Unstyled";
import {callAPI, noopCall} from "@/Authentication/DataHook";
import {Client} from "@/Authentication/HttpClientInstance";
import {b64EncodeUnicode} from "@/Utilities/XHRUtils";
import {usePage} from "@/Navigation/Redux";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import {TabStrip, TabStripDropTarget} from "@/ui-components/TabStrip";
import {Operation, Operations} from "@/ui-components/Operation";
import Button from "@/ui-components/Button";
import Icon from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {TooltipV2} from "@/ui-components/Tooltip";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {sendFailureNotification} from "@/Notifications";
import {
    terminalSessionsApi,
    TerminalSessionDetail,
    TerminalSessionLayoutNode,
    TerminalSessionPane,
    TerminalSessionSplitDirection,
    TerminalSessionSummary,
    TerminalSessionTab,
    TerminalSessionUpdateRequest,
} from "@/UCloud/TerminalSessionsApi";
import {
    createTerminalWsClient,
    TERMINAL_STATUS_ERROR,
    TERMINAL_STATUS_EXITED,
    TERMINAL_STATUS_JOB_ENDED,
    TerminalWsClient,
} from "@/TerminalWorkspace/protocol";
import {
    appendPaneToRightOfLayout,
    axisExprToCss,
    axisExprToPx,
    clampSplitRatio,
    computeLayoutGeometry,
    findNeighborPaneId,
    LayoutBoxExpr,
    LayoutGeometry,
    movePaneWithinLayout,
    PaneDropPlacement,
    PaneMoveDirection,
    PaneProcMeta,
    removePaneFromLayout,
    resizePaneByDirection,
    resolvePaneDisplayTitle,
    swapPanesInLayout,
    updateLayoutSplitRatio,
} from "@/TerminalWorkspace/layout";
import {TerminalEngineHandle} from "@/TerminalEngine/engine";
import {
    getActiveTerminalTheme,
    isHexColorLight,
    subscribeTerminalThemeChange,
    TerminalPalette,
} from "@/TerminalEngine/themes";
import {
    formatKeyComboString,
    matchTerminalShortcutAction,
    resolveTerminalShortcuts,
    updateTerminalSettings,
    useTerminalSettings,
} from "@/TerminalEngine/settings";
import {TerminalSessionSwitcher} from "@/TerminalWorkspace/SessionSwitcher";
import {PaneRuntimeInfo, TerminalPaneView} from "@/TerminalWorkspace/PaneView";
import {ProcessIcon, TabProcessIconCluster} from "@/TerminalWorkspace/processIcons";
import {TerminalShortcutsModal} from "@/TerminalWorkspace/ShortcutsModal";
import {SettingsTabId, TerminalSettingsModal} from "@/TerminalWorkspace/SettingsModal";
import {VerticalTabSidebar} from "@/TerminalWorkspace/VerticalTabSidebar";
import {createKeyboardShortcut, isLikelyMac} from "@/UtilityFunctions";

const PANE_META_STORAGE_KEY = "ucloud.terminal.paneMeta.v1";

function loadCachedPaneMeta(): Record<string, PaneProcMeta> {
    if (typeof window === "undefined") return {};
    try {
        const raw = window.localStorage.getItem(PANE_META_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, {command?: unknown; cwd?: unknown}>;
        if (!parsed || typeof parsed !== "object") return {};
        const out: Record<string, PaneProcMeta> = {};
        for (const [paneId, entry] of Object.entries(parsed)) {
            if (!entry || typeof entry !== "object") continue;
            const command = typeof entry.command === "string" ? entry.command : "";
            const cwd = typeof entry.cwd === "string" ? entry.cwd : "";
            if (command || cwd) {
                out[paneId] = {command, cwd, busy: false};
            }
        }
        return out;
    } catch {
        return {};
    }
}

function saveCachedPaneMeta(meta: Record<string, PaneProcMeta>): void {
    if (typeof window === "undefined") return;
    try {
        const compact: Record<string, {command: string; cwd: string}> = {};
        for (const [paneId, entry] of Object.entries(meta)) {
            if (entry.command || entry.cwd) {
                compact[paneId] = {command: entry.command, cwd: entry.cwd};
            }
        }
        window.localStorage.setItem(PANE_META_STORAGE_KEY, JSON.stringify(compact));
    } catch {
        // ignore storage quota errors
    }
}

const PANE_DRAG_THRESHOLD_PX = 5;

type PaneDropTarget =
    | {
        kind: "pane";
        paneId: string;
        placement: PaneDropPlacement;
        rect: {left: number; top: number; width: number; height: number};
    }
    | {kind: "tab"; tabId: string}
    | {kind: "new-tab"; insertIndex: number};

interface ActivePaneDrag {
    paneId: string;
    sourceTabId: string;
    pointerId: number;
    startX: number;
    startY: number;
    clientX: number;
    clientY: number;
    started: boolean;
    title: string;
    command?: string;
    hasWarning: boolean;
    target: PaneDropTarget | null;
}

export const TerminalWorkspace: React.FunctionComponent<{
    initialJobId?: string;
    initialRank?: number;
}> = ({initialJobId, initialRank = 0}) => {
    const params = useParams<{sessionId?: string}>();
    const navigate = useNavigate();

    const [sessions, setSessions] = useState<TerminalSessionSummary[]>([]);
    const [session, setSession] = useState<TerminalSessionDetail | null>(null);
    const [loading, setLoading] = useState(true);
    const [connectionState, setConnectionState] = useState<"idle" | "connecting" | "connected" | "disconnected" | "replaced">("idle");
    const [connectionNotice, setConnectionNotice] = useState("");
    const [switcherOpen, setSwitcherOpen] = useState(false);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("themes");
    const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
    const [searchPaneId, setSearchPaneId] = useState<string | null>(null);
    const [runtimeByPane, setRuntimeByPane] = useState<Record<string, PaneRuntimeInfo>>({});
    const [procMetaByPane, setProcMetaByPane] = useState<Record<string, PaneProcMeta>>(() => loadCachedPaneMeta());
    const [oscTitleByPane, setOscTitleByPane] = useState<Record<string, string>>({});
    const [activityTabIds, setActivityTabIds] = useState<Set<string>>(() => new Set());
    const [newTabRankMenuOpen, setNewTabRankMenuOpen] = useState(false);
    const [wsReconnectNonce, setWsReconnectNonce] = useState(0);
    const [paneDrag, setPaneDrag] = useState<ActivePaneDrag | null>(null);
    const [activeTheme, setActiveTheme] = useState<TerminalPalette>(() => getActiveTerminalTheme());

    const terminalSettings = useTerminalSettings();
    const terminalSettingsRef = useRef(terminalSettings);
    terminalSettingsRef.current = terminalSettings;

    useEffect(() => {
        setActiveTheme(getActiveTerminalTheme());
        return subscribeTerminalThemeChange(() => {
            setActiveTheme(getActiveTerminalTheme());
        });
    }, []);

    const rootRef = useRef<HTMLDivElement | null>(null);
    const tabsRegionRef = useRef<HTMLDivElement | null>(null);
    const tabStripRef = useRef<HTMLDivElement | null>(null);
    const verticalTabsRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLDivElement | null>(null);
    const dragPillRef = useRef<HTMLDivElement | null>(null);
    const newTabMenuRef = useRef<HTMLDivElement | null>(null);
    const sessionRef = useRef<TerminalSessionDetail | null>(null);
    const paneDragRef = useRef<ActivePaneDrag | null>(null);
    const maximizedPaneIdRef = useRef<string | null>(null);
    const procMetaByPaneRef = useRef<Record<string, PaneProcMeta>>({});
    const oscTitleByPaneRef = useRef<Record<string, string>>({});
    const runtimeByPaneRef = useRef<Record<string, PaneRuntimeInfo>>({});
    const wsClientRef = useRef<TerminalWsClient | null>(null);
    const paneHandlesRef = useRef<Map<string, TerminalEngineHandle>>(new Map());
    const paneToChannelRef = useRef<Map<string, number>>(new Map());
    const channelToPaneRef = useRef<Map<number, string>>(new Map());
    const attachedChannelsRef = useRef<Set<number>>(new Set());
    const paneOffsetsRef = useRef<Map<string, bigint>>(new Map());
    const paneReplayRemainingRef = useRef<Map<string, number>>(new Map());
    const paneHadDataRef = useRef<Set<string>>(new Set());
    const pendingSourceHandleRef = useRef<Map<string, string>>(new Map());
    const resizeTimersRef = useRef<Map<number, number>>(new Map());
    const lastSentSizeRef = useRef<Map<number, {cols: number; rows: number}>>(new Map());
    const lastSessionIdRef = useRef<string | null>(null);
    const nextChannelIdRef = useRef(1);
    const syncTimerRef = useRef<number | null>(null);
    const pendingSyncRef = useRef<Omit<TerminalSessionUpdateRequest, "sessionId" | "revision"> | null>(null);

    const [tabMenuOps, setTabMenuOps] = useState<Operation<void>[]>([]);
    const [tabJumpHintActive, setTabJumpHintActive] = useState(false);
    const openTabMenuRef = useRef<(x: number, y: number) => void>(noopCall);
    const pendingMenuPosRef = useRef<{x: number; y: number} | null>(null);
    const shortcutsOpenRef = useRef(shortcutsOpen);
    const settingsOpenRef = useRef(settingsOpen);
    const switcherOpenRef = useRef(switcherOpen);

    sessionRef.current = session;
    shortcutsOpenRef.current = shortcutsOpen;
    settingsOpenRef.current = settingsOpen;
    switcherOpenRef.current = switcherOpen;
    maximizedPaneIdRef.current = maximizedPaneId;
    procMetaByPaneRef.current = procMetaByPane;
    oscTitleByPaneRef.current = oscTitleByPane;
    runtimeByPaneRef.current = runtimeByPane;

    usePage(
        session ? `${session.title} — Terminals` : "Terminals",
        SidebarTabId.COMPUTE,
    );

    const refreshSessionsList = useCallback(async (): Promise<TerminalSessionSummary[]> => {
        try {
            const resp = await callAPI(terminalSessionsApi.browse());
            const list = resp?.sessions ?? [];
            setSessions(list);

            const knownPaneIds = new Set<string>();
            const fromServer: Record<string, PaneProcMeta> = {};
            for (const s of list) {
                for (const t of s.tabs ?? []) {
                    for (const p of t.panes ?? []) {
                        knownPaneIds.add(p.id);
                        if (p.lastCommand || p.lastCwd) {
                            fromServer[p.id] = {
                                command: p.lastCommand ?? "",
                                cwd: p.lastCwd ?? "",
                                busy: false,
                            };
                        }
                    }
                }
            }
            if (knownPaneIds.size > 0) {
                setProcMetaByPane(prev => {
                    let changed = false;
                    const next: Record<string, PaneProcMeta> = {};
                    for (const [paneId, entry] of Object.entries(prev)) {
                        if (knownPaneIds.has(paneId)) {
                            next[paneId] = entry;
                        } else {
                            changed = true;
                        }
                    }
                    for (const [paneId, serverEntry] of Object.entries(fromServer)) {
                        if (!next[paneId]) {
                            next[paneId] = serverEntry;
                            changed = true;
                        }
                    }
                    if (changed) {
                        saveCachedPaneMeta(next);
                        return next;
                    }
                    return prev;
                });
            }

            return list;
        } catch {
            return [];
        }
    }, []);

    const loadSessionById = useCallback(async (sessionId: string) => {
        setLoading(true);
        try {
            const detail = await callAPI(terminalSessionsApi.retrieve(sessionId));
            setSession(detail);
            setMaximizedPaneId(null);
            setSearchPaneId(null);
            setRuntimeByPane({});
            setActivityTabIds(new Set());
            void refreshSessionsList();
        } catch (err) {
            sendFailureNotification("Could not open terminal session");
            setSession(null);
        } finally {
            setLoading(false);
        }
    }, [refreshSessionsList]);

    useEffect(() => {
        let cancelled = false;

        const bootstrap = async () => {
            setLoading(true);
            try {
                if (initialJobId) {
                    const detail = await callAPI(terminalSessionsApi.openForJob(initialJobId, initialRank));
                    if (cancelled) return;
                    setSession(detail);
                    void refreshSessionsList();
                    return;
                }

                if (params.sessionId) {
                    const detail = await callAPI(terminalSessionsApi.retrieve(params.sessionId));
                    if (cancelled) return;
                    setSession(detail);
                    void refreshSessionsList();
                    return;
                }

                const list = await refreshSessionsList();
                if (cancelled) return;
                if (list.length > 0) {
                    const detail = await callAPI(terminalSessionsApi.retrieve(list[0].id));
                    if (cancelled) return;
                    setSession(detail);
                } else {
                    setSession(null);
                }
            } catch {
                if (!cancelled) {
                    sendFailureNotification("Could not load terminal sessions");
                    setSession(null);
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        };

        void bootstrap();
        return () => {
            cancelled = true;
        };
    }, [initialJobId, initialRank, params.sessionId, refreshSessionsList]);

    const flushSync = useCallback(async () => {
        const current = sessionRef.current;
        const patch = pendingSyncRef.current;
        if (!current || !patch) return;
        pendingSyncRef.current = null;
        try {
            const updated = await callAPI(terminalSessionsApi.update({
                sessionId: current.id,
                revision: current.revision,
                ...patch,
            }));
            setSession(prev => {
                if (!prev || prev.id !== updated.id) return prev;
                return {
                    ...prev,
                    revision: updated.revision,
                    updatedAt: updated.updatedAt,
                };
            });
        } catch {
            void loadSessionById(current.id);
        }
    }, [loadSessionById]);

    const scheduleSync = useCallback((patch: Omit<TerminalSessionUpdateRequest, "sessionId" | "revision">) => {
        const existing = pendingSyncRef.current ?? {};
        const mergedTabs = [...(existing.tabs ?? [])];
        for (const nextTab of patch.tabs ?? []) {
            const idx = mergedTabs.findIndex(t => t.id === nextTab.id);
            if (idx >= 0) {
                mergedTabs[idx] = {...mergedTabs[idx], ...nextTab};
            } else {
                mergedTabs.push(nextTab);
            }
        }
        const mergedPanes = [...(existing.panes ?? [])];
        for (const nextPane of patch.panes ?? []) {
            const idx = mergedPanes.findIndex(p => p.id === nextPane.id);
            if (idx >= 0) {
                mergedPanes[idx] = {...mergedPanes[idx], ...nextPane};
            } else {
                mergedPanes.push(nextPane);
            }
        }
        pendingSyncRef.current = {
            title: patch.title ?? existing.title,
            activeTabId: patch.activeTabId ?? existing.activeTabId,
            tabs: mergedTabs.length > 0 ? mergedTabs : undefined,
            panes: mergedPanes.length > 0 ? mergedPanes : undefined,
        };

        if (syncTimerRef.current !== null) {
            window.clearTimeout(syncTimerRef.current);
        }
        syncTimerRef.current = window.setTimeout(() => {
            syncTimerRef.current = null;
            void flushSync();
        }, 300);
    }, [flushSync]);

    useEffect(() => {
        return () => {
            if (syncTimerRef.current !== null) {
                window.clearTimeout(syncTimerRef.current);
            }
        };
    }, []);

    const activeTab = useMemo<TerminalSessionTab | null>(() => {
        if (!session || session.tabs.length === 0) return null;
        return session.tabs.find(t => t.id === session.activeTabId) ?? session.tabs[0];
    }, [session]);

    const activePaneId = useMemo<string | null>(() => {
        if (!activeTab) return null;
        if (activeTab.activePaneId && activeTab.panes.some(p => p.id === activeTab.activePaneId)) {
            return activeTab.activePaneId;
        }
        return activeTab.panes[0]?.id ?? null;
    }, [activeTab]);

    const handleClosePane = useCallback(async (paneId: string) => {
        const current = sessionRef.current;
        if (!current) return;

        const channelId = paneToChannelRef.current.get(paneId);
        if (channelId !== undefined && attachedChannelsRef.current.has(channelId)) {
            wsClientRef.current?.shutdownPane(channelId);
            attachedChannelsRef.current.delete(channelId);
        }

        setMaximizedPaneId(prev => prev === paneId ? null : prev);
        setSearchPaneId(prev => prev === paneId ? null : prev);

        try {
            const resp = await callAPI(terminalSessionsApi.closePane(current.id, paneId));
            if (resp.sessionDeleted) {
                const remaining = await refreshSessionsList();
                if (remaining.length > 0) {
                    await loadSessionById(remaining[0].id);
                } else {
                    setSession(null);
                }
                return;
            }
            if (resp.session) {
                setSession(resp.session);
                void refreshSessionsList();
            }
        } catch {
            sendFailureNotification("Could not close pane");
        }
    }, [loadSessionById, refreshSessionsList]);

    const handleCloseTab = useCallback(async (tabId: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const tab = current.tabs.find(t => t.id === tabId);
        if (tab) {
            for (const pane of tab.panes) {
                const ch = paneToChannelRef.current.get(pane.id);
                if (ch !== undefined && attachedChannelsRef.current.has(ch)) {
                    wsClientRef.current?.shutdownPane(ch);
                    attachedChannelsRef.current.delete(ch);
                }
            }
        }
        setMaximizedPaneId(null);
        setSearchPaneId(null);

        try {
            const resp = await callAPI(terminalSessionsApi.closeTab(current.id, tabId));
            if (resp.sessionDeleted) {
                const remaining = await refreshSessionsList();
                if (remaining.length > 0) {
                    await loadSessionById(remaining[0].id);
                } else {
                    setSession(null);
                }
                return;
            }
            if (resp.session) {
                setSession(resp.session);
                void refreshSessionsList();
            }
        } catch {
            sendFailureNotification("Could not close tab");
        }
    }, [loadSessionById, refreshSessionsList]);

    const ensurePaneChannel = useCallback((paneId: string): number => {
        const existing = paneToChannelRef.current.get(paneId);
        if (existing !== undefined) return existing;
        const assigned = nextChannelIdRef.current++;
        paneToChannelRef.current.set(paneId, assigned);
        channelToPaneRef.current.set(assigned, paneId);
        return assigned;
    }, []);

    const syncAttachedPanes = useCallback(() => {
        const ws = wsClientRef.current;
        const current = sessionRef.current;
        if (!ws || !ws.connected || !current) return;

        const allPanes = current.tabs.flatMap(t => t.panes);
        const desiredChannels = new Set<number>();

        for (const pane of allPanes) {
            const ch = ensurePaneChannel(pane.id);
            desiredChannels.add(ch);
        }

        for (const ch of [...attachedChannelsRef.current]) {
            if (!desiredChannels.has(ch)) {
                ws.detachPane(ch);
                attachedChannelsRef.current.delete(ch);
            }
        }

        for (const pane of allPanes) {
            const ch = ensurePaneChannel(pane.id);
            if (!attachedChannelsRef.current.has(ch)) {
                const handle = paneHandlesRef.current.get(pane.id);
                if (!handle || !handle.measured) continue;
                const lastOffset = paneOffsetsRef.current.get(pane.id) ?? 0n;
                const sourceHandle = pendingSourceHandleRef.current.get(pane.id) ?? "";
                if (sourceHandle) {
                    pendingSourceHandleRef.current.delete(pane.id);
                }
                ws.attachPane(ch, pane.rank, handle.cols, handle.rows, pane.backendHandle, true, lastOffset, sourceHandle);
                lastSentSizeRef.current.set(ch, {cols: handle.cols, rows: handle.rows});
                attachedChannelsRef.current.add(ch);
            }
        }
    }, [ensurePaneChannel]);

    const markPaneTabActivity = useCallback((paneId: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const activeId = current.tabs.find(t => t.id === current.activeTabId)?.id ?? current.tabs[0]?.id;
        const ownerTab = current.tabs.find(t => t.panes.some(p => p.id === paneId));
        if (!ownerTab || ownerTab.id === activeId) return;
        setActivityTabIds(prev => {
            if (prev.has(ownerTab.id)) return prev;
            const next = new Set(prev);
            next.add(ownerTab.id);
            return next;
        });
    }, []);

    const handleClosePaneRef = useRef(handleClosePane);
    handleClosePaneRef.current = handleClosePane;
    const syncAttachedPanesRef = useRef(syncAttachedPanes);
    syncAttachedPanesRef.current = syncAttachedPanes;
    const markPaneTabActivityRef = useRef(markPaneTabActivity);
    markPaneTabActivityRef.current = markPaneTabActivity;
    const scheduleSyncRef = useRef(scheduleSync);
    scheduleSyncRef.current = scheduleSync;

    useEffect(() => {
        const sessionId = session?.id;
        if (!sessionId) {
            wsClientRef.current?.close();
            wsClientRef.current = null;
            paneOffsetsRef.current.clear();
            paneReplayRemainingRef.current.clear();
            paneHadDataRef.current.clear();
            pendingSourceHandleRef.current.clear();
            lastSessionIdRef.current = null;
            setConnectionState("idle");
            return;
        }

        if (lastSessionIdRef.current !== sessionId) {
            paneOffsetsRef.current.clear();
            paneReplayRemainingRef.current.clear();
            paneHadDataRef.current.clear();
            pendingSourceHandleRef.current.clear();
            lastSessionIdRef.current = sessionId;
        }

        let disposed = false;
        paneToChannelRef.current.clear();
        channelToPaneRef.current.clear();
        attachedChannelsRef.current.clear();
        nextChannelIdRef.current = 1;

        setConnectionState("connecting");
        setConnectionNotice("");

        void callAPI(terminalSessionsApi.connect(sessionId)).then(connectInfo => {
            if (disposed) return;

            const usernameHint = Client.activeUsername ? `?usernameHint=${encodeURIComponent(b64EncodeUnicode(Client.activeUsername))}` : "";
            const baseDomain = connectInfo.providerDomain.replace(/^http:/, "ws:").replace(/^https:/, "wss:").replace(/\/$/, "");
            const wsUrl = `${baseDomain}${connectInfo.wsPath}${usernameHint}`;

            const client = createTerminalWsClient(wsUrl, connectInfo.token, {
                onReady: () => {
                    if (disposed) return;
                    setConnectionState("connected");
                    setConnectionNotice("");
                    syncAttachedPanesRef.current();
                },
                onClose: reason => {
                    if (disposed) return;
                    attachedChannelsRef.current.clear();
                    setConnectionState("disconnected");
                    setConnectionNotice(reason || "Terminal connection lost.");
                },
                onReplaced: message => {
                    if (disposed) return;
                    attachedChannelsRef.current.clear();
                    setConnectionState("replaced");
                    setConnectionNotice(message || "Opened in another tab.");
                },
                onPaneReady: ev => {
                    if (disposed) return;
                    const paneId = channelToPaneRef.current.get(ev.channelId);
                    if (!paneId) return;
                    paneOffsetsRef.current.set(paneId, ev.baseOffset);
                    paneReplayRemainingRef.current.set(paneId, ev.replayBytes);
                    if (ev.resetRequired && paneHadDataRef.current.has(paneId)) {
                        paneHandlesRef.current.get(paneId)?.reset();
                    }
                    setRuntimeByPane(prev => ({
                        ...prev,
                        [paneId]: {
                            warning: ev.warning,
                            fallbackShell: ev.fallbackShell,
                            error: "",
                        },
                    }));
                },
                onPaneData: (channelId, data) => {
                    if (disposed) return;
                    const paneId = channelToPaneRef.current.get(channelId);
                    if (!paneId) return;
                    paneHadDataRef.current.add(paneId);
                    paneOffsetsRef.current.set(
                        paneId,
                        (paneOffsetsRef.current.get(paneId) ?? 0n) + BigInt(data.byteLength),
                    );
                    const handle = paneHandlesRef.current.get(paneId);
                    if (!handle) return;
                    const replayRemaining = paneReplayRemainingRef.current.get(paneId) ?? 0;
                    if (replayRemaining <= 0) {
                        handle.write(data);
                        return;
                    }
                    if (data.byteLength <= replayRemaining) {
                        paneReplayRemainingRef.current.set(paneId, replayRemaining - data.byteLength);
                        handle.writeReplay(data);
                        return;
                    }
                    paneReplayRemainingRef.current.set(paneId, 0);
                    handle.writeReplay(data.subarray(0, replayRemaining));
                    handle.write(data.subarray(replayRemaining));
                },
                onPaneMeta: ev => {
                    if (disposed) return;
                    const paneId = channelToPaneRef.current.get(ev.channelId);
                    if (!paneId) return;
                    const prevEntry = procMetaByPaneRef.current[paneId];
                    const cmdOrCwdChanged = !prevEntry || prevEntry.command !== ev.command || prevEntry.cwd !== ev.cwd;
                    setProcMetaByPane(prev => {
                        const cur = prev[paneId];
                        if (cur && cur.command === ev.command && cur.cwd === ev.cwd && cur.busy === ev.busy) {
                            return prev;
                        }
                        const next = {
                            ...prev,
                            [paneId]: {
                                command: ev.command,
                                cwd: ev.cwd,
                                busy: ev.busy,
                            },
                        };
                        if (cmdOrCwdChanged) {
                            saveCachedPaneMeta(next);
                        }
                        return next;
                    });
                    if (cmdOrCwdChanged) {
                        scheduleSyncRef.current({
                            panes: [{id: paneId, lastCommand: ev.command, lastCwd: ev.cwd}],
                        });
                    }
                    if (ev.commandDone) {
                        markPaneTabActivityRef.current(paneId);
                    }
                },
                onPaneStatus: ev => {
                    if (disposed) return;
                    const paneId = channelToPaneRef.current.get(ev.channelId);
                    if (!paneId) return;
                    if (ev.statusCode === TERMINAL_STATUS_EXITED) {
                        attachedChannelsRef.current.delete(ev.channelId);
                        void handleClosePaneRef.current(paneId);
                        return;
                    }
                    if (ev.statusCode === TERMINAL_STATUS_ERROR || ev.statusCode === TERMINAL_STATUS_JOB_ENDED) {
                        setRuntimeByPane(prev => ({
                            ...prev,
                            [paneId]: {
                                warning: prev[paneId]?.warning ?? "",
                                fallbackShell: prev[paneId]?.fallbackShell ?? false,
                                error: ev.message || "Terminal process disconnected.",
                            },
                        }));
                    }
                },
            });

            wsClientRef.current = client;
        }).catch(() => {
            if (!disposed) {
                setConnectionState("disconnected");
                setConnectionNotice("Failed to establish terminal connection.");
            }
        });

        return () => {
            disposed = true;
            for (const timerId of resizeTimersRef.current.values()) {
                window.clearTimeout(timerId);
            }
            resizeTimersRef.current.clear();
            lastSentSizeRef.current.clear();
            wsClientRef.current?.close();
            wsClientRef.current = null;
            attachedChannelsRef.current.clear();
        };
    }, [session?.id, wsReconnectNonce]);

    const allPanesSignature = (session?.tabs ?? []).flatMap(t => t.panes).map(p => p.id).join(",");

    useEffect(() => {
        if (connectionState !== "connected") return;
        syncAttachedPanes();
    }, [connectionState, activeTab?.id, allPanesSignature, syncAttachedPanes]);

    const handleRegisterHandle = useCallback((paneId: string, handle: TerminalEngineHandle | null) => {
        if (handle) {
            paneHandlesRef.current.set(paneId, handle);
        } else {
            paneHandlesRef.current.delete(paneId);
        }
    }, []);

    const handlePaneMeasured = useCallback(() => {
        syncAttachedPanes();
    }, [syncAttachedPanes]);

    const handleCloseSearch = useCallback(() => {
        setSearchPaneId(null);
    }, []);

    const handleToggleMaximize = useCallback((paneId: string) => {
        setMaximizedPaneId(prev => prev === paneId ? null : paneId);
    }, []);

    const handleClosePaneCallback = useCallback((paneId: string) => {
        void handleClosePane(paneId);
    }, [handleClosePane]);

    const handlePaneData = useCallback((paneId: string, data: string) => {
        const ch = paneToChannelRef.current.get(paneId);
        if (ch === undefined) return;
        wsClientRef.current?.sendData(ch, data);
    }, []);

    const handlePaneResize = useCallback((paneId: string, cols: number, rows: number) => {
        const ch = paneToChannelRef.current.get(paneId);
        if (ch === undefined || !attachedChannelsRef.current.has(ch)) return;

        const existingTimer = resizeTimersRef.current.get(ch);
        if (existingTimer !== undefined) {
            window.clearTimeout(existingTimer);
        }

        const timerId = window.setTimeout(() => {
            resizeTimersRef.current.delete(ch);
            if (!attachedChannelsRef.current.has(ch)) return;
            const prev = lastSentSizeRef.current.get(ch);
            if (prev && prev.cols === cols && prev.rows === rows) return;
            lastSentSizeRef.current.set(ch, {cols, rows});
            wsClientRef.current?.sendResize(ch, cols, rows);
        }, 50);
        resizeTimersRef.current.set(ch, timerId);
    }, []);

    const handlePaneOscTitle = useCallback((paneId: string, rawTitle: string) => {
        const normalized = rawTitle.trim();
        if (!normalized) return;
        setOscTitleByPane(prev => prev[paneId] === normalized ? prev : {...prev, [paneId]: normalized});
    }, []);

    const handlePaneBell = useCallback((paneId: string) => {
        markPaneTabActivity(paneId);
    }, [markPaneTabActivity]);

    const handleRenamePane = useCallback((paneId: string, title: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const trimmed = title.trim();
        const pinned = trimmed.length > 0;
        const nextTabs = current.tabs.map(tab => ({
            ...tab,
            panes: tab.panes.map(pane => pane.id === paneId
                ? {...pane, title: pinned ? trimmed : pane.title, titlePinned: pinned}
                : pane),
        }));
        setSession({...current, tabs: nextTabs});
        scheduleSync({
            panes: [pinned ? {id: paneId, title: trimmed, titlePinned: true} : {id: paneId, titlePinned: false}],
        });
    }, [scheduleSync]);

    const handleSelectTab = useCallback((tabId: string) => {
        const current = sessionRef.current;
        if (!current || current.activeTabId === tabId) return;
        setMaximizedPaneId(null);
        setSearchPaneId(null);
        setActivityTabIds(prev => {
            if (!prev.has(tabId)) return prev;
            const next = new Set(prev);
            next.delete(tabId);
            return next;
        });
        setSession({...current, activeTabId: tabId});
        scheduleSync({activeTabId: tabId});
    }, [scheduleSync]);

    const handleFocusPane = useCallback((paneId: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const tab = current.tabs.find(t => t.id === current.activeTabId) ?? current.tabs[0];
        if (!tab || tab.activePaneId === paneId) return;

        const nextTabs = current.tabs.map(t => t.id === tab.id ? {...t, activePaneId: paneId} : t);
        setSession({...current, tabs: nextTabs});
        scheduleSync({
            tabs: [{id: tab.id, activePaneId: paneId}],
        });
    }, [scheduleSync]);

    const handleCreateTab = useCallback(async (rank?: number) => {
        const current = sessionRef.current;
        if (!current) return;
        const currentTab = current.tabs.find(t => t.id === current.activeTabId) ?? current.tabs[0];
        const focusedPane = currentTab?.panes.find(p => p.id === currentTab.activePaneId) ?? currentTab?.panes[0];
        const targetRank = rank ?? focusedPane?.rank ?? 0;
        const existingPaneIds = new Set(current.tabs.flatMap(t => t.panes.map(p => p.id)));
        try {
            const updated = await callAPI(terminalSessionsApi.createTab(current.id, targetRank));
            if (focusedPane && focusedPane.rank === targetRank) {
                for (const t of updated.tabs) {
                    for (const p of t.panes) {
                        if (!existingPaneIds.has(p.id)) {
                            pendingSourceHandleRef.current.set(p.id, focusedPane.backendHandle);
                        }
                    }
                }
            }
            setMaximizedPaneId(null);
            setSession(updated);
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not create tab");
        }
    }, [refreshSessionsList]);

    const handleSplitPane = useCallback(async (
        targetPaneId: string,
        direction: TerminalSessionSplitDirection,
        rank?: number,
        placeFirst = false,
    ) => {
        const current = sessionRef.current;
        if (!current) return;
        const targetPane = current.tabs.flatMap(t => t.panes).find(p => p.id === targetPaneId);
        const existingPaneIds = new Set(current.tabs.flatMap(t => t.panes.map(p => p.id)));
        setMaximizedPaneId(null);
        try {
            const updated = await callAPI(terminalSessionsApi.splitPane({
                sessionId: current.id,
                targetPaneId,
                direction,
                placeFirst,
                rank,
            }));
            if (targetPane && (rank === undefined || rank === targetPane.rank)) {
                for (const t of updated.tabs) {
                    for (const p of t.panes) {
                        if (!existingPaneIds.has(p.id)) {
                            pendingSourceHandleRef.current.set(p.id, targetPane.backendHandle);
                        }
                    }
                }
            }
            setSession(updated);
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not split pane");
        }
    }, [refreshSessionsList]);

    const handleSplitPaneCallback = useCallback((paneId: string, direction: TerminalSessionSplitDirection, rank?: number) => {
        void handleSplitPane(paneId, direction, rank);
    }, [handleSplitPane]);

    const handleReorderTabs = useCallback((tabIds: string[]) => {
        const current = sessionRef.current;
        if (!current) return;
        const reordered = tabIds
            .map((id, position) => {
                const found = current.tabs.find(t => t.id === id);
                return found ? {...found, position} : null;
            })
            .filter((t): t is TerminalSessionTab => t !== null);
        if (reordered.length !== current.tabs.length) return;
        setSession({...current, tabs: reordered});
        scheduleSync({
            tabs: reordered.map((t, position) => ({id: t.id, position})),
        });
    }, [scheduleSync]);

    const handleRenameTab = useCallback((tabId: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const tab = current.tabs.find(t => t.id === tabId);
        if (!tab) return;
        const nextTitle = window.prompt("Rename tab (leave empty to reset)", tab.titlePinned ? tab.title : "");
        if (nextTitle === null) return;
        const trimmed = nextTitle.trim();
        const pinned = trimmed.length > 0;
        setSession({
            ...current,
            tabs: current.tabs.map(t => t.id === tabId
                ? {...t, title: pinned ? trimmed : t.title, titlePinned: pinned}
                : t),
        });
        scheduleSync({
            tabs: [pinned ? {id: tabId, title: trimmed, titlePinned: true} : {id: tabId, titlePinned: false}],
        });
    }, [scheduleSync]);

    const handleCreateSession = useCallback(async (jobId: string, rank = 0) => {
        try {
            const created = await callAPI(terminalSessionsApi.create(jobId, rank));
            setSession(created);
            setMaximizedPaneId(null);
            setSearchPaneId(null);
            setRuntimeByPane({});
            void refreshSessionsList();
            if (!initialJobId) {
                navigate(`/terminals/${created.id}`, {replace: true});
            }
        } catch {
            sendFailureNotification("Could not create terminal session");
        }
    }, [initialJobId, navigate, refreshSessionsList]);

    const handleSelectSession = useCallback((sessionId: string) => {
        void loadSessionById(sessionId);
        if (!initialJobId) {
            navigate(`/terminals/${sessionId}`, {replace: true});
        }
    }, [initialJobId, loadSessionById, navigate]);

    const handleSelectSessionTab = useCallback(async (sessionId: string, tabId: string) => {
        const current = sessionRef.current;
        if (current && current.id === sessionId) {
            handleSelectTab(tabId);
            return;
        }
        setLoading(true);
        try {
            const detail = await callAPI(terminalSessionsApi.retrieve(sessionId));
            const targetExists = detail.tabs.some(t => t.id === tabId);
            const nextDetail = targetExists ? {...detail, activeTabId: tabId} : detail;
            setSession(nextDetail);
            setMaximizedPaneId(null);
            setSearchPaneId(null);
            setRuntimeByPane({});
            setActivityTabIds(new Set());
            if (!initialJobId) {
                navigate(`/terminals/${sessionId}`, {replace: true});
            }
            if (targetExists && detail.activeTabId !== tabId) {
                void callAPI(terminalSessionsApi.update({
                    sessionId: detail.id,
                    revision: detail.revision,
                    activeTabId: tabId,
                })).then(updated => {
                    setSession(prev => prev && prev.id === updated.id
                        ? {...prev, revision: updated.revision, updatedAt: updated.updatedAt}
                        : prev);
                }).catch(() => undefined);
            }
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not open terminal session");
        } finally {
            setLoading(false);
        }
    }, [handleSelectTab, initialJobId, navigate, refreshSessionsList]);

    const handleCreateTabForSession = useCallback(async (sessionId: string) => {
        const current = sessionRef.current;
        if (current && current.id === sessionId) {
            await handleCreateTab(0);
            return;
        }
        try {
            const updated = await callAPI(terminalSessionsApi.createTab(sessionId, 0));
            setMaximizedPaneId(null);
            setSearchPaneId(null);
            setRuntimeByPane({});
            setActivityTabIds(new Set());
            setSession(updated);
            if (!initialJobId) {
                navigate(`/terminals/${sessionId}`, {replace: true});
            }
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not create tab");
        }
    }, [handleCreateTab, initialJobId, navigate, refreshSessionsList]);

    const handleCloseSessionTab = useCallback(async (sessionId: string, tabId: string) => {
        const current = sessionRef.current;
        if (current && current.id === sessionId) {
            await handleCloseTab(tabId);
            return;
        }
        try {
            await callAPI(terminalSessionsApi.closeTab(sessionId, tabId));
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not close tab");
        }
    }, [handleCloseTab, refreshSessionsList]);

    const handleReorderSessionTabs = useCallback(async (sessionId: string, tabIds: string[]) => {
        const current = sessionRef.current;
        if (current && current.id === sessionId) {
            handleReorderTabs(tabIds);
            return;
        }
        setSessions(prev => prev.map(s => {
            if (s.id !== sessionId || !s.tabs) return s;
            const reordered = tabIds
                .map((id, position) => {
                    const found = s.tabs?.find(t => t.id === id);
                    return found ? {...found, position} : null;
                })
                .filter((t): t is NonNullable<typeof t> => t !== null);
            return reordered.length === s.tabs.length ? {...s, tabs: reordered} : s;
        }));
        try {
            const targetSummary = sessions.find(s => s.id === sessionId);
            await callAPI(terminalSessionsApi.update({
                sessionId,
                revision: targetSummary?.revision ?? 0,
                tabs: tabIds.map((id, position) => ({id, position})),
            }));
            void refreshSessionsList();
        } catch {
            void refreshSessionsList();
        }
    }, [handleReorderTabs, refreshSessionsList, sessions]);

    const handleRenameSession = useCallback((sessionId: string, title: string) => {
        const current = sessionRef.current;
        if (!current || current.id !== sessionId) return;
        setSession({...current, title});
        scheduleSync({title});
        setSessions(prev => prev.map(s => s.id === sessionId ? {...s, title} : s));
    }, [scheduleSync]);

    const handleShutdownSession = useCallback(async (sessionId: string) => {
        wsClientRef.current?.close();
        wsClientRef.current = null;
        try {
            await callAPI(terminalSessionsApi.shutdown(sessionId));
            const remaining = await refreshSessionsList();
            if (remaining.length > 0) {
                await loadSessionById(remaining[0].id);
            } else {
                setSession(null);
            }
        } catch {
            sendFailureNotification("Could not shut down terminal session");
        }
    }, [loadSessionById, refreshSessionsList]);

    const handleUpdateLayout = useCallback((tabId: string, nextLayout: TerminalSessionLayoutNode) => {
        const current = sessionRef.current;
        if (!current) return;
        setSession({
            ...current,
            tabs: current.tabs.map(t => t.id === tabId ? {...t, layout: nextLayout} : t),
        });
        scheduleSync({
            tabs: [{id: tabId, layout: nextLayout}],
        });
    }, [scheduleSync]);

    const handleChangeRatio = useCallback((tabId: string, splitPath: Array<"first" | "second">, ratio: number) => {
        const current = sessionRef.current;
        if (!current) return;
        const tab = current.tabs.find(t => t.id === tabId);
        if (!tab) return;
        const updated = updateLayoutSplitRatio(tab.layout, splitPath, ratio);
        handleUpdateLayout(tabId, updated);
    }, [handleUpdateLayout]);

    const flushPendingSyncBeforeMutation = useCallback(async () => {
        if (syncTimerRef.current !== null) {
            window.clearTimeout(syncTimerRef.current);
            syncTimerRef.current = null;
        }
        if (pendingSyncRef.current) {
            await flushSync();
        }
    }, [flushSync]);

    const refocusPaneAfterFrame = useCallback((paneId: string) => {
        window.requestAnimationFrame(() => {
            const handle = paneHandlesRef.current.get(paneId);
            handle?.fit();
            handle?.focus();
        });
    }, []);

    const handleMovePaneToTab = useCallback(async (paneId: string, targetTabId: string) => {
        const current = sessionRef.current;
        if (!current) return;
        const sourceTab = current.tabs.find(t => t.panes.some(p => p.id === paneId));
        const targetTab = current.tabs.find(t => t.id === targetTabId);
        if (!sourceTab || !targetTab || sourceTab.id === targetTab.id) return;
        const pane = sourceTab.panes.find(p => p.id === paneId);
        if (!pane) return;

        const remainingSourcePanes = sourceTab.panes.filter(p => p.id !== paneId);
        const movedPane: TerminalSessionPane = {...pane, tabId: targetTab.id};
        const nextTabs: TerminalSessionTab[] = [];
        for (const tab of current.tabs) {
            if (tab.id === sourceTab.id) {
                if (remainingSourcePanes.length === 0) continue;
                const nextSourceLayout = removePaneFromLayout(tab.layout, paneId) ?? {
                    kind: "pane",
                    paneId: remainingSourcePanes[0].id,
                };
                const nextSourceActive = tab.activePaneId === paneId || !tab.activePaneId
                    ? remainingSourcePanes[0].id
                    : tab.activePaneId;
                nextTabs.push({
                    ...tab,
                    panes: remainingSourcePanes,
                    layout: nextSourceLayout,
                    activePaneId: nextSourceActive,
                });
            } else if (tab.id === targetTab.id) {
                nextTabs.push({
                    ...tab,
                    panes: [...tab.panes, movedPane],
                    layout: appendPaneToRightOfLayout(tab.layout, paneId),
                    activePaneId: paneId,
                });
            } else {
                nextTabs.push(tab);
            }
        }
        const renumbered = nextTabs.map((t, position) => ({...t, position}));

        setMaximizedPaneId(null);
        setSearchPaneId(null);
        setActivityTabIds(prev => {
            if (!prev.has(targetTab.id)) return prev;
            const next = new Set(prev);
            next.delete(targetTab.id);
            return next;
        });
        setSession({
            ...current,
            activeTabId: targetTab.id,
            tabs: renumbered,
        });
        refocusPaneAfterFrame(paneId);

        try {
            await flushPendingSyncBeforeMutation();
            const updated = await callAPI(terminalSessionsApi.movePane({
                sessionId: current.id,
                paneId,
                targetTabId,
            }));
            setSession(updated);
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not move pane to tab");
            void loadSessionById(current.id);
        }
    }, [flushPendingSyncBeforeMutation, loadSessionById, refocusPaneAfterFrame, refreshSessionsList]);

    const handleMovePaneToNewTab = useCallback(async (paneId: string, insertIndex: number) => {
        const current = sessionRef.current;
        if (!current) return;
        const sourceTabIdx = current.tabs.findIndex(t => t.panes.some(p => p.id === paneId));
        if (sourceTabIdx < 0) return;
        const sourceTab = current.tabs[sourceTabIdx];
        const pane = sourceTab.panes.find(p => p.id === paneId);
        if (!pane) return;

        if (sourceTab.panes.length <= 1) {
            const others = current.tabs.map(t => t.id).filter(id => id !== sourceTab.id);
            const adjusted = insertIndex > sourceTabIdx ? insertIndex - 1 : insertIndex;
            const clamped = Math.max(0, Math.min(others.length, adjusted));
            others.splice(clamped, 0, sourceTab.id);
            handleReorderTabs(others);
            setMaximizedPaneId(null);
            refocusPaneAfterFrame(paneId);
            return;
        }

        const remainingSourcePanes = sourceTab.panes.filter(p => p.id !== paneId);
        const tempTabId = `tab_pending_${Date.now()}`;
        const clampedInsert = Math.max(0, Math.min(current.tabs.length, insertIndex));
        const newTab: TerminalSessionTab = {
            id: tempTabId,
            title: `Tab ${current.tabs.length + 1}`,
            titlePinned: false,
            position: clampedInsert,
            activePaneId: paneId,
            layout: {kind: "pane", paneId},
            panes: [{...pane, tabId: tempTabId}],
        };

        const updatedExisting = current.tabs.map(tab => {
            if (tab.id !== sourceTab.id) return tab;
            const nextSourceLayout = removePaneFromLayout(tab.layout, paneId) ?? {
                kind: "pane",
                paneId: remainingSourcePanes[0].id,
            };
            const nextSourceActive = tab.activePaneId === paneId || !tab.activePaneId
                ? remainingSourcePanes[0].id
                : tab.activePaneId;
            return {
                ...tab,
                panes: remainingSourcePanes,
                layout: nextSourceLayout,
                activePaneId: nextSourceActive,
            };
        });
        updatedExisting.splice(clampedInsert, 0, newTab);
        const renumbered = updatedExisting.map((t, position) => ({...t, position}));

        setMaximizedPaneId(null);
        setSearchPaneId(null);
        setSession({
            ...current,
            activeTabId: tempTabId,
            tabs: renumbered,
        });
        refocusPaneAfterFrame(paneId);

        try {
            await flushPendingSyncBeforeMutation();
            const updated = await callAPI(terminalSessionsApi.movePane({
                sessionId: current.id,
                paneId,
                newTabIndex: clampedInsert,
            }));
            setSession(updated);
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not move pane to new tab");
            void loadSessionById(current.id);
        }
    }, [flushPendingSyncBeforeMutation, handleReorderTabs, loadSessionById, refocusPaneAfterFrame, refreshSessionsList]);

    const resolvePaneDropTarget = useCallback((clientX: number, clientY: number, drag: ActivePaneDrag): PaneDropTarget | null => {
        const current = sessionRef.current;
        if (!current) return null;

        const sourceTabIdx = current.tabs.findIndex(t => t.id === drag.sourceTabId);
        const sourceTab = sourceTabIdx >= 0 ? current.tabs[sourceTabIdx] : null;
        const sourceIsSinglePane = (sourceTab?.panes.length ?? 0) <= 1;
        const isNoopNewTab = (insertIndex: number) =>
            sourceIsSinglePane &&
            sourceTabIdx >= 0 &&
            (insertIndex === sourceTabIdx || insertIndex === sourceTabIdx + 1);

        const verticalTabs = verticalTabsRef.current;
        if (verticalTabs) {
            const vRect = verticalTabs.getBoundingClientRect();
            if (
                clientX >= vRect.left - 12 &&
                clientX <= vRect.right + 12 &&
                clientY >= vRect.top - 10 &&
                clientY <= vRect.bottom + 36
            ) {
                const skeletonEl = verticalTabs.querySelector<HTMLElement>(".tab-strip-skeleton");
                if (skeletonEl && drag.target?.kind === "new-tab") {
                    const skelRect = skeletonEl.getBoundingClientRect();
                    if (clientY >= skelRect.top - 6 && clientY <= skelRect.bottom + 6) {
                        return drag.target;
                    }
                }

                const tabElements = Array.from(verticalTabs.querySelectorAll<HTMLElement>("[data-tab-id]"));
                const tabRects = tabElements
                    .map(el => {
                        const id = el.dataset.tabId ?? "";
                        const index = current.tabs.findIndex(t => t.id === id);
                        return {id, index, rect: el.getBoundingClientRect()};
                    })
                    .filter(entry => entry.index >= 0)
                    .sort((a, b) => a.index - b.index);

                for (const entry of tabRects) {
                    if (clientY >= entry.rect.top && clientY <= entry.rect.bottom) {
                        const ry = (clientY - entry.rect.top) / Math.max(1, entry.rect.height);
                        if (ry < 0.15) {
                            return isNoopNewTab(entry.index) ? null : {kind: "new-tab", insertIndex: entry.index};
                        }
                        if (ry > 0.85) {
                            return isNoopNewTab(entry.index + 1) ? null : {kind: "new-tab", insertIndex: entry.index + 1};
                        }
                        if (entry.id !== drag.sourceTabId) {
                            return {kind: "tab", tabId: entry.id};
                        }
                        return null;
                    }
                }

                if (tabRects.length > 0) {
                    if (clientY < tabRects[0].rect.top) {
                        return isNoopNewTab(0) ? null : {kind: "new-tab", insertIndex: 0};
                    }
                    for (let i = 0; i < tabRects.length - 1; i++) {
                        if (clientY > tabRects[i].rect.bottom && clientY < tabRects[i + 1].rect.top) {
                            const insertIndex = tabRects[i].index + 1;
                            return isNoopNewTab(insertIndex) ? null : {kind: "new-tab", insertIndex};
                        }
                    }
                    if (clientY > tabRects[tabRects.length - 1].rect.bottom) {
                        return isNoopNewTab(current.tabs.length) ? null : {kind: "new-tab", insertIndex: current.tabs.length};
                    }
                }
                return null;
            }
        }

        const strip = tabStripRef.current;
        const region = tabsRegionRef.current;
        if (strip) {
            const stripRect = strip.getBoundingClientRect();
            const regionRect = region?.getBoundingClientRect() ?? stripRect;
            const newTabWrapRect = newTabMenuRef.current?.getBoundingClientRect();
            const maxTabDropX = newTabWrapRect ? newTabWrapRect.right : stripRect.right;

            if (
                clientY >= regionRect.top - 10 &&
                clientY <= regionRect.bottom + 10 &&
                clientX >= stripRect.left - 8 &&
                clientX <= maxTabDropX
            ) {
                if (strip.scrollWidth > strip.clientWidth) {
                    const edgeSize = 36;
                    if (clientX < stripRect.left + edgeSize) {
                        strip.scrollLeft -= Math.max(1, Math.ceil((stripRect.left + edgeSize - clientX) / 4));
                    } else if (clientX > stripRect.right - edgeSize) {
                        strip.scrollLeft += Math.max(1, Math.ceil((clientX - stripRect.right + edgeSize) / 4));
                    }
                }

                const skeletonEl = strip.querySelector<HTMLElement>(".tab-strip-skeleton");
                if (skeletonEl && drag.target?.kind === "new-tab") {
                    const skelRect = skeletonEl.getBoundingClientRect();
                    if (clientX >= skelRect.left - 8 && clientX <= skelRect.right + 8) {
                        return drag.target;
                    }
                }

                const tabElements = Array.from(strip.querySelectorAll<HTMLElement>("[data-tab-id]"));
                const tabRects = tabElements
                    .map(el => {
                        const id = el.dataset.tabId ?? "";
                        const index = current.tabs.findIndex(t => t.id === id);
                        return {id, index, rect: el.getBoundingClientRect()};
                    })
                    .filter(entry => entry.index >= 0)
                    .sort((a, b) => a.index - b.index);

                for (const entry of tabRects) {
                    if (clientX >= entry.rect.left && clientX <= entry.rect.right) {
                        const rx = (clientX - entry.rect.left) / Math.max(1, entry.rect.width);
                        if (rx < 0.1) {
                            const insertIndex = entry.index;
                            return isNoopNewTab(insertIndex) ? null : {kind: "new-tab", insertIndex};
                        }
                        if (rx > 0.9) {
                            const insertIndex = entry.index + 1;
                            return isNoopNewTab(insertIndex) ? null : {kind: "new-tab", insertIndex};
                        }
                        if (entry.id !== drag.sourceTabId) {
                            return {kind: "tab", tabId: entry.id};
                        }
                        return null;
                    }
                }

                if (tabRects.length > 0) {
                    if (clientX < tabRects[0].rect.left) {
                        return isNoopNewTab(0) ? null : {kind: "new-tab", insertIndex: 0};
                    }
                    for (let i = 0; i < tabRects.length - 1; i++) {
                        if (clientX > tabRects[i].rect.right && clientX < tabRects[i + 1].rect.left) {
                            const insertIndex = tabRects[i].index + 1;
                            return isNoopNewTab(insertIndex) ? null : {kind: "new-tab", insertIndex};
                        }
                    }
                    if (clientX > tabRects[tabRects.length - 1].rect.right) {
                        const insertIndex = current.tabs.length;
                        return isNoopNewTab(insertIndex) ? null : {kind: "new-tab", insertIndex};
                    }
                }

                return null;
            }
        }

        if (maximizedPaneIdRef.current !== null) return null;

        const canvas = canvasRef.current;
        if (!canvas) return null;
        const canvasRect = canvas.getBoundingClientRect();
        if (
            clientX < canvasRect.left ||
            clientX > canvasRect.right ||
            clientY < canvasRect.top ||
            clientY > canvasRect.bottom
        ) {
            return null;
        }

        const paneSlots = canvas.querySelectorAll<HTMLElement>("[data-pane-id][data-active-tab-pane='true']");
        for (const slot of Array.from(paneSlots)) {
            const targetPaneId = slot.dataset.paneId;
            if (!targetPaneId || targetPaneId === drag.paneId) continue;
            const rect = slot.getBoundingClientRect();
            if (
                clientX < rect.left ||
                clientX > rect.right ||
                clientY < rect.top ||
                clientY > rect.bottom
            ) {
                continue;
            }

            const rx = (clientX - rect.left) / Math.max(1, rect.width);
            const ry = (clientY - rect.top) / Math.max(1, rect.height);
            const isLeft = rx < 0.25;
            const isRight = rx > 0.75;
            const isTop = ry < 0.25;
            const isBottom = ry > 0.75;
            const hx = isLeft ? rx : isRight ? 1 - rx : Infinity;
            const vy = isTop ? ry : isBottom ? 1 - ry : Infinity;

            let placement: PaneDropPlacement;
            if (hx === Infinity && vy === Infinity) {
                placement = "swap";
            } else if (hx <= vy) {
                placement = isLeft ? "left" : "right";
            } else {
                placement = isTop ? "top" : "bottom";
            }

            const baseLeft = rect.left - canvasRect.left;
            const baseTop = rect.top - canvasRect.top;
            const w = rect.width;
            const h = rect.height;
            const halfGap = 4;
            let previewRect = {left: baseLeft, top: baseTop, width: w, height: h};
            if (placement === "left") {
                previewRect = {left: baseLeft, top: baseTop, width: Math.max(24, w / 2 - halfGap), height: h};
            } else if (placement === "right") {
                const width = Math.max(24, w / 2 - halfGap);
                previewRect = {left: baseLeft + w - width, top: baseTop, width, height: h};
            } else if (placement === "top") {
                previewRect = {left: baseLeft, top: baseTop, width: w, height: Math.max(24, h / 2 - halfGap)};
            } else if (placement === "bottom") {
                const height = Math.max(24, h / 2 - halfGap);
                previewRect = {left: baseLeft, top: baseTop + h - height, width: w, height};
            }

            return {
                kind: "pane",
                paneId: targetPaneId,
                placement,
                rect: previewRect,
            };
        }

        return null;
    }, []);

    const commitPaneDrop = useCallback((drag: ActivePaneDrag) => {
        const target = drag.target;
        const current = sessionRef.current;
        if (!target || !current) return;

        if (target.kind === "pane") {
            const tab = current.tabs.find(t => t.id === drag.sourceTabId);
            if (!tab) return;
            const nextLayout = target.placement === "swap"
                ? swapPanesInLayout(tab.layout, drag.paneId, target.paneId)
                : movePaneWithinLayout(tab.layout, drag.paneId, target.paneId, target.placement);
            if (!nextLayout) return;
            setSession({
                ...current,
                tabs: current.tabs.map(t => t.id === tab.id ? {...t, layout: nextLayout, activePaneId: drag.paneId} : t),
            });
            scheduleSync({
                tabs: [{id: tab.id, layout: nextLayout, activePaneId: drag.paneId}],
            });
            refocusPaneAfterFrame(drag.paneId);
            return;
        }

        if (target.kind === "tab") {
            void handleMovePaneToTab(drag.paneId, target.tabId);
            return;
        }

        if (target.kind === "new-tab") {
            void handleMovePaneToNewTab(drag.paneId, target.insertIndex);
        }
    }, [handleMovePaneToNewTab, handleMovePaneToTab, refocusPaneAfterFrame, scheduleSync]);

    const clearPaneDrag = useCallback(() => {
        paneDragRef.current = null;
        setPaneDrag(null);
    }, []);

    const handleStartPaneDrag = useCallback((paneId: string, event: React.PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || paneDragRef.current) return;
        const current = sessionRef.current;
        if (!current) return;
        const sourceTab = current.tabs.find(t => t.panes.some(p => p.id === paneId));
        const pane = sourceTab?.panes.find(p => p.id === paneId);
        if (!sourceTab || !pane) return;

        const procMeta = procMetaByPaneRef.current[paneId];
        const oscTitle = oscTitleByPaneRef.current[paneId];
        const runtimeInfo = runtimeByPaneRef.current[paneId];
        const resolved = resolvePaneDisplayTitle(pane, procMeta, oscTitle);
        const pillTitle = resolved.title || pane.title;

        paneDragRef.current = {
            paneId,
            sourceTabId: sourceTab.id,
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            clientX: event.clientX,
            clientY: event.clientY,
            started: false,
            title: pillTitle,
            command: procMeta?.command,
            hasWarning: Boolean(runtimeInfo?.fallbackShell && runtimeInfo?.warning),
            target: null,
        };
    }, []);

    useEffect(() => {
        const positionPill = (clientX: number, clientY: number) => {
            const pill = dragPillRef.current;
            if (!pill) return;
            const x = Math.min(clientX + 12, Math.max(8, window.innerWidth - 230));
            const y = Math.min(clientY + 10, Math.max(8, window.innerHeight - 36));
            pill.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        };

        const onPointerMove = (e: PointerEvent) => {
            const drag = paneDragRef.current;
            if (!drag || e.pointerId !== drag.pointerId) return;

            if (!drag.started) {
                const dx = e.clientX - drag.startX;
                const dy = e.clientY - drag.startY;
                if (Math.hypot(dx, dy) < PANE_DRAG_THRESHOLD_PX) return;
                e.preventDefault();
                const target = resolvePaneDropTarget(e.clientX, e.clientY, drag);
                const startedDrag: ActivePaneDrag = {
                    ...drag,
                    started: true,
                    clientX: e.clientX,
                    clientY: e.clientY,
                    target,
                };
                paneDragRef.current = startedDrag;
                setPaneDrag(startedDrag);
                return;
            }

            e.preventDefault();
            drag.clientX = e.clientX;
            drag.clientY = e.clientY;
            positionPill(e.clientX, e.clientY);

            const nextTarget = resolvePaneDropTarget(e.clientX, e.clientY, drag);
            if (!samePaneDropTarget(drag.target, nextTarget)) {
                const updated: ActivePaneDrag = {
                    ...drag,
                    target: nextTarget,
                };
                paneDragRef.current = updated;
                setPaneDrag(updated);
            }
        };

        const onPointerUp = (e: PointerEvent) => {
            const drag = paneDragRef.current;
            if (!drag || e.pointerId !== drag.pointerId) return;
            const wasStarted = drag.started;
            const finalDrag = wasStarted
                ? {...drag, target: resolvePaneDropTarget(e.clientX, e.clientY, drag)}
                : drag;
            clearPaneDrag();
            if (wasStarted) {
                commitPaneDrop(finalDrag);
            }
        };

        const onPointerCancel = (e: PointerEvent) => {
            if (paneDragRef.current?.pointerId === e.pointerId) {
                clearPaneDrag();
            }
        };

        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape" && paneDragRef.current?.started) {
                e.preventDefault();
                e.stopPropagation();
                clearPaneDrag();
            }
        };

        const onBlur = () => {
            if (paneDragRef.current) clearPaneDrag();
        };

        window.addEventListener("pointermove", onPointerMove, true);
        window.addEventListener("pointerup", onPointerUp, true);
        window.addEventListener("pointercancel", onPointerCancel, true);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("pointermove", onPointerMove, true);
            window.removeEventListener("pointerup", onPointerUp, true);
            window.removeEventListener("pointercancel", onPointerCancel, true);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("blur", onBlur);
        };
    }, [clearPaneDrag, commitPaneDrop, resolvePaneDropTarget]);

    const handleCloseTabCallback = useCallback((tabId: string) => {
        void handleCloseTab(tabId);
    }, [handleCloseTab]);

    const handleCreateSessionCallback = useCallback((jobId: string, rank?: number) => {
        void handleCreateSession(jobId, rank);
    }, [handleCreateSession]);

    const handleShutdownSessionCallback = useCallback((sessionId: string) => {
        void handleShutdownSession(sessionId);
    }, [handleShutdownSession]);

    const handleRefreshSessionsCallback = useCallback(() => {
        void refreshSessionsList();
    }, [refreshSessionsList]);

    const handleShortcutEvent = useCallback((event: KeyboardEvent): boolean => {
        if (event.type !== "keydown") return false;
        if (event.defaultPrevented) return false;
        if (event.getModifierState("AltGraph")) return false;
        if (settingsOpenRef.current) return false;

        const bindings = resolveTerminalShortcuts(terminalSettingsRef.current, isLikelyMac);
        const action = matchTerminalShortcutAction(event, bindings);
        if (!action) {
            if (!shortcutsOpenRef.current && !switcherOpenRef.current && isTabJumpModifierHeld(event)) {
                const digit = parseTabJumpDigit(event.code);
                if (digit !== null) {
                    const current = sessionRef.current;
                    if (current && current.tabs.length > 0) {
                        event.preventDefault();
                        event.stopPropagation();
                        const targetIndex = digit === 9 ? current.tabs.length - 1 : digit - 1;
                        if (targetIndex >= 0 && targetIndex < current.tabs.length) {
                            handleSelectTab(current.tabs[targetIndex].id);
                        }
                        return true;
                    }
                }
            }
            return false;
        }

        if (action === "showShortcuts") {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) {
                setShortcutsOpen(prev => !prev);
            }
            return true;
        }

        if (shortcutsOpenRef.current) return false;

        if (action === "openSettings") {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) {
                setSettingsInitialTab("themes");
                setSettingsOpen(prev => !prev);
            }
            return true;
        }

        const current = sessionRef.current;
        const tab = current ? (current.tabs.find(t => t.id === current.activeTabId) ?? current.tabs[0] ?? null) : null;
        const focusedId = tab ? (tab.activePaneId && tab.panes.some(p => p.id === tab.activePaneId) ? tab.activePaneId : tab.panes[0]?.id ?? null) : null;

        switch (action) {
            case "sessionSwitcher":
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) {
                    setSwitcherOpen(prev => !prev);
                }
                return true;

            case "newTab":
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) {
                    void handleCreateTab();
                }
                return true;

            case "prevTab":
            case "nextTab":
                if (current && current.tabs.length > 1 && tab) {
                    event.preventDefault();
                    event.stopPropagation();
                    const idx = current.tabs.findIndex(t => t.id === tab.id);
                    const delta = action === "prevTab" ? -1 : 1;
                    const nextIdx = (idx + delta + current.tabs.length) % current.tabs.length;
                    handleSelectTab(current.tabs[nextIdx].id);
                    return true;
                }
                return false;

            case "closeTab":
                if (tab) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) void handleCloseTab(tab.id);
                    return true;
                }
                return false;

            case "renameTab":
                if (tab) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) handleRenameTab(tab.id);
                    return true;
                }
                return false;

            case "closePane":
                if (focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) void handleClosePane(focusedId);
                    return true;
                }
                return false;

            case "renamePane":
                if (focusedId && tab) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) {
                        const pane = tab.panes.find(p => p.id === focusedId);
                        if (pane) {
                            const next = window.prompt("Rename pane (leave empty to reset)", pane.titlePinned ? pane.title : "");
                            if (next !== null) handleRenamePane(pane.id, next);
                        }
                    }
                    return true;
                }
                return false;

            case "toggleMaximize":
                if (focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) {
                        setMaximizedPaneId(prev => prev === focusedId ? null : focusedId);
                    }
                    return true;
                }
                return false;

            case "search":
                if (focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) setSearchPaneId(focusedId);
                    return true;
                }
                return false;

            case "splitLeft":
            case "splitRight":
            case "splitUp":
            case "splitDown":
                if (focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (!event.repeat) {
                        const splitDir: TerminalSessionSplitDirection =
                            action === "splitLeft" || action === "splitRight" ? "horizontal" : "vertical";
                        const placeFirst = action === "splitLeft" || action === "splitUp";
                        void handleSplitPane(focusedId, splitDir, undefined, placeFirst);
                    }
                    return true;
                }
                return false;

            case "focusLeft":
            case "focusRight":
            case "focusUp":
            case "focusDown":
                if (tab && focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    const dir: PaneMoveDirection =
                        action === "focusLeft" ? "left" :
                        action === "focusRight" ? "right" :
                        action === "focusUp" ? "up" : "down";
                    const neighbor = findNeighborPaneId(tab.layout, focusedId, dir);
                    if (neighbor) {
                        setMaximizedPaneId(null);
                        handleFocusPane(neighbor);
                        paneHandlesRef.current.get(neighbor)?.focus();
                    }
                    return true;
                }
                return false;

            case "resizeLeft":
            case "resizeRight":
            case "resizeUp":
            case "resizeDown":
                if (tab && focusedId) {
                    event.preventDefault();
                    event.stopPropagation();
                    const dir: PaneMoveDirection =
                        action === "resizeLeft" ? "left" :
                        action === "resizeRight" ? "right" :
                        action === "resizeUp" ? "up" : "down";
                    const resized = resizePaneByDirection(tab.layout, focusedId, dir, 0.05);
                    if (resized) handleUpdateLayout(tab.id, resized);
                    return true;
                }
                return false;

            case "fontZoomIn":
            case "fontZoomOut":
            case "fontZoomReset": {
                const focusedHandle = focusedId ? paneHandlesRef.current.get(focusedId) : undefined;
                if (focusedHandle) {
                    event.preventDefault();
                    event.stopPropagation();
                    if (action === "fontZoomIn") {
                        focusedHandle.setFontSize(focusedHandle.getFontSize() + 1);
                    } else if (action === "fontZoomOut") {
                        focusedHandle.setFontSize(focusedHandle.getFontSize() - 1);
                    } else {
                        focusedHandle.setFontSize(terminalSettingsRef.current.fontSize);
                    }
                    return true;
                }
                return false;
            }
        }
    }, [
        handleClosePane,
        handleCloseTab,
        handleCreateTab,
        handleFocusPane,
        handleRenamePane,
        handleRenameTab,
        handleSelectTab,
        handleSplitPane,
        handleUpdateLayout,
    ]);

    useEffect(() => {
        if (settingsOpen || shortcutsOpen || switcherOpen) {
            setTabJumpHintActive(false);
        }
    }, [settingsOpen, shortcutsOpen, switcherOpen]);

    useEffect(() => {
        const listener = (event: KeyboardEvent) => {
            if (event.defaultPrevented) return;
            const target = event.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
                if (!target.closest(".pane-terminal")) return;
            }
            if (!settingsOpenRef.current && !shortcutsOpenRef.current && !switcherOpenRef.current) {
                const held = !event.getModifierState("AltGraph") && isTabJumpModifierHeld(event);
                setTabJumpHintActive(prev => prev === held ? prev : held);
            }
            handleShortcutEvent(event);
        };
        const onKeyUp = (event: KeyboardEvent) => {
            const held = !event.getModifierState("AltGraph") && isTabJumpModifierHeld(event);
            setTabJumpHintActive(prev => prev === held ? prev : held);
        };
        const clearJumpHint = () => setTabJumpHintActive(false);
        const onVisibilityChange = () => {
            if (document.hidden) setTabJumpHintActive(false);
        };
        window.addEventListener("keydown", listener, true);
        window.addEventListener("keyup", onKeyUp, true);
        window.addEventListener("blur", clearJumpHint);
        document.addEventListener("visibilitychange", onVisibilityChange);
        return () => {
            window.removeEventListener("keydown", listener, true);
            window.removeEventListener("keyup", onKeyUp, true);
            window.removeEventListener("blur", clearJumpHint);
            document.removeEventListener("visibilitychange", onVisibilityChange);
        };
    }, [handleShortcutEvent]);

    useEffect(() => {
        if (!newTabRankMenuOpen) return;
        const onPointerDown = (event: MouseEvent) => {
            if (!newTabMenuRef.current?.contains(event.target as Node)) {
                setNewTabRankMenuOpen(false);
            }
        };
        window.addEventListener("mousedown", onPointerDown);
        return () => window.removeEventListener("mousedown", onPointerDown);
    }, [newTabRankMenuOpen]);

    const openTabContextMenu = useCallback((tabId: string, position: {x: number; y: number}) => {
        const current = sessionRef.current;
        if (!current) return;
        const idx = current.tabs.findIndex(t => t.id === tabId);
        if (idx < 0) return;

        const ops: Operation<void>[] = [
            {
                text: "Rename tab",
                enabled: () => true,
                onClick: () => handleRenameTab(tabId),
            },
            {
                text: "Close tab",
                enabled: () => true,
                onClick: () => void handleCloseTab(tabId),
            },
            {
                text: "Close others",
                enabled: () => current.tabs.length > 1,
                onClick: () => {
                    for (const tab of current.tabs) {
                        if (tab.id !== tabId) void handleCloseTab(tab.id);
                    }
                },
            },
            {
                text: "Close to the right",
                enabled: () => idx < current.tabs.length - 1,
                onClick: () => {
                    for (let i = current.tabs.length - 1; i > idx; i--) {
                        void handleCloseTab(current.tabs[i].id);
                    }
                },
            },
        ];

        setTabMenuOps(ops);
        pendingMenuPosRef.current = position;
    }, [handleCloseTab, handleRenameTab]);

    useEffect(() => {
        const pos = pendingMenuPosRef.current;
        if (!pos) return;
        pendingMenuPosRef.current = null;
        openTabMenuRef.current(pos.x, pos.y);
    }, [tabMenuOps]);

    const hasMultiNode = (session?.replicas ?? 1) > 1;
    const resolvedShortcuts = useMemo(
        () => resolveTerminalShortcuts(terminalSettings, isLikelyMac),
        [terminalSettings],
    );
    const shortcutHint = (id: keyof typeof resolvedShortcuts) =>
        formatKeyComboString(resolvedShortcuts[id][0] ?? resolvedShortcuts[id][1], isLikelyMac);

    const closeTabHint = shortcutHint("closeTab");
    const newTabHint = shortcutHint("newTab");
    const helpHint = shortcutHint("showShortcuts");
    const settingsHint = shortcutHint("openSettings");

    const tabStripItems = useMemo(() => {
        if (!session) return [];
        const totalTabs = session.tabs.length;
        return session.tabs.map((tab, index) => {
            const tabActivePane = (tab.activePaneId ? tab.panes.find(p => p.id === tab.activePaneId) : undefined)
                ?? tab.panes[0]
                ?? null;
            const tabActivePaneId = tabActivePane?.id ?? null;
            const paneEntries = tab.panes.map(pane => ({
                id: pane.id,
                command: procMetaByPane[pane.id]?.command,
            }));

            let titleNode: React.ReactNode;
            let plainTitle: string;

            if (tab.titlePinned && tab.title.trim()) {
                plainTitle = tab.title.trim();
                titleNode = plainTitle;
            } else if (tabActivePane) {
                const resolved = resolvePaneDisplayTitle(
                    tabActivePane,
                    procMetaByPane[tabActivePane.id],
                    oscTitleByPane[tabActivePane.id],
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

            const jumpNumber = index < 8
                ? index + 1
                : index === totalTabs - 1
                    ? 9
                    : null;

            const jumpLabel = tabJumpHintActive && jumpNumber !== null
                ? createKeyboardShortcut(String(jumpNumber), ["ctrl", "alt"], true)
                : null;

            return {
                id: tab.id,
                title: titleNode,
                tooltip: plainTitle,
                icon: <TabProcessIconCluster
                    panes={paneEntries}
                    activePaneId={tabActivePaneId}
                    hasActivity={activityTabIds.has(tab.id)}
                />,
                trailing: jumpLabel ? (
                    <span className={`${ShortcutClass} tab-jump-keycap`} aria-hidden="true">{jumpLabel}</span>
                ) : undefined,
                closeLabel: `Close ${plainTitle}`,
                closeTooltip: closeTabHint ? `Close tab (${closeTabHint})` : "Close tab",
            };
        });
    }, [session?.tabs, activityTabIds, closeTabHint, oscTitleByPane, procMetaByPane, tabJumpHintActive]);

    const handleSwitcherOpenChange = useCallback((nextOpen: boolean) => {
        setSwitcherOpen(nextOpen);
        if (!nextOpen) {
            window.requestAnimationFrame(() => {
                if (activePaneId) {
                    paneHandlesRef.current.get(activePaneId)?.focus();
                }
            });
        }
    }, [activePaneId]);

    const handleCloseShortcuts = useCallback(() => {
        setShortcutsOpen(false);
        window.requestAnimationFrame(() => {
            if (activePaneId) {
                paneHandlesRef.current.get(activePaneId)?.focus();
            }
        });
    }, [activePaneId]);

    const handleOpenSettings = useCallback((tab: SettingsTabId = "themes") => {
        setSettingsInitialTab(tab);
        setSettingsOpen(true);
    }, []);

    const handleCloseSettings = useCallback(() => {
        setSettingsOpen(false);
        window.requestAnimationFrame(() => {
            if (activePaneId) {
                paneHandlesRef.current.get(activePaneId)?.focus();
            }
        });
    }, [activePaneId]);

    const handleResizeSidebarWidth = useCallback((nextWidth: number) => {
        updateTerminalSettings({sidebarWidth: nextWidth});
    }, []);

    const geometryByTabId = useMemo(() => {
        const map = new Map<string, LayoutGeometry>();
        for (const tab of session?.tabs ?? []) {
            map.set(tab.id, computeLayoutGeometry(tab.layout, 8));
        }
        return map;
    }, [session?.tabs]);

    const stablePaneEntries = useMemo(() => {
        if (!session) return [];
        const entries: Array<{tab: TerminalSessionTab; pane: TerminalSessionPane}> = [];
        for (const tab of session.tabs) {
            for (const pane of tab.panes) {
                entries.push({tab, pane});
            }
        }
        entries.sort((a, b) => a.pane.createdAt - b.pane.createdAt || a.pane.id.localeCompare(b.pane.id));
        return entries;
    }, [session]);

    const startGutterDrag = useCallback((
        event: React.PointerEvent<HTMLDivElement>,
        tabId: string,
        path: Array<"first" | "second">,
        direction: TerminalSessionSplitDirection,
        parentBox: LayoutBoxExpr,
    ) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const isHorizontal = direction !== "vertical";
        const parentLeft = rect.left + axisExprToPx(parentBox.left, rect.width);
        const parentTop = rect.top + axisExprToPx(parentBox.top, rect.height);
        const parentWidth = Math.max(1, axisExprToPx(parentBox.width, rect.width));
        const parentHeight = Math.max(1, axisExprToPx(parentBox.height, rect.height));

        const onMove = (moveEvent: PointerEvent) => {
            const raw = isHorizontal
                ? (moveEvent.clientX - parentLeft) / parentWidth
                : (moveEvent.clientY - parentTop) / parentHeight;
            handleChangeRatio(tabId, path, clampSplitRatio(raw));
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
    }, [handleChangeRatio]);

    const isDraggingPane = Boolean(paneDrag?.started);
    const tabStripDropTarget: TabStripDropTarget | null = isDraggingPane && paneDrag?.target
        ? paneDrag.target.kind === "tab"
            ? {kind: "tab", tabId: paneDrag.target.tabId}
            : paneDrag.target.kind === "new-tab"
                ? {kind: "new-tab", insertIndex: paneDrag.target.insertIndex}
                : null
        : null;
    const paneDropOverlay = isDraggingPane && paneDrag?.target?.kind === "pane"
        ? paneDrag.target
        : null;

    const activeTabGeometry = activeTab ? geometryByTabId.get(activeTab.id) : undefined;
    const activeTabMaximizedPaneId = activeTab && maximizedPaneId !== null && activeTab.panes.some(p => p.id === maximizedPaneId)
        ? maximizedPaneId
        : null;

    const dragPillInitialX = paneDrag ? Math.min(paneDrag.clientX + 12, Math.max(8, window.innerWidth - 230)) : 0;
    const dragPillInitialY = paneDrag ? Math.min(paneDrag.clientY + 10, Math.max(8, window.innerHeight - 36)) : 0;

    const placement = terminalSettings.tabStripPlacement;
    const isVerticalPlacement = placement === "left" || placement === "right";
    const helpTooltip = helpHint ? `Keyboard shortcuts (${helpHint})` : "Keyboard shortcuts";
    const settingsTooltip = settingsHint ? `Terminal settings (${settingsHint})` : "Terminal settings";
    const newTabTooltip = newTabHint ? `New tab (${newTabHint})` : "New tab";

    const horizontalBar = (
        <div className="top-bar">
            <TerminalSessionSwitcher
                open={switcherOpen}
                onOpenChange={handleSwitcherOpenChange}
                activeSession={session}
                sessions={sessions}
                onSelectSession={handleSelectSession}
                onCreateSession={handleCreateSessionCallback}
                onRenameSession={handleRenameSession}
                onShutdownSession={handleShutdownSessionCallback}
                onRefreshSessions={handleRefreshSessionsCallback}
            />

            <div className="tabs-region" ref={tabsRegionRef}>
                {session ? <TabStrip
                    items={tabStripItems}
                    activeId={activeTab?.id}
                    autoSize={false}
                    disableShortcuts
                    dropTarget={tabStripDropTarget}
                    stripRef={tabStripRef}
                    onActivate={handleSelectTab}
                    onClose={handleCloseTabCallback}
                    onContextMenu={openTabContextMenu}
                    onReorder={handleReorderTabs}
                /> : <div className="tabs-placeholder" />}

                <IconButton
                    tooltip={helpTooltip}
                    icon="heroQuestionMarkCircle"
                    onClick={() => setShortcutsOpen(true)}
                />

                <IconButton
                    tooltip={settingsTooltip}
                    icon="heroCog6Tooth"
                    onClick={() => handleOpenSettings("themes")}
                />

                {session ? <div className="new-tab-wrap" ref={newTabMenuRef}>
                    <IconButton
                        tooltip={newTabTooltip}
                        icon="heroPlus"
                        ariaExpanded={hasMultiNode ? newTabRankMenuOpen : undefined}
                        onClick={() => {
                            if (hasMultiNode) {
                                setNewTabRankMenuOpen(prev => !prev);
                            } else {
                                void handleCreateTab(0);
                            }
                        }}
                    />
                    {newTabRankMenuOpen ? <div className="new-tab-rank-menu">
                        <div className="rank-menu-title">New tab on node</div>
                        {Array.from({length: session.replicas}, (_, r) => <button
                            key={r}
                            type="button"
                            className="rank-menu-item"
                            onClick={() => {
                                setNewTabRankMenuOpen(false);
                                void handleCreateTab(r);
                            }}
                        >
                            <Icon name="heroServer" size={13} />
                            <span>Node {r + 1}</span>
                        </button>)}
                    </div> : null}
                </div> : null}
            </div>
        </div>
    );

    const canvasSection = (
        <div className="workspace-main">
            {connectionState === "replaced" || connectionState === "disconnected" ? <div className="connection-bar">
                <Icon name="heroExclamationTriangle" size={15} />
                <span>{connectionNotice || "Terminal connection disconnected."}</span>
                <Button type="button" color="linkColor" textColor="fixedWhite" height="25px" onClick={() => setWsReconnectNonce(n => n + 1)}>
                    Reconnect here
                </Button>
            </div> : null}

            <div className="canvas-area" ref={canvasRef}>
                {loading ? (
                    <div className="empty-state">Loading terminal workspace...</div>
                ) : !session ? (
                    <div className="empty-state">
                        <Icon name="heroCommandLine" size={32} />
                        <h3>No active terminal sessions</h3>
                        <p>Create a persistent terminal session on any running job, or click Open terminal from a job page.</p>
                        <Button type="button" color="linkColor" textColor="fixedWhite" onClick={() => setSwitcherOpen(true)}>
                            <Icon name="heroPlus" size={14} />
                            <span>New session</span>
                        </Button>
                    </div>
                ) : (
                    <>
                        {stablePaneEntries.map(({tab, pane}) => {
                            const isActiveTab = tab.id === activeTab?.id;
                            const geometry = geometryByTabId.get(tab.id);
                            const tabActivePaneId = tab.activePaneId && tab.panes.some(p => p.id === tab.activePaneId)
                                ? tab.activePaneId
                                : tab.panes[0]?.id ?? null;
                            const tabMaximizedPaneId = isActiveTab ? activeTabMaximizedPaneId : null;
                            const isMaxTarget = tabMaximizedPaneId === pane.id;
                            const hiddenByMaximize = tabMaximizedPaneId !== null && !isMaxTarget;
                            const box = geometry?.paneBoxes.get(pane.id);
                            if (!box && !isMaxTarget) return null;

                            const slotStyle: React.CSSProperties = !isActiveTab
                                ? {...boxStyle(box!), visibility: "hidden", pointerEvents: "none", zIndex: 0}
                                : isMaxTarget
                                    ? {left: 0, top: 0, width: "100%", height: "100%", zIndex: 5}
                                    : hiddenByMaximize
                                        ? {...boxStyle(box!), visibility: "hidden", pointerEvents: "none", zIndex: 0}
                                        : {...boxStyle(box!), zIndex: 1};

                            const resolvedTitle = resolvePaneDisplayTitle(pane, procMetaByPane[pane.id], oscTitleByPane[pane.id]);

                            return <div
                                key={pane.id}
                                className="pane-slot"
                                data-pane-id={pane.id}
                                data-active-tab-pane={isActiveTab && !hiddenByMaximize ? "true" : undefined}
                                style={slotStyle}
                            >
                                <TerminalPaneView
                                    pane={pane}
                                    command={procMetaByPane[pane.id]?.command}
                                    displayTitle={resolvedTitle.title}
                                    displayPath={resolvedTitle.path}
                                    replicas={session.replicas}
                                    isFocused={isMaxTarget || pane.id === tabActivePaneId}
                                    isMaximized={isMaxTarget}
                                    isVisible={isActiveTab && !hiddenByMaximize}
                                    isDraggingSource={isDraggingPane && paneDrag?.paneId === pane.id}
                                    searchOpen={isActiveTab && searchPaneId === pane.id}
                                    runtimeInfo={runtimeByPane[pane.id]}
                                    keyInterceptor={handleShortcutEvent}
                                    onFocus={handleFocusPane}
                                    onStartDrag={handleStartPaneDrag}
                                    onCloseSearch={handleCloseSearch}
                                    onRegisterHandle={handleRegisterHandle}
                                    onMeasured={handlePaneMeasured}
                                    onData={handlePaneData}
                                    onResize={handlePaneResize}
                                    onOscTitle={handlePaneOscTitle}
                                    onBell={handlePaneBell}
                                    onRenamePane={handleRenamePane}
                                    onSplitPane={handleSplitPaneCallback}
                                    onToggleMaximize={handleToggleMaximize}
                                    onClosePane={handleClosePaneCallback}
                                />
                            </div>;
                        })}

                        {activeTab && activeTabMaximizedPaneId === null && activeTabGeometry ? activeTabGeometry.gutters.map(gutter => <div
                            key={`${activeTab.id}:${gutter.key}`}
                            className="split-gutter-overlay"
                            style={boxStyle(gutter.gutterBox)}
                        >
                            <div
                                className="split-gutter"
                                data-direction={gutter.direction}
                                onPointerDown={e => startGutterDrag(e, activeTab.id, gutter.path, gutter.direction, gutter.parentBox)}
                                onDoubleClick={() => handleChangeRatio(activeTab.id, gutter.path, 0.5)}
                            />
                        </div>) : null}

                        {paneDropOverlay ? <div
                            className="pane-drop-overlay"
                            data-placement={paneDropOverlay.placement}
                            style={{
                                left: `${paneDropOverlay.rect.left}px`,
                                top: `${paneDropOverlay.rect.top}px`,
                                width: `${paneDropOverlay.rect.width}px`,
                                height: `${paneDropOverlay.rect.height}px`,
                            }}
                        /> : null}
                    </>
                )}
            </div>
        </div>
    );

    const themeIsLight = isHexColorLight(activeTheme.background);
    const workspaceThemeStyle = {
        backgroundColor: activeTheme.background,
        color: activeTheme.foreground,
        "--ws-bg": activeTheme.background,
        "--ws-fg": activeTheme.foreground,
        "--ws-fg-secondary": `color-mix(in srgb, ${activeTheme.foreground} 66%, ${activeTheme.background})`,
        "--ws-surface": `color-mix(in srgb, ${activeTheme.foreground} ${themeIsLight ? "4%" : "5%"}, ${activeTheme.background})`,
        "--ws-border": `color-mix(in srgb, ${activeTheme.foreground} ${themeIsLight ? "24%" : "26%"}, ${activeTheme.background})`,
        "--ws-border-hover": `color-mix(in srgb, ${activeTheme.foreground} ${themeIsLight ? "40%" : "42%"}, ${activeTheme.background})`,
        "--ws-hover": `color-mix(in srgb, ${activeTheme.foreground} ${themeIsLight ? "7%" : "9%"}, ${activeTheme.background})`,
        "--ws-active": `color-mix(in srgb, ${activeTheme.foreground} ${themeIsLight ? "12%" : "15%"}, ${activeTheme.background})`,
    } as React.CSSProperties;

    return <div
        ref={rootRef}
        className={WorkspaceClass}
        style={workspaceThemeStyle}
        data-terminal-workspace=""
        data-tab-placement={placement}
        data-theme-mode={themeIsLight ? "light" : "dark"}
        data-pane-dragging={isDraggingPane ? "true" : undefined}
    >
        {isVerticalPlacement ? (
            <>
                <VerticalTabSidebar
                    placement={placement}
                    width={terminalSettings.sidebarWidth}
                    onResizeWidth={handleResizeSidebarWidth}
                    activeSession={session}
                    sessions={sessions}
                    activeTabId={activeTab?.id}
                    activeTabItems={tabStripItems}
                    procMetaByPane={procMetaByPane}
                    oscTitleByPane={oscTitleByPane}
                    closeTabTooltip={closeTabHint ? `Close tab (${closeTabHint})` : "Close tab"}
                    switcherOpen={switcherOpen}
                    onSwitcherOpenChange={handleSwitcherOpenChange}
                    onSelectSession={handleSelectSession}
                    onSelectSessionTab={(sid, tid) => void handleSelectSessionTab(sid, tid)}
                    onCreateSession={handleCreateSessionCallback}
                    onRenameSession={handleRenameSession}
                    onShutdownSession={handleShutdownSessionCallback}
                    onRefreshSessions={handleRefreshSessionsCallback}
                    onSelectTab={handleSelectTab}
                    onCreateTabForSession={sid => void handleCreateTabForSession(sid)}
                    onCloseTab={handleCloseTabCallback}
                    onCloseSessionTab={(sid, tid) => void handleCloseSessionTab(sid, tid)}
                    onReorderTabs={handleReorderTabs}
                    onReorderSessionTabs={(sid, ids) => void handleReorderSessionTabs(sid, ids)}
                    onTabContextMenu={openTabContextMenu}
                    onOpenHelp={() => setShortcutsOpen(true)}
                    onOpenSettings={() => handleOpenSettings("themes")}
                    helpTooltip={helpTooltip}
                    settingsTooltip={settingsTooltip}
                    newTabTooltip={newTabTooltip}
                    dropTarget={tabStripDropTarget}
                    activeTabsListRef={verticalTabsRef}
                />
                {canvasSection}
            </>
        ) : (
            <>
                {horizontalBar}
                {canvasSection}
            </>
        )}

        <Operations
            entityNameSingular=""
            operations={tabMenuOps}
            forceEvaluationOnOpen={true}
            openFnRef={openTabMenuRef}
            selected={[]}
            extra={undefined}
            hidden
            location="IN_ROW"
        />

        {isDraggingPane && paneDrag ? <div
            ref={dragPillRef}
            className="pane-drag-pill"
            style={{
                transform: `translate3d(${dragPillInitialX}px, ${dragPillInitialY}px, 0)`,
            }}
        >
            <span className={`pane-drag-pill-icon ${paneDrag.hasWarning ? "warning" : ""}`}>
                {paneDrag.hasWarning ? (
                    <Icon name="heroExclamationTriangle" size={14} />
                ) : (
                    <ProcessIcon command={paneDrag.command} size={14} />
                )}
            </span>
            <span className="pane-drag-pill-title">{paneDrag.title}</span>
        </div> : null}

        <TerminalShortcutsModal
            open={shortcutsOpen}
            onClose={handleCloseShortcuts}
            onCustomize={() => handleOpenSettings("controls")}
        />

        <TerminalSettingsModal
            open={settingsOpen}
            initialTab={settingsInitialTab}
            onClose={handleCloseSettings}
        />
    </div>;
};

function isTabJumpModifierHeld(event: KeyboardEvent): boolean {
    if (event.shiftKey) return false;
    if (isLikelyMac) {
        return event.altKey && event.metaKey && !event.ctrlKey;
    }
    return event.ctrlKey && event.altKey && !event.metaKey;
}

function parseTabJumpDigit(code: string): number | null {
    if (code.length === 6 && code.startsWith("Digit")) {
        const n = Number(code[5]);
        return n >= 1 && n <= 9 ? n : null;
    }
    if (code.length === 7 && code.startsWith("Numpad")) {
        const n = Number(code[6]);
        return n >= 1 && n <= 9 ? n : null;
    }
    return null;
}

function samePaneDropTarget(a: PaneDropTarget | null, b: PaneDropTarget | null): boolean {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === "tab" && b.kind === "tab") {
        return a.tabId === b.tabId;
    }
    if (a.kind === "new-tab" && b.kind === "new-tab") {
        return a.insertIndex === b.insertIndex;
    }
    if (a.kind === "pane" && b.kind === "pane") {
        return (
            a.paneId === b.paneId &&
            a.placement === b.placement &&
            Math.abs(a.rect.left - b.rect.left) < 0.5 &&
            Math.abs(a.rect.top - b.rect.top) < 0.5 &&
            Math.abs(a.rect.width - b.rect.width) < 0.5 &&
            Math.abs(a.rect.height - b.rect.height) < 0.5
        );
    }
    return false;
}

function boxStyle(box: LayoutBoxExpr): React.CSSProperties {
    return {
        left: axisExprToCss(box.left),
        top: axisExprToCss(box.top),
        width: axisExprToCss(box.width),
        height: axisExprToCss(box.height),
    };
}

const WorkspaceClass = injectStyle("terminal-workspace", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        width: 100%;
        height: 100vh;
        min-height: 0;
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        padding: 8px;
        gap: 8px;
        box-sizing: border-box;
        font-family: var(--sansSerif);
    }

    ${k}[data-tab-placement="bottom"] {
        flex-direction: column-reverse;
    }

    ${k}[data-tab-placement="left"] {
        flex-direction: row;
    }

    ${k}[data-tab-placement="right"] {
        flex-direction: row-reverse;
    }

    ${k} .workspace-main {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    ${k}[data-tab-placement="bottom"] .new-tab-rank-menu {
        top: auto;
        bottom: calc(100% + 6px);
    }

    html.dark ${k} {
        background: #000000;
    }

    ${k} .tab-strip-item {
        border-color: var(--ws-border, var(--borderColor));
        color: var(--ws-fg-secondary, var(--textSecondary));
    }

    ${k} .tab-strip-item:hover {
        background: var(--ws-hover, var(--rowHover));
        border-color: var(--ws-border-hover, var(--borderColorHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .tab-strip-item[data-active="true"] {
        background: var(--ws-active, var(--rowActive));
        border-color: var(--ws-border-hover, var(--borderColorHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .tab-strip-close {
        color: var(--ws-fg-secondary, var(--textSecondary));
    }

    ${k} .tab-strip-close:hover {
        background: var(--ws-active, var(--borderColorHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .tab-title-path {
        color: var(--ws-fg-secondary, var(--textSecondary));
        font-weight: 400;
    }

    ${k} .tab-activity-dot {
        box-shadow: 0 0 0 1.5px var(--ws-bg, var(--backgroundDefault));
    }

    ${k}[data-pane-dragging="true"],
    ${k}[data-pane-dragging="true"] * {
        cursor: grabbing !important;
        user-select: none !important;
        -webkit-user-select: none !important;
    }

    ${k}[data-pane-dragging="true"] .pane-slot {
        pointer-events: none;
    }

    ${k} .top-bar {
        display: flex;
        align-items: center;
        gap: 8px;
        flex: none;
        min-width: 0;
    }

    ${k} .tabs-region {
        flex: 1;
        min-width: 0;
        height: 32px;
        padding: 0 4px;
        display: flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
    }

    ${k} .tabs-placeholder {
        flex: 1;
    }

    ${k} .tab-icon-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }

    ${k} .tab-jump-keycap {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 11px;
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        box-sizing: border-box;
        white-space: nowrap;
        opacity: 0.78;
    }

    ${k} .tab-strip-item[data-active="false"]:not(:hover) .tab-title-path {
        opacity: 0.72;
    }

    ${k} .tab-activity-dot {
        position: absolute;
        top: -2px;
        right: -3px;
        z-index: 5;
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: var(--linkColor);
        box-shadow: 0 0 0 1.5px var(--ws-bg, var(--backgroundDefault));
    }

    ${k} .new-tab-wrap {
        position: relative;
        flex: none;
    }

    ${k} .new-tab-rank-menu {
        position: absolute;
        top: calc(100% + 6px);
        right: 0;
        z-index: 40;
        min-width: 150px;
        padding: 4px;
        border-radius: 7px;
        background: var(--backgroundCard);
        border: 1px solid var(--borderColor);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3);
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .rank-menu-title {
        padding: 4px 8px;
        font-size: 11px;
        color: var(--textSecondary);
    }

    ${k} .rank-menu-item {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 8px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        cursor: pointer;
        font: inherit;
        font-size: 12.5px;
        text-align: left;
    }

    ${k} .rank-menu-item:hover {
        background: var(--rowHover);
    }

    ${k} .top-icon-btn {
        width: 28px;
        height: 28px;
        padding: 0;
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid transparent;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
    }

    ${k} .top-icon-btn:hover {
        background: var(--rowHover);
        color: var(--textPrimary);
        border-color: var(--borderColor);
    }

    ${k} .connection-bar {
        flex: none;
        padding: 6px 12px;
        border-radius: 7px;
        border: 1px solid rgba(210, 153, 34, 0.45);
        background: rgba(210, 153, 34, 0.14);
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 13px;
    }

    ${k} .connection-bar span {
        flex: 1;
    }

    ${k} .canvas-area {
        position: relative;
        flex: 1;
        min-height: 0;
        min-width: 0;
        display: flex;
    }

    ${k} .tab-canvas {
        position: absolute;
        inset: 0;
        min-height: 0;
        min-width: 0;
    }

    ${k} .tab-canvas[data-active="false"] {
        visibility: hidden;
        pointer-events: none;
        z-index: 0;
    }

    ${k} .tab-canvas[data-active="true"] {
        visibility: visible;
        pointer-events: auto;
        z-index: 1;
    }

    ${k} .pane-slot {
        position: absolute;
        display: flex;
        min-width: 0;
        min-height: 0;
        box-sizing: border-box;
    }

    ${k} .split-gutter-overlay {
        position: absolute;
        display: flex;
        z-index: 4;
    }

    ${k} .split-gutter-trigger {
        width: 100%;
        height: 100%;
        display: flex;
    }

    ${k} .split-gutter {
        flex: 1 1 auto;
        position: relative;
        touch-action: none;
    }

    ${k} .split-gutter[data-direction="horizontal"] {
        width: 8px;
        height: 100%;
        cursor: col-resize;
    }

    ${k} .split-gutter[data-direction="vertical"] {
        width: 100%;
        height: 8px;
        cursor: row-resize;
    }

    ${k} .split-gutter::after {
        content: "";
        position: absolute;
        border-radius: 2px;
        background: transparent;
        transition: background-color 120ms ease;
    }

    ${k} .split-gutter[data-direction="horizontal"]::after {
        top: 8px;
        bottom: 8px;
        left: 3px;
        width: 2px;
    }

    ${k} .split-gutter[data-direction="vertical"]::after {
        left: 8px;
        right: 8px;
        top: 3px;
        height: 2px;
    }

    ${k} .split-gutter:hover::after {
        background: var(--linkColor);
    }

    ${k} .pane-drop-overlay {
        position: absolute;
        z-index: 20;
        pointer-events: none;
        box-sizing: border-box;
        border-radius: 8px;
        background: color-mix(in srgb, var(--primaryLight) 20%, transparent);
        border: 1.5px solid color-mix(in srgb, var(--primaryMain) 55%, transparent);
        transition: left 90ms ease, top 90ms ease, width 90ms ease, height 90ms ease;
    }

    html.dark ${k} .pane-drop-overlay {
        background: rgba(140, 175, 220, 0.16);
        border-color: rgba(160, 195, 240, 0.48);
    }

    ${k} .pane-drag-pill {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 10002;
        pointer-events: none;
        height: 28px;
        max-width: 220px;
        padding: 0 10px;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        border-radius: 7px;
        border: 1px solid var(--borderColorHover);
        background: var(--backgroundCard);
        color: var(--textPrimary);
        font-family: var(--sansSerif);
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.2);
        will-change: transform;
    }

    html.dark ${k} .pane-drag-pill {
        background: #161a20;
        border-color: rgba(255, 255, 255, 0.16);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
    }

    ${k} .pane-drag-pill-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
        flex: none;
        color: inherit;
    }

    ${k} .pane-drag-pill-icon.warning {
        color: #d29922;
    }

    ${k} .pane-drag-pill-title {
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
    }

    ${k} .empty-state {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        border: 1px dashed var(--borderColor);
        border-radius: 8px;
        color: var(--textSecondary);
        text-align: center;
        padding: 24px;
    }

    ${k} .empty-state h3 {
        margin: 0;
        color: var(--textPrimary);
        font-size: 16px;
    }

    ${k} .empty-state p {
        margin: 0;
        max-width: 420px;
        font-size: 13px;
    }
`);

export default TerminalWorkspace;
