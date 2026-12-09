package agentloop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
)

const (
	AgentBashOutputLimit     = 50 * 1024
	AgentBashStderrLimit     = 16 * 1024
	AgentBashDefaultTimeout  = 2 * time.Minute
	AgentBashMaxTimeout      = 10 * time.Minute
	AgentWebFetchDefaultMs   = 15000
	AgentWebFetchMaxMs       = 30000
	AgentWebFetchConcurrency = 3
	AgentDefaultWorkspaceDir = "/work"
)

type agentTailSpillBuffer struct {
	limit      int
	prefix     string
	tail       []byte
	totalBytes int64
	truncated  bool
	spillFile  *os.File
	spillPath  string
}

func agentNewTailSpillBuffer(limit int, prefix string) *agentTailSpillBuffer {
	return &agentTailSpillBuffer{limit: limit, prefix: prefix}
}

func (b *agentTailSpillBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	b.totalBytes += int64(len(p))
	if !b.truncated && len(b.tail)+len(p) <= b.limit {
		b.tail = append(b.tail, p...)
		return len(p), nil
	}
	if !b.truncated {
		b.truncated = true
		if f, err := os.CreateTemp("", b.prefix+"-*.log"); err == nil {
			b.spillFile = f
			b.spillPath = f.Name()
			if len(b.tail) > 0 {
				_, _ = f.Write(b.tail)
			}
		}
	}
	if b.spillFile != nil {
		_, _ = b.spillFile.Write(p)
	}
	if b.limit <= 0 {
		b.tail = b.tail[:0]
		return len(p), nil
	}
	if len(p) >= b.limit {
		b.tail = append(b.tail[:0], p[len(p)-b.limit:]...)
		return len(p), nil
	}
	b.tail = append(b.tail, p...)
	if len(b.tail) > b.limit {
		excess := len(b.tail) - b.limit
		retained := make([]byte, b.limit)
		copy(retained, b.tail[excess:])
		b.tail = retained
	}
	return len(p), nil
}

func (b *agentTailSpillBuffer) Close() {
	if b.spillFile != nil {
		_ = b.spillFile.Close()
		b.spillFile = nil
	}
}

func (b *agentTailSpillBuffer) String() string {
	text := strings.ToValidUTF8(string(b.tail), "")
	if !b.truncated {
		return text
	}
	if b.spillPath != "" {
		return fmt.Sprintf("[... earlier output truncated; showing last %d of %d bytes. Full output saved to %s ...]\n%s", len(b.tail), b.totalBytes, b.spillPath, text)
	}
	return fmt.Sprintf("[... earlier output truncated; showing last %d of %d bytes ...]\n%s", len(b.tail), b.totalBytes, text)
}

type AgentCappedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func AgentNewCappedBuffer(limit int) *AgentCappedBuffer {
	return &AgentCappedBuffer{limit: limit}
}

func (b *AgentCappedBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		b.truncated = true
		return len(p), nil
	}
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = b.buf.Write(p[:remaining])
		b.truncated = true
		return len(p), nil
	}
	_, _ = b.buf.Write(p)
	return len(p), nil
}

func (b *AgentCappedBuffer) String() string {
	result := b.buf.String()
	if b.truncated {
		result += "\n[output truncated]"
	}
	return result
}

func AgentToolDefinition(name string, description string, properties map[string]any, required []string) AgentChatTool {
	strict := true
	return AgentChatTool{
		Type: "function",
		Function: AgentChatToolFunction{
			Name:        name,
			Description: description,
			Strict:      &strict,
			Parameters: map[string]any{
				"type":                 "object",
				"properties":           properties,
				"required":             required,
				"additionalProperties": false,
			},
		},
	}
}

func AgentToolDefinitionOptional(name string, description string, properties map[string]any, required []string) AgentChatTool {
	tool := AgentToolDefinition(name, description, properties, required)
	strict := false
	tool.Function.Strict = &strict
	return tool
}

func AgentToolDefBash() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameBash,
		"Run a shell command inside the attached UCloud workspace job. By default the command runs non-interactively and must finish before the timeout. Output over 50 KB is tail-truncated and the full output is saved to a temp file whose path is returned in full_output_path so you can inspect earlier lines with read or grep. Set background=true for dev servers, watchers, and other long-running processes; the call returns a process_id which can be managed with the process tool. The default working directory is your working folder. Mounted user folders appear under the paths listed in the workspace context.",
		map[string]any{
			"command":    map[string]any{"type": "string", "description": "Shell command to execute."},
			"cwd":        map[string]any{"type": "string", "description": "Optional absolute working directory (defaults to your working folder)."},
			"timeout_ms": map[string]any{"type": "integer", "description": "Optional timeout in milliseconds for foreground commands (default 120000, max 600000).", "default": 120000},
			"background": map[string]any{"type": "boolean", "description": "Start the command in the background and return a process_id instead of waiting for it to finish.", "default": false},
		},
		[]string{"command"},
	)
}

func AgentToolDefWebFetch() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameWebFetch,
		"Fetch a public URL or read a cached document (10-minute TTL). Returns clean content, estimated token counts, download_truncated, and next_cursor. Batch up to 3 independent URLs concurrently. To read more from a fetched page, reuse document_id with next_cursor (and unchanged query) instead of re-fetching the URL; check download_truncated before treating a page as complete.",
		map[string]any{
			"url":         map[string]any{"type": "string", "description": "Public http or https URL. Required unless document_id is supplied."},
			"format":      map[string]any{"type": "string", "description": "Output format: markdown (preferred) or html.", "default": "markdown", "enum": []string{"markdown", "html"}},
			"timeout_ms":  map[string]any{"type": "integer", "description": "Optional timeout in milliseconds, capped server-side.", "default": AgentWebFetchDefaultMs},
			"max_tokens":  map[string]any{"type": "integer", "description": "Estimated content token budget (default 8000, max 24000; may be reduced server-side to fit remaining context).", "default": inferencetools.WebFetchDefaultTokens, "minimum": 1, "maximum": inferencetools.WebFetchMaxTokens},
			"query":       map[string]any{"type": "string", "description": "Optional search terms to rank matching sections (not a summary; falls back to ordinary content if unmatched). Keep unchanged when continuing."},
			"document_id": map[string]any{"type": "string", "description": "Cached document ID from a previous fetch. Omit cursor to re-read from the start; re-fetch URL only if expired."},
			"cursor":      map[string]any{"type": "string", "description": "Pass next_cursor with the same document_id and query to continue reading."},
		},
		[]string{},
	)
}

func AgentToolDefRequestInternetAccess() AgentChatTool {
	return AgentToolDefinition(
		AgentToolNameRequestInternetAccess,
		"Ask the user for permission to access the internet. Call this tool when answering the question requires internet access.",
		map[string]any{
			"reason": map[string]any{"type": "string", "description": "Short explanation of why internet access is needed."},
		},
		[]string{"reason"},
	)
}

func AgentToolDefProposeWorkbench() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameProposeWorkbench,
		"Propose creating a persistent UCloud workbench so you can run bash commands, install packages, and work directly in a user folder. A workbench remembers its folder, initialization script, machine requirements, and job recipe, so future threads can return to the same context and relaunch the job when needed. The user will review and confirm the workbench before it starts.",
		map[string]any{
			"reason":                     map[string]any{"type": "string", "description": "Clear, concise explanation of why a workbench is needed."},
			"name":                       map[string]any{"type": "string", "description": "Short, human-readable workbench name, e.g. \"React todo app\"."},
			"min_cpu":                    map[string]any{"type": "number", "description": "Minimum number of CPU cores the job needs.", "default": 1},
			"min_memory_gb":              map[string]any{"type": "number", "description": "Minimum amount of RAM in GB the job needs.", "default": 2},
			"suggested_duration_minutes": map[string]any{"type": "integer", "description": "Suggested job duration in minutes.", "default": 60},
			"suggested_folder_name":      map[string]any{"type": "string", "description": "Short, human-readable name for the working folder, e.g. \"react-todo-app\". Use a few lowercase words separated by dashes. Do not include ids, timestamps, or truncated words."},
			"suggested_folders_hint":     map[string]any{"type": "string", "description": "Optional hint describing which existing user folder the workbench should use."},
			"init_script":                map[string]any{"type": "string", "description": "Optional bash initialization script for container-level software and packages (no /work, /mnt/ucloud, or EasyBuild references). Stored with the workbench; the first job starts without it so you can test and refine commands interactively, and restarts run it in a cached preparation container."},
		},
		[]string{"reason"},
	)
}

func AgentToolDefProposeInitScriptUpdate(restartMode bool) AgentChatTool {
	description := "Propose updating the current workbench's initialization script (init.sh). The user will see a diff/preview and confirm before it is saved for future workbench restarts."
	if restartMode {
		description = "Propose updating the current workbench's initialization script (init.sh) and restarting the workbench in-place. Pass the complete corrected bash script (or an empty string to remove the initialization script). The user will review the diff and approve before the workbench restarts."
	}
	return AgentToolDefinition(
		AgentToolNameProposeInitScriptUpdate,
		description,
		map[string]any{
			"reason":      map[string]any{"type": "string", "description": "Clear, concise explanation of what changed and why."},
			"init_script": map[string]any{"type": "string", "description": "Complete bash initialization script to save as the workbench's init.sh (or empty string to clear it)."},
		},
		[]string{"reason", "init_script"},
	)
}

func AgentToolDefTestInitScript(canBuildCache bool) AgentChatTool {
	modes := []string{"local"}
	modeDesc := "Test mode: \"local\" runs bash syntax checks, cached-init pitfall lint checks, and executes the script inside this container with cwd=/, a minimal environment, and no TTY."
	if canBuildCache {
		modes = []string{"local", "build"}
		modeDesc = "Test mode: \"local\" runs bash syntax checks, cached-init pitfall lint checks, and executes the script inside this container with cwd=/, minimal env, and no TTY (fast, installs into the current container too). \"build\" runs the real UCloud preparation pod on the clean base image via im2 (no /work, no EasyBuild, no GPU) and caches the resulting image on success so future restarts boot immediately."
	}
	return AgentToolDefinitionOptional(
		AgentToolNameTestInitScript,
		"Validate and test a candidate workbench initialization script (or the workbench's saved init.sh) before relying on it for future restarts.",
		map[string]any{
			"mode":       map[string]any{"type": "string", "description": modeDesc, "enum": modes, "default": "local"},
			"script":     map[string]any{"type": "string", "description": "Optional bash script content to test. If omitted, tests the workbench's currently saved init.sh."},
			"timeout_ms": map[string]any{"type": "integer", "description": "Optional timeout in milliseconds for local mode (default 120000, max 600000).", "default": 120000},
		},
		[]string{},
	)
}

func AgentToolDefRequestFolderMount() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameRequestFolderMount,
		"Ask the user to mount an additional UCloud folder into the running compute job at runtime.",
		map[string]any{
			"reason":         map[string]any{"type": "string", "description": "Why this folder is needed."},
			"folder_hint":    map[string]any{"type": "string", "description": "Short description of which folder to select."},
			"suggested_path": map[string]any{"type": "string", "description": "Optional UCloud folder path if known."},
		},
		[]string{"reason"},
	)
}

func AgentToolDefRequestExtendTime() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameRequestExtendTime,
		"Ask the user to extend the time allocation of the attached compute job when remaining time is running low.",
		map[string]any{
			"reason":         map[string]any{"type": "string", "description": "Why more time is needed."},
			"extend_minutes": map[string]any{"type": "integer", "description": "Suggested additional minutes (e.g. 60 or 120).", "default": 60},
		},
		[]string{"reason"},
	)
}

func AgentToolDefAttachJobFile() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameAttachJobFile,
		"Attach a file from the job working folder or another mounted UCloud folder to the current chat reply (ephemeral container paths such as /tmp are not supported). Supported images (PNG, JPEG, WebP, GIF up to 64 MiB) and videos (MP4, WebM, MOV, OGV up to 256 MiB; prefer H.264/AAC MP4 or WebM for browser playback) are snapshotted into the chat thread and return a `markdown` embed (`#ucloud-image:...` or `#ucloud-video:...`). Place that `markdown` in your reply where the media should appear inline; if omitted, it appears in the attachment strip at the bottom of the message. Other files (or oversized media) appear as a bottom attachment tile linking to the file's folder in the UCloud file manager. Always call attach_job_file whenever you want to display an image or video in the current reply; never guess, construct, or copy `#ucloud-image:` or `#ucloud-video:` paths from memory or other threads.",
		map[string]any{
			"path":  map[string]any{"type": "string", "description": "Absolute path inside the job, located in the working folder or another mounted UCloud folder."},
			"label": map[string]any{"type": "string", "description": "Optional display label for the file or media."},
		},
		[]string{"path"},
	)
}

func AgentToolDefExposePort() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameExposePort,
		"Expose an HTTP, HTTPS, or WebSocket server running in the workbench job on a private, UCloud-authenticated web link so the user can open it in their browser. The server must listen on 0.0.0.0 (not 127.0.0.1/localhost). Unless the user has enabled always-allow for this workbench, they will be asked to confirm before the port is exposed. A clickable card is added to your reply automatically; do not fabricate or guess proxy URLs.",
		map[string]any{
			"port":   map[string]any{"type": "integer", "description": "TCP port number the server listens on (1-65535).", "minimum": 1, "maximum": 65535},
			"name":   map[string]any{"type": "string", "description": "Optional short hostname-safe label (e.g. \"app\", \"docs\", \"tensorboard\"). Defaults to \"port-<port>\"."},
			"reason": map[string]any{"type": "string", "description": "Brief explanation of what is running on this port so the user knows what they are opening."},
			"tls":    map[string]any{"type": "boolean", "description": "Set true only if the server speaks HTTPS/TLS on this port.", "default": false},
			"path":   map[string]any{"type": "string", "description": "Optional relative URL path starting with / (e.g. \"/dashboard\") to open when the user clicks the link."},
		},
		[]string{"port", "reason"},
	)
}

func AgentToolDefClosePort() AgentChatTool {
	return AgentToolDefinition(
		AgentToolNameClosePort,
		"Remove a previously exposed private web interface on the workbench job when the server is no longer needed.",
		map[string]any{
			"name": map[string]any{"type": "string", "description": "Name of the exposed interface to close."},
		},
		[]string{"name"},
	)
}

func AgentToolDefSpawnSubagent() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameSpawnSubagent,
		"Spawn an asynchronous background sub-agent with its own isolated context window to handle noisy exploration, independent analysis, or parallel work. Returns a `subagent_id` immediately so you can launch multiple sub-agents in parallel or continue other work. Use the `subagent` tool (`wait`, `status`, `list`, `stop`) to check progress or collect results. The sub-agent does not see this conversation, so include all necessary context and explicit deliverable instructions in `prompt`.",
		map[string]any{
			"title":  map[string]any{"type": "string", "description": "Short 3-6 word title describing the sub-agent's task, shown in the UI."},
			"prompt": map[string]any{"type": "string", "description": "Complete, self-contained task instructions and any needed context for the sub-agent."},
			"mode": map[string]any{
				"type":        "string",
				"enum":        []string{"general", "explore"},
				"description": "Execution mode: 'explore' restricts the sub-agent to read-only tools; 'general' grants full workspace tools (default: 'general').",
				"default":     "general",
			},
		},
		[]string{"title", "prompt"},
	)
}

func AgentToolDefSubagent() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameSubagent,
		"Inspect, wait for, or stop background sub-agents started with `spawn_subagent`. Use `list` to see all sub-agents for this thread, `status` to read the current state and final result of one sub-agent, `wait` to block until a sub-agent (or any running sub-agent if `subagent_id` is omitted) completes or needs user approval, and `stop` to interrupt a running sub-agent.",
		map[string]any{
			"action": map[string]any{
				"type":        "string",
				"enum":        []string{"list", "status", "wait", "stop"},
				"description": "Operation to perform on background sub-agents.",
			},
			"subagent_id": map[string]any{
				"type":        "string",
				"description": "ID returned by spawn_subagent. Required for status and stop; optional for wait (waits for any running sub-agent when omitted).",
			},
			"timeout_seconds": map[string]any{
				"type":        "integer",
				"description": "Maximum seconds to wait when action is 'wait' (default 30, max 120).",
				"default":     30,
			},
		},
		[]string{"action"},
	)
}

func AgentToolDefQuestion() AgentChatTool {
	return AgentToolDefinitionOptional(
		AgentToolNameQuestion,
		"Ask the user one or more structured questions during execution to gather preferences, clarify ambiguous requirements, or confirm important decisions. Keep each header short (max 30 characters) and each option label concise (1-5 words) with an optional brief description. Put your recommended option first and append '(Recommended)' to its label when appropriate. A free-text custom answer option is shown automatically unless `custom` is set to false; do not add a manual 'Other' option.",
		map[string]any{
			"questions": map[string]any{
				"type":        "array",
				"description": "Questions to ask the user (1 to 6 questions).",
				"minItems":    1,
				"maxItems":    6,
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"question": map[string]any{
							"type":        "string",
							"description": "Complete question text shown to the user.",
						},
						"header": map[string]any{
							"type":        "string",
							"description": "Very short label (max 30 chars) used as the tab/chip title.",
						},
						"options": map[string]any{
							"type":        "array",
							"description": "Available choices for this question.",
							"items": map[string]any{
								"type": "object",
								"properties": map[string]any{
									"label": map[string]any{
										"type":        "string",
										"description": "Concise display text for the option (1-5 words).",
									},
									"description": map[string]any{
										"type":        "string",
										"description": "Optional short explanation of the choice.",
									},
								},
								"required": []string{"label"},
							},
						},
						"multiple": map[string]any{
							"type":        "boolean",
							"description": "Allow selecting multiple options (default false).",
							"default":     false,
						},
						"custom": map[string]any{
							"type":        "boolean",
							"description": "Allow typing a custom free-text answer (default true).",
							"default":     true,
						},
					},
					"required": []string{"question", "header", "options"},
				},
			},
		},
		[]string{"questions"},
	)
}

func AgentParseQuestionArgs(call AgentChatToolCall) ([]AgentQuestionItem, string) {
	var raw struct {
		Questions []struct {
			Header   string `json:"header"`
			Question string `json:"question"`
			Options  []struct {
				Label       string `json:"label"`
				Description string `json:"description"`
			} `json:"options"`
			Multiple bool  `json:"multiple"`
			Custom   *bool `json:"custom"`
		} `json:"questions"`
	}
	if errMsg := AgentToolDecodeArgs(call, &raw); errMsg != "" {
		return nil, errMsg
	}
	if len(raw.Questions) == 0 {
		return nil, "questions must contain at least one question"
	}
	if len(raw.Questions) > 6 {
		raw.Questions = raw.Questions[:6]
	}
	items := make([]AgentQuestionItem, 0, len(raw.Questions))
	for i, q := range raw.Questions {
		questionText := strings.TrimSpace(q.Question)
		if questionText == "" {
			return nil, fmt.Sprintf("questions[%d].question must not be empty", i)
		}
		header := strings.TrimSpace(q.Header)
		if header == "" {
			header = fmt.Sprintf("Question %d", i+1)
		}
		if len(header) > 40 {
			header = header[:40]
		}
		customAllowed := true
		if q.Custom != nil {
			customAllowed = *q.Custom
		}
		options := make([]AgentQuestionOption, 0, len(q.Options))
		for _, opt := range q.Options {
			label := strings.TrimSpace(opt.Label)
			if label == "" {
				continue
			}
			options = append(options, AgentQuestionOption{
				Label:       label,
				Description: strings.TrimSpace(opt.Description),
			})
			if len(options) >= 12 {
				break
			}
		}
		if len(options) == 0 && !customAllowed {
			return nil, fmt.Sprintf("questions[%d] must provide at least one option or allow custom answers", i)
		}
		items = append(items, AgentQuestionItem{
			Header:   header,
			Question: questionText,
			Options:  options,
			Multiple: q.Multiple,
			Custom:   customAllowed,
		})
	}
	return items, ""
}

func AgentFormatQuestionResult(callId string, questions []AgentQuestionItem, decision AgentApprovalDecision) AgentToolResult {
	if !decision.Approved {
		reason := strings.TrimSpace(decision.Error)
		if reason == "" {
			reason = "user dismissed the questions without answering"
		}
		out := AgentToolJSON(map[string]any{
			"status": "dismissed",
			"reason": reason,
		})
		return AgentToolResult{
			Message: AgentToolMessage(callId, out),
			Output:  out,
		}
	}

	answers := make([]AgentQuestionAnswer, len(questions))
	summaryParts := make([]string, 0, len(questions))
	for i, q := range questions {
		var vals []string
		if i < len(decision.Answers) {
			for _, a := range decision.Answers[i].Answers {
				trimmed := strings.TrimSpace(a)
				if trimmed != "" {
					vals = append(vals, trimmed)
				}
			}
		}
		answers[i] = AgentQuestionAnswer{
			Question: q.Question,
			Answers:  vals,
		}
		formatted := "Unanswered"
		if len(vals) > 0 {
			formatted = strings.Join(vals, ", ")
		}
		summaryParts = append(summaryParts, fmt.Sprintf("%q=%q", q.Question, formatted))
	}

	out := AgentToolJSON(map[string]any{
		"status":  "answered",
		"answers": answers,
		"summary": fmt.Sprintf("User has answered your questions: %s. Continue with these answers.", strings.Join(summaryParts, ", ")),
	})
	return AgentToolResult{
		Message: AgentToolMessage(callId, out),
		Output:  out,
	}
}

func AgentToolJSON(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return `{"error":"failed to encode tool result"}`
	}
	return string(data)
}

func AgentToolMessage(callId string, output string) AgentChatMessage {
	return AgentChatMessage{
		Role:       "tool",
		ToolCallID: callId,
		Content:    AgentTextContent(output),
	}
}

func AgentToolError(callId string, message string) AgentChatMessage {
	return AgentToolMessage(callId, AgentToolJSON(map[string]any{"error": message}))
}

func AgentToolDecodeArgs(call AgentChatToolCall, target any) string {
	if !json.Valid([]byte(call.Function.Arguments)) {
		return "tool arguments must be valid JSON"
	}
	if err := json.Unmarshal([]byte(call.Function.Arguments), target); err != nil {
		return "tool arguments do not match the expected schema"
	}
	return ""
}

func AgentToolStatus(result AgentToolResult) string {
	if result.Error != "" {
		return "error"
	}
	return "completed"
}

func AgentToolChatPart(call AgentChatToolCall, status string, body string) AgentMessagePart {
	name := strings.TrimSpace(call.Function.Name)
	return AgentMessagePart{
		Kind:     "tool",
		Summary:  name,
		Text:     agentToolPartClip(call.Function.Arguments),
		Body:     body,
		ToolName: name,
		Status:   status,
	}
}

func AgentToolPartBody(call AgentChatToolCall, result AgentToolResult) string {
	var sections []string
	if strings.TrimSpace(call.Function.Arguments) != "" {
		sections = append(sections, "Arguments:\n"+agentToolPartClip(call.Function.Arguments))
	}
	if strings.TrimSpace(result.Output) != "" {
		sections = append(sections, "Result:\n"+agentToolPartClip(result.Output))
	}
	if strings.TrimSpace(result.Error) != "" {
		sections = append(sections, "Error:\n"+agentToolPartClip(result.Error))
	}
	return strings.Join(sections, "\n\n")
}

func agentToolPartClip(value string) string {
	const limit = 64 * 1024
	if len(value) <= limit {
		return value
	}
	return strings.ToValidUTF8(value[:limit], "") + "\n[output truncated]"
}

func AgentBashValidate(command string) string {
	command = strings.TrimSpace(command)
	if command == "" {
		return "command must not be empty"
	}
	lower := strings.ToLower(command)
	blocked := []string{":(){", "mkfs"}
	for _, pattern := range blocked {
		if strings.Contains(lower, pattern) {
			return fmt.Sprintf("command is blocked by safety guard: %s", strings.TrimSpace(pattern))
		}
	}
	interactive := []string{"vim", "vi", "nano", "less", "more", "top", "htop"}
	for _, cmd := range interactive {
		if regexp.MustCompile(`(^|[;&|()\s])` + regexp.QuoteMeta(cmd) + `($|[;&|()\s])`).MatchString(lower) {
			if lower == cmd || strings.HasPrefix(lower, cmd+" ") || strings.Contains(lower, "| "+cmd) || strings.Contains(lower, "; "+cmd) {
				return fmt.Sprintf("interactive command is not supported in non-interactive bash: %s", cmd)
			}
		}
	}
	return ""
}

func AgentBashTimeout(timeoutMs int) time.Duration {
	if timeoutMs <= 0 {
		return AgentBashDefaultTimeout
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	if timeout > AgentBashMaxTimeout {
		return AgentBashMaxTimeout
	}
	if timeout < time.Second {
		return time.Second
	}
	return timeout
}

type AgentBashResult struct {
	Stdout         string
	Stderr         string
	ExitCode       int
	TimedOut       bool
	Truncated      bool
	FullOutputPath string
	FullStderrPath string
	Err            string
}

func AgentBashRunLocal(ctx context.Context, command string, cwd string, timeout time.Duration) AgentBashResult {
	if errMsg := AgentBashValidate(command); errMsg != "" {
		return AgentBashResult{Err: errMsg}
	}
	cwd = strings.TrimSpace(cwd)
	if cwd == "" || cwd == "." {
		cwd = AgentDefaultWorkspaceDir
	}
	if !filepath.IsAbs(cwd) {
		return AgentBashResult{Err: "cwd must be an absolute path"}
	}
	if timeout <= 0 {
		timeout = AgentBashDefaultTimeout
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.Command("/bin/bash", "-lc", command)
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}

	stdout := agentNewTailSpillBuffer(AgentBashOutputLimit, "ucloud-bash-stdout")
	stderr := agentNewTailSpillBuffer(AgentBashStderrLimit, "ucloud-bash-stderr")
	defer stdout.Close()
	defer stderr.Close()
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		return AgentBashResult{Err: err.Error()}
	}

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	var waitErr error
	timedOut := false
	select {
	case waitErr = <-done:
	case <-runCtx.Done():
		if ctx.Err() == nil {
			timedOut = true
		}
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		waitErr = <-done
	}

	stdout.Close()
	stderr.Close()

	result := AgentBashResult{
		Stdout:         stdout.String(),
		Stderr:         stderr.String(),
		TimedOut:       timedOut,
		Truncated:      stdout.truncated || stderr.truncated,
		FullOutputPath: stdout.spillPath,
		FullStderrPath: stderr.spillPath,
	}
	if waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			result.ExitCode = exitErr.ExitCode()
		}
		if timedOut {
			result.Err = "command timed out"
		} else if ctx.Err() != nil {
			result.Err = "command cancelled"
		} else {
			result.Err = waitErr.Error()
		}
	}
	return result
}

func AgentBashToolResult(callId string, result AgentBashResult) AgentToolResult {
	output := map[string]any{
		"stdout":    result.Stdout,
		"exit_code": result.ExitCode,
	}
	if result.Stderr != "" {
		output["stderr"] = result.Stderr
	}
	if result.TimedOut {
		output["timed_out"] = true
	}
	if result.Truncated {
		output["truncated"] = true
	}
	if result.FullOutputPath != "" {
		output["full_output_path"] = result.FullOutputPath
	}
	if result.FullStderrPath != "" {
		output["full_stderr_path"] = result.FullStderrPath
	}
	if result.Err != "" {
		output["error"] = result.Err
	}
	encoded := AgentToolJSON(output)
	toolResult := AgentToolResult{
		Message: AgentToolMessage(callId, encoded),
		Output:  encoded,
	}
	if result.TimedOut {
		toolResult.Error = "tool timed out"
	} else if result.Err != "" {
		toolResult.Error = result.Err
	}
	return toolResult
}

func AgentWebFetchTimeoutMs(timeoutMs int) int {
	if timeoutMs <= 0 {
		return AgentWebFetchDefaultMs
	}
	if timeoutMs > AgentWebFetchMaxMs {
		return AgentWebFetchMaxMs
	}
	if timeoutMs < 1000 {
		return 1000
	}
	return timeoutMs
}

func AgentWebFetchRun(ctx context.Context, call AgentChatToolCall, cacheDir string, transport *http.Transport) AgentToolResult {
	var args struct {
		URL        string `json:"url"`
		Format     string `json:"format"`
		TimeoutMs  int    `json:"timeout_ms"`
		MaxTokens  int    `json:"max_tokens"`
		Query      string `json:"query"`
		DocumentID string `json:"document_id"`
		Cursor     string `json:"cursor"`
	}
	if errMsg := AgentToolDecodeArgs(call, &args); errMsg != "" {
		return AgentToolResult{Message: AgentToolError(call.Id, errMsg), Error: errMsg}
	}
	args.URL = strings.TrimSpace(args.URL)
	if args.URL == "" && args.DocumentID == "" {
		return AgentToolResult{Message: AgentToolError(call.Id, "url or document_id is required"), Error: "url or document_id is required"}
	}
	args.Format = strings.ToLower(strings.TrimSpace(args.Format))
	if args.Format == "" {
		args.Format = "markdown"
	}
	if args.Format != "markdown" && args.Format != "html" {
		return AgentToolResult{Message: AgentToolError(call.Id, "format must be markdown or html"), Error: "format must be markdown or html"}
	}
	args.TimeoutMs = AgentWebFetchTimeoutMs(args.TimeoutMs)
	if args.MaxTokens <= 0 {
		args.MaxTokens = inferencetools.WebFetchDefaultTokens
	}
	args.MaxTokens = min(args.MaxTokens, inferencetools.WebFetchMaxTokens)

	payload := AgentToolJSON(args)
	output, err := inferencetools.WebFetchExecute(ctx, payload, cacheDir, transport)
	if err != nil {
		msg := err.Error()
		return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
	}
	output = strings.TrimSpace(output)
	if !json.Valid([]byte(output)) {
		msg := "web fetch returned an invalid or incomplete result"
		return AgentToolResult{Message: AgentToolError(call.Id, msg), Output: output, Error: msg}
	}
	return AgentToolResult{
		Message: AgentToolMessage(call.Id, output),
		Output:  output,
	}
}
