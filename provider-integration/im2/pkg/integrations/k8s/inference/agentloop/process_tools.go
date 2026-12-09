package agentloop

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	AgentToolNameProcess = "process"

	agentProcessStatusRunning = "running"
	agentProcessStatusExited  = "exited"
	agentProcessStatusKilled  = "killed"

	agentProcessMaxConcurrent  = 16
	agentProcessBufferLimit    = 64 * 1024
	agentProcessDefaultBytes   = 64 * 1024
	agentProcessMaxOutputBytes = 256 * 1024
	agentProcessWaitDefault    = 10 * time.Second
	agentProcessWaitMax        = 60 * time.Second
	agentProcessKillTimeout    = 2 * time.Second
)

type AgentProcessInfo struct {
	Id         string `json:"id"`
	ThreadId   string `json:"thread_id,omitempty"`
	Pid        int    `json:"pid"`
	Command    string `json:"command"`
	Cwd        string `json:"cwd"`
	Status     string `json:"status"`
	ExitCode   int    `json:"exit_code"`
	StartedAt  int64  `json:"started_at"`
	FinishedAt int64  `json:"finished_at,omitempty"`
}

type AgentProcessOutput struct {
	Info         AgentProcessInfo `json:"info"`
	Stdout       string           `json:"stdout"`
	Stderr       string           `json:"stderr"`
	StdoutCursor int64            `json:"stdout_cursor"`
	StderrCursor int64            `json:"stderr_cursor"`
	Truncated    bool             `json:"truncated"`
}

type agentProcessRingBuffer struct {
	mu    sync.Mutex
	limit int
	data  []byte
	total int64
}

func agentProcessNewRingBuffer(limit int) *agentProcessRingBuffer {
	return &agentProcessRingBuffer{limit: limit}
}

func (b *agentProcessRingBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.total += int64(len(p))
	if b.limit <= 0 {
		return len(p), nil
	}
	if len(p) >= b.limit {
		b.data = append(b.data[:0], p[len(p)-b.limit:]...)
		return len(p), nil
	}
	b.data = append(b.data, p...)
	if len(b.data) > b.limit {
		excess := len(b.data) - b.limit
		retained := make([]byte, b.limit)
		copy(retained, b.data[excess:])
		b.data = retained
	}
	return len(p), nil
}

func (b *agentProcessRingBuffer) read(cursor int64, maxBytes int) (string, int64, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if cursor < 0 {
		cursor = 0
	}
	start := b.total - int64(len(b.data))
	truncated := cursor < start
	if cursor < start {
		cursor = start
	}
	if cursor > b.total {
		cursor = b.total
	}
	if maxBytes < 0 {
		maxBytes = 0
	}
	index := int(cursor - start)
	available := len(b.data) - index
	if available < 0 {
		available = 0
	}
	count := available
	if count > maxBytes {
		count = maxBytes
	}
	if available > count {
		truncated = true
	}
	text := string(b.data[index : index+count])
	return text, cursor + int64(count), truncated
}

func (b *agentProcessRingBuffer) pending(cursor int64) int {
	b.mu.Lock()
	defer b.mu.Unlock()
	start := b.total - int64(len(b.data))
	if cursor < start {
		cursor = start
	}
	if cursor > b.total {
		cursor = b.total
	}
	return int(b.total - cursor)
}

type agentProcess struct {
	mu         sync.Mutex
	id         string
	threadId   string
	pid        int
	command    string
	cwd        string
	startedAt  int64
	finishedAt int64
	cmd        *exec.Cmd
	stdout     *agentProcessRingBuffer
	stderr     *agentProcessRingBuffer
	done       chan struct{}
	status     string
	exitCode   int
	killed     bool
}

func (p *agentProcess) info() AgentProcessInfo {
	p.mu.Lock()
	defer p.mu.Unlock()
	return AgentProcessInfo{
		Id:         p.id,
		ThreadId:   p.threadId,
		Pid:        p.pid,
		Command:    p.command,
		Cwd:        p.cwd,
		Status:     p.status,
		ExitCode:   p.exitCode,
		StartedAt:  p.startedAt,
		FinishedAt: p.finishedAt,
	}
}

func (p *agentProcess) output(stdoutCursor int64, stderrCursor int64, maxBytes int) AgentProcessOutput {
	stdoutBudget := maxBytes
	if p.stdout.pending(stdoutCursor) > 0 && p.stderr.pending(stderrCursor) > 0 {
		stdoutBudget = maxBytes / 2
	}
	stdoutText, stdoutNext, stdoutTruncated := p.stdout.read(stdoutCursor, stdoutBudget)
	stderrBudget := maxBytes - len(stdoutText)
	if stderrBudget < 0 {
		stderrBudget = 0
	}
	stderrText, stderrNext, stderrTruncated := p.stderr.read(stderrCursor, stderrBudget)
	return AgentProcessOutput{
		Info:         p.info(),
		Stdout:       stdoutText,
		Stderr:       stderrText,
		StdoutCursor: stdoutNext,
		StderrCursor: stderrNext,
		Truncated:    stdoutTruncated || stderrTruncated,
	}
}

type AgentProcessManager struct {
	mu        sync.Mutex
	processes map[string]*agentProcess
	order     []string
	nextId    int
	closed    bool
	onChange  func(info AgentProcessInfo)
}

func AgentNewProcessManager() *AgentProcessManager {
	return &AgentProcessManager{processes: map[string]*agentProcess{}}
}

func (m *AgentProcessManager) SetOnChange(fn func(info AgentProcessInfo)) {
	m.mu.Lock()
	m.onChange = fn
	m.mu.Unlock()
}

func (m *AgentProcessManager) notifyChange(info AgentProcessInfo) {
	m.mu.Lock()
	fn := m.onChange
	m.mu.Unlock()
	if fn != nil {
		fn(info)
	}
}

func (m *AgentProcessManager) Start(command string, cwd string) (AgentProcessInfo, error) {
	return m.StartForThread("", command, cwd)
}

func (m *AgentProcessManager) StartForThread(threadId string, command string, cwd string) (AgentProcessInfo, error) {
	command = strings.TrimSpace(command)
	if command == "" {
		return AgentProcessInfo{}, fmt.Errorf("command must not be empty")
	}
	cwd = strings.TrimSpace(cwd)
	if cwd == "" || !filepath.IsAbs(cwd) {
		cwd = AgentDefaultWorkspaceDir
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return AgentProcessInfo{}, fmt.Errorf("process manager is closed")
	}
	if m.processes == nil {
		m.processes = map[string]*agentProcess{}
	}
	running := 0
	for _, existing := range m.processes {
		if existing.info().Status == agentProcessStatusRunning {
			running++
		}
	}
	if running >= agentProcessMaxConcurrent {
		m.mu.Unlock()
		return AgentProcessInfo{}, fmt.Errorf("process limit reached: at most %d background processes can run at once", agentProcessMaxConcurrent)
	}

	m.nextId++
	id := fmt.Sprintf("p%d", m.nextId)
	cmd := exec.Command("/bin/bash", "-lc", command)
	cmd.Dir = cwd
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = agentProcessKillTimeout
	p := &agentProcess{
		id:        id,
		threadId:  strings.TrimSpace(threadId),
		command:   command,
		cwd:       cwd,
		startedAt: time.Now().UnixMilli(),
		cmd:       cmd,
		stdout:    agentProcessNewRingBuffer(agentProcessBufferLimit),
		stderr:    agentProcessNewRingBuffer(agentProcessBufferLimit),
		done:      make(chan struct{}),
		status:    agentProcessStatusRunning,
	}
	cmd.Stdout = p.stdout
	cmd.Stderr = p.stderr
	m.processes[id] = p
	m.order = append(m.order, id)

	if err := cmd.Start(); err != nil {
		delete(m.processes, id)
		for i, value := range m.order {
			if value == id {
				m.order = append(m.order[:i], m.order[i+1:]...)
				break
			}
		}
		m.mu.Unlock()
		return AgentProcessInfo{}, fmt.Errorf("failed to start process: %w", err)
	}
	p.pid = cmd.Process.Pid
	info := p.info()
	m.mu.Unlock()

	m.notifyChange(info)
	go agentProcessSupervise(m, p)
	return info, nil
}

func (m *AgentProcessManager) List() []AgentProcessInfo {
	return m.ListForThread("")
}

func (m *AgentProcessManager) HasRunning() bool {
	if m == nil {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.processes {
		if p != nil && p.info().Status == agentProcessStatusRunning {
			return true
		}
	}
	return false
}

func (m *AgentProcessManager) ListForThread(threadId string) []AgentProcessInfo {
	threadId = strings.TrimSpace(threadId)
	m.mu.Lock()
	defer m.mu.Unlock()
	result := make([]AgentProcessInfo, 0, len(m.order))
	for _, id := range m.order {
		if p := m.processes[id]; p != nil {
			info := p.info()
			if threadId == "" || info.ThreadId == "" || info.ThreadId == threadId {
				result = append(result, info)
			}
		}
	}
	return result
}

func (m *AgentProcessManager) Output(id string, stdoutCursor int64, stderrCursor int64, maxBytes int) (AgentProcessOutput, error) {
	p := m.lookup(id)
	if p == nil {
		return AgentProcessOutput{}, fmt.Errorf("process %q not found", id)
	}
	return p.output(stdoutCursor, stderrCursor, agentProcessClampMaxBytes(maxBytes)), nil
}

func (m *AgentProcessManager) Wait(id string, timeout time.Duration) (AgentProcessOutput, error) {
	return m.wait(id, timeout, 0, 0, agentProcessDefaultBytes)
}

func (m *AgentProcessManager) Kill(id string) error {
	p := m.lookup(id)
	if p == nil {
		return fmt.Errorf("process %q not found", id)
	}

	p.mu.Lock()
	if p.status != agentProcessStatusRunning {
		p.mu.Unlock()
		return nil
	}
	p.killed = true
	pid := p.pid
	p.mu.Unlock()

	if pid > 0 {
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		timer := time.NewTimer(agentProcessKillTimeout)
		select {
		case <-p.done:
			timer.Stop()
		case <-timer.C:
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			<-p.done
		}
	}

	p.mu.Lock()
	p.status = agentProcessStatusKilled
	if p.finishedAt == 0 {
		p.finishedAt = time.Now().UnixMilli()
	}
	p.mu.Unlock()
	m.notifyChange(p.info())
	return nil
}

func (m *AgentProcessManager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	ids := append([]string(nil), m.order...)
	m.mu.Unlock()

	var wait sync.WaitGroup
	for _, id := range ids {
		wait.Add(1)
		go func(id string) {
			defer wait.Done()
			_ = m.Kill(id)
		}(id)
	}
	wait.Wait()
}

func (m *AgentProcessManager) lookup(id string) *agentProcess {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.processes[id]
}

func (m *AgentProcessManager) wait(id string, timeout time.Duration, stdoutCursor int64, stderrCursor int64, maxBytes int) (AgentProcessOutput, error) {
	p := m.lookup(id)
	if p == nil {
		return AgentProcessOutput{}, fmt.Errorf("process %q not found", id)
	}
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		select {
		case <-p.done:
			timer.Stop()
		case <-timer.C:
		}
	} else {
		select {
		case <-p.done:
		default:
		}
	}
	return p.output(stdoutCursor, stderrCursor, agentProcessClampMaxBytes(maxBytes)), nil
}

func agentProcessSupervise(m *AgentProcessManager, p *agentProcess) {
	err := p.cmd.Wait()
	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else if err == exec.ErrWaitDelay && p.cmd.ProcessState != nil {
			exitCode = p.cmd.ProcessState.ExitCode()
		} else {
			exitCode = -1
		}
	}

	p.mu.Lock()
	p.exitCode = exitCode
	if p.killed {
		p.status = agentProcessStatusKilled
	} else {
		p.status = agentProcessStatusExited
	}
	p.finishedAt = time.Now().UnixMilli()
	p.mu.Unlock()
	close(p.done)
	if m != nil {
		m.notifyChange(p.info())
	}
}

func agentProcessClampMaxBytes(value int) int {
	if value <= 0 {
		return agentProcessDefaultBytes
	}
	if value > agentProcessMaxOutputBytes {
		return agentProcessMaxOutputBytes
	}
	return value
}

func agentProcessWaitTimeout(timeoutMs int) time.Duration {
	if timeoutMs <= 0 {
		return agentProcessWaitDefault
	}
	timeout := time.Duration(timeoutMs) * time.Millisecond
	if timeout > agentProcessWaitMax {
		return agentProcessWaitMax
	}
	return timeout
}

func AgentProcessTools() []AgentChatTool {
	return []AgentChatTool{
		AgentToolDefinitionOptional(
			AgentToolNameProcess,
			"Manage background processes started with bash when background is true. Use list to see all processes, output to read new logs, wait to block briefly for completion, and kill to stop a process.",
			map[string]any{
				"action": map[string]any{
					"type":        "string",
					"description": "Action to perform.",
					"enum":        []string{"list", "output", "wait", "kill"},
				},
				"process_id": map[string]any{
					"type":        "string",
					"description": "Process ID returned when starting a background bash command. Required for output, wait, and kill.",
				},
				"timeout_ms": map[string]any{
					"type":        "integer",
					"description": "Optional wait timeout in milliseconds (default 10000, max 60000).",
					"default":     10000,
					"minimum":     1,
					"maximum":     60000,
				},
				"max_bytes": map[string]any{
					"type":        "integer",
					"description": "Optional maximum combined bytes of stdout and stderr to return (default 65536, max 262144).",
					"default":     65536,
					"minimum":     1,
					"maximum":     262144,
				},
				"stdout_cursor": map[string]any{
					"type":        "integer",
					"description": "Optional stdout byte cursor from a previous result to read only new output.",
				},
				"stderr_cursor": map[string]any{
					"type":        "integer",
					"description": "Optional stderr byte cursor from a previous result to read only new output.",
				},
			},
			[]string{"action"},
		),
	}
}

func AgentProcessToolExecute(call AgentChatToolCall, manager *AgentProcessManager, workDir string) AgentToolResult {
	var args struct {
		Action       string `json:"action"`
		ProcessId    string `json:"process_id"`
		TimeoutMs    int    `json:"timeout_ms"`
		MaxBytes     int    `json:"max_bytes"`
		StdoutCursor int64  `json:"stdout_cursor"`
		StderrCursor int64  `json:"stderr_cursor"`
	}
	if errMsg := AgentToolDecodeArgs(call, &args); errMsg != "" {
		return AgentToolResult{Message: AgentToolError(call.Id, errMsg), Error: errMsg}
	}
	if manager == nil {
		msg := "process manager is not available"
		return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
	}

	action := strings.ToLower(strings.TrimSpace(args.Action))
	args.ProcessId = strings.TrimSpace(args.ProcessId)
	maxBytes := agentProcessClampMaxBytes(args.MaxBytes)

	switch action {
	case "list":
		encoded := AgentToolJSON(map[string]any{"processes": manager.List()})
		return AgentToolResult{Message: AgentToolMessage(call.Id, encoded), Output: encoded}
	case "output":
		if args.ProcessId == "" {
			msg := "process_id is required for output"
			return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
		}
		output, err := manager.Output(args.ProcessId, args.StdoutCursor, args.StderrCursor, maxBytes)
		if err != nil {
			return agentProcessToolError(call.Id, err)
		}
		encoded := AgentToolJSON(output)
		return AgentToolResult{Message: AgentToolMessage(call.Id, encoded), Output: encoded}
	case "wait":
		if args.ProcessId == "" {
			msg := "process_id is required for wait"
			return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
		}
		timeout := agentProcessWaitTimeout(args.TimeoutMs)
		output, err := manager.wait(args.ProcessId, timeout, args.StdoutCursor, args.StderrCursor, maxBytes)
		if err != nil {
			return agentProcessToolError(call.Id, err)
		}
		encoded := AgentToolJSON(output)
		return AgentToolResult{Message: AgentToolMessage(call.Id, encoded), Output: encoded}
	case "kill":
		if args.ProcessId == "" {
			msg := "process_id is required for kill"
			return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
		}
		if err := manager.Kill(args.ProcessId); err != nil {
			return agentProcessToolError(call.Id, err)
		}
		encoded := AgentToolJSON(map[string]any{
			"process_id": args.ProcessId,
			"status":     agentProcessStatusKilled,
		})
		return AgentToolResult{Message: AgentToolMessage(call.Id, encoded), Output: encoded}
	default:
		msg := "action must be one of list, output, wait, or kill"
		return AgentToolResult{Message: AgentToolError(call.Id, msg), Error: msg}
	}
}

func AgentProcessStartResult(callId string, info AgentProcessInfo, output AgentProcessOutput) AgentToolResult {
	payload := map[string]any{
		"process_id":    info.Id,
		"pid":           info.Pid,
		"status":        info.Status,
		"stdout":        output.Stdout,
		"stderr":        output.Stderr,
		"stdout_cursor": output.StdoutCursor,
		"stderr_cursor": output.StderrCursor,
	}
	if info.Status != agentProcessStatusRunning {
		payload["exit_code"] = info.ExitCode
	}
	if output.Truncated {
		payload["truncated"] = true
	}
	encoded := AgentToolJSON(payload)
	return AgentToolResult{Message: AgentToolMessage(callId, encoded), Output: encoded}
}

func agentProcessToolError(callId string, err error) AgentToolResult {
	msg := err.Error()
	return AgentToolResult{Message: AgentToolError(callId, msg), Error: msg}
}
