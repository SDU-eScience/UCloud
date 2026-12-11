import * as React from "react";
import * as ReactDOM from "react-dom";
import {Icon} from "@/ui-components";
import * as Text from "@/ui-components/Text";
import Box from "./Box";
import {Dropdown, DropdownContent} from "./Dropdown";
import {PropsWithChildren, useCallback, useEffect, useMemo, useRef, useState} from "react";
import {FlexClass} from "./Flex";
import {clamp} from "@/UtilityFunctions";
import {ThemeColor} from "@/ui-components/theme";
import {DataAttributes, unboxDataTags} from "@/Unstyled";

export type ClickableDropdownProps<T> = {
    trigger: React.ReactNode;
    options?: {text: string; value: T}[];

    keepOpenOnClick?: boolean;
    keepOpenOnOutsideClick?: boolean;
    onChange?: (value: T) => void;
    onOpeningTriggerClick?: () => void;
    onClose?: () => void;
    open?: boolean;

    fullWidth?: boolean;
    height?: number;
    contentWidth?: string | number;
    rightAligned?: boolean;
    width?: string | number;
    minWidth?: string;
    left?: string | number;
    top?: string | number;
    bottom?: string | number;
    right?: string | number;

    useMousePositioning?: boolean;
    paddingControlledByContent?: boolean;
    noYPadding?: boolean;

    /**
     *   Intended usage is that either:
     *
     *       - User (programmer) adds the `arrowkeyNavigationKey` to the passed `children`, that the dropdown renders
     *
     *   With the above in mind, the `onSelect` function will be called on pressing "Enter", but unless the key is provided,
     *   nothing will happen, so adding `onSelect` without `arrowkeyNavigationKey` has no effect.
     **/
    arrowkeyNavigationKey?: string; // e.g. "data-entry";
    hoverColor?: ThemeColor;
    triggerAriaLabel?: string;
    triggerAriaKeyshortcuts?: string;
    /**
     * Requires `arrowkeyNavigationKey` to be set or that `props.children` are provided.
     **/
    onSelect?: (el: Element | undefined) => void;

    chevron?: boolean;
    overflow?: string;
    colorOnHover?: boolean;
    squareTop?: boolean;

    // NOTE(Dan): I am sorry for having to go imperative but this is needed to force close a mouse positioned
    // dropdown. Otherwise, this will cause issues for confirmation buttons (which require a hold action versus a
    // click).
    closeFnRef?: React.RefObject<() => void>;
    openFnRef?: React.RefObject<(left: number, top: number) => void>;
    onKeyDown?: (ev: KeyboardEvent) => boolean | void;
    isolateKeyboard?: boolean;
    focusable?: boolean;
    autoFocus?: boolean;
} & DataAttributes;

const dropdownPortal = "dropdown-portal";
export const DROPDOWN_OPENED_EVENT = "ucloud:dropdown-opened";

export function announceDropdownOpen(sourceId: string): void {
    window.dispatchEvent(new CustomEvent<string>(DROPDOWN_OPENED_EVENT, {detail: sourceId}));
}

function ClickableDropdown<T>({
    keepOpenOnClick, onChange, onOpeningTriggerClick, ...props
}: PropsWithChildren<ClickableDropdownProps<T>>): React.ReactNode {
    const dropdownRef = useRef<HTMLDivElement>(null);
    const instanceIdRef = useRef(`dropdown-${Math.random().toString(36).slice(2)}`);
    const [open, setOpen] = useState(props.open ?? false);
    const [location, setLocation] = useState<[number, number]>([0, 0]);
    const isControlled = useMemo(() => props.open !== undefined, []);
    let portal = document.getElementById(dropdownPortal);
    if (!portal) {
        const elem = document.createElement("div");
        elem.id = dropdownPortal;
        document.body.appendChild(elem);
        portal = elem;
    }

    if (isControlled && props.useMousePositioning) {
        throw "Cannot use a controlled dropdown with useMousePositioning";
    }

    useEffect(() => {
        if (isControlled && props.open !== undefined) {
            setOpen(props.open);
        }
    }, [props.open]);

    useEffect(() => {
        if (!props.autoFocus) return;
        const frame = window.requestAnimationFrame(() => dropdownRef.current?.focus());
        return () => window.cancelAnimationFrame(frame);
    }, [props.autoFocus]);

    const focusAfterSelect = useCallback(() => {
        window.requestAnimationFrame(() => {
            if (dropdownRef.current?.isConnected) dropdownRef.current.focus();
        });
    }, []);

    const close = useCallback(() => {
        if (isControlled && props.onClose) props.onClose();
        else if (!isControlled) setOpen(false);
    }, [props.onClose]);
    if (props.closeFnRef) props.closeFnRef.current = close;

    const doOpen = useCallback(() => {
        announceDropdownOpen(instanceIdRef.current);
        onOpeningTriggerClick?.();
        if (!isControlled) setOpen(true);
        if (props.focusable) {
            window.requestAnimationFrame(() => {
                if (!divRef.current?.contains(document.activeElement) &&
                    document.activeElement !== dropdownRef.current) {
                    dropdownRef.current?.focus();
                }
            });
        }
    }, [onOpeningTriggerClick, props.focusable]);

    useEffect(() => {
        const onDropdownOpened = (event: Event) => {
            if (open && (event as CustomEvent<string>).detail !== instanceIdRef.current) close();
        };
        window.addEventListener(DROPDOWN_OPENED_EVENT, onDropdownOpened);
        return () => window.removeEventListener(DROPDOWN_OPENED_EVENT, onDropdownOpened);
    }, [close, open]);

    const forceOpen = useCallback((left: number, top: number) => {
        setLocation([left, top]);
        doOpen();
    }, [doOpen, setLocation]);
    if (props.openFnRef) props.openFnRef.current = forceOpen;

    const toggle = useCallback((e: React.MouseEvent) => {
        if (open) close();
        else doOpen();

        if (props.useMousePositioning) {
            setLocation([e.clientX, e.clientY]);
        }
    }, [open, props.useMousePositioning]);

    let neither = true;
    if (props.children) neither = false;
    if (!!onChange && !!props.options) neither = false;
    if (neither) throw Error("Clickable dropdown must have either children prop or options and onChange");

    // https://stackoverflow.com/questions/32553158/detect-click-outside-react-component#42234988
    const handleClickOutside = useCallback(event => {
        if (props.keepOpenOnOutsideClick) return;
        if (dropdownRef.current && !dropdownRef.current.contains(event.target) && open &&
            !portal?.contains(event.target)) {
            close();
        }
    }, [props.keepOpenOnOutsideClick, open]);

    const counter = useRef(-1);
    const divRef = useRef<HTMLDivElement>(null);

    const handleKeyPress = useCallback((event: KeyboardEvent | React.KeyboardEvent): void => {
        if (props.isolateKeyboard) event.stopPropagation();
        if (props.arrowkeyNavigationKey) {
            const navigationKey = props.arrowkeyNavigationKey ?? "data-active";
            _onKeyDown(event, divRef, counter, navigationKey, props.hoverColor ?? "primaryLight", props.onSelect)
            if (event.key === "Enter") focusAfterSelect();
        }

        if (event.key === "Escape" && open) {
            event.preventDefault();
            close();
            focusAfterSelect();
        } else {
            props.onKeyDown?.(event instanceof KeyboardEvent ? event : event.nativeEvent);
        }
    }, [
        open, close, focusAfterSelect, props.isolateKeyboard, props.arrowkeyNavigationKey,
        props.hoverColor, props.onSelect, props.onKeyDown,
    ]);

    useEffect(() => {
        counter.current = -1;
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const content = divRef.current;
        document.addEventListener("click", handleClickOutside);
        content?.addEventListener("keydown", handleKeyPress);
        return () => {
            document.removeEventListener("click", handleClickOutside);
            content?.removeEventListener("keydown", handleKeyPress);
        };
    }, [handleClickOutside, handleKeyPress, open]);

    let children: React.ReactNode[] = [];
    if (props.options !== undefined && onChange) {
        const onChangeFunc = onChange;
        children = props.options.map((opt, i) => (
            <Box
                cursor="pointer"
                width="auto"
                key={i}
                data-active={""}
                onClick={() => onChangeFunc(opt.value)}
            >
                {opt.text}
            </Box>
        ));
    } else if (props.children) {
        if (Array.isArray(props.children)) children = props.children;
        else children = [props.children];
    }
    const emptyChildren = (React.Children.map(children, it => it) ?? []).length === 0;
    let width: string | number | undefined = props.contentWidth ?? (props.fullWidth && !props.useMousePositioning ? "100%" : props.width);
    let top = !props.useMousePositioning ? props.top : location[1];

    if (props.rightAligned) {
        if (!props.contentWidth && !props.width) {
            width = undefined;
        }

        const f = dropdownRef.current;
        const boundingClientRect = f?.getBoundingClientRect();
        if (boundingClientRect && top === undefined) {
            top = boundingClientRect.top + boundingClientRect.height;
        }
    }

    const parsePixelWidth = (value: string | number | undefined): number => {
        if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
        if (typeof value === "string" && /^\d+(?:\.\d+)?(?:px)?$/.test(value.trim())) {
            return parseFloat(value);
        }
        return NaN;
    };

    let left = !props.useMousePositioning ? props.left : location[0];
    let rightAlignedClamped = false;
    if (props.rightAligned) {
        const triggerRect = dropdownRef.current?.getBoundingClientRect();
        const screenWidth = window.innerWidth;
        const maxAvailableWidth = Math.max(138, screenWidth - 16);
        const parsedWidth = parsePixelWidth(width);

        if (triggerRect && !isNaN(parsedWidth)) {
            const effectiveWidth = Math.min(parsedWidth, maxAvailableWidth);
            width = `${effectiveWidth}px`;
            const rightAlignedLeft = triggerRect.right - effectiveWidth;
            const leftAlignedLeft = triggerRect.left;
            if (rightAlignedLeft >= 8) {
                left = `${rightAlignedLeft}px`;
            } else if (leftAlignedLeft + effectiveWidth <= screenWidth - 8) {
                left = `${leftAlignedLeft}px`;
            } else {
                const spaceLeft = triggerRect.right - 8;
                const spaceRight = screenWidth - 8 - triggerRect.left;
                const preferred = spaceRight > spaceLeft ? leftAlignedLeft : rightAlignedLeft;
                left = `${Math.max(8, Math.min(screenWidth - effectiveWidth - 8, preferred))}px`;
            }
            rightAlignedClamped = true;
        } else {
            left = extractLeftAlignedPosition(dropdownRef.current, width) ?? left;
        }
    }

    if (props.useMousePositioning) {
        if (width === undefined) width = 300;
        const widthAsNumber = parseInt(width.toString().replace("px", ""));
        const leftAsNumber = parseInt((left ?? 0).toString().replace("px", ""));
        left = leftAsNumber - widthAsNumber;
        if (left < 0) left = leftAsNumber;

        const topAsNumber = parseInt((top ?? 0).toString().replace("px", ""));
        let estimatedHeight = 38 * children.length;
        if (props.height) {
            estimatedHeight = Math.max(props.height, estimatedHeight);
        }

        if (window.innerHeight - (topAsNumber + estimatedHeight) < 50) {
            top = topAsNumber - estimatedHeight;
        }
    } else if (props.rightAligned) {
        const screenHeight = window.innerHeight;
        const screenWidth = window.innerWidth;

        let x = parseInt((left ?? "0")?.toString().replace("px", ""));
        const hasNumericX = !isNaN(x);
        if (!hasNumericX) x = 0;

        let y = parseInt((top ?? dropdownRef.current?.getBoundingClientRect().y ?? "0")?.toString().replace("px", ""));
        if (isNaN(y)) y = 0;

        const widthAsNumber = parsePixelWidth(width ?? 300);
        let heightAsNumber = 38 * children.length;
        if (props.height) {
            heightAsNumber = Math.max(props.height, heightAsNumber);
        }

        if (!rightAlignedClamped && hasNumericX && !isNaN(widthAsNumber)) {
            if (x + widthAsNumber > screenWidth - 8) {
                left = `${Math.max(8, screenWidth - widthAsNumber - 8)}px`;
            } else if (x < 8) {
                left = "8px";
            }
        }

        if (props.height) {
            if (y + props.height! >= screenHeight) {
                top = y - props.height!;
            }
        } else if (y + heightAsNumber >= screenHeight) {
            top = y - heightAsNumber;
        }
    }

    const dropdownContent = <DropdownContent
        dropdownRef={divRef}
        overflow={props.height ? "auto" : "visible"}
        squareTop={props.squareTop}
        cursor="pointer"
        {...(props as any)}
        top={top}
        left={left}
        fixed={props.rightAligned || props.useMousePositioning}
        maxHeight={props.height ? `${props.height + 2}px` : undefined}
        width={width}
        hover={false}
        visible={open}
        onClick={e => {
            e.stopPropagation();
            if (!keepOpenOnClick) {
                close();
                focusAfterSelect();
            }
        }}
    >
        {children}
    </DropdownContent>;

    return (
        <Dropdown
            {...unboxDataTags(props)}
            data-tag="dropdown"
            divRef={dropdownRef}
            fullWidth={props.fullWidth}
            tabIndex={props.focusable ? 0 : undefined}
            role={props.focusable ? "button" : undefined}
            ariaLabel={props.triggerAriaLabel}
            ariaKeyshortcuts={props.triggerAriaKeyshortcuts}
            ariaExpanded={props.focusable ? open : undefined}
            autoFocus={props.autoFocus}
            onKeyDown={event => {
                if (open && props.isolateKeyboard) event.stopPropagation();
                if (event.key === "Escape" && open) {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                    focusAfterSelect();
                    return;
                }
                const navigationKey = props.arrowkeyNavigationKey;
                const navigationPressed = event.key === "ArrowUp" || event.key === "ArrowDown" ||
                    event.key === "Enter" || event.key === " ";
                if (navigationKey && open && navigationPressed && event.target === event.currentTarget) {
                    handleKeyPress(event);
                    return;
                }
                if (!props.focusable || event.target !== event.currentTarget) return;
                if (event.key !== "Enter" && event.key !== " ") return;
                if (event.metaKey || event.ctrlKey || event.altKey) return;
                event.preventDefault();
                event.stopPropagation();
                if (open) close();
                else doOpen();
            }}
        >
            <Text.TextSpan
                data-dropdown-trigger=""
                cursor="pointer"
                className={FlexClass}
                onClick={e => {
                    e.preventDefault();
                    e.stopPropagation();
                    toggle(e);
                }}
            >
                {props.trigger}{props.chevron ? <Icon name="heroChevronDown" my="auto" size="1em" ml=".7em" color="textPrimary" /> : null}
            </Text.TextSpan>
            {emptyChildren || !open ? null : (
                (props.useMousePositioning || props.rightAligned) ?
                    ReactDOM.createPortal(
                        dropdownContent,
                        portal
                    ) : dropdownContent
            )}
        </Dropdown>
    );

}

function extractLeftAlignedPosition(el: HTMLDivElement | null, width: string | number | undefined): string | null {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (width === undefined || width === "100%") return rect.x + "px";
    const widthAsNumber = typeof width === "number" ? width : parseInt(width.replace("px", ""));
    if (!isNaN(widthAsNumber)) return `${rect.x + rect.width - widthAsNumber}px`;
    return `calc(${rect.x + rect.width}px - ${width})`;
}

export default ClickableDropdown;


function _onKeyDown(
    e: KeyboardEvent | React.KeyboardEvent,
    wrapper: React.RefObject<Element | null>,
    index: React.RefObject<number>,
    entryKey: string,
    hoverColor: ThemeColor,
    onSelect?: ((el: Element | undefined) => void),
) {
    if (e.key === "Enter" && e.altKey && (e.metaKey || e.ctrlKey)) return;
    if (e.target instanceof Element && e.target.closest("button, [role='switch']")) return;
    if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable='true']") &&
        e.key === " ") return;
    if (!wrapper.current) return;
    const isUp = e.key === "ArrowUp";
    const isDown = e.key === "ArrowDown";
    const isEnter = e.key === "Enter";
    const isSpace = e.key === " ";

    if (isUp || isDown || isEnter || isSpace) {
        e.preventDefault();
        e.stopPropagation();
    }

    const listEntries = wrapper.current?.querySelectorAll(`[${entryKey}]`);
    // If listEntries.length has changed, the active index may no longer be valid, but we may also not
    // have used the keys yet, so -1 can be the active index.
    index.current = clamp(index.current, -1, listEntries.length - 1);
    if (listEntries.length === 0) return;

    const oldIndex = index.current;
    if (isDown) {
        index.current += 1;
        if (index.current >= listEntries.length) {
            index.current = 0;
        }
    } else if (isUp) {
        index.current -= 1;
        if (index.current < 0) {
            index.current = listEntries.length - 1;
        }
    }

    if (isUp || isDown) {
        if (index.current === oldIndex) return;
        if (oldIndex !== -1) listEntries.item(oldIndex)["style"].backgroundColor = "";
        listEntries.item(index.current)["style"].backgroundColor = `var(--${hoverColor})`;
        listEntries.item(index.current).scrollIntoView({behavior: "instant", block: "nearest"});
    } else if ((isEnter || isSpace) && index.current !== -1) {
        onSelect?.(listEntries.item(index.current));
    }
}
