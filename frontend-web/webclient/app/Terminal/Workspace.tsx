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
import {sendFailureNotification} from "@/Notifications";
import {isLikelyMac} from "@/UtilityFunctions";
import {
    terminalSessionsApi,
    TerminalSessionDetail,
    TerminalSessionPane,
    TerminalSessionSplitDirection,
    TerminalSessionSummary,
    TerminalSessionTab,
} from "@/UCloud/TerminalSessionsApi";
import {
    createTerminalWsClient,
    TERMINAL_STATUS_ERROR,
    TERMINAL_STATUS_EXITED,
    TerminalWsClient,
} from "@/Terminal/Protocol";
import {
    filterInitialCommandOutput,
    maybeSendInitialCommand,
    PaneInitialCommandState,
    paneInitialCommandState,
} from "@/Terminal/InitialCommand";
import {
    readTerminalProcMetaCache,
    removeTerminalProcMetaCache,
    updateTerminalProcMetaCache,
} from "@/Terminal/ProcMetaCache";
import {
    appendPaneToRightOfLayout,
    axisExprToCss,
    axisExprToPx,
    clampSplitRatio,
    computeLayoutGeometry,
    createNewTab,
    defaultPaneTitle,
    findNeighborPaneId,
    generateTerminalId,
    insertPaneRelativeToTarget,
    LayoutBoxExpr,
    movePaneWithinLayout,
    PaneDropPlacement,
    PaneMoveDirection,
    PaneProcMeta,
    removePaneFromTab,
    reorderTabList,
    resizePaneByDirection,
    resolveActivePaneId,
    resolveActiveTab,
    resolvePaneDisplayTitle,
    swapPanesInLayout,
    updateLayoutSplitRatio,
} from "@/Terminal/Layout";
import {TerminalEngineHandle} from "@/Terminal/Engine";
import {buildTerminalWorkspaceThemeStyle, useTerminalTheme} from "@/Terminal/Themes";
import {
    formatKeyComboString,
    matchTerminalShortcutAction,
    resolveTerminalShortcuts,
    updateTerminalSettings,
    useTerminalSettings,
} from "@/Terminal/Settings";
import {TerminalSessionSwitcher} from "@/Terminal/SessionSwitcher";
import {PaneRuntimeInfo, TerminalPaneView} from "@/Terminal/PaneView";
import {ProcessIcon} from "@/Terminal/ProcessIcons";
import {SettingsTabId, TerminalSettingsModal} from "@/Terminal/SettingsModal";
import {TerminalFoldersModal} from "@/Terminal/TerminalFoldersModal";
import {VerticalTabSidebar} from "@/Terminal/VerticalTabSidebar";
import {buildTabStripItems, createTabCloseOperations, NodeRankPopover, startPointerDrag} from "@/Terminal/Shared";

const PANE_DRAG_THRESHOLD_PX = 5;

interface PaneConnState {
    offset: number;
    hadData: boolean;
    initialCmd?: PaneInitialCommandState | null;
    initialCommandSent?: boolean;
    pendingSourceHandle?: string;
    resizeTimer?: number;
    lastSentSize?: {cols: number; rows: number};
}

type PaneDropTarget =
    | {kind: "pane"; paneId: string; placement: PaneDropPlacement; rect: {left: number; top: number; width: number; height: number}}
    | {kind: "tab"; tabId: string}
    | {kind: "new-tab"; insertIndex: number};

interface ActivePaneDrag {
    paneId: string;
    sourceTabId: string;
    clientX: number;
    clientY: number;
    title: string;
    command?: string;
    hasWarning: boolean;
    target: PaneDropTarget | null;
}

const DIRECTION_BY_ACTION: Partial<Record<string, PaneMoveDirection>> = {
    focusLeft: "left", focusRight: "right", focusUp: "up", focusDown: "down",
    resizeLeft: "left", resizeRight: "right", resizeUp: "up", resizeDown: "down",
};

function hitTestTabStrip(
    container: HTMLElement,
    isVertical: boolean,
    clientX: number,
    clientY: number,
    tabs: TerminalSessionTab[],
    sourceTabId: string,
    prevTarget: PaneDropTarget | null,
    isNoopNewTab: (insertIndex: number) => boolean,
    edgeRatio: number,
): PaneDropTarget | null {
    const coord = isVertical ? clientY : clientX;
    const startKey = isVertical ? "top" : "left";
    const endKey = isVertical ? "bottom" : "right";
    const sizeKey = isVertical ? "height" : "width";

    const skel = container.querySelector<HTMLElement>(".tab-strip-skeleton");
    if (skel && prevTarget?.kind === "new-tab") {
        const r = skel.getBoundingClientRect();
        const pad = isVertical ? 6 : 8;
        if (coord >= r[startKey] - pad && coord <= r[endKey] + pad) return prevTarget;
    }

    const tabRects = Array.from(container.querySelectorAll<HTMLElement>("[data-tab-id]"))
        .map(el => ({id: el.dataset.tabId ?? "", index: tabs.findIndex(t => t.id === (el.dataset.tabId ?? "")), rect: el.getBoundingClientRect()}))
        .filter(e => e.index >= 0)
        .sort((a, b) => a.index - b.index);

    for (const entry of tabRects) {
        if (coord >= entry.rect[startKey] && coord <= entry.rect[endKey]) {
            const frac = (coord - entry.rect[startKey]) / Math.max(1, entry.rect[sizeKey]);
            if (frac < edgeRatio) return isNoopNewTab(entry.index) ? null : {kind: "new-tab", insertIndex: entry.index};
            if (frac > 1 - edgeRatio) return isNoopNewTab(entry.index + 1) ? null : {kind: "new-tab", insertIndex: entry.index + 1};
            return entry.id !== sourceTabId ? {kind: "tab", tabId: entry.id} : null;
        }
    }

    if (tabRects.length === 0) return null;
    if (coord < tabRects[0].rect[startKey]) return isNoopNewTab(0) ? null : {kind: "new-tab", insertIndex: 0};
    for (let i = 0; i < tabRects.length - 1; i++) {
        if (coord > tabRects[i].rect[endKey] && coord < tabRects[i + 1].rect[startKey]) {
            const idx = tabRects[i].index + 1;
            return isNoopNewTab(idx) ? null : {kind: "new-tab", insertIndex: idx};
        }
    }
    if (coord > tabRects[tabRects.length - 1].rect[endKey]) {
        return isNoopNewTab(tabs.length) ? null : {kind: "new-tab", insertIndex: tabs.length};
    }
    return null;
}

function samePaneDropTarget(a: PaneDropTarget | null, b: PaneDropTarget | null): boolean {
    if (a === b) return true;
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === "tab" && b.kind === "tab") return a.tabId === b.tabId;
    if (a.kind === "new-tab" && b.kind === "new-tab") return a.insertIndex === b.insertIndex;
    if (a.kind === "pane" && b.kind === "pane") {
        return a.paneId === b.paneId && a.placement === b.placement &&
            Math.abs(a.rect.left - b.rect.left) < 0.5 && Math.abs(a.rect.top - b.rect.top) < 0.5 &&
            Math.abs(a.rect.width - b.rect.width) < 0.5 && Math.abs(a.rect.height - b.rect.height) < 0.5;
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

function isTabJumpModifierHeld(event: KeyboardEvent): boolean {
    if (event.shiftKey) return false;
    return isLikelyMac
        ? (event.altKey && event.metaKey && !event.ctrlKey)
        : (event.ctrlKey && event.altKey && !event.metaKey);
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
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [foldersOpen, setFoldersOpen] = useState(false);
    const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("themes");
    const [maximizedPaneId, setMaximizedPaneId] = useState<string | null>(null);
    const [searchPaneId, setSearchPaneId] = useState<string | null>(null);
    const [runtimeByPane, setRuntimeByPane] = useState<Record<string, PaneRuntimeInfo>>({});
    const [procMetaByPane, setProcMetaByPane] = useState<Record<string, PaneProcMeta>>({});
    const [oscTitleByPane, setOscTitleByPane] = useState<Record<string, string>>({});
    const [activityTabIds, setActivityTabIds] = useState<Set<string>>(() => new Set());
    const [newTabRankMenuOpen, setNewTabRankMenuOpen] = useState(false);
    const [wsReconnectNonce, setWsReconnectNonce] = useState(0);
    const [paneDrag, setPaneDrag] = useState<ActivePaneDrag | null>(null);
    const [tabMenuOps, setTabMenuOps] = useState<Operation<void>[]>([]);
    const [tabJumpHintActive, setTabJumpHintActive] = useState(false);

    const activeTheme = useTerminalTheme();
    const terminalSettings = useTerminalSettings();

    const tabsRegionRef = useRef<HTMLDivElement | null>(null);
    const tabStripRef = useRef<HTMLDivElement | null>(null);
    const verticalTabsRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLDivElement | null>(null);
    const dragPillRef = useRef<HTMLDivElement | null>(null);
    const newTabMenuRef = useRef<HTMLDivElement | null>(null);
    const openTabMenuRef = useRef<(x: number, y: number) => void>(noopCall);
    const pendingMenuPosRef = useRef<{x: number; y: number} | null>(null);

    const wsClientRef = useRef<TerminalWsClient | null>(null);
    const paneHandlesRef = useRef<Map<string, TerminalEngineHandle>>(new Map());
    const paneConnRef = useRef<Map<string, PaneConnState>>(new Map());
    const lastSessionIdRef = useRef<string | null>(null);
    const syncTimerRef = useRef<number | null>(null);
    const saveChainRef = useRef<Promise<void>>(Promise.resolve());

    const getPaneConn = (paneId: string): PaneConnState => {
        let s = paneConnRef.current.get(paneId);
        if (!s) { s = {offset: 0, hadData: false}; paneConnRef.current.set(paneId, s); }
        return s;
    };

    const findSessionPane = (paneId: string): TerminalSessionPane | null => {
        const current = latestRef.current.session;
        if (!current) return null;
        for (const tab of current.tabs) {
            const pane = tab.panes.find(p => p.id === paneId);
            if (pane) return pane;
        }
        return null;
    };

    const latestRef = useRef({
        session, sessions, terminalSettings, maximizedPaneId, procMetaByPane, oscTitleByPane, runtimeByPane, settingsOpen, foldersOpen, switcherOpen,
    });
    latestRef.current = {
        session, sessions, terminalSettings, maximizedPaneId, procMetaByPane, oscTitleByPane, runtimeByPane, settingsOpen, foldersOpen, switcherOpen,
    };

    usePage(session ? `${session.title} — Terminals` : "Terminals", SidebarTabId.COMPUTE);

    const seedProcMeta = useCallback((list: TerminalSessionSummary[]) => {
        const cached = readTerminalProcMetaCache(Client.activeUsername);
        setProcMetaByPane(prev => {
            let changed = false;
            const next = {...prev};
            for (const s of list) {
                for (const t of s.tabs ?? []) {
                    for (const p of t.panes ?? []) {
                        const meta = cached[p.id];
                        if (!next[p.id] && meta) {
                            next[p.id] = {command: meta.command, cwd: meta.cwd, busy: false};
                            changed = true;
                        }
                    }
                }
            }
            return changed ? next : prev;
        });
    }, []);

    const refreshSessionsList = useCallback(async (): Promise<TerminalSessionSummary[]> => {
        try {
            const list = (await callAPI(terminalSessionsApi.browse()))?.sessions ?? [];
            setSessions(list);
            seedProcMeta(list);
            return list;
        } catch {
            return [];
        }
    }, [seedProcMeta]);

    const activateSession = useCallback((detail: TerminalSessionDetail, updateUrl = false) => {
        latestRef.current.session = detail;
        setSession(detail);
        setMaximizedPaneId(null);
        setSearchPaneId(null);
        setRuntimeByPane({});
        setActivityTabIds(new Set());
        seedProcMeta([detail]);
        if (updateUrl && !initialJobId) navigate(`/terminals/${detail.id}`, {replace: true});
    }, [initialJobId, navigate, seedProcMeta]);

    const loadSessionById = useCallback(async (sessionId: string) => {
        setLoading(true);
        try {
            activateSession(await callAPI(terminalSessionsApi.open({sessionId})));
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not open terminal session");
            setSession(null);
        } finally {
            setLoading(false);
        }
    }, [activateSession, refreshSessionsList]);

    useEffect(() => {
        let cancelled = false;
        const bootstrap = async () => {
            setLoading(true);
            try {
                if (initialJobId || params.sessionId) {
                    const detail = await callAPI(terminalSessionsApi.open(initialJobId ? {jobId: initialJobId, rank: initialRank} : {sessionId: params.sessionId}));
                    if (!cancelled) { activateSession(detail); void refreshSessionsList(); }
                    return;
                }
                const list = await refreshSessionsList();
                if (cancelled) return;
                if (list.length > 0) {
                    const detail = await callAPI(terminalSessionsApi.open({sessionId: list[0].id}));
                    if (!cancelled) activateSession(detail);
                } else {
                    setSession(null);
                }
            } catch {
                if (!cancelled) { sendFailureNotification("Could not load terminal sessions"); setSession(null); }
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void bootstrap();
        return () => { cancelled = true; };
    }, [activateSession, initialJobId, initialRank, params.sessionId, refreshSessionsList]);

    const persistSession = useCallback((nextSession: TerminalSessionDetail, options?: {refreshList?: boolean}): Promise<void> => {
        if (syncTimerRef.current !== null) { window.clearTimeout(syncTimerRef.current); syncTimerRef.current = null; }
        latestRef.current.session = nextSession;
        setSession(nextSession);

        const sessionId = nextSession.id;
        const run = async () => {
            const latest = latestRef.current.session;
            if (!latest || latest.id !== sessionId) return;
            const resp = await callAPI(terminalSessionsApi.save({
                sessionId: latest.id,
                revision: latest.revision,
                title: latest.title,
                activeTabId: latest.activeTabId,
                tabs: latest.tabs,
            }));
            if (resp.sessionDeleted) {
                const remaining = await refreshSessionsList();
                if (remaining.length > 0) await loadSessionById(remaining[0].id);
                else setSession(null);
                return;
            }
            if (resp.session) {
                const saved = resp.session;
                setSession(prev => {
                    if (!prev || prev.id !== saved.id) return prev;
                    const merged = {...prev, revision: saved.revision, updatedAt: saved.updatedAt};
                    latestRef.current.session = merged;
                    return merged;
                });
                if (options?.refreshList) void refreshSessionsList();
            }
        };

        const nextPromise = saveChainRef.current.then(run, run).catch(() => { void loadSessionById(sessionId); });
        saveChainRef.current = nextPromise;
        return nextPromise;
    }, [loadSessionById, refreshSessionsList]);

    const scheduleSync = useCallback((nextSession: TerminalSessionDetail) => {
        latestRef.current.session = nextSession;
        setSession(nextSession);
        if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = window.setTimeout(() => {
            syncTimerRef.current = null;
            if (latestRef.current.session) void persistSession(latestRef.current.session);
        }, 300);
    }, [persistSession]);

    useEffect(() => () => { if (syncTimerRef.current !== null) window.clearTimeout(syncTimerRef.current); }, []);

    const mutateSession = useCallback(async (
        sessionId: string,
        transform: (target: TerminalSessionDetail) => TerminalSessionDetail | null,
        options?: {immediate?: boolean; refreshList?: boolean; activate?: boolean; errorMessage?: string},
    ) => {
        const active = latestRef.current.session;
        if (active && active.id === sessionId) {
            const next = transform(active);
            if (!next) return;
            if (options?.immediate) await persistSession(next, {refreshList: options.refreshList});
            else scheduleSync(next);
            return;
        }
        try {
            const target = latestRef.current.sessions.find(s => s.id === sessionId) ?? await callAPI(terminalSessionsApi.open({sessionId}));
            const next = transform(target);
            if (!next) return;
            setSessions(prev => prev.map(s => s.id === sessionId ? next : s));
            const resp = await callAPI(terminalSessionsApi.save({
                sessionId: next.id,
                revision: next.revision,
                title: next.title,
                activeTabId: next.activeTabId,
                tabs: next.tabs,
            }));
            if (options?.activate && resp.session) activateSession(resp.session, true);
            void refreshSessionsList();
        } catch {
            if (options?.errorMessage) sendFailureNotification(options.errorMessage);
            void refreshSessionsList();
        }
    }, [activateSession, persistSession, refreshSessionsList, scheduleSync]);

    const activeTab = useMemo(() => resolveActiveTab(session), [session]);
    const activePaneId = useMemo(() => resolveActivePaneId(activeTab), [activeTab]);

    const handleClosePane = useCallback(async (paneId: string) => {
        const current = latestRef.current.session;
        if (!current) return;
        wsClientRef.current?.shutdownPane(paneId);
        removeTerminalProcMetaCache(Client.activeUsername, paneId);
        setMaximizedPaneId(prev => prev === paneId ? null : prev);
        setSearchPaneId(prev => prev === paneId ? null : prev);
        await mutateSession(current.id, cur => {
            const nextTabs = cur.tabs.flatMap(t => t.panes.some(p => p.id === paneId) ? (removePaneFromTab(t, paneId) ? [removePaneFromTab(t, paneId)!] : []) : [t]);
            const nextActive = nextTabs.some(t => t.id === cur.activeTabId) ? cur.activeTabId : nextTabs[0]?.id;
            return {...cur, activeTabId: nextActive, tabs: nextTabs};
        }, {immediate: true, refreshList: true});
    }, [mutateSession]);

    const handleCloseTabs = useCallback(async (sessionId: string, tabIds: string[]) => {
        if (tabIds.length === 0) return;
        const closeSet = new Set(tabIds);
        const target = latestRef.current.session?.id === sessionId
            ? latestRef.current.session
            : latestRef.current.sessions.find(s => s.id === sessionId);
        if (target) {
            for (const tab of target.tabs) {
                if (!closeSet.has(tab.id)) continue;
                for (const p of tab.panes) {
                    removeTerminalProcMetaCache(Client.activeUsername, p.id);
                    if (latestRef.current.session?.id === sessionId) wsClientRef.current?.shutdownPane(p.id);
                }
            }
        }
        if (latestRef.current.session?.id === sessionId) {
            setMaximizedPaneId(null);
            setSearchPaneId(null);
        }
        await mutateSession(sessionId, cur => {
            const nextTabs = cur.tabs.filter(t => !closeSet.has(t.id));
            const nextActive = nextTabs.some(t => t.id === cur.activeTabId) ? cur.activeTabId : nextTabs[0]?.id;
            return {...cur, activeTabId: nextActive, tabs: nextTabs};
        }, {immediate: true, refreshList: true, errorMessage: "Could not close tab"});
    }, [mutateSession]);

    const syncAttachedPanes = useCallback(() => {
        const ws = wsClientRef.current;
        const current = latestRef.current.session;
        if (!ws || !ws.connected || !current) return;

        const allPanes = current.tabs.flatMap(t => t.panes);
        const desiredIds = new Set(allPanes.map(p => p.id));
        for (const paneId of [...ws.attachedPaneIds]) {
            if (!desiredIds.has(paneId)) ws.detachPane(paneId);
        }
        for (const pane of allPanes) {
            if (ws.attachedPaneIds.has(pane.id)) continue;
            const handle = paneHandlesRef.current.get(pane.id);
            if (!handle || !handle.measured) continue;
            const conn = getPaneConn(pane.id);
            const sourceHandle = conn.pendingSourceHandle ?? "";
            conn.pendingSourceHandle = undefined;
            conn.lastSentSize = {cols: handle.cols, rows: handle.rows};
            ws.attachPane(pane.id, pane.rank, handle.cols, handle.rows, pane.backendHandle, conn.offset, sourceHandle, pane.workDir ?? "");
        }
    }, []);

    const markPaneTabActivity = useCallback((paneId: string) => {
        const current = latestRef.current.session;
        if (!current) return;
        const activeId = resolveActiveTab(current)?.id;
        const ownerTab = current.tabs.find(t => t.panes.some(p => p.id === paneId));
        if (!ownerTab || ownerTab.id === activeId) return;
        setActivityTabIds(prev => (prev.has(ownerTab.id) ? prev : new Set(prev).add(ownerTab.id)));
    }, []);

    const wsHandlersRef = useRef({handleClosePane, syncAttachedPanes, markPaneTabActivity});
    wsHandlersRef.current = {handleClosePane, syncAttachedPanes, markPaneTabActivity};

    useEffect(() => {
        const sessionId = session?.id;
        if (!sessionId) {
            wsClientRef.current?.close();
            wsClientRef.current = null;
            paneConnRef.current.clear();
            lastSessionIdRef.current = null;
            setConnectionState("idle");
            return;
        }
        if (lastSessionIdRef.current !== sessionId) {
            paneConnRef.current.clear();
            lastSessionIdRef.current = sessionId;
        }

        let disposed = false;
        setConnectionState("connecting");
        setConnectionNotice("");

        void callAPI(terminalSessionsApi.connect(sessionId)).then(connectInfo => {
            if (disposed) return;
            const usernameHint = Client.activeUsername ? `?usernameHint=${encodeURIComponent(b64EncodeUnicode(Client.activeUsername))}` : "";
            const baseDomain = connectInfo.providerDomain.replace(/^http:/, "ws:").replace(/^https:/, "wss:").replace(/\/$/, "");
            wsClientRef.current = createTerminalWsClient(`${baseDomain}${connectInfo.wsPath}${usernameHint}`, connectInfo.token, {
                onReady: () => {
                    if (disposed) return;
                    setConnectionState("connected");
                    setConnectionNotice("");
                    wsHandlersRef.current.syncAttachedPanes();
                },
                onClose: reason => {
                    if (!disposed) { setConnectionState("disconnected"); setConnectionNotice(reason || "Terminal connection lost."); }
                },
                onReplaced: message => {
                    if (!disposed) { setConnectionState("replaced"); setConnectionNotice(message || "Opened in another tab."); }
                },
                onPaneReady: ev => {
                    if (disposed) return;
                    const conn = getPaneConn(ev.paneId);
                    if (ev.baseOffset === 0 && conn.offset > 0) {
                        conn.hadData = false;
                        conn.initialCommandSent = false;
                        conn.initialCmd = undefined;
                        paneHandlesRef.current.get(ev.paneId)?.reset();
                    }
                    conn.offset = ev.baseOffset;
                    const pane = findSessionPane(ev.paneId);
                    if (conn.initialCmd === undefined) conn.initialCmd = pane ? paneInitialCommandState(pane) : null;
                    if (pane) {
                        maybeSendInitialCommand(pane, conn, ev.baseOffset, data => wsClientRef.current?.sendData(ev.paneId, data));
                    }
                    if (ev.resetRequired && conn.hadData) paneHandlesRef.current.get(ev.paneId)?.reset();
                    setRuntimeByPane(prev => ({...prev, [ev.paneId]: {warning: ev.warning, fallbackShell: ev.fallbackShell, error: ""}}));
                },
                onPaneData: (paneId, data, isReplay) => {
                    if (disposed) return;
                    const conn = getPaneConn(paneId);
                    conn.hadData = true;
                    conn.offset += data.byteLength;
                    if (conn.initialCmd != null) {
                        data = filterInitialCommandOutput(conn.initialCmd, data);
                        if (!conn.initialCmd.suppressing) conn.initialCmd = null;
                    }
                    const handle = paneHandlesRef.current.get(paneId);
                    if (!handle || data.length === 0) return;
                    if (isReplay) handle.writeReplay(data);
                    else handle.write(data);
                },
                onPaneMeta: ev => {
                    if (disposed) return;
                    updateTerminalProcMetaCache(Client.activeUsername, ev.paneId, ev.command, ev.cwd);
                    setProcMetaByPane(prev => {
                        const cur = prev[ev.paneId];
                        if (cur && cur.command === ev.command && cur.cwd === ev.cwd && cur.busy === ev.busy) return prev;
                        return {...prev, [ev.paneId]: {command: ev.command, cwd: ev.cwd, busy: ev.busy}};
                    });
                    if (ev.commandDone) wsHandlersRef.current.markPaneTabActivity(ev.paneId);
                },
                onPaneStatus: ev => {
                    if (disposed) return;
                    if (ev.statusCode === TERMINAL_STATUS_EXITED) {
                        void wsHandlersRef.current.handleClosePane(ev.paneId);
                    } else if (ev.statusCode === TERMINAL_STATUS_ERROR) {
                        setRuntimeByPane(prev => ({
                            ...prev,
                            [ev.paneId]: {warning: prev[ev.paneId]?.warning ?? "", fallbackShell: prev[ev.paneId]?.fallbackShell ?? false, error: ev.message || "Terminal process disconnected."},
                        }));
                    }
                },
            });
        }).catch(() => {
            if (!disposed) { setConnectionState("disconnected"); setConnectionNotice("Failed to establish terminal connection."); }
        });

        return () => {
            disposed = true;
            for (const conn of paneConnRef.current.values()) {
                if (conn.resizeTimer !== undefined) window.clearTimeout(conn.resizeTimer);
                conn.resizeTimer = undefined;
                conn.lastSentSize = undefined;
            }
            wsClientRef.current?.close();
            wsClientRef.current = null;
        };
    }, [session?.id, wsReconnectNonce]);

    const allPanesSignature = (session?.tabs ?? []).flatMap(t => t.panes).map(p => p.id).join(",");
    useEffect(() => {
        if (connectionState === "connected") syncAttachedPanes();
    }, [connectionState, activeTab?.id, allPanesSignature, syncAttachedPanes]);

    const handleRegisterHandle = useCallback((paneId: string, handle: TerminalEngineHandle | null) => {
        if (handle) paneHandlesRef.current.set(paneId, handle);
        else paneHandlesRef.current.delete(paneId);
    }, []);

    const handlePaneData = useCallback((paneId: string, data: string) => { wsClientRef.current?.sendData(paneId, data); }, []);

    const handlePaneResize = useCallback((paneId: string, cols: number, rows: number) => {
        const ws = wsClientRef.current;
        if (!ws || !ws.attachedPaneIds.has(paneId)) return;
        const conn = getPaneConn(paneId);
        if (conn.resizeTimer !== undefined) window.clearTimeout(conn.resizeTimer);
        conn.resizeTimer = window.setTimeout(() => {
            conn.resizeTimer = undefined;
            if (!wsClientRef.current?.attachedPaneIds.has(paneId)) return;
            if (conn.lastSentSize?.cols === cols && conn.lastSentSize?.rows === rows) return;
            conn.lastSentSize = {cols, rows};
            wsClientRef.current?.sendResize(paneId, cols, rows);
        }, 50);
    }, []);

    const handlePaneOscTitle = useCallback((paneId: string, rawTitle: string) => {
        const normalized = rawTitle.trim();
        if (normalized) setOscTitleByPane(prev => prev[paneId] === normalized ? prev : {...prev, [paneId]: normalized});
    }, []);

    const handleSelectTab = useCallback((tabId: string) => {
        const cur = latestRef.current.session;
        if (!cur || cur.activeTabId === tabId) return;
        setMaximizedPaneId(null);
        setSearchPaneId(null);
        setActivityTabIds(prev => { if (!prev.has(tabId)) return prev; const next = new Set(prev); next.delete(tabId); return next; });
        scheduleSync({...cur, activeTabId: tabId});
    }, [scheduleSync]);

    const handleFocusPane = useCallback((paneId: string) => {
        const cur = latestRef.current.session;
        const tab = resolveActiveTab(cur);
        if (!cur || !tab || tab.activePaneId === paneId) return;
        scheduleSync({...cur, tabs: cur.tabs.map(t => t.id === tab.id ? {...t, activePaneId: paneId} : t)});
    }, [scheduleSync]);

    const handleCreateTab = useCallback(async (sessionId: string, rank?: number) => {
        const isCurrent = latestRef.current.session?.id === sessionId;
        if (isCurrent) setMaximizedPaneId(null);
        await mutateSession(sessionId, cur => {
            const curTab = resolveActiveTab(cur);
            const focused = curTab?.panes.find(p => p.id === curTab.activePaneId) ?? curTab?.panes[0];
            const targetRank = rank ?? (isCurrent ? focused?.rank ?? 0 : 0);
            const newTab = createNewTab(cur.replicas, cur.tabs.length, targetRank);
            if (isCurrent && focused && focused.rank === targetRank) {
                getPaneConn(newTab.panes[0].id).pendingSourceHandle = focused.backendHandle;
                if (focused.initialCommand) {
                    newTab.panes[0].initialCommand = focused.initialCommand;
                    newTab.panes[0].suppressUntil = focused.suppressUntil;
                    newTab.panes[0].clearAfter = focused.clearAfter;
                }
            }
            return {...cur, activeTabId: newTab.id, tabs: [...cur.tabs, newTab]};
        }, {immediate: true, refreshList: true, activate: !isCurrent, errorMessage: "Could not create tab"});
    }, [mutateSession]);

    const handleSplitPane = useCallback(async (
        targetPaneId: string,
        direction: TerminalSessionSplitDirection,
        rank?: number,
        placeFirst = false,
    ) => {
        const cur = latestRef.current.session;
        if (!cur) return;
        const ownerTab = cur.tabs.find(t => t.panes.some(p => p.id === targetPaneId));
        const targetPane = ownerTab?.panes.find(p => p.id === targetPaneId);
        if (!ownerTab || !targetPane) return;

        const targetRank = rank ?? targetPane.rank;
        const newPaneId = generateTerminalId("pane");
        if (rank === undefined || rank === targetPane.rank) getPaneConn(newPaneId).pendingSourceHandle = targetPane.backendHandle;

        const placement = direction === "horizontal" ? (placeFirst ? "left" : "right") : (placeFirst ? "top" : "bottom");
        const nextLayout = insertPaneRelativeToTarget(ownerTab.layout, targetPaneId, newPaneId, placement);
        if (!nextLayout) return;

        const newPane: TerminalSessionPane = {
            id: newPaneId,
            rank: targetRank,
            title: defaultPaneTitle(cur.replicas, targetRank),
            titlePinned: false,
            backendHandle: generateTerminalId("uc", 8),
            createdAt: Date.now(),
        };
        if (targetPane.initialCommand) {
            newPane.initialCommand = targetPane.initialCommand;
            newPane.suppressUntil = targetPane.suppressUntil;
            newPane.clearAfter = targetPane.clearAfter;
        }
        setMaximizedPaneId(null);
        await persistSession({
            ...cur,
            activeTabId: ownerTab.id,
            tabs: cur.tabs.map(t => t.id === ownerTab.id ? {...t, activePaneId: newPaneId, layout: nextLayout, panes: [...t.panes, newPane]} : t),
        }, {refreshList: true});
    }, [persistSession]);

    const handleReorderTabs = useCallback((sessionId: string, tabIds: string[]) => {
        void mutateSession(sessionId, cur => {
            const reordered = reorderTabList(cur.tabs, tabIds);
            return reordered ? {...cur, tabs: reordered} : null;
        }, {errorMessage: "Could not reorder tabs"});
    }, [mutateSession]);

    const handleRenamePane = useCallback((paneId: string, title: string) => {
        const cur = latestRef.current.session;
        if (!cur) return;
        const trimmed = title.trim();
        const pinned = trimmed.length > 0;
        scheduleSync({
            ...cur,
            tabs: cur.tabs.map(tab => ({...tab, panes: tab.panes.map(p => p.id === paneId ? {...p, title: pinned ? trimmed : p.title, titlePinned: pinned} : p)})),
        });
    }, [scheduleSync]);

    const handleRenameTab = useCallback((tabId: string) => {
        const cur = latestRef.current.session;
        const tab = cur?.tabs.find(t => t.id === tabId);
        if (!cur || !tab) return;
        const next = window.prompt("Rename tab (leave empty to reset)", tab.titlePinned ? tab.title : "");
        if (next === null) return;
        const trimmed = next.trim();
        const pinned = trimmed.length > 0;
        scheduleSync({...cur, tabs: cur.tabs.map(t => t.id === tabId ? {...t, title: pinned ? trimmed : t.title, titlePinned: pinned} : t)});
    }, [scheduleSync]);

    const handleSelectSession = useCallback((sessionId: string) => {
        const cached = latestRef.current.sessions.find(s => s.id === sessionId);
        if (cached) { activateSession(cached, true); void refreshSessionsList(); }
        else { void loadSessionById(sessionId); if (!initialJobId) navigate(`/terminals/${sessionId}`, {replace: true}); }
    }, [activateSession, initialJobId, loadSessionById, navigate, refreshSessionsList]);

    const handleSelectSessionTab = useCallback(async (sessionId: string, tabId: string) => {
        if (latestRef.current.session?.id === sessionId) { handleSelectTab(tabId); return; }
        const cached = latestRef.current.sessions.find(s => s.id === sessionId);
        if (!cached) { await loadSessionById(sessionId); return; }
        const exists = cached.tabs.some(t => t.id === tabId);
        activateSession(exists ? {...cached, activeTabId: tabId} : cached, true);
        if (exists && cached.activeTabId !== tabId) {
            void callAPI(terminalSessionsApi.save({sessionId: cached.id, revision: cached.revision, title: cached.title, activeTabId: tabId, tabs: cached.tabs}))
                .then(resp => {
                    if (resp.session) setSession(prev => prev && prev.id === resp.session!.id ? {...prev, revision: resp.session!.revision, updatedAt: resp.session!.updatedAt} : prev);
                })
                .catch(() => undefined);
        }
        void refreshSessionsList();
    }, [activateSession, handleSelectTab, loadSessionById, refreshSessionsList]);

    const handleCreateSession = useCallback(async (jobId: string, rank = 0) => {
        try {
            activateSession(await callAPI(terminalSessionsApi.open({jobId, rank, createNew: true})), true);
            void refreshSessionsList();
        } catch {
            sendFailureNotification("Could not create terminal session");
        }
    }, [activateSession, refreshSessionsList]);

    const handleRenameSession = useCallback((sessionId: string, title: string) => {
        const cur = latestRef.current.session;
        if (!cur || cur.id !== sessionId) return;
        scheduleSync({...cur, title});
        setSessions(prev => prev.map(s => s.id === sessionId ? {...s, title} : s));
    }, [scheduleSync]);

    const handleShutdownSession = useCallback(async (sessionId: string) => {
        const target = latestRef.current.session?.id === sessionId
            ? latestRef.current.session
            : latestRef.current.sessions.find(s => s.id === sessionId);
        if (target) {
            for (const tab of target.tabs) {
                for (const pane of tab.panes) removeTerminalProcMetaCache(Client.activeUsername, pane.id);
            }
        }
        wsClientRef.current?.shutdownAllPanes();
        wsClientRef.current?.close();
        wsClientRef.current = null;
        try {
            await callAPI(terminalSessionsApi.save({sessionId, revision: 0, tabs: []}));
            const remaining = await refreshSessionsList();
            if (remaining.length > 0) await loadSessionById(remaining[0].id);
            else setSession(null);
        } catch {
            sendFailureNotification("Could not shut down terminal session");
        }
    }, [loadSessionById, refreshSessionsList]);

    const refocusPane = useCallback((paneId: string) => {
        window.requestAnimationFrame(() => {
            const h = paneHandlesRef.current.get(paneId);
            h?.fit();
            h?.focus();
        });
    }, []);

    const resolvePaneDropTarget = useCallback((clientX: number, clientY: number, paneId: string, sourceTabId: string, prevTarget: PaneDropTarget | null): PaneDropTarget | null => {
        const cur = latestRef.current.session;
        if (!cur) return null;
        const sourceTabIdx = cur.tabs.findIndex(t => t.id === sourceTabId);
        const sourceSingle = (sourceTabIdx >= 0 ? cur.tabs[sourceTabIdx].panes.length : 0) <= 1;
        const isNoopNewTab = (idx: number) => sourceSingle && sourceTabIdx >= 0 && (idx === sourceTabIdx || idx === sourceTabIdx + 1);

        const vTabs = verticalTabsRef.current;
        if (vTabs) {
            const r = vTabs.getBoundingClientRect();
            if (clientX >= r.left - 12 && clientX <= r.right + 12 && clientY >= r.top - 10 && clientY <= r.bottom + 36) {
                return hitTestTabStrip(vTabs, true, clientX, clientY, cur.tabs, sourceTabId, prevTarget, isNoopNewTab, 0.15);
            }
        }

        const strip = tabStripRef.current;
        if (strip) {
            const sr = strip.getBoundingClientRect();
            const rr = tabsRegionRef.current?.getBoundingClientRect() ?? sr;
            const maxX = newTabMenuRef.current?.getBoundingClientRect().right ?? sr.right;
            if (clientY >= rr.top - 10 && clientY <= rr.bottom + 10 && clientX >= sr.left - 8 && clientX <= maxX) {
                if (strip.scrollWidth > strip.clientWidth) {
                    if (clientX < sr.left + 36) strip.scrollLeft -= Math.max(1, Math.ceil((sr.left + 36 - clientX) / 4));
                    else if (clientX > sr.right - 36) strip.scrollLeft += Math.max(1, Math.ceil((clientX - sr.right + 36) / 4));
                }
                return hitTestTabStrip(strip, false, clientX, clientY, cur.tabs, sourceTabId, prevTarget, isNoopNewTab, 0.1);
            }
        }

        if (latestRef.current.maximizedPaneId !== null || !canvasRef.current) return null;
        const cr = canvasRef.current.getBoundingClientRect();
        if (clientX < cr.left || clientX > cr.right || clientY < cr.top || clientY > cr.bottom) return null;

        for (const slot of Array.from(canvasRef.current.querySelectorAll<HTMLElement>("[data-pane-id][data-active-tab-pane='true']"))) {
            const targetPaneId = slot.dataset.paneId;
            if (!targetPaneId || targetPaneId === paneId) continue;
            const r = slot.getBoundingClientRect();
            if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) continue;

            const rx = (clientX - r.left) / Math.max(1, r.width);
            const ry = (clientY - r.top) / Math.max(1, r.height);
            const hx = rx < 0.25 ? rx : (rx > 0.75 ? 1 - rx : Infinity);
            const vy = ry < 0.25 ? ry : (ry > 0.75 ? 1 - ry : Infinity);
            const placement: PaneDropPlacement = hx === Infinity && vy === Infinity ? "swap"
                : hx <= vy ? (rx < 0.25 ? "left" : "right") : (ry < 0.25 ? "top" : "bottom");

            const bl = r.left - cr.left;
            const bt = r.top - cr.top;
            const hw = Math.max(24, r.width / 2 - 4);
            const hh = Math.max(24, r.height / 2 - 4);
            const rect = placement === "left" ? {left: bl, top: bt, width: hw, height: r.height}
                : placement === "right" ? {left: bl + r.width - hw, top: bt, width: hw, height: r.height}
                    : placement === "top" ? {left: bl, top: bt, width: r.width, height: hh}
                        : placement === "bottom" ? {left: bl, top: bt + r.height - hh, width: r.width, height: hh}
                            : {left: bl, top: bt, width: r.width, height: r.height};
            return {kind: "pane", paneId: targetPaneId, placement, rect};
        }
        return null;
    }, []);

    const handleStartPaneDrag = useCallback((paneId: string, event: React.PointerEvent<HTMLDivElement>) => {
        const cur = latestRef.current.session;
        const sourceTab = cur?.tabs.find(t => t.panes.some(p => p.id === paneId));
        const pane = sourceTab?.panes.find(p => p.id === paneId);
        if (!sourceTab || !pane) return;

        const procMeta = latestRef.current.procMetaByPane[paneId];
        const runtimeInfo = latestRef.current.runtimeByPane[paneId];
        const resolved = resolvePaneDisplayTitle(pane, procMeta, latestRef.current.oscTitleByPane[paneId]);
        const startX = event.clientX;
        const startY = event.clientY;
        let started = false;
        let announcedDrag = false;
        let currentTarget: PaneDropTarget | null = null;

        startPointerDrag(
            event,
            moveEvent => {
                if (!started) {
                    if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < PANE_DRAG_THRESHOLD_PX) return;
                    started = true;
                }
                moveEvent.preventDefault();
                if (dragPillRef.current) {
                    const x = Math.min(moveEvent.clientX + 12, Math.max(8, window.innerWidth - 230));
                    const y = Math.min(moveEvent.clientY + 10, Math.max(8, window.innerHeight - 36));
                    dragPillRef.current.style.transform = `translate3d(${x}px, ${y}px, 0)`;
                }
                const nextTarget = resolvePaneDropTarget(moveEvent.clientX, moveEvent.clientY, paneId, sourceTab.id, currentTarget);
                if (!samePaneDropTarget(currentTarget, nextTarget) || !announcedDrag) {
                    announcedDrag = true;
                    currentTarget = nextTarget;
                    setPaneDrag({
                        paneId, sourceTabId: sourceTab.id, clientX: moveEvent.clientX, clientY: moveEvent.clientY,
                        title: resolved.title || pane.title, command: procMeta?.command,
                        hasWarning: Boolean(runtimeInfo?.fallbackShell && runtimeInfo?.warning), target: nextTarget,
                    });
                }
            },
            endEvent => {
                setPaneDrag(null);
                if (!started) return;
                const target = resolvePaneDropTarget(endEvent.clientX, endEvent.clientY, paneId, sourceTab.id, currentTarget);
                const latest = latestRef.current.session;
                if (!target || !latest) return;

                if (target.kind === "pane") {
                    const tab = latest.tabs.find(t => t.id === sourceTab.id);
                    if (!tab) return;
                    const nextLayout = target.placement === "swap"
                        ? swapPanesInLayout(tab.layout, paneId, target.paneId)
                        : movePaneWithinLayout(tab.layout, paneId, target.paneId, target.placement);
                    if (!nextLayout) return;
                    scheduleSync({...latest, tabs: latest.tabs.map(t => t.id === tab.id ? {...t, layout: nextLayout, activePaneId: paneId} : t)});
                    refocusPane(paneId);
                } else if (target.kind === "tab") {
                    const src = latest.tabs.find(t => t.panes.some(p => p.id === paneId));
                    const dst = latest.tabs.find(t => t.id === target.tabId);
                    const moved = src?.panes.find(p => p.id === paneId);
                    if (!src || !dst || !moved || src.id === dst.id) return;
                    const nextTabs = latest.tabs.flatMap(t => {
                        if (t.id === src.id) { const u = removePaneFromTab(t, paneId); return u ? [u] : []; }
                        if (t.id === dst.id) return [{...t, panes: [...t.panes, moved], layout: appendPaneToRightOfLayout(t.layout, paneId), activePaneId: paneId}];
                        return [t];
                    });
                    setMaximizedPaneId(null);
                    setSearchPaneId(null);
                    setActivityTabIds(prev => { if (!prev.has(dst.id)) return prev; const n = new Set(prev); n.delete(dst.id); return n; });
                    refocusPane(paneId);
                    void persistSession({...latest, activeTabId: dst.id, tabs: nextTabs}, {refreshList: true});
                } else {
                    const srcIdx = latest.tabs.findIndex(t => t.panes.some(p => p.id === paneId));
                    const src = srcIdx >= 0 ? latest.tabs[srcIdx] : null;
                    const moved = src?.panes.find(p => p.id === paneId);
                    if (!src || !moved) return;
                    if (src.panes.length <= 1) {
                        const others = latest.tabs.map(t => t.id).filter(id => id !== src.id);
                        const adj = target.insertIndex > srcIdx ? target.insertIndex - 1 : target.insertIndex;
                        others.splice(Math.max(0, Math.min(others.length, adj)), 0, src.id);
                        handleReorderTabs(latest.id, others);
                        setMaximizedPaneId(null);
                        refocusPane(paneId);
                        return;
                    }
                    const newTabId = generateTerminalId("tab");
                    const newTab: TerminalSessionTab = {id: newTabId, title: `Tab ${latest.tabs.length + 1}`, titlePinned: false, activePaneId: paneId, layout: {kind: "pane", paneId}, panes: [moved]};
                    const updated = latest.tabs.map(t => t.id === src.id ? removePaneFromTab(t, paneId)! : t);
                    updated.splice(Math.max(0, Math.min(latest.tabs.length, target.insertIndex)), 0, newTab);
                    setMaximizedPaneId(null);
                    setSearchPaneId(null);
                    refocusPane(paneId);
                    void persistSession({...latest, activeTabId: newTabId, tabs: updated}, {refreshList: true});
                }
            },
            () => setPaneDrag(null),
        );
    }, [handleReorderTabs, persistSession, refocusPane, resolvePaneDropTarget, scheduleSync]);

    const handleShortcutEvent = useCallback((event: KeyboardEvent): boolean => {
        if (event.type !== "keydown" || event.defaultPrevented || event.getModifierState("AltGraph") || latestRef.current.settingsOpen || latestRef.current.foldersOpen) return false;
        const consume = () => { event.preventDefault(); event.stopPropagation(); return true; };

        const bindings = resolveTerminalShortcuts(latestRef.current.terminalSettings, isLikelyMac);
        const action = matchTerminalShortcutAction(event, bindings);
        if (!action) {
            if (!latestRef.current.switcherOpen && isTabJumpModifierHeld(event)) {
                const match = event.code.match(/^(?:Digit|Numpad)([1-9])$/);
                const cur = latestRef.current.session;
                if (match && cur && cur.tabs.length > 0) {
                    const digit = Number(match[1]);
                    const targetIdx = digit === 9 ? cur.tabs.length - 1 : digit - 1;
                    if (targetIdx >= 0 && targetIdx < cur.tabs.length) handleSelectTab(cur.tabs[targetIdx].id);
                    return consume();
                }
            }
            return false;
        }

        if (action === "showShortcuts" || action === "openSettings") {
            if (!event.repeat) {
                setSettingsInitialTab(action === "showShortcuts" ? "controls" : "themes");
                setSettingsOpen(prev => !prev);
            }
            return consume();
        }

        const cur = latestRef.current.session;
        const tab = resolveActiveTab(cur);
        const focusedId = resolveActivePaneId(tab);

        switch (action) {
            case "sessionSwitcher":
                if (!event.repeat) setSwitcherOpen(prev => !prev);
                return consume();
            case "folders":
                if (!cur) return false;
                if (!event.repeat) setFoldersOpen(prev => !prev);
                return consume();
            case "newTab":
                if (!event.repeat && cur) void handleCreateTab(cur.id);
                return consume();
            case "prevTab":
            case "nextTab":
                if (!cur || cur.tabs.length <= 1 || !tab) return false;
                handleSelectTab(cur.tabs[(cur.tabs.findIndex(t => t.id === tab.id) + (action === "prevTab" ? -1 : 1) + cur.tabs.length) % cur.tabs.length].id);
                return consume();
            case "closeTab":
                if (!cur || !tab) return false;
                if (!event.repeat) void handleCloseTabs(cur.id, [tab.id]);
                return consume();
            case "renameTab":
                if (!tab) return false;
                if (!event.repeat) handleRenameTab(tab.id);
                return consume();
            case "closePane":
                if (!focusedId) return false;
                if (!event.repeat) void handleClosePane(focusedId);
                return consume();
            case "renamePane": {
                const pane = focusedId && tab ? tab.panes.find(p => p.id === focusedId) : undefined;
                if (!pane) return false;
                if (!event.repeat) {
                    const next = window.prompt("Rename pane (leave empty to reset)", pane.titlePinned ? pane.title : "");
                    if (next !== null) handleRenamePane(pane.id, next);
                }
                return consume();
            }
            case "toggleMaximize":
                if (!focusedId) return false;
                if (!event.repeat) setMaximizedPaneId(prev => prev === focusedId ? null : focusedId);
                return consume();
            case "search":
                if (!focusedId) return false;
                if (!event.repeat) setSearchPaneId(focusedId);
                return consume();
            case "splitLeft": case "splitRight": case "splitUp": case "splitDown":
                if (!focusedId) return false;
                if (!event.repeat) {
                    const dir: TerminalSessionSplitDirection = action === "splitLeft" || action === "splitRight" ? "horizontal" : "vertical";
                    void handleSplitPane(focusedId, dir, undefined, action === "splitLeft" || action === "splitUp");
                }
                return consume();
            case "focusLeft": case "focusRight": case "focusUp": case "focusDown": {
                if (!tab || !focusedId) return false;
                const neighbor = findNeighborPaneId(tab.layout, focusedId, DIRECTION_BY_ACTION[action]!);
                if (neighbor) { setMaximizedPaneId(null); handleFocusPane(neighbor); paneHandlesRef.current.get(neighbor)?.focus(); }
                return consume();
            }
            case "resizeLeft": case "resizeRight": case "resizeUp": case "resizeDown": {
                if (!cur || !tab || !focusedId) return false;
                const resized = resizePaneByDirection(tab.layout, focusedId, DIRECTION_BY_ACTION[action]!, 0.05);
                if (resized) scheduleSync({...cur, tabs: cur.tabs.map(t => t.id === tab.id ? {...t, layout: resized} : t)});
                return consume();
            }
            case "fontZoomIn": case "fontZoomOut": case "fontZoomReset": {
                const h = focusedId ? paneHandlesRef.current.get(focusedId) : undefined;
                if (!h) return false;
                h.setFontSize(action === "fontZoomIn" ? h.getFontSize() + 1 : action === "fontZoomOut" ? h.getFontSize() - 1 : latestRef.current.terminalSettings.fontSize);
                return consume();
            }
        }
    }, [handleClosePane, handleCloseTabs, handleCreateTab, handleFocusPane, handleRenamePane, handleRenameTab, handleSelectTab, handleSplitPane, scheduleSync]);

    useEffect(() => { if (settingsOpen || foldersOpen || switcherOpen) setTabJumpHintActive(false); }, [settingsOpen, foldersOpen, switcherOpen]);

    useEffect(() => {
        const updateJumpHint = (e: KeyboardEvent) => {
            const held = !e.getModifierState("AltGraph") && isTabJumpModifierHeld(e);
            setTabJumpHintActive(prev => prev === held ? prev : held);
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.defaultPrevented) return;
            const target = e.target as HTMLElement | null;
            if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA") && !target.closest(".pane-terminal")) return;
            if (!latestRef.current.settingsOpen && !latestRef.current.foldersOpen && !latestRef.current.switcherOpen) updateJumpHint(e);
            handleShortcutEvent(e);
        };
        const clear = () => setTabJumpHintActive(false);
        const onVis = () => { if (document.hidden) setTabJumpHintActive(false); };
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("keyup", updateJumpHint, true);
        window.addEventListener("blur", clear);
        document.addEventListener("visibilitychange", onVis);
        return () => {
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("keyup", updateJumpHint, true);
            window.removeEventListener("blur", clear);
            document.removeEventListener("visibilitychange", onVis);
        };
    }, [handleShortcutEvent]);

    const openTabContextMenu = useCallback((tabId: string, position: {x: number; y: number}) => {
        const cur = latestRef.current.session;
        if (!cur) return;
        const idx = cur.tabs.findIndex(t => t.id === tabId);
        if (idx < 0) return;
        setTabMenuOps(createTabCloseOperations(cur.tabs, idx, toClose => void handleCloseTabs(cur.id, toClose.map(t => t.id)), [
            {text: "Rename tab", enabled: () => true, onClick: () => handleRenameTab(tabId)},
        ]));
        pendingMenuPosRef.current = position;
    }, [handleCloseTabs, handleRenameTab]);

    useEffect(() => {
        const pos = pendingMenuPosRef.current;
        if (!pos) return;
        pendingMenuPosRef.current = null;
        openTabMenuRef.current(pos.x, pos.y);
    }, [tabMenuOps]);

    const hasMultiNode = (session?.replicas ?? 1) > 1;
    const resolvedShortcuts = useMemo(() => resolveTerminalShortcuts(terminalSettings, isLikelyMac), [terminalSettings]);
    const shortcutTooltip = (id: keyof typeof resolvedShortcuts, label: string) => {
        const key = formatKeyComboString(resolvedShortcuts[id][0] ?? resolvedShortcuts[id][1], isLikelyMac);
        return key ? `${label} (${key})` : label;
    };

    const closeTabTooltip = shortcutTooltip("closeTab", "Close tab");
    const newTabTooltip = shortcutTooltip("newTab", "New tab");
    const helpTooltip = shortcutTooltip("showShortcuts", "Keyboard shortcuts");
    const settingsTooltip = shortcutTooltip("openSettings", "Terminal settings");

    const tabStripItems = useMemo(() => buildTabStripItems({
        tabs: session?.tabs ?? [], procMetaByPane, oscTitleByPane, closeTabTooltip,
        activeTabId: activeTab?.id, activityTabIds, altJumpActive: tabJumpHintActive,
    }), [session?.tabs, procMetaByPane, oscTitleByPane, closeTabTooltip, activeTab?.id, activityTabIds, tabJumpHintActive]);

    const focusActivePane = useCallback(() => {
        window.requestAnimationFrame(() => { if (activePaneId) paneHandlesRef.current.get(activePaneId)?.focus(); });
    }, [activePaneId]);

    const geometryByTabId = useMemo(
        () => new Map((session?.tabs ?? []).map(t => [t.id, computeLayoutGeometry(t.layout, 8)])),
        [session?.tabs],
    );

    const stablePaneEntries = useMemo(() => {
        if (!session) return [];
        return session.tabs
            .flatMap(tab => tab.panes.map(pane => ({tab, pane})))
            .sort((a, b) => (a.pane.createdAt - b.pane.createdAt) || a.pane.id.localeCompare(b.pane.id));
    }, [session]);

    const startGutterDrag = useCallback((
        event: React.PointerEvent<HTMLDivElement>,
        tabId: string,
        path: Array<"first" | "second">,
        direction: TerminalSessionSplitDirection,
        parentBox: LayoutBoxExpr,
    ) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const isHoriz = direction !== "vertical";
        const pLeft = rect.left + axisExprToPx(parentBox.left, rect.width);
        const pTop = rect.top + axisExprToPx(parentBox.top, rect.height);
        const pW = Math.max(1, axisExprToPx(parentBox.width, rect.width));
        const pH = Math.max(1, axisExprToPx(parentBox.height, rect.height));
        startPointerDrag(event, moveEvent => {
            const raw = isHoriz ? (moveEvent.clientX - pLeft) / pW : (moveEvent.clientY - pTop) / pH;
            const cur = latestRef.current.session;
            const tab = cur?.tabs.find(t => t.id === tabId);
            if (cur && tab) scheduleSync({...cur, tabs: cur.tabs.map(t => t.id === tabId ? {...t, layout: updateLayoutSplitRatio(t.layout, path, clampSplitRatio(raw))} : t)});
        });
    }, [scheduleSync]);

    const handleCloseSearch = useCallback(() => setSearchPaneId(null), []);
    const handleToggleMaximize = useCallback((paneId: string) => setMaximizedPaneId(prev => prev === paneId ? null : paneId), []);
    const handleClosePaneCb = useCallback((paneId: string) => { void handleClosePane(paneId); }, [handleClosePane]);
    const handleSplitPaneCb = useCallback((paneId: string, dir: TerminalSessionSplitDirection, rank?: number) => { void handleSplitPane(paneId, dir, rank); }, [handleSplitPane]);

    const tabStripDropTarget: TabStripDropTarget | null = paneDrag?.target
        ? (paneDrag.target.kind === "tab" ? {kind: "tab", tabId: paneDrag.target.tabId}
            : paneDrag.target.kind === "new-tab" ? {kind: "new-tab", insertIndex: paneDrag.target.insertIndex} : null)
        : null;
    const paneDropOverlay = paneDrag?.target?.kind === "pane" ? paneDrag.target : null;
    const activeTabGeometry = activeTab ? geometryByTabId.get(activeTab.id) : undefined;
    const activeTabMaxPaneId = activeTab && maximizedPaneId !== null && activeTab.panes.some(p => p.id === maximizedPaneId) ? maximizedPaneId : null;

    const placement = terminalSettings.tabStripPlacement;
    const isVerticalPlacement = placement === "left" || placement === "right";
    const openSettingsTab = (tab: SettingsTabId) => { setSettingsInitialTab(tab); setSettingsOpen(true); };

    const switcherNode = <TerminalSessionSwitcher
        open={switcherOpen}
        onOpenChange={next => { setSwitcherOpen(next); if (!next) focusActivePane(); }}
        activeSession={session}
        sessions={sessions}
        onSelectSession={handleSelectSession}
        onCreateSession={(jobId, rank) => { void handleCreateSession(jobId, rank); }}
        onRenameSession={handleRenameSession}
        onShutdownSession={sid => { void handleShutdownSession(sid); }}
        onRefreshSessions={() => { void refreshSessionsList(); }}
    />;

    const workspaceThemeStyle = buildTerminalWorkspaceThemeStyle(activeTheme);

    return <div
        className={WorkspaceClass}
        style={workspaceThemeStyle}
        data-terminal-workspace=""
        data-tab-placement={placement}
        data-pane-dragging={paneDrag ? "true" : undefined}
    >
        {isVerticalPlacement ? <VerticalTabSidebar
            placement={placement}
            width={terminalSettings.sidebarWidth}
            onResizeWidth={sidebarWidth => updateTerminalSettings({sidebarWidth})}
            switcher={switcherNode}
            activeSession={session}
            sessions={sessions}
            activeTabId={activeTab?.id}
            activeTabItems={tabStripItems}
            procMetaByPane={procMetaByPane}
            oscTitleByPane={oscTitleByPane}
            closeTabTooltip={closeTabTooltip}
            onSelectSession={handleSelectSession}
            onSelectSessionTab={(sid, tid) => void handleSelectSessionTab(sid, tid)}
            onCreateTabForSession={sid => void handleCreateTab(sid, 0)}
            onCloseSessionTab={(sid, tid) => void handleCloseTabs(sid, [tid])}
            onReorderSessionTabs={handleReorderTabs}
            onTabContextMenu={openTabContextMenu}
            onOpenHelp={() => openSettingsTab("controls")}
            onOpenSettings={() => openSettingsTab("themes")}
            helpTooltip={helpTooltip}
            settingsTooltip={settingsTooltip}
            newTabTooltip={newTabTooltip}
            dropTarget={tabStripDropTarget}
            activeTabsListRef={verticalTabsRef}
        /> : <div className="top-bar">
            {switcherNode}
            <div className="tabs-region" ref={tabsRegionRef}>
                {session ? <TabStrip
                    items={tabStripItems}
                    activeId={activeTab?.id}
                    autoSize={false}
                    disableShortcuts
                    dropTarget={tabStripDropTarget}
                    stripRef={tabStripRef}
                    onActivate={handleSelectTab}
                    onClose={tid => void handleCloseTabs(session.id, [tid])}
                    onContextMenu={openTabContextMenu}
                    onReorder={ids => handleReorderTabs(session.id, ids)}
                /> : <div className="tabs-placeholder" />}
                <IconButton tooltip={helpTooltip} icon="heroQuestionMarkCircle" onClick={() => openSettingsTab("controls")} />
                <IconButton tooltip={settingsTooltip} icon="heroCog6Tooth" onClick={() => openSettingsTab("themes")} />
                {session ? <div className="new-tab-wrap" ref={newTabMenuRef}>
                    <IconButton
                        tooltip={newTabTooltip}
                        icon="heroPlus"
                        ariaExpanded={hasMultiNode ? newTabRankMenuOpen : undefined}
                        onClick={() => { if (hasMultiNode) setNewTabRankMenuOpen(p => !p); else void handleCreateTab(session.id, 0); }}
                    />
                    {newTabRankMenuOpen ? <NodeRankPopover
                        title="New tab on node"
                        replicas={session.replicas}
                        anchorRef={newTabMenuRef}
                        onClose={() => setNewTabRankMenuOpen(false)}
                        onSelectRank={rank => { setNewTabRankMenuOpen(false); void handleCreateTab(session.id, rank); }}
                    /> : null}
                </div> : null}
            </div>
        </div>}

        <div className="workspace-main">
            {connectionState === "replaced" || connectionState === "disconnected" ? <div className="connection-bar">
                <Icon name="heroExclamationTriangle" size={15} />
                <span>{connectionNotice || "Terminal connection disconnected."}</span>
                <Button type="button" color="primaryMain" textColor="fixedWhite" height="25px" onClick={() => setWsReconnectNonce(n => n + 1)}>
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
                        <Button type="button" color="primaryMain" textColor="fixedWhite" onClick={() => setSwitcherOpen(true)}>
                            <Icon name="heroPlus" size={14} /><span>New session</span>
                        </Button>
                    </div>
                ) : <>
                    {stablePaneEntries.map(({tab, pane}) => {
                        const isActiveTab = tab.id === activeTab?.id;
                        const tabActivePaneId = resolveActivePaneId(tab);
                        const tabMaxPaneId = isActiveTab ? activeTabMaxPaneId : null;
                        const isMaxTarget = tabMaxPaneId === pane.id;
                        const hiddenByMax = tabMaxPaneId !== null && !isMaxTarget;
                        const box = geometryByTabId.get(tab.id)?.paneBoxes.get(pane.id);
                        if (!box && !isMaxTarget) return null;

                        const slotStyle: React.CSSProperties = !isActiveTab || hiddenByMax
                            ? {...boxStyle(box!), visibility: "hidden", pointerEvents: "none", zIndex: 0}
                            : isMaxTarget
                                ? {left: 0, top: 0, width: "100%", height: "100%", zIndex: 5}
                                : {...boxStyle(box!), zIndex: 1};
                        const resolvedTitle = resolvePaneDisplayTitle(pane, procMetaByPane[pane.id], oscTitleByPane[pane.id]);

                        return <div key={pane.id} className="pane-slot" data-pane-id={pane.id} data-active-tab-pane={isActiveTab && !hiddenByMax ? "true" : undefined} style={slotStyle}>
                            <TerminalPaneView
                                pane={pane}
                                command={procMetaByPane[pane.id]?.command}
                                displayTitle={resolvedTitle.title}
                                displayPath={resolvedTitle.path}
                                replicas={session.replicas}
                                isFocused={isMaxTarget || pane.id === tabActivePaneId}
                                isMaximized={isMaxTarget}
                                isVisible={isActiveTab && !hiddenByMax}
                                isDraggingSource={paneDrag?.paneId === pane.id}
                                searchOpen={isActiveTab && searchPaneId === pane.id}
                                runtimeInfo={runtimeByPane[pane.id]}
                                keyInterceptor={handleShortcutEvent}
                                onFocus={handleFocusPane}
                                onStartDrag={handleStartPaneDrag}
                                onCloseSearch={handleCloseSearch}
                                onRegisterHandle={handleRegisterHandle}
                                onMeasured={syncAttachedPanes}
                                onData={handlePaneData}
                                onResize={handlePaneResize}
                                onOscTitle={handlePaneOscTitle}
                                onBell={markPaneTabActivity}
                                onRenamePane={handleRenamePane}
                                onSplitPane={handleSplitPaneCb}
                                onToggleMaximize={handleToggleMaximize}
                                onManageFolders={() => setFoldersOpen(true)}
                                onClosePane={handleClosePaneCb}
                            />
                        </div>;
                    })}

                    {activeTab && activeTabMaxPaneId === null && activeTabGeometry ? activeTabGeometry.gutters.map(gutter => <div
                        key={`${activeTab.id}:${gutter.key}`}
                        className="split-gutter-overlay"
                        style={boxStyle(gutter.gutterBox)}
                    >
                        <div
                            className="split-gutter"
                            data-direction={gutter.direction}
                            onPointerDown={e => startGutterDrag(e, activeTab.id, gutter.path, gutter.direction, gutter.parentBox)}
                            onDoubleClick={() => scheduleSync({...session, tabs: session.tabs.map(t => t.id === activeTab.id ? {...t, layout: updateLayoutSplitRatio(t.layout, gutter.path, 0.5)} : t)})}
                        />
                    </div>) : null}

                    {paneDropOverlay ? <div
                        className="pane-drop-overlay"
                        style={{
                            left: `${paneDropOverlay.rect.left}px`,
                            top: `${paneDropOverlay.rect.top}px`,
                            width: `${paneDropOverlay.rect.width}px`,
                            height: `${paneDropOverlay.rect.height}px`,
                        }}
                    /> : null}
                </>}
            </div>
        </div>

        <Operations entityNameSingular="" operations={tabMenuOps} forceEvaluationOnOpen openFnRef={openTabMenuRef} selected={[]} extra={undefined} hidden location="IN_ROW" />

        {paneDrag ? <div
            ref={dragPillRef}
            className="pane-drag-pill"
            style={{transform: `translate3d(${Math.min(paneDrag.clientX + 12, Math.max(8, window.innerWidth - 230))}px, ${Math.min(paneDrag.clientY + 10, Math.max(8, window.innerHeight - 36))}px, 0)`}}
        >
            <span className={`pane-drag-pill-icon ${paneDrag.hasWarning ? "warning" : ""}`}>
                {paneDrag.hasWarning ? <Icon name="heroExclamationTriangle" size={14} /> : <ProcessIcon command={paneDrag.command} size={14} />}
            </span>
            <span className="pane-drag-pill-title">{paneDrag.title}</span>
        </div> : null}

        <TerminalSettingsModal open={settingsOpen} initialTab={settingsInitialTab} onClose={() => { setSettingsOpen(false); focusActivePane(); }} />
        <TerminalFoldersModal open={foldersOpen} session={session} onClose={() => { setFoldersOpen(false); focusActivePane(); }} />
    </div>;
};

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
    ${k}[data-tab-placement="bottom"] .new-tab-wrap .rank-popover {
        top: auto;
        bottom: calc(100% + 6px);
    }
    ${k} .workspace-main {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        display: flex;
        flex-direction: column;
        gap: 8px;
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
    ${k} .tab-strip-item[data-active="false"]:not(:hover) .tab-title-path {
        opacity: 0.72;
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
    ${k} .new-tab-wrap {
        position: relative;
        flex: none;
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

    ${k} .connection-bar {
        flex: none;
        padding: 6px 12px;
        border-radius: 7px;
        border: 1px solid rgba(210,153,34,0.45);
        background: rgba(210,153,34,0.14);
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
        box-shadow: var(--defaultShadow);
        will-change: transform;
    }
    ${k} .pane-drag-pill-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
        flex: none;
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
