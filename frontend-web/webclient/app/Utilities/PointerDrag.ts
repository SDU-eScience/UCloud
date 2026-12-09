import * as React from "react";

export function startPointerDrag(
    event: React.PointerEvent,
    onMove: (moveEvent: PointerEvent) => void,
    onEnd?: (endEvent: PointerEvent) => void,
    onCancel?: () => void,
): void {
    if (event.button !== 0) return;
    event.preventDefault();
    const pointerId = event.pointerId;
    const cleanup = () => {
        window.removeEventListener("pointermove", handleMove, true);
        window.removeEventListener("pointerup", handleUp, true);
        window.removeEventListener("pointercancel", handleCancel, true);
        window.removeEventListener("keydown", handleKey, true);
        window.removeEventListener("blur", handleCancel);
    };
    const handleMove = (e: PointerEvent) => { if (e.pointerId === pointerId) onMove(e); };
    const handleUp = (e: PointerEvent) => {
        if (e.pointerId !== pointerId) return;
        cleanup();
        onEnd?.(e);
    };
    const handleCancel = (e?: PointerEvent | Event) => {
        if (e && "pointerId" in e && e.pointerId !== pointerId) return;
        cleanup();
        onCancel?.();
    };
    const handleKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        cleanup();
        onCancel?.();
    };
    window.addEventListener("pointermove", handleMove, true);
    window.addEventListener("pointerup", handleUp, true);
    window.addEventListener("pointercancel", handleCancel, true);
    window.addEventListener("keydown", handleKey, true);
    window.addEventListener("blur", handleCancel);
}
