package containers

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"sync"
	"time"

	core "k8s.io/api/core/v1"
	"ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/shared"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

var integratedTerminalDimensions = shared.SchedulerDimensions{
	CpuMillis:     1000,
	MemoryInBytes: 1000 * 1000 * 1000 * 2,
	Resources:     map[string]int{},
}

const itermInactivityDuration = 30 * time.Minute
const itermMaxUnattendedBusyDuration = 4 * time.Hour
const itermLeaseRefreshMinInterval = 10 * time.Second
const itermCommandDoneActivityMinInterval = 30 * time.Second
const itermGracePeriodSeconds int64 = 10

type itermActivityTracker struct {
	LastUserInteraction     time.Time
	LastLeaseRefresh        time.Time
	LastCommandDoneActivity time.Time
}

var itermActivityMu sync.Mutex
var itermActivityByUser = map[string]*itermActivityTracker{}

var integratedTerminalImage = ""

const integratedTerminalAppName = shared.IntegratedTerminalAppName

func initIntegratedTerminal() {
	shared.RegisterJobDimensionMapper(integratedTerminalAppName, func(job *orc.Job) shared.SchedulerDimensions {
		return integratedTerminalDimensions
	})

	if ServiceConfig.Compute.IntegratedTerminal.Image.Present {
		integratedTerminalImage = ServiceConfig.Compute.IntegratedTerminal.Image.Value
	} else {
		group, err := orc.AppsFindGroupByApplication.Invoke(orc.AppCatalogFindGroupByApplicationRequest{
			AppName: "terminal-ubuntu",
		})
		if err == nil {
			apps := group.Status.Applications
			if len(apps) > 0 {
				integratedTerminalImage = apps[len(apps)-1].Invocation.Tool.Tool.Value.Description.Image
			}
		}
	}

	if integratedTerminalImage == "" {
		log.Info("Failed to find expected integrated terminal app image")
		integratedTerminalImage = "ubuntu:24.04"
	}

	if ServiceConfig.Compute.IntegratedTerminal.Enabled {
		IApps[integratedTerminalAppName] = ContainerIAppHandler{
			Flags:                           controller.IntegratedAppInternal,
			RetrieveDefaultConfiguration:    integratedSandboxRetrieveDefaultConfiguration,
			ShouldRun:                       itermShouldRun,
			SupportsLiveUpdate:              itermSupportsLiveUpdate,
			UpdateConfigurationLive:         itermUpdateConfigurationLive,
			BeforeMonitor:                   itermBeforeMonitor,
			MutateJobNonPersistent:          itermMutateJobNonPersistent,
			MutateJobSpecBeforeRegistration: itermMutateJobBeforeRegistration,
			MutatePod:                       itermMutatePod,
			ValidateConfiguration:           integratedSandboxValidateConfiguration,
		}
	}
}

func itermMutateJobBeforeRegistration(owner orc.ResourceOwner, spec *orc.JobSpecification) *util.HttpError {
	return integratedSandboxMutateJobBeforeRegistration("Integrated terminal", spec)
}

func itermMutatePod(job *orc.Job, configuration json.RawMessage, pod *core.Pod) *util.HttpError {
	err := integratedSandboxMutatePod(integratedTerminalDimensions, integratedTerminalImage, pod)
	if err != nil {
		return err
	}
	pod.Spec.TerminationGracePeriodSeconds = util.Pointer(itermGracePeriodSeconds)
	return nil
}

func containersOnTerminalActivity(job *orc.Job, kind controller.TerminalActivityKind) {
	if job == nil {
		return
	}
	iapp := controller.IAppRetrieveByJobId(job.Id)
	if !iapp.Present || iapp.Value.AppName != integratedTerminalAppName {
		return
	}

	owner := iapp.Value.Owner
	now := time.Now()
	shouldRefreshLease := false
	shouldRecordCommandDone := false

	itermActivityMu.Lock()
	tracker, exists := itermActivityByUser[owner.CreatedBy]
	if !exists {
		tracker = &itermActivityTracker{
			LastUserInteraction: now,
		}
		itermActivityByUser[owner.CreatedBy] = tracker
	}

	switch kind {
	case controller.TerminalActivityInput:
		tracker.LastUserInteraction = now
		if now.Sub(tracker.LastLeaseRefresh) >= itermLeaseRefreshMinInterval {
			tracker.LastLeaseRefresh = now
			shouldRefreshLease = true
		}

	case controller.TerminalActivityOutput, controller.TerminalActivityBusy:
		withinCap := now.Sub(tracker.LastUserInteraction) < itermMaxUnattendedBusyDuration
		if withinCap && now.Sub(tracker.LastLeaseRefresh) >= itermLeaseRefreshMinInterval {
			tracker.LastLeaseRefresh = now
			shouldRefreshLease = true
		}

	case controller.TerminalActivityCommandDone:
		if now.Sub(tracker.LastCommandDoneActivity) >= itermCommandDoneActivityMinInterval {
			tracker.LastCommandDoneActivity = now
			shouldRecordCommandDone = true
		}
	}
	itermActivityMu.Unlock()

	if shouldRefreshLease {
		_ = shared.TerminalLease(owner, itermInactivityDuration)
	}

	if shouldRecordCommandDone {
		var config integratedSandboxConfig
		unmarshalErr := json.Unmarshal(iapp.Value.Configuration, &config)
		if unmarshalErr == nil {
			resolution := folderMounterResolveDesiredMounts(job.Owner, config.Folders)
			actor := rpc.Actor{Username: job.Owner.CreatedBy}
			for _, mount := range resolution.Mounts {
				if mount.ReadOnly {
					continue
				}
				filesystem.ActivityRecord(actor, filesystem.ActivityEvent{
					Kind:      filesystem.ActivityMount,
					Operation: filesystem.ActivityOperationMount,
					Targets:   []filesystem.ActivityTarget{{UCloudPath: mount.UCloudPath}},
					ReadOnly:  false,
					JobId:     util.OptValue(job.Id),
				})
			}
		}
	}
}

func itermMutateJobNonPersistent(job *orc.Job, configuration json.RawMessage) {
	integratedSandboxMutateJobNonPersistent(job, configuration, false)
}

func itermSupportsLiveUpdate(job *orc.Job, pod *core.Pod) bool {
	return pod != nil && pod.Annotations[FolderMounterAnnotationMountId] != ""
}

func itermUpdateConfigurationLive(job *orc.Job, etag string, configuration json.RawMessage, pod *core.Pod) *util.HttpError {
	return folderMounterReconcilePod(job, etag, configuration, pod)
}

func itermPrepareDynamicMounts(
	job *orc.Job,
	configuration json.RawMessage,
	podName string,
	nodeName string,
	pod *core.Pod,
	userContainer *core.Container,
) (string, []folderMounterResolvedMount, *util.HttpError) {
	var config integratedSandboxConfig
	unmarshalErr := json.Unmarshal(configuration, &config)
	if unmarshalErr != nil {
		return "", nil, util.HttpErrorFromErr(unmarshalErr)
	}

	for _, folder := range config.Folders {
		if filesystem.UCloudPathIsSensitive(folder) {
			return "", nil, util.UserHttpError("Folder shells are not supported for sensitive projects.")
		}
	}

	resolution := folderMounterResolveDesiredMounts(job.Owner, config.Folders)
	mountId := fmt.Sprintf("%s-%s", podName, util.RandomToken(8))
	specs := folderMounterSpecsFromResolved(resolution.Mounts)

	_, syncErr := folderMounterSync(nodeName, mountId, specs)
	if syncErr != nil {
		return "", nil, syncErr
	}

	hostPathType := core.HostPathDirectoryOrCreate
	hostToContainer := core.MountPropagationHostToContainer
	volumeName := "ucloud-folder-mounts"
	pod.Spec.Volumes = append(pod.Spec.Volumes, core.Volume{
		Name: volumeName,
		VolumeSource: core.VolumeSource{
			HostPath: &core.HostPathVolumeSource{
				Path: filepath.Join(folderMounterBaseDir(), mountId),
				Type: &hostPathType,
			},
		},
	})
	userContainer.VolumeMounts = append(userContainer.VolumeMounts, core.VolumeMount{
		Name:             volumeName,
		MountPath:        FolderShellMountRoot,
		ReadOnly:         true,
		MountPropagation: &hostToContainer,
	})

	driveIds := make([]string, 0, len(resolution.MountedDrivesRo))
	for driveId := range resolution.MountedDrivesRo {
		driveIds = append(driveIds, driveId)
	}
	slices.Sort(driveIds)
	driveRo := make([]bool, len(driveIds))
	for i, driveId := range driveIds {
		driveRo[i] = resolution.MountedDrivesRo[driveId]
	}

	driveIdsBytes, _ := json.Marshal(driveIds)
	driveRoBytes, _ := json.Marshal(driveRo)
	pod.Annotations[FolderMounterAnnotationMountId] = mountId
	pod.Annotations[shared.AnnotationMountedDriveIds] = string(driveIdsBytes)
	pod.Annotations[shared.AnnotationMountedDriveAsReadOnly] = string(driveRoBytes)

	return mountId, resolution.Mounts, nil
}

func itermBeforeMonitor(pods []*core.Pod, jobs map[string]*orc.Job, allActiveIApps map[string]controller.IAppRunningConfiguration) {
	for _, pod := range pods {
		if pod.DeletionTimestamp != nil || pod.Status.Phase != core.PodRunning || pod.Spec.NodeName == "" {
			continue
		}
		if pod.Annotations[IAppAnnotationName] != integratedTerminalAppName {
			continue
		}
		if pod.Annotations[FolderMounterAnnotationMountId] == "" {
			continue
		}

		idAndRank, ok := podNameToIdAndRank(pod.Name)
		if !ok {
			continue
		}
		job, jobOk := jobs[idAndRank.First]
		iappConfig, iappOk := allActiveIApps[idAndRank.First]
		if !jobOk || !iappOk {
			continue
		}

		var config integratedSandboxConfig
		unmarshalErr := json.Unmarshal(iappConfig.Configuration, &config)
		if unmarshalErr != nil {
			continue
		}

		resolution := folderMounterResolveDesiredMounts(job.Owner, config.Folders)
		hasInvalid := len(resolution.InvalidFolders) > 0
		etagMismatch := pod.Annotations[IAppAnnotationEtag] != iappConfig.ETag
		annotationsMismatch := !folderMounterAnnotationsMatchDrives(pod, resolution.MountedDrivesRo)
		if !hasInvalid && !etagMismatch && !annotationsMismatch {
			continue
		}

		folderMounterPodMutex.Lock()
		alreadyReconciling := folderMounterReconcilingPod[pod.Name]
		if !alreadyReconciling {
			folderMounterReconcilingPod[pod.Name] = true
		}
		folderMounterPodMutex.Unlock()
		if alreadyReconciling {
			continue
		}

		podCopy := pod.DeepCopy()
		jobCopy := *job
		iappCopy := iappConfig
		validFolders := make([]string, 0, len(resolution.Mounts))
		for _, mount := range resolution.Mounts {
			validFolders = append(validFolders, mount.UCloudPath)
		}

		go func() {
			defer func() {
				folderMounterPodMutex.Lock()
				delete(folderMounterReconcilingPod, podCopy.Name)
				folderMounterPodMutex.Unlock()
			}()

			if hasInvalid {
				_, setErr := shared.TerminalSetFolders(iappCopy.Owner, util.OptValue(iappCopy.ETag), validFolders)
				if setErr != nil {
					log.Warn("Failed to prune inaccessible folder shell mounts for job %s: %v", jobCopy.Id, setErr)
				}
				return
			}

			reconcileErr := folderMounterReconcilePod(&jobCopy, iappCopy.ETag, iappCopy.Configuration, podCopy)
			if reconcileErr != nil {
				log.Warn("Failed to reconcile live folder shell mounts for job %s: %v", jobCopy.Id, reconcileErr)
			}
		}()
	}
}

func itermShouldRun(job *orc.Job, configuration json.RawMessage) bool {
	var config integratedSandboxConfig
	err := json.Unmarshal(configuration, &config)
	if err != nil {
		return false
	}

	leaseOwner := integratedSandboxLeaseOwner(job)
	until := shared.TerminalLeaseUntil(leaseOwner)
	if !until.Present {
		if job.Status.State != orc.JobStateRunning {
			return false
		}
		_ = shared.TerminalLease(leaseOwner, itermInactivityDuration)
		until = shared.TerminalLeaseUntil(leaseOwner)
		if !until.Present {
			return false
		}
	}

	if until.Present && time.Now().After(until.Value) {
		return false
	}

	existingPod, podExists := shared.JobPods.Retrieve(idAndRankToPodName(job.Id, 0))
	if podExists && existingPod.DeletionTimestamp == nil && existingPod.Annotations[FolderMounterAnnotationMountId] != "" {
		return true
	}

	if len(config.Folders) == 0 {
		return true
	}

	for _, folder := range config.Folders {
		if filesystem.UCloudPathIsSensitive(folder) {
			return false
		}

		driveId, ok := filesystem.DriveIdFromUCloudPath(folder)
		if !ok {
			return false
		}

		drive, ok := controller.DriveRetrieve(driveId)
		if !ok {
			return false
		}

		storageLocked := controller.ResourceIsLocked(drive.Resource, drive.Specification.Product)
		if storageLocked {
			return false
		}

		canUse := controller.DriveCanUse(job.Owner, driveId, false) || controller.DriveCanUse(job.Owner, driveId, true)
		if !canUse {
			return false
		}
	}

	return true
}
