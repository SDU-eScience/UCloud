package agentloop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"ucloud.dk/pkg/integrations/k8s/inference/tools"
)

const (
	AgentCompactionPrePercent         = 70
	AgentCompactionPercent            = 80
	AgentCompactionDefaultKeepRecent  = 20000
	AgentCompactionKeepRecentPercent  = 15
	AgentCompactionMaxOutputTokens    = 4096
	AgentCompactionMaxPerTurn         = 3
	AgentCompactionPrefixTag          = "[Conversation compacted — prior context summary]"
	AgentCompactionAckText            = "Understood. I will continue seamlessly using this compacted context."
	agentCompactionMaxMessageChars    = 16000
	agentCompactionMaxToolOutputChars = 8000
	agentCompactionMinReserveTokens   = 4096
)

type AgentCompactionRecord struct {
	CutMessageIndex   int    `json:"cutMessageIndex"`
	Summary           string `json:"summary"`
	Trigger           string `json:"trigger,omitempty"`
	CreatedAt         string `json:"createdAt,omitempty"`
	TokensBefore      int64  `json:"tokensBefore,omitempty"`
	TokensAfter       int64  `json:"tokensAfter,omitempty"`
	UsedPrecompaction bool   `json:"usedPrecompaction,omitempty"`
}

type AgentCompactionEvent struct {
	Trigger           string
	Summary           string
	TokensBefore      int64
	TokensAfter       int64
	UsedPrecompaction bool
	Usage             AgentChatUsage
}

func AgentCompactionUsableWindow(contextWindow int, maxCompletionTokens int64) int {
	if contextWindow <= 0 {
		return 0
	}
	reserve := int(max(int64(agentCompactionMinReserveTokens), maxCompletionTokens))
	maxReserve := contextWindow / 4
	if maxReserve > 0 && reserve > maxReserve {
		reserve = maxReserve
	}
	return max(0, contextWindow-reserve)
}

func AgentCompactionPreThreshold(contextWindow int, maxCompletionTokens int64) int {
	usable := AgentCompactionUsableWindow(contextWindow, maxCompletionTokens)
	if usable <= 0 {
		return 0
	}
	return usable * AgentCompactionPrePercent / 100
}

func AgentCompactionThreshold(contextWindow int, maxCompletionTokens int64) int {
	usable := AgentCompactionUsableWindow(contextWindow, maxCompletionTokens)
	if usable <= 0 {
		return 0
	}
	return usable * AgentCompactionPercent / 100
}

func AgentCompactionKeepRecentTokens(contextWindow int) int {
	if contextWindow <= 0 {
		return AgentCompactionDefaultKeepRecent
	}
	pct := contextWindow * AgentCompactionKeepRecentPercent / 100
	return min(AgentCompactionDefaultKeepRecent, max(2048, pct))
}

func AgentCompactionEstimateRequestTokens(req *AgentChatRequest) int {
	if req == nil {
		return 0
	}
	encoded, err := json.Marshal(req)
	if err != nil {
		return 0
	}
	return tools.WebFetchEstimateTokens(string(encoded))
}

func AgentCompactionEstimateMessagesTokens(messages []AgentChatMessage) int {
	if len(messages) == 0 {
		return 0
	}
	encoded, err := json.Marshal(messages)
	if err != nil {
		return 0
	}
	return tools.WebFetchEstimateTokens(string(encoded))
}

func AgentCompactionContinuationMessages(summary string, nextRole string) []AgentChatMessage {
	content := AgentCompactionPrefixTag + "\n\n" + strings.TrimSpace(summary) + "\n\nContinue the conversation seamlessly using the context above."
	msgs := []AgentChatMessage{
		{
			Role:    "user",
			Content: AgentTextContent(content),
		},
	}
	if nextRole != "assistant" {
		msgs = append(msgs, AgentChatMessage{
			Role:    "assistant",
			Content: AgentTextContent(AgentCompactionAckText),
		})
	}
	return msgs
}

func AgentCompactionExtractPreviousSummary(messages []AgentChatMessage, startIdx int) (string, int) {
	if startIdx < 0 || startIdx >= len(messages) {
		return "", startIdx
	}
	msg := messages[startIdx]
	if msg.Role != "user" {
		return "", startIdx
	}
	text := msg.Content.String()
	if !strings.HasPrefix(text, AgentCompactionPrefixTag) {
		return "", startIdx
	}
	body := strings.TrimPrefix(text, AgentCompactionPrefixTag)
	body = strings.TrimSuffix(strings.TrimSpace(body), "Continue the conversation seamlessly using the context above.")
	body = strings.TrimSpace(body)
	nextIdx := startIdx + 1
	if nextIdx < len(messages) && messages[nextIdx].Role == "assistant" && strings.TrimSpace(messages[nextIdx].Content.String()) == AgentCompactionAckText {
		nextIdx++
	}
	return body, nextIdx
}

func AgentCompactionFindCutIndex(messages []AgentChatMessage, startIdx int, keepRecentTokens int) int {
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
	keptTokens := 0
	cutGroup := len(groups) - 1
	for g := len(groups) - 1; g >= 0; g-- {
		gStart := groups[g]
		gEnd := len(messages)
		if g+1 < len(groups) {
			gEnd = groups[g+1]
		}
		keptTokens += AgentCompactionEstimateMessagesTokens(messages[gStart:gEnd])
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

func agentCompactionTruncateText(text string, maxChars int) string {
	text = strings.TrimSpace(text)
	if maxChars <= 0 || len(text) <= maxChars {
		return text
	}
	head := maxChars * 2 / 3
	tail := maxChars - head
	return text[:head] + "\n...[truncated]...\n" + text[len(text)-tail:]
}

func AgentCompactionFormatTranscript(messages []AgentChatMessage, maxChars int) string {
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
		limit := agentCompactionMaxMessageChars
		if msg.Role == "tool" {
			limit = agentCompactionMaxToolOutputChars
		}
		if text := agentCompactionTruncateText(msg.Content.String(), limit); text != "" {
			b.WriteString(text)
			b.WriteString("\n")
		}
		for _, tc := range msg.ToolCalls {
			b.WriteString("- Tool call `")
			b.WriteString(tc.Function.Name)
			b.WriteString("`: ")
			b.WriteString(agentCompactionTruncateText(tc.Function.Arguments, 2000))
			b.WriteString("\n")
		}
		b.WriteString("\n")
	}
	result := strings.TrimSpace(b.String())
	if maxChars > 0 && len(result) > maxChars {
		head := maxChars / 3
		tail := maxChars - head
		result = result[:head] + "\n\n...[middle of transcript omitted for compaction budget]...\n\n" + result[len(result)-tail:]
	}
	return result
}

func AgentCompactionBuildPrompt(previousSummary string, messages []AgentChatMessage, focus string, contextWindow int) []AgentChatMessage {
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

	maxTranscriptChars := 200000
	if usable := AgentCompactionUsableWindow(contextWindow, AgentCompactionMaxOutputTokens); usable > 0 {
		maxTranscriptChars = max(16000, usable*3)
	}

	var userPrompt strings.Builder
	if strings.TrimSpace(previousSummary) != "" {
		userPrompt.WriteString("Existing compacted summary from earlier in this conversation (update and merge this with the new turns below without losing still-relevant facts, files, or constraints):\n\n")
		userPrompt.WriteString(strings.TrimSpace(previousSummary))
		userPrompt.WriteString("\n\n---\n\nNew conversation turns to fold into the summary:\n\n")
	} else {
		userPrompt.WriteString("Summarize the following conversation turns into the structured format:\n\n")
	}
	userPrompt.WriteString(AgentCompactionFormatTranscript(messages, maxTranscriptChars))
	if strings.TrimSpace(focus) != "" {
		userPrompt.WriteString("\n\n---\n\nAdditional user focus instructions (prioritize preserving details related to this):\n")
		userPrompt.WriteString(strings.TrimSpace(focus))
	}

	return []AgentChatMessage{
		{
			Role:    "system",
			Content: AgentTextContent(systemPrompt),
		},
		{
			Role:    "user",
			Content: AgentTextContent(userPrompt.String()),
		},
	}
}

func AgentCompactionIsContextOverflowError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	for _, needle := range []string{
		"context_length_exceeded",
		"context length",
		"maximum context",
		"max context",
		"too many tokens",
		"prompt is too long",
		"input is too long",
		"exceeds the model",
		"token limit",
	} {
		if strings.Contains(msg, needle) {
			return true
		}
	}
	return false
}

func AgentCompactionSummarize(
	ctx context.Context,
	streamChat func(ctx context.Context, req AgentChatRequest, onChunk func(AgentChatStreamChunk)) error,
	model string,
	contextWindow int,
	previousSummary string,
	messages []AgentChatMessage,
	focus string,
) (string, AgentChatUsage, error) {
	if streamChat == nil {
		return "", AgentChatUsage{}, errors.New("compaction stream function is not configured")
	}
	if len(messages) == 0 && strings.TrimSpace(previousSummary) == "" {
		return "", AgentChatUsage{}, errors.New("no messages to compact")
	}
	req := AgentChatRequest{
		Model:               model,
		Messages:            AgentCompactionBuildPrompt(previousSummary, messages, focus, contextWindow),
		MaxCompletionTokens: AgentCompactionMaxOutputTokens,
	}
	var out strings.Builder
	var usage AgentChatUsage
	err := streamChat(ctx, req, func(chunk AgentChatStreamChunk) {
		if chunk.Usage.TotalTokens > 0 || chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0 {
			usage = chunk.Usage
		}
		if len(chunk.Choices) > 0 && chunk.Choices[0].Delta.Content != "" {
			out.WriteString(chunk.Choices[0].Delta.Content)
		}
	})
	if err != nil {
		return "", usage, err
	}
	summary := strings.TrimSpace(out.String())
	if summary == "" {
		return "", usage, errors.New("compaction produced an empty summary")
	}
	return summary, usage, nil
}

func AgentCompactionSummaryPart(ev AgentCompactionEvent) AgentMessagePart {
	label := "Context compacted"
	if ev.TokensBefore > 0 && ev.TokensAfter > 0 {
		label = fmt.Sprintf("Context compacted (%s → %s tokens)", agentCompactionFormatTokenCount(ev.TokensBefore), agentCompactionFormatTokenCount(ev.TokensAfter))
	}
	if ev.UsedPrecompaction {
		label += " (pre-compacted)"
	}
	return AgentMessagePart{
		Kind:    "compaction",
		Summary: label,
		Body:    ev.Summary,
		Status:  "completed",
	}
}

func agentCompactionFormatTokenCount(n int64) string {
	if n >= 1000000 {
		return fmt.Sprintf("%.1fM", float64(n)/1000000.0)
	}
	if n >= 1000 {
		return fmt.Sprintf("%.1fk", float64(n)/1000.0)
	}
	return fmt.Sprintf("%d", n)
}
