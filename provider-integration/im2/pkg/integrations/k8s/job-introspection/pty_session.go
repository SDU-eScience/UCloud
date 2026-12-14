package job_introspection

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/creack/pty"
	"ucloud.dk/pkg/external/user"
)

const ptyHostRingCapacity = 512 * 1024

type PtyHostSink struct {
	Output chan []byte
	Exited chan int
	Closed chan struct{}
	Once   sync.Once
}

type PtyHostSession struct {
	Handle       string
	Ptmx         *os.File
	Cmd          *exec.Cmd
	Home         string
	ResolvedHome string
	Done         chan struct{}
	Mu           sync.Mutex
	Sink         *PtyHostSink
	Ring         []byte
	RingHead     int
	RingFull     bool
	TotalBytes   uint64
	LastInputAt  time.Time
	Exited       bool
	ExitCode     int
}

type PtyHostAttachResult struct {
	Sink          *PtyHostSink
	Snapshot      []byte
	BaseOffset    uint64
	ResetRequired bool
}

type PtyHostProcessInfo struct {
	Command string
	Cwd     string
	Busy    bool
}

func PtyHostCloseSink(sink *PtyHostSink) {
	if sink == nil {
		return
	}
	sink.Once.Do(func() {
		close(sink.Closed)
	})
}

func ptyHostResolveShell() string {
	sh := os.Getenv("SHELL")
	if sh != "" {
		_, err := os.Stat(sh)
		if err == nil {
			return sh
		}
	}
	u, userErr := user.Current()
	if userErr == nil && u.Shell != "" {
		_, statErr := os.Stat(u.Shell)
		if statErr == nil {
			return u.Shell
		}
	}
	_, bashErr := os.Stat("/bin/bash")
	if bashErr == nil {
		return "/bin/bash"
	}
	return "/bin/sh"
}

func ptyHostResolveHome() (string, string) {
	home := os.Getenv("HOME")
	if home == "" {
		userHome, err := os.UserHomeDir()
		if err == nil {
			home = userHome
		}
	}
	cleanHome := strings.TrimRight(home, "/")
	if cleanHome == "" {
		return "", ""
	}
	resolved, err := filepath.EvalSymlinks(cleanHome)
	if err != nil {
		return cleanHome, ""
	}
	resolved = strings.TrimRight(resolved, "/")
	if resolved == cleanHome {
		return cleanHome, ""
	}
	return cleanHome, resolved
}

func PtyHostStartSession(
	handle string,
	cols int,
	rows int,
	workDir string,
	onExit func(handle string, exitCode int),
) (*PtyHostSession, error) {
	shellPath := ptyHostResolveShell()
	args := []string{}
	if shellPath != "/bin/sh" {
		args = append(args, "-l")
	}

	cmd := exec.Command(shellPath, args...)
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if workDir != "" {
		info, statErr := os.Stat(workDir)
		if statErr == nil && info.IsDir() {
			cmd.Dir = workDir
		}
	}

	ptmx, err := pty.Start(cmd)
	if err != nil {
		return nil, err
	}

	home, resolvedHome := ptyHostResolveHome()
	session := &PtyHostSession{
		Handle:       handle,
		Ptmx:         ptmx,
		Cmd:          cmd,
		Home:         home,
		ResolvedHome: resolvedHome,
		Done:         make(chan struct{}),
		Ring:         make([]byte, ptyHostRingCapacity),
	}
	PtyHostResize(session, cols, rows)

	go ptyHostReadLoop(session)
	go ptyHostWaitLoop(session, onExit)

	return session, nil
}

func PtyHostResize(session *PtyHostSession, cols int, rows int) {
	if session == nil || session.Ptmx == nil || cols <= 0 || rows <= 0 {
		return
	}
	_ = pty.Setsize(session.Ptmx, &pty.Winsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	})
}

func PtyHostNudgeRedraw(session *PtyHostSession) {
	if session == nil || session.Ptmx == nil || session.Cmd == nil || session.Cmd.Process == nil {
		return
	}
	fgPgrp := ptyHostForegroundPgrp(session.Ptmx)
	if fgPgrp > 0 && fgPgrp != session.Cmd.Process.Pid {
		_ = syscall.Kill(-fgPgrp, syscall.SIGWINCH)
	}
}

func PtyHostAttach(session *PtyHostSession, lastOffset uint64) PtyHostAttachResult {
	sink := &PtyHostSink{
		Output: make(chan []byte, 32),
		Exited: make(chan int, 1),
		Closed: make(chan struct{}),
	}

	session.Mu.Lock()
	oldSink := session.Sink
	session.Sink = sink
	alreadyExited := session.Exited
	exitCode := session.ExitCode
	totalBytes := session.TotalBytes

	ringLen := session.RingHead
	if session.RingFull {
		ringLen = len(session.Ring)
	}
	ringStart := totalBytes - uint64(ringLen)
	canDelta := lastOffset > 0 && lastOffset >= ringStart && lastOffset <= totalBytes

	var snapshot []byte
	baseOffset := totalBytes
	resetRequired := false

	if canDelta {
		deltaLen := int(totalBytes - lastOffset)
		if deltaLen > 0 {
			full := ptyHostRingSnapshotLocked(session)
			if deltaLen >= len(full) {
				snapshot = full
			} else {
				snapshot = full[len(full)-deltaLen:]
			}
		}
		baseOffset = lastOffset
	} else {
		full := ptyHostRingSnapshotLocked(session)
		if session.RingFull && len(full) > 0 {
			idx := bytes.IndexByte(full, '\n')
			if idx >= 0 && idx+1 < len(full) && idx < 4096 {
				full = full[idx+1:]
			}
		}
		snapshot = full
		baseOffset = totalBytes - uint64(len(snapshot))
		resetRequired = true
	}
	session.Mu.Unlock()

	if oldSink != nil {
		PtyHostCloseSink(oldSink)
	}
	if alreadyExited {
		select {
		case sink.Exited <- exitCode:
		default:
		}
	}

	return PtyHostAttachResult{
		Sink:          sink,
		Snapshot:      snapshot,
		BaseOffset:    baseOffset,
		ResetRequired: resetRequired,
	}
}

func PtyHostDetach(session *PtyHostSession, sink *PtyHostSink) {
	if session == nil || sink == nil {
		return
	}
	session.Mu.Lock()
	if session.Sink == sink {
		session.Sink = nil
	}
	session.Mu.Unlock()
	PtyHostCloseSink(sink)
}

func PtyHostWrite(session *PtyHostSession, data []byte) error {
	if session == nil || session.Ptmx == nil || len(data) == 0 {
		return nil
	}
	session.Mu.Lock()
	session.LastInputAt = time.Now()
	session.Mu.Unlock()
	_, err := session.Ptmx.Write(data)
	return err
}

func PtyHostWriteSystem(session *PtyHostSession, data []byte) error {
	if session == nil || session.Ptmx == nil || len(data) == 0 {
		return nil
	}
	_, err := session.Ptmx.Write(data)
	return err
}

func PtyHostKill(session *PtyHostSession) {
	if session == nil {
		return
	}
	session.Mu.Lock()
	sink := session.Sink
	session.Sink = nil
	session.Exited = true
	session.Mu.Unlock()

	PtyHostCloseSink(sink)
	if session.Cmd != nil && session.Cmd.Process != nil {
		_ = syscall.Kill(-session.Cmd.Process.Pid, syscall.SIGHUP)
	}
	if session.Ptmx != nil {
		_ = session.Ptmx.Close()
	}

	if session.Done != nil {
		select {
		case <-session.Done:
			return
		case <-time.After(350 * time.Millisecond):
		}
	}

	if session.Cmd != nil && session.Cmd.Process != nil {
		_ = syscall.Kill(-session.Cmd.Process.Pid, syscall.SIGKILL)
		_ = session.Cmd.Process.Kill()
	}
}

func PtyHostInspectProcess(session *PtyHostSession) PtyHostProcessInfo {
	if session == nil || session.Cmd == nil || session.Cmd.Process == nil {
		return PtyHostProcessInfo{}
	}

	shellPid := session.Cmd.Process.Pid
	fgPid := ptyHostForegroundPgrp(session.Ptmx)
	if fgPid <= 0 {
		fgPid = shellPid
	}

	commBytes, _ := os.ReadFile(fmt.Sprintf("/proc/%d/comm", fgPid))
	command := strings.TrimSpace(string(commBytes))

	cwd, cwdErr := os.Readlink(fmt.Sprintf("/proc/%d/cwd", fgPid))
	if (cwdErr != nil || cwd == "") && fgPid != shellPid {
		cwd, _ = os.Readlink(fmt.Sprintf("/proc/%d/cwd", shellPid))
	}

	return PtyHostProcessInfo{
		Command: command,
		Cwd:     cwd,
		Busy:    fgPid != shellPid,
	}
}

func ptyHostFormatDisplayCwd(cwd string, home string, resolvedHome string) string {
	if cwd == "" {
		return ""
	}
	for _, base := range []string{home, resolvedHome} {
		if base == "" {
			continue
		}
		if cwd == base {
			return "~"
		}
		if strings.HasPrefix(cwd, base+"/") {
			return "~" + cwd[len(base):]
		}
	}
	return cwd
}

func ptyHostForegroundPgrp(ptmx *os.File) int {
	if ptmx == nil {
		return 0
	}
	var pgrp int32
	_, _, errno := syscall.Syscall(
		syscall.SYS_IOCTL,
		ptmx.Fd(),
		uintptr(syscall.TIOCGPGRP),
		uintptr(unsafe.Pointer(&pgrp)),
	)
	if errno != 0 {
		return 0
	}
	return int(pgrp)
}

func ptyHostRingAppendLocked(session *PtyHostSession, data []byte) {
	capLen := len(session.Ring)
	if capLen == 0 || len(data) == 0 {
		return
	}
	session.TotalBytes += uint64(len(data))
	if len(data) >= capLen {
		copy(session.Ring, data[len(data)-capLen:])
		session.RingHead = 0
		session.RingFull = true
		return
	}

	firstPart := capLen - session.RingHead
	if len(data) <= firstPart {
		copy(session.Ring[session.RingHead:], data)
		session.RingHead += len(data)
		if session.RingHead == capLen {
			session.RingHead = 0
			session.RingFull = true
		}
		return
	}

	copy(session.Ring[session.RingHead:], data[:firstPart])
	remaining := len(data) - firstPart
	copy(session.Ring[0:], data[firstPart:])
	session.RingHead = remaining
	session.RingFull = true
}

func ptyHostRingSnapshotLocked(session *PtyHostSession) []byte {
	if !session.RingFull {
		if session.RingHead == 0 {
			return nil
		}
		out := make([]byte, session.RingHead)
		copy(out, session.Ring[:session.RingHead])
		return out
	}

	capLen := len(session.Ring)
	out := make([]byte, capLen)
	tail := capLen - session.RingHead
	copy(out, session.Ring[session.RingHead:])
	copy(out[tail:], session.Ring[:session.RingHead])
	return out
}

func ptyHostReadLoop(session *PtyHostSession) {
	buf := make([]byte, 16*1024)
	for {
		n, err := session.Ptmx.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])

			session.Mu.Lock()
			ptyHostRingAppendLocked(session, chunk)
			sink := session.Sink
			session.Mu.Unlock()

			if sink != nil {
				select {
				case sink.Output <- chunk:
				case <-sink.Closed:
				}
			}
		}
		if err != nil {
			return
		}
	}
}

func ptyHostWaitLoop(session *PtyHostSession, onExit func(handle string, exitCode int)) {
	waitErr := session.Cmd.Wait()
	exitCode := 0
	if waitErr != nil {
		exitCode = 1
		if session.Cmd.ProcessState != nil {
			exitCode = session.Cmd.ProcessState.ExitCode()
		}
	}

	if session.Ptmx != nil {
		_ = session.Ptmx.Close()
	}

	session.Mu.Lock()
	session.Exited = true
	session.ExitCode = exitCode
	sink := session.Sink
	session.Mu.Unlock()

	close(session.Done)

	if sink != nil {
		select {
		case sink.Exited <- exitCode:
		default:
		}
	}

	if onExit != nil {
		onExit(session.Handle, exitCode)
	}
}
