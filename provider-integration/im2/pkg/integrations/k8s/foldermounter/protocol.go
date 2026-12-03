package foldermounter

const (
	FolderMounterStorageRoot         = "/mnt/storage"
	FolderMounterStorageReadOnlyRoot = "/mnt/storage-ro"
	FolderMounterMountsRoot          = "/mnt/folder-mounts"
	FolderMounterContainerMountRoot  = "/mnt/ucloud"
	FolderMounterStageRoot           = "/run/ucloud-folder-mounter-stage"
	FolderMounterCgroupRoot          = "/host/sys/fs/cgroup"
	FolderMounterReadyFile           = "/tmp/folder-mounter-ready"
	FolderMounterStateDirName        = ".state"
	FolderMounterLockFileName        = ".ucloud-mounter.lock"

	FolderMounterOpSync    = "sync"
	FolderMounterOpCleanup = "cleanup"
	FolderMounterOpGc      = "gc"

	FolderMounterBusyReject = "reject"
	FolderMounterBusyEvict  = "evict"
	FolderMounterBusyDetach = "detach"
)

type FolderMounterMountSpec struct {
	Name               string `json:"name"`
	AllowedRootSubPath string `json:"allowedRootSubPath"`
	SubPath            string `json:"subPath"`
	ReadOnly           bool   `json:"readOnly"`
}

type FolderMounterBusyProcess struct {
	Pid     int    `json:"pid"`
	Command string `json:"command"`
	Usage   string `json:"usage"`
	IsPid1  bool   `json:"isPid1,omitempty"`
}

type FolderMounterBusyMount struct {
	Name      string                     `json:"name"`
	Processes []FolderMounterBusyProcess `json:"processes,omitempty"`
}

type FolderMounterRequest struct {
	Op             string                   `json:"op"`
	MountId        string                   `json:"mountId,omitempty"`
	PodUid         string                   `json:"podUid,omitempty"`
	ContainerId    string                   `json:"containerId,omitempty"`
	BusyMode       string                   `json:"busyMode,omitempty"`
	Mounts         []FolderMounterMountSpec `json:"mounts,omitempty"`
	ActiveMountIds []string                 `json:"activeMountIds,omitempty"`
	MinAgeSeconds  int64                    `json:"minAgeSeconds,omitempty"`
}

type FolderMounterResponse struct {
	Ok              bool                     `json:"ok"`
	Error           string                   `json:"error,omitempty"`
	Busy            bool                     `json:"busy,omitempty"`
	RequiresPodKill bool                     `json:"requiresPodKill,omitempty"`
	BusyMounts      []FolderMounterBusyMount `json:"busyMounts,omitempty"`
	EvictedCount    int                      `json:"evictedCount,omitempty"`
	Mounted         []string                 `json:"mounted,omitempty"`
	Removed         []string                 `json:"removed,omitempty"`
	CleanedMountIds []string                 `json:"cleanedMountIds,omitempty"`
}
