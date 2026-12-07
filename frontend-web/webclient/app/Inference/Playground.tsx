
import * as React from "react";

import {callAPI} from "@/Authentication/DataHook";
import {MainContainer} from "@/ui-components/MainContainer";
import {Box, Button, Flex, Icon, Link, Text, TextArea,} from "@/ui-components";
import AppRoutes from "@/Routes";
import {Toggle} from "@/ui-components/Toggle";
import {default as ReactModal} from "react-modal";
import UcxView, {UcxComponentRegistry, UcxFunctionRegistry, UcxRenderContext, UcxSpinner} from "@/UCX/UcxView";
import {UiNode, Value, ValueKind} from "@/UCX/protocol";
import {copyToClipboard, doNothing, extensionFromPath, extensionType, stopPropagation, stopPropagationAndPreventDefault, typeFromMime} from "@/UtilityFunctions";
import {addStandardInputDialog} from "@/UtilityComponents";
import {sendFailureNotification} from "@/Notifications";
import {Operation, Operations} from "@/ui-components/Operation";
import {openPlayground} from "./api";
import {sizeToString} from "@/Utilities/FileUtilities";
import {formatNumber} from "@/Utilities/NumberFormatting";
import {ProjectSwitcher} from "@/Project/ProjectSwitcher";
import {useProjectId} from "@/Project/Api";
import {usePage} from "@/Navigation/Redux";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import Tooltip from "@/ui-components/Tooltip";
import {injectStyle, injectStyleSimple} from "@/Unstyled";
import {RichSelect} from "@/ui-components/RichSelect";
import {format, isToday} from "date-fns";
import ModelInferenceLogo from "./ModelLogo";
import {MarkdownDocument} from "@/ui-components/Markdown";
import {CopyButton} from "@/ui-components/CopyButton";
import {IconButton} from "@/ui-components/IconButton";
import {ChunkedFileReader} from "@/Files/ChunkedFileReader";
import TabbedCard, {TabbedCardTab} from "@/ui-components/TabbedCard";
import CodeSnippet from "@/ui-components/CodeSnippet";
import {IconName} from "@/ui-components/Icon";
import {inferenceThreadStore} from "./ThreadStore";
import {NewWorkbenchButton, PendingApprovalCard, pendingApprovalFromModel, prepareWorkbenchForThread, formatRemainingTime, workbenchesFromModel, workspaceStatusFromModel, WorkspaceSwitcher} from "./WorkspaceControls";
import {findDomAttributeFromAncestors} from "@/Utilities/HTMLUtilities";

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
        --playground-panel: #ffffff;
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
    }

    html.dark ${k} {
        --backgroundDefault: #161719;
        --dialogToolbar: #2a2d32;
        --borderColor: #3d424a;
        --borderColorHover: #5a616c;
        --textSecondary: #b2b7bf;
        --playground-panel: #22252a;
        --playground-surface: #121314;
        --playground-surface-raised: #2a2d32;
        --playground-hover: #30343a;
        --playground-active: #3d4148;
        --playground-user-bg: #383c43;
        --playground-user-text: #f3f5f7;
        --playground-logo-bg: #292c31;
        --playground-border: #3f444c;
        --playground-border-hover: #626975;
    }
`);

const ThreadListClass = injectStyle("inference-thread-list", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 14px;
        padding: 2px;
    }

    ${k} .inference-workbench-group {
        display: flex;
        flex-direction: column;
        gap: 5px;
    }

    ${k} .inference-workbench-heading {
        display: flex;
        align-items: center;
        gap: 6px;
        height: 26px;
        padding: 0 2px;
        border-radius: 6px;
        color: var(--textSecondary);
    }

    ${k} .inference-workbench-heading:hover {
        background: var(--rowHover);
    }

    ${k} .inference-workbench-group[data-active="true"] .inference-workbench-heading {
        color: var(--textPrimary);
    }

    ${k} .inference-workbench-icon {
        flex: none;
        opacity: 0.8;
    }

    ${k} .inference-workbench-title-btn {
        flex: 1;
        min-width: 0;
        height: 100%;
        padding: 0 4px 0 0;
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
        padding: 2px 8px 4px 18px;
        font-size: 12px;
        color: var(--textSecondary);
        opacity: 0.75;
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
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
    }

    ${k} .inference-workbench-add:hover {
        background: var(--borderColorHover);
        color: var(--textPrimary);
    }

    ${k} .inference-thread-tabs {
        display: flex;
        flex-direction: column;
        gap: 6px;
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
        background: var(--rowHover);
        color: var(--textPrimary);
    }

    ${k} .inference-thread-row[data-active="true"] {
        background: var(--rowActive);
        color: var(--textPrimary);
    }

    html.dark ${k} .inference-thread-row:hover {
        background: #15181c;
    }

    html.dark ${k} .inference-thread-row[data-active="true"] {
        background: #1a1e23;
    }
`);

const MAX_TEXT_ATTACHMENT_BYTES = 128 * 1024;
const PLAYGROUND_SCROLL_BOTTOM_THRESHOLD = 16;
const PLAYGROUND_REHYDRATE_PATHS = [
    "developer",
    "chat.modelId",
    "chat.streaming",
    "chat.maxCompletionTokens",
    "chat.temperature",
    "chat.topP",
    "chat.systemPrompt",
    "chat.presencePenalty",
    "chat.frequencyPenalty",
    "chat.reasoningEffort",
    "chat.logprobs",
    "chat.topLogprobs",
];
const PlaygroundProviderDomainContext = React.createContext("");
const PlaygroundImageAccessContext = React.createContext<PlaygroundSession | null>(null);
const PlaygroundImageOpenContext = React.createContext<(part: ChatMessagePart) => void>(() => undefined);
const PlaygroundThreadImagesContext = React.createContext<Map<string, ChatMessagePart>>(new Map());
const PlaygroundTranscriptionAvailableContext = React.createContext(false);
const PlaygroundTranscriptionCapabilitiesContext = React.createContext<string[]>([]);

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

const playgroundComponents: UcxComponentRegistry = {
    inference_chat_composer: (ctx: UcxRenderContext) => <PlaygroundChatComposer {...ctx}/>,
};

function PlaygroundChatComposer({node, model, scope, fn}: UcxRenderContext): React.ReactNode {
        const placeholder = stringProp(node, "placeholder", "Ask something");
        const rows = numberProp(node, "rows", 8);
        const sendIcon = stringProp(node, "sendIcon", "heroPaperAirplane");
        const disabled = boolProp(node, "disabled", false);
        const streamingThreadId = stringProp(node, "streamingThreadId", "");
        const currentThreadId = stringValue(fn.modelValue(model, "currentThreadId", scope));
        const propModelOptions = optionsProp(node, "modelOptions");
        const modelOptions = propModelOptions.length > 0 ? propModelOptions : textGenerationModelOptions(fn.modelValue(model, "models"));
        const selectedModel = stringValue(fn.modelValue(model, "chat.modelId", scope));
        const selectedModelOption = modelOptions.find(option => option.key === selectedModel);
        const selectedCapabilities = modelCapabilities(model, selectedModel);
        const imageGenerationModel = stringValue(fn.modelValue(model, "imageGenerationModel"));
        const imageEditModel = stringValue(fn.modelValue(model, "imageEditModel"));
        const transcriptionModel = stringValue(fn.modelValue(model, "transcriptionModel"));
        const reasoningEfforts = modelReasoningEfforts(model, selectedModel);
        const reasoningEffort = stringValue(fn.modelValue(model, "chat.reasoningEffort", scope));
        const selectedReasoningEffort = reasoningEfforts.find(option => option.key === reasoningEffort);
        const [localDraft, setLocalDraft] = React.useState(() => stringValue(fn.modelValue(model, node.bindPath, scope)));
        const value = localDraft;
        const setValue = setLocalDraft;
        const providerDomain = React.useContext(PlaygroundProviderDomainContext);
        const fileInputRef = React.useRef<HTMLInputElement | null>(null);
        const uploadCancelRef = React.useRef<Record<string, {cancelled: boolean; attachmentId: string | null}>>({});
        const [attachments, setAttachments] = React.useState<PlaygroundUploadAttachment[]>([]);
        const [dragActive, setDragActive] = React.useState(false);
        const [preparingWorkbench, setPreparingWorkbench] = React.useState(false);
        const canSend = !disabled && !preparingWorkbench && value.trim() !== "" && attachments.every(attachment => attachment.status === "uploaded");
        const streaming = streamingThreadId !== "" && streamingThreadId === currentThreadId;

        const stop = () => {
            if (!streaming) return;
            fn.sendUiEvent("chatComposerStop", "click", {
                kind: ValueKind.String,
                string: currentThreadId,
            });
        };

        const send = async () => {
            if (!canSend) return;
            const trimmedValue = value.trim();
            const developmentMode = boolValue(fn.modelValue(model, "developmentMode"));
            const isSlashCommand = trimmedValue.startsWith("/");
            const slashCommand = isSlashCommand ? trimmedValue.split(/\s+/, 1)[0] : "";
            const isCompactionCommand = slashCommand === "/compact" || slashCommand === "/test-compaction" || slashCommand === "/test-compaction2";
            if (isSlashCommand && !isCompactionCommand && slashCommand !== "/image" && slashCommand !== "/transcribe" && !developmentMode) {
                sendFailureNotification(`Unknown command "${slashCommand}". Messages starting with "/" are reserved for commands.`);
                return;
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
            if (!isCompactionCommand) {
                setPreparingWorkbench(true);
                const ready = await prepareWorkbenchForThread(model, fn, currentThreadId);
                setPreparingWorkbench(false);
                if (!ready) return;
            }
            const sentAttachments = attachments.filter(attachment =>
                attachment.kind === "text" || attachment.kind === "convertible" || attachment.attachmentId !== null);
            fn.sendUiEvent(node.id, "click", {
                kind: ValueKind.Object,
                object: {
                    prompt: {kind: ValueKind.String, string: value},
                    attachments: {
                        kind: ValueKind.List,
                        list: sentAttachments.map(attachment => ({
                            kind: ValueKind.Object,
                            object: {
                                kind: {kind: ValueKind.String, string: attachment.kind === "convertible" ? "text" : attachment.kind},
                                attachmentId: {kind: ValueKind.String, string: attachment.attachmentId ?? ""},
                                fileName: {kind: ValueKind.String, string: attachment.fileName},
                                url: {kind: ValueKind.String, string: attachment.attachmentId === null || attachment.kind === "convertible" ? "" : playgroundAttachmentUrl(providerDomain, attachment.attachmentId)},
                                text: {kind: ValueKind.String, string: attachment.text},
                            },
                        })),
                    },
                },
            });
            setValue("");
            setAttachments([]);
            uploadCancelRef.current = {};
        };

        const removeAttachment = (localId: string) => {
            const cancelState = uploadCancelRef.current[localId];
            if (cancelState) {
                cancelState.cancelled = true;
                if (cancelState.attachmentId) {
                    void fn.invokeRpc("inferenceAttachmentDelete", {id: cancelState.attachmentId}, 30000).catch(doNothing);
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
                const created = await fn.invokeRpc("inferenceAttachmentCreate", {filename: file.name}, 30000) as Record<string, unknown>;
                const attachmentId = typeof created.id === "string" ? created.id : "";
                if (attachmentId === "") throw new Error("Attachment upload failed: missing id");
                cancelState.attachmentId = attachmentId;
                setAttachments(current => current.map(item => item.localId === localId ? {...item, attachmentId} : item));

                if (cancelState.cancelled) {
                    await fn.invokeRpc("inferenceAttachmentDelete", {id: attachmentId}, 30000);
                    return;
                }

                const reader = new ChunkedFileReader(file);
                while (!reader.isEof()) {
                    if (cancelState.cancelled) {
                        await fn.invokeRpc("inferenceAttachmentDelete", {id: attachmentId}, 30000);
                        return;
                    }
                    const chunk = new Uint8Array(await reader.readChunk(512 * 1024));
                    await fn.invokeRpc("inferenceAttachmentAppend", {id: attachmentId, data: chunk}, 120000);
                    setAttachments(current => current.map(item => item.localId === localId ? {...item, uploadedBytes: reader.offset} : item));
                }

                if (cancelState.cancelled) {
                    await fn.invokeRpc("inferenceAttachmentDelete", {id: attachmentId}, 30000);
                    return;
                }
                if (kind === "convertible") {
                    setAttachments(current => current.map(item => item.localId === localId ? {...item, status: "converting", uploadedBytes: file.size} : item));
                    const converted = await fn.invokeRpc("inferenceAttachmentConvertToMarkdown", {id: attachmentId}, 150000) as Record<string, unknown>;
                    const markdownAttachmentId = typeof converted.id === "string" ? converted.id : "";
                    if (markdownAttachmentId === "") throw new Error("Attachment conversion failed: missing markdown id");
                    if (cancelState.cancelled) {
                        await fn.invokeRpc("inferenceAttachmentDelete", {id: attachmentId}, 30000);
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
                className={ComposerActionButtonHoverClass}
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
                    width: "100%",
                    flexShrink: 0,
                    display: "flex",
                    flexDirection: "column",
                    minHeight: 104,
                    border: dragActive ? "1px solid var(--primaryMain)" : "1px solid var(--playground-border, var(--borderColor))",
                    borderRadius: 16,
                    background: dragActive ? "var(--playground-hover, var(--dialogToolbar))" : "var(--playground-surface, var(--backgroundDefault))",
                    overflow: "hidden",
                }}
            >
                <input ref={fileInputRef} type="file" multiple style={{display: "none"}} onChange={onFilesSelected}/>
                <TextArea
                    resize={"none"}
                    rows={rows}
                    placeholder={placeholder}
                    value={value}
                    onChange={(ev) => {
                        const next = ev.currentTarget.value;
                        setValue(next);
                    }}
                    onKeyDown={(ev) => {
                        if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                            ev.preventDefault();
                            ev.stopPropagation();
                            send();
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
                            ? `Edit image with ${playgroundModelTitle(model, imageEditModel) || "No image-edit default configured"}`
                            : `Generate image with ${playgroundModelTitle(model, imageGenerationModel) || "No image default configured"}`}
                    </div>
                ) : null}
                {/^\/transcribe(?:\s|$)/.test(value) ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                    Transcribe audio with {playgroundModelTitle(model, transcriptionModel) || "No transcription default configured"}
                </div> : null}
                {/^\/compact(?:\s|$)/.test(value.trimStart()) ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>
                    Compact conversation history. Optional: add focus instructions after /compact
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
                        <span style={{display: "inline-flex"}}>
                            <button type="button" disabled={disabled} onClick={() => fileInputRef.current?.click()} className={ComposerActionButtonClass}>
                                <Icon name="heroPlus" size={18}/>
                            </button>
                        </span>
                    }>
                        Attach file
                    </Tooltip>
                    <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                        items={modelOptions}
                        keys={["key", "value"]}
                        selected={selectedModelOption}
                        onSelect={(option) => fn.sendModelInput("chat.modelId", {kind: ValueKind.String, string: option.key}, "chat.modelId")}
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
                    <div style={{flex: 1}}/>
                    {reasoningEfforts.length === 0 ? null : <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                        items={reasoningEfforts}
                        keys={["key", "value"]}
                        selected={selectedReasoningEffort}
                        onSelect={option => fn.sendModelInput("chat.reasoningEffort", {kind: ValueKind.String, string: option.key}, "chat.reasoningEffort")}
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
                    />}
                    <Tooltip tooltipContentWidth={80} trigger={
                        <span style={{display: "inline-flex"}}>
                            {streaming ? (
                                <button type="button" onClick={stop}
                                        className={ComposerActionButtonClass}>
                                    <Icon name="heroStop" size={18}/>
                                </button>
                            ) : (
                                <button type="button" disabled={!canSend} onClick={send}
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

type ThreadListItem = { id: string; title: string; updatedAt: number; runState?: string; workspaceJobId?: string; workbenchId?: string };

type ChatMessagePart = {
    kind: "text" | "thinking" | "image" | "video" | "audio" | "attachment" | "tool" | "transcript" | "workspace_file" | "compaction";
    fileId?: string;
    filePath?: string;
    transcriptPath?: string;
    transcriptUrl?: string;
    transcriptionFormat?: string;
    audioMilliseconds?: number;
    imageId?: string;
    imagePath?: string;
    modelName?: string;
    prompt?: string;
    revisedPrompt?: string;
    workspacePath?: string;
    workspaceContainerPath?: string;
    text: string;
    summary: string;
    body: string;
    open: boolean;
    fileName: string;
    url: string;
    toolName: string;
    status: string;
};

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

type PlaygroundFrameProps = {
    model: Record<string, Value>;
    fn?: UcxFunctionRegistry;
    ucxContent?: React.ReactNode;
    connected: boolean;
    mounted: boolean;
    loadingSession?: boolean;
    error?: string;
    connectionStatus?: string;
    noAllocation?: boolean;
    noStorage?: boolean;
};

const PlaygroundWorkspaceClass = injectStyle("inference-playground-workspace", k => `
    ${k} .playground-body {
        display: flex;
        flex-direction: row;
        gap: 32px;
        align-self: stretch;
        width: 100%;
        min-height: 0;
        height: calc(100vh - 115px);
    }

    ${k} .playground-main {
        flex: 1;
        min-width: 0;
        min-height: 0;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        gap: 16px;
        padding: 16px;
        border-radius: 18px;
        border: 1px solid var(--borderColor);
        background: var(--playground-panel, transparent);
    }

    ${k} .playground-sidebar {
        width: 320px;
        flex-shrink: 0;
        min-height: 0;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        gap: 16px;
        border-radius: 16px;
        padding: 16px;
        border: 1px solid var(--borderColor);
        background: var(--playground-panel, transparent);
    }

    ${k} .playground-sidebar-header,
    ${k} .playground-sidebar-footer {
        flex-shrink: 0;
    }

    ${k} .playground-thread-header {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding-top: 8px;
    }

    ${k} .playground-thread-actions {
        display: flex;
        flex-direction: column;
        align-items: stretch;
        gap: 8px;
    }

    ${k} .playground-sidebar-footer {
        display: flex;
        gap: 16px;
        flex-direction: column;
    }

    ${k} .playground-sidebar-body {
        min-height: 0;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        flex-grow: 1;
        gap: 16px;
    }

    ${k} .playground-body {
        margin-top: 16px;
    }

    ${k} .threads-popover-toggle {
        display: none;
    }

    @media (max-width: 900px) {
        ${k} .playground-body {
            height: auto;
            flex-direction: column;
        }

        ${k} .playground-main {
            min-height: 62vh;
        }

        ${k} .playground-body {
            height: calc(100vh - 116px);
        }

        ${k} {
            --popOverWidth: min(400px, 100vw - var(--sidebarWidth) - 42px);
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
            background: var(--backgroundDefault);
            border: 1px solid var(--borderColor);
            padding-left: 8px;
            padding-top: 6px;
            transition: right 0.25s cubic-bezier(0.5,1,0.5,1);
        }

        ${k} .threads-popover-toggle[data-open=true] {
            right: calc(var(--popOverWidth) - 1px);
            border-right: 0;
        }

        ${k} .playground-sidebar {
            position: fixed;
            top: 0;
            right: calc(0px - var(--popOverWidth));
            width: var(--popOverWidth);
            height: 100%;
            border-top-right-radius: 0;
            border-bottom-right-radius: 0;
            transition: right 0.25s cubic-bezier(0.5,1,0.5,1);
        }

        ${k} .playground-sidebar[data-open=true] {
            right: 0;
        }
    }

    @media (max-width: 500px) {
        ${k} {
            margin: -16px;
            height: 100vh;
        }

        ${k} > div {
            border-radius: 0;
            height: 100%;
        }

        ${k} > div > div {
            height: 100%;
        }

        ${k} div.playground-main {
            border: none;
            padding: 0;
            padding-bottom: 1px;
        }

        ${k} .playground-body {
            height: calc(100vh - 76px);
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

function playgroundRequestTranscription(fn: UcxFunctionRegistry, fileId: string, format: string): void {
    fn.sendUiEvent("transcribeAttachment", "click", {kind: ValueKind.Object, object: {
        fileId: {kind: ValueKind.String, string: fileId},
        format: {kind: ValueKind.String, string: format},
    }});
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

function PlaygroundTranscriptPart({part, fn}: {part: ChatMessagePart; fn: UcxFunctionRegistry}): React.ReactNode {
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
                {capabilities.includes("SpeechToTextTimestamps") && part.transcriptionFormat !== "timestamps" && part.transcriptionFormat !== "speakers" ? <Button type="button" m={0} color="secondaryMain" onClick={() => playgroundRequestTranscription(fn, part.fileId!, "timestamps")}>Add timestamps</Button> : null}
                {capabilities.includes("SpeechToTextSpeakerLabels") && part.transcriptionFormat !== "speakers" ? <Button type="button" m={0} color="secondaryMain" onClick={() => playgroundRequestTranscription(fn, part.fileId!, "speakers")}>Add speaker labels</Button> : null}
            </> : null}
        </div>
        {open ? error ? <p role="alert">{error}</p> : text === null ? <UcxSpinner/> : <pre style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 420, overflowY: "auto", fontFamily: "inherit"}}>{text || "The ASR model returned no transcript text."}</pre> : null}
    </section>;
}

type ChatMessageNodeProps = {
    message: ChatMessageViewModel;
    modelOptions: PlaygroundOption[];
    currentModelId: string;
    fn: UcxFunctionRegistry;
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
    const [source, setSource] = React.useState("");
    const [failed, setFailed] = React.useState(false);
    React.useEffect(() => {
        setSource("");
        setFailed(false);
        if (part.url) {
            setSource(part.url);
            return;
        }
        if (!part.imagePath) return;
        if (!access) return;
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
            setSource(objectUrl);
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

function playgroundMarkdownImagePart(imagePath: string, alt: string): ChatMessagePart {
    return {
        kind: "image",
        imagePath,
        fileName: alt || "Image",
        text: "",
        summary: "",
        body: "",
        open: false,
        url: "",
        toolName: "",
        status: "",
    };
}

function PlaygroundMarkdownImage({src, alt, parts}: {
    src: string;
    alt: string;
    parts: ChatMessagePart[];
}): React.ReactNode {
    const threadImagesByPath = React.useContext(PlaygroundThreadImagesContext);
    if (!src.startsWith(PlaygroundMarkdownImagePrefix)) return null;
    const imagePath = src.slice(PlaygroundMarkdownImagePrefix.length);
    if (imagePath === "") return null;
    const part = parts.find(candidate =>
        candidate.imagePath === imagePath &&
        (candidate.kind === "image" || candidate.kind === "workspace_file")
    ) ?? threadImagesByPath.get(imagePath);
    return <PlaygroundImagePart part={part ?? playgroundMarkdownImagePart(imagePath, alt)} inline/>;
}

function playgroundMarkdownImagePaths(parts: ChatMessagePart[]): Set<string> {
    const paths = new Set<string>();
    for (const part of parts) {
        if (part.kind !== "text" || !part.text.includes(PlaygroundMarkdownImagePrefix)) continue;
        for (const match of part.text.matchAll(/!\[[^\]]*\]\(\s*<?#ucloud-image:([^)>\s]+)>?\s*\)/g)) {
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
        {parts.map((part, index) => part.imagePath !== ""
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

const ChatMessageNode = React.memo(function ChatMessageNode({message, modelOptions, currentModelId, fn}: ChatMessageNodeProps): React.ReactNode {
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
            {renderMessageParts(message.parts, !responseFinished, fn)}
            {!responseFinished ? null : (
                <Flex className={ComposerActionButtonHoverClass} alignItems="center" gap="8px" color="textSecondary" fontSize="12px" flexWrap="wrap">
                    {message.content ? <CopyButton onClick={() => copyToClipboard(message.content)}/> : null}
                    {message.directImage || message.directTranscription ? (
                        <IconButton
                            tooltip={message.directTranscription ? "Run transcription again" : "Generate again"}
                            icon="heroArrowPath"
                            onClick={() => fn.sendUiEvent("regenerateChat", "click", {
                                kind: ValueKind.Object,
                                object: {
                                    messageIndex: {kind: ValueKind.S64, s64: message.messageIndex},
                                },
                            })}
                        />
                    ) : (
                        <RichSelect<PlaygroundOption, keyof PlaygroundOption>
                            items={modelOptions}
                            keys={["key", "value"]}
                            selected={selectedModelOption}
                            onSelect={(option) => fn.sendUiEvent("regenerateChat", "click", {
                                kind: ValueKind.Object,
                                object: {
                                    modelId: {kind: ValueKind.String, string: option.key},
                                    messageIndex: {kind: ValueKind.S64, s64: message.messageIndex},
                                },
                            })}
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
    if (prev.message === next.message) return prev.fn === next.fn;
    if (prev.fn !== next.fn || !chatMessageViewModelEqual(prev.message, next.message)) return false;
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
    const image = React.useCallback((src: string, alt: string) => (
        <PlaygroundMarkdownImage src={src} alt={alt} parts={parts}/>
    ), [parts]);
    if (!streaming) return <MarkdownDocument text={text} image={image}/>;

    const stableText = stableStreamingMarkdownPrefix(text);
    return <MarkdownDocument text={stableText} image={image}/>;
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
    workbench_start: "heroServer",
};

function renderMessageParts(parts: ChatMessagePart[], streaming: boolean, fn: UcxFunctionRegistry): React.ReactNode[] {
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
            result.push(<PlaygroundTranscriptPart key={part.transcriptPath || index} part={part} fn={fn}/>);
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
    const errors = indexed.filter(({part}) => !tracePartRunning(part, streaming) && part.status === "error");
    const rows = expanded ? indexed : errors;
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
        case "attach_job_file": return `attached ${traceSummaryCount(count, "file")}`;
        case "workbench_start": return "started the workbench job";
        case "web_fetch": return `fetched ${traceSummaryCount(count, "page")}`;
        case "propose_workbench": return `proposed ${traceSummaryCount(count, "workbench", "workbenches")}`;
        case "request_folder_mount": return `requested ${traceSummaryCount(count, "folder mount")}`;
        case "request_extend_time": return count === 1 ? "requested more time" : `requested ${formatNumber(count)} time extensions`;
        case "request_internet_access": return count === 1 ? "requested internet access" : `requested internet access ${formatNumber(count)} times`;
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
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(value => !value)}
                className={TraceRowClass}
                style={{
                    width: "100%",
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
            case "web_fetch": return "Failed to fetch web page";
            case "propose_workbench": return "Workbench proposal failed";
            case "attach_job_file": return "Failed to attach job file";
            case "workbench_start": return "Failed to start workbench job";
            case "request_folder_mount": return "Folder mount request failed";
            case "request_extend_time": return "Time extension request failed";
            case "request_internet_access": return "Internet access request failed";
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
            case "web_fetch": return "Fetching web page";
            case "propose_workbench": return "Proposing workbench";
            case "attach_job_file": return "Attaching job file";
            case "workbench_start": return "Starting workbench job";
            case "request_folder_mount": return "Requesting folder mount";
            case "request_extend_time": return "Requesting time extension";
            case "request_internet_access": return "Requesting internet access";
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
        case "web_fetch": return "Fetched web page";
        case "propose_workbench": return "Proposed workbench";
        case "attach_job_file": return "Attached job file";
        case "workbench_start": return "Started workbench job";
        case "request_folder_mount": return "Requested folder mount";
        case "request_extend_time": return "Requested more time";
        case "request_internet_access": return "Requested internet access";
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

function ReadToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const path = toolText(result, "path", "file_path", "filePath") || toolText(argumentsValue, "path", "file_path", "filePath");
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

function ThreadListNode({
    node,
    model,
    fn,
    connected,
    connectionStatus,
    onNewThreadInWorkbench,
}: Pick<UcxRenderContext, "node" | "model" | "fn"> & {
    connected: boolean;
    connectionStatus: string;
    onNewThreadInWorkbench?: (workbenchId: string) => void;
}): React.ReactNode {
    const [operations, setOperations] = React.useState<
        Operation<ThreadListItem>[]
    >([]);
    const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(() => new Set());
    const openOperationsRef = React.useRef<(left: number, top: number) => void>(doNothing);
    const threads = threadListValue(fn.modelValue(model, node.bindPath));
    const currentThreadId = stringValue(fn.modelValue(model, "currentThreadId"));
    const loadingThreadIds = stringListValue(fn.modelValue(model, "loadingThreadIds"));
    const workbenches = workbenchesFromModel(model, fn);
    const workspace = workspaceStatusFromModel(model, fn);

    const threadOperations = React.useCallback(
        (thread: ThreadListItem): Operation<ThreadListItem>[] => [
            {
                text: "Rename",
                icon: "heroPencil",
                enabled: () => true,
                onClick: async () => {
                    try {
                        const result = await addStandardInputDialog({
                            title: "Rename thread",
                            placeholder: thread.title,
                            confirmText: "Rename",
                            validator: (value) => value.trim() !== "",
                            validationFailureMessage: "Thread title cannot be empty",
                        });
                        fn.sendUiEvent("renameThreadFromMenu", "click", {
                            kind: ValueKind.Object,
                            object: {
                                id: {kind: ValueKind.String, string: thread.id},
                                title: {kind: ValueKind.String, string: result.result},
                            },
                        });
                    } catch {
                        // Dialog cancelled.
                    }
                },
            },
            {
                text: "Delete",
                icon: "heroTrash",
                color: "errorMain",
                confirm: true,
                confirmationText: "Are you sure you want to delete this thread?",
                confirmationButtonText: "Delete",
                enabled: () => true,
                onClick: () =>
                    fn.sendUiEvent("deleteThread", "click", {
                        kind: ValueKind.String,
                        string: thread.id,
                    }),
            },
        ],
        [fn]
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

    React.useEffect(() => {
        setCollapsedGroups(previous => {
            if (!previous.has(activeGroupKey)) return previous;
            const next = new Set(previous);
            next.delete(activeGroupKey);
            return next;
        });
    }, [activeGroupKey]);

    return (
        <Box
            className={ThreadListClass}
            style={{
                position: "relative",
            }}
        >
            {orderedGroups.map(group => {
                const key = groupKey(group.workbenchId);
                const collapsed = collapsedGroups.has(key);
                const active = key === activeGroupKey;
                const title = group.workbench?.name || (group.workbenchId === "" ? "Chats" : "Workbench");
                const folderPath = group.workbench?.folderPath ?? "";
                const newThreadLabel = group.workbenchId === "" ? "New chat" : `New thread in ${title}`;
                const showTimeWarning = active && group.workbenchId !== "" &&
                    workspace.state === "RUNNING" &&
                    workspace.timeRemainingSeconds > 0 &&
                    workspace.timeRemainingSeconds < 3600;

                return (
                    <div
                        key={key}
                        className="inference-workbench-group"
                        data-active={active}
                    >
                        <div className="inference-workbench-heading" title={folderPath}>
                            {group.workbenchId === "" ? <Icon className="inference-workbench-icon" name="heroChatBubbleLeftRight" size={13}/> : null}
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
                                    {formatRemainingTime(workspace.timeRemainingSeconds)}
                                </span> : null}
                            </button>
                            {group.workbenchId !== "" ? <WorkspaceSwitcher
                                model={model}
                                fn={fn}
                                connected={connected}
                                connectionStatus={connectionStatus}
                                threadId={currentThreadId}
                                workbench={group.workbench}
                                isActive={active}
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
                                            onContextMenu={(ev) => {
                                                ev.preventDefault();
                                                ev.stopPropagation();
                                                openMenu(ev.clientX, ev.clientY);
                                            }}
                                        >
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    fn.sendUiEvent("openThread", "click", {
                                                        kind: ValueKind.String,
                                                        string: thread.id,
                                                    })
                                                }
                                                style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    gap: 8,
                                                    flex: 1,
                                                    minWidth: 0,
                                                    border: 0,
                                                    padding: "0 6px 0 18px",
                                                    textAlign: "left",
                                                    cursor: "pointer",
                                                    background: "transparent",
                                                    color: "inherit",
                                                    whiteSpace: "nowrap",
                                                    overflow: "hidden",
                                                    textOverflow: "ellipsis",
                                                }}
                                            >
                                                {loadingThreadIds.includes(thread.id) || thread.runState === "running" ? <UcxSpinner size={14}/> : thread.runState === "awaiting_approval" ? <span title="Waiting for approval" style={{width: 8, height: 8, borderRadius: "50%", background: "var(--warningMain)", flexShrink: 0}}/> : null}
                                                <span style={{minWidth: 0, overflow: "hidden", textOverflow: "ellipsis"}}>{thread.title}</span>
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
                row={threads[0] ?? {id: "", title: ""}}
                hidden
                location="IN_ROW"
            />
        </Box>
    );
}

function PlaygroundFrame({model, fn, ucxContent, connected, mounted, loadingSession = false, error = "", noAllocation = false, noStorage = false}: PlaygroundFrameProps): React.ReactNode {
    const connectionStatus = loadingSession || !mounted ? "Connecting..." : !connected ? "Reconnecting..." : error !== "" ? "Connection issue" : "Connected";
    const disabledReason = noStorage
        ? "Storage resources are required to use the AI platform"
        : noAllocation ? "You need to apply for resources before you can use the chat" : "";

    return (
        <MainContainer
            main={
                <div className={`${PlaygroundThemeClass} ${PlaygroundWorkspaceClass}`} style={{display: "flex", flexDirection: "column", gap: 8, minHeight: 0}}>
                    {ucxContent ? <div style={{display: "none"}}>{ucxContent}</div> : null}
                    <TabbedCard
                        style={{flex: 1, minHeight: 0, overflow: "hidden"}}
                        rightControls={<>
                            <DeveloperModeToggle model={model} fn={fn} connected={connected && mounted}/>
                            <ProjectSwitcher/>
                        </>}
                    >
                        <TabbedCardTab name="Chat" icon="heroChatBubbleLeftRight">
                            <PlaygroundWorkspace
                                model={model}
                                fn={fn}
                                connected={connected && mounted && error === ""}
                                connectionStatus={connectionStatus}
                                disabledReason={disabledReason}
                                disabledReasonIsStorage={noStorage}
                            />
                        </TabbedCardTab>
                    </TabbedCard>
                </div>
            }
        />
    );
}

function DeveloperModeToggle({model, fn, connected}: {model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean}): React.ReactNode {
    const developer = boolValue(fn?.modelValue(model, "developer") ?? model.developer);
    return <Flex style={{alignItems: "center", gap: 8, marginRight: 16}} className={ResponsiveHide}>
        <span style={{fontWeight: 600, userSelect: "none"}}>Developer</span>
        <Toggle height={18} checked={developer} onChange={() => connected && fn?.sendModelInput("developer", {kind: ValueKind.Bool, bool: !developer}, "developerMode")}/>
    </Flex>;
}

function PlaygroundWorkspace({model, fn, connected, connectionStatus, disabledReason = "", disabledReasonIsStorage = false}: {model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean; connectionStatus: string; disabledReason?: string; disabledReasonIsStorage?: boolean}): React.ReactNode {
    const developer = boolValue(fn?.modelValue(model, "developer") ?? model.developer);
    const [showThreads, setShowThreads] = React.useState(false);
    const threads = threadListValue(fn?.modelValue(model, "threads") ?? model.threads);
    const currentThreadId = stringValue(fn?.modelValue(model, "currentThreadId") ?? model.currentThreadId);
    const pendingNewThreadRef = React.useRef<Set<string> | null>(null);

    React.useEffect(() => {
        const previousThreadIds = pendingNewThreadRef.current;
        if (!previousThreadIds) return;

        const createdThread = threads.find(thread => !previousThreadIds.has(thread.id));
        if (!createdThread) return;

        pendingNewThreadRef.current = null;
        if (createdThread.id !== currentThreadId) {
            fn?.sendUiEvent("openThread", "click", {
                kind: ValueKind.String,
                string: createdThread.id,
            });
        }
    }, [currentThreadId, fn, threads]);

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

        const routerWrapper = document.querySelector("[data-component='main']");
        if (routerWrapper) {
            routerWrapper.addEventListener("click", closeThreads)
        }

        window.addEventListener("resize", onResize);
        return () => {
            window.removeEventListener("resize", onResize);
            const routerWrapper = document.querySelector("[data-component='router-wrapper']");
            if (routerWrapper) { routerWrapper.removeEventListener("click", closeThreads); }
        }
    }, []);

    React.useEffect(() => {
        setShowThreads(false);
    }, [currentThreadId]);

    const newThread = () => {
        if (!connected || !fn) return;
        pendingNewThreadRef.current = new Set(threads.map(thread => thread.id));
        fn.sendUiEvent("newThread", "click");
    };
    const newThreadInWorkbench = (workbenchId: string) => {
        if (!connected || !fn) return;
        pendingNewThreadRef.current = new Set(threads.map(thread => thread.id));
        fn.sendUiEvent("newThreadInWorkbench", "click", {
            kind: ValueKind.String,
            string: workbenchId,
        });
    };
    const footer = <>
        <ContextWindowIndicator model={model} fn={fn}/>
        {developer ? <ConnectionStatusIndicator connected={connected} text={connectionStatus}/> : null}
    </>;

    return (
        <div className="playground-body">
            <div className="playground-main">
                <PlaygroundConversation model={model} fn={fn} connected={connected} disabledReason={disabledReason} disabledReasonIsStorage={disabledReasonIsStorage}/>
            </div>
            <div className="playground-sidebar" onClick={stopPropagation} data-open={showThreads}>
                {developer ? (
                    <PlaygroundDeveloperSidebar model={model} fn={fn} connected={connected} footer={footer}/>
                ) : (
                    <PlaygroundThreadSidebar model={model} fn={fn} connected={connected} connectionStatus={connectionStatus} footer={footer} onNewThread={newThread} onNewThreadInWorkbench={newThreadInWorkbench}/>
                )}
            </div>
            <div className="threads-popover-toggle" data-open={showThreads} onClick={e => {
                e.stopPropagation();
                setShowThreads(t => !t);
            }}>
                <Icon name="heroListBullet" size={28} />
            </div>
        </div>
    );
}

function PlaygroundSidebarShell({header, children, footer}: React.PropsWithChildren<{header?: React.ReactNode; footer: React.ReactNode}>): React.ReactNode {
    return <>
        {header ? <div className="playground-sidebar-header">{header}</div> : null}
        <div className="playground-sidebar-body">{children}</div>
        <div className="playground-sidebar-footer">{footer}</div>
    </>;
}

function ConnectionStatusIndicator({connected, text, compact = false}: {connected: boolean; text: string; compact?: boolean}): React.ReactNode {
    return <div style={{marginTop: "auto", marginBottom: compact ? 10 : undefined, display: "flex", alignItems: "center", justifyContent: compact ? "center" : undefined, gap: compact ? 0 : 8, color: "var(--textSecondary)", fontSize: 12}}>
        <Tooltip tooltipContentWidth={160} trigger={<div style={{width: 8, height: 8, borderRadius: 999, background: connected ? "var(--successMain)" : "var(--warningMain)"}}/>}>
            {text}
        </Tooltip>
        {!compact ? text : null}
    </div>;
}

function ContextWindowIndicator({model, fn}: {model: Record<string, Value>; fn?: UcxFunctionRegistry}): React.ReactNode {
    const input = numberValue(fn?.modelValue(model, "chat.usage.lastQuery.input") ?? model["chat.usage.lastQuery.input"]);
    const cachedInput = numberValue(fn?.modelValue(model, "chat.usage.lastQuery.cachedInput") ?? model["chat.usage.lastQuery.cachedInput"]);
    const output = numberValue(fn?.modelValue(model, "chat.usage.lastQuery.output") ?? model["chat.usage.lastQuery.output"]);
    const contextTokens = input + cachedInput + output;
    const modelId = stringValue(fn?.modelValue(model, "chat.modelId") ?? model["chat.modelId"]);
    const contextWindow = modelContextWindow(model, modelId);
    const percent = contextWindow > 0 ? Math.round((contextTokens / contextWindow) * 100) : null;

    if (contextTokens <= 0 && percent === null) return null;

    return <div style={{
        color: "var(--textSecondary)",
        fontSize: 12
    }}>
            <div style={{fontWeight: "bold"}}>Context window</div>
        <div style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 8,
        }}>
            <span>{compactTokenCount(contextTokens)} tokens</span>
            {percent === null ? null : <span>{percent}% used</span>}
        </div>
    </div>;

}

function PlaygroundConversation({model, fn, connected, disabledReason = "", disabledReasonIsStorage = false}: {model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean; disabledReason?: string; disabledReasonIsStorage?: boolean}): React.ReactNode {
    const messagesValue = fn?.modelValue(model, "chat.messages") ?? model["chat.messages"];
    const messageItems = messagesValue?.kind === ValueKind.List ? messagesValue.list : [];
    const streamingValue = fn?.modelValue(model, "chat.streamingMessages") ?? model["chat.streamingMessages"];
    const streamingItems = streamingValue?.kind === ValueKind.List ? streamingValue.list : [];
    const streamingThreadId = stringValue(fn?.modelValue(model, "chat.streamingThreadId") ?? model["chat.streamingThreadId"]);
    const loading = boolValue(fn?.modelValue(model, "chat.loading") ?? model["chat.loading"]);
    const compacting = boolValue(fn?.modelValue(model, "chat.compacting") ?? model["chat.compacting"]);
    const compactionStatus = stringValue(fn?.modelValue(model, "chat.compactionStatus") ?? model["chat.compactionStatus"]);
    const compactionsValue = fn?.modelValue(model, "chat.compactions") ?? model["chat.compactions"];
    const compactions = React.useMemo(() => compactionRecordsFromValue(compactionsValue), [compactionsValue]);
    const developer = boolValue(fn?.modelValue(model, "developer") ?? model.developer);
    const currentThreadId = stringValue(fn?.modelValue(model, "currentThreadId") ?? model.currentThreadId);
    const modelsValue = fn?.modelValue(model, "models") ?? model.models;
    const modelOptions = React.useMemo(() => textGenerationModelOptions(modelsValue), [modelsValue]);
    const currentModelId = stringValue(fn?.modelValue(model, "chat.modelId") ?? model["chat.modelId"]);
    const messages = React.useMemo(
        () => buildChatMessageViewModels(
            messageItems,
            currentThreadId,
            streamingThreadId === currentThreadId ? streamingItems : undefined,
        ),
        [currentThreadId, messagesValue, streamingThreadId, streamingValue],
    );
    const [activeImageKey, setActiveImageKey] = React.useState<string | null>(null);
    const threadImages = React.useMemo(() => {
        const images: ChatMessagePart[] = [];
        const seen = new Set<string>();
        for (const message of messages) {
            for (const part of message.displayParts) {
                if (part.kind !== "image" && part.kind !== "workspace_file") continue;
                if (part.kind === "workspace_file" && !part.imagePath) continue;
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
        for (const part of threadImages) {
            if (part.imagePath && !byPath.has(part.imagePath)) {
                byPath.set(part.imagePath, part);
            }
        }
        return byPath;
    }, [threadImages]);
    const openImage = React.useCallback((part: ChatMessagePart) => {
        setActiveImageKey(playgroundImageKey(part));
    }, []);
    React.useEffect(() => {
        setActiveImageKey(null);
    }, [currentThreadId]);
    const permissionValue = fn?.modelValue(model, "chat.internetPermission") ?? model["chat.internetPermission"];
    const permission = permissionValue?.kind === ValueKind.Object ? permissionValue.object : null;
    const pendingApproval = pendingApprovalFromModel(model, fn);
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

    const composerNode = React.useMemo<UiNode>(() => ({
        id: "chatComposer",
        component: "inference_chat_composer",
        bindPath: "chat.prompt",
        optimistic: true,
        children: [],
        props: {
            placeholder: {kind: ValueKind.String, string: "Ask anything"},
            rows: {kind: ValueKind.S64, s64: 3},
            sendIcon: {kind: ValueKind.String, string: "heroArrowUp"},
            disabled: {kind: ValueKind.Bool, bool: !connected || loading},
            streamingThreadId: {kind: ValueKind.String, string: streamingThreadId === currentThreadId ? currentThreadId : ""},
        },
    }), [connected, loading, streamingThreadId, currentThreadId]);

    return (
        <PlaygroundTranscriptionAvailableContext.Provider value={connected && !loading && !developer && stringValue(fn?.modelValue(model, "transcriptionModel") ?? model.transcriptionModel) !== ""}>
        <PlaygroundTranscriptionCapabilitiesContext.Provider value={modelCapabilities(model, stringValue(fn?.modelValue(model, "transcriptionModel") ?? model.transcriptionModel))}>
        <PlaygroundImageOpenContext.Provider value={openImage}>
        <PlaygroundThreadImagesContext.Provider value={threadImagesByPath}>
            <div
                ref={containerRef}
                onScroll={(ev) => {
                    const el = ev.currentTarget;
                    const previousScrollHeight = previousScrollHeightRef.current;
                    const wasPinnedBeforeGrowth = pinnedToBottomRef.current && previousScrollHeight > 0 && el.scrollHeight > previousScrollHeight && el.scrollTop + el.clientHeight >= previousScrollHeight - PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
                    pinnedToBottomRef.current = playgroundConversationIsAtBottom(el) || wasPinnedBeforeGrowth;
                    previousScrollHeightRef.current = el.scrollHeight;
                }}
                style={{flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 8px"}}
            >
                <div ref={contentRef}>
                    {disabledReason !== "" ? (
                        <NoAllocationNotice reason={disabledReason} storage={disabledReasonIsStorage}/>
                    ) : messages.length === 0 ? (
                        <Text color="textSecondary">No messages yet.</Text>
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
                            if (fn) {
                                nodes.push(<ChatMessageNode key={message.key} message={message} modelOptions={modelOptions} currentModelId={currentModelId} fn={fn}/>);
                            }
                        }
                        while (compIdx < compactions.length) {
                            nodes.push(<PlaygroundCompactionDivider key={`compaction-tail-${compIdx}-${compactions[compIdx].cutMessageIndex}`} record={compactions[compIdx]}/>);
                            compIdx++;
                        }
                        return nodes;
                    })()}
                    {pendingApproval.active && fn ? <PendingApprovalCard fn={fn} model={model} approval={pendingApproval}/> : null}
                    {permission && boolValue(permission.active) && !pendingApproval.active && fn ? <InternetPermissionCard fn={fn} threadId={stringValue(permission.threadId)} url={stringValue(permission.url)}/> : null}
                </div>
            </div>
            {compacting || compactionStatus !== "" ? (
                <div style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "6px 14px",
                    fontSize: 12,
                    color: "var(--textSecondary)",
                    borderTop: "1px solid var(--playground-border, var(--borderColor))",
                }}>
                    {compacting ? <UcxSpinner size={14}/> : <Icon name="heroArchiveBox" size={14}/>}
                    <span>{compactionStatus || "Compacting conversation..."}</span>
                </div>
            ) : null}
            {fn && !developer ? playgroundComponents.inference_chat_composer({
                node: composerNode,
                model,
                fn,
                components: playgroundComponents,
                renderChildren: () => [],
            }) : <DisabledComposerPlaceholder disabledReason={developer ? "You cannot send messages in developer mode" : disabledReason}/>}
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
    );
}

function playgroundConversationIsAtBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
}

type CompactionRecord = {
    cutMessageIndex: number;
    summary: string;
    trigger: string;
    createdAt: string;
    tokensBefore: number;
    tokensAfter: number;
    usedPrecompaction: boolean;
};

function compactionRecordsFromValue(value: Value | undefined): CompactionRecord[] {
    if (!value || value.kind !== ValueKind.List) return [];
    const records: CompactionRecord[] = [];
    for (const item of value.list) {
        if (item.kind !== ValueKind.Object) continue;
        const summary = stringValue(item.object.summary);
        if (summary === "") continue;
        records.push({
            cutMessageIndex: numberValue(item.object.cutMessageIndex),
            summary,
            trigger: stringValue(item.object.trigger),
            createdAt: stringValue(item.object.createdAt),
            tokensBefore: numberValue(item.object.tokensBefore),
            tokensAfter: numberValue(item.object.tokensAfter),
            usedPrecompaction: boolValue(item.object.usedPrecompaction),
        });
    }
    records.sort((a, b) => a.cutMessageIndex - b.cutMessageIndex);
    return records;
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

function InternetPermissionCard({fn, threadId, url}: {fn: UcxFunctionRegistry; threadId: string; url: string}): React.ReactNode {
    const respond = (granted: boolean) => {
        fn.sendUiEvent("internetPermissionResponse", "click", {
            kind: ValueKind.Object,
            object: {
                granted: {kind: ValueKind.Bool, bool: granted},
                threadId: {kind: ValueKind.String, string: threadId},
            },
        });
    };

    return <div style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 12,
        padding: 16,
        borderRadius: 8,
        border: "1px solid var(--borderGray, #e0e0e0)",
        background: "var(--backgroundMain, #fafafa)",
        marginTop: 16,
    }}>
        <Icon name="heroGlobeEuropeAfrica" size={24} color="textSecondary" mt={2}/>
        <div style={{flex: 1, display: "flex", flexDirection: "column", gap: 12}}>
            <div>
                <div style={{fontWeight: 600, marginBottom: 4}}>Allow internet access?</div>
                <Text color="textSecondary">
                    The assistant wants to access {url === "" ? "the internet" : <code>{url}</code>} to answer your question.
                </Text>
            </div>
            <div style={{display: "flex", gap: 8}}>
                <Button type="button" onClick={() => respond(true)}>Allow</Button>
                <Button type="button" color="secondaryMain" onClick={() => respond(false)}>Don't allow</Button>
            </div>
        </div>
    </div>;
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

function PlaygroundThreadSidebar({model, fn, connected, connectionStatus, footer, onNewThread, onNewThreadInWorkbench}: {model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean; connectionStatus: string; footer: React.ReactNode; onNewThread: () => void; onNewThreadInWorkbench: (workbenchId: string) => void}): React.ReactNode {
    const node = React.useMemo<UiNode>(() => ({
        id: "threadList",
        component: "inference_thread_list",
        bindPath: "threads",
        optimistic: false,
        props: {},
        children: [],
    }), []);
    const currentThreadId = stringValue(fn?.modelValue(model, "currentThreadId") ?? model.currentThreadId);

    const header = <div className="playground-thread-header">
        <div className="playground-thread-actions">
            <Button
                type="button"
                disabled={!connected || !fn}
                onClick={onNewThread}
                color={"secondaryMain"}
                width="100%"
            >
                <Icon name="heroPlus" size={16} mr={8}/>
                New thread
            </Button>
            <NewWorkbenchButton model={model} fn={fn} threadId={currentThreadId} disabled={!connected}/>
        </div>
    </div>;

return <PlaygroundSidebarShell header={header} footer={<>
        {footer}
    </>}>
        {fn ? <ThreadListNode node={node} model={model} fn={fn} connected={connected} connectionStatus={connectionStatus} onNewThreadInWorkbench={onNewThreadInWorkbench}/> : <Text color="textSecondary">Loading...</Text>}
    </PlaygroundSidebarShell>;
}

const ResponsiveHide = injectStyle("responsive-hide", cl => `
    @media screen and (max-width: 900px) {
        ${cl} {
            display: none;
        }
    }
`);

function PlaygroundDeveloperSidebar({model, fn, connected, footer}: {model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean; footer: React.ReactNode}): React.ReactNode {
    return <PlaygroundSidebarShell footer={footer}>
        <Section title="Settings" defaultOpen>
            <SettingToggle label="Streaming" path="chat.streaming" model={model} fn={fn} connected={connected}/>
            <SettingSlider label="Max completion tokens" path="chat.maxCompletionTokens" min={1} max={1024 * 256} step={1024} model={model} fn={fn} connected={connected} integer/>
            <SettingSlider label="Temperature" path="chat.temperature" min={0} max={2} step={0.1} model={model} fn={fn} connected={connected}/>
            <SettingSlider label="Top P" path="chat.topP" min={0} max={1} step={0.1} model={model} fn={fn} connected={connected}/>
            <SettingTextArea label="System prompt" path="chat.systemPrompt" model={model} fn={fn} connected={connected}/>
        </Section>
        <Section title="Advanced settings">
            <SettingSlider label="Presence penalty" path="chat.presencePenalty" min={-2} max={2} step={0.1} model={model} fn={fn} connected={connected}/>
            <SettingSlider label="Frequency penalty" path="chat.frequencyPenalty" min={-2} max={2} step={0.1} model={model} fn={fn} connected={connected}/>
            <SettingToggle label="Logprobs" path="chat.logprobs" model={model} fn={fn} connected={connected}/>
            <SettingSlider label="Top log probs" path="chat.topLogprobs" min={0} max={20} step={1} model={model} fn={fn} connected={connected} integer/>
        </Section>
        <Section title="Curl" defaultOpen>
            <CodeSnippet lang="bash" maxHeight="40vh">{stringValue(fn?.modelValue(model, "chat.curl") ?? model["chat.curl"])}</CodeSnippet>
        </Section>
        <Section title="Usage">
            <UsageRow label="Session input tokens" value={numberValue(fn?.modelValue(model, "chat.usage.session.input") ?? model["chat.usage.session.input"])}/>
            <UsageRow label="Session cached input tokens" value={numberValue(fn?.modelValue(model, "chat.usage.session.cachedInput") ?? model["chat.usage.session.cachedInput"])}/>
            <UsageRow label="Session output tokens" value={numberValue(fn?.modelValue(model, "chat.usage.session.output") ?? model["chat.usage.session.output"])}/>
            <UsageRow label="Session tokens reported for usage" value={numberValue(fn?.modelValue(model, "chat.usage.session.reported") ?? model["chat.usage.session.reported"])}/>
            <UsageRow label="Latest input tokens" value={numberValue(fn?.modelValue(model, "chat.usage.lastQuery.input") ?? model["chat.usage.lastQuery.input"])}/>
            <UsageRow label="Latest cached input tokens" value={numberValue(fn?.modelValue(model, "chat.usage.lastQuery.cachedInput") ?? model["chat.usage.lastQuery.cachedInput"])}/>
            <UsageRow label="Latest output tokens" value={numberValue(fn?.modelValue(model, "chat.usage.lastQuery.output") ?? model["chat.usage.lastQuery.output"])}/>
            <UsageRow label="Latest tokens reported for usage" value={numberValue(fn?.modelValue(model, "chat.usage.lastQuery.reported") ?? model["chat.usage.lastQuery.reported"])}/>
        </Section>
    </PlaygroundSidebarShell>;
}

function Section({title, defaultOpen = false, children}: React.PropsWithChildren<{title: string; defaultOpen?: boolean}>): React.ReactNode {
    const [open, setOpen] = React.useState(defaultOpen);
    return <div>
        <button type="button" onClick={() => setOpen(v => !v)} style={{width: "100%", border: 0, background: "transparent", color: "inherit", padding: "6px 4px", display: "flex", alignItems: "center", justifyContent: "space-between", cursor: "pointer", fontWeight: 600}}>
            {title}
            <Icon name={open ? "heroChevronUp" : "heroChevronDown"} size={16}/>
        </button>
        {open ? <div style={{display: "flex", flexDirection: "column", gap: 10, padding: "4px 4px 8px 4px"}}>{children}</div> : null}
    </div>;
}

function SettingToggle({label, path, model, fn, connected}: {label: string; path: string; model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean}): React.ReactNode {
    const checked = boolValue(fn?.modelValue(model, path) ?? model[path]);
    return <div style={{display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8}}>
        <span style={{fontWeight: 600}}>{label}</span>
        <Toggle height={18} checked={checked} onChange={() => connected && fn?.sendModelInput(path, {kind: ValueKind.Bool, bool: !checked}, path)}/>
    </div>;
}

function SettingSlider({label, path, min, max, step, model, fn, connected, integer = false}: {label: string; path: string; min: number; max: number; step: number; model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean; integer?: boolean}): React.ReactNode {
    const modelNumber = numberValue(fn?.modelValue(model, path) ?? model[path]);
    const [value, setValue] = React.useState(modelNumber);
    React.useEffect(() => setValue(modelNumber), [modelNumber]);
    const commit = (next: number) => fn?.sendModelInput(path, integer ? {kind: ValueKind.S64, s64: Math.round(next)} : {kind: ValueKind.F64, f64: next}, path);
    return <label style={{display: "flex", flexDirection: "column", gap: 4}}>
        <span style={{display: "flex", justifyContent: "space-between", gap: 8}}><span>{label}</span><span>{integer ? formatNumber(Math.round(value), {withThousandsSeparator: false}) : formatNumber(value, {precision: 1})}</span></span>
        <input disabled={!connected || !fn} type="range" min={min} max={max} step={step} value={value || min} onChange={ev => { const next = Number(ev.currentTarget.value); setValue(next); commit(next); }}/>
    </label>;
}

function SettingTextArea({label, path, model, fn, connected}: {label: string; path: string; model: Record<string, Value>; fn?: UcxFunctionRegistry; connected: boolean}): React.ReactNode {
    const modelText = stringValue(fn?.modelValue(model, path) ?? model[path]);
    const [value, setValue] = React.useState(modelText);
    React.useEffect(() => setValue(modelText), [modelText]);
    return <label style={{display: "flex", flexDirection: "column", gap: 4}}>
        <span>{label}</span>
        <TextArea rows={4} value={value} disabled={!connected || !fn} onChange={ev => { const next = ev.currentTarget.value; setValue(next); fn?.sendModelInput(path, {kind: ValueKind.String, string: next}, path); }}/>
    </label>;
}

function UsageRow({label, value}: {label: string; value: number}): React.ReactNode {
    return <div style={{display: "flex", justifyContent: "space-between", gap: 8}}><span>{label}</span><span style={{textAlign: "right"}}>{value}</span></div>;
}

export default function Playground(): React.ReactNode {
    const [session, setSession] = React.useState<PlaygroundSession | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [terminalError, setTerminalError] = React.useState("");
    const [noAllocation, setNoAllocation] = React.useState(false);
    const [noStorage, setNoStorage] = React.useState(false);
    const [refreshNonce, setRefreshNonce] = React.useState(0);
    const [lastModel, setLastModel] = React.useState<Record<string, Value>>({});
    const openRetryCountRef = React.useRef(0);
    const openRetryTimerRef = React.useRef<number | null>(null);
    const mountedRef = React.useRef(true);
    const projectId = useProjectId();
    const previousProjectIdRef = React.useRef(projectId);

    usePage("Chat", SidebarTabId.INFERENCE);

    React.useEffect(() => {
        return () => {
            mountedRef.current = false;
        };
    }, []);

    React.useEffect(() => {
        if (previousProjectIdRef.current === projectId) return;
        previousProjectIdRef.current = projectId;
        openRetryCountRef.current = 0;
        setLastModel({});
        setSession(null);
        setNoAllocation(false);
        setNoStorage(false);
        setRefreshNonce((x) => x + 1);
    }, [projectId]);

    React.useEffect(() => {
        let cancelled = false;
        if (openRetryTimerRef.current !== null) {
            window.clearTimeout(openRetryTimerRef.current);
            openRetryTimerRef.current = null;
        }

        setLoading(true);
        void callAPI(openPlayground({providerId: null}))
            .then((result) => {
                if (cancelled) return;
                openRetryCountRef.current = 0;
                setSession(result);
                setLoading(false);
                setTerminalError("");
                setNoAllocation(false);
                setNoStorage(false);
            })
            .catch((err: any) => {
                if (cancelled) return;
                setLoading(false);
                const why = typeof err?.response?.why === "string" && err.response.why !== ""
                    ? err.response.why
                    : "Failed to open the inference playground";
                setTerminalError(why);
                const statusCode = typeof err?.request?.status === "number" ? err.request.status : 0;
                const errorCode = typeof err?.response?.errorCode === "string" ? err.response.errorCode : "";
                const permanent = statusCode >= 400 && statusCode < 500;
                if (permanent) {
                    setNoAllocation(statusCode === 402 && errorCode !== "NOT_ENOUGH_STORAGE_CREDITS");
                    setNoStorage(statusCode === 402 && errorCode === "NOT_ENOUGH_STORAGE_CREDITS");
                    return;
                }
                const retry = openRetryCountRef.current++;
                const retryDelay = Math.min(30000, 1000 * Math.pow(2, Math.min(retry, 5)));
                openRetryTimerRef.current = window.setTimeout(() => {
                    if (!mountedRef.current) return;
                    setRefreshNonce((v) => v + 1);
                }, retryDelay);
            });

        return () => {
            cancelled = true;
            if (openRetryTimerRef.current !== null) {
                window.clearTimeout(openRetryTimerRef.current);
                openRetryTimerRef.current = null;
            }
        };
    }, [refreshNonce]);

    const handleConnected = React.useCallback(() => {
        if (!mountedRef.current) return;
        setTerminalError("");
    }, []);

    const handleDisconnected = React.useCallback(() => {
        if (!mountedRef.current) return;
        setRefreshNonce((v) => v + 1);
    }, []);

    const handleTransportError = React.useCallback((message: string) => {
        if (!mountedRef.current) return;
        setTerminalError(message);
    }, []);

    const handleModelChange = React.useCallback((model: Record<string, Value>) => {
        if (Object.keys(model).length > 0) {
            setLastModel(model);
        }
    }, []);

    React.useEffect(() => {
        if (!session) return;
        return inferenceThreadStore.beginLiveSession();
    }, [session]);

    React.useEffect(() => {
        if (lastModel.threads) inferenceThreadStore.update(threadListValue(lastModel.threads));
    }, [lastModel]);

    if (!session) {
        return (
            <PlaygroundFrame
                model={lastModel}
                connected={false}
                mounted={false}
                loadingSession={loading}
                error={loading ? "" : (terminalError || "Unable to open inference playground.")}
                noAllocation={noAllocation}
                noStorage={noStorage}
            />
        );
    }

    const providerDomain = playgroundProviderDomain(session.connectTo);

    return (
        <PlaygroundProviderDomainContext.Provider value={providerDomain}>
            <PlaygroundImageAccessContext.Provider value={session}>
                <UcxView
                    key={`${projectId ?? ""}:${session.sessionToken}`}
                    url={session.connectTo}
                    authToken={session.sessionToken}
                    sysHello={JSON.stringify({})}
                    onConnected={handleConnected}
                    onDisconnected={handleDisconnected}
                    onTransportError={handleTransportError}
                    onModelChange={handleModelChange}
                    components={playgroundComponents}
                    rehydrateModelPaths={PLAYGROUND_REHYDRATE_PATHS}
                    renderFrame={({connected, mounted, transportError, content, model, fn}) => (
                        <PlaygroundFrame
                            model={model ?? lastModel}
                            fn={fn}
                            ucxContent={content}
                            connected={connected}
                            mounted={mounted ?? false}
                            error={terminalError || transportError}
                        />
                    )}
                />
            </PlaygroundImageAccessContext.Provider>
        </PlaygroundProviderDomainContext.Provider>
    );
}

function stringProp(
    node: { props?: Record<string, Value> },
    key: string,
    fallback: string
): string {
    const value = node.props?.[key];
    if (value && value.kind === ValueKind.String && value.string !== "") {
        return value.string;
    }
    return fallback;
}

function numberProp(
    node: { props?: Record<string, Value> },
    key: string,
    fallback: number
): number {
    const value = node.props?.[key];
    if (!value) return fallback;
    if (value.kind === ValueKind.S64) return value.s64;
    if (value.kind === ValueKind.F64) return value.f64;
    return fallback;
}

function boolProp(
    node: { props?: Record<string, Value> },
    key: string,
    fallback: boolean
): boolean {
    const value = node.props?.[key];
    if (value && value.kind === ValueKind.Bool) {
        return value.bool;
    }
    return fallback;
}

function optionsProp(node: { props?: Record<string, Value> }, key: string): PlaygroundOption[] {
    const value = node.props?.[key];
    if (!value || value.kind !== ValueKind.List) return [];
    return value.list.flatMap((item: Value) => {
        if (item.kind !== ValueKind.Object) return [];
        const optionKey = stringValue(item.object.key);
        const optionValue = stringValue(item.object.value);
        if (optionKey === "") return [];
        return [{key: optionKey, value: optionValue === "" ? optionKey : optionValue}];
    });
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

function playgroundModelTitle(model: Record<string, Value>, name: string): string {
    const models = model.models;
    if (models?.kind !== ValueKind.List) {
        return name;
    }
    const selected = models.list.find(item =>
        item.kind === ValueKind.Object &&
        stringValue(item.object.name) === name
    );
    return selected?.kind === ValueKind.Object ? stringValue(selected.object.title) || name : name;
}

function textGenerationModelOptions(value: any): PlaygroundOption[] {
    if (!value || value.kind !== ValueKind.List) return [];
    return value.list.flatMap((item: Value) => {
        if (item.kind !== ValueKind.Object) return [];
        const capabilities = item.object.capabilities;
        if (!capabilities || capabilities.kind !== ValueKind.List) return [];
        const supportsTextGeneration = capabilities.list.some((capability) => stringValue(capability) === "TextGeneration");
        if (!supportsTextGeneration) return [];
        const name = stringValue(item.object.name);
        const title = stringValue(item.object.title);
        if (name === "") return [];
        return [{key: name, value: title === "" ? name : title}];
    }).sort((a, b) => a.key.localeCompare(b.key));
}

function modelCapabilities(model: Record<string, Value>, modelName: string): string[] {
    const models = model.models;
    if (!models || models.kind !== ValueKind.List) return [];
    for (const item of models.list) {
        if (item.kind !== ValueKind.Object) continue;
        if (stringValue(item.object.name) !== modelName) continue;
        const capabilities = item.object.capabilities;
        if (!capabilities || capabilities.kind !== ValueKind.List) return [];
        return capabilities.list.map(stringValue).filter(Boolean);
    }
    return [];
}

function modelContextWindow(model: Record<string, Value>, modelName: string): number {
    const models = model.models;
    if (!models || models.kind !== ValueKind.List) return 0;
    for (const item of models.list) {
        if (item.kind !== ValueKind.Object) continue;
        if (stringValue(item.object.name) !== modelName) continue;
        return numberValue(item.object.contextWindow);
    }
    return 0;
}

function modelReasoningEfforts(model: Record<string, Value>, modelName: string): PlaygroundOption[] {
    const models = model.models;
    if (!models || models.kind !== ValueKind.List) return [];
    for (const item of models.list) {
        if (item.kind !== ValueKind.Object) continue;
        if (stringValue(item.object.name) !== modelName) continue;
        const efforts = item.object.reasoningEfforts;
        if (!efforts || efforts.kind !== ValueKind.List) return [];
        return efforts.list.flatMap(effort => {
            if (effort.kind !== ValueKind.Object) return [];
            const key = stringValue(effort.object.value);
            const value = stringValue(effort.object.name);
            return key === "" ? [] : [{key, value: value || key}];
        });
    }
    return [];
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

function stringValue(value: any): string {
    if (!value || value.kind !== ValueKind.String) return "";
    return value.string ?? "";
}

function boolValue(value: any): boolean {
    if (!value || value.kind !== ValueKind.Bool) return false;
    return value.bool;
}

function numberValue(value: any): number {
    if (!value) return 0;
    if (value.kind === ValueKind.F64) return value.f64 ?? 0;
    if (value.kind === ValueKind.S64) return value.s64 ?? 0;
    return 0;
}

function chatMessagePartsValue(value: any): ChatMessagePart[] {
    if (!value || value.kind !== ValueKind.List) return [];
    return value.list.flatMap((item: Value) => {
        if (item.kind !== ValueKind.Object) return [];
        const kind = stringValue(item.object.kind);
        if (kind !== "text" && kind !== "thinking" && kind !== "image" && kind !== "video" && kind !== "audio" && kind !== "attachment" && kind !== "tool" && kind !== "transcript" && kind !== "workspace_file" && kind !== "compaction") return [];
        return [
            {
                kind,
                text: stringValue(item.object.text),
                summary: stringValue(item.object.summary),
                body: stringValue(item.object.body),
                open: boolValue(item.object.open),
                fileName: stringValue(item.object.fileName),
                url: stringValue(item.object.url),
                toolName: stringValue(item.object.toolName),
                status: stringValue(item.object.status),
                imageId: stringValue(item.object.imageId),
                fileId: stringValue(item.object.fileId),
                filePath: stringValue(item.object.filePath),
                transcriptPath: stringValue(item.object.transcriptPath),
                transcriptUrl: stringValue(item.object.transcriptUrl),
                transcriptionFormat: stringValue(item.object.transcriptionFormat),
                audioMilliseconds: numberValue(item.object.audioMilliseconds),
                imagePath: stringValue(item.object.imagePath),
                modelName: stringValue(item.object.modelName),
                prompt: stringValue(item.object.prompt),
                revisedPrompt: stringValue(item.object.revisedPrompt),
                workspacePath: stringValue(item.object.workspacePath),
                workspaceContainerPath: stringValue(item.object.workspaceContainerPath),
            },
        ];
    });
}

const chatMessageViewCache = new WeakMap<Value, ChatMessageViewModel>();

function buildChatMessageViewModels(messageItems: Value[], currentThreadId: string, streamingItems?: Value[]): ChatMessageViewModel[] {
    const allMessages: ChatMessageListItem[] = messageItems.flatMap((item: Value) => {
        if (item.kind !== ValueKind.Object) return [];
        if (boolValue(item.object.synthetic)) return [];
        const role = stringValue(item.object.role);
        if (role === "") return [];
        return [{
            role,
            content: stringValue(item.object.content),
            parts: chatMessagePartsValue(item.object.parts),
        }];
    });

    // The in-progress assistant message arrives through a small dedicated model key
    // (chat.streamingMessages) instead of the full chat.messages list. Merge it on top of the static
    // messages so that token updates never re-render the earlier parts of the conversation.
    let items = messageItems;
    if (streamingItems && streamingItems.length > 0 && messageItems.length > 0) {
        const streaming = streamingItems[streamingItems.length - 1];
        if (streaming?.kind === ValueKind.Object) {
            const streamingIndex = numberValue(streaming.object.messageIndex);
            let replaced = false;
            items = messageItems.map((item, idx) => {
                if (item === streaming || replaced) return item;
                if (item.kind !== ValueKind.Object) return item;
                const messageIndex = item.object.messageIndex ? numberValue(item.object.messageIndex) : idx;
                if (messageIndex === streamingIndex) {
                    replaced = true;
                    return streaming;
                }
                return item;
            });
            if (!replaced) {
                // The static list can still carry the placeholder with an unset messageIndex (it is
                // only corrected on the server once the first update lands). Replace the trailing
                // assistant message in that case.
                const last = messageItems[messageItems.length - 1];
                if (last?.kind === ValueKind.Object && stringValue(last.object.role) === "assistant" && stringValue(last.object.modelName) === stringValue(streaming.object.modelName)) {
                    items = messageItems.slice(0, -1).concat([streaming]);
                    replaced = true;
                }
            }
            if (!replaced) items = messageItems.concat([streaming]);
        }
    }

    return items.flatMap((item, idx): ChatMessageViewModel[] => {
        if (item.kind !== ValueKind.Object) return [];
        if (boolValue(item.object.synthetic)) return [];

        const cached = chatMessageViewCache.get(item);
        if (cached && cached.threadId === currentThreadId) return [cached];

        const role = stringValue(item.object.role);
        const content = stringValue(item.object.content);
        const parts = chatMessagePartsValue(item.object.parts);
        const messageIndex = item.object.messageIndex ? numberValue(item.object.messageIndex) : idx;
        const messageParts = parts.length === 0
            ? [{
                kind: "text",
                text: content,
                summary: "",
                body: "",
                open: false,
                fileName: "",
                url: "",
            } as ChatMessagePart]
            : parts;
        const hidden = shouldHideCollapsedAttachmentMessage(allMessages, messageIndex, role, content, messageParts);
        const displayParts = role === "user"
            ? orderUserMessageParts([
                ...messageParts,
                ...collapsedAttachmentPartsForMessage(allMessages, messageIndex),
            ])
            : messageParts;

        const key = `${currentThreadId || "thread"}:${idx}:${messageIndex}`;
        const viewModel: ChatMessageViewModel = {
            directImage: boolValue(item.object.directImage),
            directTranscription: boolValue(item.object.directTranscription),
            key,
            threadId: currentThreadId,
            role,
            content,
            parts: messageParts,
            displayParts,
            generatedAt: numberValue(item.object.generatedAt),
            modelName: stringValue(item.object.modelName),
            startedAt: numberValue(item.object.startedAt),
            firstTokenAt: numberValue(item.object.firstTokenAt),
            finishedAt: numberValue(item.object.finishedAt),
            generationMs: numberValue(item.object.generationMs),
            outputTokens: numberValue(item.object.outputTokens),
            messageIndex,
            hidden,
        };
        chatMessageViewCache.set(item, viewModel);
        return [viewModel];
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
    // NOTE(Dan): this key is only a change detector for the auto-scroll effect. It deliberately uses
    // lengths instead of the full content.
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

function threadListValue(value: any): ThreadListItem[] {
    if (!value || value.kind !== ValueKind.List) return [];
    return value.list.flatMap((item: Value) => {
        if (item.kind !== ValueKind.Object) return [];
        const id = stringValue(item.object.id);
        const title = stringValue(item.object.title);
        const updatedAt = numberValue(item.object.updatedAt);
        const runState = stringValue(item.object.runState);
        const workspaceJobId = stringValue(item.object.workspaceJobId);
        const workbenchId = stringValue(item.object.workbenchId);
        if (id === "") return [];
        return [{
            id,
            title: title === "" ? "New thread" : title,
            updatedAt,
            runState: runState || undefined,
            workspaceJobId: workspaceJobId || undefined,
            workbenchId: workbenchId || undefined,
        }];
    });
}

function stringListValue(value: any): string[] {
    if (!value || value.kind !== ValueKind.List) return [];
    return value.list.map(stringValue).filter(Boolean);
}
