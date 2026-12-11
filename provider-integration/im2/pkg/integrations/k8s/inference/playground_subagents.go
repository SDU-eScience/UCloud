package inference

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	job_introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundSubagentMaxConcurrent = 4
	playgroundSubagentMaxPerThread  = 24
	playgroundSubagentWaitDefault   = 30 * time.Second
	playgroundSubagentWaitMax       = 120 * time.Second
)

type playgroundThreadTask struct {
	Id              string `json:"id"`
	Kind            string `json:"kind"`
	Title           string `json:"title"`
	Status          string `json:"status"`
	Subtitle        string `json:"subtitle"`
	StartedAt       int64  `json:"startedAt"`
	FinishedAt      int64  `json:"finishedAt"`
	ExitCode        int32  `json:"exitCode"`
	SubagentId      string `json:"subagentId"`
	PendingApproval bool   `json:"pendingApproval"`
}

func (app *InferencePlaygroundApp) rootThreadIdLocked(threadId string) string {
	if sub, ok := app.Subagents[threadId]; ok && sub != nil && sub.ParentThreadId != "" {
		return sub.ParentThreadId
	}
	return threadId
}

func (app *InferencePlaygroundApp) hasRunningSubagentsLocked() bool {
	for _, sub := range app.Subagents {
		if sub != nil && (sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval") {
			return true
		}
	}
	return false
}

func (app *InferencePlaygroundApp) ensureSubagentsLoadedLocked(parentId string) {
	if parentId == "" || app.SubagentLoaded[parentId] {
		return
	}
	app.SubagentLoaded[parentId] = true
	parent, ok := app.threadByIdLocked(parentId)
	if !ok {
		return
	}
	parentCopy := *parent
	owner := app.Owner
	app.mu.Unlock()
	loaded := inferencePlaygroundSubagentsLoad(owner.CreatedBy, owner.Project, parentCopy)
	app.mu.Lock()
	for i := range loaded {
		sub := loaded[i]
		if _, exists := app.Subagents[sub.Id]; exists {
			continue
		}
		if sub.SubagentStatus == "" || sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval" {
			if sub.RunState == playgroundRunStateRunning || sub.RunState == playgroundRunStateAwaitingApproval {
				sub.SubagentStatus = "stopped"
				sub.RunState = playgroundRunStateInterrupted
				sub.PendingApproval = playgroundPendingApproval{}
			} else if sub.SubagentStatus == "" {
				sub.SubagentStatus = "completed"
			}
		}
		subCopy := sub
		app.Subagents[subCopy.Id] = &subCopy
		app.SubagentsByParent[parentId] = append(app.SubagentsByParent[parentId], subCopy.Id)
	}
}

func (app *InferencePlaygroundApp) playgroundTasksForThreadLocked(parentThreadId string) []playgroundThreadTask {
	app.ensureSubagentsLoadedLocked(parentThreadId)
	var tasks []playgroundThreadTask
	for _, subId := range app.SubagentsByParent[parentThreadId] {
		sub := app.Subagents[subId]
		if sub == nil {
			continue
		}
		subtitle := sub.SubagentMode
		if subtitle == "" {
			subtitle = "general"
		}
		tasks = append(tasks, playgroundThreadTask{
			Id:              sub.Id,
			Kind:            "subagent",
			Title:           sub.Title,
			Status:          sub.SubagentStatus,
			Subtitle:        subtitle,
			StartedAt:       sub.StartedAt,
			FinishedAt:      sub.FinishedAt,
			SubagentId:      sub.Id,
			PendingApproval: sub.PendingApproval.Active,
		})
	}
	for _, proc := range app.ThreadProcesses[parentThreadId] {
		tasks = append(tasks, playgroundThreadTask{
			Id:         proc.Id,
			Kind:       "process",
			Title:      proc.Command,
			Status:     proc.Status,
			Subtitle:   proc.Cwd,
			StartedAt:  proc.StartedAt,
			FinishedAt: proc.FinishedAt,
			ExitCode:   int32(proc.ExitCode),
		})
	}
	sort.SliceStable(tasks, func(i, j int) bool {
		return tasks[i].StartedAt < tasks[j].StartedAt
	})
	return tasks
}

func (app *InferencePlaygroundApp) notifySubagentWaitersLocked(parentThreadId string) {
	for _, ch := range app.SubagentWaiters[parentThreadId] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

func (app *InferencePlaygroundApp) playgroundCleanupSubagentsForParentLocked(parentId string) {
	subIds := app.SubagentsByParent[parentId]
	delete(app.SubagentsByParent, parentId)
	delete(app.SubagentLoaded, parentId)
	delete(app.ThreadProcesses, parentId)
	for _, subId := range subIds {
		if cancel, ok := app.chatCancels[subId]; ok {
			cancel()
			delete(app.chatCancels, subId)
		}
		if ch, ok := app.pendingApprovals[subId]; ok {
			select {
			case ch <- playgroundApprovalDecision{Approved: false, Error: "parent thread deleted"}:
			default:
			}
			delete(app.pendingApprovals, subId)
		}
		delete(app.Subagents, subId)
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool { return id == subId })
	}
}

func (app *InferencePlaygroundApp) playgroundToolSpawnSubagent(ctx context.Context, parentThreadId string, modelId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Title  string `json:"title"`
		Prompt string `json:"prompt"`
		Mode   string `json:"mode"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	title := strings.TrimSpace(args.Title)
	prompt := strings.TrimSpace(args.Prompt)
	if title == "" {
		return playgroundToolFail(call.Id, "title is required")
	}
	if prompt == "" {
		return playgroundToolFail(call.Id, "prompt is required")
	}
	mode := strings.ToLower(strings.TrimSpace(args.Mode))
	if mode == "" {
		mode = "general"
	}
	if mode != "general" && mode != "explore" {
		return playgroundToolFail(call.Id, "mode must be 'general' or 'explore'")
	}

	app.mu.Lock()
	if strings.HasPrefix(parentThreadId, "sub-") {
		app.mu.Unlock()
		return playgroundToolFail(call.Id, "nested sub-agents are not allowed")
	}
	parent, ok := app.threadByIdLocked(parentThreadId)
	if !ok || parent.ParentThreadId != "" {
		app.mu.Unlock()
		return playgroundToolFail(call.Id, "parent thread not found or cannot spawn nested sub-agents")
	}
	app.ensureSubagentsLoadedLocked(parentThreadId)
	existingIds := app.SubagentsByParent[parentThreadId]
	if len(existingIds) >= playgroundSubagentMaxPerThread {
		app.mu.Unlock()
		return playgroundToolFail(call.Id, fmt.Sprintf("sub-agent limit reached (%d per thread)", playgroundSubagentMaxPerThread))
	}
	runningCount := 0
	for _, id := range existingIds {
		if sub := app.Subagents[id]; sub != nil && (sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval") {
			runningCount++
		}
	}
	if runningCount >= playgroundSubagentMaxConcurrent {
		app.mu.Unlock()
		return playgroundToolFail(call.Id, fmt.Sprintf("at most %d sub-agents can run concurrently", playgroundSubagentMaxConcurrent))
	}

	now := time.Now().UnixMilli()
	subId := "sub-" + util.RandomToken(12)
	var wsCopy *playgroundWorkspaceRef
	if parent.Workspace != nil {
		c := *parent.Workspace
		wsCopy = &c
	}
	sub := &playgroundChatThread{
		Id:              subId,
		Title:           title,
		CreatedAt:       now,
		UpdatedAt:       now,
		StartedAt:       now,
		InternetAccess:  parent.InternetAccess,
		Workspace:       wsCopy,
		WorkspaceJobId:  parent.WorkspaceJobId,
		WorkspaceFolder: parent.WorkspaceFolder,
		WorkbenchId:     parent.WorkbenchId,
		RunState:        playgroundRunStateRunning,
		ParentThreadId:  parentThreadId,
		SubagentMode:    mode,
		SubagentStatus:  "running",
		Messages: []playgroundChatMessage{
			{Role: "user", Content: prompt, Parts: playgroundChatMessageParts(prompt, ""), GeneratedAt: now},
			{Role: "assistant", ModelName: modelId, StartedAt: now},
		},
		Dirty: true,
	}
	app.Subagents[subId] = sub
	app.SubagentsByParent[parentThreadId] = append(app.SubagentsByParent[parentThreadId], subId)
	app.setThreadLoadingLocked(subId, true)
	parentCopy := *parent
	subCopy := *sub
	subCtx, cancel := context.WithCancel(app.hubCtx)
	app.chatCancels[subId] = cancel
	app.hubBroadcastTasksLocked(parentThreadId)
	app.mu.Unlock()

	go app.runSubagentTurn(subCtx, parentCopy, subCopy, modelId, prompt)

	return playgroundToolOK(call.Id, map[string]any{
		"subagent_id": subId,
		"title":       title,
		"mode":        mode,
		"status":      "running",
	})
}

func (app *InferencePlaygroundApp) runSubagentTurn(ctx context.Context, parentCopy playgroundChatThread, subCopy playgroundChatThread, modelId string, prompt string) {
	subId := subCopy.Id
	parentId := parentCopy.Id
	defer func() {
		app.mu.Lock()
		delete(app.chatCancels, subId)
		app.setThreadLoadingLocked(subId, false)
		var finalSub playgroundChatThread
		hasSub := false
		if sub, ok := app.Subagents[subId]; ok && sub != nil {
			if sub.FinishedAt == 0 {
				sub.FinishedAt = time.Now().UnixMilli()
			}
			if ctx.Err() != nil {
				sub.SubagentStatus = "stopped"
				sub.RunState = playgroundRunStateInterrupted
			} else if sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval" {
				sub.SubagentStatus = "completed"
				sub.RunState = playgroundRunStateIdle
			}
			sub.Dirty = false
			finalSub = *sub
			hasSub = true
		}
		app.hubBroadcastTasksLocked(parentId)
		app.notifySubagentWaitersLocked(parentId)
		app.hubScheduleIdleLocked()
		owner := app.Owner
		app.mu.Unlock()

		if hasSub {
			if p, err := inferencePlaygroundSubagentWriteSingle(owner.CreatedBy, owner.Project, parentCopy, finalSub); err == nil {
				app.mu.Lock()
				if sub, ok := app.Subagents[subId]; ok && sub != nil {
					sub.StoragePath = p
				}
				app.mu.Unlock()
			}
		}
	}()

	turn := &playgroundTurn{
		ThreadId:       subId,
		AssistantIndex: 1,
		ChatModel:      modelId,
		StartedAt:      subCopy.StartedAt,
	}
	req := InferenceChatRequest{
		Model: modelId,
		Messages: []InferenceChatMessage{
			{Role: "user", Content: inferenceChatTextContent(prompt)},
		},
	}
	app.runAgentLoop(ctx, turn, req, nil, nil)
}

func playgroundSubagentSummaryMap(sub *playgroundChatThread, includeResult bool) map[string]any {
	m := map[string]any{
		"subagent_id": sub.Id,
		"title":       sub.Title,
		"mode":        sub.SubagentMode,
		"status":      sub.SubagentStatus,
		"started_at":  sub.StartedAt,
	}
	if sub.FinishedAt > 0 {
		m["finished_at"] = sub.FinishedAt
	}
	if sub.PendingApproval.Active {
		m["pending_approval"] = sub.PendingApproval.Kind
	}
	if includeResult && len(sub.Messages) > 0 {
		for i := len(sub.Messages) - 1; i >= 0; i-- {
			if sub.Messages[i].Role == "assistant" && strings.TrimSpace(sub.Messages[i].Content) != "" {
				m["result"] = sub.Messages[i].Content
				break
			}
		}
	}
	return m
}

func (app *InferencePlaygroundApp) playgroundToolManageSubagent(ctx context.Context, parentThreadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Action         string `json:"action"`
		SubagentId     string `json:"subagent_id"`
		TimeoutSeconds int    `json:"timeout_seconds"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	action := strings.ToLower(strings.TrimSpace(args.Action))
	subId := strings.TrimSpace(args.SubagentId)

	app.mu.Lock()
	app.ensureSubagentsLoadedLocked(parentThreadId)

	switch action {
	case "list":
		ids := app.SubagentsByParent[parentThreadId]
		items := make([]map[string]any, 0, len(ids))
		for _, id := range ids {
			if sub := app.Subagents[id]; sub != nil {
				items = append(items, playgroundSubagentSummaryMap(sub, false))
			}
		}
		app.mu.Unlock()
		return playgroundToolOK(call.Id, map[string]any{"subagents": items})

	case "status":
		sub := app.Subagents[subId]
		if sub == nil || sub.ParentThreadId != parentThreadId {
			app.mu.Unlock()
			return playgroundToolFail(call.Id, fmt.Sprintf("sub-agent %q not found", subId))
		}
		res := playgroundSubagentSummaryMap(sub, true)
		app.mu.Unlock()
		return playgroundToolOK(call.Id, res)

	case "stop":
		sub := app.Subagents[subId]
		if sub == nil || sub.ParentThreadId != parentThreadId {
			app.mu.Unlock()
			return playgroundToolFail(call.Id, fmt.Sprintf("sub-agent %q not found", subId))
		}
		app.mu.Unlock()
		app.playgroundStopSubagent(subId)
		return playgroundToolOK(call.Id, map[string]any{"subagent_id": subId, "status": "stopped"})

	case "wait":
		timeout := playgroundSubagentWaitDefault
		if args.TimeoutSeconds > 0 {
			timeout = min(time.Duration(args.TimeoutSeconds)*time.Second, playgroundSubagentWaitMax)
		}
		if subId != "" {
			sub := app.Subagents[subId]
			if sub == nil || sub.ParentThreadId != parentThreadId {
				app.mu.Unlock()
				return playgroundToolFail(call.Id, fmt.Sprintf("sub-agent %q not found", subId))
			}
		}

		watchRunning := map[string]bool{}
		if subId == "" {
			for _, id := range app.SubagentsByParent[parentThreadId] {
				if sub := app.Subagents[id]; sub != nil && sub.SubagentStatus == "running" {
					watchRunning[id] = true
				}
			}
		}

		waitCh := make(chan struct{}, 1)
		app.SubagentWaiters[parentThreadId] = append(app.SubagentWaiters[parentThreadId], waitCh)
		deadline := time.NewTimer(timeout)
		defer deadline.Stop()
		defer func() {
			app.mu.Lock()
			app.SubagentWaiters[parentThreadId] = slices.DeleteFunc(app.SubagentWaiters[parentThreadId], func(c chan struct{}) bool {
				return c == waitCh
			})
			app.mu.Unlock()
		}()

		for {
			if subId != "" {
				sub := app.Subagents[subId]
				if sub == nil || sub.SubagentStatus != "running" {
					res := map[string]any{"subagent_id": subId, "status": "stopped"}
					if sub != nil {
						res = playgroundSubagentSummaryMap(sub, true)
					}
					app.mu.Unlock()
					return playgroundToolOK(call.Id, res)
				}
			} else {
				var ready []map[string]any
				stillRunning := 0
				for _, id := range app.SubagentsByParent[parentThreadId] {
					sub := app.Subagents[id]
					if sub == nil {
						continue
					}
					if sub.SubagentStatus == "running" {
						stillRunning++
						continue
					}
					if len(watchRunning) == 0 || watchRunning[id] {
						ready = append(ready, playgroundSubagentSummaryMap(sub, true))
					}
				}
				if stillRunning == 0 || len(ready) > 0 {
					app.mu.Unlock()
					return playgroundToolOK(call.Id, map[string]any{"ready": ready, "still_running": stillRunning})
				}
			}
			app.mu.Unlock()
			select {
			case <-waitCh:
				app.mu.Lock()
			case <-deadline.C:
				app.mu.Lock()
				if subId != "" {
					if sub := app.Subagents[subId]; sub != nil {
						res := playgroundSubagentSummaryMap(sub, true)
						res["timed_out"] = true
						app.mu.Unlock()
						return playgroundToolOK(call.Id, res)
					}
				}
				app.mu.Unlock()
				return playgroundToolOK(call.Id, map[string]any{"timed_out": true})
			case <-ctx.Done():
				return playgroundToolFail(call.Id, "cancelled")
			}
		}

	default:
		app.mu.Unlock()
		return playgroundToolFail(call.Id, "action must be one of list, status, wait, or stop")
	}
}

func (app *InferencePlaygroundApp) playgroundStopSubagent(subId string) {
	app.mu.Lock()
	cancel := app.chatCancels[subId]
	delete(app.chatCancels, subId)
	if ch, ok := app.pendingApprovals[subId]; ok {
		select {
		case ch <- playgroundApprovalDecision{Approved: false, Error: "interrupted"}:
		default:
		}
	}
	app.resolveInternetPermissionLocked(subId, false)
	app.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (app *InferencePlaygroundApp) playgroundStopTask(parentThreadId string, kind string, taskId string) {
	switch kind {
	case "subagent":
		app.playgroundStopSubagent(taskId)
	case "process":
		app.playgroundPodProcessOp(parentThreadId, job_introspection.AgentMuxOpKillProcess, taskId)
	}
}

func (app *InferencePlaygroundApp) playgroundRefreshThreadProcesses(parentThreadId string) {
	app.playgroundPodProcessOp(parentThreadId, job_introspection.AgentMuxOpListProcesses, "")
}

func (app *InferencePlaygroundApp) playgroundPodProcessOp(parentThreadId string, op string, procId string) {
	app.mu.Lock()
	jobId := ""
	if thread, ok := app.threadByIdLocked(parentThreadId); ok && thread.Workspace != nil {
		jobId = thread.Workspace.JobId
	}
	app.mu.Unlock()
	if jobId == "" {
		return
	}
	go func() {
		mux, err := app.acquirePodMux(jobId)
		if err != nil {
			return
		}
		ctx, cancel := context.WithTimeout(app.hubCtx, 10*time.Second)
		defer cancel()
		reply, callErr := mux.call(ctx, job_introspection.AgentMuxMessage{
			Op:        op,
			ThreadId:  parentThreadId,
			ProcessId: procId,
		})
		if callErr != nil || reply.Op != job_introspection.AgentMuxOpProcessesReply {
			return
		}
		app.mu.Lock()
		if app.ThreadProcesses == nil {
			app.ThreadProcesses = map[string][]job_introspection.AgentProcessInfo{}
		}
		app.ThreadProcesses[parentThreadId] = reply.Processes
		app.hubBroadcastTasksLocked(parentThreadId)
		app.mu.Unlock()
	}()
}
