package job_introspection

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	meta "k8s.io/apimachinery/pkg/apis/meta/v1"
	cfg "ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/shared"
	syncthing_metrics "ucloud.dk/pkg/integrations/k8s/syncthing-metrics"
	"ucloud.dk/pkg/ucxdelivery"
	db "ucloud.dk/shared/pkg/database"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

func InitServerHandlers() {
	syncthing_metrics.Publish.Handler(func(info rpc.RequestInfo, request syncthing_metrics.PublishRequest) (syncthing_metrics.PublishResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return syncthing_metrics.PublishResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok || job.Specification.Application.Name != "syncthing" || job.Status.State != orc.JobStateRunning {
			syncthing_metrics.SyncthingSnapshots.Remove([]string{jobId})
			return syncthing_metrics.PublishResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}
		if !syncthing_metrics.ValidSyncthingSnapshot(request.Snapshot) {
			return syncthing_metrics.PublishResponse{}, util.HttpErr(http.StatusBadRequest, "invalid Syncthing metrics snapshot")
		}
		syncthing_metrics.SyncthingSnapshots.Publish(jobId, request.Snapshot, time.Now())
		return syncthing_metrics.PublishResponse{}, nil
	})

	IntrospectJob.Handler(func(info rpc.RequestInfo, request IntrospectAuthRequest) (IntrospectJobResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return IntrospectJobResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return IntrospectJobResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		return IntrospectJobResponse{
			Job:       *job,
			ServiceIp: serviceIp(jobId),
		}, nil
	})

	IntrospectNetworks.Handler(func(info rpc.RequestInfo, request IntrospectAuthRequest) (IntrospectNetworksResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return IntrospectNetworksResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return IntrospectNetworksResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		networksBySubdomain := map[string]*IntrospectedNetwork{}

		for _, resc := range job.Specification.Resources {
			if !orc.IsNetworkValue(resc) {
				continue
			}

			network, ok := ctrl.PrivateNetworkRetrieve(resc.Id)
			if ok {
				networksBySubdomain[network.Status.Subdomain] = &IntrospectedNetwork{
					Id:        network.Id,
					Name:      network.Specification.Name,
					Subdomain: network.Status.Subdomain,
					Members:   nil,
				}
			}
		}

		pods := shared.JobPods.List()
		for _, pod := range pods {
			for subdomain, network := range networksBySubdomain {
				if pod.Labels[shared.PrivateNetworkLabel(subdomain)] != "true" &&
					pod.Labels[shared.PrivateNetworkMembershipLabel(network.Id)] != "true" {
					continue
				}

				memberId := pod.Labels["ucloud.dk/jobId"]
				member, ok := ctrl.JobRetrieve(memberId)
				if ok {
					network.Members = append(network.Members, IntrospectedNetworkMember{
						Id:        member.Id,
						Name:      pod.Spec.Hostname,
						Fqdn:      fmt.Sprintf("%s.%s.%s.svc.cluster.local", pod.Spec.Hostname, pod.Spec.Subdomain, shared.ServiceConfig.Compute.Namespace),
						Labels:    member.Specification.Labels,
						Addresses: privateNetworkMemberAddresses(pod, network.Subdomain),
					})
				}
			}
		}

		result := IntrospectNetworksResponse{}
		for _, network := range networksBySubdomain {
			result.Networks = append(result.Networks, *network)
		}

		return result, nil
	})

	UcxPublish.Handler(func(info rpc.RequestInfo, request UcxPublishRequest) (UcxPublishResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return UcxPublishResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return UcxPublishResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		appName := strings.TrimSpace(request.AppName)
		appVersion := strings.TrimSpace(request.AppVersion)
		projects := shared.ServiceConfig.Compute.Ucx.Publish[appName]
		project := job.Owner.Project.Value
		if project == "" || len(projects) == 0 || !slices.Contains(projects, project) {
			return UcxPublishResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}

		ucloudPath, ok := shared.ContainerPathToUCloudFileMount(job, request.ContainerPath)
		if !ok {
			return UcxPublishResponse{}, util.HttpErr(http.StatusBadRequest, "container path is not part of a UCloud file mount")
		}

		internalPath, ok, _ := filesystem.UCloudToInternal(ucloudPath)
		if !ok {
			return UcxPublishResponse{}, util.HttpErr(http.StatusBadRequest, "could not resolve UCloud path")
		}

		result, err := ucxdelivery.PublishVersion(shared.ServiceConfig.FileSystem.MountPoint, appName, appVersion, internalPath)
		if err != nil {
			return UcxPublishResponse{}, util.HttpErr(http.StatusBadRequest, "%s", err.Error())
		}

		return UcxPublishResponse{
			UCloudPath: ucloudPath,
			BinaryName: result.BinaryName,
		}, nil
	})

	InterfaceExpose.Handler(func(info rpc.RequestInfo, request InterfaceExposeRequest) (InterfaceExposeResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return InterfaceExposeResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return InterfaceExposeResponse{}, util.HttpErr(http.StatusNotFound, "job not found")
		}

		dyn, hostname, regErr := ctrl.JobRegisterDynamicInterface(job, 0, request.Name, request.Port, request.TLS)
		if regErr != nil {
			return InterfaceExposeResponse{}, regErr
		}

		probeStatus := shared.ProbeTcpTarget(cfg.HostInfo{
			Address: shared.JobHostName(job, 0),
			Port:    dyn.Port,
		})
		reachable := probeStatus == "reachable"
		warning := ""
		if probeStatus != "" && !reachable {
			warning = fmt.Sprintf("Port %d is not reachable on the job pod IP (probe: %s). Ensure the server is running and listening on 0.0.0.0 rather than 127.0.0.1.", dyn.Port, probeStatus)
		}

		return InterfaceExposeResponse{
			JobId: job.Id,
			Interface: JobInterfaceInfo{
				Name:        dyn.Target,
				Port:        dyn.Port,
				TLS:         dyn.TLS,
				Hostname:    hostname,
				Reachable:   reachable,
				ProbeStatus: probeStatus,
			},
			Warning: warning,
		}, nil
	})

	InterfaceList.Handler(func(info rpc.RequestInfo, request IntrospectAuthRequest) (InterfaceListResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return InterfaceListResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return InterfaceListResponse{}, util.HttpErr(http.StatusNotFound, "job not found")
		}

		targets := ctrl.JobResolveDynamicTargets(job)
		items := make([]JobInterfaceInfo, 0, len(targets))
		for _, target := range targets {
			if target.Type != orc.InteractiveSessionTypeWeb || target.Rank != 0 {
				continue
			}
			hostname, _ := ctrl.JobPrivateWebHostname(job.Id, target.Rank, target.Target)
			items = append(items, JobInterfaceInfo{
				Name:     target.Target,
				Port:     target.Port,
				TLS:      target.TLS,
				Hostname: hostname,
			})
		}
		return InterfaceListResponse{
			JobId:      job.Id,
			Interfaces: items,
		}, nil
	})

	InterfaceRemove.Handler(func(info rpc.RequestInfo, request InterfaceRemoveRequest) (InterfaceRemoveResponse, *util.HttpError) {
		jobId, _, ok := Authenticate(request.Token)
		if !ok {
			return InterfaceRemoveResponse{}, util.HttpErr(http.StatusForbidden, "forbidden")
		}
		job, ok := ctrl.JobRetrieve(jobId)
		if !ok {
			return InterfaceRemoveResponse{}, util.HttpErr(http.StatusNotFound, "job not found")
		}

		if remErr := ctrl.JobUnregisterDynamicInterface(job, 0, request.Name); remErr != nil {
			return InterfaceRemoveResponse{}, remErr
		}
		return InterfaceRemoveResponse{Removed: true}, nil
	})
}

func EnsureToken(jobId string, vmaSrvToken util.Option[string]) (string, string) {
	newToken := util.SecureToken()
	newSrvToken := util.SecureToken()
	if vmaSrvToken.Present {
		newSrvToken = vmaSrvToken.Value
	}

	token, srvToken, _ := db.NewTx3(func(tx *db.Transaction) (string, string, bool) {
		db.Exec(
			tx,
			`
				insert into k8s.job_introspection_tokens(job_id, token, vma_srv_token)
				values (:job_id, :token, :vma_srv_token)
				on conflict (job_id) do nothing
			`,
			db.Params{
				"job_id":        jobId,
				"token":         newToken,
				"vma_srv_token": optStringToSql(util.OptValue(newSrvToken)),
			},
		)

		row, rowOk := db.Get[struct {
			Token       string
			VmaSrvToken sql.Null[string]
		}](
			tx,
			`
				select token, vma_srv_token
				from k8s.job_introspection_tokens
				where job_id = :job_id
			`,
			db.Params{"job_id": jobId},
		)

		srv := ""
		if row.VmaSrvToken.Valid {
			srv = row.VmaSrvToken.V
		}
		return row.Token, srv, rowOk
	})
	return token, srvToken
}

func UcxSessionToken(jobId string) string {
	token, srvToken, ok := db.NewTx3(func(tx *db.Transaction) (string, string, bool) {
		row, rowOk := db.Get[struct {
			Token       string
			VmaSrvToken sql.Null[string]
		}](
			tx,
			`
				select token, vma_srv_token
				from k8s.job_introspection_tokens
				where job_id = :job_id
			`,
			db.Params{"job_id": jobId},
		)

		srv := ""
		if row.VmaSrvToken.Valid {
			srv = row.VmaSrvToken.V
		}
		return row.Token, srv, rowOk
	})

	if !ok {
		return ""
	}

	if srvToken != "" {
		return srvToken
	}
	return token
}

func StoreToken(jobId string, token string, vmaSrvToken util.Option[string]) {
	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				insert into k8s.job_introspection_tokens(job_id, token, vma_srv_token)
				values (:job_id, :token, :vma_srv_token)
				on conflict (job_id) do update set
					token = excluded.token,
					vma_srv_token = excluded.vma_srv_token
			`,
			db.Params{
				"job_id":        jobId,
				"token":         token,
				"vma_srv_token": optStringToSql(vmaSrvToken),
			},
		)
	})
}

func DeleteTokens(jobIds []string) {
	if len(jobIds) == 0 {
		return
	}
	syncthing_metrics.SyncthingSnapshots.Remove(jobIds)

	db.NewTx0(func(tx *db.Transaction) {
		db.Exec(
			tx,
			`
				delete from k8s.job_introspection_tokens
				where job_id = some(:job_ids)
			`,
			db.Params{"job_ids": jobIds},
		)
	})
}

func Authenticate(token string) (string, util.Option[string], bool) {
	return db.NewTx3(func(tx *db.Transaction) (string, util.Option[string], bool) {
		row, ok := db.Get[struct {
			JobId       string
			VmaSrvToken sql.Null[string]
		}](
			tx,
			`
				select job_id, vma_srv_token
				from k8s.job_introspection_tokens
				where token = :token
			`,
			db.Params{"token": token},
		)

		if ok {
			return row.JobId, util.SqlNullToOpt(row.VmaSrvToken), true
		}
		return "", util.OptNone[string](), false
	})
}

func serviceIp(jobId string) string {
	service, err := shared.K8sClient.CoreV1().Services(shared.ServiceConfig.Compute.Namespace).Get(
		context.Background(),
		shared.ServiceName(jobId),
		meta.GetOptions{},
	)
	if err != nil || service == nil {
		return ""
	}
	return service.Spec.ClusterIP
}

type introspectedNetworkStatusEntry struct {
	Name      string   `json:"name"`
	Interface string   `json:"interface"`
	Ips       []string `json:"ips"`
	Mac       string   `json:"mac"`
}

func privateNetworkMemberAddresses(pod *corev1.Pod, subdomain string) []string {
	raw := pod.Annotations[shared.PrivateNetworkNetworkStatusAnnotation]
	if raw == "" {
		return nil
	}

	var entries []introspectedNetworkStatusEntry
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return nil
	}

	for _, entry := range entries {
		nadName := entry.Name
		if name, _, found := strings.Cut(entry.Name, "/"); found {
			nadName = name
		}
		if nadName != subdomain {
			continue
		}

		addresses := make([]string, 0, len(entry.Ips))
		for _, ip := range entry.Ips {
			if parsed, err := netip.ParseAddr(ip); err == nil && parsed.Is4() {
				addresses = append(addresses, ip)
			}
		}
		return addresses
	}

	return nil
}

func optStringToSql(value util.Option[string]) sql.Null[string] {
	if value.Present {
		return sql.Null[string]{V: value.Value, Valid: true}
	}
	return sql.Null[string]{}
}
