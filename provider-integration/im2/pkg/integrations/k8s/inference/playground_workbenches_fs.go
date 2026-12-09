package inference

import (
	"encoding/json"
	"path/filepath"
	"sort"
	"strings"
	"time"

	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	playgroundWorkbenchesSubPath       = "Inference/Chats/Workbenches"
	playgroundWorkbenchMaxJSONSize     = 1024 * 1024
	playgroundWorkbenchMaxInitScript   = 512 * 1024
	playgroundWorkbenchInitScriptName  = "init.sh"
	playgroundWorkbenchDefaultAppName  = "terminal-ubuntu"
	playgroundWorkbenchDefaultHours    = 1
	playgroundWorkbenchDefaultProvider = ""

	playgroundWorkbenchInternetEnabled  = "enabled"
	playgroundWorkbenchInternetDisabled = "disabled"
)

func playgroundWorkbenchNormalizeInternetAccess(value string) string {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case playgroundWorkbenchInternetEnabled:
		return playgroundWorkbenchInternetEnabled
	default:
		return playgroundWorkbenchInternetDisabled
	}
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
	StoragePath             string  `json:"-" ucx:"-"`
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

func playgroundWorkbenchesRoot(basePath string) string {
	return filepath.Join(basePath, playgroundWorkbenchesSubPath)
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
	workbench, ok := playgroundWorkbenchFromPersisted(persisted)
	if !ok {
		return playgroundWorkbench{}, false
	}
	workbench.StoragePath = path
	return workbench, true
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
		path := filepath.Join(root, file)
		if playgroundIsDir(path) {
			continue
		}
		workbench, ok := playgroundWorkbenchRead(path)
		if !ok {
			continue
		}
		current, seen := byId[workbench.Id]
		if seen && current.UpdatedAt >= workbench.UpdatedAt {
			continue
		}
		byId[workbench.Id] = workbench
	}

	result := make([]playgroundWorkbench, 0, len(byId))
	for _, workbench := range byId {
		result = append(result, workbench)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].UpdatedAt == result[j].UpdatedAt {
			return result[i].Name < result[j].Name
		}
		return result[i].UpdatedAt > result[j].UpdatedAt
	})
	return result
}

func inferencePlaygroundWorkbenchWrite(owner string, project util.Option[string], workbench *playgroundWorkbench) bool {
	if workbench == nil || strings.TrimSpace(workbench.Id) == "" {
		return false
	}
	basePath, drive, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return false
	}
	if ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return false
	}
	root := playgroundWorkbenchesRoot(basePath)
	if createErr := filesystem.DoCreateFolder(root); createErr != nil {
		return false
	}

	targetPath := filepath.Join(root, workbench.Id+".json")
	data, jsonErr := json.MarshalIndent(playgroundWorkbenchPersisted(*workbench), "", "  ")
	if jsonErr != nil {
		return false
	}
	data = append(data, '\n')
	if writeErr := filesystem.WriteFileAtomic(targetPath, data, 0660); writeErr != nil {
		return false
	}
	workbench.StoragePath = targetPath
	return true
}

func inferencePlaygroundWorkbenchCanonicalInitScriptPath(owner string, project util.Option[string], workbenchId string) (string, string, bool) {
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId == "" {
		return "", "", false
	}
	basePath, drive, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return "", "", false
	}
	dir := filepath.Join(playgroundWorkbenchesRoot(basePath), workbenchId)
	ucloudPath := "/" + drive.Id + "/" + playgroundWorkbenchesSubPath + "/" + workbenchId + "/" + playgroundWorkbenchInitScriptName
	return ucloudPath, dir, true
}

func inferencePlaygroundWorkbenchWriteInitScript(owner string, project util.Option[string], workbenchId string, script string) (string, bool) {
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId == "" {
		return "", false
	}
	script = strings.TrimSpace(script)
	if len(script) > playgroundWorkbenchMaxInitScript {
		return "", false
	}

	basePath, drive, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return "", false
	}
	if ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return "", false
	}
	dir := filepath.Join(playgroundWorkbenchesRoot(basePath), workbenchId)
	internalPath := filepath.Join(dir, playgroundWorkbenchInitScriptName)
	if script == "" {
		_ = filesystem.DoDeleteFile(internalPath)
		return "", true
	}
	if createErr := filesystem.DoCreateFolder(dir); createErr != nil {
		return "", false
	}
	if writeErr := filesystem.WriteFileAtomic(internalPath, []byte(script), 0660); writeErr != nil {
		return "", false
	}
	return "/" + drive.Id + "/" + playgroundWorkbenchesSubPath + "/" + workbenchId + "/" + playgroundWorkbenchInitScriptName, true
}

func inferencePlaygroundWorkbenchReadInitScriptFor(owner string, project util.Option[string], workbench playgroundWorkbench) string {
	scriptPath := strings.TrimSpace(workbench.InitScriptPath)
	if scriptPath == "" {
		return ""
	}
	if internalPath, ok, _ := filesystem.UCloudToInternal(scriptPath); ok {
		if data, err := filesystem.ReadFile(internalPath, playgroundWorkbenchMaxInitScript); err == nil {
			return string(data)
		}
	}
	script, _ := inferencePlaygroundWorkbenchReadInitScript(owner, project, workbench.Id)
	return script
}

func inferencePlaygroundWorkbenchReadInitScript(owner string, project util.Option[string], workbenchId string) (string, bool) {
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId == "" {
		return "", true
	}
	basePath, _, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return "", false
	}
	internalPath := filepath.Join(playgroundWorkbenchesRoot(basePath), workbenchId, playgroundWorkbenchInitScriptName)
	info, statErr := filesystem.Stat(internalPath)
	if statErr != nil || info == nil || info.IsDir() {
		return "", true
	}
	data, readErr := filesystem.ReadFile(internalPath, playgroundWorkbenchMaxInitScript)
	if readErr != nil {
		return "", false
	}
	return string(data), true
}

func inferencePlaygroundWorkbenchLoadById(owner string, project util.Option[string], workbenchId string) (playgroundWorkbench, bool) {
	workbenchId = strings.TrimSpace(workbenchId)
	if workbenchId == "" {
		return playgroundWorkbench{}, false
	}
	basePath, _, err := filesystem.InitializeMemberFiles(owner, project)
	if err != nil {
		return playgroundWorkbench{}, false
	}
	return playgroundWorkbenchRead(filepath.Join(playgroundWorkbenchesRoot(basePath), workbenchId+".json"))
}

func playgroundWorkbenchPersisted(workbench playgroundWorkbench) playgroundPersistedWorkbench {
	return playgroundPersistedWorkbench{
		Version:                 1,
		Id:                      workbench.Id,
		Name:                    workbench.Name,
		FolderPath:              workbench.FolderPath,
		ProviderId:              workbench.ProviderId,
		AppName:                 workbench.AppName,
		AppVersion:              workbench.AppVersion,
		MinCpu:                  workbench.MinCpu,
		MinMemoryGb:             workbench.MinMemoryGb,
		TimeAllocationHours:     workbench.TimeAllocationHours,
		InitScriptPath:          workbench.InitScriptPath,
		JobId:                   workbench.JobId,
		InternetAccess:          playgroundWorkbenchNormalizeInternetAccess(workbench.InternetAccess),
		InternetAccessRequested: workbench.InternetAccessRequested,
		AllowExposePorts:        workbench.AllowExposePorts,
		CreatedAt:               playgroundFormatTime(workbench.CreatedAt),
		UpdatedAt:               playgroundFormatTime(workbench.UpdatedAt),
	}
}

func playgroundWorkbenchFromPersisted(persisted playgroundPersistedWorkbench) (playgroundWorkbench, bool) {
	if persisted.Version != 1 || strings.TrimSpace(persisted.Id) == "" {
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
		name = playgroundWorkbenchName(persisted.FolderPath)
	}
	hours := persisted.TimeAllocationHours
	if hours <= 0 {
		hours = playgroundWorkbenchDefaultHours
	}
	return playgroundWorkbench{
		Id:                      strings.TrimSpace(persisted.Id),
		Name:                    name,
		FolderPath:              strings.TrimSpace(persisted.FolderPath),
		ProviderId:              strings.TrimSpace(persisted.ProviderId),
		AppName:                 strings.TrimSpace(persisted.AppName),
		AppVersion:              strings.TrimSpace(persisted.AppVersion),
		MinCpu:                  max(0, persisted.MinCpu),
		MinMemoryGb:             max(0, persisted.MinMemoryGb),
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

func playgroundWorkbenchName(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return "Workbench"
	}
	if len(value) > 80 {
		value = strings.TrimSpace(value[:80])
	}
	if value == "" {
		return "Workbench"
	}
	return value
}

func playgroundWorkbenchDefaultName(folderPath string, job *orcapi.Job) string {
	if job != nil {
		if name := strings.TrimSpace(job.Specification.Name); name != "" {
			return playgroundWorkbenchName(name)
		}
	}
	folderPath = strings.TrimRight(strings.TrimSpace(folderPath), "/")
	if folderPath != "" {
		if idx := strings.LastIndex(folderPath, "/"); idx >= 0 && idx+1 < len(folderPath) {
			return playgroundWorkbenchName(folderPath[idx+1:])
		}
		return playgroundWorkbenchName(folderPath)
	}
	return "Workbench"
}

func playgroundWorkbenchNewId() string {
	return "workbench-" + util.SecureToken()
}

func playgroundWorkbenchFromJob(job *orcapi.Job, folderPath string, name string) playgroundWorkbench {
	now := time.Now().UnixMilli()
	workbench := playgroundWorkbench{
		Id:                  playgroundWorkbenchNewId(),
		Name:                playgroundWorkbenchName(name),
		FolderPath:          strings.TrimSpace(folderPath),
		ProviderId:          playgroundWorkbenchDefaultProvider,
		AppName:             playgroundWorkbenchDefaultAppName,
		TimeAllocationHours: playgroundWorkbenchDefaultHours,
		InternetAccess:      playgroundWorkbenchInternetDisabled,
		CreatedAt:           now,
		UpdatedAt:           now,
	}
	if workbench.Name == "Workbench" {
		workbench.Name = playgroundWorkbenchDefaultName(workbench.FolderPath, job)
	}
	if job == nil {
		return workbench
	}

	workbench.ProviderId = strings.TrimSpace(job.Specification.Product.Provider)
	if appName := strings.TrimSpace(job.Specification.Application.Name); appName != "" {
		workbench.AppName = appName
	}
	workbench.AppVersion = strings.TrimSpace(job.Specification.Application.Version)
	if job.Specification.TimeAllocation.Present {
		hours := job.Specification.TimeAllocation.Value.Hours
		if hours > 0 {
			workbench.TimeAllocationHours = hours
		}
	}
	if script, ok := job.Specification.Parameters["initScript"]; ok && script.Type == orcapi.AppParameterValueTypeFile {
		workbench.InitScriptPath = strings.TrimSpace(script.Path)
	}
	return workbench
}
