package inference

import (
	"context"
	"errors"
	"fmt"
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
	playgroundKeepRecentToolCount = 6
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

func (app *InferencePlaygroundApp) runAgentLoop(ctx context.Context, turn *playgroundTurn, baseReq InferenceChatRequest, attachments []playgroundChatAttachment) {
	threadId := turn.ThreadId
	assistantIdx := turn.AssistantIndex
	modelId := baseReq.Model
	startedAt := turn.StartedAt

	var totalUsage InferencePlaygroundTokenUsage
	var lastUsage InferencePlaygroundTokenUsage
	var firstTokenAt int64
	var fullContent strings.Builder
	var fullReasoning strings.Builder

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
		app.finishThreadAssistant(threadId, assistantIdx, finalContent, fullReasoning.String(), modelId, startedAt, firstTokenAt, finishedAt, totalUsage.Output, genMs)
		app.mu.Lock()
		if thread, ok := app.threadByIdLocked(threadId); ok {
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
	contextWindow := app.playgroundModelContextWindow(modelId)
	compactionThreshold := playgroundCompactionThreshold(contextWindow, playgroundCompactionMaxOutputTokens)

	checkWorkspace := func() (*playgroundWorkspaceContext, *orcapi.Job) {
		wsCtx, job := app.buildWorkspaceContext(threadId)
		if wsCtx == nil || job == nil {
			return nil, nil
		}
		if job.Status.State != orcapi.JobStateRunning {
			startedJob, errMsg := app.playgroundWaitForJobReady(ctx, threadId, assistantIdx, modelId, startedAt, job.Id)
			if errMsg != "" || startedJob == nil {
				return nil, nil
			}
			wsCtx, job = app.buildWorkspaceContext(threadId)
		}
		if wsCtx != nil && job != nil && len(attachments) > 0 {
			app.playgroundCopyAttachmentsToWorkspaceJob(job, wsCtx.FolderPath, threadId, attachments)
			attachments = nil
		}
		return wsCtx, job
	}

	wsCtx, _ := checkWorkspace()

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
		startIdx := 0
		if len(req.Messages) > 0 && req.Messages[0].Role == "system" {
			startIdx = 1
		}
		prevSummary, bodyStart := playgroundCompactionExtractPreviousSummary(req.Messages, startIdx)
		keepRecent := playgroundCompactionKeepRecentTokens(contextWindow)
		if trigger == "overflow" {
			keepRecent = keepRecent / 2
		}
		cutIdx := playgroundCompactionFindCutIndex(req.Messages, bodyStart, keepRecent)
		if cutIdx <= bodyStart {
			return false
		}
		tokensBefore := int64(playgroundCompactionEstimateMessageTokens(req.Messages))
		app.mu.Lock()
		app.playgroundSetCompactingLocked(threadId, true, "Compacting conversation context...")
		app.mu.Unlock()
		summary, usage, err := app.playgroundRunCompactionLLM(ctx, modelId, contextWindow, prevSummary, req.Messages[bodyStart:cutIdx], "")
		app.mu.Lock()
		app.playgroundSetCompactingLocked(threadId, false, "")
		app.mu.Unlock()
		if err != nil {
			return false
		}
		nextRole := ""
		if cutIdx < len(req.Messages) {
			nextRole = req.Messages[cutIdx].Role
		}
		cont := playgroundCompactionContinuationMessages(summary, nextRole)
		nextMsgs := make([]InferenceChatMessage, 0, startIdx+len(cont)+len(req.Messages)-cutIdx)
		nextMsgs = append(nextMsgs, req.Messages[:startIdx]...)
		nextMsgs = append(nextMsgs, cont...)
		nextMsgs = append(nextMsgs, req.Messages[cutIdx:]...)
		req.Messages = nextMsgs
		compactionsThisTurn++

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

	for {
		if ctx.Err() != nil {
			finishTurn("")
			return
		}

		if wsCtx != nil {
			if fresh, _ := app.buildWorkspaceContext(threadId); fresh != nil {
				wsCtx = fresh
			}
		}

		hasSkills := false
		if wsCtx != nil {
			hasSkills = len(wsCtx.Skills) > 0
		} else {
			app.mu.Lock()
			wbFolder := ""
			if t, ok := app.threadByIdLocked(threadId); ok {
				wbFolder = t.WorkspaceFolder
			}
			owner := app.Owner
			app.mu.Unlock()
			hasSkills = len(playgroundResolveInstructionsAndSkills(owner, wbFolder, "").Skills) > 0
		}

		tools := app.playgroundToolsForRun(threadId, wsCtx, hasSkills)
		if model, ok := app.modelByName(modelId); ok && model.ChatSettings.DisableTools {
			tools = nil
		}
		sysPrompt := app.buildSystemPromptForThread(threadId, modelId, wsCtx, tools)
		if len(req.Messages) > 0 && req.Messages[0].Role == "system" {
			req.Messages[0] = InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(sysPrompt)}
		} else {
			req.Messages = append([]InferenceChatMessage{{Role: "system", Content: inferenceChatTextContent(sysPrompt)}}, req.Messages...)
		}
		req.Tools = tools
		if len(tools) > 0 {
			req.ToolChoice = "auto"
		} else {
			req.ToolChoice = nil
		}

		playgroundPruneToolHistory(req.Messages, playgroundKeepRecentToolCount)
		if compactionThreshold > 0 && playgroundCompactionEstimateMessageTokens(req.Messages) >= compactionThreshold {
			runIntraTurnCompaction("auto")
		}

		chunks, httpErr := InferenceChatStreaming(inferenceAuditSource(turnCtx, "playground"), app.walletOwner(), app.tokenUsername(), req)
		if httpErr != nil {
			if playgroundCompactionIsOverflowError(errors.New(httpErr.Why)) && runIntraTurnCompaction("overflow") {
				continue
			}
			finishTurn("Error: " + httpErr.Why)
			return
		}

		pub := playgroundStartStreamingPublisher(app, threadId, assistantIdx, modelId, startedAt)
		var iterContent strings.Builder
		var iterReasoning strings.Builder
		var iterUsage InferenceChatUsage
		var toolCalls []*playgroundStreamingToolCall

		for chunk := range chunks {
			if chunk.Usage.TotalTokens > 0 || chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0 {
				iterUsage = chunk.Usage
				pub.setOutputTokens(totalUsage.Output + int64(iterUsage.CompletionTokens))
			}
			if len(chunk.Choices) == 0 {
				continue
			}
			delta := chunk.Choices[0].Delta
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

		app.mu.Lock()
		if t, ok := app.threadByIdLocked(threadId); ok {
			app.addUsageToThreadLocked(t, iterUsage)
			totalUsage = t.Usage
			lastUsage = t.LastQuery
			app.hubBroadcastUsageLocked(threadId, totalUsage, lastUsage)
		}
		app.mu.Unlock()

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
			finishTurn("")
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

		results := app.playgroundExecuteToolBatch(turnCtx, turn, wsCtx, completedCalls, seenNested)

		handoff := false
		var nestedMsgs []string
		for _, res := range results {
			req.Messages = append(req.Messages, res.Message)
			for _, p := range res.Parts {
				app.appendThreadAssistantPart(threadId, assistantIdx, p, modelId, startedAt)
			}
			for _, n := range res.NestedInstructions {
				nestedMsgs = append(nestedMsgs, fmt.Sprintf("Instructions from %s:\n%s", n.Label, n.Content))
			}
			if res.HandoffToWorkspace {
				handoff = true
			}
		}
		if len(nestedMsgs) > 0 {
			req.Messages = append(req.Messages, InferenceChatMessage{
				Role:    "user",
				Content: inferenceChatTextContent("[Directory instructions loaded]\n\n" + strings.Join(nestedMsgs, "\n\n")),
			})
		}
		if handoff {
			wsCtx, _ = checkWorkspace()
		}
	}
}

func (app *InferencePlaygroundApp) playgroundExecuteToolBatch(
	ctx context.Context,
	turn *playgroundTurn,
	wsCtx *playgroundWorkspaceContext,
	calls []InferenceChatToolCall,
	seenNested map[string]bool,
) []playgroundToolResult {
	results := make([]playgroundToolResult, len(calls))
	allParallel := len(calls) > 1
	for _, c := range calls {
		if !playgroundIsParallelSafeTool(c.Function.Name) {
			allParallel = false
			break
		}
	}

	runOne := func(idx int, call InferenceChatToolCall) {
		app.appendThreadAssistantPart(turn.ThreadId, turn.AssistantIndex, playgroundToolChatPart(call, "running", ""), turn.ChatModel, turn.StartedAt)
		res := app.playgroundExecuteTool(ctx, turn, wsCtx, call, seenNested)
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
			res := app.playgroundExecuteTool(ctx, turn, wsCtx, c, localSeen)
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
