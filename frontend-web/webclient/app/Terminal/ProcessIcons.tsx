import * as React from "react";
import {useSyncExternalStore} from "react";
import {injectStyle} from "@/Unstyled";
import Icon from "@/ui-components/Icon";
import rawProcessIcons from "@/Terminal/processIcons.json";

const processIconMap = new Map<string, string>();
for (const slug of rawProcessIcons.slugs) processIconMap.set(slug.toLowerCase(), slug);
for (const [slug, aliases] of Object.entries(rawProcessIcons.aliases)) {
    processIconMap.set(slug.toLowerCase(), slug);
    for (const alias of aliases) processIconMap.set(alias.toLowerCase(), slug);
}

let cachedIconPaths: Record<string, string> | null = null;
let iconPathsPromise: Promise<Record<string, string>> | null = null;
const pathListeners = new Set<() => void>();

function subscribeIconPaths(listener: () => void): () => void {
    pathListeners.add(listener);
    if (cachedIconPaths === null && iconPathsPromise === null) {
        iconPathsPromise = import("virtual:terminal-process-icons")
            .then(mod => { cachedIconPaths = mod.processIconPaths ?? {}; })
            .catch(() => { cachedIconPaths = {}; })
            .then(() => {
                for (const fn of pathListeners) fn();
                return cachedIconPaths!;
            });
    }
    return () => { pathListeners.delete(listener); };
}

export function normalizeProcessName(command: string | undefined): string {
    if (!command) return "";
    let name = command.trim();
    if (!name) return "";
    const spaceIdx = name.search(/\s/);
    if (spaceIdx > 0) name = name.slice(0, spaceIdx);
    const slashIdx = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
    if (slashIdx >= 0) name = name.slice(slashIdx + 1);
    if (name.startsWith("-") && name.length > 1) name = name.slice(1);
    return name;
}

export function resolveProcessIconSlug(command: string | undefined): string | null {
    const lower = normalizeProcessName(command).toLowerCase();
    if (!lower) return null;
    const candidates = [
        lower,
        lower.replace(/-\d+(?:\.\d+)*$/, ""),
        lower.replace(/\d+(?:\.\d+)*$/, ""),
        lower.includes("-") ? lower.slice(0, lower.indexOf("-")) : "",
    ];
    for (const c of candidates) {
        const hit = c ? processIconMap.get(c) : undefined;
        if (hit) return hit;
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
    const paths = useSyncExternalStore(subscribeIconPaths, () => cachedIconPaths);
    const svgPath = slug && paths ? paths[slug] : undefined;

    if (!svgPath) return <Icon name="heroCommandLine" size={size} className={className} />;
    return <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true" className={className} style={{display: "block", flex: "none"}}>
        <path d={svgPath} />
    </svg>;
});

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
    const seen = new Set<string>([activeSlug]);
    const distinct: TabPaneIconEntry[] = [];
    const dupes: TabPaneIconEntry[] = [];
    for (const pane of others) {
        const slug = resolveProcessIconSlug(pane.command) ?? "__terminal__";
        if (!seen.has(slug)) { seen.add(slug); distinct.push(pane); }
        else dupes.push(pane);
    }

    const secondary = [...distinct, ...dupes].slice(0, 2);
    const summaryNames = [activePane, ...others].map(p => normalizeProcessName(p?.command)).filter(Boolean);

    return <span className={TabIconClusterClass} title={summaryNames.length > 0 ? summaryNames.join(", ") : undefined}>
        <span className="cluster-chip active-chip">
            <ProcessIcon command={activePane?.command} size={12} />
        </span>
        {secondary.map((pane, idx) => (
            <span key={pane.id} className="cluster-chip secondary-chip" data-depth={idx + 1}>
                <ProcessIcon command={pane.command} size={11} />
            </span>
        ))}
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
        --chip-secondary-bg: var(--ws-bg, var(--backgroundDefault));
        --chip-ring: var(--ws-bg, var(--backgroundDefault));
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
    ${k} .cluster-chip {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        transition: margin-left 170ms cubic-bezier(0.22, 1, 0.36, 1), transform 170ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease, border-color 150ms ease;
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
`);
