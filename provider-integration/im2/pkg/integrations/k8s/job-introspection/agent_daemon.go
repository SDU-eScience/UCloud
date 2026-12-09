package job_introspection

import (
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
	"path/filepath"
	"strings"
	"sync"
	"time"

	inferencetools "ucloud.dk/pkg/integrations/k8s/inference/tools"
	"ucloud.dk/shared/pkg/util"
)

const (
	AgentMuxOpStatus         = "status"
	AgentMuxOpStatusReply    = "status_reply"
	AgentMuxOpExecTool       = "exec_tool"
	AgentMuxOpToolReply      = "tool_reply"
	AgentMuxOpCancelTool     = "cancel_tool"
	AgentMuxOpStageSkill     = "stage_skill"
	AgentMuxOpStageReply     = "stage_reply"
	AgentMuxOpListProcesses  = "list_processes"
	AgentMuxOpKillProcess    = "kill_process"
	AgentMuxOpProcessesReply = "processes_reply"
	AgentMuxOpProcessesEvent = "processes_event"
	AgentMuxOpError          = "error"

	agentMuxMaxFrameBytes      = 16 * 1024 * 1024
	agentHostDaemonIdleTimeout = 60 * time.Second
	agentHostWatchPollTick     = 2 * time.Second
	agentHostWatchedBinaryPath = "/opt/ucloud-exe/ucloud-job-introspection"
)

type AgentStageFile struct {
	RelPath string `json:"rel_path"`
	Content []byte `json:"content"`
	Mode    uint32 `json:"mode,omitempty"`
}

type AgentNestedInstruction struct {
	DirKey  string `json:"dir_key"`
	Label   string `json:"label"`
	Content string `json:"content"`
}

type AgentMuxMessage struct {
	Op                 string                   `json:"op"`
	ReqId              string                   `json:"req_id,omitempty"`
	ThreadId           string                   `json:"thread_id,omitempty"`
	WorkDir            string                   `json:"work_dir,omitempty"`
	ToolName           string                   `json:"tool_name,omitempty"`
	Arguments          string                   `json:"arguments,omitempty"`
	InternetEnabled    bool                     `json:"internet_enabled,omitempty"`
	LoadedInstructions []string                 `json:"loaded_instructions,omitempty"`
	Output             string                   `json:"output,omitempty"`
	Diff               string                   `json:"diff,omitempty"`
	NestedInstructions []AgentNestedInstruction `json:"nested_instructions,omitempty"`
	SkillName          string                   `json:"skill_name,omitempty"`
	SkillMarkdown      string                   `json:"skill_markdown,omitempty"`
	StageFiles         []AgentStageFile         `json:"stage_files,omitempty"`
	StagedDir          string                   `json:"staged_dir,omitempty"`
	ProcessId          string                   `json:"process_id,omitempty"`
	Processes          []AgentProcessInfo       `json:"processes,omitempty"`
	BinaryHash         string                   `json:"binary_hash,omitempty"`
	ActiveCalls        int                      `json:"active_calls,omitempty"`
	Error              string                   `json:"error,omitempty"`
}

func AgentMuxWrite(w io.Writer, msg AgentMuxMessage) error {
	payload, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	if len(payload) > agentMuxMaxFrameBytes {
		return errors.New("agent mux frame too large")
	}
	buf := util.NewBuffer(bytes.NewBuffer(make([]byte, 0, 4+len(payload))))
	buf.WriteU32(uint32(len(payload)))
	buf.WriteBytes(payload)
	if buf.Error != nil {
		return buf.Error
	}
	_, err = w.Write(buf.Bytes())
	return err
}

func AgentMuxRead(r io.Reader) (AgentMuxMessage, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return AgentMuxMessage{}, err
	}
	buf := util.NewBufferBytes(header[:])
	size := buf.ReadU32()
	if buf.Error != nil || size == 0 || size > agentMuxMaxFrameBytes {
		return AgentMuxMessage{}, errors.New("invalid agent mux frame size")
	}
	payload := make([]byte, size)
	if _, err := io.ReadFull(r, payload); err != nil {
		return AgentMuxMessage{}, err
	}
	var msg AgentMuxMessage
	if err := json.Unmarshal(payload, &msg); err != nil {
		return AgentMuxMessage{}, err
	}
	return msg, nil
}

type agentHostServer struct {
	mu                sync.Mutex
	activeConns       int
	activeCalls       int
	cancelByReq       map[string]context.CancelFunc
	conns             map[int]func(AgentMuxMessage) error
	nextConnId        int
	idleTimer         *time.Timer
	processes         AgentProcessState
	binaryHash        string
	upgradePending    bool
	onIdle            func()
	webFetchTransport *http.Transport
}

func agentHostSocketDir() string {
	return fmt.Sprintf("/tmp/.ucloud-agent-%d", os.Getuid())
}

func agentHostDaemonSocketPath() string {
	return filepath.Join(agentHostSocketDir(), "daemon.sock")
}

func agentHostRunCli(args []string) {
	if len(args) == 0 {
		os.Exit(2)
	}
	switch args[0] {
	case "probe":
		os.Exit(0)
	case "daemon":
		if err := agentHostRunDaemon(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "mux":
		if err := agentHostRunMuxStdio(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	default:
		os.Exit(2)
	}
}

func agentHostFileSha256(p string) string {
	f, err := os.Open(p)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return ""
	}
	return hex.EncodeToString(h.Sum(nil))
}

func agentHostRefreshIdleLocked(srv *agentHostServer) {
	hasRunning := agentProcessHasRunning(&srv.processes)
	idle := srv.activeConns == 0 && srv.activeCalls == 0 && !hasRunning
	if srv.upgradePending && srv.activeCalls == 0 && !hasRunning {
		if srv.idleTimer != nil {
			srv.idleTimer.Stop()
			srv.idleTimer = nil
		}
		if srv.onIdle != nil {
			go srv.onIdle()
		}
		return
	}
	if !idle {
		if srv.idleTimer != nil {
			srv.idleTimer.Stop()
			srv.idleTimer = nil
		}
		return
	}
	if srv.idleTimer != nil {
		srv.idleTimer.Reset(agentHostDaemonIdleTimeout)
		return
	}
	srv.idleTimer = time.AfterFunc(agentHostDaemonIdleTimeout, func() {
		srv.mu.Lock()
		stillIdle := srv.activeConns == 0 && srv.activeCalls == 0 && !agentProcessHasRunning(&srv.processes)
		onIdle := srv.onIdle
		srv.mu.Unlock()
		if stillIdle && onIdle != nil {
			onIdle()
		}
	})
}

func agentHostRunDaemon() error {
	dir := agentHostSocketDir()
	sockPath := agentHostDaemonSocketPath()
	listener, alreadyRunning, err := daemonSocketListen(dir, sockPath)
	if err != nil || alreadyRunning {
		return err
	}

	done := make(chan struct{})
	var doneOnce sync.Once
	stopDaemon := func() {
		doneOnce.Do(func() {
			close(done)
			_ = listener.Close()
			_ = os.Remove(sockPath)
		})
	}
	defer stopDaemon()

	exePath, _ := os.Executable()
	srv := &agentHostServer{
		cancelByReq:       map[string]context.CancelFunc{},
		conns:             map[int]func(AgentMuxMessage) error{},
		binaryHash:        agentHostFileSha256(exePath),
		onIdle:            stopDaemon,
		webFetchTransport: inferencetools.WebFetchHardenedTransport(nil),
	}
	srv.processes.onChange = func(info AgentProcessInfo) {
		list := agentProcessList(&srv.processes, info.ThreadId)
		ev := AgentMuxMessage{
			Op:        AgentMuxOpProcessesEvent,
			ThreadId:  info.ThreadId,
			Processes: list,
		}
		srv.mu.Lock()
		writers := make([]func(AgentMuxMessage) error, 0, len(srv.conns))
		for _, fn := range srv.conns {
			writers = append(writers, fn)
		}
		agentHostRefreshIdleLocked(srv)
		srv.mu.Unlock()
		for _, writeFn := range writers {
			_ = writeFn(ev)
		}
	}
	defer agentProcessClose(&srv.processes)

	go agentHostWatchBinary(srv, done)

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

func agentHostWatchBinary(srv *agentHostServer, done <-chan struct{}) {
	var lastSize int64
	var lastMod int64
	if info, err := os.Stat(agentHostWatchedBinaryPath); err == nil {
		lastSize, lastMod = info.Size(), info.ModTime().UnixNano()
	}
	ticker := time.NewTicker(agentHostWatchPollTick)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			info, err := os.Stat(agentHostWatchedBinaryPath)
			if err != nil {
				continue
			}
			if info.Size() == lastSize && info.ModTime().UnixNano() == lastMod {
				continue
			}
			lastSize, lastMod = info.Size(), info.ModTime().UnixNano()
			newHash := agentHostFileSha256(agentHostWatchedBinaryPath)
			if newHash == "" || newHash == srv.binaryHash {
				continue
			}
			srv.mu.Lock()
			srv.upgradePending = true
			agentHostRefreshIdleLocked(srv)
			srv.mu.Unlock()
			return
		}
	}
}

func agentHostRunMuxStdio() error {
	sockPath := agentHostDaemonSocketPath()
	exePath, _ := os.Executable()
	myHash := agentHostFileSha256(exePath)

	conn, err := net.DialTimeout("unix", sockPath, time.Second)
	if err == nil {
		if myHash != "" && agentHostCheckDaemonUpgrade(conn, myHash) {
			_ = conn.Close()
			conn = nil
			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				if _, statErr := os.Stat(sockPath); os.IsNotExist(statErr) {
					break
				}
				time.Sleep(50 * time.Millisecond)
			}
		}
	}
	if conn == nil {
		conn, err = daemonSocketDialOrSpawn(sockPath, []string{"agent", "daemon"}, "ucloud agent daemon")
		if err != nil {
			return err
		}
	}
	return daemonSocketBridgeStdio(conn)
}

func agentHostCheckDaemonUpgrade(conn net.Conn, myHash string) bool {
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	defer func() { _ = conn.SetDeadline(time.Time{}) }()
	if err := AgentMuxWrite(conn, AgentMuxMessage{Op: AgentMuxOpStatus, BinaryHash: myHash}); err != nil {
		return false
	}
	reply, err := AgentMuxRead(conn)
	if err != nil {
		return false
	}
	return reply.Op == AgentMuxOpStatusReply && reply.BinaryHash != "" && reply.BinaryHash != myHash && reply.ActiveCalls == 0
}

func agentHostServeConn(srv *agentHostServer, conn net.Conn) {
	defer func() { _ = conn.Close() }()

	var writeMu sync.Mutex
	writeMsg := func(msg AgentMuxMessage) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return AgentMuxWrite(conn, msg)
	}

	srv.mu.Lock()
	srv.activeConns++
	srv.nextConnId++
	connId := srv.nextConnId
	srv.conns[connId] = writeMsg
	agentHostRefreshIdleLocked(srv)
	srv.mu.Unlock()

	defer func() {
		srv.mu.Lock()
		delete(srv.conns, connId)
		srv.activeConns--
		agentHostRefreshIdleLocked(srv)
		srv.mu.Unlock()
	}()

	for {
		msg, err := AgentMuxRead(conn)
		if err != nil {
			return
		}
		switch msg.Op {
		case AgentMuxOpStatus:
			srv.mu.Lock()
			if msg.BinaryHash != "" && srv.binaryHash != "" && msg.BinaryHash != srv.binaryHash {
				srv.upgradePending = true
			}
			activeCalls := srv.activeCalls
			hash := srv.binaryHash
			agentHostRefreshIdleLocked(srv)
			srv.mu.Unlock()
			_ = writeMsg(AgentMuxMessage{
				Op:          AgentMuxOpStatusReply,
				ReqId:       msg.ReqId,
				BinaryHash:  hash,
				ActiveCalls: activeCalls,
			})

		case AgentMuxOpExecTool:
			go agentHostRunTool(srv, msg, writeMsg)

		case AgentMuxOpCancelTool:
			srv.mu.Lock()
			cancel := srv.cancelByReq[msg.ReqId]
			srv.mu.Unlock()
			if cancel != nil {
				cancel()
			}

		case AgentMuxOpStageSkill:
			stagedDir, stageErr := agentFileStageSkill(msg.SkillName, msg.SkillMarkdown, msg.StageFiles)
			reply := AgentMuxMessage{Op: AgentMuxOpStageReply, ReqId: msg.ReqId, StagedDir: stagedDir}
			if stageErr != nil {
				reply.Error = stageErr.Error()
			}
			_ = writeMsg(reply)

		case AgentMuxOpListProcesses:
			_ = writeMsg(AgentMuxMessage{
				Op:        AgentMuxOpProcessesReply,
				ReqId:     msg.ReqId,
				ThreadId:  msg.ThreadId,
				Processes: agentProcessList(&srv.processes, msg.ThreadId),
			})

		case AgentMuxOpKillProcess:
			_ = agentProcessKill(&srv.processes, msg.ProcessId)
			_ = writeMsg(AgentMuxMessage{
				Op:        AgentMuxOpProcessesReply,
				ReqId:     msg.ReqId,
				ThreadId:  msg.ThreadId,
				Processes: agentProcessList(&srv.processes, msg.ThreadId),
			})

		default:
			_ = writeMsg(AgentMuxMessage{Op: AgentMuxOpError, ReqId: msg.ReqId, Error: "unknown mux op: " + msg.Op})
		}
	}
}

func agentHostRunTool(srv *agentHostServer, msg AgentMuxMessage, writeMsg func(AgentMuxMessage) error) {
	ctx, cancel := context.WithCancel(context.Background())
	srv.mu.Lock()
	srv.activeCalls++
	if msg.ReqId != "" {
		srv.cancelByReq[msg.ReqId] = cancel
	}
	agentHostRefreshIdleLocked(srv)
	srv.mu.Unlock()

	defer func() {
		cancel()
		srv.mu.Lock()
		if msg.ReqId != "" {
			delete(srv.cancelByReq, msg.ReqId)
		}
		srv.activeCalls--
		agentHostRefreshIdleLocked(srv)
		srv.mu.Unlock()
	}()

	workDir := strings.TrimSpace(msg.WorkDir)
	if workDir == "" {
		workDir = agentDefaultWorkspaceDir
	}
	seenNested := make(map[string]bool, len(msg.LoadedInstructions))
	for _, k := range msg.LoadedInstructions {
		seenNested[k] = true
	}

	var out agentFileToolOutput
	switch strings.TrimSpace(msg.ToolName) {
	case "read", "write", "edit", "glob", "grep":
		out = agentFileExecuteTool(ctx, msg.ToolName, msg.Arguments, workDir, seenNested)
	case "bash":
		out = agentBashExecuteTool(ctx, &srv.processes, msg.ThreadId, msg.Arguments, workDir)
	case "process":
		out = agentProcessExecuteTool(ctx, &srv.processes, msg.Arguments)
	case "test_init_script":
		out = agentInitScriptRunLocal(ctx, msg.Arguments)
	case "web_fetch":
		out = agentHostRunWebFetch(ctx, srv, msg.Arguments, msg.InternetEnabled)
	default:
		out = agentFileToolOutput{Error: "unsupported pod tool: " + msg.ToolName}
	}

	_ = writeMsg(AgentMuxMessage{
		Op:                 AgentMuxOpToolReply,
		ReqId:              msg.ReqId,
		Output:             out.Output,
		Diff:               out.Diff,
		NestedInstructions: out.NestedInstructions,
		Error:              out.Error,
	})
}

func agentHostRunWebFetch(ctx context.Context, srv *agentHostServer, rawArgs string, internetEnabled bool) agentFileToolOutput {
	if !internetEnabled {
		return agentFileToolOutput{Error: "Internet access is disabled for this workbench. Use request_internet_access first."}
	}
	var args struct {
		URL        string `json:"url"`
		Format     string `json:"format"`
		TimeoutMs  int    `json:"timeout_ms"`
		MaxTokens  int    `json:"max_tokens"`
		Query      string `json:"query"`
		DocumentID string `json:"document_id"`
		Cursor     string `json:"cursor"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	args.URL = strings.TrimSpace(args.URL)
	if args.URL == "" && args.DocumentID == "" {
		return agentFileToolOutput{Error: "url or document_id is required"}
	}
	args.Format = strings.ToLower(strings.TrimSpace(args.Format))
	if args.Format == "" {
		args.Format = "markdown"
	}
	if args.Format != "markdown" && args.Format != "html" {
		return agentFileToolOutput{Error: "format must be markdown or html"}
	}
	if args.TimeoutMs <= 0 {
		args.TimeoutMs = 15000
	}
	args.TimeoutMs = min(max(args.TimeoutMs, 1000), 30000)
	if args.MaxTokens <= 0 {
		args.MaxTokens = inferencetools.WebFetchDefaultTokens
	}
	args.MaxTokens = min(args.MaxTokens, inferencetools.WebFetchMaxTokens)

	cacheDir := filepath.Join(agentHostSocketDir(), "webfetch")
	output, err := inferencetools.WebFetchExecute(ctx, agentFileEncodeJSON(args), cacheDir, srv.webFetchTransport)
	if err != nil {
		return agentFileToolOutput{Error: err.Error()}
	}
	output = strings.TrimSpace(output)
	if !json.Valid([]byte(output)) {
		return agentFileToolOutput{Error: "web fetch returned an invalid or incomplete result"}
	}
	return agentFileToolOutput{Output: output}
}
