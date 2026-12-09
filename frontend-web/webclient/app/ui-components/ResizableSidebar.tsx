import * as React from "react";
import {injectStyle} from "@/Unstyled";
import {startPointerDrag} from "@/Utilities/PointerDrag";

export function ResizableSidebar({
    placement,
    width,
    minWidth = 180,
    maxWidth = 420,
    defaultWidth = 256,
    onResizeWidth,
    header,
    beforeFooter,
    footer,
    className = "",
    dataOpen,
    dataPaneActive,
    dataZone,
    asideRef,
    tabIndex,
    onClick,
    children,
}: {
    placement: "left" | "right";
    width: number;
    minWidth?: number;
    maxWidth?: number;
    defaultWidth?: number;
    onResizeWidth: (nextWidth: number) => void;
    header?: React.ReactNode;
    beforeFooter?: React.ReactNode;
    footer?: React.ReactNode;
    className?: string;
    dataOpen?: boolean;
    dataPaneActive?: boolean;
    dataZone?: string;
    asideRef?: React.Ref<HTMLElement>;
    tabIndex?: number;
    onClick?: React.MouseEventHandler<HTMLElement>;
    children: React.ReactNode;
}): React.ReactNode {
    const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
        const startX = event.clientX;
        const startWidth = width;
        startPointerDrag(event, moveEvent => {
            const delta = placement === "left" ? moveEvent.clientX - startX : startX - moveEvent.clientX;
            onResizeWidth(Math.max(minWidth, Math.min(maxWidth, Math.round(startWidth + delta))));
        });
    };

    const classes = className ? `${ResizableSidebarClass} ${className}` : ResizableSidebarClass;

    return <aside
        ref={asideRef}
        tabIndex={tabIndex}
        className={classes}
        data-placement={placement}
        data-open={dataOpen}
        data-pane-active={dataPaneActive ? "true" : undefined}
        data-playground-zone={dataZone}
        style={{width: `${width}px`}}
        onClick={onClick}
    >
        {header ? <div className="vsidebar-header">{header}</div> : null}
        <div className="vsidebar-scroll">{children}</div>
        {beforeFooter ? <div className="vsidebar-before-footer">{beforeFooter}</div> : null}
        {footer ? <div className="vsidebar-footer">{footer}</div> : null}
        <div
            className="vsidebar-resize-handle"
            data-placement={placement}
            onPointerDown={startResize}
            onDoubleClick={() => onResizeWidth(defaultWidth)}
        />
    </aside>;
}

export const ResizableSidebarClass = injectStyle("resizable-sidebar", k => `
    ${k} {
        position: relative;
        flex: none;
        display: flex;
        flex-direction: column;
        min-height: 0;
        height: 100%;
        box-sizing: border-box;
        border: 1px solid var(--ws-border, var(--borderColor));
        border-radius: 8px;
        background: var(--ws-surface, var(--backgroundCard));
        color: var(--ws-fg, var(--textPrimary));
        user-select: none;
        -webkit-user-select: none;
        overflow: visible;
    }
    ${k} .vsidebar-header {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--ws-border, var(--borderColor));
        flex: none;
        min-width: 0;
    }
    ${k} .vsidebar-switcher-wrap {
        flex: 1;
        min-width: 0;
        display: flex;
    }
    ${k} .vsidebar-switcher-wrap > * {
        width: 100%;
        min-width: 0;
    }
    ${k} .vsidebar-scroll {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 6px;
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    ${k} .vsidebar-before-footer {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 4px;
        padding: 4px 6px;
    }
    ${k} .vsidebar-footer {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 4px;
        padding: 4px 6px;
        border-top: 1px solid var(--ws-border, var(--borderColor));
    }
    ${k} .vsidebar-resize-handle {
        position: absolute;
        top: 6px;
        bottom: 6px;
        width: 8px;
        cursor: col-resize;
        z-index: 6;
        touch-action: none;
    }
    ${k} .vsidebar-resize-handle[data-placement="left"] {
        right: calc(-5px - var(--sidebar-gap, 8px) / 2);
    }
    ${k} .vsidebar-resize-handle[data-placement="right"] {
        left: calc(-5px - var(--sidebar-gap, 8px) / 2);
    }
    ${k} .vsidebar-resize-handle::after {
        content: "";
        position: absolute;
        top: 10px;
        bottom: 10px;
        left: 3px;
        width: 2px;
        border-radius: 2px;
        background: transparent;
        transition: background-color 120ms ease;
    }
    ${k} .vsidebar-resize-handle:hover::after {
        background: var(--linkColor);
    }
`);
