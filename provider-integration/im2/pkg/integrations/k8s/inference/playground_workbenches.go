package inference

import (
	"context"
	"net/http"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	cfg "ucloud.dk/pkg/config"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/shared"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/util"
)

type playgroundWorkbenchSaveRequest struct {
	Id                  string  `json:"id"`
	ThreadId            string  `json:"threadId"`
	Name                string  `json:"name"`
	FolderPath          string  `json:"folderPath"`
	ProviderId          string  `json:"providerId"`
	AppName             string  `json:"appName"`
	AppVersion          string  `json:"appVersion"`
	MinCpu              float64 `json:"minCpu"`
	MinMemoryGb         float64 `json:"minMemoryGb"`
	TimeAllocationHours int     `json:"timeAllocationHours"`
	InitScript          string  `json:"initScript"`
	InternetAccess      string  `json:"internetAccess"`
	AllowExposePorts    bool    `json:"allowExposePorts"`
}

type playgroundWorkbenchUpdateInitScriptResponse struct {
	WorkbenchId    string `json:"workbenchId"`
	InitScriptPath string `json:"initScriptPath"`
	InitScript     string `json:"initScript"`
}

func (app *InferencePlaygroundApp) loadWorkbenches() {
	app.Workbenches = inferencePlaygroundWorkbenchesLoad(app.Owner.CreatedBy, app.Owner.Project)
}

func (app *InferencePlaygroundApp) workbenchIndexLocked(id string) (int, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return 0, false
	}
	for i := range app.Workbenches {
		if app.Workbenches[i].Id == id {
			return i, true
		}
	}
	return 0, false
}

func (app *InferencePlaygroundApp) workbenchByIdLocked(id string) (*playgroundWorkbench, bool) {
	index, ok := app.workbenchIndexLocked(id)
	if !ok {
		return nil, false
	}
	return &app.Workbenches[index], true
}

func (app *InferencePlaygroundApp) sortWorkbenchesLocked() {
	sort.SliceStable(app.Workbenches, func(i, j int) bool {
		return app.Workbenches[i].UpdatedAt > app.Workbenches[j].UpdatedAt
	})
}

func (app *InferencePlaygroundApp) applyWorkbenchToThreadLocked(thread *playgroundChatThread) {
	if thread == nil {
		return
	}
	wb, ok := app.workbenchByIdLocked(thread.WorkbenchId)
	if !ok {
		thread.WorkbenchId = ""
		return
	}
	thread.WorkbenchId = wb.Id
	thread.WorkspaceFolder = wb.FolderPath
	if wb.JobId == "" {
		thread.Workspace = nil
		thread.WorkspaceJobId = ""
		return
	}
	workDir := "/work"
	if thread.Workspace != nil && thread.Workspace.JobId == wb.JobId && thread.Workspace.WorkDir != "" {
		workDir = thread.Workspace.WorkDir
	}
	thread.Workspace = &playgroundWorkspaceRef{
		JobId:      wb.JobId,
		ProviderId: wb.ProviderId,
		WorkDir:    workDir,
		FolderPath: wb.FolderPath,
	}
	thread.WorkspaceJobId = wb.JobId
}

func (app *InferencePlaygroundApp) migrateThreadsToWorkbenchesLocked() {
	if len(app.Threads) == 0 {
		return
	}
	var dirtyWorkbenches []playgroundWorkbench
	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.WorkbenchId != "" {
			if _, ok := app.workbenchByIdLocked(thread.WorkbenchId); ok {
				app.applyWorkbenchToThreadLocked(thread)
				continue
			}
			thread.WorkbenchId = ""
		}
		folder := strings.TrimSpace(thread.WorkspaceFolder)
		jobId := ""
		providerId := ""
		if thread.Workspace != nil {
			jobId = strings.TrimSpace(thread.Workspace.JobId)
			providerId = strings.TrimSpace(thread.Workspace.ProviderId)
			if folder == "" {
				folder = strings.TrimSpace(thread.Workspace.FolderPath)
			}
		}
		if folder == "" && jobId == "" {
			continue
		}
		var matched *playgroundWorkbench
		for j := range app.Workbenches {
			wb := &app.Workbenches[j]
			if (folder != "" && wb.FolderPath == folder) || (jobId != "" && wb.JobId == jobId) {
				matched = wb
				break
			}
		}
		if matched == nil {
			now := time.Now().UnixMilli()
			name := ""
			if folder != "" {
				name = filepath.Base(strings.TrimRight(folder, "/"))
			}
			if name == "" || name == "." || name == "/" {
				name = strings.TrimSpace(thread.Title)
			}
			if name == "" {
				name = "Workbench"
			}
			wb := playgroundWorkbench{
				Id:                  "wb-" + util.RandomToken(12),
				Name:                name,
				FolderPath:          folder,
				ProviderId:          providerId,
				AppName:             playgroundWorkbenchDefaultAppName,
				TimeAllocationHours: playgroundWorkbenchDefaultHours,
				JobId:               jobId,
				InternetAccess:      playgroundWorkbenchInternetDisabled,
				CreatedAt:           now,
				UpdatedAt:           now,
			}
			app.Workbenches = append(app.Workbenches, wb)
			matched = &app.Workbenches[len(app.Workbenches)-1]
			dirtyWorkbenches = append(dirtyWorkbenches, wb)
		} else if jobId != "" && matched.JobId == "" {
			matched.JobId = jobId
			matched.UpdatedAt = time.Now().UnixMilli()
			dirtyWorkbenches = append(dirtyWorkbenches, *matched)
		}
		thread.WorkbenchId = matched.Id
		app.applyWorkbenchToThreadLocked(thread)
		thread.Dirty = true
	}
	app.signalFlush()
	if len(dirtyWorkbenches) > 0 {
		app.sortWorkbenchesLocked()
		owner := app.Owner
		go func() {
			for _, wb := range dirtyWorkbenches {
				_, _ = inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, wb)
			}
		}()
	}
}

func (app *InferencePlaygroundApp) setWorkbenchJobLocked(workbenchId string, jobId string, providerId string) {
	wb, ok := app.workbenchByIdLocked(workbenchId)
	if !ok {
		return
	}
	wb.JobId = strings.TrimSpace(jobId)
	if strings.TrimSpace(providerId) != "" {
		wb.ProviderId = strings.TrimSpace(providerId)
	}
	wb.UpdatedAt = time.Now().UnixMilli()
	wbCopy := *wb
	app.sortWorkbenchesLocked()
	app.hubBroadcastWorkbenchUpsertLocked(wbCopy)

	for i := range app.Threads {
		if app.Threads[i].WorkbenchId != wbCopy.Id {
			continue
		}
		app.applyWorkbenchToThreadLocked(&app.Threads[i])
		app.Threads[i].Dirty = true
		app.hubBroadcastThreadSummaryLocked(app.Threads[i].Id)
		app.hubBroadcastWorkspaceStatusLocked(app.Threads[i].Id)
	}
	app.signalFlush()
	owner := app.Owner
	go func() {
		_, _ = inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, wbCopy)
	}()
}

func (app *InferencePlaygroundApp) playgroundGetWorkbenchInitScriptRpc(workbenchId string) (string, *util.HttpError) {
	app.mu.Lock()
	wb, ok := app.workbenchByIdLocked(workbenchId)
	if !ok {
		app.mu.Unlock()
		return "", util.HttpErr(http.StatusNotFound, "Workbench not found")
	}
	wbCopy := *wb
	owner := app.Owner
	app.mu.Unlock()
	return inferencePlaygroundWorkbenchReadInitScriptFor(owner, wbCopy), nil
}

func (app *InferencePlaygroundApp) playgroundUpdateWorkbenchInitScriptRpc(workbenchId string, initScript string) (playgroundWorkbenchUpdateInitScriptResponse, *util.HttpError) {
	app.mu.Lock()
	wb, ok := app.workbenchByIdLocked(workbenchId)
	if !ok {
		app.mu.Unlock()
		return playgroundWorkbenchUpdateInitScriptResponse{}, util.HttpErr(http.StatusNotFound, "Workbench not found")
	}
	wbCopy := *wb
	owner := app.Owner
	app.mu.Unlock()

	scriptPath, err := inferencePlaygroundWorkbenchWriteInitScript(owner.CreatedBy, owner.Project, wbCopy.Id, initScript)
	if err != nil {
		return playgroundWorkbenchUpdateInitScriptResponse{}, err
	}

	app.mu.Lock()
	wb, ok = app.workbenchByIdLocked(wbCopy.Id)
	if !ok {
		app.mu.Unlock()
		return playgroundWorkbenchUpdateInitScriptResponse{}, util.HttpErr(http.StatusNotFound, "Workbench not found")
	}
	wb.InitScriptPath = scriptPath
	wb.UpdatedAt = time.Now().UnixMilli()
	wbCopy = *wb
	app.sortWorkbenchesLocked()
	app.hubBroadcastWorkbenchUpsertLocked(wbCopy)
	app.mu.Unlock()

	if path, writeErr := inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, wbCopy); writeErr != nil {
		return playgroundWorkbenchUpdateInitScriptResponse{}, writeErr
	} else {
		app.mu.Lock()
		if cur, exists := app.workbenchByIdLocked(wbCopy.Id); exists {
			cur.StoragePath = path
		}
		app.mu.Unlock()
	}

	return playgroundWorkbenchUpdateInitScriptResponse{
		WorkbenchId:    wbCopy.Id,
		InitScriptPath: scriptPath,
		InitScript:     initScript,
	}, nil
}

func (app *InferencePlaygroundApp) playgroundSaveWorkbenchRpc(request playgroundWorkbenchSaveRequest) (playgroundWorkbench, *util.HttpError) {
	name := strings.TrimSpace(request.Name)
	if name == "" {
		return playgroundWorkbench{}, util.UserHttpError("Workbench name is required")
	}
	folderPath := strings.TrimSpace(request.FolderPath)
	if folderPath == "" {
		return playgroundWorkbench{}, util.UserHttpError("Working folder is required")
	}
	internalPath, _, authOk := playgroundResolveAuthorizedUCloudPath(app.Owner, folderPath, false)
	if !authOk || !playgroundIsDir(internalPath) {
		return playgroundWorkbench{}, util.UserHttpError("Selected folder does not exist or is not accessible")
	}
	internet := strings.ToLower(strings.TrimSpace(request.InternetAccess))
	if internet == playgroundWorkbenchInternetEnabled && shared.IsSensitiveProject(app.Owner.Project.Value) {
		return playgroundWorkbench{}, util.UserHttpError("Internet access cannot be enabled in a sensitive project")
	}
	if len(request.InitScript) > playgroundWorkbenchMaxInitScript {
		return playgroundWorkbench{}, util.UserHttpError("Initialization script exceeds 512 KiB limit")
	}

	appName := strings.TrimSpace(request.AppName)
	if appName == "" {
		appName = playgroundWorkbenchDefaultAppName
	}
	providerId := strings.TrimSpace(request.ProviderId)
	if providerId == "" {
		providerId = cfg.Provider.Id
	}
	hours := request.TimeAllocationHours
	if hours <= 0 {
		hours = playgroundWorkbenchDefaultHours
	}
	normalizedInternet := playgroundWorkbenchNormalizeInternetAccess(internet)

	app.mu.Lock()
	now := time.Now().UnixMilli()
	var wb playgroundWorkbench
	isNew := false
	prevInternet := playgroundWorkbenchInternetDisabled
	if existing, ok := app.workbenchByIdLocked(request.Id); ok {
		wb = *existing
		prevInternet = playgroundWorkbenchNormalizeInternetAccess(existing.InternetAccess)
	} else {
		isNew = true
		wb = playgroundWorkbench{
			Id:             "wb-" + util.RandomToken(12),
			InternetAccess: playgroundWorkbenchInternetDisabled,
			CreatedAt:      now,
		}
	}
	wb.Name = name
	wb.FolderPath = folderPath
	wb.ProviderId = providerId
	wb.AppName = appName
	wb.AppVersion = strings.TrimSpace(request.AppVersion)
	wb.MinCpu = request.MinCpu
	wb.MinMemoryGb = request.MinMemoryGb
	wb.TimeAllocationHours = hours
	wb.AllowExposePorts = request.AllowExposePorts
	wb.UpdatedAt = now
	if internet != "" {
		wb.InternetAccess = normalizedInternet
	}
	owner := app.Owner
	app.mu.Unlock()

	scriptPath, scriptErr := inferencePlaygroundWorkbenchWriteInitScript(owner.CreatedBy, owner.Project, wb.Id, request.InitScript)
	if scriptErr != nil {
		return playgroundWorkbench{}, scriptErr
	}
	wb.InitScriptPath = scriptPath

	if !isNew && wb.JobId != "" && internet != "" && wb.InternetAccess != prevInternet {
		if applyErr := shared.JobApplyInternetAccess(wb.JobId, wb.InternetAccess == playgroundWorkbenchInternetEnabled); applyErr != nil {
			return playgroundWorkbench{}, applyErr
		}
	}

	storagePath, writeErr := inferencePlaygroundWorkbenchWrite(owner.CreatedBy, owner.Project, wb)
	if writeErr != nil {
		return playgroundWorkbench{}, writeErr
	}
	wb.StoragePath = storagePath

	app.mu.Lock()
	if idx, ok := app.workbenchIndexLocked(wb.Id); ok {
		wb.JobId = app.Workbenches[idx].JobId
		app.Workbenches[idx] = wb
	} else {
		app.Workbenches = append(app.Workbenches, wb)
	}
	app.sortWorkbenchesLocked()
	app.hubBroadcastWorkbenchUpsertLocked(wb)

	if threadId := strings.TrimSpace(request.ThreadId); threadId != "" {
		if thread, ok := app.threadByIdLocked(threadId); ok {
			thread.WorkbenchId = wb.Id
			app.applyWorkbenchToThreadLocked(thread)
			thread.Dirty = true
			app.hubBroadcastThreadSummaryLocked(thread.Id)
			app.hubBroadcastWorkspaceStatusLocked(thread.Id)
		}
	}
	for i := range app.Threads {
		if app.Threads[i].WorkbenchId == wb.Id {
			app.applyWorkbenchToThreadLocked(&app.Threads[i])
			app.Threads[i].Dirty = true
			app.hubBroadcastWorkspaceStatusLocked(app.Threads[i].Id)
		}
	}
	app.signalFlush()
	app.mu.Unlock()
	return wb, nil
}

func (app *InferencePlaygroundApp) playgroundDeleteWorkbenchRpc(workbenchId string) *util.HttpError {
	app.mu.Lock()
	idx, ok := app.workbenchIndexLocked(workbenchId)
	if !ok {
		app.mu.Unlock()
		return util.HttpErr(http.StatusNotFound, "Workbench not found")
	}
	wb := app.Workbenches[idx]
	owner := app.Owner

	type removedThread struct {
		id   string
		path string
		dir  string
	}
	var removed []removedThread
	var cancels []context.CancelFunc
	for i := range app.Threads {
		if app.Threads[i].WorkbenchId != wb.Id {
			continue
		}
		item := removedThread{id: app.Threads[i].Id}
		if app.Threads[i].StoragePath != "" {
			item.path = app.Threads[i].StoragePath
			item.dir = filepath.Join(filepath.Dir(app.Threads[i].StoragePath), item.id)
		}
		removed = append(removed, item)
		if cancel, exists := app.chatCancels[item.id]; exists {
			cancels = append(cancels, cancel)
			delete(app.chatCancels, item.id)
		}
	}
	app.Threads = slices.DeleteFunc(app.Threads, func(t playgroundChatThread) bool {
		return t.WorkbenchId == wb.Id
	})
	app.rebuildThreadLookupLocked()
	app.Workbenches = append(app.Workbenches[:idx], app.Workbenches[idx+1:]...)
	store := app.threadIndex

	for _, item := range removed {
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(id string) bool { return id == item.id })
		app.playgroundCleanupSubagentsForParentLocked(item.id)
		app.hubBroadcastThreadRemovedLocked(item.id)
	}
	app.hubBroadcastWorkbenchRemovedLocked(wb.Id)
	if wb.JobId != "" {
		app.closePodMuxForJobLocked(wb.JobId)
	}
	app.mu.Unlock()

	for _, cancel := range cancels {
		cancel()
	}

	root := ""
	if store != nil {
		root = store.root
	} else if basePath, _, err := filesystem.InitializeMemberFiles(owner.CreatedBy, owner.Project); err == nil {
		root = playgroundChatsRoot(basePath)
	}
	if store != nil {
		store.MarkDirty(owner.CreatedBy, owner.Project)
	} else if root != "" {
		_ = filesystem.DoDeleteFile(filepath.Join(root, playgroundThreadIndexFileName))
	}

	var removedIds []string
	if root != "" {
		for _, item := range removed {
			deleted := true
			if item.path != "" {
				validatedPath, valid := playgroundPathWithinRoot(root, item.path)
				if !valid {
					log.Warn("Invalid inference thread path for deletion: %s", item.path)
					deleted = false
				} else if deleteErr := filesystem.DoDeleteFile(validatedPath); deleteErr != nil {
					log.Warn("Could not delete inference thread file %s: %v", item.path, deleteErr)
					deleted = false
				}
			}
			if item.dir != "" {
				if validatedPath, valid := playgroundPathWithinRoot(root, item.dir); valid {
					_ = filesystem.DoDeleteFile(validatedPath)
				}
			}
			if deleted {
				removedIds = append(removedIds, item.id)
			}
		}
	} else {
		for _, item := range removed {
			removedIds = append(removedIds, item.id)
		}
	}
	if store != nil {
		store.RemoveThreads(owner.CreatedBy, owner.Project, removedIds)
	}
	return inferencePlaygroundWorkbenchDeleteStorage(owner.CreatedBy, owner.Project, wb)
}
