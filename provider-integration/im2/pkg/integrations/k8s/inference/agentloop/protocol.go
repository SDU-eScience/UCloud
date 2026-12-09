package agentloop

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
)

const (
	AgentInternalChatStreamPath       = "/internal/inference-agent/chat/stream"
	AgentInternalThreadCheckpointPath = "/internal/inference-agent/thread/checkpoint"
	AgentInternalToolProxyPath        = "/internal/inference-agent/tool/proxy"
	AgentInternalWorkspaceContextPath = "/internal/inference-agent/workspace/context"

	AgentMuxMaxFrameBytes = 16 * 1024 * 1024

	AgentMuxOpStartTurn        = "start_turn"
	AgentMuxOpAttach           = "attach"
	AgentMuxOpStopTurn         = "stop_turn"
	AgentMuxOpApprovalResponse = "approval_response"
	AgentMuxOpStatus           = "status"
	AgentMuxOpListProcesses    = "list_processes"
	AgentMuxOpKillProcess      = "kill_process"
	AgentMuxOpEvent            = "event"
	AgentMuxOpSnapshot         = "snapshot"
	AgentMuxOpStatusReply      = "status_reply"
	AgentMuxOpProcessesReply   = "processes_reply"
	AgentMuxOpError            = "error"
)

type AgentPersistedMessage struct {
	Role                string             `json:"role"`
	Content             string             `json:"content"`
	Synthetic           bool               `json:"synthetic,omitempty"`
	Reasoning           string             `json:"reasoning,omitempty"`
	Parts               []AgentMessagePart `json:"parts,omitempty"`
	GeneratedAt         string             `json:"generatedAt,omitempty"`
	ModelName           string             `json:"modelName,omitempty"`
	StartedAt           string             `json:"startedAt,omitempty"`
	FirstTokenAt        string             `json:"firstTokenAt,omitempty"`
	FinishedAt          string             `json:"finishedAt,omitempty"`
	OutputTokens        int64              `json:"outputTokens,omitempty"`
	GenerationMs        int64              `json:"generationMs,omitempty"`
	ImageReference      string             `json:"imageReference,omitempty"`
	DirectImage         bool               `json:"directImage,omitempty"`
	AudioReference      string             `json:"audioReference,omitempty"`
	DirectTranscription bool               `json:"directTranscription,omitempty"`
}

type AgentTokenUsage struct {
	Input       int64 `json:"input"`
	CachedInput int64 `json:"cachedInput"`
	Output      int64 `json:"output"`
	Reported    int64 `json:"reported"`
}

type AgentPersistedThread struct {
	Version         int                     `json:"version"`
	Id              string                  `json:"id"`
	Title           string                  `json:"title"`
	CreatedAt       string                  `json:"createdAt"`
	UpdatedAt       string                  `json:"updatedAt"`
	Revision        int64                   `json:"revision,omitempty"`
	Usage           AgentTokenUsage         `json:"usage"`
	LastQuery       AgentTokenUsage         `json:"lastQuery"`
	Messages        []AgentPersistedMessage `json:"messages"`
	InternetAccess  string                  `json:"internetAccess,omitempty"`
	Workspace       *AgentWorkspaceRef      `json:"workspace,omitempty"`
	WorkspaceFolder string                  `json:"workspaceFolder,omitempty"`
	WorkbenchId     string                  `json:"workbenchId,omitempty"`
	MachineOptions  []AgentMachineOption    `json:"machineOptions,omitempty"`
	RunState        string                  `json:"runState,omitempty"`
	PendingApproval *AgentPendingApproval   `json:"pendingApproval,omitempty"`
	Compactions     []AgentCompactionRecord `json:"compactions,omitempty"`
	ParentThreadId  string                  `json:"parentThreadId,omitempty"`
	SubagentMode    string                  `json:"subagentMode,omitempty"`
	SubagentStatus  string                  `json:"subagentStatus,omitempty"`
}

type AgentStartTurnPayload struct {
	ThreadId         string               `json:"threadId"`
	ParentThreadId   string               `json:"parentThreadId,omitempty"`
	SubagentMode     string               `json:"subagentMode,omitempty"`
	JobId            string               `json:"jobId"`
	AgentToken       string               `json:"agentToken"`
	ProviderHost     string               `json:"providerHost"`
	AssistantIndex   int                  `json:"assistantIndex"`
	Revision         int64                `json:"revision"`
	ModelTitle       string               `json:"modelTitle"`
	ModelProvider    string               `json:"modelProvider"`
	ContextWindow    int                  `json:"contextWindow"`
	HasTranscription bool                 `json:"hasTranscription"`
	HasImageGen      bool                 `json:"hasImageGen"`
	HasImageEdit     bool                 `json:"hasImageEdit"`
	DisableTools     bool                 `json:"disableTools"`
	InternetAccess   string               `json:"internetAccess,omitempty"`
	ExtraTools       []AgentChatTool      `json:"extraTools,omitempty"`
	PreloadedSkills  []AgentSkillLoaded   `json:"preloadedSkills,omitempty"`
	Request          AgentChatRequest     `json:"request"`
	Thread           AgentPersistedThread `json:"thread"`
	StartedAt        int64                `json:"startedAt"`
	MaxIterations    int                  `json:"maxIterations,omitempty"`
}

type AgentMuxMessage struct {
	Op               string                 `json:"op"`
	ThreadId         string                 `json:"threadId,omitempty"`
	LastSeq          uint64                 `json:"lastSeq,omitempty"`
	StartTurn        *AgentStartTurnPayload `json:"startTurn,omitempty"`
	ToolCallId       string                 `json:"toolCallId,omitempty"`
	ApprovalDecision *AgentApprovalDecision `json:"approvalDecision,omitempty"`
	Event            *AgentStreamEvent      `json:"event,omitempty"`
	Thread           *AgentPersistedThread  `json:"thread,omitempty"`
	ActiveThreads    []string               `json:"activeThreads,omitempty"`
	BinaryHash       string                 `json:"binaryHash,omitempty"`
	RunState         string                 `json:"runState,omitempty"`
	Error            string                 `json:"error,omitempty"`
	ProcessId        string                 `json:"processId,omitempty"`
	Processes        []AgentProcessInfo     `json:"processes,omitempty"`
}

type AgentInternalChatStreamRequest struct {
	ThreadId string           `json:"threadId"`
	JobId    string           `json:"jobId"`
	Request  AgentChatRequest `json:"request"`
}

type AgentInternalChatStreamLine struct {
	Chunk *AgentChatStreamChunk `json:"chunk,omitempty"`
	Error string                `json:"error,omitempty"`
	Done  bool                  `json:"done,omitempty"`
}

type AgentInternalThreadCheckpointRequest struct {
	ThreadId         string               `json:"threadId"`
	JobId            string               `json:"jobId"`
	ExpectedRevision int64                `json:"expectedRevision"`
	Thread           AgentPersistedThread `json:"thread"`
	Final            bool                 `json:"final,omitempty"`
}

type AgentInternalThreadCheckpointResponse struct {
	Revision int64  `json:"revision"`
	Error    string `json:"error,omitempty"`
}

type AgentInternalToolProxyRequest struct {
	ThreadId       string            `json:"threadId"`
	JobId          string            `json:"jobId"`
	AssistantIndex int               `json:"assistantIndex"`
	ModelName      string            `json:"modelName"`
	StartedAt      int64             `json:"startedAt"`
	Call           AgentChatToolCall `json:"call"`
}

type AgentInternalToolProxyResponse struct {
	Output      string             `json:"output,omitempty"`
	Error       string             `json:"error,omitempty"`
	Parts       []AgentMessagePart `json:"parts,omitempty"`
	LoadedSkill *AgentSkillLoaded  `json:"loadedSkill,omitempty"`
}

type AgentInternalWorkspaceContextRequest struct {
	ThreadId string `json:"threadId"`
	JobId    string `json:"jobId"`
}

type AgentInternalWorkspaceContextResponse struct {
	Context AgentWorkspaceContext `json:"context"`
	Error   string                `json:"error,omitempty"`
}

func AgentMuxWriteMessage(w io.Writer, msg AgentMuxMessage) error {
	payload, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if len(payload) > AgentMuxMaxFrameBytes {
		return errors.New("agent mux frame too large")
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(payload)))
	if _, err := w.Write(header[:]); err != nil {
		return err
	}
	_, err = w.Write(payload)
	return err
}

func AgentMuxReadMessage(r io.Reader) (AgentMuxMessage, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return AgentMuxMessage{}, err
	}
	length := binary.LittleEndian.Uint32(header[:])
	if length == 0 || length > AgentMuxMaxFrameBytes {
		return AgentMuxMessage{}, errors.New("invalid agent mux frame length")
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return AgentMuxMessage{}, err
	}
	var msg AgentMuxMessage
	if err := json.Unmarshal(buf, &msg); err != nil {
		return AgentMuxMessage{}, err
	}
	return msg, nil
}
