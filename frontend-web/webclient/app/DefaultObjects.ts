import {DashboardStateProps} from "@/Dashboard";
import * as ProjectRedux from "@/Project/ReduxState";
import {initTerminalState, TerminalState} from "@/Terminal/State";
import {HookStore} from "./Utilities/ReduxHooks";
import {BrandingResponse} from "./UCloud/BrandingApi";
import {initBranding} from "./Applications/Branding/AutomaticBranding";

/**
 * Global state created via useGlobal() similar to ReduxObject
 */
export interface LegacyReduxObject {
    hookStore: HookStore;
    project: ProjectRedux.State;
    terminal: TerminalState;
    branding: BrandingResponse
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
        branding: initBranding(),
    };
}
