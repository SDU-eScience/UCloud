import * as React from "react";
import {sendFailureNotification} from "@/Notifications";
import {inferenceThreadStore} from "./ThreadStore";
import {
    PlaygroundCatalog,
    PlaygroundChatMessage,
    PlaygroundClient,
    PlaygroundClientCallbacks,
    PlaygroundCustomizationOverview,
    PlaygroundHelloAck,
    PlaygroundMessagePart,
    PlaygroundPendingApproval,
    PlaygroundSendAttachment,
    PlaygroundTask,
    PlaygroundThreadDetail,
    PlaygroundThreadGroup,
    PlaygroundThreadSummary,
    PlaygroundWorkbench,
    PlaygroundWorkspaceStatus,
} from "./PlaygroundProtocol";

const PLAYGROUND_THREAD_PAGE_SIZE = 100;

export interface PlaygroundConnectionState {
    connected: boolean;
    ready: boolean;
    showReconnecting: boolean;
    loadingSession: boolean;
    error: string;
    noAllocation: boolean;
    noStorage: boolean;
    connectTo: string;
    sessionToken: string;
    providerDomain: string;
}

export interface PlaygroundWorkbenchFlow {
    mode: "new" | "edit";
    threadId: string;
    providerId: string;
    folderPath: string;
    workbenchId: string;
}

export interface PlaygroundStoreState {
    connection: PlaygroundConnectionState;
    catalog: PlaygroundCatalog | null;
    workbenches: PlaygroundWorkbench[];
    threads: PlaygroundThreadSummary[];
    threadGroups: PlaygroundThreadGroup[];
    loadingThreadGroups: string[];
    loadingThreadIds: string[];
    activeThreadId: string;
    draftWorkbenchId: string;
    selectedModelId: string;
    selectedReasoningEffort: string;
    activeThread: PlaygroundThreadDetail | null;
    tasksByThread: Record<string, PlaygroundTask[]>;
    composerFocusSeq: number;
    composerPromptSeq: number;
    unreadThreadIds: string[];
    customization: PlaygroundCustomizationOverview | null;
    workbenchFlow: PlaygroundWorkbenchFlow | null;
}

const EMPTY_WORKSPACE_STATUS: PlaygroundWorkspaceStatus = Object.freeze({
    attached: false,
    workbenchId: "",
    workbenchName: "",
    jobId: "",
    jobName: "",
    appName: "",
    providerId: "",
    state: "",
    cpu: 0,
    memoryGb: 0,
    gpu: 0,
    timeRemainingSeconds: 0,
    dynamicFolderMounts: false,
    folderPath: "",
    mounts: [],
    interfaces: [],
    error: "",
});

const EMPTY_MESSAGE_PART_BASE: Omit<PlaygroundMessagePart, "kind"> = Object.freeze({
    text: "",
    summary: "",
    body: "",
    open: false,
    fileName: "",
    url: "",
    toolName: "",
    status: "",
    imageId: "",
    imagePath: "",
    modelName: "",
    prompt: "",
    revisedPrompt: "",
    fileId: "",
    filePath: "",
    transcriptPath: "",
    transcriptUrl: "",
    transcriptionFormat: "",
    audioMilliseconds: 0,
    workspacePath: "",
    workspaceContainerPath: "",
    workspaceMimeType: "",
    interfaceName: "",
    interfaceJobId: "",
    interfacePort: 0,
    interfaceTls: false,
    interfacePath: "",
});

const EMPTY_PENDING_APPROVAL: PlaygroundPendingApproval = Object.freeze({
    active: true,
    kind: "",
    threadId: "",
    toolCallId: "",
    title: "",
    reason: "",
    url: "",
    workbenchId: "",
    suggestedName: "",
    suggestedDurationMinutes: 0,
    suggestedFoldersHint: "",
    suggestedFolderName: "",
    minCpu: 0,
    minMemoryGb: 0,
    currentInitScript: "",
    suggestedInitScript: "",
    restartWorkbench: false,
    folderHint: "",
    suggestedPath: "",
    suggestedExtendMinutes: 0,
    exposePortName: "",
    exposePort: 0,
    exposePortTls: false,
    exposePortPath: "",
    questions: [],
});

export function emptyWorkspaceStatus(providerId = "", workbenchId = ""): PlaygroundWorkspaceStatus {
    return {...EMPTY_WORKSPACE_STATUS, providerId, workbenchId, mounts: [], interfaces: []};
}

export function emptyPlaygroundMessagePart(overrides: Partial<PlaygroundMessagePart> & {kind: PlaygroundMessagePart["kind"]}): PlaygroundMessagePart {
    return {...EMPTY_MESSAGE_PART_BASE, ...overrides};
}

export function emptyPendingApproval(overrides: Partial<PlaygroundPendingApproval>): PlaygroundPendingApproval {
    return {...EMPTY_PENDING_APPROVAL, questions: [], ...overrides};
}

export function selectActiveWorkbenchId(s: PlaygroundStoreState): string {
    return s.threads.find(t => t.id === s.activeThreadId)?.workbenchId
        || s.activeThread?.workbenchId
        || s.draftWorkbenchId
        || "";
}

export function selectActiveWorkspace(s: PlaygroundStoreState): PlaygroundWorkspaceStatus {
    return s.activeThread?.workspace ?? EMPTY_WORKSPACE_STATUS;
}

export function selectIsConnected(s: PlaygroundStoreState): boolean {
    const c = s.connection;
    return c.connected && c.ready && c.error === "";
}

export function selectConnectionStatus(s: PlaygroundStoreState): string {
    const c = s.connection;
    if (c.loadingSession || !c.ready) return "Connecting...";
    if (!c.connected) return "Reconnecting...";
    if (c.error !== "") return "Connection issue";
    return "Connected";
}

function defaultTextModel(catalog: PlaygroundCatalog | null): string {
    if (!catalog) return "";
    return catalog.models
        .filter(m => m.capabilities.includes("TextGeneration"))
        .map(m => m.name)
        .sort()[0] ?? "";
}

function defaultEffortForModel(catalog: PlaygroundCatalog | null, modelId: string): string {
    return catalog?.models.find(m => m.name === modelId)?.defaultReasoningEffort ?? "";
}

function sortByUpdatedAt<T extends {updatedAt: number}>(list: T[]): T[] {
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

function upsertByUpdatedAt<T extends {id: string; updatedAt: number}>(list: T[], item: T): T[] {
    const idx = list.findIndex(x => x.id === item.id);
    const next = idx >= 0 ? list.map((x, i) => (i === idx ? item : x)) : [item, ...list];
    return sortByUpdatedAt(next);
}

function initialStoreState(activeThreadId: string, selectedModelId: string): PlaygroundStoreState {
    return {
        connection: {
            connected: false,
            ready: false,
            showReconnecting: false,
            loadingSession: true,
            error: "",
            noAllocation: false,
            noStorage: false,
            connectTo: "",
            sessionToken: "",
            providerDomain: "",
        },
        catalog: null,
        workbenches: [],
        threads: [],
        threadGroups: [],
        loadingThreadGroups: [],
        loadingThreadIds: [],
        activeThreadId,
        draftWorkbenchId: "",
        selectedModelId,
        selectedReasoningEffort: "",
        activeThread: null,
        tasksByThread: {},
        composerFocusSeq: 0,
        composerPromptSeq: 0,
        unreadThreadIds: [],
        customization: null,
        workbenchFlow: null,
    };
}

export function createPlaygroundStore(initialThreadId: string, initialModelId: string) {
    let client: PlaygroundClient | null = null;
    let hubEpoch = "";
    let lastSeq = 0;
    let reconnectBannerTimer: number | null = null;
    let customizationReqSeq = 0;
    let pendingThreadCreation = false;
    let onUrlThreadChange: ((threadId: string) => void) | null = null;
    const threadCache = new Map<string, PlaygroundThreadDetail>();
    const prefetching = new Set<string>();
    const drafts = new Map<string, string>();
    const listeners = new Set<() => void>();

    let state: PlaygroundStoreState = initialStoreState(initialThreadId, initialModelId);

    const emit = () => {
        listeners.forEach(fn => fn());
    };

    const setState = (patch: Partial<PlaygroundStoreState>) => {
        state = {...state, ...patch};
        emit();
    };

    const setConnectionPatch = (patch: Partial<PlaygroundConnectionState>) => {
        setState({connection: {...state.connection, ...patch}});
    };

    const clearReconnectTimer = () => {
        if (reconnectBannerTimer !== null) {
            window.clearTimeout(reconnectBannerTimer);
            reconnectBannerTimer = null;
        }
    };

    const syncGlobalThreadStore = (summaries: PlaygroundThreadSummary[]) => {
        inferenceThreadStore.update(summaries.map(t => ({
            id: t.id,
            title: t.title,
            updatedAt: t.updatedAt,
            runState: t.runState,
            workspaceJobId: t.workspaceJobId,
        })));
    };

    const updateCachedThread = (threadId: string, updater: (detail: PlaygroundThreadDetail) => PlaygroundThreadDetail, emitIfActive = true): PlaygroundThreadDetail | null => {
        const existing = threadCache.get(threadId) ?? (state.activeThread?.id === threadId ? state.activeThread : null);
        if (!existing) return null;
        const next = updater(existing);
        if (next === existing) return existing;
        threadCache.set(threadId, next);
        if (state.activeThreadId === threadId) {
            state = {...state, activeThread: next};
            if (emitIfActive) emit();
        }
        return next;
    };

    const updateCachedMessage = (
        threadId: string,
        msgIdx: number,
        updater: (msg: PlaygroundChatMessage) => PlaygroundChatMessage,
        rev?: number,
    ) => {
        updateCachedThread(threadId, detail => {
            if (msgIdx < 0 || msgIdx >= detail.messages.length) return detail;
            const messages = [...detail.messages];
            messages[msgIdx] = updater(messages[msgIdx]);
            return rev !== undefined ? {...detail, revision: rev, messages} : {...detail, messages};
        });
    };

    const resolveSelectedModel = (catalog: PlaygroundCatalog | null, current: string, preferred?: string): {modelId: string; effort: string} => {
        const has = (id: string) => Boolean(id && catalog?.models.some(m => m.name === id && m.capabilities.includes("TextGeneration")));
        const modelId = preferred && has(preferred) ? preferred : has(current) ? current : defaultTextModel(catalog);
        const model = catalog?.models.find(m => m.name === modelId);
        const effort = model && model.reasoningEfforts.some(e => e.value === state.selectedReasoningEffort)
            ? state.selectedReasoningEffort
            : (model?.defaultReasoningEffort ?? "");
        return {modelId, effort};
    };

    const setDraft = (threadId: string, text: string) => {
        const key = threadId || "__new__";
        if (text === "") drafts.delete(key);
        else drafts.set(key, text);
    };

    const setActiveThreadLocal = (threadId: string) => {
        if (threadId === "") {
            setState({activeThreadId: "", activeThread: null});
            return;
        }
        const cached = threadCache.get(threadId) ?? null;
        const resolved = cached?.modelId ? resolveSelectedModel(state.catalog, state.selectedModelId, cached.modelId) : null;
        setState({
            activeThreadId: threadId,
            activeThread: cached ?? state.activeThread,
            draftWorkbenchId: cached?.workbenchId ?? state.draftWorkbenchId,
            selectedModelId: resolved ? resolved.modelId : state.selectedModelId,
            selectedReasoningEffort: resolved ? resolved.effort : state.selectedReasoningEffort,
            unreadThreadIds: state.unreadThreadIds.filter(id => id !== threadId),
        });
    };

    const openThread = (threadId: string) => {
        prefetching.delete(threadId);
        setActiveThreadLocal(threadId);
        const active = state.activeThread;
        const rootId = active && active.id === threadId ? (active.parentThreadId || active.id) : threadId;
        onUrlThreadChange?.(rootId);
        if (client && threadId !== "") {
            const knownRev = active && active.id === threadId ? active.revision : 0;
            client.openThread(threadId, knownRev);
        }
    };

    const prefetchThread = (threadId: string) => {
        if (!client || threadId === "" || threadCache.has(threadId) || prefetching.has(threadId)) return;
        prefetching.add(threadId);
        client.openThread(threadId, 0, true);
    };

    return {
        getState: () => state,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        setClient(next: PlaygroundClient | null) {
            client = next;
        },
        getClient: () => client,
        setConnectionPatch,
        setSelectedModel(modelId: string) {
            setState({selectedModelId: modelId, selectedReasoningEffort: defaultEffortForModel(state.catalog, modelId)});
        },
        setSelectedReasoningEffort(effort: string) {
            setState({selectedReasoningEffort: effort});
        },
        createThread(workbenchId: string) {
            if (!client) return;
            pendingThreadCreation = true;
            client.createThread(workbenchId);
        },
        sendMessage(
            threadId: string,
            workbenchId: string,
            modelId: string,
            reasoningEffort: string,
            prompt: string,
            imageRef: string,
            audioRef: string,
            attachments: PlaygroundSendAttachment[],
        ) {
            if (!client) return;
            if (threadId === "") pendingThreadCreation = true;
            client.sendMessage(threadId, workbenchId, modelId, reasoningEffort, prompt, imageRef, audioRef, attachments);
        },
        setComposerPrompt(threadId: string, text: string) {
            setDraft(threadId, text);
            setState({composerPromptSeq: state.composerPromptSeq + 1});
        },
        setActiveThreadLocal,
        openThread,
        prefetchThread,
        resetForProjectChange() {
            clearReconnectTimer();
            hubEpoch = "";
            lastSeq = 0;
            customizationReqSeq++;
            pendingThreadCreation = false;
            threadCache.clear();
            prefetching.clear();
            drafts.clear();
            setState({
                ...initialStoreState("", state.selectedModelId),
                selectedReasoningEffort: state.selectedReasoningEffort,
                composerFocusSeq: state.composerFocusSeq,
                composerPromptSeq: state.composerPromptSeq,
            });
        },
        getDraft(threadId: string) {
            return drafts.get(threadId || "__new__") ?? "";
        },
        setDraft,
        loadMoreThreads(workbenchId: string) {
            const group = state.threadGroups.find(g => g.workbenchId === workbenchId);
            const activeClient = client;
            if (!group || group.next === "" || !activeClient || state.loadingThreadGroups.includes(workbenchId)) return;

            setState({loadingThreadGroups: [...state.loadingThreadGroups, workbenchId]});
            void activeClient.rpcThreadSummariesPage(workbenchId, group.next, PLAYGROUND_THREAD_PAGE_SIZE)
                .then(page => {
                    const threads = page.threads.reduce((all, thread) => upsertByUpdatedAt(all, thread), state.threads);
                    const threadGroups = state.threadGroups.map(current => current.workbenchId === workbenchId
                        ? {...current, threadCount: page.total, next: page.next}
                        : current);
                    state = {
                        ...state,
                        threads,
                        threadGroups,
                        loadingThreadGroups: state.loadingThreadGroups.filter(id => id !== workbenchId),
                    };
                    syncGlobalThreadStore(threads);
                    emit();
                })
                .catch(() => {
                    setState({loadingThreadGroups: state.loadingThreadGroups.filter(id => id !== workbenchId)});
                });
        },
        async refreshCustomization(workbenchId?: string): Promise<PlaygroundCustomizationOverview | null> {
            const activeClient = client;
            if (!activeClient || !state.connection.ready) return null;
            const reqSeq = ++customizationReqSeq;
            const targetWorkbenchId = workbenchId !== undefined ? workbenchId : selectActiveWorkbenchId(state);
            try {
                const overview = await activeClient.rpcListCustomization(targetWorkbenchId);
                if (reqSeq === customizationReqSeq) setState({customization: overview});
                return overview;
            } catch {
                return null;
            }
        },
        beginWorkbenchFlow(flow: PlaygroundWorkbenchFlow) {
            setState({workbenchFlow: flow});
        },
        endWorkbenchFlow() {
            if (state.workbenchFlow) setState({workbenchFlow: null});
        },
        buildCallbacks(
            onAuthError: (statusCode: number, reason: string) => void,
            onActiveThreadChange: (threadId: string) => void,
        ): PlaygroundClientCallbacks {
            onUrlThreadChange = onActiveThreadChange;
            return {
                getSyncState: () => {
                    const active = state.activeThread;
                    return {
                        hubEpoch,
                        lastSeq,
                        activeThreadId: state.activeThreadId,
                        activeThreadRev: active && active.id === state.activeThreadId ? active.revision : 0,
                        catalogHash: state.catalog?.hash ?? "",
                    };
                },
                onConnected() {
                    clearReconnectTimer();
                    prefetching.clear();
                    setConnectionPatch({connected: true, ready: true, showReconnecting: false, error: ""});
                },
                onDisconnected() {
                    setConnectionPatch({connected: false});
                    if (reconnectBannerTimer === null) {
                        reconnectBannerTimer = window.setTimeout(() => {
                            reconnectBannerTimer = null;
                            if (!state.connection.connected) setConnectionPatch({showReconnecting: true});
                        }, 1200);
                    }
                },
                onAuthError,
                onSeq(seq) {
                    if (seq > lastSeq) lastSeq = seq;
                },
                onHelloAck(ack: PlaygroundHelloAck) {
                    hubEpoch = ack.hubEpoch;
                    lastSeq = ack.currentSeq;
                    const catalog = ack.catalog ?? state.catalog;
                    if (ack.replayed) {
                        let activeThread = state.activeThread;
                        if (activeThread) {
                            const isLoading = ack.loadingThreadIds.includes(activeThread.id);
                            if (activeThread.loading !== isLoading) {
                                activeThread = {...activeThread, loading: isLoading};
                                threadCache.set(activeThread.id, activeThread);
                            }
                        }
                        setState({catalog, loadingThreadIds: ack.loadingThreadIds, loadingThreadGroups: [], activeThread});
                        return;
                    }
                    const workbenches = sortByUpdatedAt(ack.workbenches);
                    const threads = sortByUpdatedAt(ack.threadSummaries);
                    let activeThread = state.activeThread;
                    let activeThreadId = state.activeThreadId;
                    if (ack.activeThread) {
                        threadCache.set(ack.activeThread.id, ack.activeThread);
                        activeThread = ack.activeThread;
                        activeThreadId = ack.activeThread.id;
                    } else if (activeThreadId !== "" && !threads.some(t => t.id === activeThreadId)) {
                        activeThreadId = "";
                        activeThread = null;
                        onActiveThreadChange("");
                    }
                    const {modelId, effort} = resolveSelectedModel(catalog, state.selectedModelId, activeThread?.modelId || undefined);
                    let tasksByThread = state.tasksByThread;
                    if (activeThread) {
                        const rootId = activeThread.parentThreadId || activeThread.id;
                        tasksByThread = {...tasksByThread, [rootId]: activeThread.tasks};
                    }
                    state = {
                        ...state,
                        catalog,
                        workbenches,
                        threads,
                        threadGroups: ack.threadGroups,
                        loadingThreadGroups: [],
                        loadingThreadIds: ack.loadingThreadIds,
                        activeThreadId,
                        activeThread,
                        tasksByThread,
                        draftWorkbenchId: activeThread?.workbenchId ?? state.draftWorkbenchId,
                        selectedModelId: modelId,
                        selectedReasoningEffort: effort,
                    };
                    syncGlobalThreadStore(threads);
                    emit();
                },
                onThreadOpened(detail) {
                    threadCache.set(detail.id, detail);
                    const wasPrefetch = prefetching.delete(detail.id);
                    const createdThread = pendingThreadCreation && !wasPrefetch;
                    if (state.activeThreadId !== detail.id && !createdThread) return;
                    pendingThreadCreation = false;
                    const {modelId, effort} = resolveSelectedModel(state.catalog, state.selectedModelId, createdThread ? undefined : detail.modelId);
                    const rootId = detail.parentThreadId || detail.id;
                    const prevRootId = state.activeThread?.parentThreadId || state.activeThreadId;
                    state = {
                        ...state,
                        activeThreadId: detail.id,
                        activeThread: detail,
                        tasksByThread: {...state.tasksByThread, [rootId]: detail.tasks},
                        draftWorkbenchId: detail.workbenchId,
                        selectedModelId: modelId,
                        selectedReasoningEffort: effort,
                        composerFocusSeq: createdThread ? state.composerFocusSeq + 1 : state.composerFocusSeq,
                        unreadThreadIds: state.unreadThreadIds.filter(id => id !== detail.id),
                    };
                    if (prevRootId !== rootId) onActiveThreadChange(rootId);
                    emit();
                },
                onThreadSummary(summary) {
                    const prev = state.threads.find(t => t.id === summary.id);
                    const sorted = upsertByUpdatedAt(state.threads, summary);
                    let threadGroups = state.threadGroups.map(group => ({...group}));
                    const groupFor = (workbenchId: string) => {
                        let group = threadGroups.find(g => g.workbenchId === workbenchId);
                        if (!group) {
                            group = {workbenchId, threadCount: 0, next: ""};
                            threadGroups.push(group);
                        }
                        return group;
                    };
                    const prevWorkbenchId = prev?.workbenchId ?? "";
                    const nextWorkbenchId = summary.workbenchId ?? "";
                    if (!prev) {
                        groupFor(nextWorkbenchId).threadCount += 1;
                    } else if (prevWorkbenchId !== nextWorkbenchId) {
                        const previousGroup = threadGroups.find(g => g.workbenchId === prevWorkbenchId);
                        if (previousGroup) previousGroup.threadCount = Math.max(0, previousGroup.threadCount - 1);
                        groupFor(nextWorkbenchId).threadCount += 1;
                    }
                    updateCachedThread(summary.id, d => ({
                        ...d,
                        title: summary.title,
                        updatedAt: summary.updatedAt,
                        workbenchId: summary.workbenchId,
                        runState: summary.runState,
                        loading: summary.loading,
                    }), false);
                    let unreadThreadIds = state.unreadThreadIds;
                    const updatedNewer = !prev || summary.updatedAt > prev.updatedAt;
                    if (updatedNewer && summary.id !== state.activeThreadId && !unreadThreadIds.includes(summary.id)) {
                        unreadThreadIds = [...unreadThreadIds, summary.id];
                    }
                    state = {...state, threads: sorted, threadGroups, unreadThreadIds};
                    syncGlobalThreadStore(sorted);
                    emit();
                },
                onThreadRemoved(threadId) {
                    prefetching.delete(threadId);
                    threadCache.delete(threadId);
                    drafts.delete(threadId);
                    const removed = state.threads.find(t => t.id === threadId);
                    const nextThreads = state.threads.filter(t => t.id !== threadId);
                    const nextLoading = state.loadingThreadIds.filter(id => id !== threadId);
                    const wasActive = state.activeThreadId === threadId || state.activeThread?.parentThreadId === threadId;
                    const threadGroups = state.threadGroups.map(group => {
                        if (!removed || group.workbenchId !== (removed.workbenchId ?? "")) return group;
                        return {...group, threadCount: Math.max(0, group.threadCount - 1)};
                    });
                    let tasksByThread = state.tasksByThread;
                    if (threadId in tasksByThread) {
                        const {[threadId]: _, ...rest} = tasksByThread;
                        tasksByThread = rest;
                    }
                    state = {
                        ...state,
                        threads: nextThreads,
                        threadGroups,
                        loadingThreadIds: nextLoading,
                        tasksByThread,
                        activeThreadId: wasActive ? "" : state.activeThreadId,
                        activeThread: wasActive ? null : state.activeThread,
                        unreadThreadIds: state.unreadThreadIds.filter(id => id !== threadId),
                    };
                    if (wasActive) onActiveThreadChange("");
                    syncGlobalThreadStore(nextThreads);
                    emit();
                },
                onThreadLoading(threadId, loading) {
                    const has = state.loadingThreadIds.includes(threadId);
                    const nextLoading = loading && !has
                        ? [...state.loadingThreadIds, threadId]
                        : !loading && has
                            ? state.loadingThreadIds.filter(id => id !== threadId)
                            : state.loadingThreadIds;
                    updateCachedThread(threadId, d => ({...d, loading}), false);
                    setState({loadingThreadIds: nextLoading});
                },
                onMessageAppend(threadId, rev, startIndex, messages) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        revision: rev,
                        messages: [...detail.messages.slice(0, startIndex), ...messages],
                    }));
                },
                onMessagePart(threadId, msgIdx, partIdx, replace, part) {
                    updateCachedMessage(threadId, msgIdx, msg => {
                        const parts = [...msg.parts];
                        if (replace && partIdx >= 0 && partIdx < parts.length) parts[partIdx] = part;
                        else if (partIdx >= 0 && partIdx <= parts.length) parts.splice(partIdx, 0, part);
                        else parts.push(part);
                        return {...msg, parts};
                    });
                },
                onDelta(kind, threadId, msgIdx, partIdx, outputTokens, delta) {
                    const isText = kind === "text";
                    const partKind = isText ? "text" : "thinking";
                    updateCachedMessage(threadId, msgIdx, msg => {
                        const parts = [...msg.parts];
                        if (partIdx >= 0 && partIdx < parts.length && parts[partIdx].kind === partKind) {
                            parts[partIdx] = isText
                                ? {...parts[partIdx], text: parts[partIdx].text + delta}
                                : {...parts[partIdx], body: parts[partIdx].body + delta, status: "running"};
                        } else {
                            parts.push(emptyPlaygroundMessagePart(isText
                                ? {kind: "text", text: delta, status: "running"}
                                : {kind: "thinking", body: delta, open: true, status: "running"}));
                        }
                        return {
                            ...msg,
                            content: isText ? msg.content + delta : msg.content,
                            reasoning: isText ? msg.reasoning : msg.reasoning + delta,
                            outputTokens: Math.max(msg.outputTokens, outputTokens),
                            parts,
                        };
                    });
                },
                onMessageFinish(threadId, rev, msgIdx, content, reasoning, firstTokenAt, finishedAt, outputTokens, generationMs, promptCache) {
                    updateCachedMessage(threadId, msgIdx, msg => {
                        const parts = msg.parts.map(p => (p.status === "running" ? {...p, status: "completed"} : p));
                        if (content.trim() !== "" && !parts.some(p => p.kind === "text")) {
                            parts.push(emptyPlaygroundMessagePart({kind: "text", text: content, status: "completed"}));
                        }
                        return {...msg, content, reasoning, firstTokenAt, finishedAt, outputTokens, generationMs, promptCache, parts};
                    }, rev);
                },
                onMessagesTruncate(threadId, rev, newLen) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        revision: rev,
                        messages: detail.messages.slice(0, newLen),
                        compactions: detail.compactions.filter(c => c.cutMessageIndex <= newLen),
                    }));
                },
                onUsageUpdate(threadId, session, lastQuery) {
                    updateCachedThread(threadId, detail => ({...detail, sessionUsage: session, lastQuery}));
                },
                onCompactionStatus(threadId, compacting, status) {
                    updateCachedThread(threadId, detail => ({...detail, compacting, compactionStatus: status}));
                },
                onCompactionAdded(threadId, rev, record) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        revision: rev,
                        compactions: [...detail.compactions, record],
                    }));
                },
                onWorkspaceStatus(threadId, status) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        workbenchId: status.workbenchId,
                        workspace: status,
                    }), false);
                    let workbenches = state.workbenches;
                    if (status.workbenchId && status.attached) {
                        const expiresAtMs = status.state === "RUNNING" && status.timeRemainingSeconds > 0
                            ? Date.now() + status.timeRemainingSeconds * 1000
                            : 0;
                        workbenches = workbenches.map(wb => wb.id === status.workbenchId ? {
                            ...wb,
                            jobId: status.jobId || wb.jobId,
                            jobState: status.state,
                            jobExpiresAtMs: expiresAtMs,
                        } : wb);
                    }
                    setState({workbenches});
                },
                onApprovalUpdate(threadId, approval) {
                    const hasApproval = Boolean(approval?.active);
                    const nextRunState = (cur: string, loading: boolean) =>
                        hasApproval ? "awaiting_approval" : (cur === "awaiting_approval" ? (loading ? "running" : "idle") : cur);
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        pendingApproval: approval,
                        runState: nextRunState(detail.runState, detail.loading),
                    }), false);
                    const hasInternet = Boolean(threadCache.get(threadId)?.internetPermission?.active);
                    setState({
                        threads: state.threads.map(t => t.id === threadId ? {
                            ...t,
                            hasPendingApproval: hasApproval || hasInternet,
                            runState: nextRunState(t.runState, t.loading),
                        } : t),
                    });
                },
                onInternetUpdate(threadId, permission) {
                    const hasPerm = Boolean(permission?.active);
                    updateCachedThread(threadId, detail => ({...detail, internetPermission: permission}), false);
                    const hasApproval = Boolean(threadCache.get(threadId)?.pendingApproval?.active);
                    setState({
                        threads: state.threads.map(t => t.id === threadId ? {
                            ...t,
                            hasPendingApproval: hasPerm || hasApproval,
                        } : t),
                    });
                },
                onWorkbenchUpsert(workbench) {
                    const threadGroups = state.threadGroups.some(group => group.workbenchId === workbench.id)
                        ? state.threadGroups
                        : [...state.threadGroups, {workbenchId: workbench.id, threadCount: 0, next: ""}];
                    setState({
                        workbenches: upsertByUpdatedAt(state.workbenches, workbench),
                        threadGroups,
                    });
                },
                onWorkbenchRemoved(workbenchId) {
                    setState({
                        workbenches: state.workbenches.filter(w => w.id !== workbenchId),
                        threadGroups: state.threadGroups.filter(group => group.workbenchId !== workbenchId),
                        draftWorkbenchId: state.draftWorkbenchId === workbenchId ? "" : state.draftWorkbenchId,
                    });
                },
                onThreadNotice(_threadId, severity, message) {
                    if (severity >= 1 && message) sendFailureNotification(message);
                },
                onTasksUpdate(parentThreadId, tasks) {
                    const nextTasksByThread = {...state.tasksByThread, [parentThreadId]: tasks};
                    let nextActive = state.activeThread;
                    if (nextActive && (nextActive.parentThreadId || nextActive.id) === parentThreadId) {
                        const subagentStatus = nextActive.parentThreadId
                            ? (tasks.find(t => t.kind === "subagent" && t.id === nextActive!.id)?.status ?? nextActive.subagentStatus)
                            : nextActive.subagentStatus;
                        nextActive = {...nextActive, tasks, subagentStatus};
                        threadCache.set(nextActive.id, nextActive);
                    }
                    setState({activeThread: nextActive, tasksByThread: nextTasksByThread});
                },
            };
        },
        dispose() {
            clearReconnectTimer();
            client?.close();
            client = null;
            listeners.clear();
        },
    };
}

export type PlaygroundStore = ReturnType<typeof createPlaygroundStore>;

export const PlaygroundStoreContext = React.createContext<PlaygroundStore | null>(null);

export function usePlaygroundStore(): PlaygroundStore {
    const store = React.useContext(PlaygroundStoreContext);
    if (!store) throw new Error("PlaygroundStoreContext is not mounted");
    return store;
}

export function usePlaygroundSelector<T>(selector: (state: PlaygroundStoreState) => T): T {
    const store = usePlaygroundStore();
    return React.useSyncExternalStore(
        store.subscribe,
        () => selector(store.getState()),
    );
}
