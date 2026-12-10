import {ProjectSwitcher} from "@/Project/ProjectSwitcher";
import {useRefresh} from "@/Utilities/ReduxUtilities";
import Flex from "@/ui-components/Flex";
import Icon from "@/ui-components/Icon";
import * as React from "react";
import {KeyboardEventHandler, useCallback, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import {Input} from "@/ui-components";
import {noopCall} from "@/Authentication/DataHook";
import {DropdownClass} from "@/ui-components/Dropdown";
import {TruncateClass} from "@/ui-components/Truncate";
import {statusStore} from "./Redux";

export function UtilityBar(props: {
    onSearch?: (query: string) => void;
    zIndex?: number;
    initialSearchQuery?: string;
    leading?: React.ReactNode;
    trailing?: React.ReactNode;
    responsive?: boolean;
}): React.ReactNode {
    return (<Flex className={props.responsive ? ResponsiveUtilityBarClass : undefined}
        zIndex={props.zIndex ?? 1} alignItems="center" gap="16px">
        <Flex className="utility-buttons" alignItems="center" gap="16px">
            {props.leading}
            {props.onSearch && <SearchIcon initialQuery={props.initialSearchQuery} onSearch={props.onSearch} />}
            <RefreshIcon />
            {props.trailing}
        </Flex>
        <div className="utility-project"><ProjectSwitcher /></div>
    </Flex>);
}

const ResponsiveUtilityBarClass = injectStyle("responsive-utility-bar", key => `
    @media (max-width: 900px) {
        ${key} {
            display: grid;
            grid-template-columns: minmax(0, 1fr);
            width: 100%;
        }

        ${key} .utility-buttons {
            justify-content: flex-end;
        }

        ${key} .utility-project,
        ${key} .utility-project > [data-component="project-switcher"],
        ${key} .utility-project .${DropdownClass},
        ${key} .utility-project [data-dropdown-trigger] > div {
            width: 100%;
        }

        ${key} .utility-project .${TruncateClass} {
            flex-grow: 1;
            width: auto !important;
        }
    }
`);

const SearchClass = injectStyle("search", k => `
    ${k} {
        display: flex;
        align-items: center;
    }

    ${k} input {
        --width: 400px;
        left: 32px;
        position: relative;
        width: var(--width);
        transition: transform 0.2s;
    }

    ${k}[data-active=false] input {
        transform: translate(calc(var(--width) / 2), 0) scale(0, 1)
    }

    ${k}[data-active=true] input {
        transform: translate(0, 0) scale(1);
    }

    ${k} svg {
        z-index: 1;
    }

    @media (max-width: 530px) {
        ${k} input {
            width: calc(100vw - var(--sidebarWidth) - 16px - 16px - 32px);
        }
    }
`);

function SearchIcon(props: {
    onSearch: (query: string) => void;
    initialQuery?: string;
}): React.ReactNode {
    const [visible, setVisible] = useState(!!props.initialQuery);
    const inputRef = useRef<HTMLInputElement>(null);
    const ignoreNextToggle = useRef(false);

    const close = useCallback(() => {
        ignoreNextToggle.current = true;
        setVisible(false);
    }, []);

    const toggleVisible = useCallback(() => {
        if (ignoreNextToggle.current) {
            ignoreNextToggle.current = false;
            return;
        }
        setVisible(prev => !prev);
        inputRef.current?.focus();
    }, []);

    const doSearch = useCallback((e: React.SyntheticEvent) => {
        e.preventDefault();
        const query = inputRef.current?.value ?? "";
        props.onSearch(query);
    }, [props.onSearch]);

    const handleEscape = useCallback<KeyboardEventHandler>(e => {
        if (e.code === "Escape") {
            close();
            inputRef.current?.blur();
        }
    }, []);

    return <form className={SearchClass} data-active={visible} onSubmit={doSearch}>
        <Input inputRef={inputRef} onBlur={close} placeholder={"Search..."} onKeyDown={handleEscape}
            defaultValue={props.initialQuery} />
        <Icon id={"search-icon"} size={24} color={visible ? "textPrimary" : "#fff"} name="heroMagnifyingGlass"
            onClick={toggleVisible} cursor={"pointer"} />
    </form>;
}

// NOTE(Dan): This should be kept up with the similar implementation which exists in ResourceBrowser
const refreshIconClass = injectStyle("refresh-icon", k => `
    ${k} {
        transition: transform 0.5s;
    }

    ${k}:hover {
        transform: rotate(45deg);
    }
`);

function RefreshIcon(): React.ReactNode {
    const refresh = useRefresh();
    const loading = React.useSyncExternalStore(s => statusStore.subscribe(s), () => statusStore.loading);
    return <RefreshButton loading={loading} refresh={refresh} />;
}

export const RefreshButton: React.FunctionComponent<{
    loading: boolean;
    refresh: () => void;
}> = ({loading, refresh}) => {
    const delayedRefresh = useCallback(() => {
        if (!refresh) return;
        const icon = document.querySelector<HTMLElement>("#refresh-icon");
        if (icon) icon.style.transform = "rotate(405deg)";
        refresh();

        if (icon) {
            const evListener = () => {
                icon.style.transition = "transform 0s";
                icon.style.transform = "rotate(45deg)";
                icon.removeEventListener("transitionend", evListener);
                setTimeout(() => {
                    icon.style.removeProperty("transition");
                    icon.style.removeProperty("transform");
                }, 30);
            };
            icon.addEventListener("transitionend", evListener);
            icon.style.transform = "rotate(405deg)";
        }
    }, [refresh]);

    if (!refresh) return null;
    if (refresh === noopCall) return null;

    return <Icon cursor="pointer" size={24} onClick={delayedRefresh} spin={loading}
        id={"refresh-icon"} className={refreshIconClass} color="textPrimary" name="heroArrowPath" />;
}
