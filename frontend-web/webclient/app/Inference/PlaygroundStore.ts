import * as React from "react";
import {sendFailureNotification} from "@/Notifications";
import {inferenceThreadStore} from "./ThreadStore";
import {PlaygroundClient, PlaygroundClientCallbacks} from "./PlaygroundProtocol";
import {
    PlaygroundCatalog,
    PlaygroundChatMessage,
    PlaygroundCompactionRecord,
    PlaygroundCustomizationOverview,
    PlaygroundHelloAck,
    PlaygroundInternetPermission,
    PlaygroundMessagePart,
    PlaygroundPendingApproval,
    PlaygroundTask,
    PlaygroundThreadDetail,
    PlaygroundThreadSummary,
    PlaygroundTokenUsage,
    PlaygroundWorkbench,
    PlaygroundWorkspaceStatus,
} from "./PlaygroundWire";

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

const EMPTY_USAGE: PlaygroundTokenUsage = {input: 0, cachedInput: 0, output: 0, reported: 0};

export function emptyWorkspaceStatus(providerId = "", workbenchId = ""): PlaygroundWorkspaceStatus {
    return {
        attached: false,
        workbenchId,
        workbenchName: "",
        jobId: "",
        jobName: "",
        appName: "",
        providerId,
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
    };
}

export interface PlaygroundStore {
    getState(): PlaygroundStoreState;
    subscribe(listener: () => void): () => void;
    setClient(client: PlaygroundClient | null): void;
    getClient(): PlaygroundClient | null;
    setConnectionPatch(patch: Partial<PlaygroundConnectionState>): void;
    setSelectedModel(modelId: string, reasoningEffort?: string): void;
    setSelectedReasoningEffort(effort: string): void;
    setActiveThreadLocal(threadId: string, draftWorkbenchId?: string): void;
    setDraftWorkbenchId(workbenchId: string): void;
    createThread(workbenchId: string): void;
    setComposerPrompt(threadId: string, text: string): void;
    resetForProjectChange(): void;
    getDraft(threadId: string): string;
    setDraft(threadId: string, text: string): void;
    setCustomization(overview: PlaygroundCustomizationOverview | null): void;
    refreshCustomization(workbenchId?: string): Promise<PlaygroundCustomizationOverview | null>;
    beginWorkbenchFlow(flow: PlaygroundWorkbenchFlow): void;
    endWorkbenchFlow(): void;
    buildCallbacks(onAuthError: (statusCode: number, reason: string) => void, onActiveThreadChange: (threadId: string) => void): PlaygroundClientCallbacks;
    dispose(): void;
}

function defaultTextModel(catalog: PlaygroundCatalog | null): string {
    if (!catalog) return "";
    const textModels = catalog.models
        .filter(m => m.capabilities.includes("TextGeneration"))
        .map(m => m.name)
        .sort();
    return textModels[0] ?? "";
}

function defaultEffortForModel(catalog: PlaygroundCatalog | null, modelId: string): string {
    const model = catalog?.models.find(m => m.name === modelId);
    return model?.defaultReasoningEffort ?? "";
}

function sortThreads(list: PlaygroundThreadSummary[]): PlaygroundThreadSummary[] {
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

function sortWorkbenches(list: PlaygroundWorkbench[]): PlaygroundWorkbench[] {
    return [...list].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function createPlaygroundStore(initialThreadId: string, initialModelId: string): PlaygroundStore {
    let client: PlaygroundClient | null = null;
    let hubEpoch = 0n;
    let lastSeq = 0;
    let reconnectBannerTimer: number | null = null;
    const threadCache = new Map<string, PlaygroundThreadDetail>();
    const drafts = new Map<string, string>();
    const listeners = new Set<() => void>();

    let state: PlaygroundStoreState = {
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
        loadingThreadIds: [],
        activeThreadId: initialThreadId,
        draftWorkbenchId: "",
        selectedModelId: initialModelId,
        selectedReasoningEffort: "",
        activeThread: null,
        tasksByThread: {},
        composerFocusSeq: 0,
        composerPromptSeq: 0,
        unreadThreadIds: [],
        customization: null,
        workbenchFlow: null,
    };

    let pendingThreadCreation = false;

    const emit = () => {
        listeners.forEach(fn => fn());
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

    const updateCachedThread = (threadId: string, updater: (detail: PlaygroundThreadDetail) => PlaygroundThreadDetail): PlaygroundThreadDetail | null => {
        const existing = threadCache.get(threadId) ?? (state.activeThread?.id === threadId ? state.activeThread : null);
        if (!existing) return null;
        const next = updater(existing);
        threadCache.set(threadId, next);
        if (state.activeThreadId === threadId) {
            state = {...state, activeThread: next};
        }
        return next;
    };

    const resolveSelectedModel = (catalog: PlaygroundCatalog | null, current: string, preferred?: string): {modelId: string; effort: string} => {
        const has = (id: string) => Boolean(id && catalog?.models.some(m => m.name === id && m.capabilities.includes("TextGeneration")));
        let modelId = current;
        if (preferred && has(preferred)) {
            modelId = preferred;
        } else if (!has(modelId)) {
            modelId = defaultTextModel(catalog);
        }
        const model = catalog?.models.find(m => m.name === modelId);
        let effort = state.selectedReasoningEffort;
        if (!model || !model.reasoningEfforts.some(e => e.value === effort)) {
            effort = model?.defaultReasoningEffort ?? "";
        }
        return {modelId, effort};
    };

    return {
        getState: () => state,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        setClient(next) {
            client = next;
        },
        getClient: () => client,
        setConnectionPatch(patch) {
            state = {...state, connection: {...state.connection, ...patch}};
            emit();
        },
        setSelectedModel(modelId, reasoningEffort) {
            const nextEffort = reasoningEffort !== undefined ? reasoningEffort : defaultEffortForModel(state.catalog, modelId);
            state = {...state, selectedModelId: modelId, selectedReasoningEffort: nextEffort};
            emit();
        },
        setSelectedReasoningEffort(effort) {
            state = {...state, selectedReasoningEffort: effort};
            emit();
        },
        setDraftWorkbenchId(workbenchId) {
            state = {...state, draftWorkbenchId: workbenchId};
            emit();
        },
        createThread(workbenchId) {
            if (!client) return;
            pendingThreadCreation = true;
            client.createThread(workbenchId);
        },
        setComposerPrompt(threadId, text) {
            const key = threadId || "__new__";
            if (text === "") {
                drafts.delete(key);
            } else {
                drafts.set(key, text);
            }
            state = {...state, composerPromptSeq: state.composerPromptSeq + 1};
            emit();
        },
        setActiveThreadLocal(threadId, draftWorkbenchId) {
            if (threadId === "") {
                state = {
                    ...state,
                    activeThreadId: "",
                    activeThread: null,
                    draftWorkbenchId: draftWorkbenchId !== undefined ? draftWorkbenchId : state.draftWorkbenchId,
                };
                emit();
                return;
            }
            const cached = threadCache.get(threadId) ?? null;
            const resolved = cached?.modelId ? resolveSelectedModel(state.catalog, state.selectedModelId, cached.modelId) : null;
            state = {
                ...state,
                activeThreadId: threadId,
                activeThread: cached,
                draftWorkbenchId: cached?.workbenchId ?? state.draftWorkbenchId,
                selectedModelId: resolved ? resolved.modelId : state.selectedModelId,
                selectedReasoningEffort: resolved ? resolved.effort : state.selectedReasoningEffort,
                unreadThreadIds: state.unreadThreadIds.filter(id => id !== threadId),
            };
            emit();
        },
        resetForProjectChange() {
            hubEpoch = 0n;
            lastSeq = 0;
            pendingThreadCreation = false;
            threadCache.clear();
            drafts.clear();
            state = {
                ...state,
                connection: {
                    ...state.connection,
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
                loadingThreadIds: [],
                activeThreadId: "",
                draftWorkbenchId: "",
                activeThread: null,
                tasksByThread: {},
                unreadThreadIds: [],
                customization: null,
            };
            emit();
        },
        getDraft(threadId) {
            return drafts.get(threadId || "__new__") ?? "";
        },
        setDraft(threadId, text) {
            const key = threadId || "__new__";
            if (text === "") {
                drafts.delete(key);
            } else {
                drafts.set(key, text);
            }
        },
        setCustomization(overview) {
            state = {...state, customization: overview};
            emit();
        },
        async refreshCustomization(workbenchId) {
            const activeClient = client;
            if (!activeClient || !state.connection.ready) return null;
            const targetWorkbenchId = workbenchId !== undefined
                ? workbenchId
                : (state.activeThread?.workbenchId || state.draftWorkbenchId || "");
            try {
                const overview = await activeClient.rpcListCustomization(targetWorkbenchId);
                state = {...state, customization: overview};
                emit();
                return overview;
            } catch {
                return null;
            }
        },
        beginWorkbenchFlow(flow) {
            state = {...state, workbenchFlow: flow};
            emit();
        },
        endWorkbenchFlow() {
            if (!state.workbenchFlow) return;
            state = {...state, workbenchFlow: null};
            emit();
        },
        buildCallbacks(onAuthError, onActiveThreadChange): PlaygroundClientCallbacks {
            return {
                getSyncState: () => {
                    const active = state.activeThread;
                    return {
                        hubEpoch,
                        lastSeq,
                        activeThreadId: state.activeThreadId,
                        activeThreadRev: active && active.id === state.activeThreadId ? active.revision : 0n,
                        catalogHash: state.catalog?.hash ?? "",
                    };
                },
                onConnected() {
                    if (reconnectBannerTimer !== null) {
                        window.clearTimeout(reconnectBannerTimer);
                        reconnectBannerTimer = null;
                    }
                    state = {
                        ...state,
                        connection: {
                            ...state.connection,
                            connected: true,
                            ready: true,
                            showReconnecting: false,
                            error: "",
                        },
                    };
                    emit();
                },
                onDisconnected() {
                    state = {
                        ...state,
                        connection: {
                            ...state.connection,
                            connected: false,
                        },
                    };
                    emit();
                    if (reconnectBannerTimer === null) {
                        reconnectBannerTimer = window.setTimeout(() => {
                            reconnectBannerTimer = null;
                            if (!state.connection.connected) {
                                state = {
                                    ...state,
                                    connection: {
                                        ...state.connection,
                                        showReconnecting: true,
                                    },
                                };
                                emit();
                            }
                        }, 1200);
                    }
                },
                onAuthError(statusCode, reason) {
                    onAuthError(statusCode, reason);
                },
                onSeq(seq) {
                    if (seq > lastSeq) lastSeq = seq;
                },
                onHelloAck(ack: PlaygroundHelloAck) {
                    hubEpoch = ack.hubEpoch;
                    lastSeq = ack.currentSeq;
                    const catalog = ack.catalog ?? state.catalog;
                    if (ack.replayed) {
                        state = {
                            ...state,
                            catalog,
                            loadingThreadIds: ack.loadingThreadIds,
                        };
                        emit();
                        return;
                    }
                    const workbenches = sortWorkbenches(ack.workbenches);
                    const threads = sortThreads(ack.threadSummaries);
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
                    const preferredModel = activeThread?.modelId || undefined;
                    const {modelId, effort} = resolveSelectedModel(catalog, state.selectedModelId, preferredModel);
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
                    const createdThread = pendingThreadCreation;
                    pendingThreadCreation = false;
                    const preferred = createdThread ? undefined : detail.modelId;
                    const {modelId, effort} = resolveSelectedModel(state.catalog, state.selectedModelId, preferred);
                    const rootId = detail.parentThreadId || detail.id;
                    const prevRootId = state.activeThread?.parentThreadId || state.activeThreadId;
                    const changedRoot = prevRootId !== rootId;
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
                    if (changedRoot) onActiveThreadChange(rootId);
                    emit();
                },
                onThreadSummary(summary) {
                    const existingIdx = state.threads.findIndex(t => t.id === summary.id);
                    const nextThreads = existingIdx >= 0
                        ? state.threads.map((t, i) => (i === existingIdx ? summary : t))
                        : [summary, ...state.threads];
                    const sorted = sortThreads(nextThreads);
                    let nextActive = state.activeThread;
                    if (nextActive && nextActive.id === summary.id) {
                        nextActive = {
                            ...nextActive,
                            title: summary.title,
                            updatedAt: summary.updatedAt,
                            workbenchId: summary.workbenchId,
                            runState: summary.runState,
                            loading: summary.loading,
                        };
                        threadCache.set(summary.id, nextActive);
                    }
                    let unreadThreadIds = state.unreadThreadIds;
                    if (summary.id !== state.activeThreadId && !unreadThreadIds.includes(summary.id)) {
                        unreadThreadIds = [...unreadThreadIds, summary.id];
                    }
                    state = {...state, threads: sorted, activeThread: nextActive, unreadThreadIds};
                    syncGlobalThreadStore(sorted);
                    emit();
                },
                onThreadRemoved(threadId) {
                    threadCache.delete(threadId);
                    drafts.delete(threadId);
                    const nextThreads = state.threads.filter(t => t.id !== threadId);
                    const nextLoading = state.loadingThreadIds.filter(id => id !== threadId);
                    const wasActive = state.activeThreadId === threadId;
                    state = {
                        ...state,
                        threads: nextThreads,
                        loadingThreadIds: nextLoading,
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
                    let nextLoading = state.loadingThreadIds;
                    if (loading && !has) nextLoading = [...state.loadingThreadIds, threadId];
                    else if (!loading && has) nextLoading = state.loadingThreadIds.filter(id => id !== threadId);
                    updateCachedThread(threadId, d => ({...d, loading}));
                    state = {...state, loadingThreadIds: nextLoading};
                    emit();
                },
                onMessageAppend(threadId, rev, startIndex, messages) {
                    updateCachedThread(threadId, detail => {
                        const base = detail.messages.slice(0, startIndex);
                        return {
                            ...detail,
                            revision: rev,
                            messages: [...base, ...messages],
                        };
                    });
                    emit();
                },
                onMessagePart(threadId, msgIdx, partIdx, replace, part) {
                    updateCachedThread(threadId, detail => {
                        if (msgIdx < 0 || msgIdx >= detail.messages.length) return detail;
                        const messages = [...detail.messages];
                        const msg = messages[msgIdx];
                        const parts = [...msg.parts];
                        if (replace && partIdx >= 0 && partIdx < parts.length) {
                            parts[partIdx] = part;
                        } else if (partIdx >= 0 && partIdx <= parts.length) {
                            parts.splice(partIdx, 0, part);
                        } else {
                            parts.push(part);
                        }
                        messages[msgIdx] = {...msg, parts};
                        return {...detail, messages};
                    });
                    emit();
                },
                onTextDelta(threadId, msgIdx, partIdx, outputTokens, delta) {
                    updateCachedThread(threadId, detail => {
                        if (msgIdx < 0 || msgIdx >= detail.messages.length) return detail;
                        const messages = [...detail.messages];
                        const msg = messages[msgIdx];
                        const parts = [...msg.parts];
                        if (partIdx >= 0 && partIdx < parts.length && parts[partIdx].kind === "text") {
                            parts[partIdx] = {...parts[partIdx], text: parts[partIdx].text + delta};
                        } else {
                            parts.push({
                                kind: "text",
                                text: delta,
                                summary: "",
                                body: "",
                                open: false,
                                fileName: "",
                                url: "",
                                toolName: "",
                                status: "running",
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
                        }
                        messages[msgIdx] = {
                            ...msg,
                            content: msg.content + delta,
                            outputTokens: Math.max(msg.outputTokens, outputTokens),
                            parts,
                        };
                        return {...detail, messages};
                    });
                    emit();
                },
                onReasoningDelta(threadId, msgIdx, partIdx, outputTokens, delta) {
                    updateCachedThread(threadId, detail => {
                        if (msgIdx < 0 || msgIdx >= detail.messages.length) return detail;
                        const messages = [...detail.messages];
                        const msg = messages[msgIdx];
                        const parts = [...msg.parts];
                        if (partIdx >= 0 && partIdx < parts.length && parts[partIdx].kind === "thinking") {
                            parts[partIdx] = {...parts[partIdx], body: parts[partIdx].body + delta, status: "running"};
                        } else {
                            parts.push({
                                kind: "thinking",
                                text: "",
                                summary: "",
                                body: delta,
                                open: true,
                                fileName: "",
                                url: "",
                                toolName: "",
                                status: "running",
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
                        }
                        messages[msgIdx] = {
                            ...msg,
                            reasoning: msg.reasoning + delta,
                            outputTokens: Math.max(msg.outputTokens, outputTokens),
                            parts,
                        };
                        return {...detail, messages};
                    });
                    emit();
                },
                onMessageFinish(threadId, rev, msgIdx, content, reasoning, firstTokenAt, finishedAt, outputTokens, generationMs) {
                    updateCachedThread(threadId, detail => {
                        if (msgIdx < 0 || msgIdx >= detail.messages.length) return detail;
                        const messages = [...detail.messages];
                        const msg = messages[msgIdx];
                        const parts = msg.parts.map(p => (p.status === "running" ? {...p, status: "completed"} : p));
                        if (content.trim() !== "" && !parts.some(p => p.kind === "text")) {
                            parts.push({
                                kind: "text",
                                text: content,
                                summary: "",
                                body: "",
                                open: false,
                                fileName: "",
                                url: "",
                                toolName: "",
                                status: "completed",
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
                        }
                        messages[msgIdx] = {
                            ...msg,
                            content,
                            reasoning,
                            firstTokenAt,
                            finishedAt,
                            outputTokens,
                            generationMs,
                            parts,
                        };
                        return {...detail, revision: rev, messages};
                    });
                    emit();
                },
                onMessagesTruncate(threadId, rev, newLen) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        revision: rev,
                        messages: detail.messages.slice(0, newLen),
                        compactions: detail.compactions.filter(c => c.cutMessageIndex <= newLen),
                    }));
                    emit();
                },
                onUsageUpdate(threadId, session, lastQuery) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        sessionUsage: session,
                        lastQuery,
                    }));
                    emit();
                },
                onCompactionStatus(threadId, compacting, status) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        compacting,
                        compactionStatus: status,
                    }));
                    emit();
                },
                onCompactionAdded(threadId, rev, record) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        revision: rev,
                        compactions: [...detail.compactions, record],
                    }));
                    emit();
                },
                onWorkspaceStatus(threadId, status) {
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        workbenchId: status.workbenchId,
                        workspace: status,
                    }));
                    if (status.workbenchId) {
                        const expiresAtMs = status.state === "RUNNING" && status.timeRemainingSeconds > 0
                            ? Date.now() + status.timeRemainingSeconds * 1000
                            : 0;
                        const nextJobState = status.attached ? status.state : "";
                        state = {
                            ...state,
                            workbenches: state.workbenches.map(wb => wb.id === status.workbenchId ? {
                                ...wb,
                                jobId: status.jobId || wb.jobId,
                                jobState: nextJobState,
                                jobExpiresAtMs: expiresAtMs,
                            } : wb),
                        };
                    }
                    emit();
                },
                onApprovalUpdate(threadId, approval) {
                    const hasApproval = Boolean(approval?.active);
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        pendingApproval: approval,
                        runState: hasApproval ? "awaiting_approval" : (detail.runState === "awaiting_approval" ? (detail.loading ? "running" : "idle") : detail.runState),
                    }));
                    state = {
                        ...state,
                        threads: state.threads.map(t => t.id === threadId ? {
                            ...t,
                            hasPendingApproval: hasApproval,
                            runState: hasApproval ? "awaiting_approval" : (t.runState === "awaiting_approval" ? (t.loading ? "running" : "idle") : t.runState),
                        } : t),
                    };
                    emit();
                },
                onInternetUpdate(threadId, permission) {
                    const hasPerm = Boolean(permission?.active);
                    updateCachedThread(threadId, detail => ({
                        ...detail,
                        internetPermission: permission,
                    }));
                    state = {
                        ...state,
                        threads: state.threads.map(t => t.id === threadId ? {
                            ...t,
                            hasPendingApproval: hasPerm || Boolean(threadCache.get(threadId)?.pendingApproval?.active),
                        } : t),
                    };
                    emit();
                },
                onWorkbenchUpsert(workbench) {
                    const idx = state.workbenches.findIndex(w => w.id === workbench.id);
                    const next = idx >= 0
                        ? state.workbenches.map((w, i) => (i === idx ? workbench : w))
                        : [workbench, ...state.workbenches];
                    state = {...state, workbenches: sortWorkbenches(next)};
                    emit();
                },
                onWorkbenchRemoved(workbenchId) {
                    state = {
                        ...state,
                        workbenches: state.workbenches.filter(w => w.id !== workbenchId),
                        draftWorkbenchId: state.draftWorkbenchId === workbenchId ? "" : state.draftWorkbenchId,
                    };
                    emit();
                },
                onThreadNotice(_threadId, severity, message) {
                    if (severity >= 1 && message) {
                        sendFailureNotification(message);
                    }
                },
                onTasksUpdate(parentThreadId, tasks) {
                    const nextTasksByThread = {...state.tasksByThread, [parentThreadId]: tasks};
                    let nextActive = state.activeThread;
                    if (nextActive) {
                        const activeRootId = nextActive.parentThreadId || nextActive.id;
                        if (activeRootId === parentThreadId) {
                            let subagentStatus = nextActive.subagentStatus;
                            if (nextActive.parentThreadId) {
                                const matching = tasks.find(t => t.kind === "subagent" && t.id === nextActive!.id);
                                if (matching) subagentStatus = matching.status;
                            }
                            nextActive = {
                                ...nextActive,
                                tasks,
                                subagentStatus,
                            };
                            threadCache.set(nextActive.id, nextActive);
                        }
                    }
                    state = {
                        ...state,
                        activeThread: nextActive,
                        tasksByThread: nextTasksByThread,
                    };
                    emit();
                },
            };
        },
        dispose() {
            if (reconnectBannerTimer !== null) {
                window.clearTimeout(reconnectBannerTimer);
                reconnectBannerTimer = null;
            }
            client?.close();
            client = null;
            listeners.clear();
        },
    };
}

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

export function playgroundActiveUsage(state: PlaygroundStoreState): {session: PlaygroundTokenUsage; lastQuery: PlaygroundTokenUsage} {
    return {
        session: state.activeThread?.sessionUsage ?? EMPTY_USAGE,
        lastQuery: state.activeThread?.lastQuery ?? EMPTY_USAGE,
    };
}
