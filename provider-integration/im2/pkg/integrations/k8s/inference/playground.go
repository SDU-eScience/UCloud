package inference

import (
	"context"
	"fmt"
	"html"
	"mime"
	"net/url"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	apm "ucloud.dk/shared/pkg/accounting"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundStreamingPublishInterval = 40 * time.Millisecond
	playgroundInternetUndecided        = ""
	playgroundInternetGranted          = "granted"
	playgroundInternetDenied           = "denied"
)

type InferencePlaygroundApp struct {
	mu             sync.Mutex
	initOnce       sync.Once
	flusherStarted bool

	hubKey    string
	hubEpoch  uint64
	hubCtx    context.Context
	hubCancel context.CancelFunc
	conns     map[*playgroundWsConn]struct{}
	seq       uint32
	ring      []playgroundRingEvent
	ringBytes int
	idleTimer *time.Timer
	flushCh   chan struct{}

	internetPermissionPending   map[string]chan struct{}
	internetPermissionPendingMu sync.Mutex

	workspaceProposalPending   map[string]chan agentloop.AgentApprovalDecision
	workspaceProposalPendingMu sync.Mutex

	agentMuxClients    map[string]*playgroundAgentMuxClient
	pendingCompactions map[string]*playgroundPendingCompaction

	threadInternetAccessMu   sync.Mutex
	threadInternetAccessById map[string]string
	threadInternetPerm       map[string]playgroundInternetPermission
	threadCompacting         map[string]bool
	threadCompactionStatus   map[string]string

	Owner orcapi.ResourceOwner

	Models               []InferenceModel
	Threads              []playgroundChatThread
	Workbenches          []playgroundWorkbench
	Subagents            map[string]*playgroundChatThread
	SubagentsByParent    map[string][]string
	SubagentLoaded       map[string]bool
	SubagentWaiters      map[string][]chan struct{}
	ThreadProcesses      map[string][]agentloop.AgentProcessInfo
	LoadingThreadIds     []string
	DeletedThreadIds     []string
	DeletedThreadPaths   []string
	ImageGenerationModel string
	ImageEditModel       string
	TranscriptionModel   string

	chatCancels map[string]context.CancelFunc
}

type playgroundInternetPermission struct {
	Active   bool
	URL      string
	ThreadId string
	Reason   string
}

type InferencePlaygroundTokenUsage struct {
	Input       int64
	CachedInput int64
	Output      int64
	Reported    int64
}

type playgroundChatMessage struct {
	Role                string
	Content             string
	Synthetic           bool
	Reasoning           string
	Parts               []playgroundChatMessagePart
	GeneratedAt         int64
	ModelName           string
	StartedAt           int64
	FirstTokenAt        int64
	FinishedAt          int64
	OutputTokens        int64
	GenerationMs        int64
	MessageIndex        int64
	ImageReference      string
	DirectImage         bool
	AudioReference      string
	DirectTranscription bool
}

type playgroundChatMessagePart struct {
	Kind                   string
	Text                   string
	Summary                string
	Body                   string
	Open                   bool
	FileName               string
	Url                    string
	ToolName               string
	Status                 string
	ImageId                string
	ImagePath              string
	ModelName              string
	Prompt                 string
	RevisedPrompt          string
	FileId                 string
	FilePath               string
	TranscriptPath         string
	TranscriptUrl          string
	TranscriptionFormat    string
	AudioMilliseconds      int64
	WorkspacePath          string
	WorkspaceContainerPath string
	WorkspaceMimeType      string
	InterfaceName          string
	InterfaceJobId         string
	InterfacePort          int
	InterfaceTLS           bool
	InterfacePath          string
}

type playgroundChatAttachment struct {
	Kind         string
	AttachmentId string
	FileName     string
	Url          string
	Text         string
}

type playgroundChatThread struct {
	Id                      string
	Title                   string
	CreatedAt               int64
	UpdatedAt               int64
	Revision                int64
	Usage                   InferencePlaygroundTokenUsage
	LastQuery               InferencePlaygroundTokenUsage
	Messages                []playgroundChatMessage
	InternetAccess          string
	Workspace               *agentloop.AgentWorkspaceRef
	WorkspaceJobId          string
	WorkspaceFolder         string
	WorkbenchId             string
	MachineOptions          []agentloop.AgentMachineOption
	RunState                string
	PendingApproval         *agentloop.AgentPendingApproval
	Compactions             []agentloop.AgentCompactionRecord
	CompactionTestRemaining int
	ParentThreadId          string
	SubagentMode            string
	SubagentStatus          string
	StartedAt               int64
	FinishedAt              int64
	Dirty                   bool
	Deleted                 bool
	StoragePath             string
}

type playgroundStreamingPublisher struct {
	app            *InferencePlaygroundApp
	threadId       string
	assistantIndex int
	modelId        string
	startedAt      int64

	mu               sync.Mutex
	content          strings.Builder
	reasoning        strings.Builder
	reasoningSegment strings.Builder
	pendingContent   strings.Builder
	pendingReasoning strings.Builder
	firstTokenAt     int64
	outputTokens     int64
	dirty            bool

	quit chan struct{}
	done chan struct{}
}

type playgroundStreamingToolCall struct {
	Id        string
	Type      string
	Name      string
	Arguments strings.Builder
}

func InferencePlayground(owner orcapi.ResourceOwner) *InferencePlaygroundApp {
	return &InferencePlaygroundApp{
		Owner:                     owner,
		conns:                     map[*playgroundWsConn]struct{}{},
		flushCh:                   make(chan struct{}, 1),
		chatCancels:               map[string]context.CancelFunc{},
		threadInternetAccessById:  map[string]string{},
		threadInternetPerm:        map[string]playgroundInternetPermission{},
		threadCompacting:          map[string]bool{},
		threadCompactionStatus:    map[string]string{},
		internetPermissionPending: map[string]chan struct{}{},
		workspaceProposalPending:  map[string]chan agentloop.AgentApprovalDecision{},
		agentMuxClients:           map[string]*playgroundAgentMuxClient{},
		pendingCompactions:        map[string]*playgroundPendingCompaction{},
		Subagents:                 map[string]*playgroundChatThread{},
		SubagentsByParent:         map[string][]string{},
		SubagentLoaded:            map[string]bool{},
		SubagentWaiters:           map[string][]chan struct{}{},
		ThreadProcesses:           map[string][]agentloop.AgentProcessInfo{},
	}
}

func (app *InferencePlaygroundApp) OnInit() {
	app.refreshModels()
	app.loadWorkbenches()
	app.loadThreads()
	app.startThreadFlusher()
}

func (app *InferencePlaygroundApp) loadThreads() {
	app.Threads = inferencePlaygroundThreadsLoad(app.Owner.CreatedBy, app.Owner.Project)
	app.migrateThreadsToWorkbenchesLocked()
	leases := inferenceAgentLeaseMapForOwner(app.Owner.CreatedBy, app.Owner.Project.Value)

	app.threadInternetAccessMu.Lock()
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.Workspace != nil {
			thread.WorkspaceJobId = thread.Workspace.JobId
		}
		if lease, ok := leases[thread.Id]; ok {
			if lease.RunState != "" {
				thread.RunState = lease.RunState
			}
			if lease.PendingApproval != nil && lease.PendingApproval.Active {
				thread.PendingApproval = lease.PendingApproval
			}
			if lease.JobId != "" {
				thread.WorkspaceJobId = lease.JobId
			}
		}
		if thread.InternetAccess != playgroundInternetUndecided {
			app.threadInternetAccessById[thread.Id] = thread.InternetAccess
		}
	}
	app.applyWorkbenchesToThreadsLocked()
	app.threadInternetAccessMu.Unlock()
}

func (app *InferencePlaygroundApp) startThreadFlusher() {
	if app.flusherStarted {
		return
	}
	app.flusherStarted = true
	ctx := app.hubCtx
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				app.mu.Lock()
				app.flushThreadsLocked()
				app.mu.Unlock()
				return
			case <-app.flushCh:
				app.flushThreadsSnapshot()
			case <-ticker.C:
				app.flushThreadsSnapshot()
			}
		}
	}()
}

func (app *InferencePlaygroundApp) flushThreadImmediateLocked(threadId string) {
	if app.Subagents != nil {
		if sub, ok := app.Subagents[threadId]; ok && sub != nil {
			app.playgroundFlushSubagentLocked(threadId)
			return
		}
	}
	select {
	case app.flushCh <- struct{}{}:
	default:
	}
}

func (app *InferencePlaygroundApp) flushThreadsSnapshot() {
	app.mu.Lock()
	hasDirty := len(app.DeletedThreadIds) > 0 || len(app.DeletedThreadPaths) > 0
	for i := range app.Threads {
		if app.Threads[i].Dirty {
			hasDirty = true
			break
		}
	}
	if !hasDirty {
		for _, sub := range app.Subagents {
			if sub != nil && sub.Dirty {
				hasDirty = true
				break
			}
		}
	}
	if !hasDirty {
		app.mu.Unlock()
		return
	}
	app.flushThreadsLocked()
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) flushThreadsLocked() {
	if inferencePlaygroundThreadsFlush(app.Owner.CreatedBy, app.Owner.Project, app.Threads, app.DeletedThreadIds, app.DeletedThreadPaths) {
		for i := range app.Threads {
			app.Threads[i].Dirty = false
		}
		app.DeletedThreadIds = nil
		app.DeletedThreadPaths = nil
	}
	for subId, sub := range app.Subagents {
		if sub != nil && sub.Dirty {
			app.playgroundFlushSubagentLocked(subId)
		}
	}
}

func playgroundMostRecentMessageModel(messages []playgroundChatMessage) string {
	for i := len(messages) - 1; i >= 0; i-- {
		if strings.TrimSpace(messages[i].ModelName) != "" {
			return messages[i].ModelName
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) renameThread(id string, requestedTitle string) {
	thread, ok := app.threadByIdLocked(id)
	if !ok {
		return
	}
	title := strings.TrimSpace(requestedTitle)
	if title == "" {
		return
	}
	thread.Title = playgroundThreadTitle(title)
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	app.sortThreads()
	app.hubBroadcastThreadSummaryLocked(thread.Id)
	app.flushThreadImmediateLocked(thread.Id)
}

func (app *InferencePlaygroundApp) deleteThread(id string) {
	app.playgroundCancelPendingCompactionLocked(id)
	app.playgroundCleanupSubagentsForParentLocked(id)
	app.closeAgentMux(id)
	inferenceAgentLeaseDelete(id)
	if cancel := app.chatCancels[id]; cancel != nil {
		cancel()
		delete(app.chatCancels, id)
	}
	for _, thread := range app.Threads {
		if thread.Id == id {
			if err := playgroundImagesDelete(app.Owner, thread); err != nil {
				return
			}
			break
		}
	}
	app.DeletedThreadIds = append(app.DeletedThreadIds, id)
	for _, thread := range app.Threads {
		if thread.Id == id && thread.StoragePath != "" {
			app.DeletedThreadPaths = append(app.DeletedThreadPaths, thread.StoragePath)
			break
		}
	}
	app.Threads = slices.DeleteFunc(app.Threads, func(thread playgroundChatThread) bool {
		return thread.Id == id
	})
	app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(tid string) bool {
		return tid == id
	})
	delete(app.threadInternetPerm, id)
	delete(app.threadCompacting, id)
	delete(app.threadCompactionStatus, id)
	for conn := range app.conns {
		if conn.activeThreadId == id {
			conn.activeThreadId = ""
		}
	}
	app.hubBroadcastThreadRemovedLocked(id)
	app.flushThreadImmediateLocked(id)
	app.hubScheduleIdleLocked()
}

func playgroundMessageIsAttachmentOnly(msg playgroundChatMessage) bool {
	if len(msg.Parts) == 1 {
		kind := msg.Parts[0].Kind
		return kind == "image" || kind == "video" || kind == "audio" || kind == "attachment"
	}
	_, ok := playgroundAttachmentPartFromUrl(msg.Content)
	return ok
}

func (app *InferencePlaygroundApp) sortThreads() {
	sort.SliceStable(app.Threads, func(i, j int) bool {
		return app.Threads[i].UpdatedAt > app.Threads[j].UpdatedAt
	})
}

func playgroundThreadTitle(prompt string) string {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return "New thread"
	}
	runes := []rune(prompt)
	if len(runes) > 80 {
		runes = runes[:80]
	}
	return string(runes)
}

func (app *InferencePlaygroundApp) internetAccessState(threadId string) string {
	app.threadInternetAccessMu.Lock()
	defer app.threadInternetAccessMu.Unlock()
	return app.threadInternetAccessById[threadId]
}

func (app *InferencePlaygroundApp) setInternetAccessState(threadId string, state string) {
	app.threadInternetAccessMu.Lock()
	app.threadInternetAccessById[threadId] = state
	app.threadInternetAccessMu.Unlock()
}

func (app *InferencePlaygroundApp) requestInternetPermission(ctx context.Context, threadId string, targetUrl string) bool {
	app.internetPermissionPendingMu.Lock()
	if ch, ok := app.internetPermissionPending[threadId]; ok {
		app.internetPermissionPendingMu.Unlock()
		select {
		case <-ch:
			return app.internetAccessState(threadId) == playgroundInternetGranted
		case <-ctx.Done():
			return false
		}
	}
	if app.internetAccessState(threadId) == playgroundInternetGranted {
		app.internetPermissionPendingMu.Unlock()
		return true
	}
	ch := make(chan struct{})
	app.internetPermissionPending[threadId] = ch
	app.internetPermissionPendingMu.Unlock()

	app.mu.Lock()
	perm := playgroundInternetPermission{Active: true, URL: targetUrl, ThreadId: threadId}
	app.threadInternetPerm[threadId] = perm
	app.hubBroadcastInternetLocked(threadId, perm)
	if sub := app.Subagents[threadId]; sub != nil && sub.ParentThreadId != "" {
		sub.RunState = agentloop.AgentRunStateAwaitingApproval
		app.hubBroadcastTasksLocked(sub.ParentThreadId)
		app.playgroundSubagentNotifyWaitersLocked(sub.ParentThreadId)
	}
	app.mu.Unlock()

	select {
	case <-ch:
		app.clearInternetPermission(threadId)
		return app.internetAccessState(threadId) == playgroundInternetGranted
	case <-ctx.Done():
		app.internetPermissionPendingMu.Lock()
		if app.internetPermissionPending[threadId] == ch {
			delete(app.internetPermissionPending, threadId)
			close(ch)
		}
		app.internetPermissionPendingMu.Unlock()
		app.clearInternetPermission(threadId)
		return false
	}
}

func (app *InferencePlaygroundApp) resolveInternetPermission(threadId string, granted bool) {
	app.setInternetAccessState(threadId, playgroundInternetBoolToState(granted))
	app.internetPermissionPendingMu.Lock()
	ch, ok := app.internetPermissionPending[threadId]
	delete(app.internetPermissionPending, threadId)
	if ok {
		close(ch)
	}
	app.internetPermissionPendingMu.Unlock()

	state := playgroundInternetBoolToState(granted)
	if thread, ok := app.threadByIdLocked(threadId); ok {
		thread.InternetAccess = state
		thread.UpdatedAt = time.Now().UnixMilli()
		thread.Dirty = true
		if thread.ParentThreadId == "" {
			app.sortThreads()
		} else {
			if granted {
				app.setInternetAccessState(thread.ParentThreadId, state)
				if parent, hasParent := app.threadByIdLocked(thread.ParentThreadId); hasParent {
					parent.InternetAccess = state
					parent.Dirty = true
				}
			}
			if thread.RunState == agentloop.AgentRunStateAwaitingApproval {
				thread.RunState = agentloop.AgentRunStateRunning
			}
			app.hubBroadcastTasksLocked(thread.ParentThreadId)
			app.playgroundSubagentNotifyWaitersLocked(thread.ParentThreadId)
		}
	}
	delete(app.threadInternetPerm, threadId)
	app.hubBroadcastInternetLocked(threadId, playgroundInternetPermission{})
}

func (app *InferencePlaygroundApp) clearInternetPermission(threadId string) {
	app.mu.Lock()
	delete(app.threadInternetPerm, threadId)
	app.hubBroadcastInternetLocked(threadId, playgroundInternetPermission{})
	if sub := app.Subagents[threadId]; sub != nil && sub.ParentThreadId != "" {
		if sub.RunState == agentloop.AgentRunStateAwaitingApproval {
			sub.RunState = agentloop.AgentRunStateRunning
		}
		app.hubBroadcastTasksLocked(sub.ParentThreadId)
		app.playgroundSubagentNotifyWaitersLocked(sub.ParentThreadId)
	}
	app.mu.Unlock()
}

func playgroundInternetBoolToState(granted bool) string {
	if granted {
		return playgroundInternetGranted
	}
	return playgroundInternetDenied
}

func (app *InferencePlaygroundApp) ensureInternetAccessForTool(ctx context.Context, threadId string, targetUrl string) string {
	switch app.internetAccessState(threadId) {
	case playgroundInternetGranted:
	case playgroundInternetDenied:
		return "internet access is not enabled in this session"
	default:
		if !app.requestInternetPermission(ctx, threadId, targetUrl) {
			return "internet access is not enabled in this session"
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) refreshModels() {
	app.Models = InferenceModelListForOwner(app.walletOwner())
	app.ImageGenerationModel = playgroundDefaultModel(app.walletOwner(), InferenceTextToImage)
	app.ImageEditModel = playgroundDefaultModel(app.walletOwner(), InferenceImageToImage)
	app.TranscriptionModel = playgroundDefaultModel(app.walletOwner(), InferenceSpeechToText)
}

func (app *InferencePlaygroundApp) firstModelFor(capability InferenceCapability) string {
	var names []string
	for _, model := range app.Models {
		if slices.Contains(model.Capabilities, capability) {
			names = append(names, model.Name)
		}
	}
	if len(names) == 0 {
		return ""
	}
	sort.Strings(names)
	return names[0]
}

func (app *InferencePlaygroundApp) modelByName(name string) (InferenceModel, bool) {
	for _, model := range app.Models {
		if model.Name == name {
			return model, true
		}
	}
	return InferenceModel{}, false
}

func (app *InferencePlaygroundApp) resolveModelForRequestLocked(requestedModel string, thread *playgroundChatThread) InferenceModel {
	modelId := strings.TrimSpace(requestedModel)
	if modelId == "" && thread != nil {
		modelId = playgroundMostRecentMessageModel(thread.Messages)
	}
	model, ok := app.modelByName(modelId)
	if !ok || !slices.Contains(model.Capabilities, InferenceTextGeneration) {
		modelId = app.firstModelFor(InferenceTextGeneration)
		model, ok = app.modelByName(modelId)
	}
	if !ok {
		return InferenceModel{Name: modelId, Title: modelId}
	}
	return model
}

func (app *InferencePlaygroundApp) buildChatRequestForThreadLocked(thread *playgroundChatThread, model InferenceModel, reasoningEffort string, messages []InferenceChatMessage) InferenceChatRequest {
	effort := strings.TrimSpace(reasoningEffort)
	if effort == "" {
		effort = model.DefaultReasoningEffort
	}
	maxTokens := model.ChatSettings.MaxCompletionTokens
	if maxTokens <= 0 {
		maxTokens = 65536
	}
	req := InferenceChatRequest{
		Model:               model.Name,
		Stream:              true,
		StreamOptions:       util.OptValue(InferenceChatStreamOptions{IncludeUsage: true}),
		Messages:            messages,
		Temperature:         util.OptValue(model.ChatSettings.Temperature),
		TopP:                util.OptValue(model.ChatSettings.TopP),
		ReasoningEffort:     util.OptStringIfNotEmpty(effort),
		MaxCompletionTokens: util.OptValue(maxTokens),
	}
	if thread != nil {
		app.prepareChatToolsForThreadLocked(thread.Id, &req)
	}
	return req
}

func (app *InferencePlaygroundApp) playgroundHandleTestPromptSlashCommandLocked(threadId string, rawPrompt string) bool {
	trimmed := strings.TrimSpace(rawPrompt)
	command, rest, _ := strings.Cut(trimmed, " ")
	rest = strings.TrimSpace(rest)

	if command != "/test-question" && command != "/test-question1" && command != "/test-approval" {
		return false
	}
	if threadId == "" {
		app.hubBroadcastNoticeLocked(threadId, 1, "Open or create a thread before running a test prompt command.")
		return true
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || thread.Deleted {
		app.hubBroadcastNoticeLocked(threadId, 1, "Open or create a thread before running a test prompt command.")
		return true
	}

	toolCallId := fmt.Sprintf("test-prompt-%d", time.Now().UnixNano())
	var approval agentloop.AgentPendingApproval

	switch command {
	case "/test-question":
		approval = agentloop.AgentPendingApproval{
			Active:     true,
			Kind:       agentloop.AgentApprovalQuestion,
			ThreadId:   threadId,
			ToolCallId: toolCallId,
			Title:      "3 questions",
			Questions: []agentloop.AgentQuestionItem{
				{
					Header:   "Framework",
					Question: "Which framework should the new demo service use?",
					Options: []agentloop.AgentQuestionOption{
						{Label: "FastAPI (Recommended)", Description: "Typed Python API with automatic OpenAPI docs"},
						{Label: "Flask", Description: "Minimal synchronous Python web server"},
						{Label: "Go net/http", Description: "Single static binary with low memory footprint"},
					},
					Multiple: false,
					Custom:   true,
				},
				{
					Header:   "Features",
					Question: "Which optional components should be included?",
					Options: []agentloop.AgentQuestionOption{
						{Label: "Metrics endpoint", Description: "Expose Prometheus-compatible /metrics"},
						{Label: "Structured JSON logs", Description: "Emit machine-readable logs to stdout"},
						{Label: "Dockerfile", Description: "Include a multi-stage container build"},
					},
					Multiple: true,
					Custom:   true,
				},
				{
					Header:   "Database",
					Question: "Do you want local persistence for this prototype?",
					Options: []agentloop.AgentQuestionOption{
						{Label: "SQLite (Recommended)", Description: "Zero-setup embedded file database"},
						{Label: "In-memory only", Description: "Fastest setup, resets on restart"},
					},
					Multiple: false,
					Custom:   true,
				},
			},
		}
	case "/test-question1":
		approval = agentloop.AgentPendingApproval{
			Active:     true,
			Kind:       agentloop.AgentApprovalQuestion,
			ThreadId:   threadId,
			ToolCallId: toolCallId,
			Title:      "Output format",
			Questions: []agentloop.AgentQuestionItem{
				{
					Header:   "Output format",
					Question: "How should the exported report be formatted?",
					Options: []agentloop.AgentQuestionOption{
						{Label: "Markdown (Recommended)", Description: "Readable summary with tables and code blocks"},
						{Label: "CSV", Description: "Spreadsheet-friendly tabular export"},
						{Label: "JSON", Description: "Structured output for downstream scripts"},
					},
					Multiple: false,
					Custom:   true,
				},
			},
		}
	case "/test-approval":
		kind := strings.ToLower(rest)
		if kind == "" {
			kind = agentloop.AgentApprovalExposePort
		}
		switch kind {
		case agentloop.AgentApprovalInternet, "internet_access":
			approval = agentloop.AgentPendingApproval{
				Active:      true,
				Kind:        agentloop.AgentApprovalInternet,
				ThreadId:    threadId,
				ToolCallId:  toolCallId,
				WorkbenchId: thread.WorkbenchId,
				Title:       "Enable internet access for this workbench?",
				Reason:      "Need to download Python dependencies from PyPI to run the benchmark suite.",
				URL:         "https://pypi.org/simple/",
			}
		case agentloop.AgentApprovalExposePort, "port":
			approval = agentloop.AgentPendingApproval{
				Active:         true,
				Kind:           agentloop.AgentApprovalExposePort,
				ThreadId:       threadId,
				ToolCallId:     toolCallId,
				WorkbenchId:    thread.WorkbenchId,
				Title:          "Expose port 8080 (dashboard)?",
				Reason:         "The interactive training dashboard is running on port 8080.",
				ExposePortName: "dashboard",
				ExposePort:     8080,
				ExposePortTLS:  false,
				ExposePortPath: "/overview",
			}
		case agentloop.AgentApprovalExtendTime, "extend", "time":
			approval = agentloop.AgentPendingApproval{
				Active:                 true,
				Kind:                   agentloop.AgentApprovalExtendTime,
				ThreadId:               threadId,
				ToolCallId:             toolCallId,
				Title:                  "Extend job time?",
				Reason:                 "The current training run needs about 2 more hours to finish.",
				SuggestedExtendMinutes: 120,
			}
		case agentloop.AgentApprovalFolderMount, "folder", "mount":
			approval = agentloop.AgentPendingApproval{
				Active:        true,
				Kind:          agentloop.AgentApprovalFolderMount,
				ThreadId:      threadId,
				ToolCallId:    toolCallId,
				Title:         "Mount folder into the job?",
				Reason:        "Need read/write access to your datasets folder to run preprocessing.",
				FolderHint:    "datasets/experiment-2026",
				SuggestedPath: thread.WorkspaceFolder,
			}
		case agentloop.AgentApprovalInitScriptUpdate, "init", "init_script":
			approval = agentloop.AgentPendingApproval{
				Active:              true,
				Kind:                agentloop.AgentApprovalInitScriptUpdate,
				ThreadId:            threadId,
				ToolCallId:          toolCallId,
				WorkbenchId:         thread.WorkbenchId,
				Title:               "Update workbench initialization script?",
				Reason:              "Persist uv and ffmpeg installation across workbench restarts.",
				CurrentInitScript:   "#!/usr/bin/env bash\nset -euo pipefail\npip install numpy\n",
				SuggestedInitScript: "#!/usr/bin/env bash\nset -euo pipefail\npip install numpy pandas\nsudo apt-get update && sudo apt-get install -y ffmpeg\n",
				RestartWorkbench:    false,
			}
		case agentloop.AgentApprovalWorkbench:
			approval = agentloop.AgentPendingApproval{
				Active:                   true,
				Kind:                     agentloop.AgentApprovalWorkbench,
				ThreadId:                 threadId,
				ToolCallId:               toolCallId,
				Title:                    "Create a workbench?",
				Reason:                   "Need a persistent Linux environment to run scripts and analyze your files.",
				SuggestedName:            "Data analysis",
				SuggestedDurationMinutes: 120,
				SuggestedFoldersHint:     "Select the folder containing your CSV files",
				SuggestedFolderName:      "analysis",
				MinCpu:                   4,
				MinMemoryGb:              16,
				SuggestedInitScript:      "#!/usr/bin/env bash\nset -euo pipefail\npip install pandas matplotlib\n",
			}
		default:
			app.hubBroadcastNoticeLocked(threadId, 1, "Usage: /test-approval [internet|expose_port|extend_time|folder_mount|init_script_update|workbench]")
			return true
		}
	}

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
		defer cancel()
		_ = app.requestWorkspaceProposal(ctx, threadId, approval)
	}()
	return true
}

func (app *InferencePlaygroundApp) runChatFromWireLocked(client *playgroundWsConn, wireReq playgroundWireThreadSend) {
	app.refreshModels()
	rawPrompt := strings.TrimSpace(wireReq.Prompt)
	if rawPrompt == "" {
		return
	}

	threadId := strings.TrimSpace(wireReq.ThreadId)
	if threadId == "" {
		threadId = client.activeThreadId
	}
	if threadId != "" && app.threadLoading(threadId) {
		return
	}

	directImage := playgroundImageCommand(rawPrompt)
	directTranscription := playgroundTranscriptionCommand(rawPrompt)
	skillSlashName := ""
	skillSlashTrailing := ""
	if strings.HasPrefix(rawPrompt, "/") && !directImage && !directTranscription {
		if app.playgroundHandleCompactionSlashCommandLocked(threadId, wireReq.ModelId, rawPrompt) {
			return
		}
		if app.playgroundHandleTestPromptSlashCommandLocked(threadId, rawPrompt) {
			return
		}
		targetWbFolder := ""
		if threadId != "" {
			targetWbFolder = app.playgroundThreadWorkbenchFolderLocked(threadId)
		} else if wbId := strings.TrimSpace(wireReq.WorkbenchId); wbId != "" {
			if wb, ok := app.workbenchByIdLocked(wbId); ok {
				targetWbFolder = strings.TrimSpace(wb.FolderPath)
			}
		}
		resolvedSkills := playgroundResolveInstructionsAndSkills(app.Owner.CreatedBy, app.Owner.Project, targetWbFolder, "").Skills
		if name, trailing, matched := playgroundParseSkillSlashCommand(rawPrompt, resolvedSkills); matched {
			skillSlashName = name
			skillSlashTrailing = trailing
		} else {
			command, _, _ := strings.Cut(rawPrompt, " ")
			app.hubBroadcastNoticeLocked(threadId, 1, fmt.Sprintf("Unknown command %q. Messages starting with '/' are reserved for commands.", command))
			return
		}
	}

	prompt := playgroundPromptWithTextAttachments(rawPrompt, wireReq.Attachments)
	now := time.Now().UnixMilli()

	var thread *playgroundChatThread
	createdNew := false
	if threadId != "" {
		if existing, ok := app.threadByIdLocked(threadId); ok && !existing.Deleted {
			thread = existing
		}
	}
	if thread == nil {
		wbId := strings.TrimSpace(wireReq.WorkbenchId)
		if wbId != "" {
			if _, ok := app.workbenchIndexLocked(wbId); !ok {
				wbId = ""
			}
		}
		newThread := playgroundChatThread{
			Id:             "thread-" + util.SecureToken(),
			Title:          playgroundThreadTitle(prompt),
			CreatedAt:      now,
			UpdatedAt:      now,
			WorkbenchId:    wbId,
			MachineOptions: slices.Clone(app.agentMachineOptionsForThreadLocked("")),
			Dirty:          true,
		}
		app.applyWorkbenchToThreadLocked(&newThread)
		app.Threads = append([]playgroundChatThread{newThread}, app.Threads...)
		thread = &app.Threads[0]
		threadId = thread.Id
		client.activeThreadId = threadId
		createdNew = true
	}

	model := app.resolveModelForRequestLocked(wireReq.ModelId, thread)
	preNewMsgLen := len(thread.Messages)
	forcedCompaction := false
	if thread.CompactionTestRemaining > 0 {
		thread.CompactionTestRemaining--
		if thread.CompactionTestRemaining == 0 {
			forcedCompaction = true
		}
	}

	newMsgs := make([]playgroundChatMessage, 0, len(wireReq.Attachments)+2)
	newMsgs = append(newMsgs, playgroundAttachmentMessages(wireReq.Attachments, now)...)
	newMsgs = append(newMsgs, playgroundChatMessage{
		Role:           "user",
		Content:        prompt,
		Parts:          playgroundChatMessageParts(prompt, ""),
		GeneratedAt:    now,
		ImageReference: wireReq.ImageReference,
		AudioReference: wireReq.AudioReference,
	})
	newMsgs = append(newMsgs, playgroundChatMessage{
		Role:                "assistant",
		Content:             "",
		Parts:               playgroundChatMessageParts("", ""),
		GeneratedAt:         now,
		ModelName:           model.Name,
		StartedAt:           now,
		DirectImage:         directImage,
		DirectTranscription: directTranscription,
	})

	startIdx := len(thread.Messages)
	thread.Messages = append(thread.Messages, newMsgs...)
	assistantIndex := len(thread.Messages) - 1
	thread.Revision++
	thread.UpdatedAt = now
	thread.Dirty = true
	if thread.Title == "New thread" {
		thread.Title = playgroundThreadTitle(prompt)
	}
	app.sortThreads()

	history, latestComp := playgroundThreadHistorySliceForRequest(*thread, assistantIndex)
	reqMessages := make([]InferenceChatMessage, 0, len(history)+4)
	if sys := app.chatSystemPromptForThreadLocked(threadId, model.Name); sys != "" {
		reqMessages = append(reqMessages, InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(sys)})
	}
	for _, msg := range history {
		reqMessages = append(reqMessages, InferenceChatMessage{Role: msg.Role, Content: playgroundInferenceContent(msg)})
	}
	wsRef, hasWorkspaceJob := app.threadHasAttachedJobLocked(threadId)
	var preloadedSkills []agentloop.AgentSkillLoaded
	invokedSkillPrompt := ""
	if skillSlashName != "" {
		workDir := app.playgroundResolveSkillWorkDirLocked(threadId, wsRef, hasWorkspaceJob)
		loaded, _, errMsg := playgroundLoadSkillForThread(
			app.Owner.CreatedBy,
			app.Owner.Project,
			app.playgroundThreadWorkbenchFolderLocked(threadId),
			workDir,
			skillSlashName,
			"",
			hasWorkspaceJob,
		)
		if errMsg == "" {
			if hasWorkspaceJob && loaded.Scope != "workbench" && len(loaded.StageFiles) > 0 {
				loaded.BaseDir = filepath.Join(agentloop.AgentSkillStageRoot, loaded.Name)
				preloadedSkills = append(preloadedSkills, loaded)
			}
			invokedPart := playgroundSkillInvocationPart(loaded)
			thread.Messages[assistantIndex].Parts = append(thread.Messages[assistantIndex].Parts, invokedPart)
			newMsgs[len(newMsgs)-1].Parts = append(newMsgs[len(newMsgs)-1].Parts, invokedPart)
			trailingWithAttachments := playgroundPromptWithTextAttachments(skillSlashTrailing, wireReq.Attachments)
			expanded := playgroundFormatInvokedSkillPrompt(loaded, trailingWithAttachments)
			invokedSkillPrompt = expanded
			if len(reqMessages) > 0 && reqMessages[len(reqMessages)-1].Role == "user" {
				reqMessages[len(reqMessages)-1].Content = inferenceChatTextContent(expanded)
			}
		}
	}
	reqMessages = playgroundInsertCompactionMessages(reqMessages, latestComp)

	request := app.buildChatRequestForThreadLocked(thread, model, wireReq.ReasoningEffort, reqMessages)
	owner := app.walletOwner()
	app.setThreadLoading(threadId, true)
	ctx := app.startChatContext(threadId)
	turn := &playgroundTurn{
		ThreadId:           threadId,
		AssistantIndex:     assistantIndex,
		ChatModel:          request.Model,
		StartedAt:          now,
		Reference:          wireReq.ImageReference,
		FileReference:      wireReq.AudioReference,
		PreloadedSkills:    preloadedSkills,
		InvokedSkillPrompt: invokedSkillPrompt,
	}
	ctx = context.WithValue(ctx, playgroundTurnKey{}, turn)

	if createdNew {
		app.hubSendThreadOpened(client, app.hubThreadDetailLocked(thread))
	} else {
		app.hubBroadcastMessageAppendLocked(threadId, thread.Revision, startIdx, newMsgs)
	}
	app.hubBroadcastThreadSummaryLocked(threadId)
	app.hubBroadcastCompactionStatusLocked(threadId)

	attachments := wireReq.Attachments
	go func() {
		if directTranscription {
			if err := app.playgroundPrepareAudio(ctx, threadId); err != nil {
				app.playgroundFinishTurn(turn, err.Why)
				return
			}
			app.playgroundRunDirectTranscription(ctx, turn, prompt, attachments)
			return
		}
		if directImage {
			if err := app.playgroundPrepareImages(ctx, threadId); err != nil {
				app.playgroundFinishTurn(turn, err.Why)
				return
			}
			app.playgroundRunDirectImage(ctx, turn, strings.TrimSpace(strings.TrimPrefix(prompt, "/image")), attachments)
			return
		}
		app.playgroundMaybeCompactBeforeTurn(ctx, owner, threadId, request.Model, preNewMsgLen, forcedCompaction)
		if hasWorkspaceJob {
			app.runWorkspaceTurn(ctx, threadId, assistantIndex, request, attachments)
			return
		}
		app.runChatResponse(ctx, owner, threadId, assistantIndex, request)
	}()
}

func (app *InferencePlaygroundApp) regenerateChatForThreadLocked(threadId string, modelId string, messageIndex int64) {
	app.refreshModels()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || thread.Deleted {
		return
	}

	assistantIndex := int(messageIndex)
	if assistantIndex < 0 || assistantIndex >= len(thread.Messages) || thread.Messages[assistantIndex].Role != "assistant" {
		assistantIndex = -1
		for i := len(thread.Messages) - 1; i >= 0; i-- {
			if thread.Messages[i].Role == "assistant" {
				assistantIndex = i
				break
			}
		}
	}
	if assistantIndex < 0 {
		return
	}

	lastUserIndex := -1
	for i := assistantIndex - 1; i >= 0; i-- {
		if thread.Messages[i].Role == "user" && !thread.Messages[i].Synthetic {
			lastUserIndex = i
			break
		}
	}
	if lastUserIndex < 0 {
		return
	}
	userMessage := thread.Messages[lastUserIndex]
	directImage := playgroundImageCommand(userMessage.Content)
	directTranscription := playgroundTranscriptionCommand(userMessage.Content)
	var imageAttachments []playgroundChatAttachment
	for i := lastUserIndex - 1; i >= 0 && playgroundMessageIsAttachmentOnly(thread.Messages[i]); i-- {
		for _, part := range thread.Messages[i].Parts {
			id := part.ImageId
			if part.Kind == "audio" {
				id = part.FileId
			}
			imageAttachments = append(imageAttachments, playgroundChatAttachment{Kind: part.Kind, AttachmentId: id})
		}
	}

	thread.Messages = slices.Delete(thread.Messages, assistantIndex, len(thread.Messages))
	app.playgroundInvalidateCompactionsFromLocked(threadId, assistantIndex)

	model := app.resolveModelForRequestLocked(modelId, thread)
	now := time.Now().UnixMilli()
	assistantMsg := playgroundChatMessage{
		Role:                "assistant",
		Content:             "",
		Parts:               playgroundChatMessageParts("", ""),
		GeneratedAt:         now,
		ModelName:           model.Name,
		StartedAt:           now,
		DirectImage:         directImage,
		DirectTranscription: directTranscription,
	}
	thread.Messages = append(thread.Messages, assistantMsg)
	assistantIndex = len(thread.Messages) - 1
	thread.LastQuery = InferencePlaygroundTokenUsage{}
	thread.Revision++
	thread.UpdatedAt = now
	thread.Dirty = true

	history, latestComp := playgroundThreadHistorySliceForRequest(*thread, assistantIndex)
	reqMessages := make([]InferenceChatMessage, 0, len(history)+4)
	if sys := app.chatSystemPromptForThreadLocked(threadId, model.Name); sys != "" {
		reqMessages = append(reqMessages, InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(sys)})
	}
	for _, msg := range history {
		reqMessages = append(reqMessages, InferenceChatMessage{Role: msg.Role, Content: playgroundInferenceContent(msg)})
	}
	wsRef, hasWorkspaceJob := app.threadHasAttachedJobLocked(threadId)
	var preloadedSkills []agentloop.AgentSkillLoaded
	invokedSkillPrompt := ""
	if !directImage && !directTranscription && strings.HasPrefix(strings.TrimSpace(userMessage.Content), "/") {
		wbFolder := app.playgroundThreadWorkbenchFolderLocked(threadId)
		workDir := app.playgroundResolveSkillWorkDirLocked(threadId, wsRef, hasWorkspaceJob)
		resolvedSkills := playgroundResolveInstructionsAndSkills(app.Owner.CreatedBy, app.Owner.Project, wbFolder, workDir).Skills
		if skillName, trailing, matched := playgroundParseSkillSlashCommand(userMessage.Content, resolvedSkills); matched {
			loaded, _, errMsg := playgroundLoadSkillForThread(
				app.Owner.CreatedBy,
				app.Owner.Project,
				wbFolder,
				workDir,
				skillName,
				"",
				hasWorkspaceJob,
			)
			if errMsg == "" {
				if hasWorkspaceJob && loaded.Scope != "workbench" && len(loaded.StageFiles) > 0 {
					loaded.BaseDir = filepath.Join(agentloop.AgentSkillStageRoot, loaded.Name)
					preloadedSkills = append(preloadedSkills, loaded)
				}
				invokedPart := playgroundSkillInvocationPart(loaded)
				thread.Messages[assistantIndex].Parts = append(thread.Messages[assistantIndex].Parts, invokedPart)
				assistantMsg.Parts = append(assistantMsg.Parts, invokedPart)
				expanded := playgroundFormatInvokedSkillPrompt(loaded, trailing)
				invokedSkillPrompt = expanded
				if len(reqMessages) > 0 && reqMessages[len(reqMessages)-1].Role == "user" {
					reqMessages[len(reqMessages)-1].Content = inferenceChatTextContent(expanded)
				}
			}
		}
	}
	reqMessages = playgroundInsertCompactionMessages(reqMessages, latestComp)

	request := app.buildChatRequestForThreadLocked(thread, model, "", reqMessages)
	owner := app.walletOwner()
	app.setThreadLoading(threadId, true)
	ctx := app.startChatContext(threadId)
	turn := &playgroundTurn{
		ThreadId:           threadId,
		AssistantIndex:     assistantIndex,
		ChatModel:          request.Model,
		StartedAt:          now,
		Reference:          userMessage.ImageReference,
		FileReference:      userMessage.AudioReference,
		PreloadedSkills:    preloadedSkills,
		InvokedSkillPrompt: invokedSkillPrompt,
	}
	ctx = context.WithValue(ctx, playgroundTurnKey{}, turn)

	app.hubBroadcastMessagesTruncateLocked(threadId, thread.Revision, assistantIndex)
	app.hubBroadcastMessageAppendLocked(threadId, thread.Revision, assistantIndex, []playgroundChatMessage{assistantMsg})
	app.hubBroadcastUsageLocked(threadId, thread.Usage, thread.LastQuery)

	go func() {
		if directTranscription {
			if err := app.playgroundPrepareAudio(ctx, threadId); err != nil {
				app.playgroundFinishTurn(turn, err.Why)
				return
			}
			app.playgroundRunDirectTranscription(ctx, turn, userMessage.Content, imageAttachments)
			return
		}
		if directImage {
			if err := app.playgroundPrepareImages(ctx, threadId); err != nil {
				app.playgroundFinishTurn(turn, err.Why)
				return
			}
			app.playgroundRunDirectImage(ctx, turn, strings.TrimSpace(strings.TrimPrefix(userMessage.Content, "/image")), imageAttachments)
			return
		}
		if hasWorkspaceJob {
			app.runWorkspaceTurn(ctx, threadId, assistantIndex, request, imageAttachments)
			return
		}
		app.runChatResponse(ctx, owner, threadId, assistantIndex, request)
	}()
}

func (app *InferencePlaygroundApp) runChatResponse(ctx context.Context, owner apm.WalletOwner, threadId string, assistantIndex int, request InferenceChatRequest) {
	ctx = inferenceAuditSource(ctx, "playground")
	turn, _ := ctx.Value(playgroundTurnKey{}).(*playgroundTurn)
	if turn == nil {
		turn = &playgroundTurn{
			ThreadId:       threadId,
			AssistantIndex: assistantIndex,
			ChatModel:      request.Model,
			StartedAt:      time.Now().UnixMilli(),
		}
		ctx = context.WithValue(ctx, playgroundTurnKey{}, turn)
	}
	if err := app.playgroundPrepareImages(ctx, threadId); err != nil {
		app.playgroundFinishTurn(turn, err.Why)
		return
	}
	if err := app.playgroundPrepareAudio(ctx, threadId); err != nil {
		app.playgroundFinishTurn(turn, err.Why)
		return
	}
	app.mu.Lock()
	var history []playgroundChatMessage
	var latestCompaction *agentloop.AgentCompactionRecord
	vision := false
	nativeAudio := false
	inlineImages := false
	found := false
	if thread, ok := app.threadByIdLocked(threadId); ok && assistantIndex < len(thread.Messages) {
		model, _ := app.modelByName(request.Model)
		vision = slices.Contains(model.Capabilities, InferenceVision)
		nativeAudio = slices.Contains(model.Capabilities, InferenceAudio)
		inlineImages = !inferenceModelEndpointIsLocal(model)
		history, latestCompaction = playgroundThreadHistorySliceForRequest(*thread, assistantIndex)
		found = true
	}
	app.mu.Unlock()
	if found {
		request.Messages = app.playgroundImageRequestMessages(request.Messages, history, vision, inlineImages, nativeAudio)
		request.Messages = playgroundInsertCompactionMessages(request.Messages, latestCompaction)
		app.playgroundAddTranscriptHistory(&request, history)
	}
	startedAt := time.Now().UnixMilli()
	assistant, reasoning, usageSeen, lastRequestUsage, firstTokenAt, handoff, err := app.runChatResponseStreaming(ctx, owner,
		&request, threadId, assistantIndex, startedAt)
	if handoff {
		app.mu.Lock()
		app.applyChatUsage(threadId, usageSeen, lastRequestUsage)
		app.mu.Unlock()
		app.runWorkspaceTurn(ctx, threadId, assistantIndex, request, nil)
		return
	}
	if err != nil && ctx.Err() == nil {
		assistant = err.Why
	}

	if assistant == "" && !app.playgroundHasImage(threadId, assistantIndex) && !app.playgroundHasTranscript(threadId, assistantIndex) {
		assistant = "(no response)"
	}

	app.mu.Lock()
	app.unregisterChatCancel(threadId)
	finishedAt := time.Now().UnixMilli()
	if firstTokenAt == 0 {
		firstTokenAt = finishedAt
	}
	app.updateThreadAssistant(threadId, assistantIndex, assistant, reasoning, "", false, request.Model,
		startedAt, firstTokenAt, finishedAt, int64(usageSeen.CompletionTokens), max(0, finishedAt-firstTokenAt))
	app.setThreadLoading(threadId, false)
	app.applyChatUsage(threadId, usageSeen, lastRequestUsage)
	if thread, ok := app.threadByIdLocked(threadId); ok && assistantIndex >= 0 && assistantIndex < len(thread.Messages) {
		thread.Revision++
		app.hubBroadcastMessageFinishLocked(threadId, thread.Revision, assistantIndex, thread.Messages[assistantIndex])
		app.hubBroadcastThreadSummaryLocked(threadId)
	}
	app.flushThreadImmediateLocked(threadId)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
	if ctx.Err() == nil && err == nil {
		go app.playgroundMaybeTriggerBackgroundCompaction(threadId, request.Model)
	}
}

func (app *InferencePlaygroundApp) prepareChatToolsForThreadLocked(threadId string, request *InferenceChatRequest) {
	request.Tools = []InferenceChatTool{}
	model, ok := app.modelByName(request.Model)
	if ok && model.ChatSettings.DisableTools {
		return
	}
	tools := app.playgroundToolDefinitionsForThreadLocked(threadId)
	if len(tools) == 0 {
		return
	}
	request.Tools = tools
	request.ParallelToolCalls = util.OptValue(true)
}

func (app *InferencePlaygroundApp) newStreamingPublisher(threadId string, assistantIndex int, modelId string, startedAt int64) *playgroundStreamingPublisher {
	return &playgroundStreamingPublisher{
		app:            app,
		threadId:       threadId,
		assistantIndex: assistantIndex,
		modelId:        modelId,
		startedAt:      startedAt,
		quit:           make(chan struct{}),
		done:           make(chan struct{}),
	}
}

func (p *playgroundStreamingPublisher) publish(contentDelta string, reasoningDelta string, outputTokens int64) {
	p.mu.Lock()
	if contentDelta != "" {
		p.content.WriteString(contentDelta)
		p.pendingContent.WriteString(contentDelta)
		p.dirty = true
	}
	if reasoningDelta != "" {
		p.reasoning.WriteString(reasoningDelta)
		p.reasoningSegment.WriteString(reasoningDelta)
		p.pendingReasoning.WriteString(reasoningDelta)
		p.dirty = true
	}
	if outputTokens > p.outputTokens {
		p.outputTokens = outputTokens
		p.dirty = true
	}
	if p.firstTokenAt == 0 && (contentDelta != "" || reasoningDelta != "") {
		p.firstTokenAt = time.Now().UnixMilli()
	}
	p.mu.Unlock()
}

func (p *playgroundStreamingPublisher) snapshot() (string, string, int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.content.String(), p.reasoning.String(), p.firstTokenAt
}

func (p *playgroundStreamingPublisher) sealReasoning(modelId string, startedAt int64) {
	p.flush()
	p.mu.Lock()
	segment := strings.TrimLeft(p.reasoningSegment.String(), "\n")
	p.reasoningSegment.Reset()
	p.pendingReasoning.Reset()
	p.mu.Unlock()
	if strings.TrimSpace(segment) == "" {
		return
	}
	p.app.appendThreadAssistantPart(p.threadId, p.assistantIndex, playgroundChatMessagePart{
		Kind:   "thinking",
		Body:   segment,
		Status: "completed",
	}, modelId, startedAt)
}

func (p *playgroundStreamingPublisher) run() {
	defer close(p.done)
	ticker := time.NewTicker(playgroundStreamingPublishInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			p.flush()
		case <-p.quit:
			p.flush()
			return
		}
	}
}

func (p *playgroundStreamingPublisher) stop() {
	close(p.quit)
	<-p.done
}

func (p *playgroundStreamingPublisher) flush() {
	p.mu.Lock()
	if !p.dirty {
		p.mu.Unlock()
		return
	}
	content := p.content.String()
	reasoning := p.reasoning.String()
	reasoningSegment := p.reasoningSegment.String()
	deltaText := p.pendingContent.String()
	deltaReasoning := p.pendingReasoning.String()
	p.pendingContent.Reset()
	p.pendingReasoning.Reset()
	firstTokenAt := p.firstTokenAt
	outputTokens := p.outputTokens
	p.dirty = false
	p.mu.Unlock()

	p.app.mu.Lock()
	p.app.updateThreadAssistant(
		p.threadId,
		p.assistantIndex,
		content,
		reasoning,
		reasoningSegment,
		strings.TrimSpace(content) == "",
		p.modelId,
		p.startedAt,
		firstTokenAt,
		0,
		outputTokens,
		0,
	)
	if thread, ok := p.app.threadByIdLocked(p.threadId); ok && p.assistantIndex >= 0 && p.assistantIndex < len(thread.Messages) {
		parts := thread.Messages[p.assistantIndex].Parts
		if deltaReasoning != "" {
			rIdx := playgroundLastPartIndexByKind(parts, "thinking")
			if rIdx >= 0 {
				p.app.hubBroadcastReasoningDeltaLocked(p.threadId, p.assistantIndex, rIdx, outputTokens, deltaReasoning)
			}
		}
		if deltaText != "" {
			tIdx := playgroundLastPartIndexByKind(parts, "text")
			if tIdx >= 0 {
				p.app.hubBroadcastTextDeltaLocked(p.threadId, p.assistantIndex, tIdx, outputTokens, deltaText)
			}
		}
	}
	p.app.mu.Unlock()
}

func playgroundLastPartIndexByKind(parts []playgroundChatMessagePart, kind string) int {
	for i := len(parts) - 1; i >= 0; i-- {
		if parts[i].Kind == kind {
			return i
		}
	}
	return -1
}

func (app *InferencePlaygroundApp) runChatResponseStreaming(ctx context.Context, owner apm.WalletOwner, request *InferenceChatRequest, threadId string, assistantIndex int, startedAt int64) (string, string, InferenceChatUsage, InferenceChatUsage, int64, bool, *util.HttpError) {
	ctx = inferenceAuditSource(ctx, "playground")
	usageSeen := InferenceChatUsage{}
	lastRequestUsage := InferenceChatUsage{}
	firstTokenAt := int64(0)

	publisher := app.newStreamingPublisher(threadId, assistantIndex, request.Model, startedAt)
	go publisher.run()

	content, reasoning, handoff, result := app.runChatResponseStreamingInner(ctx, owner, request, threadId, assistantIndex, startedAt, publisher, &usageSeen, &lastRequestUsage, &firstTokenAt)

	publisher.sealReasoning(request.Model, startedAt)
	publisher.stop()

	return strings.TrimSpace(content), strings.TrimSpace(reasoning), usageSeen, lastRequestUsage, firstTokenAt, handoff, result
}

func (app *InferencePlaygroundApp) runChatResponseStreamingInner(
	ctx context.Context,
	owner apm.WalletOwner,
	request *InferenceChatRequest,
	threadId string,
	assistantIndex int,
	startedAt int64,
	publisher *playgroundStreamingPublisher,
	usageSeen *InferenceChatUsage,
	lastRequestUsage *InferenceChatUsage,
	firstTokenAt *int64,
) (string, string, bool, *util.HttpError) {
	var doomLoop agentloop.AgentDoomLoopTracker
	forceFinal := false
	compactor := playgroundTier1CompactorNew(app, owner, threadId, assistantIndex, startedAt, request.Model, int64(request.MaxCompletionTokens.GetOrDefault(0)))
	defer playgroundTier1CompactorClose(compactor)
	for iteration := 0; playgroundToolMaxIterations <= 0 || iteration < playgroundToolMaxIterations; iteration++ {
		if ctx.Err() != nil {
			content, reasoning, _ := publisher.snapshot()
			return content, reasoning, false, nil
		}
		if playgroundToolMaxIterations > 0 && iteration == playgroundToolMaxIterations-1 {
			request.Messages = append(
				request.Messages,
				InferenceChatMessage{
					Role:    "system",
					Content: inferenceChatTextContent("This is the last iteration of this turn. You MUST provide a final answer now and must not call any tools."),
				},
			)
			request.ToolChoice = "none"
			forceFinal = true
		} else if forceFinal {
			request.ToolChoice = "none"
		}
		app.playgroundPruneToolHistory(request)
		playgroundTier1CompactorBeforeStream(ctx, compactor, request, usageSeen, lastRequestUsage)
		chunks, err := InferenceChatStreaming(ctx, owner, app.tokenUsername(), *request)
		if err != nil {
			if playgroundTier1CompactorOnOverflow(ctx, compactor, request, usageSeen, lastRequestUsage, err.Why) {
				continue
			}
			content, reasoning, _ := publisher.snapshot()
			return content, reasoning, false, err
		}
		compactor.retriedOverflow = false

		toolCallsByIndex := map[int]*playgroundStreamingToolCall{}
		toolCallOrder := []int{}
		streamUsage := InferenceChatUsage{}
		var iterContent strings.Builder
		var iterReasoning strings.Builder
		for chunk := range chunks {
			if chunk.Usage.TotalTokens > 0 || chunk.Usage.PromptTokens > 0 || chunk.Usage.CompletionTokens > 0 {
				streamUsage = chunk.Usage
				*lastRequestUsage = streamUsage
				app.broadcastLiveUsage(threadId, inferenceChatUsageAdd(*usageSeen, streamUsage), streamUsage)
			}
			if len(chunk.Choices) == 0 {
				continue
			}
			choice := chunk.Choices[0]
			contentDelta := choice.Delta.Content
			reasoningDelta := choice.Delta.Reasoning
			for _, toolCallDelta := range choice.Delta.ToolCalls {
				call := toolCallsByIndex[toolCallDelta.Index]
				if call == nil {
					call = &playgroundStreamingToolCall{}
					toolCallsByIndex[toolCallDelta.Index] = call
					toolCallOrder = append(toolCallOrder, toolCallDelta.Index)
				}
				if toolCallDelta.Id != "" {
					call.Id = toolCallDelta.Id
				}
				if toolCallDelta.Type != "" {
					call.Type = toolCallDelta.Type
				}
				if toolCallDelta.Function != nil {
					if toolCallDelta.Function.Name != "" {
						call.Name = toolCallDelta.Function.Name
					}
					if toolCallDelta.Function.Arguments != "" {
						call.Arguments.WriteString(toolCallDelta.Function.Arguments)
					}
				}
			}
			if contentDelta == "" && reasoningDelta == "" {
				continue
			}
			if contentDelta != "" {
				iterContent.WriteString(contentDelta)
			}
			if reasoningDelta != "" {
				iterReasoning.WriteString(reasoningDelta)
			}
			usageForUi := inferenceChatUsageAdd(*usageSeen, *lastRequestUsage)
			publisher.publish(contentDelta, reasoningDelta, int64(usageForUi.CompletionTokens))
		}
		*usageSeen = inferenceChatUsageAdd(*usageSeen, streamUsage)
		playgroundTier1CompactorOnUsage(compactor, len(request.Messages), streamUsage)
		_, _, publisherFirstTokenAt := publisher.snapshot()
		*firstTokenAt = publisherFirstTokenAt

		if len(toolCallOrder) == 0 || forceFinal {
			content, reasoning, _ := publisher.snapshot()
			return content, reasoning, false, nil
		}

		if ctx.Err() != nil {
			content, reasoning, _ := publisher.snapshot()
			return content, reasoning, false, nil
		}

		toolCalls := playgroundStreamingToolCalls(toolCallsByIndex, toolCallOrder)
		request.Messages = append(request.Messages, InferenceChatMessage{
			Role:      "assistant",
			Content:   inferenceChatTextContent(iterContent.String()),
			Reasoning: inferenceChatTextContent(iterReasoning.String()),
			ToolCalls: toolCalls,
		})

		publisher.sealReasoning(request.Model, startedAt)

		sigParts := make([]string, len(toolCalls))
		for i, call := range toolCalls {
			sigParts[i] = agentloop.AgentToolCallSignature(call.Function.Name, call.Function.Arguments)
		}
		streak := doomLoop.RecordSignature(strings.Join(sigParts, "\n"))
		if streak >= agentloop.AgentDoomLoopThreshold {
			for _, call := range toolCalls {
				errMsg := fmt.Sprintf("Doom-loop protection: repeated identical call to %q %d times in a row. Stop repeating the same call, try a different approach, or explain what is blocking you.", call.Function.Name, streak)
				result := playgroundToolResult{
					Message: playgroundToolError(call.Id, errMsg),
					Error:   errMsg,
				}
				app.appendThreadAssistantPart(threadId, assistantIndex, playgroundToolChatPart(call, playgroundToolStatus(result), playgroundToolPartBody(call, result)), request.Model, startedAt)
				request.Messages = append(request.Messages, result.Message)
			}
			if streak > agentloop.AgentDoomLoopThreshold {
				request.Messages = append(request.Messages, InferenceChatMessage{
					Role:    "system",
					Content: inferenceChatTextContent("Doom-loop protection: repeated identical tool call detected again. Provide a final answer now explaining what happened and do not call any tools."),
				})
				request.ToolChoice = "none"
				forceFinal = true
			}
			continue
		}

		if app.playgroundRunToolCalls(ctx, request, threadId, assistantIndex, startedAt, toolCalls) {
			content, reasoning, _ := publisher.snapshot()
			return content, reasoning, true, nil
		}
	}

	content, reasoning, _ := publisher.snapshot()
	if strings.TrimSpace(content) == "" {
		publisher.publish("Tool call limit reached before a final answer was produced.", "", 0)
		content, reasoning, _ = publisher.snapshot()
	}
	return content, reasoning, false, nil
}

func playgroundStreamingToolCalls(callsByIndex map[int]*playgroundStreamingToolCall, order []int) []InferenceChatToolCall {
	result := make([]InferenceChatToolCall, 0, len(order))
	for _, index := range order {
		call := callsByIndex[index]
		if call == nil {
			continue
		}
		callType := call.Type
		if callType == "" {
			callType = "function"
		}
		result = append(result, InferenceChatToolCall{Id: call.Id, Type: callType, Function: InferenceChatToolCallFunction{Name: call.Name, Arguments: call.Arguments.String()}})
	}
	return result
}

func playgroundToolStatus(result playgroundToolResult) string {
	if result.Error != "" {
		return "error"
	}
	return "completed"
}

func playgroundSkillInvocationPart(loaded agentloop.AgentSkillLoaded) playgroundChatMessagePart {
	args := playgroundToolJSON(map[string]any{"name": loaded.Name})
	return playgroundChatMessagePart{
		Kind:     "tool",
		Summary:  agentloop.AgentToolNameSkill,
		Text:     args,
		ToolName: agentloop.AgentToolNameSkill,
		Body:     "Arguments:\n" + args + "\n\nResult:\n" + agentloop.AgentFormatSkillLoadedOutput(loaded),
		Status:   "completed",
	}
}

func playgroundToolChatPart(call InferenceChatToolCall, status string, body string) playgroundChatMessagePart {
	name := strings.TrimSpace(call.Function.Name)
	return playgroundChatMessagePart{
		Kind:     "tool",
		Summary:  name,
		Text:     call.Function.Arguments,
		Body:     body,
		ToolName: name,
		Status:   status,
	}
}

func playgroundToolPartBody(call InferenceChatToolCall, result playgroundToolResult) string {
	var builder strings.Builder
	arguments := strings.TrimSpace(call.Function.Arguments)
	if arguments != "" {
		builder.WriteString("Arguments:\n")
		builder.WriteString(arguments)
	}
	if result.Output != "" {
		if builder.Len() > 0 {
			builder.WriteString("\n\n")
		}
		builder.WriteString("Result:\n")
		builder.WriteString(result.Output)
	}
	if result.Error != "" {
		if builder.Len() > 0 {
			builder.WriteString("\n\n")
		}
		builder.WriteString("Error:\n")
		builder.WriteString(result.Error)
	}
	return builder.String()
}

func (app *InferencePlaygroundApp) appendThreadAssistantPart(threadId string, assistantIndex int, part playgroundChatMessagePart, modelName string, startedAt int64) {
	app.mu.Lock()
	defer app.mu.Unlock()
	now := time.Now().UnixMilli()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIndex]
	prevParts := msg.Parts
	updatedParts, partIdx, replaced := playgroundUpsertToolPartWithIndex(prevParts, part)
	prevText := ""
	if replaced && partIdx >= 0 && partIdx < len(prevParts) {
		prevText = prevParts[partIdx].Text
	}
	msg.Parts = updatedParts
	msg.ModelName = modelName
	msg.StartedAt = startedAt
	if msg.FirstTokenAt == 0 {
		msg.FirstTokenAt = now
	}
	thread.UpdatedAt = now
	thread.Dirty = true
	if part.Kind == "text" && replaced && part.Status == "running" && prevText != "" && strings.HasPrefix(part.Text, prevText) {
		if len(part.Text) > len(prevText) {
			app.hubBroadcastTextDeltaLocked(threadId, assistantIndex, partIdx, msg.OutputTokens, part.Text[len(prevText):])
		}
		return
	}
	app.hubBroadcastMessagePartLocked(threadId, assistantIndex, partIdx, replaced, part)
}

func playgroundUpsertToolPartWithIndex(parts []playgroundChatMessagePart, part playgroundChatMessagePart) ([]playgroundChatMessagePart, int, bool) {
	if part.Kind == "transcript" {
		for i, existing := range parts {
			if existing.Kind == "transcript" && existing.TranscriptPath == part.TranscriptPath {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated, i, true
			}
		}
	}
	if part.Kind == "text" {
		for i := len(parts) - 1; i >= 0; i-- {
			if parts[i].Kind == "text" && parts[i].Status == "running" {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated, i, true
			}
		}
		return append(parts, part), len(parts), false
	}
	if part.Kind == "thinking" {
		for i := len(parts) - 1; i >= 0; i-- {
			if parts[i].Kind == "thinking" && parts[i].Status == "running" {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated, i, true
			}
		}
		if part.Status != "running" {
			for i := range parts {
				if parts[i].Kind == "thinking" && parts[i].Body == part.Body {
					updated := slices.Clone(parts)
					updated[i] = part
					return updated, i, true
				}
			}
		}
		updated := make([]playgroundChatMessagePart, 0, len(parts)+1)
		inserted := false
		insertIdx := len(parts)
		for i := range parts {
			if !inserted && parts[i].Kind == "text" && parts[i].Status == "running" {
				insertIdx = len(updated)
				updated = append(updated, part)
				inserted = true
			}
			updated = append(updated, parts[i])
		}
		if !inserted {
			insertIdx = len(updated)
			updated = append(updated, part)
		}
		return updated, insertIdx, false
	}
	if part.Kind == "tool" && part.Status != "running" {
		for i := len(parts) - 1; i >= 0; i-- {
			existing := parts[i]
			if existing.Kind == "tool" && existing.Status == "running" && existing.ToolName == part.ToolName && existing.Text == part.Text {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated, i, true
			}
		}
	}
	return append(parts, part), len(parts), false
}

func (app *InferencePlaygroundApp) setThreadLoading(threadId string, loading bool) {
	if strings.TrimSpace(threadId) == "" {
		return
	}
	changed := false
	if loading {
		if !slices.Contains(app.LoadingThreadIds, threadId) {
			app.LoadingThreadIds = append(app.LoadingThreadIds, threadId)
			changed = true
		}
	} else {
		before := len(app.LoadingThreadIds)
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool {
			return id == threadId
		})
		changed = len(app.LoadingThreadIds) != before
	}
	if changed {
		app.hubBroadcastThreadLoadingLocked(threadId, loading)
	}
}

func (app *InferencePlaygroundApp) threadLoading(threadId string) bool {
	return strings.TrimSpace(threadId) != "" && slices.Contains(app.LoadingThreadIds, threadId)
}

func (app *InferencePlaygroundApp) stopChat(threadId string) {
	threadId = strings.TrimSpace(threadId)
	if threadId == "" {
		return
	}
	if app.agentMuxClients != nil {
		if client, ok := app.agentMuxClients[threadId]; ok {
			_ = client.send(agentloop.AgentMuxMessage{
				Op:       agentloop.AgentMuxOpStopTurn,
				ThreadId: threadId,
			})
		}
	}
	if cancel, ok := app.chatCancels[threadId]; ok {
		cancel()
	}
}

func (app *InferencePlaygroundApp) startChatContext(threadId string) context.Context {
	ctx, cancel := context.WithCancel(app.hubCtx)
	app.registerChatCancel(threadId, cancel)
	return ctx
}

func (app *InferencePlaygroundApp) registerChatCancel(threadId string, cancel context.CancelFunc) {
	if threadId == "" {
		cancel()
		return
	}
	app.chatCancels[threadId] = cancel
}

func (app *InferencePlaygroundApp) unregisterChatCancel(threadId string) {
	if threadId == "" {
		return
	}
	delete(app.chatCancels, threadId)
}

func (app *InferencePlaygroundApp) updateAgentThreadAssistant(
	threadId string,
	assistantIndex int,
	content string,
	reasoning string,
	reasoningSegment string,
	modelName string,
	startedAt int64,
	firstTokenAt int64,
	finishedAt int64,
	outputTokens int64,
	generationMs int64,
) {
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIndex]
	prevReasoningSeg := ""
	for i := len(msg.Parts) - 1; i >= 0; i-- {
		if msg.Parts[i].Kind == "thinking" && msg.Parts[i].Status == "running" {
			prevReasoningSeg = msg.Parts[i].Body
			break
		}
	}

	playgroundApplyAgentAssistantFields(msg, content, reasoning, modelName, startedAt, firstTokenAt, finishedAt, outputTokens, generationMs)
	msg.Parts = playgroundApplyRunningReasoning(msg.Parts, reasoningSegment)
	if finishedAt > 0 && strings.TrimSpace(content) != "" && !playgroundHasTextPart(msg.Parts) {
		msg.Parts = append(msg.Parts, playgroundChatMessagePart{Kind: "text", Text: content, Status: "completed"})
	}
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true

	if finishedAt == 0 {
		trimmedSeg := strings.TrimLeft(reasoningSegment, "\n")
		if strings.TrimSpace(trimmedSeg) != "" {
			rIdx := playgroundLastPartIndexByKind(msg.Parts, "thinking")
			if rIdx >= 0 {
				if prevReasoningSeg != "" && strings.HasPrefix(trimmedSeg, prevReasoningSeg) && len(trimmedSeg) > len(prevReasoningSeg) {
					app.hubBroadcastReasoningDeltaLocked(threadId, assistantIndex, rIdx, outputTokens, trimmedSeg[len(prevReasoningSeg):])
				} else if trimmedSeg != prevReasoningSeg {
					app.hubBroadcastMessagePartLocked(threadId, assistantIndex, rIdx, prevReasoningSeg != "", msg.Parts[rIdx])
				}
			}
		}
	}
}

func playgroundHasTextPart(parts []playgroundChatMessagePart) bool {
	for _, part := range parts {
		if part.Kind == "text" {
			return true
		}
	}
	return false
}

func playgroundApplyRunningReasoning(parts []playgroundChatMessagePart, segment string) []playgroundChatMessagePart {
	segment = strings.TrimLeft(segment, "\n")
	if strings.TrimSpace(segment) == "" {
		result := make([]playgroundChatMessagePart, 0, len(parts))
		for _, part := range parts {
			if part.Kind == "thinking" && part.Status == "running" {
				continue
			}
			result = append(result, part)
		}
		return result
	}
	updated, _, _ := playgroundUpsertToolPartWithIndex(parts, playgroundChatMessagePart{
		Kind:   "thinking",
		Body:   segment,
		Status: "running",
	})
	return updated
}

func playgroundApplyAgentAssistantFields(msg *playgroundChatMessage, content string, reasoning string, modelName string, startedAt int64, firstTokenAt int64, finishedAt int64, outputTokens int64, generationMs int64) {
	msg.Content = content
	msg.Reasoning = reasoning
	msg.ModelName = modelName
	msg.StartedAt = startedAt
	msg.FirstTokenAt = firstTokenAt
	msg.FinishedAt = finishedAt
	msg.OutputTokens = outputTokens
	msg.GenerationMs = generationMs
}

func (app *InferencePlaygroundApp) updateThreadAssistant(threadId string, assistantIndex int, content string, reasoning string, reasoningSegment string, reasoningOpen bool, modelName string, startedAt int64, firstTokenAt int64, finishedAt int64, outputTokens int64, generationMs int64) {
	parts := playgroundChatMessageParts(content, "")
	segment := strings.TrimLeft(reasoningSegment, "\n")
	hasSegment := strings.TrimSpace(segment) != ""
	if hasSegment {
		status := "completed"
		if reasoningOpen {
			status = "running"
		}
		parts = append([]playgroundChatMessagePart{{Kind: "thinking", Body: segment, Status: status}}, parts...)
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIndex]
	msg.Parts = playgroundAssistantParts(msg.Parts, parts, hasSegment)
	msg.Content = content
	msg.Reasoning = reasoning
	msg.ModelName = modelName
	msg.StartedAt = startedAt
	msg.FirstTokenAt = firstTokenAt
	msg.FinishedAt = finishedAt
	msg.OutputTokens = outputTokens
	msg.GenerationMs = generationMs
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
}

func playgroundAssistantParts(existing []playgroundChatMessagePart, parts []playgroundChatMessagePart, replaceThinking bool) []playgroundChatMessagePart {
	base := playgroundPersistentParts(existing)
	if replaceThinking && len(base) > 0 && base[len(base)-1].Kind == "thinking" {
		base = base[:len(base)-1]
	}
	return append(base, parts...)
}

func playgroundPersistentParts(parts []playgroundChatMessagePart) []playgroundChatMessagePart {
	result := make([]playgroundChatMessagePart, 0)
	for _, part := range parts {
		if part.Kind == "text" {
			continue
		}
		if part.Kind == "thinking" && part.Status == "running" {
			continue
		}
		if part.Kind == "image" && part.ImagePath != "" {
			part.Url = ""
		}
		if part.Kind == "transcript" {
			part.Url = ""
			part.TranscriptUrl = ""
		}
		result = append(result, part)
	}
	return result
}

func playgroundPromptWithTextAttachments(prompt string, attachments []playgroundChatAttachment) string {
	var builder strings.Builder
	builder.WriteString(prompt)
	for _, attachment := range attachments {
		if attachment.Kind != "text" {
			continue
		}
		if builder.Len() > 0 && !strings.HasSuffix(builder.String(), "\n") {
			builder.WriteString("\n")
		}
		builder.WriteString("<attachment name=\"")
		builder.WriteString(html.EscapeString(attachment.FileName))
		builder.WriteString("\">\n")
		builder.WriteString(attachment.Text)
		if !strings.HasSuffix(attachment.Text, "\n") {
			builder.WriteString("\n")
		}
		builder.WriteString("</attachment>")
	}
	return builder.String()
}

func playgroundAttachmentMessages(attachments []playgroundChatAttachment, generatedAt int64) []playgroundChatMessage {
	messages := []playgroundChatMessage{}
	for _, attachment := range attachments {
		if attachment.Kind != "image" && attachment.Kind != "video" && attachment.Kind != "audio" {
			continue
		}
		part := playgroundChatMessagePart{Kind: attachment.Kind, FileName: attachment.FileName, Url: attachment.Url}
		if attachment.Kind == "image" {
			part.ImageId = attachment.AttachmentId
		}
		if attachment.Kind == "audio" {
			part.FileId = attachment.AttachmentId
		}
		messages = append(messages, playgroundChatMessage{Role: "user", Content: attachment.Url, Parts: []playgroundChatMessagePart{part}, GeneratedAt: generatedAt})
	}
	return messages
}

func playgroundChatMessageParts(content string, reasoning string) []playgroundChatMessagePart {
	parts := []playgroundChatMessagePart{}
	if reasoning != "" {
		parts = append(parts, playgroundChatMessagePart{
			Kind: "thinking",
			Body: strings.TrimLeft(reasoning, "\n"),
		})
	}
	if attachmentPart, ok := playgroundAttachmentPartFromUrl(content); ok {
		parts = append(parts, attachmentPart)
		return parts
	}
	parts = appendPlaygroundContentParts(parts, content)
	return parts
}

func appendPlaygroundContentParts(parts []playgroundChatMessagePart, content string) []playgroundChatMessagePart {
	for {
		start := strings.Index(content, "<attachment name=\"")
		if start < 0 {
			return appendPlaygroundTextPart(parts, content)
		}
		parts = appendPlaygroundTextPart(parts, content[:start])
		nameStart := start + len("<attachment name=\"")
		nameEnd := strings.Index(content[nameStart:], "\">")
		if nameEnd < 0 {
			return appendPlaygroundTextPart(parts, content[start:])
		}
		nameEnd += nameStart
		bodyStart := nameEnd + len("\">\n")
		endTag := "\n</attachment>"
		bodyEnd := strings.Index(content[bodyStart:], endTag)
		if bodyEnd < 0 {
			return appendPlaygroundTextPart(parts, content[start:])
		}
		bodyEnd += bodyStart
		parts = append(parts, playgroundChatMessagePart{Kind: "attachment", Text: content[bodyStart:bodyEnd], FileName: html.UnescapeString(content[nameStart:nameEnd])})
		content = content[bodyEnd+len(endTag):]
	}
}

func playgroundAttachmentPartFromUrl(raw string) (playgroundChatMessagePart, bool) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme != "https" || parsed.Path != "/api/inference/attachments/download" {
		return playgroundChatMessagePart{}, false
	}
	id := parsed.Query().Get("id")
	if id == "" {
		return playgroundChatMessagePart{Kind: "attachment", FileName: "Unknown", Url: raw}, true
	}
	fileName := id
	if attachment, ok := attachmentLookup(id); ok && strings.TrimSpace(attachment.Filename) != "" {
		fileName = attachment.Filename
	}
	kind := playgroundAttachmentKindFromName(id)
	if kind == "" {
		kind = "attachment"
	}
	return playgroundChatMessagePart{Kind: kind, FileName: fileName, Url: raw}, true
}

func playgroundAttachmentKindFromName(name string) string {
	switch kind := strings.Split(mime.TypeByExtension(filepath.Ext(name)), "/")[0]; kind {
	case "image", "video", "audio":
		return kind
	default:
		return ""
	}
}

func appendPlaygroundTextPart(parts []playgroundChatMessagePart, text string) []playgroundChatMessagePart {
	if text == "" {
		return parts
	}
	return append(parts, playgroundChatMessagePart{Kind: "text", Text: text})
}

func inferenceChatUsageAdd(a InferenceChatUsage, b InferenceChatUsage) InferenceChatUsage {
	a.PromptTokens += b.PromptTokens
	a.CompletionTokens += b.CompletionTokens
	a.TotalTokens += b.TotalTokens
	if b.PromptTokensDetails.Present {
		if !a.PromptTokensDetails.Present {
			a.PromptTokensDetails = b.PromptTokensDetails
		} else {
			a.PromptTokensDetails.Value.CachedTokens += b.PromptTokensDetails.Value.CachedTokens
		}
	}
	return a
}

func (app *InferencePlaygroundApp) broadcastLiveUsage(threadId string, turnUsage InferenceChatUsage, lastRequestUsage InferenceChatUsage) {
	delta := playgroundTokenUsageFromChatUsage(turnUsage)
	lastQuery := playgroundTokenUsageFromChatUsage(lastRequestUsage)
	app.mu.Lock()
	if thread, ok := app.threadByIdLocked(threadId); ok {
		session := InferencePlaygroundTokenUsage{
			Input:       thread.Usage.Input + delta.Input,
			CachedInput: thread.Usage.CachedInput + delta.CachedInput,
			Output:      thread.Usage.Output + delta.Output,
			Reported:    thread.Usage.Reported + delta.Reported,
		}
		if lastQuery.Input > 0 || lastQuery.CachedInput > 0 || lastQuery.Output > 0 || lastQuery.Reported > 0 {
			thread.LastQuery = lastQuery
		}
		app.hubBroadcastUsageLocked(threadId, session, thread.LastQuery)
	}
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) applyChatUsage(threadId string, usage InferenceChatUsage, lastRequestUsage InferenceChatUsage) {
	turnUsage := playgroundTokenUsageFromChatUsage(usage)
	lastQuery := playgroundTokenUsageFromChatUsage(lastRequestUsage)
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return
	}
	thread.Usage.Input += turnUsage.Input
	thread.Usage.CachedInput += turnUsage.CachedInput
	thread.Usage.Output += turnUsage.Output
	thread.Usage.Reported += turnUsage.Reported
	if lastQuery.Input > 0 || lastQuery.CachedInput > 0 || lastQuery.Output > 0 || lastQuery.Reported > 0 {
		thread.LastQuery = lastQuery
	}
	thread.Dirty = true
	app.hubBroadcastUsageLocked(threadId, thread.Usage, thread.LastQuery)
}

func playgroundTokenUsageFromChatUsage(usage InferenceChatUsage) InferencePlaygroundTokenUsage {
	cachedInputTokens := int64(0)
	if usage.PromptTokensDetails.Present {
		cachedInputTokens = int64(usage.PromptTokensDetails.Value.CachedTokens)
	}
	if cachedInputTokens < 0 {
		cachedInputTokens = 0
	}
	if cachedInputTokens > int64(usage.PromptTokens) {
		cachedInputTokens = int64(usage.PromptTokens)
	}
	inputTokens := int64(usage.PromptTokens) - cachedInputTokens
	outputTokens := int64(usage.CompletionTokens)
	reportedTokens := int64(usage.TotalTokens)
	if reportedTokens == 0 {
		reportedTokens = inputTokens + cachedInputTokens + outputTokens
	}
	return InferencePlaygroundTokenUsage{
		Input:       inputTokens,
		CachedInput: cachedInputTokens,
		Output:      outputTokens,
		Reported:    reportedTokens,
	}
}

func playgroundInferenceContent(msg playgroundChatMessage) InferenceChatMessageContent {
	if len(msg.Parts) == 1 {
		part := msg.Parts[0]
		if part.Kind == "image" || part.Kind == "video" || part.Kind == "audio" {
			return playgroundInferenceAttachmentContent(part.Kind, part.Url)
		}
	}
	if attachmentPart, ok := playgroundAttachmentPartFromUrl(msg.Content); ok && (attachmentPart.Kind == "image" || attachmentPart.Kind == "video" || attachmentPart.Kind == "audio") {
		return playgroundInferenceAttachmentContent(attachmentPart.Kind, attachmentPart.Url)
	}
	if msg.Role == "assistant" {
		if records := playgroundToolHistorySourceRecords(msg.Parts); len(records) > 0 {
			return inferenceChatTextContent(msg.Content + "\n\nPrevious web sources (records only; page content is omitted):\n" + playgroundToolJSON(records))
		}
	}
	return inferenceChatTextContent(msg.Content)
}

func playgroundInferenceAttachmentContent(kind string, rawUrl string) InferenceChatMessageContent {
	part := InferenceChatContentPart{Type: kind + "_url"}
	switch kind {
	case "image":
		part.ImageUrl = &InferenceChatUrl{Url: rawUrl}
	case "video":
		part.VideoUrl = &InferenceChatUrl{Url: rawUrl}
	case "audio":
		part.AudioUrl = &InferenceChatUrl{Url: rawUrl}
	}
	return InferenceChatMessageContent{Parts: []InferenceChatContentPart{part}}
}

func (app *InferencePlaygroundApp) tokenUsername() string {
	return app.Owner.CreatedBy
}

func (app *InferencePlaygroundApp) walletOwner() apm.WalletOwner {
	if app.Owner.Project.Present {
		return apm.WalletOwnerProject(app.Owner.Project.Value)
	}
	return apm.WalletOwnerUser(app.Owner.CreatedBy)
}
