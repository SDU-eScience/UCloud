import * as React from "react";
import {useDispatch} from "react-redux";
import {bulkRequestOf, displayErrorMessageOrDefault, errorMessageOrDefault, stopPropagationAndPreventDefault} from "@/UtilityFunctions";
import {useEffect} from "react";
import {dispatchSetProjectAction, emitProjects, getStoredProject} from "@/Project/ReduxState";
import {Flex, Truncate, Icon, Input, Relative, Box, Error, Label} from "@/ui-components";
import ClickableDropdown from "@/ui-components/ClickableDropdown";
import {callAPI, useCloudCommand} from "@/Authentication/DataHook";
import {NavigateFunction, useNavigate} from "react-router-dom";
import {useProject} from "./cache";
import ProjectAPI, {ProjectBrowseParams, useProjectId} from "@/Project/Api";
import {injectStyle} from "@/Unstyled";
import Api from "@/Project/Api";
import {AsyncCache} from "@/Utilities/AsyncCache";
import {PageV2} from "@/UCloud";
import AppRoutes from "@/Routes";
import {useRefresh} from "@/Utilities/ReduxUtilities";
import {fuzzySearch} from "@/Utilities/CollectionUtilities";
import {emptyPageV2} from "@/Utilities/PageUtilities";
import {Project} from ".";
import {IconName} from "@/ui-components/Icon";
import {Toggle} from "@/ui-components/Toggle";
import {DataAttributes} from "@/Unstyled";
import {createPortal} from "react-dom";
import {ResourceBrowser} from "@/ui-components/ResourceBrowser";

const PROJECT_ITEMS_PER_PAGE = 250;

const CONTEXT_SWITCHER_DEFAULT_FETCH_ARGS: ProjectBrowseParams = {
    itemsPerPage: PROJECT_ITEMS_PER_PAGE,
    includeFavorite: true,

    includeMembers: true,
    sortBy: "favorite",
    includeArchived: true
};

export const projectCache = new AsyncCache<PageV2<Project>>({globalTtl: 0});

export async function fetchProjects(next?: string): Promise<PageV2<Project>> {
    const result = await callAPI<PageV2<Project>>(ProjectAPI.browse({...CONTEXT_SWITCHER_DEFAULT_FETCH_ARGS, next}));
    if (result.next) {
        const child = await fetchProjects(result.next);
        return {
            items: result.items.concat(child.items),
            itemsPerPage: result.itemsPerPage + child.itemsPerPage,
        }
    }

    return result;
}

export function projectTitleFromCache(projectId?: string): string {
    const project = !projectId ? undefined : projectCache.retrieveFromCacheOnly("")?.items.find(it => it.id === projectId);
    return projectTitle(project);
}

export function projectTitle(project?: Project): string {
    if (!project) return "My workspace";
    if (project.status.personalProviderProjectFor) {
        return project.status.personalProviderProjectFor;
    }
    return project?.specification.title ?? ""
}

export const TriggerClass = injectStyle("context-switcher-trigger", k => `
    ${k} {
        background: var(--primaryMain);
        color: var(--primaryContrast);
        border-radius: 6px;
        padding: 6px 12px;
        display: flex;
        user-select: none;
    }
`);

export const SidebarTriggerClass = injectStyle("context-switcher-sidebar-trigger", k => `
    ${k} {
        display: flex;
        align-items: center;
        gap: 6px;
        width: 100%;
        min-width: 0;
        height: 32px;
        padding: 0 8px;
        box-sizing: border-box;
        border-radius: 6px;
        background: transparent;
        color: var(--ws-fg, var(--textPrimary));
        font-size: 13px;
        font-weight: 600;
        user-select: none;
        cursor: pointer;
        transition: background-color 120ms ease;
    }

    ${k}:hover {
        background: var(--ws-hover, var(--rowHover));
    }

    ${k} .sidebar-trigger-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    ${k} .sidebar-trigger-chevron {
        flex: none;
        display: inline-flex;
        align-items: center;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }
`);

const ProjectSwitcherClass = injectStyle("project-switcher", k => `
    ${k} {
        grid-area: project-switcher;
    }

    ${k}[data-variant="sidebar"] {
        flex: 1;
        min-width: 0;
        width: 100%;
    }

    ${k}[data-variant="sidebar"] > [data-tag="dropdown"] {
        width: 100%;
        min-width: 0;
    }

    ${k}[data-focusable="true"] > [data-tag="dropdown"]:focus {
        outline: 2px solid var(--primaryMain);
        outline-offset: 2px;
        border-radius: 6px;
    }
`);

export interface ManageProjectSwitcher {
    setLocalProject: (project?: string) => void;
    initialProject?: string;
}

export function ProjectSwitcher({managed, focusable, variant = "default", ...dataAttributes}: {
    managed?: ManageProjectSwitcher;
    focusable?: boolean;
    variant?: "default" | "sidebar";
} & DataAttributes): React.ReactNode {
    const refresh = useRefresh();
    const [showHidden, setShowHidden] = React.useState(false);

    const project = useProject();
    const projectId = useProjectId();
    // Note(Jonas): Only for use if the context switcher data is managed elsewhere.
    const [controlledProject, setControlledProject] = React.useState(managed?.initialProject ?? projectId);
    const [error, setError] = React.useState("");

    const [projectList, setProjectList] = React.useState<PageV2<Project>>(emptyPageV2);

    React.useEffect(() => {
        projectCache.retrieve("", () =>
            fetchProjects()
        ).then(res => {
            setProjectList(res);
            emitProjects(projectId ?? null);
        }).catch(err => {
            setError(errorMessageOrDefault(err, "Failed to fetch your projects."));
        });
    }, []);

    const dispatch = useDispatch();

    const setProject = React.useCallback((id?: string) => {
        dispatchSetProjectAction(dispatch, id);
    }, [dispatch]);

    let activeContext = "My workspace";
    const activeProject = managed ? controlledProject : projectId;
    if (activeProject) {
        if (managed) {
            activeContext = projectList.items.find(it => it.id === activeProject)?.specification.title ?? "";
        } else {
            activeContext = projectTitle(project.fetch());
        }
    }

    useEffect(() => {
        const storedProject = getStoredProject();
        setProject(storedProject ?? undefined);
    }, []);

    const reload = React.useCallback(() => {
        projectCache.retrieveWithInvalidCache("", () => callAPI(ProjectAPI.browse(CONTEXT_SWITCHER_DEFAULT_FETCH_ARGS)))[1].then(it => {
            setProjectList(it);
        })
    }, []);

    const rerender = React.useCallback((projectId: string) => {
        setProjectList(projects => {
            const idx = projects.items.findIndex(it => it.id === projectId);
            if (idx !== -1) projects.items[idx].status.isHidden = !projects.items[idx].status.isHidden;
            return ({...projects});
        });
    }, []);

    const arrowKeyIndex = React.useRef(-1);

    const navigate = useNavigate();

    const [filter, setTitleFilter] = React.useState("");

    const filteredProjects: Project[] = React.useMemo(() => {
        const viewableProjects = projectList.items.filter(it => showHidden || !it.status.isHidden);

        if (filter === "") return viewableProjects;

        const searchResults = fuzzySearch(viewableProjects.map(it => it.specification), ["title"], filter);
        return searchResults
            .map(it => viewableProjects.find(p => it.title === p.specification.title))
            .filter(it => it !== undefined) as Project[];
    }, [projectList, filter, showHidden]);
    const hiddenProjectCount = projectList.items.reduce((acc, project) => acc + (project.status.isHidden ? 1 : 0), 0)

    const setActiveProject = React.useCallback((id?: string) => {
        if (managed?.setLocalProject) {
            managed.setLocalProject(id);
            setControlledProject(id);
        } else {
            onProjectUpdated(navigate, () => setProject(id), refresh, id ?? "")
        }
    }, [refresh]);

    const closeFn = React.useRef(() => void 0);
    const switcherRef = React.useRef<HTMLDivElement>(null);

    React.useLayoutEffect(() => {
        const wrapper = switcherRef.current!;
        const scrollingParentFn = (elem: HTMLElement): HTMLElement => {
            let parent = elem.parentElement;
            while (parent) {
                const {overflow} = window.getComputedStyle(parent);
                if (overflow.split(" ").every(it => it === "auto" || it === "scroll")) {
                    return parent;
                } else {
                    parent = parent.parentElement;
                }
            }
            return document.documentElement;
        };
        const scrollingParent = scrollingParentFn(wrapper);

        const noScroll = () => {
            closeFn.current();
        };

        document.body.addEventListener("click", closeFn.current);
        scrollingParent.addEventListener("scroll", noScroll);

        return () => {
            document.body.removeEventListener("click", closeFn.current);
            scrollingParent.removeEventListener("scroll", noScroll);
        };
    }, []);

    const sortAndScroll = React.useCallback((projectId: string) => {
        setProjectList(page => {
            const clickedProject = page.items.find(it => it.id === projectId);
            if (clickedProject) {
                clickedProject.status.isFavorite = !clickedProject.status.isFavorite;
                if (clickedProject.status.isFavorite) {
                    // Note(Jonas): Allow re-render, THEN scroll
                    window.queueMicrotask(() => {
                        const switcher = document.querySelector(`[data-component="project-switcher"]`);
                        const projectRow = switcher?.querySelector(`[data-project="${projectId}"]`);
                        if (switcher && projectRow) {
                            projectRow.scrollIntoView({behavior: "smooth", block: "end", inline: "nearest"});
                        }
                    });
                }
            }

            page.items = [...page.items.sort((a, b) => {
                if (a.status.isFavorite && b.status.isFavorite) return a.specification.title.localeCompare(b.specification.title);
                if (a.status.isFavorite) return -1;
                if (b.status.isFavorite) return 1;
                return a.specification.title.localeCompare(b.specification.title);
            })];

            return {...page};
        });
    }, []);


    const showMyWorkspace =
        activeProject !== undefined && "My Workspace".toLocaleLowerCase().includes(filter.toLocaleLowerCase());

    const isSidebar = variant === "sidebar";

    return (
        <Flex className={ProjectSwitcherClass} alignItems={"center"}
            data-component={"project-switcher"}
            data-variant={variant}
            data-focusable={focusable === true ? "true" : undefined}>
            <ClickableDropdown
                {...dataAttributes}
                fullWidth={isSidebar}
                trigger={isSidebar ? (
                    <div className={SidebarTriggerClass} ref={switcherRef} title={activeContext}>
                        <span className="sidebar-trigger-label">{activeContext}</span>
                        <span className="sidebar-trigger-chevron">
                            <Icon name="heroChevronDown" size={14} />
                        </span>
                    </div>
                ) : (
                    <div className={TriggerClass} ref={switcherRef}>
                        <Truncate title={activeContext} fontSize={14} width="180px">{activeContext}</Truncate>
                        <Icon name="heroChevronDown" size="14px" ml="4px" mt="4px" />
                    </div>
                )}
                rightAligned
                closeFnRef={closeFn}
                paddingControlledByContent
                arrowkeyNavigationKey="data-active"
                hoverColor={"rowHover"}
                onSelect={el => {
                    const id = el?.getAttribute("data-project") ?? undefined;
                    setActiveProject(id);
                    closeFn.current();
                }}
                onClose={() => {
                    arrowKeyIndex.current = -1;
                    setTitleFilter("");
                }}
                colorOnHover={false}
                onOpeningTriggerClick={reload}
                focusable={focusable}
                width="500px"
                contentWidth="500px"
            >
                <div style={{maxHeight: "385px"}}>
                    <Flex>
                        <Input
                            autoFocus
                            className={FilterInputClass}
                            placeholder="Search for a project..."
                            defaultValue={filter}
                            onClick={stopPropagationAndPreventDefault}
                            enterKeyHint="enter"
                            onKeyDown={e => e.stopPropagation()}
                            onKeyDownCapture={e => {
                                if (["Escape"].includes(e.code) && e.target["value"]) {
                                    setTitleFilter("");
                                    e.target["value"] = "";
                                    e.stopPropagation();
                                }
                            }}
                            onKeyUp={e => {
                                e.stopPropagation();
                                setTitleFilter("value" in e.target ? e.target.value as string : "");
                            }}
                            type="text"
                        />

                        <Relative right="24px" top="5px" width="0px" height="0px">
                            <Icon name="search" />
                        </Relative>
                    </Flex>

                    <ProjectHiddenToggle hiddenCount={hiddenProjectCount} shown={showHidden} setShown={setShowHidden} />
                    <div style={{overflowY: "auto", maxHeight: "285px", lineHeight: "2em"}}>
                        <Error error={error} />

                        {showMyWorkspace ? (
                            <div
                                key={"My workspace"}
                                style={{width: "100%"}}
                                data-active={activeProject == null}
                                title="My workspace"
                                className={BottomBorderedRow}
                                onClick={() => {setActiveProject();}}
                            >
                                <Icon onClick={stopPropagationAndPreventDefault} mx="6px" mt="6px" size="16px" color="favoriteColor" name={"starFilled"} />
                                <Truncate fontSize="var(--breadText)">My workspace</Truncate>
                            </div>
                        ) : null}
                        {filteredProjects.map(it =>
                            <div
                                key={it.id + it.status.isFavorite}
                                style={{width: "100%"}}
                                data-active={it.id === activeProject}
                                data-project={it.id}
                                title={it.specification.title}
                                className={BottomBorderedRow}
                                onClick={() => setActiveProject(it.id)}
                            >
                                <Favorite project={it} onClickedFavorite={sortAndScroll} />
                                <Truncate fontSize="var(--breadText)">{projectTitle(it)}</Truncate>
                                <ProjectHide rerender={rerender} project={it} />
                            </div>
                        )}

                        {filteredProjects.length !== 0 || showMyWorkspace || error ? null : (
                            <Box my="32px" textAlign="center">No projects found</Box>
                        )}
                    </div>
                </div>
            </ClickableDropdown>
        </Flex>
    );
}

function ProjectHiddenToggle(props: {hiddenCount: number; setShown: (show: boolean) => void; shown: boolean;}): React.ReactNode {
    if (!props.hiddenCount) return null;
    return <Box height="28px" pt="2px" onClick={stopPropagationAndPreventDefault} style={{borderBottom: "0.5px solid var(--borderColor)"}} pl="8px">
        <Label style={{display: "flex"}}>You have {props.hiddenCount} hidden projects. Toggle to {props.shown ? "hide" : "show"}.
            <Box mt="2px" mr="4px" ml="auto">
                <Toggle height={18} checked={props.shown} onChange={checked => props.setShown(!checked)} />
            </Box>
        </Label>
    </Box>
}

function ProjectHide(props: {project: Project, rerender: (projectId: string) => void;}) {
    const [commandLoading, invokeCommand] = useCloudCommand();
    const [isHidden, setIsHidden] = React.useState(props.project.status.isHidden);
    const icon: IconName = isHidden ? "heroEyeSlash" : "heroEye";
    const onHide = React.useCallback((e: React.SyntheticEvent, p: Project) => {
        e.stopPropagation();
        setIsHidden(f => !f);
        try {
            invokeCommand(Api.toggleHidden(
                bulkRequestOf({id: p.id})
            ), {defaultErrorHandler: false});
        } catch (e) {
            setIsHidden(f => !f);
            displayErrorMessageOrDefault(e, "Failed to toggle hidden");
        } finally {
            props.rerender(props.project.id);
        }
    }, [commandLoading]);

    return <Box height="100%" ml="auto" mr="18px" title={isHidden ? "Click to unhide" : "Click to hide"}>
        <Icon data-hide-icon={!isHidden} mt="-2px" name={icon} onClick={e => {
            onHide(e, props.project);
        }} />
    </Box>
}

function Favorite({project, onClickedFavorite}: {project: Project; onClickedFavorite(id: string): void;}): React.ReactNode {
    const [isFavorite, setIsFavorite] = React.useState(project.status.isFavorite);

    const [commandLoading, invokeCommand] = useCloudCommand();
    const onFavorite = React.useCallback((e: React.SyntheticEvent, p: Project) => {
        e.stopPropagation();
        if (commandLoading) return;
        setIsFavorite(f => !f);
        try {
            invokeCommand(Api.toggleFavorite(
                bulkRequestOf({id: p.id})
            ), {defaultErrorHandler: false});
            onClickedFavorite(p.id);
        } catch (e) {
            setIsFavorite(f => !f);
            displayErrorMessageOrDefault(e, "Failed to toggle favorite");
        }
    }, [commandLoading]);

    return <Icon onClick={e => onFavorite(e, project)} mx="6px" mt="6px" size="16px" color={isFavorite ? "favoriteColor" : "favoriteColorEmpty"} name={isFavorite ? "starFilled" : "starEmpty"} />
}

export function ResourceBrowserProjectSwitcher<T>({browser, show = () => true, managed}: {
    show?: () => boolean;
    browser: ResourceBrowser<T> | null;
    managed?: ManageProjectSwitcher;
}) {
    if (!show()) return null;
    if (browser == null) return null;
    const projectSwitcher = browser.header.querySelector<HTMLDivElement>(".project-switcher");
    if (projectSwitcher == null) return null;
    return createPortal(<ProjectSwitcher managed={managed} />, projectSwitcher);
}


export function onProjectUpdated(navigate: NavigateFunction, runThisFunction: () => void, refresh: (() => void) | undefined, projectId?: string): void {
    const {pathname} = window.location;
    runThisFunction();
    let doRefresh = true;

    if (["/app/files/", "/app/files"].includes(pathname)) {
        navigate("/drives")
        doRefresh = false;
    }

    if (!projectId) {
        if (["/app/projects/members", "/app/projects/members/"].includes(pathname)
            || ["/app/subprojects/", "/app/subprojects"].includes(pathname)) {
            navigate(AppRoutes.dashboard.dashboardA());
            doRefresh = false;
        }
    }

    if (doRefresh) refresh?.();
}

const BottomBorderedRow = injectStyle("bottom-bordered-row", k => `
    ${k}:hover {
        background-color: var(--rowHover);
    }

    ${k} {
        transition: 0.1s background-color;
        display: flex;
        border-bottom: 0.5px solid var(--borderColor);
    }

    ${k}:not(:hover) [data-hide-icon=true] {
        display: none;
    }
`);


export const FilterInputClass = injectStyle("filter-input", k => `
    ${k}:focus {
        border: 0;
        border-bottom: 1px solid var(--borderColor);
        box-shadow: unset;
    }

    ${k} {
        box-shadow: none;
        border: 0;
        border-radius: 0;
        width: calc(100%);
        flex-shrink: 0;
        border-bottom: 1px solid var(--borderColor);
        background: transparent;
        color: var(--textPrimary);
        outline: none;
    }
`)
