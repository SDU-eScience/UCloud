import * as React from "react";
import {useSearchParams} from "react-router-dom";
import {format, isToday} from "date-fns";
import {nextListNavigationIndex} from "@/Applications/KeyboardNavigation";
import {callAPI} from "@/Authentication/DataHook";
import {ChunkedFileReader} from "@/Files/ChunkedFileReader";
import {usePage} from "@/Navigation/Redux";
import {sendFailureNotification} from "@/Notifications";
import {useProjectId} from "@/Project/Api";
import AppRoutes from "@/Routes";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {injectStyle, injectStyleSimple} from "@/Unstyled";
import {findDomAttributeFromAncestors} from "@/Utilities/HTMLUtilities";
import {formatNumber} from "@/Utilities/NumberFormatting";
import {copyToClipboard, doNothing} from "@/UtilityFunctions";
import {Box, Button, Flex, Icon, Link, Text, TextArea} from "@/ui-components";
import {CopyButton} from "@/ui-components/CopyButton";
import {IconButton} from "@/ui-components/IconButton";
import {RichSelect} from "@/ui-components/RichSelect";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import Tooltip from "@/ui-components/Tooltip";
import {openPlayground} from "./api";
import ModelInferenceLogo from "./ModelLogo";
import {
    PlaygroundFocusZone,
    PlaygroundKeyboardContextValue,
    PlaygroundKeyboardProvider,
    PlaygroundShortcutHint,
    playgroundIsEditableElement,
    usePlaygroundKeyboard,
    usePlaygroundShortcutAction,
} from "./PlaygroundKeyboard";
import {
    AttachmentUploadCard,
    detectPlaygroundAttachmentKind,
    MAX_TEXT_ATTACHMENT_BYTES,
    MessageAttachmentCard,
    modelCapabilities,
    playgroundAttachmentRejection,
    playgroundAttachmentUrl,
    playgroundFetchFile,
    playgroundImageKey,
    PlaygroundImageModal,
    PlaygroundImageOpenContext,
    PlaygroundImagePart,
    playgroundIsVideoPart,
    PlaygroundThreadImagesContext,
    PlaygroundUploadAttachment,
} from "./PlaygroundMedia";
import {PlaygroundPromptDock} from "./PlaygroundPromptDock";
import {
    createPlaygroundClient,
    PlaygroundCatalog,
    PlaygroundChatMessage,
    PlaygroundClient,
    PlaygroundCompactionRecord,
    PlaygroundMessagePart,
    PlaygroundPendingApproval,
    PlaygroundPromptCache,
    PlaygroundSendAttachment,
} from "./PlaygroundProtocol";
import {PlaygroundSettingsModal} from "./PlaygroundSettingsModal";
import {
    PLAYGROUND_SIDEBAR_WIDTH_KEY,
    playgroundTaskIsActive,
    PlaygroundThreadSidebar,
    readSavedSidebarWidth,
} from "./PlaygroundSidebar";
import {
    createPlaygroundStore,
    emptyPendingApproval,
    emptyPlaygroundMessagePart,
    PlaygroundStore,
    PlaygroundStoreContext,
    selectActiveWorkbenchId,
    selectActiveWorkspace,
    selectIsConnected,
    usePlaygroundSelector,
    usePlaygroundStore,
} from "./PlaygroundStore";
import {PlaygroundCompactionDivider, renderMessageParts} from "./PlaygroundTrace";
import {inferenceThreadStore} from "./ThreadStore";
import {prepareWorkbenchForThread} from "./WorkbenchApi";

type PlaygroundOption = {key: string; value: string};

type ChatMessageViewModel = {
    directImage: boolean;
    directTranscription: boolean;
    key: string;
    threadId: string;
    role: string;
    content: string;
    parts: PlaygroundMessagePart[];
    displayParts: PlaygroundMessagePart[];
    generatedAt: number;
    modelName: string;
    startedAt: number;
    firstTokenAt: number;
    finishedAt: number;
    generationMs: number;
    promptCache?: PlaygroundPromptCache;
    outputTokens: number;
    messageIndex: number;
    hidden: boolean;
};

const PLAYGROUND_SCROLL_BOTTOM_THRESHOLD = 16;
const PLAYGROUND_MESSAGE_WINDOW_INITIAL = 6;
const PLAYGROUND_MESSAGE_WINDOW_STEP = 12;
const EMPTY_COMPACTIONS: PlaygroundCompactionRecord[] = [];
const EMPTY_MESSAGES: PlaygroundChatMessage[] = [];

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
    ${k} .playground-ellipsis {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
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
    ${k} .playground-subagent-btn {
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
    ${k} .playground-subagent-btn:hover {
        background: var(--playground-hover);
        border-color: var(--playground-border-hover);
    }
    ${k} .playground-subagent-btn[data-danger="true"] {
        color: var(--errorMain);
    }
    ${k} .playground-subagent-btn[data-danger="true"]:hover {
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
    ${k} .playground-composer-card {
        border: 1px solid var(--playground-border, var(--borderColor));
        transition: border-color 120ms ease, box-shadow 120ms ease;
    }
    ${k} .playground-sidebar {
        outline: none;
        transition: border-color 120ms ease;
    }
    ${k} .playground-composer-card[data-pane-active="true"],
    ${k} .playground-subagent-composer-notice[data-pane-active="true"],
    ${k} .playground-sidebar[data-pane-active="true"] {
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
    ${k} .playground-context-window {
        color: var(--textSecondary);
        font-size: 12px;
        width: calc(100% + 12px);
        padding: 4px 6px;
        margin: -4px -6px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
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
        outline: none;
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
    ${k} .playground-task-section-head {
        padding: 6px 10px 2px;
        font-size: 11px;
        font-weight: 600;
        color: var(--textSecondary);
        border-top: 1px solid var(--playground-border, var(--borderColor));
        margin-top: 4px;
    }
    ${k} .playground-task-item {
        border-radius: 7px;
        border: 1px solid transparent;
        background: transparent;
        transition: background-color 120ms ease, border-color 120ms ease;
    }
    ${k} .playground-task-item:hover,
    ${k} .playground-task-item[data-cursor="true"] {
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
    ${k} .playground-task-icon {
        width: 20px;
        height: 20px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--textSecondary);
        flex-shrink: 0;
    }
    ${k} .playground-task-title {
        font-size: 12px;
        font-weight: 500;
        color: var(--textPrimary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .playground-task-subtitle {
        font-size: 11px;
        color: var(--textSecondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .playground-task-icon[data-tone="warning"],
    ${k} .playground-task-subtitle[data-tone="warning"] {
        color: var(--warningMain);
    }
    ${k} .playground-task-icon[data-tone="error"],
    ${k} .playground-task-subtitle[data-tone="error"] {
        color: var(--errorMain);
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
            padding: 12px;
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
            transition: right 0.25s cubic-bezier(0.5, 1, 0.5, 1);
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
            transition: right 0.25s cubic-bezier(0.5, 1, 0.5, 1);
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

function handleEscapeStop(
    ev: React.KeyboardEvent,
    keyboard: PlaygroundKeyboardContextValue,
    canStop: boolean,
    onStop: () => void,
    onFallback?: () => void,
): boolean {
    if (ev.key !== "Escape" || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey || ev.nativeEvent.isComposing) return false;
    ev.preventDefault();
    ev.stopPropagation();
    if (canStop) {
        if (keyboard.armEscapeStop()) onStop();
        return true;
    }
    onFallback?.();
    return true;
}

function PlaygroundOptionTrigger({label, title, leading, hint, width, minWidth, maxWidth}: {
    label: string;
    title?: string;
    leading?: React.ReactNode;
    hint?: React.ReactNode;
    width?: number;
    minWidth?: number;
    maxWidth?: number | string;
}): React.ReactNode {
    return <button
        type="button"
        title={title}
        style={{
            width, minWidth, maxWidth, height: 34, border: 0, borderRadius: 999,
            background: "transparent", color: "inherit", display: "inline-flex",
            alignItems: "center", gap: 8, padding: "0 10px", cursor: "pointer", textAlign: "left",
        }}
    >
        {leading}
        <span className="playground-ellipsis" style={{flex: 1, fontWeight: 600}}>{label}</span>
        {hint}
        <Icon name="heroChevronDown" size={14}/>
    </button>;
}

function PlaygroundOptionSelect({options, selected, selectedKey, onSelect, trigger, dropdownWidth = "340px", showSearchField, renderLeading}: {
    options: PlaygroundOption[];
    selected?: PlaygroundOption;
    selectedKey: string;
    onSelect: (option: PlaygroundOption) => void;
    trigger: React.ReactNode;
    dropdownWidth?: string;
    showSearchField?: boolean;
    renderLeading?: (option: PlaygroundOption) => React.ReactNode;
}): React.ReactNode {
    return <RichSelect<PlaygroundOption, keyof PlaygroundOption>
        items={options}
        keys={["key", "value"]}
        selected={selected}
        onSelect={onSelect}
        dropdownWidth={dropdownWidth}
        dropdownVerticalGap={8}
        elementHeight={42}
        matchTriggerWidth={false}
        showSearchField={showSearchField ?? options.length > 8}
        trigger={trigger}
        RenderRow={props => {
            const opt = props.element;
            if (!opt) return null;
            const isSelected = opt.key === selectedKey;
            return <div
                {...props.dataProps}
                data-active={isSelected.toString()}
                onClick={props.onSelect}
                style={{
                    minHeight: 42, display: "flex", alignItems: "center", gap: 10, padding: "7px 10px", color: "inherit",
                    background: isSelected ? "var(--playground-hover, var(--rowHover))" : undefined,
                }}
            >
                {renderLeading?.(opt)}
                <span className="playground-ellipsis" style={{flex: 1, fontWeight: 500}}>{opt.value}</span>
                {isSelected ? <Icon name="heroCheck" size={16} color="successMain"/> : <span style={{width: 16}}/>}
            </div>;
        }}
    />;
}

function PlaygroundChatComposer({disabled = false}: {disabled?: boolean}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const catalog = usePlaygroundSelector(s => s.catalog);
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const selectedModel = usePlaygroundSelector(s => s.selectedModelId);
    const reasoningEffort = usePlaygroundSelector(s => s.selectedReasoningEffort);
    const providerDomain = usePlaygroundSelector(s => s.connection.providerDomain);
    const customization = usePlaygroundSelector(s => s.customization);
    const composerFocusSeq = usePlaygroundSelector(s => s.composerFocusSeq);
    const composerPromptSeq = usePlaygroundSelector(s => s.composerPromptSeq);
    const streaming = usePlaygroundSelector(s => s.activeThreadId !== "" && (Boolean(s.activeThread?.loading) || s.loadingThreadIds.includes(s.activeThreadId)));

    const modelOptions = React.useMemo(() => textGenerationModelOptions(catalog), [catalog]);
    const selectedModelOption = modelOptions.find(o => o.key === selectedModel);
    const selectedCapabilities = modelCapabilities(catalog, selectedModel);
    const imageGenerationModel = catalog?.imageGenerationModel ?? "";
    const imageEditModel = catalog?.imageEditModel ?? "";
    const transcriptionModel = catalog?.transcriptionModel ?? "";
    const reasoningEfforts = React.useMemo(() => modelReasoningEfforts(catalog, selectedModel), [catalog, selectedModel]);
    const selectedReasoningEffort = reasoningEfforts.find(o => o.key === reasoningEffort);

    const [localDraft, setLocalDraft] = React.useState(() => store.getDraft(currentThreadId));
    const currentThreadIdRef = React.useRef(currentThreadId);
    currentThreadIdRef.current = currentThreadId;
    const composerRef = React.useRef<HTMLInputElement | null>(null);
    const modelTriggerWrapRef = React.useRef<HTMLDivElement | null>(null);
    const reasoningTriggerWrapRef = React.useRef<HTMLDivElement | null>(null);
    const fileInputRef = React.useRef<HTMLInputElement | null>(null);
    const uploadControllersRef = React.useRef<Map<string, {controller: AbortController; attachmentId: string | null}>>(new Map());
    const lastFocusSeqRef = React.useRef(composerFocusSeq);
    const lastPromptSeqRef = React.useRef(composerPromptSeq);

    React.useEffect(() => {
        setLocalDraft(store.getDraft(currentThreadId));
    }, [currentThreadId, store]);

    React.useEffect(() => {
        if (composerFocusSeq === lastFocusSeqRef.current) return;
        lastFocusSeqRef.current = composerFocusSeq;
        composerRef.current?.focus();
    }, [composerFocusSeq]);

    React.useEffect(() => {
        if (composerPromptSeq === lastPromptSeqRef.current) return;
        lastPromptSeqRef.current = composerPromptSeq;
        setLocalDraft(store.getDraft(currentThreadId));
        window.requestAnimationFrame(() => {
            const el = composerRef.current;
            if (!el) return;
            el.focus();
            if (el.value.length > 0) el.setSelectionRange(el.value.length, el.value.length);
        });
    }, [composerPromptSeq, currentThreadId, store]);

    React.useEffect(() => {
        const el = composerRef.current;
        if (el && el.value.length > 0) el.setSelectionRange(el.value.length, el.value.length);
        return () => {
            for (const entry of uploadControllersRef.current.values()) entry.controller.abort();
            uploadControllersRef.current.clear();
        };
    }, []);

    const setValue = React.useCallback((next: string) => {
        setLocalDraft(next);
        store.setDraft(currentThreadId, next);
    }, [currentThreadId, store]);

    const [attachments, setAttachments] = React.useState<PlaygroundUploadAttachment[]>([]);
    const [dragActive, setDragActive] = React.useState(false);
    const [preparingWorkbench, setPreparingWorkbench] = React.useState(false);
    const [slashCursor, setSlashCursor] = React.useState(0);
    const [slashDismissedValue, setSlashDismissedValue] = React.useState<string | null>(null);

    const value = localDraft;
    const trimmedLeading = value.trimStart();
    const canSend = !disabled && !preparingWorkbench && value.trim() !== "" && attachments.every(a => a.status === "uploaded");

    const slashCatalog = React.useMemo(() => ({
        builtins: [
            {name: "compact", desc: "Compact conversation history", enabled: true},
            {name: "image", desc: "Generate or edit an image", enabled: Boolean(imageGenerationModel || imageEditModel)},
            {name: "transcribe", desc: "Transcribe an attached audio file", enabled: Boolean(transcriptionModel)},
        ],
        skills: (customization?.skills ?? []).filter(skill => skill.overriddenBy === ""),
    }), [customization, imageEditModel, imageGenerationModel, transcriptionModel]);

    const stop = React.useCallback(() => {
        if (!streaming || !client) return;
        keyboard.clearEscapeStop();
        client.stopThread(currentThreadId);
    }, [client, currentThreadId, keyboard, streaming]);

    React.useEffect(() => {
        if (!streaming && keyboard.escapeStopArmed) keyboard.clearEscapeStop();
    }, [keyboard, streaming]);

    usePlaygroundShortcutAction("focusComposer", () => composerRef.current?.focus());
    usePlaygroundShortcutAction("attachFile", () => { if (!disabled) fileInputRef.current?.click(); }, !disabled);
    usePlaygroundShortcutAction("selectModel", () => modelTriggerWrapRef.current?.querySelector<HTMLElement>("button")?.click());
    usePlaygroundShortcutAction("selectReasoning", () => reasoningTriggerWrapRef.current?.querySelector<HTMLElement>("button")?.click(), reasoningEfforts.length > 0);
    usePlaygroundShortcutAction("stop", stop, streaming);

    const send = async () => {
        if (!canSend || !client) return;
        const targetThreadId = currentThreadId;
        const trimmedValue = value.trim();
        const isSlashCommand = trimmedValue.startsWith("/");
        const slashCommand = isSlashCommand ? trimmedValue.split(/\s+/, 1)[0] : "";
        const isCompactionCommand = slashCommand === "/compact";
        if (isSlashCommand && !slashCatalog.builtins.some(cmd => cmd.enabled && `/${cmd.name}` === slashCommand)) {
            const command = slashCommand.slice(1).toLowerCase();
            const skillNames = new Set(slashCatalog.skills.map(skill => skill.name.toLowerCase()));
            const rest = trimmedValue.slice(slashCommand.length).trim();
            const knownSkill = command === "skill"
                ? (rest !== "" && skillNames.has(rest.split(/\s+/, 1)[0].toLowerCase()))
                : skillNames.has(command);
            if (!knownSkill) {
                sendFailureNotification(`Unknown command "${slashCommand}". Messages starting with "/" are reserved for commands.`);
                return;
            }
        }
        if (/^\/image(?:\s|$)/.test(trimmedValue) && attachments.filter(a => a.kind === "image").length > 1) {
            sendFailureNotification("Attach one image when using /image.");
            return;
        }
        if (/^\/transcribe(?:\s|$)/.test(trimmedValue) && attachments.filter(a => a.kind === "audio").length > 1) {
            sendFailureNotification("Attach one audio file when using /transcribe.");
            return;
        }
        const snap = store.getState();
        if (!isCompactionCommand) {
            setPreparingWorkbench(true);
            const ready = await prepareWorkbenchForThread(selectActiveWorkspace(snap), snap.workbenches, client, targetThreadId);
            setPreparingWorkbench(false);
            if (!ready) return;
        }
        const sentAttachments: PlaygroundSendAttachment[] = attachments
            .filter(a => a.kind === "text" || a.kind === "convertible" || a.attachmentId !== null)
            .map(a => ({
                kind: a.kind === "convertible" ? "text" : a.kind,
                attachmentId: a.attachmentId ?? "",
                fileName: a.fileName,
                url: a.attachmentId === null || a.kind === "convertible" ? "" : playgroundAttachmentUrl(providerDomain, a.attachmentId),
                text: a.text,
            }));
        client.sendMessage(
            targetThreadId,
            selectActiveWorkbenchId(snap),
            selectedModel,
            reasoningEffort,
            value,
            "",
            "",
            sentAttachments,
        );
        store.setDraft(targetThreadId, "");
        if (currentThreadIdRef.current === targetThreadId) setLocalDraft("");
        setAttachments([]);
        uploadControllersRef.current.clear();
    };

    const removeAttachment = (localId: string) => {
        const entry = uploadControllersRef.current.get(localId);
        if (entry) {
            entry.controller.abort();
            if (entry.attachmentId && client) void client.rpcDeleteAttachment(entry.attachmentId).catch(doNothing);
            uploadControllersRef.current.delete(localId);
        }
        setAttachments(cur => cur.filter(item => item.localId !== localId));
    };

    const uploadFile = async (file: File) => {
        const kind = await detectPlaygroundAttachmentKind(file);
        const rejection = playgroundAttachmentRejection(kind, selectedCapabilities, imageEditModel !== "", transcriptionModel !== "");
        if (rejection) { sendFailureNotification(rejection); return; }
        if (kind === "unsupported") return;

        const localId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        if (kind === "text") {
            if (file.size > MAX_TEXT_ATTACHMENT_BYTES) { sendFailureNotification("Text attachments must be 128 KiB or smaller."); return; }
            const text = await file.text();
            setAttachments(cur => [...cur, {localId, kind, attachmentId: null, markdownAttachmentId: null, fileName: file.name, fileSize: file.size, uploadedBytes: file.size, status: "uploaded", error: "", text}]);
            return;
        }
        if (!client) { sendFailureNotification("Not connected to the inference playground."); return; }

        const controller = new AbortController();
        uploadControllersRef.current.set(localId, {controller, attachmentId: null});
        setAttachments(cur => [...cur, {localId, kind, attachmentId: null, markdownAttachmentId: null, fileName: file.name, fileSize: file.size, uploadedBytes: 0, status: "uploading", error: "", text: ""}]);

        const patchAtt = (patch: Partial<PlaygroundUploadAttachment>) =>
            setAttachments(cur => cur.map(item => item.localId === localId ? {...item, ...patch} : item));

        try {
            const attachmentId = await client.rpcCreateAttachment(file.name);
            if (attachmentId === "") throw new Error("Attachment upload failed: missing id");
            const entry = uploadControllersRef.current.get(localId);
            if (entry) entry.attachmentId = attachmentId;
            patchAtt({attachmentId});

            const abortCheck = async () => {
                if (!controller.signal.aborted) return false;
                await client.rpcDeleteAttachment(attachmentId).catch(doNothing);
                return true;
            };
            if (await abortCheck()) return;

            const reader = new ChunkedFileReader(file);
            while (!reader.isEof()) {
                if (await abortCheck()) return;
                const chunk = new Uint8Array(await reader.readChunk(512 * 1024));
                await client.rpcAppendAttachmentChunk(attachmentId, chunk);
                patchAtt({uploadedBytes: reader.offset});
            }
            if (await abortCheck()) return;

            if (kind === "convertible") {
                patchAtt({status: "converting", uploadedBytes: file.size});
                const markdownAttachmentId = await client.rpcConvertAttachment(attachmentId);
                if (markdownAttachmentId === "") throw new Error("Attachment conversion failed: missing markdown id");
                if (await abortCheck()) return;
                const blob = await playgroundFetchFile(playgroundAttachmentUrl(providerDomain, markdownAttachmentId), controller.signal);
                const text = await blob.text();
                patchAtt({markdownAttachmentId, status: "uploaded", uploadedBytes: file.size, text});
                return;
            }
            patchAtt({status: "uploaded", uploadedBytes: file.size});
        } catch (err) {
            if (controller.signal.aborted) return;
            const message = err instanceof Error ? err.message : String(err);
            patchAtt({status: "error", error: message});
            sendFailureNotification(message);
        }
    };

    const uploadFiles = (files: File[]) => {
        if (!disabled) for (const file of files) void uploadFile(file);
    };

    const slashQuery = React.useMemo(() => {
        if (!trimmedLeading.startsWith("/") || trimmedLeading.includes("\n") || /\s/.test(trimmedLeading)) return null;
        return trimmedLeading.slice(1).toLowerCase();
    }, [trimmedLeading]);

    const slashItems = React.useMemo(() => {
        if (slashQuery === null) return [];
        const items: Array<{id: string; command: string; description: string; badge?: string; kind: "skill" | "builtin" | "manage"}> = [];
        for (const skill of slashCatalog.skills) {
            if (slashQuery === "" || skill.name.toLowerCase().includes(slashQuery) || skill.description.toLowerCase().includes(slashQuery)) {
                items.push({id: `skill:${skill.scope}:${skill.name}`, command: `/${skill.name}`, description: skill.description, badge: skill.scopeLabel, kind: "skill"});
            }
        }
        for (const cmd of slashCatalog.builtins) {
            if (cmd.enabled && (slashQuery === "" || cmd.name.includes(slashQuery) || cmd.desc.toLowerCase().includes(slashQuery))) {
                items.push({id: `builtin:${cmd.name}`, command: `/${cmd.name}`, description: cmd.desc, badge: "Command", kind: "builtin"});
            }
        }
        items.push({id: "manage:customization", command: "Manage skills & AGENTS.md", description: "Create or edit instructions and skills", kind: "manage"});
        return items;
    }, [slashCatalog, slashQuery]);

    const slashMenuOpen = !disabled && slashQuery !== null && slashDismissedValue !== value && slashItems.length > 0;

    React.useEffect(() => {
        setSlashCursor(0);
        if (slashDismissedValue !== null && slashDismissedValue !== value) setSlashDismissedValue(null);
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

    const slashHint = /^\/image(?:\s|$)/.test(trimmedLeading)
        ? (attachments.some(a => a.kind === "image")
            ? `Edit image with ${playgroundModelTitle(catalog, imageEditModel) || "No image-edit default configured"}`
            : `Generate image with ${playgroundModelTitle(catalog, imageGenerationModel) || "No image default configured"}`)
        : /^\/transcribe(?:\s|$)/.test(trimmedLeading)
            ? `Transcribe audio with ${playgroundModelTitle(catalog, transcriptionModel) || "No transcription default configured"}`
            : /^\/compact(?:\s|$)/.test(trimmedLeading)
                ? "Compact conversation history. Optional: add focus instructions after /compact"
                : null;

    return <Box
        className={`${ComposerActionButtonHoverClass} playground-composer-card`}
        data-playground-zone="composer"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
        onDragEnter={ev => { ev.preventDefault(); ev.stopPropagation(); if (!disabled) setDragActive(true); }}
        onDragOver={ev => { ev.preventDefault(); ev.stopPropagation(); }}
        onDragLeave={ev => { ev.preventDefault(); ev.stopPropagation(); if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) setDragActive(false); }}
        onDrop={ev => { ev.preventDefault(); ev.stopPropagation(); setDragActive(false); uploadFiles(Array.from(ev.dataTransfer.files ?? [])); }}
        style={{
            position: "relative", width: "100%", flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 104,
            border: dragActive ? "1px solid var(--primaryMain)" : undefined, borderRadius: 16,
            background: dragActive ? "var(--playground-hover, var(--dialogToolbar))" : "var(--playground-surface, var(--backgroundDefault))",
            overflow: "visible",
        }}
    >
        <div className="playground-zone-corner-hint"><PlaygroundShortcutHint action="focusComposer"/></div>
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
                        onMouseDown={ev => { ev.preventDefault(); applySlashItem(item); }}
                    >
                        <div className="slash-menu-left">
                            <Icon name={item.kind === "manage" ? "heroCog6Tooth" : item.kind === "skill" ? "heroBookOpen" : "heroCommandLine"} size={14}/>
                            <span className="slash-menu-command">{item.command}</span>
                            {item.description ? <span className="slash-menu-desc">{item.description}</span> : null}
                        </div>
                        {item.badge ? <span className="slash-menu-badge">{item.badge}</span> : null}
                    </button>
                ))}
            </div>
        ) : null}
        <input ref={fileInputRef} type="file" multiple style={{display: "none"}} onChange={ev => { const files = Array.from(ev.currentTarget.files ?? []); ev.currentTarget.value = ""; uploadFiles(files); }}/>
        <TextArea
            resize="none"
            rows={3}
            placeholder="Ask anything"
            value={value}
            inputRef={composerRef}
            onChange={ev => setValue(ev.currentTarget.value)}
            onKeyDown={ev => {
                if (slashMenuOpen && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                    const nextIdx = nextListNavigationIndex(ev, slashItems.length, slashCursor);
                    if (nextIdx !== null) { ev.preventDefault(); ev.stopPropagation(); setSlashCursor(nextIdx); return; }
                    if ((ev.key === "Tab" || (ev.key === "Enter" && !ev.shiftKey)) && slashItems[slashCursor]) {
                        ev.preventDefault(); ev.stopPropagation(); applySlashItem(slashItems[slashCursor]); return;
                    }
                    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); setSlashDismissedValue(value); return; }
                }
                if (ev.key === "Enter" && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.nativeEvent.isComposing) {
                    ev.preventDefault(); ev.stopPropagation(); void send(); return;
                }
                handleEscapeStop(ev, keyboard, streaming, stop, () => keyboard.focusZone("conversation"));
            }}
            onPaste={ev => {
                const files = Array.from(ev.clipboardData.files ?? []);
                if (files.length === 0) return;
                ev.preventDefault();
                uploadFiles(files);
            }}
            style={{resize: "none", border: 0, boxShadow: "none", background: "transparent", width: "100%", minHeight: 0, maxHeight: "30vh", overflowY: "auto", padding: "14px 16px 8px 16px"}}
        />
        {attachments.length > 0 && (
            <div style={{display: "flex", flexWrap: "wrap", gap: 8, padding: "0 10px 8px 10px"}}>
                {attachments.map(att => (
                    <div key={att.localId} style={{minWidth: 0}}>
                        <AttachmentUploadCard attachment={att} onRemove={() => removeAttachment(att.localId)}/>
                    </div>
                ))}
            </div>
        )}
        {slashHint ? <div style={{padding: "0 16px 8px", fontSize: 12, color: "var(--textSecondary)"}}>{slashHint}</div> : null}
        <div style={{display: "flex", alignItems: "center", gap: 6, flexShrink: 0, padding: "0 10px 10px 10px"}}>
            <Tooltip tooltipContentWidth={160} trigger={
                <span style={{display: "inline-flex", alignItems: "center", gap: 4}}>
                    <button type="button" disabled={disabled} onClick={() => fileInputRef.current?.click()} className={ComposerActionButtonClass}>
                        <Icon name="heroPlus" size={18}/>
                    </button>
                    <PlaygroundShortcutHint action="attachFile"/>
                </span>
            }>Attach file</Tooltip>
            <div ref={modelTriggerWrapRef} style={{display: "inline-flex", minWidth: 0}}>
                <PlaygroundOptionSelect
                    options={modelOptions}
                    selected={selectedModelOption}
                    selectedKey={selectedModel}
                    onSelect={option => { store.setSelectedModel(option.key); window.requestAnimationFrame(() => composerRef.current?.focus()); }}
                    renderLeading={opt => <ModelInferenceLogo modelName={opt.key}/>}
                    trigger={<PlaygroundOptionTrigger
                        label={selectedModelOption?.value ?? (selectedModel || "Select model")}
                        leading={<ModelInferenceLogo modelName={selectedModelOption?.key ?? selectedModel}/>}
                        hint={<PlaygroundShortcutHint action="selectModel"/>}
                        width={300}
                        maxWidth="34vw"
                    />}
                />
            </div>
            <div style={{flex: 1}}/>
            {streaming && keyboard.escapeStopArmed ? <span className="playground-escape-stop-pill">Press Esc again to stop</span> : null}
            {reasoningEfforts.length > 0 ? <div ref={reasoningTriggerWrapRef} style={{display: "inline-flex"}}>
                <PlaygroundOptionSelect
                    options={reasoningEfforts}
                    selected={selectedReasoningEffort}
                    selectedKey={reasoningEffort}
                    dropdownWidth="220px"
                    showSearchField={false}
                    onSelect={option => { store.setSelectedReasoningEffort(option.key); window.requestAnimationFrame(() => composerRef.current?.focus()); }}
                    trigger={<PlaygroundOptionTrigger
                        label={selectedReasoningEffort?.value ?? "Reasoning"}
                        title="Reasoning effort"
                        hint={<PlaygroundShortcutHint action="selectReasoning"/>}
                        minWidth={120}
                        maxWidth={200}
                    />}
                />
            </div> : null}
            <Tooltip tooltipContentWidth={80} trigger={
                <span style={{display: "inline-flex", alignItems: "center", gap: 4}}>
                    {streaming ? <>
                        <PlaygroundShortcutHint action="stop"/>
                        <button type="button" onClick={stop} className={ComposerActionButtonClass}><Icon name="heroStop" size={18}/></button>
                    </> : (
                        <button type="button" disabled={!canSend} onClick={() => void send()} className={ComposerActionButtonClass}>
                            {preparingWorkbench ? <UcxSpinner size={16} color="currentColor"/> : <Icon name="heroArrowUp" size={18}/>}
                        </button>
                    )}
                </span>
            }>{streaming ? "Stop" : preparingWorkbench ? "Starting workbench…" : "Send"}</Tooltip>
        </div>
    </Box>;
}

const ChatMessageNode = React.memo(function ChatMessageNode({message, modelOptions, currentModelId, client}: {
    message: ChatMessageViewModel;
    modelOptions: PlaygroundOption[];
    currentModelId: string;
    client: PlaygroundClient | null;
}): React.ReactNode {
    if (message.hidden) return null;
    if (message.role === "user") {
        return <Flex width="100%" justifyContent="flex-end" my={16} flexDirection="column" alignItems="flex-end" gap="6px">
            <div style={{maxWidth: "78%", borderRadius: 16, padding: "10px 14px", background: "var(--playground-user-bg, var(--secondaryMain))", color: "var(--playground-user-text, var(--textPrimary))", overflowWrap: "anywhere", display: "flex", flexDirection: "column", gap: 8}}>
                {message.displayParts.map((part, idx) =>
                    part.kind === "image" ? <PlaygroundImagePart key={idx} part={part}/>
                    : (part.kind === "video" || part.kind === "audio" || part.kind === "attachment") ? <MessageAttachmentCard key={idx} part={part}/>
                    : <span key={idx} style={{whiteSpace: "pre-wrap"}}>{part.text}</span>,
                )}
            </div>
            <Flex className={ComposerActionButtonHoverClass} alignItems="center" gap="8px" color="textSecondary" fontSize="12px">
                <span>{formatTimeOfDay(message.generatedAt)}</span>
                <CopyButton onClick={() => copyToClipboard(message.content)}/>
            </Flex>
        </Flex>;
    }

    const responseFinished = message.finishedAt > 0;
    const selectedModelOption = modelOptions.find(o => o.key === message.modelName) ?? modelOptions.find(o => o.key === currentModelId);
    const regenerateModelLabel = selectedModelOption?.value ?? message.modelName;

    return <Flex flexDirection="column" gap="4px" width="100%" my={16}>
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
                    <PlaygroundOptionSelect
                        options={modelOptions}
                        selected={selectedModelOption}
                        selectedKey={selectedModelOption?.key ?? ""}
                        onSelect={option => client?.regenerateThread(message.threadId, option.key, message.messageIndex)}
                        renderLeading={opt => <ModelInferenceLogo modelName={opt.key}/>}
                        trigger={
                            <IconButton
                                tooltip={<><div>Regenerate</div><div style={{fontStyle: "italic"}}>Used: {regenerateModelLabel}</div></>}
                                icon="heroArrowPath"
                                onClick={doNothing}
                            />
                        }
                    />
                )}
                {message.directImage || message.directTranscription ? (
                    <span>{formatResponseDuration(message.startedAt, message.finishedAt)}</span>
                ) : (
                    <Tooltip tooltipContentWidth={240} trigger={<span>{formatResponseDuration(message.startedAt, message.finishedAt)}</span>}>
                        <div style={{display: "flex", flexDirection: "column", gap: 4, textAlign: "left"}}>
                            <span>Time to first token: {formatDuration(message.firstTokenAt > 0 && message.startedAt > 0 ? message.firstTokenAt - message.startedAt : 0)}</span>
                            <span>Model time: {formatDuration(message.generationMs)}</span>
                            <span>Output tokens: {message.outputTokens || "Unknown"}</span>
                            <span>Finished: {formatTimeOfDay(message.finishedAt)}</span>
                        </div>
                    </Tooltip>
                )}
                {!message.directImage && !message.directTranscription ? <span>{formatTokensPerSecond(message.outputTokens, message.generationMs)}</span> : null}
                {message.promptCache ? <PromptCacheStatus cache={message.promptCache}/> : null}
            </Flex>
        )}
    </Flex>;
});

const promptCacheResetLabels: Record<string, string> = {
    prefixChanged: "The model, system prompt, tool definitions, or request settings changed.",
    compaction: "Compaction replaced part of the conversation history.",
    workspaceChanged: "The workbench or its mounted folders changed.",
};

function PromptCacheStatus({cache}: {cache: PlaygroundPromptCache}): React.ReactNode {
    const resetReasons = cache.resetReasons ?? [];
    const reset = resetReasons.length > 0;
    const highlight = reset || cache.drop !== undefined;
    const percentage = cache.usage && cache.usage.input > 0
        ? `${Math.round(cache.usage.cached / cache.usage.input * 100)}%`
        : "";
    if (!highlight && !percentage) return null;

    const label = reset && cache.drop ? "Cache reset + drop" : reset ? "Cache reset" : cache.drop ? "Cache dropped" : "Cache";
    return <Tooltip tooltipContentWidth={280} trigger={
        <span tabIndex={0} style={highlight ? {
            background: "var(--warningLight)",
            color: "var(--warningContrast)",
            borderRadius: 6,
            padding: "2px 6px",
        } : undefined}>
            {label}{percentage ? `${highlight ? " · " : " "}${percentage}` : ""}
        </span>
    }>
        <Flex flexDirection="column" gap="4px">
            {cache.usage ? <span>Last model call: {formatNumber(cache.usage.cached)} of {formatNumber(cache.usage.input)} input tokens read from cache.</span> : null}
            {resetReasons.map(reason => <span key={reason}>{promptCacheResetLabels[reason] ?? "Playground rebuilt the request prefix."}</span>)}
            {cache.drop ? <span>Cached tokens fell from {formatNumber(cache.drop.before)} to {formatNumber(cache.drop.after)} on an append-only request. This can happen when the cache expires, is evicted, or the request goes to a different backend.</span> : null}
        </Flex>
    </Tooltip>;
}

function SubagentComposerNotice({parentTitle, onBack, onInterrupt}: {
    parentTitle: string;
    onBack: () => void;
    onInterrupt?: () => void;
}): React.ReactNode {
    const keyboard = usePlaygroundKeyboard();
    const backBtnRef = React.useRef<HTMLButtonElement | null>(null);

    React.useEffect(() => {
        if (!onInterrupt && keyboard.escapeStopArmed) keyboard.clearEscapeStop();
    }, [keyboard, onInterrupt]);

    usePlaygroundShortcutAction("focusComposer", () => backBtnRef.current?.focus());
    usePlaygroundShortcutAction("backToMain", onBack);
    usePlaygroundShortcutAction("stop", () => onInterrupt?.(), Boolean(onInterrupt));

    return <div
        className="playground-subagent-composer-notice"
        data-playground-zone="composer"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
        style={{position: "relative"}}
        onKeyDown={ev => handleEscapeStop(ev, keyboard, Boolean(onInterrupt), () => onInterrupt?.(), onBack)}
    >
        <div className="playground-zone-corner-hint"><PlaygroundShortcutHint action="focusComposer"/></div>
        <div style={{display: "flex", alignItems: "center", gap: 10, minWidth: 0}}>
            <Icon name="heroCpuChip" size={18} color="textSecondary"/>
            <div style={{minWidth: 0}}>
                <div style={{fontSize: 13, fontWeight: 600, color: "var(--textPrimary)"}}>Viewing a sub-agent (read-only)</div>
                <div style={{fontSize: 12, color: "var(--textSecondary)"}}>You cannot send messages directly to a sub-agent. Return to the main thread to continue.</div>
            </div>
        </div>
        <div style={{display: "flex", alignItems: "center", gap: 8, flex: "none"}}>
            {onInterrupt && keyboard.escapeStopArmed ? <span className="playground-escape-stop-pill">Press Esc again to stop</span> : null}
            {onInterrupt ? (
                <button type="button" className="playground-subagent-btn" data-danger="true" onClick={onInterrupt}>
                    <Icon name="heroStopCircle" size={14}/><span>Interrupt</span><PlaygroundShortcutHint action="stop"/>
                </button>
            ) : null}
            <button ref={backBtnRef} type="button" className="playground-subagent-btn" onClick={onBack} title={parentTitle ? `Back to ${parentTitle}` : "Back to main chat"}>
                <Icon name="heroArrowLeft" size={13}/><span>Back to main chat</span><PlaygroundShortcutHint action="backToMain"/>
            </button>
        </div>
    </div>;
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
            <button key={prompt} type="button" className="empty-custom-chip" onClick={() => store.setComposerPrompt(currentThreadId, prompt)}>
                <Icon name="heroSparkles" size={14}/><span>{prompt}</span>
            </button>
        ))}
        <button type="button" className="empty-custom-chip" onClick={() => keyboard.openSettings("instructions")}>
            <Icon name="heroCog6Tooth" size={14}/><span>Customize instructions & skills</span>
        </button>
    </div>;
}

function PlaygroundConversation({connected, disabledReason = "", disabledReasonIsStorage = false}: {
    connected: boolean;
    disabledReason?: string;
    disabledReasonIsStorage?: boolean;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const activeThread = usePlaygroundSelector(s => s.activeThread);
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const currentDetail = activeThread && activeThread.id === currentThreadId ? activeThread : null;
    const loading = usePlaygroundSelector(s =>
        Boolean(s.activeThread?.loading)
        || (s.activeThreadId !== "" && s.activeThread?.id !== s.activeThreadId)
        || (s.activeThreadId !== "" && s.loadingThreadIds.includes(s.activeThreadId)),
    );
    const catalog = usePlaygroundSelector(s => s.catalog);
    const currentModelId = usePlaygroundSelector(s => s.selectedModelId);
    const workbenches = usePlaygroundSelector(s => s.workbenches);
    const workbenchFlow = usePlaygroundSelector(s => s.workbenchFlow);
    const connection = usePlaygroundSelector(s => s.connection);
    const activeWorkbenchId = usePlaygroundSelector(selectActiveWorkbenchId);
    const workspace = usePlaygroundSelector(selectActiveWorkspace);
    const selectedThreadTitle = usePlaygroundSelector(s =>
        s.activeThread && s.activeThread.id === s.activeThreadId
            ? s.activeThread.title
            : (s.threads.find(t => t.id === s.activeThreadId)?.title || s.activeThread?.title || "New thread"),
    );
    const parentThreadId = currentDetail?.parentThreadId ?? "";
    const parentThreadTitle = usePlaygroundSelector(s =>
        parentThreadId ? (s.threads.find(t => t.id === parentThreadId)?.title || "Main thread") : "",
    );

    const compacting = Boolean(currentDetail?.compacting);
    const compactionStatus = currentDetail?.compactionStatus ?? "";
    const deferredActiveThread = React.useDeferredValue(activeThread);
    const deferredCurrentThreadId = React.useDeferredValue(currentThreadId);
    const compactions = deferredActiveThread?.compactions ?? EMPTY_COMPACTIONS;
    const rawMessages = deferredActiveThread?.messages ?? EMPTY_MESSAGES;
    const modelOptions = React.useMemo(() => textGenerationModelOptions(catalog), [catalog]);
    const messages = React.useMemo(() => buildChatMessageViewModels(rawMessages, deferredCurrentThreadId), [rawMessages, deferredCurrentThreadId]);

    const [activeImageKey, setActiveImageKey] = React.useState<string | null>(null);
    const {threadImages, threadImagesByPath} = React.useMemo(() => {
        const images: PlaygroundMessagePart[] = [];
        const seen = new Set<string>();
        const byPath = new Map<string, PlaygroundMessagePart>();
        for (const msg of messages) {
            for (const part of msg.displayParts) {
                if (part.kind !== "image" && part.kind !== "workspace_file") continue;
                if (part.kind === "workspace_file" && !part.imagePath) continue;
                if (part.imagePath && !byPath.has(part.imagePath)) byPath.set(part.imagePath, part);
                if (playgroundIsVideoPart(part) || (!part.url && !part.imagePath)) continue;
                const key = playgroundImageKey(part);
                if (!seen.has(key)) { seen.add(key); images.push(part); }
            }
        }
        return {threadImages: images, threadImagesByPath: byPath};
    }, [messages]);

    const openImage = React.useCallback((part: PlaygroundMessagePart) => setActiveImageKey(playgroundImageKey(part)), []);
    React.useEffect(() => { setActiveImageKey(null); }, [currentThreadId]);

    const permission = currentDetail?.internetPermission ?? null;
    const pendingApproval = currentDetail?.pendingApproval ?? null;
    const latestMessage = messages[messages.length - 1];
    const latestMessageScrollKey = latestMessage ? chatMessageScrollKey(latestMessage) : "";
    const containerRef = React.useRef<HTMLDivElement | null>(null);
    const contentRef = React.useRef<HTMLDivElement | null>(null);
    const pinnedToBottomRef = React.useRef(true);
    const previousScrollHeightRef = React.useRef(0);
    const [messageWindowState, setMessageWindowState] = React.useState({threadId: deferredCurrentThreadId, size: PLAYGROUND_MESSAGE_WINDOW_INITIAL});
    const pendingScrollAdjustRef = React.useRef(0);
    const messageWindow = messageWindowState.threadId === deferredCurrentThreadId
        ? messageWindowState.size
        : PLAYGROUND_MESSAGE_WINDOW_INITIAL;
    React.useEffect(() => {
        if (messageWindowState.threadId === deferredCurrentThreadId) return;
        setMessageWindowState({threadId: deferredCurrentThreadId, size: PLAYGROUND_MESSAGE_WINDOW_INITIAL});
        pendingScrollAdjustRef.current = 0;
    }, [deferredCurrentThreadId, messageWindowState.threadId]);
    const visibleStart = Math.max(0, messages.length - messageWindow);
    const visibleMessages = visibleStart > 0 ? messages.slice(visibleStart) : messages;
    React.useLayoutEffect(() => {
        if (pendingScrollAdjustRef.current === 0) return;
        const el = containerRef.current;
        if (el) el.scrollTop += el.scrollHeight - pendingScrollAdjustRef.current;
        pendingScrollAdjustRef.current = 0;
    }, [messageWindow]);
    const showEarlierMessages = () => {
        pendingScrollAdjustRef.current = containerRef.current?.scrollHeight ?? 0;
        React.startTransition(() => {
            setMessageWindowState({
                threadId: deferredCurrentThreadId,
                size: messageWindow + PLAYGROUND_MESSAGE_WINDOW_STEP,
            });
        });
    };
    const previousThreadIdRef = React.useRef<string | null>(null);

    React.useLayoutEffect(() => {
        const el = containerRef.current;
        if (!el) return;
        if (previousThreadIdRef.current !== currentThreadId) {
            previousThreadIdRef.current = currentThreadId;
            pinnedToBottomRef.current = true;
        }
        if (pinnedToBottomRef.current) el.scrollTop = el.scrollHeight;
        previousScrollHeightRef.current = el.scrollHeight;
    }, [currentThreadId, messages.length, latestMessageScrollKey, loading]);

    React.useLayoutEffect(() => {
        const container = containerRef.current;
        const content = contentRef.current;
        if (!container || !content) return;
        const observer = new ResizeObserver(() => {
            if (pinnedToBottomRef.current) container.scrollTop = container.scrollHeight;
            previousScrollHeightRef.current = container.scrollHeight;
        });
        observer.observe(content);
        return () => observer.disconnect();
    }, []);

    const activeWorkbench = activeWorkbenchId ? workbenches.find(wb => wb.id === activeWorkbenchId) : undefined;
    const isSubagent = parentThreadId !== "";
    const subagentStatus = currentDetail?.subagentStatus || (loading ? "running" : "completed");
    const subagentActive = isSubagent && (playgroundTaskIsActive(subagentStatus) || loading);

    const activePrompt: PlaygroundPendingApproval | null = pendingApproval?.active
        ? pendingApproval
        : permission?.active
            ? emptyPendingApproval({
                kind: "internet",
                threadId: permission.threadId || currentThreadId,
                title: "Allow internet access?",
                reason: permission.reason || "",
                url: permission.url || "",
            })
            : workbenchFlow && workbenchFlow.threadId === currentThreadId
                ? emptyPendingApproval({
                    kind: "workbench",
                    threadId: workbenchFlow.threadId,
                    toolCallId: "manual-workbench",
                    title: workbenchFlow.mode === "edit" ? "Edit workbench" : "New workbench",
                    workbenchId: workbenchFlow.workbenchId,
                })
                : null;

    const hadPromptThreadRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        const hasPrompt = Boolean(activePrompt && client);
        if (!hasPrompt && hadPromptThreadRef.current === currentThreadId && currentThreadId !== "") {
            window.requestAnimationFrame(() => keyboard.focusZone("composer"));
        }
        hadPromptThreadRef.current = hasPrompt ? currentThreadId : null;
    }, [activePrompt, client, currentThreadId, keyboard]);

    usePlaygroundShortcutAction("focusConversation", () => containerRef.current?.focus({preventScroll: true}));

    const handleConversationKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (playgroundIsEditableElement(ev.target)) return;
        if (handleEscapeStop(
            ev,
            keyboard,
            Boolean(client && ((loading && !isSubagent) || (isSubagent && parentThreadId && subagentActive))),
            () => {
                if (isSubagent && parentThreadId) client?.stopTask(parentThreadId, "subagent", currentThreadId);
                else client?.stopThread(currentThreadId);
            },
            () => {
                if (isSubagent && parentThreadId) store.openThread(parentThreadId);
                else keyboard.focusZone("composer");
            },
        )) return;

        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
        const scrollEl = containerRef.current;
        if (!scrollEl) return;
        const page = Math.max(160, Math.round(scrollEl.clientHeight * 0.8));
        const deltaMap: Record<string, number> = {ArrowDown: 80, j: 80, ArrowUp: -80, k: -80, PageDown: page, PageUp: -page};
        if (ev.key in deltaMap) {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollBy({top: deltaMap[ev.key]});
        } else if (ev.key === "Home" || ev.key === "g") {
            ev.preventDefault();
            pinnedToBottomRef.current = false;
            scrollEl.scrollTo({top: 0});
        } else if (ev.key === "End" || ev.key === "G") {
            ev.preventDefault();
            scrollEl.scrollTop = scrollEl.scrollHeight;
            pinnedToBottomRef.current = true;
        }
    };

    return <PlaygroundImageOpenContext.Provider value={openImage}>
        <PlaygroundThreadImagesContext.Provider value={threadImagesByPath}>
            <div className="playground-conversation-pane" data-playground-zone="conversation" data-pane-active={keyboard.activeZone === "conversation" ? "true" : undefined}>
                {currentThreadId !== "" ? (
                    <div className="playground-conversation-header">
                        <div className="playground-conversation-column playground-conversation-header-inner">
                            <span className="playground-conversation-title" title={selectedThreadTitle}>{selectedThreadTitle}</span>
                            <span style={{flex: 1}}/>
                            <PlaygroundShortcutHint action="focusConversation"/>
                        </div>
                    </div>
                ) : (
                    <div className="playground-zone-corner-hint"><PlaygroundShortcutHint action="focusConversation"/></div>
                )}
                <div
                    ref={containerRef}
                    tabIndex={-1}
                    className="playground-conversation-scroll"
                    onKeyDown={handleConversationKeyDown}
                    onScroll={ev => {
                        const el = ev.currentTarget;
                        const prevH = previousScrollHeightRef.current;
                        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
                        const wasPinnedBeforeGrowth = pinnedToBottomRef.current && prevH > 0 && el.scrollHeight > prevH && el.scrollTop + el.clientHeight >= prevH - PLAYGROUND_SCROLL_BOTTOM_THRESHOLD;
                        pinnedToBottomRef.current = atBottom || wasPinnedBeforeGrowth;
                        previousScrollHeightRef.current = el.scrollHeight;
                    }}
                >
                    <div ref={contentRef} className="playground-conversation-column">
                        {disabledReason !== "" ? (
                            <Flex flexDirection="column" alignItems="center" justifyContent="center" gap="16px" style={{flex: 1, textAlign: "center"}}>
                                <Icon name={disabledReasonIsStorage ? "heroArchiveBox" : "heroChatBubbleLeftRight"} size={48} color="textSecondary"/>
                                <div>
                                    <div style={{fontWeight: 600, marginBottom: 8}}>{disabledReason}</div>
                                    <Text color="textSecondary">
                                        {disabledReasonIsStorage
                                            ? "The chat stores conversations, attachments, and its sandbox in the files of this workspace, which requires storage resources."
                                            : "Apply for resources to get access to AI models and start chatting."}
                                    </Text>
                                </div>
                                <Link to={AppRoutes.grants.editor()}><Button type="button">Apply for resources</Button></Link>
                            </Flex>
                        ) : messages.length === 0 ? (
                            !connection.ready ? (
                                <div className="playground-empty-state">
                                    {!connection.loadingSession && connection.error ? (
                                        <><Icon name="heroExclamationTriangle" size={32}/><h3>Unable to connect</h3><p>{connection.error}</p></>
                                    ) : <span>Loading chat workspace...</span>}
                                </div>
                            ) : currentThreadId !== "" && loading ? (
                                <div className="playground-empty-state">
                                    <UcxSpinner size={32}/>
                                    <h3>Opening thread</h3>
                                    <p>Loading the conversation.</p>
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
                            const firstVisibleIndex = visibleMessages[0]?.messageIndex ?? 0;
                            while (compIdx < compactions.length && compactions[compIdx].cutMessageIndex <= firstVisibleIndex) {
                                compIdx++;
                            }
                            if (visibleStart > 0) {
                                nodes.push(<button
                                    key="show-earlier-messages"
                                    type="button"
                                    onClick={showEarlierMessages}
                                    style={{
                                        alignSelf: "center",
                                        margin: "4px auto 12px",
                                        border: "1px solid var(--playground-border, var(--borderColor))",
                                        borderRadius: 999,
                                        background: "var(--playground-panel, var(--backgroundCard))",
                                        color: "var(--textSecondary)",
                                        padding: "6px 12px",
                                        fontSize: 12,
                                        cursor: "pointer",
                                    }}
                                >Show earlier messages ({visibleStart})</button>);
                            }
                            for (const message of visibleMessages) {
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
                        <div style={{display: "flex", alignItems: "center", gap: 8, padding: "6px 14px", fontSize: 12, color: "var(--textSecondary)"}}>
                            {compacting ? <UcxSpinner size={14}/> : <Icon name="heroArchiveBox" size={14}/>}
                            <span>{compactionStatus || "Compacting conversation..."}</span>
                        </div>
                    ) : null}
                    {activePrompt && client ? (
                        <PlaygroundPromptDock
                            client={client}
                            workspace={workspace}
                            workbenches={workbenches}
                            approval={activePrompt}
                            onTier1InternetDecision={!pendingApproval?.active && permission?.active
                                ? granted => client.respondInternet(permission.threadId || currentThreadId, granted)
                                : undefined}
                            onBackToMain={isSubagent ? () => store.openThread(parentThreadId) : undefined}
                            onWorkbenchLaunch={workbenchFlow && workbenchFlow.threadId === currentThreadId
                                ? (jobId, folderPath, workbenchId) => {
                                    store.endWorkbenchFlow();
                                    client.attachWorkspace(workbenchFlow.threadId, jobId, folderPath, workbenchId, workbenchFlow.mode === "new");
                                }
                                : undefined}
                            onWorkbenchClose={workbenchFlow && workbenchFlow.threadId === currentThreadId ? () => store.endWorkbenchFlow() : undefined}
                        />
                    ) : isSubagent ? (
                        <SubagentComposerNotice
                            parentTitle={parentThreadTitle}
                            onBack={() => store.openThread(parentThreadId)}
                            onInterrupt={subagentActive && client ? () => client.stopTask(parentThreadId, "subagent", currentThreadId) : undefined}
                        />
                    ) : disabledReason === "" ? (
                        <PlaygroundChatComposer disabled={!connected || loading}/>
                    ) : (
                        <Box style={{width: "100%", flexShrink: 0, padding: "14px 16px", border: "1px solid var(--playground-border, var(--borderColor))", borderRadius: 16, background: "var(--playground-surface, var(--backgroundDefault))", color: "var(--textSecondary)", opacity: 0.75, fontSize: 13}}>
                            {disabledReason}
                        </Box>
                    )}
                </div>
            </div>
            <PlaygroundImageModal images={threadImages} activeKey={activeImageKey} onClose={() => setActiveImageKey(null)} onSelect={setActiveImageKey}/>
        </PlaygroundThreadImagesContext.Provider>
    </PlaygroundImageOpenContext.Provider>;
}

function PlaygroundWorkspace(): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const keyboard = usePlaygroundKeyboard();
    const connected = usePlaygroundSelector(selectIsConnected);
    const connection = usePlaygroundSelector(s => s.connection);
    const currentThreadId = usePlaygroundSelector(s => s.activeThreadId);
    const activeWorkbenchId = usePlaygroundSelector(selectActiveWorkbenchId);
    const disabledReason = connection.noStorage
        ? "Storage resources are required to use the AI platform"
        : connection.noAllocation ? "You need to apply for resources before you can use the chat" : "";

    React.useEffect(() => {
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        return () => { document.body.style.overflow = previousOverflow; };
    }, []);

    const [showThreads, setShowThreads] = React.useState(false);
    const [sidebarWidth, setSidebarWidth] = React.useState<number>(() => readSavedSidebarWidth());
    const workspaceRef = React.useRef<HTMLDivElement | null>(null);
    const initialFocusedRef = React.useRef(false);

    const handleResizeSidebar = React.useCallback((nextWidth: number) => {
        setSidebarWidth(nextWidth);
        try { window.localStorage.setItem(PLAYGROUND_SIDEBAR_WIDTH_KEY, String(nextWidth)); } catch {}
    }, []);
    const requestSidebarOpen = React.useCallback(() => setShowThreads(true), []);

    React.useEffect(() => {
        const onResize = () => setShowThreads(false);
        const closeThreads = (e: Event) => {
            if (e.target && findDomAttributeFromAncestors(e.target, "data-open") == null) setShowThreads(false);
        };
        const root = workspaceRef.current;
        root?.addEventListener("click", closeThreads);
        window.addEventListener("resize", onResize);
        return () => {
            window.removeEventListener("resize", onResize);
            root?.removeEventListener("click", closeThreads);
        };
    }, []);

    React.useEffect(() => { setShowThreads(false); }, [currentThreadId]);

    React.useEffect(() => {
        if (!connected || initialFocusedRef.current) return;
        initialFocusedRef.current = true;
        if (document.activeElement === document.body || document.activeElement === null) {
            window.requestAnimationFrame(() => keyboard.focusZone("composer"));
        }
    }, [connected, keyboard]);

    const newThreadInWorkbench = React.useCallback((workbenchId: string) => {
        if (connected && client) store.createThread(workbenchId);
    }, [client, connected, store]);
    const newThread = React.useCallback(() => newThreadInWorkbench(activeWorkbenchId), [activeWorkbenchId, newThreadInWorkbench]);

    React.useEffect(() => {
        if (connected) void store.refreshCustomization(activeWorkbenchId);
    }, [activeWorkbenchId, connected, store]);

    usePlaygroundShortcutAction("newThread", newThread, connected && Boolean(client));

    return <div
        ref={workspaceRef}
        className={`${PlaygroundThemeClass} ${PlaygroundWorkspaceClass}`}
        onFocus={ev => {
            if (!(ev.target instanceof HTMLElement)) return;
            const zone = ev.target.closest<HTMLElement>("[data-playground-zone]")?.dataset.playgroundZone as PlaygroundFocusZone | undefined;
            if (zone) keyboard.setActiveZone(zone);
        }}
        onBlur={ev => {
            const next = ev.relatedTarget as Node | null;
            if (!next || !ev.currentTarget.contains(next)) keyboard.setActiveZone(null);
        }}
    >
        <div className="playground-main">
            {connection.showReconnecting ? (
                <div className="playground-reconnecting-pill">
                    <div style={{display: "flex", alignItems: "center", gap: 8, color: "var(--textSecondary)", fontSize: 12}}>
                        <div style={{width: 8, height: 8, borderRadius: 999, background: "var(--warningMain)"}}/>
                        Reconnecting...
                    </div>
                </div>
            ) : null}
            <PlaygroundConversation connected={connected} disabledReason={disabledReason} disabledReasonIsStorage={connection.noStorage}/>
        </div>
        <PlaygroundThreadSidebar
            width={sidebarWidth}
            onResizeWidth={handleResizeSidebar}
            showThreads={showThreads}
            onRequestSidebarOpen={requestSidebarOpen}
            onNewThread={newThread}
            onNewThreadInWorkbench={newThreadInWorkbench}
        />
        <div className="threads-popover-toggle" data-open={showThreads} onClick={e => { e.stopPropagation(); setShowThreads(t => !t); }}>
            <Icon name="heroListBullet" size={28}/>
        </div>
        <PlaygroundSettingsModal/>
    </div>;
}

export default function Playground(): React.ReactNode {
    const [searchParams] = useSearchParams();
    const urlThreadId = searchParams.get("threadId") ?? "";
    const urlModel = searchParams.get("model") ?? "";
    const projectId = useProjectId();

    const storeRef = React.useRef<PlaygroundStore | null>(null);
    if (!storeRef.current) storeRef.current = createPlaygroundStore(urlThreadId, urlModel);
    const store = storeRef.current;

    const [sessionNonce, setSessionNonce] = React.useState(0);
    const openRetryCountRef = React.useRef(0);
    const openRetryTimerRef = React.useRef<number | null>(null);
    const mountedRef = React.useRef(true);
    const previousProjectIdRef = React.useRef(projectId);

    usePage("Chat", SidebarTabId.INFERENCE);

    const syncUrlThreadId = React.useCallback((threadId: string) => {
        const url = new URL(window.location.href);
        if ((url.searchParams.get("threadId") ?? "") === threadId) return;
        if (threadId === "") url.searchParams.delete("threadId");
        else url.searchParams.set("threadId", threadId);
        window.history.replaceState(window.history.state, "", url.toString());
    }, []);
    const syncUrlThreadIdRef = React.useRef(syncUrlThreadId);
    syncUrlThreadIdRef.current = syncUrlThreadId;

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
        store.openThread(urlThreadId);
    }, [store, urlThreadId]);

    const catalog = React.useSyncExternalStore(store.subscribe, () => store.getState().catalog);
    React.useEffect(() => {
        if (urlModel === "" || !catalog) return;
        if (catalog.models.some(m => m.name === urlModel && m.capabilities.includes("TextGeneration"))) {
            store.setSelectedModel(urlModel);
        }
    }, [catalog, store, urlModel]);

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
            .then(result => {
                if (cancelled || !mountedRef.current) return;
                openRetryCountRef.current = 0;
                let providerDomain = "";
                try { providerDomain = new URL(result.connectTo).host; } catch {}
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
                    store.setClient(createPlaygroundClient(
                        result.connectTo,
                        result.sessionToken,
                        store.buildCallbacks(
                            (statusCode, reason) => {
                                if (!mountedRef.current) return;
                                if (statusCode === 400 || statusCode === 403 || statusCode === 426) {
                                    store.getClient()?.close();
                                    store.setClient(null);
                                    store.setConnectionPatch({
                                        connected: false,
                                        loadingSession: false,
                                        error: statusCode === 400 || statusCode === 426 ? "Please reload the page to update the chat client." : (reason || "Access denied"),
                                    });
                                    return;
                                }
                                setSessionNonce(v => v + 1);
                            },
                            threadId => { if (mountedRef.current) syncUrlThreadIdRef.current(threadId); },
                        ),
                    ));
                }
            })
            .catch((err: any) => {
                if (cancelled || !mountedRef.current) return;
                const why = typeof err?.response?.why === "string" && err.response.why !== "" ? err.response.why : "Failed to open the inference playground";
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
                openRetryTimerRef.current = window.setTimeout(() => {
                    if (mountedRef.current) setSessionNonce(v => v + 1);
                }, Math.min(30000, 1000 * Math.pow(2, Math.min(retry, 5))));
            });

        return () => {
            cancelled = true;
            if (openRetryTimerRef.current !== null) {
                window.clearTimeout(openRetryTimerRef.current);
                openRetryTimerRef.current = null;
            }
        };
    }, [sessionNonce, store]);

    return <PlaygroundStoreContext.Provider value={store}>
        <PlaygroundKeyboardProvider>
            <PlaygroundWorkspace/>
        </PlaygroundKeyboardProvider>
    </PlaygroundStoreContext.Provider>;
}

function playgroundModelTitle(catalog: PlaygroundCatalog | null, name: string): string {
    return catalog?.models.find(item => item.name === name)?.title || name;
}

function textGenerationModelOptions(catalog: PlaygroundCatalog | null): PlaygroundOption[] {
    if (!catalog) return [];
    return catalog.models
        .filter(item => item.capabilities.includes("TextGeneration") && item.name !== "")
        .map(item => ({key: item.name, value: item.title === "" ? item.name : item.title}))
        .sort((a, b) => a.key.localeCompare(b.key));
}

function modelReasoningEfforts(catalog: PlaygroundCatalog | null, modelName: string): PlaygroundOption[] {
    const model = catalog?.models.find(item => item.name === modelName);
    return model ? model.reasoningEfforts.filter(e => e.value !== "").map(e => ({key: e.value, value: e.name || e.value})) : [];
}

function formatTimeOfDay(ms: number): string {
    if (ms <= 0) return "Unknown time";
    const date = new Date(ms);
    return isToday(date) ? format(date, "HH:mm") : format(date, "yyyy-MM-dd HH:mm");
}

function formatResponseDuration(startedAt: number, finishedAt: number): string {
    return startedAt <= 0 || finishedAt <= 0 ? "Response time unknown" : formatDuration(finishedAt - startedAt);
}

function formatDuration(ms: number): string {
    if (ms <= 0) return "Unknown";
    if (ms < 1000) return `${formatNumber(Math.round(ms))} ms`;
    if (ms < 60_000) return `${formatNumber(ms / 1000, {precision: 1, removeTrailingZeros: true})} s`;
    const totalSeconds = Math.round(ms / 1000);
    if (ms < 3_600_000) {
        const m = Math.floor(totalSeconds / 60);
        const s = totalSeconds % 60;
        return s === 0 ? `${formatNumber(m)}m` : `${formatNumber(m)}m ${formatNumber(s)}s`;
    }
    const h = Math.floor(totalSeconds / 3600);
    const m = Math.floor((totalSeconds % 3600) / 60);
    return m === 0 ? `${formatNumber(h)}h` : `${formatNumber(h)}h ${formatNumber(m)}m`;
}

function formatTokensPerSecond(outputTokens: number, generationMs: number): string {
    return outputTokens <= 0 || generationMs <= 0 ? "Unknown" : `${formatNumber(outputTokens / (generationMs / 1000), {precision: 1})} tok/s`;
}

function isAttachmentMessagePart(part: PlaygroundMessagePart): boolean {
    return part.kind === "image" || part.kind === "video" || part.kind === "audio" || part.kind === "attachment";
}

function isAttachmentOnlyUserMessage(role: string, parts: PlaygroundMessagePart[]): boolean {
    return role === "user" && parts.length > 0 && parts.every(isAttachmentMessagePart);
}

function isTextUserMessage(role: string, content: string, parts: PlaygroundMessagePart[]): boolean {
    return role === "user" && content.trim() !== "" && !parts.every(isAttachmentMessagePart);
}

function shouldHideCollapsedAttachmentMessage(messages: PlaygroundChatMessage[], idx: number, role: string, parts: PlaygroundMessagePart[]): boolean {
    if (!isAttachmentOnlyUserMessage(role, parts)) return false;
    for (let i = idx + 1; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.role === "assistant") return false;
        if (isTextUserMessage(msg.role, msg.content, msg.parts)) return true;
    }
    return false;
}

function collapsedAttachmentPartsForMessage(messages: PlaygroundChatMessage[], idx: number): PlaygroundMessagePart[] {
    const msg = messages[idx];
    if (!msg || !isTextUserMessage(msg.role, msg.content, msg.parts)) return [];
    const attachments: PlaygroundMessagePart[] = [];
    for (let i = idx - 1; i >= 0; i--) {
        const prev = messages[i];
        if (!isAttachmentOnlyUserMessage(prev.role, prev.parts)) break;
        attachments.unshift(...prev.parts);
    }
    return attachments;
}

const chatMessageViewCache = new WeakMap<PlaygroundChatMessage, {threadId: string; hidden: boolean; collapsedCount: number; vm: ChatMessageViewModel}>();

function buildChatMessageViewModels(messages: PlaygroundChatMessage[], currentThreadId: string): ChatMessageViewModel[] {
    const visible = messages.filter(item => !item.synthetic && item.role !== "");
    return visible.map((item, idx): ChatMessageViewModel => {
        const messageParts = item.parts.length === 0 ? [emptyPlaygroundMessagePart({kind: "text", text: item.content})] : item.parts;
        const hidden = shouldHideCollapsedAttachmentMessage(visible, idx, item.role, messageParts);
        const collapsed = item.role === "user" ? collapsedAttachmentPartsForMessage(visible, idx) : [];
        const cached = chatMessageViewCache.get(item);
        if (cached && cached.threadId === currentThreadId && cached.hidden === hidden && cached.collapsedCount === collapsed.length) {
            return cached.vm;
        }
        const displayParts = item.role === "user"
            ? [...messageParts.filter(p => !isAttachmentMessagePart(p)), ...collapsed.filter(p => !isAttachmentMessagePart(p)), ...messageParts.filter(isAttachmentMessagePart), ...collapsed.filter(isAttachmentMessagePart)]
            : messageParts;
        const messageIndex = item.messageIndex >= 0 ? item.messageIndex : idx;
        const vm: ChatMessageViewModel = {
            directImage: item.directImage,
            directTranscription: item.directTranscription,
            key: `${currentThreadId || "thread"}:${idx}:${messageIndex}`,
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
            promptCache: item.promptCache,
            outputTokens: item.outputTokens,
            messageIndex,
            hidden,
        };
        chatMessageViewCache.set(item, {threadId: currentThreadId, hidden, collapsedCount: collapsed.length, vm});
        return vm;
    });
}

function chatMessageScrollKey(message: ChatMessageViewModel): string {
    const partsKey = message.parts.map(part => `${part.kind}:${part.text.length}:${part.body.length}:${part.status}`).join("|");
    return `${message.key}:${message.content.length}:${message.finishedAt}:${partsKey}`;
}
