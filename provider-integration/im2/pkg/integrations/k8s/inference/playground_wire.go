package inference

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundWireVersion     = uint16(7)
	playgroundWireHeaderBytes = 9
	playgroundWireMaxPayload  = 16 * 1024 * 1024
	playgroundWireMaxList     = 100000
)

const (
	playgroundOpHello                      = uint8(0x01)
	playgroundOpThreadOpen                 = uint8(0x10)
	playgroundOpThreadCreate               = uint8(0x11)
	playgroundOpThreadRename               = uint8(0x12)
	playgroundOpThreadDelete               = uint8(0x13)
	playgroundOpThreadSend                 = uint8(0x14)
	playgroundOpThreadStop                 = uint8(0x15)
	playgroundOpThreadRegenerate           = uint8(0x16)
	playgroundOpThreadTranscribeAttachment = uint8(0x17)
	playgroundOpApprovalRespond            = uint8(0x18)
	playgroundOpInternetRespond            = uint8(0x19)
	playgroundOpWorkspaceAttach            = uint8(0x1A)
	playgroundOpWorkspaceDetach            = uint8(0x1B)
	playgroundOpWorkspaceRefresh           = uint8(0x1C)
	playgroundOpTaskStop                   = uint8(0x1D)
	playgroundOpTasksRefresh               = uint8(0x1E)

	playgroundOpRpcAttachmentCreate             = uint8(0x30)
	playgroundOpRpcAttachmentChunk              = uint8(0x31)
	playgroundOpRpcAttachmentDelete             = uint8(0x32)
	playgroundOpRpcAttachmentConvert            = uint8(0x33)
	playgroundOpRpcWorkspaceSuggestFolder       = uint8(0x34)
	playgroundOpRpcWorkspaceProbeJob            = uint8(0x35)
	playgroundOpRpcWorkbenchSave                = uint8(0x36)
	playgroundOpRpcWorkbenchDelete              = uint8(0x37)
	playgroundOpRpcWorkbenchGetInitScript       = uint8(0x38)
	playgroundOpRpcWorkbenchUpdateInitScript    = uint8(0x39)
	playgroundOpRpcWorkspaceExposePort          = uint8(0x3A)
	playgroundOpRpcWorkspaceClosePort           = uint8(0x3B)
	playgroundOpRpcCustomizationList            = uint8(0x3C)
	playgroundOpRpcCustomizationReadFile        = uint8(0x3D)
	playgroundOpRpcCustomizationSaveFile        = uint8(0x3E)
	playgroundOpRpcCustomizationDeleteFile      = uint8(0x3F)
	playgroundOpRpcCustomizationEnsureSkillsDir = uint8(0x40)

	playgroundOpHelloAck         = uint8(0x81)
	playgroundOpAuthError        = uint8(0x82)
	playgroundOpRpcOk            = uint8(0x83)
	playgroundOpRpcErr           = uint8(0x84)
	playgroundOpTextDelta        = uint8(0x90)
	playgroundOpReasoningDelta   = uint8(0x91)
	playgroundOpThreadOpened     = uint8(0x92)
	playgroundOpThreadSummary    = uint8(0x93)
	playgroundOpThreadRemoved    = uint8(0x94)
	playgroundOpMessageAppend    = uint8(0x95)
	playgroundOpMessagePart      = uint8(0x96)
	playgroundOpMessageFinish    = uint8(0x97)
	playgroundOpMessagesTruncate = uint8(0x98)
	playgroundOpUsageUpdate      = uint8(0x99)
	playgroundOpCompactionStatus = uint8(0x9A)
	playgroundOpCompactionAdded  = uint8(0x9B)
	playgroundOpWorkspaceStatus  = uint8(0x9C)
	playgroundOpApprovalUpdate   = uint8(0x9D)
	playgroundOpInternetUpdate   = uint8(0x9E)
	playgroundOpWorkbenchUpsert  = uint8(0x9F)
	playgroundOpWorkbenchRemoved = uint8(0xA0)
	playgroundOpThreadNotice     = uint8(0xA1)
	playgroundOpThreadLoading    = uint8(0xA2)
	playgroundOpTasksUpdate      = uint8(0xA3)

	playgroundOpPing = uint8(0xFE)
	playgroundOpPong = uint8(0xFF)
)

const (
	playgroundHelloAckFlagReplayed        = uint8(1 << 0)
	playgroundHelloAckFlagHasCatalog      = uint8(1 << 1)
	playgroundHelloAckFlagHasActiveThread = uint8(1 << 2)
)

type playgroundWireFrame struct {
	Op      uint8
	Seq     uint32
	ReqId   uint32
	Payload []byte
}

type playgroundWireHello struct {
	Version         uint16
	Token           string
	HubEpoch        uint64
	LastSeq         uint32
	ActiveThreadId  string
	ActiveThreadRev uint64
	CatalogHash     string
}

type playgroundWireCatalog struct {
	Hash                 string
	ProviderId           string
	ImageGenerationModel string
	ImageEditModel       string
	TranscriptionModel   string
	Models               []InferenceModel
}

type playgroundWireThreadSummary struct {
	Id                 string
	Title              string
	UpdatedAt          int64
	WorkbenchId        string
	WorkspaceJobId     string
	RunState           string
	Loading            bool
	HasPendingApproval bool
}

type playgroundWireThreadDetail struct {
	Id                 string
	Title              string
	Revision           uint64
	UpdatedAt          int64
	WorkbenchId        string
	ModelId            string
	RunState           string
	Loading            bool
	SessionUsage       InferencePlaygroundTokenUsage
	LastQuery          InferencePlaygroundTokenUsage
	Messages           []playgroundChatMessage
	Compactions        []agentloop.AgentCompactionRecord
	Compacting         bool
	CompactionStatus   string
	Workspace          playgroundWorkspaceStatus
	PendingApproval    *agentloop.AgentPendingApproval
	InternetPermission playgroundInternetPermission
	ParentThreadId     string
	SubagentMode       string
	SubagentStatus     string
	Tasks              []playgroundThreadTask
}

type playgroundWireHelloAck struct {
	HubEpoch         uint64
	CurrentSeq       uint32
	Replayed         bool
	Catalog          *playgroundWireCatalog
	Workbenches      []playgroundWorkbench
	ThreadSummaries  []playgroundWireThreadSummary
	ActiveThread     *playgroundWireThreadDetail
	LoadingThreadIds []string
}

type playgroundWireThreadSend struct {
	ThreadId        string
	WorkbenchId     string
	ModelId         string
	ReasoningEffort string
	Prompt          string
	ImageReference  string
	AudioReference  string
	Attachments     []playgroundChatAttachment
}

type playgroundWireApprovalRespond struct {
	ThreadId   string
	ToolCallId string
	Kind       string
	Decision   agentloop.AgentApprovalDecision
}

type playgroundWireWorkspaceAttach struct {
	ThreadId    string
	JobId       string
	FolderPath  string
	WorkbenchId string
	NewThread   bool
}

func playgroundWireEncodeFrame(op uint8, seq uint32, reqId uint32, writePayload func(b *util.UBuffer)) []byte {
	var raw bytes.Buffer
	b := util.NewBuffer(&raw)
	b.WriteU8(op)
	b.WriteU32(seq)
	b.WriteU32(reqId)
	if writePayload != nil {
		writePayload(b)
	}
	return raw.Bytes()
}

func playgroundWireDecodeFrame(data []byte) (playgroundWireFrame, error) {
	if len(data) < playgroundWireHeaderBytes || len(data) > playgroundWireMaxPayload {
		return playgroundWireFrame{}, errors.New("invalid playground wire frame length")
	}
	b := util.NewBufferBytes(data)
	op := b.ReadU8()
	seq := b.ReadU32()
	reqId := b.ReadU32()
	if b.Error != nil {
		return playgroundWireFrame{}, b.Error
	}
	return playgroundWireFrame{
		Op:      op,
		Seq:     seq,
		ReqId:   reqId,
		Payload: data[playgroundWireHeaderBytes:],
	}, nil
}

func playgroundWireReadCount(b *util.UBuffer) int {
	n := b.ReadUvarint()
	if b.Error != nil {
		return 0
	}
	if n > playgroundWireMaxList {
		b.Error = errors.New("list length exceeds limit")
		return 0
	}
	return int(n)
}

func playgroundWireCatalogHash(catalog playgroundWireCatalog) string {
	var raw bytes.Buffer
	b := util.NewBuffer(&raw)
	playgroundWireWriteCatalogBody(b, catalog)
	sum := sha256.Sum256(raw.Bytes())
	return hex.EncodeToString(sum[:8])
}

func playgroundWireWriteCatalogBody(b *util.UBuffer, c playgroundWireCatalog) {
	b.WriteStringVarint(c.ProviderId)
	b.WriteStringVarint(c.ImageGenerationModel)
	b.WriteStringVarint(c.ImageEditModel)
	b.WriteStringVarint(c.TranscriptionModel)
	b.WriteUvarint(uint64(len(c.Models)))
	for _, m := range c.Models {
		b.WriteStringVarint(m.Name)
		b.WriteStringVarint(m.Title)
		b.WriteUvarint(uint64(len(m.Capabilities)))
		for _, capName := range m.Capabilities {
			b.WriteStringVarint(string(capName))
		}
		b.WriteUvarint(uint64(len(m.DefaultFor)))
		for _, def := range m.DefaultFor {
			b.WriteStringVarint(string(def))
		}
		b.WriteUvarint(uint64(len(m.ReasoningEfforts)))
		for _, opt := range m.ReasoningEfforts {
			b.WriteStringVarint(opt.Name)
			b.WriteStringVarint(opt.Value)
		}
		b.WriteStringVarint(m.DefaultReasoningEffort)
		cw := uint64(0)
		if m.ContextWindow != nil && *m.ContextWindow > 0 {
			cw = uint64(*m.ContextWindow)
		}
		b.WriteUvarint(cw)
		b.WriteBool(m.ChatSettings.DisableTools)
	}
}

func playgroundWireWriteCatalog(b *util.UBuffer, c playgroundWireCatalog) {
	b.WriteStringVarint(c.Hash)
	playgroundWireWriteCatalogBody(b, c)
}

func playgroundWireWriteUsage(b *util.UBuffer, u InferencePlaygroundTokenUsage) {
	b.WriteS64(u.Input)
	b.WriteS64(u.CachedInput)
	b.WriteS64(u.Output)
	b.WriteS64(u.Reported)
}

func playgroundWorkbenchJobTiming(jobId string) (string, int64) {
	jobId = strings.TrimSpace(jobId)
	if jobId == "" {
		return "", 0
	}
	job, found := ctrl.JobRetrieveActive(jobId)
	if !found || job == nil || job.Status.State.IsFinal() {
		return "", 0
	}
	state := string(job.Status.State)
	var expiresAtMs int64
	if job.Status.State == orcapi.JobStateRunning {
		runningTime := shared.ComputeRunningTime(job)
		if runningTime.TimeRemaining.Present && runningTime.TimeRemaining.Value > 0 {
			expiresAtMs = time.Now().Add(runningTime.TimeRemaining.Value).UnixMilli()
		}
	}
	return state, expiresAtMs
}

func playgroundWireWriteWorkbench(b *util.UBuffer, wb playgroundWorkbench) {
	jobState, jobExpiresAtMs := playgroundWorkbenchJobTiming(wb.JobId)
	b.WriteStringVarint(wb.Id)
	b.WriteStringVarint(wb.Name)
	b.WriteStringVarint(wb.FolderPath)
	b.WriteStringVarint(wb.ProviderId)
	b.WriteStringVarint(wb.AppName)
	b.WriteStringVarint(wb.AppVersion)
	b.WriteF64(wb.MinCpu)
	b.WriteF64(wb.MinMemoryGb)
	b.WriteS32(int32(wb.TimeAllocationHours))
	b.WriteStringVarint(wb.InitScriptPath)
	b.WriteStringVarint(wb.JobId)
	b.WriteS64(wb.CreatedAt)
	b.WriteS64(wb.UpdatedAt)
	b.WriteStringVarint(jobState)
	b.WriteS64(jobExpiresAtMs)
	b.WriteStringVarint(playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess))
	b.WriteBool(wb.InternetAccessRequested)
	b.WriteBool(wb.AllowExposePorts)
}

func playgroundWireWriteThreadSummary(b *util.UBuffer, s playgroundWireThreadSummary) {
	b.WriteStringVarint(s.Id)
	b.WriteStringVarint(s.Title)
	b.WriteS64(s.UpdatedAt)
	b.WriteStringVarint(s.WorkbenchId)
	b.WriteStringVarint(s.WorkspaceJobId)
	b.WriteStringVarint(s.RunState)
	b.WriteBool(s.Loading)
	b.WriteBool(s.HasPendingApproval)
}

func playgroundWireWriteMessagePart(b *util.UBuffer, p playgroundChatMessagePart) {
	var flags uint32
	if p.Text != "" {
		flags |= 1 << 0
	}
	if p.Summary != "" {
		flags |= 1 << 1
	}
	if p.Body != "" {
		flags |= 1 << 2
	}
	if p.Open {
		flags |= 1 << 3
	}
	if p.FileName != "" {
		flags |= 1 << 4
	}
	if p.Url != "" {
		flags |= 1 << 5
	}
	if p.ToolName != "" {
		flags |= 1 << 6
	}
	if p.Status != "" {
		flags |= 1 << 7
	}
	if p.ImageId != "" {
		flags |= 1 << 8
	}
	if p.ImagePath != "" {
		flags |= 1 << 9
	}
	if p.ModelName != "" {
		flags |= 1 << 10
	}
	if p.Prompt != "" {
		flags |= 1 << 11
	}
	if p.RevisedPrompt != "" {
		flags |= 1 << 12
	}
	if p.FileId != "" {
		flags |= 1 << 13
	}
	if p.FilePath != "" {
		flags |= 1 << 14
	}
	if p.TranscriptPath != "" {
		flags |= 1 << 15
	}
	if p.TranscriptUrl != "" {
		flags |= 1 << 16
	}
	if p.TranscriptionFormat != "" {
		flags |= 1 << 17
	}
	if p.AudioMilliseconds != 0 {
		flags |= 1 << 18
	}
	if p.WorkspacePath != "" {
		flags |= 1 << 19
	}
	if p.WorkspaceContainerPath != "" {
		flags |= 1 << 20
	}
	if p.WorkspaceMimeType != "" {
		flags |= 1 << 21
	}
	if p.InterfaceName != "" {
		flags |= 1 << 22
	}
	if p.InterfaceJobId != "" {
		flags |= 1 << 23
	}
	if p.InterfacePort != 0 {
		flags |= 1 << 24
	}
	if p.InterfaceTLS {
		flags |= 1 << 25
	}
	if p.InterfacePath != "" {
		flags |= 1 << 26
	}

	b.WriteStringVarint(p.Kind)
	b.WriteU32(flags)
	if flags&(1<<0) != 0 {
		b.WriteStringVarint(p.Text)
	}
	if flags&(1<<1) != 0 {
		b.WriteStringVarint(p.Summary)
	}
	if flags&(1<<2) != 0 {
		b.WriteStringVarint(p.Body)
	}
	if flags&(1<<4) != 0 {
		b.WriteStringVarint(p.FileName)
	}
	if flags&(1<<5) != 0 {
		b.WriteStringVarint(p.Url)
	}
	if flags&(1<<6) != 0 {
		b.WriteStringVarint(p.ToolName)
	}
	if flags&(1<<7) != 0 {
		b.WriteStringVarint(p.Status)
	}
	if flags&(1<<8) != 0 {
		b.WriteStringVarint(p.ImageId)
	}
	if flags&(1<<9) != 0 {
		b.WriteStringVarint(p.ImagePath)
	}
	if flags&(1<<10) != 0 {
		b.WriteStringVarint(p.ModelName)
	}
	if flags&(1<<11) != 0 {
		b.WriteStringVarint(p.Prompt)
	}
	if flags&(1<<12) != 0 {
		b.WriteStringVarint(p.RevisedPrompt)
	}
	if flags&(1<<13) != 0 {
		b.WriteStringVarint(p.FileId)
	}
	if flags&(1<<14) != 0 {
		b.WriteStringVarint(p.FilePath)
	}
	if flags&(1<<15) != 0 {
		b.WriteStringVarint(p.TranscriptPath)
	}
	if flags&(1<<16) != 0 {
		b.WriteStringVarint(p.TranscriptUrl)
	}
	if flags&(1<<17) != 0 {
		b.WriteStringVarint(p.TranscriptionFormat)
	}
	if flags&(1<<18) != 0 {
		b.WriteS64(p.AudioMilliseconds)
	}
	if flags&(1<<19) != 0 {
		b.WriteStringVarint(p.WorkspacePath)
	}
	if flags&(1<<20) != 0 {
		b.WriteStringVarint(p.WorkspaceContainerPath)
	}
	if flags&(1<<21) != 0 {
		b.WriteStringVarint(p.WorkspaceMimeType)
	}
	if flags&(1<<22) != 0 {
		b.WriteStringVarint(p.InterfaceName)
	}
	if flags&(1<<23) != 0 {
		b.WriteStringVarint(p.InterfaceJobId)
	}
	if flags&(1<<24) != 0 {
		b.WriteS32(int32(p.InterfacePort))
	}
	if flags&(1<<26) != 0 {
		b.WriteStringVarint(p.InterfacePath)
	}
}

func playgroundWireWriteMessage(b *util.UBuffer, m playgroundChatMessage) {
	b.WriteStringVarint(m.Role)
	b.WriteStringVarint(m.Content)
	b.WriteBool(m.Synthetic)
	b.WriteStringVarint(m.Reasoning)
	b.WriteUvarint(uint64(len(m.Parts)))
	for _, p := range m.Parts {
		playgroundWireWriteMessagePart(b, p)
	}
	b.WriteS64(m.GeneratedAt)
	b.WriteStringVarint(m.ModelName)
	b.WriteS64(m.StartedAt)
	b.WriteS64(m.FirstTokenAt)
	b.WriteS64(m.FinishedAt)
	b.WriteS64(m.OutputTokens)
	b.WriteS64(m.GenerationMs)
	b.WriteS64(m.MessageIndex)
	b.WriteBool(m.DirectImage)
	b.WriteBool(m.DirectTranscription)
}

func playgroundWireWriteCompaction(b *util.UBuffer, c agentloop.AgentCompactionRecord) {
	b.WriteS32(int32(c.CutMessageIndex))
	b.WriteStringVarint(c.Summary)
	b.WriteStringVarint(c.Trigger)
	b.WriteStringVarint(c.CreatedAt)
	b.WriteS64(c.TokensBefore)
	b.WriteS64(c.TokensAfter)
	b.WriteBool(c.UsedPrecompaction)
}

func playgroundWireWriteWorkspaceStatus(b *util.UBuffer, ws playgroundWorkspaceStatus) {
	b.WriteBool(ws.Attached)
	b.WriteStringVarint(ws.WorkbenchId)
	b.WriteStringVarint(ws.WorkbenchName)
	b.WriteStringVarint(ws.JobId)
	b.WriteStringVarint(ws.JobName)
	b.WriteStringVarint(ws.AppName)
	b.WriteStringVarint(ws.ProviderId)
	b.WriteStringVarint(ws.State)
	b.WriteF64(ws.Cpu)
	b.WriteF64(ws.MemoryGb)
	b.WriteS32(int32(ws.Gpu))
	b.WriteS64(ws.TimeRemainingSeconds)
	b.WriteBool(ws.DynamicFolderMounts)
	b.WriteStringVarint(ws.FolderPath)
	b.WriteUvarint(uint64(len(ws.Mounts)))
	for _, m := range ws.Mounts {
		b.WriteStringVarint(m.Path)
		b.WriteStringVarint(m.MountPath)
		b.WriteBool(m.ReadOnly)
	}
	b.WriteUvarint(uint64(len(ws.Interfaces)))
	for _, iface := range ws.Interfaces {
		b.WriteStringVarint(iface.Name)
		b.WriteS32(int32(iface.Port))
		b.WriteBool(iface.TLS)
		b.WriteStringVarint(iface.Hostname)
	}
	b.WriteStringVarint(ws.Error)
}

func playgroundWireWriteApproval(b *util.UBuffer, a *agentloop.AgentPendingApproval) {
	if a == nil || !a.Active {
		b.WriteBool(false)
		return
	}
	b.WriteBool(true)
	b.WriteStringVarint(a.Kind)
	b.WriteStringVarint(a.ThreadId)
	b.WriteStringVarint(a.ToolCallId)
	b.WriteStringVarint(a.Title)
	b.WriteStringVarint(a.Reason)
	b.WriteStringVarint(a.URL)
	b.WriteStringVarint(a.WorkbenchId)
	b.WriteStringVarint(a.SuggestedName)
	b.WriteS32(int32(a.SuggestedDurationMinutes))
	b.WriteStringVarint(a.SuggestedFoldersHint)
	b.WriteStringVarint(a.SuggestedFolderName)
	b.WriteF64(a.MinCpu)
	b.WriteF64(a.MinMemoryGb)
	b.WriteStringVarint(a.CurrentInitScript)
	b.WriteStringVarint(a.SuggestedInitScript)
	b.WriteBool(a.RestartWorkbench)
	b.WriteStringVarint(a.FolderHint)
	b.WriteStringVarint(a.SuggestedPath)
	b.WriteS32(int32(a.SuggestedExtendMinutes))
	b.WriteStringVarint(a.ExposePortName)
	b.WriteS32(int32(a.ExposePort))
	b.WriteBool(a.ExposePortTLS)
	b.WriteStringVarint(a.ExposePortPath)
	b.WriteUvarint(uint64(len(a.Questions)))
	for _, q := range a.Questions {
		b.WriteStringVarint(q.Header)
		b.WriteStringVarint(q.Question)
		b.WriteBool(q.Multiple)
		b.WriteBool(q.Custom)
		b.WriteUvarint(uint64(len(q.Options)))
		for _, opt := range q.Options {
			b.WriteStringVarint(opt.Label)
			b.WriteStringVarint(opt.Description)
		}
	}
}

func playgroundWireWriteInternetPermission(b *util.UBuffer, p playgroundInternetPermission) {
	b.WriteBool(p.Active)
	if !p.Active {
		return
	}
	b.WriteStringVarint(p.ThreadId)
	b.WriteStringVarint(p.URL)
	b.WriteStringVarint(p.Reason)
}

func playgroundWireWriteTask(b *util.UBuffer, t playgroundThreadTask) {
	b.WriteStringVarint(t.Id)
	b.WriteStringVarint(t.Kind)
	b.WriteStringVarint(t.Title)
	b.WriteStringVarint(t.Status)
	b.WriteStringVarint(t.Subtitle)
	b.WriteS64(t.StartedAt)
	b.WriteS64(t.FinishedAt)
	b.WriteS64(int64(t.ExitCode))
	b.WriteStringVarint(t.SubagentId)
	b.WriteBool(t.PendingApproval)
}

func playgroundWireWriteThreadDetail(b *util.UBuffer, d playgroundWireThreadDetail) {
	b.WriteStringVarint(d.Id)
	b.WriteStringVarint(d.Title)
	b.WriteU64(d.Revision)
	b.WriteS64(d.UpdatedAt)
	b.WriteStringVarint(d.WorkbenchId)
	b.WriteStringVarint(d.ModelId)
	b.WriteStringVarint(d.RunState)
	b.WriteBool(d.Loading)
	playgroundWireWriteUsage(b, d.SessionUsage)
	playgroundWireWriteUsage(b, d.LastQuery)
	b.WriteUvarint(uint64(len(d.Messages)))
	for _, m := range d.Messages {
		playgroundWireWriteMessage(b, m)
	}
	b.WriteUvarint(uint64(len(d.Compactions)))
	for _, c := range d.Compactions {
		playgroundWireWriteCompaction(b, c)
	}
	b.WriteBool(d.Compacting)
	b.WriteStringVarint(d.CompactionStatus)
	playgroundWireWriteWorkspaceStatus(b, d.Workspace)
	playgroundWireWriteApproval(b, d.PendingApproval)
	playgroundWireWriteInternetPermission(b, d.InternetPermission)
	b.WriteStringVarint(d.ParentThreadId)
	b.WriteStringVarint(d.SubagentMode)
	b.WriteStringVarint(d.SubagentStatus)
	b.WriteUvarint(uint64(len(d.Tasks)))
	for _, t := range d.Tasks {
		playgroundWireWriteTask(b, t)
	}
}

func playgroundWireEncodeHelloAck(ack playgroundWireHelloAck) []byte {
	return playgroundWireEncodeFrame(playgroundOpHelloAck, ack.CurrentSeq, 0, func(b *util.UBuffer) {
		b.WriteU64(ack.HubEpoch)
		var flags uint8
		if ack.Replayed {
			flags |= playgroundHelloAckFlagReplayed
		}
		if ack.Catalog != nil {
			flags |= playgroundHelloAckFlagHasCatalog
		}
		if ack.ActiveThread != nil {
			flags |= playgroundHelloAckFlagHasActiveThread
		}
		b.WriteU8(flags)
		if ack.Catalog != nil {
			playgroundWireWriteCatalog(b, *ack.Catalog)
		}
		b.WriteUvarint(uint64(len(ack.Workbenches)))
		for _, wb := range ack.Workbenches {
			playgroundWireWriteWorkbench(b, wb)
		}
		b.WriteUvarint(uint64(len(ack.ThreadSummaries)))
		for _, s := range ack.ThreadSummaries {
			playgroundWireWriteThreadSummary(b, s)
		}
		if ack.ActiveThread != nil {
			playgroundWireWriteThreadDetail(b, *ack.ActiveThread)
		}
		b.WriteUvarint(uint64(len(ack.LoadingThreadIds)))
		for _, id := range ack.LoadingThreadIds {
			b.WriteStringVarint(id)
		}
	})
}

func playgroundWireDecodeHello(payload []byte) (playgroundWireHello, error) {
	b := util.NewBufferBytes(payload)
	h := playgroundWireHello{
		Version:         b.ReadU16(),
		Token:           b.ReadStringVarintLimited(4096),
		HubEpoch:        b.ReadU64(),
		LastSeq:         b.ReadU32(),
		ActiveThreadId:  b.ReadStringVarintLimited(256),
		ActiveThreadRev: b.ReadU64(),
		CatalogHash:     b.ReadStringVarintLimited(128),
	}
	return h, b.Error
}

func playgroundWireDecodeThreadSend(payload []byte) (playgroundWireThreadSend, error) {
	b := util.NewBufferBytes(payload)
	req := playgroundWireThreadSend{
		ThreadId:        b.ReadStringVarintLimited(256),
		WorkbenchId:     b.ReadStringVarintLimited(256),
		ModelId:         b.ReadStringVarintLimited(256),
		ReasoningEffort: b.ReadStringVarintLimited(64),
		Prompt:          b.ReadStringVarintLimited(playgroundWireMaxPayload),
		ImageReference:  b.ReadStringVarintLimited(512),
		AudioReference:  b.ReadStringVarintLimited(512),
	}
	count := playgroundWireReadCount(b)
	if b.Error != nil {
		return playgroundWireThreadSend{}, b.Error
	}
	if count > 0 {
		req.Attachments = make([]playgroundChatAttachment, 0, count)
		for range count {
			req.Attachments = append(req.Attachments, playgroundChatAttachment{
				Kind:         b.ReadStringVarintLimited(64),
				AttachmentId: b.ReadStringVarintLimited(256),
				FileName:     b.ReadStringVarintLimited(1024),
				Url:          b.ReadStringVarintLimited(4096),
				Text:         b.ReadStringVarintLimited(playgroundWireMaxPayload),
			})
			if b.Error != nil {
				return playgroundWireThreadSend{}, b.Error
			}
		}
	}
	return req, b.Error
}

func playgroundWireDecodeApprovalRespond(payload []byte) (playgroundWireApprovalRespond, error) {
	b := util.NewBufferBytes(payload)
	req := playgroundWireApprovalRespond{
		ThreadId:   b.ReadStringVarintLimited(256),
		ToolCallId: b.ReadStringVarintLimited(256),
		Kind:       b.ReadStringVarintLimited(64),
		Decision: agentloop.AgentApprovalDecision{
			Approved:       b.ReadBool(),
			AlwaysAllow:    b.ReadBool(),
			WorkbenchId:    b.ReadStringVarintLimited(256),
			JobId:          b.ReadStringVarintLimited(256),
			ProviderId:     b.ReadStringVarintLimited(256),
			MountPath:      b.ReadStringVarintLimited(4096),
			FolderPath:     b.ReadStringVarintLimited(4096),
			InitScript:     b.ReadStringVarintLimited(playgroundWorkbenchMaxInitScript),
			InitScriptPath: b.ReadStringVarintLimited(4096),
			ExtendedByMins: int(b.ReadS32()),
			Error:          b.ReadStringVarintLimited(4096),
		},
	}
	answerCount := playgroundWireReadCount(b)
	if b.Error != nil {
		return playgroundWireApprovalRespond{}, b.Error
	}
	if answerCount > 0 {
		req.Decision.Answers = make([]agentloop.AgentQuestionAnswer, 0, answerCount)
		for range answerCount {
			question := b.ReadStringVarintLimited(4096)
			valCount := playgroundWireReadCount(b)
			if b.Error != nil {
				return playgroundWireApprovalRespond{}, b.Error
			}
			vals := make([]string, 0, valCount)
			for range valCount {
				vals = append(vals, b.ReadStringVarintLimited(8192))
				if b.Error != nil {
					return playgroundWireApprovalRespond{}, b.Error
				}
			}
			req.Decision.Answers = append(req.Decision.Answers, agentloop.AgentQuestionAnswer{
				Question: question,
				Answers:  vals,
			})
		}
	}
	return req, b.Error
}

func playgroundWireDecodeWorkspaceAttach(payload []byte) (playgroundWireWorkspaceAttach, error) {
	b := util.NewBufferBytes(payload)
	req := playgroundWireWorkspaceAttach{
		ThreadId:    b.ReadStringVarintLimited(256),
		JobId:       b.ReadStringVarintLimited(256),
		FolderPath:  b.ReadStringVarintLimited(4096),
		WorkbenchId: b.ReadStringVarintLimited(256),
		NewThread:   b.ReadBool(),
	}
	return req, b.Error
}

func playgroundWireDecodeWorkbenchSave(payload []byte) (playgroundWorkbenchSaveRequest, error) {
	b := util.NewBufferBytes(payload)
	req := playgroundWorkbenchSaveRequest{
		Id:                  b.ReadStringVarintLimited(256),
		ThreadId:            b.ReadStringVarintLimited(256),
		Name:                b.ReadStringVarintLimited(512),
		FolderPath:          b.ReadStringVarintLimited(4096),
		ProviderId:          b.ReadStringVarintLimited(256),
		AppName:             b.ReadStringVarintLimited(256),
		AppVersion:          b.ReadStringVarintLimited(256),
		MinCpu:              b.ReadF64(),
		MinMemoryGb:         b.ReadF64(),
		TimeAllocationHours: int(b.ReadS32()),
		InitScript:          b.ReadStringVarintLimited(playgroundWorkbenchMaxInitScript),
		InternetAccess:      b.ReadStringVarintLimited(32),
		AllowExposePorts:    b.ReadBool(),
	}
	return req, b.Error
}
