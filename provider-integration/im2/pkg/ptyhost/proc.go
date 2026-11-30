package ptyhost

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

type PtyHostProcessInfo struct {
	Command string
	Cwd     string
	Home    string
	Busy    bool
}

func PtyHostForegroundPgrp(ptmx *os.File) int {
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

func PtyHostInspectProcess(session *PtyHostSession) PtyHostProcessInfo {
	if session == nil || session.Cmd == nil || session.Cmd.Process == nil {
		return PtyHostProcessInfo{}
	}

	shellPid := session.Cmd.Process.Pid
	fgPid := PtyHostForegroundPgrp(session.Ptmx)
	if fgPid <= 0 {
		fgPid = shellPid
	}

	busy := fgPid != shellPid
	command := ptyHostReadProcComm(fgPid)
	cwd := ptyHostReadProcCwd(fgPid)
	if cwd == "" && fgPid != shellPid {
		cwd = ptyHostReadProcCwd(shellPid)
	}
	home := ptyHostReadProcEnv(fgPid, "HOME")
	if home == "" && fgPid != shellPid {
		home = ptyHostReadProcEnv(shellPid, "HOME")
	}
	if home == "" {
		home = os.Getenv("HOME")
	}
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = h
		}
	}

	return PtyHostProcessInfo{
		Command: command,
		Cwd:     cwd,
		Home:    home,
		Busy:    busy,
	}
}

func PtyHostFormatDisplayCwd(cwd string, home string) string {
	if cwd == "" {
		return ""
	}
	cleanHome := strings.TrimRight(home, "/")
	if cleanHome == "" {
		return cwd
	}
	if cwd == cleanHome {
		return "~"
	}
	if strings.HasPrefix(cwd, cleanHome+"/") {
		return "~" + cwd[len(cleanHome):]
	}
	if resolvedHome, err := filepath.EvalSymlinks(cleanHome); err == nil {
		resolvedHome = strings.TrimRight(resolvedHome, "/")
		if resolvedHome != "" && resolvedHome != cleanHome {
			if cwd == resolvedHome {
				return "~"
			}
			if strings.HasPrefix(cwd, resolvedHome+"/") {
				return "~" + cwd[len(resolvedHome):]
			}
		}
	}
	return cwd
}

func PtyHostForegroundCwd(session *PtyHostSession) string {
	return PtyHostInspectProcess(session).Cwd
}

func ptyHostReadProcComm(pid int) string {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func ptyHostReadProcCwd(pid int) string {
	link, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
	if err != nil {
		return ""
	}
	return link
}

func ptyHostReadProcEnv(pid int, key string) string {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid))
	if err != nil {
		return ""
	}
	prefix := key + "="
	for _, entry := range bytes.Split(raw, []byte{0}) {
		if len(entry) > len(prefix) && string(entry[:len(prefix)]) == prefix {
			return string(entry[len(prefix):])
		}
	}
	return ""
}
