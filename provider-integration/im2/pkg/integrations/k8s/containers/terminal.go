package containers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	core "k8s.io/api/core/v1"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/remotecommand"
	"ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/shared"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

type shellResizeQueue struct {
	channel chan remotecommand.TerminalSize
}

func (t *shellResizeQueue) Next() *remotecommand.TerminalSize {
	next, ok := <-t.channel
	if !ok {
		return nil
	} else {
		return &next
	}
}

func handleShell(session *controller.ShellSession, cols int, rows int) {
	isNewSession := true
	for util.IsAlive && session.Alive {
		allowRetry := handleShellNoRetry(session, cols, rows, isNewSession)
		isNewSession = false

		if allowRetry {
			if session.Alive && util.IsAlive && session.Folder != "" {
				owner := orc.ResourceOwner{CreatedBy: session.UCloudUsername}
				config := controller.IAppRetrieveConfiguration(integratedTerminalAppName, owner)
				if config.Present {
					job, ok := controller.JobRetrieve(config.Value.JobId)
					if ok && !job.Status.State.IsFinal() {
						continue
					}
				}
			}
		}

		break
	}
}

func handleShellNoRetry(session *controller.ShellSession, cols int, rows int, isNewSession bool) bool {
	jobId := ""
	rank := 0
	waitForJob := false
	targetFolder := ""
	useDynamicFolderMounts := false
	lastActivity := &atomic.Int64{}
	var sandbox *shared.TerminalSandbox

	if session.Folder != "" {
		if filesystem.UCloudPathIsSensitive(session.Folder) {
			session.EmitData([]byte("Folder shells are not supported for sensitive projects.\r\n"))
			return false
		}

		targetFolder = filepath.Clean("/" + strings.TrimLeft(session.Folder, "/"))
		owner := orc.ResourceOwner{CreatedBy: session.UCloudUsername}
		foldersToAdd := []string{targetFolder}

		existingConfig := controller.IAppRetrieveConfiguration(integratedTerminalAppName, owner)
		if existingConfig.Present {
			var parsed integratedSandboxConfig
			unmarshalErr := json.Unmarshal(existingConfig.Value.Configuration, &parsed)
			if unmarshalErr == nil {
				for _, existing := range parsed.Folders {
					cleanExisting := filepath.Clean("/" + strings.TrimLeft(existing, "/"))
					isCovered := targetFolder == cleanExisting || strings.HasPrefix(targetFolder, cleanExisting+"/")
					if isCovered {
						foldersToAdd = nil
						break
					}
				}
			}
		}

		var err *util.HttpError
		sandbox, err = shared.TerminalOpen(owner, foldersToAdd)
		if err != nil {
			log.Info("Failure while configuring integrated terminal: %s", err)
			session.EmitData([]byte(fmt.Sprintf("Unable to open terminal: %s\r\n", err.Why)))
			return false
		}

		jobId = sandbox.JobId
		rank = 0
		waitForJob = true

		lastActivity.Store(time.Now().UnixMilli())
	} else {
		var err *util.HttpError
		sandbox, err = shared.TerminalOpenToJob(session.Job.Id, util.OptValue(session.Rank))
		if err != nil {
			log.Info("Failure while configuring integrated terminal: %s", err)
			return false
		}

		jobId = sandbox.JobId
		rank = session.Rank
		waitForJob = false
	}

	if isNewSession {
		lastActivity.Store(time.Now().UnixMilli())
	}

	podName := idAndRankToPodName(jobId, rank)

	if waitForJob {
		clearScreen := []byte("\033[2J\033[H") // ANSI escape code to clear and move to start
		spinner := []string{".", ":", ":", "."}

		waitCount := 0
		for util.IsAlive && session.Alive {
			job, ok := controller.JobRetrieve(jobId)
			if !ok {
				log.Info("No longer able to see integrated terminal job while waiting for it!")
				session.EmitData([]byte("Job is no longer known - Internal error?"))
				return false
			}

			if !isNewSession && time.Now().Sub(time.UnixMilli(lastActivity.Load())) > itermInactivityDuration {
				session.EmitData(clearScreen)
				session.EmitData([]byte("Your session has expired. Please open a new one.\r\n"))
				return false
			}

			if job.Status.State.IsFinal() {
				session.EmitData(clearScreen)
				session.EmitData([]byte("Job is no longer available - Internal error?"))
				return false
			}

			if reason := shared.IsJobLocked(job); reason.Present {
				session.EmitData(clearScreen)
				session.EmitData([]byte(fmt.Sprintf("Unable to open a new terminal: %s.\r\n", reason.Value.Reason)))
				return false
			}

			if job.Status.State == orc.JobStateRunning {
				if session.Folder != "" {
					// NOTE(Dan): The following check ensures that this terminal session does not start before the
					// folder requested is actually ready. We do this by retrieving the latest iapp configuration and
					// checking if the handler believes that this is configuration is sufficient for it to run.
					kctx, kcancel := context.WithTimeout(context.Background(), 3*time.Second)
					pod, err := K8sClient.CoreV1().Pods(Namespace).Get(kctx, podName, meta.GetOptions{})
					kcancel()

					if err == nil {
						activeIApps := controller.IAppRetrieveAllByJobId()
						iappConfig, iappOk := activeIApps[job.Id]
						handler, handlerOk := IApps[integratedTerminalAppName]

						shouldRun := handlerOk &&
							iappOk &&
							iappPodShouldRun(handler, job, iappConfig, pod) &&
							pod.Annotations[IAppAnnotationEtag] == iappConfig.ETag

						if shouldRun {
							useDynamicFolderMounts = pod.Annotations[FolderMounterAnnotationMountId] != ""
							break
						}
					}
				} else {
					break
				}
			}

			if waitCount%(len(spinner)*10) == 0 {
				if waitCount != 0 {
					session.EmitData([]byte("\r\n"))
				} else {
					session.EmitData(clearScreen)
				}
				session.EmitData([]byte("A terminal is being prepared for you...\r\n"))
			}
			session.EmitData([]byte(spinner[waitCount%len(spinner)]))

			// NOTE(Dan): Do not store activity here, it will go into an infinite loop where it will start and stop.
			waitCount++
			time.Sleep(500 * time.Millisecond)
		}

		session.EmitData(clearScreen)
	}

	if !session.Alive {
		return false
	}

	if len(sandbox.Warnings) > 0 {
		for _, warning := range sandbox.Warnings {
			session.EmitData([]byte(fmt.Sprintf("Warning: %s\r\n", warning)))
		}
		session.EmitData([]byte("\r\n"))
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	stderrReader, stderrWriter := io.Pipe()

	cmd := sandbox.Command("/bin/bash")
	if useDynamicFolderMounts && targetFolder != "" {
		containerDir, ok := folderMounterResolveContainerPathForFolder(sandbox.Owner, sandbox.Folders, targetFolder)
		if ok {
			cmd.Dir = containerDir
		}
	}
	cmd.Stdin = stdinReader
	cmd.Stdout = stdoutWriter
	cmd.Stderr = stderrWriter
	cmd.TTY = true
	cmd.Cols = cols
	cmd.Rows = rows
	cmd.Start()
	if cmd.Err() != nil {
		log.Info("Failed to start integrated terminal command: %s", cmd.Err())
		return false
	}

	commandDone := make(chan util.Empty)
	go func() {
		cmd.Wait()
		close(commandDone)
	}()

	go func() {
		buf := make([]byte, 1024*4)
		for session.Alive {
			select {
			case <-ctx.Done():
				return
			default:
			}

			n, err := stdoutReader.Read(buf)
			if err != nil {
				return
			}

			session.EmitData(buf[:n])
		}
	}()

	go func() {
		buf := make([]byte, 1024*4)
		for session.Alive {
			select {
			case <-ctx.Done():
				return
			default:
			}

			n, err := stderrReader.Read(buf)
			if err != nil {
				return
			}

			session.EmitData(buf[:n])
		}
	}()

	go func() {
		for util.IsAlive && session.Alive {
			select {
			case event := <-session.InputEvents:
				switch event.Type {
				case controller.ShellEventTypeInput:
					lastActivity.Store(time.Now().UnixMilli())
					if session.Folder != "" {
						_ = shared.TerminalLease(sandbox.Owner, itermInactivityDuration)
					}
					if _, err := stdinWriter.Write([]byte(event.Data)); err != nil {
						session.Alive = false
						cmd.Kill()
						return
					}

				case controller.ShellEventTypeResize:
					lastActivity.Store(time.Now().UnixMilli())
					cmd.Resize(event.Cols, event.Rows)
				}

			case <-ctx.Done():
				return

			case <-time.After(1 * time.Second):
				continue
			}
		}
	}()

	go func() {
		select {
		case <-commandDone:
		case <-ctx.Done():
		}
		cancel()
	}()

	go func() {
		<-ctx.Done()
		cmd.Kill()
	}()

	<-commandDone
	return true
}

const containerUcloudCliPath = "/opt/ucloud/ucloud"
const containerPtyProbeCommand = "if [ -x " + containerUcloudCliPath + " ] && " + containerUcloudCliPath + " pty kill >/dev/null 2>&1; then printf UCLOUD_PTY_OK; fi"
const containerFallbackShellCommand = `export TERM=xterm-256color; export COLORTERM=truecolor; shell="${SHELL:-}"; if [ -n "$shell" ] && [ -x "$shell" ]; then exec "$shell" -l; elif [ -x /bin/bash ]; then exec /bin/bash -l; else exec /bin/sh -l; fi`
const containerFallbackWarning = "Persistent terminal is unavailable; using a non-persistent login shell. Reconnecting will lose this session."

func containersPtyHelperAvailable(sandbox *shared.TerminalSandbox) bool {
	var output bytes.Buffer
	cmd := sandbox.Command("/bin/sh", "-c", containerPtyProbeCommand)
	cmd.Stdout = &output
	cmd.Start()
	cmd.Wait()
	return cmd.Err() == nil && strings.Contains(output.String(), "UCLOUD_PTY_OK")
}

func containersOpenTerminalFallback(sandbox *shared.TerminalSandbox) (*controller.TerminalMuxTransport, *util.HttpError) {
	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	stderrReader, stderrWriter := io.Pipe()

	cmd := sandbox.Command("/bin/sh", "-c", containerFallbackShellCommand)
	cmd.Stdin = stdinReader
	cmd.Stdout = stdoutWriter
	cmd.Stderr = stderrWriter
	cmd.TTY = true
	cmd.Cols = 80
	cmd.Rows = 24
	cmd.Start()
	if cmd.Err() != nil {
		_ = stdinWriter.Close()
		_ = stdoutWriter.Close()
		_ = stderrWriter.Close()
		return nil, util.ServerHttpError("%v", cmd.Err())
	}

	go func() {
		_, _ = io.Copy(io.Discard, stderrReader)
	}()

	go func() {
		cmd.Wait()
		_ = stdoutWriter.Close()
		_ = stderrWriter.Close()
	}()

	return &controller.TerminalMuxTransport{
		FallbackRead:    stdoutReader.Read,
		FallbackWrite:   stdinWriter.Write,
		FallbackResize:  cmd.Resize,
		FallbackWarning: containerFallbackWarning,
		Close: func() {
			_ = stdinWriter.Close()
			cmd.Kill()
			_ = stdoutWriter.Close()
			_ = stderrWriter.Close()
		},
	}, nil
}

func containersOpenFolderTerminal(
	ctx context.Context,
	owner orc.ResourceOwner,
	folder string,
) (orc.TerminalSessionProviderOpenFolderResponse, *util.HttpError) {
	if !ServiceConfig.Compute.IntegratedTerminal.Enabled {
		return orc.TerminalSessionProviderOpenFolderResponse{}, util.UserHttpError("Folder shells are not enabled on this provider.")
	}
	if filesystem.UCloudPathIsSensitive(folder) {
		return orc.TerminalSessionProviderOpenFolderResponse{}, util.UserHttpError("Folder shells are not supported for sensitive projects.")
	}

	targetFolder := filepath.Clean("/" + strings.TrimLeft(folder, "/"))
	foldersToAdd := []string{targetFolder}

	existingConfig := controller.IAppRetrieveConfiguration(integratedTerminalAppName, owner)
	if existingConfig.Present {
		var parsed integratedSandboxConfig
		unmarshalErr := json.Unmarshal(existingConfig.Value.Configuration, &parsed)
		if unmarshalErr == nil {
			for _, existing := range parsed.Folders {
				cleanExisting := filepath.Clean("/" + strings.TrimLeft(existing, "/"))
				isCovered := targetFolder == cleanExisting || strings.HasPrefix(targetFolder, cleanExisting+"/")
				if isCovered {
					foldersToAdd = nil
					break
				}
			}
		}
	}

	sandbox, err := shared.TerminalOpen(owner, foldersToAdd)
	if err != nil {
		return orc.TerminalSessionProviderOpenFolderResponse{}, err
	}
	_ = shared.TerminalLease(owner, itermInactivityDuration)

	var readyPod *core.Pod
	podName := idAndRankToPodName(sandbox.JobId, 0)
	waitDeadline := time.Now().Add(20 * time.Second)
	for util.IsAlive && ctx.Err() == nil && time.Now().Before(waitDeadline) {
		job, jobOk := controller.JobRetrieve(sandbox.JobId)
		if !jobOk || job.Status.State.IsFinal() {
			break
		}
		if job.Status.State == orc.JobStateRunning {
			kctx, kcancel := context.WithTimeout(ctx, 3*time.Second)
			pod, getErr := K8sClient.CoreV1().Pods(Namespace).Get(kctx, podName, meta.GetOptions{})
			kcancel()
			if getErr == nil {
				iappConfig := controller.IAppRetrieveByJobId(sandbox.JobId)
				handler, handlerOk := IApps[integratedTerminalAppName]
				ready := handlerOk &&
					iappConfig.Present &&
					iappPodShouldRun(handler, job, iappConfig.Value, pod) &&
					pod.Annotations[IAppAnnotationEtag] == iappConfig.Value.ETag
				if ready {
					readyPod = pod
					break
				}
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(250 * time.Millisecond):
		}
	}

	if readyPod == nil {
		cachedPod, ok := shared.JobPods.Retrieve(podName)
		if ok {
			readyPod = cachedPod
		}
	}

	workDir := ""
	useDynamicFolderMounts := readyPod != nil && readyPod.Annotations[FolderMounterAnnotationMountId] != ""
	if useDynamicFolderMounts {
		resolution := folderMounterResolveDesiredMounts(sandbox.Owner, sandbox.Folders)
		folderMounterSyncFolderShellJobResources(sandbox.JobId, resolution.Mounts)
		resolvedPath, ok := folderMounterResolveContainerPathForFolder(sandbox.Owner, sandbox.Folders, targetFolder)
		if ok {
			workDir = resolvedPath
		}
	} else if readyPod != nil {
		folderInternal, folderOk, _ := filesystem.UCloudToInternal(targetFolder)
		storagePrefix := filepath.Clean(ServiceConfig.FileSystem.MountPoint) + "/"
		targetSubPath, prefixOk := strings.CutPrefix(folderInternal, storagePrefix)
		if folderOk && prefixOk && targetSubPath != "" {
			bestLen := -1
			for _, container := range readyPod.Spec.Containers {
				if container.Name != ContainerUserJob {
					continue
				}
				for _, mount := range container.VolumeMounts {
					if mount.Name != "ucloud-filesystem" || mount.SubPath == "" || mount.MountPath == "/work" {
						continue
					}
					if targetSubPath == mount.SubPath {
						workDir = mount.MountPath
						bestLen = len(mount.SubPath)
						break
					}
					prefix := mount.SubPath + "/"
					if strings.HasPrefix(targetSubPath, prefix) && len(mount.SubPath) > bestLen {
						rel := strings.TrimPrefix(targetSubPath, prefix)
						workDir = filepath.Join(mount.MountPath, rel)
						bestLen = len(mount.SubPath)
					}
				}
			}
		}
	} else {
		resolvedPath, ok := folderMounterResolveContainerPathForFolder(sandbox.Owner, sandbox.Folders, targetFolder)
		if ok {
			workDir = resolvedPath
		}
	}

	return orc.TerminalSessionProviderOpenFolderResponse{
		JobId:   sandbox.JobId,
		WorkDir: workDir,
	}, nil
}

func containersWaitForIntegratedTerminalReady(ctx context.Context, job *orc.Job) *util.HttpError {
	iapp := controller.IAppRetrieveByJobId(job.Id)
	if !iapp.Present || iapp.Value.AppName != integratedTerminalAppName {
		return nil
	}

	_ = shared.TerminalLease(iapp.Value.Owner, itermInactivityDuration)
	podName := idAndRankToPodName(job.Id, 0)
	deadline := time.Now().Add(60 * time.Second)

	for util.IsAlive && ctx.Err() == nil && time.Now().Before(deadline) {
		currentJob, jobOk := controller.JobRetrieve(job.Id)
		if !jobOk || currentJob.Status.State.IsFinal() {
			return util.UserHttpError("folder shell is no longer available")
		}

		if currentJob.Status.State == orc.JobStateRunning {
			kctx, kcancel := context.WithTimeout(ctx, 3*time.Second)
			pod, getErr := K8sClient.CoreV1().Pods(Namespace).Get(kctx, podName, meta.GetOptions{})
			kcancel()
			if getErr == nil && pod.Status.Phase == "Running" {
				currentIapp := controller.IAppRetrieveByJobId(job.Id)
				handler, handlerOk := IApps[integratedTerminalAppName]
				containerReady := false
				for _, status := range pod.Status.ContainerStatuses {
					if status.Name == ContainerUserJob && status.Ready {
						containerReady = true
						break
					}
				}
				etagSynced := currentIapp.Present && pod.Annotations[IAppAnnotationEtag] == currentIapp.Value.ETag
				if containerReady && handlerOk && currentIapp.Present && etagSynced && iappPodShouldRun(handler, currentJob, currentIapp.Value, pod) {
					return nil
				}
			}
		}

		select {
		case <-ctx.Done():
			return util.UserHttpError("terminal connection cancelled")
		case <-time.After(300 * time.Millisecond):
		}
	}

	return util.UserHttpError("folder shell did not become ready in time")
}

func containersOpenTerminalMux(ctx context.Context, job *orc.Job, rank int) (*controller.TerminalMuxTransport, *util.HttpError) {
	if waitErr := containersWaitForIntegratedTerminalReady(ctx, job); waitErr != nil {
		return nil, waitErr
	}

	sandbox, err := shared.TerminalOpenToJob(job.Id, util.OptValue(rank))
	if err != nil {
		return nil, err
	}

	if !containersPtyHelperAvailable(sandbox) {
		log.Info("Persistent terminal helper unavailable for job %s rank %d; using non-persistent login shell", job.Id, rank)
		return containersOpenTerminalFallback(sandbox)
	}

	stdinReader, stdinWriter := io.Pipe()
	stdoutReader, stdoutWriter := io.Pipe()
	stderrReader, stderrWriter := io.Pipe()

	cmd := sandbox.Command(containerUcloudCliPath, "pty", "mux")
	cmd.Stdin = stdinReader
	cmd.Stdout = stdoutWriter
	cmd.Stderr = stderrWriter
	cmd.TTY = false
	cmd.Start()
	muxErr := cmd.Err()
	if muxErr != nil {
		log.Info("Failed to start persistent terminal mux for job %s rank %d: %v; using non-persistent login shell", job.Id, rank, muxErr)
		_ = stdinWriter.Close()
		_ = stdoutWriter.Close()
		_ = stderrWriter.Close()
		return containersOpenTerminalFallback(sandbox)
	}

	go func() {
		_, _ = io.Copy(io.Discard, stderrReader)
	}()

	go func() {
		cmd.Wait()
		_ = stdoutWriter.Close()
		_ = stderrWriter.Close()
	}()

	return &controller.TerminalMuxTransport{
		ReadFrame: func() (orc.TerminalFrame, error) {
			return orc.TerminalReadStreamFrame(stdoutReader)
		},
		WriteFrame: func(frame orc.TerminalFrame) error {
			return orc.TerminalWriteStreamFrame(stdinWriter, frame)
		},
		Close: func() {
			_ = stdinWriter.Close()
			cmd.Kill()
			_ = stdoutWriter.Close()
			_ = stderrWriter.Close()
		},
	}, nil
}

func containersKillTerminalHandles(job *orc.Job, rank int, handles []string) *util.HttpError {
	sandbox, err := shared.TerminalOpenToJob(job.Id, util.OptValue(rank))
	if err != nil {
		return nil
	}

	args := append([]string{"pty", "kill"}, handles...)
	cmd := sandbox.Command(containerUcloudCliPath, args...)
	cmd.TTY = false
	cmd.Start()
	if cmd.Err() != nil {
		return nil
	}

	done := make(chan struct{})
	go func() {
		cmd.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cmd.Kill()
	}
	return nil
}
