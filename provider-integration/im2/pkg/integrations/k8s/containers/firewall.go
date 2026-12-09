package containers

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"time"

	"ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/shared"

	core "k8s.io/api/core/v1"
	networking "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	v1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

func jobBlockInternetParameterEnabled(job *orc.Job) bool {
	if job == nil {
		return false
	}
	param, ok := job.Specification.Parameters[shared.JobBlockInternetParam]
	if !ok || param.Type != orc.AppParameterValueTypeBoolean {
		return false
	}
	enabled, _ := param.Value.(bool)
	return enabled
}

func appendEgressRuleUnique(policy *networking.NetworkPolicy, rule networking.NetworkPolicyEgressRule) {
	for _, existing := range policy.Spec.Egress {
		if reflect.DeepEqual(existing, rule) {
			return
		}
	}
	policy.Spec.Egress = append(policy.Spec.Egress, rule)
}

func jobApplyInternetAccess(jobId string, enabled bool) *util.HttpError {
	job, ok := controller.JobRetrieve(jobId)
	if !ok || job == nil {
		return util.UserHttpError("Job could not be found")
	}
	isSensitive := shared.IsSensitiveProject(job.Owner.Project.Value)
	if isSensitive {
		if enabled {
			return util.UserHttpError("Internet access cannot be enabled in a sensitive project")
		}
		return nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if !enabled {
		policies := K8sClient.NetworkingV1().NetworkPolicies(ServiceConfig.Compute.Namespace)
		dnsRule := shared.ClusterDNSEgressRule()
		im2Rule := shared.IM2EgressRule()
		for {
			if ctx.Err() != nil {
				return util.UserHttpError("timed out updating job network policy")
			}
			policy, err := policies.Get(ctx, shared.FirewallName(jobId), v1.GetOptions{})
			if err == nil {
				before := len(policy.Spec.Egress)
				appendEgressRuleUnique(policy, dnsRule)
				appendEgressRuleUnique(policy, im2Rule)
				if len(policy.Spec.Egress) != before {
					_, err = policies.Update(ctx, policy, v1.UpdateOptions{})
				}
			}
			if err == nil || apierrors.IsNotFound(err) {
				break
			}
			if !apierrors.IsConflict(err) {
				return util.HttpErrorFromErr(err)
			}
			select {
			case <-ctx.Done():
				return util.UserHttpError("timed out updating job network policy")
			case <-time.After(200 * time.Millisecond):
			}
		}
	}

	var labelVal any
	if !enabled {
		labelVal = "true"
	}
	labelPatch, err := json.Marshal(map[string]any{
		"metadata": map[string]any{
			"labels": map[string]any{
				shared.JobFirewallSensitiveLabel: labelVal,
			},
		},
	})
	if err != nil {
		return util.HttpErrorFromErr(err)
	}
	idLabel := shared.JobIdLabel(jobId)
	selector := fmt.Sprintf("%s=%s", idLabel.First, idLabel.Second)
	pods, err := K8sClient.CoreV1().Pods(ServiceConfig.Compute.Namespace).List(ctx, v1.ListOptions{LabelSelector: selector})
	if err != nil {
		return util.HttpErrorFromErr(err)
	}
	for i := range pods.Items {
		podName := pods.Items[i].Name
		if _, patchErr := K8sClient.CoreV1().Pods(ServiceConfig.Compute.Namespace).Patch(
			ctx,
			podName,
			types.MergePatchType,
			labelPatch,
			v1.PatchOptions{},
		); patchErr != nil && !apierrors.IsNotFound(patchErr) {
			return util.HttpErrorFromErr(patchErr)
		}
	}
	return nil
}

func prepareFirewallOnJobCreate(
	job *orc.Job,
	pod *core.Pod,
	firewall *networking.NetworkPolicy,
	service *core.Service,
) {
	if pod == nil || firewall == nil || service == nil {
		// Nothing to do if we are not supposed to touch the resources
		return
	}

	isSensitiveProject := shared.IsSensitiveProject(job.Owner.Project.Value)
	if isSensitiveProject {
		pod.ObjectMeta.Labels[shared.JobFirewallSensitiveLabel] = "true"
	} else if jobBlockInternetParameterEnabled(job) {
		pod.ObjectMeta.Labels[shared.JobFirewallSensitiveLabel] = "true"
		appendEgressRuleUnique(firewall, shared.ClusterDNSEgressRule())
		appendEgressRuleUnique(firewall, shared.IM2EgressRule())
	}

	var peers []orc.AppParameterValue

	for _, v := range job.Specification.Parameters {
		if v.Type == orc.AppParameterValueTypePeer {
			peers = append(peers, v)
		}
	}

	for _, v := range job.Specification.Resources {
		if v.Type == orc.AppParameterValueTypePeer {
			peers = append(peers, v)
		}
	}

	for _, peer := range peers {
		allowNetworkFrom(firewall, peer.JobId)
		allowNetworkTo(firewall, peer.JobId)

		peerPod := findPodByJobIdAndRank(peer.JobId, 0)
		if peerPod.Present {
			pod.Spec.HostAliases = append(pod.Spec.HostAliases, core.HostAlias{
				IP:        peerPod.Value.Status.PodIP,
				Hostnames: []string{peer.Hostname},
			})
		}
	}

	// Update the networking policy of the peer containers
	if len(peers) > 0 {
		labelSelector := k8PodSelectorForJob(job.Id)

		ingressPatch, err := json.Marshal(
			[]networkPolicyIngressPatch{
				{
					Op:   "add",
					Path: "/spec/ingress/-",
					Value: networking.NetworkPolicyIngressRule{
						From: []networking.NetworkPolicyPeer{{
							PodSelector: &labelSelector,
						}},
					},
				},
			},
		)

		egressPatch, err := json.Marshal(
			[]networkPolicyEgressPatch{
				{
					Op:   "add",
					Path: "/spec/egress/-",
					Value: networking.NetworkPolicyEgressRule{
						To: []networking.NetworkPolicyPeer{{
							PodSelector: &labelSelector,
						}},
					},
				},
			},
		)

		if err != nil {
			log.Info("Failed to marshal networking policy patches")
		}

		networkingPolicies := K8sClient.NetworkingV1().NetworkPolicies(ServiceConfig.Compute.Namespace)
		ctx, _ := context.WithDeadline(context.Background(), time.Now().Add(10*time.Second))

		for _, peer := range peers {
			peerPod := findPodByJobIdAndRank(peer.JobId, 0)
			if peerPod.Present {
				_, err := networkingPolicies.Patch(ctx, shared.FirewallName(peer.JobId), types.JSONPatchType, ingressPatch, v1.PatchOptions{})
				if err != nil {
					log.Info("Failed to patch ingress: %v", err)
				}

				_, err = networkingPolicies.Patch(ctx, shared.FirewallName(peer.JobId), types.JSONPatchType, egressPatch, v1.PatchOptions{})
				if err != nil {
					log.Info("Failed to patch egress: %v", err)
				}
			}
		}
	}
}

type networkPolicyIngressPatch struct {
	Op    string                              `json:"op"`
	Path  string                              `json:"path"`
	Value networking.NetworkPolicyIngressRule `json:"value"`
}

type networkPolicyEgressPatch struct {
	Op    string                             `json:"op"`
	Path  string                             `json:"path"`
	Value networking.NetworkPolicyEgressRule `json:"value"`
}
