package inference

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	job_introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	apm "ucloud.dk/shared/pkg/accounting"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundStreamingPublishInterval = 40 * time.Millisecond
	playgroundInternetUndecided        = ""
	playgroundInternetGranted          = "granted"
	playgroundInternetDenied           = "denied"

	playgroundDefaultCompletionTokens = 4096
	playgroundContextReservePercent   = 25

	playgroundTranscriptionDefaultWindow          = 16384
	playgroundTranscriptionMinReserveTokens       = 1024
	playgroundTranscriptionReservedOverheadTokens = 1024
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

	internetPermissionPending map[string]chan struct{}
	pendingApprovals          map[string]chan playgroundApprovalDecision
	podMuxByJob               map[string]*playgroundPodMux
	pendingCompactions        map[string]*playgroundPendingCompaction
	threadInternetPerm        map[string]playgroundInternetPermission
	threadCompacting          map[string]bool
	threadCompactionStatus    map[string]string
	chatCancels               map[string]context.CancelFunc

	Owner orcapi.ResourceOwner

	Models               []InferenceModel
	Threads              []playgroundChatThread
	ThreadOrder          []string
	ThreadLookup         map[string]int
	Workbenches          []playgroundWorkbench
	Subagents            map[string]*playgroundChatThread
	SubagentsByParent    map[string][]string
	SubagentLoaded       map[string]bool
	SubagentWaiters      map[string][]chan struct{}
	ThreadProcesses      map[string][]job_introspection.AgentProcessInfo
	LoadingThreadIds     []string
	DeletedThreadPaths   []string
	ImageGenerationModel string
	ImageEditModel       string
	TranscriptionModel   string

	threadIndex *playgroundThreadIndexStore
}

type playgroundInternetPermission struct {
	Active   bool   `json:"active"`
	URL      string `json:"url"`
	ThreadId string `json:"threadId"`
	Reason   string `json:"reason"`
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
	PromptCache         *playgroundPromptCacheStatus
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
	Kind         string `json:"kind"`
	AttachmentId string `json:"attachmentId"`
	FileName     string `json:"fileName"`
	Url          string `json:"url"`
	Text         string `json:"text"`
}

type playgroundChatThread struct {
	Id              string
	Title           string
	CreatedAt       int64
	UpdatedAt       int64
	Revision        int64
	Usage           InferencePlaygroundTokenUsage
	LastQuery       InferencePlaygroundTokenUsage
	Messages        []playgroundChatMessage
	InternetAccess  string
	Workspace       *playgroundWorkspaceRef
	WorkspaceJobId  string
	WorkspaceFolder string
	WorkbenchId     string
	MachineOptions  []playgroundMachineOption
	RunState        string
	PendingApproval playgroundPendingApproval
	Compactions     []playgroundCompactionRecord
	ModelContext    *playgroundModelContext
	ParentThreadId  string
	SubagentMode    string
	SubagentStatus  string
	StartedAt       int64
	FinishedAt      int64
	Dirty           bool
	Loaded          bool
	StoragePath     string
}

type playgroundStreamingPublisher struct {
	app            *InferencePlaygroundApp
	threadId       string
	assistantIndex int
	modelId        string
	startedAt      int64

	mu               sync.Mutex
	pendingContent   strings.Builder
	pendingReasoning strings.Builder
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
		threadInternetPerm:        map[string]playgroundInternetPermission{},
		threadCompacting:          map[string]bool{},
		threadCompactionStatus:    map[string]string{},
		internetPermissionPending: map[string]chan struct{}{},
		pendingApprovals:          map[string]chan playgroundApprovalDecision{},
		podMuxByJob:               map[string]*playgroundPodMux{},
		pendingCompactions:        map[string]*playgroundPendingCompaction{},
		Subagents:                 map[string]*playgroundChatThread{},
		SubagentsByParent:         map[string][]string{},
		SubagentLoaded:            map[string]bool{},
		SubagentWaiters:           map[string][]chan struct{}{},
		ThreadProcesses:           map[string][]job_introspection.AgentProcessInfo{},
	}
}

func (app *InferencePlaygroundApp) OnInit() {
	app.initOnce.Do(func() {
		app.loadModels()
		app.loadWorkbenches()
		app.loadThreads()
		app.mu.Lock()
		app.migrateThreadsToWorkbenchesLocked()
		app.startFlusherLocked()
		app.mu.Unlock()
	})
}

func (app *InferencePlaygroundApp) walletOwner() apm.WalletOwner {
	if app.Owner.Project.Present && strings.TrimSpace(app.Owner.Project.Value) != "" {
		return apm.WalletOwnerProject(app.Owner.Project.Value)
	}
	return apm.WalletOwnerUser(app.Owner.CreatedBy)
}

func (app *InferencePlaygroundApp) tokenUsername() string {
	return app.Owner.CreatedBy
}

func (app *InferencePlaygroundApp) loadModels() {
	owner := app.walletOwner()
	app.Models = InferenceModelListForOwner(owner)
	app.ImageGenerationModel = playgroundDefaultModel(owner, InferenceTextToImage)
	app.ImageEditModel = playgroundDefaultModel(owner, InferenceImageToImage)
	app.TranscriptionModel = playgroundDefaultModel(owner, InferenceSpeechToText)
}

func (app *InferencePlaygroundApp) loadThreads() {
	store, err := playgroundThreadIndexStoreFor(app.Owner.CreatedBy, app.Owner.Project)
	if err != nil {
		app.Threads = nil
		app.ThreadOrder = nil
		app.ThreadLookup = nil
		return
	}
	app.threadIndex = store
	entries := store.Entries(app.Owner.CreatedBy, app.Owner.Project)
	loaded := make([]playgroundChatThread, 0, len(entries))
	for _, entry := range entries {
		thread := entry.thread()
		if path, ok := playgroundThreadIndexResolvePath(store.root, entry.StoragePath, entry.Id); ok {
			thread.StoragePath = path
		}
		if thread.RunState == playgroundRunStateRunning || thread.RunState == playgroundRunStateAwaitingApproval {
			thread.RunState = playgroundRunStateInterrupted
			thread.PendingApproval = playgroundPendingApproval{}
		}
		loaded = append(loaded, thread)
	}
	app.Threads = loaded
	app.rebuildThreadLookupLocked()
}

func (app *InferencePlaygroundApp) modelByName(name string) (InferenceModel, bool) {
	for _, m := range app.Models {
		if m.Name == name {
			return m, true
		}
	}
	return InferenceModel{}, false
}

func (app *InferencePlaygroundApp) firstModelFor(cap InferenceCapability) string {
	for _, m := range app.Models {
		if slices.Contains(m.DefaultFor, cap) && slices.Contains(m.Capabilities, cap) {
			return m.Name
		}
	}
	for _, m := range app.Models {
		if slices.Contains(m.Capabilities, cap) {
			return m.Name
		}
	}
	if len(app.Models) > 0 {
		return app.Models[0].Name
	}
	return ""
}

func (app *InferencePlaygroundApp) startFlusherLocked() {
	if app.flusherStarted {
		return
	}
	app.flusherStarted = true
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-app.hubCtx.Done():
				app.flushDirtyThreads()
				return
			case <-ticker.C:
				app.flushDirtyThreads()
			case <-app.flushCh:
				app.flushDirtyThreads()
			}
		}
	}()
}

func (app *InferencePlaygroundApp) signalFlush() {
	select {
	case app.flushCh <- struct{}{}:
	default:
	}
}

func (app *InferencePlaygroundApp) flushDirtyThreads() {
	app.mu.Lock()
	var dirty []playgroundChatThread
	for i := range app.Threads {
		if !app.Threads[i].Dirty {
			continue
		}
		snapshot := app.Threads[i]
		if len(snapshot.Messages) > 0 {
			snapshot.Messages = slices.Clone(snapshot.Messages)
			for j := range snapshot.Messages {
				snapshot.Messages[j].Parts = slices.Clone(snapshot.Messages[j].Parts)
			}
		}
		dirty = append(dirty, snapshot)
	}
	deleted := append([]string(nil), app.DeletedThreadPaths...)
	app.DeletedThreadPaths = nil
	owner := app.Owner
	store := app.threadIndex
	app.mu.Unlock()

	if len(dirty) == 0 && len(deleted) == 0 {
		return
	}

	var writtenPaths map[string]string
	if store != nil {
		writtenPaths, _ = store.FlushThreads(owner.CreatedBy, owner.Project, dirty, deleted)
	} else {
		writtenPaths, _, _ = inferencePlaygroundThreadsFlush(owner.CreatedBy, owner.Project, dirty, deleted)
	}

	app.mu.Lock()
	for _, snapshot := range dirty {
		if thread, ok := app.threadByIdLocked(snapshot.Id); ok {
			written := false
			if path, pathWritten := writtenPaths[snapshot.Id]; pathWritten {
				thread.StoragePath = path
				written = true
			}
			if len(snapshot.Messages) > 0 && !written {
				app.signalFlush()
				continue
			}
			if thread.Revision == snapshot.Revision && thread.ModelContext == snapshot.ModelContext {
				thread.Dirty = false
			} else {
				app.signalFlush()
			}
		}
	}
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) flushThreadImmediateLocked(threadId string) {
	if thread, ok := app.threadByIdLocked(threadId); ok {
		thread.Dirty = true
	}
	app.signalFlush()
}

func (app *InferencePlaygroundApp) createThreadLocked(workbenchId string) string {
	now := time.Now().UnixMilli()
	id := "thread-" + util.RandomToken(12)
	thread := playgroundChatThread{
		Id:             id,
		Title:          "New thread",
		CreatedAt:      now,
		UpdatedAt:      now,
		WorkbenchId:    strings.TrimSpace(workbenchId),
		MachineOptions: playgroundAvailableMachineOptions(),
		RunState:       playgroundRunStateIdle,
		Loaded:         true,
	}
	if thread.WorkbenchId != "" {
		app.applyWorkbenchToThreadLocked(&thread)
	}
	app.Threads = append(app.Threads, thread)
	if app.ThreadLookup == nil {
		app.rebuildThreadLookupLocked()
	} else {
		app.ThreadLookup[thread.Id] = len(app.Threads) - 1
	}
	app.threadOrderInsertLocked(thread.Id)
	app.hubBroadcastThreadSummaryLocked(id)
	return id
}

func (app *InferencePlaygroundApp) renameThreadLocked(threadId string, title string) {
	title = strings.TrimSpace(title)
	if title == "" {
		return
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return
	}
	thread.Title = title
	thread.Revision++
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	app.threadOrderInsertLocked(threadId)
	app.hubBroadcastThreadSummaryLocked(threadId)
	app.signalFlush()
}

func (app *InferencePlaygroundApp) deleteThreadLocked(threadId string) {
	idx := -1
	for i := range app.Threads {
		if app.Threads[i].Id == threadId {
			idx = i
			break
		}
	}
	if idx < 0 {
		return
	}
	thread := app.Threads[idx]
	app.removeThreadAtLocked(idx)
	if cancel, ok := app.chatCancels[threadId]; ok {
		cancel()
		delete(app.chatCancels, threadId)
	}
	app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool { return id == threadId })
	app.playgroundCleanupSubagentsForParentLocked(threadId)
	if thread.StoragePath != "" {
		app.DeletedThreadPaths = append(app.DeletedThreadPaths, thread.StoragePath)
	}
	owner := app.Owner
	go func() { _ = playgroundImagesDelete(owner, thread) }()
	app.hubBroadcastThreadRemovedLocked(threadId)
	app.signalFlush()
}

func (app *InferencePlaygroundApp) stopThreadLocked(threadId string) {
	cancel := app.chatCancels[threadId]
	delete(app.chatCancels, threadId)
	if ch, ok := app.pendingApprovals[threadId]; ok {
		select {
		case ch <- playgroundApprovalDecision{Approved: false, Error: "stopped"}:
		default:
		}
	}
	app.resolveInternetPermissionLocked(threadId, false)
	if cancel != nil {
		go cancel()
	}
}

func (app *InferencePlaygroundApp) setThreadLoadingLocked(threadId string, loading bool) {
	if loading {
		if !slices.Contains(app.LoadingThreadIds, threadId) {
			app.LoadingThreadIds = append(app.LoadingThreadIds, threadId)
		}
	} else {
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool { return id == threadId })
	}
	app.hubBroadcastThreadLoadingLocked(threadId, loading)
	app.hubBroadcastThreadSummaryLocked(threadId)
	if !loading {
		app.hubScheduleIdleLocked()
	}
}

func (app *InferencePlaygroundApp) setThreadLoading(threadId string, loading bool) {
	app.mu.Lock()
	app.setThreadLoadingLocked(threadId, loading)
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) unregisterChatCancel(threadId string) {
	app.mu.Lock()
	delete(app.chatCancels, threadId)
	app.mu.Unlock()
}

func (app *InferencePlaygroundApp) ensureInternetPermission(ctx context.Context, threadId string, rawUrl string, reason string) bool {
	app.mu.Lock()
	if thread, ok := app.threadByIdLocked(threadId); ok {
		if thread.InternetAccess == playgroundInternetGranted {
			app.mu.Unlock()
			return true
		}
		if thread.InternetAccess == playgroundInternetDenied {
			app.mu.Unlock()
			return false
		}
	}
	ch := make(chan struct{})
	app.internetPermissionPending[threadId] = ch
	perm := playgroundInternetPermission{
		Active:   true,
		URL:      strings.TrimSpace(rawUrl),
		ThreadId: threadId,
		Reason:   strings.TrimSpace(reason),
	}
	app.threadInternetPerm[threadId] = perm
	app.hubBroadcastInternetLocked(threadId, perm)
	app.mu.Unlock()

	select {
	case <-ch:
	case <-ctx.Done():
		app.mu.Lock()
		app.resolveInternetPermissionLocked(threadId, false)
		app.mu.Unlock()
		return false
	}

	app.mu.Lock()
	granted := false
	if thread, ok := app.threadByIdLocked(threadId); ok {
		granted = thread.InternetAccess == playgroundInternetGranted
	}
	app.mu.Unlock()
	return granted
}

func (app *InferencePlaygroundApp) resolveInternetPermissionLocked(threadId string, granted bool) {
	if thread, ok := app.threadByIdLocked(threadId); ok {
		if granted {
			thread.InternetAccess = playgroundInternetGranted
		} else if thread.InternetAccess == playgroundInternetUndecided {
			thread.InternetAccess = playgroundInternetDenied
		}
		thread.Dirty = true
	}
	delete(app.threadInternetPerm, threadId)
	app.hubBroadcastInternetLocked(threadId, playgroundInternetPermission{})
	if ch, ok := app.internetPermissionPending[threadId]; ok {
		delete(app.internetPermissionPending, threadId)
		close(ch)
	}
}

func (app *InferencePlaygroundApp) sendMessageLocked(
	threadId string,
	workbenchId string,
	modelId string,
	reasoningEffort string,
	prompt string,
	imageRef string,
	audioRef string,
	attachments []playgroundChatAttachment,
) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" && len(attachments) == 0 {
		return
	}
	if threadId == "" {
		threadId = app.createThreadLocked(workbenchId)
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return
	}
	if slices.Contains(app.LoadingThreadIds, threadId) {
		return
	}
	if modelId == "" {
		modelId = playgroundMostRecentMessageModel(thread.Messages)
	}
	if modelId == "" {
		modelId = app.firstModelFor(InferenceTextGeneration)
	}
	if app.playgroundHandleCompactionSlashCommandLocked(threadId, modelId, prompt) {
		return
	}

	now := time.Now().UnixMilli()
	userParts := playgroundBuildUserMessageParts(prompt, attachments)
	userMsg := playgroundChatMessage{
		Role:           "user",
		Content:        prompt,
		Parts:          userParts,
		GeneratedAt:    now,
		ImageReference: imageRef,
		AudioReference: audioRef,
	}
	if len(thread.Messages) == 0 && (thread.Title == "" || thread.Title == "New thread") {
		thread.Title = playgroundDeriveThreadTitle(prompt, attachments)
	}
	startIdx := len(thread.Messages)
	assistantMsg := playgroundChatMessage{
		Role:      "assistant",
		ModelName: modelId,
		StartedAt: now,
	}
	thread.Messages = append(thread.Messages, userMsg, assistantMsg)
	thread.Revision++
	thread.UpdatedAt = now
	thread.RunState = playgroundRunStateRunning
	thread.Dirty = true
	app.threadOrderInsertLocked(threadId)
	app.hubBroadcastMessageAppendLocked(threadId, thread.Revision, startIdx, []playgroundChatMessage{userMsg, assistantMsg})
	app.startThreadTurnLocked(threadId, startIdx+1, modelId, reasoningEffort, prompt, attachments)
}

func (app *InferencePlaygroundApp) regenerateThreadLocked(threadId string, modelId string, messageIndex int) {
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || slices.Contains(app.LoadingThreadIds, threadId) {
		return
	}
	if messageIndex <= 0 || messageIndex >= len(thread.Messages) {
		return
	}
	if thread.Messages[messageIndex].Role != "assistant" {
		return
	}
	if modelId == "" {
		modelId = thread.Messages[messageIndex].ModelName
	}
	if modelId == "" {
		modelId = app.firstModelFor(InferenceTextGeneration)
	}
	now := time.Now().UnixMilli()
	if thread.ModelContext != nil && thread.ModelContext.MessageCount >= messageIndex {
		thread.ModelContext = nil
	}
	thread.Compactions = slices.DeleteFunc(slices.Clone(thread.Compactions), func(record playgroundCompactionRecord) bool {
		return record.CutMessageIndex >= messageIndex
	})
	if pending := app.pendingCompactions[threadId]; pending != nil {
		pending.cancel()
		delete(app.pendingCompactions, threadId)
	}
	thread.Messages = thread.Messages[:messageIndex]
	thread.Revision++
	app.hubBroadcastMessagesTruncateLocked(threadId, thread.Revision, len(thread.Messages))

	assistantMsg := playgroundChatMessage{
		Role:      "assistant",
		ModelName: modelId,
		StartedAt: now,
	}
	thread.Messages = append(thread.Messages, assistantMsg)
	thread.Revision++
	thread.UpdatedAt = now
	thread.RunState = playgroundRunStateRunning
	thread.Dirty = true
	app.threadOrderInsertLocked(threadId)
	app.hubBroadcastMessageAppendLocked(threadId, thread.Revision, messageIndex, []playgroundChatMessage{assistantMsg})

	prompt := ""
	if messageIndex-1 >= 0 {
		prompt = thread.Messages[messageIndex-1].Content
	}
	app.startThreadTurnLocked(threadId, messageIndex, modelId, "", prompt, nil)
}

func (app *InferencePlaygroundApp) startThreadTurnLocked(
	threadId string,
	assistantIdx int,
	modelId string,
	reasoningEffort string,
	prompt string,
	attachments []playgroundChatAttachment,
) {
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return
	}
	now := time.Now().UnixMilli()
	directImage := playgroundImageCommand(prompt)
	directTranscription := playgroundTranscriptionCommand(prompt)
	if directImage {
		thread.Messages[assistantIdx].DirectImage = true
	}
	if directTranscription {
		thread.Messages[assistantIdx].DirectTranscription = true
	}

	turnCtx, cancel := context.WithCancel(app.hubCtx)
	app.chatCancels[threadId] = cancel
	app.setThreadLoadingLocked(threadId, true)

	turn := &playgroundTurn{
		ThreadId:       threadId,
		AssistantIndex: assistantIdx,
		ChatModel:      modelId,
		StartedAt:      now,
	}
	if assistantIdx-1 >= 0 {
		turn.Reference = thread.Messages[assistantIdx-1].ImageReference
		turn.FileReference = thread.Messages[assistantIdx-1].AudioReference
	}
	wbFolder := thread.WorkspaceFolder
	owner := app.Owner

	go func() {
		defer func() {
			app.unregisterChatCancel(threadId)
			app.setThreadLoading(threadId, false)
			app.signalFlush()
		}()

		if directImage {
			app.playgroundRunDirectImage(turnCtx, turn, prompt, attachments)
			return
		}
		if directTranscription {
			app.playgroundRunDirectTranscription(turnCtx, turn, prompt, attachments)
			return
		}

		if err := app.playgroundPrepareImages(turnCtx, threadId); err != nil {
			app.playgroundFinishTurn(turn, "Error preparing images: "+err.Why)
			return
		}
		if err := app.playgroundPrepareAudio(turnCtx, threadId); err != nil {
			app.playgroundFinishTurn(turn, "Error preparing audio: "+err.Why)
			return
		}

		if skillName, trailing, isSkill := playgroundParseSkillSlashCommand(prompt); isSkill {
			if loaded, found := playgroundLoadSkillByName(owner, wbFolder, "/work", skillName, true); found {
				turn.PreloadedSkills = append(turn.PreloadedSkills, loaded)
				turn.InvokedSkillPrompt = playgroundFormatInvokedSkillPrompt(loaded, trailing)
			}
		}

		app.playgroundMaybeCompactBeforeTurn(turnCtx, threadId, modelId, "auto", "")

		app.mu.Lock()
		t, exists := app.threadByIdLocked(threadId)
		if !exists {
			app.mu.Unlock()
			return
		}
		history, latestCompaction := playgroundThreadHistorySliceForRequest(*t)
		if assistantIdx < len(t.Messages) {
			cutoff := assistantIdx
			if latestCompaction != nil {
				cutoff = max(0, assistantIdx-latestCompaction.CutMessageIndex)
			}
			if cutoff < len(history) {
				history = history[:cutoff]
			}
		}
		turnHistory := playgroundTurnHistory{
			Messages:        slices.Clone(history),
			Compaction:      latestCompaction,
			CompactionCount: len(t.Compactions),
			ModelContext:    t.ModelContext,
		}
		if assistantIdx >= 2 && assistantIdx-2 < len(t.Messages) && t.Messages[assistantIdx-2].Role == "assistant" {
			turnHistory.PreviousMessage = t.Messages[assistantIdx-2]
		}
		app.mu.Unlock()

		req := InferenceChatRequest{Model: modelId}
		if reasoningEffort != "" {
			req.ReasoningEffort = util.OptValue(reasoningEffort)
		}
		app.runAgentLoop(turnCtx, turn, req, &turnHistory, attachments)
	}()
}

func (app *InferencePlaygroundApp) addUsageToThreadLocked(thread *playgroundChatThread, usage InferenceChatUsage) {
	if usage.PromptTokens == 0 && usage.CompletionTokens == 0 && usage.TotalTokens == 0 {
		return
	}
	var cached int64
	if usage.PromptTokensDetails.Present {
		cached = int64(usage.PromptTokensDetails.Value.CachedTokens)
	}
	thread.Usage.Input += int64(usage.PromptTokens)
	thread.Usage.CachedInput += cached
	thread.Usage.Output += int64(usage.CompletionTokens)
	thread.Usage.Reported++
	thread.LastQuery = InferencePlaygroundTokenUsage{
		Input:       int64(usage.PromptTokens),
		CachedInput: cached,
		Output:      int64(usage.CompletionTokens),
		Reported:    1,
	}
	thread.Dirty = true
}

func (app *InferencePlaygroundApp) applyStreamingDelta(threadId string, assistantIdx int, isReasoning bool, delta string, outputTokens int64, modelId string, startedAt int64) {
	app.mu.Lock()
	defer app.mu.Unlock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIdx < 0 || assistantIdx >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIdx]
	if msg.ModelName == "" {
		msg.ModelName = modelId
	}
	if msg.StartedAt == 0 {
		msg.StartedAt = startedAt
	}
	if msg.FirstTokenAt == 0 {
		msg.FirstTokenAt = time.Now().UnixMilli()
	}
	if outputTokens > msg.OutputTokens {
		msg.OutputTokens = outputTokens
	}

	if isReasoning {
		msg.Reasoning += delta
		partIdx := len(msg.Parts) - 1
		if partIdx < 0 || msg.Parts[partIdx].Kind != "thinking" || msg.Parts[partIdx].Status != "running" {
			msg.Parts = append(msg.Parts, playgroundChatMessagePart{
				Kind:    "thinking",
				Summary: "Thinking...",
				Body:    delta,
				Open:    true,
				Status:  "running",
			})
			partIdx = len(msg.Parts) - 1
			app.hubBroadcastMessagePartLocked(threadId, assistantIdx, partIdx, false, msg.Parts[partIdx])
		} else {
			msg.Parts[partIdx].Body += delta
			app.hubBroadcastReasoningDeltaLocked(threadId, assistantIdx, partIdx, msg.OutputTokens, delta)
		}
	} else {
		msg.Content += delta
		for i := range msg.Parts {
			if msg.Parts[i].Kind == "thinking" && msg.Parts[i].Status == "running" {
				msg.Parts[i].Status = "completed"
				msg.Parts[i].Summary = "Thought process"
				msg.Parts[i].Open = false
				app.hubBroadcastMessagePartLocked(threadId, assistantIdx, i, true, msg.Parts[i])
			}
		}
		partIdx := len(msg.Parts) - 1
		if partIdx < 0 || msg.Parts[partIdx].Kind != "text" || msg.Parts[partIdx].Status != "running" {
			msg.Parts = append(msg.Parts, playgroundChatMessagePart{
				Kind:   "text",
				Text:   delta,
				Status: "running",
			})
			partIdx = len(msg.Parts) - 1
			app.hubBroadcastMessagePartLocked(threadId, assistantIdx, partIdx, false, msg.Parts[partIdx])
		} else {
			msg.Parts[partIdx].Text += delta
			app.hubBroadcastTextDeltaLocked(threadId, assistantIdx, partIdx, msg.OutputTokens, delta)
		}
	}
	thread.Dirty = true
}

func (app *InferencePlaygroundApp) sealRunningStreamingParts(threadId string, assistantIdx int) {
	app.mu.Lock()
	defer app.mu.Unlock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIdx < 0 || assistantIdx >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIdx]
	for i := range msg.Parts {
		if msg.Parts[i].Status == "running" && (msg.Parts[i].Kind == "thinking" || msg.Parts[i].Kind == "text") {
			msg.Parts[i].Status = "completed"
			if msg.Parts[i].Kind == "thinking" {
				msg.Parts[i].Summary = "Thought process"
				msg.Parts[i].Open = false
			}
			app.hubBroadcastMessagePartLocked(threadId, assistantIdx, i, true, msg.Parts[i])
		}
	}
}

func (app *InferencePlaygroundApp) appendThreadAssistantPart(threadId string, assistantIdx int, part playgroundChatMessagePart, modelId string, startedAt int64) {
	app.mu.Lock()
	defer app.mu.Unlock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIdx < 0 || assistantIdx >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIdx]
	if msg.ModelName == "" {
		msg.ModelName = modelId
	}
	if msg.StartedAt == 0 {
		msg.StartedAt = startedAt
	}
	if part.Kind == "tool" && part.Status != "running" {
		matchIdx := -1
		for i := len(msg.Parts) - 1; i >= 0; i-- {
			if msg.Parts[i].Kind == "tool" && msg.Parts[i].Status == "running" && msg.Parts[i].ToolName == part.ToolName {
				if msg.Parts[i].Text == part.Text {
					matchIdx = i
					break
				}
				if matchIdx < 0 {
					matchIdx = i
				}
			}
		}
		if matchIdx >= 0 {
			msg.Parts[matchIdx] = part
			thread.Revision++
			thread.Dirty = true
			app.hubBroadcastMessagePartLocked(threadId, assistantIdx, matchIdx, true, part)
			return
		}
	}
	msg.Parts = append(msg.Parts, part)
	thread.Revision++
	thread.Dirty = true
	app.hubBroadcastMessagePartLocked(threadId, assistantIdx, len(msg.Parts)-1, false, part)
}

func (app *InferencePlaygroundApp) updateThreadAssistant(
	threadId string,
	assistantIdx int,
	content string,
	reasoning string,
	modelId string,
	startedAt int64,
	firstTokenAt int64,
	finishedAt int64,
	outputTokens int64,
	generationMs int64,
) {
	app.finishThreadAssistant(threadId, assistantIdx, content, reasoning, modelId, startedAt, firstTokenAt, finishedAt, outputTokens, generationMs, nil)
}

func (app *InferencePlaygroundApp) finishThreadAssistant(
	threadId string,
	assistantIdx int,
	content string,
	reasoning string,
	modelId string,
	startedAt int64,
	firstTokenAt int64,
	finishedAt int64,
	outputTokens int64,
	generationMs int64,
	promptCache *playgroundPromptCacheStatus,
) {
	app.mu.Lock()
	defer app.mu.Unlock()
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || assistantIdx < 0 || assistantIdx >= len(thread.Messages) {
		return
	}
	msg := &thread.Messages[assistantIdx]
	msg.PromptCache = promptCache
	msg.Content = content
	if reasoning != "" {
		msg.Reasoning = reasoning
	}
	if modelId != "" {
		msg.ModelName = modelId
	}
	if startedAt > 0 {
		msg.StartedAt = startedAt
	}
	if firstTokenAt > 0 {
		msg.FirstTokenAt = firstTokenAt
	}
	if finishedAt > 0 {
		msg.FinishedAt = finishedAt
		msg.GeneratedAt = finishedAt
	}
	if outputTokens > 0 {
		msg.OutputTokens = outputTokens
	}
	if generationMs > 0 {
		msg.GenerationMs = generationMs
	}
	hasText := false
	for i := range msg.Parts {
		if msg.Parts[i].Status == "running" {
			msg.Parts[i].Status = "completed"
			if msg.Parts[i].Kind == "thinking" {
				msg.Parts[i].Summary = "Thought process"
				msg.Parts[i].Open = false
			}
		}
		if msg.Parts[i].Kind == "text" {
			hasText = true
		}
	}
	if !hasText && strings.TrimSpace(content) != "" {
		msg.Parts = append(msg.Parts, playgroundChatMessagePart{Kind: "text", Text: content, Status: "completed"})
	}
	thread.Revision++
	thread.UpdatedAt = time.Now().UnixMilli()
	thread.Dirty = true
	app.threadOrderInsertLocked(threadId)
	app.hubBroadcastMessageFinishLocked(threadId, thread.Revision, assistantIdx, *msg)
}

func playgroundBuildUserMessageParts(prompt string, attachments []playgroundChatAttachment) []playgroundChatMessagePart {
	var parts []playgroundChatMessagePart
	if prompt != "" {
		parts = append(parts, playgroundChatMessagePart{Kind: "text", Text: prompt})
	}
	for _, att := range attachments {
		switch att.Kind {
		case "image":
			parts = append(parts, playgroundChatMessagePart{
				Kind:     "image",
				FileName: att.FileName,
				Url:      att.Url,
				ImageId:  att.AttachmentId,
			})
		case "audio":
			parts = append(parts, playgroundChatMessagePart{
				Kind:     "audio",
				FileName: att.FileName,
				Url:      att.Url,
				FileId:   att.AttachmentId,
			})
		default:
			parts = append(parts, playgroundChatMessagePart{
				Kind:     "attachment",
				FileName: att.FileName,
				Text:     att.Text,
				FileId:   att.AttachmentId,
			})
		}
	}
	return parts
}

func playgroundChatMessageParts(content string, reasoning string) []playgroundChatMessagePart {
	var parts []playgroundChatMessagePart
	if strings.TrimSpace(reasoning) != "" {
		parts = append(parts, playgroundChatMessagePart{
			Kind:    "thinking",
			Summary: "Thought process",
			Body:    reasoning,
			Status:  "completed",
		})
	}
	if strings.TrimSpace(content) != "" {
		parts = append(parts, playgroundChatMessagePart{
			Kind:   "text",
			Text:   content,
			Status: "completed",
		})
	}
	return parts
}

func playgroundDeriveThreadTitle(prompt string, attachments []playgroundChatAttachment) string {
	title := strings.Join(strings.Fields(strings.TrimSpace(prompt)), " ")
	if title == "" && len(attachments) > 0 {
		title = strings.TrimSpace(attachments[0].FileName)
	}
	if title == "" {
		return "New thread"
	}
	runes := []rune(title)
	if len(runes) > 64 {
		return string(runes[:64]) + "..."
	}
	return title
}

func playgroundMostRecentMessageModel(messages []playgroundChatMessage) string {
	for i := len(messages) - 1; i >= 0; i-- {
		if m := strings.TrimSpace(messages[i].ModelName); m != "" {
			return m
		}
	}
	return ""
}

func playgroundTokenUsageIsZero(u InferencePlaygroundTokenUsage) bool {
	return u.Input == 0 && u.CachedInput == 0 && u.Output == 0 && u.Reported == 0
}

func playgroundMessageIsAttachmentOnly(msg playgroundChatMessage) bool {
	if len(msg.Parts) == 1 {
		kind := msg.Parts[0].Kind
		return kind == "image" || kind == "video" || kind == "audio" || kind == "attachment"
	}
	return false
}

func playgroundInferenceContent(msg playgroundChatMessage) InferenceChatMessageContent {
	if len(msg.Parts) == 1 {
		part := msg.Parts[0]
		if part.Kind == "image" || part.Kind == "video" || part.Kind == "audio" {
			cp := InferenceChatContentPart{Type: part.Kind + "_url"}
			switch part.Kind {
			case "image":
				cp.ImageUrl = &InferenceChatUrl{Url: part.Url}
			case "video":
				cp.VideoUrl = &InferenceChatUrl{Url: part.Url}
			case "audio":
				cp.AudioUrl = &InferenceChatUrl{Url: part.Url}
			}
			return InferenceChatMessageContent{Parts: []InferenceChatContentPart{cp}}
		}
	}
	if msg.Role == "assistant" {
		if records := playgroundToolHistorySourceRecords(msg.Parts); records != "" {
			return inferenceChatTextContent(msg.Content + records)
		}
	}
	return inferenceChatTextContent(msg.Content)
}
