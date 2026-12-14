export const TERMINAL_PROTO_VERSION = 1;

const FRAME_DATA = 0x00;
const FRAME_CONTROL = 0x01;
const FRAME_REPLAY = 0x02;

export const TERMINAL_STATUS_EXITED = "exited";
export const TERMINAL_STATUS_ERROR = "error";
export const TERMINAL_STATUS_REPLACED = "replaced";

interface ControlMsg {
    op: string;
    v?: number;
    token?: string;
    rank?: number;
    cols?: number;
    rows?: number;
    lastOffset?: number;
    handle?: string;
    sourceHandle?: string;
    workDir?: string;
    fallback?: boolean;
    baseOffset?: number;
    resetRequired?: boolean;
    warning?: string;
    busy?: boolean;
    commandDone?: boolean;
    command?: string;
    cwd?: string;
    status?: string;
    exitCode?: number;
    message?: string;
}

export interface TerminalPaneReadyEvent {
    paneId: string;
    fallbackShell: boolean;
    resetRequired: boolean;
    baseOffset: number;
    warning: string;
}

export interface TerminalPaneMetaEvent {
    paneId: string;
    busy: boolean;
    commandDone: boolean;
    command: string;
    cwd: string;
}

export interface TerminalPaneStatusEvent {
    paneId: string;
    statusCode: string;
    exitCode: number;
    message: string;
}

export interface TerminalWsClientCallbacks {
    onReady(): void;
    onClose(reason: string): void;
    onReplaced(message: string): void;
    onPaneReady(event: TerminalPaneReadyEvent): void;
    onPaneData(paneId: string, data: Uint8Array, isReplay: boolean): void;
    onPaneMeta(event: TerminalPaneMetaEvent): void;
    onPaneStatus(event: TerminalPaneStatusEvent): void;
}

export interface TerminalWsClient {
    readonly connected: boolean;
    readonly attachedPaneIds: ReadonlySet<string>;
    attachPane(
        paneId: string,
        rank: number,
        cols: number,
        rows: number,
        handle: string,
        lastOffset?: number,
        sourceHandle?: string,
        workDir?: string,
    ): void;
    detachPane(paneId: string): void;
    shutdownPane(paneId: string): void;
    shutdownAllPanes(): void;
    sendData(paneId: string, data: string | Uint8Array): void;
    sendResize(paneId: string, cols: number, rows: number): void;
    close(): void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeFrame(kind: number, channelId: number, payload: Uint8Array): Uint8Array {
    const buf = new Uint8Array(3 + payload.byteLength);
    buf[0] = kind;
    new DataView(buf.buffer).setUint16(1, channelId, true);
    buf.set(payload, 3);
    return buf;
}

function encodeControl(channelId: number, msg: ControlMsg): Uint8Array {
    return encodeFrame(FRAME_CONTROL, channelId, textEncoder.encode(JSON.stringify(msg)));
}

export function createTerminalWsClient(
    url: string,
    token: string,
    callbacks: TerminalWsClientCallbacks,
): TerminalWsClient {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";

    let handshakeComplete = false;
    let closedByClient = false;
    let replaced = false;
    let nextChannelId = 1;

    const paneToChannel = new Map<string, number>();
    const channelToPane = new Map<number, string>();
    const attachedPanes = new Set<string>();

    const sendRaw = (frame: Uint8Array) => {
        if (ws.readyState === WebSocket.OPEN) {
            ws.send(frame as Uint8Array<ArrayBuffer>);
        }
    };

    const getOrAssignChannel = (paneId: string): number => {
        const existing = paneToChannel.get(paneId);
        if (existing !== undefined) return existing;
        const id = nextChannelId++;
        paneToChannel.set(paneId, id);
        channelToPane.set(id, paneId);
        return id;
    };

    const releaseChannel = (paneId: string): number | undefined => {
        attachedPanes.delete(paneId);
        const ch = paneToChannel.get(paneId);
        if (ch === undefined) return undefined;
        paneToChannel.delete(paneId);
        channelToPane.delete(ch);
        return ch;
    };

    ws.onopen = () => {
        sendRaw(encodeControl(0, {op: "hello", v: TERMINAL_PROTO_VERSION, token}));
    };

    ws.onmessage = event => {
        if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < 3) return;
        const view = new DataView(event.data);
        const kind = view.getUint8(0);
        const channelId = view.getUint16(1, true);
        const payload = new Uint8Array(event.data, 3);

        if (kind === FRAME_DATA || kind === FRAME_REPLAY) {
            const paneId = channelToPane.get(channelId);
            if (paneId) callbacks.onPaneData(paneId, payload, kind === FRAME_REPLAY);
            return;
        }

        if (kind !== FRAME_CONTROL) return;

        let msg: ControlMsg;
        try {
            msg = JSON.parse(textDecoder.decode(payload)) as ControlMsg;
        } catch {
            return;
        }

        if (msg.op === "helloAck") {
            handshakeComplete = true;
            callbacks.onReady();
            return;
        }

        if (msg.op === "status" && channelId === 0 && msg.status === TERMINAL_STATUS_REPLACED) {
            replaced = true;
            callbacks.onReplaced(msg.message || "Opened in another tab");
            return;
        }

        const paneId = channelToPane.get(channelId);
        if (!paneId) return;

        if (msg.op === "ready") {
            callbacks.onPaneReady({
                paneId,
                fallbackShell: Boolean(msg.fallback),
                resetRequired: Boolean(msg.resetRequired),
                baseOffset: msg.baseOffset ?? 0,
                warning: msg.warning ?? "",
            });
        } else if (msg.op === "meta") {
            callbacks.onPaneMeta({
                paneId,
                busy: Boolean(msg.busy),
                commandDone: Boolean(msg.commandDone),
                command: msg.command ?? "",
                cwd: msg.cwd ?? "",
            });
        } else if (msg.op === "status") {
            callbacks.onPaneStatus({
                paneId,
                statusCode: msg.status ?? TERMINAL_STATUS_ERROR,
                exitCode: msg.exitCode ?? 0,
                message: msg.message ?? "",
            });
        }
    };

    ws.onclose = () => {
        handshakeComplete = false;
        attachedPanes.clear();
        if (!closedByClient && !replaced) callbacks.onClose("Connection closed");
    };

    ws.onerror = () => {
        if (!closedByClient && !replaced) callbacks.onClose("Connection error");
    };

    return {
        get connected(): boolean {
            return handshakeComplete && ws.readyState === WebSocket.OPEN;
        },
        get attachedPaneIds(): ReadonlySet<string> {
            return attachedPanes;
        },
        attachPane(paneId, rank, cols, rows, handle, lastOffset = 0, sourceHandle = "", workDir = "") {
            const channelId = getOrAssignChannel(paneId);
            attachedPanes.add(paneId);
            sendRaw(encodeControl(channelId, {
                op: "attach",
                rank,
                cols: Math.max(1, cols),
                rows: Math.max(1, rows),
                handle,
                lastOffset,
                sourceHandle: sourceHandle || undefined,
                workDir: workDir || undefined,
            }));
        },
        detachPane(paneId) {
            const ch = releaseChannel(paneId);
            if (ch !== undefined) sendRaw(encodeControl(ch, {op: "detach"}));
        },
        shutdownPane(paneId) {
            const ch = releaseChannel(paneId);
            if (ch !== undefined) sendRaw(encodeControl(ch, {op: "kill"}));
        },
        shutdownAllPanes() {
            for (const paneId of [...attachedPanes]) {
                const ch = releaseChannel(paneId);
                if (ch !== undefined) sendRaw(encodeControl(ch, {op: "kill"}));
            }
        },
        sendData(paneId, data) {
            const ch = paneToChannel.get(paneId);
            if (ch === undefined) return;
            sendRaw(encodeFrame(FRAME_DATA, ch, typeof data === "string" ? textEncoder.encode(data) : data));
        },
        sendResize(paneId, cols, rows) {
            const ch = paneToChannel.get(paneId);
            if (ch === undefined) return;
            sendRaw(encodeControl(ch, {op: "resize", cols: Math.max(1, cols), rows: Math.max(1, rows)}));
        },
        close() {
            closedByClient = true;
            attachedPanes.clear();
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close();
            }
        },
    };
}
