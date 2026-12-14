package inference

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
)

const playgroundModelContextMaxBytes = 1024 * 1024

type playgroundModelContext struct {
	PrefixFingerprint  string                 `json:"prefixFingerprint"`
	WorkspaceScope     string                 `json:"workspaceScope,omitempty"`
	MountedFolders     []string               `json:"mountedFolders,omitempty"`
	MessageCount       int                    `json:"messageCount"`
	CompactionCount    int                    `json:"compactionCount"`
	Messages           []InferenceChatMessage `json:"messages"`
	Environment        []string               `json:"environment,omitempty"`
	EnvironmentIndices []int                  `json:"environmentIndices,omitempty"`
}

type playgroundTurnHistory struct {
	Messages        []playgroundChatMessage
	Compaction      *playgroundCompactionRecord
	CompactionCount int
	ModelContext    *playgroundModelContext
	PreviousMessage playgroundChatMessage
}

type playgroundPromptCacheUsage struct {
	Input  int `json:"input"`
	Cached int `json:"cached"`
}

type playgroundPromptCacheDrop struct {
	Before int `json:"before"`
	After  int `json:"after"`
}

type playgroundPromptCacheDetails struct {
	ResetReasons []string                    `json:"resetReasons,omitempty"`
	Usage        *playgroundPromptCacheUsage `json:"usage,omitempty"`
	Drop         *playgroundPromptCacheDrop  `json:"drop,omitempty"`
}

type playgroundPromptCacheStatus struct {
	playgroundPromptCacheDetails
	PrefixFingerprint string `json:"prefixFingerprint,omitempty"`
}

func playgroundPromptCacheResetReasons(history *playgroundTurnHistory, fingerprint string, workspaceScope string, mountedFolders []string, assistantIndex int) []string {
	if history == nil {
		return nil
	}
	var reasons []string
	previous := history.PreviousMessage.PromptCache
	if previous != nil && previous.PrefixFingerprint != "" && fingerprint != "" && previous.PrefixFingerprint != fingerprint {
		reasons = append(reasons, "prefixChanged")
	}
	if history.Compaction != nil {
		compactedAt, ok := playgroundParseTime(history.Compaction.CreatedAt)
		if ok && history.PreviousMessage.FinishedAt > 0 && compactedAt >= history.PreviousMessage.FinishedAt {
			reasons = append(reasons, "compaction")
		}
	}
	saved := history.ModelContext
	if saved != nil && saved.MessageCount == assistantIndex-1 &&
		((saved.WorkspaceScope != "" && saved.WorkspaceScope != workspaceScope) || playgroundModelContextLostMount(saved.MountedFolders, mountedFolders)) {
		reasons = append(reasons, "workspaceChanged")
	}
	return reasons
}

func playgroundRecordPromptCacheUsage(cache *playgroundPromptCacheStatus, previous *playgroundPromptCacheUsage, usage InferenceChatUsage) {
	cache.Usage = nil
	details := usage.PromptTokensDetails
	if usage.PromptTokens <= 0 || !details.Present || !details.Value.cachedTokensReported ||
		details.Value.CachedTokens > usage.PromptTokens || details.Value.CachedTokens < 0 {
		return
	}
	cached := details.Value.CachedTokens
	cache.Usage = &playgroundPromptCacheUsage{Input: usage.PromptTokens, Cached: cached}
	if previous != nil && cached < previous.Cached && (cache.Drop == nil || previous.Cached-cached > cache.Drop.Before-cache.Drop.After) {
		cache.Drop = &playgroundPromptCacheDrop{Before: previous.Cached, After: cached}
	}
}

func playgroundPrefixFingerprint(req InferenceChatRequest, system string, model InferenceModel) string {
	endpoint, _, _ := inferenceParseBackendBasePath(model.Endpoint.BasePath)
	encoded, err := json.Marshal(struct {
		Model           string
		Endpoint        string
		BackendModel    string
		ReasoningEffort string
		System          string
		Tools           []InferenceChatTool
		Vision          bool
		Audio           bool
	}{
		Model:           req.Model,
		Endpoint:        endpoint,
		BackendModel:    model.Endpoint.BackendModelName,
		ReasoningEffort: req.ReasoningEffort.GetOrDefault(model.DefaultReasoningEffort),
		System:          system,
		Tools:           req.Tools,
		Vision:          slices.Contains(model.Capabilities, InferenceVision),
		Audio:           slices.Contains(model.Capabilities, InferenceAudio),
	})
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(encoded)
	return hex.EncodeToString(digest[:])
}

func playgroundModelWorkspaceScope(environment playgroundPromptEnvironment) string {
	if environment.WorkbenchId != "" {
		return "workbench:" + environment.WorkbenchId
	}
	if environment.Workspace != nil {
		return "job:" + environment.Workspace.JobId
	}
	if environment.WorkbenchStatus != nil && environment.WorkbenchStatus.JobId != "" {
		return "job:" + environment.WorkbenchStatus.JobId
	}
	return ""
}

func playgroundModelMountedFolders(environment playgroundPromptEnvironment) []string {
	if environment.Workspace == nil {
		return nil
	}
	folders := make([]string, 0, len(environment.Workspace.Mounts))
	for _, mount := range environment.Workspace.Mounts {
		folders = append(folders, mount.Path)
	}
	return folders
}

func playgroundModelContextLostMount(previous, current []string) bool {
	for _, path := range previous {
		if !slices.Contains(current, path) {
			return true
		}
	}
	return false
}

func playgroundReusableModelContext(history *playgroundTurnHistory, assistantIndex int, fingerprint string, workspaceScope string, mountedFolders []string) *playgroundModelContext {
	if history == nil || history.ModelContext == nil || fingerprint == "" || len(history.Messages) == 0 {
		return nil
	}
	saved := history.ModelContext
	newMessages := assistantIndex - saved.MessageCount
	if saved.PrefixFingerprint != fingerprint || saved.MessageCount <= 0 || newMessages <= 0 || newMessages > len(history.Messages) ||
		saved.CompactionCount != history.CompactionCount || (saved.WorkspaceScope != "" && saved.WorkspaceScope != workspaceScope) ||
		playgroundModelContextLostMount(saved.MountedFolders, mountedFolders) {
		return nil
	}
	return saved
}

func playgroundModelContextTextOnly(messages []InferenceChatMessage) bool {
	for _, message := range messages {
		switch message.Role {
		case "user", "assistant", "tool":
		default:
			return false
		}
		for _, content := range []InferenceChatMessageContent{message.Content, message.Reasoning} {
			for _, part := range content.Parts {
				if (part.Type != "" && part.Type != "text") || part.ImageUrl != nil || part.AudioUrl != nil || part.VideoUrl != nil {
					return false
				}
			}
		}
	}
	return true
}

func playgroundEncodeModelContext(state *playgroundModelContext) json.RawMessage {
	if state == nil || !playgroundModelContextTextOnly(state.Messages) {
		return nil
	}
	encoded, err := json.Marshal(state)
	if err != nil || len(encoded) > playgroundModelContextMaxBytes {
		return nil
	}
	return encoded
}

func playgroundDecodeModelContext(data json.RawMessage) *playgroundModelContext {
	if len(data) == 0 {
		return nil
	}
	if len(data) > playgroundModelContextMaxBytes {
		var compact bytes.Buffer
		if json.Compact(&compact, data) != nil || compact.Len() > playgroundModelContextMaxBytes {
			return nil
		}
		data = compact.Bytes()
	}
	var state playgroundModelContext
	if json.Unmarshal(data, &state) != nil || state.PrefixFingerprint == "" || len(state.Messages) == 0 ||
		!playgroundModelContextTextOnly(state.Messages) {
		return nil
	}
	for _, index := range state.EnvironmentIndices {
		if index < 0 || index >= len(state.Messages) || state.Messages[index].Role != "user" {
			return nil
		}
	}
	return &state
}

func (app *InferencePlaygroundApp) playgroundModelTurnInput(req InferenceChatRequest, turn *playgroundTurn, history *playgroundTurnHistory, model InferenceModel, saved *playgroundModelContext) ([]InferenceChatMessage, []InferenceChatMessage) {
	if history == nil {
		if len(req.Messages) == 0 {
			return nil, nil
		}
		return slices.Clone(req.Messages[:len(req.Messages)-1]), req.Messages[len(req.Messages)-1:]
	}
	messages := history.Messages
	if saved != nil {
		messages = messages[len(messages)-(turn.AssistantIndex-saved.MessageCount):]
	}
	var inputStart int
	req.Messages, inputStart = app.playgroundImageRequestMessages(
		messages,
		slices.Contains(model.Capabilities, InferenceVision),
		inferenceModelEndpointIsLocal(model),
		slices.Contains(model.Capabilities, InferenceAudio),
	)
	if turn.InvokedSkillPrompt != "" {
		for i := len(req.Messages) - 1; i >= inputStart; i-- {
			if req.Messages[i].Role == "user" {
				req.Messages[i].Content = inferenceChatTextContent(turn.InvokedSkillPrompt)
				break
			}
		}
	}
	if saved != nil {
		req.Messages = append(slices.Clone(saved.Messages), req.Messages...)
		app.playgroundAddTranscriptHistory(&req, messages, len(saved.Messages))
		inputStart += len(saved.Messages)
		return req.Messages[:inputStart], req.Messages[inputStart:]
	}
	lengthBefore := len(req.Messages)
	req.Messages = playgroundInsertCompactionMessages(req.Messages, history.Compaction)
	inputStart += len(req.Messages) - lengthBefore
	app.playgroundAddTranscriptHistory(&req, messages, 0)
	return req.Messages[:inputStart], req.Messages[inputStart:]
}

func playgroundCustomizationSection(customizations playgroundResolvedCustomizations, disableTools bool) string {
	instructions := playgroundPromptInstructionsSection(customizations.Instructions)
	skills := playgroundPromptSkillsSection(playgroundSkillSummaries(customizations.Skills), disableTools)
	if strings.TrimSpace(instructions+skills) == "" {
		return "## Customizations\n\nNo user or workspace instructions or skills are currently loaded.\n"
	}
	return "## Customizations\n\nThese are the current user and workspace preferences and skills. They replace earlier customization lists. An omitted section is empty.\n" + instructions + skills
}
