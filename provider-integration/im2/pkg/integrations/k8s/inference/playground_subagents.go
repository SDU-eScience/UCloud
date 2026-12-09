package inference

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundSubagentMaxConcurrent = 4
	playgroundSubagentMaxPerThread  = 24
	playgroundSubagentWaitDefault   = 30 * time.Second
	playgroundSubagentWaitMax       = 120 * time.Second
)

type playgroundThreadTask struct {
	Id              string
	Kind            string
	Title           string
	Status          string
	Subtitle        string
	StartedAt       int64
	FinishedAt      int64
	ExitCode        int32
	SubagentId      string
	PendingApproval bool
}

func (app *InferencePlaygroundApp) threadOrSubagentByIdLocked(threadId string) (*playgroundChatThread, bool) {
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			return &app.Threads[i], true
		}
	}
	if app.Subagents != nil {
		if sub, ok := app.Subagents[threadId]; ok && sub != nil {
			return sub, true
		}
	}
	return nil, false
}

func (app *InferencePlaygroundApp) rootThreadIdLocked(threadId string) string {
	if app.Subagents != nil {
		if sub, ok := app.Subagents[threadId]; ok && sub != nil && sub.ParentThreadId != "" {
			return sub.ParentThreadId
		}
	}
	return threadId
}

func (app *InferencePlaygroundApp) hasRunningSubagentsLocked() bool {
	for _, sub := range app.Subagents {
		if sub == nil {
			continue
		}
		if sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval" ||
			sub.RunState == agentloop.AgentRunStateRunning || sub.RunState == agentloop.AgentRunStateAwaitingApproval {
			return true
		}
	}
	return false
}

func (app *InferencePlaygroundApp) ensureSubagentsLoadedLocked(parentId string) {
	if parentId == "" {
		return
	}
	if app.Subagents == nil {
		app.Subagents = map[string]*playgroundChatThread{}
	}
	if app.SubagentsByParent == nil {
		app.SubagentsByParent = map[string][]string{}
	}
	if app.SubagentLoaded == nil {
		app.SubagentLoaded = map[string]bool{}
	}
	if app.SubagentLoaded[parentId] {
		return
	}
	app.SubagentLoaded[parentId] = true
	parent, ok := app.threadByIdLocked(parentId)
	if !ok {
		return
	}
	parentCopy := *parent
	loaded := inferencePlaygroundSubagentsLoad(app.Owner.CreatedBy, app.Owner.Project, parentCopy)
	if len(loaded) == 0 {
		return
	}
	leases := inferenceAgentLeaseMapForOwner(app.Owner.CreatedBy, app.Owner.Project.Value)
	var reattachIds []string
	for i := range loaded {
		sub := loaded[i]
		if existing, exists := app.Subagents[sub.Id]; exists && existing != nil {
			continue
		}
		if lease, hasLease := leases[sub.Id]; hasLease {
			if lease.RunState != "" {
				sub.RunState = lease.RunState
			}
			if lease.PendingApproval != nil && lease.PendingApproval.Active {
				sub.PendingApproval = lease.PendingApproval
			}
			if lease.JobId != "" {
				sub.WorkspaceJobId = lease.JobId
			}
		}
		if sub.SubagentStatus == "" {
			switch sub.RunState {
			case agentloop.AgentRunStateRunning:
				sub.SubagentStatus = "running"
			case agentloop.AgentRunStateAwaitingApproval:
				sub.SubagentStatus = "awaiting_approval"
			case agentloop.AgentRunStateInterrupted:
				sub.SubagentStatus = "stopped"
			default:
				sub.SubagentStatus = "completed"
			}
		}
		if (sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval") &&
			(sub.WorkspaceJobId == "" || leases[sub.Id].JobId == "") {
			sub.SubagentStatus = "stopped"
			sub.RunState = agentloop.AgentRunStateInterrupted
			sub.PendingApproval = nil
		}
		if sub.SubagentStatus == "running" || sub.SubagentStatus == "awaiting_approval" {
			reattachIds = append(reattachIds, sub.Id)
		}
		subCopy := sub
		app.Subagents[subCopy.Id] = &subCopy
		app.SubagentsByParent[parentId] = append(app.SubagentsByParent[parentId], subCopy.Id)
	}
	for _, subId := range reattachIds {
		go app.reattachWorkspaceTurnIfActive(subId)
	}
}

func (app *InferencePlaygroundApp) playgroundSubagentNotifyWaitersLocked(parentId string) {
	if app.SubagentWaiters == nil {
		return
	}
	waiters := app.SubagentWaiters[parentId]
	if len(waiters) == 0 {
		return
	}
	delete(app.SubagentWaiters, parentId)
	for _, ch := range waiters {
		close(ch)
	}
}

func (app *InferencePlaygroundApp) playgroundSubagentRegisterWaiterLocked(parentId string) chan struct{} {
	if app.SubagentWaiters == nil {
		app.SubagentWaiters = map[string][]chan struct{}{}
	}
	ch := make(chan struct{})
	app.SubagentWaiters[parentId] = append(app.SubagentWaiters[parentId], ch)
	return ch
}

func (app *InferencePlaygroundApp) playgroundSubagentStatusLocked(sub *playgroundChatThread) string {
	if sub == nil {
		return "completed"
	}
	if sub.PendingApproval != nil && sub.PendingApproval.Active {
		return "awaiting_approval"
	}
	if perm, ok := app.threadInternetPerm[sub.Id]; ok && perm.Active {
		return "awaiting_approval"
	}
	if sub.SubagentStatus != "" {
		return sub.SubagentStatus
	}
	switch sub.RunState {
	case agentloop.AgentRunStateRunning:
		return "running"
	case agentloop.AgentRunStateAwaitingApproval:
		return "awaiting_approval"
	case agentloop.AgentRunStateInterrupted:
		return "stopped"
	default:
		return "completed"
	}
}

func (app *InferencePlaygroundApp) playgroundSubagentFinalTextLocked(sub *playgroundChatThread) string {
	if sub == nil {
		return ""
	}
	for i := len(sub.Messages) - 1; i >= 0; i-- {
		if sub.Messages[i].Role == "assistant" {
			text := strings.TrimSpace(sub.Messages[i].Content)
			if text != "" {
				return text
			}
			var parts []string
			for _, p := range sub.Messages[i].Parts {
				if p.Kind == "text" && strings.TrimSpace(p.Text) != "" {
					parts = append(parts, strings.TrimSpace(p.Text))
				}
			}
			if len(parts) > 0 {
				return strings.Join(parts, "\n\n")
			}
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) playgroundTasksForThreadLocked(parentId string) []playgroundThreadTask {
	if parentId == "" {
		return nil
	}
	app.ensureSubagentsLoadedLocked(parentId)
	var tasks []playgroundThreadTask
	for _, subId := range app.SubagentsByParent[parentId] {
		sub := app.Subagents[subId]
		if sub == nil {
			continue
		}
		status := app.playgroundSubagentStatusLocked(sub)
		pendingApproval := status == "awaiting_approval"
		subtitle := sub.SubagentMode
		if subtitle == "" {
			subtitle = "general"
		}
		startedAt := sub.StartedAt
		if startedAt == 0 {
			startedAt = sub.CreatedAt
		}
		tasks = append(tasks, playgroundThreadTask{
			Id:              sub.Id,
			Kind:            "subagent",
			Title:           sub.Title,
			Status:          status,
			Subtitle:        subtitle,
			StartedAt:       startedAt,
			FinishedAt:      sub.FinishedAt,
			SubagentId:      sub.Id,
			PendingApproval: pendingApproval,
		})
	}
	for _, proc := range app.ThreadProcesses[parentId] {
		subtitle := proc.Cwd
		if proc.Pid > 0 {
			subtitle = fmt.Sprintf("PID %d", proc.Pid)
			if proc.Cwd != "" {
				subtitle += ", " + proc.Cwd
			}
		}
		tasks = append(tasks, playgroundThreadTask{
			Id:         proc.Id,
			Kind:       "process",
			Title:      proc.Command,
			Status:     proc.Status,
			Subtitle:   subtitle,
			StartedAt:  proc.StartedAt,
			FinishedAt: proc.FinishedAt,
			ExitCode:   int32(proc.ExitCode),
		})
	}
	taskRank := func(status string) int {
		switch status {
		case "awaiting_approval":
			return 0
		case "running":
			return 1
		default:
			return 2
		}
	}
	sort.SliceStable(tasks, func(i, j int) bool {
		ri, rj := taskRank(tasks[i].Status), taskRank(tasks[j].Status)
		if ri != rj {
			return ri < rj
		}
		return tasks[i].StartedAt > tasks[j].StartedAt
	})
	return tasks
}

func (app *InferencePlaygroundApp) playgroundFlushSubagentLocked(subId string) {
	if app.Subagents == nil {
		return
	}
	sub := app.Subagents[subId]
	if sub == nil || sub.ParentThreadId == "" {
		return
	}
	parent, ok := app.threadByIdLocked(sub.ParentThreadId)
	if !ok {
		return
	}
	parentCopy := *parent
	subCopy := *sub
	subCopy.Messages = append([]playgroundChatMessage(nil), sub.Messages...)
	if inferencePlaygroundSubagentWriteSingle(app.Owner.CreatedBy, app.Owner.Project, parentCopy, &subCopy) {
		sub.StoragePath = subCopy.StoragePath
		sub.Dirty = false
	}
}

func (app *InferencePlaygroundApp) playgroundCleanupSubagentsForParentLocked(parentId string) {
	subIds := append([]string(nil), app.SubagentsByParent[parentId]...)
	for _, subId := range subIds {
		if cancel, ok := app.chatCancels[subId]; ok {
			cancel()
			delete(app.chatCancels, subId)
		}
		if muxClient, ok := app.agentMuxClients[subId]; ok && muxClient != nil {
			_ = muxClient.send(agentloop.AgentMuxMessage{
				Op:       agentloop.AgentMuxOpStopTurn,
				ThreadId: subId,
			})
			app.closeAgentMux(subId)
		}
		inferenceAgentLeaseDelete(subId)
		app.setThreadLoading(subId, false)
		delete(app.Subagents, subId)
	}
	delete(app.SubagentsByParent, parentId)
	delete(app.SubagentLoaded, parentId)
	delete(app.ThreadProcesses, parentId)
	app.playgroundSubagentNotifyWaitersLocked(parentId)
}

func (app *InferencePlaygroundApp) playgroundHandleSubagentToolProxy(
	ctx context.Context,
	parentThreadId string,
	modelId string,
	call agentloop.AgentChatToolCall,
) agentloop.AgentInternalToolProxyResponse {
	name := strings.TrimSpace(call.Function.Name)
	switch name {
	case agentloop.AgentToolNameSpawnSubagent:
		return app.playgroundToolSpawnSubagent(parentThreadId, modelId, call)
	case agentloop.AgentToolNameSubagent:
		return app.playgroundToolManageSubagent(ctx, parentThreadId, call)
	default:
		return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("unsupported subagent tool %q", name)}
	}
}

func (app *InferencePlaygroundApp) playgroundToolSpawnSubagent(
	parentThreadId string,
	modelId string,
	call agentloop.AgentChatToolCall,
) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Title  string `json:"title"`
		Prompt string `json:"prompt"`
		Mode   string `json:"mode"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	title := strings.TrimSpace(args.Title)
	prompt := strings.TrimSpace(args.Prompt)
	if title == "" {
		return agentloop.AgentInternalToolProxyResponse{Error: "title must not be empty"}
	}
	if prompt == "" {
		return agentloop.AgentInternalToolProxyResponse{Error: "prompt must not be empty"}
	}
	mode := strings.ToLower(strings.TrimSpace(args.Mode))
	if mode == "" {
		mode = "general"
	}
	if mode != "general" && mode != "explore" {
		return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("unsupported subagent mode %q", mode)}
	}

	app.mu.Lock()
	if _, isSub := app.Subagents[parentThreadId]; isSub {
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Error: "nested sub-agents are not allowed"}
	}
	parent, ok := app.threadByIdLocked(parentThreadId)
	if !ok {
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Error: "parent thread not found"}
	}
	app.ensureSubagentsLoadedLocked(parentThreadId)

	existingIds := app.SubagentsByParent[parentThreadId]
	if len(existingIds) >= playgroundSubagentMaxPerThread {
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("sub-agent limit reached (%d per thread)", playgroundSubagentMaxPerThread)}
	}
	runningCount := 0
	for _, id := range existingIds {
		if sub := app.Subagents[id]; sub != nil {
			st := app.playgroundSubagentStatusLocked(sub)
			if st == "running" || st == "awaiting_approval" {
				runningCount++
			}
		}
	}
	if runningCount >= playgroundSubagentMaxConcurrent {
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("at most %d sub-agents can run concurrently", playgroundSubagentMaxConcurrent)}
	}

	if strings.TrimSpace(modelId) == "" {
		for i := len(parent.Messages) - 1; i >= 0; i-- {
			if parent.Messages[i].ModelName != "" {
				modelId = parent.Messages[i].ModelName
				break
			}
		}
	}
	if strings.TrimSpace(modelId) == "" && len(app.Models) > 0 {
		modelId = app.Models[0].Name
	}

	token := util.SecureToken()
	if len(token) > 16 {
		token = token[:16]
	}
	subId := "sub-" + token
	now := time.Now().UnixMilli()
	var wsCopy *agentloop.AgentWorkspaceRef
	if parent.Workspace != nil {
		cp := *parent.Workspace
		wsCopy = &cp
	}
	sub := &playgroundChatThread{
		Id:              subId,
		ParentThreadId:  parentThreadId,
		SubagentMode:    mode,
		SubagentStatus:  "running",
		Title:           title,
		CreatedAt:       now,
		UpdatedAt:       now,
		StartedAt:       now,
		Revision:        1,
		InternetAccess:  parent.InternetAccess,
		Workspace:       wsCopy,
		WorkspaceJobId:  parent.WorkspaceJobId,
		WorkspaceFolder: parent.WorkspaceFolder,
		WorkbenchId:     parent.WorkbenchId,
		RunState:        agentloop.AgentRunStateRunning,
		Dirty:           true,
		Messages: []playgroundChatMessage{
			{
				Role:        "user",
				Content:     prompt,
				Parts:       []playgroundChatMessagePart{{Kind: "text", Text: prompt}},
				GeneratedAt: now,
			},
			{
				Role:      "assistant",
				Content:   "",
				Parts:     []playgroundChatMessagePart{},
				ModelName: modelId,
				StartedAt: now,
			},
		},
	}
	if parent.InternetAccess != playgroundInternetUndecided {
		app.threadInternetAccessMu.Lock()
		app.threadInternetAccessById[subId] = parent.InternetAccess
		app.threadInternetAccessMu.Unlock()
	}
	if app.Subagents == nil {
		app.Subagents = map[string]*playgroundChatThread{}
	}
	if app.SubagentsByParent == nil {
		app.SubagentsByParent = map[string][]string{}
	}
	app.Subagents[subId] = sub
	app.SubagentsByParent[parentThreadId] = append(app.SubagentsByParent[parentThreadId], subId)
	app.setThreadLoading(subId, true)
	app.playgroundFlushSubagentLocked(subId)
	app.hubBroadcastTasksLocked(parentThreadId)

	wsRef, hasWs := app.threadHasAttachedJobLocked(parentThreadId)
	app.mu.Unlock()

	if hasWs && wsRef != nil {
		go app.runSubagentWorkspaceTurn(parentThreadId, subId, *wsRef, modelId, mode, prompt)
	} else {
		go app.runSubagentDirectTurn(parentThreadId, subId, modelId, mode, prompt)
	}

	out := agentloop.AgentToolJSON(map[string]any{
		"subagent_id": subId,
		"title":       title,
		"mode":        mode,
		"status":      "running",
	})
	return agentloop.AgentInternalToolProxyResponse{Output: out}
}

func (app *InferencePlaygroundApp) playgroundToolManageSubagent(
	ctx context.Context,
	parentThreadId string,
	call agentloop.AgentChatToolCall,
) agentloop.AgentInternalToolProxyResponse {
	var args struct {
		Action         string `json:"action"`
		SubagentId     string `json:"subagent_id"`
		TimeoutSeconds int    `json:"timeout_seconds"`
	}
	if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
		return agentloop.AgentInternalToolProxyResponse{Error: errMsg}
	}
	action := strings.ToLower(strings.TrimSpace(args.Action))
	subId := strings.TrimSpace(args.SubagentId)

	buildSummary := func(sub *playgroundChatThread, includeFull bool) map[string]any {
		status := app.playgroundSubagentStatusLocked(sub)
		result := app.playgroundSubagentFinalTextLocked(sub)
		entry := map[string]any{
			"subagent_id":      sub.Id,
			"title":            sub.Title,
			"mode":             sub.SubagentMode,
			"status":           status,
			"started_at":       sub.StartedAt,
			"finished_at":      sub.FinishedAt,
			"pending_approval": status == "awaiting_approval",
		}
		if includeFull {
			if result != "" {
				entry["result"] = result
			}
		} else if result != "" {
			preview := result
			if len(preview) > 240 {
				preview = preview[:240] + "..."
			}
			entry["result_preview"] = preview
		}
		return entry
	}

	switch action {
	case "list":
		app.mu.Lock()
		app.ensureSubagentsLoadedLocked(parentThreadId)
		items := make([]map[string]any, 0, len(app.SubagentsByParent[parentThreadId]))
		for _, id := range app.SubagentsByParent[parentThreadId] {
			if sub := app.Subagents[id]; sub != nil {
				items = append(items, buildSummary(sub, false))
			}
		}
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{
			Output: agentloop.AgentToolJSON(map[string]any{"subagents": items}),
		}

	case "status":
		if subId == "" {
			return agentloop.AgentInternalToolProxyResponse{Error: "subagent_id is required for status"}
		}
		app.mu.Lock()
		app.ensureSubagentsLoadedLocked(parentThreadId)
		sub := app.Subagents[subId]
		if sub == nil || sub.ParentThreadId != parentThreadId {
			app.mu.Unlock()
			return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("subagent %q not found", subId)}
		}
		summary := buildSummary(sub, true)
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Output: agentloop.AgentToolJSON(summary)}

	case "stop":
		if subId == "" {
			return agentloop.AgentInternalToolProxyResponse{Error: "subagent_id is required for stop"}
		}
		app.mu.Lock()
		sub := app.Subagents[subId]
		valid := sub != nil && sub.ParentThreadId == parentThreadId
		app.mu.Unlock()
		if !valid {
			return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("subagent %q not found", subId)}
		}
		app.playgroundStopSubagent(subId)
		app.mu.Lock()
		summary := buildSummary(app.Subagents[subId], true)
		app.mu.Unlock()
		return agentloop.AgentInternalToolProxyResponse{Output: agentloop.AgentToolJSON(summary)}

	case "wait":
		timeout := playgroundSubagentWaitDefault
		if args.TimeoutSeconds > 0 {
			timeout = time.Duration(args.TimeoutSeconds) * time.Second
			if timeout > playgroundSubagentWaitMax {
				timeout = playgroundSubagentWaitMax
			}
		}
		deadline := time.NewTimer(timeout)
		defer deadline.Stop()

		for {
			app.mu.Lock()
			app.ensureSubagentsLoadedLocked(parentThreadId)
			if subId != "" {
				sub := app.Subagents[subId]
				if sub == nil || sub.ParentThreadId != parentThreadId {
					app.mu.Unlock()
					return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("subagent %q not found", subId)}
				}
				status := app.playgroundSubagentStatusLocked(sub)
				if status != "running" {
					summary := buildSummary(sub, true)
					app.mu.Unlock()
					return agentloop.AgentInternalToolProxyResponse{Output: agentloop.AgentToolJSON(summary)}
				}
			} else {
				ids := app.SubagentsByParent[parentThreadId]
				if len(ids) == 0 {
					app.mu.Unlock()
					return agentloop.AgentInternalToolProxyResponse{
						Output: agentloop.AgentToolJSON(map[string]any{"subagents": []any{}, "message": "no sub-agents found"}),
					}
				}
				runningAny := false
				var ready []map[string]any
				for _, id := range ids {
					sub := app.Subagents[id]
					if sub == nil {
						continue
					}
					status := app.playgroundSubagentStatusLocked(sub)
					if status == "running" {
						runningAny = true
					} else {
						ready = append(ready, buildSummary(sub, true))
					}
				}
				if !runningAny || len(ready) > 0 {
					var all []map[string]any
					for _, id := range ids {
						if sub := app.Subagents[id]; sub != nil {
							all = append(all, buildSummary(sub, true))
						}
					}
					app.mu.Unlock()
					return agentloop.AgentInternalToolProxyResponse{
						Output: agentloop.AgentToolJSON(map[string]any{"subagents": all}),
					}
				}
			}
			waitCh := app.playgroundSubagentRegisterWaiterLocked(parentThreadId)
			app.mu.Unlock()

			select {
			case <-waitCh:
			case <-deadline.C:
				app.mu.Lock()
				var payload map[string]any
				if subId != "" {
					if sub := app.Subagents[subId]; sub != nil {
						payload = buildSummary(sub, true)
						payload["timed_out"] = true
					}
				} else {
					var all []map[string]any
					for _, id := range app.SubagentsByParent[parentThreadId] {
						if sub := app.Subagents[id]; sub != nil {
							all = append(all, buildSummary(sub, false))
						}
					}
					payload = map[string]any{"subagents": all, "timed_out": true}
				}
				app.mu.Unlock()
				return agentloop.AgentInternalToolProxyResponse{Output: agentloop.AgentToolJSON(payload)}
			case <-ctx.Done():
				return agentloop.AgentInternalToolProxyResponse{Error: "wait cancelled"}
			}
		}

	default:
		return agentloop.AgentInternalToolProxyResponse{Error: fmt.Sprintf("unsupported subagent action %q", action)}
	}
}

func (app *InferencePlaygroundApp) runSubagentDirectTurn(
	parentThreadId string,
	subId string,
	modelId string,
	mode string,
	prompt string,
) {
	ctx, cancel := context.WithCancel(app.hubCtx)
	app.registerChatCancel(subId, cancel)
	defer func() {
		app.unregisterChatCancel(subId)
		cancel()
	}()

	app.mu.Lock()
	model, hasModel := app.modelByName(modelId)
	if !hasModel && len(app.Models) > 0 {
		model = app.Models[0]
		modelId = model.Name
	}
	tools := app.playgroundToolDefinitionsForThreadLocked(subId)
	availableToolNames := make([]string, 0, len(tools))
	for _, t := range tools {
		availableToolNames = append(availableToolNames, t.Function.Name)
	}
	internetDenied := app.threadInternetDeniedLocked(subId)
	wbFolder := app.playgroundThreadWorkbenchFolderLocked(subId)
	startedAt := time.Now().UnixMilli()
	if sub, ok := app.Subagents[subId]; ok && sub.StartedAt > 0 {
		startedAt = sub.StartedAt
	}
	app.mu.Unlock()

	resolved := playgroundResolveInstructionsAndSkills(app.Owner.CreatedBy, app.Owner.Project, wbFolder, "")
	sysPrompt := agentloop.AgentBuildSystemPrompt(agentloop.AgentPromptOptions{
		ModelTitle:     model.Title,
		ModelProvider:  playgroundModelProvider(model),
		AvailableTools: availableToolNames,
		InternetDenied: internetDenied,
		IsSubagent:     true,
		SubagentMode:   mode,
		Instructions:   resolved.Instructions,
		Skills:         playgroundSkillSummaries(resolved.Skills),
	})
	request := InferenceChatRequest{
		Model: modelId,
		Messages: []InferenceChatMessage{
			{Role: "system", Content: inferenceChatTextContent(sysPrompt)},
			{Role: "user", Content: inferenceChatTextContent(prompt)},
		},
		Tools: tools,
	}
	if len(tools) > 0 {
		request.ParallelToolCalls = util.OptValue(true)
	}

	assistant, reasoning, usageSeen, lastRequestUsage, firstTokenAt, _, err := app.runChatResponseStreaming(
		ctx,
		app.walletOwner(),
		&request,
		subId,
		1,
		startedAt,
	)

	finalStatus := "completed"
	if ctx.Err() != nil {
		finalStatus = "stopped"
		if strings.TrimSpace(assistant) == "" {
			assistant = "(interrupted)"
		}
	} else if err != nil {
		finalStatus = "failed"
		assistant = err.Why
	} else if strings.TrimSpace(assistant) == "" {
		assistant = "(no response)"
	}

	app.mu.Lock()
	finishedAt := time.Now().UnixMilli()
	if firstTokenAt == 0 {
		firstTokenAt = finishedAt
	}
	app.updateThreadAssistant(subId, 1, assistant, reasoning, "", false, modelId,
		startedAt, firstTokenAt, finishedAt, int64(usageSeen.CompletionTokens), max(0, finishedAt-firstTokenAt))
	if sub := app.Subagents[subId]; sub != nil {
		sub.SubagentStatus = finalStatus
		sub.FinishedAt = finishedAt
		if finalStatus == "stopped" {
			sub.RunState = agentloop.AgentRunStateInterrupted
		} else {
			sub.RunState = agentloop.AgentRunStateIdle
		}
		sub.PendingApproval = nil
		sub.Revision++
	}
	app.setThreadLoading(subId, false)
	app.applyChatUsage(subId, usageSeen, lastRequestUsage)
	if sub := app.Subagents[subId]; sub != nil && len(sub.Messages) > 1 {
		app.hubBroadcastMessageFinishLocked(subId, sub.Revision, 1, sub.Messages[1])
	}
	app.playgroundFlushSubagentLocked(subId)
	app.hubBroadcastTasksLocked(parentThreadId)
	app.playgroundSubagentNotifyWaitersLocked(parentThreadId)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) runSubagentWorkspaceTurn(
	parentThreadId string,
	subId string,
	ws agentloop.AgentWorkspaceRef,
	modelId string,
	mode string,
	prompt string,
) {
	job, found := ctrl.JobRetrieve(ws.JobId)
	if !found || job == nil || job.Status.State != orcapi.JobStateRunning {
		app.finishSubagentWithError(parentThreadId, subId, modelId, "Attached workbench job is no longer running.")
		return
	}

	app.mu.Lock()
	sub := app.Subagents[subId]
	if sub == nil {
		app.mu.Unlock()
		return
	}
	model, _ := app.modelByName(modelId)
	contextWindow := 0
	if model.ContextWindow != nil && *model.ContextWindow > 0 {
		contextWindow = *model.ContextWindow
	}
	internetState := playgroundWorkbenchInternetDisabled
	if wb, hasWb := app.workbenchByIdLocked(sub.WorkbenchId); hasWb {
		internetState = playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess)
	}
	startedAt := sub.StartedAt
	if startedAt == 0 {
		startedAt = time.Now().UnixMilli()
	}
	persisted := playgroundThreadPersisted(*sub)
	var agentThread agentloop.AgentPersistedThread
	if raw, err := json.Marshal(persisted); err == nil {
		_ = json.Unmarshal(raw, &agentThread)
	}
	app.mu.Unlock()

	agentToken := inferenceAgentLeaseUpsert(subId, job.Id, app.Owner, agentloop.AgentRunStateRunning, 1, nil)

	muxClient, err := playgroundOpenAgentMux(job.Id, subId)
	if err != nil {
		app.finishSubagentWithError(parentThreadId, subId, modelId, "Failed to connect to job agent daemon: "+err.Error())
		return
	}

	app.mu.Lock()
	if app.agentMuxClients == nil {
		app.agentMuxClients = map[string]*playgroundAgentMuxClient{}
	}
	if prev, ok := app.agentMuxClients[subId]; ok {
		prev.close()
	}
	app.agentMuxClients[subId] = muxClient
	app.mu.Unlock()

	modelProvider := playgroundModelProvider(model)
	sysPrompt := agentloop.AgentBuildSystemPrompt(agentloop.AgentPromptOptions{
		ModelTitle:     model.Title,
		ModelProvider:  modelProvider,
		InternetDenied: internetState == playgroundInternetDenied,
		IsSubagent:     true,
		SubagentMode:   mode,
	})
	agentReq := agentloop.AgentChatRequest{
		Model: modelId,
		Messages: []agentloop.AgentChatMessage{
			{Role: "system", Content: agentloop.AgentTextContent(sysPrompt)},
			{Role: "user", Content: agentloop.AgentTextContent(prompt)},
		},
	}

	startPayload := &agentloop.AgentStartTurnPayload{
		ThreadId:       subId,
		ParentThreadId: parentThreadId,
		SubagentMode:   mode,
		JobId:          job.Id,
		AgentToken:     agentToken,
		AssistantIndex: 1,
		Revision:       1,
		ModelTitle:     model.Title,
		ModelProvider:  modelProvider,
		ContextWindow:  contextWindow,
		InternetAccess: internetState,
		Request:        agentReq,
		Thread:         agentThread,
		StartedAt:      startedAt,
		MaxIterations:  agentloop.AgentDefaultMaxIterationsTier2,
	}

	if err := muxClient.send(agentloop.AgentMuxMessage{
		Op:        agentloop.AgentMuxOpStartTurn,
		ThreadId:  subId,
		StartTurn: startPayload,
	}); err != nil {
		muxClient.close()
		app.finishSubagentWithError(parentThreadId, subId, modelId, "Failed to start sub-agent turn: "+err.Error())
		return
	}

	if !app.consumeAgentMuxLoop(subId, muxClient) {
		app.finishSubagentWithError(parentThreadId, subId, modelId, "Sub-agent connection closed unexpectedly.")
	}
}

func (app *InferencePlaygroundApp) finishSubagentWithError(parentThreadId string, subId string, modelId string, message string) {
	app.mu.Lock()
	now := time.Now().UnixMilli()
	sub := app.Subagents[subId]
	if sub == nil {
		app.mu.Unlock()
		return
	}
	if sub.SubagentStatus == "stopped" {
		app.setThreadLoading(subId, false)
		app.hubBroadcastTasksLocked(parentThreadId)
		app.playgroundSubagentNotifyWaitersLocked(parentThreadId)
		app.mu.Unlock()
		return
	}
	sub.SubagentStatus = "failed"
	sub.FinishedAt = now
	sub.RunState = agentloop.AgentRunStateIdle
	sub.PendingApproval = nil
	sub.Revision++
	if len(sub.Messages) > 1 {
		app.updateThreadAssistant(subId, 1, message, "", "", false, modelId, sub.StartedAt, now, now, 0, 0)
		app.hubBroadcastMessageFinishLocked(subId, sub.Revision, 1, sub.Messages[1])
	}
	app.setThreadLoading(subId, false)
	app.playgroundFlushSubagentLocked(subId)
	app.hubBroadcastTasksLocked(parentThreadId)
	app.playgroundSubagentNotifyWaitersLocked(parentThreadId)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) playgroundStopSubagent(subId string) {
	app.mu.Lock()
	sub := app.Subagents[subId]
	if sub == nil {
		app.mu.Unlock()
		return
	}
	parentId := sub.ParentThreadId
	sub.SubagentStatus = "stopped"
	sub.FinishedAt = time.Now().UnixMilli()
	sub.RunState = agentloop.AgentRunStateInterrupted
	sub.PendingApproval = nil
	sub.Dirty = true
	cancel, hasCancel := app.chatCancels[subId]
	muxClient := app.agentMuxClients[subId]
	app.mu.Unlock()

	if hasCancel && cancel != nil {
		cancel()
	}
	if muxClient != nil {
		_ = muxClient.send(agentloop.AgentMuxMessage{
			Op:       agentloop.AgentMuxOpStopTurn,
			ThreadId: subId,
		})
	}
	app.resolveInternetPermission(subId, false)
	app.workspaceProposalPendingMu.Lock()
	if ch, ok := app.workspaceProposalPending[subId]; ok {
		delete(app.workspaceProposalPending, subId)
		select {
		case ch <- agentloop.AgentApprovalDecision{Approved: false, Error: "interrupted"}:
		default:
		}
	}
	app.workspaceProposalPendingMu.Unlock()

	app.mu.Lock()
	app.setThreadLoading(subId, false)
	app.hubBroadcastApprovalLocked(subId, nil)
	app.playgroundFlushSubagentLocked(subId)
	app.hubBroadcastTasksLocked(parentId)
	app.playgroundSubagentNotifyWaitersLocked(parentId)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) playgroundStopTask(parentThreadId string, kind string, taskId string) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	taskId = strings.TrimSpace(taskId)
	if taskId == "" {
		return
	}
	if kind == "subagent" {
		app.playgroundStopSubagent(taskId)
		return
	}
	if kind == "process" {
		go app.playgroundKillThreadProcess(parentThreadId, taskId)
	}
}

func (app *InferencePlaygroundApp) playgroundKillThreadProcess(parentThreadId string, processId string) {
	app.mu.Lock()
	ws, hasWs := app.threadHasAttachedJobLocked(parentThreadId)
	app.mu.Unlock()
	if !hasWs || strings.TrimSpace(ws.JobId) == "" {
		return
	}
	muxClient, err := playgroundOpenAgentMux(ws.JobId, parentThreadId)
	if err != nil {
		return
	}
	defer muxClient.close()

	if err := muxClient.send(agentloop.AgentMuxMessage{
		Op:        agentloop.AgentMuxOpKillProcess,
		ThreadId:  parentThreadId,
		ProcessId: processId,
	}); err != nil {
		return
	}
	reply, err := agentloop.AgentMuxReadMessage(muxClient.stdoutR)
	if err != nil || reply.Op != agentloop.AgentMuxOpProcessesReply {
		return
	}
	app.mu.Lock()
	if app.ThreadProcesses == nil {
		app.ThreadProcesses = map[string][]agentloop.AgentProcessInfo{}
	}
	app.ThreadProcesses[parentThreadId] = reply.Processes
	app.hubBroadcastTasksLocked(parentThreadId)
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) playgroundRefreshThreadProcesses(parentThreadId string) {
	app.mu.Lock()
	ws, hasWs := app.threadHasAttachedJobLocked(parentThreadId)
	app.mu.Unlock()
	if !hasWs || strings.TrimSpace(ws.JobId) == "" {
		return
	}
	job, found := ctrl.JobRetrieveActive(ws.JobId)
	if !found || job == nil || job.Status.State != orcapi.JobStateRunning {
		return
	}
	muxClient, err := playgroundOpenAgentMux(ws.JobId, parentThreadId)
	if err != nil {
		return
	}
	defer muxClient.close()

	if err := muxClient.send(agentloop.AgentMuxMessage{
		Op:       agentloop.AgentMuxOpListProcesses,
		ThreadId: parentThreadId,
	}); err != nil {
		return
	}
	reply, err := agentloop.AgentMuxReadMessage(muxClient.stdoutR)
	if err != nil || reply.Op != agentloop.AgentMuxOpProcessesReply {
		return
	}
	app.mu.Lock()
	if app.ThreadProcesses == nil {
		app.ThreadProcesses = map[string][]agentloop.AgentProcessInfo{}
	}
	app.ThreadProcesses[parentThreadId] = reply.Processes
	app.hubBroadcastTasksLocked(parentThreadId)
	app.mu.Unlock()
}
