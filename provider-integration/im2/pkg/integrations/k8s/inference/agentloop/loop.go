package agentloop

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

type AgentDoomLoopTracker struct {
	lastSig string
	streak  int
}

func AgentToolCallSignature(name string, rawArgs string) string {
	name = strings.TrimSpace(name)
	trimmed := strings.TrimSpace(rawArgs)
	if trimmed != "" {
		var parsed any
		if json.Unmarshal([]byte(trimmed), &parsed) == nil {
			if canonical, err := json.Marshal(parsed); err == nil {
				trimmed = string(canonical)
			}
		}
	}
	return name + "\x00" + trimmed
}

func AgentToolBatchSignature(calls []AgentChatToolCall) string {
	parts := make([]string, len(calls))
	for i, call := range calls {
		parts[i] = AgentToolCallSignature(call.Function.Name, call.Function.Arguments)
	}
	return strings.Join(parts, "\n")
}

func (t *AgentDoomLoopTracker) RecordSignature(sig string) int {
	if sig == "" {
		t.lastSig = ""
		t.streak = 0
		return 0
	}
	if sig == t.lastSig {
		t.streak++
		return t.streak
	}
	t.lastSig = sig
	t.streak = 1
	return 1
}

type AgentLoopDeps struct {
	MaxIterations       int
	ContextWindow       int
	StreamChat          func(ctx context.Context, req AgentChatRequest, onChunk func(AgentChatStreamChunk)) error
	PrepareIteration    func(ctx context.Context, req *AgentChatRequest)
	CheckWebFetchAccess func(ctx context.Context, url string) string
	ExecuteTool         func(ctx context.Context, call AgentChatToolCall) AgentToolResult
	OnDelta             func(contentDelta string, reasoningDelta string, outputTokens int64)
	OnSealReasoning     func(segment string)
	OnSealText          func(text string)
	OnToolPart          func(part AgentMessagePart)
	OnExtraPart         func(part AgentMessagePart)
	OnCompaction        func(ev AgentCompactionEvent)
	OnUsage             func(usage AgentChatUsage, lastUsage AgentChatUsage)
	OnCheckpoint        func(ctx context.Context, content string, reasoning string, usage AgentChatUsage, lastUsage AgentChatUsage)
	ShouldStopAfterTool func(call AgentChatToolCall, result AgentToolResult) bool
}

type agentBackgroundCompaction struct {
	cancel       context.CancelFunc
	done         chan struct{}
	cutIdx       int
	tokensBefore int64
	summary      string
	usage        AgentChatUsage
	err          error
}

type agentStreamingToolCall struct {
	Id        string
	Type      string
	Name      string
	Arguments strings.Builder
}

func AgentLoopRun(ctx context.Context, deps AgentLoopDeps, request *AgentChatRequest) AgentLoopOutcome {
	maxIter := deps.MaxIterations

	var contentBuilder strings.Builder
	var iterationContent strings.Builder
	var reasoningBuilder strings.Builder
	var reasoningSegment strings.Builder
	var usageSeen AgentChatUsage
	var lastUsage AgentChatUsage
	var doomLoop AgentDoomLoopTracker
	forceFinal := false
	firstTokenAt := int64(0)
	generationMs := int64(0)
	compactionsThisTurn := 0
	lastUsageMsgCount := 0
	retriedOverflow := false
	var bgCompact *agentBackgroundCompaction
	defer func() {
		if bgCompact != nil {
			bgCompact.cancel()
		}
	}()

	estimateCurrentTokens := func() int {
		if lastUsage.PromptTokens > 0 && lastUsageMsgCount > 0 && lastUsageMsgCount <= len(request.Messages) {
			total := int(lastUsage.PromptTokens + lastUsage.CompletionTokens)
			if len(request.Messages) > lastUsageMsgCount {
				total += AgentCompactionEstimateMessagesTokens(request.Messages[lastUsageMsgCount:])
			}
			return total
		}
		return AgentCompactionEstimateRequestTokens(request)
	}

	applyCompaction := func(trigger string, keepRecent int, tokensBefore int64) bool {
		sysCount := 0
		if len(request.Messages) > 0 && request.Messages[0].Role == "system" {
			sysCount = 1
		}
		var summary string
		var cutIdx int
		var compUsage AgentChatUsage
		usedPre := false

		if bgCompact != nil {
			pending := bgCompact
			bgCompact = nil
			select {
			case <-pending.done:
			case <-ctx.Done():
				pending.cancel()
				return false
			}
			pending.cancel()
			if pending.err == nil && pending.summary != "" && pending.cutIdx > sysCount && pending.cutIdx <= len(request.Messages) {
				summary = pending.summary
				cutIdx = pending.cutIdx
				compUsage = pending.usage
				usedPre = true
			}
		}

		if summary == "" {
			prevSummary, contentStart := AgentCompactionExtractPreviousSummary(request.Messages, sysCount)
			cutIdx = AgentCompactionFindCutIndex(request.Messages, contentStart, keepRecent)
			if cutIdx <= contentStart {
				return false
			}
			var compErr error
			summary, compUsage, compErr = AgentCompactionSummarize(
				ctx,
				deps.StreamChat,
				request.Model,
				deps.ContextWindow,
				prevSummary,
				request.Messages[contentStart:cutIdx],
				"",
			)
			if compErr != nil || summary == "" {
				return false
			}
		}

		tail := request.Messages[cutIdx:]
		nextRole := ""
		if len(tail) > 0 {
			nextRole = tail[0].Role
		}
		rebuilt := make([]AgentChatMessage, 0, sysCount+2+len(tail))
		if sysCount > 0 {
			rebuilt = append(rebuilt, request.Messages[0])
		}
		rebuilt = append(rebuilt, AgentCompactionContinuationMessages(summary, nextRole)...)
		rebuilt = append(rebuilt, tail...)
		request.Messages = rebuilt

		usageSeen = AgentChatUsageAdd(usageSeen, compUsage)
		lastUsage = AgentChatUsage{}
		lastUsageMsgCount = 0
		compactionsThisTurn++

		ev := AgentCompactionEvent{
			Trigger:           trigger,
			Summary:           summary,
			TokensBefore:      tokensBefore,
			TokensAfter:       int64(AgentCompactionEstimateRequestTokens(request)),
			UsedPrecompaction: usedPre,
			Usage:             compUsage,
		}
		if deps.OnCompaction != nil {
			deps.OnCompaction(ev)
		} else if deps.OnExtraPart != nil {
			deps.OnExtraPart(AgentCompactionSummaryPart(ev))
		}
		if deps.OnUsage != nil && ev.TokensAfter > 0 {
			deps.OnUsage(usageSeen, AgentChatUsage{PromptTokens: ev.TokensAfter, TotalTokens: ev.TokensAfter})
		}
		return true
	}

	maybeStartBgCompaction := func(currentTokens int) {
		if bgCompact != nil || deps.ContextWindow <= 0 || compactionsThisTurn >= AgentCompactionMaxPerTurn {
			return
		}
		preThreshold := AgentCompactionPreThreshold(deps.ContextWindow, request.MaxCompletionTokens)
		if preThreshold <= 0 || currentTokens < preThreshold {
			return
		}
		sysCount := 0
		if len(request.Messages) > 0 && request.Messages[0].Role == "system" {
			sysCount = 1
		}
		prevSummary, contentStart := AgentCompactionExtractPreviousSummary(request.Messages, sysCount)
		keepRecent := AgentCompactionKeepRecentTokens(deps.ContextWindow)
		cutIdx := AgentCompactionFindCutIndex(request.Messages, contentStart, keepRecent)
		if cutIdx <= contentStart {
			return
		}
		snapshot := append([]AgentChatMessage(nil), request.Messages[contentStart:cutIdx]...)
		bgCtx, bgCancel := context.WithCancel(ctx)
		pending := &agentBackgroundCompaction{
			cancel:       bgCancel,
			done:         make(chan struct{}),
			cutIdx:       cutIdx,
			tokensBefore: int64(currentTokens),
		}
		bgCompact = pending
		model := request.Model
		contextWindow := deps.ContextWindow
		go func() {
			defer close(pending.done)
			pending.summary, pending.usage, pending.err = AgentCompactionSummarize(
				bgCtx,
				deps.StreamChat,
				model,
				contextWindow,
				prevSummary,
				snapshot,
				"",
			)
		}()
	}

	sealReasoning := func() {
		segment := strings.TrimLeft(reasoningSegment.String(), "\n")
		reasoningSegment.Reset()
		if strings.TrimSpace(segment) == "" {
			return
		}
		if deps.OnSealReasoning != nil {
			deps.OnSealReasoning(segment)
		}
	}

	sealText := func() {
		segment := strings.TrimSpace(iterationContent.String())
		iterationContent.Reset()
		if segment == "" {
			return
		}
		if deps.OnSealText != nil {
			deps.OnSealText(segment)
		}
	}

	for iteration := 0; maxIter <= 0 || iteration < maxIter; iteration++ {
		if ctx.Err() != nil {
			sealReasoning()
			return AgentLoopOutcome{
				Content:      strings.TrimSpace(contentBuilder.String()),
				Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
				Usage:        usageSeen,
				LastUsage:    lastUsage,
				FirstTokenAt: firstTokenAt,
				GenerationMs: generationMs,
				Stopped:      true,
			}
		}

		if deps.PrepareIteration != nil {
			deps.PrepareIteration(ctx, request)
		}

		if maxIter > 0 && iteration == maxIter-1 {
			request.Messages = append(request.Messages, AgentChatMessage{
				Role:    "system",
				Content: AgentTextContent("This is the last iteration of this turn. You MUST provide a final answer now and must not call any tools."),
			})
			request.ToolChoice = "none"
			forceFinal = true
		} else if forceFinal {
			request.ToolChoice = "none"
		}

		AgentPruneToolHistory(request, deps.ContextWindow)

		if deps.ContextWindow > 0 && compactionsThisTurn < AgentCompactionMaxPerTurn {
			currentTokens := estimateCurrentTokens()
			hardThreshold := AgentCompactionThreshold(deps.ContextWindow, request.MaxCompletionTokens)
			if hardThreshold > 0 && currentTokens >= hardThreshold {
				applyCompaction("auto", AgentCompactionKeepRecentTokens(deps.ContextWindow), int64(currentTokens))
			} else {
				maybeStartBgCompaction(currentTokens)
			}
		}

		toolCallsByIndex := map[int]*agentStreamingToolCall{}
		toolCallOrder := []int{}
		streamUsage := AgentChatUsage{}
		firstChunkAt := time.Time{}
		var iterText strings.Builder
		var iterReasoning strings.Builder

		err := deps.StreamChat(ctx, *request, func(chunk AgentChatStreamChunk) {
			if chunk.Usage.TotalTokens > 0 || chunk.Usage.CompletionTokens > 0 || chunk.Usage.PromptTokens > 0 {
				streamUsage = chunk.Usage
				lastUsage = streamUsage
				if deps.OnUsage != nil {
					deps.OnUsage(AgentChatUsageAdd(usageSeen, streamUsage), lastUsage)
				}
			}
			if firstChunkAt.IsZero() && len(chunk.Choices) > 0 {
				firstChunkAt = time.Now()
			}
			if len(chunk.Choices) == 0 {
				return
			}
			choice := chunk.Choices[0]
			if firstTokenAt == 0 {
				firstTokenAt = time.Now().UnixMilli()
			}
			contentDelta := choice.Delta.Content
			reasoningDelta := choice.Delta.Reasoning
			for _, tcDelta := range choice.Delta.ToolCalls {
				call := toolCallsByIndex[tcDelta.Index]
				if call == nil {
					call = &agentStreamingToolCall{}
					toolCallsByIndex[tcDelta.Index] = call
					toolCallOrder = append(toolCallOrder, tcDelta.Index)
				}
				if tcDelta.Id != "" {
					call.Id = tcDelta.Id
				}
				if tcDelta.Type != "" {
					call.Type = tcDelta.Type
				}
				if tcDelta.Function != nil {
					if tcDelta.Function.Name != "" {
						call.Name = tcDelta.Function.Name
					}
					if tcDelta.Function.Arguments != "" {
						call.Arguments.WriteString(tcDelta.Function.Arguments)
					}
				}
			}
			if contentDelta == "" && reasoningDelta == "" {
				return
			}
			if firstTokenAt == 0 {
				firstTokenAt = time.Now().UnixMilli()
			}
			if contentDelta != "" {
				contentBuilder.WriteString(contentDelta)
				iterationContent.WriteString(contentDelta)
				iterText.WriteString(contentDelta)
			}
			if reasoningDelta != "" {
				reasoningBuilder.WriteString(reasoningDelta)
				reasoningSegment.WriteString(reasoningDelta)
				iterReasoning.WriteString(reasoningDelta)
			}
			usageForUI := AgentChatUsageAdd(usageSeen, lastUsage)
			if deps.OnDelta != nil {
				deps.OnDelta(contentDelta, reasoningDelta, usageForUI.CompletionTokens)
			}
		})
		usageSeen = AgentChatUsageAdd(usageSeen, streamUsage)
		if streamUsage.PromptTokens > 0 || streamUsage.TotalTokens > 0 {
			lastUsageMsgCount = len(request.Messages)
		}
		if !firstChunkAt.IsZero() {
			generationMs += time.Since(firstChunkAt).Milliseconds()
		}
		sealReasoning()
		sealText()

		if err != nil {
			if AgentCompactionIsContextOverflowError(err) && !retriedOverflow && compactionsThisTurn < AgentCompactionMaxPerTurn && deps.ContextWindow > 0 {
				retriedOverflow = true
				before := int64(estimateCurrentTokens())
				keepRecent := AgentCompactionKeepRecentTokens(deps.ContextWindow) / 2
				if !applyCompaction("overflow", keepRecent, before) {
					applyCompaction("overflow", 0, before)
				}
				continue
			}
			return AgentLoopOutcome{
				Content:      strings.TrimSpace(contentBuilder.String()),
				Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
				Usage:        usageSeen,
				LastUsage:    lastUsage,
				FirstTokenAt: firstTokenAt,
				GenerationMs: generationMs,
				Err:          err,
			}
		}
		retriedOverflow = false

		if len(toolCallOrder) == 0 || forceFinal {
			return AgentLoopOutcome{
				Content:      strings.TrimSpace(contentBuilder.String()),
				Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
				Usage:        usageSeen,
				LastUsage:    lastUsage,
				FirstTokenAt: firstTokenAt,
				GenerationMs: generationMs,
			}
		}

		if ctx.Err() != nil {
			return AgentLoopOutcome{
				Content:      strings.TrimSpace(contentBuilder.String()),
				Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
				Usage:        usageSeen,
				LastUsage:    lastUsage,
				FirstTokenAt: firstTokenAt,
				GenerationMs: generationMs,
				Stopped:      true,
			}
		}

		toolCalls := agentCollectToolCalls(toolCallsByIndex, toolCallOrder)
		request.Messages = append(request.Messages, AgentChatMessage{
			Role:             "assistant",
			Content:          AgentTextContent(iterText.String()),
			ReasoningContent: iterReasoning.String(),
			ToolCalls:        toolCalls,
		})

		streak := doomLoop.RecordSignature(AgentToolBatchSignature(toolCalls))
		if streak >= AgentDoomLoopThreshold {
			for _, call := range toolCalls {
				errMsg := fmt.Sprintf("Doom-loop protection: repeated identical call to %q %d times in a row. Stop repeating the same call, try a different approach, or explain what is blocking you.", call.Function.Name, streak)
				result := AgentToolResult{
					Message: AgentToolError(call.Id, errMsg),
					Error:   errMsg,
				}
				if deps.OnToolPart != nil {
					deps.OnToolPart(AgentToolChatPart(call, AgentToolStatus(result), AgentToolPartBody(call, result)))
				}
				request.Messages = append(request.Messages, result.Message)
			}
			if streak > AgentDoomLoopThreshold {
				request.Messages = append(request.Messages, AgentChatMessage{
					Role:    "system",
					Content: AgentTextContent("Doom-loop protection: repeated identical tool call detected again. Provide a final answer now explaining what happened and do not call any tools."),
				})
				request.ToolChoice = "none"
				forceFinal = true
			}
			if deps.OnCheckpoint != nil {
				deps.OnCheckpoint(ctx, strings.TrimSpace(contentBuilder.String()), strings.TrimSpace(reasoningBuilder.String()), usageSeen, lastUsage)
			}
			continue
		}

		stoppedEarly := agentRunToolBatch(ctx, deps, request, toolCalls)
		if deps.OnCheckpoint != nil {
			deps.OnCheckpoint(ctx, strings.TrimSpace(contentBuilder.String()), strings.TrimSpace(reasoningBuilder.String()), usageSeen, lastUsage)
		}
		if stoppedEarly {
			return AgentLoopOutcome{
				Content:      strings.TrimSpace(contentBuilder.String()),
				Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
				Usage:        usageSeen,
				LastUsage:    lastUsage,
				FirstTokenAt: firstTokenAt,
				GenerationMs: generationMs,
				Stopped:      true,
			}
		}
	}

	sealReasoning()
	content := strings.TrimSpace(contentBuilder.String())
	if content == "" {
		content = "Tool call limit reached before a final answer was produced."
		iterationContent.WriteString(content)
		if deps.OnDelta != nil {
			deps.OnDelta(content, "", usageSeen.CompletionTokens)
		}
	}
	sealText()
	return AgentLoopOutcome{
		Content:      content,
		Reasoning:    strings.TrimSpace(reasoningBuilder.String()),
		Usage:        usageSeen,
		LastUsage:    lastUsage,
		FirstTokenAt: firstTokenAt,
		GenerationMs: generationMs,
	}
}

func agentCollectToolCalls(callsByIndex map[int]*agentStreamingToolCall, order []int) []AgentChatToolCall {
	result := make([]AgentChatToolCall, 0, len(order))
	for _, index := range order {
		call := callsByIndex[index]
		if call == nil {
			continue
		}
		callType := call.Type
		if callType == "" {
			callType = "function"
		}
		result = append(result, AgentChatToolCall{
			Id:   call.Id,
			Type: callType,
			Function: AgentChatToolCallFunction{
				Name:      call.Name,
				Arguments: call.Arguments.String(),
			},
		})
	}
	return result
}

const agentReadOnlyToolConcurrency = 8

func agentToolIsReadOnlyParallel(name string) bool {
	switch strings.TrimSpace(name) {
	case AgentToolNameRead, AgentToolNameGlob, AgentToolNameGrep:
		return true
	default:
		return false
	}
}

func agentRunToolBatch(ctx context.Context, deps AgentLoopDeps, request *AgentChatRequest, calls []AgentChatToolCall) bool {
	for start := 0; start < len(calls); {
		if ctx.Err() != nil {
			return true
		}
		end := start + 1
		firstName := strings.TrimSpace(calls[start].Function.Name)
		isWebFetch := firstName == AgentToolNameWebFetch
		isReadOnly := agentToolIsReadOnlyParallel(firstName)
		if isWebFetch {
			for end < len(calls) && strings.TrimSpace(calls[end].Function.Name) == AgentToolNameWebFetch {
				end++
			}
		} else if isReadOnly {
			for end < len(calls) && agentToolIsReadOnlyParallel(calls[end].Function.Name) {
				end++
			}
		}
		group := calls[start:end]
		results := make([]AgentToolResult, len(group))
		ready := make([]bool, len(group))
		budget := 0
		if isWebFetch {
			budget = AgentWebFetchBudget(request, deps.ContextWindow, len(group))
		}

		for i, call := range group {
			if deps.OnToolPart != nil {
				deps.OnToolPart(AgentToolChatPart(call, "running", ""))
			}
			errMsg := ""
			if ctx.Err() != nil {
				errMsg = "tool call cancelled"
			} else if isWebFetch && budget < 128 {
				errMsg = "not enough model context remains for web content; answer using existing results"
			} else if isWebFetch && deps.CheckWebFetchAccess != nil {
				var args struct {
					URL string `json:"url"`
				}
				_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
				errMsg = deps.CheckWebFetchAccess(ctx, strings.TrimSpace(args.URL))
			}
			if errMsg != "" {
				results[i] = AgentToolResult{Message: AgentToolError(call.Id, errMsg), Error: errMsg}
			} else {
				ready[i] = true
			}
		}

		var wait sync.WaitGroup
		workers := 1
		if isWebFetch {
			workers = min(AgentWebFetchConcurrency, len(group))
		} else if isReadOnly {
			workers = min(agentReadOnlyToolConcurrency, len(group))
		}
		for worker := 0; worker < workers; worker++ {
			wait.Add(1)
			go func(worker int) {
				defer wait.Done()
				for i := worker; i < len(group); i += workers {
					if !ready[i] {
						continue
					}
					call := group[i]
					if ctx.Err() != nil {
						results[i] = AgentToolResult{Message: AgentToolError(call.Id, "tool call cancelled"), Error: "tool call cancelled"}
						continue
					}
					if isWebFetch {
						call = AgentWebFetchLimitCall(call, budget)
					}
					results[i] = deps.ExecuteTool(ctx, call)
				}
			}(worker)
		}
		wait.Wait()

		for i, result := range results {
			if deps.OnToolPart != nil {
				deps.OnToolPart(AgentToolChatPart(group[i], AgentToolStatus(result), AgentToolPartBody(group[i], result)))
			}
			for _, extra := range result.Parts {
				if deps.OnExtraPart != nil {
					deps.OnExtraPart(extra)
				}
			}
			request.Messages = append(request.Messages, result.Message)
			if deps.ShouldStopAfterTool != nil && deps.ShouldStopAfterTool(group[i], result) {
				return true
			}
		}
		start = end
	}
	return false
}
