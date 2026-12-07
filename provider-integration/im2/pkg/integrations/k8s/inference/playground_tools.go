package inference

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundToolMaxIterations        = agentloop.AgentDefaultMaxIterationsTier1
	playgroundWebFetchDefaultTimeoutMs = agentloop.AgentWebFetchDefaultMs
	playgroundWebFetchMaxTimeoutMs     = agentloop.AgentWebFetchMaxMs
)

type playgroundToolResult struct {
	Message            InferenceChatMessage
	Output             string
	Error              string
	HandoffToWorkspace bool
}

const playgroundInternetToolWebFetch = agentloop.AgentToolNameWebFetch
const playgroundInternetToolRequestAccess = agentloop.AgentToolNameRequestInternetAccess
const playgroundWorkbenchToolPropose = agentloop.AgentToolNameProposeWorkbench
const playgroundWorkbenchToolProposeInitScript = agentloop.AgentToolNameProposeInitScriptUpdate

func (app *InferencePlaygroundApp) playgroundToolDefinitions() []InferenceChatTool {
	return app.playgroundToolDefinitionsForThreadLocked(app.CurrentThreadId)
}

func (app *InferencePlaygroundApp) playgroundToolDefinitionsForThreadLocked(threadId string) []InferenceChatTool {
	if app == nil || app.Developer {
		return nil
	}

	var tools []InferenceChatTool
	tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefProposeWorkbench()))
	if app.threadHasWorkbenchLocked(threadId) {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefProposeInitScriptUpdate(true)))
	}

	if app.threadInternetDeniedLocked(threadId) {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefRequestInternetAccess()))
	} else {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefWebFetch()))
	}

	tools = append(tools, playgroundImageToolDefinitions(app.ImageGenerationModel != "", app.ImageEditModel != "")...)
	if app.TranscriptionModel != "" {
		tools = append(tools, app.playgroundTranscriptionToolDefinition())
	}
	return tools
}

func (app *InferencePlaygroundApp) threadHasWorkbenchLocked(threadId string) bool {
	workbenchId := strings.TrimSpace(app.Chat.WorkbenchId)
	if thread, ok := app.threadByIdLocked(threadId); ok {
		workbenchId = strings.TrimSpace(thread.WorkbenchId)
	}
	if workbenchId == "" {
		return false
	}
	_, exists := app.workbenchIndexLocked(workbenchId)
	return exists
}

func playgroundToolFromAgentLoop(t agentloop.AgentChatTool) InferenceChatTool {
	strict := util.OptNone[bool]()
	if t.Function.Strict != nil {
		strict = util.OptValue(*t.Function.Strict)
	}
	return InferenceChatTool{
		Type: t.Type,
		Function: InferenceChatToolFunction{
			Name:        t.Function.Name,
			Description: t.Function.Description,
			Parameters:  t.Function.Parameters,
			Strict:      strict,
		},
	}
}

func playgroundToolDefinition(name string, description string, properties map[string]any, required []string) InferenceChatTool {
	return InferenceChatTool{Type: "function", Function: InferenceChatToolFunction{Name: name, Description: description, Strict: util.OptValue(true), Parameters: map[string]any{"type": "object", "properties": properties, "required": required, "additionalProperties": false}}}
}

func playgroundToolDefinitionWithOptionalFields(name string, description string, properties map[string]any, required []string) InferenceChatTool {
	tool := playgroundToolDefinition(name, description, properties, required)
	tool.Function.Strict = util.OptValue(false)
	return tool
}

func (app *InferencePlaygroundApp) playgroundToolDispatch(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	return app.playgroundToolDispatchWithMode(ctx, threadId, call, false)
}

func (app *InferencePlaygroundApp) playgroundToolDispatchForDeveloper(ctx context.Context, call InferenceChatToolCall) playgroundToolResult {
	return app.playgroundToolDispatchWithMode(ctx, "", call, true)
}

func (app *InferencePlaygroundApp) playgroundToolDispatchWithMode(ctx context.Context, threadId string, call InferenceChatToolCall, allowDeveloper bool) playgroundToolResult {
	name := strings.TrimSpace(call.Function.Name)
	if call.Id == "" {
		call.Id = name
	}
	if !app.playgroundToolAvailableForThread(threadId, name, allowDeveloper) {
		return playgroundToolResult{Message: playgroundToolError(call.Id, fmt.Sprintf("tool %q is not available", name)), Error: "tool is not available"}
	}

	if name == playgroundInternetToolRequestAccess {
		return app.inferenceToolRequestInternetAccess(ctx, threadId, call)
	}
	if name == playgroundInternetToolWebFetch {
		var args struct {
			URL string `json:"url"`
		}
		_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
		if message := app.ensureInternetAccessForTool(ctx, threadId, strings.TrimSpace(args.URL)); message != "" {
			return playgroundToolResult{Message: playgroundToolError(call.Id, message), Error: message}
		}
	}

	switch name {
	case "transcribe_file":
		return app.playgroundTranscribeTool(ctx, call)
	case "generate_image", "edit_image":
		return app.playgroundImageTool(ctx, call)
	case playgroundWorkbenchToolPropose:
		return app.inferenceToolProposeWorkbench(ctx, threadId, call)
	case playgroundWorkbenchToolProposeInitScript:
		return app.inferenceToolProposeInitScriptUpdate(ctx, threadId, call)
	case playgroundInternetToolWebFetch:
		return app.inferenceToolWebFetch(ctx, call)
	default:
		return playgroundToolResult{Message: playgroundToolError(call.Id, fmt.Sprintf("tool %q is not supported", name)), Error: "tool is not supported"}
	}
}

func playgroundDeveloperSlashToolCall(prompt string) (InferenceChatToolCall, bool, string) {
	prompt = strings.TrimSpace(prompt)
	if !strings.HasPrefix(prompt, "/") {
		return InferenceChatToolCall{}, false, ""
	}
	command, rest, _ := strings.Cut(strings.TrimPrefix(prompt, "/"), " ")
	command = strings.TrimSpace(command)
	rest = strings.TrimSpace(rest)
	if command == "" {
		return InferenceChatToolCall{}, false, ""
	}

	toolName := command
	arguments := ""
	switch command {
	case "tool":
		var rawArgs string
		toolName, rawArgs, _ = strings.Cut(rest, " ")
		toolName = strings.TrimSpace(toolName)
		arguments = strings.TrimSpace(rawArgs)
	case playgroundInternetToolWebFetch:
		arguments = playgroundToolJSON(map[string]any{"url": rest})
	default:
		return InferenceChatToolCall{}, false, ""
	}

	if toolName == "" {
		return InferenceChatToolCall{}, true, "missing tool name"
	}
	if arguments == "" {
		return InferenceChatToolCall{}, true, "missing tool arguments"
	}
	if !json.Valid([]byte(arguments)) {
		return InferenceChatToolCall{}, true, "tool arguments must be JSON"
	}
	return InferenceChatToolCall{Id: "dev-" + util.SecureToken(), Type: "function", Function: InferenceChatToolCallFunction{Name: toolName, Arguments: arguments}}, true, ""
}

func (app *InferencePlaygroundApp) inferenceToolWebFetch(ctx context.Context, call InferenceChatToolCall) playgroundToolResult {
	agentCall := agentloop.AgentChatToolCall{
		Id:   call.Id,
		Type: call.Type,
		Function: agentloop.AgentChatToolCallFunction{
			Name:      call.Function.Name,
			Arguments: call.Function.Arguments,
		},
	}
	res := agentloop.AgentWebFetchRun(ctx, agentCall, playgroundWebFetchCacheDir(app.Owner), playgroundHardenedWebFetchTransport())
	if res.Error != "" {
		return playgroundToolResult{
			Message: playgroundToolError(call.Id, res.Error),
			Output:  res.Output,
			Error:   res.Error,
		}
	}
	return playgroundToolResult{
		Message: playgroundToolMessage(call.Id, res.Output),
		Output:  res.Output,
	}
}

func (app *InferencePlaygroundApp) inferenceToolProposeWorkbench(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason                   string  `json:"reason"`
		Name                     string  `json:"name"`
		MinCpu                   float64 `json:"min_cpu"`
		MinMemoryGb              float64 `json:"min_memory_gb"`
		SuggestedDurationMinutes int     `json:"suggested_duration_minutes"`
		SuggestedFoldersHint     string  `json:"suggested_folders_hint"`
		SuggestedFolderName      string  `json:"suggested_folder_name"`
		InitScript               string  `json:"init_script"`
	}
	if err := playgroundToolDecodeArgs(call, &args); err != "" {
		return playgroundToolResult{Message: playgroundToolError(call.Id, err), Error: err}
	}
	if args.SuggestedDurationMinutes <= 0 {
		args.SuggestedDurationMinutes = 60
	}
	if args.MinCpu <= 0 {
		args.MinCpu = 1
	}
	if args.MinMemoryGb <= 0 {
		args.MinMemoryGb = 2
	}
	if len(args.InitScript) > playgroundWorkbenchMaxInitScript {
		args.InitScript = args.InitScript[:playgroundWorkbenchMaxInitScript]
	}

	decision := app.requestWorkspaceProposal(ctx, threadId, agentloop.AgentPendingApproval{
		Active:                   true,
		Kind:                     agentloop.AgentApprovalWorkbench,
		ThreadId:                 threadId,
		ToolCallId:               call.Id,
		Title:                    "Create a workbench?",
		Reason:                   strings.TrimSpace(args.Reason),
		SuggestedName:            playgroundWorkbenchName(args.Name),
		SuggestedDurationMinutes: args.SuggestedDurationMinutes,
		SuggestedFoldersHint:     strings.TrimSpace(args.SuggestedFoldersHint),
		SuggestedFolderName:      strings.TrimSpace(args.SuggestedFolderName),
		MinCpu:                   args.MinCpu,
		MinMemoryGb:              args.MinMemoryGb,
		SuggestedInitScript:      strings.TrimSpace(args.InitScript),
	})

	if decision.Approved && strings.TrimSpace(decision.JobId) != "" {
		output := playgroundToolJSON(map[string]any{
			"status":       "attached",
			"workbench_id": decision.WorkbenchId,
			"job_id":       decision.JobId,
			"folder":       decision.FolderPath,
			"message":      "Workbench is attached. Continue executing the user's task using bash and job tools inside the workbench.",
		})
		return playgroundToolResult{
			Message:            playgroundToolMessage(call.Id, output),
			Output:             output,
			HandoffToWorkspace: true,
		}
	}

	msg := decision.Error
	if msg == "" {
		msg = "user declined the workbench"
	}
	output := playgroundToolJSON(map[string]any{
		"status": "declined",
		"reason": msg,
	})
	return playgroundToolResult{
		Message: playgroundToolMessage(call.Id, output),
		Output:  output,
	}
}

func (app *InferencePlaygroundApp) inferenceToolProposeInitScriptUpdate(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Reason     string `json:"reason"`
		InitScript string `json:"init_script"`
	}
	if err := playgroundToolDecodeArgs(call, &args); err != "" {
		return playgroundToolResult{Message: playgroundToolError(call.Id, err), Error: err}
	}
	if len(args.InitScript) > playgroundWorkbenchMaxInitScript {
		args.InitScript = args.InitScript[:playgroundWorkbenchMaxInitScript]
	}

	app.mu.Lock()
	workbenchId := strings.TrimSpace(app.Chat.WorkbenchId)
	if thread, ok := app.threadByIdLocked(threadId); ok {
		workbenchId = strings.TrimSpace(thread.WorkbenchId)
	}
	workbench, hasWorkbench := app.workbenchByIdLocked(workbenchId)
	var wbCopy playgroundWorkbench
	if hasWorkbench {
		wbCopy = *workbench
	}
	app.mu.Unlock()

	if !hasWorkbench {
		msg := "no workbench is attached to this thread"
		return playgroundToolResult{Message: playgroundToolError(call.Id, msg), Error: msg}
	}

	currentScript := inferencePlaygroundWorkbenchReadInitScriptFor(app.Owner.CreatedBy, app.Owner.Project, wbCopy)
	decision := app.requestWorkspaceProposal(ctx, threadId, agentloop.AgentPendingApproval{
		Active:              true,
		Kind:                agentloop.AgentApprovalInitScriptUpdate,
		ThreadId:            threadId,
		ToolCallId:          call.Id,
		Title:               "Update initialization script and restart workbench?",
		Reason:              strings.TrimSpace(args.Reason),
		WorkbenchId:         wbCopy.Id,
		SuggestedName:       wbCopy.Name,
		CurrentInitScript:   currentScript,
		SuggestedInitScript: strings.TrimSpace(args.InitScript),
		RestartWorkbench:    true,
	})

	if decision.Approved && strings.TrimSpace(decision.JobId) != "" {
		output := playgroundToolJSON(map[string]any{
			"status":           "attached",
			"workbench_id":     firstNonEmpty(decision.WorkbenchId, wbCopy.Id),
			"job_id":           decision.JobId,
			"folder":           firstNonEmpty(decision.FolderPath, wbCopy.FolderPath),
			"init_script_path": decision.InitScriptPath,
			"message":          "Initialization script updated and workbench restarted. Continue executing the user's task using bash and job tools inside the workbench.",
		})
		return playgroundToolResult{
			Message:            playgroundToolMessage(call.Id, output),
			Output:             output,
			HandoffToWorkspace: true,
		}
	}

	msg := decision.Error
	if msg == "" {
		msg = "user declined the initialization script update"
	}
	output := playgroundToolJSON(map[string]any{
		"status": "declined",
		"reason": msg,
	})
	return playgroundToolResult{
		Message: playgroundToolMessage(call.Id, output),
		Output:  output,
	}
}

func (app *InferencePlaygroundApp) inferenceToolRequestInternetAccess(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	granted := app.requestInternetPermission(ctx, threadId, "")
	if granted {
		return playgroundToolResult{Message: playgroundToolMessage(call.Id, playgroundToolJSON(map[string]any{"status": "granted"}))}
	}
	return playgroundToolResult{
		Message: playgroundToolMessage(call.Id, playgroundToolJSON(map[string]any{"status": "denied"})),
		Error:   "internet access was declined",
	}
}

func playgroundToolDecodeArgs(call InferenceChatToolCall, target any) string {
	if !json.Valid([]byte(call.Function.Arguments)) {
		return "tool arguments must be valid JSON"
	}
	if err := json.Unmarshal([]byte(call.Function.Arguments), target); err != nil {
		return "tool arguments do not match the expected schema"
	}
	return ""
}

func playgroundWebToolTimeoutMs(timeoutMs int) int {
	return agentloop.AgentWebFetchTimeoutMs(timeoutMs)
}

func playgroundToolError(callId string, message string) InferenceChatMessage {
	return playgroundToolMessage(callId, playgroundToolJSON(map[string]any{"error": message}))
}

func playgroundToolMessage(callId string, output string) InferenceChatMessage {
	return InferenceChatMessage{Role: "tool", ToolCallID: callId, Content: inferenceChatTextContent(output)}
}

func playgroundToolJSON(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		return `{"error":"failed to encode tool result"}`
	}
	return string(data)
}

func (app *InferencePlaygroundApp) playgroundToolAvailableForThread(threadId string, name string, allowDeveloper bool) bool {
	if app == nil {
		return false
	}
	app.mu.Lock()
	developer := app.Developer
	if strings.TrimSpace(threadId) == "" {
		threadId = app.CurrentThreadId
	}
	hasWorkbench := app.threadHasWorkbenchLocked(threadId)
	app.mu.Unlock()
	if !allowDeveloper && developer {
		return false
	}

	switch name {
	case "transcribe_file":
		return playgroundDefaultModel(app.walletOwner(), InferenceSpeechToText) != ""
	case "generate_image":
		return playgroundDefaultModel(app.walletOwner(), InferenceTextToImage) != ""
	case "edit_image":
		return playgroundDefaultModel(app.walletOwner(), InferenceImageToImage) != ""
	case playgroundWorkbenchToolProposeInitScript:
		return hasWorkbench
	case playgroundWorkbenchToolPropose, playgroundInternetToolRequestAccess, playgroundInternetToolWebFetch:
	default:
		return false
	}

	state := app.internetAccessState(threadId)
	if state == "" {
		app.mu.Lock()
		if thread, ok := app.threadByIdLocked(threadId); ok {
			state = thread.InternetAccess
		}
		app.mu.Unlock()
	}
	if state == playgroundInternetDenied && name == playgroundInternetToolWebFetch {
		return false
	}
	if state != playgroundInternetDenied && name == playgroundInternetToolRequestAccess {
		return false
	}
	return true
}

var _ = inferencetools.WebFetchDefaultTokens
