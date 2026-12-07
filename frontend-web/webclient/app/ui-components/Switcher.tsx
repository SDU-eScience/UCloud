import * as React from "react";
import {injectStyle} from "@/Unstyled";
import Icon, {IconName} from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";
import {shortUUID} from "@/UtilityFunctions";

export function SwitcherRoot({
    rootRef,
    variant = "default",
    className = "",
    children,
}: {
    rootRef?: React.Ref<HTMLDivElement>;
    variant?: "default" | "block";
    className?: string;
    children: React.ReactNode;
}): React.ReactNode {
    return <div ref={rootRef} className={`${SwitcherClass}${className ? ` ${className}` : ""}`} data-variant={variant}>
        {children}
    </div>;
}

export function SwitcherTrigger({
    open,
    onClick,
    onKeyDown,
    tooltip,
    title,
    jobId,
    time,
    timeExpiring = false,
    statusColor,
    leading,
    disabled = false,
    ariaLabel,
}: {
    open: boolean;
    onClick: () => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLButtonElement>;
    tooltip?: string;
    title: React.ReactNode;
    jobId?: string;
    time?: React.ReactNode;
    timeExpiring?: boolean;
    statusColor?: string;
    leading?: React.ReactNode;
    disabled?: boolean;
    ariaLabel?: string;
}): React.ReactNode {
    return <TooltipV2 tooltip={tooltip} disabled={open || disabled}>
        <button
            type="button"
            className="switcher-trigger"
            data-open={open}
            data-expiring={timeExpiring || undefined}
            disabled={disabled}
            onClick={onClick}
            onKeyDown={event => {
                if (!open && !disabled && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    onClick();
                }
                onKeyDown?.(event);
            }}
            aria-expanded={open}
            aria-haspopup="menu"
            aria-label={ariaLabel}
        >
            {statusColor ? <span className="switcher-status" style={{background: statusColor}}/> : null}
            {leading ? <span className="switcher-leading">{leading}</span> : null}
            <div className="switcher-title">
                <span>{title}</span>
                {jobId ? <span className="switcher-job-id"> #{shortUUID(jobId)}</span> : null}
            </div>
            {time !== undefined ? <span className={`trigger-time ${timeExpiring ? "expiring" : ""}`}>
                {timeExpiring ? <Icon name="heroExclamationTriangle" size={12}/> : null}
                <span>{time}</span>
            </span> : null}
            <span className="switcher-chevron">
                <Icon name={open ? "heroChevronUp" : "heroChevronDown"} size={14}/>
            </span>
        </button>
    </TooltipV2>;
}

export function SwitcherMenu({
    menuRef,
    label,
    onKeyDown,
    style,
    children,
}: {
    menuRef?: React.Ref<HTMLDivElement>;
    label: string;
    onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
    style?: React.CSSProperties;
    children: React.ReactNode;
}): React.ReactNode {
    return <div ref={menuRef} className="switcher-menu" role="menu" aria-label={label} onKeyDown={onKeyDown} style={style}>
        {children}
    </div>;
}

export function SwitcherSection({children}: React.PropsWithChildren): React.ReactNode {
    return <div className="menu-section">{children}</div>;
}

export function SwitcherDivider(): React.ReactNode {
    return <div className="menu-divider" role="separator"/>;
}

export function SwitcherItem({
    icon,
    label,
    meta,
    chevron,
    trailing,
    danger = false,
    active = false,
    current = false,
    disabled = false,
    title,
    href,
    target,
    rel,
    role = "menuitem",
    ariaChecked,
    ariaExpanded,
    ariaHasPopup,
    onClick,
    onMouseEnter,
    itemRef,
}: {
    icon?: IconName;
    label: React.ReactNode;
    meta?: React.ReactNode;
    chevron?: React.ReactNode;
    trailing?: React.ReactNode;
    danger?: boolean;
    active?: boolean;
    current?: boolean;
    disabled?: boolean;
    title?: string;
    href?: string;
    target?: string;
    rel?: string;
    role?: string;
    ariaChecked?: boolean;
    ariaExpanded?: boolean;
    ariaHasPopup?: React.AriaAttributes["aria-haspopup"];
    onClick?: () => void;
    onMouseEnter?: () => void;
    itemRef?: React.Ref<HTMLElement | null>;
}): React.ReactNode {
    const className = `menu-item${danger ? " danger" : ""}${current ? " session-item" : ""}`;
    const content = <>
        {icon ? <span className="menu-item-icon"><Icon name={icon} size={14}/></span> : null}
        <span className="menu-item-label">{label}</span>
        {meta !== undefined ? <span className="menu-item-meta">{meta}</span> : null}
        {trailing}
        {chevron ? <span className="menu-item-chevron">{chevron}</span> : null}
    </>;
    if (href !== undefined) {
        return <a
            ref={itemRef as React.Ref<HTMLAnchorElement>}
            role={role}
            className={className}
            data-active={active || undefined}
            data-current={current || undefined}
            href={href}
            target={target}
            rel={rel}
            title={title}
            aria-checked={ariaChecked}
            aria-expanded={ariaExpanded}
            aria-haspopup={ariaHasPopup}
            onClick={onClick}
            onMouseEnter={onMouseEnter}
        >
            {content}
        </a>;
    }
    return <button
        ref={itemRef as React.Ref<HTMLButtonElement>}
        type="button"
        role={role}
        className={className}
        data-active={active || undefined}
        data-current={current || undefined}
        disabled={disabled}
        title={title}
        aria-checked={ariaChecked}
        aria-expanded={ariaExpanded}
        aria-haspopup={ariaHasPopup}
        onClick={onClick}
        onMouseEnter={onMouseEnter}
    >
        {content}
    </button>;
}

export const SwitcherClass = injectStyle("switcher", k => `
    ${k} {
        position: relative;
        flex: none;
        font-family: var(--sansSerif);
        --menu-bg: var(--backgroundDefault);
        --menu-border: var(--borderColor);
        --menu-hover: rgba(15, 23, 42, 0.06);
        --menu-accent: var(--primaryMain);
        --menu-danger: var(--errorMain);
        --menu-danger-hover: rgba(211, 47, 47, 0.08);
        --menu-warning: var(--warningMain);
        --menu-warning-bg: rgba(237, 108, 2, 0.07);
        --menu-warning-border: rgba(237, 108, 2, 0.45);
        --menu-shadow: var(--defaultShadow);
    }
    html.dark ${k} {
        --menu-bg: #121518;
        --menu-border: #262b31;
        --menu-hover: #1d2228;
        --menu-accent: #7dd3fc;
        --menu-danger: #f87171;
        --menu-danger-hover: rgba(248, 113, 113, 0.13);
        --menu-warning: #fbbf24;
        --menu-warning-bg: rgba(251, 191, 36, 0.08);
        --menu-warning-border: rgba(251, 191, 36, 0.4);
        --menu-shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.04);
    }
    ${k} .switcher-trigger {
        min-width: 204px;
        max-width: 380px;
        height: 32px;
        padding: 0 10px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 7px;
        background: var(--ws-surface, var(--backgroundCard));
        color: var(--ws-fg, var(--textPrimary));
        cursor: pointer;
        text-align: left;
        transition: background-color 120ms ease, border-color 120ms ease;
    }
    ${k} .switcher-trigger:hover,
    ${k} .switcher-trigger[data-open="true"] {
        border-color: var(--ws-border-hover, var(--borderColorHover));
        background: var(--ws-hover, var(--menu-hover));
    }
    ${k} .switcher-trigger[data-expiring="true"] {
        border-color: var(--menu-warning-border);
    }
    html.dark ${k} .switcher-trigger {
        background: var(--ws-surface, #0a0a0a);
    }
    html.dark ${k} .switcher-trigger:hover,
    html.dark ${k} .switcher-trigger[data-open="true"] {
        background: var(--ws-hover, #15181c);
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger,
    html.dark .vsidebar-switcher-wrap ${k} .switcher-trigger {
        min-width: 0;
        width: 100%;
        max-width: none;
        height: 36px;
        border: 0;
        border-radius: 7px 7px 0 0;
        background: transparent;
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger:hover,
    .vsidebar-switcher-wrap ${k} .switcher-trigger[data-open="true"] {
        background: var(--ws-hover, var(--menu-hover));
    }
    .vsidebar-switcher-wrap ${k} .switcher-trigger[data-expiring="true"] {
        box-shadow: inset 0 -2px 0 var(--menu-warning-border);
    }
    ${k} .switcher-title {
        min-width: 0;
        flex: 1;
        font-size: 13px;
        font-weight: 600;
        line-height: 1.2;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .switcher-job-id {
        font-weight: 400;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }
    ${k} .trigger-time {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: var(--ws-fg-secondary, var(--textSecondary));
        white-space: nowrap;
    }
    ${k} .trigger-time.expiring,
    ${k} .job-group-time.expiring,
    ${k} .menu-item-meta.expiring {
        color: var(--menu-warning);
        font-weight: 600;
    }
    ${k} .switcher-chevron,
    ${k} .menu-item-icon,
    ${k} .menu-item-chevron,
    ${k} .session-check,
    ${k} .job-pick-logo {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }
    ${k} .switcher-chevron {
        line-height: 0;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }

    ${k} .switcher-menu,
    ${k} .switcher-submenu {
        position: absolute;
        display: flex;
        flex-direction: column;
        background: var(--menu-bg);
        border: 1px solid var(--menu-border);
        border-radius: 8px;
        box-shadow: var(--menu-shadow);
        user-select: none;
    }
    ${k} .switcher-menu {
        top: calc(100% + 6px);
        left: 0;
        width: 316px;
        z-index: 45;
    }
    [data-tab-placement="bottom"] ${k} .switcher-menu {
        top: auto;
        bottom: calc(100% + 6px);
    }
    [data-tab-placement="right"] ${k} .switcher-menu,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-menu {
        left: auto;
        right: 0;
    }
    ${k} .switcher-submenu {
        left: calc(100% + 4px);
        z-index: 46;
    }
    ${k} .switcher-submenu::before {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: -8px;
        width: 8px;
    }
    [data-tab-placement="bottom"] ${k} .switcher-submenu {
        top: auto !important;
        bottom: 0;
    }
    [data-tab-placement="right"] ${k} .switcher-submenu,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-submenu {
        left: auto;
        right: calc(100% + 4px);
    }
    [data-tab-placement="right"] ${k} .switcher-submenu::before,
    [data-placement="right"] .vsidebar-switcher-wrap ${k} .switcher-submenu::before {
        left: auto;
        right: -8px;
    }
    ${k} .new-session-submenu {
        width: 310px;
    }
    ${k} .extend-submenu {
        width: 170px;
    }

    ${k} .menu-filter {
        display: flex;
        align-items: center;
        gap: 8px;
        height: 36px;
        padding: 0 10px;
        border-bottom: 1px solid var(--menu-border);
        box-sizing: border-box;
    }
    ${k} .filter-icon {
        color: var(--textSecondary);
        flex: none;
        opacity: 0.8;
    }
    ${k} .filter-input {
        flex: 1;
        min-width: 0;
        height: 100%;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--textPrimary);
        font: inherit;
        font-size: 13px;
        outline: none;
    }
    ${k} .filter-input::placeholder {
        color: var(--textSecondary);
        opacity: 0.75;
    }
    ${k} .icon-btn-sm {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 20px;
        height: 20px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
        flex: none;
    }
    ${k} .icon-btn-sm:hover {
        background: var(--menu-hover);
        color: var(--textPrimary);
    }

    ${k} .menu-warning-wrap {
        padding: 6px;
    }
    ${k} .warning-body {
        display: flex;
        flex-direction: column;
        gap: 6px;
    }
    ${k} .warning-headline {
        font-weight: 600;
        font-size: 12px;
        color: var(--textPrimary);
        font-variant-numeric: tabular-nums;
    }
    ${k} .warning-extend-row {
        display: flex;
        align-items: center;
        gap: 5px;
    }
    ${k} .quick-extend-btn {
        padding: 2px 8px;
        border-radius: 4px;
        border: 1px solid var(--menu-border);
        background: var(--menu-bg);
        color: var(--textPrimary);
        font: inherit;
        font-size: 11.5px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 100ms ease, border-color 100ms ease;
    }
    ${k} .quick-extend-btn:hover:not(:disabled) {
        background: var(--menu-hover);
        border-color: var(--menu-warning-border);
    }
    ${k} .quick-extend-btn:disabled {
        opacity: 0.55;
        cursor: wait;
    }

    ${k} .menu-scroll {
        overflow-y: auto;
        max-height: 264px;
        padding: 4px;
    }
    ${k} .menu-section,
    ${k} .submenu-scroll {
        padding: 4px;
        display: flex;
        flex-direction: column;
        gap: 1px;
    }
    ${k} .submenu-scroll {
        overflow-y: auto;
        max-height: 300px;
    }
    ${k} .menu-divider {
        height: 1px;
        background: var(--menu-border);
    }
    ${k} .job-group {
        margin-bottom: 4px;
    }
    ${k} .job-group:last-child {
        margin-bottom: 0;
    }
    ${k} .job-group-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 4px 8px 3px;
        font-size: 11.5px;
        font-weight: 600;
        color: var(--textSecondary);
    }
    ${k} .job-group-title {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    ${k} .job-group-id {
        font-weight: 400;
        opacity: 0.8;
    }
    ${k} .job-group-right {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
    }
    ${k} .job-group-time {
        font-size: 11px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
    }

    ${k} .menu-item {
        width: 100%;
        min-height: 29px;
        padding: 4px 8px;
        display: flex;
        align-items: center;
        gap: 8px;
        border: 0;
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        cursor: pointer;
        font: inherit;
        font-size: 13px;
        line-height: 1.2;
        text-align: left;
        text-decoration: none;
        box-sizing: border-box;
        outline: none;
    }
    ${k} .menu-item[data-active="true"] {
        background: var(--menu-hover);
    }
    ${k} .menu-item.session-item {
        min-height: 27px;
        padding: 3px 8px;
    }
    ${k} .menu-item.session-item[data-current="true"] {
        font-weight: 500;
    }
    ${k} .menu-item.danger {
        color: var(--menu-danger);
    }
    ${k} .menu-item.danger[data-active="true"] {
        background: var(--menu-danger-hover);
    }
    ${k} .menu-item:disabled {
        opacity: 0.55;
        cursor: wait;
    }
    ${k} .menu-item-icon {
        color: var(--textSecondary);
    }
    ${k} .menu-item.danger .menu-item-icon {
        color: var(--menu-danger);
    }
    ${k} .menu-item-chevron {
        color: var(--textSecondary);
        opacity: 0.75;
    }
    ${k} .menu-item-label {
        flex: 1;
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .menu-item-meta {
        flex: none;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: var(--textSecondary);
        white-space: nowrap;
    }
    ${k} .session-trailing {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 6px;
    }
    ${k} .session-check {
        color: var(--menu-accent);
    }
    ${k} .session-keycap {
        font-family: var(--sansSerif);
        mix-blend-mode: normal;
        font-size: 11px;
        min-width: 16px;
        height: 16px;
        padding: 0 4px;
        opacity: 0.78;
    }

    ${k} .inline-rename-form {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 2px 4px;
    }
    ${k} .inline-rename-input {
        flex: 1;
        min-width: 0;
        height: 28px;
        padding: 0 8px;
        border: 1px solid var(--menu-border);
        border-radius: 5px;
        background: transparent;
        color: var(--textPrimary);
        font: inherit;
        font-size: 13px;
        outline: none;
    }
    ${k} .inline-rename-input:focus {
        border-color: var(--menu-accent);
    }
    ${k} .shutdown-confirm {
        padding: 6px 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    ${k} .shutdown-text {
        font-size: 12px;
        line-height: 1.4;
        color: var(--textSecondary);
    }
    ${k} .confirm-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
    }

    ${k} .job-pick-item {
        padding: 5px 8px;
    }
    ${k} .job-pick-logo {
        width: 16px;
        height: 16px;
    }
    ${k} .job-pick-logo > * {
        display: block;
    }
    ${k} .job-pick-text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    ${k} .job-pick-title {
        font-size: 13px;
        font-weight: 500;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .job-pick-sub {
        font-size: 11px;
        color: var(--textSecondary);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    ${k} .empty-hint {
        padding: 14px 8px;
        text-align: center;
        color: var(--textSecondary);
        font-size: 12.5px;
    }

    @media (max-width: 680px) {
        ${k} .switcher-submenu {
            left: 12px;
            top: 42px !important;
            max-width: calc(100vw - 32px);
        }
        ${k} .switcher-submenu::before {
            display: none;
        }
    }
    ${k}[data-variant="block"] .switcher-trigger {
        min-width: 0;
        max-width: none;
        width: 100%;
    }
    ${k}[data-variant="block"] .switcher-menu {
        width: 100%;
    }
    ${k} .switcher-status {
        flex: none;
        width: 8px;
        height: 8px;
        border-radius: 999px;
    }
    ${k} .switcher-leading {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }
    ${k} .menu-item:hover:not(:disabled) {
        background: var(--menu-hover);
    }
    ${k} .menu-item:focus-visible {
        background: var(--menu-hover);
    }
`);
