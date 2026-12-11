package job_introspection

import (
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
)

const baseContext = "internal/job-introspection"

type IntrospectAuthRequest struct {
	Token string `json:"token"`
}

type IntrospectJobResponse struct {
	Job       orcapi.Job `json:"job"`
	ServiceIp string     `json:"serviceIp"`
}

var IntrospectJob = rpc.Call[IntrospectAuthRequest, IntrospectJobResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "job",
}

type IntrospectNetworksResponse struct {
	Networks []IntrospectedNetwork `json:"networks"`
}

type IntrospectedNetwork struct {
	Id        string                      `json:"id"`
	Name      string                      `json:"name"`
	Subdomain string                      `json:"subdomain"`
	Members   []IntrospectedNetworkMember `json:"members"`
}

type IntrospectedNetworkMember struct {
	Id        string            `json:"id"`
	Name      string            `json:"name"`
	Fqdn      string            `json:"fqdn"`
	Labels    map[string]string `json:"labels"`
	Addresses []string          `json:"addresses,omitempty"`
}

var IntrospectNetworks = rpc.Call[IntrospectAuthRequest, IntrospectNetworksResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "networks",
}

type UcxPublishRequest struct {
	Token         string `json:"token"`
	AppName       string `json:"appName"`
	AppVersion    string `json:"appVersion"`
	ContainerPath string `json:"containerPath"`
}

type UcxPublishResponse struct {
	UCloudPath string `json:"ucloudPath"`
	BinaryName string `json:"binaryName"`
}

var UcxPublish = rpc.Call[UcxPublishRequest, UcxPublishResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "ucxPublish",
}

type JobInterfaceInfo struct {
	Name        string `json:"name"`
	Port        int    `json:"port"`
	TLS         bool   `json:"tls,omitempty"`
	Hostname    string `json:"hostname"`
	Reachable   bool   `json:"reachable,omitempty"`
	ProbeStatus string `json:"probeStatus,omitempty"`
}

type InterfaceExposeRequest struct {
	Token string `json:"token"`
	Name  string `json:"name"`
	Port  int    `json:"port"`
	TLS   bool   `json:"tls,omitempty"`
}

type InterfaceExposeResponse struct {
	JobId     string           `json:"jobId"`
	Interface JobInterfaceInfo `json:"interface"`
	Warning   string           `json:"warning,omitempty"`
}

var InterfaceExpose = rpc.Call[InterfaceExposeRequest, InterfaceExposeResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "interfaceExpose",
}

type InterfaceListResponse struct {
	JobId      string             `json:"jobId"`
	Interfaces []JobInterfaceInfo `json:"interfaces"`
}

var InterfaceList = rpc.Call[IntrospectAuthRequest, InterfaceListResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "interfaceList",
}

type InterfaceRemoveRequest struct {
	Token string `json:"token"`
	Name  string `json:"name"`
}

type InterfaceRemoveResponse struct {
	Removed bool `json:"removed"`
}

var InterfaceRemove = rpc.Call[InterfaceRemoveRequest, InterfaceRemoveResponse]{
	BaseContext: baseContext,
	Convention:  rpc.ConventionUpdate,
	Roles:       rpc.RolesPublic,
	Operation:   "interfaceRemove",
}
