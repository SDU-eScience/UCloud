import {TerminalSessionPane} from "@/UCloud/TerminalSessionsApi";

export interface PaneInitialCommandState {
    marker: Uint8Array;
    pending: Uint8Array;
    suppressing: boolean;
}

const emptyBytes = new Uint8Array(0);

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
    if (needle.length === 0) return 0;
    outer:
    for (let i = 0; i + needle.length <= haystack.length; i++) {
        for (let j = 0; j < needle.length; j++) {
            if (haystack[i + j] !== needle[j]) continue outer;
        }
        return i;
    }
    return -1;
}

export function paneInitialCommandState(pane: TerminalSessionPane): PaneInitialCommandState | null {
    if (!pane.initialCommand) return null;
    const marker = pane.suppressUntil ?? "";
    return {
        marker: new TextEncoder().encode(marker),
        pending: emptyBytes,
        suppressing: marker !== "",
    };
}

export function maybeSendInitialCommand(
    pane: TerminalSessionPane,
    conn: {initialCommandSent?: boolean},
    baseOffset: number,
    send: (data: string) => void,
): void {
    if (!pane.initialCommand || conn.initialCommandSent || baseOffset !== 0) return;
    conn.initialCommandSent = true;
    send(pane.initialCommand + "\r");
    if (pane.clearAfter) send("\x0c");
}

export function paneReadyInitialCommand(
    pane: TerminalSessionPane | null,
    conn: {initialCommandSent?: boolean; initialCmd?: PaneInitialCommandState | null},
    baseOffset: number,
    send: (data: string) => void,
): void {
    if (conn.initialCmd === undefined) conn.initialCmd = pane ? paneInitialCommandState(pane) : null;
    if (pane) maybeSendInitialCommand(pane, conn, baseOffset, send);
}

export function paneDataInitialCommand(
    conn: {initialCmd?: PaneInitialCommandState | null},
    data: Uint8Array,
): Uint8Array {
    if (conn.initialCmd == null) return data;
    const filtered = filterInitialCommandOutput(conn.initialCmd, data);
    if (!conn.initialCmd.suppressing) conn.initialCmd = null;
    return filtered;
}

export function filterInitialCommandOutput(state: PaneInitialCommandState, data: Uint8Array): Uint8Array {
    if (!state.suppressing) return data;
    const merged = new Uint8Array(state.pending.length + data.length);
    merged.set(state.pending);
    merged.set(data, state.pending.length);
    const markerIndex = indexOfBytes(merged, state.marker);
    if (markerIndex === -1) {
        const keep = Math.max(0, merged.length - state.marker.length + 1);
        state.pending = keep === 0 ? emptyBytes : merged.slice(merged.length - keep);
        return emptyBytes;
    }
    state.suppressing = false;
    state.pending = emptyBytes;
    return merged.slice(markerIndex + state.marker.length);
}
