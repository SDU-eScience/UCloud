import * as React from "react";
import {default as ReactModal} from "react-modal";
import {sendFailureNotification} from "@/Notifications";
import AppRoutes from "@/Routes";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {injectStyle} from "@/Unstyled";
import {sizeToString} from "@/Utilities/FileUtilities";
import {extensionFromPath, extensionType, typeFromMime} from "@/UtilityFunctions";
import {Button, Icon, Link} from "@/ui-components";
import {IconButton} from "@/ui-components/IconButton";
import {MarkdownDocument} from "@/ui-components/Markdown";
import {PlaygroundCatalog, PlaygroundClient, PlaygroundMessagePart} from "./PlaygroundProtocol";
import {emptyPlaygroundMessagePart, selectIsConnected, usePlaygroundSelector} from "./PlaygroundStore";

export const MAX_TEXT_ATTACHMENT_BYTES = 128 * 1024;
export const PlaygroundMarkdownImagePrefix = "#ucloud-image:";
export const PlaygroundMarkdownVideoPrefix = "#ucloud-video:";

export type PlaygroundAttachmentKind = "image" | "video" | "audio" | "text" | "convertible" | "unsupported";

export type PlaygroundUploadAttachment = {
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

export const PlaygroundImageOpenContext = React.createContext<(part: PlaygroundMessagePart) => void>(() => undefined);
export const PlaygroundThreadImagesContext = React.createContext<Map<string, PlaygroundMessagePart>>(new Map());

const PlaygroundMediaClass = injectStyle("playground-media", k => `
    ${k}.upload-card {
        display: flex;
        align-items: center;
        gap: 8px;
        max-width: 280px;
        min-width: 180px;
        padding: 8px 10px;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 10px;
        background: var(--playground-surface-raised, var(--dialogToolbar));
    }
    ${k} .media-ellipsis {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k}.file-tile {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
        max-width: 200px;
        height: 34px;
        padding: 0 9px;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 8px;
        background: var(--playground-surface, var(--backgroundDefault));
        color: var(--textSecondary);
        text-decoration: none;
        box-sizing: border-box;
        font-size: 12px;
    }
    ${k}.thumb-figure {
        margin: 0;
        width: 146px;
        height: 146px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--playground-border, var(--borderColor));
        border-radius: 8px;
        background: var(--playground-surface, var(--backgroundDefault));
        overflow: hidden;
        flex: none;
    }
    ${k}.transcript-card {
        min-width: 0;
        border: 1px solid var(--playground-border);
        border-radius: 10px;
        padding: 14px;
        margin-bottom: 12px;
        background: var(--playground-surface-raised);
    }
`);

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

export function playgroundAttachmentUrl(providerDomain: string, attachmentId: string): string {
    if (providerDomain === "" || attachmentId === "") return "";
    return `https://${providerDomain}/api/inference/attachments/download?id=${encodeURIComponent(attachmentId)}`;
}

export async function playgroundFetchFile(url: string, signal?: AbortSignal): Promise<Blob> {
    if (!url) throw new Error("Reconnect to access this file.");
    const response = await fetch(url, {signal, credentials: "omit"});
    if (!response.ok) throw new Error("File unavailable. It may have been deleted.");
    return response.blob();
}

async function playgroundDownloadFile(url: string, filename: string, headers?: Record<string, string>): Promise<void> {
    if (!url) throw new Error("Reconnect to access this file.");
    const response = await fetch(url, {credentials: "omit", headers});
    if (!response.ok) throw new Error("File unavailable. It may have been deleted.");
    const blob = await response.blob();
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

export function playgroundImageKey(part: PlaygroundMessagePart): string {
    return part.imageId || `${part.imagePath || ""}:${part.url || ""}:${part.fileName || ""}`;
}

function playgroundIsVideoPath(path: string): boolean {
    const lower = path.toLowerCase();
    return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov") || lower.endsWith(".ogv");
}

export function playgroundIsVideoPart(part: PlaygroundMessagePart): boolean {
    return part.imagePath !== "" && (part.workspaceMimeType.startsWith("video/") || playgroundIsVideoPath(part.imagePath));
}

export function playgroundMarkdownImagePaths(parts: PlaygroundMessagePart[]): Set<string> {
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

export function modelCapabilities(catalog: PlaygroundCatalog | null, modelName: string): string[] {
    return catalog?.models.find(item => item.name === modelName)?.capabilities ?? [];
}

function isConvertibleAttachment(fileName: string, mimeType: string): boolean {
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

export async function detectPlaygroundAttachmentKind(file: File): Promise<PlaygroundAttachmentKind> {
    const mimeKind = typeFromMime(file.type);
    if (mimeKind === "image" || mimeKind === "video" || mimeKind === "audio") return mimeKind;
    if (isConvertibleAttachment(file.name, file.type)) return "convertible";
    const extKind = extensionType(extensionFromPath(file.name));
    if (extKind === "image" || extKind === "video" || extKind === "audio") return extKind;
    if (extKind === "text" || extKind === "code" || extKind === "markdown") return "text";
    try {
        const sample = new Uint8Array(await file.slice(0, Math.min(file.size, 4096)).arrayBuffer());
        new TextDecoder("utf-8", {fatal: true}).decode(sample);
        return "text";
    } catch {
        return "unsupported";
    }
}

export function playgroundAttachmentRejection(
    kind: PlaygroundAttachmentKind,
    capabilities: string[],
    canEditImages: boolean,
    canTranscribe: boolean,
): string {
    switch (kind) {
        case "image":
            return capabilities.includes("Vision") || canEditImages ? "" : "The selected model cannot view images and no image-edit default is available.";
        case "video":
            return capabilities.includes("VideoVision") ? "" : "The selected model does not support video attachments.";
        case "audio":
            return capabilities.includes("Audio") || canTranscribe ? "" : "The selected model cannot use audio and no transcription default is available.";
        case "text":
        case "convertible":
            return "";
        case "unsupported":
            return "This file type is not supported by the selected model.";
    }
}

function usePlaygroundImageSrc(url: string, imagePath: string): {src: string; failed: boolean; setFailed: (v: boolean) => void} {
    const connectTo = usePlaygroundSelector(s => s.connection.connectTo);
    const sessionToken = usePlaygroundSelector(s => s.connection.sessionToken);
    const [fetchedSource, setFetchedSource] = React.useState("");
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        setFailed(false);
        if (url) {
            setFetchedSource("");
            return;
        }
        setFetchedSource("");
        if (!imagePath || !connectTo || !sessionToken) return;
        const controller = new AbortController();
        let objectUrl = "";
        void fetch(`${connectTo}/images?path=${encodeURIComponent(imagePath)}`, {
            headers: {Authorization: `Bearer ${sessionToken}`},
            signal: controller.signal,
        }).then(async response => {
            if (!response.ok) throw new Error("Image unavailable");
            const blob = await response.blob();
            if (controller.signal.aborted) return;
            objectUrl = URL.createObjectURL(blob);
            setFetchedSource(objectUrl);
        }).catch(() => {
            if (!controller.signal.aborted) setFailed(true);
        });
        return () => {
            controller.abort();
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [connectTo, imagePath, sessionToken, url]);

    return {src: url || fetchedSource, failed, setFailed};
}

export function AttachmentUploadCard({attachment, onRemove}: {attachment: PlaygroundUploadAttachment; onRemove?: () => void}): React.ReactNode {
    const progress = attachment.fileSize <= 0 ? 100 : Math.min(100, Math.round((attachment.uploadedBytes / attachment.fileSize) * 100));
    const uploading = attachment.status === "uploading";
    return <div className={`${PlaygroundMediaClass} upload-card`}>
        <Icon name="heroDocument" size={18}/>
        <div style={{minWidth: 0, flex: 1}}>
            <div className="media-ellipsis" style={{fontSize: 13}} title={attachment.fileName}>{attachment.fileName}</div>
            <div style={{fontSize: 11, color: "var(--textSecondary)"}}>
                {attachment.status === "error" ? attachment.error : attachment.status === "converting" ? "Extracting text" : uploading ? `${progress}% uploaded` : attachment.uploadedBytes === 0 ? null : sizeToString(attachment.uploadedBytes)}
            </div>
            {uploading && <div style={{height: 3, marginTop: 4, borderRadius: 999, background: "var(--borderColor)", overflow: "hidden"}}>
                <div style={{height: "100%", width: `${progress}%`, background: "var(--primaryMain)", transition: "width 120ms ease"}}/>
            </div>}
        </div>
        {onRemove ? <IconButton tooltip="Remove attachment" onClick={onRemove} icon="heroTrash"/> : null}
    </div>;
}

export function MessageAttachmentCard({part}: {part: PlaygroundMessagePart}): React.ReactNode {
    const kind = part.kind === "image" || part.kind === "video" || part.kind === "audio" ? part.kind : "text";
    return <div style={{display: "flex", flexDirection: "column", gap: 6, minWidth: 0}}>
        <AttachmentUploadCard attachment={{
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

export function PlaygroundTranscriptPart({part, threadId, client}: {part: PlaygroundMessagePart; threadId: string; client: PlaygroundClient | null}): React.ReactNode {
    const catalog = usePlaygroundSelector(s => s.catalog);
    const connected = usePlaygroundSelector(selectIsConnected);
    const loading = usePlaygroundSelector(s => s.loadingThreadIds.includes(threadId) || (s.activeThreadId === threadId && Boolean(s.activeThread?.loading)));
    const transcriptionModel = catalog?.transcriptionModel ?? "";
    const canTranscribe = transcriptionModel !== "" && !loading && connected;
    const capabilities = React.useMemo(() => modelCapabilities(catalog, transcriptionModel), [catalog, transcriptionModel]);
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
        }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
        return () => controller.abort();
    }, [open, part.url]);

    const filename = `${part.fileName || "audio"}.${part.transcriptionFormat || "text"}.txt`;
    return <section className={`${PlaygroundMediaClass} transcript-card`}>
        <div style={{display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10}}>
            <Icon name="heroDocumentText" size={20}/>
            <strong style={{minWidth: 0, overflowWrap: "anywhere"}}>Transcript: {part.fileName}</strong>
            <span style={{fontSize: 12, color: "var(--textSecondary)"}}>Model: {part.modelName}</span>
            {(part.audioMilliseconds ?? 0) > 0 ? <span style={{fontSize: 12, color: "var(--textSecondary)"}}>Audio: {playgroundAudioDuration(part.audioMilliseconds!)}</span> : null}
        </div>
        {part.body ? <p role="status">{part.body}</p> : null}
        <div style={{display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10}}>
            <Button type="button" m={0} color="secondaryMain" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? "Hide transcript" : "View transcript"}</Button>
            {part.url ? <Button type="button" m={0} color="secondaryMain" onClick={() => void playgroundDownloadFile(part.url, filename).catch(err => sendFailureNotification(err.message))}>Download</Button> : null}
            {part.transcriptUrl && part.transcriptionFormat !== "text" ? <Button type="button" m={0} color="secondaryMain" onClick={() => void playgroundDownloadFile(part.transcriptUrl!, filename.replace(/\.txt$/, ".json")).catch(err => sendFailureNotification(err.message))}>Download JSON</Button> : null}
            {canTranscribe && part.fileId ? <>
                {capabilities.includes("SpeechToTextTimestamps") && part.transcriptionFormat !== "timestamps" && part.transcriptionFormat !== "speakers" ? (
                    <Button type="button" m={0} color="secondaryMain" onClick={() => client?.transcribeAttachment(threadId, part.fileId!, "timestamps")}>Add timestamps</Button>
                ) : null}
                {capabilities.includes("SpeechToTextSpeakerLabels") && part.transcriptionFormat !== "speakers" ? (
                    <Button type="button" m={0} color="secondaryMain" onClick={() => client?.transcribeAttachment(threadId, part.fileId!, "speakers")}>Add speaker labels</Button>
                ) : null}
            </> : null}
        </div>
        {open ? error ? <p role="alert">{error}</p> : text === null ? <UcxSpinner/> : <pre style={{whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 420, overflowY: "auto", fontFamily: "inherit"}}>{text || "The ASR model returned no transcript text."}</pre> : null}
    </section>;
}

export function PlaygroundImagePart({part, inline = false, thumbnail = false}: {
    part: PlaygroundMessagePart;
    inline?: boolean;
    thumbnail?: boolean;
}): React.ReactNode {
    const openImage = React.useContext(PlaygroundImageOpenContext);
    const {src, failed, setFailed} = usePlaygroundImageSrc(part.url, part.imagePath);

    const content = failed ? (
        thumbnail
            ? <span role="status" title="Image unavailable"><Icon name="heroExclamationTriangle" size={14}/></span>
            : <span role="status">Image unavailable. The file may have been deleted.</span>
    ) : src ? (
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
                src={src}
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

    if (thumbnail) return <figure className={`${PlaygroundMediaClass} thumb-figure`}>{content}</figure>;
    if (inline) return <span style={{display: "block", minWidth: 0, maxWidth: "100%"}}>{content}</span>;
    return <figure style={{margin: 0, minWidth: 0, maxWidth: "100%"}}>{content}</figure>;
}

export function PlaygroundVideoPart({part, inline = false}: {part: PlaygroundMessagePart; inline?: boolean}): React.ReactNode {
    const [failed, setFailed] = React.useState(false);
    React.useEffect(() => { setFailed(false); }, [part.url]);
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
    return inline
        ? <span style={{display: "block", minWidth: 0, maxWidth: "100%", margin: "8px 0"}}>{content}</span>
        : <figure style={{margin: 0, width: "min(480px, 100%)", maxWidth: "100%"}}>{content}</figure>;
}

function PlaygroundMarkdownImage({src, alt, parts}: {src: string; alt: string; parts: PlaygroundMessagePart[]}): React.ReactNode {
    const threadMediaByPath = React.useContext(PlaygroundThreadImagesContext);
    const isVideo = src.startsWith(PlaygroundMarkdownVideoPrefix);
    const isImage = !isVideo && src.startsWith(PlaygroundMarkdownImagePrefix);
    if (!isVideo && !isImage) return null;
    const path = src.slice((isVideo ? PlaygroundMarkdownVideoPrefix : PlaygroundMarkdownImagePrefix).length);
    if (path === "") return null;
    const found = parts.find(c => c.imagePath === path && (isVideo ? c.kind === "workspace_file" : (c.kind === "image" || c.kind === "workspace_file")))
        ?? threadMediaByPath.get(path);
    const fallback = emptyPlaygroundMessagePart({
        kind: isVideo ? "workspace_file" : "image",
        imagePath: path,
        fileName: alt || (isVideo ? "Video" : "Image"),
    });
    return isVideo ? <PlaygroundVideoPart part={found ?? fallback} inline/> : <PlaygroundImagePart part={found ?? fallback} inline/>;
}

export const PlaygroundMarkdownPart = React.memo(function PlaygroundMarkdownPart({text, parts}: {
    text: string;
    parts: PlaygroundMessagePart[];
}): React.ReactNode {
    const partsRef = React.useRef(parts);
    partsRef.current = parts;
    const image = React.useCallback((src: string, alt: string) => (
        <PlaygroundMarkdownImage src={src} alt={alt} parts={partsRef.current}/>
    ), []);
    return <MarkdownDocument text={text} image={image}/>;
}, (prev, next) => {
    if (prev.text !== next.text) return false;
    if (!next.text.includes(PlaygroundMarkdownImagePrefix) && !next.text.includes(PlaygroundMarkdownVideoPrefix)) return true;
    return prev.parts === next.parts;
});

function PlaygroundAttachmentFileTile({part}: {part: PlaygroundMessagePart}): React.ReactNode {
    const filePath = part.workspacePath || part.filePath || "";
    const parentPath = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) || "/" : "/";
    const label = part.fileName || part.workspaceContainerPath || "File";
    return <Link to={AppRoutes.files.path(parentPath)} title={part.workspaceContainerPath || filePath || label} className={`${PlaygroundMediaClass} file-tile`}>
        <Icon name="heroDocument" size={13}/>
        <span className="media-ellipsis">{label}</span>
    </Link>;
}

export function PlaygroundAttachmentGallery({parts}: {parts: PlaygroundMessagePart[]}): React.ReactNode {
    if (parts.length === 0) return null;
    return <div role="group" aria-label="Attachments" style={{display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 8}}>
        {parts.map((part, index) => playgroundIsVideoPart(part)
            ? <PlaygroundVideoPart key={part.imagePath || index} part={part}/>
            : part.imagePath !== ""
                ? <PlaygroundImagePart key={part.imagePath || index} part={part} thumbnail/>
                : <PlaygroundAttachmentFileTile key={part.workspacePath || part.filePath || index} part={part}/>,
        )}
    </div>;
}

function isHttpUrl(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
        return false;
    }
}

export function PlaygroundImageModal({images, activeKey, onClose, onSelect}: {
    images: PlaygroundMessagePart[];
    activeKey: string | null;
    onClose: () => void;
    onSelect: (key: string) => void;
}): React.ReactNode {
    const connectTo = usePlaygroundSelector(s => s.connection.connectTo);
    const sessionToken = usePlaygroundSelector(s => s.connection.sessionToken);
    const activeIndex = activeKey === null ? -1 : images.findIndex(image => playgroundImageKey(image) === activeKey);
    const active = activeIndex >= 0 ? images[activeIndex] : null;
    const {src: activeSrc} = usePlaygroundImageSrc(active?.url ?? "", active?.imagePath ?? "");
    const hasMultiple = images.length > 1;
    const imagesRef = React.useRef(images);
    const activeIndexRef = React.useRef(activeIndex);
    imagesRef.current = images;
    activeIndexRef.current = activeIndex;

    const selectRelative = React.useCallback((offset: number) => {
        const cur = imagesRef.current;
        const idx = activeIndexRef.current;
        if (cur.length <= 1 || idx < 0) return;
        onSelect(playgroundImageKey(cur[(idx + offset + cur.length) % cur.length]));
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

    const download = React.useCallback(() => {
        if (!active) return;
        const filename = active.fileName || "image.png";
        if (active.url) {
            void playgroundDownloadFile(active.url, filename).catch(() => {
                if (isHttpUrl(active.url)) window.open(active.url, "_blank", "noopener,noreferrer");
            });
            return;
        }
        if (active.imagePath && connectTo && sessionToken) {
            void playgroundDownloadFile(
                `${connectTo}/images?path=${encodeURIComponent(active.imagePath)}`,
                filename,
                {Authorization: `Bearer ${sessionToken}`},
            ).catch(err => sendFailureNotification(err.message));
        }
    }, [active, connectTo, sessionToken]);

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
            <div style={{display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--playground-border, var(--borderColor))", flexShrink: 0}}>
                <div style={{minWidth: 0, flex: 1}}>
                    <div className={`${PlaygroundMediaClass} media-ellipsis`} style={{fontWeight: 600}}>{active.modelName || "Image"}</div>
                </div>
                <IconButton tooltip="Close" icon="heroXMark" onClick={onClose}/>
            </div>
            <div style={{position: "relative", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 0, flex: 1, padding: 16, background: "var(--playground-surface-raised, var(--dialogToolbar))"}}>
                {hasMultiple ? ([
                    [-1, "heroChevronLeft", "Previous image", "left"],
                    [1, "heroChevronRight", "Next image", "right"],
                ] as const).map(([offset, icon, tooltip, side]) => (
                    <div key={side} style={{position: "absolute", [side]: 8, top: "50%", transform: "translateY(-50%)", borderRadius: 999, border: "1px solid var(--playground-border, var(--borderColor))", background: "var(--backgroundDefault)"}}>
                        <IconButton tooltip={tooltip} icon={icon} onClick={() => selectRelative(offset)}/>
                    </div>
                )) : null}
                {activeSrc ? (
                    <img src={activeSrc} alt={active.fileName || "Image"} style={{display: "block", width: "100%", height: "100%", maxWidth: "100%", maxHeight: "100%", objectFit: "contain", borderRadius: 8}}/>
                ) : <UcxSpinner size={32}/>}
            </div>
            <div style={{display: "flex", alignItems: "flex-end", gap: 16, padding: "12px 16px", borderTop: "1px solid var(--playground-border, var(--borderColor))", flexShrink: 0}}>
                <div style={{minWidth: 0, flex: 1, maxHeight: 160, overflowY: "auto", fontSize: 13, whiteSpace: "pre-wrap"}}>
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
