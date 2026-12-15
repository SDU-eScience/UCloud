import * as React from "react";
import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {useParams} from "react-router-dom";
import {MainContainer} from "@/ui-components/MainContainer";
import {callAPI, useCloudAPI, useCloudCommand} from "@/Authentication/DataHook";
import {isJobStateTerminal, JobState, stateToTitle} from "./index";
import * as Heading from "@/ui-components/Heading";
import {usePage} from "@/Navigation/Redux";
import {copyToClipboard, displayErrorMessageOrDefault, shortUUID, timestampUnixMs, useEffectSkipMount} from "@/UtilityFunctions";
import {Box, Button, Card, ExternalLink, Flex, Icon, Input, Link, Truncate} from "@/ui-components";
import {buildQueryString} from "@/Utilities/URIUtilities";
import {deviceBreakpoint} from "@/ui-components/Hide";
import {Client, WSFactory} from "@/Authentication/HttpClientInstance";
import {dateToString, dateToTimeOfDayString} from "@/Utilities/DateUtilities";
import {pageV2Of} from "@/UtilityFunctions";
import {bulkRequestOf} from "@/UtilityFunctions";
import {
    api as JobsApi,
    Job,
    JobUpdate,
    JobStatus,
    ComputeSupport,
    DockerSupport,
    NativeSupport,
    VirtualMachineSupport,
    isSyncthingApp,
    OpenInteractiveSessionRequest,
    InteractiveSession
} from "@/UCloud/JobsApi";
import {BulkResponse, PageV2, compute} from "@/UCloud";
import {ResolvedSupport} from "@/UCloud/ResourceApi";
import PublicLinkApi, {PublicLink} from "@/UCloud/PublicLinkApi";
import {SillyParser} from "@/Utilities/SillyParser";
import {getProviderTitle} from "@/Providers/ProviderTitle";
import {classConcat, injectStyle} from "@/Unstyled";
import {ButtonClass} from "@/ui-components/Button";
import FileBrowse from "@/Files/FileBrowse";
import {addStandardDialog, LogOutput} from "@/UtilityComponents";
import TabbedCard, {TabbedCardTab} from "@/ui-components/TabbedCard";
import {useScrollToBottom} from "@/ui-components/ScrollToBottom";
import {ExternalStoreBase} from "@/Utilities/ReduxUtilities";
import {useTerminalEngine} from "@/Terminal/Engine";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import {WebSession} from "./Web";
import {RichSelect, RichSelectChildComponent} from "@/ui-components/RichSelect";
import {useDidUnmount} from "@/Utilities/ReactUtilities";
import * as JobViz from "@/Applications/Jobs/JobViz"
import {isVmNetworkValue, JobHeader, useResourcesById, VirtualMachineStatus, VmContentGrid, VmDetails, VmLayout, VmNetworkValue, VmTabBody} from "@/Applications/Jobs/VirtualMachines";
import {openCreateApplicationVariant} from "@/Applications/Jobs/CreateApplicationVariant";
import {BackgroundTask} from "@/Services/BackgroundTasks/BackgroundTask";
import {JobFolders} from "./VirtualMachineFolders";
import ReactModal from "react-modal";
import {CardClass} from "@/ui-components/Card";
import {largeModalStyle} from "@/Utilities/ModalUtilities";
import PrivateNetworkApi, {PrivateNetwork} from "@/UCloud/PrivateNetworkApi";
import NetworkIPApi, {NetworkIP} from "@/UCloud/NetworkIPApi";
import {retrieveNetworkReservations} from "../PrivateNetwork/Reservations";
import {IconButton} from "@/ui-components/IconButton";
import {ResourceBrowseHeaderControls} from "@/ui-components/ResourceBrowser";
import {RefreshButton} from "@/Navigation/UtilityBar";
import {IconName} from "@/ui-components/Icon";
import {PublicLinkBrowse} from "../PublicLinks/PublicLinkBrowse";
import {PrivateNetworkBrowse} from "../PrivateNetwork/PrivateNetworkBrowse";
import {NetworkIPBrowse} from "../NetworkIP/NetworkIPBrowse";
import Warning from "@/ui-components/Warning";
import {TooltipV2} from "@/ui-components/Tooltip";

export const jobCache = new class extends ExternalStoreBase {
    private cache: PageV2<Job> = {items: [], itemsPerPage: 100};
    private isDirty: boolean = false;

    public updateCache(page: PageV2<Job>, doClear = false) {
        this.isDirty = true;
        if (doClear) {
            this.cache = {items: [], itemsPerPage: 100};
        }

        const runningJobs = page.items.filter(it => it.status.state === "RUNNING");
        for (const job of runningJobs) {
            const duplicate = this.cache.items.find(it => it.id === job.id);
            if (duplicate) {
                duplicate.status = job.status;
            } else {
                this.cache.items.unshift(job);
            }
        }

        const endedJobs = page.items.filter(it => isJobStateTerminal(it.status.state));
        for (const endedJob of endedJobs) {
            const job = this.cache.items.find(it => it.id === endedJob.id);
            if (job) {
                this.cache.items = this.cache.items.filter(it => it.id !== job.id);
            }
        }

        this.cache.items = this.cache.items.sort((a, b) => b.createdAt - a.createdAt);

        this.emitChange();
    }

    public getSnapshot(): Readonly<PageV2<Job>> {
        if (this.isDirty) {
            this.isDirty = false;
            return this.cache = {items: this.cache.items, itemsPerPage: this.cache.itemsPerPage};
        }
        return this.cache;
    }
}();

// NOTE(Dan): WS calls don't currently have their types generated
interface JobsFollowResponse {
    updates: compute.JobUpdate[];
    log: LogMessage[];
    newStatus?: JobStatus;
    initialJob?: Job | null;
}

interface LogMessage {
    rank: number;
    stdout?: string | null;
    stderr?: string | null;
    channel?: string | null;
}

function useJobUpdates(job: Job | undefined, callback: (entry: JobsFollowResponse) => void): void {
    useEffect(() => {
        if (!job) return;

        const conn = WSFactory.open(
            "/jobs", {
            init: async conn => {
                await conn.subscribe({
                    call: "jobs.follow",
                    payload: {id: job.id},
                    handler: message => {
                        const streamEntry = message.payload as JobsFollowResponse;
                        callback(streamEntry);
                    }
                });
                conn.close();
            },
        });

        return () => {
            conn.close();
        };
    }, [job, callback]);
}

interface JobUpdates {
    updateQueue: compute.JobUpdate[];
    logQueue: LogMessage[];
    statusQueue: JobStatus[];

    subscriptions: (() => void)[];
}

function getBackend(job?: Job): string {
    return job?.status.resolvedApplication?.invocation.tool.tool?.description.backend ?? "";
}

export function View(props: {id?: string; embedded?: boolean;}): React.ReactNode {
    const id = props.id ?? useParams<{id: string}>().id!;
    return <JobView key={id} id={id} embedded={props.embedded} />;
}

function JobView(props: {id: string; embedded?: boolean;}): React.ReactNode {
    const id = props.id;

    const [jobFetcher, fetchJob] = useCloudAPI<Job | undefined>({noop: true}, undefined);
    const job = jobFetcher.data;
    const [interfaceTargets, setInterfaceTargets] = useState<InterfaceTarget[]>([]);
    const useFakeState = useMemo(() => localStorage.getItem("useFakeState") !== null, []);
    const [jobUpdates, setJobUpdates] = useState(job?.updates ?? []);

    if (!props.embedded) {
        usePage(`Job ${shortUUID(id)}`, SidebarTabId.COMPUTE);
    }

    const [status, setStatus] = useState<JobStatus | null>(null);
    const jobUpdateState = useRef<JobUpdates>({updateQueue: [], logQueue: [], statusQueue: [], subscriptions: []});
    const didUnmount = useDidUnmount();

    useEffect(() => {
        setStatus(null);
        setInterfaceTargets([]);
        setJobUpdates([]);
        jobUpdateState.current = {updateQueue: [], logQueue: [], statusQueue: [], subscriptions: []};
        fetchJob(JobsApi.retrieve({
            id,
            includeApplication: true,
            includeUpdates: true,
            includeSupport: true,
            includeProduct: true,
        }));
    }, [id]);

    const targetRequests = useMemo(() => {
        if (!job || job.id !== id) return {requestsToMake: [], fixedTargets: []};
        return findTargetRequests(job, status?.state ?? job.status.state);
    }, [id, job?.id, jobUpdates.length, status?.state]);

    const targetRequestsKey = useMemo(() => {
        const reqs = targetRequests.requestsToMake.map(r => `${r.sessionType}:${r.rank}:${r.target ?? ""}`).join("|");
        const fixed = targetRequests.fixedTargets.map(f => `${f.type}:${f.rank}:${f.target ?? ""}:${f.link ?? ""}`).join("|");
        return `${reqs}#${fixed}`;
    }, [targetRequests]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const targets = await resolveInterfaceTargets(targetRequests);
            if (!cancelled && !didUnmount.current) {
                setInterfaceTargets(targets);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [id, job?.id, targetRequestsKey]);

    useEffect(() => {
        if (useFakeState) {
            const t = setInterval(() => {
                const jobState = (window["fakeState"] as JobState | undefined) ??
                    (localStorage.getItem("fakeState") as JobState | null) ??
                    status?.state;

                if (jobState) {
                    setStatus({
                        state: jobState,
                        startedAt: timestampUnixMs(),
                        jobParametersJson: {}
                    });
                }

                for (let i = 0; i < (job?.specification?.replicas ?? 1); i++) {
                    jobUpdateState.current.logQueue.push({
                        rank: i,
                        stdout: `[Node ${i + 1}] Test message: ${timestampUnixMs()}\n`
                    });
                }
                jobUpdateState.current.subscriptions.forEach(it => it());
            }, 100);

            return () => {
                clearInterval(t);
            };
        } else {
            return () => {
                // Do nothing
            };
        }
    }, [status]);

    useEffect(() => {
        /* NOTE(jonas): Attempt to fix not transitioning to the initial state */
        if (job?.status != null) setStatus(s => s ?? job.status);
    }, [job]);

    useEffect(() => {
        // This seems like irrelevant code?
        // Used to fetch creditsCharged when job finishes.
        if (isJobStateTerminal(status?.state ?? "RUNNING") && job?.status.state !== status?.state) {
            fetchJob(JobsApi.retrieve({
                id,
                includeApplication: true,
                includeUpdates: true,
                includeProduct: true,
            }));
        }
    }, [status?.state])

    useEffect(() => {
        jobUpdateState.current.subscriptions.push(() => {
            const s = jobUpdateState.current;
            while (true) {
                const e = s.statusQueue.pop();
                if (e === undefined) break;

                if (!useFakeState) {
                    setStatus(e);
                } else {
                    console.log("Wanted to switch status, but didn't. " +
                        "Remove localStorage useFakeState if you wish to use real status.");
                }
            }
        });
    }, [id]);

    const jobUpdateListener = useCallback((e: JobsFollowResponse) => {
        if (!e) return;
        const s = jobUpdateState.current;

        if (e.initialJob) {
            const alreadySeenUpdates = job?.updates ?? [];
            const initialJobUpdates = e.initialJob.updates;
            for (const update of initialJobUpdates) {
                const seen = alreadySeenUpdates.some(it => it.timestamp == update.timestamp &&
                    it.status == update.status && it.state == update.state && it.outputFolder == update.outputFolder);

                if (!seen) {
                    s.updateQueue.push(update);
                    job?.updates?.push(update);

                    if (job && update.outputFolder) {
                        const j = {...job};
                        j.output = {outputFolder: update.outputFolder};
                        jobCache.updateCache(pageV2Of(j));
                        jobFetcher.data = j;
                    }

                    if (job && update.state && (update.state === "RUNNING" || isJobStateTerminal(update.state))) {
                        const j = {...job};
                        j.status.state = update.state;
                        jobCache.updateCache(pageV2Of(j));
                    }
                }
            }
        }

        if (e.log) {
            for (const msg of e.log) {
                s.logQueue.push(msg);
            }
        }

        if (e.updates) {
            for (const update of e.updates) {
                s.updateQueue.push(update);
                job?.updates?.push(update);

                if (job && update.outputFolder) {
                    const j = {...job};
                    j.output = {outputFolder: update.outputFolder};
                    jobCache.updateCache(pageV2Of(j));
                    jobFetcher.data = j;
                }

                if (job && update.state && (update.state === "RUNNING" || isJobStateTerminal(update.state))) {
                    const j = {...job};
                    j.status.state = update.state;
                    jobCache.updateCache(pageV2Of(j));
                }
            }
        }

        if (e.newStatus) {
            s.statusQueue.push(e.newStatus);
        }

        setJobUpdates([...(job?.updates ?? [])]);

        s.subscriptions.forEach(it => it());
    }, [job]);

    const isVirtualMachine = status?.resolvedApplication?.invocation.tool?.tool?.description.backend === "VIRTUAL_MACHINE";

    useJobUpdates(job, jobUpdateListener);

    const stream = useMemo(() => new JobViz.StreamProcessor(), [id]);

    if (jobFetcher.error !== undefined) {
        return <MainContainer main={<Heading.h2>An error occurred</Heading.h2>} />;
    }

    if (isVirtualMachine && job && status) {
        const vm = <VirtualMachineStatus
            job={job}
            status={status}
            interfaceTargets={interfaceTargets}
            defaultInterfaceName={targetRequests.defaultName}
            updates={jobUpdates}
            updatesState={jobUpdateState}
        />;
        if (props.embedded) return vm;
        return <MainContainer main={vm} />;
    }

    const main = (
        <div className={VmLayout}>
            {!job || !status ? null : <JobHeader job={job} effectiveState={status.state} status={status} stateTitle={stateToTitle(status.state)}>
                <RunningButtonGroup status={status} job={job} interfaceLinks={interfaceTargets} defaultInterfaceName={targetRequests.defaultName} />
                <CancelButton job={job} state={status.state} />
                <RunAgainButton job={job} state={status.state} />
            </JobHeader>}
            <div className={VmContentGrid}>
                {!job || !status ? null : (<>
                    {status.state === "IN_QUEUE" ? (
                        <QueueContent job={job} jobUpdateState={jobUpdateState} />
                    ): null}

                    {status.state === "RUNNING" ?
                        <RunningContent
                            job={job}
                            state={jobUpdateState}
                            status={status}
                            stream={stream}
                    /> : null}
                    {isJobStateTerminal(status.state) ?
                        <CompletedContent job={job} state={jobUpdateState} />
                        : null}
                </>)}
            </div>
            {status && isJobStateTerminal(status.state) && job ? <OutputFiles key={job.id} job={job} /> : null}
        </div>
    );

    if (props.embedded) return main;
    return <MainContainer main={main} />;
}

function QueueContent({job, jobUpdateState}: {job: Job; jobUpdateState: React.RefObject<JobUpdates>}) {
    return <TabbedCard>
        <TabbedCardTab icon={"heroChatBubbleBottomCenter"} name={"Messages"}>
            <ProviderUpdates key={job.id} job={job} state={jobUpdateState} addOverflow={true} />
        </TabbedCardTab>
    </TabbedCard>
}

const CompletedContent: React.FunctionComponent<{
    job: Job;
    state: React.RefObject<JobUpdates>;
}> = ({job, state}) => {
    return <TabbedCard>
        <TabbedCardTab icon={"heroChatBubbleBottomCenter"} name={"Messages"}>
            <ProviderUpdates key={job.id} job={job} state={state} addOverflow={false} />
        </TabbedCardTab>
    </TabbedCard>
};

function PublicLinkEntry({id}: {id: string}): React.ReactNode {
    const [publicLink] = useCloudAPI<PublicLink | null>(PublicLinkApi.retrieve({id}), null);
    if (!id.startsWith("fake-") && publicLink.data == null) return <div />
    let domain: string;
    if (id.startsWith("fake")) {
        domain = "https://fake-public-link.example.com";
    } else if (publicLink.data == null) {
        return <li />;
    } else {
        domain = publicLink.data.specification.domain;
    }

    const httpDomain = domain.startsWith("https://") ? domain : "https://" + domain;
    return <a target={"_blank"} title={domain} href={httpDomain}>{domain}</a>;
}

function jobApplicationTitle(job: Job): string {
    return job.status.resolvedApplication?.metadata?.flavorName ??
        job.status.resolvedApplication?.metadata?.title ??
        job.specification.application.name;
}

function isSupported(jobBackend: string | undefined, support: ComputeSupport | undefined, flag: keyof DockerSupport | keyof NativeSupport | keyof VirtualMachineSupport): boolean {
    switch (jobBackend) {
        case "DOCKER":
            return support?.docker[flag] === true;
        case "VIRTUAL_MACHINE":
            return support?.virtualMachine[flag] === true;
        case "NATIVE":
            return support?.native[flag] === true;
        default: {
            console.log(`Unhandled job backend: ${jobBackend}`)
            return false;
        }
    }
}

const InterfaceSelectorTrigger = injectStyle("interface-selector-trigger", k => `
    ${k} {
        position: relative;
        width: 35px;
        height: 35px;
        border-radius: 8px;
        user-select: none;
        -webkit-user-select: none;
        background: var(--primaryMain);
        box-shadow: inset 0 .0625em .125em rgba(10,10,10,.05);
        padding: 6px;
        border-top-left-radius: 0px;
        border-bottom-left-radius: 0px;
    }

    ${k}:hover {
        background: var(--primaryDark);
    }

    ${k}[data-omit-border="true"] {
        border: unset;
    }

    ${k} > svg {
        color: var(--primaryContrast);
        position: absolute;
        bottom: 9px;
        right: 10px;
        height: 16px;
    }
`);

function parseUpdatesForAccess(updates: JobUpdate[]): ParsedSshAccess | null {
    for (let i = updates.length - 1; i >= 0; i--) {
        const status = updates[i].status;
        if (!status) continue;

        // NOTE(Dan): we need to split on the lines to deal with AAU OpenStack provider.
        const messages = status.split("\n");
        for (const message of messages) {
            if (message.startsWith("SSH:")) {
                // Standardized SSH access update
                const parser = new SillyParser(message);
                parser.consumeToken("SSH:");

                let peek: string;
                let success = false;
                let command: string | null = null;
                let sshMessage: string | null = null;

                const status = parser.consumeWord();
                if (status === "Connected!") {
                    success = true;
                } else if (status === "Failure!") {
                    success = false;
                } else {
                    continue;
                }

                if (success) {
                    peek = parser.peekWord();
                    if (peek === "Available") {
                        parser.consumeToken("Available");
                        parser.consumeToken("at:");
                        parser.consumeWhitespace();
                        command = parser.remaining();
                    }
                }

                return {success, command, message: sshMessage};
            }
        }
    }
    return null;
}

interface InterfaceTarget {
    rank: number,
    type: "WEB" | "VNC";
    target?: string,
    port?: number,
    link?: string,
    defaultName?: string | null,
    tls?: boolean,
    removed?: boolean,
}

function normalizeDynamicTargetKey(rank: number, target?: string): string {
    const lower = (target ?? "").toLowerCase().trim();
    let safe = "";
    let lastWasHyphen = false;
    for (const ch of lower) {
        if (ch.charCodeAt(0) > 127) continue;
        if (/\s/.test(ch)) {
            if (!lastWasHyphen) {
                safe += "-";
                lastWasHyphen = true;
            }
        } else if (/[a-z0-9-]/.test(ch)) {
            safe += ch;
            lastWasHyphen = false;
        }
    }
    if (lastWasHyphen && safe.endsWith("-")) {
        safe = safe.slice(0, -1);
    }
    return `${rank}/${safe}`;
}

interface TerminalTarget {
    jobId: string,
    rank: number,
}

interface TargetRequests {
    requestsToMake: OpenInteractiveSessionRequest[];
    fixedTargets: InterfaceTarget[];
    defaultName?: string;
}

function findTargetRequests(job: Job, state: JobState): TargetRequests {
    let requestsToMake: OpenInteractiveSessionRequest[] = [];
    const fixedTargets: InterfaceTarget[] = [];
    let defaultName: string | undefined;

    const appType = getAppType(job);
    const backendType = getBackend(job);
    const support = job.status.resolvedSupport ?
        (job.status.resolvedSupport! as ResolvedSupport<never, ComputeSupport>).support : undefined;
    const isVirtualMachine =
        job.status?.resolvedApplication?.invocation.tool?.tool?.description.backend === "VIRTUAL_MACHINE";
    const canShowVnc = (appType === "VNC" || isVirtualMachine) && isSupported(backendType, support, "vnc");
    const canShowWeb = (appType === "WEB") && isSupported(backendType, support, "web");

    const dynamicTargetsByKey = new Map<string, InterfaceTarget>();

    for (let i = 0; i < job.updates.length; i++) {
        const status = job.updates[i].status;
        if (!status) continue;

        const messages = status.split("\n");
        for (const message of messages) {
            if (message.startsWith("Target: ")) {
                try {
                    const parsedTarget = JSON.parse(message.substring("Target: ".length)) as InterfaceTarget;
                    if (parsedTarget.defaultName != null) {
                        defaultName = parsedTarget.defaultName;
                        continue;
                    }
                    const key = normalizeDynamicTargetKey(parsedTarget.rank, parsedTarget.target);
                    if (parsedTarget.removed || (parsedTarget.port != null && parsedTarget.port <= 0)) {
                        dynamicTargetsByKey.delete(key);
                    } else {
                        dynamicTargetsByKey.set(key, parsedTarget);
                    }
                } catch {
                    continue;
                }
            }
        }
    }

    for (const parsedTarget of dynamicTargetsByKey.values()) {
        const canShowDynVnc = (parsedTarget.type === "VNC" || isVirtualMachine) && isSupported(backendType, support, "vnc");
        const canShowDynWeb = (parsedTarget.type === "WEB") && isSupported(backendType, support, "web");

        if (canShowDynWeb && state === "RUNNING") {
            requestsToMake.push({
                sessionType: "WEB",
                id: job.id,
                rank: parsedTarget.rank,
                target: parsedTarget.target,
            });
        } else if (canShowDynVnc && state === "RUNNING") {
            fixedTargets.push({
                target: parsedTarget.target,
                rank: parsedTarget.rank,
                type: "WEB",
                link: `/applications/vnc/${job.id}/${parsedTarget.rank}?hide-frame`
            });
        }
    }

    if (canShowWeb && state === "RUNNING") {
        requestsToMake = requestsToMake.concat(Array(job.specification.replicas)
            .fill(0).map((_, i) => ({sessionType: 'WEB', id: job.id, rank: i} as OpenInteractiveSessionRequest)));
    }

    if (canShowVnc && state === "RUNNING") {
        fixedTargets.push({rank: 0, type: "VNC", link: `/applications/vnc/${job.id}/0?hide-frame`} as InterfaceTarget);
    }

    return {requestsToMake, fixedTargets, defaultName};
}

async function resolveInterfaceTargets(request: TargetRequests): Promise<InterfaceTarget[]> {
    const result: InterfaceTarget[] = [...request.fixedTargets];

    if (request.requestsToMake.length > 0) {
        try {
            const sessionResult = await callAPI<BulkResponse<InteractiveSession>>(
                JobsApi.openInteractiveSession(bulkRequestOf(...request.requestsToMake))
            );
            let i = 0;
            for (const res of sessionResult?.responses ?? []) {
                const webSession = (res.session as WebSession);
                result.push({
                    target: request.requestsToMake[i].target ?? undefined,
                    rank: webSession.rank,
                    type: "WEB",
                    link: webSession.redirectClientTo,
                });
                i++;
            }
        } catch (e) {
            console.warn(e);
        }
    }

    return result;
}

const RunningContent: React.FunctionComponent<{
    job: Job;
    state: React.RefObject<JobUpdates>;
    status: JobStatus;
    stream: JobViz.StreamProcessor
}> = ({job, state, status, stream}) => {
    const [commandLoading, invokeCommand] = useCloudCommand();
    const [expiresAt, setExpiresAt] = useState(status.expiresAt);
    const backendType = getBackend(job);
    const messagesRef = useRef<HTMLDivElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    useScrollToBottom(scrollRef);
    useScrollToBottom(messagesRef);
    const extendJob = useCallback(async (duration: number) => {
        if (!commandLoading && expiresAt) {
            const previousExpiresAt = expiresAt;
            const optimisticExpiresAt = previousExpiresAt + (3600 * 1000 * duration);
            setExpiresAt(optimisticExpiresAt);
            try {
                await invokeCommand(JobsApi.extend(bulkRequestOf({
                    jobId: job.id,
                    requestedTime: {hours: duration, minutes: 0, seconds: 0}
                })), {defaultErrorHandler: false});
            } catch (e) {
                setExpiresAt(current => current === optimisticExpiresAt ? previousExpiresAt : current);
                displayErrorMessageOrDefault(e, "Failed to extend job.");
            }
        }
    }, [job.id, commandLoading, expiresAt]);

    useEffectSkipMount(() => {
        setExpiresAt(status.expiresAt);
    }, [status.expiresAt]);

    useEffect(() => {
        const logListener = () => {
            const s = state.current;
            if (!s) return;

            const newLogQueue: LogMessage[] = [];
            for (const l of s.logQueue) {
                if (l.channel === "ui" || l.channel === "data") {
                    const text = l.stdout ?? l.stderr ?? "";
                    stream.accept(text);
                } else if (l.channel != null) {
                    stream.acceptGenericData(l.stdout ?? l.stderr ?? "", l.channel);
                } else {
                    newLogQueue.push(l);
                }
            }

            s.logQueue = newLogQueue;
        };

        state.current?.subscriptions?.push(logListener);
        logListener();
    }, [job.id]);

    const support = job.status.resolvedSupport ?
        (job.status.resolvedSupport! as ResolvedSupport<never, ComputeSupport>).support : undefined;
    const supportsExtension = isSupported(backendType, support, "timeExtension");
    const supportsLogs = isSupported(backendType, support, "logs");

    const sshAccess: ParsedSshAccess | null = useMemo(() => {
        const res = parseUpdatesForAccess(job.updates);
        if (res) {
            res.url = transformToSSHUrl(res.command);
            return res;
        }
        if (localStorage.getItem("fakeSsh")) {
            return {
                success: true,
                command: "ssh example@ssh.example.com -P 41231",
                message: "SSH configured successfully",
                aauLegacy: false,
            }
        } else {
            return null;
        }
    }, [job.id, job.updates.length]);

    const resources = job.specification.resources ?? [];
    const ingresses = useMemo(() => {
        return resources.filter(it => it.type === "ingress") as compute.AppParameterValueNS.Ingress[];
    }, [resources]);
    const privateNetworks = useMemo(() => {
        return resources.filter(isVmNetworkValue);
    }, [resources]);
    const publicIps = useMemo(() => {
        return resources.filter(it => it.type === "network") as compute.AppParameterValueNS.Network[];
    }, [resources]);

    if (localStorage.getItem("fakeLinks")) {
        ingresses.push({
            id: "fake-link",
            type: "ingress"
        });
    }

    return <>
        <TabbedCard
            rightControls={(!expiresAt || !supportsExtension) && !localStorage.getItem("useFakeState") ? null : <>
                {/* TODO(Jonas): Change to dropdown like for terminals? */}
                <dt style={{marginRight: "-26px"}}>Extend allocation (hours)</dt>
                <dd>
                    <Flex gap="8px">
                        <Button onClick={() => extendJob(1)}>+1</Button>
                        <Button onClick={() => extendJob(8)}>+8</Button>
                        <Button onClick={() => extendJob(24)}>+24</Button>
                    </Flex>
                </dd>
            </>}>
            <TabbedCardTab icon={"heroClock"} name={"Time allocation"}>
                <div className={VmTabBody}>
                    <div className={classConcat(VmDetails, FixedDescriptionsHeight)}>
                        <dt>Job submitted at</dt>
                        <dd>{dateToString(job.createdAt)}</dd>
                        <dt>Job
                            start: </dt><dd>{status.startedAt ? dateToString(status.startedAt) : "Not started yet"}</dd>
                        {!expiresAt && !localStorage.getItem("useFakeState") ? null :
                            <>
                                <dt>Job expiry: </dt><dd>{dateToString(expiresAt ?? timestampUnixMs())}</dd>
                                <dt>Time remaining: </dt><dd><TimeLeft expiresAt={expiresAt ?? -1} /></dd>
                            </>
                        }
                    </div>
                </div>
            </TabbedCardTab>
        </TabbedCard>

        <Access
            sshAccess={sshAccess}
            job={job}
            ingresses={ingresses}
            privateNetworks={privateNetworks}
            publicIps={publicIps}
        />

        <JobFolders
            jobId={job.id}
            providerId={job.specification.product.provider}
            parameters={job.specification.parameters}
            resources={job.specification.resources ?? []}
            readonly
        />

        <TabbedCard style={{flexBasis: "600px"}}>
            <StandardPanelBody>
                <JobViz.Renderer
                    processor={stream}
                    windows={[JobViz.WidgetWindow.WidgetWindowMain, JobViz.WidgetWindow.WidgetWindowAux1, JobViz.WidgetWindow.WidgetWindowAux2]}
                    tabsOnly={true}
                />
            </StandardPanelBody>
        </TabbedCard>

        <TabbedCard style={{flexBasis: "600px"}}>
            <StandardPanelBody divRef={messagesRef}>
                <TabbedCardTab icon={"heroChatBubbleBottomCenter"} name={"Messages"}>
                    <ProviderUpdates key={job.id} job={job} state={state} addOverflow={false} />
                </TabbedCardTab>
            </StandardPanelBody>
        </TabbedCard>

        {!supportsLogs ? null :
            <TabbedCard>
                <Box divRef={scrollRef}>
                    {Array(job.specification.replicas).fill(0).map((_, i) =>
                        <RunningJobRank key={i} job={job} rank={i} state={state} />
                    )}
                </Box>
            </TabbedCard>
        }
    </>;
};

/*
 *  tests:
    console.log(transformToSSHUrl("foobar baz -p bar"), "invalid");
    console.log(transformToSSHUrl("ssh baz -p bar"), "invalid");
    console.log(transformToSSHUrl("ssh -p bar"), "invalid");
    console.log(transformToSSHUrl("ssh baz 200"), "invalid");
    console.log(transformToSSHUrl("ssh baz bar"), "invalid");
    console.log(transformToSSHUrl("ssh ssh.example.com -P 41231"), "valid");
    console.log(transformToSSHUrl("ssh example@ssh.example.com -P 41231"), "valid")
*/
function transformToSSHUrl(command?: string | null): `ssh://${string}:${number}` | null {

    if (!command) return null;
    const parser = new SillyParser(command);

    // EXAMPLE:
    // ssh ucloud@ssh.cloud.sdu.dk -p 1234

    if (parser.consumeWord().toLocaleLowerCase() !== "ssh") {
        return null;
    }

    const hostname = parser.consumeWord();

    if (!hostname || hostname.toLocaleLowerCase() === "-p") return null;

    let portNumber = 22; // Note(Jonas): Fallback value if none present.

    const portFlag = parser.consumeWord();

    if (portFlag.toLocaleLowerCase() === "-p") {
        const portNumberString = parser.consumeWord();
        const parsed = parseInt(portNumberString, 10);
        if (isNaN(parsed)) return null;
        portNumber = parsed;
    } else {
        if (portFlag !== hostname) return null; // Note(Jonas): Is the last parsed word already read, so this is repeated?
    }

    // Fallback port 22
    return `ssh://${hostname}:${portNumber}`;
}

const StandardPanelBody: React.FunctionComponent<React.PropsWithChildren<{
    divRef?: React.RefObject<HTMLDivElement | null>;
}>> = ({divRef, children}) => {
    return <div style={{height: "165px", overflowY: "auto"}} ref={divRef}>{children}</div>;
};

function TimeLeft({expiresAt}: {expiresAt: number}) {
    const calculateTimeLeft = useCallback((expiresAt: number | undefined) => {
        if (!expiresAt) return {hours: 0, minutes: 0, seconds: 0};

        const now = new Date().getTime();
        const difference = expiresAt - now;

        if (difference < 0) return {hours: 0, minutes: 0, seconds: 0};

        return {
            hours: Math.floor(difference / 1000 / 60 / 60),
            minutes: Math.floor((difference / 1000 / 60) % 60),
            seconds: Math.floor((difference / 1000) % 60)
        }
    }, []);

    const [timeLeft, setTimeLeft] = useState(calculateTimeLeft(expiresAt));

    useEffect(() => {
        setTimeout(() => {
            setTimeLeft(calculateTimeLeft(expiresAt));
        }, 1000);
    });


    return (timeLeft.hours < 10 ? "0" + timeLeft.hours : timeLeft.hours) +
        ":" + (timeLeft.minutes < 10 ? "0" + timeLeft.minutes : timeLeft.minutes) +
        ":" + (timeLeft.seconds < 10 ? "0" + timeLeft.seconds : timeLeft.seconds)
}

const RunningJobRankWrapper = injectStyle("running-job-rank-wrapper", k => `
    ${k} {
        --termHeight: max(320px, calc(50vh - 60px));
        margin-top: 16px;
        margin-bottom: 16px;
    }

    ${k}[data-has-replicas="true"] {
        --termHeight: max(300px, calc(50vh - 113px));
    }

    ${k} .rank {
        text-align: center;
        width: 100%;
        flex-direction: column;
    }

    ${k} .term {
        height: var(--termHeight);
        width: 100%;
        background: var(--backgroundCard);
    }

    ${k} .buttons {
        display: flex;
        flex-direction: column;
    }

    ${k} .buttons .${ButtonClass} {
        margin-top: 8px;
        width: 100%;
    }

    ${deviceBreakpoint({minWidth: "1001px"})} {
        ${k}.expanded {
            height: 80vh;
        }

        ${k}.expanded .term {
            grid-row: 1;
            grid-column: 2 / 4;
        }

        ${k}.expanded .buttons {
            grid-row: 2;
            grid-column: 2 / 4;
        }
    }

    ${deviceBreakpoint({maxWidth: "1000px"})} {
        ${k}{
            grid-template-columns: 1fr !important;
        }

        ${k} .term {
            height: 400px;
        }

        ${k} .expand-btn {
            display: none;
        }
    }
`);

export const FixedDescriptionsHeight = injectStyle("fixed-descriptions-height", k => `
    ${k} dd, ${k} dt {
        height: 27px;
    }
`);

const RunningJobRank: React.FunctionComponent<{
    job: Job,
    rank: number,
    state: React.RefObject<JobUpdates>,
}> = ({job, rank, state}) => {
    const {termRef, handle: terminal} = useTerminalEngine({
        autofit: true,
        readOnly: true,
        theme: "surface",
        preventFocusScroll: true,
    });

    useEffect(() => {
        const listener = () => {
            const s = state.current;
            if (!s) return;

            const newLogQueue: LogMessage[] = [];
            for (const l of s.logQueue) {
                if (l.channel == null && l.rank === rank) {
                    if (l.stderr != null) terminal.appendText(l.stderr);
                    if (l.stdout != null) terminal.appendText(l.stdout);
                } else {
                    newLogQueue.push(l);
                }
            }

            s.logQueue = newLogQueue;
        };
        state.current?.subscriptions?.push(listener);
        listener();
    }, [job.id, rank, terminal]);

    const hasMultipleNodes = job.specification.replicas > 1;

    return <TabbedCardTab icon={"heroServer"} name={`Node ${rank + 1}`}>
        <div className={RunningJobRankWrapper} data-has-replicas={hasMultipleNodes}>
            <div ref={termRef} className="term" />
        </div>
    </TabbedCardTab>
};

function jobStateToText(state: JobState) {
    switch (state) {
        case "EXPIRED":
            return "reached its time limit";
        case "FAILURE":
            return "failed"
        case "SUCCESS":
            return "completed";
        case "SUSPENDED":
            return "been suspended";
        default:
            return "";
    }
}

const UNKNOWN_APP_NAME = "unknown";

const CompletedText: React.FunctionComponent<{job: Job, state: JobState}> = ({job, state}) => {
    const app = job.specification.application;
    const isUnknownApp = app.name === UNKNOWN_APP_NAME;
    return <Flex flexDirection={"column"} flexGrow={1}>
        <Heading.h2>Your job has {jobStateToText(state)}</Heading.h2>
        {state === "FAILURE" ?
            <Heading.h3>
                UCloud might be operating at full capacity at the moment.
                See <ExternalLink href={"https://status.cloud.sdu.dk"}>status.cloud.sdu.dk</ExternalLink> for more
                information.
            </Heading.h3> :
            null
        }
        <Heading.h3>
            {isUnknownApp ? null : <>
                {jobApplicationTitle(job)}
                {" "}{job.specification.application.version}{" "}
                {job.specification.name ? <>for <i>{job.specification.name}</i></> : null}
            </>}
            {" "}(ID: {shortUUID(job.id)})
        </Heading.h3>
        <Box flexGrow={1} />
    </Flex>;
};

function OutputFiles({job}: React.PropsWithChildren<{job: Job}>): React.ReactNode {
    const outputFolder = job.output?.outputFolder;
    if (!outputFolder) {
        console.warn("No output folder found. Showing nothing.");
        return null;
    }

    return <Card p={"0px"} minHeight={"500px"}>
        <FileBrowse
            opts={{
                initialPath: outputFolder,
                managesLocalProject: true,
                embedded: {hideFilters: true, disableKeyhandlers: false}
            }}
        />
    </Card>;
}

function getAppType(job: Job): string {
    return job.status.resolvedApplication!.invocation.applicationType;
}

const InterfaceLinkRow: RichSelectChildComponent<SearchableInterfaceTarget> = ({element, dataProps, onSelect}) => {
    if (!element) return null;

    return <Box {...dataProps}>
        <Link
            to={element.link ?? ""}
            key={element.link ?? (element.rank + (element.port?.toString() ?? ""))}
            target={"_blank"}
        >
            <Flex
                gap="5px"
                alignItems={"center"}
                p={8}
            >
                <Icon name="heroArrowTopRightOnSquare" />
                <Truncate>{element.target ?? element.defaultName ?? "Open interface"}</Truncate>

                {!element.showNode ? null :
                    <div style={{color: "var(--textSecondary)"}}>
                        Node {element.rank + 1}
                    </div>
                }
            </Flex>
        </Link>
    </Box>;
}

const InterfaceLinkSelectedRow: RichSelectChildComponent<SearchableInterfaceTarget> = () => {
    return <div className={InterfaceSelectorTrigger}>
        <Icon name="heroChevronDown" />
    </div>;
}

const TerminalLinkRow: RichSelectChildComponent<SearchableTerminalTarget> = ({element}) => {
    if (!element) return null;

    return <Link to={`/applications/shell/${element.jobId}/${element.rank}?hide-frame`} target={"_blank"}>
        <Flex
            gap="5px"
            alignItems={"center"}
            p={8}
        >
            <Icon name="heroCommandLine" />
            <Truncate>Node {element.rank + 1}</Truncate>
        </Flex>
    </Link>;
}

const TerminalLinkSelectedRow: RichSelectChildComponent<SearchableTerminalTarget> = () => {
    return <div className={InterfaceSelectorTrigger}>
        <Icon name="heroChevronDown" />
    </div>;
}

type SearchableInterfaceTarget = (InterfaceTarget & {searchString: string; showNode: boolean;})
type SearchableTerminalTarget = (TerminalTarget & {searchString: string;})

const RunningButtonGroup: React.FunctionComponent<{
    job: Job;
    interfaceLinks: InterfaceTarget[];
    defaultInterfaceName?: string;
    status: JobStatus;
}> = ({job, interfaceLinks, defaultInterfaceName, status}) => {
    const hasMultipleNodes = job.specification.replicas > 1;
    const jobAuditLogIsEnabled = job.status.resolvedApplication?.invocation.jobAuditLogIsEnabled
    const terminalLinks: TerminalTarget[] = Array.from(Array(job.specification.replicas).keys()).map(rank => ({
        jobId: job.id,
        rank: rank,
    }));

    const backendType = getBackend(job);
    const support = job.status.resolvedSupport ?
        (job.status.resolvedSupport! as ResolvedSupport<never, ComputeSupport>).support : undefined;
    const supportTerminal = !jobAuditLogIsEnabled && isSupported(backendType, support, "terminal");

    let defaultInterfaceId = interfaceLinks.findIndex(link => !link.target && link.rank === 0);

    if (defaultInterfaceId < 0) {
        defaultInterfaceId = interfaceLinks.findIndex(it => !it.target);

        if (defaultInterfaceId < 0) {
            defaultInterfaceId = 0
        }
    }

    const searchableInterfaceLinks: SearchableInterfaceTarget[] = interfaceLinks
        .filter(it => it !== interfaceLinks[defaultInterfaceId])
        .map(it => {
            const isDouble = interfaceLinks.filter(existing => it.target === existing.target).length > 1;

            return {
                searchString: it.target + " " + (it.rank + 1),
                showNode: isDouble,
                defaultName: defaultInterfaceName,
                ...it
            };
        });

    const searchableTerminalLinks: SearchableTerminalTarget[] = terminalLinks
        .filter(it => it.rank > 0)
        .map(it => ({
            searchString: (it.rank + 1).toString(), ...it
        }));

    const onInterfaceSelect = useCallback((target: SearchableInterfaceTarget) => {
        window.open(target.link, "_blank");
    }, []);

    const onTerminalSelect = useCallback((target: SearchableTerminalTarget) => {
        window.open(`/applications/shell/${target.jobId}/${target.rank}?hide-frame`, "_blank");
    }, []);

    if (status.state !== "RUNNING") return null;
    return <Flex gap="8px">
        <SaveAsFlavorButton job={job} state={status.state} />
        {!supportTerminal ? null : (
            <Flex>
                <Link to={`/applications/shell/${job.id}/0?hide-frame`} target={"_blank"}>
                    <Button attachedLeft={hasMultipleNodes} width={hasMultipleNodes ? "210px" : "150px"}>
                        <Icon name="heroCommandLine" />
                        <div>
                            <Truncate>
                                Open terminal{hasMultipleNodes ? ` (Node 1)` : null}
                            </Truncate>
                        </div>
                    </Button>
                </Link>
                {!hasMultipleNodes ? null :
                    <RichSelect
                        items={searchableTerminalLinks}
                        keys={["searchString"]}
                        RenderRow={TerminalLinkRow}
                        FullRenderSelected={TerminalLinkSelectedRow}
                        onSelect={onTerminalSelect}
                    />
                }
            </Flex>
        )}

        {interfaceLinks.length < 1 ? null : (
            <Flex>
                <Link to={interfaceLinks[defaultInterfaceId]?.link ?? ""}
                    aria-disabled={!interfaceLinks[defaultInterfaceId]} target={"_blank"}>
                    <Button attachedLeft={interfaceLinks.length > 1} disabled={!interfaceLinks[defaultInterfaceId]} width={hasMultipleNodes ? "220px" : "160px"}>
                        <Icon name="heroArrowTopRightOnSquare" />
                        <Truncate>
                            {interfaceLinks[defaultInterfaceId]?.target ?? (defaultInterfaceName ?? "Open interface" + (hasMultipleNodes ? ` (Node 1)` : ""))}
                        </Truncate>
                    </Button>
                </Link>
                {interfaceLinks.length <= 1 ? null :
                    <RichSelect
                        items={searchableInterfaceLinks}
                        keys={["searchString"]}
                        RenderRow={InterfaceLinkRow}
                        FullRenderSelected={InterfaceLinkSelectedRow}
                        onSelect={onInterfaceSelect}
                    />
                }
            </Flex>
        )}
    </Flex>
};

const CancelButton: React.FunctionComponent<{
    job: Job,
    state: JobState,
}> = ({job, state}) => {
    const [loading, invokeCommand] = useCloudCommand();
    const onTerminate = useCallback(async () => {
        if (!loading) {
            await invokeCommand(JobsApi.terminate(bulkRequestOf({id: job.id})));
        }
    }, [loading, job.id]);

    const confirmTermination = useCallback(() => {
        if (state === "IN_QUEUE") {
            addStandardDialog({
                title: "Cancel reservation?",
                message: "This will remove the job reservation from the queue.",
                confirmText: "Cancel",
                cancelText: "Dismiss",
                confirmButtonColor: "errorMain",
                cancelButtonColor: "secondaryMain",
                onConfirm: onTerminate,
            });
        } else {
            addStandardDialog({
                title: "Stop application?",
                message: "The current job will be terminated and cannot be resumed.",
                confirmText: "Stop",
                cancelText: "Dismiss",
                confirmButtonColor: "errorMain",
                cancelButtonColor: "secondaryMain",
                onConfirm: onTerminate,
            });
        }
    }, [state]);

    if (isJobStateTerminal(state)) return null;

    // TODO(Jonas): Small prompt instead.
    return <Button color={"errorMain"} onClick={confirmTermination}>
        <Icon name={"heroTrash"} mr="8px" />
        {state !== "IN_QUEUE" ? "Stop application" : "Cancel reservation"}
    </Button>;
};

const ProviderUpdates: React.FunctionComponent<{
    job: Job;
    state: React.RefObject<JobUpdates>;
    addOverflow: boolean;
}> = ({job, state, addOverflow}) => {
    const [updates, setUpdates] = useState<string[]>([])

    const appendUpdate = useCallback((update: JobUpdate) => {
        if (update.status && update.status.startsWith("SSH:")) return;
        if (update.status && update.status.startsWith("Target:")) return;

        if (!update.status && !update.state) {
            setUpdates(u => {
                let text = `[${dateToTimeOfDayString(update.timestamp)}] `;
                text += job.owner.createdBy;
                text += " has requested ";
                text += job.specification.replicas;
                text += "x ";
                text += job.specification.product.id;
                text += " from ";
                text += getProviderTitle(job.specification.product.provider);
                text += "\n";

                return [...u, text];
            });
        } else if (update.status) {
            setUpdates(u => [...u, `[${dateToTimeOfDayString(update.timestamp)}] ${update.status}\n`]);
        } else if (update.state) {
            let message = "Your job is now: " + stateToTitle(update.state);
            switch (update.state) {
                case "CANCELING":
                    message = "Your job is now canceling";
                    break;
                case "FAILURE":
                    message = "Your job has failed";
                    break;
                case "IN_QUEUE":
                    message = "Your job is now in the queue";
                    break;
                case "SUCCESS":
                    message = "Your job has been processed successfully";
                    break;
                case "SUSPENDED":
                    message = "Your job has been suspended";
                    break;
                case "RUNNING":
                    message = "Your job is now running";
                    break;
            }
            setUpdates(u => [
                ...u,
                `[${dateToTimeOfDayString(update.timestamp)}] ${message}\n`
            ]);
        }
    }, []);

    useLayoutEffect(() => {
        for (const update of job.updates) {
            appendUpdate(update)
        }
    }, []);

    useLayoutEffect(() => {
        let mounted = true;
        const listener = () => {
            if (!mounted) return;
            const s = state.current;
            if (!s) return;

            while (true) {
                const update = s.updateQueue.pop();
                if (!update) break;
                appendUpdate(update);
            }
        };
        listener();
        state.current?.subscriptions?.push(listener);
        return () => {
            mounted = false;
        };
    }, [state]);

    if (addOverflow) {
        return <Box height={"200px"} overflowY="auto">
            <LogOutput updates={updates} maxHeight="200px" />
        </Box>
    } else {
        return <LogOutput updates={updates} />;
    }
};

function SaveAsFlavorButton({job, state}: {job: Job, state: JobState}): React.ReactNode {
    const backendType = getBackend(job);
    const support = job.status.resolvedSupport ?
        (job.status.resolvedSupport! as ResolvedSupport<never, ComputeSupport>).support : undefined;
    const supportVariants = backendType === "DOCKER" &&
        support?.docker.applicationVariants === true && support?.docker.containerSnapshots === true &&
        (job.owner.project != null || job.owner.createdBy === Client.username) && job.permissions.myself.includes("EDIT");

    if (state !== "RUNNING" || !supportVariants) return null;

    return <Button width="140px" onClick={() => openCreateApplicationVariant(
        job,
        request => callAPI<BackgroundTask>({
            ...JobsApi.createApplicationVariant(request),
            projectOverride: job.owner.project ?? "",
        }),
    )}>
        <Icon name="heroSquare3Stack3D" />
        <div><Truncate>Save as flavor</Truncate></div>
    </Button>
}

function RunAgainButton({job, state}: { job: Job; state: JobState }): React.ReactNode {
    const app = job.specification.application;
    const isUnknownApp = app.name === UNKNOWN_APP_NAME;

    if (isUnknownApp || isSyncthingApp(job) || !isJobStateTerminal(state)) return null;
    return <Link to={buildQueryString(`/jobs/create`, {app: app.name, version: app.version, import: job.id})}>
        <Button>
            <Icon mr="8px" name="activity" rotation={-35} />
            Run again
        </Button>
    </Link>
}

const AccessManagerDialogBody = injectStyle("vm-access-manager-dialog-body", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 10px;
        min-height: 260px;
    }
`);

const AccessManagerHeader = injectStyle("vm-access-manager-header", k => `
    ${k} {
        display: flex;
        align-items: center;
    }
`);

const AccessManagerControls = injectStyle("vm-access-manager-controls", k => `
    ${k} {
        margin-left: auto;
        display: inline-flex;
        align-items: center;
        gap: 16px;
        flex-wrap: wrap;
    }
`);

const AccessManagerList = injectStyle("vm-access-manager-list", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-height: 320px;
        overflow-y: auto;
    }
`);

const DetailRowWithAction = injectStyle("vm-detail-row-with-action", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-top: -5px;
    }

    ${k} > :first-child {
        min-width: 0;
        flex: 1;
    }
`);

function AccessManagerDialog({header, children}: React.PropsWithChildren<{ header: React.ReactNode; }>) {
    return <div className={AccessManagerDialogBody}>
        <div className={AccessManagerHeader}>
            {header}
        </div>
        {children}
    </div>
}

const AccessResourceManagerDialog: React.FunctionComponent<{
    title: string;
    selectTitle?: string;
    attached: compute.AppParameterValue[];
    emptyMessage: string;
    renderSelector?: (
        onSelect: (resource: compute.AppParameterValue, title: string) => void,
        headerControls?: ResourceBrowseHeaderControls,
    ) => React.ReactNode;
    onAttach?: (resource: compute.AppParameterValue, inlineCreationValue?: string) => Promise<void>;
    onRemove?: (resource: compute.AppParameterValue) => Promise<void>;
    labelForResource: (resource: compute.AppParameterValue) => React.ReactNode;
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
                    <div className={AccessManagerControls}>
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
            {onAttach ? <div className={AccessManagerControls}>
                <IconButton tooltip={"Attach resource"} onClick={onAddResource} icon={"heroPlus"} />
            </div> : null}
        </>}
    >
        {isEmpty ? (
            <Box color="textSecondary">{emptyMessage}</Box>
        ) : (
            <div className={AccessManagerList}>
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
                    <Flex key={`${accessResourceKey(resource)}-${idx}`} gap={"8px"}>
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

export function Access({
    rightControls,
    sshAccess,
    ingresses,
    publicIps,
    privateNetworks,
    attachAccessResource,
    detachAccessResource,
    job,
}: {
    sshAccess: ParsedSshAccess | null; rightControls?: React.ReactNode;
    ingresses: compute.AppParameterValueNS.Ingress[];
    publicIps: compute.AppParameterValueNS.Network[];
    privateNetworks: VmNetworkValue[];
    attachAccessResource?: ((resource: compute.AppParameterValue) => Promise<void>);
    detachAccessResource?: ((resource: compute.AppParameterValue) => Promise<void>);
    job: Job;
}): React.ReactNode {
    const [publicLinksById, setPublicLinksById] = useState<Record<string, PublicLink>>({});
    const [privateNetworksById, setPrivateNetworksById] = useState<Record<string, PrivateNetwork>>({});
    const [publicIpsById, setPublicIpsById] = useState<Record<string, NetworkIP>>({});
    const [accessDialog, setAccessDialog] = useState<"ingress" | "networks" | "network" | null>(null);

    useResourcesById(ingresses ?? [], id => callAPI(PublicLinkApi.retrieve({id})), setPublicLinksById);
    useResourcesById(privateNetworks ?? [], id => callAPI(PrivateNetworkApi.retrieve({id})), setPrivateNetworksById);
    useResourcesById(publicIps ?? [], id => callAPI(NetworkIPApi.retrieve({id})), setPublicIpsById);

    const readonly = attachAccessResource == null && detachAccessResource == null;

    const textPrefix = readonly ? "View" : "Manage";
    const iconButtonIcon: IconName = readonly ? "heroListBullet" : "heroWrenchScrewdriver";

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

                            const alreadyAttached = ingresses.some(it => it.id === res.id);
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
    }, [ingresses]);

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

                            const alreadyAttached = privateNetworks.some(it => it.id === res.id);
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
    }, [privateNetworks]);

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

                            const alreadyAttached = publicIps.some(it => it.id === res.id);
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
    }, [publicIps]);

    return <>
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
                <AccessResourceManagerDialog
                    title={`${textPrefix} public links`}
                    selectTitle="Select public link"
                    attached={ingresses ?? []}
                    emptyMessage="No public links are currently attached to this job."
                    renderSelector={publicLinkSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => accessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                    inlineCreationLabel={"Port"}
                />
            }
            {accessDialog !== "networks" ? null :
                <AccessResourceManagerDialog
                    title={`${textPrefix} connected networks`}
                    selectTitle="Select network"
                    attached={privateNetworks}
                    emptyMessage="No networks are currently attached to this job."
                    renderSelector={privateNetworkSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => accessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                    inlineChoices={resource => isVmNetworkValue(resource) ?
                        retrieveNetworkReservations(resource.id).then(items => items.flatMap(it =>
                            it.status.ipAddress && it.permissions.myself.some(permission => permission === "EDIT" || permission === "ADMIN") ?
                                [it.status.ipAddress] : [])) : Promise.resolve([])}
                />
            }
            {accessDialog !== "network" ? null :
                <AccessResourceManagerDialog
                    title={`${textPrefix} public IPs`}
                    selectTitle="Select public IP"
                    attached={publicIps ?? []}
                    emptyMessage="No public IPs are currently attached to this job."
                    renderSelector={publicIpSelector}
                    onAttach={attachAccessResource}
                    onRemove={detachAccessResource}
                    labelForResource={resource => accessResourceLabel(resource, publicLinksById, privateNetworksById, publicIpsById)}
                />
            }
        </ReactModal>
    <TabbedCard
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
                        <dd className={DetailRowWithAction}>
                            {sshAccess.url ?
                                <a href={sshAccess.url} style={{ cursor: "pointer" }}>
                                    <code>{sshAccess.command}</code>
                                </a>
                            : sshAccess.command ?  <code
                                    style={{ cursor: "pointer" }}
                                    onClick={() => sshAccess.command ? copyToClipboard(sshAccess.command) : undefined}
                                    title={sshAccess.command ?? undefined}
                                >
                                    {sshAccess.command}
                                </code> : sshAccess.message ? <div>{sshAccess.message}</div>: null
                            }
                            <IconButton
                                tooltip={"Copy to clipboard"}
                                onClick={() => sshAccess.command ? copyToClipboard(sshAccess.command) : undefined}
                                icon={"heroDocumentDuplicate"}
                            />
                        </dd>
                        {(sshAccess.url || sshAccess.command) && sshAccess.message ? <><dt></dt><dd>{sshAccess.message}</dd></> : null}
                    </> : null}
                    {ingresses ? <>
                        <dt>Public links</dt>
                        <dd className={DetailRowWithAction}>
                            <span>{ingresses.length > 0 ? ingresses.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={textPrefix} onClick={() => {
                                setAccessDialog("ingress");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}

                    {publicIps ? <>
                        <dt>Public IPs</dt>
                        <dd className={DetailRowWithAction}>
                            <span>{publicIps.length > 0 ? publicIps.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={textPrefix} onClick={() => {
                                setAccessDialog("network");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}

                    {privateNetworks ? <>
                        <dt>Connected networks</dt>
                        <dd className={DetailRowWithAction}>
                            <span>{privateNetworks.length > 0 ? privateNetworks.length : "None"}</span>
                            {setAccessDialog ? <IconButton tooltip={textPrefix} onClick={() => {
                                setAccessDialog("networks");
                            }} icon={iconButtonIcon} /> : <div />}
                        </dd>
                    </> : null}
                </div>
            </div>
        </TabbedCardTab>
        </TabbedCard>
    </>
}

export function accessResourceKey(resource: compute.AppParameterValue): string {
    if (resource.type === "ingress") return `${resource.type}:${resource.id}`;
    if (isVmNetworkValue(resource)) return `network:${resource.id}`;
    if (resource.type === "network") return `${resource.type}:${resource.id}`;
    return resource.type;
}

function accessResourceLabel(
    resource: compute.AppParameterValue,
    publicLinksById: Record<string, PublicLink>,
    privateNetworksById: Record<string, PrivateNetwork>,
    publicIpsById: Record<string, NetworkIP>,
): React.ReactNode {
    if (resource.type === "ingress") {
        const link = publicLinksById[resource.id];
        const domain = link?.specification.domain ?? resource.id;
        let text = domain;
        let httpDomain = domain.startsWith("https://") ? domain : "https://" + domain;
        if (resource.port) {
            text += ` (port ${resource.port})`;
            httpDomain += `:${resource.port}`
        }

        return <ExternalLink href={httpDomain}>{text}</ExternalLink>
    }

    if (isVmNetworkValue(resource)) {
        const network = privateNetworksById[resource.id];
        const name = network?.specification.name || network?.status.subdomain || resource.id;
        return resource.ips?.length ? <Flex>{name} ({resource.ips.map((ip, idx, arr)  => <>
            <IpAddressWithCopy ipAddress={ip} /> {idx === arr.length - 1 ? null : ","}
        </>)})</Flex> : name;
    }

    if (resource.type === "network") {
        const ip = publicIpsById[resource.id];
        const ipAddress = ip.status.ipAddress;
        if (ipAddress) {
            return <IpAddressWithCopy ipAddress={ipAddress} />
        }
        return resource.id;
    }

    return resource.type;
}

function IpAddressWithCopy({ipAddress}: {ipAddress: string}) {
    return <Box width="fit-content" cursor="pointer" onClick={() => copyToClipboard(ipAddress)}><TooltipV2 tooltip="Click to copy IP address">{ipAddress}</TooltipV2></Box>
}

export interface ParsedSshAccess {
    success: boolean;
    command: string | null;
    message: string | null;
    url?: string | null;
}


export default View;
