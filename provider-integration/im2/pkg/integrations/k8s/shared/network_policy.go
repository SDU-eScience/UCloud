package shared

import (
	"net"
	"net/netip"
	"slices"
	"strings"

	core "k8s.io/api/core/v1"
	networking "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

const (
	JobFirewallSensitiveLabel = "ucloud.dk/firewallSensitive"
	JobBlockInternetParam     = "ucBlockInternet"
)

var jobInternetApply func(jobId string, enabled bool) *util.HttpError

func JobRegisterInternetApply(fn func(jobId string, enabled bool) *util.HttpError) {
	jobInternetApply = fn
}

func JobApplyInternetAccess(jobId string, enabled bool) *util.HttpError {
	jobId = strings.TrimSpace(jobId)
	if jobId == "" {
		return util.UserHttpError("Job ID is required")
	}
	if jobInternetApply == nil {
		return util.UserHttpError("Internet access management is not available")
	}
	return jobInternetApply(jobId, enabled)
}

var privateNetworkCIDRBlocks = []string{
	"10.0.0.0/8",
	"100.64.0.0/10",
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
}

func AllowNetworkFromSubnet(policy *networking.NetworkPolicy, subnet string) {
	spec := &policy.Spec
	spec.Ingress = append(spec.Ingress, networking.NetworkPolicyIngressRule{
		From: []networking.NetworkPolicyPeer{
			{
				IPBlock: &networking.IPBlock{
					CIDR: subnet,
				},
			},
		},
	})
}

func AllowNetworkToSubnet(policy *networking.NetworkPolicy, subnet string) {
	spec := &policy.Spec
	spec.Egress = append(spec.Egress, networking.NetworkPolicyEgressRule{
		To: []networking.NetworkPolicyPeer{
			{
				IPBlock: &networking.IPBlock{
					CIDR: subnet,
				},
			},
		},
	})
}

func AllowNetworkToPublicInternet(policy *networking.NetworkPolicy, ports []int32) {
	policy.Spec.Egress = append(policy.Spec.Egress, PublicInternetEgressRule(ports))
}

func PrivateNetworkInternetEgressExceptions() []string {
	except := privateNetworkInternetEgressExceptions()
	settings := ServiceConfig.Compute.PrivateNetworks
	if settings.Enabled {
		for _, pool := range settings.CidrPools {
			prefix, err := netip.ParsePrefix(pool)
			if err != nil || prefix.Addr().Is4() {
				continue
			}
			canonical := prefix.Masked().String()
			if !slices.Contains(except, canonical) {
				except = append(except, canonical)
			}
		}
	}
	slices.Sort(except)
	return except
}

func privateNetworkInternetEgressExceptions() []string {
	except := append([]string{}, privateNetworkCIDRBlocks...)

	settings := ServiceConfig.Compute.PrivateNetworks
	if settings.Enabled {
		for _, pool := range settings.CidrPools {
			prefix, err := netip.ParsePrefix(pool)
			if err != nil || !prefix.Addr().Is4() {
				continue
			}
			canonical := prefix.Masked().String()
			if !slices.Contains(except, canonical) {
				except = append(except, canonical)
			}
		}
	}

	slices.Sort(except)
	return except
}

func ClusterDNSEgressRule() networking.NetworkPolicyEgressRule {
	dnsPorts := []networking.NetworkPolicyPort{
		{Protocol: util.Pointer(core.ProtocolUDP), Port: &intstr.IntOrString{Type: intstr.Int, IntVal: 53}},
		{Protocol: util.Pointer(core.ProtocolTCP), Port: &intstr.IntOrString{Type: intstr.Int, IntVal: 53}},
	}
	return networking.NetworkPolicyEgressRule{
		Ports: dnsPorts,
		To: []networking.NetworkPolicyPeer{
			{
				NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
				PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "kube-dns"}},
			},
			{
				NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "kube-system"}},
				PodSelector:       &metav1.LabelSelector{MatchLabels: map[string]string{"k8s-app": "coredns"}},
			},
		},
	}
}

func AllowNetworkToClusterDNS(policy *networking.NetworkPolicy) {
	policy.Spec.Egress = append(policy.Spec.Egress, ClusterDNSEgressRule())
}

func IM2EgressRule() networking.NetworkPolicyEgressRule {
	peers := []networking.NetworkPolicyPeer{
		{
			NamespaceSelector: &metav1.LabelSelector{MatchLabels: map[string]string{"kubernetes.io/metadata.name": "ucloud-im"}},
		},
	}
	if ip := net.ParseIP(strings.TrimSpace(ProviderHostname)); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			peers = append(peers, networking.NetworkPolicyPeer{
				IPBlock: &networking.IPBlock{CIDR: ip4.String() + "/32"},
			})
		} else {
			peers = append(peers, networking.NetworkPolicyPeer{
				IPBlock: &networking.IPBlock{CIDR: ip.String() + "/128"},
			})
		}
	}
	return networking.NetworkPolicyEgressRule{
		Ports: []networking.NetworkPolicyPort{
			{Protocol: util.Pointer(core.ProtocolTCP), Port: &intstr.IntOrString{Type: intstr.Int, IntVal: 42000}},
		},
		To: peers,
	}
}

func AllowNetworkToIM2(policy *networking.NetworkPolicy) {
	policy.Spec.Egress = append(policy.Spec.Egress, IM2EgressRule())
}

func DenyNetworkToPublicInternet(policy *networking.NetworkPolicy) {
	policy.Spec.Egress = append(policy.Spec.Egress, networking.NetworkPolicyEgressRule{
		To: []networking.NetworkPolicyPeer{
			{
				IPBlock: &networking.IPBlock{
					CIDR:   "0.0.0.0/0",
					Except: append([]string{}, privateNetworkCIDRBlocks...),
				},
			},
		},
	})
}

func PublicInternetEgressRule(ports []int32) networking.NetworkPolicyEgressRule {
	var portEntries []networking.NetworkPolicyPort
	for _, port := range ports {
		portEntries = append(portEntries, networking.NetworkPolicyPort{
			Protocol: util.Pointer(core.ProtocolTCP),
			Port:     &intstr.IntOrString{Type: intstr.Int, IntVal: port},
		})
	}
	return networking.NetworkPolicyEgressRule{
		Ports: portEntries,
		To: []networking.NetworkPolicyPeer{
			{
				IPBlock: &networking.IPBlock{
					CIDR:   "0.0.0.0/0",
					Except: privateNetworkInternetEgressExceptions(),
				},
			},
		},
	}
}

func AllowNetworkFromWorld(policy *networking.NetworkPolicy, proto []orc.PortRangeAndProto) {
	var portEntries []networking.NetworkPolicyPort
	for _, entry := range proto {
		portEntries = append(portEntries, networking.NetworkPolicyPort{
			Protocol: util.Pointer(core.Protocol(entry.Protocol)),
			Port: &intstr.IntOrString{
				Type:   intstr.Int,
				IntVal: int32(entry.Start),
			},
			EndPort: util.Pointer(int32(entry.End)),
		})
	}

	policy.Spec.Ingress = append(policy.Spec.Ingress, networking.NetworkPolicyIngressRule{
		Ports: portEntries,
		From: []networking.NetworkPolicyPeer{
			{
				NamespaceSelector: &metav1.LabelSelector{},
			},
			{
				NamespaceSelector: &metav1.LabelSelector{},
			},
			{
				IPBlock: &networking.IPBlock{
					CIDR: "0.0.0.0/0",
				},
			},
		},
	})
}

func ServiceName(jobId string) string {
	return "j-" + jobId
}

func FirewallName(jobId string) string {
	return "policy-" + jobId
}

func FirewallJobId(policyName string) string {
	return strings.TrimPrefix(policyName, "policy-")
}
