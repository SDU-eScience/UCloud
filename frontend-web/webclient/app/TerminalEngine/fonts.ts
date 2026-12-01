import jetBrainsMonoUrl from "@/Assets/TerminalFonts/JetBrainsMono-Variable.woff2";
import firaCodeUrl from "@/Assets/TerminalFonts/FiraCode-Variable.woff2";
import geistMonoUrl from "@/Assets/TerminalFonts/GeistMono-Variable.woff2";
import sourceCodeProUrl from "@/Assets/TerminalFonts/SourceCodePro-Variable.woff2";

export interface BundledTerminalFont {
    id: string;
    name: string;
    family: string;
    url: string;
    weightRange: string;
    ligatures: boolean;
    description: string;
}

export const DEFAULT_TERMINAL_FONT_FAMILY = "JetBrains Mono";

export const BUNDLED_TERMINAL_FONTS: BundledTerminalFont[] = [
    {
        id: "jetbrains-mono",
        name: "JetBrains Mono",
        family: "JetBrains Mono",
        url: jetBrainsMonoUrl,
        weightRange: "100 800",
        ligatures: true,
        description: "Default crisp coding font with ligatures",
    },
    {
        id: "fira-code",
        name: "Fira Code",
        family: "Fira Code",
        url: firaCodeUrl,
        weightRange: "300 700",
        ligatures: true,
        description: "Popular monospace with rich operator ligatures",
    },
    {
        id: "geist-mono",
        name: "Geist Mono",
        family: "Geist Mono",
        url: geistMonoUrl,
        weightRange: "100 900",
        ligatures: true,
        description: "Clean geometric monospace by Vercel",
    },
    {
        id: "source-code-pro",
        name: "Source Code Pro",
        family: "Source Code Pro",
        url: sourceCodeProUrl,
        weightRange: "200 900",
        ligatures: false,
        description: "Balanced technical monospace by Adobe",
    },
];

const loadedFontPromises = new Map<string, Promise<void>>();
const loadedLocalFontPromises = new Map<string, Promise<void>>();

export function getTerminalFontFeatureSettings(fontFamily: string, ligaturesEnabled: boolean): string {
    if (!ligaturesEnabled) {
        return '"calt" 0, "liga" 0';
    }
    const primary = fontFamily.split(",")[0]?.trim().toLowerCase().replace(/^["']|["']$/g, "") ?? "";
    if (primary.startsWith("monaspace")) {
        return '"calt" 1, "liga" 1, "ss01" 1, "ss02" 1, "ss03" 1, "ss04" 1, "ss05" 1, "ss06" 1, "ss07" 1, "ss08" 1, "ss09" 1';
    }
    return '"calt" 1, "liga" 1';
}

export function findBundledFont(fontFamily: string): BundledTerminalFont | undefined {
    const normalized = fontFamily.trim().toLowerCase().replace(/^["']|["']$/g, "");
    return BUNDLED_TERMINAL_FONTS.find(
        f => f.family.toLowerCase() === normalized || f.id === normalized,
    );
}

function isVariableSfnt(buffer: ArrayBuffer): boolean {
    if (buffer.byteLength < 12) return false;
    const view = new DataView(buffer);
    const numTables = view.getUint16(4, false);
    if (buffer.byteLength < 12 + numTables * 16) return false;
    for (let i = 0; i < numTables; i++) {
        const offset = 12 + i * 16;
        if (view.getUint32(offset, false) === 0x66766172) {
            return true;
        }
    }
    return false;
}

function parseLocalFontDescriptors(styleName: string | undefined, isVariable: boolean): {weight: string; style: string} {
    const raw = (styleName ?? "").toLowerCase();
    const style = raw.includes("italic") ? "italic" : raw.includes("oblique") ? "oblique" : "normal";
    if (isVariable) {
        return {weight: "100 900", style};
    }
    let weight = "400";
    if (/thin|hairline/.test(raw)) weight = "100";
    else if (/extra\s*light|ultra\s*light/.test(raw)) weight = "200";
    else if (/light/.test(raw)) weight = "300";
    else if (/medium/.test(raw)) weight = "500";
    else if (/semi\s*bold|demi\s*bold|\bdemi\b/.test(raw)) weight = "600";
    else if (/extra\s*bold|ultra\s*bold|heavy/.test(raw)) weight = "800";
    else if (/black|\bultra\b/.test(raw)) weight = "900";
    else if (/bold/.test(raw)) weight = "700";
    return {weight, style};
}

export function ensureTerminalFontLoaded(
    fontFamily: string,
    options?: {allowLocalFontQuery?: boolean},
): Promise<void> {
    if (typeof document === "undefined" || typeof FontFace === "undefined") {
        return Promise.resolve();
    }
    const bundled = findBundledFont(fontFamily);
    if (bundled) {
        const existing = loadedFontPromises.get(bundled.id);
        if (existing) return existing;

        const promise = (async () => {
            try {
                const face = new FontFace(bundled.family, `url(${bundled.url}) format("woff2")`, {
                    weight: bundled.weightRange,
                    style: "normal",
                    display: "swap",
                    featureSettings: getTerminalFontFeatureSettings(bundled.family, true),
                });
                const loaded = await face.load();
                document.fonts.add(loaded);
            } catch {
                loadedFontPromises.delete(bundled.id);
            }
        })();

        loadedFontPromises.set(bundled.id, promise);
        return promise;
    }

    const clean = fontFamily.trim().replace(/^["']|["']$/g, "");
    const key = clean.toLowerCase();
    if (!key) return Promise.resolve();

    const existingLocal = loadedLocalFontPromises.get(key);
    if (existingLocal) return existingLocal;

    const hasCachedFaces = Boolean(cachedLocalFontsByFamily?.has(key));
    if (!hasCachedFaces && (!options?.allowLocalFontQuery || !supportsLocalFontAccess())) {
        return Promise.resolve();
    }

    const promise = (async () => {
        try {
            if (!cachedLocalFontsByFamily && options?.allowLocalFontQuery) {
                await querySystemFonts().catch(() => []);
            }
            const faces = cachedLocalFontsByFamily?.get(key);
            if (!faces || faces.length === 0) {
                loadedLocalFontPromises.delete(key);
                return;
            }
            const stylePriority = (styleName: string | undefined): number => {
                const s = (styleName ?? "").toLowerCase();
                let score = 0;
                if (/condensed|narrow|compressed/.test(s)) score += 10;
                if (/retina|book/.test(s)) score += 2;
                if (s === "regular" || s === "normal") score -= 1;
                return score;
            };
            const sortedFaces = [...faces].sort((a, b) => stylePriority(a.style) - stylePriority(b.style));
            const seenDescriptors = new Set<string>();
            const featureSettings = getTerminalFontFeatureSettings(clean, true);
            for (const faceData of sortedFaces) {
                if (typeof faceData.blob !== "function") continue;
                try {
                    const blob = await faceData.blob();
                    const buffer = await blob.arrayBuffer();
                    const isVar = isVariableSfnt(buffer);
                    const desc = parseLocalFontDescriptors(faceData.style, isVar);
                    const descKey = `${desc.weight}|${desc.style}`;
                    if (seenDescriptors.has(descKey)) continue;
                    seenDescriptors.add(descKey);
                    const face = new FontFace(clean, buffer, {
                        weight: desc.weight,
                        style: desc.style,
                        display: "swap",
                        featureSettings,
                    });
                    const loaded = await face.load();
                    document.fonts.add(loaded);
                } catch {
                    continue;
                }
            }
        } catch {
            loadedLocalFontPromises.delete(key);
        }
    })();

    loadedLocalFontPromises.set(key, promise);
    return promise;
}

export function buildTerminalFontFamilyCss(fontFamily: string): string {
    const trimmed = fontFamily.trim();
    const fallback = `"JetBrains Mono", "Jetbrains Mono", "Ubuntu Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    if (!trimmed) return fallback;
    if (trimmed.includes(",")) {
        return `${trimmed}, ${fallback}`;
    }
    const clean = trimmed.replace(/^["']|["']$/g, "");
    return `"${clean}", ${fallback}`;
}

interface LocalFontData {
    family: string;
    fullName?: string;
    postscriptName?: string;
    style?: string;
    blob?: () => Promise<Blob>;
}

export interface SystemFontEntry {
    family: string;
    monospace: boolean;
}

declare global {
    interface Window {
        queryLocalFonts?: () => Promise<LocalFontData[]>;
    }
}

let cachedLocalFontsByFamily: Map<string, LocalFontData[]> | null = null;
let cachedSystemFonts: SystemFontEntry[] | null = null;
let inFlightLocalQuery: Promise<SystemFontEntry[]> | null = null;

function isLikelyMonospaceFontName(name: string): boolean {
    return /\bmono\b|mono(?=[a-z0-9]|$)|code|consol|courier|menlo|monaco|meslo|iosevka|inconsolata|cascadia|caskaydia|jetbrains|pragmata|monaspace|hasklig|fantasque|lilex|profont|terminus|fixedsys|andale|nerd font/i.test(name);
}

function detectMonospaceFamily(ctx: CanvasRenderingContext2D | null, family: string): boolean {
    if (!ctx) return isLikelyMonospaceFontName(family);
    const clean = family.replace(/^["']|["']$/g, "");
    ctx.font = `16px "${clean}", sans-serif`;
    const wi = ctx.measureText("iiiii").width;
    const wW = ctx.measureText("WWWWW").width;
    const wM = ctx.measureText("MMMMM").width;
    const w0 = ctx.measureText("00000").width;
    const wSpace = ctx.measureText("     ").width;
    const measuredMono =
        wi > 0 &&
        Math.abs(wi - wW) < 0.5 &&
        Math.abs(wi - wM) < 0.5 &&
        Math.abs(wi - w0) < 0.5 &&
        Math.abs(wi - wSpace) < 0.5;
    return measuredMono || isLikelyMonospaceFontName(family);
}

export function supportsLocalFontAccess(): boolean {
    return typeof window !== "undefined" && typeof window.queryLocalFonts === "function";
}

export function getCachedSystemFonts(): SystemFontEntry[] | null {
    return cachedSystemFonts;
}

export async function querySystemFonts(options?: {forceRefresh?: boolean}): Promise<SystemFontEntry[]> {
    if (!supportsLocalFontAccess()) return [];
    if (!options?.forceRefresh && cachedSystemFonts) {
        return cachedSystemFonts;
    }
    if (!options?.forceRefresh && inFlightLocalQuery) {
        return inFlightLocalQuery;
    }

    const request = (async () => {
        const fonts = await window.queryLocalFonts!();
        const byFamily = new Map<string, LocalFontData[]>();
        const displayByKey = new Map<string, string>();
        for (const font of fonts) {
            const family = font.family?.trim();
            if (!family) continue;
            const key = family.toLowerCase();
            if (!displayByKey.has(key)) {
                displayByKey.set(key, family);
            }
            const bucket = byFamily.get(key);
            if (bucket) bucket.push(font);
            else byFamily.set(key, [font]);
        }
        const measureCanvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
        const measureCtx = measureCanvas?.getContext("2d") ?? null;
        const entries: SystemFontEntry[] = Array.from(displayByKey.values()).map(family => ({
            family,
            monospace: detectMonospaceFamily(measureCtx, family),
        }));
        entries.sort((a, b) => a.family.localeCompare(b.family, undefined, {sensitivity: "base"}));
        if (entries.length > 0) {
            cachedLocalFontsByFamily = byFamily;
            cachedSystemFonts = entries;
        }
        return entries;
    })();

    inFlightLocalQuery = request;
    try {
        return await request;
    } finally {
        if (inFlightLocalQuery === request) {
            inFlightLocalQuery = null;
        }
    }
}
