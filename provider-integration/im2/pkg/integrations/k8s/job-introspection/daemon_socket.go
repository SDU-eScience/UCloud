package job_introspection

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"syscall"
	"time"

	cfg "ucloud.dk/pkg/config"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orc "ucloud.dk/shared/pkg/orchestrators"
)

func daemonSocketListen(dir string, sockPath string) (net.Listener, bool, error) {
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, false, err
	}
	_ = os.Chmod(dir, 0700)

	existingConn, dialErr := net.DialTimeout("unix", sockPath, 300*time.Millisecond)
	if dialErr == nil {
		_ = existingConn.Close()
		return nil, true, nil
	}
	_ = os.Remove(sockPath)

	listener, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, false, err
	}
	_ = os.Chmod(sockPath, 0600)
	return listener, false, nil
}

func daemonSocketDialOrSpawn(sockPath string, daemonArgs []string, label string) (net.Conn, error) {
	conn, err := net.DialTimeout("unix", sockPath, time.Second)
	if err == nil {
		return conn, nil
	}

	_ = os.Remove(sockPath)

	exePath, exeErr := os.Executable()
	if exeErr != nil {
		return nil, exeErr
	}

	daemonCmd := exec.Command(exePath, daemonArgs...)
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
	return nil, errors.New("timed out waiting for " + label)
}

func daemonSocketBridgeStdio(conn net.Conn) error {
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

func JobProbeDynamicPortWarning(job *orc.Job, port uint16) (bool, string, string) {
	probeStatus := shared.ProbeTcpTarget(cfg.HostInfo{
		Address: shared.JobHostName(job, 0),
		Port:    int(port),
	})
	reachable := probeStatus == "reachable"
	warning := ""
	if probeStatus != "" && !reachable {
		warning = fmt.Sprintf("Port %d is not reachable on the job pod IP (probe: %s). Ensure the server is running and listening on 0.0.0.0 rather than 127.0.0.1.", port, probeStatus)
	}
	return reachable, probeStatus, warning
}
