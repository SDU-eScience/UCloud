import {useEffect} from "react";
import {combineReducers} from "redux";

import {initObject} from "@/DefaultObjects";
import * as ProjectRedux from "@/Project/ReduxState";
import {terminalReducer} from "@/Terminal/State";
import {hookStoreReducer} from "@/Utilities/ReduxHooks";
import {sidebarReducer} from "@/Applications/Redux/Reducer";
import {EnhancedStore, PayloadAction, ReducersMapObject, configureStore} from "@reduxjs/toolkit";
import {noopCall} from "@/Authentication/DataHook";
import {brandingReducer} from "@/Applications/Branding/AutomaticBranding";

export const CONTEXT_SWITCH = "CONTEXT_SWITCH";
export const USER_LOGIN = "USER_LOGIN";
export const USER_LOGOUT = "USER_LOGOUT";
export type UserActionType = typeof USER_LOGIN | typeof USER_LOGOUT | typeof CONTEXT_SWITCH


function confStore(
    initialObject: ReduxObject,
    reducers: ReducersMapObject<ReduxObject, PayloadAction>,
): EnhancedStore<ReduxObject, PayloadAction> {
    const combinedReducers = combineReducers(reducers);
    const rootReducer = (state: ReduxObject | undefined, action: PayloadAction) => {
        if ([USER_LOGIN, USER_LOGOUT, CONTEXT_SWITCH].some(it => it === action.type)) {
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
    sidebar: sidebarReducer,
    terminal: terminalReducer,
    branding: brandingReducer,
    project: ProjectRedux.reducer,
});

export class ExternalStoreBase {
    private subscribers: (() => void)[] = [];

    public subscribe(subscription: () => void) {
        this.subscribers = [...this.subscribers, subscription];
        return () => {
            this.subscribers = this.subscribers.filter(s => s !== subscription);
        }
    }

    public emitChange(): void {
        for (const sub of this.subscribers) {
            sub();
        }
    }
}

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
