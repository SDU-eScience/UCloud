package job_introspection

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	orc "ucloud.dk/shared/pkg/orchestrators"
)

const ptyHostDaemonIdleTimeout = 60 * time.Second
const ptyHostMetaPollInterval = 500 * time.Millisecond
const ptyHostEvacuateRecentInputGrace = 3 * time.Second
const ptyHostEvacuateWaitTimeout = 600 * time.Millisecond

type PtyHostServer struct {
	Mu             sync.Mutex
	Sessions       map[string]*PtyHostSession
	DefaultWorkDir string
	ActiveConns    int
	IdleTimer      *time.Timer
	OnIdle         func()
}

type ptyHostChannelBinding struct {
	ChannelId uint16
	Session   *PtyHostSession
	Sink      *PtyHostSink
}

func PtyHostNewServer(defaultWorkDir string) *PtyHostServer {
	return &PtyHostServer{
		Sessions:       map[string]*PtyHostSession{},
		DefaultWorkDir: defaultWorkDir,
	}
}

func ptyHostSocketDir() string {
	return fmt.Sprintf("/tmp/.ucloud-pty-%d", os.Getuid())
}

func ptyHostDaemonSocketPath() string {
	return filepath.Join(ptyHostSocketDir(), "daemon.sock")
}

func ptyHostServerGetOrCreate(
	srv *PtyHostServer,
	handle string,
	cols int,
	rows int,
	sourceHandle string,
	requestedWorkDir string,
) (*PtyHostSession, bool, error) {
	if !orc.TerminalValidateHandle(handle) {
		return nil, false, errors.New("invalid handle")
	}

	validatedWorkDir := ""
	trimmedWorkDir := strings.TrimSpace(requestedWorkDir)
	if trimmedWorkDir != "" {
		info, statErr := os.Stat(trimmedWorkDir)
		if statErr == nil && info.IsDir() {
			validatedWorkDir = trimmedWorkDir
		}
	}

	srv.Mu.Lock()
	existing, ok := srv.Sessions[handle]
	if ok {
		existing.Mu.Lock()
		isExited := existing.Exited
		existing.Mu.Unlock()
		if !isExited {
			srv.Mu.Unlock()
			PtyHostResize(existing, cols, rows)
			return existing, false, nil
		}
	}

	workDir := srv.DefaultWorkDir
	if validatedWorkDir != "" {
		workDir = validatedWorkDir
	} else if trimmedWorkDir == "" && sourceHandle != "" {
		sourceSession, hasSource := srv.Sessions[sourceHandle]
		if hasSource {
			sourceSession.Mu.Lock()
			sourceExited := sourceSession.Exited
			sourceSession.Mu.Unlock()
			if !sourceExited {
				inheritedCwd := PtyHostInspectProcess(sourceSession).Cwd
				if inheritedCwd != "" {
					workDir = inheritedCwd
				}
			}
		}
	}
	srv.Mu.Unlock()

	var created *PtyHostSession
	session, err := PtyHostStartSession(handle, cols, rows, workDir, func(exitedHandle string, _ int) {
		srv.Mu.Lock()
		if created != nil && srv.Sessions[exitedHandle] == created {
			delete(srv.Sessions, exitedHandle)
		}
		ptyHostServerRefreshIdleLocked(srv)
		srv.Mu.Unlock()
	})
	if err != nil {
		return nil, false, err
	}

	srv.Mu.Lock()
	created = session
	session.Mu.Lock()
	alreadyExited := session.Exited
	session.Mu.Unlock()
	if !alreadyExited {
		srv.Sessions[handle] = session
		ptyHostServerRefreshIdleLocked(srv)
	}
	srv.Mu.Unlock()

	return session, true, nil
}

func ptyHostServerKillHandle(srv *PtyHostServer, handle string) {
	if handle == "" {
		return
	}
	srv.Mu.Lock()
	session, ok := srv.Sessions[handle]
	if ok {
		delete(srv.Sessions, handle)
	}
	ptyHostServerRefreshIdleLocked(srv)
	srv.Mu.Unlock()

	if ok && session != nil {
		go PtyHostKill(session)
	}
}

func ptyHostServerRefreshIdleLocked(srv *PtyHostServer) {
	if srv.OnIdle == nil {
		return
	}
	if srv.ActiveConns > 0 || len(srv.Sessions) > 0 {
		if srv.IdleTimer != nil {
			srv.IdleTimer.Stop()
			srv.IdleTimer = nil
		}
		return
	}
	if srv.IdleTimer == nil {
		srv.IdleTimer = time.AfterFunc(ptyHostDaemonIdleTimeout, func() {
			srv.Mu.Lock()
			stillIdle := srv.ActiveConns == 0 && len(srv.Sessions) == 0
			srv.IdleTimer = nil
			onIdle := srv.OnIdle
			srv.Mu.Unlock()
			if stillIdle && onIdle != nil {
				onIdle()
			}
		})
	}
}

func PtyHostServeMuxStream(
	srv *PtyHostServer,
	readFrame func() (orc.TerminalFrame, error),
	writeFrame func(orc.TerminalFrame) error,
) {
	srv.Mu.Lock()
	srv.ActiveConns++
	ptyHostServerRefreshIdleLocked(srv)
	srv.Mu.Unlock()

	var bindingsMu sync.Mutex
	bindings := map[uint16]*ptyHostChannelBinding{}

	getBinding := func(channelId uint16) *ptyHostChannelBinding {
		bindingsMu.Lock()
		b := bindings[channelId]
		bindingsMu.Unlock()
		return b
	}

	detachChannel := func(channelId uint16) {
		bindingsMu.Lock()
		b, ok := bindings[channelId]
		if ok {
			delete(bindings, channelId)
		}
		bindingsMu.Unlock()
		if ok {
			PtyHostDetach(b.Session, b.Sink)
		}
	}

	defer func() {
		bindingsMu.Lock()
		all := make([]*ptyHostChannelBinding, 0, len(bindings))
		for id, b := range bindings {
			all = append(all, b)
			delete(bindings, id)
		}
		bindingsMu.Unlock()

		for _, b := range all {
			PtyHostDetach(b.Session, b.Sink)
		}

		srv.Mu.Lock()
		srv.ActiveConns--
		ptyHostServerRefreshIdleLocked(srv)
		srv.Mu.Unlock()
	}()

	for {
		frame, err := readFrame()
		if err != nil {
			return
		}

		if frame.Kind == orc.TerminalFrameData {
			b := getBinding(frame.ChannelId)
			if b != nil {
				_ = PtyHostWrite(b.Session, frame.Payload)
			}
			continue
		}

		if frame.Kind != orc.TerminalFrameControl {
			continue
		}

		msg, decErr := orc.TerminalDecodeControl(frame.Payload)
		if decErr != nil {
			continue
		}

		switch msg.Op {
		case orc.TerminalOpAttach:
			detachChannel(frame.ChannelId)

			session, createdNew, startErr := ptyHostServerGetOrCreate(
				srv,
				msg.Handle,
				max(msg.Cols, 1),
				max(msg.Rows, 1),
				msg.SourceHandle,
				msg.WorkDir,
			)
			if startErr != nil {
				_ = writeFrame(orc.TerminalControlFrame(frame.ChannelId, orc.TerminalControl{
					Op:       orc.TerminalOpStatus,
					Status:   orc.TerminalStatusError,
					ExitCode: 1,
					Message:  startErr.Error(),
				}))
				continue
			}

			attached := PtyHostAttach(session, msg.LastOffset)
			binding := &ptyHostChannelBinding{
				ChannelId: frame.ChannelId,
				Session:   session,
				Sink:      attached.Sink,
			}

			bindingsMu.Lock()
			bindings[frame.ChannelId] = binding
			bindingsMu.Unlock()

			readyErr := writeFrame(orc.TerminalControlFrame(frame.ChannelId, orc.TerminalControl{
				Op:            orc.TerminalOpReady,
				BaseOffset:    attached.BaseOffset,
				ResetRequired: attached.ResetRequired,
			}))
			if readyErr != nil {
				return
			}

			if len(attached.Snapshot) > 0 {
				snapErr := writeFrame(orc.TerminalReplayFrame(frame.ChannelId, attached.Snapshot))
				if snapErr != nil {
					return
				}
			}

			if !createdNew {
				PtyHostNudgeRedraw(session)
			}

			go ptyHostPumpBinding(binding, writeFrame, func() {
				bindingsMu.Lock()
				if bindings[binding.ChannelId] == binding {
					delete(bindings, binding.ChannelId)
				}
				bindingsMu.Unlock()
			})
			go ptyHostWatchMetadata(binding, writeFrame)

		case orc.TerminalOpResize:
			b := getBinding(frame.ChannelId)
			if b != nil && msg.Cols > 0 && msg.Rows > 0 {
				PtyHostResize(b.Session, msg.Cols, msg.Rows)
			}

		case orc.TerminalOpDetach:
			detachChannel(frame.ChannelId)

		case orc.TerminalOpKill:
			handle := msg.Handle
			if handle == "" {
				b := getBinding(frame.ChannelId)
				if b != nil {
					handle = b.Session.Handle
				}
			}
			detachChannel(frame.ChannelId)
			if handle != "" {
				ptyHostServerKillHandle(srv, handle)
			}

		case orc.TerminalOpEvacuate:
			ptyHostServerEvacuatePath(srv, msg.WorkDir, msg.Force)
			_ = writeFrame(orc.TerminalControlFrame(frame.ChannelId, orc.TerminalControl{
				Op: orc.TerminalOpEvacuateAck,
			}))
		}
	}
}

func ptyHostPumpBinding(
	binding *ptyHostChannelBinding,
	writeFrame func(orc.TerminalFrame) error,
	onRemoved func(),
) {
	defer onRemoved()
	for {
		select {
		case <-binding.Sink.Closed:
			return
		case exitCode := <-binding.Sink.Exited:
			_ = writeFrame(orc.TerminalControlFrame(binding.ChannelId, orc.TerminalControl{
				Op:       orc.TerminalOpStatus,
				Status:   orc.TerminalStatusExited,
				ExitCode: int32(exitCode),
			}))
			return
		case chunk := <-binding.Sink.Output:
			err := writeFrame(orc.TerminalDataFrame(binding.ChannelId, chunk))
			if err != nil {
				return
			}
		}
	}
}

func ptyHostWatchMetadata(
	binding *ptyHostChannelBinding,
	writeFrame func(orc.TerminalFrame) error,
) {
	ticker := time.NewTicker(ptyHostMetaPollInterval)
	defer ticker.Stop()

	lastInfo := PtyHostProcessInfo{}
	initialized := false

	emitIfChanged := func() bool {
		info := PtyHostInspectProcess(binding.Session)
		if info.Command == "" && info.Cwd == "" {
			return true
		}
		metaInfo := PtyHostProcessInfo{
			Command: info.Command,
			Cwd:     ptyHostFormatDisplayCwd(info.Cwd, binding.Session.Home, binding.Session.ResolvedHome),
			Busy:    info.Busy,
		}
		if initialized && metaInfo == lastInfo {
			return true
		}
		commandDone := initialized && lastInfo.Busy && !metaInfo.Busy
		initialized = true
		lastInfo = metaInfo

		err := writeFrame(orc.TerminalControlFrame(binding.ChannelId, orc.TerminalControl{
			Op:          orc.TerminalOpMeta,
			Busy:        metaInfo.Busy,
			CommandDone: commandDone,
			Command:     metaInfo.Command,
			Cwd:         metaInfo.Cwd,
		}))
		return err == nil
	}

	if !emitIfChanged() {
		return
	}

	for {
		select {
		case <-binding.Sink.Closed:
			return
		case <-ticker.C:
			if !emitIfChanged() {
				return
			}
		}
	}
}

func ptyHostRunCli(args []string) {
	if len(args) == 0 {
		os.Exit(2)
	}
	switch args[0] {
	case "daemon":
		err := ptyHostRunDaemon()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "mux":
		err := ptyHostRunMuxStdio()
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	case "kill":
		if len(args) >= 2 {
			ptyHostKillHandles(args[1:])
		}
	case "evacuate":
		ptyHostEvacuateCli(args[1:])
	default:
		os.Exit(2)
	}
}

func ptyHostRunDaemon() error {
	dir := ptyHostSocketDir()
	err := os.MkdirAll(dir, 0700)
	if err != nil {
		return err
	}
	_ = os.Chmod(dir, 0700)

	sockPath := ptyHostDaemonSocketPath()
	existingConn, dialErr := net.DialTimeout("unix", sockPath, 300*time.Millisecond)
	if dialErr == nil {
		_ = existingConn.Close()
		return nil
	}
	_ = os.Remove(sockPath)

	listener, err := net.Listen("unix", sockPath)
	if err != nil {
		return err
	}
	_ = os.Chmod(sockPath, 0600)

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

	srv := PtyHostNewServer("")
	srv.OnIdle = stopDaemon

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
		go func(c net.Conn) {
			defer func() {
				_ = c.Close()
			}()
			var writeMu sync.Mutex
			writeFrame := func(frame orc.TerminalFrame) error {
				writeMu.Lock()
				defer writeMu.Unlock()
				return orc.TerminalWriteStreamFrame(c, frame)
			}
			readFrame := func() (orc.TerminalFrame, error) {
				return orc.TerminalReadStreamFrame(c)
			}
			PtyHostServeMuxStream(srv, readFrame, writeFrame)
		}(conn)
	}
}

func ptyHostDialOrSpawnDaemon() (net.Conn, error) {
	sockPath := ptyHostDaemonSocketPath()
	conn, err := net.DialTimeout("unix", sockPath, 1*time.Second)
	if err == nil {
		return conn, nil
	}

	_ = os.Remove(sockPath)

	exePath, exeErr := os.Executable()
	if exeErr != nil {
		return nil, exeErr
	}

	daemonCmd := exec.Command(exePath, "pty", "daemon")
	daemonCmd.Stdin = nil
	daemonCmd.Stdout = nil
	daemonCmd.Stderr = nil
	daemonCmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid: true,
	}
	startErr := daemonCmd.Start()
	if startErr != nil {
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
	return nil, errors.New("timed out waiting for ucloud pty daemon")
}

func ptyHostRunMuxStdio() error {
	conn, err := ptyHostDialOrSpawnDaemon()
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

func ptyHostKillHandles(handles []string) {
	sockPath := ptyHostDaemonSocketPath()
	conn, err := net.DialTimeout("unix", sockPath, 500*time.Millisecond)
	if err != nil {
		return
	}
	defer func() {
		_ = conn.Close()
	}()

	for _, handle := range handles {
		if !orc.TerminalValidateHandle(handle) {
			continue
		}
		_ = orc.TerminalWriteStreamFrame(conn, orc.TerminalControlFrame(0, orc.TerminalControl{
			Op:     orc.TerminalOpKill,
			Handle: handle,
		}))
	}
}

func ptyHostPathUnderTarget(cwd string, target string) bool {
	if cwd == "" || target == "" {
		return false
	}
	trimmedCwd := strings.TrimSuffix(strings.TrimSpace(cwd), " (deleted)")
	cleanCwd := filepath.Clean(trimmedCwd)
	cleanTarget := filepath.Clean(target)
	return cleanCwd == cleanTarget || strings.HasPrefix(cleanCwd, cleanTarget+"/")
}

func ptyHostEvacuateDestination(session *PtyHostSession, target string) string {
	candidates := []string{"/work", session.Home, "/"}
	for _, dir := range candidates {
		if dir == "" || ptyHostPathUnderTarget(dir, target) {
			continue
		}
		info, err := os.Stat(dir)
		if err == nil && info.IsDir() {
			return dir
		}
	}
	return "/"
}

func ptyHostServerEvacuatePath(srv *PtyHostServer, targetPath string, force bool) {
	cleanTarget := filepath.Clean(strings.TrimSpace(targetPath))
	if cleanTarget == "" || cleanTarget == "." || cleanTarget == "/" {
		return
	}

	srv.Mu.Lock()
	sessions := make([]*PtyHostSession, 0, len(srv.Sessions))
	for _, session := range srv.Sessions {
		sessions = append(sessions, session)
	}
	srv.Mu.Unlock()

	now := time.Now()
	var evacuated []*PtyHostSession
	for _, session := range sessions {
		session.Mu.Lock()
		isExited := session.Exited
		lastInput := session.LastInputAt
		session.Mu.Unlock()
		if isExited {
			continue
		}
		if !force && !lastInput.IsZero() && now.Sub(lastInput) < ptyHostEvacuateRecentInputGrace {
			continue
		}

		info := PtyHostInspectProcess(session)
		if info.Busy || !ptyHostPathUnderTarget(info.Cwd, cleanTarget) {
			continue
		}

		dest := ptyHostEvacuateDestination(session, cleanTarget)
		quotedDest := "'" + strings.ReplaceAll(dest, "'", "'\\''") + "'"
		cmd := "\x15 cd " + quotedDest + "\r"
		writeErr := PtyHostWriteSystem(session, []byte(cmd))
		if writeErr == nil {
			evacuated = append(evacuated, session)
		}
	}

	if len(evacuated) == 0 {
		return
	}

	deadline := time.Now().Add(ptyHostEvacuateWaitTimeout)
	for time.Now().Before(deadline) {
		allMoved := true
		for _, session := range evacuated {
			info := PtyHostInspectProcess(session)
			if ptyHostPathUnderTarget(info.Cwd, cleanTarget) {
				allMoved = false
				break
			}
		}
		if allMoved {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func ptyHostEvacuateCli(args []string) {
	force := false
	var paths []string
	for _, arg := range args {
		if arg == "--force" {
			force = true
			continue
		}
		if strings.TrimSpace(arg) != "" {
			paths = append(paths, arg)
		}
	}
	if len(paths) == 0 {
		return
	}

	sockPath := ptyHostDaemonSocketPath()
	conn, err := net.DialTimeout("unix", sockPath, 500*time.Millisecond)
	if err != nil {
		return
	}
	defer func() {
		_ = conn.Close()
	}()

	for _, targetPath := range paths {
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		writeErr := orc.TerminalWriteStreamFrame(conn, orc.TerminalControlFrame(0, orc.TerminalControl{
			Op:      orc.TerminalOpEvacuate,
			WorkDir: targetPath,
			Force:   force,
		}))
		if writeErr != nil {
			return
		}
		frame, readErr := orc.TerminalReadStreamFrame(conn)
		if readErr != nil {
			return
		}
		if frame.Kind == orc.TerminalFrameControl {
			msg, decErr := orc.TerminalDecodeControl(frame.Payload)
			if decErr != nil || msg.Op != orc.TerminalOpEvacuateAck {
				return
			}
		}
	}
}
