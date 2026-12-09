package job_introspection

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
)

const (
	agentHostDaemonIdleTimeout = 60 * time.Second
	agentHostEventRingLimit    = 512
	agentHostStreamFlushTick   = 50 * time.Millisecond
	agentHostCheckpointTick    = 5 * time.Second
	agentHostWatchPollTick     = 2 * time.Second
	agentHostWatchedBinaryPath = "/opt/ucloud-exe/ucloud-job-introspection"
)

type AgentHostServer struct {
	Mu             sync.Mutex
	Turns          map[string]*AgentHostTurn
	ActiveConns    int
	NextSubId      int
	IdleTimer      *time.Timer
	Processes      *agentloop.AgentProcessManager
	BinaryHash     string
	UpgradePending bool
	OnIdle         func()
}

type AgentHostTurn struct {
	Mu                      sync.Mutex
	ThreadId                string
	ParentThreadId          string
	SubagentMode            string
	JobId                   string
	AgentToken              string
	ProviderBase            string
	AssistantIndex          int
	ModelName               string
	StartedAt               int64
	Revision                int64
	RunState                string
	Thread                  agentloop.AgentPersistedThread
	InternetAccess          string
	InternetAccessRequested bool
	AllowExposePorts        bool
	WorkDir                 string
	WorkbenchId             string
	WorkbenchName           string
	InitScript              string
	InitScriptCacheEnabled  bool
	Pending                 *agentloop.AgentPendingApproval
	Cancel                  context.CancelFunc
	NextSeq                 uint64
	Events                  []agentloop.AgentStreamEvent
	Subscribers             map[int]chan agentloop.AgentStreamEvent
	ApprovalCh              map[string]chan agentloop.AgentApprovalDecision
	Done                    chan struct{}
}

func agentHostSocketDir() string {
	return fmt.Sprintf("/tmp/.ucloud-agent-%d", os.Getuid())
}

func agentHostDaemonSocketPath() string {
	return filepath.Join(agentHostSocketDir(), "daemon.sock")
}

func agentHostProviderBase(hint string) string {
	hint = strings.TrimRight(strings.TrimSpace(hint), "/")
	if hint != "" {
		return hint
	}
	ipBytes, err := os.ReadFile("/opt/ucloud/provider-hostname.txt")
	if err != nil {
		return ""
	}
	providerIP := strings.TrimSpace(string(ipBytes))
	if providerIP == "" {
		return ""
	}
	return fmt.Sprintf("http://%s:42000", providerIP)
}

func agentHostRunCli(args []string) {
	if len(args) == 0 {
		os.Exit(1)
	}
	switch args[0] {
	case "probe":
		os.Exit(0)
	case "daemon":
		if err := agentHostRunDaemon(); err != nil {
			os.Exit(1)
		}
	case "mux":
		if err := agentHostRunMuxStdio(); err != nil {
			os.Exit(1)
		}
	default:
		os.Exit(1)
	}
}

func agentHostFileSha256(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer func() {
		_ = f.Close()
	}()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func agentHostSelfBinaryHash() string {
	exePath, err := os.Executable()
	if err != nil {
		return ""
	}
	return agentHostFileSha256(exePath)
}

func agentHostWatchedBinaryState() string {
	info, err := os.Stat(agentHostWatchedBinaryPath)
	if err != nil || info.IsDir() {
		return ""
	}
	return fmt.Sprintf("%d %d", info.Size(), info.ModTime().UnixNano())
}

func agentHostNewServer() *AgentHostServer {
	srv := &AgentHostServer{
		Turns:      map[string]*AgentHostTurn{},
		Processes:  agentloop.AgentNewProcessManager(),
		BinaryHash: agentHostSelfBinaryHash(),
	}
	srv.Processes.SetOnChange(func(info agentloop.AgentProcessInfo) {
		rootThreadId := strings.TrimSpace(info.ThreadId)
		list := srv.Processes.ListForThread(rootThreadId)
		srv.Mu.Lock()
		var targets []*AgentHostTurn
		for _, turn := range srv.Turns {
			turn.Mu.Lock()
			turnRoot := strings.TrimSpace(turn.ParentThreadId)
			if turnRoot == "" {
				turnRoot = turn.ThreadId
			}
			active := turn.RunState == agentloop.AgentRunStateRunning || turn.RunState == agentloop.AgentRunStateAwaitingApproval
			turn.Mu.Unlock()
			if active && (rootThreadId == "" || turnRoot == rootThreadId) {
				targets = append(targets, turn)
			}
		}
		agentHostRefreshIdleLocked(srv)
		srv.Mu.Unlock()
		for _, turn := range targets {
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "processes",
				RunState:  agentloop.AgentRunStateRunning,
				Processes: list,
			})
		}
	})
	return srv
}

func agentHostRefreshIdleLocked(srv *AgentHostServer) {
	if srv.OnIdle == nil {
		return
	}
	activeTurns := 0
	for _, turn := range srv.Turns {
		turn.Mu.Lock()
		running := turn.RunState == agentloop.AgentRunStateRunning || turn.RunState == agentloop.AgentRunStateAwaitingApproval
		turn.Mu.Unlock()
		if running {
			activeTurns++
		}
	}
	hasRunningProcesses := srv.Processes != nil && srv.Processes.HasRunning()
	if srv.UpgradePending && activeTurns == 0 && !hasRunningProcesses {
		if srv.IdleTimer != nil {
			srv.IdleTimer.Stop()
			srv.IdleTimer = nil
		}
		onIdle := srv.OnIdle
		go onIdle()
		return
	}
	if srv.ActiveConns > 0 || activeTurns > 0 || hasRunningProcesses {
		if srv.IdleTimer != nil {
			srv.IdleTimer.Stop()
			srv.IdleTimer = nil
		}
		return
	}
	if srv.IdleTimer == nil {
		srv.IdleTimer = time.AfterFunc(agentHostDaemonIdleTimeout, func() {
			srv.Mu.Lock()
			stillActive := srv.ActiveConns
			for _, turn := range srv.Turns {
				turn.Mu.Lock()
				if turn.RunState == agentloop.AgentRunStateRunning || turn.RunState == agentloop.AgentRunStateAwaitingApproval {
					stillActive++
				}
				turn.Mu.Unlock()
			}
			runningProcs := srv.Processes != nil && srv.Processes.HasRunning()
			srv.IdleTimer = nil
			onIdle := srv.OnIdle
			srv.Mu.Unlock()
			if stillActive == 0 && !runningProcs && onIdle != nil {
				onIdle()
			}
		})
	}
}

func agentHostRunDaemon() error {
	dir := agentHostSocketDir()
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	sockPath := agentHostDaemonSocketPath()
	_ = os.Remove(sockPath)

	listener, err := net.Listen("unix", sockPath)
	if err != nil {
		return err
	}
	_ = os.Chmod(sockPath, 0600)
	sockInfo, _ := os.Stat(sockPath)
	removeOwnSocket := func() {
		if sockInfo == nil {
			_ = os.Remove(sockPath)
			return
		}
		if curInfo, statErr := os.Stat(sockPath); statErr == nil && os.SameFile(sockInfo, curInfo) {
			_ = os.Remove(sockPath)
		}
	}
	defer func() {
		_ = listener.Close()
		removeOwnSocket()
	}()

	srv := agentHostNewServer()
	done := make(chan struct{})
	var closeOnce sync.Once
	srv.OnIdle = func() {
		closeOnce.Do(func() {
			if srv.Processes != nil {
				srv.Processes.Close()
			}
			removeOwnSocket()
			close(done)
			_ = listener.Close()
		})
	}

	initialWatchedState := agentHostWatchedBinaryState()
	go func() {
		ticker := time.NewTicker(agentHostWatchPollTick)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				nextState := agentHostWatchedBinaryState()
				if nextState == "" {
					continue
				}
				if initialWatchedState == "" {
					initialWatchedState = nextState
				}
				if nextState != initialWatchedState {
					watchedHash := agentHostFileSha256(agentHostWatchedBinaryPath)
					if watchedHash != "" && watchedHash != srv.BinaryHash {
						srv.Mu.Lock()
						srv.UpgradePending = true
						agentHostRefreshIdleLocked(srv)
						srv.Mu.Unlock()
						return
					}
					initialWatchedState = nextState
				}
			}
		}
	}()

	srv.Mu.Lock()
	agentHostRefreshIdleLocked(srv)
	srv.Mu.Unlock()

	for {
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			select {
			case <-done:
				return nil
			default:
				return acceptErr
			}
		}
		go agentHostServeConn(srv, conn)
	}
}

func agentHostCheckDaemonUpgrade(conn net.Conn, myHash string) bool {
	if myHash == "" {
		return false
	}
	_ = conn.SetDeadline(time.Now().Add(1 * time.Second))
	defer func() {
		_ = conn.SetDeadline(time.Time{})
	}()
	if err := agentloop.AgentMuxWriteMessage(conn, agentloop.AgentMuxMessage{
		Op:         agentloop.AgentMuxOpStatus,
		BinaryHash: myHash,
	}); err != nil {
		return true
	}
	reply, err := agentloop.AgentMuxReadMessage(conn)
	if err != nil {
		return true
	}
	if reply.Op == agentloop.AgentMuxOpStatusReply && reply.BinaryHash != "" && reply.BinaryHash != myHash && len(reply.ActiveThreads) == 0 {
		return true
	}
	return false
}

func agentHostDialOrSpawnDaemon() (net.Conn, error) {
	sockPath := agentHostDaemonSocketPath()
	myHash := agentHostSelfBinaryHash()
	conn, err := net.DialTimeout("unix", sockPath, 1*time.Second)
	if err == nil {
		if !agentHostCheckDaemonUpgrade(conn, myHash) {
			return conn, nil
		}
		_ = conn.Close()
		waitDeadline := time.Now().Add(1500 * time.Millisecond)
		for time.Now().Before(waitDeadline) {
			if _, statErr := os.Stat(sockPath); os.IsNotExist(statErr) {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
	}
	_ = os.Remove(sockPath)

	exePath, exeErr := os.Executable()
	if exeErr != nil {
		return nil, exeErr
	}
	daemonCmd := exec.Command(exePath, "agent", "daemon")
	daemonCmd.Stdin = nil
	daemonCmd.Stdout = nil
	daemonCmd.Stderr = nil
	daemonCmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if startErr := daemonCmd.Start(); startErr != nil {
		return nil, startErr
	}
	_ = daemonCmd.Process.Release()

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		conn, err = net.DialTimeout("unix", sockPath, 300*time.Millisecond)
		if err == nil {
			return conn, nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return nil, errors.New("timed out waiting for ucloud agent daemon")
}

func agentHostRunMuxStdio() error {
	conn, err := agentHostDialOrSpawnDaemon()
	if err != nil {
		return err
	}
	defer func() {
		_ = conn.Close()
	}()

	go func() {
		_, _ = io.Copy(conn, os.Stdin)
		_ = conn.Close()
	}()

	_, _ = io.Copy(os.Stdout, conn)
	return nil
}

func agentHostServeConn(srv *AgentHostServer, conn net.Conn) {
	defer func() {
		_ = conn.Close()
	}()

	srv.Mu.Lock()
	srv.ActiveConns++
	agentHostRefreshIdleLocked(srv)
	srv.Mu.Unlock()

	var writeMu sync.Mutex
	writeMsg := func(msg agentloop.AgentMuxMessage) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return agentloop.AgentMuxWriteMessage(conn, msg)
	}

	attachedSubs := map[string]int{}
	var attachedMu sync.Mutex
	detachAll := func() {
		attachedMu.Lock()
		defer attachedMu.Unlock()
		for threadId, subId := range attachedSubs {
			srv.Mu.Lock()
			turn := srv.Turns[threadId]
			srv.Mu.Unlock()
			if turn != nil {
				turn.Mu.Lock()
				if ch, ok := turn.Subscribers[subId]; ok {
					delete(turn.Subscribers, subId)
					close(ch)
				}
				turn.Mu.Unlock()
			}
			delete(attachedSubs, threadId)
		}
	}
	defer func() {
		detachAll()
		srv.Mu.Lock()
		srv.ActiveConns--
		agentHostRefreshIdleLocked(srv)
		srv.Mu.Unlock()
	}()

	attachTurn := func(turn *AgentHostTurn, lastSeq uint64) {
		srv.Mu.Lock()
		srv.NextSubId++
		subId := srv.NextSubId
		srv.Mu.Unlock()

		ch := make(chan agentloop.AgentStreamEvent, 128)
		turn.Mu.Lock()
		snapshot := turn.Thread
		runState := turn.RunState
		var replay []agentloop.AgentStreamEvent
		for _, ev := range turn.Events {
			if ev.Seq > lastSeq {
				replay = append(replay, ev)
			}
		}
		turn.Subscribers[subId] = ch
		turn.Mu.Unlock()

		attachedMu.Lock()
		if oldSubId, exists := attachedSubs[turn.ThreadId]; exists {
			turn.Mu.Lock()
			if oldCh, ok := turn.Subscribers[oldSubId]; ok {
				delete(turn.Subscribers, oldSubId)
				close(oldCh)
			}
			turn.Mu.Unlock()
		}
		attachedSubs[turn.ThreadId] = subId
		attachedMu.Unlock()

		_ = writeMsg(agentloop.AgentMuxMessage{
			Op:       agentloop.AgentMuxOpSnapshot,
			ThreadId: turn.ThreadId,
			RunState: runState,
			Thread:   &snapshot,
		})
		for _, ev := range replay {
			evCopy := ev
			if err := writeMsg(agentloop.AgentMuxMessage{
				Op:       agentloop.AgentMuxOpEvent,
				ThreadId: turn.ThreadId,
				Event:    &evCopy,
			}); err != nil {
				return
			}
		}

		go func() {
			for ev := range ch {
				evCopy := ev
				if err := writeMsg(agentloop.AgentMuxMessage{
					Op:       agentloop.AgentMuxOpEvent,
					ThreadId: turn.ThreadId,
					Event:    &evCopy,
				}); err != nil {
					return
				}
			}
		}()
	}

	for {
		msg, err := agentloop.AgentMuxReadMessage(conn)
		if err != nil {
			return
		}
		switch msg.Op {
		case agentloop.AgentMuxOpStartTurn:
			if msg.StartTurn == nil || strings.TrimSpace(msg.StartTurn.ThreadId) == "" {
				_ = writeMsg(agentloop.AgentMuxMessage{Op: agentloop.AgentMuxOpError, Error: "invalid start_turn payload"})
				continue
			}
			turn := agentHostStartTurn(srv, *msg.StartTurn)
			attachTurn(turn, 0)

		case agentloop.AgentMuxOpAttach:
			srv.Mu.Lock()
			turn := srv.Turns[msg.ThreadId]
			srv.Mu.Unlock()
			if turn == nil {
				_ = writeMsg(agentloop.AgentMuxMessage{
					Op:       agentloop.AgentMuxOpSnapshot,
					ThreadId: msg.ThreadId,
					RunState: agentloop.AgentRunStateIdle,
				})
				continue
			}
			attachTurn(turn, msg.LastSeq)

		case agentloop.AgentMuxOpStopTurn:
			srv.Mu.Lock()
			turn := srv.Turns[msg.ThreadId]
			srv.Mu.Unlock()
			if turn != nil {
				turn.Mu.Lock()
				cancel := turn.Cancel
				turn.Mu.Unlock()
				if cancel != nil {
					cancel()
				}
			}

		case agentloop.AgentMuxOpApprovalResponse:
			srv.Mu.Lock()
			turn := srv.Turns[msg.ThreadId]
			srv.Mu.Unlock()
			if turn != nil && msg.ApprovalDecision != nil {
				turn.Mu.Lock()
				ch := turn.ApprovalCh[msg.ToolCallId]
				if ch == nil && len(turn.ApprovalCh) == 1 {
					for _, candidate := range turn.ApprovalCh {
						ch = candidate
					}
				}
				turn.Mu.Unlock()
				if ch != nil {
					select {
					case ch <- *msg.ApprovalDecision:
					default:
					}
				}
			}

		case agentloop.AgentMuxOpListProcesses:
			var procs []agentloop.AgentProcessInfo
			if srv.Processes != nil {
				procs = srv.Processes.ListForThread(msg.ThreadId)
			}
			_ = writeMsg(agentloop.AgentMuxMessage{
				Op:        agentloop.AgentMuxOpProcessesReply,
				ThreadId:  msg.ThreadId,
				Processes: procs,
			})

		case agentloop.AgentMuxOpKillProcess:
			var killErr string
			if srv.Processes != nil && strings.TrimSpace(msg.ProcessId) != "" {
				if err := srv.Processes.Kill(strings.TrimSpace(msg.ProcessId)); err != nil {
					killErr = err.Error()
				}
			}
			var procs []agentloop.AgentProcessInfo
			if srv.Processes != nil {
				procs = srv.Processes.ListForThread(msg.ThreadId)
			}
			_ = writeMsg(agentloop.AgentMuxMessage{
				Op:        agentloop.AgentMuxOpProcessesReply,
				ThreadId:  msg.ThreadId,
				Processes: procs,
				Error:     killErr,
			})

		case agentloop.AgentMuxOpStatus:
			srv.Mu.Lock()
			var active []string
			for id, turn := range srv.Turns {
				turn.Mu.Lock()
				if turn.RunState == agentloop.AgentRunStateRunning || turn.RunState == agentloop.AgentRunStateAwaitingApproval {
					active = append(active, id)
				}
				turn.Mu.Unlock()
			}
			daemonHash := srv.BinaryHash
			upgradeMismatch := msg.BinaryHash != "" && daemonHash != "" && msg.BinaryHash != daemonHash
			if upgradeMismatch {
				srv.UpgradePending = true
			}
			srv.Mu.Unlock()
			_ = writeMsg(agentloop.AgentMuxMessage{
				Op:            agentloop.AgentMuxOpStatusReply,
				ActiveThreads: active,
				BinaryHash:    daemonHash,
			})
			if upgradeMismatch && len(active) == 0 {
				srv.Mu.Lock()
				agentHostRefreshIdleLocked(srv)
				srv.Mu.Unlock()
				return
			}
		}
	}
}

func agentHostEmit(turn *AgentHostTurn, ev agentloop.AgentStreamEvent) {
	turn.Mu.Lock()
	turn.NextSeq++
	ev.Seq = turn.NextSeq
	ev.ThreadId = turn.ThreadId
	ev.AssistantIndex = turn.AssistantIndex
	turn.Events = append(turn.Events, ev)
	if len(turn.Events) > agentHostEventRingLimit {
		turn.Events = turn.Events[len(turn.Events)-agentHostEventRingLimit:]
	}
	subs := make([]chan agentloop.AgentStreamEvent, 0, len(turn.Subscribers))
	for _, ch := range turn.Subscribers {
		subs = append(subs, ch)
	}
	turn.Mu.Unlock()

	for _, ch := range subs {
		select {
		case ch <- ev:
		default:
		}
	}
}

func agentHostStartTurn(srv *AgentHostServer, payload agentloop.AgentStartTurnPayload) *AgentHostTurn {
	srv.Mu.Lock()
	if existing, ok := srv.Turns[payload.ThreadId]; ok {
		existing.Mu.Lock()
		cancel := existing.Cancel
		existing.Mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}

	turnCtx, cancel := context.WithCancel(context.Background())
	turn := &AgentHostTurn{
		ThreadId:       payload.ThreadId,
		ParentThreadId: strings.TrimSpace(payload.ParentThreadId),
		SubagentMode:   strings.TrimSpace(payload.SubagentMode),
		JobId:          payload.JobId,
		AgentToken:     payload.AgentToken,
		ProviderBase:   agentHostProviderBase(payload.ProviderHost),
		AssistantIndex: payload.AssistantIndex,
		ModelName:      payload.Request.Model,
		StartedAt:      payload.StartedAt,
		Revision:       payload.Revision,
		RunState:       agentloop.AgentRunStateRunning,
		Thread:         payload.Thread,
		InternetAccess: payload.InternetAccess,
		Cancel:         cancel,
		Subscribers:    map[int]chan agentloop.AgentStreamEvent{},
		ApprovalCh:     map[string]chan agentloop.AgentApprovalDecision{},
		Done:           make(chan struct{}),
	}
	turn.Thread.RunState = agentloop.AgentRunStateRunning
	turn.Thread.PendingApproval = nil
	srv.Turns[payload.ThreadId] = turn
	agentHostRefreshIdleLocked(srv)
	srv.Mu.Unlock()

	go agentHostRunTurn(srv, turnCtx, turn, payload)
	return turn
}

func agentHostRunTurn(srv *AgentHostServer, ctx context.Context, turn *AgentHostTurn, payload agentloop.AgentStartTurnPayload) {
	defer func() {
		close(turn.Done)
		srv.Mu.Lock()
		agentHostRefreshIdleLocked(srv)
		srv.Mu.Unlock()
	}()

	httpClient := &http.Client{Timeout: 0}
	webFetchCacheDir := filepath.Join(agentHostSocketDir(), "webfetch-"+payload.ThreadId)
	baseUsage := payload.Thread.Usage

	var bufMu sync.Mutex
	var contentBuf strings.Builder
	var iterationBuf strings.Builder
	var reasoningBuf strings.Builder
	var reasoningSegBuf strings.Builder
	var outputTokens int64
	var firstTokenAt int64
	iterationSeq := int64(0)
	sealedSeq := int64(0)
	dirty := false

	flushStream := func() {
		bufMu.Lock()
		if !dirty {
			bufMu.Unlock()
			return
		}
		content := contentBuf.String()
		iteration := iterationBuf.String()
		seq := iterationSeq
		reasoning := reasoningBuf.String()
		segment := reasoningSegBuf.String()
		tokens := outputTokens
		firstTok := firstTokenAt
		dirty = false
		bufMu.Unlock()

		turn.Mu.Lock()
		agentHostUpdateAssistantLocked(turn, content, reasoning, segment, strings.TrimSpace(content) == "", firstTok, 0, tokens, 0)
		var streamPart agentloop.AgentMessagePart
		hasStreamPart := false
		if seq == sealedSeq {
			streamPart, hasStreamPart = agentHostUpsertStreamingTextPartLocked(turn, iteration)
		}
		turn.Mu.Unlock()

		if hasStreamPart {
			partCopy := streamPart
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
		}

		agentHostEmit(turn, agentloop.AgentStreamEvent{
			Kind:             "delta",
			ModelName:        turn.ModelName,
			StartedAt:        turn.StartedAt,
			FirstTokenAt:     firstTok,
			Content:          content,
			Reasoning:        reasoning,
			ReasoningSegment: segment,
			OutputTokens:     tokens,
			RunState:         agentloop.AgentRunStateRunning,
		})
	}

	streamQuit := make(chan struct{})
	streamDone := make(chan struct{})
	go func() {
		defer close(streamDone)
		ticker := time.NewTicker(agentHostStreamFlushTick)
		cpTicker := time.NewTicker(agentHostCheckpointTick)
		defer ticker.Stop()
		defer cpTicker.Stop()
		for {
			select {
			case <-ticker.C:
				flushStream()
			case <-cpTicker.C:
				flushStream()
				agentHostCheckpoint(httpClient, turn, false)
			case <-streamQuit:
				flushStream()
				return
			}
		}
	}()

	request := payload.Request
	maxIter := payload.MaxIterations
	lowTimeWarned := false

	for _, skill := range payload.PreloadedSkills {
		if skill.Scope != "workbench" && len(skill.StageFiles) > 0 {
			_, _ = agentloop.AgentStageSkillFilesNoFollow(skill)
		}
	}
	var seenNestedMu sync.Mutex
	seenNestedDirs := map[string]bool{}

	isSubagent := strings.TrimSpace(payload.ParentThreadId) != ""
	subagentMode := strings.TrimSpace(payload.SubagentMode)

	buildTools := func(ws *agentloop.AgentWorkspaceContext) []agentloop.AgentChatTool {
		if payload.DisableTools {
			return nil
		}
		var tools []agentloop.AgentChatTool
		if isSubagent && subagentMode == "explore" {
			for _, ft := range agentloop.AgentFileTools() {
				switch ft.Function.Name {
				case agentloop.AgentToolNameRead, agentloop.AgentToolNameGlob, agentloop.AgentToolNameGrep:
					tools = append(tools, ft)
				}
			}
			tools = append(tools, agentloop.AgentToolDefRequestExtendTime())
			if ws == nil || ws.DynamicFolderMounts {
				tools = append(tools, agentloop.AgentToolDefRequestFolderMount())
			}
		} else {
			tools = []agentloop.AgentChatTool{
				agentloop.AgentToolDefBash(),
				agentloop.AgentToolDefAttachJobFile(),
				agentloop.AgentToolDefExposePort(),
				agentloop.AgentToolDefClosePort(),
				agentloop.AgentToolDefRequestExtendTime(),
			}
			tools = append(tools, agentloop.AgentFileTools()...)
			tools = append(tools, agentloop.AgentProcessTools()...)
			if ws == nil || ws.DynamicFolderMounts {
				tools = append(tools, agentloop.AgentToolDefRequestFolderMount())
			}
			if !isSubagent {
				tools = append(tools, agentloop.AgentToolDefQuestion(), agentloop.AgentToolDefSpawnSubagent(), agentloop.AgentToolDefSubagent())
				if ws != nil && strings.TrimSpace(ws.WorkbenchId) != "" {
					tools = append(tools, agentloop.AgentToolDefTestInitScript(ws.InitScriptCacheEnabled))
					tools = append(tools, agentloop.AgentToolDefProposeInitScriptUpdate(false))
				}
			}
		}
		if ws != nil {
			for _, s := range ws.Skills {
				if !s.DisableModelInvocation {
					tools = append(tools, agentloop.AgentToolDefSkill())
					break
				}
			}
		}
		turn.Mu.Lock()
		internetEnabled := turn.InternetAccess == "enabled" || turn.InternetAccess == "granted"
		internetRequested := turn.InternetAccessRequested
		turn.Mu.Unlock()
		if internetEnabled {
			tools = append(tools, agentloop.AgentToolDefWebFetch())
		} else if !internetRequested {
			tools = append(tools, agentloop.AgentToolDefRequestInternetAccess())
		}
		if !isSubagent {
			tools = append(tools, payload.ExtraTools...)
		}
		return tools
	}

	deps := agentloop.AgentLoopDeps{
		MaxIterations: maxIter,
		ContextWindow: payload.ContextWindow,
		PrepareIteration: func(iterCtx context.Context, req *agentloop.AgentChatRequest) {
			wsCtx := agentHostFetchWorkspaceContext(iterCtx, httpClient, turn)
			if wsCtx != nil {
				turn.Mu.Lock()
				if strings.TrimSpace(wsCtx.WorkDir) != "" {
					turn.WorkDir = strings.TrimSpace(wsCtx.WorkDir)
				}
				turn.WorkbenchId = strings.TrimSpace(wsCtx.WorkbenchId)
				turn.WorkbenchName = strings.TrimSpace(wsCtx.WorkbenchName)
				turn.InitScript = wsCtx.InitScript
				turn.InitScriptCacheEnabled = wsCtx.InitScriptCacheEnabled
				if strings.TrimSpace(wsCtx.InternetAccess) != "" {
					turn.InternetAccess = strings.TrimSpace(wsCtx.InternetAccess)
				}
				turn.InternetAccessRequested = wsCtx.InternetAccessRequested
				turn.AllowExposePorts = wsCtx.AllowExposePorts
				turn.Mu.Unlock()
			}
			tools := buildTools(wsCtx)
			req.Tools = tools
			if len(tools) > 0 {
				parallel := true
				req.ParallelToolCalls = &parallel
			}
			var avail []string
			for _, t := range tools {
				avail = append(avail, t.Function.Name)
			}
			turn.Mu.Lock()
			internetEnabled := turn.InternetAccess == "enabled" || turn.InternetAccess == "granted"
			internetRequested := turn.InternetAccessRequested
			turn.Mu.Unlock()
			var wsInstructions []agentloop.AgentInstructionEntry
			var wsSkills []agentloop.AgentSkillSummary
			if wsCtx != nil {
				wsInstructions = wsCtx.Instructions
				wsSkills = wsCtx.Skills
			}
			sysPrompt := agentloop.AgentBuildSystemPrompt(agentloop.AgentPromptOptions{
				ModelTitle:              payload.ModelTitle,
				ModelProvider:           payload.ModelProvider,
				DisableTools:            payload.DisableTools,
				HasTranscription:        payload.HasTranscription && !isSubagent,
				HasImages:               (payload.HasImageGen || payload.HasImageEdit) && !isSubagent,
				AvailableTools:          avail,
				InternetDenied:          !internetEnabled,
				InternetAccessRequested: internetRequested,
				Workspace:               wsCtx,
				IsSubagent:              isSubagent,
				SubagentMode:            subagentMode,
				Instructions:            wsInstructions,
				Skills:                  wsSkills,
			})
			if len(req.Messages) > 0 && req.Messages[0].Role == "system" && req.Messages[0].Content.String() != sysPrompt {
				req.Messages[0].Content = agentloop.AgentTextContent(sysPrompt)
			}
			if wsCtx != nil && wsCtx.TimeRemainingSeconds > 0 && wsCtx.TimeRemainingSeconds <= 10*60 && !lowTimeWarned {
				lowTimeWarned = true
				req.Messages = append(req.Messages, agentloop.AgentChatMessage{
					Role:    "system",
					Content: agentloop.AgentTextContent(fmt.Sprintf("Notice: less than %d minute(s) remain on this workbench job. Call request_extend_time if you need more time to finish.", max(1, wsCtx.TimeRemainingSeconds/60))),
				})
			}
			if wsCtx != nil && wsCtx.TimeRemainingSeconds > 15*60 {
				lowTimeWarned = false
			}
		},
		StreamChat: func(streamCtx context.Context, req agentloop.AgentChatRequest, onChunk func(agentloop.AgentChatStreamChunk)) error {
			return agentHostStreamChat(streamCtx, httpClient, turn, req, onChunk)
		},
		CheckWebFetchAccess: func(checkCtx context.Context, targetURL string) string {
			turn.Mu.Lock()
			state := turn.InternetAccess
			turn.Mu.Unlock()
			if state == "enabled" || state == "granted" {
				return ""
			}
			return "internet access is disabled for this workbench"
		},
		ExecuteTool: func(toolCtx context.Context, call agentloop.AgentChatToolCall) agentloop.AgentToolResult {
			return agentHostExecuteTool(toolCtx, httpClient, srv, turn, call, webFetchCacheDir, &seenNestedMu, seenNestedDirs)
		},
		OnDelta: func(contentDelta string, reasoningDelta string, tokens int64) {
			bufMu.Lock()
			if contentDelta != "" {
				contentBuf.WriteString(contentDelta)
				iterationBuf.WriteString(contentDelta)
				dirty = true
			}
			if reasoningDelta != "" {
				reasoningBuf.WriteString(reasoningDelta)
				reasoningSegBuf.WriteString(reasoningDelta)
				dirty = true
			}
			if tokens > outputTokens {
				outputTokens = tokens
				dirty = true
			}
			if firstTokenAt == 0 && (contentDelta != "" || reasoningDelta != "") {
				firstTokenAt = time.Now().UnixMilli()
			}
			bufMu.Unlock()
		},
		OnSealReasoning: func(segment string) {
			bufMu.Lock()
			reasoningSegBuf.Reset()
			bufMu.Unlock()
			part := agentloop.AgentMessagePart{
				Kind:   "thinking",
				Body:   segment,
				Status: "completed",
			}
			turn.Mu.Lock()
			agentHostAppendPartLocked(turn, part)
			turn.Mu.Unlock()
			partCopy := part
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
		},
		OnSealText: func(text string) {
			bufMu.Lock()
			iterationBuf.Reset()
			iterationSeq++
			seq := iterationSeq
			bufMu.Unlock()
			part := agentloop.AgentMessagePart{
				Kind:   "text",
				Text:   text,
				Status: "completed",
			}
			turn.Mu.Lock()
			sealedSeq = seq
			agentHostSealTextPartLocked(turn, part)
			turn.Mu.Unlock()
			partCopy := part
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
		},
		OnToolPart: func(part agentloop.AgentMessagePart) {
			turn.Mu.Lock()
			agentHostAppendPartLocked(turn, part)
			turn.Mu.Unlock()
			partCopy := part
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
		},
		OnExtraPart: func(part agentloop.AgentMessagePart) {
			turn.Mu.Lock()
			agentHostAppendPartLocked(turn, part)
			turn.Mu.Unlock()
			partCopy := part
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
		},
		OnCompaction: func(ev agentloop.AgentCompactionEvent) {
			part := agentloop.AgentCompactionSummaryPart(ev)
			turn.Mu.Lock()
			agentHostAppendPartLocked(turn, part)
			turn.Mu.Unlock()
			partCopy := part
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "part",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				Part:      &partCopy,
				RunState:  agentloop.AgentRunStateRunning,
			})
			agentHostCheckpoint(httpClient, turn, false)
		},
		OnUsage: func(usage agentloop.AgentChatUsage, lastUsage agentloop.AgentChatUsage) {
			turn.Mu.Lock()
			agentHostApplyUsageLocked(turn, baseUsage, usage, lastUsage)
			turn.Mu.Unlock()
			agentHostEmit(turn, agentloop.AgentStreamEvent{
				Kind:      "usage",
				ModelName: turn.ModelName,
				StartedAt: turn.StartedAt,
				RunState:  agentloop.AgentRunStateRunning,
				Usage:     usage,
				LastUsage: lastUsage,
			})
		},
		OnCheckpoint: func(cpCtx context.Context, content string, reasoning string, usage agentloop.AgentChatUsage, lastUsage agentloop.AgentChatUsage) {
			flushStream()
			turn.Mu.Lock()
			agentHostApplyUsageLocked(turn, baseUsage, usage, lastUsage)
			turn.Mu.Unlock()
			agentHostCheckpoint(httpClient, turn, false)
		},
	}

	outcome := agentloop.AgentLoopRun(ctx, deps, &request)

	close(streamQuit)
	<-streamDone

	finalContent := outcome.Content
	if outcome.Err != nil && ctx.Err() == nil {
		finalContent = outcome.Err.Error()
	}
	finishedAt := time.Now().UnixMilli()
	firstTok := outcome.FirstTokenAt
	if firstTok == 0 {
		firstTok = finishedAt
	}

	turn.Mu.Lock()
	if finalContent == "" && !agentHostHasNonTextPartLocked(turn) {
		finalContent = "(no response)"
	}
	agentHostUpdateAssistantLocked(turn, finalContent, outcome.Reasoning, "", false, firstTok, finishedAt, outcome.Usage.CompletionTokens, outcome.GenerationMs)
	agentHostApplyUsageLocked(turn, baseUsage, outcome.Usage, outcome.LastUsage)
	turn.RunState = agentloop.AgentRunStateIdle
	turn.Thread.RunState = agentloop.AgentRunStateIdle
	turn.Thread.PendingApproval = nil
	turn.Pending = nil
	turn.Thread.UpdatedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	turn.Mu.Unlock()

	agentHostCheckpoint(httpClient, turn, true)

	errText := ""
	if outcome.Err != nil && ctx.Err() == nil {
		errText = outcome.Err.Error()
	}
	agentHostEmit(turn, agentloop.AgentStreamEvent{
		Kind:         "complete",
		ModelName:    turn.ModelName,
		StartedAt:    turn.StartedAt,
		FirstTokenAt: firstTok,
		FinishedAt:   finishedAt,
		Content:      finalContent,
		Reasoning:    outcome.Reasoning,
		OutputTokens: outcome.Usage.CompletionTokens,
		GenerationMs: outcome.GenerationMs,
		RunState:     agentloop.AgentRunStateIdle,
		Error:        errText,
		Usage:        outcome.Usage,
		LastUsage:    outcome.LastUsage,
	})
}

func agentHostExecuteTool(
	ctx context.Context,
	client *http.Client,
	srv *AgentHostServer,
	turn *AgentHostTurn,
	call agentloop.AgentChatToolCall,
	webFetchCacheDir string,
	seenNestedMu *sync.Mutex,
	seenNestedDirs map[string]bool,
) agentloop.AgentToolResult {
	name := strings.TrimSpace(call.Function.Name)
	if call.Id == "" {
		call.Id = name
	}

	switch name {
	case agentloop.AgentToolNameBash:
		var args struct {
			Command    string `json:"command"`
			Cwd        string `json:"cwd"`
			TimeoutMs  int    `json:"timeout_ms"`
			Background bool   `json:"background"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		turn.Mu.Lock()
		defaultCwd := turn.WorkDir
		turn.Mu.Unlock()
		if strings.TrimSpace(args.Cwd) == "" {
			args.Cwd = defaultCwd
		}
		if args.Background {
			if errMsg := agentloop.AgentBashValidate(args.Command); errMsg != "" {
				return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
			}
			if srv == nil || srv.Processes == nil {
				msg := "background process manager is unavailable"
				return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
			}
			workDir := strings.TrimSpace(defaultCwd)
			if workDir == "" {
				workDir = agentloop.AgentDefaultWorkspaceDir
			}
			cwd := strings.TrimSpace(args.Cwd)
			if cwd == "" {
				cwd = workDir
			}
			if !filepath.IsAbs(cwd) {
				cwd = filepath.Join(workDir, cwd)
			}
			rootThreadId := strings.TrimSpace(turn.ParentThreadId)
			if rootThreadId == "" {
				rootThreadId = turn.ThreadId
			}
			info, startErr := srv.Processes.StartForThread(rootThreadId, args.Command, cwd)
			if startErr != nil {
				return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, startErr.Error()), Error: startErr.Error()}
			}
			time.Sleep(250 * time.Millisecond)
			output, _ := srv.Processes.Output(info.Id, 0, 0, 64*1024)
			return agentloop.AgentProcessStartResult(call.Id, info, output)
		}
		result := agentloop.AgentBashRunLocal(ctx, args.Command, args.Cwd, agentloop.AgentBashTimeout(args.TimeoutMs))
		return agentloop.AgentBashToolResult(call.Id, result)

	case agentloop.AgentToolNameWebFetch:
		return agentloop.AgentWebFetchRun(ctx, call, webFetchCacheDir, nil)

	case agentloop.AgentToolNameRequestInternetAccess:
		var args struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
		turn.Mu.Lock()
		alreadyEnabled := turn.InternetAccess == "enabled" || turn.InternetAccess == "granted"
		alreadyRequested := turn.InternetAccessRequested
		workbenchId := turn.WorkbenchId
		turn.Mu.Unlock()
		if alreadyEnabled {
			out := agentloop.AgentToolJSON(map[string]any{"status": "granted"})
			return agentloop.AgentToolResult{Message: agentloop.AgentToolMessage(call.Id, out), Output: out}
		}
		if alreadyRequested {
			msg := "internet access has already been requested for this workbench; tell the user they can enable it manually in the workbench settings if still required"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
			Active:      true,
			Kind:        agentloop.AgentApprovalInternet,
			ThreadId:    turn.ThreadId,
			ToolCallId:  call.Id,
			WorkbenchId: workbenchId,
			Title:       "Enable internet access for this workbench?",
			Reason:      strings.TrimSpace(args.Reason),
		})
		turn.Mu.Lock()
		turn.InternetAccessRequested = true
		if decision.Approved {
			turn.InternetAccess = "enabled"
		} else {
			turn.InternetAccess = "disabled"
		}
		turn.Mu.Unlock()
		if decision.Approved {
			out := agentloop.AgentToolJSON(map[string]any{
				"status":  "granted",
				"message": "Internet access is now enabled for this workbench.",
			})
			return agentloop.AgentToolResult{
				Message: agentloop.AgentToolMessage(call.Id, out),
				Output:  out,
			}
		}
		msg := decision.Error
		if msg == "" {
			msg = "internet access was declined; do not request it again — if still required, inform the user they can enable it manually in the workbench settings"
		}
		return agentloop.AgentToolResult{
			Message: agentloop.AgentToolMessage(call.Id, agentloop.AgentToolJSON(map[string]any{"status": "denied", "message": msg})),
			Error:   msg,
		}

	case agentloop.AgentToolNameRequestFolderMount:
		var args struct {
			Reason        string `json:"reason"`
			FolderHint    string `json:"folder_hint"`
			SuggestedPath string `json:"suggested_path"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
			Active:        true,
			Kind:          agentloop.AgentApprovalFolderMount,
			ThreadId:      turn.ThreadId,
			ToolCallId:    call.Id,
			Title:         "Mount folder into the job?",
			Reason:        strings.TrimSpace(args.Reason),
			FolderHint:    strings.TrimSpace(args.FolderHint),
			SuggestedPath: strings.TrimSpace(args.SuggestedPath),
		})
		if decision.Approved {
			out := agentloop.AgentToolJSON(map[string]any{
				"status":      "mounted",
				"folder_path": decision.FolderPath,
				"mount_path":  decision.MountPath,
			})
			return agentloop.AgentToolResult{Message: agentloop.AgentToolMessage(call.Id, out), Output: out}
		}
		msg := decision.Error
		if msg == "" {
			msg = "folder mount was declined by the user"
		}
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}

	case agentloop.AgentToolNameRequestExtendTime:
		var args struct {
			Reason        string `json:"reason"`
			ExtendMinutes int    `json:"extend_minutes"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		if args.ExtendMinutes <= 0 {
			args.ExtendMinutes = 60
		}
		decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
			Active:                 true,
			Kind:                   agentloop.AgentApprovalExtendTime,
			ThreadId:               turn.ThreadId,
			ToolCallId:             call.Id,
			Title:                  "Extend job time?",
			Reason:                 strings.TrimSpace(args.Reason),
			SuggestedExtendMinutes: args.ExtendMinutes,
		})
		if decision.Approved {
			out := agentloop.AgentToolJSON(map[string]any{
				"status":           "extended",
				"extended_minutes": decision.ExtendedByMins,
			})
			return agentloop.AgentToolResult{Message: agentloop.AgentToolMessage(call.Id, out), Output: out}
		}
		msg := decision.Error
		if msg == "" {
			msg = "time extension was declined by the user"
		}
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}

	case agentloop.AgentToolNameTestInitScript:
		var args struct {
			Mode      string `json:"mode"`
			Script    string `json:"script"`
			TimeoutMs int    `json:"timeout_ms"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		mode := strings.ToLower(strings.TrimSpace(args.Mode))
		if mode == "" {
			mode = "local"
		}
		if mode != "local" && mode != "build" {
			msg := "mode must be \"local\" or \"build\""
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		script := strings.TrimSpace(args.Script)
		if script == "" {
			if wsCtx := agentHostFetchWorkspaceContext(ctx, client, turn); wsCtx != nil {
				script = strings.TrimSpace(wsCtx.InitScript)
			}
			if script == "" {
				turn.Mu.Lock()
				script = strings.TrimSpace(turn.InitScript)
				turn.Mu.Unlock()
			}
		}
		if script == "" {
			msg := "no initialization script found to test; pass the script parameter"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		if mode == "build" {
			analysis := agentloop.AgentInitScriptAnalyze(script)
			if analysis.SyntaxError != "" {
				encoded := agentloop.AgentToolJSON(map[string]any{
					"mode":         "build",
					"success":      false,
					"stage":        "syntax",
					"syntax_error": analysis.SyntaxError,
					"warnings":     analysis.Warnings,
					"error":        "bash syntax error: " + analysis.SyntaxError,
				})
				return agentloop.AgentToolResult{
					Message: agentloop.AgentToolMessage(call.Id, encoded),
					Output:  encoded,
					Error:   "bash syntax error",
				}
			}
			proxyCall := call
			proxyCall.Function.Arguments = agentloop.AgentToolJSON(map[string]any{"script": script})
			return agentHostProxyTool(ctx, client, turn, proxyCall)
		}
		res := agentloop.AgentInitScriptRunLocal(ctx, script, agentloop.AgentBashTimeout(args.TimeoutMs))
		payload := map[string]any{
			"mode":        "local",
			"success":     res.Success,
			"exit_code":   res.ExitCode,
			"duration_ms": res.DurationMs,
		}
		if res.TimedOut {
			payload["timed_out"] = true
		}
		if res.Stdout != "" {
			payload["stdout"] = res.Stdout
		}
		if res.Stderr != "" {
			payload["stderr"] = res.Stderr
		}
		if res.SyntaxError != "" {
			payload["syntax_error"] = res.SyntaxError
		}
		if len(res.Warnings) > 0 {
			payload["warnings"] = res.Warnings
		}
		if res.Error != "" {
			payload["error"] = res.Error
		}
		encoded := agentloop.AgentToolJSON(payload)
		return agentloop.AgentToolResult{
			Message: agentloop.AgentToolMessage(call.Id, encoded),
			Output:  encoded,
			Error:   res.Error,
		}

	case agentloop.AgentToolNameProposeInitScriptUpdate:
		var args struct {
			Reason     string `json:"reason"`
			InitScript string `json:"init_script"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		workbenchId := ""
		workbenchName := ""
		currentScript := ""
		if wsCtx := agentHostFetchWorkspaceContext(ctx, client, turn); wsCtx != nil {
			workbenchId = strings.TrimSpace(wsCtx.WorkbenchId)
			workbenchName = strings.TrimSpace(wsCtx.WorkbenchName)
			currentScript = wsCtx.InitScript
		}
		if workbenchId == "" {
			turn.Mu.Lock()
			workbenchId = strings.TrimSpace(turn.WorkbenchId)
			workbenchName = strings.TrimSpace(turn.WorkbenchName)
			currentScript = turn.InitScript
			turn.Mu.Unlock()
		}
		if workbenchId == "" {
			msg := "no workbench is associated with this job"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
			Active:              true,
			Kind:                agentloop.AgentApprovalInitScriptUpdate,
			ThreadId:            turn.ThreadId,
			ToolCallId:          call.Id,
			Title:               "Update workbench initialization script?",
			Reason:              strings.TrimSpace(args.Reason),
			WorkbenchId:         workbenchId,
			SuggestedName:       workbenchName,
			CurrentInitScript:   currentScript,
			SuggestedInitScript: strings.TrimSpace(args.InitScript),
			RestartWorkbench:    false,
		})
		if decision.Approved {
			savedScript := decision.InitScript
			if savedScript == "" && decision.InitScriptPath != "" {
				savedScript = strings.TrimSpace(args.InitScript)
			}
			turn.Mu.Lock()
			turn.InitScript = savedScript
			turn.Mu.Unlock()
			out := agentloop.AgentToolJSON(map[string]any{
				"status":           "saved",
				"workbench_id":     workbenchId,
				"init_script_path": decision.InitScriptPath,
				"init_script":      savedScript,
				"message":          "Workbench initialization script saved. It will be applied automatically on future workbench restarts.",
			})
			return agentloop.AgentToolResult{Message: agentloop.AgentToolMessage(call.Id, out), Output: out}
		}
		msg := decision.Error
		if msg == "" {
			msg = "initialization script update was declined by the user"
		}
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}

	case agentloop.AgentToolNameQuestion:
		questions, errMsg := agentloop.AgentParseQuestionArgs(call)
		if errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		title := questions[0].Header
		if len(questions) > 1 {
			title = fmt.Sprintf("%d questions", len(questions))
		}
		decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
			Active:     true,
			Kind:       agentloop.AgentApprovalQuestion,
			ThreadId:   turn.ThreadId,
			ToolCallId: call.Id,
			Title:      title,
			Questions:  questions,
		})
		return agentloop.AgentFormatQuestionResult(call.Id, questions, decision)

	case agentloop.AgentToolNameExposePort:
		var args struct {
			Port   int    `json:"port"`
			Name   string `json:"name"`
			Reason string `json:"reason"`
			TLS    bool   `json:"tls"`
			Path   string `json:"path"`
		}
		if errMsg := agentloop.AgentToolDecodeArgs(call, &args); errMsg != "" {
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
		}
		if args.Port < 1 || args.Port > 65535 {
			msg := "port must be between 1 and 65535"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		portName := strings.TrimSpace(args.Name)
		if portName == "" {
			portName = fmt.Sprintf("port-%d", args.Port)
		}
		portPath := strings.TrimSpace(args.Path)
		if portPath != "" && (!strings.HasPrefix(portPath, "/") || strings.HasPrefix(portPath, "//")) {
			msg := "path must be a relative path starting with /"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}

		turn.Mu.Lock()
		allowExpose := turn.AllowExposePorts
		workbenchId := turn.WorkbenchId
		turn.Mu.Unlock()

		if !allowExpose {
			decision := agentHostRequestApproval(ctx, client, turn, agentloop.AgentPendingApproval{
				Active:         true,
				Kind:           agentloop.AgentApprovalExposePort,
				ThreadId:       turn.ThreadId,
				ToolCallId:     call.Id,
				WorkbenchId:    workbenchId,
				Title:          fmt.Sprintf("Expose port %d (%s)?", args.Port, portName),
				Reason:         strings.TrimSpace(args.Reason),
				ExposePortName: portName,
				ExposePort:     args.Port,
				ExposePortTLS:  args.TLS,
				ExposePortPath: portPath,
			})
			if !decision.Approved {
				msg := decision.Error
				if msg == "" {
					msg = "port exposure was declined by the user"
				}
				return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
			}
			if decision.AlwaysAllow {
				turn.Mu.Lock()
				turn.AllowExposePorts = true
				turn.Mu.Unlock()
			}
		}

		proxyCall := call
		proxyCall.Function.Arguments = agentloop.AgentToolJSON(map[string]any{
			"port": args.Port,
			"name": portName,
			"tls":  args.TLS,
			"path": portPath,
		})
		return agentHostProxyTool(ctx, client, turn, proxyCall)

	case "generate_image", "edit_image", "transcribe_file", agentloop.AgentToolNameAttachJobFile, agentloop.AgentToolNameClosePort, agentloop.AgentToolNameSpawnSubagent, agentloop.AgentToolNameSubagent:
		return agentHostProxyTool(ctx, client, turn, call)

	case agentloop.AgentToolNameSkill:
		return agentHostProxySkill(ctx, client, turn, call)

	case agentloop.AgentToolNameRead, agentloop.AgentToolNameWrite, agentloop.AgentToolNameEdit:
		workDir := agentHostWorkDir(turn)
		res := agentloop.AgentFileToolExecute(call, workDir)
		if res.Error == "" && seenNestedDirs != nil {
			var pathArgs struct {
				Path string `json:"path"`
			}
			if json.Unmarshal([]byte(call.Function.Arguments), &pathArgs) == nil && strings.TrimSpace(pathArgs.Path) != "" {
				seenNestedMu.Lock()
				nested := agentloop.AgentFindNestedInstructionsNoFollow(workDir, pathArgs.Path, seenNestedDirs)
				seenNestedMu.Unlock()
				if len(nested) > 0 {
					var obj map[string]any
					if json.Unmarshal([]byte(res.Output), &obj) == nil && obj != nil {
						obj["nested_instructions"] = nested
						updated := agentloop.AgentToolJSON(obj)
						res.Output = updated
						res.Message = agentloop.AgentToolMessage(call.Id, updated)
					}
				}
			}
		}
		return res

	case agentloop.AgentToolNameGlob, agentloop.AgentToolNameGrep:
		return agentloop.AgentFileToolExecute(call, agentHostWorkDir(turn))

	case agentloop.AgentToolNameProcess:
		if srv == nil || srv.Processes == nil {
			msg := "background process manager is unavailable"
			return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
		}
		return agentloop.AgentProcessToolExecute(call, srv.Processes, agentHostWorkDir(turn))

	default:
		msg := fmt.Sprintf("tool %q is not supported", name)
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, msg), Error: msg}
	}
}

func agentHostWorkDir(turn *AgentHostTurn) string {
	turn.Mu.Lock()
	workDir := strings.TrimSpace(turn.WorkDir)
	turn.Mu.Unlock()
	if workDir == "" {
		return agentloop.AgentDefaultWorkspaceDir
	}
	return workDir
}

func agentHostRequestApproval(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
	approval agentloop.AgentPendingApproval,
) agentloop.AgentApprovalDecision {
	key := approval.ToolCallId
	if key == "" {
		key = approval.Kind
	}
	ch := make(chan agentloop.AgentApprovalDecision, 1)

	turn.Mu.Lock()
	turn.ApprovalCh[key] = ch
	turn.RunState = agentloop.AgentRunStateAwaitingApproval
	turn.Thread.RunState = agentloop.AgentRunStateAwaitingApproval
	approvalCopy := approval
	turn.Pending = &approvalCopy
	turn.Thread.PendingApproval = &approvalCopy
	turn.Mu.Unlock()

	agentHostCheckpoint(client, turn, false)
	agentHostEmit(turn, agentloop.AgentStreamEvent{
		Kind:     "approval",
		Approval: &approvalCopy,
		RunState: agentloop.AgentRunStateAwaitingApproval,
	})

	defer func() {
		turn.Mu.Lock()
		delete(turn.ApprovalCh, key)
		turn.Pending = nil
		turn.Thread.PendingApproval = nil
		if turn.RunState == agentloop.AgentRunStateAwaitingApproval {
			turn.RunState = agentloop.AgentRunStateRunning
			turn.Thread.RunState = agentloop.AgentRunStateRunning
		}
		turn.Mu.Unlock()
		agentHostEmit(turn, agentloop.AgentStreamEvent{
			Kind:     "approval",
			Approval: &agentloop.AgentPendingApproval{Active: false, ThreadId: turn.ThreadId},
			RunState: agentloop.AgentRunStateRunning,
		})
	}()

	select {
	case decision := <-ch:
		return decision
	case <-ctx.Done():
		return agentloop.AgentApprovalDecision{Approved: false, Error: "cancelled"}
	}
}

func agentHostStreamChat(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
	req agentloop.AgentChatRequest,
	onChunk func(agentloop.AgentChatStreamChunk),
) error {
	payload := agentloop.AgentInternalChatStreamRequest{
		ThreadId: turn.ThreadId,
		JobId:    turn.JobId,
		Request:  req,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, turn.ProviderBase+agentloop.AgentInternalChatStreamPath, bytes.NewReader(body))
		if err != nil {
			return err
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Authorization", "Bearer "+turn.AgentToken)

		resp, err := client.Do(httpReq)
		if err != nil {
			lastErr = err
			time.Sleep(time.Duration(attempt+1) * time.Second)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			errBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			if resp.StatusCode >= 500 {
				lastErr = fmt.Errorf("inference stream failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(errBytes)))
				time.Sleep(time.Duration(attempt+1) * time.Second)
				continue
			}
			return fmt.Errorf("inference stream failed (%d): %s", resp.StatusCode, strings.TrimSpace(string(errBytes)))
		}

		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for scanner.Scan() {
			var line agentloop.AgentInternalChatStreamLine
			if unmarshalErr := json.Unmarshal(scanner.Bytes(), &line); unmarshalErr != nil {
				continue
			}
			if line.Error != "" {
				_ = resp.Body.Close()
				return errors.New(line.Error)
			}
			if line.Chunk != nil {
				onChunk(*line.Chunk)
			}
			if line.Done {
				_ = resp.Body.Close()
				return nil
			}
		}
		scanErr := scanner.Err()
		_ = resp.Body.Close()
		return scanErr
	}
	return lastErr
}

func agentHostProxySkill(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
	call agentloop.AgentChatToolCall,
) agentloop.AgentToolResult {
	proxyResp, errMsg := agentHostCallToolProxy(ctx, client, turn, call)
	if errMsg != "" {
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
	}
	if proxyResp.Error != "" {
		return agentloop.AgentToolResult{
			Message: agentloop.AgentToolError(call.Id, proxyResp.Error),
			Output:  proxyResp.Output,
			Error:   proxyResp.Error,
			Parts:   proxyResp.Parts,
		}
	}
	output := proxyResp.Output
	if proxyResp.LoadedSkill != nil && proxyResp.LoadedSkill.Scope != "workbench" && len(proxyResp.LoadedSkill.StageFiles) > 0 {
		loaded := *proxyResp.LoadedSkill
		if stageDir, stageErr := agentloop.AgentStageSkillFilesNoFollow(loaded); stageErr == nil && stageDir != "" {
			loaded.BaseDir = stageDir
			output = agentloop.AgentFormatSkillLoadedOutput(loaded)
		}
	}
	return agentloop.AgentToolResult{
		Message: agentloop.AgentToolMessage(call.Id, output),
		Output:  output,
		Parts:   proxyResp.Parts,
	}
}

func agentHostCallToolProxy(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
	call agentloop.AgentChatToolCall,
) (agentloop.AgentInternalToolProxyResponse, string) {
	reqBody, err := json.Marshal(agentloop.AgentInternalToolProxyRequest{
		ThreadId:       turn.ThreadId,
		JobId:          turn.JobId,
		AssistantIndex: turn.AssistantIndex,
		ModelName:      turn.ModelName,
		StartedAt:      turn.StartedAt,
		Call:           call,
	})
	if err != nil {
		return agentloop.AgentInternalToolProxyResponse{}, err.Error()
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, turn.ProviderBase+agentloop.AgentInternalToolProxyPath, bytes.NewReader(reqBody))
	if err != nil {
		return agentloop.AgentInternalToolProxyResponse{}, err.Error()
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+turn.AgentToken)

	resp, err := client.Do(httpReq)
	if err != nil {
		return agentloop.AgentInternalToolProxyResponse{}, err.Error()
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		msg := strings.TrimSpace(string(raw))
		if msg == "" {
			msg = fmt.Sprintf("tool proxy failed (%d)", resp.StatusCode)
		}
		return agentloop.AgentInternalToolProxyResponse{}, msg
	}
	var proxyResp agentloop.AgentInternalToolProxyResponse
	if err := json.NewDecoder(resp.Body).Decode(&proxyResp); err != nil {
		return agentloop.AgentInternalToolProxyResponse{}, err.Error()
	}
	return proxyResp, ""
}

func agentHostProxyTool(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
	call agentloop.AgentChatToolCall,
) agentloop.AgentToolResult {
	proxyResp, errMsg := agentHostCallToolProxy(ctx, client, turn, call)
	if errMsg != "" {
		return agentloop.AgentToolResult{Message: agentloop.AgentToolError(call.Id, errMsg), Error: errMsg}
	}
	if proxyResp.Error != "" {
		return agentloop.AgentToolResult{
			Message: agentloop.AgentToolError(call.Id, proxyResp.Error),
			Output:  proxyResp.Output,
			Error:   proxyResp.Error,
			Parts:   proxyResp.Parts,
		}
	}
	return agentloop.AgentToolResult{
		Message: agentloop.AgentToolMessage(call.Id, proxyResp.Output),
		Output:  proxyResp.Output,
		Parts:   proxyResp.Parts,
	}
}

func agentHostFetchWorkspaceContext(
	ctx context.Context,
	client *http.Client,
	turn *AgentHostTurn,
) *agentloop.AgentWorkspaceContext {
	reqBody, err := json.Marshal(agentloop.AgentInternalWorkspaceContextRequest{
		ThreadId: turn.ThreadId,
		JobId:    turn.JobId,
	})
	if err != nil {
		return nil
	}
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, turn.ProviderBase+agentloop.AgentInternalWorkspaceContextPath, bytes.NewReader(reqBody))
	if err != nil {
		return nil
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+turn.AgentToken)

	resp, err := client.Do(httpReq)
	if err != nil {
		return nil
	}
	defer func() {
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var out agentloop.AgentInternalWorkspaceContextResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Error != "" {
		return nil
	}
	return &out.Context
}

func agentHostCheckpoint(client *http.Client, turn *AgentHostTurn, final bool) {
	turn.Mu.Lock()
	threadCopy := turn.Thread
	expectedRev := turn.Revision
	token := turn.AgentToken
	base := turn.ProviderBase
	jobId := turn.JobId
	threadId := turn.ThreadId
	turn.Mu.Unlock()

	if data, err := json.Marshal(threadCopy); err == nil {
		_ = os.WriteFile(filepath.Join(agentHostSocketDir(), "thread-"+threadId+".json"), data, 0600)
	}

	reqBody, err := json.Marshal(agentloop.AgentInternalThreadCheckpointRequest{
		ThreadId:         threadId,
		JobId:            jobId,
		ExpectedRevision: expectedRev,
		Thread:           threadCopy,
		Final:            final,
	})
	if err != nil {
		return
	}

	attempts := 2
	if final {
		attempts = 6
	}
	for attempt := 0; attempt < attempts; attempt++ {
		reqCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		httpReq, reqErr := http.NewRequestWithContext(reqCtx, http.MethodPost, base+agentloop.AgentInternalThreadCheckpointPath, bytes.NewReader(reqBody))
		if reqErr != nil {
			cancel()
			return
		}
		httpReq.Header.Set("Content-Type", "application/json")
		httpReq.Header.Set("Authorization", "Bearer "+token)

		resp, doErr := client.Do(httpReq)
		cancel()
		if doErr != nil {
			time.Sleep(time.Duration(attempt+1) * time.Second)
			continue
		}
		var cpResp agentloop.AgentInternalThreadCheckpointResponse
		_ = json.NewDecoder(resp.Body).Decode(&cpResp)
		_ = resp.Body.Close()

		if resp.StatusCode == http.StatusOK && cpResp.Revision > 0 {
			turn.Mu.Lock()
			turn.Revision = cpResp.Revision
			turn.Thread.Revision = cpResp.Revision
			turn.Mu.Unlock()
			return
		}
		if resp.StatusCode == http.StatusConflict && cpResp.Revision > 0 {
			turn.Mu.Lock()
			turn.Revision = cpResp.Revision
			turn.Thread.Revision = cpResp.Revision
			turn.Mu.Unlock()
			return
		}
		if resp.StatusCode >= 500 {
			time.Sleep(time.Duration(attempt+1) * time.Second)
			continue
		}
		return
	}
}

func agentHostUpdateAssistantLocked(
	turn *AgentHostTurn,
	content string,
	reasoning string,
	activeReasoning string,
	reasoningOpen bool,
	firstTokenAt int64,
	finishedAt int64,
	outputTokens int64,
	generationMs int64,
) {
	if turn.AssistantIndex < 0 || turn.AssistantIndex >= len(turn.Thread.Messages) {
		return
	}
	msg := &turn.Thread.Messages[turn.AssistantIndex]
	msg.Content = content
	msg.Reasoning = reasoning
	msg.ModelName = turn.ModelName
	if turn.StartedAt > 0 {
		msg.StartedAt = time.UnixMilli(turn.StartedAt).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if firstTokenAt > 0 {
		msg.FirstTokenAt = time.UnixMilli(firstTokenAt).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	if finishedAt > 0 {
		msg.FinishedAt = time.UnixMilli(finishedAt).UTC().Format("2006-01-02T15:04:05.000Z")
		msg.GeneratedAt = msg.FinishedAt
	}
	if outputTokens > 0 {
		msg.OutputTokens = outputTokens
	}
	msg.GenerationMs = generationMs

	kept := make([]agentloop.AgentMessagePart, 0, len(msg.Parts)+1)
	for _, part := range msg.Parts {
		if part.Kind == "thinking" && part.Status == "running" {
			continue
		}
		kept = append(kept, part)
	}
	if strings.TrimSpace(activeReasoning) != "" {
		reasoningPart := agentloop.AgentMessagePart{
			Kind:   "thinking",
			Body:   strings.TrimLeft(activeReasoning, "\n"),
			Open:   reasoningOpen,
			Status: "running",
		}
		insertAt := len(kept)
		for i := len(kept) - 1; i >= 0; i-- {
			if kept[i].Kind == "text" && kept[i].Status == "running" {
				insertAt = i
				break
			}
		}
		kept = append(kept, agentloop.AgentMessagePart{})
		copy(kept[insertAt+1:], kept[insertAt:])
		kept[insertAt] = reasoningPart
	}
	msg.Parts = kept
	if finishedAt > 0 && strings.TrimSpace(content) != "" && !agentHostPartsHaveText(msg.Parts) {
		msg.Parts = append(msg.Parts, agentloop.AgentMessagePart{Kind: "text", Text: content, Status: "completed"})
	}
}

func agentHostPartsHaveText(parts []agentloop.AgentMessagePart) bool {
	for _, part := range parts {
		if part.Kind == "text" {
			return true
		}
	}
	return false
}

func agentHostUpsertStreamingTextPartLocked(turn *AgentHostTurn, text string) (agentloop.AgentMessagePart, bool) {
	if turn.AssistantIndex < 0 || turn.AssistantIndex >= len(turn.Thread.Messages) {
		return agentloop.AgentMessagePart{}, false
	}
	msg := &turn.Thread.Messages[turn.AssistantIndex]
	index := -1
	for i := len(msg.Parts) - 1; i >= 0; i-- {
		if msg.Parts[i].Kind == "text" && msg.Parts[i].Status == "running" {
			index = i
			break
		}
	}
	if strings.TrimSpace(text) == "" {
		if index >= 0 {
			msg.Parts = append(msg.Parts[:index], msg.Parts[index+1:]...)
		}
		return agentloop.AgentMessagePart{}, false
	}
	if index >= 0 {
		msg.Parts[index].Text = text
		return msg.Parts[index], true
	}
	msg.Parts = append(msg.Parts, agentloop.AgentMessagePart{
		Kind:   "text",
		Text:   text,
		Status: "running",
	})
	return msg.Parts[len(msg.Parts)-1], true
}

func agentHostSealTextPartLocked(turn *AgentHostTurn, part agentloop.AgentMessagePart) {
	if turn.AssistantIndex < 0 || turn.AssistantIndex >= len(turn.Thread.Messages) {
		return
	}
	msg := &turn.Thread.Messages[turn.AssistantIndex]
	for i := len(msg.Parts) - 1; i >= 0; i-- {
		if msg.Parts[i].Kind == "text" && msg.Parts[i].Status == "running" {
			msg.Parts[i] = part
			return
		}
	}
	msg.Parts = append(msg.Parts, part)
}

func agentHostAppendPartLocked(turn *AgentHostTurn, part agentloop.AgentMessagePart) {
	if turn.AssistantIndex < 0 || turn.AssistantIndex >= len(turn.Thread.Messages) {
		return
	}
	msg := &turn.Thread.Messages[turn.AssistantIndex]
	if part.Kind == "thinking" && part.Status != "running" {
		for i := len(msg.Parts) - 1; i >= 0; i-- {
			if msg.Parts[i].Kind == "thinking" && msg.Parts[i].Status == "running" {
				msg.Parts[i] = part
				return
			}
		}
		for i := len(msg.Parts) - 1; i >= 0; i-- {
			if msg.Parts[i].Kind == "text" && msg.Parts[i].Status == "running" {
				msg.Parts = append(msg.Parts, agentloop.AgentMessagePart{})
				copy(msg.Parts[i+1:], msg.Parts[i:])
				msg.Parts[i] = part
				return
			}
		}
	}
	if part.Kind == "text" && part.Status != "running" {
		for i := len(msg.Parts) - 1; i >= 0; i-- {
			if msg.Parts[i].Kind == "text" {
				if msg.Parts[i].Status == "running" {
					msg.Parts[i] = part
					return
				}
				break
			}
		}
	}
	if part.Kind == "tool" && part.Status != "running" {
		for i := len(msg.Parts) - 1; i >= 0; i-- {
			if msg.Parts[i].Kind == "tool" && msg.Parts[i].ToolName == part.ToolName && msg.Parts[i].Text == part.Text && msg.Parts[i].Status == "running" {
				msg.Parts[i] = part
				return
			}
		}
	}
	msg.Parts = append(msg.Parts, part)
}

func agentHostTokenUsageFromChatUsage(usage agentloop.AgentChatUsage) agentloop.AgentTokenUsage {
	cached := usage.CachedTokens
	if cached < 0 {
		cached = 0
	}
	if cached > usage.PromptTokens {
		cached = usage.PromptTokens
	}
	input := usage.PromptTokens - cached
	output := usage.CompletionTokens
	reported := usage.TotalTokens
	if reported == 0 {
		reported = input + cached + output
	}
	return agentloop.AgentTokenUsage{
		Input:       input,
		CachedInput: cached,
		Output:      output,
		Reported:    reported,
	}
}

func agentHostApplyUsageLocked(turn *AgentHostTurn, baseUsage agentloop.AgentTokenUsage, usage agentloop.AgentChatUsage, lastUsage agentloop.AgentChatUsage) {
	if usage.TotalTokens != 0 || usage.PromptTokens != 0 || usage.CompletionTokens != 0 {
		turnUsage := agentHostTokenUsageFromChatUsage(usage)
		turn.Thread.Usage = agentloop.AgentTokenUsage{
			Input:       baseUsage.Input + turnUsage.Input,
			CachedInput: baseUsage.CachedInput + turnUsage.CachedInput,
			Output:      baseUsage.Output + turnUsage.Output,
			Reported:    baseUsage.Reported + turnUsage.Reported,
		}
	}
	if lastUsage.TotalTokens != 0 || lastUsage.PromptTokens != 0 || lastUsage.CompletionTokens != 0 {
		turn.Thread.LastQuery = agentHostTokenUsageFromChatUsage(lastUsage)
	}
}

func agentHostHasNonTextPartLocked(turn *AgentHostTurn) bool {
	if turn.AssistantIndex < 0 || turn.AssistantIndex >= len(turn.Thread.Messages) {
		return false
	}
	for _, part := range turn.Thread.Messages[turn.AssistantIndex].Parts {
		if part.Kind == "image" || part.Kind == "transcript" || part.Kind == "workspace_file" {
			return true
		}
	}
	return false
}
