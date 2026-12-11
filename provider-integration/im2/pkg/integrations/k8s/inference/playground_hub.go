package inference

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	ws "github.com/gorilla/websocket"
	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundWireVersion     = 9
	playgroundWireHeaderBytes = 9
	playgroundWireMaxPayload  = 16 * 1024 * 1024

	playgroundOpHello                      uint8 = 0x01
	playgroundOpThreadOpen                 uint8 = 0x10
	playgroundOpThreadCreate               uint8 = 0x11
	playgroundOpThreadRename               uint8 = 0x12
	playgroundOpThreadDelete               uint8 = 0x13
	playgroundOpThreadSend                 uint8 = 0x14
	playgroundOpThreadStop                 uint8 = 0x15
	playgroundOpThreadRegenerate           uint8 = 0x16
	playgroundOpThreadTranscribeAttachment uint8 = 0x17
	playgroundOpApprovalRespond            uint8 = 0x18
	playgroundOpInternetRespond            uint8 = 0x19
	playgroundOpWorkspaceAttach            uint8 = 0x1A
	playgroundOpWorkspaceRefresh           uint8 = 0x1C
	playgroundOpTaskStop                   uint8 = 0x1D
	playgroundOpTasksRefresh               uint8 = 0x1E

	playgroundOpRpcAttachmentCreate             uint8 = 0x30
	playgroundOpRpcAttachmentChunk              uint8 = 0x31
	playgroundOpRpcAttachmentDelete             uint8 = 0x32
	playgroundOpRpcAttachmentConvert            uint8 = 0x33
	playgroundOpRpcWorkspaceSuggestFolder       uint8 = 0x34
	playgroundOpRpcThreadSummariesPage          uint8 = 0x35
	playgroundOpRpcWorkbenchSave                uint8 = 0x36
	playgroundOpRpcWorkbenchDelete              uint8 = 0x37
	playgroundOpRpcWorkbenchGetInitScript       uint8 = 0x38
	playgroundOpRpcWorkbenchUpdateInitScript    uint8 = 0x39
	playgroundOpRpcWorkspaceExposePort          uint8 = 0x3A
	playgroundOpRpcWorkspaceClosePort           uint8 = 0x3B
	playgroundOpRpcCustomizationList            uint8 = 0x3C
	playgroundOpRpcCustomizationReadFile        uint8 = 0x3D
	playgroundOpRpcCustomizationSaveFile        uint8 = 0x3E
	playgroundOpRpcCustomizationDeleteFile      uint8 = 0x3F
	playgroundOpRpcCustomizationEnsureSkillsDir uint8 = 0x40

	playgroundOpHelloAck         uint8 = 0x81
	playgroundOpAuthError        uint8 = 0x82
	playgroundOpRpcOk            uint8 = 0x83
	playgroundOpRpcErr           uint8 = 0x84
	playgroundOpTextDelta        uint8 = 0x90
	playgroundOpReasoningDelta   uint8 = 0x91
	playgroundOpThreadOpened     uint8 = 0x92
	playgroundOpThreadSummary    uint8 = 0x93
	playgroundOpThreadRemoved    uint8 = 0x94
	playgroundOpMessageAppend    uint8 = 0x95
	playgroundOpMessagePart      uint8 = 0x96
	playgroundOpMessageFinish    uint8 = 0x97
	playgroundOpMessagesTruncate uint8 = 0x98
	playgroundOpUsageUpdate      uint8 = 0x99
	playgroundOpCompactionStatus uint8 = 0x9A
	playgroundOpCompactionAdded  uint8 = 0x9B
	playgroundOpWorkspaceStatus  uint8 = 0x9C
	playgroundOpApprovalUpdate   uint8 = 0x9D
	playgroundOpInternetUpdate   uint8 = 0x9E
	playgroundOpWorkbenchUpsert  uint8 = 0x9F
	playgroundOpWorkbenchRemoved uint8 = 0xA0
	playgroundOpThreadNotice     uint8 = 0xA1
	playgroundOpThreadLoading    uint8 = 0xA2
	playgroundOpTasksUpdate      uint8 = 0xA3

	playgroundOpPing uint8 = 0xFE
	playgroundOpPong uint8 = 0xFF

	playgroundHubIdleTimeout      = 15 * time.Minute
	playgroundHubMaxConnsOwner    = 16
	playgroundHubMaxConcurrentRpc = 8
	playgroundHubRingMaxEvents    = 2048
	playgroundHubRingMaxBytes     = 4 * 1024 * 1024
	playgroundWsSendQueueCap      = 512
	playgroundWsPingInterval      = 25 * time.Second
	playgroundWsWriteDeadline     = 10 * time.Second
	playgroundWsReadTimeout       = 70 * time.Second
	playgroundWsHelloTimeout      = 15 * time.Second
)

type playgroundWireFrame struct {
	Op      uint8
	Seq     uint32
	ReqId   uint32
	Payload []byte
}

type playgroundRingEvent struct {
	seq      uint32
	threadId string
	frame    []byte
}

type playgroundWsConn struct {
	conn           *ws.Conn
	send           chan []byte
	done           chan struct{}
	rpcSem         chan struct{}
	activeThreadId string
	closeOnce      sync.Once
}

func (c *playgroundWsConn) enqueue(frame []byte) bool {
	select {
	case <-c.done:
		return false
	default:
	}
	select {
	case c.send <- frame:
		return true
	case <-c.done:
		return false
	default:
		go c.close()
		return false
	}
}

func (c *playgroundWsConn) close() {
	c.closeOnce.Do(func() {
		_ = c.conn.Close()
		close(c.done)
	})
}

type playgroundWireUsage struct {
	Input       int64 `json:"input"`
	CachedInput int64 `json:"cachedInput"`
	Output      int64 `json:"output"`
	Reported    int64 `json:"reported"`
}

type playgroundWirePart struct {
	Kind                   string `json:"kind"`
	Text                   string `json:"text"`
	Summary                string `json:"summary"`
	Body                   string `json:"body"`
	Open                   bool   `json:"open"`
	FileName               string `json:"fileName"`
	Url                    string `json:"url"`
	ToolName               string `json:"toolName"`
	Status                 string `json:"status"`
	ImageId                string `json:"imageId"`
	ImagePath              string `json:"imagePath"`
	ModelName              string `json:"modelName"`
	Prompt                 string `json:"prompt"`
	RevisedPrompt          string `json:"revisedPrompt"`
	FileId                 string `json:"fileId"`
	FilePath               string `json:"filePath"`
	TranscriptPath         string `json:"transcriptPath"`
	TranscriptUrl          string `json:"transcriptUrl"`
	TranscriptionFormat    string `json:"transcriptionFormat"`
	AudioMilliseconds      int64  `json:"audioMilliseconds"`
	WorkspacePath          string `json:"workspacePath"`
	WorkspaceContainerPath string `json:"workspaceContainerPath"`
	WorkspaceMimeType      string `json:"workspaceMimeType"`
	InterfaceName          string `json:"interfaceName"`
	InterfaceJobId         string `json:"interfaceJobId"`
	InterfacePort          int    `json:"interfacePort"`
	InterfaceTLS           bool   `json:"interfaceTls"`
	InterfacePath          string `json:"interfacePath"`
}

type playgroundWireMessage struct {
	Role                string                        `json:"role"`
	Content             string                        `json:"content"`
	Synthetic           bool                          `json:"synthetic"`
	Reasoning           string                        `json:"reasoning"`
	Parts               []playgroundWirePart          `json:"parts"`
	GeneratedAt         int64                         `json:"generatedAt"`
	ModelName           string                        `json:"modelName"`
	StartedAt           int64                         `json:"startedAt"`
	FirstTokenAt        int64                         `json:"firstTokenAt"`
	FinishedAt          int64                         `json:"finishedAt"`
	OutputTokens        int64                         `json:"outputTokens"`
	GenerationMs        int64                         `json:"generationMs"`
	PromptCache         *playgroundPromptCacheDetails `json:"promptCache,omitempty"`
	MessageIndex        int64                         `json:"messageIndex"`
	ImageReference      string                        `json:"imageReference,omitempty"`
	DirectImage         bool                          `json:"directImage"`
	AudioReference      string                        `json:"audioReference,omitempty"`
	DirectTranscription bool                          `json:"directTranscription"`
}

func playgroundWirePromptCache(status *playgroundPromptCacheStatus) *playgroundPromptCacheDetails {
	if status == nil || (len(status.ResetReasons) == 0 && status.Usage == nil && status.Drop == nil) {
		return nil
	}
	return &status.playgroundPromptCacheDetails
}

type playgroundWireModelSummary struct {
	Name                   string                 `json:"name"`
	Title                  string                 `json:"title"`
	Capabilities           []InferenceCapability  `json:"capabilities"`
	DefaultFor             []InferenceCapability  `json:"defaultFor"`
	ReasoningEfforts       []InferenceModelOption `json:"reasoningEfforts"`
	DefaultReasoningEffort string                 `json:"defaultReasoningEffort"`
	ContextWindow          int                    `json:"contextWindow"`
	DisableTools           bool                   `json:"disableTools"`
}

type playgroundWireCatalog struct {
	Hash                 string                       `json:"hash"`
	ProviderId           string                       `json:"providerId"`
	ImageGenerationModel string                       `json:"imageGenerationModel"`
	ImageEditModel       string                       `json:"imageEditModel"`
	TranscriptionModel   string                       `json:"transcriptionModel"`
	Models               []playgroundWireModelSummary `json:"models"`
}

type playgroundWireWorkbench struct {
	Id                      string  `json:"id"`
	Name                    string  `json:"name"`
	FolderPath              string  `json:"folderPath"`
	ProviderId              string  `json:"providerId"`
	AppName                 string  `json:"appName"`
	AppVersion              string  `json:"appVersion"`
	MinCpu                  float64 `json:"minCpu"`
	MinMemoryGb             float64 `json:"minMemoryGb"`
	TimeAllocationHours     int     `json:"timeAllocationHours"`
	InitScriptPath          string  `json:"initScriptPath"`
	JobId                   string  `json:"jobId"`
	CreatedAt               int64   `json:"createdAt"`
	UpdatedAt               int64   `json:"updatedAt"`
	JobState                string  `json:"jobState"`
	JobExpiresAtMs          int64   `json:"jobExpiresAtMs"`
	InternetAccess          string  `json:"internetAccess"`
	InternetAccessRequested bool    `json:"internetAccessRequested"`
	AllowExposePorts        bool    `json:"allowExposePorts"`
}

type playgroundWireThreadSummary struct {
	Id                 string `json:"id"`
	Title              string `json:"title"`
	UpdatedAt          int64  `json:"updatedAt"`
	WorkbenchId        string `json:"workbenchId"`
	WorkspaceJobId     string `json:"workspaceJobId"`
	RunState           string `json:"runState"`
	Loading            bool   `json:"loading"`
	HasPendingApproval bool   `json:"hasPendingApproval"`
}

type playgroundWireThreadGroup struct {
	WorkbenchId string `json:"workbenchId"`
	ThreadCount int    `json:"threadCount"`
	Next        string `json:"next"`
}

type playgroundWireThreadPage struct {
	WorkbenchId string                        `json:"workbenchId"`
	Threads     []playgroundWireThreadSummary `json:"threads"`
	Next        string                        `json:"next"`
	Total       int                           `json:"total"`
}

type playgroundWireThreadDetail struct {
	Id                 string                        `json:"id"`
	Title              string                        `json:"title"`
	Revision           int64                         `json:"revision"`
	UpdatedAt          int64                         `json:"updatedAt"`
	WorkbenchId        string                        `json:"workbenchId"`
	ModelId            string                        `json:"modelId"`
	RunState           string                        `json:"runState"`
	Loading            bool                          `json:"loading"`
	SessionUsage       playgroundWireUsage           `json:"sessionUsage"`
	LastQuery          playgroundWireUsage           `json:"lastQuery"`
	Messages           []playgroundWireMessage       `json:"messages"`
	Compactions        []playgroundCompactionRecord  `json:"compactions"`
	Compacting         bool                          `json:"compacting"`
	CompactionStatus   string                        `json:"compactionStatus"`
	Workspace          playgroundWorkspaceStatus     `json:"workspace"`
	PendingApproval    *playgroundPendingApproval    `json:"pendingApproval"`
	InternetPermission *playgroundInternetPermission `json:"internetPermission"`
	ParentThreadId     string                        `json:"parentThreadId"`
	SubagentMode       string                        `json:"subagentMode"`
	SubagentStatus     string                        `json:"subagentStatus"`
	Tasks              []playgroundThreadTask        `json:"tasks"`
}

type playgroundWireHello struct {
	Version         int    `json:"version"`
	SessionToken    string `json:"sessionToken"`
	HubEpoch        string `json:"hubEpoch"`
	LastSeq         uint32 `json:"lastSeq"`
	ActiveThreadId  string `json:"activeThreadId"`
	ActiveThreadRev int64  `json:"activeThreadRev"`
	CatalogHash     string `json:"catalogHash"`
}

type playgroundWireHelloAck struct {
	HubEpoch         string                        `json:"hubEpoch"`
	CurrentSeq       uint32                        `json:"currentSeq"`
	Replayed         bool                          `json:"replayed"`
	Catalog          *playgroundWireCatalog        `json:"catalog"`
	Workbenches      []playgroundWireWorkbench     `json:"workbenches"`
	ThreadSummaries  []playgroundWireThreadSummary `json:"threadSummaries"`
	ThreadGroups     []playgroundWireThreadGroup   `json:"threadGroups"`
	ActiveThread     *playgroundWireThreadDetail   `json:"activeThread"`
	LoadingThreadIds []string                      `json:"loadingThreadIds"`
}

var (
	playgroundHubsMu sync.Mutex
	playgroundHubs   = map[string]*InferencePlaygroundApp{}
)

func playgroundHubKeyFor(owner orcapi.ResourceOwner) string {
	return owner.CreatedBy + "\x00" + owner.Project.Value
}

func playgroundRandomEpoch() uint64 {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return uint64(time.Now().UnixNano())
	}
	v := binary.BigEndian.Uint64(raw[:])
	if v == 0 {
		v = 1
	}
	return v
}

func playgroundHubAcquire(owner orcapi.ResourceOwner) *InferencePlaygroundApp {
	key := playgroundHubKeyFor(owner)
	playgroundHubsMu.Lock()
	hub, ok := playgroundHubs[key]
	if !ok {
		ctx, cancel := context.WithCancel(context.Background())
		hub = InferencePlayground(owner)
		hub.hubKey = key
		hub.hubEpoch = playgroundRandomEpoch()
		hub.hubCtx = ctx
		hub.hubCancel = cancel
		playgroundHubs[key] = hub
	}
	playgroundHubsMu.Unlock()
	hub.OnInit()
	return hub
}

func playgroundHubBroadcastJobWorkspaceStatus(jobId string) {
	jobId = strings.TrimSpace(jobId)
	if jobId == "" {
		return
	}
	playgroundHubsMu.Lock()
	hubs := make([]*InferencePlaygroundApp, 0, len(playgroundHubs))
	for _, h := range playgroundHubs {
		hubs = append(hubs, h)
	}
	playgroundHubsMu.Unlock()

	for _, hub := range hubs {
		hub.mu.Lock()
		for i := range hub.Threads {
			if hub.Threads[i].Workspace != nil && hub.Threads[i].Workspace.JobId == jobId {
				hub.hubBroadcastWorkspaceStatusLocked(hub.Threads[i].Id)
			}
		}
		for i := range hub.Workbenches {
			if hub.Workbenches[i].JobId == jobId {
				hub.hubBroadcastWorkbenchUpsertLocked(hub.Workbenches[i])
			}
		}
		hub.mu.Unlock()
	}
}

func (app *InferencePlaygroundApp) hubScheduleIdleLocked() {
	busy := len(app.conns) > 0 || len(app.LoadingThreadIds) > 0 || app.playgroundHasRunningCompactionLocked() || app.hasRunningSubagentsLocked()
	if busy {
		if app.idleTimer != nil {
			app.idleTimer.Stop()
			app.idleTimer = nil
		}
		return
	}
	if app.idleTimer != nil {
		app.idleTimer.Reset(playgroundHubIdleTimeout)
		return
	}
	app.idleTimer = time.AfterFunc(playgroundHubIdleTimeout, func() {
		playgroundHubsMu.Lock()
		app.mu.Lock()
		stillIdle := len(app.conns) == 0 && len(app.LoadingThreadIds) == 0 && !app.playgroundHasRunningCompactionLocked() && !app.hasRunningSubagentsLocked()
		if !stillIdle {
			app.idleTimer = nil
			app.mu.Unlock()
			playgroundHubsMu.Unlock()
			return
		}
		delete(playgroundHubs, app.hubKey)
		muxes := make([]*playgroundPodMux, 0, len(app.podMuxByJob))
		for k, m := range app.podMuxByJob {
			muxes = append(muxes, m)
			delete(app.podMuxByJob, k)
		}
		app.idleTimer = nil
		cancel := app.hubCancel
		app.mu.Unlock()
		playgroundHubsMu.Unlock()

		for _, m := range muxes {
			m.close()
		}
		app.flushDirtyThreads()
		if cancel != nil {
			cancel()
		}
	})
}

func playgroundWireEncodeRaw(op uint8, seq uint32, reqId uint32, payload []byte) []byte {
	buf := util.NewBuffer(bytes.NewBuffer(make([]byte, 0, playgroundWireHeaderBytes+len(payload))))
	buf.WriteU8(op)
	buf.WriteU32(seq)
	buf.WriteU32(reqId)
	if len(payload) > 0 {
		buf.WriteBytes(payload)
	}
	return buf.Bytes()
}

func playgroundWireEncodeJSON(op uint8, seq uint32, reqId uint32, v any) []byte {
	var payload []byte
	if v != nil {
		payload, _ = json.Marshal(v)
	}
	return playgroundWireEncodeRaw(op, seq, reqId, payload)
}

func playgroundWireDecodeFrame(data []byte) (playgroundWireFrame, error) {
	if len(data) < playgroundWireHeaderBytes || len(data) > playgroundWireMaxPayload+playgroundWireHeaderBytes {
		return playgroundWireFrame{}, errors.New("invalid frame size")
	}
	buf := util.NewBufferBytes(data[:playgroundWireHeaderBytes])
	op := buf.ReadU8()
	seq := buf.ReadU32()
	reqId := buf.ReadU32()
	return playgroundWireFrame{
		Op:      op,
		Seq:     seq,
		ReqId:   reqId,
		Payload: data[playgroundWireHeaderBytes:],
	}, nil
}

func playgroundWireDecodeJSON[T any](payload []byte) (T, error) {
	var out T
	if len(payload) == 0 {
		return out, nil
	}
	err := json.Unmarshal(payload, &out)
	return out, err
}

func playgroundWireUsageFrom(u InferencePlaygroundTokenUsage) playgroundWireUsage {
	return playgroundWireUsage{Input: u.Input, CachedInput: u.CachedInput, Output: u.Output, Reported: u.Reported}
}

func playgroundWirePartFrom(p playgroundChatMessagePart) playgroundWirePart {
	return playgroundWirePart{
		Kind: p.Kind, Text: p.Text, Summary: p.Summary, Body: p.Body, Open: p.Open,
		FileName: p.FileName, Url: p.Url, ToolName: p.ToolName, Status: p.Status,
		ImageId: p.ImageId, ImagePath: p.ImagePath, ModelName: p.ModelName, Prompt: p.Prompt,
		RevisedPrompt: p.RevisedPrompt, FileId: p.FileId, FilePath: p.FilePath,
		TranscriptPath: p.TranscriptPath, TranscriptUrl: p.TranscriptUrl,
		TranscriptionFormat: p.TranscriptionFormat, AudioMilliseconds: p.AudioMilliseconds,
		WorkspacePath: p.WorkspacePath, WorkspaceContainerPath: p.WorkspaceContainerPath,
		WorkspaceMimeType: p.WorkspaceMimeType, InterfaceName: p.InterfaceName,
		InterfaceJobId: p.InterfaceJobId, InterfacePort: p.InterfacePort,
		InterfaceTLS: p.InterfaceTLS, InterfacePath: p.InterfacePath,
	}
}

func playgroundWireWorkbenchFrom(wb playgroundWorkbench) playgroundWireWorkbench {
	state := ""
	var expiresMs int64
	if wb.JobId != "" {
		if job, ok := ctrl.JobRetrieve(wb.JobId); ok && job != nil {
			state = string(job.Status.State)
			if rt := shared.ComputeRunningTime(job); rt.TimeRemaining.Present && job.Status.State == orcapi.JobStateRunning {
				expiresMs = time.Now().Add(rt.TimeRemaining.Value).UnixMilli()
			}
		}
	}
	return playgroundWireWorkbench{
		Id: wb.Id, Name: wb.Name, FolderPath: wb.FolderPath, ProviderId: wb.ProviderId,
		AppName: wb.AppName, AppVersion: wb.AppVersion, MinCpu: wb.MinCpu, MinMemoryGb: wb.MinMemoryGb,
		TimeAllocationHours: wb.TimeAllocationHours, InitScriptPath: wb.InitScriptPath, JobId: wb.JobId,
		CreatedAt: wb.CreatedAt, UpdatedAt: wb.UpdatedAt, JobState: state, JobExpiresAtMs: expiresMs,
		InternetAccess:          playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess),
		InternetAccessRequested: wb.InternetAccessRequested, AllowExposePorts: wb.AllowExposePorts,
	}
}

func (app *InferencePlaygroundApp) hubCatalogLocked() playgroundWireCatalog {
	models := make([]playgroundWireModelSummary, 0, len(app.Models))
	for _, m := range app.Models {
		cw := 0
		if m.ContextWindow != nil {
			cw = *m.ContextWindow
		}
		models = append(models, playgroundWireModelSummary{
			Name:                   m.Name,
			Title:                  m.Title,
			Capabilities:           util.NonNilSlice(m.Capabilities),
			DefaultFor:             util.NonNilSlice(m.DefaultFor),
			ReasoningEfforts:       util.NonNilSlice(m.ReasoningEfforts),
			DefaultReasoningEffort: m.DefaultReasoningEffort,
			ContextWindow:          cw,
			DisableTools:           m.ChatSettings.DisableTools,
		})
	}
	cat := playgroundWireCatalog{
		ProviderId:           cfg.Provider.Id,
		ImageGenerationModel: app.ImageGenerationModel,
		ImageEditModel:       app.ImageEditModel,
		TranscriptionModel:   app.TranscriptionModel,
		Models:               models,
	}
	raw, _ := json.Marshal(cat)
	sum := sha256.Sum256(raw)
	cat.Hash = hex.EncodeToString(sum[:8])
	return cat
}

func (app *InferencePlaygroundApp) hubThreadSummaryLocked(t *playgroundChatThread) playgroundWireThreadSummary {
	jobId := ""
	if t.Workspace != nil {
		jobId = t.Workspace.JobId
	}
	if jobId == "" {
		jobId = t.WorkspaceJobId
	}
	return playgroundWireThreadSummary{
		Id:                 t.Id,
		Title:              t.Title,
		UpdatedAt:          t.UpdatedAt,
		WorkbenchId:        t.WorkbenchId,
		WorkspaceJobId:     jobId,
		RunState:           t.RunState,
		Loading:            slices.Contains(app.LoadingThreadIds, t.Id),
		HasPendingApproval: t.PendingApproval.Active,
	}
}

func (app *InferencePlaygroundApp) hubInitialThreadPagesLocked(pageSize int) ([]playgroundWireThreadGroup, []playgroundWireThreadSummary) {
	if pageSize <= 0 {
		pageSize = playgroundThreadInitialPage
	}

	type groupState struct {
		workbenchId string
		threadCount int
		latest      int64
		page        []*playgroundChatThread
	}
	groups := map[string]*groupState{}
	var order []string
	for _, id := range app.ThreadOrder {
		thread, ok := app.threadByIdLocked(id)
		if !ok {
			continue
		}
		group, ok := groups[thread.WorkbenchId]
		if !ok {
			group = &groupState{workbenchId: thread.WorkbenchId, latest: thread.UpdatedAt}
			groups[thread.WorkbenchId] = group
			order = append(order, thread.WorkbenchId)
		}
		group.threadCount++
		if len(group.page) < pageSize {
			group.page = append(group.page, thread)
		}
	}
	sort.SliceStable(order, func(i, j int) bool {
		a := groups[order[i]]
		b := groups[order[j]]
		if a.latest != b.latest {
			return a.latest > b.latest
		}
		return a.workbenchId < b.workbenchId
	})

	groupResult := make([]playgroundWireThreadGroup, 0, len(order))
	summaries := make([]playgroundWireThreadSummary, 0, len(order)*pageSize)
	for _, workbenchId := range order {
		group := groups[workbenchId]
		next := ""
		if group.threadCount > len(group.page) && len(group.page) > 0 {
			last := group.page[len(group.page)-1]
			next = playgroundThreadPageKey(last.UpdatedAt, last.Id)
		}
		groupResult = append(groupResult, playgroundWireThreadGroup{
			WorkbenchId: group.workbenchId,
			ThreadCount: group.threadCount,
			Next:        next,
		})
		for _, thread := range group.page {
			summaries = append(summaries, app.hubThreadSummaryLocked(thread))
		}
	}
	return groupResult, summaries
}

func (app *InferencePlaygroundApp) hubThreadPageLocked(workbenchId string, next string, itemsPerPage int) playgroundWireThreadPage {
	limit := playgroundThreadPageLimit(itemsPerPage)
	cursorUpdatedAt, cursorId, hasCursor := playgroundThreadPageParseKey(next)
	started := !hasCursor

	summaries := make([]playgroundWireThreadSummary, 0, limit)
	total := 0
	nextOut := ""
	pageDone := false
	var lastIncluded *playgroundChatThread
	for _, id := range app.ThreadOrder {
		thread, ok := app.threadByIdLocked(id)
		if !ok || thread.WorkbenchId != workbenchId {
			continue
		}
		total++
		if !started {
			if thread.UpdatedAt < cursorUpdatedAt || (thread.UpdatedAt == cursorUpdatedAt && thread.Id > cursorId) {
				started = true
			} else {
				continue
			}
		}
		if pageDone {
			continue
		}
		if len(summaries) < limit {
			summaries = append(summaries, app.hubThreadSummaryLocked(thread))
			lastIncluded = thread
			continue
		}
		nextOut = playgroundThreadPageKey(lastIncluded.UpdatedAt, lastIncluded.Id)
		pageDone = true
	}
	return playgroundWireThreadPage{
		WorkbenchId: workbenchId,
		Threads:     summaries,
		Next:        nextOut,
		Total:       total,
	}
}

func (app *InferencePlaygroundApp) prepareWirePart(p playgroundChatMessagePart) playgroundWirePart {
	if p.ImagePath != "" {
		if playgroundVideoPathValid(p.ImagePath) {
			p.Url = ctrl.InferencePlaygroundVideoURL(app.Owner, p.ImagePath)
		} else if playgroundImagePathValid(p.ImagePath) {
			p.Url = ctrl.InferencePlaygroundImageURL(app.Owner, p.ImagePath)
		}
	}
	if p.FilePath != "" && playgroundAssetPathValid(p.FilePath) {
		p.Url = ctrl.InferencePlaygroundFileURL(app.Owner, p.FilePath)
	}
	if p.TranscriptPath != "" && playgroundAssetPathValid(p.TranscriptPath) {
		p.TranscriptUrl = ctrl.InferencePlaygroundFileURL(app.Owner, p.TranscriptPath)
	}
	return playgroundWirePartFrom(p)
}

func (app *InferencePlaygroundApp) prepareWireMessages(src []playgroundChatMessage) []playgroundWireMessage {
	out := make([]playgroundWireMessage, 0, len(src))
	for idx, m := range src {
		parts := make([]playgroundWirePart, 0, len(m.Parts))
		for _, p := range m.Parts {
			parts = append(parts, app.prepareWirePart(p))
		}
		out = append(out, playgroundWireMessage{
			Role:                m.Role,
			Content:             m.Content,
			Synthetic:           m.Synthetic,
			Reasoning:           m.Reasoning,
			Parts:               parts,
			GeneratedAt:         m.GeneratedAt,
			ModelName:           m.ModelName,
			StartedAt:           m.StartedAt,
			FirstTokenAt:        m.FirstTokenAt,
			FinishedAt:          m.FinishedAt,
			OutputTokens:        m.OutputTokens,
			GenerationMs:        m.GenerationMs,
			PromptCache:         playgroundWirePromptCache(m.PromptCache),
			MessageIndex:        int64(idx),
			DirectImage:         m.DirectImage,
			DirectTranscription: m.DirectTranscription,
		})
	}
	return out
}

func (app *InferencePlaygroundApp) hubThreadDetailLocked(t *playgroundChatThread) playgroundWireThreadDetail {
	var approval *playgroundPendingApproval
	if t.PendingApproval.Active {
		c := t.PendingApproval
		approval = &c
	}
	var internet *playgroundInternetPermission
	if perm, ok := app.threadInternetPerm[t.Id]; ok && perm.Active {
		internet = &perm
	}
	rootId := app.rootThreadIdLocked(t.Id)
	tasks := app.playgroundTasksForThreadLocked(rootId)
	if tasks == nil {
		tasks = []playgroundThreadTask{}
	}
	compactions := t.Compactions
	if compactions == nil {
		compactions = []playgroundCompactionRecord{}
	}
	return playgroundWireThreadDetail{
		Id:                 t.Id,
		Title:              t.Title,
		Revision:           t.Revision,
		UpdatedAt:          t.UpdatedAt,
		WorkbenchId:        t.WorkbenchId,
		ModelId:            playgroundMostRecentMessageModel(t.Messages),
		RunState:           t.RunState,
		Loading:            slices.Contains(app.LoadingThreadIds, t.Id),
		SessionUsage:       playgroundWireUsageFrom(t.Usage),
		LastQuery:          playgroundWireUsageFrom(t.LastQuery),
		Messages:           app.prepareWireMessages(t.Messages),
		Compactions:        compactions,
		Compacting:         app.threadCompacting[t.Id],
		CompactionStatus:   app.threadCompactionStatus[t.Id],
		Workspace:          app.workspaceStatusForThreadLocked(t.Id),
		PendingApproval:    approval,
		InternetPermission: internet,
		ParentThreadId:     t.ParentThreadId,
		SubagentMode:       t.SubagentMode,
		SubagentStatus:     t.SubagentStatus,
		Tasks:              tasks,
	}
}

func playgroundHandleWebSocket(conn *ws.Conn, lookupSession func(token string) (orcapi.ResourceOwner, bool)) {
	_ = conn.SetReadDeadline(time.Now().Add(playgroundWsHelloTimeout))
	msgType, data, err := conn.ReadMessage()
	if err != nil || msgType != ws.BinaryMessage {
		return
	}
	frame, err := playgroundWireDecodeFrame(data)
	if err != nil || frame.Op != playgroundOpHello {
		return
	}
	hello, err := playgroundWireDecodeJSON[playgroundWireHello](frame.Payload)
	if err != nil {
		return
	}
	if hello.Version != playgroundWireVersion {
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeJSON(playgroundOpAuthError, 0, 0, map[string]any{
			"statusCode": http.StatusUpgradeRequired,
			"reason":     "Playground protocol version mismatch. Please reload the page.",
		}))
		return
	}
	owner, ok := lookupSession(hello.SessionToken)
	if !ok {
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeJSON(playgroundOpAuthError, 0, 0, map[string]any{
			"statusCode": http.StatusUnauthorized,
			"reason":     "Session expired",
		}))
		return
	}

	conn.SetReadLimit(playgroundWireMaxPayload + playgroundWireHeaderBytes)
	_ = conn.SetReadDeadline(time.Time{})

	app := playgroundHubAcquire(owner)
	app.ensureThreadLoaded(hello.ActiveThreadId)
	client := &playgroundWsConn{
		conn:           conn,
		send:           make(chan []byte, playgroundWsSendQueueCap),
		done:           make(chan struct{}),
		rpcSem:         make(chan struct{}, playgroundHubMaxConcurrentRpc),
		activeThreadId: hello.ActiveThreadId,
	}

	app.mu.Lock()
	if len(app.conns) >= playgroundHubMaxConnsOwner {
		app.mu.Unlock()
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeJSON(playgroundOpAuthError, 0, 0, map[string]any{
			"statusCode": http.StatusTooManyRequests,
			"reason":     "Too many concurrent playground connections",
		}))
		return
	}
	app.conns[client] = struct{}{}
	app.hubScheduleIdleLocked()
	ackFrame, replayFrames := app.hubBuildHelloAckLocked(client, hello)
	app.mu.Unlock()

	client.enqueue(ackFrame)
	for _, rf := range replayFrames {
		client.enqueue(rf)
	}

	go playgroundWsWriteLoop(client)
	playgroundWsReadLoop(app, client)

	app.mu.Lock()
	delete(app.conns, client)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
	client.close()
}

func playgroundWsWriteLoop(client *playgroundWsConn) {
	ticker := time.NewTicker(playgroundWsPingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-client.done:
			return
		case frame := <-client.send:
			_ = client.conn.SetWriteDeadline(time.Now().Add(playgroundWsWriteDeadline))
			if err := client.conn.WriteMessage(ws.BinaryMessage, frame); err != nil {
				client.close()
				return
			}
		case <-ticker.C:
			buf := util.NewBuffer(bytes.NewBuffer(make([]byte, 0, 8)))
			buf.WriteU64(uint64(time.Now().UnixMilli()))
			_ = client.conn.SetWriteDeadline(time.Now().Add(playgroundWsWriteDeadline))
			if err := client.conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeRaw(playgroundOpPing, 0, 0, buf.Bytes())); err != nil {
				client.close()
				return
			}
		}
	}
}

func playgroundWsReadLoop(app *InferencePlaygroundApp, client *playgroundWsConn) {
	for {
		_ = client.conn.SetReadDeadline(time.Now().Add(playgroundWsReadTimeout))
		msgType, data, err := client.conn.ReadMessage()
		if err != nil {
			return
		}
		if msgType != ws.BinaryMessage {
			continue
		}
		frame, decErr := playgroundWireDecodeFrame(data)
		if decErr != nil {
			return
		}
		app.hubHandleFrame(client, frame)
	}
}

func (app *InferencePlaygroundApp) hubBuildHelloAckLocked(client *playgroundWsConn, hello playgroundWireHello) ([]byte, [][]byte) {
	epochStr := strconv.FormatUint(app.hubEpoch, 10)
	if hello.HubEpoch == epochStr && hello.LastSeq > 0 && hello.LastSeq <= app.seq {
		var replay [][]byte
		canReplay := hello.LastSeq == app.seq
		if !canReplay && len(app.ring) > 0 && app.ring[0].seq <= hello.LastSeq+1 {
			canReplay = true
			for _, ev := range app.ring {
				if ev.seq <= hello.LastSeq {
					continue
				}
				if ev.threadId == "" || ev.threadId == client.activeThreadId {
					replay = append(replay, ev.frame)
				}
			}
		}
		if canReplay {
			ack := playgroundWireHelloAck{
				HubEpoch:         epochStr,
				CurrentSeq:       app.seq,
				Replayed:         true,
				Workbenches:      []playgroundWireWorkbench{},
				ThreadSummaries:  []playgroundWireThreadSummary{},
				ThreadGroups:     []playgroundWireThreadGroup{},
				LoadingThreadIds: util.NonNilSlice(slices.Clone(app.LoadingThreadIds)),
			}
			return playgroundWireEncodeJSON(playgroundOpHelloAck, app.seq, 0, ack), replay
		}
	}

	cat := app.hubCatalogLocked()
	var catPtr *playgroundWireCatalog
	if hello.CatalogHash != cat.Hash {
		catPtr = &cat
	}
	wbs := make([]playgroundWireWorkbench, 0, len(app.Workbenches))
	for _, wb := range app.Workbenches {
		wbs = append(wbs, playgroundWireWorkbenchFrom(wb))
	}
	threadGroups, summaries := app.hubInitialThreadPagesLocked(playgroundThreadInitialPage)
	var active *playgroundWireThreadDetail
	if hello.ActiveThreadId != "" {
		if t, ok := app.threadByIdLocked(hello.ActiveThreadId); ok {
			found := false
			for i := range summaries {
				if summaries[i].Id == t.Id {
					found = true
					break
				}
			}
			if !found {
				summaries = append(summaries, app.hubThreadSummaryLocked(t))
			}
			if !t.Loaded || hello.ActiveThreadRev <= 0 || t.Revision != hello.ActiveThreadRev {
				d := app.hubThreadDetailLocked(t)
				active = &d
			}
		}
	}
	ack := playgroundWireHelloAck{
		HubEpoch:         epochStr,
		CurrentSeq:       app.seq,
		Replayed:         false,
		Catalog:          catPtr,
		Workbenches:      wbs,
		ThreadSummaries:  summaries,
		ThreadGroups:     threadGroups,
		ActiveThread:     active,
		LoadingThreadIds: util.NonNilSlice(slices.Clone(app.LoadingThreadIds)),
	}
	return playgroundWireEncodeJSON(playgroundOpHelloAck, app.seq, 0, ack), nil
}

func (app *InferencePlaygroundApp) hubAppendRingLocked(threadId string, frame []byte) {
	app.ring = append(app.ring, playgroundRingEvent{seq: app.seq, threadId: threadId, frame: frame})
	app.ringBytes += len(frame)
	for len(app.ring) > playgroundHubRingMaxEvents || (app.ringBytes > playgroundHubRingMaxBytes && len(app.ring) > 1) {
		app.ringBytes -= len(app.ring[0].frame)
		app.ring[0] = playgroundRingEvent{}
		app.ring = app.ring[1:]
	}
}

func (app *InferencePlaygroundApp) hubEmitGlobalLocked(op uint8, v any) {
	app.seq++
	frame := playgroundWireEncodeJSON(op, app.seq, 0, v)
	app.hubAppendRingLocked("", frame)
	for conn := range app.conns {
		conn.enqueue(frame)
	}
}

func (app *InferencePlaygroundApp) hubEmitThreadRawLocked(threadId string, op uint8, payload []byte) {
	app.seq++
	frame := playgroundWireEncodeRaw(op, app.seq, 0, payload)
	app.hubAppendRingLocked(threadId, frame)
	for conn := range app.conns {
		if conn.activeThreadId == threadId {
			conn.enqueue(frame)
		}
	}
}

func (app *InferencePlaygroundApp) hubEmitThreadLocked(threadId string, op uint8, v any) {
	payload, _ := json.Marshal(v)
	app.hubEmitThreadRawLocked(threadId, op, payload)
}

func (app *InferencePlaygroundApp) hubSendRpcOk(conn *playgroundWsConn, reqId uint32, v any) {
	conn.enqueue(playgroundWireEncodeJSON(playgroundOpRpcOk, 0, reqId, v))
}

func (app *InferencePlaygroundApp) hubSendRpcErr(conn *playgroundWsConn, reqId uint32, status int, message string) {
	conn.enqueue(playgroundWireEncodeJSON(playgroundOpRpcErr, 0, reqId, map[string]any{
		"statusCode": status,
		"message":    message,
	}))
}

func (app *InferencePlaygroundApp) hubSendRpcHttpErr(conn *playgroundWsConn, reqId uint32, err *util.HttpError) {
	status := http.StatusInternalServerError
	msg := "Request failed"
	if err != nil {
		if err.StatusCode > 0 {
			status = err.StatusCode
		}
		if err.Why != "" {
			msg = err.Why
		}
	}
	app.hubSendRpcErr(conn, reqId, status, msg)
}

func (app *InferencePlaygroundApp) hubBroadcastThreadSummaryLocked(threadId string) {
	if t, ok := app.threadByIdLocked(threadId); ok && t.ParentThreadId == "" {
		app.hubEmitGlobalLocked(playgroundOpThreadSummary, app.hubThreadSummaryLocked(t))
	}
}

func (app *InferencePlaygroundApp) hubBroadcastThreadRemovedLocked(threadId string) {
	app.hubEmitGlobalLocked(playgroundOpThreadRemoved, map[string]string{"threadId": threadId})
}

func (app *InferencePlaygroundApp) hubBroadcastThreadLoadingLocked(threadId string, loading bool) {
	app.hubEmitGlobalLocked(playgroundOpThreadLoading, map[string]any{"threadId": threadId, "loading": loading})
}

func (app *InferencePlaygroundApp) hubBroadcastMessageAppendLocked(threadId string, rev int64, startIndex int, msgs []playgroundChatMessage) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessageAppend, map[string]any{
		"threadId":   threadId,
		"rev":        rev,
		"startIndex": startIndex,
		"messages":   app.prepareWireMessages(msgs),
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessagePartLocked(threadId string, msgIdx int, partIdx int, replace bool, part playgroundChatMessagePart) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessagePart, map[string]any{
		"threadId": threadId,
		"msgIdx":   msgIdx,
		"partIdx":  partIdx,
		"replace":  replace,
		"part":     app.prepareWirePart(part),
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessageFinishLocked(threadId string, rev int64, msgIdx int, msg playgroundChatMessage) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessageFinish, map[string]any{
		"threadId":     threadId,
		"rev":          rev,
		"msgIdx":       msgIdx,
		"content":      msg.Content,
		"reasoning":    msg.Reasoning,
		"firstTokenAt": msg.FirstTokenAt,
		"finishedAt":   msg.FinishedAt,
		"outputTokens": msg.OutputTokens,
		"generationMs": msg.GenerationMs,
		"promptCache":  playgroundWirePromptCache(msg.PromptCache),
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessagesTruncateLocked(threadId string, rev int64, newLen int) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessagesTruncate, map[string]any{
		"threadId": threadId,
		"rev":      rev,
		"newLen":   newLen,
	})
}

func (app *InferencePlaygroundApp) hubBroadcastDeltaLocked(op uint8, threadId string, msgIdx int, partIdx int, outputTokens int64, delta string) {
	buf := util.NewBuffer(bytes.NewBuffer(make([]byte, 0, len(threadId)+len(delta)+32)))
	buf.WriteStringVarint(threadId)
	buf.WriteUvarint(uint64(msgIdx))
	buf.WriteUvarint(uint64(partIdx))
	buf.WriteUvarint(uint64(max(int64(0), outputTokens)))
	buf.WriteBytesVarint([]byte(delta))
	app.hubEmitThreadRawLocked(threadId, op, buf.Bytes())
}

func (app *InferencePlaygroundApp) hubBroadcastTextDeltaLocked(threadId string, msgIdx int, partIdx int, outputTokens int64, delta string) {
	app.hubBroadcastDeltaLocked(playgroundOpTextDelta, threadId, msgIdx, partIdx, outputTokens, delta)
}

func (app *InferencePlaygroundApp) hubBroadcastReasoningDeltaLocked(threadId string, msgIdx int, partIdx int, outputTokens int64, delta string) {
	app.hubBroadcastDeltaLocked(playgroundOpReasoningDelta, threadId, msgIdx, partIdx, outputTokens, delta)
}

func (app *InferencePlaygroundApp) hubBroadcastUsageLocked(threadId string, session InferencePlaygroundTokenUsage, lastQuery InferencePlaygroundTokenUsage) {
	app.hubEmitThreadLocked(threadId, playgroundOpUsageUpdate, map[string]any{
		"threadId":  threadId,
		"session":   playgroundWireUsageFrom(session),
		"lastQuery": playgroundWireUsageFrom(lastQuery),
	})
}

func (app *InferencePlaygroundApp) hubBroadcastCompactionStatusLocked(threadId string) {
	app.hubEmitThreadLocked(threadId, playgroundOpCompactionStatus, map[string]any{
		"threadId":   threadId,
		"compacting": app.threadCompacting[threadId],
		"status":     app.threadCompactionStatus[threadId],
	})
}

func (app *InferencePlaygroundApp) hubBroadcastCompactionAddedLocked(threadId string, rev int64, record playgroundCompactionRecord) {
	app.hubEmitThreadLocked(threadId, playgroundOpCompactionAdded, map[string]any{
		"threadId": threadId,
		"rev":      rev,
		"record":   record,
	})
}

func (app *InferencePlaygroundApp) hubBroadcastWorkspaceStatusLocked(threadId string) {
	app.hubEmitThreadLocked(threadId, playgroundOpWorkspaceStatus, map[string]any{
		"threadId": threadId,
		"status":   app.workspaceStatusForThreadLocked(threadId),
	})
}

func (app *InferencePlaygroundApp) hubBroadcastApprovalLocked(threadId string, approval playgroundPendingApproval) {
	var ptr *playgroundPendingApproval
	if approval.Active {
		ptr = &approval
	}
	app.hubEmitThreadLocked(threadId, playgroundOpApprovalUpdate, map[string]any{
		"threadId": threadId,
		"approval": ptr,
	})
}

func (app *InferencePlaygroundApp) hubBroadcastInternetLocked(threadId string, perm playgroundInternetPermission) {
	var ptr *playgroundInternetPermission
	if perm.Active {
		ptr = &perm
	}
	app.hubEmitThreadLocked(threadId, playgroundOpInternetUpdate, map[string]any{
		"threadId":   threadId,
		"permission": ptr,
	})
}

func (app *InferencePlaygroundApp) hubBroadcastWorkbenchUpsertLocked(wb playgroundWorkbench) {
	app.hubEmitGlobalLocked(playgroundOpWorkbenchUpsert, playgroundWireWorkbenchFrom(wb))
}

func (app *InferencePlaygroundApp) hubBroadcastWorkbenchRemovedLocked(id string) {
	app.hubEmitGlobalLocked(playgroundOpWorkbenchRemoved, map[string]string{"workbenchId": id})
}

func (app *InferencePlaygroundApp) hubBroadcastNoticeLocked(threadId string, severity uint8, message string) {
	app.hubEmitThreadLocked(threadId, playgroundOpThreadNotice, map[string]any{
		"threadId": threadId,
		"severity": severity,
		"message":  message,
	})
}

func (app *InferencePlaygroundApp) hubBroadcastTasksLocked(parentThreadId string) {
	tasks := app.playgroundTasksForThreadLocked(parentThreadId)
	if tasks == nil {
		tasks = []playgroundThreadTask{}
	}
	app.hubEmitThreadLocked(parentThreadId, playgroundOpTasksUpdate, map[string]any{
		"parentThreadId": parentThreadId,
		"tasks":          tasks,
	})
}

func (app *InferencePlaygroundApp) hubHandleFrame(client *playgroundWsConn, frame playgroundWireFrame) {
	if frame.Op == playgroundOpPing {
		client.enqueue(playgroundWireEncodeRaw(playgroundOpPong, 0, 0, frame.Payload))
		return
	}
	if frame.Op == playgroundOpPong {
		return
	}
	if frame.Op >= playgroundOpRpcAttachmentCreate && frame.Op <= playgroundOpRpcCustomizationEnsureSkillsDir {
		select {
		case client.rpcSem <- struct{}{}:
			go func() {
				defer func() { <-client.rpcSem }()
				app.hubHandleRpc(client, frame)
			}()
		default:
			app.hubSendRpcErr(client, frame.ReqId, http.StatusTooManyRequests, "Too many concurrent requests")
		}
		return
	}

	switch frame.Op {
	case playgroundOpThreadOpen:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			KnownRev int64  `json:"knownRev"`
			Prefetch bool   `json:"prefetch"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		if !req.Prefetch {
			client.activeThreadId = req.ThreadId
		}
		if t, ok := app.threadByIdLocked(req.ThreadId); ok {
			if !t.Loaded || req.KnownRev <= 0 || t.Revision != req.KnownRev {
				detail := app.hubThreadDetailLocked(t)
				app.mu.Unlock()
				client.enqueue(playgroundWireEncodeJSON(playgroundOpThreadOpened, 0, 0, detail))
				return
			}
			app.mu.Unlock()
			return
		}
		if !req.Prefetch {
			client.activeThreadId = ""
		}
		app.mu.Unlock()
		client.enqueue(playgroundWireEncodeJSON(playgroundOpThreadRemoved, 0, 0, map[string]string{"threadId": req.ThreadId}))

	case playgroundOpThreadCreate:
		req, _ := playgroundWireDecodeJSON[struct {
			WorkbenchId string `json:"workbenchId"`
		}](frame.Payload)
		app.mu.Lock()
		id := app.createThreadLocked(req.WorkbenchId)
		client.activeThreadId = id
		if t, ok := app.threadByIdLocked(id); ok {
			detail := app.hubThreadDetailLocked(t)
			app.mu.Unlock()
			client.enqueue(playgroundWireEncodeJSON(playgroundOpThreadOpened, 0, 0, detail))
			return
		}
		app.mu.Unlock()

	case playgroundOpThreadRename:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			Title    string `json:"title"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		app.renameThreadLocked(req.ThreadId, req.Title)
		app.mu.Unlock()

	case playgroundOpThreadDelete:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		app.deleteThreadLocked(req.ThreadId)
		app.mu.Unlock()

	case playgroundOpThreadSend:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId        string                     `json:"threadId"`
			WorkbenchId     string                     `json:"workbenchId"`
			ModelId         string                     `json:"modelId"`
			ReasoningEffort string                     `json:"reasoningEffort"`
			Prompt          string                     `json:"prompt"`
			ImageRef        string                     `json:"imageRef"`
			AudioRef        string                     `json:"audioRef"`
			Attachments     []playgroundChatAttachment `json:"attachments"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		if strings.TrimSpace(req.Prompt) == "" && len(req.Attachments) == 0 {
			app.mu.Unlock()
			return
		}
		threadId := req.ThreadId
		if threadId == "" {
			threadId = app.createThreadLocked(req.WorkbenchId)
			client.activeThreadId = threadId
			if t, ok := app.threadByIdLocked(threadId); ok {
				detail := app.hubThreadDetailLocked(t)
				app.mu.Unlock()
				client.enqueue(playgroundWireEncodeJSON(playgroundOpThreadOpened, 0, 0, detail))
				app.mu.Lock()
			}
		}
		app.sendMessageLocked(threadId, req.WorkbenchId, req.ModelId, req.ReasoningEffort, req.Prompt, req.ImageRef, req.AudioRef, req.Attachments)
		app.mu.Unlock()

	case playgroundOpThreadStop:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		app.stopThreadLocked(req.ThreadId)
		app.mu.Unlock()

	case playgroundOpThreadRegenerate:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId     string `json:"threadId"`
			ModelId      string `json:"modelId"`
			MessageIndex int    `json:"messageIndex"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		app.regenerateThreadLocked(req.ThreadId, req.ModelId, req.MessageIndex)
		app.mu.Unlock()

	case playgroundOpThreadTranscribeAttachment:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			FileId   string `json:"fileId"`
			Format   string `json:"format"`
		}](frame.Payload)
		if err != nil {
			return
		}
		prompt := "/transcribe"
		if req.Format != "" && req.Format != "text" {
			prompt += " " + req.Format
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		app.sendMessageLocked(req.ThreadId, "", "", "", prompt, "", req.FileId, nil)
		app.mu.Unlock()

	case playgroundOpApprovalRespond:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			Kind     string `json:"kind"`
			playgroundApprovalDecision
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		app.handleApprovalResponseLocked(req.ThreadId, req.Kind, req.playgroundApprovalDecision)
		app.mu.Unlock()

	case playgroundOpInternetRespond:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			Granted  bool   `json:"granted"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ThreadId)
		app.mu.Lock()
		app.resolveInternetPermissionLocked(req.ThreadId, req.Granted)
		app.mu.Unlock()

	case playgroundOpWorkspaceAttach:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId    string `json:"threadId"`
			JobId       string `json:"jobId"`
			FolderPath  string `json:"folderPath"`
			WorkbenchId string `json:"workbenchId"`
			NewThread   bool   `json:"newThread"`
		}](frame.Payload)
		if err != nil {
			return
		}
		if req.ThreadId != "" && !req.NewThread {
			app.ensureThreadLoaded(req.ThreadId)
		}
		app.mu.Lock()
		app.handleWorkspaceAttachLocked(req.ThreadId, req.JobId, req.FolderPath, req.WorkbenchId, req.NewThread)
		app.mu.Unlock()

	case playgroundOpWorkspaceRefresh:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		app.hubBroadcastWorkspaceStatusLocked(req.ThreadId)
		app.mu.Unlock()

	case playgroundOpTaskStop:
		req, err := playgroundWireDecodeJSON[struct {
			ParentThreadId string `json:"parentThreadId"`
			Kind           string `json:"kind"`
			TaskId         string `json:"taskId"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.playgroundStopTask(req.ParentThreadId, req.Kind, req.TaskId)

	case playgroundOpTasksRefresh:
		req, err := playgroundWireDecodeJSON[struct {
			ParentThreadId string `json:"parentThreadId"`
		}](frame.Payload)
		if err != nil {
			return
		}
		app.ensureThreadLoaded(req.ParentThreadId)
		app.playgroundRefreshThreadProcesses(req.ParentThreadId)
	}
}

func (app *InferencePlaygroundApp) verifyAttachmentOwner(attachmentId string) *util.HttpError {
	record, found := attachmentLookup(attachmentId)
	if !found {
		return util.HttpErr(http.StatusNotFound, "Attachment not found")
	}
	if record.CreatedBy != app.Owner.CreatedBy || record.ProjectId != app.Owner.Project {
		return util.HttpErr(http.StatusForbidden, "Forbidden")
	}
	return nil
}

func (app *InferencePlaygroundApp) hubHandleRpc(client *playgroundWsConn, frame playgroundWireFrame) {
	reqId := frame.ReqId
	switch frame.Op {
	case playgroundOpRpcAttachmentCreate:
		req, err := playgroundWireDecodeJSON[struct {
			Filename string `json:"filename"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		att, herr := AttachmentCreate(app.Owner.CreatedBy, app.Owner.Project, req.Filename)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]string{"id": att.Id})

	case playgroundOpRpcAttachmentChunk:
		buf := util.NewBufferBytes(frame.Payload)
		attachmentId := buf.ReadStringVarintLimited(256)
		chunk := buf.ReadBytesVarintLimited(playgroundWireMaxPayload)
		if buf.Error != nil || attachmentId == "" {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid attachment chunk")
			return
		}
		if herr := app.verifyAttachmentOwner(attachmentId); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		if herr := AttachmentAppend(attachmentId, bytes.NewReader(chunk)); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcAttachmentDelete:
		req, err := playgroundWireDecodeJSON[struct {
			AttachmentId string `json:"attachmentId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		if herr := app.verifyAttachmentOwner(req.AttachmentId); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		if herr := AttachmentDelete(req.AttachmentId); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcAttachmentConvert:
		req, err := playgroundWireDecodeJSON[struct {
			AttachmentId string `json:"attachmentId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		if herr := app.verifyAttachmentOwner(req.AttachmentId); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		att, herr := AttachmentConvertToMarkdown(app.hubCtx, req.AttachmentId)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]string{"id": att.Id})

	case playgroundOpRpcWorkspaceSuggestFolder:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId      string `json:"threadId"`
			SuggestedName string `json:"suggestedName"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]string{"path": app.playgroundSuggestFolder(req.ThreadId, req.SuggestedName)})

	case playgroundOpRpcThreadSummariesPage:
		req, err := playgroundWireDecodeJSON[struct {
			WorkbenchId  string `json:"workbenchId"`
			Next         string `json:"next"`
			ItemsPerPage int    `json:"itemsPerPage"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		app.mu.Lock()
		page := app.hubThreadPageLocked(req.WorkbenchId, req.Next, req.ItemsPerPage)
		app.mu.Unlock()
		app.hubSendRpcOk(client, reqId, page)

	case playgroundOpRpcWorkbenchSave:
		req, err := playgroundWireDecodeJSON[playgroundWorkbenchSaveRequest](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		wb, herr := app.playgroundSaveWorkbenchRpc(req)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, playgroundWireWorkbenchFrom(wb))

	case playgroundOpRpcWorkbenchDelete:
		req, err := playgroundWireDecodeJSON[struct {
			WorkbenchId string `json:"workbenchId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		if herr := app.playgroundDeleteWorkbenchRpc(req.WorkbenchId); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcWorkbenchGetInitScript:
		req, err := playgroundWireDecodeJSON[struct {
			WorkbenchId string `json:"workbenchId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		script, herr := app.playgroundGetWorkbenchInitScriptRpc(req.WorkbenchId)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]string{"script": script})

	case playgroundOpRpcWorkbenchUpdateInitScript:
		req, err := playgroundWireDecodeJSON[struct {
			WorkbenchId string `json:"workbenchId"`
			InitScript  string `json:"initScript"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		resp, herr := app.playgroundUpdateWorkbenchInitScriptRpc(req.WorkbenchId, req.InitScript)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, resp)

	case playgroundOpRpcWorkspaceExposePort:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			Name     string `json:"name"`
			Port     int    `json:"port"`
			TLS      bool   `json:"tls"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		iface, warning, herr := app.playgroundExposeWorkspacePortRpc(req.ThreadId, req.Name, req.Port, req.TLS)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]any{"interface": iface, "warning": warning})

	case playgroundOpRpcWorkspaceClosePort:
		req, err := playgroundWireDecodeJSON[struct {
			ThreadId string `json:"threadId"`
			Name     string `json:"name"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		if herr := app.playgroundCloseWorkspacePortRpc(req.ThreadId, req.Name); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcCustomizationList:
		req, err := playgroundWireDecodeJSON[struct {
			WorkbenchId string `json:"workbenchId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		app.hubSendRpcOk(client, reqId, app.playgroundCustomizationListRpc(req.WorkbenchId))

	case playgroundOpRpcCustomizationReadFile:
		req, err := playgroundWireDecodeJSON[struct {
			Scope       string `json:"scope"`
			WorkbenchId string `json:"workbenchId"`
			Kind        string `json:"kind"`
			SkillName   string `json:"skillName"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		exists, content, uPath, filename, herr := app.playgroundCustomizationReadFileRpc(req.Scope, req.WorkbenchId, req.Kind, req.SkillName)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]any{
			"exists":     exists,
			"content":    content,
			"ucloudPath": uPath,
			"filename":   filename,
		})

	case playgroundOpRpcCustomizationSaveFile:
		req, err := playgroundWireDecodeJSON[struct {
			Scope       string `json:"scope"`
			WorkbenchId string `json:"workbenchId"`
			Kind        string `json:"kind"`
			SkillName   string `json:"skillName"`
			Content     string `json:"content"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		uPath, sizeBytes, herr := app.playgroundCustomizationSaveFileRpc(req.Scope, req.WorkbenchId, req.Kind, req.SkillName, req.Content)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]any{"ucloudPath": uPath, "bytes": sizeBytes})

	case playgroundOpRpcCustomizationDeleteFile:
		req, err := playgroundWireDecodeJSON[struct {
			Scope       string `json:"scope"`
			WorkbenchId string `json:"workbenchId"`
			Kind        string `json:"kind"`
			SkillName   string `json:"skillName"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		if herr := app.playgroundCustomizationDeleteFileRpc(req.Scope, req.WorkbenchId, req.Kind, req.SkillName); herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcCustomizationEnsureSkillsDir:
		req, err := playgroundWireDecodeJSON[struct {
			Scope       string `json:"scope"`
			WorkbenchId string `json:"workbenchId"`
		}](frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Invalid request")
			return
		}
		uPath, herr := app.playgroundCustomizationEnsureSkillsDirRpc(req.Scope, req.WorkbenchId)
		if herr != nil {
			app.hubSendRpcHttpErr(client, reqId, herr)
			return
		}
		app.hubSendRpcOk(client, reqId, map[string]string{"ucloudPath": uPath})

	default:
		app.hubSendRpcErr(client, reqId, http.StatusBadRequest, "Unknown RPC operation")
	}
}
