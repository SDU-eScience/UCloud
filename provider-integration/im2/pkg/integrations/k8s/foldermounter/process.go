package foldermounter

import (
	"bufio"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	folderMounterFreezeTimeout  = 1500 * time.Millisecond
	folderMounterKillWaitPeriod = 2 * time.Second
)

func folderMounterPodUidTokens(podUid string) (string, string) {
	trimmed := strings.TrimSpace(podUid)
	if trimmed == "" {
		return "", ""
	}
	hyphen := "pod" + trimmed
	underscore := "pod" + strings.ReplaceAll(trimmed, "-", "_")
	return hyphen, underscore
}

func folderMounterFindContainerCgroupDir(podUid string, containerId string) string {
	hyphen, underscore := folderMounterPodUidTokens(podUid)
	if hyphen == "" {
		return ""
	}

	info, err := os.Stat(FolderMounterCgroupRoot)
	if err != nil || !info.IsDir() {
		return ""
	}

	trimmedCid := strings.TrimSpace(containerId)
	podDirMatch := ""
	exactContainerMatch := ""

	_ = filepath.WalkDir(FolderMounterCgroupRoot, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || !entry.IsDir() {
			return nil
		}
		if exactContainerMatch != "" {
			return filepath.SkipAll
		}

		matchesPod := strings.Contains(path, hyphen) || strings.Contains(path, underscore)
		if !matchesPod {
			return nil
		}

		procsPath := filepath.Join(path, "cgroup.procs")
		_, procsErr := os.Stat(procsPath)
		if procsErr != nil {
			return nil
		}

		if trimmedCid != "" && strings.Contains(path, trimmedCid) {
			exactContainerMatch = path
			return filepath.SkipAll
		}
		if podDirMatch == "" {
			podDirMatch = path
		}
		return nil
	})

	if exactContainerMatch != "" {
		return exactContainerMatch
	}
	return podDirMatch
}

func folderMounterFreezeCgroup(cgroupDir string) func() {
	noop := func() {}
	if cgroupDir == "" {
		return noop
	}

	freezePath := filepath.Join(cgroupDir, "cgroup.freeze")
	eventsPath := filepath.Join(cgroupDir, "cgroup.events")

	writeErr := os.WriteFile(freezePath, []byte("1\n"), 0644)
	if writeErr != nil {
		return noop
	}

	var once sync.Once
	unfreeze := func() {
		once.Do(func() {
			_ = os.WriteFile(freezePath, []byte("0\n"), 0644)
		})
	}

	deadline := time.Now().Add(folderMounterFreezeTimeout)
	for time.Now().Before(deadline) {
		raw, readErr := os.ReadFile(eventsPath)
		if readErr == nil && strings.Contains(string(raw), "frozen 1") {
			return unfreeze
		}
		time.Sleep(10 * time.Millisecond)
	}

	return unfreeze
}

func folderMounterReadCgroupProcs(cgroupDir string) []int {
	if cgroupDir == "" {
		return nil
	}

	selfPid := os.Getpid()
	seen := map[int]struct{}{}
	var pids []int

	_ = filepath.WalkDir(cgroupDir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil || entry.IsDir() || entry.Name() != "cgroup.procs" {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" {
				continue
			}
			pid, parseErr := strconv.Atoi(trimmed)
			if parseErr != nil || pid <= 1 || pid == selfPid {
				continue
			}
			if _, dup := seen[pid]; dup {
				continue
			}
			seen[pid] = struct{}{}
			pids = append(pids, pid)
		}
		return nil
	})

	slices.Sort(pids)
	return pids
}

// folderMounterListPodPids returns host PIDs belonging to the target container.
//
// When the container's cgroup directory is resolved under /host/sys/fs/cgroup,
// PIDs are read directly from its cgroup.procs files. If the cgroup directory
// cannot be located (for example, when /host/sys/fs/cgroup is unavailable or
// uses an unexpected layout), this function falls back to scanning
// /proc/<pid>/cgroup entries matching the pod UID and container ID.
func folderMounterListPodPids(cgroupDir string, podUid string, containerId string) []int {
	if cgroupDir != "" {
		return folderMounterReadCgroupProcs(cgroupDir)
	}

	hyphen, underscore := folderMounterPodUidTokens(podUid)
	if hyphen == "" {
		return nil
	}

	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil
	}

	selfPid := os.Getpid()
	trimmedCid := strings.TrimSpace(containerId)
	var pids []int

	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		pid, parseErr := strconv.Atoi(entry.Name())
		if parseErr != nil || pid <= 1 || pid == selfPid {
			continue
		}

		raw, readErr := os.ReadFile(filepath.Join("/proc", entry.Name(), "cgroup"))
		if readErr != nil {
			continue
		}
		content := string(raw)
		matchesPod := strings.Contains(content, hyphen) || strings.Contains(content, underscore)
		if !matchesPod {
			continue
		}
		if trimmedCid != "" && !strings.Contains(content, trimmedCid) {
			continue
		}
		pids = append(pids, pid)
	}

	slices.Sort(pids)
	return pids
}

func folderMounterFindContainerMountIds(pids []int, mountName string) map[string]struct{} {
	mountIds := map[string]struct{}{}
	target := filepath.Join(FolderMounterContainerMountRoot, mountName)
	prefix := target + "/"

	for _, pid := range pids {
		mountInfoPath := filepath.Join("/proc", strconv.Itoa(pid), "mountinfo")
		file, err := os.Open(mountInfoPath)
		if err != nil {
			continue
		}

		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 64*1024), 1024*1024)
		for scanner.Scan() {
			fields := strings.Split(scanner.Text(), " ")
			if len(fields) < 5 {
				continue
			}
			mountPoint := folderMounterUnescapeMountPath(fields[4])
			if mountPoint == target || strings.HasPrefix(mountPoint, prefix) {
				mountIds[fields[0]] = struct{}{}
			}
		}
		_ = file.Close()
	}

	return mountIds
}

// folderMounterPathMatchesMount reports whether a procfs path refers to target
// or a descendant path. Linux appends " (deleted)" to /proc/<pid>/fd, cwd,
// root, and maps entries for unlinked files or directories that still keep a
// mount busy.
func folderMounterPathMatchesMount(candidate string, target string, prefix string) bool {
	trimmed := strings.TrimSuffix(strings.TrimSpace(candidate), " (deleted)")
	return trimmed == target || strings.HasPrefix(trimmed, prefix)
}

func folderMounterReadFdMountId(fdInfoPath string) string {
	raw, err := os.ReadFile(fdInfoPath)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if value, ok := strings.CutPrefix(line, "mnt_id:"); ok {
			return strings.TrimSpace(value)
		}
	}
	return ""
}

func folderMounterPidIsContainerPid1(pid int) bool {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "status"))
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(raw), "\n") {
		value, ok := strings.CutPrefix(line, "NSpid:")
		if !ok {
			continue
		}
		fields := strings.Fields(value)
		if len(fields) >= 2 && fields[len(fields)-1] == "1" {
			return true
		}
		return false
	}
	return false
}

func folderMounterReadPidComm(pid int) string {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "comm"))
	if err != nil {
		return "process"
	}
	name := strings.TrimSpace(string(raw))
	if name == "" {
		return "process"
	}
	return name
}

func folderMounterPidIsGoneOrZombie(pid int) bool {
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(pid), "status"))
	if err != nil {
		return true
	}
	for _, line := range strings.Split(string(raw), "\n") {
		value, ok := strings.CutPrefix(line, "State:")
		if !ok {
			continue
		}
		fields := strings.Fields(value)
		if len(fields) > 0 && (fields[0] == "Z" || fields[0] == "X") {
			return true
		}
		return false
	}
	return false
}

func folderMounterInspectMountHolders(pids []int, mountName string) []FolderMounterBusyProcess {
	if len(pids) == 0 {
		return nil
	}

	mountIds := folderMounterFindContainerMountIds(pids, mountName)
	target := filepath.Join(FolderMounterContainerMountRoot, mountName)
	prefix := target + "/"
	var holders []FolderMounterBusyProcess

	for _, pid := range pids {
		pidDir := filepath.Join("/proc", strconv.Itoa(pid))
		usage := ""

		fdEntries, fdErr := os.ReadDir(filepath.Join(pidDir, "fd"))
		if fdErr == nil {
			for _, fdEntry := range fdEntries {
				fdName := fdEntry.Name()
				if len(mountIds) > 0 {
					mntId := folderMounterReadFdMountId(filepath.Join(pidDir, "fdinfo", fdName))
					if _, matched := mountIds[mntId]; matched {
						usage = "open file"
						break
					}
				}
				linkTarget, linkErr := os.Readlink(filepath.Join(pidDir, "fd", fdName))
				if linkErr == nil && folderMounterPathMatchesMount(linkTarget, target, prefix) {
					usage = "open file"
					break
				}
			}
		}

		if usage == "" {
			cwdTarget, cwdErr := os.Readlink(filepath.Join(pidDir, "cwd"))
			if cwdErr == nil && folderMounterPathMatchesMount(cwdTarget, target, prefix) {
				usage = "working directory"
			}
		}

		if usage == "" {
			rootTarget, rootErr := os.Readlink(filepath.Join(pidDir, "root"))
			if rootErr == nil && folderMounterPathMatchesMount(rootTarget, target, prefix) {
				usage = "root directory"
			}
		}

		if usage == "" {
			mapsFile, mapsErr := os.Open(filepath.Join(pidDir, "maps"))
			if mapsErr == nil {
				scanner := bufio.NewScanner(mapsFile)
				scanner.Buffer(make([]byte, 32*1024), 512*1024)
				for scanner.Scan() {
					line := scanner.Text()
					pathIdx := strings.IndexByte(line, '/')
					if pathIdx >= 0 && folderMounterPathMatchesMount(line[pathIdx:], target, prefix) {
						usage = "memory-mapped file"
						break
					}
				}
				_ = mapsFile.Close()
			}
		}

		if usage == "" {
			continue
		}

		holders = append(holders, FolderMounterBusyProcess{
			Pid:     pid,
			Command: folderMounterReadPidComm(pid),
			Usage:   usage,
			IsPid1:  folderMounterPidIsContainerPid1(pid),
		})
	}

	slices.SortFunc(holders, func(a FolderMounterBusyProcess, b FolderMounterBusyProcess) int {
		return a.Pid - b.Pid
	})
	return holders
}

func folderMounterEvictMountHolders(
	cgroupDir string,
	podUid string,
	containerId string,
	mountName string,
) (int, bool, []FolderMounterBusyProcess) {
	unfreeze := folderMounterFreezeCgroup(cgroupDir)
	defer unfreeze()

	pids := folderMounterListPodPids(cgroupDir, podUid, containerId)
	holders := folderMounterInspectMountHolders(pids, mountName)
	if len(holders) == 0 {
		return 0, false, nil
	}

	for _, holder := range holders {
		if holder.IsPid1 {
			return 0, true, holders
		}
	}

	signaled := make([]int, 0, len(holders))
	for _, holder := range holders {
		killErr := unix.Kill(holder.Pid, unix.SIGKILL)
		if killErr == nil || errors.Is(killErr, unix.ESRCH) {
			signaled = append(signaled, holder.Pid)
		}
	}

	unfreeze()

	deadline := time.Now().Add(folderMounterKillWaitPeriod)
	for time.Now().Before(deadline) {
		allGone := true
		for _, pid := range signaled {
			if !folderMounterPidIsGoneOrZombie(pid) {
				allGone = false
				break
			}
		}
		if allGone {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}

	return len(signaled), false, holders
}
