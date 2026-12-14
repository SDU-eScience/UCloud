package inference

import (
	"bufio"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"golang.org/x/sys/unix"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundChatsSubPath            = "Inference/Chats"
	playgroundWorkbenchesSubPath      = "Inference/Chats/Workbenches"
	playgroundThreadMaxJSONSize       = 8 * 1024 * 1024
	playgroundWorkbenchMaxJSONSize    = 1024 * 1024
	playgroundWorkbenchMaxInitScript  = 512 * 1024
	playgroundWorkbenchInitScriptName = "init.sh"
	playgroundWorkbenchDefaultAppName = "terminal-ubuntu"
	playgroundWorkbenchDefaultHours   = 1

	playgroundWorkbenchInternetEnabled  = "enabled"
	playgroundWorkbenchInternetDisabled = "disabled"

	playgroundRunStateIdle             = "idle"
	playgroundRunStateRunning          = "running"
	playgroundRunStateAwaitingApproval = "awaiting_approval"
	playgroundRunStateInterrupted      = "interrupted"

	playgroundApprovalWorkbench        = "workbench"
	playgroundApprovalInitScriptUpdate = "init_script_update"
	playgroundApprovalFolderMount      = "folder_mount"
	playgroundApprovalExtendTime       = "extend_time"
	playgroundApprovalInternet         = "internet"
	playgroundApprovalExposePort       = "expose_port"
	playgroundApprovalQuestion         = "question"
)

type playgroundWorkspaceRef struct {
	JobId      string `json:"jobId"`
	ProviderId string `json:"providerId,omitempty"`
	WorkDir    string `json:"workDir,omitempty"`
	FolderPath string `json:"folderPath,omitempty"`
}

type playgroundWorkspaceMount struct {
	Path      string `json:"path"`
	MountPath string `json:"mountPath"`
	ReadOnly  bool   `json:"readOnly,omitempty"`
}

type playgroundWorkspaceInterface struct {
	Name     string `json:"name"`
	Port     int    `json:"port"`
	TLS      bool   `json:"tls,omitempty"`
	Hostname string `json:"hostname,omitempty"`
}

type playgroundMachineOption struct {
	Name     string `json:"name"`
	Cpu      int    `json:"cpu"`
	MemoryGb int    `json:"memoryGb"`
}

type playgroundWorkbenchStatus struct {
	WorkbenchId    string `json:"workbenchId,omitempty"`
	Name           string `json:"name,omitempty"`
	JobId          string `json:"jobId,omitempty"`
	State          string `json:"state,omitempty"`
	Error          string `json:"error,omitempty"`
	InitScriptPath string `json:"initScriptPath,omitempty"`
	InitScript     string `json:"initScript,omitempty"`
	FailureLog     string `json:"failureLog,omitempty"`
	FailureLogFile string `json:"failureLogFile,omitempty"`
}

type playgroundWorkspaceContext struct {
	WorkbenchId             string                         `json:"workbenchId,omitempty"`
	WorkbenchName           string                         `json:"workbenchName,omitempty"`
	JobId                   string                         `json:"jobId"`
	JobName                 string                         `json:"jobName"`
	AppName                 string                         `json:"appName"`
	State                   string                         `json:"state"`
	Cpu                     float64                        `json:"cpu"`
	MemoryGb                float64                        `json:"memoryGb"`
	Gpu                     int                            `json:"gpu"`
	TimeRemainingSeconds    int64                          `json:"timeRemainingSeconds"`
	ExpiresAt               string                         `json:"expiresAt,omitempty"`
	WorkDir                 string                         `json:"workDir"`
	FolderPath              string                         `json:"folderPath,omitempty"`
	DynamicFolderMounts     bool                           `json:"dynamicFolderMounts"`
	Mounts                  []playgroundWorkspaceMount     `json:"mounts,omitempty"`
	Interfaces              []playgroundWorkspaceInterface `json:"interfaces,omitempty"`
	OtherActiveThreads      int                            `json:"otherActiveThreads,omitempty"`
	InitScriptPath          string                         `json:"initScriptPath,omitempty"`
	InitScriptPending       bool                           `json:"initScriptPending,omitempty"`
	InitScriptApplied       bool                           `json:"initScriptApplied,omitempty"`
	InitScript              string                         `json:"initScript,omitempty"`
	InternetAccess          string                         `json:"internetAccess,omitempty"`
	InternetAccessRequested bool                           `json:"internetAccessRequested,omitempty"`
	AllowExposePorts        bool                           `json:"allowExposePorts,omitempty"`
}

type playgroundQuestionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type playgroundQuestionItem struct {
	Header   string                     `json:"header"`
	Question string                     `json:"question"`
	Options  []playgroundQuestionOption `json:"options"`
	Multiple bool                       `json:"multiple,omitempty"`
	Custom   bool                       `json:"custom"`
}

type playgroundQuestionAnswer struct {
	Question string   `json:"question,omitempty"`
	Answers  []string `json:"answers"`
}

type playgroundPendingApproval struct {
	Active                   bool                     `json:"active"`
	Kind                     string                   `json:"kind"`
	ThreadId                 string                   `json:"threadId"`
	ToolCallId               string                   `json:"toolCallId,omitempty"`
	Title                    string                   `json:"title,omitempty"`
	Reason                   string                   `json:"reason,omitempty"`
	URL                      string                   `json:"url,omitempty"`
	WorkbenchId              string                   `json:"workbenchId,omitempty"`
	SuggestedName            string                   `json:"suggestedName,omitempty"`
	SuggestedDurationMinutes int                      `json:"suggestedDurationMinutes,omitempty"`
	SuggestedFoldersHint     string                   `json:"suggestedFoldersHint,omitempty"`
	SuggestedFolderName      string                   `json:"suggestedFolderName,omitempty"`
	MinCpu                   float64                  `json:"minCpu,omitempty"`
	MinMemoryGb              float64                  `json:"minMemoryGb,omitempty"`
	CurrentInitScript        string                   `json:"currentInitScript,omitempty"`
	SuggestedInitScript      string                   `json:"suggestedInitScript,omitempty"`
	RestartWorkbench         bool                     `json:"restartWorkbench,omitempty"`
	FolderHint               string                   `json:"folderHint,omitempty"`
	SuggestedPath            string                   `json:"suggestedPath,omitempty"`
	SuggestedExtendMinutes   int                      `json:"suggestedExtendMinutes,omitempty"`
	ExposePortName           string                   `json:"exposePortName,omitempty"`
	ExposePort               int                      `json:"exposePort,omitempty"`
	ExposePortTLS            bool                     `json:"exposePortTls,omitempty"`
	ExposePortPath           string                   `json:"exposePortPath,omitempty"`
	Questions                []playgroundQuestionItem `json:"questions,omitempty"`
}

type playgroundApprovalDecision struct {
	Approved       bool                       `json:"approved"`
	AlwaysAllow    bool                       `json:"alwaysAllow,omitempty"`
	WorkbenchId    string                     `json:"workbenchId,omitempty"`
	JobId          string                     `json:"jobId,omitempty"`
	ProviderId     string                     `json:"providerId,omitempty"`
	MountPath      string                     `json:"mountPath,omitempty"`
	FolderPath     string                     `json:"folderPath,omitempty"`
	InitScript     string                     `json:"initScript,omitempty"`
	InitScriptPath string                     `json:"initScriptPath,omitempty"`
	ExtendedByMins int                        `json:"extendedByMins,omitempty"`
	Answers        []playgroundQuestionAnswer `json:"answers,omitempty"`
	Error          string                     `json:"error,omitempty"`
}

type playgroundCompactionRecord struct {
	CutMessageIndex   int    `json:"cutMessageIndex"`
	Summary           string `json:"summary"`
	Trigger           string `json:"trigger,omitempty"`
	CreatedAt         string `json:"createdAt,omitempty"`
	TokensBefore      int64  `json:"tokensBefore,omitempty"`
	TokensAfter       int64  `json:"tokensAfter,omitempty"`
	UsedPrecompaction bool   `json:"usedPrecompaction,omitempty"`
}

type playgroundWorkbench struct {
	Id                      string  `json:"id"`
	Name                    string  `json:"name"`
	FolderPath              string  `json:"folderPath"`
	ProviderId              string  `json:"providerId,omitempty"`
	AppName                 string  `json:"appName,omitempty"`
	AppVersion              string  `json:"appVersion,omitempty"`
	MinCpu                  float64 `json:"minCpu,omitempty"`
	MinMemoryGb             float64 `json:"minMemoryGb,omitempty"`
	TimeAllocationHours     int     `json:"timeAllocationHours,omitempty"`
	InitScriptPath          string  `json:"initScriptPath,omitempty"`
	JobId                   string  `json:"jobId,omitempty"`
	InternetAccess          string  `json:"internetAccess,omitempty"`
	InternetAccessRequested bool    `json:"internetAccessRequested,omitempty"`
	AllowExposePorts        bool    `json:"allowExposePorts,omitempty"`
	CreatedAt               int64   `json:"createdAt"`
	UpdatedAt               int64   `json:"updatedAt"`
	StoragePath             string  `json:"-"`
}

type playgroundPersistedThread struct {
	Version         int                           `json:"version"`
	IndexMetadata   bool                          `json:"indexMetadata,omitempty"`
	Id              string                        `json:"id"`
	Title           string                        `json:"title"`
	CreatedAt       string                        `json:"createdAt"`
	UpdatedAt       string                        `json:"updatedAt"`
	Revision        int64                         `json:"revision,omitempty"`
	WorkbenchId     string                        `json:"workbenchId,omitempty"`
	Workspace       *playgroundWorkspaceRef       `json:"workspace,omitempty"`
	WorkspaceFolder string                        `json:"workspaceFolder,omitempty"`
	RunState        string                        `json:"runState,omitempty"`
	Messages        []playgroundPersistedMessage  `json:"messages"`
	Usage           InferencePlaygroundTokenUsage `json:"usage"`
	LastQuery       InferencePlaygroundTokenUsage `json:"lastQuery"`
	InternetAccess  string                        `json:"internetAccess,omitempty"`
	MachineOptions  []playgroundMachineOption     `json:"machineOptions,omitempty"`
	PendingApproval *playgroundPendingApproval    `json:"pendingApproval,omitempty"`
	Compactions     []playgroundCompactionRecord  `json:"compactions,omitempty"`
	ModelContext    json.RawMessage               `json:"modelContext,omitempty"`
	ParentThreadId  string                        `json:"parentThreadId,omitempty"`
	SubagentMode    string                        `json:"subagentMode,omitempty"`
	SubagentStatus  string                        `json:"subagentStatus,omitempty"`
	StartedAt       string                        `json:"startedAt,omitempty"`
	FinishedAt      string                        `json:"finishedAt,omitempty"`
}

type playgroundPersistedMessage struct {
	Role                string                       `json:"role"`
	Content             string                       `json:"content"`
	Synthetic           bool                         `json:"synthetic,omitempty"`
	Reasoning           string                       `json:"reasoning,omitempty"`
	Parts               []playgroundChatMessagePart  `json:"parts,omitempty"`
	GeneratedAt         string                       `json:"generatedAt,omitempty"`
	ModelName           string                       `json:"modelName,omitempty"`
	StartedAt           string                       `json:"startedAt,omitempty"`
	FirstTokenAt        string                       `json:"firstTokenAt,omitempty"`
	FinishedAt          string                       `json:"finishedAt,omitempty"`
	OutputTokens        int64                        `json:"outputTokens,omitempty"`
	GenerationMs        int64                        `json:"generationMs,omitempty"`
	PromptCache         *playgroundPromptCacheStatus `json:"promptCache,omitempty"`
	ImageReference      string                       `json:"imageReference,omitempty"`
	DirectImage         bool                         `json:"directImage,omitempty"`
	AudioReference      string                       `json:"audioReference,omitempty"`
	DirectTranscription bool                         `json:"directTranscription,omitempty"`
}

type playgroundPersistedWorkbench struct {
	Version                 int     `json:"version"`
	Id                      string  `json:"id"`
	Name                    string  `json:"name"`
	FolderPath              string  `json:"folderPath"`
	ProviderId              string  `json:"providerId,omitempty"`
	AppName                 string  `json:"appName,omitempty"`
	AppVersion              string  `json:"appVersion,omitempty"`
	MinCpu                  float64 `json:"minCpu,omitempty"`
	MinMemoryGb             float64 `json:"minMemoryGb,omitempty"`
	TimeAllocationHours     int     `json:"timeAllocationHours,omitempty"`
	InitScriptPath          string  `json:"initScriptPath,omitempty"`
	JobId                   string  `json:"jobId,omitempty"`
	InternetAccess          string  `json:"internetAccess,omitempty"`
	InternetAccessRequested bool    `json:"internetAccessRequested,omitempty"`
	AllowExposePorts        bool    `json:"allowExposePorts,omitempty"`
	CreatedAt               string  `json:"createdAt"`
	UpdatedAt               string  `json:"updatedAt"`
}

func playgroundSafeId(id string) bool {
	if id == "" || len(id) > 128 || id == "." || id == ".." {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func playgroundResolveAuthorizedUCloudPath(owner orcapi.ResourceOwner, ucloudPath string, readOnly bool) (string, *orcapi.Drive, bool) {
	ucloudPath = strings.TrimSpace(ucloudPath)
	if ucloudPath == "" {
		return "", nil, false
	}
	internalPath, ok, drive := filesystem.UCloudToInternal(ucloudPath)
	if !ok || drive == nil || !ctrl.DriveCanUse(owner, drive.Id, readOnly) {
		return "", nil, false
	}
	return internalPath, drive, true
}

func playgroundChatsRoot(basePath string) string {
	return filepath.Join(basePath, playgroundChatsSubPath)
}

func playgroundWorkbenchesRoot(basePath string) string {
	return filepath.Join(basePath, playgroundWorkbenchesSubPath)
}

func playgroundWorkbenchNormalizeInternetAccess(value string) string {
	if strings.EqualFold(strings.TrimSpace(value), playgroundWorkbenchInternetEnabled) {
		return playgroundWorkbenchInternetEnabled
	}
	return playgroundWorkbenchInternetDisabled
}

func playgroundMemberDriveWritable(owner string, project util.Option[string]) (string, *orcapi.Drive, *util.HttpError) {
	basePath, drive, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return "", nil, err
	}
	if drive != nil && ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return "", nil, util.HttpErr(http.StatusPaymentRequired, "Storage drive is locked")
	}
	return basePath, drive, nil
}

func playgroundWriteJSONAtomic(path string, value any, maxBytes int) *util.HttpError {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return util.ServerHttpError("Could not encode record")
	}
	data = append(data, '\n')
	if maxBytes > 0 && len(data) > maxBytes {
		return util.UserHttpError("Record exceeds maximum file size")
	}
	return filesystem.WriteFileAtomic(path, data, 0o660)
}

func playgroundSortedChildren(dir string, descending bool) []string {
	names, _ := playgroundSortedChildrenComplete(dir, descending)
	return names
}

func playgroundSortedChildrenComplete(dir string, descending bool) ([]string, bool) {
	names, err := filesystem.ListDirNames(dir)
	if err != nil {
		return nil, false
	}
	names = slices.DeleteFunc(names, func(name string) bool {
		return name == "." || name == ".."
	})
	sort.Strings(names)
	if descending {
		slices.Reverse(names)
	}
	return names, true
}

func playgroundIsDir(path string) bool {
	info, err := filesystem.Stat(path)
	return err == nil && info.IsDir()
}

func playgroundIsDirComplete(path string) (bool, bool) {
	info, err := filesystem.Stat(path)
	if err != nil {
		return false, false
	}
	return info.IsDir(), true
}

func playgroundIsDigits(value string, expectedLen int) bool {
	if len(value) != expectedLen {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < '0' || value[i] > '9' {
			return false
		}
	}
	return true
}

func playgroundFormatTime(value int64) string {
	if value <= 0 {
		return ""
	}
	return time.UnixMilli(value).UTC().Format("2006-01-02T15:04:05.000Z")
}

func playgroundParseTime(value string) (int64, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return 0, false
	}
	return parsed.UnixMilli(), true
}

func playgroundThreadPath(root string, createdAt int64, threadId string) string {
	if createdAt <= 0 {
		createdAt = time.Now().UnixMilli()
	}
	utc := time.UnixMilli(createdAt).UTC()
	return filepath.Join(
		root,
		utc.Format("2006"),
		utc.Format("01"),
		utc.Format("02"),
		utc.Format("20060102T150405.000Z")+"-"+threadId+".json",
	)
}

func playgroundSubagentsDir(root string, parent playgroundChatThread) string {
	if parent.StoragePath != "" {
		return filepath.Join(filepath.Dir(parent.StoragePath), parent.Id, "subagents")
	}
	createdAt := parent.CreatedAt
	if createdAt <= 0 {
		createdAt = time.Now().UnixMilli()
	}
	utc := time.UnixMilli(createdAt).UTC()
	return filepath.Join(root, utc.Format("2006"), utc.Format("01"), utc.Format("02"), parent.Id, "subagents")
}

func playgroundSubagentPath(root string, parent playgroundChatThread, subId string) string {
	return filepath.Join(playgroundSubagentsDir(root, parent), subId+".json")
}

func playgroundThreadPaths(root string, limit int) ([]string, bool) {
	var paths []string
	complete := true
	years, ok := playgroundSortedChildrenComplete(root, true)
	if !ok {
		return nil, false
	}
	for _, year := range years {
		if !playgroundIsDigits(year, 4) {
			continue
		}
		yearPath := filepath.Join(root, year)
		isDir, ok := playgroundIsDirComplete(yearPath)
		if !ok {
			complete = false
			continue
		}
		if !isDir {
			continue
		}
		months, ok := playgroundSortedChildrenComplete(yearPath, true)
		if !ok {
			complete = false
			continue
		}
		for _, month := range months {
			if !playgroundIsDigits(month, 2) {
				continue
			}
			monthPath := filepath.Join(yearPath, month)
			isDir, ok := playgroundIsDirComplete(monthPath)
			if !ok {
				complete = false
				continue
			}
			if !isDir {
				continue
			}
			days, ok := playgroundSortedChildrenComplete(monthPath, true)
			if !ok {
				complete = false
				continue
			}
			for _, day := range days {
				if !playgroundIsDigits(day, 2) {
					continue
				}
				dayPath := filepath.Join(monthPath, day)
				isDir, ok := playgroundIsDirComplete(dayPath)
				if !ok {
					complete = false
					continue
				}
				if !isDir {
					continue
				}
				files, ok := playgroundSortedChildrenComplete(dayPath, true)
				if !ok {
					complete = false
					continue
				}
				for _, file := range files {
					if !strings.HasSuffix(file, ".json") || strings.HasPrefix(file, ".") {
						continue
					}
					paths = append(paths, filepath.Join(dayPath, file))
					if limit > 0 && len(paths) >= limit {
						return paths, false
					}
				}
			}
		}
	}
	return paths, complete
}

func playgroundThreadRead(path string) (playgroundChatThread, bool) {
	data, err := filesystem.ReadFile(path, playgroundThreadMaxJSONSize)
	if err != nil {
		return playgroundChatThread{}, false
	}
	var persisted playgroundPersistedThread
	if jsonErr := json.Unmarshal(data, &persisted); jsonErr != nil {
		return playgroundChatThread{}, false
	}
	thread, ok := playgroundThreadFromPersisted(persisted)
	if !ok {
		return playgroundChatThread{}, false
	}
	thread.StoragePath = path
	return thread, true
}

func playgroundThreadReadMetadata(path string) (playgroundChatThread, os.FileInfo, bool) {
	file, ok := filesystem.OpenFile(path, unix.O_RDONLY|unix.O_NONBLOCK, 0)
	if !ok {
		return playgroundChatThread{}, nil, false
	}
	defer util.SilentClose(file)
	info, statErr := file.Stat()
	if statErr != nil {
		return playgroundChatThread{}, nil, false
	}
	if !info.Mode().IsRegular() || info.Size() > playgroundThreadMaxJSONSize {
		return playgroundChatThread{}, info, false
	}

	decoder := json.NewDecoder(bufio.NewReader(file))
	token, err := decoder.Token()
	if err != nil || token != json.Delim('{') {
		return playgroundChatThread{}, info, false
	}

	var persisted playgroundPersistedThread
	hasMessages := false
	for decoder.More() {
		keyToken, tokenErr := decoder.Token()
		if tokenErr != nil {
			return playgroundChatThread{}, info, false
		}
		key, isString := keyToken.(string)
		if !isString {
			return playgroundChatThread{}, info, false
		}
		if key == "messages" {
			valueToken, valueErr := decoder.Token()
			if valueErr != nil || valueToken != json.Delim('[') {
				return playgroundChatThread{}, info, false
			}
			hasMessages = decoder.More()
			break
		}

		var decodeErr error
		switch key {
		case "version":
			decodeErr = decoder.Decode(&persisted.Version)
		case "indexMetadata":
			decodeErr = decoder.Decode(&persisted.IndexMetadata)
		case "id":
			decodeErr = decoder.Decode(&persisted.Id)
		case "title":
			decodeErr = decoder.Decode(&persisted.Title)
		case "createdAt":
			decodeErr = decoder.Decode(&persisted.CreatedAt)
		case "updatedAt":
			decodeErr = decoder.Decode(&persisted.UpdatedAt)
		case "revision":
			decodeErr = decoder.Decode(&persisted.Revision)
		case "workbenchId":
			decodeErr = decoder.Decode(&persisted.WorkbenchId)
		case "workspace":
			decodeErr = decoder.Decode(&persisted.Workspace)
		case "workspaceFolder":
			decodeErr = decoder.Decode(&persisted.WorkspaceFolder)
		case "runState":
			decodeErr = decoder.Decode(&persisted.RunState)
		default:
			var discard json.RawMessage
			decodeErr = decoder.Decode(&discard)
		}
		if decodeErr != nil {
			return playgroundChatThread{}, info, false
		}
	}

	if !persisted.IndexMetadata || !hasMessages {
		return playgroundChatThread{}, info, false
	}
	thread, valid := playgroundThreadFromPersisted(persisted)
	if !valid {
		return playgroundChatThread{}, info, false
	}
	thread.StoragePath = path
	return thread, info, true
}

func playgroundThreadApplyIndexMetadata(thread *playgroundChatThread, entry playgroundThreadIndexEntry, path string) {
	thread.Title = entry.Title
	thread.CreatedAt = entry.CreatedAt
	thread.UpdatedAt = entry.UpdatedAt
	thread.Revision = entry.Revision
	thread.RunState = entry.RunState
	thread.WorkbenchId = entry.WorkbenchId
	thread.WorkspaceFolder = entry.WorkspaceFolder
	thread.WorkspaceJobId = entry.WorkspaceJobId
	thread.Workspace = nil
	if entry.WorkspaceJobId != "" || entry.WorkspaceProviderId != "" || entry.WorkspaceWorkDir != "" || entry.WorkspaceFolderPath != "" {
		thread.Workspace = &playgroundWorkspaceRef{
			JobId:      entry.WorkspaceJobId,
			ProviderId: entry.WorkspaceProviderId,
			WorkDir:    entry.WorkspaceWorkDir,
			FolderPath: entry.WorkspaceFolderPath,
		}
	}
	thread.StoragePath = path
}

func playgroundThreadPersisted(thread playgroundChatThread) playgroundPersistedThread {
	messages := make([]playgroundPersistedMessage, 0, len(thread.Messages))
	for _, msg := range thread.Messages {
		parts := slices.Clone(msg.Parts)
		for i := range parts {
			if parts[i].Kind == "image" && parts[i].ImagePath != "" {
				parts[i].Url = ""
			}
			if parts[i].FilePath != "" {
				parts[i].Url = ""
				parts[i].TranscriptUrl = ""
			}
		}
		messages = append(messages, playgroundPersistedMessage{
			Role:                msg.Role,
			Content:             msg.Content,
			Synthetic:           msg.Synthetic,
			Reasoning:           msg.Reasoning,
			Parts:               parts,
			GeneratedAt:         playgroundFormatTime(msg.GeneratedAt),
			ModelName:           msg.ModelName,
			StartedAt:           playgroundFormatTime(msg.StartedAt),
			FirstTokenAt:        playgroundFormatTime(msg.FirstTokenAt),
			FinishedAt:          playgroundFormatTime(msg.FinishedAt),
			OutputTokens:        msg.OutputTokens,
			GenerationMs:        msg.GenerationMs,
			PromptCache:         msg.PromptCache,
			ImageReference:      msg.ImageReference,
			DirectImage:         msg.DirectImage,
			AudioReference:      msg.AudioReference,
			DirectTranscription: msg.DirectTranscription,
		})
	}
	var pendingPtr *playgroundPendingApproval
	if thread.PendingApproval.Active {
		p := thread.PendingApproval
		pendingPtr = &p
	}
	return playgroundPersistedThread{
		Version:         1,
		IndexMetadata:   true,
		Id:              thread.Id,
		Title:           thread.Title,
		CreatedAt:       playgroundFormatTime(thread.CreatedAt),
		UpdatedAt:       playgroundFormatTime(thread.UpdatedAt),
		Revision:        thread.Revision,
		Usage:           thread.Usage,
		LastQuery:       thread.LastQuery,
		Messages:        messages,
		InternetAccess:  thread.InternetAccess,
		Workspace:       thread.Workspace,
		WorkspaceFolder: thread.WorkspaceFolder,
		WorkbenchId:     thread.WorkbenchId,
		MachineOptions:  thread.MachineOptions,
		RunState:        thread.RunState,
		PendingApproval: pendingPtr,
		Compactions:     thread.Compactions,
		ModelContext:    playgroundEncodeModelContext(thread.ModelContext),
		ParentThreadId:  thread.ParentThreadId,
		SubagentMode:    thread.SubagentMode,
		SubagentStatus:  thread.SubagentStatus,
		StartedAt:       playgroundFormatTime(thread.StartedAt),
		FinishedAt:      playgroundFormatTime(thread.FinishedAt),
	}
}

func playgroundThreadFromPersisted(persisted playgroundPersistedThread) (playgroundChatThread, bool) {
	id := strings.TrimSpace(persisted.Id)
	if persisted.Version != 1 || !playgroundSafeId(id) {
		return playgroundChatThread{}, false
	}
	createdAt, ok := playgroundParseTime(persisted.CreatedAt)
	if !ok {
		return playgroundChatThread{}, false
	}
	updatedAt, ok := playgroundParseTime(persisted.UpdatedAt)
	if !ok {
		return playgroundChatThread{}, false
	}
	if persisted.ParentThreadId != "" && !playgroundSafeId(persisted.ParentThreadId) {
		return playgroundChatThread{}, false
	}

	messages := make([]playgroundChatMessage, 0, len(persisted.Messages))
	for _, msg := range persisted.Messages {
		generatedAt, _ := playgroundParseTime(msg.GeneratedAt)
		startedAt, _ := playgroundParseTime(msg.StartedAt)
		firstTokenAt, _ := playgroundParseTime(msg.FirstTokenAt)
		finishedAt, _ := playgroundParseTime(msg.FinishedAt)
		parts := msg.Parts
		if len(parts) == 0 {
			parts = playgroundChatMessageParts(msg.Content, msg.Reasoning)
		}
		messages = append(messages, playgroundChatMessage{
			Role:                msg.Role,
			Content:             msg.Content,
			Synthetic:           msg.Synthetic,
			Reasoning:           msg.Reasoning,
			Parts:               parts,
			GeneratedAt:         generatedAt,
			ModelName:           msg.ModelName,
			StartedAt:           startedAt,
			FirstTokenAt:        firstTokenAt,
			FinishedAt:          finishedAt,
			OutputTokens:        msg.OutputTokens,
			GenerationMs:        msg.GenerationMs,
			PromptCache:         msg.PromptCache,
			ImageReference:      msg.ImageReference,
			DirectImage:         msg.DirectImage,
			AudioReference:      msg.AudioReference,
			DirectTranscription: msg.DirectTranscription,
		})
	}

	title := strings.TrimSpace(persisted.Title)
	if title == "" {
		title = "New thread"
	}
	lastQuery := persisted.LastQuery
	if playgroundTokenUsageIsZero(lastQuery) {
		lastQuery = playgroundPersistedLastQueryFallback(persisted.Usage, messages)
	}
	startedAt, _ := playgroundParseTime(persisted.StartedAt)
	finishedAt, _ := playgroundParseTime(persisted.FinishedAt)
	var pending playgroundPendingApproval
	if persisted.PendingApproval != nil && persisted.PendingApproval.Active {
		pending = *persisted.PendingApproval
	}
	modelContext := playgroundDecodeModelContext(persisted.ModelContext)
	if modelContext != nil && (modelContext.MessageCount > len(messages) || modelContext.CompactionCount != len(persisted.Compactions)) {
		modelContext = nil
	}
	return playgroundChatThread{
		Id:              id,
		Title:           title,
		CreatedAt:       createdAt,
		UpdatedAt:       updatedAt,
		Revision:        persisted.Revision,
		Usage:           persisted.Usage,
		LastQuery:       lastQuery,
		Messages:        messages,
		InternetAccess:  persisted.InternetAccess,
		Workspace:       persisted.Workspace,
		WorkspaceFolder: persisted.WorkspaceFolder,
		WorkbenchId:     persisted.WorkbenchId,
		MachineOptions:  persisted.MachineOptions,
		RunState:        persisted.RunState,
		PendingApproval: pending,
		Compactions:     persisted.Compactions,
		ModelContext:    modelContext,
		ParentThreadId:  persisted.ParentThreadId,
		SubagentMode:    persisted.SubagentMode,
		SubagentStatus:  persisted.SubagentStatus,
		StartedAt:       startedAt,
		FinishedAt:      finishedAt,
	}, true
}

func playgroundWriteThreadJSON(path string, thread playgroundChatThread) *util.HttpError {
	record := playgroundThreadPersisted(thread)
	if len(record.ModelContext) == 0 {
		return playgroundWriteJSONAtomic(path, record, playgroundThreadMaxJSONSize)
	}
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return util.ServerHttpError("Could not encode record")
	}
	if len(data)+1 > playgroundThreadMaxJSONSize {
		record.ModelContext = nil
		return playgroundWriteJSONAtomic(path, record, playgroundThreadMaxJSONSize)
	}
	return filesystem.WriteFileAtomic(path, append(data, '\n'), 0o660)
}

func playgroundPersistedLastQueryFallback(usage InferencePlaygroundTokenUsage, messages []playgroundChatMessage) InferencePlaygroundTokenUsage {
	if playgroundTokenUsageIsZero(usage) {
		return InferencePlaygroundTokenUsage{}
	}
	var output int64
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "assistant" && messages[i].OutputTokens > 0 {
			output = messages[i].OutputTokens
			break
		}
	}
	if output == 0 {
		output = usage.Output
	}
	if usage.Output > 0 && output > usage.Output {
		output = usage.Output
	}
	if output <= 0 {
		return InferencePlaygroundTokenUsage{}
	}
	return InferencePlaygroundTokenUsage{Output: output, Reported: 1}
}

func InferencePlaygroundThreadSummaries(owner string, project util.Option[string], workbenchId util.Option[string], itemsPerPage int, next string) ([]orcapi.InferencePlaygroundThread, util.Option[string], int) {
	store, err := playgroundThreadIndexStoreFor(owner, project)
	if err != nil {
		return nil, util.OptNone[string](), 0
	}
	var filter *string
	if workbenchId.Present {
		value := workbenchId.Value
		filter = &value
	}
	entries, nextOut, total := store.Page(owner, project, filter, next, itemsPerPage)
	result := make([]orcapi.InferencePlaygroundThread, 0, len(entries))
	for _, entry := range entries {
		runState := entry.RunState
		if runState == playgroundRunStateRunning || runState == playgroundRunStateAwaitingApproval {
			runState = playgroundRunStateInterrupted
		}
		result = append(result, orcapi.InferencePlaygroundThread{
			Id:             entry.Id,
			Title:          entry.Title,
			UpdatedAt:      entry.UpdatedAt,
			RunState:       runState,
			WorkspaceJobId: entry.WorkspaceJobId,
		})
	}
	return result, util.OptStringIfNotEmpty(nextOut), total
}

func inferencePlaygroundThreadLoadById(owner string, project util.Option[string], threadId string) (playgroundChatThread, bool) {
	if !playgroundSafeId(threadId) {
		return playgroundChatThread{}, false
	}
	store, err := playgroundThreadIndexStoreFor(owner, project)
	if err != nil {
		return playgroundChatThread{}, false
	}
	entry, ok := store.Lookup(owner, project, threadId)
	if !ok {
		return playgroundChatThread{}, false
	}
	path, pathOk := playgroundThreadIndexResolvePath(store.root, entry.StoragePath, entry.Id)
	if !pathOk {
		return playgroundChatThread{}, false
	}
	info, statErr := filesystem.Stat(path)
	if statErr != nil {
		return playgroundChatThread{}, false
	}
	thread, readOk := playgroundThreadRead(path)
	if !readOk || thread.Id != entry.Id {
		return playgroundChatThread{}, false
	}
	playgroundThreadApplyIndexMetadata(&thread, entry, path)
	if info.Size() != entry.FileSize || info.ModTime().UnixNano() != entry.FileModTime {
		store.RepairFileInfo(owner, project, entry.Id, info.Size(), info.ModTime().UnixNano())
	}
	return thread, true
}

func inferencePlaygroundThreadsFlush(owner string, project util.Option[string], threads []playgroundChatThread, deletedPaths []string) (map[string]string, []string, *util.HttpError) {
	basePath, _, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return nil, nil, err
	}
	root := playgroundChatsRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return nil, nil, createErr
	}

	writtenPaths := map[string]string{}
	var firstErr *util.HttpError
	for _, thread := range threads {
		if !thread.Dirty || len(thread.Messages) == 0 || !playgroundSafeId(thread.Id) {
			continue
		}
		targetPath := thread.StoragePath
		if targetPath == "" {
			targetPath = playgroundThreadPath(root, thread.CreatedAt, thread.Id)
		}
		validatedPath, valid := playgroundThreadPathWithinRoot(root, targetPath, thread.Id)
		if !valid {
			if firstErr == nil {
				firstErr = util.ServerHttpError("Invalid thread storage path")
			}
			continue
		}
		if writeErr := playgroundWriteThreadJSON(validatedPath, thread); writeErr != nil {
			if firstErr == nil {
				firstErr = writeErr
			}
			continue
		}
		writtenPaths[thread.Id] = validatedPath
	}

	var deleted []string
	for _, delPath := range deletedPaths {
		if validatedPath, valid := playgroundPathWithinRoot(root, delPath); valid {
			if deleteErr := filesystem.DoDeleteFile(validatedPath); deleteErr != nil {
				if firstErr == nil {
					firstErr = deleteErr
				}
				continue
			}
			deleted = append(deleted, validatedPath)
		}
	}
	return writtenPaths, deleted, firstErr
}

func inferencePlaygroundThreadWriteSingle(owner string, project util.Option[string], thread playgroundChatThread) (string, *util.HttpError) {
	if !playgroundSafeId(thread.Id) {
		return "", util.UserHttpError("Invalid thread ID")
	}
	basePath, _, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return "", err
	}
	root := playgroundChatsRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return "", createErr
	}
	targetPath := thread.StoragePath
	if targetPath == "" {
		if thread.ParentThreadId != "" {
			if parent, ok := inferencePlaygroundThreadLoadById(owner, project, thread.ParentThreadId); ok {
				targetPath = playgroundSubagentPath(root, parent, thread.Id)
			}
		}
		if targetPath == "" {
			targetPath = playgroundThreadPath(root, thread.CreatedAt, thread.Id)
		}
	}
	validatedPath, valid := playgroundPathWithinRoot(root, targetPath)
	if !valid {
		return "", util.UserHttpError("Invalid thread storage path")
	}
	if writeErr := playgroundWriteThreadJSON(validatedPath, thread); writeErr != nil {
		return "", writeErr
	}
	return validatedPath, nil
}

func inferencePlaygroundSubagentsLoad(owner string, project util.Option[string], parent playgroundChatThread) []playgroundChatThread {
	if !playgroundSafeId(parent.Id) {
		return nil
	}
	basePath, _, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return nil
	}
	dir := playgroundSubagentsDir(playgroundChatsRoot(basePath), parent)
	if !playgroundIsDir(dir) {
		return nil
	}
	var subs []playgroundChatThread
	for _, file := range playgroundSortedChildren(dir, false) {
		if !strings.HasSuffix(file, ".json") || strings.HasPrefix(file, ".") {
			continue
		}
		fullPath := filepath.Join(dir, file)
		if playgroundIsDir(fullPath) {
			continue
		}
		sub, ok := playgroundThreadRead(fullPath)
		if !ok {
			continue
		}
		if sub.ParentThreadId == "" {
			sub.ParentThreadId = parent.Id
		}
		subs = append(subs, sub)
	}
	sort.SliceStable(subs, func(i, j int) bool {
		return subs[i].CreatedAt < subs[j].CreatedAt
	})
	return subs
}

func inferencePlaygroundSubagentWriteSingle(owner string, project util.Option[string], parent playgroundChatThread, sub playgroundChatThread) (string, *util.HttpError) {
	if !playgroundSafeId(parent.Id) || !playgroundSafeId(sub.Id) {
		return "", util.UserHttpError("Invalid subagent ID")
	}
	basePath, _, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return "", err
	}
	dir := playgroundSubagentsDir(playgroundChatsRoot(basePath), parent)
	if createErr := filesystem.DoCreateFolder(dir); createErr != nil {
		return "", createErr
	}
	targetPath := sub.StoragePath
	if targetPath == "" {
		targetPath = filepath.Join(dir, sub.Id+".json")
	}
	validatedPath, valid := playgroundPathWithinRoot(playgroundChatsRoot(basePath), targetPath)
	if !valid {
		return "", util.UserHttpError("Invalid subagent storage path")
	}
	if writeErr := playgroundWriteThreadJSON(validatedPath, sub); writeErr != nil {
		return "", writeErr
	}
	return validatedPath, nil
}

func playgroundWorkbenchPersisted(wb playgroundWorkbench) playgroundPersistedWorkbench {
	return playgroundPersistedWorkbench{
		Version:                 1,
		Id:                      wb.Id,
		Name:                    wb.Name,
		FolderPath:              wb.FolderPath,
		ProviderId:              wb.ProviderId,
		AppName:                 wb.AppName,
		AppVersion:              wb.AppVersion,
		MinCpu:                  wb.MinCpu,
		MinMemoryGb:             wb.MinMemoryGb,
		TimeAllocationHours:     wb.TimeAllocationHours,
		InitScriptPath:          wb.InitScriptPath,
		JobId:                   wb.JobId,
		InternetAccess:          playgroundWorkbenchNormalizeInternetAccess(wb.InternetAccess),
		InternetAccessRequested: wb.InternetAccessRequested,
		AllowExposePorts:        wb.AllowExposePorts,
		CreatedAt:               playgroundFormatTime(wb.CreatedAt),
		UpdatedAt:               playgroundFormatTime(wb.UpdatedAt),
	}
}

func playgroundWorkbenchFromPersisted(persisted playgroundPersistedWorkbench) (playgroundWorkbench, bool) {
	id := strings.TrimSpace(persisted.Id)
	if persisted.Version != 1 || !playgroundSafeId(id) {
		return playgroundWorkbench{}, false
	}
	createdAt, ok := playgroundParseTime(persisted.CreatedAt)
	if !ok {
		return playgroundWorkbench{}, false
	}
	updatedAt, ok := playgroundParseTime(persisted.UpdatedAt)
	if !ok {
		return playgroundWorkbench{}, false
	}
	name := strings.TrimSpace(persisted.Name)
	if name == "" {
		name = "Workbench"
	}
	appName := strings.TrimSpace(persisted.AppName)
	if appName == "" {
		appName = playgroundWorkbenchDefaultAppName
	}
	hours := persisted.TimeAllocationHours
	if hours <= 0 {
		hours = playgroundWorkbenchDefaultHours
	}
	return playgroundWorkbench{
		Id:                      id,
		Name:                    name,
		FolderPath:              strings.TrimSpace(persisted.FolderPath),
		ProviderId:              strings.TrimSpace(persisted.ProviderId),
		AppName:                 appName,
		AppVersion:              strings.TrimSpace(persisted.AppVersion),
		MinCpu:                  persisted.MinCpu,
		MinMemoryGb:             persisted.MinMemoryGb,
		TimeAllocationHours:     hours,
		InitScriptPath:          strings.TrimSpace(persisted.InitScriptPath),
		JobId:                   strings.TrimSpace(persisted.JobId),
		InternetAccess:          playgroundWorkbenchNormalizeInternetAccess(persisted.InternetAccess),
		InternetAccessRequested: persisted.InternetAccessRequested,
		AllowExposePorts:        persisted.AllowExposePorts,
		CreatedAt:               createdAt,
		UpdatedAt:               updatedAt,
	}, true
}

func playgroundWorkbenchRead(path string) (playgroundWorkbench, bool) {
	data, err := filesystem.ReadFile(path, playgroundWorkbenchMaxJSONSize)
	if err != nil {
		return playgroundWorkbench{}, false
	}
	var persisted playgroundPersistedWorkbench
	if jsonErr := json.Unmarshal(data, &persisted); jsonErr != nil {
		return playgroundWorkbench{}, false
	}
	wb, ok := playgroundWorkbenchFromPersisted(persisted)
	if !ok {
		return playgroundWorkbench{}, false
	}
	wb.StoragePath = path
	return wb, true
}

func inferencePlaygroundWorkbenchesLoad(owner string, project util.Option[string]) []playgroundWorkbench {
	basePath, _, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return nil
	}
	root := playgroundWorkbenchesRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return nil
	}
	byId := map[string]playgroundWorkbench{}
	for _, file := range playgroundSortedChildren(root, false) {
		if !strings.HasSuffix(file, ".json") || strings.HasPrefix(file, ".") {
			continue
		}
		p := filepath.Join(root, file)
		if playgroundIsDir(p) {
			continue
		}
		wb, ok := playgroundWorkbenchRead(p)
		if !ok {
			continue
		}
		if current, seen := byId[wb.Id]; seen && current.UpdatedAt >= wb.UpdatedAt {
			continue
		}
		byId[wb.Id] = wb
	}
	result := make([]playgroundWorkbench, 0, len(byId))
	for _, wb := range byId {
		result = append(result, wb)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].UpdatedAt == result[j].UpdatedAt {
			return result[i].Name < result[j].Name
		}
		return result[i].UpdatedAt > result[j].UpdatedAt
	})
	return result
}

func inferencePlaygroundWorkbenchWrite(owner string, project util.Option[string], wb playgroundWorkbench) (string, *util.HttpError) {
	if !playgroundSafeId(wb.Id) {
		return "", util.UserHttpError("Invalid workbench ID")
	}
	basePath, _, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return "", err
	}
	root := playgroundWorkbenchesRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return "", createErr
	}
	targetPath := wb.StoragePath
	if targetPath == "" {
		targetPath = filepath.Join(root, wb.Id+".json")
	}
	validatedPath, valid := playgroundPathWithinRoot(root, targetPath)
	if !valid {
		return "", util.UserHttpError("Invalid workbench storage path")
	}
	if writeErr := playgroundWriteJSONAtomic(validatedPath, playgroundWorkbenchPersisted(wb), playgroundWorkbenchMaxJSONSize); writeErr != nil {
		return "", writeErr
	}
	return validatedPath, nil
}

func inferencePlaygroundWorkbenchWriteInitScript(owner string, project util.Option[string], workbenchId string, content string) (string, *util.HttpError) {
	if !playgroundSafeId(workbenchId) {
		return "", util.UserHttpError("Invalid workbench ID")
	}
	basePath, drive, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return "", err
	}
	if drive == nil {
		return "", util.UserHttpError("Member storage drive is unavailable")
	}
	dirPath := filepath.Join(playgroundWorkbenchesRoot(basePath), workbenchId)
	filePath := filepath.Join(dirPath, playgroundWorkbenchInitScriptName)
	if strings.TrimSpace(content) == "" {
		_ = filesystem.DoDeleteFile(filePath)
		return "", nil
	}
	if len(content) > playgroundWorkbenchMaxInitScript {
		return "", util.UserHttpError("Initialization script exceeds 512 KiB limit")
	}
	if createErr := filesystem.DoCreateFolder(dirPath); createErr != nil {
		return "", createErr
	}
	if writeErr := filesystem.WriteFileAtomic(filePath, []byte(content), 0o660); writeErr != nil {
		return "", writeErr
	}
	ucloudPath, ok := filesystem.InternalToUCloudWithDrive(drive, filePath)
	if !ok {
		return "", util.ServerHttpError("Could not resolve initialization script path")
	}
	return ucloudPath, nil
}

func inferencePlaygroundWorkbenchReadInitScriptFor(owner orcapi.ResourceOwner, wb playgroundWorkbench) string {
	if strings.TrimSpace(wb.InitScriptPath) != "" {
		if internalPath, _, ok := playgroundResolveAuthorizedUCloudPath(owner, wb.InitScriptPath, true); ok {
			if data, err := filesystem.ReadFile(internalPath, playgroundWorkbenchMaxInitScript); err == nil {
				return string(data)
			}
		}
	}
	if !playgroundSafeId(wb.Id) {
		return ""
	}
	basePath, _, err := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project)
	if err != nil {
		return ""
	}
	filePath := filepath.Join(playgroundWorkbenchesRoot(basePath), wb.Id, playgroundWorkbenchInitScriptName)
	data, readErr := filesystem.ReadFile(filePath, playgroundWorkbenchMaxInitScript)
	if readErr != nil {
		return ""
	}
	return string(data)
}

func inferencePlaygroundWorkbenchDeleteStorage(owner string, project util.Option[string], wb playgroundWorkbench) *util.HttpError {
	if !playgroundSafeId(wb.Id) {
		return util.UserHttpError("Invalid workbench ID")
	}
	basePath, _, err := playgroundMemberDriveWritable(owner, project)
	if err != nil {
		return err
	}
	root := playgroundWorkbenchesRoot(basePath)
	_ = filesystem.DoDeleteFile(filepath.Join(root, wb.Id))
	targetPath := wb.StoragePath
	if targetPath == "" {
		targetPath = filepath.Join(root, wb.Id+".json")
	}
	if validatedPath, valid := playgroundPathWithinRoot(root, targetPath); valid {
		_ = filesystem.DoDeleteFile(validatedPath)
	}
	return nil
}
