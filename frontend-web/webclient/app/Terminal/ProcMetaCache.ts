export const TERMINAL_PROC_META_STORAGE_KEY = "ucloud.terminal.procMeta.v1";
export const TERMINAL_PROC_META_TTL_MS = 24 * 60 * 60 * 1000;

export interface CachedTerminalProcMeta {
    command: string;
    cwd: string;
    updatedAt: number;
}

type TerminalProcMetaStore = Record<string, CachedTerminalProcMeta>;

function storageKey(username: string): string {
    return `${TERMINAL_PROC_META_STORAGE_KEY}:${username}`;
}

function parseEntry(value: unknown): CachedTerminalProcMeta | null {
    if (!value || typeof value !== "object") return null;
    const entry = value as Record<string, unknown>;
    if (typeof entry.command !== "string" || typeof entry.cwd !== "string" || typeof entry.updatedAt !== "number") {
        return null;
    }
    return {
        command: entry.command,
        cwd: entry.cwd,
        updatedAt: entry.updatedAt,
    };
}

function writeStore(username: string, store: TerminalProcMetaStore): void {
    if (typeof window === "undefined") return;
    try {
        const key = storageKey(username);
        if (Object.keys(store).length === 0) {
            window.localStorage.removeItem(key);
        } else {
            window.localStorage.setItem(key, JSON.stringify(store));
        }
    } catch {
    }
}

function readStore(username: string): TerminalProcMetaStore {
    if (typeof window === "undefined") return {};
    try {
        const raw = window.localStorage.getItem(storageKey(username));
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") return {};

        const now = Date.now();
        const store: TerminalProcMetaStore = {};
        let pruned = false;
        for (const [paneId, value] of Object.entries(parsed)) {
            const entry = parseEntry(value);
            if (!entry || now - entry.updatedAt > TERMINAL_PROC_META_TTL_MS) {
                pruned = true;
                continue;
            }
            store[paneId] = entry;
        }
        if (pruned) writeStore(username, store);
        return store;
    } catch {
        return {};
    }
}

export function readTerminalProcMetaCache(username: string | undefined): TerminalProcMetaStore {
    if (!username) return {};
    return readStore(username);
}

export function updateTerminalProcMetaCache(
    username: string | undefined,
    paneId: string,
    command: string,
    cwd: string,
): void {
    if (!username || !paneId) return;
    const store = readStore(username);
    const nextCommand = command.trim();
    const nextCwd = cwd.trim();
    if (!nextCommand && !nextCwd) {
        delete store[paneId];
    } else {
        store[paneId] = {
            command: nextCommand,
            cwd: nextCwd,
            updatedAt: Date.now(),
        };
    }
    writeStore(username, store);
}

export function removeTerminalProcMetaCache(username: string | undefined, paneId: string): void {
    if (!username || !paneId) return;
    const store = readStore(username);
    if (!(paneId in store)) return;
    delete store[paneId];
    writeStore(username, store);
}
