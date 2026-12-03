import * as React from "react";
import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import * as Heading from "@/ui-components/Heading";
import {Box, Button, Card, Divider, Flex, Icon, Input, Link} from "@/ui-components";
import {classConcat, injectStyle} from "@/Unstyled";
import {dateToString} from "@/Utilities/DateUtilities";
import {copyToClipboard, displayErrorMessageOrDefault, doNothing, shortUUID} from "@/UtilityFunctions";
import {bulkRequestOf} from "@/UtilityFunctions";
import {callAPI, useCloudCommand} from "@/Authentication/DataHook";
import {
    api as JobsApi,
    ComputeSupport,
    InteractiveSession,
    Job,
    JobState,
    JobStatus,
    JobUpdate,
} from "@/UCloud/JobsApi";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import {ProviderTitle} from "@/Providers/ProviderTitle";
import TabbedCard, {TabbedCardTab} from "@/ui-components/TabbedCard";
import {addStandardDialog} from "@/UtilityComponents";
import {SafeLogo} from "@/Applications/AppToolLogo";
import {RichSelect} from "@/ui-components/RichSelect";
import {JobFolders} from "./VirtualMachineFolders";
import {BulkResponse, compute} from "@/UCloud";
import {format} from "date-fns";
import * as JobViz from "@/Applications/Jobs/JobViz";
import {useJobVizProperties} from "@/Applications/Jobs/JobViz/StreamProcessor";
import {largeModalStyle} from "@/Utilities/ModalUtilities";
import {PublicLinkBrowse} from "@/Applications/PublicLinks/PublicLinkBrowse";
import {PrivateNetworkBrowse} from "@/Applications/PrivateNetwork/PrivateNetworkBrowse";
import {NetworkIPBrowse} from "@/Applications/NetworkIP/NetworkIPBrowse";
import {VirtualMachineRestartReminder} from "./VirtualMachineRestartReminder";
import {IconButton} from "@/ui-components/IconButton";
import {HeroHeaderCard, HeroHeaderGrid, HeroMetric} from "@/Applications/Jobs/HeroHeader";
import {PrimarySplitDropdownTrigger, VmActionItem, VmActionRow, VmActionSplitButton} from "@/Applications/Jobs/VmActionSplitButton";
import PublicLinkApi, {PublicLink} from "@/UCloud/PublicLinkApi";
import PrivateNetworkApi, {PrivateNetwork} from "@/UCloud/PrivateNetworkApi";
import NetworkIPApi, {NetworkIP} from "@/UCloud/NetworkIPApi";
import ReactModal from "react-modal";
import {CardClass} from "@/ui-components/Card";
import {ResourceBrowseHeaderControls} from "@/ui-components/ResourceBrowser";
import AppParameterValue = compute.AppParameterValue;
import {RefreshButton} from "@/Navigation/UtilityBar";
import Warning from "@/ui-components/Warning";
import {sendFailureNotification} from "@/Notifications";
import {dialogStore} from "@/Dialog/DialogStore";
import {retrieveNetworkReservations} from "@/Applications/PrivateNetwork/Reservations";
import {IconName} from "@/ui-components/Icon";
import CodeSnippet from "@/ui-components/CodeSnippet";

interface InterfaceTarget {
    rank: number;
    type: "WEB" | "VNC";
    target?: string;
    port?: number;
    link?: string;
}

interface VmLogMessage {
    stdout?: string | null;
    stderr?: string | null;
    channel?: string | null;
}

interface VmUpdatesState {
    current: {
        logQueue: VmLogMessage[];
        subscriptions: (() => void)[];
    };
}

type OptimisticPowerState = "POWERING_ON" | "POWERING_OFF" | "RESTARTING";

const EMPTY_RESOURCES: AppParameterValue[] = [];

export type VmNetworkValue = compute.AppParameterValueNS.PrivateNetwork | compute.AppParameterValueNS.UCloudNetwork;

export function isVmNetworkValue(resource: compute.AppParameterValue): resource is VmNetworkValue {
    return resource.type === "private_network" || resource.type === "ucloud_network";
}

export function useResourcesById<T>(
    params: AppParameterValue[],
    retrieve: (id: string) => Promise<T>,
    setter: (newValue: Record<string, T>) => void,
) {
    useEffect(() => {
        let didCancel = false;

        (async () => {
            const entries = await Promise.all(Array.from(new Set(params.map(it => it["id"] as string))).map(async id => {
                try {
                    const link = await retrieve(id);
                    return [id, link] as const;
                } catch {
                    return [id, undefined] as const;
                }
            }));

            const result: Record<string, T> = {};
            for (const [id, resc] of entries) {
                if (resc) result[id] = resc;
            }

            if (!didCancel) setter(result);
        })();

        return () => {
            didCancel = true;
        }
    }, [params]);
}

export const VirtualMachineStatus: React.FunctionComponent<{
    job: Job;
    status: JobStatus;
    interfaceTargets: InterfaceTarget[];
    defaultInterfaceName?: string;
    updates: JobUpdate[];
    updatesState: VmUpdatesState;
}> = ({job, status, interfaceTargets, defaultInterfaceName, updates, updatesState}) => {
    const [loading, invokeCommand] = useCloudCommand();
    const [, invokeBackgroundCommand] = useCloudCommand();
    const [optimisticPowerState, setOptimisticPowerState] = useState<OptimisticPowerState | null>(null);
    const [publicLinkTargets, setPublicLinkTargets] = useState<InterfaceTarget[]>([]);
    const restartObservedNonRunningState = useRef(false);
    const [hasPendingFolderRestart, setHasPendingFolderRestart] = useState(false);
    const [hasPendingAccessRestart, setHasPendingAccessRestart] = useState(false);
    const stream = useMemo(() => new JobViz.StreamProcessor(), [job.id]);
    const streamProperties = useJobVizProperties(stream);

    const support = job.status.resolvedSupport
        ? (job.status.resolvedSupport as ResolvedSupport<never, ComputeSupport>).support
        : undefined;

    const supportsTerminal = support?.virtualMachine.terminal === true;
    const supportsSuspension = support?.virtualMachine.suspension === true;
    const supportsVnc = support?.virtualMachine.vnc === true;

    const resources = job.specification.resources ?? EMPTY_RESOURCES;
    const ingresses = useMemo(() => {
        return resources.filter(it => it.type === "ingress") as compute.AppParameterValueNS.Ingress[];
    }, [resources]);
    const privateNetworks = useMemo(() => {
        return resources.filter(isVmNetworkValue);
    }, [resources]);
    const publicIps = useMemo(() => {
        return resources.filter(it => it.type === "network") as compute.AppParameterValueNS.Network[];
    }, [resources]);
    const [accessIngresses, setAccessIngresses] = useState<compute.AppParameterValueNS.Ingress[]>(ingresses);
    const [accessPrivateNetworks, setAccessPrivateNetworks] = useState<VmNetworkValue[]>(privateNetworks);
    const [accessPublicIps, setAccessPublicIps] = useState<compute.AppParameterValueNS.Network[]>(publicIps);
    const [publicLinksById, setPublicLinksById] = useState<Record<string, PublicLink>>({});
    const [privateNetworksById, setPrivateNetworksById] = useState<Record<string, PrivateNetwork>>({});
    const [publicIpsById, setPublicIpsById] = useState<Record<string, NetworkIP>>({});
    const [accessDialog, setAccessDialog] = useState<"ingress" | "networks" | "network" | null>(null);

    useEffect(() => {
        setAccessIngresses(ingresses);
    }, [job.id, ingresses]);

    useEffect(() => {
        setAccessPrivateNetworks(privateNetworks);
    }, [job.id, privateNetworks]);

    useEffect(() => {
        setAccessPublicIps(publicIps);
    }, [job.id, publicIps]);

    useResourcesById(accessIngresses, id => callAPI(PublicLinkApi.retrieve({id})), setPublicLinksById);
    useResourcesById(accessPrivateNetworks, id => callAPI(PrivateNetworkApi.retrieve({id})), setPrivateNetworksById);
    useResourcesById(accessPublicIps, id => callAPI(NetworkIPApi.retrieve({id})), setPublicIpsById);

    const combinedInterfaceTargets = useMemo(() => {
        const all = [...interfaceTargets, ...publicLinkTargets];
        const seen = new Set<string>();
        return all.filter(it => {
            const key = `${it.link ?? ""}::${it.rank}::${it.target ?? ""}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }, [interfaceTargets, publicLinkTargets]);

    const desktopTarget = useMemo(() => {
        let defaultInterfaceId = combinedInterfaceTargets.findIndex(link => !link.target && link.rank === 0);
        if (defaultInterfaceId < 0) {
            defaultInterfaceId = combinedInterfaceTargets.findIndex(it => !it.target);
            if (defaultInterfaceId < 0) defaultInterfaceId = 0;
        }
        return combinedInterfaceTargets[defaultInterfaceId];
    }, [combinedInterfaceTargets]);

    const activity = useMemo(() => {
        return updates
            .filter(update => {
                if (!update.status && !update.state) return false;
                if (update.status?.startsWith("Target:")) return false;
                if (update.status?.startsWith("SSH:")) return false;
                return true;
            })
            .slice(-12)
            .reverse();
    }, [updates]);

    const suspend = useCallback(async () => {
        setOptimisticPowerState("POWERING_OFF");
        try {
            await invokeCommand(JobsApi.suspend(bulkRequestOf({id: job.id})));
        } catch (e) {
            setOptimisticPowerState(null);
            displayErrorMessageOrDefault(e, "Failed to power off VM.");
        }
    }, [invokeCommand, job.id]);

    const confirmSuspend = useCallback(() => {
        addStandardDialog({
            title: "Power off virtual machine?",
            message: "The VM will be suspended and can be powered on again.",
            confirmText: "Power off",
            confirmButtonColor: "warningMain",
            cancelButtonColor: "secondaryMain",
            onConfirm: suspend,
        });
    }, [suspend]);

    const unsuspend = useCallback(async () => {
        setOptimisticPowerState("POWERING_ON");
        try {
            await invokeCommand(JobsApi.unsuspend(bulkRequestOf({id: job.id})));
        } catch (e) {
            setOptimisticPowerState(null);
            displayErrorMessageOrDefault(e, "Failed to power on VM.");
        }
    }, [invokeCommand, job.id]);

    const terminate = useCallback(async () => {
        setOptimisticPowerState("POWERING_OFF");
        try {
            await invokeCommand(JobsApi.terminate(bulkRequestOf({id: job.id})));
        } catch (e) {
            setOptimisticPowerState(null);
            displayErrorMessageOrDefault(e, "Failed to stop VM.");
        }
    }, [invokeCommand, job.id]);

    const restart = useCallback(async () => {
        setOptimisticPowerState("RESTARTING");
        restartObservedNonRunningState.current = false;
        try {
            await invokeCommand(JobsApi.suspend(bulkRequestOf({id: job.id})));
            await invokeCommand(JobsApi.unsuspend(bulkRequestOf({id: job.id})));
            setHasPendingFolderRestart(false);
            setHasPendingAccessRestart(false);
        } catch (e) {
            setOptimisticPowerState(null);
            displayErrorMessageOrDefault(e, "Failed to restart VM.");
        }
    }, [invokeCommand, job.id]);

    const confirmRestart = useCallback(() => {
        addStandardDialog({
            title: "Restart virtual machine?",
            message: "This will power off and then power on the VM.",
            confirmText: "Restart",
            confirmButtonColor: "warningMain",
            cancelButtonColor: "secondaryMain",
            onConfirm: restart,
        });
    }, [restart]);

    const confirmTerminate = useCallback(() => {
        dialogStore.addDialog(
            <VmDeleteDialog job={job} onConfirm={terminate} />,
            doNothing,
            true
        );
    }, [job, terminate]);

    const isTerminalState = status.state === "SUCCESS" || status.state === "FAILURE" || status.state === "EXPIRED";
    const isSuspended = status.state === "SUSPENDED";
    const isPowerTransitioning = optimisticPowerState != null;
    const powerActionDisabled = loading || isPowerTransitioning || isTerminalState;
    const showRuntimePanels = !isTerminalState;
    const effectiveState: JobState | OptimisticPowerState = optimisticPowerState ?? status.state;
    const showInterfaceControls = effectiveState === "RUNNING";
    const sshCommand = useMemo(() => effectiveState === "RUNNING" ? parseSshCommand(updates) : null, [effectiveState, updates]);
    const alternativeInterfaces = useMemo(() => {
        return combinedInterfaceTargets.filter(it => it !== desktopTarget && it.link);
    }, [combinedInterfaceTargets, desktopTarget]);
    const terminalLink = `/applications/shell/${job.id}/0?hide-frame`;
    const hasLaunchMenu = alternativeInterfaces.length > 0 || (desktopTarget?.link != null);

    const launchMenuItems = useMemo<VmActionItem[]>(() => {
        let result: VmActionItem[] = [];

        if (desktopTarget?.link) {
            result.push({
                key: `iface:${desktopTarget.link}`,
                value: `Open ${desktopTarget.target ?? defaultInterfaceName ?? (supportsVnc ? "desktop" : "interface")}`,
                icon: "heroComputerDesktop",
                color: "textPrimary",
            });
        }

        result = result.concat(alternativeInterfaces.map(it => ({
            key: `iface:${it.link}`,
            value: it.target ?? ((defaultInterfaceName ?? "Open interface") + ` (Node ${it.rank + 1})`),
            icon: "heroArrowTopRightOnSquare",
            color: "textPrimary",
        })));

        return result;
    }, [alternativeInterfaces, defaultInterfaceName, desktopTarget, supportsTerminal, supportsVnc]);

    const dangerMenuItems = useMemo<VmActionItem[]>(() => {
        const items: VmActionItem[] = [];
        if (supportsSuspension && !isTerminalState && !isSuspended) {
            items.push({key: "restart", value: "Restart", icon: "heroArrowPath", color: "warningMain"});
        }

        items.push({key: "delete", value: "Stop and delete VM", icon: "trash", color: "errorMain"});
        return items;
    }, [isSuspended, isTerminalState, supportsSuspension]);

    const onSelectLaunchMenuItem = useCallback((item: VmActionItem) => {
        if (item.key.startsWith("iface:")) {
            let url = item.key.substring("iface:".length);
            if (!url.startsWith("/app/") && !url.startsWith("https:/")) {
                url = "/app/" + url;
                url = url.replaceAll("//", "/");
            }
            window.open(url, "_blank");
            return;
        }
    }, [terminalLink]);

    const onSelectDangerMenuItem = useCallback((item: VmActionItem) => {
        switch (item.key) {
            case "restart":
                confirmRestart();
                break;
            case "delete":
                confirmTerminate();
                break;
        }
    }, [confirmRestart, confirmTerminate]);

    const onFolderAdded = useCallback(async (newFolders: compute.AppParameterValueNS.File[], addedFolder: compute.AppParameterValueNS.File) => {
        try {
            await invokeCommand(JobsApi.attachResource({
                jobId: job.id,
                resource: addedFolder,
            }));
            setHasPendingFolderRestart(true);
        } catch (e) {
            displayErrorMessageOrDefault(e, "Failed to attach folder.");
            throw e;
        }
    }, [invokeCommand, job.id]);

    const onFolderRemoved = useCallback(async (newFolders: compute.AppParameterValueNS.File[], removedFolder: compute.AppParameterValueNS.File) => {
        try {
            await invokeCommand(JobsApi.detachResource({
                jobId: job.id,
                resource: removedFolder,
            }));
            setHasPendingFolderRestart(true);
        } catch (e) {
            displayErrorMessageOrDefault(e, "Failed to detach folder.");
            throw e;
        }
    }, [invokeCommand, job.id]);

    const setAccessResourcesByType = useCallback((resource: compute.AppParameterValue, action: "attach" | "detach") => {
        const key = vmAccessResourceKey(resource);
        const update = <T extends compute.AppParameterValue>(items: T[]): T[] => {
            if (action === "attach") {
                if (items.some(item => vmAccessResourceKey(item) === key)) return items;
                return [...items, resource as T];
            } else {
                return items.filter(item => vmAccessResourceKey(item) !== key);
            }
        };

        if (resource.type === "ingress") setAccessIngresses(prev => update(prev));
        if (isVmNetworkValue(resource)) setAccessPrivateNetworks(prev => update(prev));
        if (resource.type === "network") setAccessPublicIps(prev => update(prev));
    }, []);

    const attachAccessResource = useCallback(async (resource: compute.AppParameterValue, extra?: string) => {
        setAccessResourcesByType(resource, "attach");
        try {
            if (resource.type === "ingress" && extra) {
                resource.port = parseInt(extra);
            }
            if (isVmNetworkValue(resource) && extra) {
                resource.ips = [extra];
            }

            await invokeCommand(JobsApi.attachResource({jobId: job.id, resource}));
            setHasPendingAccessRestart(true);
        } catch (e) {
            setAccessResourcesByType(resource, "detach");
            displayErrorMessageOrDefault(e, "Failed to attach resource.");
            throw e;
        }
    }, [invokeCommand, job.id, setAccessResourcesByType]);

    const detachAccessResource = useCallback(async (resource: compute.AppParameterValue) => {
        setAccessResourcesByType(resource, "detach");
        try {
            await invokeCommand(JobsApi.detachResource({jobId: job.id, resource}));
            setHasPendingAccessRestart(true);
        } catch (e) {
            setAccessResourcesByType(resource, "attach");
            displayErrorMessageOrDefault(e, "Failed to detach resource.");
        }
    }, [invokeCommand, job.id, setAccessResourcesByType]);

    const publicLinkSelector = useMemo(() => {
        return (
            onSelect: (resource: compute.AppParameterValue, title: string) => void,
            headerControls?: ResourceBrowseHeaderControls,
        ) => {
            return <PublicLinkBrowse
                headerControls={headerControls}
                opts={{
                    selection: {
                        text: "Attach",
                        onClick: (link) => {
                            onSelect({type: "ingress", id: link.id}, link.specification.domain);
                        },
                        show: res => {
                            if (res.specification.product.provider !== job.specification.product.provider) {
                                return "Public link must be on the same provider as this VM";
                            }

                            const alreadyAttached = accessIngresses.some(it => it.id === res.id);
                            if (alreadyAttached) return "Public link is already attached";

                            return res.status.boundTo.length === 0 || "This public link is already in use";
                        },
                    },
                    embedded: {
                        hideFilters: true,
                        disableKeyhandlers: true,
                    },
                    isModal: true,
                    additionalFilters: {
                        filterProvider: job.specification.product.provider,
                        filterState: "READY",
                    },
                }}
            />;
        };
    }, [accessIngresses]);

    const privateNetworkSelector = useMemo(() => {
        return (
            onSelect: (resource: compute.AppParameterValue, title: string) => void,
            headerControls?: ResourceBrowseHeaderControls,
        ) => {
            return <PrivateNetworkBrowse
                headerControls={headerControls}
                opts={{
                    selection: {
                        text: "Attach",
                        onClick: network => {
                            onSelect({type: "ucloud_network", id: network.id}, network.specification.name);
                        },
                        show: res => {
                            if (res.specification.product.provider !== job.specification.product.provider) {
                                return "Network must be on the same provider as this VM";
                            }

                            const alreadyAttached = accessPrivateNetworks.some(it => it.id === res.id);
                            if (alreadyAttached) return "Network is already attached";

                            return true;
                        },
                    },
                    embedded: {
                        hideFilters: true,
                        disableKeyhandlers: true,
                    },
                    isModal: true,
                    additionalFilters: {
                        filterProvider: job.specification.product.provider,
                    },
                }}
            />;
        };
    }, [accessPrivateNetworks]);

    const publicIpSelector = useMemo(() => {
        return (
            onSelect: (resource: compute.AppParameterValue, title: string) => void,
            headerControls?: ResourceBrowseHeaderControls,
        ) => {
            return <NetworkIPBrowse
                headerControls={headerControls}
                opts={{
                    selection: {
                        text: "Attach",
                        onClick: ip => {
                            onSelect({type: "network", id: ip.id}, ip.status.ipAddress ?? "");
                        },
                        show: res => {
                            if (res.specification.product.provider !== job.specification.product.provider) {
                                return "Public IP must be on the same provider as this VM";
                            }

                            const alreadyAttached = accessPublicIps.some(it => it.id === res.id);
                            if (alreadyAttached) return "Public IP is already attached";

                            return res.status.boundTo.length === 0 || "This public IP is already in use";
                        },
                    },
                    embedded: {
                        hideFilters: true,
                        disableKeyhandlers: true,
                    },
                    isModal: true,
                    additionalFilters: {
                        filterProvider: job.specification.product.provider,
                        filterState: "READY",
                    },
                }}
            />;
        };
    }, [accessPublicIps]);

    const interfaceDisabled = !showInterfaceControls || !(supportsTerminal || desktopTarget?.link);

    const powerTone: "success" | "warning" | "neutral" = !supportsSuspension || isTerminalState
        ? "neutral"
        : isSuspended
            ? "success"
            : "warning";
    const powerButtonColor = powerTone === "success" ? "successMain" : "warningMain";

    useEffect(() => {
        let cancelled = false;

        if (status.state !== "RUNNING" || ingresses.length === 0) {
            setPublicLinkTargets([]);
            return () => {
                cancelled = true;
            };
        }

        setPublicLinkTargets([]);

        const requests = ingresses.map(ingress => ({
            sessionType: "WEB" as const,
            id: job.id,
            rank: 0,
            port: ingress.port,
        }));

        invokeBackgroundCommand<BulkResponse<InteractiveSession>>(
            JobsApi.openInteractiveSession(bulkRequestOf(...requests)),
            {defaultErrorHandler: false}
        )
            .then(result => {
                if (cancelled) return;

                const responses = result?.responses ?? [];
                const newTargets: InterfaceTarget[] = [];

                for (let i = 0; i < responses.length; i++) {
                    const session = responses[i]?.session;
                    const ingress = ingresses[i];
                    if (!session || !ingress || !("redirectClientTo" in session)) continue;

                    newTargets.push({
                        rank: session.rank,
                        type: "WEB",
                        port: ingress.port,
                        link: session.redirectClientTo,
                    });
                }

                setPublicLinkTargets(newTargets);
            })
            .catch(() => {
                if (!cancelled) setPublicLinkTargets([]);
            });

        return () => {
            cancelled = true;
        };
    }, [status.state, job.id, ingresses, invokeBackgroundCommand]);

    useEffect(() => {
        if (optimisticPowerState === "POWERING_ON" && status.state === "RUNNING") {
            setOptimisticPowerState(null);
            return;
        }

        if (optimisticPowerState === "RESTARTING") {
            if (status.state !== "RUNNING") {
                restartObservedNonRunningState.current = true;
                return;
            }

            if (restartObservedNonRunningState.current) {
                setOptimisticPowerState(null);
                restartObservedNonRunningState.current = false;
                return;
            }
        }

        if (optimisticPowerState === "POWERING_OFF" && status.state === "SUSPENDED") {
            setOptimisticPowerState(null);
            return;
        }

        if (["FAILURE", "SUCCESS", "EXPIRED"].includes(status.state)) {
            setOptimisticPowerState(null);
        }
    }, [optimisticPowerState, status.state]);

    useEffect(() => {
        const logListener = () => {
            const s = updatesState.current;
            if (!s) return;

            const newLogQueue: VmLogMessage[] = [];
            for (const l of s.logQueue) {
                if (l.channel === "ui" || l.channel === "data") {
                    stream.accept(l.stdout ?? l.stderr ?? "");
                } else if (l.channel != null) {
                    stream.acceptGenericData(l.stdout ?? l.stderr ?? "", l.channel);
                } else {
                    newLogQueue.push(l);
                }
            }

            s.logQueue = newLogQueue;
        };

        updatesState.current?.subscriptions?.push(logListener);
        logListener();

        return () => {
            const subscriptions = updatesState.current?.subscriptions;
            if (!subscriptions) return;
            const idx = subscriptions.indexOf(logListener);
            if (idx >= 0) subscriptions.splice(idx, 1);
        };
    }, [job.id, stream, updatesState]);

    useEffect(() => {
        if (updates.length > 0) {
            const hasBeenRunningBefore = updates.some(it => it.state === "RUNNING");
            if (!hasBeenRunningBefore) {
                setOptimisticPowerState("POWERING_ON");
            }
        }
    }, [status.state, updates]);

    return <div className={VmLayout}>
        <ReactModal
            isOpen={accessDialog != null}
            ariaHideApp={false}
            style={largeModalStyle}
            shouldCloseOnEsc
            shouldCloseOnOverlayClick
            onRequestClose={() => setAccessDialog(null)}
            className={CardClass}
        >
            {accessDialog !== "ingress" ? null :
                <VmAccessResourceManagerDialog
                    title="Manage public links"
                    selectTitle="Select public link"
                    attached={accessIngresses}
                    emptyMessage="No public links are currently attached to this VM."
                    renderSelector={publicLinkSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => vmAccessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                    inlineCreationLabel={"Port"}
                />
            }
            {accessDialog !== "networks" ? null :
                <VmAccessResourceManagerDialog
                    title="Manage connected networks"
                    selectTitle="Select network"
                    attached={accessPrivateNetworks}
                    emptyMessage="No networks are currently attached to this VM."
                    renderSelector={privateNetworkSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => vmAccessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                    inlineChoices={resource => isVmNetworkValue(resource) ?
                        retrieveNetworkReservations(resource.id).then(items => items.flatMap(it =>
                            it.status.ipAddress && it.permissions.myself.some(permission => permission === "EDIT" || permission === "ADMIN") ?
                                [it.status.ipAddress] : [])) : Promise.resolve([])}
                />
            }
            {accessDialog !== "network" ? null :
                <VmAccessResourceManagerDialog
                    title="Manage public IPs"
                    selectTitle="Select public IP"
                    attached={accessPublicIps}
                    emptyMessage="No public IPs are currently attached to this VM."
                    renderSelector={publicIpSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => vmAccessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                />
            }
        </ReactModal>
        <JobHeader job={job} effectiveState={effectiveState} status={status} isPowerTransitioning={isPowerTransitioning} stateTitle={stateToTitle(effectiveState)}>
            {!showInterfaceControls ? null : (
                <Flex>
                    <Link to={supportsTerminal ? terminalLink : (desktopTarget?.link ?? "")} target="_blank" aria-disabled={interfaceDisabled}>
                        <Button disabled={interfaceDisabled} attachedLeft={hasLaunchMenu}>
                            <Icon name={supportsTerminal ? "heroCommandLine" : "heroComputerDesktop"} mr="8px" />
                            {supportsTerminal
                                ? "Open terminal"
                                : `Open ${desktopTarget?.target ?? defaultInterfaceName ?? (supportsVnc ? "desktop" : "interface")}`
                            }
                        </Button>
                    </Link>

                    {!hasLaunchMenu ? null : (
                        <RichSelect
                            items={launchMenuItems}
                            keys={["value"]}
                            RenderRow={VmActionRow}
                            onSelect={onSelectLaunchMenuItem}
                            showSearchField={false}
                            dropdownWidth="300px"
                            matchTriggerWidth={false}
                            trigger={
                                <div className={PrimarySplitDropdownTrigger} data-disabled={interfaceDisabled}>
                                    <Icon name="heroChevronDown"/>
                                </div>
                            }
                        />
                    )}
                </Flex>
            )}

            <VmActionSplitButton
                tone={powerTone}
                disabled={powerActionDisabled}
                buttonColor={supportsSuspension && !isTerminalState ? powerButtonColor : "primaryMain"}
                buttonIcon={supportsSuspension && !isTerminalState ? "heroPower" : "heroCog6Tooth"}
                buttonText={supportsSuspension && !isTerminalState
                    ? (isSuspended
                        ? (optimisticPowerState === "POWERING_ON" ? "Powering on..." : "Power on")
                        : (optimisticPowerState === "POWERING_OFF" ? "Powering off..." : "Power off"))
                    : "Actions"
                }
                onButtonClick={supportsSuspension && !isTerminalState
                    ? (isSuspended ? unsuspend : confirmSuspend)
                    : doNothing
                }
                menuItems={dangerMenuItems}
                onSelectMenuItem={onSelectDangerMenuItem}
            />
        </JobHeader>

        <div className={VmContentGrid}>
            {!showRuntimePanels ? null : (<>
                <Access
                    sshAccess={{
                        message: sshCommand ? "" : "Not announced by provider yet",
                        command: sshCommand,
                        success: !!sshCommand
                    }}
                    rightControls={!hasPendingAccessRestart ? undefined : (
                        <VirtualMachineRestartReminder
                            tooltip="Restart the machine for changes to take effect"
                            ariaLabel="Restart required for changes"
                            onClick={confirmRestart}
                        />
                    )}
                    ingresses={accessIngresses}
                    publicIps={accessPublicIps}
                    privateNetworks={accessPrivateNetworks}
                    setAccessDialog={result => setAccessDialog(result as null |"ingress" |"network" | "networks")}
                />

                <SystemInformation job={job} streamProperties={streamProperties} />
                <JobFolders
                    jobId={job.id}
                    providerId={job.specification.product.provider}
                    parameters={job.specification.parameters}
                    resources={job.specification.resources ?? []}
                    onFolderAdded={onFolderAdded}
                    onFolderRemoved={onFolderRemoved}
                    showRestartIndicator={hasPendingFolderRestart}
                    onRestartRequested={confirmRestart}
                />
            </>)}

            <TabbedCard style={{minHeight: "240px"}}>
                <TabbedCardTab icon="heroClock" name="Lifecycle">
                    <div className={classConcat(VmTabBody, VmLifecycleBody)}>
                        {activity.length === 0 ? (
                            <Box color="textSecondary">No lifecycle updates yet.</Box>
                        ) : (
                            <div className={VmTimeline}>
                                {activity.map((entry, idx) => (
                                    <div className={VmTimelineRow} key={`${entry.timestamp}-${idx}`}>
                                        <span>{format(entry.timestamp, "HH:mm:ss dd/MM/yy")}</span>
                                        <span>{renderUpdate(entry)}</span>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>
                </TabbedCardTab>
            </TabbedCard>

            {!showRuntimePanels ? null :
                <div className={VmMetricsRow}>
                    <TabbedCard style={{minHeight: "240px"}}>
                        <JobViz.Renderer
                            processor={stream}
                            windows={[
                                JobViz.WidgetWindow.WidgetWindowMain,
                                JobViz.WidgetWindow.WidgetWindowAux1,
                                JobViz.WidgetWindow.WidgetWindowAux2,
                            ]}
                            tabsOnly={true}
                        />
                    </TabbedCard>
                </div>
            }
        </div>
    </div>;
};

function renderUpdate(update: JobUpdate): string {
    if (update.state) return stateToMessage[update.state];
    return update.status ?? "Status updated";
}

export const VmAccessResourceManagerDialog: React.FunctionComponent<{
    title: string;
    selectTitle?: string;
    attached: compute.AppParameterValue[];
    emptyMessage: string;
    renderSelector?: (
        onSelect: (resource: compute.AppParameterValue, title: string) => void,
        headerControls?: ResourceBrowseHeaderControls,
    ) => React.ReactNode;
    onAttach? : (resource: compute.AppParameterValue, inlineCreationValue?: string) => Promise<void>;
    onRemove? : (resource: compute.AppParameterValue) => Promise<void>;
    labelForResource: (resource: compute.AppParameterValue) => string;
    inlineCreationLabel?: string;
    inlineChoices?: (resource: compute.AppParameterValue) => Promise<string[]>;
}> = ({title, selectTitle, attached, emptyMessage, renderSelector, onAttach, onRemove, labelForResource, inlineCreationLabel, inlineChoices}) => {
    const [isSelecting, setIsSelecting] = useState(false);
    const [inlineCreationValue, setInlineCreationValue] = useState("");
    const [inlineResourceBeingCreated, setInlineResourceBeingCreated] = useState<compute.AppParameterValue | null>(null);
    const [inlineTitle, setInlineTitle] = useState<string | null>(null);
    const [choices, setChoices] = useState<string[]>([]);
    const [selectorRefresh, setSelectorRefresh] = useState<(() => void) | undefined>(undefined);
    const [selectorProjectSwitcherTarget, setSelectorProjectSwitcherTarget] = useState<HTMLDivElement | null>(null);

    const selectorHeaderControls = useMemo<ResourceBrowseHeaderControls>(() => ({
        setRefresh: refresh => setSelectorRefresh(() => refresh),
        projectSwitcherTarget: selectorProjectSwitcherTarget,
    }), [selectorProjectSwitcherTarget]);

    const closeInlineCreation = useCallback(() => {
        setInlineCreationValue("");
        setInlineResourceBeingCreated(null);
        setInlineTitle(null);
        setChoices([]);
    }, []);

    const inlineCreationPort = inlineCreationValue === "" ? NaN : Number(inlineCreationValue);
    const inlineCreationIsValid = (inlineChoices != null) || !inlineCreationLabel || (
        Number.isInteger(inlineCreationPort) &&
        inlineCreationPort >= 1 &&
        inlineCreationPort <= 65535
    );

    const onInlineCreationConfirm = useCallback((e?: React.SyntheticEvent) => {
        e?.preventDefault();
        if (!inlineCreationIsValid) return;
        if (inlineResourceBeingCreated) {
            onAttach?.(inlineResourceBeingCreated, inlineCreationValue);
        }
        closeInlineCreation();
    }, [inlineResourceBeingCreated, inlineCreationValue, inlineCreationIsValid, closeInlineCreation]);

    const onAddResource = useCallback(() => {
        setSelectorRefresh(undefined);
        setIsSelecting(true);
    }, []);

    const onSelectFromBrowse = useCallback((resource: compute.AppParameterValue, title: string) => {
        setSelectorRefresh(undefined);
        setIsSelecting(false);
        if (inlineCreationLabel || inlineChoices) {
            setInlineResourceBeingCreated(resource);
            setInlineTitle(title);
            if (inlineChoices) inlineChoices(resource).then(setChoices)
                .catch(e => displayErrorMessageOrDefault(e, "Failed to load reserved IPs"));
        } else {
            onAttach?.(resource);
        }
    }, [onAttach, inlineCreationLabel, inlineChoices]);

    const inlineCreationOnChange = useCallback((e: React.SyntheticEvent) => {
        setInlineCreationValue((e.target as HTMLInputElement).value);
    }, []);

    const onBackToManage = useCallback(() => {
        setSelectorRefresh(undefined);
        setIsSelecting(false);
    }, []);

    const onRemoveResource = useCallback((resource: compute.AppParameterValue) => {
        onRemove?.(resource);
    }, [onRemove]);

    if (isSelecting) {
        return <AccessManagerDialog
            header={
                <>
                    <Heading.h3>
                        <Flex gap={"8px"} alignItems={"center"}>
                            <IconButton tooltip={"Back"} onClick={onBackToManage} icon={"heroArrowLeft"} />
                            {selectTitle}
                        </Flex>
                    </Heading.h3>
                    <div className={VmAccessManagerControls}>
                        {selectorRefresh == null ? null : (
                            <RefreshButton loading={false} refresh={selectorRefresh} />
                        )}
                        <div ref={setSelectorProjectSwitcherTarget} />
                    </div>
                </>}
        >
            <div>{renderSelector?.(onSelectFromBrowse, selectorHeaderControls)}</div>
        </AccessManagerDialog>;
    }

    const isEmpty = inlineResourceBeingCreated === null && attached.length === 0;

    return <AccessManagerDialog
            header={<>
                <Heading.h3>{title}</Heading.h3>
                {onAttach ? <div className={VmAccessManagerControls}>
                    <IconButton tooltip={"Attach resource"} onClick={onAddResource} icon={"heroPlus"} />
                </div> : null}
            </>}
    >
        {isEmpty ? (
            <Box color="textSecondary">{emptyMessage}</Box>
        ) : (
            <div className={VmAccessManagerList}>
                {inlineResourceBeingCreated === null ? null :
                    <Flex gap={"8px"} alignItems={"center"}>
                        <Box flexGrow={1}>{inlineTitle}</Box>
                        {inlineChoices ? <select aria-label="Reserved private IP" value={inlineCreationValue}
                            onChange={e => setInlineCreationValue(e.target.value)}>
                            <option value="">Automatic IP</option>
                            {choices.map(ip => <option key={ip} value={ip}>{ip}</option>)}
                        </select> : <form onSubmit={onInlineCreationConfirm}>
                            <Input
                                autoFocus={true}
                                width={"150px"}
                                placeholder={inlineCreationLabel}
                                value={inlineCreationValue}
                                onChange={inlineCreationOnChange}
                                type="number"
                                min={1}
                                max={65535}
                                required
                                error={!inlineCreationIsValid}
                            />
                        </form>}
                        <IconButton
                            tooltip={"Confirm"}
                            onClick={onInlineCreationConfirm}
                            icon={"heroCheck"}
                            color={inlineCreationIsValid ? "successMain" : "textSecondary"}
                        />
                        <IconButton
                            tooltip={"Cancel"}
                            onClick={closeInlineCreation}
                            icon={"heroMinus"}
                            color={"errorMain"}
                        />
                    </Flex>
                }
                {attached.map((resource, idx) => (
                    <Flex key={`${vmAccessResourceKey(resource)}-${idx}`} gap={"8px"}>
                        <Box flexGrow={1}>{labelForResource(resource)}</Box>
                        {onRemove ? <IconButton
                            tooltip={"Remove resource"}
                            onClick={() => onRemoveResource(resource)}
                            icon={"heroMinus"}
                        /> : null}
                    </Flex>
                ))}
            </div>
        )}
    </AccessManagerDialog>;
};

function VmDeleteDialog({job, onConfirm}: {job: Job; onConfirm: () => Promise<void>}): React.ReactNode {
    const requiredText = job.id;

    return <div onKeyDown={e => e.stopPropagation()}>
        <Heading.h3>Are you absolutely sure?</Heading.h3>
        <Divider />
        <Warning>This is a dangerous operation, please read this!</Warning>
        <Box mb="8px" mt="16px">
            This will <i>PERMANENTLY</i> delete this stack. This action <i>CANNOT BE UNDONE</i>.
        </Box>
        <Box mb="16px">
            Please type '<b>{requiredText}</b>' to confirm.
        </Box>
        <form onSubmit={async ev => {
            ev.preventDefault();
            ev.stopPropagation();

            const written = (document.querySelector("#stackDeleteName") as HTMLInputElement)?.value;
            if (written !== requiredText) {
                sendFailureNotification(`Please type '${requiredText}' to confirm.`);
                return;
            }

            try {
                await onConfirm();
                dialogStore.success();
            } catch {
                sendFailureNotification("Failed to delete VM.");
            }
        }}>
            <Input id="stackDeleteName" autoFocus mb="8px" />
            <Button color="errorMain" type="submit" fullWidth>
                I understand what I am doing, delete permanently
            </Button>
        </form>
    </div>;
}

function vmAccessResourceKey(resource: compute.AppParameterValue): string {
    if (resource.type === "ingress") return `${resource.type}:${resource.id}`;
    if (isVmNetworkValue(resource)) return `network:${resource.id}`;
    if (resource.type === "network") return `${resource.type}:${resource.id}`;
    return resource.type;
}

export function vmAccessResourceLabel(
    resource: compute.AppParameterValue,
    publicLinksById: Record<string, PublicLink>,
    privateNetworksById: Record<string, PrivateNetwork>,
    publicIpsById: Record<string, NetworkIP>,
): string {
    if (resource.type === "ingress") {
        const link = publicLinksById[resource.id];
        const domain = link?.specification.domain ?? resource.id;
        return resource.port ? `${domain} (port ${resource.port})` : domain;
    }

    if (isVmNetworkValue(resource)) {
        const network = privateNetworksById[resource.id];
        const name = network?.specification.name || network?.status.subdomain || resource.id;
        return resource.ips?.length ? `${name} (${resource.ips.join(", ")})` : name;
    }

    if (resource.type === "network") {
        const ip = publicIpsById[resource.id];
        return ip?.status.ipAddress ?? resource.id;
    }

    return resource.type;
}

function parseSshCommand(updates: JobUpdate[]): string | null {
    for (let i = updates.length - 1; i >= 0; i--) {
        const status = updates[i].status;
        if (!status) continue;

        const lines = status.split("\n");
        for (const line of lines) {
            const aauPrefix = "SSH Access: ";
            if (line.startsWith(aauPrefix)) {
                return line.substring(aauPrefix.length);
            }

            if (line.startsWith("SSH:") && line.includes("Available at:")) {
                const idx = line.indexOf("Available at:");
                return line.substring(idx + "Available at:".length).trim();
            }
        }
    }

    return null;
}

const stateToMessage: Record<JobState | OptimisticPowerState, string> = {
    "POWERING_ON": "Your machine is starting up",
    "POWERING_OFF": "Your machine is shutting down",
    "RESTARTING": "Your machine is restarting",
    "IN_QUEUE": "Your machine is currently waiting in the queue",
    "RUNNING": "Your machine is now running",
    "SUSPENDED": "Your machine is powered off",
    "CANCELING": "Your machine is shutting down for deletion",
    "SUCCESS": "Your machine has been deleted",
    "FAILURE": "Your machine has been deleted",
    "EXPIRED": "Your machine has been deleted",
};

function stateToTitle(state: JobState | OptimisticPowerState): string {
    switch (state) {
        case "POWERING_ON":
            return "Powering on";
        case "POWERING_OFF":
            return "Powering off";
        case "RESTARTING":
            return "Restarting";
        case "IN_QUEUE":
            return "Starting";
        case "RUNNING":
            return "Running";
        case "SUSPENDED":
            return "Powered off";
        case "CANCELING":
            return "Stopping";
        case "SUCCESS":
        case "FAILURE":
        case "EXPIRED":
            return "Terminated";
        default:
            return "Unknown";
    }
}

export const VmLayout = injectStyle("vm-layout", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 16px;
        margin-top: 20px;
    }
`);

const StatusBadge = injectStyle("vm-status-badge", k => `
    ${k} {
        display: inline-flex;
        align-items: center;
        border-radius: 999px;
        font-weight: 600;
        padding: 6px 12px;
        background: color-mix(in srgb, var(--primaryMain) 20%, transparent);
    }

    ${k}[data-state="RUNNING"] {
        background: color-mix(in srgb, var(--successMain) 24%, transparent);
    }

    ${k}[data-state="POWERING_ON"] {
        background: color-mix(in srgb, var(--successMain) 24%, transparent);
    }

    ${k}[data-state="POWERING_OFF"],
    ${k}[data-state="RESTARTING"],
    ${k}[data-state="SUSPENDED"] {
        background: color-mix(in srgb, var(--warningMain) 24%, transparent);
    }

    /* TODO: Success intentional here? */
    ${k}[data-state="SUCCESS"],
    ${k}[data-state="EXPIRED"],
    ${k}[data-state="FAILURE"] {
        background: color-mix(in srgb, var(--errorMain) 24%, transparent);
    }
`);

const StatusDots = injectStyle("vm-status-dots", k => `
    ${k} {
        display: inline-block;
        width: 2ch;
        text-align: left;
        white-space: pre;
    }
`);

export const VmContentGrid = injectStyle("vm-content-grid", k => `
    ${k} {
        display: grid;
        gap: 16px;
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    @media (max-width: 1100px) {
        ${k} {
            grid-template-columns: 1fr;
        }
    }
`);

const VmMetricsRow = injectStyle("vm-metrics-row", k => `
    ${k} {
        grid-column: 1 / -1;
    }
`);

export const VmTabBody = injectStyle("vm-tab-body", k => `
    ${k} {
        min-height: 165px;
        padding-right: 4px;
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
`);

export const VmDetails = injectStyle("vm-details", k => `
    ${k} {
        margin-top: 10px;
        display: grid;
        grid-template-columns: minmax(150px, 190px) 1fr;
        gap: 10px;
        align-items: start;
    }

    ${k} dt {
        color: var(--textSecondary);
    }

    ${k} dd {
        margin: 0;
        overflow-wrap: anywhere;
    }
`);

export const VmDetailRowWithAction = injectStyle("vm-detail-row-with-action", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 10px;
    }

    ${k} > :first-child {
        min-width: 0;
        flex: 1;
    }
`);

const VmAccessManagerDialogBody = injectStyle("vm-access-manager-dialog-body", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-height: 260px;
    }
`);

const VmAccessManagerHeader = injectStyle("vm-access-manager-header", k => `
    ${k} {
        display: flex;
        align-items: center;
    }
`);

const VmAccessManagerControls = injectStyle("vm-access-manager-controls", k => `
    ${k} {
        margin-left: auto;
        display: inline-flex;
        align-items: center;
        gap: 16px;
        flex-wrap: wrap;
    }
`);

const VmAccessManagerList = injectStyle("vm-access-manager-list", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-height: 320px;
        overflow-y: auto;
    }
`);

const VmTimeline = injectStyle("vm-timeline", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
`);

const VmLifecycleBody = injectStyle("vm-lifecycle-body", k => `
    ${k} {
        max-height: 210px;
        overflow-y: auto;
    }
`);

const VmTimelineRow = injectStyle("vm-timeline-row", k => `
    ${k} {
        display: grid;
        grid-template-columns: 140px 1fr;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--primaryMain) 8%, transparent);
    }

    @media (max-width: 700px) {
        ${k} {
            grid-template-columns: 1fr;
        }
    }
`);

export function JobHeader<T extends string>({
    job, effectiveState, children, status, stateTitle, isPowerTransitioning
}: React.PropsWithChildren<{
    job: Job; effectiveState: T; status: JobStatus;
    stateTitle: string; isPowerTransitioning?: boolean;
}>): React.ReactNode {
    return <Card className={classConcat(HeroHeaderCard, effectiveState)} p="24px">
        <Flex alignItems="center" gap="16px" flexWrap="wrap">
            <AppLogo job={job} />

            <Box flexGrow={1} />

            <Flex flexDirection="row" alignItems="center" gap="10px">
                {children}
            </Flex>

            <JobStatus
                effectiveState={effectiveState}
                stateTitle={stateTitle}
                isPowerTransitioning={isPowerTransitioning}
            />
        </Flex>

        <div className={HeroHeaderGrid}>
            <HeroMetric title={"ID"}>{shortUUID(job.id)}</HeroMetric>
            <HeroMetric title="Provider">
                <ProviderTitle providerId={job.specification.product.provider} />
            </HeroMetric>
            <HeroMetric title="Machine type">{job.specification.product.id}</HeroMetric>
            <HeroMetric title="Launched by">{job.owner.createdBy}</HeroMetric>
            <HeroMetric title="Created at">{dateToString(job.createdAt)}</HeroMetric>
            <HeroMetric title="Started at">{status.startedAt ? dateToString(status.startedAt) : "Pending"}</HeroMetric>
        </div>
    </Card>
}

function AppLogo({job}: {job: Job}) {
    const appTitle = job.status.resolvedApplication?.metadata?.title ?? "Virtual machine";
    const appVersion = job.status.resolvedApplication?.metadata?.version ?? "";


    return <Box>
        <Flex gap={"8px"} alignItems={"center"}>

            <SafeLogo name={job?.specification?.application?.name ?? "unknown"}
                type={"APPLICATION"}
                groupId={job?.status.resolvedApplication?.metadata.groupId ?? job?.status.resolvedApplication?.metadata.group?.metadata.id}
                size={"32px"} />

            {job.specification.name ?
                <Box mt="-4px">
                    <Box mb="-6px"><Heading.h3><i>{job.specification.name}</i></Heading.h3></Box>
                    <Heading.h3>{appTitle} {appVersion}</Heading.h3>
                </Box> :
                <Heading.h2>{appTitle} {appVersion}</Heading.h2>}
        </Flex>
    </Box>
}

export function SystemInformation({job, streamProperties}: {job: Job;  streamProperties: Record<string, string>}) {
    const resolvedProduct = job.status.resolvedProduct as {
        cpu?: number;
        memoryInGigs?: number;
        gpu?: number;
        cpuModel?: string;
        memoryModel?: string;
        gpuModel?: string;
    } | undefined;

    const hardware = {
        cpu: resolvedProduct?.cpu ?? 1,
        memoryInGigs: resolvedProduct?.memoryInGigs ?? 1,
        gpu: resolvedProduct?.gpu ?? 0,
        cpuModel: resolvedProduct?.cpuModel,
        memoryModel: resolvedProduct?.memoryModel,
        gpuModel: resolvedProduct?.gpuModel,
    };

    return <TabbedCard style={{minHeight: "240px"}}>
        <TabbedCardTab icon="heroCpuChip" name="System information">
            <div className={VmTabBody}>
                <div className={VmDetails}>
                    <dt>Specs</dt>
                    <dd>
                        {hardware.cpu}x {hardware.cpuModel ?? "vCPU"}
                        {" | "}{hardware.memoryInGigs} GB {hardware.memoryModel ?? "RAM"}
                        {hardware.gpu === 0 ? null : <>
                            {" | "}{hardware.gpu}x {hardware.gpuModel ?? "GPUs"}
                        </>}
                    </dd>

                    <dt>Private IP</dt>
                    <dd>{streamProperties["PrivateIPAddress"] ?? "Unknown"}</dd>

                    <dt>Operating system</dt>
                    <dd>{streamProperties["OperatingSystem"] ?? "Unknown"}</dd>

                    <dt>Kernel</dt>
                    <dd>{streamProperties["KernelVersion"] ?? "Unknown"}</dd>
                </div>
            </div>
        </TabbedCardTab>
    </TabbedCard>
}


export function JobStatus({stateTitle, effectiveState, isPowerTransitioning = false}: {
    effectiveState: string, stateTitle: string; isPowerTransitioning?: boolean;
}) {
    const [statusDotCount, setStatusDotCount] = useState(0);
    useEffect(() => {
        if (!isPowerTransitioning) {
            setStatusDotCount(0);
            return;
        }

        const timer = window.setInterval(() => {
            setStatusDotCount(prev => ((prev + 1) % 4));
        }, 450);

        return () => {
            window.clearInterval(timer);
        };
    }, [isPowerTransitioning]);

    return <div className={StatusBadge} data-state={effectiveState}>
        <span>{stateTitle}</span>
        {!isPowerTransitioning ? null : (
            <span className={StatusDots}>{".".repeat(statusDotCount)}</span>
        )}
    </div>
}

export function Access({
    rightControls,
    setAccessDialog,
    sshAccess,
    ingresses,
    publicIps,
    privateNetworks,
    peers,
    readonly
}: {
    sshAccess: ParsedSshAccess | null; rightControls?: React.ReactNode;
    ingresses?: compute.AppParameterValueNS.Ingress[];
    publicIps?: compute.AppParameterValueNS.Network[];
    privateNetworks?: VmNetworkValue[];
    peers?: compute.AppParameterValueNS.Peer[];
    setAccessDialog?: (arg: string | null) => void;
    readonly?: boolean;
}): React.ReactNode {

    const iconButtonText = readonly ? "View" : "Manage";
    const iconButtonIcon: IconName = readonly ? "heroListBullet" : "heroWrenchScrewdriver";

    return <TabbedCard
        style={{minHeight: "240px"}}
        rightControls={rightControls}
    >
        <TabbedCardTab icon="heroSignal" name="Access">
            <div className={VmTabBody}>
                {sshAccess == null || sshAccess.success ? null : <Warning>
                    SSH was not configured successfully!
                </Warning>}
                <div className={VmDetails}>
                    {sshAccess ? <>
                        <dt>SSH access</dt>
                        <dd className={VmDetailRowWithAction}>
                            {sshAccess.url ?
                                <a href={sshAccess.url} style={{ cursor: "pointer" }}>
                                    <code>{sshAccess.command}</code>
                                </a>
                            :   <code
                                    style={{ cursor: "pointer" }}
                                    onClick={() => sshAccess.command ? copyToClipboard(sshAccess.command) : undefined}
                                    title={sshAccess.command ?? undefined}
                                >
                                    {sshAccess.command}
                                </code>
                            }
                            <IconButton
                                tooltip={"Copy to clipboard"}
                                onClick={() => sshAccess.command ? copyToClipboard(sshAccess.command) : undefined}
                                icon={"heroDocumentDuplicate"}
                            />
                        </dd>
                        {sshAccess.message ? <><dt></dt><dd>{sshAccess.message}</dd></> : null}
                    </> : null}
                    {peers ? <>
                        <dt>Connected jobs</dt>
                        <dd className={VmDetailRowWithAction}>
                            <span>{peers.length > 0 ? peers.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={iconButtonText} onClick={() => {
                                setAccessDialog("peers");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </>: null}
                    {ingresses ? <>
                        <dt>Public links</dt>
                        <dd className={VmDetailRowWithAction}>
                            <span>{ingresses.length > 0 ? ingresses.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={iconButtonText} onClick={() => {
                                setAccessDialog("ingress");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}

                    {publicIps ? <>
                        <dt>Public IPs</dt>
                        <dd className={VmDetailRowWithAction}>
                            <span>{publicIps.length > 0 ? publicIps.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={iconButtonText} onClick={() => {
                                setAccessDialog("network");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}

                    {privateNetworks ? <>
                        <dt>Connected networks</dt>
                        <dd className={VmDetailRowWithAction}>
                            <span>{privateNetworks.length > 0 ? privateNetworks.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={iconButtonText} onClick={() => {
                                setAccessDialog("networks");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}
                </div>
            </div>
        </TabbedCardTab>
    </TabbedCard>
}

export interface ParsedSshAccess {
    success: boolean;
    command: string | null;
    message: string | null;
    url?: string | null;
}

function AccessManagerDialog({ header, children }: React.PropsWithChildren<{header: React.ReactNode;}>) {
    return <div className={VmAccessManagerDialogBody}>
        <div className={VmAccessManagerHeader}>
            {header}
        </div>
        {children}
    </div>
}
