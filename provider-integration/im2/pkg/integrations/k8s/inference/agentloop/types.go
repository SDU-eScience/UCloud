package agentloop

import (
	"encoding/json"
	"strings"
)

const (
	AgentRunStateIdle             = "idle"
	AgentRunStateRunning          = "running"
	AgentRunStateAwaitingApproval = "awaiting_approval"
	AgentRunStateInterrupted      = "interrupted"

	AgentApprovalWorkbench        = "workbench"
	AgentApprovalInitScriptUpdate = "init_script_update"
	AgentApprovalFolderMount      = "folder_mount"
	AgentApprovalExtendTime       = "extend_time"
	AgentApprovalInternet         = "internet"
	AgentApprovalExposePort       = "expose_port"
	AgentApprovalQuestion         = "question"

	AgentToolNameBash                    = "bash"
	AgentToolNameWebFetch                = "web_fetch"
	AgentToolNameRequestInternetAccess   = "request_internet_access"
	AgentToolNameProposeWorkbench        = "propose_workbench"
	AgentToolNameProposeInitScriptUpdate = "propose_init_script_update"
	AgentToolNameTestInitScript          = "test_init_script"
	AgentToolNameRequestFolderMount      = "request_folder_mount"
	AgentToolNameRequestExtendTime       = "request_extend_time"
	AgentToolNameAttachJobFile           = "attach_job_file"
	AgentToolNameExposePort              = "expose_port"
	AgentToolNameClosePort               = "close_port"
	AgentToolNameSpawnSubagent           = "spawn_subagent"
	AgentToolNameSubagent                = "subagent"
	AgentToolNameQuestion                = "question"

	AgentDefaultMaxIterationsTier1 = 0
	AgentDefaultMaxIterationsTier2 = 0
	AgentDoomLoopThreshold         = 3
)

type AgentChatContent struct {
	Raw json.RawMessage
}

func AgentTextContent(text string) AgentChatContent {
	encoded, _ := json.Marshal(text)
	return AgentChatContent{Raw: encoded}
}

func (c AgentChatContent) MarshalJSON() ([]byte, error) {
	if len(c.Raw) == 0 {
		return []byte(`""`), nil
	}
	return c.Raw, nil
}

func (c *AgentChatContent) UnmarshalJSON(data []byte) error {
	c.Raw = append(c.Raw[:0], data...)
	return nil
}

func (c AgentChatContent) String() string {
	if len(c.Raw) == 0 {
		return ""
	}
	var text string
	if err := json.Unmarshal(c.Raw, &text); err == nil {
		return text
	}
	return string(c.Raw)
}

type AgentChatTool struct {
	Type     string                `json:"type"`
	Function AgentChatToolFunction `json:"function"`
}

type AgentChatToolFunction struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Parameters  map[string]any `json:"parameters,omitempty"`
	Strict      *bool          `json:"strict,omitempty"`
}

type AgentChatToolCall struct {
	Id       string                    `json:"id"`
	Type     string                    `json:"type"`
	Function AgentChatToolCallFunction `json:"function"`
}

type AgentChatToolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type AgentChatMessage struct {
	Role             string              `json:"role"`
	Content          AgentChatContent    `json:"content"`
	ReasoningContent string              `json:"reasoning_content,omitempty"`
	ToolCalls        []AgentChatToolCall `json:"tool_calls,omitempty"`
	ToolCallID       string              `json:"tool_call_id,omitempty"`
	Name             string              `json:"name,omitempty"`
}

type AgentChatUsage struct {
	PromptTokens     int64 `json:"prompt_tokens"`
	CachedTokens     int64 `json:"cached_tokens"`
	CompletionTokens int64 `json:"completion_tokens"`
	TotalTokens      int64 `json:"total_tokens"`
}

func AgentChatUsageAdd(a AgentChatUsage, b AgentChatUsage) AgentChatUsage {
	return AgentChatUsage{
		PromptTokens:     a.PromptTokens + b.PromptTokens,
		CachedTokens:     a.CachedTokens + b.CachedTokens,
		CompletionTokens: a.CompletionTokens + b.CompletionTokens,
		TotalTokens:      a.TotalTokens + b.TotalTokens,
	}
}

type AgentChatStreamChunk struct {
	Choices []AgentChatStreamChoice `json:"choices"`
	Usage   AgentChatUsage          `json:"usage"`
}

type AgentChatStreamChoice struct {
	Delta        AgentChatStreamDelta `json:"delta"`
	FinishReason string               `json:"finish_reason,omitempty"`
}

type AgentChatStreamDelta struct {
	Content   string                         `json:"content,omitempty"`
	Reasoning string                         `json:"reasoning,omitempty"`
	ToolCalls []AgentChatStreamToolCallDelta `json:"tool_calls,omitempty"`
}

type AgentChatStreamToolCallDelta struct {
	Index    int                           `json:"index"`
	Id       string                        `json:"id,omitempty"`
	Type     string                        `json:"type,omitempty"`
	Function *AgentChatStreamFunctionDelta `json:"function,omitempty"`
}

type AgentChatStreamFunctionDelta struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments,omitempty"`
}

type AgentChatRequest struct {
	Model               string             `json:"model"`
	Messages            []AgentChatMessage `json:"messages"`
	Tools               []AgentChatTool    `json:"tools,omitempty"`
	ToolChoice          any                `json:"tool_choice,omitempty"`
	ParallelToolCalls   *bool              `json:"parallel_tool_calls,omitempty"`
	MaxCompletionTokens int64              `json:"max_completion_tokens,omitempty"`
	Temperature         *float64           `json:"temperature,omitempty"`
	TopP                *float64           `json:"top_p,omitempty"`
	PresencePenalty     *float64           `json:"presence_penalty,omitempty"`
	FrequencyPenalty    *float64           `json:"frequency_penalty,omitempty"`
	ReasoningEffort     string             `json:"reasoning_effort,omitempty"`
}

type AgentMessagePart struct {
	Kind                   string `json:"kind,omitempty"`
	Text                   string `json:"text,omitempty"`
	Summary                string `json:"summary,omitempty"`
	Body                   string `json:"body,omitempty"`
	Open                   bool   `json:"open,omitempty"`
	FileName               string `json:"fileName,omitempty"`
	Url                    string `json:"url,omitempty"`
	ToolName               string `json:"toolName,omitempty"`
	Status                 string `json:"status,omitempty"`
	ImageId                string `json:"imageId,omitempty"`
	ImagePath              string `json:"imagePath,omitempty"`
	ModelName              string `json:"modelName,omitempty"`
	Prompt                 string `json:"prompt,omitempty"`
	RevisedPrompt          string `json:"revisedPrompt,omitempty"`
	FileId                 string `json:"fileId,omitempty"`
	FilePath               string `json:"filePath,omitempty"`
	TranscriptPath         string `json:"transcriptPath,omitempty"`
	TranscriptUrl          string `json:"transcriptUrl,omitempty"`
	TranscriptionFormat    string `json:"transcriptionFormat,omitempty"`
	AudioMilliseconds      int64  `json:"audioMilliseconds,omitempty"`
	WorkspacePath          string `json:"workspacePath,omitempty"`
	WorkspaceContainerPath string `json:"workspaceContainerPath,omitempty"`
	WorkspaceMimeType      string `json:"workspaceMimeType,omitempty"`
	InterfaceName          string `json:"interfaceName,omitempty"`
	InterfaceJobId         string `json:"interfaceJobId,omitempty"`
	InterfacePort          int    `json:"interfacePort,omitempty"`
	InterfaceTLS           bool   `json:"interfaceTls,omitempty"`
	InterfacePath          string `json:"interfacePath,omitempty"`
}

type AgentWorkspaceRef struct {
	JobId      string `json:"jobId"`
	ProviderId string `json:"providerId,omitempty"`
	WorkDir    string `json:"workDir,omitempty"`
	FolderPath string `json:"folderPath,omitempty"`
}

type AgentWorkspaceMount struct {
	Path      string `json:"path"`
	MountPath string `json:"mountPath"`
	ReadOnly  bool   `json:"readOnly,omitempty"`
}

type AgentWorkspaceInterface struct {
	Name     string `json:"name"`
	Port     int    `json:"port"`
	TLS      bool   `json:"tls,omitempty"`
	Hostname string `json:"hostname,omitempty"`
}

type AgentMachineOption struct {
	Name     string `json:"name"`
	Cpu      int    `json:"cpu"`
	MemoryGb int    `json:"memoryGb"`
}

type AgentWorkbenchStatus struct {
	WorkbenchId    string `json:"workbenchId,omitempty"`
	Name           string `json:"name,omitempty"`
	JobId          string `json:"jobId,omitempty"`
	State          string `json:"state,omitempty"`
	Error          string `json:"error,omitempty"`
	InitScriptPath string `json:"initScriptPath,omitempty"`
	InitScript     string `json:"initScript,omitempty"`
	FailureLog     string `json:"failureLog,omitempty"`
	FailureLogFile string `json:"failureLogFile,omitempty"`
}

type AgentWorkspaceContext struct {
	WorkbenchId             string                    `json:"workbenchId,omitempty"`
	WorkbenchName           string                    `json:"workbenchName,omitempty"`
	JobId                   string                    `json:"jobId"`
	JobName                 string                    `json:"jobName"`
	AppName                 string                    `json:"appName"`
	State                   string                    `json:"state"`
	Cpu                     float64                   `json:"cpu"`
	MemoryGb                float64                   `json:"memoryGb"`
	Gpu                     int                       `json:"gpu"`
	TimeRemainingSeconds    int64                     `json:"timeRemainingSeconds"`
	ExpiresAt               string                    `json:"expiresAt,omitempty"`
	WorkDir                 string                    `json:"workDir"`
	FolderPath              string                    `json:"folderPath,omitempty"`
	DynamicFolderMounts     bool                      `json:"dynamicFolderMounts"`
	Mounts                  []AgentWorkspaceMount     `json:"mounts,omitempty"`
	Interfaces              []AgentWorkspaceInterface `json:"interfaces,omitempty"`
	OtherActiveThreads      int                       `json:"otherActiveThreads,omitempty"`
	InitScriptPath          string                    `json:"initScriptPath,omitempty"`
	InitScriptPending       bool                      `json:"initScriptPending,omitempty"`
	InitScriptApplied       bool                      `json:"initScriptApplied,omitempty"`
	InitScriptCacheEnabled  bool                      `json:"initScriptCacheEnabled,omitempty"`
	InitScript              string                    `json:"initScript,omitempty"`
	InternetAccess          string                    `json:"internetAccess,omitempty"`
	InternetAccessRequested bool                      `json:"internetAccessRequested,omitempty"`
	AllowExposePorts        bool                      `json:"allowExposePorts,omitempty"`
	Instructions            []AgentInstructionEntry   `json:"instructions,omitempty"`
	Skills                  []AgentSkillSummary       `json:"skills,omitempty"`
}

type AgentQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type AgentQuestionItem struct {
	Header   string                `json:"header"`
	Question string                `json:"question"`
	Options  []AgentQuestionOption `json:"options"`
	Multiple bool                  `json:"multiple,omitempty"`
	Custom   bool                  `json:"custom"`
}

type AgentQuestionAnswer struct {
	Question string   `json:"question,omitempty"`
	Answers  []string `json:"answers"`
}

type AgentPendingApproval struct {
	Active                   bool                `json:"active"`
	Kind                     string              `json:"kind"`
	ThreadId                 string              `json:"threadId"`
	ToolCallId               string              `json:"toolCallId,omitempty"`
	Title                    string              `json:"title,omitempty"`
	Reason                   string              `json:"reason,omitempty"`
	URL                      string              `json:"url,omitempty"`
	WorkbenchId              string              `json:"workbenchId,omitempty"`
	SuggestedName            string              `json:"suggestedName,omitempty"`
	SuggestedDurationMinutes int                 `json:"suggestedDurationMinutes,omitempty"`
	SuggestedFoldersHint     string              `json:"suggestedFoldersHint,omitempty"`
	SuggestedFolderName      string              `json:"suggestedFolderName,omitempty"`
	MinCpu                   float64             `json:"minCpu,omitempty"`
	MinMemoryGb              float64             `json:"minMemoryGb,omitempty"`
	CurrentInitScript        string              `json:"currentInitScript,omitempty"`
	SuggestedInitScript      string              `json:"suggestedInitScript,omitempty"`
	RestartWorkbench         bool                `json:"restartWorkbench,omitempty"`
	FolderHint               string              `json:"folderHint,omitempty"`
	SuggestedPath            string              `json:"suggestedPath,omitempty"`
	SuggestedExtendMinutes   int                 `json:"suggestedExtendMinutes,omitempty"`
	ExposePortName           string              `json:"exposePortName,omitempty"`
	ExposePort               int                 `json:"exposePort,omitempty"`
	ExposePortTLS            bool                `json:"exposePortTls,omitempty"`
	ExposePortPath           string              `json:"exposePortPath,omitempty"`
	Questions                []AgentQuestionItem `json:"questions,omitempty"`
}

type AgentApprovalDecision struct {
	Approved       bool                  `json:"approved"`
	AlwaysAllow    bool                  `json:"alwaysAllow,omitempty"`
	WorkbenchId    string                `json:"workbenchId,omitempty"`
	JobId          string                `json:"jobId,omitempty"`
	ProviderId     string                `json:"providerId,omitempty"`
	MountPath      string                `json:"mountPath,omitempty"`
	FolderPath     string                `json:"folderPath,omitempty"`
	InitScript     string                `json:"initScript,omitempty"`
	InitScriptPath string                `json:"initScriptPath,omitempty"`
	ExtendedByMins int                   `json:"extendedByMins,omitempty"`
	Answers        []AgentQuestionAnswer `json:"answers,omitempty"`
	Error          string                `json:"error,omitempty"`
}

type AgentToolResult struct {
	Message AgentChatMessage
	Output  string
	Error   string
	Parts   []AgentMessagePart
}

type AgentStreamEvent struct {
	Seq              uint64                `json:"seq"`
	Kind             string                `json:"kind"`
	ThreadId         string                `json:"threadId"`
	AssistantIndex   int                   `json:"assistantIndex"`
	ModelName        string                `json:"modelName,omitempty"`
	StartedAt        int64                 `json:"startedAt,omitempty"`
	FirstTokenAt     int64                 `json:"firstTokenAt,omitempty"`
	FinishedAt       int64                 `json:"finishedAt,omitempty"`
	Content          string                `json:"content,omitempty"`
	Reasoning        string                `json:"reasoning,omitempty"`
	ReasoningSegment string                `json:"reasoningSegment,omitempty"`
	OutputTokens     int64                 `json:"outputTokens,omitempty"`
	GenerationMs     int64                 `json:"generationMs,omitempty"`
	Part             *AgentMessagePart     `json:"part,omitempty"`
	Approval         *AgentPendingApproval `json:"approval,omitempty"`
	RunState         string                `json:"runState,omitempty"`
	Error            string                `json:"error,omitempty"`
	Usage            AgentChatUsage        `json:"usage,omitempty"`
	LastUsage        AgentChatUsage        `json:"lastUsage,omitempty"`
	Processes        []AgentProcessInfo    `json:"processes,omitempty"`
}

type AgentLoopOutcome struct {
	Content      string
	Reasoning    string
	Usage        AgentChatUsage
	LastUsage    AgentChatUsage
	FirstTokenAt int64
	GenerationMs int64
	Err          error
	Stopped      bool
}

func AgentTrimContent(value string) string {
	return strings.TrimSpace(value)
}
