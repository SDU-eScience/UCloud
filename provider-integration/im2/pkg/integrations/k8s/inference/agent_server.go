package inference

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
	apm "ucloud.dk/shared/pkg/accounting"
	db "ucloud.dk/shared/pkg/database"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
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

type inferenceAgentLease struct {
	ThreadId        string
	JobId           string
	OwnerUser       string
	OwnerProject    string
	TokenHash       string
	RunState        string
	Revision        int64
	PendingApproval *agentloop.AgentPendingApproval
	UpdatedAt       time.Time
}

var inferenceAgentThreadLocksMu sync.Mutex
var inferenceAgentThreadLocks = map[string]*sync.Mutex{}

func inferenceAgentThreadLock(threadId string) *sync.Mutex {
	inferenceAgentThreadLocksMu.Lock()
	defer inferenceAgentThreadLocksMu.Unlock()
	mu, ok := inferenceAgentThreadLocks[threadId]
	if !ok {
		mu = &sync.Mutex{}
		inferenceAgentThreadLocks[threadId] = mu
	}
	return mu
}

func inferenceAgentTokenHash(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func inferenceAgentLeaseUpsert(
	threadId string,
	jobId string,
	owner orcapi.ResourceOwner,
	runState string,
	revision int64,
	pending *agentloop.AgentPendingApproval,
) string {
	token := util.SecureToken()
	tokenHash := inferenceAgentTokenHash(token)
	var pendingRaw any
	if pending != nil {
		if encoded, err := json.Marshal(pending); err == nil {
			pendingRaw = string(encoded)
		}
	}
	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				insert into k8s.inference_agent_leases (
					thread_id,
					job_id,
					owner_user,
					owner_project,
					token_hash,
					run_state,
					revision,
					pending_approval,
					updated_at
				) values (
					:thread_id,
					:job_id,
					:owner_user,
					:owner_project,
					:token_hash,
					:run_state,
					:revision,
					cast(:pending_approval as jsonb),
					now()
				)
				on conflict (thread_id) do update set
					job_id = excluded.job_id,
					owner_user = excluded.owner_user,
					owner_project = excluded.owner_project,
					token_hash = excluded.token_hash,
					run_state = excluded.run_state,
					revision = greatest(k8s.inference_agent_leases.revision, excluded.revision),
					pending_approval = excluded.pending_approval,
					updated_at = now()
			`,
			db.Params{
				"thread_id":        threadId,
				"job_id":           jobId,
				"owner_user":       owner.CreatedBy,
				"owner_project":    owner.Project.Value,
				"token_hash":       tokenHash,
				"run_state":        runState,
				"revision":         revision,
				"pending_approval": pendingRaw,
			},
		)
	})
	return token
}

func inferenceAgentLeaseGet(threadId string) (inferenceAgentLease, bool) {
	return db.NewTx2(func(tx *db.Transaction) (inferenceAgentLease, bool) {
		row, ok := db.Get[struct {
			ThreadId        string
			JobId           string
			OwnerUser       string
			OwnerProject    string
			TokenHash       string
			RunState        string
			Revision        int64
			PendingApproval sql.NullString
			UpdatedAt       time.Time
		}](
			tx,
			`
				select
					thread_id,
					job_id,
					owner_user,
					owner_project,
					token_hash,
					run_state,
					revision,
					pending_approval::text as pending_approval,
					updated_at
				from
					k8s.inference_agent_leases
				where
					thread_id = :thread_id
			`,
			db.Params{
				"thread_id": threadId,
			},
		)
		if !ok {
			return inferenceAgentLease{}, false
		}
		lease := inferenceAgentLease{
			ThreadId:     row.ThreadId,
			JobId:        row.JobId,
			OwnerUser:    row.OwnerUser,
			OwnerProject: row.OwnerProject,
			TokenHash:    row.TokenHash,
			RunState:     row.RunState,
			Revision:     row.Revision,
			UpdatedAt:    row.UpdatedAt,
		}
		if row.PendingApproval.Valid && strings.TrimSpace(row.PendingApproval.String) != "" {
			var pending agentloop.AgentPendingApproval
			if json.Unmarshal([]byte(row.PendingApproval.String), &pending) == nil {
				lease.PendingApproval = &pending
			}
		}
		return lease, true
	})
}

func inferenceAgentLeaseDelete(threadId string) {
	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				delete from k8s.inference_agent_leases
				where thread_id = :thread_id
			`,
			db.Params{
				"thread_id": threadId,
			},
		)
	})
}

func inferenceAgentLeaseMapForOwner(ownerUser string, ownerProject string) map[string]inferenceAgentLease {
	result := map[string]inferenceAgentLease{}
	rows := db.NewTx(func(tx *db.Transaction) []struct {
		ThreadId        string
		JobId           string
		OwnerUser       string
		OwnerProject    string
		TokenHash       string
		RunState        string
		Revision        int64
		PendingApproval sql.NullString
		UpdatedAt       time.Time
	} {
		return db.Select[struct {
			ThreadId        string
			JobId           string
			OwnerUser       string
			OwnerProject    string
			TokenHash       string
			RunState        string
			Revision        int64
			PendingApproval sql.NullString
			UpdatedAt       time.Time
		}](
			tx,
			`
				select
					thread_id,
					job_id,
					owner_user,
					owner_project,
					token_hash,
					run_state,
					revision,
					pending_approval::text as pending_approval,
					updated_at
				from
					k8s.inference_agent_leases
				where
					owner_user = :owner_user
					and owner_project = :owner_project
			`,
			db.Params{
				"owner_user":    ownerUser,
				"owner_project": ownerProject,
			},
		)
	})
	for _, row := range rows {
		lease := inferenceAgentLease{
			ThreadId:     row.ThreadId,
			JobId:        row.JobId,
			OwnerUser:    row.OwnerUser,
			OwnerProject: row.OwnerProject,
			TokenHash:    row.TokenHash,
			RunState:     row.RunState,
			Revision:     row.Revision,
			UpdatedAt:    row.UpdatedAt,
		}
		if row.PendingApproval.Valid && strings.TrimSpace(row.PendingApproval.String) != "" {
			var pending agentloop.AgentPendingApproval
			if json.Unmarshal([]byte(row.PendingApproval.String), &pending) == nil {
				lease.PendingApproval = &pending
			}
		}
		result[row.ThreadId] = lease
	}
	return result
}

func inferenceAgentLeaseCountOtherActiveForJob(jobId string, excludeThreadId string) int {
	return db.NewTx(func(tx *db.Transaction) int {
		row, ok := db.Get[struct {
			Count int
		}](
			tx,
			`
				select
					count(*)::int as count
				from
					k8s.inference_agent_leases
				where
					job_id = :job_id
					and thread_id != :thread_id
					and run_state in ('running', 'awaiting_approval')
			`,
			db.Params{
				"job_id":    jobId,
				"thread_id": excludeThreadId,
			},
		)
		if !ok {
			return 0
		}
		return row.Count
	})
}

func inferenceAgentLeaseUpdateState(threadId string, runState string, revision int64, pending *agentloop.AgentPendingApproval) {
	var pendingRaw any
	if pending != nil {
		if encoded, err := json.Marshal(pending); err == nil {
			pendingRaw = string(encoded)
		}
	}
	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				update k8s.inference_agent_leases
				set
					run_state = :run_state,
					revision = :revision,
					pending_approval = cast(:pending_approval as jsonb),
					updated_at = now()
				where
					thread_id = :thread_id
			`,
			db.Params{
				"thread_id":        threadId,
				"run_state":        runState,
				"revision":         revision,
				"pending_approval": pendingRaw,
			},
		)
	})
}

func inferenceAgentAuthenticateRequest(r *http.Request, threadId string, jobId string) (inferenceAgentLease, *orcapi.Job, string) {
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	token, ok := strings.CutPrefix(authHeader, "Bearer ")
	if !ok || strings.TrimSpace(token) == "" {
		return inferenceAgentLease{}, nil, "missing bearer token"
	}
	lease, found := inferenceAgentLeaseGet(strings.TrimSpace(threadId))
	if !found {
		return inferenceAgentLease{}, nil, "agent lease not found"
	}
	if lease.JobId != strings.TrimSpace(jobId) {
		return inferenceAgentLease{}, nil, "job does not match agent lease"
	}
	if lease.TokenHash != inferenceAgentTokenHash(strings.TrimSpace(token)) {
		return inferenceAgentLease{}, nil, "invalid agent token"
	}
	job, jobOk := ctrl.JobRetrieve(lease.JobId)
	if !jobOk || job == nil {
		return inferenceAgentLease{}, nil, "compute job not found"
	}
	if job.Status.State != orcapi.JobStateRunning {
		return inferenceAgentLease{}, nil, "compute job is not running"
	}
	return lease, job, ""
}

func inferenceAgentOwnerFromLease(lease inferenceAgentLease) orcapi.ResourceOwner {
	owner := orcapi.ResourceOwner{CreatedBy: lease.OwnerUser}
	if lease.OwnerProject != "" {
		owner.Project = util.OptValue(lease.OwnerProject)
	}
	return owner
}

func inferenceAgentWalletOwner(owner orcapi.ResourceOwner) apm.WalletOwner {
	if owner.Project.Present && strings.TrimSpace(owner.Project.Value) != "" {
		return apm.WalletOwnerProject(owner.Project.Value)
	}
	return apm.WalletOwnerUser(owner.CreatedBy)
}

func inferenceAgentBuildWorkspaceContext(job *orcapi.Job, threadId string, workspace *agentloop.AgentWorkspaceRef) agentloop.AgentWorkspaceContext {
	ctx := agentloop.AgentWorkspaceContext{
		JobId:   job.Id,
		JobName: job.Specification.Name,
		AppName: job.Specification.Application.Name,
		State:   string(job.Status.State),
		WorkDir: agentloop.AgentDefaultWorkspaceDir,
	}
	if workspace != nil {
		if strings.TrimSpace(workspace.WorkDir) != "" {
			ctx.WorkDir = workspace.WorkDir
		}
		ctx.FolderPath = strings.TrimSpace(workspace.FolderPath)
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
	runningTime := shared.ComputeRunningTime(job)
	if runningTime.TimeRemaining.Present {
		secs := int64(runningTime.TimeRemaining.Value / time.Second)
		if secs < 0 {
			secs = 0
		}
		ctx.TimeRemainingSeconds = secs
		if job.Status.State == orcapi.JobStateRunning && runningTime.TimeRemaining.Value > 0 {
			ctx.ExpiresAt = time.Now().Add(runningTime.TimeRemaining.Value).UTC().Round(time.Minute).Format("2006-01-02 15:04 UTC")
		}
	}
	if mounts, ok := shared.ResolveJobMounts(job); ok {
		for _, m := range mounts {
			ctx.Mounts = append(ctx.Mounts, agentloop.AgentWorkspaceMount{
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
		ctx.Interfaces = append(ctx.Interfaces, agentloop.AgentWorkspaceInterface{
			Name:     target.Target,
			Port:     target.Port,
			TLS:      target.TLS,
			Hostname: hostname,
		})
	}
	if ctx.FolderPath != "" {
		target := strings.TrimRight(ctx.FolderPath, "/")
		for _, mount := range ctx.Mounts {
			if strings.TrimRight(mount.Path, "/") == target {
				ctx.WorkDir = mount.MountPath
				break
			}
		}
	}
	ctx.OtherActiveThreads = inferenceAgentLeaseCountOtherActiveForJob(job.Id, threadId)
	return ctx
}

func playgroundJobHasInitScript(job *orcapi.Job) bool {
	if job == nil {
		return false
	}
	script, ok := job.Specification.Parameters["initScript"]
	return ok && script.Type == orcapi.AppParameterValueTypeFile && strings.TrimSpace(script.Path) != ""
}

func inferenceAgentInitServer() {
	ctrl.JobOnDynamicInterfaceChanged(playgroundHubBroadcastJobWorkspaceStatus)
	rpc.DefaultServer.Mux.HandleFunc(agentloop.AgentInternalChatStreamPath, inferenceAgentHandleChatStream)
	rpc.DefaultServer.Mux.HandleFunc(agentloop.AgentInternalThreadCheckpointPath, inferenceAgentHandleThreadCheckpoint)
	rpc.DefaultServer.Mux.HandleFunc(agentloop.AgentInternalToolProxyPath, inferenceAgentHandleToolProxy)
	rpc.DefaultServer.Mux.HandleFunc(agentloop.AgentInternalWorkspaceContextPath, inferenceAgentHandleWorkspaceContext)
}

func inferenceAgentHandleChatStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req agentloop.AgentInternalChatStreamRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16*1024*1024)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	lease, _, authErr := inferenceAgentAuthenticateRequest(r, req.ThreadId, req.JobId)
	if authErr != "" {
		http.Error(w, authErr, http.StatusForbidden)
		return
	}
	owner := inferenceAgentOwnerFromLease(lease)
	wallet := inferenceAgentWalletOwner(owner)

	var infReq InferenceChatRequest
	encoded, err := json.Marshal(req.Request)
	if err != nil {
		http.Error(w, "failed to encode chat request", http.StatusBadRequest)
		return
	}
	if err := json.Unmarshal(encoded, &infReq); err != nil {
		http.Error(w, "invalid chat request schema", http.StatusBadRequest)
		return
	}

	ctx := inferenceAuditSource(r.Context(), "playground-agent")
	chunks, httpErr := InferenceChatStreaming(ctx, wallet, owner.CreatedBy, infReq)
	if httpErr != nil {
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(agentloop.AgentInternalChatStreamLine{Error: httpErr.Why, Done: true})
		return
	}

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	enc := json.NewEncoder(w)

	for chunk := range chunks {
		var out agentloop.AgentChatStreamChunk
		raw, marshalErr := json.Marshal(chunk)
		if marshalErr != nil {
			continue
		}
		if unmarshalErr := json.Unmarshal(raw, &out); unmarshalErr != nil {
			continue
		}
		if encodeErr := enc.Encode(agentloop.AgentInternalChatStreamLine{Chunk: &out}); encodeErr != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
	}
	_ = enc.Encode(agentloop.AgentInternalChatStreamLine{Done: true})
	if flusher != nil {
		flusher.Flush()
	}
}

func inferenceAgentHandleThreadCheckpoint(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req agentloop.AgentInternalThreadCheckpointRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, playgroundThreadMaxJSONSize+64*1024)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	lease, _, authErr := inferenceAgentAuthenticateRequest(r, req.ThreadId, req.JobId)
	if authErr != "" {
		http.Error(w, authErr, http.StatusForbidden)
		return
	}
	if req.Thread.Id != req.ThreadId {
		http.Error(w, "thread id mismatch", http.StatusBadRequest)
		return
	}

	lock := inferenceAgentThreadLock(req.ThreadId)
	lock.Lock()
	defer lock.Unlock()

	owner := inferenceAgentOwnerFromLease(lease)
	var current playgroundChatThread
	var exists bool
	if strings.TrimSpace(req.Thread.ParentThreadId) != "" {
		current, exists = inferencePlaygroundSubagentLoadById(owner.CreatedBy, owner.Project, strings.TrimSpace(req.Thread.ParentThreadId), req.ThreadId)
	} else {
		current, exists = inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, req.ThreadId)
	}
	currentRev := lease.Revision
	if exists && current.Revision > currentRev {
		currentRev = current.Revision
	}
	if req.ExpectedRevision > 0 && req.ExpectedRevision < currentRev {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(agentloop.AgentInternalThreadCheckpointResponse{
			Revision: currentRev,
			Error:    "revision conflict",
		})
		return
	}

	var persisted playgroundPersistedThread
	raw, err := json.Marshal(req.Thread)
	if err != nil {
		http.Error(w, "invalid thread payload", http.StatusBadRequest)
		return
	}
	if len(raw) > playgroundThreadMaxJSONSize {
		http.Error(w, "thread exceeds max size", http.StatusRequestEntityTooLarge)
		return
	}
	if err := json.Unmarshal(raw, &persisted); err != nil {
		http.Error(w, "invalid thread schema", http.StatusBadRequest)
		return
	}
	nextRev := currentRev + 1
	persisted.Revision = nextRev
	if exists {
		if current.Title != "" && current.Title != "New thread" {
			persisted.Title = current.Title
		}
		if strings.TrimSpace(persisted.WorkbenchId) == "" && strings.TrimSpace(current.WorkbenchId) != "" {
			persisted.WorkbenchId = current.WorkbenchId
		}
		if strings.TrimSpace(persisted.WorkspaceFolder) == "" && strings.TrimSpace(current.WorkspaceFolder) != "" {
			persisted.WorkspaceFolder = current.WorkspaceFolder
		}
		if len(persisted.MachineOptions) == 0 && len(current.MachineOptions) > 0 {
			persisted.MachineOptions = current.MachineOptions
		}
		if len(persisted.Compactions) == 0 && len(current.Compactions) > 0 {
			persisted.Compactions = current.Compactions
		}
	}
	thread, ok := playgroundThreadFromPersisted(persisted)
	if !ok {
		http.Error(w, "invalid persisted thread", http.StatusBadRequest)
		return
	}
	if exists {
		thread.StoragePath = current.StoragePath
	}

	if !inferencePlaygroundThreadWriteSingle(owner.CreatedBy, owner.Project, &thread) {
		http.Error(w, "failed to write thread", http.StatusInternalServerError)
		return
	}

	runState := thread.RunState
	if runState == "" {
		runState = agentloop.AgentRunStateIdle
	}
	inferenceAgentLeaseUpdateState(req.ThreadId, runState, nextRev, thread.PendingApproval)

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(agentloop.AgentInternalThreadCheckpointResponse{Revision: nextRev})
}

func inferenceAgentHandleToolProxy(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req agentloop.AgentInternalToolProxyRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4*1024*1024)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	lease, job, authErr := inferenceAgentAuthenticateRequest(r, req.ThreadId, req.JobId)
	if authErr != "" {
		http.Error(w, authErr, http.StatusForbidden)
		return
	}
	owner := inferenceAgentOwnerFromLease(lease)
	toolName := strings.TrimSpace(req.Call.Function.Name)

	w.Header().Set("Content-Type", "application/json")

	if toolName == agentloop.AgentToolNameAttachJobFile {
		resp := inferenceAgentAttachWorkspaceFile(owner, job, req.ThreadId, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}
	if toolName == agentloop.AgentToolNameExposePort {
		resp := inferenceAgentExposePort(job, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}
	if toolName == agentloop.AgentToolNameClosePort {
		resp := inferenceAgentClosePort(job, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}
	if toolName == agentloop.AgentToolNameTestInitScript {
		resp := inferenceAgentTestInitScriptBuild(r.Context(), owner, job, req.ThreadId, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}
	if toolName == agentloop.AgentToolNameSpawnSubagent || toolName == agentloop.AgentToolNameSubagent {
		hub := playgroundHubAcquire(owner)
		resp := hub.playgroundHandleSubagentToolProxy(r.Context(), req.ThreadId, req.ModelName, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}
	if toolName == agentloop.AgentToolNameSkill {
		resp := inferenceAgentLoadSkill(owner, job, req.ThreadId, req.Call)
		_ = json.NewEncoder(w).Encode(resp)
		return
	}

	thread, exists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, req.ThreadId)
	if !exists {
		_ = json.NewEncoder(w).Encode(agentloop.AgentInternalToolProxyResponse{Error: "thread not found"})
		return
	}

	app := InferencePlayground(owner)
	app.Threads = []playgroundChatThread{thread}
	turn := &playgroundTurn{
		ThreadId:       req.ThreadId,
		AssistantIndex: req.AssistantIndex,
		ChatModel:      req.ModelName,
		StartedAt:      req.StartedAt,
	}
	ctx := context.WithValue(r.Context(), playgroundTurnKey{}, turn)
	beforeParts := 0
	if req.AssistantIndex >= 0 && req.AssistantIndex < len(app.Threads[0].Messages) {
		beforeParts = len(app.Threads[0].Messages[req.AssistantIndex].Parts)
	}

	infCall := InferenceChatToolCall{
		Id:   req.Call.Id,
		Type: req.Call.Type,
		Function: InferenceChatToolCallFunction{
			Name:      req.Call.Function.Name,
			Arguments: req.Call.Function.Arguments,
		},
	}

	var result playgroundToolResult
	switch toolName {
	case "generate_image", "edit_image":
		result = app.playgroundImageTool(ctx, infCall)
	case "transcribe_file":
		result = app.playgroundTranscribeTool(ctx, infCall)
	default:
		_ = json.NewEncoder(w).Encode(agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("unsupported proxy tool %q", toolName)})
		return
	}

	var addedParts []agentloop.AgentMessagePart
	if req.AssistantIndex >= 0 && req.AssistantIndex < len(app.Threads[0].Messages) {
		allParts := app.Threads[0].Messages[req.AssistantIndex].Parts
		if len(allParts) > beforeParts {
			rawParts, _ := json.Marshal(allParts[beforeParts:])
			_ = json.Unmarshal(rawParts, &addedParts)
		}
	}

	_ = json.NewEncoder(w).Encode(agentloop.AgentInternalToolProxyResponse{
		Output: result.Output,
		Error:  result.Error,
		Parts:  addedParts,
	})
}

func inferenceAgentAttachWorkspaceFile(owner orcapi.ResourceOwner, job *orcapi.Job, threadId string, call agentloop.AgentChatToolCall) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Path  string `json:"path"`
		Label string `json:"label"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	containerPath := strings.TrimSpace(args.Path)
	if containerPath == "" || !filepath.IsAbs(containerPath) {
		return agentloop.AgentInternalToolProxyResponse{Error: "path must be an absolute container path"}
	}
	ucloudPath, ok := shared.ContainerPathToUCloudFileMount(job, containerPath)
	if !ok {
		return agentloop.AgentInternalToolProxyResponse{Error: "path is not inside a mounted UCloud folder or the job working folder"}
	}
	internalPath, ok, _ := filesystem.UCloudToInternal(ucloudPath)
	if !ok {
		return agentloop.AgentInternalToolProxyResponse{Error: "unable to resolve UCloud file path"}
	}
	info, err := filesystem.Stat(internalPath)
	if err != nil || info.IsDir() {
		return agentloop.AgentInternalToolProxyResponse{Error: "job file does not exist or is a directory"}
	}

	label := strings.TrimSpace(args.Label)
	if label == "" {
		label = filepath.Base(containerPath)
	}
	ext := strings.ToLower(filepath.Ext(containerPath))
	mimeType := mime.TypeByExtension(ext)
	part := agentloop.AgentMessagePart{
		Kind:                   "workspace_file",
		FileName:               label,
		FilePath:               ucloudPath,
		WorkspacePath:          ucloudPath,
		WorkspaceContainerPath: containerPath,
		WorkspaceMimeType:      mimeType,
		Status:                 "completed",
	}
	assetThreadId := threadId
	if strings.HasPrefix(threadId, "sub-") {
		hub := playgroundHubAcquire(owner)
		hub.mu.Lock()
		if rootId := hub.rootThreadIdLocked(threadId); rootId != "" {
			assetThreadId = rootId
		}
		hub.mu.Unlock()
	}
	previewErr := ""
	previewKind := ""
	if slices.Contains([]string{".png", ".jpg", ".jpeg", ".webp", ".gif"}, ext) {
		if info.Size() > playgroundImageMaxBytes {
			previewErr = fmt.Sprintf("image exceeds %d byte inline preview limit", playgroundImageMaxBytes)
		} else if data, readErr := filesystem.ReadFile(internalPath, playgroundImageMaxBytes); readErr != nil {
			previewErr = "unable to read image file for inline preview"
		} else {
			detectedMime := http.DetectContentType(data)
			normalizedExt := ""
			switch detectedMime {
			case "image/png":
				normalizedExt = ".png"
			case "image/jpeg":
				normalizedExt = ".jpg"
			case "image/webp":
				normalizedExt = ".webp"
			case "image/gif":
				normalizedExt = ".gif"
			default:
				previewErr = fmt.Sprintf("file is not a supported image format (%s)", detectedMime)
			}
			if normalizedExt != "" {
				part.WorkspaceMimeType = detectedMime
				basePath, _, initErr := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project)
				if initErr != nil {
					previewErr = "unable to access chat image storage"
				} else if thread, exists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, assetThreadId); !exists {
					previewErr = "thread record not found on disk"
				} else {
					dir := playgroundImagesDirectory(playgroundChatsRoot(basePath), thread)
					if filesystem.DoCreateFolder(dir) != nil {
						previewErr = "unable to create chat image directory"
					} else {
						token := util.SecureToken()
						if len(token) > 16 {
							token = token[:16]
						}
						fileName := "job-file-" + token + normalizedExt
						targetInternal := filepath.Join(dir, fileName)
						if filesystem.WriteFileAtomic(targetInternal, data, 0660) != nil {
							previewErr = "unable to write inline image preview"
						} else if rel, relErr := filepath.Rel(playgroundChatsRoot(basePath), targetInternal); relErr == nil {
							part.ImagePath = filepath.ToSlash(rel)
							previewKind = "image"
						} else {
							previewErr = "unable to resolve inline image path"
						}
					}
				}
			}
		}
	} else if slices.Contains([]string{".mp4", ".webm", ".mov", ".ogv"}, ext) {
		if info.Size() > playgroundVideoMaxBytes {
			previewErr = fmt.Sprintf("video exceeds %d byte inline preview limit", playgroundVideoMaxBytes)
		} else if srcFile, opened := filesystem.OpenFile(internalPath, unix.O_RDONLY, 0); !opened {
			previewErr = "unable to read video file for inline playback"
		} else {
			var header [512]byte
			n, readErr := io.ReadFull(srcFile, header[:])
			if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
				previewErr = "unable to read video file for inline playback"
			} else {
				normalizedExt, detectedMime := playgroundVideoDetectContentType(ext, header[:n])
				if normalizedExt == "" {
					previewErr = fmt.Sprintf("file is not a supported video format (%s)", http.DetectContentType(header[:n]))
				} else {
					part.WorkspaceMimeType = detectedMime
					basePath, _, initErr := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project)
					if initErr != nil {
						previewErr = "unable to access chat media storage"
					} else if thread, exists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, assetThreadId); !exists {
						previewErr = "thread record not found on disk"
					} else {
						dir := playgroundImagesDirectory(playgroundChatsRoot(basePath), thread)
						if filesystem.DoCreateFolder(dir) != nil {
							previewErr = "unable to create chat media directory"
						} else {
							token := util.SecureToken()
							if len(token) > 16 {
								token = token[:16]
							}
							fileName := "job-video-" + token + normalizedExt
							targetInternal := filepath.Join(dir, fileName)
							reader := io.MultiReader(bytes.NewReader(header[:n]), srcFile)
							if filesystem.WriteFileAtomicFromReader(targetInternal, reader, playgroundVideoMaxBytes, 0660) != nil {
								previewErr = "unable to write inline video snapshot"
							} else if rel, relErr := filepath.Rel(playgroundChatsRoot(basePath), targetInternal); relErr == nil {
								part.ImagePath = filepath.ToSlash(rel)
								previewKind = "video"
							} else {
								previewErr = "unable to resolve inline video path"
							}
						}
					}
				}
			}
			util.SilentClose(srcFile)
		}
	}

	outputFields := map[string]any{
		"attached":       true,
		"container_path": containerPath,
		"ucloud_path":    ucloudPath,
		"file_name":      label,
		"size_bytes":     info.Size(),
	}
	if part.ImagePath != "" {
		if previewKind == "video" {
			outputFields["markdown"] = playgroundVideoMarkdown(label, part.ImagePath)
		} else {
			outputFields["markdown"] = playgroundImageMarkdown(label, part.ImagePath)
		}
	} else if previewErr != "" {
		outputFields["preview_error"] = previewErr
	}
	output := agentloop.AgentToolJSON(outputFields)
	return agentloop.AgentInternalToolProxyResponse{
		Output: output,
		Parts:  []agentloop.AgentMessagePart{part},
	}
}

func inferenceAgentExposePort(job *orcapi.Job, call agentloop.AgentChatToolCall) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Port int    `json:"port"`
		Name string `json:"name"`
		TLS  bool   `json:"tls"`
		Path string `json:"path"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	portPath := strings.TrimSpace(args.Path)
	if portPath != "" && (!strings.HasPrefix(portPath, "/") || strings.HasPrefix(portPath, "//")) {
		return agentloop.AgentInternalToolProxyResponse{Error: "path must be a relative path starting with /"}
	}

	dyn, hostname, regErr := ctrl.JobRegisterDynamicInterface(job, 0, args.Name, args.Port, args.TLS)
	if regErr != nil {
		return agentloop.AgentInternalToolProxyResponse{Error: regErr.Why}
	}

	probeStatus := shared.ProbeTcpTarget(cfg.HostInfo{
		Address: shared.JobHostName(job, 0),
		Port:    dyn.Port,
	})

	part := agentloop.AgentMessagePart{
		Kind:           "workspace_interface",
		InterfaceName:  dyn.Target,
		InterfaceJobId: job.Id,
		InterfacePort:  dyn.Port,
		InterfaceTLS:   dyn.TLS,
		InterfacePath:  portPath,
		Status:         "completed",
	}

	outputFields := map[string]any{
		"exposed":  true,
		"name":     dyn.Target,
		"port":     dyn.Port,
		"tls":      dyn.TLS,
		"hostname": hostname,
	}
	if portPath != "" {
		outputFields["path"] = portPath
	}
	if probeStatus != "" {
		reachable := probeStatus == "reachable"
		outputFields["reachable"] = reachable
		outputFields["probe_status"] = probeStatus
		if !reachable {
			outputFields["warning"] = fmt.Sprintf("Port %d is not reachable on the job pod IP (probe: %s). Ensure the server is running and bound to 0.0.0.0 rather than 127.0.0.1.", dyn.Port, probeStatus)
		}
	}
	return agentloop.AgentInternalToolProxyResponse{
		Output: agentloop.AgentToolJSON(outputFields),
		Parts:  []agentloop.AgentMessagePart{part},
	}
}

func inferenceAgentClosePort(job *orcapi.Job, call agentloop.AgentChatToolCall) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Name string `json:"name"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	name := strings.TrimSpace(args.Name)
	if name == "" {
		return agentloop.AgentInternalToolProxyResponse{Error: "interface name is required"}
	}
	if remErr := ctrl.JobUnregisterDynamicInterface(job, 0, name); remErr != nil {
		return agentloop.AgentInternalToolProxyResponse{Error: remErr.Why}
	}
	return agentloop.AgentInternalToolProxyResponse{
		Output: agentloop.AgentToolJSON(map[string]any{
			"closed": true,
			"name":   name,
		}),
	}
}

func inferenceAgentResolveWorkbench(owner orcapi.ResourceOwner, thread playgroundChatThread, threadExists bool, job *orcapi.Job) (playgroundWorkbench, bool) {
	if threadExists && strings.TrimSpace(thread.WorkbenchId) != "" {
		if workbench, ok := inferencePlaygroundWorkbenchLoadById(owner.CreatedBy, owner.Project, thread.WorkbenchId); ok {
			return workbench, true
		}
	}
	if job == nil {
		return playgroundWorkbench{}, false
	}
	workbenches := inferencePlaygroundWorkbenchesLoad(owner.CreatedBy, owner.Project)
	for _, wb := range workbenches {
		if strings.TrimSpace(wb.JobId) == job.Id {
			return wb, true
		}
	}
	if threadExists {
		folderPath := strings.TrimSpace(thread.WorkspaceFolder)
		if folderPath == "" && thread.Workspace != nil {
			folderPath = strings.TrimSpace(thread.Workspace.FolderPath)
		}
		if folderPath != "" {
			for _, wb := range workbenches {
				if strings.TrimSpace(wb.FolderPath) == folderPath {
					return wb, true
				}
			}
		}
	}
	return playgroundWorkbench{}, false
}

func inferenceAgentTestInitScriptBuild(
	ctx context.Context,
	owner orcapi.ResourceOwner,
	job *orcapi.Job,
	threadId string,
	call agentloop.AgentChatToolCall,
) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Script string `json:"script"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	if InferenceInitScriptTestBuild == nil || !shared.ServiceConfig.Registry.Enabled {
		return agentloop.AgentInternalToolProxyResponse{Error: "cached init-script test builds are not enabled on this provider"}
	}
	thread, exists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, threadId)
	workbench, wbOk := inferenceAgentResolveWorkbench(owner, thread, exists, job)
	if !wbOk {
		return agentloop.AgentInternalToolProxyResponse{Error: "no workbench is associated with this thread"}
	}

	script := strings.TrimSpace(args.Script)
	if script == "" {
		script = strings.TrimSpace(inferencePlaygroundWorkbenchReadInitScriptFor(owner.CreatedBy, owner.Project, workbench))
	}
	if script == "" {
		return agentloop.AgentInternalToolProxyResponse{Error: "no initialization script to test"}
	}
	if len(script) > playgroundWorkbenchMaxInitScript {
		return agentloop.AgentInternalToolProxyResponse{Error: "initialization script exceeds maximum size"}
	}

	analysis := agentloop.AgentInitScriptAnalyze(script)
	if analysis.SyntaxError != "" {
		out := agentloop.AgentToolJSON(map[string]any{
			"mode":         "build",
			"success":      false,
			"stage":        "syntax",
			"syntax_error": analysis.SyntaxError,
			"warnings":     analysis.Warnings,
			"error":        "bash syntax error: " + analysis.SyntaxError,
		})
		return agentloop.AgentInternalToolProxyResponse{Output: out}
	}

	canonicalPath, internalDir, pathOk := inferencePlaygroundWorkbenchCanonicalInitScriptPath(owner.CreatedBy, owner.Project, workbench.Id)
	if !pathOk {
		return agentloop.AgentInternalToolProxyResponse{Error: "unable to resolve workbench directory"}
	}
	if strings.TrimSpace(workbench.InitScriptPath) != "" {
		canonicalPath = strings.TrimSpace(workbench.InitScriptPath)
	}
	if createErr := filesystem.DoCreateFolder(internalDir); createErr != nil {
		return agentloop.AgentInternalToolProxyResponse{Error: "unable to prepare workbench directory"}
	}
	tmpInternalPath := filepath.Join(internalDir, ".init-test-"+util.SecureToken()+".sh")
	if writeErr := filesystem.WriteFileAtomic(tmpInternalPath, []byte(script), 0660); writeErr != nil {
		return agentloop.AgentInternalToolProxyResponse{Error: "unable to stage candidate initialization script"}
	}
	defer func() {
		_ = filesystem.DoDeleteFile(tmpInternalPath)
	}()

	buildRes := InferenceInitScriptTestBuild(ctx, job, canonicalPath, tmpInternalPath)
	logs := strings.TrimSpace(strings.ToValidUTF8(buildRes.Logs, ""))
	if len(logs) > playgroundJobFailureLogMaxBytes {
		tail := strings.ToValidUTF8(logs[len(logs)-playgroundJobFailureLogMaxBytes:], "")
		logs = "[earlier log output omitted]\n" + tail
	}

	payload := map[string]any{
		"mode":    "build",
		"success": buildRes.Success,
		"cached":  buildRes.Cached,
		"stage":   buildRes.Stage,
	}
	if buildRes.Image != "" {
		payload["image"] = buildRes.Image
	}
	if logs != "" {
		payload["logs"] = logs
	}
	if buildRes.Error != "" {
		payload["error"] = buildRes.Error
	}
	if len(analysis.Warnings) > 0 {
		payload["warnings"] = analysis.Warnings
	}
	return agentloop.AgentInternalToolProxyResponse{
		Output: agentloop.AgentToolJSON(payload),
	}
}

func inferenceAgentLoadSkill(
	owner orcapi.ResourceOwner,
	job *orcapi.Job,
	threadId string,
	call agentloop.AgentChatToolCall,
) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Name string `json:"name"`
		File string `json:"file"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	thread, threadExists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, threadId)
	workbench, wbOk := inferenceAgentResolveWorkbench(owner, thread, threadExists, job)
	var ws *agentloop.AgentWorkspaceRef
	if threadExists && thread.Workspace != nil {
		wsCopy := *thread.Workspace
		if strings.TrimSpace(wsCopy.FolderPath) == "" && wbOk && strings.TrimSpace(workbench.FolderPath) != "" {
			wsCopy.FolderPath = strings.TrimSpace(workbench.FolderPath)
		}
		ws = &wsCopy
	} else if wbOk && strings.TrimSpace(workbench.FolderPath) != "" {
		ws = &agentloop.AgentWorkspaceRef{FolderPath: strings.TrimSpace(workbench.FolderPath)}
	}
	wsCtx := inferenceAgentBuildWorkspaceContext(job, threadId, ws)

	loaded, fileContent, errMsg := playgroundLoadSkillForThread(
		owner.CreatedBy,
		owner.Project,
		wsCtx.FolderPath,
		wsCtx.WorkDir,
		args.Name,
		args.File,
		true,
	)
	if errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	if strings.TrimSpace(args.File) != "" {
		return agentloop.AgentInternalToolProxyResponse{
			Output: agentloop.AgentToolJSON(map[string]any{
				"name":    strings.ToLower(strings.TrimSpace(args.Name)),
				"file":    strings.TrimSpace(args.File),
				"content": fileContent,
			}),
		}
	}
	return agentloop.AgentInternalToolProxyResponse{
		Output:      agentloop.AgentFormatSkillLoadedOutput(loaded),
		LoadedSkill: &loaded,
	}
}

func inferenceAgentHandleWorkspaceContext(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req agentloop.AgentInternalWorkspaceContextRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024*1024)).Decode(&req); err != nil {
		http.Error(w, "invalid request body", http.StatusBadRequest)
		return
	}
	lease, job, authErr := inferenceAgentAuthenticateRequest(r, req.ThreadId, req.JobId)
	if authErr != "" {
		http.Error(w, authErr, http.StatusForbidden)
		return
	}
	owner := inferenceAgentOwnerFromLease(lease)
	var ws *agentloop.AgentWorkspaceRef
	thread, threadExists := inferencePlaygroundThreadLoadById(owner.CreatedBy, owner.Project, req.ThreadId)
	workbench, wbOk := inferenceAgentResolveWorkbench(owner, thread, threadExists, job)
	if threadExists && thread.Workspace != nil {
		wsCopy := *thread.Workspace
		if strings.TrimSpace(wsCopy.FolderPath) == "" && wbOk && strings.TrimSpace(workbench.FolderPath) != "" {
			wsCopy.FolderPath = strings.TrimSpace(workbench.FolderPath)
		}
		ws = &wsCopy
	} else if wbOk && strings.TrimSpace(workbench.FolderPath) != "" {
		ws = &agentloop.AgentWorkspaceRef{FolderPath: strings.TrimSpace(workbench.FolderPath)}
	}
	wsCtx := inferenceAgentBuildWorkspaceContext(job, req.ThreadId, ws)
	wsCtx.InitScriptCacheEnabled = shared.ServiceConfig.Registry.Enabled
	wsCtx.InternetAccess = playgroundWorkbenchInternetDisabled
	if wbOk {
		wsCtx.WorkbenchId = workbench.Id
		wsCtx.WorkbenchName = workbench.Name
		wsCtx.InitScriptPath = workbench.InitScriptPath
		wsCtx.InitScript = inferencePlaygroundWorkbenchReadInitScriptFor(owner.CreatedBy, owner.Project, workbench)
		wsCtx.InternetAccess = playgroundWorkbenchNormalizeInternetAccess(workbench.InternetAccess)
		wsCtx.InternetAccessRequested = workbench.InternetAccessRequested
		wsCtx.AllowExposePorts = workbench.AllowExposePorts
		hasInit := playgroundJobHasInitScript(job)
		wsCtx.InitScriptApplied = hasInit
		wsCtx.InitScriptPending = workbench.InitScriptPath != "" && !hasInit
	}
	resolved := playgroundResolveInstructionsAndSkills(owner.CreatedBy, owner.Project, wsCtx.FolderPath, wsCtx.WorkDir)
	wsCtx.Instructions = resolved.Instructions
	wsCtx.Skills = playgroundSkillSummaries(resolved.Skills)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(agentloop.AgentInternalWorkspaceContextResponse{Context: wsCtx})
}
