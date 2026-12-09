package inference

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
	job_introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundWorkspacesSubPath     = "Inference/Workspaces"
	playgroundWorkspaceStartWait    = 32 * time.Minute
	playgroundWorkspacePollTick     = 1500 * time.Millisecond
	playgroundJobFailureLogMaxBytes = 16 * 1024
	playgroundJobFailureLogReadCap  = 512 * 1024
	playgroundWorkbenchStartTool    = "workbench_start"
)

type InferenceInitScriptTestBuildResult struct {
	Success bool   `json:"success"`
	Cached  bool   `json:"cached,omitempty"`
	Stage   string `json:"stage,omitempty"`
	Image   string `json:"image,omitempty"`
	Logs    string `json:"logs,omitempty"`
	Error   string `json:"error,omitempty"`
}

var InferenceInitScriptTestBuild func(ctx context.Context, job *orcapi.Job, canonicalScriptPath string, internalScriptPath string) InferenceInitScriptTestBuildResult

type playgroundWorkspaceStatus struct {
	Attached             bool                           `json:"attached"`
	WorkbenchId          string                         `json:"workbenchId"`
	WorkbenchName        string                         `json:"workbenchName"`
	JobId                string                         `json:"jobId"`
	JobName              string                         `json:"jobName"`
	AppName              string                         `json:"appName"`
	ProviderId           string                         `json:"providerId"`
	State                string                         `json:"state"`
	Cpu                  float64                        `json:"cpu"`
	MemoryGb             float64                        `json:"memoryGb"`
	Gpu                  int                            `json:"gpu"`
	TimeRemainingSeconds int64                          `json:"timeRemainingSeconds"`
	DynamicFolderMounts  bool                           `json:"dynamicFolderMounts"`
	FolderPath           string                         `json:"folderPath"`
	Mounts               []playgroundWorkspaceMount     `json:"mounts"`
	Interfaces           []playgroundWorkspaceInterface `json:"interfaces"`
	Error                string                         `json:"error"`
}

var (
	playgroundWebFetchTransportOnce sync.Once
	playgroundWebFetchTransport     *http.Transport
)

func playgroundHardenedWebFetchTransport() *http.Transport {
	playgroundWebFetchTransportOnce.Do(func() {
		playgroundWebFetchTransport = inferencetools.WebFetchHardenedTransport(shared.PrivateNetworkInternetEgressExceptions())
	})
	return playgroundWebFetchTransport
}

func playgroundWebFetchCacheDir(owner orcapi.ResourceOwner) string {
	sum := sha256.Sum256([]byte(owner.CreatedBy + "|" + owner.Project.Value))
	return filepath.Join(os.TempDir(), "ucloud-web-fetch", hex.EncodeToString(sum[:12]))
}

const playgroundAgentLaunchScript = `WATCHED=/opt/ucloud-exe/ucloud-job-introspection
if [ -f "$WATCHED" ]; then
  DIR="/tmp/.ucloud-agent-$(id -u)"
  BIN="$DIR/ucloud"
  STATE_FILE="$DIR/ucloud.state"
  mkdir -p "$DIR" 2>/dev/null && chmod 0700 "$DIR" 2>/dev/null || true
  CUR="$(stat -c '%s %Y' "$WATCHED" 2>/dev/null || true)"
  PREV="$(cat "$STATE_FILE" 2>/dev/null || true)"
  if [ -z "$CUR" ] || [ "$CUR" != "$PREV" ] || [ ! -x "$BIN" ]; then
    TMP="$BIN.tmp.$$"
    if cp "$WATCHED" "$TMP" 2>/dev/null && chmod 0755 "$TMP" 2>/dev/null && mv "$TMP" "$BIN" 2>/dev/null; then
      printf '%s' "$CUR" > "$STATE_FILE.tmp.$$" 2>/dev/null && mv "$STATE_FILE.tmp.$$" "$STATE_FILE" 2>/dev/null || true
    else
      rm -f "$TMP" 2>/dev/null || true
    fi
  fi
  if [ -x "$BIN" ]; then
    exec "$BIN" agent "$@"
  fi
fi
exec /opt/ucloud/ucloud agent "$@"`

type playgroundPodMux struct {
	jobId   string
	cmd     *shared.TerminalCmd
	stdinW  *io.PipeWriter
	stdoutR *io.PipeReader

	writeMu sync.Mutex
	mu      sync.Mutex
	closed  bool
	pending map[string]chan job_introspection.AgentMuxMessage
}

func playgroundPodMuxOpen(jobId string, onProcesses func(threadId string, procs []job_introspection.AgentProcessInfo), onClose func()) (*playgroundPodMux, error) {
	sandbox, httpErr := shared.TerminalOpenToJob(jobId, util.OptValue(0))
	if httpErr != nil {
		return nil, errors.New(httpErr.Why)
	}
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	cmd := sandbox.Command("/bin/sh", "-c", playgroundAgentLaunchScript, "_", "mux")
	cmd.TTY = false
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	cmd.Stderr = io.Discard
	cmd.Start()

	m := &playgroundPodMux{
		jobId:   jobId,
		cmd:     cmd,
		stdinW:  stdinW,
		stdoutR: stdoutR,
		pending: map[string]chan job_introspection.AgentMuxMessage{},
	}
	go func() {
		cmd.Wait()
		_ = stdoutW.Close()
		_ = stdinR.Close()
	}()
	go func() {
		defer func() {
			m.close()
			if onClose != nil {
				onClose()
			}
		}()
		for {
			msg, readErr := job_introspection.AgentMuxRead(stdoutR)
			if readErr != nil {
				return
			}
			if msg.Op == job_introspection.AgentMuxOpProcessesEvent {
				if onProcesses != nil {
					onProcesses(msg.ThreadId, msg.Processes)
				}
				continue
			}
			m.mu.Lock()
			ch := m.pending[msg.ReqId]
			delete(m.pending, msg.ReqId)
			m.mu.Unlock()
			if ch != nil {
				ch <- msg
			}
		}
	}()
	return m, nil
}

func (m *playgroundPodMux) close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	pending := m.pending
	m.pending = map[string]chan job_introspection.AgentMuxMessage{}
	m.mu.Unlock()
	for _, ch := range pending {
		close(ch)
	}
	_ = m.stdinW.Close()
	_ = m.stdoutR.Close()
	if m.cmd != nil {
		m.cmd.Kill()
	}
}

func (m *playgroundPodMux) send(msg job_introspection.AgentMuxMessage) error {
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	return job_introspection.AgentMuxWrite(m.stdinW, msg)
}

func (m *playgroundPodMux) call(ctx context.Context, msg job_introspection.AgentMuxMessage) (job_introspection.AgentMuxMessage, error) {
	if msg.ReqId == "" {
		msg.ReqId = util.RandomToken(12)
	}
	ch := make(chan job_introspection.AgentMuxMessage, 1)
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return job_introspection.AgentMuxMessage{}, errors.New("pod mux is closed")
	}
	m.pending[msg.ReqId] = ch
	m.mu.Unlock()

	if err := m.send(msg); err != nil {
		m.mu.Lock()
		delete(m.pending, msg.ReqId)
		m.mu.Unlock()
		return job_introspection.AgentMuxMessage{}, err
	}
	select {
	case reply, ok := <-ch:
		if !ok {
			return job_introspection.AgentMuxMessage{}, errors.New("pod mux connection closed")
		}
		return reply, nil
	case <-ctx.Done():
		m.mu.Lock()
		delete(m.pending, msg.ReqId)
		m.mu.Unlock()
		if msg.Op == job_introspection.AgentMuxOpExecTool {
			_ = m.send(job_introspection.AgentMuxMessage{Op: job_introspection.AgentMuxOpCancelTool, ReqId: msg.ReqId})
		}
		return job_introspection.AgentMuxMessage{}, ctx.Err()
	}
}

func (app *InferencePlaygroundApp) acquirePodMux(jobId string) (*playgroundPodMux, error) {
	app.mu.Lock()
	if existing, ok := app.podMuxByJob[jobId]; ok && existing != nil {
		app.mu.Unlock()
		return existing, nil
	}
	app.mu.Unlock()

	mux, err := playgroundPodMuxOpen(
		jobId,
		func(threadId string, procs []job_introspection.AgentProcessInfo) {
			app.mu.Lock()
			if app.ThreadProcesses == nil {
				app.ThreadProcesses = map[string][]job_introspection.AgentProcessInfo{}
			}
			if threadId != "" {
				app.ThreadProcesses[threadId] = procs
				app.hubBroadcastTasksLocked(app.rootThreadIdLocked(threadId))
			} else {
				for i := range app.Threads {
					if app.Threads[i].Workspace != nil && app.Threads[i].Workspace.JobId == jobId {
						app.hubBroadcastTasksLocked(app.Threads[i].Id)
					}
				}
			}
			app.mu.Unlock()
		},
		func() {
			app.mu.Lock()
			delete(app.podMuxByJob, jobId)
			app.mu.Unlock()
		},
	)
	if err != nil {
		return nil, err
	}
	app.mu.Lock()
	if existing, ok := app.podMuxByJob[jobId]; ok && existing != nil {
		app.mu.Unlock()
		mux.close()
		return existing, nil
	}
	app.podMuxByJob[jobId] = mux
	app.mu.Unlock()
	return mux, nil
}

func (app *InferencePlaygroundApp) closePodMuxForJobLocked(jobId string) {
	if mux, ok := app.podMuxByJob[jobId]; ok && mux != nil {
		delete(app.podMuxByJob, jobId)
		go mux.close()
	}
}

func (app *InferencePlaygroundApp) playgroundExecPodTool(
	ctx context.Context,
	threadId string,
	wsCtx *playgroundWorkspaceContext,
	call InferenceChatToolCall,
	seenNested map[string]bool,
) playgroundToolResult {
	mux, err := app.acquirePodMux(wsCtx.JobId)
	if err != nil {
		return playgroundToolFail(call.Id, "unable to connect to workbench job: "+err.Error())
	}
	loaded := make([]string, 0, len(seenNested))
	for k := range seenNested {
		loaded = append(loaded, k)
	}
	reply, err := mux.call(ctx, job_introspection.AgentMuxMessage{
		Op:                 job_introspection.AgentMuxOpExecTool,
		ThreadId:           threadId,
		WorkDir:            wsCtx.WorkDir,
		ToolName:           call.Function.Name,
		Arguments:          call.Function.Arguments,
		InternetEnabled:    wsCtx.InternetAccess == playgroundWorkbenchInternetEnabled,
		LoadedInstructions: loaded,
	})
	if err != nil {
		return playgroundToolFail(call.Id, err.Error())
	}
	for _, n := range reply.NestedInstructions {
		if seenNested != nil {
			seenNested[n.DirKey] = true
		}
	}
	if reply.Error != "" && reply.Output == "" {
		return playgroundToolFail(call.Id, reply.Error)
	}
	out := reply.Output
	if out == "" {
		out = "{}"
	}
	return playgroundToolResult{
		Message:            playgroundToolMessage(call.Id, out),
		Output:             out,
		Error:              reply.Error,
		NestedInstructions: reply.NestedInstructions,
	}
}

func (app *InferencePlaygroundApp) playgroundStageSkillOnPod(ctx context.Context, jobId string, loaded playgroundSkillLoaded) (string, error) {
	mux, err := app.acquirePodMux(jobId)
	if err != nil {
		return "", err
	}
	reply, err := mux.call(ctx, job_introspection.AgentMuxMessage{
		Op:            job_introspection.AgentMuxOpStageSkill,
		SkillName:     loaded.Name,
		SkillMarkdown: loaded.Body,
		StageFiles:    loaded.StageFiles,
	})
	if err != nil {
		return "", err
	}
	if reply.Error != "" {
		return "", errors.New(reply.Error)
	}
	return reply.StagedDir, nil
}

func playgroundValidateWorkspaceJob(owner orcapi.ResourceOwner, jobId string) (*orcapi.Job, string) {
	jobId = strings.TrimSpace(jobId)
	if jobId == "" {
		return nil, "job ID is required"
	}
	job, ok := ctrl.JobRetrieve(jobId)
	if !ok || job == nil {
		return nil, "job not found on this provider"
	}
	if ctrl.IAppRetrieveByJobId(job.Id).Present {
		return nil, "internal system jobs cannot be attached to a chat"
	}
	if job.Owner.Project != owner.Project {
		return nil, "job belongs to a different project"
	}
	if !owner.Project.Present && job.Owner.CreatedBy != owner.CreatedBy {
		return nil, "job belongs to another user"
	}
	if job.Status.ResolvedApplication.Present {
		inv := job.Status.ResolvedApplication.Value.Invocation
		if inv.Tool.Tool.Present && inv.Tool.Tool.Value.Description.Backend == orcapi.ToolBackendVirtualMachine {
			return nil, "virtual machine jobs are not supported for chat yet"
		}
	}
	return job, ""
}

func playgroundWorkspaceFolderBaseName(value string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.TrimSpace(strings.ToLower(value)) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
			lastDash = false
		case r == '-', r == '_', r == ' ', r == '.', r == '/':
			if !lastDash && b.Len() > 0 {
				b.WriteRune('-')
				lastDash = true
			}
		}
	}
	name := strings.Trim(b.String(), "-")
	if len(name) > 40 {
		cut := 40
		if idx := strings.LastIndex(name[:cut], "-"); idx > 0 {
			cut = idx
		}
		name = strings.Trim(name[:cut], "-")
	}
	if name == "" {
		name = "compute-job"
	}
	return name
}

func playgroundEnsureWorkspaceFolderPath(owner orcapi.ResourceOwner, base string) string {
	basePath, drive, err := playgroundMemberDriveWritable(owner.CreatedBy, owner.Project)
	if err != nil || drive == nil {
		return ""
	}
	name := playgroundWorkspaceFolderBaseName(base)
	for attempt := 1; attempt <= 100; attempt++ {
		candidate := name
		if attempt > 1 {
			candidate = fmt.Sprintf("%s-%d", name, attempt)
		}
		internalPath := filepath.Join(basePath, playgroundWorkspacesSubPath, candidate)
		if playgroundIsDir(internalPath) {
			continue
		}
		if filesystem.DoCreateFolder(internalPath) != nil {
			return ""
		}
		return "/" + drive.Id + "/" + playgroundWorkspacesSubPath + "/" + candidate
	}
	return ""
}

func (app *InferencePlaygroundApp) playgroundSuggestFolder(threadId string, suggestedName string) string {
	threadId = strings.TrimSpace(threadId)
	threadTitle, existingFolder := "", ""
	app.mu.Lock()
	if thread, ok := app.threadByIdLocked(threadId); ok {
		threadTitle = thread.Title
		if thread.Workspace != nil {
			existingFolder = strings.TrimSpace(thread.Workspace.FolderPath)
		}
		if existingFolder == "" {
			existingFolder = strings.TrimSpace(thread.WorkspaceFolder)
		}
		if existingFolder == "" {
			if wb, has := app.workbenchByIdLocked(thread.WorkbenchId); has {
				existingFolder = strings.TrimSpace(wb.FolderPath)
			}
		}
	}
	owner := app.Owner
	app.mu.Unlock()

	if existingFolder != "" {
		if internalPath, _, ok := playgroundResolveAuthorizedUCloudPath(owner, existingFolder, false); ok && playgroundIsDir(internalPath) {
			return existingFolder
		}
	}
	base := strings.TrimSpace(suggestedName)
	if base == "" {
		base = threadTitle
	}
	p := playgroundEnsureWorkspaceFolderPath(owner, base)
	if p != "" && threadId != "" {
		app.mu.Lock()
		if thread, ok := app.threadByIdLocked(threadId); ok {
			thread.WorkspaceFolder = p
			thread.Dirty = true
		}
		app.mu.Unlock()
	}
	return p
}

func playgroundJobHasInitScript(job *orcapi.Job) bool {
	if job == nil {
		return false
	}
	script, ok := job.Specification.Parameters["initScript"]
	return ok && script.Type == orcapi.AppParameterValueTypeFile && strings.TrimSpace(script.Path) != ""
}

func playgroundJobLastStatusMessage(job *orcapi.Job) string {
	if job == nil {
		return ""
	}
	for i := len(job.Updates) - 1; i >= 0; i-- {
		if msg := strings.TrimSpace(job.Updates[i].Status.Value); msg != "" && !strings.HasPrefix(msg, "Target: ") {
			return msg
		}
	}
	return ""
}

func playgroundJobFailureLog(job *orcapi.Job) (string, string) {
	if job == nil {
		return "", ""
	}
	outputFolder := strings.TrimSpace(job.Output.OutputFolder.Value)
	if outputFolder == "" {
		return "", ""
	}
	internalDir, ok, _ := filesystem.UCloudToInternal(outputFolder)
	if !ok {
		return "", ""
	}
	for _, name := range []string{"init-script-preparation.log", "stdout-0.log", "stderr-0.log"} {
		data, err := filesystem.ReadFile(filepath.Join(internalDir, name), playgroundJobFailureLogReadCap)
		if err != nil || len(data) == 0 {
			continue
		}
		text := strings.TrimSpace(strings.ToValidUTF8(string(data), ""))
		if text == "" {
			continue
		}
		if len(text) > playgroundJobFailureLogMaxBytes {
			text = "[earlier log output omitted]\n" + strings.ToValidUTF8(text[len(text)-playgroundJobFailureLogMaxBytes:], "")
		}
		return text, name
	}
	return "", ""
}

type playgroundTurnInitScript struct {
	workbenchId string
	path        string
	updatedAt   int64
	content     string
}

func playgroundReadTurnInitScript(cache *playgroundTurnInitScript, owner orcapi.ResourceOwner, workbench playgroundWorkbench) string {
	if cache.workbenchId != workbench.Id || cache.path != workbench.InitScriptPath || cache.updatedAt != workbench.UpdatedAt {
		*cache = playgroundTurnInitScript{
			workbenchId: workbench.Id,
			path:        workbench.InitScriptPath,
			updatedAt:   workbench.UpdatedAt,
			content:     inferencePlaygroundWorkbenchReadInitScriptFor(owner, workbench),
		}
	}
	return cache.content
}

func (app *InferencePlaygroundApp) buildWorkspaceContext(threadId string, initScript *playgroundTurnInitScript) (*playgroundWorkspaceContext, *orcapi.Job) {
	app.mu.Lock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		app.mu.Unlock()
		return nil, nil
	}
	var wsRef *playgroundWorkspaceRef
	if thread.Workspace != nil {
		c := *thread.Workspace
		wsRef = &c
	}
	wbId := thread.WorkbenchId
	var wbCopy *playgroundWorkbench
	if wb, has := app.workbenchByIdLocked(wbId); has {
		c := *wb
		wbCopy = &c
	}
	jobId := ""
	if wsRef != nil {
		jobId = wsRef.JobId
	}
	if jobId == "" && wbCopy != nil {
		jobId = wbCopy.JobId
	}
	otherActive := 0
	if jobId != "" {
		for _, id := range app.LoadingThreadIds {
			if id == threadId {
				continue
			}
			if other, exists := app.threadByIdLocked(id); exists && other.Workspace != nil && other.Workspace.JobId == jobId {
				otherActive++
			}
		}
	}
	owner := app.Owner
	app.mu.Unlock()

	if jobId == "" {
		return nil, nil
	}
	job, errMsg := playgroundValidateWorkspaceJob(owner, jobId)
	if errMsg != "" || job == nil {
		return nil, nil
	}
	if job.Status.State != orcapi.JobStateRunning {
		return nil, job
	}
	ctx := &playgroundWorkspaceContext{
		JobId:              job.Id,
		JobName:            job.Specification.Name,
		AppName:            job.Specification.Application.Name,
		State:              string(job.Status.State),
		WorkDir:            "/work",
		OtherActiveThreads: otherActive,
	}
	if wsRef != nil {
		if strings.TrimSpace(wsRef.WorkDir) != "" {
			ctx.WorkDir = wsRef.WorkDir
		}
		ctx.FolderPath = strings.TrimSpace(wsRef.FolderPath)
	}
	if job.Status.ResolvedProduct.Present {
		prod := job.Status.ResolvedProduct.Value
		ctx.Cpu = float64(prod.Cpu)
		ctx.MemoryGb = float64(prod.MemoryInGigs)
		ctx.Gpu = prod.Gpu
	}
	if job.Status.ResolvedSupport.Present {
		ctx.DynamicFolderMounts = job.Status.ResolvedSupport.Value.Support.Docker.DynamicFolderMounts
	}
	if shared.IsSensitiveProject(job.Owner.Project.Value) {
		ctx.DynamicFolderMounts = false
	}
	rt := shared.ComputeRunningTime(job)
	if rt.TimeRemaining.Present {
		secs := max(int64(0), int64(rt.TimeRemaining.Value/time.Second))
		ctx.TimeRemainingSeconds = secs
		if job.Status.State == orcapi.JobStateRunning && rt.TimeRemaining.Value > 0 {
			ctx.ExpiresAt = time.Now().Add(rt.TimeRemaining.Value).UTC().Round(time.Minute).Format("2006-01-02 15:04 UTC")
		}
	}
	if mounts, ok := shared.ResolveJobMounts(job); ok {
		for _, m := range mounts {
			ctx.Mounts = append(ctx.Mounts, playgroundWorkspaceMount{
				Path:      m.UCloudPath,
				MountPath: m.ContainerPath,
				ReadOnly:  m.ReadOnly,
			})
		}
	}
	for _, target := range ctrl.JobResolveDynamicTargets(job) {
		if target.Type != orcapi.InteractiveSessionTypeWeb || target.Rank != 0 {
			continue
		}
		hostname, _ := ctrl.JobPrivateWebHostname(job.Id, target.Rank, target.Target)
		ctx.Interfaces = append(ctx.Interfaces, playgroundWorkspaceInterface{
			Name:     target.Target,
			Port:     target.Port,
			TLS:      target.TLS,
			Hostname: hostname,
		})
	}
	if wbCopy != nil {
		ctx.WorkbenchId = wbCopy.Id
		ctx.WorkbenchName = wbCopy.Name
		if ctx.FolderPath == "" {
			ctx.FolderPath = wbCopy.FolderPath
		}
		ctx.InitScriptPath = wbCopy.InitScriptPath
		ctx.InitScript = playgroundReadTurnInitScript(initScript, owner, *wbCopy)
		if playgroundJobHasInitScript(job) {
			ctx.InitScriptApplied = true
		} else if strings.TrimSpace(ctx.InitScript) != "" {
			ctx.InitScriptPending = true
		}
		ctx.InternetAccess = playgroundWorkbenchNormalizeInternetAccess(wbCopy.InternetAccess)
		ctx.InternetAccessRequested = wbCopy.InternetAccessRequested
		ctx.AllowExposePorts = wbCopy.AllowExposePorts
	}
	if ctx.FolderPath != "" {
		target := strings.TrimRight(ctx.FolderPath, "/")
		for _, m := range ctx.Mounts {
			if strings.TrimRight(m.Path, "/") == target {
				ctx.WorkDir = m.MountPath
				break
			}
		}
	}
	return ctx, job
}

func (app *InferencePlaygroundApp) workspaceStatusForThreadLocked(threadId string) playgroundWorkspaceStatus {
	thread, hasThread := app.threadByIdLocked(threadId)
	wbId := ""
	jobId := ""
	folderPath := ""
	if hasThread {
		wbId = thread.WorkbenchId
		folderPath = thread.WorkspaceFolder
		if thread.Workspace != nil {
			jobId = thread.Workspace.JobId
			if folderPath == "" {
				folderPath = thread.Workspace.FolderPath
			}
		}
	}
	status := playgroundWorkspaceStatus{
		ProviderId:  cfg.Provider.Id,
		WorkbenchId: wbId,
		FolderPath:  folderPath,
	}
	if wb, has := app.workbenchByIdLocked(wbId); has {
		status.WorkbenchName = wb.Name
		if status.FolderPath == "" {
			status.FolderPath = wb.FolderPath
		}
		if jobId == "" {
			jobId = wb.JobId
		}
	}
	if jobId == "" {
		return status
	}
	status.Attached = true
	status.JobId = jobId
	job, ok := ctrl.JobRetrieve(jobId)
	if !ok || job == nil {
		status.State = "UNKNOWN"
		status.Error = "Job not found"
		return status
	}
	status.JobName = job.Specification.Name
	status.AppName = job.Specification.Application.Name
	status.State = string(job.Status.State)
	if job.Status.ResolvedProduct.Present {
		prod := job.Status.ResolvedProduct.Value
		status.Cpu = float64(prod.Cpu)
		status.MemoryGb = float64(prod.MemoryInGigs)
		status.Gpu = prod.Gpu
	}
	if job.Status.ResolvedSupport.Present {
		status.DynamicFolderMounts = job.Status.ResolvedSupport.Value.Support.Docker.DynamicFolderMounts && !shared.IsSensitiveProject(job.Owner.Project.Value)
	}
	if rt := shared.ComputeRunningTime(job); rt.TimeRemaining.Present {
		status.TimeRemainingSeconds = max(int64(0), int64(rt.TimeRemaining.Value/time.Second))
	}
	if mounts, ok := shared.ResolveJobMounts(job); ok {
		for _, m := range mounts {
			status.Mounts = append(status.Mounts, playgroundWorkspaceMount{Path: m.UCloudPath, MountPath: m.ContainerPath, ReadOnly: m.ReadOnly})
		}
	}
	for _, target := range ctrl.JobResolveDynamicTargets(job) {
		if target.Type != orcapi.InteractiveSessionTypeWeb || target.Rank != 0 {
			continue
		}
		hostname, _ := ctrl.JobPrivateWebHostname(job.Id, target.Rank, target.Target)
		status.Interfaces = append(status.Interfaces, playgroundWorkspaceInterface{
			Name: target.Target, Port: target.Port, TLS: target.TLS, Hostname: hostname,
		})
	}
	if job.Status.State == orcapi.JobStateFailure {
		status.Error = playgroundJobLastStatusMessage(job)
	}
	return status
}

func (app *InferencePlaygroundApp) handleWorkspaceAttachLocked(threadId string, jobId string, folderPath string, workbenchId string, newThread bool) {
	if newThread {
		threadId = app.createThreadLocked(workbenchId)
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return
	}
	jobId = strings.TrimSpace(jobId)
	folderPath = strings.TrimSpace(folderPath)
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId != "" {
		thread.WorkbenchId = workbenchId
		if jobId != "" {
			app.setWorkbenchJobLocked(workbenchId, jobId, cfg.Provider.Id)
		} else {
			app.applyWorkbenchToThreadLocked(thread)
		}
	} else if jobId != "" {
		thread.Workspace = &playgroundWorkspaceRef{
			JobId:      jobId,
			ProviderId: cfg.Provider.Id,
			WorkDir:    "/work",
			FolderPath: folderPath,
		}
		thread.WorkspaceJobId = jobId
		if folderPath != "" {
			thread.WorkspaceFolder = folderPath
		}
	}
	thread.Dirty = true
	app.hubBroadcastThreadSummaryLocked(thread.Id)
	app.hubBroadcastWorkspaceStatusLocked(thread.Id)
	app.signalFlush()

	if jobId != "" {
		go app.watchWorkspaceJobStartup(thread.Id, jobId)
	}
}

func (app *InferencePlaygroundApp) watchWorkspaceJobStartup(threadId string, jobId string) {
	deadline := time.Now().Add(playgroundWorkspaceStartWait)
	lastState := ""
	ticker := time.NewTicker(playgroundWorkspacePollTick)
	defer ticker.Stop()
	for time.Now().Before(deadline) {
		select {
		case <-app.hubCtx.Done():
			return
		case <-ticker.C:
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok || job == nil {
			return
		}
		state := string(job.Status.State)
		if state != lastState {
			lastState = state
			app.mu.Lock()
			app.hubBroadcastWorkspaceStatusLocked(threadId)
			app.mu.Unlock()
		}
		if job.Status.State == orcapi.JobStateRunning || job.Status.State.IsFinal() {
			return
		}
	}
}

func (app *InferencePlaygroundApp) playgroundCopyAttachmentsToWorkspaceJob(job *orcapi.Job, folderPath string, threadId string, attachments []playgroundChatAttachment) {
	if job == nil || len(attachments) == 0 || !playgroundSafeId(threadId) {
		return
	}
	internalTarget := ""
	if folderPath != "" {
		if internal, _, ok := playgroundResolveAuthorizedUCloudPath(app.Owner, folderPath, false); ok {
			internalTarget = internal
		}
	}
	if internalTarget == "" {
		outputFolder := strings.TrimSpace(job.Output.OutputFolder.Value)
		if outputFolder != "" {
			if internal, _, ok := playgroundResolveAuthorizedUCloudPath(app.Owner, outputFolder, false); ok {
				internalTarget = internal
			}
		}
	}
	if internalTarget == "" {
		return
	}
	attachDir := filepath.Join(internalTarget, "attachments", threadId)
	for _, att := range attachments {
		name := filepath.Base(strings.TrimSpace(att.FileName))
		if name == "" || name == "." || name == ".." || name == "/" {
			continue
		}
		if att.Kind == "text" && att.Text != "" {
			if filesystem.DoCreateFolder(attachDir) == nil {
				_ = filesystem.WriteFileAtomic(filepath.Join(attachDir, name), []byte(att.Text), 0o660)
			}
			continue
		}
		if att.AttachmentId != "" {
			if record, found := attachmentLookup(att.AttachmentId); found && record.CreatedBy == app.Owner.CreatedBy && record.ProjectId == app.Owner.Project {
				if srcPath, _, pathErr := attachmentPath(record); pathErr == nil {
					if data, readErr := filesystem.ReadFile(srcPath, attachmentMaxFileBytes); readErr == nil && len(data) > 0 {
						if filesystem.DoCreateFolder(attachDir) == nil {
							_ = filesystem.WriteFileAtomic(filepath.Join(attachDir, name), data, 0o660)
						}
					}
				}
			}
		}
	}
}

func (app *InferencePlaygroundApp) requestApproval(ctx context.Context, threadId string, approval playgroundPendingApproval) playgroundApprovalDecision {
	ch := make(chan playgroundApprovalDecision, 1)
	app.mu.Lock()
	app.pendingApprovals[threadId] = ch
	if thread, ok := app.threadByIdLocked(threadId); ok {
		thread.PendingApproval = approval
		thread.RunState = playgroundRunStateAwaitingApproval
		if thread.ParentThreadId != "" {
			thread.SubagentStatus = "awaiting_approval"
		}
		thread.Dirty = true
		app.hubBroadcastApprovalLocked(threadId, approval)
		app.hubBroadcastThreadSummaryLocked(threadId)
		if thread.ParentThreadId != "" {
			app.hubBroadcastTasksLocked(thread.ParentThreadId)
		}
	}
	app.mu.Unlock()

	defer func() {
		app.mu.Lock()
		delete(app.pendingApprovals, threadId)
		if thread, ok := app.threadByIdLocked(threadId); ok {
			thread.PendingApproval = playgroundPendingApproval{}
			if thread.RunState == playgroundRunStateAwaitingApproval {
				thread.RunState = playgroundRunStateRunning
			}
			if thread.ParentThreadId != "" && thread.SubagentStatus == "awaiting_approval" {
				thread.SubagentStatus = "running"
			}
			thread.Dirty = true
			app.hubBroadcastApprovalLocked(threadId, playgroundPendingApproval{})
			app.hubBroadcastThreadSummaryLocked(threadId)
			if thread.ParentThreadId != "" {
				app.hubBroadcastTasksLocked(thread.ParentThreadId)
				app.notifySubagentWaitersLocked(thread.ParentThreadId)
			}
		}
		app.mu.Unlock()
	}()

	select {
	case decision := <-ch:
		return decision
	case <-ctx.Done():
		return playgroundApprovalDecision{Approved: false, Error: "cancelled"}
	}
}

func (app *InferencePlaygroundApp) handleApprovalResponseLocked(threadId string, kind string, decision playgroundApprovalDecision) {
	threadId = strings.TrimSpace(threadId)
	if threadId == "" {
		return
	}
	if decision.Approved && strings.TrimSpace(decision.JobId) != "" {
		app.handleWorkspaceAttachLocked(threadId, decision.JobId, decision.FolderPath, decision.WorkbenchId, false)
	}
	if ch, ok := app.pendingApprovals[threadId]; ok && ch != nil {
		select {
		case ch <- decision:
		default:
		}
		return
	}
	if kind == playgroundApprovalInternet {
		app.resolveInternetPermissionLocked(threadId, decision.Approved)
		return
	}
	if thread, ok := app.threadByIdLocked(threadId); ok && thread.PendingApproval.Active {
		thread.PendingApproval = playgroundPendingApproval{}
		if thread.RunState == playgroundRunStateAwaitingApproval {
			thread.RunState = playgroundRunStateIdle
		}
		thread.Dirty = true
		app.hubBroadcastApprovalLocked(threadId, playgroundPendingApproval{})
		app.hubBroadcastThreadSummaryLocked(threadId)
		app.hubBroadcastWorkspaceStatusLocked(threadId)
	}
}

func (app *InferencePlaygroundApp) playgroundExposeWorkspacePortRpc(threadId string, name string, port int, tls bool) (playgroundWorkspaceInterface, string, *util.HttpError) {
	app.mu.Lock()
	jobId := ""
	if thread, ok := app.threadByIdLocked(threadId); ok && thread.Workspace != nil {
		jobId = thread.Workspace.JobId
	}
	owner := app.Owner
	app.mu.Unlock()

	job, errMsg := playgroundValidateWorkspaceJob(owner, jobId)
	if errMsg != "" {
		return playgroundWorkspaceInterface{}, "", util.UserHttpError("%s", errMsg)
	}
	dyn, hostname, regErr := ctrl.JobRegisterDynamicInterface(job, 0, name, port, tls)
	if regErr != nil {
		return playgroundWorkspaceInterface{}, "", regErr
	}
	_, _, warning := job_introspection.JobProbeDynamicPortWarning(job, uint16(dyn.Port))
	return playgroundWorkspaceInterface{
		Name: dyn.Target, Port: dyn.Port, TLS: dyn.TLS, Hostname: hostname,
	}, warning, nil
}

func (app *InferencePlaygroundApp) playgroundCloseWorkspacePortRpc(threadId string, name string) *util.HttpError {
	app.mu.Lock()
	jobId := ""
	if thread, ok := app.threadByIdLocked(threadId); ok && thread.Workspace != nil {
		jobId = thread.Workspace.JobId
	}
	owner := app.Owner
	app.mu.Unlock()

	job, errMsg := playgroundValidateWorkspaceJob(owner, jobId)
	if errMsg != "" {
		return util.UserHttpError("%s", errMsg)
	}
	return ctrl.JobUnregisterDynamicInterface(job, 0, name)
}
