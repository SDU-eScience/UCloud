import {DashboardStateProps} from "@/Dashboard";
import * as ProjectRedux from "@/Project/ReduxState";
import {initTerminalState, TerminalState} from "@/Terminal/State";
import {SidebarStateProps} from "./Applications/Redux/Reducer";
import {getUserThemePreference} from "./UtilityFunctions";
import {defaultAvatar} from "./AvataaarLib";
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
    sidebar: SidebarStateProps;
}

declare global {
    export type ReduxObject =
        LegacyReduxObject;
}

export function initDashboard(): DashboardStateProps {
    return {
        loading: false,
    }
}

export function initObject(): ReduxObject {
    return {
        hookStore: {},
        project: ProjectRedux.initialState,
        terminal: initTerminalState(),
        branding: initBranding(),
        sidebar: {favorites: [], theme: getThemeOrDefaultValue()}
    };
}

function getThemeOrDefaultValue(): "light" | "dark" {
    return (window.localStorage.getItem("theme") ?? getUserThemePreference()) as "light" | "dark"
}

export type AvatarReduxObject = typeof defaultAvatar & {error?: string};
export function initAvatar(): AvatarReduxObject {
    return {...defaultAvatar, error: undefined};
}
