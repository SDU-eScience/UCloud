import * as React from "react";
import {useCallback, useEffect, useRef, useState} from "react";
import {injectStyle} from "@/Unstyled";
import {TerminalEngineHandle, TerminalSearchMatch} from "@/TerminalEngine/engine";
import {
    getActiveTerminalTheme,
    isHexColorLight,
    subscribeTerminalThemeChange,
    TerminalPalette,
} from "@/TerminalEngine/themes";
import Icon from "@/ui-components/Icon";
import {TooltipV2} from "@/ui-components/Tooltip";

export function TerminalSearchBar({
    terminal,
    open,
    onClose,
}: {
    terminal: TerminalEngineHandle;
    open: boolean;
    onClose: () => void;
}): React.ReactNode {
    const inputRef = useRef<HTMLInputElement | null>(null);
    const [query, setQuery] = useState("");
    const [caseSensitive, setCaseSensitive] = useState(false);
    const [matches, setMatches] = useState<TerminalSearchMatch[]>([]);
    const [activeIndex, setActiveIndex] = useState(-1);
    const [palette, setPalette] = useState<TerminalPalette>(() => getActiveTerminalTheme());

    useEffect(() => {
        setPalette(getActiveTerminalTheme());
        return subscribeTerminalThemeChange(() => {
            setPalette(getActiveTerminalTheme());
        });
    }, []);

    const runSearch = useCallback((nextQuery: string, nextCase: boolean, jumpLast: boolean) => {
        if (!nextQuery) {
            setMatches([]);
            setActiveIndex(-1);
            terminal.setSearchHighlights([], -1);
            terminal.clearSelection();
            return;
        }
        const found = terminal.search(nextQuery, nextCase);
        setMatches(found);
        if (found.length === 0) {
            setActiveIndex(-1);
            terminal.setSearchHighlights([], -1);
            terminal.clearSelection();
            return;
        }
        const idx = jumpLast ? found.length - 1 : 0;
        setActiveIndex(idx);
        terminal.setSearchHighlights(found, idx);
        terminal.jumpToMatch(found[idx]);
    }, [terminal]);

    useEffect(() => {
        if (!open) {
            terminal.setSearchHighlights([], -1);
            terminal.clearSelection();
            return;
        }
        if (query) {
            runSearch(query, caseSensitive, true);
        }
        window.requestAnimationFrame(() => {
            inputRef.current?.focus();
            inputRef.current?.select();
        });
    }, [open, terminal]);

    const stepMatch = useCallback((delta: number) => {
        if (matches.length === 0) {
            runSearch(query, caseSensitive, delta < 0);
            return;
        }
        const nextIndex = (activeIndex + delta + matches.length) % matches.length;
        setActiveIndex(nextIndex);
        terminal.setSearchHighlights(matches, nextIndex);
        terminal.jumpToMatch(matches[nextIndex]);
    }, [activeIndex, caseSensitive, matches, query, runSearch, terminal]);

    if (!open) return null;

    const isLight = isHexColorLight(palette.background);
    const themeStyle = {
        "--find-bg": `color-mix(in srgb, ${palette.foreground} ${isLight ? "5%" : "8%"}, ${palette.background})`,
        "--find-input-bg": palette.background,
        "--find-fg": palette.foreground,
        "--find-fg-secondary": `color-mix(in srgb, ${palette.foreground} 64%, ${palette.background})`,
        "--find-border": `color-mix(in srgb, ${palette.foreground} ${isLight ? "22%" : "24%"}, ${palette.background})`,
        "--find-hover": `color-mix(in srgb, ${palette.foreground} ${isLight ? "9%" : "12%"}, transparent)`,
        "--find-accent": palette.blue,
        "--find-accent-bg": `color-mix(in srgb, ${palette.blue} 18%, transparent)`,
        "--find-error": palette.red,
    } as React.CSSProperties;

    const hasNoResults = Boolean(query) && matches.length === 0;

    return <div className={SearchBarClass} style={themeStyle} onMouseDown={e => e.stopPropagation()}>
        <div className="search-input-wrap">
            <input
                ref={inputRef}
                type="text"
                className="search-input"
                placeholder="Find in terminal..."
                value={query}
                onChange={e => {
                    const value = e.target.value;
                    setQuery(value);
                    runSearch(value, caseSensitive, true);
                }}
                onKeyDown={e => {
                    if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        onClose();
                        terminal.focus();
                    } else if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        stepMatch(e.shiftKey ? -1 : 1);
                    }
                }}
            />
            {query ? (
                <span className="search-count" data-empty={hasNoResults ? "true" : undefined}>
                    {matches.length === 0 ? "0/0" : `${activeIndex + 1}/${matches.length}`}
                </span>
            ) : null}
            <TooltipV2 tooltip="Match case">
                <button
                    type="button"
                    className={`search-btn search-case-btn ${caseSensitive ? "active" : ""}`}
                    onClick={() => {
                        const next = !caseSensitive;
                        setCaseSensitive(next);
                        runSearch(query, next, true);
                    }}
                >
                    Aa
                </button>
            </TooltipV2>
        </div>
        <span className="search-divider" aria-hidden="true" />
        <div className="search-nav-actions">
            <TooltipV2 tooltip="Previous match (Shift+Enter)">
                <button
                    type="button"
                    className="search-btn"
                    disabled={matches.length === 0}
                    onClick={() => stepMatch(-1)}
                >
                    <Icon name="heroChevronUp" size={14} />
                </button>
            </TooltipV2>
            <TooltipV2 tooltip="Next match (Enter)">
                <button
                    type="button"
                    className="search-btn"
                    disabled={matches.length === 0}
                    onClick={() => stepMatch(1)}
                >
                    <Icon name="heroChevronDown" size={14} />
                </button>
            </TooltipV2>
            <TooltipV2 tooltip="Close search (Esc)">
                <button
                    type="button"
                    className="search-btn"
                    onClick={() => {
                        onClose();
                        terminal.focus();
                    }}
                >
                    <Icon name="close" size={11} />
                </button>
            </TooltipV2>
        </div>
    </div>;
}

const SearchBarClass = injectStyle("terminal-search-bar", k => `
    ${k} {
        position: absolute;
        top: 8px;
        right: 12px;
        z-index: 6;
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 6px;
        border-radius: 8px;
        background: var(--find-bg, var(--backgroundCard));
        border: 1px solid var(--find-border, var(--borderColor));
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        font-family: var(--sansSerif);
        font-size: 12px;
        color: var(--find-fg, var(--textPrimary));
    }

    ${k} .search-input-wrap {
        display: flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 0 3px 0 8px;
        border-radius: 6px;
        border: 1px solid var(--find-border, var(--borderColor));
        background: var(--find-input-bg, var(--backgroundDefault));
        box-sizing: border-box;
        transition: border-color 120ms ease;
    }

    ${k} .search-input-wrap:focus-within {
        border-color: var(--find-accent, var(--linkColor));
    }

    ${k} .search-input {
        width: 175px;
        padding: 0;
        border: 0;
        background: transparent;
        color: var(--find-fg, var(--textPrimary));
        font: inherit;
        outline: none;
    }

    ${k} .search-input::placeholder {
        color: var(--find-fg-secondary, var(--textSecondary));
        opacity: 0.75;
    }

    ${k} .search-count {
        padding: 0 4px;
        font-size: 11.5px;
        color: var(--find-fg-secondary, var(--textSecondary));
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        user-select: none;
    }

    ${k} .search-count[data-empty="true"] {
        color: var(--find-error, var(--errorMain));
    }

    ${k} .search-divider {
        width: 1px;
        height: 16px;
        background: var(--find-border, var(--borderColor));
        flex: none;
    }

    ${k} .search-nav-actions {
        display: flex;
        align-items: center;
        gap: 2px;
    }

    ${k} .search-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 24px;
        height: 24px;
        padding: 0 5px;
        border: 1px solid transparent;
        border-radius: 5px;
        background: transparent;
        color: var(--find-fg-secondary, var(--textSecondary));
        cursor: pointer;
        font: inherit;
        transition: background-color 110ms ease, color 110ms ease, border-color 110ms ease;
    }

    ${k} .search-case-btn {
        height: 20px;
        min-width: 22px;
        padding: 0 4px;
        font-size: 11px;
        font-weight: 600;
        border-radius: 4px;
    }

    ${k} .search-btn:hover:not(:disabled) {
        background: var(--find-hover, var(--rowHover));
        color: var(--find-fg, var(--textPrimary));
    }

    ${k} .search-btn:disabled {
        opacity: 0.35;
        cursor: default;
    }

    ${k} .search-btn.active {
        border-color: var(--find-accent, var(--linkColor));
        background: var(--find-accent-bg, transparent);
        color: var(--find-accent, var(--linkColor));
    }
`);
