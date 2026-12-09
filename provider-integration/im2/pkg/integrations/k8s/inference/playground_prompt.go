package inference

import (
	"strings"
	"unicode"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
)

func (app *InferencePlaygroundApp) chatSystemPromptForThreadLocked(threadId string, modelId string) string {
	if app == nil {
		return ""
	}
	if strings.TrimSpace(modelId) == "" {
		if thread, ok := app.threadByIdLocked(threadId); ok {
			modelId = playgroundMostRecentMessageModel(thread.Messages)
		}
		if modelId == "" {
			modelId = app.firstModelFor(InferenceTextGeneration)
		}
	}

	model, ok := app.modelByName(modelId)
	if !ok {
		model = InferenceModel{Name: modelId, Title: modelId}
	}
	title := strings.TrimSpace(model.Title)
	if title == "" {
		title = strings.TrimSpace(model.Name)
	}
	provider := playgroundModelProvider(model)

	tools := app.playgroundToolDefinitionsForThreadLocked(threadId)
	available := make([]string, 0, len(tools))
	for _, tool := range tools {
		available = append(available, tool.Function.Name)
	}
	resolved := playgroundResolveInstructionsAndSkills(
		app.Owner.CreatedBy,
		app.Owner.Project,
		app.playgroundThreadWorkbenchFolderLocked(threadId),
		"",
	)

	return agentloop.AgentBuildSystemPrompt(agentloop.AgentPromptOptions{
		ModelTitle:       title,
		ModelProvider:    provider,
		DisableTools:     model.ChatSettings.DisableTools,
		HasTranscription: app.TranscriptionModel != "",
		HasImages:        true,
		AvailableTools:   available,
		InternetDenied:   app.threadInternetDeniedLocked(threadId),
		Workspace:        nil,
		MachineOptions:   app.agentMachineOptionsForThreadLocked(threadId),
		WorkbenchStatus:  app.agentWorkbenchStatusForThreadLocked(threadId),
		Instructions:     resolved.Instructions,
		Skills:           playgroundSkillSummaries(resolved.Skills),
	})
}

func (app *InferencePlaygroundApp) threadByIdLocked(threadId string) (*playgroundChatThread, bool) {
	threadId = strings.TrimSpace(threadId)
	if threadId == "" {
		return nil, false
	}
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			return &app.Threads[i], true
		}
	}
	if app.Subagents != nil {
		if sub, ok := app.Subagents[threadId]; ok && sub != nil {
			return sub, true
		}
	}
	return nil, false
}

func (app *InferencePlaygroundApp) threadInternetDeniedLocked(threadId string) bool {
	state := ""
	if thread, ok := app.threadByIdLocked(threadId); ok {
		state = thread.InternetAccess
		if state == "" {
			state = app.internetAccessState(thread.Id)
		}
	}
	return state == playgroundInternetDenied
}

func (app *InferencePlaygroundApp) agentWorkbenchStatusForThreadLocked(threadId string) *agentloop.AgentWorkbenchStatus {
	workbenchId := ""
	jobId := ""
	if thread, ok := app.threadByIdLocked(threadId); ok {
		workbenchId = strings.TrimSpace(thread.WorkbenchId)
		if thread.Workspace != nil {
			jobId = strings.TrimSpace(thread.Workspace.JobId)
		}
	}
	workbench, hasWorkbench := app.workbenchByIdLocked(workbenchId)
	if hasWorkbench && jobId == "" {
		jobId = strings.TrimSpace(workbench.JobId)
	}
	if !hasWorkbench && jobId == "" {
		return nil
	}

	status := &agentloop.AgentWorkbenchStatus{
		WorkbenchId: workbenchId,
		JobId:       jobId,
	}
	if hasWorkbench {
		status.Name = workbench.Name
		status.InitScriptPath = workbench.InitScriptPath
		status.InitScript = inferencePlaygroundWorkbenchReadInitScriptFor(app.Owner.CreatedBy, app.Owner.Project, *workbench)
	}
	if jobId != "" {
		if job, found := ctrl.JobRetrieve(jobId); found && job != nil {
			status.State = string(job.Status.State)
			status.Error = playgroundJobLastStatusMessage(job)
			if job.Status.State == orcapi.JobStateFailure || (job.Status.State.IsFinal() && status.Error != "") {
				status.FailureLog, status.FailureLogFile = playgroundJobFailureLog(job)
			}
		} else {
			status.State = "UNKNOWN"
			status.Error = "Workbench job is not running"
		}
	}
	return status
}

func (app *InferencePlaygroundApp) agentMachineOptionsForThreadLocked(threadId string) []agentloop.AgentMachineOption {
	if app == nil {
		return nil
	}
	if thread, ok := app.threadByIdLocked(threadId); ok {
		if len(thread.MachineOptions) == 0 {
			thread.MachineOptions = playgroundAvailableMachineOptions()
			thread.Dirty = true
		}
		return thread.MachineOptions
	}
	return playgroundAvailableMachineOptions()
}

func playgroundModelProvider(model InferenceModel) string {
	candidates := []string{model.Endpoint.BackendModelName, model.Name}
	for _, candidate := range candidates {
		provider := playgroundProviderFromModelName(candidate)
		if provider != "" {
			return provider
		}
	}
	return "the model provider"
}

func playgroundProviderFromModelName(name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	provider, _, ok := strings.Cut(name, "/")
	if !ok {
		return ""
	}
	provider = strings.TrimSpace(provider)
	if provider == "" {
		return ""
	}
	if normalized := playgroundKnownProviderName(provider); normalized != "" {
		return normalized
	}
	provider = strings.NewReplacer("-", " ", "_", " ").Replace(provider)
	words := strings.Fields(provider)
	for i, word := range words {
		words[i] = playgroundTitleWord(word)
	}
	return strings.Join(words, " ")
}

func playgroundKnownProviderName(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "openai":
		return "OpenAI"
	case "anthropic":
		return "Anthropic"
	case "google":
		return "Google"
	case "meta", "meta-llama":
		return "Meta"
	case "mistral", "mistralai":
		return "Mistral AI"
	case "deepseek":
		return "DeepSeek"
	case "qwen":
		return "Qwen"
	}
	return ""
}

func playgroundTitleWord(word string) string {
	if word == "" {
		return ""
	}
	runes := []rune(strings.ToLower(word))
	runes[0] = unicode.ToUpper(runes[0])
	return string(runes)
}
