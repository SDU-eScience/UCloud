package inference

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	ctrl "ucloud.dk/pkg/controller"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundDoomLoopThreshold   = 3
	playgroundWebFetchMaxParallel = 3
	playgroundReadOnlyMaxParallel = 8
	playgroundToolOutputMaxTokens = 16 * 1024
)

type playgroundDoomLoopState struct {
	lastKey string
	streak  int
}

func playgroundDoomLoopRecord(d *playgroundDoomLoopState, calls []InferenceChatToolCall) bool {
	if len(calls) == 0 {
		d.lastKey = ""
		d.streak = 0
		return false
	}
	var b strings.Builder
	for i, c := range calls {
		if i > 0 {
			b.WriteByte('|')
		}
		b.WriteString(strings.TrimSpace(c.Function.Name))
		b.WriteByte(':')
		b.WriteString(strings.TrimSpace(c.Function.Arguments))
	}
	key := b.String()
	if key == d.lastKey {
		d.streak++
	} else {
		d.lastKey = key
		d.streak = 1
	}
	return d.streak >= playgroundDoomLoopThreshold
}

func playgroundIsParallelSafeTool(name string) bool {
	switch strings.TrimSpace(name) {
	case playgroundToolNameRead, playgroundToolNameGlob, playgroundToolNameGrep, playgroundToolNameWebFetch:
		return true
	default:
		return false
	}
}

func (app *InferencePlaygroundApp) playgroundWaitForJobReady(ctx context.Context, threadId string, assistantIndex int, modelId string, startedAt int64, jobId string) (*orcapi.Job, string) {
	job, errMsg := playgroundValidateWorkspaceJob(app.Owner, jobId)
	if errMsg != "" || job == nil {
		return nil, errMsg
	}
	if job.Status.State == orcapi.JobStateRunning {
		return job, ""
	}
	if job.Status.State.IsFinal() {
		return nil, playgroundJobLastStatusMessage(job)
	}

	app.appendThreadAssistantPart(threadId, assistantIndex, playgroundChatMessagePart{
		Kind: "tool", Summary: playgroundWorkbenchStartTool, Body: "Waiting for workbench job to start...", ToolName: playgroundWorkbenchStartTool, Status: "running",
	}, modelId, startedAt)

	deadline := time.Now().Add(playgroundWorkspaceStartWait)
	ticker := time.NewTicker(playgroundWorkspacePollTick)
	defer ticker.Stop()
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return nil, "cancelled"
		case <-ticker.C:
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok || job == nil {
			return nil, "workbench job disappeared"
		}
		if job.Status.State == orcapi.JobStateRunning {
			app.appendThreadAssistantPart(threadId, assistantIndex, playgroundChatMessagePart{
				Kind: "tool", Summary: playgroundWorkbenchStartTool, Body: "Workbench job is running.", ToolName: playgroundWorkbenchStartTool, Status: "completed",
			}, modelId, startedAt)
			return job, ""
		}
		if job.Status.State.IsFinal() {
			msg := playgroundJobLastStatusMessage(job)
			if msg == "" {
				msg = fmt.Sprintf("Workbench job ended in state %s", job.Status.State)
			}
			app.appendThreadAssistantPart(threadId, assistantIndex, playgroundChatMessagePart{
				Kind: "tool", Summary: playgroundWorkbenchStartTool, Body: msg, ToolName: playgroundWorkbenchStartTool, Status: "error",
			}, modelId, startedAt)
			return nil, msg
		}
	}
	return nil, "timed out waiting for workbench job to start"
}

func (app *InferencePlaygroundApp) runAgentLoop(ctx context.Context, turn *playgroundTurn, baseReq InferenceChatRequest, history *playgroundTurnHistory, attachments []playgroundChatAttachment) {
	threadId := turn.ThreadId
	assistantIdx := turn.AssistantIndex
	modelId := baseReq.Model
	startedAt := turn.StartedAt

	var totalUsage InferencePlaygroundTokenUsage
	var lastUsage InferencePlaygroundTokenUsage
	var firstTokenAt int64
	var fullContent strings.Builder
	var fullReasoning strings.Builder
	var completedContext *playgroundModelContext
	var promptCache playgroundPromptCacheStatus

	finishTurn := func(errText string) {
		finishedAt := time.Now().UnixMilli()
		var genMs int64
		if firstTokenAt > 0 && finishedAt >= firstTokenAt {
			genMs = finishedAt - firstTokenAt
		}
		finalContent := fullContent.String()
		if errText != "" && strings.TrimSpace(finalContent) == "" {
			finalContent = errText
		}
		app.finishThreadAssistant(threadId, assistantIdx, finalContent, fullReasoning.String(), modelId, startedAt, firstTokenAt, finishedAt, totalUsage.Output, genMs, &promptCache)
		app.mu.Lock()
		if errText != "" && strings.TrimSpace(fullContent.String()) != "" {
			app.hubBroadcastNoticeLocked(threadId, 1, errText)
		}
		if thread, ok := app.threadByIdLocked(threadId); ok {
			if history != nil && completedContext != nil && errText == "" && ctx.Err() == nil &&
				len(thread.Messages) == assistantIdx+1 && len(thread.Compactions) == history.CompactionCount {
				thread.ModelContext = completedContext
			}
			if ctx.Err() != nil {
				thread.RunState = playgroundRunStateInterrupted
			} else {
				thread.RunState = playgroundRunStateIdle
			}
			thread.Dirty = true
			app.hubBroadcastThreadSummaryLocked(threadId)
		}
		if errText == "" && ctx.Err() == nil {
			app.playgroundStartBackgroundCompactionLocked(threadId, modelId)
		}
		app.mu.Unlock()
	}

	req := baseReq
	req.Stream = true
	req.StreamOptions = util.OptValue(InferenceChatStreamOptions{IncludeUsage: true})

	seenNested := map[string]bool{}
	var doom playgroundDoomLoopState
	compactionsThisTurn := 0
	overflowRetried := false
	contextWindow := app.playgroundModelContextWindow(modelId)
	completionReserve := req.MaxCompletionTokens.GetOrDefault(playgroundDefaultCompletionTokens)
	compactionThreshold := playgroundCompactionThreshold(contextWindow, completionReserve)
	var initScript playgroundTurnInitScript

	checkWorkspace := func(wait bool) *playgroundWorkspaceContext {
		wsCtx, job := app.buildWorkspaceContext(threadId, &initScript)
		if job == nil {
			return nil
		}
		if job.Status.State != orcapi.JobStateRunning {
			if !wait {
				return nil
			}
			startedJob, errMsg := app.playgroundWaitForJobReady(ctx, threadId, assistantIdx, modelId, startedAt, job.Id)
			if errMsg != "" || startedJob == nil {
				return nil
			}
			wsCtx, job = app.buildWorkspaceContext(threadId, &initScript)
		}
		if wsCtx == nil || job == nil || job.Status.State != orcapi.JobStateRunning {
			return nil
		}
		if len(attachments) > 0 {
			app.playgroundCopyAttachmentsToWorkspaceJob(job, wsCtx.FolderPath, threadId, attachments)
			attachments = nil
		}
		return wsCtx
	}

	wsCtx := checkWorkspace(true)
	environment, customizationFolder := app.playgroundTurnEnvironment(threadId, wsCtx, &initScript, nil)
	promptOpts := app.playgroundSystemPromptOptions(threadId, modelId)
	req.Tools = app.playgroundToolCatalog(promptOpts)
	req.ToolChoice = nil
	if len(req.Tools) > 0 {
		req.ToolChoice = "auto"
	}
	for _, tool := range req.Tools {
		promptOpts.AvailableTools = append(promptOpts.AvailableTools, tool.Function.Name)
	}
	customizations := playgroundResolveInstructionsAndSkills(app.Owner, customizationFolder, "")
	hasSkills := len(customizations.Skills) > 0
	hasInstructions := len(customizations.Instructions) > 0
	customizationSection := playgroundCustomizationSection(customizations, promptOpts.DisableTools)
	system := playgroundBuildSystemPrompt(promptOpts)
	model, _ := InferenceCatalogModelByName(modelId)
	fingerprint := playgroundPrefixFingerprint(req, system, model)
	workspaceScope := playgroundModelWorkspaceScope(environment)
	mountedFolders := playgroundModelMountedFolders(environment)
	saved := playgroundReusableModelContext(history, assistantIdx, fingerprint, workspaceScope, mountedFolders)
	promptCache.ResetReasons = playgroundPromptCacheResetReasons(history, fingerprint, workspaceScope, mountedFolders, assistantIdx)
	var previousCacheUsage *playgroundPromptCacheUsage
	if saved != nil && saved.MessageCount == assistantIdx-1 && len(promptCache.ResetReasons) == 0 {
		if previous := history.PreviousMessage.PromptCache; previous != nil && previous.PrefixFingerprint == fingerprint {
			previousCacheUsage = previous.Usage
		}
	}
	prefix, input := app.playgroundModelTurnInput(req, turn, history, model, saved)
	req.Messages = make([]InferenceChatMessage, 0, 1+len(prefix)+len(input))
	req.Messages = append(req.Messages, InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(system)})
	req.Messages = append(req.Messages, prefix...)
	toolTokens := 0
	if len(req.Tools) > 0 {
		encoded, _ := json.Marshal(req.Tools)
		toolTokens = playgroundCompactionEstimateTextTokens(string(encoded))
	}
	dateSection := fmt.Sprintf("Current date is: %s\n", time.Now().Format("Mon January _2 2006"))
	var previousEnvironment []string
	var currentEnvironment []string
	environmentMessages := map[int]bool{}
	if saved != nil {
		previousEnvironment = saved.Environment
		for _, index := range saved.EnvironmentIndices {
			environmentMessages[index+1] = true
		}
	}
	appendEnvironment := func(full bool) {
		var changed []string
		for i, section := range currentEnvironment {
			if full || i >= len(previousEnvironment) || section != previousEnvironment[i] {
				changed = append(changed, section)
			}
		}
		if len(changed) > 0 {
			environmentMessages[len(req.Messages)] = true
			req.Messages = append(req.Messages, InferenceChatMessage{
				Role:    "user",
				Content: inferenceChatTextContent("[Current environment]\n\n" + strings.TrimSpace(strings.Join(changed, "\n"))),
			})
		}
		previousEnvironment = currentEnvironment
	}

	if wsCtx != nil && len(turn.PreloadedSkills) > 0 {
		for i := range turn.PreloadedSkills {
			if turn.PreloadedSkills[i].Scope != "workbench" {
				if stagedDir, err := app.playgroundStageSkillOnPod(ctx, wsCtx.JobId, turn.PreloadedSkills[i]); err == nil && stagedDir != "" {
					turn.PreloadedSkills[i].BaseDir = stagedDir
				}
			}
		}
	}

	runIntraTurnCompaction := func(trigger string) bool {
		if compactionsThisTurn >= playgroundCompactionMaxPerTurn {
			return false
		}
		messages := make([]InferenceChatMessage, 0, len(req.Messages)-len(environmentMessages))
		for i, message := range req.Messages {
			if !environmentMessages[i] {
				messages = append(messages, message)
			}
		}
		startIdx := 0
		if len(messages) > 0 && messages[0].Role == "system" {
			startIdx = 1
		}
		prevSummary, bodyStart := playgroundCompactionExtractPreviousSummary(messages, startIdx)
		keepRecent := playgroundCompactionKeepRecentTokens(contextWindow)
		if trigger == "overflow" {
			keepRecent = keepRecent / 2
		}
		cutIdx := playgroundCompactionFindCutIndex(messages, bodyStart, keepRecent)
		if cutIdx <= bodyStart {
			return false
		}
		tokensBefore := int64(playgroundCompactionEstimateMessageTokens(req.Messages))
		app.mu.Lock()
		app.playgroundSetCompactingLocked(threadId, true, "Compacting conversation context...")
		app.mu.Unlock()
		summary, usage, err := app.playgroundRunCompactionLLM(ctx, modelId, contextWindow, prevSummary, messages[bodyStart:cutIdx], "")
		app.mu.Lock()
		app.playgroundSetCompactingLocked(threadId, false, "")
		app.mu.Unlock()
		if err != nil {
			return false
		}
		nextRole := ""
		if cutIdx < len(messages) {
			nextRole = messages[cutIdx].Role
		}
		cont := playgroundCompactionContinuationMessages(summary, nextRole)
		nextMsgs := make([]InferenceChatMessage, 0, startIdx+len(cont)+len(messages)-cutIdx)
		nextMsgs = append(nextMsgs, messages[:startIdx]...)
		nextMsgs = append(nextMsgs, cont...)
		nextMsgs = append(nextMsgs, messages[cutIdx:]...)
		req.Messages = nextMsgs
		clear(environmentMessages)
		appendEnvironment(true)
		compactionsThisTurn++
		previousCacheUsage = nil
		if !slices.Contains(promptCache.ResetReasons, "compaction") {
			promptCache.ResetReasons = append(promptCache.ResetReasons, "compaction")
		}

		tokensAfter := int64(playgroundCompactionEstimateMessageTokens(req.Messages))
		rec := playgroundCompactionRecord{
			Summary:      summary,
			Trigger:      trigger,
			CreatedAt:    playgroundFormatTime(time.Now().UnixMilli()),
			TokensBefore: tokensBefore,
			TokensAfter:  tokensAfter,
		}
		app.mu.Lock()
		if t, ok := app.threadByIdLocked(threadId); ok {
			app.addUsageToThreadLocked(t, usage)
		}
		app.mu.Unlock()
		app.appendThreadAssistantPart(threadId, assistantIdx, playgroundCompactionSummaryPart(rec), modelId, startedAt)
		return true
	}

	turnCtx := context.WithValue(ctx, playgroundTurnKey{}, turn)
	firstRequest := true
	waitForWorkspace := false

	for {
		if ctx.Err() != nil {
			finishTurn("")
			return
		}

		if !firstRequest {
			wsCtx = checkWorkspace(waitForWorkspace)
			waitForWorkspace = false
			var folder string
			environment, folder = app.playgroundTurnEnvironment(threadId, wsCtx, &initScript, environment.WorkbenchStatus)
			scope := playgroundModelWorkspaceScope(environment)
			if workspaceScope != "" && scope != workspaceScope {
				finishTurn("Error: the attached workbench changed during the turn")
				return
			}
			workspaceScope = scope
			folders := playgroundModelMountedFolders(environment)
			if playgroundModelContextLostMount(mountedFolders, folders) {
				finishTurn("Error: a mounted folder became unavailable during the turn")
				return
			}
			mountedFolders = folders
			if folder != customizationFolder {
				customizationFolder = folder
				current := playgroundResolveInstructionsAndSkills(app.Owner, customizationFolder, "")
				hasSkills = len(current.Skills) > 0
				hasInstructions = len(current.Instructions) > 0
				customizationSection = playgroundCustomizationSection(current, promptOpts.DisableTools)
			}
		}
		available := map[string]bool{}
		for _, name := range promptOpts.AvailableTools {
			if playgroundToolAvailable(name, environment, hasSkills) {
				available[name] = true
				environment.AvailableTools = append(environment.AvailableTools, name)
			}
		}
		currentEnvironment = nil
		if len(req.Tools) > 0 {
			currentEnvironment = []string{dateSection}
			currentEnvironment = append(currentEnvironment, playgroundPromptEnvironmentSections(environment)...)
			currentEnvironment = append(currentEnvironment, customizationSection)
		} else if hasInstructions || len(previousEnvironment) > 0 {
			currentEnvironment = []string{customizationSection}
		}
		appendEnvironment(false)
		if firstRequest {
			req.Messages = append(req.Messages, input...)
			firstRequest = false
		}
		if compactionThreshold > 0 && playgroundCompactionEstimateMessageTokens(req.Messages)+toolTokens >= compactionThreshold {
			runIntraTurnCompaction("auto")
		}

		var streamStatus inferenceChatStreamStatus
		chunks, httpErr := inferenceChatStreaming(inferenceAuditSource(turnCtx, "playground"), app.walletOwner(), app.tokenUsername(), req, &streamStatus)
		if httpErr != nil {
			finishTurn("Error: " + httpErr.Why)
			return
		}
		promptCache.PrefixFingerprint = fingerprint

		pub := playgroundStartStreamingPublisher(app, threadId, assistantIdx, modelId, startedAt)
		var iterContent strings.Builder
		var iterReasoning strings.Builder
		var iterUsage InferenceChatUsage
		var toolCalls []*playgroundStreamingToolCall
		finishReason := ""

		for chunk := range chunks {
			if chunk.Usage.TotalTokens > 0 || chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0 {
				iterUsage = chunk.Usage
				pub.setOutputTokens(totalUsage.Output + int64(iterUsage.CompletionTokens))
			}
			if len(chunk.Choices) == 0 {
				continue
			}
			choice := chunk.Choices[0]
			if choice.FinishReason != "" {
				finishReason = choice.FinishReason
			}
			delta := choice.Delta
			if delta.Reasoning != "" {
				if firstTokenAt == 0 {
					firstTokenAt = time.Now().UnixMilli()
				}
				iterReasoning.WriteString(delta.Reasoning)
				fullReasoning.WriteString(delta.Reasoning)
				pub.addReasoning(delta.Reasoning)
			}
			if delta.Content != "" {
				if firstTokenAt == 0 {
					firstTokenAt = time.Now().UnixMilli()
				}
				iterContent.WriteString(delta.Content)
				fullContent.WriteString(delta.Content)
				pub.addContent(delta.Content)
			}
			for _, tc := range delta.ToolCalls {
				idx := tc.Index
				if idx < 0 {
					idx = 0
				}
				for len(toolCalls) <= idx {
					toolCalls = append(toolCalls, &playgroundStreamingToolCall{})
				}
				entry := toolCalls[idx]
				if tc.Id != "" {
					entry.Id = tc.Id
				}
				if tc.Type != "" {
					entry.Type = tc.Type
				}
				if tc.Function.Name != "" {
					entry.Name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					entry.Arguments.WriteString(tc.Function.Arguments)
				}
			}
		}
		pub.stop()
		if streamStatus.Error == nil {
			playgroundRecordPromptCacheUsage(&promptCache, previousCacheUsage, iterUsage)
			previousCacheUsage = promptCache.Usage
		} else {
			promptCache.Usage = nil
			previousCacheUsage = nil
		}

		app.mu.Lock()
		if t, ok := app.threadByIdLocked(threadId); ok {
			app.addUsageToThreadLocked(t, iterUsage)
			totalUsage = t.Usage
			lastUsage = t.LastQuery
			app.hubBroadcastUsageLocked(threadId, totalUsage, lastUsage)
		}
		app.mu.Unlock()

		if ctx.Err() != nil {
			finishTurn("")
			return
		}
		if streamError := streamStatus.Error; streamError != nil {
			if ctx.Err() == nil && !overflowRetried && iterContent.Len() == 0 && iterReasoning.Len() == 0 && len(toolCalls) == 0 &&
				(streamError.StatusCode == http.StatusRequestEntityTooLarge || inferenceChatIsContextOverflow(streamError.Why)) && runIntraTurnCompaction("overflow") {
				overflowRetried = true
				continue
			}
			finishTurn("Error: " + streamError.Why)
			return
		}
		overflowRetried = false

		var completedCalls []InferenceChatToolCall
		for i, tc := range toolCalls {
			if tc == nil || strings.TrimSpace(tc.Name) == "" {
				continue
			}
			id := tc.Id
			if id == "" {
				id = fmt.Sprintf("call_%d", i+1)
			}
			callType := tc.Type
			if callType == "" {
				callType = "function"
			}
			completedCalls = append(completedCalls, InferenceChatToolCall{
				Id:   id,
				Type: callType,
				Function: InferenceChatToolCallFunction{
					Name:      tc.Name,
					Arguments: tc.Arguments.String(),
				},
			})
		}

		if len(completedCalls) == 0 {
			if history != nil && fingerprint != "" && (streamStatus.Done || finishReason == "stop" || finishReason == "length") {
				finalMessage := InferenceChatMessage{Role: "assistant", Content: inferenceChatTextContent(iterContent.String())}
				if iterReasoning.Len() > 0 {
					finalMessage.Reasoning = inferenceChatTextContent(iterReasoning.String())
				}
				messages := append(req.Messages[1:], finalMessage)
				indices := make([]int, 0, len(environmentMessages))
				for index := range environmentMessages {
					indices = append(indices, index-1)
				}
				slices.Sort(indices)
				candidate := &playgroundModelContext{
					PrefixFingerprint:  fingerprint,
					WorkspaceScope:     workspaceScope,
					MountedFolders:     mountedFolders,
					MessageCount:       assistantIdx + 1,
					CompactionCount:    history.CompactionCount,
					Messages:           messages,
					Environment:        currentEnvironment,
					EnvironmentIndices: indices,
				}
				if len(playgroundEncodeModelContext(candidate)) > 0 {
					completedContext = candidate
				}
			}
			finishTurn("")
			return
		}

		switch finishReason {
		case "tool_calls", "function_call", "stop":
		case "":
			if !streamStatus.Done {
				finishTurn("Error: inference stream ended before returning a complete tool call")
				return
			}
		default:
			finishTurn("Error: inference stopped before completing its tool calls")
			return
		}

		if playgroundDoomLoopRecord(&doom, completedCalls) {
			app.mu.Lock()
			app.hubBroadcastNoticeLocked(threadId, 1, "Stopped repeated identical tool call loop.")
			app.mu.Unlock()
			finishTurn("")
			return
		}

		assistantMsg := InferenceChatMessage{
			Role:      "assistant",
			Content:   inferenceChatTextContent(iterContent.String()),
			ToolCalls: completedCalls,
		}
		if iterReasoning.Len() > 0 {
			assistantMsg.Reasoning = inferenceChatTextContent(iterReasoning.String())
		}
		req.Messages = append(req.Messages, assistantMsg)

		resultTokens := playgroundToolOutputMaxTokens
		if usable := playgroundCompactionUsableWindow(contextWindow, completionReserve); usable > 0 {
			remaining := usable - playgroundCompactionEstimateMessageTokens(req.Messages) - toolTokens
			resultTokens = min(resultTokens, max(512, remaining/len(completedCalls)))
		}
		batchCtx := context.WithValue(turnCtx, playgroundToolOutputBudgetKey{}, resultTokens)
		results := app.playgroundExecuteToolBatch(batchCtx, turn, environment, completedCalls, seenNested, available)

		var nestedMsgs []string
		for i, res := range results {
			req.Messages = append(req.Messages, playgroundToolModelMessage(completedCalls[i], res.Message, resultTokens))
			for _, p := range res.Parts {
				app.appendThreadAssistantPart(threadId, assistantIdx, p, modelId, startedAt)
			}
			for _, n := range res.NestedInstructions {
				nestedMsgs = append(nestedMsgs, fmt.Sprintf("Instructions from %s:\n%s", n.Label, n.Content))
			}
			if res.HandoffToWorkspace {
				waitForWorkspace = true
			}
		}
		if len(nestedMsgs) > 0 {
			req.Messages = append(req.Messages, InferenceChatMessage{
				Role:    "user",
				Content: inferenceChatTextContent("[Directory instructions loaded]\n\n" + strings.Join(nestedMsgs, "\n\n")),
			})
		}
	}
}

func (app *InferencePlaygroundApp) playgroundExecuteToolBatch(
	ctx context.Context,
	turn *playgroundTurn,
	environment playgroundPromptEnvironment,
	calls []InferenceChatToolCall,
	seenNested map[string]bool,
	available map[string]bool,
) []playgroundToolResult {
	results := make([]playgroundToolResult, len(calls))
	allParallel := len(calls) > 1
	for _, c := range calls {
		if !available[strings.TrimSpace(c.Function.Name)] || !playgroundIsParallelSafeTool(c.Function.Name) {
			allParallel = false
			break
		}
	}

	execute := func(call InferenceChatToolCall, seen map[string]bool) playgroundToolResult {
		name := strings.TrimSpace(call.Function.Name)
		if !available[name] {
			return playgroundToolFail(call.Id, "tool is unavailable in the current environment")
		}
		var arguments map[string]json.RawMessage
		if playgroundToolDecodeArgs(call, &arguments) != "" || arguments == nil {
			return playgroundToolFail(call.Id, "tool arguments must be a complete JSON object")
		}
		wsCtx, errMsg := app.playgroundToolDispatchWorkspace(turn.ThreadId, name, environment)
		if errMsg != "" {
			return playgroundToolFail(call.Id, errMsg)
		}
		return app.playgroundExecuteTool(ctx, turn, wsCtx, call, seen)
	}
	runOne := func(idx int, call InferenceChatToolCall) {
		app.appendThreadAssistantPart(turn.ThreadId, turn.AssistantIndex, playgroundToolChatPart(call, "running", ""), turn.ChatModel, turn.StartedAt)
		res := execute(call, seenNested)
		app.appendThreadAssistantPart(turn.ThreadId, turn.AssistantIndex, playgroundToolChatPart(call, playgroundToolStatus(res), playgroundToolPartBody(call, res)), turn.ChatModel, turn.StartedAt)
		results[idx] = res
	}

	if !allParallel {
		for i, call := range calls {
			if ctx.Err() != nil {
				results[i] = playgroundToolFail(call.Id, "cancelled")
				continue
			}
			runOne(i, call)
		}
		return results
	}

	semCap := playgroundReadOnlyMaxParallel
	for _, c := range calls {
		if c.Function.Name == playgroundToolNameWebFetch {
			semCap = playgroundWebFetchMaxParallel
			break
		}
	}
	sem := make(chan struct{}, semCap)
	var mu sync.Mutex
	var wg sync.WaitGroup
	for i, call := range calls {
		wg.Add(1)
		go func(idx int, c InferenceChatToolCall) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			app.appendThreadAssistantPart(turn.ThreadId, turn.AssistantIndex, playgroundToolChatPart(c, "running", ""), turn.ChatModel, turn.StartedAt)
			localSeen := map[string]bool{}
			mu.Lock()
			for k := range seenNested {
				localSeen[k] = true
			}
			mu.Unlock()
			res := execute(c, localSeen)
			mu.Lock()
			for k := range localSeen {
				seenNested[k] = true
			}
			mu.Unlock()
			app.appendThreadAssistantPart(turn.ThreadId, turn.AssistantIndex, playgroundToolChatPart(c, playgroundToolStatus(res), playgroundToolPartBody(c, res)), turn.ChatModel, turn.StartedAt)
			results[idx] = res
		}(i, call)
	}
	wg.Wait()
	return results
}

func playgroundStartStreamingPublisher(app *InferencePlaygroundApp, threadId string, assistantIdx int, modelId string, startedAt int64) *playgroundStreamingPublisher {
	p := &playgroundStreamingPublisher{
		app:            app,
		threadId:       threadId,
		assistantIndex: assistantIdx,
		modelId:        modelId,
		startedAt:      startedAt,
		quit:           make(chan struct{}),
		done:           make(chan struct{}),
	}
	go func() {
		defer close(p.done)
		ticker := time.NewTicker(playgroundStreamingPublishInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				p.flush(false)
			case <-p.quit:
				p.flush(true)
				return
			}
		}
	}()
	return p
}

func (p *playgroundStreamingPublisher) addContent(delta string) {
	p.mu.Lock()
	p.pendingContent.WriteString(delta)
	p.dirty = true
	p.mu.Unlock()
}

func (p *playgroundStreamingPublisher) addReasoning(delta string) {
	p.mu.Lock()
	p.pendingReasoning.WriteString(delta)
	p.dirty = true
	p.mu.Unlock()
}

func (p *playgroundStreamingPublisher) setOutputTokens(tokens int64) {
	p.mu.Lock()
	p.outputTokens = tokens
	p.mu.Unlock()
}

func (p *playgroundStreamingPublisher) flush(final bool) {
	p.mu.Lock()
	if !p.dirty && !final {
		p.mu.Unlock()
		return
	}
	cDelta := p.pendingContent.String()
	rDelta := p.pendingReasoning.String()
	p.pendingContent.Reset()
	p.pendingReasoning.Reset()
	tokens := p.outputTokens
	p.dirty = false
	p.mu.Unlock()

	if rDelta != "" {
		p.app.applyStreamingDelta(p.threadId, p.assistantIndex, true, rDelta, tokens, p.modelId, p.startedAt)
	}
	if cDelta != "" {
		p.app.applyStreamingDelta(p.threadId, p.assistantIndex, false, cDelta, tokens, p.modelId, p.startedAt)
	}
	if final {
		p.app.sealRunningStreamingParts(p.threadId, p.assistantIndex)
	}
}

func (p *playgroundStreamingPublisher) stop() {
	close(p.quit)
	<-p.done
}
