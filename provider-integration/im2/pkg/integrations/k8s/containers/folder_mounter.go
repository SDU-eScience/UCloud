package containers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	core "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/tools/remotecommand"
	"ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/foldermounter"
	"ucloud.dk/pkg/integrations/k8s/shared"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

const (
	FolderMounterDaemonSetName          = "ucloud-folder-mounter"
	FolderMounterPodLabel               = "ucloud.dk/folder-mounter"
	FolderMounterAnnotationMountId      = "ucloud.dk/folder-mount-id"
	FolderMounterAnnotationBinarySha256 = "ucloud.dk/mounter-binary-sha256"
	FolderMounterAnnotationSpecVersion  = "ucloud.dk/mounter-spec-version"
	FolderMounterSpecVersion            = "4"
	FolderMounterContainerName          = "mounter"
	FolderShellMountRoot                = foldermounter.FolderMounterContainerMountRoot

	folderMounterReconcileInterval = 5 * time.Minute
	folderMounterGcInterval        = 2 * time.Minute
	folderMounterExecTimeout       = 30 * time.Second
)

type folderMounterResolvedMount struct {
	Name               string
	AllowedRootSubPath string
	SubPath            string
	ReadOnly           bool
	UCloudPath         string
	DriveId            string
	ContainerPath      string
}

type folderMounterResolution struct {
	Mounts          []folderMounterResolvedMount
	InvalidFolders  []string
	MountedDrivesRo map[string]bool
}

type folderMounterResolveInput struct {
	Path           string
	RequestedRo    bool
	PreferredMount string
}

type folderMounterTrackedMount struct {
	UCloudPath string
	ReadOnly   bool
}

var folderMounterPodMutex sync.Mutex
var folderMounterAppliedByMountId = map[string]map[string]folderMounterTrackedMount{}
var folderMounterReconcilingPod = map[string]bool{}
var folderMounterPodKillRequiredByJob = map[string]bool{}
var folderMounterJobOpMutex sync.Mutex

func FolderMounterStart() {
	if ServiceConfig.Compute.TaskNamespace == "" || ServiceConfig.FileSystem.ClaimName == "" {
		return
	}

	err := folderMounterEnsureDaemonSet()
	if err != nil {
		log.Warn("Failed to ensure folder-mounter DaemonSet: %v", err)
	}

	go func() {
		reconcileTicker := time.NewTicker(folderMounterReconcileInterval)
		gcTicker := time.NewTicker(folderMounterGcInterval)
		defer reconcileTicker.Stop()
		defer gcTicker.Stop()

		for util.IsAlive {
			select {
			case <-reconcileTicker.C:
				reconcileErr := folderMounterEnsureDaemonSet()
				if reconcileErr != nil {
					log.Warn("Failed to reconcile folder-mounter DaemonSet: %v", reconcileErr)
				}
			case <-gcTicker.C:
				folderMounterRunGc()
			}
		}
	}()
}

func folderMounterBaseDir() string {
	baseDir := strings.TrimSpace(ServiceConfig.Compute.FolderMountBaseDir)
	if baseDir == "" {
		return "/var/lib/ucloud/folder-mounts"
	}
	return filepath.Clean(baseDir)
}

func folderMounterBuildDaemonSet() *appsv1.DaemonSet {
	namespace := ServiceConfig.Compute.TaskNamespace
	baseDir := folderMounterBaseDir()
	hostPathType := core.HostPathDirectoryOrCreate
	cgroupHostPathType := core.HostPathDirectory
	bidirectional := core.MountPropagationBidirectional
	maxUnavailable := intstr.FromInt(0)
	maxSurge := intstr.FromInt(1)

	labels := map[string]string{
		"app.kubernetes.io/name": FolderMounterDaemonSetName,
		FolderMounterPodLabel:    "true",
	}

	podAnnotations := map[string]string{
		FolderMounterAnnotationBinarySha256: shared.ExecutableUcloudSha256,
		FolderMounterAnnotationSpecVersion:  FolderMounterSpecVersion,
	}

	var affinity *core.Affinity
	if !util.DevelopmentModeEnabled() {
		affinity = &core.Affinity{
			NodeAffinity: &core.NodeAffinity{
				RequiredDuringSchedulingIgnoredDuringExecution: &core.NodeSelector{
					NodeSelectorTerms: []core.NodeSelectorTerm{
						{
							MatchExpressions: []core.NodeSelectorRequirement{
								{
									Key:      "ucloud.dk/machine",
									Operator: core.NodeSelectorOpExists,
								},
							},
						},
					},
				},
			},
		}
	}

	return &appsv1.DaemonSet{
		ObjectMeta: meta.ObjectMeta{
			Name:      FolderMounterDaemonSetName,
			Namespace: namespace,
			Labels:    labels,
		},
		Spec: appsv1.DaemonSetSpec{
			Selector: &meta.LabelSelector{
				MatchLabels: map[string]string{
					FolderMounterPodLabel: "true",
				},
			},
			UpdateStrategy: appsv1.DaemonSetUpdateStrategy{
				Type: appsv1.RollingUpdateDaemonSetStrategyType,
				RollingUpdate: &appsv1.RollingUpdateDaemonSet{
					MaxUnavailable: &maxUnavailable,
					MaxSurge:       &maxSurge,
				},
			},
			Template: core.PodTemplateSpec{
				ObjectMeta: meta.ObjectMeta{
					Labels:      labels,
					Annotations: podAnnotations,
				},
				Spec: core.PodSpec{
					HostPID:                      true,
					AutomountServiceAccountToken: util.Pointer(false),
					EnableServiceLinks:           util.Pointer(false),
					Affinity:                     affinity,
					Volumes: []core.Volume{
						{
							Name: "ucloud-filesystem",
							VolumeSource: core.VolumeSource{
								PersistentVolumeClaim: &core.PersistentVolumeClaimVolumeSource{
									ClaimName: ServiceConfig.FileSystem.ClaimName,
								},
							},
						},
						{
							Name: "ucloud-opt",
							VolumeSource: core.VolumeSource{
								EmptyDir: &core.EmptyDirVolumeSource{},
							},
						},
						{
							Name: "folder-mounts",
							VolumeSource: core.VolumeSource{
								HostPath: &core.HostPathVolumeSource{
									Path: baseDir,
									Type: &hostPathType,
								},
							},
						},
						{
							Name: "host-cgroup",
							VolumeSource: core.VolumeSource{
								HostPath: &core.HostPathVolumeSource{
									Path: "/sys/fs/cgroup",
									Type: &cgroupHostPathType,
								},
							},
						},
					},
					InitContainers: []core.Container{
						{
							Name:            "ucloud-executables",
							Image:           "alpine:latest",
							ImagePullPolicy: core.PullIfNotPresent,
							Command: []string{
								"sh",
								"-c",
								"cp /mnt/exe/ucloud /opt/ucloud/ucloud && chmod 0755 /opt/ucloud/ucloud",
							},
							VolumeMounts: []core.VolumeMount{
								{
									Name:      "ucloud-opt",
									MountPath: "/opt/ucloud",
								},
								{
									Name:      "ucloud-filesystem",
									ReadOnly:  true,
									MountPath: "/mnt/exe",
									SubPath:   shared.ExecutablesDir,
								},
							},
						},
					},
					Containers: []core.Container{
						{
							Name:            FolderMounterContainerName,
							Image:           "alpine:latest",
							ImagePullPolicy: core.PullIfNotPresent,
							Command: []string{
								"/opt/ucloud/ucloud",
								"folder-mounter",
								"daemon",
							},
							SecurityContext: &core.SecurityContext{
								Privileged: util.BoolPointer(true),
								SELinuxOptions: &core.SELinuxOptions{
									Type: "spc_t",
								},
							},
							ReadinessProbe: &core.Probe{
								ProbeHandler: core.ProbeHandler{
									Exec: &core.ExecAction{
										Command: []string{
											"test",
											"-f",
											foldermounter.FolderMounterReadyFile,
										},
									},
								},
								InitialDelaySeconds: 1,
								PeriodSeconds:       5,
							},
							Resources: core.ResourceRequirements{
								Requests: core.ResourceList{
									core.ResourceCPU:    *resource.NewMilliQuantity(10, resource.DecimalSI),
									core.ResourceMemory: *resource.NewScaledQuantity(32, resource.Mega),
								},
								Limits: core.ResourceList{
									core.ResourceCPU:    *resource.NewMilliQuantity(200, resource.DecimalSI),
									core.ResourceMemory: *resource.NewScaledQuantity(128, resource.Mega),
								},
							},
							VolumeMounts: []core.VolumeMount{
								{
									Name:      "ucloud-opt",
									MountPath: "/opt/ucloud",
									ReadOnly:  true,
								},
								{
									Name:      "ucloud-filesystem",
									MountPath: foldermounter.FolderMounterStorageRoot,
									ReadOnly:  false,
								},
								{
									Name:      "ucloud-filesystem",
									MountPath: foldermounter.FolderMounterStorageReadOnlyRoot,
									ReadOnly:  true,
								},
								{
									Name:             "folder-mounts",
									MountPath:        foldermounter.FolderMounterMountsRoot,
									MountPropagation: &bidirectional,
								},
								{
									Name:      "host-cgroup",
									MountPath: foldermounter.FolderMounterCgroupRoot,
									ReadOnly:  false,
								},
							},
						},
					},
				},
			},
		},
	}
}

func folderMounterEnsureDaemonSet() error {
	desired := folderMounterBuildDaemonSet()
	namespace := desired.Namespace

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	daemonSets := K8sClient.AppsV1().DaemonSets(namespace)
	existing, err := daemonSets.Get(ctx, desired.Name, meta.GetOptions{})
	if k8serrors.IsNotFound(err) {
		_, createErr := daemonSets.Create(ctx, desired, meta.CreateOptions{})
		if createErr != nil {
			return createErr
		}
		log.Info("Created DaemonSet %s/%s (sha256=%s)", namespace, desired.Name, shared.ExecutableUcloudSha256)
		return nil
	}
	if err != nil {
		return err
	}

	existingSha := existing.Spec.Template.Annotations[FolderMounterAnnotationBinarySha256]
	existingSpecVer := existing.Spec.Template.Annotations[FolderMounterAnnotationSpecVersion]
	existingBaseDir := ""
	for _, vol := range existing.Spec.Template.Spec.Volumes {
		if vol.Name == "folder-mounts" && vol.HostPath != nil {
			existingBaseDir = vol.HostPath.Path
			break
		}
	}

	affinityMismatch := (existing.Spec.Template.Spec.Affinity == nil) != (desired.Spec.Template.Spec.Affinity == nil)
	needsUpdate := existingSha != shared.ExecutableUcloudSha256 ||
		existingSpecVer != FolderMounterSpecVersion ||
		existingBaseDir != folderMounterBaseDir() ||
		affinityMismatch

	if !needsUpdate {
		return nil
	}

	desired.ResourceVersion = existing.ResourceVersion
	_, updateErr := daemonSets.Update(ctx, desired, meta.UpdateOptions{})
	if updateErr != nil {
		return updateErr
	}
	log.Info("Updated DaemonSet %s/%s (sha256=%s)", namespace, desired.Name, shared.ExecutableUcloudSha256)
	return nil
}

func folderMounterPodIsReady(pod *core.Pod) bool {
	if pod == nil || pod.DeletionTimestamp != nil || pod.Status.Phase != core.PodRunning {
		return false
	}
	for _, status := range pod.Status.ContainerStatuses {
		if status.Name == FolderMounterContainerName && status.Ready {
			return true
		}
	}
	return false
}

func folderMounterFindReadyPodOnNode(nodeName string) (*core.Pod, bool) {
	if nodeName == "" {
		return nil, false
	}

	var fallback *core.Pod
	pods := shared.BatchBackgroundPods.List()
	for _, pod := range pods {
		if pod.Labels[FolderMounterPodLabel] != "true" {
			continue
		}
		if pod.Spec.NodeName != nodeName {
			continue
		}
		if !folderMounterPodIsReady(pod) {
			continue
		}
		if pod.Annotations[FolderMounterAnnotationBinarySha256] == shared.ExecutableUcloudSha256 {
			return pod, true
		}
		if fallback == nil {
			fallback = pod
		}
	}

	if fallback != nil {
		return fallback, true
	}
	return nil, false
}

func FolderMounterIsAvailableOnNode(nodeName string) bool {
	_, ok := folderMounterFindReadyPodOnNode(nodeName)
	return ok
}

func folderMounterExec(pod *core.Pod, request foldermounter.FolderMounterRequest) (foldermounter.FolderMounterResponse, *util.HttpError) {
	payload, err := json.Marshal(request)
	if err != nil {
		return foldermounter.FolderMounterResponse{}, util.ServerHttpError("marshal mounter request: %v", err)
	}
	payload = append(payload, '\n')

	execRequest := K8sClient.CoreV1().RESTClient().
		Post().
		Resource("pods").
		Name(pod.Name).
		Namespace(pod.Namespace).
		SubResource("exec").
		VersionedParams(&core.PodExecOptions{
			Stdin:     true,
			Stdout:    true,
			Stderr:    true,
			TTY:       false,
			Container: FolderMounterContainerName,
			Command:   []string{"/opt/ucloud/ucloud", "folder-mounter", "apply"},
		}, ExecCodec)

	executor, execErr := remotecommand.NewSPDYExecutor(K8sConfig, "POST", execRequest.URL())
	if execErr != nil {
		return foldermounter.FolderMounterResponse{}, util.ServerHttpError("create mounter executor: %v", execErr)
	}

	ctx, cancel := context.WithTimeout(context.Background(), folderMounterExecTimeout)
	defer cancel()

	var stdout bytes.Buffer
	var stderr bytes.Buffer
	streamErr := executor.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdin:  bytes.NewReader(payload),
		Stdout: &stdout,
		Stderr: &stderr,
		Tty:    false,
	})

	var response foldermounter.FolderMounterResponse
	unmarshalErr := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &response)
	if unmarshalErr == nil {
		if !response.Ok {
			return response, util.ServerHttpError("folder-mounter %s failed: %s", request.Op, response.Error)
		}
		return response, nil
	}

	if streamErr != nil {
		errDetail := strings.TrimSpace(stderr.String())
		if errDetail != "" {
			return foldermounter.FolderMounterResponse{}, util.ServerHttpError("folder-mounter exec failed: %v (%s)", streamErr, errDetail)
		}
		return foldermounter.FolderMounterResponse{}, util.ServerHttpError("folder-mounter exec failed: %v", streamErr)
	}

	return foldermounter.FolderMounterResponse{}, util.ServerHttpError("decode folder-mounter response: %v", unmarshalErr)
}

func folderMounterPodContainerId(pod *core.Pod) string {
	if pod == nil {
		return ""
	}
	for _, status := range pod.Status.ContainerStatuses {
		if status.Name != ContainerUserJob || status.ContainerID == "" {
			continue
		}
		if idx := strings.Index(status.ContainerID, "://"); idx >= 0 {
			return status.ContainerID[idx+3:]
		}
		return status.ContainerID
	}
	return ""
}

func folderMounterCleanPath(raw string) string {
	return filepath.Clean("/" + strings.TrimLeft(strings.TrimSpace(raw), "/"))
}

func folderMounterSyncOnNode(
	nodeName string,
	targetPod *core.Pod,
	mountId string,
	mounts []foldermounter.FolderMounterMountSpec,
	busyMode string,
) (foldermounter.FolderMounterResponse, *util.HttpError) {
	mounterPod, ok := folderMounterFindReadyPodOnNode(nodeName)
	if !ok {
		return foldermounter.FolderMounterResponse{}, util.ServerHttpError("folder-mounter is not ready on node %s", nodeName)
	}

	req := foldermounter.FolderMounterRequest{
		Op:       foldermounter.FolderMounterOpSync,
		MountId:  mountId,
		BusyMode: busyMode,
		Mounts:   mounts,
	}
	if targetPod != nil {
		req.PodUid = string(targetPod.UID)
		req.ContainerId = folderMounterPodContainerId(targetPod)
	}
	return folderMounterExec(mounterPod, req)
}

func folderMounterBusyMountNamesForEvacuation(busyMounts []foldermounter.FolderMounterBusyMount) []string {
	var names []string
	seen := map[string]struct{}{}
	for _, busyMount := range busyMounts {
		if busyMount.Name == "" {
			continue
		}
		shouldTry := len(busyMount.Processes) == 0
		for _, proc := range busyMount.Processes {
			if !proc.IsPid1 && proc.Usage == "working directory" {
				shouldTry = true
				break
			}
		}
		if !shouldTry {
			continue
		}
		if _, dup := seen[busyMount.Name]; dup {
			continue
		}
		seen[busyMount.Name] = struct{}{}
		names = append(names, busyMount.Name)
	}
	return names
}

func containersEvacuateIdlePtyShells(targetPod *core.Pod, mountNames []string, force bool) {
	if targetPod == nil || len(mountNames) == 0 {
		return
	}

	command := []string{containerUcloudCliPath, "pty", "evacuate"}
	if force {
		command = append(command, "--force")
	}
	for _, name := range mountNames {
		command = append(command, filepath.Join(FolderShellMountRoot, name))
	}

	execRequest := K8sClient.CoreV1().RESTClient().
		Post().
		Resource("pods").
		Name(targetPod.Name).
		Namespace(Namespace).
		SubResource("exec").
		VersionedParams(&core.PodExecOptions{
			Stdin:     false,
			Stdout:    true,
			Stderr:    true,
			TTY:       false,
			Container: ContainerUserJob,
			Command:   command,
		}, ExecCodec)

	executor, execErr := remotecommand.NewSPDYExecutor(K8sConfig, "POST", execRequest.URL())
	if execErr != nil {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var stdout bytes.Buffer
	var stderr bytes.Buffer
	_ = executor.StreamWithContext(ctx, remotecommand.StreamOptions{
		Stdout: &stdout,
		Stderr: &stderr,
		Tty:    false,
	})
}

func folderMounterSyncPodWithEvacuation(
	targetPod *core.Pod,
	mountId string,
	mounts []foldermounter.FolderMounterMountSpec,
	busyMode string,
) (foldermounter.FolderMounterResponse, *util.HttpError) {
	resp, err := folderMounterSyncOnNode(targetPod.Spec.NodeName, targetPod, mountId, mounts, foldermounter.FolderMounterBusyReject)
	if err == nil || !resp.Busy {
		return resp, err
	}

	evacuateNames := folderMounterBusyMountNamesForEvacuation(resp.BusyMounts)
	if len(evacuateNames) > 0 {
		force := busyMode == foldermounter.FolderMounterBusyEvict
		containersEvacuateIdlePtyShells(targetPod, evacuateNames, force)
		return folderMounterSyncOnNode(targetPod.Spec.NodeName, targetPod, mountId, mounts, busyMode)
	}

	if busyMode == foldermounter.FolderMounterBusyReject {
		return resp, err
	}
	return folderMounterSyncOnNode(targetPod.Spec.NodeName, targetPod, mountId, mounts, busyMode)
}

func folderMounterFormatBusyError(resp foldermounter.FolderMounterResponse) *util.HttpError {
	seen := map[string]struct{}{}
	var items []string
	for _, busyMount := range resp.BusyMounts {
		for _, proc := range busyMount.Processes {
			label := proc.Command
			if label == "" {
				label = "process"
			}
			if proc.Usage != "" {
				label = fmt.Sprintf("%s (%s)", label, proc.Usage)
			}
			if _, dup := seen[label]; dup {
				continue
			}
			seen[label] = struct{}{}
			items = append(items, label)
		}
	}

	if len(items) == 0 {
		return util.UserHttpError("Cannot detach folder because it is currently in use by a running process. Close open files or cd out of the folder and try again.")
	}

	summary := ""
	if len(items) <= 3 {
		summary = strings.Join(items, ", ")
	} else {
		summary = fmt.Sprintf("%s, and %d more", strings.Join(items[:3], ", "), len(items)-3)
	}
	return util.UserHttpError("Cannot detach folder because it is in use by %s. Close open files or cd out of the folder and try again.", summary)
}

func folderMounterKillPodForRevocation(jobId string, pod *core.Pod, isIApp bool) {
	if pod == nil {
		return
	}
	if !isIApp && jobId != "" {
		folderMounterPodMutex.Lock()
		folderMounterPodKillRequiredByJob[jobId] = true
		folderMounterPodMutex.Unlock()
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_ = K8sClient.CoreV1().Pods(Namespace).Delete(ctx, pod.Name, meta.DeleteOptions{
		GracePeriodSeconds: util.Pointer[int64](0),
	})
	folderMounterSchedulePodCleanup(pod)
}

func folderMounterCleanup(nodeName string, mountId string) *util.HttpError {
	if nodeName == "" || mountId == "" {
		return nil
	}

	pod, ok := folderMounterFindReadyPodOnNode(nodeName)
	if !ok {
		return util.ServerHttpError("folder-mounter is not ready on node %s", nodeName)
	}

	_, err := folderMounterExec(pod, foldermounter.FolderMounterRequest{
		Op:      foldermounter.FolderMounterOpCleanup,
		MountId: mountId,
	})
	if err == nil {
		folderMounterPodMutex.Lock()
		delete(folderMounterAppliedByMountId, mountId)
		folderMounterPodMutex.Unlock()
	}
	return err
}

func folderMounterRunGc() {
	activeByNode := map[string][]string{}
	liveMountIds := map[string]struct{}{}
	for _, pod := range shared.JobPods.List() {
		mountId := pod.Annotations[FolderMounterAnnotationMountId]
		if mountId == "" || pod.Spec.NodeName == "" {
			continue
		}
		activeByNode[pod.Spec.NodeName] = append(activeByNode[pod.Spec.NodeName], mountId)
		liveMountIds[mountId] = struct{}{}
	}

	folderMounterPodMutex.Lock()
	for mountId := range folderMounterAppliedByMountId {
		if _, live := liveMountIds[mountId]; !live {
			delete(folderMounterAppliedByMountId, mountId)
		}
	}
	for jobId := range folderMounterPodKillRequiredByJob {
		job, exists := controller.JobRetrieve(jobId)
		if !exists || job.Status.State.IsFinal() {
			delete(folderMounterPodKillRequiredByJob, jobId)
		}
	}
	folderMounterPodMutex.Unlock()

	readyPodByNode := map[string]*core.Pod{}
	for _, pod := range shared.BatchBackgroundPods.List() {
		if pod.Labels[FolderMounterPodLabel] != "true" || !folderMounterPodIsReady(pod) || pod.Spec.NodeName == "" {
			continue
		}
		existing, hasExisting := readyPodByNode[pod.Spec.NodeName]
		isCurrentSha := pod.Annotations[FolderMounterAnnotationBinarySha256] == shared.ExecutableUcloudSha256
		if !hasExisting || (isCurrentSha && existing.Annotations[FolderMounterAnnotationBinarySha256] != shared.ExecutableUcloudSha256) {
			readyPodByNode[pod.Spec.NodeName] = pod
		}
	}

	for nodeName, readyPod := range readyPodByNode {
		resp, err := folderMounterExec(readyPod, foldermounter.FolderMounterRequest{
			Op:             foldermounter.FolderMounterOpGc,
			ActiveMountIds: activeByNode[nodeName],
			MinAgeSeconds:  60,
		})
		if err != nil {
			log.Warn("Folder-mounter GC failed on node %s: %v", nodeName, err)
			continue
		}
		if len(resp.CleanedMountIds) > 0 {
			log.Info("Folder-mounter GC cleaned %d stale mount directories on node %s", len(resp.CleanedMountIds), nodeName)
		}
	}
}

func folderMounterSanitizeMountName(raw string, fallback string) string {
	cleaned := strings.TrimSpace(raw)
	cleaned = strings.ReplaceAll(cleaned, "/", "_")
	cleaned = strings.ReplaceAll(cleaned, "\x00", "")
	if cleaned == "" || cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, ".ucloud") {
		cleaned = fallback
	}
	return cleaned
}

func folderMounterBaseNameForFolder(cleanFolder string, drive *orc.Drive, driveId string) string {
	components := util.Components(cleanFolder)
	if len(components) == 0 {
		return folderMounterSanitizeMountName("", "folder")
	}
	baseName := components[len(components)-1]
	if len(components) == 1 && drive != nil {
		baseName = strings.ReplaceAll(drive.Specification.Title, "Member Files: ", "")
	}
	return folderMounterSanitizeMountName(baseName, driveId)
}

func folderMounterResolveMounts(owner orc.ResourceOwner, inputs []folderMounterResolveInput) folderMounterResolution {
	storagePrefix := filepath.Clean(ServiceConfig.FileSystem.MountPoint) + "/"
	mountedDrivesRo := map[string]bool{}
	mounts := make([]folderMounterResolvedMount, 0, len(inputs))
	var invalidFolders []string
	seenNames := map[string]struct{}{}
	seenPaths := map[string]struct{}{}

	for _, input := range inputs {
		cleanFolder := folderMounterCleanPath(input.Path)
		if _, dup := seenPaths[cleanFolder]; dup {
			continue
		}
		seenPaths[cleanFolder] = struct{}{}

		components := util.Components(cleanFolder)
		if len(components) == 0 {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}

		driveId := components[0]
		drive, ok := controller.DriveRetrieve(driveId)
		if !ok {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}
		if filesystem.UCloudPathIsSensitive(cleanFolder) {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}
		if controller.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}

		canWrite := controller.DriveCanUse(owner, driveId, false)
		canRead := canWrite || controller.DriveCanUse(owner, driveId, true)
		if !canRead {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}
		readOnly := input.RequestedRo || !canWrite

		driveRootInternal, driveRootOk, _ := filesystem.UCloudToInternal("/" + driveId)
		folderInternal, folderOk, _ := filesystem.UCloudToInternal(cleanFolder)
		if !driveRootOk || !folderOk {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}

		allowedRootSubPath, rootPrefixOk := strings.CutPrefix(driveRootInternal, storagePrefix)
		subPath, subPrefixOk := strings.CutPrefix(folderInternal, storagePrefix)
		if !rootPrefixOk || !subPrefixOk || allowedRootSubPath == "" || subPath == "" {
			invalidFolders = append(invalidFolders, input.Path)
			continue
		}

		mountName := ""
		if strings.TrimSpace(input.PreferredMount) != "" {
			candidateName := strings.TrimPrefix(filepath.Clean(input.PreferredMount), FolderShellMountRoot+"/")
			if candidateName != "" && !strings.Contains(candidateName, "/") {
				mountName = folderMounterSanitizeMountName(candidateName, driveId)
			}
		}
		if mountName == "" {
			mountName = folderMounterBaseNameForFolder(cleanFolder, drive, driveId)
		}

		if _, collision := seenNames[mountName]; collision {
			base := mountName
			for suffix := 1; ; suffix++ {
				candidateName := fmt.Sprintf("%s-%d", base, suffix)
				if _, exists := seenNames[candidateName]; !exists {
					mountName = candidateName
					break
				}
			}
		}
		seenNames[mountName] = struct{}{}

		existingRo, hasDrive := mountedDrivesRo[driveId]
		if !hasDrive || existingRo {
			mountedDrivesRo[driveId] = readOnly
		}

		mounts = append(mounts, folderMounterResolvedMount{
			Name:               mountName,
			AllowedRootSubPath: allowedRootSubPath,
			SubPath:            subPath,
			ReadOnly:           readOnly,
			UCloudPath:         cleanFolder,
			DriveId:            driveId,
			ContainerPath:      filepath.Join(FolderShellMountRoot, mountName),
		})
	}

	slices.SortFunc(mounts, func(a folderMounterResolvedMount, b folderMounterResolvedMount) int {
		return strings.Compare(a.Name, b.Name)
	})

	return folderMounterResolution{
		Mounts:          mounts,
		InvalidFolders:  invalidFolders,
		MountedDrivesRo: mountedDrivesRo,
	}
}

func folderMounterResolveDesiredMounts(owner orc.ResourceOwner, folders []string) folderMounterResolution {
	inputs := make([]folderMounterResolveInput, 0, len(folders))
	for _, folder := range folders {
		inputs = append(inputs, folderMounterResolveInput{
			Path: folder,
		})
	}
	return folderMounterResolveMounts(owner, inputs)
}

func folderMounterResolveJobDynamicMounts(job *orc.Job, resources []orc.AppParameterValue) folderMounterResolution {
	inputs := make([]folderMounterResolveInput, 0, len(resources))
	for _, resource := range resources {
		inputs = append(inputs, folderMounterResolveInput{
			Path:           resource.Path,
			RequestedRo:    resource.ReadOnly,
			PreferredMount: resource.MountPath,
		})
	}
	return folderMounterResolveMounts(job.Owner, inputs)
}

func folderMounterMatchContainerPath(mounts []folderMounterResolvedMount, targetFolder string) (string, bool) {
	cleanTarget := folderMounterCleanPath(targetFolder)
	bestMatchLen := -1
	bestPath := ""
	for _, mount := range mounts {
		if cleanTarget == mount.UCloudPath {
			return mount.ContainerPath, true
		}
		prefix := mount.UCloudPath + "/"
		if strings.HasPrefix(cleanTarget, prefix) && len(mount.UCloudPath) > bestMatchLen {
			rel := strings.TrimPrefix(cleanTarget, prefix)
			bestMatchLen = len(mount.UCloudPath)
			bestPath = filepath.Join(mount.ContainerPath, rel)
		}
	}
	if bestPath != "" {
		return bestPath, true
	}
	return "", false
}

func folderMounterResolveContainerPathForFolder(owner orc.ResourceOwner, folders []string, targetFolder string) (string, bool) {
	resolved := folderMounterResolveDesiredMounts(owner, folders)
	return folderMounterMatchContainerPath(resolved.Mounts, targetFolder)
}

func folderMounterSpecsFromResolved(mounts []folderMounterResolvedMount) []foldermounter.FolderMounterMountSpec {
	specs := make([]foldermounter.FolderMounterMountSpec, 0, len(mounts))
	for _, mount := range mounts {
		specs = append(specs, foldermounter.FolderMounterMountSpec{
			Name:               mount.Name,
			AllowedRootSubPath: mount.AllowedRootSubPath,
			SubPath:            mount.SubPath,
			ReadOnly:           mount.ReadOnly,
		})
	}
	return specs
}

func folderMounterRecordMountActivity(
	actor rpc.Actor,
	jobId string,
	podName string,
	nodeName string,
	path string,
	readOnly bool,
) {
	filesystem.ActivityRecord(actor, filesystem.ActivityEvent{
		Kind:      filesystem.ActivityMount,
		Operation: filesystem.ActivityOperationMount,
		Targets:   []filesystem.ActivityTarget{{UCloudPath: path}},
		ReadOnly:  readOnly,
		JobId:     util.OptValue(jobId),
		Pod:       util.OptValue(podName),
		Node:      util.OptValue(nodeName),
	})
}

func folderMounterRecordActivityDelta(
	job *orc.Job,
	podName string,
	nodeName string,
	mountId string,
	nextMounts []folderMounterResolvedMount,
) {
	nextByPath := make(map[string]folderMounterTrackedMount, len(nextMounts))
	for _, mount := range nextMounts {
		nextByPath[mount.UCloudPath] = folderMounterTrackedMount{
			UCloudPath: mount.UCloudPath,
			ReadOnly:   mount.ReadOnly,
		}
	}

	folderMounterPodMutex.Lock()
	previous := folderMounterAppliedByMountId[mountId]
	folderMounterAppliedByMountId[mountId] = nextByPath
	folderMounterPodMutex.Unlock()

	actor := rpc.Actor{Username: job.Owner.CreatedBy}
	for path, current := range nextByPath {
		prev, existed := previous[path]
		if !existed || prev.ReadOnly != current.ReadOnly {
			folderMounterRecordMountActivity(actor, job.Id, podName, nodeName, path, current.ReadOnly)
		}
	}

	for path, prev := range previous {
		if _, stillMounted := nextByPath[path]; !stillMounted && !prev.ReadOnly {
			folderMounterRecordMountActivity(actor, job.Id, podName, nodeName, path, false)
		}
	}
}

func folderMounterEncodeDriveAnnotations(mountedDrivesRo map[string]bool) (string, string) {
	driveIds := make([]string, 0, len(mountedDrivesRo))
	for driveId := range mountedDrivesRo {
		driveIds = append(driveIds, driveId)
	}
	slices.Sort(driveIds)

	driveReadOnly := make([]bool, len(driveIds))
	for i, driveId := range driveIds {
		driveReadOnly[i] = mountedDrivesRo[driveId]
	}

	driveIdsBytes, _ := json.Marshal(driveIds)
	driveRoBytes, _ := json.Marshal(driveReadOnly)
	return string(driveIdsBytes), string(driveRoBytes)
}

func folderMounterPatchPodAnnotations(
	podName string,
	etag string,
	mountedDrivesRo map[string]bool,
) *util.HttpError {
	driveIdsJson, driveRoJson := folderMounterEncodeDriveAnnotations(mountedDrivesRo)
	annotations := map[string]string{
		shared.AnnotationMountedDriveIds:        driveIdsJson,
		shared.AnnotationMountedDriveAsReadOnly: driveRoJson,
	}
	if etag != "" {
		annotations[IAppAnnotationEtag] = etag
	}

	patchPayload := map[string]any{
		"metadata": map[string]any{
			"annotations": annotations,
		},
	}
	patchBytes, err := json.Marshal(patchPayload)
	if err != nil {
		return util.ServerHttpError("marshal pod annotation patch: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	_, patchErr := K8sClient.CoreV1().Pods(Namespace).Patch(
		ctx,
		podName,
		types.MergePatchType,
		patchBytes,
		meta.PatchOptions{},
	)
	if patchErr != nil {
		return util.HttpErrorFromErr(patchErr)
	}
	return nil
}

func folderMounterApplyPodReconcile(
	job *orc.Job,
	pod *core.Pod,
	mountId string,
	etag string,
	mounts []folderMounterResolvedMount,
	drivesRo map[string]bool,
	isIApp bool,
) (bool, *util.HttpError) {
	specs := folderMounterSpecsFromResolved(mounts)
	resp, syncErr := folderMounterSyncPodWithEvacuation(pod, mountId, specs, foldermounter.FolderMounterBusyEvict)
	if resp.EvictedCount > 0 {
		log.Info("Evicted %d process(es) holding revoked/downgraded folder mounts on job %s pod %s", resp.EvictedCount, job.Id, pod.Name)
	}
	if resp.RequiresPodKill {
		log.Warn("Could not strictly unmount revoked/downgraded folder mounts on job %s pod %s; terminating pod", job.Id, pod.Name)
		folderMounterKillPodForRevocation(job.Id, pod, isIApp)
		return true, nil
	}
	if syncErr != nil {
		return false, syncErr
	}

	folderMounterRecordActivityDelta(job, pod.Name, pod.Spec.NodeName, mountId, mounts)
	patchErr := folderMounterPatchPodAnnotations(pod.Name, etag, drivesRo)
	if patchErr != nil {
		return false, patchErr
	}
	return false, nil
}

func folderMounterReconcilePod(job *orc.Job, etag string, configuration json.RawMessage, pod *core.Pod) *util.HttpError {
	if pod == nil || pod.DeletionTimestamp != nil || pod.Spec.NodeName == "" {
		return nil
	}

	mountId := pod.Annotations[FolderMounterAnnotationMountId]
	if mountId == "" {
		return nil
	}

	var config integratedSandboxConfig
	unmarshalErr := json.Unmarshal(configuration, &config)
	if unmarshalErr != nil {
		return util.HttpErrorFromErr(unmarshalErr)
	}

	folderMounterJobOpMutex.Lock()
	defer folderMounterJobOpMutex.Unlock()

	resolution := folderMounterResolveDesiredMounts(job.Owner, config.Folders)
	killed, syncErr := folderMounterApplyPodReconcile(job, pod, mountId, etag, resolution.Mounts, resolution.MountedDrivesRo, true)
	if syncErr != nil {
		return syncErr
	}
	if !killed {
		folderMounterSyncFolderShellJobResourcesLocked(job.Id, resolution.Mounts)
	}
	return nil
}

func folderMounterStartPodReconcile(podName string, work func()) {
	folderMounterPodMutex.Lock()
	alreadyReconciling := folderMounterReconcilingPod[podName]
	if !alreadyReconciling {
		folderMounterReconcilingPod[podName] = true
	}
	folderMounterPodMutex.Unlock()
	if alreadyReconciling {
		return
	}

	go func() {
		defer func() {
			folderMounterPodMutex.Lock()
			delete(folderMounterReconcilingPod, podName)
			folderMounterPodMutex.Unlock()
		}()
		work()
	}()
}

func folderMounterSchedulePodCleanup(pod *core.Pod) {
	if pod == nil || pod.Spec.NodeName == "" {
		return
	}
	mountId := pod.Annotations[FolderMounterAnnotationMountId]
	if mountId == "" {
		return
	}

	podName := pod.Name
	nodeName := pod.Spec.NodeName

	go func() {
		deadline := time.Now().Add(30 * time.Second)
		for util.IsAlive && time.Now().Before(deadline) {
			current, exists := shared.JobPods.Retrieve(podName)
			if !exists || current.Annotations[FolderMounterAnnotationMountId] != mountId {
				break
			}
			time.Sleep(500 * time.Millisecond)
		}

		err := folderMounterCleanup(nodeName, mountId)
		if err != nil {
			log.Warn("Failed to cleanup folder mounts %s on node %s: %v", mountId, nodeName, err)
		}
	}()
}

func folderMounterAnnotationsMatchDrives(pod *core.Pod, mountedDrivesRo map[string]bool) bool {
	if pod == nil {
		return false
	}

	var currentIds []string
	var currentRo []bool
	idsRaw := pod.Annotations[shared.AnnotationMountedDriveIds]
	roRaw := pod.Annotations[shared.AnnotationMountedDriveAsReadOnly]
	if idsRaw != "" {
		if err := json.Unmarshal([]byte(idsRaw), &currentIds); err != nil {
			return false
		}
	}
	if roRaw != "" {
		if err := json.Unmarshal([]byte(roRaw), &currentRo); err != nil {
			return false
		}
	}

	if len(currentIds) != len(currentRo) || len(currentIds) != len(mountedDrivesRo) {
		return false
	}

	for i, id := range currentIds {
		expectedRo, ok := mountedDrivesRo[id]
		if !ok || expectedRo != currentRo[i] {
			return false
		}
	}
	return true
}

func FolderMounterIsDynamicResource(value orc.AppParameterValue) bool {
	if value.Type != orc.AppParameterValueTypeFile {
		return false
	}
	cleaned := filepath.Clean(strings.TrimSpace(value.MountPath))
	return strings.HasPrefix(cleaned, FolderShellMountRoot+"/")
}

func FolderMounterDynamicResources(job *orc.Job) []orc.AppParameterValue {
	if job == nil {
		return nil
	}
	var result []orc.AppParameterValue
	for _, value := range job.Specification.Resources {
		if FolderMounterIsDynamicResource(value) {
			result = append(result, value)
		}
	}
	return result
}

func FolderMounterStripDynamicResources(job *orc.Job) orc.Job {
	jobCopy := *job
	filtered := make([]orc.AppParameterValue, 0, len(job.Specification.Resources))
	for _, value := range job.Specification.Resources {
		if !FolderMounterIsDynamicResource(value) {
			filtered = append(filtered, value)
		}
	}
	jobCopy.Specification.Resources = filtered
	return jobCopy
}

func FolderMounterJobHasSensitiveMount(job *orc.Job) bool {
	if job == nil {
		return false
	}
	for _, value := range job.Specification.Resources {
		if value.Type == orc.AppParameterValueTypeFile && filesystem.UCloudPathIsSensitive(value.Path) {
			return true
		}
	}
	for _, value := range job.Specification.Parameters {
		if value.Type == orc.AppParameterValueTypeFile && filesystem.UCloudPathIsSensitive(value.Path) {
			return true
		}
	}
	return false
}

func FolderMounterJobCanHotUnmount(job *orc.Job) bool {
	if job == nil {
		return false
	}
	folderMounterPodMutex.Lock()
	killRequired := folderMounterPodKillRequiredByJob[job.Id]
	folderMounterPodMutex.Unlock()
	if killRequired {
		return false
	}
	_, err := folderMounterValidateAndCollectJobPods(job)
	return err == nil
}

func folderMounterCollectRunningJobPods(job *orc.Job) []*core.Pod {
	if job == nil {
		return nil
	}
	replicas := job.Specification.Replicas
	if replicas <= 0 {
		replicas = 1
	}
	pods := make([]*core.Pod, 0, replicas)
	for rank := 0; rank < replicas; rank++ {
		pod, exists := shared.JobPods.Retrieve(idAndRankToPodName(job.Id, rank))
		if exists && pod.DeletionTimestamp == nil && pod.Status.Phase == core.PodRunning && pod.Spec.NodeName != "" {
			pods = append(pods, pod)
		}
	}
	return pods
}

func folderMounterValidateAndCollectJobPods(job *orc.Job) ([]*core.Pod, *util.HttpError) {
	pods := folderMounterCollectRunningJobPods(job)
	if len(pods) == 0 {
		return nil, util.UserHttpError("Job has no running pods.")
	}
	for _, pod := range pods {
		if pod.Annotations[FolderMounterAnnotationMountId] == "" {
			return nil, util.UserHttpError("This job was started without dynamic folder mounting support.")
		}
		if !FolderMounterIsAvailableOnNode(pod.Spec.NodeName) {
			return nil, util.UserHttpError("Folder mounter service is unavailable on node %s.", pod.Spec.NodeName)
		}
	}
	return pods, nil
}

func folderMounterChooseStableMountPath(existing []orc.AppParameterValue, ucloudPath string) string {
	usedNames := map[string]struct{}{}
	for _, value := range existing {
		if !FolderMounterIsDynamicResource(value) {
			continue
		}
		name := strings.TrimPrefix(filepath.Clean(value.MountPath), FolderShellMountRoot+"/")
		if name != "" && !strings.Contains(name, "/") {
			usedNames[name] = struct{}{}
		}
	}

	cleanFolder := folderMounterCleanPath(ucloudPath)
	components := util.Components(cleanFolder)
	var drive *orc.Drive
	driveId := "folder"
	if len(components) > 0 {
		driveId = components[0]
		if len(components) == 1 {
			if retrieved, ok := controller.DriveRetrieve(driveId); ok {
				drive = retrieved
			}
		}
	}
	baseName := folderMounterBaseNameForFolder(cleanFolder, drive, driveId)

	if _, taken := usedNames[baseName]; !taken {
		return filepath.Join(FolderShellMountRoot, baseName)
	}
	for suffix := 1; ; suffix++ {
		candidateName := fmt.Sprintf("%s-%d", baseName, suffix)
		if _, taken := usedNames[candidateName]; !taken {
			return filepath.Join(FolderShellMountRoot, candidateName)
		}
	}
}

func folderMounterComputeCombinedDrivesRo(job *orc.Job, dynamicDrivesRo map[string]bool) map[string]bool {
	combined := map[string]bool{}
	insert := func(driveId string, readOnly bool) {
		existingRo, exists := combined[driveId]
		if !exists || existingRo {
			combined[driveId] = readOnly
		}
	}

	for _, value := range job.Specification.Resources {
		if value.Type != orc.AppParameterValueTypeFile || FolderMounterIsDynamicResource(value) {
			continue
		}
		driveId, ok := filesystem.DriveIdFromUCloudPath(value.Path)
		if ok {
			insert(driveId, value.ReadOnly)
		}
	}
	for _, value := range job.Specification.Parameters {
		if value.Type != orc.AppParameterValueTypeFile {
			continue
		}
		driveId, ok := filesystem.DriveIdFromUCloudPath(value.Path)
		if ok {
			insert(driveId, value.ReadOnly)
		}
	}
	for driveId, readOnly := range dynamicDrivesRo {
		insert(driveId, readOnly)
	}
	return combined
}

func folderMounterPreparePodMounts(
	podName string,
	nodeName string,
	pod *core.Pod,
	userContainer *core.Container,
	mounts []folderMounterResolvedMount,
	drivesRo map[string]bool,
) (string, *util.HttpError) {
	mountId := fmt.Sprintf("%s-%s", podName, util.RandomToken(8))
	specs := folderMounterSpecsFromResolved(mounts)

	_, syncErr := folderMounterSyncOnNode(nodeName, nil, mountId, specs, foldermounter.FolderMounterBusyEvict)
	if syncErr != nil {
		return "", syncErr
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

	driveIdsJson, driveRoJson := folderMounterEncodeDriveAnnotations(drivesRo)
	pod.Annotations[FolderMounterAnnotationMountId] = mountId
	pod.Annotations[shared.AnnotationMountedDriveIds] = driveIdsJson
	pod.Annotations[shared.AnnotationMountedDriveAsReadOnly] = driveRoJson

	return mountId, nil
}

func folderMounterPrepareJobMounts(
	job *orc.Job,
	podName string,
	nodeName string,
	pod *core.Pod,
	userContainer *core.Container,
) (string, []folderMounterResolvedMount, *util.HttpError) {
	dynamicResources := FolderMounterDynamicResources(job)
	resolution := folderMounterResolveJobDynamicMounts(job, dynamicResources)
	combinedDrivesRo := folderMounterComputeCombinedDrivesRo(job, resolution.MountedDrivesRo)
	mountId, err := folderMounterPreparePodMounts(podName, nodeName, pod, userContainer, resolution.Mounts, combinedDrivesRo)
	if err != nil {
		return "", nil, err
	}
	return mountId, resolution.Mounts, nil
}

func folderMounterAppliedMatches(mountId string, mounts []folderMounterResolvedMount) bool {
	folderMounterPodMutex.Lock()
	applied, exists := folderMounterAppliedByMountId[mountId]
	folderMounterPodMutex.Unlock()
	if !exists {
		return len(mounts) == 0
	}
	if len(applied) != len(mounts) {
		return false
	}
	for _, mount := range mounts {
		prev, ok := applied[mount.UCloudPath]
		if !ok || prev.ReadOnly != mount.ReadOnly {
			return false
		}
	}
	return true
}

func folderMounterPersistJobResourcesLocked(currentJob *orc.Job, desired []orc.AppParameterValue) {
	same := len(currentJob.Specification.Resources) == len(desired)
	if same {
		for i := range desired {
			if !currentJob.Specification.Resources[i].Equal(desired[i]) {
				same = false
				break
			}
		}
	}
	if same {
		return
	}

	updatedJob := *currentJob
	updatedJob.Specification.Resources = desired
	controller.JobTrackNew(updatedJob)
	_ = controller.JobTrackRawUpdates([]orc.ResourceUpdateAndId[orc.JobUpdate]{
		{
			Id: updatedJob.Id,
			Update: orc.JobUpdate{
				ResourceList: util.OptValue(desired),
			},
		},
	})
}

func folderMounterSyncRegularJobResourcesLocked(
	currentJob *orc.Job,
	invalidPaths []string,
	mounts []folderMounterResolvedMount,
) {
	invalidSet := make(map[string]struct{}, len(invalidPaths))
	for _, p := range invalidPaths {
		invalidSet[folderMounterCleanPath(p)] = struct{}{}
	}
	roByPath := make(map[string]bool, len(mounts))
	for _, mount := range mounts {
		roByPath[mount.UCloudPath] = mount.ReadOnly
	}

	filtered := make([]orc.AppParameterValue, 0, len(currentJob.Specification.Resources))
	for _, value := range currentJob.Specification.Resources {
		if FolderMounterIsDynamicResource(value) {
			cleanPath := folderMounterCleanPath(value.Path)
			if _, drop := invalidSet[cleanPath]; drop {
				continue
			}
			if desiredRo, found := roByPath[cleanPath]; found {
				value.ReadOnly = desiredRo
			}
		}
		filtered = append(filtered, value)
	}
	folderMounterPersistJobResourcesLocked(currentJob, filtered)
}

func folderMounterSyncFolderShellJobResourcesLocked(jobId string, mounts []folderMounterResolvedMount) {
	currentJob, ok := controller.JobRetrieve(jobId)
	if !ok {
		return
	}
	desired := make([]orc.AppParameterValue, 0, len(mounts))
	for _, mount := range mounts {
		desired = append(desired, orc.AppParameterValueFileWithMountPath(
			mount.UCloudPath,
			mount.ReadOnly,
			mount.ContainerPath,
		))
	}
	folderMounterPersistJobResourcesLocked(currentJob, desired)
}

func folderMounterSyncFolderShellJobResources(jobId string, mounts []folderMounterResolvedMount) {
	folderMounterJobOpMutex.Lock()
	defer folderMounterJobOpMutex.Unlock()
	folderMounterSyncFolderShellJobResourcesLocked(jobId, mounts)
}

func folderMounterMonitorJobPods(
	pods []*core.Pod,
	jobs map[string]*orc.Job,
	activeIApps map[string]controller.IAppRunningConfiguration,
) {
	for _, pod := range pods {
		if pod.DeletionTimestamp != nil || pod.Status.Phase != core.PodRunning || pod.Spec.NodeName == "" {
			continue
		}
		if pod.Annotations[IAppAnnotationName] != "" {
			continue
		}
		mountId := pod.Annotations[FolderMounterAnnotationMountId]
		if mountId == "" {
			continue
		}

		idAndRank, ok := podNameToIdAndRank(pod.Name)
		if !ok {
			continue
		}
		if _, isIApp := activeIApps[idAndRank.First]; isIApp {
			continue
		}
		job, jobOk := jobs[idAndRank.First]
		if !jobOk {
			continue
		}

		dynamicResources := FolderMounterDynamicResources(job)
		resolution := folderMounterResolveJobDynamicMounts(job, dynamicResources)
		combinedDrivesRo := folderMounterComputeCombinedDrivesRo(job, resolution.MountedDrivesRo)

		resolvedRoByPath := make(map[string]bool, len(resolution.Mounts))
		for _, mount := range resolution.Mounts {
			resolvedRoByPath[mount.UCloudPath] = mount.ReadOnly
		}
		resourceRoMismatch := false
		for _, value := range dynamicResources {
			cleanPath := folderMounterCleanPath(value.Path)
			if desiredRo, found := resolvedRoByPath[cleanPath]; found && value.ReadOnly != desiredRo {
				resourceRoMismatch = true
				break
			}
		}

		hasInvalid := len(resolution.InvalidFolders) > 0
		annotationsMismatch := !folderMounterAnnotationsMatchDrives(pod, combinedDrivesRo)
		appliedMismatch := !folderMounterAppliedMatches(mountId, resolution.Mounts)
		if !hasInvalid && !resourceRoMismatch && !annotationsMismatch && !appliedMismatch {
			continue
		}

		podName := pod.Name
		jobId := job.Id
		folderMounterStartPodReconcile(podName, func() {
			folderMounterJobOpMutex.Lock()
			defer folderMounterJobOpMutex.Unlock()

			latestJob, exists := controller.JobRetrieve(jobId)
			if !exists || latestJob.Status.State.IsFinal() {
				return
			}
			latestPod, podExists := shared.JobPods.Retrieve(podName)
			if !podExists || latestPod.DeletionTimestamp != nil || latestPod.Annotations[FolderMounterAnnotationMountId] != mountId {
				return
			}

			latestDynamic := FolderMounterDynamicResources(latestJob)
			latestResolution := folderMounterResolveJobDynamicMounts(latestJob, latestDynamic)
			latestCombined := folderMounterComputeCombinedDrivesRo(latestJob, latestResolution.MountedDrivesRo)

			killed, syncErr := folderMounterApplyPodReconcile(latestJob, latestPod, mountId, "", latestResolution.Mounts, latestCombined, false)
			if syncErr != nil {
				log.Warn("Failed to reconcile dynamic folder mounts for job %s pod %s: %v", latestJob.Id, latestPod.Name, syncErr)
				return
			}
			if !killed {
				folderMounterSyncRegularJobResourcesLocked(latestJob, latestResolution.InvalidFolders, latestResolution.Mounts)
			}
		})
	}
}

func folderMounterSyncJobPodsWithRollback(
	job *orc.Job,
	pods []*core.Pod,
	prevResolution folderMounterResolution,
	nextResolution folderMounterResolution,
	evacuateOnBusy bool,
) *util.HttpError {
	prevSpecs := folderMounterSpecsFromResolved(prevResolution.Mounts)
	nextSpecs := folderMounterSpecsFromResolved(nextResolution.Mounts)

	syncedPods := make([]*core.Pod, 0, len(pods))
	for _, pod := range pods {
		mountId := pod.Annotations[FolderMounterAnnotationMountId]
		var resp foldermounter.FolderMounterResponse
		var syncErr *util.HttpError
		if evacuateOnBusy {
			resp, syncErr = folderMounterSyncPodWithEvacuation(pod, mountId, nextSpecs, foldermounter.FolderMounterBusyReject)
		} else {
			resp, syncErr = folderMounterSyncOnNode(pod.Spec.NodeName, pod, mountId, nextSpecs, foldermounter.FolderMounterBusyReject)
		}
		if resp.Busy || syncErr != nil {
			for _, synced := range syncedPods {
				_, _ = folderMounterSyncOnNode(synced.Spec.NodeName, synced, synced.Annotations[FolderMounterAnnotationMountId], prevSpecs, foldermounter.FolderMounterBusyReject)
			}
			if resp.Busy {
				return folderMounterFormatBusyError(resp)
			}
			return syncErr
		}
		syncedPods = append(syncedPods, pod)
	}

	combinedDrivesRo := folderMounterComputeCombinedDrivesRo(job, nextResolution.MountedDrivesRo)
	for _, pod := range syncedPods {
		mountId := pod.Annotations[FolderMounterAnnotationMountId]
		folderMounterRecordActivityDelta(job, pod.Name, pod.Spec.NodeName, mountId, nextResolution.Mounts)
		patchErr := folderMounterPatchPodAnnotations(pod.Name, "", combinedDrivesRo)
		if patchErr != nil {
			log.Warn("Failed to patch pod annotations after folder mount update on job %s pod %s: %v", job.Id, pod.Name, patchErr)
		}
	}
	return nil
}

func containersAttachResource(
	job *orc.Job,
	resource orc.AppParameterValue,
) (orc.AppParameterValue, *util.HttpError) {
	if resource.Type != orc.AppParameterValueTypeFile {
		return orc.AppParameterValue{}, util.UserHttpError("Only folders can be attached to container jobs.")
	}
	if job == nil {
		return orc.AppParameterValue{}, util.UserHttpError("Job not found.")
	}

	cleanFolder := folderMounterCleanPath(resource.Path)
	if cleanFolder == "/" || cleanFolder == "." {
		return orc.AppParameterValue{}, util.UserHttpError("Invalid folder path.")
	}
	if filesystem.UCloudPathIsSensitive(cleanFolder) {
		return orc.AppParameterValue{}, util.UserHttpError("Dynamic folder mounting is not supported for sensitive projects.")
	}

	iapp := controller.IAppRetrieveByJobId(job.Id)
	if iapp.Present && iapp.Value.AppName == integratedTerminalAppName {
		pod, podExists := shared.JobPods.Retrieve(idAndRankToPodName(job.Id, 0))
		if !podExists || pod.DeletionTimestamp != nil || pod.Annotations[FolderMounterAnnotationMountId] == "" {
			return orc.AppParameterValue{}, util.UserHttpError("This folder shell does not support dynamic folder mounting.")
		}
		if !FolderMounterIsAvailableOnNode(pod.Spec.NodeName) {
			return orc.AppParameterValue{}, util.UserHttpError("Folder mounter service is unavailable on node %s.", pod.Spec.NodeName)
		}

		sandbox, err := shared.TerminalAddFolder(iapp.Value.Owner, util.OptNone[string](), cleanFolder)
		if err != nil {
			return orc.AppParameterValue{}, err
		}

		resolution := folderMounterResolveDesiredMounts(job.Owner, sandbox.Folders)
		for _, mount := range resolution.Mounts {
			if mount.UCloudPath == cleanFolder {
				return orc.AppParameterValueFileWithMountPath(cleanFolder, mount.ReadOnly, mount.ContainerPath), nil
			}
		}
		resolvedPath, matched := folderMounterMatchContainerPath(resolution.Mounts, cleanFolder)
		if matched {
			return orc.AppParameterValueFileWithMountPath(cleanFolder, resource.ReadOnly, resolvedPath), nil
		}
		return orc.AppParameterValue{}, util.UserHttpError("Unable to mount folder.")
	}

	folderMounterJobOpMutex.Lock()
	defer folderMounterJobOpMutex.Unlock()

	currentJob, ok := controller.JobRetrieve(job.Id)
	if !ok {
		return orc.AppParameterValue{}, util.UserHttpError("Job not found.")
	}
	if currentJob.Status.State != orc.JobStateRunning {
		return orc.AppParameterValue{}, util.UserHttpError("Folders can only be attached to running container jobs.")
	}
	if shared.IsSensitiveProject(currentJob.Owner.Project.Value) || FolderMounterJobHasSensitiveMount(currentJob) {
		return orc.AppParameterValue{}, util.UserHttpError("Dynamic folder mounting is not supported for sensitive projects.")
	}

	driveId, driveOk := filesystem.DriveIdFromUCloudPath(cleanFolder)
	if !driveOk {
		return orc.AppParameterValue{}, util.UserHttpError("Invalid folder path.")
	}
	drive, driveExists := controller.DriveRetrieve(driveId)
	if !driveExists {
		return orc.AppParameterValue{}, util.UserHttpError("Drive not found.")
	}
	if controller.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return orc.AppParameterValue{}, util.UserHttpError("Drive is currently locked.")
	}

	canWrite := controller.DriveCanUse(currentJob.Owner, driveId, false)
	canRead := canWrite || controller.DriveCanUse(currentJob.Owner, driveId, true)
	if !canRead {
		return orc.AppParameterValue{}, util.UserHttpError("Permission denied for folder.")
	}
	effectiveReadOnly := resource.ReadOnly || !canWrite

	existingDynamic := FolderMounterDynamicResources(currentJob)
	for _, existing := range existingDynamic {
		if folderMounterCleanPath(existing.Path) == cleanFolder {
			return orc.AppParameterValue{}, util.UserHttpError("Folder is already attached.")
		}
	}

	pods, podsErr := folderMounterValidateAndCollectJobPods(currentJob)
	if podsErr != nil {
		return orc.AppParameterValue{}, podsErr
	}

	mountPath := folderMounterChooseStableMountPath(existingDynamic, cleanFolder)
	newResource := orc.AppParameterValueFileWithMountPath(cleanFolder, effectiveReadOnly, mountPath)
	nextDynamic := append(slices.Clone(existingDynamic), newResource)

	prevResolution := folderMounterResolveJobDynamicMounts(currentJob, existingDynamic)
	nextResolution := folderMounterResolveJobDynamicMounts(currentJob, nextDynamic)
	for _, invalid := range nextResolution.InvalidFolders {
		if folderMounterCleanPath(invalid) == cleanFolder {
			return orc.AppParameterValue{}, util.UserHttpError("Unable to mount folder.")
		}
	}

	syncErr := folderMounterSyncJobPodsWithRollback(currentJob, pods, prevResolution, nextResolution, false)
	if syncErr != nil {
		return orc.AppParameterValue{}, syncErr
	}
	return newResource, nil
}

func containersDetachResource(
	job *orc.Job,
	resource orc.AppParameterValue,
) *util.HttpError {
	if resource.Type != orc.AppParameterValueTypeFile {
		return util.UserHttpError("Only folders can be detached from container jobs.")
	}
	if job == nil {
		return util.UserHttpError("Job not found.")
	}

	cleanFolder := folderMounterCleanPath(resource.Path)
	if cleanFolder == "/" || cleanFolder == "." {
		return util.UserHttpError("Invalid folder path.")
	}

	iapp := controller.IAppRetrieveByJobId(job.Id)
	if iapp.Present && iapp.Value.AppName == integratedTerminalAppName {
		pod, podExists := shared.JobPods.Retrieve(idAndRankToPodName(job.Id, 0))
		if !podExists || pod.DeletionTimestamp != nil || pod.Annotations[FolderMounterAnnotationMountId] == "" {
			return util.UserHttpError("This folder shell does not support dynamic folder mounting.")
		}
		if !FolderMounterIsAvailableOnNode(pod.Spec.NodeName) {
			return util.UserHttpError("Folder mounter service is unavailable on node %s.", pod.Spec.NodeName)
		}

		var config integratedSandboxConfig
		unmarshalErr := json.Unmarshal(iapp.Value.Configuration, &config)
		if unmarshalErr != nil {
			return util.HttpErrorFromErr(unmarshalErr)
		}
		nextFolders := make([]string, 0, len(config.Folders))
		for _, existing := range config.Folders {
			if folderMounterCleanPath(existing) == cleanFolder {
				continue
			}
			nextFolders = append(nextFolders, existing)
		}

		mountId := pod.Annotations[FolderMounterAnnotationMountId]
		prevSpecs := folderMounterSpecsFromResolved(folderMounterResolveDesiredMounts(job.Owner, config.Folders).Mounts)
		nextSpecs := folderMounterSpecsFromResolved(folderMounterResolveDesiredMounts(job.Owner, nextFolders).Mounts)
		resp, syncErr := folderMounterSyncPodWithEvacuation(pod, mountId, nextSpecs, foldermounter.FolderMounterBusyReject)
		if resp.Busy {
			return folderMounterFormatBusyError(resp)
		}
		if syncErr != nil {
			return syncErr
		}

		_, removeErr := shared.TerminalRemoveFolder(iapp.Value.Owner, util.OptNone[string](), cleanFolder)
		if removeErr != nil {
			_, _ = folderMounterSyncOnNode(pod.Spec.NodeName, pod, mountId, prevSpecs, foldermounter.FolderMounterBusyReject)
			return removeErr
		}
		return nil
	}

	folderMounterJobOpMutex.Lock()
	defer folderMounterJobOpMutex.Unlock()

	currentJob, ok := controller.JobRetrieve(job.Id)
	if !ok {
		return util.UserHttpError("Job not found.")
	}
	if currentJob.Status.State != orc.JobStateRunning {
		return util.UserHttpError("Folders can only be detached from running container jobs.")
	}

	existingDynamic := FolderMounterDynamicResources(currentJob)
	nextDynamic := make([]orc.AppParameterValue, 0, len(existingDynamic))
	removed := false

	for _, value := range existingDynamic {
		candidate := folderMounterCleanPath(value.Path)
		sameMountPath := strings.TrimSpace(resource.MountPath) == "" || filepath.Clean(value.MountPath) == filepath.Clean(resource.MountPath)
		if candidate == cleanFolder && sameMountPath {
			removed = true
			continue
		}
		nextDynamic = append(nextDynamic, value)
	}

	if !removed {
		return util.UserHttpError("Only dynamically attached folders can be detached from a running container job.")
	}

	pods, podsErr := folderMounterValidateAndCollectJobPods(currentJob)
	if podsErr != nil {
		return podsErr
	}

	prevResolution := folderMounterResolveJobDynamicMounts(currentJob, existingDynamic)
	nextResolution := folderMounterResolveJobDynamicMounts(currentJob, nextDynamic)
	return folderMounterSyncJobPodsWithRollback(currentJob, pods, prevResolution, nextResolution, true)
}
