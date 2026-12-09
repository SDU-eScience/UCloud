import {BinaryReader, BinaryWriter} from "@/Utilities/BinaryCodec";
import {InferenceCapability, InferenceModelOption} from "./api";

export const PLAYGROUND_WIRE_VERSION = 7;
export const PLAYGROUND_WIRE_HEADER_BYTES = 9;

export const enum PlaygroundOp {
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
    WorkspaceDetach = 0x1B,
    WorkspaceRefresh = 0x1C,
    TaskStop = 0x1D,
    TasksRefresh = 0x1E,

    RpcAttachmentCreate = 0x30,
    RpcAttachmentChunk = 0x31,
    RpcAttachmentDelete = 0x32,
    RpcAttachmentConvert = 0x33,
    RpcWorkspaceSuggestFolder = 0x34,
    RpcWorkspaceProbeJob = 0x35,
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

const HELLO_ACK_FLAG_REPLAYED = 1 << 0;
const HELLO_ACK_FLAG_HAS_CATALOG = 1 << 1;
const HELLO_ACK_FLAG_HAS_ACTIVE_THREAD = 1 << 2;

export interface PlaygroundWireFrame {
    op: PlaygroundOp;
    seq: number;
    reqId: number;
    payload: Uint8Array;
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
    revision: bigint;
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
    hubEpoch: bigint;
    currentSeq: number;
    replayed: boolean;
    catalog: PlaygroundCatalog | null;
    workbenches: PlaygroundWorkbench[];
    threadSummaries: PlaygroundThreadSummary[];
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
    bytes: number;
    active: boolean;
    truncated: boolean;
    usingFallback: boolean;
}

export interface PlaygroundSkillInfo {
    name: string;
    description: string;
    scope: PlaygroundCustomizationScope;
    scopeLabel: string;
    ucloudPath: string;
    dirUcloudPath: string;
    disableModelInvocation: boolean;
    companionFiles: string[];
    overriddenBy: string;
}

export interface PlaygroundCustomizationOverview {
    workbenchId: string;
    workbenchName: string;
    hasProject: boolean;
    totalBytes: number;
    maxFileBytes: number;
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

export function encodePlaygroundFrame(
    op: PlaygroundOp,
    reqId: number,
    writePayload?: (w: BinaryWriter) => void,
    initialCapacity = 256,
): Uint8Array<ArrayBuffer> {
    const w = new BinaryWriter(initialCapacity);
    w.writeU8(op);
    w.writeU32(0);
    w.writeU32(reqId);
    if (writePayload) writePayload(w);
    return w.toBytes();
}

export function decodePlaygroundFrame(data: ArrayBuffer): PlaygroundWireFrame | null {
    if (data.byteLength < PLAYGROUND_WIRE_HEADER_BYTES) return null;
    const bytes = new Uint8Array(data);
    const r = new BinaryReader(bytes);
    const op = r.readU8() as PlaygroundOp;
    const seq = r.readU32();
    const reqId = r.readU32();
    return {
        op,
        seq,
        reqId,
        payload: bytes.subarray(PLAYGROUND_WIRE_HEADER_BYTES),
    };
}

export function decodePlaygroundCatalog(r: BinaryReader): PlaygroundCatalog {
    const hash = r.readString();
    const providerId = r.readString();
    const imageGenerationModel = r.readString();
    const imageEditModel = r.readString();
    const transcriptionModel = r.readString();
    const modelCount = r.readUvarint();
    const models: PlaygroundModelSummary[] = [];
    for (let i = 0; i < modelCount; i++) {
        const name = r.readString();
        const title = r.readString();
        const capCount = r.readUvarint();
        const capabilities: InferenceCapability[] = [];
        for (let j = 0; j < capCount; j++) capabilities.push(r.readString() as InferenceCapability);
        const defCount = r.readUvarint();
        const defaultFor: InferenceCapability[] = [];
        for (let j = 0; j < defCount; j++) defaultFor.push(r.readString() as InferenceCapability);
        const effortCount = r.readUvarint();
        const reasoningEfforts: InferenceModelOption[] = [];
        for (let j = 0; j < effortCount; j++) {
            reasoningEfforts.push({name: r.readString(), value: r.readString()});
        }
        const defaultReasoningEffort = r.readString();
        const contextWindow = r.readUvarint();
        const disableTools = r.readBool();
        models.push({
            name,
            title,
            capabilities,
            defaultFor,
            reasoningEfforts,
            defaultReasoningEffort,
            contextWindow,
            disableTools,
        });
    }
    return {hash, providerId, imageGenerationModel, imageEditModel, transcriptionModel, models};
}

export function decodePlaygroundUsage(r: BinaryReader): PlaygroundTokenUsage {
    return {
        input: r.readS64(),
        cachedInput: r.readS64(),
        output: r.readS64(),
        reported: r.readS64(),
    };
}

export function decodePlaygroundWorkbench(r: BinaryReader): PlaygroundWorkbench {
    return {
        id: r.readString(),
        name: r.readString(),
        folderPath: r.readString(),
        providerId: r.readString(),
        appName: r.readString(),
        appVersion: r.readString(),
        minCpu: r.readF64(),
        minMemoryGb: r.readF64(),
        timeAllocationHours: r.readS32(),
        initScriptPath: r.readString(),
        jobId: r.readString(),
        createdAt: r.readS64(),
        updatedAt: r.readS64(),
        jobState: r.readString(),
        jobExpiresAtMs: r.readS64(),
        internetAccess: r.readString() === "enabled" ? "enabled" : "disabled",
        internetAccessRequested: r.readBool(),
        allowExposePorts: r.readBool(),
    };
}

export function decodePlaygroundThreadSummary(r: BinaryReader): PlaygroundThreadSummary {
    return {
        id: r.readString(),
        title: r.readString(),
        updatedAt: r.readS64(),
        workbenchId: r.readString(),
        workspaceJobId: r.readString(),
        runState: r.readString(),
        loading: r.readBool(),
        hasPendingApproval: r.readBool(),
    };
}

export function decodePlaygroundMessagePart(r: BinaryReader): PlaygroundMessagePart {
    const kind = r.readString() as PlaygroundMessagePartKind;
    const flags = r.readU32();
    return {
        kind,
        text: (flags & (1 << 0)) !== 0 ? r.readString() : "",
        summary: (flags & (1 << 1)) !== 0 ? r.readString() : "",
        body: (flags & (1 << 2)) !== 0 ? r.readString() : "",
        open: (flags & (1 << 3)) !== 0,
        fileName: (flags & (1 << 4)) !== 0 ? r.readString() : "",
        url: (flags & (1 << 5)) !== 0 ? r.readString() : "",
        toolName: (flags & (1 << 6)) !== 0 ? r.readString() : "",
        status: (flags & (1 << 7)) !== 0 ? r.readString() : "",
        imageId: (flags & (1 << 8)) !== 0 ? r.readString() : "",
        imagePath: (flags & (1 << 9)) !== 0 ? r.readString() : "",
        modelName: (flags & (1 << 10)) !== 0 ? r.readString() : "",
        prompt: (flags & (1 << 11)) !== 0 ? r.readString() : "",
        revisedPrompt: (flags & (1 << 12)) !== 0 ? r.readString() : "",
        fileId: (flags & (1 << 13)) !== 0 ? r.readString() : "",
        filePath: (flags & (1 << 14)) !== 0 ? r.readString() : "",
        transcriptPath: (flags & (1 << 15)) !== 0 ? r.readString() : "",
        transcriptUrl: (flags & (1 << 16)) !== 0 ? r.readString() : "",
        transcriptionFormat: (flags & (1 << 17)) !== 0 ? r.readString() : "",
        audioMilliseconds: (flags & (1 << 18)) !== 0 ? r.readS64() : 0,
        workspacePath: (flags & (1 << 19)) !== 0 ? r.readString() : "",
        workspaceContainerPath: (flags & (1 << 20)) !== 0 ? r.readString() : "",
        workspaceMimeType: (flags & (1 << 21)) !== 0 ? r.readString() : "",
        interfaceName: (flags & (1 << 22)) !== 0 ? r.readString() : "",
        interfaceJobId: (flags & (1 << 23)) !== 0 ? r.readString() : "",
        interfacePort: (flags & (1 << 24)) !== 0 ? r.readS32() : 0,
        interfaceTls: (flags & (1 << 25)) !== 0,
        interfacePath: (flags & (1 << 26)) !== 0 ? r.readString() : "",
    };
}

export function decodePlaygroundMessage(r: BinaryReader): PlaygroundChatMessage {
    const role = r.readString();
    const content = r.readString();
    const synthetic = r.readBool();
    const reasoning = r.readString();
    const partCount = r.readUvarint();
    const parts: PlaygroundMessagePart[] = [];
    for (let i = 0; i < partCount; i++) {
        parts.push(decodePlaygroundMessagePart(r));
    }
    return {
        role,
        content,
        synthetic,
        reasoning,
        parts,
        generatedAt: r.readS64(),
        modelName: r.readString(),
        startedAt: r.readS64(),
        firstTokenAt: r.readS64(),
        finishedAt: r.readS64(),
        outputTokens: r.readS64(),
        generationMs: r.readS64(),
        messageIndex: r.readS64(),
        directImage: r.readBool(),
        directTranscription: r.readBool(),
    };
}

export function decodePlaygroundCompaction(r: BinaryReader): PlaygroundCompactionRecord {
    return {
        cutMessageIndex: r.readS32(),
        summary: r.readString(),
        trigger: r.readString(),
        createdAt: r.readString(),
        tokensBefore: r.readS64(),
        tokensAfter: r.readS64(),
        usedPrecompaction: r.readBool(),
    };
}

export function decodePlaygroundWorkspaceStatus(r: BinaryReader): PlaygroundWorkspaceStatus {
    const attached = r.readBool();
    const workbenchId = r.readString();
    const workbenchName = r.readString();
    const jobId = r.readString();
    const jobName = r.readString();
    const appName = r.readString();
    const providerId = r.readString();
    const state = r.readString();
    const cpu = r.readF64();
    const memoryGb = r.readF64();
    const gpu = r.readS32();
    const timeRemainingSeconds = r.readS64();
    const dynamicFolderMounts = r.readBool();
    const folderPath = r.readString();
    const mountCount = r.readUvarint();
    const mounts: PlaygroundWorkspaceMount[] = [];
    for (let i = 0; i < mountCount; i++) {
        mounts.push({
            path: r.readString(),
            mountPath: r.readString(),
            readOnly: r.readBool(),
        });
    }
    const ifaceCount = r.readUvarint();
    const interfaces: PlaygroundWorkspaceInterface[] = [];
    for (let i = 0; i < ifaceCount; i++) {
        interfaces.push({
            name: r.readString(),
            port: r.readS32(),
            tls: r.readBool(),
            hostname: r.readString(),
        });
    }
    const error = r.readString();
    return {
        attached,
        workbenchId,
        workbenchName,
        jobId,
        jobName,
        appName,
        providerId,
        state,
        cpu,
        memoryGb,
        gpu,
        timeRemainingSeconds,
        dynamicFolderMounts,
        folderPath,
        mounts,
        interfaces,
        error,
    };
}

export function decodePlaygroundApproval(r: BinaryReader): PlaygroundPendingApproval | null {
    const active = r.readBool();
    if (!active) return null;
    return {
        active: true,
        kind: r.readString(),
        threadId: r.readString(),
        toolCallId: r.readString(),
        title: r.readString(),
        reason: r.readString(),
        url: r.readString(),
        workbenchId: r.readString(),
        suggestedName: r.readString(),
        suggestedDurationMinutes: r.readS32(),
        suggestedFoldersHint: r.readString(),
        suggestedFolderName: r.readString(),
        minCpu: r.readF64(),
        minMemoryGb: r.readF64(),
        currentInitScript: r.readString(),
        suggestedInitScript: r.readString(),
        restartWorkbench: r.readBool(),
        folderHint: r.readString(),
        suggestedPath: r.readString(),
        suggestedExtendMinutes: r.readS32(),
        exposePortName: r.readString(),
        exposePort: r.readS32(),
        exposePortTls: r.readBool(),
        exposePortPath: r.readString(),
        questions: (() => {
            const count = r.readUvarint();
            const list: PlaygroundQuestionItem[] = [];
            for (let i = 0; i < count; i++) {
                const header = r.readString();
                const question = r.readString();
                const multiple = r.readBool();
                const custom = r.readBool();
                const optCount = r.readUvarint();
                const options: PlaygroundQuestionOption[] = [];
                for (let j = 0; j < optCount; j++) {
                    options.push({label: r.readString(), description: r.readString()});
                }
                list.push({header, question, multiple, custom, options});
            }
            return list;
        })(),
    };
}

export function decodePlaygroundInternetPermission(r: BinaryReader): PlaygroundInternetPermission | null {
    const active = r.readBool();
    if (!active) return null;
    return {
        active: true,
        threadId: r.readString(),
        url: r.readString(),
        reason: r.readString(),
    };
}

export function decodePlaygroundTask(r: BinaryReader): PlaygroundTask {
    return {
        id: r.readString(),
        kind: r.readString(),
        title: r.readString(),
        status: r.readString(),
        subtitle: r.readString(),
        startedAt: r.readS64(),
        finishedAt: r.readS64(),
        exitCode: r.readS64(),
        subagentId: r.readString(),
        pendingApproval: r.readBool(),
    };
}

export function decodePlaygroundThreadDetail(r: BinaryReader): PlaygroundThreadDetail {
    const id = r.readString();
    const title = r.readString();
    const revision = r.readU64();
    const updatedAt = r.readS64();
    const workbenchId = r.readString();
    const modelId = r.readString();
    const runState = r.readString();
    const loading = r.readBool();
    const sessionUsage = decodePlaygroundUsage(r);
    const lastQuery = decodePlaygroundUsage(r);
    const msgCount = r.readUvarint();
    const messages: PlaygroundChatMessage[] = [];
    for (let i = 0; i < msgCount; i++) messages.push(decodePlaygroundMessage(r));
    const compCount = r.readUvarint();
    const compactions: PlaygroundCompactionRecord[] = [];
    for (let i = 0; i < compCount; i++) compactions.push(decodePlaygroundCompaction(r));
    const compacting = r.readBool();
    const compactionStatus = r.readString();
    const workspace = decodePlaygroundWorkspaceStatus(r);
    const pendingApproval = decodePlaygroundApproval(r);
    const internetPermission = decodePlaygroundInternetPermission(r);
    const parentThreadId = r.readString();
    const subagentMode = r.readString();
    const subagentStatus = r.readString();
    const taskCount = r.readUvarint();
    const tasks: PlaygroundTask[] = [];
    for (let i = 0; i < taskCount; i++) tasks.push(decodePlaygroundTask(r));
    return {
        id,
        title,
        revision,
        updatedAt,
        workbenchId,
        modelId,
        runState,
        loading,
        sessionUsage,
        lastQuery,
        messages,
        compactions,
        compacting,
        compactionStatus,
        workspace,
        pendingApproval,
        internetPermission,
        parentThreadId,
        subagentMode,
        subagentStatus,
        tasks,
    };
}

export function decodePlaygroundHelloAck(seq: number, payload: Uint8Array): PlaygroundHelloAck {
    const r = new BinaryReader(payload);
    const hubEpoch = r.readU64();
    const flags = r.readU8();
    const replayed = (flags & HELLO_ACK_FLAG_REPLAYED) !== 0;
    const catalog = (flags & HELLO_ACK_FLAG_HAS_CATALOG) !== 0 ? decodePlaygroundCatalog(r) : null;
    const wbCount = r.readUvarint();
    const workbenches: PlaygroundWorkbench[] = [];
    for (let i = 0; i < wbCount; i++) workbenches.push(decodePlaygroundWorkbench(r));
    const summaryCount = r.readUvarint();
    const threadSummaries: PlaygroundThreadSummary[] = [];
    for (let i = 0; i < summaryCount; i++) threadSummaries.push(decodePlaygroundThreadSummary(r));
    const activeThread = (flags & HELLO_ACK_FLAG_HAS_ACTIVE_THREAD) !== 0 ? decodePlaygroundThreadDetail(r) : null;
    const loadingCount = r.readUvarint();
    const loadingThreadIds: string[] = [];
    for (let i = 0; i < loadingCount; i++) loadingThreadIds.push(r.readString());
    return {
        hubEpoch,
        currentSeq: seq,
        replayed,
        catalog,
        workbenches,
        threadSummaries,
        activeThread,
        loadingThreadIds,
    };
}

export function encodePlaygroundHello(
    token: string,
    hubEpoch: bigint,
    lastSeq: number,
    activeThreadId: string,
    activeThreadRev: bigint,
    catalogHash: string,
): Uint8Array<ArrayBuffer> {
    return encodePlaygroundFrame(PlaygroundOp.Hello, 0, w => {
        w.writeU16(PLAYGROUND_WIRE_VERSION);
        w.writeString(token);
        w.writeU64(hubEpoch);
        w.writeU32(lastSeq);
        w.writeString(activeThreadId);
        w.writeU64(activeThreadRev);
        w.writeString(catalogHash);
    });
}

export function encodePlaygroundThreadSend(
    threadId: string,
    workbenchId: string,
    modelId: string,
    reasoningEffort: string,
    prompt: string,
    imageRef: string,
    audioRef: string,
    attachments: PlaygroundSendAttachment[],
): Uint8Array<ArrayBuffer> {
    return encodePlaygroundFrame(PlaygroundOp.ThreadSend, 0, w => {
        w.writeString(threadId);
        w.writeString(workbenchId);
        w.writeString(modelId);
        w.writeString(reasoningEffort);
        w.writeString(prompt);
        w.writeString(imageRef);
        w.writeString(audioRef);
        w.writeUvarint(attachments.length);
        for (const a of attachments) {
            w.writeString(a.kind);
            w.writeString(a.attachmentId);
            w.writeString(a.fileName);
            w.writeString(a.url);
            w.writeString(a.text);
        }
    });
}

export function encodePlaygroundApprovalRespond(payload: PlaygroundApprovalDecisionPayload): Uint8Array<ArrayBuffer> {
    return encodePlaygroundFrame(PlaygroundOp.ApprovalRespond, 0, w => {
        w.writeString(payload.threadId);
        w.writeString(payload.toolCallId);
        w.writeString(payload.kind);
        w.writeBool(payload.approved);
        w.writeBool(Boolean(payload.alwaysAllow));
        w.writeString(payload.workbenchId ?? "");
        w.writeString(payload.jobId ?? "");
        w.writeString(payload.providerId ?? "");
        w.writeString(payload.mountPath ?? "");
        w.writeString(payload.folderPath ?? "");
        w.writeString(payload.initScript ?? "");
        w.writeString(payload.initScriptPath ?? "");
        w.writeS32(payload.extendedByMins ?? 0);
        w.writeString(payload.error ?? "");
        const answers = payload.answers ?? [];
        w.writeUvarint(answers.length);
        for (const ans of answers) {
            w.writeString(ans.question ?? "");
            const vals = ans.answers ?? [];
            w.writeUvarint(vals.length);
            for (const v of vals) {
                w.writeString(v);
            }
        }
    });
}

export function encodePlaygroundWorkbenchSave(reqId: number, payload: PlaygroundWorkbenchSavePayload): Uint8Array<ArrayBuffer> {
    return encodePlaygroundFrame(PlaygroundOp.RpcWorkbenchSave, reqId, w => {
        w.writeString(payload.id);
        w.writeString(payload.threadId);
        w.writeString(payload.name);
        w.writeString(payload.folderPath);
        w.writeString(payload.providerId);
        w.writeString(payload.appName);
        w.writeString(payload.appVersion);
        w.writeF64(payload.minCpu);
        w.writeF64(payload.minMemoryGb);
        w.writeS32(payload.timeAllocationHours);
        w.writeString(payload.initScript);
        w.writeString(payload.internetAccess);
        w.writeBool(Boolean(payload.allowExposePorts));
    });
}
