package orchestrator

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ucloud.dk/core/pkg/coreutil"
	db "ucloud.dk/shared/pkg/database"
	fndapi "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/log"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

type terminalSessionState struct {
	ActiveTabId string          `json:"activeTabId,omitempty"`
	Tabs        json.RawMessage `json:"tabs"`
}

type terminalSessionTabHandles struct {
	Panes []struct {
		Rank          int    `json:"rank"`
		BackendHandle string `json:"backendHandle"`
	} `json:"panes"`
}

type terminalSessionRow struct {
	Id             string
	JobId          int64
	ProviderId     string
	CreatedBy      string
	Title          string
	Revision       int64
	State          []byte
	CreatedAt      time.Time
	UpdatedAt      time.Time
	LastAccessedAt time.Time
}

func initTerminalSessions() {
	orcapi.JobsTerminalSessionsBrowse.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionsBrowseRequest) (orcapi.TerminalSessionsBrowseResponse, *util.HttpError) {
		featureErr := coreutil.FeatureIsEnabled(info.Actor, fndapi.FeatureTerminalV2)
		if featureErr != nil {
			return orcapi.TerminalSessionsBrowseResponse{}, featureErr
		}

		var filterJobId sql.NullInt64
		if request.JobId.Present && strings.TrimSpace(request.JobId.Value) != "" {
			parsed := ResourceParseId(request.JobId.Value)
			if parsed <= 0 {
				return orcapi.TerminalSessionsBrowseResponse{}, util.HttpErr(http.StatusBadRequest, "invalid job id")
			}
			filterJobId = sql.NullInt64{
				Int64: int64(parsed),
				Valid: true,
			}
		}

		type browseRow struct {
			Id              string
			JobId           int64
			ProviderId      string
			Title           string
			Revision        int64
			State           []byte
			CreatedAt       time.Time
			UpdatedAt       time.Time
			LastAccessedAt  time.Time
			JobName         sql.NullString
			ApplicationName string
			AppTitle        sql.NullString
			AppFlavor       sql.NullString
			AppGroupTitle   sql.NullString
			ProductCategory sql.NullString
			Replicas        int
			JobState        string
		}

		rows := db.NewTx(func(tx *db.Transaction) []browseRow {
			return db.Select[browseRow](
				tx,
				`
					select
						s.id,
						s.job_id,
						s.provider_id,
						s.title,
						s.revision,
						s.state,
						s.created_at,
						s.updated_at,
						s.last_accessed_at,
						j.name as job_name,
						j.application_name,
						a.title as app_title,
						a.flavor_name as app_flavor,
						ag.title as app_group_title,
						pc.category as product_category,
						j.replicas,
						j.current_state as job_state
					from
						terminal.sessions s
						join app_orchestrator.jobs j on j.resource = s.job_id
						join provider.resource r on r.id = s.job_id
						left join accounting.products p on p.id = r.product
						left join accounting.product_categories pc on pc.id = p.category
						left join app_store.applications a on
							a.name = j.application_name
							and a.version = j.application_version
						left join app_store.application_groups ag on ag.id = a.group_id
					where
						s.created_by = :username
						and (cast(:job_id as bigint) is null or s.job_id = cast(:job_id as bigint))
					order by s.last_accessed_at desc, s.created_at desc
				`,
				db.Params{
					"username": info.Actor.Username,
					"job_id":   filterJobId,
				},
			)
		})

		staleIds := make([]string, 0)
		sessions := make([]orcapi.TerminalSessionDetail, 0, len(rows))
		for _, row := range rows {
			if orcapi.JobState(row.JobState).IsFinal() {
				staleIds = append(staleIds, row.Id)
				continue
			}

			state := terminalSessionDecodeState(row.State)
			jobIdStr := strconv.FormatInt(row.JobId, 10)
			isFolderShell := row.ProductCategory.String == "terminal"
			jobTitle := terminalSessionFormatJobTitle(row.JobName.String, jobIdStr)
			appTitle := terminalSessionFormatAppTitle(row.AppGroupTitle.String, row.AppFlavor.String, row.AppTitle.String, row.ApplicationName)
			if isFolderShell {
				jobTitle = fmt.Sprintf("File Shell (%s)", row.ProviderId)
				appTitle = "File Shell"
			}
			sessions = append(sessions, orcapi.TerminalSessionDetail{
				Id:               row.Id,
				JobId:            jobIdStr,
				JobTitle:         jobTitle,
				ApplicationName:  row.ApplicationName,
				ApplicationTitle: appTitle,
				ProviderId:       row.ProviderId,
				IsFolderShell:    isFolderShell,
				Replicas:         row.Replicas,
				Title:            row.Title,
				ActiveTabId:      state.ActiveTabId,
				Revision:         row.Revision,
				CreatedAt:        fndapi.Timestamp(row.CreatedAt),
				UpdatedAt:        fndapi.Timestamp(row.UpdatedAt),
				LastAccessedAt:   fndapi.Timestamp(row.LastAccessedAt),
				Tabs:             state.Tabs,
			})
		}

		if len(staleIds) > 0 {
			db.NewTx0(func(tx *db.Transaction) {
				db.Exec(
					tx,
					`
						delete from terminal.sessions
						where id = any(:ids)
					`,
					db.Params{
						"ids": staleIds,
					},
				)
			})
		}

		return orcapi.TerminalSessionsBrowseResponse{
			Sessions: sessions,
		}, nil
	})

	orcapi.JobsTerminalSessionOpen.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionOpenRequest) (orcapi.TerminalSessionDetail, *util.HttpError) {
		featureErr := coreutil.FeatureIsEnabled(info.Actor, fndapi.FeatureTerminalV2)
		if featureErr != nil {
			return orcapi.TerminalSessionDetail{}, featureErr
		}

		if strings.TrimSpace(request.SessionId) != "" {
			sessionRow, job, err := terminalSessionLoadOwned(info.Actor, request.SessionId)
			if err != nil {
				return orcapi.TerminalSessionDetail{}, err
			}
			return terminalSessionToDetail(sessionRow, job), nil
		}

		targetJobId := strings.TrimSpace(request.JobId)
		initialWorkDir := ""
		if strings.TrimSpace(request.Folder) != "" {
			driveId, ok := orcapi.DriveIdFromUCloudPath(request.Folder)
			if !ok {
				return orcapi.TerminalSessionDetail{}, util.HttpErr(http.StatusBadRequest, "bad folder path supplied")
			}

			drive, _, _, driveErr := ResourceRetrieveEx[orcapi.Drive](
				info.Actor,
				driveType,
				ResourceParseId(driveId),
				orcapi.PermissionRead,
				orcapi.ResourceFlags{},
			)
			if driveErr != nil {
				return orcapi.TerminalSessionDetail{}, util.HttpErr(http.StatusForbidden, "permission denied")
			}

			provider := drive.Specification.Product.Provider
			openResp, providerErr := InvokeProvider(
				provider,
				orcapi.JobsProviderTerminalSessionOpenFolder,
				orcapi.TerminalSessionProviderOpenFolderRequest{
					Folder:   request.Folder,
					Username: info.Actor.Username,
				},
				ProviderCallOpts{
					Username: util.OptValue(info.Actor.Username),
					Reason:   util.OptValue("open persistent folder terminal"),
					Timeout:  util.OptValue(45 * time.Second),
				},
			)
			if providerErr != nil {
				return orcapi.TerminalSessionDetail{}, providerErr
			}

			targetJobId = openResp.JobId
			initialWorkDir = openResp.WorkDir
		}

		job, jobResourceId, err := terminalSessionValidateJob(info.Actor, targetJobId, request.Rank)
		if err != nil {
			return orcapi.TerminalSessionDetail{}, err
		}

		if !request.CreateNew {
			var existing terminalSessionRow
			var found bool
			db.NewTx0(func(tx *db.Transaction) {
				existing, found = db.Get[terminalSessionRow](
					tx,
					`
						select
							id,
							job_id,
							provider_id,
							created_by,
							title,
							revision,
							state,
							created_at,
							updated_at,
							last_accessed_at
						from terminal.sessions
						where
							created_by = :username
							and job_id = :job_id
						order by last_accessed_at desc, created_at desc
						limit 1
					`,
					db.Params{
						"username": info.Actor.Username,
						"job_id":   int64(jobResourceId),
					},
				)
				if found && !request.AddTab {
					db.Exec(
						tx,
						`
							update terminal.sessions
							set last_accessed_at = now()
							where id = :id
						`,
						db.Params{
							"id": existing.Id,
						},
					)
				}
			})
			if found {
				if request.AddTab {
					appended, appendErr := terminalSessionAppendTabInDb(existing, job, request.Rank, request.Title, initialWorkDir)
					if appendErr != nil {
						return orcapi.TerminalSessionDetail{}, appendErr
					}
					return terminalSessionToDetail(appended, job), nil
				}
				existing.LastAccessedAt = time.Now()
				return terminalSessionToDetail(existing, job), nil
			}
		}

		created := terminalSessionCreateInDb(info.Actor.Username, job, jobResourceId, request.Title, request.Rank, initialWorkDir)
		return terminalSessionToDetail(created, job), nil
	})

	orcapi.JobsTerminalSessionSave.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionSaveRequest) (orcapi.TerminalSessionSaveResponse, *util.HttpError) {
		featureErr := coreutil.FeatureIsEnabled(info.Actor, fndapi.FeatureTerminalV2)
		if featureErr != nil {
			return orcapi.TerminalSessionSaveResponse{}, featureErr
		}

		sessionRow, job, err := terminalSessionLoadOwned(info.Actor, request.SessionId)
		if err != nil {
			return orcapi.TerminalSessionSaveResponse{}, err
		}

		if request.Revision > 0 && request.Revision != sessionRow.Revision {
			return orcapi.TerminalSessionSaveResponse{}, util.HttpErr(http.StatusConflict, "terminal session has been modified")
		}

		oldState := terminalSessionDecodeState(sessionRow.State)
		oldHandles, _ := terminalSessionExtractHandles(oldState.Tabs, 0, false)

		tabsRaw := request.Tabs
		if len(tabsRaw) == 0 {
			tabsRaw = json.RawMessage("[]")
		}

		newHandles, valErr := terminalSessionExtractHandles(tabsRaw, job.Specification.Replicas, true)
		if valErr != nil {
			return orcapi.TerminalSessionSaveResponse{}, valErr
		}

		removedHandles := make([]orcapi.TerminalSessionProviderHandleTarget, 0)
		for handle, rank := range oldHandles {
			if _, kept := newHandles[handle]; !kept {
				removedHandles = append(removedHandles, orcapi.TerminalSessionProviderHandleTarget{
					Rank:          rank,
					BackendHandle: handle,
				})
			}
		}

		if len(newHandles) == 0 {
			db.NewTx0(func(tx *db.Transaction) {
				db.Exec(
					tx,
					`
						delete from terminal.sessions
						where id = :id
					`,
					db.Params{
						"id": sessionRow.Id,
					},
				)
			})
			if len(removedHandles) > 0 {
				terminalSessionKillHandlesBestEffort(info.Actor.Username, job, removedHandles)
			}
			return orcapi.TerminalSessionSaveResponse{
				SessionDeleted: true,
			}, nil
		}

		nextTitle := sessionRow.Title
		if request.Title.Present && strings.TrimSpace(request.Title.Value) != "" {
			nextTitle = strings.TrimSpace(request.Title.Value)
		}

		nextActiveTabId := oldState.ActiveTabId
		if request.ActiveTabId.Present {
			nextActiveTabId = strings.TrimSpace(request.ActiveTabId.Value)
		}

		encodedState, marshalErr := json.Marshal(terminalSessionState{
			ActiveTabId: nextActiveTabId,
			Tabs:        tabsRaw,
		})
		if marshalErr != nil {
			return orcapi.TerminalSessionSaveResponse{}, util.HttpErr(http.StatusInternalServerError, "failed to encode terminal session")
		}

		var updatedRow terminalSessionRow
		var updatedOk bool
		db.NewTx0(func(tx *db.Transaction) {
			updatedRow, updatedOk = db.Get[terminalSessionRow](
				tx,
				`
					update terminal.sessions
					set
						title = :title,
						state = :state,
						revision = revision + 1,
						updated_at = now(),
						last_accessed_at = now()
					where
						id = :id
						and revision = :revision
					returning
						id,
						job_id,
						provider_id,
						created_by,
						title,
						revision,
						state,
						created_at,
						updated_at,
						last_accessed_at
				`,
				db.Params{
					"id":       sessionRow.Id,
					"revision": sessionRow.Revision,
					"title":    nextTitle,
					"state":    encodedState,
				},
			)
		})
		if !updatedOk {
			return orcapi.TerminalSessionSaveResponse{}, util.HttpErr(http.StatusConflict, "terminal session has been modified")
		}

		if len(removedHandles) > 0 {
			terminalSessionKillHandlesBestEffort(info.Actor.Username, job, removedHandles)
		}

		detail := terminalSessionToDetail(updatedRow, job)
		return orcapi.TerminalSessionSaveResponse{
			SessionDeleted: false,
			Session:        &detail,
		}, nil
	})

	orcapi.JobsTerminalSessionConnect.Handler(func(info rpc.RequestInfo, request orcapi.TerminalSessionConnectRequest) (orcapi.TerminalSessionConnectResponse, *util.HttpError) {
		featureErr := coreutil.FeatureIsEnabled(info.Actor, fndapi.FeatureTerminalV2)
		if featureErr != nil {
			return orcapi.TerminalSessionConnectResponse{}, featureErr
		}

		sessionRow, job, err := terminalSessionLoadOwned(info.Actor, request.SessionId)
		if err != nil {
			return orcapi.TerminalSessionConnectResponse{}, err
		}

		provider := job.Specification.Product.Provider
		resp, callErr := InvokeProvider(
			provider,
			orcapi.JobsProviderTerminalSessionConnect,
			orcapi.TerminalSessionProviderConnectRequest{
				SessionId: sessionRow.Id,
				Job:       job,
				Username:  info.Actor.Username,
			},
			ProviderCallOpts{
				Username: util.OptValue(info.Actor.Username),
				Reason:   util.OptValue("open persistent terminal session"),
				Timeout:  util.OptValue(15 * time.Second),
			},
		)
		if callErr != nil {
			return orcapi.TerminalSessionConnectResponse{}, callErr
		}

		db.NewTx0(func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					update terminal.sessions
					set last_accessed_at = now()
					where id = :id
				`,
				db.Params{
					"id": sessionRow.Id,
				},
			)
		})

		domain, _ := ProviderDomain(provider)
		if resp.DomainOverride != "" {
			domain = resp.DomainOverride
		}

		return orcapi.TerminalSessionConnectResponse{
			ProviderDomain: domain,
			ProviderId:     provider,
			Token:          resp.Token,
			WsPath:         fmt.Sprintf("/ucloud/%s/terminal-ws", provider),
		}, nil
	})
}

func terminalSessionDeleteByJobIdBatch(b *db.Batch, jobResourceId ResourceId) {
	db.BatchExec(
		b,
		`
			delete from terminal.sessions
			where job_id = :job_id
		`,
		db.Params{
			"job_id": int64(jobResourceId),
		},
	)
}

func terminalSessionValidateJob(actor rpc.Actor, jobId string, rank int) (orcapi.Job, ResourceId, *util.HttpError) {
	parsedId := ResourceParseId(jobId)
	if parsedId <= 0 {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "invalid job id")
	}

	resc, _, _, err := ResourceRetrieveEx[orcapi.Job](
		actor,
		jobType,
		parsedId,
		orcapi.PermissionEdit,
		orcapi.ResourceFlags{
			IncludeProduct: true,
		},
	)
	if err != nil {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusNotFound, "permission denied or job not found (%v)", jobId)
	}

	isFolderShell := resc.Specification.Product.Category == "terminal"
	if isFolderShell {
		if resc.Status.State.IsFinal() {
			return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "folder shell is no longer active")
		}
		if rank != 0 {
			return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "invalid node rank")
		}
		return resc, parsedId, nil
	}

	if resc.Status.State != orcapi.JobStateRunning {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "job is not running")
	}

	app := resc.Status.ResolvedApplication
	if !app.Present || !app.Value.Invocation.Tool.Tool.Present {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "the job application is unavailable")
	}

	appBackend := app.Value.Invocation.Tool.Tool.Value.Description.Backend
	support, ok := SupportByProduct[orcapi.JobSupport](jobType, resc.Specification.Product)
	if !ok || !support.Has(jobFeatureTerminalByBackend[appBackend]) {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "terminal access is not supported by this provider")
	}

	if rank < 0 || (resc.Specification.Replicas > 0 && rank >= resc.Specification.Replicas) {
		return orcapi.Job{}, 0, util.HttpErr(http.StatusBadRequest, "invalid node rank")
	}

	return resc, parsedId, nil
}

func terminalSessionLoadOwned(actor rpc.Actor, sessionId string) (terminalSessionRow, orcapi.Job, *util.HttpError) {
	if strings.TrimSpace(sessionId) == "" {
		return terminalSessionRow{}, orcapi.Job{}, util.HttpErr(http.StatusBadRequest, "session id is required")
	}

	var sessionRow terminalSessionRow
	var found bool
	db.NewTx0(func(tx *db.Transaction) {
		sessionRow, found = db.Get[terminalSessionRow](
			tx,
			`
				select
					id,
					job_id,
					provider_id,
					created_by,
					title,
					revision,
					state,
					created_at,
					updated_at,
					last_accessed_at
				from terminal.sessions
				where
					id = :id
					and created_by = :username
			`,
			db.Params{
				"id":       sessionId,
				"username": actor.Username,
			},
		)
	})
	if !found {
		return terminalSessionRow{}, orcapi.Job{}, util.HttpErr(http.StatusNotFound, "terminal session not found")
	}

	job, _, err := terminalSessionValidateJob(actor, strconv.FormatInt(sessionRow.JobId, 10), 0)
	if err != nil {
		if err.StatusCode == http.StatusBadRequest || err.StatusCode == http.StatusNotFound {
			db.NewTx0(func(tx *db.Transaction) {
				db.Exec(
					tx,
					`
						delete from terminal.sessions
						where id = :id
					`,
					db.Params{
						"id": sessionRow.Id,
					},
				)
			})
		}
		return terminalSessionRow{}, orcapi.Job{}, err
	}

	return sessionRow, job, nil
}

func terminalSessionBuildTabMap(tabIndex int, rank int, replicas int, requestedTabTitle string, workDir string) (string, map[string]any) {
	tabId := "tab_" + util.RandomTokenNoTs(16)
	paneId := "pane_" + util.RandomTokenNoTs(16)
	handle := "uc_" + util.RandomTokenNoTs(12)
	paneTitle := "Shell"
	if replicas > 1 {
		paneTitle = fmt.Sprintf("Shell (Node %d)", rank+1)
	}
	tabTitle := strings.TrimSpace(requestedTabTitle)
	if tabTitle == "" {
		tabTitle = fmt.Sprintf("Tab %d", tabIndex)
	}

	paneMap := map[string]any{
		"id":            paneId,
		"rank":          rank,
		"title":         paneTitle,
		"titlePinned":   false,
		"backendHandle": handle,
		"createdAt":     fndapi.Timestamp(time.Now()),
	}
	if workDir != "" {
		paneMap["workDir"] = workDir
	}

	tabMap := map[string]any{
		"id":           tabId,
		"title":        tabTitle,
		"titlePinned":  false,
		"activePaneId": paneId,
		"layout": map[string]any{
			"kind":   "pane",
			"paneId": paneId,
		},
		"panes": []map[string]any{paneMap},
	}
	return tabId, tabMap
}

func terminalSessionAppendTabInDb(
	existing terminalSessionRow,
	job orcapi.Job,
	rank int,
	requestedTabTitle string,
	workDir string,
) (terminalSessionRow, *util.HttpError) {
	clampedRank := rank
	if clampedRank < 0 || (job.Specification.Replicas > 0 && clampedRank >= job.Specification.Replicas) {
		clampedRank = 0
	}

	var updatedRow terminalSessionRow
	var txErr *util.HttpError
	db.NewTx0(func(tx *db.Transaction) {
		currentRow, found := db.Get[terminalSessionRow](
			tx,
			`
				select
					id,
					job_id,
					provider_id,
					created_by,
					title,
					revision,
					state,
					created_at,
					updated_at,
					last_accessed_at
				from terminal.sessions
				where id = :id
				for update
			`,
			db.Params{
				"id": existing.Id,
			},
		)
		if !found {
			txErr = util.HttpErr(http.StatusNotFound, "terminal session not found")
			return
		}

		oldState := terminalSessionDecodeState(currentRow.State)
		var tabs []map[string]any
		_ = json.Unmarshal(oldState.Tabs, &tabs)

		tabId, newTab := terminalSessionBuildTabMap(len(tabs)+1, clampedRank, job.Specification.Replicas, requestedTabTitle, workDir)
		tabs = append(tabs, newTab)
		tabsBytes, marshalErr := json.Marshal(tabs)
		if marshalErr != nil {
			txErr = util.HttpErr(http.StatusInternalServerError, "failed to encode terminal tabs")
			return
		}

		encodedState, marshalErr := json.Marshal(terminalSessionState{
			ActiveTabId: tabId,
			Tabs:        tabsBytes,
		})
		if marshalErr != nil {
			txErr = util.HttpErr(http.StatusInternalServerError, "failed to encode terminal session")
			return
		}

		var ok bool
		updatedRow, ok = db.Get[terminalSessionRow](
			tx,
			`
				update terminal.sessions
				set
					state = :state,
					revision = revision + 1,
					updated_at = now(),
					last_accessed_at = now()
				where id = :id
				returning
					id,
					job_id,
					provider_id,
					created_by,
					title,
					revision,
					state,
					created_at,
					updated_at,
					last_accessed_at
			`,
			db.Params{
				"id":    currentRow.Id,
				"state": encodedState,
			},
		)
		if !ok {
			txErr = util.HttpErr(http.StatusNotFound, "terminal session not found")
		}
	})
	if txErr != nil {
		return terminalSessionRow{}, txErr
	}
	return updatedRow, nil
}

func terminalSessionCreateInDb(username string, job orcapi.Job, jobResourceId ResourceId, requestedTitle string, rank int, workDir string) terminalSessionRow {
	clampedRank := rank
	if clampedRank < 0 || (job.Specification.Replicas > 0 && clampedRank >= job.Specification.Replicas) {
		clampedRank = 0
	}

	return db.NewTx(func(tx *db.Transaction) terminalSessionRow {
		countRow, _ := db.Get[struct{ Cnt int }](
			tx,
			`
				select count(*) as cnt
				from terminal.sessions
				where
					created_by = :username
					and job_id = :job_id
			`,
			db.Params{
				"username": username,
				"job_id":   int64(jobResourceId),
			},
		)

		isFolderShell := job.Specification.Product.Category == "terminal"
		title := strings.TrimSpace(requestedTitle)
		firstTabTitle := ""
		if isFolderShell {
			firstTabTitle = title
			title = fmt.Sprintf("File Shell (%s)", job.Specification.Product.Provider)
		} else if title == "" {
			title = fmt.Sprintf("Session %d", countRow.Cnt+1)
		}

		sessionId := "ts_" + util.RandomTokenNoTs(16)
		tabId, firstTab := terminalSessionBuildTabMap(1, clampedRank, job.Specification.Replicas, firstTabTitle, workDir)
		initialTabs, _ := json.Marshal([]map[string]any{firstTab})
		stateBytes, _ := json.Marshal(terminalSessionState{
			ActiveTabId: tabId,
			Tabs:        initialTabs,
		})

		row, _ := db.Get[terminalSessionRow](
			tx,
			`
				insert into terminal.sessions(id, job_id, provider_id, created_by, title, state)
				values (:id, :job_id, :provider_id, :created_by, :title, :state)
				returning
					id,
					job_id,
					provider_id,
					created_by,
					title,
					revision,
					state,
					created_at,
					updated_at,
					last_accessed_at
			`,
			db.Params{
				"id":          sessionId,
				"job_id":      int64(jobResourceId),
				"provider_id": job.Specification.Product.Provider,
				"created_by":  username,
				"title":       title,
				"state":       stateBytes,
			},
		)
		return row
	})
}

func terminalSessionDecodeState(raw []byte) terminalSessionState {
	state := terminalSessionState{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &state)
	}
	if len(state.Tabs) == 0 || string(state.Tabs) == "null" {
		state.Tabs = json.RawMessage("[]")
	}
	return state
}

func terminalSessionExtractHandles(tabsRaw json.RawMessage, replicas int, validate bool) (map[string]int, *util.HttpError) {
	var tabs []terminalSessionTabHandles
	unmarshalErr := json.Unmarshal(tabsRaw, &tabs)
	if unmarshalErr != nil {
		if validate {
			return nil, util.HttpErr(http.StatusBadRequest, "invalid terminal tabs payload")
		}
		return map[string]int{}, nil
	}

	handles := map[string]int{}
	for _, tab := range tabs {
		for _, pane := range tab.Panes {
			handle := strings.TrimSpace(pane.BackendHandle)
			if validate {
				if !orcapi.TerminalValidateHandle(handle) {
					return nil, util.HttpErr(http.StatusBadRequest, "invalid terminal backend handle")
				}
				if _, dup := handles[handle]; dup {
					return nil, util.HttpErr(http.StatusBadRequest, "duplicate terminal backend handle")
				}
				if pane.Rank < 0 || (replicas > 0 && pane.Rank >= replicas) {
					return nil, util.HttpErr(http.StatusBadRequest, "invalid node rank")
				}
			}
			if handle != "" {
				handles[handle] = pane.Rank
			}
		}
	}
	return handles, nil
}

func terminalSessionFormatJobTitle(name string, jobId string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed != "" {
		return trimmed
	}
	return fmt.Sprintf("Job %s", jobId)
}

func terminalSessionFormatAppTitle(groupTitle string, flavorName string, appTitle string, appName string) string {
	group := strings.TrimSpace(groupTitle)
	flavor := strings.TrimSpace(flavorName)
	if group != "" {
		if flavor != "" && !strings.EqualFold(flavor, "default") {
			return group + " " + flavor
		}
		return group
	}
	title := strings.TrimSpace(appTitle)
	if title != "" {
		return title
	}
	return appName
}

func terminalSessionToDetail(sessionRow terminalSessionRow, job orcapi.Job) orcapi.TerminalSessionDetail {
	state := terminalSessionDecodeState(sessionRow.State)

	groupTitle := ""
	flavorName := ""
	appTitle := ""
	if job.Status.ResolvedApplication.Present {
		meta := job.Status.ResolvedApplication.Value.Metadata
		groupTitle = meta.Group.Specification.Title
		flavorName = meta.FlavorName.Value
		appTitle = meta.Title
	}

	isFolderShell := job.Specification.Product.Category == "terminal"
	jobTitle := terminalSessionFormatJobTitle(job.Specification.Name, job.Id)
	formattedAppTitle := terminalSessionFormatAppTitle(groupTitle, flavorName, appTitle, job.Specification.Application.Name)
	if isFolderShell {
		jobTitle = fmt.Sprintf("File Shell (%s)", sessionRow.ProviderId)
		formattedAppTitle = "File Shell"
	}

	return orcapi.TerminalSessionDetail{
		Id:               sessionRow.Id,
		JobId:            job.Id,
		JobTitle:         jobTitle,
		ApplicationName:  job.Specification.Application.Name,
		ApplicationTitle: formattedAppTitle,
		ProviderId:       sessionRow.ProviderId,
		IsFolderShell:    isFolderShell,
		Replicas:         job.Specification.Replicas,
		Title:            sessionRow.Title,
		ActiveTabId:      state.ActiveTabId,
		Revision:         sessionRow.Revision,
		CreatedAt:        fndapi.Timestamp(sessionRow.CreatedAt),
		UpdatedAt:        fndapi.Timestamp(sessionRow.UpdatedAt),
		LastAccessedAt:   fndapi.Timestamp(sessionRow.LastAccessedAt),
		Tabs:             state.Tabs,
	}
}

func terminalSessionKillHandlesBestEffort(username string, job orcapi.Job, handles []orcapi.TerminalSessionProviderHandleTarget) {
	provider := job.Specification.Product.Provider
	_, err := InvokeProvider(
		provider,
		orcapi.JobsProviderTerminalKillHandles,
		orcapi.TerminalSessionProviderKillHandlesRequest{
			Job:     job,
			Handles: handles,
		},
		ProviderCallOpts{
			Username: util.OptValue(username),
			Reason:   util.OptValue("terminate persistent terminal sub-session"),
			Timeout:  util.OptValue(10 * time.Second),
		},
	)
	if err != nil {
		log.Warn("Failed to terminate terminal handles on provider %s for job %s: %v", provider, job.Id, err)
	}
}
