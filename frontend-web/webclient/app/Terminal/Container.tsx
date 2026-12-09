import * as React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {useLocation, useNavigate} from "react-router-dom";
import {useDispatch} from "react-redux";
import {Dispatch} from "@reduxjs/toolkit";
import {
    terminalClose,
    terminalCloseTab,
    terminalOpen,
    terminalOpenTab,
    terminalReorderTabs,
    terminalSelectTab,
    terminalUpdateTabProviderId,
    terminalUpdateTabTitle,
    TerminalPageContext,
    TerminalState,
    TerminalTab,
    useTerminalState,
} from "@/Terminal/State";
import {TabStrip, TabStripItem} from "@/ui-components/TabStrip";
import Icon from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import Button from "@/ui-components/Button";
import {injectStyle} from "@/Unstyled";
import {callAPI, noopCall, useCloudAPI} from "@/Authentication/DataHook";
import {Client} from "@/Authentication/HttpClientInstance";
import {b64EncodeUnicode} from "@/Utilities/XHRUtils";
import {BulkResponse} from "@/UCloud";
import JobsApi, {InteractiveSession} from "@/UCloud/JobsApi";
import {
    terminalSessionsApi,
    TerminalSessionDetail,
    TerminalSessionPane,
    TerminalSessionTab,
} from "@/UCloud/TerminalSessionsApi";
import {
    createTerminalWsClient,
    TERMINAL_STATUS_ERROR,
    TERMINAL_STATUS_EXITED,
    TerminalWsClient,
} from "@/Terminal/Protocol";
import {
    createNewTab,
    PaneProcMeta,
    removePaneFromTab,
    resolvePaneDisplayTitle,
} from "@/Terminal/Layout";
import {
    readTerminalProcMetaCache,
    removeTerminalProcMetaCache,
    updateTerminalProcMetaCache,
} from "@/Terminal/ProcMetaCache";
import {ProcessIcon} from "@/Terminal/ProcessIcons";
import {DrawerV2Pane, DrawerV2PaneRuntime} from "@/Terminal/DrawerV2Pane";
import {bulkRequestOf, bulkResponseOf, claimIdleFocus, createKeyboardShortcut, randomUUID, shortUUID} from "@/UtilityFunctions";
import {
    INTEGRATED_TERMINAL_RECONNECT_ATTEMPTS,
    ShellConnectionState,
    ShellWithSession,
} from "@/Applications/Jobs/Shell";
import {ProviderLogo} from "@/Providers/ProviderLogo";
import {TerminalEngineHandle} from "@/Terminal/Engine";
import {Feature, hasFeature} from "@/Features";
import {useBackendFeatures} from "@/Features/backend";
import {
    buildTerminalWorkspaceThemeStyle,
    terminalThemes,
    useTerminalTheme,
} from "@/Terminal/Themes";
import {createTabCloseOperations, startPointerDrag} from "@/Terminal/Shared";
import {
    filterInitialCommandOutput,
    maybeSendInitialCommand,
    PaneInitialCommandState,
    paneInitialCommandState,
} from "@/Terminal/InitialCommand";
import {TerminalSettingsModal} from "@/Terminal/SettingsModal";
import {TerminalFoldersModal} from "@/Terminal/TerminalFoldersModal";
import {
    formatKeyComboString,
    matchesKeyCombo,
    resolveTerminalShortcuts,
    useTerminalSettings,
} from "@/Terminal/Settings";
import {Operation, Operations} from "@/ui-components/Operation";
import {api as FileCollectionsApi, FileCollection} from "@/UCloud/FileCollectionsApi";
import {browseWalletsV2, WalletV2} from "@/Accounting";
import {fetchAll} from "@/Utilities/PageUtilities";
import {pathComponents} from "@/Utilities/FileUtilities";
import {sendFailureNotification} from "@/Notifications";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import AppRoutes from "@/Routes";

const DEFAULT_TERMINAL_SIZE = 400;
const MIN_TERMINAL_SIZE = 180;
const TERMINAL_COLLAPSED_SIZE = 52;

interface DrawerV2PaneConnState {
    offset: number;
    hadData: boolean;
    initialCmd?: PaneInitialCommandState | null;
    initialCommandSent?: boolean;
    pendingSourceHandle?: string;
    resizeTimer?: number;
    lastSentSize?: {cols: number; rows: number};
}

interface DrawerV2PaneEntry {
    drawerId: string;
    session: TerminalSessionDetail;
    tab: TerminalSessionTab;
    pane: TerminalSessionPane;
    paneIndex: number;
    paneCount: number;
}

interface PendingV2FolderTab {
    id: string;
    title: string;
    displayPath?: string;
}

type DrawerConnectionState = "connecting" | "connected" | "disconnected" | "replaced";

function legacyTabId(tab: TerminalTab, index: number): string {
    return `legacy:${tab.uniqueId ?? index}`;
}

function v2DrawerId(sessionId: string, paneId: string): string {
    return `v2:${sessionId}:${paneId}`;
}

function jobIdFromPath(pathname: string): string | null {
    const components = pathname.split("/").filter(Boolean);
    if (components[0] === "jobs" && components[1] === "properties") return components[2] ?? null;
    if (components[0] === "applications" && (components[1] === "shell" || components[1] === "vnc")) {
        return components[2] ?? null;
    }
    return null;
}

function isTerminalWorkspacePath(pathname: string, terminalV2Enabled: boolean): boolean {
    if (pathname === "/terminals" || pathname.startsWith("/terminals/")) return true;
    if (terminalV2Enabled && pathname.startsWith("/applications/shell/")) return true;
    return false;
}

function isNewTerminalShortcut(event: KeyboardEvent): boolean {
    if (!event.altKey) return false;

    const tShortcut = (event.code === "KeyT" || event.key === "t" || event.key === "T") && !event.shiftKey;
    const equalsShortcut = event.code === "Equal" || event.code === "NumpadAdd" || event.key === "=" || event.key === "+";
    return tShortcut || equalsShortcut;
}

function preferredNewTerminalShortcut(): string {
    if (typeof navigator === "undefined") return createKeyboardShortcut("T", ["ctrl", "alt"]);

    const isLinux = /Linux/i.test(navigator.userAgent) || /Linux/i.test(navigator.platform);
    if (!isLinux) return createKeyboardShortcut("T", ["ctrl", "alt"]);

    const languages = [navigator.language, ...(navigator.languages ?? [])];
    const isDanish = languages.some(language => /^da(?:-|$)/i.test(language));
    return createKeyboardShortcut(isDanish ? "+" : "=", ["ctrl", "alt"]);
}

function formatFolderDisplayPath(folder: string, explicitDisplayPath?: string): string {
    if (explicitDisplayPath && explicitDisplayPath.trim().length > 0) return explicitDisplayPath.trim();
    const parts = pathComponents(folder);
    if (parts.length === 0) return "/";
    if (parts.length === 1) return parts[0];
    return parts.slice(-2).join("/");
}

function formatLegacyTabContextPath(tab: TerminalTab): string {
    if (tab.jobId) {
        const shortId = shortUUID(tab.jobId);
        return tab.rank && tab.rank > 0 ? `${shortId} · Node ${tab.rank + 1}` : shortId;
    }
    return formatFolderDisplayPath(tab.folder, tab.displayPath);
}

async function homeDriveFolder(providerId: string): Promise<{folder: string; displayPath: string}> {
    const drives = await fetchAll<FileCollection>(next => callAPI({
        ...FileCollectionsApi.browse({
            filterProvider: providerId,
            itemsPerPage: 250,
            next,
        }),
        projectOverride: "",
    }));
    const homeDrive = drives.find(it =>
        (it as FileCollection & {providerGeneratedId?: string}).providerGeneratedId?.startsWith("h-")
    );
    if (!homeDrive) {
        throw new Error(`No personal home drive was found for provider ${providerId}.`);
    }
    return {
        folder: `/${homeDrive.id}`,
        displayPath: homeDrive.specification.title || "Home",
    };
}

async function resolveNewTerminalLocation(
    state: TerminalState,
    pathname: string,
    search: string,
): Promise<TerminalPageContext> {
    const activeTab = state.tabs[state.activeTab];
    if (activeTab && !activeTab.jobId) {
        return {
            folder: activeTab.folder,
            displayPath: activeTab.displayPath,
            providerId: activeTab.providerId,
        };
    }

    const isFileBrowserPage = pathname === "/files" || pathname === "/files/";
    if (isFileBrowserPage) {
        if (state.pageContext) return state.pageContext;

        const path = new URLSearchParams(search).get("path");
        const collectionId = path == null || path === "/search" ? null : pathComponents(path)[0];
        if (collectionId) {
            const collection = await callAPI(FileCollectionsApi.retrieve({id: collectionId}));
            const parts = pathComponents(path!);
            const driveTitle = collection.specification.title || collectionId;
            const subPath = parts.length > 1 ? `/${parts.slice(1).join("/")}` : "";
            return {
                folder: path!,
                displayPath: `${driveTitle}${subPath}`,
                providerId: collection.specification.product.provider,
            };
        }
    }

    const jobId = jobIdFromPath(pathname);
    if (jobId) {
        const job = await callAPI(JobsApi.retrieve({id: jobId}));
        const providerId = job.specification.product.provider;
        const home = await homeDriveFolder(providerId);
        return {
            folder: home.folder,
            displayPath: home.displayPath,
            providerId,
        };
    }

    const wallets = await fetchAll<WalletV2>(next => callAPI(browseWalletsV2({
        filterType: "STORAGE",
        itemsPerPage: 250,
        next,
    })));
    const wallet = wallets.reduce<WalletV2 | null>((largest, candidate) => {
        const candidateQuota = candidate.activeQuota ?? 0;
        const largestQuota = largest?.activeQuota ?? 0;
        return candidateQuota > largestQuota ? candidate : largest;
    }, null);
    if (!wallet || (wallet.activeQuota ?? 0) <= 0) {
        throw new Error("No active storage quota is available for a terminal.");
    }

    const providerId = wallet.paysFor.provider;
    const home = await homeDriveFolder(providerId);
    return {
        folder: home.folder,
        displayPath: home.displayPath,
        providerId,
    };
}

export const TerminalContainer: React.FunctionComponent = () => {
    const state = useTerminalState();
    const dispatch = useDispatch();
    const location = useLocation();
    const navigate = useNavigate();
    useBackendFeatures();
    const terminalV2Enabled = hasFeature(Feature.TERMINAL_V2);
    const onTerminalWorkspacePage = isTerminalWorkspacePath(location.pathname, terminalV2Enabled);
    const activeTheme = useTerminalTheme();
    const terminalSettings = useTerminalSettings();
    const resolvedShortcuts = useMemo(() => resolveTerminalShortcuts(terminalSettings), [terminalSettings]);

    const termSizeSaved = useRef<number>(DEFAULT_TERMINAL_SIZE);
    const [resizing, setResizing] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [foldersOpen, setFoldersOpen] = useState(false);
    const [searchDrawerId, setSearchDrawerId] = useState<string | null>(null);
    const [legacyConnById, setLegacyConnById] = useState<Record<string, ShellConnectionState>>({});

    const [v2Sessions, setV2Sessions] = useState<TerminalSessionDetail[]>([]);
    const [activeDrawerId, setActiveDrawerId] = useState<string | null>(null);
    const [v2Order, setV2Order] = useState<string[]>([]);
    const [v2ConnStateBySession, setV2ConnStateBySession] = useState<Record<string, DrawerConnectionState>>({});
    const [v2ConnNoticeBySession, setV2ConnNoticeBySession] = useState<Record<string, string>>({});
    const [v2ReconnectNonceBySession, setV2ReconnectNonceBySession] = useState<Record<string, number>>({});
    const [v2ProcMetaByPane, setV2ProcMetaByPane] = useState<Record<string, PaneProcMeta>>(() => {
        const cached = readTerminalProcMetaCache(Client.activeUsername);
        const initial: Record<string, PaneProcMeta> = {};
        for (const [paneId, entry] of Object.entries(cached)) {
            initial[paneId] = {command: entry.command, cwd: entry.cwd, busy: false};
        }
        return initial;
    });
    const [v2OscTitleByPane, setV2OscTitleByPane] = useState<Record<string, string>>({});
    const [v2RuntimeByPane, setV2RuntimeByPane] = useState<Record<string, DrawerV2PaneRuntime>>({});
    const [v2ActivityByPane, setV2ActivityByPane] = useState<Record<string, boolean>>({});
    const [v2PendingFolderTabs, setV2PendingFolderTabs] = useState<PendingV2FolderTab[]>([]);

    const activeLegacyTerminalRef = useRef<TerminalEngineHandle | null>(null);
    const v2HandlesRef = useRef<Map<string, TerminalEngineHandle>>(new Map());
    const v2WsBySessionRef = useRef<Map<string, TerminalWsClient>>(new Map());
    const v2PaneConnRef = useRef<Map<string, DrawerV2PaneConnState>>(new Map());
    const v2SaveChainRef = useRef<Map<string, Promise<void>>>(new Map());
    const v2SessionsRef = useRef<TerminalSessionDetail[]>(v2Sessions);
    v2SessionsRef.current = v2Sessions;
    const activeDrawerIdRef = useRef<string | null>(activeDrawerId);
    activeDrawerIdRef.current = activeDrawerId;

    const terminalRoot = useRef<HTMLDivElement | null>(null);
    const creatingTerminal = useRef(false);
    const consumedFolderTabIdsRef = useRef<Set<string>>(new Set());
    const cancelledPendingFolderTabsRef = useRef<Set<string>>(new Set());
    const wasOnWorkspacePageRef = useRef(onTerminalWorkspacePage);

    const v2PaneEntries = useMemo<DrawerV2PaneEntry[]>(() => {
        const list: DrawerV2PaneEntry[] = [];
        for (const session of v2Sessions) {
            for (const tab of session.tabs ?? []) {
                const panes = tab.panes ?? [];
                panes.forEach((pane, paneIndex) => {
                    list.push({
                        drawerId: v2DrawerId(session.id, pane.id),
                        session,
                        tab,
                        pane,
                        paneIndex,
                        paneCount: panes.length,
                    });
                });
            }
        }
        if (v2Order.length === 0) return list;
        const orderIndex = new Map(v2Order.map((id, i) => [id, i]));
        return [...list].sort((a, b) => {
            const ai = orderIndex.get(a.drawerId) ?? Number.MAX_SAFE_INTEGER;
            const bi = orderIndex.get(b.drawerId) ?? Number.MAX_SAFE_INTEGER;
            if (ai !== bi) return ai - bi;
            return a.pane.createdAt - b.pane.createdAt;
        });
    }, [v2Order, v2Sessions]);

    const legacyTabs = useMemo(() => {
        return state.tabs
            .map((tab, idx) => ({tab, idx, drawerId: legacyTabId(tab, idx)}))
            .filter(entry => !terminalV2Enabled || Boolean(entry.tab.jobId));
    }, [state.tabs, terminalV2Enabled]);

    const allDrawerIds = useMemo(
        () => [
            ...v2PaneEntries.map(e => e.drawerId),
            ...legacyTabs.map(e => e.drawerId),
            ...v2PendingFolderTabs.map(p => p.id),
        ],
        [legacyTabs, v2PaneEntries, v2PendingFolderTabs],
    );

    const effectiveActiveDrawerId = useMemo(() => {
        if (activeDrawerId && allDrawerIds.includes(activeDrawerId)) return activeDrawerId;
        if (legacyTabs.length > 0 && state.activeTab >= 0) {
            const matchedLegacy = legacyTabs.find(e => e.idx === state.activeTab);
            if (matchedLegacy) return matchedLegacy.drawerId;
        }
        return allDrawerIds[0] ?? null;
    }, [activeDrawerId, allDrawerIds, legacyTabs, state.activeTab]);

    const activeV2Entry = useMemo(
        () => v2PaneEntries.find(e => e.drawerId === effectiveActiveDrawerId) ?? null,
        [effectiveActiveDrawerId, v2PaneEntries],
    );
    const activeLegacyEntry = useMemo(
        () => legacyTabs.find(e => e.drawerId === effectiveActiveDrawerId) ?? null,
        [effectiveActiveDrawerId, legacyTabs],
    );
    const activePendingFolderTab = useMemo(
        () => v2PendingFolderTabs.find(p => p.id === effectiveActiveDrawerId) ?? null,
        [effectiveActiveDrawerId, v2PendingFolderTabs],
    );

    const totalTabsCount = allDrawerIds.length;
    const isHidden = totalTabsCount === 0 || onTerminalWorkspacePage;
    const newTerminalShortcut = preferredNewTerminalShortcut();

    const applyDrawerHeight = useCallback((size: number, persist: boolean) => {
        const maxSize = Math.max(MIN_TERMINAL_SIZE, window.innerHeight - 48);
        const clamped = Math.min(Math.max(size, MIN_TERMINAL_SIZE), maxSize);
        if (persist) termSizeSaved.current = clamped;
        document.body.style.setProperty("--termsize", `${clamped}px`);
    }, []);

    useEffect(() => {
        if (isHidden) {
            document.body.style.setProperty("--termsize", "0px");
            return;
        }
        if (state.open) {
            applyDrawerHeight(termSizeSaved.current, true);
        } else {
            document.body.style.setProperty("--termsize", `${TERMINAL_COLLAPSED_SIZE}px`);
        }
    }, [applyDrawerHeight, isHidden, state.open, totalTabsCount]);

    const focusActiveTerminal = useCallback(() => {
        claimIdleFocus();
        window.requestAnimationFrame(() => {
            if (activeV2Entry) {
                v2HandlesRef.current.get(activeV2Entry.pane.id)?.focus();
            } else {
                activeLegacyTerminalRef.current?.focus();
            }
        });
    }, [activeV2Entry]);

    const getV2PaneConn = useCallback((paneId: string): DrawerV2PaneConnState => {
        let conn = v2PaneConnRef.current.get(paneId);
        if (!conn) {
            conn = {offset: 0, hadData: false};
            v2PaneConnRef.current.set(paneId, conn);
        }
        return conn;
    }, []);

    const cleanupV2PaneConn = useCallback((paneId: string) => {
        const conn = v2PaneConnRef.current.get(paneId);
        if (conn?.resizeTimer !== undefined) {
            window.clearTimeout(conn.resizeTimer);
        }
        v2PaneConnRef.current.delete(paneId);
    }, []);

    const findV2Pane = useCallback((paneId: string): TerminalSessionPane | null => {
        for (const session of v2SessionsRef.current) {
            for (const tab of session.tabs ?? []) {
                const pane = (tab.panes ?? []).find(p => p.id === paneId);
                if (pane) return pane;
            }
        }
        return null;
    }, []);

    const syncSessionPanes = useCallback((sessionId: string) => {
        const ws = v2WsBySessionRef.current.get(sessionId);
        if (!ws || !ws.connected) return;
        const session = v2SessionsRef.current.find(s => s.id === sessionId);
        if (!session) return;

        const allPanes = (session.tabs ?? []).flatMap(t => t.panes ?? []);
        const validIds = new Set(allPanes.map(p => p.id));
        for (const attachedId of [...ws.attachedPaneIds]) {
            if (!validIds.has(attachedId)) ws.detachPane(attachedId);
        }

        for (const pane of allPanes) {
            if (ws.attachedPaneIds.has(pane.id)) continue;
            const handle = v2HandlesRef.current.get(pane.id);
            if (!handle || !handle.measured) continue;
            const conn = getV2PaneConn(pane.id);
            const sourceHandle = conn.pendingSourceHandle ?? "";
            conn.pendingSourceHandle = undefined;
            conn.lastSentSize = {cols: handle.cols, rows: handle.rows};
            ws.attachPane(pane.id, pane.rank, handle.cols, handle.rows, pane.backendHandle, conn.offset, sourceHandle, pane.workDir ?? "");
        }
    }, [getV2PaneConn]);

    const persistV2Session = useCallback((next: TerminalSessionDetail) => {
        const nextSessions = v2SessionsRef.current.some(s => s.id === next.id)
            ? v2SessionsRef.current.map(s => s.id === next.id ? next : s)
            : [...v2SessionsRef.current, next];
        v2SessionsRef.current = nextSessions;
        setV2Sessions(nextSessions);

        const prevChain = v2SaveChainRef.current.get(next.id) ?? Promise.resolve();
        const nextChain = prevChain.then(async () => {
            const latest = v2SessionsRef.current.find(s => s.id === next.id) ?? next;
            try {
                const resp = await callAPI(terminalSessionsApi.save({
                    sessionId: latest.id,
                    revision: latest.revision,
                    title: latest.title,
                    activeTabId: latest.activeTabId,
                    tabs: latest.tabs,
                }));
                if (resp.sessionDeleted) {
                    const ws = v2WsBySessionRef.current.get(latest.id);
                    if (ws) {
                        ws.close();
                        v2WsBySessionRef.current.delete(latest.id);
                    }
                    const remaining = v2SessionsRef.current.filter(s => s.id !== latest.id);
                    v2SessionsRef.current = remaining;
                    setV2Sessions(remaining);
                    return;
                }
                if (resp.session) {
                    const saved = resp.session;
                    const updated = v2SessionsRef.current.map(s => s.id === saved.id ? {...s, revision: saved.revision} : s);
                    v2SessionsRef.current = updated;
                    setV2Sessions(updated);
                }
            } catch {
                try {
                    const refreshed = await callAPI(terminalSessionsApi.open({sessionId: latest.id}));
                    const updated = v2SessionsRef.current.map(s => s.id === refreshed.id ? refreshed : s);
                    v2SessionsRef.current = updated;
                    setV2Sessions(updated);
                } catch {
                    const remaining = v2SessionsRef.current.filter(s => s.id !== latest.id);
                    v2SessionsRef.current = remaining;
                    setV2Sessions(remaining);
                }
            }
        });
        v2SaveChainRef.current.set(next.id, nextChain);
    }, []);

    const openV2FolderTab = useCallback(async (
        folder: string,
        title?: string,
        displayPath?: string,
    ) => {
        claimIdleFocus();
        const pendingId = `pending:${randomUUID()}`;
        const pendingTitle = title || formatFolderDisplayPath(folder, displayPath) || "Terminal";
        setV2PendingFolderTabs(prev => [...prev, {id: pendingId, title: pendingTitle, displayPath}]);
        setActiveDrawerId(pendingId);
        dispatch(terminalOpen());

        try {
            const detail = await callAPI(terminalSessionsApi.open({
                folder,
                addTab: true,
                title: title || undefined,
            }));
            const targetTab = detail.tabs.find(t => t.id === detail.activeTabId) ?? detail.tabs[detail.tabs.length - 1];
            if (cancelledPendingFolderTabsRef.current.delete(pendingId)) {
                if (targetTab) {
                    const remainingTabs = detail.tabs.filter(t => t.id !== targetTab.id);
                    const nextActiveTabId = remainingTabs[remainingTabs.length - 1]?.id ?? "";
                    void callAPI(terminalSessionsApi.save({
                        sessionId: detail.id,
                        revision: detail.revision,
                        title: detail.title,
                        activeTabId: nextActiveTabId,
                        tabs: remainingTabs,
                    })).catch(() => {});
                }
                return;
            }
            const targetPane = targetTab?.panes?.[targetTab.panes.length - 1];

            const nextSessions = v2SessionsRef.current.some(s => s.id === detail.id)
                ? v2SessionsRef.current.map(s => s.id === detail.id ? detail : s)
                : [...v2SessionsRef.current, detail];
            v2SessionsRef.current = nextSessions;
            setV2Sessions(nextSessions);
            dispatch(terminalOpen());
            if (targetPane) {
                setActiveDrawerId(v2DrawerId(detail.id, targetPane.id));
            }
            window.requestAnimationFrame(() => syncSessionPanes(detail.id));
        } catch (error) {
            if (cancelledPendingFolderTabsRef.current.delete(pendingId)) return;
            sendFailureNotification(error instanceof Error ? error.message : "Failed to open folder terminal.");
        } finally {
            setV2PendingFolderTabs(prev => prev.filter(p => p.id !== pendingId));
        }
    }, [dispatch, syncSessionPanes]);

    const openV2JobShellTab = useCallback(async (tab: TerminalTab) => {
        const jobId = tab.jobId ?? "";
        if (jobId === "") return;
        claimIdleFocus();
        const pendingId = `pending:${randomUUID()}`;
        setV2PendingFolderTabs(prev => [...prev, {id: pendingId, title: tab.title}]);
        setActiveDrawerId(pendingId);
        dispatch(terminalOpen());

        try {
            const detail = await callAPI(terminalSessionsApi.open({
                jobId,
                rank: tab.rank ?? 0,
                addTab: true,
                title: tab.title,
            }));
            const targetTab = detail.tabs.find(t => t.id === detail.activeTabId) ?? detail.tabs[detail.tabs.length - 1];
            if (cancelledPendingFolderTabsRef.current.delete(pendingId)) {
                if (targetTab) {
                    const remainingTabs = detail.tabs.filter(t => t.id !== targetTab.id);
                    const nextActiveTabId = remainingTabs[remainingTabs.length - 1]?.id ?? "";
                    void callAPI(terminalSessionsApi.save({
                        sessionId: detail.id,
                        revision: detail.revision,
                        title: detail.title,
                        activeTabId: nextActiveTabId,
                        tabs: remainingTabs,
                    })).catch(() => {});
                }
                return;
            }
            const targetPane = targetTab?.panes?.[targetTab.panes.length - 1];
            const patchedTabs = targetTab && targetPane
                ? detail.tabs.map(t => t.id !== targetTab.id ? t : {
                    ...t,
                    panes: t.panes.map(p => p !== targetPane ? p : {
                        ...p,
                        initialCommand: tab.initialCommand,
                        suppressUntil: tab.suppressUntil,
                        clearAfter: tab.clearAfter,
                    }),
                })
                : detail.tabs;
            const patchedDetail = {...detail, tabs: patchedTabs};

            const nextSessions = v2SessionsRef.current.some(s => s.id === detail.id)
                ? v2SessionsRef.current.map(s => s.id === detail.id ? patchedDetail : s)
                : [...v2SessionsRef.current, patchedDetail];
            v2SessionsRef.current = nextSessions;
            setV2Sessions(nextSessions);
            dispatch(terminalOpen());
            if (targetPane) {
                setActiveDrawerId(v2DrawerId(detail.id, targetPane.id));
            }
            persistV2Session(patchedDetail);
            window.requestAnimationFrame(() => syncSessionPanes(detail.id));
        } catch (error) {
            if (cancelledPendingFolderTabsRef.current.delete(pendingId)) return;
            sendFailureNotification(error instanceof Error ? error.message : "Failed to open shell.");
        } finally {
            setV2PendingFolderTabs(prev => prev.filter(p => p.id !== pendingId));
        }
    }, [dispatch, persistV2Session, syncSessionPanes]);

    useEffect(() => {
        if (!terminalV2Enabled) return;
        const legacyEntries = state.tabs.map((tab, idx) => ({tab, idx}));
        if (legacyEntries.length === 0) return;

        for (let i = legacyEntries.length - 1; i >= 0; i--) {
            const {tab, idx} = legacyEntries[i];
            const uid = tab.uniqueId ?? (tab.jobId
                ? `job:${tab.jobId}:${tab.rank ?? 0}:${tab.initialCommand ?? ""}`
                : `${tab.folder}:${idx}`);
            dispatch(terminalCloseTab({tabIdx: idx}));
            if (consumedFolderTabIdsRef.current.has(uid)) continue;
            consumedFolderTabIdsRef.current.add(uid);
            if (tab.jobId) {
                void openV2JobShellTab(tab);
            } else {
                void openV2FolderTab(tab.folder, tab.title, tab.displayPath);
            }
        }
    }, [dispatch, openV2FolderTab, openV2JobShellTab, state.tabs, terminalV2Enabled]);

    useEffect(() => {
        const prevActive = state.tabs[state.activeTab];
        if (prevActive?.jobId) {
            setActiveDrawerId(legacyTabId(prevActive, state.activeTab));
        }
    }, [state.activeTab, state.tabs]);

    const v2SessionIdsKey = useMemo(() => v2Sessions.map(s => s.id).join(","), [v2Sessions]);

    useEffect(() => {
        const wasOnWorkspace = wasOnWorkspacePageRef.current;
        wasOnWorkspacePageRef.current = onTerminalWorkspacePage;
        if (!terminalV2Enabled || onTerminalWorkspacePage || !wasOnWorkspace || v2SessionsRef.current.length === 0) {
            return;
        }

        let cancelled = false;
        void Promise.all(v2SessionsRef.current.map(async s => {
            try {
                return await callAPI(terminalSessionsApi.open({sessionId: s.id}));
            } catch {
                return null;
            }
        })).then(results => {
            if (cancelled) return;
            setV2Sessions(results.filter((s): s is TerminalSessionDetail => s !== null));
        });
        return () => {
            cancelled = true;
        };
    }, [onTerminalWorkspacePage, terminalV2Enabled]);

    useEffect(() => {
        if (!terminalV2Enabled || onTerminalWorkspacePage) {
            for (const ws of v2WsBySessionRef.current.values()) ws.close();
            v2WsBySessionRef.current.clear();
            return;
        }

        const activeIds = new Set(v2Sessions.map(s => s.id));
        for (const [sid, ws] of [...v2WsBySessionRef.current.entries()]) {
            if (!activeIds.has(sid)) {
                ws.close();
                v2WsBySessionRef.current.delete(sid);
            }
        }

        let disposed = false;
        const openForSession = async (sessionId: string) => {
            if (v2WsBySessionRef.current.has(sessionId)) return;
            setV2ConnStateBySession(prev => ({...prev, [sessionId]: "connecting"}));
            setV2ConnNoticeBySession(prev => ({...prev, [sessionId]: ""}));
            try {
                const resp = await callAPI(terminalSessionsApi.connect(sessionId));
                if (disposed || v2WsBySessionRef.current.has(sessionId)) return;
                const wsUrl = `${resp.providerDomain}${resp.wsPath}?usernameHint=${b64EncodeUnicode(Client.activeUsername ?? "")}`;
                const client = createTerminalWsClient(wsUrl, resp.token, {
                    onReady() {
                        setV2ConnStateBySession(prev => ({...prev, [sessionId]: "connected"}));
                        setV2ConnNoticeBySession(prev => ({...prev, [sessionId]: ""}));
                        syncSessionPanes(sessionId);
                    },
                    onClose(reason) {
                        if (v2WsBySessionRef.current.get(sessionId) === client) {
                            v2WsBySessionRef.current.delete(sessionId);
                        }
                        setV2ConnStateBySession(prev => ({...prev, [sessionId]: "disconnected"}));
                        setV2ConnNoticeBySession(prev => ({...prev, [sessionId]: reason || "Terminal connection lost."}));
                    },
                    onReplaced(message) {
                        if (v2WsBySessionRef.current.get(sessionId) === client) {
                            v2WsBySessionRef.current.delete(sessionId);
                        }
                        setV2ConnStateBySession(prev => ({...prev, [sessionId]: "replaced"}));
                        setV2ConnNoticeBySession(prev => ({...prev, [sessionId]: message || "Opened in another tab"}));
                    },
                    onPaneReady(event) {
                        const conn = getV2PaneConn(event.paneId);
                        if (event.baseOffset === 0 && conn.offset > 0) {
                            conn.hadData = false;
                            conn.initialCommandSent = false;
                            conn.initialCmd = undefined;
                            v2HandlesRef.current.get(event.paneId)?.reset();
                        }
                        conn.offset = event.baseOffset;
                        const pane = findV2Pane(event.paneId);
                        if (conn.initialCmd === undefined) conn.initialCmd = pane ? paneInitialCommandState(pane) : null;
                        if (pane) {
                            maybeSendInitialCommand(pane, conn, event.baseOffset, data => client.sendData(event.paneId, data));
                        }
                        const handle = v2HandlesRef.current.get(event.paneId);
                        if (event.resetRequired && conn.hadData) handle?.reset();
                        setV2RuntimeByPane(prev => ({
                            ...prev,
                            [event.paneId]: {
                                warning: event.warning,
                                fallbackShell: event.fallbackShell,
                                error: "",
                            },
                        }));
                    },
                    onPaneData(paneId, data, isReplay) {
                        const conn = getV2PaneConn(paneId);
                        conn.offset += data.byteLength;
                        conn.hadData = true;
                        if (conn.initialCmd != null) {
                            data = filterInitialCommandOutput(conn.initialCmd, data);
                            if (!conn.initialCmd.suppressing) conn.initialCmd = null;
                        }
                        const handle = v2HandlesRef.current.get(paneId);
                        if (!handle || data.length === 0) return;
                        if (isReplay) handle.writeReplay(data);
                        else handle.write(data);
                    },
                    onPaneMeta(event) {
                        setV2ProcMetaByPane(prev => {
                            const existing = prev[event.paneId];
                            if (existing && existing.command === event.command && existing.cwd === event.cwd && existing.busy === event.busy) {
                                return prev;
                            }
                            updateTerminalProcMetaCache(Client.activeUsername, event.paneId, event.command, event.cwd);
                            return {...prev, [event.paneId]: {command: event.command, cwd: event.cwd, busy: event.busy}};
                        });
                        if (event.commandDone && activeDrawerIdRef.current !== v2DrawerId(sessionId, event.paneId)) {
                            setV2ActivityByPane(prev => prev[event.paneId] ? prev : {...prev, [event.paneId]: true});
                        }
                    },
                    onPaneStatus(event) {
                        if (event.statusCode === TERMINAL_STATUS_EXITED) {
                            const current = v2SessionsRef.current.find(s => s.id === sessionId);
                            if (!current) return;
                            const tab = current.tabs.find(t => t.panes.some(p => p.id === event.paneId));
                            if (!tab) return;
                            cleanupV2PaneConn(event.paneId);
                            removeTerminalProcMetaCache(Client.activeUsername, event.paneId);
                            const updatedTab = removePaneFromTab(tab, event.paneId);
                            const nextTabs = updatedTab ? current.tabs.map(t => t.id === tab.id ? updatedTab : t) : current.tabs.filter(t => t.id !== tab.id);
                            const nextActiveTabId = nextTabs.some(t => t.id === current.activeTabId) ? current.activeTabId : (nextTabs[0]?.id ?? "");
                            persistV2Session({...current, tabs: nextTabs, activeTabId: nextActiveTabId});
                        } else if (event.statusCode === TERMINAL_STATUS_ERROR) {
                            setV2RuntimeByPane(prev => ({
                                ...prev,
                                [event.paneId]: {
                                    warning: prev[event.paneId]?.warning ?? "",
                                    fallbackShell: prev[event.paneId]?.fallbackShell ?? false,
                                    error: event.message || "Terminal error",
                                },
                            }));
                        }
                    },
                });
                v2WsBySessionRef.current.set(sessionId, client);
            } catch (error) {
                if (disposed) return;
                setV2ConnStateBySession(prev => ({...prev, [sessionId]: "disconnected"}));
                setV2ConnNoticeBySession(prev => ({
                    ...prev,
                    [sessionId]: error instanceof Error ? error.message : "Failed to connect terminal session.",
                }));
            }
        };

        for (const s of v2Sessions) {
            void openForSession(s.id);
        }

        return () => {
            disposed = true;
        };
    }, [cleanupV2PaneConn, findV2Pane, getV2PaneConn, onTerminalWorkspacePage, persistV2Session, syncSessionPanes, terminalV2Enabled, v2ReconnectNonceBySession, v2SessionIdsKey]);

    useEffect(() => {
        return () => {
            for (const ws of v2WsBySessionRef.current.values()) ws.close();
            v2WsBySessionRef.current.clear();
            for (const conn of v2PaneConnRef.current.values()) {
                if (conn.resizeTimer !== undefined) window.clearTimeout(conn.resizeTimer);
            }
            v2PaneConnRef.current.clear();
        };
    }, []);

    useEffect(() => {
        if (!activeV2Entry) return;
        syncSessionPanes(activeV2Entry.session.id);
        setV2ActivityByPane(prev => prev[activeV2Entry.pane.id] ? {...prev, [activeV2Entry.pane.id]: false} : prev);
    }, [activeV2Entry, syncSessionPanes, v2Sessions]);

    const createNewTerminal = useCallback(async () => {
        if (creatingTerminal.current) return;
        creatingTerminal.current = true;
        claimIdleFocus();
        try {
            if (terminalV2Enabled && activeV2Entry) {
                const session = v2SessionsRef.current.find(s => s.id === activeV2Entry.session.id) ?? activeV2Entry.session;
                const newTab = createNewTab(session.replicas, session.tabs.length, activeV2Entry.pane.rank);
                const newPane = newTab.panes[0];
                const conn = getV2PaneConn(newPane.id);
                conn.pendingSourceHandle = activeV2Entry.pane.backendHandle;
                if (activeV2Entry.pane.initialCommand) {
                    newPane.initialCommand = activeV2Entry.pane.initialCommand;
                    newPane.suppressUntil = activeV2Entry.pane.suppressUntil;
                    newPane.clearAfter = activeV2Entry.pane.clearAfter;
                }
                const nextSession: TerminalSessionDetail = {
                    ...session,
                    activeTabId: newTab.id,
                    tabs: [...session.tabs, newTab],
                };
                persistV2Session(nextSession);
                dispatch(terminalOpen());
                setActiveDrawerId(v2DrawerId(session.id, newPane.id));
                window.requestAnimationFrame(() => syncSessionPanes(session.id));
                return;
            }

            if (activeLegacyEntry?.tab.jobId) {
                const currentTab = activeLegacyEntry.tab;
                dispatch(terminalOpen());
                dispatch(terminalOpenTab({
                    select: true,
                    tab: {
                        title: currentTab.title,
                        folder: currentTab.folder,
                        displayPath: currentTab.displayPath,
                        providerId: currentTab.providerId,
                        jobId: currentTab.jobId,
                        rank: currentTab.rank,
                        initialCommand: currentTab.initialCommand,
                        clearAfter: currentTab.clearAfter,
                        suppressUntil: currentTab.suppressUntil,
                    },
                }));
                return;
            }

            const terminalLocation = await resolveNewTerminalLocation(state, location.pathname, location.search);
            const fallbackTitle = formatFolderDisplayPath(terminalLocation.folder, terminalLocation.displayPath);
            if (terminalV2Enabled) {
                await openV2FolderTab(terminalLocation.folder, fallbackTitle || "Terminal", terminalLocation.displayPath);
                return;
            }

            dispatch(terminalOpen());
            dispatch(terminalOpenTab({
                select: true,
                tab: {
                    title: fallbackTitle || "Terminal",
                    folder: terminalLocation.folder,
                    displayPath: terminalLocation.displayPath,
                    providerId: terminalLocation.providerId,
                },
            }));
        } catch (error) {
            sendFailureNotification(error instanceof Error ? error.message : "Failed to create terminal.");
        } finally {
            creatingTerminal.current = false;
        }
    }, [
        activeLegacyEntry,
        activeV2Entry,
        dispatch,
        getV2PaneConn,
        location.pathname,
        location.search,
        openV2FolderTab,
        persistV2Session,
        state,
        syncSessionPanes,
        terminalV2Enabled,
    ]);

    const onDragStart = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
        if (!state.open || event.button !== 0) return;
        setResizing(true);
        const startSaved = termSizeSaved.current;
        startPointerDrag(
            event,
            moveEvent => {
                applyDrawerHeight(window.innerHeight - moveEvent.clientY, true);
            },
            () => {
                setResizing(false);
                window.requestAnimationFrame(() => {
                    if (activeV2Entry) v2HandlesRef.current.get(activeV2Entry.pane.id)?.fit();
                    else activeLegacyTerminalRef.current?.fit();
                });
            },
            () => {
                setResizing(false);
                applyDrawerHeight(startSaved, true);
            },
        );
    }, [activeV2Entry, applyDrawerHeight, state.open]);

    const resetHeight = useCallback(() => {
        if (!state.open) return;
        applyDrawerHeight(DEFAULT_TERMINAL_SIZE, true);
        window.requestAnimationFrame(() => {
            if (activeV2Entry) v2HandlesRef.current.get(activeV2Entry.pane.id)?.fit();
            else activeLegacyTerminalRef.current?.fit();
        });
    }, [activeV2Entry, applyDrawerHeight, state.open]);

    const toggleOpen = useCallback(() => {
        if (state.open) {
            dispatch(terminalClose());
        } else {
            dispatch(terminalOpen());
            focusActiveTerminal();
        }
    }, [dispatch, focusActiveTerminal, state.open]);

    const popOutEntry = useCallback((drawerId: string | null) => {
        if (!terminalV2Enabled) return;
        if (drawerId?.startsWith("pending:")) return;
        const v2Target = v2PaneEntries.find(e => e.drawerId === drawerId) ?? activeV2Entry;
        if (v2Target) {
            const ws = v2WsBySessionRef.current.get(v2Target.session.id);
            if (ws) {
                ws.close();
                v2WsBySessionRef.current.delete(v2Target.session.id);
            }
            const updatedSession: TerminalSessionDetail = {
                ...v2Target.session,
                activeTabId: v2Target.tab.id,
                tabs: v2Target.session.tabs.map(t => t.id === v2Target.tab.id ? {...t, activePaneId: v2Target.pane.id} : t),
            };
            persistV2Session(updatedSession);
            dispatch(terminalClose());
            navigate(AppRoutes.compute.terminalSession(v2Target.session.id));
            return;
        }

        const legacyTarget = legacyTabs.find(e => e.drawerId === drawerId) ?? activeLegacyEntry;
        dispatch(terminalClose());
        if (legacyTarget?.tab.jobId) {
            navigate(AppRoutes.apps.shell(legacyTarget.tab.jobId, String(legacyTarget.tab.rank ?? 0)));
            return;
        }
        navigate(AppRoutes.compute.terminals());
    }, [activeLegacyEntry, activeV2Entry, dispatch, legacyTabs, navigate, persistV2Session, terminalV2Enabled, v2PaneEntries]);

    const closeDrawerIds = useCallback((idsToClose: string[]) => {
        const idSet = new Set(idsToClose);
        if (allDrawerIds.some(id => !idSet.has(id))) claimIdleFocus();
        setSearchDrawerId(prev => prev && idSet.has(prev) ? null : prev);

        const pendingIdsToClose = v2PendingFolderTabs.filter(p => idSet.has(p.id)).map(p => p.id);
        if (pendingIdsToClose.length > 0) {
            for (const id of pendingIdsToClose) cancelledPendingFolderTabsRef.current.add(id);
            setV2PendingFolderTabs(prev => prev.filter(p => !idSet.has(p.id)));
        }

        const v2BySession = new Map<string, string[]>();
        for (const entry of v2PaneEntries) {
            if (!idSet.has(entry.drawerId)) continue;
            const list = v2BySession.get(entry.session.id) ?? [];
            list.push(entry.pane.id);
            v2BySession.set(entry.session.id, list);
        }

        for (const [sessionId, paneIds] of v2BySession.entries()) {
            const current = v2SessionsRef.current.find(s => s.id === sessionId);
            if (!current) continue;
            const ws = v2WsBySessionRef.current.get(sessionId);
            for (const paneId of paneIds) {
                ws?.shutdownPane(paneId);
                cleanupV2PaneConn(paneId);
                removeTerminalProcMetaCache(Client.activeUsername, paneId);
            }
            const paneIdSet = new Set(paneIds);
            const nextTabs: TerminalSessionTab[] = [];
            for (const tab of current.tabs) {
                let updated: TerminalSessionTab | null = tab;
                for (const pane of tab.panes) {
                    if (paneIdSet.has(pane.id) && updated) {
                        updated = removePaneFromTab(updated, pane.id);
                    }
                }
                if (updated) nextTabs.push(updated);
            }
            const nextActiveTabId = nextTabs.some(t => t.id === current.activeTabId) ? current.activeTabId : (nextTabs[0]?.id ?? "");
            persistV2Session({...current, tabs: nextTabs, activeTabId: nextActiveTabId});
        }

        const legacyIndicesToClose = legacyTabs
            .filter(e => idSet.has(e.drawerId))
            .map(e => e.idx)
            .sort((a, b) => b - a);
        for (const idx of legacyIndicesToClose) {
            dispatch(terminalCloseTab({tabIdx: idx}));
        }
    }, [allDrawerIds, cleanupV2PaneConn, dispatch, legacyTabs, persistV2Session, v2PaneEntries, v2PendingFolderTabs]);

    useEffect(() => {
        if (onTerminalWorkspacePage) return;

        const listener = (e: KeyboardEvent) => {
            if (document.querySelector("[data-terminal-workspace]") !== null) return;
            if (settingsOpen || foldersOpen) return;

            const drawerHasFocus = Boolean(terminalRoot.current && document.activeElement && terminalRoot.current.contains(document.activeElement));
            if (state.open && effectiveActiveDrawerId && drawerHasFocus) {
                const matchesClose = resolvedShortcuts.closePane.some(combo => matchesKeyCombo(e, combo)) ||
                    resolvedShortcuts.closeTab.some(combo => matchesKeyCombo(e, combo));
                if (matchesClose) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!e.repeat) closeDrawerIds([effectiveActiveDrawerId]);
                    return;
                }
            }

            if (!e.ctrlKey && !e.metaKey) return;

            if (isNewTerminalShortcut(e)) {
                e.preventDefault();
                e.stopPropagation();
                void createNewTerminal();
                return;
            }

            if (e.code === "Backquote" && !e.shiftKey && !e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                if (totalTabsCount === 0) {
                    void createNewTerminal();
                } else {
                    if (!state.open) dispatch(terminalOpen());
                    focusActiveTerminal();
                }
                return;
            }
        };

        window.addEventListener("keydown", listener, true);
        return () => window.removeEventListener("keydown", listener, true);
    }, [
        closeDrawerIds,
        createNewTerminal,
        dispatch,
        effectiveActiveDrawerId,
        focusActiveTerminal,
        foldersOpen,
        onTerminalWorkspacePage,
        resolvedShortcuts.closePane,
        resolvedShortcuts.closeTab,
        settingsOpen,
        state.open,
        totalTabsCount,
    ]);

    const activateDrawerId = useCallback((drawerId: string) => {
        claimIdleFocus();
        setActiveDrawerId(drawerId);
        if (!state.open) dispatch(terminalOpen());
        const matchedLegacy = legacyTabs.find(e => e.drawerId === drawerId);
        if (matchedLegacy) {
            dispatch(terminalSelectTab({tabIdx: matchedLegacy.idx}));
        }
        const matchedV2 = v2PaneEntries.find(e => e.drawerId === drawerId);
        if (matchedV2) {
            setV2ActivityByPane(prev => prev[matchedV2.pane.id] ? {...prev, [matchedV2.pane.id]: false} : prev);
        }
    }, [dispatch, legacyTabs, state.open, v2PaneEntries]);

    const handleReorder = useCallback((ids: string[]) => {
        claimIdleFocus();
        const nextV2Ids = ids.filter(id => id.startsWith("v2:"));
        if (nextV2Ids.length > 0) setV2Order(nextV2Ids);
        const nextLegacyUniqueIds = ids
            .filter(id => id.startsWith("legacy:"))
            .map(id => id.slice("legacy:".length));
        if (nextLegacyUniqueIds.length === state.tabs.length && nextLegacyUniqueIds.length > 0) {
            dispatch(terminalReorderTabs({tabIds: nextLegacyUniqueIds}));
        }
    }, [dispatch, state.tabs.length]);

    const [operations, setOperations] = useState<Operation<void>[]>([]);
    const openTabOperationWindow = useRef<(x: number, y: number) => void>(noopCall);
    const pendingTabOperationPosition = useRef<{x: number; y: number} | null>(null);
    const openTabOperations = useCallback((drawerId: string, position: {x: number; y: number}) => {
        const idx = allDrawerIds.indexOf(drawerId);
        if (idx < 0) return;
        const isPendingTab = drawerId.startsWith("pending:");
        const extra: Operation<void>[] = terminalV2Enabled && !isPendingTab ? [{
            text: "Open in Terminals",
            enabled: () => true,
            onClick() {
                popOutEntry(drawerId);
            },
        }] : [];
        const ops: Operation<void>[] = [
            ...createTabCloseOperations(allDrawerIds, idx, toClose => closeDrawerIds(toClose), extra),
            {
                text: "Close all",
                enabled: () => allDrawerIds.length > 0,
                onClick() {
                    closeDrawerIds(allDrawerIds);
                    dispatch(terminalClose());
                },
            },
        ];
        setOperations(ops);
        pendingTabOperationPosition.current = position;
    }, [allDrawerIds, closeDrawerIds, dispatch, popOutEntry, terminalV2Enabled]);

    useEffect(() => {
        const position = pendingTabOperationPosition.current;
        if (!position) return;
        pendingTabOperationPosition.current = null;
        openTabOperationWindow.current(position.x, position.y);
    }, [operations]);

    const handleLegacyConnStateChange = useCallback((id: string, connState: ShellConnectionState) => {
        setLegacyConnById(prev => prev[id] === connState ? prev : {...prev, [id]: connState});
    }, []);

    const handleTerminalKeyIntercept = useCallback((event: KeyboardEvent): boolean => {
        if (event.type !== "keydown") return false;
        const matchesFind = resolvedShortcuts.search.some(combo => matchesKeyCombo(event, combo));
        if (matchesFind && effectiveActiveDrawerId) {
            event.preventDefault();
            event.stopPropagation();
            setSearchDrawerId(effectiveActiveDrawerId);
            return true;
        }
        const matchesClose = resolvedShortcuts.closePane.some(combo => matchesKeyCombo(event, combo)) ||
            resolvedShortcuts.closeTab.some(combo => matchesKeyCombo(event, combo));
        if (matchesClose && effectiveActiveDrawerId) {
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) closeDrawerIds([effectiveActiveDrawerId]);
            return true;
        }
        return false;
    }, [closeDrawerIds, effectiveActiveDrawerId, resolvedShortcuts.closePane, resolvedShortcuts.closeTab, resolvedShortcuts.search]);

    const handleV2RegisterHandle = useCallback((paneId: string, handle: TerminalEngineHandle | null) => {
        if (handle) v2HandlesRef.current.set(paneId, handle);
        else v2HandlesRef.current.delete(paneId);
    }, []);

    const handleV2Measured = useCallback((paneId: string) => {
        for (const session of v2SessionsRef.current) {
            if (session.tabs.some(t => t.panes.some(p => p.id === paneId))) {
                syncSessionPanes(session.id);
                break;
            }
        }
    }, [syncSessionPanes]);

    const handleV2Data = useCallback((paneId: string, data: string) => {
        for (const session of v2SessionsRef.current) {
            if (session.tabs.some(t => t.panes.some(p => p.id === paneId))) {
                v2WsBySessionRef.current.get(session.id)?.sendData(paneId, data);
                break;
            }
        }
    }, []);

    const handleV2Resize = useCallback((paneId: string, cols: number, rows: number) => {
        const conn = getV2PaneConn(paneId);
        if (conn.lastSentSize && conn.lastSentSize.cols === cols && conn.lastSentSize.rows === rows) return;
        if (conn.resizeTimer !== undefined) window.clearTimeout(conn.resizeTimer);
        conn.resizeTimer = window.setTimeout(() => {
            conn.resizeTimer = undefined;
            conn.lastSentSize = {cols, rows};
            for (const session of v2SessionsRef.current) {
                if (session.tabs.some(t => t.panes.some(p => p.id === paneId))) {
                    v2WsBySessionRef.current.get(session.id)?.sendResize(paneId, cols, rows);
                    break;
                }
            }
        }, 50);
    }, [getV2PaneConn]);

    const handleV2OscTitle = useCallback((paneId: string, title: string) => {
        setV2OscTitleByPane(prev => prev[paneId] === title ? prev : {...prev, [paneId]: title});
    }, []);

    const handleV2Bell = useCallback((paneId: string) => {
        const owner = v2SessionsRef.current.find(s => s.tabs.some(t => t.panes.some(p => p.id === paneId)));
        if (!owner) return;
        if (activeDrawerIdRef.current !== v2DrawerId(owner.id, paneId)) {
            setV2ActivityByPane(prev => prev[paneId] ? prev : {...prev, [paneId]: true});
        }
    }, []);

    const workspaceThemeStyle = useMemo(() => buildTerminalWorkspaceThemeStyle(activeTheme), [activeTheme]);

    const tabStripItems = useMemo<TabStripItem[]>(() => {
        const items: TabStripItem[] = [];
        const closeShortcut = formatKeyComboString(
            resolvedShortcuts.closePane[0] ??
            resolvedShortcuts.closePane[1] ??
            resolvedShortcuts.closeTab[0] ??
            resolvedShortcuts.closeTab[1]
        );
        const activeCloseTooltip = closeShortcut ? `Close tab (${closeShortcut})` : "Close tab";

        for (const entry of v2PaneEntries) {
            const {drawerId, session, tab, pane, paneIndex, paneCount} = entry;
            const resolved = resolvePaneDisplayTitle(pane, v2ProcMetaByPane[pane.id], v2OscTitleByPane[pane.id]);
            const primaryTitle = resolved.title || (tab.titlePinned ? tab.title : pane.title) || "Shell";
            const splitLabel = paneCount > 1 ? `${tab.title} (${paneIndex + 1}/${paneCount})` : "";
            const pathParts = [splitLabel, resolved.path].filter(Boolean);
            const subtitle = pathParts.join(" · ");
            const connState = v2ConnStateBySession[session.id];
            const hasActivity = Boolean(v2ActivityByPane[pane.id]) && drawerId !== effectiveActiveDrawerId;

            items.push({
                id: drawerId,
                title: <>
                    <span>{primaryTitle}</span>
                    {subtitle ? <> <span className="tab-title-path">{subtitle}</span></> : null}
                </>,
                tooltip: subtitle ? `${primaryTitle} — ${subtitle}` : primaryTitle,
                icon: <span className="drawer-tab-icon">
                    <ProcessIcon command={v2ProcMetaByPane[pane.id]?.command} size={14} />
                    {connState === "disconnected" || connState === "replaced" ? <span className="drawer-status-dot error" /> : null}
                    {hasActivity ? <span className="drawer-activity-dot" /> : null}
                </span>,
                closeLabel: `Close ${primaryTitle}`,
                closeTooltip: drawerId === effectiveActiveDrawerId ? activeCloseTooltip : "Close tab",
            });
        }

        for (const entry of legacyTabs) {
            const {tab, drawerId} = entry;
            const contextPath = formatLegacyTabContextPath(tab);
            const showPathSuffix = contextPath !== "" && contextPath !== tab.title;
            const connState = legacyConnById[drawerId];
            const statusClass = connState === "disconnected" || connState === "exited"
                ? "error"
                : connState === "reconnecting"
                    ? "warning"
                    : "";

            items.push({
                id: drawerId,
                title: <>
                    <span>{tab.title}</span>
                    {showPathSuffix ? <> <span className="tab-title-path">{contextPath}</span></> : null}
                </>,
                tooltip: showPathSuffix ? `${tab.title} — ${contextPath}` : tab.title,
                icon: <span className="drawer-tab-icon">
                    {tab.jobId
                        ? <Icon name={tab.rank && tab.rank > 0 ? "heroServer" : "heroCommandLine"} size={14} />
                        : (tab.providerId
                            ? <ProviderLogo providerId={tab.providerId} size={15} />
                            : <Icon name="heroFolder" size={14} />)}
                    {statusClass ? <span className={`drawer-status-dot ${statusClass}`} /> : null}
                </span>,
                closeLabel: `Close ${tab.title}`,
                closeTooltip: drawerId === effectiveActiveDrawerId ? activeCloseTooltip : "Close tab",
            });
        }

        for (const pending of v2PendingFolderTabs) {
            const contextPath = pending.displayPath && pending.displayPath !== pending.title ? pending.displayPath : "";
            items.push({
                id: pending.id,
                title: <>
                    <span>{pending.title}</span>
                    <> <span className="tab-title-path">Opening…</span></>
                </>,
                tooltip: contextPath ? `${pending.title} — ${contextPath}` : `${pending.title} — opening terminal`,
                icon: <span className="drawer-tab-icon">
                    <UcxSpinner size={14} />
                </span>,
                closeLabel: `Cancel opening ${pending.title}`,
                closeTooltip: "Cancel opening terminal",
            });
        }

        return items;
    }, [
        effectiveActiveDrawerId,
        legacyConnById,
        legacyTabs,
        resolvedShortcuts.closePane,
        resolvedShortcuts.closeTab,
        v2ActivityByPane,
        v2ConnStateBySession,
        v2OscTitleByPane,
        v2PaneEntries,
        v2PendingFolderTabs,
        v2ProcMetaByPane,
    ]);

    const activeV2ConnState = activeV2Entry ? v2ConnStateBySession[activeV2Entry.session.id] : undefined;
    const activeV2ConnNotice = activeV2Entry ? v2ConnNoticeBySession[activeV2Entry.session.id] : "";

    const drawerStyle = {
        ...workspaceThemeStyle,
        display: isHidden ? "none" : "flex",
    } as React.CSSProperties;

    return <div
        ref={terminalRoot}
        className={DrawerClass}
        style={drawerStyle}
        data-open={state.open ? "true" : "false"}
        data-resizing={resizing ? "true" : undefined}
    >
        <div
            className="drawer-resizer"
            onPointerDown={state.open ? onDragStart : undefined}
            onDoubleClick={resetHeight}
            title={state.open ? "Drag to resize · Double-click to reset" : undefined}
        >
            {state.open ? <span className="drawer-resizer-pill" /> : null}
        </div>

        <div className="drawer-top-bar">
            <div className="drawer-tabs-region">
                <TabStrip
                    items={tabStripItems}
                    activeId={effectiveActiveDrawerId ?? undefined}
                    autoSize={false}
                    shortcutScope={terminalRoot}
                    disableShortcuts={isHidden}
                    onActivate={activateDrawerId}
                    onClose={id => closeDrawerIds([id])}
                    onContextMenu={openTabOperations}
                    onReorder={handleReorder}
                />
            </div>

            <div className="drawer-actions">
                <TooltipV2 tooltip={`New terminal (${newTerminalShortcut})`}>
                    <button type="button" className="drawer-icon-btn" onClick={() => void createNewTerminal()} aria-label="New terminal">
                        <Icon name="heroPlus" size={15} />
                    </button>
                </TooltipV2>

                {terminalV2Enabled && activeV2Entry ? <TooltipV2 tooltip="Attach or detach folders">
                    <button
                        type="button"
                        className="drawer-icon-btn"
                        onClick={() => setFoldersOpen(true)}
                        aria-label="Attach or detach folders"
                    >
                        <Icon name="heroFolderOpen" size={15} />
                    </button>
                </TooltipV2> : null}

                <TooltipV2 tooltip="Terminal settings">
                    <button type="button" className="drawer-icon-btn" onClick={() => setSettingsOpen(true)} aria-label="Terminal settings">
                        <Icon name="heroCog6Tooth" size={15} />
                    </button>
                </TooltipV2>

                {terminalV2Enabled ? <TooltipV2 tooltip="Open in Terminals">
                    <button
                        type="button"
                        className="drawer-icon-btn"
                        onClick={() => popOutEntry(effectiveActiveDrawerId)}
                        aria-label="Open in Terminals"
                    >
                        <Icon name="heroArrowTopRightOnSquare" size={14} />
                    </button>
                </TooltipV2> : null}

                <TooltipV2 tooltip={state.open ? "Collapse terminal drawer" : "Expand terminal drawer"}>
                    <button
                        type="button"
                        className="drawer-icon-btn"
                        onClick={toggleOpen}
                        aria-expanded={state.open}
                        aria-label={state.open ? "Collapse terminal drawer" : "Expand terminal drawer"}
                    >
                        <Icon name={state.open ? "heroChevronDown" : "heroChevronUp"} size={15} />
                    </button>
                </TooltipV2>
            </div>
        </div>

        <Operations
            entityNameSingular=""
            operations={operations}
            forceEvaluationOnOpen={true}
            openFnRef={openTabOperationWindow}
            selected={[]}
            extra={undefined}
            hidden
            location="IN_ROW"
        />

        {state.open && activeV2Entry && (activeV2ConnState === "disconnected" || activeV2ConnState === "replaced") ? (
            <div className="drawer-banner warning">
                <Icon name="heroExclamationTriangle" size={14} />
                <span>{activeV2ConnNotice || "Terminal connection disconnected."}</span>
                <Button
                    type="button"
                    color="primaryMain"
                    textColor="fixedWhite"
                    height="24px"
                    onClick={() => {
                        const sid = activeV2Entry.session.id;
                        setV2ReconnectNonceBySession(prev => ({...prev, [sid]: (prev[sid] ?? 0) + 1}));
                    }}
                >
                    Reconnect here
                </Button>
            </div>
        ) : null}

        <div className="drawer-canvas">
            {v2PaneEntries.map(entry => {
                const isActive = entry.drawerId === effectiveActiveDrawerId;
                const isVisible = state.open && !isHidden && isActive;
                return <DrawerV2Pane
                    key={entry.pane.id}
                    paneId={entry.pane.id}
                    isVisible={isVisible}
                    searchOpen={isVisible && searchDrawerId === entry.drawerId}
                    runtimeInfo={v2RuntimeByPane[entry.pane.id]}
                    keyInterceptor={handleTerminalKeyIntercept}
                    onCloseSearch={() => setSearchDrawerId(prev => prev === entry.drawerId ? null : prev)}
                    onRegisterHandle={handleV2RegisterHandle}
                    onMeasured={handleV2Measured}
                    onData={handleV2Data}
                    onResize={handleV2Resize}
                    onOscTitle={handleV2OscTitle}
                    onBell={handleV2Bell}
                />;
            })}

            {legacyTabs.map(entry => {
                const isActive = entry.drawerId === effectiveActiveDrawerId;
                const isVisible = state.open && !isHidden && isActive;
                return <IndividualLegacyTerminal
                    key={entry.drawerId}
                    tabId={entry.drawerId}
                    tab={entry.tab}
                    tabIdx={entry.idx}
                    isVisible={isVisible}
                    searchOpen={isVisible && searchDrawerId === entry.drawerId}
                    focusedTerminalRef={isActive ? activeLegacyTerminalRef : undefined}
                    keyInterceptor={handleTerminalKeyIntercept}
                    onCloseSearch={() => setSearchDrawerId(prev => prev === entry.drawerId ? null : prev)}
                    onConnectionStateChange={handleLegacyConnStateChange}
                />;
            })}

            {activePendingFolderTab ? <div className="drawer-pending">
                <UcxSpinner size={20} />
                <div className="drawer-pending-text">
                    <strong>{activePendingFolderTab.title}</strong>
                    <span>A terminal is being prepared for you. It will appear here as soon as it is ready.</span>
                </div>
            </div> : null}
        </div>

        <TerminalSettingsModal
            open={settingsOpen}
            initialTab="themes"
            onClose={() => {
                setSettingsOpen(false);
                focusActiveTerminal();
            }}
        />

        <TerminalFoldersModal
            open={foldersOpen}
            session={activeV2Entry?.session ?? null}
            onClose={() => {
                setFoldersOpen(false);
                focusActiveTerminal();
            }}
        />
    </div>;
};

const IndividualLegacyTerminal: React.FunctionComponent<{
    tabId: string;
    tab: TerminalTab;
    tabIdx: number;
    isVisible: boolean;
    searchOpen: boolean;
    focusedTerminalRef?: React.RefObject<TerminalEngineHandle | null>;
    keyInterceptor: (event: KeyboardEvent) => boolean;
    onCloseSearch: () => void;
    onConnectionStateChange: (tabId: string, state: ShellConnectionState) => void;
}> = props => {
    const terminal = useRef<TerminalEngineHandle | null>(null);
    const slotRef = useRef<HTMLDivElement | null>(null);
    const dispatch = useDispatch();
    const [sessionResp, openSession] = useCloudAPI<BulkResponse<InteractiveSession>>(
        {noop: true},
        bulkResponseOf()
    );

    const doReconnect = useCallback(() => {
        if (props.tab.jobId) {
            return openSession(JobsApi.openInteractiveSession(
                bulkRequestOf({id: props.tab.jobId, rank: props.tab.rank ?? 0, sessionType: "SHELL"})
            ));
        }
        return openSession(JobsApi.openTerminalInFolder(
            bulkRequestOf({folder: props.tab.folder}))
        );
    }, [openSession, props.tab.folder, props.tab.jobId, props.tab.rank]);

    const sessionWithProvider = sessionResp.data.responses.length > 0 ? sessionResp.data.responses[0] : null;

    const updateTitle = useCallback((title: string) => {
        const normalizedTitle = title.trim();
        if (normalizedTitle.length === 0 || normalizedTitle === props.tab.title) return;
        dispatch(terminalUpdateTabTitle({tabIdx: props.tabIdx, title: normalizedTitle}));
    }, [dispatch, props.tab.title, props.tabIdx]);

    useEffect(() => {
        if (!props.tab.jobId || !sessionWithProvider) return;
        if (props.tab.providerId === sessionWithProvider.providerId) return;
        dispatch(terminalUpdateTabProviderId({tabIdx: props.tabIdx, providerId: sessionWithProvider.providerId}));
    }, [dispatch, props.tab.jobId, props.tab.providerId, props.tabIdx, sessionWithProvider]);

    useEffect(() => {
        doReconnect();
    }, [doReconnect]);

    const handleConnState = useCallback((connState: ShellConnectionState) => {
        props.onConnectionStateChange(props.tabId, connState);
    }, [props.onConnectionStateChange, props.tabId]);

    return <div
        ref={slotRef}
        className="drawer-pane-slot"
        style={{
            visibility: props.isVisible ? "visible" : "hidden",
            pointerEvents: props.isVisible ? "auto" : "none",
            zIndex: props.isVisible ? 1 : 0,
        }}
    >
        <ShellWithSession
            chrome="pane"
            visible={props.isVisible}
            frameTargetRef={slotRef}
            keyInterceptor={props.keyInterceptor}
            searchOpen={props.searchOpen}
            onCloseSearch={props.onCloseSearch}
            onConnectionStateChange={handleConnState}
            sessionWithProvider={sessionWithProvider}
            connectionError={sessionResp.error?.why}
            xtermRef={terminal}
            focusedTerminalRef={props.focusedTerminalRef}
            autofit={true}
            reconnect={doReconnect}
            maxReconnectAttempts={INTEGRATED_TERMINAL_RECONNECT_ATTEMPTS}
            onTitleChange={updateTitle}
            onRequestClose={() => dispatch(terminalCloseTab({tabIdx: props.tabIdx}))}
            jobId={props.tab.jobId}
            initialCommand={props.tab.initialCommand}
            clearAfter={props.tab.clearAfter}
            suppressUntil={props.tab.suppressUntil}
        />
    </div>;
};

const DrawerClass = injectStyle("terminal-drawer", k => `
    ${k} {
        position: fixed;
        bottom: 0;
        left: var(--currentSidebarStickyWidth);
        width: calc(100vw - var(--currentSidebarStickyWidth));
        height: var(--termsize, 0px);
        max-height: calc(100vh - 48px);
        display: flex;
        flex-direction: column;
        background: var(--ws-bg, ${terminalThemes.light.background});
        color: var(--ws-fg, var(--textPrimary));
        border-top: 1px solid var(--ws-border, var(--borderColor));
        box-sizing: border-box;
        font-family: var(--sansSerif);
        user-select: none;
        -webkit-user-select: none;
        z-index: 20;
    }
    html.dark ${k} {
        background: var(--ws-bg, ${terminalThemes.dark.background});
    }
    ${k}[data-resizing="true"],
    ${k}[data-resizing="true"] * {
        cursor: row-resize !important;
        user-select: none !important;
        -webkit-user-select: none !important;
    }

    ${k} .drawer-resizer {
        position: relative;
        flex: none;
        height: 8px;
        width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        touch-action: none;
    }
    ${k}[data-open="true"] .drawer-resizer {
        cursor: row-resize;
    }
    ${k} .drawer-resizer-pill {
        width: 36px;
        height: 3px;
        border-radius: 999px;
        background: var(--ws-border, var(--borderColor));
        transition: background-color 120ms ease, width 120ms ease;
    }
    ${k}[data-open="true"] .drawer-resizer:hover .drawer-resizer-pill,
    ${k}[data-resizing="true"] .drawer-resizer-pill {
        width: 52px;
        background: var(--linkColor);
    }

    ${k} .drawer-top-bar {
        flex: none;
        height: 44px;
        padding: 2px 8px 6px;
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        box-sizing: border-box;
    }
    ${k}[data-open="false"] .drawer-resizer {
        display: none;
    }
    ${k}[data-open="false"] .drawer-top-bar {
        height: 100%;
        padding: 0 8px;
    }
    ${k} .drawer-tabs-region {
        flex: 1 1 auto;
        min-width: 0;
        height: 36px;
        display: flex;
        align-items: center;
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

    ${k} .drawer-tab-icon {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        line-height: 0;
    }
    ${k} .drawer-status-dot {
        position: absolute;
        bottom: -2px;
        right: -2px;
        width: 6px;
        height: 6px;
        border-radius: 999px;
        box-shadow: 0 0 0 1.5px var(--ws-bg, var(--backgroundDefault));
    }
    ${k} .drawer-status-dot.warning {
        background: #d29922;
    }
    ${k} .drawer-status-dot.error {
        background: #f85149;
    }
    ${k} .drawer-activity-dot {
        position: absolute;
        top: -2px;
        right: -3px;
        width: 6px;
        height: 6px;
        border-radius: 999px;
        background: var(--linkColor);
        box-shadow: 0 0 0 1.5px var(--ws-bg, var(--backgroundDefault));
    }

    ${k} .drawer-actions {
        flex: none;
        display: flex;
        align-items: center;
        gap: 3px;
    }
    ${k} .drawer-icon-btn {
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: background-color 120ms ease, color 120ms ease;
    }
    ${k} .drawer-icon-btn:hover {
        background: var(--ws-hover, var(--rowHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .drawer-banner {
        flex: none;
        padding: 5px 10px;
        display: flex;
        align-items: center;
        gap: 8px;
        font-family: var(--sansSerif);
        font-size: 12px;
        color: var(--ws-fg, var(--textPrimary));
    }
    ${k} .drawer-banner.warning {
        background: rgba(210, 153, 34, 0.14);
        border-top: 1px solid rgba(210, 153, 34, 0.35);
        border-bottom: 1px solid rgba(210, 153, 34, 0.35);
    }
    ${k} .drawer-banner.error {
        background: rgba(229, 83, 75, 0.14);
        border-top: 1px solid rgba(229, 83, 75, 0.35);
        border-bottom: 1px solid rgba(229, 83, 75, 0.35);
    }
    ${k} .drawer-banner span {
        flex: 1;
    }

    ${k} .drawer-canvas {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        min-width: 0;
    }
    ${k}[data-open="false"] .drawer-canvas {
        display: none;
    }
    ${k} .drawer-pending {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        padding: 16px;
        box-sizing: border-box;
        color: var(--ws-fg-secondary, var(--textSecondary));
        font-family: var(--sansSerif);
        font-size: 13px;
        text-align: left;
    }
    ${k} .drawer-pending-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        max-width: 520px;
    }
    ${k} .drawer-pending-text strong {
        color: var(--ws-fg, var(--textPrimary));
        font-weight: 600;
    }
    ${k} .drawer-pane-slot {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
    }
    ${k} .drawer-pane-body {
        position: relative;
        flex: 1 1 auto;
        min-height: 0;
        min-width: 0;
        padding: 2px 8px 6px;
        box-sizing: border-box;
        overflow: hidden;
    }
    ${k} .drawer-pane-terminal {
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
    ${k} .drawer-pane-terminal canvas {
        display: block;
    }
`);
