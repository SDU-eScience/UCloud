package inference

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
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

type playgroundWorkspaceStatus struct {
	Attached             bool                                `json:"attached"`
	WorkbenchId          string                              `json:"workbenchId"`
	WorkbenchName        string                              `json:"workbenchName"`
	JobId                string                              `json:"jobId"`
	JobName              string                              `json:"jobName"`
	AppName              string                              `json:"appName"`
	ProviderId           string                              `json:"providerId"`
	State                string                              `json:"state"`
	Cpu                  float64                             `json:"cpu"`
	MemoryGb             float64                             `json:"memoryGb"`
	Gpu                  int                                 `json:"gpu"`
	TimeRemainingSeconds int64                               `json:"timeRemainingSeconds"`
	DynamicFolderMounts  bool                                `json:"dynamicFolderMounts"`
	FolderPath           string                              `json:"folderPath"`
	Mounts               []agentloop.AgentWorkspaceMount     `json:"mounts"`
	Interfaces           []agentloop.AgentWorkspaceInterface `json:"interfaces"`
	Error                string                              `json:"error"`
}

type playgroundFolderSuggestRequest struct {
	ThreadId      string `json:"threadId"`
	SuggestedName string `json:"suggestedName"`
}

type playgroundFolderSuggestResponse struct {
	Path string `json:"path"`
}

type playgroundProbeJobRequest struct {
	JobId string `json:"jobId"`
}

type playgroundProbeJobResponse struct {
	Supported bool   `json:"supported"`
	Reason    string `json:"reason"`
}

var playgroundWebFetchTransportOnce sync.Once
var playgroundWebFetchTransport *http.Transport

func playgroundHardenedWebFetchTransport() *http.Transport {
	playgroundWebFetchTransportOnce.Do(func() {
		playgroundWebFetchTransport = inferencetools.WebFetchHardenedTransport(shared.PrivateNetworkInternetEgressExceptions())
	})
	return playgroundWebFetchTransport
}

func playgroundWebFetchCacheDir(owner orcapi.ResourceOwner) string {
	key := owner.CreatedBy + "|" + owner.Project.Value
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(os.TempDir(), "ucloud-web-fetch", hex.EncodeToString(sum[:12]))
}

type playgroundAgentMuxClient struct {
	mu       sync.Mutex
	jobId    string
	threadId string
	cmd      *shared.TerminalCmd
	stdinW   *io.PipeWriter
	stdoutR  *io.PipeReader
	closed   bool
}

const playgroundAgentLaunchScript = `WATCHED=/opt/ucloud-exe/ucloud-job-introspection
if [ -f "$WATCHED" ]; then
  DIR="/tmp/.ucloud-agent-$(id -u)"
  BIN="$DIR/ucloud"
  STATE_FILE="$DIR/ucloud.state"
  mkdir -p "$DIR" 2>/dev/null || true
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

func playgroundAgentExecCommand(sandbox *shared.TerminalSandbox, subcommand string) *shared.TerminalCmd {
	return sandbox.Command("/bin/sh", "-c", playgroundAgentLaunchScript, "_", subcommand)
}

func playgroundOpenAgentMux(jobId string, threadId string) (*playgroundAgentMuxClient, error) {
	sandbox, httpErr := shared.TerminalOpenToJob(jobId, util.OptValue(0))
	if httpErr != nil {
		return nil, fmt.Errorf("%s", httpErr.Why)
	}
	stdinR, stdinW := io.Pipe()
	stdoutR, stdoutW := io.Pipe()
	cmd := playgroundAgentExecCommand(sandbox, "mux")
	cmd.TTY = false
	cmd.Stdin = stdinR
	cmd.Stdout = stdoutW
	cmd.Stderr = io.Discard
	cmd.Start()

	client := &playgroundAgentMuxClient{
		jobId:    jobId,
		threadId: threadId,
		cmd:      cmd,
		stdinW:   stdinW,
		stdoutR:  stdoutR,
	}
	go func() {
		cmd.Wait()
		_ = stdoutW.Close()
		_ = stdinR.Close()
	}()
	return client, nil
}

func (c *playgroundAgentMuxClient) send(msg agentloop.AgentMuxMessage) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return io.ErrClosedPipe
	}
	return agentloop.AgentMuxWriteMessage(c.stdinW, msg)
}

func (c *playgroundAgentMuxClient) close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.mu.Unlock()
	_ = c.stdinW.Close()
	_ = c.stdoutR.Close()
	if c.cmd != nil {
		c.cmd.Kill()
	}
}

func playgroundProbeJobAgent(jobId string) (bool, string) {
	sandbox, httpErr := shared.TerminalOpenToJob(jobId, util.OptValue(0))
	if httpErr != nil {
		return false, httpErr.Why
	}
	cmd := playgroundAgentExecCommand(sandbox, "probe")
	cmd.TTY = false
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	cmd.Start()

	done := make(chan struct{})
	go func() {
		cmd.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cmd.Kill()
		<-done
		return false, "timed out probing agent helper inside job"
	}

	if err := cmd.Err(); err != nil {
		return false, "this running job does not include the updated UCloud agent helper; start a new compute job instead"
	}
	return true, ""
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

func playgroundWorkspaceFolderExists(internalPath string) bool {
	info, err := filesystem.Stat(internalPath)
	if err != nil || info == nil {
		return false
	}
	return info.IsDir()
}

func playgroundEnsureWorkspaceFolderPath(owner orcapi.ResourceOwner, base string) string {
	basePath, drive, err := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project)
	if err != nil {
		return ""
	}
	if ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return ""
	}

	name := playgroundWorkspaceFolderBaseName(base)
	for attempt := 1; attempt <= 100; attempt++ {
		candidate := name
		if attempt > 1 {
			candidate = fmt.Sprintf("%s-%d", name, attempt)
		}
		internalPath := filepath.Join(basePath, playgroundWorkspacesSubPath, candidate)
		if playgroundWorkspaceFolderExists(internalPath) {
			continue
		}
		if err := filesystem.DoCreateFolder(internalPath); err != nil {
			return ""
		}
		return "/" + drive.Id + "/" + playgroundWorkspacesSubPath + "/" + candidate
	}
	return ""
}

func (app *InferencePlaygroundApp) playgroundSuggestFolder(req playgroundFolderSuggestRequest) (playgroundFolderSuggestResponse, error) {
	threadId := strings.TrimSpace(req.ThreadId)
	threadTitle := ""
	existingFolder := ""
	app.mu.Lock()
	workbenchId := ""
	for i := range app.Threads {
		if app.Threads[i].Id != threadId {
			continue
		}
		threadTitle = app.Threads[i].Title
		if strings.TrimSpace(app.Threads[i].WorkbenchId) != "" {
			workbenchId = app.Threads[i].WorkbenchId
		}
		if app.Threads[i].Workspace != nil {
			existingFolder = strings.TrimSpace(app.Threads[i].Workspace.FolderPath)
		}
		if existingFolder == "" {
			existingFolder = strings.TrimSpace(app.Threads[i].WorkspaceFolder)
		}
		break
	}
	if existingFolder == "" {
		if workbench, ok := app.workbenchByIdLocked(workbenchId); ok {
			existingFolder = strings.TrimSpace(workbench.FolderPath)
		}
	}
	app.mu.Unlock()

	if existingFolder != "" {
		if internalPath, ok, _ := filesystem.UCloudToInternal(existingFolder); ok && playgroundWorkspaceFolderExists(internalPath) {
			return playgroundFolderSuggestResponse{Path: existingFolder}, nil
		}
	}

	base := strings.TrimSpace(req.SuggestedName)
	if base == "" {
		base = threadTitle
	}
	path := playgroundEnsureWorkspaceFolderPath(app.Owner, base)
	if path != "" && threadId != "" {
		app.mu.Lock()
		for i := range app.Threads {
			if app.Threads[i].Id == threadId {
				app.Threads[i].WorkspaceFolder = path
				app.Threads[i].Dirty = true
				break
			}
		}
		app.mu.Unlock()
	}
	return playgroundFolderSuggestResponse{Path: path}, nil
}

func (app *InferencePlaygroundApp) playgroundProbeJobRpcHandler(req playgroundProbeJobRequest) playgroundProbeJobResponse {
	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, req.JobId)
	if errMsg != "" {
		return playgroundProbeJobResponse{Supported: false, Reason: errMsg}
	}
	if job.Status.State != orcapi.JobStateRunning {
		return playgroundProbeJobResponse{Supported: false, Reason: fmt.Sprintf("job is currently %s", job.Status.State)}
	}
	ok, reason := playgroundProbeJobAgent(job.Id)
	return playgroundProbeJobResponse{Supported: ok, Reason: reason}
}

func (app *InferencePlaygroundApp) workspaceStatusForThreadLocked(threadId string) playgroundWorkspaceStatus {
	thread, hasThread := app.threadByIdLocked(threadId)
	workbenchId := ""
	if hasThread {
		workbenchId = strings.TrimSpace(thread.WorkbenchId)
	}

	status := playgroundWorkspaceStatus{
		ProviderId:  cfg.Provider.Id,
		WorkbenchId: workbenchId,
	}
	workbench, hasWorkbench := app.workbenchByIdLocked(workbenchId)
	if hasWorkbench {
		status.WorkbenchName = workbench.Name
		status.FolderPath = workbench.FolderPath
		if workbench.JobId != "" {
			status.JobId = workbench.JobId
		}
	} else if workbenchId != "" {
		status.WorkbenchId = ""
		if hasThread {
			thread.WorkbenchId = ""
			thread.Dirty = true
		}
	}

	jobId := status.JobId
	if jobId == "" && hasThread && thread.Workspace != nil {
		jobId = strings.TrimSpace(thread.Workspace.JobId)
		status.JobId = jobId
		if status.FolderPath == "" {
			status.FolderPath = strings.TrimSpace(thread.Workspace.FolderPath)
		}
	}
	if jobId == "" {
		return status
	}

	job, found := ctrl.JobRetrieve(jobId)
	if !found || job == nil {
		status.State = "UNKNOWN"
		status.Error = "Workbench job is not running; send a message to start it again"
		return status
	}
	if job.Status.State.IsFinal() {
		status.State = string(job.Status.State)
		status.Error = playgroundJobLastStatusMessage(job)
		return status
	}

	if hasThread && strings.TrimSpace(thread.WorkbenchId) != "" &&
		(thread.Workspace == nil || strings.TrimSpace(thread.Workspace.JobId) != jobId) {
		app.applyWorkbenchToThreadLocked(thread)
	}
	wsRef := agentloop.AgentWorkspaceRef{
		JobId:      jobId,
		ProviderId: status.ProviderId,
		WorkDir:    agentloop.AgentDefaultWorkspaceDir,
		FolderPath: status.FolderPath,
	}
	if hasThread && thread.Workspace != nil {
		wsRef = *thread.Workspace
		wsRef.JobId = jobId
		if status.FolderPath != "" {
			wsRef.FolderPath = status.FolderPath
		}
	}
	wsCtx := inferenceAgentBuildWorkspaceContext(job, threadId, &wsRef)
	status.Attached = true
	status.JobId = wsCtx.JobId
	status.JobName = wsCtx.JobName
	status.AppName = wsCtx.AppName
	status.State = wsCtx.State
	status.Cpu = wsCtx.Cpu
	status.MemoryGb = wsCtx.MemoryGb
	status.Gpu = wsCtx.Gpu
	status.TimeRemainingSeconds = wsCtx.TimeRemainingSeconds
	status.DynamicFolderMounts = wsCtx.DynamicFolderMounts
	status.FolderPath = wsCtx.FolderPath
	status.Mounts = wsCtx.Mounts
	status.Interfaces = wsCtx.Interfaces
	return status
}

func hasThreadPendingApproval(thread *playgroundChatThread) bool {
	return thread != nil && thread.PendingApproval != nil && thread.PendingApproval.Active
}

func playgroundJobLastStatusMessage(job *orcapi.Job) string {
	if job == nil {
		return ""
	}
	for i := len(job.Updates) - 1; i >= 0; i-- {
		if !job.Updates[i].Status.Present {
			continue
		}
		if message := strings.TrimSpace(job.Updates[i].Status.Value); message != "" {
			return message
		}
	}
	return ""
}

func playgroundJobOutputFolderInternal(job *orcapi.Job) string {
	if job == nil {
		return ""
	}
	if job.Output.OutputFolder.Present && strings.TrimSpace(job.Output.OutputFolder.Value) != "" {
		if internalPath, ok, _ := filesystem.UCloudToInternal(strings.TrimSpace(job.Output.OutputFolder.Value)); ok {
			return internalPath
		}
	}
	if !job.Status.ResolvedApplication.Present {
		return ""
	}
	root, _, herr := filesystem.InitializeMemberFiles(job.Owner.CreatedBy, job.Owner.Project)
	if herr != nil {
		return ""
	}
	title := strings.TrimSpace(job.Status.ResolvedApplication.Value.Metadata.Title)
	if title == "" {
		return ""
	}
	return filepath.Join(root, "Jobs", title, job.Id)
}

func playgroundJobFailureLog(job *orcapi.Job) (string, string) {
	folder := playgroundJobOutputFolderInternal(job)
	if folder == "" {
		return "", ""
	}
	candidates := []string{"init-script-preparation.log", "stdout-0.log"}
	for _, name := range candidates {
		fullPath := filepath.Join(folder, name)
		data, err := filesystem.ReadFile(fullPath, playgroundJobFailureLogReadCap)
		if err != nil {
			continue
		}
		text := strings.TrimSpace(strings.ToValidUTF8(string(data), ""))
		if text == "" {
			continue
		}
		if len(text) > playgroundJobFailureLogMaxBytes {
			tail := strings.ToValidUTF8(text[len(text)-playgroundJobFailureLogMaxBytes:], "")
			text = "[earlier log output omitted]\n" + tail
		}
		return text, name
	}
	return "", ""
}

func playgroundWorkspaceJobFailureMessage(jobId string) string {
	job, ok := ctrl.JobRetrieve(jobId)
	if !ok || job == nil {
		return "The workbench job is no longer available."
	}
	if job.Status.State.IsFinal() {
		if message := playgroundJobLastStatusMessage(job); message != "" {
			return fmt.Sprintf("Workbench job %s: %s", job.Status.State, message)
		}
		return fmt.Sprintf("Workbench job ended (%s).", job.Status.State)
	}
	return "Lost connection to the workbench job. Send another message to reconnect."
}

func (app *InferencePlaygroundApp) handleWorkspaceAttachLocked(threadId string, jobId string, folderPath string, workbenchId string, newThread bool) string {
	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, jobId)
	if errMsg != "" {
		app.hubBroadcastNoticeLocked(threadId, 1, errMsg)
		return ""
	}

	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId != "" {
		if _, ok := app.workbenchIndexLocked(workbenchId); !ok {
			workbenchId = ""
		}
	}

	var target *playgroundChatThread
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			target = &app.Threads[i]
			break
		}
	}
	if target == nil {
		newThread = true
	} else if target.WorkbenchId != "" && workbenchId != "" && target.WorkbenchId != workbenchId {
		newThread = true
	}

	createdNew := false
	if newThread {
		now := time.Now().UnixMilli()
		thread := playgroundChatThread{
			Id:             "thread-" + util.SecureToken(),
			Title:          "New thread",
			CreatedAt:      now,
			UpdatedAt:      now,
			WorkbenchId:    workbenchId,
			MachineOptions: slices.Clone(app.agentMachineOptionsForThreadLocked("")),
			Dirty:          true,
		}
		app.Threads = append([]playgroundChatThread{thread}, app.Threads...)
		target = &app.Threads[0]
		threadId = thread.Id
		createdNew = true
	}
	if target == nil {
		return ""
	}

	if workbenchId != "" {
		target.WorkbenchId = workbenchId
	}
	if target.Workspace != nil && strings.TrimSpace(target.Workspace.JobId) != "" && target.Workspace.JobId != job.Id {
		app.closeAgentMux(threadId)
		inferenceAgentLeaseDelete(threadId)
	}
	workbench := app.ensureWorkbenchForThreadLocked(target, job, folderPath)
	if workbench == nil {
		return ""
	}
	app.updateWorkbenchFromJobLocked(workbench, job, folderPath)
	persisted := inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, workbench)
	target.WorkbenchId = workbench.Id
	app.applyWorkbenchToThreadLocked(target)
	target.Dirty = true
	target.UpdatedAt = time.Now().UnixMilli()
	app.hubBroadcastWorkbenchUpsertLocked(*workbench)
	app.hubBroadcastThreadSummaryLocked(threadId)
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	if !persisted {
		app.hubBroadcastNoticeLocked(threadId, 1, "Could not save the workbench record")
	}

	if job.Status.State == orcapi.JobStateRunning {
		wbEnabled := playgroundWorkbenchNormalizeInternetAccess(workbench.InternetAccess) == playgroundWorkbenchInternetEnabled
		go func(jId string, enabled bool) {
			_ = shared.JobApplyInternetAccess(jId, enabled)
		}(job.Id, wbEnabled)
	} else if !job.Status.State.IsFinal() {
		go app.watchWorkspaceJobStartup(threadId, job.Id)
	}
	if createdNew {
		return threadId
	}
	return ""
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) watchWorkspaceJobStartup(threadId string, jobId string) {
	ctx := app.hubCtx
	deadline := time.Now().Add(playgroundWorkspaceStartWait)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return
		case <-time.After(playgroundWorkspacePollTick):
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok || job == nil {
			return
		}
		app.mu.Lock()
		app.hubBroadcastWorkspaceStatusLocked(threadId)
		app.mu.Unlock()
		if job.Status.State == orcapi.JobStateRunning || job.Status.State.IsFinal() {
			return
		}
	}
}

func (app *InferencePlaygroundApp) handleWorkspaceDetachLocked(threadId string) {
	if threadId == "" {
		return
	}
	app.closeAgentMux(threadId)
	inferenceAgentLeaseDelete(threadId)
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			app.Threads[i].Workspace = nil
			app.Threads[i].WorkspaceJobId = ""
			app.Threads[i].WorkbenchId = ""
			app.Threads[i].PendingApproval = nil
			if app.Threads[i].RunState == agentloop.AgentRunStateRunning || app.Threads[i].RunState == agentloop.AgentRunStateAwaitingApproval {
				app.Threads[i].RunState = agentloop.AgentRunStateIdle
			}
			app.Threads[i].Dirty = true
			app.Threads[i].UpdatedAt = time.Now().UnixMilli()
			break
		}
	}
	app.setThreadLoading(threadId, false)
	app.hubBroadcastApprovalLocked(threadId, nil)
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	app.hubBroadcastThreadSummaryLocked(threadId)
}

func (app *InferencePlaygroundApp) closeAgentMux(threadId string) {
	if app.agentMuxClients == nil {
		return
	}
	if client, ok := app.agentMuxClients[threadId]; ok {
		delete(app.agentMuxClients, threadId)
		client.close()
	}
}

func (app *InferencePlaygroundApp) closeAllAgentMux() {
	if app.agentMuxClients == nil {
		return
	}
	for id, client := range app.agentMuxClients {
		delete(app.agentMuxClients, id)
		client.close()
	}
}

func (app *InferencePlaygroundApp) threadHasAttachedJobLocked(threadId string) (*agentloop.AgentWorkspaceRef, bool) {
	for i := range app.Threads {
		if app.Threads[i].Id == threadId && app.Threads[i].Workspace != nil && strings.TrimSpace(app.Threads[i].Workspace.JobId) != "" {
			wsCopy := *app.Threads[i].Workspace
			return &wsCopy, true
		}
	}
	return nil, false
}

func (app *InferencePlaygroundApp) playgroundCopyAttachmentsToWorkspaceJob(job *orcapi.Job, threadId string, folderPath string, attachments []playgroundChatAttachment) {
	if job == nil || len(attachments) == 0 {
		return
	}
	internalTarget := ""
	if strings.TrimSpace(folderPath) != "" {
		if internal, ok, _ := filesystem.UCloudToInternal(strings.TrimSpace(folderPath)); ok {
			internalTarget = internal
		}
	}
	if internalTarget == "" {
		outputFolder := strings.TrimSpace(job.Output.OutputFolder.Value)
		if outputFolder == "" {
			return
		}
		internal, ok, _ := filesystem.UCloudToInternal(outputFolder)
		if !ok {
			return
		}
		internalTarget = internal
	}
	attachDir := filepath.Join(internalTarget, "attachments", threadId)
	for _, att := range attachments {
		name := filepath.Base(strings.TrimSpace(att.FileName))
		if name == "" || name == "." || name == "/" {
			continue
		}
		if att.Kind == "text" && att.Text != "" {
			if filesystem.DoCreateFolder(attachDir) == nil {
				_ = filesystem.WriteFileAtomic(filepath.Join(attachDir, name), []byte(att.Text), 0660)
			}
			continue
		}
		if att.AttachmentId != "" {
			if record, found := attachmentLookup(att.AttachmentId); found {
				if srcPath, _, pathErr := attachmentPath(record); pathErr == nil {
					if data, readErr := filesystem.ReadFile(srcPath, attachmentMaxFileBytes); readErr == nil && len(data) > 0 {
						if filesystem.DoCreateFolder(attachDir) == nil {
							_ = filesystem.WriteFileAtomic(filepath.Join(attachDir, name), data, 0660)
						}
					}
				}
			}
		}
	}
}

func playgroundWorkbenchStartPart(status string, body string) playgroundChatMessagePart {
	return playgroundChatMessagePart{
		Kind:     "tool",
		Summary:  playgroundWorkbenchStartTool,
		Body:     body,
		ToolName: playgroundWorkbenchStartTool,
		Status:   status,
	}
}

func (app *InferencePlaygroundApp) runWorkspaceTurn(
	ctx context.Context,
	threadId string,
	assistantIndex int,
	request InferenceChatRequest,
	attachments []playgroundChatAttachment,
) {
	if err := app.playgroundPrepareImages(ctx, threadId); err != nil {
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, err.Why)
		return
	}
	if err := app.playgroundPrepareAudio(ctx, threadId); err != nil {
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, err.Why)
		return
	}

	app.mu.Lock()
	ws, hasWs := app.threadHasAttachedJobLocked(threadId)
	if !hasWs {
		app.mu.Unlock()
		app.runChatResponse(ctx, app.walletOwner(), threadId, assistantIndex, request)
		return
	}
	var history []playgroundChatMessage
	var latestCompaction *agentloop.AgentCompactionRecord
	var threadCopy playgroundChatThread
	var model InferenceModel
	vision := false
	nativeAudio := false
	inlineImages := false
	found := false
	for i := range app.Threads {
		if app.Threads[i].Id == threadId && assistantIndex < len(app.Threads[i].Messages) {
			model, _ = app.modelByName(request.Model)
			vision = slices.Contains(model.Capabilities, InferenceVision)
			nativeAudio = slices.Contains(model.Capabilities, InferenceAudio)
			inlineImages = !inferenceModelEndpointIsLocal(model)
			history, latestCompaction = playgroundThreadHistorySliceForRequest(app.Threads[i], assistantIndex)
			app.Threads[i].RunState = agentloop.AgentRunStateRunning
			app.Threads[i].PendingApproval = nil
			threadCopy = app.Threads[i]
			found = true
			break
		}
	}
	hasTranscription := app.TranscriptionModel != ""
	hasImageGen := app.ImageGenerationModel != ""
	hasImageEdit := app.ImageEditModel != ""
	internetAccess := playgroundWorkbenchInternetDisabled
	if wb, hasWb := app.workbenchByIdLocked(threadCopy.WorkbenchId); hasWb {
		internetAccess = playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess)
	}
	extraToolsInf := playgroundImageToolDefinitions(hasImageGen, hasImageEdit)
	if hasTranscription {
		extraToolsInf = append(extraToolsInf, app.playgroundTranscriptionToolDefinition())
	}
	app.mu.Unlock()

	if !found {
		return
	}

	if turn, _ := ctx.Value(playgroundTurnKey{}).(*playgroundTurn); turn != nil && turn.InvokedSkillPrompt != "" && len(history) > 0 && history[len(history)-1].Role == "user" {
		history[len(history)-1].Content = turn.InvokedSkillPrompt
	}

	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, ws.JobId)
	if errMsg != "" {
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, errMsg)
		return
	}

	startedAt := time.Now().UnixMilli()
	if turn, _ := ctx.Value(playgroundTurnKey{}).(*playgroundTurn); turn != nil && turn.StartedAt > 0 {
		startedAt = turn.StartedAt
	}

	startupPartAdded := job.Status.State != orcapi.JobStateRunning && !job.Status.State.IsFinal()
	if startupPartAdded {
		app.appendThreadAssistantPart(threadId, assistantIndex, playgroundWorkbenchStartPart(
			"running",
			fmt.Sprintf("Waiting for the workbench compute job to start.\nJob: %s\nState: %s", job.Id, job.Status.State),
		), request.Model, startedAt)
	}
	failStartup := func(body string) {
		if !startupPartAdded {
			return
		}
		app.appendThreadAssistantPart(threadId, assistantIndex,
			playgroundWorkbenchStartPart("error", body), request.Model, startedAt)
	}

	waitDeadline := time.Now().Add(playgroundWorkspaceStartWait)
	for job.Status.State != orcapi.JobStateRunning {
		if job.Status.State.IsFinal() {
			body := fmt.Sprintf("The workbench compute job failed to start.\nJob: %s\nState: %s", job.Id, job.Status.State)
			if message := strings.TrimSpace(playgroundJobLastStatusMessage(job)); message != "" {
				body += "\n" + message
			}
			failStartup(body)
			app.runChatAfterWorkspaceFailure(ctx, threadId, assistantIndex, request, job)
			return
		}
		if time.Now().After(waitDeadline) {
			failStartup("Timed out waiting for the workbench compute job to start.")
			app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, "Timed out waiting for the compute job to start")
			return
		}
		select {
		case <-ctx.Done():
			failStartup("Cancelled while waiting for the workbench compute job to start.")
			app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, "Cancelled while waiting for the compute job")
			return
		case <-time.After(playgroundWorkspacePollTick):
		}
		updated, ok := ctrl.JobRetrieve(ws.JobId)
		if !ok || updated == nil {
			failStartup("The workbench compute job is no longer available.")
			app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, "Compute job is no longer available")
			return
		}
		job = updated
		app.mu.Lock()
		app.hubBroadcastWorkspaceStatusLocked(threadId)
		app.mu.Unlock()
	}

	if startupPartAdded {
		app.appendThreadAssistantPart(threadId, assistantIndex, playgroundWorkbenchStartPart(
			"completed",
			fmt.Sprintf("The workbench compute job is running.\nJob: %s", job.Id),
		), request.Model, startedAt)
	}

	app.mu.Lock()
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			threadCopy = app.Threads[i]
			break
		}
	}
	app.mu.Unlock()

	if ok, reason := playgroundProbeJobAgent(job.Id); !ok {
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, reason)
		return
	}

	app.playgroundCopyAttachmentsToWorkspaceJob(job, threadId, ws.FolderPath, attachments)

	request.Messages = app.playgroundImageRequestMessages(request.Messages, history, vision, inlineImages, nativeAudio)
	request.Messages = playgroundInsertCompactionMessages(request.Messages, latestCompaction)
	app.playgroundAddTranscriptHistory(&request, history)

	threadCopy.Dirty = true
	inferencePlaygroundThreadWriteSingle(app.Owner.CreatedBy, app.Owner.Project, &threadCopy)

	token := inferenceAgentLeaseUpsert(threadId, job.Id, app.Owner, agentloop.AgentRunStateRunning, threadCopy.Revision, nil)

	var agentReq agentloop.AgentChatRequest
	if rawReq, err := json.Marshal(request); err == nil {
		_ = json.Unmarshal(rawReq, &agentReq)
	}
	var agentThread agentloop.AgentPersistedThread
	if rawThread, err := json.Marshal(playgroundThreadPersisted(threadCopy)); err == nil {
		_ = json.Unmarshal(rawThread, &agentThread)
	}
	var extraTools []agentloop.AgentChatTool
	if rawTools, err := json.Marshal(extraToolsInf); err == nil {
		_ = json.Unmarshal(rawTools, &extraTools)
	}

	contextWindow := 0
	if model.ContextWindow != nil {
		contextWindow = *model.ContextWindow
	}
	title := strings.TrimSpace(model.Title)
	if title == "" {
		title = strings.TrimSpace(model.Name)
	}

	muxClient, err := playgroundOpenAgentMux(job.Id, threadId)
	if err != nil {
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, "Failed to connect to the job agent: "+err.Error())
		return
	}

	app.mu.Lock()
	if app.agentMuxClients == nil {
		app.agentMuxClients = map[string]*playgroundAgentMuxClient{}
	}
	if prev, ok := app.agentMuxClients[threadId]; ok {
		prev.close()
	}
	app.agentMuxClients[threadId] = muxClient
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	app.mu.Unlock()

	var preloadedSkills []agentloop.AgentSkillLoaded
	if turn, _ := ctx.Value(playgroundTurnKey{}).(*playgroundTurn); turn != nil && len(turn.PreloadedSkills) > 0 {
		preloadedSkills = turn.PreloadedSkills
	}

	startPayload := &agentloop.AgentStartTurnPayload{
		ThreadId:         threadId,
		JobId:            job.Id,
		AgentToken:       token,
		AssistantIndex:   assistantIndex,
		Revision:         threadCopy.Revision,
		ModelTitle:       title,
		ModelProvider:    playgroundModelProvider(model),
		ContextWindow:    contextWindow,
		HasTranscription: hasTranscription,
		HasImageGen:      hasImageGen,
		HasImageEdit:     hasImageEdit,
		DisableTools:     model.ChatSettings.DisableTools,
		InternetAccess:   internetAccess,
		ExtraTools:       extraTools,
		PreloadedSkills:  preloadedSkills,
		Request:          agentReq,
		Thread:           agentThread,
		StartedAt:        time.Now().UnixMilli(),
		MaxIterations:    agentloop.AgentDefaultMaxIterationsTier2,
	}

	if err := muxClient.send(agentloop.AgentMuxMessage{
		Op:        agentloop.AgentMuxOpStartTurn,
		ThreadId:  threadId,
		StartTurn: startPayload,
	}); err != nil {
		muxClient.close()
		app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, "Failed to start agent turn in the job: "+err.Error())
		return
	}

	if !app.consumeAgentMuxLoop(threadId, muxClient) {
		currentJob, ok := ctrl.JobRetrieve(job.Id)
		if ok && currentJob != nil && currentJob.Status.State.IsFinal() {
			app.runChatAfterWorkspaceFailure(ctx, threadId, assistantIndex, request, currentJob)
		} else {
			app.finishWorkspaceTurnWithError(threadId, assistantIndex, request.Model, playgroundWorkspaceJobFailureMessage(job.Id))
		}
	}
}

func (app *InferencePlaygroundApp) reattachWorkspaceTurnIfActive(threadId string) {
	app.mu.Lock()
	ws, hasWs := app.threadHasAttachedJobLocked(threadId)
	if !hasWs {
		app.mu.Unlock()
		return
	}
	if app.agentMuxClients != nil && app.agentMuxClients[threadId] != nil {
		app.mu.Unlock()
		return
	}
	app.mu.Unlock()

	lease, hasLease := inferenceAgentLeaseGet(threadId)
	if !hasLease || lease.JobId != ws.JobId {
		return
	}
	if lease.RunState != agentloop.AgentRunStateRunning && lease.RunState != agentloop.AgentRunStateAwaitingApproval {
		return
	}

	job, found := ctrl.JobRetrieve(ws.JobId)
	if !found || job == nil || job.Status.State != orcapi.JobStateRunning {
		inferenceAgentLeaseUpdateState(threadId, agentloop.AgentRunStateInterrupted, lease.Revision, nil)
		app.mu.Lock()
		for i := range app.Threads {
			if app.Threads[i].Id == threadId {
				app.Threads[i].RunState = agentloop.AgentRunStateInterrupted
				app.Threads[i].PendingApproval = nil
				app.Threads[i].Dirty = true
				break
			}
		}
		app.setThreadLoading(threadId, false)
		app.hubBroadcastApprovalLocked(threadId, nil)
		app.hubBroadcastWorkspaceStatusLocked(threadId)
		app.hubScheduleIdleLocked()
		app.mu.Unlock()
		return
	}

	muxClient, err := playgroundOpenAgentMux(job.Id, threadId)
	if err != nil {
		return
	}

	app.mu.Lock()
	if app.agentMuxClients == nil {
		app.agentMuxClients = map[string]*playgroundAgentMuxClient{}
	}
	if prev, ok := app.agentMuxClients[threadId]; ok {
		prev.close()
	}
	app.agentMuxClients[threadId] = muxClient
	app.setThreadLoading(threadId, true)
	app.mu.Unlock()

	if err := muxClient.send(agentloop.AgentMuxMessage{
		Op:       agentloop.AgentMuxOpAttach,
		ThreadId: threadId,
		LastSeq:  0,
	}); err != nil {
		muxClient.close()
		return
	}

	go func() {
		if app.consumeAgentMuxLoop(threadId, muxClient) {
			return
		}
		currentJob, ok := ctrl.JobRetrieve(job.Id)
		if ok && currentJob != nil && currentJob.Status.State.IsFinal() {
			app.reportWorkspaceJobFailure(threadId, job.Id, -1, "")
		} else {
			app.finishWorkspaceTurnWithError(threadId, -1, "", playgroundWorkspaceJobFailureMessage(job.Id))
		}
	}()
}

func (app *InferencePlaygroundApp) consumeAgentMuxLoop(threadId string, client *playgroundAgentMuxClient) bool {
	sessionCtx := app.hubCtx
	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-sessionCtx.Done():
			client.close()
		case <-stopWatch:
		}
	}()
	defer close(stopWatch)
	defer func() {
		app.mu.Lock()
		if app.agentMuxClients != nil && app.agentMuxClients[threadId] == client {
			delete(app.agentMuxClients, threadId)
		}
		app.mu.Unlock()
		client.close()
	}()

	for {
		msg, err := agentloop.AgentMuxReadMessage(client.stdoutR)
		if err != nil {
			return false
		}
		switch msg.Op {
		case agentloop.AgentMuxOpSnapshot:
			if msg.Thread != nil {
				app.applyAgentSnapshot(threadId, *msg.Thread, msg.RunState)
			} else if msg.RunState == agentloop.AgentRunStateIdle {
				app.mu.Lock()
				app.setThreadLoading(threadId, false)
				app.hubBroadcastApprovalLocked(threadId, nil)
				app.hubBroadcastWorkspaceStatusLocked(threadId)
				app.hubScheduleIdleLocked()
				app.mu.Unlock()
				return true
			}

		case agentloop.AgentMuxOpEvent:
			if msg.Event == nil {
				continue
			}
			done := app.applyAgentEvent(threadId, *msg.Event)
			if done {
				return true
			}
		}
	}
}

func (app *InferencePlaygroundApp) applyAgentSnapshot(threadId string, persistedAgent agentloop.AgentPersistedThread, runState string) {
	var persisted playgroundPersistedThread
	raw, err := json.Marshal(persistedAgent)
	if err != nil || json.Unmarshal(raw, &persisted) != nil {
		return
	}
	loaded, ok := playgroundThreadFromPersisted(persisted)
	if !ok {
		return
	}

	app.mu.Lock()
	if thread, ok := app.threadByIdLocked(threadId); ok {
		loaded.StoragePath = thread.StoragePath
		loaded.Workspace = thread.Workspace
		loaded.WorkspaceJobId = thread.WorkspaceJobId
		loaded.WorkspaceFolder = thread.WorkspaceFolder
		loaded.WorkbenchId = thread.WorkbenchId
		loaded.MachineOptions = thread.MachineOptions
		loaded.CompactionTestRemaining = thread.CompactionTestRemaining
		if loaded.ParentThreadId == "" {
			loaded.ParentThreadId = thread.ParentThreadId
		}
		if loaded.SubagentMode == "" {
			loaded.SubagentMode = thread.SubagentMode
		}
		if loaded.SubagentStatus == "" {
			loaded.SubagentStatus = thread.SubagentStatus
		}
		if loaded.StartedAt == 0 {
			loaded.StartedAt = thread.StartedAt
		}
		if loaded.FinishedAt == 0 {
			loaded.FinishedAt = thread.FinishedAt
		}
		if len(loaded.Compactions) == 0 && len(thread.Compactions) > 0 {
			loaded.Compactions = thread.Compactions
		}
		*thread = loaded
	}
	isActive := runState == agentloop.AgentRunStateRunning || runState == agentloop.AgentRunStateAwaitingApproval
	app.setThreadLoading(threadId, isActive)
	if thread, ok := app.threadByIdLocked(threadId); ok {
		detail := app.hubThreadDetailLocked(thread)
		for conn := range app.conns {
			if conn.activeThreadId == threadId {
				app.hubSendThreadOpened(conn, detail)
			}
		}
		if thread.ParentThreadId != "" {
			app.hubBroadcastTasksLocked(thread.ParentThreadId)
		} else {
			app.hubBroadcastThreadSummaryLocked(threadId)
		}
	}
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) applyAgentEvent(threadId string, ev agentloop.AgentStreamEvent) bool {
	switch ev.Kind {
	case "delta":
		app.mu.Lock()
		app.updateAgentThreadAssistant(
			threadId,
			ev.AssistantIndex,
			ev.Content,
			ev.Reasoning,
			ev.ReasoningSegment,
			ev.ModelName,
			ev.StartedAt,
			ev.FirstTokenAt,
			0,
			ev.OutputTokens,
			ev.GenerationMs,
		)
		app.mu.Unlock()
		return false

	case "part":
		if ev.Part != nil {
			var part playgroundChatMessagePart
			if raw, err := json.Marshal(ev.Part); err == nil && json.Unmarshal(raw, &part) == nil {
				app.appendThreadAssistantPart(threadId, ev.AssistantIndex, part, ev.ModelName, ev.StartedAt)
			}
		}
		return false

	case "usage":
		app.broadcastLiveUsage(threadId, InferenceChatUsage{
			PromptTokens:        int(ev.Usage.PromptTokens),
			CompletionTokens:    int(ev.Usage.CompletionTokens),
			TotalTokens:         int(ev.Usage.TotalTokens),
			PromptTokensDetails: util.OptValue(InferenceChatTokenDetails{CachedTokens: int(ev.Usage.CachedTokens)}),
		}, InferenceChatUsage{
			PromptTokens:        int(ev.LastUsage.PromptTokens),
			CompletionTokens:    int(ev.LastUsage.CompletionTokens),
			TotalTokens:         int(ev.LastUsage.TotalTokens),
			PromptTokensDetails: util.OptValue(InferenceChatTokenDetails{CachedTokens: int(ev.LastUsage.CachedTokens)}),
		})
		return false

	case "processes":
		app.mu.Lock()
		rootId := app.rootThreadIdLocked(threadId)
		if app.ThreadProcesses == nil {
			app.ThreadProcesses = map[string][]agentloop.AgentProcessInfo{}
		}
		app.ThreadProcesses[rootId] = ev.Processes
		app.hubBroadcastTasksLocked(rootId)
		app.mu.Unlock()
		return false

	case "approval":
		app.mu.Lock()
		var activeApproval *agentloop.AgentPendingApproval
		parentId := ""
		if thread, ok := app.threadByIdLocked(threadId); ok {
			thread.RunState = ev.RunState
			if ev.Approval != nil && ev.Approval.Active {
				copyApproval := *ev.Approval
				thread.PendingApproval = &copyApproval
				activeApproval = &copyApproval
			} else {
				thread.PendingApproval = nil
			}
			if thread.ParentThreadId != "" {
				parentId = thread.ParentThreadId
				if activeApproval != nil {
					thread.SubagentStatus = "awaiting_approval"
				} else if thread.SubagentStatus == "awaiting_approval" {
					thread.SubagentStatus = "running"
				}
			}
		}
		app.hubBroadcastApprovalLocked(threadId, activeApproval)
		app.hubBroadcastWorkspaceStatusLocked(threadId)
		if parentId != "" {
			app.hubBroadcastTasksLocked(parentId)
			app.playgroundSubagentNotifyWaitersLocked(parentId)
		}
		app.mu.Unlock()
		return false

	case "complete":
		app.mu.Lock()
		app.updateAgentThreadAssistant(
			threadId,
			ev.AssistantIndex,
			ev.Content,
			ev.Reasoning,
			"",
			ev.ModelName,
			ev.StartedAt,
			ev.FirstTokenAt,
			ev.FinishedAt,
			ev.OutputTokens,
			ev.GenerationMs,
		)
		parentId := ""
		if thread, ok := app.threadByIdLocked(threadId); ok {
			thread.RunState = agentloop.AgentRunStateIdle
			thread.PendingApproval = nil
			thread.Revision++
			if thread.ParentThreadId != "" {
				parentId = thread.ParentThreadId
				thread.FinishedAt = ev.FinishedAt
				if thread.FinishedAt == 0 {
					thread.FinishedAt = time.Now().UnixMilli()
				}
				if thread.SubagentStatus != "stopped" {
					if strings.TrimSpace(ev.Error) != "" {
						thread.SubagentStatus = "failed"
					} else {
						thread.SubagentStatus = "completed"
					}
				}
			}
		}
		app.applyChatUsage(threadId, InferenceChatUsage{
			PromptTokens:        int(ev.Usage.PromptTokens),
			CompletionTokens:    int(ev.Usage.CompletionTokens),
			TotalTokens:         int(ev.Usage.TotalTokens),
			PromptTokensDetails: util.OptValue(InferenceChatTokenDetails{CachedTokens: int(ev.Usage.CachedTokens)}),
		}, InferenceChatUsage{
			PromptTokens:        int(ev.LastUsage.PromptTokens),
			CompletionTokens:    int(ev.LastUsage.CompletionTokens),
			TotalTokens:         int(ev.LastUsage.TotalTokens),
			PromptTokensDetails: util.OptValue(InferenceChatTokenDetails{CachedTokens: int(ev.LastUsage.CachedTokens)}),
		})
		app.setThreadLoading(threadId, false)
		app.hubBroadcastApprovalLocked(threadId, nil)
		app.hubBroadcastWorkspaceStatusLocked(threadId)
		if thread, ok := app.threadByIdLocked(threadId); ok && ev.AssistantIndex >= 0 && ev.AssistantIndex < len(thread.Messages) {
			app.hubBroadcastMessageFinishLocked(threadId, thread.Revision, ev.AssistantIndex, thread.Messages[ev.AssistantIndex])
			if parentId == "" {
				app.hubBroadcastThreadSummaryLocked(threadId)
			}
		}
		app.flushThreadImmediateLocked(threadId)
		if parentId != "" {
			app.hubBroadcastTasksLocked(parentId)
			app.playgroundSubagentNotifyWaitersLocked(parentId)
		}
		app.hubScheduleIdleLocked()
		app.mu.Unlock()
		if parentId == "" {
			go app.playgroundMaybeTriggerBackgroundCompaction(threadId, ev.ModelName)
		}
		return true
	}
	return false
}

func (app *InferencePlaygroundApp) detachWorkspaceJobLocked(threadId string) {
	app.closeAgentMux(threadId)
	inferenceAgentLeaseDelete(threadId)
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			app.Threads[i].Workspace = nil
			app.Threads[i].WorkspaceJobId = ""
			app.Threads[i].Dirty = true
			break
		}
	}
}

func (app *InferencePlaygroundApp) reportWorkspaceJobFailure(threadId string, jobId string, assistantIndex int, modelName string) {
	app.mu.Lock()
	app.detachWorkspaceJobLocked(threadId)
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	app.mu.Unlock()
	app.finishWorkspaceTurnWithError(threadId, assistantIndex, modelName, playgroundWorkspaceJobFailureMessage(jobId))
}

func (app *InferencePlaygroundApp) runChatAfterWorkspaceFailure(ctx context.Context, threadId string, assistantIndex int, request InferenceChatRequest, failedJob *orcapi.Job) {
	failureLog, failureLogFile := playgroundJobFailureLog(failedJob)
	statusMsg := playgroundJobLastStatusMessage(failedJob)
	failedJobId := ""
	failedState := ""
	if failedJob != nil {
		failedJobId = failedJob.Id
		failedState = string(failedJob.Status.State)
	}

	app.mu.Lock()
	app.detachWorkspaceJobLocked(threadId)
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	app.prepareChatToolsForThreadLocked(threadId, &request)
	if systemPrompt := app.chatSystemPromptForThreadLocked(threadId, request.Model); systemPrompt != "" {
		system := InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(systemPrompt)}
		if len(request.Messages) > 0 && request.Messages[0].Role == "system" {
			request.Messages[0] = system
		} else {
			request.Messages = append([]InferenceChatMessage{system}, request.Messages...)
		}
	}
	if len(request.Messages) > 0 && request.Messages[len(request.Messages)-1].Role == "tool" {
		var prev map[string]any
		if json.Unmarshal([]byte(request.Messages[len(request.Messages)-1].Content.String()), &prev) == nil && prev["status"] == "attached" {
			updated := map[string]any{
				"status":  "failed",
				"job_id":  failedJobId,
				"state":   failedState,
				"error":   firstNonEmpty(statusMsg, "workbench job failed to start"),
				"message": "The workbench job failed before starting. Inspect the failure log and call propose_init_script_update to fix the initialization script and restart the workbench.",
			}
			if failureLog != "" {
				updated["failure_log"] = failureLog
			}
			if failureLogFile != "" {
				updated["failure_log_file"] = failureLogFile
			}
			request.Messages[len(request.Messages)-1].Content = inferenceChatTextContent(playgroundToolJSON(updated))
		}
	}
	app.mu.Unlock()
	app.runChatResponse(ctx, app.walletOwner(), threadId, assistantIndex, request)
}

func (app *InferencePlaygroundApp) finishWorkspaceTurnWithError(threadId string, assistantIndex int, modelName string, errMsg string) {
	app.mu.Lock()
	app.unregisterChatCancel(threadId)
	now := time.Now().UnixMilli()
	app.updateThreadAssistant(threadId, assistantIndex, errMsg, "", "", false, modelName, now, now, now, 0, 0)
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			app.Threads[i].RunState = agentloop.AgentRunStateIdle
			app.Threads[i].PendingApproval = nil
			app.Threads[i].Revision++
			app.Threads[i].Dirty = true
			break
		}
	}
	app.setThreadLoading(threadId, false)
	app.hubBroadcastApprovalLocked(threadId, nil)
	app.hubBroadcastWorkspaceStatusLocked(threadId)
	if thread, ok := app.threadByIdLocked(threadId); ok && assistantIndex >= 0 && assistantIndex < len(thread.Messages) {
		app.hubBroadcastMessageFinishLocked(threadId, thread.Revision, assistantIndex, thread.Messages[assistantIndex])
		app.hubBroadcastThreadSummaryLocked(threadId)
	}
	app.flushThreadImmediateLocked(threadId)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) requestWorkspaceProposal(ctx context.Context, threadId string, approval agentloop.AgentPendingApproval) agentloop.AgentApprovalDecision {
	app.workspaceProposalPendingMu.Lock()
	if app.workspaceProposalPending == nil {
		app.workspaceProposalPending = map[string]chan agentloop.AgentApprovalDecision{}
	}
	ch := make(chan agentloop.AgentApprovalDecision, 1)
	app.workspaceProposalPending[threadId] = ch
	app.workspaceProposalPendingMu.Unlock()

	app.mu.Lock()
	approval.Active = true
	approval.ThreadId = threadId
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			copyApproval := approval
			app.Threads[i].PendingApproval = &copyApproval
			app.Threads[i].RunState = agentloop.AgentRunStateAwaitingApproval
			break
		}
	}
	approvalCopy := approval
	app.hubBroadcastApprovalLocked(threadId, &approvalCopy)
	app.mu.Unlock()

	defer func() {
		app.workspaceProposalPendingMu.Lock()
		if app.workspaceProposalPending[threadId] == ch {
			delete(app.workspaceProposalPending, threadId)
		}
		app.workspaceProposalPendingMu.Unlock()

		app.mu.Lock()
		for i := range app.Threads {
			if app.Threads[i].Id == threadId {
				app.Threads[i].PendingApproval = nil
				if app.Threads[i].RunState == agentloop.AgentRunStateAwaitingApproval {
					if app.threadLoading(threadId) {
						app.Threads[i].RunState = agentloop.AgentRunStateRunning
					} else {
						app.Threads[i].RunState = agentloop.AgentRunStateIdle
					}
				}
				break
			}
		}
		app.hubBroadcastApprovalLocked(threadId, nil)
		app.mu.Unlock()
	}()

	select {
	case decision := <-ch:
		return decision
	case <-ctx.Done():
		return agentloop.AgentApprovalDecision{Approved: false, Error: "cancelled"}
	}
}

func (app *InferencePlaygroundApp) clearPendingApprovalLocked(threadId string) {
	if thread, ok := app.threadByIdLocked(threadId); ok {
		thread.PendingApproval = nil
		thread.Dirty = true
		if thread.ParentThreadId != "" {
			if thread.SubagentStatus == "awaiting_approval" {
				thread.SubagentStatus = "running"
			}
			app.hubBroadcastTasksLocked(thread.ParentThreadId)
			app.playgroundSubagentNotifyWaitersLocked(thread.ParentThreadId)
		}
	}
	app.hubBroadcastApprovalLocked(threadId, nil)
}

func (app *InferencePlaygroundApp) setThreadRunStateLocked(threadId string, state string) {
	if thread, ok := app.threadByIdLocked(threadId); ok {
		thread.RunState = state
	}
}

func (app *InferencePlaygroundApp) handleApprovalResponseWireLocked(req playgroundWireApprovalRespond) {
	threadId := strings.TrimSpace(req.ThreadId)
	if threadId == "" {
		return
	}
	toolCallId := strings.TrimSpace(req.ToolCallId)
	kind := strings.TrimSpace(req.Kind)
	decision := req.Decision

	app.workspaceProposalPendingMu.Lock()
	ch := app.workspaceProposalPending[threadId]
	app.workspaceProposalPendingMu.Unlock()

	if ch != nil || kind == agentloop.AgentApprovalWorkbench {
		app.clearPendingApprovalLocked(threadId)
		if ch == nil {
			app.setThreadRunStateLocked(threadId, agentloop.AgentRunStateIdle)
		}
		app.hubBroadcastWorkspaceStatusLocked(threadId)

		if decision.Approved && decision.JobId != "" {
			app.handleWorkspaceAttachLocked(threadId, decision.JobId, decision.FolderPath, decision.WorkbenchId, false)
		}

		if ch != nil {
			select {
			case ch <- decision:
			default:
			}
		}
		return
	}

	if app.agentMuxClients != nil {
		if client, ok := app.agentMuxClients[threadId]; ok {
			if kind == agentloop.AgentApprovalInternet {
				workbenchId := strings.TrimSpace(decision.WorkbenchId)
				jobId := ""
				if thread, hasThread := app.threadByIdLocked(threadId); hasThread {
					if workbenchId == "" {
						workbenchId = strings.TrimSpace(thread.WorkbenchId)
					}
					if workbenchId == "" && thread.PendingApproval != nil {
						workbenchId = strings.TrimSpace(thread.PendingApproval.WorkbenchId)
					}
					if thread.Workspace != nil {
						jobId = strings.TrimSpace(thread.Workspace.JobId)
					}
				}
				if wb, hasWb := app.workbenchByIdLocked(workbenchId); hasWb {
					wb.InternetAccessRequested = true
					if decision.Approved {
						wb.InternetAccess = playgroundWorkbenchInternetEnabled
					} else {
						wb.InternetAccess = playgroundWorkbenchInternetDisabled
					}
					wb.UpdatedAt = time.Now().UnixMilli()
					_ = inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, wb)
					app.hubBroadcastWorkbenchUpsertLocked(*wb)
					if jobId == "" {
						jobId = strings.TrimSpace(wb.JobId)
					}
				}
				app.clearPendingApprovalLocked(threadId)
				app.hubBroadcastWorkspaceStatusLocked(threadId)
				decisionCopy := decision
				go func() {
					if decisionCopy.Approved && jobId != "" {
						if applyErr := shared.JobApplyInternetAccess(jobId, true); applyErr != nil {
							decisionCopy.Approved = false
							decisionCopy.Error = applyErr.Why
						}
					}
					_ = client.send(agentloop.AgentMuxMessage{
						Op:               agentloop.AgentMuxOpApprovalResponse,
						ThreadId:         threadId,
						ToolCallId:       toolCallId,
						ApprovalDecision: &decisionCopy,
					})
				}()
				return
			}
			if kind == agentloop.AgentApprovalExposePort && decision.Approved && decision.AlwaysAllow {
				workbenchId := strings.TrimSpace(decision.WorkbenchId)
				if thread, hasThread := app.threadByIdLocked(threadId); hasThread {
					if workbenchId == "" {
						workbenchId = strings.TrimSpace(thread.WorkbenchId)
					}
					if workbenchId == "" && thread.PendingApproval != nil {
						workbenchId = strings.TrimSpace(thread.PendingApproval.WorkbenchId)
					}
				}
				if wb, hasWb := app.workbenchByIdLocked(workbenchId); hasWb && !wb.AllowExposePorts {
					wb.AllowExposePorts = true
					wb.UpdatedAt = time.Now().UnixMilli()
					_ = inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, wb)
					app.hubBroadcastWorkbenchUpsertLocked(*wb)
				}
			}
			_ = client.send(agentloop.AgentMuxMessage{
				Op:               agentloop.AgentMuxOpApprovalResponse,
				ThreadId:         threadId,
				ToolCallId:       toolCallId,
				ApprovalDecision: &decision,
			})
			app.clearPendingApprovalLocked(threadId)
			app.hubBroadcastWorkspaceStatusLocked(threadId)
			return
		}
	}

	if kind == agentloop.AgentApprovalInternet {
		app.resolveInternetPermission(threadId, decision.Approved)
	}
}

func (app *InferencePlaygroundApp) playgroundExposeWorkspacePortRpc(threadId string, name string, port int, tls bool) (agentloop.AgentWorkspaceInterface, string, error) {
	app.mu.Lock()
	status := app.workspaceStatusForThreadLocked(strings.TrimSpace(threadId))
	app.mu.Unlock()

	if status.JobId == "" {
		return agentloop.AgentWorkspaceInterface{}, "", util.UserHttpError("no compute job is attached to this thread")
	}
	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, status.JobId)
	if errMsg != "" {
		return agentloop.AgentWorkspaceInterface{}, "", util.UserHttpError("%s", errMsg)
	}
	dyn, hostname, regErr := ctrl.JobRegisterDynamicInterface(job, 0, name, port, tls)
	if regErr != nil {
		return agentloop.AgentWorkspaceInterface{}, "", regErr
	}
	probeStatus := shared.ProbeTcpTarget(cfg.HostInfo{
		Address: shared.JobHostName(job, 0),
		Port:    dyn.Port,
	})
	warning := ""
	if probeStatus != "" && probeStatus != "reachable" {
		warning = fmt.Sprintf("Port %d is not reachable on the job pod IP (probe: %s). Ensure the server listens on 0.0.0.0 rather than 127.0.0.1.", dyn.Port, probeStatus)
	}
	return agentloop.AgentWorkspaceInterface{
		Name:     dyn.Target,
		Port:     dyn.Port,
		TLS:      dyn.TLS,
		Hostname: hostname,
	}, warning, nil
}

func (app *InferencePlaygroundApp) playgroundCloseWorkspacePortRpc(threadId string, name string) error {
	app.mu.Lock()
	status := app.workspaceStatusForThreadLocked(strings.TrimSpace(threadId))
	app.mu.Unlock()

	if status.JobId == "" {
		return util.UserHttpError("no compute job is attached to this thread")
	}
	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, status.JobId)
	if errMsg != "" {
		return util.UserHttpError("%s", errMsg)
	}
	if remErr := ctrl.JobUnregisterDynamicInterface(job, 0, strings.TrimSpace(name)); remErr != nil {
		return remErr
	}
	return nil
}
