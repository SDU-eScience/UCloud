package inference

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
	job_introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundToolNameBash                    = "bash"
	playgroundToolNameProcess                 = "process"
	playgroundToolNameRead                    = "read"
	playgroundToolNameWrite                   = "write"
	playgroundToolNameEdit                    = "edit"
	playgroundToolNameGlob                    = "glob"
	playgroundToolNameGrep                    = "grep"
	playgroundToolNameWebFetch                = "web_fetch"
	playgroundToolNameRequestInternetAccess   = "request_internet_access"
	playgroundToolNameProposeWorkbench        = "propose_workbench"
	playgroundToolNameProposeInitScriptUpdate = "propose_init_script_update"
	playgroundToolNameTestInitScript          = "test_init_script"
	playgroundToolNameRequestFolderMount      = "request_folder_mount"
	playgroundToolNameRequestExtendTime       = "request_extend_time"
	playgroundToolNameAttachJobFile           = "attach_job_file"
	playgroundToolNameExposePort              = "expose_port"
	playgroundToolNameClosePort               = "close_port"
	playgroundToolNameSpawnSubagent           = "spawn_subagent"
	playgroundToolNameSubagent                = "subagent"
	playgroundToolNameQuestion                = "question"
	playgroundToolNameSkill                   = "skill"

	playgroundWebFetchDefaultMs = 15000
	playgroundWebFetchMaxMs     = 30000
	playgroundToolBodyMaxBytes  = 64 * 1024
	playgroundToolModelMaxBytes = 64 * 1024
)

type playgroundToolResult struct {
	Message            InferenceChatMessage
	Output             string
	Error              string
	Parts              []playgroundChatMessagePart
	NestedInstructions []job_introspection.AgentNestedInstruction
	HandoffToWorkspace bool
}

type playgroundToolOutputBudgetKey struct{}

func playgroundPropStr(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}

func playgroundPropInt(desc string, def int, minVal int, maxVal int) map[string]any {
	m := map[string]any{"type": "integer", "description": desc}
	if def > 0 {
		m["default"] = def
	}
	if minVal > 0 {
		m["minimum"] = minVal
	}
	if maxVal > 0 {
		m["maximum"] = maxVal
	}
	return m
}

func playgroundPropBool(desc string, def bool) map[string]any {
	return map[string]any{"type": "boolean", "description": desc, "default": def}
}

func playgroundPropEnum(desc string, values []string, def string) map[string]any {
	m := map[string]any{"type": "string", "description": desc, "enum": values}
	if def != "" {
		m["default"] = def
	}
	return m
}

func playgroundToolDefinition(name string, description string, properties map[string]any, required []string) InferenceChatTool {
	return InferenceChatTool{
		Type: "function",
		Function: InferenceChatToolFunction{
			Name:        name,
			Description: description,
			Strict:      util.OptValue(true),
			Parameters: map[string]any{
				"type":                 "object",
				"properties":           properties,
				"required":             required,
				"additionalProperties": false,
			},
		},
	}
}

func playgroundToolDefinitionOptional(name string, description string, properties map[string]any, required []string) InferenceChatTool {
	t := playgroundToolDefinition(name, description, properties, required)
	t.Function.Strict = util.OptValue(false)
	return t
}

func playgroundToolDecodeArgs(call InferenceChatToolCall, target any) string {
	raw := strings.TrimSpace(call.Function.Arguments)
	if raw == "" {
		raw = "{}"
	}
	if err := json.Unmarshal([]byte(raw), target); err != nil {
		return "tool arguments must be valid JSON"
	}
	return ""
}

func playgroundToolJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		return "{}"
	}
	return string(encoded)
}

func playgroundToolMessage(callId string, content string) InferenceChatMessage {
	return InferenceChatMessage{
		Role:       "tool",
		ToolCallID: callId,
		Content:    inferenceChatTextContent(content),
	}
}

func playgroundToolError(callId string, message string) InferenceChatMessage {
	return playgroundToolMessage(callId, playgroundToolJSON(map[string]string{"error": message}))
}

func playgroundToolOK(callId string, value any) playgroundToolResult {
	out := playgroundToolJSON(value)
	return playgroundToolResult{Message: playgroundToolMessage(callId, out), Output: out}
}

func playgroundToolFail(callId string, message string) playgroundToolResult {
	return playgroundToolResult{Message: playgroundToolError(callId, message), Error: message}
}

func playgroundToolDefWebFetch() InferenceChatTool {
	return playgroundToolDefinitionOptional(
		playgroundToolNameWebFetch,
		"Fetch a public URL or read a cached document (10-minute TTL). Returns clean content, estimated token counts, download_truncated, and next_cursor. Batch up to 3 independent URLs concurrently. Reuse document_id with next_cursor instead of re-fetching.",
		map[string]any{
			"url":         playgroundPropStr("Public http or https URL. Required unless document_id is supplied."),
			"format":      playgroundPropEnum("Output format: markdown (preferred) or html.", []string{"markdown", "html"}, "markdown"),
			"timeout_ms":  playgroundPropInt("Optional timeout in milliseconds, capped server-side.", playgroundWebFetchDefaultMs, 1000, playgroundWebFetchMaxMs),
			"max_tokens":  playgroundPropInt("Estimated content token budget (default 8000, max 24000; reduced as needed to fit chat context).", inferencetools.WebFetchDefaultTokens, 1, inferencetools.WebFetchMaxTokens),
			"query":       playgroundPropStr("Optional search terms to rank matching sections. Keep unchanged when continuing."),
			"document_id": playgroundPropStr("Cached document ID from a previous fetch."),
			"cursor":      playgroundPropStr("Pass next_cursor with the same document_id and query to continue reading."),
		},
		[]string{},
	)
}

func playgroundToolDefRequestInternet() InferenceChatTool {
	return playgroundToolDefinition(
		playgroundToolNameRequestInternetAccess,
		"Ask the user for permission to access the internet. Call this tool when answering the question requires internet access.",
		map[string]any{"reason": playgroundPropStr("Short explanation of why internet access is needed.")},
		[]string{"reason"},
	)
}

func playgroundToolDefProposeWorkbench() InferenceChatTool {
	return playgroundToolDefinitionOptional(
		playgroundToolNameProposeWorkbench,
		"Propose creating a persistent UCloud workbench so you can run bash commands, install packages, and work directly in a user folder. The user will review and confirm the workbench before it starts.",
		map[string]any{
			"reason":                     playgroundPropStr("Clear, concise explanation of why a workbench is needed."),
			"name":                       playgroundPropStr("Short human-readable workbench name."),
			"min_cpu":                    map[string]any{"type": "number", "description": "Minimum CPU cores.", "default": 1},
			"min_memory_gb":              map[string]any{"type": "number", "description": "Minimum RAM in GB.", "default": 2},
			"suggested_duration_minutes": playgroundPropInt("Suggested job duration in minutes.", 60, 0, 0),
			"suggested_folder_name":      playgroundPropStr("Short lowercase dash-separated working folder name."),
			"suggested_folders_hint":     playgroundPropStr("Optional hint describing which existing user folder to use."),
			"init_script":                playgroundPropStr("Optional bash initialization script for container-level packages (no /work, /mnt/ucloud, or EasyBuild references)."),
		},
		[]string{"reason"},
	)
}

func playgroundToolDefProposeInitScript() InferenceChatTool {
	return playgroundToolDefinition(
		playgroundToolNameProposeInitScriptUpdate,
		"Propose updating the configured workbench's initialization script (init.sh). The user reviews it before it is saved. If no job is running, approval also restarts the workbench in place.",
		map[string]any{
			"reason":      playgroundPropStr("Clear explanation of what changed and why."),
			"init_script": playgroundPropStr("Complete bash initialization script to save as init.sh (or empty string to clear it)."),
		},
		[]string{"reason", "init_script"},
	)
}

func playgroundToolDefTestInitScript(canBuildCache bool) InferenceChatTool {
	modes := []string{"local"}
	modeDesc := "Test mode: \"local\" runs syntax/lint checks and executes inside this container with cwd=/ and minimal env."
	if canBuildCache {
		modes = []string{"local", "build"}
		modeDesc = "Test mode: \"local\" runs fast syntax/lint + container test; \"build\" runs the clean UCloud preparation pod on the base image and caches the image on success."
	}
	return playgroundToolDefinitionOptional(
		playgroundToolNameTestInitScript,
		"Validate and test a candidate workbench initialization script (or the saved init.sh).",
		map[string]any{
			"mode":       playgroundPropEnum(modeDesc, modes, "local"),
			"script":     playgroundPropStr("Optional bash script content. If omitted, tests the saved init.sh."),
			"timeout_ms": playgroundPropInt("Optional timeout in milliseconds for local mode.", 120000, 1000, 300000),
		},
		[]string{},
	)
}

func playgroundToolDefQuestion() InferenceChatTool {
	return playgroundToolDefinitionOptional(
		playgroundToolNameQuestion,
		"Ask the user one or more structured questions to gather preferences or clarify ambiguous requirements. Put the recommended option first with '(Recommended)'. A free-text custom answer is shown automatically unless custom=false.",
		map[string]any{
			"questions": map[string]any{
				"type": "array", "description": "Questions to ask (1 to 6).", "minItems": 1, "maxItems": 6,
				"items": map[string]any{
					"type": "object",
					"properties": map[string]any{
						"question": playgroundPropStr("Complete question text."),
						"header":   playgroundPropStr("Short chip title (max 30 chars)."),
						"options": map[string]any{
							"type": "array", "description": "Available choices.",
							"items": map[string]any{
								"type": "object",
								"properties": map[string]any{
									"label":       playgroundPropStr("Concise option label."),
									"description": playgroundPropStr("Optional brief explanation."),
								},
								"required": []string{"label"},
							},
						},
						"multiple": playgroundPropBool("Allow selecting multiple options.", false),
						"custom":   playgroundPropBool("Allow typing a custom free-text answer.", true),
					},
					"required": []string{"question", "header", "options"},
				},
			},
		},
		[]string{"questions"},
	)
}

func playgroundToolDefSkill() InferenceChatTool {
	return playgroundToolDefinition(
		playgroundToolNameSkill,
		"Load the full instructions for one of the available skills listed in the system prompt.",
		map[string]any{"name": playgroundPropStr("Exact skill name from the Available skills list.")},
		[]string{"name"},
	)
}

func playgroundToolDefsPod(readOnly bool) []InferenceChatTool {
	tools := []InferenceChatTool{
		playgroundToolDefinitionOptional(
			playgroundToolNameRead,
			"Read a file with line numbers, or list directory entries. Capped at 50 KB or 2000 lines per call.",
			map[string]any{
				"path":   playgroundPropStr("Relative or absolute file or directory path."),
				"offset": playgroundPropInt("1-based line or entry number to start from.", 1, 1, 0),
				"limit":  playgroundPropInt("Maximum lines or entries (default 2000, max 2000).", 2000, 1, 2000),
			},
			[]string{"path"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameGlob,
			"Find files by glob pattern relative to the workspace (supports **).",
			map[string]any{
				"pattern": playgroundPropStr("Glob pattern such as **/*.go."),
				"path":    playgroundPropStr("Optional base directory."),
				"limit":   playgroundPropInt("Maximum matches (default 200, max 1000).", 200, 1, 1000),
			},
			[]string{"pattern"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameGrep,
			"Search file contents with a Go regular expression.",
			map[string]any{
				"pattern":        playgroundPropStr("Go regular expression."),
				"path":           playgroundPropStr("Optional base directory."),
				"glob":           playgroundPropStr("Optional glob filter for file paths."),
				"case_sensitive": playgroundPropBool("Match case-sensitively.", true),
				"limit":          playgroundPropInt("Maximum matching lines (default 100, max 500).", 100, 1, 500),
			},
			[]string{"pattern"},
		),
	}
	if readOnly {
		return tools
	}
	return append(tools,
		playgroundToolDefinition(
			playgroundToolNameWrite,
			"Create or overwrite a file. Parent directories are created automatically. Prefer edit for existing files.",
			map[string]any{
				"path":    playgroundPropStr("Relative or absolute file path."),
				"content": playgroundPropStr("Complete file content to write."),
			},
			[]string{"path", "content"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameEdit,
			"Replace exact text in an existing file. Pass old_string/new_string for a single edit, or edits[] for disjoint atomic edits.",
			map[string]any{
				"path":        playgroundPropStr("Relative or absolute file path."),
				"old_string":  playgroundPropStr("Exact text to replace."),
				"new_string":  playgroundPropStr("Replacement text."),
				"replace_all": playgroundPropBool("Replace every occurrence.", false),
				"edits": map[string]any{
					"type": "array", "description": "Disjoint replacements applied atomically.",
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"old_string":  playgroundPropStr("Exact text to replace."),
							"new_string":  playgroundPropStr("Replacement text."),
							"replace_all": playgroundPropBool("Replace every occurrence.", false),
						},
						"required":             []string{"old_string", "new_string"},
						"additionalProperties": false,
					},
				},
			},
			[]string{"path"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameBash,
			"Run a shell command inside the attached UCloud workbench job. Set background=true for servers/watchers to get a process_id managed with the process tool.",
			map[string]any{
				"command":    playgroundPropStr("Shell command to execute."),
				"cwd":        playgroundPropStr("Optional absolute working directory."),
				"timeout_ms": playgroundPropInt("Foreground timeout in ms (default 30000, max 300000).", 30000, 1000, 300000),
				"background": playgroundPropBool("Run in background and return process_id.", false),
			},
			[]string{"command"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameProcess,
			"Manage background processes started with bash background=true (list, output, wait, kill).",
			map[string]any{
				"action":        playgroundPropEnum("Action to perform.", []string{"list", "output", "wait", "kill"}, ""),
				"process_id":    playgroundPropStr("Process ID returned by background bash."),
				"timeout_ms":    playgroundPropInt("Wait timeout in ms (default 10000, max 60000).", 10000, 1, 60000),
				"max_bytes":     playgroundPropInt("Max combined stdout/stderr bytes. The returned chunk is also limited by the available chat context; use the returned cursors to continue.", 65536, 1, 262144),
				"stdout_cursor": map[string]any{"type": "integer", "description": "Stdout byte cursor from previous result."},
				"stderr_cursor": map[string]any{"type": "integer", "description": "Stderr byte cursor from previous result."},
			},
			[]string{"action"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameAttachJobFile,
			"Attach a file from the job working folder or a mounted UCloud folder to the current chat reply. Supported images and videos are snapshotted and return a markdown embed.",
			map[string]any{
				"path":  playgroundPropStr("Absolute path inside the job working folder or mounted UCloud folder."),
				"label": playgroundPropStr("Optional display label."),
			},
			[]string{"path"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameExposePort,
			"Expose an HTTP/HTTPS/WebSocket server running in the workbench job on a private UCloud-authenticated web link. Server must listen on 0.0.0.0.",
			map[string]any{
				"port":   playgroundPropInt("TCP port (1-65535).", 0, 1, 65535),
				"name":   playgroundPropStr("Optional short hostname-safe label."),
				"reason": playgroundPropStr("Brief explanation of what is running on this port."),
				"tls":    playgroundPropBool("Set true only if server speaks HTTPS/TLS.", false),
				"path":   playgroundPropStr("Optional relative URL path starting with /."),
			},
			[]string{"port", "reason"},
		),
		playgroundToolDefinition(
			playgroundToolNameClosePort,
			"Remove a previously exposed private web interface on the workbench job.",
			map[string]any{"name": playgroundPropStr("Name of the exposed interface to close.")},
			[]string{"name"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameRequestFolderMount,
			"Ask the user to mount an additional UCloud folder into the running compute job.",
			map[string]any{
				"reason":         playgroundPropStr("Why this folder is needed."),
				"folder_hint":    playgroundPropStr("Short description of which folder to select."),
				"suggested_path": playgroundPropStr("Optional UCloud folder path if known."),
			},
			[]string{"reason"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameRequestExtendTime,
			"Ask the user to extend the time allocation of the attached compute job.",
			map[string]any{
				"reason":         playgroundPropStr("Why more time is needed."),
				"extend_minutes": playgroundPropInt("Suggested additional minutes.", 60, 1, 0),
			},
			[]string{"reason"},
		),
	)
}

func playgroundToolDefsSubagents() []InferenceChatTool {
	return []InferenceChatTool{
		playgroundToolDefinitionOptional(
			playgroundToolNameSpawnSubagent,
			"Spawn an asynchronous background sub-agent with an isolated context window. Returns subagent_id immediately.",
			map[string]any{
				"title":  playgroundPropStr("Short 3-6 word task title."),
				"prompt": playgroundPropStr("Complete, self-contained task instructions and context."),
				"mode":   playgroundPropEnum("Execution mode: explore (read-only) or general (full tools).", []string{"general", "explore"}, "general"),
			},
			[]string{"title", "prompt"},
		),
		playgroundToolDefinitionOptional(
			playgroundToolNameSubagent,
			"Inspect, wait for, or stop background sub-agents started with spawn_subagent.",
			map[string]any{
				"action":          playgroundPropEnum("Operation to perform.", []string{"list", "status", "wait", "stop"}, ""),
				"subagent_id":     playgroundPropStr("ID returned by spawn_subagent."),
				"timeout_seconds": playgroundPropInt("Maximum seconds to wait (default 30, max 120).", 30, 1, 120),
			},
			[]string{"action"},
		),
	}
}

func (app *InferencePlaygroundApp) playgroundToolCatalog(opts playgroundPromptOptions) []InferenceChatTool {
	if opts.DisableTools {
		return nil
	}
	isExplore := opts.IsSubagent && opts.SubagentMode == "explore"
	tools := playgroundToolDefsPod(isExplore)
	tools = append(tools, playgroundToolDefWebFetch(), playgroundToolDefSkill())
	if !isExplore {
		tools = append(tools, playgroundToolDefTestInitScript(shared.ServiceConfig.Registry.Enabled))
	}
	if !opts.IsSubagent {
		if !shared.IsSensitiveProject(app.Owner.Project.Value) {
			tools = append(tools, playgroundToolDefRequestInternet())
		}
		tools = append(tools, playgroundToolDefProposeWorkbench(), playgroundToolDefProposeInitScript(), playgroundToolDefQuestion())
		tools = append(tools, playgroundToolDefsSubagents()...)
	}
	if !isExplore {
		tools = append(tools, playgroundImageToolDefinitions(app.ImageGenerationModel != "", app.ImageEditModel != "")...)
		if app.TranscriptionModel != "" {
			tools = append(tools, app.playgroundTranscriptionToolDefinition())
		}
	}
	return tools
}

func playgroundToolAvailable(name string, opts playgroundPromptEnvironment, hasSkills bool) bool {
	ws := opts.Workspace
	switch name {
	case playgroundToolNameRead, playgroundToolNameWrite, playgroundToolNameEdit,
		playgroundToolNameGlob, playgroundToolNameGrep, playgroundToolNameBash, playgroundToolNameProcess,
		playgroundToolNameAttachJobFile, playgroundToolNameExposePort, playgroundToolNameClosePort,
		playgroundToolNameRequestFolderMount, playgroundToolNameRequestExtendTime:
		return ws != nil
	case playgroundToolNameWebFetch:
		if ws != nil {
			return ws.InternetAccess == playgroundWorkbenchInternetEnabled
		}
		return !opts.InternetDenied
	case playgroundToolNameRequestInternetAccess:
		return ws != nil && ws.InternetAccess != playgroundWorkbenchInternetEnabled && !ws.InternetAccessRequested
	case playgroundToolNameProposeWorkbench:
		return ws == nil && opts.WorkbenchId == ""
	case playgroundToolNameProposeInitScriptUpdate:
		return opts.WorkbenchId != "" && (ws == nil || ws.WorkbenchId != "")
	case playgroundToolNameTestInitScript:
		return ws != nil && ws.WorkbenchId != ""
	case playgroundToolNameSkill:
		return hasSkills
	default:
		return true
	}
}

func (app *InferencePlaygroundApp) playgroundToolDispatchWorkspace(threadId string, name string, expected playgroundPromptEnvironment) (*playgroundWorkspaceContext, string) {
	switch name {
	case playgroundToolNameQuestion, playgroundToolNameSpawnSubagent, playgroundToolNameSubagent,
		"generate_image", "edit_image", "transcribe_file":
		return expected.Workspace, ""
	}

	app.mu.Lock()
	thread, exists := app.threadByIdLocked(threadId)
	if !exists {
		app.mu.Unlock()
		return nil, "the chat thread is no longer available"
	}
	current := playgroundPromptEnvironment{
		WorkbenchId:    thread.WorkbenchId,
		InternetDenied: thread.InternetAccess == playgroundInternetDenied,
	}
	jobId := ""
	if thread.Workspace != nil {
		jobId = thread.Workspace.JobId
	}
	wb, hasWorkbench := app.workbenchByIdLocked(thread.WorkbenchId)
	if hasWorkbench && jobId == "" {
		jobId = wb.JobId
	}
	if expected.Workspace != nil {
		copy := *expected.Workspace
		if hasWorkbench {
			copy.InternetAccess = playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess)
			copy.InternetAccessRequested = wb.InternetAccessRequested
			copy.AllowExposePorts = wb.AllowExposePorts
		}
		current.Workspace = &copy
	}
	app.mu.Unlock()

	if current.WorkbenchId != expected.WorkbenchId {
		return nil, "the attached workbench changed after this tool call was requested"
	}
	if ws := current.Workspace; ws != nil && (ws.JobId != jobId || (ws.WorkbenchId != "" && !hasWorkbench)) {
		return nil, "the attached workspace changed after this tool call was requested"
	}
	if jobId != "" {
		job, errMsg := playgroundValidateWorkspaceJob(app.Owner, jobId)
		running := errMsg == "" && job != nil && job.Status.State == orcapi.JobStateRunning
		if running != (current.Workspace != nil) {
			return nil, "the workspace job is no longer in the state required for this tool call"
		}
	}
	if !playgroundToolAvailable(name, current, true) {
		return nil, "tool is no longer available in the current environment"
	}
	return current.Workspace, ""
}

func playgroundParseQuestionArgs(call InferenceChatToolCall) ([]playgroundQuestionItem, string) {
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
	if errMsg := playgroundToolDecodeArgs(call, &raw); errMsg != "" {
		return nil, errMsg
	}
	if len(raw.Questions) == 0 {
		return nil, "questions must contain at least one question"
	}
	if len(raw.Questions) > 6 {
		raw.Questions = raw.Questions[:6]
	}
	items := make([]playgroundQuestionItem, 0, len(raw.Questions))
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
		customAllowed := q.Custom == nil || *q.Custom
		options := make([]playgroundQuestionOption, 0, len(q.Options))
		for _, opt := range q.Options {
			label := strings.TrimSpace(opt.Label)
			if label == "" {
				continue
			}
			options = append(options, playgroundQuestionOption{Label: label, Description: strings.TrimSpace(opt.Description)})
			if len(options) >= 12 {
				break
			}
		}
		if len(options) == 0 && !customAllowed {
			return nil, fmt.Sprintf("questions[%d] must provide at least one option or allow custom answers", i)
		}
		items = append(items, playgroundQuestionItem{
			Header:   header,
			Question: questionText,
			Options:  options,
			Multiple: q.Multiple,
			Custom:   customAllowed,
		})
	}
	return items, ""
}

func playgroundFormatQuestionResult(callId string, questions []playgroundQuestionItem, decision playgroundApprovalDecision) playgroundToolResult {
	if !decision.Approved {
		reason := strings.TrimSpace(decision.Error)
		if reason == "" {
			reason = "user dismissed the questions without answering"
		}
		return playgroundToolOK(callId, map[string]any{"status": "dismissed", "reason": reason})
	}
	answers := make([]playgroundQuestionAnswer, len(questions))
	summaryParts := make([]string, 0, len(questions))
	for i, q := range questions {
		var vals []string
		if i < len(decision.Answers) {
			for _, a := range decision.Answers[i].Answers {
				if trimmed := strings.TrimSpace(a); trimmed != "" {
					vals = append(vals, trimmed)
				}
			}
		}
		answers[i] = playgroundQuestionAnswer{Question: q.Question, Answers: vals}
		joined := "(unanswered)"
		if len(vals) > 0 {
			joined = strings.Join(vals, ", ")
		}
		summaryParts = append(summaryParts, fmt.Sprintf("%q=%q", q.Question, joined))
	}
	return playgroundToolOK(callId, map[string]any{
		"status":  "answered",
		"answers": answers,
		"summary": "User answered: " + strings.Join(summaryParts, ", "),
	})
}

func (app *InferencePlaygroundApp) playgroundExecuteTool(
	ctx context.Context,
	turn *playgroundTurn,
	wsCtx *playgroundWorkspaceContext,
	call InferenceChatToolCall,
	seenNested map[string]bool,
) playgroundToolResult {
	name := strings.TrimSpace(call.Function.Name)
	if budget, ok := ctx.Value(playgroundToolOutputBudgetKey{}).(int); ok {
		call = playgroundToolLimitPage(call, name, budget)
	}
	switch name {
	case playgroundToolNameRead, playgroundToolNameWrite, playgroundToolNameEdit,
		playgroundToolNameGlob, playgroundToolNameGrep, playgroundToolNameBash, playgroundToolNameProcess:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundExecPodTool(ctx, turn.ThreadId, wsCtx, call, seenNested)

	case playgroundToolNameWebFetch:
		if wsCtx != nil {
			return app.playgroundExecPodTool(ctx, turn.ThreadId, wsCtx, call, seenNested)
		}
		return app.playgroundRunTier1WebFetch(ctx, turn.ThreadId, call)

	case playgroundToolNameTestInitScript:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		var modeArgs struct {
			Mode string `json:"mode"`
		}
		_ = playgroundToolDecodeArgs(call, &modeArgs)
		if strings.EqualFold(strings.TrimSpace(modeArgs.Mode), "build") {
			return app.playgroundRunTestInitScriptBuild(ctx, turn.ThreadId, wsCtx, call)
		}
		return app.playgroundExecPodTool(ctx, turn.ThreadId, wsCtx, call, seenNested)

	case playgroundToolNameAttachJobFile:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundToolAttachJobFile(turn.ThreadId, wsCtx.JobId, call)

	case playgroundToolNameExposePort:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundToolExposePort(ctx, turn.ThreadId, wsCtx, call)

	case playgroundToolNameClosePort:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundToolClosePort(wsCtx.JobId, call)

	case playgroundToolNameRequestInternetAccess:
		return app.playgroundToolRequestInternet(ctx, turn.ThreadId, wsCtx, call)

	case playgroundToolNameProposeWorkbench:
		return app.playgroundToolProposeWorkbench(ctx, turn.ThreadId, call)

	case playgroundToolNameProposeInitScriptUpdate:
		return app.playgroundToolProposeInitScript(ctx, turn.ThreadId, wsCtx, call)

	case playgroundToolNameRequestFolderMount:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundToolRequestFolderMount(ctx, turn.ThreadId, call)

	case playgroundToolNameRequestExtendTime:
		if wsCtx == nil {
			return playgroundToolFail(call.Id, "no workbench job is attached")
		}
		return app.playgroundToolRequestExtendTime(ctx, turn.ThreadId, call)

	case playgroundToolNameQuestion:
		return app.playgroundToolQuestion(ctx, turn.ThreadId, call)

	case playgroundToolNameSkill:
		return app.playgroundToolSkill(ctx, turn.ThreadId, wsCtx, call)

	case playgroundToolNameSpawnSubagent:
		return app.playgroundToolSpawnSubagent(ctx, turn.ThreadId, turn.ChatModel, call)

	case playgroundToolNameSubagent:
		return app.playgroundToolManageSubagent(ctx, turn.ThreadId, call)

	case "generate_image", "edit_image":
		return app.playgroundImageTool(ctx, call)

	case "transcribe_file":
		return app.playgroundTranscribeTool(ctx, call)

	default:
		return playgroundToolFail(call.Id, "unknown tool: "+name)
	}
}

func (app *InferencePlaygroundApp) playgroundRunTier1WebFetch(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		URL        string `json:"url"`
		Format     string `json:"format"`
		TimeoutMs  int    `json:"timeout_ms"`
		MaxTokens  int    `json:"max_tokens"`
		Query      string `json:"query"`
		DocumentID string `json:"document_id"`
		Cursor     string `json:"cursor"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	if !app.ensureInternetPermission(ctx, threadId, args.URL, "") {
		return playgroundToolFail(call.Id, "Internet access was declined by the user.")
	}
	args.URL = strings.TrimSpace(args.URL)
	if args.URL == "" && args.DocumentID == "" {
		return playgroundToolFail(call.Id, "url or document_id is required")
	}
	args.Format = strings.ToLower(strings.TrimSpace(args.Format))
	if args.Format == "" {
		args.Format = "markdown"
	}
	if args.Format != "markdown" && args.Format != "html" {
		return playgroundToolFail(call.Id, "format must be markdown or html")
	}
	if args.TimeoutMs <= 0 {
		args.TimeoutMs = playgroundWebFetchDefaultMs
	}
	args.TimeoutMs = min(max(args.TimeoutMs, 1000), playgroundWebFetchMaxMs)
	if args.MaxTokens <= 0 {
		args.MaxTokens = inferencetools.WebFetchDefaultTokens
	}
	args.MaxTokens = min(args.MaxTokens, inferencetools.WebFetchMaxTokens)

	output, err := inferencetools.WebFetchExecute(ctx, playgroundToolJSON(args), playgroundWebFetchCacheDir(app.Owner), playgroundHardenedWebFetchTransport())
	if err != nil {
		return playgroundToolFail(call.Id, err.Error())
	}
	output = strings.TrimSpace(output)
	if !json.Valid([]byte(output)) {
		return playgroundToolFail(call.Id, "web fetch returned an invalid or incomplete result")
	}
	return playgroundToolResult{Message: playgroundToolMessage(call.Id, output), Output: output}
}

func (app *InferencePlaygroundApp) playgroundToolQuestion(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	questions, errMsg := playgroundParseQuestionArgs(call)
	if errMsg != "" {
		return playgroundToolFail(call.Id, errMsg)
	}
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:     true,
		Kind:       playgroundApprovalQuestion,
		ThreadId:   threadId,
		ToolCallId: call.Id,
		Title:      "Questions",
		Questions:  questions,
	})
	return playgroundFormatQuestionResult(call.Id, questions, decision)
}

func (app *InferencePlaygroundApp) playgroundToolSkill(ctx context.Context, threadId string, wsCtx *playgroundWorkspaceContext, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Name string `json:"name"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	wbFolder, workDir := "", ""
	if wsCtx != nil {
		wbFolder = wsCtx.FolderPath
		workDir = wsCtx.WorkDir
	} else {
		app.mu.Lock()
		if thread, ok := app.threadByIdLocked(threadId); ok {
			wbFolder = thread.WorkspaceFolder
			if wb, has := app.workbenchByIdLocked(thread.WorkbenchId); has && wbFolder == "" {
				wbFolder = wb.FolderPath
			}
		}
		app.mu.Unlock()
	}
	loaded, ok := playgroundLoadSkillByName(app.Owner, wbFolder, workDir, args.Name, wsCtx != nil)
	if !ok {
		return playgroundToolFail(call.Id, fmt.Sprintf("skill %q not found", args.Name))
	}
	if wsCtx != nil && loaded.Scope != "workbench" {
		if stagedDir, stageErr := app.playgroundStageSkillOnPod(ctx, wsCtx.JobId, loaded); stageErr == nil && stagedDir != "" {
			loaded.BaseDir = stagedDir
		}
	}
	payload := map[string]any{
		"name":        loaded.Name,
		"description": loaded.Description,
		"scope":       loaded.Scope,
		"content":     loaded.Body,
	}
	if loaded.BaseDir != "" {
		payload["base_dir"] = loaded.BaseDir
	}
	if len(loaded.Files) > 0 {
		payload["files"] = loaded.Files
	}
	return playgroundToolOK(call.Id, payload)
}

func (app *InferencePlaygroundApp) playgroundToolRequestInternet(ctx context.Context, threadId string, wsCtx *playgroundWorkspaceContext, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason string `json:"reason"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	if wsCtx == nil {
		granted := app.ensureInternetPermission(ctx, threadId, "", args.Reason)
		return playgroundToolOK(call.Id, map[string]any{"granted": granted})
	}
	if shared.IsSensitiveProject(app.Owner.Project.Value) {
		return playgroundToolFail(call.Id, "Internet access cannot be enabled in a sensitive project.")
	}
	if wsCtx.InternetAccess == playgroundWorkbenchInternetEnabled {
		return playgroundToolOK(call.Id, map[string]any{"granted": true, "already_enabled": true})
	}
	if wsCtx.InternetAccessRequested {
		return playgroundToolFail(call.Id, "Internet access has already been requested for this workbench.")
	}
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:      true,
		Kind:        playgroundApprovalInternet,
		ThreadId:    threadId,
		ToolCallId:  call.Id,
		WorkbenchId: wsCtx.WorkbenchId,
		Title:       "Enable internet access",
		Reason:      strings.TrimSpace(args.Reason),
	})
	app.mu.Lock()
	var wbToSave *playgroundWorkbench
	if wb, ok := app.workbenchByIdLocked(wsCtx.WorkbenchId); ok {
		wb.InternetAccessRequested = true
		if decision.Approved {
			wb.InternetAccess = playgroundWorkbenchInternetEnabled
		}
		wb.UpdatedAt = time.Now().UnixMilli()
		c := *wb
		wbToSave = &c
		app.hubBroadcastWorkbenchUpsertLocked(c)
	}
	app.mu.Unlock()
	wsCtx.InternetAccessRequested = true
	if wbToSave != nil {
		owner := app.Owner
		go func() { _, _ = inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, *wbToSave) }()
	}
	if !decision.Approved {
		return playgroundToolOK(call.Id, map[string]any{"granted": false})
	}
	if applyErr := shared.JobApplyInternetAccess(wsCtx.JobId, true); applyErr != nil {
		return playgroundToolFail(call.Id, applyErr.Why)
	}
	wsCtx.InternetAccess = playgroundWorkbenchInternetEnabled
	return playgroundToolOK(call.Id, map[string]any{"granted": true})
}

func (app *InferencePlaygroundApp) playgroundToolProposeWorkbench(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason                   string  `json:"reason"`
		Name                     string  `json:"name"`
		MinCpu                   float64 `json:"min_cpu"`
		MinMemoryGb              float64 `json:"min_memory_gb"`
		SuggestedDurationMinutes int     `json:"suggested_duration_minutes"`
		SuggestedFolderName      string  `json:"suggested_folder_name"`
		SuggestedFoldersHint     string  `json:"suggested_folders_hint"`
		InitScript               string  `json:"init_script"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:                   true,
		Kind:                     playgroundApprovalWorkbench,
		ThreadId:                 threadId,
		ToolCallId:               call.Id,
		Title:                    "Start workbench",
		Reason:                   strings.TrimSpace(args.Reason),
		SuggestedName:            strings.TrimSpace(args.Name),
		MinCpu:                   args.MinCpu,
		MinMemoryGb:              args.MinMemoryGb,
		SuggestedDurationMinutes: args.SuggestedDurationMinutes,
		SuggestedFolderName:      strings.TrimSpace(args.SuggestedFolderName),
		SuggestedFoldersHint:     strings.TrimSpace(args.SuggestedFoldersHint),
		SuggestedInitScript:      args.InitScript,
	})
	if !decision.Approved {
		return playgroundToolOK(call.Id, map[string]any{"approved": false, "reason": decision.Error})
	}
	res := playgroundToolOK(call.Id, map[string]any{
		"approved":     true,
		"workbench_id": decision.WorkbenchId,
		"job_id":       decision.JobId,
		"folder_path":  decision.FolderPath,
	})
	res.HandoffToWorkspace = decision.JobId != ""
	return res
}

func (app *InferencePlaygroundApp) playgroundToolProposeInitScript(ctx context.Context, threadId string, wsCtx *playgroundWorkspaceContext, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason     string `json:"reason"`
		InitScript string `json:"init_script"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	wbId := ""
	currentScript := ""
	app.mu.Lock()
	if thread, ok := app.threadByIdLocked(threadId); ok {
		wbId = thread.WorkbenchId
	}
	var wbCopy *playgroundWorkbench
	if wb, ok := app.workbenchByIdLocked(wbId); ok {
		c := *wb
		wbCopy = &c
	}
	owner := app.Owner
	app.mu.Unlock()
	if wbCopy != nil {
		currentScript = inferencePlaygroundWorkbenchReadInitScriptFor(owner, *wbCopy)
	}
	restartMode := wsCtx == nil
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:              true,
		Kind:                playgroundApprovalInitScriptUpdate,
		ThreadId:            threadId,
		ToolCallId:          call.Id,
		WorkbenchId:         wbId,
		Title:               "Update initialization script",
		Reason:              strings.TrimSpace(args.Reason),
		CurrentInitScript:   currentScript,
		SuggestedInitScript: args.InitScript,
		RestartWorkbench:    restartMode,
	})
	if !decision.Approved {
		return playgroundToolOK(call.Id, map[string]any{"approved": false, "reason": decision.Error})
	}
	res := playgroundToolOK(call.Id, map[string]any{
		"approved":         true,
		"init_script_path": decision.InitScriptPath,
		"job_id":           decision.JobId,
	})
	if restartMode && decision.JobId != "" {
		res.HandoffToWorkspace = true
	}
	return res
}

func (app *InferencePlaygroundApp) playgroundToolRequestFolderMount(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason        string `json:"reason"`
		FolderHint    string `json:"folder_hint"`
		SuggestedPath string `json:"suggested_path"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:        true,
		Kind:          playgroundApprovalFolderMount,
		ThreadId:      threadId,
		ToolCallId:    call.Id,
		Title:         "Mount folder",
		Reason:        strings.TrimSpace(args.Reason),
		FolderHint:    strings.TrimSpace(args.FolderHint),
		SuggestedPath: strings.TrimSpace(args.SuggestedPath),
	})
	if !decision.Approved {
		return playgroundToolOK(call.Id, map[string]any{"approved": false, "reason": decision.Error})
	}
	return playgroundToolOK(call.Id, map[string]any{
		"approved":    true,
		"mount_path":  decision.MountPath,
		"folder_path": decision.FolderPath,
	})
}

func (app *InferencePlaygroundApp) playgroundToolRequestExtendTime(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason        string `json:"reason"`
		ExtendMinutes int    `json:"extend_minutes"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	if args.ExtendMinutes <= 0 {
		args.ExtendMinutes = 60
	}
	decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
		Active:                 true,
		Kind:                   playgroundApprovalExtendTime,
		ThreadId:               threadId,
		ToolCallId:             call.Id,
		Title:                  "Extend job time",
		Reason:                 strings.TrimSpace(args.Reason),
		SuggestedExtendMinutes: args.ExtendMinutes,
	})
	if !decision.Approved {
		return playgroundToolOK(call.Id, map[string]any{"approved": false, "reason": decision.Error})
	}
	return playgroundToolOK(call.Id, map[string]any{"approved": true, "extended_by_minutes": decision.ExtendedByMins})
}

func (app *InferencePlaygroundApp) playgroundToolExposePort(ctx context.Context, threadId string, wsCtx *playgroundWorkspaceContext, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Port   int    `json:"port"`
		Name   string `json:"name"`
		Reason string `json:"reason"`
		TLS    bool   `json:"tls"`
		Path   string `json:"path"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	if args.Port < 1 || args.Port > 65535 {
		return playgroundToolFail(call.Id, "port must be between 1 and 65535")
	}
	portPath := strings.TrimSpace(args.Path)
	if portPath != "" && (!strings.HasPrefix(portPath, "/") || strings.HasPrefix(portPath, "//")) {
		return playgroundToolFail(call.Id, "path must be a relative path starting with /")
	}
	name := strings.TrimSpace(args.Name)
	if name == "" {
		name = fmt.Sprintf("port-%d", args.Port)
	}
	if !wsCtx.AllowExposePorts {
		decision := app.requestApproval(ctx, threadId, playgroundPendingApproval{
			Active:         true,
			Kind:           playgroundApprovalExposePort,
			ThreadId:       threadId,
			ToolCallId:     call.Id,
			WorkbenchId:    wsCtx.WorkbenchId,
			Title:          "Expose web port",
			Reason:         strings.TrimSpace(args.Reason),
			ExposePortName: name,
			ExposePort:     args.Port,
			ExposePortTLS:  args.TLS,
			ExposePortPath: portPath,
		})
		if !decision.Approved {
			return playgroundToolOK(call.Id, map[string]any{"exposed": false, "reason": decision.Error})
		}
		if decision.AlwaysAllow && wsCtx.WorkbenchId != "" {
			wsCtx.AllowExposePorts = true
			app.mu.Lock()
			if wb, ok := app.workbenchByIdLocked(wsCtx.WorkbenchId); ok {
				wb.AllowExposePorts = true
				wb.UpdatedAt = time.Now().UnixMilli()
				wbCopy := *wb
				app.hubBroadcastWorkbenchUpsertLocked(wbCopy)
				owner := app.Owner
				go func() { _, _ = inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, wbCopy) }()
			}
			app.mu.Unlock()
		}
	}

	job, ok := ctrl.JobRetrieve(wsCtx.JobId)
	if !ok || job == nil {
		return playgroundToolFail(call.Id, "attached job not found")
	}
	dyn, hostname, regErr := ctrl.JobRegisterDynamicInterface(job, 0, name, args.Port, args.TLS)
	if regErr != nil {
		return playgroundToolFail(call.Id, regErr.Why)
	}
	reachable, probeStatus, warning := job_introspection.JobProbeDynamicPortWarning(job, uint16(dyn.Port))
	part := playgroundChatMessagePart{
		Kind:           "workspace_interface",
		InterfaceName:  dyn.Target,
		InterfaceJobId: job.Id,
		InterfacePort:  dyn.Port,
		InterfaceTLS:   dyn.TLS,
		InterfacePath:  portPath,
		Status:         "completed",
	}
	output := map[string]any{
		"exposed":  true,
		"name":     dyn.Target,
		"port":     dyn.Port,
		"tls":      dyn.TLS,
		"hostname": hostname,
	}
	if portPath != "" {
		output["path"] = portPath
	}
	if probeStatus != "" {
		output["reachable"] = reachable
		output["probe_status"] = probeStatus
		if warning != "" {
			output["warning"] = warning
		}
	}
	res := playgroundToolOK(call.Id, output)
	res.Parts = []playgroundChatMessagePart{part}
	return res
}

func (app *InferencePlaygroundApp) playgroundToolClosePort(jobId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Name string `json:"name"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	name := strings.TrimSpace(args.Name)
	if name == "" {
		return playgroundToolFail(call.Id, "interface name is required")
	}
	job, ok := ctrl.JobRetrieve(jobId)
	if !ok || job == nil {
		return playgroundToolFail(call.Id, "attached job not found")
	}
	if remErr := ctrl.JobUnregisterDynamicInterface(job, 0, name); remErr != nil {
		return playgroundToolFail(call.Id, remErr.Why)
	}
	return playgroundToolOK(call.Id, map[string]any{"closed": true, "name": name})
}

func (app *InferencePlaygroundApp) playgroundToolAttachJobFile(threadId string, jobId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Path  string `json:"path"`
		Label string `json:"label"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	containerPath := strings.TrimSpace(args.Path)
	if containerPath == "" || !filepath.IsAbs(containerPath) {
		return playgroundToolFail(call.Id, "path must be an absolute container path")
	}
	job, ok := ctrl.JobRetrieve(jobId)
	if !ok || job == nil {
		return playgroundToolFail(call.Id, "attached job not found")
	}
	ucloudPath, ok := shared.ContainerPathToUCloudFileMount(job, containerPath)
	if !ok {
		return playgroundToolFail(call.Id, "path is not inside a mounted UCloud folder or the job working folder")
	}
	internalPath, _, ok := playgroundResolveAuthorizedUCloudPath(app.Owner, ucloudPath, true)
	if !ok {
		return playgroundToolFail(call.Id, "unable to resolve UCloud file path")
	}
	info, err := filesystem.Stat(internalPath)
	if err != nil || info.IsDir() {
		return playgroundToolFail(call.Id, "job file does not exist or is a directory")
	}

	label := strings.TrimSpace(args.Label)
	if label == "" {
		label = filepath.Base(containerPath)
	}
	ext := strings.ToLower(filepath.Ext(containerPath))
	part := playgroundChatMessagePart{
		Kind:                   "workspace_file",
		FileName:               label,
		FilePath:               ucloudPath,
		WorkspacePath:          ucloudPath,
		WorkspaceContainerPath: containerPath,
		WorkspaceMimeType:      mime.TypeByExtension(ext),
		Status:                 "completed",
	}

	app.mu.Lock()
	rootId := app.rootThreadIdLocked(threadId)
	var rootThread playgroundChatThread
	hasRoot := false
	if t, found := app.threadByIdLocked(rootId); found {
		rootThread = *t
		hasRoot = true
	}
	app.mu.Unlock()

	previewErr, previewKind := "", ""
	if hasRoot && slices.Contains([]string{".png", ".jpg", ".jpeg", ".webp", ".gif"}, ext) {
		if info.Size() > playgroundImageMaxBytes {
			previewErr = fmt.Sprintf("image exceeds %d byte inline preview limit", playgroundImageMaxBytes)
		} else if data, readErr := filesystem.ReadFile(internalPath, playgroundImageMaxBytes); readErr != nil {
			previewErr = "unable to read image file for inline preview"
		} else {
			detectedMime := http.DetectContentType(data)
			normExt := map[string]string{
				"image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif",
			}[detectedMime]
			if normExt == "" {
				previewErr = fmt.Sprintf("file is not a supported image format (%s)", detectedMime)
			} else {
				part.WorkspaceMimeType = detectedMime
				rel, snapErr := playgroundSnapshotThreadAsset(app.Owner, rootThread, "job-file-", normExt, bytes.NewReader(data), playgroundImageMaxBytes)
				if snapErr != "" {
					previewErr = snapErr
				} else {
					part.ImagePath = rel
					previewKind = "image"
				}
			}
		}
	} else if hasRoot && slices.Contains([]string{".mp4", ".webm", ".mov", ".ogv"}, ext) {
		if info.Size() > playgroundVideoMaxBytes {
			previewErr = fmt.Sprintf("video exceeds %d byte inline preview limit", playgroundVideoMaxBytes)
		} else if srcFile, opened := filesystem.OpenFile(internalPath, unix.O_RDONLY, 0); !opened {
			previewErr = "unable to read video file for inline playback"
		} else {
			var header [512]byte
			n, readErr := io.ReadFull(srcFile, header[:])
			if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
				previewErr = "unable to read video file for inline playback"
			} else if normExt, detectedMime := playgroundVideoDetectContentType(ext, header[:n]); normExt == "" {
				previewErr = fmt.Sprintf("file is not a supported video format (%s)", http.DetectContentType(header[:n]))
			} else {
				part.WorkspaceMimeType = detectedMime
				rel, snapErr := playgroundSnapshotThreadAsset(app.Owner, rootThread, "job-video-", normExt, io.MultiReader(bytes.NewReader(header[:n]), srcFile), playgroundVideoMaxBytes)
				if snapErr != "" {
					previewErr = snapErr
				} else {
					part.ImagePath = rel
					previewKind = "video"
				}
			}
			util.SilentClose(srcFile)
		}
	}

	out := map[string]any{
		"attached":       true,
		"container_path": containerPath,
		"ucloud_path":    ucloudPath,
		"file_name":      label,
		"size_bytes":     info.Size(),
	}
	if part.ImagePath != "" {
		if previewKind == "video" {
			out["markdown"] = playgroundVideoMarkdown(label, part.ImagePath)
		} else {
			out["markdown"] = playgroundImageMarkdown(label, part.ImagePath)
		}
	} else if previewErr != "" {
		out["preview_error"] = previewErr
	}
	res := playgroundToolOK(call.Id, out)
	res.Parts = []playgroundChatMessagePart{part}
	return res
}

func playgroundSnapshotThreadAsset(owner orcapi.ResourceOwner, thread playgroundChatThread, prefix string, ext string, src io.Reader, maxBytes int64) (string, string) {
	basePath, _, err := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project)
	if err != nil {
		return "", "unable to access chat media storage"
	}
	chatsRoot := playgroundChatsRoot(basePath)
	dir := playgroundImagesDirectory(chatsRoot, thread)
	if filesystem.DoCreateFolder(dir) != nil {
		return "", "unable to create chat media directory"
	}
	token := util.SecureToken()
	if len(token) > 16 {
		token = token[:16]
	}
	target := filepath.Join(dir, prefix+token+ext)
	if filesystem.WriteFileAtomicFromReader(target, src, maxBytes, 0o660) != nil {
		return "", "unable to write inline media snapshot"
	}
	rel, relErr := filepath.Rel(chatsRoot, target)
	if relErr != nil {
		return "", "unable to resolve inline media path"
	}
	return filepath.ToSlash(rel), ""
}

func (app *InferencePlaygroundApp) playgroundRunTestInitScriptBuild(ctx context.Context, threadId string, wsCtx *playgroundWorkspaceContext, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Script string `json:"script"`
	}
	if msg := playgroundToolDecodeArgs(call, &args); msg != "" {
		return playgroundToolFail(call.Id, msg)
	}
	if InferenceInitScriptTestBuild == nil || !shared.ServiceConfig.Registry.Enabled {
		return playgroundToolFail(call.Id, "cached init-script test builds are not enabled on this provider")
	}
	job, ok := ctrl.JobRetrieve(wsCtx.JobId)
	if !ok || job == nil {
		return playgroundToolFail(call.Id, "attached job not found")
	}

	app.mu.Lock()
	wb, hasWb := app.workbenchByIdLocked(wsCtx.WorkbenchId)
	var wbCopy playgroundWorkbench
	if hasWb {
		wbCopy = *wb
	}
	owner := app.Owner
	app.mu.Unlock()
	if !hasWb {
		return playgroundToolFail(call.Id, "no workbench is associated with this thread")
	}

	script := args.Script
	if strings.TrimSpace(script) == "" {
		script = inferencePlaygroundWorkbenchReadInitScriptFor(owner, wbCopy)
	}
	if strings.TrimSpace(script) == "" {
		return playgroundToolFail(call.Id, "no initialization script to test")
	}
	if len(script) > playgroundWorkbenchMaxInitScript {
		return playgroundToolFail(call.Id, "initialization script exceeds maximum size")
	}
	analysis := job_introspection.AgentInitScriptAnalyze(script)
	if analysis.SyntaxError != "" {
		return playgroundToolOK(call.Id, map[string]any{
			"mode":         "build",
			"success":      false,
			"stage":        "syntax",
			"syntax_error": analysis.SyntaxError,
			"warnings":     analysis.Warnings,
			"error":        "bash syntax error: " + analysis.SyntaxError,
		})
	}

	basePath, drive, err := playgroundMemberDriveWritable(owner.CreatedBy, owner.Project)
	if err != nil || drive == nil {
		return playgroundToolFail(call.Id, "unable to resolve workbench directory")
	}
	wbDir := filepath.Join(playgroundWorkbenchesRoot(basePath), wbCopy.Id)
	canonicalPath := strings.TrimSpace(wbCopy.InitScriptPath)
	if canonicalPath == "" {
		canonicalPath, _ = filesystem.InternalToUCloudWithDrive(drive, filepath.Join(wbDir, playgroundWorkbenchInitScriptName))
	}
	if filesystem.DoCreateFolder(wbDir) != nil {
		return playgroundToolFail(call.Id, "unable to prepare workbench directory")
	}
	tmpPath := filepath.Join(wbDir, ".init-test-"+util.SecureToken()+".sh")
	if filesystem.WriteFileAtomic(tmpPath, []byte(script), 0o660) != nil {
		return playgroundToolFail(call.Id, "unable to stage candidate initialization script")
	}
	defer func() { _ = filesystem.DoDeleteFile(tmpPath) }()

	buildRes := InferenceInitScriptTestBuild(ctx, job, canonicalPath, tmpPath)
	logs := strings.TrimSpace(strings.ToValidUTF8(buildRes.Logs, ""))
	if len(logs) > playgroundJobFailureLogMaxBytes {
		logs = "[earlier log output omitted]\n" + strings.ToValidUTF8(logs[len(logs)-playgroundJobFailureLogMaxBytes:], "")
	}
	payload := map[string]any{
		"mode":    "build",
		"success": buildRes.Success,
		"cached":  buildRes.Cached,
		"stage":   buildRes.Stage,
	}
	if buildRes.Image != "" {
		payload["image"] = buildRes.Image
	}
	if logs != "" {
		payload["logs"] = logs
	}
	if buildRes.Error != "" {
		payload["error"] = buildRes.Error
	}
	if len(analysis.Warnings) > 0 {
		payload["warnings"] = analysis.Warnings
	}
	return playgroundToolOK(call.Id, payload)
}

func playgroundToolHistoryJson(raw string) map[string]any {
	var parsed map[string]any
	if json.Unmarshal([]byte(strings.TrimSpace(raw)), &parsed) != nil {
		return nil
	}
	return parsed
}

func playgroundToolHistoryRecord(raw string) (string, bool) {
	parsed := playgroundToolHistoryJson(raw)
	if len(parsed) == 0 {
		return "", false
	}
	record := map[string]any{"output_omitted": true}
	for _, key := range []string{
		"document_id", "request_url", "url", "format", "status",
		"file_id", "file_name", "model", "transcript_path", "path", "exit_code", "error",
		"full_output_path", "full_stderr_path",
	} {
		if val, ok := parsed[key]; ok {
			record[key] = val
		}
	}
	if len(record) == 1 {
		return "", false
	}
	return playgroundToolJSON(record), true
}

func playgroundToolHistorySourceRecords(parts []playgroundChatMessagePart) string {
	var records []string
	for _, part := range parts {
		if part.Kind != "tool" || strings.TrimSpace(part.Body) == "" || part.Status == "running" {
			continue
		}
		raw := part.Body
		if _, after, ok := strings.Cut(part.Body, "Result:\n"); ok {
			raw, _, _ = strings.Cut(after, "\n\nError:\n")
		}
		if rec, ok := playgroundToolHistoryRecord(strings.TrimSpace(raw)); ok {
			records = append(records, fmt.Sprintf("- %s: %s", part.ToolName, rec))
		}
	}
	if len(records) == 0 {
		return ""
	}
	return "\n\n[Prior tool records:\n" + strings.Join(records, "\n") + "\n]"
}

func playgroundToolLimitPage(call InferenceChatToolCall, name string, budget int) InferenceChatToolCall {
	var field string
	var usual, limit int
	switch name {
	case playgroundToolNameWebFetch:
		field, usual, limit = "max_tokens", inferencetools.WebFetchDefaultTokens, budget*3/4
	case playgroundToolNameProcess:
		field, usual, limit = "max_bytes", 64*1024, budget
	default:
		return call
	}
	var args map[string]json.RawMessage
	if playgroundToolDecodeArgs(call, &args) != "" {
		return call
	}
	var requested int
	if value, ok := args[field]; ok && json.Unmarshal(value, &requested) != nil {
		return call
	}
	if requested <= 0 {
		requested = usual
	}
	if requested > limit {
		if args == nil {
			args = map[string]json.RawMessage{}
		}
		args[field] = json.RawMessage(fmt.Sprint(limit))
		call.Function.Arguments = playgroundToolJSON(args)
	}
	return call
}

func playgroundToolModelMessage(call InferenceChatToolCall, message InferenceChatMessage, tokenBudget int) InferenceChatMessage {
	fits := func(text string) bool {
		return len(text) <= playgroundToolModelMaxBytes && playgroundCompactionEstimateTextTokens(text) <= tokenBudget
	}
	output := message.Content.String()
	if fits(output) {
		return message
	}
	note := "Tool output exceeded the model budget. Use the preview only as partial evidence. Do not repeat commands with side effects to recover the rest."
	switch strings.TrimSpace(call.Function.Name) {
	case playgroundToolNameRead:
		note = "Output is partial. Read again from the same offset with a smaller limit before advancing to later lines."
	case playgroundToolNameWebFetch:
		note = "Output is partial. Read again with the same document_id, query and input cursor with a smaller max_tokens before using next_cursor."
	case playgroundToolNameProcess:
		note = "Output is partial. Use process action output with the original stdout/stderr cursors and a smaller max_bytes before advancing the cursors."
	}
	record := map[string]any{"output_truncated": true, "notice": note}
	var fields map[string]json.RawMessage
	_ = json.Unmarshal([]byte(output), &fields)
	for _, key := range []string{
		"path", "type", "start_line", "end_line", "total_lines",
		"document_id", "next_cursor", "url", "format", "status",
		"process_id", "stdout_cursor", "stderr_cursor", "exit_code",
		"full_output_path", "full_stderr_path", "timed_out",
		"file_id", "file_name", "model", "transcript_path", "count", "error",
	} {
		if value, ok := fields[key]; ok {
			record[key] = value
			if !fits(playgroundToolJSON(record)) {
				delete(record, key)
			}
		}
	}
	var previewParts []string
	for _, key := range []string{"content", "stdout", "stderr", "matches", "diff", "output", "log", "text"} {
		if raw := fields[key]; len(raw) > 0 {
			var text string
			if json.Unmarshal(raw, &text) != nil {
				text = string(raw)
			}
			previewParts = append(previewParts, key+":\n"+util.Utf8Truncate(text, tokenBudget))
		}
	}
	preview := strings.Join(previewParts, "\n\n")
	if len(previewParts) == 0 {
		preview = output
	}
	encoded := playgroundToolJSON(record)
	for length := min(len(preview), tokenBudget*2); length > 0; length /= 2 {
		record["output_preview"] = util.Utf8Truncate(preview, length)
		if candidate := playgroundToolJSON(record); fits(candidate) {
			encoded = candidate
			break
		}
	}
	message.Content = inferenceChatTextContent(encoded)
	return message
}

func playgroundToolChatPart(call InferenceChatToolCall, status string, body string) playgroundChatMessagePart {
	name := strings.TrimSpace(call.Function.Name)
	if len(body) > playgroundToolBodyMaxBytes {
		body = util.Utf8Truncate(body, playgroundToolBodyMaxBytes) + "\n[output truncated]"
	}
	return playgroundChatMessagePart{
		Kind:     "tool",
		Summary:  name,
		Text:     call.Function.Arguments,
		Body:     body,
		ToolName: name,
		Status:   status,
	}
}

func playgroundToolStatus(result playgroundToolResult) string {
	if result.Error != "" {
		return "error"
	}
	return "completed"
}

func playgroundToolPartBody(call InferenceChatToolCall, result playgroundToolResult) string {
	var sections []string
	if args := strings.TrimSpace(call.Function.Arguments); args != "" {
		sections = append(sections, "Arguments:\n"+args)
	}
	if out := strings.TrimSpace(result.Output); out != "" {
		sections = append(sections, "Result:\n"+out)
	}
	if result.Error != "" {
		sections = append(sections, "Error:\n"+result.Error)
	}
	return strings.Join(sections, "\n\n")
}
