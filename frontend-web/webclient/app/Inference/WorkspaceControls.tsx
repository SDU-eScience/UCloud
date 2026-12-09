import * as React from "react";
import {createPortal} from "react-dom";
import ReactModal from "react-modal";
import {useDispatch} from "react-redux";
import {Link} from "react-router-dom";
import * as AppStore from "@/Applications/AppStoreApi";
import {browseWalletsV2, ProductV2Compute} from "@/Accounting";
import {callAPI} from "@/Authentication/DataHook";
import {dialogStore} from "@/Dialog/DialogStore";
import FileBrowse, {FakeFileName} from "@/Files/FileBrowse";
import {usePrettyFilePath} from "@/Files/FilePath";
import AppRoutes from "@/Routes";
import {openJobShellTab} from "@/Terminal/State";
import {TerminalFoldersModal} from "@/Terminal/TerminalFoldersModal";
import {accounting, BulkResponse, compute, FindByStringId} from "@/UCloud";
import JobsApi, {InteractiveSession, SessionDataWeb} from "@/UCloud/JobsApi";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import {TerminalSessionDetail} from "@/UCloud/TerminalSessionsApi";
import {UFile} from "@/UCloud/UFile";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {PlaygroundClient} from "./PlaygroundProtocol";
import {usePlaygroundStore} from "./PlaygroundStore";
import {PlaygroundApprovalDecisionPayload, PlaygroundPendingApproval, PlaygroundQuestionAnswer, PlaygroundWorkbench, PlaygroundWorkspaceInterface, PlaygroundWorkspaceStatus} from "./PlaygroundWire";
import {PlaygroundShortcutHint, playgroundIsEditableElement, playgroundIsPrimaryAltChord, usePlaygroundKeyboard, usePlaygroundShortcutAction} from "./PlaygroundKeyboard";
import {bulkRequestOf, errorMessageOrDefault, shortUUID} from "@/UtilityFunctions";
import {Button, Flex, Icon, Input, Select, Text, TextArea} from "@/ui-components";
import {IconName} from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {Selection} from "@/ui-components/ResourceBrowser";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {ProductSelector} from "@/Products/Selector";
import {CardClass} from "@/ui-components/Card";
import {SwitcherClass, SwitcherDivider, SwitcherItem, SwitcherMenu, SwitcherRoot, SwitcherSection} from "@/ui-components/Switcher";
import {TooltipV2} from "@/ui-components/Tooltip";
import {FIELD_NAVIGATION_SELECTOR, isModalOpen, KeyboardNavigation, SubmitShortcut} from "@/Applications/KeyboardNavigation";
import {injectStyle} from "@/Unstyled";
import {defaultModalStyle, fileSelectorModalStyle} from "@/Utilities/ModalUtilities";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";

export interface WorkspaceMountInfo {
    path: string;
    mountPath: string;
    readOnly: boolean;
}

export interface WorkspaceInterfaceInfo {
    name: string;
    port: number;
    tls: boolean;
    hostname: string;
}

export interface WorkspaceStatus {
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
    mounts: WorkspaceMountInfo[];
    interfaces: WorkspaceInterfaceInfo[];
    error: string;
}

export interface Workbench {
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
    jobState?: string;
    jobExpiresAtMs?: number;
    internetAccess?: "enabled" | "disabled";
    internetAccessRequested?: boolean;
    allowExposePorts?: boolean;
}

export interface PendingApprovalState {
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
}

export async function openJobInterface(jobId: string, target: string, path?: string): Promise<void> {
    if (!jobId || !target) return;
    const popup = window.open("", "_blank");
    try {
        const result = await callAPI<BulkResponse<InteractiveSession>>(
            JobsApi.openInteractiveSession(bulkRequestOf({
                sessionType: "WEB",
                id: jobId,
                rank: 0,
                target,
            }))
        );
        const session = result?.responses?.[0]?.session as SessionDataWeb | undefined;
        let url = session?.redirectClientTo ?? "";
        if (!url) {
            throw new Error("Could not resolve interface URL.");
        }
        const trimmedPath = (path ?? "").trim();
        if (trimmedPath.startsWith("/") && !trimmedPath.startsWith("//")) {
            const sep = url.includes("?") ? "&" : "?";
            url = `${url}${sep}redirect=${encodeURIComponent(trimmedPath)}`;
        }
        if (popup) {
            popup.opener = null;
            popup.location.href = url;
        } else {
            window.open(url, "_blank", "noopener,noreferrer");
        }
    } catch (err) {
        if (popup) popup.close();
        sendFailureNotification(errorMessageOrDefault(err, `Could not open interface ${target}.`));
    }
}

function WorkspaceFolderPickerDialog({
    open,
    providerId,
    onSelect,
    onClose,
}: {
    open: boolean;
    providerId: string;
    onSelect: (path: string) => void;
    onClose: () => void;
}): React.ReactNode {
    const selection = React.useMemo<Selection<UFile>>(() => ({
        text: "Select",
        show: (file: UFile): boolean | string => {
            if (file.id.endsWith(FakeFileName)) return false;
            if (file.status.type !== "DIRECTORY") {
                return "Only folders can be mounted";
            }
            if (providerId && file.specification.product.provider !== providerId) {
                return "Folder must be on the same provider as this workspace";
            }
            return true;
        },
        onClick: file => {
            onSelect(file.id);
            onClose();
        },
    }), [onClose, onSelect, providerId]);
    const style = React.useMemo<ReactModal.Styles>(() => ({
        ...fileSelectorModalStyle,
        overlay: {
            ...fileSelectorModalStyle.overlay,
            zIndex: 1000,
        },
    }), []);

    return <ReactModal
        isOpen={open}
        onRequestClose={onClose}
        ariaHideApp={false}
        className={CardClass}
        style={style}
        contentLabel="Select folder"
    >
        <FileBrowse opts={{
            initialPath: "",
            additionalFilters: providerId ? {filterProvider: providerId} : undefined,
            isModal: true,
            managesLocalProject: true,
            selection,
        }}/>
    </ReactModal>;
}

function useWorkspaceFolderPicker(providerId: string, onSelect: (path: string) => void): {
    open: () => void;
    node: React.ReactNode;
} {
    const [open, setOpen] = React.useState(false);
    const openPicker = React.useCallback(() => setOpen(true), []);
    const closePicker = React.useCallback(() => setOpen(false), []);
    return {
        open: openPicker,
        node: <WorkspaceFolderPickerDialog
            open={open}
            providerId={providerId}
            onSelect={onSelect}
            onClose={closePicker}
        />,
    };
}

export function formatRemainingTime(seconds: number): string {
    if (seconds <= 0) return "Expired";
    const totalMinutes = Math.ceil(seconds / 60);
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    if (hours > 0) return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
    return `${mins}m left`;
}

const WorkspaceSwitcherClass = injectStyle("playground-workspace-switcher", k => `
    ${k} {
        flex: none;
        min-width: 0;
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
    ${k} .ws-quick-extend-btn {
        padding: 3px 10px;
        border-radius: 4px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
        color: var(--textPrimary);
        font: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 100ms ease, border-color 100ms ease;
    }
    ${k} .ws-quick-extend-btn:hover:not(:disabled) {
        background: var(--playground-hover, var(--dialogToolbar));
        border-color: var(--warningMain);
    }
    ${k} .ws-quick-extend-btn:disabled {
        opacity: 0.55;
        cursor: wait;
    }
    ${k} .ws-confirm {
        padding: 6px 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    ${k} .ws-confirm-text {
        font-size: 12px;
        line-height: 1.4;
        color: var(--textSecondary);
    }
    ${k} .ws-confirm-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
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
`);

const WorkspaceMenuPortalClass = injectStyle("playground-workspace-menu-portal", k => `
    ${k} {
        position: fixed;
        z-index: 70;
        outline: none;
    }

    ${k} .menu-item:focus,
    ${k} .menu-item:focus-visible {
        background: var(--menu-hover);
    }

    ${k} .menu-item.danger:focus,
    ${k} .menu-item.danger:focus-visible {
        background: var(--menu-danger-hover);
    }
`);

const WorkspaceFolderClass = injectStyle("playground-workspace-folder", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
        padding: 5px 6px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        font: inherit;
        font-size: 12px;
        text-align: left;
        text-decoration: none;
        cursor: pointer;
        box-sizing: border-box;
    }
    ${k}:hover {
        background: var(--playground-hover, var(--dialogToolbar));
        color: var(--textPrimary);
    }
    ${k} .ws-folder-path {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .ws-folder-chevron {
        flex: none;
        display: inline-flex;
        opacity: 0.65;
    }
`);

function workspaceFolderSession(workspace: WorkspaceStatus): TerminalSessionDetail | null {
    if (!workspace.attached || !workspace.jobId || workspace.state !== "RUNNING") return null;
    return {
        id: `workspace-${workspace.jobId}`,
        jobId: workspace.jobId,
        providerId: workspace.providerId,
        title: workspace.jobName || `Job #${workspace.jobId}`,
        jobTitle: workspace.jobName || `Job #${workspace.jobId}`,
        applicationName: workspace.appName || "terminal",
        applicationTitle: workspace.appName || "Compute job",
        isFolderShell: false,
        replicas: 1,
        revision: 0,
        tabs: [],
        createdAt: 0,
        updatedAt: 0,
        lastAccessedAt: 0,
    };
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
            <Button type="button" color="secondaryMain" disabled={busy} onClick={() => dialogStore.success()}>
                Cancel
            </Button>
            <Button
                type="button"
                color="errorMain"
                textColor="fixedWhite"
                disabled={busy}
                onClick={() => void remove()}
            >
                {busy ? "Deleting…" : "Delete workbench"}
            </Button>
        </div>
    </div>;
}

export function NewWorkbenchButton({workspace, client, threadId, disabled = false, className, badge, openRef}: {
    workspace: PlaygroundWorkspaceStatus;
    client: PlaygroundClient | null;
    threadId: string;
    disabled?: boolean;
    className?: string;
    badge?: React.ReactNode;
    openRef?: React.MutableRefObject<(() => void) | null>;
}): React.ReactNode {
    const store = usePlaygroundStore();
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
    liveWorkspace,
    workbenches,
    client,
    connected,
    connectionStatus,
    threadId,
    workbench,
    isActive = false,
    badge,
}: {
    liveWorkspace: PlaygroundWorkspaceStatus;
    workbenches: PlaygroundWorkbench[];
    client: PlaygroundClient | null;
    connected: boolean;
    connectionStatus: string;
    threadId: string;
    workbench?: PlaygroundWorkbench;
    isActive?: boolean;
    badge?: React.ReactNode;
}): React.ReactNode {
    const dispatch = useDispatch();
    const liveWorkbench = workbenches.find(item => item.id === liveWorkspace.workbenchId);
    const liveMatchesGroup = liveWorkspace.workbenchId === (workbench?.id ?? "");
    const scopedWorkbench = (isActive && liveMatchesGroup ? liveWorkbench : undefined) ?? workbench;
    const useLiveWorkspace = isActive && liveMatchesGroup;
    const scopedJobRunning = scopedWorkbench?.jobState === "RUNNING" && (scopedWorkbench?.jobExpiresAtMs ?? 0) > Date.now();
    const scopedRemainingSeconds = scopedJobRunning
        ? Math.max(0, Math.ceil(((scopedWorkbench?.jobExpiresAtMs ?? 0) - Date.now()) / 1000))
        : 0;
    const workspace: PlaygroundWorkspaceStatus = useLiveWorkspace ? liveWorkspace : {
        attached: Boolean(scopedWorkbench?.jobId && (scopedWorkbench?.jobState === "RUNNING" || scopedWorkbench?.jobState === "IN_QUEUE")),
        workbenchId: scopedWorkbench?.id ?? "",
        workbenchName: scopedWorkbench?.name ?? "",
        jobId: scopedWorkbench?.jobId ?? "",
        jobName: "",
        appName: scopedWorkbench?.appName ?? "",
        providerId: scopedWorkbench?.providerId ?? liveWorkspace.providerId,
        state: scopedWorkbench?.jobState ?? "",
        cpu: 0,
        memoryGb: 0,
        gpu: 0,
        timeRemainingSeconds: scopedRemainingSeconds,
        dynamicFolderMounts: false,
        folderPath: scopedWorkbench?.folderPath ?? "",
        mounts: [],
        interfaces: [],
        error: "",
    };
    const currentWorkbench = scopedWorkbench;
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
    const [menuPosition, setMenuPosition] = React.useState<{left: number; top: number; maxHeight: number} | null>(null);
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
            if (target && target.isConnected) {
                window.requestAnimationFrame(() => target.focus({preventScroll: true}));
            } else {
                window.requestAnimationFrame(() => triggerRef.current?.focus({preventScroll: true}));
            }
        }
    }, []);

    React.useEffect(() => {
        if (!open) return;
        const focusMenuItems = () => Array.from(
            menuRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), [role='menuitem']:not([aria-disabled='true'])") ?? []
        ).filter(el => el.getClientRects().length > 0);
        const focusFirst = () => {
            const first = focusMenuItems()[0];
            if (first) {
                first.focus({preventScroll: true});
            } else {
                menuRef.current?.focus({preventScroll: true});
            }
        };
        if (document.activeElement instanceof HTMLElement && !menuRef.current?.contains(document.activeElement)) {
            document.activeElement.blur();
        }
        focusFirst();
        const rafId = window.requestAnimationFrame(focusFirst);
        const onPointerDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeMenu(true);
                return;
            }
            const target = e.target;
            const inMenuInput = target instanceof HTMLElement
                && Boolean(menuRef.current?.contains(target))
                && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT");
            if (inMenuInput) return;

            if (e.ctrlKey || e.metaKey || e.altKey) return;

            const items = focusMenuItems();
            if (e.key === "ArrowDown" || e.key === "j" || e.key === "ArrowUp" || e.key === "k" || e.key === "Home" || e.key === "End" || e.key === "g" || e.key === "G") {
                if (items.length === 0) return;
                e.preventDefault();
                e.stopPropagation();
                const currentIndex = items.indexOf(document.activeElement as HTMLElement);
                let nextIndex = 0;
                if (e.key === "Home" || e.key === "g") nextIndex = 0;
                else if (e.key === "End" || e.key === "G") nextIndex = items.length - 1;
                else if (e.key === "ArrowDown" || e.key === "j") nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % items.length;
                else nextIndex = currentIndex < 0 ? items.length - 1 : (currentIndex - 1 + items.length) % items.length;
                const nextEl = items[nextIndex];
                nextEl?.focus({preventScroll: true});
                nextEl?.scrollIntoView({block: "nearest"});
                return;
            }
            if (e.key === "Enter" || e.key === " ") {
                const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                if (activeEl && menuRef.current?.contains(activeEl) && items.includes(activeEl)) {
                    e.preventDefault();
                    e.stopPropagation();
                    activeEl.click();
                    return;
                }
                if (items.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    items[0].focus({preventScroll: true});
                    items[0].click();
                }
            }
        };
        const onScroll = (e: Event) => {
            if (menuRef.current?.contains(e.target as Node)) return;
            setOpen(false);
        };
        const onFocusIn = (e: FocusEvent) => {
            const target = e.target as Node | null;
            if (!target) return;
            if (menuRef.current?.contains(target) || rootRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onResize = () => setOpen(false);
        window.addEventListener("mousedown", onPointerDown);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("scroll", onScroll, true);
        window.addEventListener("resize", onResize);
        document.addEventListener("focusin", onFocusIn);
        return () => {
            window.cancelAnimationFrame(rafId);
            window.removeEventListener("mousedown", onPointerDown);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("scroll", onScroll, true);
            window.removeEventListener("resize", onResize);
            document.removeEventListener("focusin", onFocusIn);
        };
    }, [closeMenu, open]);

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
            await callAPI(JobsApi.extend(bulkRequestOf({
                jobId: workspace.jobId,
                requestedTime: {hours, minutes: 0, seconds: 0},
            })));
            client?.refreshWorkspace(threadId);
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

    const store = usePlaygroundStore();
    const beginFlow = (mode: "new" | "edit", wb?: PlaygroundWorkbench) => {
        setOpen(false);
        store.beginWorkbenchFlow({
            mode,
            threadId,
            providerId: wb?.providerId || workspace.providerId,
            folderPath: wb?.folderPath || workspace.folderPath,
            workbenchId: wb?.id ?? "",
        });
    };

    const confirmDeleteWorkbench = () => {
        if (!currentWorkbench || !client) return;
        setOpen(false);
        dialogStore.addDialog(
            <DeleteWorkbenchDialog workbench={currentWorkbench} client={client}/>,
            () => {},
            false,
            defaultModalStyle
        );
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
        const estimatedHeight = 320;
        const spaceBelow = window.innerHeight - rect.bottom - margin;
        const spaceAbove = rect.top - margin;
        const openUp = spaceBelow < 220 && spaceAbove > spaceBelow;
        const top = openUp ? Math.max(margin, rect.top - estimatedHeight - 6) : rect.bottom + 6;
        setMenuPosition({
            left: Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin)),
            top,
            maxHeight: openUp ? Math.max(160, rect.top - top - 6) : Math.max(160, window.innerHeight - top - margin),
        });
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
                className={`${SwitcherClass} ${WorkspaceSwitcherClass} ${WorkspaceMenuPortalClass}`}
                style={{
                    position: "fixed",
                    left: menuPosition.left,
                    top: menuPosition.top,
                }}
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
                        onClick={() => beginFlow("edit", currentWorkbench)}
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
                            chevron={extendOpen ? <Icon name="heroChevronDown" size={13}/> : <Icon name="heroChevronRight" size={13}/>}
                            ariaExpanded={extendOpen}
                            onClick={() => setExtendOpen(!extendOpen)}
                        />
                        {extendOpen ? <div className="ws-extend-row">
                            {[1, 2, 8].map(h => (
                                <button
                                    key={h}
                                    type="button"
                                    className="ws-quick-extend-btn"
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
                                chevron={exposeOpen ? <Icon name="heroChevronDown" size={13}/> : <Icon name="heroChevronRight" size={13}/>}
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
                                        onKeyDown={e => {
                                            if (e.key === "Enter") {
                                                e.preventDefault();
                                                void handleExposePort();
                                            }
                                        }}
                                        style={{width: 78, height: 28, fontSize: 12}}
                                    />
                                    <Input
                                        value={exposeName}
                                        placeholder="Name"
                                        onChange={e => setExposeName(e.target.value)}
                                        onKeyDown={e => {
                                            if (e.key === "Enter") {
                                                e.preventDefault();
                                                void handleExposePort();
                                            }
                                        }}
                                        style={{flex: 1, minWidth: 0, height: 28, fontSize: 12}}
                                    />
                                </div>
                                <div className="ws-port-form-row" style={{justifyContent: "space-between"}}>
                                    <label style={{display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--textSecondary)", cursor: "pointer"}}>
                                        <input
                                            type="checkbox"
                                            checked={exposeTls}
                                            onChange={e => setExposeTls(e.target.checked)}
                                        />
                                        HTTPS
                                    </label>
                                    <Button
                                        type="button"
                                        height="26px"
                                        disabled={busyAction !== null || exposePort.trim() === ""}
                                        onClick={() => void handleExposePort()}
                                    >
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
                    {running || workspace.state === "IN_QUEUE" ? (
                        confirmStop ? <div className="ws-confirm">
                            <div className="ws-confirm-text">
                                Stop job #{shortUUID(workspace.jobId)}? Any running agent turn in this job will stop.
                            </div>
                            <div className="ws-confirm-buttons">
                                <Button type="button" height="26px" color="secondaryMain" onClick={() => setConfirmStop(false)}>Cancel</Button>
                                <Button type="button" height="26px" color="errorMain" textColor="fixedWhite" disabled={busyAction !== null} onClick={() => void handleStop()}>
                                    Stop job
                                </Button>
                            </div>
                        </div> : <SwitcherItem
                            danger
                            icon="heroTrash"
                            label="Stop job"
                            disabled={busyAction !== null}
                            onClick={() => setConfirmStop(true)}
                        />
                    ) : null}
                </SwitcherSection>
            </> : null}

            {workspace.workbenchId !== "" && currentWorkbench ? <>
                <SwitcherDivider/>
                <SwitcherSection>
                    <SwitcherItem
                        danger
                        icon="heroTrash"
                        label="Delete workbench…"
                        disabled={busyAction !== null}
                        onClick={confirmDeleteWorkbench}
                    />
                </SwitcherSection>
            </> : null}
                </SwitcherMenu>
            </div>,
            document.body
        ) : null}
    </SwitcherRoot>;
}

export function WorkspaceFolderFooter({workspace, client, threadId}: {
    workspace: PlaygroundWorkspaceStatus;
    client: PlaygroundClient | null;
    threadId: string;
}): React.ReactNode {
    const folderPath = workspace.folderPath;
    const pretty = usePrettyFilePath(folderPath) || folderPath;
    const [foldersOpen, setFoldersOpen] = React.useState(false);
    const folderSession = workspaceFolderSession(workspace);
    if (!folderPath) return null;
    const content = <>
        <Icon name="heroFolder" size={13}/>
        <span className="ws-folder-path" title={folderPath}>{pretty}</span>
        <span className="ws-folder-chevron"><Icon name="heroChevronRight" size={12}/></span>
    </>;
    return <>
        {folderSession ? (
            <button
                type="button"
                className={WorkspaceFolderClass}
                onClick={() => setFoldersOpen(true)}
                aria-label="Manage folders"
                title={folderPath}
            >
                {content}
            </button>
        ) : (
            <Link to={AppRoutes.files.path(folderPath)} className={WorkspaceFolderClass} title={folderPath}>
                {content}
            </Link>
        )}
        {folderSession ? <TerminalFoldersModal
            open={foldersOpen}
            session={folderSession}
            onClose={() => {
                setFoldersOpen(false);
                client?.refreshWorkspace(threadId);
            }}
        /> : null}
    </>;
}

function FolderPickerChip({path, onRemove}: {path: string; onRemove?: () => void}): React.ReactNode {
    const pretty = usePrettyFilePath(path) || path;
    return <div style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 8px 6px 10px",
        border: "1px solid var(--borderColor)",
        borderRadius: 6,
        background: "var(--backgroundDefault)",
    }}>
        <Icon name="heroFolder" size={14} color="textSecondary"/>
        <span title={path} style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 13,
        }}>
            {pretty}
        </span>
        {onRemove ? <IconButton tooltip="Remove folder" icon="heroXMark" onClick={onRemove}/> : null}
    </div>;
}

function pickMachineForWorkbench(machines: ProductV2Compute[], minCpu: number, minMemoryGb: number): ProductV2Compute | null {
    if (machines.length === 0) return null;
    const cpu = Math.max(0, minCpu);
    const memory = Math.max(0, minMemoryGb);
    const qualifying = machines.filter(p => (p.cpu ?? 0) >= cpu && (p.memoryInGigs ?? 0) >= memory);
    if (qualifying.length > 0) {
        const cpuOnly = qualifying.filter(p => (p.gpu ?? 0) === 0);
        const pool = cpuOnly.length > 0 ? cpuOnly : qualifying;
        const sorted = [...pool].sort((a, b) => ((a.cpu ?? 0) - (b.cpu ?? 0)) || ((a.memoryInGigs ?? 0) - (b.memoryInGigs ?? 0)));
        return sorted[0] ?? null;
    }

    const cpuOnly = machines.filter(p => (p.gpu ?? 0) === 0);
    const pool = cpuOnly.length > 0 ? cpuOnly : machines;
    const score = (p: ProductV2Compute): number => {
        const cpuRatio = cpu > 0 ? (p.cpu ?? 0) / cpu : 1;
        const memoryRatio = memory > 0 ? (p.memoryInGigs ?? 0) / memory : 1;
        return Math.min(cpuRatio, memoryRatio);
    };
    const sorted = [...pool].sort((a, b) =>
        (score(b) - score(a))
        || ((a.cpu ?? 0) - (b.cpu ?? 0))
        || ((a.memoryInGigs ?? 0) - (b.memoryInGigs ?? 0))
    );
    return sorted[0] ?? null;
}

export async function launchWorkbenchJob(
    workbench: Workbench,
    options?: {forceInitScript?: boolean},
): Promise<{jobId: string; folderPath: string}> {
    if (!workbench.folderPath) {
        throw new Error("The workbench has no working folder.");
    }
    const providerId = workbench.providerId;
    const [walletsResp, productsResp, supportResp, appGroup] = await Promise.all([
        callAPI(browseWalletsV2({itemsPerPage: 250})).catch(() => null),
        callAPI(accounting.products.browse({
            filterUsable: true,
            filterProductType: "COMPUTE",
            itemsPerPage: 250,
        })).catch(() => null),
        providerId ? callAPI(compute.jobs.retrieveProducts({providers: providerId})).catch(() => null) : Promise.resolve(null),
        callAPI(AppStore.findGroupByApplication({
            appName: "terminal-ubuntu",
            flags: {
                includeApplications: true,
                includeVersions: true,
            },
        })).catch(() => null),
    ]);

    const dockerSupportByKey = new Map<string, boolean>();
    for (const provider of Object.keys(supportResp?.productsByProvider ?? {})) {
        for (const item of (supportResp?.productsByProvider?.[provider] ?? []) as any[]) {
            dockerSupportByKey.set(
                `${item.product?.category?.provider}:${item.product?.category?.name}:${item.product?.name}`,
                item.support?.docker?.enabled === true
            );
        }
    }
    const maxUsableByKey = new Map<string, number>();
    for (const wallet of walletsResp?.items ?? []) {
        maxUsableByKey.set(`${wallet.paysFor.provider}:${wallet.paysFor.name}`, wallet.maxUsable ?? 0);
    }
    const machines = ((productsResp?.items ?? []) as ProductV2Compute[]).filter(product => {
        if (product.category.name === "terminal" || product.category.name === "syncthing") return false;
        if (providerId && product.category.provider !== providerId) return false;
        if (!dockerSupportByKey.get(`${product.category.provider}:${product.category.name}:${product.name}`)) return false;
        return (maxUsableByKey.get(`${product.category.provider}:${product.category.name}`) ?? 0) > 0;
    });
    const selectedMachine = pickMachineForWorkbench(machines, workbench.minCpu, workbench.minMemoryGb);
    if (!selectedMachine) {
        throw new Error("No container machine types are available in this project.");
    }

    const apps = appGroup?.status?.applications ?? [];
    const terminalApp = apps.find(app => app.metadata.name === "terminal-ubuntu") ?? apps[apps.length - 1];
    const appVersion = workbench.appVersion || terminalApp?.versions?.[0] || terminalApp?.metadata.version || "";
    if (!appVersion) {
        throw new Error("The Terminal Ubuntu application was not found in the application catalog.");
    }

    const parameters: Record<string, compute.AppParameterValue> = {};
    if (workbench.internetAccess !== "enabled") {
        parameters.ucBlockInternet = {type: "boolean", value: true};
    }
    const includeInitScript = options?.forceInitScript ?? !!workbench.jobId;
    if (includeInitScript && workbench.initScriptPath) {
        parameters.initScript = {type: "file", path: workbench.initScriptPath, readOnly: true};
        parameters.ucCacheInitScript = {type: "boolean", value: true};
    }
    const response = await callAPI<BulkResponse<FindByStringId | null>>(
        JobsApi.create(bulkRequestOf({
            name: workbench.name || "Workbench",
            application: {name: "terminal-ubuntu", version: appVersion},
            product: {
                id: selectedMachine.name,
                provider: selectedMachine.category.provider,
                category: selectedMachine.category.name,
            },
            parameters,
            resources: [{type: "file", path: workbench.folderPath, readOnly: false}],
            replicas: 1,
            allowDuplicateJob: true,
            timeAllocation: {hours: Math.max(1, workbench.timeAllocationHours), minutes: 0, seconds: 0},
        }))
    );
    const jobId = response.responses?.[0]?.id;
    if (!jobId) {
        throw new Error("UCloud did not return a created job ID.");
    }
    return {jobId, folderPath: workbench.folderPath};
}

export async function prepareWorkbenchForThread(
    workspace: PlaygroundWorkspaceStatus,
    workbenches: PlaygroundWorkbench[],
    client: PlaygroundClient | null,
    threadId: string,
): Promise<boolean> {
    if (!client) return true;
    if (!workspace.workbenchId) return true;
    if (workspace.attached && (workspace.state === "RUNNING" || workspace.state === "IN_QUEUE")) return true;
    if (workspace.state === "FAILURE") return true;
    const workbench = workbenches.find(item => item.id === workspace.workbenchId);
    if (!workbench) return true;
    try {
        const launched = await launchWorkbenchJob(workbench);
        client.attachWorkspace(threadId, launched.jobId, launched.folderPath, workbench.id, false);
        return true;
    } catch (err) {
        sendFailureNotification(errorMessageOrDefault(err, "Could not start the workbench."));
        return false;
    }
}

type WorkbenchFlowStepId = "name" | "folder" | "internet" | "initScript" | "machine" | "hours";

interface WorkbenchFlowStep {
    id: WorkbenchFlowStepId;
    header: string;
    prompt: string;
}

interface WorkbenchFlowChoice {
    key: string;
    label: string;
    description?: string;
    disabled?: boolean;
    selected?: boolean;
    isCustom?: boolean;
    onSelect: () => void;
}

function WorkbenchCreationFlow({
    client,
    threadId,
    providerId,
    title,
    initialFolder = "",
    suggestedName = "",
    suggestedFolderName = "",
    suggestedDurationMinutes = 60,
    suggestedMinCpu = 1,
    suggestedMinMemoryGb = 2,
    suggestedInitScript = "",
    workbench,
    startBlank = false,
    onLaunch,
    onSaved,
    onDismiss,
    dismissLabel = "Decline",
    onBackToMain,
}: {
    client: PlaygroundClient | null;
    threadId: string;
    providerId: string;
    title: string;
    initialFolder?: string;
    suggestedName?: string;
    suggestedFolderName?: string;
    suggestedDurationMinutes?: number;
    suggestedMinCpu?: number;
    suggestedMinMemoryGb?: number;
    suggestedInitScript?: string;
    workbench?: PlaygroundWorkbench;
    startBlank?: boolean;
    onLaunch: (jobId: string, folderPath: string, workbenchId: string) => void;
    onSaved?: () => void;
    onDismiss: () => void;
    dismissLabel?: string;
    onBackToMain?: () => void;
}): React.ReactNode {
    const keyboard = usePlaygroundKeyboard();
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const customInputRef = React.useRef<HTMLInputElement | null>(null);

    const [loading, setLoading] = React.useState(true);
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState("");
    const [cursorIdx, setCursorIdx] = React.useState(0);
    const [activeStepIdx, setActiveStepIdx] = React.useState(0);
    const [editingCustom, setEditingCustom] = React.useState(startBlank);

    const [terminalVersion, setTerminalVersion] = React.useState("");
    const [workbenchName, setWorkbenchName] = React.useState(workbench?.name ?? suggestedName);
    const [workspaceFolder, setWorkspaceFolder] = React.useState(workbench?.folderPath ?? initialFolder);
    const [internetAccess, setInternetAccess] = React.useState<"" | "enabled" | "disabled">(workbench ? workbench.internetAccess : "");
    const [allowExposePorts] = React.useState<boolean>(Boolean(workbench?.allowExposePorts));
    const [initScript, setInitScript] = React.useState(suggestedInitScript);
    const [initScriptLoading, setInitScriptLoading] = React.useState(!!workbench && !!client && !suggestedInitScript);
    const [minCpu] = React.useState(Math.max(1, workbench?.minCpu || suggestedMinCpu));
    const [minMemoryGb] = React.useState(Math.max(1, workbench?.minMemoryGb || suggestedMinMemoryGb));
    const [machines, setMachines] = React.useState<ProductV2Compute[]>([]);
    const [support, setSupport] = React.useState<ResolvedSupport[]>([]);
    const [machineOverride, setMachineOverride] = React.useState<ProductV2Compute | null>(null);
    const automaticMachine = React.useMemo(
        () => pickMachineForWorkbench(machines, minCpu, minMemoryGb),
        [machines, minCpu, minMemoryGb],
    );
    const selectedMachine = React.useMemo(() => {
        if (machineOverride && machines.some(machine =>
            machine.name === machineOverride.name &&
            machine.category.name === machineOverride.category.name &&
            machine.category.provider === machineOverride.category.provider
        )) {
            return machineOverride;
        }
        if (startBlank) return null;
        return automaticMachine;
    }, [machineOverride, machines, automaticMachine, startBlank]);
    const [hours, setHours] = React.useState(startBlank ? 0 : Math.max(1, workbench?.timeAllocationHours || Math.round(suggestedDurationMinutes / 60)));
    const folderPicker = useWorkspaceFolderPicker(providerId, setWorkspaceFolder);
    const machineCardRef = React.useRef<HTMLDivElement | null>(null);

    React.useEffect(() => {
        if (!client || !workbench || suggestedInitScript) return;
        let cancelled = false;
        void client.rpcGetWorkbenchInitScript(workbench.id).then(script => {
            if (cancelled) return;
            setInitScript(script);
        }).catch(() => {}).finally(() => {
            if (!cancelled) setInitScriptLoading(false);
        });
        return () => {
            cancelled = true;
        };
    }, [client, workbench?.id, suggestedInitScript]);

    React.useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setLoading(true);
            setError("");
            try {
                const [walletsResp, productsResp, supportResp, appGroup] = await Promise.all([
                    callAPI(browseWalletsV2({itemsPerPage: 250})).catch(() => null),
                    callAPI(accounting.products.browse({
                        filterUsable: true,
                        filterProductType: "COMPUTE",
                        itemsPerPage: 250,
                    })).catch(() => null),
                    providerId ? callAPI(compute.jobs.retrieveProducts({providers: providerId})).catch(() => null) : Promise.resolve(null),
                    callAPI(AppStore.findGroupByApplication({
                        appName: "terminal-ubuntu",
                        flags: {
                            includeApplications: true,
                            includeVersions: true,
                        },
                    })).catch(() => null),
                ]);

                if (cancelled) return;

                const apps = appGroup?.status?.applications ?? [];
                const terminalApp = apps.find(it => it.metadata.name === "terminal-ubuntu") ?? apps[apps.length - 1];
                if (terminalApp) {
                    setTerminalVersion(terminalApp.versions?.[0] ?? terminalApp.metadata.version);
                }

                const supportItems: ResolvedSupport[] = [];
                const dockerSupportByKey = new Map<string, boolean>();
                for (const provider of Object.keys(supportResp?.productsByProvider ?? {})) {
                    for (const item of (supportResp?.productsByProvider?.[provider] ?? []) as any[]) {
                        supportItems.push(item as unknown as ResolvedSupport);
                        dockerSupportByKey.set(
                            `${item.product?.category?.provider}:${item.product?.category?.name}:${item.product?.name}`,
                            item.support?.docker?.enabled === true
                        );
                    }
                }
                setSupport(supportItems);

                const maxUsableByKey = new Map<string, number>();
                for (const wallet of walletsResp?.items ?? []) {
                    maxUsableByKey.set(`${wallet.paysFor.provider}:${wallet.paysFor.name}`, wallet.maxUsable ?? 0);
                }

                const machineList = ((productsResp?.items ?? []) as ProductV2Compute[]).filter(p => {
                    if (p.category.name === "terminal" || p.category.name === "syncthing") return false;
                    if (providerId && p.category.provider !== providerId) return false;
                    if (!dockerSupportByKey.get(`${p.category.provider}:${p.category.name}:${p.name}`)) return false;
                    return (maxUsableByKey.get(`${p.category.provider}:${p.category.name}`) ?? 0) > 0;
                });
                setMachines(machineList);

                const existingFolder = workbench?.folderPath || initialFolder;
                if (existingFolder) {
                    setWorkspaceFolder(existingFolder);
                } else if (!startBlank && client && threadId) {
                    try {
                        const suggestedPath = await client.rpcSuggestWorkspaceFolder(
                            threadId,
                            suggestedFolderName || workbench?.name || workbenchName,
                        );
                        if (!cancelled && suggestedPath) {
                            setWorkspaceFolder(suggestedPath);
                        }
                    } catch {
                    }
                }
            } catch (err) {
                if (!cancelled) {
                    setError(errorMessageOrDefault(err, "Failed to load available workbench options."));
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [client, threadId, providerId, initialFolder, startBlank, suggestedFolderName, suggestedMinCpu, suggestedMinMemoryGb, workbench?.id]);

    const editingRunningJob = Boolean(
        workbench &&
        workbench.jobId &&
        workbench.jobState === "RUNNING" &&
        workspaceFolder === workbench.folderPath
    );

    const steps: WorkbenchFlowStep[] = [
        {id: "name", header: "Name", prompt: "What should the workbench be called?"},
        {id: "folder", header: "Folder", prompt: "Which folder should the agent work in?"},
        {id: "internet", header: "Internet", prompt: "Should the workbench have outbound internet access?"},
    ];
    if (workbench) {
        steps.push({id: "initScript", header: "Init script", prompt: "Initialization script"});
    }
    if (!editingRunningJob) {
        steps.push({id: "machine", header: "Machine", prompt: "Which machine type should the workbench use?"});
        steps.push({id: "hours", header: "Hours", prompt: "How long should the workbench run?"});
    }
    const totalTabs = steps.length + 1;
    const isConfirmStep = activeStepIdx >= steps.length;
    const activeStep = isConfirmStep ? undefined : steps[activeStepIdx];

    const stepAnswered = (id: WorkbenchFlowStepId): boolean => {
        switch (id) {
            case "name": return workbenchName.trim() !== "";
            case "folder": return workspaceFolder !== "";
            case "internet": return internetAccess === "enabled" || internetAccess === "disabled";
            case "initScript": return true;
            case "machine": return selectedMachine !== null;
            case "hours": return hours >= 1;
        }
    };

    const stepValue = (id: WorkbenchFlowStepId): string => {
        switch (id) {
            case "name": return workbenchName.trim() || (workspaceFolder.split("/").filter(Boolean).pop() || "workbench");
            case "folder": return workspaceFolder;
            case "internet": return internetAccess === "enabled" ? "Enabled" : internetAccess === "disabled" ? "Disabled" : "";
            case "initScript": return initScript.trim() === "" ? "(empty)" : `${initScript.trim().split("\n").length} lines`;
            case "machine": return selectedMachine ? `${selectedMachine.name} (${selectedMachine.cpu ?? 0} CPU, ${selectedMachine.memoryInGigs ?? 0} GB)` : "";
            case "hours": return hours > 0 ? `${hours} hour${hours === 1 ? "" : "s"}` : "";
        }
    };

    const allRequiredAnswered = workspaceFolder !== "" &&
        (internetAccess === "enabled" || internetAccess === "disabled") &&
        (editingRunningJob || selectedMachine !== null) &&
        hours >= 1;

    const focusStep = (stepIdx: number) => {
        window.requestAnimationFrame(() => {
            if (steps[stepIdx]?.id === "machine" && machineCardRef.current) {
                machineCardRef.current.querySelector<HTMLElement>("[data-job-info-field], [data-navigation-field]")?.focus();
                return;
            }
            dockRef.current?.focus({preventScroll: true});
        });
    };

    const advanceStep = (fromIdx: number) => {
        const nextIdx = Math.min(steps.length, fromIdx + 1);
        setActiveStepIdx(nextIdx);
        setCursorIdx(0);
        setEditingCustom(false);
        focusStep(nextIdx);
    };

    const switchStepTab = (nextIdx: number) => {
        const wrapped = ((nextIdx % totalTabs) + totalTabs) % totalTabs;
        setActiveStepIdx(wrapped);
        setCursorIdx(0);
        setEditingCustom(false);
        focusStep(wrapped);
    };

    const focusDock = React.useCallback(() => {
        if (isModalOpen()) return;
        window.requestAnimationFrame(() => {
            dockRef.current?.focus({preventScroll: true});
        });
    }, []);

    React.useEffect(() => {
        if (startBlank) return;
        focusDock();
    }, [focusDock, startBlank]);

    usePlaygroundShortcutAction("focusComposer", focusDock);

    const saveWorkbench = async (): Promise<{id: string; initScriptPath: string; jobId: string} | null> => {
        if (!client) {
            setError("Workbenches are only available while connected to the inference service.");
            return null;
        }
        if (internetAccess !== "enabled" && internetAccess !== "disabled") {
            setError("Choose whether internet access should be enabled or disabled.");
            return null;
        }
        const folderName = workspaceFolder.split("/").filter(Boolean).pop() || "workbench";
        const saved = await client.rpcSaveWorkbench({
            id: workbench?.id ?? "",
            threadId,
            name: workbenchName || folderName,
            folderPath: workspaceFolder,
            providerId,
            appName: "terminal-ubuntu",
            appVersion: workbench?.appVersion || terminalVersion || "",
            minCpu,
            minMemoryGb,
            timeAllocationHours: hours,
            initScript,
            internetAccess,
            allowExposePorts,
        });
        if (!saved.id) throw new Error("The workbench was not saved.");
        return {id: saved.id, initScriptPath: saved.initScriptPath, jobId: saved.jobId};
    };

    const submit = React.useCallback(async (launch: boolean) => {
        if (submitting || loading || initScriptLoading) return;
        if (!workspaceFolder) {
            setError("Choose the folder the agent should work in.");
            return;
        }
        if (internetAccess !== "enabled" && internetAccess !== "disabled") {
            setError("Choose whether internet access should be enabled or disabled.");
            return;
        }
        if (!launch || editingRunningJob) {
            setSubmitting(true);
            setError("");
            try {
                const savedWorkbench = await saveWorkbench();
                if (!savedWorkbench) {
                    setSubmitting(false);
                    return;
                }
                if (onSaved) onSaved();
            } catch (err) {
                setError(errorMessageOrDefault(err, "Failed to save the workbench."));
                setSubmitting(false);
            }
            return;
        }
        if (!selectedMachine) {
            setError("Select a machine type to start the workbench.");
            return;
        }
        const appVersion = workbench?.appVersion || terminalVersion || "";
        if (!appVersion) {
            setError("The Terminal Ubuntu application was not found in the application catalog.");
            return;
        }
        setSubmitting(true);
        setError("");
        try {
            const savedWorkbench = await saveWorkbench();
            if (!savedWorkbench) {
                setSubmitting(false);
                return;
            }
            const resources: compute.AppParameterValue[] = [{
                type: "file",
                path: workspaceFolder,
                readOnly: false,
            }];
            const parameters: Record<string, compute.AppParameterValue> = {};
            if (internetAccess !== "enabled") {
                parameters.ucBlockInternet = {type: "boolean", value: true};
            }
            const includeInitScript = savedWorkbench.jobId !== "";
            if (includeInitScript && savedWorkbench.initScriptPath) {
                parameters.initScript = {type: "file", path: savedWorkbench.initScriptPath, readOnly: true};
                parameters.ucCacheInitScript = {type: "boolean", value: true};
            }

            const folderName = workspaceFolder.split("/").filter(Boolean).pop() || "workbench";
            const response = await callAPI<BulkResponse<FindByStringId | null>>(
                JobsApi.create(bulkRequestOf({
                    name: workbenchName || `Workbench: ${folderName}`,
                    application: {name: "terminal-ubuntu", version: appVersion},
                    product: {
                        id: selectedMachine.name,
                        provider: selectedMachine.category.provider,
                        category: selectedMachine.category.name,
                    },
                    parameters,
                    resources,
                    replicas: 1,
                    allowDuplicateJob: true,
                    timeAllocation: {hours: Math.max(1, hours), minutes: 0, seconds: 0},
                }))
            );
            const createdId = response.responses?.[0]?.id;
            if (!createdId) {
                throw new Error("UCloud did not return a created job ID.");
            }
            onLaunch(createdId, workspaceFolder, savedWorkbench.id);
        } catch (err) {
            setError(errorMessageOrDefault(err, "Failed to start the workbench."));
            setSubmitting(false);
        }
    }, [client, editingRunningJob, hours, initScript, initScriptLoading, internetAccess, loading, machines, minCpu, minMemoryGb, onLaunch, onSaved, providerId, selectedMachine, submitting, terminalVersion, threadId, workbench?.appVersion, workbench?.id, workbenchName, workspaceFolder]);

    const primaryLabel = editingRunningJob
        ? (submitting ? "Saving…" : "Save changes")
        : workbench
            ? (submitting ? "Starting…" : "Save and start")
            : (submitting ? "Creating…" : "Create workbench");

    let choices: WorkbenchFlowChoice[] = [];
    let customChoice: WorkbenchFlowChoice | undefined;

    if (activeStep) {
        switch (activeStep.id) {
            case "name": {
                const suggested = workbench?.name ?? suggestedName;
                if (suggested) {
                    choices.push({
                        key: "suggested",
                        label: suggested,
                        description: "Suggested name",
                        selected: workbenchName === suggested,
                        onSelect: () => {
                            setWorkbenchName(suggested);
                            advanceStep(activeStepIdx);
                        },
                    });
                }
                const folderName = workspaceFolder.split("/").filter(Boolean).pop();
                if (folderName && folderName !== suggested) {
                    choices.push({
                        key: "folder-name",
                        label: folderName,
                        description: "Use the folder name",
                        selected: workbenchName === folderName,
                        onSelect: () => {
                            setWorkbenchName(folderName);
                            advanceStep(activeStepIdx);
                        },
                    });
                }
                customChoice = {
                    key: "custom",
                    label: workbenchName.trim() && !choices.some(c => c.selected) ? workbenchName : "Type your own name",
                    description: workbenchName.trim() && !choices.some(c => c.selected) ? "Custom name" : undefined,
                    selected: workbenchName.trim() !== "" && !choices.some(c => c.selected),
                    isCustom: true,
                    onSelect: () => {
                        setEditingCustom(true);
                        window.requestAnimationFrame(() => customInputRef.current?.focus());
                    },
                };
                break;
            }
            case "folder": {
                if (workspaceFolder) {
                    choices.push({
                        key: "current",
                        label: "Use this folder",
                        description: workspaceFolder,
                        selected: true,
                        onSelect: () => advanceStep(activeStepIdx),
                    });
                }
                choices.push({
                    key: "browse",
                    label: workspaceFolder ? "Browse for a different folder…" : "Choose folder…",
                    onSelect: folderPicker.open,
                });
                break;
            }
            case "internet": {
                choices = [
                    {
                        key: "enabled",
                        label: "Enabled",
                        description: "Allow outbound internet access",
                        selected: internetAccess === "enabled",
                        onSelect: () => {
                            setInternetAccess("enabled");
                            advanceStep(activeStepIdx);
                        },
                    },
                    {
                        key: "disabled",
                        label: "Disabled",
                        description: "Block outbound internet access",
                        selected: internetAccess === "disabled",
                        onSelect: () => {
                            setInternetAccess("disabled");
                            advanceStep(activeStepIdx);
                        },
                    },
                ];
                break;
            }
            case "initScript": {
                choices = [{
                    key: "continue",
                    label: "Continue",
                    onSelect: () => advanceStep(activeStepIdx),
                }];
                break;
            }
            case "machine": {
                choices = [
                    {
                        key: "continue",
                        label: "Continue",
                        disabled: selectedMachine === null,
                        onSelect: () => advanceStep(activeStepIdx),
                    },
                    {
                        key: "back",
                        label: "Back",
                        onSelect: () => switchStepTab(activeStepIdx - 1),
                    },
                ];
                break;
            }
            case "hours": {
                choices = [1, 2, 4, 8].map(h => ({
                    key: `hours-${h}`,
                    label: `Run for ${h} hour${h === 1 ? "" : "s"}`,
                    selected: hours === h,
                    onSelect: () => {
                        setHours(h);
                        advanceStep(activeStepIdx);
                    },
                }));
                customChoice = {
                    key: "custom",
                    label: hours > 0 && ![1, 2, 4, 8].includes(hours) ? `Run for ${hours} hours` : "Type your own duration",
                    selected: hours > 0 && ![1, 2, 4, 8].includes(hours),
                    isCustom: true,
                    onSelect: () => {
                        setEditingCustom(true);
                        window.requestAnimationFrame(() => customInputRef.current?.focus());
                    },
                };
                break;
            }
        }
    }
    if (customChoice) choices.push(customChoice);

    const submitCustom = () => {
        if (!activeStep) return;
        const value = (customInputRef.current?.value ?? "").trim();
        if (activeStep.id === "name") {
            if (!value) {
                setEditingCustom(false);
                window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
                return;
            }
            setWorkbenchName(value);
        } else if (activeStep.id === "hours") {
            const parsed = Number(value.replace(/[^0-9]/g, "")) || 0;
            if (parsed < 1) return;
            setHours(parsed);
        }
        setEditingCustom(false);
        advanceStep(activeStepIdx);
    };

    const clampedCursor = choices.length > 0 ? Math.max(0, Math.min(choices.length - 1, cursorIdx)) : 0;

    const keyDownRef = React.useRef<(ev: KeyboardEvent) => void>(() => {});
    keyDownRef.current = (ev: KeyboardEvent) => {
        if (submitting) return;
        if (isModalOpen()) return;

        const target = ev.target instanceof HTMLElement ? ev.target : null;
        if (target?.closest("[data-workbench-machine-card]")) {
            if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.shiftKey) return;
            if (!/^[1-9]$/.test(ev.key)) return;
            const pickIdx = Number(ev.key) - 1;
            if (pickIdx >= 0 && pickIdx < choices.length && !choices[pickIdx].disabled) {
                ev.preventDefault();
                setCursorIdx(pickIdx);
                choices[pickIdx].onSelect();
            }
            return;
        }
        if (target && (target.closest("[data-job-info-field]") || target.closest("[aria-expanded='true']"))) return;

        if (ev.key === "Enter" && playgroundIsPrimaryAltChord(ev)) {
            ev.preventDefault();
            if (allRequiredAnswered) void submit(!editingRunningJob);
            return;
        }

        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            if (editingCustom) {
                ev.preventDefault();
                setEditingCustom(false);
                window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
                return;
            }
            ev.preventDefault();
            onDismiss();
            return;
        }

        if (playgroundIsEditableElement(ev.target)) return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

        if (totalTabs > 1 && (ev.key === "ArrowLeft" || ev.key === "h" || ev.key === "ArrowRight" || ev.key === "l") && !ev.shiftKey) {
            ev.preventDefault();
            switchStepTab(activeStepIdx + (ev.key === "ArrowRight" || ev.key === "l" ? 1 : -1));
            return;
        }

        if (isConfirmStep) {
            if (ev.key === "Enter" && !ev.shiftKey) {
                if (allRequiredAnswered) {
                    ev.preventDefault();
                    void submit(!editingRunningJob);
                }
                return;
            }
            if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
                const jumpIdx = Number(ev.key) - 1;
                if (jumpIdx >= 0 && jumpIdx < steps.length) {
                    ev.preventDefault();
                    switchStepTab(jumpIdx);
                }
            }
            return;
        }

        if (choices.length === 0) return;

        if (ev.key === "ArrowDown" || ev.key === "j") {
            ev.preventDefault();
            setCursorIdx(i => (i + 1) % choices.length);
            return;
        }
        if (ev.key === "ArrowUp" || ev.key === "k") {
            ev.preventDefault();
            setCursorIdx(i => (i - 1 + choices.length) % choices.length);
            return;
        }
        if (ev.key === "Home" || ev.key === "g") {
            ev.preventDefault();
            setCursorIdx(0);
            return;
        }
        if (ev.key === "End" || ev.key === "G") {
            ev.preventDefault();
            setCursorIdx(choices.length - 1);
            return;
        }

        if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
            const pickIdx = Number(ev.key) - 1;
            if (pickIdx >= 0 && pickIdx < choices.length && !choices[pickIdx].disabled) {
                ev.preventDefault();
                setCursorIdx(pickIdx);
                choices[pickIdx].onSelect();
            }
            return;
        }

        if (ev.key === " ") {
            const choice = choices[clampedCursor];
            if (choice && !choice.disabled) {
                ev.preventDefault();
                choice.onSelect();
            }
            return;
        }

        if (ev.key === "Enter" && !ev.shiftKey) {
            const choice = choices[clampedCursor];
            if (choice && !choice.disabled) {
                ev.preventDefault();
                choice.onSelect();
            }
        }
    };

    React.useEffect(() => {
        const onKeyDown = (ev: KeyboardEvent) => keyDownRef.current(ev);
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, []);

    const canSubmit = !submitting && !loading && !initScriptLoading && allRequiredAnswered;

    return <div
        ref={dockRef}
        tabIndex={-1}
        className={PlaygroundPromptDockClass}
        data-playground-zone="composer"
        data-playground-approval-card="true"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
    >
        <div className="dock-header">
            <div className="dock-header-left">
                <Icon name="heroBriefcase" size={16} color="textSecondary"/>
                <span className="dock-title">{title}</span>
            </div>
            <div className="dock-header-right">
                {onBackToMain ? (
                    <Button type="button" color="secondaryMain" height="26px" onClick={onBackToMain}>
                        Back to main chat
                    </Button>
                ) : null}
                <PlaygroundShortcutHint action="focusComposer"/>
            </div>
        </div>

        <div className="dock-tabs" role="tablist">
            {steps.map((step, idx) => (
                <button
                    key={step.id}
                    type="button"
                    role="tab"
                    aria-selected={idx === activeStepIdx}
                    className="dock-tab"
                    data-active={idx === activeStepIdx ? "true" : undefined}
                    onClick={() => switchStepTab(idx)}
                >
                    {stepAnswered(step.id) ? <Icon name="heroCheck" size={12} color="successMain"/> : null}
                    <span>{step.header}</span>
                </button>
            ))}
            <button
                type="button"
                role="tab"
                aria-selected={isConfirmStep}
                className="dock-tab"
                data-active={isConfirmStep ? "true" : undefined}
                onClick={() => switchStepTab(steps.length)}
            >
                <span>Confirm</span>
            </button>
        </div>

        <div className="dock-body">
            {loading ? (
                <Flex alignItems="center" gap="8px">
                    <UcxSpinner size={16}/>
                    <Text color="textSecondary" fontSize={13}>Loading workbench options…</Text>
                </Flex>
            ) : isConfirmStep ? (
                <div className="dock-confirm-list">
                    <p className="dock-subtext">Review the workbench before starting. Click any row or press its number to edit.</p>
                    {steps.map((step, idx) => (
                        <button
                            key={step.id}
                            type="button"
                            className="dock-confirm-row"
                            onClick={() => switchStepTab(idx)}
                        >
                            <span className={`${ShortcutClass} dock-option-index`}>{idx + 1}</span>
                            <span className="dock-option-body">
                                <span className="dock-confirm-question">{step.header}</span>
                                <span className="dock-confirm-answer">{stepValue(step.id) || "Not set"}</span>
                            </span>
                        </button>
                    ))}
                </div>
            ) : activeStep ? (
                <>
                    <p className="dock-prompt-text">{activeStep.prompt}</p>

                    {activeStep.id === "folder" && workspaceFolder ? (
                        <div>
                            <FolderPickerChip path={workspaceFolder} onRemove={() => setWorkspaceFolder("")}/>
                        </div>
                    ) : null}

                    {activeStep.id === "initScript" ? (
                        <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                            <TextArea
                                value={initScript}
                                rows={6}
                                placeholder={"#!/usr/bin/env bash\n# Installs and preparation, run every time the job starts"}
                                data-job-info-field="init-script"
                                onChange={e => setInitScript(e.target.value)}
                                style={{fontFamily: "var(--monospace)", fontSize: 12, minHeight: 110}}
                            />
                            {initScriptLoading ? <Text fontSize={12} color="textSecondary">Loading initialization script…</Text> : null}
                            <Text fontSize={12} color="textSecondary">
                                The first job for a new workbench starts without this script so the agent can test it interactively. It runs when an existing workbench job is restarted. Dependencies installed here are reused when the init cache is available.
                            </Text>
                        </div>
                    ) : null}

                    {activeStep.id === "machine" ? (
                        <div ref={machineCardRef} data-workbench-machine-card>
                            <KeyboardNavigation
                                navigationSelector={FIELD_NAVIGATION_SELECTOR}
                                horizontalSelector="[data-job-info-field]"
                                style={{display: "flex", flexDirection: "column", gap: 8}}
                            >
                                <ProductSelector
                                    type="COMPUTE"
                                    slim
                                    compactStats
                                    products={machines}
                                    selected={selectedMachine}
                                    loading={loading}
                                    onSelect={p => setMachineOverride(p as ProductV2Compute | null)}
                                    support={support}
                                    fieldNavigation
                                />
                                {machines.length === 0 ? (
                                    <Text fontSize={13} color="textSecondary">No container machine types available in this project.</Text>
                                ) : null}
                            </KeyboardNavigation>
                        </div>
                    ) : null}

                    <div className="dock-options">
                        {choices.map((choice, idx) => (
                            <React.Fragment key={choice.key}>
                                <button
                                    type="button"
                                    className="dock-option"
                                    data-cursor={idx === clampedCursor ? "true" : undefined}
                                    disabled={choice.disabled}
                                    onMouseEnter={() => setCursorIdx(idx)}
                                    onClick={() => {
                                        setCursorIdx(idx);
                                        choice.onSelect();
                                    }}
                                >
                                    <span className={`${ShortcutClass} dock-option-index`}>{idx + 1}</span>
                                    <span className="dock-option-body">
                                        <span className="dock-option-label">{choice.label}</span>
                                        {choice.description ? <span className="dock-option-desc">{choice.description}</span> : null}
                                    </span>
                                    {choice.selected ? (
                                        <span className="dock-option-mark">
                                            <Icon name="heroCheck" size={14} color="successMain"/>
                                        </span>
                                    ) : null}
                                </button>
                                {choice.isCustom && editingCustom ? (
                                    <div className="dock-custom-input-wrap">
                                        <Input
                                            inputRef={customInputRef}
                                            autoFocus
                                            defaultValue={activeStep.id === "name" ? workbenchName : (hours > 0 ? String(hours) : "")}
                                            inputMode={activeStep.id === "hours" ? "numeric" : undefined}
                                            placeholder={activeStep.id === "name" ? "Type a name..." : "Hours"}
                                            onKeyDown={e => {
                                                if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    submitCustom();
                                                }
                                            }}
                                            style={{flex: 1, height: 32, fontSize: 13}}
                                        />
                                    </div>
                                ) : null}
                            </React.Fragment>
                        ))}
                    </div>
                </>
            ) : null}

            {error ? <Text fontSize={12.5} color="errorMain">{error}</Text> : null}
        </div>

        <div className="dock-footer">
            <div className="dock-hints" aria-hidden="true">
                {isConfirmStep ? (
                    <>
                        <span className="dock-hint-item"><span className={ShortcutClass}>Enter</span><span>Start</span></span>
                        <span className="dock-hint-item"><span className={ShortcutClass}>← → h l</span><span>Edit</span></span>
                    </>
                ) : choices.length > 0 ? (
                    activeStep?.id === "machine" ? (
                        <span className="dock-hint-item"><span className={ShortcutClass}>↑ ↓ ← →</span><span>Navigate machine card</span></span>
                    ) : (
                        <>
                            <span className="dock-hint-item"><span className={ShortcutClass}>↑ ↓ j k</span><span>Navigate</span></span>
                            <span className="dock-hint-item"><span className={ShortcutClass}>Enter</span><span>Select</span></span>
                        </>
                    )
                ) : null}
                <span className="dock-hint-item"><span className={ShortcutClass}>← → h l</span><span>Switch tab</span></span>
                <span className="dock-hint-item"><span className={ShortcutClass}>Esc</span><span>{dismissLabel}</span></span>
            </div>
            <div className="dock-actions">
                <Button type="button" color="secondaryMain" height="30px" disabled={submitting} onClick={onDismiss}>
                    {dismissLabel}
                </Button>
                {workbench && !editingRunningJob ? (
                    <Button
                        type="button"
                        color="secondaryMain"
                        height="30px"
                        disabled={!canSubmit}
                        onClick={() => void submit(false)}
                    >
                        Save only
                    </Button>
                ) : null}
                <Button
                    type="button"
                    height="30px"
                    disabled={!canSubmit}
                    onClick={() => void submit(!editingRunningJob)}
                >
                    {submitting ? <UcxSpinner size={14} color="white" margin="0 6px 0 0"/> : null}
                    {primaryLabel}
                    {!submitting ? <SubmitShortcut/> : null}
                </Button>
            </div>
        </div>

        {folderPicker.node}
    </div>;
}

interface InitScriptDiffLine {
    kind: "same" | "add" | "remove";
    text: string;
}

function computeInitScriptDiff(beforeText: string, afterText: string): InitScriptDiffLine[] {
    const a = beforeText.trim() === "" ? [] : beforeText.replace(/\r\n/g, "\n").split("\n");
    const b = afterText.trim() === "" ? [] : afterText.replace(/\r\n/g, "\n").split("\n");
    const m = a.length;
    const n = b.length;
    if (m * n > 200000) {
        return [
            ...a.map(text => ({kind: "remove" as const, text})),
            ...b.map(text => ({kind: "add" as const, text})),
        ];
    }
    const dp: number[][] = Array.from({length: m + 1}, () => new Array<number>(n + 1).fill(0));
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
    }
    const lines: InitScriptDiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
        if (a[i] === b[j]) {
            lines.push({kind: "same", text: a[i]});
            i++;
            j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            lines.push({kind: "remove", text: a[i]});
            i++;
        } else {
            lines.push({kind: "add", text: b[j]});
            j++;
        }
    }
    while (i < m) {
        lines.push({kind: "remove", text: a[i]});
        i++;
    }
    while (j < n) {
        lines.push({kind: "add", text: b[j]});
        j++;
    }
    return lines;
}

const PlaygroundPromptDockClass = injectStyle("playground-prompt-dock", k => `
    ${k} {
        position: relative;
        width: 100%;
        flex-shrink: 0;
        display: flex;
        flex-direction: column;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 16px;
        background: var(--playground-surface, var(--backgroundDefault));
        color: var(--textPrimary);
        overflow: hidden;
        outline: none;
        box-sizing: border-box;
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    ${k}[data-pane-active="true"] {
        border-color: var(--primaryMain);
    }

    ${k} .dock-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 10px 14px;
        border-bottom: 1px solid var(--playground-border, var(--borderColor));
        min-width: 0;
        flex: none;
    }

    ${k} .dock-header-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
    }

    ${k} .dock-title {
        font-size: 13.5px;
        font-weight: 600;
        color: var(--textPrimary);
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    ${k} .dock-header-right {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
    }

    ${k} .dock-tabs {
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 8px 14px 0 14px;
        flex-wrap: wrap;
        flex: none;
    }

    ${k} .dock-tab {
        height: 26px;
        padding: 0 9px;
        border: 1px solid transparent;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 100ms ease, color 100ms ease, border-color 100ms ease;
    }

    ${k} .dock-tab:hover {
        background: var(--ws-hover, var(--rowHover));
        color: var(--textPrimary);
    }

    ${k} .dock-tab[data-active="true"] {
        background: var(--ws-active, var(--rowActive));
        border-color: var(--playground-border, var(--borderColor));
        color: var(--textPrimary);
        font-weight: 600;
    }

    ${k} .dock-body {
        padding: 12px 14px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        max-height: 55vh;
        overflow-y: auto;
        overscroll-behavior: contain;
        box-sizing: border-box;
    }

    ${k} .dock-prompt-text {
        font-size: 13.5px;
        line-height: 1.45;
        color: var(--textPrimary);
        margin: 0;
        overflow-wrap: anywhere;
    }

    ${k} .dock-subtext {
        font-size: 12px;
        line-height: 1.45;
        color: var(--textSecondary);
        margin: 0;
        overflow-wrap: anywhere;
    }

    ${k} .dock-code-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        align-self: flex-start;
        padding: 4px 10px;
        border-radius: 6px;
        border: 1px solid var(--playground-border, var(--borderColor));
        background: var(--playground-surface-raised, var(--dialogToolbar));
        font-family: var(--monospace);
        font-size: 12px;
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    ${k} .dock-options {
        display: flex;
        flex-direction: column;
        gap: 3px;
    }

    ${k} .dock-option {
        width: 100%;
        padding: 8px 10px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--textPrimary);
        display: flex;
        align-items: flex-start;
        gap: 10px;
        text-align: left;
        font: inherit;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 100ms ease;
    }

    ${k} .dock-option:hover,
    ${k} .dock-option[data-cursor="true"] {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .dock-option:disabled {
        opacity: 0.5;
        cursor: not-allowed;
    }

    ${k} .dock-option-index {
        flex: none;
        min-width: 18px;
        height: 18px;
        margin-top: 1px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 11px;
        padding: 0 4px;
        box-sizing: border-box;
    }

    ${k} .dock-option-body {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .dock-option-label {
        font-size: 13px;
        font-weight: 500;
        color: var(--textPrimary);
        line-height: 1.35;
        overflow-wrap: anywhere;
    }

    ${k} .dock-option-desc {
        font-size: 12px;
        color: var(--textSecondary);
        line-height: 1.35;
        overflow-wrap: anywhere;
    }

    ${k} .dock-option-mark {
        flex: none;
        width: 18px;
        height: 18px;
        margin-top: 1px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--primaryMain);
    }

    ${k} .dock-checkbox {
        width: 15px;
        height: 15px;
        border-radius: 4px;
        border: 1.5px solid var(--borderColorHover, var(--borderColor));
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        background: transparent;
        color: var(--primaryContrast, white);
    }

    ${k} .dock-checkbox[data-checked="true"] {
        border-color: var(--primaryMain);
        background: var(--primaryMain);
    }

    ${k} .dock-custom-input-wrap {
        padding: 4px 10px 6px 38px;
        display: flex;
        align-items: center;
        gap: 8px;
    }

    ${k} .dock-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 14px;
        border-top: 1px solid var(--playground-border, var(--borderColor));
        flex: none;
        flex-wrap: wrap;
    }

    ${k} .dock-hints {
        display: flex;
        align-items: center;
        gap: 10px;
        flex-wrap: wrap;
        font-size: 11px;
        color: var(--textSecondary);
    }

    ${k} .dock-hint-item {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        white-space: nowrap;
    }

    ${k} .dock-hint-item .${ShortcutClass} {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 10px;
        height: 16px;
        padding: 0 4px;
    }

    ${k} .dock-actions {
        display: flex;
        align-items: center;
        gap: 8px;
        margin-left: auto;
    }

    ${k} .dock-confirm-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }

    ${k} .dock-confirm-row {
        width: 100%;
        padding: 8px 10px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: var(--textPrimary);
        display: flex;
        align-items: flex-start;
        gap: 10px;
        text-align: left;
        font: inherit;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 100ms ease;
    }

    ${k} .dock-confirm-row:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .dock-confirm-question {
        font-size: 12px;
        color: var(--textSecondary);
        line-height: 1.35;
    }

    ${k} .dock-confirm-answer {
        font-size: 13px;
        font-weight: 500;
        color: var(--textPrimary);
        line-height: 1.35;
        overflow-wrap: anywhere;
    }

    ${k} .dock-confirm-unanswered {
        font-size: 12.5px;
        color: var(--textSecondary);
        font-style: italic;
    }
`);

interface DockChoice {
    key: string;
    label: string;
    description?: string;
    selected?: boolean;
    disabled?: boolean;
    isCustom?: boolean;
    onSelect: () => void;
}

export function PlaygroundPromptDock({
    client,
    workspace,
    workbenches,
    approval,
    onTier1InternetDecision,
    onBackToMain,
    onWorkbenchLaunch,
    onWorkbenchClose,
}: {
    client: PlaygroundClient;
    workspace: PlaygroundWorkspaceStatus;
    workbenches: PlaygroundWorkbench[];
    approval: PlaygroundPendingApproval;
    onTier1InternetDecision?: (granted: boolean) => void;
    onBackToMain?: () => void;
    onWorkbenchLaunch?: (jobId: string, folderPath: string, workbenchId: string) => void;
    onWorkbenchClose?: () => void;
}): React.ReactNode {
    const keyboard = usePlaygroundKeyboard();
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const customInputRef = React.useRef<HTMLInputElement | null>(null);

    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [cursorIdx, setCursorIdx] = React.useState(0);

    const [folderPath, setFolderPath] = React.useState(approval.suggestedPath);
    const folderPicker = useWorkspaceFolderPicker(workspace.providerId, setFolderPath);
    const [initScriptDraft, setInitScriptDraft] = React.useState(approval.suggestedInitScript);
    const [editingInitScript, setEditingInitScript] = React.useState(false);

    const questions = approval.questions ?? [];
    const [activeQuestionIdx, setActiveQuestionIdx] = React.useState(0);
    const [selectedByQuestion, setSelectedByQuestion] = React.useState<string[][]>(() => questions.map(() => []));
    const [customByQuestion, setCustomByQuestion] = React.useState<string[]>(() => questions.map(() => ""));
    const [editingCustom, setEditingCustom] = React.useState(false);

    const promptIdentity = `${approval.kind}:${approval.toolCallId}:${approval.threadId}:${approval.url}`;

    React.useEffect(() => {
        setBusy(false);
        setError("");
        setFolderPath(approval.suggestedPath);
        setInitScriptDraft(approval.suggestedInitScript);
        setEditingInitScript(false);
        setActiveQuestionIdx(0);
        setSelectedByQuestion((approval.questions ?? []).map(() => []));
        setCustomByQuestion((approval.questions ?? []).map(() => ""));
        setEditingCustom(false);
        if (approval.kind === "extend_time") {
            const suggestedH = Math.max(1, Math.round((approval.suggestedExtendMinutes || 60) / 60));
            const durations = [1, 2, 4, 8];
            const nearestIdx = durations.reduce((best, h, idx) =>
                Math.abs(h - suggestedH) < Math.abs(durations[best] - suggestedH) ? idx : best, 0);
            setCursorIdx(nearestIdx);
        } else {
            setCursorIdx(0);
        }
    }, [promptIdentity, approval.suggestedPath, approval.suggestedExtendMinutes, approval.suggestedInitScript, approval.kind, approval.questions]);

    const focusDock = React.useCallback(() => {
        if (isModalOpen()) return;
        window.requestAnimationFrame(() => {
            dockRef.current?.focus({preventScroll: true});
        });
    }, []);

    React.useEffect(() => {
        focusDock();
    }, [promptIdentity, focusDock]);

    usePlaygroundShortcutAction("focusComposer", focusDock);

    const sendDecision = React.useCallback((payload: Omit<PlaygroundApprovalDecisionPayload, "threadId" | "toolCallId" | "kind">) => {
        if (approval.kind === "internet" && onTier1InternetDecision && approval.toolCallId === "") {
            onTier1InternetDecision(payload.approved);
            return;
        }
        client.respondApproval({
            threadId: approval.threadId,
            toolCallId: approval.toolCallId,
            kind: approval.kind,
            ...payload,
        });
    }, [approval.kind, approval.threadId, approval.toolCallId, client, onTier1InternetDecision]);

    const isTestPrompt = approval.toolCallId.startsWith("test-prompt-");

    const handleMount = React.useCallback(async (targetPath: string) => {
        if (!targetPath || busy) return;
        if (isTestPrompt) {
            sendDecision({approved: true, folderPath: targetPath, mountPath: `/work/${targetPath}`});
            return;
        }
        if (!workspace.jobId) return;
        setBusy(true);
        setError("");
        try {
            const attached = await callAPI(JobsApi.attachResource({
                jobId: workspace.jobId,
                resource: {type: "file", path: targetPath, readOnly: false},
            }));
            const mountPath = attached && attached.type === "file" ? (attached.mountPath ?? "") : "";
            client.refreshWorkspace(approval.threadId);
            sendDecision({
                approved: true,
                folderPath: targetPath,
                mountPath,
            });
        } catch (err) {
            setError(errorMessageOrDefault(err, "Could not mount folder."));
        } finally {
            setBusy(false);
        }
    }, [approval.threadId, busy, client, isTestPrompt, sendDecision, workspace.jobId]);

    const handleExtend = React.useCallback(async (hours: number) => {
        if (busy) return;
        if (isTestPrompt) {
            sendDecision({approved: true, extendedByMins: hours * 60});
            return;
        }
        if (!workspace.jobId) return;
        setBusy(true);
        setError("");
        try {
            await callAPI(JobsApi.extend(bulkRequestOf({
                jobId: workspace.jobId,
                requestedTime: {hours, minutes: 0, seconds: 0},
            })));
            client.refreshWorkspace(approval.threadId);
            sendDecision({
                approved: true,
                extendedByMins: hours * 60,
            });
        } catch (err) {
            setError(errorMessageOrDefault(err, "Could not extend job time."));
        } finally {
            setBusy(false);
        }
    }, [approval.threadId, busy, client, isTestPrompt, sendDecision, workspace.jobId]);

    const targetWorkbenchId = approval.workbenchId || workspace.workbenchId;
    const targetWorkbench = workbenches.find(wb => wb.id === targetWorkbenchId);

    const handleSaveInitScript = React.useCallback(async () => {
        if (busy) return;
        if (isTestPrompt) {
            sendDecision({approved: true, initScript: initScriptDraft});
            return;
        }
        if (!targetWorkbenchId) {
            setError("Could not find the workbench to update.");
            return;
        }
        setBusy(true);
        setError("");
        try {
            const saved = await client.rpcUpdateWorkbenchInitScript(targetWorkbenchId, initScriptDraft);
            const savedPath = saved.initScriptPath || "";
            const savedScript = saved.initScript || initScriptDraft;

            if (approval.restartWorkbench) {
                if (!targetWorkbench) {
                    throw new Error("The workbench configuration could not be loaded for restart.");
                }
                const updatedWorkbench: PlaygroundWorkbench = {
                    ...targetWorkbench,
                    initScriptPath: savedPath,
                };
                const launched = await launchWorkbenchJob(updatedWorkbench, {forceInitScript: savedPath !== ""});
                sendDecision({
                    approved: true,
                    workbenchId: targetWorkbenchId,
                    jobId: launched.jobId,
                    providerId: updatedWorkbench.providerId || workspace.providerId,
                    folderPath: launched.folderPath,
                    initScript: savedScript,
                    initScriptPath: savedPath,
                });
            } else {
                sendDecision({
                    approved: true,
                    workbenchId: targetWorkbenchId,
                    initScript: savedScript,
                    initScriptPath: savedPath,
                });
            }
        } catch (err) {
            setError(errorMessageOrDefault(err, approval.restartWorkbench ? "Could not update and restart the workbench." : "Could not save the initialization script."));
        } finally {
            setBusy(false);
        }
    }, [approval.restartWorkbench, busy, client, initScriptDraft, isTestPrompt, sendDecision, targetWorkbench, targetWorkbenchId, workspace.providerId]);

    const buildAnswersForQuestion = (qIdx: number, selState: string[][], customState: string[]): string[] => {
        const picked = selState[qIdx] ?? [];
        const customText = (customState[qIdx] ?? "").trim();
        if (!customText) return picked;
        if (picked.includes(customText)) return picked;
        return [...picked, customText];
    };

    const submitQuestions = (selState: string[][] = selectedByQuestion, customState: string[] = customByQuestion) => {
        const answers: PlaygroundQuestionAnswer[] = questions.map((q, idx) => ({
            question: q.question,
            answers: buildAnswersForQuestion(idx, selState, customState),
        }));
        sendDecision({approved: true, answers});
    };

    const isQuestionAnswered = (qIdx: number, selState: string[][] = selectedByQuestion, customState: string[] = customByQuestion) =>
        buildAnswersForQuestion(qIdx, selState, customState).length > 0;

    const totalQuestionTabs = questions.length > 0 ? questions.length + 1 : 0;
    const isConfirmStep = approval.kind === "question" && questions.length > 0 && activeQuestionIdx === questions.length;

    const advanceQuestionStep = (fromIdx: number) => {
        const nextIdx = Math.min(questions.length, fromIdx + 1);
        setActiveQuestionIdx(nextIdx);
        setCursorIdx(0);
        setEditingCustom(false);
        window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
    };

    const switchQuestionTab = (nextIdx: number) => {
        if (totalQuestionTabs === 0) return;
        const wrapped = ((nextIdx % totalQuestionTabs) + totalQuestionTabs) % totalQuestionTabs;
        setActiveQuestionIdx(wrapped);
        setCursorIdx(0);
        setEditingCustom(false);
        window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
    };

    let headerIcon: IconName = "heroQuestionMarkCircle";
    let headerTitle = approval.title;
    let choices: DockChoice[] = [];
    let onPrimarySubmit: (() => void) | undefined;
    let primaryLabel = "";
    let onDismiss: () => void = () => sendDecision({approved: false});
    let dismissLabel = "Decline";
    let isMultiSelect = false;

    if (approval.kind === "question") {
        const q = isConfirmStep ? undefined : questions[Math.min(activeQuestionIdx, Math.max(0, questions.length - 1))];
        headerIcon = "heroQuestionMarkCircle";
        headerTitle = isConfirmStep
            ? "Confirm answers"
            : questions.length > 1
                ? `${q?.header || "Question"} (${activeQuestionIdx + 1}/${questions.length})`
                : (q?.header || approval.title || "Question");
        dismissLabel = "Dismiss";
        isMultiSelect = Boolean(q?.multiple);

        if (q) {
            const currentSelected = selectedByQuestion[activeQuestionIdx] ?? [];
            const currentCustom = customByQuestion[activeQuestionIdx] ?? "";

            choices = q.options.map((opt, optIdx) => ({
                key: `opt-${optIdx}`,
                label: opt.label,
                description: opt.description,
                selected: currentSelected.includes(opt.label),
                onSelect: () => {
                    if (q.multiple) {
                        setSelectedByQuestion(prev => prev.map((list, idx) => {
                            if (idx !== activeQuestionIdx) return list;
                            return list.includes(opt.label)
                                ? list.filter(item => item !== opt.label)
                                : [...list, opt.label];
                        }));
                    } else {
                        const nextSelected = selectedByQuestion.map((list, idx) => idx === activeQuestionIdx ? [opt.label] : list);
                        const nextCustom = customByQuestion.map((val, idx) => idx === activeQuestionIdx ? "" : val);
                        setSelectedByQuestion(nextSelected);
                        setCustomByQuestion(nextCustom);
                        setEditingCustom(false);
                        advanceQuestionStep(activeQuestionIdx);
                    }
                },
            }));

            if (q.custom) {
                choices.push({
                    key: "custom",
                    label: currentCustom.trim() ? currentCustom : "Type your own answer",
                    description: currentCustom.trim() ? "Custom answer" : undefined,
                    selected: currentCustom.trim() !== "",
                    isCustom: true,
                    onSelect: () => {
                        setEditingCustom(true);
                        window.requestAnimationFrame(() => customInputRef.current?.focus());
                    },
                });
            }
        }

        primaryLabel = questions.length > 1 ? "Submit answers" : "Submit";
        onPrimarySubmit = () => submitQuestions();
    } else if (approval.kind === "expose_port") {
        const exposeWorkbenchId = approval.workbenchId || workspace.workbenchId;
        const portLabel = approval.exposePortName || (approval.exposePort > 0 ? `port-${approval.exposePort}` : "port");
        headerIcon = "heroGlobeEuropeAfrica";
        headerTitle = approval.title || `Expose port ${approval.exposePort} (${portLabel})?`;
        onDismiss = () => sendDecision({approved: false, workbenchId: exposeWorkbenchId});
        onPrimarySubmit = () => sendDecision({approved: true, workbenchId: exposeWorkbenchId});
        primaryLabel = "Allow once";
        choices = [
            {
                key: "allow-once",
                label: "Allow once",
                description: "Create a private UCloud-authenticated web link to this port",
                onSelect: () => sendDecision({approved: true, workbenchId: exposeWorkbenchId}),
            },
            ...(exposeWorkbenchId ? [{
                key: "always-allow",
                label: "Always allow in this workbench",
                description: "Skip future port exposure confirmations for this workbench",
                onSelect: () => sendDecision({approved: true, alwaysAllow: true, workbenchId: exposeWorkbenchId}),
            }] : []),
            {
                key: "decline",
                label: "Decline",
                description: "Do not expose this port",
                onSelect: () => sendDecision({approved: false, workbenchId: exposeWorkbenchId}),
            },
        ];
    } else if (approval.kind === "extend_time") {
        headerIcon = "heroClock";
        headerTitle = approval.title || "Extend job time?";
        const durations = [1, 2, 4, 8];
        const activeHours = cursorIdx < durations.length ? durations[cursorIdx] : durations[0];
        onPrimarySubmit = () => void handleExtend(activeHours);
        primaryLabel = busy ? "Extending…" : `Extend by ${activeHours}h`;
        choices = [
            ...durations.map(h => ({
                key: `extend-${h}`,
                label: `Extend by ${h} hour${h === 1 ? "" : "s"}`,
                disabled: busy,
                onSelect: () => void handleExtend(h),
            })),
            {
                key: "decline",
                label: "Decline",
                disabled: busy,
                onSelect: () => sendDecision({approved: false}),
            },
        ];
    } else if (approval.kind === "folder_mount") {
        headerIcon = "heroFolderPlus";
        headerTitle = approval.title || "Mount folder into the job?";
        onPrimarySubmit = folderPath ? () => void handleMount(folderPath) : folderPicker.open;
        primaryLabel = folderPath ? (busy ? "Mounting…" : "Mount folder") : "Choose folder";
        choices = [
            ...(folderPath ? [{
                key: "mount",
                label: busy ? "Mounting…" : "Mount selected folder",
                description: folderPath,
                disabled: busy,
                onSelect: () => void handleMount(folderPath),
            }] : []),
            {
                key: "choose",
                label: folderPath ? "Choose a different folder…" : "Choose folder…",
                description: approval.folderHint ? `Requested: ${approval.folderHint}` : undefined,
                disabled: busy,
                onSelect: folderPicker.open,
            },
            {
                key: "decline",
                label: "Decline",
                disabled: busy,
                onSelect: () => sendDecision({approved: false}),
            },
        ];
    } else if (approval.kind === "init_script_update") {
        headerIcon = "heroCommandLine";
        headerTitle = approval.title || (approval.restartWorkbench ? "Update initialization script and restart workbench?" : "Update workbench initialization script?");
        onPrimarySubmit = () => void handleSaveInitScript();
        primaryLabel = busy
            ? (approval.restartWorkbench ? "Restarting…" : "Saving…")
            : (approval.restartWorkbench ? "Save and restart workbench" : "Save init script");
    } else {
        const internetWorkbenchId = approval.workbenchId || (approval.toolCallId !== "" ? workspace.workbenchId : "");
        headerIcon = "heroGlobeEuropeAfrica";
        headerTitle = approval.title || (internetWorkbenchId ? "Enable internet access for this workbench?" : "Allow internet access?");
        dismissLabel = "Don't allow";
        onDismiss = () => sendDecision({approved: false, workbenchId: internetWorkbenchId});
        onPrimarySubmit = () => sendDecision({approved: true, workbenchId: internetWorkbenchId});
        primaryLabel = internetWorkbenchId ? "Enable internet" : "Allow";
        choices = [
            {
                key: "allow",
                label: internetWorkbenchId ? "Enable internet access" : "Allow",
                description: internetWorkbenchId
                    ? "Opens outbound internet on the running workbench without restarting"
                    : (approval.url ? `Allow fetching ${approval.url}` : "Allow internet access for this conversation"),
                onSelect: () => sendDecision({approved: true, workbenchId: internetWorkbenchId}),
            },
            {
                key: "deny",
                label: internetWorkbenchId ? "Keep disabled" : "Don't allow",
                description: internetWorkbenchId
                    ? "The assistant will not ask again; you can enable it later in workbench settings"
                    : "Block external network access",
                onSelect: () => sendDecision({approved: false, workbenchId: internetWorkbenchId}),
            },
        ];
    }

    if (approval.kind === "workbench") {
        const flowWorkbench = onWorkbenchLaunch
            ? workbenches.find(item => item.id === approval.workbenchId)
            : undefined;
        return <WorkbenchCreationFlow
            key={`${promptIdentity}:${approval.workbenchId}`}
            client={client}
            threadId={approval.threadId}
            providerId={workspace.providerId}
            title={approval.title || "Create a workbench?"}
            initialFolder={flowWorkbench?.folderPath ?? ""}
            startBlank={Boolean(onWorkbenchLaunch) && !flowWorkbench}
            suggestedName={approval.suggestedName}
            suggestedFolderName={approval.suggestedFolderName}
            suggestedDurationMinutes={approval.suggestedDurationMinutes || 60}
            suggestedMinCpu={approval.minCpu || 1}
            suggestedMinMemoryGb={approval.minMemoryGb || 2}
            suggestedInitScript={approval.suggestedInitScript}
            workbench={flowWorkbench}
            onLaunch={onWorkbenchLaunch ?? ((jobId, folderPath, workbenchId) => {
                sendDecision({
                    approved: true,
                    workbenchId,
                    jobId,
                    providerId: workspace.providerId,
                    folderPath,
                });
            })}
            onSaved={onWorkbenchClose}
            onDismiss={onWorkbenchClose ?? (() => {
                if (isTestPrompt) {
                    sendDecision({approved: false});
                } else {
                    client.stopThread(approval.threadId);
                }
            })}
            dismissLabel={onWorkbenchClose ? "Cancel" : "Reject"}
            onBackToMain={onBackToMain}
        />;
    }

    const clampedCursor = choices.length > 0 ? Math.max(0, Math.min(choices.length - 1, cursorIdx)) : 0;

    const handleDockKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (busy) return;

        if (ev.key === "Enter" && playgroundIsPrimaryAltChord(ev.nativeEvent) && onPrimarySubmit) {
            ev.preventDefault();
            ev.stopPropagation();
            onPrimarySubmit();
            return;
        }

        const inEditable = playgroundIsEditableElement(ev.target);

        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            if (editingCustom) {
                setEditingCustom(false);
                window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
                return;
            }
            if (editingInitScript) {
                setEditingInitScript(false);
                window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
                return;
            }
            onDismiss();
            return;
        }

        if (inEditable) return;

        if (approval.kind === "question" && totalQuestionTabs > 1) {
            if (ev.key === "Tab" && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
                ev.preventDefault();
                ev.stopPropagation();
                switchQuestionTab(activeQuestionIdx + (ev.shiftKey ? -1 : 1));
                return;
            }
            if ((ev.key === "ArrowLeft" || ev.key === "h" || ev.key === "ArrowRight" || ev.key === "l") && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
                ev.preventDefault();
                ev.stopPropagation();
                switchQuestionTab(activeQuestionIdx + (ev.key === "ArrowRight" || ev.key === "l" ? 1 : -1));
                return;
            }
        }

        if (isConfirmStep) {
            if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
            if (ev.key === "Enter" && !ev.shiftKey) {
                ev.preventDefault();
                ev.stopPropagation();
                submitQuestions();
                return;
            }
            if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
                const jumpIdx = Number(ev.key) - 1;
                if (jumpIdx >= 0 && jumpIdx < questions.length) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    switchQuestionTab(jumpIdx);
                }
            }
            return;
        }

        if (choices.length === 0 || ev.ctrlKey || ev.metaKey || ev.altKey) return;

        if (ev.key === "ArrowDown" || ev.key === "j") {
            ev.preventDefault();
            ev.stopPropagation();
            setCursorIdx(i => (i + 1) % choices.length);
            return;
        }
        if (ev.key === "ArrowUp" || ev.key === "k") {
            ev.preventDefault();
            ev.stopPropagation();
            setCursorIdx(i => (i - 1 + choices.length) % choices.length);
            return;
        }
        if (ev.key === "Home" || ev.key === "g") {
            ev.preventDefault();
            ev.stopPropagation();
            setCursorIdx(0);
            return;
        }
        if (ev.key === "End" || ev.key === "G") {
            ev.preventDefault();
            ev.stopPropagation();
            setCursorIdx(choices.length - 1);
            return;
        }

        if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
            const pickIdx = Number(ev.key) - 1;
            if (pickIdx >= 0 && pickIdx < choices.length && !choices[pickIdx].disabled) {
                ev.preventDefault();
                ev.stopPropagation();
                setCursorIdx(pickIdx);
                choices[pickIdx].onSelect();
            }
            return;
        }

        if (ev.key === " ") {
            const choice = choices[clampedCursor];
            if (choice && !choice.disabled) {
                ev.preventDefault();
                ev.stopPropagation();
                choice.onSelect();
            }
            return;
        }

        if (ev.key === "Enter" && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            if (approval.kind === "question" && isMultiSelect) {
                const choice = choices[clampedCursor];
                if (choice?.isCustom) {
                    choice.onSelect();
                    return;
                }
                if (isQuestionAnswered(activeQuestionIdx)) {
                    advanceQuestionStep(activeQuestionIdx);
                } else if (choice && !choice.disabled) {
                    choice.onSelect();
                }
                return;
            }
            const choice = choices[clampedCursor];
            if (choice && !choice.disabled) {
                choice.onSelect();
            }
        }
    };

    const currentQuestion = approval.kind === "question" && !isConfirmStep
        ? questions[Math.min(activeQuestionIdx, Math.max(0, questions.length - 1))]
        : undefined;
    const diffLines = approval.kind === "init_script_update"
        ? computeInitScriptDiff(approval.currentInitScript, initScriptDraft)
        : [];
    const portLabel = approval.exposePortName || (approval.exposePort > 0 ? `port-${approval.exposePort}` : "port");

    return <div
        ref={dockRef}
        tabIndex={-1}
        className={PlaygroundPromptDockClass}
        data-playground-zone="composer"
        data-playground-approval-card="true"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
        onKeyDown={handleDockKeyDown}
    >
        <div className="dock-header">
            <div className="dock-header-left">
                <Icon name={headerIcon} size={16} color="textSecondary"/>
                <span className="dock-title">{headerTitle}</span>
            </div>
            <div className="dock-header-right">
                {approval.kind === "init_script_update" ? (
                    <Button
                        type="button"
                        color="secondaryMain"
                        height="26px"
                        disabled={busy}
                        onClick={() => setEditingInitScript(prev => !prev)}
                    >
                        {editingInitScript ? "Show diff" : "Edit script"}
                    </Button>
                ) : null}
                {onBackToMain ? (
                    <Button type="button" color="secondaryMain" height="26px" onClick={onBackToMain}>
                        Back to main chat
                    </Button>
                ) : null}
                <PlaygroundShortcutHint action="focusComposer"/>
            </div>
        </div>

        {approval.kind === "question" && questions.length > 0 ? (
            <div className="dock-tabs" role="tablist">
                {questions.map((q, idx) => {
                    const answered = isQuestionAnswered(idx);
                    return <button
                        key={`${q.header}-${idx}`}
                        type="button"
                        role="tab"
                        aria-selected={idx === activeQuestionIdx}
                        className="dock-tab"
                        data-active={idx === activeQuestionIdx ? "true" : undefined}
                        onClick={() => switchQuestionTab(idx)}
                    >
                        {answered ? <Icon name="heroCheck" size={12} color="successMain"/> : null}
                        <span>{q.header || `Q${idx + 1}`}</span>
                    </button>;
                })}
                <button
                    type="button"
                    role="tab"
                    aria-selected={isConfirmStep}
                    className="dock-tab"
                    data-active={isConfirmStep ? "true" : undefined}
                    onClick={() => switchQuestionTab(questions.length)}
                >
                    <span>Confirm</span>
                </button>
            </div>
        ) : null}

        <div className="dock-body">
            {isConfirmStep ? (
                <div className="dock-confirm-list">
                    <p className="dock-subtext">Review your answers before sending. Click any row or press its number to edit.</p>
                    {questions.map((q, idx) => {
                        const vals = buildAnswersForQuestion(idx, selectedByQuestion, customByQuestion);
                        return <button
                            key={`${q.header}-${idx}`}
                            type="button"
                            className="dock-confirm-row"
                            onClick={() => switchQuestionTab(idx)}
                        >
                            <span className={`${ShortcutClass} dock-option-index`}>{idx + 1}</span>
                            <span className="dock-option-body">
                                <span className="dock-confirm-question">{q.header || `Question ${idx + 1}`}: {q.question}</span>
                                {vals.length > 0 ? (
                                    <span className="dock-confirm-answer">{vals.join(", ")}</span>
                                ) : (
                                    <span className="dock-confirm-unanswered">Unanswered</span>
                                )}
                            </span>
                        </button>;
                    })}
                </div>
            ) : approval.kind === "question" && currentQuestion ? (
                <>
                    <p className="dock-prompt-text">{currentQuestion.question}</p>
                    {currentQuestion.multiple ? <p className="dock-subtext">Select one or more options, then press Enter to continue.</p> : null}
                </>
            ) : approval.reason ? (
                <p className="dock-prompt-text">{approval.reason}</p>
            ) : approval.kind === "internet" && approval.url ? (
                <p className="dock-subtext">
                    The assistant wants to access <code>{approval.url}</code> to answer your question.
                </p>
            ) : null}

            {approval.kind === "expose_port" ? (
                <div className="dock-code-pill">
                    <span>{portLabel}</span>
                    <span style={{color: "var(--textSecondary)"}}>
                        {approval.exposePortTls ? "https" : "http"}://0.0.0.0:{approval.exposePort}{approval.exposePortPath || ""}
                    </span>
                </div>
            ) : null}

            {approval.kind === "folder_mount" && folderPath ? (
                <div>
                    <FolderPickerChip path={folderPath} onRemove={() => setFolderPath("")}/>
                </div>
            ) : null}

            {isConfirmStep ? null : approval.kind === "init_script_update" ? (
                editingInitScript ? (
                    <TextArea
                        value={initScriptDraft}
                        rows={10}
                        placeholder={"#!/usr/bin/env bash\nset -euo pipefail\n"}
                        onChange={e => setInitScriptDraft(e.target.value)}
                        style={{fontFamily: "var(--monospace)", fontSize: 12, minHeight: 150}}
                    />
                ) : (
                    <pre style={{
                        margin: 0,
                        padding: "10px 12px",
                        borderRadius: 8,
                        border: "1px solid var(--playground-border, var(--borderColor))",
                        background: "var(--playground-surface-raised, var(--dialogToolbar))",
                        fontFamily: "var(--monospace)",
                        fontSize: 12,
                        lineHeight: 1.45,
                        maxHeight: 280,
                        overflow: "auto",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                    }}>
                        {diffLines.length === 0 ? (
                            <span style={{color: "var(--textSecondary)"}}>(empty)</span>
                        ) : diffLines.map((line, idx) => (
                            <div
                                key={idx}
                                style={{
                                    background: line.kind === "add"
                                        ? "rgba(34, 197, 94, 0.14)"
                                        : line.kind === "remove"
                                            ? "rgba(239, 68, 68, 0.14)"
                                            : "transparent",
                                    color: line.kind === "add"
                                        ? "var(--successMain)"
                                        : line.kind === "remove"
                                            ? "var(--errorMain)"
                                            : "var(--textPrimary)",
                                    padding: "0 4px",
                                    borderRadius: 2,
                                }}
                            >
                                {line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  "}
                                {line.text}
                            </div>
                        ))}
                    </pre>
                )
            ) : (
                <div className="dock-options">
                    {choices.map((choice, idx) => (
                        <React.Fragment key={choice.key}>
                            <button
                                type="button"
                                className="dock-option"
                                data-cursor={idx === clampedCursor ? "true" : undefined}
                                disabled={choice.disabled}
                                onMouseEnter={() => setCursorIdx(idx)}
                                onClick={() => {
                                    setCursorIdx(idx);
                                    choice.onSelect();
                                }}
                            >
                                <span className={`${ShortcutClass} dock-option-index`}>{idx + 1}</span>
                                {approval.kind === "question" && isMultiSelect && !choice.isCustom ? (
                                    <span className="dock-option-mark">
                                        <span className="dock-checkbox" data-checked={choice.selected ? "true" : undefined}>
                                            {choice.selected ? <Icon name="heroCheck" size={11}/> : null}
                                        </span>
                                    </span>
                                ) : null}
                                <span className="dock-option-body">
                                    <span className="dock-option-label">{choice.label}</span>
                                    {choice.description ? <span className="dock-option-desc">{choice.description}</span> : null}
                                </span>
                                {choice.selected && (!isMultiSelect || choice.isCustom) ? (
                                    <span className="dock-option-mark">
                                        <Icon name="heroCheck" size={14} color="successMain"/>
                                    </span>
                                ) : null}
                            </button>
                            {choice.isCustom && editingCustom ? (
                                <div className="dock-custom-input-wrap">
                                    <Input
                                        inputRef={customInputRef}
                                        autoFocus
                                        value={customByQuestion[activeQuestionIdx] ?? ""}
                                        placeholder="Type your answer..."
                                        onChange={e => {
                                            const nextVal = e.target.value;
                                            setCustomByQuestion(prev => prev.map((v, i) => i === activeQuestionIdx ? nextVal : v));
                                            if (!isMultiSelect && nextVal.trim() !== "") {
                                                setSelectedByQuestion(prev => prev.map((list, i) => i === activeQuestionIdx ? [] : list));
                                            }
                                        }}
                                        onKeyDown={e => {
                                            if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                const nextVal = (customByQuestion[activeQuestionIdx] ?? "").trim();
                                                if (!nextVal) {
                                                    setEditingCustom(false);
                                                    window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
                                                    return;
                                                }
                                                const nextCustom = customByQuestion.map((v, i) => i === activeQuestionIdx ? nextVal : v);
                                                const nextSelected = isMultiSelect
                                                    ? selectedByQuestion
                                                    : selectedByQuestion.map((list, i) => i === activeQuestionIdx ? [] : list);
                                                setCustomByQuestion(nextCustom);
                                                setSelectedByQuestion(nextSelected);
                                                setEditingCustom(false);
                                                advanceQuestionStep(activeQuestionIdx);
                                            }
                                        }}
                                        style={{flex: 1, height: 32, fontSize: 13}}
                                    />
                                </div>
                            ) : null}
                        </React.Fragment>
                    ))}
                </div>
            )}

            {error ? <Text fontSize={12.5} color="errorMain">{error}</Text> : null}
        </div>

        <div className="dock-footer">
                <div className="dock-hints" aria-hidden="true">
                    {isConfirmStep ? (
                        <>
                            <span className="dock-hint-item"><span className={ShortcutClass}>Enter</span><span>Submit</span></span>
                            <span className="dock-hint-item"><span className={ShortcutClass}>← → h l</span><span>Edit</span></span>
                        </>
                    ) : choices.length > 0 ? (
                        <>
                            <span className="dock-hint-item"><span className={ShortcutClass}>↑ ↓ j k</span><span>Navigate</span></span>
                            {isMultiSelect ? (
                                <span className="dock-hint-item"><span className={ShortcutClass}>Space</span><span>Toggle</span></span>
                            ) : null}
                            <span className="dock-hint-item"><span className={ShortcutClass}>Enter</span><span>{isMultiSelect ? "Continue" : "Select"}</span></span>
                        </>
                    ) : null}
                    {approval.kind === "question" && !isConfirmStep ? (
                        <span className="dock-hint-item"><span className={ShortcutClass}>← → h l</span><span>Switch tab</span></span>
                    ) : null}
                    <span className="dock-hint-item"><span className={ShortcutClass}>Esc</span><span>{dismissLabel}</span></span>
                </div>
                <div className="dock-actions">
                    <Button type="button" color="secondaryMain" height="30px" disabled={busy} onClick={onDismiss}>
                        {dismissLabel}
                    </Button>
                    {primaryLabel ? (
                        <Button type="button" height="30px" disabled={busy} onClick={onPrimarySubmit}>
                            {busy ? <UcxSpinner size={14} color="white" margin="0 6px 0 0"/> : null}
                            {primaryLabel}
                            {!busy ? <SubmitShortcut/> : null}
                        </Button>
                    ) : null}
                </div>
        </div>

        {approval.kind === "folder_mount" ? folderPicker.node : null}
    </div>;
}

export function WorkspaceFilePart({
    fileName,
    url,
    workspacePath,
    workspaceContainerPath,
}: {
    fileName: string;
    url: string;
    workspacePath: string;
    workspaceContainerPath: string;
}): React.ReactNode {
    const parentPath = workspacePath.includes("/") ? workspacePath.slice(0, workspacePath.lastIndexOf("/")) || "/" : "/";
    return <div style={{
        marginTop: 10,
        border: "1px solid var(--playground-border, var(--borderColor))",
        borderRadius: 10,
        padding: 12,
        background: "var(--playground-surface, var(--backgroundDefault))",
        display: "flex",
        flexDirection: "column",
        gap: 8,
        maxWidth: 520,
    }}>
        {url ? (
            <img
                src={url}
                alt={fileName}
                style={{maxWidth: "100%", maxHeight: 360, objectFit: "contain", borderRadius: 6}}
            />
        ) : null}
        <div style={{display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8}}>
            <div style={{minWidth: 0}}>
                <div style={{fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
                    {fileName || workspaceContainerPath}
                </div>
                {workspaceContainerPath ? (
                    <div style={{fontSize: 11, color: "var(--textSecondary)", fontFamily: "monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
                        {workspaceContainerPath}
                    </div>
                ) : null}
            </div>
            {workspacePath ? <Link to={AppRoutes.files.path(parentPath)}>Open in Files</Link> : null}
        </div>
    </div>;
}

export function WorkspaceInterfacePart({
    jobId,
    name,
    port,
    tls,
    path,
}: {
    jobId: string;
    name: string;
    port: number;
    tls?: boolean;
    path?: string;
}): React.ReactNode {
    const [opening, setOpening] = React.useState(false);
    const label = name || (port > 0 ? `port-${port}` : "Interface");
    const handleOpen = async () => {
        if (!jobId || !label || opening) return;
        setOpening(true);
        try {
            await openJobInterface(jobId, label, path);
        } finally {
            setOpening(false);
        }
    };
    return <div
        style={{
            margin: "6px 0",
            border: "1px solid var(--playground-border, var(--borderColor))",
            borderRadius: 10,
            padding: "8px 12px",
            background: "var(--playground-surface, var(--backgroundDefault))",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            maxWidth: 520,
        }}
    >
        <div style={{display: "flex", alignItems: "center", gap: 8, minWidth: 0}}>
            <Icon name="heroGlobeEuropeAfrica" size={16} color="textSecondary"/>
            <span style={{fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
                {label}{path || ""} (serving :{port})
            </span>
        </div>
        <Button
            type="button"
            height="28px"
            disabled={opening || !jobId}
            onClick={() => void handleOpen()}
        >
            <Icon name="heroArrowTopRightOnSquare" size={13} mr={5}/>
            {opening ? "Opening…" : "Open"}
        </Button>
    </div>;
}
