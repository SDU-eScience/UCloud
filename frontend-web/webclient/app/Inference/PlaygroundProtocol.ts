import {BinaryReader, BinaryWriter} from "@/Utilities/BinaryCodec";
import {InferenceCapability, InferenceModelOption} from "./api";

const PLAYGROUND_WIRE_VERSION = 9;
const PLAYGROUND_WIRE_HEADER_BYTES = 9;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 120_000;

const wireEncoder = new TextEncoder();
const wireDecoder = new TextDecoder();

const enum PlaygroundOp {
    Hello = 0x01,
    ThreadOpen = 0x10,
    ThreadCreate = 0x11,
    ThreadRename = 0x12,
    ThreadDelete = 0x13,
    ThreadSend = 0x14,
    ThreadStop = 0x15,
    ThreadRegenerate = 0x16,
    ThreadTranscribeAttachment = 0x17,
    ApprovalRespond = 0x18,
    InternetRespond = 0x19,
    WorkspaceAttach = 0x1A,
    WorkspaceRefresh = 0x1C,
    TaskStop = 0x1D,
    TasksRefresh = 0x1E,

    RpcAttachmentCreate = 0x30,
    RpcAttachmentChunk = 0x31,
    RpcAttachmentDelete = 0x32,
    RpcAttachmentConvert = 0x33,
    RpcWorkspaceSuggestFolder = 0x34,
    RpcThreadSummariesPage = 0x35,
    RpcWorkbenchSave = 0x36,
    RpcWorkbenchDelete = 0x37,
    RpcWorkbenchGetInitScript = 0x38,
    RpcWorkbenchUpdateInitScript = 0x39,
    RpcWorkspaceExposePort = 0x3A,
    RpcWorkspaceClosePort = 0x3B,
    RpcCustomizationList = 0x3C,
    RpcCustomizationReadFile = 0x3D,
    RpcCustomizationSaveFile = 0x3E,
    RpcCustomizationDeleteFile = 0x3F,
    RpcCustomizationEnsureSkillsDir = 0x40,

    HelloAck = 0x81,
    AuthError = 0x82,
    RpcOk = 0x83,
    RpcErr = 0x84,
    TextDelta = 0x90,
    ReasoningDelta = 0x91,
    ThreadOpened = 0x92,
    ThreadSummary = 0x93,
    ThreadRemoved = 0x94,
    MessageAppend = 0x95,
    MessagePart = 0x96,
    MessageFinish = 0x97,
    MessagesTruncate = 0x98,
    UsageUpdate = 0x99,
    CompactionStatus = 0x9A,
    CompactionAdded = 0x9B,
    WorkspaceStatus = 0x9C,
    ApprovalUpdate = 0x9D,
    InternetUpdate = 0x9E,
    WorkbenchUpsert = 0x9F,
    WorkbenchRemoved = 0xA0,
    ThreadNotice = 0xA1,
    ThreadLoading = 0xA2,
    TasksUpdate = 0xA3,

    Ping = 0xFE,
    Pong = 0xFF,
}

export interface PlaygroundModelSummary {
    name: string;
    title: string;
    capabilities: InferenceCapability[];
    defaultFor: InferenceCapability[];
    reasoningEfforts: InferenceModelOption[];
    defaultReasoningEffort: string;
    contextWindow: number;
    disableTools: boolean;
}

export interface PlaygroundCatalog {
    hash: string;
    providerId: string;
    imageGenerationModel: string;
    imageEditModel: string;
    transcriptionModel: string;
    models: PlaygroundModelSummary[];
}

export interface PlaygroundTokenUsage {
    input: number;
    cachedInput: number;
    output: number;
    reported: number;
}

export interface PlaygroundWorkbench {
    id: string;
    name: string;
    folderPath: string;
    providerId: string;
    appName: string;
    appVersion: string;
    minCpu: number;
    minMemoryGb: number;
    timeAllocationHours: number;
    initScriptPath: string;
    jobId: string;
    createdAt: number;
    updatedAt: number;
    jobState: string;
    jobExpiresAtMs: number;
    internetAccess: "enabled" | "disabled";
    internetAccessRequested: boolean;
    allowExposePorts: boolean;
}

export interface PlaygroundThreadSummary {
    id: string;
    title: string;
    updatedAt: number;
    workbenchId: string;
    workspaceJobId: string;
    runState: string;
    loading: boolean;
    hasPendingApproval: boolean;
}

export interface PlaygroundThreadGroup {
    workbenchId: string;
    threadCount: number;
    next: string;
}

export interface PlaygroundThreadPage {
    workbenchId: string;
    threads: PlaygroundThreadSummary[];
    next: string;
    total: number;
}

export type PlaygroundMessagePartKind =
    | "text"
    | "thinking"
    | "image"
    | "video"
    | "audio"
    | "attachment"
    | "tool"
    | "transcript"
    | "workspace_file"
    | "workspace_interface"
    | "compaction";

export interface PlaygroundMessagePart {
    kind: PlaygroundMessagePartKind;
    text: string;
    summary: string;
    body: string;
    open: boolean;
    fileName: string;
    url: string;
    toolName: string;
    status: string;
    imageId: string;
    imagePath: string;
    modelName: string;
    prompt: string;
    revisedPrompt: string;
    fileId: string;
    filePath: string;
    transcriptPath: string;
    transcriptUrl: string;
    transcriptionFormat: string;
    audioMilliseconds: number;
    workspacePath: string;
    workspaceContainerPath: string;
    workspaceMimeType: string;
    interfaceName: string;
    interfaceJobId: string;
    interfacePort: number;
    interfaceTls: boolean;
    interfacePath: string;
}

export interface PlaygroundPromptCache {
    resetReasons?: string[];
    usage?: {input: number; cached: number};
    drop?: {before: number; after: number};
}

export interface PlaygroundChatMessage {
    role: string;
    content: string;
    synthetic: boolean;
    reasoning: string;
    parts: PlaygroundMessagePart[];
    generatedAt: number;
    modelName: string;
    startedAt: number;
    firstTokenAt: number;
    finishedAt: number;
    outputTokens: number;
    generationMs: number;
    promptCache?: PlaygroundPromptCache;
    messageIndex: number;
    directImage: boolean;
    directTranscription: boolean;
}

export interface PlaygroundCompactionRecord {
    cutMessageIndex: number;
    summary: string;
    trigger: string;
    createdAt: string;
    tokensBefore: number;
    tokensAfter: number;
    usedPrecompaction: boolean;
}

export interface PlaygroundWorkspaceMount {
    path: string;
    mountPath: string;
    readOnly: boolean;
}

export interface PlaygroundWorkspaceInterface {
    name: string;
    port: number;
    tls: boolean;
    hostname: string;
}

export interface PlaygroundWorkspaceStatus {
    attached: boolean;
    workbenchId: string;
    workbenchName: string;
    jobId: string;
    jobName: string;
    appName: string;
    providerId: string;
    state: string;
    cpu: number;
    memoryGb: number;
    gpu: number;
    timeRemainingSeconds: number;
    dynamicFolderMounts: boolean;
    folderPath: string;
    mounts: PlaygroundWorkspaceMount[];
    interfaces: PlaygroundWorkspaceInterface[];
    error: string;
}

export interface PlaygroundQuestionOption {
    label: string;
    description: string;
}

export interface PlaygroundQuestionItem {
    header: string;
    question: string;
    options: PlaygroundQuestionOption[];
    multiple: boolean;
    custom: boolean;
}

export interface PlaygroundQuestionAnswer {
    question: string;
    answers: string[];
}

export interface PlaygroundPendingApproval {
    active: boolean;
    kind: string;
    threadId: string;
    toolCallId: string;
    title: string;
    reason: string;
    url: string;
    workbenchId: string;
    suggestedName: string;
    suggestedDurationMinutes: number;
    suggestedFoldersHint: string;
    suggestedFolderName: string;
    minCpu: number;
    minMemoryGb: number;
    currentInitScript: string;
    suggestedInitScript: string;
    restartWorkbench: boolean;
    folderHint: string;
    suggestedPath: string;
    suggestedExtendMinutes: number;
    exposePortName: string;
    exposePort: number;
    exposePortTls: boolean;
    exposePortPath: string;
    questions: PlaygroundQuestionItem[];
}

export interface PlaygroundInternetPermission {
    active: boolean;
    threadId: string;
    url: string;
    reason: string;
}

export interface PlaygroundTask {
    id: string;
    kind: "subagent" | "process" | string;
    title: string;
    status: string;
    subtitle: string;
    startedAt: number;
    finishedAt: number;
    exitCode: number;
    subagentId: string;
    pendingApproval: boolean;
}

export interface PlaygroundThreadDetail {
    id: string;
    title: string;
    revision: number;
    updatedAt: number;
    workbenchId: string;
    modelId: string;
    runState: string;
    loading: boolean;
    sessionUsage: PlaygroundTokenUsage;
    lastQuery: PlaygroundTokenUsage;
    messages: PlaygroundChatMessage[];
    compactions: PlaygroundCompactionRecord[];
    compacting: boolean;
    compactionStatus: string;
    workspace: PlaygroundWorkspaceStatus;
    pendingApproval: PlaygroundPendingApproval | null;
    internetPermission: PlaygroundInternetPermission | null;
    parentThreadId: string;
    subagentMode: string;
    subagentStatus: string;
    tasks: PlaygroundTask[];
}

export interface PlaygroundHelloAck {
    hubEpoch: string;
    currentSeq: number;
    replayed: boolean;
    catalog: PlaygroundCatalog | null;
    workbenches: PlaygroundWorkbench[];
    threadSummaries: PlaygroundThreadSummary[];
    threadGroups: PlaygroundThreadGroup[];
    activeThread: PlaygroundThreadDetail | null;
    loadingThreadIds: string[];
}

export interface PlaygroundSendAttachment {
    kind: string;
    attachmentId: string;
    fileName: string;
    url: string;
    text: string;
}

export interface PlaygroundApprovalDecisionPayload {
    threadId: string;
    toolCallId: string;
    kind: string;
    approved: boolean;
    alwaysAllow?: boolean;
    workbenchId?: string;
    jobId?: string;
    providerId?: string;
    mountPath?: string;
    folderPath?: string;
    initScript?: string;
    initScriptPath?: string;
    extendedByMins?: number;
    answers?: PlaygroundQuestionAnswer[];
    error?: string;
}

export interface PlaygroundWorkbenchSavePayload {
    id: string;
    threadId: string;
    name: string;
    folderPath: string;
    providerId: string;
    appName: string;
    appVersion: string;
    minCpu: number;
    minMemoryGb: number;
    timeAllocationHours: number;
    initScript: string;
    internetAccess: "enabled" | "disabled";
    allowExposePorts?: boolean;
}

export type PlaygroundCustomizationScope = "workbench" | "session" | "personal";
export type PlaygroundCustomizationKind = "instruction" | "skill";

export interface PlaygroundInstructionScopeInfo {
    scope: PlaygroundCustomizationScope;
    label: string;
    available: boolean;
    exists: boolean;
    filename: string;
    ucloudPath: string;
}

export interface PlaygroundSkillInfo {
    name: string;
    description: string;
    scope: PlaygroundCustomizationScope;
    scopeLabel: string;
    ucloudPath: string;
    dirUcloudPath: string;
    overriddenBy: string;
}

export interface PlaygroundCustomizationOverview {
    totalBytes: number;
    maxTotalBytes: number;
    instructions: PlaygroundInstructionScopeInfo[];
    skills: PlaygroundSkillInfo[];
}

export interface PlaygroundCustomizationReadResult {
    exists: boolean;
    content: string;
    ucloudPath: string;
    filename: string;
}

export interface PlaygroundCustomizationSaveResult {
    ucloudPath: string;
    bytes: number;
}

export interface PlaygroundClientSyncState {
    hubEpoch: string;
    lastSeq: number;
    activeThreadId: string;
    activeThreadRev: number;
    catalogHash: string;
}

export interface PlaygroundClientCallbacks {
    getSyncState(): PlaygroundClientSyncState;
    onConnected(): void;
    onDisconnected(): void;
    onAuthError(statusCode: number, reason: string): void;
    onHelloAck(ack: PlaygroundHelloAck): void;
    onDelta(kind: "text" | "reasoning", threadId: string, msgIdx: number, partIdx: number, outputTokens: number, delta: string): void;
    onThreadOpened(detail: PlaygroundThreadDetail): void;
    onThreadSummary(summary: PlaygroundThreadSummary): void;
    onThreadRemoved(threadId: string): void;
    onThreadLoading(threadId: string, loading: boolean): void;
    onMessageAppend(threadId: string, rev: number, startIndex: number, messages: PlaygroundChatMessage[]): void;
    onMessagePart(threadId: string, msgIdx: number, partIdx: number, replace: boolean, part: PlaygroundMessagePart): void;
    onMessageFinish(threadId: string, rev: number, msgIdx: number, content: string, reasoning: string, firstTokenAt: number, finishedAt: number, outputTokens: number, generationMs: number, promptCache?: PlaygroundPromptCache): void;
    onMessagesTruncate(threadId: string, rev: number, newLen: number): void;
    onUsageUpdate(threadId: string, session: PlaygroundTokenUsage, lastQuery: PlaygroundTokenUsage): void;
    onCompactionStatus(threadId: string, compacting: boolean, status: string): void;
    onCompactionAdded(threadId: string, rev: number, record: PlaygroundCompactionRecord): void;
    onWorkspaceStatus(threadId: string, status: PlaygroundWorkspaceStatus): void;
    onApprovalUpdate(threadId: string, approval: PlaygroundPendingApproval | null): void;
    onInternetUpdate(threadId: string, permission: PlaygroundInternetPermission | null): void;
    onWorkbenchUpsert(workbench: PlaygroundWorkbench): void;
    onWorkbenchRemoved(workbenchId: string): void;
    onThreadNotice(threadId: string, severity: number, message: string): void;
    onTasksUpdate(parentThreadId: string, tasks: PlaygroundTask[]): void;
    onSeq(seq: number): void;
}

interface PendingRpc {
    resolve: (value: any) => void;
    reject: (reason: Error) => void;
    timer: number;
}

function encodeRawFrame(op: PlaygroundOp, reqId: number, payload?: Uint8Array | null): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(new ArrayBuffer(PLAYGROUND_WIRE_HEADER_BYTES + (payload ? payload.byteLength : 0)));
    const view = new DataView(out.buffer);
    view.setUint8(0, op);
    view.setUint32(1, 0, false);
    view.setUint32(5, reqId, false);
    if (payload && payload.byteLength > 0) out.set(payload, PLAYGROUND_WIRE_HEADER_BYTES);
    return out;
}

function encodeJsonFrame(op: PlaygroundOp, reqId: number, payload?: unknown): Uint8Array<ArrayBuffer> {
    return encodeRawFrame(op, reqId, payload === undefined ? null : wireEncoder.encode(JSON.stringify(payload)));
}

function decodeJsonPayload<T>(payload: Uint8Array): T {
    if (payload.byteLength === 0) return {} as T;
    return JSON.parse(wireDecoder.decode(payload)) as T;
}

function normalizeWorkspaceStatus(raw: any): PlaygroundWorkspaceStatus {
    return {
        ...raw,
        mounts: Array.isArray(raw?.mounts) ? raw.mounts : [],
        interfaces: Array.isArray(raw?.interfaces) ? raw.interfaces : [],
    };
}

function normalizeThreadDetail(raw: any): PlaygroundThreadDetail {
    return {
        ...raw,
        revision: Number(raw?.revision ?? 0),
        messages: Array.isArray(raw?.messages) ? raw.messages : [],
        compactions: Array.isArray(raw?.compactions) ? raw.compactions : [],
        tasks: Array.isArray(raw?.tasks) ? raw.tasks : [],
        workspace: normalizeWorkspaceStatus(raw?.workspace),
        pendingApproval: raw?.pendingApproval?.active ? raw.pendingApproval : null,
        internetPermission: raw?.internetPermission?.active ? raw.internetPermission : null,
    };
}

function toWebSocketUrl(raw: string): string {
    if (raw.startsWith("ws://") || raw.startsWith("wss://")) return raw;
    if (raw.startsWith("https://")) return "wss://" + raw.slice("https://".length);
    if (raw.startsWith("http://")) return "ws://" + raw.slice("http://".length);
    return raw;
}

export function createPlaygroundClient(
    initialConnectTo: string,
    initialToken: string,
    callbacks: PlaygroundClientCallbacks,
) {
    let connectTo = initialConnectTo;
    let sessionToken = initialToken;
    let ws: WebSocket | null = null;
    let handshakeComplete = false;
    let authBlocked = false;
    let closed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let handshakeTimer: number | null = null;
    let pingTimer: number | null = null;
    let pongTimer: number | null = null;
    let nextReqId = 1;
    const pendingRpcs = new Map<number, PendingRpc>();

    const clearTimer = (id: number | null, isInterval = false): null => {
        if (id !== null) {
            if (isInterval) window.clearInterval(id);
            else window.clearTimeout(id);
        }
        return null;
    };

    const clearConnectionTimers = () => {
        handshakeTimer = clearTimer(handshakeTimer);
        pingTimer = clearTimer(pingTimer, true);
        pongTimer = clearTimer(pongTimer);
    };

    const failAllPendingRpcs = (message: string) => {
        for (const [id, pending] of pendingRpcs) {
            window.clearTimeout(pending.timer);
            pending.reject(new Error(message));
            pendingRpcs.delete(id);
        }
    };

    const sendRaw = (frame: Uint8Array<ArrayBuffer>): boolean => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return false;
        ws.send(frame);
        return true;
    };

    const sendJson = (op: PlaygroundOp, payload?: unknown) => {
        sendRaw(encodeJsonFrame(op, 0, payload));
    };

    const startHeartbeat = () => {
        pingTimer = clearTimer(pingTimer, true);
        pingTimer = window.setInterval(() => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const w = new BinaryWriter(8);
            w.writeS64(Date.now());
            sendRaw(encodeRawFrame(PlaygroundOp.Ping, 0, w.toBytes()));
            pongTimer = clearTimer(pongTimer);
            pongTimer = window.setTimeout(() => {
                if (ws && ws.readyState === WebSocket.OPEN) ws.close();
            }, PONG_TIMEOUT_MS);
        }, PING_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
        if (closed || authBlocked || reconnectTimer !== null) return;
        const delay = Math.min(15_000, 250 * Math.pow(2, Math.min(reconnectAttempt, 6)));
        reconnectAttempt++;
        reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connect();
        }, delay);
    };

    const handleRpcReply = (reqId: number, ok: boolean, payload: Uint8Array) => {
        const pending = pendingRpcs.get(reqId);
        if (!pending) return;
        pendingRpcs.delete(reqId);
        window.clearTimeout(pending.timer);
        try {
            if (!ok) {
                const err = decodeJsonPayload<{message?: string}>(payload);
                pending.reject(new Error(err.message || "Request failed"));
                return;
            }
            pending.resolve(decodeJsonPayload<any>(payload));
        } catch (err) {
            pending.reject(err instanceof Error ? err : new Error("Failed to decode response"));
        }
    };

    const handleMessage = (data: ArrayBuffer) => {
        if (data.byteLength < PLAYGROUND_WIRE_HEADER_BYTES) return;
        const bytes = new Uint8Array(data);
        const header = new BinaryReader(bytes);
        const op = header.readU8() as PlaygroundOp;
        const seq = header.readU32();
        const reqId = header.readU32();
        const payload = bytes.subarray(PLAYGROUND_WIRE_HEADER_BYTES);

        if (op === PlaygroundOp.Ping) {
            sendRaw(encodeRawFrame(PlaygroundOp.Pong, 0, payload));
            return;
        }
        if (op === PlaygroundOp.Pong) {
            pongTimer = clearTimer(pongTimer);
            return;
        }
        if (op === PlaygroundOp.AuthError) {
            handshakeTimer = clearTimer(handshakeTimer);
            const err = decodeJsonPayload<{statusCode?: number; reason?: string}>(payload);
            handshakeComplete = false;
            authBlocked = true;
            callbacks.onAuthError(err.statusCode ?? 401, err.reason ?? "Unauthorized");
            return;
        }
        if (op === PlaygroundOp.RpcOk || op === PlaygroundOp.RpcErr) {
            handleRpcReply(reqId, op === PlaygroundOp.RpcOk, payload);
            return;
        }
        if (op === PlaygroundOp.HelloAck) {
            handshakeTimer = clearTimer(handshakeTimer);
            const raw = decodeJsonPayload<any>(payload);
            const ack: PlaygroundHelloAck = {
                hubEpoch: String(raw?.hubEpoch || ""),
                currentSeq: raw?.currentSeq ?? seq,
                replayed: Boolean(raw?.replayed),
                catalog: raw?.catalog ?? null,
                workbenches: Array.isArray(raw?.workbenches) ? raw.workbenches : [],
                threadSummaries: Array.isArray(raw?.threadSummaries) ? raw.threadSummaries : [],
                threadGroups: Array.isArray(raw?.threadGroups) ? raw.threadGroups.map((group: any) => ({
                    workbenchId: String(group?.workbenchId ?? ""),
                    threadCount: Number(group?.threadCount ?? 0),
                    next: String(group?.next ?? ""),
                })) : [],
                activeThread: raw?.activeThread ? normalizeThreadDetail(raw.activeThread) : null,
                loadingThreadIds: Array.isArray(raw?.loadingThreadIds) ? raw.loadingThreadIds : [],
            };
            handshakeComplete = true;
            reconnectAttempt = 0;
            startHeartbeat();
            callbacks.onHelloAck(ack);
            callbacks.onConnected();
            return;
        }

        if (op === PlaygroundOp.TextDelta || op === PlaygroundOp.ReasoningDelta) {
            const r = new BinaryReader(payload);
            const threadId = r.readString();
            const msgIdx = r.readUvarint();
            const partIdx = r.readUvarint();
            const outputTokens = r.readUvarint();
            const delta = r.readString();
            if (seq > 0) callbacks.onSeq(seq);
            callbacks.onDelta(op === PlaygroundOp.TextDelta ? "text" : "reasoning", threadId, msgIdx, partIdx, outputTokens, delta);
            return;
        }

        const msg = decodeJsonPayload<any>(payload);
        if (seq > 0) callbacks.onSeq(seq);
        switch (op) {
            case PlaygroundOp.ThreadOpened:
                callbacks.onThreadOpened(normalizeThreadDetail(msg));
                break;
            case PlaygroundOp.ThreadSummary:
                callbacks.onThreadSummary(msg as PlaygroundThreadSummary);
                break;
            case PlaygroundOp.ThreadRemoved:
                callbacks.onThreadRemoved(msg.threadId ?? "");
                break;
            case PlaygroundOp.ThreadLoading:
                callbacks.onThreadLoading(msg.threadId ?? "", Boolean(msg.loading));
                break;
            case PlaygroundOp.MessageAppend:
                callbacks.onMessageAppend(msg.threadId, Number(msg.rev ?? 0), msg.startIndex ?? 0, Array.isArray(msg.messages) ? msg.messages : []);
                break;
            case PlaygroundOp.MessagePart:
                callbacks.onMessagePart(msg.threadId, msg.msgIdx ?? 0, msg.partIdx ?? 0, Boolean(msg.replace), msg.part);
                break;
            case PlaygroundOp.MessageFinish:
                callbacks.onMessageFinish(msg.threadId, Number(msg.rev ?? 0), msg.msgIdx ?? 0, msg.content ?? "", msg.reasoning ?? "", msg.firstTokenAt ?? 0, msg.finishedAt ?? 0, msg.outputTokens ?? 0, msg.generationMs ?? 0, msg.promptCache ?? undefined);
                break;
            case PlaygroundOp.MessagesTruncate:
                callbacks.onMessagesTruncate(msg.threadId, Number(msg.rev ?? 0), msg.newLen ?? 0);
                break;
            case PlaygroundOp.UsageUpdate:
                callbacks.onUsageUpdate(msg.threadId, msg.session, msg.lastQuery);
                break;
            case PlaygroundOp.CompactionStatus:
                callbacks.onCompactionStatus(msg.threadId, Boolean(msg.compacting), msg.status ?? "");
                break;
            case PlaygroundOp.CompactionAdded:
                callbacks.onCompactionAdded(msg.threadId, Number(msg.rev ?? 0), msg.record);
                break;
            case PlaygroundOp.WorkspaceStatus:
                callbacks.onWorkspaceStatus(msg.threadId, normalizeWorkspaceStatus(msg.status));
                break;
            case PlaygroundOp.ApprovalUpdate:
                callbacks.onApprovalUpdate(msg.threadId, msg.approval?.active ? msg.approval : null);
                break;
            case PlaygroundOp.InternetUpdate:
                callbacks.onInternetUpdate(msg.threadId, msg.permission?.active ? msg.permission : null);
                break;
            case PlaygroundOp.WorkbenchUpsert:
                callbacks.onWorkbenchUpsert(msg as PlaygroundWorkbench);
                break;
            case PlaygroundOp.WorkbenchRemoved:
                callbacks.onWorkbenchRemoved(msg.workbenchId ?? "");
                break;
            case PlaygroundOp.ThreadNotice:
                callbacks.onThreadNotice(msg.threadId, msg.severity ?? 0, msg.message ?? "");
                break;
            case PlaygroundOp.TasksUpdate:
                callbacks.onTasksUpdate(msg.parentThreadId, Array.isArray(msg.tasks) ? msg.tasks : []);
                break;
        }
    };

    const connect = () => {
        if (closed || !connectTo || !sessionToken) return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
        const socket = new WebSocket(toWebSocketUrl(connectTo));
        socket.binaryType = "arraybuffer";
        ws = socket;

        socket.onopen = () => {
            if (ws !== socket || closed) {
                socket.close();
                return;
            }
            handshakeTimer = clearTimer(handshakeTimer);
            handshakeTimer = window.setTimeout(() => {
                handshakeTimer = null;
                if (ws === socket && !handshakeComplete) socket.close();
            }, HANDSHAKE_TIMEOUT_MS);
            const sync = callbacks.getSyncState();
            socket.send(encodeJsonFrame(PlaygroundOp.Hello, 0, {
                version: PLAYGROUND_WIRE_VERSION,
                sessionToken,
                hubEpoch: sync.hubEpoch,
                lastSeq: sync.lastSeq,
                activeThreadId: sync.activeThreadId,
                activeThreadRev: sync.activeThreadRev,
                catalogHash: sync.catalogHash,
            }));
        };

        socket.onmessage = ev => {
            if (ws !== socket || closed) return;
            if (ev.data instanceof ArrayBuffer) {
                try {
                    handleMessage(ev.data);
                } catch (err) {
                    console.error("Failed to decode inference playground message:", err);
                    socket.close();
                }
            }
        };

        socket.onclose = () => {
            if (ws !== socket) return;
            ws = null;
            const wasConnected = handshakeComplete;
            handshakeComplete = false;
            clearConnectionTimers();
            failAllPendingRpcs("Connection closed");
            if (wasConnected) callbacks.onDisconnected();
            scheduleReconnect();
        };

        socket.onerror = () => {
            if (ws === socket && socket.readyState === WebSocket.OPEN) socket.close();
        };
    };

    const handleOnline = () => {
        if (closed || authBlocked) return;
        if (!ws || ws.readyState === WebSocket.CLOSED) {
            reconnectTimer = clearTimer(reconnectTimer);
            reconnectAttempt = 0;
            connect();
        }
    };

    const handleVisibility = () => {
        if (document.visibilityState === "visible") handleOnline();
    };

    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibility);

    const callRpc = <T,>(frameBuilder: (reqId: number) => Uint8Array<ArrayBuffer>): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
            if (!handshakeComplete || !ws || ws.readyState !== WebSocket.OPEN) {
                reject(new Error("Not connected to the inference playground"));
                return;
            }
            const reqId = nextReqId++;
            if (nextReqId >= 0x7fffffff) nextReqId = 1;
            const timer = window.setTimeout(() => {
                if (pendingRpcs.delete(reqId)) reject(new Error("Request timed out"));
            }, RPC_TIMEOUT_MS);
            pendingRpcs.set(reqId, {resolve, reject, timer});
            if (!sendRaw(frameBuilder(reqId))) {
                pendingRpcs.delete(reqId);
                window.clearTimeout(timer);
                reject(new Error("Failed to send request"));
            }
        });
    };

    const callJsonRpc = <T,>(op: PlaygroundOp, payload?: unknown): Promise<T> =>
        callRpc<T>(reqId => encodeJsonFrame(op, reqId, payload));

    connect();

    return {
        updateToken(nextConnectTo: string, nextToken: string) {
            connectTo = nextConnectTo;
            sessionToken = nextToken;
            authBlocked = false;
            reconnectAttempt = 0;
            reconnectTimer = clearTimer(reconnectTimer);
            handshakeComplete = false;
            clearConnectionTimers();
            failAllPendingRpcs("Reconnecting");
            if (ws) {
                const prev = ws;
                ws = null;
                prev.close();
            }
            connect();
        },
        openThread(threadId: string, knownRev: number, prefetch = false) {
            sendJson(PlaygroundOp.ThreadOpen, {threadId, knownRev, prefetch});
        },
        createThread(workbenchId: string) {
            sendJson(PlaygroundOp.ThreadCreate, {workbenchId});
        },
        renameThread(threadId: string, title: string) {
            sendJson(PlaygroundOp.ThreadRename, {threadId, title});
        },
        deleteThread(threadId: string) {
            sendJson(PlaygroundOp.ThreadDelete, {threadId});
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
            sendJson(PlaygroundOp.ThreadSend, {threadId, workbenchId, modelId, reasoningEffort, prompt, imageRef, audioRef, attachments});
        },
        stopThread(threadId: string) {
            sendJson(PlaygroundOp.ThreadStop, {threadId});
        },
        regenerateThread(threadId: string, modelId: string, messageIndex: number) {
            sendJson(PlaygroundOp.ThreadRegenerate, {threadId, modelId, messageIndex});
        },
        transcribeAttachment(threadId: string, fileId: string, format: string) {
            sendJson(PlaygroundOp.ThreadTranscribeAttachment, {threadId, fileId, format});
        },
        respondApproval(payload: PlaygroundApprovalDecisionPayload) {
            sendJson(PlaygroundOp.ApprovalRespond, payload);
        },
        respondInternet(threadId: string, granted: boolean) {
            sendJson(PlaygroundOp.InternetRespond, {threadId, granted});
        },
        attachWorkspace(threadId: string, jobId: string, folderPath: string, workbenchId: string, newThread: boolean) {
            sendJson(PlaygroundOp.WorkspaceAttach, {threadId, jobId, folderPath, workbenchId, newThread});
        },
        refreshWorkspace(threadId: string) {
            sendJson(PlaygroundOp.WorkspaceRefresh, {threadId});
        },
        stopTask(parentThreadId: string, kind: string, taskId: string) {
            sendJson(PlaygroundOp.TaskStop, {parentThreadId, kind, taskId});
        },
        refreshTasks(parentThreadId: string) {
            sendJson(PlaygroundOp.TasksRefresh, {parentThreadId});
        },

        rpcCreateAttachment(filename: string): Promise<string> {
            return callJsonRpc<{id?: string}>(PlaygroundOp.RpcAttachmentCreate, {filename}).then(d => d.id ?? "");
        },
        rpcAppendAttachmentChunk(attachmentId: string, chunk: Uint8Array): Promise<void> {
            return callRpc<unknown>(reqId => {
                const w = new BinaryWriter(chunk.byteLength + attachmentId.length + 24);
                w.writeString(attachmentId);
                w.writeBytesPrefixed(chunk);
                return encodeRawFrame(PlaygroundOp.RpcAttachmentChunk, reqId, w.toBytes());
            }).then(() => undefined);
        },
        rpcDeleteAttachment(attachmentId: string): Promise<void> {
            return callJsonRpc<unknown>(PlaygroundOp.RpcAttachmentDelete, {attachmentId}).then(() => undefined);
        },
        rpcConvertAttachment(attachmentId: string): Promise<string> {
            return callJsonRpc<{id?: string}>(PlaygroundOp.RpcAttachmentConvert, {attachmentId}).then(d => d.id ?? "");
        },
        rpcSuggestWorkspaceFolder(threadId: string, suggestedName: string): Promise<string> {
            return callJsonRpc<{path?: string}>(PlaygroundOp.RpcWorkspaceSuggestFolder, {threadId, suggestedName}).then(d => d.path ?? "");
        },
        rpcThreadSummariesPage(workbenchId: string, next: string, itemsPerPage: number): Promise<PlaygroundThreadPage> {
            return callJsonRpc<PlaygroundThreadPage>(PlaygroundOp.RpcThreadSummariesPage, {workbenchId, next, itemsPerPage}).then(page => ({
                workbenchId: String(page?.workbenchId ?? workbenchId),
                threads: Array.isArray(page?.threads) ? page.threads : [],
                next: String(page?.next ?? ""),
                total: Number(page?.total ?? 0),
            }));
        },
        rpcSaveWorkbench(payload: PlaygroundWorkbenchSavePayload): Promise<PlaygroundWorkbench> {
            return callJsonRpc<PlaygroundWorkbench>(PlaygroundOp.RpcWorkbenchSave, payload);
        },
        rpcDeleteWorkbench(workbenchId: string): Promise<void> {
            return callJsonRpc<unknown>(PlaygroundOp.RpcWorkbenchDelete, {workbenchId}).then(() => undefined);
        },
        rpcGetWorkbenchInitScript(workbenchId: string): Promise<string> {
            return callJsonRpc<{script?: string}>(PlaygroundOp.RpcWorkbenchGetInitScript, {workbenchId}).then(d => d.script ?? "");
        },
        rpcUpdateWorkbenchInitScript(workbenchId: string, initScript: string): Promise<{workbenchId: string; initScriptPath: string; initScript: string}> {
            return callJsonRpc(PlaygroundOp.RpcWorkbenchUpdateInitScript, {workbenchId, initScript});
        },
        rpcExposeWorkspacePort(threadId: string, name: string, port: number, tls: boolean): Promise<{interface: PlaygroundWorkspaceInterface; warning: string}> {
            return callJsonRpc(PlaygroundOp.RpcWorkspaceExposePort, {threadId, name, port, tls});
        },
        rpcCloseWorkspacePort(threadId: string, name: string): Promise<void> {
            return callJsonRpc<unknown>(PlaygroundOp.RpcWorkspaceClosePort, {threadId, name}).then(() => undefined);
        },
        rpcListCustomization(workbenchId: string): Promise<PlaygroundCustomizationOverview> {
            return callJsonRpc(PlaygroundOp.RpcCustomizationList, {workbenchId});
        },
        rpcReadCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName = ""): Promise<PlaygroundCustomizationReadResult> {
            return callJsonRpc(PlaygroundOp.RpcCustomizationReadFile, {scope, workbenchId, kind, skillName});
        },
        rpcSaveCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName: string, content: string): Promise<PlaygroundCustomizationSaveResult> {
            return callJsonRpc(PlaygroundOp.RpcCustomizationSaveFile, {scope, workbenchId, kind, skillName, content});
        },
        rpcDeleteCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName: string): Promise<void> {
            return callJsonRpc<unknown>(PlaygroundOp.RpcCustomizationDeleteFile, {scope, workbenchId, kind, skillName}).then(() => undefined);
        },
        rpcEnsureCustomizationSkillsDir(scope: PlaygroundCustomizationScope, workbenchId: string): Promise<{ucloudPath: string}> {
            return callJsonRpc(PlaygroundOp.RpcCustomizationEnsureSkillsDir, {scope, workbenchId});
        },

        close() {
            closed = true;
            reconnectTimer = clearTimer(reconnectTimer);
            clearConnectionTimers();
            window.removeEventListener("online", handleOnline);
            document.removeEventListener("visibilitychange", handleVisibility);
            failAllPendingRpcs("Client closed");
            if (ws) {
                const current = ws;
                ws = null;
                current.close();
            }
        },
    };
}

export type PlaygroundClient = ReturnType<typeof createPlaygroundClient>;
