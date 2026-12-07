import * as React from "react";
import {createPortal} from "react-dom";
import ReactModal from "react-modal";
import {useDispatch} from "react-redux";
import {Link} from "react-router-dom";
import * as AppStore from "@/Applications/AppStoreApi";
import {SafeLogo} from "@/Applications/AppToolLogo";
import {browseWalletsV2, ProductV2Compute, WalletV2} from "@/Accounting";
import {callAPI} from "@/Authentication/DataHook";
import {dialogStore} from "@/Dialog/DialogStore";
import FileBrowse, {FakeFileName} from "@/Files/FileBrowse";
import {usePrettyFilePath} from "@/Files/FilePath";
import AppRoutes from "@/Routes";
import {openJobShellTab} from "@/Terminal/State";
import {TerminalFoldersModal} from "@/Terminal/TerminalFoldersModal";
import {accounting, BulkResponse, compute, FindByStringId} from "@/UCloud";
import JobsApi, {Job} from "@/UCloud/JobsApi";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import {TerminalSessionDetail} from "@/UCloud/TerminalSessionsApi";
import {UFile} from "@/UCloud/UFile";
import {UcxFunctionRegistry} from "@/UCX/UcxView";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {Value, ValueKind} from "@/UCX/protocol";
import {bulkRequestOf, errorMessageOrDefault, shortUUID} from "@/UtilityFunctions";
import {Button, Flex, Icon, Input, Select, Text, TextArea} from "@/ui-components";
import {IconButton} from "@/ui-components/IconButton";
import {Selection} from "@/ui-components/ResourceBrowser";
import {ProductSelector} from "@/Products/Selector";
import ClickableDropdown from "@/ui-components/ClickableDropdown";
import {SwitcherClass, SwitcherDivider, SwitcherItem, SwitcherMenu, SwitcherRoot, SwitcherSection} from "@/ui-components/Switcher";
import {TooltipV2} from "@/ui-components/Tooltip";
import {FIELD_NAVIGATION_SELECTOR, focusFirstNavigationTarget, KeyboardNavigation, ShortcutHint, SubmitShortcut} from "@/Applications/KeyboardNavigation";
import {injectStyle} from "@/Unstyled";
import {defaultModalStyle, fileSelectorModalStyle} from "@/Utilities/ModalUtilities";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";

export interface WorkspaceMountInfo {
    path: string;
    mountPath: string;
    readOnly: boolean;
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
}

function rpcObject(value: unknown): Record<string, unknown> {
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return {};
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

function readStr(val: Value | undefined): string {
    return val?.kind === ValueKind.String ? val.string ?? "" : "";
}

function readBool(val: Value | undefined): boolean {
    return val?.kind === ValueKind.Bool ? val.bool === true : false;
}

function readNum(val: Value | undefined): number {
    if (!val) return 0;
    if (val.kind === ValueKind.F64) return val.f64 ?? 0;
    if (val.kind === ValueKind.S64) return val.s64 ?? 0;
    return 0;
}

export function workspaceStatusFromModel(model: Record<string, Value>, fn?: UcxFunctionRegistry): WorkspaceStatus {
    const raw = fn?.modelValue(model, "chat.workspace") ?? (model.chat?.kind === ValueKind.Object ? model.chat.object?.workspace : undefined);
    const obj = raw?.kind === ValueKind.Object ? raw.object ?? {} : {};
    const providerFallback = readStr(fn?.modelValue(model, "chat.providerId") ?? (model.chat?.kind === ValueKind.Object ? model.chat.object?.providerId : undefined));
    const mounts: WorkspaceMountInfo[] = [];
    if (obj.mounts?.kind === ValueKind.List && obj.mounts.list) {
        for (const item of obj.mounts.list) {
            if (item.kind !== ValueKind.Object || !item.object) continue;
            mounts.push({
                path: readStr(item.object.path),
                mountPath: readStr(item.object.mountPath),
                readOnly: readBool(item.object.readOnly),
            });
        }
    }
    return {
        attached: readBool(obj.attached),
        workbenchId: readStr(obj.workbenchId),
        workbenchName: readStr(obj.workbenchName),
        jobId: readStr(obj.jobId),
        jobName: readStr(obj.jobName),
        appName: readStr(obj.appName),
        providerId: readStr(obj.providerId) || providerFallback,
        state: readStr(obj.state),
        cpu: readNum(obj.cpu),
        memoryGb: readNum(obj.memoryGb),
        gpu: readNum(obj.gpu),
        timeRemainingSeconds: readNum(obj.timeRemainingSeconds),
        dynamicFolderMounts: readBool(obj.dynamicFolderMounts),
        folderPath: readStr(obj.folderPath),
        mounts,
        error: readStr(obj.error),
    };
}

export function workbenchesFromModel(model: Record<string, Value>, fn?: UcxFunctionRegistry): Workbench[] {
    const raw = fn?.modelValue(model, "workbenches") ?? model.workbenches;
    if (!raw || raw.kind !== ValueKind.List) return [];
    const result: Workbench[] = [];
    for (const item of raw.list ?? []) {
        if (item.kind !== ValueKind.Object || !item.object) continue;
        const id = readStr(item.object.id);
        if (id === "") continue;
        result.push({
            id,
            name: readStr(item.object.name),
            folderPath: readStr(item.object.folderPath),
            providerId: readStr(item.object.providerId),
            appName: readStr(item.object.appName),
            appVersion: readStr(item.object.appVersion),
            minCpu: readNum(item.object.minCpu),
            minMemoryGb: readNum(item.object.minMemoryGb),
            timeAllocationHours: readNum(item.object.timeAllocationHours),
            initScriptPath: readStr(item.object.initScriptPath),
            jobId: readStr(item.object.jobId),
            createdAt: readNum(item.object.createdAt),
            updatedAt: readNum(item.object.updatedAt),
        });
    }
    return result;
}

export function pendingApprovalFromModel(model: Record<string, Value>, fn?: UcxFunctionRegistry): PendingApprovalState {
    const raw = fn?.modelValue(model, "chat.pendingApproval") ?? (model.chat?.kind === ValueKind.Object ? model.chat.object?.pendingApproval : undefined);
    const obj = raw?.kind === ValueKind.Object ? raw.object ?? {} : {};
    return {
        active: readBool(obj.active),
        kind: readStr(obj.kind),
        threadId: readStr(obj.threadId),
        toolCallId: readStr(obj.toolCallId),
        title: readStr(obj.title),
        reason: readStr(obj.reason),
        url: readStr(obj.url),
        workbenchId: readStr(obj.workbenchId),
        suggestedName: readStr(obj.suggestedName),
        suggestedDurationMinutes: readNum(obj.suggestedDurationMinutes),
        suggestedFoldersHint: readStr(obj.suggestedFoldersHint),
        suggestedFolderName: readStr(obj.suggestedFolderName),
        minCpu: readNum(obj.minCpu),
        minMemoryGb: readNum(obj.minMemoryGb),
        currentInitScript: readStr(obj.currentInitScript),
        suggestedInitScript: readStr(obj.suggestedInitScript),
        restartWorkbench: readBool(obj.restartWorkbench),
        folderHint: readStr(obj.folderHint),
        suggestedPath: readStr(obj.suggestedPath),
        suggestedExtendMinutes: readNum(obj.suggestedExtendMinutes),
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
    ${k} .ws-menu-note {
        padding: 6px 8px 2px;
        font-size: 11.5px;
        line-height: 1.35;
        color: var(--textSecondary);
        overflow-wrap: anywhere;
    }
    ${k} .ws-menu-note.danger {
        color: var(--errorMain);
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
`);

const WorkspaceMenuPortalClass = injectStyle("playground-workspace-menu-portal", k => `
    ${k} {
        position: fixed;
        z-index: 70;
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

export function openWorkbenchDialog({
    fn,
    threadId,
    providerId,
    folderPath,
    mode,
    workbench,
}: {
    fn?: UcxFunctionRegistry;
    threadId: string;
    providerId: string;
    folderPath: string;
    mode: "new" | "existing";
    workbench?: Workbench;
}): void {
    const createNewThread = !workbench;
    dialogStore.addDialog(
        <div style={{display: "flex", flexDirection: "column", gap: 16}}>
            <div style={{fontSize: 16, fontWeight: 600}}>
                {workbench ? "Edit workbench" : mode === "existing" ? "Attach a running job" : "New workbench"}
            </div>
            <Text color="textSecondary" fontSize={13}>
                A workbench keeps a working folder and job recipe. The agent can run code in its compute job and return to it from future threads.
            </Text>
            <WorkspaceSelectorPanel
                fn={fn}
                threadId={threadId}
                providerId={workbench?.providerId || providerId}
                preferExisting={mode === "existing"}
                allowExistingJobs={mode === "existing"}
                initialFolder={workbench?.folderPath || folderPath}
                workbench={workbench}
                onAttach={(jobId, selectedFolderPath, workbenchId) => {
                    dialogStore.success();
                    fn?.sendUiEvent("workspaceAttach", "click", {
                        kind: ValueKind.Object,
                        object: {
                            threadId: {kind: ValueKind.String, string: threadId},
                            jobId: {kind: ValueKind.String, string: jobId},
                            folderPath: {kind: ValueKind.String, string: selectedFolderPath},
                            workbenchId: {kind: ValueKind.String, string: workbenchId},
                            newThread: {kind: ValueKind.Bool, bool: createNewThread},
                        },
                    });
                }}
                onCancel={() => dialogStore.success()}
                cancelLabel="Cancel"
            />
        </div>,
        () => {},
        false,
        defaultModalStyle
    );
}

function DeleteWorkbenchDialog({workbench, fn}: {
    workbench: Workbench;
    fn?: UcxFunctionRegistry;
}): React.ReactNode {
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");

    const remove = async () => {
        if (!fn || busy) return;
        setBusy(true);
        setError("");
        try {
            await fn.invokeRpc("inferenceWorkbenchDelete", {workbenchId: workbench.id});
            dialogStore.success();
            sendSuccessNotification(`Workbench “${workbench.name}” was deleted. The working folder was kept.`);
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

export function NewWorkbenchButton({model, fn, threadId, disabled = false}: {
    model: Record<string, Value>;
    fn?: UcxFunctionRegistry;
    threadId: string;
    disabled?: boolean;
}): React.ReactNode {
    const workspace = workspaceStatusFromModel(model, fn);
    return <Button
        type="button"
        color="secondaryMain"
        width="100%"
        disabled={disabled || !fn}
        onClick={() => openWorkbenchDialog({
            fn,
            threadId,
            providerId: workspace.providerId,
            folderPath: workspace.folderPath,
            mode: "new",
        })}
    >
        <Icon name="heroPlus" size={16} mr={8}/>
        New workbench
    </Button>;
}

export function WorkspaceSwitcher({
    model,
    fn,
    connected,
    connectionStatus,
    threadId,
    workbench,
    isActive = false,
}: {
    model: Record<string, Value>;
    fn?: UcxFunctionRegistry;
    connected: boolean;
    connectionStatus: string;
    threadId: string;
    workbench?: Workbench;
    isActive?: boolean;
}): React.ReactNode {
    const dispatch = useDispatch();
    const liveWorkspace = workspaceStatusFromModel(model, fn);
    const workbenches = workbenchesFromModel(model, fn);
    const liveWorkbench = workbenches.find(item => item.id === liveWorkspace.workbenchId);
    const liveMatchesGroup = liveWorkspace.workbenchId === (workbench?.id ?? "");
    const scopedWorkbench = (isActive && liveMatchesGroup ? liveWorkbench : undefined) ?? workbench;
    const useLiveWorkspace = isActive && liveMatchesGroup;
    const workspace: WorkspaceStatus = useLiveWorkspace ? liveWorkspace : {
        attached: false,
        workbenchId: scopedWorkbench?.id ?? "",
        workbenchName: scopedWorkbench?.name ?? "",
        jobId: scopedWorkbench?.jobId ?? "",
        jobName: "",
        appName: scopedWorkbench?.appName ?? "",
        providerId: scopedWorkbench?.providerId ?? liveWorkspace.providerId,
        state: "",
        cpu: 0,
        memoryGb: 0,
        gpu: 0,
        timeRemainingSeconds: 0,
        dynamicFolderMounts: false,
        folderPath: scopedWorkbench?.folderPath ?? "",
        mounts: [],
        error: "",
    };
    const currentWorkbench = scopedWorkbench;
    const prettyFolder = usePrettyFilePath(workspace.folderPath) || workspace.folderPath;
    const [open, setOpen] = React.useState(false);
    const [busyAction, setBusyAction] = React.useState<string | null>(null);
    const [confirmStop, setConfirmStop] = React.useState(false);
    const [extendOpen, setExtendOpen] = React.useState(false);
    const [menuPosition, setMenuPosition] = React.useState<{left: number; top: number; maxHeight: number} | null>(null);
    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const menuRef = React.useRef<HTMLDivElement | null>(null);

    const online = connected && connectionStatus === "Connected";

    React.useEffect(() => {
        if (!online) setOpen(false);
    }, [online]);

    React.useEffect(() => {
        if (!open) return;
        const onPointerDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
            setOpen(false);
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") setOpen(false);
        };
        const onScroll = (e: Event) => {
            if (menuRef.current?.contains(e.target as Node)) return;
            setOpen(false);
        };
        const onResize = () => setOpen(false);
        window.addEventListener("mousedown", onPointerDown);
        window.addEventListener("keydown", onKeyDown, true);
        window.addEventListener("scroll", onScroll, true);
        window.addEventListener("resize", onResize);
        return () => {
            window.removeEventListener("mousedown", onPointerDown);
            window.removeEventListener("keydown", onKeyDown, true);
            window.removeEventListener("scroll", onScroll, true);
            window.removeEventListener("resize", onResize);
        };
    }, [open]);

    React.useEffect(() => {
        if (!open) {
            setConfirmStop(false);
            setExtendOpen(false);
        }
    }, [open]);

    const handleExtend = async (hours: number) => {
        if (!workspace.jobId || busyAction) return;
        setBusyAction("extend");
        try {
            await callAPI(JobsApi.extend(bulkRequestOf({
                jobId: workspace.jobId,
                requestedTime: {hours, minutes: 0, seconds: 0},
            })));
            sendSuccessNotification(`Extended job by ${hours} hour${hours === 1 ? "" : "s"}.`);
            fn?.sendUiEvent("workspaceRefresh", "click");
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
            sendSuccessNotification("Workbench job stopped.");
            setOpen(false);
            fn?.sendUiEvent("workspaceRefresh", "click");
        } catch (err) {
            sendFailureNotification(errorMessageOrDefault(err, "Could not stop job."));
        } finally {
            setBusyAction(null);
        }
    };

    const openDialog = (mode: "new" | "existing", workbench?: Workbench) => {
        setOpen(false);
        openWorkbenchDialog({
            fn,
            threadId,
            providerId: workbench?.providerId || workspace.providerId,
            folderPath: workbench?.folderPath || workspace.folderPath,
            mode,
            workbench,
        });
    };

    const confirmDeleteWorkbench = () => {
        if (!currentWorkbench || !fn) return;
        setOpen(false);
        dialogStore.addDialog(
            <DeleteWorkbenchDialog workbench={currentWorkbench} fn={fn}/>,
            () => {},
            false,
            defaultModalStyle
        );
    };

    const running = workspace.state === "RUNNING";
    const active = running || workspace.state === "IN_QUEUE";

    const toggleMenu = () => {
        if (open) {
            setOpen(false);
            return;
        }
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
                aria-expanded={open}
                aria-haspopup="menu"
                aria-label="Workbench settings"
                disabled={!online || !fn}
                onClick={toggleMenu}
            >
                <Icon name="heroWrench" size={13}/>
            </button>
        </TooltipV2>

        {open && online && menuPosition ? createPortal(
            <div
                ref={menuRef}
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
            {workspace.error ? <div className={`ws-menu-note${workspace.state === "FAILURE" ? " danger" : ""}`}>
                {workspace.error}
            </div> : null}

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

            {workspace.workbenchId === "" ? <SwitcherSection>
                <SwitcherItem icon="heroServer" label="Attach running job…" onClick={() => openDialog("existing")}/>
            </SwitcherSection> : null}

            {workspace.workbenchId !== "" && !active ? <>
                <SwitcherDivider/>
                <SwitcherSection>
                    <SwitcherItem
                        icon="heroPencilSquare"
                        label="Edit workbench…"
                        onClick={() => openDialog("new", currentWorkbench)}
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

export function WorkspaceFolderFooter({model, fn}: {
    model: Record<string, Value>;
    fn?: UcxFunctionRegistry;
}): React.ReactNode {
    const workspace = workspaceStatusFromModel(model, fn);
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
                fn?.sendUiEvent("workspaceRefresh", "click");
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

const appGroupTitleCache = new Map<number, string>();
const appGroupTitleInFlight = new Map<number, Promise<string | null>>();

function fetchAppGroupTitle(groupId: number): Promise<string | null> {
    const cached = appGroupTitleCache.get(groupId);
    if (cached !== undefined) return Promise.resolve(cached);
    const existing = appGroupTitleInFlight.get(groupId);
    if (existing) return existing;

    const promise = callAPI(AppStore.retrieveGroup({id: groupId, ...AppStore.defaultCatalogDiscovery}))
        .then(group => {
            const title = group?.specification?.title?.trim() ?? "";
            if (title) {
                appGroupTitleCache.set(groupId, title);
                return title;
            }
            return null;
        })
        .catch(() => null)
        .finally(() => { appGroupTitleInFlight.delete(groupId); });

    appGroupTitleInFlight.set(groupId, promise);
    return promise;
}

function jobApplicationName(job: Job, groupTitlesById: Record<number, string>): string {
    const meta = job.status.resolvedApplication?.metadata;
    const groupId = meta?.groupId ?? meta?.group?.metadata.id;
    const groupTitle = meta?.group?.specification.title?.trim()
        || (groupId != null ? (groupTitlesById[groupId] ?? appGroupTitleCache.get(groupId) ?? "").trim() : "");
    const flavor = meta?.flavorName?.trim() ?? "";
    if (groupTitle) return flavor && flavor.toLowerCase() !== "default" ? `${groupTitle} ${flavor}` : groupTitle;
    return meta?.title?.trim() || job.specification.application.name;
}

const JobSelectorTriggerClass = injectStyle("playground-job-selector-trigger", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        padding: 8px 10px;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 7px;
        background: var(--playground-surface, var(--backgroundCard));
        color: var(--textPrimary);
        cursor: pointer;
        text-align: left;
        font: inherit;
        box-sizing: border-box;
        transition: background-color 120ms ease, border-color 120ms ease;
    }
    ${k}:hover,
    ${k}[aria-expanded="true"] {
        border-color: var(--playground-border-hover, var(--borderColorHover));
        background: var(--playground-hover, var(--dialogToolbar));
    }
    ${k} .job-trigger-text {
        flex: 1;
        min-width: 0;
    }
    ${k} .job-trigger-title {
        display: block;
        font-size: 13px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-trigger-sub {
        display: block;
        font-size: 12px;
        color: var(--textSecondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-trigger-chevron {
        flex: none;
        display: inline-flex;
        color: var(--textSecondary);
    }
`);

const JobSelectRowClass = injectStyle("playground-job-select-row", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 10px;
        width: 100%;
        padding: 7px 10px;
        border-radius: 6px;
        box-sizing: border-box;
        cursor: pointer;
    }
    ${k}[data-active="true"] {
        background: var(--rowHover);
    }
    ${k} .job-select-logo {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 18px;
        height: 18px;
    }
    ${k} .job-select-text {
        flex: 1;
        min-width: 0;
    }
    ${k} .job-select-title {
        display: block;
        font-size: 13px;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-select-sub {
        display: block;
        font-size: 12px;
        color: var(--textSecondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-select-check {
        flex: none;
        display: inline-flex;
        color: var(--primaryMain);
    }
`);

interface JobChoice {
    id: string;
    isNew: boolean;
    title: string;
    subtitle: string;
    applicationName: string;
    appName: string;
    groupId?: number;
}

function JobPickerTrigger({choice}: {choice: JobChoice}): React.ReactNode {
    return <span className={JobSelectorTriggerClass}>
        <span className="job-select-logo">
            {choice.isNew
                ? <Icon name="heroPlus" size={16} color="textSecondary"/>
                : <SafeLogo name={choice.applicationName} title={choice.appName} groupId={choice.groupId} type="APPLICATION" size="16px"/>}
        </span>
        <span className="job-trigger-text">
            <span className="job-trigger-title">{choice.title}</span>
            <span className="job-trigger-sub">{choice.subtitle}</span>
        </span>
        <span className="job-trigger-chevron"><Icon name="heroChevronDown" size={16}/></span>
    </span>;
}

function JobPickerRow({
    choice,
    selected,
    onSelect,
    dataProps,
}: {
    choice: JobChoice;
    selected: boolean;
    onSelect: () => void;
    dataProps?: Record<string, string>;
}): React.ReactNode {
    return <div {...dataProps} onClick={onSelect} className={JobSelectRowClass}>
        <span className="job-select-logo">
            {choice.isNew
                ? <Icon name="heroPlus" size={16} color="textSecondary"/>
                : <SafeLogo name={choice.applicationName} title={choice.appName} groupId={choice.groupId} type="APPLICATION" size="16px"/>}
        </span>
        <span className="job-select-text">
            <span className="job-select-title">{choice.title}</span>
            <span className="job-select-sub">{choice.subtitle}</span>
        </span>
        {selected ? <span className="job-select-check"><Icon name="heroCheck" size={16}/></span> : null}
    </div>;
}

function WorkspaceFolderInput({path, onBrowse}: {path: string; onBrowse: () => void}): React.ReactNode {
    const pretty = usePrettyFilePath(path) || path;
    return <div style={{position: "relative", width: "100%"}}>
        <span style={{
            position: "absolute",
            left: 12,
            top: "50%",
            transform: "translateY(-50%)",
            display: "inline-flex",
            pointerEvents: "none",
            color: "var(--textSecondary)",
        }}>
            <Icon name="heroFolder" size={16}/>
        </span>
        <Input
            readOnly
            value={pretty}
            placeholder="No folder selected"
            title={path}
            data-job-info-field="folder"
            onClick={onBrowse}
            onKeyDown={e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    onBrowse();
                }
            }}
            style={{paddingLeft: 36, cursor: "pointer"}}
        />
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
    model: Record<string, Value>,
    fn: UcxFunctionRegistry | undefined,
    threadId: string,
): Promise<boolean> {
    if (!fn) return true;
    const workspace = workspaceStatusFromModel(model, fn);
    if (!workspace.workbenchId) return true;
    if (workspace.attached && (workspace.state === "RUNNING" || workspace.state === "IN_QUEUE")) return true;
    if (workspace.state === "FAILURE") return true;
    const workbench = workbenchesFromModel(model, fn).find(item => item.id === workspace.workbenchId);
    if (!workbench) return true;
    try {
        const launched = await launchWorkbenchJob(workbench);
        fn.sendUiEvent("workspaceAttach", "click", {
            kind: ValueKind.Object,
            object: {
                threadId: {kind: ValueKind.String, string: threadId},
                workbenchId: {kind: ValueKind.String, string: workbench.id},
                jobId: {kind: ValueKind.String, string: launched.jobId},
                folderPath: {kind: ValueKind.String, string: launched.folderPath},
            },
        });
        return true;
    } catch (err) {
        sendFailureNotification(errorMessageOrDefault(err, "Could not start the workbench."));
        return false;
    }
}

function WorkspaceSelectorPanel({
    fn,
    threadId,
    providerId,
    preferExisting = false,
    allowExistingJobs = true,
    initialFolder = "",
    initialName = "",
    suggestedFolderName = "",
    suggestedDurationMinutes = 60,
    suggestedFoldersHint = "",
    suggestedMinCpu = 1,
    suggestedMinMemoryGb = 2,
    suggestedInitScript = "",
    workbench,
    onAttach,
    onCancel,
    cancelLabel = "Decline",
}: {
    fn?: UcxFunctionRegistry;
    threadId: string;
    providerId: string;
    preferExisting?: boolean;
    allowExistingJobs?: boolean;
    initialFolder?: string;
    initialName?: string;
    suggestedFolderName?: string;
    suggestedDurationMinutes?: number;
    suggestedFoldersHint?: string;
    suggestedMinCpu?: number;
    suggestedMinMemoryGb?: number;
    suggestedInitScript?: string;
    workbench?: Workbench;
    onAttach: (jobId: string, folderPath: string, workbenchId: string) => void;
    onCancel?: () => void;
    cancelLabel?: string;
}): React.ReactNode {
    const [loading, setLoading] = React.useState(true);
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState("");

    const [terminalVersion, setTerminalVersion] = React.useState("");
    const [workbenchName, setWorkbenchName] = React.useState(workbench?.name ?? initialName);
    const [workspaceFolder, setWorkspaceFolder] = React.useState(workbench?.folderPath ?? initialFolder);
    const [initScript, setInitScript] = React.useState(suggestedInitScript);
    const [initScriptLoading, setInitScriptLoading] = React.useState(!!workbench && !!fn && !suggestedInitScript);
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
        return automaticMachine;
    }, [machineOverride, machines, automaticMachine]);
    const [hours, setHours] = React.useState(Math.max(1, workbench?.timeAllocationHours || Math.round(suggestedDurationMinutes / 60)));
    const [runningJobs, setRunningJobs] = React.useState<Job[]>([]);
    const [groupTitlesById, setGroupTitlesById] = React.useState<Record<number, string>>(() => Object.fromEntries(appGroupTitleCache.entries()));
    const [selectedJobId, setSelectedJobId] = React.useState("");
    const folderPicker = useWorkspaceFolderPicker(providerId, setWorkspaceFolder);
    const jobPickerCloseRef = React.useRef<() => void>(() => {});

    React.useEffect(() => {
        if (!fn || !workbench || suggestedInitScript) return;
        let cancelled = false;
        void fn.invokeRpc("inferenceWorkbenchInitScript", {workbenchId: workbench.id}).then(result => {
            if (cancelled) return;
            const script = rpcObject(result).script;
            if (typeof script === "string") setInitScript(script);
        }).catch(() => {}).finally(() => {
            if (!cancelled) setInitScriptLoading(false);
        });
        return () => {
            cancelled = true;
        };
    }, [fn, workbench?.id, suggestedInitScript]);

    React.useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setLoading(true);
            setError("");
            try {
                const [walletsResp, productsResp, supportResp, jobsResp, appGroup] = await Promise.all([
                    callAPI(browseWalletsV2({itemsPerPage: 250})).catch(() => null),
                    callAPI(accounting.products.browse({
                        filterUsable: true,
                        filterProductType: "COMPUTE",
                        itemsPerPage: 250,
                    })).catch(() => null),
                    providerId ? callAPI(compute.jobs.retrieveProducts({providers: providerId})).catch(() => null) : Promise.resolve(null),
                    callAPI(JobsApi.browse({
                        itemsPerPage: 50,
                        filterState: "RUNNING",
                        filterType: "JOBS_ONLY",
                        includeApplication: true,
                        includeProduct: true,
                        includeSupport: true,
                    })).catch(() => null),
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

                const containerJobs = (jobsResp?.items ?? []).filter(job => {
                    if (providerId && job.specification.product.provider !== providerId) return false;
                    if (job.specification.product.category === "terminal" || job.specification.product.category === "syncthing") return false;
                    const backend = job.status.resolvedApplication?.invocation?.tool?.tool?.description?.backend;
                    if (backend === "VIRTUAL_MACHINE") return false;
                    return job.status.state === "RUNNING";
                });
                containerJobs.sort((a, b) => {
                    const aTerm = a.specification.application.name === "terminal-ubuntu" ? 0 : 1;
                    const bTerm = b.specification.application.name === "terminal-ubuntu" ? 0 : 1;
                    return aTerm - bTerm;
                });
                setRunningJobs(containerJobs);
                if (preferExisting && containerJobs.length > 0) {
                    setSelectedJobId(containerJobs[0].id);
                }

                const inlineTitles: Record<number, string> = {};
                const missingGroupIds = new Set<number>();
                for (const job of containerJobs) {
                    const meta = job.status.resolvedApplication?.metadata;
                    const groupId = meta?.groupId ?? meta?.group?.metadata.id;
                    if (groupId == null) continue;
                    const inlineTitle = meta?.group?.specification.title?.trim();
                    if (inlineTitle) {
                        appGroupTitleCache.set(groupId, inlineTitle);
                        inlineTitles[groupId] = inlineTitle;
                    } else if (!appGroupTitleCache.has(groupId)) {
                        missingGroupIds.add(groupId);
                    }
                }
                if (missingGroupIds.size > 0) {
                    const resolved = await Promise.all([...missingGroupIds].map(async id => {
                        const title = await fetchAppGroupTitle(id);
                        return title ? [id, title] as const : null;
                    }));
                    for (const entry of resolved) {
                        if (entry) inlineTitles[entry[0]] = entry[1];
                    }
                }
                if (!cancelled && Object.keys(inlineTitles).length > 0) {
                    setGroupTitlesById(prev => ({...prev, ...inlineTitles}));
                }

                const existingFolder = workbench?.folderPath || initialFolder;
                if (existingFolder) {
                    setWorkspaceFolder(existingFolder);
                } else if (fn && threadId) {
                    try {
                        const suggested = rpcObject(await fn.invokeRpc("inferenceWorkspaceFolderSuggest", {
                            threadId,
                            suggestedName: suggestedFolderName || workbench?.name || workbenchName,
                        }));
                        if (!cancelled && typeof suggested.path === "string" && suggested.path) {
                            setWorkspaceFolder(suggested.path);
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
    }, [fn, threadId, providerId, preferExisting, initialFolder, suggestedFolderName, suggestedMinCpu, suggestedMinMemoryGb, workbench?.id]);

    const saveWorkbench = async (): Promise<{id: string; initScriptPath: string; jobId: string} | null> => {
        if (!fn) {
            setError("Workbenches are only available while connected to the inference service.");
            return null;
        }
        const folderName = workspaceFolder.split("/").filter(Boolean).pop() || "workbench";
        const saved = rpcObject(await fn.invokeRpc("inferenceWorkbenchSave", {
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
        }));
        const id = typeof saved.id === "string" ? saved.id : "";
        if (!id) throw new Error("The workbench was not saved.");
        const initScriptPath = typeof saved.initScriptPath === "string" ? saved.initScriptPath : "";
        const jobId = typeof saved.jobId === "string" ? saved.jobId : "";
        return {id, initScriptPath, jobId};
    };

    const handleLaunch = async () => {
        if (!workspaceFolder) {
            setError("Choose the folder the agent should work in.");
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
            onAttach(createdId, workspaceFolder, savedWorkbench.id);
        } catch (err) {
            setError(errorMessageOrDefault(err, "Failed to start the workbench."));
            setSubmitting(false);
        }
    };

    const handleAttachExisting = async () => {
        if (!workspaceFolder) {
            setError("Choose the folder the agent should work in.");
            return;
        }
        if (!selectedJobId) {
            setError("Select a running job to attach.");
            return;
        }
        setSubmitting(true);
        setError("");
        try {
            if (fn) {
                const probe = rpcObject(await fn.invokeRpc("inferenceWorkspaceProbeJob", {jobId: selectedJobId}));
                if (probe.supported === false) {
                    setError(typeof probe.reason === "string" && probe.reason ? probe.reason : "This job cannot be attached to the chat.");
                    setSubmitting(false);
                    return;
                }
            }
            const savedWorkbench = await saveWorkbench();
            if (!savedWorkbench) {
                setSubmitting(false);
                return;
            }
            try {
                await callAPI(JobsApi.attachResource({
                    jobId: selectedJobId,
                    resource: {type: "file", path: workspaceFolder, readOnly: false},
                }));
            } catch (err) {
                const message = errorMessageOrDefault(err, "");
                if (!/already attached/i.test(message)) {
                    setError(message || "Could not mount the working folder into the job.");
                    setSubmitting(false);
                    return;
                }
            }
            onAttach(selectedJobId, workspaceFolder, savedWorkbench.id);
        } catch (err) {
            setError(errorMessageOrDefault(err, "Failed to attach job."));
            setSubmitting(false);
        }
    };

    const rootRef = React.useRef<HTMLDivElement | null>(null);
    const confirmRef = React.useRef<() => void>(() => {});
    confirmRef.current = () => {
        if (submitting || loading || initScriptLoading) return;
        if (!workspaceFolder) return;
        if (selectedJobId === "") {
            if (!selectedMachine) return;
            void handleLaunch();
        } else {
            void handleAttachExisting();
        }
    };
    React.useEffect(() => {
        if (loading) return;
        const id = window.setTimeout(() => {
            const root = rootRef.current;
            if (root) focusFirstNavigationTarget(root);
        }, 0);
        return () => window.clearTimeout(id);
    }, [loading]);

    const onRootKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Enter" && e.altKey && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.stopPropagation();
            confirmRef.current();
            return;
        }
        if (e.key !== "Escape" || !onCancel) return;
        const target = e.target as HTMLElement;
        if (target.closest("[aria-expanded='true']")) return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
    };

    const canConfirm = !submitting && !loading && !initScriptLoading && (
        selectedJobId !== "" || (selectedMachine !== null && workspaceFolder !== "")
    );
    const jobChoices = React.useMemo<JobChoice[]>(() => {
        const choices: JobChoice[] = [{
            id: "",
            isNew: true,
            title: "Start a new workbench job",
            subtitle: "A new job will be started in your project",
            applicationName: "terminal-ubuntu",
            appName: "Terminal Ubuntu",
        }];
        for (const job of runningJobs) {
            const meta = job.status.resolvedApplication?.metadata;
            const groupId = meta?.groupId ?? meta?.group?.metadata.id;
            const appName = jobApplicationName(job, groupTitlesById);
            const jobName = job.specification.name?.trim() || "";
            const title = jobName || appName;
            const subtitle = jobName && appName && appName !== jobName
                ? `${appName}, #${shortUUID(job.id)}`
                : `#${shortUUID(job.id)}`;
            choices.push({
                id: job.id,
                isNew: false,
                title,
                subtitle,
                applicationName: job.specification.application.name,
                appName,
                groupId: groupId ?? undefined,
            });
        }
        return choices;
    }, [runningJobs, groupTitlesById]);

    if (loading) {
        return <Flex alignItems="center" gap="8px">
            <UcxSpinner size={16}/>
            <Text color="textSecondary" fontSize={13}>Loading workbench options…</Text>
        </Flex>;
    }

    const selectedChoice = jobChoices.find(choice => choice.id === selectedJobId) ?? jobChoices[0];

    return <div ref={rootRef} onKeyDown={onRootKeyDown}>
        <KeyboardNavigation
            navigationSelector={FIELD_NAVIGATION_SELECTOR}
            horizontalSelector="[data-job-info-field]"
            style={{display: "flex", flexDirection: "column", gap: 20}}
        >
            <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                <div style={{fontSize: 13, fontWeight: 600}}>Workbench name</div>
                <Input
                    value={workbenchName}
                    placeholder="e.g. React todo app"
                    data-job-info-field="workbench-name"
                    onChange={e => setWorkbenchName(e.target.value)}
                />
            </div>

            <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                <div style={{fontSize: 13, fontWeight: 600}}>Working folder</div>
                {suggestedFoldersHint ? <Text fontSize={12} color="textSecondary">{suggestedFoldersHint}</Text> : null}
                <WorkspaceFolderInput
                    path={workspaceFolder}
                    onBrowse={folderPicker.open}
                />
            </div>

            {workbench ? (
                <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                    <div style={{fontSize: 13, fontWeight: 600}}>Initialization script</div>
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

            {allowExistingJobs && jobChoices.length > 1 ? (
                <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                    <div style={{fontSize: 13, fontWeight: 600}}>Job</div>
                    <ClickableDropdown
                        trigger={<JobPickerTrigger choice={selectedChoice}/>}
                        fullWidth
                        top="100%"
                        left={0}
                        height={jobChoices.length * 46}
                        arrowkeyNavigationKey="data-active"
                        hoverColor="rowHover"
                        colorOnHover={false}
                        paddingControlledByContent
                        focusable
                        triggerAriaLabel="Choose job"
                        closeFnRef={jobPickerCloseRef}
                        data-job-info-field="job"
                        onSelect={element => {
                            const id = element?.getAttribute("data-job-id");
                            if (id !== null && id !== undefined) setSelectedJobId(id);
                            jobPickerCloseRef.current();
                        }}
                    >
                        {jobChoices.map(choice => <JobPickerRow
                            key={choice.id}
                            choice={choice}
                            selected={choice.id === selectedJobId}
                            onSelect={() => setSelectedJobId(choice.id)}
                            dataProps={{
                                "data-active": choice.id === selectedJobId ? "true" : "false",
                                "data-job-id": choice.id,
                            }}
                        />)}
                    </ClickableDropdown>
                </div>
            ) : null}

            {selectedJobId === "" ? <>
                <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                    <div style={{fontSize: 13, fontWeight: 600}}>Machine type</div>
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
                </div>

                <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                    <div style={{fontSize: 13, fontWeight: 600}}>Hours</div>
                    <Flex gap="8px" alignItems="center">
                        <Input
                            value={hours === 0 ? "" : hours}
                            inputMode="numeric"
                            data-job-info-field="hours"
                            onChange={e => setHours(Number(e.target.value.replace(/[^0-9]/g, "")) || 0)}
                            onBlur={() => setHours(h => Math.max(1, h))}
                            style={{width: 100}}
                        />
                        <Button type="button" width="40px" onClick={() => setHours(h => Math.max(1, h + 1))}>+1</Button>
                        <Button type="button" width="40px" onClick={() => setHours(h => Math.max(1, h + 8))}>+8</Button>
                        <Button type="button" width="40px" onClick={() => setHours(h => Math.max(1, h + 24))}>+24</Button>
                    </Flex>
                </div>
            </> : null}

            {error ? <Text fontSize={13} color="errorMain">{error}</Text> : null}

            <Flex
                gap="8px"
                justifyContent="flex-end"
                alignItems="center"
                flexWrap="wrap"
                pt="16px"
                style={{borderTop: "1px solid var(--playground-border, var(--borderColor))"}}
            >
                {onCancel ? (
                    <Button type="button" color="secondaryMain" disabled={submitting} onClick={onCancel}>
                        {cancelLabel}
                        <ShortcutHint shortcut="Esc" modifiers={[]}/>
                    </Button>
                ) : null}
                <Button
                    type="button"
                    disabled={!canConfirm}
                    onClick={() => confirmRef.current()}
                >
                    {submitting ? <UcxSpinner size={16} color="white" margin="0 8px 0 0"/> : null}
                    {submitting
                        ? selectedJobId === ""
                            ? "Starting…"
                            : "Connecting…"
                        : selectedJobId === ""
                            ? (workbench ? "Save and start" : "New workbench")
                            : "Connect job"}
                    {submitting ? null : <SubmitShortcut />}
                </Button>
            </Flex>
        </KeyboardNavigation>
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

export function PendingApprovalCard({
    fn,
    model,
    approval,
}: {
    fn: UcxFunctionRegistry;
    model: Record<string, Value>;
    approval: PendingApprovalState;
}): React.ReactNode {
    const workspace = workspaceStatusFromModel(model, fn);
    const workbenches = workbenchesFromModel(model, fn);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [folderPath, setFolderPath] = React.useState(approval.suggestedPath);
    const folderPicker = useWorkspaceFolderPicker(workspace.providerId, setFolderPath);
    const [extendHours, setExtendHours] = React.useState(Math.max(1, Math.round((approval.suggestedExtendMinutes || 60) / 60)));
    const [initScriptDraft, setInitScriptDraft] = React.useState(approval.suggestedInitScript);
    const [editingInitScript, setEditingInitScript] = React.useState(false);

    React.useEffect(() => {
        setFolderPath(approval.suggestedPath);
        setExtendHours(Math.max(1, Math.round((approval.suggestedExtendMinutes || 60) / 60)));
        setInitScriptDraft(approval.suggestedInitScript);
        setEditingInitScript(false);
        setError("");
    }, [approval.toolCallId, approval.kind, approval.suggestedPath, approval.suggestedExtendMinutes, approval.suggestedInitScript]);

    const sendDecision = (payload: Record<string, Value>) => {
        fn.sendUiEvent("approvalResponse", "click", {
            kind: ValueKind.Object,
            object: {
                threadId: {kind: ValueKind.String, string: approval.threadId},
                toolCallId: {kind: ValueKind.String, string: approval.toolCallId},
                kind: {kind: ValueKind.String, string: approval.kind},
                ...payload,
            },
        });
    };

    const cardStyle: React.CSSProperties = {
        display: "flex",
        alignItems: "flex-start",
        gap: 14,
        padding: 18,
        borderRadius: 10,
        border: "1px solid var(--playground-border, var(--borderColor))",
        background: "var(--playground-surface-raised, var(--dialogToolbar))",
        marginTop: 16,
    };

    if (approval.kind === "workbench") {
        return <div style={cardStyle}>
            <Icon name="heroBriefcase" size={22} color="textSecondary" mt={2}/>
            <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 16, minWidth: 0}}>
                <div>
                    <div style={{fontSize: 15, fontWeight: 600, marginBottom: 6}}>{approval.title || "Create a workbench?"}</div>
                    <Text color="textSecondary">{approval.reason}</Text>
                </div>
                <WorkspaceSelectorPanel
                    fn={fn}
                    threadId={approval.threadId}
                    providerId={workspace.providerId}
                    allowExistingJobs={false}
                    initialName={approval.suggestedName}
                    suggestedDurationMinutes={approval.suggestedDurationMinutes || 60}
                    suggestedFoldersHint={approval.suggestedFoldersHint}
                    suggestedFolderName={approval.suggestedFolderName}
                    suggestedMinCpu={approval.minCpu || 1}
                    suggestedMinMemoryGb={approval.minMemoryGb || 2}
                    suggestedInitScript={approval.suggestedInitScript}
                    onAttach={(jobId, folderPath, workbenchId) => {
                        sendDecision({
                            approved: {kind: ValueKind.Bool, bool: true},
                            workbenchId: {kind: ValueKind.String, string: workbenchId},
                            jobId: {kind: ValueKind.String, string: jobId},
                            providerId: {kind: ValueKind.String, string: workspace.providerId},
                            folderPath: {kind: ValueKind.String, string: folderPath},
                        });
                    }}
                    onCancel={() => {
                        fn.sendUiEvent("chatComposerStop", "click", {
                            kind: ValueKind.String,
                            string: approval.threadId,
                        });
                    }}
                    cancelLabel="Reject"
                />
            </div>
        </div>;
    }

    if (approval.kind === "init_script_update") {
        const targetWorkbenchId = approval.workbenchId || workspace.workbenchId;
        const targetWorkbench = workbenches.find(wb => wb.id === targetWorkbenchId);
        const diffLines = computeInitScriptDiff(approval.currentInitScript, initScriptDraft);

        const handleSaveInitScript = async () => {
            if (!targetWorkbenchId) {
                setError("Could not find the workbench to update.");
                return;
            }
            setBusy(true);
            setError("");
            try {
                const saved = rpcObject(await fn.invokeRpc("inferenceWorkbenchUpdateInitScript", {
                    workbenchId: targetWorkbenchId,
                    initScript: initScriptDraft,
                }));
                const savedPath = typeof saved.initScriptPath === "string" ? saved.initScriptPath : "";
                const savedScript = typeof saved.initScript === "string" ? saved.initScript : initScriptDraft;

                if (approval.restartWorkbench) {
                    if (!targetWorkbench) {
                        throw new Error("The workbench configuration could not be loaded for restart.");
                    }
                    const updatedWorkbench: Workbench = {
                        ...targetWorkbench,
                        initScriptPath: savedPath,
                    };
                    const launched = await launchWorkbenchJob(updatedWorkbench, {forceInitScript: savedPath !== ""});
                    sendDecision({
                        approved: {kind: ValueKind.Bool, bool: true},
                        workbenchId: {kind: ValueKind.String, string: targetWorkbenchId},
                        jobId: {kind: ValueKind.String, string: launched.jobId},
                        providerId: {kind: ValueKind.String, string: updatedWorkbench.providerId || workspace.providerId},
                        folderPath: {kind: ValueKind.String, string: launched.folderPath},
                        initScript: {kind: ValueKind.String, string: savedScript},
                        initScriptPath: {kind: ValueKind.String, string: savedPath},
                    });
                } else {
                    sendDecision({
                        approved: {kind: ValueKind.Bool, bool: true},
                        workbenchId: {kind: ValueKind.String, string: targetWorkbenchId},
                        initScript: {kind: ValueKind.String, string: savedScript},
                        initScriptPath: {kind: ValueKind.String, string: savedPath},
                    });
                }
            } catch (err) {
                setError(errorMessageOrDefault(err, approval.restartWorkbench ? "Could not update and restart the workbench." : "Could not save the initialization script."));
            } finally {
                setBusy(false);
            }
        };

        return <div style={cardStyle}>
            <Icon name="heroCommandLine" size={22} color="textSecondary" mt={2}/>
            <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 14, minWidth: 0}}>
                <div>
                    <div style={{fontSize: 15, fontWeight: 600, marginBottom: 6}}>
                        {approval.title || (approval.restartWorkbench ? "Update initialization script and restart workbench?" : "Update workbench initialization script?")}
                    </div>
                    <Text color="textSecondary">{approval.reason}</Text>
                </div>
                <div style={{display: "flex", flexDirection: "column", gap: 8}}>
                    <Flex justifyContent="space-between" alignItems="center" gap="8px">
                        <div style={{fontSize: 12, fontWeight: 600, color: "var(--textSecondary)"}}>
                            {initScriptDraft.trim() === "" ? "Initialization script (will be removed)" : "Initialization script (init.sh)"}
                        </div>
                        <Button
                            type="button"
                            color="secondaryMain"
                            height="26px"
                            disabled={busy}
                            onClick={() => setEditingInitScript(prev => !prev)}
                        >
                            {editingInitScript ? "Show diff" : "Edit script"}
                        </Button>
                    </Flex>
                    {editingInitScript ? (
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
                            borderRadius: 6,
                            border: "1px solid var(--borderColor)",
                            background: "var(--backgroundDefault)",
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
                    )}
                </div>
                {error ? <Text fontSize={13} color="errorMain">{error}</Text> : null}
                <Flex gap="8px" justifyContent="flex-end" pt="14px" style={{borderTop: "1px solid var(--playground-border, var(--borderColor))"}}>
                    <Button type="button" color="secondaryMain" disabled={busy} onClick={() => sendDecision({approved: {kind: ValueKind.Bool, bool: false}})}>
                        Decline
                    </Button>
                    <Button type="button" disabled={busy} onClick={() => void handleSaveInitScript()}>
                        {busy ? <UcxSpinner size={16} color="white" margin="0 8px 0 0"/> : null}
                        {busy
                            ? (approval.restartWorkbench ? "Restarting…" : "Saving…")
                            : (approval.restartWorkbench ? "Save and restart workbench" : "Save init script")}
                    </Button>
                </Flex>
            </div>
        </div>;
    }

    if (approval.kind === "folder_mount") {
        const handleMount = async (targetPath: string) => {
            if (!targetPath || !workspace.jobId) return;
            setBusy(true);
            setError("");
            try {
                const attached = await callAPI(JobsApi.attachResource({
                    jobId: workspace.jobId,
                    resource: {type: "file", path: targetPath, readOnly: false},
                }));
                const mountPath = attached && attached.type === "file" ? (attached.mountPath ?? "") : "";
                fn.sendUiEvent("workspaceRefresh", "click");
                sendDecision({
                    approved: {kind: ValueKind.Bool, bool: true},
                    folderPath: {kind: ValueKind.String, string: targetPath},
                    mountPath: {kind: ValueKind.String, string: mountPath},
                });
            } catch (err) {
                setError(errorMessageOrDefault(err, "Could not mount folder."));
            } finally {
                setBusy(false);
            }
        };

        return <div style={cardStyle}>
            <Icon name="heroFolderPlus" size={22} color="textSecondary" mt={2}/>
            <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 14, minWidth: 0}}>
                <div>
                    <div style={{fontSize: 15, fontWeight: 600, marginBottom: 6}}>{approval.title || "Mount folder into the job?"}</div>
                    <Text color="textSecondary">{approval.reason}</Text>
                    {approval.folderHint ? <Text fontSize={13} color="textSecondary">Requested: {approval.folderHint}</Text> : null}
                    {folderPath ? <div style={{marginTop: 6}}><FolderPickerChip path={folderPath} onRemove={() => setFolderPath("")}/></div> : null}
                </div>
                {error ? <Text fontSize={13} color="errorMain">{error}</Text> : null}
                <Flex gap="8px" flexWrap="wrap" justifyContent="flex-end" pt="14px" style={{borderTop: "1px solid var(--playground-border, var(--borderColor))"}}>
                    <Button type="button" color="secondaryMain" disabled={busy} onClick={folderPicker.open}>
                        Choose folder
                    </Button>
                    <Button type="button" color="secondaryMain" disabled={busy} onClick={() => sendDecision({approved: {kind: ValueKind.Bool, bool: false}})}>
                        Decline
                    </Button>
                    {folderPath ? (
                        <Button type="button" disabled={busy} onClick={() => void handleMount(folderPath)}>
                            {busy ? "Mounting…" : "Mount folder"}
                        </Button>
                    ) : null}
                </Flex>
            </div>
            {folderPicker.node}
        </div>;
    }

    if (approval.kind === "extend_time") {
        const handleExtend = async () => {
            if (!workspace.jobId) return;
            setBusy(true);
            setError("");
            try {
                await callAPI(JobsApi.extend(bulkRequestOf({
                    jobId: workspace.jobId,
                    requestedTime: {hours: extendHours, minutes: 0, seconds: 0},
                })));
                fn.sendUiEvent("workspaceRefresh", "click");
                sendDecision({
                    approved: {kind: ValueKind.Bool, bool: true},
                    extendedByMins: {kind: ValueKind.S64, s64: extendHours * 60},
                });
            } catch (err) {
                setError(errorMessageOrDefault(err, "Could not extend job time."));
            } finally {
                setBusy(false);
            }
        };

        return <div style={cardStyle}>
            <Icon name="heroClock" size={22} color="textSecondary" mt={2}/>
            <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 14, minWidth: 0}}>
                <div>
                    <div style={{fontSize: 15, fontWeight: 600, marginBottom: 6}}>{approval.title || "Extend job time?"}</div>
                    <Text color="textSecondary">{approval.reason}</Text>
                </div>
                <Select value={extendHours} onChange={e => setExtendHours(Number(e.target.value))}>
                    {[1, 2, 4, 8].map(h => (
                        <option key={h} value={h}>Extend by {h} hour{h === 1 ? "" : "s"}</option>
                    ))}
                </Select>
                {error ? <Text fontSize={13} color="errorMain">{error}</Text> : null}
                <Flex gap="8px" justifyContent="flex-end" pt="14px" style={{borderTop: "1px solid var(--playground-border, var(--borderColor))"}}>
                    <Button type="button" color="secondaryMain" disabled={busy} onClick={() => sendDecision({approved: {kind: ValueKind.Bool, bool: false}})}>
                        Decline
                    </Button>
                    <Button type="button" disabled={busy} onClick={() => void handleExtend()}>
                        {busy ? "Extending…" : `Extend by ${extendHours}h`}
                    </Button>
                </Flex>
            </div>
        </div>;
    }

    return <div style={cardStyle}>
        <Icon name="heroGlobeEuropeAfrica" size={22} color="textSecondary" mt={2}/>
        <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 14, minWidth: 0}}>
            <div>
                <div style={{fontSize: 15, fontWeight: 600, marginBottom: 6}}>{approval.title || "Allow internet access?"}</div>
                <Text color="textSecondary">
                    {approval.reason || (approval.url ? `The assistant wants to access ${approval.url}.` : "The assistant wants to access the internet.")}
                </Text>
            </div>
            <Flex gap="8px" justifyContent="flex-end" pt="14px" style={{borderTop: "1px solid var(--playground-border, var(--borderColor))"}}>
                <Button type="button" color="secondaryMain" onClick={() => sendDecision({approved: {kind: ValueKind.Bool, bool: false}})}>Don't allow</Button>
                <Button type="button" onClick={() => sendDecision({approved: {kind: ValueKind.Bool, bool: true}})}>Allow</Button>
            </Flex>
        </div>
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
