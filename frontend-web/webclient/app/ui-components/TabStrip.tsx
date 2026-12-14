import * as React from "react";
import {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import Icon, {IconName} from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";

const TAB_GAP = 8;
const TAB_GAP_VERTICAL = 6;
const TAB_DRAG_THRESHOLD = 4;
const TAB_DROP_ANIMATION_MS = 160;

interface TabSlot {
    start: number;
    size: number;
}

interface TabDragState {
    id: string;
    orientation: "horizontal" | "vertical";
    gap: number;
    order: string[];
    originalOrder: string[];
    pointerId: number;
    pointerOffset: number;
    pointerStart: number;
    pointerPos: number;
    slots: Record<string, TabSlot>;
    started: boolean;
}

export interface TabStripItem {
    id: string;
    title: React.ReactNode;
    tooltip?: React.ReactNode;
    icon?: React.ReactNode;
    trailing?: React.ReactNode;
    closeIcon?: IconName;
    closeIconOnHover?: IconName;
    closeLabel: string;
    closeTooltip?: React.ReactNode;
    showClose?: boolean;
}

export type TabStripDropTarget =
    | {kind: "tab"; tabId: string}
    | {kind: "new-tab"; insertIndex: number};

function slotsForOrder(drag: TabDragState, order: string[]): Record<string, TabSlot> {
    const slots: Record<string, TabSlot> = {};
    let start = drag.slots[drag.originalOrder[0]]?.start ?? 0;
    for (const id of order) {
        const size = drag.slots[id]?.size ?? 0;
        slots[id] = {start, size};
        start += size + drag.gap;
    }
    return slots;
}

export function TabStrip({
    items,
    activeId,
    onActivate,
    onClose,
    onContextMenu,
    onReorder,
    className,
    shortcutScope,
    allowUnfocusedShortcuts = false,
    disableShortcuts = false,
    slim = false,
    autoSize = true,
    orientation = "horizontal",
    dropTarget = null,
    stripRef,
}: {
    items: TabStripItem[];
    activeId?: string;
    onActivate(id: string): void;
    onClose(id: string): void;
    onContextMenu?: (id: string, position: {x: number; y: number}) => void;
    onReorder(ids: string[]): void;
    className?: string;
    shortcutScope?: React.RefObject<HTMLElement | null>;
    allowUnfocusedShortcuts?: boolean;
    disableShortcuts?: boolean;
    slim?: boolean;
    autoSize?: boolean;
    orientation?: "horizontal" | "vertical";
    dropTarget?: TabStripDropTarget | null;
    stripRef?: React.RefObject<HTMLDivElement | null>;
}): React.ReactNode {
    const tabsRef = useRef<HTMLDivElement | null>(null);
    const setTabsNode = useCallback((node: HTMLDivElement | null) => {
        tabsRef.current = node;
        if (stripRef) stripRef.current = node;
    }, [stripRef]);
    const tabRefs = useRef<Record<string, HTMLDivElement | null>>({});
    const dragRef = useRef<TabDragState | null>(null);
    const onReorderRef = useRef(onReorder);
    const [drag, setDrag] = useState<TabDragState | null>(null);
    const [hoveredClose, setHoveredClose] = useState<string | null>(null);
    const itemIds = items.map(item => item.id);
    const itemOrder = itemIds.join("\0");

    useLayoutEffect(() => {
        onReorderRef.current = onReorder;
    }, [onReorder]);

    useLayoutEffect(() => {
        if (!activeId || drag) return;
        const tabs = tabsRef.current;
        const tab = tabRefs.current[activeId];
        if (!tabs || !tab) return;
        const tabLeft = tab.offsetLeft;
        const tabRight = tabLeft + tab.offsetWidth;
        if (tabLeft < tabs.scrollLeft) {
            tabs.scrollLeft = tabLeft;
        } else if (tabRight > tabs.scrollLeft + tabs.clientWidth) {
            tabs.scrollLeft = tabRight - tabs.clientWidth;
        }
    }, [activeId, drag !== null, itemOrder]);

    useEffect(() => {
        if (disableShortcuts) return;
        const listener = (event: KeyboardEvent) => {
            if (event.defaultPrevented) return;
            const activeElement = document.activeElement;
            const inScope = tabsRef.current?.contains(activeElement) || shortcutScope?.current?.contains(activeElement);
            const canHandleUnfocused = allowUnfocusedShortcuts && activeElement === document.body;
            if (!activeElement || (!inScope && !canHandleUnfocused)) return;

            const activeIndex = items.findIndex(item => item.id === activeId);
            if (activeIndex < 0 || items.length === 0) return;

            if (!event.altKey || !(event.ctrlKey || event.metaKey) || event.shiftKey) return;

            if (event.code === "KeyW") {
                if (items[activeIndex]?.showClose === false) return;
                event.preventDefault();
                event.stopPropagation();
                onClose(activeId!);
                return;
            }

            let delta = 0;
            if (event.code === "PageUp" || (event.metaKey && event.code === "BracketLeft")) delta = -1;
            else if (event.code === "PageDown" || (event.metaKey && event.code === "BracketRight")) delta = 1;
            if (delta === 0) return;

            event.preventDefault();
            event.stopPropagation();
            onActivate(items[(activeIndex + delta + items.length) % items.length].id);
        };

        window.addEventListener("keydown", listener, true);
        return () => window.removeEventListener("keydown", listener, true);
    }, [activeId, allowUnfocusedShortcuts, disableShortcuts, items, onActivate, onClose, shortcutScope]);

    const clearDrag = useCallback(() => {
        const current = dragRef.current;
        const tab = current ? tabRefs.current[current.id] : null;
        if (current && tab?.hasPointerCapture(current.pointerId)) {
            tab.releasePointerCapture(current.pointerId);
        }
        dragRef.current = null;
        setDrag(null);
    }, []);

    useLayoutEffect(() => {
        const current = dragRef.current;
        if (current && current.originalOrder.join("\0") !== itemOrder) {
            clearDrag();
        }
        if (hoveredClose && !itemIds.includes(hoveredClose)) setHoveredClose(null);
    }, [clearDrag, hoveredClose, itemOrder]);

    useLayoutEffect(() => {
        const handleMove = (e: PointerEvent) => {
            const cur = dragRef.current;
            const tabs = tabsRef.current;
            if (!cur || !tabs || e.pointerId !== cur.pointerId) return;

            const isVertical = cur.orientation === "vertical";
            const pointerCoord = isVertical ? e.clientY : e.clientX;
            if (!cur.started && Math.abs(pointerCoord - cur.pointerStart) < TAB_DRAG_THRESHOLD) return;

            e.preventDefault();
            const tabsRect = tabs.getBoundingClientRect();
            if (!isVertical) {
                const edgeSize = 40;
                if (e.clientX < tabsRect.left + edgeSize) {
                    tabs.scrollLeft -= Math.max(1, Math.ceil((tabsRect.left + edgeSize - e.clientX) / 4));
                } else if (e.clientX > tabsRect.right - edgeSize) {
                    tabs.scrollLeft += Math.max(1, Math.ceil((e.clientX - tabsRect.right + edgeSize) / 4));
                }
            }

            const rectStart = isVertical ? tabsRect.top : tabsRect.left;
            const scrollOffset = isVertical ? tabs.scrollTop : tabs.scrollLeft;
            const clientSpan = isVertical ? tabs.clientHeight : tabs.clientWidth;
            const draggedSize = cur.slots[cur.id].size;
            const rawPos = pointerCoord - rectStart + scrollOffset - cur.pointerOffset;
            const pointerPos = Math.min(Math.max(rawPos, scrollOffset), Math.max(scrollOffset, scrollOffset + clientSpan - draggedSize));
            const draggedCenter = pointerPos + draggedSize / 2;

            const others = cur.order.filter(id => id !== cur.id);
            let cursor = cur.slots[cur.originalOrder[0]]?.start ?? 0;
            let insertAt = others.length;
            for (let i = 0; i < others.length; i++) {
                const size = cur.slots[others[i]].size;
                if (draggedCenter < cursor + size / 2) {
                    insertAt = i;
                    break;
                }
                cursor += size + cur.gap;
            }
            const order = [...others.slice(0, insertAt), cur.id, ...others.slice(insertAt)];
            const nextDrag = {...cur, order, pointerPos, started: true};
            dragRef.current = nextDrag;
            setDrag(nextDrag);
        };

        const finish = (commit: boolean) => {
            const cur = dragRef.current;
            if (!cur) return;
            clearDrag();
            if (commit && cur.started && cur.order.some((id, i) => id !== cur.originalOrder[i])) {
                onReorderRef.current(cur.order);
            }
        };

        const onUp = (e: PointerEvent) => {
            if (dragRef.current?.pointerId === e.pointerId) finish(true);
        };
        const onCancel = (e: PointerEvent) => {
            if (dragRef.current?.pointerId === e.pointerId) finish(false);
        };
        const onBlur = () => finish(false);

        window.addEventListener("pointermove", handleMove, true);
        window.addEventListener("pointerup", onUp, true);
        window.addEventListener("pointercancel", onCancel, true);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("pointermove", handleMove, true);
            window.removeEventListener("pointerup", onUp, true);
            window.removeEventListener("pointercancel", onCancel, true);
            window.removeEventListener("blur", onBlur);
        };
    }, [clearDrag]);

    const beginDrag = useCallback((e: React.PointerEvent<HTMLDivElement>, id: string) => {
        if (e.button !== 0 || dragRef.current || (e.target as HTMLElement).closest(".tab-strip-close")) return;
        const tabs = tabsRef.current;
        const tab = tabRefs.current[id];
        if (!tabs || !tab) return;

        const originalOrder = items.map(item => item.id);
        if (originalOrder.some(tabId => !tabRefs.current[tabId])) return;

        const isVertical = orientation === "vertical";
        const tabsRect = tabs.getBoundingClientRect();
        const slots: Record<string, TabSlot> = {};
        for (const tabId of originalOrder) {
            const itemRect = tabRefs.current[tabId]!.getBoundingClientRect();
            slots[tabId] = isVertical
                ? {start: itemRect.top - tabsRect.top + tabs.scrollTop, size: itemRect.height}
                : {start: itemRect.left - tabsRect.left + tabs.scrollLeft, size: itemRect.width};
        }
        const rect = tab.getBoundingClientRect();
        dragRef.current = {
            id,
            orientation,
            gap: isVertical ? TAB_GAP_VERTICAL : TAB_GAP,
            order: originalOrder,
            originalOrder,
            pointerId: e.pointerId,
            pointerOffset: isVertical ? e.clientY - rect.top : e.clientX - rect.left,
            pointerStart: isVertical ? e.clientY : e.clientX,
            pointerPos: slots[id].start,
            slots,
            started: false,
        };
        e.currentTarget.setPointerCapture(e.pointerId);
    }, [items, orientation]);

    const destinationSlots = drag ? slotsForOrder(drag, drag.order) : null;
    const skeletonIndex = dropTarget?.kind === "new-tab"
        ? Math.max(0, Math.min(items.length, dropTarget.insertIndex))
        : null;

    const skeletonTab = skeletonIndex !== null ? (
        <div key="__tab-drop-skeleton" className="tab-strip-skeleton" aria-hidden="true">
            <span className="tab-strip-skeleton-icon" />
            <span className="tab-strip-skeleton-label" />
        </div>
    ) : null;

    return <div
        className={`${TabStripClass} ${className ?? ""}`}
        ref={setTabsNode}
        role="tablist"
        aria-orientation={orientation}
        data-orientation={orientation}
        data-reordering={drag !== null}
        data-slim={slim.toString()}
        data-auto-size={autoSize.toString()}
    >
        {items.map((item, index) => {
            const isActive = item.id === activeId;
            const isDropTarget = dropTarget?.kind === "tab" && dropTarget.tabId === item.id;
            const closeIcon = hoveredClose === item.id ? (item.closeIconOnHover ?? item.closeIcon ?? "close") : (item.closeIcon ?? "close");
            const baseSlot = drag?.slots[item.id];
            const pos = item.id === drag?.id ? drag.pointerPos : destinationSlots?.[item.id]?.start;
            const dragTransform = baseSlot && pos !== undefined
                ? (drag?.orientation === "vertical"
                    ? `translateY(${pos - baseSlot.start}px)`
                    : `translateX(${pos - baseSlot.start}px)`)
                : undefined;

            return <React.Fragment key={item.id}>
                {skeletonIndex === index ? skeletonTab : null}
                <div
                    ref={node => { tabRefs.current[item.id] = node; }}
                    className="tab-strip-item"
                    role="tab"
                    tabIndex={0}
                    aria-selected={isActive}
                    data-tab-id={item.id}
                    data-active={isActive}
                    data-drop-target={isDropTarget ? "true" : undefined}
                    data-dragging={drag?.id === item.id}
                    style={dragTransform ? {transform: dragTransform} : undefined}
                    onPointerDown={e => beginDrag(e, item.id)}
                    onMouseDown={e => {
                        if (e.button === 1 && item.showClose !== false && !(e.target as HTMLElement).closest(".tab-strip-close")) {
                            e.preventDefault();
                            onClose(item.id);
                        }
                    }}
                    onClick={() => onActivate(item.id)}
                    onKeyDown={e => {
                        if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onActivate(item.id);
                        }
                    }}
                    onContextMenu={e => {
                        if (!onContextMenu) return;
                        e.preventDefault();
                        e.stopPropagation();
                        onContextMenu(item.id, {x: e.clientX, y: e.clientY});
                    }}
                >
                    {item.icon ? <span className="tab-strip-icon">{item.icon}</span> : null}
                    <TabStripTitle title={item.title} tooltip={item.tooltip} />
                    {item.trailing !== undefined ? (
                        <span className="tab-strip-trailing">{item.trailing}</span>
                    ) : item.showClose === false ? null : <TooltipV2 tooltip={item.closeTooltip} side="top" contentWidth={150} triggerClassName="tab-strip-close-tooltip">
                        <button
                            type="button"
                            className="tab-strip-close"
                            aria-label={item.closeLabel}
                            onMouseEnter={() => setHoveredClose(item.id)}
                            onMouseLeave={() => setHoveredClose(null)}
                            onClick={e => {
                                e.stopPropagation();
                                onClose(item.id);
                            }}
                        >
                            <Icon name={closeIcon} size={10} />
                        </button>
                    </TooltipV2>}
                </div>
            </React.Fragment>;
        })}
        {skeletonIndex === items.length ? skeletonTab : null}
    </div>;
}

function TabStripTitle({title, tooltip}: {title: React.ReactNode; tooltip?: React.ReactNode}): React.ReactNode {
    const titleRef = useRef<HTMLDivElement | null>(null);
    const [isOverflowing, setIsOverflowing] = useState(false);

    return <div
        className="tab-strip-title-slot"
        onMouseEnter={() => {
            const el = titleRef.current;
            if (el) setIsOverflowing(el.scrollWidth > el.clientWidth);
        }}
    >
        <TooltipV2 tooltip={tooltip} disabled={!isOverflowing} side="top" triggerClassName="tab-strip-title-trigger">
            <div ref={titleRef} className="tab-strip-title">{title}</div>
        </TooltipV2>
    </div>;
}

const TabStripClass = injectStyle("tab-strip", k => `
    ${k} {
        min-width: 0;
        height: 100%;
        display: flex;
        align-items: stretch;
        justify-content: flex-start;
        gap: ${TAB_GAP}px;
        flex: 1 1 0;
        width: 0;
        overflow-x: auto;
        overflow-y: hidden;
        box-sizing: border-box;
        user-select: none;
        -webkit-user-select: none;
    }

    ${k} .tab-strip-item {
        min-width: 184px;
        height: 32px;
        align-self: center;
        padding: 0 10px;
        display: flex;
        flex: 1 0 184px;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        border: 1px solid var(--borderColor);
        border-radius: 7px;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
        font-family: var(--sansSerif);
        font-size: 13px;
        line-height: 1;
        touch-action: none;
        transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
    }

    ${k}[data-orientation="vertical"] {
        flex-direction: column;
        gap: ${TAB_GAP_VERTICAL}px;
        flex: none;
        width: 100%;
        height: auto;
        overflow-x: hidden;
        overflow-y: visible;
    }

    ${k}[data-orientation="vertical"] .tab-strip-item {
        min-width: 0;
        width: 100%;
        height: 30px;
        flex: 0 0 auto;
        padding: 0 8px;
        border-radius: 6px;
        font-size: 12.5px;
    }

    ${k}[data-orientation="vertical"] .tab-strip-skeleton {
        flex: 0 0 28px;
        width: 100%;
        height: 28px;
        padding: 0 8px;
        border-radius: 6px;
    }

    ${k}[data-slim="true"] .tab-strip-item {
        min-width: 160px;
        flex-basis: 160px;
        height: 24px;
        padding: 0 7px;
        gap: 4px;
        border-radius: 5px;
        font-size: 12px;
    }

    ${k}[data-auto-size="false"] .tab-strip-item { flex-grow: 0; }

    ${k}[data-auto-size="false"][data-slim="true"] .tab-strip-item {
        min-width: 0;
        width: fit-content;
        max-width: 160px;
        flex: 0 1 auto;
    }

    ${k}[data-reordering="true"] .tab-strip-item {
        transition: transform ${TAB_DROP_ANIMATION_MS}ms ease, background-color 120ms ease, border-color 120ms ease, color 120ms ease;
    }

    ${k} .tab-strip-item[data-dragging="true"] {
        z-index: 2;
        cursor: grabbing;
        transition: none;
    }

    ${k} .tab-strip-item img { -webkit-user-drag: none; }

    ${k} .tab-strip-item:hover {
        background: var(--rowHover);
        border-color: var(--borderColorHover);
        color: var(--textPrimary);
    }

    ${k} .tab-strip-item[data-active="true"] {
        background: var(--rowActive);
        border-color: var(--primaryMain);
        color: var(--textPrimary);
    }

    html.dark ${k} .tab-strip-item:hover { background: #15181c; }

    html.dark ${k} .tab-strip-item[data-active="true"] {
        background: #1a1e23;
        border-color: var(--borderColorHover);
    }

    ${k} .tab-strip-item[data-drop-target="true"] {
        background: color-mix(in srgb, var(--primaryLight) 20%, transparent);
        border-color: var(--primaryMain);
        color: var(--textPrimary);
    }

    ${k} .tab-strip-skeleton {
        flex: 0 0 96px;
        width: 96px;
        height: 32px;
        align-self: center;
        padding: 0 10px;
        display: flex;
        align-items: center;
        gap: 6px;
        box-sizing: border-box;
        border: 1.5px dashed color-mix(in srgb, var(--primaryMain) 55%, transparent);
        border-radius: 7px;
        background: color-mix(in srgb, var(--primaryLight) 16%, transparent);
        pointer-events: none;
    }

    ${k}[data-slim="true"] .tab-strip-skeleton {
        flex-basis: 80px;
        width: 80px;
        height: 24px;
        padding: 0 7px;
        border-radius: 5px;
    }

    ${k} .tab-strip-skeleton-icon {
        width: 12px;
        height: 12px;
        border-radius: 3px;
        flex: none;
        background: color-mix(in srgb, var(--primaryMain) 26%, transparent);
    }

    ${k} .tab-strip-skeleton-label {
        height: 7px;
        flex: 1;
        border-radius: 999px;
        background: color-mix(in srgb, var(--primaryMain) 20%, transparent);
    }

    ${k} .tab-strip-item:focus-visible,
    ${k} .tab-strip-close:focus-visible {
        outline: 2px solid var(--primaryMain);
        outline-offset: 1px;
    }

    ${k} .tab-strip-icon {
        display: inline-flex;
        flex: none;
        align-items: center;
    }

    ${k} .tab-strip-title-slot {
        min-width: 0;
        flex: 1 1 auto;
        overflow: hidden;
    }

    ${k} .tab-strip-title-trigger {
        width: 100%;
        overflow: hidden;
    }

    ${k} .tab-strip-title {
        width: 100%;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        text-align: left;
    }

    ${k} .tab-strip-trailing,
    ${k} .tab-strip-close-tooltip {
        width: 16px;
        height: 16px;
        display: inline-flex;
        flex: none;
        align-items: center;
        justify-content: center;
    }

    ${k} .tab-strip-close {
        width: 16px;
        height: 16px;
        padding: 0;
        display: inline-flex;
        flex: none;
        align-items: center;
        justify-content: center;
        border: 0;
        border-radius: 6px;
        background: transparent;
        color: var(--textSecondary);
        cursor: pointer;
        font: inherit;
        opacity: 0.75;
        transition: background-color 120ms ease, color 120ms ease;
    }

    ${k}[data-slim="true"] .tab-strip-close {
        width: 14px;
        height: 14px;
    }

    ${k}[data-slim="true"] .tab-strip-close-tooltip {
        margin-left: 2px;
    }

    ${k} .tab-strip-close:hover {
        background: var(--borderColorHover);
        color: var(--textPrimary);
    }

    ${k} .tab-strip-item:hover .tab-strip-close,
    ${k} .tab-strip-item[data-active="true"] .tab-strip-close {
        opacity: 1;
    }
`);
