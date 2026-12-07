package inference

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	apm "ucloud.dk/shared/pkg/accounting"
	"ucloud.dk/shared/pkg/ucx"
	"ucloud.dk/shared/pkg/util"
)

type playgroundPendingCompaction struct {
	threadId        string
	prevCutIndex    int
	cutMessageIndex int
	modelId         string
	tokensBefore    int64
	done            chan struct{}
	cancel          context.CancelFunc
	summary         string
	usage           InferenceChatUsage
	err             string
}

func playgroundLatestCompaction(compactions []agentloop.AgentCompactionRecord) *agentloop.AgentCompactionRecord {
	if len(compactions) == 0 {
		return nil
	}
	latest := &compactions[len(compactions)-1]
	if strings.TrimSpace(latest.Summary) == "" || latest.CutMessageIndex <= 0 {
		return nil
	}
	return latest
}

func playgroundCompactionPrevCut(compactions []agentloop.AgentCompactionRecord) int {
	if latest := playgroundLatestCompaction(compactions); latest != nil {
		return latest.CutMessageIndex
	}
	return 0
}

func playgroundThreadHistorySliceForRequest(thread playgroundChatThread, assistantIndex int) ([]playgroundChatMessage, *agentloop.AgentCompactionRecord) {
	if assistantIndex > len(thread.Messages) {
		assistantIndex = len(thread.Messages)
	}
	if assistantIndex < 0 {
		assistantIndex = 0
	}
	latest := playgroundLatestCompaction(thread.Compactions)
	start := 0
	if latest != nil && latest.CutMessageIndex > 0 && latest.CutMessageIndex <= assistantIndex {
		start = latest.CutMessageIndex
	} else {
		latest = nil
	}
	history := make([]playgroundChatMessage, assistantIndex-start)
	for i := range history {
		history[i] = thread.Messages[start+i]
		history[i].Parts = slices.Clone(thread.Messages[start+i].Parts)
	}
	return history, latest
}

func playgroundCompactionContinuationInfMessages(summary string, nextRole string) []InferenceChatMessage {
	agentMsgs := agentloop.AgentCompactionContinuationMessages(summary, nextRole)
	result := make([]InferenceChatMessage, 0, len(agentMsgs))
	for _, msg := range agentMsgs {
		result = append(result, InferenceChatMessage{
			Role:    msg.Role,
			Content: inferenceChatTextContent(msg.Content.String()),
		})
	}
	return result
}

func playgroundInsertCompactionMessages(messages []InferenceChatMessage, compaction *agentloop.AgentCompactionRecord) []InferenceChatMessage {
	if compaction == nil || strings.TrimSpace(compaction.Summary) == "" {
		return messages
	}
	insertAt := 0
	for insertAt < len(messages) && messages[insertAt].Role == "system" {
		insertAt++
	}
	nextRole := ""
	if insertAt < len(messages) {
		nextRole = messages[insertAt].Role
	}
	continuation := playgroundCompactionContinuationInfMessages(compaction.Summary, nextRole)
	rebuilt := make([]InferenceChatMessage, 0, len(messages)+len(continuation))
	rebuilt = append(rebuilt, messages[:insertAt]...)
	rebuilt = append(rebuilt, continuation...)
	rebuilt = append(rebuilt, messages[insertAt:]...)
	return rebuilt
}

func playgroundChatMessagesToAgentMessages(messages []playgroundChatMessage) []agentloop.AgentChatMessage {
	out := make([]agentloop.AgentChatMessage, 0, len(messages))
	for _, msg := range messages {
		if msg.Synthetic {
			continue
		}
		text := msg.Content
		if msg.Role == "assistant" {
			if records := playgroundToolHistorySourceRecords(msg.Parts); len(records) > 0 {
				text = text + "\n\nPrevious web sources:\n" + playgroundToolJSON(records)
			}
			var toolNotes []string
			for _, part := range msg.Parts {
				if part.Kind == "workspace_file" && part.WorkspaceContainerPath != "" {
					toolNotes = append(toolNotes, fmt.Sprintf("Attached file: %s (%s)", part.FileName, part.WorkspaceContainerPath))
				}
			}
			if len(toolNotes) > 0 {
				text = strings.TrimSpace(text + "\n\n" + strings.Join(toolNotes, "\n"))
			}
		}
		if strings.TrimSpace(text) == "" {
			continue
		}
		out = append(out, agentloop.AgentChatMessage{
			Role:    msg.Role,
			Content: agentloop.AgentTextContent(text),
		})
	}
	return out
}

func playgroundCompactionFindCutIndex(messages []playgroundChatMessage, prevCut int, endIdx int, keepRecentTokens int, forceCutToEnd bool) int {
	if endIdx > len(messages) {
		endIdx = len(messages)
	}
	if prevCut < 0 {
		prevCut = 0
	}
	if endIdx <= prevCut {
		return 0
	}
	if forceCutToEnd {
		return endIdx
	}

	groups := make([]int, 0, endIdx-prevCut)
	for i := prevCut; i < endIdx; i++ {
		if i > prevCut && playgroundMessageIsAttachmentOnly(messages[i-1]) {
			continue
		}
		if i > prevCut && messages[i].Role == "assistant" && len(groups) > 0 {
			continue
		}
		groups = append(groups, i)
	}
	if len(groups) <= 1 {
		return 0
	}
	if keepRecentTokens <= 0 {
		return groups[len(groups)-1]
	}

	keptTokens := 0
	cutGroup := len(groups) - 1
	for g := len(groups) - 1; g >= 0; g-- {
		gStart := groups[g]
		gEnd := endIdx
		if g+1 < len(groups) {
			gEnd = groups[g+1]
		}
		keptTokens += agentloop.AgentCompactionEstimateMessagesTokens(playgroundChatMessagesToAgentMessages(messages[gStart:gEnd]))
		cutGroup = g
		if keptTokens >= keepRecentTokens {
			break
		}
	}
	if cutGroup <= 0 {
		return 0
	}
	return groups[cutGroup]
}

func playgroundPendingCompactionDone(pending *playgroundPendingCompaction) bool {
	if pending == nil {
		return false
	}
	select {
	case <-pending.done:
		return true
	default:
		return false
	}
}

func (app *InferencePlaygroundApp) playgroundCancelPendingCompactionLocked(threadId string) {
	if app.pendingCompactions == nil {
		return
	}
	if pending, ok := app.pendingCompactions[threadId]; ok {
		if pending != nil && pending.cancel != nil {
			pending.cancel()
		}
		delete(app.pendingCompactions, threadId)
	}
}

func (app *InferencePlaygroundApp) playgroundInvalidateCompactionsFromLocked(threadId string, fromIndex int) {
	app.playgroundCancelPendingCompactionLocked(threadId)
	for i := range app.Threads {
		if app.Threads[i].Id != threadId {
			continue
		}
		kept := app.Threads[i].Compactions[:0]
		for _, rec := range app.Threads[i].Compactions {
			if rec.CutMessageIndex <= fromIndex {
				kept = append(kept, rec)
			}
		}
		app.Threads[i].Compactions = slices.Clone(kept)
		break
	}
	app.syncCurrentThreadCompactionViewLocked()
}

func (app *InferencePlaygroundApp) syncCurrentThreadCompactionViewLocked() {
	thread, ok := app.currentThread()
	if !ok {
		app.Chat.Compactions = nil
		if !app.Chat.Compacting {
			app.Chat.CompactionStatus = ""
		}
		return
	}
	app.Chat.Compactions = slices.Clone(thread.Compactions)
	if app.Chat.Compacting {
		return
	}
	var pending *playgroundPendingCompaction
	if app.pendingCompactions != nil {
		pending = app.pendingCompactions[thread.Id]
	}
	pendingDone := playgroundPendingCompactionDone(pending)
	pendingReady := pending != nil && pendingDone && pending.err == "" && strings.TrimSpace(pending.summary) != ""
	pendingRunning := pending != nil && !pendingDone

	if thread.CompactionTestRemaining > 0 {
		when := "next message"
		if thread.CompactionTestRemaining > 1 {
			when = fmt.Sprintf("in %d messages", thread.CompactionTestRemaining)
		}
		if pendingReady {
			app.Chat.CompactionStatus = fmt.Sprintf("Test compaction armed (%s). Pre-compaction ready", when)
		} else if pendingRunning {
			app.Chat.CompactionStatus = fmt.Sprintf("Test compaction armed (%s). Pre-compacting in background...", when)
		} else {
			app.Chat.CompactionStatus = fmt.Sprintf("Test compaction armed (%s)", when)
		}
		return
	}
	if pendingReady {
		app.Chat.CompactionStatus = "Background pre-compaction ready"
		return
	}
	if pendingRunning {
		app.Chat.CompactionStatus = "Pre-compacting older context in background..."
		return
	}
	app.Chat.CompactionStatus = ""
}

func (app *InferencePlaygroundApp) playgroundContextWindowForModelLocked(modelId string) int {
	if model, ok := app.modelByName(modelId); ok && model.ContextWindow != nil && *model.ContextWindow > 0 {
		return *model.ContextWindow
	}
	return 0
}

func (app *InferencePlaygroundApp) playgroundEstimateThreadTokensLocked(thread *playgroundChatThread, extraPrompt string, extraAttachments []playgroundChatAttachment) int {
	if thread == nil {
		return 0
	}
	latest := playgroundLatestCompaction(thread.Compactions)
	start := 0
	if latest != nil && latest.CutMessageIndex > 0 && latest.CutMessageIndex <= len(thread.Messages) {
		start = latest.CutMessageIndex
	} else {
		latest = nil
	}
	var msgs []agentloop.AgentChatMessage
	if sys := app.chatSystemPrompt(); sys != "" {
		msgs = append(msgs, agentloop.AgentChatMessage{Role: "system", Content: agentloop.AgentTextContent(sys)})
	}
	if latest != nil {
		nextRole := ""
		if start < len(thread.Messages) {
			nextRole = thread.Messages[start].Role
		} else if extraPrompt != "" {
			nextRole = "user"
		}
		msgs = append(msgs, agentloop.AgentCompactionContinuationMessages(latest.Summary, nextRole)...)
	}
	msgs = append(msgs, playgroundChatMessagesToAgentMessages(thread.Messages[start:])...)
	extraTokens := 0
	if extraPrompt != "" {
		extraMsg := []agentloop.AgentChatMessage{{Role: "user", Content: agentloop.AgentTextContent(extraPrompt)}}
		extraTokens += agentloop.AgentCompactionEstimateMessagesTokens(extraMsg)
		msgs = append(msgs, extraMsg...)
	}
	for _, att := range extraAttachments {
		if att.Text != "" {
			extraTokens += agentloop.AgentCompactionEstimateMessagesTokens([]agentloop.AgentChatMessage{{Role: "user", Content: agentloop.AgentTextContent(att.Text)}})
		}
	}
	estimated := agentloop.AgentCompactionEstimateMessagesTokens(msgs)
	reported := int(thread.LastQuery.Input + thread.LastQuery.CachedInput + thread.LastQuery.Output)
	if reported > 0 {
		return max(estimated, reported+extraTokens)
	}
	return estimated
}

func (app *InferencePlaygroundApp) playgroundRunCompactionLLM(
	ctx context.Context,
	owner apm.WalletOwner,
	modelId string,
	contextWindow int,
	previousSummary string,
	messages []agentloop.AgentChatMessage,
	focus string,
) (string, InferenceChatUsage, error) {
	ctx = inferenceAuditSource(ctx, "playground-compaction")
	username := app.tokenUsername()
	streamFn := func(callCtx context.Context, req agentloop.AgentChatRequest, onChunk func(agentloop.AgentChatStreamChunk)) error {
		var infReq InferenceChatRequest
		raw, err := json.Marshal(req)
		if err != nil {
			return err
		}
		if err := json.Unmarshal(raw, &infReq); err != nil {
			return err
		}
		infReq.Stream = true
		infReq.StreamOptions = util.OptValue(InferenceChatStreamOptions{IncludeUsage: true})
		chunks, httpErr := InferenceChatStreaming(callCtx, owner, username, infReq)
		if httpErr != nil {
			return fmt.Errorf("%s", httpErr.Why)
		}
		for chunk := range chunks {
			var agentChunk agentloop.AgentChatStreamChunk
			if encoded, mErr := json.Marshal(chunk); mErr == nil {
				_ = json.Unmarshal(encoded, &agentChunk)
				agentChunk.Usage = agentloop.AgentChatUsage{
					PromptTokens:     int64(chunk.Usage.PromptTokens),
					CachedTokens:     int64(chunk.Usage.PromptTokensDetails.Value.CachedTokens),
					CompletionTokens: int64(chunk.Usage.CompletionTokens),
					TotalTokens:      int64(chunk.Usage.TotalTokens),
				}
				onChunk(agentChunk)
			}
		}
		return nil
	}
	summary, agentUsage, err := agentloop.AgentCompactionSummarize(ctx, streamFn, modelId, contextWindow, previousSummary, messages, focus)
	infUsage := InferenceChatUsage{
		PromptTokens:        int(agentUsage.PromptTokens),
		CompletionTokens:    int(agentUsage.CompletionTokens),
		TotalTokens:         int(agentUsage.TotalTokens),
		PromptTokensDetails: util.OptValue(InferenceChatTokenDetails{CachedTokens: int(agentUsage.CachedTokens)}),
	}
	return summary, infUsage, err
}

func (app *InferencePlaygroundApp) playgroundStartBackgroundCompactionLocked(threadId string, forceCutToEnd bool) bool {
	var thread *playgroundChatThread
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			thread = &app.Threads[i]
			break
		}
	}
	if thread == nil || len(thread.Messages) == 0 {
		return false
	}
	modelId := app.Chat.ModelId
	if threadModel := playgroundMostRecentMessageModel(thread.Messages); threadModel != "" && app.CurrentThreadId != threadId {
		modelId = threadModel
	}
	contextWindow := app.playgroundContextWindowForModelLocked(modelId)
	prevCut := playgroundCompactionPrevCut(thread.Compactions)
	keepRecent := agentloop.AgentCompactionKeepRecentTokens(contextWindow)
	cutIdx := playgroundCompactionFindCutIndex(thread.Messages, prevCut, len(thread.Messages), keepRecent, forceCutToEnd)
	if cutIdx <= prevCut {
		return false
	}
	if app.pendingCompactions == nil {
		app.pendingCompactions = map[string]*playgroundPendingCompaction{}
	}
	if existing, ok := app.pendingCompactions[threadId]; ok && existing != nil {
		if existing.prevCutIndex == prevCut && existing.cutMessageIndex >= cutIdx && existing.err == "" {
			return true
		}
		if existing.cancel != nil {
			existing.cancel()
		}
	}

	prevSummary := ""
	if latest := playgroundLatestCompaction(thread.Compactions); latest != nil {
		prevSummary = latest.Summary
	}
	snapshot := playgroundChatMessagesToAgentMessages(thread.Messages[prevCut:cutIdx])
	if len(snapshot) == 0 {
		return false
	}
	tokensBefore := int64(app.playgroundEstimateThreadTokensLocked(thread, "", nil))
	owner := app.walletOwner()
	bgCtx, bgCancel := context.WithCancel(context.Background())
	pending := &playgroundPendingCompaction{
		threadId:        threadId,
		prevCutIndex:    prevCut,
		cutMessageIndex: cutIdx,
		modelId:         modelId,
		tokensBefore:    tokensBefore,
		done:            make(chan struct{}),
		cancel:          bgCancel,
	}
	app.pendingCompactions[threadId] = pending
	app.syncCurrentThreadCompactionViewLocked()

	go func() {
		defer close(pending.done)
		summary, usage, err := app.playgroundRunCompactionLLM(bgCtx, owner, modelId, contextWindow, prevSummary, snapshot, "")
		if err != nil {
			pending.err = err.Error()
		} else {
			pending.summary = summary
			pending.usage = usage
		}

		app.mu.Lock()
		if app.pendingCompactions[threadId] == pending && bgCtx.Err() == nil {
			app.syncCurrentThreadCompactionViewLocked()
			session := app.session
			snap := ucx.AppSnapshot(app)
			app.mu.Unlock()
			ucx.AppUpdateModelLocked(session, snap)
			return
		}
		app.mu.Unlock()
	}()
	return true
}

func (app *InferencePlaygroundApp) playgroundMaybeTriggerBackgroundCompaction(threadId string) {
	if threadId == "" {
		return
	}
	app.mu.Lock()
	var thread *playgroundChatThread
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			thread = &app.Threads[i]
			break
		}
	}
	if thread == nil || thread.Deleted {
		app.mu.Unlock()
		return
	}
	modelId := app.Chat.ModelId
	if threadModel := playgroundMostRecentMessageModel(thread.Messages); threadModel != "" && app.CurrentThreadId != threadId {
		modelId = threadModel
	}
	contextWindow := app.playgroundContextWindowForModelLocked(modelId)
	preThreshold := agentloop.AgentCompactionPreThreshold(contextWindow, app.Chat.MaxCompletionTokens)
	if preThreshold <= 0 {
		app.mu.Unlock()
		return
	}
	tokens := app.playgroundEstimateThreadTokensLocked(thread, "", nil)
	if tokens < preThreshold {
		app.mu.Unlock()
		return
	}
	started := app.playgroundStartBackgroundCompactionLocked(threadId, false)
	if !started {
		app.mu.Unlock()
		return
	}
	session := app.session
	snap := ucx.AppSnapshot(app)
	app.mu.Unlock()
	ucx.AppUpdateModelLocked(session, snap)
}

func (app *InferencePlaygroundApp) playgroundApplyCompactionRecordLocked(
	threadId string,
	cutIdx int,
	summary string,
	trigger string,
	tokensBefore int64,
	usedPre bool,
	usage InferenceChatUsage,
) (agentloop.AgentCompactionRecord, bool) {
	var thread *playgroundChatThread
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			thread = &app.Threads[i]
			break
		}
	}
	if thread == nil {
		return agentloop.AgentCompactionRecord{}, false
	}
	rec := agentloop.AgentCompactionRecord{
		CutMessageIndex:   cutIdx,
		Summary:           summary,
		Trigger:           trigger,
		CreatedAt:         time.Now().UTC().Format(time.RFC3339),
		TokensBefore:      tokensBefore,
		UsedPrecompaction: usedPre,
	}
	thread.Compactions = append(thread.Compactions, rec)
	thread.LastQuery = InferencePlaygroundTokenUsage{}
	tokensAfter := int64(app.playgroundEstimateThreadTokensLocked(thread, "", nil))
	thread.Compactions[len(thread.Compactions)-1].TokensAfter = tokensAfter
	rec.TokensAfter = tokensAfter
	thread.LastQuery = InferencePlaygroundTokenUsage{
		Input:    tokensAfter,
		Reported: tokensAfter,
	}
	if usage.TotalTokens > 0 || usage.PromptTokens > 0 || usage.CompletionTokens > 0 {
		turnUsage := playgroundTokenUsageFromChatUsage(usage)
		thread.Usage.Input += turnUsage.Input
		thread.Usage.CachedInput += turnUsage.CachedInput
		thread.Usage.Output += turnUsage.Output
		thread.Usage.Reported += turnUsage.Reported
	}
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	if app.CurrentThreadId == threadId {
		app.Chat.Usage.Session = thread.Usage
		app.Chat.Usage.LastQuery = thread.LastQuery
		app.Chat.Compactions = slices.Clone(thread.Compactions)
	}
	app.syncCurrentThreadCompactionViewLocked()
	return rec, true
}

func (app *InferencePlaygroundApp) playgroundMaybeCompactBeforeTurn(
	ctx context.Context,
	owner apm.WalletOwner,
	threadId string,
	modelId string,
	preNewMsgLen int,
	forcedByTest bool,
) bool {
	if threadId == "" || preNewMsgLen <= 0 {
		return false
	}

	app.mu.Lock()
	var thread *playgroundChatThread
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			thread = &app.Threads[i]
			break
		}
	}
	if thread == nil {
		app.mu.Unlock()
		return false
	}
	prevCut := playgroundCompactionPrevCut(thread.Compactions)
	if preNewMsgLen <= prevCut {
		app.mu.Unlock()
		return false
	}
	contextWindow := app.playgroundContextWindowForModelLocked(modelId)
	hardThreshold := agentloop.AgentCompactionThreshold(contextWindow, app.Chat.MaxCompletionTokens)
	tokensBefore := int64(app.playgroundEstimateThreadTokensLocked(thread, "", nil))
	shouldCompact := forcedByTest || (hardThreshold > 0 && int(tokensBefore) >= hardThreshold)
	if !shouldCompact {
		app.mu.Unlock()
		return false
	}

	var pending *playgroundPendingCompaction
	if app.pendingCompactions != nil {
		if candidate := app.pendingCompactions[threadId]; candidate != nil && candidate.prevCutIndex == prevCut && candidate.cutMessageIndex > prevCut && candidate.cutMessageIndex <= preNewMsgLen {
			pending = candidate
			delete(app.pendingCompactions, threadId)
		}
	}
	prevSummary := ""
	if latest := playgroundLatestCompaction(thread.Compactions); latest != nil {
		prevSummary = latest.Summary
	}
	keepRecent := agentloop.AgentCompactionKeepRecentTokens(contextWindow)
	fallbackCut := playgroundCompactionFindCutIndex(thread.Messages, prevCut, preNewMsgLen, keepRecent, false)
	if fallbackCut <= prevCut && forcedByTest {
		fallbackCut = preNewMsgLen
	}
	var fallbackSlice []agentloop.AgentChatMessage
	if fallbackCut > prevCut {
		fallbackSlice = playgroundChatMessagesToAgentMessages(thread.Messages[prevCut:fallbackCut])
	}
	setCompacting := func(active bool, status string) {
		if app.CurrentThreadId == threadId {
			app.Chat.Compacting = active
			if active {
				app.Chat.CompactionStatus = status
			} else {
				app.syncCurrentThreadCompactionViewLocked()
			}
			session := app.session
			snap := ucx.AppSnapshot(app)
			app.mu.Unlock()
			ucx.AppUpdateModelLocked(session, snap)
			return
		}
		app.mu.Unlock()
	}

	var summary string
	var cutIdx int
	var compUsage InferenceChatUsage
	usedPre := false

	if pending != nil {
		alreadyDone := playgroundPendingCompactionDone(pending)
		if !alreadyDone {
			setCompacting(true, "Finishing background compaction...")
			select {
			case <-pending.done:
			case <-ctx.Done():
				pending.cancel()
				app.mu.Lock()
				setCompacting(false, "")
				return false
			}
			app.mu.Lock()
		}
		if pending.cancel != nil {
			pending.cancel()
		}
		if pending.err == "" && strings.TrimSpace(pending.summary) != "" {
			summary = pending.summary
			cutIdx = pending.cutMessageIndex
			compUsage = pending.usage
			usedPre = true
		}
	}

	if summary == "" {
		if len(fallbackSlice) == 0 {
			setCompacting(false, "")
			return false
		}
		setCompacting(true, "Compacting conversation...")
		var compErr error
		summary, compUsage, compErr = app.playgroundRunCompactionLLM(ctx, owner, modelId, contextWindow, prevSummary, fallbackSlice, "")
		app.mu.Lock()
		if compErr != nil || strings.TrimSpace(summary) == "" {
			setCompacting(false, "")
			return false
		}
		cutIdx = fallbackCut
	}

	trigger := "auto"
	if forcedByTest {
		trigger = "test"
	}
	if app.CurrentThreadId == threadId {
		app.Chat.Compacting = false
	}
	_, applied := app.playgroundApplyCompactionRecordLocked(threadId, cutIdx, summary, trigger, tokensBefore, usedPre, compUsage)
	if app.CurrentThreadId == threadId {
		app.Chat.Curl = app.buildChatCurl()
		session := app.session
		snap := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateModelLocked(session, snap)
		return applied
	}
	app.mu.Unlock()
	return applied
}

func (app *InferencePlaygroundApp) playgroundHandleCompactionSlashCommand(prompt string) bool {
	trimmed := strings.TrimSpace(prompt)
	command, rest, _ := strings.Cut(trimmed, " ")
	rest = strings.TrimSpace(rest)

	switch command {
	case "/compact":
		return app.playgroundRunManualCompaction(rest)
	case "/test-compaction":
		return app.playgroundArmTestCompaction(1, false)
	case "/test-compaction2":
		return app.playgroundArmTestCompaction(2, true)
	default:
		return false
	}
}

func (app *InferencePlaygroundApp) playgroundArmTestCompaction(messagesUntilTrigger int, triggerBackgroundNow bool) bool {
	app.Chat.Loading = false
	app.Chat.Prompt = ""
	thread, ok := app.currentThread()
	if !ok || len(thread.Messages) <= playgroundCompactionPrevCut(thread.Compactions) {
		app.Chat.CompactionStatus = "Send at least one message before arming test compaction."
		ucx.AppUpdateModel(app)
		return true
	}
	app.playgroundCancelPendingCompactionLocked(thread.Id)
	thread.CompactionTestRemaining = messagesUntilTrigger
	if triggerBackgroundNow {
		app.playgroundStartBackgroundCompactionLocked(thread.Id, true)
	}
	app.syncCurrentThreadCompactionViewLocked()
	ucx.AppUpdateModel(app)
	return true
}

func (app *InferencePlaygroundApp) playgroundRunManualCompaction(focus string) bool {
	app.Chat.Prompt = ""
	thread, ok := app.currentThread()
	if !ok {
		app.Chat.Loading = false
		app.Chat.CompactionStatus = "Nothing to compact in an empty conversation."
		ucx.AppUpdateModel(app)
		return true
	}
	prevCut := playgroundCompactionPrevCut(thread.Compactions)
	if len(thread.Messages) <= prevCut {
		app.Chat.Loading = false
		app.Chat.CompactionStatus = "Nothing new to compact since the last compaction."
		ucx.AppUpdateModel(app)
		return true
	}
	threadId := thread.Id
	modelId := app.Chat.ModelId
	contextWindow := app.playgroundContextWindowForModelLocked(modelId)
	prevSummary := ""
	if latest := playgroundLatestCompaction(thread.Compactions); latest != nil {
		prevSummary = latest.Summary
	}
	cutIdx := len(thread.Messages)
	snapshot := playgroundChatMessagesToAgentMessages(thread.Messages[prevCut:cutIdx])
	if len(snapshot) == 0 {
		app.Chat.Loading = false
		app.Chat.CompactionStatus = "Nothing new to compact in this conversation."
		ucx.AppUpdateModel(app)
		return true
	}
	tokensBefore := int64(app.playgroundEstimateThreadTokensLocked(thread, "", nil))
	app.playgroundCancelPendingCompactionLocked(threadId)
	thread.CompactionTestRemaining = 0

	app.Chat.Loading = true
	app.Chat.Compacting = true
	app.Chat.CompactionStatus = "Compacting conversation..."
	app.setThreadLoading(threadId, true)
	owner := app.walletOwner()
	ctx := app.startChatContext(threadId)
	ucx.AppUpdateUi(app)

	go func() {
		summary, usage, err := app.playgroundRunCompactionLLM(ctx, owner, modelId, contextWindow, prevSummary, snapshot, focus)

		app.mu.Lock()
		app.unregisterChatCancel(threadId)
		app.setThreadLoading(threadId, false)
		if app.CurrentThreadId == threadId {
			app.Chat.Loading = false
			app.Chat.Compacting = false
		}
		if err != nil {
			if app.CurrentThreadId == threadId {
				if ctx.Err() != nil {
					app.Chat.CompactionStatus = "Compaction cancelled."
				} else {
					app.Chat.CompactionStatus = "Compaction failed: " + err.Error()
				}
			}
		} else {
			app.playgroundApplyCompactionRecordLocked(threadId, cutIdx, summary, "manual", tokensBefore, false, usage)
			if app.CurrentThreadId == threadId {
				app.Chat.Curl = app.buildChatCurl()
			}
		}
		ui := app.UserInterface()
		session := app.session
		snap := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateUiLocked(session, ui, snap)
	}()
	return true
}

type playgroundTier1BgCompaction struct {
	cancel       context.CancelFunc
	done         chan struct{}
	cutIdx       int
	tokensBefore int64
	summary      string
	usage        InferenceChatUsage
	err          error
}

type playgroundTier1Compactor struct {
	app                 *InferencePlaygroundApp
	owner               apm.WalletOwner
	threadId            string
	assistantIndex      int
	startedAt           int64
	contextWindow       int
	maxCompletionTokens int64
	compactionsThisTurn int
	lastUsageMsgCount   int
	retriedOverflow     bool
	bg                  *playgroundTier1BgCompaction
}

func playgroundTier1CompactorNew(
	app *InferencePlaygroundApp,
	owner apm.WalletOwner,
	threadId string,
	assistantIndex int,
	startedAt int64,
	modelId string,
	maxCompletionTokens int64,
) *playgroundTier1Compactor {
	app.mu.Lock()
	contextWindow := app.playgroundContextWindowForModelLocked(modelId)
	app.mu.Unlock()
	return &playgroundTier1Compactor{
		app:                 app,
		owner:               owner,
		threadId:            threadId,
		assistantIndex:      assistantIndex,
		startedAt:           startedAt,
		contextWindow:       contextWindow,
		maxCompletionTokens: maxCompletionTokens,
	}
}

func playgroundTier1CompactorClose(c *playgroundTier1Compactor) {
	if c != nil && c.bg != nil && c.bg.cancel != nil {
		c.bg.cancel()
		c.bg = nil
	}
}

func playgroundInfMessagesToAgent(messages []InferenceChatMessage) []agentloop.AgentChatMessage {
	raw, err := json.Marshal(messages)
	if err != nil {
		return nil
	}
	var out []agentloop.AgentChatMessage
	_ = json.Unmarshal(raw, &out)
	return out
}

func playgroundTier1EstimateTokens(c *playgroundTier1Compactor, request *InferenceChatRequest, lastRequestUsage *InferenceChatUsage) int {
	if lastRequestUsage != nil && lastRequestUsage.PromptTokens > 0 && c.lastUsageMsgCount > 0 && c.lastUsageMsgCount <= len(request.Messages) {
		total := lastRequestUsage.PromptTokens + lastRequestUsage.CompletionTokens
		if len(request.Messages) > c.lastUsageMsgCount {
			total += agentloop.AgentCompactionEstimateMessagesTokens(playgroundInfMessagesToAgent(request.Messages[c.lastUsageMsgCount:]))
		}
		return total
	}
	return agentloop.AgentCompactionEstimateMessagesTokens(playgroundInfMessagesToAgent(request.Messages))
}

func playgroundTier1ApplyCompaction(
	ctx context.Context,
	c *playgroundTier1Compactor,
	request *InferenceChatRequest,
	usageSeen *InferenceChatUsage,
	lastRequestUsage *InferenceChatUsage,
	trigger string,
	keepRecent int,
	tokensBefore int64,
) bool {
	agentMsgs := playgroundInfMessagesToAgent(request.Messages)
	sysCount := 0
	if len(agentMsgs) > 0 && agentMsgs[0].Role == "system" {
		sysCount = 1
	}

	var summary string
	var cutIdx int
	var compUsage InferenceChatUsage
	usedPre := false

	if c.bg != nil {
		pending := c.bg
		c.bg = nil
		select {
		case <-pending.done:
		case <-ctx.Done():
			pending.cancel()
			return false
		}
		pending.cancel()
		if pending.err == nil && strings.TrimSpace(pending.summary) != "" && pending.cutIdx > sysCount && pending.cutIdx <= len(request.Messages) {
			summary = pending.summary
			cutIdx = pending.cutIdx
			compUsage = pending.usage
			usedPre = true
		}
	}

	if summary == "" {
		prevSummary, contentStart := agentloop.AgentCompactionExtractPreviousSummary(agentMsgs, sysCount)
		cutIdx = agentloop.AgentCompactionFindCutIndex(agentMsgs, contentStart, keepRecent)
		if cutIdx <= contentStart {
			return false
		}
		var compErr error
		summary, compUsage, compErr = c.app.playgroundRunCompactionLLM(
			ctx,
			c.owner,
			request.Model,
			c.contextWindow,
			prevSummary,
			agentMsgs[contentStart:cutIdx],
			"",
		)
		if compErr != nil || strings.TrimSpace(summary) == "" {
			return false
		}
	}

	tail := request.Messages[cutIdx:]
	nextRole := ""
	if len(tail) > 0 {
		nextRole = tail[0].Role
	}
	rebuilt := make([]InferenceChatMessage, 0, sysCount+2+len(tail))
	if sysCount > 0 {
		rebuilt = append(rebuilt, request.Messages[0])
	}
	rebuilt = append(rebuilt, playgroundCompactionContinuationInfMessages(summary, nextRole)...)
	rebuilt = append(rebuilt, tail...)
	request.Messages = rebuilt

	*usageSeen = inferenceChatUsageAdd(*usageSeen, compUsage)
	*lastRequestUsage = InferenceChatUsage{}
	c.lastUsageMsgCount = 0
	c.compactionsThisTurn++

	tokensAfter := int64(agentloop.AgentCompactionEstimateMessagesTokens(playgroundInfMessagesToAgent(request.Messages)))
	part := agentloop.AgentCompactionSummaryPart(agentloop.AgentCompactionEvent{
		Trigger:           trigger,
		Summary:           summary,
		TokensBefore:      tokensBefore,
		TokensAfter:       tokensAfter,
		UsedPrecompaction: usedPre,
	})
	c.app.appendThreadAssistantPart(c.threadId, c.assistantIndex, playgroundChatMessagePart{
		Kind:    part.Kind,
		Summary: part.Summary,
		Body:    part.Body,
		Status:  part.Status,
	}, request.Model, c.startedAt)
	return true
}

func playgroundTier1CompactorBeforeStream(
	ctx context.Context,
	c *playgroundTier1Compactor,
	request *InferenceChatRequest,
	usageSeen *InferenceChatUsage,
	lastRequestUsage *InferenceChatUsage,
) {
	if c == nil || c.contextWindow <= 0 || c.compactionsThisTurn >= agentloop.AgentCompactionMaxPerTurn {
		return
	}
	currentTokens := playgroundTier1EstimateTokens(c, request, lastRequestUsage)
	hardThreshold := agentloop.AgentCompactionThreshold(c.contextWindow, c.maxCompletionTokens)
	if hardThreshold > 0 && currentTokens >= hardThreshold {
		keepRecent := agentloop.AgentCompactionKeepRecentTokens(c.contextWindow)
		playgroundTier1ApplyCompaction(ctx, c, request, usageSeen, lastRequestUsage, "auto", keepRecent, int64(currentTokens))
		return
	}
	if c.bg != nil {
		return
	}
	preThreshold := agentloop.AgentCompactionPreThreshold(c.contextWindow, c.maxCompletionTokens)
	if preThreshold <= 0 || currentTokens < preThreshold {
		return
	}
	agentMsgs := playgroundInfMessagesToAgent(request.Messages)
	sysCount := 0
	if len(agentMsgs) > 0 && agentMsgs[0].Role == "system" {
		sysCount = 1
	}
	prevSummary, contentStart := agentloop.AgentCompactionExtractPreviousSummary(agentMsgs, sysCount)
	keepRecent := agentloop.AgentCompactionKeepRecentTokens(c.contextWindow)
	cutIdx := agentloop.AgentCompactionFindCutIndex(agentMsgs, contentStart, keepRecent)
	if cutIdx <= contentStart {
		return
	}
	snapshot := append([]agentloop.AgentChatMessage(nil), agentMsgs[contentStart:cutIdx]...)
	bgCtx, bgCancel := context.WithCancel(ctx)
	pending := &playgroundTier1BgCompaction{
		cancel:       bgCancel,
		done:         make(chan struct{}),
		cutIdx:       cutIdx,
		tokensBefore: int64(currentTokens),
	}
	c.bg = pending
	model := request.Model
	contextWindow := c.contextWindow
	go func() {
		defer close(pending.done)
		pending.summary, pending.usage, pending.err = c.app.playgroundRunCompactionLLM(
			bgCtx,
			c.owner,
			model,
			contextWindow,
			prevSummary,
			snapshot,
			"",
		)
	}()
}

func playgroundTier1CompactorOnUsage(c *playgroundTier1Compactor, msgCount int, streamUsage InferenceChatUsage) {
	if c == nil {
		return
	}
	if streamUsage.PromptTokens > 0 || streamUsage.TotalTokens > 0 {
		c.lastUsageMsgCount = msgCount
	}
}

func playgroundTier1CompactorOnOverflow(
	ctx context.Context,
	c *playgroundTier1Compactor,
	request *InferenceChatRequest,
	usageSeen *InferenceChatUsage,
	lastRequestUsage *InferenceChatUsage,
	errMsg string,
) bool {
	if c == nil || c.contextWindow <= 0 || c.retriedOverflow || c.compactionsThisTurn >= agentloop.AgentCompactionMaxPerTurn {
		return false
	}
	if !agentloop.AgentCompactionIsContextOverflowError(errors.New(errMsg)) {
		return false
	}
	c.retriedOverflow = true
	before := int64(playgroundTier1EstimateTokens(c, request, lastRequestUsage))
	keepRecent := agentloop.AgentCompactionKeepRecentTokens(c.contextWindow) / 2
	if playgroundTier1ApplyCompaction(ctx, c, request, usageSeen, lastRequestUsage, "overflow", keepRecent, before) {
		return true
	}
	return playgroundTier1ApplyCompaction(ctx, c, request, usageSeen, lastRequestUsage, "overflow", 0, before)
}
