import * as React from "react";
import {useLocation, useNavigate} from "react-router-dom";
import {useEffect, useLayoutEffect, useRef} from "react";
import {useDispatch} from "react-redux";
import {getQueryParam, getQueryParamOrElse} from "@/Utilities/URIUtilities";
import MainContainer from "@/ui-components/MainContainer";
import {
    addProjectSwitcherInPortal,
    checkIsWorkspaceAdmin,
    EmptyReasonTag,
    OperationOrGroup,
    placeholderImage,
    providerIcon,
    ResourceBrowseFeatures,
    ResourceBrowser,
    ResourceBrowserOpts,
    SelectionMode,
    checkCanConsumeResources,
    getFilterStorageValue,
    favoriteRowIcon,
    ResourceBrowseHeaderControls,
    createProjectSwitcherPortal,
    ColumnTitleGroup,
    setFilterStorageValue,
} from "@/ui-components/ResourceBrowser";
import FilesApi, {
    addFileSensitivityDialog,
    EventKeys,
    FileBrowseCallbacks,
    FileSensitivityNamespace,
    FileSensitivityVersion,
    initEmptyFileUpload,
    isReadonly,
    isSensitivitySupported,
    showFileProperties,
    TriggerUploads,
} from "@/UCloud/FilesApi";
import {fileName, getParentPath, pathComponents, resolvePath, sizeToString} from "@/Utilities/FileUtilities";
import {AsyncCache} from "@/Utilities/AsyncCache";
import {api as FileCollectionsApi, FileCollection, FileCollectionSupport} from "@/UCloud/FileCollectionsApi";
import {
    createHTMLElements,
    createKeyboardShortcut,
    defaultErrorHandler,
    displayErrorMessageOrDefault,
    doNothing,
    extensionFromPath,
    extensionType,
    extractErrorMessage,
    preventDefault,
    randomUUID,
    stopPropagationAndPreventDefault,
    timestampUnixMs
} from "@/UtilityFunctions";
import {FileIconHint, FileType} from "@/Files/index";
import {setLastActivePath} from "@/Files/LastActivePath";
import {IconName} from "@/ui-components/Icon";
import {ThemeColor} from "@/ui-components/theme";
import {SvgFt} from "@/ui-components/FtIcon";
import {getCssPropertyValue} from "@/Utilities/StylingUtilities";
import {dateToDateStringOrTime, dateToString} from "@/Utilities/DateUtilities";
import {callAPI as baseCallAPI} from "@/Authentication/DataHook";
import {accounting, BulkResponse, compute, FindByStringId, PageV2} from "@/UCloud";
import MetadataNamespaceApi, {FileMetadataTemplateNamespace} from "@/UCloud/MetadataNamespaceApi";
import {bulkRequestOf} from "@/UtilityFunctions";
import metadataDocumentApi, {FileMetadataDocument, FileMetadataDocumentOrDeleted, FileMetadataHistory} from "@/UCloud/MetadataDocumentApi";

import {ResourceOwner, ResourcePermissions, SupportByProvider} from "@/UCloud/ResourceApi";
import {Client, WSFactory} from "@/Authentication/HttpClientInstance";
import ProductReference = accounting.ProductReference;
import {appendOperationsToActions, Operation} from "@/ui-components/Operation";
import {visualizeWhitespaces} from "@/Utilities/TextUtilities";
import {usePage} from "@/Navigation/Redux";
import AppRoutes from "@/Routes";
import {divHtml, divText, findDomAttributeFromAncestors, image} from "@/Utilities/HTMLUtilities";
import * as Sync from "@/Syncthing/api";
import {associateBy, deepCopy} from "@/Utilities/CollectionUtilities";
import {useDidUnmount} from "@/Utilities/ReactUtilities";
import {useSetRefreshFunction} from "@/Utilities/ReduxUtilities";
import {FilesMoveRequestItem, UFile, UFileIncludeFlags} from "@/UCloud/UFile";
import {sidebarFavoriteCache} from "./FavoriteCache";
import {SidebarTabId} from "@/ui-components/SidebarComponents";
import {HTMLTooltip} from "@/ui-components/Tooltip";
import SharesApi, {OutgoingShareGroup} from "@/UCloud/SharesApi";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";
import {browseWalletsV2, WalletV2} from "@/Accounting";
import {genericSet, useGlobal} from "@/Utilities/ReduxHooks";
import {createPortal} from "react-dom";
import {FileBrowserStatusBar, FileBrowserStatusData} from "./FileBrowserStatusBar";
import {fetchAll} from "@/Utilities/PageUtilities";
import {terminalSetPageContext} from "@/Terminal/State";
import {ContainerSize} from "@/ui-components/ResourceBrowserStyle";
import {FileTree} from "./FileTree";
import {injectStyle} from "@/Unstyled";
import {ActionEntry, ResourceBrowserActions} from "@/ui-components/Actions";
import {VirtualizedTreeApi} from "@/ui-components/VirtualizedTree";
import {ShortcutClass} from "@/ui-components/ResourceBrowserStyle";
import {SelectorSidebarClass } from "./FileSelectorSidebar";
import {projectTitleFromCache } from "@/Project/ProjectSwitcher";
import {HiddenInputField} from "@/ui-components/Input";
import {Label} from "@/ui-components";

export enum SensitivityLevel {
    "INHERIT" = "Inherit",
    "PRIVATE" = "Private",
    "CONFIDENTIAL" = "Confidential",
    "SENSITIVE" = "Sensitive"
}

// Cached network data
// =====================================================================================================================
// This is stored outside the component since we want to be able to share it across all instances of the same component.
const folderCache = new AsyncCache<UFile>({globalTtl: 15_000});
const collectionCache = new AsyncCache<FileCollection>({globalTtl: 15_000});
const collectionCacheForCompletion = new AsyncCache<FileCollection[]>({globalTtl: 60_000});
const trashCache = new AsyncCache<UFile>();
const metadataTemplateCache = new AsyncCache<string>();
const driveUsageCache = new AsyncCache<{bytes: number}>({globalTtl: 15 * 60_000});

const defaultRetrieveFlags: Partial<UFileIncludeFlags> & {itemsPerPage: number} = {
    includeMetadata: true,
    includeSizes: true,
    includeSizesNonBlocking: true,
    includeTimestamps: true,
    includeUnixInfo: true,
    allowUnsupportedInclude: true,
    itemsPerPage: 250,
};

const SEARCH = "/search";

const FEATURES: ResourceBrowseFeatures = {
    dragToSelect: true,
    supportsMove: true,
    supportsCopy: true,
    locationBar: true,
    showStar: true,
    renderSpinnerWhenLoading: true,
    search: true,
    sorting: true,
    filters: true,
    projectSwitcher: true,
    showHeaderInEmbedded: true,
    showColumnTitles: true,
    breadcrumbTitles: true,
}

interface AdditionalResourceBrowserOpts {
    initialPath?: string;
    managesLocalProject?: boolean; // TODO(Jonas): Having both managesLocalProject and initialProject might not be for the best.
    initialProject?: string;
    additionalOperations?: Operation<UFile, FileBrowseCallbacks>[];
}
let lastActiveProject: string | undefined = "";
type SortById = "PATH" | "MODIFIED_AT" | "SIZE";
const rowTitles: ColumnTitleGroup<SortById> = {
    [ContainerSize.LARGE]:[{ name: "Name", sortById: "PATH" }, { name: "", columnWidth: 32 }, { name: "Modified at", sortById: "MODIFIED_AT", columnWidth: 160 }, { name: "Size", sortById: "SIZE", columnWidth: 100 }]
};
const selectorRowTitles: ColumnTitleGroup<SortById> = {
    [ContainerSize.LARGE]: [{ name: "Name", sortById: "PATH" }, { name: "", columnWidth: 32 }, { name: "Modified at", sortById: "MODIFIED_AT", columnWidth: 160 }, { name: "Select", columnWidth: 100 }]
}

export const FakeFileName = ".00000000000000000000$NEW_DIR";
const RESOURCE_NAME = "File";
function FileBrowse({opts, headerControls}: {
    opts?: ResourceBrowserOpts<UFile> & AdditionalResourceBrowserOpts;
    headerControls?: ResourceBrowseHeaderControls;
}): React.ReactNode {
    const navigate = useNavigate();
    const location = useLocation();
    const mountRef = useRef<HTMLDivElement | null>(null);
    const selectorTree = useRef<VirtualizedTreeApi | null>(null);
    const browserRef = useRef<ResourceBrowser<UFile> | null>(null);
    const openTriggeredByPath = useRef<string | null>(null);
    const dispatch = useDispatch();
    if (!opts?.embedded && !opts?.isModal) {
        usePage("Files", SidebarTabId.FILES);
    }
    useEffect(() => {
        if (opts?.embedded || opts?.isModal) return;
        return () => {
            dispatch(terminalSetPageContext(null));
        };
    }, [dispatch, opts?.embedded, opts?.isModal]);

    const [providerRestriction, setProviderRestriction] = React.useState<string | null>(null);
    const [statusBarTarget, setStatusBarTarget] = React.useState<HTMLElement | null>(null);
    const [statusBarData, setStatusBarData] = React.useState<FileBrowserStatusData | null>(null);
    const statusRequest = useRef(0);

    const isInitialMount = useRef<boolean>(true);
    useEffect(() => {
        isInitialMount.current = false;

        // Invalidate cache if necessary on active project changes
        if (lastActiveProject !== Client.projectId) {
            collectionCacheForCompletion.invalidateAll();
        }
        lastActiveProject = Client.projectId;

        // Note(Jonas): If the user reloads the page to '/search', we don't have any info cached, so we navigate to '/drives' instead.
        // ONLY on component mount.
        if (getQueryParam(location.search, "path") === "/search") {
            navigate("/drives");
        }
    }, []);

    const isSelector = !!opts?.selection;
    const compactFilters = !!opts?.embedded || isSelector;
    const selectorPathRef = useRef(opts?.initialPath ?? "/");
    const [selectorActivePath, setSelectorActivePath] = React.useState(opts?.initialPath ?? "");
    const activeProject = useRef(opts?.initialProject ?? Client.projectId);

    function callAPI<T>(parameters: APICallParameters<unknown, T>): Promise<T> {
        return baseCallAPI({
            ...parameters,
            projectOverride: activeProject.current ?? ""
        });
    }

    const features: ResourceBrowseFeatures = {
        ...FEATURES,
        search: !opts?.isModal,
        filters: !compactFilters && !opts?.embedded?.hideFilters,
        projectSwitcher: !isSelector,
    }

    const didUnmount = useDidUnmount();

    const [switcher, setSwitcherWorkaround] = React.useState<React.ReactNode>(<></>);

    useEffect(() => {
        headerControls?.setRefresh?.(() => browserRef.current?.refresh());
        return () => {
            headerControls?.setRefresh?.(undefined);
        };
    }, [headerControls]);

    useLayoutEffect(() => {
        const mount = mountRef.current;
        let searching = "";
        let lastActiveFilePath = "";
        let activeSearchQuery: string | undefined;
        let searchConnection: ReturnType<typeof WSFactory.open> | undefined;
        const stopSearch = () => {
            const connection = searchConnection;
            searchConnection = undefined;
            connection?.close();
        };
        let shares: Record<string, OutgoingShareGroup> = {};
        let initialFetchDone = false;
        if (mount && !browserRef.current) {
            const resourceBrowser = new ResourceBrowser<UFile>(mount, RESOURCE_NAME, {...opts});
            resourceBrowser.init(browserRef, features, undefined, browser => {
                browser.setColumns(isSelector ? selectorRowTitles : rowTitles);
                if (isSelector) browser.root.style.height = "100%";
                if (compactFilters) {
                    browser.on("renderUtilityControls", container => renderHiddenFilesToggle(container, browser));
                }

                const updateStatusSelection = () => setStatusBarData(current => current == null ? null : {
                    ...current,
                    selected: browser.findSelectedEntries(),
                });
                browser.on("rowSelectionUpdated", updateStatusSelection);

                const loadStatus = async (path: string, collection: FileCollection) => {
                    if (opts?.embedded || opts?.isModal) return;
                    const requestId = ++statusRequest.current;
                    if (path === SEARCH) {
                        setStatusBarData(null);
                        return;
                    }

                    try {
                        const rootPath = `/${pathComponents(path)[0]}`;
                        const directoryPromise = folderCache.retrieve(path, () => callAPI(FilesApi.retrieve({
                            id: path,
                            includeSizes: true,
                        })));
                        const drivePromise = path === rootPath
                            ? directoryPromise
                            : callAPI(FilesApi.retrieve({id: rootPath, includeSizes: true})).catch(() => directoryPromise);
                        const walletsPromise = callAPI(browseWalletsV2({filterType: "STORAGE", itemsPerPage: 250}))
                            .catch(() => ({items: [], itemsPerPage: 250}));
                        const preciseOwnUsagePromise = driveUsageCache.retrieve(
                            `${activeProject.current ?? ""}/${collection.specification.product.provider}/${collection.specification.product.category}`,
                            async () => {
                                const drives = await fetchAll<FileCollection>(next => callAPI(FileCollectionsApi.browse({
                                    itemsPerPage: 250,
                                    next,
                                    filterMemberFiles: "all",
                                    ...opts?.additionalFilters,
                                })));
                                const matchingDrives = drives.filter(it =>
                                    it.specification.product.provider === collection.specification.product.provider &&
                                    it.specification.product.category === collection.specification.product.category
                                );
                                let nextDrive = 0;
                                let bytes = 0;
                                const workers = Array.from({length: Math.min(6, matchingDrives.length)}, async () => {
                                    while (nextDrive < matchingDrives.length) {
                                        const candidate = matchingDrives[nextDrive++];
                                        try {
                                            const root = await callAPI(FilesApi.retrieve({id: `/${candidate.id}`, includeSizes: true}));
                                            bytes += root.status.sizeIncludingChildrenInBytes ?? 0;
                                        } catch {
                                            // Missing permissions are handled by validating the sum against accounting usage.
                                        }
                                    }
                                });
                                await Promise.all(workers);
                                return {bytes};
                            }
                        ).catch(() => undefined);
                        const [directory, drive, wallets] = await Promise.all([
                            directoryPromise,
                            drivePromise,
                            walletsPromise,
                        ]);
                        if (requestId !== statusRequest.current || browser.currentPath !== path) return;
                        const wallet = (wallets.items as WalletV2[]).find(it =>
                            it.paysFor.provider === collection.specification.product.provider &&
                            it.paysFor.name === collection.specification.product.category
                        );
                        setStatusBarData({
                            path,
                            directory,
                            drive,
                            wallet,
                            selected: browser.findSelectedEntries(),
                            visualizationSupported: (collection.status.resolvedSupport?.support as FileCollectionSupport | undefined)?.stats?.visualization === true,
                        });
                        const preciseOwnUsage = await preciseOwnUsagePromise;
                        if (requestId !== statusRequest.current || browser.currentPath !== path) return;
                        setStatusBarData(current => current?.path === path ? {
                            ...current,
                            preciseOwnUsageBytes: preciseOwnUsage?.bytes,
                        } : current);
                    } catch {
                        if (requestId === statusRequest.current) setStatusBarData(null);
                    }
                };

                callAPI(SharesApi.browseOutgoing({itemsPerPage: 250})).then((result: PageV2<OutgoingShareGroup>) => {
                    shares = associateBy(result.items, s => s.sourceFilePath);
                });

                // Syncthing data
                // =========================================================================================================
                let syncthingConfig: Sync.SyncthingConfig | undefined = undefined;
                let syncthingProduct: compute.ComputeProductSupportResolved | null = null;

                // Metadata utilities
                // =========================================================================================================
                // This mostly involves fetching and updating data related to the sensitivity and favorite attributes.
                const findTemplateId = async (file: UFile, namespace: string, version: string): Promise<string> => {
                    const template = Object.values(file.status.metadata?.templates ?? {}).find(it =>
                        it.namespaceName === namespace && it.version == version
                    );

                    if (!template) {
                        return metadataTemplateCache.retrieve(namespace, async () => {
                            const page = await callAPI<PageV2<FileMetadataTemplateNamespace>>(
                                MetadataNamespaceApi.browse({filterName: namespace, itemsPerPage: 250})
                            );
                            if (page.items.length === 0) return "";
                            return page.items[0].id;
                        });
                    }

                    return template.namespaceId;
                }

                const findFavoriteStatus = async (file: UFile): Promise<boolean> => {
                    const templateId = await findTemplateId(file, "favorite", "1.0.0");
                    if (!templateId) return false;

                    const entry = file.status.metadata?.metadata[templateId]?.[0];
                    if (!entry || entry.type === "deleted") return false;
                    return entry.specification.document.favorite;
                };

                const findSensitivity = async (file: UFile): Promise<SensitivityLevel | null> => {
                    if (!isSensitivitySupported(file)) return null;

                    const sensitivityTemplateId = await findTemplateId(file, FileSensitivityNamespace,
                        FileSensitivityVersion);
                    if (!sensitivityTemplateId) return SensitivityLevel.PRIVATE;

                    const entry = file.status.metadata?.metadata[sensitivityTemplateId]?.[0];
                    if (!entry || entry.type === "deleted") return SensitivityLevel.PRIVATE;
                    return entry.specification.document.sensitivity;
                };

                function translateFilters(record?: Record<string, string>): Record<string, string> {
                    const result = {...record};
                    const showHiddenFiles = result["showHiddenFiles"] == "true";
                    delete result["showHiddenFiles"];
                    result["filterHiddenFiles"] = (!showHiddenFiles).toString();
                    return result;
                }

                // Operations
                // =========================================================================================================
                // This is split into two sections. The first section contains generic functions which can be re-used for
                // various purposes. All of these operations will optimistically update the UI and send the appropriate
                // network calls. The second section related to the operations which show up in the context menu and the
                // header.
                const setFavoriteStatus = async (file: UFile, isFavorite: boolean, render: boolean = true) => {
                    const templateId = await findTemplateId(file, "favorite", "1.0.0");
                    if (!templateId) return;
                    if (!file.status.metadata) file.status.metadata = {metadata: {}, templates: {}};
                    const currentMetadata: FileMetadataHistory = file.status.metadata;
                    const favorites: FileMetadataDocumentOrDeleted[] = currentMetadata.metadata[templateId] ?? [];
                    let mostRecentStatusId = "";
                    for (let i = 0; i < favorites.length; i++) {
                        if (favorites[i].id === "fake_entry") continue;
                        if (favorites[i].type !== "metadata") continue;

                        mostRecentStatusId = favorites[i].id;
                        break;
                    }

                    favorites.unshift({
                        type: "metadata",
                        status: {
                            approval: {type: "not_required"},
                        },
                        createdAt: 0,
                        createdBy: "",
                        specification: {
                            templateId: templateId!,
                            changeLog: "",
                            document: {favorite: isFavorite},
                            version: "1.0.0",
                        },
                        id: "fake_entry",
                    });

                    currentMetadata.metadata[templateId] = favorites;
                    file.status.metadata = currentMetadata;

                    if (!isFavorite) {
                        sidebarFavoriteCache.remove(file.id);
                        callAPI(
                            metadataDocumentApi.delete(
                                bulkRequestOf({
                                    changeLog: "Remove favorite",
                                    id: mostRecentStatusId
                                })
                            )
                        ).then(doNothing);
                    } else {
                        callAPI(
                            metadataDocumentApi.create(bulkRequestOf({
                                fileId: file.id,
                                metadata: {
                                    document: {favorite: isFavorite},
                                    version: "1.0.0",
                                    changeLog: "New favorite status",
                                    templateId: templateId
                                }
                            }))
                        ).then(({responses}: BulkResponse<FindByStringId>) => {
                            currentMetadata.metadata[templateId][0].id = responses[0].id;
                            sidebarFavoriteCache.add({
                                path: file.id,
                                metadata: currentMetadata.metadata[templateId][0] as FileMetadataDocument
                            });
                        });
                    }

                    if (render) browser.renderRows();
                };

                const fakeFile = (
                    path: string,
                    opts?: {
                        type?: FileType,
                        hint?: FileIconHint,
                        modifiedAt?: number,
                        size?: number
                    }
                ): UFile => {
                    let likelyProduct: ProductReference = {id: "", provider: "", category: ""};
                    const drive = collectionCache.retrieveFromCacheOnly(pathComponents(path)[0]);
                    if (drive) likelyProduct = drive.specification.product;

                    let likelyOwner: ResourceOwner = {createdBy: Client.username ?? "", project: Client.projectId};
                    if (drive) likelyOwner = drive.owner;

                    let likelyPermissions: ResourcePermissions = {myself: ["ADMIN", "READ", "EDIT"]};
                    if (drive) likelyPermissions = drive.permissions;

                    return {
                        createdAt: opts?.modifiedAt ?? 0,
                        owner: likelyOwner,
                        permissions: likelyPermissions,
                        specification: {
                            product: likelyProduct,
                            collection: ""
                        },
                        id: path,
                        updates: [],
                        status: {
                            type: opts?.type ?? "FILE",
                            modifiedAt: opts?.modifiedAt,
                            sizeInBytes: opts?.size
                        }
                    }
                };

                const insertFakeEntry = (
                    name: string,
                    opts?: {
                        type?: FileType,
                        hint?: FileIconHint,
                        modifiedAt?: number,
                        size?: number
                    }
                ): string => {
                    const page = browser.cachedData[browser.currentPath] ?? [];
                    const existing = page.find(it => fileName(it.id) === name);
                    let actualName: string = name;
                    if (existing != null) {
                        if (opts?.type !== "DIRECTORY") {
                            const hasExtension = name.includes(".");
                            const baseName = name.substring(0, hasExtension ? name.lastIndexOf(".") : undefined);
                            const extension = hasExtension ? name.substring(name.lastIndexOf(".") + 1) : undefined;

                            let attempt = 1;
                            while (true) {
                                actualName = `${baseName}(${attempt})`;
                                if (hasExtension) actualName += `.${extension}`;
                                if (page.find(it => fileName(it.id) === actualName) === undefined) break;
                                attempt++;
                            }
                        } else {
                            return existing.id;
                        }
                    }

                    const path = resolvePath(browser.currentPath) + "/" + actualName;
                    browser.insertEntryIntoCurrentPage(fakeFile(path, opts));
                    return path;
                }

                const copyOrMove = (files: UFile[], target: string, shouldMove: boolean, opts?: {suffix?: string}) => {
                    const initialPath = browser.currentPath;
                    const isMovingFromCurrentDirectory = files.every(it => it.id.startsWith(initialPath + "/"));
                    const suffix = opts?.suffix ?? "";

                    // Prepare the payload and verify that we can in fact do this
                    const requests: FilesMoveRequestItem[] = [];
                    const undoRequests: FilesMoveRequestItem[] = [];
                    for (const file of files) {
                        const oldId = file.id;
                        const newId = target + "/" + fileName(file.id) + suffix;
                        if (shouldMove && (oldId === newId || oldId === target)) {
                            // Invalid. TODO(Dan): Should we write that you cannot do this?
                            return;
                        } else {
                            requests.push({oldId, newId, conflictPolicy: "RENAME"})
                            undoRequests.push({oldId: newId, newId: oldId, conflictPolicy: "RENAME"});
                        }
                    }

                    const requestPayload = bulkRequestOf(...requests);

                    // Optimistically update the user-interface to contain the new state
                    let lastEntry: string | null = null;
                    for (const entry of files) {
                        if (target === browser.currentPath) {
                            lastEntry = insertFakeEntry(
                                fileName(entry.id),
                                {
                                    type: entry.status.type,
                                    modifiedAt: timestampUnixMs(),
                                    size: 0
                                }
                            );
                        }

                        // NOTE(Dan): Putting this after the insertion is consistent with the most common
                        // backends, even though it produces surprising results.
                        if (shouldMove) browser.removeEntryFromCurrentPage(it => it.id === entry.id);
                    }

                    browser.renderRows();
                    if (lastEntry) {
                        const idx = browser.findVirtualRowIndex(it => it.id === lastEntry);
                        if (idx !== null) {
                            browser.ensureRowIsVisible(idx, true, true);
                            browser.select(idx, SelectionMode.SINGLE);
                        }
                    }

                    // Perform the requested action

                    const call = shouldMove ?
                        FilesApi.move(requestPayload) :
                        FilesApi.copy(requestPayload);

                    callAPI(call).catch(err => {
                        sendFailureNotification(extractErrorMessage(err));
                        browser.refresh();
                    });

                    if (shouldMove) {
                        ResourceBrowser.addUndoAction(RESOURCE_NAME, () => {
                            if (browser.currentPath === initialPath && isMovingFromCurrentDirectory) {
                                for (const file of files) {
                                    insertFakeEntry(
                                        fileName(file.id),
                                        {
                                            type: file.status.type,
                                            hint: file.status.icon,
                                            modifiedAt: file.status.modifiedAt,
                                            size: file.status.sizeInBytes
                                        }
                                    );
                                }
                                browser.renderRows();
                            }

                            callAPI(FilesApi.move(bulkRequestOf(...undoRequests)));
                        });
                    }
                };

                const performMoveToTrash = async (files: UFile[]) => {
                    if (files.length === 0) return;

                    try {
                        const collectionId = pathComponents(browser.currentPath)[0];
                        try {
                            const trash = await trashCache.retrieve(collectionId, async () => {
                                const potentialFolder = await callAPI(FilesApi.retrieve({id: `/${collectionId}/Trash`}));
                                if (potentialFolder.status.icon === "DIRECTORY_TRASH") return potentialFolder;
                                throw "Could not find trash folder";
                            });

                            if (files.some(it => it.id.startsWith(trash.id))) {
                                // Note(Jonas): If we are in the trash folder, then maybe don't move to the same folder on delete.
                                return;
                            }
                        } catch (ignored) {
                            // The trash folder probably doesn't exist yet.
                        }

                        for (const f of files) {
                            browser.removeEntryFromCurrentPage(file => file.id === f.id);
                        }

                        browser.renderRows();
                        await callAPI(FilesApi.trash(bulkRequestOf(...files.map(it => ({id: it.id})))));
                        sendSuccessNotification(`${files.length} file(s) moved to trash.`);
                    } catch (e) {
                        displayErrorMessageOrDefault(e, "Failed to delete files");
                        browser.refresh();
                    }
                };

                let shouldRemoveFakeEntry = true;
                const showCreateDirectory = () => {
                    const fakePath = resolvePath(browser.currentPath) + "/" + FakeFileName.split("/")[0];
                    browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                    shouldRemoveFakeEntry = false;
                    insertFakeEntry(FakeFileName, {type: "DIRECTORY"});
                    const idx = browser.findVirtualRowIndex(it => it.id === fakePath);
                    if (idx !== null) browser.ensureRowIsVisible(idx, true);

                    browser.showRenameField(
                        it => it.id === fakePath,
                        () => {
                            browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                            if (!browser.renameValue) return;

                            const realPath = resolvePath(browser.currentPath) + "/" + browser.renameValue;
                            insertFakeEntry(browser.renameValue.split("/")[0], {type: "DIRECTORY"});
                            const idx = browser.findVirtualRowIndex(it => it.id === realPath);
                            if (idx !== null) {
                                browser.ensureRowIsVisible(idx, true, true);
                                browser.select(idx, SelectionMode.SINGLE);
                            }

                            callAPI(FilesApi.createFolder(bulkRequestOf({id: realPath, conflictPolicy: "RENAME"})))
                                .catch(err => {
                                    sendFailureNotification(extractErrorMessage(err));
                                    browser.refresh();
                                });
                        },
                        () => {
                            if (shouldRemoveFakeEntry) browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                        },
                        ""
                    );

                    shouldRemoveFakeEntry = true;
                };

                const showCreateFile = () => {
                    const fakePath = resolvePath(browser.currentPath) + "/" + FakeFileName.split("/")[0];
                    browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                    shouldRemoveFakeEntry = false;
                    insertFakeEntry(FakeFileName, {type: "FILE"});
                    const idx = browser.findVirtualRowIndex(it => it.id === fakePath);
                    if (idx !== null) browser.ensureRowIsVisible(idx, true);

                    browser.showRenameField(
                        it => it.id === fakePath,
                        () => {
                            browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                            if (!browser.renameValue) return;

                            const realPath = resolvePath(browser.currentPath) + "/" + browser.renameValue;
                            insertFakeEntry(browser.renameValue.split("/")[0], {type: "FILE"});
                            const idx = browser.findVirtualRowIndex(it => it.id === realPath);
                            if (idx !== null) {
                                browser.ensureRowIsVisible(idx, true, true);
                                browser.select(idx, SelectionMode.SINGLE);
                            }

                            initEmptyFileUpload(realPath);
                        },
                        () => {
                            if (shouldRemoveFakeEntry) browser.removeEntryFromCurrentPage(it => it.id === fakePath);
                        },
                        ""
                    );

                    shouldRemoveFakeEntry = true;
                };


                const startRenaming = (path: string) => {
                    browser.showRenameField(
                        it => it.id === path,
                        () => {
                            if (!browser.renameValue) return; // No change
                            const parentPath = resolvePath(getParentPath(path));
                            const page = browser.cachedData[parentPath] ?? [];
                            const actualFile = page.find(it => fileName(it.id) === fileName(path));
                            if (actualFile) {
                                const oldId = actualFile.id;
                                actualFile.id = parentPath + "/" + browser.renameValue;
                                page.sort((a, b) => fileName(a.id).localeCompare(fileName(b.id)));
                                const newRow = browser.findVirtualRowIndex(it => it.id === actualFile.id);
                                if (newRow != null) {
                                    browser.ensureRowIsVisible(newRow, true, true);
                                    browser.select(newRow, SelectionMode.SINGLE);
                                }

                                if (oldId === actualFile.id) return; // No change

                                sidebarFavoriteCache.renameInCached(oldId, actualFile.id);

                                callAPI(FilesApi.move(bulkRequestOf({
                                    oldId,
                                    newId: actualFile.id,
                                    conflictPolicy: "REJECT"
                                }))).catch(err => {
                                    sendFailureNotification(extractErrorMessage(err));
                                    sidebarFavoriteCache.renameInCached(actualFile.id, oldId); // Revert on failure
                                    browser.refresh();
                                });

                                ResourceBrowser.addUndoAction(RESOURCE_NAME, () => {
                                    callAPI(FilesApi.move(bulkRequestOf({
                                        oldId: actualFile.id,
                                        newId: oldId,
                                        conflictPolicy: "REJECT"
                                    })));

                                    sidebarFavoriteCache.renameInCached(actualFile.id, oldId); // Revert on undo
                                    actualFile.id = oldId;
                                    browser.renderRows();
                                });
                            }
                        },
                        doNothing,
                        fileName(path)
                    );
                };

                browser.on("fetchFilters", () => [{
                    type: "checkbox",
                    key: "showHiddenFiles",
                    text: "Show hidden files",
                    icon: "heroMagnifyingGlass",
                }]);

                browser.on("fetchOperations", () => {
                    function groupOperations<R>(ops: Operation<UFile, R>[]): OperationOrGroup<UFile, R>[] {
                        const result: OperationOrGroup<UFile, R>[] = [];
                        const restOperations: Operation<UFile, R>[] = [];
                        let splitButtonGroups = new Map<string, Operation<UFile, R>[]>();

                        // Finding split buttons and grouping them together
                        ops.forEach(op => {
                            if (op.splitButtonGroupId) {
                                if (!splitButtonGroups.has(op.splitButtonGroupId)) {
                                    splitButtonGroups.set(op.splitButtonGroupId, [op]);
                                }
                                else {
                                    splitButtonGroups.get(op.splitButtonGroupId)?.push(op);
                                }
                            }
                            else {
                                restOperations.push(op);
                            }
                        });

                        // Creating split buttons
                        splitButtonGroups.forEach((operations, k) => {
                            result.push({
                                color: "secondaryMain",
                                icon: "ellipsis",
                                text: "",
                                iconRotation: 90,
                                operations: operations,
                                buttonStyle: "split",
                            })
                        });

                        let i = 0;
                        // A max of 4 buttons for the view else we collapse them
                        for (; i < restOperations.length && result.length < 4; i++) {
                            const op = restOperations[i];
                            result.push(op);
                        }

                        const overflow: Operation<UFile, R>[] = [];
                        for (; i < restOperations.length; i++) {
                            overflow.push(restOperations[i]);
                        }

                        if (overflow.length > 0) {
                            result.push({
                                color: "secondaryMain",
                                icon: "ellipsis",
                                text: "",
                                iconRotation: 90,
                                operations: overflow,
                            })
                        }

                        return result;
                    }

                    const selected = browser.findSelectedEntries();
                    const callbacks = browser.dispatchMessage("fetchOperationsCallback", fn => fn()) as FileBrowseCallbacks;
                    const actions = FilesApi.retrieveActions();
                    if (!Array.isArray(actions)) {
                        const result = appendOperationsToActions(actions, opts?.additionalOperations ?? [], selected);
                        return isSelector ? selectorActions(result) : result;
                    }
                    const enabledOperations = actions.filter(op => op.enabled(selected, callbacks, selected));
                    if (opts?.additionalOperations) {
                        (opts.additionalOperations).forEach(op => {
                            if (op.enabled(selected, callbacks, selected)) enabledOperations.push(op);
                        })
                    }
                    return groupOperations(enabledOperations);
                });

                browser.on("fetchOperationsCallback", () => {
                    const path = browser.currentPath ?? "";
                    const components = pathComponents(path);
                    const folder = folderCache.retrieveFromCacheOnly(path);

                    const isSearch = path === SEARCH;

                    const collectionId = isSearch ? pathComponents(lastActiveFilePath)[0] : components[0];
                    const collection = collectionCache.retrieveFromCacheOnly(collectionId);
                    if (!collection) return null;

                    const supportByProvider: SupportByProvider = {productsByProvider: {}};
                    supportByProvider.productsByProvider[collection.specification.product.provider] = [collection.status.resolvedSupport!];

                    const callbacks: FileBrowseCallbacks = {
                        supportByProvider,
                        collection: collection,
                        isSearch,
                        directory: folder,
                        dispatch: dispatch,
                        embedded: opts?.embedded,
                        isModal: opts?.isModal ?? false,
                        isWorkspaceAdmin: checkIsWorkspaceAdmin(),
                        navigate: to => navigate(to),
                        reload: () => browser.refresh(),
                        reloadCurrentFolderIfUnpaginated: path => {
                            const files = browser.cachedData[path];
                            if (browser.root.isConnected && browser.currentPath === path && files && files.length < 250) {
                                browser.refresh();
                            }
                        },
                        syncthingConfig,
                        setSynchronization(files: UFile[], shouldAdd: boolean): void {
                            if (!syncthingConfig) return;
                            if (!collection?.specification.product.provider) return;
                            const newConfig = deepCopy(syncthingConfig);

                            const folders = newConfig?.folders ?? []

                            for (const file of files) {
                                if (shouldAdd) {
                                    const newFolders = [...folders];
                                    newConfig.folders = newFolders;

                                    if (newFolders.every(it => it.ucloudPath !== file.id)) {
                                        newFolders.push({id: randomUUID(), ucloudPath: file.id});
                                    }
                                } else {
                                    newConfig.folders = folders.filter(it => it.ucloudPath !== file.id);
                                }
                            }

                            callAPI(Sync.api.updateConfiguration({
                                provider: collection?.specification.product.provider,
                                productId: "syncthing",
                                config: newConfig
                            })).then(() => {
                                syncthingConfig = newConfig;
                                browser.rerender();
                            }).catch(e => {
                                if (didUnmount.current) return;
                                defaultErrorHandler(e);
                            });
                        },
                        openFile(file: UFile, newWindow: boolean): void {
                            if (newWindow) {
                                const target = file.status.type === "FILE" ?
                                    AppRoutes.files.preview(file.id) : AppRoutes.files.path(file.id);
                                window.open("/app" + target, "_blank", "noopener,noreferrer");
                            } else {
                                browser.open(file.id, false, file);
                            }
                        },
                        copyToClipboard(files: UFile[], cut: boolean): void {
                            browser.copyToClipboard(files, cut);
                        },
                        canPasteFromClipboard(): boolean {
                            return browser.canPasteFromClipboard();
                        },
                        pasteFromClipboard(): void {
                            browser.pasteFromClipboard();
                        },
                        startFolderCreation(): void {
                            showCreateDirectory();
                        },
                        startFileCreation(): void {
                            showCreateFile();
                        },
                        creationDisabled: !initialFetchDone,
                        cancelCreation: doNothing,
                        startRenaming(resource: UFile): void {
                            startRenaming(resource.id);
                        },
                        viewProperties(res: UFile): void {
                            showFileProperties(res);
                        },
                        commandLoading: false,
                        invokeCommand: call => callAPI(call),
                        api: FilesApi,
                        isCreating: false,
                        onSelectRestriction: opts?.selection?.show ? file => {
                            const restriction = opts.selection!.show!(file);
                            if (typeof restriction === "string") return false;
                            return restriction && !file.id.endsWith(FakeFileName);
                        } : undefined,
                        onSelect: opts?.selection?.onClick,
                    };

                    return callbacks;
                });

                // Rendering of rows and empty pages
                // =========================================================================================================
                const renderFileIconFromProperties = async (
                    extension: string,
                    isDirectory: boolean,
                    hint?: FileIconHint
                ): Promise<string> => {
                    const hasExt = !!extension;
                    const type = extension ? extensionType(extension.toLocaleLowerCase()) : "binary";

                    const width = 60;
                    const height = 60;

                    if (hint || isDirectory) {
                        let name: IconName;
                        let color: ThemeColor = "FtFolderColor";
                        let color2: ThemeColor = "FtFolderColor2";
                        switch (hint) {
                            case "DIRECTORY_JOBS":
                                name = "ftResultsFolder";
                                break;
                            case "DIRECTORY_SHARES":
                                name = "ftSharesFolder";
                                break;
                            case "DIRECTORY_STAR":
                                name = "ftFavFolder";
                                break;
                            case "DIRECTORY_TRASH":
                                color = "errorMain";
                                color2 = "errorLight";
                                name = "trash";
                                break;
                            default:
                                name = "ftFolder";
                                break;
                        }

                        return ResourceBrowser.icons.renderIcon({name, color, color2, width, height});
                    }

                    return ResourceBrowser.icons.renderSvg(
                        "file-" + extension,
                        () => <SvgFt color={getCssPropertyValue("FtIconColor")} color2={getCssPropertyValue("FtIconColor2")} hasExt={hasExt}
                            ext={extension} type={type} width={width} height={height} />,
                        width,
                        height
                    );
                };

                const renderFileIcon = (file: UFile): Promise<string> => {
                    const ext = file.id.indexOf(".") !== -1 ? extensionFromPath(file.id) : undefined;
                    const ext4 = ext?.substring(0, 4) ?? "File";
                    return renderFileIconFromProperties(ext4, file.status.type === "DIRECTORY", file.status.icon);
                };

                browser.on("renderTitle", (file, titleStat, row) => {
                    row.container.setAttribute("data-file", file.id);

                    const [icon, setIcon] = ResourceBrowser.defaultIconRenderer();
                    titleStat.append(icon);

                    if (syncthingConfig?.folders?.find(it => it.ucloudPath === file.id) != null) {
                        folderNote(icon, "Synchronized with Syncthing", "60px", "12px", 230, "check");
                    }

                    const title = ResourceBrowser.defaultTitleRenderer(fileName(file.id), row);
                    titleStat.append(title);

                    if (isReadonly(file.permissions.myself)) {
                        folderNote(icon, "Read-only", "60px", "34px", 108, "heroInformationCircle");
                    }

                    const share = shares[file.id];
                    if (share) {
                        folderNote(icon, "This file is shared with other users", "30px", "34px", 250, "heroShare", () => navigate(AppRoutes.shares.sharedByMeFile(share.sourceFilePath)))
                    }

                    const isOutOfDate = () => row.container.getAttribute("data-file") !== file.id;

                    renderFileIcon(file).then(url => {
                        if (isOutOfDate()) return;
                        setIcon(url);
                    });

                    const favoriteIcon = favoriteRowIcon(row);

                    findFavoriteStatus(file).then(async isFavorite => {
                        const filledStarColor: ThemeColor = "favoriteColor";
                        const unfilledStarColor: ThemeColor = "favoriteColorEmpty";
                        const icon = await ResourceBrowser.icons.renderIcon({
                            name: (isFavorite ? "starFilled" : "starEmpty"),
                            color: (isFavorite ? filledStarColor : unfilledStarColor),
                            color2: "iconColor2",
                            height: 64,
                            width: 64
                        });

                        row.star.setAttribute("data-favorite", isFavorite.toString());

                        if (isOutOfDate()) return;

                        favoriteIcon.src = icon;
                    });
                });

                browser.on("renderStat1", (file, stat, row) => {
                    const isOutOfDate = () => row.container.getAttribute("data-file") !== file.id;
                    const wrapper = document.createElement("div");
                    stat.append(wrapper);

                    findSensitivity(file).then(sensitivity => {
                        if (isOutOfDate()) return;
                        wrapper.innerHTML = ""; // NOTE(Dan): Clear the container regardless
                        if (!sensitivity) return;

                        const badge = divHtml("");
                        badge.classList.add("sensitivity-badge");
                        badge.classList.add(sensitivity.toString().toUpperCase());
                        badge.innerText = sensitivity.toString().charAt(0);
                        badge.style.cursor = "pointer";
                        badge.onclick = () => addFileSensitivityDialog(file, call => callAPI(call), () => {
                            browserRef.current?.refresh();
                        });

                        HTMLTooltip(badge, divHtml("File's sensitivity is " + sensitivity.toString().toLocaleLowerCase()));
                        wrapper.append(badge);
                    });
                });

                browser.on("renderStat2", (file, stat) => {
                    const modifiedAt = file.status.modifiedAt ?? file.status.accessedAt ?? timestampUnixMs();
                    stat.replaceChildren(createHTMLElements({
                        tagType: "div",
                        style: {marginTop: "auto", marginBottom: "auto"},
                        innerText: opts?.selection ?
                            dateToDateStringOrTime(modifiedAt) :
                            stat.innerText = dateToString(modifiedAt)
                    }));
                });

                browser.on("renderStat3", (file, stat) => {
                    if (file.status.sizeIncludingChildrenInBytes != null || file.status.type !== "DIRECTORY") {
                        stat.replaceChildren(createHTMLElements({
                            tagType: "div",
                            style: { marginTop: "auto", marginBottom: "auto" },
                            innerText: sizeToString(file.status.sizeIncludingChildrenInBytes ?? file.status.sizeInBytes ?? null)
                        }));
                    }
                });

                ResourceBrowser.icons.renderIcon({
                    name: "ftFolder",
                    color: "FtFolderColor",
                    color2: "FtFolderColor2",
                    height: 256,
                    width: 256
                }).then(icon => {
                    const fragment = document.createDocumentFragment();
                    fragment.append(image(icon, {height: 60, width: 60}));
                    browser.defaultEmptyGraphic = fragment;
                });

                browser.on("renderEmptyPage", reason => {
                    // NOTE(Dan): The reasons primarily come from the prefetch() function which fetches the data. If you
                    // want to recognize new error codes, then you should add the logic in prefetch() first.
                    const e = browser.emptyPageElement;
                    switch (reason.tag) {
                        case EmptyReasonTag.LOADING: {
                            e.reason.append("We are fetching your files...");
                            break;
                        }

                        case EmptyReasonTag.EMPTY: {
                            e.reason.append("This folder is empty");
                            break;
                        }

                        case EmptyReasonTag.NOT_FOUND_OR_NO_PERMISSIONS: {
                            e.reason.append("We could not find any data related to this folder. " +
                                "Check to see if it still exists and you have the appropriate permissions to access it.");
                            e.providerReason.append(reason.information ?? "");
                            break;
                        }

                        case EmptyReasonTag.UNABLE_TO_FULFILL: {
                            e.reason.append("This folder is currently unavailable, try again later.");
                            e.providerReason.append(reason.information ?? "");
                            break;
                        }
                    }

                    if (reason.information === "Invalid file type") {
                        navigate(AppRoutes.files.preview(browser.currentPath));
                    }
                });

                // Rendering of breadcrumbs and the location bar
                // =========================================================================================================
                browser.on("generateBreadcrumbs", path => {
                    if (path === SEARCH) {
                        // Disallow locationbar when we are in search-mode.
                        browser.features.locationBar = false;
                        return [{absolutePath: SEARCH, title: `Search results for "${browser.searchQuery}"`}]
                    }

                    collectionCacheForCompletion.retrieve("", () =>
                        callAPI(FileCollectionsApi.browse({
                            itemsPerPage: 250,
                            filterMemberFiles: "all",
                        })).then(res => res.items)
                    ).then(doNothing);

                    // Note(Jonas): Allow locationbar as we are not in search mode.
                    browser.features.locationBar = true;

                    const components = pathComponents(path);
                    const collection = collectionCache.retrieveFromCacheOnly(components[0]);
                    const collectionName = collection ?
                        `${collection.specification.title} (${components[0]})` :
                        components[0];

                    let builder = "";
                    const result: {title: string, absolutePath: string}[] = [];
                    for (let i = 0; i < components.length; i++) {
                        const component = components[i];
                        builder += "/";
                        builder += component;

                        result.push({title: i === 0 ? collectionName : component, absolutePath: builder});
                    }

                    let pIcon = browser.header.querySelector("div.header-first-row > div.provider-icon");
                    if (!pIcon) {
                        const disallowNavigation = opts?.isModal || opts?.embedded;
                        const providerIconWrapper = createHTMLElements({
                            tagType: "div",
                            className: "provider-icon",
                            style: disallowNavigation ? {gridArea: "p-icon"} : {cursor: "pointer", gridArea: "p-icon"}
                        });

                        if (!disallowNavigation) providerIconWrapper.title = "Go to drives";
                        providerIconWrapper.style.marginRight = "6px";
                        const navbar = browser.header.querySelector("div.header-first-row");
                        if (navbar) navbar.prepend(providerIconWrapper);
                        if (!disallowNavigation) {
                            providerIconWrapper.onclick = () => {
                                navigate(AppRoutes.files.drives());
                            }
                        }
                        pIcon = providerIconWrapper;
                    }

                    pIcon.replaceChildren();

                    if (pIcon) {
                        const icon = providerIcon(collection?.specification.product.provider ?? "", {
                            fontSize: "22px", width: "35px", height: "35px"
                        });
                        icon.style.marginRight = "8px";
                        pIcon.replaceChildren(icon);
                    }

                    if (!opts?.isModal) {
                        const project = collection?.owner.project;
                        if (collection && project != Client.projectId) {
                            result.unshift({
                                absolutePath: "",
                                title: project ? projectTitleFromCache(project) : "My workspace"
                            });
                        }
                    }

                    return result;
                });

                browser.on("renderLocationBar", prompt => {
                    let path = prompt;
                    if (path.length === 0) return {rendered: path, normalized: path};
                    if (path.startsWith("/")) path = path.substring(1);
                    let endOfFirstComponent = path.indexOf("/");
                    if (endOfFirstComponent === -1) endOfFirstComponent = path.length;

                    let collectionId: string | null = null;

                    const firstComponent = path.substring(0, endOfFirstComponent);
                    if (firstComponent === "~") {
                        const currentComponents = pathComponents(browser.currentPath);
                        if (currentComponents.length > 0) collectionId = currentComponents[0];
                    } else {
                        const parenthesisStart = firstComponent.indexOf("(");
                        const parenthesisEnd = firstComponent.indexOf(")");
                        if (parenthesisStart !== -1 && parenthesisEnd !== -1 && parenthesisStart < parenthesisEnd) {
                            const parsedNumber = parseInt(firstComponent.substring(parenthesisStart + 1, parenthesisEnd));
                            if (!isNaN(parsedNumber) && parsedNumber > 0) {
                                collectionId = parsedNumber.toString();
                            }
                        } else {
                            const parsedNumber = parseInt(firstComponent);
                            if (!isNaN(parsedNumber) && parsedNumber > 0) {
                                collectionId = parsedNumber.toString();
                            }
                        }
                    }

                    if (collectionId === null) {
                        return {rendered: prompt, normalized: prompt};
                    }

                    let collection = collectionCache.retrieveFromCacheOnly(collectionId);
                    if (collection === undefined) {
                        const entries = collectionCacheForCompletion.retrieveFromCacheOnly("") ?? [];
                        for (const entry of entries) {
                            if (entry.id === collectionId) {
                                collection = entry;
                                break;
                            }
                        }
                    }
                    const collectionName = collection ? `${collection.specification.title} (${collectionId})` : collectionId;
                    const remainingPath = path.substring(endOfFirstComponent);

                    return {
                        rendered: `/${collectionName}${remainingPath}`,
                        normalized: `/${collectionId}${remainingPath}`
                    };
                });

                browser.on("generateTabCompletionEntries", (pathPrefix, allowFetch) => {
                    const parentPath =
                        pathPrefix === "/" ?
                            "/" :
                            pathPrefix.endsWith("/") ?
                                pathPrefix :
                                resolvePath(getParentPath(pathPrefix));

                    let autoCompletionEntries: string[] | null;
                    let page: UFile[] | FileCollection[] | null;
                    if (parentPath === "/") {
                        // Auto-complete drives
                        const collections = collectionCacheForCompletion.retrieveFromCacheOnly("") ?? null;
                        page = collections;
                        autoCompletionEntries = collections?.map(it => it.specification.title.toLowerCase()) ?? null;
                    } else {
                        // Auto-complete folders
                        const cached = browser.cachedData[parentPath]?.filter(it => it.status.type === "DIRECTORY");
                        page = cached ?? null;
                        autoCompletionEntries = cached?.map(it => fileName(it.id).toLowerCase()) ?? null;
                    }

                    if (page == null || autoCompletionEntries == null) {
                        if (!allowFetch) return [];

                        if (parentPath === "/") {
                            return collectionCacheForCompletion.retrieve("", () =>
                                callAPI(
                                    FileCollectionsApi.browse({
                                        itemsPerPage: 250,
                                        filterMemberFiles: "all",
                                        ...opts?.additionalFilters
                                    })
                                ).then(res => res.items)
                            ).then(doNothing);
                        } else {
                            return prefetch(parentPath).then(doNothing);
                        }
                    }

                    const fileNamePrefix = pathPrefix.endsWith("/") ?
                        "" :
                        fileName(pathPrefix).toLowerCase();

                    const result: string[] = [];
                    for (let i = 0; i < autoCompletionEntries.length; i++) {
                        const entry = autoCompletionEntries[i];
                        if (entry.startsWith(fileNamePrefix)) {
                            const match = page[i]["id"];
                            result.push(match);
                        }
                    }

                    return result;
                });

                // Network requests
                // =========================================================================================================
                const lastFetch: Record<string, number> = {};
                const inflightRequests: Record<string, Promise<boolean>> = {};


                const prefetch = (path: string): Promise<boolean> => {
                    // TODO(Dan): We can probably replace this with AsyncCache?
                    const now = timestampUnixMs();
                    if (now - (lastFetch[path] ?? 0) < 500) return inflightRequests[path] ?? Promise.resolve(true);
                    lastFetch[path] = now;
                    delete browser.emptyReasons[path];

                    const promise =
                        callAPI(
                            FilesApi.browse({
                                path,
                                ...defaultRetrieveFlags,
                                ...translateFilters(browser.browseFilters),
                                ...opts?.additionalFilters
                            })
                        )
                            .then(result => {
                                browser.registerPage(result, path, true);
                                initialFetchDone = true;
                                scheduleSizesRetry(path, result);
                                return false;
                            }).catch(err => {
                                // TODO(Dan): This partially contains logic which can be re-used.
                                const statusCode = err["request"]?.["status"] ?? 500;
                                const errorCode: string | null = err["response"]?.["errorCode"]?.toString() ?? null;
                                const errorWhy: string | null = err["response"]?.["why"]?.toString() ?? null;

                                let tag: EmptyReasonTag;
                                if (errorCode === "MAINTENANCE") {
                                    tag = EmptyReasonTag.UNABLE_TO_FULFILL;
                                } else if (statusCode < 500) {
                                    tag = EmptyReasonTag.NOT_FOUND_OR_NO_PERMISSIONS;
                                } else {
                                    tag = EmptyReasonTag.UNABLE_TO_FULFILL;
                                }

                                browser.emptyReasons[path] = {
                                    tag,
                                    information: errorWhy ?? undefined
                                };

                                return false;
                            })
                            .finally(() => delete inflightRequests[path]);

                    inflightRequests[path] = promise;
                    return promise;
                };

                const scheduleSizesRetry = (path: string, page: PageV2<UFile>) => {
                    const items = page.items;
                    if (!items.some(it => it.status.type === "DIRECTORY" && it.status.sizeIncludingChildrenInBytes == null)) return;

                    const collectionId = pathComponents(path)[0];
                    const collection = collectionCache.retrieveFromCacheOnly(collectionId);
                    const support = collection?.status?.resolvedSupport?.support as FileCollectionSupport | undefined;
                    if (support != null && support.stats?.sizeIncludingChildrenInBytes !== true) return;

                    setTimeout(() => {
                        if (didUnmount.current) return;
                        if (browser.currentPath !== path) return;
                        if (lastFetch[path] == null) return;

                        callAPI(
                            FilesApi.browse({
                                path,
                                ...defaultRetrieveFlags,
                                includeSizesNonBlocking: false,
                                ...translateFilters(browser.browseFilters),
                                ...opts?.additionalFilters
                            })
                        ).then(result => {
                            if (didUnmount.current) return;
                            if (browser.currentPath !== path) return;

                            const sizesUpdated = result.items.some(it =>
                                it.status.type === "DIRECTORY" && it.status.sizeIncludingChildrenInBytes != null
                            );
                            if (!sizesUpdated) return;

                            const sizeById = new Map(result.items
                                .filter(it => it.status.sizeIncludingChildrenInBytes != null)
                                .map(it => [it.id, it.status.sizeIncludingChildrenInBytes!]));
                            const current = browser.cachedData[path];
                            if (current == null) return;
                            for (const file of current) {
                                const size = sizeById.get(file.id);
                                if (size != null) file.status.sizeIncludingChildrenInBytes = size;
                            }
                            browser.renderRows();
                        }).catch(doNothing);
                    }, 500);
                };

                browser.on("skipOpen", (oldPath, newPath, resource) => resource?.id.endsWith(FakeFileName) ?? false);
                browser.on("open", (oldPath, newPath, resource) => {
                    if (resource?.status.type === "FILE") {
                        if (opts?.selection) {
                            const doShow = opts.selection.show ?? (() => true);
                            if (doShow(resource)) {
                                opts.selection.onClick(resource);
                            }
                            browser.open(oldPath, true);
                            return;
                        }
                        navigate(`/files/properties/${encodeURIComponent(resource.id)}/`)
                        return;
                    }

                    if (oldPath === SEARCH && newPath === SEARCH && activeSearchQuery !== undefined) {
                        const query = activeSearchQuery;
                        browser.dispatchMessage("search", fn => fn(query));
                        return;
                    }
                    if (newPath !== SEARCH) {
                        lastActiveFilePath = newPath;
                        setLastActivePath(newPath);
                        activeSearchQuery = undefined;
                        stopSearch();
                    }
                    if (isSelector) setSelectorActivePath(newPath);
                    setStatusBarData(null);

                    if (openTriggeredByPath.current === newPath) {
                        openTriggeredByPath.current = null;
                    } else if (!isSelector) {
                        // Note(Jonas): Edge case that we want to navigate to FileTable on breadcrumb click (Job/View)
                        if (!isInitialMount.current && (oldPath !== newPath || opts?.embedded)) {
                            navigate("/files?path=" + encodeURIComponent(newPath));
                        }
                    }

                    if (!isSelector) {
                        dispatch(
                            genericSet({
                                property: "uploadPath",
                                newValue: newPath, defaultValue: newPath
                            })
                        );
                    }

                    const collectionId = pathComponents(newPath)[0];

                    folderCache
                        .retrieve(newPath, () => callAPI(FilesApi.retrieve({id: newPath, includeSizes: true})))
                        .then(() => browser.renderOperations());

                    collectionCache
                        .retrieve(collectionId, () => callAPI(
                            FileCollectionsApi.retrieve({
                                id: collectionId,
                                includeOthers: true,
                                includeSupport: true,
                                ...opts?.additionalFilters
                            })
                        )).then(collection => {
                            if (!didUnmount.current && !opts?.embedded && !opts?.isModal && browser.currentPath === newPath) {
                                dispatch(terminalSetPageContext({
                                    folder: newPath,
                                    providerId: collection.specification.product.provider,
                                }));
                            }
                            loadStatus(newPath, collection);
                            if (!opts?.embedded) {
                                const collection = collectionCache.retrieveFromCacheOnly(collectionId);
                                if (!collection?.specification.product.provider) return;
                                setProviderRestriction(collection.specification.product.provider);

                                Sync.fetchProducts(collection.specification.product.provider).then(products => {
                                    if (products.length > 0) {
                                        syncthingProduct = products[0];
                                        if (didUnmount.current) return;
                                        Sync.fetchConfig(syncthingProduct?.product.category.provider)
                                            .then(config => {
                                                syncthingConfig = config
                                                browser.renderRows();
                                                browser.renderOperations();
                                            }).catch(doNothing);
                                    }
                                });
                            }

                            browser.renderBreadcrumbs();
                            browser.renderOperations();
                            browser.locationBar.dispatchEvent(new Event("input"));
                        });

                    prefetch(newPath).then(wasCached => {
                        // NOTE(Dan): When wasCached is true, then the previous renderPage() already had the correct data.
                        if (wasCached) return;
                        if (browser.currentPath !== newPath) return;
                        browser.rerender();
                    });

                });

                browser.on("wantToFetchNextPage", async (path) => {
                    const result = await callAPI(
                        FilesApi.browse({
                            path,
                            next: browser.cachedNext[path] ?? undefined,
                            ...defaultRetrieveFlags,
                            ...translateFilters(browser.browseFilters),
                            ...opts?.additionalFilters
                        })
                    );

                    if (path !== browser.currentPath) return;

                    browser.registerPage(result, path, false);
                });

                browser.on("fetchBrowserFeatures", () => {
                    return [{name: "Rename", shortcut: {keys: "F2"}}];
                });

                browser.on("search", query => {
                    stopSearch();
                    activeSearchQuery = query;
                    let currentPath = browser.currentPath;
                    if (currentPath === SEARCH) currentPath = searching;
                    else lastActiveFilePath = currentPath;

                    browser.emptyReasons[SEARCH] = {
                        tag: EmptyReasonTag.NOT_FOUND_OR_NO_PERMISSIONS,
                        information: query ? "" : "Search query is empty."
                    };

                    searching = currentPath;
                    browser.open(SEARCH);
                    // Note(Jonas): Slighty different approach to ensure race conditions doesn't end up with duplicates.
                    // It used to directly use `browser.cachedData[SEARCH]`, but this could refer to a different array compared to what we expect.
                    // Using `newCachedData` directly allows filling up data that will be automatically discarded on function termination if not stored in the record.
                    const newCachedData: UFile[] = [];
                    browser.cachedData[SEARCH] = newCachedData;
                    browser.searchQuery = query;
                    browser.renderRows();
                    browser.renderOperations();
                    browser.renderBreadcrumbs();
                    const connection = WSFactory.open(
                        "/files",
                        {
                            reconnect: false,
                            onClose: conn => {
                                if (searchConnection !== conn) return;
                                searchConnection = undefined;
                                if (browser.currentPath !== SEARCH) return;
                                browser.emptyReasons[SEARCH] = {
                                    tag: EmptyReasonTag.NOT_FOUND_OR_NO_PERMISSIONS,
                                    information: "Search was interrupted. Please try again."
                                };
                                browser.renderRows();
                                displayErrorMessageOrDefault(null, "Search was interrupted. Please try again.");
                            },
                            init: async (conn) => {
                                if (searchConnection !== conn) {
                                    conn.close();
                                    return;
                                }
                                try {
                                    await conn.subscribe({
                                        call: "files.streamingSearch",
                                        payload: {
                                            query,
                                            flags: {filterHiddenFiles: browser.browseFilters["showHiddenFiles"] !== "true"},
                                            currentFolder: currentPath
                                        },
                                        handler: (message) => {
                                            if (browser.currentPath !== SEARCH || searchConnection !== connection) {
                                                connection.close();
                                                return;
                                            }

                                            if (message.payload?.["type"] === "result") {
                                                const result = message.payload["batch"];
                                                // TODO(Jonas): Handle page change before adding results.
                                                const data = newCachedData;
                                                data.push(...result);
                                                browser.renderRows();
                                                browser.renderOperations();
                                            } else if (message.payload?.["type"] === "end_of_results") {
                                                searchConnection = undefined;
                                                connection.close();
                                            } else if (message.payload?.["type"] === "error") {
                                                browser.emptyReasons[SEARCH] = {
                                                    tag: EmptyReasonTag.NOT_FOUND_OR_NO_PERMISSIONS,
                                                    information: "Search is unavailable. The storage index may still be building."
                                                };
                                                browser.renderRows();
                                                displayErrorMessageOrDefault(null, "Search is unavailable. The storage index may still be building.");
                                                searchConnection = undefined;
                                                connection.close();
                                            }
                                        }
                                    });
                                } catch (e) {
                                    displayErrorMessageOrDefault(e, "Failed to fetch search results.");
                                }
                            }
                        }
                    )
                    searchConnection = connection;
                });

                browser.on("searchHidden", () => {
                    browser.open(lastActiveFilePath, true);
                });

                // Event handlers related to user input
                // =========================================================================================================
                // This section includes handlers for clicking various UI elements and handling shortcuts.
                browser.on("unhandledShortcut", (ev) => {
                    let didHandle = true;
                    if (ev.ctrlKey || ev.metaKey) {
                        switch (ev.code) {
                            case "Backspace": {
                                performMoveToTrash(browser.findSelectedEntries());
                                break;
                            }
                            default: {
                                didHandle = false;
                                break;
                            }
                        }
                    } else if (ev.altKey) {
                        switch (ev.code) {
                            default: {
                                didHandle = false;
                                break;
                            }
                        }
                    } else {
                        switch (ev.code) {
                            case "Delete": {
                                performMoveToTrash(browser.findSelectedEntries());
                                break;
                            }

                            case "F2": {
                                const selected = browser.findSelectedEntries();
                                if (selected.length === 1) {
                                    startRenaming(selected[0].id);
                                }
                                break;
                            }

                            default: {
                                didHandle = false;
                                break;
                            }
                        }
                    }

                    if (didHandle) {
                        ev.preventDefault();
                        ev.stopPropagation();
                    }
                });

                browser.on("copy", (entries, target) => copyOrMove(entries, target, false));
                browser.on("move", (entries, target) => copyOrMove(entries, target, true));

                browser.on("starClicked", (entry) => {
                    (async () => {
                        const currentStatus = await findFavoriteStatus(entry);
                        await setFavoriteStatus(entry, !currentStatus);
                    })();
                });

                // Drag-and-drop
                // =========================================================================================================
                browser.on("validDropTarget", file => file.status.type === "DIRECTORY");
                browser.on("renderDropIndicator", (selectedFiles, target) => {
                    const content = browser.entryDragIndicatorContent;
                    if (selectedFiles.length === 0) {
                        content.append("No files");
                        return;
                    }

                    const icon = image(placeholderImage, {width: 16, height: 16});
                    content.append(icon);
                    renderFileIcon(selectedFiles[0]).then(url => icon.src = url);

                    let text: string;
                    if (selectedFiles.length === 1) {
                        if (target) text = `${fileName(selectedFiles[0].id).substring(0, 30)} into ${fileName(target).substring(0, 30)}`
                        else text = fileName(selectedFiles[0].id).substring(0, 50);
                    } else {
                        text = `${selectedFiles.length} files`;
                        if (target) text += ` into ${fileName(target).substring(0, 30)}`;
                    }

                    content.append(visualizeWhitespaces(text));
                });

                // Utilities required for the ResourceBrowser to understand the structure of the file-system
                // =========================================================================================================
                // This usually includes short functions which describe when certain actions should take place and what
                // the internal structure of a file is.
                browser.on("pathToEntry", f => f.id);
                browser.on("nameOfEntry", f => fileName(f.id));
                browser.on("sort", page => {
                    const sortBy = browser.browseFilters["sortBy"] as SortById;
                    // Note(Jonas): Default to "ascending" behavior if none is set.
                    const descending = browser.browseFilters["sortDirection"] === "descending";
                    if (sortBy === "MODIFIED_AT") {
                        if (descending) {
                            return page.sort((b, a) => (a.status.modifiedAt ?? 0) - (b.status.modifiedAt ?? 0));
                        } else {
                            return page.sort((a, b) => (a.status.modifiedAt ?? 0) - (b.status.modifiedAt ?? 0));
                        }
                    } else if (sortBy === "SIZE") {
                        if (descending) {
                            return page.sort((b, a) => (a.status.sizeInBytes ?? 0) - (b.status.sizeInBytes ?? 0));
                        } else {
                            return page.sort((a, b) => (a.status.sizeInBytes ?? 0) - (b.status.sizeInBytes ?? 0));
                        }
                    }

                    // sortBy === undefined || sortBy === "PATH"
                    if (descending) {
                        return page.sort((b, a) => a.id.localeCompare(b.id));
                    } else {
                        return page.sort((a, b) => a.id.localeCompare(b.id));
                    }
                });
            });

            if (!opts?.embedded && !opts?.isModal) {
                const statusHost = document.createElement("div");
                statusHost.style.flexGrow = "0";
                statusHost.style.flexShrink = "0";
                statusHost.style.minHeight = "52px";
                mount.append(statusHost);
                setStatusBarTarget(statusHost);
            }
        }

        const b = browserRef.current;
        if (b) {
            b.header.setAttribute("data-no-gap", "");
            b.renameField.style.left = "74px";
        }

        if (!isSelector) {
            addProjectSwitcherInPortal(browserRef, setSwitcherWorkaround, setLocalProject ? {setLocalProject, initialProject: activeProject.current} : undefined);
        }
        return stopSearch;
    }, []);

    const setLocalProject = opts?.managesLocalProject ? async (projectId?: string) => {
        const b = browserRef.current;
        if (b) {
            b.canConsumeResources = await checkCanConsumeResources(projectId ?? null, {api: FilesApi});
        }
        activeProject.current = projectId;
        clearAndFetchCollections();
    } : undefined;

    const openFromSidebar = React.useCallback(async (path: string, projectId?: string) => {
        const b = browserRef.current;
        if (!b) return;
        if (activeProject.current !== projectId) {
            activeProject.current = projectId;
            collectionCacheForCompletion.invalidateAll();
            b.cachedData = {};
            b.cachedNext = {};
            b.emptyReasons = {};
            b.canConsumeResources = await checkCanConsumeResources(projectId ?? null, {api: FilesApi});
        }

        selectorPathRef.current = path;
        setSelectorActivePath(path);
        b.open(path);
        document.querySelector("[data-drive-navigation]")?.toggleAttribute("data-drive-navigation");
    }, []);

    React.useEffect(() => {
        if (!isSelector) return;
        const listener = (event: KeyboardEvent) => {
            if (event.key === "Escape" && browserRef.current?.clearSelection()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                return;
            }
            if (!event.altKey || (!event.ctrlKey && !event.metaKey) || event.shiftKey) return;
            if (event.code === "Digit1") {
                event.preventDefault();
                event.stopPropagation();
                selectorTree.current?.activate();
            } else if (event.code === "Digit2") {
                event.preventDefault();
                event.stopPropagation();
                selectorTree.current?.deactivate();
                mountRef.current?.focus({preventScroll: true});
            }
        };
        window.addEventListener("keydown", listener, true);
        return () => window.removeEventListener("keydown", listener, true);
    }, [isSelector]);

    useLayoutEffect(() => {
        const b = browserRef.current;
        if (!b) return;

        if (opts?.initialPath !== undefined) {
            (async function () {

                if (selectorPathRef.current === "") {
                    clearAndFetchCollections();
                } else {
                    b.open(selectorPathRef.current);
                }

                b.canConsumeResources = await checkCanConsumeResources(activeProject.current ?? null, {api: FilesApi});
            })();
        } else {
            const path = getQueryParamOrElse(location.search, "path", "");
            if (path) {
                openTriggeredByPath.current = path;
                b.open(path);
            }
        }
    }, [location.search]);

    if (!opts?.isModal && !opts?.embedded) {
        useSetRefreshFunction(() => {
            browserRef.current?.refresh();
        });
    }

    return <FileDropZone>
        <MainContainer main={<>
            <div className={isSelector ? FileSelectorLayoutClass : undefined}>
                {isSelector ? <>
                    <div className="selector-content">
                        <FileTree
                            basePath="/"
                            tree={selectorTree}
                            initialPath={opts?.initialPath}
                            initialProject={opts?.initialProject}
                            additionalFilters={opts?.additionalFilters}
                            selectedPath={selectorActivePath}
                            includeFiles={false}
                            onActivated={openFromSidebar}
                            onKeyboardActivate={() => {
                                selectorTree.current?.deactivate();
                                mountRef.current?.focus({preventScroll: true});
                            }}
                        />

                        <div
                            ref={mountRef}
                            className="selector-browser"
                            tabIndex={-1}
                        />
                    </div>
                    <FileSelectorKeyboardGuide />
                </> : (
                    <div ref={mountRef} />
                )}
            </div>

            {!isSelector && headerControls?.projectSwitcherTarget
                ? createProjectSwitcherPortal(
                    headerControls.projectSwitcherTarget,
                    setLocalProject ? {setLocalProject, initialProject: activeProject.current} : undefined,
                )
                : switcher}
            {statusBarTarget && statusBarData ? createPortal(<FileBrowserStatusBar data={statusBarData} />, statusBarTarget) : null}
        </>} />
    </FileDropZone>;

    function clearAndFetchCollections() {
        const b = browserRef.current;
        if (!b) return;

        collectionCacheForCompletion.invalidateAll();
        collectionCacheForCompletion.retrieveWithInvalidCache("", () => callAPI(
            FileCollectionsApi.browse({
                itemsPerPage: 250,
                filterMemberFiles: "all",
                ...opts?.additionalFilters,
            })
        ).then(res => {
            const [first] = res.items;
            if (first) {
                selectorPathRef.current = first.id;
                b.open(selectorPathRef.current);
            }
            b.dispatchMessage("generateBreadcrumbs", f => f(selectorPathRef.current));
            return res.items;
        }));
    }
}

export default FileBrowse;

function selectorActions<T, C>(actions: ResourceBrowserActions<T, C>): ResourceBrowserActions<T, C> {
    // TODO(Dan): Lazy hack to clean up the actions.

    const allowed = new Set(["View drives", "Use this folder", "Upload files", "New folder", "New file", "Create folder", "Create file"]);
    const filter = (entries: ActionEntry<T, C>[]): ActionEntry<T, C>[] => entries.filter(entry =>
        entry !== "divider" && typeof entry.text === "string" && allowed.has(entry.text)
    );
    return {
        ...actions,
        topbar: filter(actions.topbar ?? []),
        contextMenu: filter(actions.contextMenu ?? []),
    };
}

function FileDropZone({ children }: React.PropsWithChildren): React.ReactNode {
    const [, setUploaderVisible] = useGlobal("uploaderVisible", false);

    const onFileDrop = React.useCallback(async e => {
        e.preventDefault();
        e.stopPropagation();
        setHasValidDragTarget(0);
        if (findDomAttributeFromAncestors(e.target, "data-scroller-wrapper")) {
            setUploaderVisible(true);
            window.dispatchEvent(new CustomEvent<TriggerUploads>(EventKeys.TriggerUploads, {detail: {files: e}}));
        }
    }, []);

    const [hasValidDragTarget, setHasValidDragTarget] = React.useState(0);

    return <Label htmlFor="file-dropzone" onClick={stopPropagationAndPreventDefault} onDrop={e => {
            e.preventDefault();
            e.stopPropagation();
        }}>
            <div
                className={hasValidDragTarget ? ScrollerHighlight : undefined}
                onDragEnter={e => {
                    e.preventDefault();
                    setHasValidDragTarget(it => it + 1);
                }}
                onDragLeave={e => {
                    preventDefault(e);
                    setHasValidDragTarget(it => it - 1);
                }}
                onDragOver={preventDefault}
                onDrop={onFileDrop}
            >
                {children}
                <HiddenInputField id="file-dropzone" type="file" onDrop={onFileDrop} multiple />
            </div>
        </Label>
}

const ScrollerHighlight = injectStyle("color-list", k => `
    ${k} div[data-scroller-wrapper] {
        background-color: var(--primaryLight);
        border: 4px solid var(--primaryMain);
        border-radius: 8px;
        filter: opacity(80%);
        margin-top: -4px;
        margin-left: -4px;
    }

    ${k} .selector-content div[data-scroller-wrapper] {
        margin-left: 0px;
    }

    .dark ${k} div[data-scroller-wrapper] {
        background-color: var(--primaryMain);
        border: 4px solid var(--primaryLight);
    }
`);

function FileSelectorKeyboardGuide(): React.ReactNode {
    return <div className={FileSelectorKeyboardGuideClass}>
        <div className="keyboard-navigation-row">
            <span className={ShortcutClass}>{createKeyboardShortcut("1", ["ctrl", "alt"])}</span>
            <span className="keyboard-navigation-action">Focus sidebar</span>
        </div>
        <div className="keyboard-navigation-row">
            <span className={ShortcutClass}>{createKeyboardShortcut("2", ["ctrl", "alt"])}</span>
            <span className="keyboard-navigation-action">Focus files</span>
        </div>
        <div className="keyboard-navigation-row">
            <div className="keyboard-navigation-keys">
                <span className={ShortcutClass}>↑</span>
                <span className={ShortcutClass}>↓</span>
                <span className={ShortcutClass}>←</span>
                <span className={ShortcutClass}>→</span>
            </div>
            <span className="keyboard-navigation-action">Navigate files</span>
        </div>
        <div className="keyboard-navigation-row">
            <span className={ShortcutClass}>{createKeyboardShortcut("Enter", ["alt"])}</span>
            <span className="keyboard-navigation-action">Select</span>
        </div>
    </div>;
}

export const FileSelectorKeyboardGuideClass = injectStyle("file-selector-keyboard-guide", key => `
    ${key} {
        color: var(--textSecondary);
        font-size: 12px;
        display: flex;
        width: calc(100% + 16px);
        box-sizing: border-box;
        padding: 12px;
        border-top: 1px solid var(--borderColor);
    }

    ${key} .keyboard-navigation-row {
        display: flex;
        flex: 1 1 0;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-width: 0;
        padding: 0 12px;
    }

    ${key} .keyboard-navigation-row + .keyboard-navigation-row {
        border-left: 1px solid var(--borderColor);
    }

    ${key} .keyboard-navigation-keys {
        display: flex;
        gap: 4px;
    }

    ${key} .keyboard-navigation-action {
        white-space: nowrap;
    }

    @media (max-width: 800px) {
        ${key} {
            display: none;
        }
    }
`);

export const FileSelectorLayoutClass = injectStyle("file-selector-layout", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        width: calc(100% + 16px);
        height: calc(90vh - 16px);
        min-height: 336px;
        margin-left: -16px;
    }

    ${k} > .selector-content {
        display: flex;
        flex: 1 1 auto;
        min-height: 0;
        gap: 12px;
    }

    ${k} .selector-browser {
        flex: 1;
        min-width: 0;
        height: 100%;
        outline: none;
    }

    @media (max-width: 600px) {
        ${k} .${SelectorSidebarClass} {
            display: none;
        }

        ${k}[data-drive-navigation] .${SelectorSidebarClass} {
            display: flex;
            width: 100%;
        }

        ${k} .selector-browser {
            margin-left: 8px;
        }

        ${k}[data-drive-navigation] .selector-content div.selector-browser {
            display: none;
        }
    }
`);

const HiddenFilesToggleClass = injectStyle("hidden-files-toggle", k => `
    ${k} {
        width: 24px;
        height: 24px;
        margin-left: 16px;
        padding: 0;
        border: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        background: transparent;
        cursor: pointer;
    }

    ${k} img {
        width: 24px;
        height: 24px;
        margin: 0 !important;
    }
`);

function renderHiddenFilesToggle(container: HTMLElement, browser: ResourceBrowser<UFile>): void {
    const key = "showHiddenFiles";
    let showHiddenFiles = getFilterStorageValue(RESOURCE_NAME, key) === "true";
    const wrapper = document.createElement("button");
    const icon = document.createElement("img");
    const tooltip = divText("");
    wrapper.type = "button";
    wrapper.className = HiddenFilesToggleClass;
    wrapper.appendChild(icon);
    HTMLTooltip(wrapper, tooltip);

    const render = () => {
        wrapper.setAttribute("aria-pressed", showHiddenFiles.toString());
        wrapper.setAttribute("aria-label", showHiddenFiles ? "Hide hidden files" : "Show hidden files");
        tooltip.innerText = showHiddenFiles ?
            "Hidden files are currently shown. Click to hide them." :
            "Hidden files are currently hidden. Click to show them.";
        const expectedState = showHiddenFiles.toString();
        wrapper.dataset.showHiddenFiles = expectedState;
        ResourceBrowser.icons.renderIcon({
            name: showHiddenFiles ? "heroEye" : "heroEyeSlash",
            color: "textPrimary",
            color2: "textPrimary",
            width: 64,
            height: 64,
        }).then(url => {
            if (wrapper.dataset.showHiddenFiles === expectedState) icon.src = url;
        });
    };

    const updateFilter = () => {
        if (showHiddenFiles) browser.browseFilters[key] = "true";
        else delete browser.browseFilters[key];
    };
    updateFilter();
    render();

    const toggleHiddenFiles = () => {
        showHiddenFiles = !showHiddenFiles;
        setFilterStorageValue(RESOURCE_NAME, key, showHiddenFiles.toString());
        updateFilter();
        render();
        browser.open(browser.currentPath, true);
    };
    wrapper.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        toggleHiddenFiles();
    };
    container.appendChild(wrapper);
}

function folderNote(
    el: HTMLElement,
    tooltipContent: string,
    left: string,
    top: string,
    contentWidth: number,
    iconName: IconName,
    onClick?: () => void
): void {
    const iconWrapper = createHTMLElements({
        tagType: "div",
        style: {
            position: "absolute",
            left,
            top,
            backgroundColor: "var(--primaryMain)",
            height: "12px",
            width: "12px",
            padding: "4px",
            borderRadius: "8px",
            cursor: "pointer"
        }
    });

    HTMLTooltip(iconWrapper, divHtml(tooltipContent), {tooltipContentWidth: contentWidth})

    if (onClick) iconWrapper.onclick = e => {e.stopPropagation(); onClick();};

    el.append(iconWrapper);
    const [noteIcon, setNoteIcon] = ResourceBrowser.defaultIconRenderer();
    setIconStyling(noteIcon);
    iconWrapper.appendChild(noteIcon);
    ResourceBrowser.icons.renderIcon({name: iconName, color: "fixedWhite", color2: "fixedWhite", width: 30, height: 30}).then(setNoteIcon);
}

function setIconStyling(icon: HTMLDivElement) {
    icon.style.height = "8px";
    icon.style.width = "8px";
    icon.style.minWidth = icon.style.minHeight = "";
    icon.style.marginLeft = "-2px";
    icon.style.marginTop = "-2px";
    icon.style.display = "block";
}
