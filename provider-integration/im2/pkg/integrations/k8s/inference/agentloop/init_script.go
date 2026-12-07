package agentloop

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"syscall"
	"time"
)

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

func AgentInitScriptExecutionConditions() string {
	return strings.TrimSpace(`
### Workbench initialization script environment

On workbench restarts (and ` + "`test_init_script`" + ` ` + "`build`" + ` mode), UCloud runs ` + "`init.sh`" + ` once in a temporary **cached preparation container** on the base ` + "`terminal-ubuntu`" + ` image, snapshots the filesystem on exit 0, and boots jobs from that cached image without re-running the script:

* **Invocation**: ` + "`bash -lc 'set -e; bash \"$UCLOUD_INIT_SCRIPT\"'`" + ` with no TTY/stdin, no extra args, and no automatic retries. Start with ` + "`#!/usr/bin/env bash`" + ` and ` + "`set -euo pipefail`" + `.
* **No user mounts**: Only the script file is mounted (read-only). ` + "`/work`" + `, ` + "`/mnt/ucloud/...`" + `, ` + "`/opt/easybuild`" + ` (` + "`module load`" + `), ` + "`/etc/ucloud`" + `, and ` + "`/opt/ucloud`" + ` are unavailable; anything written to ` + "`/work`" + ` is shadowed at runtime. Never reference project files (e.g. ` + "`/work/requirements.txt`" + `) — install named packages explicitly.
* **Persistence**: Install into ` + "`/usr`" + `, ` + "`/usr/local`" + `, ` + "`/opt/...`" + `, ` + "`$HOME/.local`" + `, or a venv outside ` + "`/work`" + ` (e.g. ` + "`/opt/venv`" + `). Plain ` + "`export`" + ` does not survive snapshotting — persist PATH/env in ` + "`/etc/profile.d/*.sh`" + `, ` + "`$HOME/.bashrc`" + `, and ` + "`$HOME/.profile`" + `, or symlink binaries into ` + "`/usr/local/bin`" + `.
* **User & limits**: Runs as ` + "`ucloud`" + ` with passwordless ` + "`sudo`" + `. Use non-interactive installs (` + "`export DEBIAN_FRONTEND=noninteractive`" + `, ` + "`sudo -E apt-get update && sudo -E apt-get install -y --no-install-recommends ...`" + `) and clean caches (` + "`sudo rm -rf /var/lib/apt/lists/*`" + `, ` + "`--no-cache-dir`" + `). Limits: **4 CPU, 8 GiB RAM, 5 GiB ephemeral request, no GPU, 30-minute timeout** (internet access available).
`)
}

func AgentInitScriptAnalyze(script string) AgentInitScriptAnalysis {
	analysis := AgentInitScriptAnalysis{}
	trimmed := strings.TrimSpace(script)
	if trimmed == "" {
		return analysis
	}

	tmpFile, err := os.CreateTemp("", "ucloud-init-syntax-*.sh")
	if err == nil {
		tmpPath := tmpFile.Name()
		_, _ = tmpFile.WriteString(script)
		_ = tmpFile.Close()
		defer func() {
			_ = os.Remove(tmpPath)
		}()

		cmd := exec.Command("/bin/bash", "-n", tmpPath)
		out, syntaxErr := cmd.CombinedOutput()
		if syntaxErr != nil {
			msg := strings.TrimSpace(string(out))
			msg = strings.ReplaceAll(msg, tmpPath, "init.sh")
			if msg == "" {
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

	usesApt := false
	aptMissingYes := false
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
		hasOnlyDebianFrontend := true
		for _, line := range activeLines {
			if agentInitExportPattern.MatchString(line) && !agentInitAptNonInteractive.MatchString(line) {
				hasOnlyDebianFrontend = false
				break
			}
		}
		if !hasOnlyDebianFrontend {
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

func AgentInitScriptRunLocal(ctx context.Context, script string, timeout time.Duration) AgentInitScriptLocalTestResult {
	analysis := AgentInitScriptAnalyze(script)
	result := AgentInitScriptLocalTestResult{
		SyntaxError: analysis.SyntaxError,
		Warnings:    analysis.Warnings,
	}
	if strings.TrimSpace(script) == "" {
		result.Error = "script must not be empty"
		return result
	}
	if analysis.SyntaxError != "" {
		result.Error = "bash syntax error: " + analysis.SyntaxError
		return result
	}
	if errMsg := AgentBashValidate(script); errMsg != "" {
		result.Error = errMsg
		return result
	}
	if timeout <= 0 {
		timeout = AgentBashDefaultTimeout
	}

	tmpFile, err := os.CreateTemp("", "ucloud-init-test-*.sh")
	if err != nil {
		result.Error = err.Error()
		return result
	}
	tmpPath := tmpFile.Name()
	if _, err := tmpFile.WriteString(script); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		result.Error = err.Error()
		return result
	}
	_ = tmpFile.Close()
	defer func() {
		_ = os.Remove(tmpPath)
	}()

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.Command("/bin/bash", "-lc", `set -e
bash "$UCLOUD_INIT_SCRIPT"`)
	cmd.Dir = "/"
	cmd.Stdin = nil
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = agentInitScriptCleanEnv(tmpPath)

	stdout := AgentNewCappedBuffer(AgentBashOutputLimit)
	stderr := AgentNewCappedBuffer(AgentBashOutputLimit / 2)
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	started := time.Now()
	if err := cmd.Start(); err != nil {
		result.Error = err.Error()
		return result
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

	result.DurationMs = time.Since(started).Milliseconds()
	result.Stdout = stdout.String()
	result.Stderr = stderr.String()
	result.TimedOut = timedOut

	if waitErr != nil {
		if exitErr, ok := waitErr.(*exec.ExitError); ok {
			result.ExitCode = exitErr.ExitCode()
		} else {
			result.ExitCode = 1
		}
		if timedOut {
			result.Error = "init script test timed out"
		} else if ctx.Err() != nil {
			result.Error = "init script test cancelled"
		} else {
			result.Error = fmt.Sprintf("init script exited with status %d", result.ExitCode)
		}
		return result
	}

	result.Success = true
	return result
}

func agentInitScriptCleanEnv(scriptPath string) []string {
	keys := []string{"HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "TZ"}
	env := make([]string, 0, len(keys)+2)
	for _, key := range keys {
		if val, ok := os.LookupEnv(key); ok && val != "" {
			env = append(env, key+"="+val)
		}
	}
	env = append(env, "TERM=dumb", "UCLOUD_INIT_SCRIPT="+scriptPath)
	return env
}
