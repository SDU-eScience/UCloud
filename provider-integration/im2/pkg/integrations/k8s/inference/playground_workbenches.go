package inference

import (
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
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

type playgroundWorkbenchInitScriptRequest struct {
	WorkbenchId string `json:"workbenchId"`
}

type playgroundWorkbenchInitScriptResponse struct {
	Script string `json:"script"`
}

type playgroundWorkbenchUpdateInitScriptRequest struct {
	WorkbenchId string `json:"workbenchId"`
	InitScript  string `json:"initScript"`
}

type playgroundWorkbenchUpdateInitScriptResponse struct {
	WorkbenchId    string `json:"workbenchId"`
	InitScriptPath string `json:"initScriptPath"`
	InitScript     string `json:"initScript"`
}

type playgroundWorkbenchDeleteRequest struct {
	WorkbenchId string `json:"workbenchId"`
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

func (app *InferencePlaygroundApp) removeWorkbenchLocked(id string) {
	index, ok := app.workbenchIndexLocked(id)
	if !ok {
		return
	}
	app.Workbenches = append(app.Workbenches[:index], app.Workbenches[index+1:]...)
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
	index, ok := app.workbenchIndexLocked(thread.WorkbenchId)
	if !ok {
		thread.WorkbenchId = ""
		return
	}
	workbench := &app.Workbenches[index]
	thread.WorkbenchId = workbench.Id
	thread.WorkspaceFolder = workbench.FolderPath
	if workbench.JobId == "" {
		thread.Workspace = nil
		thread.WorkspaceJobId = ""
		return
	}

	workDir := agentloop.AgentDefaultWorkspaceDir
	if thread.Workspace != nil && thread.Workspace.JobId == workbench.JobId && strings.TrimSpace(thread.Workspace.WorkDir) != "" {
		workDir = thread.Workspace.WorkDir
	}
	providerId := strings.TrimSpace(workbench.ProviderId)
	if providerId == "" {
		providerId = cfg.Provider.Id
	}
	thread.Workspace = &agentloop.AgentWorkspaceRef{
		JobId:      workbench.JobId,
		ProviderId: providerId,
		WorkDir:    workDir,
		FolderPath: workbench.FolderPath,
	}
	thread.WorkspaceJobId = workbench.JobId
}

func (app *InferencePlaygroundApp) applyWorkbenchesToThreadsLocked() {
	for i := range app.Threads {
		if strings.TrimSpace(app.Threads[i].WorkbenchId) != "" {
			app.applyWorkbenchToThreadLocked(&app.Threads[i])
		}
	}
}

func (app *InferencePlaygroundApp) migrateThreadsToWorkbenchesLocked() {
	byId := map[string]int{}
	byKey := map[string]string{}
	for i := range app.Workbenches {
		workbench := &app.Workbenches[i]
		byId[workbench.Id] = i
		byKey[playgroundWorkbenchKey(workbench.FolderPath, workbench.JobId)] = workbench.Id
	}

	for i := range app.Threads {
		thread := &app.Threads[i]
		if thread.WorkbenchId != "" {
			if _, ok := byId[thread.WorkbenchId]; ok {
				continue
			}
			thread.WorkbenchId = ""
		}

		folderPath := strings.TrimSpace(thread.WorkspaceFolder)
		jobId := ""
		providerId := ""
		if thread.Workspace != nil {
			jobId = strings.TrimSpace(thread.Workspace.JobId)
			providerId = strings.TrimSpace(thread.Workspace.ProviderId)
			if folderPath == "" {
				folderPath = strings.TrimSpace(thread.Workspace.FolderPath)
			}
		}
		if folderPath == "" && jobId == "" {
			continue
		}

		key := playgroundWorkbenchKey(folderPath, jobId)
		if id, ok := byKey[key]; ok {
			thread.WorkbenchId = id
			thread.Dirty = true
			continue
		}

		var job *orcapi.Job
		if jobId != "" {
			if found, ok := ctrl.JobRetrieveActive(jobId); ok {
				job = found
			}
		}
		workbench := playgroundWorkbenchFromJob(job, folderPath, "")
		if providerId != "" {
			workbench.ProviderId = providerId
		} else if workbench.ProviderId == "" {
			workbench.ProviderId = cfg.Provider.Id
		}
		workbench.JobId = jobId
		if thread.UpdatedAt > 0 {
			workbench.CreatedAt = thread.UpdatedAt
			workbench.UpdatedAt = thread.UpdatedAt
		}
		if !inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, &workbench) {
			continue
		}
		app.Workbenches = append(app.Workbenches, workbench)
		byId[workbench.Id] = len(app.Workbenches) - 1
		byKey[key] = workbench.Id
		thread.WorkbenchId = workbench.Id
		thread.Dirty = true
	}

	app.sortWorkbenchesLocked()
	app.applyWorkbenchesToThreadsLocked()
}

func playgroundWorkbenchKey(folderPath string, jobId string) string {
	return strings.TrimSpace(folderPath) + "\x00" + strings.TrimSpace(jobId)
}

func (app *InferencePlaygroundApp) ensureWorkbenchForThreadLocked(thread *playgroundChatThread, job *orcapi.Job, folderPath string) *playgroundWorkbench {
	if thread != nil {
		if index, ok := app.workbenchIndexLocked(thread.WorkbenchId); ok {
			return &app.Workbenches[index]
		}
	}
	key := playgroundWorkbenchKey(folderPath, "")
	if job != nil {
		key = playgroundWorkbenchKey(folderPath, job.Id)
	}
	for i := range app.Workbenches {
		if playgroundWorkbenchKey(app.Workbenches[i].FolderPath, app.Workbenches[i].JobId) == key {
			if thread != nil {
				thread.WorkbenchId = app.Workbenches[i].Id
			}
			return &app.Workbenches[i]
		}
	}

	workbench := playgroundWorkbenchFromJob(job, folderPath, "")
	workbench.JobId = ""
	if job != nil {
		workbench.JobId = job.Id
	}
	if workbench.ProviderId == "" {
		workbench.ProviderId = cfg.Provider.Id
	}
	_ = inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, &workbench)
	app.Workbenches = append(app.Workbenches, workbench)
	if thread != nil {
		thread.WorkbenchId = workbench.Id
	}
	return &app.Workbenches[len(app.Workbenches)-1]
}

func (app *InferencePlaygroundApp) updateWorkbenchFromJobLocked(workbench *playgroundWorkbench, job *orcapi.Job, folderPath string) {
	if workbench == nil || job == nil {
		return
	}
	folderPath = strings.TrimSpace(folderPath)
	if folderPath != "" {
		workbench.FolderPath = folderPath
	}
	workbench.JobId = job.Id
	workbench.ProviderId = strings.TrimSpace(job.Specification.Product.Provider)
	if workbench.ProviderId == "" {
		workbench.ProviderId = cfg.Provider.Id
	}
	if appName := strings.TrimSpace(job.Specification.Application.Name); appName != "" {
		workbench.AppName = appName
	}
	if version := strings.TrimSpace(job.Specification.Application.Version); version != "" {
		workbench.AppVersion = version
	}
	if job.Specification.TimeAllocation.Present && job.Specification.TimeAllocation.Value.Hours > 0 {
		workbench.TimeAllocationHours = job.Specification.TimeAllocation.Value.Hours
	}
	if script, ok := job.Specification.Parameters["initScript"]; ok && script.Type == orcapi.AppParameterValueTypeFile && workbench.InitScriptPath == "" {
		workbench.InitScriptPath = strings.TrimSpace(script.Path)
	}
	workbench.UpdatedAt = time.Now().UnixMilli()
}

func (app *InferencePlaygroundApp) playgroundSaveWorkbenchRpc(request playgroundWorkbenchSaveRequest) (playgroundWorkbench, error) {
	app.mu.Lock()
	prevInternet := ""
	if existing, ok := app.workbenchByIdLocked(request.Id); ok {
		prevInternet = playgroundWorkbenchNormalizeInternetAccess(existing.InternetAccess)
	}
	workbench, err := app.saveWorkbenchLocked(request)
	if err != nil {
		app.mu.Unlock()
		return playgroundWorkbench{}, err
	}
	response := *workbench
	applyJobId := ""
	nextInternet := playgroundWorkbenchNormalizeInternetAccess(response.InternetAccess)
	if response.JobId != "" && nextInternet != prevInternet {
		applyJobId = response.JobId
	}
	app.hubBroadcastWorkbenchUpsertLocked(response)
	if strings.TrimSpace(request.ThreadId) != "" {
		app.hubBroadcastThreadSummaryLocked(request.ThreadId)
		app.hubBroadcastWorkspaceStatusLocked(request.ThreadId)
	}
	app.mu.Unlock()

	if applyJobId != "" {
		if job, ok := ctrl.JobRetrieveActive(applyJobId); ok && job != nil && job.Status.State == orcapi.JobStateRunning {
			if applyErr := shared.JobApplyInternetAccess(applyJobId, nextInternet == playgroundWorkbenchInternetEnabled); applyErr != nil {
				return response, applyErr
			}
		}
	}
	return response, nil
}

func (app *InferencePlaygroundApp) playgroundRecordWorkbenchInternetDecision(workbenchId string, approved bool) (string, bool) {
	app.mu.Lock()
	wb, ok := app.workbenchByIdLocked(workbenchId)
	if !ok {
		app.mu.Unlock()
		return "", false
	}
	wb.InternetAccessRequested = true
	if approved {
		wb.InternetAccess = playgroundWorkbenchInternetEnabled
	} else {
		wb.InternetAccess = playgroundWorkbenchInternetDisabled
	}
	wb.UpdatedAt = time.Now().UnixMilli()
	_ = inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, wb)
	wbCopy := *wb
	app.hubBroadcastWorkbenchUpsertLocked(wbCopy)
	app.mu.Unlock()
	return wbCopy.JobId, wbCopy.InternetAccess == playgroundWorkbenchInternetEnabled
}

func (app *InferencePlaygroundApp) playgroundGetWorkbenchInitScriptRpc(workbenchId string) (playgroundWorkbenchInitScriptResponse, error) {
	app.mu.Lock()
	workbench, hasWorkbench := app.workbenchByIdLocked(workbenchId)
	var workbenchCopy playgroundWorkbench
	if hasWorkbench {
		workbenchCopy = *workbench
	}
	app.mu.Unlock()

	script := ""
	if hasWorkbench {
		script = inferencePlaygroundWorkbenchReadInitScriptFor(app.Owner.CreatedBy, app.Owner.Project, workbenchCopy)
	}
	return playgroundWorkbenchInitScriptResponse{Script: script}, nil
}

func (app *InferencePlaygroundApp) playgroundUpdateWorkbenchInitScriptRpc(request playgroundWorkbenchUpdateInitScriptRequest) (playgroundWorkbenchUpdateInitScriptResponse, error) {
	app.mu.Lock()
	workbench, ok := app.workbenchByIdLocked(request.WorkbenchId)
	if !ok {
		app.mu.Unlock()
		return playgroundWorkbenchUpdateInitScriptResponse{}, util.UserHttpError("Workbench not found")
	}
	initScript := strings.TrimSpace(request.InitScript)
	initScriptPath, scriptOk := inferencePlaygroundWorkbenchWriteInitScript(app.Owner.CreatedBy, app.Owner.Project, workbench.Id, initScript)
	if !scriptOk {
		app.mu.Unlock()
		return playgroundWorkbenchUpdateInitScriptResponse{}, util.UserHttpError("Could not save the initialization script")
	}
	workbench.InitScriptPath = initScriptPath
	workbench.UpdatedAt = time.Now().UnixMilli()
	if !inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, workbench) {
		app.mu.Unlock()
		return playgroundWorkbenchUpdateInitScriptResponse{}, util.UserHttpError("Could not save the workbench")
	}
	wbCopy := *workbench
	app.hubBroadcastWorkbenchUpsertLocked(wbCopy)
	app.mu.Unlock()
	return playgroundWorkbenchUpdateInitScriptResponse{
		WorkbenchId:    wbCopy.Id,
		InitScriptPath: initScriptPath,
		InitScript:     initScript,
	}, nil
}

func (app *InferencePlaygroundApp) playgroundDeleteWorkbenchRpc(workbenchId string) error {
	app.mu.Lock()
	defer app.mu.Unlock()
	return app.deleteWorkbenchLocked(workbenchId)
}

func (app *InferencePlaygroundApp) saveWorkbenchLocked(request playgroundWorkbenchSaveRequest) (*playgroundWorkbench, error) {
	id := strings.TrimSpace(request.Id)
	folderPath := strings.TrimSpace(request.FolderPath)
	if folderPath == "" {
		return nil, util.UserHttpError("A workbench needs a working folder")
	}
	internalPath, ok, _ := filesystem.UCloudToInternal(folderPath)
	if !ok || !playgroundWorkspaceFolderExists(internalPath) {
		return nil, util.UserHttpError("The working folder does not exist")
	}

	now := time.Now().UnixMilli()
	var workbench *playgroundWorkbench
	index := -1
	created := false
	if id != "" {
		index, ok = app.workbenchIndexLocked(id)
		if !ok {
			return nil, util.UserHttpError("Workbench not found")
		}
		workbench = &app.Workbenches[index]
	} else {
		id = playgroundWorkbenchNewId()
		app.Workbenches = append(app.Workbenches, playgroundWorkbench{Id: id, CreatedAt: now})
		index = len(app.Workbenches) - 1
		workbench = &app.Workbenches[index]
		created = true
	}

	if workbench.Name != "" && strings.TrimSpace(request.Name) == "" {
		request.Name = workbench.Name
	}
	if workbench.FolderPath != "" && folderPath != workbench.FolderPath {
		workbench.JobId = ""
		for i := range app.Threads {
			if app.Threads[i].WorkbenchId == workbench.Id {
				app.closeAgentMux(app.Threads[i].Id)
				inferenceAgentLeaseDelete(app.Threads[i].Id)
				app.Threads[i].Workspace = nil
				app.Threads[i].WorkspaceJobId = ""
				app.Threads[i].WorkspaceFolder = folderPath
				app.Threads[i].Dirty = true
			}
		}
	}
	workbench.Name = playgroundWorkbenchName(request.Name)
	workbench.FolderPath = folderPath
	workbench.ProviderId = strings.TrimSpace(request.ProviderId)
	if workbench.ProviderId == "" {
		workbench.ProviderId = cfg.Provider.Id
	}
	workbench.AppName = strings.TrimSpace(request.AppName)
	if workbench.AppName == "" {
		workbench.AppName = playgroundWorkbenchDefaultAppName
	}
	workbench.AppVersion = strings.TrimSpace(request.AppVersion)
	workbench.MinCpu = max(0, request.MinCpu)
	workbench.MinMemoryGb = max(0, request.MinMemoryGb)
	workbench.TimeAllocationHours = request.TimeAllocationHours
	if workbench.TimeAllocationHours <= 0 {
		workbench.TimeAllocationHours = playgroundWorkbenchDefaultHours
	}
	requestedInternet := strings.ToLower(strings.TrimSpace(request.InternetAccess))
	if created {
		if requestedInternet != playgroundWorkbenchInternetEnabled && requestedInternet != playgroundWorkbenchInternetDisabled {
			app.removeWorkbenchLocked(id)
			return nil, util.UserHttpError("Select whether internet access should be enabled or disabled")
		}
		workbench.InternetAccess = requestedInternet
	} else if requestedInternet != "" {
		if requestedInternet != playgroundWorkbenchInternetEnabled && requestedInternet != playgroundWorkbenchInternetDisabled {
			return nil, util.UserHttpError("Invalid internet access setting")
		}
		workbench.InternetAccess = requestedInternet
	} else if workbench.InternetAccess == "" {
		workbench.InternetAccess = playgroundWorkbenchInternetDisabled
	}
	workbench.AllowExposePorts = request.AllowExposePorts
	workbench.UpdatedAt = now

	initScriptPath, scriptOk := inferencePlaygroundWorkbenchWriteInitScript(app.Owner.CreatedBy, app.Owner.Project, workbench.Id, request.InitScript)
	if !scriptOk {
		if created {
			app.removeWorkbenchLocked(id)
		}
		return nil, util.UserHttpError("Could not save the initialization script")
	}
	workbench.InitScriptPath = initScriptPath
	if !inferencePlaygroundWorkbenchWrite(app.Owner.CreatedBy, app.Owner.Project, workbench) {
		if created {
			app.removeWorkbenchLocked(id)
		}
		return nil, util.UserHttpError("Could not save the workbench")
	}

	app.sortWorkbenchesLocked()
	index, _ = app.workbenchIndexLocked(id)
	return &app.Workbenches[index], nil
}

func (app *InferencePlaygroundApp) deleteWorkbenchLocked(id string) error {
	id = strings.TrimSpace(id)
	if _, ok := app.workbenchIndexLocked(id); !ok {
		return util.UserHttpError("Workbench not found")
	}

	basePath, drive, err := filesystem.InitializeMemberFiles(app.Owner.CreatedBy, app.Owner.Project)
	if err != nil {
		return err
	}
	if ctrl.ResourceIsLocked(drive.Resource, drive.Specification.Product) {
		return util.PaymentError()
	}
	root := playgroundChatsRoot(basePath)

	loadedThreads := make([]playgroundChatThread, 0)
	for _, thread := range app.Threads {
		if thread.WorkbenchId == id {
			loadedThreads = append(loadedThreads, thread)
		}
	}

	threadPaths := map[string]bool{}
	mediaDirs := map[string]bool{}
	threadIds := map[string]bool{}

	for _, thread := range loadedThreads {
		threadIds[thread.Id] = true
		if thread.StoragePath != "" {
			threadPaths[thread.StoragePath] = true
			if playgroundImageThreadValid(thread.Id) {
				mediaDirs[filepath.Join(filepath.Dir(thread.StoragePath), thread.Id)] = true
			}
		} else if playgroundImageThreadValid(thread.Id) {
			mediaDirs[playgroundImagesDirectory(root, thread)] = true
		}
	}

	for _, path := range playgroundThreadPaths(root) {
		thread, ok := playgroundThreadRead(path)
		if !ok || thread.WorkbenchId != id {
			continue
		}
		threadIds[thread.Id] = true
		threadPaths[path] = true
		if playgroundImageThreadValid(thread.Id) {
			mediaDirs[filepath.Join(filepath.Dir(path), thread.Id)] = true
		}
	}

	for _, thread := range loadedThreads {
		app.playgroundCancelPendingCompactionLocked(thread.Id)
		app.closeAgentMux(thread.Id)
		inferenceAgentLeaseDelete(thread.Id)
		if cancel := app.chatCancels[thread.Id]; cancel != nil {
			cancel()
			delete(app.chatCancels, thread.Id)
		}
	}

	for path := range threadPaths {
		if info, statErr := filesystem.Stat(path); statErr == nil && !info.IsDir() {
			if deleteErr := filesystem.DoDeleteFile(path); deleteErr != nil {
				return deleteErr
			}
		}
	}
	for path := range mediaDirs {
		if playgroundIsDir(path) {
			if deleteErr := filesystem.DoDeleteFile(path); deleteErr != nil {
				return deleteErr
			}
		}
	}

	workbenchRoot := playgroundWorkbenchesRoot(basePath)
	workbenchDir := filepath.Join(workbenchRoot, id)
	if playgroundIsDir(workbenchDir) {
		if deleteErr := filesystem.DoDeleteFile(workbenchDir); deleteErr != nil {
			return deleteErr
		}
	}
	workbenchFile := filepath.Join(workbenchRoot, id+".json")
	if info, statErr := filesystem.Stat(workbenchFile); statErr == nil && !info.IsDir() {
		if deleteErr := filesystem.DoDeleteFile(workbenchFile); deleteErr != nil {
			return deleteErr
		}
	}

	app.Threads = slices.DeleteFunc(app.Threads, func(thread playgroundChatThread) bool {
		return thread.WorkbenchId == id
	})
	if len(threadIds) > 0 {
		app.LoadingThreadIds = slices.DeleteFunc(app.LoadingThreadIds, func(threadId string) bool {
			return threadIds[threadId]
		})
	}

	for deletedId := range threadIds {
		app.playgroundCancelPendingCompactionLocked(deletedId)
		for conn := range app.conns {
			if conn.activeThreadId == deletedId {
				conn.activeThreadId = ""
			}
		}
		app.hubBroadcastThreadRemovedLocked(deletedId)
	}

	app.removeWorkbenchLocked(id)
	app.sortWorkbenchesLocked()
	app.hubBroadcastWorkbenchRemovedLocked(id)
	return nil
}
