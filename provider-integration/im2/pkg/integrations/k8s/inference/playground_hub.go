package inference

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	ws "github.com/gorilla/websocket"
	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
	"ucloud.dk/shared/pkg/log"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundHubIdleTTL       = 15 * time.Minute
	playgroundHubPingInterval  = 25 * time.Second
	playgroundHubReadTimeout   = 70 * time.Second
	playgroundHubWriteTimeout  = 15 * time.Second
	playgroundHubRingMaxEvents = 2048
	playgroundHubRingMaxBytes  = 4 * 1024 * 1024
	playgroundConnSendBuffer   = 512
)

type playgroundRingEvent struct {
	seq      uint32
	threadId string
	frame    []byte
}

type playgroundWsConn struct {
	conn           *ws.Conn
	send           chan []byte
	done           chan struct{}
	closeOnce      sync.Once
	activeThreadId string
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
		c.close()
		return false
	}
}

func (c *playgroundWsConn) close() {
	c.closeOnce.Do(func() {
		close(c.done)
		_ = c.conn.Close()
	})
}

var (
	playgroundHubsMu sync.Mutex
	playgroundHubs   = map[string]*InferencePlaygroundApp{}
)

func playgroundHubKeyFor(owner orcapi.ResourceOwner) string {
	return owner.CreatedBy + "\x00" + owner.Project.Value
}

func playgroundHubBroadcastJobWorkspaceStatus(jobId string) {
	jobId = strings.TrimSpace(jobId)
	if jobId == "" {
		return
	}
	playgroundHubsMu.Lock()
	hubs := make([]*InferencePlaygroundApp, 0, len(playgroundHubs))
	for _, hub := range playgroundHubs {
		hubs = append(hubs, hub)
	}
	playgroundHubsMu.Unlock()

	for _, hub := range hubs {
		hub.mu.Lock()
		for i := range hub.Threads {
			thread := &hub.Threads[i]
			if thread.Deleted {
				continue
			}
			attachedJobId := strings.TrimSpace(thread.WorkspaceJobId)
			if attachedJobId == "" && thread.Workspace != nil {
				attachedJobId = strings.TrimSpace(thread.Workspace.JobId)
			}
			if attachedJobId == "" && thread.WorkbenchId != "" {
				if wb, ok := hub.workbenchByIdLocked(thread.WorkbenchId); ok {
					attachedJobId = strings.TrimSpace(wb.JobId)
				}
			}
			if attachedJobId == jobId {
				hub.hubBroadcastWorkspaceStatusLocked(thread.Id)
			}
		}
		hub.mu.Unlock()
	}
}

func playgroundRandomEpoch() uint64 {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		v := binary.BigEndian.Uint64(b[:])
		if v != 0 {
			return v
		}
	}
	return uint64(time.Now().UnixNano())
}

func playgroundHubAcquire(owner orcapi.ResourceOwner) *InferencePlaygroundApp {
	key := playgroundHubKeyFor(owner)
	playgroundHubsMu.Lock()
	hub, exists := playgroundHubs[key]
	if !exists {
		hub = InferencePlayground(owner)
		hub.hubKey = key
		hub.hubEpoch = playgroundRandomEpoch()
		hub.hubCtx, hub.hubCancel = context.WithCancel(context.Background())
		playgroundHubs[key] = hub
	}
	playgroundHubsMu.Unlock()

	hub.initOnce.Do(func() {
		hub.mu.Lock()
		defer hub.mu.Unlock()
		hub.OnInit()
	})
	return hub
}

func (app *InferencePlaygroundApp) hubScheduleIdleLocked() {
	if len(app.conns) > 0 || len(app.LoadingThreadIds) > 0 || len(app.pendingCompactions) > 0 || app.hasRunningSubagentsLocked() {
		if app.idleTimer != nil {
			app.idleTimer.Stop()
			app.idleTimer = nil
		}
		return
	}
	if app.idleTimer != nil {
		return
	}
	key := app.hubKey
	app.idleTimer = time.AfterFunc(playgroundHubIdleTTL, func() {
		playgroundHubsMu.Lock()
		current := playgroundHubs[key]
		if current != app {
			playgroundHubsMu.Unlock()
			return
		}
		app.mu.Lock()
		app.idleTimer = nil
		if len(app.conns) > 0 || len(app.LoadingThreadIds) > 0 || len(app.pendingCompactions) > 0 || app.hasRunningSubagentsLocked() {
			app.mu.Unlock()
			playgroundHubsMu.Unlock()
			return
		}
		app.flushThreadsLocked()
		for threadId := range app.agentMuxClients {
			app.closeAgentMux(threadId)
		}
		if app.hubCancel != nil {
			app.hubCancel()
		}
		app.mu.Unlock()
		delete(playgroundHubs, key)
		playgroundHubsMu.Unlock()
	})
}

func playgroundHandleWebSocket(conn *ws.Conn, lookupSession func(token string) (orcapi.ResourceOwner, bool)) {
	if !shared.ServiceConfig.Compute.Inference.Enabled {
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeFrame(playgroundOpAuthError, 0, 0, func(b *util.UBuffer) {
			b.WriteU16(403)
			b.WriteStringVarint("Inference playground is not enabled")
		}))
		return
	}

	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	msgType, raw, err := conn.ReadMessage()
	if err != nil || msgType != ws.BinaryMessage {
		return
	}
	frame, err := playgroundWireDecodeFrame(raw)
	if err != nil || frame.Op != playgroundOpHello {
		log.Warn("inference playground ws: invalid hello frame: err=%v op=%d", err, frame.Op)
		return
	}
	hello, err := playgroundWireDecodeHello(frame.Payload)
	if err != nil || hello.Version != playgroundWireVersion {
		log.Warn("inference playground ws: hello decode/version mismatch: err=%v version=%d expected=%d", err, hello.Version, playgroundWireVersion)
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeFrame(playgroundOpAuthError, 0, 0, func(b *util.UBuffer) {
			b.WriteU16(400)
			b.WriteStringVarint("Unsupported playground protocol version")
		}))
		return
	}
	owner, ok := lookupSession(hello.Token)
	if !ok || owner.CreatedBy == "" {
		_ = conn.WriteMessage(ws.BinaryMessage, playgroundWireEncodeFrame(playgroundOpAuthError, 0, 0, func(b *util.UBuffer) {
			b.WriteU16(401)
			b.WriteStringVarint("Session expired or invalid")
		}))
		return
	}

	app := playgroundHubAcquire(owner)
	client := &playgroundWsConn{
		conn:           conn,
		send:           make(chan []byte, playgroundConnSendBuffer),
		done:           make(chan struct{}),
		activeThreadId: strings.TrimSpace(hello.ActiveThreadId),
	}

	app.mu.Lock()
	if app.idleTimer != nil {
		app.idleTimer.Stop()
		app.idleTimer = nil
	}
	app.refreshModels()
	app.conns[client] = struct{}{}

	ackFrame, replayFrames, reattachThreadId := app.hubBuildHelloAckLocked(client, hello)
	app.mu.Unlock()

	go playgroundWsWriteLoop(client)
	client.enqueue(ackFrame)
	for _, rf := range replayFrames {
		client.enqueue(rf)
	}
	if reattachThreadId != "" {
		go app.reattachWorkspaceTurnIfActive(reattachThreadId)
	}

	playgroundWsReadLoop(app, client)

	client.close()
	app.mu.Lock()
	delete(app.conns, client)
	app.hubScheduleIdleLocked()
	app.mu.Unlock()
}

func playgroundWsWriteLoop(client *playgroundWsConn) {
	ticker := time.NewTicker(playgroundHubPingInterval)
	defer ticker.Stop()
	defer client.close()

	for {
		select {
		case <-client.done:
			return
		case frame := <-client.send:
			_ = client.conn.SetWriteDeadline(time.Now().Add(playgroundHubWriteTimeout))
			if err := client.conn.WriteMessage(ws.BinaryMessage, frame); err != nil {
				return
			}
		case <-ticker.C:
			ping := playgroundWireEncodeFrame(playgroundOpPing, 0, 0, func(b *util.UBuffer) {
				b.WriteU64(uint64(time.Now().UnixMilli()))
			})
			_ = client.conn.SetWriteDeadline(time.Now().Add(playgroundHubWriteTimeout))
			if err := client.conn.WriteMessage(ws.BinaryMessage, ping); err != nil {
				return
			}
		}
	}
}

func playgroundWsReadLoop(app *InferencePlaygroundApp, client *playgroundWsConn) {
	for {
		_ = client.conn.SetReadDeadline(time.Now().Add(playgroundHubReadTimeout))
		msgType, raw, err := client.conn.ReadMessage()
		if err != nil {
			return
		}
		if msgType != ws.BinaryMessage {
			continue
		}
		frame, err := playgroundWireDecodeFrame(raw)
		if err != nil {
			continue
		}
		app.hubHandleFrame(client, frame)
	}
}

func (app *InferencePlaygroundApp) hubCatalogLocked() playgroundWireCatalog {
	cat := playgroundWireCatalog{
		ProviderId:           cfg.Provider.Id,
		ImageGenerationModel: app.ImageGenerationModel,
		ImageEditModel:       app.ImageEditModel,
		TranscriptionModel:   app.TranscriptionModel,
		Models:               app.Models,
	}
	cat.Hash = playgroundWireCatalogHash(cat)
	return cat
}

func (app *InferencePlaygroundApp) hubThreadSummaryLocked(thread *playgroundChatThread) playgroundWireThreadSummary {
	jobId := thread.WorkspaceJobId
	if jobId == "" && thread.Workspace != nil {
		jobId = thread.Workspace.JobId
	}
	hasApproval := thread.PendingApproval != nil && thread.PendingApproval.Active
	if !hasApproval {
		if perm, ok := app.threadInternetPerm[thread.Id]; ok && perm.Active {
			hasApproval = true
		}
	}
	return playgroundWireThreadSummary{
		Id:                 thread.Id,
		Title:              thread.Title,
		UpdatedAt:          thread.UpdatedAt,
		WorkbenchId:        thread.WorkbenchId,
		WorkspaceJobId:     jobId,
		RunState:           thread.RunState,
		Loading:            app.threadLoading(thread.Id),
		HasPendingApproval: hasApproval,
	}
}

func (app *InferencePlaygroundApp) hubThreadSummariesLocked() []playgroundWireThreadSummary {
	summaries := make([]playgroundWireThreadSummary, 0, len(app.Threads))
	for i := range app.Threads {
		if app.Threads[i].Deleted {
			continue
		}
		summaries = append(summaries, app.hubThreadSummaryLocked(&app.Threads[i]))
	}
	return summaries
}

func (app *InferencePlaygroundApp) hubThreadDetailLocked(thread *playgroundChatThread) playgroundWireThreadDetail {
	wsStatus := app.workspaceStatusForThreadLocked(thread.Id)
	modelId := playgroundMostRecentMessageModel(thread.Messages)
	if modelId == "" {
		modelId = app.firstModelFor(InferenceTextGeneration)
	}
	var approval *agentloop.AgentPendingApproval
	if thread.PendingApproval != nil && thread.PendingApproval.Active {
		cp := *thread.PendingApproval
		approval = &cp
	}
	internetPerm := app.threadInternetPerm[thread.Id]
	rootId := app.rootThreadIdLocked(thread.Id)
	subagentStatus := ""
	if thread.ParentThreadId != "" {
		subagentStatus = app.playgroundSubagentStatusLocked(thread)
	}
	return playgroundWireThreadDetail{
		Id:                 thread.Id,
		Title:              thread.Title,
		Revision:           uint64(thread.Revision),
		UpdatedAt:          thread.UpdatedAt,
		WorkbenchId:        thread.WorkbenchId,
		ModelId:            modelId,
		RunState:           thread.RunState,
		Loading:            app.threadLoading(thread.Id),
		SessionUsage:       thread.Usage,
		LastQuery:          thread.LastQuery,
		Messages:           app.prepareMessagesForWire(thread.Messages),
		Compactions:        slices.Clone(thread.Compactions),
		Compacting:         app.threadCompacting[thread.Id],
		CompactionStatus:   app.threadCompactionStatusTextLocked(thread.Id),
		Workspace:          wsStatus,
		PendingApproval:    approval,
		InternetPermission: internetPerm,
		ParentThreadId:     thread.ParentThreadId,
		SubagentMode:       thread.SubagentMode,
		SubagentStatus:     subagentStatus,
		Tasks:              app.playgroundTasksForThreadLocked(rootId),
	}
}

func (app *InferencePlaygroundApp) hubBuildHelloAckLocked(client *playgroundWsConn, hello playgroundWireHello) ([]byte, [][]byte, string) {
	canReplay := false
	if hello.HubEpoch == app.hubEpoch && hello.LastSeq > 0 {
		if hello.LastSeq == app.seq {
			canReplay = true
		} else if len(app.ring) > 0 && hello.LastSeq >= app.ring[0].seq-1 && hello.LastSeq <= app.seq {
			canReplay = true
		}
	}

	activeId := strings.TrimSpace(hello.ActiveThreadId)
	reattachId := ""
	if activeId != "" {
		if thread, ok := app.threadByIdLocked(activeId); ok && !thread.Deleted {
			client.activeThreadId = thread.Id
			reattachId = thread.Id
		} else {
			client.activeThreadId = ""
			activeId = ""
		}
	}

	if canReplay {
		var replay [][]byte
		for _, ev := range app.ring {
			if ev.seq <= hello.LastSeq {
				continue
			}
			if ev.threadId == "" || ev.threadId == activeId {
				replay = append(replay, ev.frame)
			}
		}
		ack := playgroundWireHelloAck{
			HubEpoch:         app.hubEpoch,
			CurrentSeq:       app.seq,
			Replayed:         true,
			LoadingThreadIds: slices.Clone(app.LoadingThreadIds),
		}
		return playgroundWireEncodeHelloAck(ack), replay, reattachId
	}

	cat := app.hubCatalogLocked()
	var catPtr *playgroundWireCatalog
	if hello.CatalogHash != cat.Hash {
		catPtr = &cat
	}
	var activeDetail *playgroundWireThreadDetail
	if activeId != "" {
		if thread, ok := app.threadByIdLocked(activeId); ok && !thread.Deleted {
			if hello.ActiveThreadRev == 0 || hello.ActiveThreadRev != uint64(thread.Revision) || app.threadLoading(thread.Id) {
				detail := app.hubThreadDetailLocked(thread)
				activeDetail = &detail
			}
		}
	}

	ack := playgroundWireHelloAck{
		HubEpoch:         app.hubEpoch,
		CurrentSeq:       app.seq,
		Replayed:         false,
		Catalog:          catPtr,
		Workbenches:      slices.Clone(app.Workbenches),
		ThreadSummaries:  app.hubThreadSummariesLocked(),
		ActiveThread:     activeDetail,
		LoadingThreadIds: slices.Clone(app.LoadingThreadIds),
	}
	return playgroundWireEncodeHelloAck(ack), nil, reattachId
}

func (app *InferencePlaygroundApp) hubAppendRingLocked(threadId string, frame []byte) {
	app.ring = append(app.ring, playgroundRingEvent{
		seq:      app.seq,
		threadId: threadId,
		frame:    frame,
	})
	app.ringBytes += len(frame)
	for len(app.ring) > playgroundHubRingMaxEvents || (len(app.ring) > 1 && app.ringBytes > playgroundHubRingMaxBytes) {
		app.ringBytes -= len(app.ring[0].frame)
		app.ring = app.ring[1:]
	}
}

func (app *InferencePlaygroundApp) hubEmitGlobalLocked(op uint8, writePayload func(b *util.UBuffer)) {
	app.seq++
	frame := playgroundWireEncodeFrame(op, app.seq, 0, writePayload)
	app.hubAppendRingLocked("", frame)
	for conn := range app.conns {
		conn.enqueue(frame)
	}
}

func (app *InferencePlaygroundApp) hubEmitThreadLocked(threadId string, op uint8, writePayload func(b *util.UBuffer)) {
	app.seq++
	frame := playgroundWireEncodeFrame(op, app.seq, 0, writePayload)
	app.hubAppendRingLocked(threadId, frame)
	for conn := range app.conns {
		if conn.activeThreadId == threadId {
			conn.enqueue(frame)
		}
	}
}

func (app *InferencePlaygroundApp) hubSendRpcOk(conn *playgroundWsConn, reqId uint32, writePayload func(b *util.UBuffer)) {
	conn.enqueue(playgroundWireEncodeFrame(playgroundOpRpcOk, 0, reqId, writePayload))
}

func (app *InferencePlaygroundApp) hubSendRpcErr(conn *playgroundWsConn, reqId uint32, code uint16, msg string) {
	conn.enqueue(playgroundWireEncodeFrame(playgroundOpRpcErr, 0, reqId, func(b *util.UBuffer) {
		b.WriteU16(code)
		b.WriteStringVarint(msg)
	}))
}

func (app *InferencePlaygroundApp) hubSendThreadOpened(conn *playgroundWsConn, detail playgroundWireThreadDetail) {
	frame := playgroundWireEncodeFrame(playgroundOpThreadOpened, 0, 0, func(b *util.UBuffer) {
		playgroundWireWriteThreadDetail(b, detail)
	})
	conn.enqueue(frame)
}

func (app *InferencePlaygroundApp) hubBroadcastThreadSummaryLocked(threadId string) {
	thread, ok := app.threadByIdLocked(threadId)
	if !ok || thread.Deleted || thread.ParentThreadId != "" {
		return
	}
	summary := app.hubThreadSummaryLocked(thread)
	app.hubEmitGlobalLocked(playgroundOpThreadSummary, func(b *util.UBuffer) {
		playgroundWireWriteThreadSummary(b, summary)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastTasksLocked(parentThreadId string) {
	if parentThreadId == "" {
		return
	}
	tasks := app.playgroundTasksForThreadLocked(parentThreadId)
	app.seq++
	frame := playgroundWireEncodeFrame(playgroundOpTasksUpdate, app.seq, 0, func(b *util.UBuffer) {
		b.WriteStringVarint(parentThreadId)
		b.WriteUvarint(uint64(len(tasks)))
		for _, t := range tasks {
			playgroundWireWriteTask(b, t)
		}
	})
	app.hubAppendRingLocked("", frame)
	for conn := range app.conns {
		if conn.activeThreadId == parentThreadId || app.rootThreadIdLocked(conn.activeThreadId) == parentThreadId {
			conn.enqueue(frame)
		}
	}
}

func (app *InferencePlaygroundApp) hubBroadcastThreadRemovedLocked(threadId string) {
	app.hubEmitGlobalLocked(playgroundOpThreadRemoved, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastThreadLoadingLocked(threadId string, loading bool) {
	app.hubEmitGlobalLocked(playgroundOpThreadLoading, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteBool(loading)
	})
	app.hubBroadcastThreadSummaryLocked(threadId)
}

func (app *InferencePlaygroundApp) hubBroadcastMessageAppendLocked(threadId string, rev int64, startIndex int, msgs []playgroundChatMessage) {
	prepared := make([]playgroundChatMessage, len(msgs))
	for i, m := range msgs {
		m.MessageIndex = int64(startIndex + i)
		m.Parts = app.prepareMessagePartsForWire(m.Parts)
		prepared[i] = m
	}
	app.hubEmitThreadLocked(threadId, playgroundOpMessageAppend, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteU64(uint64(rev))
		b.WriteUvarint(uint64(startIndex))
		b.WriteUvarint(uint64(len(prepared)))
		for _, m := range prepared {
			playgroundWireWriteMessage(b, m)
		}
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessagePartLocked(threadId string, msgIdx int, partIdx int, replace bool, part playgroundChatMessagePart) {
	hydrated := app.prepareMessagePartsForWire([]playgroundChatMessagePart{part})
	if len(hydrated) > 0 {
		part = hydrated[0]
	}
	mode := uint8(0)
	if replace {
		mode = 1
	}
	app.hubEmitThreadLocked(threadId, playgroundOpMessagePart, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteUvarint(uint64(msgIdx))
		b.WriteUvarint(uint64(partIdx))
		b.WriteU8(mode)
		playgroundWireWriteMessagePart(b, part)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessageFinishLocked(threadId string, rev int64, msgIdx int, msg playgroundChatMessage) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessageFinish, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteU64(uint64(rev))
		b.WriteUvarint(uint64(msgIdx))
		b.WriteStringVarint(msg.Content)
		b.WriteStringVarint(msg.Reasoning)
		b.WriteS64(msg.FirstTokenAt)
		b.WriteS64(msg.FinishedAt)
		b.WriteS64(msg.OutputTokens)
		b.WriteS64(msg.GenerationMs)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastMessagesTruncateLocked(threadId string, rev int64, newLen int) {
	app.hubEmitThreadLocked(threadId, playgroundOpMessagesTruncate, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteU64(uint64(rev))
		b.WriteUvarint(uint64(newLen))
	})
}

func (app *InferencePlaygroundApp) hubBroadcastTextDeltaLocked(threadId string, msgIdx int, partIdx int, outputTokens int64, delta string) {
	if delta == "" {
		return
	}
	app.hubEmitThreadLocked(threadId, playgroundOpTextDelta, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteUvarint(uint64(msgIdx))
		b.WriteUvarint(uint64(partIdx))
		b.WriteUvarint(uint64(max(0, outputTokens)))
		b.WriteBytesVarint([]byte(delta))
	})
}

func (app *InferencePlaygroundApp) hubBroadcastReasoningDeltaLocked(threadId string, msgIdx int, partIdx int, outputTokens int64, delta string) {
	if delta == "" {
		return
	}
	app.hubEmitThreadLocked(threadId, playgroundOpReasoningDelta, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteUvarint(uint64(msgIdx))
		b.WriteUvarint(uint64(partIdx))
		b.WriteUvarint(uint64(max(0, outputTokens)))
		b.WriteBytesVarint([]byte(delta))
	})
}

func (app *InferencePlaygroundApp) hubBroadcastUsageLocked(threadId string, session InferencePlaygroundTokenUsage, lastQuery InferencePlaygroundTokenUsage) {
	app.hubEmitThreadLocked(threadId, playgroundOpUsageUpdate, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		playgroundWireWriteUsage(b, session)
		playgroundWireWriteUsage(b, lastQuery)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastCompactionStatusLocked(threadId string) {
	compacting := app.threadCompacting[threadId]
	status := app.threadCompactionStatusTextLocked(threadId)
	app.hubEmitThreadLocked(threadId, playgroundOpCompactionStatus, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteBool(compacting)
		b.WriteStringVarint(status)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastCompactionAddedLocked(threadId string, rev int64, rec agentloop.AgentCompactionRecord) {
	app.hubEmitThreadLocked(threadId, playgroundOpCompactionAdded, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteU64(uint64(rev))
		playgroundWireWriteCompaction(b, rec)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastWorkspaceStatusLocked(threadId string) {
	status := app.workspaceStatusForThreadLocked(threadId)
	app.hubEmitThreadLocked(threadId, playgroundOpWorkspaceStatus, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		playgroundWireWriteWorkspaceStatus(b, status)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastApprovalLocked(threadId string, approval *agentloop.AgentPendingApproval) {
	app.hubEmitThreadLocked(threadId, playgroundOpApprovalUpdate, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		playgroundWireWriteApproval(b, approval)
	})
	app.hubBroadcastThreadSummaryLocked(threadId)
}

func (app *InferencePlaygroundApp) hubBroadcastInternetLocked(threadId string, perm playgroundInternetPermission) {
	app.hubEmitThreadLocked(threadId, playgroundOpInternetUpdate, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		playgroundWireWriteInternetPermission(b, perm)
	})
	app.hubBroadcastThreadSummaryLocked(threadId)
}

func (app *InferencePlaygroundApp) hubBroadcastWorkbenchUpsertLocked(wb playgroundWorkbench) {
	app.hubEmitGlobalLocked(playgroundOpWorkbenchUpsert, func(b *util.UBuffer) {
		playgroundWireWriteWorkbench(b, wb)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastWorkbenchRemovedLocked(id string) {
	app.hubEmitGlobalLocked(playgroundOpWorkbenchRemoved, func(b *util.UBuffer) {
		b.WriteStringVarint(id)
	})
}

func (app *InferencePlaygroundApp) hubBroadcastNoticeLocked(threadId string, severity uint8, message string) {
	if threadId == "" {
		app.hubEmitGlobalLocked(playgroundOpThreadNotice, func(b *util.UBuffer) {
			b.WriteStringVarint("")
			b.WriteU8(severity)
			b.WriteStringVarint(message)
		})
		return
	}
	app.hubEmitThreadLocked(threadId, playgroundOpThreadNotice, func(b *util.UBuffer) {
		b.WriteStringVarint(threadId)
		b.WriteU8(severity)
		b.WriteStringVarint(message)
	})
}

func (app *InferencePlaygroundApp) hubHandleFrame(client *playgroundWsConn, frame playgroundWireFrame) {
	switch frame.Op {
	case playgroundOpPing:
		b := util.NewBufferBytes(frame.Payload)
		ts := b.ReadU64()
		client.enqueue(playgroundWireEncodeFrame(playgroundOpPong, 0, 0, func(out *util.UBuffer) {
			out.WriteU64(ts)
		}))
		return
	case playgroundOpPong:
		return

	case playgroundOpThreadOpen:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		knownRev := b.ReadU64()
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		client.activeThreadId = threadId
		if thread, ok := app.threadByIdLocked(threadId); ok && !thread.Deleted {
			rootId := app.rootThreadIdLocked(thread.Id)
			if knownRev == 0 || knownRev != uint64(thread.Revision) || app.threadLoading(thread.Id) || thread.ParentThreadId != "" {
				detail := app.hubThreadDetailLocked(thread)
				app.mu.Unlock()
				app.hubSendThreadOpened(client, detail)
				go app.reattachWorkspaceTurnIfActive(threadId)
				go app.playgroundRefreshThreadProcesses(rootId)
				return
			}
			tasks := app.playgroundTasksForThreadLocked(rootId)
			tasksFrame := playgroundWireEncodeFrame(playgroundOpTasksUpdate, 0, 0, func(out *util.UBuffer) {
				out.WriteStringVarint(rootId)
				out.WriteUvarint(uint64(len(tasks)))
				for _, t := range tasks {
					playgroundWireWriteTask(out, t)
				}
			})
			app.mu.Unlock()
			client.enqueue(tasksFrame)
			go app.reattachWorkspaceTurnIfActive(threadId)
			go app.playgroundRefreshThreadProcesses(rootId)
			return
		}
		app.mu.Unlock()
		return

	case playgroundOpThreadCreate:
		b := util.NewBufferBytes(frame.Payload)
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if workbenchId != "" {
			if _, ok := app.workbenchIndexLocked(workbenchId); !ok {
				workbenchId = ""
			}
		}
		now := time.Now().UnixMilli()
		thread := playgroundChatThread{
			Id:             "thread-" + util.SecureToken(),
			Title:          "New thread",
			CreatedAt:      now,
			UpdatedAt:      now,
			WorkbenchId:    workbenchId,
			MachineOptions: slices.Clone(app.agentMachineOptionsForThreadLocked("")),
			Dirty:          true,
		}
		app.Threads = append([]playgroundChatThread{thread}, app.Threads...)
		if workbenchId != "" {
			app.applyWorkbenchToThreadLocked(&app.Threads[0])
		}
		client.activeThreadId = thread.Id
		detail := app.hubThreadDetailLocked(&app.Threads[0])
		app.hubBroadcastThreadSummaryLocked(thread.Id)
		app.mu.Unlock()
		app.hubSendThreadOpened(client, detail)
		return

	case playgroundOpThreadRename:
		b := util.NewBufferBytes(frame.Payload)
		id := strings.TrimSpace(b.ReadStringVarintLimited(256))
		title := b.ReadStringVarintLimited(512)
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		app.renameThread(id, title)
		app.mu.Unlock()
		return

	case playgroundOpThreadDelete:
		b := util.NewBufferBytes(frame.Payload)
		id := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		app.deleteThread(id)
		app.mu.Unlock()
		return

	case playgroundOpThreadSend:
		req, err := playgroundWireDecodeThreadSend(frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		if _, isSub := app.Subagents[strings.TrimSpace(req.ThreadId)]; isSub {
			app.mu.Unlock()
			return
		}
		app.runChatFromWireLocked(client, req)
		app.mu.Unlock()
		return

	case playgroundOpThreadStop:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		_, isSub := app.Subagents[threadId]
		if !isSub {
			app.stopChat(threadId)
		}
		app.mu.Unlock()
		if isSub {
			app.playgroundStopSubagent(threadId)
		}
		return

	case playgroundOpTaskStop:
		b := util.NewBufferBytes(frame.Payload)
		parentThreadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		kind := strings.TrimSpace(b.ReadStringVarintLimited(64))
		taskId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.playgroundStopTask(parentThreadId, kind, taskId)
		return

	case playgroundOpTasksRefresh:
		b := util.NewBufferBytes(frame.Payload)
		parentThreadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil || parentThreadId == "" {
			return
		}
		app.mu.Lock()
		rootId := app.rootThreadIdLocked(parentThreadId)
		app.hubBroadcastTasksLocked(rootId)
		app.mu.Unlock()
		go app.playgroundRefreshThreadProcesses(rootId)
		return

	case playgroundOpThreadRegenerate:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		modelId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		messageIndex := b.ReadS64()
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		if !app.threadLoading(threadId) {
			app.regenerateChatForThreadLocked(threadId, modelId, messageIndex)
		}
		app.mu.Unlock()
		return

	case playgroundOpThreadTranscribeAttachment:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		fileId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		format := strings.TrimSpace(b.ReadStringVarintLimited(64))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		if !app.threadLoading(threadId) {
			app.runChatFromWireLocked(client, playgroundWireThreadSend{
				ThreadId:       threadId,
				Prompt:         "/transcribe " + format,
				AudioReference: fileId,
			})
		}
		app.mu.Unlock()
		return

	case playgroundOpApprovalRespond:
		req, err := playgroundWireDecodeApprovalRespond(frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		if req.ThreadId == "" {
			req.ThreadId = client.activeThreadId
		}
		app.handleApprovalResponseWireLocked(req)
		app.mu.Unlock()
		return

	case playgroundOpInternetRespond:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		granted := b.ReadBool()
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		app.resolveInternetPermission(threadId, granted)
		app.mu.Unlock()
		return

	case playgroundOpWorkspaceAttach:
		req, err := playgroundWireDecodeWorkspaceAttach(frame.Payload)
		if err != nil {
			return
		}
		app.mu.Lock()
		if req.ThreadId == "" && !req.NewThread {
			req.ThreadId = client.activeThreadId
		}
		newId := app.handleWorkspaceAttachLocked(req.ThreadId, req.JobId, req.FolderPath, req.WorkbenchId, req.NewThread)
		if newId != "" {
			client.activeThreadId = newId
			if thread, ok := app.threadByIdLocked(newId); ok {
				detail := app.hubThreadDetailLocked(thread)
				app.mu.Unlock()
				app.hubSendThreadOpened(client, detail)
				return
			}
		}
		app.mu.Unlock()
		return

	case playgroundOpWorkspaceDetach:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		app.handleWorkspaceDetachLocked(threadId)
		app.mu.Unlock()
		return

	case playgroundOpWorkspaceRefresh:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			return
		}
		app.mu.Lock()
		if threadId == "" {
			threadId = client.activeThreadId
		}
		if threadId != "" {
			app.hubBroadcastWorkspaceStatusLocked(threadId)
		}
		for _, wb := range app.Workbenches {
			if strings.TrimSpace(wb.JobId) != "" {
				app.hubBroadcastWorkbenchUpsertLocked(wb)
			}
		}
		app.mu.Unlock()
		return

	case playgroundOpRpcAttachmentCreate,
		playgroundOpRpcAttachmentChunk,
		playgroundOpRpcAttachmentDelete,
		playgroundOpRpcAttachmentConvert,
		playgroundOpRpcWorkspaceSuggestFolder,
		playgroundOpRpcWorkspaceProbeJob,
		playgroundOpRpcWorkbenchSave,
		playgroundOpRpcWorkbenchDelete,
		playgroundOpRpcWorkbenchGetInitScript,
		playgroundOpRpcWorkbenchUpdateInitScript,
		playgroundOpRpcWorkspaceExposePort,
		playgroundOpRpcWorkspaceClosePort,
		playgroundOpRpcCustomizationList,
		playgroundOpRpcCustomizationReadFile,
		playgroundOpRpcCustomizationSaveFile,
		playgroundOpRpcCustomizationDeleteFile,
		playgroundOpRpcCustomizationEnsureSkillsDir:
		go app.hubHandleRpc(client, frame)
	}
}

func (app *InferencePlaygroundApp) hubHandleRpc(client *playgroundWsConn, frame playgroundWireFrame) {
	reqId := frame.ReqId
	switch frame.Op {
	case playgroundOpRpcAttachmentCreate:
		b := util.NewBufferBytes(frame.Payload)
		filename := b.ReadStringVarintLimited(1024)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid attachment create request")
			return
		}
		attachment, err := AttachmentCreate(app.Owner.CreatedBy, app.Owner.Project, filename)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(attachment.Id)
		})

	case playgroundOpRpcAttachmentChunk:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		data := b.ReadBytesVarintLimited(playgroundWireMaxPayload)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid attachment chunk")
			return
		}
		if err := AttachmentAppend(id, bytes.NewReader(data)); err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcAttachmentDelete:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid attachment delete request")
			return
		}
		if err := AttachmentDelete(id); err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcAttachmentConvert:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid attachment convert request")
			return
		}
		attachment, err := AttachmentConvertToMarkdown(app.hubCtx, id)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(attachment.Id)
		})

	case playgroundOpRpcWorkspaceSuggestFolder:
		b := util.NewBufferBytes(frame.Payload)
		threadId := b.ReadStringVarintLimited(256)
		suggestedName := b.ReadStringVarintLimited(512)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid folder suggest request")
			return
		}
		resp, err := app.playgroundSuggestFolder(playgroundFolderSuggestRequest{
			ThreadId:      threadId,
			SuggestedName: suggestedName,
		})
		if err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(resp.Path)
		})

	case playgroundOpRpcWorkspaceProbeJob:
		b := util.NewBufferBytes(frame.Payload)
		jobId := b.ReadStringVarintLimited(256)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid probe job request")
			return
		}
		resp := app.playgroundProbeJobRpcHandler(playgroundProbeJobRequest{JobId: jobId})
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteBool(resp.Supported)
			out.WriteStringVarint(resp.Reason)
		})

	case playgroundOpRpcWorkbenchSave:
		req, err := playgroundWireDecodeWorkbenchSave(frame.Payload)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid workbench save request")
			return
		}
		wb, saveErr := app.playgroundSaveWorkbenchRpc(req)
		if saveErr != nil {
			app.hubSendRpcErr(client, reqId, 400, saveErr.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			playgroundWireWriteWorkbench(out, wb)
		})

	case playgroundOpRpcWorkbenchDelete:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid workbench delete request")
			return
		}
		if err := app.playgroundDeleteWorkbenchRpc(id); err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcWorkbenchGetInitScript:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid init script request")
			return
		}
		resp, err := app.playgroundGetWorkbenchInitScriptRpc(id)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 404, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(resp.Script)
		})

	case playgroundOpRpcWorkbenchUpdateInitScript:
		b := util.NewBufferBytes(frame.Payload)
		id := b.ReadStringVarintLimited(256)
		script := b.ReadStringVarintLimited(playgroundWorkbenchMaxInitScript)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid update init script request")
			return
		}
		resp, err := app.playgroundUpdateWorkbenchInitScriptRpc(playgroundWorkbenchUpdateInitScriptRequest{
			WorkbenchId: id,
			InitScript:  script,
		})
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(resp.WorkbenchId)
			out.WriteStringVarint(resp.InitScriptPath)
			out.WriteStringVarint(resp.InitScript)
		})

	case playgroundOpRpcWorkspaceExposePort:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		name := strings.TrimSpace(b.ReadStringVarintLimited(128))
		port := int(b.ReadS32())
		tls := b.ReadBool()
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid expose port request")
			return
		}
		if threadId == "" {
			app.mu.Lock()
			threadId = client.activeThreadId
			app.mu.Unlock()
		}
		iface, warning, err := app.playgroundExposeWorkspacePortRpc(threadId, name, port, tls)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(iface.Name)
			out.WriteS32(int32(iface.Port))
			out.WriteBool(iface.TLS)
			out.WriteStringVarint(iface.Hostname)
			out.WriteStringVarint(warning)
		})

	case playgroundOpRpcWorkspaceClosePort:
		b := util.NewBufferBytes(frame.Payload)
		threadId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		name := strings.TrimSpace(b.ReadStringVarintLimited(128))
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid close port request")
			return
		}
		if threadId == "" {
			app.mu.Lock()
			threadId = client.activeThreadId
			app.mu.Unlock()
		}
		if err := app.playgroundCloseWorkspacePortRpc(threadId, name); err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcCustomizationList:
		b := util.NewBufferBytes(frame.Payload)
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid customization list request")
			return
		}
		payload, err := app.playgroundCustomizationListRpc(workbenchId)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 500, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(payload)
		})

	case playgroundOpRpcCustomizationReadFile:
		b := util.NewBufferBytes(frame.Payload)
		scope := strings.TrimSpace(b.ReadStringVarintLimited(32))
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		kind := strings.TrimSpace(b.ReadStringVarintLimited(32))
		skillName := strings.TrimSpace(b.ReadStringVarintLimited(128))
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid customization read request")
			return
		}
		exists, content, ucloudPath, filename, err := app.playgroundCustomizationReadFileRpc(scope, workbenchId, kind, skillName)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteBool(exists)
			out.WriteStringVarint(content)
			out.WriteStringVarint(ucloudPath)
			out.WriteStringVarint(filename)
		})

	case playgroundOpRpcCustomizationSaveFile:
		b := util.NewBufferBytes(frame.Payload)
		scope := strings.TrimSpace(b.ReadStringVarintLimited(32))
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		kind := strings.TrimSpace(b.ReadStringVarintLimited(32))
		skillName := strings.TrimSpace(b.ReadStringVarintLimited(128))
		content := b.ReadStringVarintLimited(agentloop.AgentSkillMaxFileBytes)
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid customization save request")
			return
		}
		ucloudPath, size, err := app.playgroundCustomizationSaveFileRpc(scope, workbenchId, kind, skillName, content)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(ucloudPath)
			out.WriteS64(size)
		})

	case playgroundOpRpcCustomizationDeleteFile:
		b := util.NewBufferBytes(frame.Payload)
		scope := strings.TrimSpace(b.ReadStringVarintLimited(32))
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		kind := strings.TrimSpace(b.ReadStringVarintLimited(32))
		skillName := strings.TrimSpace(b.ReadStringVarintLimited(128))
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid customization delete request")
			return
		}
		if err := app.playgroundCustomizationDeleteFileRpc(scope, workbenchId, kind, skillName); err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, nil)

	case playgroundOpRpcCustomizationEnsureSkillsDir:
		b := util.NewBufferBytes(frame.Payload)
		scope := strings.TrimSpace(b.ReadStringVarintLimited(32))
		workbenchId := strings.TrimSpace(b.ReadStringVarintLimited(256))
		if b.Error != nil {
			app.hubSendRpcErr(client, reqId, 400, "invalid customization skills dir request")
			return
		}
		ucloudPath, err := app.playgroundCustomizationEnsureSkillsDirRpc(scope, workbenchId)
		if err != nil {
			app.hubSendRpcErr(client, reqId, 400, err.Error())
			return
		}
		app.hubSendRpcOk(client, reqId, func(out *util.UBuffer) {
			out.WriteStringVarint(ucloudPath)
		})
	}
}

func (app *InferencePlaygroundApp) prepareMessagePartsForWire(src []playgroundChatMessagePart) []playgroundChatMessagePart {
	parts := slices.Clone(src)
	for j := range parts {
		if parts[j].Kind == "workspace_file" {
			parts[j].Url = ""
			if parts[j].Status != "missing" && parts[j].ImagePath != "" {
				if playgroundVideoPathValid(parts[j].ImagePath) {
					parts[j].Url = ctrl.InferencePlaygroundVideoURL(app.Owner, parts[j].ImagePath)
				} else {
					parts[j].Url = ctrl.InferencePlaygroundImageURL(app.Owner, parts[j].ImagePath)
				}
			}
		} else if parts[j].Kind == "image" && parts[j].ImagePath != "" {
			parts[j].Url = ""
			if parts[j].Status != "missing" {
				parts[j].Url = ctrl.InferencePlaygroundImageURL(app.Owner, parts[j].ImagePath)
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
	return parts
}

func (app *InferencePlaygroundApp) prepareMessagesForWire(src []playgroundChatMessage) []playgroundChatMessage {
	out := make([]playgroundChatMessage, len(src))
	knownMedia := map[string]playgroundChatMessagePart{}
	for i := range src {
		msg := src[i]
		msg.MessageIndex = int64(i)
		parts := app.prepareMessagePartsForWire(msg.Parts)
		for j := range parts {
			if (parts[j].Kind == "workspace_file" || parts[j].Kind == "image") && parts[j].ImagePath != "" && parts[j].Url != "" {
				knownMedia[parts[j].ImagePath] = parts[j]
			}
		}
		msg.Parts = parts
		out[i] = msg
	}
	for i := range out {
		parts := out[i].Parts
		present := map[string]bool{}
		var referencedImages []string
		var referencedVideos []string
		hasTextPart := false
		for _, part := range parts {
			if part.ImagePath != "" && (part.Kind == "workspace_file" || part.Kind == "image") {
				present[part.ImagePath] = true
			}
			if part.Kind == "text" {
				hasTextPart = true
				referencedImages = append(referencedImages, playgroundMarkdownImagePaths(part.Text)...)
				referencedVideos = append(referencedVideos, playgroundMarkdownVideoPaths(part.Text)...)
			}
		}
		if !hasTextPart && out[i].Content != "" {
			referencedImages = append(referencedImages, playgroundMarkdownImagePaths(out[i].Content)...)
			referencedVideos = append(referencedVideos, playgroundMarkdownVideoPaths(out[i].Content)...)
		}
		if len(referencedImages) == 0 && len(referencedVideos) == 0 {
			continue
		}
		var hydrated []playgroundChatMessagePart
		hydrateMedia := func(mediaPaths []string, video bool) {
			for _, mediaPath := range mediaPaths {
				if present[mediaPath] {
					continue
				}
				if known, ok := knownMedia[mediaPath]; ok {
					fileName := known.FileName
					if fileName == "" {
						fileName = filepath.Base(mediaPath)
					}
					hydrated = append(hydrated, playgroundChatMessagePart{
						Kind:                   "workspace_file",
						FileName:               fileName,
						ImagePath:              mediaPath,
						Url:                    known.Url,
						Status:                 "completed",
						WorkspacePath:          known.WorkspacePath,
						WorkspaceContainerPath: known.WorkspaceContainerPath,
						WorkspaceMimeType:      known.WorkspaceMimeType,
					})
					present[mediaPath] = true
					continue
				}
				if video && playgroundVideoPathValid(mediaPath) {
					part := playgroundChatMessagePart{
						Kind:              "workspace_file",
						FileName:          filepath.Base(mediaPath),
						ImagePath:         mediaPath,
						Url:               ctrl.InferencePlaygroundVideoURL(app.Owner, mediaPath),
						WorkspaceMimeType: playgroundVideoMimeByExtension(filepath.Ext(mediaPath)),
						Status:            "completed",
					}
					hydrated = append(hydrated, part)
					knownMedia[mediaPath] = part
					present[mediaPath] = true
				} else if !video && playgroundImagePathValid(mediaPath) {
					part := playgroundChatMessagePart{
						Kind:      "workspace_file",
						FileName:  filepath.Base(mediaPath),
						ImagePath: mediaPath,
						Url:       ctrl.InferencePlaygroundImageURL(app.Owner, mediaPath),
						Status:    "completed",
					}
					hydrated = append(hydrated, part)
					knownMedia[mediaPath] = part
					present[mediaPath] = true
				}
			}
		}
		hydrateMedia(referencedImages, false)
		hydrateMedia(referencedVideos, true)
		if len(hydrated) == 0 {
			continue
		}
		if len(parts) == 0 && out[i].Content != "" {
			parts = append(parts, playgroundChatMessagePart{
				Kind: "text",
				Text: out[i].Content,
			})
		}
		out[i].Parts = append(parts, hydrated...)
	}
	return out
}

func (app *InferencePlaygroundApp) threadCompactionStatusTextLocked(threadId string) string {
	if app.threadCompacting[threadId] {
		if text := app.threadCompactionStatus[threadId]; text != "" {
			return text
		}
		return "Compacting conversation..."
	}
	thread, ok := app.threadByIdLocked(threadId)
	if !ok {
		return ""
	}
	var pending *playgroundPendingCompaction
	if app.pendingCompactions != nil {
		pending = app.pendingCompactions[threadId]
	}
	pendingDone := playgroundPendingCompactionDone(pending)
	pendingReady := pending != nil && pendingDone && pending.err == "" && strings.TrimSpace(pending.summary) != ""
	pendingRunning := pending != nil && !pendingDone

	if thread.CompactionTestRemaining > 0 {
		when := "next message"
		if thread.CompactionTestRemaining > 1 {
			when = fmt.Sprintf("in %d messages", thread.CompactionTestRemaining)
		}
		if pendingReady {
			return fmt.Sprintf("Test compaction armed (%s) · pre-compaction ready", when)
		}
		if pendingRunning {
			return fmt.Sprintf("Test compaction armed (%s) · pre-compacting in background...", when)
		}
		return fmt.Sprintf("Test compaction armed (%s)", when)
	}
	if pendingReady {
		return "Background pre-compaction ready"
	}
	if pendingRunning {
		return "Pre-compacting older context in background..."
	}
	return app.threadCompactionStatus[threadId]
}
