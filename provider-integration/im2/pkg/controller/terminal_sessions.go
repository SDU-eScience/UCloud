package controller

import (
	"context"
	"fmt"
	"net/http"
	"sync"
	"time"

	ws "github.com/gorilla/websocket"
	cfg "ucloud.dk/pkg/config"
	"ucloud.dk/shared/pkg/log"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

type TerminalActivityKind int

const (
	TerminalActivityInput TerminalActivityKind = iota
	TerminalActivityOutput
	TerminalActivityBusy
	TerminalActivityCommandDone
)

type TerminalMuxTransport struct {
	ReadFrame       func() (orcapi.TerminalFrame, error)
	WriteFrame      func(orcapi.TerminalFrame) error
	Close           func()
	FallbackRead    func([]byte) (int, error)
	FallbackWrite   func([]byte) (int, error)
	FallbackResize  func(cols int, rows int)
	FallbackWarning string
}

type terminalConnectTokenEntry struct {
	SessionId string
	Job       orcapi.Job
	Username  string
	ExpiresAt time.Time
}

type terminalRankTransport struct {
	Rank      int
	Transport *TerminalMuxTransport
	WriteMu   sync.Mutex
	Closed    bool
}

type terminalWsPane struct {
	ChannelId uint16
	Rank      int
	Handle    string
	Transport *terminalRankTransport
	Fallback  *TerminalMuxTransport
	Ctx       context.Context
	Cancel    context.CancelFunc
}

type terminalWsSession struct {
	SessionId  string
	Job        orcapi.Job
	Username   string
	Conn       *ws.Conn
	WriteMu    sync.Mutex
	Mu         sync.Mutex
	Panes      map[uint16]*terminalWsPane
	Transports map[int]*terminalRankTransport
	Cancel     context.CancelFunc
}

var terminalTokensMu sync.Mutex
var terminalConnectTokens = map[string]terminalConnectTokenEntry{}

var terminalActiveWsMu sync.Mutex
var terminalActiveWsBySession = map[string]*terminalWsSession{}

var terminalWsUpgrader = ws.Upgrader{
	EnableCompression: true,
	CheckOrigin: func(r *http.Request) bool {
		return true
	},
}

const terminalTokenTtl = 60 * time.Second
const terminalPingInterval = 25 * time.Second

func initTerminalSessions() {
	if RunsServerCode() {
		orcapi.JobsProviderTerminalSessionConnect.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionProviderConnectRequest) (orcapi.TerminalSessionProviderConnectResponse, *util.HttpError) {
			if Jobs.OpenTerminalMux == nil {
				return orcapi.TerminalSessionProviderConnectResponse{}, util.HttpErr(http.StatusBadRequest, "persistent terminal sessions are not supported by this provider")
			}

			terminalCleanupExpiredTokens()

			tok := util.RandomToken(32)
			terminalTokensMu.Lock()
			terminalConnectTokens[tok] = terminalConnectTokenEntry{
				SessionId: request.SessionId,
				Job:       request.Job,
				Username:  request.Username,
				ExpiresAt: time.Now().Add(terminalTokenTtl),
			}
			terminalTokensMu.Unlock()

			return orcapi.TerminalSessionProviderConnectResponse{
				Token:          tok,
				DomainOverride: cfg.Provider.Hosts.SelfPublic.ToWebSocketUrl(),
			}, nil
		})

		orcapi.JobsProviderTerminalKillHandles.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionProviderKillHandlesRequest) (util.Empty, *util.HttpError) {
			if Jobs.KillTerminalHandles == nil || len(request.Handles) == 0 {
				return util.Empty{}, nil
			}
			byRank := map[int][]string{}
			for _, target := range request.Handles {
				if orcapi.TerminalValidateHandle(target.BackendHandle) {
					byRank[target.Rank] = append(byRank[target.Rank], target.BackendHandle)
				}
			}
			for rank, handles := range byRank {
				_ = Jobs.KillTerminalHandles(&request.Job, rank, handles)
			}
			return util.Empty{}, nil
		})

		orcapi.JobsProviderTerminalSessionOpenFolder.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionProviderOpenFolderRequest) (orcapi.TerminalSessionProviderOpenFolderResponse, *util.HttpError) {
			if Jobs.OpenFolderTerminal == nil {
				return orcapi.TerminalSessionProviderOpenFolderResponse{}, util.HttpErr(http.StatusBadRequest, "folder terminal sessions are not supported by this provider")
			}

			username := request.Username
			if username == "" {
				username = info.Actor.Username
			}
			owner := orcapi.ResourceOwner{
				CreatedBy: username,
			}

			ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
			defer cancel()
			return Jobs.OpenFolderTerminal(ctx, owner, request.Folder)
		})
	}

	if RunsUserCode() {
		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/terminal-ws", cfg.Provider.Id),
			terminalWsHandleHttp,
		)
	}
}

func terminalCleanupExpiredTokens() {
	now := time.Now()
	terminalTokensMu.Lock()
	for k, entry := range terminalConnectTokens {
		if now.After(entry.ExpiresAt) {
			delete(terminalConnectTokens, k)
		}
	}
	terminalTokensMu.Unlock()
}

func terminalConsumeToken(token string) (terminalConnectTokenEntry, bool) {
	terminalTokensMu.Lock()
	defer terminalTokensMu.Unlock()

	entry, ok := terminalConnectTokens[token]
	if !ok {
		return terminalConnectTokenEntry{}, false
	}
	delete(terminalConnectTokens, token)
	if time.Now().After(entry.ExpiresAt) {
		return terminalConnectTokenEntry{}, false
	}
	return entry, true
}

func terminalWsWriteMessage(session *terminalWsSession, messageType int, payload []byte) error {
	session.WriteMu.Lock()
	defer session.WriteMu.Unlock()
	_ = session.Conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	return session.Conn.WriteMessage(messageType, payload)
}

func terminalWsSendControl(session *terminalWsSession, channelId uint16, msg orcapi.TerminalControl) error {
	return terminalWsWriteMessage(session, ws.BinaryMessage, orcapi.TerminalEncodeControl(channelId, msg))
}

func terminalWsSendError(session *terminalWsSession, channelId uint16, message string) {
	_ = terminalWsSendControl(session, channelId, orcapi.TerminalControl{
		Op:       orcapi.TerminalOpStatus,
		Status:   orcapi.TerminalStatusError,
		ExitCode: 1,
		Message:  message,
	})
}

func terminalRankWriteFrame(rt *terminalRankTransport, frame orcapi.TerminalFrame) error {
	rt.WriteMu.Lock()
	defer rt.WriteMu.Unlock()
	return rt.Transport.WriteFrame(frame)
}

func terminalWsHandleHttp(writer http.ResponseWriter, request *http.Request) {
	if !checkEnvoySecret(writer, request) {
		return
	}

	conn, err := terminalWsUpgrader.Upgrade(writer, request, nil)
	if err != nil {
		log.Info("Terminal WS upgrade failed: %v", err)
		return
	}
	defer util.SilentClose(conn)

	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	msgType, rawHello, readErr := conn.ReadMessage()
	if readErr != nil || msgType != ws.BinaryMessage {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})

	helloFrame, frameErr := orcapi.TerminalDecodeFrame(rawHello)
	if frameErr != nil || helloFrame.Kind != orcapi.TerminalFrameControl {
		return
	}

	hello, helloErr := orcapi.TerminalDecodeControl(helloFrame.Payload)
	if helloErr != nil || hello.Op != orcapi.TerminalOpHello || hello.Version != orcapi.TerminalProtoVersion {
		return
	}

	tokenEntry, ok := terminalConsumeToken(hello.Token)
	if !ok {
		return
	}

	sessionCtx, sessionCancel := context.WithCancel(context.Background())
	session := &terminalWsSession{
		SessionId:  tokenEntry.SessionId,
		Job:        tokenEntry.Job,
		Username:   tokenEntry.Username,
		Conn:       conn,
		Panes:      map[uint16]*terminalWsPane{},
		Transports: map[int]*terminalRankTransport{},
		Cancel:     sessionCancel,
	}

	terminalActiveWsMu.Lock()
	previous := terminalActiveWsBySession[session.SessionId]
	terminalActiveWsBySession[session.SessionId] = session
	terminalActiveWsMu.Unlock()

	if previous != nil {
		_ = terminalWsSendControl(previous, 0, orcapi.TerminalControl{
			Op:      orcapi.TerminalOpStatus,
			Status:  orcapi.TerminalStatusReplaced,
			Message: "Opened in another tab",
		})
		previous.Cancel()
		util.SilentClose(previous.Conn)
	}

	defer func() {
		sessionCancel()
		terminalWsCloseSession(session)
		terminalActiveWsMu.Lock()
		if terminalActiveWsBySession[session.SessionId] == session {
			delete(terminalActiveWsBySession, session.SessionId)
		}
		terminalActiveWsMu.Unlock()
	}()

	ackErr := terminalWsSendControl(session, 0, orcapi.TerminalControl{
		Op:      orcapi.TerminalOpHelloAck,
		Version: orcapi.TerminalProtoVersion,
	})
	if ackErr != nil {
		return
	}

	go func() {
		ticker := time.NewTicker(terminalPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-sessionCtx.Done():
				return
			case <-ticker.C:
				if terminalWsWriteMessage(session, ws.PingMessage, nil) != nil {
					return
				}
			}
		}
	}()

	for util.IsAlive && sessionCtx.Err() == nil {
		messageType, raw, readErr := conn.ReadMessage()
		if readErr != nil {
			break
		}
		if messageType != ws.BinaryMessage {
			continue
		}

		frame, decErr := orcapi.TerminalDecodeFrame(raw)
		if decErr != nil {
			continue
		}

		if frame.Kind == orcapi.TerminalFrameData {
			pane := terminalWsGetPane(session, frame.ChannelId)
			if pane == nil {
				continue
			}
			if Jobs.OnTerminalActivity != nil {
				Jobs.OnTerminalActivity(&session.Job, TerminalActivityInput)
			}
			if pane.Fallback != nil {
				_, _ = pane.Fallback.FallbackWrite(frame.Payload)
			} else if pane.Transport != nil {
				_ = terminalRankWriteFrame(pane.Transport, frame)
			}
			continue
		}

		if frame.Kind != orcapi.TerminalFrameControl {
			continue
		}

		msg, ctrlErr := orcapi.TerminalDecodeControl(frame.Payload)
		if ctrlErr != nil {
			continue
		}

		switch msg.Op {
		case orcapi.TerminalOpAttach:
			if frame.ChannelId == 0 {
				continue
			}
			go terminalWsAttachPane(sessionCtx, session, frame.ChannelId, msg)

		case orcapi.TerminalOpResize:
			pane := terminalWsGetPane(session, frame.ChannelId)
			if pane == nil {
				continue
			}
			if pane.Fallback != nil {
				if pane.Fallback.FallbackResize != nil {
					pane.Fallback.FallbackResize(max(msg.Cols, 1), max(msg.Rows, 1))
				}
			} else if pane.Transport != nil {
				_ = terminalRankWriteFrame(pane.Transport, frame)
			}

		case orcapi.TerminalOpDetach:
			terminalWsDetachPane(session, frame.ChannelId, false)

		case orcapi.TerminalOpKill:
			terminalWsDetachPane(session, frame.ChannelId, true)
		}
	}
}

func terminalWsGetPane(session *terminalWsSession, channelId uint16) *terminalWsPane {
	session.Mu.Lock()
	pane := session.Panes[channelId]
	session.Mu.Unlock()
	return pane
}

func terminalWsGetOrOpenRankTransport(
	sessionCtx context.Context,
	session *terminalWsSession,
	rank int,
) (*terminalRankTransport, *TerminalMuxTransport, *util.HttpError) {
	session.Mu.Lock()
	existing := session.Transports[rank]
	session.Mu.Unlock()
	if existing != nil && !existing.Closed {
		return existing, nil, nil
	}

	jobCopy := session.Job
	transport, err := Jobs.OpenTerminalMux(sessionCtx, &jobCopy, rank)
	if err != nil {
		return nil, nil, err
	}
	if transport.FallbackRead != nil {
		return nil, transport, nil
	}

	rt := &terminalRankTransport{
		Rank:      rank,
		Transport: transport,
	}

	session.Mu.Lock()
	prev := session.Transports[rank]
	if prev != nil && !prev.Closed {
		session.Mu.Unlock()
		transport.Close()
		return prev, nil, nil
	}
	session.Transports[rank] = rt
	session.Mu.Unlock()

	go terminalWsPumpRankTransport(sessionCtx, session, rt)
	return rt, nil, nil
}

func terminalWsPumpRankTransport(
	sessionCtx context.Context,
	session *terminalWsSession,
	rt *terminalRankTransport,
) {
	defer func() {
		session.Mu.Lock()
		rt.Closed = true
		if session.Transports[rt.Rank] == rt {
			delete(session.Transports, rt.Rank)
		}
		affected := make([]uint16, 0)
		for channelId, pane := range session.Panes {
			if pane.Transport == rt {
				affected = append(affected, channelId)
				delete(session.Panes, channelId)
				pane.Cancel()
			}
		}
		session.Mu.Unlock()

		rt.Transport.Close()

		if sessionCtx.Err() == nil {
			for _, channelId := range affected {
				terminalWsSendError(session, channelId, "terminal mux disconnected")
			}
		}
	}()

	for sessionCtx.Err() == nil {
		frame, err := rt.Transport.ReadFrame()
		if err != nil {
			return
		}
		if Jobs.OnTerminalActivity != nil {
			if frame.Kind == orcapi.TerminalFrameData {
				Jobs.OnTerminalActivity(&session.Job, TerminalActivityOutput)
			} else if frame.Kind == orcapi.TerminalFrameControl {
				msg, decErr := orcapi.TerminalDecodeControl(frame.Payload)
				if decErr == nil && msg.Op == orcapi.TerminalOpMeta {
					if msg.Busy {
						Jobs.OnTerminalActivity(&session.Job, TerminalActivityBusy)
					}
					if msg.CommandDone {
						Jobs.OnTerminalActivity(&session.Job, TerminalActivityCommandDone)
					}
				}
			}
		}
		encoded := orcapi.TerminalEncodeFrame(frame.Kind, frame.ChannelId, frame.Payload)
		writeErr := terminalWsWriteMessage(session, ws.BinaryMessage, encoded)
		if writeErr != nil {
			return
		}
	}
}

func terminalWsAttachPane(
	sessionCtx context.Context,
	session *terminalWsSession,
	channelId uint16,
	attach orcapi.TerminalControl,
) {
	terminalWsDetachPane(session, channelId, false)

	if !orcapi.TerminalValidateHandle(attach.Handle) {
		terminalWsSendError(session, channelId, "invalid terminal pane handle")
		return
	}

	if Jobs.OpenTerminalMux == nil {
		terminalWsSendError(session, channelId, "persistent terminals are not supported")
		return
	}
	if Jobs.OnTerminalActivity != nil {
		Jobs.OnTerminalActivity(&session.Job, TerminalActivityInput)
	}

	rt, fallback, err := terminalWsGetOrOpenRankTransport(sessionCtx, session, attach.Rank)
	if err != nil {
		log.Info("Failed to open terminal mux for job %s rank %d: %v", session.Job.Id, attach.Rank, err)
		terminalWsSendError(session, channelId, "failed to start persistent terminal")
		return
	}

	paneCtx, paneCancel := context.WithCancel(sessionCtx)
	pane := &terminalWsPane{
		ChannelId: channelId,
		Rank:      attach.Rank,
		Handle:    attach.Handle,
		Transport: rt,
		Fallback:  fallback,
		Ctx:       paneCtx,
		Cancel:    paneCancel,
	}

	session.Mu.Lock()
	session.Panes[channelId] = pane
	session.Mu.Unlock()

	if fallback != nil {
		if fallback.FallbackResize != nil {
			fallback.FallbackResize(max(attach.Cols, 1), max(attach.Rows, 1))
		}
		_ = terminalWsSendControl(session, channelId, orcapi.TerminalControl{
			Op:       orcapi.TerminalOpReady,
			Fallback: true,
			Warning:  fallback.FallbackWarning,
		})
		terminalWsReadFallback(paneCtx, session, pane)
		return
	}

	sourceHandle := attach.SourceHandle
	if sourceHandle != "" && !orcapi.TerminalValidateHandle(sourceHandle) {
		sourceHandle = ""
	}
	attachErr := terminalRankWriteFrame(rt, orcapi.TerminalControlFrame(channelId, orcapi.TerminalControl{
		Op:           orcapi.TerminalOpAttach,
		Cols:         max(attach.Cols, 1),
		Rows:         max(attach.Rows, 1),
		LastOffset:   attach.LastOffset,
		Handle:       attach.Handle,
		SourceHandle: sourceHandle,
		WorkDir:      attach.WorkDir,
	}))
	if attachErr != nil {
		terminalWsDetachPane(session, channelId, false)
		terminalWsSendError(session, channelId, "failed to attach persistent terminal")
	}
}

func terminalWsReadFallback(paneCtx context.Context, session *terminalWsSession, pane *terminalWsPane) {
	defer func() {
		if paneCtx.Err() == nil {
			_ = terminalWsSendControl(session, pane.ChannelId, orcapi.TerminalControl{
				Op:     orcapi.TerminalOpStatus,
				Status: orcapi.TerminalStatusExited,
			})
		}
		terminalWsDetachPane(session, pane.ChannelId, false)
	}()

	buf := make([]byte, 4*1024)
	for paneCtx.Err() == nil {
		n, err := pane.Fallback.FallbackRead(buf)
		if n > 0 {
			_ = terminalWsWriteMessage(session, ws.BinaryMessage, orcapi.TerminalEncodeFrame(orcapi.TerminalFrameData, pane.ChannelId, buf[:n]))
		}
		if err != nil {
			return
		}
	}
}

func terminalWsDetachPane(session *terminalWsSession, channelId uint16, killPersistent bool) {
	session.Mu.Lock()
	pane, ok := session.Panes[channelId]
	if ok {
		delete(session.Panes, channelId)
	}
	session.Mu.Unlock()

	if !ok {
		return
	}

	pane.Cancel()

	if pane.Fallback != nil {
		pane.Fallback.Close()
		return
	}

	if pane.Transport != nil {
		msg := orcapi.TerminalControl{
			Op: orcapi.TerminalOpDetach,
		}
		if killPersistent {
			msg = orcapi.TerminalControl{
				Op:     orcapi.TerminalOpKill,
				Handle: pane.Handle,
			}
		}
		_ = terminalRankWriteFrame(pane.Transport, orcapi.TerminalControlFrame(channelId, msg))
	}
}

func terminalWsCloseSession(session *terminalWsSession) {
	session.Mu.Lock()
	panes := make([]*terminalWsPane, 0, len(session.Panes))
	for id, pane := range session.Panes {
		panes = append(panes, pane)
		delete(session.Panes, id)
	}
	transports := make([]*terminalRankTransport, 0, len(session.Transports))
	for rank, rt := range session.Transports {
		rt.Closed = true
		transports = append(transports, rt)
		delete(session.Transports, rank)
	}
	session.Mu.Unlock()

	for _, pane := range panes {
		pane.Cancel()
		if pane.Fallback != nil {
			pane.Fallback.Close()
		}
	}
	for _, rt := range transports {
		rt.Transport.Close()
	}
}
