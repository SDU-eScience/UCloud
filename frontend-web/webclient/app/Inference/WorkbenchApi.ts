import * as React from "react";
import * as AppStore from "@/Applications/AppStoreApi";
import {browseWalletsV2, ProductV2Compute} from "@/Accounting";
import {resolveJobWebSessionUrl} from "@/Applications/Jobs/WebAuth";
import {callAPI} from "@/Authentication/DataHook";
import {dialogStore} from "@/Dialog/DialogStore";
import FileBrowse, {FakeFileName} from "@/Files/FileBrowse";
import {sendFailureNotification} from "@/Notifications";
import {accounting, BulkResponse, compute, FindByStringId} from "@/UCloud";
import JobsApi from "@/UCloud/JobsApi";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import {UFile} from "@/UCloud/UFile";
import {Selection} from "@/ui-components/ResourceBrowser";
import {fileSelectorModalStyle} from "@/Utilities/ModalUtilities";
import {bulkRequestOf, errorMessageOrDefault, formatTimeLeft} from "@/UtilityFunctions";
import {PlaygroundClient, PlaygroundWorkbench, PlaygroundWorkspaceStatus} from "./PlaygroundProtocol";

export async function openJobInterface(jobId: string, target: string, path?: string): Promise<void> {
    if (!jobId || !target) return;
    const popup = window.open("", "_blank");
    if (popup) popup.opener = null;
    try {
        const url = await resolveJobWebSessionUrl(jobId, target, path ?? "", 0);
        if (popup) popup.location.href = url;
        else window.open(url, "_blank", "noopener,noreferrer");
    } catch (err) {
        if (popup) popup.close();
        sendFailureNotification(errorMessageOrDefault(err, `Could not open interface ${target}.`));
    }
}

export function formatRemainingTime(seconds: number): string {
    return formatTimeLeft(seconds * 1000);
}

export function workbenchRemainingSeconds(wb: PlaygroundWorkbench | undefined, liveWorkspace: PlaygroundWorkspaceStatus, nowMs: number): number {
    if (!wb) return 0;
    if (liveWorkspace.workbenchId === wb.id && liveWorkspace.state === "RUNNING" && liveWorkspace.timeRemainingSeconds > 0) {
        return liveWorkspace.timeRemainingSeconds;
    }
    if (wb.jobState === "RUNNING" && wb.jobExpiresAtMs > nowMs) {
        return Math.max(0, Math.ceil((wb.jobExpiresAtMs - nowMs) / 1000));
    }
    return 0;
}

export function workbenchFolderLabel(folderPath: string, fallback = "workbench"): string {
    return folderPath.split("/").filter(Boolean).pop() || fallback;
}

export function formatPortLabel(name: string, port: number, fallback = "port"): string {
    return name || (port > 0 ? `port-${port}` : fallback);
}

export async function extendWorkbenchJob(jobId: string, hours: number, client: PlaygroundClient | null, threadId: string): Promise<void> {
    await callAPI(JobsApi.extend(bulkRequestOf({
        jobId,
        requestedTime: {hours, minutes: 0, seconds: 0},
    })));
    client?.refreshWorkspace(threadId);
}

export function openWorkspaceFolderPicker(providerId: string, onSelect: (path: string) => void, onClose?: () => void): void {
    const selection: Selection<UFile> = {
        text: "Select",
        show: (file: UFile): boolean | string => {
            if (file.id.endsWith(FakeFileName)) return false;
            if (file.status.type !== "DIRECTORY") return "Only folders can be mounted";
            if (providerId && file.specification.product.provider !== providerId) {
                return "Folder must be on the same provider as this workspace";
            }
            return true;
        },
        onClick: file => {
            onSelect(file.id);
            dialogStore.success();
        },
    };
    dialogStore.addDialog(
        React.createElement(FileBrowse, {
            opts: {
                initialPath: "",
                additionalFilters: providerId ? {filterProvider: providerId} : undefined,
                isModal: true,
                managesLocalProject: true,
                selection,
            },
        }),
        () => onClose?.(),
        true,
        {...fileSelectorModalStyle, overlay: {...fileSelectorModalStyle.overlay, zIndex: 1000}},
    );
}

export function pickMachineForWorkbench(machines: ProductV2Compute[], minCpu: number, minMemoryGb: number): ProductV2Compute | null {
    if (machines.length === 0) return null;
    const cpu = Math.max(0, minCpu);
    const memory = Math.max(0, minMemoryGb);
    const qualifying = machines.filter(p => (p.cpu ?? 0) >= cpu && (p.memoryInGigs ?? 0) >= memory);
    if (qualifying.length > 0) {
        const cpuOnly = qualifying.filter(p => (p.gpu ?? 0) === 0);
        const pool = cpuOnly.length > 0 ? cpuOnly : qualifying;
        return [...pool].sort((a, b) => ((a.cpu ?? 0) - (b.cpu ?? 0)) || ((a.memoryInGigs ?? 0) - (b.memoryInGigs ?? 0)))[0] ?? null;
    }
    const cpuOnly = machines.filter(p => (p.gpu ?? 0) === 0);
    const pool = cpuOnly.length > 0 ? cpuOnly : machines;
    const score = (p: ProductV2Compute): number => Math.min(cpu > 0 ? (p.cpu ?? 0) / cpu : 1, memory > 0 ? (p.memoryInGigs ?? 0) / memory : 1);
    return [...pool].sort((a, b) =>
        (score(b) - score(a)) || ((a.cpu ?? 0) - (b.cpu ?? 0)) || ((a.memoryInGigs ?? 0) - (b.memoryInGigs ?? 0))
    )[0] ?? null;
}

export async function loadWorkbenchMachineOptions(providerId: string): Promise<{
    machines: ProductV2Compute[];
    support: ResolvedSupport[];
    terminalVersion: string;
}> {
    const [walletsResp, productsResp, supportResp, appGroup] = await Promise.all([
        callAPI(browseWalletsV2({itemsPerPage: 250})).catch(() => null),
        callAPI(accounting.products.browse({filterUsable: true, filterProductType: "COMPUTE", itemsPerPage: 250})).catch(() => null),
        providerId ? callAPI(compute.jobs.retrieveProducts({providers: providerId})).catch(() => null) : Promise.resolve(null),
        callAPI(AppStore.findGroupByApplication({
            appName: "terminal-ubuntu",
            flags: {includeApplications: true, includeVersions: true},
        })).catch(() => null),
    ]);

    const supportItems: ResolvedSupport[] = [];
    const dockerSupportByKey = new Map<string, boolean>();
    for (const provider of Object.keys(supportResp?.productsByProvider ?? {})) {
        for (const item of (supportResp?.productsByProvider?.[provider] ?? []) as any[]) {
            supportItems.push(item as unknown as ResolvedSupport);
            dockerSupportByKey.set(
                `${item.product?.category?.provider}:${item.product?.category?.name}:${item.product?.name}`,
                item.support?.docker?.enabled === true,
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
    const apps = appGroup?.status?.applications ?? [];
    const terminalApp = apps.find(app => app.metadata.name === "terminal-ubuntu") ?? apps[apps.length - 1];
    return {
        machines,
        support: supportItems,
        terminalVersion: terminalApp?.versions?.[0] || terminalApp?.metadata.version || "",
    };
}

export async function createWorkbenchJob(request: {
    name: string;
    folderPath: string;
    appVersion: string;
    machine: ProductV2Compute;
    hours: number;
    blockInternet: boolean;
    initScriptPath: string;
}): Promise<string> {
    const parameters: Record<string, compute.AppParameterValue> = {};
    if (request.blockInternet) parameters.ucBlockInternet = {type: "boolean", value: true};
    if (request.initScriptPath) {
        parameters.initScript = {type: "file", path: request.initScriptPath, readOnly: true};
        parameters.ucCacheInitScript = {type: "boolean", value: true};
    }
    const response = await callAPI<BulkResponse<FindByStringId | null>>(
        JobsApi.create(bulkRequestOf({
            name: request.name,
            application: {name: "terminal-ubuntu", version: request.appVersion},
            product: {
                id: request.machine.name,
                provider: request.machine.category.provider,
                category: request.machine.category.name,
            },
            parameters,
            resources: [{type: "file", path: request.folderPath, readOnly: false}],
            replicas: 1,
            allowDuplicateJob: true,
            timeAllocation: {hours: Math.max(1, request.hours), minutes: 0, seconds: 0},
        })),
    );
    const jobId = response.responses?.[0]?.id;
    if (!jobId) throw new Error("UCloud did not return a created job ID.");
    return jobId;
}

export async function launchWorkbenchJob(
    workbench: PlaygroundWorkbench,
    options?: {forceInitScript?: boolean},
): Promise<{jobId: string; folderPath: string}> {
    if (!workbench.folderPath) throw new Error("The workbench has no working folder.");
    const {machines, terminalVersion} = await loadWorkbenchMachineOptions(workbench.providerId);
    const selectedMachine = pickMachineForWorkbench(machines, workbench.minCpu, workbench.minMemoryGb);
    if (!selectedMachine) throw new Error("No container machine types are available in this project.");
    const appVersion = workbench.appVersion || terminalVersion;
    if (!appVersion) throw new Error("The Terminal Ubuntu application was not found in the application catalog.");
    const includeInitScript = options?.forceInitScript ?? !!workbench.jobId;
    const jobId = await createWorkbenchJob({
        name: workbench.name || "Workbench",
        folderPath: workbench.folderPath,
        appVersion,
        machine: selectedMachine,
        hours: workbench.timeAllocationHours,
        blockInternet: workbench.internetAccess !== "enabled",
        initScriptPath: includeInitScript ? workbench.initScriptPath : "",
    });
    return {jobId, folderPath: workbench.folderPath};
}

export async function prepareWorkbenchForThread(
    workspace: PlaygroundWorkspaceStatus,
    workbenches: PlaygroundWorkbench[],
    client: PlaygroundClient | null,
    threadId: string,
): Promise<boolean> {
    if (!client || !workspace.workbenchId) return true;
    if (workspace.attached && (workspace.state === "RUNNING" || workspace.state === "IN_QUEUE")) return true;
    if (workspace.state === "FAILURE") return true;
    const workbench = workbenches.find(item => item.id === workspace.workbenchId);
    if (!workbench) return true;
    try {
        const launched = await launchWorkbenchJob(workbench);
        client.attachWorkspace(threadId, launched.jobId, launched.folderPath, workbench.id, false);
        return true;
    } catch (err) {
        sendFailureNotification(errorMessageOrDefault(err, "Could not start the workbench."));
        return false;
    }
}
