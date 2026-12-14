import * as React from "react";
import {callAPI} from "@/Authentication/DataHook";
import {usePrettyFilePath} from "@/Files/FilePath";
import JobsApi from "@/UCloud/JobsApi";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {injectStyle} from "@/Unstyled";
import {errorMessageOrDefault} from "@/UtilityFunctions";
import {Button, Icon, Input, Text, TextArea} from "@/ui-components";
import {IconName} from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {isModalOpen, SubmitShortcut} from "@/Applications/KeyboardNavigation";
import {PlaygroundShortcutHint, playgroundIsEditableElement, playgroundIsPrimaryAltChord, usePlaygroundKeyboard, usePlaygroundShortcutAction} from "./PlaygroundKeyboard";
import {PlaygroundApprovalDecisionPayload, PlaygroundClient, PlaygroundPendingApproval, PlaygroundQuestionAnswer, PlaygroundWorkbench, PlaygroundWorkspaceStatus} from "./PlaygroundProtocol";
import {extendWorkbenchJob, formatPortLabel, launchWorkbenchJob, openWorkspaceFolderPicker} from "./WorkbenchApi";
import {WorkbenchCreationFlow} from "./WorkbenchCreationFlow";

export interface DockChoice {
    key: string;
    label: string;
    description?: string;
    disabled?: boolean;
    selected?: boolean;
    isCustom?: boolean;
    onSelect: () => void;
}

export interface DockKeyEvent {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    preventDefault(): void;
    stopPropagation(): void;
}

export function useDockFocus(dockRef: React.RefObject<HTMLDivElement | null>): () => void {
    return React.useCallback(() => {
        if (isModalOpen()) return;
        window.requestAnimationFrame(() => dockRef.current?.focus({preventScroll: true}));
    }, [dockRef]);
}

export function handleDockTabsAndConfirmKeyDown(
    ev: DockKeyEvent,
    opts: {
        totalTabs: number;
        activeIdx: number;
        stepCount: number;
        isConfirmStep: boolean;
        allowTabKey?: boolean;
        onSwitchTab: (idx: number) => void;
        onConfirmEnter: () => void;
    },
): boolean {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    if (opts.totalTabs > 1) {
        if (opts.allowTabKey && ev.key === "Tab") {
            ev.preventDefault();
            ev.stopPropagation();
            opts.onSwitchTab(opts.activeIdx + (ev.shiftKey ? -1 : 1));
            return true;
        }
        if (!ev.shiftKey && (ev.key === "ArrowLeft" || ev.key === "h" || ev.key === "ArrowRight" || ev.key === "l")) {
            ev.preventDefault();
            ev.stopPropagation();
            opts.onSwitchTab(opts.activeIdx + (ev.key === "ArrowRight" || ev.key === "l" ? 1 : -1));
            return true;
        }
    }
    if (!opts.isConfirmStep) return false;
    if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        ev.stopPropagation();
        opts.onConfirmEnter();
        return true;
    }
    if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
        const jumpIdx = Number(ev.key) - 1;
        if (jumpIdx >= 0 && jumpIdx < opts.stepCount) {
            ev.preventDefault();
            ev.stopPropagation();
            opts.onSwitchTab(jumpIdx);
        }
    }
    return true;
}

export function dockChoicesKeyDown(
    ev: DockKeyEvent,
    choices: DockChoice[],
    clampedCursor: number,
    setCursorIdx: React.Dispatch<React.SetStateAction<number>>,
    onEnter?: () => void,
): boolean {
    if (choices.length === 0 || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    const stop = () => { ev.preventDefault(); ev.stopPropagation(); };
    if (ev.key === "ArrowDown" || ev.key === "j") { stop(); setCursorIdx(i => (i + 1) % choices.length); return true; }
    if (ev.key === "ArrowUp" || ev.key === "k") { stop(); setCursorIdx(i => (i - 1 + choices.length) % choices.length); return true; }
    if (ev.key === "Home" || ev.key === "g") { stop(); setCursorIdx(0); return true; }
    if (ev.key === "End" || ev.key === "G") { stop(); setCursorIdx(choices.length - 1); return true; }
    if (!ev.shiftKey && /^[1-9]$/.test(ev.key)) {
        const pickIdx = Number(ev.key) - 1;
        if (pickIdx >= 0 && pickIdx < choices.length && !choices[pickIdx].disabled) {
            stop();
            setCursorIdx(pickIdx);
            choices[pickIdx].onSelect();
        }
        return true;
    }
    if (ev.key === " ") {
        const choice = choices[clampedCursor];
        if (choice && !choice.disabled) { stop(); choice.onSelect(); }
        return true;
    }
    if (ev.key === "Enter" && !ev.shiftKey) {
        stop();
        if (onEnter) { onEnter(); return true; }
        const choice = choices[clampedCursor];
        if (choice && !choice.disabled) choice.onSelect();
        return true;
    }
    return false;
}

export function FolderPickerChip({path, onRemove}: {path: string; onRemove?: () => void}): React.ReactNode {
    const pretty = usePrettyFilePath(path) || path;
    return <div className="dock-folder-chip">
        <Icon name="heroFolder" size={14} color="textSecondary"/>
        <span title={path} className="dock-folder-chip-label">{pretty}</span>
        {onRemove ? <IconButton tooltip="Remove folder" icon="heroXMark" onClick={onRemove}/> : null}
    </div>;
}

export function DockHeader({icon, title, children}: {icon: IconName; title: React.ReactNode; children?: React.ReactNode}): React.ReactNode {
    return <div className="dock-header">
        <div className="dock-header-left">
            <Icon name={icon} size={16} color="textSecondary"/>
            <span className="dock-title">{title}</span>
        </div>
        <div className="dock-header-right">
            {children}
            <PlaygroundShortcutHint action="focusComposer"/>
        </div>
    </div>;
}

export function DockTabs({tabs, activeIdx, onSelect}: {
    tabs: Array<{key: string; label: string; answered: boolean}>;
    activeIdx: number;
    onSelect: (idx: number) => void;
}): React.ReactNode {
    return <div className="dock-tabs" role="tablist">
        {tabs.map((tab, idx) => (
            <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={idx === activeIdx}
                className="dock-tab"
                data-active={idx === activeIdx ? "true" : undefined}
                onClick={() => onSelect(idx)}
            >
                {tab.answered ? <Icon name="heroCheck" size={12} color="successMain"/> : null}
                <span>{tab.label}</span>
            </button>
        ))}
        <button
            type="button"
            role="tab"
            aria-selected={activeIdx === tabs.length}
            className="dock-tab"
            data-active={activeIdx === tabs.length ? "true" : undefined}
            onClick={() => onSelect(tabs.length)}
        >
            <span>Confirm</span>
        </button>
    </div>;
}

export function DockConfirmList({subtext, rows, onSelect}: {
    subtext: string;
    rows: Array<{key: string; question: React.ReactNode; answer: React.ReactNode}>;
    onSelect: (idx: number) => void;
}): React.ReactNode {
    return <div className="dock-confirm-list">
        <p className="dock-subtext">{subtext}</p>
        {rows.map((row, idx) => (
            <button key={row.key} type="button" className="dock-confirm-row" onClick={() => onSelect(idx)}>
                <span className={`${ShortcutClass} dock-option-index`}>{idx + 1}</span>
                <span className="dock-option-body">
                    <span className="dock-confirm-question">{row.question}</span>
                    {row.answer}
                </span>
            </button>
        ))}
    </div>;
}

export function DockChoiceList({choices, cursorIdx, setCursorIdx, multiSelect, customInput}: {
    choices: DockChoice[];
    cursorIdx: number;
    setCursorIdx: (idx: number) => void;
    multiSelect: boolean;
    customInput?: React.ReactNode;
}): React.ReactNode {
    const clampedCursor = choices.length > 0 ? Math.max(0, Math.min(choices.length - 1, cursorIdx)) : 0;
    return <div className="dock-options">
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
                    {multiSelect && !choice.isCustom ? (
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
                    {choice.selected && (!multiSelect || choice.isCustom) ? (
                        <span className="dock-option-mark">
                            <Icon name="heroCheck" size={14} color="successMain"/>
                        </span>
                    ) : null}
                </button>
                {choice.isCustom ? customInput : null}
            </React.Fragment>
        ))}
    </div>;
}

export function DockHint({keys, label}: {keys: string; label: string}): React.ReactNode {
    return <span className="dock-hint-item"><span className={ShortcutClass}>{keys}</span><span>{label}</span></span>;
}

export function DockFooter({hints, busy, dismissLabel, onDismiss, primaryDisabled, onPrimary, primaryLabel, secondary}: {
    hints: React.ReactNode;
    busy: boolean;
    dismissLabel: string;
    onDismiss: () => void;
    primaryDisabled: boolean;
    onPrimary?: () => void;
    primaryLabel?: string;
    secondary?: {label: string; disabled: boolean; onClick: () => void};
}): React.ReactNode {
    return <div className="dock-footer">
        <div className="dock-hints" aria-hidden="true">{hints}</div>
        <div className="dock-actions">
            <Button type="button" color="secondaryMain" height="30px" disabled={busy} onClick={onDismiss}>{dismissLabel}</Button>
            {secondary ? (
                <Button type="button" color="secondaryMain" height="30px" disabled={secondary.disabled} onClick={secondary.onClick}>{secondary.label}</Button>
            ) : null}
            {primaryLabel ? (
                <Button type="button" height="30px" disabled={primaryDisabled} onClick={onPrimary}>
                    {busy ? <UcxSpinner size={14} color="white" margin="0 6px 0 0"/> : null}
                    {primaryLabel}
                    {!busy ? <SubmitShortcut/> : null}
                </Button>
            ) : null}
        </div>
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
        return [...a.map(text => ({kind: "remove" as const, text})), ...b.map(text => ({kind: "add" as const, text}))];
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
        if (a[i] === b[j]) { lines.push({kind: "same", text: a[i++]}); j++; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) lines.push({kind: "remove", text: a[i++]});
        else lines.push({kind: "add", text: b[j++]});
    }
    while (i < m) lines.push({kind: "remove", text: a[i++]});
    while (j < n) lines.push({kind: "add", text: b[j++]});
    return lines;
}

export const PlaygroundPromptDockClass = injectStyle("playground-prompt-dock", k => `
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
    ${k} .dock-title,
    ${k} .dock-folder-chip-label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .dock-title {
        font-size: 13.5px;
        font-weight: 600;
        color: var(--textPrimary);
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
    ${k} .dock-folder-chip {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 8px 6px 10px;
        border: 1px solid var(--borderColor);
        border-radius: 6px;
        background: var(--backgroundDefault);
    }
    ${k} .dock-folder-chip-label {
        flex: 1;
        font-size: 13px;
    }
    ${k} .dock-diff {
        margin: 0;
        padding: 10px 12px;
        border-radius: 8px;
        border: 1px solid var(--playground-border, var(--borderColor));
        background: var(--playground-surface-raised, var(--dialogToolbar));
        font-family: var(--monospace);
        font-size: 12px;
        line-height: 1.45;
        max-height: 280px;
        overflow: auto;
        white-space: pre-wrap;
        word-break: break-word;
    }
    ${k} .dock-diff-line {
        padding: 0 4px;
        border-radius: 2px;
        color: var(--textPrimary);
    }
    ${k} .dock-diff-line[data-kind="add"] {
        background: rgba(34, 197, 94, 0.14);
        color: var(--successMain);
    }
    ${k} .dock-diff-line[data-kind="remove"] {
        background: rgba(239, 68, 68, 0.14);
        color: var(--errorMain);
    }
    ${k} .dock-options {
        display: flex;
        flex-direction: column;
        gap: 3px;
    }
    ${k} .dock-confirm-list {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }
    ${k} .dock-option,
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
    ${k} .dock-option:hover,
    ${k} .dock-option[data-cursor="true"],
    ${k} .dock-confirm-row:hover {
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
    ${k} .dock-option-desc,
    ${k} .dock-confirm-question {
        font-size: 12px;
        color: var(--textSecondary);
        line-height: 1.35;
        overflow-wrap: anywhere;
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
`);

export interface PlaygroundPromptDockProps {
    client: PlaygroundClient;
    workspace: PlaygroundWorkspaceStatus;
    workbenches: PlaygroundWorkbench[];
    approval: PlaygroundPendingApproval;
    onTier1InternetDecision?: (granted: boolean) => void;
    onBackToMain?: () => void;
    onWorkbenchLaunch?: (jobId: string, folderPath: string, workbenchId: string) => void;
    onWorkbenchClose?: () => void;
}

export function PlaygroundPromptDock(props: PlaygroundPromptDockProps): React.ReactNode {
    const {client, workspace, workbenches, approval, onBackToMain, onWorkbenchLaunch, onWorkbenchClose} = props;
    const promptIdentity = `${approval.kind}:${approval.toolCallId}:${approval.threadId}:${approval.url}`;

    if (approval.kind === "workbench") {
        const flowWorkbench = onWorkbenchLaunch ? workbenches.find(item => item.id === approval.workbenchId) : undefined;
        return <WorkbenchCreationFlow
            key={`${promptIdentity}:${approval.workbenchId}`}
            client={client}
            approval={approval}
            workspace={workspace}
            workbench={flowWorkbench}
            startBlank={Boolean(onWorkbenchLaunch) && !flowWorkbench}
            onLaunch={onWorkbenchLaunch ?? ((jobId, folderPath, workbenchId) => {
                client.respondApproval({
                    threadId: approval.threadId,
                    toolCallId: approval.toolCallId,
                    kind: approval.kind,
                    approved: true,
                    workbenchId,
                    jobId,
                    providerId: workspace.providerId,
                    folderPath,
                });
            })}
            onSaved={onWorkbenchClose}
            onDismiss={onWorkbenchClose ?? (() => client.stopThread(approval.threadId))}
            dismissLabel={onWorkbenchClose ? "Cancel" : "Reject"}
            onBackToMain={onBackToMain}
        />;
    }

    return <PlaygroundApprovalDockInner key={promptIdentity} {...props}/>;
}

function PlaygroundApprovalDockInner({
    client,
    workspace,
    workbenches,
    approval,
    onTier1InternetDecision,
    onBackToMain,
}: PlaygroundPromptDockProps): React.ReactNode {
    const keyboard = usePlaygroundKeyboard();
    const dockRef = React.useRef<HTMLDivElement | null>(null);
    const customInputRef = React.useRef<HTMLInputElement | null>(null);

    const questions = approval.questions ?? [];
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const [cursorIdx, setCursorIdx] = React.useState(() => {
        if (approval.kind !== "extend_time") return 0;
        const suggestedH = Math.max(1, Math.round((approval.suggestedExtendMinutes || 60) / 60));
        const durations = [1, 2, 4, 8];
        return durations.reduce((best, h, idx) => Math.abs(h - suggestedH) < Math.abs(durations[best] - suggestedH) ? idx : best, 0);
    });
    const [folderPath, setFolderPath] = React.useState(approval.suggestedPath);
    const [initScriptDraft, setInitScriptDraft] = React.useState(approval.suggestedInitScript);
    const [editingInitScript, setEditingInitScript] = React.useState(false);
    const [activeQuestionIdx, setActiveQuestionIdx] = React.useState(0);
    const [selectedByQuestion, setSelectedByQuestion] = React.useState<string[][]>(() => questions.map(() => []));
    const [customByQuestion, setCustomByQuestion] = React.useState<string[]>(() => questions.map(() => ""));
    const [editingCustom, setEditingCustom] = React.useState(false);

    const focusDock = useDockFocus(dockRef);
    React.useEffect(() => { focusDock(); }, [focusDock]);
    usePlaygroundShortcutAction("focusComposer", focusDock);

    const openFolderPicker = React.useCallback(
        () => openWorkspaceFolderPicker(workspace.providerId, setFolderPath, focusDock),
        [focusDock, workspace.providerId],
    );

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

    const handleMount = React.useCallback(async (targetPath: string) => {
        if (!targetPath || busy || !workspace.jobId) return;
        setBusy(true);
        setError("");
        try {
            const attached = await callAPI(JobsApi.attachResource({
                jobId: workspace.jobId,
                resource: {type: "file", path: targetPath, readOnly: false},
            }));
            const mountPath = attached && attached.type === "file" ? (attached.mountPath ?? "") : "";
            client.refreshWorkspace(approval.threadId);
            sendDecision({approved: true, folderPath: targetPath, mountPath});
        } catch (err) {
            setError(errorMessageOrDefault(err, "Could not mount folder."));
        } finally {
            setBusy(false);
        }
    }, [approval.threadId, busy, client, sendDecision, workspace.jobId]);

    const handleExtend = React.useCallback(async (hours: number) => {
        if (busy || !workspace.jobId) return;
        setBusy(true);
        setError("");
        try {
            await extendWorkbenchJob(workspace.jobId, hours, client, approval.threadId);
            sendDecision({approved: true, extendedByMins: hours * 60});
        } catch (err) {
            setError(errorMessageOrDefault(err, "Could not extend job time."));
        } finally {
            setBusy(false);
        }
    }, [approval.threadId, busy, client, sendDecision, workspace.jobId]);

    const targetWorkbenchId = approval.workbenchId || workspace.workbenchId;
    const targetWorkbench = workbenches.find(wb => wb.id === targetWorkbenchId);

    const handleSaveInitScript = React.useCallback(async () => {
        if (busy) return;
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
                if (!targetWorkbench) throw new Error("The workbench configuration could not be loaded for restart.");
                const updatedWorkbench: PlaygroundWorkbench = {...targetWorkbench, initScriptPath: savedPath};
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
                sendDecision({approved: true, workbenchId: targetWorkbenchId, initScript: savedScript, initScriptPath: savedPath});
            }
        } catch (err) {
            setError(errorMessageOrDefault(err, approval.restartWorkbench ? "Could not update and restart the workbench." : "Could not save the initialization script."));
        } finally {
            setBusy(false);
        }
    }, [approval.restartWorkbench, busy, client, initScriptDraft, sendDecision, targetWorkbench, targetWorkbenchId, workspace.providerId]);

    const buildAnswersForQuestion = (qIdx: number, selState: string[][], customState: string[]): string[] => {
        const picked = selState[qIdx] ?? [];
        const customText = (customState[qIdx] ?? "").trim();
        return !customText || picked.includes(customText) ? picked : [...picked, customText];
    };

    const submitQuestions = (selState: string[][] = selectedByQuestion, customState: string[] = customByQuestion) => {
        const answers: PlaygroundQuestionAnswer[] = questions.map((q, idx) => ({
            question: q.question,
            answers: buildAnswersForQuestion(idx, selState, customState),
        }));
        sendDecision({approved: true, answers});
    };

    const isQuestionAnswered = (qIdx: number) => buildAnswersForQuestion(qIdx, selectedByQuestion, customByQuestion).length > 0;
    const totalQuestionTabs = questions.length > 0 ? questions.length + 1 : 0;
    const isConfirmStep = approval.kind === "question" && questions.length > 0 && activeQuestionIdx === questions.length;

    const goToQuestionTab = (nextIdx: number) => {
        setActiveQuestionIdx(nextIdx);
        setCursorIdx(0);
        setEditingCustom(false);
        focusDock();
    };
    const advanceQuestionStep = (fromIdx: number) => goToQuestionTab(Math.min(questions.length, fromIdx + 1));
    const switchQuestionTab = (nextIdx: number) => {
        if (totalQuestionTabs > 0) goToQuestionTab(((nextIdx % totalQuestionTabs) + totalQuestionTabs) % totalQuestionTabs);
    };

    const portLabel = formatPortLabel(approval.exposePortName, approval.exposePort);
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
        headerTitle = isConfirmStep
            ? "Confirm answers"
            : questions.length > 1 ? `${q?.header || "Question"} (${activeQuestionIdx + 1}/${questions.length})` : (q?.header || approval.title || "Question");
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
                        setSelectedByQuestion(prev => prev.map((list, idx) =>
                            idx !== activeQuestionIdx ? list : list.includes(opt.label) ? list.filter(item => item !== opt.label) : [...list, opt.label],
                        ));
                    } else {
                        setSelectedByQuestion(prev => prev.map((list, idx) => idx === activeQuestionIdx ? [opt.label] : list));
                        setCustomByQuestion(prev => prev.map((val, idx) => idx === activeQuestionIdx ? "" : val));
                        setEditingCustom(false);
                        advanceQuestionStep(activeQuestionIdx);
                    }
                },
            }));
            if (q.custom) {
                choices.push({
                    key: "custom",
                    label: currentCustom.trim() || "Type your own answer",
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
        headerIcon = "heroGlobeEuropeAfrica";
        headerTitle = approval.title || `Expose port ${approval.exposePort} (${portLabel})?`;
        onDismiss = () => sendDecision({approved: false, workbenchId: exposeWorkbenchId});
        onPrimarySubmit = () => sendDecision({approved: true, workbenchId: exposeWorkbenchId});
        primaryLabel = "Allow once";
        choices = [
            {key: "allow-once", label: "Allow once", description: "Create a private UCloud-authenticated web link to this port", onSelect: () => sendDecision({approved: true, workbenchId: exposeWorkbenchId})},
            ...(exposeWorkbenchId ? [{
                key: "always-allow",
                label: "Always allow in this workbench",
                description: "Skip future port exposure confirmations for this workbench",
                onSelect: () => sendDecision({approved: true, alwaysAllow: true, workbenchId: exposeWorkbenchId}),
            }] : []),
            {key: "decline", label: "Decline", description: "Do not expose this port", onSelect: () => sendDecision({approved: false, workbenchId: exposeWorkbenchId})},
        ];
    } else if (approval.kind === "extend_time") {
        headerIcon = "heroClock";
        headerTitle = approval.title || "Extend job time?";
        const durations = [1, 2, 4, 8];
        const activeHours = cursorIdx < durations.length ? durations[cursorIdx] : durations[0];
        onPrimarySubmit = () => void handleExtend(activeHours);
        primaryLabel = busy ? "Extending…" : `Extend by ${activeHours}h`;
        choices = [
            ...durations.map(h => ({key: `extend-${h}`, label: `Extend by ${h} hour${h === 1 ? "" : "s"}`, disabled: busy, onSelect: () => void handleExtend(h)})),
            {key: "decline", label: "Decline", disabled: busy, onSelect: () => sendDecision({approved: false})},
        ];
    } else if (approval.kind === "folder_mount") {
        headerIcon = "heroFolderPlus";
        headerTitle = approval.title || "Mount folder into the job?";
        onPrimarySubmit = folderPath ? () => void handleMount(folderPath) : openFolderPicker;
        primaryLabel = folderPath ? (busy ? "Mounting…" : "Mount folder") : "Choose folder";
        choices = [
            ...(folderPath ? [{key: "mount", label: busy ? "Mounting…" : "Mount selected folder", description: folderPath, disabled: busy, onSelect: () => void handleMount(folderPath)}] : []),
            {key: "choose", label: folderPath ? "Choose a different folder…" : "Choose folder…", description: approval.folderHint ? `Requested: ${approval.folderHint}` : undefined, disabled: busy, onSelect: openFolderPicker},
            {key: "decline", label: "Decline", disabled: busy, onSelect: () => sendDecision({approved: false})},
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

    const clampedCursor = choices.length > 0 ? Math.max(0, Math.min(choices.length - 1, cursorIdx)) : 0;

    const handleDockKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
        if (busy) return;
        if (ev.key === "Enter" && playgroundIsPrimaryAltChord(ev.nativeEvent) && onPrimarySubmit) {
            ev.preventDefault();
            ev.stopPropagation();
            onPrimarySubmit();
            return;
        }
        if (ev.key === "Escape" && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey) {
            ev.preventDefault();
            ev.stopPropagation();
            if (editingCustom) { setEditingCustom(false); focusDock(); return; }
            if (editingInitScript) { setEditingInitScript(false); focusDock(); return; }
            onDismiss();
            return;
        }
        if (playgroundIsEditableElement(ev.target)) return;
        if (handleDockTabsAndConfirmKeyDown(ev, {
            totalTabs: approval.kind === "question" ? totalQuestionTabs : 0,
            activeIdx: activeQuestionIdx,
            stepCount: questions.length,
            isConfirmStep,
            allowTabKey: true,
            onSwitchTab: switchQuestionTab,
            onConfirmEnter: () => submitQuestions(),
        })) return;

        dockChoicesKeyDown(ev, choices, clampedCursor, setCursorIdx, approval.kind === "question" && isMultiSelect ? () => {
            const choice = choices[clampedCursor];
            if (choice?.isCustom) { choice.onSelect(); return; }
            if (isQuestionAnswered(activeQuestionIdx)) advanceQuestionStep(activeQuestionIdx);
            else if (choice && !choice.disabled) choice.onSelect();
        } : undefined);
    };

    const currentQuestion = approval.kind === "question" && !isConfirmStep
        ? questions[Math.min(activeQuestionIdx, Math.max(0, questions.length - 1))]
        : undefined;
    const diffLines = React.useMemo(
        () => approval.kind === "init_script_update" && !editingInitScript
            ? computeInitScriptDiff(approval.currentInitScript, initScriptDraft)
            : [],
        [approval.currentInitScript, approval.kind, editingInitScript, initScriptDraft],
    );

    return <div
        ref={dockRef}
        tabIndex={-1}
        className={PlaygroundPromptDockClass}
        data-playground-zone="composer"
        data-playground-approval-card="true"
        data-pane-active={keyboard.activeZone === "composer" ? "true" : undefined}
        onKeyDown={handleDockKeyDown}
    >
        <DockHeader icon={headerIcon} title={headerTitle}>
            {approval.kind === "init_script_update" ? (
                <Button type="button" color="secondaryMain" height="26px" disabled={busy} onClick={() => setEditingInitScript(prev => !prev)}>
                    {editingInitScript ? "Show diff" : "Edit script"}
                </Button>
            ) : null}
            {onBackToMain ? <Button type="button" color="secondaryMain" height="26px" onClick={onBackToMain}>Back to main chat</Button> : null}
        </DockHeader>

        {approval.kind === "question" && questions.length > 0 ? (
            <DockTabs
                tabs={questions.map((q, idx) => ({key: `${q.header}-${idx}`, label: q.header || `Q${idx + 1}`, answered: isQuestionAnswered(idx)}))}
                activeIdx={activeQuestionIdx}
                onSelect={switchQuestionTab}
            />
        ) : null}

        <div className="dock-body">
            {isConfirmStep ? (
                <DockConfirmList
                    subtext="Review your answers before sending. Click any row or press its number to edit."
                    rows={questions.map((q, idx) => {
                        const vals = buildAnswersForQuestion(idx, selectedByQuestion, customByQuestion);
                        return {
                            key: `${q.header}-${idx}`,
                            question: `${q.header || `Question ${idx + 1}`}: ${q.question}`,
                            answer: vals.length > 0
                                ? <span className="dock-confirm-answer">{vals.join(", ")}</span>
                                : <span className="dock-confirm-unanswered">Unanswered</span>,
                        };
                    })}
                    onSelect={switchQuestionTab}
                />
            ) : approval.kind === "question" && currentQuestion ? (
                <>
                    <p className="dock-prompt-text">{currentQuestion.question}</p>
                    {currentQuestion.multiple ? <p className="dock-subtext">Select one or more options, then press Enter to continue.</p> : null}
                </>
            ) : approval.reason ? (
                <p className="dock-prompt-text">{approval.reason}</p>
            ) : approval.kind === "internet" && approval.url ? (
                <p className="dock-subtext">The assistant wants to access <code>{approval.url}</code> to answer your question.</p>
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
                <div><FolderPickerChip path={folderPath} onRemove={() => setFolderPath("")}/></div>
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
                    <pre className="dock-diff">
                        {diffLines.length === 0 ? (
                            <span style={{color: "var(--textSecondary)"}}>(empty)</span>
                        ) : diffLines.map((line, idx) => (
                            <div key={idx} className="dock-diff-line" data-kind={line.kind}>
                                {line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  "}{line.text}
                            </div>
                        ))}
                    </pre>
                )
            ) : (
                <DockChoiceList
                    choices={choices}
                    cursorIdx={cursorIdx}
                    setCursorIdx={setCursorIdx}
                    multiSelect={approval.kind === "question" && isMultiSelect}
                    customInput={editingCustom ? (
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
                                        if (!nextVal) { setEditingCustom(false); focusDock(); return; }
                                        setCustomByQuestion(prev => prev.map((v, i) => i === activeQuestionIdx ? nextVal : v));
                                        if (!isMultiSelect) setSelectedByQuestion(prev => prev.map((list, i) => i === activeQuestionIdx ? [] : list));
                                        setEditingCustom(false);
                                        advanceQuestionStep(activeQuestionIdx);
                                    }
                                }}
                                style={{flex: 1, height: 32, fontSize: 13}}
                            />
                        </div>
                    ) : null}
                />
            )}

            {error ? <Text fontSize={12.5} color="errorMain">{error}</Text> : null}
        </div>

        <DockFooter
            hints={<>
                {isConfirmStep ? (
                    <>
                        <DockHint keys="Enter" label="Submit"/>
                        <DockHint keys="← → h l" label="Edit"/>
                    </>
                ) : choices.length > 0 ? (
                    <>
                        <DockHint keys="↑ ↓ j k" label="Navigate"/>
                        {isMultiSelect ? <DockHint keys="Space" label="Toggle"/> : null}
                        <DockHint keys="Enter" label={isMultiSelect ? "Continue" : "Select"}/>
                    </>
                ) : null}
                {approval.kind === "question" && !isConfirmStep ? <DockHint keys="← → h l" label="Switch tab"/> : null}
                <DockHint keys="Esc" label={dismissLabel}/>
            </>}
            busy={busy}
            dismissLabel={dismissLabel}
            onDismiss={onDismiss}
            primaryDisabled={busy}
            onPrimary={onPrimarySubmit}
            primaryLabel={primaryLabel}
        />
    </div>;
}
