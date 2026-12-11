package controller

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	cfg "ucloud.dk/pkg/config"
	gw "ucloud.dk/pkg/gateway"
	"ucloud.dk/pkg/ipc"
	db "ucloud.dk/shared/pkg/database"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"

	anyascii "github.com/anyascii/go"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"

	ws "github.com/gorilla/websocket"
	fnd "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/util"
)

var Jobs JobsService

type JobsService struct {
	Submit                   func(request orcapi.Job) (util.Option[string], *util.HttpError)
	OnUpdatedLabels          func(request orcapi.Job) *util.HttpError
	Terminate                func(request JobTerminateRequest) *util.HttpError
	Suspend                  func(request orcapi.Job) *util.HttpError
	Unsuspend                func(request orcapi.Job) *util.HttpError
	Extend                   func(request orcapi.JobsProviderExtendRequestItem) *util.HttpError
	RetrieveProducts         func() []orcapi.JobSupport
	Follow                   func(session *FollowJobSession)
	HandleShell              func(session *ShellSession, cols, rows int)
	OpenTerminalMux          func(ctx context.Context, job *orcapi.Job, rank int) (*TerminalMuxTransport, *util.HttpError)
	KillTerminalHandles      func(job *orcapi.Job, rank int, handles []string) *util.HttpError
	OpenFolderTerminal       func(ctx context.Context, owner orcapi.ResourceOwner, folder string) (orcapi.TerminalSessionProviderOpenFolderResponse, *util.HttpError)
	OnTerminalActivity       func(job *orcapi.Job, kind TerminalActivityKind)
	OpenWebSession           func(job *orcapi.Job, sessionType orcapi.InteractiveSessionType, rank int, target util.Option[string]) (ConfiguredWebSessionResult, *util.HttpError)
	InspectWebSession        func(job *orcapi.Job, rank int, suffix string, target cfg.HostInfo, tls bool) WebSessionDiagnostics
	RequestDynamicParameters func(owner orcapi.ResourceOwner, app *orcapi.Application) []orcapi.ApplicationParameter
	RenderInvocation         func(job *orcapi.Job) (string, *util.HttpError)
	HandleBuiltInVnc         func(job *orcapi.Job, rank int, conn *ws.Conn)
	AttachResource           func(job *orcapi.Job, resource orcapi.AppParameterValue) (orcapi.AppParameterValue, *util.HttpError)
	DetachResource           func(job *orcapi.Job, resource orcapi.AppParameterValue) *util.HttpError

	PublicIPs         PublicIPService
	Ingresses         IngressService
	Licenses          LicenseService
	PrivateNetworks   PrivateNetworkService
	PrivateNetworkIps PrivateNetworkIpService
	Services          ServiceService
}

type PublicIPService struct {
	Create           func(ip *orcapi.PublicIp) *util.HttpError
	Delete           func(ip *orcapi.PublicIp) *util.HttpError
	OnUpdatedLabels  func(ip *orcapi.PublicIp) *util.HttpError
	RetrieveProducts func() []orcapi.PublicIpSupport
}

type LicenseService struct {
	Create           func(license *orcapi.License) *util.HttpError
	Delete           func(license *orcapi.License) *util.HttpError
	OnUpdatedLabels  func(license *orcapi.License) *util.HttpError
	RetrieveProducts func() []orcapi.LicenseSupport
}

type IngressService struct {
	Create           func(ingress *orcapi.Ingress) *util.HttpError
	Delete           func(ingress *orcapi.Ingress) *util.HttpError
	OnUpdatedLabels  func(ingress *orcapi.Ingress) *util.HttpError
	RetrieveProducts func() []orcapi.IngressSupport
	SetTarget        func(request orcapi.IngressesProviderSetTargetRequest) *util.HttpError
}

type PrivateNetworkService struct {
	Create           func(network *orcapi.PrivateNetwork) *util.HttpError
	Delete           func(network *orcapi.PrivateNetwork) *util.HttpError
	OnUpdatedLabels  func(network *orcapi.PrivateNetwork) *util.HttpError
	RetrieveProducts func() []orcapi.PrivateNetworkSupport
}

type PrivateNetworkIpService struct {
	Create           func(ip *orcapi.PrivateNetworkIp) *util.HttpError
	Delete           func(ip *orcapi.PrivateNetworkIp) *util.HttpError
	OnUpdatedLabels  func(ip *orcapi.PrivateNetworkIp) *util.HttpError
	RetrieveProducts func() []orcapi.PrivateNetworkIpSupport
}

type ServiceService struct {
	Create           func(service *orcapi.Service) *util.HttpError
	Delete           func(service *orcapi.Service) *util.HttpError
	Update           func(request orcapi.ServicesProviderUpdateRequest) *util.HttpError
	UpdateMembers    func(request orcapi.ServicesProviderUpdateMembersRequest) *util.HttpError
	OnUpdatedLabels  func(service *orcapi.Service) *util.HttpError
	UpdateAcl        func(service *orcapi.Service) *util.HttpError
	RetrieveProducts func() []orcapi.ServiceSupport
}

type ConfiguredWebSessionResult struct {
	Endpoints []ConfiguredWebEndpoint
}

type ConfiguredWebEndpoint struct {
	Host         cfg.HostInfo
	TargetDomain string
	Flags        RegisteredIngressFlags
	IsPublic     bool
	TLS          bool
}

type ConfiguredWebIngress struct {
	IsPublic     bool
	TargetDomain string
	TLS          bool
}

type FollowJobSession struct {
	Id       string
	Alive    *bool
	Job      *orcapi.Job
	EmitLogs func(rank int, stdout, stderr, channel util.Option[string])
}

type ShellSession struct {
	Alive          bool
	Folder         string
	Job            *orcapi.Job
	Rank           int
	InputEvents    chan ShellEvent
	EmitData       func(data []byte)
	UCloudUsername string
}

type ShellEvent struct {
	Type ShellEventType
	ShellEventInput
	ShellEventResize
	ShellEventTerminate
}

type ShellEventInput struct {
	Data string
}

type ShellEventResize struct {
	Cols int
	Rows int
}

type ShellEventTerminate struct{}

type ShellEventType string

const (
	ShellEventTypeInit      ShellEventType = "initialize"
	ShellEventTypeInput     ShellEventType = "input"
	ShellEventTypeResize    ShellEventType = "resize"
	ShellEventTypeTerminate ShellEventType = "terminate"
)

type JobTerminateRequest struct {
	Job                  *orcapi.Job
	IsCleanup            bool
	SkipResourceDeletion bool
}

func validateFileMountPathsOnSubmission(job *orcapi.Job) *util.HttpError {
	fileMounts := make([]orcapi.AppParameterValue, 0, len(job.Specification.Parameters)+len(job.Specification.Resources))

	for _, value := range job.Specification.Parameters {
		if value.Type == orcapi.AppParameterValueTypeFile {
			fileMounts = append(fileMounts, value)
		}
	}

	for _, value := range job.Specification.Resources {
		if value.Type == orcapi.AppParameterValueTypeFile {
			fileMounts = append(fileMounts, value)
		}
	}

	ok, reason := orcapi.ValidateExplicitFileMountPaths(fileMounts)
	if !ok {
		return util.HttpErr(http.StatusBadRequest, "%s", reason)
	}

	return nil
}

var (
	metricJobsSubmitted = promauto.NewCounter(prometheus.CounterOpts{
		Namespace: "ucloud_im",
		Subsystem: "jobs",
		Name:      "submitted",
		Help:      "The total number of jobs submitted correctly to the UCloud/IM",
	})

	metricJobsInQueue = promauto.NewGauge(prometheus.GaugeOpts{
		Namespace: "ucloud_im",
		Subsystem: "jobs",
		Name:      "in_queue",
		Help:      "The number of jobs currently in queue, registered by UCloud/IM",
	})

	metricJobsRunning = promauto.NewGauge(prometheus.GaugeOpts{
		Namespace: "ucloud_im",
		Subsystem: "jobs",
		Name:      "running",
		Help:      "The number of jobs currently running, registered by UCloud/IM",
	})

	metricJobsSuspended = promauto.NewGauge(prometheus.GaugeOpts{
		Namespace: "ucloud_im",
		Subsystem: "jobs",
		Name:      "suspended",
		Help:      "The number of jobs currently suspended, registered by UCloud/IM",
	})
)

func privateNetworkMergeAcl(
	current orcapi.ResourcePermissions,
	deleted []orcapi.AclEntity,
	added []orcapi.ResourceAclEntry,
) orcapi.ResourcePermissions {
	current.Others = slices.DeleteFunc(current.Others, func(entry orcapi.ResourceAclEntry) bool {
		return slices.Contains(deleted, entry.Entity)
	})

	for _, toAdd := range added {
		found := false

		for i := range current.Others {
			entry := &current.Others[i]
			if entry.Entity == toAdd.Entity {
				for _, perm := range toAdd.Permissions {
					entry.Permissions = orcapi.PermissionsAdd(entry.Permissions, perm)
				}
				found = true
				break
			}
		}

		if !found {
			current.Others = append(current.Others, toAdd)
		}
	}

	return current
}

func initJobs() {
	if RunsServerCode() {
		jobsIpcServer()
	}

	wsUpgrader := ws.Upgrader{
		ReadBufferSize:  1024 * 4,
		WriteBufferSize: 1024 * 4,

		// The binary sub-protocol is needed to support VNC handled directly by the IM
		Subprotocols: []string{"binary"},
	}
	wsUpgrader.CheckOrigin = func(r *http.Request) bool { return true }

	if RunsUserCode() {
		orcapi.JobsProviderRenderInvocation.Handler(func(info rpc.RequestInfo, request orcapi.JobsProviderRenderInvocationRequest) (orcapi.JobsProviderRenderInvocationResponse, *util.HttpError) {
			job := request.Job
			if !job.Status.ResolvedApplication.Present || !job.Status.ResolvedProduct.Present || Jobs.RenderInvocation == nil {
				return orcapi.JobsProviderRenderInvocationResponse{}, util.HttpErr(http.StatusBadRequest, "invocation preview is not available")
			}
			if err := validateFileMountPathsOnSubmission(&job); err != nil {
				return orcapi.JobsProviderRenderInvocationResponse{}, err
			}
			script, err := Jobs.RenderInvocation(&job)
			return orcapi.JobsProviderRenderInvocationResponse{Script: script}, err
		})

		orcapi.JobsProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Job]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var errors []*util.HttpError
			var providerIds []fnd.FindByStringId

			for _, item := range request.Items {
				if item.Specification.Application.Name == "unknown" {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "Invalid application specified"))
					continue
				}

				if err := validateFileMountPathsOnSubmission(&item); err != nil {
					errors = append(errors, err)
					providerIds = append(providerIds, fnd.FindByStringId{})
					continue
				}

				JobTrackNew(item)

				providerGeneratedId, err := Jobs.Submit(item)

				if providerGeneratedId.IsSet() && err == nil {
					providerIds = append(providerIds, fnd.FindByStringId{Id: providerGeneratedId.Get()})
				} else {
					providerIds = append(providerIds, fnd.FindByStringId{})
				}

				if err != nil {
					copied := item
					copied.Status.State = orcapi.JobStateFailure
					JobTrackNew(copied)
					errors = append(errors, err)
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[fnd.FindByStringId]{}, errors[0]
			} else {
				metricJobsSubmitted.Inc()
				var response fnd.BulkResponse[fnd.FindByStringId]
				response.Responses = providerIds
				return response, nil
			}
		})

		orcapi.JobsProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.Job]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				job := item.Resource
				job.Permissions.Value = privateNetworkMergeAcl(job.Permissions.Value, item.Deleted, item.Added)

				JobTrackNew(job)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.JobsProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Job]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.OnUpdatedLabels
				if fn != nil {
					err := fn(item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				JobTrackNew(item)
			}

			return util.Empty{}, nil
		})

		orcapi.JobsProviderTerminate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Job]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError

			for _, item := range request.Items {
				err := Jobs.Terminate(JobTerminateRequest{Job: &item})

				if err != nil {
					errors = append(errors, err)
				}
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				for i := 0; i < len(request.Items); i++ {
					response.Responses = append(response.Responses, util.Empty{})
				}

				return response, nil
			}
		})

		orcapi.JobsProviderSuspend.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.JobsProviderSuspendRequestItem]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError

			for _, item := range request.Items {
				err := Jobs.Suspend(item.Job)

				if err != nil {
					errors = append(errors, err)
				}
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				for i := 0; i < len(request.Items); i++ {
					response.Responses = append(response.Responses, util.Empty{})
				}

				return response, nil
			}
		})

		orcapi.JobsProviderUnsuspend.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.JobsProviderUnsuspendRequestItem]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError

			for _, item := range request.Items {
				err := Jobs.Unsuspend(item.Job)

				if err != nil {
					errors = append(errors, err)
				}
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				for i := 0; i < len(request.Items); i++ {
					response.Responses = append(response.Responses, util.Empty{})
				}

				return response, nil
			}
		})

		orcapi.JobsProviderExtend.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.JobsProviderExtendRequestItem]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError

			for _, item := range request.Items {
				err := Jobs.Extend(item)

				if err != nil {
					errors = append(errors, err)
				}
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				for i := 0; i < len(request.Items); i++ {
					response.Responses = append(response.Responses, util.Empty{})
				}

				return response, nil
			}
		})

		orcapi.JobsProviderOpenInteractiveSession.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.JobsProviderOpenInteractiveSessionRequestItem]) (fnd.BulkResponse[orcapi.OpenSession], *util.HttpError) {
			var errors []*util.HttpError
			var responses []orcapi.OpenSession

			for _, item := range request.Items {
				switch item.SessionType {
				case orcapi.InteractiveSessionTypeShell:
					jobCleanupShellSessions()

					shellSessionsMutex.Lock()
					tok := util.RandomToken(32)
					shellSessions[tok] = &ShellSession{Alive: true, Job: &item.Job, Rank: item.Rank, UCloudUsername: info.Actor.Username}
					shellSessionsMutex.Unlock()
					responses = append(
						responses,
						orcapi.OpenSessionShell(item.Job.Id, item.Rank, tok, cfg.Provider.Hosts.SelfPublic.ToWebSocketUrl()),
					)

				case orcapi.InteractiveSessionTypeVnc:
					fallthrough
				case orcapi.InteractiveSessionTypeWeb:
					isVnc := item.SessionType == orcapi.InteractiveSessionTypeVnc

					targetResult, err := Jobs.OpenWebSession(&item.Job, item.SessionType, item.Rank, item.Target)
					if err != nil {
						errors = append(errors, err)
					} else {
						endpoints := targetResult.Endpoints
						for i := range endpoints {
							if endpoints[i].Flags == 0 {
								if isVnc {
									endpoints[i].Flags = RegisteredIngressFlagsVnc
								} else {
									endpoints[i].Flags = RegisteredIngressFlagsWeb
								}
							}
						}

						redirect, err := IngressRegisterEndpointsWithJob(&item.Job, item.Rank, item.Target, endpoints)
						if err != nil {
							errors = append(errors, err)
						} else {
							if isVnc {
								password := item.Job.Status.ResolvedApplication.Value.Invocation.Vnc.Value.Password

								responses = append(
									responses,
									orcapi.OpenSessionVnc(item.Job.Id, item.Rank, redirect, password, ""),
								)
							} else {
								responses = append(
									responses,
									orcapi.OpenSessionWeb(item.Job.Id, item.Rank, redirect, ""),
								)
							}
						}
					}

				default:
					errors = append(errors, &util.HttpError{
						StatusCode: http.StatusBadRequest,
						Why:        "Not implemented",
					})
				}
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[orcapi.OpenSession]{}, errors[0]
			} else {
				var response fnd.BulkResponse[orcapi.OpenSession]
				response.Responses = responses

				return response, nil
			}
		})

		orcapi.JobsProviderOpenTerminalInFolder.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.JobsOpenTerminalInFolderRequestItem]) (fnd.BulkResponse[orcapi.OpenSession], *util.HttpError) {
			var errors []*util.HttpError
			var responses []orcapi.OpenSession

			for _, item := range request.Items {
				jobCleanupShellSessions()

				shellSessionsMutex.Lock()
				tok := util.RandomToken(32)
				shellSessions[tok] = &ShellSession{Alive: true, Folder: item.Folder, UCloudUsername: info.Actor.Username}
				shellSessionsMutex.Unlock()
				responses = append(
					responses,
					orcapi.OpenSessionShell(item.Folder, 0, tok, cfg.Provider.Hosts.SelfPublic.ToWebSocketUrl()),
				)
			}

			if len(errors) > 0 {
				return fnd.BulkResponse[orcapi.OpenSession]{}, errors[0]
			} else {
				var response fnd.BulkResponse[orcapi.OpenSession]
				response.Responses = responses
				return response, nil
			}
		})

		type shellRequest struct {
			Type              string `json:"type"`
			SessionIdentifier string `json:"sessionIdentifier,omitempty"`
			Cols              int    `json:"cols,omitempty"`
			Rows              int    `json:"rows,omitempty"`
			Data              string `json:"data,omitempty"`
		}
		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/websocket", cfg.Provider.Id),
			func(writer http.ResponseWriter, request *http.Request) {
				if ok := checkEnvoySecret(writer, request); !ok {
					return
				}

				conn, err := wsUpgrader.Upgrade(writer, request, nil)
				defer util.SilentCloseIfOk(conn, err)
				if err != nil {
					log.Info("Expected a websocket connection, but couldn't upgrade: %v", err)
					return
				}

				connMutex := sync.Mutex{}

				var session *ShellSession = nil

				go func() {
					timeout := 30
					for util.IsAlive {
						if session != nil && !session.Alive {
							_ = conn.Close()
							break
						}

						if timeout <= 0 && session == nil {
							_ = conn.Close()
							break
						}

						time.Sleep(1 * time.Second)
						timeout--
					}
				}()

				for util.IsAlive {
					if session != nil && !session.Alive {
						break
					}

					messageType, data, err := conn.ReadMessage()
					if err != nil {
						break
					}

					if messageType != ws.TextMessage {
						log.Info("Only handling text messages but got a %v", messageType)
						continue
					}

					requestMessage := WebSocketRequest{}
					err = json.Unmarshal(data, &requestMessage)
					if err != nil {
						log.Info("Failed to unmarshal websocket message: %v", err)
						break
					}

					req := shellRequest{}
					err = json.Unmarshal(requestMessage.Payload, &req)
					if err != nil {
						log.Info("Failed to unmarshal follow message: %v", err)
						break
					}

					if session == nil {
						if req.Type == "initialize" {
							shellSessionsMutex.Lock()
							s, ok := shellSessions[req.SessionIdentifier]
							session = s
							shellSessionsMutex.Unlock()
							if !ok || session == nil {
								log.Info("Bad session")
								break
							}

							session.InputEvents = make(chan ShellEvent)
							session.EmitData = func(data []byte) {
								if session.Alive {
									msg := map[string]string{
										"type": "data",
										"data": string(data),
									}
									asJson, _ := json.Marshal(msg)

									connMutex.Lock()
									_ = conn.WriteJSON(WebSocketResponseMessage{
										Type:     "message",
										StreamId: requestMessage.StreamId,
										Payload:  asJson,
									})
									connMutex.Unlock()
								}
							}

							go func() {
								Jobs.HandleShell(session, req.Cols, req.Rows)
								session.Alive = false
							}()

							connMutex.Lock()
							_ = conn.WriteJSON(WebSocketResponseMessage{
								Type:     "message",
								StreamId: requestMessage.StreamId,
								Payload:  json.RawMessage(`{"type":"initialize"}`),
							})
							connMutex.Unlock()
						}
						continue
					} else {
						switch req.Type {
						case "initialize":
							fallthrough
						case "resize":
							session.InputEvents <- ShellEvent{
								Type: ShellEventTypeResize,
								ShellEventResize: ShellEventResize{
									Cols: req.Cols,
									Rows: req.Rows,
								},
							}

						case "input":
							session.InputEvents <- ShellEvent{
								Type: ShellEventTypeInput,
								ShellEventInput: ShellEventInput{
									Data: req.Data,
								},
							}
						}

						connMutex.Lock()
						_ = conn.WriteJSON(WebSocketResponseMessage{
							Type:     "message",
							StreamId: requestMessage.StreamId,
							Payload:  json.RawMessage(`{"type":"ack"}`),
						})
						connMutex.Unlock()
					}
				}

				if session != nil {
					session.Alive = false
				}
			},
		)

		followCall := fmt.Sprintf("jobs.provider.%v.follow", cfg.Provider.Id)
		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/jobs.provider.%v/websocket", cfg.Provider.Id),
			func(writer http.ResponseWriter, request *http.Request) {
				conn, err := HttpUpgradeToWebSocketAuthenticated(writer, request)
				defer util.SilentCloseIfOk(conn, err)
				if err != nil {
					log.Debug("Expected a websocket connection, but couldn't upgrade: %v", err)
					return
				}

				connMutex := sync.Mutex{}
				sendMessage := func(message any) error {
					connMutex.Lock()
					err := conn.WriteJSON(message)
					connMutex.Unlock()
					return err
				}

				alive := true
				for util.IsAlive {
					messageType, data, err := conn.ReadMessage()
					if err != nil {
						break
					}

					if messageType != ws.TextMessage {
						log.Debug("Only handling text messages but got a %v", messageType)
						continue
					}

					requestMessage := WebSocketRequest{}
					err = json.Unmarshal(data, &requestMessage)
					if err != nil {
						log.Info("Failed to unmarshal websocket message: %v", err)
						break
					}

					if requestMessage.Call != followCall {
						log.Info("Unexpected call on stream: %v", requestMessage.Call)
						break
					}

					followRequest := jobsProviderFollowRequest{}
					err = json.Unmarshal(requestMessage.Payload, &followRequest)
					if err != nil {
						log.Info("Failed to unmarshal follow message: %v", err)
						break
					}

					switch followRequest.Type {
					case jobsProviderFollowRequestTypeInit:
						session := jobCreateFollowSession(requestMessage.StreamId, sendMessage, &alive, followRequest.Job)
						go func() {
							Jobs.Follow(session)
							*session.Alive = false

							dummy := jobsProviderFollowResponse{
								StreamId: session.Id,
								Rank:     0,
								Stdout:   util.Option[string]{},
								Stderr:   util.Option[string]{},
							}
							dummyData, _ := json.Marshal(dummy)
							_ = sendMessage(WebSocketResponseFin{
								Type:     "response",
								Status:   http.StatusOK,
								StreamId: requestMessage.StreamId,
								Payload:  dummyData,
							})
						}()

						go func() {
							for util.IsAlive && alive {
								_ = sendMessage(map[string]string{"ping": "pong"})
								time.Sleep(30 * time.Second)
							}
						}()

					case jobsProviderFollowRequestTypeCancel:
						followSessionsMutex.Lock()
						session, ok := followSessions[followRequest.StreamId]
						if ok {
							*session.Alive = false
							followSessionsMutex.Unlock()

							dummy := jobsProviderFollowResponse{
								StreamId: session.Id,
								Rank:     0,
								Stdout:   util.Option[string]{},
								Stderr:   util.Option[string]{},
							}
							dummyData, _ := json.Marshal(dummy)
							_ = sendMessage(WebSocketResponseFin{
								Type:     "response",
								Status:   http.StatusOK,
								StreamId: requestMessage.StreamId,
								Payload:  dummyData,
							})
						} else {
							followSessionsMutex.Unlock()
						}
					}
				}

				alive = false
			},
		)

		orcapi.JobsProviderRequestDynamicParameters.Handler(func(info rpc.RequestInfo, request orcapi.JobsProviderRequestDynamicParametersRequest) (orcapi.JobsProviderRequestDynamicParametersResponse, *util.HttpError) {
			fn := Jobs.RequestDynamicParameters

			var resp []orcapi.ApplicationParameter
			if fn != nil {
				resp = fn(request.Owner, &request.Application)
			}

			if resp == nil {
				resp = []orcapi.ApplicationParameter{}
			}

			return orcapi.JobsProviderRequestDynamicParametersResponse{Parameters: resp}, nil
		})

		orcapi.JobsProviderAttachResource.Handler(func(info rpc.RequestInfo, request orcapi.JobsProviderAttachResourceRequest) (orcapi.AppParameterValue, *util.HttpError) {
			if !RunsServerCode() {
				return orcapi.AppParameterValue{}, util.HttpErr(http.StatusBadRequest, "operation not supported")
			}

			fn := Jobs.AttachResource
			if fn == nil {
				return orcapi.AppParameterValue{}, util.HttpErr(http.StatusBadRequest, "operation not supported")
			}

			currentJob := request.Job
			trackedJob, ok := JobRetrieve(request.Job.Id)
			if ok {
				currentJob = *trackedJob
			}

			attached, err := fn(&currentJob, request.Resource)
			if err != nil {
				return orcapi.AppParameterValue{}, err
			}

			afterJob := currentJob
			reloaded, reloadedOk := JobRetrieve(currentJob.Id)
			if reloadedOk {
				afterJob = *reloaded
			}

			alreadyPresent := false
			for _, existing := range afterJob.Specification.Resources {
				if existing.Equal(attached) {
					alreadyPresent = true
					break
				}
			}
			if !alreadyPresent {
				afterJob.Specification.Resources = append(slices.Clone(afterJob.Specification.Resources), attached)
				PrivateNetworkSyncAssignedIps(&afterJob)
				JobTrackNew(afterJob)
				_ = JobTrackRawUpdates([]orcapi.ResourceUpdateAndId[orcapi.JobUpdate]{
					{
						Id: afterJob.Id,
						Update: orcapi.JobUpdate{
							ResourceList: util.OptValue(afterJob.Specification.Resources),
						},
					},
				})
			}

			return attached, nil
		})

		orcapi.JobsProviderDetachResource.Handler(func(info rpc.RequestInfo, request orcapi.JobsProviderDetachResourceRequest) (util.Empty, *util.HttpError) {
			fn := Jobs.DetachResource
			if fn == nil {
				return util.Empty{}, util.HttpErr(http.StatusBadRequest, "operation not supported")
			}

			currentJob := request.Job
			trackedJob, ok := JobRetrieve(request.Job.Id)
			if ok {
				currentJob = *trackedJob
			}

			err := fn(&currentJob, request.Resource)
			if err != nil {
				return util.Empty{}, err
			}

			afterJob := currentJob
			reloaded, reloadedOk := JobRetrieve(currentJob.Id)
			if reloadedOk {
				afterJob = *reloaded
			}

			newResources := make([]orcapi.AppParameterValue, 0, len(afterJob.Specification.Resources))
			changed := false
			for _, resc := range afterJob.Specification.Resources {
				matches := resc.Equal(request.Resource)
				if !matches && resc.Type == orcapi.AppParameterValueTypeFile && request.Resource.Type == orcapi.AppParameterValueTypeFile {
					samePath := filepath.Clean("/"+strings.TrimLeft(resc.Path, "/")) == filepath.Clean("/"+strings.TrimLeft(request.Resource.Path, "/"))
					reqMountPath := strings.TrimSpace(request.Resource.MountPath)
					rescMountPath := strings.TrimSpace(resc.MountPath)
					sameMountPath := false
					if reqMountPath != "" && rescMountPath != "" {
						sameMountPath = filepath.Clean(rescMountPath) == filepath.Clean(reqMountPath)
					} else if reqMountPath == "" {
						sameMountPath = rescMountPath == "" || strings.HasPrefix(filepath.Clean(rescMountPath), "/mnt/ucloud/")
					}
					matches = samePath && sameMountPath
				}
				if matches {
					changed = true
					continue
				}
				newResources = append(newResources, resc)
			}

			switch request.Resource.Type {
			case orcapi.AppParameterValueTypeIngress:
				link := LinkRetrieve(request.Resource.Id)
				if link.Id != "" {
					link.Status.BoundTo = util.RemoveFirst(link.Status.BoundTo, afterJob.Id)
					LinkTrack(link)
				}

			case orcapi.AppParameterValueTypeNetwork:
				ip, ok := PublicIpRetrieve(request.Resource.Id)
				if ok {
					ip.Status.BoundTo = util.RemoveFirst(ip.Status.BoundTo, afterJob.Id)
					PublicIpTrackNew(*ip)
				}

			case orcapi.AppParameterValueTypeLicense:
				license, ok := LicenseRetrieveInstance(request.Resource.Id)
				if ok {
					license.Status.BoundTo = util.RemoveFirst(license.Status.BoundTo, afterJob.Id)
					LicenseTrack(*license)
				}
			}

			if changed {
				afterJob.Specification.Resources = newResources
				JobTrackNew(afterJob)
				_ = JobTrackRawUpdates([]orcapi.ResourceUpdateAndId[orcapi.JobUpdate]{
					{
						Id: afterJob.Id,
						Update: orcapi.JobUpdate{
							ResourceList: util.OptValue(newResources),
						},
					},
				})
			}

			return util.Empty{}, nil
		})

		orcapi.PublicIpsProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PublicIp]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var errors []*util.HttpError
			var providerIds []fnd.FindByStringId

			lockInfo := ResourceLockInfo{}
			for _, item := range request.Items {
				lockInfo = RetrieveResourceLockInfo(item.Resource, item.Specification.Product)
				if lockInfo.Locked {
					return fnd.BulkResponse[fnd.FindByStringId]{}, util.HttpErr(http.StatusPaymentRequired, "%s", MakeInsufficientFundsMessage(lockInfo, item.Specification.Product.Category))
				}
			}

			for _, item := range request.Items {
				PublicIpTrackNew(item)
				providerIds = append(providerIds, fnd.FindByStringId{})

				fn := Jobs.PublicIPs.Create
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "IP creation not supported"))
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[fnd.FindByStringId]{}, errors[0]
			} else {
				var response fnd.BulkResponse[fnd.FindByStringId]
				response.Responses = providerIds
				return response, nil
			}
		})

		orcapi.PublicIpsProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PublicIp]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.PublicIPs.Delete
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "IP deletion not supported"))
					resp = append(resp, util.Empty{})
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
						resp = append(resp, util.Empty{})
					} else {
						resp = append(resp, util.Empty{})
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				response.Responses = resp
				return response, nil
			}
		})

		orcapi.PublicIpsProviderUpdateFirewall.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PublicIpProviderUpdateFirewallRequest]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				copied := item.PublicIp
				copied.Specification.Firewall = util.OptValue(item.Firewall)
				PublicIpTrackNew(copied)
			}

			return util.Empty{}, nil
		})

		orcapi.PublicIpsProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.PublicIp]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				publicIp := item.Resource
				publicIp.Permissions.Value = privateNetworkMergeAcl(publicIp.Permissions.Value, item.Deleted, item.Added)

				PublicIpTrackNew(publicIp)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.PublicIpsProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PublicIp]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.PublicIPs.OnUpdatedLabels
				if fn != nil {
					err := fn(&item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				PublicIpTrackNew(item)
			}

			return util.Empty{}, nil
		})

		orcapi.IngressesProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Ingress]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var errors []*util.HttpError
			var providerIds []fnd.FindByStringId

			for _, item := range request.Items {
				LinkTrack(item)
				providerIds = append(providerIds, fnd.FindByStringId{})

				fn := Jobs.Ingresses.Create
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "Public link creation not supported"))
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[fnd.FindByStringId]{}, errors[0]
			} else {
				var response fnd.BulkResponse[fnd.FindByStringId]
				response.Responses = providerIds
				return response, nil
			}
		})

		orcapi.IngressesProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Ingress]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Ingresses.Delete
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "Public link deletion not supported"))
					resp = append(resp, util.Empty{})
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
						resp = append(resp, util.Empty{})
					} else {
						resp = append(resp, util.Empty{})
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				response.Responses = resp
				return response, nil
			}
		})

		orcapi.IngressesProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.Ingress]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				ingress := item.Resource
				ingress.Permissions.Value = privateNetworkMergeAcl(ingress.Permissions.Value, item.Deleted, item.Added)

				LinkTrack(ingress)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.IngressesProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Ingress]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.Ingresses.OnUpdatedLabels
				if fn != nil {
					err := fn(&item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				LinkTrack(item)
			}

			return util.Empty{}, nil
		})

		orcapi.LicensesProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.License]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var errors []*util.HttpError
			var providerIds []fnd.FindByStringId

			lockInfo := ResourceLockInfo{}
			for _, item := range request.Items {
				lockInfo = RetrieveResourceLockInfo(item.Resource, item.Specification.Product)
				if ResourceIsLocked(item.Resource, item.Specification.Product) {
					return fnd.BulkResponse[fnd.FindByStringId]{}, util.HttpErr(http.StatusPaymentRequired, "%s", MakeInsufficientFundsMessage(lockInfo, item.Specification.Product.Category))
				}
			}

			for _, item := range request.Items {
				LicenseTrack(item)
				providerIds = append(providerIds, fnd.FindByStringId{})

				fn := Jobs.Licenses.Create
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "License activation not supported"))
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[fnd.FindByStringId]{}, errors[0]
			} else {
				var response fnd.BulkResponse[fnd.FindByStringId]
				response.Responses = providerIds
				return response, nil
			}
		})

		orcapi.LicensesProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.License]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var errors []*util.HttpError
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Licenses.Delete
				if fn == nil {
					errors = append(errors, util.HttpErr(http.StatusBadRequest, "License deletion not supported"))
					resp = append(resp, util.Empty{})
				} else {
					err := fn(&item)
					if err != nil {
						errors = append(errors, err)
						resp = append(resp, util.Empty{})
					} else {
						resp = append(resp, util.Empty{})
					}
				}
			}

			if len(errors) == 1 && len(request.Items) == 1 {
				return fnd.BulkResponse[util.Empty]{}, errors[0]
			} else {
				var response fnd.BulkResponse[util.Empty]
				response.Responses = resp
				return response, nil
			}
		})

		orcapi.LicensesProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.License]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				license := item.Resource
				license.Permissions.Value = privateNetworkMergeAcl(license.Permissions.Value, item.Deleted, item.Added)

				LicenseTrack(license)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.LicensesProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.License]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.Licenses.OnUpdatedLabels
				if fn != nil {
					err := fn(&item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				LicenseTrack(item)
			}

			return util.Empty{}, nil
		})

		orcapi.PrivateNetworksProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetwork]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var providerIds []fnd.FindByStringId

			for _, item := range request.Items {
				fn := Jobs.PrivateNetworks.Create
				if fn == nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, util.HttpErr(http.StatusBadRequest, "Private network creation not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, err
				}

				providerIds = append(providerIds, fnd.FindByStringId{})
			}

			response := fnd.BulkResponse[fnd.FindByStringId]{Responses: providerIds}
			return response, nil
		})

		orcapi.PrivateNetworksProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetwork]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.PrivateNetworks.Delete
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Private network deletion not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			response := fnd.BulkResponse[util.Empty]{Responses: resp}
			return response, nil
		})

		orcapi.PrivateNetworksProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.PrivateNetwork]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				network := item.Resource
				network.Permissions.Value = privateNetworkMergeAcl(network.Permissions.Value, item.Deleted, item.Added)

				PrivateNetworkTrackNew(network)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.PrivateNetworksProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetwork]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.PrivateNetworks.OnUpdatedLabels
				if fn != nil {
					err := fn(&item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				PrivateNetworkTrackNew(item)
			}

			return util.Empty{}, nil
		})

		orcapi.PrivateNetworkIpsProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetworkIp]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var providerIds []fnd.FindByStringId

			for _, item := range request.Items {
				fn := Jobs.PrivateNetworkIps.Create
				if fn == nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, util.HttpErr(http.StatusBadRequest, "Reserved IP creation not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, err
				}

				providerIds = append(providerIds, fnd.FindByStringId{})
			}

			response := fnd.BulkResponse[fnd.FindByStringId]{Responses: providerIds}
			return response, nil
		})

		orcapi.PrivateNetworkIpsProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetworkIp]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.PrivateNetworkIps.Delete
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Reserved IP deletion not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			response := fnd.BulkResponse[util.Empty]{Responses: resp}
			return response, nil
		})

		orcapi.PrivateNetworkIpsProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.PrivateNetworkIp]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				ip := item.Resource
				ip.Permissions.Value = privateNetworkMergeAcl(ip.Permissions.Value, item.Deleted, item.Added)

				PrivateNetworkIpTrackMetadata(ip)

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.PrivateNetworkIpsProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.PrivateNetworkIp]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.PrivateNetworkIps.OnUpdatedLabels
				if fn != nil {
					err := fn(&item)
					if err != nil {
						return util.Empty{}, err
					}
				}

				PrivateNetworkIpTrackMetadata(item)
			}

			return util.Empty{}, nil
		})
	}

	if RunsServerCode() {
		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/authorize-app", cfg.Provider.Id),
			func(writer http.ResponseWriter, request *http.Request) {
				token := request.URL.Query().Get("token")
				webSessionsMutex.RLock()
				found := false
				for _, session := range webSessions {
					for _, ing := range session.IngressBySuffix {
						if ing.AuthToken.Present && subtle.ConstantTimeCompare([]byte(ing.AuthToken.Value), []byte(token)) == 1 {
							isHTTPS := request.TLS != nil || strings.EqualFold(request.Header.Get("X-Forwarded-Proto"), "https") || request.URL.Scheme == "https"
							authCookie := http.Cookie{
								Name:     fmt.Sprintf("ucloud-compute-session-%v-%v-%v", ing.JobId, ing.Rank, ing.Suffix),
								Value:    token,
								Secure:   isHTTPS,
								HttpOnly: true,
								SameSite: http.SameSiteLaxMode,
								MaxAge:   1000 * 60 * 60 * 24 * 30,
								Path:     "/",
								Domain:   request.URL.Host,
							}
							http.SetCookie(writer, &authCookie)
							redirect := "/"
							if next := request.URL.Query().Get("redirect"); jobIsSafeRelativeRedirect(next) {
								redirect = next
							}
							jobWriteAuthRedirectHeaders(writer)
							writer.Header().Set("Location", redirect)
							writer.WriteHeader(http.StatusFound)
							found = true
							break
						}
					}
				}
				webSessionsMutex.RUnlock()

				if !found {
					jobServeAuthorizeAppNotFound(writer, request, token)
				}
			},
		)

		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/session-status", cfg.Provider.Id),
			jobHandleSessionStatus,
		)

		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/session-unavailable/", cfg.Provider.Id),
			jobHandleSessionUnavailable,
		)

		orcapi.JobsProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.JobSupport], *util.HttpError) {
			products := Jobs.RetrieveProducts()
			return fnd.BulkResponse[orcapi.JobSupport]{Responses: products}, nil
		})

		orcapi.PublicIpsProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.PublicIpSupport], *util.HttpError) {
			var result []orcapi.PublicIpSupport
			fn := Jobs.PublicIPs.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.PublicIpSupport]{Responses: result}, nil
		})

		orcapi.IngressesProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.IngressSupport], *util.HttpError) {
			var result []orcapi.IngressSupport
			fn := Jobs.Ingresses.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.IngressSupport]{Responses: result}, nil
		})

		orcapi.LicensesProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.LicenseSupport], *util.HttpError) {
			var result []orcapi.LicenseSupport
			fn := Jobs.Licenses.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.LicenseSupport]{Responses: result}, nil
		})

		orcapi.PrivateNetworksProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.PrivateNetworkSupport], *util.HttpError) {
			var result []orcapi.PrivateNetworkSupport
			fn := Jobs.PrivateNetworks.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.PrivateNetworkSupport]{Responses: result}, nil
		})

		orcapi.PrivateNetworkIpsProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.PrivateNetworkIpSupport], *util.HttpError) {
			var result []orcapi.PrivateNetworkIpSupport
			fn := Jobs.PrivateNetworkIps.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.PrivateNetworkIpSupport]{Responses: result}, nil
		})

		orcapi.ServicesProviderCreate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Service]) (fnd.BulkResponse[fnd.FindByStringId], *util.HttpError) {
			var responses []fnd.FindByStringId

			for _, item := range request.Items {
				fn := Jobs.Services.Create
				if fn == nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, util.HttpErr(http.StatusBadRequest, "Service creation not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[fnd.FindByStringId]{}, err
				}

				responses = append(responses, fnd.FindByStringId{})
			}

			return fnd.BulkResponse[fnd.FindByStringId]{Responses: responses}, nil
		})

		orcapi.ServicesProviderDelete.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Service]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Services.Delete
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Service deletion not supported")
				}

				err := fn(&item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			return fnd.BulkResponse[util.Empty]{Responses: resp}, nil
		})

		orcapi.ServicesProviderRetrieveProducts.Handler(func(info rpc.RequestInfo, request util.Empty) (fnd.BulkResponse[orcapi.ServiceSupport], *util.HttpError) {
			var result []orcapi.ServiceSupport
			fn := Jobs.Services.RetrieveProducts
			if fn != nil {
				result = fn()
			}

			return fnd.BulkResponse[orcapi.ServiceSupport]{Responses: result}, nil
		})

		orcapi.ServicesProviderUpdate.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.ServicesProviderUpdateRequest]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Services.Update
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Service update not supported")
				}

				err := fn(item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			return fnd.BulkResponse[util.Empty]{Responses: resp}, nil
		})

		orcapi.ServicesProviderUpdateMembers.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.ServicesProviderUpdateMembersRequest]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Services.UpdateMembers
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Service member update not supported")
				}

				err := fn(item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			return fnd.BulkResponse[util.Empty]{Responses: resp}, nil
		})

		orcapi.ServicesProviderOnUpdatedLabels.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.Service]) (util.Empty, *util.HttpError) {
			for _, item := range request.Items {
				fn := Jobs.Services.OnUpdatedLabels
				if fn != nil {
					if err := fn(&item); err != nil {
						return util.Empty{}, err
					}
				}
			}
			return util.Empty{}, nil
		})

		orcapi.ServicesProviderUpdateAcl.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.UpdatedAclWithResource[orcapi.Service]]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			resp := fnd.BulkResponse[util.Empty]{}

			for _, item := range request.Items {
				fn := Jobs.Services.UpdateAcl
				item.Resource.Permissions.Value = privateNetworkMergeAcl(item.Resource.Permissions.Value, item.Deleted, item.Added)
				if fn != nil {
					if err := fn(&item.Resource); err != nil {
						return resp, err
					}
				}

				resp.Responses = append(resp.Responses, util.Empty{})
			}

			return resp, nil
		})

		orcapi.IngressesProviderSetTarget.Handler(func(info rpc.RequestInfo, request fnd.BulkRequest[orcapi.IngressesProviderSetTargetRequest]) (fnd.BulkResponse[util.Empty], *util.HttpError) {
			var resp []util.Empty

			for _, item := range request.Items {
				fn := Jobs.Ingresses.SetTarget
				if fn == nil {
					return fnd.BulkResponse[util.Empty]{}, util.HttpErr(http.StatusBadRequest, "Public link target update not supported")
				}

				err := fn(item)
				if err != nil {
					return fnd.BulkResponse[util.Empty]{}, err
				}

				resp = append(resp, util.Empty{})
			}

			return fnd.BulkResponse[util.Empty]{Responses: resp}, nil
		})

		rpc.DefaultServer.Mux.HandleFunc(
			fmt.Sprintf("/ucloud/%v/vnc", cfg.Provider.Id),
			func(writer http.ResponseWriter, request *http.Request) {
				if ok := checkEnvoySecret(writer, request); !ok {
					return
				}

				var idAndRank jobIdAndRank
				token := request.URL.Query().Get("token")
				webSessionsMutex.RLock()
				for key, session := range webSessions {
					for _, ing := range session.IngressBySuffix {
						if ing.AuthToken.Present && ing.AuthToken.Value == token {
							idAndRank = key
							break
						}
					}
				}
				webSessionsMutex.RUnlock()

				if idAndRank.JobId == "" {
					sendError(writer, (&util.HttpError{
						StatusCode: http.StatusForbidden,
						Why:        "Forbidden",
					}).AsError())
					return
				}

				job, ok := JobRetrieve(idAndRank.JobId)
				if !ok {
					sendError(writer, (&util.HttpError{
						StatusCode: http.StatusInternalServerError,
						Why:        "Unknown job",
					}).AsError())
					return
				}

				handler := Jobs.HandleBuiltInVnc
				if handler == nil {
					sendError(writer, (&util.HttpError{
						StatusCode: http.StatusInternalServerError,
						Why:        "not supported",
					}).AsError())
					return
				}

				conn, err := wsUpgrader.Upgrade(writer, request, nil)
				defer util.SilentCloseIfOk(conn, err)
				if err != nil {
					log.Info("Expected a websocket connection, but couldn't upgrade: %v", err)
					return
				}

				handler(job, idAndRank.Rank, conn)
			},
		)
	}
}

type WebSocketRequest struct {
	Call         string              `json:"call"`
	StreamId     string              `json:"streamId"`
	Payload      json.RawMessage     `json:"payload"`
	Bearer       util.Option[string] `json:"bearer"`
	CausedBy     util.Option[string] `json:"causedBy"`
	Project      util.Option[string] `json:"project"`
	SignedIntent util.Option[string] `json:"signedIntent"`
}

type WebSocketResponseFin struct {
	Type     string          `json:"type"` // must be "response"
	Status   int             `json:"status"`
	StreamId string          `json:"streamId"`
	Payload  json.RawMessage `json:"payload"`
}

type WebSocketResponseMessage struct {
	Type     string          `json:"type"` // must be "message"
	Payload  json.RawMessage `json:"payload"`
	StreamId string          `json:"streamId"`
}

type jobsProviderFollowRequestType string

const (
	jobsProviderFollowRequestTypeInit   jobsProviderFollowRequestType = "init"
	jobsProviderFollowRequestTypeCancel jobsProviderFollowRequestType = "cancel"
)

type jobsProviderFollowRequest struct {
	Type     jobsProviderFollowRequestType `json:"type"`
	StreamId string                        `json:"streamId,omitempty"` // cancel only
	Job      *orcapi.Job                   `json:"job,omitempty"`      // init only
}

type jobsProviderFollowResponse struct {
	StreamId string              `json:"streamId"`
	Rank     int                 `json:"rank"`
	Stdout   util.Option[string] `json:"stdout"`
	Stderr   util.Option[string] `json:"stderr"`
	Channel  util.Option[string] `json:"channel"`
}

func jobCreateFollowSession(
	wsStreamId string,
	writeMessage func(message any) error,
	alive *bool,
	job *orcapi.Job,
) *FollowJobSession {
	jobCleanupFollowSessions()

	session := &FollowJobSession{
		Id:       util.RandomToken(16),
		Alive:    alive,
		Job:      job,
		EmitLogs: nil,
	}

	session.EmitLogs = func(rank int, stdout, stderr, channel util.Option[string]) {
		resp := jobsProviderFollowResponse{
			StreamId: session.Id,
			Rank:     rank,
			Stdout:   stdout,
			Stderr:   stderr,
			Channel:  channel,
		}

		payload, err := json.Marshal(resp)
		if err != nil {
			*session.Alive = false
			return
		}

		err = writeMessage(WebSocketResponseMessage{
			Type:     "message",
			Payload:  payload,
			StreamId: wsStreamId,
		})

		if err != nil {
			*session.Alive = false
		}
	}

	followSessionsMutex.Lock()
	followSessions[session.Id] = session
	followSessionsMutex.Unlock()

	return session
}

func jobCleanupFollowSessions() {
	followSessionsMutex.Lock()
	defer followSessionsMutex.Unlock()

	for key, session := range followSessions {
		if !*session.Alive {
			delete(followSessions, key)
		}
	}
}

var followSessions = make(map[string]*FollowJobSession)
var followSessionsMutex = sync.Mutex{}

func jobCleanupShellSessions() {
	shellSessionsMutex.Lock()
	defer shellSessionsMutex.Unlock()

	for key, session := range shellSessions {
		if !session.Alive {
			delete(shellSessions, key)
		}
	}
}

var shellSessions = make(map[string]*ShellSession)
var shellSessionsMutex = sync.Mutex{}

type jobRegisteredIngress struct {
	JobId           string
	Rank            int
	RequestedSuffix util.Option[string]
	Endpoints       []ConfiguredWebEndpoint
}

var jobsRegisterIngressCall = ipc.NewCall[jobRegisteredIngress, string]("ctrl.jobs.register_ingress")

type webSession struct {
	JobId              string
	Rank               int
	IngressBySuffix    map[string]webSessionIngress
	IngressInitialized map[string]util.Empty
}

type webSessionIngress struct {
	JobId     string
	Rank      int
	Target    cfg.HostInfo
	TLS       bool
	Suffix    string
	Flags     RegisteredIngressFlags
	AuthToken util.Option[string]
	Address   string
}

type jobIdAndRank struct {
	JobId string
	Rank  int
}

var webSessions = make(map[jobIdAndRank]*webSession)
var webSessionsMutex = sync.RWMutex{}

func jobsIpcServer() {
	jobsRegisterIngressCall.Handler(func(r *ipc.Request[jobRegisteredIngress]) ipc.Response[string] {
		job, ok := JobRetrieve(r.Payload.JobId)
		if !ok {
			return ipc.Response[string]{
				StatusCode: http.StatusNotFound,
				Payload:    "",
			}
		}

		if !BelongsToWorkspace(orcapi.ResourceOwnerToWalletOwner(job.Resource), r.Uid) {
			return ipc.Response[string]{
				StatusCode: http.StatusNotFound,
				Payload:    "",
			}
		}

		result, err := IngressRegisterEndpointsWithJob(job, r.Payload.Rank, r.Payload.RequestedSuffix, r.Payload.Endpoints)
		if err != nil {
			return ipc.Response[string]{
				StatusCode: http.StatusInternalServerError,
				Payload:    "",
			}
		}

		return ipc.Response[string]{
			StatusCode: http.StatusOK,
			Payload:    result,
		}
	})
}

type RegisteredIngressFlags int

const (
	RegisteredIngressFlagsWeb RegisteredIngressFlags = 1 << iota
	RegisteredIngressFlagsVnc
	RegisteredIngressFlagsNoGatewayConfig
	RegisteredIngressFlagsNoPersist
)

// ToHostnameSafe transforms a string into a hostname-safe version
func ToHostnameSafe(input string) string {
	var builder strings.Builder
	lastWasHyphen := false

	// Convert to ASCII-equivalent where possible
	input = anyascii.Transliterate(input)

	// Normalize by lowercasing everything and trimming spaces.
	input = strings.ToLower(input)
	input = strings.TrimSpace(input)

	for _, r := range input {
		if r > unicode.MaxASCII {
			continue
		} else if unicode.IsSpace(r) {
			if !lastWasHyphen {
				builder.WriteRune('-') // Replace space with a single hyphen
				lastWasHyphen = true
			}
		} else if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '-' {
			builder.WriteRune(r) // Keep alphanumeric and dash
			lastWasHyphen = false
		}
	}

	result := builder.String()

	// Trim trailing hyphen if present
	if lastWasHyphen {
		if len(result) > 0 && result[len(result)-1] == '-' {
			result = result[:len(result)-1]
		}
	}

	return result
}

func ingressLogicalKey(ingress webSessionIngress) string {
	kind := "web"
	if ingress.Flags&RegisteredIngressFlagsVnc != 0 {
		kind = "vnc"
	}

	return fmt.Sprintf("%s|%s|%s", kind, ingress.Suffix, strings.ToLower(ingress.Address))
}

func ingressClusterStillInUse(session *webSession, clusterName string) bool {
	for _, ing := range session.IngressBySuffix {
		if clusterNameForIngress(session, ing) == clusterName {
			return true
		}
	}
	return false
}

func ingressTeardownFromGateway(session *webSession, ingress webSessionIngress, wasInit bool) {
	if !wasInit || ingress.Flags&RegisteredIngressFlagsNoGatewayConfig != 0 {
		return
	}
	routeType := gw.RouteTypeIngress
	if ingress.Flags&RegisteredIngressFlagsVnc != 0 {
		routeType = gw.RouteTypeVnc
	}
	clusterName := clusterNameForIngress(session, ingress)
	gw.SendMessage(gw.ConfigurationMessage{
		RouteDown: &gw.EnvoyRoute{
			Cluster:      clusterName,
			CustomDomain: ingress.Address,
			Type:         routeType,
		},
	})
	if !ingressClusterStillInUse(session, clusterName) {
		gw.SendMessage(gw.ConfigurationMessage{
			ClusterDown: &gw.EnvoyCluster{
				Name: clusterName,
			},
		})
	}
}

const DynamicTargetMaxPerJob = 16
const DynamicTargetMaxNameLength = 64

type jobDynamicInterfaceLockEntry struct {
	mu   sync.Mutex
	refs int
}

var jobDynamicInterfaceLocksMu sync.Mutex
var jobDynamicInterfaceLocks = map[string]*jobDynamicInterfaceLockEntry{}

func jobDynamicInterfaceLock(jobId string) func() {
	jobDynamicInterfaceLocksMu.Lock()
	entry, ok := jobDynamicInterfaceLocks[jobId]
	if !ok {
		entry = &jobDynamicInterfaceLockEntry{}
		jobDynamicInterfaceLocks[jobId] = entry
	}
	entry.refs++
	jobDynamicInterfaceLocksMu.Unlock()

	entry.mu.Lock()
	return func() {
		entry.mu.Unlock()
		jobDynamicInterfaceLocksMu.Lock()
		entry.refs--
		if entry.refs == 0 {
			delete(jobDynamicInterfaceLocks, jobId)
		}
		jobDynamicInterfaceLocksMu.Unlock()
	}
}

var jobDynamicInterfaceListeners []func(jobId string)
var jobDynamicInterfaceListenersMu sync.RWMutex

func JobOnDynamicInterfaceChanged(fn func(jobId string)) {
	if fn == nil {
		return
	}
	jobDynamicInterfaceListenersMu.Lock()
	jobDynamicInterfaceListeners = append(jobDynamicInterfaceListeners, fn)
	jobDynamicInterfaceListenersMu.Unlock()
}

func jobNotifyDynamicInterfaceChanged(jobId string) {
	jobDynamicInterfaceListenersMu.RLock()
	listeners := slices.Clone(jobDynamicInterfaceListeners)
	jobDynamicInterfaceListenersMu.RUnlock()
	for _, fn := range listeners {
		fn(jobId)
	}
}

func JobResolveDynamicTargets(job *orcapi.Job) []orcapi.DynamicTarget {
	if job == nil {
		return nil
	}

	resolved := map[string]orcapi.DynamicTarget{}
	for i := range job.Updates {
		status := job.Updates[i].Status.Value
		if status == "" {
			continue
		}
		for _, line := range strings.Split(status, "\n") {
			if !strings.HasPrefix(line, "Target: ") {
				continue
			}
			asJson := strings.TrimPrefix(line, "Target: ")
			var dynTarget orcapi.DynamicTarget
			if err := json.Unmarshal([]byte(asJson), &dynTarget); err != nil {
				continue
			}
			if dynTarget.DefaultName.Present {
				continue
			}
			safe := ToHostnameSafe(dynTarget.Target)
			if safe == "" {
				continue
			}
			key := fmt.Sprintf("%d/%s", dynTarget.Rank, safe)
			if dynTarget.Removed || dynTarget.Port <= 0 {
				delete(resolved, key)
			} else if dynTarget.Port > 65535 {
				continue
			} else {
				resolved[key] = dynTarget
			}
		}
	}

	result := make([]orcapi.DynamicTarget, 0, len(resolved))
	for _, target := range resolved {
		result = append(result, target)
	}
	slices.SortFunc(result, func(a, b orcapi.DynamicTarget) int {
		if a.Rank < b.Rank {
			return -1
		}
		if a.Rank > b.Rank {
			return 1
		}
		return strings.Compare(ToHostnameSafe(a.Target), ToHostnameSafe(b.Target))
	})
	return result
}

func JobFindDynamicTarget(job *orcapi.Job, rank int, target string) (orcapi.DynamicTarget, bool) {
	safeWanted := ToHostnameSafe(target)
	if safeWanted == "" {
		return orcapi.DynamicTarget{}, false
	}
	for _, candidate := range JobResolveDynamicTargets(job) {
		if candidate.Rank == rank && (candidate.Target == target || ToHostnameSafe(candidate.Target) == safeWanted) {
			return candidate, true
		}
	}
	return orcapi.DynamicTarget{}, false
}

func JobPrivateWebHostname(jobId string, rank int, target string) (string, bool) {
	prefix, suffix, enabled := cfg.WebHostnameConfig()
	if !enabled || (prefix == "" && suffix == "") {
		return "", false
	}
	var host string
	if strings.TrimSpace(target) == "" {
		host = prefix + jobId + "-" + fmt.Sprint(rank) + suffix
	} else {
		safe := ToHostnameSafe(target)
		if safe == "" {
			return "", false
		}
		host = prefix + jobId + "-" + fmt.Sprint(rank) + "-" + safe + suffix
	}
	firstLabel := host
	if dot := strings.IndexByte(host, '.'); dot >= 0 {
		firstLabel = host[:dot]
	}
	if len(firstLabel) == 0 || len(firstLabel) > 63 || firstLabel[0] == '-' || firstLabel[len(firstLabel)-1] == '-' {
		return "", false
	}
	return host, true
}

func JobRegisterDynamicInterface(job *orcapi.Job, rank int, target string, port int, tls bool) (orcapi.DynamicTarget, string, *util.HttpError) {
	if job == nil {
		return orcapi.DynamicTarget{}, "", util.HttpErr(http.StatusNotFound, "job not found")
	}
	if rank < 0 {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("rank must be >= 0")
	}
	if port < 1 || port > 65535 {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("port must be between 1 and 65535")
	}
	name := strings.TrimSpace(target)
	if name == "" {
		name = fmt.Sprintf("port-%d", port)
	}
	if len(name) > DynamicTargetMaxNameLength {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("interface name must be at most %d characters", DynamicTargetMaxNameLength)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return orcapi.DynamicTarget{}, "", util.UserHttpError("interface name must not contain control characters")
		}
	}
	safe := ToHostnameSafe(name)
	if safe == "" || strings.Trim(safe, "-") == "" || strings.HasPrefix(safe, "-") || strings.HasSuffix(safe, "-") {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("interface name must start and end with an alphanumeric character")
	}
	hostname, hostOk := JobPrivateWebHostname(job.Id, rank, name)
	if !hostOk {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("web interfaces are unavailable or the interface name is too long for a hostname")
	}

	unlock := jobDynamicInterfaceLock(job.Id)
	defer unlock()

	if latest, ok := JobRetrieve(job.Id); ok && latest != nil {
		job = latest
	}
	if job.Status.State != orcapi.JobStateRunning {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("job must be running to expose an interface")
	}

	existing := JobResolveDynamicTargets(job)
	var previousTarget *orcapi.DynamicTarget
	for i := range existing {
		if existing[i].Rank == rank && ToHostnameSafe(existing[i].Target) == safe {
			prev := existing[i]
			previousTarget = &prev
			break
		}
	}
	if previousTarget != nil && previousTarget.Type != orcapi.InteractiveSessionTypeWeb {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("interface %q is reserved for a non-web session", name)
	}
	if previousTarget == nil && len(existing) >= DynamicTargetMaxPerJob {
		return orcapi.DynamicTarget{}, "", util.UserHttpError("maximum number of exposed interfaces (%d) reached for this job", DynamicTargetMaxPerJob)
	}

	dynTarget := orcapi.DynamicTarget{
		Rank:   rank,
		Type:   orcapi.InteractiveSessionTypeWeb,
		Target: name,
		Port:   port,
		TLS:    tls,
	}
	encoded, err := json.Marshal(dynTarget)
	if err != nil {
		return orcapi.DynamicTarget{}, "", util.ServerHttpError("failed to encode dynamic interface")
	}
	if trackErr := JobTrackMessage([]JobMessage{{
		JobId:   job.Id,
		Message: fmt.Sprintf("Target: %s", string(encoded)),
	}}); trackErr != nil {
		return orcapi.DynamicTarget{}, "", trackErr
	}

	updatedJob := job
	if latest, ok := JobRetrieve(job.Id); ok && latest != nil {
		updatedJob = latest
	}
	if Jobs.OpenWebSession != nil {
		targetResult, openErr := Jobs.OpenWebSession(updatedJob, orcapi.InteractiveSessionTypeWeb, rank, util.OptValue(name))
		if openErr != nil {
			jobRollbackDynamicTarget(job.Id, dynTarget, previousTarget)
			return orcapi.DynamicTarget{}, "", openErr
		}
		endpoints := targetResult.Endpoints
		for i := range endpoints {
			if endpoints[i].Flags == 0 {
				endpoints[i].Flags = RegisteredIngressFlagsWeb
			}
		}
		if _, regErr := IngressRegisterEndpointsWithJob(updatedJob, rank, util.OptValue(name), endpoints); regErr != nil {
			jobRollbackDynamicTarget(job.Id, dynTarget, previousTarget)
			return orcapi.DynamicTarget{}, "", regErr
		}
	}

	jobNotifyDynamicInterfaceChanged(job.Id)
	return dynTarget, hostname, nil
}

func jobRollbackDynamicTarget(jobId string, dynTarget orcapi.DynamicTarget, previousTarget *orcapi.DynamicTarget) {
	restore := dynTarget
	if previousTarget != nil {
		restore = *previousTarget
	} else {
		restore.Port = 0
		restore.Removed = true
	}
	if encoded, err := json.Marshal(restore); err == nil {
		_ = JobTrackMessage([]JobMessage{{
			JobId:   jobId,
			Message: fmt.Sprintf("Target: %s", string(encoded)),
		}})
	}
}

func JobUnregisterDynamicInterface(job *orcapi.Job, rank int, target string) *util.HttpError {
	if job == nil {
		return util.HttpErr(http.StatusNotFound, "job not found")
	}
	if rank < 0 {
		return util.UserHttpError("rank must be >= 0")
	}

	unlock := jobDynamicInterfaceLock(job.Id)
	defer unlock()

	if latest, ok := JobRetrieve(job.Id); ok && latest != nil {
		job = latest
	}
	if job.Status.State != orcapi.JobStateRunning {
		return util.UserHttpError("job must be running to remove an interface")
	}
	existing, ok := JobFindDynamicTarget(job, rank, target)
	if !ok {
		return util.HttpErr(http.StatusNotFound, "interface %q not found", target)
	}
	if existing.Type != orcapi.InteractiveSessionTypeWeb {
		return util.UserHttpError("only web interfaces can be removed dynamically")
	}

	tombstone := orcapi.DynamicTarget{
		Rank:    rank,
		Type:    existing.Type,
		Target:  existing.Target,
		Port:    0,
		Removed: true,
	}
	encoded, err := json.Marshal(tombstone)
	if err != nil {
		return util.ServerHttpError("failed to encode dynamic interface removal")
	}
	if trackErr := JobTrackMessage([]JobMessage{{
		JobId:   job.Id,
		Message: fmt.Sprintf("Target: %s", string(encoded)),
	}}); trackErr != nil {
		return trackErr
	}

	unregErr := IngressUnregisterTargetWithJob(job, rank, existing.Target)
	jobNotifyDynamicInterfaceChanged(job.Id)
	return unregErr
}

func IngressUnregisterTargetWithJob(job *orcapi.Job, rank int, target string) *util.HttpError {
	if job == nil || !RunsServerCode() {
		return nil
	}
	safe := ToHostnameSafe(target)
	if safe == "" {
		return nil
	}
	suffix := "-" + safe

	webSessionsMutex.Lock()
	key := jobIdAndRank{
		JobId: job.Id,
		Rank:  rank,
	}
	session, ok := webSessions[key]
	if ok {
		type removedEntry struct {
			ingress webSessionIngress
			wasInit bool
		}
		var removed []removedEntry
		for ingressKey, ing := range session.IngressBySuffix {
			if ing.Suffix == suffix && ing.AuthToken.Present {
				_, wasInit := session.IngressInitialized[ingressKey]
				delete(session.IngressBySuffix, ingressKey)
				delete(session.IngressInitialized, ingressKey)
				removed = append(removed, removedEntry{ingress: ing, wasInit: wasInit})
			}
		}
		for _, item := range removed {
			ingressTeardownFromGateway(session, item.ingress, item.wasInit)
		}
	}

	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				delete from web_sessions
				where
					job_id = :job_id
					and rank = :rank
					and suffix = :suffix
					and auth_token is not null
			`,
			db.Params{
				"job_id": job.Id,
				"rank":   rank,
				"suffix": suffix,
			},
		)
	})
	webSessionsMutex.Unlock()
	return nil
}

func ingressMapKeyForIngress(ingress webSessionIngress) string {
	kind := "web"
	if ingress.Flags&RegisteredIngressFlagsVnc != 0 {
		kind = "vnc"
	}

	return fmt.Sprintf(
		"%s|%s|%s|%d|%s|%d|%t",
		kind,
		ingress.Suffix,
		ingress.Address,
		ingress.Flags,
		ingress.Target.Address,
		ingress.Target.Port,
		ingress.TLS,
	)
}

func clusterNameForIngress(session *webSession, ingress webSessionIngress) string {
	base := fmt.Sprintf("%s:%d:%t", ingress.Target.Address, ingress.Target.Port, ingress.TLS)
	hash := util.Sha256([]byte(base))
	return "job_" + session.JobId + "_" + fmt.Sprint(session.Rank) + "_" + hash[0:12]
}

func IngressRegisterEndpointsWithJob(job *orcapi.Job, rank int, requestedSuffix util.Option[string], endpoints []ConfiguredWebEndpoint) (string, *util.HttpError) {
	if len(endpoints) == 0 {
		return "", util.ServerHttpError("must provide at least one endpoint")
	}

	for _, endpoint := range endpoints {
		isWeb := (endpoint.Flags & RegisteredIngressFlagsWeb) != 0
		isVnc := (endpoint.Flags & RegisteredIngressFlagsVnc) != 0
		if !isWeb && !isVnc {
			return "", util.ServerHttpError("must specify either RegisteredIngressFlagsWeb or RegisteredIngressFlagsVnc")
		}
	}

	if !RunsServerCode() {
		result, ierr := jobsRegisterIngressCall.Invoke(jobRegisteredIngress{
			JobId:           job.Id,
			Rank:            rank,
			RequestedSuffix: requestedSuffix,
			Endpoints:       endpoints,
		})

		return result, util.HttpErrorFromErr(ierr)
	} else {
		suffix := ""
		if requestedSuffix.Present {
			suffix = "-" + ToHostnameSafe(requestedSuffix.Value)
		}

		webSessionsMutex.RLock()
		key := jobIdAndRank{
			JobId: job.Id,
			Rank:  rank,
		}
		session, ok := webSessions[key]
		webSessionsMutex.RUnlock()

		webSessionsMutex.Lock()
		session, ok = webSessions[key]
		if !ok {
			session = &webSession{
				JobId:              job.Id,
				Rank:               rank,
				IngressBySuffix:    make(map[string]webSessionIngress),
				IngressInitialized: make(map[string]util.Empty),
			}

			webSessions[key] = session
		}

		didCreateAnyIngress := false
		registered := make([]webSessionIngress, 0, len(endpoints))
		type pendingDelete struct {
			address    string
			targetPort int
		}
		type pendingInsert struct {
			ingress webSessionIngress
		}
		var deletes []pendingDelete
		var inserts []pendingInsert

		for _, endpoint := range endpoints {
			address := endpoint.TargetDomain
			if address == "" {
				address = cfg.Provider.Hosts.SelfPublic.Address
			}

			token := util.OptNone[string]()
			if !endpoint.IsPublic {
				token.Set(util.RandomToken(12))
			}

			ingress := webSessionIngress{
				JobId:     job.Id,
				Rank:      rank,
				Target:    endpoint.Host,
				TLS:       endpoint.TLS,
				Suffix:    suffix,
				Flags:     endpoint.Flags,
				AuthToken: token,
				Address:   address,
			}

			mapKey := ingressMapKeyForIngress(ingress)
			existing, exists := session.IngressBySuffix[mapKey]
			if exists {
				registered = append(registered, existing)
				continue
			}

			logicalKey := ingressLogicalKey(ingress)
			type replacedEntry struct {
				ingress webSessionIngress
				wasInit bool
			}
			var replaced []replacedEntry
			for oldKey, oldIng := range session.IngressBySuffix {
				if ingressLogicalKey(oldIng) != logicalKey {
					continue
				}
				if !endpoint.IsPublic && oldIng.AuthToken.Present {
					ingress.AuthToken = oldIng.AuthToken
					token = oldIng.AuthToken
				}
				_, wasInit := session.IngressInitialized[oldKey]
				delete(session.IngressBySuffix, oldKey)
				delete(session.IngressInitialized, oldKey)
				replaced = append(replaced, replacedEntry{ingress: oldIng, wasInit: wasInit})
			}

			didCreateAnyIngress = true
			session.IngressBySuffix[mapKey] = ingress
			registered = append(registered, ingress)

			for _, item := range replaced {
				ingressTeardownFromGateway(session, item.ingress, item.wasInit)
				if item.ingress.Flags&RegisteredIngressFlagsNoPersist == 0 {
					deletes = append(deletes, pendingDelete{
						address:    item.ingress.Address,
						targetPort: item.ingress.Target.Port,
					})
				}
			}

			if endpoint.Flags&RegisteredIngressFlagsNoPersist == 0 {
				inserts = append(inserts, pendingInsert{ingress: ingress})
			}
		}

		if len(deletes) > 0 || len(inserts) > 0 {
			db.NewTx0(func(tx *db.Transaction) {
				for _, del := range deletes {
					db.Exec(
						tx,
						`
							delete from web_sessions
							where
								job_id = :job_id
								and rank = :rank
								and address = :address
								and target_port = :target_port
						`,
						db.Params{
							"job_id":      job.Id,
							"rank":        rank,
							"address":     del.address,
							"target_port": del.targetPort,
						},
					)
				}
				for _, ins := range inserts {
					sqlSuffix := sql.NullString{}
					if ins.ingress.Suffix != "" {
						sqlSuffix.Valid = true
						sqlSuffix.String = ins.ingress.Suffix
					}

					sqlToken := sql.NullString{}
					if ins.ingress.AuthToken.Present {
						sqlToken.Valid = true
						sqlToken.String = ins.ingress.AuthToken.Value
					}

					db.Exec(
						tx,
						`
							insert into web_sessions(job_id, rank, target_address, target_port, address, suffix,
								auth_token, flags, tls)
							values (:job_id, :rank, :target_address, :target_port, :address, :suffix,
								:auth_token, :flags, :tls)
						`,
						db.Params{
							"job_id":         job.Id,
							"rank":           rank,
							"target_address": ins.ingress.Target.Address,
							"target_port":    ins.ingress.Target.Port,
							"suffix":         sqlSuffix,
							"auth_token":     sqlToken,
							"flags":          ins.ingress.Flags,
							"address":        ins.ingress.Address,
							"tls":            ins.ingress.TLS,
						},
					)
				}
			})
		}

		webSessionsMutex.Unlock()

		if didCreateAnyIngress {
			jobRoutesRefresh()
		}

		if len(registered) == 0 {
			return "", util.ServerHttpError("failed to register session endpoint")
		}

		primary := registered[0]
		isWeb := (primary.Flags & RegisteredIngressFlagsWeb) != 0
		isVnc := (primary.Flags & RegisteredIngressFlagsVnc) != 0

		if isWeb {
			if !primary.AuthToken.Present {
				return "https://" + primary.Address, nil
			} else {
				return fmt.Sprintf("https://%v/ucloud/%v/authorize-app?token=%v", primary.Address,
					cfg.Provider.Id, primary.AuthToken.Value), nil
			}
		} else if isVnc {
			if !primary.AuthToken.Present {
				return "", util.ServerHttpError("VNC endpoint is missing auth token")
			}
			return fmt.Sprintf("https://%v/ucloud/%v/vnc?token=%v", primary.Address,
				cfg.Provider.Id, primary.AuthToken.Value), nil
		} else {
			return "", util.ServerHttpError("unhandled endpoint type")
		}
	}
}

func IngressAutoRegister(job *orcapi.Job) {
	if job.Status.State != orcapi.JobStateRunning {
		return
	}

	hasLink := false
	for _, resource := range job.Specification.Resources {
		if resource.Type == orcapi.AppParameterValueTypeIngress {
			hasLink = true
			break
		}
	}
	if !hasLink {
		return
	}

	session, err := Jobs.OpenWebSession(job, orcapi.InteractiveSessionTypeWeb, 0, util.OptNone[string]())
	if err != nil {
		log.Warn("Failed to register public links of job %s: %s", job.Id, err)
		return
	}

	endpoints := make([]ConfiguredWebEndpoint, 0, len(session.Endpoints))
	for _, endpoint := range session.Endpoints {
		isWeb := (endpoint.Flags & RegisteredIngressFlagsWeb) != 0
		if isWeb && endpoint.IsPublic {
			endpoints = append(endpoints, endpoint)
		}
	}

	if len(endpoints) == 0 {
		return
	}

	_, err = IngressRegisterEndpointsWithJob(job, 0, util.OptNone[string](), endpoints)
	if err != nil {
		log.Warn("Failed to register public links of job %s: %s", job.Id, err)
	}
}

func jobsLoadSessions() {
	cutoff := time.Now().Add(-jobFinishedSessionRetention)
	webSessionsMutex.Lock()
	db.NewTx0(func(tx *db.Transaction) {
		rows := db.Select[struct {
			JobId         string
			Rank          int
			TargetAddress string
			TargetPort    int
			Tls           bool
			Suffix        sql.NullString
			AuthToken     sql.NullString
			Flags         int
			Address       string
			FinishedAt    sql.NullTime
		}](
			tx,
			`
				select
					job_id,
					rank,
					target_address,
					target_port,
					address,
					suffix,
					auth_token,
					flags,
					tls,
					finished_at
				from
					web_sessions
				where
					finished_at is null
					or finished_at >= :cutoff
		    `,
			db.Params{
				"cutoff": cutoff,
			},
		)

		for _, row := range rows {
			if row.FinishedAt.Valid {
				isWeb := (RegisteredIngressFlags(row.Flags) & RegisteredIngressFlagsWeb) != 0
				if isWeb && row.AuthToken.Valid {
					jobStoreFinishedSessionLocked(jobFinishedSession{
						JobId:      row.JobId,
						Rank:       row.Rank,
						Suffix:     row.Suffix.String,
						Address:    row.Address,
						AuthToken:  row.AuthToken.String,
						FinishedAt: row.FinishedAt.Time,
					})
				}
				continue
			}

			key := jobIdAndRank{
				JobId: row.JobId,
				Rank:  row.Rank,
			}

			session, ok := webSessions[key]
			if !ok {
				session = &webSession{
					JobId:              row.JobId,
					Rank:               row.Rank,
					IngressBySuffix:    make(map[string]webSessionIngress),
					IngressInitialized: make(map[string]util.Empty),
				}

				webSessions[key] = session
			}

			tok := util.Option[string]{}
			if row.AuthToken.Valid {
				tok.Set(row.AuthToken.String)
			}

			ingress := webSessionIngress{
				JobId: row.JobId,
				Rank:  row.Rank,
				Target: cfg.HostInfo{
					Address: row.TargetAddress,
					Port:    row.TargetPort,
				},
				TLS:       row.Tls,
				Suffix:    row.Suffix.String,
				Flags:     RegisteredIngressFlags(row.Flags),
				AuthToken: tok,
				Address:   row.Address,
			}

			mapKey := ingressMapKeyForIngress(ingress)
			session.IngressBySuffix[mapKey] = ingress
		}
	})
	webSessionsMutex.Unlock()

	jobRoutesRefresh()
	jobPruneExpiredWebSessions()

	go func() {
		ticker := time.NewTicker(30 * time.Minute)
		defer ticker.Stop()
		for util.IsAlive {
			<-ticker.C
			if !util.IsAlive {
				return
			}
			jobPruneExpiredWebSessions()
		}
	}()
}

func jobRoutesRefresh() {
	allJobs := JobsListServer()
	allJobsById := map[string]*orcapi.Job{}
	for _, job := range allJobs {
		allJobsById[job.Id] = job
	}

	webSessionsMutex.Lock()
	var sessionsToDelete []jobIdAndRank
	for key, session := range webSessions {
		_, ok := allJobsById[key.JobId]
		if !ok {
			sessionsToDelete = append(sessionsToDelete, key)
		} else {
			for ingressKey, ingress := range session.IngressBySuffix {
				if _, didInit := session.IngressInitialized[ingressKey]; !didInit {
					session.IngressInitialized[ingressKey] = util.Empty{}

					flags := ingress.Flags
					isVnc := (flags & RegisteredIngressFlagsVnc) != 0

					if flags&RegisteredIngressFlagsNoGatewayConfig == 0 {
						routeType := gw.RouteTypeIngress
						if isVnc {
							routeType = gw.RouteTypeVnc
						}

						var tokens []string
						if ingress.AuthToken.Present {
							tokens = []string{ingress.AuthToken.Value}
						}

						clusterName := clusterNameForIngress(session, ingress)

						gw.SendMessage(gw.ConfigurationMessage{
							ClusterUp: &gw.EnvoyCluster{
								Name:    clusterName,
								Address: ingress.Target.Address,
								Port:    ingress.Target.Port,
								UseDNS:  !unicode.IsDigit([]rune(ingress.Target.Address)[0]),
								TLS:     ingress.TLS,
							},

							RouteUp: &gw.EnvoyRoute{
								Cluster:      clusterName,
								CustomDomain: ingress.Address,
								AuthTokens:   tokens,
								Type:         routeType,
							},
						})
					}
				}
			}
		}
	}

	var jobIds []string
	finishedAt := time.Now()
	for _, toDeleteKey := range sessionsToDelete {
		jobIds = append(jobIds, toDeleteKey.JobId)
		session := webSessions[toDeleteKey]
		jobRecordFinishedSessionsLocked(session, finishedAt)
		delete(webSessions, toDeleteKey)

		clustersToDelete := map[string]util.Empty{}
		for ingressKey, ingress := range session.IngressBySuffix {
			if _, didInit := session.IngressInitialized[ingressKey]; didInit {
				clusterName := clusterNameForIngress(session, ingress)
				if _, alreadyDeleted := clustersToDelete[clusterName]; alreadyDeleted {
					continue
				}
				clustersToDelete[clusterName] = util.Empty{}

				// NOTE(Dan): Routes are automatically deleted by the gateway, we only need to take down the cluster.
				gw.SendMessage(gw.ConfigurationMessage{
					ClusterDown: &gw.EnvoyCluster{
						Name: clusterName,
					},
				})
			}
		}
	}

	if len(jobIds) > 0 {
		cutoff := finishedAt.Add(-jobFinishedSessionRetention)
		jobPruneFinishedSessionsLocked(cutoff)
		db.NewTx0(func(tx *db.Transaction) {
			db.Exec(
				tx,
				`
					update web_sessions
					set
						finished_at = :finished_at
					where
						job_id = some(:job_ids)
						and auth_token is not null
						and (flags & :web_flag) != 0
						and finished_at is null
				`,
				db.Params{
					"finished_at": finishedAt,
					"job_ids":     jobIds,
					"web_flag":    int(RegisteredIngressFlagsWeb),
				},
			)
			db.Exec(
				tx,
				`
					delete from web_sessions
					where
						job_id = some(:job_ids)
						and (
							auth_token is null
							or (flags & :web_flag) = 0
						)
				`,
				db.Params{
					"job_ids":  jobIds,
					"web_flag": int(RegisteredIngressFlagsWeb),
				},
			)
			db.Exec(
				tx,
				`
					delete from web_sessions
					where
						finished_at is not null
						and finished_at < :cutoff
				`,
				db.Params{
					"cutoff": cutoff,
				},
			)
		})
	}

	webSessionsMutex.Unlock()
}
