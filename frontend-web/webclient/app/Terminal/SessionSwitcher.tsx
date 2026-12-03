import * as React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Button from "@/ui-components/Button";
import Icon from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import Warning from "@/ui-components/Warning";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {TerminalSessionDetail, TerminalSessionSummary} from "@/UCloud/TerminalSessionsApi";
import JobsApi, {ComputeSupport, Job} from "@/UCloud/JobsApi";
import * as AppStore from "@/Applications/AppStoreApi";
import {callAPI} from "@/Authentication/DataHook";
import {bulkRequestOf, shortUUID} from "@/UtilityFunctions";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";
import AppRoutes from "@/Routes";
import {SafeLogo} from "@/Applications/AppToolLogo";
import {formatKeyComboString, matchesKeyCombo, resolveTerminalShortcuts, useTerminalSettings} from "@/Terminal/Settings";

const appGroupTitleCache = new Map<number, string>();
const appGroupTitleInFlight = new Map<number, Promise<string | null>>();

function fetchAppGroupTitle(groupId: number): Promise<string | null> {
    const cached = appGroupTitleCache.get(groupId);
    if (cached !== undefined) return Promise.resolve(cached);
    const existing = appGroupTitleInFlight.get(groupId);
    if (existing) return existing;

    const promise = callAPI(AppStore.retrieveGroup({id: groupId, ...AppStore.defaultCatalogDiscovery}))
        .then(group => {
            const title = group?.specification?.title?.trim() ?? "";
            if (title) {
                appGroupTitleCache.set(groupId, title);
                return title;
            }
            return null;
        })
        .catch(() => null)
        .finally(() => { appGroupTitleInFlight.delete(groupId); });

    appGroupTitleInFlight.set(groupId, promise);
    return promise;
}

function formatJobDisplayName(job: Job | undefined, groupTitlesById: Record<number, string>, fallbackTitle: string): string {
    const meta = job?.status.resolvedApplication?.metadata;
    const groupId = meta?.groupId ?? meta?.group?.metadata.id;
    const groupTitle =
        meta?.group?.specification.title?.trim() ||
        (groupId != null ? (groupTitlesById[groupId] ?? appGroupTitleCache.get(groupId))?.trim() : "");
    const flavor = meta?.flavorName?.trim() ?? "";
    if (groupTitle) return flavor && flavor.toLowerCase() !== "default" ? `${groupTitle} ${flavor}` : groupTitle;
    return meta?.title?.trim() || fallbackTitle;
}

const ONE_HOUR_MS = 60 * 60 * 1000;
const EXTEND_PRESETS = [
    {hours: 1, label: "+1 hour", short: "+1h"},
    {hours: 8, label: "+8 hours", short: "+8h"},
    {hours: 24, label: "+24 hours", short: "+24h"},
] as const;

type SubmenuKind = "new-session" | "extend-time";

interface SessionGroup {
    jobId: string;
    jobTitle: string;
    applicationTitle: string;
    sessions: TerminalSessionSummary[];
}

type MainMenuEntry =
    | {id: string; kind: "session"; session: TerminalSessionSummary}
    | {id: "new-session"; kind: "submenu"; submenu: "new-session"}
    | {id: "extend-time"; kind: "submenu"; submenu: "extend-time"}
    | {id: "view-job"; kind: "view-job"}
    | {id: "rename-session"; kind: "rename-session"}
    | {id: "shutdown-session"; kind: "shutdown-session"};

function jobExpiresAt(job: Job | undefined): number | undefined {
    const expiresAt = job?.status.expiresAt;
    return typeof expiresAt === "number" && expiresAt > 0 ? expiresAt : undefined;
}

function jobSupportsExtension(job: Job | undefined): boolean {
    if (!job || jobExpiresAt(job) === undefined) return false;
    const backend = job.status.resolvedApplication?.invocation.tool.tool?.description.backend;
    const support = job.status.resolvedSupport?.support as ComputeSupport | undefined;
    if (!support) return false;
    if (backend === "DOCKER") return support.docker?.timeExtension === true;
    if (backend === "VIRTUAL_MACHINE") return support.virtualMachine?.timeExtension === true;
    if (backend === "NATIVE") return support.native?.timeExtension === true;
    return false;
}

function formatTimeLeft(ms: number, detailed = false): string {
    if (ms <= 0) return detailed ? "0m 0s" : "Expired";
    const totalSeconds = Math.floor(ms / 1000);
    const totalMinutes = Math.floor(totalSeconds / 60);
    const totalHours = Math.floor(totalMinutes / 60);
    const remMinutes = totalMinutes % 60;
    const remSeconds = totalSeconds % 60;
    if (!detailed) {
        const days = Math.floor(totalHours / 24);
        if (days > 0) {
            const remHours = totalHours % 24;
            return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
        }
        if (totalHours > 0) return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
        if (totalMinutes >= 10) return `${totalMinutes}m`;
    } else if (totalHours > 0) {
        return `${totalHours}h ${remMinutes}m`;
    }
    return totalMinutes > 0 ? `${totalMinutes}m ${remSeconds}s` : `${remSeconds}s`;
}

function MenuFilterInput({
    inputRef,
    value,
    placeholder,
    ariaLabel,
    clearLabel,
    iconSize = 14,
    onFocus,
    onChange,
    onClear,
}: {
    inputRef: React.RefObject<HTMLInputElement | null>;
    value: string;
    placeholder: string;
    ariaLabel: string;
    clearLabel: string;
    iconSize?: number;
    onFocus?: () => void;
    onChange: (value: string) => void;
    onClear: () => void;
}): React.ReactNode {
    return <div className="menu-filter">
        <Icon name="heroMagnifyingGlass" size={iconSize} className="filter-icon" />
        <input
            ref={inputRef}
            type="text"
            className="filter-input"
            placeholder={placeholder}
            value={value}
            onFocus={onFocus}
            onChange={e => onChange(e.target.value)}
            aria-label={ariaLabel}
        />
        {value ? <button type="button" className="icon-btn-sm" tabIndex={-1} onClick={onClear} aria-label={clearLabel}>
            <Icon name="heroXMark" size={12} />
        </button> : null}
    </div>;
}

export const TerminalSessionSwitcher = React.memo(function TerminalSessionSwitcher({
    open,
    onOpenChange,
    activeSession,
    sessions,
    onSelectSession,
    onCreateSession,
    onRenameSession,
    onShutdownSession,
    onRefreshSessions,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    activeSession: TerminalSessionDetail | null;
    sessions: TerminalSessionSummary[];
    onSelectSession: (sessionId: string) => void;
    onCreateSession: (jobId: string, rank?: number) => void;
    onRenameSession: (sessionId: string, title: string) => void;
    onShutdownSession: (sessionId: string) => void;
    onRefreshSessions: () => void;
}): React.ReactNode {
    const rootRef = useRef<HTMLDivElement | null>(null);
    const menuRef = useRef<HTMLDivElement | null>(null);
    const searchRef = useRef<HTMLInputElement | null>(null);
    const subSearchRef = useRef<HTMLInputElement | null>(null);
    const renameInputRef = useRef<HTMLInputElement | null>(null);
    const cancelShutdownRef = useRef<HTMLButtonElement | null>(null);
    const confirmShutdownRef = useRef<HTMLButtonElement | null>(null);
    const mainItemRefs = useRef<Map<string, HTMLElement>>(new Map());
    const subItemRefs = useRef<Map<number, HTMLElement>>(new Map());
    const newSessionTriggerRef = useRef<HTMLButtonElement | null>(null);
    const extendTriggerRef = useRef<HTMLButtonElement | null>(null);

    const terminalSettings = useTerminalSettings();
    const switcherBindings = useMemo(() => resolveTerminalShortcuts(terminalSettings).sessionSwitcher, [terminalSettings]);
    const switcherShortcutHint = formatKeyComboString(switcherBindings[0] ?? switcherBindings[1]);

    const [filter, setFilter] = useState("");
    const [jobFilter, setJobFilter] = useState("");
    const [runningJobs, setRunningJobs] = useState<Job[]>([]);
    const [groupTitlesById, setGroupTitlesById] = useState<Record<number, string>>(() => Object.fromEntries(appGroupTitleCache.entries()));
    const [jobsLoaded, setJobsLoaded] = useState(false);
    const [loadingJobs, setLoadingJobs] = useState(false);
    const [extending, setExtending] = useState(false);
    const [optimisticExpiryByJob, setOptimisticExpiryByJob] = useState<Record<string, number>>({});
    const [now, setNow] = useState(() => Date.now());

    const [activeIndex, setActiveIndex] = useState(0);
    const [openSubmenu, setOpenSubmenu] = useState<SubmenuKind | null>(null);
    const [submenuTop, setSubmenuTop] = useState(0);
    const [submenuKeyboardFocused, setSubmenuKeyboardFocused] = useState(false);
    const [subActiveIndex, setSubActiveIndex] = useState(0);
    const [renaming, setRenaming] = useState(false);
    const [renameValue, setRenameValue] = useState("");
    const [confirmShutdown, setConfirmShutdown] = useState(false);

    const fetchRunningJobs = useCallback(async () => {
        setLoadingJobs(true);
        try {
            const page = await callAPI(JobsApi.browse({
                itemsPerPage: 100,
                filterState: "RUNNING",
                includeApplication: true,
                includeSupport: true,
            }));
            const items = page?.items ?? [];
            setRunningJobs(items);
            setOptimisticExpiryByJob(prev => {
                if (Object.keys(prev).length === 0) return prev;
                const next = {...prev};
                for (const job of items) {
                    const opt = next[job.id];
                    if (opt !== undefined && (jobExpiresAt(job) ?? 0) >= opt - 60_000) delete next[job.id];
                }
                return next;
            });
        } catch {} finally {
            setJobsLoaded(true);
            setLoadingJobs(false);
        }
    }, []);

    useEffect(() => {
        void fetchRunningJobs();
        const id = window.setInterval(() => { void fetchRunningJobs(); }, 60_000);
        return () => window.clearInterval(id);
    }, [activeSession?.jobId, fetchRunningJobs]);

    const jobsById = useMemo(() => new Map(runningJobs.map(j => [j.id, j])), [runningJobs]);

    useEffect(() => {
        const missingGroupIds = new Set<number>();
        const inlineTitles: Record<number, string> = {};
        for (const job of runningJobs) {
            const meta = job.status.resolvedApplication?.metadata;
            const groupId = meta?.groupId ?? meta?.group?.metadata.id;
            if (groupId == null) continue;
            const inlineTitle = meta?.group?.specification.title?.trim();
            if (inlineTitle) {
                appGroupTitleCache.set(groupId, inlineTitle);
                if (groupTitlesById[groupId] !== inlineTitle) inlineTitles[groupId] = inlineTitle;
            } else if (!appGroupTitleCache.has(groupId)) {
                missingGroupIds.add(groupId);
            } else if (groupTitlesById[groupId] === undefined) {
                inlineTitles[groupId] = appGroupTitleCache.get(groupId)!;
            }
        }
        if (Object.keys(inlineTitles).length > 0) setGroupTitlesById(prev => ({...prev, ...inlineTitles}));
        if (missingGroupIds.size === 0) return;

        let cancelled = false;
        void Promise.all([...missingGroupIds].map(async id => {
            const title = await fetchAppGroupTitle(id);
            return title ? [id, title] as const : null;
        })).then(results => {
            if (cancelled) return;
            const resolved: Record<number, string> = {};
            for (const entry of results) {
                if (entry) resolved[entry[0]] = entry[1];
            }
            if (Object.keys(resolved).length > 0) setGroupTitlesById(prev => ({...prev, ...resolved}));
        });
        return () => { cancelled = true; };
    }, [groupTitlesById, runningJobs]);

    const getJobExpiresAt = useCallback((jobId: string | undefined): number | undefined => {
        if (!jobId) return undefined;
        const opt = optimisticExpiryByJob[jobId];
        const srv = jobExpiresAt(jobsById.get(jobId));
        if (opt !== undefined && srv !== undefined) return Math.max(opt, srv);
        return opt ?? srv;
    }, [jobsById, optimisticExpiryByJob]);

    const activeJob = activeSession ? jobsById.get(activeSession.jobId) : undefined;
    const activeExpiresAt = getJobExpiresAt(activeSession?.jobId);
    const activeTimeLeftMs = activeExpiresAt !== undefined ? activeExpiresAt - now : undefined;
    const activeIsExpiringSoon = activeTimeLeftMs !== undefined && activeTimeLeftMs < ONE_HOUR_MS;
    const activeCanExtend = Boolean(activeSession && activeExpiresAt !== undefined && jobSupportsExtension(activeJob));

    useEffect(() => {
        if (activeExpiresAt === undefined && !runningJobs.some(j => jobExpiresAt(j) !== undefined)) return;
        const intervalMs = open || activeIsExpiringSoon ? 1000 : 15_000;
        setNow(Date.now());
        const id = window.setInterval(() => setNow(Date.now()), intervalMs);
        return () => window.clearInterval(id);
    }, [activeExpiresAt, activeIsExpiringSoon, open, runningJobs]);

    const sortedRunningJobs = useMemo(() => {
        const needle = jobFilter.trim().toLowerCase();
        return runningJobs
            .filter(job => {
                if (!needle) return true;
                const label = job.specification.name?.trim() || "";
                const appName = formatJobDisplayName(job, groupTitlesById, job.status.resolvedApplication?.metadata.title ?? job.specification.application.name);
                return `${label} ${appName} ${job.id} ${shortUUID(job.id)}`.toLowerCase().includes(needle);
            })
            .sort((a, b) => ((b.status.startedAt ?? b.createdAt ?? 0) - (a.status.startedAt ?? a.createdAt ?? 0)) || a.id.localeCompare(b.id));
    }, [groupTitlesById, jobFilter, runningJobs]);

    const groupedSessions = useMemo<SessionGroup[]>(() => {
        const needle = filter.trim().toLowerCase();
        const byJob = new Map<string, SessionGroup>();
        for (const item of sessions) {
            const displayGroup = item.isFolderShell
                ? item.jobTitle
                : formatJobDisplayName(jobsById.get(item.jobId), groupTitlesById, item.applicationTitle || item.jobTitle);
            if (needle) {
                const hay = `${item.title} ${displayGroup} ${item.jobTitle} ${item.jobId} ${shortUUID(item.jobId)} ${item.applicationTitle}`.toLowerCase();
                if (!hay.includes(needle)) continue;
            }
            let group = byJob.get(item.jobId);
            if (!group) {
                group = {jobId: item.jobId, jobTitle: item.jobTitle, applicationTitle: displayGroup, sessions: []};
                byJob.set(item.jobId, group);
            }
            group.sessions.push(item);
        }
        const list = [...byJob.values()];
        for (const g of list) g.sessions.sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id));
        return list.sort((a, b) => ((a.sessions[0]?.createdAt ?? 0) - (b.sessions[0]?.createdAt ?? 0)) || a.jobId.localeCompare(b.jobId));
    }, [sessions, filter, groupTitlesById, jobsById]);

    const orderedVisibleSessions = useMemo(() => groupedSessions.flatMap(g => g.sessions), [groupedSessions]);
    const sessionNumberById = useMemo(() => new Map(orderedVisibleSessions.slice(0, 9).map((s, i) => [s.id, i + 1])), [orderedVisibleSessions]);

    const mainEntries = useMemo<MainMenuEntry[]>(() => {
        const entries: MainMenuEntry[] = orderedVisibleSessions.map(session => ({id: `session:${session.id}`, kind: "session", session}));
        entries.push({id: "new-session", kind: "submenu", submenu: "new-session"});
        if (activeSession) {
            if (activeCanExtend) entries.push({id: "extend-time", kind: "submenu", submenu: "extend-time"});
            entries.push(
                {id: "view-job", kind: "view-job"},
                {id: "rename-session", kind: "rename-session"},
                {id: "shutdown-session", kind: "shutdown-session"},
            );
        }
        return entries;
    }, [activeCanExtend, activeSession, orderedVisibleSessions]);

    useEffect(() => {
        if (activeIndex >= mainEntries.length) setActiveIndex(Math.max(0, mainEntries.length - 1));
    }, [activeIndex, mainEntries.length]);

    const submenuItemCount = openSubmenu === "new-session"
        ? sortedRunningJobs.length
        : openSubmenu === "extend-time"
            ? EXTEND_PRESETS.length
            : 0;

    useEffect(() => {
        if (subActiveIndex >= submenuItemCount) setSubActiveIndex(Math.max(0, submenuItemCount - 1));
    }, [subActiveIndex, submenuItemCount]);

    useEffect(() => {
        if (!open) {
            setFilter("");
            setJobFilter("");
            setOpenSubmenu(null);
            setSubmenuKeyboardFocused(false);
            setSubActiveIndex(0);
            setRenaming(false);
            setConfirmShutdown(false);
            return;
        }
        onRefreshSessions();
        void fetchRunningJobs();
        const initialIdx = activeSession
            ? mainEntries.findIndex(e => e.kind === "session" && e.session.id === activeSession.id)
            : 0;
        setActiveIndex(initialIdx >= 0 ? initialIdx : 0);
        window.requestAnimationFrame(() => searchRef.current?.focus());

        const onPointerDown = (e: MouseEvent) => { if (!rootRef.current?.contains(e.target as Node)) onOpenChange(false); };
        const onWindowKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape" && !rootRef.current?.contains(e.target as Node)) {
                e.preventDefault();
                e.stopPropagation();
                onOpenChange(false);
            }
        };
        window.addEventListener("mousedown", onPointerDown);
        window.addEventListener("keydown", onWindowKeyDown, true);
        return () => {
            window.removeEventListener("mousedown", onPointerDown);
            window.removeEventListener("keydown", onWindowKeyDown, true);
        };
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const entry = mainEntries[activeIndex];
        if (entry) mainItemRefs.current.get(entry.id)?.scrollIntoView({block: "nearest"});
    }, [activeIndex, mainEntries, open]);

    useEffect(() => {
        if (openSubmenu) subItemRefs.current.get(subActiveIndex)?.scrollIntoView({block: "nearest"});
    }, [openSubmenu, subActiveIndex]);

    const positionAndOpenSubmenu = useCallback((kind: SubmenuKind, focusKeyboard: boolean) => {
        const triggerEl = kind === "new-session" ? newSessionTriggerRef.current : extendTriggerRef.current;
        const menuEl = menuRef.current;
        if (triggerEl && menuEl) {
            setSubmenuTop(Math.max(0, triggerEl.getBoundingClientRect().top - menuEl.getBoundingClientRect().top - 4));
        }
        setOpenSubmenu(kind);
        setSubActiveIndex(0);
        setSubmenuKeyboardFocused(focusKeyboard);
        if (kind === "new-session" && focusKeyboard) {
            window.requestAnimationFrame(() => subSearchRef.current?.focus());
        }
    }, []);

    const closeSubmenu = useCallback((restoreFilterFocus = true) => {
        setOpenSubmenu(null);
        setSubmenuKeyboardFocused(false);
        setJobFilter("");
        if (restoreFilterFocus) window.requestAnimationFrame(() => searchRef.current?.focus());
    }, []);

    const handleExtendJob = useCallback(async (hours: number) => {
        if (!activeSession || extending || activeExpiresAt === undefined) return;
        const jobId = activeSession.jobId;
        const nextExpiresAt = Math.max(Date.now(), activeExpiresAt) + hours * ONE_HOUR_MS;
        setExtending(true);
        setOptimisticExpiryByJob(prev => ({...prev, [jobId]: nextExpiresAt}));
        try {
            await callAPI(JobsApi.extend(bulkRequestOf({jobId, requestedTime: {hours, minutes: 0, seconds: 0}})));
            sendSuccessNotification(`Extended job by ${hours} hour${hours === 1 ? "" : "s"}.`);
            void fetchRunningJobs();
        } catch {
            setOptimisticExpiryByJob(prev => {
                const next = {...prev};
                if (next[jobId] === nextExpiresAt) delete next[jobId];
                return next;
            });
            sendFailureNotification("Could not extend job time.");
        } finally {
            setExtending(false);
        }
    }, [activeExpiresAt, activeSession, extending, fetchRunningJobs]);

    const startRenaming = useCallback(() => {
        if (!activeSession) return;
        setOpenSubmenu(null);
        setSubmenuKeyboardFocused(false);
        setConfirmShutdown(false);
        setRenameValue(activeSession.title);
        setRenaming(true);
        window.requestAnimationFrame(() => { renameInputRef.current?.focus(); renameInputRef.current?.select(); });
    }, [activeSession]);

    const startConfirmShutdown = useCallback(() => {
        if (!activeSession) return;
        setOpenSubmenu(null);
        setSubmenuKeyboardFocused(false);
        setRenaming(false);
        setConfirmShutdown(true);
        window.requestAnimationFrame(() => cancelShutdownRef.current?.focus());
    }, [activeSession]);

    const activateMainEntry = useCallback((entry: MainMenuEntry) => {
        if (entry.kind === "session") {
            onOpenChange(false);
            if (activeSession?.id !== entry.session.id) onSelectSession(entry.session.id);
        } else if (entry.kind === "submenu") {
            positionAndOpenSubmenu(entry.submenu, true);
        } else if (entry.kind === "view-job" && activeSession) {
            window.open(`${AppRoutes.prefix}${AppRoutes.jobs.view(activeSession.jobId)}`, "_blank", "noopener,noreferrer");
            onOpenChange(false);
        } else if (entry.kind === "rename-session") {
            startRenaming();
        } else if (entry.kind === "shutdown-session") {
            startConfirmShutdown();
        }
    }, [activeSession, onOpenChange, onSelectSession, positionAndOpenSubmenu, startConfirmShutdown, startRenaming]);

    const activateSubmenuIndex = useCallback((index: number) => {
        if (openSubmenu === "new-session") {
            const job = sortedRunningJobs[index];
            if (!job) return;
            onOpenChange(false);
            onCreateSession(job.id, 0);
        } else if (openSubmenu === "extend-time") {
            const preset = EXTEND_PRESETS[index];
            if (!preset) return;
            void handleExtendJob(preset.hours);
            closeSubmenu(false);
        }
    }, [closeSubmenu, handleExtendJob, onCreateSession, onOpenChange, openSubmenu, sortedRunningJobs]);

    const handleMenuKeyDown = useCallback((event: React.KeyboardEvent) => {
        const consume = () => { event.preventDefault(); event.stopPropagation(); };

        if (switcherBindings.some(combo => matchesKeyCombo(event.nativeEvent, combo))) {
            consume();
            onOpenChange(false);
            return;
        }

        if (renaming) {
            if (event.key === "Escape") {
                consume();
                setRenaming(false);
                window.requestAnimationFrame(() => searchRef.current?.focus());
            }
            return;
        }

        if (confirmShutdown) {
            if (event.key === "Escape") {
                consume();
                setConfirmShutdown(false);
                window.requestAnimationFrame(() => searchRef.current?.focus());
            } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                consume();
                (document.activeElement === cancelShutdownRef.current ? confirmShutdownRef.current : cancelShutdownRef.current)?.focus();
            }
            return;
        }

        if (openSubmenu && submenuKeyboardFocused) {
            if (event.key === "Escape") {
                consume();
                closeSubmenu(true);
            } else if (event.key === "ArrowLeft") {
                const inSubInput = document.activeElement === subSearchRef.current;
                if (!inSubInput || (subSearchRef.current?.selectionStart === 0 && subSearchRef.current?.selectionEnd === 0)) {
                    consume();
                    closeSubmenu(true);
                }
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                consume();
                if (submenuItemCount > 0) {
                    const step = event.key === "ArrowDown" ? 1 : -1;
                    setSubActiveIndex(prev => (prev + step + submenuItemCount) % submenuItemCount);
                }
            } else if (event.key === "Enter") {
                consume();
                if (submenuItemCount > 0) activateSubmenuIndex(subActiveIndex);
            }
            return;
        }

        const noMods = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
        if (noMods && filter.length === 0 && /^[1-9]$/.test(event.key)) {
            const target = orderedVisibleSessions[Number.parseInt(event.key, 10) - 1];
            if (target) {
                consume();
                onOpenChange(false);
                if (activeSession?.id !== target.id) onSelectSession(target.id);
                return;
            }
        }

        if (event.key === "Escape") {
            consume();
            if (openSubmenu) closeSubmenu(true);
            else onOpenChange(false);
        } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            consume();
            if (mainEntries.length > 0) {
                const step = event.key === "ArrowDown" ? 1 : -1;
                setOpenSubmenu(null);
                setSubmenuKeyboardFocused(false);
                setActiveIndex(prev => (prev + step + mainEntries.length) % mainEntries.length);
            }
        } else if ((event.key === "Home" || event.key === "End") && filter.length === 0) {
            consume();
            setActiveIndex(event.key === "Home" ? 0 : Math.max(0, mainEntries.length - 1));
        } else if (event.key === "ArrowRight") {
            const currentEntry = mainEntries[activeIndex];
            const input = searchRef.current;
            const atEnd = !input || document.activeElement !== input || (input.selectionStart === input.value.length && input.selectionEnd === input.value.length);
            if (currentEntry?.kind === "submenu" && atEnd) {
                consume();
                positionAndOpenSubmenu(currentEntry.submenu, true);
            }
        } else if (event.key === "Enter" && mainEntries[activeIndex]) {
            consume();
            activateMainEntry(mainEntries[activeIndex]);
        }
    }, [
        activateMainEntry, activateSubmenuIndex, activeIndex, activeSession?.id, closeSubmenu,
        confirmShutdown, filter.length, mainEntries, onOpenChange, onSelectSession, openSubmenu,
        orderedVisibleSessions, positionAndOpenSubmenu, renaming, subActiveIndex, submenuItemCount,
        submenuKeyboardFocused, switcherBindings,
    ]);

    const activeEntryId = mainEntries[activeIndex]?.id;
    const hoverMain = (id: string, submenu?: SubmenuKind) => () => {
        const idx = mainEntries.findIndex(e => e.id === id);
        if (idx >= 0) setActiveIndex(idx);
        if (submenu) {
            positionAndOpenSubmenu(submenu, false);
        } else {
            setOpenSubmenu(null);
            setSubmenuKeyboardFocused(false);
        }
    };
    const registerMainRef = (id: string) => (el: HTMLElement | null) => {
        if (el) mainItemRefs.current.set(id, el);
        else mainItemRefs.current.delete(id);
    };
    const registerSubRef = (idx: number) => (el: HTMLElement | null) => {
        if (el) subItemRefs.current.set(idx, el);
        else subItemRefs.current.delete(idx);
    };

    return <div ref={rootRef} className={SwitcherClass}>
        <TooltipV2
            tooltip={switcherShortcutHint ? `Switch or manage terminal sessions (${switcherShortcutHint})` : "Switch or manage terminal sessions"}
            disabled={open}
        >
            <button
                type="button"
                className="switcher-trigger"
                data-open={open}
                data-expiring={activeIsExpiringSoon}
                onClick={() => onOpenChange(!open)}
                onKeyDown={e => {
                    if (!open && (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        onOpenChange(true);
                    }
                }}
                aria-expanded={open}
                aria-haspopup="menu"
            >
                <div className="switcher-title">
                    {activeSession ? <>
                        <span>{activeSession.title}</span>
                        <span className="switcher-job-id"> #{shortUUID(activeSession.jobId)}</span>
                    </> : "Terminals"}
                </div>
                {activeTimeLeftMs !== undefined ? <span className={`trigger-time ${activeIsExpiringSoon ? "expiring" : ""}`}>
                    {activeIsExpiringSoon ? <Icon name="heroExclamationTriangle" size={12} /> : null}
                    <span>{formatTimeLeft(activeTimeLeftMs)}</span>
                </span> : null}
                <span className="switcher-chevron">
                    <Icon name={open ? "heroChevronUp" : "heroChevronDown"} size={14} />
                </span>
            </button>
        </TooltipV2>

        {!open ? null : <div ref={menuRef} className="switcher-menu" role="menu" aria-label="Terminal sessions menu" onKeyDown={handleMenuKeyDown}>
            <MenuFilterInput
                inputRef={searchRef}
                value={filter}
                placeholder="Filter sessions or jobs..."
                ariaLabel="Filter sessions or jobs"
                clearLabel="Clear filter"
                onChange={val => {
                    setFilter(val);
                    setActiveIndex(0);
                    setOpenSubmenu(null);
                    setSubmenuKeyboardFocused(false);
                }}
                onClear={() => {
                    setFilter("");
                    setActiveIndex(0);
                    searchRef.current?.focus();
                }}
            />

            {activeSession && activeIsExpiringSoon && activeTimeLeftMs !== undefined ? <>
                <div className="menu-warning-wrap">
                    <Warning
                        mb="0px"
                        style={{
                            padding: "8px 10px",
                            borderRadius: "6px",
                            fontSize: "12px",
                            gap: "8px",
                            background: "var(--menu-warning-bg)",
                            borderColor: "var(--menu-warning-border)",
                        }}
                    >
                        <div className="warning-body">
                            <div className="warning-headline">
                                {activeTimeLeftMs <= 0 ? "Job has expired" : `Job expires in ${formatTimeLeft(activeTimeLeftMs, true)}`}
                            </div>
                            {activeCanExtend ? <div className="warning-extend-row">
                                {EXTEND_PRESETS.map(p => <button key={p.hours} type="button" className="quick-extend-btn" disabled={extending} onClick={() => void handleExtendJob(p.hours)}>
                                    {p.short}
                                </button>)}
                            </div> : null}
                        </div>
                    </Warning>
                </div>
                <div className="menu-divider" role="separator" />
            </> : null}

            <div className="menu-scroll">
                {groupedSessions.length === 0 ? (
                    <div className="empty-hint">{filter ? "No matching sessions." : "No active sessions."}</div>
                ) : groupedSessions.map(group => {
                    const expiry = getJobExpiresAt(group.jobId);
                    const timeLeft = expiry !== undefined ? expiry - now : undefined;
                    return <div key={group.jobId} className="job-group">
                        <div className="job-group-header">
                            <span className="job-group-title">
                                <span>{group.applicationTitle || group.jobTitle}</span>
                                <span className="job-group-id"> #{shortUUID(group.jobId)}</span>
                            </span>
                            <span className="job-group-right">
                                {timeLeft !== undefined ? <span className={`job-group-time ${timeLeft < ONE_HOUR_MS ? "expiring" : ""}`}>{formatTimeLeft(timeLeft)}</span> : null}
                                <TooltipV2 tooltip={`New session on #${shortUUID(group.jobId)}`}>
                                    <button type="button" className="icon-btn-sm" tabIndex={-1} onClick={e => { e.stopPropagation(); onOpenChange(false); onCreateSession(group.jobId, 0); }}>
                                        <Icon name="heroPlus" size={12} />
                                    </button>
                                </TooltipV2>
                            </span>
                        </div>
                        {group.sessions.map(item => {
                            const entryId = `session:${item.id}`;
                            const isCurrent = activeSession?.id === item.id;
                            const quickNum = filter.length === 0 ? sessionNumberById.get(item.id) : undefined;
                            return <button
                                key={item.id}
                                ref={registerMainRef(entryId)}
                                type="button"
                                role="menuitemradio"
                                aria-checked={isCurrent}
                                className="menu-item session-item"
                                data-active={activeEntryId === entryId && !submenuKeyboardFocused}
                                data-current={isCurrent}
                                onMouseEnter={hoverMain(entryId)}
                                onClick={() => { onOpenChange(false); if (!isCurrent) onSelectSession(item.id); }}
                            >
                                <span className="menu-item-label">{item.title}</span>
                                <span className="session-trailing">
                                    {isCurrent ? <span className="session-check"><Icon name="heroCheck" size={13} /></span> : null}
                                    {quickNum !== undefined ? <span className={`${ShortcutClass} session-keycap`}>{quickNum}</span> : null}
                                </span>
                            </button>;
                        })}
                    </div>;
                })}
            </div>

            <div className="menu-divider" role="separator" />
            <div className="menu-section">
                <button
                    ref={el => { newSessionTriggerRef.current = el; registerMainRef("new-session")(el); }}
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={openSubmenu === "new-session"}
                    className="menu-item"
                    data-active={(activeEntryId === "new-session" && !submenuKeyboardFocused) || openSubmenu === "new-session"}
                    onMouseEnter={hoverMain("new-session", "new-session")}
                    onClick={() => positionAndOpenSubmenu("new-session", true)}
                >
                    <span className="menu-item-icon"><Icon name="heroPlus" size={14} /></span>
                    <span className="menu-item-label">New session</span>
                    <span className="menu-item-chevron"><Icon name="heroChevronRight" size={13} /></span>
                </button>
            </div>

            {!activeSession ? null : <>
                <div className="menu-divider" role="separator" />
                <div className="menu-section">
                    {activeCanExtend ? <button
                        ref={el => { extendTriggerRef.current = el; registerMainRef("extend-time")(el); }}
                        type="button"
                        role="menuitem"
                        aria-haspopup="menu"
                        aria-expanded={openSubmenu === "extend-time"}
                        className="menu-item"
                        data-active={(activeEntryId === "extend-time" && !submenuKeyboardFocused) || openSubmenu === "extend-time"}
                        onMouseEnter={hoverMain("extend-time", "extend-time")}
                        onClick={() => positionAndOpenSubmenu("extend-time", true)}
                    >
                        <span className="menu-item-icon"><Icon name="heroClock" size={14} /></span>
                        <span className="menu-item-label">Extend time</span>
                        {activeTimeLeftMs !== undefined ? <span className={`menu-item-meta ${activeIsExpiringSoon ? "expiring" : ""}`}>{formatTimeLeft(activeTimeLeftMs)}</span> : null}
                        <span className="menu-item-chevron"><Icon name="heroChevronRight" size={13} /></span>
                    </button> : null}

                    <a
                        ref={registerMainRef("view-job")}
                        role="menuitem"
                        className="menu-item"
                        data-active={activeEntryId === "view-job" && !submenuKeyboardFocused}
                        href={`${AppRoutes.prefix}${AppRoutes.jobs.view(activeSession.jobId)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        onMouseEnter={hoverMain("view-job")}
                        onClick={() => onOpenChange(false)}
                    >
                        <span className="menu-item-icon"><Icon name="heroServer" size={14} /></span>
                        <span className="menu-item-label">View job details</span>
                        <span className="menu-item-chevron"><Icon name="heroArrowTopRightOnSquare" size={12} /></span>
                    </a>
                </div>

                <div className="menu-divider" role="separator" />
                <div className="menu-section">
                    {renaming ? <form
                        className="inline-rename-form"
                        onSubmit={e => {
                            e.preventDefault();
                            const trimmed = renameValue.trim();
                            if (trimmed && trimmed !== activeSession.title) onRenameSession(activeSession.id, trimmed);
                            setRenaming(false);
                            onOpenChange(false);
                        }}
                    >
                        <input
                            ref={renameInputRef}
                            type="text"
                            className="inline-rename-input"
                            value={renameValue}
                            placeholder="Session name"
                            onChange={e => setRenameValue(e.target.value)}
                        />
                        <Button type="submit" color="linkColor" textColor="fixedWhite" height="26px">Save</Button>
                    </form> : <button
                        ref={registerMainRef("rename-session")}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        data-active={activeEntryId === "rename-session" && !submenuKeyboardFocused}
                        onMouseEnter={hoverMain("rename-session")}
                        onClick={startRenaming}
                    >
                        <span className="menu-item-icon"><Icon name="heroPencil" size={14} /></span>
                        <span className="menu-item-label">Rename session</span>
                    </button>}
                </div>

                <div className="menu-divider" role="separator" />
                <div className="menu-section">
                    {confirmShutdown ? <div className="shutdown-confirm">
                        <div className="shutdown-text">Shut down &ldquo;{activeSession.title}&rdquo; and terminate all shells?</div>
                        <div className="confirm-buttons">
                            <Button
                                btnRef={cancelShutdownRef}
                                type="button"
                                color="ghost"
                                height="26px"
                                onClick={() => {
                                    setConfirmShutdown(false);
                                    window.requestAnimationFrame(() => searchRef.current?.focus());
                                }}
                            >
                                Cancel
                            </Button>
                            <Button
                                btnRef={confirmShutdownRef}
                                type="button"
                                color="errorMain"
                                textColor="fixedWhite"
                                height="26px"
                                onClick={() => {
                                    setConfirmShutdown(false);
                                    onOpenChange(false);
                                    onShutdownSession(activeSession.id);
                                }}
                            >
                                Shut down
                            </Button>
                        </div>
                    </div> : <button
                        ref={registerMainRef("shutdown-session")}
                        type="button"
                        role="menuitem"
                        className="menu-item danger"
                        data-active={activeEntryId === "shutdown-session" && !submenuKeyboardFocused}
                        onMouseEnter={hoverMain("shutdown-session")}
                        onClick={startConfirmShutdown}
                    >
                        <span className="menu-item-icon"><Icon name="heroTrash" size={14} /></span>
                        <span className="menu-item-label">Shut down session</span>
                    </button>}
                </div>
            </>}

            {openSubmenu === "new-session" ? <div
                className="switcher-submenu new-session-submenu"
                style={{top: `${submenuTop}px`}}
                role="menu"
                aria-label="New session on running job"
            >
                <MenuFilterInput
                    inputRef={subSearchRef}
                    value={jobFilter}
                    placeholder="Filter running jobs..."
                    ariaLabel="Filter running jobs"
                    clearLabel="Clear job filter"
                    iconSize={13}
                    onFocus={() => setSubmenuKeyboardFocused(true)}
                    onChange={val => { setJobFilter(val); setSubActiveIndex(0); }}
                    onClear={() => { setJobFilter(""); setSubActiveIndex(0); subSearchRef.current?.focus(); }}
                />
                <div className="submenu-scroll">
                    {!jobsLoaded && loadingJobs ? (
                        <div className="empty-hint">Loading running jobs...</div>
                    ) : sortedRunningJobs.length === 0 ? (
                        <div className="empty-hint">{jobFilter ? "No matching running jobs." : "No running jobs available."}</div>
                    ) : sortedRunningJobs.map((job, idx) => {
                        const label = job.specification.name?.trim() || `Job #${shortUUID(job.id)}`;
                        const appName = formatJobDisplayName(job, groupTitlesById, job.status.resolvedApplication?.metadata.title ?? job.specification.application.name);
                        const groupId = job.status.resolvedApplication?.metadata.groupId ?? job.status.resolvedApplication?.metadata.group?.metadata.id;
                        const expiry = getJobExpiresAt(job.id);
                        const timeLeft = expiry !== undefined ? expiry - now : undefined;
                        return <button
                            key={job.id}
                            ref={registerSubRef(idx)}
                            type="button"
                            role="menuitem"
                            className="menu-item job-pick-item"
                            data-active={subActiveIndex === idx}
                            onMouseEnter={() => { setSubActiveIndex(idx); setSubmenuKeyboardFocused(true); }}
                            onClick={() => { onOpenChange(false); onCreateSession(job.id, 0); }}
                        >
                            <span className="job-pick-logo">
                                <SafeLogo name={job.specification.application.name} title={appName} groupId={groupId ?? undefined} type="APPLICATION" size="16px" />
                            </span>
                            <span className="job-pick-text">
                                <span className="job-pick-title">{label}</span>
                                <span className="job-pick-sub">{appName} #{shortUUID(job.id)}</span>
                            </span>
                            {timeLeft !== undefined ? <span className={`menu-item-meta ${timeLeft < ONE_HOUR_MS ? "expiring" : ""}`}>{formatTimeLeft(timeLeft)}</span> : null}
                        </button>;
                    })}
                </div>
            </div> : null}

            {openSubmenu === "extend-time" && activeCanExtend ? <div
                className="switcher-submenu extend-submenu"
                style={{top: `${submenuTop}px`}}
                role="menu"
                aria-label="Extend job time"
            >
                <div className="menu-section">
                    {EXTEND_PRESETS.map((preset, idx) => <button
                        key={preset.hours}
                        ref={registerSubRef(idx)}
                        type="button"
                        role="menuitem"
                        disabled={extending}
                        className="menu-item"
                        data-active={subActiveIndex === idx}
                        onMouseEnter={() => { setSubActiveIndex(idx); setSubmenuKeyboardFocused(true); }}
                        onClick={() => { void handleExtendJob(preset.hours); closeSubmenu(false); }}
                    >
                        <span className="menu-item-icon"><Icon name="heroClock" size={14} /></span>
                        <span className="menu-item-label">{preset.label}</span>
                    </button>)}
                </div>
            </div> : null}
        </div>}
    </div>;
});

const SwitcherClass = injectStyle("terminal-session-switcher", k => `
    ${k} {
        position: relative;
        flex: none;
        font-family: var(--sansSerif);
        --menu-bg: var(--backgroundDefault);
        --menu-border: var(--borderColor);
        --menu-hover: rgba(15, 23, 42, 0.06);
        --menu-accent: var(--primaryMain);
        --menu-danger: var(--errorMain);
        --menu-danger-hover: rgba(211, 47, 47, 0.08);
        --menu-warning: var(--warningMain);
        --menu-warning-bg: rgba(237, 108, 2, 0.07);
        --menu-warning-border: rgba(237, 108, 2, 0.45);
        --menu-shadow: var(--defaultShadow);
    }
    html.dark ${k} {
        --menu-bg: #121518;
        --menu-border: #262b31;
        --menu-hover: #1d2228;
        --menu-accent: #7dd3fc;
        --menu-danger: #f87171;
        --menu-danger-hover: rgba(248, 113, 113, 0.13);
        --menu-warning: #fbbf24;
        --menu-warning-bg: rgba(251, 191, 36, 0.08);
        --menu-warning-border: rgba(251, 191, 36, 0.4);
        --menu-shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.04);
    }
    ${k} .switcher-trigger {
        min-width: 204px;
        max-width: 380px;
        height: 32px;
        padding: 0 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 7px;
        background: var(--ws-surface, var(--backgroundCard));
        color: var(--ws-fg, var(--textPrimary));
        cursor: pointer;
        text-align: left;
        transition: background-color 120ms ease, border-color 120ms ease;
    }
    ${k} .switcher-trigger:hover,
    ${k} .switcher-trigger[data-open="true"] {
        border-color: var(--ws-border-hover, var(--borderColorHover));
        background: var(--ws-hover, var(--menu-hover));
    }
    ${k} .switcher-trigger[data-expiring="true"] {
        border-color: var(--menu-warning-border);
    }
    html.dark ${k} .switcher-trigger {
        background: var(--ws-surface, #0a0a0a);
    }
    html.dark ${k} .switcher-trigger:hover,
    html.dark ${k} .switcher-trigger[data-open="true"] {
        background: var(--ws-hover, #15181c);
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger,
    html.dark .vsidebar-switcher-wrap ${k} .switcher-trigger {
        min-width: 0;
        width: 100%;
        max-width: none;
        height: 36px;
        border: 0;
        border-radius: 7px 7px 0 0;
        background: transparent;
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger:hover,
    .vsidebar-switcher-wrap ${k} .switcher-trigger[data-open="true"] {
        background: var(--ws-hover, var(--menu-hover));
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger[data-expiring="true"] {
        box-shadow: inset 0 -2px 0 var(--menu-warning-border);
    }
    ${k} .switcher-title {
        min-width: 0;
        flex: 1;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .switcher-job-id {
        font-weight: 400;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }
    ${k} .trigger-time {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: var(--ws-fg-secondary, var(--textSecondary));
        white-space: nowrap;
    }
    ${k} .trigger-time.expiring,
    ${k} .job-group-time.expiring,
    ${k} .menu-item-meta.expiring {
        color: var(--menu-warning);
        font-weight: 600;
    }
    ${k} .switcher-chevron,
    ${k} .menu-item-icon,
    ${k} .menu-item-chevron,
    ${k} .session-check,
    ${k} .job-pick-logo {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }
    ${k} .switcher-chevron {
        line-height: 0;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }

    ${k} .switcher-menu,
    ${k} .switcher-submenu {
        position: absolute;
        display: flex;
        flex-direction: column;
        background: var(--menu-bg);
        border: 1px solid var(--menu-border);
        border-radius: 8px;
        box-shadow: var(--menu-shadow);
        user-select: none;
    }
    ${k} .switcher-menu {
        top: calc(100% + 6px);
        left: 0;
        width: 316px;
        z-index: 45;
    }
    [data-tab-placement="bottom"] ${k} .switcher-menu {
        top: auto;
        bottom: calc(100% + 6px);
    }
    [data-tab-placement="right"] ${k} .switcher-menu,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-menu {
        left: auto;
        right: 0;
    }
    ${k} .switcher-submenu {
        left: calc(100% + 4px);
        z-index: 46;
    }
    ${k} .switcher-submenu::before {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: -8px;
        width: 8px;
    }
    [data-tab-placement="bottom"] ${k} .switcher-submenu {
        top: auto !important;
        bottom: 0;
    }
    [data-tab-placement="right"] ${k} .switcher-submenu,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-submenu {
        left: auto;
        right: calc(100% + 4px);
    }
    [data-tab-placement="right"] ${k} .switcher-submenu::before,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-submenu::before {
        left: auto;
        right: -8px;
    }
    ${k} .new-session-submenu {
        width: 310px;
    }
    ${k} .extend-submenu {
        width: 170px;
    }

    ${k} .menu-filter {
        display: flex;
        align-items: center;
        gap: 8px;
        height: 36px;
        padding: 0 10px;
        border-bottom: 1px solid var(--menu-border);
        box-sizing: border-box;
    }
    ${k} .filter-icon {
        color: var(--textSecondary);
        flex: none;
        opacity: 0.8;
    }
    ${k} .filter-input {
        flex: 1;
        min-width: 0;
        height: 100%;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--textPrimary);
        font: inherit;
        font-size: 13px;
        outline: none;
    }
    ${k} .filter-input::placeholder {
        color: var(--textSecondary);
        opacity: 0.75;
    }
    ${k} .icon-btn-sm {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
        flex: none;
    }
    ${k} .icon-btn-sm:hover {
        background: var(--menu-hover);
        color: var(--textPrimary);
    }

    ${k} .menu-warning-wrap {
        padding: 6px;
    }
    ${k} .warning-body {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    ${k} .warning-headline {
        font-weight: 600;
        font-size: 12px;
        color: var(--textPrimary);
        font-variant-numeric: tabular-nums;
    }
    ${k} .warning-extend-row {
        display: flex;
        align-items: center;
        gap: 5px;
    }
    ${k} .quick-extend-btn {
        padding: 2px 8px;
        border-radius: 4px;
        border: 1px solid var(--menu-border);
        background: var(--menu-bg);
        color: var(--textPrimary);
        font: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 100ms ease, border-color 100ms ease;
    }
    ${k} .quick-extend-btn:hover:not(:disabled) {
        background: var(--menu-hover);
        border-color: var(--menu-warning-border);
    }
    ${k} .quick-extend-btn:disabled {
        opacity: 0.55;
        cursor: wait;
    }

    ${k} .menu-scroll {
        overflow-y: auto;
        max-height: 264px;
        padding: 4px;
    }
    ${k} .menu-section,
    ${k} .submenu-scroll {
        padding: 4px;
        display: flex;
        flex-direction: column;
        gap: 1px;
    }
    ${k} .submenu-scroll {
        overflow-y: auto;
        max-height: 300px;
    }
    ${k} .menu-divider {
        height: 1px;
        background: var(--menu-border);
    }
    ${k} .job-group {
        margin-bottom: 4px;
    }
    ${k} .job-group:last-child {
        margin-bottom: 0;
    }
    ${k} .job-group-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 4px 8px 3px;
        font-size: 11.5px;
        font-weight: 600;
        color: var(--textSecondary);
    }
    ${k} .job-group-title {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-group-id {
        font-weight: 400;
        opacity: 0.8;
    }
    ${k} .job-group-right {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
    }
    ${k} .job-group-time {
        font-size: 11px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
    }

    ${k} .menu-item {
        width: 100%;
        min-height: 29px;
        padding: 4px 8px;
        display: flex;
        align-items: center;
        gap: 8px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        cursor: pointer;
        font: inherit;
        font-size: 13px;
        line-height: 1.2;
        text-align: left;
        text-decoration: none;
        box-sizing: border-box;
        outline: none;
    }
    ${k} .menu-item[data-active="true"] {
        background: var(--menu-hover);
    }
    ${k} .menu-item.session-item {
        min-height: 27px;
        padding: 3px 8px;
    }
    ${k} .menu-item.session-item[data-current="true"] {
        font-weight: 500;
    }
    ${k} .menu-item.danger {
        color: var(--menu-danger);
    }
    ${k} .menu-item.danger[data-active="true"] {
        background: var(--menu-danger-hover);
    }
    ${k} .menu-item:disabled {
        opacity: 0.55;
        cursor: wait;
    }
    ${k} .menu-item-icon {
        color: var(--textSecondary);
    }
    ${k} .menu-item.danger .menu-item-icon {
        color: var(--menu-danger);
    }
    ${k} .menu-item-chevron {
        color: var(--textSecondary);
        opacity: 0.75;
    }
    ${k} .menu-item-label {
        flex: 1;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .menu-item-meta {
        flex: none;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: var(--textSecondary);
        white-space: nowrap;
    }
    ${k} .session-trailing {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
    }
    ${k} .session-check {
        color: var(--menu-accent);
    }
    ${k} .session-keycap {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 11px;
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        opacity: 0.78;
    }

    ${k} .inline-rename-form {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 2px 4px;
    }
    ${k} .inline-rename-input {
        flex: 1;
        min-width: 0;
        height: 28px;
        padding: 0 8px;
        border: 1px solid var(--menu-border);
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        font: inherit;
        font-size: 13px;
        outline: none;
    }
    ${k} .inline-rename-input:focus {
        border-color: var(--menu-accent);
    }
    ${k} .shutdown-confirm {
        padding: 6px 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    ${k} .shutdown-text {
        font-size: 12px;
        line-height: 1.4;
        color: var(--textSecondary);
    }
    ${k} .confirm-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
    }

    ${k} .job-pick-item {
        padding: 5px 8px;
    }
    ${k} .job-pick-logo {
        width: 16px;
        height: 16px;
    }
    ${k} .job-pick-logo > * {
        display: block;
    }
    ${k} .job-pick-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    ${k} .job-pick-title {
        font-size: 13px;
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .job-pick-sub {
        font-size: 11px;
        color: var(--textSecondary);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .empty-hint {
        padding: 14px 8px;
        text-align: center;
        color: var(--textSecondary);
        font-size: 12.5px;
    }

    @media (max-width: 680px) {
        ${k} .switcher-submenu {
            left: 12px;
            top: 42px !important;
            max-width: calc(100vw - 32px);
        }
        ${k} .switcher-submenu::before {
            display: none;
        }
    }
`);
