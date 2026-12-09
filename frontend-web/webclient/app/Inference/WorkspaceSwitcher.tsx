import * as React from "react";
import {createPortal} from "react-dom";
import {useDispatch} from "react-redux";
import {callAPI} from "@/Authentication/DataHook";
import {dialogStore} from "@/Dialog/DialogStore";
import {usePrettyFilePath} from "@/Files/FilePath";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";
import AppRoutes from "@/Routes";
import {openJobShellTab} from "@/Terminal/State";
import JobsApi from "@/UCloud/JobsApi";
import {injectStyle} from "@/Unstyled";
import {defaultModalStyle} from "@/Utilities/ModalUtilities";
import {bulkRequestOf, errorMessageOrDefault, shortUUID} from "@/UtilityFunctions";
import {Button, Icon, Input, Text} from "@/ui-components";
import {SwitcherClass, SwitcherDivider, SwitcherItem, SwitcherMenu, SwitcherRoot, SwitcherSection, useMenuDismissal} from "@/ui-components/Switcher";
import {TooltipV2} from "@/ui-components/Tooltip";
import {PlaygroundClient, PlaygroundWorkbench, PlaygroundWorkspaceInterface, PlaygroundWorkspaceStatus} from "./PlaygroundProtocol";
import {emptyWorkspaceStatus, selectActiveWorkspace, selectConnectionStatus, selectIsConnected, usePlaygroundSelector, usePlaygroundStore} from "./PlaygroundStore";
import {extendWorkbenchJob, formatPortLabel, formatRemainingTime, openJobInterface, workbenchRemainingSeconds} from "./WorkbenchApi";

const WorkspaceSwitcherClass = injectStyle("playground-workspace-switcher", k => `
    ${k} {
        flex: none;
        min-width: 0;
    }
    ${k}.ws-portal {
        position: fixed;
        z-index: 70;
        outline: none;
    }
    ${k} .ws-header-trigger {
        flex: none;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--textSecondary);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    }
    ${k} .ws-header-trigger:hover:not(:disabled) {
        background: var(--borderColorHover);
        color: var(--textPrimary);
    }
    ${k} .ws-header-trigger:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }
    ${k} .ws-extend-row {
        display: flex;
        align-items: center;
        gap: 5px;
        padding: 2px 8px 6px 30px;
    }
    ${k} .ws-port-form {
        padding: 6px 8px 8px 10px;
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    ${k} .ws-port-form-row {
        display: flex;
        align-items: center;
        gap: 6px;
    }
    ${k} .menu-item:focus {
        background: var(--menu-hover);
    }
    ${k} .menu-item.danger:focus {
        background: var(--menu-danger-hover);
    }
`);

const WorkspaceInterfaceCardClass = injectStyle("playground-workspace-interface-card", k => `
    ${k} {
        margin: 6px 0;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 10px;
        padding: 8px 12px;
        background: var(--playground-surface, var(--backgroundDefault));
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        max-width: 520px;
    }
    ${k} .iface-info {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }
    ${k} .iface-label {
        font-size: 13px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
`);

function nextListIndex(key: string, current: number, length: number): number | null {
    if (length === 0) return null;
    if (key === "Home" || key === "g") return 0;
    if (key === "End" || key === "G") return length - 1;
    if (key === "ArrowDown" || key === "j") return current < 0 ? 0 : (current + 1) % length;
    if (key === "ArrowUp" || key === "k") return current < 0 ? length - 1 : (current - 1 + length) % length;
    return null;
}

function DeleteWorkbenchDialog({workbench, client}: {
    workbench: PlaygroundWorkbench;
    client: PlaygroundClient | null;
}): React.ReactNode {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");

    const remove = async () => {
        if (!client || busy) return;
        setBusy(true);
        setError("");
        try {
            await client.rpcDeleteWorkbench(workbench.id);
            dialogStore.success();
        } catch (err) {
            setError(errorMessageOrDefault(err, "Could not delete the workbench."));
            setBusy(false);
        }
    };

    return <div style={{display: "flex", flexDirection: "column", gap: 16}}>
        <div style={{fontSize: 16, fontWeight: 600}}>Delete workbench?</div>
        <Text color="textSecondary" fontSize={13}>
            This permanently deletes the workbench “{workbench.name}”, its initialization script, and all threads,
            messages, images, and transcripts associated with it.
        </Text>
        <Text color="textSecondary" fontSize={13}>
            The working folder and its files are kept. The compute job is not stopped.
        </Text>
        {error ? <Text color="errorMain" fontSize={13}>{error}</Text> : null}
        <div style={{display: "flex", justifyContent: "flex-end", gap: 8}}>
            <Button type="button" color="secondaryMain" disabled={busy} onClick={() => dialogStore.success()}>Cancel</Button>
            <Button type="button" color="errorMain" textColor="fixedWhite" disabled={busy} onClick={() => void remove()}>
                {busy ? "Deleting…" : "Delete workbench"}
            </Button>
        </div>
    </div>;
}

export function NewWorkbenchButton({disabled = false, className, badge, openRef}: {
    disabled?: boolean;
    className?: string;
    badge?: React.ReactNode;
    openRef?: React.MutableRefObject<(() => void) | null>;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const threadId = usePlaygroundSelector(s => s.activeThreadId);
    const workspace = usePlaygroundSelector(selectActiveWorkspace);

    const open = React.useCallback(() => {
        if (disabled || !client) return;
        store.beginWorkbenchFlow({
            mode: "new",
            threadId,
            providerId: workspace.providerId,
            folderPath: workspace.folderPath,
            workbenchId: "",
        });
    }, [client, disabled, store, threadId, workspace.folderPath, workspace.providerId]);

    React.useEffect(() => {
        if (!openRef) return;
        openRef.current = open;
        return () => {
            if (openRef.current === open) openRef.current = null;
        };
    }, [open, openRef]);

    return <TooltipV2 tooltip="New workbench" disabled={disabled || !client}>
        <button
            type="button"
            className={className}
            aria-label="New workbench"
            disabled={disabled || !client}
            style={badge ? {position: "relative"} : undefined}
            onClick={open}
        >
            <Icon name="heroFolderPlus" size={15}/>
            {badge}
        </button>
    </TooltipV2>;
}

export function WorkspaceSwitcher({
    threadId,
    workbench,
    isActive = false,
    badge,
}: {
    threadId: string;
    workbench?: PlaygroundWorkbench;
    isActive?: boolean;
    badge?: React.ReactNode;
}): React.ReactNode {
    const dispatch = useDispatch();
    const store = usePlaygroundStore();
    const client = store.getClient();
    const liveWorkspace = usePlaygroundSelector(selectActiveWorkspace);
    const workbenches = usePlaygroundSelector(s => s.workbenches);
    const connected = usePlaygroundSelector(selectIsConnected);
    const connectionStatus = usePlaygroundSelector(selectConnectionStatus);

    const liveWorkbench = workbenches.find(item => item.id === liveWorkspace.workbenchId);
    const liveMatchesGroup = liveWorkspace.workbenchId === (workbench?.id ?? "");
    const scopedWorkbench = (isActive && liveMatchesGroup ? liveWorkbench : undefined) ?? workbench;
    const useLiveWorkspace = isActive && liveMatchesGroup;
    const workspace: PlaygroundWorkspaceStatus = useLiveWorkspace ? liveWorkspace : {
        ...emptyWorkspaceStatus(scopedWorkbench?.providerId ?? liveWorkspace.providerId, scopedWorkbench?.id ?? ""),
        attached: Boolean(scopedWorkbench?.jobId && (scopedWorkbench.jobState === "RUNNING" || scopedWorkbench.jobState === "IN_QUEUE")),
        workbenchName: scopedWorkbench?.name ?? "",
        jobId: scopedWorkbench?.jobId ?? "",
        appName: scopedWorkbench?.appName ?? "",
        state: scopedWorkbench?.jobState ?? "",
        timeRemainingSeconds: workbenchRemainingSeconds(scopedWorkbench, liveWorkspace, Date.now()),
        folderPath: scopedWorkbench?.folderPath ?? "",
    };

    const prettyFolder = usePrettyFilePath(workspace.folderPath) || workspace.folderPath;
    const [open, setOpen] = React.useState(false);
    const [busyAction, setBusyAction] = React.useState<string | null>(null);
    const [confirmStop, setConfirmStop] = React.useState(false);
    const [extendOpen, setExtendOpen] = React.useState(false);
    const [exposeOpen, setExposeOpen] = React.useState(false);
    const [exposePort, setExposePort] = React.useState("");
    const [exposeName, setExposeName] = React.useState("");
    const [exposeTls, setExposeTls] = React.useState(false);
    const [exposeError, setExposeError] = React.useState("");
    const [menuPosition, setMenuPosition] = React.useState<{left: number; top: number; bottom?: number; maxHeight: number} | null>(null);
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const menuRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);

    const online = connected && connectionStatus === "Connected";

    React.useEffect(() => {
        if (!online) setOpen(false);
    }, [online]);

    const closeMenu = React.useCallback((restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
            const target = previousFocusRef.current;
            previousFocusRef.current = null;
            window.requestAnimationFrame(() => {
                (target && target.isConnected ? target : triggerRef.current)?.focus({preventScroll: true});
            });
        }
    }, []);

    const handleDismissClose = React.useCallback(() => setOpen(false), []);
    const handleDismissEscape = React.useCallback(() => closeMenu(true), [closeMenu]);

    React.useEffect(() => {
        if (!open) return;
        const focusMenuItems = () => Array.from(
            menuRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), a.menu-item[href], [role='menuitem']:not([aria-disabled='true'])") ?? []
        ).filter(el => el.getClientRects().length > 0);
        const focusFirst = () => {
            const first = focusMenuItems()[0];
            if (first) first.focus({preventScroll: true});
            else menuRef.current?.focus({preventScroll: true});
        };
        if (document.activeElement instanceof HTMLElement && !menuRef.current?.contains(document.activeElement)) {
            document.activeElement.blur();
        }
        focusFirst();
        const rafId = window.requestAnimationFrame(focusFirst);
        const onKeyDown = (e: KeyboardEvent) => {
            const target = e.target;
            if (target instanceof HTMLElement && menuRef.current?.contains(target) && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) {
                return;
            }
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            const items = focusMenuItems();
            const currentIndex = items.indexOf(document.activeElement as HTMLElement);
            const nextIdx = nextListIndex(e.key, currentIndex, items.length);
            if (nextIdx !== null) {
                e.preventDefault();
                e.stopPropagation();
                items[nextIdx]?.focus({preventScroll: true});
                items[nextIdx]?.scrollIntoView({block: "nearest"});
                return;
            }
            if (e.key === "Enter" || e.key === " ") {
                const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                const toClick = activeEl && menuRef.current?.contains(activeEl) && items.includes(activeEl) ? activeEl : items[0];
                if (toClick) {
                    e.preventDefault();
                    e.stopPropagation();
                    toClick.focus({preventScroll: true});
                    toClick.click();
                }
            }
        };
        const onScroll = (e: Event) => {
            if (!menuRef.current?.contains(e.target as Node)) setOpen(false);
        };
        const onFocusIn = (e: FocusEvent) => {
            const target = e.target as Node | null;
            if (target && !menuRef.current?.contains(target) && !rootRef.current?.contains(target)) setOpen(false);
        };
        const onResize = () => setOpen(false);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("scroll", onScroll, true);
        window.addEventListener("resize", onResize);
        document.addEventListener("focusin", onFocusIn);
        return () => {
            window.cancelAnimationFrame(rafId);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("scroll", onScroll, true);
            window.removeEventListener("resize", onResize);
            document.removeEventListener("focusin", onFocusIn);
        };
    }, [open]);

    useMenuDismissal({open, rootRef, menuRef, onClose: handleDismissClose, onEscape: handleDismissEscape});

    React.useEffect(() => {
        if (!open) {
            setConfirmStop(false);
            setExtendOpen(false);
            setExposeOpen(false);
            setExposeError("");
        }
    }, [open]);

    const handleExposePort = async () => {
        if (!client || !threadId || busyAction) return;
        const parsedPort = parseInt(exposePort.trim(), 10);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
            setExposeError("Enter a valid port (1-65535).");
            return;
        }
        setBusyAction("expose-port");
        setExposeError("");
        try {
            const res = await client.rpcExposeWorkspacePort(threadId, exposeName.trim(), parsedPort, exposeTls);
            setExposePort("");
            setExposeName("");
            setExposeTls(false);
            setExposeOpen(false);
            if (res.warning) sendSuccessNotification(res.warning);
        } catch (err) {
            setExposeError(errorMessageOrDefault(err, "Could not expose port."));
        } finally {
            setBusyAction(null);
        }
    };

    const handleExtend = async (hours: number) => {
        if (!workspace.jobId || busyAction) return;
        setBusyAction("extend");
        try {
            await extendWorkbenchJob(workspace.jobId, hours, client, threadId);
        } catch (err) {
            sendFailureNotification(errorMessageOrDefault(err, "Could not extend job time."));
        } finally {
            setBusyAction(null);
        }
    };

    const handleStop = async () => {
        if (!workspace.jobId || busyAction) return;
        setBusyAction("stop");
        try {
            await callAPI(JobsApi.terminate(bulkRequestOf({id: workspace.jobId})));
            setOpen(false);
            client?.refreshWorkspace(threadId);
        } catch (err) {
            sendFailureNotification(errorMessageOrDefault(err, "Could not stop job."));
        } finally {
            setBusyAction(null);
        }
    };

    const running = workspace.state === "RUNNING";
    const active = running || workspace.state === "IN_QUEUE";

    const toggleMenu = () => {
        if (open) {
            closeMenu(true);
            return;
        }
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const rect = triggerRef.current?.getBoundingClientRect();
        if (!rect) return;
        const width = 280;
        const margin = 8;
        const spaceBelow = window.innerHeight - rect.bottom - margin;
        const spaceAbove = rect.top - margin;
        const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
        const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
        setMenuPosition(openUp
            ? {left, top: 0, bottom: window.innerHeight - rect.top + 6, maxHeight: Math.max(160, spaceAbove - 6)}
            : {left, top: rect.bottom + 6, maxHeight: Math.max(160, spaceBelow - 6)});
        setOpen(true);
    };

    return <SwitcherRoot rootRef={rootRef} className={WorkspaceSwitcherClass}>
        <TooltipV2 tooltip={online ? "Workbench settings" : connectionStatus} disabled={open || !online}>
            <button
                ref={triggerRef}
                type="button"
                className="ws-header-trigger"
                data-workbench-switcher-trigger="true"
                aria-expanded={open}
                aria-haspopup="menu"
                aria-label="Workbench settings"
                disabled={!online || !client}
                style={badge ? {position: "relative"} : undefined}
                onClick={toggleMenu}
            >
                <Icon name="heroWrench" size={13}/>
                {badge}
            </button>
        </TooltipV2>

        {open && online && menuPosition ? createPortal(
            <div
                ref={menuRef}
                tabIndex={-1}
                className={`${SwitcherClass} ${WorkspaceSwitcherClass} ws-portal`}
                style={menuPosition.bottom !== undefined
                    ? {left: menuPosition.left, bottom: menuPosition.bottom}
                    : {left: menuPosition.left, top: menuPosition.top}}
            >
                <SwitcherMenu
                    label="Workbench settings"
                    style={{
                        position: "static",
                        width: 280,
                        maxWidth: "calc(100vw - 32px)",
                        maxHeight: menuPosition.maxHeight,
                        overflowY: "auto",
                        overscrollBehavior: "contain",
                    }}
                >
                    {workspace.folderPath ? <>
                        <SwitcherSection>
                            <SwitcherItem
                                icon="heroFolder"
                                label={prettyFolder}
                                title={workspace.folderPath}
                                href={`${AppRoutes.prefix}${AppRoutes.files.path(workspace.folderPath)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                chevron={<Icon name="heroArrowTopRightOnSquare" size={12}/>}
                                onClick={() => setOpen(false)}
                            />
                        </SwitcherSection>
                        <SwitcherDivider/>
                    </> : null}

                    {workspace.workbenchId !== "" && !active ? <>
                        {!workspace.folderPath ? <SwitcherDivider/> : null}
                        <SwitcherSection>
                            <SwitcherItem
                                icon="heroPencilSquare"
                                label="Edit workbench…"
                                onClick={() => {
                                    setOpen(false);
                                    store.beginWorkbenchFlow({
                                        mode: "edit",
                                        threadId,
                                        providerId: scopedWorkbench?.providerId || workspace.providerId,
                                        folderPath: scopedWorkbench?.folderPath || workspace.folderPath,
                                        workbenchId: scopedWorkbench?.id ?? "",
                                    });
                                }}
                            />
                        </SwitcherSection>
                    </> : null}

                    {workspace.attached ? <>
                        {running ? <>
                            <SwitcherDivider/>
                            <SwitcherSection>
                                <SwitcherItem
                                    icon="heroCommandLine"
                                    label="Open terminal"
                                    disabled={busyAction !== null}
                                    onClick={() => {
                                        setOpen(false);
                                        openJobShellTab(dispatch, workspace.jobId, 0);
                                    }}
                                />
                                <SwitcherItem
                                    icon="heroClock"
                                    label="Extend time"
                                    meta={workspace.timeRemainingSeconds > 0 ? formatRemainingTime(workspace.timeRemainingSeconds) : undefined}
                                    chevron={<Icon name={extendOpen ? "heroChevronDown" : "heroChevronRight"} size={13}/>}
                                    ariaExpanded={extendOpen}
                                    onClick={() => setExtendOpen(!extendOpen)}
                                />
                                {extendOpen ? <div className="ws-extend-row">
                                    {[1, 2, 8].map(h => (
                                        <button
                                            key={h}
                                            type="button"
                                            className="quick-extend-btn"
                                            disabled={busyAction !== null}
                                            onClick={() => void handleExtend(h)}
                                        >
                                            +{h}h
                                        </button>
                                    ))}
                                </div> : null}
                            </SwitcherSection>
                            {useLiveWorkspace ? <>
                                <SwitcherDivider/>
                                <SwitcherSection>
                                    {workspace.interfaces.map((iface: PlaygroundWorkspaceInterface) => (
                                        <SwitcherItem
                                            key={iface.name}
                                            icon="heroGlobeEuropeAfrica"
                                            label={iface.name}
                                            meta={`:${iface.port}`}
                                            title={iface.hostname || `${iface.name} (:${iface.port})`}
                                            chevron={<Icon name="heroArrowTopRightOnSquare" size={12}/>}
                                            disabled={busyAction !== null}
                                            onClick={() => {
                                                setOpen(false);
                                                void openJobInterface(workspace.jobId, iface.name);
                                            }}
                                        />
                                    ))}
                                    <SwitcherItem
                                        icon="heroPlus"
                                        label="Expose port"
                                        chevron={<Icon name={exposeOpen ? "heroChevronDown" : "heroChevronRight"} size={13}/>}
                                        ariaExpanded={exposeOpen}
                                        disabled={!online || busyAction !== null}
                                        onClick={() => {
                                            setExposeOpen(!exposeOpen);
                                            setExposeError("");
                                        }}
                                    />
                                    {exposeOpen ? <div className="ws-port-form">
                                        <div className="ws-port-form-row">
                                            <Input
                                                value={exposePort}
                                                inputMode="numeric"
                                                placeholder="Port"
                                                onChange={e => setExposePort(e.target.value.replace(/[^0-9]/g, ""))}
                                                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void handleExposePort(); } }}
                                                style={{width: 78, height: 28, fontSize: 12}}
                                            />
                                            <Input
                                                value={exposeName}
                                                placeholder="Name"
                                                onChange={e => setExposeName(e.target.value)}
                                                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); void handleExposePort(); } }}
                                                style={{flex: 1, minWidth: 0, height: 28, fontSize: 12}}
                                            />
                                        </div>
                                        <div className="ws-port-form-row" style={{justifyContent: "space-between"}}>
                                            <label style={{display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--textSecondary)", cursor: "pointer"}}>
                                                <input type="checkbox" checked={exposeTls} onChange={e => setExposeTls(e.target.checked)}/>
                                                HTTPS
                                            </label>
                                            <Button type="button" height="26px" disabled={busyAction !== null || exposePort.trim() === ""} onClick={() => void handleExposePort()}>
                                                {busyAction === "expose-port" ? "Exposing…" : "Expose"}
                                            </Button>
                                        </div>
                                        {exposeError ? <Text fontSize={11.5} color="errorMain">{exposeError}</Text> : null}
                                    </div> : null}
                                </SwitcherSection>
                            </> : null}
                        </> : null}

                        <SwitcherDivider/>
                        <SwitcherSection>
                            <SwitcherItem
                                icon="heroServer"
                                label="View job details"
                                href={`${AppRoutes.prefix}${AppRoutes.jobs.view(workspace.jobId)}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                chevron={<Icon name="heroArrowTopRightOnSquare" size={12}/>}
                                onClick={() => setOpen(false)}
                            />
                            {active ? (
                                confirmStop ? <div className="menu-confirm">
                                    <div className="shutdown-text">
                                        Stop job #{shortUUID(workspace.jobId)}? Any running agent turn in this job will stop.
                                    </div>
                                    <div className="confirm-buttons">
                                        <Button type="button" height="26px" color="secondaryMain" onClick={() => setConfirmStop(false)}>Cancel</Button>
                                        <Button type="button" height="26px" color="errorMain" textColor="fixedWhite" disabled={busyAction !== null} onClick={() => void handleStop()}>
                                            Stop job
                                        </Button>
                                    </div>
                                </div> : <SwitcherItem danger icon="heroTrash" label="Stop job" disabled={busyAction !== null} onClick={() => setConfirmStop(true)}/>
                            ) : null}
                        </SwitcherSection>
                    </> : null}

                    {workspace.workbenchId !== "" && scopedWorkbench ? <>
                        <SwitcherDivider/>
                        <SwitcherSection>
                            <SwitcherItem
                                danger
                                icon="heroTrash"
                                label="Delete workbench…"
                                disabled={busyAction !== null}
                                onClick={() => {
                                    if (!client) return;
                                    setOpen(false);
                                    dialogStore.addDialog(<DeleteWorkbenchDialog workbench={scopedWorkbench} client={client}/>, () => {}, false, defaultModalStyle);
                                }}
                            />
                        </SwitcherSection>
                    </> : null}
                </SwitcherMenu>
            </div>,
            document.body,
        ) : null}
    </SwitcherRoot>;
}

export function WorkspaceInterfacePart({jobId, name, port, path}: {
    jobId: string;
    name: string;
    port: number;
    path?: string;
}): React.ReactNode {
    const [opening, setOpening] = React.useState(false);
    const label = formatPortLabel(name, port, "Interface");
    const handleOpen = async () => {
        if (!jobId || !label || opening) return;
        setOpening(true);
        try {
            await openJobInterface(jobId, label, path);
        } finally {
            setOpening(false);
        }
    };
    return <div className={WorkspaceInterfaceCardClass}>
        <div className="iface-info">
            <Icon name="heroGlobeEuropeAfrica" size={16} color="textSecondary"/>
            <span className="iface-label">{label}{path || ""} (serving :{port})</span>
        </div>
        <Button type="button" height="28px" disabled={opening || !jobId} onClick={() => void handleOpen()}>
            <Icon name="heroArrowTopRightOnSquare" size={13} mr={5}/>
            {opening ? "Opening…" : "Open"}
        </Button>
    </div>;
}
