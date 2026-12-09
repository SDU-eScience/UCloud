import * as React from "react";
import {ProductV2Compute} from "@/Accounting";
import {FIELD_NAVIGATION_SELECTOR, isModalOpen, KeyboardNavigation} from "@/Applications/KeyboardNavigation";
import {ProductSelector} from "@/Products/Selector";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {errorMessageOrDefault} from "@/UtilityFunctions";
import {Button, Flex, Input, Text, TextArea} from "@/ui-components";
import {playgroundIsEditableElement, playgroundIsPrimaryAltChord, usePlaygroundKeyboard, usePlaygroundShortcutAction} from "./PlaygroundKeyboard";
import {PlaygroundClient, PlaygroundPendingApproval, PlaygroundWorkbench, PlaygroundWorkspaceStatus} from "./PlaygroundProtocol";
import {createWorkbenchJob, loadWorkbenchMachineOptions, openWorkspaceFolderPicker, pickMachineForWorkbench, workbenchFolderLabel} from "./WorkbenchApi";
import {
    DockChoice,
    DockChoiceList,
    DockConfirmList,
    DockFooter,
    DockHeader,
    DockHint,
    DockTabs,
    dockChoicesKeyDown,
    FolderPickerChip,
    handleDockTabsAndConfirmKeyDown,
    PlaygroundPromptDockClass,
    useDockFocus,
} from "./PlaygroundPromptDock";

type WorkbenchFlowStepId = "name" | "folder" | "internet" | "initScript" | "machine" | "hours";

interface WorkbenchFlowStep {
    id: WorkbenchFlowStepId;
    header: string;
    prompt: string;
}

export function WorkbenchCreationFlow({
    client,
    approval,
    workspace,
    workbench,
    startBlank = false,
    onLaunch,
    onSaved,
    onDismiss,
    dismissLabel = "Decline",
    onBackToMain,
}: {
    client: PlaygroundClient | null;
    approval: PlaygroundPendingApproval;
    workspace: PlaygroundWorkspaceStatus;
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
    const machineCardRef = React.useRef<HTMLDivElement | null>(null);

    const threadId = approval.threadId;
    const providerId = workspace.providerId;
    const title = approval.title || "Create a workbench?";
    const initialFolder = workbench?.folderPath ?? "";
    const suggestedName = approval.suggestedName;
    const suggestedFolderName = approval.suggestedFolderName;
    const suggestedInitScript = approval.suggestedInitScript;
    const minCpu = Math.max(1, workbench?.minCpu || approval.minCpu || 1);
    const minMemoryGb = Math.max(1, workbench?.minMemoryGb || approval.minMemoryGb || 2);
    const allowExposePorts = Boolean(workbench?.allowExposePorts);

    const [loading, setLoading] = React.useState(true);
    const [submitting, setSubmitting] = React.useState(false);
    const [error, setError] = React.useState("");
    const [cursorIdx, setCursorIdx] = React.useState(0);
    const [activeStepIdx, setActiveStepIdx] = React.useState(0);
    const [editingCustom, setEditingCustom] = React.useState(startBlank);
    const [terminalVersion, setTerminalVersion] = React.useState("");
    const [workbenchName, setWorkbenchName] = React.useState(workbench?.name ?? suggestedName);
    const [workspaceFolder, setWorkspaceFolder] = React.useState(initialFolder);
    const [internetAccess, setInternetAccess] = React.useState<"" | "enabled" | "disabled">(workbench ? workbench.internetAccess : "");
    const [initScript, setInitScript] = React.useState(suggestedInitScript);
    const [initScriptLoading, setInitScriptLoading] = React.useState(!!workbench && !!client && !suggestedInitScript);
    const [machines, setMachines] = React.useState<ProductV2Compute[]>([]);
    const [support, setSupport] = React.useState<ResolvedSupport[]>([]);
    const [machineOverride, setMachineOverride] = React.useState<ProductV2Compute | null>(null);
    const [hours, setHours] = React.useState(startBlank ? 0 : Math.max(1, workbench?.timeAllocationHours || Math.round((approval.suggestedDurationMinutes || 60) / 60)));

    const automaticMachine = React.useMemo(
        () => pickMachineForWorkbench(machines, minCpu, minMemoryGb),
        [machines, minCpu, minMemoryGb],
    );
    const selectedMachine = React.useMemo(() => {
        if (machineOverride && machines.some(m =>
            m.name === machineOverride.name &&
            m.category.name === machineOverride.category.name &&
            m.category.provider === machineOverride.category.provider,
        )) {
            return machineOverride;
        }
        return startBlank ? null : automaticMachine;
    }, [machineOverride, machines, automaticMachine, startBlank]);

    React.useEffect(() => {
        if (!client || !workbench || suggestedInitScript) return;
        let cancelled = false;
        void client.rpcGetWorkbenchInitScript(workbench.id).then(script => {
            if (!cancelled) setInitScript(script);
        }).catch(() => {}).finally(() => {
            if (!cancelled) setInitScriptLoading(false);
        });
        return () => { cancelled = true; };
    }, [client, workbench?.id, suggestedInitScript]);

    React.useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setLoading(true);
            setError("");
            try {
                const options = await loadWorkbenchMachineOptions(providerId);
                if (cancelled) return;
                setMachines(options.machines);
                setSupport(options.support);
                setTerminalVersion(options.terminalVersion);
                if (initialFolder) {
                    setWorkspaceFolder(initialFolder);
                } else if (!startBlank && client && threadId) {
                    try {
                        const suggestedPath = await client.rpcSuggestWorkspaceFolder(
                            threadId,
                            suggestedFolderName || workbench?.name || suggestedName,
                        );
                        if (!cancelled && suggestedPath) setWorkspaceFolder(suggestedPath);
                    } catch {
                    }
                }
            } catch (err) {
                if (!cancelled) setError(errorMessageOrDefault(err, "Failed to load available workbench options."));
            } finally {
                if (!cancelled) setLoading(false);
            }
        };
        void load();
        return () => { cancelled = true; };
    }, [client, threadId, providerId, initialFolder, startBlank, suggestedFolderName, suggestedName, workbench?.id, workbench?.name]);

    const editingRunningJob = Boolean(
        workbench && workbench.jobId && workbench.jobState === "RUNNING" && workspaceFolder === workbench.folderPath,
    );

    const steps: WorkbenchFlowStep[] = [
        {id: "name", header: "Name", prompt: "What should the workbench be called?"},
        {id: "folder", header: "Folder", prompt: "Which folder should the agent work in?"},
        {id: "internet", header: "Internet", prompt: "Should the workbench have outbound internet access?"},
        ...(workbench ? [{id: "initScript" as const, header: "Init script", prompt: "Initialization script"}] : []),
        ...(!editingRunningJob ? [
            {id: "machine" as const, header: "Machine", prompt: "Which machine type should the workbench use?"},
            {id: "hours" as const, header: "Hours", prompt: "How long should the workbench run?"},
        ] : []),
    ];
    const totalTabs = steps.length + 1;
    const clampedStepIdx = Math.min(activeStepIdx, steps.length);
    const isConfirmStep = clampedStepIdx >= steps.length;
    const activeStep = isConfirmStep ? undefined : steps[clampedStepIdx];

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
            case "name": return workbenchName.trim() || workbenchFolderLabel(workspaceFolder);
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

    const focusDock = useDockFocus(dockRef);
    const focusStep = (stepIdx: number) => {
        window.requestAnimationFrame(() => {
            if (steps[stepIdx]?.id === "machine" && machineCardRef.current) {
                machineCardRef.current.querySelector<HTMLElement>("[data-job-info-field], [data-navigation-field]")?.focus();
                return;
            }
            dockRef.current?.focus({preventScroll: true});
        });
    };

    const goToStep = (nextIdx: number) => {
        setActiveStepIdx(nextIdx);
        setCursorIdx(0);
        setEditingCustom(false);
        focusStep(nextIdx);
    };
    const advanceStep = (fromIdx: number) => goToStep(Math.min(steps.length, fromIdx + 1));
    const switchStepTab = (nextIdx: number) => goToStep(((nextIdx % totalTabs) + totalTabs) % totalTabs);

    React.useEffect(() => {
        if (!startBlank) focusDock();
    }, [focusDock, startBlank]);

    usePlaygroundShortcutAction("focusComposer", focusDock);

    const openFolderPicker = React.useCallback(
        () => openWorkspaceFolderPicker(providerId, setWorkspaceFolder, focusDock),
        [focusDock, providerId],
    );

    const saveWorkbench = async (): Promise<{id: string; initScriptPath: string; jobId: string} | null> => {
        if (!client) { setError("Workbenches are only available while connected to the inference service."); return null; }
        if (internetAccess !== "enabled" && internetAccess !== "disabled") { setError("Choose whether internet access should be enabled or disabled."); return null; }
        const saved = await client.rpcSaveWorkbench({
            id: workbench?.id ?? "",
            threadId,
            name: workbenchName || workbenchFolderLabel(workspaceFolder),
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
        if (!workspaceFolder) { setError("Choose the folder the agent should work in."); return; }
        if (internetAccess !== "enabled" && internetAccess !== "disabled") { setError("Choose whether internet access should be enabled or disabled."); return; }
        const shouldLaunch = launch && !editingRunningJob;
        if (shouldLaunch) {
            if (!selectedMachine) { setError("Select a machine type to start the workbench."); return; }
            if (!(workbench?.appVersion || terminalVersion)) { setError("The Terminal Ubuntu application was not found in the application catalog."); return; }
        }
        setSubmitting(true);
        setError("");
        try {
            const savedWorkbench = await saveWorkbench();
            if (!savedWorkbench) return;
            if (!shouldLaunch) {
                onSaved?.();
                return;
            }
            const createdId = await createWorkbenchJob({
                name: workbenchName || `Workbench: ${workbenchFolderLabel(workspaceFolder)}`,
                folderPath: workspaceFolder,
                appVersion: workbench?.appVersion || terminalVersion,
                machine: selectedMachine!,
                hours,
                blockInternet: internetAccess !== "enabled",
                initScriptPath: savedWorkbench.jobId !== "" ? savedWorkbench.initScriptPath : "",
            });
            onLaunch(createdId, workspaceFolder, savedWorkbench.id);
        } catch (err) {
            setError(errorMessageOrDefault(err, shouldLaunch ? "Failed to start the workbench." : "Failed to save the workbench."));
        } finally {
            setSubmitting(false);
        }
    }, [client, editingRunningJob, hours, initScript, initScriptLoading, internetAccess, loading, minCpu, minMemoryGb, onLaunch, onSaved, providerId, selectedMachine, submitting, terminalVersion, threadId, workbench?.appVersion, workbench?.id, workbenchName, workspaceFolder]);

    const primaryLabel = editingRunningJob
        ? (submitting ? "Saving…" : "Save changes")
        : workbench ? (submitting ? "Starting…" : "Save and start") : (submitting ? "Creating…" : "Create workbench");

    let choices: DockChoice[] = [];
    let customChoice: DockChoice | undefined;

    if (activeStep) {
        switch (activeStep.id) {
            case "name": {
                const suggested = workbench?.name ?? suggestedName;
                if (suggested) {
                    choices.push({key: "suggested", label: suggested, description: "Suggested name", selected: workbenchName === suggested, onSelect: () => { setWorkbenchName(suggested); advanceStep(clampedStepIdx); }});
                }
                const folderName = workbenchFolderLabel(workspaceFolder, "");
                if (folderName && folderName !== suggested) {
                    choices.push({key: "folder-name", label: folderName, description: "Use the folder name", selected: workbenchName === folderName, onSelect: () => { setWorkbenchName(folderName); advanceStep(clampedStepIdx); }});
                }
                const isCustomName = workbenchName.trim() !== "" && !choices.some(c => c.selected);
                customChoice = {
                    key: "custom",
                    label: isCustomName ? workbenchName : "Type your own name",
                    description: isCustomName ? "Custom name" : undefined,
                    selected: isCustomName,
                    isCustom: true,
                    onSelect: () => { setEditingCustom(true); window.requestAnimationFrame(() => customInputRef.current?.focus()); },
                };
                break;
            }
            case "folder":
                if (workspaceFolder) choices.push({key: "current", label: "Use this folder", description: workspaceFolder, selected: true, onSelect: () => advanceStep(clampedStepIdx)});
                choices.push({key: "browse", label: workspaceFolder ? "Browse for a different folder…" : "Choose folder…", onSelect: openFolderPicker});
                break;
            case "internet":
                choices = [
                    {key: "enabled", label: "Enabled", description: "Allow outbound internet access", selected: internetAccess === "enabled", onSelect: () => { setInternetAccess("enabled"); advanceStep(clampedStepIdx); }},
                    {key: "disabled", label: "Disabled", description: "Block outbound internet access", selected: internetAccess === "disabled", onSelect: () => { setInternetAccess("disabled"); advanceStep(clampedStepIdx); }},
                ];
                break;
            case "initScript":
                choices = [{key: "continue", label: "Continue", onSelect: () => advanceStep(clampedStepIdx)}];
                break;
            case "machine":
                choices = [
                    {key: "continue", label: "Continue", disabled: selectedMachine === null, onSelect: () => advanceStep(clampedStepIdx)},
                    {key: "back", label: "Back", onSelect: () => switchStepTab(clampedStepIdx - 1)},
                ];
                break;
            case "hours": {
                choices = [1, 2, 4, 8].map(h => ({
                    key: `hours-${h}`,
                    label: `Run for ${h} hour${h === 1 ? "" : "s"}`,
                    selected: hours === h,
                    onSelect: () => { setHours(h); advanceStep(clampedStepIdx); },
                }));
                const isCustomHours = hours > 0 && ![1, 2, 4, 8].includes(hours);
                customChoice = {
                    key: "custom",
                    label: isCustomHours ? `Run for ${hours} hours` : "Type your own duration",
                    selected: isCustomHours,
                    isCustom: true,
                    onSelect: () => { setEditingCustom(true); window.requestAnimationFrame(() => customInputRef.current?.focus()); },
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
            if (!value) { setEditingCustom(false); focusDock(); return; }
            setWorkbenchName(value);
        } else if (activeStep.id === "hours") {
            const parsed = Number(value.replace(/[^0-9]/g, "")) || 0;
            if (parsed < 1) return;
            setHours(parsed);
        }
        setEditingCustom(false);
        advanceStep(clampedStepIdx);
    };

    const clampedCursor = choices.length > 0 ? Math.max(0, Math.min(choices.length - 1, cursorIdx)) : 0;
    const keyDownRef = React.useRef<(ev: KeyboardEvent) => void>(() => {});
    keyDownRef.current = (ev: KeyboardEvent) => {
        if (submitting || isModalOpen()) return;
        const target = ev.target instanceof HTMLElement ? ev.target : null;
        if (target?.closest("[data-workbench-machine-card]")) {
            if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && !ev.shiftKey && /^[1-9]$/.test(ev.key)) {
                const pickIdx = Number(ev.key) - 1;
                if (pickIdx >= 0 && pickIdx < choices.length && !choices[pickIdx].disabled) {
                    ev.preventDefault();
                    setCursorIdx(pickIdx);
                    choices[pickIdx].onSelect();
                }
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
            ev.preventDefault();
            if (editingCustom) { setEditingCustom(false); focusDock(); return; }
            onDismiss();
            return;
        }
        if (playgroundIsEditableElement(ev.target)) return;
        if (handleDockTabsAndConfirmKeyDown(ev, {
            totalTabs,
            activeIdx: clampedStepIdx,
            stepCount: steps.length,
            isConfirmStep,
            onSwitchTab: switchStepTab,
            onConfirmEnter: () => { if (allRequiredAnswered) void submit(!editingRunningJob); },
        })) return;
        dockChoicesKeyDown(ev, choices, clampedCursor, setCursorIdx);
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
        <DockHeader icon="heroBriefcase" title={title}>
            {onBackToMain ? <Button type="button" color="secondaryMain" height="26px" onClick={onBackToMain}>Back to main chat</Button> : null}
        </DockHeader>

        <DockTabs
            tabs={steps.map(step => ({key: step.id, label: step.header, answered: stepAnswered(step.id)}))}
            activeIdx={clampedStepIdx}
            onSelect={switchStepTab}
        />

        <div className="dock-body">
            {loading ? (
                <Flex alignItems="center" gap="8px">
                    <UcxSpinner size={16}/>
                    <Text color="textSecondary" fontSize={13}>Loading workbench options…</Text>
                </Flex>
            ) : isConfirmStep ? (
                <DockConfirmList
                    subtext="Review the workbench before starting. Click any row or press its number to edit."
                    rows={steps.map(step => ({
                        key: step.id,
                        question: step.header,
                        answer: <span className="dock-confirm-answer">{stepValue(step.id) || "Not set"}</span>,
                    }))}
                    onSelect={switchStepTab}
                />
            ) : activeStep ? (
                <>
                    <p className="dock-prompt-text">{activeStep.prompt}</p>
                    {activeStep.id === "folder" && workspaceFolder ? (
                        <div><FolderPickerChip path={workspaceFolder} onRemove={() => setWorkspaceFolder("")}/></div>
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
                                {machines.length === 0 ? <Text fontSize={13} color="textSecondary">No container machine types available in this project.</Text> : null}
                            </KeyboardNavigation>
                        </div>
                    ) : null}

                    <DockChoiceList
                        choices={choices}
                        cursorIdx={cursorIdx}
                        setCursorIdx={setCursorIdx}
                        multiSelect={false}
                        customInput={editingCustom ? (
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
                    />
                </>
            ) : null}
            {error ? <Text fontSize={12.5} color="errorMain">{error}</Text> : null}
        </div>

        <DockFooter
            hints={<>
                {isConfirmStep ? (
                    <>
                        <DockHint keys="Enter" label="Start"/>
                        <DockHint keys="← → h l" label="Edit"/>
                    </>
                ) : choices.length > 0 ? (
                    activeStep?.id === "machine" ? <DockHint keys="↑ ↓ ← →" label="Navigate machine card"/> : (
                        <>
                            <DockHint keys="↑ ↓ j k" label="Navigate"/>
                            <DockHint keys="Enter" label="Select"/>
                        </>
                    )
                ) : null}
                <DockHint keys="← → h l" label="Switch tab"/>
                <DockHint keys="Esc" label={dismissLabel}/>
            </>}
            busy={submitting}
            dismissLabel={dismissLabel}
            onDismiss={onDismiss}
            primaryDisabled={!canSubmit}
            onPrimary={() => void submit(!editingRunningJob)}
            primaryLabel={primaryLabel}
            secondary={workbench && !editingRunningJob ? {label: "Save only", disabled: !canSubmit, onClick: () => void submit(false)} : undefined}
        />
    </div>;
}
