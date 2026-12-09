import * as React from "react";
import {useEffect} from "react";
import ReactModal from "react-modal";
import {CardClass} from "@/ui-components/Card";

export function Modal({
    open,
    onClose,
    contentLabel,
    width,
    height,
    maxHeight = "calc(100vh - 48px)",
    disableEscape = false,
    zIndex = 101,
    contentStyle,
    children,
}: {
    open: boolean;
    onClose: () => void;
    contentLabel: string;
    width: string;
    height?: string;
    maxHeight?: string;
    disableEscape?: boolean;
    zIndex?: number;
    contentStyle?: React.CSSProperties;
    children: React.ReactNode;
}): React.ReactNode {
    useEffect(() => {
        if (!open || disableEscape) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [open, disableEscape, onClose]);

    const modalStyle: ReactModal.Styles = {
        content: {
            borderRadius: "6px",
            width,
            height,
            maxHeight,
            position: "fixed",
            top: "50%",
            left: "50%",
            transform: "translate(-50%, -50%)",
            outline: "none",
            padding: 0,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
            ...contentStyle,
        },
        overlay: {backgroundColor: "var(--modalShadow)", zIndex},
    };

    return <ReactModal
        isOpen={open}
        onRequestClose={onClose}
        shouldCloseOnEsc={false}
        shouldCloseOnOverlayClick
        ariaHideApp={false}
        contentLabel={contentLabel}
        className={CardClass}
        style={modalStyle}
    >
        {children}
    </ReactModal>;
}
