import * as React from "react";
import {injectStyle} from "@/Unstyled";

export interface SettingsShellTab {
    id: string;
    label: string;
    icon?: React.ReactNode;
}

export const SettingsShellClass = injectStyle("settings-shell", k => `
    ${k} {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
        font-family: var(--sansSerif);
        color: var(--textPrimary);
    }
    ${k} .settings-layout {
        display: flex;
        flex: 1 1 auto;
        min-height: 0;
    }
    ${k} .settings-nav {
        width: 180px;
        flex: none;
        padding: 16px 8px 16px 12px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        box-sizing: border-box;
    }
    ${k} .settings-nav-item {
        display: flex;
        align-items: center;
        gap: 9px;
        width: 100%;
        padding: 9px 12px;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        font: inherit;
        font-size: 13.5px;
        font-weight: 500;
        text-align: left;
        cursor: pointer;
    }
    ${k} .settings-nav-label {
        flex: 1;
        min-width: 0;
    }
    ${k} .settings-nav-item:hover,
    ${k} .settings-nav-item[data-active="true"] {
        background: color-mix(in srgb, var(--textPrimary) 8%, transparent);
        color: var(--textPrimary);
    }
    ${k} .settings-nav-item[data-active="true"] {
        font-weight: 600;
    }
    ${k} .settings-nav-item[data-active="true"] svg {
        color: var(--linkColor);
    }

    ${k} .settings-content {
        flex: 1 1 auto;
        min-width: 0;
        min-height: 0;
        overflow-y: auto;
        padding: 18px 22px 24px 14px;
        display: flex;
        flex-direction: column;
        gap: 16px;
    }
    ${k} .settings-content[data-editor="true"] {
        overflow: hidden;
        padding-bottom: 16px;
    }
    ${k} .settings-content-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
    }
    ${k} .settings-header-title {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
    }
    ${k} .settings-row-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex: none;
    }
`);

export function SettingsShell({
    tabs,
    activeTab,
    onTabChange,
    title,
    headerActions,
    editor = false,
    children,
}: {
    tabs: SettingsShellTab[];
    activeTab: string;
    onTabChange: (id: string) => void;
    title: React.ReactNode;
    headerActions?: React.ReactNode;
    editor?: boolean;
    children: React.ReactNode;
}): React.ReactNode {
    return <div className={SettingsShellClass}>
        <div className="settings-layout">
            <nav className="settings-nav" aria-label="Settings categories">
                {tabs.map(tab => (
                    <button
                        key={tab.id}
                        type="button"
                        className="settings-nav-item"
                        data-active={activeTab === tab.id}
                        onClick={() => onTabChange(tab.id)}
                    >
                        {tab.icon}
                        <span className="settings-nav-label">{tab.label}</span>
                    </button>
                ))}
            </nav>
            <div className="settings-content" data-editor={editor ? "true" : undefined}>
                <div className="settings-content-header">
                    <div className="settings-header-title">{title}</div>
                    <div className="settings-row-actions">{headerActions}</div>
                </div>
                {children}
            </div>
        </div>
    </div>;
}
