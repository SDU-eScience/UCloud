package inference

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundCompactionPrePercent              = 70
	playgroundCompactionPercent                 = 80
	playgroundCompactionDefaultKeepRecent       = 20000
	playgroundCompactionMinKeepRecentTokens     = 2048
	playgroundCompactionKeepRecentPercent       = 15
	playgroundCompactionMaxOutputTokens         = playgroundDefaultCompletionTokens
	playgroundCompactionMaxPerTurn              = 3
	playgroundCompactionPrefixTag               = "[Conversation compacted — prior context summary]"
	playgroundCompactionContinuationText        = "Continue the conversation seamlessly using the context above."
	playgroundCompactionAckText                 = "Understood. I will continue seamlessly using this compacted context."
	playgroundCompactionMaxMessageChars         = 16000
	playgroundCompactionMinTranscriptChars      = playgroundCompactionMaxMessageChars
	playgroundCompactionMaxTranscriptChars      = 200000
	playgroundCompactionTranscriptCharsPerToken = 3
	playgroundCompactionMaxToolChars            = 8000
	playgroundCompactionMaxToolArgumentChars    = 2000
	playgroundCompactionMinReserveTokens        = playgroundDefaultCompletionTokens
	playgroundCompactionMessageOverheadTokens   = 16
	playgroundCompactionToolCallOverheadTokens  = 24
	playgroundCompactionImageTokens             = 1024
	playgroundCompactionOtherPartTokens         = 256
	playgroundCompactionTimeout                 = 2 * time.Minute
)

type playgroundPendingCompaction struct {
	threadId   string
	modelId    string
	cutIndex   int
	tokensFrom int64
	done       chan struct{}
	cancel     context.CancelFunc
	summary    string
	usage      InferenceChatUsage
	errText    string
}

func playgroundCompactionPendingRunning(pending *playgroundPendingCompaction) bool {
	if pending == nil {
		return false
	}
	select {
	case <-pending.done:
		return false
	default:
		return true
	}
}

func (app *InferencePlaygroundApp) playgroundHasRunningCompactionLocked() bool {
	for _, pending := range app.pendingCompactions {
		if playgroundCompactionPendingRunning(pending) {
			return true
		}
	}
	return false
}

func playgroundCompactionUsableWindow(contextWindow int, maxCompletion int) int {
	if contextWindow <= 0 {
		return 0
	}
	reserve := max(playgroundCompactionMinReserveTokens, maxCompletion)
	if maxReserve := contextWindow * playgroundContextReservePercent / 100; maxReserve > 0 && reserve > maxReserve && maxReserve >= maxCompletion {
		reserve = maxReserve
	}
	return max(0, contextWindow-reserve)
}

func playgroundCompactionPreThreshold(contextWindow int, maxCompletion int) int {
	usable := playgroundCompactionUsableWindow(contextWindow, maxCompletion)
	if usable <= 0 {
		return 0
	}
	return usable * playgroundCompactionPrePercent / 100
}

func playgroundCompactionThreshold(contextWindow int, maxCompletion int) int {
	usable := playgroundCompactionUsableWindow(contextWindow, maxCompletion)
	if usable <= 0 {
		return 0
	}
	return usable * playgroundCompactionPercent / 100
}

func playgroundCompactionKeepRecentTokens(contextWindow int) int {
	if contextWindow <= 0 {
		return playgroundCompactionDefaultKeepRecent
	}
	return min(playgroundCompactionDefaultKeepRecent, max(playgroundCompactionMinKeepRecentTokens, contextWindow*playgroundCompactionKeepRecentPercent/100))
}

func playgroundCompactionEstimateMessageTokens(messages []InferenceChatMessage) int {
	tokens := 0
	for _, m := range messages {
		tokens += playgroundCompactionMessageOverheadTokens
		if len(m.Content.Parts) == 0 {
			tokens += playgroundCompactionEstimateTextTokens(m.Content.Text)
		} else {
			for _, part := range m.Content.Parts {
				switch part.Type {
				case "", "text":
					tokens += playgroundCompactionEstimateTextTokens(part.Text)
				case "image_url":
					tokens += playgroundCompactionImageTokens
				default:
					tokens += playgroundCompactionOtherPartTokens
				}
			}
		}
		tokens += playgroundCompactionEstimateTextTokens(m.Reasoning.String())
		for _, tc := range m.ToolCalls {
			tokens += playgroundCompactionToolCallOverheadTokens
			tokens += playgroundCompactionEstimateTextTokens(tc.Function.Name)
			tokens += playgroundCompactionEstimateTextTokens(tc.Function.Arguments)
		}
	}
	return tokens
}

func playgroundCompactionEstimateTextTokens(text string) int {
	return inferencetools.WebFetchEstimateTokens(text)
}

func playgroundCompactionContinuationMessages(summary string, nextRole string) []InferenceChatMessage {
	content := playgroundCompactionPrefixTag + "\n\n" + strings.Trim(summary, "\r\n") + "\n\n" + playgroundCompactionContinuationText
	msgs := []InferenceChatMessage{{
		Role:    "user",
		Content: inferenceChatTextContent(content),
	}}
	if nextRole != "assistant" {
		msgs = append(msgs, InferenceChatMessage{
			Role:    "assistant",
			Content: inferenceChatTextContent(playgroundCompactionAckText),
		})
	}
	return msgs
}

func playgroundCompactionExtractPreviousSummary(messages []InferenceChatMessage, startIdx int) (string, int) {
	if startIdx < 0 || startIdx >= len(messages) || messages[startIdx].Role != "user" {
		return "", startIdx
	}
	text := messages[startIdx].Content.String()
	if !strings.HasPrefix(text, playgroundCompactionPrefixTag) {
		return "", startIdx
	}
	body := strings.Trim(strings.TrimPrefix(text, playgroundCompactionPrefixTag), "\r\n")
	if trimmed, ok := strings.CutSuffix(body, playgroundCompactionContinuationText); ok {
		body = strings.TrimRight(trimmed, "\r\n")
	}
	nextIdx := startIdx + 1
	if nextIdx < len(messages) && messages[nextIdx].Role == "assistant" && strings.TrimSpace(messages[nextIdx].Content.String()) == playgroundCompactionAckText {
		nextIdx++
	}
	return body, nextIdx
}

func playgroundCompactionFindCutIndex(messages []InferenceChatMessage, startIdx int, keepRecentTokens int) int {
	if startIdx < 0 || startIdx >= len(messages) {
		return 0
	}
	groups := make([]int, 0, len(messages)-startIdx)
	for i := startIdx; i < len(messages); i++ {
		if messages[i].Role == "tool" && len(groups) > 0 {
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
	kept := 0
	cutGroup := len(groups) - 1
	for g := len(groups) - 1; g >= 0; g-- {
		gStart := groups[g]
		gEnd := len(messages)
		if g+1 < len(groups) {
			gEnd = groups[g+1]
		}
		kept += playgroundCompactionEstimateMessageTokens(messages[gStart:gEnd])
		cutGroup = g
		if kept >= keepRecentTokens {
			break
		}
	}
	if cutGroup <= 0 {
		return 0
	}
	return groups[cutGroup]
}

func playgroundCompactionFindThreadCutIndex(messages []playgroundChatMessage, startIdx int, keepRecentTokens int) int {
	if startIdx < 0 || startIdx >= len(messages) {
		return 0
	}
	groups := make([]int, 0, len(messages)-startIdx)
	for i := startIdx; i < len(messages); i++ {
		if messages[i].Role == "tool" && len(groups) > 0 {
			continue
		}
		if messages[i].Role == "assistant" && len(groups) > 0 && messages[groups[len(groups)-1]].Role == "user" {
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
	kept := 0
	cutGroup := len(groups) - 1
	for g := len(groups) - 1; g >= 0; g-- {
		gStart := groups[g]
		gEnd := len(messages)
		if g+1 < len(groups) {
			gEnd = groups[g+1]
		}
		for i := gStart; i < gEnd; i++ {
			kept += playgroundCompactionEstimateTextTokens(messages[i].Content) + playgroundCompactionMessageOverheadTokens
		}
		cutGroup = g
		if kept >= keepRecentTokens {
			break
		}
	}
	if cutGroup <= 0 {
		return 0
	}
	return groups[cutGroup]
}

func playgroundCompactionTruncate(text string, maxChars int) string {
	text = strings.TrimRight(text, "\r\n")
	if maxChars <= 0 || len(text) <= maxChars {
		return text
	}
	head := maxChars * 2 / 3
	tail := maxChars - head
	return util.Utf8Truncate(text, head) + "\n...[truncated]...\n" + playgroundCompactionTail(text, tail)
}

func playgroundCompactionTail(text string, maxChars int) string {
	if maxChars <= 0 {
		return ""
	}
	start := len(text) - maxChars
	if start <= 0 {
		return text
	}
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	return text[start:]
}

func playgroundCompactionFormatTranscript(messages []InferenceChatMessage, maxChars int) string {
	var b strings.Builder
	for _, msg := range messages {
		role := strings.ToUpper(strings.TrimSpace(msg.Role))
		if role == "" {
			role = "MESSAGE"
		}
		b.WriteString("### ")
		b.WriteString(role)
		if msg.Name != "" {
			b.WriteString(" (")
			b.WriteString(msg.Name)
			b.WriteString(")")
		}
		b.WriteString("\n")
		limit := playgroundCompactionMaxMessageChars
		if msg.Role == "tool" {
			limit = playgroundCompactionMaxToolChars
		}
		if text := playgroundCompactionTruncate(msg.Content.String(), limit); text != "" {
			b.WriteString(text)
			b.WriteString("\n")
		}
		for _, tc := range msg.ToolCalls {
			b.WriteString("- Tool call `")
			b.WriteString(tc.Function.Name)
			b.WriteString("`: ")
			b.WriteString(playgroundCompactionTruncate(tc.Function.Arguments, playgroundCompactionMaxToolArgumentChars))
			b.WriteString("\n")
		}
		b.WriteString("\n")
	}
	result := strings.TrimRight(b.String(), "\n")
	if maxChars > 0 && len(result) > maxChars {
		head := maxChars / 3
		tail := maxChars - head
		result = util.Utf8Truncate(result, head) + "\n\n...[middle of transcript omitted for compaction budget]...\n\n" + playgroundCompactionTail(result, tail)
	}
	return result
}

func playgroundCompactionSummaryPart(rec playgroundCompactionRecord) playgroundChatMessagePart {
	formatCount := func(n int64) string {
		if n >= 1000000 {
			return fmt.Sprintf("%.1fM", float64(n)/1000000.0)
		}
		if n >= 1000 {
			return fmt.Sprintf("%.1fk", float64(n)/1000.0)
		}
		return fmt.Sprintf("%d", n)
	}
	label := "Context compacted"
	if rec.TokensBefore > 0 && rec.TokensAfter > 0 {
		label = fmt.Sprintf("Context compacted (%s → %s tokens)", formatCount(rec.TokensBefore), formatCount(rec.TokensAfter))
	}
	if rec.UsedPrecompaction {
		label += " (pre-compacted)"
	}
	return playgroundChatMessagePart{
		Kind:    "compaction",
		Summary: label,
		Body:    rec.Summary,
		Status:  "completed",
	}
}

func playgroundLatestCompaction(compactions []playgroundCompactionRecord) (playgroundCompactionRecord, bool) {
	if len(compactions) == 0 {
		return playgroundCompactionRecord{}, false
	}
	return compactions[len(compactions)-1], true
}

func playgroundThreadHistorySliceForRequest(thread playgroundChatThread) ([]playgroundChatMessage, *playgroundCompactionRecord) {
	latest, ok := playgroundLatestCompaction(thread.Compactions)
	if !ok || latest.CutMessageIndex <= 0 {
		return thread.Messages, nil
	}
	cut := min(latest.CutMessageIndex, len(thread.Messages))
	return thread.Messages[cut:], &latest
}

func playgroundInsertCompactionMessages(reqMessages []InferenceChatMessage, rec *playgroundCompactionRecord) []InferenceChatMessage {
	if rec == nil || strings.TrimSpace(rec.Summary) == "" {
		return reqMessages
	}
	insertAt := 0
	if len(reqMessages) > 0 && reqMessages[0].Role == "system" {
		insertAt = 1
	}
	nextRole := ""
	if insertAt < len(reqMessages) {
		nextRole = reqMessages[insertAt].Role
	}
	cont := playgroundCompactionContinuationMessages(rec.Summary, nextRole)
	out := make([]InferenceChatMessage, 0, len(reqMessages)+len(cont))
	out = append(out, reqMessages[:insertAt]...)
	out = append(out, cont...)
	out = append(out, reqMessages[insertAt:]...)
	return out
}

func playgroundChatMessagesToInference(msgs []playgroundChatMessage) []InferenceChatMessage {
	out := make([]InferenceChatMessage, 0, len(msgs))
	for _, m := range msgs {
		if m.Role == "" || (m.Role != "user" && m.Role != "assistant") {
			continue
		}
		if strings.TrimSpace(m.Content) == "" {
			continue
		}
		out = append(out, InferenceChatMessage{
			Role:    m.Role,
			Content: inferenceChatTextContent(m.Content),
		})
	}
	return out
}

func (app *InferencePlaygroundApp) playgroundModelContextWindow(modelId string) int {
	if model, ok := app.modelByName(modelId); ok && model.ContextWindow != nil && *model.ContextWindow > 0 {
		return *model.ContextWindow
	}
	return 0
}

func (app *InferencePlaygroundApp) playgroundRunCompactionLLM(
	ctx context.Context,
	modelId string,
	contextWindow int,
	previousSummary string,
	messages []InferenceChatMessage,
	focus string,
) (string, InferenceChatUsage, error) {
	if len(messages) == 0 && strings.TrimSpace(previousSummary) == "" {
		return "", InferenceChatUsage{}, errors.New("no messages to compact")
	}
	systemPrompt := strings.Join([]string{
		"You are a conversation compaction assistant. Produce a concise, high-signal structured summary so an AI assistant can continue the session seamlessly without re-reading earlier messages or redoing completed work.",
		"Rules:",
		"- Do NOT answer the user's latest question or execute tasks; only summarize the conversation state.",
		"- Preserve exact file paths, commands, error messages, identifiers, URLs, explicit user preferences, and constraints.",
		"- Distinguish clearly between completed work, verified facts, and pending next steps.",
		"- Use the exact Markdown headings below and keep bullets dense and factual:",
		"  ## Goal & Constraints",
		"  ## Progress & Completed Work",
		"  ## Key Decisions & Findings",
		"  ## Files & Workspace State",
		"  ## Next Steps & Open Questions",
	}, "\n")

	maxTranscriptChars := playgroundCompactionMaxTranscriptChars
	if usable := playgroundCompactionUsableWindow(contextWindow, playgroundCompactionMaxOutputTokens); usable > 0 {
		maxTranscriptChars = max(playgroundCompactionMinTranscriptChars, usable*playgroundCompactionTranscriptCharsPerToken)
	}

	var userPrompt strings.Builder
	if strings.TrimSpace(previousSummary) != "" {
		userPrompt.WriteString("Existing compacted summary from earlier in this conversation (update and merge this with the new turns below without losing still-relevant facts, files, or constraints):\n\n")
		userPrompt.WriteString(strings.TrimSpace(previousSummary))
		userPrompt.WriteString("\n\n---\n\nNew conversation turns to fold into the summary:\n\n")
	} else {
		userPrompt.WriteString("Summarize the following conversation turns into the structured format:\n\n")
	}
	userPrompt.WriteString(playgroundCompactionFormatTranscript(messages, maxTranscriptChars))
	if strings.TrimSpace(focus) != "" {
		userPrompt.WriteString("\n\n---\n\nAdditional user focus instructions (prioritize preserving details related to this):\n")
		userPrompt.WriteString(strings.TrimSpace(focus))
	}

	req := InferenceChatRequest{
		Model:               modelId,
		MaxCompletionTokens: util.OptValue(playgroundCompactionMaxOutputTokens),
		Stream:              true,
		StreamOptions:       util.OptValue(InferenceChatStreamOptions{IncludeUsage: true}),
		Messages: []InferenceChatMessage{
			{Role: "system", Content: inferenceChatTextContent(systemPrompt)},
			{Role: "user", Content: inferenceChatTextContent(userPrompt.String())},
		},
	}

	var streamStatus inferenceChatStreamStatus
	chunks, httpErr := inferenceChatStreaming(inferenceAuditSource(ctx, "playground-compaction"), app.walletOwner(), app.tokenUsername(), req, &streamStatus)
	if httpErr != nil {
		return "", InferenceChatUsage{}, errors.New(httpErr.Why)
	}
	var out strings.Builder
	var usage InferenceChatUsage
	finishReason := ""
	for chunk := range chunks {
		if chunk.Usage.TotalTokens > 0 || chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0 {
			usage = chunk.Usage
		}
		if len(chunk.Choices) > 0 {
			choice := chunk.Choices[0]
			out.WriteString(choice.Delta.Content)
			if choice.FinishReason != "" {
				finishReason = choice.FinishReason
			}
		}
	}
	if streamStatus.Error != nil {
		return "", usage, errors.New(streamStatus.Error.Why)
	}
	if ctx.Err() != nil || (finishReason != "stop" && (finishReason != "" || !streamStatus.Done)) {
		return "", usage, errors.New("compaction stream did not complete")
	}
	summary := strings.TrimSpace(out.String())
	if summary == "" {
		return "", usage, errors.New("compaction produced an empty summary")
	}
	return summary, usage, nil
}

func (app *InferencePlaygroundApp) playgroundSetCompactingLocked(threadId string, active bool, status string) {
	if active {
		app.threadCompacting[threadId] = true
		app.threadCompactionStatus[threadId] = status
	} else {
		delete(app.threadCompacting, threadId)
		delete(app.threadCompactionStatus, threadId)
	}
	app.hubBroadcastCompactionStatusLocked(threadId)
}

func (app *InferencePlaygroundApp) playgroundStartBackgroundCompactionLocked(threadId string, modelId string) {
	contextWindow := app.playgroundModelContextWindow(modelId)
	preThreshold := playgroundCompactionPreThreshold(contextWindow, playgroundCompactionMaxOutputTokens)
	if preThreshold <= 0 {
		return
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || len(thread.Messages) < 3 {
		return
	}
	if thread.LastQuery.Input < int64(preThreshold) {
		return
	}
	startIdx := 0
	prevSummary := ""
	if latest, has := playgroundLatestCompaction(thread.Compactions); has {
		startIdx = latest.CutMessageIndex
		prevSummary = latest.Summary
	}
	keepRecent := playgroundCompactionKeepRecentTokens(contextWindow)
	cutIdx := playgroundCompactionFindThreadCutIndex(thread.Messages, startIdx, keepRecent)
	if cutIdx <= startIdx {
		return
	}
	if existing, exists := app.pendingCompactions[threadId]; exists && existing != nil {
		if existing.cutIndex == cutIdx && existing.modelId == modelId {
			select {
			case <-existing.done:
				if existing.errText == "" {
					return
				}
			default:
				return
			}
		}
		existing.cancel()
		delete(app.pendingCompactions, threadId)
	}

	slice := playgroundChatMessagesToInference(thread.Messages[startIdx:cutIdx])
	if len(slice) == 0 {
		return
	}
	bgCtx, cancel := context.WithTimeout(app.hubCtx, playgroundCompactionTimeout)
	pending := &playgroundPendingCompaction{
		threadId:   threadId,
		modelId:    modelId,
		cutIndex:   cutIdx,
		tokensFrom: thread.LastQuery.Input,
		done:       make(chan struct{}),
		cancel:     cancel,
	}
	app.pendingCompactions[threadId] = pending

	go func() {
		defer close(pending.done)
		defer cancel()
		summary, usage, err := app.playgroundRunCompactionLLM(bgCtx, modelId, contextWindow, prevSummary, slice, "")
		if err != nil {
			pending.errText = err.Error()
			return
		}
		pending.summary = summary
		pending.usage = usage
	}()
}

func (app *InferencePlaygroundApp) playgroundMaybeCompactBeforeTurn(ctx context.Context, threadId string, modelId string, trigger string, focus string) bool {
	app.mu.Lock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		app.mu.Unlock()
		return false
	}
	contextWindow := app.playgroundModelContextWindow(modelId)
	threshold := playgroundCompactionThreshold(contextWindow, playgroundCompactionMaxOutputTokens)
	if trigger != "manual" && (threshold <= 0 || thread.LastQuery.Input < int64(threshold)) {
		app.mu.Unlock()
		return false
	}
	startIdx := 0
	prevSummary := ""
	if latest, has := playgroundLatestCompaction(thread.Compactions); has {
		startIdx = latest.CutMessageIndex
		prevSummary = latest.Summary
	}
	keepRecent := playgroundCompactionKeepRecentTokens(contextWindow)
	if trigger == "manual" {
		keepRecent = keepRecent / 2
	}
	cutIdx := playgroundCompactionFindThreadCutIndex(thread.Messages, startIdx, keepRecent)
	if cutIdx <= startIdx {
		if trigger == "manual" && len(thread.Messages) > startIdx {
			cutIdx = len(thread.Messages)
		} else {
			app.mu.Unlock()
			return false
		}
	}
	tokensBefore := thread.LastQuery.Input
	revision := thread.Revision
	pending := app.pendingCompactions[threadId]
	if pending != nil {
		usable := trigger != "manual" && pending.cutIndex >= cutIdx && pending.modelId == modelId
		if !usable {
			pending.cancel()
			delete(app.pendingCompactions, threadId)
			pending = nil
		} else {
			delete(app.pendingCompactions, threadId)
		}
	}
	slice := playgroundChatMessagesToInference(thread.Messages[startIdx:cutIdx])
	app.playgroundSetCompactingLocked(threadId, true, "Compacting conversation context...")
	app.mu.Unlock()

	defer func() {
		app.mu.Lock()
		app.playgroundSetCompactingLocked(threadId, false, "")
		app.mu.Unlock()
	}()

	var summary string
	var usage InferenceChatUsage
	usedPre := false
	if pending != nil {
		select {
		case <-pending.done:
			if pending.errText == "" && pending.summary != "" {
				summary = pending.summary
				usage = pending.usage
				cutIdx = pending.cutIndex
				usedPre = true
			}
		case <-ctx.Done():
			return false
		}
	}
	if summary == "" {
		var err error
		summary, usage, err = app.playgroundRunCompactionLLM(ctx, modelId, contextWindow, prevSummary, slice, focus)
		if err != nil {
			app.mu.Lock()
			app.hubBroadcastNoticeLocked(threadId, 2, "Compaction failed: "+err.Error())
			app.mu.Unlock()
			return false
		}
	}

	app.mu.Lock()
	defer app.mu.Unlock()
	thread, ok = app.threadByIdLocked(threadId)
	if !ok || thread.Revision != revision {
		return false
	}
	tokensAfter := int64(playgroundCompactionEstimateTextTokens(summary))
	for i := cutIdx; i < len(thread.Messages); i++ {
		tokensAfter += int64(playgroundCompactionEstimateTextTokens(thread.Messages[i].Content))
	}
	rec := playgroundCompactionRecord{
		CutMessageIndex:   cutIdx,
		Summary:           summary,
		Trigger:           trigger,
		CreatedAt:         playgroundFormatTime(time.Now().UnixMilli()),
		TokensBefore:      tokensBefore,
		TokensAfter:       tokensAfter,
		UsedPrecompaction: usedPre,
	}
	thread.Compactions = append(thread.Compactions, rec)
	thread.ModelContext = nil
	app.addUsageToThreadLocked(thread, usage)
	thread.LastQuery = InferencePlaygroundTokenUsage{Input: tokensAfter, Reported: 1}
	thread.Revision++
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	app.threadOrderInsertLocked(threadId)
	app.hubBroadcastCompactionAddedLocked(threadId, thread.Revision, rec)
	app.hubBroadcastUsageLocked(threadId, thread.Usage, thread.LastQuery)
	app.signalFlush()
	return true
}

func (app *InferencePlaygroundApp) playgroundHandleCompactionSlashCommandLocked(threadId string, modelId string, prompt string) bool {
	trimmed := strings.TrimSpace(prompt)
	if trimmed != "/compact" && !strings.HasPrefix(trimmed, "/compact ") {
		return false
	}
	focus := strings.TrimSpace(strings.TrimPrefix(trimmed, "/compact"))
	go func() {
		ctx, cancel := context.WithTimeout(app.hubCtx, playgroundCompactionTimeout)
		defer cancel()
		if !app.playgroundMaybeCompactBeforeTurn(ctx, threadId, modelId, "manual", focus) {
			app.mu.Lock()
			app.hubBroadcastNoticeLocked(threadId, 0, "Nothing to compact in this thread yet.")
			app.mu.Unlock()
		}
	}()
	return true
}
