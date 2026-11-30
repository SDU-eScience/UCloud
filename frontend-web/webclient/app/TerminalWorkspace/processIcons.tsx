import * as React from "react";
import {useEffect, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import rawProcessIcons from "@/TerminalWorkspace/processIcons.json";

const processIconExactMap: Record<string, string> = rawProcessIcons as Record<string, string>;
const processIconLowerMap = new Map<string, string>();
for (const [proc, slug] of Object.entries(processIconExactMap)) {
    const lower = proc.toLowerCase();
    if (!processIconLowerMap.has(lower)) {
        processIconLowerMap.set(lower, slug);
    }
}

let cachedIconPaths: Record<string, string> | null = null;
let iconPathsPromise: Promise<Record<string, string>> | null = null;
const pathListeners = new Set<() => void>();

function ensureProcessIconPathsLoaded(): void {
    if (cachedIconPaths !== null || iconPathsPromise !== null) return;
    iconPathsPromise = import("virtual:terminal-process-icons")
        .then(mod => {
            cachedIconPaths = mod.processIconPaths ?? {};
            for (const listener of pathListeners) {
                listener();
            }
            return cachedIconPaths;
        })
        .catch(() => {
            cachedIconPaths = {};
            return cachedIconPaths;
        });
}

function useProcessIconPaths(): Record<string, string> | null {
    const [paths, setPaths] = useState<Record<string, string> | null>(() => cachedIconPaths);

    useEffect(() => {
        if (cachedIconPaths !== null) {
            if (paths !== cachedIconPaths) setPaths(cachedIconPaths);
            return;
        }
        const onLoaded = () => {
            if (cachedIconPaths !== null) {
                setPaths(cachedIconPaths);
            }
        };
        pathListeners.add(onLoaded);
        ensureProcessIconPathsLoaded();
        return () => {
            pathListeners.delete(onLoaded);
        };
    }, [paths]);

    return paths;
}

export function normalizeProcessName(command: string | undefined): string {
    if (!command) return "";
    let name = command.trim();
    if (!name) return "";
    const spaceIdx = name.search(/\s/);
    if (spaceIdx > 0) {
        name = name.slice(0, spaceIdx);
    }
    const slashIdx = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
    if (slashIdx >= 0) {
        name = name.slice(slashIdx + 1);
    }
    if (name.startsWith("-") && name.length > 1) {
        name = name.slice(1);
    }
    return name;
}

export function resolveProcessIconSlug(command: string | undefined): string | null {
    const name = normalizeProcessName(command);
    if (!name) return null;

    if (Object.prototype.hasOwnProperty.call(processIconExactMap, name)) {
        return processIconExactMap[name];
    }

    const lower = name.toLowerCase();
    const lowerMatch = processIconLowerMap.get(lower);
    if (lowerMatch) return lowerMatch;

    // Strip trailing version suffixes like python3.16 or gcc-14
    const dashStripped = lower.replace(/-\d+(?:\.\d+)*$/, "");
    if (dashStripped && dashStripped !== lower) {
        const dashMatch = processIconLowerMap.get(dashStripped);
        if (dashMatch) return dashMatch;
    }

    const numStripped = lower.replace(/\d+(?:\.\d+)*$/, "");
    if (numStripped && numStripped !== lower) {
        const numMatch = processIconLowerMap.get(numStripped);
        if (numMatch) return numMatch;
    }

    return null;
}

export const ProcessIcon = React.memo(function ProcessIcon({
    command,
    size = 14,
    className,
}: {
    command?: string;
    size?: number;
    className?: string;
}): React.ReactNode {
    const slug = resolveProcessIconSlug(command);
    const paths = useProcessIconPaths();
    const svgPath = slug && paths ? paths[slug] : undefined;

    if (!svgPath) {
        return <Icon name="heroCommandLine" size={size} className={className} />;
    }

    return <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        aria-hidden="true"
        className={className}
        style={{display: "block", flex: "none"}}
    >
        <path d={svgPath} />
    </svg>;
});

const MAX_TAB_CLUSTER_ICONS = 3;

export interface TabPaneIconEntry {
    id: string;
    command?: string;
}

export const TabProcessIconCluster = React.memo(function TabProcessIconCluster({
    panes,
    activePaneId,
    hasActivity,
}: {
    panes: TabPaneIconEntry[];
    activePaneId: string | null;
    hasActivity: boolean;
}): React.ReactNode {
    const activePane = panes.find(p => p.id === activePaneId) ?? panes[0];

    if (panes.length <= 1) {
        return <span className={TabIconSingleClass}>
            <ProcessIcon command={activePane?.command} size={15} />
            {hasActivity ? <span className="tab-activity-dot" /> : null}
        </span>;
    }

    const activeSlug = resolveProcessIconSlug(activePane?.command) ?? "__terminal__";
    const others = panes.filter(p => p.id !== activePane?.id);

    // Prioritize distinct icons first so secondary splits surface variety, preserving order within each group.
    const seenSlugs = new Set<string>([activeSlug]);
    const distinctOthers: TabPaneIconEntry[] = [];
    const duplicateOthers: TabPaneIconEntry[] = [];
    for (const pane of others) {
        const slug = resolveProcessIconSlug(pane.command) ?? "__terminal__";
        if (!seenSlugs.has(slug)) {
            seenSlugs.add(slug);
            distinctOthers.push(pane);
        } else {
            duplicateOthers.push(pane);
        }
    }

    const maxSecondary = MAX_TAB_CLUSTER_ICONS - 1;
    const secondary = [...distinctOthers, ...duplicateOthers].slice(0, maxSecondary);
    const overflowCount = Math.max(0, panes.length - (1 + secondary.length));

    const summaryNames = [activePane, ...others]
        .map(p => normalizeProcessName(p?.command))
        .filter(Boolean);
    const clusterTitle = summaryNames.length > 0 ? summaryNames.join(", ") : undefined;

    return <span className={TabIconClusterClass} title={clusterTitle}>
        <span className="cluster-chip active-chip">
            <ProcessIcon command={activePane?.command} size={12} />
        </span>
        {secondary.map((pane, idx) => (
            <span
                key={pane.id}
                className="cluster-chip secondary-chip"
                data-depth={idx + 1}
            >
                <ProcessIcon command={pane.command} size={11} />
            </span>
        ))}
        {overflowCount > 0 ? (
            <span className="cluster-overflow">+{overflowCount}</span>
        ) : null}
        {hasActivity ? <span className="tab-activity-dot" /> : null}
    </span>;
});

const TabIconSingleClass = injectStyle("tab-process-icon-single", k => `
    ${k} {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--textPrimary);
        flex: none;
    }

    .tab-strip-item[data-active="false"] ${k} {
        color: var(--textSecondary);
    }

    .tab-strip-item[data-active="false"]:hover ${k} {
        color: var(--textPrimary);
    }
`);

const TabIconClusterClass = injectStyle("tab-process-icon-cluster", k => `
    ${k} {
        --chip-bg: var(--backgroundCard);
        --chip-secondary-bg: var(--background);
        --chip-ring: var(--background);
        --chip-border: var(--borderColorHover);
        --chip-secondary-border: var(--borderColor);

        position: relative;
        display: inline-flex;
        align-items: center;
        flex: none;
        padding-right: 1px;
    }

    .tab-strip-item[data-active="true"] ${k} {
        --chip-bg: var(--backgroundDefault);
        --chip-ring: var(--rowActive);
    }

    .tab-strip-item:hover ${k} {
        --chip-ring: var(--rowHover);
    }

    html.dark ${k} {
        --chip-bg: #161a1f;
        --chip-secondary-bg: #0f1216;
        --chip-ring: #000000;
        --chip-border: #3a414a;
        --chip-secondary-border: #282e36;
    }

    html.dark .tab-strip-item[data-active="true"] ${k} {
        --chip-bg: #222830;
        --chip-secondary-bg: #161a1f;
        --chip-ring: #1a1e23;
        --chip-border: #4b5563;
    }

    html.dark .tab-strip-item[data-active="false"]:hover ${k} {
        --chip-ring: #15181c;
    }

    ${k} .cluster-chip {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        transition:
            margin-left 170ms cubic-bezier(0.22, 1, 0.36, 1),
            transform 170ms cubic-bezier(0.22, 1, 0.36, 1),
            opacity 150ms ease,
            border-color 150ms ease;
    }

    ${k} .active-chip {
        width: 20px;
        height: 20px;
        border-radius: 6px;
        background: var(--chip-bg);
        border: 1px solid var(--chip-border);
        color: var(--textPrimary);
        z-index: 3;
        box-shadow: 0 0 0 1.5px var(--chip-ring), 0 1px 2px rgba(0, 0, 0, 0.16);
    }

    .tab-strip-item[data-active="false"] ${k} .active-chip {
        color: var(--textSecondary);
    }

    .tab-strip-item[data-active="false"]:hover ${k} .active-chip {
        color: var(--textPrimary);
    }

    ${k} .secondary-chip {
        width: 17px;
        height: 17px;
        margin-left: -6px;
        border-radius: 5px;
        background: var(--chip-secondary-bg);
        border: 1px solid var(--chip-secondary-border);
        color: var(--textSecondary);
        box-shadow: 0 0 0 1.5px var(--chip-ring);
    }

    ${k} .secondary-chip[data-depth="1"] {
        z-index: 2;
        opacity: 0.72;
        transform: scale(0.94);
    }

    ${k} .secondary-chip[data-depth="2"] {
        z-index: 1;
        opacity: 0.52;
        transform: scale(0.86);
    }

    .tab-strip-item:hover ${k} .secondary-chip {
        margin-left: -1px;
        transform: scale(1);
        color: var(--textPrimary);
    }

    .tab-strip-item:hover ${k} .secondary-chip[data-depth="1"] {
        opacity: 0.9;
    }

    .tab-strip-item:hover ${k} .secondary-chip[data-depth="2"] {
        opacity: 0.78;
    }

    ${k} .cluster-overflow {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 15px;
        padding: 0 4px;
        margin-left: 3px;
        border-radius: 4px;
        border: 1px solid var(--chip-secondary-border);
        background: var(--chip-secondary-bg);
        color: var(--textSecondary);
        font-size: 9.5px;
        font-weight: 600;
        line-height: 1;
        font-variant-numeric: tabular-nums;
    }
`);
