package inference

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"mime"
	"net/url"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
	apm "ucloud.dk/shared/pkg/accounting"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/ucx"
	"ucloud.dk/shared/pkg/util"
)

// Inference playground
// =====================================================================================================================
// This file implements the stateful inference playground application. It connects UCX lifecycle events to model
// selection, thread history, attachment handling, inference requests, streaming output, cancellation, and usage
// presentation. The filesystem storage implementation is in `playground_threads_fs.go`.
//
// `InferencePlayground` creates the application. UCX then calls `OnInit`, `OnMessage`, and `UserInterface` as the
// lifecycle entry points. A chat event records the user message, starts generation, publishes streamed assistant
// updates, applies final usage, and marks the owning thread for a later filesystem flush.
//
// The application owns all mutable session state. UCX event callbacks already hold `InferencePlaygroundApp.mu`.
// Background generation, streaming publisher, and flush goroutines acquire that mutex before they read or change the
// application. Each `playgroundStreamingPublisher` owns a separate mutex for token buffers so network input does not
// hold the application mutex while it appends deltas.

// State and types
// ---------------------------------------------------------------------------------------------------------------------
// These declarations define the defaults, UCX model, thread records, attachment RPC values, and streaming buffers.
// `InferencePlaygroundApp` owns session state and thread state. `InferencePlaygroundAppChat` holds the active view and
// generation settings. Thread IDs connect loading state, cancellation functions, streamed output, and persisted
// messages even when the user changes the active thread.
//
// `playgroundStreamingPublisher` collects content, reasoning, token counts, and first-token time under its own mutex.
// Its run loop publishes a coalesced snapshot to the application instead of publishing each provider token directly.

const (
	playgroundModeChat           = "Chat"
	playgroundGlobalSystemPrompt = "You are a helpful assistant."
)

const playgroundStreamingPublishInterval = 50 * time.Millisecond

type InferencePlaygroundApp struct {
	mu             sync.Mutex   `ucx:"-"`
	session        *ucx.Session `ucx:"-"`
	flusherStarted bool         `ucx:"-"`

	internetPermissionPending   map[string]chan struct{} `ucx:"-"`
	internetPermissionPendingMu sync.Mutex               `ucx:"-"`

	workspaceProposalPending   map[string]chan agentloop.AgentApprovalDecision `ucx:"-"`
	workspaceProposalPendingMu sync.Mutex                                      `ucx:"-"`

	agentMuxClients    map[string]*playgroundAgentMuxClient    `ucx:"-"`
	pendingCompactions map[string]*playgroundPendingCompaction `ucx:"-"`

	threadInternetAccessMu   sync.Mutex        `ucx:"-"`
	threadInternetAccessById map[string]string `ucx:"-"`

	Owner     orcapi.ResourceOwner `ucx:"-"`
	SessionId string               `ucx:"-"`

	Route           string
	Developer       bool
	DevelopmentMode bool

	Models               []InferenceModel
	Threads              []playgroundChatThread
	Workbenches          []playgroundWorkbench
	LoadingThreadIds     []string
	DeletedThreadIds     []string `ucx:"-"`
	DeletedThreadPaths   []string `ucx:"-"`
	CurrentThreadId      string
	ImageGenerationModel string
	ImageEditModel       string
	TranscriptionModel   string

	Chat        InferencePlaygroundAppChat
	chatCancels map[string]context.CancelFunc `ucx:"-"`
}

type InferencePlaygroundAppChat struct {
	Loading                bool
	Usage                  InferencePlaygroundTokenUsageState
	AppliedDefaultsModelId string `ucx:"-"`

	ModelId             string
	SystemPrompt        string
	Prompt              string
	ImageReference      string
	AudioReference      string
	Streaming           bool
	Temperature         float64
	TopP                float64
	PresencePenalty     float64
	FrequencyPenalty    float64
	ReasoningEffort     string
	MaxCompletionTokens int64
	Logprobs            bool
	TopLogprobs         int64
	Messages            []playgroundChatMessage

	InternetPermission playgroundInternetPermission
	Workspace          playgroundWorkspaceStatus
	WorkbenchId        string
	MachineOptions     []agentloop.AgentMachineOption `ucx:"-"`
	PendingApproval    agentloop.AgentPendingApproval
	ProviderId         string

	StreamingMessages []playgroundChatMessage
	StreamingThreadId string

	Compactions      []agentloop.AgentCompactionRecord
	Compacting       bool
	CompactionStatus string

	Curl string
}

type playgroundInternetPermission struct {
	Active   bool
	URL      string
	ThreadId string
	Reason   string
}

type InferencePlaygroundTokenUsageState struct {
	Session   InferencePlaygroundTokenUsage
	LastQuery InferencePlaygroundTokenUsage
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
	Revision                int64 `ucx:"-"`
	Usage                   InferencePlaygroundTokenUsage
	LastQuery               InferencePlaygroundTokenUsage `ucx:"-"`
	Messages                []playgroundChatMessage       `ucx:"-"`
	InternetAccess          string                        `ucx:"-"`
	Workspace               *agentloop.AgentWorkspaceRef  `ucx:"-"`
	WorkspaceJobId          string
	WorkspaceFolder         string `ucx:"-"`
	WorkbenchId             string
	MachineOptions          []agentloop.AgentMachineOption `ucx:"-"`
	RunState                string
	PendingApproval         *agentloop.AgentPendingApproval   `ucx:"-"`
	Compactions             []agentloop.AgentCompactionRecord `ucx:"-"`
	CompactionTestRemaining int                               `ucx:"-"`
	Dirty                   bool                              `ucx:"-"`
	Deleted                 bool                              `ucx:"-"`
	StoragePath             string                            `ucx:"-"`
}

type playgroundAttachmentCreateRequest struct {
	Filename string
}

type playgroundAttachmentCreateResponse struct {
	Id string
}

type playgroundAttachmentAppendRequest struct {
	Id   string
	Data []byte
}

type playgroundAttachmentDeleteRequest struct {
	Id string
}

type playgroundAttachmentConvertRequest struct {
	Id string
}

type playgroundAttachmentConvertResponse struct {
	Id string
}

var playgroundAttachmentCreateRpc = ucx.Rpc[playgroundAttachmentCreateRequest, playgroundAttachmentCreateResponse]{CallName: "inferenceAttachmentCreate"}
var playgroundAttachmentAppendRpc = ucx.Rpc[playgroundAttachmentAppendRequest, util.Empty]{CallName: "inferenceAttachmentAppend"}
var playgroundAttachmentDeleteRpc = ucx.Rpc[playgroundAttachmentDeleteRequest, util.Empty]{CallName: "inferenceAttachmentDelete"}
var playgroundAttachmentConvertRpc = ucx.Rpc[playgroundAttachmentConvertRequest, playgroundAttachmentConvertResponse]{CallName: "inferenceAttachmentConvertToMarkdown"}

type playgroundStreamingToolCall struct {
	Id        string
	Type      string
	Name      string
	Arguments strings.Builder
}

type playgroundStreamingPublisher struct {
	app            *InferencePlaygroundApp
	threadId       string
	assistantIndex int
	modelId        string
	startedAt      int64

	// mu guards the output buffers
	mu               sync.Mutex
	content          strings.Builder
	reasoning        strings.Builder
	reasoningSegment strings.Builder
	outputTokens     int64
	firstTokenAt     int64
	dirty            bool

	quit chan struct{}
	done chan struct{}
}

// UCX lifecycle and application shell
// ---------------------------------------------------------------------------------------------------------------------
// `InferencePlayground` rejects disabled inference or an owner without a user, then creates the initial chat settings.
// `OnInit` loads models and threads, registers attachment RPC handlers, selects the first text model, applies its
// defaults, starts the periodic thread flusher, and builds the first request preview.
//
// `OnMessage` routes UI events for thread changes, composer submission, cancellation, and regeneration. It also reacts
// to model input. Model changes apply new defaults, while route and developer changes keep the active thread and cURL
// preview in sync. `registerAttachmentRpcs` connects upload, delete, and Markdown conversion operations to the session.
//
// `UserInterface` supplies the small UCX shell that binds the route, current thread query parameter, and model query
// parameter. Other playground files build the visible page. The application state in this file supplies the model for
// that page and handles all changes sent back through those bindings.
//
// The shell itself stays hidden because UCX uses these nodes for routing and model synchronization, not direct display.
// A model query parameter becomes read-only when present so shared links keep their requested model during initialization.

func InferencePlayground(owner orcapi.ResourceOwner, sessionId string) *InferencePlaygroundApp {
	if !shared.ServiceConfig.Compute.Inference.Enabled {
		return nil
	}

	if owner.CreatedBy == "" {
		return nil
	}

	return &InferencePlaygroundApp{
		Owner:                     owner,
		SessionId:                 sessionId,
		Developer:                 false,
		DevelopmentMode:           util.DevelopmentModeEnabled(),
		chatCancels:               map[string]context.CancelFunc{},
		threadInternetAccessById:  map[string]string{},
		internetPermissionPending: map[string]chan struct{}{},
		workspaceProposalPending:  map[string]chan agentloop.AgentApprovalDecision{},
		agentMuxClients:           map[string]*playgroundAgentMuxClient{},
		Chat: InferencePlaygroundAppChat{
			Streaming:           true,
			Temperature:         0.8,
			TopP:                0.1,
			PresencePenalty:     0,
			FrequencyPenalty:    0,
			MaxCompletionTokens: 65536,
			TopLogprobs:         0,
			SystemPrompt:        playgroundGlobalSystemPrompt,
		},
	}
}

func (app *InferencePlaygroundApp) Mutex() *sync.Mutex     { return &app.mu }
func (app *InferencePlaygroundApp) Session() **ucx.Session { return &app.session }

func (app *InferencePlaygroundApp) sessionContextLocked() context.Context {
	if app.session == nil {
		return context.Background()
	}
	return app.session.Context()
}

func (app *InferencePlaygroundApp) OnInit() {
	app.refreshModels()
	app.loadWorkbenches()
	app.loadThreads()
	app.registerAttachmentRpcs()
	app.registerWorkspaceRpcs()
	app.registerWorkbenchRpcs()
	app.Chat.ModelId = app.firstModelFor(InferenceTextGeneration)
	app.applyChatModelDefaults()
	app.refreshCurrentWorkspaceStatusLocked()
	app.startThreadFlusher()

	app.Chat.Curl = app.buildChatCurl()
}

func (app *InferencePlaygroundApp) registerAttachmentRpcs() {
	playgroundAttachmentCreateRpc.Handler(app.session, func(ctx context.Context, request playgroundAttachmentCreateRequest) (playgroundAttachmentCreateResponse, error) {
		attachment, err := AttachmentCreate(app.Owner.CreatedBy, app.Owner.Project, request.Filename)
		if err != nil {
			return playgroundAttachmentCreateResponse{}, err
		}
		return playgroundAttachmentCreateResponse{Id: attachment.Id}, nil
	})

	playgroundAttachmentAppendRpc.Handler(app.session, func(ctx context.Context, request playgroundAttachmentAppendRequest) (util.Empty, error) {
		if err := AttachmentAppend(request.Id, bytes.NewReader(request.Data)); err != nil {
			return util.Empty{}, err
		}
		return util.Empty{}, nil
	})

	playgroundAttachmentDeleteRpc.Handler(app.session, func(ctx context.Context, request playgroundAttachmentDeleteRequest) (util.Empty, error) {
		if err := AttachmentDelete(request.Id); err != nil {
			return util.Empty{}, err
		}
		return util.Empty{}, nil
	})

	playgroundAttachmentConvertRpc.Handler(app.session, func(ctx context.Context, request playgroundAttachmentConvertRequest) (playgroundAttachmentConvertResponse, error) {
		attachment, err := AttachmentConvertToMarkdown(ctx, request.Id)
		if err != nil {
			return playgroundAttachmentConvertResponse{}, err
		}
		return playgroundAttachmentConvertResponse{Id: attachment.Id}, nil
	})
}

func (app *InferencePlaygroundApp) OnMessage(message ucx.Frame) {
	if message.Opcode == ucx.OpUiEvent {
		switch message.UiEvent.NodeId {
		case "newThread":
			app.createThread()
			ucx.AppUpdateUi(app)
		case "newThreadInWorkbench":
			app.createThreadInWorkbench(message.UiEvent.Value.String)
			ucx.AppUpdateUi(app)
		case "openThread":
			app.openThread(message.UiEvent.Value.String)
			ucx.AppUpdateModel(app)
		case "renameThreadFromMenu":
			id := message.UiEvent.Value.Object["id"].String
			title := message.UiEvent.Value.Object["title"].String
			app.renameThread(id, title)
			ucx.AppUpdateModel(app)
		case "deleteThread":
			app.deleteThread(message.UiEvent.Value.String)
			ucx.AppUpdateUi(app)
		case "chatComposer":
			prompt, attachments := playgroundChatComposerEvent(message.UiEvent.Value)
			app.Chat.ImageReference = message.UiEvent.Value.Object["imageReference"].String
			app.Chat.AudioReference = message.UiEvent.Value.Object["audioReference"].String
			app.Chat.Prompt = prompt
			if !app.currentThreadLoading() {
				app.runChat(attachments)
				ucx.AppUpdateModel(app)
			}
		case "transcribeAttachment":
			if !app.currentThreadLoading() {
				app.Chat.AudioReference = message.UiEvent.Value.Object["fileId"].String
				app.Chat.Prompt = "/transcribe " + message.UiEvent.Value.Object["format"].String
				app.runChat(nil)
				ucx.AppUpdateModel(app)
			}
		case "chatComposerStop":
			app.stopChat(message.UiEvent.Value.String)
			ucx.AppUpdateModel(app)
		case "regenerateChat":
			if !app.currentThreadLoading() {
				modelId := message.UiEvent.Value.String
				messageIndex := int64(-1)
				if message.UiEvent.Value.Kind == ucx.ValueObject {
					modelId = message.UiEvent.Value.Object["modelId"].String
					messageIndex = message.UiEvent.Value.Object["messageIndex"].S64
				}
				app.regenerateChat(modelId, messageIndex)
				ucx.AppUpdateModel(app)
			}
		case "internetPermissionResponse":
			if message.UiEvent.Value.Kind == ucx.ValueObject {
				granted := message.UiEvent.Value.Object["granted"].Bool
				threadId := message.UiEvent.Value.Object["threadId"].String
				app.resolveInternetPermission(threadId, granted)
			}
		case "workspaceAttach":
			if message.UiEvent.Value.Kind == ucx.ValueObject {
				threadId := message.UiEvent.Value.Object["threadId"].String
				jobId := message.UiEvent.Value.Object["jobId"].String
				folderPath := message.UiEvent.Value.Object["folderPath"].String
				workbenchId := message.UiEvent.Value.Object["workbenchId"].String
				newThread := message.UiEvent.Value.Object["newThread"].Bool
				app.handleWorkspaceAttach(threadId, jobId, folderPath, workbenchId, newThread)
			}
		case "workspaceDetach":
			threadId := ""
			if message.UiEvent.Value.Kind == ucx.ValueObject {
				threadId = message.UiEvent.Value.Object["threadId"].String
			} else {
				threadId = message.UiEvent.Value.String
			}
			app.handleWorkspaceDetach(threadId)
		case "workspaceRefresh":
			app.refreshCurrentWorkspaceStatusLocked()
			ucx.AppUpdateModel(app)
		case "approvalResponse":
			app.handleApprovalResponse(message.UiEvent.Value)
		}
		return
	}
	if message.Opcode == ucx.OpModelInput {
		if message.ModelInput.Path == "currentThreadId" {
			if !app.Developer {
				threadId := strings.TrimSpace(app.CurrentThreadId)
				if threadId != "" {
					app.openThread(threadId)
				}
				if app.CurrentThreadId == "" || strings.TrimSpace(app.CurrentThreadId) == threadId {
					if _, ok := app.currentThread(); !ok {
						app.createThread()
					}
				}
			}
			app.Chat.Curl = app.buildChatCurl()
			return
		}
		if message.ModelInput.Path == "developer" {
			if !app.Developer {
				app.ensureCurrentThread()
			}
			ucx.AppUpdateUi(app)
			return
		}
		if app.Chat.ModelId != app.Chat.AppliedDefaultsModelId {
			app.applyChatModelDefaults()
			ucx.AppUpdateModel(app)
		}
		app.Chat.Curl = app.buildChatCurl()
	}
}

func (app *InferencePlaygroundApp) UserInterface() ucx.UiNode {
	return ucx.Box().
		Sx(
			ucx.SxDisplayNone,
		).
		Children(
			ucx.Router("route"),
			ucx.QueryParamEx("", "currentThreadId", "threadId", false, true, true, true, []string{"model"}),
			ucx.QueryParamReadOnlyWhenPresent("chat.modelId", "model"),
		)
}

// Thread state
// ---------------------------------------------------------------------------------------------------------------------
// `loadThreads` restores recent history, and `ensureCurrentThread`, `openThread`, and `createThread` control the active
// view. `createThread` only clears the composer state. `materializeCurrentThread` creates the actual thread after the
// first message arrives. This lazy creation avoids empty files when a user opens a new chat but never sends a message.
//
// Thread records own their messages and usage. The active chat state contains a copy for UCX presentation.
// `markCurrentThreadDirty` copies active messages back to the record, derives an initial title, and moves the thread by
// update time. Rename and delete operations also change the record before the next flush.
//
// `startThreadFlusher` starts one session-scoped goroutine that calls `flushThreadsLocked` every five seconds. Periodic
// flush avoids synchronous filesystem work for each UI or streaming event. Session cancellation causes one final flush
// of buffered thread changes and deletions before the goroutine exits.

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
	if app.flusherStarted || app.session == nil {
		return
	}
	app.flusherStarted = true
	ctx := app.session.Context()
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				app.mu.Lock()
				app.closeAllAgentMux()
				app.flushThreadsLocked()
				app.mu.Unlock()
				return
			case <-ticker.C:
				app.mu.Lock()
				app.flushThreadsLocked()
				app.mu.Unlock()
			}
		}
	}()
}

func (app *InferencePlaygroundApp) ensureCurrentThread() {
	if app.Developer {
		return
	}
	if app.CurrentThreadId != "" {
		if thread, ok := app.currentThread(); ok && !thread.Deleted {
			app.Chat.Messages = slices.Clone(thread.Messages)
			app.syncCurrentThreadCompactionViewLocked()
			app.prepareChatMessagesForUi()
			return
		}
	}
	if len(app.Threads) > 0 {
		app.openThread(app.Threads[0].Id)
		return
	}
	app.createThread()
}

func (app *InferencePlaygroundApp) createThread() {
	workbenchId := strings.TrimSpace(app.Chat.WorkbenchId)
	if thread, ok := app.currentThread(); ok && strings.TrimSpace(thread.WorkbenchId) != "" {
		workbenchId = strings.TrimSpace(thread.WorkbenchId)
	}
	app.createThreadInWorkbench(workbenchId)
}

func (app *InferencePlaygroundApp) createThreadInWorkbench(workbenchId string) {
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId != "" {
		if _, ok := app.workbenchIndexLocked(workbenchId); !ok {
			workbenchId = ""
		}
	}
	app.CurrentThreadId = ""
	app.Chat.WorkbenchId = workbenchId
	app.Chat.MachineOptions = nil
	app.Chat.Messages = nil
	app.Chat.ImageReference = ""
	app.Chat.AudioReference = ""
	app.Chat.Loading = false
	app.Chat.StreamingMessages = nil
	app.Chat.StreamingThreadId = ""
	app.Chat.Usage = InferencePlaygroundTokenUsageState{}
	app.Chat.InternetPermission = playgroundInternetPermission{}
	app.Chat.PendingApproval = agentloop.AgentPendingApproval{}
	app.Chat.Compactions = nil
	app.Chat.Compacting = false
	app.Chat.CompactionStatus = ""
	app.refreshCurrentWorkspaceStatusLocked()
}

func (app *InferencePlaygroundApp) materializeCurrentThread() {
	if app.Developer || app.CurrentThreadId != "" || len(app.Chat.Messages) == 0 {
		return
	}

	now := time.Now().UnixMilli()
	thread := playgroundChatThread{
		Id:             "thread-" + util.SecureToken(),
		Title:          "New thread",
		CreatedAt:      now,
		UpdatedAt:      now,
		WorkbenchId:    strings.TrimSpace(app.Chat.WorkbenchId),
		MachineOptions: slices.Clone(app.agentMachineOptionsForCurrentThread()),
		Dirty:          true,
	}
	app.Chat.MachineOptions = slices.Clone(thread.MachineOptions)
	app.applyWorkbenchToThreadLocked(&thread)
	app.Threads = append([]playgroundChatThread{thread}, app.Threads...)
	app.CurrentThreadId = thread.Id
}

func (app *InferencePlaygroundApp) mostRecentThreadModel() string {
	for _, thread := range app.Threads {
		if modelId := playgroundMostRecentMessageModel(thread.Messages); modelId != "" {
			return modelId
		}
	}
	return ""
}

func playgroundMostRecentMessageModel(messages []playgroundChatMessage) string {
	for i := len(messages) - 1; i >= 0; i-- {
		if strings.TrimSpace(messages[i].ModelName) != "" {
			return messages[i].ModelName
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) currentThread() (*playgroundChatThread, bool) {
	for i := range app.Threads {
		if app.Threads[i].Id == app.CurrentThreadId {
			return &app.Threads[i], true
		}
	}
	return nil, false
}

func (app *InferencePlaygroundApp) openThread(id string) {
	for i := range app.Threads {
		if app.Threads[i].Id == id && !app.Threads[i].Deleted {
			app.CurrentThreadId = id
			app.Chat.ImageReference = ""
			app.Chat.AudioReference = ""
			app.Chat.Messages = slices.Clone(app.Threads[i].Messages)
			app.Chat.StreamingMessages = nil
			app.Chat.StreamingThreadId = ""
			app.Chat.Usage.Session = app.Threads[i].Usage
			app.Chat.Usage.LastQuery = app.Threads[i].LastQuery
			app.Chat.WorkbenchId = app.Threads[i].WorkbenchId
			app.Chat.MachineOptions = slices.Clone(app.Threads[i].MachineOptions)
			app.Chat.Loading = app.threadLoading(id)
			app.Chat.Compacting = false
			app.syncCurrentThreadCompactionViewLocked()
			if modelId := playgroundMostRecentMessageModel(app.Chat.Messages); modelId != "" {
				app.Chat.ModelId = modelId
				app.applyChatModelDefaults()
			}
			app.prepareChatMessagesForUi()
			app.refreshCurrentWorkspaceStatusLocked()
			app.Chat.Curl = app.buildChatCurl()
			go app.reattachWorkspaceTurnIfActive(id)
			return
		}
	}
}

func (app *InferencePlaygroundApp) markCurrentThreadDirty() {
	if app.Developer {
		return
	}
	thread, ok := app.currentThread()
	if !ok {
		app.materializeCurrentThread()
		thread, ok = app.currentThread()
		if !ok {
			return
		}
	}
	thread.Messages = slices.Clone(app.Chat.Messages)
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	if thread.Title == "New thread" {
		for _, msg := range thread.Messages {
			if msg.Role == "user" && !msg.Synthetic && !playgroundMessageIsAttachmentOnly(msg) {
				thread.Title = playgroundThreadTitle(msg.Content)
				break
			}
		}
	}
	app.sortThreads()
}

func (app *InferencePlaygroundApp) renameThread(id string, requestedTitle string) {
	thread, ok := app.currentThread()
	if id != app.CurrentThreadId {
		for i := range app.Threads {
			if app.Threads[i].Id == id {
				thread = &app.Threads[i]
				ok = true
				break
			}
		}
	}
	if !ok {
		return
	}
	title := strings.TrimSpace(requestedTitle)
	if title == "" {
		title = "New thread"
	}
	thread.Title = title
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	app.sortThreads()
}

func (app *InferencePlaygroundApp) deleteThread(id string) {
	app.playgroundCancelPendingCompactionLocked(id)
	app.closeAgentMux(id)
	inferenceAgentLeaseDelete(id)
	if cancel := app.chatCancels[id]; cancel != nil {
		cancel()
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
	if app.CurrentThreadId == id {
		app.CurrentThreadId = ""
		app.Chat.Messages = nil
		app.ensureCurrentThread()
	}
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

const (
	playgroundInternetUndecided = ""
	playgroundInternetGranted   = "granted"
	playgroundInternetDenied    = "denied"
)

func (app *InferencePlaygroundApp) internetAccessState(threadId string) string {
	app.threadInternetAccessMu.Lock()
	defer app.threadInternetAccessMu.Unlock()
	return app.threadInternetAccessById[threadId]
}

func (app *InferencePlaygroundApp) currentThreadInternetDenied() bool {
	state := ""
	if thread, ok := app.currentThread(); ok {
		state = thread.InternetAccess
		if state == "" {
			state = app.internetAccessState(thread.Id)
		}
	}
	return state == playgroundInternetDenied
}

func (app *InferencePlaygroundApp) setInternetAccessState(threadId string, state string) {
	app.threadInternetAccessMu.Lock()
	app.threadInternetAccessById[threadId] = state
	app.threadInternetAccessMu.Unlock()
}

func (app *InferencePlaygroundApp) requestInternetPermission(ctx context.Context, threadId string, url string) bool {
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
	app.Chat.InternetPermission = playgroundInternetPermission{Active: true, URL: url, ThreadId: threadId}
	session := app.session
	model := ucx.AppSnapshot(app)
	app.mu.Unlock()
	ucx.AppUpdateModelLocked(session, model)

	select {
	case <-ch:
		app.clearInternetPermission()
		return app.internetAccessState(threadId) == playgroundInternetGranted
	case <-ctx.Done():
		app.internetPermissionPendingMu.Lock()
		if app.internetPermissionPending[threadId] == ch {
			delete(app.internetPermissionPending, threadId)
			close(ch)
		}
		app.internetPermissionPendingMu.Unlock()
		app.clearInternetPermission()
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

	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			app.Threads[i].InternetAccess = playgroundInternetBoolToState(granted)
			app.Threads[i].UpdatedAt = time.Now().UnixMilli()
			app.Threads[i].Dirty = true
			app.sortThreads()
			break
		}
	}
	app.Chat.InternetPermission = playgroundInternetPermission{}
	app.Chat.Curl = app.buildChatCurl()
	ucx.AppUpdateModel(app)

}

func (app *InferencePlaygroundApp) clearInternetPermission() {
	app.mu.Lock()
	app.Chat.InternetPermission = playgroundInternetPermission{}
	session := app.session
	model := ucx.AppSnapshot(app)
	app.mu.Unlock()
	ucx.AppUpdateModelLocked(session, model)
}

func playgroundInternetBoolToState(granted bool) string {
	if granted {
		return playgroundInternetGranted
	}
	return playgroundInternetDenied
}

func (app *InferencePlaygroundApp) ensureInternetAccessForTool(ctx context.Context, threadId string, url string) string {
	switch app.internetAccessState(threadId) {
	case playgroundInternetGranted:
	case playgroundInternetDenied:
		return "internet access is not enabled in this session"
	default:
		if !app.requestInternetPermission(ctx, threadId, url) {
			return "internet access is not enabled in this session"
		}
	}
	return ""
}

func (app *InferencePlaygroundApp) flushThreadsLocked() {
	if inferencePlaygroundThreadsFlush(app.Owner.CreatedBy, app.Owner.Project, app.Threads, app.DeletedThreadIds, app.DeletedThreadPaths) {
		for i := range app.Threads {
			app.Threads[i].Dirty = false
		}
		app.DeletedThreadIds = nil
		app.DeletedThreadPaths = nil
	}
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

// Model selection and defaults
// ---------------------------------------------------------------------------------------------------------------------
// `refreshModels` lists models available to the resource owner. `modelOptionsFor` filters them by capability and sorts
// stable option keys. `firstModelFor` supplies the initial text generation model. When a thread opens,
// `playgroundMostRecentMessageModel` restores the latest model recorded in that thread when possible.
//
// `applyChatModelDefaults` copies temperature, top-p, reasoning effort, completion limit, and system prompt defaults
// from the selected model. Normal user mode gets the application system prompt. Developer mode can expose the model
// system prompt. `AppliedDefaultsModelId` prevents unrelated model input from applying the same defaults again.

func (app *InferencePlaygroundApp) refreshModels() {
	resp := InferenceModelListForOwner(app.walletOwner())
	app.Models = resp
	app.ImageGenerationModel = playgroundDefaultModel(app.walletOwner(), InferenceTextToImage)
	app.ImageEditModel = playgroundDefaultModel(app.walletOwner(), InferenceImageToImage)
	app.TranscriptionModel = playgroundDefaultModel(app.walletOwner(), InferenceSpeechToText)
}

func (app *InferencePlaygroundApp) availableModes() []string {
	if len(app.Models) == 0 {
		return []string{playgroundModeChat}
	}

	var modes []string
	if len(app.modelOptionsFor(InferenceTextGeneration)) > 0 {
		modes = append(modes, playgroundModeChat)
	}

	return modes
}

func (app *InferencePlaygroundApp) firstModelFor(capability InferenceCapability) string {
	options := app.modelOptionsFor(capability)
	if len(options) == 0 {
		return ""
	}
	return options[0].Key
}

func (app *InferencePlaygroundApp) modelOptionsFor(capability InferenceCapability) []ucx.Option {
	options := make([]ucx.Option, 0, len(app.Models))
	for _, model := range app.Models {
		if slices.Contains(model.Capabilities, capability) {
			options = append(options, ucx.Option{
				Key:   model.Name,
				Value: model.Title,
			})
		}
	}

	sort.Slice(options, func(i, j int) bool { return options[i].Key < options[j].Key })
	return options
}

func (app *InferencePlaygroundApp) modelByName(name string) (InferenceModel, bool) {
	for _, model := range app.Models {
		if model.Name == name {
			return model, true
		}
	}
	return InferenceModel{}, false
}

func (app *InferencePlaygroundApp) applyChatModelDefaults() {
	model, ok := app.modelByName(app.Chat.ModelId)
	if !ok || !slices.Contains(model.Capabilities, InferenceTextGeneration) {
		app.Chat.ModelId = app.firstModelFor(InferenceTextGeneration)
		model, ok = app.modelByName(app.Chat.ModelId)
	}
	if !ok {
		app.Chat.AppliedDefaultsModelId = app.Chat.ModelId
		return
	}

	app.Chat.Temperature = model.ChatSettings.Temperature
	app.Chat.TopP = model.ChatSettings.TopP
	app.Chat.ReasoningEffort = model.DefaultReasoningEffort
	app.Chat.MaxCompletionTokens = int64(model.ChatSettings.MaxCompletionTokens)
	if !app.Developer {
		app.Chat.SystemPrompt = app.chatSystemPrompt()
	} else if model.ChatSettings.SystemPrompt != nil {
		app.Chat.SystemPrompt = *model.ChatSettings.SystemPrompt
	} else {
		app.Chat.SystemPrompt = playgroundGlobalSystemPrompt
	}
	app.Chat.AppliedDefaultsModelId = app.Chat.ModelId
}

// Chat generation
// ---------------------------------------------------------------------------------------------------------------------
// `runChat` converts the composer state into a streaming request, appends attachment and user messages, reserves an
// assistant message, and starts `runChatResponse` outside the UI event loop. `regenerateChat` removes the selected
// assistant response and later messages, then sends the retained history with the selected model.
//
// Each generation captures its original thread ID and assistant index before its goroutine starts. All later updates
// use those values, so a thread switch does not move generated content into the newly active thread. The active chat
// view receives an update only when its thread ID matches. `runChatResponse` records final content, timing, loading
// state, and usage after streaming and tool iterations end.

func (app *InferencePlaygroundApp) prepareChatMessagesForUi() {
	knownImages := map[string]playgroundChatMessagePart{}
	for i := range app.Chat.Messages {
		app.Chat.Messages[i].MessageIndex = int64(i)
		parts := slices.Clone(app.Chat.Messages[i].Parts)
		for j := range parts {
			if parts[j].Kind == "workspace_file" {
				parts[j].Url = ""
				if parts[j].Status != "missing" && parts[j].ImagePath != "" {
					parts[j].Url = ctrl.InferencePlaygroundImageURL(app.Owner, parts[j].ImagePath)
					knownImages[parts[j].ImagePath] = parts[j]
				}
			} else if parts[j].Kind == "image" && parts[j].ImagePath != "" {
				parts[j].Url = ""
				if parts[j].Status != "missing" {
					parts[j].Url = ctrl.InferencePlaygroundImageURL(app.Owner, parts[j].ImagePath)
					knownImages[parts[j].ImagePath] = parts[j]
				}
			} else if (parts[j].Kind == "audio" || parts[j].Kind == "transcript") && parts[j].FilePath != "" {
				parts[j].Url = ""
				parts[j].TranscriptUrl = ""
				if parts[j].Status != "missing" {
					parts[j].Url = ctrl.InferencePlaygroundFileURL(app.Owner, parts[j].FilePath)
					if parts[j].TranscriptPath != "" {
						parts[j].TranscriptUrl = ctrl.InferencePlaygroundFileURL(app.Owner, parts[j].TranscriptPath)
					}
				}
			}
		}
		app.Chat.Messages[i].Parts = parts
	}

	for i := range app.Chat.Messages {
		parts := app.Chat.Messages[i].Parts
		present := map[string]bool{}
		var referenced []string
		hasTextPart := false
		for _, part := range parts {
			if part.ImagePath != "" && (part.Kind == "workspace_file" || part.Kind == "image") {
				present[part.ImagePath] = true
			}
			if part.Kind == "text" {
				hasTextPart = true
				referenced = append(referenced, playgroundMarkdownImagePaths(part.Text)...)
			}
		}
		if !hasTextPart && app.Chat.Messages[i].Content != "" {
			referenced = append(referenced, playgroundMarkdownImagePaths(app.Chat.Messages[i].Content)...)
		}
		if len(referenced) == 0 {
			continue
		}
		var hydrated []playgroundChatMessagePart
		for _, imgPath := range referenced {
			if present[imgPath] {
				continue
			}
			if known, ok := knownImages[imgPath]; ok {
				fileName := known.FileName
				if fileName == "" {
					fileName = filepath.Base(imgPath)
				}
				hydrated = append(hydrated, playgroundChatMessagePart{
					Kind:                   "workspace_file",
					FileName:               fileName,
					ImagePath:              imgPath,
					Url:                    known.Url,
					Status:                 "completed",
					WorkspacePath:          known.WorkspacePath,
					WorkspaceContainerPath: known.WorkspaceContainerPath,
					WorkspaceMimeType:      known.WorkspaceMimeType,
				})
				present[imgPath] = true
				continue
			}
			if playgroundImagePathValid(imgPath) {
				part := playgroundChatMessagePart{
					Kind:      "workspace_file",
					FileName:  filepath.Base(imgPath),
					ImagePath: imgPath,
					Url:       ctrl.InferencePlaygroundImageURL(app.Owner, imgPath),
					Status:    "completed",
				}
				hydrated = append(hydrated, part)
				knownImages[imgPath] = part
				present[imgPath] = true
			}
		}
		if len(hydrated) == 0 {
			continue
		}
		if len(parts) == 0 && app.Chat.Messages[i].Content != "" {
			parts = append(parts, playgroundChatMessagePart{
				Kind: "text",
				Text: app.Chat.Messages[i].Content,
			})
		}
		app.Chat.Messages[i].Parts = append(parts, hydrated...)
	}
}

func (app *InferencePlaygroundApp) runChat(attachments []playgroundChatAttachment) {
	app.refreshModels()
	rawPrompt := strings.TrimSpace(app.Chat.Prompt)
	prompt := playgroundPromptWithTextAttachments(rawPrompt, attachments)

	app.Chat.Loading = true

	directImage := playgroundImageCommand(rawPrompt)
	directTranscription := playgroundTranscriptionCommand(rawPrompt)
	if strings.HasPrefix(rawPrompt, "/") && !directImage && !directTranscription {
		if app.playgroundHandleCompactionSlashCommand(rawPrompt) {
			return
		}
		if app.runDeveloperSlashCommand(rawPrompt) {
			ucx.AppUpdateModel(app)
			return
		}
		command, _, _ := strings.Cut(rawPrompt, " ")
		app.Chat.Loading = false
		app.Chat.CompactionStatus = fmt.Sprintf("Unknown command %q. Messages starting with '/' are reserved for commands.", command)
		ucx.AppUpdateModel(app)
		return
	}

	preNewMsgLen := len(app.Chat.Messages)
	forcedCompaction := false
	if thread, ok := app.currentThread(); ok && thread.CompactionTestRemaining > 0 {
		thread.CompactionTestRemaining--
		if thread.CompactionTestRemaining == 0 {
			forcedCompaction = true
		}
	}

	request := InferenceChatRequest{
		Model:               app.Chat.ModelId,
		Stream:              true,
		StreamOptions:       util.OptValue(InferenceChatStreamOptions{IncludeUsage: true}),
		Messages:            app.chatRequestMessages(prompt, attachments),
		Temperature:         util.OptValue(app.Chat.Temperature),
		TopP:                util.OptValue(app.Chat.TopP),
		PresencePenalty:     util.OptValue(app.Chat.PresencePenalty),
		FrequencyPenalty:    util.OptValue(app.Chat.FrequencyPenalty),
		ReasoningEffort:     util.OptStringIfNotEmpty(app.Chat.ReasoningEffort),
		MaxCompletionTokens: util.OptValue(int(app.Chat.MaxCompletionTokens)),
		Logprobs:            util.OptValue(app.Chat.Logprobs),
		TopLogprobs:         util.OptValue(int(app.Chat.TopLogprobs)),
	}

	owner := app.walletOwner()
	now := time.Now().UnixMilli()
	app.Chat.Messages = append(app.Chat.Messages, playgroundAttachmentMessages(attachments, now)...)
	app.Chat.Messages = append(app.Chat.Messages, playgroundChatMessage{
		Role:           "user",
		Content:        prompt,
		Parts:          playgroundChatMessageParts(prompt, ""),
		GeneratedAt:    now,
		ImageReference: app.Chat.ImageReference,
		AudioReference: app.Chat.AudioReference,
	})
	app.Chat.Messages = append(app.Chat.Messages, playgroundChatMessage{
		Role:                "assistant",
		Content:             "",
		Parts:               playgroundChatMessageParts("", ""),
		GeneratedAt:         now,
		ModelName:           app.Chat.ModelId,
		StartedAt:           now,
		DirectImage:         directImage,
		DirectTranscription: directTranscription,
	})
	assistantIndex := len(app.Chat.Messages) - 1
	app.prepareChatMessagesForUi()
	app.Chat.Prompt = ""
	app.markCurrentThreadDirty()
	app.syncCurrentThreadCompactionViewLocked()
	threadId := app.CurrentThreadId
	app.setThreadLoading(threadId, true)
	// Register the stop-context and mark the thread as streaming before the model update is sent, so
	// the composer's Stop button works immediately, including while waiting for the first output token.
	app.prepareChatTools(&request)
	ctx := app.startChatContext(threadId)
	turn := &playgroundTurn{
		ThreadId:       threadId,
		AssistantIndex: assistantIndex,
		ChatModel:      request.Model,
		StartedAt:      now,
		Reference:      app.Chat.ImageReference,
		FileReference:  app.Chat.AudioReference,
	}
	app.Chat.ImageReference = ""
	app.Chat.AudioReference = ""
	ctx = context.WithValue(ctx, playgroundTurnKey{}, turn)
	app.Chat.StreamingThreadId = threadId
	ucx.AppUpdateUi(app)

	_, hasWorkspaceJob := app.threadHasAttachedJobLocked(threadId)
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
			app.playgroundRunDirectImage(ctx, turn, strings.TrimSpace(strings.TrimPrefix(prompt, "/image")),
				attachments)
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

func (app *InferencePlaygroundApp) regenerateChat(modelId string, messageIndex int64) {
	app.refreshModels()
	if strings.TrimSpace(modelId) != "" {
		app.Chat.ModelId = modelId
		app.applyChatModelDefaults()
	}

	assistantIndex := int(messageIndex)
	if assistantIndex < 0 || assistantIndex >= len(app.Chat.Messages) || app.Chat.Messages[assistantIndex].Role != "assistant" {
		assistantIndex = -1
		for i := len(app.Chat.Messages) - 1; i >= 0; i-- {
			if app.Chat.Messages[i].Role == "assistant" {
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
		if app.Chat.Messages[i].Role == "user" && !app.Chat.Messages[i].Synthetic {
			lastUserIndex = i
			break
		}
	}
	if lastUserIndex < 0 {
		return
	}
	userMessage := app.Chat.Messages[lastUserIndex]
	directImage := playgroundImageCommand(userMessage.Content)
	directTranscription := playgroundTranscriptionCommand(userMessage.Content)
	var imageAttachments []playgroundChatAttachment
	for i := lastUserIndex - 1; i >= 0 && playgroundMessageIsAttachmentOnly(app.Chat.Messages[i]); i-- {
		for _, part := range app.Chat.Messages[i].Parts {
			id := part.ImageId
			if part.Kind == "audio" {
				id = part.FileId
			}
			imageAttachments = append(imageAttachments, playgroundChatAttachment{Kind: part.Kind, AttachmentId: id})
		}
	}

	app.Chat.Messages = slices.Delete(app.Chat.Messages, assistantIndex, len(app.Chat.Messages))
	app.playgroundInvalidateCompactionsFromLocked(app.CurrentThreadId, assistantIndex)
	app.Chat.Loading = true
	ucx.AppUpdateUi(app)

	request := InferenceChatRequest{
		Model:               app.Chat.ModelId,
		Stream:              true,
		StreamOptions:       util.OptValue(InferenceChatStreamOptions{IncludeUsage: true}),
		Messages:            app.chatRequestMessagesFromHistory(),
		Temperature:         util.OptValue(app.Chat.Temperature),
		TopP:                util.OptValue(app.Chat.TopP),
		PresencePenalty:     util.OptValue(app.Chat.PresencePenalty),
		FrequencyPenalty:    util.OptValue(app.Chat.FrequencyPenalty),
		ReasoningEffort:     util.OptStringIfNotEmpty(app.Chat.ReasoningEffort),
		MaxCompletionTokens: util.OptValue(int(app.Chat.MaxCompletionTokens)),
		Logprobs:            util.OptValue(app.Chat.Logprobs),
		TopLogprobs:         util.OptValue(int(app.Chat.TopLogprobs)),
	}

	now := time.Now().UnixMilli()
	app.Chat.Messages = append(app.Chat.Messages, playgroundChatMessage{
		Role:                "assistant",
		Content:             "",
		Parts:               playgroundChatMessageParts("", ""),
		GeneratedAt:         now,
		ModelName:           app.Chat.ModelId,
		StartedAt:           now,
		DirectImage:         directImage,
		DirectTranscription: directTranscription,
	})
	assistantIndex = len(app.Chat.Messages) - 1
	app.prepareChatMessagesForUi()
	threadId := app.CurrentThreadId
	owner := app.walletOwner()
	app.Chat.Usage.LastQuery = InferencePlaygroundTokenUsage{}
	app.markCurrentThreadDirty()
	app.setThreadLoading(threadId, true)
	// Register the stop-context and mark the thread as streaming before the model update is sent, so
	// the composer's Stop button works immediately, including while waiting for the first output token.
	app.prepareChatTools(&request)
	ctx := app.startChatContext(threadId)
	turn := &playgroundTurn{
		ThreadId:       threadId,
		AssistantIndex: assistantIndex,
		ChatModel:      request.Model,
		StartedAt:      now,
		Reference:      userMessage.ImageReference,
		FileReference:  userMessage.AudioReference,
	}
	ctx = context.WithValue(ctx, playgroundTurnKey{}, turn)
	app.Chat.StreamingThreadId = threadId
	ucx.AppUpdateModel(app)

	_, hasWorkspaceJob := app.threadHasAttachedJobLocked(threadId)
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
			app.playgroundRunDirectImage(ctx, turn, strings.TrimSpace(strings.TrimPrefix(userMessage.Content, "/image")),
				imageAttachments)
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
	for _, thread := range app.Threads {
		if thread.Id == threadId && assistantIndex < len(thread.Messages) {
			model, _ := app.modelByName(request.Model)
			vision = slices.Contains(model.Capabilities, InferenceVision)
			nativeAudio = slices.Contains(model.Capabilities, InferenceAudio)
			inlineImages = !inferenceModelEndpointIsLocal(model)
			history, latestCompaction = playgroundThreadHistorySliceForRequest(thread, assistantIndex)
			found = true
			break
		}
	}
	app.mu.Unlock()
	if found {
		request.Messages = app.playgroundImageRequestMessages(request.Messages, history, vision, inlineImages, nativeAudio)
		request.Messages = playgroundInsertCompactionMessages(request.Messages, latestCompaction)
		app.playgroundAddTranscriptHistory(&request, history)
	}
	assistant := ""
	reasoning := ""
	usageSeen := InferenceChatUsage{}
	lastRequestUsage := InferenceChatUsage{}
	startedAt := time.Now().UnixMilli()
	firstTokenAt := int64(0)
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
	app.Chat.Curl = app.buildChatCurl()
	if app.Chat.StreamingThreadId == threadId {
		app.Chat.StreamingMessages = nil
		app.Chat.StreamingThreadId = ""
	}
	app.setThreadLoading(threadId, false)
	app.applyChatUsage(threadId, usageSeen, lastRequestUsage)
	ui := app.UserInterface()
	session := app.session
	model := ucx.AppSnapshot(app)
	app.mu.Unlock()
	ucx.AppUpdateUiLocked(session, ui, model)
	if ctx.Err() == nil && err == nil {
		go app.playgroundMaybeTriggerBackgroundCompaction(threadId)
	}
}

func (app *InferencePlaygroundApp) prepareChatTools(request *InferenceChatRequest) {
	app.prepareChatToolsForThreadLocked(app.CurrentThreadId, request)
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

// Streaming updates
// ---------------------------------------------------------------------------------------------------------------------
// `newStreamingPublisher` creates a publisher for one thread and assistant message. `publish` appends provider deltas
// under the publisher mutex. `run` wakes every 50 milliseconds and calls `flush`. This coalescing avoids a full-model
// update for each token, which would hold the application mutex and make long conversations unresponsive.
//
// `flush` transfers one buffered snapshot into the owning thread and sends a small streaming message patch only when
// that thread remains active. `runChatResponseStreamingInner` feeds the publisher while it combines tool call deltas,
// dispatches complete calls, and continues generation until the model returns a final answer.
//
// `stop` closes the publisher loop and waits for it to finish. The loop performs a final flush before exit, so stopping
// generation does not discard buffered deltas. `sendStreamingMessagePatch` publishes only the temporary assistant
// message and thread ID rather than serializing the full application model.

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
		p.dirty = true
	}
	if reasoningDelta != "" {
		p.reasoning.WriteString(reasoningDelta)
		p.reasoningSegment.WriteString(reasoningDelta)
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

func (p *playgroundStreamingPublisher) snapshot() (content string, reasoning string, firstTokenAt int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.content.String(), p.reasoning.String(), p.firstTokenAt
}

func (p *playgroundStreamingPublisher) sealReasoning(modelName string, startedAt int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	segment := strings.TrimLeft(p.reasoningSegment.String(), "\n")
	p.reasoningSegment.Reset()
	if strings.TrimSpace(segment) == "" {
		return
	}
	p.app.appendThreadAssistantPart(p.threadId, p.assistantIndex, playgroundChatMessagePart{
		Kind:   "thinking",
		Body:   segment,
		Status: "completed",
	}, modelName, startedAt)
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
	defer p.mu.Unlock()
	if !p.dirty {
		return
	}
	content := p.content.String()
	reasoning := p.reasoning.String()
	reasoningSegment := p.reasoningSegment.String()
	firstTokenAt := p.firstTokenAt
	outputTokens := p.outputTokens
	p.dirty = false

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
	if p.app.CurrentThreadId == p.threadId && p.assistantIndex >= 0 && p.assistantIndex < len(p.app.Chat.Messages) {
		msg := &p.app.Chat.Messages[p.assistantIndex]
		p.app.Chat.StreamingMessages = []playgroundChatMessage{*msg}
		p.app.Chat.StreamingThreadId = p.threadId
		p.app.mu.Unlock()
		p.app.sendStreamingMessagePatch()
	} else {
		p.app.mu.Unlock()
	}
}

func (app *InferencePlaygroundApp) sendStreamingMessagePatch() {
	app.mu.Lock()
	session := app.session
	messages := app.Chat.StreamingMessages
	threadId := app.Chat.StreamingThreadId
	app.mu.Unlock()

	if session == nil {
		return
	}
	if len(messages) == 0 {
		ucx.AppUpdateModelPatch(session, map[string]ucx.Value{
			"chat.streamingMessages": ucx.VNull(),
			"chat.streamingThreadId": ucx.VNull(),
		})
		return
	}

	encoded := ucx.ValueMarshalOrLog(messages)
	messagesValue := encoded[""]
	if messagesValue.Kind != ucx.ValueList {
		return
	}
	ucx.AppUpdateModelPatch(session, map[string]ucx.Value{
		"chat.streamingMessages": messagesValue,
		"chat.streamingThreadId": ucx.VString(threadId),
	})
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
	app.sendStreamingMessagePatch()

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
			streamUsage = chunk.Usage
			*lastRequestUsage = streamUsage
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
	now := time.Now().UnixMilli()
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.Id != threadId || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
			continue
		}
		msg := &thread.Messages[assistantIndex]
		msg.Parts = playgroundUpsertToolPart(msg.Parts, part)
		msg.ModelName = modelName
		msg.StartedAt = startedAt
		if msg.FirstTokenAt == 0 {
			msg.FirstTokenAt = now
		}
		thread.UpdatedAt = now
		thread.Dirty = true
		if app.CurrentThreadId == threadId {
			app.Chat.Messages = slices.Clone(thread.Messages)
			app.prepareChatMessagesForUi()
			if app.Chat.StreamingThreadId == threadId && assistantIndex < len(app.Chat.Messages) {
				app.Chat.StreamingMessages = []playgroundChatMessage{app.Chat.Messages[assistantIndex]}
			}
		}
		if part.Kind == "text" && part.Status == "running" {
			app.mu.Unlock()
			return
		}
		session := app.session
		model := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateModelLocked(session, model)
		return
	}
	if threadId == "" && assistantIndex >= 0 && assistantIndex < len(app.Chat.Messages) {
		msg := &app.Chat.Messages[assistantIndex]
		msg.Parts = playgroundUpsertToolPart(msg.Parts, part)
		msg.ModelName = modelName
		msg.StartedAt = startedAt
		if msg.FirstTokenAt == 0 {
			msg.FirstTokenAt = now
		}
		session := app.session
		model := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateModelLocked(session, model)
		return
	}
	app.mu.Unlock()
}

func playgroundUpsertToolPart(parts []playgroundChatMessagePart, part playgroundChatMessagePart) []playgroundChatMessagePart {
	if part.Kind == "transcript" {
		for i, existing := range parts {
			if existing.Kind == "transcript" && existing.TranscriptPath == part.TranscriptPath {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated
			}
		}
	}
	if part.Kind == "text" {
		for i := len(parts) - 1; i >= 0; i-- {
			if parts[i].Kind == "text" && parts[i].Status == "running" {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated
			}
		}
		return append(parts, part)
	}
	if part.Kind == "thinking" {
		for i := len(parts) - 1; i >= 0; i-- {
			if parts[i].Kind == "thinking" && parts[i].Status == "running" {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated
			}
		}
		updated := make([]playgroundChatMessagePart, 0, len(parts)+1)
		inserted := false
		for i := range parts {
			if !inserted && parts[i].Kind == "text" && parts[i].Status == "running" {
				updated = append(updated, part)
				inserted = true
			}
			updated = append(updated, parts[i])
		}
		if !inserted {
			updated = append(updated, part)
		}
		return updated
	}
	if part.Kind != "tool" {
		return append(parts, part)
	}
	if part.Status != "running" {
		for i := len(parts) - 1; i >= 0; i-- {
			existing := parts[i]
			if existing.Kind == "tool" && existing.Status == "running" && existing.ToolName == part.ToolName && existing.Text == part.Text {
				updated := slices.Clone(parts)
				updated[i] = part
				return updated
			}
		}
	}
	return append(parts, part)
}

// Generation and cancellation state
// ---------------------------------------------------------------------------------------------------------------------
// `setThreadLoading`, `threadLoading`, and `currentThreadLoading` track active generation by thread ID. The current
// chat derives its loading flag from that list, so changing threads also changes the visible loading state correctly.
//
// `startChatContext` derives a cancellable context from the session and stores its cancel function by thread ID.
// `stopChat` accepts the requested thread ID and cancels only the matching current generation. Completion removes the
// entry with `unregisterChatCancel`. This thread-based cancellation prevents a stop event from affecting generation in
// another thread after a UI switch.
//
// `updateThreadAssistant` writes content, reasoning, model identity, timing, and token counts to the original thread.
// It copies the result into active chat state only when that thread is still open.

func (app *InferencePlaygroundApp) setThreadLoading(threadId string, loading bool) {
	if strings.TrimSpace(threadId) == "" {
		app.Chat.Loading = false
		return
	}
	if loading {
		if !slices.Contains(app.LoadingThreadIds, threadId) {
			app.LoadingThreadIds = append(app.LoadingThreadIds, threadId)
		}
	} else {
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool {
			return id == threadId
		})
	}
	app.Chat.Loading = app.currentThreadLoading()
}

func (app *InferencePlaygroundApp) threadLoading(threadId string) bool {
	return strings.TrimSpace(threadId) != "" && slices.Contains(app.LoadingThreadIds, threadId)
}

func (app *InferencePlaygroundApp) currentThreadLoading() bool {
	return app.threadLoading(app.CurrentThreadId)
}

func (app *InferencePlaygroundApp) stopChat(requestedThreadId string) {
	threadId := app.CurrentThreadId
	if requestedThreadId != "" && requestedThreadId != threadId {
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

	cancel, ok := app.chatCancels[threadId]
	if !ok {
		return
	}
	cancel()
}

func (app *InferencePlaygroundApp) startChatContext(threadId string) context.Context {
	ctx, cancel := context.WithCancel(app.sessionContextLocked())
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
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.Id != threadId || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
			continue
		}
		msg := &thread.Messages[assistantIndex]
		playgroundApplyAgentAssistantFields(msg, content, reasoning, modelName, startedAt, firstTokenAt, finishedAt, outputTokens, generationMs)
		msg.Parts = playgroundApplyRunningReasoning(msg.Parts, reasoningSegment)
		if finishedAt > 0 && strings.TrimSpace(content) != "" && !playgroundHasTextPart(msg.Parts) {
			msg.Parts = append(msg.Parts, playgroundChatMessagePart{Kind: "text", Text: content, Status: "completed"})
		}
		thread.UpdatedAt = time.Now().UnixMilli()
		thread.Dirty = true
		if app.CurrentThreadId == threadId {
			app.Chat.Messages = slices.Clone(thread.Messages)
			app.prepareChatMessagesForUi()
		}
		return
	}
	if threadId == "" && assistantIndex >= 0 && assistantIndex < len(app.Chat.Messages) {
		msg := &app.Chat.Messages[assistantIndex]
		playgroundApplyAgentAssistantFields(msg, content, reasoning, modelName, startedAt, firstTokenAt, finishedAt, outputTokens, generationMs)
		msg.Parts = playgroundApplyRunningReasoning(msg.Parts, reasoningSegment)
		if finishedAt > 0 && strings.TrimSpace(content) != "" && !playgroundHasTextPart(msg.Parts) {
			msg.Parts = append(msg.Parts, playgroundChatMessagePart{Kind: "text", Text: content, Status: "completed"})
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
	return playgroundUpsertToolPart(parts, playgroundChatMessagePart{
		Kind:   "thinking",
		Body:   segment,
		Status: "running",
	})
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
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.Id != threadId || assistantIndex < 0 || assistantIndex >= len(thread.Messages) {
			continue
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
		if app.CurrentThreadId == threadId {
			app.Chat.Messages = slices.Clone(thread.Messages)
			app.prepareChatMessagesForUi()
		}
		return
	}
	if threadId == "" && assistantIndex >= 0 && assistantIndex < len(app.Chat.Messages) {
		msg := &app.Chat.Messages[assistantIndex]
		msg.Parts = playgroundAssistantParts(msg.Parts, parts, hasSegment)
		msg.Content = content
		msg.Reasoning = reasoning
		msg.ModelName = modelName
		msg.StartedAt = startedAt
		msg.FirstTokenAt = firstTokenAt
		msg.FinishedAt = finishedAt
		msg.OutputTokens = outputTokens
		msg.GenerationMs = generationMs
	}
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

// Message and attachment conversion
// ---------------------------------------------------------------------------------------------------------------------
// `playgroundChatComposerEvent` decodes prompt text and attachment metadata from the UCX event. Text attachments become
// escaped attachment blocks inside the prompt through `playgroundPromptWithTextAttachments`. Image, video, and audio
// attachments become separate synthetic user messages through `playgroundAttachmentMessages`.
//
// `playgroundChatMessageParts` converts stored content and reasoning into presentation parts. It recognizes attachment
// URLs, embedded text attachment blocks, plain text, and thinking content. `playgroundAttachmentPartFromUrl` resolves
// known download URLs and uses the file extension to classify media. These conversions preserve one stored message
// form while serving both the UI and later inference requests.

func playgroundChatComposerEvent(value ucx.Value) (string, []playgroundChatAttachment) {
	if value.Kind != ucx.ValueObject {
		return value.String, nil
	}
	prompt := value.Object["prompt"].String
	attachmentsValue := value.Object["attachments"]
	attachments := make([]playgroundChatAttachment, 0, len(attachmentsValue.List))
	if attachmentsValue.Kind == ucx.ValueList {
		for _, item := range attachmentsValue.List {
			if item.Kind != ucx.ValueObject {
				continue
			}
			attachments = append(attachments, playgroundChatAttachment{
				Kind:         item.Object["kind"].String,
				AttachmentId: item.Object["attachmentId"].String,
				FileName:     item.Object["fileName"].String,
				Url:          item.Object["url"].String,
				Text:         item.Object["text"].String,
			})
		}
	}
	return prompt, attachments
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

// Usage
// ---------------------------------------------------------------------------------------------------------------------
// Provider streams can contain usage from several requests when tools cause another model iteration.
// `inferenceChatUsageAdd` combines those reports. `playgroundTokenUsageFromChatUsage` separates cached input from other
// input and uses the provider total when available.
//
// `applyChatUsage` adds complete turn usage to the owning thread and stores the last provider request separately as the
// latest query. It updates active presentation state only for the matching thread. Developer state without a materialized
// thread keeps the same counters directly in the chat model.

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

func (app *InferencePlaygroundApp) applyChatUsage(threadId string, usage InferenceChatUsage, lastRequestUsage InferenceChatUsage) {
	turnUsage := playgroundTokenUsageFromChatUsage(usage)
	lastQuery := playgroundTokenUsageFromChatUsage(lastRequestUsage)
	updatedThread := false
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.Id != threadId {
			continue
		}
		updatedThread = true
		thread.Usage.Input += turnUsage.Input
		thread.Usage.CachedInput += turnUsage.CachedInput
		thread.Usage.Output += turnUsage.Output
		thread.Usage.Reported += turnUsage.Reported
		thread.LastQuery = lastQuery
		thread.Dirty = true
		if app.CurrentThreadId == threadId {
			app.Chat.Usage.Session = thread.Usage
			app.Chat.Usage.LastQuery = lastQuery
		}
		break
	}
	if !updatedThread {
		app.Chat.Usage.LastQuery = lastQuery
		app.Chat.Usage.Session.Input += turnUsage.Input
		app.Chat.Usage.Session.CachedInput += turnUsage.CachedInput
		app.Chat.Usage.Session.Output += turnUsage.Output
		app.Chat.Usage.Session.Reported += turnUsage.Reported
	}
	app.prepareChatMessagesForUi()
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

// Inference request conversion
// ---------------------------------------------------------------------------------------------------------------------
// `chatRequestMessages` builds a provider request from the system prompt, stored history, new media attachments, and
// composer prompt. `chatRequestMessagesFromHistory` builds the same shape for regeneration without adding a new prompt.
//
// `playgroundInferenceContent` converts stored messages to text or media content. A recognized image, video, or audio
// attachment becomes the matching URL content part through `playgroundInferenceAttachmentContent`. Other messages use
// their stored text, including embedded text attachment blocks.

func (app *InferencePlaygroundApp) chatRequestMessages(prompt string, attachments []playgroundChatAttachment) []InferenceChatMessage {
	latest := playgroundLatestCompaction(app.Chat.Compactions)
	start := 0
	if latest != nil && latest.CutMessageIndex > 0 && latest.CutMessageIndex <= len(app.Chat.Messages) {
		start = latest.CutMessageIndex
	} else {
		latest = nil
	}
	messages := make([]InferenceChatMessage, 0, len(app.Chat.Messages)-start+4)
	if systemPrompt := app.chatSystemPrompt(); systemPrompt != "" {
		messages = append(messages, InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(systemPrompt)})
	}
	for _, msg := range app.Chat.Messages[start:] {
		messages = append(messages, InferenceChatMessage{Role: msg.Role, Content: playgroundInferenceContent(msg)})
	}
	for _, attachment := range attachments {
		if attachment.Kind != "image" && attachment.Kind != "video" && attachment.Kind != "audio" {
			continue
		}
		messages = append(messages, InferenceChatMessage{Role: "user", Content: playgroundInferenceAttachmentContent(attachment.Kind, attachment.Url)})
	}
	messages = append(messages, InferenceChatMessage{Role: "user", Content: inferenceChatTextContent(prompt)})
	return playgroundInsertCompactionMessages(messages, latest)
}

func (app *InferencePlaygroundApp) chatRequestMessagesFromHistory() []InferenceChatMessage {
	latest := playgroundLatestCompaction(app.Chat.Compactions)
	start := 0
	if latest != nil && latest.CutMessageIndex > 0 && latest.CutMessageIndex <= len(app.Chat.Messages) {
		start = latest.CutMessageIndex
	} else {
		latest = nil
	}
	messages := make([]InferenceChatMessage, 0, len(app.Chat.Messages)-start+3)
	if systemPrompt := app.chatSystemPrompt(); systemPrompt != "" {
		messages = append(messages, InferenceChatMessage{Role: "system", Content: inferenceChatTextContent(systemPrompt)})
	}
	for _, msg := range app.Chat.Messages[start:] {
		messages = append(messages, InferenceChatMessage{Role: msg.Role, Content: playgroundInferenceContent(msg)})
	}
	return playgroundInsertCompactionMessages(messages, latest)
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

// Request preview and presentation
// ---------------------------------------------------------------------------------------------------------------------
// `buildChatCurl` and `chatCurlMessages` create a readable request preview from current model settings and history.
// The preview includes supported tools and optional generation values but does not execute the request.
//
// `usageBox` presents session and latest-query token counts. `walletOwner` selects project or user accounting ownership,
// while `tokenUsername` identifies the user for inference access. `curlJSONCommand` formats the shared JSON request and
// adds unbuffered output for streaming previews.

func (app *InferencePlaygroundApp) buildChatCurl() string {
	stream := app.Chat.Streaming
	var tools []InferenceChatTool
	model, ok := app.modelByName(app.Chat.ModelId)
	if stream && (!ok || !model.ChatSettings.DisableTools) {
		tools = app.playgroundToolDefinitions()
	}
	payload := map[string]any{
		"model":    app.Chat.ModelId,
		"stream":   stream,
		"messages": app.chatCurlMessages(),
	}
	if len(tools) > 0 {
		payload["tools"] = tools
		payload["parallel_tool_calls"] = false
	}
	payload["temperature"] = app.Chat.Temperature
	payload["top_p"] = app.Chat.TopP
	payload["presence_penalty"] = app.Chat.PresencePenalty
	payload["frequency_penalty"] = app.Chat.FrequencyPenalty
	if app.Chat.ReasoningEffort != "" {
		payload["reasoning_effort"] = app.Chat.ReasoningEffort
	}
	if app.Chat.MaxCompletionTokens > 0 {
		payload["max_completion_tokens"] = app.Chat.MaxCompletionTokens
	}
	if app.Chat.Logprobs {
		payload["logprobs"] = true
	}
	if app.Chat.TopLogprobs > 0 {
		payload["top_logprobs"] = app.Chat.TopLogprobs
	}
	return curlJSONCommand(inferenceServerBase()+"/chat/completions", payload, stream)
}

func (app *InferencePlaygroundApp) chatCurlMessages() []map[string]string {
	latest := playgroundLatestCompaction(app.Chat.Compactions)
	start := 0
	if latest != nil && latest.CutMessageIndex > 0 && latest.CutMessageIndex <= len(app.Chat.Messages) {
		start = latest.CutMessageIndex
	} else {
		latest = nil
	}
	messages := make([]map[string]string, 0, len(app.Chat.Messages)-start+4)
	if systemPrompt := app.chatSystemPrompt(); systemPrompt != "" {
		messages = append(messages, map[string]string{"role": "system", "content": systemPrompt})
	}
	if latest != nil {
		nextRole := ""
		if start < len(app.Chat.Messages) {
			nextRole = app.Chat.Messages[start].Role
		} else if strings.TrimSpace(app.Chat.Prompt) != "" {
			nextRole = "user"
		}
		for _, cm := range agentloop.AgentCompactionContinuationMessages(latest.Summary, nextRole) {
			messages = append(messages, map[string]string{"role": cm.Role, "content": cm.Content.String()})
		}
	}
	for _, msg := range app.Chat.Messages[start:] {
		messages = append(messages, map[string]string{"role": msg.Role, "content": msg.Content})
	}
	if strings.TrimSpace(app.Chat.Prompt) != "" {
		messages = append(messages, map[string]string{"role": "user", "content": app.Chat.Prompt})
	}
	if len(messages) == 0 {
		messages = append(messages, map[string]string{"role": "user", "content": "Say hello."})
	}
	return messages
}

func (app *InferencePlaygroundApp) usageBox(prefixBindPath string) ucx.UiNode {
	return ucx.AccordionNode("Usage", true).
		Children(
			ucx.Box().
				Sx(ucx.SxDisplayFlex, ucx.SxFlexDirectionColumn, ucx.SxGap(8)).
				Children(
					usageRow("Session input tokens", ucx.TextBound(fmt.Sprintf("%s.usage.session.input", prefixBindPath))),
					usageRow("Session output tokens", ucx.TextBound(fmt.Sprintf("%s.usage.session.output", prefixBindPath))),
					usageRow("Session tokens reported for usage", ucx.TextBound(fmt.Sprintf("%s.usage.session.reported", prefixBindPath))),
					ucx.DividerNode(),
					usageRow("Latest input tokens", ucx.TextBound(fmt.Sprintf("%s.usage.lastQuery.input", prefixBindPath))),
					usageRow("Latest output tokens", ucx.TextBound(fmt.Sprintf("%s.usage.lastQuery.output", prefixBindPath))),
					usageRow("Latest tokens reported for usage", ucx.TextBound(fmt.Sprintf("%s.usage.lastQuery.reported", prefixBindPath))),
				),
		)
}

func usageRow(label string, value ucx.UiNode) ucx.UiNode {
	return ucx.Flex(ucx.FlexProps{Direction: "row", Gap: 8}).Sx(ucx.SxJustifySpaceBetween, ucx.SxAlignItemsCenter).Children(
		ucx.Text(label),
		value.Sx(ucx.SxTextAlignRight),
	)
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

func curlJSONCommand(url string, payload any, streaming bool) string {
	body, _ := json.MarshalIndent(payload, "", "  ")
	parts := []string{
		fmt.Sprintf("curl %s \\", url),
		"  -H 'Content-Type: application/json' \\",
		"  -H 'Authorization: Bearer uci-...' \\",
	}
	if streaming {
		parts = append(parts, "  --no-buffer \\")
	}
	parts = append(parts,
		"  --data-binary @- <<'EOF'",
		string(body),
		"EOF",
	)
	return strings.Join(parts, "\n")
}

// Developer simulation
// ---------------------------------------------------------------------------------------------------------------------
// This section provides development-only generation and tool commands through `runDeveloperSlashCommand`. The
// `/simulate` command validates a token rate with `playgroundSimulatedResponseSpeed`, then
// `runDeveloperSimulatedResponse` sends the embedded response through the normal streaming publisher.
//
// Simulated generation uses the same thread ID, loading state, cancellation context, message timestamps, and final UI
// update as provider generation. This keeps local testing close to application flow without sending an inference
// request. Other recognized slash commands dispatch tools and record their running or error parts in the assistant
// message.

const (
	playgroundSimulatedResponseCharsPerToken          = 4
	playgroundSimulatedResponseDefaultTokensPerSecond = 400.0
	playgroundSimulatedResponseMinTokensPerSecond     = 1.0
	playgroundSimulatedResponseMaxTokensPerSecond     = 10000.0
)

//go:embed playground_simulated_response.md
var playgroundSimulatedResponseText string

func (app *InferencePlaygroundApp) runDeveloperSlashCommand(prompt string) bool {
	if !util.DevelopmentModeEnabled() {
		return false
	}
	if command, rest, ok := strings.Cut(strings.TrimSpace(prompt), " "); ok || command == "/simulate" {
		if command != "/simulate" {
			return false
		}
		tokensPerSecond := 400.0
		if speedErr := playgroundSimulatedResponseSpeed(rest, &tokensPerSecond); speedErr != "" {
			ucx.AppUpdateUi(app)
			app.simulationUsageError(prompt, speedErr)
			return true
		}
		app.runDeveloperSimulatedResponse(prompt, tokensPerSecond)
		return true
	}
	call, ok, parseErr := playgroundDeveloperSlashToolCall(prompt)
	if !ok {
		return false
	}

	now := time.Now().UnixMilli()
	app.Chat.Loading = true
	app.Chat.Prompt = ""
	app.materializeCurrentThread()
	app.Chat.Messages = append(app.Chat.Messages,
		playgroundChatMessage{Role: "user", Content: prompt, Parts: playgroundChatMessageParts(prompt, ""), GeneratedAt: now},
		playgroundChatMessage{Role: "assistant", Content: "", Parts: playgroundChatMessageParts("", ""), GeneratedAt: now, ModelName: app.Chat.ModelId, StartedAt: now},
	)
	assistantIndex := len(app.Chat.Messages) - 1
	threadId := app.CurrentThreadId
	modelId := app.Chat.ModelId
	app.markCurrentThreadDirty()
	app.setThreadLoading(threadId, true)

	go func() {
		startedAt := time.Now().UnixMilli()
		if parseErr != "" {
			app.appendThreadAssistantPart(threadId, assistantIndex, playgroundChatMessagePart{Kind: "tool", Summary: call.Function.Name, ToolName: call.Function.Name, Status: "error", Body: "Error:\n" + parseErr}, modelId, startedAt)
		} else {
			app.appendThreadAssistantPart(threadId, assistantIndex, playgroundToolChatPart(call, "running", ""), modelId, startedAt)
			result := app.playgroundToolDispatchForDeveloper(context.Background(), call)
			app.appendThreadAssistantPart(threadId, assistantIndex, playgroundToolChatPart(call, playgroundToolStatus(result), playgroundToolPartBody(call, result)), modelId, startedAt)
		}

		app.mu.Lock()
		finishedAt := time.Now().UnixMilli()
		app.updateThreadAssistant(threadId, assistantIndex, "Developer tool command completed.", "", "", false, modelId, startedAt, startedAt, finishedAt, 0, 0)
		app.Chat.Loading = false
		app.setThreadLoading(threadId, false)
		app.Chat.Curl = app.buildChatCurl()
		ui := app.UserInterface()
		session := app.session
		model := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateUiLocked(session, ui, model)
	}()

	return true
}

func playgroundSimulatedResponseSpeed(rest string, tokensPerSecond *float64) string {
	rest = strings.TrimSpace(rest)
	if rest == "" {
		*tokensPerSecond = playgroundSimulatedResponseDefaultTokensPerSecond
		return ""
	}
	value, err := strconv.ParseFloat(rest, 64)
	if err != nil {
		return "speed must be a number of tokens per second"
	}
	if value < playgroundSimulatedResponseMinTokensPerSecond || value > playgroundSimulatedResponseMaxTokensPerSecond {
		return fmt.Sprintf("speed must be between %g and %g tokens per second", playgroundSimulatedResponseMinTokensPerSecond, playgroundSimulatedResponseMaxTokensPerSecond)
	}
	*tokensPerSecond = value
	return ""
}

func (app *InferencePlaygroundApp) simulationUsageError(prompt string, message string) {
	now := time.Now().UnixMilli()
	app.Chat.Loading = false
	app.Chat.Prompt = ""
	app.materializeCurrentThread()
	app.Chat.Messages = append(app.Chat.Messages,
		playgroundChatMessage{Role: "user", Content: prompt, Parts: playgroundChatMessageParts(prompt, ""), GeneratedAt: now},
		playgroundChatMessage{Role: "assistant", Content: message, Parts: playgroundChatMessageParts(message, ""), GeneratedAt: now, ModelName: app.Chat.ModelId, StartedAt: now, FinishedAt: now},
	)
	app.prepareChatMessagesForUi()
	app.markCurrentThreadDirty()
	app.Chat.Curl = app.buildChatCurl()
	ucx.AppUpdateUi(app)
}

func (app *InferencePlaygroundApp) runDeveloperSimulatedResponse(prompt string, tokensPerSecond float64) {
	now := time.Now().UnixMilli()
	app.Chat.Loading = true
	app.Chat.Prompt = ""
	app.materializeCurrentThread()
	app.Chat.Messages = append(app.Chat.Messages,
		playgroundChatMessage{Role: "user", Content: prompt, Parts: playgroundChatMessageParts(prompt, ""), GeneratedAt: now},
		playgroundChatMessage{Role: "assistant", Content: "", Parts: playgroundChatMessageParts("", ""), GeneratedAt: now, ModelName: app.Chat.ModelId, StartedAt: now},
	)
	assistantIndex := len(app.Chat.Messages) - 1
	app.prepareChatMessagesForUi()
	app.markCurrentThreadDirty()
	threadId := app.CurrentThreadId
	modelId := app.Chat.ModelId
	app.setThreadLoading(threadId, true)
	ctx := app.startChatContext(threadId)
	app.Chat.StreamingThreadId = threadId

	go func() {
		publisher := app.newStreamingPublisher(threadId, assistantIndex, modelId, now)
		go publisher.run()

		interval := time.Duration(float64(time.Second) / tokensPerSecond)
		outputTokens := int64(0)
		response := []rune(playgroundSimulatedResponseText)
		for offset := 0; offset < len(response); offset += playgroundSimulatedResponseCharsPerToken {
			if ctx.Err() != nil {
				break
			}
			end := min(offset+playgroundSimulatedResponseCharsPerToken, len(response))
			outputTokens++
			publisher.publish(string(response[offset:end]), "", outputTokens)
			time.Sleep(interval)
		}

		content, _, _ := publisher.snapshot()
		if ctx.Err() != nil {
			content = strings.TrimSpace(content) + "\n\n(generation stopped)"
		}

		publisher.stop()
		app.sendStreamingMessagePatch()

		app.mu.Lock()
		app.unregisterChatCancel(threadId)
		finishedAt := time.Now().UnixMilli()
		app.updateThreadAssistant(threadId, assistantIndex, content, "", "", false, modelId, now, now, finishedAt, outputTokens, 0)
		app.Chat.Curl = app.buildChatCurl()
		app.Chat.Loading = false
		app.Chat.StreamingMessages = nil
		app.Chat.StreamingThreadId = ""
		app.setThreadLoading(threadId, false)
		ui := app.UserInterface()
		session := app.session
		model := ucx.AppSnapshot(app)
		app.mu.Unlock()
		ucx.AppUpdateUiLocked(session, ui, model)
	}()
}
