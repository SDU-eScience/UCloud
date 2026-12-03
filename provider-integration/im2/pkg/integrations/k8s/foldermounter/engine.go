package foldermounter

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type folderMounterMountEntry struct {
	MountPoint string
	ReadOnly   bool
	NoSuid     bool
	NoDev      bool
	Shared     bool
	FsType     string
}

type folderMounterPersistedState struct {
	Mounts map[string]FolderMounterMountSpec `json:"mounts"`
}

func FolderMounterRunCli(args []string) {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "usage: ucloud folder-mounter <daemon|apply>")
		os.Exit(2)
	}

	switch args[0] {
	case "daemon":
		err := folderMounterRunDaemon()
		if err != nil {
			fmt.Fprintf(os.Stderr, "folder-mounter daemon failed: %v\n", err)
			os.Exit(1)
		}
	case "apply":
		folderMounterRunApply()
	default:
		fmt.Fprintf(os.Stderr, "unknown folder-mounter subcommand: %s\n", args[0])
		os.Exit(2)
	}
}

func folderMounterRunDaemon() error {
	err := os.MkdirAll(FolderMounterMountsRoot, 0755)
	if err != nil {
		return fmt.Errorf("create mounts root: %w", err)
	}

	stateDir := filepath.Join(FolderMounterMountsRoot, FolderMounterStateDirName)
	err = os.MkdirAll(stateDir, 0700)
	if err != nil {
		return fmt.Errorf("create state dir: %w", err)
	}

	storageInfo, err := os.Stat(FolderMounterStorageRoot)
	if err != nil {
		return fmt.Errorf("stat storage root: %w", err)
	}
	if !storageInfo.IsDir() {
		return fmt.Errorf("storage root %s is not a directory", FolderMounterStorageRoot)
	}

	roStorageErr := folderMounterVerifyReadOnlyStorageRoot()
	if roStorageErr != nil {
		return fmt.Errorf("verify read-only storage root: %w", roStorageErr)
	}

	stageErr := folderMounterEnsureStageRoot()
	if stageErr != nil {
		return fmt.Errorf("prepare stage root: %w", stageErr)
	}

	err = os.WriteFile(FolderMounterReadyFile, []byte("ready\n"), 0644)
	if err != nil {
		return fmt.Errorf("write ready file: %w", err)
	}
	defer func() {
		_ = os.Remove(FolderMounterReadyFile)
	}()

	sigChan := make(chan os.Signal, 2)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)
	<-sigChan
	return nil
}

func folderMounterRunApply() {
	var request FolderMounterRequest
	decoder := json.NewDecoder(os.Stdin)
	decodeErr := decoder.Decode(&request)
	if decodeErr != nil {
		folderMounterWriteResponse(FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("decode request: %v", decodeErr),
		})
		os.Exit(1)
	}

	lockFile, lockErr := folderMounterAcquireLock()
	if lockErr != nil {
		folderMounterWriteResponse(FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("acquire lock: %v", lockErr),
		})
		os.Exit(1)
	}
	defer func() {
		_ = unix.Flock(int(lockFile.Fd()), unix.LOCK_UN)
		_ = lockFile.Close()
	}()

	var response FolderMounterResponse
	switch request.Op {
	case FolderMounterOpSync:
		response = folderMounterSync(request)
	case FolderMounterOpCleanup:
		response = folderMounterCleanup(request)
	case FolderMounterOpGc:
		response = folderMounterGc(request)
	default:
		response = FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("unsupported operation %q", request.Op),
		}
	}

	folderMounterWriteResponse(response)
	if !response.Ok {
		os.Exit(1)
	}
}

func folderMounterWriteResponse(response FolderMounterResponse) {
	encoded, err := json.Marshal(response)
	if err != nil {
		fmt.Fprintf(os.Stderr, "encode response: %v\n", err)
		os.Exit(1)
	}
	_, _ = os.Stdout.Write(append(encoded, '\n'))
}

func folderMounterAcquireLock() (*os.File, error) {
	err := os.MkdirAll(FolderMounterMountsRoot, 0755)
	if err != nil {
		return nil, err
	}

	lockPath := filepath.Join(FolderMounterMountsRoot, FolderMounterLockFileName)
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}

	err = unix.Flock(int(file.Fd()), unix.LOCK_EX)
	if err != nil {
		_ = file.Close()
		return nil, err
	}

	return file, nil
}

func folderMounterSync(request FolderMounterRequest) FolderMounterResponse {
	if !folderMounterValidateMountId(request.MountId) {
		return FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("invalid mount id %q", request.MountId),
		}
	}

	desiredByName := make(map[string]FolderMounterMountSpec, len(request.Mounts))
	resolvedSourceFds := make(map[string]int, len(request.Mounts))
	defer func() {
		for _, fd := range resolvedSourceFds {
			_ = unix.Close(fd)
		}
	}()

	verifiedReadOnlyRoot := false
	for _, spec := range request.Mounts {
		if !folderMounterValidateMountName(spec.Name) {
			return FolderMounterResponse{
				Ok:    false,
				Error: fmt.Sprintf("invalid mount name %q", spec.Name),
			}
		}
		if _, duplicate := desiredByName[spec.Name]; duplicate {
			return FolderMounterResponse{
				Ok:    false,
				Error: fmt.Sprintf("duplicate mount name %q", spec.Name),
			}
		}

		storageRoot := FolderMounterStorageRoot
		if spec.ReadOnly {
			if !verifiedReadOnlyRoot {
				roRootErr := folderMounterVerifyReadOnlyStorageRoot()
				if roRootErr != nil {
					return FolderMounterResponse{
						Ok:    false,
						Error: fmt.Sprintf("verify read-only storage root: %v", roRootErr),
					}
				}
				verifiedReadOnlyRoot = true
			}
			storageRoot = FolderMounterStorageReadOnlyRoot
		}

		sourceFd, err := folderMounterOpenSourceDirFd(storageRoot, spec.AllowedRootSubPath, spec.SubPath)
		if err != nil {
			return FolderMounterResponse{
				Ok:    false,
				Error: fmt.Sprintf("resolve source for %q: %v", spec.Name, err),
			}
		}
		desiredByName[spec.Name] = spec
		resolvedSourceFds[spec.Name] = sourceFd
	}

	podDir := filepath.Join(FolderMounterMountsRoot, request.MountId)
	err := os.MkdirAll(podDir, 0755)
	if err != nil {
		return FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("create pod mount dir: %v", err),
		}
	}

	mountEntries, err := folderMounterReadMountInfo()
	if err != nil {
		return FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("read mountinfo: %v", err),
		}
	}

	activeByPath := make(map[string]folderMounterMountEntry)
	podPrefix := podDir + "/"
	for _, entry := range mountEntries {
		if strings.HasPrefix(entry.MountPoint, podPrefix) {
			activeByPath[entry.MountPoint] = entry
		}
	}

	persisted := folderMounterLoadState(request.MountId)
	nextState := folderMounterPersistedState{
		Mounts: make(map[string]FolderMounterMountSpec, len(desiredByName)),
	}

	busyMode := request.BusyMode
	if busyMode == "" {
		busyMode = FolderMounterBusyEvict
	}

	var removed []string
	var busyMounts []FolderMounterBusyMount
	anyRequiresPodKill := false
	totalEvicted := 0

	var activePathsToRemove []string
	for mountPoint := range activeByPath {
		rel := strings.TrimPrefix(mountPoint, podPrefix)
		isTopLevel := !strings.Contains(rel, "/")
		if !isTopLevel {
			continue
		}
		if _, wanted := desiredByName[rel]; !wanted {
			activePathsToRemove = append(activePathsToRemove, mountPoint)
		}
	}
	slices.Sort(activePathsToRemove)
	for _, mountPoint := range activePathsToRemove {
		name := strings.TrimPrefix(mountPoint, podPrefix)
		evicted, busyMount, requiresKill, unmountErr := folderMounterUnmountEnforced(mountPoint, name, request, busyMode)
		totalEvicted += evicted
		if unmountErr != nil {
			return FolderMounterResponse{
				Ok:           false,
				Error:        fmt.Sprintf("unmount %s: %v", mountPoint, unmountErr),
				EvictedCount: totalEvicted,
			}
		}
		if busyMount != nil {
			busyMounts = append(busyMounts, *busyMount)
			if requiresKill {
				anyRequiresPodKill = true
			}
			if busyMode == FolderMounterBusyReject {
				if prevSpec, hadPrev := persisted.Mounts[name]; hadPrev {
					nextState.Mounts[name] = prevSpec
				}
			}
			continue
		}
		_ = os.Remove(mountPoint)
		removed = append(removed, name)
	}

	entries, readErr := os.ReadDir(podDir)
	if readErr == nil {
		for _, dirEntry := range entries {
			name := dirEntry.Name()
			if _, wanted := desiredByName[name]; wanted {
				continue
			}
			stalePath := filepath.Join(podDir, name)
			hasMount, checkErr := folderMounterHasMountsUnder(stalePath)
			if checkErr == nil && !hasMount {
				_ = os.Remove(stalePath)
			}
		}
	}

	var mounted []string
	desiredNames := make([]string, 0, len(desiredByName))
	for name := range desiredByName {
		desiredNames = append(desiredNames, name)
	}
	slices.Sort(desiredNames)

	for _, name := range desiredNames {
		spec := desiredByName[name]
		sourceFd := resolvedSourceFds[name]
		targetPath := filepath.Join(podDir, name)

		activeEntry, isMounted := activeByPath[targetPath]
		prevSpec, hadPrev := persisted.Mounts[name]
		sameSource := isMounted && hadPrev && prevSpec.SubPath == spec.SubPath && prevSpec.AllowedRootSubPath == spec.AllowedRootSubPath

		if sameSource && activeEntry.ReadOnly == spec.ReadOnly && activeEntry.NoSuid && activeEntry.NoDev {
			nextState.Mounts[name] = spec
			mounted = append(mounted, name)
			continue
		}

		if isMounted {
			isUpgrade := sameSource && activeEntry.ReadOnly && !spec.ReadOnly && activeEntry.NoSuid && activeEntry.NoDev
			if isUpgrade {
				strictErr := folderMounterUnmountSubtreeStrict(targetPath)
				if errors.Is(strictErr, unix.EBUSY) {
					nextState.Mounts[name] = prevSpec
					mounted = append(mounted, name)
					continue
				}
				if strictErr != nil {
					return FolderMounterResponse{
						Ok:           false,
						Error:        fmt.Sprintf("unmount upgraded target %s: %v", targetPath, strictErr),
						EvictedCount: totalEvicted,
					}
				}
			} else {
				evicted, busyMount, requiresKill, unmountErr := folderMounterUnmountEnforced(targetPath, name, request, busyMode)
				totalEvicted += evicted
				if unmountErr != nil {
					return FolderMounterResponse{
						Ok:           false,
						Error:        fmt.Sprintf("unmount replaced target %s: %v", targetPath, unmountErr),
						EvictedCount: totalEvicted,
					}
				}
				if busyMount != nil {
					busyMounts = append(busyMounts, *busyMount)
					if requiresKill {
						anyRequiresPodKill = true
					}
					if hadPrev {
						nextState.Mounts[name] = prevSpec
					}
					continue
				}
			}
		}

		targetFd, targetFdErr := folderMounterOpenTargetDirFd(podDir, name)
		if targetFdErr != nil {
			return FolderMounterResponse{
				Ok:           false,
				Error:        fmt.Sprintf("prepare target dir %s: %v", targetPath, targetFdErr),
				EvictedCount: totalEvicted,
			}
		}

		bindErr := folderMounterBindMount(sourceFd, targetFd, targetPath, spec.ReadOnly)
		_ = unix.Close(targetFd)
		if bindErr != nil {
			return FolderMounterResponse{
				Ok:           false,
				Error:        fmt.Sprintf("bind mount %s: %v", name, bindErr),
				EvictedCount: totalEvicted,
			}
		}

		nextState.Mounts[name] = spec
		mounted = append(mounted, name)
	}

	saveErr := folderMounterSaveState(request.MountId, nextState)
	if saveErr != nil {
		return FolderMounterResponse{
			Ok:           false,
			Error:        fmt.Sprintf("save mount state: %v", saveErr),
			EvictedCount: totalEvicted,
		}
	}

	if len(busyMounts) > 0 {
		return FolderMounterResponse{
			Ok:              false,
			Error:           "one or more folders are currently in use",
			Busy:            true,
			RequiresPodKill: anyRequiresPodKill,
			BusyMounts:      busyMounts,
			EvictedCount:    totalEvicted,
			Mounted:         mounted,
			Removed:         removed,
		}
	}

	return FolderMounterResponse{
		Ok:           true,
		EvictedCount: totalEvicted,
		Mounted:      mounted,
		Removed:      removed,
	}
}

func folderMounterCleanup(request FolderMounterRequest) FolderMounterResponse {
	if !folderMounterValidateMountId(request.MountId) {
		return FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("invalid mount id %q", request.MountId),
		}
	}

	err := folderMounterCleanupMountId(request.MountId)
	if err != nil {
		return FolderMounterResponse{
			Ok:    false,
			Error: err.Error(),
		}
	}

	return FolderMounterResponse{
		Ok:              true,
		CleanedMountIds: []string{request.MountId},
	}
}

func folderMounterGc(request FolderMounterRequest) FolderMounterResponse {
	activeSet := make(map[string]struct{}, len(request.ActiveMountIds))
	for _, mountId := range request.ActiveMountIds {
		activeSet[mountId] = struct{}{}
	}

	minAge := time.Duration(request.MinAgeSeconds) * time.Second
	if minAge <= 0 {
		minAge = 60 * time.Second
	}
	cutoff := time.Now().Add(-minAge)

	entries, err := os.ReadDir(FolderMounterMountsRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return FolderMounterResponse{Ok: true}
		}
		return FolderMounterResponse{
			Ok:    false,
			Error: fmt.Sprintf("read mounts root: %v", err),
		}
	}

	var cleaned []string
	for _, entry := range entries {
		name := entry.Name()
		if !folderMounterValidateMountId(name) {
			continue
		}
		if _, isActive := activeSet[name]; isActive {
			continue
		}

		info, statErr := entry.Info()
		if statErr == nil && info.ModTime().After(cutoff) {
			continue
		}

		cleanupErr := folderMounterCleanupMountId(name)
		if cleanupErr != nil {
			return FolderMounterResponse{
				Ok:    false,
				Error: fmt.Sprintf("gc %s: %v", name, cleanupErr),
			}
		}
		cleaned = append(cleaned, name)
	}

	return FolderMounterResponse{
		Ok:              true,
		CleanedMountIds: cleaned,
	}
}

func folderMounterCleanupMountId(mountId string) error {
	podDir := filepath.Join(FolderMounterMountsRoot, mountId)
	err := folderMounterUnmountSubtree(podDir)
	if err != nil {
		return fmt.Errorf("unmount %s: %w", podDir, err)
	}

	hasRemaining, err := folderMounterHasMountsUnder(podDir)
	if err != nil {
		return fmt.Errorf("verify unmount %s: %w", podDir, err)
	}
	if hasRemaining {
		return fmt.Errorf("refusing to remove %s: mounts still active", podDir)
	}

	err = os.RemoveAll(podDir)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", podDir, err)
	}

	statePath := folderMounterStatePath(mountId)
	_ = os.Remove(statePath)
	return nil
}

func folderMounterBindMount(sourceFd int, targetFd int, target string, readOnly bool) error {
	treeFd, openErr := unix.OpenTree(sourceFd, "", unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC|unix.AT_EMPTY_PATH)
	if openErr == nil {
		defer func() {
			_ = unix.Close(treeFd)
		}()

		attrSet := uint64(unix.MOUNT_ATTR_NOSUID | unix.MOUNT_ATTR_NODEV)
		if readOnly {
			attrSet |= unix.MOUNT_ATTR_RDONLY
		}
		attr := unix.MountAttr{
			Attr_set: attrSet,
		}

		setattrErr := unix.MountSetattr(treeFd, "", unix.AT_EMPTY_PATH, &attr)
		if setattrErr == nil {
			moveErr := unix.MoveMount(treeFd, "", targetFd, "", unix.MOVE_MOUNT_F_EMPTY_PATH|unix.MOVE_MOUNT_T_EMPTY_PATH)
			if moveErr == nil {
				verifyErr := folderMounterVerifyMountFlags(target, readOnly)
				if verifyErr != nil {
					_ = unix.Unmount(target, unix.MNT_DETACH)
					return verifyErr
				}
				return nil
			}
			isUnsupported := errors.Is(moveErr, unix.ENOSYS) || errors.Is(moveErr, unix.EINVAL) || errors.Is(moveErr, unix.EOPNOTSUPP)
			if !isUnsupported {
				return moveErr
			}
		} else {
			isUnsupported := errors.Is(setattrErr, unix.ENOSYS) || errors.Is(setattrErr, unix.EINVAL) || errors.Is(setattrErr, unix.EOPNOTSUPP)
			if !isUnsupported {
				return setattrErr
			}
		}
	} else {
		isUnsupported := errors.Is(openErr, unix.ENOSYS) || errors.Is(openErr, unix.EINVAL) || errors.Is(openErr, unix.EOPNOTSUPP)
		if !isUnsupported {
			return openErr
		}
	}

	stageErr := folderMounterBindMountViaStage(sourceFd, targetFd, readOnly)
	if stageErr != nil {
		return stageErr
	}

	verifyErr := folderMounterVerifyMountFlags(target, readOnly)
	if verifyErr != nil {
		_ = unix.Unmount(target, unix.MNT_DETACH)
		return verifyErr
	}
	return nil
}

func folderMounterBindMountViaStage(sourceFd int, targetFd int, readOnly bool) error {
	stageRootErr := folderMounterEnsureStageRoot()
	if stageRootErr != nil {
		return stageRootErr
	}

	stageDir, mkdirErr := os.MkdirTemp(FolderMounterStageRoot, "stage-")
	if mkdirErr != nil {
		return fmt.Errorf("create stage dir: %w", mkdirErr)
	}
	moved := false
	defer func() {
		if !moved {
			_ = unix.Unmount(stageDir, unix.MNT_DETACH)
		}
		_ = os.Remove(stageDir)
	}()

	sourceFdPath := fmt.Sprintf("/proc/self/fd/%d", sourceFd)
	bindErr := unix.Mount(sourceFdPath, stageDir, "", unix.MS_BIND, "")
	if bindErr != nil {
		return bindErr
	}

	privErr := unix.Mount("", stageDir, "", unix.MS_PRIVATE, "")
	if privErr != nil {
		return fmt.Errorf("make staged mount private: %w", privErr)
	}

	remountErr := folderMounterRemountFlags(stageDir, readOnly)
	if remountErr != nil {
		return remountErr
	}

	preMoveVerifyErr := folderMounterVerifyMountFlags(stageDir, readOnly)
	if preMoveVerifyErr != nil {
		return preMoveVerifyErr
	}

	targetFdPath := fmt.Sprintf("/proc/self/fd/%d", targetFd)
	moveErr := unix.Mount(stageDir, targetFdPath, "", unix.MS_MOVE, "")
	if moveErr != nil {
		return moveErr
	}
	moved = true
	return nil
}

func folderMounterEnsureStageRoot() error {
	mkdirErr := os.MkdirAll(FolderMounterStageRoot, 0700)
	if mkdirErr != nil {
		return mkdirErr
	}

	entry, found, err := folderMounterFindMountEntry(FolderMounterStageRoot)
	if err != nil {
		return err
	}
	if !found || entry.FsType != "tmpfs" {
		mountErr := unix.Mount(
			"tmpfs",
			FolderMounterStageRoot,
			"tmpfs",
			unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC,
			"mode=0700,size=16m",
		)
		if mountErr != nil {
			return fmt.Errorf("mount private stage tmpfs: %w", mountErr)
		}
	}

	privErr := unix.Mount("", FolderMounterStageRoot, "", unix.MS_PRIVATE, "")
	if privErr != nil {
		return fmt.Errorf("make stage root private: %w", privErr)
	}

	verified, verifiedFound, verifyErr := folderMounterFindMountEntry(FolderMounterStageRoot)
	if verifyErr != nil {
		return verifyErr
	}
	if !verifiedFound || verified.FsType != "tmpfs" || verified.Shared {
		return fmt.Errorf("stage root %s is not a private tmpfs mount", FolderMounterStageRoot)
	}
	return nil
}

func folderMounterVerifyReadOnlyStorageRoot() error {
	info, err := os.Stat(FolderMounterStorageReadOnlyRoot)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("read-only storage root %s is not a directory", FolderMounterStorageReadOnlyRoot)
	}

	entry, found, err := folderMounterFindMountEntry(FolderMounterStorageReadOnlyRoot)
	if err != nil {
		return err
	}
	if !found || !entry.ReadOnly {
		return fmt.Errorf("read-only storage root %s is not mounted read-only", FolderMounterStorageReadOnlyRoot)
	}
	return nil
}

func folderMounterVerifyMountFlags(target string, expectReadOnly bool) error {
	entry, found, err := folderMounterFindMountEntry(target)
	if err != nil {
		return err
	}
	if !found {
		return fmt.Errorf("mount %s not found in mountinfo after attach", target)
	}
	if expectReadOnly && !entry.ReadOnly {
		return fmt.Errorf("mount %s is not read-only", target)
	}
	if !entry.NoSuid {
		return fmt.Errorf("mount %s is missing nosuid", target)
	}
	if !entry.NoDev {
		return fmt.Errorf("mount %s is missing nodev", target)
	}
	return nil
}

func folderMounterFindMountEntry(mountPoint string) (folderMounterMountEntry, bool, error) {
	entries, err := folderMounterReadMountInfo()
	if err != nil {
		return folderMounterMountEntry{}, false, err
	}

	var matched folderMounterMountEntry
	found := false
	for _, entry := range entries {
		if entry.MountPoint == mountPoint {
			matched = entry
			found = true
		}
	}
	return matched, found, nil
}

func folderMounterRemountFlags(target string, readOnly bool) error {
	flags := uintptr(unix.MS_BIND | unix.MS_REMOUNT | unix.MS_NOSUID | unix.MS_NODEV)
	if readOnly {
		flags |= unix.MS_RDONLY
	}
	return unix.Mount("", target, "", flags, "")
}

func folderMounterUnmountSubtreeWithFlags(rootPath string, flags int) error {
	entries, err := folderMounterReadMountInfo()
	if err != nil {
		return err
	}

	prefix := rootPath + "/"
	var targets []string
	for _, entry := range entries {
		isMatch := entry.MountPoint == rootPath || strings.HasPrefix(entry.MountPoint, prefix)
		if isMatch {
			targets = append(targets, entry.MountPoint)
		}
	}

	slices.SortFunc(targets, func(a string, b string) int {
		if len(a) != len(b) {
			return len(b) - len(a)
		}
		return strings.Compare(b, a)
	})

	for _, target := range targets {
		unmountErr := unix.Unmount(target, flags)
		if unmountErr != nil && !errors.Is(unmountErr, unix.EINVAL) && !errors.Is(unmountErr, unix.ENOENT) {
			return unmountErr
		}
	}

	return nil
}

func folderMounterUnmountSubtreeStrict(rootPath string) error {
	return folderMounterUnmountSubtreeWithFlags(rootPath, 0)
}

func folderMounterUnmountSubtree(rootPath string) error {
	strictErr := folderMounterUnmountSubtreeStrict(rootPath)
	if strictErr == nil || !errors.Is(strictErr, unix.EBUSY) {
		return strictErr
	}
	return folderMounterUnmountSubtreeWithFlags(rootPath, unix.MNT_DETACH)
}

func folderMounterUnmountEnforced(
	mountPoint string,
	mountName string,
	request FolderMounterRequest,
	busyMode string,
) (int, *FolderMounterBusyMount, bool, error) {
	strictErr := folderMounterUnmountSubtreeStrict(mountPoint)
	if strictErr == nil {
		return 0, nil, false, nil
	}
	if !errors.Is(strictErr, unix.EBUSY) {
		return 0, nil, false, strictErr
	}

	if busyMode == FolderMounterBusyDetach {
		detachErr := folderMounterUnmountSubtreeWithFlags(mountPoint, unix.MNT_DETACH)
		return 0, nil, false, detachErr
	}

	cgroupDir := folderMounterFindContainerCgroupDir(request.PodUid, request.ContainerId)

	if busyMode == FolderMounterBusyReject {
		pids := folderMounterListPodPids(cgroupDir, request.PodUid, request.ContainerId)
		holders := folderMounterInspectMountHolders(pids, mountName)
		return 0, &FolderMounterBusyMount{
			Name:      mountName,
			Processes: holders,
		}, false, nil
	}

	totalEvicted := 0
	var lastHolders []FolderMounterBusyProcess

	for attempt := 0; attempt < 2; attempt++ {
		evictedNow, pid1Busy, holders := folderMounterEvictMountHolders(
			cgroupDir,
			request.PodUid,
			request.ContainerId,
			mountName,
		)
		totalEvicted += evictedNow
		lastHolders = holders

		if pid1Busy {
			_ = folderMounterUnmountSubtreeWithFlags(mountPoint, unix.MNT_DETACH)
			return totalEvicted, &FolderMounterBusyMount{
				Name:      mountName,
				Processes: holders,
			}, true, nil
		}

		retryErr := folderMounterUnmountSubtreeStrict(mountPoint)
		if retryErr == nil {
			return totalEvicted, nil, false, nil
		}
		if !errors.Is(retryErr, unix.EBUSY) {
			return totalEvicted, nil, false, retryErr
		}
		if evictedNow == 0 {
			break
		}
	}

	_ = folderMounterUnmountSubtreeWithFlags(mountPoint, unix.MNT_DETACH)
	return totalEvicted, &FolderMounterBusyMount{
		Name:      mountName,
		Processes: lastHolders,
	}, true, nil
}

func folderMounterHasMountsUnder(rootPath string) (bool, error) {
	entries, err := folderMounterReadMountInfo()
	if err != nil {
		return true, err
	}

	prefix := rootPath + "/"
	for _, entry := range entries {
		if entry.MountPoint == rootPath || strings.HasPrefix(entry.MountPoint, prefix) {
			return true, nil
		}
	}
	return false, nil
}

func folderMounterReadMountInfo() ([]folderMounterMountEntry, error) {
	file, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = file.Close()
	}()

	var entries []folderMounterMountEntry
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)

	for scanner.Scan() {
		line := scanner.Text()
		fields := strings.Split(line, " ")
		if len(fields) < 6 {
			continue
		}

		mountPoint := folderMounterUnescapeMountPath(fields[4])
		mountOptions := strings.Split(fields[5], ",")
		readOnly := slices.Contains(mountOptions, "ro")
		noSuid := slices.Contains(mountOptions, "nosuid")
		noDev := slices.Contains(mountOptions, "nodev")
		shared := false
		fsType := ""

		sepIdx := -1
		for i := 6; i < len(fields); i++ {
			if fields[i] == "-" {
				sepIdx = i
				break
			}
			if strings.HasPrefix(fields[i], "shared:") {
				shared = true
			}
		}
		if sepIdx >= 0 && sepIdx+1 < len(fields) {
			fsType = fields[sepIdx+1]
		}

		entries = append(entries, folderMounterMountEntry{
			MountPoint: mountPoint,
			ReadOnly:   readOnly,
			NoSuid:     noSuid,
			NoDev:      noDev,
			Shared:     shared,
			FsType:     fsType,
		})
	}

	scanErr := scanner.Err()
	if scanErr != nil {
		return nil, scanErr
	}
	return entries, nil
}

func folderMounterUnescapeMountPath(raw string) string {
	if !strings.ContainsRune(raw, '\\') {
		return raw
	}

	var builder strings.Builder
	builder.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+3 < len(raw) {
			octal := raw[i+1 : i+4]
			parsed, err := strconv.ParseUint(octal, 8, 8)
			if err == nil {
				builder.WriteByte(byte(parsed))
				i += 3
				continue
			}
		}
		builder.WriteByte(raw[i])
	}
	return builder.String()
}

func folderMounterOpenSourceDirFd(storageRoot string, allowedRootSubPath string, subPath string) (int, error) {
	allowedParts, err := folderMounterSplitSafeSubPath(allowedRootSubPath)
	if err != nil {
		return -1, fmt.Errorf("invalid allowedRootSubPath: %w", err)
	}

	parts, err := folderMounterSplitSafeSubPath(subPath)
	if err != nil {
		return -1, fmt.Errorf("invalid subPath: %w", err)
	}

	if len(parts) < len(allowedParts) {
		return -1, fmt.Errorf("source path escapes allowed drive root")
	}
	for i, allowedPart := range allowedParts {
		if parts[i] != allowedPart {
			return -1, fmt.Errorf("source path escapes allowed drive root")
		}
	}

	openFlags := unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	curFd, err := unix.Open(storageRoot, openFlags, 0)
	if err != nil {
		return -1, fmt.Errorf("open storage root %s: %w", storageRoot, err)
	}
	dirErr := folderMounterAssertDirFd(curFd, storageRoot)
	if dirErr != nil {
		_ = unix.Close(curFd)
		return -1, dirErr
	}

	for _, part := range parts {
		nextFd, openErr := unix.Openat(curFd, part, openFlags, 0)
		_ = unix.Close(curFd)
		if openErr != nil {
			if errors.Is(openErr, unix.ELOOP) || errors.Is(openErr, unix.ENOTDIR) {
				return -1, fmt.Errorf("path component %q is a symlink or not a directory: %w", part, openErr)
			}
			return -1, fmt.Errorf("open path component %q: %w", part, openErr)
		}

		nextDirErr := folderMounterAssertDirFd(nextFd, part)
		if nextDirErr != nil {
			_ = unix.Close(nextFd)
			return -1, nextDirErr
		}
		curFd = nextFd
	}

	return curFd, nil
}

func folderMounterOpenTargetDirFd(podDir string, name string) (int, error) {
	openFlags := unix.O_PATH | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	podDirFd, err := unix.Open(podDir, openFlags, 0)
	if err != nil {
		return -1, fmt.Errorf("open pod mount dir %s: %w", podDir, err)
	}
	defer func() {
		_ = unix.Close(podDirFd)
	}()

	podDirErr := folderMounterAssertDirFd(podDirFd, podDir)
	if podDirErr != nil {
		return -1, podDirErr
	}

	mkdirErr := unix.Mkdirat(podDirFd, name, 0755)
	if mkdirErr != nil && !errors.Is(mkdirErr, unix.EEXIST) {
		return -1, fmt.Errorf("create target dir %s: %w", name, mkdirErr)
	}

	targetFd, openErr := unix.Openat(podDirFd, name, openFlags, 0)
	if openErr != nil {
		if errors.Is(openErr, unix.ELOOP) || errors.Is(openErr, unix.ENOTDIR) {
			return -1, fmt.Errorf("target %q is a symlink or not a directory: %w", name, openErr)
		}
		return -1, fmt.Errorf("open target dir %s: %w", name, openErr)
	}

	targetDirErr := folderMounterAssertDirFd(targetFd, name)
	if targetDirErr != nil {
		_ = unix.Close(targetFd)
		return -1, targetDirErr
	}
	return targetFd, nil
}

func folderMounterAssertDirFd(fd int, label string) error {
	var stat unix.Stat_t
	err := unix.Fstat(fd, &stat)
	if err != nil {
		return fmt.Errorf("stat %q: %w", label, err)
	}
	if (stat.Mode & unix.S_IFMT) != unix.S_IFDIR {
		return fmt.Errorf("path %q is not a directory", label)
	}
	return nil
}

func folderMounterSplitSafeSubPath(subPath string) ([]string, error) {
	if subPath == "" || strings.HasPrefix(subPath, "/") || strings.ContainsRune(subPath, '\x00') {
		return nil, fmt.Errorf("invalid path %q", subPath)
	}

	parts := strings.Split(subPath, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, fmt.Errorf("invalid path component %q", part)
		}
	}

	return parts, nil
}

func folderMounterValidateMountId(mountId string) bool {
	if len(mountId) == 0 || len(mountId) > 128 {
		return false
	}
	if mountId == FolderMounterStateDirName || mountId == FolderMounterLockFileName {
		return false
	}

	for i := 0; i < len(mountId); i++ {
		ch := mountId[i]
		isLower := ch >= 'a' && ch <= 'z'
		isUpper := ch >= 'A' && ch <= 'Z'
		isDigit := ch >= '0' && ch <= '9'
		isPunct := ch == '-' || ch == '_' || ch == '.'
		if i == 0 && !isLower && !isUpper && !isDigit {
			return false
		}
		if !isLower && !isUpper && !isDigit && !isPunct {
			return false
		}
	}
	return true
}

func folderMounterValidateMountName(name string) bool {
	if len(name) == 0 || len(name) > 255 {
		return false
	}
	if name == "." || name == ".." {
		return false
	}
	if strings.HasPrefix(name, ".ucloud") {
		return false
	}
	if strings.ContainsRune(name, '/') || strings.ContainsRune(name, '\x00') {
		return false
	}
	return true
}

func folderMounterStatePath(mountId string) string {
	return filepath.Join(FolderMounterMountsRoot, FolderMounterStateDirName, mountId+".json")
}

func folderMounterLoadState(mountId string) folderMounterPersistedState {
	result := folderMounterPersistedState{
		Mounts: map[string]FolderMounterMountSpec{},
	}

	raw, err := os.ReadFile(folderMounterStatePath(mountId))
	if err != nil {
		return result
	}

	var parsed folderMounterPersistedState
	unmarshalErr := json.Unmarshal(raw, &parsed)
	if unmarshalErr != nil || parsed.Mounts == nil {
		return result
	}
	return parsed
}

func folderMounterSaveState(mountId string, state folderMounterPersistedState) error {
	stateDir := filepath.Join(FolderMounterMountsRoot, FolderMounterStateDirName)
	err := os.MkdirAll(stateDir, 0700)
	if err != nil {
		return err
	}

	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}

	target := folderMounterStatePath(mountId)
	temp := target + ".tmp"
	err = os.WriteFile(temp, encoded, 0600)
	if err != nil {
		return err
	}
	return os.Rename(temp, target)
}
