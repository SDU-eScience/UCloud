import * as React from "react";
import {isModalOpen, nextListNavigationIndex} from "@/Applications/KeyboardNavigation";
import {sendFailureNotification} from "@/Notifications";
import {ProjectSwitcher} from "@/Project/ProjectSwitcher";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {injectStyle} from "@/Unstyled";
import {formatNumber} from "@/Utilities/NumberFormatting";
import {addStandardDialog, addStandardInputDialog} from "@/UtilityComponents";
import {doNothing, errorMessageOrDefault, stopPropagation} from "@/UtilityFunctions";
import {Icon, Text} from "@/ui-components";
import {IconName} from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {Operation, Operations} from "@/ui-components/Operation";
import {ResizableSidebar} from "@/ui-components/ResizableSidebar";
import {useMenuDismissal} from "@/ui-components/Switcher";
import {TooltipV2} from "@/ui-components/Tooltip";
import {
    PlaygroundShortcutHint,
    playgroundIsDeleteKey,
    playgroundIsEditableElement,
    playgroundShortcutCompact,
    usePlaygroundKeyboard,
    usePlaygroundShortcutAction,
} from "./PlaygroundKeyboard";
import {PlaygroundTask, PlaygroundThreadSummary, PlaygroundWorkbench} from "./PlaygroundProtocol";
import {
    selectActiveWorkbenchId,
    selectActiveWorkspace,
    selectIsConnected,
    usePlaygroundSelector,
    usePlaygroundStore,
} from "./PlaygroundStore";
import {compactTokenCount} from "./PlaygroundTrace";
import {formatRemainingTime, openJobInterface, workbenchRemainingSeconds} from "./WorkbenchApi";
import {NewWorkbenchButton, WorkspaceSwitcher} from "./WorkspaceSwitcher";

export const PLAYGROUND_SIDEBAR_WIDTH_KEY = "ucloud.inference.sidebarWidth";
export const PLAYGROUND_SIDEBAR_DEFAULT_WIDTH = 280;
export const PLAYGROUND_SIDEBAR_MIN_WIDTH = 220;
export const PLAYGROUND_SIDEBAR_MAX_WIDTH = 480;

export function readSavedSidebarWidth(): number {
    try {
        const raw = window.localStorage.getItem(PLAYGROUND_SIDEBAR_WIDTH_KEY);
        if (!raw) return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
        return Math.max(PLAYGROUND_SIDEBAR_MIN_WIDTH, Math.min(PLAYGROUND_SIDEBAR_MAX_WIDTH, Math.round(parsed)));
    } catch {
        return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
    }
}

export function playgroundTaskIsActive(status: string): boolean {
    return status === "running" || status === "awaiting_approval";
}

function playgroundTaskStatusLabel(status: string): string {
    switch (status) {
        case "running": return "Running";
        case "awaiting_approval": return "Needs approval";
        case "completed": return "Completed";
        case "failed": return "Failed";
        case "stopped":
        case "killed": return "Stopped";
        case "exited": return "Exited";
        default: return status || "Done";
    }
}

const ThreadListClass = injectStyle("inference-thread-list", k => `
    ${k} { display: flex; flex-direction: column; gap: 12px; position: relative; outline: none; flex: 1; }
    ${k} .inference-workbench-group { display: flex; flex-direction: column; gap: 3px; }
    ${k} .inference-workbench-heading { display: flex; align-items: center; gap: 2px; height: 28px; padding: 0 4px; border-radius: 6px; color: var(--textSecondary); }
    ${k} .inference-workbench-heading:hover { background: var(--ws-hover, var(--rowHover)); }
    ${k}[data-list-focused="true"] .inference-workbench-heading[data-cursor="true"] { background: var(--ws-hover, var(--rowHover)); color: var(--textPrimary); }
    ${k} .inference-workbench-group[data-active="true"] .inference-workbench-heading { color: var(--textPrimary); }
    ${k} .inference-workbench-leading,
    ${k} .inference-workbench-add {
        width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: transparent;
        display: inline-flex; align-items: center; justify-content: center; cursor: pointer; flex: none;
    }
    ${k} .inference-workbench-leading { color: inherit; opacity: 0.85; }
    ${k} .inference-workbench-add { color: var(--textSecondary); opacity: 0.65; }
    ${k} .inference-workbench-leading:hover,
    ${k} .inference-workbench-add:hover { background: var(--ws-active, var(--borderColorHover)); color: var(--textPrimary); opacity: 1; }
    ${k} .inference-workbench-heading:hover .inference-workbench-add { opacity: 1; }
    ${k} .inference-workbench-leading .icon-hover { display: none; }
    ${k} .inference-workbench-heading:hover .inference-workbench-leading .icon-default { display: none; }
    ${k} .inference-workbench-heading:hover .inference-workbench-leading .icon-hover { display: inline-flex; }
    ${k} .inference-workbench-title-btn {
        flex: 1; min-width: 0; height: 100%; padding: 0 4px; border: 0; background: transparent; color: inherit;
        display: flex; align-items: center; justify-content: flex-start; gap: 6px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; text-align: left;
    }
    ${k} .inference-workbench-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; }
    ${k} .inference-workbench-empty { padding: 2px 8px 4px 30px; font-size: 12px; color: var(--textSecondary); opacity: 0.72; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    ${k} .inference-thread-tabs { display: flex; flex-direction: column; gap: 3px; }
    ${k} .inference-thread-row {
        display: flex; align-items: center; gap: 2px; width: 100%; height: 30px; border: 0; border-radius: 6px;
        background: transparent; color: var(--textSecondary); box-sizing: border-box; transition: background-color 120ms ease, color 120ms ease;
    }
    ${k} .inference-thread-row > button:first-child {
        height: 100%; display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; border: 0;
        padding: 0 6px 0 4px; text-align: left; cursor: pointer; background: transparent; color: inherit;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    ${k} .inference-thread-row-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    ${k} .inference-thread-row-menu {
        width: 26px; height: 26px; border: 0; border-radius: 999px; background: transparent; color: inherit;
        cursor: pointer; display: inline-flex; align-items: center; justify-content: center; margin-right: 2px; flex: none;
    }
    ${k} .inference-thread-row:hover { background: var(--ws-hover, var(--rowHover)); color: var(--textPrimary); }
    ${k} .inference-thread-row[data-active="true"] { background: var(--ws-active, var(--rowActive)); color: var(--textPrimary); }
    ${k}[data-list-focused="true"] .inference-thread-row[data-cursor="true"]:not([data-active="true"]) { background: var(--ws-hover, var(--rowHover)); color: var(--textPrimary); }
    ${k} .workbench-time-warning {
        flex: none; display: inline-flex; align-items: center; gap: 4px;
        font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums;
        color: var(--warningMain); white-space: nowrap;
    }
    html.dark ${k} .workbench-time-warning { color: #fbbf24; }
`);

function ThreadRowGutter({thread, loading, unread}: {thread: PlaygroundThreadSummary; loading: boolean; unread: boolean}): React.ReactNode {
    const awaiting = thread.runState === "awaiting_approval" || thread.hasPendingApproval;
    const working = !awaiting && (loading || thread.loading || thread.runState === "running");
    return <span style={{width: 20, flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center"}}>
        {awaiting ? (
            <span title="Attention required" style={{display: "inline-flex", alignItems: "center", justifyContent: "center"}}>
                <Icon name="heroExclamationCircle" size={15} color="warningMain"/>
            </span>
        ) : working ? <UcxSpinner size={14}/> : unread ? (
            <span title="New activity" style={{width: 8, height: 8, borderRadius: "50%", background: "var(--primaryMain)", flexShrink: 0}}/>
        ) : null}
    </span>;
}

type NavItem =
    | {kind: "group"; navKey: string; workbenchId: string; collapsed: boolean; threadCount: number}
    | {kind: "thread"; navKey: string; workbenchId: string; thread: PlaygroundThreadSummary};

function groupKey(workbenchId: string): string {
    return workbenchId === "" ? "__chat-only" : workbenchId;
}

function ThreadListNode({
    onNewThreadInWorkbench,
    onRequestSidebarOpen,
}: {
    onNewThreadInWorkbench?: (workbenchId: string) => void;
    onRequestSidebarOpen?: () => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const threads = usePlaygroundSelector(s => s.threads);
    const workbenches = usePlaygroundSelector(s => s.workbenches);
    const loadingThreadIds = usePlaygroundSelector(s => s.loadingThreadIds);
    const unreadThreadIds = usePlaygroundSelector(s => s.unreadThreadIds);
    const currentThreadId = usePlaygroundSelector(s => s.activeThread?.parentThreadId || s.activeThreadId);
    const workspace = usePlaygroundSelector(selectActiveWorkspace);

    const [operations, setOperations] = React.useState<Operation<PlaygroundThreadSummary>[]>([]);
    const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(() => new Set());
    const [nowMs, setNowMs] = React.useState(() => Date.now());
    const [cursorKey, setCursorKey] = React.useState<string | null>(null);
    const listRef = React.useRef<HTMLDivElement | null>(null);
    const openOperationsRef = React.useRef<(left: number, top: number) => void>(doNothing);

    const hasRunningWorkbench = workbenches.some(wb => wb.jobState === "RUNNING" && wb.jobExpiresAtMs > 0);
    React.useEffect(() => {
        if (!hasRunningWorkbench) return;
        setNowMs(Date.now());
        const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, [hasRunningWorkbench]);

    const renameThread = React.useCallback(async (thread: PlaygroundThreadSummary) => {
        try {
            const result = await addStandardInputDialog({
                title: "Rename thread",
                placeholder: thread.title,
                confirmText: "Rename",
                validator: value => value.trim() !== "",
                validationFailureMessage: "Thread title cannot be empty",
            });
            client?.renameThread(thread.id, result.result);
        } catch {
        }
    }, [client]);

    const confirmDeleteThread = React.useCallback((thread: PlaygroundThreadSummary) => {
        addStandardDialog({
            title: "Delete thread",
            message: "Are you sure you want to delete this thread?",
            confirmText: "Delete",
            confirmButtonColor: "errorMain",
            cancelButtonColor: "secondaryMain",
            onConfirm: () => client?.deleteThread(thread.id),
        });
    }, [client]);

    const threadOperations = React.useCallback(
        (thread: PlaygroundThreadSummary): Operation<PlaygroundThreadSummary>[] => [
            {text: "Rename", icon: "heroPencil", enabled: () => true, onClick: () => renameThread(thread)},
            {text: "Delete", icon: "heroTrash", color: "errorMain", enabled: () => true, onClick: () => confirmDeleteThread(thread)},
        ],
        [confirmDeleteThread, renameThread],
    );

    const orderedGroups = React.useMemo(() => {
        const workbenchById = new Map(workbenches.map(wb => [wb.id, wb]));
        const grouped = new Map<string, {threads: PlaygroundThreadSummary[]; updatedAt: number}>();
        grouped.set("", {threads: [], updatedAt: 0});
        for (const wb of workbenches) grouped.set(wb.id, {threads: [], updatedAt: wb.updatedAt});
        for (const thread of threads) {
            const id = thread.workbenchId ?? "";
            let group = grouped.get(id);
            if (!group) {
                group = {threads: [], updatedAt: 0};
                grouped.set(id, group);
            }
            group.threads.push(thread);
            group.updatedAt = Math.max(group.updatedAt, thread.updatedAt);
        }
        const groups = [...grouped.entries()]
            .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
            .map(([workbenchId, group]) => ({
                workbenchId,
                workbench: workbenchId === "" ? undefined : workbenchById.get(workbenchId),
                threads: group.threads,
            }));
        const chatGroup = groups.find(g => g.workbenchId === "")!;
        return [chatGroup, ...groups.filter(g => g.workbenchId !== "")];
    }, [threads, workbenches]);

    const currentGroup = threads.find(t => t.id === currentThreadId)?.workbenchId ?? workspace.workbenchId;
    const activeGroupKey = groupKey(currentGroup);

    const setGroupCollapsed = (workbenchId: string, nextCollapsed?: boolean) => {
        const key = groupKey(workbenchId);
        setCollapsedGroups(prev => {
            const has = prev.has(key);
            const target = nextCollapsed === undefined ? !has : nextCollapsed;
            if (has === target) return prev;
            const next = new Set(prev);
            if (target) next.add(key);
            else next.delete(key);
            return next;
        });
    };

    React.useEffect(() => {
        setCollapsedGroups(prev => {
            if (!prev.has(activeGroupKey)) return prev;
            const next = new Set(prev);
            next.delete(activeGroupKey);
            return next;
        });
    }, [activeGroupKey]);

    const navItems = React.useMemo<NavItem[]>(() => {
        const items: NavItem[] = [];
        for (const group of orderedGroups) {
            const key = groupKey(group.workbenchId);
            const collapsed = collapsedGroups.has(key);
            items.push({kind: "group", navKey: `group:${key}`, workbenchId: group.workbenchId, collapsed, threadCount: group.threads.length});
            if (!collapsed) {
                for (const thread of group.threads) {
                    items.push({kind: "thread", navKey: `thread:${thread.id}`, workbenchId: group.workbenchId, thread});
                }
            }
        }
        return items;
    }, [collapsedGroups, orderedGroups]);

    const activeCursorKey = (cursorKey && navItems.some(i => i.navKey === cursorKey))
        ? cursorKey
        : (currentThreadId && navItems.some(i => i.navKey === `thread:${currentThreadId}`))
            ? `thread:${currentThreadId}`
            : (navItems[0]?.navKey ?? null);

    const findNavEl = (navKey: string) => listRef.current?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(navKey)}"]`) ?? null;
    const clickWorkbenchTrigger = (navKey: string) => findNavEl(navKey)?.querySelector<HTMLButtonElement>('[data-workbench-switcher-trigger="true"]')?.click();
    const scrollNavKeyIntoView = React.useCallback((navKey: string) => {
        window.requestAnimationFrame(() => findNavEl(navKey)?.scrollIntoView({block: "nearest"}));
    }, []);

    const activeGroupThreads = React.useMemo(
        () => orderedGroups.find(g => groupKey(g.workbenchId) === activeGroupKey)?.threads ?? [],
        [activeGroupKey, orderedGroups],
    );

    const stepThread = (delta: -1 | 1) => {
        if (activeGroupThreads.length < 2) return;
        const idx = activeGroupThreads.findIndex(t => t.id === currentThreadId);
        const nextIdx = idx < 0 ? 0 : (idx + delta + activeGroupThreads.length) % activeGroupThreads.length;
        const target = activeGroupThreads[nextIdx];
        if (!target) return;
        setCursorKey(`thread:${target.id}`);
        store.openThread(target.id);
    };

    usePlaygroundShortcutAction("prevThread", () => stepThread(-1), activeGroupThreads.length > 1);
    usePlaygroundShortcutAction("nextThread", () => stepThread(1), activeGroupThreads.length > 1);

    usePlaygroundShortcutAction("workbenchSettings", () => {
        if (currentGroup === "") return;
        onRequestSidebarOpen?.();
        window.requestAnimationFrame(() => clickWorkbenchTrigger(`group:${activeGroupKey}`));
    }, currentGroup !== "");

    usePlaygroundShortcutAction("focusSidebar", () => {
        onRequestSidebarOpen?.();
        const targetKey = (currentThreadId && navItems.some(i => i.navKey === `thread:${currentThreadId}`))
            ? `thread:${currentThreadId}`
            : (activeCursorKey ?? navItems[0]?.navKey ?? null);
        if (targetKey) {
            setCursorKey(targetKey);
            scrollNavKeyIntoView(targetKey);
        }
        window.requestAnimationFrame(() => listRef.current?.focus({preventScroll: true}));
    });

    const handleListKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (playgroundIsEditableElement(ev.target)) return;
        const stop = () => { ev.preventDefault(); ev.stopPropagation(); };
        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            stop();
            keyboard.focusZone("composer");
            return;
        }
        if (navItems.length === 0) return;

        const currentIndex = activeCursorKey ? navItems.findIndex(i => i.navKey === activeCursorKey) : 0;
        const idx = currentIndex >= 0 ? currentIndex : 0;
        const currentItem = navItems[idx];

        if (playgroundIsDeleteKey(ev) && currentItem?.kind === "thread") {
            stop();
            confirmDeleteThread(currentItem.thread);
            return;
        }
        const moveTo = (nextIdx: number) => {
            const nextItem = navItems[Math.max(0, Math.min(navItems.length - 1, nextIdx))];
            if (!nextItem) return;
            setCursorKey(nextItem.navKey);
            scrollNavKeyIntoView(nextItem.navKey);
        };
        const nextIdx = nextListNavigationIndex(ev, navItems.length, idx);
        if (nextIdx !== null) { stop(); moveTo(nextIdx); return; }
        if (ev.key === "w") { stop(); keyboard.triggerAction("newWorkbench"); return; }
        if (!currentItem) return;

        if (currentItem.kind === "thread") {
            if (ev.key === "ArrowLeft" || ev.key === "h") {
                stop();
                const groupNavKey = `group:${groupKey(currentItem.workbenchId)}`;
                setCursorKey(groupNavKey);
                scrollNavKeyIntoView(groupNavKey);
            } else if (ev.key === "Enter" || ev.key === " ") {
                stop();
                store.openThread(currentItem.thread.id);
                if (ev.key === "Enter") window.requestAnimationFrame(() => keyboard.focusZone("composer"));
            } else if (ev.key === "x" || ev.key === "ContextMenu") {
                stop();
                const rect = findNavEl(currentItem.navKey)?.getBoundingClientRect();
                setOperations(threadOperations(currentItem.thread));
                queueMicrotask(() => { if (rect) openOperationsRef.current(rect.left + Math.min(rect.width - 24, 160), rect.bottom); });
            } else if (ev.key === "r" || ev.key === "F2") {
                stop();
                void renameThread(currentItem.thread);
            }
            return;
        }

        if (ev.key === "Enter" || ev.key === " ") { stop(); setGroupCollapsed(currentItem.workbenchId); }
        else if (ev.key === "ArrowLeft" || ev.key === "h") { stop(); setGroupCollapsed(currentItem.workbenchId, true); }
        else if (ev.key === "ArrowRight" || ev.key === "l") {
            stop();
            if (currentItem.collapsed) setGroupCollapsed(currentItem.workbenchId, false);
            else if (currentItem.threadCount > 0) moveTo(idx + 1);
        } else if (ev.key === "n") { stop(); onNewThreadInWorkbench?.(currentItem.workbenchId); }
        else if ((ev.key === "x" || ev.key === "ContextMenu") && currentItem.workbenchId !== "") {
            stop();
            clickWorkbenchTrigger(currentItem.navKey);
        }
    };

    const fallbackRow: PlaygroundThreadSummary = threads[0] ?? {
        id: "", title: "", updatedAt: 0, workbenchId: "", workspaceJobId: "", runState: "", loading: false, hasPendingApproval: false,
    };

    return (
        <div
            ref={listRef}
            tabIndex={-1}
            className={ThreadListClass}
            data-list-focused={keyboard.activeZone === "sidebar" ? "true" : undefined}
            onKeyDown={handleListKeyDown}
        >
            {orderedGroups.map(group => {
                const key = groupKey(group.workbenchId);
                const collapsed = collapsedGroups.has(key);
                const active = key === activeGroupKey;
                const title = group.workbench?.name || (group.workbenchId === "" ? "Chats" : "Workbench");
                const newThreadLabel = group.workbenchId === "" ? "New chat" : `New thread in ${title}`;
                const remainingSecs = workbenchRemainingSeconds(group.workbench, workspace, nowMs);
                const showTimeWarning = remainingSecs > 0 && remainingSecs < 3600;

                return <div key={key} className="inference-workbench-group" data-active={active}>
                    <div
                        className="inference-workbench-heading"
                        title={group.workbench?.folderPath ?? ""}
                        data-nav-key={`group:${key}`}
                        data-cursor={activeCursorKey === `group:${key}` ? "true" : undefined}
                        onMouseDown={() => setCursorKey(`group:${key}`)}
                    >
                        <button
                            type="button"
                            className="inference-workbench-leading"
                            aria-expanded={!collapsed}
                            onClick={() => setGroupCollapsed(group.workbenchId)}
                            title={collapsed ? `Expand ${title}` : `Collapse ${title}`}
                        >
                            {collapsed ? <Icon name="heroChevronRight" size={12}/> : <>
                                <span className="icon-default"><Icon name={group.workbenchId === "" ? "heroChatBubbleLeftRight" : "heroFolderOpen"} size={13}/></span>
                                <span className="icon-hover"><Icon name="heroChevronDown" size={12}/></span>
                            </>}
                        </button>
                        <button
                            type="button"
                            className="inference-workbench-title-btn"
                            aria-expanded={!collapsed}
                            onClick={() => setGroupCollapsed(group.workbenchId)}
                            title={title}
                        >
                            <span className="inference-workbench-title">{title}</span>
                            {showTimeWarning ? <span className="workbench-time-warning" title="Less than an hour remaining">
                                <Icon name="heroExclamationTriangle" size={11}/>
                                {formatRemainingTime(remainingSecs)}
                            </span> : null}
                        </button>
                        {group.workbenchId !== "" ? <WorkspaceSwitcher
                            threadId={currentThreadId}
                            workbench={group.workbench}
                            isActive={active}
                            badge={active ? <PlaygroundShortcutHint action="workbenchSettings" overlay/> : undefined}
                        /> : null}
                        {onNewThreadInWorkbench ? <button
                            type="button"
                            className="inference-workbench-add"
                            aria-label={newThreadLabel}
                            title={newThreadLabel}
                            onClick={ev => { ev.preventDefault(); ev.stopPropagation(); onNewThreadInWorkbench(group.workbenchId); }}
                        >
                            <Icon name="heroPlus" size={12}/>
                        </button> : null}
                    </div>
                    {collapsed ? null : group.threads.length === 0 ? (
                        <div className="inference-workbench-empty">{group.workbenchId === "" ? "No chats yet" : "No threads yet"}</div>
                    ) : (
                        <div className="inference-thread-tabs">
                            {group.threads.map(thread => {
                                const threadActive = thread.id === currentThreadId;
                                const openMenu = (left: number, top: number) => {
                                    setOperations(threadOperations(thread));
                                    queueMicrotask(() => openOperationsRef.current(left, top));
                                };
                                return <div
                                    key={thread.id}
                                    className="inference-thread-row"
                                    data-active={threadActive}
                                    data-nav-key={`thread:${thread.id}`}
                                    data-cursor={activeCursorKey === `thread:${thread.id}` ? "true" : undefined}
                                    onMouseDown={() => setCursorKey(`thread:${thread.id}`)}
                                    onContextMenu={ev => { ev.preventDefault(); ev.stopPropagation(); setCursorKey(`thread:${thread.id}`); openMenu(ev.clientX, ev.clientY); }}
                                >
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setCursorKey(`thread:${thread.id}`);
                                            store.openThread(thread.id);
                                            window.requestAnimationFrame(() => keyboard.focusZone("composer"));
                                        }}
                                    >
                                        <ThreadRowGutter thread={thread} loading={loadingThreadIds.includes(thread.id)} unread={unreadThreadIds.includes(thread.id)}/>
                                        <span className="inference-thread-row-title">{thread.title || "New thread"}</span>
                                    </button>
                                    {threadActive ? (
                                        <button
                                            type="button"
                                            className="inference-thread-row-menu"
                                            aria-label="Thread operations"
                                            onClick={ev => {
                                                ev.preventDefault();
                                                ev.stopPropagation();
                                                const rect = ev.currentTarget.getBoundingClientRect();
                                                openMenu(rect.left, rect.bottom);
                                            }}
                                        >
                                            <Icon name="ellipsis" size={12}/>
                                        </button>
                                    ) : null}
                                </div>;
                            })}
                        </div>
                    )}
                </div>;
            })}
            <Operations
                entityNameSingular="thread"
                operations={operations}
                forceEvaluationOnOpen
                openFnRef={openOperationsRef}
                selected={[]}
                extra={undefined}
                row={fallbackRow}
                hidden
                location="IN_ROW"
            />
        </div>
    );
}

const EMPTY_TASKS: PlaygroundTask[] = [];

interface PopoverRowItem {
    key: string;
    sectionHeader?: string;
    title: string;
    tooltip: string;
    subtitle: string;
    tone: "default" | "warning" | "error";
    icon: IconName;
    spinning?: boolean;
    viewing?: boolean;
    onActivate: () => void;
    actionTooltip?: string;
    actionIcon?: IconName;
    onAction?: () => void;
    details?: React.ReactNode;
}

function TasksOverviewButton({rootThreadId, activeThreadId}: {rootThreadId: string; activeThreadId: string}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const tasks = usePlaygroundSelector(s => (rootThreadId ? (s.tasksByThread[rootThreadId] ?? EMPTY_TASKS) : EMPTY_TASKS));
    const workspace = usePlaygroundSelector(s => s.activeThread?.workspace ?? null);
    const [open, setOpen] = React.useState(false);
    const [expandedProcessId, setExpandedProcessId] = React.useState<string | null>(null);
    const [cursorIdx, setCursorIdx] = React.useState(0);
    const anchorRef = React.useRef<HTMLDivElement | null>(null);
    const popoverRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);

    const closePopover = React.useCallback((restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
            const target = previousFocusRef.current;
            previousFocusRef.current = null;
            window.requestAnimationFrame(() => {
                if (target && target.isConnected) target.focus({preventScroll: true});
                else keyboard.focusZone("composer");
            });
        }
    }, [keyboard]);

    const handleDismissClose = React.useCallback(() => setOpen(false), []);
    const handleDismissEscape = React.useCallback(() => closePopover(true), [closePopover]);
    useMenuDismissal({open, rootRef: anchorRef, menuRef: popoverRef, onClose: handleDismissClose, onEscape: handleDismissEscape});

    React.useEffect(() => {
        setExpandedProcessId(null);
        setCursorIdx(0);
    }, [rootThreadId]);

    const visibleTasks = React.useMemo(
        () => tasks.filter(t => playgroundTaskIsActive(t.status) || t.status === "failed"),
        [tasks],
    );
    const exposedInterfaces = React.useMemo(
        () => (workspace && workspace.state === "RUNNING" && workspace.jobId ? (workspace.interfaces ?? []) : []),
        [workspace],
    );

    const popoverItems = React.useMemo<PopoverRowItem[]>(() => {
        const items: PopoverRowItem[] = visibleTasks.map(task => {
            const isSubagent = task.kind === "subagent";
            const active = playgroundTaskIsActive(task.status);
            const tone = task.status === "awaiting_approval" ? "warning" : task.status === "failed" ? "error" : "default";
            const expanded = !isSubagent && expandedProcessId === task.id;
            return {
                key: `${task.kind}:${task.id}`,
                title: task.title || (isSubagent ? "Sub-agent" : task.id),
                tooltip: task.title,
                subtitle: `${isSubagent ? "Sub-agent" : "Process"}, ${playgroundTaskStatusLabel(task.status)}${task.subtitle ? `, ${task.subtitle}` : ""}`,
                tone,
                icon: isSubagent ? "heroCpuChip" : "heroCommandLine",
                spinning: task.status === "running",
                viewing: isSubagent && task.subagentId === activeThreadId,
                onActivate: () => {
                    if (isSubagent && task.subagentId) {
                        store.openThread(task.subagentId);
                        setOpen(false);
                    } else {
                        setExpandedProcessId(prev => prev === task.id ? null : task.id);
                    }
                },
                actionTooltip: active && client ? "Interrupt task" : undefined,
                actionIcon: active && client ? "heroStopCircle" : undefined,
                onAction: active && client ? () => client.stopTask(rootThreadId, task.kind, task.id) : undefined,
                details: expanded ? (
                    <div className="playground-task-details">
                        <div style={{fontFamily: "monospace", color: "var(--textPrimary)"}}>{task.title}</div>
                        {task.subtitle ? <div>{task.subtitle}</div> : null}
                        {!active ? <div>Exit code: {task.exitCode}</div> : null}
                    </div>
                ) : undefined,
            };
        });
        if (workspace?.jobId) {
            exposedInterfaces.forEach((iface, idx) => {
                items.push({
                    key: `port:${iface.name}`,
                    sectionHeader: idx === 0 && visibleTasks.length > 0 ? "Exposed ports" : undefined,
                    title: iface.name,
                    tooltip: iface.hostname || iface.name,
                    subtitle: `${iface.tls ? "HTTPS" : "HTTP"}, port ${iface.port}`,
                    tone: "default",
                    icon: "heroGlobeEuropeAfrica",
                    onActivate: () => {
                        setOpen(false);
                        void openJobInterface(workspace.jobId, iface.name);
                    },
                    actionTooltip: client ? `Close ${iface.name}` : undefined,
                    actionIcon: client ? "heroXMark" : undefined,
                    onAction: client ? () => {
                        void client.rpcCloseWorkspacePort(rootThreadId, iface.name).catch(err => {
                            sendFailureNotification(errorMessageOrDefault(err, `Could not close ${iface.name}.`));
                        });
                    } : undefined,
                });
            });
        }
        return items;
    }, [activeThreadId, client, expandedProcessId, exposedInterfaces, rootThreadId, store, visibleTasks, workspace?.jobId]);

    React.useEffect(() => {
        if (cursorIdx >= popoverItems.length && popoverItems.length > 0) setCursorIdx(popoverItems.length - 1);
    }, [cursorIdx, popoverItems.length]);

    const openPopover = React.useCallback(() => {
        if (!rootThreadId) return;
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        setCursorIdx(0);
        setOpen(true);
        if (client) {
            client.refreshTasks(rootThreadId);
            client.refreshWorkspace(rootThreadId);
        }
    }, [client, rootThreadId]);

    const toggleOpen = React.useCallback(() => {
        if (open) closePopover(true);
        else openPopover();
    }, [closePopover, open, openPopover]);

    usePlaygroundShortcutAction("toggleTasks", toggleOpen, rootThreadId !== "");

    const cursorIdxRef = React.useRef(cursorIdx);
    cursorIdxRef.current = cursorIdx;

    React.useEffect(() => {
        if (!open) return;
        const focusPopover = () => {
            popoverRef.current?.focus({preventScroll: true});
            keyboard.setActiveZone("tasks");
        };
        focusPopover();
        const rafId = window.requestAnimationFrame(focusPopover);

        const onKeyDown = (ev: KeyboardEvent) => {
            if (isModalOpen()) return;
            if (popoverItems.length === 0) {
                if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); ev.stopPropagation(); }
                return;
            }
            const idx = Math.max(0, Math.min(popoverItems.length - 1, cursorIdxRef.current));
            const item = popoverItems[idx];
            if (playgroundIsDeleteKey(ev)) {
                ev.preventDefault();
                ev.stopPropagation();
                item?.onAction?.();
                return;
            }
            const nextIdx = nextListNavigationIndex(ev, popoverItems.length, idx, false);
            if (nextIdx !== null) {
                ev.preventDefault();
                ev.stopPropagation();
                setCursorIdx(nextIdx);
                return;
            }
            if (ev.key === "Enter" || ev.key === " " || ev.key === "x" || ev.key === "ContextMenu") {
                ev.preventDefault();
                ev.stopPropagation();
                item?.onActivate();
            }
        };
        const onFocusIn = (event: FocusEvent) => {
            const target = event.target as Node | null;
            if (target && !anchorRef.current?.contains(target)) setOpen(false);
        };
        document.addEventListener("focusin", onFocusIn);
        window.addEventListener("keydown", onKeyDown, true);
        return () => {
            window.cancelAnimationFrame(rafId);
            document.removeEventListener("focusin", onFocusIn);
            window.removeEventListener("keydown", onKeyDown, true);
        };
    }, [keyboard, open, popoverItems]);

    React.useEffect(() => {
        if (!open) return;
        popoverRef.current?.querySelector<HTMLElement>(`[data-task-item-idx="${cursorIdx}"]`)?.scrollIntoView({block: "nearest"});
    }, [cursorIdx, open]);

    if (!rootThreadId) return null;

    const subagentCount = visibleTasks.filter(t => t.kind === "subagent").length;
    const processCount = visibleTasks.filter(t => t.kind === "process").length;
    const needsApproval = visibleTasks.some(t => t.pendingApproval || t.status === "awaiting_approval");
    const countParts: string[] = [];
    if (subagentCount > 0) countParts.push(`${subagentCount} ${subagentCount === 1 ? "agent" : "agents"}`);
    if (processCount > 0) countParts.push(`${processCount} ${processCount === 1 ? "process" : "processes"}`);
    if (exposedInterfaces.length > 0) countParts.push(`${exposedInterfaces.length} ${exposedInterfaces.length === 1 ? "port" : "ports"}`);
    const taskStat = countParts.length > 0 ? countParts.join(", ") : "Idle";

    return <div ref={anchorRef} className="playground-tasks-anchor">
        <button type="button" className="playground-tasks-trigger" data-open={open} aria-expanded={open} onClick={toggleOpen}>
            <div className="playground-tasks-trigger-head">
                <span>Tasks</span>
                <PlaygroundShortcutHint action="toggleTasks"/>
            </div>
            <div className="playground-tasks-trigger-counts">
                <span className="playground-ellipsis" title={needsApproval ? "A task is waiting for approval" : taskStat} style={needsApproval ? {color: "var(--warningMain)"} : undefined}>
                    {needsApproval ? "Needs approval" : taskStat}
                </span>
            </div>
        </button>
        {open ? (
            <div ref={popoverRef} tabIndex={-1} className="playground-tasks-popover" data-playground-zone="tasks" data-pane-active="true" role="dialog" aria-label="Background tasks">
                <div className="playground-tasks-popover-header"><span>Tasks</span></div>
                {popoverItems.length === 0 ? (
                    <div style={{padding: "16px 12px", fontSize: 12, color: "var(--textSecondary)", textAlign: "center"}}>
                        No active background sub-agents, processes, or exposed ports in this thread.
                    </div>
                ) : (
                    <div className="playground-tasks-list">
                        {popoverItems.map((item, idx) => (
                            <React.Fragment key={item.key}>
                                {item.sectionHeader ? <div className="playground-task-section-head">{item.sectionHeader}</div> : null}
                                <div
                                    className="playground-task-item"
                                    data-task-item-idx={idx}
                                    data-active={item.viewing || undefined}
                                    data-cursor={idx === cursorIdx ? "true" : undefined}
                                    onMouseEnter={() => setCursorIdx(idx)}
                                >
                                    <div className="playground-task-row">
                                        <button type="button" className="playground-task-main" onClick={item.onActivate}>
                                            <span className="playground-task-icon" data-tone={item.tone}>
                                                {item.spinning ? <UcxSpinner size={13}/> : <Icon name={item.icon} size={14}/>}
                                            </span>
                                            <div style={{flex: 1, minWidth: 0}}>
                                                <div className="playground-task-title" title={item.tooltip}>{item.title}</div>
                                                <div className="playground-task-subtitle" data-tone={item.tone}>{item.subtitle}</div>
                                            </div>
                                        </button>
                                        {item.onAction && item.actionIcon && item.actionTooltip ? (
                                            <TooltipV2 tooltip={item.actionTooltip}>
                                                <button
                                                    type="button"
                                                    className="playground-task-stop"
                                                    aria-label={item.actionTooltip}
                                                    onClick={e => { e.stopPropagation(); item.onAction?.(); }}
                                                >
                                                    <Icon name={item.actionIcon} size={item.actionIcon === "heroStopCircle" ? 16 : 15}/>
                                                </button>
                                            </TooltipV2>
                                        ) : null}
                                    </div>
                                    {item.details}
                                </div>
                            </React.Fragment>
                        ))}
                    </div>
                )}
            </div>
        ) : null}
    </div>;
}

function ContextWindowIndicator(): React.ReactNode {
    const lastQuery = usePlaygroundSelector(s => s.activeThread?.lastQuery);
    const modelId = usePlaygroundSelector(s => s.selectedModelId);
    const catalog = usePlaygroundSelector(s => s.catalog);
    const contextTokens = (lastQuery?.input ?? 0) + (lastQuery?.cachedInput ?? 0) + (lastQuery?.output ?? 0);
    const contextWindow = catalog?.models.find(m => m.name === modelId)?.contextWindow ?? 0;
    const percent = contextWindow > 0 ? Math.round((contextTokens / contextWindow) * 100) : null;
    if (contextTokens <= 0 && percent === null) return null;
    const stat = percent === null ? compactTokenCount(contextTokens) : `${compactTokenCount(contextTokens)} (${percent}%)`;
    return <div className="playground-context-window">
        <span style={{fontWeight: "bold", flex: "none"}}>Context window</span>
        <span className="playground-ellipsis" title={`${formatNumber(contextTokens)} tokens${percent === null ? "" : ` of ${formatNumber(contextWindow)} (${percent}%)`}`}>
            {stat}
        </span>
    </div>;
}

export function PlaygroundThreadSidebar({
    width,
    onResizeWidth,
    showThreads,
    onRequestSidebarOpen,
    onNewThread,
    onNewThreadInWorkbench,
}: {
    width: number;
    onResizeWidth: (nextWidth: number) => void;
    showThreads: boolean;
    onRequestSidebarOpen?: () => void;
    onNewThread: () => void;
    onNewThreadInWorkbench: (workbenchId: string) => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const connected = usePlaygroundSelector(selectIsConnected);
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const rootThreadId = usePlaygroundSelector(s => s.activeThread?.parentThreadId || s.activeThreadId);
    const connection = usePlaygroundSelector(s => s.connection);
    const activeWorkbenchId = usePlaygroundSelector(selectActiveWorkbenchId);
    const activeWorkbenchName = usePlaygroundSelector(s =>
        activeWorkbenchId ? (s.workbenches.find(w => w.id === activeWorkbenchId)?.name ?? "") : "",
    );
    const hasContextWindow = usePlaygroundSelector(s => {
        const lq = s.activeThread?.lastQuery;
        const tokens = (lq?.input ?? 0) + (lq?.cachedInput ?? 0) + (lq?.output ?? 0);
        const cw = s.catalog?.models.find(m => m.name === s.selectedModelId)?.contextWindow ?? 0;
        return tokens > 0 || cw > 0;
    });
    const newThreadTooltip = activeWorkbenchName ? `New thread in ${activeWorkbenchName}` : "New chat";
    const projectSwitcherWrapRef = React.useRef<HTMLDivElement | null>(null);
    const newWorkbenchOpenRef = React.useRef<(() => void) | null>(null);

    usePlaygroundShortcutAction("switchProject", () => {
        onRequestSidebarOpen?.();
        projectSwitcherWrapRef.current?.querySelector<HTMLElement>('[data-dropdown-trigger], [role="button"], button')?.click();
    });
    usePlaygroundShortcutAction("newWorkbench", () => {
        newWorkbenchOpenRef.current?.();
    }, connected && Boolean(client));

    const hasFooter = hasContextWindow || rootThreadId !== "";
    const controlsTooltip = `Keyboard shortcuts (${playgroundShortcutCompact("showControls")})`;

    const header = <div className="playground-sidebar-header-row">
        <div ref={projectSwitcherWrapRef} style={{position: "relative", flex: 1, minWidth: 0, display: "flex", alignItems: "center"}}>
            <ProjectSwitcher variant="sidebar"/>
            <PlaygroundShortcutHint action="switchProject" overlay/>
        </div>
        <div className="playground-sidebar-header-actions">
            <TooltipV2 tooltip={newThreadTooltip} disabled={!connected || !client}>
                <button
                    type="button"
                    className="playground-sidebar-header-btn"
                    aria-label={newThreadTooltip}
                    disabled={!connected || !client}
                    style={{position: "relative"}}
                    onClick={onNewThread}
                >
                    <Icon name="heroPencilSquare" size={15}/>
                    <PlaygroundShortcutHint action="newThread" overlay/>
                </button>
            </TooltipV2>
            <NewWorkbenchButton
                disabled={!connected}
                className="playground-sidebar-header-btn"
                badge={<PlaygroundShortcutHint action="newWorkbench" overlay/>}
                openRef={newWorkbenchOpenRef}
            />
        </div>
    </div>;

    return <ResizableSidebar
        placement="right"
        width={width}
        minWidth={PLAYGROUND_SIDEBAR_MIN_WIDTH}
        maxWidth={PLAYGROUND_SIDEBAR_MAX_WIDTH}
        defaultWidth={PLAYGROUND_SIDEBAR_DEFAULT_WIDTH}
        onResizeWidth={onResizeWidth}
        className="playground-sidebar"
        data-open={showThreads}
        data-playground-zone="sidebar"
        data-pane-active={keyboard.activeZone === "sidebar" ? "true" : undefined}
        tabIndex={-1}
        onClick={stopPropagation}
        header={header}
        beforeFooter={
            <div style={{display: "flex", alignItems: "center", gap: 2, width: "100%", paddingLeft: 6}}>
                <PlaygroundShortcutHint action="focusSidebar"/>
                <span style={{flex: 1}}/>
                <IconButton tooltip="Settings" icon="heroCog6Tooth" onClick={() => keyboard.openSettings("instructions")}/>
                <IconButton tooltip={controlsTooltip} icon="heroQuestionMarkCircle" onClick={() => keyboard.openSettings("controls")}/>
            </div>
        }
        footer={hasFooter ? (
            <div className="playground-sidebar-footer-inner">
                <TasksOverviewButton rootThreadId={rootThreadId} activeThreadId={currentThreadId}/>
                <ContextWindowIndicator/>
            </div>
        ) : undefined}
    >
        {connection.ready ? (
            <ThreadListNode onNewThreadInWorkbench={onNewThreadInWorkbench} onRequestSidebarOpen={onRequestSidebarOpen}/>
        ) : connection.noAllocation || connection.noStorage ? (
            <Text color="textSecondary" fontSize="12px" p={8}>No active allocation.</Text>
        ) : !connection.loadingSession && connection.error ? (
            <Text color="textSecondary" fontSize="12px" p={8}>{connection.error}</Text>
        ) : (
            <Text color="textSecondary" fontSize="12px" p={8}>Loading...</Text>
        )}
    </ResizableSidebar>;
}
