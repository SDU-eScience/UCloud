import {deepCopy} from "@/Utilities/CollectionUtilities";
import {ApplicationSummaryWithFavorite} from "@/Applications/AppStoreApi";
import * as React from "react";
import {Application} from "@/Applications/AppStoreApi";
import {getUserThemePreference} from "@/UtilityFunctions";
import {ExternalStoreBase} from "@/Utilities/ExternalStore";

export const sidebarStore = new class extends ExternalStoreBase {
    favorites: ApplicationSummaryWithFavorite[] = [];
    theme: "light" | "dark" = getThemeOrDefaultValue();

    reset() {
        this.favorites = [];
        this.theme = getThemeOrDefaultValue();
    }

    setAppFavorites(favorites: Application[]) {
        this.favorites = favorites;
        this.emitChange();
    }

    toggleAppFavorite(app: Application, favorite: boolean) {
        const copy = deepCopy({favorites: this.favorites});
        if (favorite) {
            copy.favorites.push(app);
            copy.favorites.sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
        } else {
            copy.favorites = this.favorites.filter(it => it.metadata.name !== app.metadata.name || it.metadata.version !== app.metadata.version);
        }
        this.favorites = copy.favorites;
        this.emitChange();
    }

    toggleThemeRedux(theme: "light" | "dark") {
        this.theme = theme;
        this.emitChange();
    }
}

export function useTheme(): "light" | "dark" {
    const theme = React.useSyncExternalStore(s => sidebarStore.subscribe(s), () => sidebarStore.theme);
    return theme;
}

export function useSidebarAppFavorites(): ApplicationSummaryWithFavorite[] {
    const favorites = React.useSyncExternalStore(s => sidebarStore.subscribe(s), () => sidebarStore.favorites);
    return favorites;
}


function getThemeOrDefaultValue(): "light" | "dark" {
    return (window.localStorage.getItem("theme") ?? getUserThemePreference()) as "light" | "dark"
}
