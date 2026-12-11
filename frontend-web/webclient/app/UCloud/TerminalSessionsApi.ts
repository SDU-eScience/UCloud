import {apiBrowse, apiUpdate} from "@/Authentication/DataHook";

export type TerminalSessionSplitDirection = "horizontal" | "vertical";

export interface TerminalSessionLayoutNode {
    kind: "pane" | "split";
    paneId?: string;
    direction?: TerminalSessionSplitDirection;
    ratio?: number;
    first?: TerminalSessionLayoutNode;
    second?: TerminalSessionLayoutNode;
}

export interface TerminalSessionPane {
    id: string;
    rank: number;
    title: string;
    titlePinned: boolean;
    backendHandle: string;
    workDir?: string;
    initialCommand?: string;
    suppressUntil?: string;
    clearAfter?: boolean;
    createdAt: number;
}

export interface TerminalSessionTab {
    id: string;
    title: string;
    titlePinned: boolean;
    activePaneId?: string;
    layout: TerminalSessionLayoutNode;
    panes: TerminalSessionPane[];
}

export interface TerminalSessionDetail {
    id: string;
    jobId: string;
    jobTitle: string;
    applicationName: string;
    applicationTitle: string;
    providerId: string;
    isFolderShell?: boolean;
    replicas: number;
    title: string;
    activeTabId?: string;
    revision: number;
    createdAt: number;
    updatedAt: number;
    lastAccessedAt: number;
    tabs: TerminalSessionTab[];
}

export type TerminalSessionSummary = TerminalSessionDetail;

export interface TerminalSessionsBrowseResponse {
    sessions: TerminalSessionDetail[];
}

export interface TerminalSessionOpenRequest {
    sessionId?: string;
    jobId?: string;
    folder?: string;
    rank?: number;
    createNew?: boolean;
    addTab?: boolean;
    title?: string;
}

export interface TerminalSessionSaveRequest {
    sessionId: string;
    revision: number;
    title?: string;
    activeTabId?: string;
    tabs: TerminalSessionTab[];
}

export interface TerminalSessionSaveResponse {
    sessionDeleted: boolean;
    session?: TerminalSessionDetail;
}

export interface TerminalSessionConnectResponse {
    providerDomain: string;
    providerId: string;
    token: string;
    wsPath: string;
}

const baseContext = "/api/jobs/terminalSessions";

export const terminalSessionsApi = {
    browse(jobId?: string): APICallParameters<unknown, TerminalSessionsBrowseResponse> {
        return apiBrowse(jobId ? {jobId} : {}, baseContext);
    },

    open(request: TerminalSessionOpenRequest): APICallParameters<unknown, TerminalSessionDetail> {
        return apiUpdate(request, baseContext, "open");
    },

    save(request: TerminalSessionSaveRequest): APICallParameters<unknown, TerminalSessionSaveResponse> {
        return apiUpdate(request, baseContext, "save");
    },

    connect(sessionId: string): APICallParameters<unknown, TerminalSessionConnectResponse> {
        return apiUpdate({sessionId}, baseContext, "connect");
    },
};
