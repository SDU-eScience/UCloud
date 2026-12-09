import * as React from "react";
import {injectStyle} from "@/Unstyled";
import Button from "@/ui-components/Button";
import Icon, {IconName} from "@/ui-components/Icon";
import {ThemeColor} from "@/ui-components/theme";
import {TooltipV2} from "@/ui-components/Tooltip";

export function SwitcherRoot({
    rootRef,
    className = "",
    children,
}: {
    rootRef?: React.Ref<HTMLDivElement>;
    className?: string;
    children: React.ReactNode;
}): React.ReactNode {
    return <div ref={rootRef} className={`${SwitcherClass}${className ? ` ${className}` : ""}`}>
        {children}
    </div>;
}

export function useMenuDismissal({open, rootRef, menuRef, onClose, onEscape, escape = "any"}: {
    open: boolean;
    rootRef: React.RefObject<HTMLElement | null>;
    menuRef?: React.RefObject<HTMLElement | null>;
    onClose: () => void;
    onEscape?: () => void;
    escape?: "any" | "outside-root";
}): void {
    const onCloseRef = React.useRef(onClose);
    const onEscapeRef = React.useRef(onEscape);
    onCloseRef.current = onClose;
    onEscapeRef.current = onEscape;

    React.useEffect(() => {
        if (!open) return;
        const onPointerDown = (e: MouseEvent) => {
            const target = e.target as Node;
            if (rootRef.current?.contains(target) || menuRef?.current?.contains(target)) return;
            onCloseRef.current();
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            if (escape === "outside-root" && rootRef.current?.contains(e.target as Node)) return;
            e.preventDefault();
            e.stopPropagation();
            (onEscapeRef.current ?? onCloseRef.current)();
        };
        window.addEventListener("mousedown", onPointerDown);
        window.addEventListener("keydown", onKeyDown, true);
        return () => {
            window.removeEventListener("mousedown", onPointerDown);
            window.removeEventListener("keydown", onKeyDown, true);
        };
    }, [escape, menuRef, open, rootRef]);
}

export function SwitcherTrigger({
    open,
    onClick,
    tooltip,
    title,
    subtitle,
    trailing,
    warning = false,
    triggerRef,
}: {
    open: boolean;
    onClick: () => void;
    tooltip?: string;
    title: React.ReactNode;
    subtitle?: React.ReactNode;
    trailing?: React.ReactNode;
    warning?: boolean;
    triggerRef?: React.Ref<HTMLButtonElement>;
}): React.ReactNode {
    return <TooltipV2 tooltip={tooltip} disabled={open}>
        <button
            ref={triggerRef}
            type="button"
            className="switcher-trigger"
            data-open={open}
            data-warning={warning || undefined}
            onClick={onClick}
            onKeyDown={event => {
                if (!open && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
                    event.preventDefault();
                    onClick();
                }
            }}
            aria-expanded={open}
            aria-haspopup="menu"
        >
            <div className="switcher-title">
                <span>{title}</span>
                {subtitle ? <span className="switcher-subtitle"> {subtitle}</span> : null}
            </div>
            {trailing !== undefined ? <span className={`switcher-trailing${warning ? " warning" : ""}`}>
                {trailing}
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
    managedActive = false,
    onKeyDown,
    style,
    children,
}: {
    menuRef?: React.Ref<HTMLDivElement>;
    label: string;
    managedActive?: boolean;
    onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
    style?: React.CSSProperties;
    children: React.ReactNode;
}): React.ReactNode {
    return <div
        ref={menuRef}
        className="switcher-menu"
        role="menu"
        aria-label={label}
        data-managed-active={managedActive ? "true" : undefined}
        onKeyDown={onKeyDown}
        style={style}
    >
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
    itemRef,
    icon,
    label,
    meta,
    metaWarning = false,
    trailing,
    chevron,
    danger = false,
    disabled = false,
    active,
    className: extraClassName,
    role = "menuitem",
    ariaChecked,
    ariaHaspopup,
    ariaExpanded,
    title,
    href,
    target,
    rel,
    onMouseEnter,
    onClick,
}: {
    itemRef?: React.Ref<HTMLElement>;
    icon?: IconName;
    label: React.ReactNode;
    meta?: React.ReactNode;
    metaWarning?: boolean;
    trailing?: React.ReactNode;
    chevron?: React.ReactNode;
    danger?: boolean;
    disabled?: boolean;
    active?: boolean;
    className?: string;
    role?: "menuitem" | "menuitemradio";
    ariaChecked?: boolean;
    ariaHaspopup?: "menu";
    ariaExpanded?: boolean;
    title?: string;
    href?: string;
    target?: string;
    rel?: string;
    onMouseEnter?: React.MouseEventHandler<HTMLElement>;
    onClick?: () => void;
}): React.ReactNode {
    const className = `menu-item${danger ? " danger" : ""}${extraClassName ? ` ${extraClassName}` : ""}`;
    const content = <>
        {icon ? <span className="menu-item-icon"><Icon name={icon} size={14}/></span> : null}
        <span className="menu-item-label">{label}</span>
        {meta !== undefined ? <span className={`menu-item-meta${metaWarning ? " warning" : ""}`}>{meta}</span> : null}
        {trailing}
        {chevron ? <span className="menu-item-chevron">{chevron}</span> : null}
    </>;
    if (href !== undefined) {
        return <a
            ref={itemRef as React.Ref<HTMLAnchorElement>}
            role={role}
            className={className}
            href={disabled ? undefined : href}
            target={disabled ? undefined : target}
            rel={disabled ? undefined : rel}
            title={title}
            tabIndex={disabled ? -1 : undefined}
            aria-checked={ariaChecked}
            aria-disabled={disabled || undefined}
            aria-haspopup={ariaHaspopup}
            aria-expanded={ariaExpanded}
            data-active={active}
            onMouseEnter={onMouseEnter}
            onClick={disabled ? e => e.preventDefault() : onClick}
        >
            {content}
        </a>;
    }
    return <button
        ref={itemRef as React.Ref<HTMLButtonElement>}
        type="button"
        role={role}
        className={className}
        disabled={disabled}
        title={title}
        aria-checked={ariaChecked}
        aria-haspopup={ariaHaspopup}
        aria-expanded={ariaExpanded}
        data-active={active}
        onMouseEnter={onMouseEnter}
        onClick={onClick}
    >
        {content}
    </button>;
}

export function SwitcherConfirm({
    message,
    cancelLabel = "Cancel",
    confirmLabel,
    cancelColor = "secondaryMain",
    confirmColor = "errorMain",
    disabled = false,
    cancelRef,
    confirmRef,
    onCancel,
    onConfirm,
}: {
    message: React.ReactNode;
    cancelLabel?: string;
    confirmLabel: string;
    cancelColor?: ThemeColor;
    confirmColor?: ThemeColor;
    disabled?: boolean;
    cancelRef?: React.RefObject<HTMLButtonElement | null>;
    confirmRef?: React.RefObject<HTMLButtonElement | null>;
    onCancel: () => void;
    onConfirm: () => void;
}): React.ReactNode {
    return <div className="menu-confirm">
        <div className="menu-confirm-text">{message}</div>
        <div className="confirm-buttons">
            <Button btnRef={cancelRef} type="button" height="26px" color={cancelColor} onClick={onCancel}>
                {cancelLabel}
            </Button>
            <Button
                btnRef={confirmRef}
                type="button"
                height="26px"
                color={confirmColor}
                textColor="fixedWhite"
                disabled={disabled}
                onClick={onConfirm}
            >
                {confirmLabel}
            </Button>
        </div>
    </div>;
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
    ${k} .switcher-trigger[data-warning="true"] {
        border-color: var(--menu-warning-border);
    }
    html.dark ${k} .switcher-trigger {
        background: var(--ws-surface, #0a0a0a);
    }
    html.dark ${k} .switcher-trigger:hover,
    html.dark ${k} .switcher-trigger[data-open="true"] {
        background: var(--ws-hover, #15181c);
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
    ${k} .switcher-subtitle {
        font-weight: 400;
        color: var(--ws-fg-secondary, var(--textSecondary));
    }
    ${k} .switcher-trailing {
        flex: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        color: var(--ws-fg-secondary, var(--textSecondary));
        white-space: nowrap;
    }
    ${k} .switcher-trailing.warning,
    ${k} .menu-item-meta.warning {
        color: var(--menu-warning);
        font-weight: 600;
    }
    ${k} .switcher-chevron,
    ${k} .menu-item-icon,
    ${k} .menu-item-chevron {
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
    ${k} .menu-item.danger {
        color: var(--menu-danger);
    }
    ${k} .menu-item.danger[data-active="true"] {
        background: var(--menu-danger-hover);
    }
    ${k} .switcher-menu:not([data-managed-active="true"]) .menu-item:hover:not(:disabled):not([aria-disabled="true"]),
    ${k} .switcher-menu:not([data-managed-active="true"]) .menu-item:focus-visible:not(:disabled):not([aria-disabled="true"]) {
        background: var(--menu-hover);
    }
    ${k} .switcher-menu:not([data-managed-active="true"]) .menu-item.danger:hover:not(:disabled):not([aria-disabled="true"]),
    ${k} .switcher-menu:not([data-managed-active="true"]) .menu-item.danger:focus-visible:not(:disabled):not([aria-disabled="true"]) {
        background: var(--menu-danger-hover);
    }
    ${k} .menu-item:disabled,
    ${k} .menu-item[aria-disabled="true"] {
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

    ${k} .menu-pill-btn {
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
    ${k} .menu-pill-btn:hover:not(:disabled) {
        background: var(--menu-hover);
        border-color: var(--menu-warning-border);
    }
    ${k} .menu-pill-btn:disabled {
        opacity: 0.55;
        cursor: wait;
    }

    ${k} .menu-confirm {
        padding: 6px 8px;
        display: flex;
        flex-direction: column;
        gap: 8px;
    }
    ${k} .menu-confirm-text {
        font-size: 12px;
        line-height: 1.4;
        color: var(--textSecondary);
    }
    ${k} .confirm-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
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
`);
