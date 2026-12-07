import * as React from "react";
import {TerminalEngineHandle, useTerminalEngine} from "@/Terminal/Engine";
import {Client, WSFactory} from "@/Authentication/HttpClientInstance";
import {useCallback, useEffect, useState} from "react";
import {useCloudAPI} from "@/Authentication/DataHook";
import {useParams} from "react-router-dom";
import {shortUUID} from "@/UtilityFunctions";
import {usePage} from "@/Navigation/Redux";
import {TermAndShellWrapper} from "@/Applications/Jobs/TermAndShellWrapper";
import {bulkResponseOf, bulkRequestOf} from "@/UtilityFunctions";
import {default as JobsApi, InteractiveSession, isJobStateFinal, JobState} from "@/UCloud/JobsApi";
import {b64EncodeUnicode} from "@/Utilities/XHRUtils";
import {BulkResponse} from "@/UCloud";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import {callAPI} from "@/Authentication/DataHook";
import Icon from "@/ui-components/Icon";
import {UcxSpinner} from "@/UCX/UcxView";
import {Feature, hasFeature} from "@/Features";
import {useBackendFeatures} from "@/Features/backend";
import TerminalWorkspace from "@/Terminal/Workspace";
import {TerminalSearchBar} from "@/Terminal/PaneView";
import Button from "@/ui-components/Button";

export type ShellConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected" | "exited";

export const INTEGRATED_TERMINAL_RECONNECT_ATTEMPTS = 5;
const JOB_RECONNECT_ATTEMPTS = 1;
const SHELL_EXIT_OSC_PREFIX = "ucloud-shell-exit;";

export const Shell: React.FunctionComponent = () => {
    const params = useParams<{jobId: string, rank: string}>();
    const jobId = params.jobId!;
    const rank = params.rank!;
    const {ready: featuresReady} = useBackendFeatures();
    const terminalV2Enabled = hasFeature(Feature.TERMINAL_V2);

    if (!featuresReady) {
        return null;
    }

    if (terminalV2Enabled) {
        const parsedRank = Number.parseInt(rank, 10);
        return <TerminalWorkspace
            initialJobId={jobId}
            initialRank={Number.isFinite(parsedRank) ? parsedRank : 0}
        />;
    }

    return <LegacyJobShell jobId={jobId} rank={rank} />;
};

const LegacyJobShell: React.FunctionComponent<{jobId: string; rank: string}> = ({jobId, rank}) => {
    const [sessionResp, openSession] = useCloudAPI<BulkResponse<InteractiveSession>>(
        {noop: true},
        bulkResponseOf()
    );

    usePage(`Job ${shortUUID(jobId)} [Node: ${parseInt(rank, 10) + 1}]`, SidebarTabId.APPLICATIONS);

    const doReconnect = useCallback(() => {
        return openSession(JobsApi.openInteractiveSession(
            bulkRequestOf({id: jobId, rank: parseInt(rank, 10), sessionType: "SHELL"}))
        );
    }, [jobId, openSession, rank]);

    useEffect(() => {
        doReconnect();
    }, [doReconnect]);

    const sessionWithProvider = sessionResp.data.responses.length > 0 ? sessionResp.data.responses[0] : null;
    return <ShellWithSession
        sessionWithProvider={sessionWithProvider}
        autofit={true}
        connectionError={sessionResp.error?.why}
        reconnect={doReconnect}
        maxReconnectAttempts={JOB_RECONNECT_ATTEMPTS}
        jobId={jobId}
    />
};

export const ShellWithSession: React.FunctionComponent<{
    sessionWithProvider: InteractiveSession | null;
    autofit?: boolean;
    visible?: boolean;
    chrome?: "legacy" | "pane";
    frameTargetRef?: React.RefObject<HTMLElement | null>;
    keyInterceptor?: (event: KeyboardEvent) => boolean;
    searchOpen?: boolean;
    onCloseSearch?: () => void;
    onConnectionStateChange?: (state: ShellConnectionState) => void;
    xtermRef?: React.RefObject<TerminalEngineHandle | null>;
    focusedTerminalRef?: React.RefObject<TerminalEngineHandle | null>;
    reconnect: () => void | Promise<void>;
    connectionError?: string;
    maxReconnectAttempts?: number;
    jobId?: string;
    onTitleChange?: (title: string) => void;
    onRequestClose?: () => void;
    initialCommand?: string;
    clearAfter?: boolean;
    suppressUntil?: string;
}> = ({
    sessionWithProvider,
    connectionError,
    autofit,
    visible = true,
    chrome = "legacy",
    frameTargetRef,
    keyInterceptor,
    searchOpen = false,
    onCloseSearch,
    onConnectionStateChange,
    xtermRef,
    focusedTerminalRef,
    reconnect,
    maxReconnectAttempts = 0,
    jobId,
    onTitleChange,
    onRequestClose,
    initialCommand,
    clearAfter,
    suppressUntil,
}) => {
    const {termRef, handle: terminal} = useTerminalEngine({
        autofit,
        visible,
        frameTargetRef,
        keyInterceptor,
    });
    const [closed, setClosed] = useState<boolean>(false);
    const [reconnecting, setReconnecting] = useState(false);
    const [connected, setConnected] = useState(false);
    const [jobEndedMessage, setJobEndedMessage] = useState<string | null>(null);
    const [shellExitCode, setShellExitCode] = useState<number | null>(null);
    const [retryTick, setRetryTick] = useState(0);
    const reconnectTimerRef = React.useRef<number | null>(null);
    const reconnectInFlightRef = React.useRef(false);
    const reconnectAttemptRef = React.useRef(0);
    const jobEndedRef = React.useRef<string | null>(null);
    const shellExitedRef = React.useRef(false);
    const onRequestCloseRef = React.useRef(onRequestClose);
    let sessionIdentifier: string | null = null;
    if (sessionWithProvider?.session?.type === "shell") {
        sessionIdentifier = sessionWithProvider.session.sessionIdentifier;
    }

    const shellExitMessage = shellExitCode !== null ? `The shell session ended (exit code ${shellExitCode}). See the output above for details.` : null;
    const reconnectMessage = jobEndedMessage ?? (jobId ? "The connection to the job was lost." : "The terminal connection was lost.");
    jobEndedRef.current = jobEndedMessage;

    React.useEffect(() => {
        onRequestCloseRef.current = onRequestClose;
    }, [onRequestClose]);

    React.useEffect(() => {
        reconnectAttemptRef.current = 0;
        setJobEndedMessage(null);
    }, [jobId]);

    const scheduleReconnect = React.useCallback(() => {
        if (!closed || jobEndedMessage || shellExitedRef.current || reconnectInFlightRef.current || reconnectTimerRef.current !== null) return;

        if (reconnectAttemptRef.current >= maxReconnectAttempts) {
            setReconnecting(false);
            return;
        }

        setReconnecting(true);
        reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            if (jobEndedRef.current) {
                setReconnecting(false);
                return;
            }
            reconnectInFlightRef.current = true;
            reconnectAttemptRef.current += 1;
            Promise.resolve().then(reconnect).catch(() => undefined).finally(() => {
                reconnectInFlightRef.current = false;
                setRetryTick(current => current + 1);
            });
        }, 500);
    }, [closed, jobEndedMessage, maxReconnectAttempts, reconnect]);

    React.useEffect(() => {
        scheduleReconnect();
    }, [connectionError, retryTick, scheduleReconnect]);

    React.useEffect(() => {
        if (connectionError) {
            setClosed(true);
        }
    }, [connectionError]);

    React.useEffect(() => {
        if (jobEndedMessage && reconnectTimerRef.current !== null) {
            window.clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
    }, [jobEndedMessage]);

    React.useEffect(() => {
        if (!closed || !jobId) return;

        let disposed = false;
        void callAPI(JobsApi.retrieve({id: jobId})).then(job => {
            if (!disposed && isJobStateFinal(job.status.state)) {
                setJobEndedMessage(jobEndedMessageForState(job.status.state));
                setReconnecting(false);
            }
        }).catch(() => undefined);

        return () => {
            disposed = true;
        };
    }, [closed, jobId]);

    const retryNow = React.useCallback(() => {
        if (jobEndedMessage) return;
        reconnectAttemptRef.current = 0;
        setClosed(true);
        setRetryTick(current => current + 1);
    }, [jobEndedMessage]);

    React.useEffect(() => {
        return () => {
            if (reconnectTimerRef.current !== null) {
                window.clearTimeout(reconnectTimerRef.current);
            }
        };
    }, []);

    useEffect(() => {
        if (xtermRef) {
            xtermRef.current = terminal;
        }
    }, [xtermRef, terminal]);

    useEffect(() => {
        if (!focusedTerminalRef) return;
        focusedTerminalRef.current = terminal;
        return () => {
            if (focusedTerminalRef.current === terminal) focusedTerminalRef.current = null;
        };
    }, [focusedTerminalRef, terminal]);

    useEffect(() => {
        if (!onTitleChange) return;
        return terminal.onTitleChange(onTitleChange);
    }, [terminal, onTitleChange]);

    useEffect(() => {
        terminal.setVisible(visible);
        if (visible && autofit !== false) {
            window.requestAnimationFrame(() => terminal.fit());
        }
    }, [visible, autofit, terminal]);

    useEffect(() => {
        if (visible) terminal.focus();
        else terminal.blur();
    }, [visible, terminal]);

    useEffect(() => {
        if (!onConnectionStateChange) return;
        if (shellExitCode !== null || jobEndedMessage !== null) {
            onConnectionStateChange("exited");
        } else if (reconnecting) {
            onConnectionStateChange("reconnecting");
        } else if (closed) {
            onConnectionStateChange("disconnected");
        } else if (connected) {
            onConnectionStateChange("connected");
        } else {
            onConnectionStateChange("connecting");
        }
    }, [closed, connected, jobEndedMessage, onConnectionStateChange, reconnecting, shellExitCode]);

    useEffect(() => {
        if (sessionIdentifier === null || sessionWithProvider === null) return;
        if (termRef.current === null) return;
        if (reconnectTimerRef.current !== null) {
            window.clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }
        setClosed(false);
        setConnected(false);

        let disposed = false;
        const outputMarker = initialCommand ? (suppressUntil ?? "") : "";
        let suppressOutput = outputMarker !== "";
        let pendingOutput = "";
        const wsConnection = WSFactory.open(
            `${sessionWithProvider.providerDomain}/ucloud/${sessionWithProvider.providerId}/websocket?session=${sessionIdentifier}&usernameHint=${b64EncodeUnicode(Client.activeUsername!)}`,
            {
                reconnect: false,
                includeAuthentication: false,
                init: async conn => {
                    setClosed(false);
                    setReconnecting(false);
                    setConnected(true);
                    reconnectAttemptRef.current = 0;
                    await conn.subscribe({
                        call: `jobs.compute.${sessionWithProvider.providerId}.shell.open`,
                        payload: {
                            type: "initialize",
                            sessionIdentifier,
                            cols: terminal.cols,
                            rows: terminal.rows
                        },
                        handler: message => {
                            if (message.type === "message") {
                                const payload = message.payload as {type?: string, data: string} | any;
                                if (payload?.type === "initialize" && initialCommand) {
                                    conn.call({
                                        call: `jobs.compute.${sessionWithProvider.providerId}.shell.open`,
                                        payload: {
                                            type: "input",
                                            data: initialCommand + "\r"
                                        }
                                    });
                                    if (clearAfter) {
                                        conn.call({
                                            call: `jobs.compute.${sessionWithProvider.providerId}.shell.open`,
                                            payload: {
                                                type: "input",
                                                data: "\x0c"
                                            }
                                        });
                                    }
                                }
                                if ("data" in payload) {
                                    let output = payload.data as string;
                                    if (suppressOutput) {
                                        pendingOutput += output;
                                        const markerIndex = pendingOutput.indexOf(outputMarker);
                                        if (markerIndex === -1) {
                                            pendingOutput = pendingOutput.slice(Math.max(0, pendingOutput.length - outputMarker.length + 1));
                                            return;
                                        }
                                        output = pendingOutput.slice(markerIndex + outputMarker.length);
                                        pendingOutput = "";
                                        suppressOutput = false;
                                    }
                                    terminal.write(output);
                                }
                            }
                        }
                    });
                },
                onClose: () => {
                    if (disposed) return;
                    if (suppressOutput) {
                        terminal.write("\r\nThe connection closed before the shell startup command signaled readiness.\r\n");
                    }
                    setConnected(false);
                    setClosed(true);
                },
            });

        const unsubOsc777 = terminal.onOsc777(data => {
            if (!initialCommand || !data.startsWith(SHELL_EXIT_OSC_PREFIX)) return;
            if (shellExitedRef.current) return;

            const parsed = Number.parseInt(data.slice(SHELL_EXIT_OSC_PREFIX.length), 10);
            const exitCode = Number.isFinite(parsed) ? parsed : 1;

            shellExitedRef.current = true;
            if (reconnectTimerRef.current !== null) {
                window.clearTimeout(reconnectTimerRef.current);
                reconnectTimerRef.current = null;
            }
            setReconnecting(false);
            setShellExitCode(exitCode);
            setClosed(true);
            wsConnection.close();

            if (exitCode === 0) {
                onRequestCloseRef.current?.();
            }
        });

        const unsubData = terminal.onData((data) => {
            wsConnection.call({
                call: `jobs.compute.${sessionWithProvider.providerId}.shell.open`,
                payload: {
                    type: "input",
                    data
                }
            });
        });

        const unsubResize = terminal.onResize((dims) => {
            wsConnection.call({
                call: `jobs.compute.${sessionWithProvider.providerId}.shell.open`,
                payload: {
                    type: "resize",
                    ...dims
                }
            });
        });

        if (autofit !== false) {
            terminal.fit();
        }

        const windowResizeListener = (): void => {
            if (autofit !== false) {
                terminal.fit();
            }
        };
        window.addEventListener("resize", windowResizeListener);

        return () => {
            disposed = true;
            wsConnection.close();
            unsubOsc777();
            unsubData();
            unsubResize();
            window.removeEventListener("resize", windowResizeListener);
        };
    }, [sessionIdentifier, sessionWithProvider, terminal, autofit, initialCommand, clearAfter, suppressUntil]);

    if (chrome === "pane") {
        const showBanner = closed || reconnecting;
        const canRetry = !reconnecting && !jobEndedMessage && shellExitCode === null;
        const bannerKind = (jobEndedMessage !== null || shellExitCode !== null) ? "error" : "warning";
        return <>
            {showBanner ? <div className={`drawer-banner ${bannerKind}`} role={reconnecting ? "status" : "alert"}>
                {reconnecting ? <UcxSpinner size={15} /> : <Icon name="heroExclamationTriangle" size={14} />}
                <span>{reconnecting ? "Reconnecting..." : (shellExitMessage ?? reconnectMessage)}</span>
                {canRetry ? <Button type="button" color="linkColor" textColor="fixedWhite" height="24px" onClick={retryNow}>
                    Reconnect
                </Button> : null}
            </div> : null}

            <div className="drawer-pane-body">
                <TerminalSearchBar terminal={terminal} open={searchOpen} onClose={onCloseSearch ?? (() => undefined)} />
                <div className="drawer-pane-terminal" ref={termRef} />
            </div>
        </>;
    }

    return <TermAndShellWrapper addPadding>
        {closed || reconnecting ? (
            <div className={`warn`} role={reconnecting ? "status" : "alert"}>
                {reconnecting ? <UcxSpinner size={22} /> : <Icon name="heroExclamationTriangle" color="warningMain" size={22} />}
                <span style={{flexGrow: 1}}>{reconnecting ? "Reconnecting..." : (shellExitMessage ?? reconnectMessage)}</span>
                {!reconnecting && !jobEndedMessage && shellExitCode === null ? <button type="button" className="reconnect-button" onClick={retryNow}>Reconnect?</button> : null}
            </div>
        ) : null}

        <div className={"contents"} ref={termRef} />
    </TermAndShellWrapper>;
}

function jobEndedMessageForState(state: JobState): string {
    switch (state) {
        case "SUCCESS":
            return "The job has completed.";
        case "FAILURE":
            return "The job has failed.";
        case "EXPIRED":
            return "The job has expired.";
        default:
            return "The connection to the job was lost.";
    }
}

export default Shell;
