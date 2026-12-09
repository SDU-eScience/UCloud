
import * as React from "react";
import {useSearchParams} from "react-router-dom";

import {callAPI} from "@/Authentication/DataHook";
import {Box, Button, Flex, Icon, Link, Text, TextArea} from "@/ui-components";
import AppRoutes from "@/Routes";
import {default as ReactModal} from "react-modal";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {copyToClipboard, doNothing, extensionFromPath, extensionType, stopPropagation, typeFromMime} from "@/UtilityFunctions";
import {addStandardDialog, addStandardInputDialog} from "@/UtilityComponents";
import {sendFailureNotification} from "@/Notifications";
import {
    PlaygroundFocusZone,
    PlaygroundKeyboardProvider,
    PlaygroundShortcutHint,
    playgroundIsDeleteKey,
    playgroundIsEditableElement,
    playgroundShortcutCompact,
    usePlaygroundKeyboard,
    usePlaygroundShortcutAction,
} from "./PlaygroundKeyboard";
import {PlaygroundSettingsModal} from "./PlaygroundSettingsModal";
import {Operation, Operations} from "@/ui-components/Operation";
import {openPlayground} from "./api";
import {sizeToString} from "@/Utilities/FileUtilities";
import {formatNumber} from "@/Utilities/NumberFormatting";
import {ProjectSwitcher} from "@/Project/ProjectSwitcher";
import {useProjectId} from "@/Project/Api";
import {usePage} from "@/Navigation/Redux";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import Tooltip, {TooltipV2} from "@/ui-components/Tooltip";
import {injectStyle, injectStyleSimple} from "@/Unstyled";
import {RichSelect} from "@/ui-components/RichSelect";
import {format, isToday} from "date-fns";
import ModelInferenceLogo from "./ModelLogo";
import {MarkdownDocument} from "@/ui-components/Markdown";
import {CopyButton} from "@/ui-components/CopyButton";
import {IconButton} from "@/ui-components/IconButton";
import {ChunkedFileReader} from "@/Files/ChunkedFileReader";
import {ResizableSidebar} from "@/ui-components/ResizableSidebar";
import CodeSnippet from "@/ui-components/CodeSnippet";
import {IconName} from "@/ui-components/Icon";
import {inferenceThreadStore} from "./ThreadStore";
import {formatRemainingTime, NewWorkbenchButton, openJobInterface, PlaygroundPromptDock, prepareWorkbenchForThread, WorkspaceInterfacePart, WorkspaceSwitcher} from "./WorkspaceControls";
import {findDomAttributeFromAncestors} from "@/Utilities/HTMLUtilities";
import {createPlaygroundClient, PlaygroundClient} from "./PlaygroundProtocol";
import {
    createPlaygroundStore,
    emptyWorkspaceStatus,
    PlaygroundStore,
    PlaygroundStoreContext,
    usePlaygroundSelector,
    usePlaygroundStore,
} from "./PlaygroundStore";
import {
    PlaygroundCatalog,
    PlaygroundChatMessage,
    PlaygroundCompactionRecord,
    PlaygroundMessagePart,
    PlaygroundPendingApproval,
    PlaygroundSendAttachment,
    PlaygroundTask,
    PlaygroundThreadSummary,
} from "./PlaygroundWire";

type PlaygroundSession = {
    connectTo: string;
    sessionToken: string;
};

type PlaygroundOption = { key: string; value: string };
type PlaygroundAttachmentKind = "image" | "video" | "audio" | "text" | "convertible" | "unsupported";
type PlaygroundUploadAttachment = {
    localId: string;
    kind: Exclude<PlaygroundAttachmentKind, "unsupported">;
    attachmentId: string | null;
    markdownAttachmentId: string | null;
    fileName: string;
    fileSize: number;
    uploadedBytes: number;
    status: "uploading" | "converting" | "uploaded" | "error";
    error: string;
    text: string;
};

const ComposerActionButtonClass = injectStyleSimple("inference-composer-action", `
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--textPrimary);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 120ms ease, opacity 120ms ease;
`);

const ComposerActionButtonHoverClass = injectStyle("inference-composer-action-hover", k => `
    ${k} .${ComposerActionButtonClass}:not(:disabled):hover {
        background: var(--playground-hover, var(--dialogToolbar));
    }

    ${k} .${ComposerActionButtonClass}:disabled {
        cursor: not-allowed;
        opacity: 0.45;
    }
`);

const TraceRowClass = injectStyle("inference-trace-row", k => `
    ${k} {
        border-radius: 6px;
    }

    ${k}:hover {
        background: var(--playground-hover, var(--dialogToolbar));
    }

    ${k}:focus-visible {
        outline: 2px solid var(--primaryMain);
        outline-offset: 1px;
    }
`);

const TraceSummaryClusterClass = injectStyle("inference-trace-summary-cluster", k => `
    ${k} {
        --trace-chip-bg: var(--playground-surface, var(--backgroundDefault));
        --trace-chip-ring: var(--playground-panel, var(--backgroundDefault));
        display: inline-flex;
        align-items: center;
        flex: none;
        padding-right: 2px;
    }

    ${k} .trace-summary-chip {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        box-sizing: border-box;
        border-radius: 999px;
        background: var(--trace-chip-bg);
        border: 1px solid var(--playground-border, var(--borderColor));
        color: var(--textSecondary);
        box-shadow: 0 0 0 1.5px var(--trace-chip-ring);
        margin-left: -6px;
        transition: margin-left 170ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
    }

    ${k} .trace-summary-chip:first-child {
        margin-left: 0;
        z-index: 4;
    }

    ${k} .trace-summary-chip[data-depth="1"] {
        z-index: 3;
        opacity: 0.82;
    }

    ${k} .trace-summary-chip[data-depth="2"] {
        z-index: 2;
        opacity: 0.66;
    }

    ${k} .trace-summary-chip[data-depth="3"] {
        z-index: 1;
        opacity: 0.5;
    }

    ${k} .trace-summary-more {
        font-size: 9px;
        font-weight: 600;
        color: var(--textSecondary);
        opacity: 1;
    }

    ${TraceRowClass}:hover ${k} .trace-summary-chip {
        margin-left: -1px;
        opacity: 1;
        color: var(--textPrimary);
    }
`);

const TraceSummaryNumberClass = injectStyle("inference-trace-summary-number", k => `
    ${k} {
        display: inline-block;
        position: relative;
        line-height: inherit;
        clip-path: inset(0);
        font-variant-numeric: tabular-nums;
    }

    ${k} .trace-summary-number-old {
        position: absolute;
        left: 0;
        top: 0;
        line-height: inherit;
        white-space: nowrap;
        animation: inference-trace-number-out 240ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }

    ${k} .trace-summary-number-new {
        display: inline-block;
        line-height: inherit;
        white-space: nowrap;
        animation: inference-trace-number-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
    }

    @keyframes inference-trace-number-out {
        from { transform: translateY(0); opacity: 1; }
        to { transform: translateY(-110%); opacity: 0; }
    }

    @keyframes inference-trace-number-in {
        from { transform: translateY(110%); opacity: 0; }
        to { transform: translateY(0); opacity: 1; }
    }

    @media (prefers-reduced-motion: reduce) {
        ${k} .trace-summary-number-old,
        ${k} .trace-summary-number-new {
            animation: none;
        }
    }
`);

const PlaygroundThemeClass = injectStyle("inference-playground-theme", k => `
    ${k} {
        --playground-panel: var(--backgroundCard);
        --playground-surface: var(--backgroundDefault);
        --playground-surface-raised: var(--dialogToolbar);
        --playground-hover: var(--dialogToolbar);
        --playground-active: var(--secondaryMain);
        --playground-user-bg: var(--secondaryMain);
        --playground-user-text: var(--textPrimary);
        --playground-logo-bg: var(--secondaryMain);
        --playground-border: var(--borderColor);
        --playground-border-hover: var(--borderColorHover);
        --document-border: var(--playground-border);
        --ws-surface: var(--playground-panel);
        --ws-border: var(--playground-border);
        --ws-hover: var(--rowHover);
        --ws-active: var(--rowActive);
        --ws-fg: var(--textPrimary);
        --ws-fg-secondary: var(--textSecondary);
    }

    html.dark ${k} {
        --backgroundDefault: #161719;
        --dialogToolbar: #2a2d32;
        --borderColor: #3d424a;
        --borderColorHover: #5a616c;
        --textSecondary: #b2b7bf;
        --playground-panel: #1e2024;
        --playground-surface: #121314;
        --playground-surface-raised: #2a2d32;
        --playground-hover: #30343a;
        --playground-active: #3d4148;
        --playground-user-bg: #383c43;
        --playground-user-text: #f3f5f7;
        --playground-logo-bg: #292c31;
        --playground-border: #333840;
        --playground-border-hover: #525965;
        --ws-surface: var(--playground-panel);
        --ws-border: var(--playground-border);
        --ws-hover: #272b31;
        --ws-active: #30353d;
    }
`);

const ThreadListClass = injectStyle("inference-thread-list", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 12px;
    }

    ${k} .inference-workbench-group {
        display: flex;
        flex-direction: column;
        gap: 3px;
    }

    ${k} .inference-workbench-heading {
        display: flex;
        align-items: center;
        gap: 2px;
        height: 28px;
        padding: 0 4px;
        border-radius: 6px;
        color: var(--textSecondary);
    }

    ${k} .inference-workbench-heading:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k}[data-list-focused="true"] .inference-workbench-heading[data-cursor="true"] {
        background: var(--ws-hover, var(--rowHover));
        color: var(--textPrimary);
    }

    ${k} .inference-workbench-group[data-active="true"] .inference-workbench-heading {
        color: var(--textPrimary);
    }

    ${k} .inference-workbench-leading {
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: inherit;
        opacity: 0.85;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: none;
    }

    ${k} .inference-workbench-leading:hover {
        background: var(--ws-active, var(--borderColorHover));
        color: var(--textPrimary);
        opacity: 1;
    }

    ${k} .inference-workbench-leading .icon-hover {
        display: none;
    }

    ${k} .inference-workbench-heading:hover .inference-workbench-leading .icon-default {
        display: none;
    }

    ${k} .inference-workbench-heading:hover .inference-workbench-leading .icon-hover {
        display: inline-flex;
    }

    ${k} .inference-workbench-title-btn {
        flex: 1;
        min-width: 0;
        height: 100%;
        padding: 0 4px;
        border: 0;
        background: transparent;
        color: inherit;
        display: flex;
        align-items: center;
        justify-content: flex-start;
        gap: 6px;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-align: left;
    }

    ${k} .inference-workbench-title {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 12px;
        font-weight: 600;
    }

    ${k} .inference-workbench-time {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: var(--warningMain);
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
    }

    ${k} .inference-workbench-empty {
        padding: 2px 8px 4px 30px;
        font-size: 12px;
        color: var(--textSecondary);
        opacity: 0.72;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }

    ${k} .inference-workbench-add {
        flex: none;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--textSecondary);
        opacity: 0.65;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    }

    ${k} .inference-workbench-heading:hover .inference-workbench-add {
        opacity: 1;
    }

    ${k} .inference-workbench-add:hover {
        background: var(--ws-active, var(--borderColorHover));
        color: var(--textPrimary);
    }

    ${k} .inference-thread-tabs {
        display: flex;
        flex-direction: column;
        gap: 3px;
    }

    ${k} .inference-thread-row {
        display: flex;
        align-items: center;
        gap: 2px;
        width: 100%;
        height: 30px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        box-sizing: border-box;
        transition: background-color 120ms ease, color 120ms ease;
    }

    ${k} .inference-thread-row > button:first-child {
        height: 100%;
    }

    ${k} .inference-thread-row:hover {
        background: var(--ws-hover, var(--rowHover));
        color: var(--textPrimary);
    }

    ${k} .inference-thread-row[data-active="true"] {
        background: var(--ws-active, var(--rowActive));
        color: var(--textPrimary);
    }

    ${k}[data-list-focused="true"] .inference-thread-row[data-cursor="true"]:not([data-active="true"]) {
        background: var(--ws-hover, var(--rowHover));
        color: var(--textPrimary);
    }
`);

const MAX_TEXT_ATTACHMENT_BYTES = 128 * 1024;
const PLAYGROUND_SCROLL_BOTTOM_THRESHOLD = 16;
const EMPTY_COMPACTIONS: PlaygroundCompactionRecord[] = [];
const PlaygroundProviderDomainContext = React.createContext("");
const PlaygroundImageAccessContext = React.createContext<PlaygroundSession | null>(null);
const PlaygroundImageOpenContext = React.createContext<(part: ChatMessagePart) => void>(() => undefined);
const PlaygroundThreadImagesContext = React.createContext<Map<string, ChatMessagePart>>(new Map());
const PlaygroundTranscriptionAvailableContext = React.createContext(false);
const PlaygroundTranscriptionCapabilitiesContext = React.createContext<string[]>([]);
const PlaygroundOpenThreadContext = React.createContext<((threadId: string) => void) | null>(null);

const playgroundImageModalStyle: ReactModal.Styles = {
    content: {
        position: "absolute",
        top: "50%",
        left: "50%",
        transform: "translate(-50%, -50%)",
        width: "min(1600px, calc(100vw - 32px))",
        height: "calc(100vh - 32px)",
        padding: 0,
        border: "1px solid var(--playground-border, var(--borderColor))",
        borderRadius: 12,
        background: "var(--backgroundDefault)",
        color: "var(--textPrimary)",
        outline: "none",
        overflow: "hidden",
    },
    overlay: {
        backgroundColor: "var(--modalShadow)",
        zIndex: 1000,
    },
};

function PlaygroundChatComposer({
    placeholder = "Ask anything",
    rows = 3,
    sendIcon = "heroArrowUp",
    disabled = false,
}: {
    placeholder?: string;
    rows?: number;
    sendIcon?: string;
    disabled?: boolean;
}): React.ReactNode {
        const store = usePlaygroundStore();
        const client = store.getClient();
        const state = usePlaygroundSelector(s => s);
        const keyboard = usePlaygroundKeyboard();
        const catalog = state.catalog;
        const currentThreadId = state.activeThreadId;
        const modelOptions = React.useMemo(() => textGenerationModelOptions(catalog), [catalog]);
        const selectedModel = state.selectedModelId;
        const selectedModelOption = modelOptions.find(option => option.key === selectedModel);
        const selectedCapabilities = modelCapabilities(catalog, selectedModel);
        const imageGenerationModel = catalog?.imageGenerationModel ?? "";
        const imageEditModel = catalog?.imageEditModel ?? "";
        const transcriptionModel = catalog?.transcriptionModel ?? "";
        const reasoningEfforts = React.useMemo(() => modelReasoningEfforts(catalog, selectedModel), [catalog, selectedModel]);
        const reasoningEffort = state.selectedReasoningEffort;
        const selectedReasoningEffort = reasoningEfforts.find(option => option.key === reasoningEffort);
        const workspace = state.activeThread?.workspace ?? emptyWorkspaceStatus(catalog?.providerId ?? "", state.draftWorkbenchId);
        const [localDraft, setLocalDraft] = React.useState(() => store.getDraft(currentThreadId));
        const previousThreadIdRef = React.useRef(currentThreadId);
        React.useEffect(() => {
            if (previousThreadIdRef.current !== currentThreadId) {
                previousThreadIdRef.current = currentThreadId;
                setLocalDraft(store.getDraft(currentThreadId));
            }
        }, [currentThreadId, store]);
        const composerRef = React.useRef<HTMLInputElement | null>(null);
        const modelTriggerWrapRef = React.useRef<HTMLDivElement | null>(null);
        const reasoningTriggerWrapRef = React.useRef<HTMLDivElement | null>(null);
        const composerFocusSeq = state.composerFocusSeq;
        const lastFocusSeqRef = React.useRef(composerFocusSeq);
        React.useEffect(() => {
            if (composerFocusSeq === lastFocusSeqRef.current) return;
            lastFocusSeqRef.current = composerFocusSeq;
            composerRef.current?.focus();
        }, [composerFocusSeq]);
        const composerPromptSeq = state.composerPromptSeq;
        const lastPromptSeqRef = React.useRef(composerPromptSeq);
        React.useEffect(() => {
            if (composerPromptSeq === lastPromptSeqRef.current) return;
            lastPromptSeqRef.current = composerPromptSeq;
            setLocalDraft(store.getDraft(currentThreadId));
            window.requestAnimationFrame(() => {
                const el = composerRef.current;
                if (!el) return;
                el.focus();
                const len = el.value.length;
                if (len > 0) el.setSelectionRange(len, len);
            });
        }, [composerPromptSeq]);
        React.useEffect(() => {
            const el = composerRef.current;
            if (!el) return;
            const len = el.value.length;
            if (len > 0) el.setSelectionRange(len, len);
        }, []);
        const value = localDraft;
        const setValue = React.useCallback((next: string) => {
            setLocalDraft(next);
            store.setDraft(currentThreadId, next);
        }, [currentThreadId, store]);
        const providerDomain = React.useContext(PlaygroundProviderDomainContext);
        const fileInputRef = React.useRef<HTMLInputElement | null>(null);
        const uploadCancelRef = React.useRef<Record<string, {cancelled: boolean; attachmentId: string | null}>>({});
        const [attachments, setAttachments] = React.useState<PlaygroundUploadAttachment[]>([]);
        const [dragActive, setDragActive] = React.useState(false);
        const [preparingWorkbench, setPreparingWorkbench] = React.useState(false);
        const [slashCursor, setSlashCursor] = React.useState(0);
        const [slashDismissedValue, setSlashDismissedValue] = React.useState<string | null>(null);
        const customization = usePlaygroundSelector(s => s.customization);
        const canSend = !disabled && !preparingWorkbench && value.trim() !== "" && attachments.every(attachment => attachment.status === "uploaded");
        const streaming = currentThreadId !== "" && (Boolean(state.activeThread?.loading) || state.loadingThreadIds.includes(currentThreadId));

        const stop = React.useCallback(() => {
            if (!streaming || !client) return;
            keyboard.clearEscapeStop();
            client.stopThread(currentThreadId);
        }, [client, currentThreadId, keyboard, streaming]);

        React.useEffect(() => {
            if (!streaming && keyboard.escapeStopArmed) {
                keyboard.clearEscapeStop();
            }
        }, [keyboard, streaming]);

        usePlaygroundShortcutAction("focusComposer", () => {
            composerRef.current?.focus();
        });

        usePlaygroundShortcutAction("attachFile", () => {
            if (disabled) return;
            fileInputRef.current?.click();
        }, !disabled);

        usePlaygroundShortcutAction("selectModel", () => {
            const trigger = modelTriggerWrapRef.current?.querySelector<HTMLElement>("button");
            trigger?.click();
        });

        usePlaygroundShortcutAction("selectReasoning", () => {
            const trigger = reasoningTriggerWrapRef.current?.querySelector<HTMLElement>("button");
            trigger?.click();
        }, reasoningEfforts.length > 0);

        usePlaygroundShortcutAction("stop", stop, streaming);

        const send = async () => {
            if (!canSend || !client) return;
            const trimmedValue = value.trim();
            const isSlashCommand = trimmedValue.startsWith("/");
            const slashCommand = isSlashCommand ? trimmedValue.split(/\s+/, 1)[0] : "";
            const isCompactionCommand = slashCommand === "/compact" || slashCommand === "/test-compaction" || slashCommand === "/test-compaction2";
            const isTestPromptCommand = slashCommand === "/test-question" || slashCommand === "/test-question1" || slashCommand === "/test-approval";
            if (isSlashCommand && slashCommand !== "/image" && slashCommand !== "/transcribe" && !isCompactionCommand && !isTestPromptCommand) {
                const command = slashCommand.slice(1).toLowerCase();
                const skillNames = new Set(
                    (customization?.skills ?? [])
                        .filter(skill => skill.overriddenBy === "")
                        .map(skill => skill.name.toLowerCase()),
                );
                let knownSkill = false;
                if (command === "skill") {
                    const rest = trimmedValue.slice(slashCommand.length).trim();
                    const name = rest === "" ? "" : rest.split(/\s+/, 1)[0].toLowerCase();
                    knownSkill = name !== "" && skillNames.has(name);
                } else {
                    knownSkill = skillNames.has(command);
                }
                if (!knownSkill) {
                    sendFailureNotification(`Unknown command "${slashCommand}". Messages starting with "/" are reserved for commands.`);
                    return;
                }
            }
            if (/^\/image(?:\s|$)/.test(trimmedValue) &&
                attachments.filter(attachment => attachment.kind === "image").length > 1) {
                sendFailureNotification("Attach one image when using /image.");
                return;
            }
            if (/^\/transcribe(?:\s|$)/.test(trimmedValue) && attachments.filter(attachment => attachment.kind === "audio").length > 1) {
                sendFailureNotification("Attach one audio file when using /transcribe.");
                return;
            }
            if (!isCompactionCommand && !isTestPromptCommand) {
                setPreparingWorkbench(true);
                const ready = await prepareWorkbenchForThread(workspace, state.workbenches, client, currentThreadId);
                setPreparingWorkbench(false);
                if (!ready) return;
            }
            const sentAttachments: PlaygroundSendAttachment[] = attachments
                .filter(attachment => attachment.kind === "text" || attachment.kind === "convertible" || attachment.attachmentId !== null)
                .map(attachment => ({
                    kind: attachment.kind === "convertible" ? "text" : attachment.kind,
                    attachmentId: attachment.attachmentId ?? "",
                    fileName: attachment.fileName,
                    url: attachment.attachmentId === null || attachment.kind === "convertible" ? "" : playgroundAttachmentUrl(providerDomain, attachment.attachmentId),
                    text: attachment.text,
                }));
            client.sendMessage(
                currentThreadId,
                state.activeThread?.workbenchId || state.draftWorkbenchId,
                selectedModel,
                reasoningEffort,
                value,
                "",
                "",
                sentAttachments,
            );
            setValue("");
            setAttachments([]);
            uploadCancelRef.current = {};
        };

        const removeAttachment = (localId: string) => {
            const cancelState = uploadCancelRef.current[localId];
            if (cancelState) {
                cancelState.cancelled = true;
                if (cancelState.attachmentId && client) {
                    void client.rpcDeleteAttachment(cancelState.attachmentId).catch(doNothing);
                }
                delete uploadCancelRef.current[localId];
            }
            setAttachments(current => current.filter(item => item.localId !== localId));
        };

        const uploadFile = async (file: File) => {
            const kind = await detectPlaygroundAttachmentKind(file);
            const rejection = playgroundAttachmentRejection(kind, selectedCapabilities, imageEditModel !== "", transcriptionModel !== "");
            if (rejection) {
                sendFailureNotification(rejection);
                return;
            }
            if (kind === "unsupported") return;

            if (kind === "text") {
                if (file.size > MAX_TEXT_ATTACHMENT_BYTES) {
                    sendFailureNotification("Text attachments must be 128 KiB or smaller.");
                    return;
                }
                const text = await file.text();
                const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
                setAttachments(current => [...current, {
                    localId,
                    kind,
                    attachmentId: null,
                    markdownAttachmentId: null,
                    fileName: file.name,
                    fileSize: file.size,
                    uploadedBytes: file.size,
                    status: "uploaded",
                    error: "",
                    text,
                }]);
                return;
            }

            if (!client) {
                sendFailureNotification("Not connected to the inference playground.");
                return;
            }

            const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const cancelState = {cancelled: false, attachmentId: null as string | null};
            uploadCancelRef.current[localId] = cancelState;
            setAttachments(current => [...current, {
                localId,
                kind,
                attachmentId: null,
                markdownAttachmentId: null,
                fileName: file.name,
                fileSize: file.size,
                uploadedBytes: 0,
                status: "uploading",
                error: "",
                text: "",
            }]);

            try {
                const attachmentId = await client.rpcCreateAttachment(file.name);
                if (attachmentId === "") throw new Error("Attachment upload failed: missing id");
                cancelState.attachmentId = attachmentId;
                setAttachments(current => current.map(item => item.localId === localId ? {...item, attachmentId} : item));

                if (cancelState.cancelled) {
                    await client.rpcDeleteAttachment(attachmentId);
                    return;
                }

                const reader = new ChunkedFileReader(file);
                while (!reader.isEof()) {
                    if (cancelState.cancelled) {
                        await client.rpcDeleteAttachment(attachmentId);
                        return;
                    }
                    const chunk = new Uint8Array(await reader.readChunk(512 * 1024));
                    await client.rpcAppendAttachmentChunk(attachmentId, chunk);
                    setAttachments(current => current.map(item => item.localId === localId ? {...item, uploadedBytes: reader.offset} : item));
                }

                if (cancelState.cancelled) {
                    await client.rpcDeleteAttachment(attachmentId);
                    return;
                }
                if (kind === "convertible") {
                    setAttachments(current => current.map(item => item.localId === localId ? {...item, status: "converting", uploadedBytes: file.size} : item));
                    const markdownAttachmentId = await client.rpcConvertAttachment(attachmentId);
                    if (markdownAttachmentId === "") throw new Error("Attachment conversion failed: missing markdown id");
                    if (cancelState.cancelled) {
                        await client.rpcDeleteAttachment(attachmentId);
                        return;
                    }
                    const markdownUrl = playgroundAttachmentUrl(providerDomain, markdownAttachmentId);
                    const markdownResp = await fetch(markdownUrl);
                    if (!markdownResp.ok) throw new Error("Attachment conversion failed: could not download markdown");
                    const text = await markdownResp.text();
                    setAttachments(current => current.map(item => item.localId === localId ? {...item, markdownAttachmentId, status: "uploaded", uploadedBytes: file.size, text} : item));
                    return;
                }
                setAttachments(current => current.map(item => item.localId === localId ? {...item, status: "uploaded", uploadedBytes: file.size} : item));
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                setAttachments(current => current.map(item => item.localId === localId ? {...item, status: "error", error: message} : item));
                sendFailureNotification(message);
            }
        };

        const onFilesSelected = (ev: React.ChangeEvent<HTMLInputElement>) => {
            const files = Array.from(ev.currentTarget.files ?? []);
            ev.currentTarget.value = "";
            for (const file of files) void uploadFile(file);
        };

        const uploadFiles = (files: File[]) => {
            if (disabled) return;
            for (const file of files) void uploadFile(file);
        };

        const slashQuery = React.useMemo(() => {
            if (!value.startsWith("/") || value.includes("\n") || /\s/.test(value)) return null;
            return value.slice(1).toLowerCase();
        }, [value]);

        const slashItems = React.useMemo(() => {
            if (slashQuery === null) return [];
            const items: Array<{
                id: string;
                command: string;
                description: string;
                badge?: string;
                kind: "skill" | "builtin" | "manage";
            }> = [];

            const activeSkills = (customization?.skills ?? []).filter(s => s.overriddenBy === "");
            for (const skill of activeSkills) {
                if (
                    slashQuery === ""
                    || skill.name.toLowerCase().includes(slashQuery)
                    || skill.description.toLowerCase().includes(slashQuery)
                ) {
                    items.push({
                        id: `skill:${skill.scope}:${skill.name}`,
                        command: `/${skill.name}`,
                        description: skill.description,
                        badge: skill.scopeLabel,
                        kind: "skill",
                    });
                }
            }

            const builtins: Array<{name: string; desc: string; enabled: boolean}> = [
                {name: "compact", desc: "Compact conversation history", enabled: true},
                {name: "image", desc: "Generate or edit an image", enabled: Boolean(imageGenerationModel || imageEditModel)},
                {name: "transcribe", desc: "Transcribe an attached audio file", enabled: Boolean(transcriptionModel)},
            ];
            for (const cmd of builtins) {
                if (!cmd.enabled) continue;
                if (slashQuery === "" || cmd.name.includes(slashQuery) || cmd.desc.toLowerCase().includes(slashQuery)) {
                    items.push({
                        id: `builtin:${cmd.name}`,
                        command: `/${cmd.name}`,
                        description: cmd.desc,
                        badge: "Command",
                        kind: "builtin",
                    });
                }
            }

            items.push({
                id: "manage:customization",
                command: "Manage skills & AGENTS.md",
                description: "Create or edit instructions and skills",
                kind: "manage",
            });
            return items;
        }, [customization, imageEditModel, imageGenerationModel, slashQuery, transcriptionModel]);

        const slashMenuOpen = !disabled && slashQuery !== null && slashDismissedValue !== value && slashItems.length > 0;

        React.useEffect(() => {
            setSlashCursor(0);
            if (slashDismissedValue !== null && slashDismissedValue !== value) {
                setSlashDismissedValue(null);
            }
        }, [slashDismissedValue, value]);

        const applySlashItem = React.useCallback((item: (typeof slashItems)[number]) => {
            if (item.kind === "manage") {
                if (value.trim() === "/") setValue("");
                setSlashDismissedValue(null);
                keyboard.openSettings("skills");
                return;
            }
            setValue(`${item.command} `);
            setSlashDismissedValue(null);
            window.requestAnimationFrame(() => composerRef.current?.focus());
        }, [keyboard, setValue, value]);

        const onPaste = (ev: React.ClipboardEvent) => {
            const files = Array.from(ev.clipboardData.files ?? []);
            if (files.length === 0) return;
            ev.preventDefault();
            uploadFiles(files);
        };

        const onDrop = (ev: React.DragEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
            setDragActive(false);
            uploadFiles(Array.from(ev.dataTransfer.files ?? []));
        };

        return (
            <Box
                className={`${ComposerActionButtonHoverClass} playground-composer-card`}
                data-playground-zone="composer"
                data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
                onDragEnter={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (!disabled) setDragActive(true);
                }}
                onDragOver={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                }}
                onDragLeave={(ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDragActive(false);
                }}
                onDrop={onDrop}
                style={{
                    position: "relative",
                    width: "100%",
                    flexShrink: 0,
                    display: "flex",
                    flexDirection: "column",
                    minHeight: 104,
                    border: dragActive ? "1px solid var(--primaryMain)" : undefined,
                    borderRadius: 16,
                    background: dragActive ? "var(--playground-hover, var(--dialogToolbar))" : "var(--playground-surface, var(--backgroundDefault))",
                    overflow: "visible",
                }}
            >
                <div className="playground-zone-corner-hint">
                    <PlaygroundShortcutHint action="focusComposer"/>
                </div>
                {slashMenuOpen ? (
                    <div className={PlaygroundSlashMenuClass} role="listbox" aria-label="Slash commands and skills">
                        {slashItems.map((item, idx) => (
                            <button
                                key={item.id}
                                type="button"
                                role="option"
                                aria-selected={idx === slashCursor}
                                className="slash-menu-item"
                                data-active={idx === slashCursor ? "true" : undefined}
                                data-manage={item.kind === "manage" ? "true" : undefined}
                                onMouseEnter={() => setSlashCursor(idx)}
                                onMouseDown={(ev) => {
                                    ev.preventDefault();
                                    applySlashItem(item);
                                }}
                            >
                                <div className="slash-menu-left">
                                    {item.kind === "manage" ? (
                                        <Icon name="heroCog6Tooth" size={14}/>
                                    ) : item.kind === "skill" ? (
                                        <Icon name="heroBookOpen" size={14}/>
                                    ) : (
                                        <Icon name="heroCommandLine" size={14}/>
                                    )}
                                    <span className="slash-menu-command">{item.command}</span>
                                    {item.description ? <span className="slash-menu-desc">{item.description}</span> : null}
                                </div>
                                {item.badge ? <span className="slash-menu-badge">{item.badge}</span> : null}
                            </button>
                        ))}
                    </div>
                ) : null}
                <input ref={fileInputRef} type="file" multiple style={{display: "none"}} onChange={onFilesSelected}/>
                <TextArea
                    resize={"none"}
                    rows={rows}
                    placeholder={placeholder}
                    value={value}
                    inputRef={composerRef}
                    onChange={(ev) => {
                        setValue(ev.currentTarget.value);
                    }}
                    onKeyDown={(ev) => {
                        if (slashMenuOpen && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                            if (ev.key === "ArrowDown") {
                                ev.preventDefault();
                                ev.stopPropagation();
                                setSlashCursor(prev => (prev + 1) % slashItems.length);
                                return;
                            }
                            if (ev.key === "ArrowUp") {
                                ev.preventDefault();
                                ev.stopPropagation();
                                setSlashCursor(prev => (prev - 1 + slashItems.length) % slashItems.length);
                                return;
                            }
                            if (ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey)) {
                                const selected = slashItems[slashCursor];
                                if (selected) {
                                    ev.preventDefault();
                                    ev.stopPropagation();
                                    applySlashItem(selected);
                                    return;
                                }
                            }
                            if (ev.key === "Escape") {
                                ev.preventDefault();
                                ev.stopPropagation();
                                setSlashDismissedValue(value);
                                return;
                            }
                        }
                        if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                            ev.preventDefault();
                            ev.stopPropagation();
                            void send();
                            return;
                        }
                        if (ev.key === "Escape" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                            ev.preventDefault();
                            ev.stopPropagation();
                            if (streaming) {
                                if (keyboard.armEscapeStop()) {
                                    stop();
                                }
                                return;
                            }
                            keyboard.focusZone("conversation");
                        }
                    }}
                    onPaste={onPaste}
                    style={{
                        resize: "none",
                        border: 0,
                        boxShadow: "none",
                        background: "transparent",
                        width: "100%",
                        minHeight: 0,
                        maxHeight: "30vh",
                        overflowY: "auto",
                        padding: "14px 16px 8px 16px",
                    }}
                />
                {attachments.length > 0 && (
                    <div style={{display: "flex", flexWrap: "wrap", gap: 8, padding: "0 10px 8px 10px"}}>
                        {attachments.map(attachment => (
                            <div key={attachment.localId} style={{minWidth: 0}}>
                                <AttachmentUploadCard
                                    attachment={attachment}
                                    onRemove={() => removeAttachment(attachment.localId)}
                                />
                            </div>
                        ))}
                    </div>
                )}
                {/^\/image(?:\s|$)/.test(value) ? (
                    <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                        {attachments.some(attachment => attachment.kind === "image")
                            ? `Edit image with ${playgroundModelTitle(catalog, imageEditModel) || "No image-edit default configured"}`
                            : `Generate image with ${playgroundModelTitle(catalog, imageGenerationModel) || "No image default configured"}`}
                    </div>
                ) : null}
                {/^\/transcribe(?:\s|$)/.test(value) ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                    Transcribe audio with {playgroundModelTitle(catalog, transcriptionModel) || "No transcription default configured"}
                </div> : null}
                {/^\/compact(?:\s|$)/.test(value.trimStart()) ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                    Compact conversation history. Optional: add focus instructions after /compact
                </div> : null}
                {/^\/test-approval(?:\s|$)/.test(value.trimStart()) ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                    Test approval dock: internet, expose_port, extend_time, folder_mount, init_script_update, workbench
                </div> : null}
                <div
                    style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        flexShrink: 0,
                        padding: "0 10px 10px 10px",
                    }}
                >
                    <Tooltip tooltipContentWidth={160} trigger={
                        <span style={{display: "inline-flex", alignItems: "center", gap: 4}}>
                            <button type="button" disabled={disabled} onClick={() => fileInputRef.current?.click()} className={ComposerActionButtonClass}>
                                <Icon name="heroPlus" size={18}/>
                            </button>
                            <PlaygroundShortcutHint action="attachFile"/>
                        </span>
                    }>
                        Attach file
                    </Tooltip>
                    <div ref={modelTriggerWrapRef} style={{display: "inline-flex", minWidth: 0}}>
                        <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                            items={modelOptions}
                            keys={["key", "value"]}
                            selected={selectedModelOption}
                            onSelect={(option) => {
                                store.setSelectedModel(option.key);
                                window.requestAnimationFrame(() => composerRef.current?.focus());
                            }}
                            dropdownWidth="340px"
                            dropdownVerticalGap={8}
                            elementHeight={42}
                            matchTriggerWidth={false}
                            showSearchField={modelOptions.length > 8}
                            trigger={
                                <ModelSelectorTrigger option={selectedModelOption} modelName={selectedModel}/>
                            }
                            RenderRow={(props) => (
                                <ModelSelectorOption
                                    option={props.element}
                                    selected={props.element?.key === selectedModel}
                                    onSelect={props.onSelect}
                                    dataProps={props.dataProps}
                                />
                            )}
                        />
                    </div>
                    <div style={{flex: 1}}/>
                    {streaming && keyboard.escapeStopArmed ? (
                        <span className="playground-escape-stop-pill">Press Esc again to stop</span>
                    ) : null}
                    {reasoningEfforts.length === 0 ? null : <div ref={reasoningTriggerWrapRef} style={{display: "inline-flex"}}>
                        <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                            items={reasoningEfforts}
                            keys={["key", "value"]}
                            selected={selectedReasoningEffort}
                            onSelect={option => {
                                store.setSelectedReasoningEffort(option.key);
                                window.requestAnimationFrame(() => composerRef.current?.focus());
                            }}
                            dropdownWidth="220px"
                            dropdownVerticalGap={8}
                            elementHeight={42}
                            matchTriggerWidth={false}
                            showSearchField={false}
                            trigger={<ReasoningEffortTrigger option={selectedReasoningEffort}/>}
                            RenderRow={props => <ReasoningEffortOption
                                option={props.element}
                                selected={props.element?.key === reasoningEffort}
                                onSelect={props.onSelect}
                                dataProps={props.dataProps}
                            />}
                        />
                    </div>}
                    <Tooltip tooltipContentWidth={80} trigger={
                        <span style={{display: "inline-flex", alignItems: "center", gap: 4}}>
                            {streaming ? (
                                <>
                                    <PlaygroundShortcutHint action="stop"/>
                                    <button type="button" onClick={stop}
                                            className={ComposerActionButtonClass}>
                                        <Icon name="heroStop" size={18}/>
                                    </button>
                                </>
                            ) : (
                                <button type="button" disabled={!canSend} onClick={() => void send()}
                                        className={ComposerActionButtonClass}>
                                    {preparingWorkbench
                                        ? <UcxSpinner size={16} color="currentColor"/>
                                        : <Icon name={sendIcon as any} size={18}/>}
                                </button>
                            )}
                        </span>
                    }>
                        {streaming ? "Stop" : preparingWorkbench ? "Starting workbench…" : "Send"}
                    </Tooltip>
                </div>
            </Box>
        );
}

type ThreadListItem = PlaygroundThreadSummary;
type ChatMessagePart = PlaygroundMessagePart;
type CompactionRecord = PlaygroundCompactionRecord;

type ChatMessageListItem = {
    role: string;
    content: string;
    parts: ChatMessagePart[];
};

type ChatMessageViewModel = {
    directImage: boolean;
    directTranscription: boolean;
    key: string;
    threadId: string;
    role: string;
    content: string;
    parts: ChatMessagePart[];
    displayParts: ChatMessagePart[];
    generatedAt: number;
    modelName: string;
    startedAt: number;
    firstTokenAt: number;
    finishedAt: number;
    generationMs: number;
    outputTokens: number;
    messageIndex: number;
    hidden: boolean;
};

const PLAYGROUND_SIDEBAR_WIDTH_KEY = "ucloud.inference.sidebarWidth";
const PLAYGROUND_SIDEBAR_DEFAULT_WIDTH = 280;
const PLAYGROUND_SIDEBAR_MIN_WIDTH = 220;
const PLAYGROUND_SIDEBAR_MAX_WIDTH = 480;

function readSavedSidebarWidth(): number {
    try {
        const raw = window.localStorage.getItem(PLAYGROUND_SIDEBAR_WIDTH_KEY);
        if (!raw) return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
        return Math.max(PLAYGROUND_SIDEBAR_MIN_WIDTH, Math.min(PLAYGROUND_SIDEBAR_MAX_WIDTH, Math.round(parsed)));
    } catch {
        return PLAYGROUND_SIDEBAR_DEFAULT_WIDTH;
    }
}

const PlaygroundWorkspaceClass = injectStyle("inference-playground-workspace", k => `
    ${k} {
        --sidebar-gap: 14px;
        display: flex;
        flex-direction: row;
        width: 100%;
        height: 100vh;
        min-height: 0;
        padding: 8px;
        gap: var(--sidebar-gap);
        box-sizing: border-box;
        background: var(--backgroundDefault);
        color: var(--textPrimary);
    }

    ${k} .playground-main {
        position: relative;
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
        display: flex;
        flex-direction: column;
    }

    ${k} .playground-reconnecting-pill {
        position: absolute;
        top: 8px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 10;
        padding: 4px 10px;
        border-radius: 999px;
        border: 1px solid var(--playground-border);
        background: var(--playground-panel);
        box-shadow: var(--defaultShadow);
    }

    ${k} .playground-conversation-header {
        flex-shrink: 0;
        width: 100%;
        height: 44px;
        padding: 1px 24px 0 24px;
        box-sizing: border-box;
    }

    ${k} .playground-conversation-header-inner {
        display: flex;
        align-items: center;
        gap: 10px;
        height: 100%;
        min-width: 0;
        border-bottom: 1px solid var(--playground-border);
    }

    ${k} .playground-conversation-title {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 14px;
        font-weight: 600;
        color: var(--textPrimary);
    }

    ${k} .playground-subagent-back-btn {
        height: 26px;
        padding: 0 8px;
        border: 1px solid var(--playground-border);
        border-radius: 6px;
        background: transparent;
        color: var(--textPrimary);
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        flex: none;
        transition: background-color 120ms ease, border-color 120ms ease;
    }

    ${k} .playground-subagent-back-btn:hover {
        background: var(--playground-hover);
        border-color: var(--playground-border-hover);
    }

    ${k} .playground-subagent-badge {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        background: var(--playground-hover);
        color: var(--textSecondary);
        font-size: 11px;
        font-weight: 600;
        flex: none;
    }

    ${k} .playground-subagent-status {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 22px;
        padding: 0 8px;
        border-radius: 999px;
        border: 1px solid var(--playground-border);
        font-size: 11px;
        font-weight: 500;
        color: var(--textSecondary);
        flex: none;
    }

    ${k} .playground-subagent-status[data-status="awaiting_approval"] {
        border-color: var(--warningMain);
        color: var(--warningMain);
    }

    ${k} .playground-subagent-status[data-status="failed"] {
        border-color: var(--errorMain);
        color: var(--errorMain);
    }

    ${k} .playground-subagent-interrupt-btn {
        height: 26px;
        padding: 0 8px;
        border: 1px solid var(--playground-border);
        border-radius: 6px;
        background: transparent;
        color: var(--errorMain);
        display: inline-flex;
        align-items: center;
        gap: 5px;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        flex: none;
    }

    ${k} .playground-subagent-interrupt-btn:hover {
        background: var(--playground-hover);
        border-color: var(--errorMain);
    }

    ${k} .playground-subagent-composer-notice {
        width: 100%;
        padding: 14px 16px;
        border: 1px solid var(--playground-border);
        border-radius: 16px;
        background: var(--playground-surface);
        color: var(--textSecondary);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        box-sizing: border-box;
    }

    ${k} .playground-conversation-pane {
        position: relative;
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        display: flex;
        flex-direction: column;
        outline: none;
    }

    ${k} .playground-conversation-pane[data-pane-active="true"] .playground-conversation-header-inner {
        border-bottom-color: var(--primaryMain);
    }

    ${k} .playground-conversation-scroll {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        scrollbar-gutter: stable both-edges;
        padding: 16px 24px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        outline: none;
    }

    ${k} .playground-approval-card:focus,
    ${k} .playground-approval-card:focus-within {
        border-color: var(--primaryMain) !important;
    }

    ${k} .playground-composer-card {
        border: 1px solid var(--playground-border, var(--borderColor));
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    ${k} .playground-composer-card[data-pane-active="true"] {
        border-color: var(--primaryMain);
    }

    ${k} .playground-subagent-composer-notice[data-pane-active="true"] {
        border-color: var(--primaryMain);
    }

    ${k} .playground-zone-corner-hint {
        position: absolute;
        top: 6px;
        right: 8px;
        z-index: 6;
        pointer-events: none;
    }

    ${k} .playground-escape-stop-pill {
        font-size: 11px;
        font-weight: 600;
        color: var(--warningMain);
        padding: 2px 8px;
        border-radius: 999px;
        border: 1px solid var(--warningMain);
        white-space: nowrap;
        flex: none;
    }

    ${k} .playground-sidebar {
        outline: none;
        transition: border-color 120ms ease;
    }

    ${k} .playground-sidebar[data-pane-active="true"] {
        border-color: var(--primaryMain);
    }

    ${k} .playground-tasks-popover {
        outline: none;
    }

    ${k} .playground-task-item[data-cursor="true"] {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .playground-conversation-column {
        width: 100%;
        max-width: 920px;
        margin: 0 auto;
        box-sizing: border-box;
    }

    ${k} .playground-conversation-scroll > .playground-conversation-column {
        flex: 1 0 auto;
        display: flex;
        flex-direction: column;
    }

    ${k} .playground-empty-state {
        flex: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        border: 1px dashed var(--playground-border);
        border-radius: 8px;
        color: var(--textSecondary);
        text-align: center;
        padding: 24px;
        box-sizing: border-box;
    }

    ${k} .playground-empty-state h3 {
        margin: 0;
        color: var(--textPrimary);
        font-size: 16px;
    }

    ${k} .playground-empty-state p {
        margin: 0;
        max-width: 420px;
        font-size: 13px;
        line-height: 1.5;
    }

    ${k} .playground-composer-outer {
        flex-shrink: 0;
        width: 100%;
        padding: 0 24px 10px 24px;
        box-sizing: border-box;
    }

    ${k} .playground-sidebar .vsidebar-header {
        height: 43px;
        padding: 5px 8px;
        box-sizing: border-box;
    }

    ${k} .playground-sidebar .vsidebar-scroll {
        padding: 12px 10px;
    }

    ${k} .playground-sidebar .vsidebar-footer {
        padding: 10px 14px;
    }

    ${k} .playground-sidebar-header-row {
        display: flex;
        align-items: center;
        gap: 4px;
        flex: 1;
        min-width: 0;
    }

    ${k} .playground-sidebar-header-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex: none;
    }

    ${k} .playground-sidebar-header-btn {
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: none;
        transition: background-color 120ms ease, color 120ms ease;
    }

    ${k} .playground-sidebar-header-btn:hover:not(:disabled) {
        background: var(--ws-hover, var(--rowHover));
        color: var(--textPrimary);
    }

    ${k} .playground-sidebar-header-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
    }

    ${k} .playground-sidebar-footer-inner {
        position: relative;
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 2px;
        box-sizing: border-box;
    }

    ${k} .playground-tasks-anchor {
        position: relative;
        width: 100%;
    }

    ${k} .playground-tasks-trigger {
        width: calc(100% + 12px);
        padding: 4px 6px;
        margin: -4px -6px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        display: flex;
        align-items: center;
        gap: 8px;
        text-align: left;
        font: inherit;
        font-size: 12px;
        cursor: pointer;
        box-sizing: border-box;
        transition: background-color 120ms ease;
    }

    ${k} .playground-tasks-trigger:hover,
    ${k} .playground-tasks-trigger[data-open="true"] {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .playground-tasks-trigger-head {
        display: flex;
        align-items: center;
        gap: 6px;
        font-weight: bold;
        flex: none;
    }

    ${k} .playground-tasks-trigger-counts {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        flex: 1;
        min-width: 0;
    }

    ${k} .playground-tasks-popover {
        position: absolute;
        bottom: calc(100% + 10px);
        right: 0;
        width: min(340px, calc(100vw - 24px));
        max-height: min(420px, 60vh);
        display: flex;
        flex-direction: column;
        border-radius: 10px;
        border: 1px solid var(--playground-border);
        background: var(--playground-panel);
        box-shadow: var(--defaultShadow);
        z-index: 40;
        overflow: hidden;
    }

    ${k} .playground-tasks-popover-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid var(--playground-border);
        font-size: 12px;
        font-weight: 600;
        color: var(--textPrimary);
    }

    ${k} .playground-tasks-list {
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 4px;
    }

    ${k} .playground-task-item {
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        transition: background-color 120ms ease, border-color 120ms ease;
    }

    ${k} .playground-task-item:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .playground-task-item[data-active="true"] {
        background: var(--ws-active, var(--rowActive));
        border-color: var(--playground-border);
    }

    ${k} .playground-task-row {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 8px;
    }

    ${k} .playground-task-main {
        flex: 1;
        min-width: 0;
        border: 0;
        padding: 0;
        background: transparent;
        color: inherit;
        text-align: left;
        cursor: pointer;
        display: flex;
        align-items: center;
        gap: 8px;
        font: inherit;
    }

    ${k} .playground-task-stop {
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--textSecondary);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: none;
    }

    ${k} .playground-task-stop:hover {
        background: var(--playground-hover);
        color: var(--errorMain);
    }

    ${k} .playground-task-details {
        padding: 0 8px 8px 30px;
        font-size: 11px;
        color: var(--textSecondary);
        word-break: break-word;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .threads-popover-toggle {
        display: none;
    }

    @media (max-width: 900px) {
        ${k} {
            --popOverWidth: min(360px, 100vw - var(--sidebarWidth, 0px) - 42px);
        }

        ${k} .playground-conversation-header {
            padding: 1px 12px 0 12px;
        }

        ${k} .playground-conversation-scroll {
            padding: 12px 12px;
        }

        ${k} .playground-composer-outer {
            padding: 0 12px 8px 12px;
        }

        ${k} .threads-popover-toggle {
            position: fixed;
            top: 20vh;
            display: block;
            right: -1px;
            width: 42px;
            cursor: pointer;
            height: 42px;
            border-top-left-radius: 12px;
            border-bottom-left-radius: 12px;
            background: var(--playground-panel);
            border: 1px solid var(--playground-border);
            padding-left: 8px;
            padding-top: 6px;
            z-index: 30;
            transition: right 0.25s cubic-bezier(0.5,1,0.5,1);
        }

        ${k} .threads-popover-toggle[data-open="true"] {
            right: calc(var(--popOverWidth) - 1px);
            border-right: 0;
        }

        ${k} .playground-sidebar {
            position: fixed;
            top: 0;
            right: calc(0px - var(--popOverWidth));
            width: var(--popOverWidth) !important;
            height: 100%;
            z-index: 29;
            border-radius: 8px 0 0 8px;
            transition: right 0.25s cubic-bezier(0.5,1,0.5,1);
        }

        ${k} .playground-sidebar[data-open="true"] {
            right: 0;
        }

        ${k} .playground-sidebar .vsidebar-resize-handle {
            display: none;
        }
    }

    @media (max-width: 500px) {
        ${k} {
            padding: 4px;
        }

        ${k} .playground-main .${ComposerActionButtonHoverClass} > div {
            overflow-x: scroll;
        }
    }
`);

function AttachmentUploadCard({attachment, onRemove}: {attachment: PlaygroundUploadAttachment; onRemove?: () => void}): React.ReactNode {
    const progress = attachment.fileSize <= 0 ? 100 : Math.min(100, Math.round((attachment.uploadedBytes / attachment.fileSize) * 100));
    const uploading = attachment.status === "uploading";
    return <div style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        maxWidth: 280,
        minWidth: 180,
        padding: "8px 10px",
        border: "1px solid var(--playground-border, var(--borderColor))",
        borderRadius: 10,
        background: "var(--playground-surface-raised, var(--dialogToolbar))",
    }}>
        <Icon name="heroDocument" size={18}/>
        <div style={{minWidth: 0, flex: 1}}>
            <div style={{fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis"}} title={attachment.fileName}>
                {attachment.fileName}
            </div>
            <div style={{fontSize: 11, color: "var(--textSecondary)"}}>
                {attachment.status === "error" ? attachment.error : attachment.status === "converting" ? "Extracting text" : uploading ? `${progress}% uploaded` : attachment.uploadedBytes === 0 ? null : `${sizeToString(attachment.uploadedBytes)}`}
            </div>
            {uploading && <div style={{height: 3, marginTop: 4, borderRadius: 999, background: "var(--borderColor)", overflow: "hidden"}}>
                <div style={{height: "100%", width: `${progress}%`, background: "var(--primaryMain)", transition: "width 120ms ease"}}/>
            </div>}
        </div>
        {onRemove ? <IconButton tooltip={"Remove attachment"} onClick={onRemove} icon={"heroTrash"} /> : null}
    </div>;
}

function MessageAttachmentCard({part}: {part: ChatMessagePart}): React.ReactNode {
    const kind = part.kind === "image" || part.kind === "video" || part.kind === "audio" ? part.kind : "text";
    return <div style={{display: "flex", flexDirection: "column", gap: 6, minWidth: 0}}><AttachmentUploadCard attachment={{
        localId: `${part.kind}-${part.url}-${part.fileName}`,
        kind,
        attachmentId: null,
        markdownAttachmentId: null,
        fileName: part.fileName || "Unknown",
        fileSize: 0,
        uploadedBytes: 0,
        status: part.status === "missing" ? "error" : "uploaded",
        error: part.status === "missing" ? "Source file unavailable. Attach it again." : "",
        text: part.text,
    }}/>
    </div>;
}

function playgroundRequestTranscription(client: PlaygroundClient | null, threadId: string, fileId: string, format: string): void {
    client?.transcribeAttachment(threadId, fileId, format);
}

async function playgroundFetchFile(url: string, signal?: AbortSignal): Promise<Blob> {
    if (!url) throw new Error("Reconnect to access this file.");
    const response = await fetch(url, {signal, credentials: "omit"});
    if (!response.ok) throw new Error("File unavailable. It may have been deleted.");
    return response.blob();
}

async function playgroundDownloadFile(url: string, filename: string): Promise<void> {
    const blob = await playgroundFetchFile(url);
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function playgroundAudioDuration(milliseconds: number): string {
    const seconds = Math.max(1, Math.round(milliseconds / 1000));
    const minutes = Math.floor(seconds / 60);
    const remainder = String(seconds % 60).padStart(2, "0");
    return minutes < 60 ? `${minutes}:${remainder}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${remainder}`;
}

function PlaygroundTranscriptPart({part, threadId, client}: {part: ChatMessagePart; threadId: string; client: PlaygroundClient | null}): React.ReactNode {
    const canTranscribe = React.useContext(PlaygroundTranscriptionAvailableContext);
    const capabilities = React.useContext(PlaygroundTranscriptionCapabilitiesContext);
    const [open, setOpen] = React.useState(false);
    const [text, setText] = React.useState<string | null>(null);
    const [error, setError] = React.useState("");
    React.useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setText(null);
        setError("");
        void playgroundFetchFile(part.url, controller.signal).then(blob => blob.text()).then(content => {
            if (!controller.signal.aborted) setText(content);
        }).catch(error => {if (!controller.signal.aborted) setError(error.message);});
        return () => controller.abort();
    }, [open, part.url]);
    const filename = `${part.fileName || "audio"}.${part.transcriptionFormat || "text"}.txt`;
    return <section style={{minWidth: 0, border: "1px solid var(--playground-border)", borderRadius: 10, padding: 14, marginBottom: 12, background: "var(--playground-surface-raised)"}}>
        <div style={{display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10}}>
            <Icon name="heroDocumentText" size={20}/>
            <strong style={{minWidth: 0, overflowWrap: "anywhere"}}>Transcript: {part.fileName}</strong>
            <span style={{fontSize: 12, color: "var(--textSecondary)"}}>Model: {part.modelName}</span>
            {(part.audioMilliseconds ?? 0) > 0 ? <span style={{fontSize: 12, color: "var(--textSecondary)"}}>Audio: {playgroundAudioDuration(part.audioMilliseconds!)}</span> : null}
        </div>
        {part.body ? <p role="status">{part.body}</p> : null}
        <div style={{display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10}}>
            <Button type="button" m={0} color="secondaryMain" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Hide transcript" : "View transcript"}</Button>
            {part.url ? <Button type="button" m={0} color="secondaryMain" onClick={() => void playgroundDownloadFile(part.url, filename).catch(error => sendFailureNotification(error.message))}>Download</Button> : null}
            {part.transcriptUrl && part.transcriptionFormat !== "text" ? <Button type="button" m={0} color="secondaryMain" onClick={() => void playgroundDownloadFile(part.transcriptUrl!, filename.replace(/\.txt$/, ".json")).catch(error => sendFailureNotification(error.message))}>Download JSON</Button> : null}
            {canTranscribe && part.fileId ? <>
                {capabilities.includes("SpeechToTextTimestamps") && part.transcriptionFormat !== "timestamps" && part.transcriptionFormat !== "speakers" ? <Button type="button" m={0} color="secondaryMain" onClick={() => playgroundRequestTranscription(client, threadId, part.fileId!, "timestamps")}>Add timestamps</Button> : null}
                {capabilities.includes("SpeechToTextSpeakerLabels") && part.transcriptionFormat !== "speakers" ? <Button type="button" m={0} color="secondaryMain" onClick={() => playgroundRequestTranscription(client, threadId, part.fileId!, "speakers")}>Add speaker labels</Button> : null}
            </> : null}
        </div>
        {open ? error ? <p role="alert">{error}</p> : text === null ? <UcxSpinner/> : <pre style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 420, overflowY: "auto", fontFamily: "inherit"}}>{text || "The ASR model returned no transcript text."}</pre> : null}
    </section>;
}

type ChatMessageNodeProps = {
    message: ChatMessageViewModel;
    modelOptions: PlaygroundOption[];
    currentModelId: string;
    client: PlaygroundClient | null;
};

function ModelSelectorTrigger({option, modelName}: {option?: PlaygroundOption; modelName: string}): React.ReactNode {
    const label = option?.value ?? (modelName || "Select model");
    const logoModelName = option?.key ?? modelName;

    return (
        <button
            type="button"
            style={{
                width: 300,
                maxWidth: "34vw",
                height: 34,
                border: 0,
                borderRadius: 999,
                background: "transparent",
                color: "inherit",
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "0 10px",
                cursor: "pointer",
                textAlign: "left",
            }}
        >
            <ModelInferenceLogo modelName={logoModelName}/>
            <span
                style={{
                    minWidth: 0,
                    flex: 1,
                    overflow: "hidden",
                    whiteSpace: "nowrap",
                    textOverflow: "ellipsis",
                    fontWeight: 600,
                }}
            >
                {label}
            </span>
            <PlaygroundShortcutHint action="selectModel"/>
            <Icon name="heroChevronDown" size={14}/>
        </button>
    );
}

function ModelSelectorOption({
    option,
    selected,
    onSelect,
    dataProps,
}: {
    option?: PlaygroundOption;
    selected: boolean;
    onSelect: () => void;
    dataProps?: Record<string, string>;
}): React.ReactNode {
    if (!option) return null;

    return (
        <div
            {...dataProps}
            data-active={selected.toString()}
            onClick={onSelect}
            style={{
                minHeight: 42,
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "7px 10px",
                color: "inherit",
                background: selected ? "var(--playground-hover, var(--rowHover))" : undefined,
            }}
        >
            <ModelInferenceLogo modelName={option.key}/>
            <span
                style={{
                    minWidth: 0,
                    flex: 1,
                    overflow: "hidden",
                    whiteSpace: "nowrap",
                    textOverflow: "ellipsis",
                    fontWeight: 500,
                }}
            >
                {option.value}
            </span>
            {selected ? <Icon name="heroCheck" size={16} color="successMain"/> : <span style={{width: 16}}/>}
        </div>
    );
}

function ReasoningEffortTrigger({option}: {option?: PlaygroundOption}): React.ReactNode {
    return <button
        type="button"
        title="Reasoning effort"
        style={{
            minWidth: 120,
            maxWidth: 200,
            height: 34,
            border: 0,
            borderRadius: 999,
            background: "transparent",
            color: "inherit",
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "0 10px",
            cursor: "pointer",
            textAlign: "left",
        }}
    >
        <span style={{minWidth: 0, flex: 1, whiteSpace: "nowrap", fontWeight: 600}}>{option?.value ?? "Reasoning"}</span>
        <PlaygroundShortcutHint action="selectReasoning"/>
        <Icon name="heroChevronDown" size={14}/>
    </button>;
}

function ReasoningEffortOption({option, selected, onSelect, dataProps}: {
    option?: PlaygroundOption;
    selected: boolean;
    onSelect: () => void;
    dataProps?: Record<string, string>;
}): React.ReactNode {
    if (!option) return null;
    return <div
        {...dataProps}
        data-active={selected.toString()}
        onClick={onSelect}
        style={{
            minHeight: 42,
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "7px 10px",
            color: "inherit",
            background: selected ? "var(--playground-hover, var(--rowHover))" : undefined,
        }}
    >
        <span style={{minWidth: 0, flex: 1, whiteSpace: "nowrap", fontWeight: 500}}>{option.value}</span>
        {selected ? <Icon name="heroCheck" size={16} color="successMain"/> : <span style={{width: 16}}/>}
    </div>;
}

function PlaygroundImagePart({part, inline = false, thumbnail = false}: {
    part: ChatMessagePart;
    inline?: boolean;
    thumbnail?: boolean;
}): React.ReactNode {
    const access = React.useContext(PlaygroundImageAccessContext);
    const openImage = React.useContext(PlaygroundImageOpenContext);
    const [fetchedSource, setFetchedSource] = React.useState("");
    const [failed, setFailed] = React.useState(false);
    const source = part.url || fetchedSource;
    React.useEffect(() => {
        setFailed(false);
        if (part.url) {
            setFetchedSource("");
            return;
        }
        setFetchedSource("");
        if (!part.imagePath || !access) return;
        const controller = new AbortController();
        let objectUrl = "";
        void fetch(`${access.connectTo}/images?path=${encodeURIComponent(part.imagePath)}`, {
            headers: {Authorization: `Bearer ${access.sessionToken}`},
            signal: controller.signal,
        }).then(async response => {
            if (!response.ok) throw new Error("Image unavailable");
            const blob = await response.blob();
            if (controller.signal.aborted) return;
            objectUrl = URL.createObjectURL(blob);
            setFetchedSource(objectUrl);
        }).catch(() => {
            if (!controller.signal.aborted) {
                setFailed(true);
            }
        });
        return () => {
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [access?.connectTo, access?.sessionToken, part.imagePath, part.url]);
    const content = failed ? (
        thumbnail
            ? <span role="status" title="Image unavailable"><Icon name="heroExclamationTriangle" size={14}/></span>
            : <span role="status">Image unavailable. The file may have been deleted.</span>
    ) : source ? (
        <button
            type="button"
            aria-label={`Open ${part.fileName || "image"}`}
            onClick={() => openImage(part)}
            style={{
                display: "inline-block",
                maxWidth: thumbnail ? undefined : "100%",
                width: thumbnail ? 144 : undefined,
                height: thumbnail ? 144 : undefined,
                padding: 0,
                border: 0,
                background: "transparent",
                cursor: "zoom-in",
                lineHeight: 0,
            }}
        >
            <img
                src={source}
                alt={part.fileName || "Image"}
                onError={() => setFailed(true)}
                style={{
                    display: "block",
                    maxWidth: thumbnail ? 144 : "100%",
                    width: thumbnail ? 144 : "auto",
                    height: thumbnail ? 144 : "auto",
                    maxHeight: thumbnail ? 144 : 540,
                    objectFit: thumbnail ? "cover" : "contain",
                    borderRadius: thumbnail ? 6 : 8,
                }}
            />
        </button>
    ) : (
        <UcxSpinner size={thumbnail ? 24 : 32}/>
    );
    if (thumbnail) {
        return <figure style={{
            margin: 0,
            width: 146,
            height: 146,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            border: "1px solid var(--playground-border, var(--borderColor))",
            borderRadius: 8,
            background: "var(--playground-surface, var(--backgroundDefault))",
            overflow: "hidden",
            flex: "none",
        }}>
            {content}
        </figure>;
    }
    if (inline) {
        return <span style={{display: "block", minWidth: 0, maxWidth: "100%"}}>{content}</span>;
    }
    return (
        <figure style={{margin: 0, minWidth: 0, maxWidth: "100%"}}>
            {content}
        </figure>
    );
}

function playgroundImageKey(part: ChatMessagePart): string {
    if (part.imageId) return part.imageId;
    return `${part.imagePath || ""}:${part.url || ""}:${part.fileName || ""}`;
}

const PlaygroundMarkdownImagePrefix = "#ucloud-image:";
const PlaygroundMarkdownVideoPrefix = "#ucloud-video:";

function playgroundIsVideoPath(path: string): boolean {
    const lower = path.toLowerCase();
    return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov") || lower.endsWith(".ogv");
}

function playgroundIsVideoPart(part: ChatMessagePart): boolean {
    return part.imagePath !== "" && (part.workspaceMimeType.startsWith("video/") || playgroundIsVideoPath(part.imagePath));
}

function PlaygroundVideoPart({part, inline = false}: {
    part: ChatMessagePart;
    inline?: boolean;
}): React.ReactNode {
    const [failed, setFailed] = React.useState(false);
    React.useEffect(() => {
        setFailed(false);
    }, [part.url]);
    const content = failed ? (
        <span role="status">Video unavailable. The file may have been deleted or the link expired.</span>
    ) : part.url ? (
        <video
            src={part.url}
            controls
            playsInline
            preload="metadata"
            aria-label={part.fileName || "Video"}
            onError={() => setFailed(true)}
            style={{
                display: "block",
                width: "100%",
                maxWidth: inline ? 640 : 480,
                maxHeight: 480,
                borderRadius: 8,
                background: "#000",
                border: "1px solid var(--playground-border, var(--borderColor))",
            }}
        />
    ) : (
        <UcxSpinner size={24}/>
    );
    if (inline) {
        return <span style={{display: "block", minWidth: 0, maxWidth: "100%", margin: "8px 0"}}>{content}</span>;
    }
    return (
        <figure style={{margin: 0, width: "min(480px, 100%)", maxWidth: "100%"}}>
            {content}
        </figure>
    );
}

function playgroundEmptyMessagePart(overrides: Partial<ChatMessagePart> & {kind: ChatMessagePart["kind"]}): ChatMessagePart {
    return {
        text: "",
        summary: "",
        body: "",
        open: false,
        fileName: "",
        url: "",
        toolName: "",
        status: "",
        imageId: "",
        imagePath: "",
        modelName: "",
        prompt: "",
        revisedPrompt: "",
        fileId: "",
        filePath: "",
        transcriptPath: "",
        transcriptUrl: "",
        transcriptionFormat: "",
        audioMilliseconds: 0,
        workspacePath: "",
        workspaceContainerPath: "",
        workspaceMimeType: "",
        interfaceName: "",
        interfaceJobId: "",
        interfacePort: 0,
        interfaceTls: false,
        interfacePath: "",
        ...overrides,
    };
}

function playgroundMarkdownImagePart(imagePath: string, alt: string): ChatMessagePart {
    return playgroundEmptyMessagePart({
        kind: "image",
        imagePath,
        fileName: alt || "Image",
    });
}

function playgroundMarkdownVideoPart(videoPath: string, alt: string): ChatMessagePart {
    return playgroundEmptyMessagePart({
        kind: "workspace_file",
        imagePath: videoPath,
        fileName: alt || "Video",
    });
}

function PlaygroundMarkdownImage({src, alt, parts}: {
    src: string;
    alt: string;
    parts: ChatMessagePart[];
}): React.ReactNode {
    const threadMediaByPath = React.useContext(PlaygroundThreadImagesContext);
    if (src.startsWith(PlaygroundMarkdownVideoPrefix)) {
        const videoPath = src.slice(PlaygroundMarkdownVideoPrefix.length);
        if (videoPath === "") return null;
        const part = parts.find(candidate =>
            candidate.imagePath === videoPath &&
            candidate.kind === "workspace_file"
        ) ?? threadMediaByPath.get(videoPath);
        return <PlaygroundVideoPart part={part ?? playgroundMarkdownVideoPart(videoPath, alt)} inline/>;
    }
    if (!src.startsWith(PlaygroundMarkdownImagePrefix)) return null;
    const imagePath = src.slice(PlaygroundMarkdownImagePrefix.length);
    if (imagePath === "") return null;
    const part = parts.find(candidate =>
        candidate.imagePath === imagePath &&
        (candidate.kind === "image" || candidate.kind === "workspace_file")
    ) ?? threadMediaByPath.get(imagePath);
    return <PlaygroundImagePart part={part ?? playgroundMarkdownImagePart(imagePath, alt)} inline/>;
}

function playgroundMarkdownImagePaths(parts: ChatMessagePart[]): Set<string> {
    const paths = new Set<string>();
    for (const part of parts) {
        if (part.kind !== "text") continue;
        if (!part.text.includes(PlaygroundMarkdownImagePrefix) && !part.text.includes(PlaygroundMarkdownVideoPrefix)) continue;
        for (const match of part.text.matchAll(/!\[[^\]]*\]\(\s*<?#ucloud-(?:image|video):([^)>\s]+)>?\s*\)/g)) {
            if (match[1]) paths.add(match[1]);
        }
    }
    return paths;
}

function PlaygroundAttachmentGallery({parts}: {parts: ChatMessagePart[]}): React.ReactNode {
    if (parts.length === 0) return null;
    return <div
        role="group"
        aria-label="Attachments"
        style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            marginTop: 8,
        }}
    >
        {parts.map((part, index) => playgroundIsVideoPart(part)
            ? <PlaygroundVideoPart
                key={part.imagePath || index}
                part={part}
            />
            : part.imagePath !== ""
            ? <PlaygroundImagePart
                key={part.imagePath || index}
                part={part}
                thumbnail
            />
            : <PlaygroundAttachmentFileTile
                key={part.workspacePath || part.filePath || index}
                part={part}
            />
        )}
    </div>;
}

function PlaygroundAttachmentFileTile({part}: {part: ChatMessagePart}): React.ReactNode {
    const filePath = part.workspacePath || part.filePath || "";
    const parentPath = filePath.includes("/")
        ? filePath.slice(0, filePath.lastIndexOf("/")) || "/"
        : "/";
    const label = part.fileName || part.workspaceContainerPath || "File";
    return <Link
        to={AppRoutes.files.path(parentPath)}
        title={part.workspaceContainerPath || filePath || label}
        style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            maxWidth: 200,
            height: 34,
            padding: "0 9px",
            border: "1px solid var(--playground-border, var(--borderColor))",
            borderRadius: 8,
            background: "var(--playground-surface, var(--backgroundDefault))",
            color: "var(--textSecondary)",
            textDecoration: "none",
            boxSizing: "border-box",
        }}
    >
        <Icon name="heroDocument" size={13}/>
        <span style={{
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 12,
        }}>
            {label}
        </span>
    </Link>;
}

function PlaygroundImageModal({images, activeKey, onClose, onSelect}: {
    images: ChatMessagePart[];
    activeKey: string | null;
    onClose: () => void;
    onSelect: (key: string) => void;
}): React.ReactNode {
    const activeIndex = activeKey === null ? -1 : images.findIndex(image => playgroundImageKey(image) === activeKey);
    const active = activeIndex >= 0 ? images[activeIndex] : null;
    const hasMultiple = images.length > 1;
    const imagesRef = React.useRef(images);
    const activeIndexRef = React.useRef(activeIndex);
    imagesRef.current = images;
    activeIndexRef.current = activeIndex;

    const selectRelative = React.useCallback((offset: number) => {
        const currentImages = imagesRef.current;
        const currentIndex = activeIndexRef.current;
        if (currentImages.length <= 1 || currentIndex < 0) return;
        const nextIndex = (currentIndex + offset + currentImages.length) % currentImages.length;
        onSelect(playgroundImageKey(currentImages[nextIndex]));
    }, [onSelect]);

    React.useEffect(() => {
        if (activeKey === null) return;
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === "ArrowLeft") selectRelative(-1);
            if (ev.key === "ArrowRight") selectRelative(1);
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [activeKey, selectRelative]);

    const download = React.useCallback(async () => {
        if (!active?.url) return;
        try {
            const response = await fetch(active.url);
            if (!response.ok) throw new Error("Could not download image");
            const blob = await response.blob();
            const objectUrl = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = objectUrl;
            anchor.download = active.fileName || "image.png";
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        } catch {
            window.open(active.url, "_blank", "noopener,noreferrer");
        }
    }, [active]);

    return <ReactModal
        isOpen={active !== null}
        onRequestClose={onClose}
        shouldCloseOnEsc
        shouldCloseOnOverlayClick
        ariaHideApp={false}
        style={playgroundImageModalStyle}
        contentLabel={active?.modelName || "Image"}
    >
        {active ? <div style={{display: "flex", flexDirection: "column", height: "100%"}}>
            <div style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                padding: "12px 16px",
                borderBottom: "1px solid var(--playground-border, var(--borderColor))",
                flexShrink: 0,
            }}>
                <div style={{minWidth: 0, flex: 1}}>
                    <div style={{fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
                        {active.modelName || "Image"}
                    </div>
                </div>
                <IconButton tooltip="Close" icon="heroXMark" onClick={onClose}/>
            </div>
            <div style={{
                position: "relative",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                minHeight: 0,
                flex: 1,
                padding: 16,
                background: "var(--playground-surface-raised, var(--dialogToolbar))",
            }}>
                {hasMultiple ? (
                    <div style={{
                        position: "absolute",
                        left: 8,
                        top: "50%",
                        transform: "translateY(-50%)",
                        borderRadius: 999,
                        border: "1px solid var(--playground-border, var(--borderColor))",
                        background: "var(--backgroundDefault)",
                    }}>
                        <IconButton tooltip="Previous image" icon="heroChevronLeft" onClick={() => selectRelative(-1)}/>
                    </div>
                ) : null}
                <img
                    src={active.url}
                    alt={active.fileName || "Image"}
                    style={{
                        display: "block",
                        width: "100%",
                        height: "100%",
                        maxWidth: "100%",
                        maxHeight: "100%",
                        objectFit: "contain",
                        borderRadius: 8,
                    }}
                />
                {hasMultiple ? (
                    <div style={{
                        position: "absolute",
                        right: 8,
                        top: "50%",
                        transform: "translateY(-50%)",
                        borderRadius: 999,
                        border: "1px solid var(--playground-border, var(--borderColor))",
                        background: "var(--backgroundDefault)",
                    }}>
                        <IconButton tooltip="Next image" icon="heroChevronRight" onClick={() => selectRelative(1)}/>
                    </div>
                ) : null}
            </div>
            <div style={{
                display: "flex",
                alignItems: "flex-end",
                gap: 16,
                padding: "12px 16px",
                borderTop: "1px solid var(--playground-border, var(--borderColor))",
                flexShrink: 0,
            }}>
                <div style={{
                    minWidth: 0,
                    flex: 1,
                    maxHeight: 160,
                    overflowY: "auto",
                    fontSize: 13,
                    whiteSpace: "pre-wrap",
                }}>
                    {active.prompt ? <div><strong>Prompt:</strong> {active.prompt}</div> : null}
                    {active.revisedPrompt ? <div><strong>Revised prompt:</strong> {active.revisedPrompt}</div> : null}
                </div>
                <Button onClick={download}>
                    <Icon name="heroArrowDownTray" size={16} mr={8}/>
                    Download
                </Button>
            </div>
        </div> : null}
    </ReactModal>;
}

const ChatMessageNode = React.memo(function ChatMessageNode({message, modelOptions, currentModelId, client}: ChatMessageNodeProps): React.ReactNode {
    if (message.hidden) return null;

    if (message.role === "user") {
        return (
            <Flex width="100%" justifyContent="flex-end" my={16} flexDirection="column" alignItems="flex-end" gap="6px">
                <div style={{maxWidth: "78%", borderRadius: 16, padding: "10px 14px", background: "var(--playground-user-bg, var(--secondaryMain))", color: "var(--playground-user-text, var(--textPrimary))", overflowWrap: "anywhere", display: "flex", flexDirection: "column", gap: 8}}>
                    {message.displayParts.map((part, idx) => {
                        if (part.kind === "image") {
                            return <PlaygroundImagePart key={idx} part={part}/>;
                        }
                        if (part.kind === "video" || part.kind === "audio" || part.kind === "attachment") {
                            return <MessageAttachmentCard key={idx} part={part}/>;
                        }
                        return <span key={idx} style={{whiteSpace: "pre-wrap"}}>{part.text}</span>;
                    })}
                </div>
                <Flex className={ComposerActionButtonHoverClass} alignItems="center" gap="8px" color="textSecondary" fontSize="12px">
                    <span>{formatTimeOfDay(message.generatedAt)}</span>
                    <CopyButton onClick={() => copyToClipboard(message.content)}/>
                </Flex>
            </Flex>
        );
    }

    const responseFinished = message.finishedAt > 0;
    const selectedModelOption = modelOptions.find(option => option.key === message.modelName) ?? modelOptions.find(option => option.key === currentModelId);
    const regenerateModelLabel = selectedModelOption?.value ?? message.modelName;

    return (
        <Flex flexDirection="column" gap="4px" width="100%" my={16}>
            {renderMessageParts(message.parts, !responseFinished, message.threadId, client)}
            {!responseFinished ? null : (
                <Flex className={ComposerActionButtonHoverClass} alignItems="center" gap="8px" color="textSecondary" fontSize="12px" flexWrap="wrap">
                    {message.content ? <CopyButton onClick={() => copyToClipboard(message.content)}/> : null}
                    {message.directImage || message.directTranscription ? (
                        <IconButton
                            tooltip={message.directTranscription ? "Run transcription again" : "Generate again"}
                            icon="heroArrowPath"
                            onClick={() => client?.regenerateThread(message.threadId, "", message.messageIndex)}
                        />
                    ) : (
                        <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                            items={modelOptions}
                            keys={["key", "value"]}
                            selected={selectedModelOption}
                            onSelect={(option) => client?.regenerateThread(message.threadId, option.key, message.messageIndex)}
                            dropdownWidth="340px"
                            dropdownVerticalGap={8}
                            elementHeight={42}
                            matchTriggerWidth={false}
                            showSearchField={modelOptions.length > 8}
                            trigger={
                                <IconButton
                                    tooltip={<>
                                        <div>Regenerate</div>
                                        <div style={{fontStyle: "italic"}}>Used: {regenerateModelLabel}</div>
                                    </>}
                                    icon="heroArrowPath"
                                    onClick={doNothing}
                                />
                            }
                            RenderRow={(props) => (
                                <ModelSelectorOption
                                    option={props.element}
                                    selected={props.element?.key === selectedModelOption?.key}
                                    onSelect={props.onSelect}
                                    dataProps={props.dataProps}
                                />
                            )}
                        />
                    )}
                    {message.directImage || message.directTranscription ? (
                        <span>{formatResponseDuration(message.startedAt, message.finishedAt)}</span>
                    ) : (
                        <Tooltip
                            tooltipContentWidth={240}
                            trigger={
                                <span>{formatResponseDuration(message.startedAt, message.finishedAt)}</span>
                            }
                        >
                            <div style={{display: "flex", flexDirection: "column", gap: 4, textAlign: "left"}}>
                                <span>Time to first token: {formatDuration(message.firstTokenAt > 0 && message.startedAt > 0 ? message.firstTokenAt - message.startedAt : 0)}</span>
                                <span>Model time: {formatDuration(message.generationMs)}</span>
                                <span>Output tokens: {message.outputTokens || "Unknown"}</span>
                                <span>Finished: {formatTimeOfDay(message.finishedAt)}</span>
                            </div>
                        </Tooltip>
                    )}
                    {!message.directImage && !message.directTranscription ? (
                        <span>{formatTokensPerSecond(message.outputTokens, message.generationMs)}</span>
                    ) : null}
                </Flex>
            )}
        </Flex>
    );
}, areChatMessageNodePropsEqual);

function areChatMessageNodePropsEqual(prev: ChatMessageNodeProps, next: ChatMessageNodeProps): boolean {
    if (prev.message === next.message) return prev.client === next.client;
    if (prev.client !== next.client || !chatMessageViewModelEqual(prev.message, next.message)) return false;
    if (prev.message.role === "user" && next.message.role === "user") return true;
    if (!playgroundOptionsEqual(prev.modelOptions, next.modelOptions)) return false;
    if (prev.message.modelName !== "" && next.message.modelName !== "") return true;
    return prev.currentModelId === next.currentModelId;
}

function formatTimeOfDay(ms: number): string {
    if (ms <= 0) return "Unknown time";
    const date = new Date(ms);
    return isToday(date) ? format(date, "HH:mm") : format(date, "yyyy-MM-dd HH:mm");
}

function formatResponseDuration(startedAt: number, finishedAt: number): string {
    if (startedAt <= 0 || finishedAt <= 0) return "Response time unknown";
    return formatDuration(finishedAt - startedAt);
}

function formatDuration(ms: number): string {
    if (ms <= 0) return "Unknown";
    if (ms < 1000) return `${formatNumber(Math.round(ms))} ms`;
    if (ms < 60_000) return `${formatNumber(ms / 1000, {precision: 1, removeTrailingZeros: true})} s`;
    const totalSeconds = Math.round(ms / 1000);
    if (ms < 3_600_000) {
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return seconds === 0 ? `${formatNumber(minutes)}m` : `${formatNumber(minutes)}m ${formatNumber(seconds)}s`;
    }
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return minutes === 0 ? `${formatNumber(hours)}h` : `${formatNumber(hours)}h ${formatNumber(minutes)}m`;
}

function formatTokensPerSecond(outputTokens: number, generationMs: number): string {
    if (outputTokens <= 0 || generationMs <= 0) return "Unknown";
    return `${formatNumber(outputTokens / (generationMs / 1000), {precision: 1})} tok/s`;
}

const StreamingMarkdownPart = React.memo(function StreamingMarkdownPart({text, streaming, parts}: {
    text: string;
    streaming: boolean;
    parts: ChatMessagePart[];
}): React.ReactNode {
    const partsRef = React.useRef(parts);
    partsRef.current = parts;
    const image = React.useCallback((src: string, alt: string) => (
        <PlaygroundMarkdownImage src={src} alt={alt} parts={partsRef.current}/>
    ), []);
    if (!streaming) return <MarkdownDocument text={text} image={image}/>;

    const stableText = stableStreamingMarkdownPrefix(text);
    return <MarkdownDocument text={stableText} image={image}/>;
}, (prev, next) => {
    if (prev.text !== next.text || prev.streaming !== next.streaming) return false;
    if (!next.text.includes(PlaygroundMarkdownImagePrefix) && !next.text.includes(PlaygroundMarkdownVideoPrefix)) return true;
    return prev.parts === next.parts;
});

const ToolDisplayNames: Record<string, string> = {
    transcribe_file: "Transcribing audio",
    generate_image: "Generating image",
    edit_image: "Editing image",
    bash: "Shell",
    read: "Read file",
    write: "Wrote file",
    edit: "Edited file",
    glob: "Found files",
    grep: "Searched files",
    process: "Process",
    web_fetch: "Fetching web page",
    request_internet_access: "Requesting internet access",
    propose_workbench: "Proposing workbench",
    request_folder_mount: "Requesting folder mount",
    request_extend_time: "Requesting time extension",
    attach_job_file: "Attaching job file",
    expose_port: "Exposing port",
    close_port: "Closing port",
    spawn_subagent: "Spawning sub-agent",
    subagent: "Managing sub-agents",
    question: "Asking user",
    skill: "Loading skill",
    workbench_start: "Starting workbench job",
};

const ToolIcons: Record<string, IconName> = {
    transcribe_file: "heroMusicalNote",
    generate_image: "heroPhoto",
    edit_image: "heroPhoto",
    bash: "heroCommandLine",
    read: "heroDocumentText",
    write: "heroDocumentPlus",
    edit: "heroPencilSquare",
    glob: "heroFolderOpen",
    grep: "heroMagnifyingGlass",
    process: "heroCog6Tooth",
    web_fetch: "heroGlobeEuropeAfrica",
    request_internet_access: "heroGlobeEuropeAfrica",
    propose_workbench: "heroBriefcase",
    request_folder_mount: "heroFolderPlus",
    request_extend_time: "heroClock",
    attach_job_file: "heroDocumentArrowDown",
    expose_port: "heroGlobeEuropeAfrica",
    close_port: "heroGlobeEuropeAfrica",
    spawn_subagent: "heroCpuChip",
    subagent: "heroQueueList",
    question: "heroQuestionMarkCircle",
    skill: "heroBookOpen",
    workbench_start: "heroServer",
};

function renderMessageParts(parts: ChatMessagePart[], streaming: boolean, threadId: string, client: PlaygroundClient | null): React.ReactNode[] {
    const result: React.ReactNode[] = [];
    const attachments: ChatMessagePart[] = [];
    if (parts.length === 0) {
        if (streaming) {
            result.push(<TraceGroup key="trace-waiting" parts={parts} streaming={streaming} waitingForResponse/>);
        }
        return result;
    }
    const hasText = parts.some(part => part.kind === "text" && part.text.trim() !== "");
    const thinkingStreaming = streaming && !hasText;
    const referencedImages = playgroundMarkdownImagePaths(parts);
    for (let index = 0; index < parts.length;) {
        const part = parts[index];
        if (part.kind === "transcript") {
            result.push(<PlaygroundTranscriptPart key={part.transcriptPath || index} part={part} threadId={threadId} client={client}/>);
            index++;
            continue;
        }
        if (part.kind === "compaction") {
            result.push(<PlaygroundCompactionPart key={`compaction-${index}`} part={part}/>);
            index++;
            continue;
        }
        if (part.kind === "image") {
            result.push(<PlaygroundImagePart key={part.imageId || part.imagePath || index} part={part}/>);
            index++;
            continue;
        }
        if (part.kind === "workspace_interface") {
            result.push(<WorkspaceInterfacePart
                key={`iface-${part.interfaceJobId}-${part.interfaceName}-${part.interfacePort}-${index}`}
                jobId={part.interfaceJobId}
                name={part.interfaceName}
                port={part.interfacePort}
                tls={part.interfaceTls}
                path={part.interfacePath}
            />);
            index++;
            continue;
        }
        if (part.kind === "workspace_file") {
            const imagePath = part.imagePath || "";
            if (imagePath !== "" && referencedImages.has(imagePath)) {
                index++;
                continue;
            }
            if (!streaming) attachments.push(part);
            index++;
            continue;
        }
        if (part.kind === "thinking" || part.kind === "tool") {
            const start = index;
            const activity: ChatMessagePart[] = [];
            while (index < parts.length) {
                const next = parts[index];
                if (next.kind === "thinking" || next.kind === "tool") {
                    activity.push(next);
                    index++;
                    continue;
                }
                if (next.kind === "workspace_file") {
                    const imagePath = next.imagePath || "";
                    if (!(imagePath !== "" && referencedImages.has(imagePath)) && !streaming) {
                        attachments.push(next);
                    }
                    index++;
                    continue;
                }
                break;
            }
            result.push(
                <TraceGroup
                    key={`trace-${start}`}
                    parts={activity}
                    streaming={thinkingStreaming}
                    waitingForResponse={streaming && !parts.slice(index).some(part =>
                        part.kind === "thinking" ||
                        part.kind === "tool" ||
                        (part.kind === "text" && part.text.trim() !== "") ||
                        part.kind === "image" ||
                        part.kind === "workspace_interface" ||
                        part.kind === "transcript" ||
                        part.kind === "audio"
                    )}
                />
            );
            continue;
        }
        result.push(<StreamingMarkdownPart
            key={index}
            text={part.text}
            streaming={streaming && part.status !== "completed"}
            parts={parts}
        />);
        index++;
    }
    if (attachments.length > 0) {
        result.push(<PlaygroundAttachmentGallery key="attachment-gallery" parts={attachments}/>);
    }
    return result;
}

function TraceGroup({parts, streaming, waitingForResponse}: {
    parts: ChatMessagePart[];
    streaming: boolean;
    waitingForResponse: boolean;
}): React.ReactNode {
    const [expanded, setExpanded] = React.useState(false);
    const indexed = parts.map((part, index) => ({part, index}));
    const toolRunning = parts.some(part => tracePartRunning(part, streaming));
    const showSpinner = toolRunning || waitingForResponse;
    const rows = expanded ? indexed : [];
    const headerStyle: React.CSSProperties = {
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "5px 8px",
        marginLeft: -8,
        marginBottom: rows.length > 0 ? 6 : 0,
        border: 0,
        background: "transparent",
        color: "var(--textSecondary)",
        fontSize: 13,
        lineHeight: 1.4,
        textAlign: "left",
    };
    return <div style={{display: "flex", flexDirection: "column", margin: "12px 0"}}>
        {parts.length === 0 ? (
            waitingForResponse ? <div
                className={TraceRowClass}
                style={{...headerStyle, cursor: "default"}}
            >
                <TraceSummaryIconCluster types={[]} showSpinner/>
            </div> : null
        ) : (
            <button
                type="button"
                aria-expanded={expanded}
                data-playground-trace-toggle="true"
                onClick={() => setExpanded(value => !value)}
                className={TraceRowClass}
                style={{...headerStyle, cursor: "pointer"}}
            >
                <TraceSummaryIconCluster types={traceGroupTypes(parts)} showSpinner={showSpinner}/>
                <span style={{
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                }}>
                    <AnimatedTraceSummaryText text={traceGroupSummary(parts, streaming)}/>
                </span>
                <span style={{flex: 1}}/>
                <Icon name={expanded ? "heroChevronDown" : "heroChevronRight"} size={14}/>
            </button>
        )}
        {rows.map(({part, index}, rowIndex) => (
            <TraceRow
                key={`${part.kind}-${index}-${part.toolName || ""}`}
                part={part}
                kind={part.kind === "thinking" ? "thinking" : "tool"}
                streaming={streaming}
                isLast={rowIndex === rows.length - 1}
            />
        ))}
    </div>;
}

function AnimatedTraceSummaryText({text}: {text: string}): React.ReactNode {
    const [fromText, setFromText] = React.useState(text);
    const [toText, setToText] = React.useState(text);

    React.useEffect(() => {
        if (text === toText) return;
        setFromText(toText);
        setToText(text);
    }, [text, toText]);

    const change = traceSummaryNumberChange(fromText, toText);
    if (!change) return <>{toText}</>;
    return <>
        {change.prefix}
        <span className={TraceSummaryNumberClass}>
            <span key={`old-${change.from}`} className="trace-summary-number-old">{change.from}</span>
            <span key={`new-${change.to}`} className="trace-summary-number-new">{change.to}</span>
        </span>
        {change.suffix}
    </>;
}

function traceSummaryNumberChange(from: string, to: string): {
    prefix: string;
    from: string;
    to: string;
    suffix: string;
} | null {
    if (from === to) return null;
    let prefix = 0;
    while (prefix < from.length && prefix < to.length && from[prefix] === to[prefix]) prefix++;
    let suffix = 0;
    while (
        suffix < from.length - prefix &&
        suffix < to.length - prefix &&
        from[from.length - 1 - suffix] === to[to.length - 1 - suffix]
    ) {
        suffix++;
    }
    const oldNumber = from.slice(prefix, from.length - suffix);
    const newNumber = to.slice(prefix, to.length - suffix);
    if (!/^\d+$/.test(oldNumber) || !/^\d+$/.test(newNumber) || oldNumber === newNumber) return null;
    return {
        prefix: from.slice(0, prefix),
        from: oldNumber,
        to: newNumber,
        suffix: from.slice(from.length - suffix),
    };
}

function tracePartRunning(part: ChatMessagePart, streaming: boolean): boolean {
    return part.status === "running" || (part.kind === "thinking" && part.status === "" && streaming);
}

function traceGroupSummary(parts: ChatMessagePart[], streaming: boolean): string {
    if (parts.length === 1) return tracePartTitle(parts[0], streaming);
    const counts = new Map<string, number>();
    let hasThinking = false;
    for (const part of parts) {
        if (part.kind === "thinking") {
            hasThinking = true;
            continue;
        }
        const name = (part.toolName || part.summary || "").trim();
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const clauses = Array.from(counts, ([name, count]) => traceSummaryClause(name, count));
    if (clauses.length === 0 && hasThinking) clauses.push("thought");
    if (clauses.length === 0) return "Completed";
    const summary = clauses.length === 1 ? clauses[0] : `${clauses.slice(0, -1).join(", ")} and ${clauses[clauses.length - 1]}`;
    return summary.charAt(0).toUpperCase() + summary.slice(1);
}

function traceGroupTypes(parts: ChatMessagePart[]): string[] {
    const types: string[] = [];
    for (const part of parts) {
        const type = part.kind === "thinking" ? "thinking" : (part.toolName || part.summary || "").trim();
        if (type !== "" && !types.includes(type)) types.push(type);
    }
    return types;
}

function TraceSummaryIconCluster({types, showSpinner}: {types: string[]; showSpinner: boolean}): React.ReactNode {
    if (types.length === 0 && !showSpinner) return null;
    const visibleTypeCount = showSpinner ? 2 : 3;
    const shown = types.slice(0, visibleTypeCount);
    const hidden = types.length - shown.length;
    const offset = showSpinner ? 1 : 0;
    return <span
        className={TraceSummaryClusterClass}
        title={[showSpinner ? "Working" : "", ...types.map(type => type === "thinking" ? "Thought" : toolDisplayName(type))].filter(Boolean).join(", ")}
    >
        {showSpinner ? <span className="trace-summary-chip" data-depth={0}>
            <UcxSpinner size={11}/>
        </span> : null}
        {shown.map((type, index) => {
            const icon = type === "thinking" ? "heroSparkles" : toolIcon(type);
            return <span key={type} className="trace-summary-chip" data-depth={index + offset}>
                <Icon name={icon as any} size={11}/>
            </span>;
        })}
        {hidden > 0 ? <span className="trace-summary-chip trace-summary-more" data-depth={shown.length + offset}>+{hidden}</span> : null}
    </span>;
}

function traceSummaryClause(name: string, count: number): string {
    switch (name) {
        case "bash": return `ran ${traceSummaryCount(count, "command")}`;
        case "read": return `read ${traceSummaryCount(count, "file")}`;
        case "write": return `wrote ${traceSummaryCount(count, "file")}`;
        case "edit": return `edited ${traceSummaryCount(count, "file")}`;
        case "glob": return count === 1 ? "searched for files" : `searched for files ${formatNumber(count)} times`;
        case "grep": return count === 1 ? "searched file contents" : `searched file contents ${formatNumber(count)} times`;
        case "process": return `managed ${traceSummaryCount(count, "process", "processes")}`;
        case "spawn_subagent": return `spawned ${traceSummaryCount(count, "sub-agent")}`;
        case "subagent": return `checked ${traceSummaryCount(count, "sub-agent")}`;
        case "attach_job_file": return `attached ${traceSummaryCount(count, "file")}`;
        case "expose_port": return `exposed ${traceSummaryCount(count, "port")}`;
        case "close_port": return `closed ${traceSummaryCount(count, "port")}`;
        case "workbench_start": return "started the workbench job";
        case "web_fetch": return `fetched ${traceSummaryCount(count, "page")}`;
        case "propose_workbench": return `proposed ${traceSummaryCount(count, "workbench", "workbenches")}`;
        case "request_folder_mount": return `requested ${traceSummaryCount(count, "folder mount")}`;
        case "request_extend_time": return count === 1 ? "requested more time" : `requested ${formatNumber(count)} time extensions`;
        case "request_internet_access": return count === 1 ? "requested internet access" : `requested internet access ${formatNumber(count)} times`;
        case "question": return `asked ${traceSummaryCount(count, "question")}`;
        case "skill": return count === 1 ? "invoked a skill" : `invoked ${formatNumber(count)} skills`;
        case "transcribe_file": return count === 1 ? "transcribed audio" : `transcribed audio ${formatNumber(count)} times`;
        case "generate_image": return count === 1 ? "generated an image" : `generated ${formatNumber(count)} images`;
        case "edit_image": return count === 1 ? "edited an image" : `edited ${formatNumber(count)} images`;
        default: return count === 1 ? `used ${toolDisplayName(name)}` : `used ${toolDisplayName(name)} ${formatNumber(count)} times`;
    }
}

function traceSummaryCount(count: number, singular: string, plural = `${singular}s`): string {
    return count === 1 ? `a ${singular}` : `${formatNumber(count)} ${plural}`;
}

function TraceRow({part, kind, streaming, isLast}: {
    part: ChatMessagePart;
    kind: "thinking" | "tool";
    streaming: boolean;
    isLast: boolean;
}): React.ReactNode {
    const error = part.status === "error";
    const running = tracePartRunning(part, streaming);
    const [open, setOpen] = React.useState(false);
    const openThread = React.useContext(PlaygroundOpenThreadContext);
    const subagentThreadId = kind === "tool" ? traceSubagentThreadId(part) : "";
    const title = tracePartTitle(part, streaming);
    const icon = error ? "heroExclamationTriangle" : kind === "thinking" ? "heroSparkles" : toolIcon(part.toolName || part.summary);
    const body = (part.body || part.text).trim();
    return <div style={{display: "grid", gridTemplateColumns: "22px minmax(0, 1fr)", columnGap: 12}}>
        <div style={{display: "flex", justifyContent: "center", position: "relative", paddingTop: 1}}>
            <div style={{
                position: "absolute",
                top: 0,
                bottom: isLast ? "calc(100% - 23px)" : 0,
                width: 1,
                background: "var(--playground-border, var(--borderColor))",
            }}/>
            <span style={{
                position: "relative",
                width: 22,
                height: 22,
                borderRadius: 999,
                border: "1px solid var(--playground-border, var(--borderColor))",
                background: "var(--playground-surface, var(--backgroundDefault))",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: error ? "var(--errorMain)" : running ? "var(--warningMain)" : "var(--textSecondary)",
            }}>
                {running ? <UcxSpinner size={13}/> : <Icon name={icon as any} size={13}/>}
            </span>
        </div>
        <div style={{minWidth: 0, paddingBottom: 8}}>
            <div style={{display: "flex", alignItems: "center", gap: 2}}>
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpen(value => !value)}
                    className={TraceRowClass}
                    style={{
                        flex: 1,
                        minWidth: 0,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "2px 4px",
                        marginLeft: -4,
                        border: 0,
                        background: "transparent",
                        color: "inherit",
                        cursor: "pointer",
                        textAlign: "left",
                    }}
                >
                    <span style={{
                        fontWeight: 500,
                        fontSize: 13,
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                    }}>
                        {title}
                    </span>
                    <span style={{flex: 1}}/>
                    <Icon name={open ? "heroChevronDown" : "heroChevronRight"} size={14}/>
                </button>
                {subagentThreadId !== "" && openThread ? (
                    <TooltipV2 tooltip="Open sub-agent">
                        <button
                            type="button"
                            aria-label="Open sub-agent"
                            className={TraceRowClass}
                            onClick={ev => {
                                ev.stopPropagation();
                                openThread(subagentThreadId);
                            }}
                            style={{
                                flex: "none",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                padding: 4,
                                border: 0,
                                background: "transparent",
                                color: "var(--textSecondary)",
                                cursor: "pointer",
                            }}
                        >
                            <Icon name="heroArrowUpRight" size={14}/>
                        </button>
                    </TooltipV2>
                ) : null}
            </div>
            {open ? (
                <div style={{
                    padding: "6px 0 4px",
                    color: "var(--textSecondary)",
                    fontSize: 13,
                    whiteSpace: "normal",
                    overflowWrap: "anywhere",
                    maxHeight: 320,
                    overflowY: "auto",
                }}>
                    {kind === "thinking" ? (
                        body === "" ? <UcxSpinner/> : <div style={{whiteSpace: "pre-wrap"}}>{part.body}</div>
                    ) : (
                        <ToolPartBody part={part} body={body}/>
                    )}
                </div>
            ) : null}
        </div>
    </div>;
}

function tracePartTitle(part: ChatMessagePart, streaming: boolean): string {
    const running = tracePartRunning(part, streaming);
    if (part.kind === "thinking") return running ? "Thinking" : "Thought";
    return traceToolTitle(part, running, part.status === "error");
}

function traceToolTitle(part: ChatMessagePart, running: boolean, error: boolean): string {
    const name = (part.toolName || part.summary || "tool").trim();
    if (name === "bash" && !running && !error) {
        const args = toolJson(part.text);
        if (args?.background === true) return "Started background process";
    }
    if (name === "skill") {
        const args = toolJson(part.text);
        const skillName = toolText(args, "name");
        const file = toolText(args, "file");
        if (file !== "") {
            if (error) return "Failed to read skill file";
            if (running) return "Reading skill file";
            return `Read skill file ${file}`;
        }
        const suffix = skillName !== "" ? ` /${skillName}` : "";
        if (error) return `Failed to load skill${suffix}`;
        if (running) return `Loading skill${suffix}`;
        return `Invoked skill${suffix}`;
    }
    if (error) {
        switch (name) {
            case "transcribe_file": return "Failed to transcribe audio";
            case "generate_image": return "Failed to generate image";
            case "edit_image": return "Failed to edit image";
            case "bash": return "Command failed";
            case "read": return "Failed to read file";
            case "write": return "Failed to write file";
            case "edit": return "Failed to edit file";
            case "glob": return "Failed to find files";
            case "grep": return "Failed to search files";
            case "process": return "Process command failed";
            case "spawn_subagent": return "Failed to spawn sub-agent";
            case "subagent": return "Sub-agent request failed";
            case "web_fetch": return "Failed to fetch web page";
            case "propose_workbench": return "Workbench proposal failed";
            case "attach_job_file": return "Failed to attach job file";
            case "expose_port": return "Failed to expose port";
            case "close_port": return "Failed to close port";
            case "workbench_start": return "Failed to start workbench job";
            case "request_folder_mount": return "Folder mount request failed";
            case "request_extend_time": return "Time extension request failed";
            case "request_internet_access": return "Internet access request failed";
            case "question": return "Question failed";
            case "skill": return "Failed to load skill";
            default: return `Failed to run ${toolDisplayName(name)}`;
        }
    }
    if (running) {
        switch (name) {
            case "transcribe_file": return "Transcribing audio";
            case "generate_image": return "Generating image";
            case "edit_image": return "Editing image";
            case "bash": return "Running command";
            case "read": return "Reading file";
            case "write": return "Writing file";
            case "edit": return "Editing file";
            case "glob": return "Finding files";
            case "grep": return "Searching files";
            case "process": return "Managing process";
            case "spawn_subagent": return "Spawning sub-agent";
            case "subagent": return "Waiting on sub-agent";
            case "web_fetch": return "Fetching web page";
            case "propose_workbench": return "Proposing workbench";
            case "attach_job_file": return "Attaching job file";
            case "expose_port": return "Exposing port";
            case "close_port": return "Closing port";
            case "workbench_start": return "Starting workbench job";
            case "request_folder_mount": return "Requesting folder mount";
            case "request_extend_time": return "Requesting time extension";
            case "request_internet_access": return "Requesting internet access";
            case "question": return "Asking user";
            case "skill": return "Loading skill";
            default: return `Running ${toolDisplayName(name)}`;
        }
    }
    switch (name) {
        case "transcribe_file": return "Transcribed audio";
        case "generate_image": return "Generated image";
        case "edit_image": return "Edited image";
        case "bash": return "Ran command";
        case "read": return "Read file";
        case "write": return "Wrote file";
        case "edit": return "Edited file";
        case "glob": return "Found files";
        case "grep": return "Searched files";
        case "process": return "Managed process";
        case "spawn_subagent": return "Spawned sub-agent";
        case "subagent": return "Checked sub-agent";
        case "web_fetch": return "Fetched web page";
        case "propose_workbench": return "Proposed workbench";
        case "attach_job_file": return "Attached job file";
        case "expose_port": return "Exposed port";
        case "close_port": return "Closed port";
        case "workbench_start": return "Started workbench job";
        case "request_folder_mount": return "Requested folder mount";
        case "request_extend_time": return "Requested more time";
        case "request_internet_access": return "Requested internet access";
        case "question": return "Asked user";
        case "skill": return "Invoked skill";
        default: return `Used ${toolDisplayName(name)}`;
    }
}

function ToolPartBody({part, body}: {part: ChatMessagePart; body: string}): React.ReactNode {
    if (part.toolName === "workbench_start") {
        return body === "" ? <UcxSpinner/> : <div style={{whiteSpace: "pre-wrap"}}>{body}</div>;
    }
    const output = toolOutput(body);
    const argumentsValue = toolArguments(part);
    const value = output.value;
    const rawResult = toolJson(toolResult(body));
    if (part.toolName === "bash") {
        if (rawResult && argumentsValue?.background === true && !output.error) {
            return <ProcessToolResult argumentsValue={argumentsValue} result={rawResult}/>;
        }
        return <BashToolResult command={toolArgument(part)} output={output.text}/>;
    }

    if (part.toolName === "web_fetch") {
        const error = output.error || (part.status === "error" ? toolSection(body, "Error:") || output.text || "Tool failed without an error message." : "");
        return <WebFetchToolResult argumentsValue={argumentsValue} result={value} error={error} running={part.status === "running"}/>;
    }

    if (part.toolName === "process" && rawResult) {
        return <ProcessToolResult argumentsValue={argumentsValue} result={rawResult}/>;
    }

    if (part.toolName === "skill" && value) {
        return <SkillToolResult argumentsValue={argumentsValue} result={value}/>;
    }

    if (output.error || part.status === "error") {
        return <CodeSnippet lang="text">{output.error || toolSection(body, "Error:") || output.text || "Tool failed without an error message."}</CodeSnippet>;
    }

    if (value) {
        switch (part.toolName) {
            case "read": return <ReadToolResult argumentsValue={argumentsValue} result={value}/>;
            case "write": return <WriteToolResult argumentsValue={argumentsValue} result={value}/>;
            case "edit": return <EditToolResult argumentsValue={argumentsValue} result={value}/>;
            case "glob": return <MatchesToolResult result={value}/>;
            case "grep": return <MatchesToolResult result={value}/>;
        }
    }

    if (!value) {
        if (part.status === "running") {
            return <UcxSpinner />;
        }
        return <CodeSnippet lang="text">{output.text || "The tool returned no content."}</CodeSnippet>;
    }

    return <CodeSnippet lang="json">{JSON.stringify(value, null, 2)}</CodeSnippet>;
}

function SkillToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const name = toolText(result, "name") || toolText(argumentsValue, "name");
    const file = toolText(result, "file") || toolText(argumentsValue, "file");
    const scope = toolText(result, "scope");
    const description = toolText(result, "description");
    const content = toolText(result, "content");
    const files = toolList(result, "files").filter((item): item is string => typeof item === "string");
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "Skill", value: name !== "" ? `/${name}` : ""},
            {label: "Scope", value: scope},
            {label: "File", value: file},
        ]}/>
        {description !== "" ? <span>{description}</span> : null}
        {content !== "" ? <CodeSnippet lang="text">{content}</CodeSnippet> : null}
        {files.length > 0 ? <ToolFields fields={[{label: "Companion files", value: files.join(", ")}]}/> : null}
    </div>;
}

function ReadToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {    const path = toolText(result, "path", "file_path", "filePath") || toolText(argumentsValue, "path", "file_path", "filePath");
    const content = toolText(result, "content", "text");
    const start = toolNumber(result, "start_line", "startLine");
    const count = toolNumber(result, "lines", "line_count", "lineCount");
    const total = toolNumber(result, "total_lines", "totalLines");
    const end = toolNumber(result, "end_line", "endLine") ?? (start !== null && count !== null && count > 0 ? start + count - 1 : null);
    const lines = start !== null && end !== null && end >= start
        ? total !== null ? `${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}` : `${formatNumber(start)}-${formatNumber(end)}`
        : total !== null ? formatNumber(total) : "";
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "Path", value: path},
            {label: "Lines", value: lines},
        ]}/>
        {content === "" ? <span>The tool returned no content.</span> : <CodeSnippet lang="text">{content}</CodeSnippet>}
    </div>;
}

function WriteToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const path = toolText(result, "path", "file_path", "filePath") || toolText(argumentsValue, "path", "file_path", "filePath");
    const bytes = toolNumber(result, "bytes", "bytes_written", "bytesWritten", "size");
    const created = result.created === true;
    const diff = toolText(result, "diff");
    const diffTruncated = result.diff_truncated === true;
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "Path", value: path},
            {label: "Action", value: created ? "Created" : "Updated"},
            {label: "Bytes", value: bytes === null ? "" : formatNumber(bytes)},
        ]}/>
        {diff === "" ? (diffTruncated ? <span>Diff unavailable for this file.</span> : null) : <CodeSnippet lang="diff">{diff}</CodeSnippet>}
    </div>;
}

function EditToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const path = toolText(result, "path", "file_path", "filePath") || toolText(argumentsValue, "path", "file_path", "filePath");
    const replacements = toolNumber(result, "replacements", "replacement_count", "replacementCount", "replacements_made", "replacementsMade");
    const diff = toolText(result, "diff");
    const preview = toolText(result, "preview", "patch") || toolText(argumentsValue, "new_string", "newString");
    const diffTruncated = result.diff_truncated === true;
    const display = diff || preview;
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "Path", value: path},
            {label: "Replacements", value: replacements === null ? "" : formatNumber(replacements)},
        ]}/>
        {display === "" ? (diffTruncated ? <span>Diff unavailable for this file.</span> : null) : <CodeSnippet lang={diff ? "diff" : "text"}>{display}</CodeSnippet>}
    </div>;
}

function MatchesToolResult({result}: {result: ToolJson}): React.ReactNode {
    const matches = toolList(result, "matches", "files", "paths").flatMap(item => {
        if (typeof item === "string") return [item];
        if (!item || typeof item !== "object" || Array.isArray(item)) return [];
        const match = item as ToolJson;
        const path = toolText(match, "path", "file", "file_path", "filePath");
        const line = toolNumber(match, "line", "line_number", "lineNumber");
        const text = toolText(match, "text", "line_text", "lineText", "content", "match");
        const location = [path, line === null ? "" : formatNumber(line)].filter(Boolean).join(":");
        const lineText = [location, text].filter(Boolean).join(": ");
        return lineText === "" ? [] : [lineText];
    });
    if (matches.length === 0) return <span>No matches.</span>;
    return <CodeSnippet lang="text">{matches.join("\n")}</CodeSnippet>;
}

function ProcessToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const processes = jsonList(result.processes);
    if (processes.length > 0) {
        const lines = processes.map(process => {
            const id = toolText(process, "id", "process_id", "processId");
            const status = toolText(process, "status");
            const command = toolText(process, "command");
            return [id, status, command].filter(Boolean).join(": ");
        }).filter(line => line !== "");
        return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
            <ToolFields fields={[{label: "Processes", value: formatNumber(processes.length)}]}/>
            <CodeSnippet lang="text">{lines.join("\n")}</CodeSnippet>
        </div>;
    }

    const info = toolObject(result, "info");
    const status = toolText(result, "status", "state") || toolText(info, "status");
    const processId = toolText(result, "process_id", "processId") || toolText(info, "id", "pid") || toolText(argumentsValue, "process_id", "processId");
    const stdout = toolText(result, "stdout", "output");
    const stderr = toolText(result, "stderr");
    const exitCode = toolNumber(result, "exit_code", "exitCode") ?? toolNumber(info, "exit_code", "exitCode");
    const showExitCode = exitCode !== null && status !== "running";
    if (status === "" && processId === "" && stdout === "" && stderr === "" && exitCode === null) {
        return <CodeSnippet lang="json">{JSON.stringify(result, null, 2)}</CodeSnippet>;
    }
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "Status", value: status},
            {label: "Process ID", value: processId},
            {label: "Exit code", value: showExitCode ? formatNumber(exitCode) : ""},
        ]}/>
        {stdout === "" ? null : <CodeSnippet lang="text">{stdout}</CodeSnippet>}
        {stderr === "" ? null : <CodeSnippet lang="text">{stderr}</CodeSnippet>}
    </div>;
}

function BashToolResult({command, output}: {command: string; output: string}): React.ReactNode {
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        {command === "" ? null : <CodeSnippet lang="bash">{`$ ${command}`}</CodeSnippet>}
        {output === "" ? null : <CodeSnippet lang="text">{output}</CodeSnippet>}
    </div>;
}

function WebFetchToolResult({argumentsValue, result, error, running}: {argumentsValue: ToolJson | null; result: ToolJson | null; error: string; running: boolean}): React.ReactNode {
    const content = stringValueFrom(result?.content);
    const format = stringValueFrom(result?.format) || stringValueFrom(argumentsValue?.format) || "markdown";
    const cursor = stringValueFrom(result?.next_cursor);
    const query = stringValueFrom(result?.query) || stringValueFrom(argumentsValue?.query);
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        <ToolFields fields={[
            {label: "URL", value: stringValueFrom(result?.url) || stringValueFrom(argumentsValue?.url)},
            {label: "HTTP status", value: result ? String(numberValueFrom(result.status) ?? "") : ""},
            {label: "Query", value: query},
        ]}/>
        {query && result?.query_matched === false ? <span>No sections matched the query. Showing document content instead.</span> : null}
        {error ? <CodeSnippet lang="text">{error}</CodeSnippet> : running && content.trim() === "" ? <UcxSpinner /> : content.trim() === "" ? <span>The tool returned no content.</span> : <CodeSnippet lang={format === "markdown" ? "markdown" : "html"}>{content}</CodeSnippet>}
        {result?.download_truncated === true ? <span>The download reached its size limit. The page content is incomplete.</span> : null}
        {cursor ? <span>More page content is available.</span> : result?.truncated === true && result?.download_truncated !== true ? <span>Content was truncated.</span> : null}
    </div>;
}

function ToolFields({fields}: {fields: {label: string; value: string}[]}): React.ReactNode {
    return <div style={{display: "flex", flexWrap: "wrap", gap: "4px 12px", fontSize: 12}}>
        {fields.filter(field => field.value !== "").map(field => <span key={field.label}><strong>{field.label}:</strong> {field.value}</span>)}
    </div>;
}

type ToolJson = Record<string, unknown>;

function toolJson(value: string): ToolJson | null {
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function stringValueFrom(value: unknown): string {
    return typeof value === "string" ? value : "";
}

function numberValueFrom(value: unknown): number | null {
    return typeof value === "number" ? value : null;
}

function toolText(value: ToolJson | null, ...keys: string[]): string {
    if (!value) return "";
    for (const key of keys) {
        const item = value[key];
        if (typeof item === "string" && item !== "") return item;
        if (typeof item === "number") return String(item);
    }
    return "";
}

function toolNumber(value: ToolJson | null, ...keys: string[]): number | null {
    if (!value) return null;
    for (const key of keys) {
        const item = numberValueFrom(value[key]);
        if (item !== null) return item;
    }
    return null;
}

function toolList(value: ToolJson | null, ...keys: string[]): unknown[] {
    if (!value) return [];
    for (const key of keys) {
        const item = value[key];
        if (Array.isArray(item)) return item;
    }
    return [];
}

function toolObject(value: ToolJson | null, key: string): ToolJson | null {
    if (!value) return null;
    const item = value[key];
    return item && typeof item === "object" && !Array.isArray(item) ? item as ToolJson : null;
}

function jsonList(value: unknown): ToolJson[] {
    return Array.isArray(value) ? value.filter((item): item is ToolJson => !!item && typeof item === "object" && !Array.isArray(item)) : [];
}

function toolArgument(part: ChatMessagePart, key = "command"): string {
    return stringValueFrom(toolArguments(part)?.[key]);
}

function toolArguments(part: ChatMessagePart): ToolJson | null {
    return toolJson(part.text) ?? toolJson(toolSection(part.body, "Arguments:"));
}

function toolOutput(body: string): {value: ToolJson | null; text: string; error: string} {
    const result = toolResult(body);
    const envelope = toolJson(result);
    const stdout = stringValueFrom(envelope?.stdout);
    const value = toolJson(stdout) ?? envelope;
    const failure = stringValueFrom(envelope?.error) || stringValueFrom(value?.error) ||
        (envelope?.timed_out === true ? "Tool timed out." : "") ||
        toolSection(body, "Error:");
    const stderr = stringValueFrom(envelope?.stderr);
    const error = failure ? [failure, stderr].filter(Boolean).join("\n\n") : stdout.trim() === "" ? stderr : "";
    return {value, text: stdout || result, error};
}

function toolSection(body: string, marker: string): string {
    const start = body.indexOf(`${marker}\n`);
    if (start < 0) return "";
    const contentStart = start + marker.length + 1;
    const end = ["Result:\n", "Error:\n"].map(section => body.indexOf(section, contentStart)).filter(index => index >= 0)[0] ?? body.length;
    return body.slice(contentStart, end).trim();
}

function toolResult(body: string): string {
    const resultMarker = "Result:\n";
    const errorMarker = "Error:\n";
    const resultStart = body.indexOf(resultMarker);
    const errorStart = body.indexOf(errorMarker);
    if (resultStart >= 0) return body.slice(resultStart + resultMarker.length, errorStart >= 0 ? errorStart : undefined).trim();
    if (errorStart >= 0) return body.slice(errorStart + errorMarker.length).trim();
    return "";
}

function traceSubagentThreadId(part: ChatMessagePart): string {
    const name = (part.toolName || part.summary || "").trim();
    if (name !== "spawn_subagent" && name !== "subagent") return "";
    const body = (part.body || part.text).trim();
    const fromResult = toolText(toolOutput(body).value, "subagent_id");
    if (fromResult !== "") return fromResult;
    return toolText(toolArguments(part), "subagent_id");
}

function toolIcon(name: string): IconName {
    return ToolIcons[name.trim()] ?? "heroCodeBracket";
}

function toolDisplayName(name: string): string {
    const key = name.trim();
    if (ToolDisplayNames[key]) return ToolDisplayNames[key];
    return key.split("_").filter(Boolean).map(capitalizeToolWord).join(" ") || "Tool";
}

function capitalizeToolWord(word: string): string {
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

type StreamingMarkdownStackItem = {
    kind: "fence" | "inlineCode" | "emphasis" | "linkText" | "linkUrl" | "heading";
    marker?: string;
};

function stableStreamingMarkdownPrefix(text: string): string {
    const stack: StreamingMarkdownStackItem[] = [];
    let stableIndex = 0;
    let lineStart = 0;

    const top = () => stack[stack.length - 1];
    const updateStable = (idx: number) => {
        if (stack.length === 0) stableIndex = idx;
    };

    for (let i = 0; i < text.length; i++) {
        const current = top();

        if (current?.kind === "fence") {
            if (i === lineStart && isFenceAt(text, i)) {
                i = consumeLine(text, i);
                stack.pop();
                updateStable(i);
                lineStart = i;
                i--;
                continue;
            }
            if (text[i] === "\n") lineStart = i + 1;
            continue;
        }

        if (current?.kind === "heading") {
            if (text[i] === "\n") {
                stack.pop();
                lineStart = i + 1;
                updateStable(i + 1);
            }
            continue;
        }

        if (current?.kind === "inlineCode") {
            if (text.startsWith(current.marker ?? "`", i)) {
                i += (current.marker?.length ?? 1) - 1;
                stack.pop();
                updateStable(i + 1);
            }
            if (text[i] === "\n") lineStart = i + 1;
            continue;
        }

        if (current?.kind === "emphasis") {
            if (current.marker && text.startsWith(current.marker, i) && !isEscaped(text, i)) {
                i += current.marker.length - 1;
                stack.pop();
                updateStable(i + 1);
            }
            if (text[i] === "\n") lineStart = i + 1;
            continue;
        }

        if (current?.kind === "linkText") {
            if (text[i] === "]" && !isEscaped(text, i)) {
                stack.pop();
                if (text[i + 1] === "(") {
                    stack.push({kind: "linkUrl"});
                    i++;
                } else {
                    updateStable(i + 1);
                }
            }
            if (text[i] === "\n") lineStart = i + 1;
            continue;
        }

        if (current?.kind === "linkUrl") {
            if (text[i] === ")" && !isEscaped(text, i)) {
                stack.pop();
                updateStable(i + 1);
            }
            if (text[i] === "\n") lineStart = i + 1;
            continue;
        }

        if (i === lineStart && isFenceAt(text, i)) {
            stack.push({kind: "fence", marker: markdownFenceMarkerAt(text, i)});
            i = consumeLine(text, i);
            lineStart = i;
            i--;
            continue;
        }

        if (i === lineStart && isAtxHeadingAt(text, i)) {
            stack.push({kind: "heading"});
            continue;
        }

        if (text[i] === "`" && !isEscaped(text, i)) {
            const marker = text.startsWith("``", i) ? "``" : "`";
            stack.push({kind: "inlineCode", marker});
            i += marker.length - 1;
            continue;
        }

        const emphasisMarker = markdownEmphasisMarkerAt(text, i);
        if (emphasisMarker) {
            stack.push({kind: "emphasis", marker: emphasisMarker});
            i += emphasisMarker.length - 1;
            continue;
        }

        if (text[i] === "[" && !isEscaped(text, i)) {
            if (text[i - 1] === "!") stableIndex = Math.max(0, i - 1);
            stack.push({kind: "linkText"});
            continue;
        }

        if (text[i] === "\n") lineStart = i + 1;
        updateStable(i + 1);
    }

    const current = top();
    if (current?.kind === "fence") {
        return text.trimEnd();
    }

    return text.slice(0, stableIndex).trimEnd();
}

function isFenceAt(text: string, idx: number): boolean {
    return /^\s*(```|~~~)/.test(text.slice(idx, Math.min(text.length, idx + 16)));
}

function markdownFenceMarkerAt(text: string, idx: number): string {
    const match = text.slice(idx, Math.min(text.length, idx + 16)).match(/^\s*(```|~~~)/);
    return match?.[1] ?? "```";
}

function isAtxHeadingAt(text: string, idx: number): boolean {
    return /^ {0,3}#{1,6}(\s|$)/.test(text.slice(idx, Math.min(text.length, idx + 10)));
}

function consumeLine(text: string, idx: number): number {
    const newline = text.indexOf("\n", idx);
    return newline === -1 ? text.length : newline + 1;
}

function markdownEmphasisMarkerAt(text: string, idx: number): string {
    if (isEscaped(text, idx)) return "";
    const ch = text[idx];
    if (ch !== "*" && ch !== "_") return "";
    if (isListMarkerAt(text, idx)) return "";
    const previous = text[idx - 1] ?? "";
    const next = text[idx + 1];
    if (next === undefined || /\s/.test(next)) return "";
    if (ch === "_" && /[\p{L}\p{N}]/u.test(previous)) return "";
    if (ch === "*" && /\s/.test(previous) && /\s/.test(text[idx + 2] ?? "")) return "";
    if (next === ch && text[idx + 2] === ch) return ch.repeat(3);
    if (next === ch) return ch.repeat(2);
    return ch;
}

function isListMarkerAt(text: string, idx: number): boolean {
    const before = text.slice(Math.max(0, idx - 4), idx);
    const atLineStart = idx === 0 || before.endsWith("\n") || /^\n? {0,3}$/.test(before);
    return atLineStart && (text[idx] === "*" || text[idx] === "_") && /\s/.test(text[idx + 1] ?? "");
}

function isEscaped(text: string, idx: number): boolean {
    let slashCount = 0;
    for (let i = idx - 1; i >= 0 && text[i] === "\\"; i--) slashCount++;
    return slashCount % 2 === 1;
}

function ThreadRowGutter({thread, loading, unreadThreadIds}: {
    thread: ThreadListItem;
    loading: boolean;
    unreadThreadIds: string[];
}): React.ReactNode {
    const awaiting = thread.runState === "awaiting_approval" || thread.hasPendingApproval;
    const working = !awaiting && (loading || thread.loading || thread.runState === "running");
    const unread = !awaiting && !working && unreadThreadIds.includes(thread.id);
    return <span style={{width: 20, flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center"}}>
        {awaiting ? (
            <span title="Attention required" style={{display: "inline-flex", alignItems: "center", justifyContent: "center"}}>
                <Icon name="heroExclamationCircle" size={15} color="warningMain"/>
            </span>
        ) : working ? <UcxSpinner size={14}/> : unread ? (
            <span
                title="New activity"
                style={{width: 8, height: 8, borderRadius: "50%", background: "var(--primaryMain)", flexShrink: 0}}
            />
        ) : null}
    </span>;
}

function ThreadListNode({
    connected,
    connectionStatus,
    onOpenThread,
    onNewThreadInWorkbench,
    onRequestSidebarOpen,
}: {
    connected: boolean;
    connectionStatus: string;
    onOpenThread: (threadId: string) => void;
    onNewThreadInWorkbench?: (workbenchId: string) => void;
    onRequestSidebarOpen?: () => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const state = usePlaygroundSelector(s => s);
    const keyboard = usePlaygroundKeyboard();
    const [operations, setOperations] = React.useState<
        Operation<ThreadListItem>[]
    >([]);
    const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(() => new Set());
    const [nowMs, setNowMs] = React.useState(() => Date.now());
    const [cursorKey, setCursorKey] = React.useState<string | null>(null);
    const listRef = React.useRef<HTMLDivElement | null>(null);
    const openOperationsRef = React.useRef<(left: number, top: number) => void>(doNothing);
    const threads = state.threads;
    const currentThreadId = state.activeThread?.parentThreadId || state.activeThreadId;
    const loadingThreadIds = state.loadingThreadIds;
    const workbenches = state.workbenches;
    const workspace = state.activeThread?.workspace ?? emptyWorkspaceStatus(state.catalog?.providerId ?? "", state.draftWorkbenchId);
    const hasRunningWorkbench = workbenches.some(wb => wb.jobState === "RUNNING" && wb.jobExpiresAtMs > 0);

    React.useEffect(() => {
        if (!hasRunningWorkbench) return;
        setNowMs(Date.now());
        const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
        return () => window.clearInterval(timer);
    }, [hasRunningWorkbench]);

    const renameThread = React.useCallback(async (thread: ThreadListItem) => {
        try {
            const result = await addStandardInputDialog({
                title: "Rename thread",
                placeholder: thread.title,
                confirmText: "Rename",
                validator: (value) => value.trim() !== "",
                validationFailureMessage: "Thread title cannot be empty",
            });
            client?.renameThread(thread.id, result.result);
        } catch {
        }
    }, [client]);

    const confirmDeleteThread = React.useCallback((thread: ThreadListItem) => {
        addStandardDialog({
            title: "Delete thread",
            message: "Are you sure you want to delete this thread?",
            confirmText: "Delete",
            confirmButtonColor: "errorMain",
            cancelButtonColor: "secondaryMain",
            onConfirm: () => client?.deleteThread(thread.id),
        });
    }, [client]);

    const threadOperations = React.useCallback(
        (thread: ThreadListItem): Operation<ThreadListItem>[] => [
            {
                text: "Rename",
                icon: "heroPencil",
                enabled: () => true,
                onClick: () => renameThread(thread),
            },
            {
                text: "Delete",
                icon: "heroTrash",
                color: "errorMain",
                confirm: true,
                confirmationText: "Are you sure you want to delete this thread?",
                confirmationButtonText: "Delete",
                enabled: () => true,
                onClick: () => client?.deleteThread(thread.id),
            },
        ],
        [client, renameThread]
    );

    const workbenchNames = new Map(workbenches.map(workbench => [workbench.id, workbench]));
    const grouped = new Map<string, { threads: ThreadListItem[]; updatedAt: number }>();
    grouped.set("", {threads: [], updatedAt: 0});
    for (const workbench of workbenches) {
        grouped.set(workbench.id, {threads: [], updatedAt: workbench.updatedAt});
    }
    for (const thread of threads) {
        const id = thread.workbenchId ?? "";
        let group = grouped.get(id);
        if (!group) {
            group = {threads: [], updatedAt: 0};
            grouped.set(id, group);
        }
        group.threads.push(thread);
        group.updatedAt = Math.max(group.updatedAt, thread.updatedAt);
    }
    const groups = [...grouped.entries()]
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .map(([workbenchId, group]) => ({
            workbenchId,
            workbench: workbenchId === "" ? undefined : workbenchNames.get(workbenchId),
            threads: group.threads,
        }));
    const chatGroup = groups.find(group => group.workbenchId === "") ?? {
        workbenchId: "",
        workbench: undefined,
        threads: [],
        updatedAt: 0,
    };
    const orderedGroups = [chatGroup, ...groups.filter(group => group.workbenchId !== "")];

    const currentGroup = threads.find(thread => thread.id === currentThreadId)?.workbenchId ?? workspace.workbenchId;
    const groupKey = (workbenchId: string) => workbenchId === "" ? "__chat-only" : workbenchId;
    const activeGroupKey = groupKey(currentGroup);

    const toggleGroup = (workbenchId: string) => {
        const key = groupKey(workbenchId);
        setCollapsedGroups(previous => {
            const next = new Set(previous);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
        });
    };

    const setGroupCollapsed = (workbenchId: string, shouldCollapse: boolean) => {
        const key = groupKey(workbenchId);
        setCollapsedGroups(previous => {
            const has = previous.has(key);
            if (has === shouldCollapse) return previous;
            const next = new Set(previous);
            if (shouldCollapse) next.add(key);
            else next.delete(key);
            return next;
        });
    };

    React.useEffect(() => {
        setCollapsedGroups(previous => {
            if (!previous.has(activeGroupKey)) return previous;
            const next = new Set(previous);
            next.delete(activeGroupKey);
            return next;
        });
    }, [activeGroupKey]);

    type NavItem =
        | {kind: "group"; navKey: string; workbenchId: string; collapsed: boolean; threadCount: number}
        | {kind: "thread"; navKey: string; workbenchId: string; thread: ThreadListItem};

    const navItems: NavItem[] = [];
    for (const group of orderedGroups) {
        const key = groupKey(group.workbenchId);
        const collapsed = collapsedGroups.has(key);
        navItems.push({
            kind: "group",
            navKey: `group:${key}`,
            workbenchId: group.workbenchId,
            collapsed,
            threadCount: group.threads.length,
        });
        if (!collapsed) {
            for (const thread of group.threads) {
                navItems.push({
                    kind: "thread",
                    navKey: `thread:${thread.id}`,
                    workbenchId: group.workbenchId,
                    thread,
                });
            }
        }
    }

    const activeCursorKey = (() => {
        if (cursorKey && navItems.some(item => item.navKey === cursorKey)) return cursorKey;
        const activeThreadKey = `thread:${currentThreadId}`;
        if (currentThreadId && navItems.some(item => item.navKey === activeThreadKey)) return activeThreadKey;
        return navItems[0]?.navKey ?? null;
    })();

    const scrollNavKeyIntoView = React.useCallback((navKey: string) => {
        window.requestAnimationFrame(() => {
            const el = listRef.current?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(navKey)}"]`);
            el?.scrollIntoView({block: "nearest"});
        });
    }, []);

    const activeGroupThreads = React.useMemo(() => {
        const group = orderedGroups.find(g => groupKey(g.workbenchId) === activeGroupKey);
        return group?.threads ?? [];
    }, [activeGroupKey, orderedGroups]);

    usePlaygroundShortcutAction("prevThread", () => {
        if (activeGroupThreads.length < 2) return;
        const idx = activeGroupThreads.findIndex(t => t.id === currentThreadId);
        const nextIdx = idx <= 0 ? activeGroupThreads.length - 1 : idx - 1;
        const target = activeGroupThreads[nextIdx];
        if (!target) return;
        setCursorKey(`thread:${target.id}`);
        onOpenThread(target.id);
    }, activeGroupThreads.length > 1);

    usePlaygroundShortcutAction("nextThread", () => {
        if (activeGroupThreads.length < 2) return;
        const idx = activeGroupThreads.findIndex(t => t.id === currentThreadId);
        const nextIdx = idx < 0 ? 0 : (idx + 1) % activeGroupThreads.length;
        const target = activeGroupThreads[nextIdx];
        if (!target) return;
        setCursorKey(`thread:${target.id}`);
        onOpenThread(target.id);
    }, activeGroupThreads.length > 1);

    usePlaygroundShortcutAction("workbenchSettings", () => {
        if (currentGroup === "") return;
        onRequestSidebarOpen?.();
        window.requestAnimationFrame(() => {
            const headingEl = listRef.current?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(`group:${activeGroupKey}`)}"]`);
            const trigger = headingEl?.querySelector<HTMLButtonElement>('[data-workbench-switcher-trigger="true"]');
            trigger?.click();
        });
    }, currentGroup !== "");

    usePlaygroundShortcutAction("focusSidebar", () => {
        onRequestSidebarOpen?.();
        const targetKey = (currentThreadId && navItems.some(item => item.navKey === `thread:${currentThreadId}`))
            ? `thread:${currentThreadId}`
            : (activeCursorKey ?? navItems[0]?.navKey ?? null);
        if (targetKey) {
            setCursorKey(targetKey);
            scrollNavKeyIntoView(targetKey);
        }
        window.requestAnimationFrame(() => {
            listRef.current?.focus({preventScroll: true});
        });
    });

    const handleListKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (playgroundIsEditableElement(ev.target)) return;
        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            keyboard.focusZone("composer");
            return;
        }
        if (navItems.length === 0) return;

        const currentIndex = activeCursorKey ? navItems.findIndex(item => item.navKey === activeCursorKey) : 0;
        const idx = currentIndex >= 0 ? currentIndex : 0;
        const currentItem = navItems[idx];

        if (playgroundIsDeleteKey(ev) && currentItem?.kind === "thread") {
            ev.preventDefault();
            ev.stopPropagation();
            confirmDeleteThread(currentItem.thread);
            return;
        }

        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

        const moveTo = (nextIdx: number) => {
            const clamped = Math.max(0, Math.min(navItems.length - 1, nextIdx));
            const nextItem = navItems[clamped];
            if (!nextItem) return;
            setCursorKey(nextItem.navKey);
            scrollNavKeyIntoView(nextItem.navKey);
        };

        if (ev.key === "ArrowDown" || ev.key === "j") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(idx + 1);
            return;
        }
        if (ev.key === "ArrowUp" || ev.key === "k") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(idx - 1);
            return;
        }
        if (ev.key === "Home" || ev.key === "g") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(0);
            return;
        }
        if (ev.key === "End" || ev.key === "G") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(navItems.length - 1);
            return;
        }
        if (ev.key === "PageDown") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(idx + 8);
            return;
        }
        if (ev.key === "PageUp") {
            ev.preventDefault();
            ev.stopPropagation();
            moveTo(idx - 8);
            return;
        }
        if (ev.key === "w") {
            ev.preventDefault();
            ev.stopPropagation();
            keyboard.triggerAction("newWorkbench");
            return;
        }
        if (!currentItem) return;

        if (currentItem.kind === "thread") {
            if (ev.key === "ArrowLeft" || ev.key === "h") {
                ev.preventDefault();
                ev.stopPropagation();
                const groupNavKey = `group:${groupKey(currentItem.workbenchId)}`;
                setCursorKey(groupNavKey);
                scrollNavKeyIntoView(groupNavKey);
                return;
            }
            if (ev.key === "Enter") {
                ev.preventDefault();
                ev.stopPropagation();
                onOpenThread(currentItem.thread.id);
                window.requestAnimationFrame(() => keyboard.focusZone("composer"));
                return;
            }
            if (ev.key === " ") {
                ev.preventDefault();
                ev.stopPropagation();
                onOpenThread(currentItem.thread.id);
                return;
            }
            if (ev.key === "x" || ev.key === "ContextMenu") {
                ev.preventDefault();
                ev.stopPropagation();
                const rowEl = listRef.current?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(currentItem.navKey)}"]`);
                const rect = rowEl?.getBoundingClientRect();
                setOperations(threadOperations(currentItem.thread));
                queueMicrotask(() => {
                    if (rect) openOperationsRef.current(rect.left + Math.min(rect.width - 24, 160), rect.bottom);
                });
                return;
            }
            if (ev.key === "r" || ev.key === "F2") {
                ev.preventDefault();
                ev.stopPropagation();
                void renameThread(currentItem.thread);
                return;
            }
        } else {
            if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                ev.stopPropagation();
                toggleGroup(currentItem.workbenchId);
                return;
            }
            if (ev.key === "ArrowLeft" || ev.key === "h") {
                ev.preventDefault();
                ev.stopPropagation();
                setGroupCollapsed(currentItem.workbenchId, true);
                return;
            }
            if (ev.key === "ArrowRight" || ev.key === "l") {
                ev.preventDefault();
                ev.stopPropagation();
                if (currentItem.collapsed) {
                    setGroupCollapsed(currentItem.workbenchId, false);
                } else if (currentItem.threadCount > 0) {
                    moveTo(idx + 1);
                }
                return;
            }
            if (ev.key === "n") {
                ev.preventDefault();
                ev.stopPropagation();
                onNewThreadInWorkbench?.(currentItem.workbenchId);
                return;
            }
            if ((ev.key === "x" || ev.key === "ContextMenu") && currentItem.workbenchId !== "") {
                ev.preventDefault();
                ev.stopPropagation();
                const headingEl = listRef.current?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(currentItem.navKey)}"]`);
                const trigger = headingEl?.querySelector<HTMLButtonElement>('[data-workbench-switcher-trigger="true"]');
                trigger?.click();
                return;
            }
        }
    };

    const fallbackRow: ThreadListItem = threads[0] ?? {
        id: "",
        title: "",
        updatedAt: 0,
        workbenchId: "",
        workspaceJobId: "",
        runState: "",
        loading: false,
        hasPendingApproval: false,
    };

    const listFocused = keyboard.activeZone === "sidebar";

    return (
        <div
            ref={listRef}
            tabIndex={-1}
            className={ThreadListClass}
            data-list-focused={listFocused ? "true" : undefined}
            onKeyDown={handleListKeyDown}
            style={{
                position: "relative",
                outline: "none",
                flex: 1,
            }}
        >
            {orderedGroups.map(group => {
                const key = groupKey(group.workbenchId);
                const collapsed = collapsedGroups.has(key);
                const active = key === activeGroupKey;
                const title = group.workbench?.name || (group.workbenchId === "" ? "Chats" : "Workbench");
                const folderPath = group.workbench?.folderPath ?? "";
                const newThreadLabel = group.workbenchId === "" ? "New chat" : `New thread in ${title}`;
                const workbenchRemainingSeconds = (() => {
                    if (group.workbenchId === "") return 0;
                    if (group.workbench?.jobState === "RUNNING" && group.workbench.jobExpiresAtMs > nowMs) {
                        return Math.ceil((group.workbench.jobExpiresAtMs - nowMs) / 1000);
                    }
                    if (active && workspace.workbenchId === group.workbenchId && workspace.state === "RUNNING" && workspace.timeRemainingSeconds > 0) {
                        return workspace.timeRemainingSeconds;
                    }
                    return 0;
                })();
                const showTimeWarning = workbenchRemainingSeconds > 0 && workbenchRemainingSeconds < 3600;

                return (
                    <div
                        key={key}
                        className="inference-workbench-group"
                        data-active={active}
                    >
                        <div
                            className="inference-workbench-heading"
                            title={folderPath}
                            data-nav-key={`group:${key}`}
                            data-cursor={activeCursorKey === `group:${key}` ? "true" : undefined}
                            onMouseDown={() => setCursorKey(`group:${key}`)}
                        >
                            <button
                                type="button"
                                className="inference-workbench-leading"
                                aria-expanded={!collapsed}
                                onClick={() => toggleGroup(group.workbenchId)}
                                title={collapsed ? `Expand ${title}` : `Collapse ${title}`}
                            >
                                {collapsed ? (
                                    <Icon name="heroChevronRight" size={12}/>
                                ) : (
                                    <>
                                        <span className="icon-default">
                                            <Icon name={group.workbenchId === "" ? "heroChatBubbleLeftRight" : "heroFolderOpen"} size={13}/>
                                        </span>
                                        <span className="icon-hover">
                                            <Icon name="heroChevronDown" size={12}/>
                                        </span>
                                    </>
                                )}
                            </button>
                            <button
                                type="button"
                                className="inference-workbench-title-btn"
                                aria-expanded={!collapsed}
                                onClick={() => toggleGroup(group.workbenchId)}
                                title={title}
                            >
                                <span className="inference-workbench-title">{title}</span>
                                {showTimeWarning ? <span className="inference-workbench-time" title="Less than an hour remaining">
                                    <Icon name="heroExclamationTriangle" size={11}/>
                                    {formatRemainingTime(workbenchRemainingSeconds)}
                                </span> : null}
                            </button>
                            {group.workbenchId !== "" ? <WorkspaceSwitcher
                                liveWorkspace={workspace}
                                workbenches={workbenches}
                                client={client}
                                connected={connected}
                                connectionStatus={connectionStatus}
                                threadId={currentThreadId}
                                workbench={group.workbench}
                                isActive={active}
                                badge={active ? <PlaygroundShortcutHint action="workbenchSettings" overlay/> : undefined}
                            /> : null}
                            {onNewThreadInWorkbench ? <button
                                type="button"
                                className="inference-workbench-add"
                                aria-label={newThreadLabel}
                                title={newThreadLabel}
                                onClick={(ev) => {
                                    ev.preventDefault();
                                    ev.stopPropagation();
                                    onNewThreadInWorkbench(group.workbenchId);
                                }}
                            >
                                <Icon name="heroPlus" size={12}/>
                            </button> : null}
                        </div>
                        {collapsed ? null : group.threads.length === 0 ? (
                            <div className="inference-workbench-empty">
                                {group.workbenchId === "" ? "No chats yet" : "No threads yet"}
                            </div>
                        ) : (
                            <div className="inference-thread-tabs">
                                {group.threads.map((thread) => {
                                    const threadActive = thread.id === currentThreadId;
                                    const openMenu = (left: number, top: number) => {
                                        setOperations(threadOperations(thread));
                                        queueMicrotask(() => openOperationsRef.current(left, top));
                                    };

                                    return (
                                        <div
                                            key={thread.id}
                                            className="inference-thread-row"
                                            data-active={threadActive}
                                            data-nav-key={`thread:${thread.id}`}
                                            data-cursor={activeCursorKey === `thread:${thread.id}` ? "true" : undefined}
                                            onMouseDown={() => setCursorKey(`thread:${thread.id}`)}
                                            onContextMenu={(ev) => {
                                                ev.preventDefault();
                                                ev.stopPropagation();
                                                setCursorKey(`thread:${thread.id}`);
                                                openMenu(ev.clientX, ev.clientY);
                                            }}
                                        >
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setCursorKey(`thread:${thread.id}`);
                                                    onOpenThread(thread.id);
                                                    window.requestAnimationFrame(() => keyboard.focusZone("composer"));
                                                }}
                                                style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    gap: 6,
                                                    flex: 1,
                                                    minWidth: 0,
                                                    border: 0,
                                                    padding: "0 6px 0 4px",
                                                    textAlign: "left",
                                                    cursor: "pointer",
                                                    background: "transparent",
                                                    color: "inherit",
                                                    whiteSpace: "nowrap",
                                                    overflow: "hidden",
                                                    textOverflow: "ellipsis",
                                                }}
                                            >
                                                <ThreadRowGutter thread={thread} loading={loadingThreadIds.includes(thread.id)} unreadThreadIds={state.unreadThreadIds}/>
                                                <span style={{minWidth: 0, overflow: "hidden", textOverflow: "ellipsis"}}>{thread.title || "New thread"}</span>
                                            </button>
                                            {threadActive ? (
                                                <button
                                                    type="button"
                                                    aria-label="Thread operations"
                                                    onClick={(ev) => {
                                                        ev.preventDefault();
                                                        ev.stopPropagation();
                                                        const rect = ev.currentTarget.getBoundingClientRect();
                                                        openMenu(rect.left, rect.bottom);
                                                    }}
                                                    style={{
                                                        width: 26,
                                                        height: 26,
                                                        border: 0,
                                                        borderRadius: 999,
                                                        background: "transparent",
                                                        color: "inherit",
                                                        cursor: "pointer",
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        justifyContent: "center",
                                                        marginRight: 2,
                                                        flex: "none",
                                                    }}
                                                >
                                                    <Icon name={"ellipsis"} size={12}/>
                                                </button>
                                            ) : null}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                );
            })}
            <Operations
                entityNameSingular="thread"
                operations={operations}
                forceEvaluationOnOpen={true}
                openFnRef={openOperationsRef}
                selected={[]}
                extra={undefined}
                row={fallbackRow}
                hidden
                location="IN_ROW"
            />
        </div>
    );
}

function PlaygroundFrame({onOpenThread}: {onOpenThread: (threadId: string) => void}): React.ReactNode {
    const connection = usePlaygroundSelector(s => s.connection);
    const connected = connection.connected && connection.ready && connection.error === "";
    const connectionStatus = connection.loadingSession || !connection.ready
        ? "Connecting..."
        : !connection.connected
            ? "Reconnecting..."
            : connection.error !== ""
                ? "Connection issue"
                : "Connected";
    const disabledReason = connection.noStorage
        ? "Storage resources are required to use the AI platform"
        : connection.noAllocation ? "You need to apply for resources before you can use the chat" : "";

    React.useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => {
            document.body.style.overflow = previousOverflow;
        };
    }, []);

    return (
        <PlaygroundKeyboardProvider>
            <PlaygroundWorkspace
                connected={connected}
                showReconnecting={connection.showReconnecting}
                connectionStatus={connectionStatus}
                disabledReason={disabledReason}
                disabledReasonIsStorage={connection.noStorage}
                onOpenThread={onOpenThread}
            />
        </PlaygroundKeyboardProvider>
    );
}

function PlaygroundWorkspace({
    connected,
    showReconnecting = false,
    connectionStatus,
    disabledReason = "",
    disabledReasonIsStorage = false,
    onOpenThread,
}: {
    connected: boolean;
    showReconnecting?: boolean;
    connectionStatus: string;
    disabledReason?: string;
    disabledReasonIsStorage?: boolean;
    onOpenThread: (threadId: string) => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const activeWorkbenchId = usePlaygroundSelector(s =>
        s.activeThread?.workbenchId ||
        s.threads.find(t => t.id === s.activeThreadId)?.workbenchId ||
        s.draftWorkbenchId ||
        ""
    );
    const [showThreads, setShowThreads] = React.useState(false);
    const [sidebarWidth, setSidebarWidth] = React.useState<number>(() => readSavedSidebarWidth());
    const workspaceRef = React.useRef<HTMLDivElement | null>(null);
    const initialFocusedRef = React.useRef(false);

    const handleResizeSidebar = React.useCallback((nextWidth: number) => {
        setSidebarWidth(nextWidth);
        try {
            window.localStorage.setItem(PLAYGROUND_SIDEBAR_WIDTH_KEY, String(nextWidth));
        } catch {
        }
    }, []);

    React.useEffect(() => {
        function onResize() {
            setShowThreads(false);
        }

        function closeThreads(e: Event) {
            if (!e.target) return;
            if (findDomAttributeFromAncestors(e.target, "data-open") == null) {
                setShowThreads(false);
            }
        }

        const root = workspaceRef.current;
        if (root) {
            root.addEventListener("click", closeThreads);
        }

        window.addEventListener("resize", onResize);
        return () => {
            window.removeEventListener("resize", onResize);
            if (root) {
                root.removeEventListener("click", closeThreads);
            }
        };
    }, []);

    React.useEffect(() => {
        setShowThreads(false);
    }, [currentThreadId]);

    React.useEffect(() => {
        if (!connected || initialFocusedRef.current) return;
        initialFocusedRef.current = true;
        if (document.activeElement === document.body || document.activeElement === null) {
            window.requestAnimationFrame(() => keyboard.focusZone("composer"));
        }
    }, [connected, keyboard]);

    const newThread = React.useCallback(() => {
        if (!connected || !client) return;
        store.createThread(activeWorkbenchId);
    }, [activeWorkbenchId, client, connected, store]);

    const newThreadInWorkbench = React.useCallback((workbenchId: string) => {
        if (!connected || !client) return;
        store.createThread(workbenchId);
    }, [client, connected, store]);

    React.useEffect(() => {
        if (!connected) return;
        void store.refreshCustomization(activeWorkbenchId);
    }, [activeWorkbenchId, connected, store]);

    usePlaygroundShortcutAction("newThread", newThread, connected && Boolean(client));

    return (
        <div
            ref={workspaceRef}
            className={`${PlaygroundThemeClass} ${PlaygroundWorkspaceClass}`}
            onFocus={(ev) => {
                const target = ev.target;
                if (!(target instanceof HTMLElement)) return;
                const zoneEl = target.closest<HTMLElement>("[data-playground-zone]");
                const zone = zoneEl?.dataset.playgroundZone as PlaygroundFocusZone | undefined;
                if (zone) {
                    keyboard.setActiveZone(zone);
                }
            }}
            onBlur={(ev) => {
                const next = ev.relatedTarget as Node | null;
                if (!next || !ev.currentTarget.contains(next)) {
                    keyboard.setActiveZone(null);
                }
            }}
        >
            <div className="playground-main">
                {showReconnecting ? (
                    <div className="playground-reconnecting-pill">
                        <ConnectionStatusIndicator connected={false} text="Reconnecting..."/>
                    </div>
                ) : null}
                <PlaygroundConversation
                    connected={connected}
                    disabledReason={disabledReason}
                    disabledReasonIsStorage={disabledReasonIsStorage}
                    onOpenThread={onOpenThread}
                />
            </div>
            <PlaygroundThreadSidebar
                width={sidebarWidth}
                onResizeWidth={handleResizeSidebar}
                showThreads={showThreads}
                onRequestSidebarOpen={() => setShowThreads(true)}
                connected={connected}
                connectionStatus={connectionStatus}
                onOpenThread={onOpenThread}
                onNewThread={newThread}
                onNewThreadInWorkbench={newThreadInWorkbench}
            />
            <div className="threads-popover-toggle" data-open={showThreads} onClick={e => {
                e.stopPropagation();
                setShowThreads(t => !t);
            }}>
                <Icon name="heroListBullet" size={28} />
            </div>
            <PlaygroundSettingsModal
                open={keyboard.settingsOpen}
                activeTab={keyboard.settingsTab}
                onTabChange={keyboard.setSettingsTab}
                onClose={keyboard.closeSettings}
            />
        </div>
    );
}

function ConnectionStatusIndicator({connected, text, compact = false}: {connected: boolean; text: string; compact?: boolean}): React.ReactNode {
    return <div style={{marginTop: "auto", marginBottom: compact ? 10 : undefined, display: "flex", alignItems: "center", justifyContent: compact ? "center" : undefined, gap: compact ? 0 : 8, color: "var(--textSecondary)", fontSize: 12}}>
        <Tooltip tooltipContentWidth={160} trigger={<div style={{width: 8, height: 8, borderRadius: 999, background: connected ? "var(--successMain)" : "var(--warningMain)"}}/>}>
            {text}
        </Tooltip>
        {!compact ? text : null}
    </div>;
}

function playgroundTaskStatusLabel(status: string): string {
    switch (status) {
        case "running": return "Running";
        case "awaiting_approval": return "Needs approval";
        case "completed": return "Completed";
        case "failed": return "Failed";
        case "stopped": return "Stopped";
        case "exited": return "Exited";
        case "killed": return "Stopped";
        default: return status || "Done";
    }
}

function playgroundTaskIsActive(status: string): boolean {
    return status === "running" || status === "awaiting_approval";
}

const EMPTY_TASKS: PlaygroundTask[] = [];

function TasksOverviewButton({
    rootThreadId,
    activeThreadId,
    onOpenThread,
}: {
    rootThreadId: string;
    activeThreadId: string;
    onOpenThread: (threadId: string) => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const tasks = usePlaygroundSelector(s => (rootThreadId ? (s.tasksByThread[rootThreadId] ?? EMPTY_TASKS) : EMPTY_TASKS));
    const workspace = usePlaygroundSelector(s => s.activeThread?.workspace ?? null);
    const [open, setOpen] = React.useState(false);
    const [expandedProcessId, setExpandedProcessId] = React.useState<string | null>(null);
    const [cursorIdx, setCursorIdx] = React.useState(0);
    const anchorRef = React.useRef<HTMLDivElement | null>(null);
    const popoverRef = React.useRef<HTMLDivElement | null>(null);
    const previousFocusRef = React.useRef<HTMLElement | null>(null);

    const closePopover = React.useCallback((restoreFocus = false) => {
        setOpen(false);
        if (restoreFocus) {
            const target = previousFocusRef.current;
            previousFocusRef.current = null;
            if (target && target.isConnected) {
                window.requestAnimationFrame(() => target.focus({preventScroll: true}));
            } else {
                window.requestAnimationFrame(() => keyboard.focusZone("composer"));
            }
        }
    }, [keyboard]);

    React.useEffect(() => {
        setExpandedProcessId(null);
        setCursorIdx(0);
    }, [rootThreadId]);

    const visibleTasks = React.useMemo(
        () => tasks.filter(t => playgroundTaskIsActive(t.status) || t.status === "failed"),
        [tasks],
    );
    const exposedInterfaces = React.useMemo(
        () => (workspace && workspace.state === "RUNNING" && workspace.jobId ? (workspace.interfaces ?? []) : []),
        [workspace],
    );
    const totalItems = visibleTasks.length + exposedInterfaces.length;

    React.useEffect(() => {
        if (cursorIdx >= totalItems && totalItems > 0) {
            setCursorIdx(totalItems - 1);
        }
    }, [cursorIdx, totalItems]);

    const openPopover = React.useCallback(() => {
        if (!rootThreadId) return;
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
        }
        setCursorIdx(0);
        setOpen(true);
        if (client) {
            client.refreshTasks(rootThreadId);
            client.refreshWorkspace(rootThreadId);
        }
    }, [client, rootThreadId]);

    const toggleOpen = React.useCallback(() => {
        if (open) {
            closePopover(true);
        } else {
            openPopover();
        }
    }, [closePopover, open, openPopover]);

    usePlaygroundShortcutAction("toggleTasks", toggleOpen, rootThreadId !== "");

    const activateTask = React.useCallback((task: PlaygroundTask) => {
        if (task.kind === "subagent" && task.subagentId) {
            onOpenThread(task.subagentId);
            setOpen(false);
        } else {
            setExpandedProcessId(prev => prev === task.id ? null : task.id);
        }
    }, [onOpenThread]);

    const activateItemAt = React.useCallback((index: number) => {
        if (index < 0 || index >= totalItems) return;
        if (index < visibleTasks.length) {
            activateTask(visibleTasks[index]);
            return;
        }
        const iface = exposedInterfaces[index - visibleTasks.length];
        if (iface && workspace?.jobId) {
            setOpen(false);
            void openJobInterface(workspace.jobId, iface.name);
        }
    }, [activateTask, exposedInterfaces, totalItems, visibleTasks, workspace?.jobId]);

    const removeItemAt = React.useCallback((index: number) => {
        if (!client || index < 0 || index >= totalItems) return;
        if (index < visibleTasks.length) {
            const task = visibleTasks[index];
            if (task && playgroundTaskIsActive(task.status)) {
                client.stopTask(rootThreadId, task.kind, task.id);
            }
            return;
        }
        const iface = exposedInterfaces[index - visibleTasks.length];
        if (iface) {
            void client.rpcCloseWorkspacePort(rootThreadId, iface.name).catch(err => {
                sendFailureNotification(err instanceof Error ? err.message : `Could not close ${iface.name}.`);
            });
        }
    }, [client, exposedInterfaces, rootThreadId, totalItems, visibleTasks]);

    const cursorIdxRef = React.useRef(cursorIdx);
    cursorIdxRef.current = cursorIdx;

    React.useEffect(() => {
        if (!open) return;
        const focusPopover = () => {
            popoverRef.current?.focus({preventScroll: true});
            keyboard.setActiveZone("tasks");
        };
        focusPopover();
        const rafId = window.requestAnimationFrame(focusPopover);

        const onPointerDown = (event: MouseEvent) => {
            if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
                setOpen(false);
            }
        };

        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
                ev.preventDefault();
                ev.stopPropagation();
                closePopover(true);
                return;
            }
            if (totalItems === 0) {
                if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    ev.stopPropagation();
                }
                return;
            }

            const idx = Math.max(0, Math.min(totalItems - 1, cursorIdxRef.current));

            if (playgroundIsDeleteKey(ev)) {
                ev.preventDefault();
                ev.stopPropagation();
                removeItemAt(idx);
                return;
            }

            if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

            if (ev.key === "ArrowDown" || ev.key === "j") {
                ev.preventDefault();
                ev.stopPropagation();
                setCursorIdx(i => Math.min(totalItems - 1, i + 1));
                return;
            }
            if (ev.key === "ArrowUp" || ev.key === "k") {
                ev.preventDefault();
                ev.stopPropagation();
                setCursorIdx(i => Math.max(0, i - 1));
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
                setCursorIdx(totalItems - 1);
                return;
            }
            if (ev.key === "Enter" || ev.key === " " || ev.key === "x" || ev.key === "ContextMenu") {
                ev.preventDefault();
                ev.stopPropagation();
                activateItemAt(idx);
            }
        };

        const onFocusIn = (event: FocusEvent) => {
            const target = event.target as Node | null;
            if (!target) return;
            if (anchorRef.current?.contains(target)) return;
            setOpen(false);
        };

        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("focusin", onFocusIn);
        window.addEventListener("keydown", onKeyDown, true);
        return () => {
            window.cancelAnimationFrame(rafId);
            document.removeEventListener("mousedown", onPointerDown);
            document.removeEventListener("focusin", onFocusIn);
            window.removeEventListener("keydown", onKeyDown, true);
        };
    }, [activateItemAt, closePopover, keyboard, open, removeItemAt, totalItems]);

    React.useEffect(() => {
        if (!open) return;
        const el = popoverRef.current?.querySelector<HTMLElement>(`[data-task-item-idx="${cursorIdx}"]`);
        el?.scrollIntoView({block: "nearest"});
    }, [cursorIdx, open]);

    if (!rootThreadId) return null;

    const subagentCount = visibleTasks.filter(t => t.kind === "subagent").length;
    const processCount = visibleTasks.filter(t => t.kind === "process").length;
    const needsApproval = visibleTasks.some(t => t.pendingApproval || t.status === "awaiting_approval");

    const countParts: string[] = [];
    if (subagentCount > 0) countParts.push(`${subagentCount} ${subagentCount === 1 ? "agent" : "agents"}`);
    if (processCount > 0) countParts.push(`${processCount} ${processCount === 1 ? "process" : "processes"}`);
    if (exposedInterfaces.length > 0) countParts.push(`${exposedInterfaces.length} ${exposedInterfaces.length === 1 ? "port" : "ports"}`);
    const taskStat = countParts.length > 0 ? countParts.join(", ") : "Idle";

    return <div ref={anchorRef} className="playground-tasks-anchor">
        <button
            type="button"
            className="playground-tasks-trigger"
            data-open={open}
            aria-expanded={open}
            onClick={toggleOpen}
        >
            <div className="playground-tasks-trigger-head">
                <span>Tasks</span>
                <PlaygroundShortcutHint action="toggleTasks"/>
            </div>
            <div className="playground-tasks-trigger-counts">
                <span
                    title={needsApproval ? "A task is waiting for approval" : taskStat}
                    style={{
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        color: needsApproval ? "var(--warningMain)" : undefined,
                    }}
                >
                    {needsApproval ? "Needs approval" : taskStat}
                </span>
            </div>
        </button>
        {open ? (
            <div
                ref={popoverRef}
                tabIndex={-1}
                className="playground-tasks-popover"
                data-playground-zone="tasks"
                data-pane-active="true"
                role="dialog"
                aria-label="Background tasks"
            >
                <div className="playground-tasks-popover-header">
                    <span>Tasks</span>
                </div>
                {visibleTasks.length === 0 && exposedInterfaces.length === 0 ? (
                    <div style={{padding: "16px 12px", fontSize: 12, color: "var(--textSecondary)", textAlign: "center"}}>
                        No active background sub-agents, processes, or exposed ports in this thread.
                    </div>
                ) : (
                    <div className="playground-tasks-list">
                        {visibleTasks.map((task, taskIdx) => {
                            const isSubagent = task.kind === "subagent";
                            const active = playgroundTaskIsActive(task.status);
                            const viewing = isSubagent && task.subagentId === activeThreadId;
                            const expanded = !isSubagent && expandedProcessId === task.id;
                            const statusLabel = playgroundTaskStatusLabel(task.status);
                            const isCursor = taskIdx === cursorIdx;
                            return <div
                                key={`${task.kind}:${task.id}`}
                                className="playground-task-item"
                                data-task-item-idx={taskIdx}
                                data-active={viewing}
                                data-cursor={isCursor ? "true" : undefined}
                                onMouseEnter={() => setCursorIdx(taskIdx)}
                            >
                                <div className="playground-task-row">
                                    <button
                                        type="button"
                                        className="playground-task-main"
                                        onClick={() => activateTask(task)}
                                    >
                                        <span style={{
                                            width: 20,
                                            height: 20,
                                            display: "inline-flex",
                                            alignItems: "center",
                                            justifyContent: "center",
                                            color: task.status === "awaiting_approval"
                                                ? "var(--warningMain)"
                                                : task.status === "failed"
                                                ? "var(--errorMain)"
                                                : "var(--textSecondary)",
                                            flexShrink: 0,
                                        }}>
                                            {task.status === "running"
                                                ? <UcxSpinner size={13}/>
                                                : <Icon name={isSubagent ? "heroCpuChip" : "heroCommandLine"} size={14}/>}
                                        </span>
                                        <div style={{flex: 1, minWidth: 0}}>
                                            <div style={{
                                                fontSize: 12,
                                                fontWeight: 500,
                                                color: "var(--textPrimary)",
                                                overflow: "hidden",
                                                textOverflow: "ellipsis",
                                                whiteSpace: "nowrap",
                                            }} title={task.title}>
                                                {task.title || (isSubagent ? "Sub-agent" : task.id)}
                                            </div>
                                            <div style={{
                                                fontSize: 11,
                                                color: task.status === "awaiting_approval"
                                                    ? "var(--warningMain)"
                                                    : task.status === "failed"
                                                    ? "var(--errorMain)"
                                                    : "var(--textSecondary)",
                                                overflow: "hidden",
                                                textOverflow: "ellipsis",
                                                whiteSpace: "nowrap",
                                            }}>
                                                {isSubagent ? "Sub-agent" : "Process"}, {statusLabel}{task.subtitle ? `, ${task.subtitle}` : ""}
                                            </div>
                                        </div>
                                    </button>
                                    {active && client ? (
                                        <TooltipV2 tooltip="Interrupt task">
                                            <button
                                                type="button"
                                                className="playground-task-stop"
                                                aria-label={`Interrupt ${task.title}`}
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    client.stopTask(rootThreadId, task.kind, task.id);
                                                }}
                                            >
                                                <Icon name="heroStopCircle" size={16}/>
                                            </button>
                                        </TooltipV2>
                                    ) : null}
                                </div>
                                {expanded ? (
                                    <div className="playground-task-details">
                                        <div style={{fontFamily: "monospace", color: "var(--textPrimary)"}}>{task.title}</div>
                                        {task.subtitle ? <div>{task.subtitle}</div> : null}
                                        {!active ? <div>Exit code: {task.exitCode}</div> : null}
                                    </div>
                                ) : null}
                            </div>;
                        })}
                        {exposedInterfaces.length > 0 && workspace?.jobId ? <>
                            {visibleTasks.length > 0 ? (
                                <div style={{
                                    padding: "6px 10px 2px",
                                    fontSize: 11,
                                    fontWeight: 600,
                                    color: "var(--textSecondary)",
                                    borderTop: "1px solid var(--playground-border, var(--borderColor))",
                                    marginTop: 4,
                                }}>
                                    Exposed ports
                                </div>
                            ) : null}
                            {exposedInterfaces.map((iface, portIdx) => {
                                const itemIdx = visibleTasks.length + portIdx;
                                return <div
                                    key={`port:${iface.name}`}
                                    className="playground-task-item"
                                    data-task-item-idx={itemIdx}
                                    data-cursor={itemIdx === cursorIdx ? "true" : undefined}
                                    onMouseEnter={() => setCursorIdx(itemIdx)}
                                >
                                    <div className="playground-task-row">
                                        <button
                                            type="button"
                                            className="playground-task-main"
                                            onClick={() => {
                                                setOpen(false);
                                                void openJobInterface(workspace.jobId, iface.name);
                                            }}
                                        >
                                            <span style={{
                                                width: 20,
                                                height: 20,
                                                display: "inline-flex",
                                                alignItems: "center",
                                                justifyContent: "center",
                                                color: "var(--textSecondary)",
                                                flexShrink: 0,
                                            }}>
                                                <Icon name="heroGlobeEuropeAfrica" size={14}/>
                                            </span>
                                            <div style={{flex: 1, minWidth: 0}}>
                                                <div style={{
                                                    fontSize: 12,
                                                    fontWeight: 500,
                                                    color: "var(--textPrimary)",
                                                    overflow: "hidden",
                                                    textOverflow: "ellipsis",
                                                    whiteSpace: "nowrap",
                                                }} title={iface.hostname || iface.name}>
                                                    {iface.name}
                                                </div>
                                                <div style={{
                                                    fontSize: 11,
                                                    color: "var(--textSecondary)",
                                                    overflow: "hidden",
                                                    textOverflow: "ellipsis",
                                                    whiteSpace: "nowrap",
                                                }}>
                                                    {iface.tls ? "HTTPS" : "HTTP"}, port {iface.port}
                                                </div>
                                            </div>
                                        </button>
                                        {client ? (
                                            <TooltipV2 tooltip={`Close ${iface.name}`}>
                                                <button
                                                    type="button"
                                                    className="playground-task-stop"
                                                    aria-label={`Close ${iface.name}`}
                                                    onClick={e => {
                                                        e.stopPropagation();
                                                        void client.rpcCloseWorkspacePort(rootThreadId, iface.name).catch(err => {
                                                            sendFailureNotification(err instanceof Error ? err.message : `Could not close ${iface.name}.`);
                                                        });
                                                    }}
                                                >
                                                    <Icon name="heroXMark" size={15}/>
                                                </button>
                                            </TooltipV2>
                                        ) : null}
                                    </div>
                                </div>;
                            })}
                        </> : null}
                    </div>
                )}
            </div>
        ) : null}
    </div>;
}

function SubagentComposerNotice({
    parentTitle,
    onBack,
    onInterrupt,
}: {
    parentTitle: string;
    onBack: () => void;
    onInterrupt?: () => void;
}): React.ReactNode {
    const keyboard = usePlaygroundKeyboard();
    const backBtnRef = React.useRef<HTMLButtonElement | null>(null);

    usePlaygroundShortcutAction("focusComposer", () => {
        backBtnRef.current?.focus();
    });

    usePlaygroundShortcutAction("backToMain", onBack);

    usePlaygroundShortcutAction("stop", () => {
        onInterrupt?.();
    }, Boolean(onInterrupt));

    return <div
        className="playground-subagent-composer-notice"
        data-playground-zone="composer"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
        style={{position: "relative"}}
        onKeyDown={(ev) => {
            if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
                ev.preventDefault();
                ev.stopPropagation();
                if (onInterrupt && keyboard.armEscapeStop()) {
                    onInterrupt();
                    return;
                }
                if (!onInterrupt) {
                    onBack();
                }
            }
        }}
    >
        <div className="playground-zone-corner-hint">
            <PlaygroundShortcutHint action="focusComposer"/>
        </div>
        <div style={{display: "flex", alignItems: "center", gap: 10, minWidth: 0}}>
            <Icon name="heroCpuChip" size={18} color="textSecondary"/>
            <div style={{minWidth: 0}}>
                <div style={{fontSize: 13, fontWeight: 600, color: "var(--textPrimary)"}}>
                    Viewing a sub-agent (read-only)
                </div>
                <div style={{fontSize: 12, color: "var(--textSecondary)"}}>
                    You cannot send messages directly to a sub-agent. Return to the main thread to continue.
                </div>
            </div>
        </div>
        <div style={{display: "flex", alignItems: "center", gap: 8, flex: "none"}}>
            {onInterrupt && keyboard.escapeStopArmed ? (
                <span className="playground-escape-stop-pill">Press Esc again to stop</span>
            ) : null}
            {onInterrupt ? (
                <button
                    type="button"
                    className="playground-subagent-interrupt-btn"
                    onClick={onInterrupt}
                >
                    <Icon name="heroStopCircle" size={14}/>
                    <span>Interrupt</span>
                    <PlaygroundShortcutHint action="stop"/>
                </button>
            ) : null}
            <button
                ref={backBtnRef}
                type="button"
                className="playground-subagent-back-btn"
                onClick={onBack}
                title={parentTitle ? `Back to ${parentTitle}` : "Back to main chat"}
            >
                <Icon name="heroArrowLeft" size={13}/>
                <span>Back to main chat</span>
                <PlaygroundShortcutHint action="backToMain"/>
            </button>
        </div>
    </div>;
}

function ContextWindowIndicator(): React.ReactNode {
    const activeThread = usePlaygroundSelector(s => s.activeThread);
    const modelId = usePlaygroundSelector(s => s.selectedModelId);
    const catalog = usePlaygroundSelector(s => s.catalog);
    const lastQuery = activeThread?.lastQuery;
    const contextTokens = (lastQuery?.input ?? 0) + (lastQuery?.cachedInput ?? 0) + (lastQuery?.output ?? 0);
    const contextWindow = modelContextWindow(catalog, modelId);
    const percent = contextWindow > 0 ? Math.round((contextTokens / contextWindow) * 100) : null;

    if (contextTokens <= 0 && percent === null) return null;

    const stat = percent === null
        ? compactTokenCount(contextTokens)
        : `${compactTokenCount(contextTokens)} (${percent}%)`;

    return <div style={{
        color: "var(--textSecondary)",
        fontSize: 12,
        width: "calc(100% + 12px)",
        padding: "4px 6px",
        margin: "-4px -6px",
        boxSizing: "border-box",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
    }}>
        <span style={{fontWeight: "bold", flex: "none"}}>Context window</span>
        <span
            title={`${formatNumber(contextTokens)} tokens${percent === null ? "" : ` of ${formatNumber(contextWindow)} (${percent}%)`}`}
            style={{minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}
        >
            {stat}
        </span>
    </div>;
}

function PlaygroundConversation({connected, disabledReason = "", disabledReasonIsStorage = false, onOpenThread}: {
    connected: boolean;
    disabledReason?: string;
    disabledReasonIsStorage?: boolean;
    onOpenThread: (threadId: string) => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const state = usePlaygroundSelector(s => s);
    const keyboard = usePlaygroundKeyboard();
    const activeThread = state.activeThread;
    const currentThreadId = state.activeThreadId;
    const loading = Boolean(activeThread?.loading) || (currentThreadId !== "" && state.loadingThreadIds.includes(currentThreadId));
    const compacting = Boolean(activeThread?.compacting);
    const compactionStatus = activeThread?.compactionStatus ?? "";
    const compactions = activeThread?.compactions ?? EMPTY_COMPACTIONS;
    const catalog = state.catalog;
    const modelOptions = React.useMemo(() => textGenerationModelOptions(catalog), [catalog]);
    const currentModelId = state.selectedModelId;
    const messages = React.useMemo(
        () => buildChatMessageViewModels(activeThread?.messages ?? [], currentThreadId),
        [activeThread?.messages, currentThreadId],
    );
    const [activeImageKey, setActiveImageKey] = React.useState<string | null>(null);
    const threadImages = React.useMemo(() => {
        const images: ChatMessagePart[] = [];
        const seen = new Set<string>();
        for (const message of messages) {
            for (const part of message.displayParts) {
                if (part.kind !== "image" && part.kind !== "workspace_file") continue;
                if (part.kind === "workspace_file" && !part.imagePath) continue;
                if (playgroundIsVideoPart(part)) continue;
                if (!part.url) continue;
                const key = playgroundImageKey(part);
                if (seen.has(key)) continue;
                seen.add(key);
                images.push(part);
            }
        }
        return images;
    }, [messages]);
    const threadImagesByPath = React.useMemo(() => {
        const byPath = new Map<string, ChatMessagePart>();
        for (const message of messages) {
            for (const part of message.displayParts) {
                if (part.kind !== "image" && part.kind !== "workspace_file") continue;
                if (!part.imagePath || !part.url) continue;
                if (!byPath.has(part.imagePath)) {
                    byPath.set(part.imagePath, part);
                }
            }
        }
        return byPath;
    }, [messages]);
    const openImage = React.useCallback((part: ChatMessagePart) => {
        setActiveImageKey(playgroundImageKey(part));
    }, []);
    React.useEffect(() => {
        setActiveImageKey(null);
    }, [currentThreadId]);
    const permission = activeThread?.internetPermission ?? null;
    const pendingApproval = activeThread?.pendingApproval ?? null;
    const workspace = activeThread?.workspace ?? emptyWorkspaceStatus(catalog?.providerId ?? "", state.draftWorkbenchId);
    const latestMessage = messages[messages.length - 1];
    const latestMessageScrollKey = latestMessage ? chatMessageScrollKey(latestMessage) : "";
    const containerRef = React.useRef<HTMLDivElement | null>(null);
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const pinnedToBottomRef = React.useRef(true);
    const previousScrollHeightRef = React.useRef(0);
    const previousThreadIdRef = React.useRef<string | null>(null);

    React.useLayoutEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        if (previousThreadIdRef.current !== currentThreadId) {
            previousThreadIdRef.current = currentThreadId;
            pinnedToBottomRef.current = true;
        }
        if (pinnedToBottomRef.current) scrollPlaygroundConversationToBottom(el);
        previousScrollHeightRef.current = el.scrollHeight;
    }, [currentThreadId, messages.length, latestMessageScrollKey, loading]);

    React.useLayoutEffect(() => {
        const container = containerRef.current;
        const content = contentRef.current;
        if (!container || !content) return;

        const observer = new ResizeObserver(() => {
            if (!pinnedToBottomRef.current) {
                previousScrollHeightRef.current = container.scrollHeight;
                return;
            }
            scrollPlaygroundConversationToBottom(container);
            previousScrollHeightRef.current = container.scrollHeight;
        });
        observer.observe(content);
        return () => observer.disconnect();
    }, []);

    const transcriptionModel = catalog?.transcriptionModel ?? "";
    const activeWorkbenchId = activeThread?.workbenchId || state.draftWorkbenchId;
    const activeWorkbench = activeWorkbenchId
        ? state.workbenches.find(wb => wb.id === activeWorkbenchId)
        : undefined;
    const selectedThreadSummary = currentThreadId !== ""
        ? state.threads.find(t => t.id === currentThreadId)
        : undefined;
    const selectedThreadTitle = activeThread?.title || selectedThreadSummary?.title || "New thread";
    const parentThreadId = activeThread?.parentThreadId ?? "";
    const isSubagent = parentThreadId !== "";
    const parentThreadTitle = isSubagent
        ? (state.threads.find(t => t.id === parentThreadId)?.title || "Main thread")
        : "";
    const subagentStatus = activeThread?.subagentStatus || (loading ? "running" : "completed");
    const subagentActive = isSubagent && (playgroundTaskIsActive(subagentStatus) || loading);
    const connection = state.connection;

    const workbenchFlow = state.workbenchFlow;
    const activePrompt: PlaygroundPendingApproval | null = pendingApproval?.active
        ? pendingApproval
        : permission?.active
            ? {
                active: true,
                kind: "internet",
                threadId: permission.threadId || currentThreadId,
                toolCallId: "",
                title: "Allow internet access?",
                reason: permission.reason || "",
                url: permission.url || "",
                workbenchId: "",
                suggestedName: "",
                suggestedDurationMinutes: 0,
                suggestedFoldersHint: "",
                suggestedFolderName: "",
                minCpu: 0,
                minMemoryGb: 0,
                currentInitScript: "",
                suggestedInitScript: "",
                restartWorkbench: false,
                folderHint: "",
                suggestedPath: "",
                suggestedExtendMinutes: 0,
                exposePortName: "",
                exposePort: 0,
                exposePortTls: false,
                exposePortPath: "",
                questions: [],
            }
            : workbenchFlow && workbenchFlow.threadId === currentThreadId
            ? {
                active: true,
                kind: "workbench",
                threadId: workbenchFlow.threadId,
                toolCallId: "manual-workbench",
                title: workbenchFlow.mode === "edit" ? "Edit workbench" : "New workbench",
                reason: "",
                url: "",
                workbenchId: workbenchFlow.workbenchId,
                suggestedName: "",
                suggestedDurationMinutes: 0,
                suggestedFoldersHint: "",
                suggestedFolderName: "",
                minCpu: 0,
                minMemoryGb: 0,
                currentInitScript: "",
                suggestedInitScript: "",
                restartWorkbench: false,
                folderHint: "",
                suggestedPath: "",
                suggestedExtendMinutes: 0,
                exposePortName: "",
                exposePort: 0,
                exposePortTls: false,
                exposePortPath: "",
                questions: [],
            }
            : null;

    const hadPromptThreadRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        const hasPrompt = Boolean(activePrompt && client);
        if (!hasPrompt && hadPromptThreadRef.current === currentThreadId && currentThreadId !== "") {
            window.requestAnimationFrame(() => keyboard.focusZone("composer"));
        }
        hadPromptThreadRef.current = hasPrompt ? currentThreadId : null;
    }, [activePrompt, client, currentThreadId, keyboard]);

    usePlaygroundShortcutAction("focusConversation", () => {
        containerRef.current?.focus({preventScroll: true});
    });

    const handleConversationKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (playgroundIsEditableElement(ev.target)) return;

        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            if (loading && !isSubagent && client) {
                if (keyboard.armEscapeStop()) {
                    client.stopThread(currentThreadId);
                }
                return;
            }
            if (isSubagent && parentThreadId) {
                if (subagentActive && client && keyboard.armEscapeStop()) {
                    client.stopTask(parentThreadId, "subagent", currentThreadId);
                    return;
                }
                if (!subagentActive) {
                    onOpenThread(parentThreadId);
                }
                return;
            }
            keyboard.focusZone("composer");
            return;
        }

        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const scrollEl = containerRef.current;
        if (!scrollEl) return;

        if (ev.key === "ArrowDown" || ev.key === "j") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollBy({top: 80});
            return;
        }
        if (ev.key === "ArrowUp" || ev.key === "k") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollBy({top: -80});
            return;
        }
        if (ev.key === "PageDown") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollBy({top: Math.max(160, Math.round(scrollEl.clientHeight * 0.8))});
            return;
        }
        if (ev.key === "PageUp") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollBy({top: -Math.max(160, Math.round(scrollEl.clientHeight * 0.8))});
            return;
        }
        if (ev.key === "Home" || ev.key === "g") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollTo({top: 0});
            return;
        }
        if (ev.key === "End" || ev.key === "G") {
            ev.preventDefault();
            scrollPlaygroundConversationToBottom(scrollEl);
            pinnedToBottomRef.current = true;
        }
    };

    return (
        <PlaygroundOpenThreadContext.Provider value={onOpenThread}>
        <PlaygroundTranscriptionAvailableContext.Provider value={connected && !loading && transcriptionModel !== ""}>
        <PlaygroundTranscriptionCapabilitiesContext.Provider value={modelCapabilities(catalog, transcriptionModel)}>
        <PlaygroundImageOpenContext.Provider value={openImage}>
        <PlaygroundThreadImagesContext.Provider value={threadImagesByPath}>
            <div
                className="playground-conversation-pane"
                data-playground-zone="conversation"
                data-pane-active={keyboard.activeZone === "conversation" ? "true" : undefined}
            >
                {currentThreadId !== "" ? (
                    <div className="playground-conversation-header">
                        <div className="playground-conversation-column playground-conversation-header-inner">
                            <span className="playground-conversation-title" title={selectedThreadTitle}>
                                {selectedThreadTitle}
                            </span>
                            <span style={{flex: 1}}/>
                            <PlaygroundShortcutHint action="focusConversation"/>
                        </div>
                    </div>
                ) : (
                    <div className="playground-zone-corner-hint">
                        <PlaygroundShortcutHint action="focusConversation"/>
                    </div>
                )}
                <div
                    ref={containerRef}
                    tabIndex={-1}
                    className="playground-conversation-scroll"
                    onKeyDown={handleConversationKeyDown}
                    onScroll={(ev) => {
                        const el = ev.currentTarget;
                        const previousScrollHeight = previousScrollHeightRef.current;
                        const wasPinnedBeforeGrowth = pinnedToBottomRef.current && previousScrollHeight > 0 && el.scrollHeight > previousScrollHeight && el.scrollTop + el.clientHeight >= previousScrollHeight - PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
                        pinnedToBottomRef.current = playgroundConversationIsAtBottom(el) || wasPinnedBeforeGrowth;
                        previousScrollHeightRef.current = el.scrollHeight;
                    }}
                >
                    <div ref={contentRef} className="playground-conversation-column">
                        {disabledReason !== "" ? (
                            <NoAllocationNotice reason={disabledReason} storage={disabledReasonIsStorage}/>
                        ) : messages.length === 0 ? (
                            !connection.ready ? (
                                <div className="playground-empty-state">
                                    {!connection.loadingSession && connection.error ? (
                                        <>
                                            <Icon name="heroExclamationTriangle" size={32}/>
                                            <h3>Unable to connect</h3>
                                            <p>{connection.error}</p>
                                        </>
                                    ) : (
                                        <span>Loading chat workspace...</span>
                                    )}
                                </div>
                            ) : (
                                <div className="playground-empty-state">
                                    <Icon name={activeWorkbench ? "heroFolderOpen" : "heroChatBubbleLeftRight"} size={32}/>
                                    <h3>{activeWorkbench ? activeWorkbench.name : "Start a new conversation"}</h3>
                                    <p>
                                        {activeWorkbench
                                            ? "Ask the assistant to work in this workbench, run commands, edit files, or analyze results."
                                            : "Ask a question, attach files or images, or create a workbench to work with your files and jobs."}
                                    </p>
                                    <PlaygroundEmptyCustomizationRow/>
                                </div>
                            )
                        ) : (() => {
                            const nodes: React.ReactNode[] = [];
                            let compIdx = 0;
                            for (const message of messages) {
                                if (!message.hidden) {
                                    while (compIdx < compactions.length && compactions[compIdx].cutMessageIndex <= message.messageIndex) {
                                        nodes.push(<PlaygroundCompactionDivider key={`compaction-${compIdx}-${compactions[compIdx].cutMessageIndex}`} record={compactions[compIdx]}/>);
                                        compIdx++;
                                    }
                                }
                                nodes.push(<ChatMessageNode key={message.key} message={message} modelOptions={modelOptions} currentModelId={currentModelId} client={client}/>);
                            }
                            while (compIdx < compactions.length) {
                                nodes.push(<PlaygroundCompactionDivider key={`compaction-tail-${compIdx}-${compactions[compIdx].cutMessageIndex}`} record={compactions[compIdx]}/>);
                                compIdx++;
                            }
                            return nodes;
                        })()}
                    </div>
                </div>
            </div>
            <div className="playground-composer-outer">
                <div className="playground-conversation-column">
                    {compacting || compactionStatus !== "" ? (
                        <div style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 14px",
                            fontSize: 12,
                            color: "var(--textSecondary)",
                        }}>
                            {compacting ? <UcxSpinner size={14}/> : <Icon name="heroArchiveBox" size={14}/>}
                            <span>{compactionStatus || "Compacting conversation..."}</span>
                        </div>
                    ) : null}
                    {activePrompt && client ? (
                        <PlaygroundPromptDock
                            client={client}
                            workspace={workspace}
                            workbenches={state.workbenches}
                            approval={activePrompt}
                            onTier1InternetDecision={!pendingApproval?.active && permission?.active
                                ? (granted) => client.respondInternet(permission.threadId || currentThreadId, granted)
                                : undefined}
                            onBackToMain={isSubagent ? () => onOpenThread(parentThreadId) : undefined}
                            onWorkbenchLaunch={workbenchFlow && workbenchFlow.threadId === currentThreadId
                                ? (jobId, folderPath, workbenchId) => {
                                    store.endWorkbenchFlow();
                                    client.attachWorkspace(workbenchFlow.threadId, jobId, folderPath, workbenchId, workbenchFlow.mode === "new");
                                }
                                : undefined}
                            onWorkbenchClose={workbenchFlow && workbenchFlow.threadId === currentThreadId
                                ? () => store.endWorkbenchFlow()
                                : undefined}
                        />
                    ) : isSubagent ? (
                        <SubagentComposerNotice
                            parentTitle={parentThreadTitle}
                            onBack={() => onOpenThread(parentThreadId)}
                            onInterrupt={subagentActive && client ? () => client.stopTask(parentThreadId, "subagent", currentThreadId) : undefined}
                        />
                    ) : disabledReason === "" ? (
                        <PlaygroundChatComposer
                            placeholder="Ask anything"
                            rows={3}
                            sendIcon="heroArrowUp"
                            disabled={!connected || loading}
                        />
                    ) : (
                        <DisabledComposerPlaceholder disabledReason={disabledReason}/>
                    )}
                </div>
            </div>
            <PlaygroundImageModal
                images={threadImages}
                activeKey={activeImageKey}
                onClose={() => setActiveImageKey(null)}
                onSelect={setActiveImageKey}
            />
        </PlaygroundThreadImagesContext.Provider>
        </PlaygroundImageOpenContext.Provider>
        </PlaygroundTranscriptionCapabilitiesContext.Provider>
        </PlaygroundTranscriptionAvailableContext.Provider>
        </PlaygroundOpenThreadContext.Provider>
    );
}

function playgroundConversationIsAtBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
}

function PlaygroundCompactionPill({label, summary}: {label: string; summary: string}): React.ReactNode {
    const [expanded, setExpanded] = React.useState(false);
    return <div style={{margin: "14px 0"}}>
        <div style={{display: "flex", alignItems: "center", gap: 10}}>
            <div style={{flex: 1, height: 1, background: "var(--playground-border, var(--borderColor))"}}/>
            <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded(open => !open)}
                style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 10px",
                    borderRadius: 999,
                    border: "1px solid var(--playground-border, var(--borderColor))",
                    background: "var(--playground-surface, var(--backgroundDefault))",
                    color: "var(--textSecondary)",
                    fontSize: 12,
                    cursor: "pointer",
                }}
            >
                <Icon name="heroArchiveBox" size={13}/>
                <span>{label}</span>
                <Icon name={expanded ? "heroChevronUp" : "heroChevronDown"} size={12}/>
            </button>
            <div style={{flex: 1, height: 1, background: "var(--playground-border, var(--borderColor))"}}/>
        </div>
        {expanded ? (
            <div style={{
                marginTop: 8,
                padding: "10px 12px",
                borderRadius: 8,
                border: "1px solid var(--playground-border, var(--borderColor))",
                background: "var(--playground-surface, var(--backgroundDefault))",
                color: "var(--textSecondary)",
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: "pre-wrap",
                maxHeight: 320,
                overflowY: "auto",
            }}>
                {summary}
            </div>
        ) : null}
    </div>;
}

function PlaygroundCompactionDivider({record}: {record: CompactionRecord}): React.ReactNode {
    const details: string[] = [];
    if (record.tokensBefore > 0 && record.tokensAfter > 0) {
        details.push(`${compactTokenCount(record.tokensBefore)} → ${compactTokenCount(record.tokensAfter)} tokens`);
    }
    if (record.usedPrecompaction) {
        details.push("pre-compacted");
    } else if (record.trigger === "manual") {
        details.push("manual");
    } else if (record.trigger === "test") {
        details.push("test");
    }
    const label = details.length > 0 ? `Context compacted: ${details.join(", ")}` : "Context compacted";
    return <PlaygroundCompactionPill label={label} summary={record.summary}/>;
}

function PlaygroundCompactionPart({part}: {part: ChatMessagePart}): React.ReactNode {
    return <PlaygroundCompactionPill label={part.summary || "Context compacted"} summary={part.body || ""}/>;
}

function scrollPlaygroundConversationToBottom(el: HTMLElement): void {
    el.scrollTop = el.scrollHeight;
}

function DisabledComposerPlaceholder({disabledReason = ""}: {disabledReason?: string}): React.ReactNode {
    return <Box className={ComposerActionButtonHoverClass} style={{width: "100%", flexShrink: 0, minHeight: 104, border: "1px solid var(--playground-border, var(--borderColor))", borderRadius: 16, background: "var(--playground-surface, var(--backgroundDefault))", overflow: "hidden", opacity: 0.75}}>
        <TextArea
            resize="none"
            rows={3}
            placeholder={disabledReason === "" ? "Ask anything" : disabledReason}
            value=""
            disabled
            onChange={doNothing}
            style={{resize: "none", border: 0, boxShadow: "none", background: "transparent", width: "100%", minHeight: 0, padding: "14px 16px 8px 16px", color: "var(--textSecondary)"}}
        />
        <div style={{display: "flex", alignItems: "center", gap: 6, flexShrink: 0, padding: "0 10px 10px 10px", color: "var(--textSecondary)"}}>
            <button type="button" disabled className={ComposerActionButtonClass}>
                <Icon name="heroPlus" size={18}/>
            </button>
            <div style={{flex: 1}}/>
            <button type="button" disabled className={ComposerActionButtonClass}>
                <Icon name="heroArrowUp" size={18}/>
            </button>
        </div>
    </Box>;
}

function NoAllocationNotice({reason, storage = false}: {reason: string; storage?: boolean}): React.ReactNode {
    return <Flex flexDirection="column" alignItems="center" justifyContent="center" gap="16px" style={{flex: 1, textAlign: "center"}}>
        <Icon name={storage ? "heroArchiveBox" : "heroChatBubbleLeftRight"} size={48} color="textSecondary"/>
        <div>
            <div style={{fontWeight: 600, marginBottom: 8}}>{reason}</div>
            {storage ? (
                <Text color="textSecondary">The chat stores conversations, attachments, and its sandbox in the files of
                    this workspace, which requires storage resources.</Text>
            ) : (
                <Text color="textSecondary">Apply for resources to get access to AI models and start chatting.</Text>
            )}
        </div>
        <Link to={AppRoutes.grants.editor()}>
            <Button type="button">Apply for resources</Button>
        </Link>
    </Flex>;
}

function PlaygroundThreadSidebar({
    width,
    onResizeWidth,
    showThreads,
    onRequestSidebarOpen,
    connected,
    connectionStatus,
    onOpenThread,
    onNewThread,
    onNewThreadInWorkbench,
}: {
    width: number;
    onResizeWidth: (nextWidth: number) => void;
    showThreads: boolean;
    onRequestSidebarOpen?: () => void;
    connected: boolean;
    connectionStatus: string;
    onOpenThread: (threadId: string) => void;
    onNewThread: () => void;
    onNewThreadInWorkbench: (workbenchId: string) => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const activeThread = usePlaygroundSelector(s => s.activeThread);
    const catalog = usePlaygroundSelector(s => s.catalog);
    const draftWorkbenchId = usePlaygroundSelector(s => s.draftWorkbenchId);
    const modelId = usePlaygroundSelector(s => s.selectedModelId);
    const connection = usePlaygroundSelector(s => s.connection);
    const ready = connection.ready;
    const workspace = activeThread?.workspace ?? emptyWorkspaceStatus(catalog?.providerId ?? "", draftWorkbenchId);

    const workbenches = usePlaygroundSelector(s => s.workbenches);
    const activeWorkbenchId = usePlaygroundSelector(s =>
        s.activeThread?.workbenchId ||
        s.threads.find(t => t.id === s.activeThreadId)?.workbenchId ||
        s.draftWorkbenchId ||
        ""
    );
    const activeWorkbenchName = activeWorkbenchId
        ? workbenches.find(w => w.id === activeWorkbenchId)?.name ?? ""
        : "";
    const newThreadTooltip = activeWorkbenchName ? `New thread in ${activeWorkbenchName}` : "New chat";
    const projectSwitcherWrapRef = React.useRef<HTMLDivElement | null>(null);
    const newWorkbenchOpenRef = React.useRef<(() => void) | null>(null);

    usePlaygroundShortcutAction("switchProject", () => {
        onRequestSidebarOpen?.();
        const trigger = projectSwitcherWrapRef.current?.querySelector<HTMLElement>('[data-dropdown-trigger], [role="button"], button');
        trigger?.click();
    });

    usePlaygroundShortcutAction("newWorkbench", () => {
        newWorkbenchOpenRef.current?.();
    }, connected && Boolean(client));

    const rootThreadId = activeThread?.parentThreadId || currentThreadId;
    const lastQuery = activeThread?.lastQuery;
    const contextTokens = (lastQuery?.input ?? 0) + (lastQuery?.cachedInput ?? 0) + (lastQuery?.output ?? 0);
    const hasContext = contextTokens > 0 || modelContextWindow(catalog, modelId) > 0;
    const hasFooter = hasContext || rootThreadId !== "";
    const controlsTooltip = `Keyboard shortcuts (${playgroundShortcutCompact("showControls")})`;

    const header = <div className="playground-sidebar-header-row">
        <div ref={projectSwitcherWrapRef} style={{position: "relative", flex: 1, minWidth: 0, display: "flex", alignItems: "center"}}>
            <ProjectSwitcher variant="sidebar"/>
            <PlaygroundShortcutHint action="switchProject" overlay/>
        </div>
        <div className="playground-sidebar-header-actions">
            <TooltipV2 tooltip={newThreadTooltip} disabled={!connected || !client}>
                <button
                    type="button"
                    className="playground-sidebar-header-btn"
                    aria-label={newThreadTooltip}
                    disabled={!connected || !client}
                    style={{position: "relative"}}
                    onClick={onNewThread}
                >
                    <Icon name="heroPencilSquare" size={15}/>
                    <PlaygroundShortcutHint action="newThread" overlay/>
                </button>
            </TooltipV2>
            <NewWorkbenchButton
                workspace={workspace}
                client={client}
                threadId={currentThreadId}
                disabled={!connected}
                className="playground-sidebar-header-btn"
                badge={<PlaygroundShortcutHint action="newWorkbench" overlay/>}
                openRef={newWorkbenchOpenRef}
            />
        </div>
    </div>;

    return <ResizableSidebar
        placement="right"
        width={width}
        minWidth={PLAYGROUND_SIDEBAR_MIN_WIDTH}
        maxWidth={PLAYGROUND_SIDEBAR_MAX_WIDTH}
        defaultWidth={PLAYGROUND_SIDEBAR_DEFAULT_WIDTH}
        onResizeWidth={onResizeWidth}
        className="playground-sidebar"
        dataOpen={showThreads}
        dataZone="sidebar"
        dataPaneActive={keyboard.activeZone === "sidebar"}
        tabIndex={-1}
        onClick={stopPropagation}
        header={header}
        beforeFooter={
            <div style={{display: "flex", alignItems: "center", gap: 2, width: "100%", paddingLeft: 6}}>
                <PlaygroundShortcutHint action="focusSidebar"/>
                <span style={{flex: 1}}/>
                <IconButton
                    tooltip="Settings"
                    icon="heroCog6Tooth"
                    onClick={() => keyboard.openSettings("instructions")}
                />
                <IconButton
                    tooltip={controlsTooltip}
                    icon="heroQuestionMarkCircle"
                    onClick={() => keyboard.openSettings("controls")}
                />
            </div>
        }
        footer={hasFooter ? (
            <div className="playground-sidebar-footer-inner">
                <TasksOverviewButton
                    rootThreadId={rootThreadId}
                    activeThreadId={currentThreadId}
                    onOpenThread={onOpenThread}
                />
                <ContextWindowIndicator/>
            </div>
        ) : undefined}
    >
        {ready ? (
            <ThreadListNode
                connected={connected}
                connectionStatus={connectionStatus}
                onOpenThread={onOpenThread}
                onNewThreadInWorkbench={onNewThreadInWorkbench}
                onRequestSidebarOpen={onRequestSidebarOpen}
            />
        ) : connection.noAllocation || connection.noStorage ? (
            <Text color="textSecondary" fontSize="12px" p={8}>No active allocation.</Text>
        ) : !connection.loadingSession && connection.error ? (
            <Text color="textSecondary" fontSize="12px" p={8}>{connection.error}</Text>
        ) : (
            <Text color="textSecondary" fontSize="12px" p={8}>Loading...</Text>
        )}
    </ResizableSidebar>;
}

function PlaygroundContexts({onOpenThread}: {onOpenThread: (threadId: string) => void}): React.ReactNode {
    const connection = usePlaygroundSelector(s => s.connection);
    const imageAccess = React.useMemo<PlaygroundSession | null>(() => {
        if (!connection.connectTo || !connection.sessionToken) return null;
        return {connectTo: connection.connectTo, sessionToken: connection.sessionToken};
    }, [connection.connectTo, connection.sessionToken]);

    return (
        <PlaygroundProviderDomainContext.Provider value={connection.providerDomain}>
            <PlaygroundImageAccessContext.Provider value={imageAccess}>
                <PlaygroundFrame onOpenThread={onOpenThread}/>
            </PlaygroundImageAccessContext.Provider>
        </PlaygroundProviderDomainContext.Provider>
    );
}

export default function Playground(): React.ReactNode {
    const [searchParams, setSearchParams] = useSearchParams();
    const urlThreadId = searchParams.get("threadId") ?? "";
    const urlModel = searchParams.get("model") ?? "";
    const projectId = useProjectId();

    const storeRef = React.useRef<PlaygroundStore | null>(null);
    if (!storeRef.current) {
        storeRef.current = createPlaygroundStore(urlThreadId, urlModel);
    }
    const store = storeRef.current;

    const [sessionNonce, setSessionNonce] = React.useState(0);
    const openRetryCountRef = React.useRef(0);
    const openRetryTimerRef = React.useRef<number | null>(null);
    const mountedRef = React.useRef(true);
    const previousProjectIdRef = React.useRef(projectId);

    usePage("Chat", SidebarTabId.INFERENCE);

    const syncUrlThreadId = React.useCallback((threadId: string) => {
        setSearchParams(prev => {
            const current = prev.get("threadId") ?? "";
            if (current === threadId) return prev;
            const next = new URLSearchParams(prev);
            if (threadId === "") {
                next.delete("threadId");
            } else {
                next.set("threadId", threadId);
            }
            return next;
        }, {replace: true});
    }, [setSearchParams]);
    const syncUrlThreadIdRef = React.useRef(syncUrlThreadId);
    syncUrlThreadIdRef.current = syncUrlThreadId;

    const openThread = React.useCallback((threadId: string) => {
        store.setActiveThreadLocal(threadId);
        syncUrlThreadId(threadId);
        const client = store.getClient();
        if (!client) return;
        if (threadId === "") {
            store.createThread("");
            return;
        }
        const active = store.getState().activeThread;
        const knownRev = active && active.id === threadId ? active.revision : 0n;
        client.openThread(threadId, knownRev);
    }, [store, syncUrlThreadId]);

    React.useEffect(() => {
        mountedRef.current = true;
        const endLive = inferenceThreadStore.beginLiveSession();
        return () => {
            mountedRef.current = false;
            endLive();
            if (openRetryTimerRef.current !== null) {
                window.clearTimeout(openRetryTimerRef.current);
                openRetryTimerRef.current = null;
            }
            store.dispose();
        };
    }, [store]);

    React.useEffect(() => {
        if (urlThreadId === store.getState().activeThreadId) return;
        store.setActiveThreadLocal(urlThreadId);
        const client = store.getClient();
        if (client && urlThreadId !== "") {
            const active = store.getState().activeThread;
            const knownRev = active && active.id === urlThreadId ? active.revision : 0n;
            client.openThread(urlThreadId, knownRev);
        }
    }, [store, urlThreadId]);

    React.useEffect(() => {
        if (urlModel === "") return;
        const catalog = store.getState().catalog;
        if (!catalog) return;
        if (catalog.models.some(m => m.name === urlModel && m.capabilities.includes("TextGeneration"))) {
            store.setSelectedModel(urlModel);
        }
    }, [store, urlModel]);

    React.useEffect(() => {
        if (previousProjectIdRef.current === projectId) return;
        previousProjectIdRef.current = projectId;
        openRetryCountRef.current = 0;
        store.getClient()?.close();
        store.setClient(null);
        store.resetForProjectChange();
        syncUrlThreadIdRef.current("");
        setSessionNonce(x => x + 1);
    }, [projectId, store]);

    React.useEffect(() => {
        let cancelled = false;
        if (openRetryTimerRef.current !== null) {
            window.clearTimeout(openRetryTimerRef.current);
            openRetryTimerRef.current = null;
        }

        store.setConnectionPatch({loadingSession: true});
        void callAPI(openPlayground({providerId: null}))
            .then((result) => {
                if (cancelled || !mountedRef.current) return;
                openRetryCountRef.current = 0;
                const providerDomain = playgroundProviderDomain(result.connectTo);
                store.setConnectionPatch({
                    connectTo: result.connectTo,
                    sessionToken: result.sessionToken,
                    providerDomain,
                    loadingSession: false,
                    error: "",
                    noAllocation: false,
                    noStorage: false,
                });
                const existingClient = store.getClient();
                if (existingClient) {
                    existingClient.updateToken(result.connectTo, result.sessionToken);
                } else {
                    const client = createPlaygroundClient(
                        result.connectTo,
                        result.sessionToken,
                        store.buildCallbacks(
                            (statusCode, reason) => {
                                if (!mountedRef.current) return;
                                if (statusCode === 400 || statusCode === 403) {
                                    store.getClient()?.close();
                                    store.setClient(null);
                                    store.setConnectionPatch({
                                        connected: false,
                                        loadingSession: false,
                                        error: statusCode === 400 ? "Please reload the page to update the chat client." : (reason || "Access denied"),
                                    });
                                    return;
                                }
                                setSessionNonce(v => v + 1);
                            },
                            (threadId) => {
                                if (!mountedRef.current) return;
                                syncUrlThreadIdRef.current(threadId);
                            },
                        ),
                    );
                    store.setClient(client);
                }
            })
            .catch((err: any) => {
                if (cancelled || !mountedRef.current) return;
                const why = typeof err?.response?.why === "string" && err.response.why !== ""
                    ? err.response.why
                    : "Failed to open the inference playground";
                const statusCode = typeof err?.request?.status === "number" ? err.request.status : 0;
                const errorCode = typeof err?.response?.errorCode === "string" ? err.response.errorCode : "";
                const permanent = statusCode >= 400 && statusCode < 500;
                store.setConnectionPatch({
                    loadingSession: false,
                    error: why,
                    noAllocation: permanent && statusCode === 402 && errorCode !== "NOT_ENOUGH_STORAGE_CREDITS",
                    noStorage: permanent && statusCode === 402 && errorCode === "NOT_ENOUGH_STORAGE_CREDITS",
                });
                if (permanent) return;
                const retry = openRetryCountRef.current++;
                const retryDelay = Math.min(30000, 1000 * Math.pow(2, Math.min(retry, 5)));
                openRetryTimerRef.current = window.setTimeout(() => {
                    if (!mountedRef.current) return;
                    setSessionNonce(v => v + 1);
                }, retryDelay);
            });

        return () => {
            cancelled = true;
            if (openRetryTimerRef.current !== null) {
                window.clearTimeout(openRetryTimerRef.current);
                openRetryTimerRef.current = null;
            }
        };
    }, [sessionNonce, store]);

    return (
        <PlaygroundStoreContext.Provider value={store}>
            <PlaygroundContexts onOpenThread={openThread}/>
        </PlaygroundStoreContext.Provider>
    );
}

function playgroundProviderDomain(connectTo: string): string {
    try {
        return new URL(connectTo).host;
    } catch {
        return "";
    }
}

function playgroundAttachmentUrl(providerDomain: string, attachmentId: string): string {
    if (providerDomain === "" || attachmentId === "") return "";
    return `https://${providerDomain}/api/inference/attachments/download?id=${encodeURIComponent(attachmentId)}`;
}

function playgroundModelTitle(catalog: PlaygroundCatalog | null, name: string): string {
    if (!catalog) return name;
    const selected = catalog.models.find(item => item.name === name);
    return selected?.title || name;
}

function textGenerationModelOptions(catalog: PlaygroundCatalog | null): PlaygroundOption[] {
    if (!catalog) return [];
    return catalog.models
        .filter(item => item.capabilities.includes("TextGeneration") && item.name !== "")
        .map(item => ({key: item.name, value: item.title === "" ? item.name : item.title}))
        .sort((a, b) => a.key.localeCompare(b.key));
}

function modelCapabilities(catalog: PlaygroundCatalog | null, modelName: string): string[] {
    if (!catalog) return [];
    return catalog.models.find(item => item.name === modelName)?.capabilities ?? [];
}

function modelContextWindow(catalog: PlaygroundCatalog | null, modelName: string): number {
    if (!catalog) return 0;
    return catalog.models.find(item => item.name === modelName)?.contextWindow ?? 0;
}

function modelReasoningEfforts(catalog: PlaygroundCatalog | null, modelName: string): PlaygroundOption[] {
    if (!catalog) return [];
    const model = catalog.models.find(item => item.name === modelName);
    if (!model) return [];
    return model.reasoningEfforts
        .filter(effort => effort.value !== "")
        .map(effort => ({key: effort.value, value: effort.name || effort.value}));
}

function compactTokenCount(tokens: number): string {
    if (tokens >= 1_000_000) {
        const value = tokens / 1_000_000;
        return `${formatNumber(value, {precision: value >= 10 ? 0 : 1})}M`;
    }
    if (tokens >= 1_000) {
        return `${Math.round(tokens / 1_000)}K`;
    }
    return formatNumber(tokens);
}

async function detectPlaygroundAttachmentKind(file: File): Promise<PlaygroundAttachmentKind> {
    const mimeKind = typeFromMime(file.type);
    if (mimeKind === "image" || mimeKind === "video" || mimeKind === "audio") return mimeKind;
    if (isConvertiblePlaygroundAttachment(file.name, file.type)) return "convertible";

    const extKind = extensionType(extensionFromPath(file.name));
    if (extKind === "image" || extKind === "video" || extKind === "audio") return extKind;
    if (extKind === "text" || extKind === "code" || extKind === "markdown") return "text";

    const sample = new Uint8Array(await file.slice(0, Math.min(file.size, 4096)).arrayBuffer());
    return isUtf8Text(sample) ? "text" : "unsupported";
}

function isConvertiblePlaygroundAttachment(fileName: string, mimeType: string): boolean {
    const ext = extensionFromPath(fileName).toLowerCase();
    if (["pdf", "ppt", "pptx", "doc", "docx", "xls", "xlsx", "epub", "zip"].includes(ext)) return true;
    return [
        "application/pdf",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/epub+zip",
        "application/zip",
        "application/x-zip-compressed",
    ].includes(mimeType.toLowerCase());
}

function playgroundAttachmentRejection(kind: PlaygroundAttachmentKind, capabilities: string[],
    canEditImages: boolean, canTranscribe: boolean): string {
    switch (kind) {
        case "image":
            return capabilities.includes("Vision") || canEditImages
                ? ""
                : "The selected model cannot view images and no image-edit default is available.";
        case "video":
            return capabilities.includes("VideoVision") ? "" : "The selected model does not support video attachments.";
        case "audio":
            return capabilities.includes("Audio") || canTranscribe ? "" : "The selected model cannot use audio and no transcription default is available.";
        case "text":
            return "";
        case "convertible":
            return "";
        case "unsupported":
            return "This file type is not supported by the selected model.";
    }
}

function isUtf8Text(bytes: Uint8Array): boolean {
    try {
        new TextDecoder("utf-8", {fatal: true}).decode(bytes);
        return true;
    } catch {
        return false;
    }
}

const chatMessageViewCache = new WeakMap<PlaygroundChatMessage, ChatMessageViewModel>();

function buildChatMessageViewModels(messages: PlaygroundChatMessage[], currentThreadId: string): ChatMessageViewModel[] {
    const nonSynthetic: PlaygroundChatMessage[] = [];
    const allMessages: ChatMessageListItem[] = [];
    for (const item of messages) {
        if (item.synthetic || item.role === "") continue;
        nonSynthetic.push(item);
        allMessages.push({
            role: item.role,
            content: item.content,
            parts: item.parts,
        });
    }

    return nonSynthetic.map((item, idx): ChatMessageViewModel => {
        const cached = chatMessageViewCache.get(item);
        if (cached && cached.threadId === currentThreadId) return cached;

        const messageParts = item.parts.length === 0
            ? [playgroundEmptyMessagePart({kind: "text", text: item.content})]
            : item.parts;
        const hidden = shouldHideCollapsedAttachmentMessage(allMessages, idx, item.role, item.content, messageParts);
        const displayParts = item.role === "user"
            ? orderUserMessageParts([
                ...messageParts,
                ...collapsedAttachmentPartsForMessage(allMessages, idx),
            ])
            : messageParts;

        const messageIndex = item.messageIndex >= 0 ? item.messageIndex : idx;
        const key = `${currentThreadId || "thread"}:${idx}:${messageIndex}`;
        const viewModel: ChatMessageViewModel = {
            directImage: item.directImage,
            directTranscription: item.directTranscription,
            key,
            threadId: currentThreadId,
            role: item.role,
            content: item.content,
            parts: messageParts,
            displayParts,
            generatedAt: item.generatedAt,
            modelName: item.modelName,
            startedAt: item.startedAt,
            firstTokenAt: item.firstTokenAt,
            finishedAt: item.finishedAt,
            generationMs: item.generationMs,
            outputTokens: item.outputTokens,
            messageIndex,
            hidden,
        };
        chatMessageViewCache.set(item, viewModel);
        return viewModel;
    });
}

function chatMessageViewModelEqual(a: ChatMessageViewModel, b: ChatMessageViewModel): boolean {
    return a.directImage === b.directImage && a.directTranscription === b.directTranscription && a.key === b.key &&
        a.threadId === b.threadId &&
        a.role === b.role &&
        a.content === b.content &&
        a.generatedAt === b.generatedAt &&
        a.modelName === b.modelName &&
        a.startedAt === b.startedAt &&
        a.firstTokenAt === b.firstTokenAt &&
        a.finishedAt === b.finishedAt &&
        a.generationMs === b.generationMs &&
        a.outputTokens === b.outputTokens &&
        a.messageIndex === b.messageIndex &&
        a.hidden === b.hidden &&
        chatMessagePartsEqual(a.parts, b.parts) &&
        chatMessagePartsEqual(a.displayParts, b.displayParts);
}

function chatMessageScrollKey(message: ChatMessageViewModel): string {
    const partsKey = message.parts.map(part => `${part.kind}:${part.text.length}:${part.body.length}:${part.status}`).join("|");
    return `${message.key}:${message.content.length}:${message.finishedAt}:${partsKey}`;
}

function chatMessagePartsEqual(a: ChatMessagePart[], b: ChatMessagePart[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (!chatMessagePartEqual(a[i], b[i])) return false;
    }
    return true;
}

function chatMessagePartEqual(a: ChatMessagePart, b: ChatMessagePart): boolean {
    return a.kind === b.kind &&
        a.text === b.text &&
        a.summary === b.summary &&
        a.body === b.body &&
        a.open === b.open &&
        a.fileName === b.fileName &&
        a.url === b.url &&
        a.toolName === b.toolName &&
        a.status === b.status &&
        a.imageId === b.imageId &&
        a.fileId === b.fileId &&
        a.filePath === b.filePath &&
        a.transcriptPath === b.transcriptPath &&
        a.transcriptUrl === b.transcriptUrl &&
        a.transcriptionFormat === b.transcriptionFormat &&
        a.audioMilliseconds === b.audioMilliseconds &&
        a.imagePath === b.imagePath &&
        a.modelName === b.modelName &&
        a.prompt === b.prompt &&
        a.revisedPrompt === b.revisedPrompt &&
        a.workspacePath === b.workspacePath &&
        a.workspaceContainerPath === b.workspaceContainerPath;
}

function playgroundOptionsEqual(a: PlaygroundOption[], b: PlaygroundOption[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i].key !== b[i].key || a[i].value !== b[i].value) return false;
    }
    return true;
}

function isAttachmentMessagePart(part: ChatMessagePart): boolean {
    return part.kind === "image" || part.kind === "video" || part.kind === "audio" || part.kind === "attachment";
}

function isAttachmentOnlyUserMessage(message: ChatMessageListItem): boolean {
    return message.role === "user" && message.parts.length > 0 && message.parts.every(isAttachmentMessagePart);
}

function isTextUserMessage(role: string, content: string, parts: ChatMessagePart[]): boolean {
    if (role !== "user" || content.trim() === "") return false;
    return !parts.every(isAttachmentMessagePart);
}

function shouldHideCollapsedAttachmentMessage(
    messages: ChatMessageListItem[],
    messageIndex: number,
    role: string,
    content: string,
    parts: ChatMessagePart[]
): boolean {
    if (!isAttachmentOnlyUserMessage({role, content, parts})) return false;
    for (let i = messageIndex + 1; i < messages.length; i++) {
        const message = messages[i];
        if (message.role === "assistant") return false;
        if (isTextUserMessage(message.role, message.content, message.parts)) return true;
    }
    return false;
}

function collapsedAttachmentPartsForMessage(messages: ChatMessageListItem[], messageIndex: number): ChatMessagePart[] {
    const message = messages[messageIndex];
    if (!message || !isTextUserMessage(message.role, message.content, message.parts)) return [];

    const attachments: ChatMessagePart[] = [];
    for (let i = messageIndex - 1; i >= 0; i--) {
        const previous = messages[i];
        if (!isAttachmentOnlyUserMessage(previous)) break;
        attachments.unshift(...previous.parts);
    }
    return attachments;
}

function orderUserMessageParts(parts: ChatMessagePart[]): ChatMessagePart[] {
    return [
        ...parts.filter(part => !isAttachmentMessagePart(part)),
        ...parts.filter(isAttachmentMessagePart),
    ];
}

const STARTER_PROMPTS = [
    "What can you help me with?",
    "Create a workbench for my project",
    "Summarize a document for me",
    "Write a small script for a repetitive task",
];

function PlaygroundEmptyCustomizationRow(): React.ReactNode {
    const store = usePlaygroundStore();
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const keyboard = usePlaygroundKeyboard();

    return <div className={PlaygroundEmptyCustomizationClass}>
        {STARTER_PROMPTS.map(prompt => (
            <button
                key={prompt}
                type="button"
                className="empty-custom-chip"
                onClick={() => store.setComposerPrompt(currentThreadId, prompt)}
            >
                <Icon name="heroSparkles" size={14}/>
                <span>{prompt}</span>
            </button>
        ))}
        <button
            type="button"
            className="empty-custom-chip"
            onClick={() => keyboard.openSettings("instructions")}
        >
            <Icon name="heroCog6Tooth" size={14}/>
            <span>Customize instructions & skills</span>
        </button>
    </div>;
}

const PlaygroundEmptyCustomizationClass = injectStyle("playground-empty-customization", k => `
    ${k} {
        display: flex;
        align-items: center;
        justify-content: center;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 10px;
    }
    ${k} .empty-custom-chip {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 5px 11px;
        border-radius: 999px;
        border: 1px solid var(--playground-border, var(--borderColor));
        background: transparent;
        color: var(--textSecondary);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    ${k} .empty-custom-chip:hover {
        background: var(--playground-hover, var(--dialogToolbar));
        border-color: var(--playground-border-hover, var(--borderColorHover));
        color: var(--textPrimary);
    }
`);

const PlaygroundSlashMenuClass = injectStyle("playground-slash-menu", k => `
    ${k} {
        position: absolute;
        left: 0;
        right: 0;
        bottom: calc(100% + 8px);
        z-index: 30;
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 6px;
        max-height: 280px;
        overflow-y: auto;
        border-radius: 10px;
        border: 1px solid var(--playground-border, var(--borderColor));
        background: var(--playground-panel, var(--backgroundCard));
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
    }
    ${k} .slash-menu-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        width: 100%;
        padding: 7px 10px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textPrimary);
        font: inherit;
        font-size: 12.5px;
        text-align: left;
        cursor: pointer;
    }
    ${k} .slash-menu-item[data-manage="true"] {
        margin-top: 4px;
        padding-top: 8px;
        border-top: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 0 0 6px 6px;
        color: var(--textSecondary);
    }
    ${k} .slash-menu-item[data-active="true"],
    ${k} .slash-menu-item:hover {
        background: var(--playground-hover, var(--dialogToolbar));
        color: var(--textPrimary);
    }
    ${k} .slash-menu-left {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
        flex: 1;
    }
    ${k} .slash-menu-left svg {
        flex: none;
        color: var(--textSecondary);
    }
    ${k} .slash-menu-command {
        font-family: var(--monospace);
        font-weight: 600;
        flex: none;
    }
    ${k} .slash-menu-item[data-manage="true"] .slash-menu-command {
        font-family: var(--sansSerif);
        font-weight: 500;
    }
    ${k} .slash-menu-desc {
        color: var(--textSecondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
    }
    ${k} .slash-menu-badge {
        flex: none;
        font-size: 11px;
        padding: 1px 7px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--textPrimary) 8%, transparent);
        color: var(--textSecondary);
    }
`);
