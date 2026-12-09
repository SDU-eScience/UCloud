package job_introspection

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	agentDefaultWorkspaceDir   = "/work"
	agentBashDefaultTimeout    = 30 * time.Second
	agentBashMaxTimeout        = 300 * time.Second
	agentBashOutputLimit       = 32 * 1024
	agentBashStderrLimit       = 16 * 1024
	agentProcessStatusRunning  = "running"
	agentProcessStatusExited   = "exited"
	agentProcessStatusKilled   = "killed"
	agentProcessMaxConcurrent  = 16
	agentProcessMaxRetained    = 32
	agentProcessBufferLimit    = 64 * 1024
	agentProcessDefaultBytes   = 64 * 1024
	agentProcessMaxOutputBytes = 256 * 1024
	agentProcessWaitDefault    = 10 * time.Second
	agentProcessWaitMax        = 60 * time.Second
	agentProcessKillTimeout    = 2 * time.Second
	agentInitSyntaxTimeout     = 10 * time.Second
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

type AgentInitScriptAnalysis struct {
	SyntaxError string   `json:"syntax_error,omitempty"`
	Warnings    []string `json:"warnings,omitempty"`
}

type AgentInitScriptLocalTestResult struct {
	Success     bool     `json:"success"`
	ExitCode    int      `json:"exit_code"`
	TimedOut    bool     `json:"timed_out,omitempty"`
	DurationMs  int64    `json:"duration_ms"`
	Stdout      string   `json:"stdout,omitempty"`
	Stderr      string   `json:"stderr,omitempty"`
	SyntaxError string   `json:"syntax_error,omitempty"`
	Warnings    []string `json:"warnings,omitempty"`
	Error       string   `json:"error,omitempty"`
}

var (
	agentBashInteractivePatterns = []*regexp.Regexp{
		regexp.MustCompile(`(^|[;&|()\s])vim($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])vi($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])nano($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])less($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])more($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])top($|[;&|()\s])`),
		regexp.MustCompile(`(^|[;&|()\s])htop($|[;&|()\s])`),
	}
	agentBashInteractiveNames      = []string{"vim", "vi", "nano", "less", "more", "top", "htop"}
	agentInitWorkPathPattern       = regexp.MustCompile(`(^|[\s"'=:/])/work(/|$|[\s"'=:])`)
	agentInitMountPathPattern      = regexp.MustCompile(`/mnt/ucloud\b`)
	agentInitEasyBuildPattern      = regexp.MustCompile(`(^|[;&|\s])module\s+(load|use|add|purge|swap|avail)\b|/opt/easybuild\b`)
	agentInitUCloudSystemPattern   = regexp.MustCompile(`/(etc|opt)/ucloud\b`)
	agentInitAptInstallPattern     = regexp.MustCompile(`(^|[;&|\s])(apt-get|apt)\s+[^#\n]*\binstall\b`)
	agentInitAptYesPattern         = regexp.MustCompile(`(^|\s)(-y|--yes|--assume-yes|-qqy|-qy)($|\s)`)
	agentInitAptNonInteractive     = regexp.MustCompile(`DEBIAN_FRONTEND\s*=\s*noninteractive`)
	agentInitExportPattern         = regexp.MustCompile(`(^|[;&|\s])export\s+[A-Za-z_][A-Za-z0-9_]*=`)
	agentInitProfilePersistPattern = regexp.MustCompile(`/etc/profile\.d/|/etc/environment|\.bashrc|\.profile|\.zshrc`)
	agentInitGpuCommandPattern     = regexp.MustCompile(`(^|[;&|\s])(nvidia-smi|nvcc)\b`)
	agentInitSetEPattern           = regexp.MustCompile(`(^|[;&|\s])set\s+-[a-zA-Z]*e`)
)

type agentTailBuffer struct {
	mu          sync.Mutex
	limit       int
	data        []byte
	total       int64
	truncated   bool
	spillPrefix string
	spillDir    string
	spillFile   *os.File
	spillPath   string
}

func (b *agentTailBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.total += int64(len(p))
	if b.limit <= 0 {
		return len(p), nil
	}
	if b.spillFile != nil {
		_, _ = b.spillFile.Write(p)
	}
	if !b.truncated && len(b.data)+len(p) > b.limit {
		b.truncated = true
		if b.spillPrefix != "" && b.spillFile == nil {
			if f, err := os.CreateTemp(b.spillDir, b.spillPrefix+"-*.log"); err == nil {
				b.spillFile = f
				b.spillPath = f.Name()
				_, _ = f.Write(b.data)
				_, _ = f.Write(p)
			}
		}
	}
	if len(p) >= b.limit {
		if cap(b.data) < b.limit {
			b.data = make([]byte, b.limit)
		} else {
			b.data = b.data[:b.limit]
		}
		copy(b.data, p[len(p)-b.limit:])
		return len(p), nil
	}
	if len(b.data)+len(p) <= b.limit {
		b.data = append(b.data, p...)
		return len(p), nil
	}
	excess := len(b.data) + len(p) - b.limit
	keep := len(b.data) - excess
	copy(b.data[:keep], b.data[excess:])
	b.data = append(b.data[:keep], p...)
	return len(p), nil
}

func agentTailBufferClose(b *agentTailBuffer) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.spillFile != nil {
		_ = b.spillFile.Close()
		b.spillFile = nil
	}
}

func agentTailBufferRead(b *agentTailBuffer, cursor int64, maxBytes int) (string, int64, bool) {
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
	available := max(0, len(b.data)-index)
	count := min(available, maxBytes)
	if available > count {
		truncated = true
	}
	return string(b.data[index : index+count]), cursor + int64(count), truncated
}

func agentTailBufferPending(b *agentTailBuffer, cursor int64) int {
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

func agentTailBufferString(b *agentTailBuffer) string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.data)
}

type agentProcessEntry struct {
	mu         sync.Mutex
	id         string
	threadId   string
	pid        int
	command    string
	cwd        string
	startedAt  int64
	finishedAt int64
	cmd        *exec.Cmd
	stdout     *agentTailBuffer
	stderr     *agentTailBuffer
	done       chan struct{}
	status     string
	exitCode   int
	killed     bool
}

type AgentProcessState struct {
	mu        sync.Mutex
	processes map[string]*agentProcessEntry
	order     []string
	nextId    int
	closed    bool
	onChange  func(info AgentProcessInfo)
}

func agentProcessEntryInfo(p *agentProcessEntry) AgentProcessInfo {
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

func agentProcessEntryOutput(p *agentProcessEntry, stdoutCursor int64, stderrCursor int64, maxBytes int) AgentProcessOutput {
	stdoutBudget := maxBytes
	if agentTailBufferPending(p.stdout, stdoutCursor) > 0 && agentTailBufferPending(p.stderr, stderrCursor) > 0 {
		stdoutBudget = maxBytes / 2
	}
	stdoutText, stdoutNext, stdoutTruncated := agentTailBufferRead(p.stdout, stdoutCursor, stdoutBudget)
	stderrBudget := max(0, maxBytes-len(stdoutText))
	stderrText, stderrNext, stderrTruncated := agentTailBufferRead(p.stderr, stderrCursor, stderrBudget)
	return AgentProcessOutput{
		Info:         agentProcessEntryInfo(p),
		Stdout:       stdoutText,
		Stderr:       stderrText,
		StdoutCursor: stdoutNext,
		StderrCursor: stderrNext,
		Truncated:    stdoutTruncated || stderrTruncated,
	}
}

func agentProcessNotify(m *AgentProcessState, info AgentProcessInfo) {
	m.mu.Lock()
	fn := m.onChange
	m.mu.Unlock()
	if fn != nil {
		fn(info)
	}
}

func agentProcessPruneLocked(m *AgentProcessState) {
	for len(m.order) > agentProcessMaxRetained {
		evicted := false
		for i, id := range m.order {
			p := m.processes[id]
			if p == nil || agentProcessEntryInfo(p).Status != agentProcessStatusRunning {
				delete(m.processes, id)
				m.order = append(m.order[:i], m.order[i+1:]...)
				evicted = true
				break
			}
		}
		if !evicted {
			break
		}
	}
}

func agentProcessStart(m *AgentProcessState, threadId string, command string, cwd string) (AgentProcessInfo, error) {
	command = strings.TrimSpace(command)
	if command == "" {
		return AgentProcessInfo{}, fmt.Errorf("command must not be empty")
	}
	cwd = strings.TrimSpace(cwd)
	if cwd == "" || !filepath.IsAbs(cwd) {
		cwd = agentDefaultWorkspaceDir
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return AgentProcessInfo{}, fmt.Errorf("process manager is closed")
	}
	if m.processes == nil {
		m.processes = map[string]*agentProcessEntry{}
	}
	running := 0
	for _, existing := range m.processes {
		if agentProcessEntryInfo(existing).Status == agentProcessStatusRunning {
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
	p := &agentProcessEntry{
		id:        id,
		threadId:  strings.TrimSpace(threadId),
		command:   command,
		cwd:       cwd,
		startedAt: time.Now().UnixMilli(),
		cmd:       cmd,
		stdout:    &agentTailBuffer{limit: agentProcessBufferLimit},
		stderr:    &agentTailBuffer{limit: agentProcessBufferLimit},
		done:      make(chan struct{}),
		status:    agentProcessStatusRunning,
	}
	cmd.Stdout = p.stdout
	cmd.Stderr = p.stderr
	m.processes[id] = p
	m.order = append(m.order, id)

	if err := cmd.Start(); err != nil {
		delete(m.processes, id)
		m.order = m.order[:len(m.order)-1]
		m.mu.Unlock()
		return AgentProcessInfo{}, fmt.Errorf("failed to start process: %w", err)
	}
	p.pid = cmd.Process.Pid
	info := agentProcessEntryInfo(p)
	agentProcessPruneLocked(m)
	m.mu.Unlock()

	agentProcessNotify(m, info)
	go agentProcessSupervise(m, p)
	return info, nil
}

func agentProcessSupervise(m *AgentProcessState, p *agentProcessEntry) {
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
	agentProcessNotify(m, agentProcessEntryInfo(p))
}

func agentProcessHasRunning(m *AgentProcessState) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.processes {
		if p != nil && agentProcessEntryInfo(p).Status == agentProcessStatusRunning {
			return true
		}
	}
	return false
}

func agentProcessList(m *AgentProcessState, threadId string) []AgentProcessInfo {
	threadId = strings.TrimSpace(threadId)
	m.mu.Lock()
	defer m.mu.Unlock()
	result := make([]AgentProcessInfo, 0, len(m.order))
	for _, id := range m.order {
		if p := m.processes[id]; p != nil {
			info := agentProcessEntryInfo(p)
			if threadId == "" || info.ThreadId == "" || info.ThreadId == threadId {
				result = append(result, info)
			}
		}
	}
	return result
}

func agentProcessLookup(m *AgentProcessState, id string) *agentProcessEntry {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.processes[id]
}

func agentProcessOutput(m *AgentProcessState, id string, stdoutCursor int64, stderrCursor int64, maxBytes int) (AgentProcessOutput, error) {
	p := agentProcessLookup(m, id)
	if p == nil {
		return AgentProcessOutput{}, fmt.Errorf("process %q not found", id)
	}
	return agentProcessEntryOutput(p, stdoutCursor, stderrCursor, agentProcessClampMaxBytes(maxBytes)), nil
}

func agentProcessWait(ctx context.Context, m *AgentProcessState, id string, timeout time.Duration, stdoutCursor int64, stderrCursor int64, maxBytes int) (AgentProcessOutput, error) {
	p := agentProcessLookup(m, id)
	if p == nil {
		return AgentProcessOutput{}, fmt.Errorf("process %q not found", id)
	}
	if timeout > 0 {
		timer := time.NewTimer(timeout)
		select {
		case <-p.done:
			timer.Stop()
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
		}
	}
	return agentProcessEntryOutput(p, stdoutCursor, stderrCursor, agentProcessClampMaxBytes(maxBytes)), nil
}

func agentProcessKill(m *AgentProcessState, id string) error {
	p := agentProcessLookup(m, id)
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
	agentProcessNotify(m, agentProcessEntryInfo(p))
	return nil
}

func agentProcessClose(m *AgentProcessState) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	ids := append([]string(nil), m.order...)
	m.mu.Unlock()

	var wg sync.WaitGroup
	for _, id := range ids {
		wg.Add(1)
		go func(procId string) {
			defer wg.Done()
			_ = agentProcessKill(m, procId)
		}(id)
	}
	wg.Wait()
}

func agentProcessClampMaxBytes(value int) int {
	if value <= 0 {
		return agentProcessDefaultBytes
	}
	return min(value, agentProcessMaxOutputBytes)
}

func agentProcessExecuteTool(ctx context.Context, m *AgentProcessState, rawArgs string) agentFileToolOutput {
	var args struct {
		Action       string `json:"action"`
		ProcessId    string `json:"process_id"`
		TimeoutMs    int    `json:"timeout_ms"`
		MaxBytes     int    `json:"max_bytes"`
		StdoutCursor int64  `json:"stdout_cursor"`
		StderrCursor int64  `json:"stderr_cursor"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	action := strings.ToLower(strings.TrimSpace(args.Action))
	args.ProcessId = strings.TrimSpace(args.ProcessId)
	maxBytes := agentProcessClampMaxBytes(args.MaxBytes)

	switch action {
	case "list":
		return agentFileToolOutput{Output: agentFileEncodeJSON(map[string]any{"processes": agentProcessList(m, "")})}
	case "output":
		if args.ProcessId == "" {
			return agentFileToolOutput{Error: "process_id is required for output"}
		}
		out, err := agentProcessOutput(m, args.ProcessId, args.StdoutCursor, args.StderrCursor, maxBytes)
		if err != nil {
			return agentFileToolOutput{Error: err.Error()}
		}
		return agentFileToolOutput{Output: agentFileEncodeJSON(out)}
	case "wait":
		if args.ProcessId == "" {
			return agentFileToolOutput{Error: "process_id is required for wait"}
		}
		timeout := agentProcessWaitDefault
		if args.TimeoutMs > 0 {
			timeout = min(time.Duration(args.TimeoutMs)*time.Millisecond, agentProcessWaitMax)
		}
		out, err := agentProcessWait(ctx, m, args.ProcessId, timeout, args.StdoutCursor, args.StderrCursor, maxBytes)
		if err != nil {
			return agentFileToolOutput{Error: err.Error()}
		}
		return agentFileToolOutput{Output: agentFileEncodeJSON(out)}
	case "kill":
		if args.ProcessId == "" {
			return agentFileToolOutput{Error: "process_id is required for kill"}
		}
		if err := agentProcessKill(m, args.ProcessId); err != nil {
			return agentFileToolOutput{Error: err.Error()}
		}
		return agentFileToolOutput{Output: agentFileEncodeJSON(map[string]any{
			"process_id": args.ProcessId,
			"status":     agentProcessStatusKilled,
		})}
	default:
		return agentFileToolOutput{Error: "action must be one of list, output, wait, or kill"}
	}
}

func AgentBashValidate(command string) string {
	command = strings.TrimSpace(command)
	if command == "" {
		return "command must not be empty"
	}
	lower := strings.ToLower(command)
	for _, pattern := range []string{":(){", "mkfs"} {
		if strings.Contains(lower, pattern) {
			return fmt.Sprintf("command is blocked by safety guard: %s", pattern)
		}
	}
	for i, re := range agentBashInteractivePatterns {
		cmd := agentBashInteractiveNames[i]
		if re.MatchString(lower) && (lower == cmd || strings.HasPrefix(lower, cmd+" ") || strings.Contains(lower, "| "+cmd) || strings.Contains(lower, "; "+cmd)) {
			return fmt.Sprintf("interactive command is not supported in non-interactive bash: %s", cmd)
		}
	}
	return ""
}

func agentExecCommand(ctx context.Context, cmd *exec.Cmd, timeout time.Duration, stdout io.Writer, stderr io.Writer) (int, bool, error) {
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = agentProcessKillTimeout
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return 1, false, err
	}
	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()
	var waitErr error
	timedOut := false
	select {
	case waitErr = <-done:
	case <-runCtx.Done():
		if ctx.Err() == nil {
			timedOut = true
		}
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		waitErr = <-done
	}
	exitCode := 0
	if waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
		} else if waitErr == exec.ErrWaitDelay && cmd.ProcessState != nil {
			exitCode = cmd.ProcessState.ExitCode()
			waitErr = nil
		} else {
			exitCode = 1
		}
	}
	return exitCode, timedOut, waitErr
}

func agentBashExecuteTool(ctx context.Context, m *AgentProcessState, threadId string, rawArgs string, workDir string) agentFileToolOutput {
	var args struct {
		Command    string `json:"command"`
		TimeoutMs  int    `json:"timeout_ms"`
		Cwd        string `json:"cwd"`
		Background bool   `json:"background"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	if msg := AgentBashValidate(args.Command); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	cwd := strings.TrimSpace(args.Cwd)
	if cwd == "" || cwd == "." {
		cwd = strings.TrimSpace(workDir)
	}
	if cwd == "" {
		cwd = agentDefaultWorkspaceDir
	}
	if !filepath.IsAbs(cwd) {
		return agentFileToolOutput{Error: "cwd must be an absolute path"}
	}

	if args.Background {
		info, err := agentProcessStart(m, threadId, args.Command, cwd)
		if err != nil {
			return agentFileToolOutput{Error: err.Error()}
		}
		select {
		case <-ctx.Done():
		case <-time.After(150 * time.Millisecond):
		}
		out, _ := agentProcessOutput(m, info.Id, 0, 0, 8192)
		payload := map[string]any{
			"process_id":    out.Info.Id,
			"pid":           out.Info.Pid,
			"status":        out.Info.Status,
			"stdout":        out.Stdout,
			"stderr":        out.Stderr,
			"stdout_cursor": out.StdoutCursor,
			"stderr_cursor": out.StderrCursor,
		}
		if out.Info.Status != agentProcessStatusRunning {
			payload["exit_code"] = out.Info.ExitCode
		}
		if out.Truncated {
			payload["truncated"] = true
		}
		return agentFileToolOutput{Output: agentFileEncodeJSON(payload)}
	}

	timeout := agentBashDefaultTimeout
	if args.TimeoutMs > 0 {
		timeout = min(max(time.Duration(args.TimeoutMs)*time.Millisecond, time.Second), agentBashMaxTimeout)
	}
	spillDir := filepath.Join(agentHostSocketDir(), "spill")
	_ = os.MkdirAll(spillDir, 0700)
	stdout := &agentTailBuffer{limit: agentBashOutputLimit, spillPrefix: "bash-stdout", spillDir: spillDir}
	stderr := &agentTailBuffer{limit: agentBashStderrLimit, spillPrefix: "bash-stderr", spillDir: spillDir}
	defer agentTailBufferClose(stdout)
	defer agentTailBufferClose(stderr)

	cmd := exec.Command("/bin/bash", "-lc", args.Command)
	cmd.Dir = cwd
	exitCode, timedOut, waitErr := agentExecCommand(ctx, cmd, timeout, stdout, stderr)
	agentTailBufferClose(stdout)
	agentTailBufferClose(stderr)

	output := map[string]any{
		"stdout":    agentTailBufferString(stdout),
		"exit_code": exitCode,
	}
	if s := agentTailBufferString(stderr); s != "" {
		output["stderr"] = s
	}
	if timedOut {
		output["timed_out"] = true
	}
	if stdout.truncated || stderr.truncated {
		output["truncated"] = true
	}
	if stdout.spillPath != "" {
		output["full_output_path"] = stdout.spillPath
	}
	if stderr.spillPath != "" {
		output["full_stderr_path"] = stderr.spillPath
	}
	errMsg := ""
	if waitErr != nil {
		if timedOut {
			errMsg = "command timed out"
		} else if ctx.Err() != nil {
			errMsg = "command cancelled"
		} else {
			errMsg = waitErr.Error()
		}
		output["error"] = errMsg
	}
	return agentFileToolOutput{Output: agentFileEncodeJSON(output), Error: errMsg}
}

func AgentInitScriptAnalyze(script string) AgentInitScriptAnalysis {
	analysis := AgentInitScriptAnalysis{}
	if strings.TrimSpace(script) == "" {
		return analysis
	}
	if tmpFile, err := os.CreateTemp("", "ucloud-init-syntax-*.sh"); err == nil {
		tmpPath := tmpFile.Name()
		_, _ = tmpFile.WriteString(script)
		_ = tmpFile.Close()
		defer func() { _ = os.Remove(tmpPath) }()

		syntaxCtx, cancel := context.WithTimeout(context.Background(), agentInitSyntaxTimeout)
		defer cancel()
		cmd := exec.CommandContext(syntaxCtx, "/bin/bash", "-n", tmpPath)
		out, syntaxErr := cmd.CombinedOutput()
		if syntaxErr != nil {
			msg := strings.ReplaceAll(strings.TrimSpace(string(out)), tmpPath, "init.sh")
			if syntaxCtx.Err() == context.DeadlineExceeded {
				msg = "syntax check timed out"
			} else if msg == "" {
				msg = syntaxErr.Error()
			}
			analysis.SyntaxError = msg
		}
	}

	var activeLines []string
	for _, rawLine := range strings.Split(script, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		activeLines = append(activeLines, line)
	}
	activeText := strings.Join(activeLines, "\n")

	if agentInitWorkPathPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "References `/work`: `/work` is not mounted during cached init-script preparation, and anything written there is shadowed when the real job mounts the working folder.")
	}
	if agentInitMountPathPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "References `/mnt/ucloud`: user folders are not mounted during cached init-script preparation.")
	}
	if agentInitEasyBuildPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "Uses EasyBuild (`module` / `/opt/easybuild`): EasyBuild modules are not mounted during cached init-script preparation.")
	}
	if agentInitUCloudSystemPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "References `/etc/ucloud` or `/opt/ucloud`: these paths are not mounted during cached init-script preparation.")
	}
	usesApt, aptMissingYes := false, false
	for _, line := range activeLines {
		if agentInitAptInstallPattern.MatchString(line) {
			usesApt = true
			if !agentInitAptYesPattern.MatchString(line) {
				aptMissingYes = true
			}
		}
	}
	if aptMissingYes {
		analysis.Warnings = append(analysis.Warnings, "`apt-get install` / `apt install` without `-y`: the preparation container has no TTY and interactive confirmation prompts will fail or hang.")
	}
	if usesApt && !agentInitAptNonInteractive.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "`apt-get install` / `apt install` without `DEBIAN_FRONTEND=noninteractive`: debconf/tzdata prompts can hang in non-interactive preparation containers.")
	}
	if agentInitExportPattern.MatchString(activeText) && !agentInitProfilePersistPattern.MatchString(activeText) {
		onlyDebian := true
		for _, line := range activeLines {
			if agentInitExportPattern.MatchString(line) && !agentInitAptNonInteractive.MatchString(line) {
				onlyDebian = false
				break
			}
		}
		if !onlyDebian {
			analysis.Warnings = append(analysis.Warnings, "Uses `export` without writing to `/etc/profile.d/`, `~/.bashrc`, or `~/.profile`: plain shell exports do not persist across container image snapshotting.")
		}
	}
	if agentInitGpuCommandPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "Uses `nvidia-smi` or `nvcc`: the preparation container runs without GPUs even when the workbench job uses a GPU machine.")
	}
	if !agentInitSetEPattern.MatchString(activeText) {
		analysis.Warnings = append(analysis.Warnings, "Does not set `set -e` / `set -euo pipefail`: failing intermediate commands may go unnoticed until later.")
	}
	return analysis
}

func agentInitScriptRunLocal(ctx context.Context, rawArgs string) agentFileToolOutput {
	var args struct {
		Script    string `json:"script"`
		TimeoutMs int    `json:"timeout_ms"`
	}
	if msg := agentFileDecodeJSON(rawArgs, &args); msg != "" {
		return agentFileToolOutput{Error: msg}
	}
	analysis := AgentInitScriptAnalyze(args.Script)
	result := AgentInitScriptLocalTestResult{
		SyntaxError: analysis.SyntaxError,
		Warnings:    analysis.Warnings,
	}
	if strings.TrimSpace(args.Script) == "" {
		result.Error = "script must not be empty"
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: result.Error}
	}
	if analysis.SyntaxError != "" {
		result.Error = "bash syntax error: " + analysis.SyntaxError
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: result.Error}
	}
	if errMsg := AgentBashValidate(args.Script); errMsg != "" {
		result.Error = errMsg
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: errMsg}
	}
	timeout := agentBashDefaultTimeout
	if args.TimeoutMs > 0 {
		timeout = min(max(time.Duration(args.TimeoutMs)*time.Millisecond, time.Second), agentBashMaxTimeout)
	}

	tmpFile, err := os.CreateTemp("", "ucloud-init-test-*.sh")
	if err != nil {
		result.Error = err.Error()
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: result.Error}
	}
	tmpPath := tmpFile.Name()
	_, writeErr := tmpFile.WriteString(args.Script)
	_ = tmpFile.Close()
	defer func() { _ = os.Remove(tmpPath) }()
	if writeErr != nil {
		result.Error = writeErr.Error()
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: result.Error}
	}

	cmd := exec.Command("/bin/bash", "-lc", "set -e\nbash \"$UCLOUD_INIT_SCRIPT\"")
	cmd.Dir = "/"
	cmd.Stdin = nil
	envKeys := []string{"HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TZ"}
	env := make([]string, 0, len(envKeys)+2)
	for _, key := range envKeys {
		if val, ok := os.LookupEnv(key); ok && val != "" {
			env = append(env, key+"="+val)
		}
	}
	cmd.Env = append(env, "TERM=dumb", "UCLOUD_INIT_SCRIPT="+tmpPath)

	stdout := &agentTailBuffer{limit: agentBashOutputLimit}
	stderr := &agentTailBuffer{limit: agentBashStderrLimit}
	started := time.Now()
	exitCode, timedOut, waitErr := agentExecCommand(ctx, cmd, timeout, stdout, stderr)
	result.DurationMs = time.Since(started).Milliseconds()
	result.Stdout = agentTailBufferString(stdout)
	result.Stderr = agentTailBufferString(stderr)
	result.ExitCode = exitCode
	result.TimedOut = timedOut
	if waitErr != nil {
		if timedOut {
			result.Error = "init script test timed out"
		} else if ctx.Err() != nil {
			result.Error = "init script test cancelled"
		} else {
			result.Error = fmt.Sprintf("init script exited with status %d", exitCode)
		}
		return agentFileToolOutput{Output: agentFileEncodeJSON(result), Error: result.Error}
	}
	result.Success = true
	return agentFileToolOutput{Output: agentFileEncodeJSON(result)}
}
