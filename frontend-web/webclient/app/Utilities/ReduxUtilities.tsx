import {useEffect} from "react";
import {combineReducers} from "redux";
import {initObject} from "@/DefaultObjects";
import * as ProjectRedux from "@/Project/ReduxState";
import {terminalReducer} from "@/Terminal/State";
import {hookStoreReducer} from "@/Utilities/ReduxHooks";
import {EnhancedStore, PayloadAction, ReducersMapObject, configureStore} from "@reduxjs/toolkit";
import {noopCall} from "@/Authentication/DataHook";
import {brandingReducer} from "@/Applications/Branding/AutomaticBranding";
import {avatarStore} from "@/UserSettings/Redux";
import {statusStore} from "@/Navigation/Redux";
import {sidebarStore} from "@/Applications/Redux/Reducer";
import {ExternalStoreBase} from "./ExternalStore";

export const CONTEXT_SWITCH = "CONTEXT_SWITCH";
export const USER_LOGIN = "USER_LOGIN";
export const USER_LOGOUT = "USER_LOGOUT";
export type UserActionType = typeof USER_LOGIN | typeof USER_LOGOUT | typeof CONTEXT_SWITCH

const stores = [avatarStore, statusStore, sidebarStore];

function confStore(
    initialObject: ReduxObject,
    reducers: ReducersMapObject<ReduxObject, PayloadAction>,
): EnhancedStore<ReduxObject, PayloadAction> {
    const combinedReducers = combineReducers(reducers);
    const rootReducer = (state: ReduxObject | undefined, action: PayloadAction) => {
        if ([USER_LOGIN, USER_LOGOUT, CONTEXT_SWITCH].some(it => it === action.type)) {
            stores.forEach(s => s.reset());
            state = initObject();
        }
        return combinedReducers(state, action);
    };
    return configureStore({
        reducer: rootReducer,
        preloadedState: initialObject
    });
}

export const store = confStore(initObject(), {
    hookStore: hookStoreReducer,
    terminal: terminalReducer,
    branding: brandingReducer,
    project: ProjectRedux.reducer,
});

export const refreshFunctionCache = new class extends ExternalStoreBase {
    private refresh: (() => void) | undefined = undefined;

    public getSnapshot(): () => void {
        return this.refresh ?? noopCall;
    }

    public setRefreshFunction(refreshFn: () => void): void {
        this.refresh = refreshFn;
        this.emitChange();
    }
}

export function useSetRefreshFunction(refreshFn: () => void): void {
    useEffect(() => {
        refreshFunctionCache.setRefreshFunction(refreshFn);
        return () => {
            refreshFunctionCache.setRefreshFunction(noopCall);
        };
    }, [refreshFn]);
}

export function useRefresh(): () => void {
    return refreshFunctionCache.getSnapshot();
}
