import {buildQueryString} from "./Utilities/URIUtilities";

const users = {
    settings: () => "/users/settings",
    avatar: () => "/users/avatar",
    registration: () => "/registration",
    verifyEmail: () => "/verifyEmail",
    verifyResult: () => "/verifyResult",
};

const news = {
    detailed: (id: string | number) => `/news/detailed/${id}`,
    list: (filter: string) => `/news/list/${filter}`,
};

const admin = {
    userCreation: () => "/admin/userCreation",
    features: () => "/admin/features",
    news: () => "/admin/news",
    manageProjects: () => "/admin/manageProjects",
    providers: () => "/admin/providers",
    playground: () => "/playground",
};

const providers = {
    detailed: (id: string) => `/providers/detailed/${id}`
}

const shares = {
    sharedByMe: () => "/shares/outgoing",
    sharedByMeFile: (path: string) => `/shares/outgoing?path=${encodeURI(path)}`,
    sharedWithMe: () => "/shares",
}

const resources = {
    publicIps: () => "/public-ips",
    networks: () => "/networks",
    privateNetworks: () => "/private-networks",
    publicLinks: () => "/public-links",
    licenses: () => "/licenses",
    sshKeys: () => "/ssh-keys",
    apiTokens: () => "/api-tokens",
    apiTokensCreate: () => "/api-tokens/create"
}

const project = {
    members: () => `/projects/members`,
    allocations: () => accounting.allocations(),
    settings: (page: string) => `/project/settings${page === "" ? "" : "/" + page}`,
    subprojects: () => accounting.subAllocations(),
}

const syncthing = {
    syncthing: () => "/syncthing"
}

const cli = {
    downloads: () => "/cli",
}

export interface ApplicationCreatorRoute {
    operation: "newManaged" | "newCustom" | "newVersion" | "fork";
    applicationKind: "managed" | "custom";
    workspace: string;
    name?: string;
    version?: string;
    provider?: string;
    category?: number;
    sourceApplicationKind?: "managed" | "custom";
    sourceProvider?: string;
    returnTo?: string;
}

const apps = {
    landing: () => "/applications",
    category: (categoryId?: number) => buildQueryString(`/applications/category`, {categoryId}),
    categoryCreate: () => "/applications/category/create",
    group: (id: string) => `/applications/group/${id}`,
    search: (q?: string) => "/applications/search" + (q ? `?q=${q}` : ""),
    shell: (jobId: string, rank: string) => `/applications/shell/${jobId}/${rank}`,
    web: (jobId: string, rank: string) => `/applications/web/${jobId}/${rank}`,
    webAuth: () => "/applications/web-auth",
    vnc: (jobId: string, rank: string) => `/applications/vnc/${jobId}/${rank}`,
    creator: (context?: ApplicationCreatorRoute) => buildQueryString(`/applications/creator`, context ?? {}),
};

const appStudio = {
    groups: () => "/applications/studio/groups",
    topPicks: () => "/applications/studio/topPicks",
    hero: () => "/applications/studio/hero",
    spotlights: () => "/applications/studio/spotlights",
    spotlightsEditor: (id?: number) => buildQueryString("/applications/studio/spotlights/editor", {id}),
    categories: () => "/applications/studio/categories",
    app: (app: string) => `/applications/studio/a/${app}`,
    group: (group: string) => `/applications/studio/g/${group}`,
}

const inference = {
    playground: (model?: string, threadId?: string) => buildQueryString("/inference/playground", {model, threadId}),
    models: () => "/inference/models",
    model: (name: string) => buildQueryString("/inference/model", {name}),
}

const jobs = {
    list: () => `/jobs`,
    create: (name: string, version?: string, importId?: string) => buildQueryString(`/jobs/create`, {app: name, version, import: importId}),
    view: (jobId: string) => `/jobs/properties/${jobId}`,
};

const stacks = {
    list: () => "/stacks",
    view: (id: string) => `/stacks/${encodeURIComponent(id)}`,
};

const compute = {
    jobs: () => jobs.list(),
    stacks: () => stacks.list(),
    terminals: () => "/terminals",
    terminalSession: (sessionId: string) => `/terminals/${sessionId}`,
};

const login = {
    login: () => "/login",
    loginExternal: () => "/login/external",
    loginExternalWayf: () => "/login/external/wayf",
    loginSuccess: () => "/loginSuccess",
    loginWayf: () => "/login/wayf",
};

const dashboard = {
    dashboardA: () => "/",
    dashboardB: () => "/dashboard",
};

const resource = {
    properties: (namespace: string, id: string) => `/${namespace}/properties/${encodeURIComponent(id)}`
}

const grants = {
    editor: (id?: string | number) => buildQueryString("/grants", {id}),
    ingoing: () => "/grants/ingoing",
    outgoing: () => "/grants/outgoing",
    grantGiverInitiatedEditor: (opts: {
        title: string,
        projectId?: string,
        piUsernameHint: string,
        start: number,
        end: number,
        subAllocator: boolean,
    }) => buildQueryString("/grants", {...opts, type: "grantGiverInitiated"}),
    newApplication: (values: {
        projectId?: string,
    }) => buildQueryString("/grants", {...values, type: "applicantInitiated"})
}

const accounting = {
    usage: () => "/usage",
    allocations: () => "/allocations",
    receivedAllocations: () => "/allocations/received",
    subAllocations: () => "/allocations/sub-allocated",
    providerTools: () => "/allocations/provider-tools",
}

const files = {
    drives: () => "/drives",
    drive: (driveId: string) => buildQueryString("/files", {path: "/" + driveId}),
    path: (path: string) => buildQueryString("/files", {path}),
    visualize: (path?: string) => buildQueryString("/files/visualize", {path}),
    preview: (path: string) => "/files/properties/" + encodeURIComponent(path)
}

const containerRepositories = {
    browse: () => "/container-repositories",
}

const supportAssist = {
    base: () => "/support-assist",
    user() {
        return this.base() + "/user"
    },
    project() {
        return this.base() + "/project"
    },
    allocation() {
        return this.base() + "/allocation"
    },
    job() {
        return this.base() + "/job"
    },
}

const AppRoutes = {
    apps,
    appStudio,
    inference,
    news,
    dashboard,
    users,
    admin,
    resource,
    shares,
    project,
    resources,
    login,
    jobs,
    stacks,
    compute,
    syncthing,
    cli,
    grants,
    accounting,
    providers,
    files,
    containerRepositories,
    supportAssist,
    prefix: "/app",
};

export default AppRoutes;
