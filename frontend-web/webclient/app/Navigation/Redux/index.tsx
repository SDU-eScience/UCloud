import {SidebarTabId} from "@/ui-components/SidebarComponents";
import {PRODUCT_NAME} from "../../../site.config.json";
import {useEffect} from "react";
import {ExternalStoreBase} from "@/Utilities/ExternalStore";

export function usePage(title: string, tab: SidebarTabId): void {
    useEffect(() => {
        statusStore.updatePageTitle(title);
        statusStore.setActivePage(tab);
        return () => {
            statusStore.updatePageTitle("");
            statusStore.setActivePage(SidebarTabId.NONE);
        };
    }, [title]);
}

export function useLoading(loading: boolean): void {
    useEffect(() => {
        statusStore.setStatusLoading(loading);
    }, [loading]);
}

export const statusStore = new class extends ExternalStoreBase {
    loading: boolean = false;
    tab: SidebarTabId = SidebarTabId.NONE;

    reset() {
        this.loading = false;
        this.tab = SidebarTabId.NONE;
    }

    updatePageTitle(title: string) {
        document.title = `${PRODUCT_NAME} | ${title}`;
    }

    setStatusLoading(loading: boolean) {
        this.loading = loading;
        this.emitChange();
    }

    setActivePage(tab: SidebarTabId) {
        this.tab = tab;
        this.emitChange();
    }
}
