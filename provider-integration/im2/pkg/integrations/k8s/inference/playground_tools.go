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

func (app *InferencePlaygroundApp) playgroundToolDefinitionsForThreadLocked(threadId string) []InferenceChatTool {
	if app == nil {
		return nil
	}

	isSubagent := false
	if thread, ok := app.threadByIdLocked(threadId); ok && thread.ParentThreadId != "" {
		isSubagent = true
	}

	var tools []InferenceChatTool
	if !isSubagent {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefProposeWorkbench()))
		if app.threadHasWorkbenchLocked(threadId) {
			tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefProposeInitScriptUpdate(true)))
		}
		tools = append(tools,
			playgroundToolFromAgentLoop(agentloop.AgentToolDefQuestion()),
			playgroundToolFromAgentLoop(agentloop.AgentToolDefSpawnSubagent()),
			playgroundToolFromAgentLoop(agentloop.AgentToolDefSubagent()),
		)
	}

	if app.threadInternetDeniedLocked(threadId) {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefRequestInternetAccess()))
	} else {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefWebFetch()))
	}

	resolved := playgroundResolveInstructionsAndSkills(
		app.Owner.CreatedBy,
		app.Owner.Project,
		app.playgroundThreadWorkbenchFolderLocked(threadId),
		"",
	)
	if playgroundHasModelInvocableSkills(playgroundSkillSummaries(resolved.Skills)) {
		tools = append(tools, playgroundToolFromAgentLoop(agentloop.AgentToolDefSkill()))
	}

	if !isSubagent {
		tools = append(tools, playgroundImageToolDefinitions(app.ImageGenerationModel != "", app.ImageEditModel != "")...)
		if app.TranscriptionModel != "" {
			tools = append(tools, app.playgroundTranscriptionToolDefinition())
		}
	}
	return tools
}

func (app *InferencePlaygroundApp) threadHasWorkbenchLocked(threadId string) bool {
	workbenchId := ""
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
	name := strings.TrimSpace(call.Function.Name)
	if call.Id == "" {
		call.Id = name
	}
	if !app.playgroundToolAvailableForThread(threadId, name) {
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
	case agentloop.AgentToolNameQuestion:
		return app.inferenceToolQuestion(ctx, threadId, call)
	case agentloop.AgentToolNameSkill:
		return app.inferenceToolSkill(threadId, call)
	case playgroundWorkbenchToolPropose:
		return app.inferenceToolProposeWorkbench(ctx, threadId, call)
	case playgroundWorkbenchToolProposeInitScript:
		return app.inferenceToolProposeInitScriptUpdate(ctx, threadId, call)
	case playgroundInternetToolWebFetch:
		return app.inferenceToolWebFetch(ctx, call)
	case agentloop.AgentToolNameSpawnSubagent, agentloop.AgentToolNameSubagent:
		modelId := ""
		if turn, ok := ctx.Value(playgroundTurnKey{}).(*playgroundTurn); ok && turn != nil {
			modelId = turn.ChatModel
		}
		resp := app.playgroundHandleSubagentToolProxy(ctx, threadId, modelId, agentloop.AgentChatToolCall{
			Id:   call.Id,
			Type: call.Type,
			Function: agentloop.AgentChatToolCallFunction{
				Name:      call.Function.Name,
				Arguments: call.Function.Arguments,
			},
		})
		if resp.Error != "" {
			return playgroundToolResult{Message: playgroundToolError(call.Id, resp.Error), Output: resp.Output, Error: resp.Error}
		}
		return playgroundToolResult{Message: playgroundToolMessage(call.Id, resp.Output), Output: resp.Output}
	default:
		return playgroundToolResult{Message: playgroundToolError(call.Id, fmt.Sprintf("tool %q is not supported", name)), Error: "tool is not supported"}
	}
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
	workbenchId := ""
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

func (app *InferencePlaygroundApp) inferenceToolQuestion(ctx context.Context, threadId string, call InferenceChatToolCall) playgroundToolResult {
	agentCall := agentloop.AgentChatToolCall{
		Id:   call.Id,
		Type: call.Type,
		Function: agentloop.AgentChatToolCallFunction{
			Name:      call.Function.Name,
			Arguments: call.Function.Arguments,
		},
	}
	questions, errMsg := agentloop.AgentParseQuestionArgs(agentCall)
	if errMsg != "" {
		return playgroundToolResult{Message: playgroundToolError(call.Id, errMsg), Error: errMsg}
	}
	title := questions[0].Header
	if len(questions) > 1 {
		title = fmt.Sprintf("%d questions", len(questions))
	}
	decision := app.requestWorkspaceProposal(ctx, threadId, agentloop.AgentPendingApproval{
		Active:     true,
		Kind:       agentloop.AgentApprovalQuestion,
		ThreadId:   threadId,
		ToolCallId: call.Id,
		Title:      title,
		Questions:  questions,
	})
	res := agentloop.AgentFormatQuestionResult(call.Id, questions, decision)
	return playgroundToolResult{
		Message: playgroundToolMessage(call.Id, res.Output),
		Output:  res.Output,
		Error:   res.Error,
	}
}

func (app *InferencePlaygroundApp) inferenceToolSkill(threadId string, call InferenceChatToolCall) playgroundToolResult {
	var args struct {
		Name string `json:"name"`
		File string `json:"file"`
	}
	if err := playgroundToolDecodeArgs(call, &args); err != "" {
		return playgroundToolResult{Message: playgroundToolError(call.Id, err), Error: err}
	}
	app.mu.Lock()
	wbFolder := app.playgroundThreadWorkbenchFolderLocked(threadId)
	app.mu.Unlock()

	loaded, fileContent, errMsg := playgroundLoadSkillForThread(
		app.Owner.CreatedBy,
		app.Owner.Project,
		wbFolder,
		"",
		args.Name,
		args.File,
		false,
	)
	if errMsg != "" {
		return playgroundToolResult{Message: playgroundToolError(call.Id, errMsg), Error: errMsg}
	}
	if strings.TrimSpace(args.File) != "" {
		output := playgroundToolJSON(map[string]any{
			"name":    strings.ToLower(strings.TrimSpace(args.Name)),
			"file":    strings.TrimSpace(args.File),
			"content": fileContent,
		})
		return playgroundToolResult{Message: playgroundToolMessage(call.Id, output), Output: output}
	}
	output := agentloop.AgentFormatSkillLoadedOutput(loaded)
	return playgroundToolResult{Message: playgroundToolMessage(call.Id, output), Output: output}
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

func (app *InferencePlaygroundApp) playgroundToolAvailableForThread(threadId string, name string) bool {
	if app == nil {
		return false
	}
	app.mu.Lock()
	hasWorkbench := app.threadHasWorkbenchLocked(threadId)
	wbFolder := app.playgroundThreadWorkbenchFolderLocked(threadId)
	isSubagent := false
	if thread, ok := app.threadByIdLocked(threadId); ok && thread.ParentThreadId != "" {
		isSubagent = true
	}
	app.mu.Unlock()

	switch name {
	case "transcribe_file":
		return !isSubagent && playgroundDefaultModel(app.walletOwner(), InferenceSpeechToText) != ""
	case "generate_image":
		return !isSubagent && playgroundDefaultModel(app.walletOwner(), InferenceTextToImage) != ""
	case "edit_image":
		return !isSubagent && playgroundDefaultModel(app.walletOwner(), InferenceImageToImage) != ""
	case playgroundWorkbenchToolProposeInitScript:
		return !isSubagent && hasWorkbench
	case agentloop.AgentToolNameQuestion, agentloop.AgentToolNameSpawnSubagent, agentloop.AgentToolNameSubagent:
		return !isSubagent
	case agentloop.AgentToolNameSkill:
		resolved := playgroundResolveInstructionsAndSkills(app.Owner.CreatedBy, app.Owner.Project, wbFolder, "")
		return len(resolved.Skills) > 0
	case playgroundWorkbenchToolPropose:
		return !isSubagent
	case playgroundInternetToolRequestAccess, playgroundInternetToolWebFetch:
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
