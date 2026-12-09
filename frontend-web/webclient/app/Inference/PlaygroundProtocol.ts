import {BinaryReader} from "@/Utilities/BinaryCodec";
import {
    decodePlaygroundApproval,
    decodePlaygroundCompaction,
    decodePlaygroundFrame,
    decodePlaygroundHelloAck,
    decodePlaygroundInternetPermission,
    decodePlaygroundMessage,
    decodePlaygroundMessagePart,
    decodePlaygroundTask,
    decodePlaygroundThreadDetail,
    decodePlaygroundThreadSummary,
    decodePlaygroundUsage,
    decodePlaygroundWorkbench,
    decodePlaygroundWorkspaceStatus,
    encodePlaygroundApprovalRespond,
    encodePlaygroundFrame,
    encodePlaygroundHello,
    encodePlaygroundThreadSend,
    encodePlaygroundWorkbenchSave,
    PlaygroundApprovalDecisionPayload,
    PlaygroundChatMessage,
    PlaygroundCompactionRecord,
    PlaygroundCustomizationKind,
    PlaygroundCustomizationOverview,
    PlaygroundCustomizationReadResult,
    PlaygroundCustomizationSaveResult,
    PlaygroundCustomizationScope,
    PlaygroundHelloAck,
    PlaygroundInternetPermission,
    PlaygroundMessagePart,
    PlaygroundOp,
    PlaygroundPendingApproval,
    PlaygroundSendAttachment,
    PlaygroundTask,
    PlaygroundThreadDetail,
    PlaygroundThreadSummary,
    PlaygroundTokenUsage,
    PlaygroundWorkbench,
    PlaygroundWorkbenchSavePayload,
    PlaygroundWorkspaceInterface,
    PlaygroundWorkspaceStatus,
} from "./PlaygroundWire";

export interface PlaygroundClientSyncState {
    hubEpoch: bigint;
    lastSeq: number;
    activeThreadId: string;
    activeThreadRev: bigint;
    catalogHash: string;
}

export interface PlaygroundClientCallbacks {
    getSyncState(): PlaygroundClientSyncState;
    onConnected(): void;
    onDisconnected(): void;
    onAuthError(statusCode: number, reason: string): void;
    onHelloAck(ack: PlaygroundHelloAck): void;
    onTextDelta(threadId: string, msgIdx: number, partIdx: number, outputTokens: number, delta: string): void;
    onReasoningDelta(threadId: string, msgIdx: number, partIdx: number, outputTokens: number, delta: string): void;
    onThreadOpened(detail: PlaygroundThreadDetail): void;
    onThreadSummary(summary: PlaygroundThreadSummary): void;
    onThreadRemoved(threadId: string): void;
    onThreadLoading(threadId: string, loading: boolean): void;
    onMessageAppend(threadId: string, rev: bigint, startIndex: number, messages: PlaygroundChatMessage[]): void;
    onMessagePart(threadId: string, msgIdx: number, partIdx: number, replace: boolean, part: PlaygroundMessagePart): void;
    onMessageFinish(threadId: string, rev: bigint, msgIdx: number, content: string, reasoning: string, firstTokenAt: number, finishedAt: number, outputTokens: number, generationMs: number): void;
    onMessagesTruncate(threadId: string, rev: bigint, newLen: number): void;
    onUsageUpdate(threadId: string, session: PlaygroundTokenUsage, lastQuery: PlaygroundTokenUsage): void;
    onCompactionStatus(threadId: string, compacting: boolean, status: string): void;
    onCompactionAdded(threadId: string, rev: bigint, record: PlaygroundCompactionRecord): void;
    onWorkspaceStatus(threadId: string, status: PlaygroundWorkspaceStatus): void;
    onApprovalUpdate(threadId: string, approval: PlaygroundPendingApproval | null): void;
    onInternetUpdate(threadId: string, permission: PlaygroundInternetPermission | null): void;
    onWorkbenchUpsert(workbench: PlaygroundWorkbench): void;
    onWorkbenchRemoved(workbenchId: string): void;
    onThreadNotice(threadId: string, severity: number, message: string): void;
    onTasksUpdate(parentThreadId: string, tasks: PlaygroundTask[]): void;
    onSeq(seq: number): void;
}

export interface PlaygroundClient {
    updateToken(connectTo: string, sessionToken: string): void;
    openThread(threadId: string, knownRev: bigint): void;
    createThread(workbenchId: string): void;
    renameThread(threadId: string, title: string): void;
    deleteThread(threadId: string): void;
    sendMessage(
        threadId: string,
        workbenchId: string,
        modelId: string,
        reasoningEffort: string,
        prompt: string,
        imageRef: string,
        audioRef: string,
        attachments: PlaygroundSendAttachment[],
    ): void;
    stopThread(threadId: string): void;
    regenerateThread(threadId: string, modelId: string, messageIndex: number): void;
    transcribeAttachment(threadId: string, fileId: string, format: string): void;
    respondApproval(payload: PlaygroundApprovalDecisionPayload): void;
    respondInternet(threadId: string, granted: boolean): void;
    attachWorkspace(threadId: string, jobId: string, folderPath: string, workbenchId: string, newThread: boolean): void;
    detachWorkspace(threadId: string): void;
    refreshWorkspace(threadId: string): void;
    stopTask(parentThreadId: string, kind: string, taskId: string): void;
    refreshTasks(parentThreadId: string): void;

    rpcCreateAttachment(filename: string): Promise<string>;
    rpcAppendAttachmentChunk(attachmentId: string, chunk: Uint8Array): Promise<void>;
    rpcDeleteAttachment(attachmentId: string): Promise<void>;
    rpcConvertAttachment(attachmentId: string): Promise<string>;
    rpcSuggestWorkspaceFolder(threadId: string, suggestedName: string): Promise<string>;
    rpcProbeWorkspaceJob(jobId: string): Promise<{supported: boolean; reason: string}>;
    rpcSaveWorkbench(payload: PlaygroundWorkbenchSavePayload): Promise<PlaygroundWorkbench>;
    rpcDeleteWorkbench(workbenchId: string): Promise<void>;
    rpcGetWorkbenchInitScript(workbenchId: string): Promise<string>;
    rpcUpdateWorkbenchInitScript(workbenchId: string, initScript: string): Promise<{workbenchId: string; initScriptPath: string; initScript: string}>;
    rpcExposeWorkspacePort(threadId: string, name: string, port: number, tls: boolean): Promise<{interface: PlaygroundWorkspaceInterface; warning: string}>;
    rpcCloseWorkspacePort(threadId: string, name: string): Promise<void>;
    rpcListCustomization(workbenchId: string): Promise<PlaygroundCustomizationOverview>;
    rpcReadCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName?: string): Promise<PlaygroundCustomizationReadResult>;
    rpcSaveCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName: string, content: string): Promise<PlaygroundCustomizationSaveResult>;
    rpcDeleteCustomizationFile(scope: PlaygroundCustomizationScope, workbenchId: string, kind: PlaygroundCustomizationKind, skillName: string): Promise<void>;
    rpcEnsureCustomizationSkillsDir(scope: PlaygroundCustomizationScope, workbenchId: string): Promise<{ucloudPath: string}>;

    close(): void;
}

interface PendingRpc {
    op: PlaygroundOp;
    resolve: (value: any) => void;
    reject: (reason: Error) => void;
    timer: number;
}

const utf8Decoder = new TextDecoder();
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 120_000;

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
): PlaygroundClient {
    let connectTo = initialConnectTo;
    let sessionToken = initialToken;
    let ws: WebSocket | null = null;
    let handshakeComplete = false;
    let closed = false;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let handshakeTimer: number | null = null;
    let pingTimer: number | null = null;
    let pongTimer: number | null = null;
    let nextReqId = 1;
    const pendingRpcs = new Map<number, PendingRpc>();

    const clearTimers = () => {
        if (reconnectTimer !== null) {
            window.clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (handshakeTimer !== null) {
            window.clearTimeout(handshakeTimer);
            handshakeTimer = null;
        }
        if (pingTimer !== null) {
            window.clearInterval(pingTimer);
            pingTimer = null;
        }
        if (pongTimer !== null) {
            window.clearTimeout(pongTimer);
            pongTimer = null;
        }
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

    const startHeartbeat = () => {
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            const now = BigInt(Date.now());
            sendRaw(encodePlaygroundFrame(PlaygroundOp.Ping, 0, w => w.writeU64(now), 17));
            if (pongTimer !== null) window.clearTimeout(pongTimer);
            pongTimer = window.setTimeout(() => {
                if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.close();
                }
            }, PONG_TIMEOUT_MS);
        }, PING_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
        if (closed || reconnectTimer !== null) return;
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

        const r = new BinaryReader(payload);
        if (!ok) {
            r.readU16();
            const message = r.readString() || "Request failed";
            pending.reject(new Error(message));
            return;
        }
        try {
            switch (pending.op) {
                case PlaygroundOp.RpcAttachmentCreate:
                case PlaygroundOp.RpcAttachmentConvert:
                case PlaygroundOp.RpcWorkspaceSuggestFolder:
                    pending.resolve(r.readString());
                    break;
                case PlaygroundOp.RpcAttachmentChunk:
                case PlaygroundOp.RpcAttachmentDelete:
                case PlaygroundOp.RpcWorkbenchDelete:
                case PlaygroundOp.RpcWorkspaceClosePort:
                    pending.resolve(undefined);
                    break;
                case PlaygroundOp.RpcWorkspaceExposePort:
                    pending.resolve({
                        interface: {
                            name: r.readString(),
                            port: r.readS32(),
                            tls: r.readBool(),
                            hostname: r.readString(),
                        },
                        warning: r.readString(),
                    });
                    break;
                case PlaygroundOp.RpcWorkspaceProbeJob:
                    pending.resolve({supported: r.readBool(), reason: r.readString()});
                    break;
                case PlaygroundOp.RpcWorkbenchSave:
                    pending.resolve(decodePlaygroundWorkbench(r));
                    break;
                case PlaygroundOp.RpcWorkbenchGetInitScript:
                    pending.resolve(r.readString());
                    break;
                case PlaygroundOp.RpcWorkbenchUpdateInitScript:
                    pending.resolve({
                        workbenchId: r.readString(),
                        initScriptPath: r.readString(),
                        initScript: r.readString(),
                    });
                    break;
                case PlaygroundOp.RpcCustomizationList:
                    pending.resolve(JSON.parse(r.readString()) as PlaygroundCustomizationOverview);
                    break;
                case PlaygroundOp.RpcCustomizationReadFile:
                    pending.resolve({
                        exists: r.readBool(),
                        content: r.readString(),
                        ucloudPath: r.readString(),
                        filename: r.readString(),
                    } satisfies PlaygroundCustomizationReadResult);
                    break;
                case PlaygroundOp.RpcCustomizationSaveFile:
                    pending.resolve({
                        ucloudPath: r.readString(),
                        bytes: r.readS64(),
                    } satisfies PlaygroundCustomizationSaveResult);
                    break;
                case PlaygroundOp.RpcCustomizationEnsureSkillsDir:
                    pending.resolve({
                        ucloudPath: r.readString(),
                    } satisfies {ucloudPath: string});
                    break;
                default:
                    pending.resolve(undefined);
            }
        } catch (err) {
            pending.reject(err instanceof Error ? err : new Error("Failed to decode response"));
        }
    };

    const handleMessage = (data: ArrayBuffer) => {
        const frame = decodePlaygroundFrame(data);
        if (!frame) return;

        if (frame.op === PlaygroundOp.Ping) {
            const r = new BinaryReader(frame.payload);
            const ts = r.readU64();
            sendRaw(encodePlaygroundFrame(PlaygroundOp.Pong, 0, w => w.writeU64(ts), 17));
            return;
        }
        if (frame.op === PlaygroundOp.Pong) {
            if (pongTimer !== null) {
                window.clearTimeout(pongTimer);
                pongTimer = null;
            }
            return;
        }
        if (frame.op === PlaygroundOp.AuthError) {
            if (handshakeTimer !== null) {
                window.clearTimeout(handshakeTimer);
                handshakeTimer = null;
            }
            const r = new BinaryReader(frame.payload);
            const code = r.readU16();
            const reason = r.readString();
            handshakeComplete = false;
            callbacks.onAuthError(code, reason);
            return;
        }
        if (frame.op === PlaygroundOp.RpcOk) {
            handleRpcReply(frame.reqId, true, frame.payload);
            return;
        }
        if (frame.op === PlaygroundOp.RpcErr) {
            handleRpcReply(frame.reqId, false, frame.payload);
            return;
        }
        if (frame.op === PlaygroundOp.HelloAck) {
            if (handshakeTimer !== null) {
                window.clearTimeout(handshakeTimer);
                handshakeTimer = null;
            }
            const ack = decodePlaygroundHelloAck(frame.seq, frame.payload);
            handshakeComplete = true;
            reconnectAttempt = 0;
            startHeartbeat();
            callbacks.onHelloAck(ack);
            callbacks.onConnected();
            return;
        }

        if (frame.seq > 0) {
            callbacks.onSeq(frame.seq);
        }

        const r = new BinaryReader(frame.payload);
        switch (frame.op) {
            case PlaygroundOp.TextDelta: {
                const threadId = r.readString();
                const msgIdx = r.readUvarint();
                const partIdx = r.readUvarint();
                const outputTokens = r.readUvarint();
                const delta = utf8Decoder.decode(r.readBytesPrefixed());
                callbacks.onTextDelta(threadId, msgIdx, partIdx, outputTokens, delta);
                break;
            }
            case PlaygroundOp.ReasoningDelta: {
                const threadId = r.readString();
                const msgIdx = r.readUvarint();
                const partIdx = r.readUvarint();
                const outputTokens = r.readUvarint();
                const delta = utf8Decoder.decode(r.readBytesPrefixed());
                callbacks.onReasoningDelta(threadId, msgIdx, partIdx, outputTokens, delta);
                break;
            }
            case PlaygroundOp.ThreadOpened:
                callbacks.onThreadOpened(decodePlaygroundThreadDetail(r));
                break;
            case PlaygroundOp.ThreadSummary:
                callbacks.onThreadSummary(decodePlaygroundThreadSummary(r));
                break;
            case PlaygroundOp.ThreadRemoved:
                callbacks.onThreadRemoved(r.readString());
                break;
            case PlaygroundOp.ThreadLoading:
                callbacks.onThreadLoading(r.readString(), r.readBool());
                break;
            case PlaygroundOp.MessageAppend: {
                const threadId = r.readString();
                const rev = r.readU64();
                const startIndex = r.readUvarint();
                const count = r.readUvarint();
                const messages: PlaygroundChatMessage[] = [];
                for (let i = 0; i < count; i++) messages.push(decodePlaygroundMessage(r));
                callbacks.onMessageAppend(threadId, rev, startIndex, messages);
                break;
            }
            case PlaygroundOp.MessagePart: {
                const threadId = r.readString();
                const msgIdx = r.readUvarint();
                const partIdx = r.readUvarint();
                const replace = r.readU8() === 1;
                const part = decodePlaygroundMessagePart(r);
                callbacks.onMessagePart(threadId, msgIdx, partIdx, replace, part);
                break;
            }
            case PlaygroundOp.MessageFinish: {
                const threadId = r.readString();
                const rev = r.readU64();
                const msgIdx = r.readUvarint();
                const content = r.readString();
                const reasoning = r.readString();
                const firstTokenAt = r.readS64();
                const finishedAt = r.readS64();
                const outputTokens = r.readS64();
                const generationMs = r.readS64();
                callbacks.onMessageFinish(threadId, rev, msgIdx, content, reasoning, firstTokenAt, finishedAt, outputTokens, generationMs);
                break;
            }
            case PlaygroundOp.MessagesTruncate: {
                const threadId = r.readString();
                const rev = r.readU64();
                const newLen = r.readUvarint();
                callbacks.onMessagesTruncate(threadId, rev, newLen);
                break;
            }
            case PlaygroundOp.UsageUpdate: {
                const threadId = r.readString();
                const session = decodePlaygroundUsage(r);
                const lastQuery = decodePlaygroundUsage(r);
                callbacks.onUsageUpdate(threadId, session, lastQuery);
                break;
            }
            case PlaygroundOp.CompactionStatus:
                callbacks.onCompactionStatus(r.readString(), r.readBool(), r.readString());
                break;
            case PlaygroundOp.CompactionAdded: {
                const threadId = r.readString();
                const rev = r.readU64();
                const record = decodePlaygroundCompaction(r);
                callbacks.onCompactionAdded(threadId, rev, record);
                break;
            }
            case PlaygroundOp.WorkspaceStatus:
                callbacks.onWorkspaceStatus(r.readString(), decodePlaygroundWorkspaceStatus(r));
                break;
            case PlaygroundOp.ApprovalUpdate:
                callbacks.onApprovalUpdate(r.readString(), decodePlaygroundApproval(r));
                break;
            case PlaygroundOp.InternetUpdate:
                callbacks.onInternetUpdate(r.readString(), decodePlaygroundInternetPermission(r));
                break;
            case PlaygroundOp.WorkbenchUpsert:
                callbacks.onWorkbenchUpsert(decodePlaygroundWorkbench(r));
                break;
            case PlaygroundOp.WorkbenchRemoved:
                callbacks.onWorkbenchRemoved(r.readString());
                break;
            case PlaygroundOp.ThreadNotice:
                callbacks.onThreadNotice(r.readString(), r.readU8(), r.readString());
                break;
            case PlaygroundOp.TasksUpdate: {
                const parentThreadId = r.readString();
                const count = r.readUvarint();
                const tasks: PlaygroundTask[] = [];
                for (let i = 0; i < count; i++) tasks.push(decodePlaygroundTask(r));
                callbacks.onTasksUpdate(parentThreadId, tasks);
                break;
            }
        }
    };

    const connect = () => {
        if (closed || !connectTo || !sessionToken) return;
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
            return;
        }
        const socket = new WebSocket(toWebSocketUrl(connectTo));
        socket.binaryType = "arraybuffer";
        ws = socket;

        socket.onopen = () => {
            if (ws !== socket || closed) {
                socket.close();
                return;
            }
            if (handshakeTimer !== null) window.clearTimeout(handshakeTimer);
            handshakeTimer = window.setTimeout(() => {
                handshakeTimer = null;
                if (ws === socket && !handshakeComplete) {
                    socket.close();
                }
            }, HANDSHAKE_TIMEOUT_MS);
            const sync = callbacks.getSyncState();
            socket.send(encodePlaygroundHello(
                sessionToken,
                sync.hubEpoch,
                sync.lastSeq,
                sync.activeThreadId,
                sync.activeThreadRev,
                sync.catalogHash,
            ));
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
            if (handshakeTimer !== null) {
                window.clearTimeout(handshakeTimer);
                handshakeTimer = null;
            }
            if (pingTimer !== null) {
                window.clearInterval(pingTimer);
                pingTimer = null;
            }
            if (pongTimer !== null) {
                window.clearTimeout(pongTimer);
                pongTimer = null;
            }
            failAllPendingRpcs("Connection closed");
            if (wasConnected) {
                callbacks.onDisconnected();
            }
            if (!closed) {
                scheduleReconnect();
            }
        };

        socket.onerror = () => {
            if (ws === socket && socket.readyState === WebSocket.OPEN) {
                socket.close();
            }
        };
    };

    const handleOnline = () => {
        if (closed) return;
        if (!ws || ws.readyState === WebSocket.CLOSED) {
            if (reconnectTimer !== null) {
                window.clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            reconnectAttempt = 0;
            connect();
        }
    };

    const handleVisibility = () => {
        if (document.visibilityState === "visible") {
            handleOnline();
        }
    };

    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibility);

    const callRpc = <T,>(op: PlaygroundOp, frameBuilder: (reqId: number) => Uint8Array<ArrayBuffer>): Promise<T> => {
        return new Promise<T>((resolve, reject) => {
            if (!handshakeComplete || !ws || ws.readyState !== WebSocket.OPEN) {
                reject(new Error("Not connected to the inference playground"));
                return;
            }
            const reqId = nextReqId++;
            if (nextReqId >= 0x7fffffff) nextReqId = 1;
            const timer = window.setTimeout(() => {
                if (pendingRpcs.delete(reqId)) {
                    reject(new Error("Request timed out"));
                }
            }, RPC_TIMEOUT_MS);
            pendingRpcs.set(reqId, {op, resolve, reject, timer});
            if (!sendRaw(frameBuilder(reqId))) {
                pendingRpcs.delete(reqId);
                window.clearTimeout(timer);
                reject(new Error("Failed to send request"));
            }
        });
    };

    connect();

    return {
        updateToken(nextConnectTo, nextToken) {
            connectTo = nextConnectTo;
            sessionToken = nextToken;
            reconnectAttempt = 0;
            if (reconnectTimer !== null) {
                window.clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (ws) {
                const prev = ws;
                ws = null;
                prev.close();
            }
            connect();
        },
        openThread(threadId, knownRev) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadOpen, 0, w => {
                w.writeString(threadId);
                w.writeU64(knownRev);
            }));
        },
        createThread(workbenchId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadCreate, 0, w => {
                w.writeString(workbenchId);
            }));
        },
        renameThread(threadId, title) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadRename, 0, w => {
                w.writeString(threadId);
                w.writeString(title);
            }));
        },
        deleteThread(threadId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadDelete, 0, w => {
                w.writeString(threadId);
            }));
        },
        sendMessage(threadId, workbenchId, modelId, reasoningEffort, prompt, imageRef, audioRef, attachments) {
            sendRaw(encodePlaygroundThreadSend(threadId, workbenchId, modelId, reasoningEffort, prompt, imageRef, audioRef, attachments));
        },
        stopThread(threadId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadStop, 0, w => {
                w.writeString(threadId);
            }));
        },
        regenerateThread(threadId, modelId, messageIndex) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadRegenerate, 0, w => {
                w.writeString(threadId);
                w.writeString(modelId);
                w.writeS64(messageIndex);
            }));
        },
        transcribeAttachment(threadId, fileId, format) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.ThreadTranscribeAttachment, 0, w => {
                w.writeString(threadId);
                w.writeString(fileId);
                w.writeString(format);
            }));
        },
        respondApproval(payload) {
            sendRaw(encodePlaygroundApprovalRespond(payload));
        },
        respondInternet(threadId, granted) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.InternetRespond, 0, w => {
                w.writeString(threadId);
                w.writeBool(granted);
            }));
        },
        attachWorkspace(threadId, jobId, folderPath, workbenchId, newThread) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.WorkspaceAttach, 0, w => {
                w.writeString(threadId);
                w.writeString(jobId);
                w.writeString(folderPath);
                w.writeString(workbenchId);
                w.writeBool(newThread);
            }));
        },
        detachWorkspace(threadId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.WorkspaceDetach, 0, w => {
                w.writeString(threadId);
            }));
        },
        refreshWorkspace(threadId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.WorkspaceRefresh, 0, w => {
                w.writeString(threadId);
            }));
        },
        stopTask(parentThreadId, kind, taskId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.TaskStop, 0, w => {
                w.writeString(parentThreadId);
                w.writeString(kind);
                w.writeString(taskId);
            }));
        },
        refreshTasks(parentThreadId) {
            sendRaw(encodePlaygroundFrame(PlaygroundOp.TasksRefresh, 0, w => {
                w.writeString(parentThreadId);
            }));
        },

        rpcCreateAttachment(filename) {
            return callRpc<string>(PlaygroundOp.RpcAttachmentCreate, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcAttachmentCreate, reqId, w => w.writeString(filename)));
        },
        rpcAppendAttachmentChunk(attachmentId, chunk) {
            return callRpc<void>(PlaygroundOp.RpcAttachmentChunk, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcAttachmentChunk, reqId, w => {
                    w.writeString(attachmentId);
                    w.writeBytesPrefixed(chunk);
                }, chunk.byteLength + attachmentId.length + 32));
        },
        rpcDeleteAttachment(attachmentId) {
            return callRpc<void>(PlaygroundOp.RpcAttachmentDelete, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcAttachmentDelete, reqId, w => w.writeString(attachmentId)));
        },
        rpcConvertAttachment(attachmentId) {
            return callRpc<string>(PlaygroundOp.RpcAttachmentConvert, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcAttachmentConvert, reqId, w => w.writeString(attachmentId)));
        },
        rpcSuggestWorkspaceFolder(threadId, suggestedName) {
            return callRpc<string>(PlaygroundOp.RpcWorkspaceSuggestFolder, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkspaceSuggestFolder, reqId, w => {
                    w.writeString(threadId);
                    w.writeString(suggestedName);
                }));
        },
        rpcProbeWorkspaceJob(jobId) {
            return callRpc<{supported: boolean; reason: string}>(PlaygroundOp.RpcWorkspaceProbeJob, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkspaceProbeJob, reqId, w => w.writeString(jobId)));
        },
        rpcSaveWorkbench(payload) {
            return callRpc<PlaygroundWorkbench>(PlaygroundOp.RpcWorkbenchSave, reqId =>
                encodePlaygroundWorkbenchSave(reqId, payload));
        },
        rpcDeleteWorkbench(workbenchId) {
            return callRpc<void>(PlaygroundOp.RpcWorkbenchDelete, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkbenchDelete, reqId, w => w.writeString(workbenchId)));
        },
        rpcGetWorkbenchInitScript(workbenchId) {
            return callRpc<string>(PlaygroundOp.RpcWorkbenchGetInitScript, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkbenchGetInitScript, reqId, w => w.writeString(workbenchId)));
        },
        rpcUpdateWorkbenchInitScript(workbenchId, initScript) {
            return callRpc<{workbenchId: string; initScriptPath: string; initScript: string}>(PlaygroundOp.RpcWorkbenchUpdateInitScript, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkbenchUpdateInitScript, reqId, w => {
                    w.writeString(workbenchId);
                    w.writeString(initScript);
                }));
        },
        rpcExposeWorkspacePort(threadId, name, port, tls) {
            return callRpc<{interface: PlaygroundWorkspaceInterface; warning: string}>(PlaygroundOp.RpcWorkspaceExposePort, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkspaceExposePort, reqId, w => {
                    w.writeString(threadId);
                    w.writeString(name);
                    w.writeS32(port);
                    w.writeBool(tls);
                }));
        },
        rpcCloseWorkspacePort(threadId, name) {
            return callRpc<void>(PlaygroundOp.RpcWorkspaceClosePort, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcWorkspaceClosePort, reqId, w => {
                    w.writeString(threadId);
                    w.writeString(name);
                }));
        },
        rpcListCustomization(workbenchId) {
            return callRpc<PlaygroundCustomizationOverview>(PlaygroundOp.RpcCustomizationList, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcCustomizationList, reqId, w => w.writeString(workbenchId)));
        },
        rpcReadCustomizationFile(scope, workbenchId, kind, skillName = "") {
            return callRpc<PlaygroundCustomizationReadResult>(PlaygroundOp.RpcCustomizationReadFile, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcCustomizationReadFile, reqId, w => {
                    w.writeString(scope);
                    w.writeString(workbenchId);
                    w.writeString(kind);
                    w.writeString(skillName);
                }));
        },
        rpcSaveCustomizationFile(scope, workbenchId, kind, skillName, content) {
            return callRpc<PlaygroundCustomizationSaveResult>(PlaygroundOp.RpcCustomizationSaveFile, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcCustomizationSaveFile, reqId, w => {
                    w.writeString(scope);
                    w.writeString(workbenchId);
                    w.writeString(kind);
                    w.writeString(skillName);
                    w.writeString(content);
                }));
        },
        rpcDeleteCustomizationFile(scope, workbenchId, kind, skillName) {
            return callRpc<void>(PlaygroundOp.RpcCustomizationDeleteFile, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcCustomizationDeleteFile, reqId, w => {
                    w.writeString(scope);
                    w.writeString(workbenchId);
                    w.writeString(kind);
                    w.writeString(skillName);
                }));
        },
        rpcEnsureCustomizationSkillsDir(scope, workbenchId) {
            return callRpc<{ucloudPath: string}>(PlaygroundOp.RpcCustomizationEnsureSkillsDir, reqId =>
                encodePlaygroundFrame(PlaygroundOp.RpcCustomizationEnsureSkillsDir, reqId, w => {
                    w.writeString(scope);
                    w.writeString(workbenchId);
                }));
        },

        close() {
            closed = true;
            clearTimers();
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
