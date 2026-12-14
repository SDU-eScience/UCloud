import * as React from "react";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {injectStyle} from "@/Unstyled";
import {formatNumber} from "@/Utilities/NumberFormatting";
import {Icon} from "@/ui-components";
import CodeSnippet from "@/ui-components/CodeSnippet";
import {IconName} from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import {PlaygroundAttachmentGallery, PlaygroundImagePart, PlaygroundMarkdownPart, PlaygroundTranscriptPart, playgroundMarkdownImagePaths} from "./PlaygroundMedia";
import {PlaygroundClient, PlaygroundCompactionRecord, PlaygroundMessagePart} from "./PlaygroundProtocol";
import {usePlaygroundStore} from "./PlaygroundStore";
import {WorkspaceInterfacePart} from "./WorkspaceSwitcher";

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
        from {
            transform: translateY(0);
            opacity: 1;
        }
        to {
            transform: translateY(-110%);
            opacity: 0;
        }
    }
    @keyframes inference-trace-number-in {
        from {
            transform: translateY(110%);
            opacity: 0;
        }
        to {
            transform: translateY(0);
            opacity: 1;
        }
    }
    @media (prefers-reduced-motion: reduce) {
        ${k} .trace-summary-number-old,
        ${k} .trace-summary-number-new {
            animation: none;
        }
    }
`);

type ToolMeta = {
    display: string;
    icon: IconName;
    failure: string;
    running: string;
    done: string;
    summary: (count: number) => string;
};

type ToolJson = Record<string, unknown>;

function toolSummaryCount(count: number, singular: string, plural = `${singular}s`): string {
    return count === 1 ? `a ${singular}` : `${formatNumber(count)} ${plural}`;
}

const TOOL_META: Record<string, ToolMeta> = {
    transcribe_file: {display: "Transcribing audio", icon: "heroMusicalNote", failure: "Failed to transcribe audio", running: "Transcribing audio", done: "Transcribed audio", summary: n => n === 1 ? "transcribed audio" : `transcribed audio ${formatNumber(n)} times`},
    generate_image: {display: "Generating image", icon: "heroPhoto", failure: "Failed to generate image", running: "Generating image", done: "Generated image", summary: n => n === 1 ? "generated an image" : `generated ${formatNumber(n)} images`},
    edit_image: {display: "Editing image", icon: "heroPhoto", failure: "Failed to edit image", running: "Editing image", done: "Edited image", summary: n => n === 1 ? "edited an image" : `edited ${formatNumber(n)} images`},
    bash: {display: "Shell", icon: "heroCommandLine", failure: "Command failed", running: "Running command", done: "Ran command", summary: n => `ran ${toolSummaryCount(n, "command")}`},
    read: {display: "Read file", icon: "heroDocumentText", failure: "Failed to read file", running: "Reading file", done: "Read file", summary: n => `read ${toolSummaryCount(n, "file")}`},
    write: {display: "Wrote file", icon: "heroDocumentPlus", failure: "Failed to write file", running: "Writing file", done: "Wrote file", summary: n => `wrote ${toolSummaryCount(n, "file")}`},
    edit: {display: "Edited file", icon: "heroPencilSquare", failure: "Failed to edit file", running: "Editing file", done: "Edited file", summary: n => `edited ${toolSummaryCount(n, "file")}`},
    glob: {display: "Found files", icon: "heroFolderOpen", failure: "Failed to find files", running: "Finding files", done: "Found files", summary: n => n === 1 ? "searched for files" : `searched for files ${formatNumber(n)} times`},
    grep: {display: "Searched files", icon: "heroMagnifyingGlass", failure: "Failed to search files", running: "Searching files", done: "Searched files", summary: n => n === 1 ? "searched file contents" : `searched file contents ${formatNumber(n)} times`},
    process: {display: "Process", icon: "heroCog6Tooth", failure: "Process command failed", running: "Managing process", done: "Managed process", summary: n => `managed ${toolSummaryCount(n, "process", "processes")}`},
    web_fetch: {display: "Fetching web page", icon: "heroGlobeEuropeAfrica", failure: "Failed to fetch web page", running: "Fetching web page", done: "Fetched web page", summary: n => `fetched ${toolSummaryCount(n, "page")}`},
    request_internet_access: {display: "Requesting internet access", icon: "heroGlobeEuropeAfrica", failure: "Internet access request failed", running: "Requesting internet access", done: "Requested internet access", summary: n => n === 1 ? "requested internet access" : `requested internet access ${formatNumber(n)} times`},
    propose_workbench: {display: "Proposing workbench", icon: "heroBriefcase", failure: "Workbench proposal failed", running: "Proposing workbench", done: "Proposed workbench", summary: n => `proposed ${toolSummaryCount(n, "workbench", "workbenches")}`},
    request_folder_mount: {display: "Requesting folder mount", icon: "heroFolderPlus", failure: "Folder mount request failed", running: "Requesting folder mount", done: "Requested folder mount", summary: n => `requested ${toolSummaryCount(n, "folder mount")}`},
    request_extend_time: {display: "Requesting time extension", icon: "heroClock", failure: "Time extension request failed", running: "Requesting time extension", done: "Requested more time", summary: n => n === 1 ? "requested more time" : `requested ${formatNumber(n)} time extensions`},
    attach_job_file: {display: "Attaching job file", icon: "heroDocumentArrowDown", failure: "Failed to attach job file", running: "Attaching job file", done: "Attached job file", summary: n => `attached ${toolSummaryCount(n, "file")}`},
    expose_port: {display: "Exposing port", icon: "heroGlobeEuropeAfrica", failure: "Failed to expose port", running: "Exposing port", done: "Exposed port", summary: n => `exposed ${toolSummaryCount(n, "port")}`},
    close_port: {display: "Closing port", icon: "heroGlobeEuropeAfrica", failure: "Failed to close port", running: "Closing port", done: "Closed port", summary: n => `closed ${toolSummaryCount(n, "port")}`},
    spawn_subagent: {display: "Spawning sub-agent", icon: "heroCpuChip", failure: "Failed to spawn sub-agent", running: "Spawning sub-agent", done: "Spawned sub-agent", summary: n => `spawned ${toolSummaryCount(n, "sub-agent")}`},
    subagent: {display: "Managing sub-agents", icon: "heroQueueList", failure: "Sub-agent request failed", running: "Waiting on sub-agent", done: "Checked sub-agent", summary: n => `checked ${toolSummaryCount(n, "sub-agent")}`},
    question: {display: "Asking user", icon: "heroQuestionMarkCircle", failure: "Question failed", running: "Asking user", done: "Asked user", summary: n => `asked ${toolSummaryCount(n, "question")}`},
    skill: {display: "Loading skill", icon: "heroBookOpen", failure: "Failed to load skill", running: "Loading skill", done: "Invoked skill", summary: n => n === 1 ? "invoked a skill" : `invoked ${formatNumber(n)} skills`},
    workbench_start: {display: "Starting workbench job", icon: "heroServer", failure: "Failed to start workbench job", running: "Starting workbench job", done: "Started workbench job", summary: () => "started the workbench job"},
};

export function compactTokenCount(tokens: number): string {
    if (tokens >= 1_000_000) {
        const value = tokens / 1_000_000;
        return `${formatNumber(value, {precision: value >= 10 ? 0 : 1})}M`;
    }
    if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
    return formatNumber(tokens);
}

export function PlaygroundCompactionPill({label, summary}: {label: string; summary: string}): React.ReactNode {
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

export function PlaygroundCompactionDivider({record}: {record: PlaygroundCompactionRecord}): React.ReactNode {
    const details: string[] = [];
    if (record.tokensBefore > 0 && record.tokensAfter > 0) {
        details.push(`${compactTokenCount(record.tokensBefore)} → ${compactTokenCount(record.tokensAfter)} tokens`);
    }
    if (record.usedPrecompaction) details.push("pre-compacted");
    else if (record.trigger === "manual") details.push("manual");
    const label = details.length > 0 ? `Context compacted: ${details.join(", ")}` : "Context compacted";
    return <PlaygroundCompactionPill label={label} summary={record.summary}/>;
}

export function renderMessageParts(parts: PlaygroundMessagePart[], streaming: boolean, threadId: string, client: PlaygroundClient | null): React.ReactNode[] {
    const result: React.ReactNode[] = [];
    const attachments: PlaygroundMessagePart[] = [];
    if (parts.length === 0) {
        if (streaming) result.push(<TraceGroup key="trace-waiting" parts={parts} streaming={streaming} waitingForResponse/>);
        return result;
    }
    const hasText = parts.some(part => part.kind === "text" && part.text.trim() !== "");
    const thinkingStreaming = streaming && !hasText;
    const referencedImages = playgroundMarkdownImagePaths(parts);
    const collectWorkspaceFile = (part: PlaygroundMessagePart) => {
        if ((!part.imagePath || !referencedImages.has(part.imagePath)) && !streaming) attachments.push(part);
    };

    for (let index = 0; index < parts.length;) {
        const part = parts[index];
        if (part.kind === "transcript") {
            result.push(<PlaygroundTranscriptPart key={part.transcriptPath || index} part={part} threadId={threadId} client={client}/>);
            index++;
        } else if (part.kind === "compaction") {
            result.push(<PlaygroundCompactionPill key={`compaction-${index}`} label={part.summary || "Context compacted"} summary={part.body || ""}/>);
            index++;
        } else if (part.kind === "image") {
            result.push(<PlaygroundImagePart key={part.imageId || part.imagePath || index} part={part}/>);
            index++;
        } else if (part.kind === "workspace_interface") {
            result.push(<WorkspaceInterfacePart
                key={`iface-${part.interfaceJobId}-${part.interfaceName}-${part.interfacePort}-${index}`}
                jobId={part.interfaceJobId}
                name={part.interfaceName}
                port={part.interfacePort}
                path={part.interfacePath}
            />);
            index++;
        } else if (part.kind === "workspace_file") {
            collectWorkspaceFile(part);
            index++;
        } else if (part.kind === "thinking" || part.kind === "tool") {
            const start = index;
            const activity: PlaygroundMessagePart[] = [];
            while (index < parts.length) {
                const next = parts[index];
                if (next.kind === "thinking" || next.kind === "tool") { activity.push(next); index++; }
                else if (next.kind === "workspace_file") { collectWorkspaceFile(next); index++; }
                else break;
            }
            const hasMore = parts.slice(index).some(p =>
                p.kind === "thinking" || p.kind === "tool" || (p.kind === "text" && p.text.trim() !== "") ||
                p.kind === "image" || p.kind === "workspace_interface" || p.kind === "transcript" || p.kind === "audio",
            );
            result.push(<TraceGroup key={`trace-${start}`} parts={activity} streaming={thinkingStreaming} waitingForResponse={streaming && !hasMore}/>);
        } else {
            result.push(<PlaygroundMarkdownPart key={index} text={part.text} parts={parts}/>);
            index++;
        }
    }
    if (attachments.length > 0) result.push(<PlaygroundAttachmentGallery key="attachment-gallery" parts={attachments}/>);
    return result;
}

function TraceGroup({parts, streaming, waitingForResponse}: {
    parts: PlaygroundMessagePart[];
    streaming: boolean;
    waitingForResponse: boolean;
}): React.ReactNode {
    const [expanded, setExpanded] = React.useState(false);
    const toolRunning = parts.some(part => tracePartRunning(part, streaming));
    const showSpinner = toolRunning || waitingForResponse;
    const headerStyle: React.CSSProperties = {
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "5px 8px",
        marginLeft: -8,
        marginBottom: expanded && parts.length > 0 ? 6 : 0,
        border: 0,
        background: "transparent",
        color: "var(--textSecondary)",
        fontSize: 13,
        lineHeight: 1.4,
        textAlign: "left",
    };
    return <div style={{display: "flex", flexDirection: "column", margin: "12px 0"}}>
        {parts.length === 0 ? (
            waitingForResponse ? <div className={TraceRowClass} style={{...headerStyle, cursor: "default"}}>
                <TraceSummaryIconCluster types={[]} showSpinner/>
            </div> : null
        ) : (
            <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded(v => !v)}
                className={TraceRowClass}
                style={{...headerStyle, cursor: "pointer"}}
            >
                <TraceSummaryIconCluster types={traceGroupTypes(parts)} showSpinner={showSpinner}/>
                <span style={{minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
                    <AnimatedTraceSummaryText text={traceGroupSummary(parts, streaming)}/>
                </span>
                <span style={{flex: 1}}/>
                <Icon name={expanded ? "heroChevronDown" : "heroChevronRight"} size={14}/>
            </button>
        )}
        {expanded ? parts.map((part, index) => (
            <TraceRow
                key={`${part.kind}-${index}-${part.toolName || ""}`}
                part={part}
                kind={part.kind === "thinking" ? "thinking" : "tool"}
                streaming={streaming}
                isLast={index === parts.length - 1}
            />
        )) : null}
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

function traceSummaryNumberChange(from: string, to: string): {prefix: string; from: string; to: string; suffix: string} | null {
    if (from === to) return null;
    let prefix = 0;
    while (prefix < from.length && prefix < to.length && from[prefix] === to[prefix]) prefix++;
    let suffix = 0;
    while (suffix < from.length - prefix && suffix < to.length - prefix && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix++;
    const oldNumber = from.slice(prefix, from.length - suffix);
    const newNumber = to.slice(prefix, to.length - suffix);
    if (!/^\d+$/.test(oldNumber) || !/^\d+$/.test(newNumber) || oldNumber === newNumber) return null;
    return {prefix: from.slice(0, prefix), from: oldNumber, to: newNumber, suffix: from.slice(from.length - suffix)};
}

function tracePartRunning(part: PlaygroundMessagePart, streaming: boolean): boolean {
    return part.status === "running" || (part.kind === "thinking" && part.status === "" && streaming);
}

function traceGroupSummary(parts: PlaygroundMessagePart[], streaming: boolean): string {
    if (parts.length === 1) return tracePartTitle(parts[0], streaming);
    const counts = new Map<string, number>();
    let hasThinking = false;
    for (const part of parts) {
        if (part.kind === "thinking") { hasThinking = true; continue; }
        const name = (part.toolName || part.summary || "").trim();
        counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const clauses = Array.from(counts, ([name, count]) => {
        const meta = TOOL_META[name];
        return meta ? meta.summary(count) : count === 1 ? `used ${toolDisplayName(name)}` : `used ${toolDisplayName(name)} ${formatNumber(count)} times`;
    });
    if (clauses.length === 0 && hasThinking) clauses.push("thought");
    if (clauses.length === 0) return "Completed";
    const summary = clauses.length === 1 ? clauses[0] : `${clauses.slice(0, -1).join(", ")} and ${clauses[clauses.length - 1]}`;
    return summary.charAt(0).toUpperCase() + summary.slice(1);
}

function traceGroupTypes(parts: PlaygroundMessagePart[]): string[] {
    const types: string[] = [];
    for (const part of parts) {
        const type = part.kind === "thinking" ? "thinking" : (part.toolName || part.summary || "").trim();
        if (type !== "" && !types.includes(type)) types.push(type);
    }
    return types;
}

function TraceSummaryIconCluster({types, showSpinner}: {types: string[]; showSpinner: boolean}): React.ReactNode {
    if (types.length === 0 && !showSpinner) return null;
    const shown = types.slice(0, showSpinner ? 2 : 3);
    const hidden = types.length - shown.length;
    const offset = showSpinner ? 1 : 0;
    return <span
        className={TraceSummaryClusterClass}
        title={[showSpinner ? "Working" : "", ...types.map(t => t === "thinking" ? "Thought" : toolDisplayName(t))].filter(Boolean).join(", ")}
    >
        {showSpinner ? <span className="trace-summary-chip" data-depth={0}><UcxSpinner size={11}/></span> : null}
        {shown.map((type, index) => (
            <span key={type} className="trace-summary-chip" data-depth={index + offset}>
                <Icon name={(type === "thinking" ? "heroSparkles" : toolIcon(type)) as any} size={11}/>
            </span>
        ))}
        {hidden > 0 ? <span className="trace-summary-chip trace-summary-more" data-depth={shown.length + offset}>+{hidden}</span> : null}
    </span>;
}

function TraceRow({part, kind, streaming, isLast}: {
    part: PlaygroundMessagePart;
    kind: "thinking" | "tool";
    streaming: boolean;
    isLast: boolean;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const error = part.status === "error";
    const running = tracePartRunning(part, streaming);
    const [open, setOpen] = React.useState(false);
    const subagentThreadId = kind === "tool" ? traceSubagentThreadId(part) : "";
    const title = tracePartTitle(part, streaming);
    const icon = error ? "heroExclamationTriangle" : kind === "thinking" ? "heroSparkles" : toolIcon(part.toolName || part.summary);
    const body = (part.body || part.text).trim();
    return <div style={{display: "grid", gridTemplateColumns: "22px minmax(0, 1fr)", columnGap: 12}}>
        <div style={{display: "flex", justifyContent: "center", position: "relative", paddingTop: 1}}>
            <div style={{position: "absolute", top: 0, bottom: isLast ? "calc(100% - 23px)" : 0, width: 1, background: "var(--playground-border, var(--borderColor))"}}/>
            <span style={{
                position: "relative", width: 22, height: 22, borderRadius: 999,
                border: "1px solid var(--playground-border, var(--borderColor))",
                background: "var(--playground-surface, var(--backgroundDefault))",
                display: "flex", alignItems: "center", justifyContent: "center",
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
                    onClick={() => setOpen(v => !v)}
                    className={TraceRowClass}
                    style={{flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 8, padding: "2px 4px", marginLeft: -4, border: 0, background: "transparent", color: "inherit", cursor: "pointer", textAlign: "left"}}
                >
                    <span style={{fontWeight: 500, fontSize: 13, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>{title}</span>
                    <span style={{flex: 1}}/>
                    <Icon name={open ? "heroChevronDown" : "heroChevronRight"} size={14}/>
                </button>
                {subagentThreadId !== "" ? (
                    <TooltipV2 tooltip="Open sub-agent">
                        <button
                            type="button"
                            aria-label="Open sub-agent"
                            className={TraceRowClass}
                            onClick={ev => { ev.stopPropagation(); store.openThread(subagentThreadId); }}
                            style={{flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 4, border: 0, background: "transparent", color: "var(--textSecondary)", cursor: "pointer"}}
                        >
                            <Icon name="heroArrowUpRight" size={14}/>
                        </button>
                    </TooltipV2>
                ) : null}
            </div>
            {open ? (
                <div style={{padding: "6px 0 4px", color: "var(--textSecondary)", fontSize: 13, whiteSpace: "normal", overflowWrap: "anywhere", maxHeight: 320, overflowY: "auto"}}>
                    {kind === "thinking"
                        ? (body === "" ? <UcxSpinner/> : <div style={{whiteSpace: "pre-wrap"}}>{part.body}</div>)
                        : <ToolPartBody part={part} body={body}/>}
                </div>
            ) : null}
        </div>
    </div>;
}

function tracePartTitle(part: PlaygroundMessagePart, streaming: boolean): string {
    const running = tracePartRunning(part, streaming);
    if (part.kind === "thinking") return running ? "Thinking" : "Thought";
    const error = part.status === "error";
    const name = (part.toolName || part.summary || "tool").trim();
    if (name === "bash" && !running && !error && toolJson(part.text)?.background === true) return "Started background process";
    if (name === "skill") {
        const args = toolJson(part.text);
        const skillName = toolText(args, "name");
        const file = toolText(args, "file");
        if (file !== "") return error ? "Failed to read skill file" : running ? "Reading skill file" : `Read skill file ${file}`;
        const suffix = skillName !== "" ? ` /${skillName}` : "";
        return error ? `Failed to load skill${suffix}` : running ? `Loading skill${suffix}` : `Invoked skill${suffix}`;
    }
    const meta = TOOL_META[name];
    if (meta) return error ? meta.failure : running ? meta.running : meta.done;
    return error ? `Failed to run ${toolDisplayName(name)}` : running ? `Running ${toolDisplayName(name)}` : `Used ${toolDisplayName(name)}`;
}

function ToolPartBody({part, body}: {part: PlaygroundMessagePart; body: string}): React.ReactNode {
    if (part.toolName === "workbench_start") {
        return body === "" ? <UcxSpinner/> : <div style={{whiteSpace: "pre-wrap"}}>{body}</div>;
    }
    const output = toolOutput(body);
    const argumentsValue = toolArguments(part);
    const value = output.value;
    const rawResult = output.envelope;
    if (part.toolName === "bash") {
        if (rawResult && argumentsValue?.background === true && !output.error) {
            return <ProcessToolResult argumentsValue={argumentsValue} result={rawResult}/>;
        }
        const command = toolText(argumentsValue, "command");
        return <ToolResultView fields={[]}>
            {command === "" ? null : <CodeSnippet lang="bash">{`$ ${command}`}</CodeSnippet>}
            {output.text === "" ? null : <CodeSnippet lang="text">{output.text}</CodeSnippet>}
        </ToolResultView>;
    }
    if (part.toolName === "web_fetch") {
        const error = output.error || (part.status === "error" ? toolSection(body, "Error:") || output.text || "Tool failed without an error message." : "");
        return <WebFetchToolResult argumentsValue={argumentsValue} result={value} error={error} running={part.status === "running"}/>;
    }
    if (part.toolName === "process" && rawResult) return <ProcessToolResult argumentsValue={argumentsValue} result={rawResult}/>;
    if (part.toolName === "skill" && value) return <SkillToolResult argumentsValue={argumentsValue} result={value}/>;
    if (output.error || part.status === "error") {
        return <CodeSnippet lang="text">{output.error || toolSection(body, "Error:") || output.text || "Tool failed without an error message."}</CodeSnippet>;
    }
    if (value) {
        switch (part.toolName) {
            case "read": return <ReadToolResult argumentsValue={argumentsValue} result={value}/>;
            case "write": return <WriteToolResult argumentsValue={argumentsValue} result={value}/>;
            case "edit": return <EditToolResult argumentsValue={argumentsValue} result={value}/>;
            case "glob":
            case "grep": return <MatchesToolResult result={value}/>;
        }
    }
    if (!value) {
        return part.status === "running"
            ? <UcxSpinner/>
            : <CodeSnippet lang="text">{output.text || "The tool returned no content."}</CodeSnippet>;
    }
    return <CodeSnippet lang="json">{JSON.stringify(value, null, 2)}</CodeSnippet>;
}

function ToolResultView({fields, children}: {fields: {label: string; value: string}[]; children?: React.ReactNode}): React.ReactNode {
    const visible = fields.filter(f => f.value !== "");
    return <div style={{display: "flex", flexDirection: "column", gap: 8}}>
        {visible.length > 0 ? (
            <div style={{display: "flex", flexWrap: "wrap", gap: "4px 12px", fontSize: 12}}>
                {visible.map(field => <span key={field.label}><strong>{field.label}:</strong> {field.value}</span>)}
            </div>
        ) : null}
        {children}
    </div>;
}

function toolPath(argumentsValue: ToolJson | null, result: ToolJson): string {
    return toolText(result, "path", "file_path", "filePath") || toolText(argumentsValue, "path", "file_path", "filePath");
}

function SkillToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const name = toolText(result, "name") || toolText(argumentsValue, "name");
    const description = toolText(result, "description");
    const content = toolText(result, "content");
    const files = toolList(result, "files").filter((item): item is string => typeof item === "string");
    return <ToolResultView fields={[
        {label: "Skill", value: name !== "" ? `/${name}` : ""},
        {label: "Scope", value: toolText(result, "scope")},
        {label: "File", value: toolText(result, "file") || toolText(argumentsValue, "file")},
        {label: "Companion files", value: files.join(", ")},
    ]}>
        {description !== "" ? <span>{description}</span> : null}
        {content !== "" ? <CodeSnippet lang="text">{content}</CodeSnippet> : null}
    </ToolResultView>;
}

function ReadToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const content = toolText(result, "content", "text");
    const start = toolNumber(result, "start_line", "startLine");
    const count = toolNumber(result, "lines", "line_count", "lineCount");
    const total = toolNumber(result, "total_lines", "totalLines");
    const end = toolNumber(result, "end_line", "endLine") ?? (start !== null && count !== null && count > 0 ? start + count - 1 : null);
    const lines = start !== null && end !== null && end >= start
        ? total !== null ? `${formatNumber(start)}-${formatNumber(end)} of ${formatNumber(total)}` : `${formatNumber(start)}-${formatNumber(end)}`
        : total !== null ? formatNumber(total) : "";
    return <ToolResultView fields={[{label: "Path", value: toolPath(argumentsValue, result)}, {label: "Lines", value: lines}]}>
        {content === "" ? <span>The tool returned no content.</span> : <CodeSnippet lang="text">{content}</CodeSnippet>}
    </ToolResultView>;
}

function WriteToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const bytes = toolNumber(result, "bytes", "bytes_written", "bytesWritten", "size");
    const diff = toolText(result, "diff");
    return <ToolResultView fields={[
        {label: "Path", value: toolPath(argumentsValue, result)},
        {label: "Action", value: result.created === true ? "Created" : "Updated"},
        {label: "Bytes", value: bytes === null ? "" : formatNumber(bytes)},
    ]}>
        {diff === "" ? (result.diff_truncated === true ? <span>Diff unavailable for this file.</span> : null) : <CodeSnippet lang="diff">{diff}</CodeSnippet>}
    </ToolResultView>;
}

function EditToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const replacements = toolNumber(result, "replacements", "replacement_count", "replacementCount", "replacements_made", "replacementsMade");
    const diff = toolText(result, "diff");
    const display = diff || toolText(result, "preview", "patch") || toolText(argumentsValue, "new_string", "newString");
    return <ToolResultView fields={[
        {label: "Path", value: toolPath(argumentsValue, result)},
        {label: "Replacements", value: replacements === null ? "" : formatNumber(replacements)},
    ]}>
        {display === "" ? (result.diff_truncated === true ? <span>Diff unavailable for this file.</span> : null) : <CodeSnippet lang={diff ? "diff" : "text"}>{display}</CodeSnippet>}
    </ToolResultView>;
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
    return matches.length === 0 ? <span>No matches.</span> : <CodeSnippet lang="text">{matches.join("\n")}</CodeSnippet>;
}

function ProcessToolResult({argumentsValue, result}: {argumentsValue: ToolJson | null; result: ToolJson}): React.ReactNode {
    const processes = jsonList(result.processes);
    if (processes.length > 0) {
        const lines = processes.map(p => [toolText(p, "id", "process_id", "processId"), toolText(p, "status"), toolText(p, "command")].filter(Boolean).join(": ")).filter(Boolean);
        return <ToolResultView fields={[{label: "Processes", value: formatNumber(processes.length)}]}>
            <CodeSnippet lang="text">{lines.join("\n")}</CodeSnippet>
        </ToolResultView>;
    }
    const info = toolObject(result, "info");
    const status = toolText(result, "status", "state") || toolText(info, "status");
    const processId = toolText(result, "process_id", "processId") || toolText(info, "id", "pid") || toolText(argumentsValue, "process_id", "processId");
    const stdout = toolText(result, "stdout", "output");
    const stderr = toolText(result, "stderr");
    const exitCode = toolNumber(result, "exit_code", "exitCode") ?? toolNumber(info, "exit_code", "exitCode");
    if (status === "" && processId === "" && stdout === "" && stderr === "" && exitCode === null) {
        return <CodeSnippet lang="json">{JSON.stringify(result, null, 2)}</CodeSnippet>;
    }
    return <ToolResultView fields={[
        {label: "Status", value: status},
        {label: "Process ID", value: processId},
        {label: "Exit code", value: exitCode !== null && status !== "running" ? formatNumber(exitCode) : ""},
    ]}>
        {stdout === "" ? null : <CodeSnippet lang="text">{stdout}</CodeSnippet>}
        {stderr === "" ? null : <CodeSnippet lang="text">{stderr}</CodeSnippet>}
    </ToolResultView>;
}

function WebFetchToolResult({argumentsValue, result, error, running}: {argumentsValue: ToolJson | null; result: ToolJson | null; error: string; running: boolean}): React.ReactNode {
    const content = toolText(result, "content");
    const format = toolText(result, "format") || toolText(argumentsValue, "format") || "markdown";
    const cursor = toolText(result, "next_cursor");
    const query = toolText(result, "query") || toolText(argumentsValue, "query");
    const statusNum = toolNumber(result, "status");
    return <ToolResultView fields={[
        {label: "URL", value: toolText(result, "url") || toolText(argumentsValue, "url")},
        {label: "HTTP status", value: statusNum !== null ? String(statusNum) : ""},
        {label: "Query", value: query},
    ]}>
        {query && result?.query_matched === false ? <span>No sections matched the query. Showing document content instead.</span> : null}
        {error ? <CodeSnippet lang="text">{error}</CodeSnippet> : running && content.trim() === "" ? <UcxSpinner/> : content.trim() === "" ? <span>The tool returned no content.</span> : <CodeSnippet lang={format === "markdown" ? "markdown" : "html"}>{content}</CodeSnippet>}
        {result?.download_truncated === true ? <span>The download reached its size limit. The page content is incomplete.</span> : null}
        {cursor ? <span>More page content is available.</span> : result?.truncated === true && result?.download_truncated !== true ? <span>Content was truncated.</span> : null}
    </ToolResultView>;
}

function toolJson(value: string): ToolJson | null {
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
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
        const item = value[key];
        if (typeof item === "number") return item;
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
    const item = value?.[key];
    return item && typeof item === "object" && !Array.isArray(item) ? item as ToolJson : null;
}

function jsonList(value: unknown): ToolJson[] {
    return Array.isArray(value) ? value.filter((item): item is ToolJson => !!item && typeof item === "object" && !Array.isArray(item)) : [];
}

function toolArguments(part: PlaygroundMessagePart): ToolJson | null {
    return toolJson(part.text) ?? toolJson(toolSection(part.body, "Arguments:"));
}

function toolSection(body: string, marker: string): string {
    const start = body.indexOf(`${marker}\n`);
    if (start < 0) return "";
    const contentStart = start + marker.length + 1;
    const ends = ["Result:\n", "Error:\n"].map(s => body.indexOf(s, contentStart)).filter(i => i >= 0);
    const end = ends.length > 0 ? Math.min(...ends) : body.length;
    return body.slice(contentStart, end).trim();
}

function toolOutput(body: string): {envelope: ToolJson | null; value: ToolJson | null; text: string; error: string} {
    const result = toolSection(body, "Result:") || toolSection(body, "Error:");
    const envelope = toolJson(result);
    const stdout = typeof envelope?.stdout === "string" ? envelope.stdout : "";
    const value = toolJson(stdout) ?? envelope;
    const failure = (typeof envelope?.error === "string" ? envelope.error : "")
        || (typeof value?.error === "string" ? value.error : "")
        || (envelope?.timed_out === true ? "Tool timed out." : "")
        || toolSection(body, "Error:");
    const stderr = typeof envelope?.stderr === "string" ? envelope.stderr : "";
    const error = failure ? [failure, stderr].filter(Boolean).join("\n\n") : stdout.trim() === "" ? stderr : "";
    return {envelope, value, text: stdout || result, error};
}

function traceSubagentThreadId(part: PlaygroundMessagePart): string {
    const name = (part.toolName || part.summary || "").trim();
    if (name !== "spawn_subagent" && name !== "subagent") return "";
    const body = (part.body || part.text).trim();
    return toolText(toolOutput(body).value, "subagent_id") || toolText(toolArguments(part), "subagent_id");
}

function toolIcon(name: string): IconName {
    return TOOL_META[name.trim()]?.icon ?? "heroCodeBracket";
}

function toolDisplayName(name: string): string {
    const key = name.trim();
    return (TOOL_META[key]?.display ?? key.split("_").filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(" ")) || "Tool";
}
