import * as React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {callAPI} from "@/Authentication/DataHook";
import {dialogStore} from "@/Dialog/DialogStore";
import FileBrowse, {FakeFileName} from "@/Files/FileBrowse";
import {usePrettyFilePath} from "@/Files/FilePath";
import {TerminalModal} from "@/Terminal/Shared";
import {
    buildTerminalWorkspaceThemeStyle,
    isHexColorLight,
    pickMaximizeAccentColors,
    useTerminalTheme,
} from "@/Terminal/Themes";
import {compute} from "@/UCloud";
import FilesApi from "@/UCloud/FilesApi";
import JobsApi, {Job} from "@/UCloud/JobsApi";
import {TerminalSessionDetail} from "@/UCloud/TerminalSessionsApi";
import {UFile} from "@/UCloud/UFile";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import {Selection} from "@/ui-components/ResourceBrowser";
import {fileName, getParentPath} from "@/Utilities/FileUtilities";
import {copyToClipboard, errorMessageOrDefault, removeTrailingSlash} from "@/UtilityFunctions";

const DYNAMIC_MOUNT_PREFIX = "/mnt/ucloud/";

type FileResource = compute.AppParameterValueNS.File;

type FolderRowItem =
    | {kind: "mounted"; key: string; mount: FileResource; dynamic: boolean}
    | {kind: "attach"; key: "attach"};

type StatusBanner = {kind: "info" | "error"; text: string};

function normalizeUCloudPath(path: string): string {
    const trimmed = removeTrailingSlash(path.trim());
    if (!trimmed) return "/";
    return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function isDynamicFolderMountPath(mountPath: string | undefined): boolean {
    return Boolean(mountPath && mountPath.startsWith(DYNAMIC_MOUNT_PREFIX));
}

function shellQuotePath(path: string): string {
    if (/^[A-Za-z0-9_./:@+-]+$/.test(path)) {
        return path;
    }
    return `'${path.replace(/'/g, "'\\''")}'`;
}

function extractFolders(job: Job | null, dynamic: boolean): FileResource[] {
    if (!job) return [];
    const seen = new Set<string>();
    const result: FileResource[] = [];

    const add = (value: compute.AppParameterValue | undefined) => {
        if (!value || value.type !== "file") return;
        if (isDynamicFolderMountPath(value.mountPath) !== dynamic) return;
        const key = `${normalizeUCloudPath(value.path)}:${value.mountPath ?? ""}`;
        if (seen.has(key)) return;
        seen.add(key);
        result.push(value);
    };

    for (const resource of job.specification.resources ?? []) {
        add(resource);
    }
    for (const value of Object.values(job.specification.parameters ?? {})) {
        add(value);
    }

    return result;
}

const FolderRow = React.memo(function FolderRow({
    mount,
    dynamic,
    active,
    copiedText,
    busy,
    rowRef,
    onActivate,
    onCopy,
    onDetach,
}: {
    mount: FileResource;
    dynamic: boolean;
    active: boolean;
    copiedText: string | null;
    busy: boolean;
    rowRef: (node: HTMLDivElement | null) => void;
    onActivate: () => void;
    onCopy: () => void;
    onDetach?: () => void;
}): React.ReactNode {
    const prettyPath = usePrettyFilePath(mount.path);
    const displayPath = prettyPath || normalizeUCloudPath(mount.path);
    const name = fileName(displayPath) || displayPath;
    const parent = getParentPath(displayPath);
    const parentLabel = parent === "/" ? "" : removeTrailingSlash(parent).replace(/^\/+/, "");
    const containerPath = mount.mountPath?.trim() || "";

    return <div
        ref={rowRef}
        className="folder-item"
        data-active={active ? "true" : undefined}
        data-copied={copiedText ? "true" : undefined}
        role="option"
        aria-selected={active}
        onClick={onActivate}
    >
        <span className="folder-glyph">
            <Icon name={active ? "heroFolderOpen" : "heroFolder"} size={16} />
        </span>

        <div className="folder-text">
            <div className="folder-headline">
                <span className="folder-name" title={displayPath}>{name}</span>
                {parentLabel ? <span className="folder-parent" title={parentLabel}>{parentLabel}</span> : null}
                {mount.readOnly ? <span className="folder-readonly">read-only</span> : null}
            </div>
            <div className="folder-subline">
                {copiedText ? (
                    <span className="folder-copied-feedback">Copied {copiedText}</span>
                ) : containerPath ? (
                    <span className="folder-mount-path" title={containerPath}>{containerPath}</span>
                ) : (
                    <span className="folder-launch-note">Mounted in /work</span>
                )}
            </div>
        </div>

        <div className="folder-actions">
            {containerPath ? <button
                type="button"
                className="item-action"
                title={`Copy ${shellQuotePath(containerPath)}`}
                aria-label={`Copy path for ${name}`}
                onClick={event => {
                    event.stopPropagation();
                    onCopy();
                }}
            >
                <Icon name={copiedText ? "heroCheck" : "heroDocumentDuplicate"} size={13} />
            </button> : null}

            {dynamic && onDetach ? <button
                type="button"
                className="item-action detach"
                disabled={busy}
                title={`Detach ${name}`}
                aria-label={`Detach ${name}`}
                onClick={event => {
                    event.stopPropagation();
                    onDetach();
                }}
            >
                <Icon name="heroXMark" size={13} />
            </button> : null}
        </div>
    </div>;
});

export function TerminalFoldersModal({
    open,
    session,
    onClose,
}: {
    open: boolean;
    session: TerminalSessionDetail | null;
    onClose: () => void;
}): React.ReactNode {
    const theme = useTerminalTheme();
    const jobId = session?.jobId ?? "";
    const providerId = session?.providerId ?? "";
    const replicas = session?.replicas ?? 1;

    const [job, setJob] = useState<Job | null>(null);
    const [loading, setLoading] = useState(false);
    const [selectedIndex, setSelectedIndex] = useState(0);
    const [busy, setBusy] = useState(false);
    const [copiedKey, setCopiedKey] = useState<{key: string; text: string} | null>(null);
    const [statusBanner, setStatusBanner] = useState<StatusBanner | null>(null);
    const [pickingFolder, setPickingFolder] = useState(false);

    const sheetRef = useRef<HTMLDivElement | null>(null);
    const rowRefs = useRef(new Map<string, HTMLDivElement>());
    const pendingGRef = useRef<number>(0);

    const focusSheet = useCallback(() => {
        window.requestAnimationFrame(() => sheetRef.current?.focus());
    }, []);

    const loadJob = useCallback(async () => {
        if (!jobId) return;
        setLoading(true);
        setStatusBanner(null);
        try {
            const retrieved = await callAPI(JobsApi.retrieve({
                id: jobId,
                includeParameters: true,
                includeApplication: true,
                includeSupport: true,
                includeProduct: true,
            }));
            setJob(retrieved);
        } catch (error) {
            setJob(null);
            setStatusBanner({
                kind: "error",
                text: errorMessageOrDefault(error, "Could not load folders for this session."),
            });
        } finally {
            setLoading(false);
        }
    }, [jobId]);

    useEffect(() => {
        setJob(null);
    }, [jobId]);

    useEffect(() => {
        if (!open) return;
        setSelectedIndex(0);
        setCopiedKey(null);
        setStatusBanner(null);
        setPickingFolder(false);
        pendingGRef.current = 0;
        focusSheet();
    }, [open, jobId, focusSheet]);

    useEffect(() => {
        if (!open || !jobId) return;
        void loadJob();
    }, [open, jobId, loadJob]);

    useEffect(() => {
        if (!copiedKey) return;
        const timer = window.setTimeout(() => setCopiedKey(null), 1600);
        return () => window.clearTimeout(timer);
    }, [copiedKey]);

    useEffect(() => {
        if (!statusBanner || statusBanner.kind === "error") return;
        const timer = window.setTimeout(() => setStatusBanner(null), 3200);
        return () => window.clearTimeout(timer);
    }, [statusBanner]);

    const dynamicMounts = useMemo(() => extractFolders(job, true), [job]);
    const launchMounts = useMemo(() => extractFolders(job, false), [job]);

    const supportStatus = useMemo<{supported: boolean; reason: string}>(() => {
        if (!job) return {supported: false, reason: ""};
        const isFolderShell = job.specification.product.category === "terminal";
        const backend = job.status.resolvedApplication?.invocation?.tool?.tool?.description?.backend;
        if (!isFolderShell && backend === "VIRTUAL_MACHINE") {
            return {
                supported: false,
                reason: "Manage folders for this virtual machine from its VM page.",
            };
        }
        const dockerSupport = job.status.resolvedSupport?.support?.docker;
        if (dockerSupport?.dynamicFolderMounts !== true) {
            return {
                supported: false,
                reason: "This provider does not support attaching folders to running sessions.",
            };
        }
        if (!isFolderShell && job.status.state !== "RUNNING") {
            return {
                supported: false,
                reason: "Folders can only be changed while the job is running.",
            };
        }
        return {supported: true, reason: ""};
    }, [job]);

    const canMutate = job !== null && supportStatus.supported;

    const rows = useMemo<FolderRowItem[]>(() => {
        const list: FolderRowItem[] = [];
        for (const mount of dynamicMounts) {
            list.push({
                kind: "mounted",
                key: `dyn:${mount.mountPath ?? ""}:${mount.path}`,
                mount,
                dynamic: true,
            });
        }
        for (const mount of launchMounts) {
            list.push({
                kind: "mounted",
                key: `launch:${mount.mountPath ?? ""}:${mount.path}`,
                mount,
                dynamic: false,
            });
        }
        if (canMutate) {
            list.push({kind: "attach", key: "attach"});
        }
        return list;
    }, [canMutate, dynamicMounts, launchMounts]);

    const clampedIndex = rows.length === 0 ? -1 : Math.max(0, Math.min(selectedIndex, rows.length - 1));
    const activeRow = clampedIndex >= 0 ? rows[clampedIndex] : undefined;

    useEffect(() => {
        if (clampedIndex >= 0 && clampedIndex !== selectedIndex) {
            setSelectedIndex(clampedIndex);
        }
    }, [clampedIndex, selectedIndex]);

    useEffect(() => {
        if (!activeRow) return;
        rowRefs.current.get(activeRow.key)?.scrollIntoView({block: "nearest"});
    }, [activeRow?.key]);

    const themeStyle = useMemo(() => {
        const light = isHexColorLight(theme.background);
        const accent = pickMaximizeAccentColors(theme);
        const danger = light ? theme.red : theme.brightRed;
        return {
            ...buildTerminalWorkspaceThemeStyle(theme),
            "--fm-accent": accent.bg,
            "--fm-accent-soft": `color-mix(in srgb, ${accent.bg} ${light ? "12%" : "16%"}, transparent)`,
            "--fm-danger": danger,
            "--fm-danger-soft": `color-mix(in srgb, ${danger} ${light ? "12%" : "16%"}, transparent)`,
            "--fm-shadow": light
                ? "0 24px 64px rgba(15, 23, 42, 0.22), 0 2px 8px rgba(15, 23, 42, 0.08)"
                : "0 28px 80px rgba(0, 0, 0, 0.56), 0 2px 10px rgba(0, 0, 0, 0.32)",
        } as React.CSSProperties;
    }, [theme]);

    const pickerStyle = useMemo(() => ({
        ...FilesApi.fileSelectorModalStyle,
        overlay: {
            ...(FilesApi.fileSelectorModalStyle.overlay ?? {}),
            zIndex: 110,
        },
    }), []);

    const copyRowPath = useCallback((row: Extract<FolderRowItem, {kind: "mounted"}>) => {
        const containerPath = row.mount.mountPath?.trim();
        if (!containerPath) return;
        const quoted = shellQuotePath(containerPath);
        copyToClipboard(quoted);
        setCopiedKey({key: row.key, text: quoted});
    }, []);

    const attachFolder = useCallback(async (ucloudPath: string) => {
        if (!jobId || busy) return;
        const normalized = normalizeUCloudPath(ucloudPath);
        setBusy(true);
        setStatusBanner(null);
        try {
            const attached = await callAPI(JobsApi.attachResource({
                jobId,
                resource: {
                    type: "file",
                    path: normalized,
                    readOnly: false,
                },
            }));
            if (attached && attached.type === "file") {
                setJob(prev => {
                    if (!prev) return prev;
                    const existing = prev.specification.resources ?? [];
                    const alreadyPresent = existing.some(resource =>
                        resource.type === "file" &&
                        normalizeUCloudPath(resource.path) === normalizeUCloudPath(attached.path) &&
                        (resource.mountPath ?? "") === (attached.mountPath ?? "")
                    );
                    if (alreadyPresent) return prev;
                    return {
                        ...prev,
                        specification: {
                            ...prev.specification,
                            resources: [...existing, attached],
                        },
                    };
                });
                setSelectedIndex(dynamicMounts.length);
            } else {
                await loadJob();
            }
        } catch (error) {
            setStatusBanner({
                kind: "error",
                text: errorMessageOrDefault(error, "Could not attach folder."),
            });
        } finally {
            setBusy(false);
            focusSheet();
        }
    }, [busy, dynamicMounts.length, focusSheet, jobId, loadJob]);

    const detachMount = useCallback(async (mount: FileResource) => {
        if (!jobId || busy) return;
        const normalized = normalizeUCloudPath(mount.path);
        setBusy(true);
        setStatusBanner(null);
        try {
            await callAPI(JobsApi.detachResource({
                jobId,
                resource: mount,
            }));
            setJob(prev => {
                if (!prev) return prev;
                const filtered = (prev.specification.resources ?? []).filter(resource => {
                    if (resource.type !== "file") return true;
                    const samePath = normalizeUCloudPath(resource.path) === normalized;
                    const sameMountPath = (resource.mountPath ?? "") === (mount.mountPath ?? "");
                    return !(samePath && sameMountPath);
                });
                return {
                    ...prev,
                    specification: {
                        ...prev.specification,
                        resources: filtered,
                    },
                };
            });
        } catch (error) {
            setStatusBanner({
                kind: "error",
                text: errorMessageOrDefault(error, "Could not detach folder."),
            });
        } finally {
            setBusy(false);
            focusSheet();
        }
    }, [busy, focusSheet, jobId]);

    const openFileSelector = useCallback(() => {
        if (!jobId || !providerId || !session || !canMutate || pickingFolder || busy) return;

        const attachedPaths = new Set<string>();
        for (const mount of dynamicMounts) attachedPaths.add(normalizeUCloudPath(mount.path));
        for (const mount of launchMounts) attachedPaths.add(normalizeUCloudPath(mount.path));

        const showFolder = (file: UFile): boolean | string => {
            if (file.id.endsWith(FakeFileName)) return false;
            if (file.status.type !== "DIRECTORY") {
                return "Only folders can be attached";
            }
            if (file.specification.product.provider !== providerId) {
                return "Folder must be on the same provider as this job";
            }
            if (attachedPaths.has(normalizeUCloudPath(file.id))) {
                return "Folder is already attached";
            }
            return true;
        };

        const selection: Selection<UFile> = {
            text: "Attach",
            show: showFolder,
            onClick: file => {
                dialogStore.success();
                setPickingFolder(false);
                void attachFolder(file.id);
            },
        };

        setPickingFolder(true);
        dialogStore.addDialog(
            <FileBrowse opts={{
                initialPath: "",
                additionalFilters: {filterProvider: providerId},
                isModal: true,
                managesLocalProject: true,
                selection,
            }} />,
            () => {
                setPickingFolder(false);
                focusSheet();
            },
            true,
            pickerStyle
        );
    }, [
        attachFolder,
        busy,
        canMutate,
        dynamicMounts,
        focusSheet,
        jobId,
        launchMounts,
        pickerStyle,
        pickingFolder,
        providerId,
        session,
    ]);

    const moveBy = useCallback((delta: number) => {
        if (rows.length === 0) return;
        setSelectedIndex(prev => Math.max(0, Math.min(rows.length - 1, prev + delta)));
    }, [rows.length]);

    const activateSelected = useCallback((row: FolderRowItem | undefined) => {
        if (!row || busy) return;
        if (row.kind === "attach") {
            openFileSelector();
            return;
        }
        copyRowPath(row);
    }, [busy, copyRowPath, openFileSelector]);

    useEffect(() => {
        if (!open || !session || pickingFolder) return;

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.altKey || event.metaKey) return;

            const key = event.key;
            const now = Date.now();

            if (event.ctrlKey) {
                if (key === "d" || key === "D") {
                    event.preventDefault();
                    event.stopPropagation();
                    moveBy(5);
                } else if (key === "u" || key === "U") {
                    event.preventDefault();
                    event.stopPropagation();
                    moveBy(-5);
                } else if (key === "o" || key === "O") {
                    event.preventDefault();
                    event.stopPropagation();
                    openFileSelector();
                }
                return;
            }

            if (key === "g") {
                event.preventDefault();
                event.stopPropagation();
                if (now - pendingGRef.current < 600) {
                    pendingGRef.current = 0;
                    if (rows.length > 0) setSelectedIndex(0);
                } else {
                    pendingGRef.current = now;
                }
                return;
            }
            pendingGRef.current = 0;

            if (key === "j" || key === "ArrowDown") {
                event.preventDefault();
                event.stopPropagation();
                moveBy(1);
            } else if (key === "k" || key === "ArrowUp") {
                event.preventDefault();
                event.stopPropagation();
                moveBy(-1);
            } else if (key === "G" || key === "End") {
                event.preventDefault();
                event.stopPropagation();
                if (rows.length > 0) setSelectedIndex(rows.length - 1);
            } else if (key === "Home") {
                event.preventDefault();
                event.stopPropagation();
                if (rows.length > 0) setSelectedIndex(0);
            } else if (key === "PageDown") {
                event.preventDefault();
                event.stopPropagation();
                moveBy(5);
            } else if (key === "PageUp") {
                event.preventDefault();
                event.stopPropagation();
                moveBy(-5);
            } else if (key === "Enter" || key === " " || key === "l") {
                event.preventDefault();
                event.stopPropagation();
                activateSelected(activeRow);
            } else if ((key === "y" || key === "c") && activeRow?.kind === "mounted") {
                event.preventDefault();
                event.stopPropagation();
                copyRowPath(activeRow);
            } else if ((key === "d" || key === "x" || key === "Delete" || key === "Backspace") && activeRow?.kind === "mounted" && activeRow.dynamic) {
                event.preventDefault();
                event.stopPropagation();
                void detachMount(activeRow.mount);
            } else if (key === "a" || key === "o" || key === "+") {
                event.preventDefault();
                event.stopPropagation();
                openFileSelector();
            } else if (key === "r") {
                event.preventDefault();
                event.stopPropagation();
                void loadJob();
            } else if (key === "q") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            } else if (key >= "1" && key <= "9") {
                const idx = Number.parseInt(key, 10) - 1;
                if (idx < rows.length) {
                    event.preventDefault();
                    event.stopPropagation();
                    setSelectedIndex(idx);
                }
            }
        };

        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [
        activateSelected,
        activeRow,
        copyRowPath,
        detachMount,
        loadJob,
        moveBy,
        onClose,
        open,
        openFileSelector,
        pickingFolder,
        rows.length,
        session,
    ]);

    const dynamicRows = useMemo(
        () => rows.filter((r): r is Extract<FolderRowItem, {kind: "mounted"}> => r.kind === "mounted" && r.dynamic),
        [rows]
    );
    const launchRows = useMemo(
        () => rows.filter((r): r is Extract<FolderRowItem, {kind: "mounted"}> => r.kind === "mounted" && !r.dynamic),
        [rows]
    );
    const attachRowActive = activeRow?.kind === "attach";

    return <TerminalModal
        open={open && Boolean(session)}
        onClose={onClose}
        contentLabel="Folders"
        width="min(500px, calc(100vw - 24px))"
        maxHeight="min(600px, calc(100vh - 48px))"
        disableEscape={pickingFolder}
        zIndex={102}
        contentStyle={{
            background: "transparent",
            border: "none",
            boxShadow: "none",
            borderRadius: "10px",
        }}
    >
        <div
            ref={sheetRef}
            tabIndex={-1}
            className={FolderSheetClass}
            style={themeStyle}
            role="dialog"
            aria-label="Mounted folders"
        >
            <div className="sheet-header">
                <div className="sheet-header-left">
                    <span className="sheet-header-icon">
                        <Icon name="heroFolderOpen" size={14} />
                    </span>
                    <span className="sheet-title">Folders</span>
                    {session?.jobTitle ? <span className="sheet-subtitle" title={session.jobTitle}>{session.jobTitle}</span> : null}
                </div>
                <div className="sheet-header-right">
                    {busy ? <span className="sheet-working">Updating…</span> : null}
                    {replicas > 1 && canMutate ? <span className="sheet-nodes">{replicas} nodes</span> : null}
                    <button type="button" className="sheet-close" onClick={onClose} aria-label="Close folders">
                        <Icon name="heroXMark" size={13} />
                    </button>
                </div>
            </div>

            {job && !supportStatus.supported && supportStatus.reason ? <div className="sheet-banner muted">
                <Icon name="heroInformationCircle" size={14} />
                <span>{supportStatus.reason}</span>
            </div> : null}

            {statusBanner ? <div className={`sheet-banner ${statusBanner.kind}`} role={statusBanner.kind === "error" ? "alert" : "status"}>
                <Icon name={statusBanner.kind === "error" ? "heroExclamationTriangle" : "heroInformationCircle"} size={14} />
                <span>{statusBanner.text}</span>
            </div> : null}

            <div className="sheet-body" role="listbox" aria-label="Folders">
                {loading && !job ? (
                    <div className="sheet-empty">
                        <span className="sheet-empty-sub">Loading folders…</span>
                    </div>
                ) : null}

                {job && dynamicRows.length === 0 && launchRows.length === 0 ? (
                    <div className="sheet-empty">
                        <span className="sheet-empty-icon"><Icon name="heroFolder" size={22} /></span>
                        <span className="sheet-empty-title">No folders attached</span>
                        <span className="sheet-empty-sub">
                            {canMutate
                                ? "Attached folders appear in /mnt/ucloud without restarting your job."
                                : "This session has no mounted folders."}
                        </span>
                    </div>
                ) : null}

                {dynamicRows.length > 0 ? <div className="sheet-group">
                    {launchRows.length > 0 ? <div className="sheet-group-label">Attached</div> : null}
                    {dynamicRows.map(row => {
                        const rowIdx = rows.findIndex(r => r.key === row.key);
                        const isActive = rowIdx === clampedIndex;
                        return <FolderRow
                            key={row.key}
                            mount={row.mount}
                            dynamic={true}
                            active={isActive}
                            copiedText={copiedKey?.key === row.key ? copiedKey.text : null}
                            busy={busy}
                            rowRef={node => {
                                if (node) rowRefs.current.set(row.key, node);
                                else rowRefs.current.delete(row.key);
                            }}
                            onActivate={() => {
                                setSelectedIndex(rowIdx);
                                copyRowPath(row);
                            }}
                            onCopy={() => {
                                setSelectedIndex(rowIdx);
                                copyRowPath(row);
                            }}
                            onDetach={canMutate ? () => {
                                setSelectedIndex(rowIdx);
                                void detachMount(row.mount);
                            } : undefined}
                        />;
                    })}
                </div> : null}

                {launchRows.length > 0 ? <div className="sheet-group">
                    <div className="sheet-group-label">Mounted at launch</div>
                    {launchRows.map(row => {
                        const rowIdx = rows.findIndex(r => r.key === row.key);
                        const isActive = rowIdx === clampedIndex;
                        return <FolderRow
                            key={row.key}
                            mount={row.mount}
                            dynamic={false}
                            active={isActive}
                            copiedText={copiedKey?.key === row.key ? copiedKey.text : null}
                            busy={busy}
                            rowRef={node => {
                                if (node) rowRefs.current.set(row.key, node);
                                else rowRefs.current.delete(row.key);
                            }}
                            onActivate={() => {
                                setSelectedIndex(rowIdx);
                                copyRowPath(row);
                            }}
                            onCopy={() => {
                                setSelectedIndex(rowIdx);
                                copyRowPath(row);
                            }}
                        />;
                    })}
                </div> : null}
            </div>

            {canMutate ? <div className="sheet-action-dock">
                <div
                    ref={node => {
                        if (node) rowRefs.current.set("attach", node);
                        else rowRefs.current.delete("attach");
                    }}
                    className="attach-action"
                    data-active={attachRowActive ? "true" : undefined}
                    data-disabled={busy ? "true" : undefined}
                    role="option"
                    aria-selected={attachRowActive}
                    onClick={() => {
                        const idx = rows.findIndex(r => r.key === "attach");
                        if (idx >= 0) setSelectedIndex(idx);
                        openFileSelector();
                    }}
                >
                    <span className="attach-glyph"><Icon name="heroFolderPlus" size={15} /></span>
                    <span className="attach-label">Attach folder…</span>
                </div>
            </div> : null}
        </div>
    </TerminalModal>;
}

const FolderSheetClass = injectStyle("terminal-folder-sheet", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        width: 100%;
        max-height: min(600px, calc(100vh - 48px));
        overflow: hidden;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 10px;
        background: var(--ws-bg, var(--backgroundCard));
        color: var(--ws-fg, var(--textPrimary));
        box-shadow: var(--fm-shadow);
        font-family: var(--sansSerif);
        outline: none;
        box-sizing: border-box;
    }

    ${k} .sheet-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        height: 40px;
        padding: 0 10px 0 14px;
        background: var(--ws-surface, var(--backgroundDefault));
        border-bottom: 1px solid var(--ws-border, var(--borderColor));
        flex: none;
        user-select: none;
    }

    ${k} .sheet-header-left,
    ${k} .sheet-header-right {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }

    ${k} .sheet-header-right {
        flex: none;
    }

    ${k} .sheet-header-icon {
        display: inline-flex;
        align-items: center;
        color: var(--ws-fg-secondary, var(--textSecondary));
        flex: none;
    }

    ${k} .sheet-title {
        font-size: 13px;
        font-weight: 600;
        color: var(--ws-fg, var(--textPrimary));
        flex: none;
    }

    ${k} .sheet-subtitle {
        font-size: 12px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.78;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
    }

    ${k} .sheet-working,
    ${k} .sheet-nodes {
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.8;
        white-space: nowrap;
    }

    ${k} .sheet-close {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        cursor: pointer;
    }

    ${k} .sheet-close:hover {
        background: var(--ws-hover, var(--rowHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .sheet-banner {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 14px;
        border-bottom: 1px solid var(--ws-border, var(--borderColor));
        font-size: 12px;
        line-height: 1.4;
        flex: none;
    }

    ${k} .sheet-banner.muted,
    ${k} .sheet-banner.info {
        color: var(--ws-fg-secondary, var(--textSecondary));
        background: var(--ws-surface, var(--backgroundDefault));
    }

    ${k} .sheet-banner.error {
        color: var(--fm-danger, var(--errorMain));
        background: var(--fm-danger-soft);
    }

    ${k} .sheet-body {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 8px;
        gap: 10px;
        scrollbar-width: thin;
        scrollbar-color: var(--ws-border, var(--borderColor)) transparent;
    }

    ${k} .sheet-group {
        display: flex;
        flex-direction: column;
        gap: 2px;
    }

    ${k} .sheet-group + .sheet-group {
        padding-top: 8px;
        border-top: 1px solid color-mix(in srgb, var(--ws-border, var(--borderColor)) 65%, transparent);
    }

    ${k} .sheet-group-label {
        padding: 2px 10px 4px;
        font-size: 11px;
        font-weight: 600;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.78;
        user-select: none;
    }

    ${k} .folder-item {
        position: relative;
        display: flex;
        align-items: center;
        gap: 11px;
        padding: 9px 10px 9px 12px;
        border-radius: 7px;
        cursor: pointer;
        user-select: none;
        transition: background-color 90ms ease;
    }

    ${k} .folder-item::before {
        content: "";
        position: absolute;
        left: 2px;
        top: 8px;
        bottom: 8px;
        width: 2.5px;
        border-radius: 2px;
        background: transparent;
        transition: background-color 90ms ease;
    }

    ${k} .folder-item:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .folder-item[data-active="true"] {
        background: var(--ws-active, var(--rowActive));
    }

    ${k} .folder-item[data-active="true"]::before {
        background: var(--fm-accent, var(--linkColor));
    }

    ${k} .folder-glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        flex: none;
        color: var(--ws-fg-secondary, var(--textSecondary));
        transition: color 90ms ease;
    }

    ${k} .folder-item[data-active="true"] .folder-glyph {
        color: var(--fm-accent, var(--linkColor));
    }

    ${k} .folder-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
        flex: 1 1 auto;
    }

    ${k} .folder-headline {
        display: flex;
        align-items: baseline;
        gap: 7px;
        min-width: 0;
    }

    ${k} .folder-name {
        font-size: 13.5px;
        font-weight: 500;
        line-height: 1.3;
        color: var(--ws-fg, var(--textPrimary));
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex: 0 1 auto;
    }

    ${k} .folder-parent {
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.72;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        flex: 0 2 auto;
    }

    ${k} .folder-readonly {
        font-size: 11px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.68;
        flex: none;
    }

    ${k} .folder-subline {
        display: flex;
        align-items: center;
        min-width: 0;
        line-height: 1.35;
    }

    ${k} .folder-mount-path {
        font-family: var(--monospace);
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.85;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    ${k} .folder-launch-note {
        font-size: 11.5px;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.72;
    }

    ${k} .folder-copied-feedback {
        font-size: 11.5px;
        font-weight: 500;
        color: var(--fm-accent, var(--linkColor));
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    ${k} .folder-actions {
        display: flex;
        align-items: center;
        gap: 2px;
        flex: none;
        opacity: 0;
        transition: opacity 90ms ease;
    }

    ${k} .folder-item:hover .folder-actions,
    ${k} .folder-item[data-active="true"] .folder-actions,
    ${k} .folder-item[data-copied="true"] .folder-actions {
        opacity: 1;
    }

    ${k} .item-action {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--ws-fg-secondary, var(--textSecondary));
        cursor: pointer;
    }

    ${k} .item-action:hover:not(:disabled) {
        background: var(--ws-hover, var(--rowHover));
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .item-action.detach:hover:not(:disabled) {
        background: var(--fm-danger-soft);
        color: var(--fm-danger, var(--errorMain));
    }

    ${k} .item-action:disabled {
        opacity: 0.35;
        cursor: default;
    }

    ${k} .sheet-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        text-align: center;
        gap: 6px;
        padding: 34px 24px;
    }

    ${k} .sheet-empty-icon {
        display: inline-flex;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.55;
        margin-bottom: 2px;
    }

    ${k} .sheet-empty-title {
        font-size: 13.5px;
        font-weight: 500;
        color: var(--ws-fg, var(--textPrimary));
    }

    ${k} .sheet-empty-sub {
        font-size: 12px;
        line-height: 1.45;
        color: var(--ws-fg-secondary, var(--textSecondary));
        opacity: 0.8;
        max-width: 340px;
    }

    ${k} .sheet-action-dock {
        padding: 8px;
        border-top: 1px solid var(--ws-border, var(--borderColor));
        background: var(--ws-surface, var(--backgroundDefault));
        flex: none;
    }

    ${k} .attach-action {
        position: relative;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 9px 12px;
        border-radius: 7px;
        cursor: pointer;
        user-select: none;
        color: var(--ws-fg, var(--textPrimary));
        transition: background-color 90ms ease;
    }

    ${k} .attach-action::before {
        content: "";
        position: absolute;
        left: 2px;
        top: 8px;
        bottom: 8px;
        width: 2.5px;
        border-radius: 2px;
        background: transparent;
        transition: background-color 90ms ease;
    }

    ${k} .attach-action:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .attach-action[data-active="true"] {
        background: var(--fm-accent-soft);
    }

    ${k} .attach-action[data-active="true"]::before {
        background: var(--fm-accent, var(--linkColor));
    }

    ${k} .attach-action[data-disabled="true"] {
        opacity: 0.45;
        pointer-events: none;
    }

    ${k} .attach-glyph {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        color: var(--fm-accent, var(--linkColor));
        flex: none;
    }

    ${k} .attach-label {
        font-size: 13px;
        font-weight: 500;
    }
`);
