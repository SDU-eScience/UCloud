import * as React from "react";
import {useNavigate, useSearchParams} from "react-router-dom";
import {callAPI} from "@/Authentication/DataHook";
import {usePage} from "@/Navigation/Redux";
import AppRoutes from "@/Routes";
import {BulkResponse} from "@/UCloud";
import JobsApi, {InteractiveSession, SessionDataWeb} from "@/UCloud/JobsApi";
import {UcxSpinner} from "@/UCX/UcxSpinner";
import {bulkRequestOf, errorMessageOrDefault, shortUUID} from "@/UtilityFunctions";
import {Button, Card, Flex, Icon, Text} from "@/ui-components";
import {MainContainer} from "@/ui-components/MainContainer";
import {SidebarTabId} from "@/ui-components/SidebarComponents";

const ATTEMPT_WINDOW_MS = 15_000;

function isSafeRelativePath(path: string): boolean {
    return path.startsWith("/") && !path.startsWith("//") && !/[\\\r\n]/.test(path);
}

function isSafeRedirectUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
        return false;
    }
}

function attemptStorageKey(jobId: string, rank: number, target: string): string {
    return `ucloud_web_auth_attempt:${jobId}:${rank}:${target}`;
}

export default function JobWebAuth(): React.ReactNode {
    const [searchParams] = useSearchParams();
    const navigate = useNavigate();

    const jobId = (searchParams.get("job") ?? "").trim();
    const rankRaw = (searchParams.get("rank") ?? "0").trim();
    const parsedRank = /^\d+$/.test(rankRaw) ? parseInt(rankRaw, 10) : -1;
    const target = (searchParams.get("target") ?? "").trim();
    const rawReturnPath = (searchParams.get("returnPath") ?? "").trim();
    const returnPath = isSafeRelativePath(rawReturnPath) ? rawReturnPath : "";

    usePage(jobId ? `Opening job ${shortUUID(jobId)}` : "Opening job interface", SidebarTabId.COMPUTE);

    const [status, setStatus] = React.useState<"authorizing" | "error">("authorizing");
    const [errorTitle, setErrorTitle] = React.useState("");
    const [errorDetail, setErrorDetail] = React.useState("");
    const [retryCount, setRetryCount] = React.useState(0);

    React.useEffect(() => {
        let cancelled = false;

        if (!jobId || parsedRank < 0) {
            setStatus("error");
            setErrorTitle("Invalid job link");
            setErrorDetail("The requested job interface link is missing a valid job ID or rank.");
            return;
        }

        const storageKey = attemptStorageKey(jobId, parsedRank, target);
        if (retryCount === 0) {
            try {
                const previous = Number(sessionStorage.getItem(storageKey) ?? "0");
                if (previous > 0 && Date.now() - previous < ATTEMPT_WINDOW_MS) {
                    setStatus("error");
                    setErrorTitle("Session authentication required");
                    setErrorDetail("Automatic session authentication was already attempted for this link. Your browser may be blocking cookies on the job domain, or the job interface may no longer be available.");
                    return;
                }
            } catch {
            }
        }

        setStatus("authorizing");
        setErrorTitle("");
        setErrorDetail("");

        (async () => {
            try {
                const result = await callAPI<BulkResponse<InteractiveSession>>(
                    JobsApi.openInteractiveSession(bulkRequestOf({
                        sessionType: "WEB",
                        id: jobId,
                        rank: parsedRank,
                        target: target || undefined,
                    }))
                );
                if (cancelled) return;

                const session = result?.responses?.[0]?.session as SessionDataWeb | undefined;
                let url = session?.redirectClientTo ?? "";
                if (!url || !isSafeRedirectUrl(url)) {
                    throw new Error("Could not resolve a valid job interface URL.");
                }
                if (returnPath && returnPath !== "/") {
                    const sep = url.includes("?") ? "&" : "?";
                    url = `${url}${sep}redirect=${encodeURIComponent(returnPath)}`;
                }

                try {
                    sessionStorage.setItem(storageKey, String(Date.now()));
                } catch {
                }

                window.location.replace(url);
            } catch (err) {
                if (cancelled) return;
                setStatus("error");
                setErrorTitle("Session authentication required");
                setErrorDetail(errorMessageOrDefault(
                    err,
                    "This job interface could not be authorized. The job may have finished, the interface may have been closed, or you may not have permission to access it.",
                ));
            }
        })();

        return () => {
            cancelled = true;
        };
    }, [jobId, parsedRank, target, returnPath, retryCount]);

    const handleRetry = () => {
        if (jobId && parsedRank >= 0) {
            try {
                sessionStorage.removeItem(attemptStorageKey(jobId, parsedRank, target));
            } catch {
            }
        }
        setRetryCount(c => c + 1);
    };

    return <MainContainer main={
        <div style={{display: "flex", justifyContent: "center", padding: "48px 16px"}}>
            <Card style={{width: "100%", maxWidth: 520, padding: 28}}>
                {status === "authorizing" ? (
                    <Flex flexDirection="column" alignItems="center" gap="14px" style={{textAlign: "center", padding: "12px 0"}}>
                        <UcxSpinner size={28}/>
                        <div style={{fontSize: 16, fontWeight: 600}}>
                            Authorizing job session…
                        </div>
                        <Text fontSize={13} color="textSecondary">
                            Verifying your access{target ? ` to ${target}` : ""} and redirecting to the job interface.
                        </Text>
                    </Flex>
                ) : (
                    <Flex flexDirection="column" gap="16px">
                        <Flex alignItems="center" gap="10px">
                            <Icon name="heroExclamationTriangle" size={22} color="warningMain"/>
                            <div style={{fontSize: 17, fontWeight: 600}}>
                                {errorTitle || "Session authentication required"}
                            </div>
                        </Flex>
                        <Text fontSize={13.5} color="textSecondary">
                            {errorDetail}
                        </Text>
                        <Flex gap="10px" flexWrap="wrap" justifyContent="flex-end" pt="8px">
                            {jobId && parsedRank >= 0 ? (
                                <Button type="button" color="secondaryMain" onClick={handleRetry}>
                                    Try again
                                </Button>
                            ) : null}
                            {jobId ? (
                                <Button type="button" onClick={() => navigate(AppRoutes.jobs.view(jobId))}>
                                    Open job in UCloud
                                </Button>
                            ) : (
                                <Button type="button" onClick={() => navigate("/")}>
                                    Open UCloud
                                </Button>
                            )}
                        </Flex>
                    </Flex>
                )}
            </Card>
        </div>
    }/>;
}
