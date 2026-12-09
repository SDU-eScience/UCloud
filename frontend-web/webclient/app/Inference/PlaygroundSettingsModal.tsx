import * as React from "react";
import {useCallback, useEffect, useMemo, useState} from "react";
import {CodeEditor} from "@/Editor/CodeEditor";
import {sendFailureNotification} from "@/Notifications";
import Routes from "@/Routes";
import {TerminalModal} from "@/Terminal/Shared";
import {injectStyle} from "@/Unstyled";
import Button from "@/ui-components/Button";
import * as Heading from "@/ui-components/Heading";
import Icon, {IconName} from "@/ui-components/Icon";
import {IconButton} from "@/ui-components/IconButton";
import Input from "@/ui-components/Input";
import {Select} from "@/ui-components";
import {Toggle} from "@/ui-components/Toggle";
import {ConfirmationButton} from "@/ui-components/ConfirmationAction";
import Warning from "@/ui-components/Warning";
import {SettingsShell} from "@/ui-components/SettingsShell";
import {FieldGroup, FieldRow} from "@/Applications/Jobs/Widgets";
import {FIELD_NAVIGATION_SELECTOR, KeyboardNavigation, SubmitShortcut} from "@/Applications/KeyboardNavigation";
import {PrettyFilePath} from "@/Files/FilePath";
import {PlaygroundControlsPanel, PlaygroundSettingsTab, playgroundIsPrimaryAltChord} from "./PlaygroundKeyboard";
import {usePlaygroundSelector, usePlaygroundStore} from "./PlaygroundStore";
import {
    PlaygroundCustomizationKind,
    PlaygroundCustomizationScope,
    PlaygroundInstructionScopeInfo,
    PlaygroundSkillInfo,
} from "./PlaygroundWire";

const SETTINGS_TABS: Array<{id: PlaygroundSettingsTab; label: string; icon: IconName}> = [
    {id: "instructions", label: "Instructions", icon: "heroDocumentText"},
    {id: "skills", label: "Skills", icon: "heroBookOpen"},
    {id: "controls", label: "Controls", icon: "keyboardSolid"},
];

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function agentsStarterTemplate(scopeLabel: string): string {
    return `# Instructions (${scopeLabel})

Add conventions, context, and preferences that the assistant should follow.

## Environment & workflow
- Describe key tools, languages, or datasets used here.
- Note any commands for running checks or builds.

## Style & constraints
- Specify preferred output structure, tone, or guardrails.
`;
}

function skillStarterTemplate(name: string, description: string, disableModelInvocation: boolean): string {
    const cleanDesc = description.trim() || "Describe when and how the assistant should use this skill.";
    const lines = [
        "---",
        `name: ${name}`,
        `description: ${JSON.stringify(cleanDesc)}`,
    ];
    if (disableModelInvocation) {
        lines.push("disable-model-invocation: true");
    }
    lines.push(
        "---",
        "",
        `# ${name}`,
        "",
        "## When to use",
        cleanDesc,
        "",
        "## Steps",
        "1. Gather the relevant inputs or files.",
        "2. Perform the analysis or transformation.",
        "3. Present the results clearly.",
        "",
    );
    return lines.join("\n");
}

function formatByteCount(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
}

function scopeSubtitle(scope: PlaygroundCustomizationScope): string {
    if (scope === "workbench") return "Highest priority. Applies only to this workbench folder.";
    if (scope === "session") return "Applies to all chats in this project.";
    return "Lowest priority. Applies across your personal workspace and projects.";
}

function openInBuiltInEditor(ucloudPath: string): void {
    if (!ucloudPath) return;
    window.open(`${Routes.prefix}${Routes.files.preview(ucloudPath)}`, "_blank", "noopener,noreferrer");
}

function openFolderInFiles(ucloudPath: string): void {
    if (!ucloudPath) return;
    window.open(`${Routes.prefix}${Routes.files.path(ucloudPath)}`, "_blank", "noopener,noreferrer");
}

interface EditingFileState {
    scope: PlaygroundCustomizationScope;
    scopeLabel: string;
    kind: PlaygroundCustomizationKind;
    skillName: string;
    filename: string;
    ucloudPath: string;
    originalContent: string;
    draftContent: string;
    isNew: boolean;
}

export function PlaygroundSettingsModal({
    open,
    activeTab,
    onTabChange,
    onClose,
}: {
    open: boolean;
    activeTab: PlaygroundSettingsTab;
    onTabChange: (tab: PlaygroundSettingsTab) => void;
    onClose: () => void;
}): React.ReactNode {
    const store = usePlaygroundStore();
    const client = store.getClient();
    const ready = usePlaygroundSelector(s => s.connection.ready);
    const activeWorkbenchId = usePlaygroundSelector(s => s.activeThread?.workbenchId || s.draftWorkbenchId || "");
    const customization = usePlaygroundSelector(s => s.customization);

    const [loading, setLoading] = useState(false);
    const [creatingSkill, setCreatingSkill] = useState(false);
    const [newSkillScope, setNewSkillScope] = useState<PlaygroundCustomizationScope>("personal");
    const [newSkillName, setNewSkillName] = useState("");
    const [newSkillDesc, setNewSkillDesc] = useState("");
    const [newSkillManualOnly, setNewSkillManualOnly] = useState(false);
    const [newSkillError, setNewSkillError] = useState("");

    const [editing, setEditing] = useState<EditingFileState | null>(null);
    const [saving, setSaving] = useState(false);
    const [editorError, setEditorError] = useState("");

    const refresh = useCallback(async () => {
        if (!ready) return;
        setLoading(true);
        try {
            await store.refreshCustomization(activeWorkbenchId);
        } finally {
            setLoading(false);
        }
    }, [activeWorkbenchId, ready, store]);

    useEffect(() => {
        if (!open) {
            setEditing(null);
            setCreatingSkill(false);
            setEditorError("");
            setNewSkillError("");
            return;
        }
        void refresh();
    }, [open, refresh]);

    const availableScopes = useMemo(() => {
        const list: Array<{scope: PlaygroundCustomizationScope; label: string}> = [];
        for (const inst of customization?.instructions ?? []) {
            if (inst.available) {
                list.push({scope: inst.scope, label: inst.label});
            }
        }
        return list;
    }, [customization]);

    const openInstructionEditor = useCallback(async (info: PlaygroundInstructionScopeInfo) => {
        if (!client || !info.available) return;
        setEditorError("");
        try {
            const res = await client.rpcReadCustomizationFile(info.scope, activeWorkbenchId, "instruction", "");
            const content = res.exists ? res.content : agentsStarterTemplate(info.label);
            setEditing({
                scope: info.scope,
                scopeLabel: info.label,
                kind: "instruction",
                skillName: "",
                filename: res.filename || info.filename || "AGENTS.md",
                ucloudPath: res.ucloudPath || info.ucloudPath,
                originalContent: res.exists ? res.content : "",
                draftContent: content,
                isNew: !res.exists,
            });
        } catch (err) {
            sendFailureNotification(err instanceof Error ? err.message : "Failed to open file");
        }
    }, [activeWorkbenchId, client]);

    const openSkillEditor = useCallback(async (skill: PlaygroundSkillInfo) => {
        if (!client) return;
        setEditorError("");
        setCreatingSkill(false);
        try {
            const res = await client.rpcReadCustomizationFile(skill.scope, activeWorkbenchId, "skill", skill.name);
            setEditing({
                scope: skill.scope,
                scopeLabel: skill.scopeLabel,
                kind: "skill",
                skillName: skill.name,
                filename: "SKILL.md",
                ucloudPath: res.ucloudPath || skill.ucloudPath,
                originalContent: res.content,
                draftContent: res.content,
                isNew: !res.exists,
            });
        } catch (err) {
            sendFailureNotification(err instanceof Error ? err.message : "Failed to open skill");
        }
    }, [activeWorkbenchId, client]);

    const deleteSkill = useCallback(async (skill: PlaygroundSkillInfo) => {
        if (!client) return;
        try {
            await client.rpcDeleteCustomizationFile(skill.scope, activeWorkbenchId, "skill", skill.name);
            setEditing(prev => prev && prev.kind === "skill" && prev.skillName === skill.name ? null : prev);
            await store.refreshCustomization(activeWorkbenchId);
        } catch (err) {
            sendFailureNotification(err instanceof Error ? err.message : "Failed to delete skill");
        }
    }, [activeWorkbenchId, client, store]);

    const openSkillsFolder = useCallback(async () => {
        if (!client) return;
        try {
            const res = await client.rpcEnsureCustomizationSkillsDir(newSkillScope, activeWorkbenchId);
            openFolderInFiles(res.ucloudPath);
        } catch (err) {
            sendFailureNotification(err instanceof Error ? err.message : "Failed to open skills folder");
        }
    }, [activeWorkbenchId, client, newSkillScope]);

    const handleCreateSkill = useCallback(async () => {
        if (!client) return;
        const normalized = newSkillName.trim().toLowerCase();
        if (!SKILL_NAME_RE.test(normalized) || normalized.length > 64) {
            setNewSkillError("Use lowercase letters, numbers, and single hyphens (e.g. summarize-paper).");
            return;
        }
        const desc = newSkillDesc.trim();
        if (!desc) {
            setNewSkillError("Add a short description explaining when the assistant should use this skill.");
            return;
        }
        setNewSkillError("");
        setSaving(true);
        try {
            const content = skillStarterTemplate(normalized, desc, newSkillManualOnly);
            const saved = await client.rpcSaveCustomizationFile(newSkillScope, activeWorkbenchId, "skill", normalized, content);
            const scopeLabel = availableScopes.find(s => s.scope === newSkillScope)?.label ?? newSkillScope;
            setCreatingSkill(false);
            setNewSkillName("");
            setNewSkillDesc("");
            setNewSkillManualOnly(false);
            await store.refreshCustomization(activeWorkbenchId);
            setEditing({
                scope: newSkillScope,
                scopeLabel,
                kind: "skill",
                skillName: normalized,
                filename: "SKILL.md",
                ucloudPath: saved.ucloudPath,
                originalContent: content,
                draftContent: content,
                isNew: false,
            });
        } catch (err) {
            setNewSkillError(err instanceof Error ? err.message : "Failed to create skill");
        } finally {
            setSaving(false);
        }
    }, [activeWorkbenchId, availableScopes, client, newSkillDesc, newSkillManualOnly, newSkillName, newSkillScope, store]);

    useEffect(() => {
        if (!open || !creatingSkill || saving) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Enter" || !playgroundIsPrimaryAltChord(event)) return;
            event.preventDefault();
            event.stopPropagation();
            void handleCreateSkill();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [creatingSkill, handleCreateSkill, open, saving]);

    const handleSaveEditing = useCallback(async (overrideContent?: string) => {
        if (!client || !editing) return false;
        const contentToSave = overrideContent !== undefined ? overrideContent : editing.draftContent;
        setSaving(true);
        setEditorError("");
        try {
            const saved = await client.rpcSaveCustomizationFile(
                editing.scope,
                activeWorkbenchId,
                editing.kind,
                editing.skillName,
                contentToSave,
            );
            setEditing(prev => prev ? {
                ...prev,
                ucloudPath: saved.ucloudPath || prev.ucloudPath,
                originalContent: contentToSave,
                draftContent: contentToSave,
                isNew: false,
            } : null);
            await store.refreshCustomization(activeWorkbenchId);
            return true;
        } catch (err) {
            setEditorError(err instanceof Error ? err.message : "Failed to save file");
            return false;
        } finally {
            setSaving(false);
        }
    }, [activeWorkbenchId, client, editing, store]);

    const isDirty = editing !== null && (editing.isNew || editing.draftContent !== editing.originalContent);
    const activeTabLabel = SETTINGS_TABS.find(t => t.id === activeTab)?.label ?? "Settings";
    const budgetPercent = customization && customization.maxTotalBytes > 0
        ? Math.min(100, Math.round((customization.totalBytes / customization.maxTotalBytes) * 100))
        : 0;

    return <TerminalModal
        open={open}
        onClose={onClose}
        contentLabel="Chat settings"
        width="min(980px, calc(100vw - 24px))"
        height="min(740px, calc(100vh - 36px))"
        maxHeight="calc(100vh - 36px)"
        disableEscape={editing !== null}
        zIndex={102}
    >
        <SettingsShell
            tabs={SETTINGS_TABS.map(tab => ({id: tab.id, label: tab.label, icon: <Icon name={tab.icon} size={15}/>}))}
            activeTab={activeTab}
            onTabChange={id => {
                setEditing(null);
                setEditorError("");
                setCreatingSkill(false);
                onTabChange(id as PlaygroundSettingsTab);
            }}
            title={editing ? (
                <>
                    <IconButton
                        compact
                        icon="heroArrowLeft"
                        tooltip="Back"
                        onClick={() => {
                            setEditing(null);
                            setEditorError("");
                        }}
                    />
                    <Heading.h3>
                        {editing.kind === "skill" ? `/${editing.skillName}` : editing.filename}
                    </Heading.h3>
                </>
            ) : creatingSkill ? (
                <>
                    <IconButton
                        compact
                        icon="heroArrowLeft"
                        tooltip="Back"
                        onClick={() => setCreatingSkill(false)}
                    />
                    <Heading.h3>Create a skill</Heading.h3>
                </>
            ) : (
                <Heading.h3>{activeTabLabel}</Heading.h3>
            )}
            headerActions={<>
                {!editing && !creatingSkill && activeTab !== "controls" ? (
                    <IconButton
                        compact
                        icon="heroArrowPath"
                        tooltip="Refresh"
                        disabled={loading}
                        onClick={() => void refresh()}
                    />
                ) : null}
                <IconButton icon="heroXMark" tooltip="Close" onClick={onClose}/>
            </>}
            editor={editing !== null}
        >
            <div className={PlaygroundSettingsModalClass}>
            {editing ? (
                <div className="editor-subpanel">
                    <div className="editor-meta-bar">
                        <span className="mono-path" title={editing.ucloudPath}><PrettyFilePath path={editing.ucloudPath}/></span>
                        <div className="row-actions">
                            {!editing.isNew && editing.ucloudPath ? (
                                <Button
                                    type="button"
                                    color="ghost"
                                    onClick={() => openInBuiltInEditor(editing.ucloudPath)}
                                >
                                    <Icon name="heroArrowTopRightOnSquare" size={14}/>
                                    <span>Open in Editor</span>
                                </Button>
                            ) : null}
                            <Button
                                type="button"
                                color="primaryMain"
                                textColor="fixedWhite"
                                disabled={saving || !isDirty}
                                onClick={() => void handleSaveEditing()}
                            >
                                {saving ? "Saving..." : "Save"}
                            </Button>
                        </div>
                    </div>
                    {editorError ? <div className="error-text">{editorError}</div> : null}
                    <div className="editor-host">
                        <CodeEditor
                            documentId={editing.ucloudPath || `${editing.scope}-${editing.kind}-${editing.skillName}`}
                            value={editing.draftContent}
                            language="markdown"
                            dirty={isDirty}
                            saving={saving}
                            autoFocus
                            showToolbar
                            onChange={value => {
                                setEditing(prev => prev ? {...prev, draftContent: value} : null);
                                if (editorError) setEditorError("");
                            }}
                            onSave={value => handleSaveEditing(value)}
                        />
                    </div>
                </div>
            ) : creatingSkill ? (
                <KeyboardNavigation
                    navigationSelector={FIELD_NAVIGATION_SELECTOR}
                    horizontalSelector="[data-job-info-field]"
                    style={{display: "flex", flexDirection: "column", gap: 20}}
                >
                    <FieldGroup>
                        <FieldRow
                            title="Location"
                            description={scopeSubtitle(newSkillScope)}
                            required
                            control={
                                <Select
                                    value={newSkillScope}
                                    data-job-info-field="skill-location"
                                    onChange={e => setNewSkillScope(e.target.value as PlaygroundCustomizationScope)}
                                >
                                    {availableScopes.map(opt => (
                                        <option key={opt.scope} value={opt.scope}>{opt.label}</option>
                                    ))}
                                </Select>
                            }
                        />
                        <FieldRow
                            title="Skill name"
                            description={`Invoked as /${newSkillName.trim().toLowerCase() || "skill-name"}`}
                            required
                            control={
                                <Input
                                    type="text"
                                    data-job-info-field="skill-name"
                                    autoFocus
                                    placeholder="e.g. summarize-paper"
                                    value={newSkillName}
                                    onChange={e => {
                                        setNewSkillName(e.target.value);
                                        if (newSkillError) setNewSkillError("");
                                    }}
                                />
                            }
                        />
                        <FieldRow
                            title="Description"
                            description="When should the assistant use this skill?"
                            required
                            control={
                                <Input
                                    type="text"
                                    data-job-info-field="skill-desc"
                                    placeholder="When should the assistant use this skill?"
                                    value={newSkillDesc}
                                    onChange={e => {
                                        setNewSkillDesc(e.target.value);
                                        if (newSkillError) setNewSkillError("");
                                    }}
                                    onKeyDown={e => {
                                        if (e.key === "Enter") {
                                            e.preventDefault();
                                            void handleCreateSkill();
                                        }
                                    }}
                                />
                            }
                        />
                        <FieldRow
                            title="Manual invocation only"
                            description="Hide from automatic selection and run only when invoked with /name"
                            control={
                                <Toggle
                                    checked={newSkillManualOnly}
                                    height={22}
                                    ariaLabel="Manual invocation only"
                                    onChange={prev => setNewSkillManualOnly(!prev)}
                                />
                            }
                        />
                    </FieldGroup>
                    {newSkillError ? <div className="error-text">{newSkillError}</div> : null}
                    <div style={{display: "flex", justifyContent: "flex-end", gap: 8, paddingTop: 16, borderTop: "1px solid var(--borderColor)"}}>
                        <Button type="button" color="secondaryMain" disabled={saving} onClick={() => setCreatingSkill(false)}>Cancel</Button>
                        <Button
                            type="button"
                            color="primaryMain"
                            textColor="fixedWhite"
                            disabled={saving}
                            onClick={() => void handleCreateSkill()}
                        >
                            {saving ? "Creating..." : "Create & edit"}
                            {!saving ? <SubmitShortcut/> : null}
                        </Button>
                    </div>
                </KeyboardNavigation>
            ) : activeTab === "instructions" ? (
                <div className="tab-panel">
                    <div className="tab-intro">
                        <p>
                            Add <code>AGENTS.md</code> files to guide the assistant with project conventions, workflows, and preferences. Files are layered from lowest to highest priority (<code>CLAUDE.md</code> is also supported as a fallback).
                        </p>
                        {customization ? (
                            <div className="budget-row">
                                <div className="budget-meta">
                                    <span>Active instruction budget</span>
                                    <span>{formatByteCount(customization.totalBytes)} / {formatByteCount(customization.maxTotalBytes)}</span>
                                </div>
                                <div className="budget-bar">
                                    <div className="budget-fill" style={{width: `${budgetPercent}%`}}/>
                                </div>
                            </div>
                        ) : null}
                    </div>

                    <div className="scope-list">
                        {(customization?.instructions ?? []).map((inst, index) => (
                            <div
                                key={inst.scope}
                                className="scope-card"
                                data-available={inst.available ? "true" : "false"}
                            >
                                <div className="scope-card-head">
                                    <div className="scope-card-title-row">
                                        <span className="scope-card-title">{inst.label}</span>
                                    </div>
                                    {inst.available ? (
                                        <div className="row-actions">
                                            {inst.exists && inst.ucloudPath ? (
                                                <IconButton
                                                    compact
                                                    icon="heroArrowTopRightOnSquare"
                                                    tooltip="Open in Editor"
                                                    onClick={() => openInBuiltInEditor(inst.ucloudPath)}
                                                />
                                            ) : null}
                                            {inst.exists ? (
                                                <IconButton
                                                    compact
                                                    icon="heroPencilSquare"
                                                    tooltip="Edit"
                                                    onClick={() => void openInstructionEditor(inst)}
                                                />
                                            ) : (
                                                <Button
                                                    type="button"
                                                    color="primaryMain"
                                                    textColor="fixedWhite"
                                                    onClick={() => void openInstructionEditor(inst)}
                                                >
                                                    <Icon name="heroPlus" size={14}/>
                                                    <span>Create AGENTS.md</span>
                                                </Button>
                                            )}
                                        </div>
                                    ) : null}
                                </div>
                                <div className="scope-card-desc">
                                    {inst.available ? scopeSubtitle(inst.scope) : "Attach or select a workbench to add folder-specific instructions."}
                                </div>
                            </div>
                        ))}
                    </div>

                    <Warning variant="tip" mb="0">
                        <span>
                            Nested <code>AGENTS.md</code> or <code>CLAUDE.md</code> files inside workbench subdirectories are loaded automatically when the assistant reads or edits files in those directories.
                        </span>
                    </Warning>
                </div>
            ) : activeTab === "skills" ? (
                <div className="tab-panel">
                    <div className="tab-intro">
                        <p>
                            Skills package reusable workflows and optional helper scripts as <code>SKILL.md</code> folders. The assistant loads matching skills on demand, or you can invoke any skill directly with <code>/&lt;skill-name&gt;</code>.
                        </p>
                    </div>

                    <div className="row-actions" style={{justifyContent: "flex-end"}}>
                        <IconButton
                            compact
                            icon="heroFolderOpen"
                            tooltip={`Open skills folder (${availableScopes.find(s => s.scope === newSkillScope)?.label ?? "Personal workspace"})`}
                            disabled={availableScopes.length === 0}
                            onClick={() => void openSkillsFolder()}
                        />
                        <Button
                            type="button"
                            color="primaryMain"
                            textColor="fixedWhite"
                            disabled={availableScopes.length === 0}
                            onClick={() => {
                                setNewSkillError("");
                                if (availableScopes.length > 0 && !availableScopes.some(s => s.scope === newSkillScope)) {
                                    setNewSkillScope(availableScopes[0].scope);
                                }
                                setCreatingSkill(true);
                            }}
                        >
                            <Icon name="heroPlus" size={14}/>
                            <span>New skill</span>
                        </Button>
                    </div>

                    {(customization?.skills ?? []).length === 0 ? (
                        <div className="skills-empty">
                            <Icon name="heroBookOpen" size={26}/>
                            <div className="skills-empty-title">No skills yet</div>
                            <p>
                                Create a reusable SKILL.md workflow in your personal workspace, project, or workbench folder.
                            </p>
                        </div>
                    ) : (
                        <div className="skill-list">
                            {(customization?.skills ?? []).map(skill => (
                                <div
                                    key={`${skill.scope}:${skill.name}:${skill.ucloudPath}`}
                                    className="skill-card"
                                    data-shadowed={skill.overriddenBy !== "" ? "true" : undefined}
                                >
                                    <div className="skill-card-head">
                                        <div className="skill-card-title-row">
                                            <span className="skill-card-title">/{skill.name}</span>
                                            <span className="scope-card-desc">{skill.scopeLabel}</span>
                                        </div>
                                        <div className="row-actions">
                                            {skill.dirUcloudPath ? (
                                                <IconButton
                                                    compact
                                                    icon="heroFolderOpen"
                                                    tooltip="Open skill folder"
                                                    onClick={() => openFolderInFiles(skill.dirUcloudPath)}
                                                />
                                            ) : null}
                                            {skill.ucloudPath ? (
                                                <IconButton
                                                    compact
                                                    icon="heroArrowTopRightOnSquare"
                                                    tooltip="Open in Editor"
                                                    onClick={() => openInBuiltInEditor(skill.ucloudPath)}
                                                />
                                            ) : null}
                                            <IconButton
                                                compact
                                                icon="heroPencilSquare"
                                                tooltip="Edit"
                                                onClick={() => void openSkillEditor(skill)}
                                            />
                                            <ConfirmationButton
                                                icon="heroTrash"
                                                color="errorMain"
                                                height={32}
                                                width={28}
                                                onAction={() => deleteSkill(skill)}
                                            />
                                        </div>
                                    </div>
                                    <div className="skill-card-desc">{skill.description}</div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            ) : (
                <div className="controls-tab-wrap">
                    <PlaygroundControlsPanel/>
                </div>
            )}
            </div>
        </SettingsShell>
    </TerminalModal>;
}

const PlaygroundSettingsModalClass = injectStyle("playground-settings-modal", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        font-family: var(--sansSerif);
        color: var(--textPrimary);
    }

    ${k} .tab-panel {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-height: 0;
    }
    ${k} .tab-intro {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    ${k} .tab-intro p {
        margin: 0;
        font-size: 13px;
        line-height: 1.5;
        color: var(--textSecondary);
    }
    ${k} code {
        font-family: var(--monospace);
        font-size: 12px;
        padding: 1px 4px;
        border-radius: 4px;
        background: color-mix(in srgb, var(--textPrimary) 8%, transparent);
        color: var(--textPrimary);
    }

    ${k} .budget-row {
        display: flex;
        flex-direction: column;
        gap: 5px;
    }
    ${k} .budget-meta {
        display: flex;
        justify-content: space-between;
        font-size: 12px;
        color: var(--textSecondary);
    }
    ${k} .budget-bar {
        height: 4px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--textPrimary) 10%, transparent);
        overflow: hidden;
    }
    ${k} .budget-fill {
        height: 100%;
        border-radius: 999px;
        background: var(--linkColor);
        transition: width 160ms ease;
    }

    ${k} .scope-list,
    ${k} .skill-list {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    ${k} .scope-card,
    ${k} .skill-card {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 12px 14px;
        border-radius: 6px;
        border: 1px solid var(--borderColor);
        background: var(--backgroundDefault);
    }
    ${k} .scope-card[data-available="false"],
    ${k} .skill-card[data-shadowed="true"] {
        opacity: 0.72;
    }
    ${k} .scope-card-head,
    ${k} .skill-card-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        flex-wrap: wrap;
    }
    ${k} .scope-card-title-row,
    ${k} .skill-card-title-row {
        display: flex;
        align-items: baseline;
        gap: 7px;
        flex-wrap: wrap;
        min-width: 0;
    }
    
    ${k} .scope-card-title {
        font-size: 13.5px;
        font-weight: 600;
    }
    ${k} .skill-card-title {
        font-family: var(--monospace);
        font-size: 13.5px;
        font-weight: 600;
    }
    ${k} .scope-card-desc,
    ${k} .skill-card-desc {
        font-size: 12.5px;
        line-height: 1.45;
        color: var(--textSecondary);
    }
    ${k} .mono-path {
        font-family: var(--monospace);
        font-size: 11.5px;
        color: var(--textSecondary);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        min-width: 0;
    }
    ${k} .row-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
    }
    ${k} .skill-card [data-tag="confirm-button"] {
        min-width: 28px;
    }

    ${k} .skills-empty {
        display: flex;
        flex-direction: column;
        align-items: center;
        text-align: center;
        gap: 8px;
        padding: 36px 20px;
        border-radius: 6px;
        border: 1px dashed var(--borderColor);
        color: var(--textSecondary);
    }
    ${k} .skills-empty-title {
        font-size: 14px;
        font-weight: 600;
        color: var(--textPrimary);
    }
    ${k} .skills-empty p {
        margin: 0;
        max-width: 380px;
        font-size: 12.5px;
        line-height: 1.45;
    }

    ${k} .error-text {
        font-size: 12px;
        color: var(--errorColor, #dc2626);
    }

    ${k} .editor-subpanel {
        display: flex;
        flex-direction: column;
        flex: 1 1 auto;
        min-height: 0;
        gap: 10px;
    }
    ${k} .editor-meta-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
    }
    ${k} .editor-host {
        flex: 1 1 auto;
        min-height: 0;
        border: 1px solid var(--borderColor);
        border-radius: 6px;
        overflow: hidden;
        display: flex;
        flex-direction: column;
    }

    ${k} .controls-tab-wrap {
        flex: 1 1 auto;
        min-height: 0;
        display: flex;
        flex-direction: column;
    }
`);
