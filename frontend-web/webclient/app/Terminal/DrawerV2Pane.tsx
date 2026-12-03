import * as React from "react";
import {useEffect, useLayoutEffect, useRef} from "react";
import Icon from "@/ui-components/Icon";
import {TerminalEngineHandle, useTerminalEngine} from "@/Terminal/Engine";
import {TerminalSearchBar} from "@/Terminal/PaneView";

export interface DrawerV2PaneRuntime {
    warning: string;
    fallbackShell: boolean;
    error: string;
}

export const DrawerV2Pane = React.memo(function DrawerV2Pane({
    paneId,
    isVisible,
    searchOpen,
    runtimeInfo,
    keyInterceptor,
    onCloseSearch,
    onRegisterHandle,
    onMeasured,
    onData,
    onResize,
    onOscTitle,
    onBell,
}: {
    paneId: string;
    isVisible: boolean;
    searchOpen: boolean;
    runtimeInfo?: DrawerV2PaneRuntime;
    keyInterceptor: (event: KeyboardEvent) => boolean;
    onCloseSearch: () => void;
    onRegisterHandle: (paneId: string, handle: TerminalEngineHandle | null) => void;
    onMeasured: (paneId: string) => void;
    onData: (paneId: string, data: string) => void;
    onResize: (paneId: string, cols: number, rows: number) => void;
    onOscTitle: (paneId: string, title: string) => void;
    onBell: (paneId: string) => void;
}): React.ReactNode {
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const {termRef, handle, ready} = useTerminalEngine({
        autofit: true,
        visible: isVisible,
        cursorVisible: isVisible,
        cursorBlink: isVisible,
        keyInterceptor,
        frameTargetRef: bodyRef,
    });

    useEffect(() => {
        onRegisterHandle(paneId, handle);
        return () => onRegisterHandle(paneId, null);
    }, [paneId, handle, onRegisterHandle]);

    useEffect(() => {
        const unsubs = [
            handle.onData(data => onData(paneId, data)),
            handle.onResize(dims => onResize(paneId, dims.cols, dims.rows)),
            handle.onMeasured(() => onMeasured(paneId)),
            handle.onTitleChange(title => onOscTitle(paneId, title)),
            handle.onBell(() => onBell(paneId)),
        ];
        return () => {
            for (const unsub of unsubs) unsub();
        };
    }, [handle, paneId, onData, onResize, onMeasured, onOscTitle, onBell]);

    useEffect(() => {
        handle.setCursorVisible(isVisible);
        handle.setCursorBlink(isVisible);
        if (!isVisible) handle.blur();
    }, [handle, isVisible, ready]);

    useLayoutEffect(() => {
        handle.setVisible(isVisible);
        if (isVisible) handle.fit();
    }, [isVisible, handle]);

    useEffect(() => {
        if (isVisible) handle.focus();
    }, [isVisible, handle]);

    const showWarning = Boolean(runtimeInfo?.fallbackShell && runtimeInfo?.warning);

    return <div
        ref={bodyRef}
        className="drawer-pane-slot"
        style={{
            visibility: isVisible ? "visible" : "hidden",
            pointerEvents: isVisible ? "auto" : "none",
            zIndex: isVisible ? 1 : 0,
        }}
    >
        {showWarning ? <div className="drawer-banner warning">
            <Icon name="heroExclamationTriangle" size={14} />
            <span>{runtimeInfo?.warning}</span>
        </div> : null}

        {runtimeInfo?.error ? <div className="drawer-banner error">
            <Icon name="heroExclamationTriangle" size={14} />
            <span>{runtimeInfo.error}</span>
        </div> : null}

        <div className="drawer-pane-body">
            <TerminalSearchBar terminal={handle} open={searchOpen} onClose={onCloseSearch} />
            <div ref={termRef} className="drawer-pane-terminal" />
        </div>
    </div>;
});
