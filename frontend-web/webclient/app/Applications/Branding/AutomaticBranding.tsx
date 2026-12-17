import {callAPI} from "@/Authentication/DataHook";
import {brandingApi, BrandingLoginPageType, BrandingResponse} from "@/UCloud/BrandingApi";
import {ExternalStoreBase} from "@/Utilities/ExternalStore";
import {useSyncExternalStore} from "react";

const brandingStore = new class extends ExternalStoreBase {
    branding: BrandingResponse = {
        deploymentName: "",
        loginPage: {
            primaryLogoUrl: "",
            secondaryLogoUrls: [],
            type: BrandingLoginPageType.DEIC
        }
    };

    constructor() {
        super();
        setInterval(() => {
            this.fetchBranding();
        }, 1000 * 60 * 60);
        this.fetchBranding();
    }

    async fetchBranding() {
        this.setBranding(await callAPI(brandingApi.retrieve()));
    }

    setBranding(branding: BrandingResponse) {
        this.branding = branding;
        this.emitChange();
    }
};

export function useBranding(): BrandingResponse {
    return useSyncExternalStore(s => brandingStore.subscribe(s), () => brandingStore.branding);
}
