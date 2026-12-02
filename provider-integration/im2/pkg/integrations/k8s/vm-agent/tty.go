package vm_agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"sync"
	"time"

	"github.com/creack/pty"
	ws "github.com/gorilla/websocket"
	"ucloud.dk/pkg/external/user"
	introspection "ucloud.dk/pkg/integrations/k8s/job-introspection"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

var vmaPtyServer = introspection.PtyHostNewServer("/work")

type vmaTtySession struct {
	Conn  *ws.Conn
	Ok    bool
	Token string
}

func (s *vmaTtySession) SendBinary(data []byte) bool {
	if s.Ok {
		s.Ok = s.Conn.WriteMessage(ws.BinaryMessage, data) == nil
	}

	return s.Ok
}

func (s *vmaTtySession) SendText(data string) bool {
	if s.Ok {
		s.Ok = s.Conn.WriteMessage(ws.TextMessage, []byte(data)) == nil
	}

	return s.Ok
}

func (s *vmaTtySession) ReadMessage() []byte {
	if s.Ok {
		_, message, err := s.Conn.ReadMessage()
		if err == nil {
			return message
		} else {
			s.Ok = false
			return nil
		}
	} else {
		return nil
	}
}

func handleTtySession(s *vmaTtySession, terminate <-chan struct{}) {
	defer util.SilentClose(s.Conn)

	if !s.SendText(s.Token) {
		return
	}

	_ = s.Conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	if string(s.ReadMessage()) != "OK" {
		return
	}
	_ = s.Conn.SetReadDeadline(time.Time{})

	firstType, firstMsg, firstErr := s.Conn.ReadMessage()
	if firstErr != nil {
		return
	}
	if firstType == ws.BinaryMessage {
		vmaHandlePersistentMux(s, firstMsg, terminate)
		return
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go func() {
		select {
		case <-terminate:
			cancel()
		case <-ctx.Done():
		}
	}()

	ptyOutput := make(chan []byte, 32)
	socketMessages := make(chan []byte, 2)
	socketMessages <- firstMsg
	go func() {
		defer close(socketMessages)

		for s.Ok {
			message := s.ReadMessage()

			if s.Ok {
				select {
				case socketMessages <- message:
				case <-ctx.Done():
					return
				}
			} else {
				break
			}
		}
	}()

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	var ptmx *os.File
	var cmd *exec.Cmd
	var cmdDone chan struct{}

	resize := func(rows int, cols int) {
		if ptmx == nil {
			return
		}

		_ = pty.Setsize(ptmx, &pty.Winsize{
			Rows: uint16(rows - 1),
			Cols: uint16(cols),
		})
	}

	defer func() {
		cancel()

		if ptmx != nil {
			util.SilentClose(ptmx)
		}

		if cmd != nil {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}

			if cmdDone != nil {
				select {
				case <-cmdDone:
				case <-time.After(1 * time.Second):
				}
			}
		}
	}()

	for {
		select {
		case <-ctx.Done():
			return

		case output, ok := <-ptyOutput:
			if !ok {
				return
			}

			if !s.SendBinary(output) {
				return
			}

		case rawMessage, ok := <-socketMessages:
			if !ok {
				return
			}

			message := ShellEvent{}
			err := json.Unmarshal(rawMessage, &message)
			if err != nil {
				log.Info("Failed to unmarshal websocket message: %v", err)
				return
			}

			switch message.Type {
			case ShellEventTypeInit:
				if cmd != nil {
					continue
				}

				preferredShell := "/bin/sh"
				if sh := os.Getenv("SHELL"); sh != "" {
					preferredShell = sh
				} else if u, err := user.Current(); err == nil && u.Shell != "" {
					preferredShell = u.Shell
				}

				cmd = exec.Command(preferredShell, "-l")
				cmd.Env = os.Environ()
				cmd.Env = append(cmd.Env, "TERM=xterm-256color")
				if _, err := os.Stat("/work"); err == nil {
					cmd.Dir = "/work"
				}

				ptmx, err = pty.Start(cmd)
				if err != nil {
					log.Warn("pty.Start(...): %v", err)
					return
				}

				cmdDone = make(chan struct{})
				go func() {
					defer close(cmdDone)
					_ = cmd.Wait()
					cancel()
				}()

				go func() {
					defer close(ptyOutput)
					buf := make([]byte, 32*1024)
					for {
						n, rerr := ptmx.Read(buf)
						if n > 0 {
							copied := make([]byte, n)
							copy(copied, buf[:n])
							select {
							case <-ctx.Done():
								return
							case ptyOutput <- copied:
							}
						}
						if rerr != nil {
							return
						}
						select {
						case <-ctx.Done():
							return
						default:
						}
					}
				}()

				resize(message.Rows, message.Cols)

			case ShellEventTypeInput:
				if ptmx == nil {
					return
				}

				if _, err := ptmx.Write([]byte(message.Data)); err != nil {
					return
				}

			case ShellEventTypeResize:
				if ptmx == nil {
					return
				}

				resize(message.Rows, message.Cols)

			case ShellEventTypeTerminate:
				return
			}

		case <-ticker.C:
			// Do nothing (for now)
		}
	}
}

func vmaHandlePersistentMux(s *vmaTtySession, firstRaw []byte, terminate <-chan struct{}) {
	done := make(chan struct{})
	defer close(done)

	go func() {
		select {
		case <-terminate:
			_ = s.Conn.Close()
		case <-done:
		}
	}()

	var writeMu sync.Mutex
	writeFrame := func(frame orc.TerminalFrame) error {
		encoded := orc.TerminalEncodeFrame(frame.Kind, frame.ChannelId, frame.Payload)
		writeMu.Lock()
		defer writeMu.Unlock()
		return s.Conn.WriteMessage(ws.BinaryMessage, encoded)
	}

	pendingFirst := firstRaw
	readFrame := func() (orc.TerminalFrame, error) {
		if pendingFirst != nil {
			raw := pendingFirst
			pendingFirst = nil
			return orc.TerminalDecodeFrame(raw)
		}
		msgType, raw, err := s.Conn.ReadMessage()
		if err != nil {
			return orc.TerminalFrame{}, err
		}
		if msgType != ws.BinaryMessage {
			return orc.TerminalFrame{}, errors.New("unexpected non-binary mux message")
		}
		return orc.TerminalDecodeFrame(raw)
	}

	introspection.PtyHostServeMuxStream(vmaPtyServer, readFrame, writeFrame)
}
