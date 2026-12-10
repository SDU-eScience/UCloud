import {Client} from "@/Authentication/HttpClientInstance";
import {findAvatarQuery, saveAvatarQuery} from "@/Utilities/AvatarUtilities";
import {errorMessageOrDefault} from "@/UtilityFunctions";
import {AvatarType, defaultAvatar} from "@/AvataaarLib";
import {sendFailureNotification, sendSuccessNotification} from "@/Notifications";
import {useSyncExternalStore} from "react";
import {ExternalStoreBase} from "@/Utilities/ExternalStore";

export async function saveAvatar(avatar: AvatarType): Promise<void> {
    try {
        await Client.post(saveAvatarQuery, avatar, undefined);
        avatarStore.setAvatar(avatar);
        sendSuccessNotification("Avatar updated");
    } catch (e) {
        sendFailureNotification(errorMessageOrDefault(e, "An error occurred saving the avatar"));
    }
}

export const avatarStore = new class extends ExternalStoreBase {
    private avatar: AvatarType;

    reset() {
        this.avatar = defaultAvatar;
    }

    getAvatar() {
        return this.avatar;
    }

    async fetchAvatar() {
        try {
            this.setAvatar((await Client.get<AvatarType>(findAvatarQuery, undefined)).response);
        } catch (e) {
            sendFailureNotification(`Fetching avatar: ${errorMessageOrDefault(e, "An error occurred fetching your avatar.")}`);
        }
    }

    setAvatar(avatar: AvatarType) {
        this.avatar = avatar;
        this.emitChange();
    }
}

export function useUserAvatar(): AvatarType {
    const avatar = useSyncExternalStore(s => avatarStore.subscribe(s), () => avatarStore.getAvatar());
    return avatar;
}
