import * as ProjectRedux from "@/Project/ReduxState";
import {initTerminalState, TerminalState} from "@/Terminal/State";
import {HookStore} from "./Utilities/ReduxHooks";

/**
 * Global state created via useGlobal() similar to ReduxObject
 */
export interface LegacyReduxObject {
    hookStore: HookStore;
    project: ProjectRedux.State;
    terminal: TerminalState;
}

declare global {
    export type ReduxObject =
        LegacyReduxObject;
}

export function initObject(): ReduxObject {
    return {
        hookStore: {},
        project: ProjectRedux.initialState,
        terminal: initTerminalState(),
    };
}
