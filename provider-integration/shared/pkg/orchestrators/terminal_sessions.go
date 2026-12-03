package orchestrators

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"regexp"

	fnd "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

const terminalSessionsNamespace = "jobs/terminalSessions"
const terminalSessionsProviderNamespace = "jobs.provider.terminalSessions"

const (
	TerminalProtoVersion = 1

	TerminalFrameData    = uint8(0x00)
	TerminalFrameControl = uint8(0x01)
	TerminalFrameReplay  = uint8(0x02)

	TerminalHeaderBytes = 3

	TerminalOpHello    = "hello"
	TerminalOpHelloAck = "helloAck"
	TerminalOpAttach   = "attach"
	TerminalOpReady    = "ready"
	TerminalOpResize   = "resize"
	TerminalOpDetach   = "detach"
	TerminalOpKill     = "kill"
	TerminalOpMeta        = "meta"
	TerminalOpStatus      = "status"
	TerminalOpEvacuate    = "evacuate"
	TerminalOpEvacuateAck = "evacuateAck"

	TerminalStatusExited   = "exited"
	TerminalStatusError    = "error"
	TerminalStatusReplaced = "replaced"
)

const terminalMaxFrameBytes = 4 * 1024 * 1024

var terminalSafeHandle = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,48}$`)

type TerminalFrame struct {
	Kind      uint8
	ChannelId uint16
	Payload   []byte
}

type TerminalControl struct {
	Op            string `json:"op"`
	Version       int    `json:"v,omitempty"`
	Token         string `json:"token,omitempty"`
	Rank          int    `json:"rank,omitempty"`
	Cols          int    `json:"cols,omitempty"`
	Rows          int    `json:"rows,omitempty"`
	LastOffset    uint64 `json:"lastOffset,omitempty"`
	Handle        string `json:"handle,omitempty"`
	SourceHandle  string `json:"sourceHandle,omitempty"`
	WorkDir       string `json:"workDir,omitempty"`
	Force         bool   `json:"force,omitempty"`
	Fallback      bool   `json:"fallback,omitempty"`
	BaseOffset    uint64 `json:"baseOffset,omitempty"`
	ResetRequired bool   `json:"resetRequired,omitempty"`
	Warning       string `json:"warning,omitempty"`
	Busy          bool   `json:"busy,omitempty"`
	CommandDone   bool   `json:"commandDone,omitempty"`
	Command       string `json:"command,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
	Status        string `json:"status,omitempty"`
	ExitCode      int32  `json:"exitCode,omitempty"`
	Message       string `json:"message,omitempty"`
}

func TerminalValidateHandle(handle string) bool {
	return terminalSafeHandle.MatchString(handle)
}

func TerminalEncodeFrame(kind uint8, channelId uint16, payload []byte) []byte {
	buf := make([]byte, TerminalHeaderBytes+len(payload))
	buf[0] = kind
	binary.LittleEndian.PutUint16(buf[1:3], channelId)
	copy(buf[TerminalHeaderBytes:], payload)
	return buf
}

func TerminalEncodeControl(channelId uint16, msg TerminalControl) []byte {
	payload, _ := json.Marshal(msg)
	return TerminalEncodeFrame(TerminalFrameControl, channelId, payload)
}

func TerminalControlFrame(channelId uint16, msg TerminalControl) TerminalFrame {
	payload, _ := json.Marshal(msg)
	return TerminalFrame{
		Kind:      TerminalFrameControl,
		ChannelId: channelId,
		Payload:   payload,
	}
}

func TerminalDataFrame(channelId uint16, data []byte) TerminalFrame {
	return TerminalFrame{
		Kind:      TerminalFrameData,
		ChannelId: channelId,
		Payload:   data,
	}
}

func TerminalReplayFrame(channelId uint16, data []byte) TerminalFrame {
	return TerminalFrame{
		Kind:      TerminalFrameReplay,
		ChannelId: channelId,
		Payload:   data,
	}
}

func TerminalDecodeFrame(raw []byte) (TerminalFrame, error) {
	if len(raw) < TerminalHeaderBytes {
		return TerminalFrame{}, errors.New("frame too short")
	}
	return TerminalFrame{
		Kind:      raw[0],
		ChannelId: binary.LittleEndian.Uint16(raw[1:3]),
		Payload:   raw[TerminalHeaderBytes:],
	}, nil
}

func TerminalDecodeControl(payload []byte) (TerminalControl, error) {
	var msg TerminalControl
	err := json.Unmarshal(payload, &msg)
	return msg, err
}

func TerminalWriteStreamFrame(w io.Writer, frame TerminalFrame) error {
	totalLen := uint32(TerminalHeaderBytes + len(frame.Payload))
	var header [7]byte
	binary.LittleEndian.PutUint32(header[0:4], totalLen)
	header[4] = frame.Kind
	binary.LittleEndian.PutUint16(header[5:7], frame.ChannelId)

	_, err := w.Write(header[:])
	if err != nil {
		return err
	}
	if len(frame.Payload) > 0 {
		_, err = w.Write(frame.Payload)
		return err
	}
	return nil
}

func TerminalReadStreamFrame(r io.Reader) (TerminalFrame, error) {
	var lenBuf [4]byte
	_, err := io.ReadFull(r, lenBuf[:])
	if err != nil {
		return TerminalFrame{}, err
	}
	length := binary.LittleEndian.Uint32(lenBuf[:])
	if length < TerminalHeaderBytes || length > terminalMaxFrameBytes {
		return TerminalFrame{}, errors.New("invalid stream frame size")
	}
	raw := make([]byte, length)
	_, err = io.ReadFull(r, raw)
	if err != nil {
		return TerminalFrame{}, err
	}
	return TerminalDecodeFrame(raw)
}

type TerminalSessionDetail struct {
	Id               string          `json:"id"`
	JobId            string          `json:"jobId"`
	JobTitle         string          `json:"jobTitle"`
	ApplicationName  string          `json:"applicationName"`
	ApplicationTitle string          `json:"applicationTitle"`
	ProviderId       string          `json:"providerId"`
	IsFolderShell    bool            `json:"isFolderShell,omitempty"`
	Replicas         int             `json:"replicas"`
	Title            string          `json:"title"`
	ActiveTabId      string          `json:"activeTabId,omitempty"`
	Revision         int64           `json:"revision"`
	CreatedAt        fnd.Timestamp   `json:"createdAt"`
	UpdatedAt        fnd.Timestamp   `json:"updatedAt"`
	LastAccessedAt   fnd.Timestamp   `json:"lastAccessedAt"`
	Tabs             json.RawMessage `json:"tabs"`
}

type TerminalSessionsBrowseRequest struct {
	JobId util.Option[string] `json:"jobId"`
}

type TerminalSessionsBrowseResponse struct {
	Sessions []TerminalSessionDetail `json:"sessions"`
}

type TerminalSessionOpenRequest struct {
	SessionId string `json:"sessionId,omitempty"`
	JobId     string `json:"jobId,omitempty"`
	Folder    string `json:"folder,omitempty"`
	Rank      int    `json:"rank,omitempty"`
	CreateNew bool   `json:"createNew,omitempty"`
	AddTab    bool   `json:"addTab,omitempty"`
	Title     string `json:"title,omitempty"`
}

type TerminalSessionSaveRequest struct {
	SessionId   string              `json:"sessionId"`
	Revision    int64               `json:"revision"`
	Title       util.Option[string] `json:"title"`
	ActiveTabId util.Option[string] `json:"activeTabId"`
	Tabs        json.RawMessage     `json:"tabs"`
}

type TerminalSessionSaveResponse struct {
	SessionDeleted bool                   `json:"sessionDeleted"`
	Session        *TerminalSessionDetail `json:"session,omitempty"`
}

type TerminalSessionConnectRequest struct {
	SessionId string `json:"sessionId"`
}

type TerminalSessionConnectResponse struct {
	ProviderDomain string `json:"providerDomain"`
	ProviderId     string `json:"providerId"`
	Token          string `json:"token"`
	WsPath         string `json:"wsPath"`
}

type TerminalSessionProviderConnectRequest struct {
	SessionId string `json:"sessionId"`
	Job       Job    `json:"job"`
	Username  string `json:"username"`
}

type TerminalSessionProviderConnectResponse struct {
	Token          string `json:"token"`
	DomainOverride string `json:"domainOverride,omitempty"`
}

type TerminalSessionProviderHandleTarget struct {
	Rank          int    `json:"rank"`
	BackendHandle string `json:"backendHandle"`
}

type TerminalSessionProviderKillHandlesRequest struct {
	Job     Job                                   `json:"job"`
	Handles []TerminalSessionProviderHandleTarget `json:"handles"`
}

type TerminalSessionProviderOpenFolderRequest struct {
	Folder   string `json:"folder"`
	Username string `json:"username"`
}

type TerminalSessionProviderOpenFolderResponse struct {
	JobId   string `json:"jobId"`
	WorkDir string `json:"workDir,omitempty"`
}

var JobsTerminalSessionsBrowse = rpc.Call[TerminalSessionsBrowseRequest, TerminalSessionsBrowseResponse]{
	BaseContext: terminalSessionsNamespace,
	Convention:  rpc.ConventionBrowse,
	Roles:       rpc.RolesEndUser,
}

var JobsTerminalSessionOpen = rpc.Call[TerminalSessionOpenRequest, TerminalSessionDetail]{
	BaseContext: terminalSessionsNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesEndUser,
	Operation:   "open",
}

var JobsTerminalSessionSave = rpc.Call[TerminalSessionSaveRequest, TerminalSessionSaveResponse]{
	BaseContext: terminalSessionsNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesEndUser,
	Operation:   "save",
}

var JobsTerminalSessionConnect = rpc.Call[TerminalSessionConnectRequest, TerminalSessionConnectResponse]{
	BaseContext: terminalSessionsNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesEndUser,
	Operation:   "connect",
}

var JobsProviderTerminalSessionConnect = rpc.Call[TerminalSessionProviderConnectRequest, TerminalSessionProviderConnectResponse]{
	BaseContext: terminalSessionsProviderNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPrivileged,
	Operation:   "connect",
}

var JobsProviderTerminalKillHandles = rpc.Call[TerminalSessionProviderKillHandlesRequest, util.Empty]{
	BaseContext: terminalSessionsProviderNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPrivileged,
	Operation:   "killHandles",
}

var JobsProviderTerminalSessionOpenFolder = rpc.Call[TerminalSessionProviderOpenFolderRequest, TerminalSessionProviderOpenFolderResponse]{
	BaseContext: terminalSessionsProviderNamespace,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPrivileged,
	Operation:   "openFolder",
}
