import * as React from "react";
import {injectStyle} from "@/Unstyled";
import {Modal} from "@/ui-components/Modal";
import RangeInput from "@/ui-components/RangeInput";
import {Toggle} from "@/ui-components/Toggle";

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

    ${k} .tab-panel {
        display: flex;
        flex-direction: column;
        gap: 14px;
        min-height: 0;
    }

    ${k} .setting-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 20px;
        padding: 12px 0;
        border-top: 1px solid var(--borderColor);
    }
    ${k} .setting-row:first-child {
        border-top: 0;
        padding-top: 4px;
    }
    ${k} .setting-row-clickable {
        cursor: pointer;
    }
    ${k} .setting-row-copy {
        flex: 1 1 auto;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    ${k} .setting-row-title {
        font-size: 13.5px;
        font-weight: 600;
    }
    ${k} .setting-row-desc {
        font-size: 12px;
        color: var(--textSecondary);
    }
    ${k} .setting-row-control {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 10px;
    }
    ${k} .setting-range-control {
        width: 210px;
    }
    ${k} .setting-range-control .compact-range {
        flex: 1 1 auto;
        min-width: 0;
    }
    ${k} .setting-range-value {
        min-width: 42px;
        text-align: right;
        font-size: 12.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
    }
    ${k} .compact-range > div {
        --rangeInputHeight: 24px;
        --rangeTrackHeight: 8px;
        --rangeThumbSize: 16px;
    }
    ${k} .compact-range input[type="range"] {
        padding: 8px 0;
    }
    @media (max-width: 720px) {
        ${k} .settings-layout {
            flex-direction: column;
        }
        ${k} .settings-nav {
            width: 100%;
            flex-direction: row;
            overflow-x: auto;
            padding: 10px 12px 4px;
        }
        ${k} .settings-nav-item {
            width: auto;
        }
        ${k} .setting-row {
            flex-wrap: wrap;
        }
    }
`);

export function SettingsModalShell({
    open,
    onClose,
    contentLabel,
    disableEscape = false,
    tabs,
    activeTab,
    onTabChange,
    title,
    headerActions,
    editor = false,
    children,
}: {
    open: boolean;
    onClose: () => void;
    contentLabel: string;
    disableEscape?: boolean;
    tabs: SettingsShellTab[];
    activeTab: string;
    onTabChange: (id: string) => void;
    title: React.ReactNode;
    headerActions?: React.ReactNode;
    editor?: boolean;
    children: React.ReactNode;
}): React.ReactNode {
    return <Modal
        open={open}
        onClose={onClose}
        contentLabel={contentLabel}
        width="min(980px, calc(100vw - 24px))"
        height="min(740px, calc(100vh - 36px))"
        maxHeight="calc(100vh - 36px)"
        disableEscape={disableEscape}
        zIndex={102}
    >
        <SettingsShell
            tabs={tabs}
            activeTab={activeTab}
            onTabChange={onTabChange}
            title={title}
            headerActions={headerActions}
            editor={editor}
        >
            {children}
        </SettingsShell>
    </Modal>;
}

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

export function SettingsRow({
    title, desc, htmlFor, onClick, controlClassName, children,
}: {
    title: string; desc: string; htmlFor?: string; onClick?: () => void; controlClassName?: string; children: React.ReactNode;
}): React.ReactNode {
    const copy = <><span className="setting-row-title">{title}</span><span className="setting-row-desc">{desc}</span></>;
    return <div className={onClick ? "setting-row setting-row-clickable" : "setting-row"} onClick={onClick}>
        {htmlFor ? <label className="setting-row-copy" htmlFor={htmlFor}>{copy}</label> : <div className="setting-row-copy">{copy}</div>}
        <div className={controlClassName ? `setting-row-control ${controlClassName}` : "setting-row-control"}>{children}</div>
    </div>;
}

export function SettingsRangeRow({
    title, desc, min, max, value, displayValue, onChange,
}: {
    title: string; desc: string; min: number; max: number; value: number; displayValue: string; onChange: (value: number) => void;
}): React.ReactNode {
    return <SettingsRow title={title} desc={desc} controlClassName="setting-range-control">
        <div className="compact-range"><RangeInput min={min} max={max} value={value} thumbColor="var(--linkColor)" ariaLabel={title} onChange={onChange} /></div>
        <span className="setting-range-value">{displayValue}</span>
    </SettingsRow>;
}

export function SettingsToggleRow({title, desc, checked, onToggle}: {title: string; desc: string; checked: boolean; onToggle: (next: boolean) => void}): React.ReactNode {
    return <SettingsRow title={title} desc={desc} onClick={() => onToggle(!checked)}>
        <Toggle checked={checked} height={22} ariaLabel={title} onChange={prev => onToggle(!prev)} />
    </SettingsRow>;
}
