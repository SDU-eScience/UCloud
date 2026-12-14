import {
    TerminalSessionDetail,
    TerminalSessionLayoutNode,
    TerminalSessionSplitDirection,
    TerminalSessionTab,
} from "@/UCloud/TerminalSessionsApi";

export type PaneMoveDirection = "left" | "right" | "up" | "down";
export type PaneSplitPlacement = "left" | "right" | "top" | "bottom";
export type PaneDropPlacement = PaneSplitPlacement | "swap";

export interface LayoutAxisExpr {
    percent: number;
    px: number;
}

export interface LayoutBoxExpr {
    left: LayoutAxisExpr;
    top: LayoutAxisExpr;
    width: LayoutAxisExpr;
    height: LayoutAxisExpr;
}

export interface LayoutGutterEntry {
    key: string;
    path: Array<"first" | "second">;
    direction: TerminalSessionSplitDirection;
    parentBox: LayoutBoxExpr;
    gutterBox: LayoutBoxExpr;
}

export interface LayoutGeometry {
    paneBoxes: Map<string, LayoutBoxExpr>;
    gutters: LayoutGutterEntry[];
}

export interface PaneProcMeta {
    command: string;
    cwd: string;
    busy: boolean;
}

export interface PaneDisplayTitle {
    title: string;
    path?: string;
}

export function generateTerminalId(prefix: string, byteLength = 10): string {
    const bytes = new Uint8Array(byteLength);
    window.crypto.getRandomValues(bytes);
    return `${prefix}_${Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("")}`;
}

export function defaultPaneTitle(replicas: number, rank: number): string {
    return replicas > 1 ? `Shell (Node ${rank + 1})` : "Shell";
}

export function createNewTab(replicas: number, tabIndex: number, rank: number): TerminalSessionTab {
    const tabId = generateTerminalId("tab");
    const paneId = generateTerminalId("pane");
    return {
        id: tabId,
        title: `Tab ${tabIndex + 1}`,
        titlePinned: false,
        activePaneId: paneId,
        layout: {kind: "pane", paneId},
        panes: [{
            id: paneId,
            rank,
            title: defaultPaneTitle(replicas, rank),
            titlePinned: false,
            backendHandle: generateTerminalId("uc", 8),
            createdAt: Date.now(),
        }],
    };
}

export function resolveActiveTab(session: TerminalSessionDetail | null): TerminalSessionTab | null {
    if (!session || session.tabs.length === 0) return null;
    return session.tabs.find(t => t.id === session.activeTabId) ?? session.tabs[0];
}

export function resolveActivePaneId(tab: TerminalSessionTab | null): string | null {
    if (!tab) return null;
    if (tab.activePaneId && tab.panes.some(p => p.id === tab.activePaneId)) return tab.activePaneId;
    return tab.panes[0]?.id ?? null;
}

export function removePaneFromTab(tab: TerminalSessionTab, paneId: string): TerminalSessionTab | null {
    const remaining = tab.panes.filter(p => p.id !== paneId);
    if (remaining.length === 0) return null;
    const nextLayout = removePaneFromLayout(tab.layout, paneId) ?? {kind: "pane", paneId: remaining[0].id};
    const nextActivePane = !tab.activePaneId || tab.activePaneId === paneId ? remaining[0].id : tab.activePaneId;
    return {...tab, panes: remaining, layout: nextLayout, activePaneId: nextActivePane};
}

export function reorderTabList(tabs: TerminalSessionTab[], tabIds: string[]): TerminalSessionTab[] | null {
    const byId = new Map(tabs.map(t => [t.id, t]));
    const reordered: TerminalSessionTab[] = [];
    for (const id of tabIds) {
        const found = byId.get(id);
        if (!found) return null;
        reordered.push(found);
    }
    return reordered.length === tabs.length ? reordered : null;
}

export function axisExprToCss(expr: LayoutAxisExpr): string {
    const pct = Number(expr.percent.toFixed(4));
    const px = Number(expr.px.toFixed(4));
    if (pct === 0) return `${px}px`;
    if (px === 0) return `${pct}%`;
    return `calc(${pct}% ${px >= 0 ? "+" : "-"} ${Math.abs(px)}px)`;
}

export function axisExprToPx(expr: LayoutAxisExpr, totalPx: number): number {
    return (expr.percent / 100) * totalPx + expr.px;
}

export function clampSplitRatio(ratio: number): number {
    if (!Number.isFinite(ratio)) return 0.5;
    return Math.min(0.9, Math.max(0.1, ratio));
}

function walkLayoutGeometry(
    node: TerminalSessionLayoutNode | undefined,
    path: Array<"first" | "second">,
    box: LayoutBoxExpr,
    gutterPx: number,
    out: LayoutGeometry,
): void {
    if (!node) return;
    if (node.kind === "pane") {
        if (node.paneId) out.paneBoxes.set(node.paneId, box);
        return;
    }

    const ratio = clampSplitRatio(node.ratio ?? 0.5);
    const isHorizontal = node.direction !== "vertical";
    const posKey = isHorizontal ? "left" : "top";
    const sizeKey = isHorizontal ? "width" : "height";
    const availPercent = box[sizeKey].percent;
    const availPx = box[sizeKey].px - gutterPx;
    const firstSize: LayoutAxisExpr = {percent: availPercent * ratio, px: availPx * ratio};
    const secondSize: LayoutAxisExpr = {percent: availPercent * (1 - ratio), px: availPx * (1 - ratio)};
    const gutterPos: LayoutAxisExpr = {
        percent: box[posKey].percent + firstSize.percent,
        px: box[posKey].px + firstSize.px,
    };
    const secondPos: LayoutAxisExpr = {percent: gutterPos.percent, px: gutterPos.px + gutterPx};

    out.gutters.push({
        key: path.length === 0 ? "root" : path.join("."),
        path,
        direction: isHorizontal ? "horizontal" : "vertical",
        parentBox: box,
        gutterBox: {...box, [posKey]: gutterPos, [sizeKey]: {percent: 0, px: gutterPx}},
    });

    walkLayoutGeometry(node.first, [...path, "first"], {...box, [sizeKey]: firstSize}, gutterPx, out);
    walkLayoutGeometry(node.second, [...path, "second"], {...box, [posKey]: secondPos, [sizeKey]: secondSize}, gutterPx, out);
}

export function computeLayoutGeometry(root: TerminalSessionLayoutNode, gutterPx = 8): LayoutGeometry {
    const out: LayoutGeometry = {paneBoxes: new Map(), gutters: []};
    walkLayoutGeometry(root, [], {
        left: {percent: 0, px: 0},
        top: {percent: 0, px: 0},
        width: {percent: 100, px: 0},
        height: {percent: 100, px: 0},
    }, gutterPx, out);
    return out;
}

export function updateLayoutSplitRatio(
    node: TerminalSessionLayoutNode,
    path: Array<"first" | "second">,
    ratio: number,
): TerminalSessionLayoutNode {
    if (node.kind !== "split") return node;
    if (path.length === 0) return {...node, ratio: clampSplitRatio(ratio)};
    const [head, ...rest] = path;
    const child = node[head];
    if (!child) return node;
    return {...node, [head]: updateLayoutSplitRatio(child, rest, ratio)};
}

export function resizePaneByDirection(
    root: TerminalSessionLayoutNode,
    targetPaneId: string,
    moveDirection: PaneMoveDirection,
    step = 0.05,
): TerminalSessionLayoutNode | null {
    const targetAxis: TerminalSessionSplitDirection =
        moveDirection === "left" || moveDirection === "right" ? "horizontal" : "vertical";
    const delta = moveDirection === "right" || moveDirection === "down" ? step : -step;

    const visit = (
        node: TerminalSessionLayoutNode | undefined,
    ): {found: boolean; done?: boolean; next?: TerminalSessionLayoutNode} => {
        if (!node) return {found: false};
        if (node.kind === "pane") return {found: node.paneId === targetPaneId};

        for (const branch of ["first", "second"] as const) {
            const res = visit(node[branch]);
            if (!res.found) continue;
            if (res.next) return {found: true, done: true, next: {...node, [branch]: res.next}};
            if (res.done) return res;
            if (node.direction === targetAxis) {
                const currentRatio = node.ratio ?? 0.5;
                const nextRatio = clampSplitRatio(currentRatio + delta);
                if (Math.abs(nextRatio - currentRatio) < 0.0001) return {found: true, done: true};
                return {found: true, done: true, next: {...node, ratio: nextRatio}};
            }
            return {found: true};
        }
        return {found: false};
    };

    return visit(root).next ?? null;
}

export function findNeighborPaneId(
    root: TerminalSessionLayoutNode,
    currentPaneId: string,
    direction: PaneMoveDirection,
): string | null {
    const {paneBoxes} = computeLayoutGeometry(root, 0);
    const currentBox = paneBoxes.get(currentPaneId);
    if (!currentBox) return null;

    const horizontal = direction === "left" || direction === "right";
    const forward = direction === "right" || direction === "down";
    const project = (box: LayoutBoxExpr) => {
        const x0 = box.left.percent / 100;
        const x1 = (box.left.percent + box.width.percent) / 100;
        const y0 = box.top.percent / 100;
        const y1 = (box.top.percent + box.height.percent) / 100;
        return horizontal ? {a0: x0, a1: x1, b0: y0, b1: y1} : {a0: y0, a1: y1, b0: x0, b1: x1};
    };

    const cur = project(currentBox);
    const curMidB = (cur.b0 + cur.b1) / 2;
    const eps = 0.001;

    let bestId: string | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    let wrapBestId: string | null = null;
    let wrapBestScore = Number.POSITIVE_INFINITY;

    for (const [paneId, box] of paneBoxes.entries()) {
        if (paneId === currentPaneId) continue;
        const cand = project(box);
        const overlap = Math.min(cur.b1, cand.b1) - Math.max(cur.b0, cand.b0);
        const secondaryDist = Math.abs((cand.b0 + cand.b1) / 2 - curMidB);

        const isForwardCandidate = forward ? cand.a0 >= cur.a1 - eps : cand.a1 <= cur.a0 + eps;
        if (isForwardCandidate) {
            const primaryDist = forward ? cand.a0 - cur.a1 : cur.a0 - cand.a1;
            const score = (overlap > eps ? 0 : 10) + primaryDist * 4 + secondaryDist;
            if (score < bestScore) {
                bestScore = score;
                bestId = paneId;
            }
        }

        if (overlap > eps) {
            const wrapDist = forward ? cand.a0 : 1 - cand.a1;
            const wrapScore = wrapDist * 4 + secondaryDist;
            if (wrapScore < wrapBestScore) {
                wrapBestScore = wrapScore;
                wrapBestId = paneId;
            }
        }
    }

    return bestId ?? wrapBestId;
}

export function removePaneFromLayout(
    node: TerminalSessionLayoutNode | undefined,
    targetPaneId: string,
): TerminalSessionLayoutNode | null {
    if (!node) return null;
    if (node.kind === "pane") return node.paneId === targetPaneId ? null : node;

    const firstNext = removePaneFromLayout(node.first, targetPaneId);
    const secondNext = removePaneFromLayout(node.second, targetPaneId);
    if (!firstNext && !secondNext) return null;
    if (!firstNext) return secondNext;
    if (!secondNext) return firstNext;
    if (firstNext === node.first && secondNext === node.second) return node;
    return {...node, first: firstNext, second: secondNext};
}

export function insertPaneRelativeToTarget(
    node: TerminalSessionLayoutNode | undefined,
    targetPaneId: string,
    movedPaneId: string,
    placement: PaneSplitPlacement,
): TerminalSessionLayoutNode | null {
    if (!node) return null;
    if (node.kind === "pane") {
        if (node.paneId !== targetPaneId) return node;
        const direction: TerminalSessionSplitDirection =
            placement === "left" || placement === "right" ? "horizontal" : "vertical";
        const placeFirst = placement === "left" || placement === "top";
        const movedLeaf: TerminalSessionLayoutNode = {kind: "pane", paneId: movedPaneId};
        const targetLeaf: TerminalSessionLayoutNode = {kind: "pane", paneId: targetPaneId};
        return {
            kind: "split",
            direction,
            ratio: 0.5,
            first: placeFirst ? movedLeaf : targetLeaf,
            second: placeFirst ? targetLeaf : movedLeaf,
        };
    }

    const firstNext = insertPaneRelativeToTarget(node.first, targetPaneId, movedPaneId, placement);
    if (firstNext && firstNext !== node.first) return {...node, first: firstNext};
    const secondNext = insertPaneRelativeToTarget(node.second, targetPaneId, movedPaneId, placement);
    if (secondNext && secondNext !== node.second) return {...node, second: secondNext};
    return node;
}

export function movePaneWithinLayout(
    root: TerminalSessionLayoutNode,
    sourcePaneId: string,
    targetPaneId: string,
    placement: PaneSplitPlacement,
): TerminalSessionLayoutNode | null {
    if (sourcePaneId === targetPaneId) return null;
    const withoutSource = removePaneFromLayout(root, sourcePaneId);
    if (!withoutSource) return null;
    const inserted = insertPaneRelativeToTarget(withoutSource, targetPaneId, sourcePaneId, placement);
    return inserted && inserted !== withoutSource ? inserted : null;
}

export function swapPanesInLayout(
    root: TerminalSessionLayoutNode,
    paneIdA: string,
    paneIdB: string,
): TerminalSessionLayoutNode | null {
    if (paneIdA === paneIdB) return null;
    let foundA = false;
    let foundB = false;

    const visit = (node: TerminalSessionLayoutNode | undefined): TerminalSessionLayoutNode | undefined => {
        if (!node) return undefined;
        if (node.kind === "pane") {
            if (node.paneId === paneIdA) {
                foundA = true;
                return {...node, paneId: paneIdB};
            }
            if (node.paneId === paneIdB) {
                foundB = true;
                return {...node, paneId: paneIdA};
            }
            return node;
        }
        const firstNext = visit(node.first);
        const secondNext = visit(node.second);
        if (firstNext === node.first && secondNext === node.second) return node;
        return {...node, first: firstNext, second: secondNext};
    };

    const next = visit(root);
    return next && foundA && foundB ? next : null;
}

export function appendPaneToRightOfLayout(
    root: TerminalSessionLayoutNode,
    paneId: string,
): TerminalSessionLayoutNode {
    return {
        kind: "split",
        direction: "horizontal",
        ratio: 0.5,
        first: root,
        second: {kind: "pane", paneId},
    };
}

export function resolvePaneDisplayTitle(
    pane: {title: string; titlePinned: boolean},
    procMeta: PaneProcMeta | undefined,
    oscTitle: string | undefined,
): PaneDisplayTitle {
    if (pane.titlePinned && pane.title.trim()) return {title: pane.title.trim()};
    const command = procMeta?.command.trim() ?? "";
    const cwd = procMeta?.cwd.trim() ?? "";
    if (command && cwd) return {title: command, path: cwd};
    if (command) return {title: command};
    if (cwd) return {title: "", path: cwd};
    if (oscTitle) return {title: oscTitle};
    return {title: pane.title};
}
