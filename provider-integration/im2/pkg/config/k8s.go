package config

import (
	"encoding/binary"
	"fmt"
	"math"
	"net"
	"net/netip"
	"strings"
	"time"

	"github.com/distribution/reference"
	"gopkg.in/yaml.v3"
	apm "ucloud.dk/shared/pkg/accounting"
	"ucloud.dk/shared/pkg/cfgutil"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

type ServicesConfigurationKubernetes struct {
	FileSystem        KubernetesFileSystem
	Compute           KubernetesCompute
	Registry          KubernetesRegistryConfiguration
	SensitiveProjects []string
}

type KubernetesRegistryConfiguration struct {
	Enabled  bool
	Host     string
	Secrets  KubernetesRegistrySecrets
	Snapshot KubernetesRegistrySnapshotConfiguration
}

type KubernetesRegistrySecrets struct {
	AuthSharedSecret     string
	RegistrySharedSecret string
}

type KubernetesRegistrySnapshotConfiguration struct {
	ContainerdSocket    string
	ContainerdNamespace string
	HelperImage         string
	DeadlineSeconds     int
}

type KubernetesFileSystem struct {
	Name             string
	MountPoint       string
	TrashStagingArea string
	ClaimName        string
	BillingUnit      string
	ScanMethod       KubernetesFileSystemScanMethod
	MetadataCatalog  KubernetesMetadataCatalog
}

type KubernetesMetadataCatalog struct {
	Enabled           bool
	EnableIntegration bool
	IOPS              int
	ParallelScans     int
	ParallelLookups   int
	EntriesPerSSTable int
}

type KubernetesFileSystemScanMethod struct {
	Type              K8sScanMethodType
	ExtendedAttribute string
}

type K8sScanMethodType string

const (
	K8sScanMethodTypeWalk              K8sScanMethodType = "Walk"
	K8sScanMethodTypeExtendedAttribute K8sScanMethodType = "Xattr"
	K8sScanMethodTypeDevFile           K8sScanMethodType = "Development"
)

const (
	BillingUnitGb    = "GB"
	BillingUnitBytes = "B"
)

var BillingUnitValues = []string{
	BillingUnitGb,
	BillingUnitBytes,
}

var K8sScanMethodTypeValues = []K8sScanMethodType{
	K8sScanMethodTypeWalk,
	K8sScanMethodTypeExtendedAttribute,
	K8sScanMethodTypeDevFile,
}

type KubernetesWebConfiguration struct {
	Enabled bool
	Prefix  string
	Suffix  string
}

type KubernetesIpConfiguration struct {
	Enabled bool
	Name    string
}

type KubernetesPrivateNetworks struct {
	Enabled           bool
	CidrPools         []string
	DefaultPrefixLen  int
	ForbiddenCidrs    []string
	MaxNetworksPerJob int
	Infiniband        KubernetesInfiniband
}

type KubernetesInfiniband struct {
	Enabled          bool
	CidrPools        []string
	RdmaResourceName string
	DeviceLabel      string
	Reclaim          KubernetesReclaimPolicy
}

type KubernetesReclaimPolicy struct {
	Enabled              bool
	LowWatermarkPercent  int
	HighWatermarkPercent int
	GracePeriod          time.Duration
	MinAge               time.Duration
	MaxPerRun            int
}

type KubernetesPublicLinkConfiguration struct {
	Enabled bool
	Name    string
	Prefix  string
	Suffix  string
}

type KubernetesVirtualMachines struct {
	Enabled bool
	Storage struct {
		Type     KubernetesVmVolMode
		HostPath string
		Csi      KubernetesVmVolCsiConfig
	}
}

type KubernetesVmVolCsiConfig struct {
	StorageClassName string
	Driver           string
	NodeStageSecret  util.Option[KubernetesVmVolCsiSecretRef]
	VolumeAttributes map[string]string
	SubpathField     string
}

type KubernetesVmVolCsiSecretRef struct {
	Name      string
	Namespace string
}

type KubernetesVmVolMode string

const (
	KubernetesVmVolHostPath KubernetesVmVolMode = "HostPath"
	KubernetesVmVolCsi      KubernetesVmVolMode = "CsiStaticPv"
	KubernetesVmVolCdi      KubernetesVmVolMode = "ContainerImporter"
)

var KubernetesVmVolModeOptions = []KubernetesVmVolMode{
	KubernetesVmVolHostPath,
	KubernetesVmVolCsi,
}

type KubernetesIntegratedTerminal struct {
	Enabled      bool
	Image        util.Option[string]
	MountBaseDir string
	NodeSelector map[string]string
}

type KubernetesSshConfiguration struct {
	Enabled   bool
	IpAddress string
	Hostname  util.Option[string]
	PortMin   int
	PortMax   int
}

type KubernetesSyncthingConfiguration struct {
	Enabled               bool
	IpAddress             string
	PortMin               int
	PortMax               int
	DevelopmentSourceCode string
	RelaysEnabled         bool
}

type KubernetesInferenceConfiguration struct {
	Enabled             bool
	Authority           string
	Provider            KubernetesInferenceProvider
	BackendServer       string
	DevelopmentProvider string
	Development         KubernetesInferenceDevelopmentConfiguration
	Dynamo              KubernetesInferenceDynamoConfiguration
	Access              KubernetesInferenceAccessConfiguration
	ExternalHosts       []string
}

type KubernetesInferenceProvider string

const (
	KubernetesInferenceProviderDevelopment KubernetesInferenceProvider = "development"
	KubernetesInferenceProviderDynamo      KubernetesInferenceProvider = "dynamo"
)

var KubernetesInferenceProviderOptions = []KubernetesInferenceProvider{
	KubernetesInferenceProviderDevelopment,
	KubernetesInferenceProviderDynamo,
}

type KubernetesInferenceDevelopmentConfiguration struct {
	Provider string
	Server   string
}

type KubernetesInferenceDynamoConfiguration struct {
	Namespace string
}

type KubernetesInferenceAccessConfiguration struct {
	Administrators []string
	Testers        []string
}

type KubernetesUcxConfiguration struct {
	Publish map[string][]string `json:"publish" yaml:"publish"`
}

type KubernetesCompute struct {
	Machines                        map[string]K8sMachineCategory
	MachineImpersonation            map[string]string
	AllowedRegistries               []string
	EstimatedContainerDownloadSpeed float64 // MB/s
	AccountingIntervalSeconds       int
	Namespace                       string
	TaskNamespace                   string
	TaskNodeSelector                map[string]string
	Web                             KubernetesWebConfiguration
	PublicIps                       KubernetesIpConfiguration
	PrivateNetworks                 KubernetesPrivateNetworks
	PublicLinks                     KubernetesPublicLinkConfiguration
	Ssh                             KubernetesSshConfiguration
	Syncthing                       KubernetesSyncthingConfiguration
	IntegratedTerminal              KubernetesIntegratedTerminal
	VirtualMachines                 KubernetesVirtualMachines
	Modules                         map[string]KubernetesModuleEntry
	Inference                       KubernetesInferenceConfiguration
	Ucx                             KubernetesUcxConfiguration
}

func (c *KubernetesCompute) ResolveMachine(name, category string) (K8sMachineCategory, K8sMachineCategoryGroup, K8sMachineConfiguration, bool) {
	cat, ok := c.Machines[category]
	if !ok {
		return K8sMachineCategory{}, K8sMachineCategoryGroup{}, K8sMachineConfiguration{}, false
	}

	for groupName, group := range cat.Groups {
		for _, machineConfig := range group.Configs {
			mgName := BuildMachineName(category, groupName, group, machineConfig)
			if mgName == name {
				return cat, group, machineConfig, true
			}
		}
	}

	return K8sMachineCategory{}, K8sMachineCategoryGroup{}, K8sMachineConfiguration{}, false
}

func pickResource(resource MachineResourceType, machineConfig K8sMachineConfiguration) int {
	switch resource {
	case MachineResourceTypeCpu:
		return machineConfig.AdvertisedCpu
	case MachineResourceTypeGpu:
		return machineConfig.Gpu
	case MachineResourceTypeMemory:
		return machineConfig.MemoryInGigabytes
	default:
		log.Warn("Unhandled machine resource type: %v", resource)
		return 0
	}
}

func BuildMachineName(categoryName, groupName string, group K8sMachineCategoryGroup, machineConfig K8sMachineConfiguration) string {
	switch group.NameSuffix {
	case MachineResourceTypeCpu:
		return fmt.Sprintf("%v-%v", groupName, pickResource(group.NameSuffix, machineConfig))
	case MachineResourceTypeCpuV2:
		cpuSuffix := "vcpu"
		if group.Fraction.Numerator != 1 || group.Fraction.Denominator != 1 {
			mcpu := 1000.0 * (float64(group.Fraction.Numerator) / float64(group.Fraction.Denominator))
			cpuSuffix = fmt.Sprintf("mcpu.%d", int(mcpu))
		}
		return fmt.Sprintf("%v-%v-%s", categoryName, pickResource(MachineResourceTypeCpu, machineConfig), cpuSuffix)
	case MachineResourceTypeGpu:
		return fmt.Sprintf("%v-%v", groupName, pickResource(group.NameSuffix, machineConfig))
	case MachineResourceTypeGpuV2:
		gpuSuffix := "gpu"
		if group.Fraction.Numerator != 1 || group.Fraction.Denominator != 1 {
			if strings.HasPrefix(group.GpuResourceType, "nvidia.com/") {
				gpuSuffix = fmt.Sprintf("mig.%dg", group.Fraction.Numerator)
			} else {
				gpuSuffix = fmt.Sprintf("frac.%dg", group.Fraction.Numerator)
			}
		}
		return fmt.Sprintf("%v-%v-%s", categoryName, pickResource(MachineResourceTypeGpu, machineConfig), gpuSuffix)
	case MachineResourceTypeMemory:
		return fmt.Sprintf("%v-%v", groupName, pickResource(group.NameSuffix, machineConfig))
	case MachineResourceTypeMemoryV2:
		return fmt.Sprintf("%v-%v-gb", categoryName, pickResource(MachineResourceTypeMemory, machineConfig))
	default:
		log.Warn("Unhandled machine resource type: %v", group.NameSuffix)
		return fmt.Sprintf("%v-%v", groupName, pickResource(group.NameSuffix, machineConfig))
	}
}

type KubernetesModuleEntry struct {
	Name       string              `json:"name"`
	VolSubPath string              `json:"claimSubPath"`
	HostPath   util.Option[string] `json:"hostPath"`
	ClaimName  util.Option[string] `json:"volumeClaim"`
}

type K8sMachineCategory struct {
	Payment                 PaymentInfo
	Groups                  map[string]K8sMachineCategoryGroup
	SystemReservedCpuMillis util.Option[int]
}

type K8sMachineCategoryGroup struct {
	GroupName            string
	NameSuffix           MachineResourceType
	Fraction             apm.Fraction
	Configs              []K8sMachineConfiguration
	CpuModel             string
	GpuModel             string
	MemoryModel          string
	AllowVirtualMachines bool
	AllowsContainers     bool
	GpuResourceType      string
	CustomRuntime        string
}

type K8sMachineConfiguration struct {
	AdvertisedCpu     int
	MemoryInGigabytes int
	Gpu               int
	Price             float64
}

func parseKubernetesServices(unmanaged bool, mode ServerMode, filePath string, services *yaml.Node) (bool, ServicesConfigurationKubernetes) {
	cfg := ServicesConfigurationKubernetes{}
	success := true

	sensitiveProjects, _ := cfgutil.GetChildOrNil(filePath, services, "sensitiveProjects")
	if sensitiveProjects != nil {
		cfgutil.Decode(filePath, sensitiveProjects, &cfg.SensitiveProjects, &success)
	}

	registryNode, _ := cfgutil.GetChildOrNil(filePath, services, "registry")
	if registryNode != nil {
		cfg.Registry.Enabled = cfgutil.RequireChildBool(filePath, registryNode, "enabled", &success)
		if cfg.Registry.Enabled {
			cfg.Registry.Host = cfgutil.RequireChildText(filePath, registryNode, "host", &success)
			secretsNode := cfgutil.RequireChild(filePath, registryNode, "secrets", &success)
			if secretsNode != nil {
				cfg.Registry.Secrets.AuthSharedSecret = cfgutil.RequireChildText(filePath, secretsNode, "authSharedSecret", &success)
				cfg.Registry.Secrets.RegistrySharedSecret = cfgutil.RequireChildText(filePath, secretsNode, "registrySharedSecret", &success)
			}

			cfg.Registry.Snapshot.ContainerdSocket = "/var/run/k3s/containerd/containerd.sock"
			cfg.Registry.Snapshot.ContainerdNamespace = "k8s.io"
			cfg.Registry.Snapshot.HelperImage = "dreg.cloud.sdu.dk/ucloud-dev/nerdctl-support:2.3.5"
			cfg.Registry.Snapshot.DeadlineSeconds = 3600
			snapshotNode, _ := cfgutil.GetChildOrNil(filePath, registryNode, "snapshot")
			if snapshotNode != nil {
				if value := cfgutil.OptionalChildText(filePath, snapshotNode, "containerdSocket", &success); value != "" {
					cfg.Registry.Snapshot.ContainerdSocket = value
				}
				if value := cfgutil.OptionalChildText(filePath, snapshotNode, "containerdNamespace", &success); value != "" {
					cfg.Registry.Snapshot.ContainerdNamespace = value
				}
				if value := cfgutil.OptionalChildText(filePath, snapshotNode, "helperImage", &success); value != "" {
					cfg.Registry.Snapshot.HelperImage = value
				}
				cfg.Registry.Snapshot.DeadlineSeconds = int(cfgutil.OptionalChildInt(
					filePath, snapshotNode, "deadlineSeconds", &success,
				).GetOrDefault(int64(cfg.Registry.Snapshot.DeadlineSeconds)))
			}
			if !strings.HasPrefix(cfg.Registry.Snapshot.ContainerdSocket, "/") {
				cfgutil.ReportError(filePath, registryNode, "registry.snapshot.containerdSocket must be an absolute path")
				success = false
			}
			if _, err := reference.ParseNormalizedNamed(cfg.Registry.Snapshot.HelperImage); err != nil {
				cfgutil.ReportError(filePath, registryNode, "registry.snapshot.helperImage must be a valid container image")
				success = false
			}
			if cfg.Registry.Snapshot.DeadlineSeconds <= 0 || cfg.Registry.Snapshot.DeadlineSeconds > 3600 {
				cfgutil.ReportError(filePath, registryNode, "registry.snapshot.deadlineSeconds must be between 1 and 3600")
				success = false
			}
		}
	}

	fsNode := cfgutil.RequireChild(filePath, services, "fileSystem", &success)
	{
		cfg.FileSystem.Name = cfgutil.RequireChildText(filePath, fsNode, "name", &success)
		cfg.FileSystem.MountPoint = cfgutil.RequireChildFolder(filePath, fsNode, "mountPoint", cfgutil.FileCheckReadWrite, &success)
		cfg.FileSystem.TrashStagingArea = cfgutil.RequireChildFolder(filePath, fsNode, "trashStagingArea", cfgutil.FileCheckReadWrite, &success)
		cfg.FileSystem.ClaimName = cfgutil.RequireChildText(filePath, fsNode, "claimName", &success)

		billingUnit, billingUnitPresent := cfgutil.OptionalChildEnum(filePath, fsNode, "billingUnit", BillingUnitValues, &success)
		if billingUnitPresent {
			cfg.FileSystem.BillingUnit = billingUnit
		} else {
			cfg.FileSystem.BillingUnit = BillingUnitGb
		}

		scanMethodNode, _ := cfgutil.GetChildOrNil(filePath, fsNode, "scanMethod")
		if scanMethodNode != nil {
			cfg.FileSystem.ScanMethod.Type = cfgutil.RequireChildEnum(filePath, scanMethodNode, "type",
				K8sScanMethodTypeValues, &success)

			switch cfg.FileSystem.ScanMethod.Type {
			case K8sScanMethodTypeWalk:
				// Do nothing

			case K8sScanMethodTypeExtendedAttribute:
				cfg.FileSystem.ScanMethod.ExtendedAttribute = cfgutil.RequireChildText(filePath, scanMethodNode,
					"xattr", &success)

			case K8sScanMethodTypeDevFile:
				// Do nothing
			}
		} else {
			cfg.FileSystem.ScanMethod.Type = K8sScanMethodTypeWalk
		}

		metadataNode, _ := cfgutil.GetChildOrNil(filePath, fsNode, "metadataCatalog")
		cfg.FileSystem.MetadataCatalog.Enabled = util.DevelopmentModeEnabled()
		cfg.FileSystem.MetadataCatalog.EnableIntegration = util.DevelopmentModeEnabled()
		cfg.FileSystem.MetadataCatalog.IOPS = 45_000
		cfg.FileSystem.MetadataCatalog.ParallelScans = 8
		cfg.FileSystem.MetadataCatalog.ParallelLookups = 32
		cfg.FileSystem.MetadataCatalog.EntriesPerSSTable = 1024 * 16
		if metadataNode != nil {
			if enabled, ok := cfgutil.OptionalChildBool(filePath, metadataNode, "enabled"); ok {
				cfg.FileSystem.MetadataCatalog.Enabled = enabled
			}
			if enabled, ok := cfgutil.OptionalChildBool(filePath, metadataNode, "enableIntegration"); ok {
				cfg.FileSystem.MetadataCatalog.EnableIntegration = enabled
			}
			cfg.FileSystem.MetadataCatalog.IOPS = int(cfgutil.OptionalChildInt(
				filePath, metadataNode, "iops", &success,
			).GetOrDefault(int64(cfg.FileSystem.MetadataCatalog.IOPS)))
			cfg.FileSystem.MetadataCatalog.ParallelScans = int(cfgutil.OptionalChildInt(
				filePath, metadataNode, "parallelScans", &success,
			).GetOrDefault(int64(cfg.FileSystem.MetadataCatalog.ParallelScans)))
			cfg.FileSystem.MetadataCatalog.ParallelLookups = int(cfgutil.OptionalChildInt(
				filePath, metadataNode, "parallelLookups", &success,
			).GetOrDefault(int64(cfg.FileSystem.MetadataCatalog.ParallelLookups)))
			cfg.FileSystem.MetadataCatalog.EntriesPerSSTable = int(cfgutil.OptionalChildInt(
				filePath, metadataNode, "entriesPerSSTable", &success,
			).GetOrDefault(int64(cfg.FileSystem.MetadataCatalog.EntriesPerSSTable)))
		}
		if cfg.FileSystem.MetadataCatalog.IOPS <= 0 || cfg.FileSystem.MetadataCatalog.ParallelScans < 2 ||
			cfg.FileSystem.MetadataCatalog.ParallelLookups < 1 || cfg.FileSystem.MetadataCatalog.EntriesPerSSTable < 10_000 {
			cfgutil.ReportError(filePath, fsNode, "metadataCatalog requires positive iops and parallelLookups, at least 2 parallelScans, and at least 10000 entriesPerSSTable")
			success = false
		}
	}

	computeNode := cfgutil.RequireChild(filePath, services, "compute", &success)
	allowedRegistriesNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "allowedRegistries")
	if allowedRegistriesNode != nil {
		cfgutil.Decode(filePath, allowedRegistriesNode, &cfg.Compute.AllowedRegistries, &success)
		for _, registry := range cfg.Compute.AllowedRegistries {
			registry = strings.TrimSpace(registry)
			parsed, err := reference.ParseNormalizedNamed(registry + "/ucloud-validation")
			if err != nil || reference.Domain(parsed) != registry {
				cfgutil.ReportError(filePath, allowedRegistriesNode, "invalid registry host: %s", registry)
				success = false
			}
		}
	}
	cfg.Compute.AccountingIntervalSeconds = int(cfgutil.OptionalChildInt(
		filePath, computeNode, "accountingIntervalSeconds", &success,
	).GetOrDefault(30))
	if cfg.Compute.AccountingIntervalSeconds < 1 {
		cfgutil.ReportError(filePath, computeNode, "accountingIntervalSeconds must be at least 1")
		success = false
	}

	cfg.Compute.Namespace = cfgutil.OptionalChildText(filePath, services, "namespace", &success)
	if cfg.Compute.Namespace == "" {
		cfg.Compute.Namespace = "ucloud-apps"
	}

	cfg.Compute.TaskNamespace = cfgutil.OptionalChildText(filePath, services, "taskNamespace", &success)
	if cfg.Compute.TaskNamespace == "" {
		cfg.Compute.TaskNamespace = "ucloud-tasks"
	}

	cfg.Compute.TaskNodeSelector = map[string]string{}
	taskNodeSelector, _ := cfgutil.GetChildOrNil(filePath, services, "taskNodeSelector")
	if taskNodeSelector != nil {
		if taskNodeSelector.Kind != yaml.MappingNode {
			cfgutil.ReportError(filePath, services, "expected taskNodeSelector to be a dictionary")
			return false, cfg
		}

		for i := 0; i < len(taskNodeSelector.Content); i += 2 {
			var key, value string
			_ = taskNodeSelector.Content[i].Decode(&key)
			_ = taskNodeSelector.Content[i+1].Decode(&value)
			cfg.Compute.TaskNodeSelector[key] = value
		}
	}

	// NOTE(Dan): Default value was based on several tests on the current production environment. Results were very
	// stable around 14.5MB/s. This result seems very low, but consistent. Thankfully, it is fairly rare that people
	// run containers that are not already present on the machine.
	cfg.Compute.EstimatedContainerDownloadSpeed = cfgutil.OptionalChildFloat(
		filePath,
		computeNode,
		"estimatedContainerDownloadSpeed",
		&success,
	).GetOrDefault(14.5)

	ucxNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "ucx")
	if ucxNode != nil {
		publishNode, _ := cfgutil.GetChildOrNil(filePath, ucxNode, "publish")
		if publishNode != nil {
			cfgutil.Decode(filePath, publishNode, &cfg.Compute.Ucx.Publish, &success)
		}
	}

	inferenceNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "inference")
	if inferenceNode != nil {
		cfg.Compute.Inference.Enabled = cfgutil.RequireChildBool(filePath, inferenceNode, "enabled", &success)
		if cfg.Compute.Inference.Enabled {
			cfg.Compute.Inference.Authority = cfgutil.OptionalChildText(filePath, inferenceNode, "authority", &success)
			provider := KubernetesInferenceProvider(cfgutil.OptionalChildText(filePath, inferenceNode, "provider", &success))
			if provider == "" {
				provider = KubernetesInferenceProviderDevelopment
			}
			if provider != KubernetesInferenceProviderDevelopment && provider != KubernetesInferenceProviderDynamo {
				cfgutil.ReportError(filePath, inferenceNode, "expected 'services.compute.inference.provider' to be one of %v", KubernetesInferenceProviderOptions)
				success = false
			}
			cfg.Compute.Inference.Provider = provider

			externalHostsNode, _ := cfgutil.GetChildOrNil(filePath, inferenceNode, "externalHosts")
			if externalHostsNode != nil {
				var externalHosts []string
				cfgutil.Decode(filePath, externalHostsNode, &externalHosts, &success)
				normalized := make([]string, 0, len(externalHosts))
				for _, host := range externalHosts {
					host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
					if host == "" || strings.ContainsAny(host, " \t\r\n/:@[]*") {
						cfgutil.ReportError(filePath, externalHostsNode, "externalHosts must contain hostnames without scheme, port, wildcard, or path: %q", host)
						success = false
						continue
					}
					normalized = append(normalized, host)
				}
				cfg.Compute.Inference.ExternalHosts = normalized
			}

			accessNode, _ := cfgutil.GetChildOrNil(filePath, inferenceNode, "access")
			if accessNode != nil {
				administratorsNode, _ := cfgutil.GetChildOrNil(filePath, accessNode, "administrators")
				if administratorsNode != nil {
					cfgutil.Decode(filePath, administratorsNode, &cfg.Compute.Inference.Access.Administrators, &success)
				}

				testersNode, _ := cfgutil.GetChildOrNil(filePath, accessNode, "testers")
				if testersNode != nil {
					cfgutil.Decode(filePath, testersNode, &cfg.Compute.Inference.Access.Testers, &success)
				}

				for _, admin := range cfg.Compute.Inference.Access.Administrators {
					found := false
					for _, tester := range cfg.Compute.Inference.Access.Testers {
						if tester == admin {
							found = true
							break
						}
					}
					if !found {
						cfg.Compute.Inference.Access.Testers = append(cfg.Compute.Inference.Access.Testers, admin)
					}
				}
			}

			switch provider {
			case KubernetesInferenceProviderDevelopment:
				developmentNode, _ := cfgutil.GetChildOrNil(filePath, inferenceNode, "development")
				if developmentNode != nil {
					cfg.Compute.Inference.Development.Provider = cfgutil.RequireChildText(filePath, developmentNode, "provider", &success)
					cfg.Compute.Inference.Development.Server = cfgutil.RequireChildText(filePath, developmentNode, "server", &success)
				} else {
					cfg.Compute.Inference.Development.Provider = cfgutil.OptionalChildText(filePath, inferenceNode, "developmentProvider", &success)
					cfg.Compute.Inference.Development.Server = cfgutil.OptionalChildText(filePath, inferenceNode, "backendServer", &success)
					if cfg.Compute.Inference.Development.Server == "" {
						cfgutil.ReportError(filePath, inferenceNode, "'services.compute.inference.development.server' must be set when development inference is enabled")
						success = false
					}
				}

				if cfg.Compute.Inference.Development.Provider == "" {
					cfgutil.ReportError(filePath, inferenceNode, "'services.compute.inference.development.provider' must be set when development inference is enabled")
					success = false
				}
				cfg.Compute.Inference.BackendServer = cfg.Compute.Inference.Development.Server
				cfg.Compute.Inference.DevelopmentProvider = cfg.Compute.Inference.Development.Provider

			case KubernetesInferenceProviderDynamo:
				dynamoNode, _ := cfgutil.GetChildOrNil(filePath, inferenceNode, "dynamo")
				if dynamoNode == nil {
					cfgutil.ReportError(filePath, inferenceNode, "'services.compute.inference.dynamo' must be set when Dynamo inference is enabled")
					success = false
				} else {
					cfg.Compute.Inference.Dynamo.Namespace = cfgutil.RequireChildText(filePath, dynamoNode, "namespace", &success)
				}
			}
		}
	}

	cfg.Compute.Modules = map[string]KubernetesModuleEntry{}
	modulesNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "modules")
	if modulesNode != nil && modulesNode.Kind != yaml.MappingNode {
		cfgutil.ReportError(filePath, computeNode, "expected 'modules' to be a dictionary")
		return false, cfg
	}

	if modulesNode != nil {
		for i := 0; i < len(modulesNode.Content); i += 2 {
			entry := KubernetesModuleEntry{}
			_ = modulesNode.Content[i].Decode(&entry.Name)

			entryNode := modulesNode.Content[i+1]
			entry.VolSubPath = cfgutil.RequireChildText(filePath, entryNode, "subPath", &success)
			entry.HostPath = util.OptStringIfNotEmpty(cfgutil.OptionalChildText(filePath, entryNode, "hostPath", &success))
			entry.ClaimName = util.OptStringIfNotEmpty(cfgutil.OptionalChildText(filePath, entryNode, "claimName", &success))

			claimSourceCount := 0
			if entry.HostPath.Present {
				claimSourceCount++
			}
			if entry.ClaimName.Present {
				claimSourceCount++
			}

			if claimSourceCount != 1 {
				cfgutil.ReportError(filePath, entryNode, "exactly one of 'hostPath' and 'volumeClaim' must be set!")
				return false, cfg
			}

			_, exists := cfg.Compute.Modules[entry.Name]
			if exists {
				cfgutil.ReportError(filePath, entryNode, "another module with this name already exists")
				return false, cfg
			}

			cfg.Compute.Modules[entry.Name] = entry
		}
	}

	cfg.Compute.Machines = make(map[string]K8sMachineCategory)
	machinesNode := cfgutil.RequireChild(filePath, computeNode, "machines", &success)
	if machinesNode.Kind != yaml.MappingNode {
		cfgutil.ReportError(filePath, computeNode, "expected machines to be a dictionary")
		return false, cfg
	}

	for i := 0; i < len(machinesNode.Content); i += 2 {
		machineCategoryName := ""
		_ = machinesNode.Content[i].Decode(&machineCategoryName)
		machineNode := machinesNode.Content[i+1]

		category := K8sMachineCategory{}
		category.Groups = make(map[string]K8sMachineCategoryGroup)
		category.Payment = parsePaymentInfo(
			filePath,
			cfgutil.RequireChild(filePath, machineNode, "payment", &success),
			[]string{"Cpu", "Memory", "Gpu"},
			false,
			&success,
		)

		systemReservedCpuMillis := cfgutil.OptionalChildInt(filePath, machineNode, "systemReservedCpuMillis", &success)
		if systemReservedCpuMillis.Present {
			category.SystemReservedCpuMillis.Set(int(systemReservedCpuMillis.Value))
		}

		if cfgutil.HasChild(machineNode, "systemReservedCpuMillisPerCore") {
			cfgutil.ReportError(filePath, machineNode, "systemReservedCpuMillisPerCore is no longer supported; use systemReservedCpuMillis for additional per-node headroom")
			success = false
		}
		if !category.SystemReservedCpuMillis.Present {
			category.SystemReservedCpuMillis.Set(500)
		}
		if category.SystemReservedCpuMillis.Value < 0 {
			cfgutil.ReportError(filePath, machineNode, "systemReservedCpuMillis must not be negative")
			success = false
		}

		if !cfgutil.HasChild(machineNode, "groups") {
			group := parseK8sMachineGroup(filePath, machineNode, &success)
			group.GroupName = machineCategoryName
			category.Groups[machineCategoryName] = group
		} else {
			groupsNode := cfgutil.RequireChild(filePath, machineNode, "groups", &success)
			if groupsNode.Kind != yaml.MappingNode {
				cfgutil.ReportError(filePath, groupsNode, "expected groups to be a dictionary")
				return false, cfg
			}

			for j := 0; j < len(groupsNode.Content); j += 2 {
				groupName := ""
				_ = groupsNode.Content[j].Decode(&groupName)
				groupNode := groupsNode.Content[j+1]
				if cfgutil.HasChild(groupNode, "systemReservedCpuMillis") || cfgutil.HasChild(groupNode, "systemReservedCpuMillisPerCore") {
					cfgutil.ReportError(filePath, groupNode, "CPU reservations must be configured at the machine category level, not inside groups")
					success = false
				}
				group := parseK8sMachineGroup(filePath, groupNode, &success)
				group.GroupName = groupName
				category.Groups[groupName] = group
			}
		}

		if category.Payment.Type == PaymentTypeMoney {
			for key := range category.Groups {
				group, _ := category.Groups[key]
				for _, machineConfig := range group.Configs {
					if machineConfig.Price == 0 {
						cfgutil.ReportError(filePath, machineNode, "price must be specified for all machine groups when payment type is Money!")
						return false, cfg
					}
				}
			}
		} else {
			for key := range category.Groups {
				group, _ := category.Groups[key]
				for _, machineConfig := range group.Configs {
					if machineConfig.Price != 0 {
						cfgutil.ReportError(filePath, machineNode, "price must not be specified for all machine groups when payment type is Resource!")
						return false, cfg
					}
				}
			}
		}

		if !success {
			return false, cfg
		}

		cfg.Compute.Machines[machineCategoryName] = category
	}

	cfg.Compute.MachineImpersonation = make(map[string]string)
	impersonationNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "machineImpersonation")
	if impersonationNode != nil {
		if impersonationNode.Kind != yaml.MappingNode {
			cfgutil.ReportError(filePath, computeNode, "expected machineImpersonation to be a dictionary")
			return false, cfg
		}

		for i := 0; i < len(impersonationNode.Content); i += 2 {
			sourceName := ""
			_ = impersonationNode.Content[i].Decode(&sourceName)
			destName := ""
			_ = impersonationNode.Content[i+1].Decode(&destName)

			cfg.Compute.MachineImpersonation[sourceName] = destName
		}
	}

	webNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "web")
	if webNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, webNode, "enabled")
		cfg.Compute.Web.Enabled = enabled && ok

		if cfg.Compute.Web.Enabled {
			cfg.Compute.Web.Prefix = cfgutil.RequireChildText(filePath, webNode, "prefix", &success)
			cfg.Compute.Web.Suffix = cfgutil.RequireChildText(filePath, webNode, "suffix", &success)
		}
	}
	if cfg.Compute.Inference.Enabled && cfg.Compute.Inference.Authority == "" {
		cfg.Compute.Inference.Authority = fmt.Sprintf("chat%s", cfg.Compute.Web.Suffix)
	}

	ipNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "publicIps")
	if ipNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, ipNode, "enabled")
		cfg.Compute.PublicIps.Enabled = enabled && ok

		if cfg.Compute.PublicIps.Enabled {
			name := cfgutil.OptionalChildText(filePath, ipNode, "name", &success)
			if name != "" {
				cfg.Compute.PublicIps.Name = name
			} else {
				cfg.Compute.PublicIps.Name = "public-ip"
			}
		}
	}

	ingressNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "publicLinks")
	if ingressNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, ingressNode, "enabled")
		cfg.Compute.PublicLinks.Enabled = enabled && ok

		if enabled {
			success = true
			prefix := cfgutil.RequireChildText(filePath, ingressNode, "prefix", &success)
			cfg.Compute.PublicLinks.Prefix = prefix

			success = true
			suffix := cfgutil.RequireChildText(filePath, ingressNode, "suffix", &success)
			cfg.Compute.PublicLinks.Suffix = suffix

			cfg.Compute.PublicLinks.Name = cfgutil.OptionalChildText(filePath, ingressNode, "name", &success)
			if cfg.Compute.PublicLinks.Name == "" {
				cfg.Compute.PublicLinks.Name = "public-links"
			}
		}
	}

	sshNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "ssh")
	if sshNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, sshNode, "enabled")
		cfg.Compute.Ssh.Enabled = enabled && ok

		if cfg.Compute.Ssh.Enabled {
			ipAddr := cfgutil.RequireChildText(filePath, sshNode, "ipAddress", &success)
			if success {
				ip := net.ParseIP(ipAddr)
				if ip == nil {
					cfgutil.ReportError(filePath, sshNode, "Invalid IP address specified")
					success = false
				} else {
					cfg.Compute.Ssh.IpAddress = ipAddr
				}
			}

			portMin := cfgutil.RequireChildInt(filePath, sshNode, "portMin", &success)
			if success && (portMin <= 0 || portMin >= math.MaxUint16) {
				cfgutil.ReportError(filePath, sshNode, "portMin is invalid")
				success = false
			}

			portMax := cfgutil.RequireChildInt(filePath, sshNode, "portMax", &success)
			if success && (portMax <= 0 || portMax >= math.MaxUint16) {
				cfgutil.ReportError(filePath, sshNode, "portMax is invalid")
				success = false
			}

			if success && portMax < portMin {
				cfgutil.ReportError(filePath, sshNode, "portMax is less than portMin")
				success = false
			}

			cfg.Compute.Ssh.PortMin = int(portMin)
			cfg.Compute.Ssh.PortMax = int(portMax)

			hostname := cfgutil.OptionalChildText(filePath, sshNode, "hostname", &success)
			if hostname != "" {
				cfg.Compute.Ssh.Hostname.Set(hostname)
			}
		}
	}

	privateNetworksNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "privateNetworks")
	if privateNetworksNode != nil {
		privateNetworks := &cfg.Compute.PrivateNetworks

		enabled, ok := cfgutil.OptionalChildBool(filePath, privateNetworksNode, "enabled")
		privateNetworks.Enabled = enabled && ok

		var parsedForbidden []netip.Prefix

		if privateNetworks.Enabled {
			privateNetworks.CidrPools = []string{}
			cidrPoolsNode, _ := cfgutil.GetChildOrNil(filePath, privateNetworksNode, "cidrPools")
			if cidrPoolsNode != nil {
				cfgutil.Decode(filePath, cidrPoolsNode, &privateNetworks.CidrPools, &success)
			}
			if len(privateNetworks.CidrPools) == 0 {
				cfgutil.ReportError(filePath, privateNetworksNode, "privateNetworks.cidrPools must contain at least one pool")
				success = false
			}

			privateNetworks.DefaultPrefixLen = int(cfgutil.OptionalChildInt(
				filePath, privateNetworksNode, "defaultPrefixLen", &success,
			).GetOrDefault(24))
			defaultPrefixValid := privateNetworks.DefaultPrefixLen >= 16 && privateNetworks.DefaultPrefixLen <= 24
			if !defaultPrefixValid {
				cfgutil.ReportError(filePath, privateNetworksNode, "privateNetworks.defaultPrefixLen must be between 16 and 24")
				success = false
			}

			for _, pool := range privateNetworks.CidrPools {
				poolPrefix, err := parseK8sPrivateNetworkCidr(pool)
				if err != "" {
					cfgutil.ReportError(filePath, privateNetworksNode, "privateNetworks.cidrPools must contain valid canonical IPv4 CIDRs: %s (%s)", pool, err)
					success = false
				} else if defaultPrefixValid && poolPrefix.Bits() > privateNetworks.DefaultPrefixLen {
					cfgutil.ReportError(
						filePath, privateNetworksNode,
						"privateNetworks.cidrPools pool %s is smaller than the default /%d block and cannot contain any default-sized block",
						pool, privateNetworks.DefaultPrefixLen,
					)
					success = false
				}
			}

			privateNetworks.ForbiddenCidrs = []string{}
			forbiddenCidrsNode, _ := cfgutil.GetChildOrNil(filePath, privateNetworksNode, "forbiddenCidrs")
			if forbiddenCidrsNode != nil {
				cfgutil.Decode(filePath, forbiddenCidrsNode, &privateNetworks.ForbiddenCidrs, &success)
			}
			for _, forbidden := range privateNetworks.ForbiddenCidrs {
				forbiddenPrefix, err := parseK8sPrivateNetworkCidr(forbidden)
				if err != "" {
					cfgutil.ReportError(filePath, privateNetworksNode, "privateNetworks.forbiddenCidrs must contain valid canonical IPv4 CIDRs: %s (%s)", forbidden, err)
					success = false
				} else {
					parsedForbidden = append(parsedForbidden, forbiddenPrefix)
				}
			}

			if defaultPrefixValid {
				for _, pool := range privateNetworks.CidrPools {
					poolPrefix, err := parseK8sPrivateNetworkCidr(pool)
					if err != "" || poolPrefix.Bits() > privateNetworks.DefaultPrefixLen {
						continue
					}

					if !k8sPrivateNetworkPoolHasBlock(poolPrefix, privateNetworks.DefaultPrefixLen, parsedForbidden) {
						cfgutil.ReportError(
							filePath, privateNetworksNode,
							"privateNetworks.cidrPools pool %s has no allowed /%d blocks after forbiddenCidrs",
							pool, privateNetworks.DefaultPrefixLen,
						)
						success = false
					}
				}
			}

			privateNetworks.MaxNetworksPerJob = int(cfgutil.OptionalChildInt(
				filePath, privateNetworksNode, "maxNetworksPerJob", &success,
			).GetOrDefault(4))
			if privateNetworks.MaxNetworksPerJob <= 0 {
				cfgutil.ReportError(filePath, privateNetworksNode, "privateNetworks limits must all be positive")
				success = false
			}
		}

		privateNetworks.Infiniband = KubernetesInfiniband{}
		infinibandNode, _ := cfgutil.GetChildOrNil(filePath, privateNetworksNode, "infiniband")
		if infinibandNode != nil {
			infiniband := &privateNetworks.Infiniband

			enabled, ok := cfgutil.OptionalChildBool(filePath, infinibandNode, "enabled")
			infiniband.Enabled = enabled && ok

			if infiniband.Enabled {
				if !privateNetworks.Enabled {
					cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband requires privateNetworks.enabled")
					success = false
				}

				infiniband.CidrPools = []string{}
				cidrPoolsNode, _ := cfgutil.GetChildOrNil(filePath, infinibandNode, "cidrPools")
				if cidrPoolsNode != nil {
					cfgutil.Decode(filePath, cidrPoolsNode, &infiniband.CidrPools, &success)
				}
				if len(infiniband.CidrPools) == 0 {
					cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.cidrPools must contain at least one pool")
					success = false
				}

				for _, pool := range infiniband.CidrPools {
					poolPrefix, err := parseK8sPrivateNetworkCidr(pool)
					if err != "" {
						cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.cidrPools must contain valid canonical IPv4 CIDRs: %s (%s)", pool, err)
						success = false
					} else if poolPrefix.Bits() > orc.PrivateNetworkInfinibandPrefixLength {
						cfgutil.ReportError(
							filePath, infinibandNode,
							"privateNetworks.infiniband.cidrPools pool %s is smaller than a /%d block",
							pool, orc.PrivateNetworkInfinibandPrefixLength,
						)
						success = false
					} else if !k8sPrivateNetworkPoolHasBlock(poolPrefix, orc.PrivateNetworkInfinibandPrefixLength, parsedForbidden) {
						cfgutil.ReportError(
							filePath, infinibandNode,
							"privateNetworks.infiniband.cidrPools pool %s has no allowed /%d blocks after forbiddenCidrs",
							pool, orc.PrivateNetworkInfinibandPrefixLength,
						)
						success = false
					}
				}

				infiniband.RdmaResourceName = cfgutil.OptionalChildText(filePath, infinibandNode, "rdmaResourceName", &success)
				if infiniband.RdmaResourceName == "" {
					infiniband.RdmaResourceName = "nvidia.com/rdma_shared"
				}

				infiniband.DeviceLabel = cfgutil.OptionalChildText(filePath, infinibandNode, "deviceLabel", &success)
				if infiniband.DeviceLabel == "" {
					infiniband.DeviceLabel = "ucloud.dk/ibdev"
				}

				reclaim := KubernetesReclaimPolicy{
					Enabled:              true,
					LowWatermarkPercent:  10,
					HighWatermarkPercent: 25,
					GracePeriod:          72 * time.Hour,
					MinAge:               24 * time.Hour,
					MaxPerRun:            16,
				}

				reclaimNode, _ := cfgutil.GetChildOrNil(filePath, infinibandNode, "reclaim")
				if reclaimNode != nil {
					if enabled, ok := cfgutil.OptionalChildBool(filePath, reclaimNode, "enabled"); ok {
						reclaim.Enabled = enabled
					}

					reclaim.LowWatermarkPercent = int(cfgutil.OptionalChildInt(
						filePath, reclaimNode, "lowWatermarkPercent", &success,
					).GetOrDefault(10))
					reclaim.HighWatermarkPercent = int(cfgutil.OptionalChildInt(
						filePath, reclaimNode, "highWatermarkPercent", &success,
					).GetOrDefault(25))
					reclaim.GracePeriod = parseK8sPrivateNetworkDuration(
						filePath, reclaimNode, "gracePeriod", reclaim.GracePeriod, &success,
					)
					reclaim.MinAge = parseK8sPrivateNetworkDuration(
						filePath, reclaimNode, "minAge", reclaim.MinAge, &success,
					)
					reclaim.MaxPerRun = int(cfgutil.OptionalChildInt(
						filePath, reclaimNode, "maxPerRun", &success,
					).GetOrDefault(16))
				}

				if reclaim.Enabled {
					if reclaim.LowWatermarkPercent < 0 || reclaim.HighWatermarkPercent > 100 ||
						reclaim.LowWatermarkPercent >= reclaim.HighWatermarkPercent {
						cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.reclaim watermarks must satisfy 0 <= low < high <= 100")
						success = false
					}
					if reclaim.GracePeriod <= 0 {
						cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.reclaim.gracePeriod must be positive")
						success = false
					}
					if reclaim.MinAge < 0 {
						cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.reclaim.minAge must not be negative")
						success = false
					}
					if reclaim.MaxPerRun <= 0 {
						cfgutil.ReportError(filePath, infinibandNode, "privateNetworks.infiniband.reclaim.maxPerRun must be positive")
						success = false
					}
				}

				infiniband.Reclaim = reclaim
			}
		}
	}

	syncthingNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "syncthing")
	if syncthingNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, syncthingNode, "enabled")
		cfg.Compute.Syncthing.Enabled = enabled && ok

		if cfg.Compute.Syncthing.Enabled {
			ipAddr := cfgutil.RequireChildText(filePath, syncthingNode, "ipAddress", &success)
			if success {
				ip := net.ParseIP(ipAddr)
				if ip == nil {
					cfgutil.ReportError(filePath, syncthingNode, "Invalid IP address specified")
					success = false
				} else {
					cfg.Compute.Syncthing.IpAddress = ipAddr
				}
			}

			portMin := cfgutil.RequireChildInt(filePath, syncthingNode, "portMin", &success)
			if success && (portMin <= 0 || portMin >= math.MaxUint16) {
				cfgutil.ReportError(filePath, syncthingNode, "portMin is invalid")
				success = false
			}

			portMax := cfgutil.RequireChildInt(filePath, syncthingNode, "portMax", &success)
			if success && (portMax <= 0 || portMax >= math.MaxUint16) {
				cfgutil.ReportError(filePath, syncthingNode, "portMax is invalid")
				success = false
			}

			if success && portMin < portMin {
				cfgutil.ReportError(filePath, syncthingNode, "portMax is less than portMin")
				success = false
			}

			cfg.Compute.Syncthing.PortMin = int(portMin)
			cfg.Compute.Syncthing.PortMax = int(portMax)

			cfg.Compute.Syncthing.DevelopmentSourceCode = cfgutil.OptionalChildText(filePath, syncthingNode, "developmentSourceCode", &success)

			relaysEnabled, ok := cfgutil.OptionalChildBool(filePath, syncthingNode, "relaysEnabled")
			cfg.Compute.Syncthing.RelaysEnabled = relaysEnabled && ok
			cfg.Compute.Syncthing.DevelopmentSourceCode = cfgutil.OptionalChildText(filePath, syncthingNode, "developmentSourceCode", &success)
		}
	}

	cfg.Compute.IntegratedTerminal.MountBaseDir = "/var/lib/ucloud/folder-mounts"
	cfg.Compute.IntegratedTerminal.NodeSelector = map[string]string{}
	integratedTerminalNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "integratedTerminal")
	if integratedTerminalNode != nil {
		enabled, ok := cfgutil.OptionalChildBool(filePath, integratedTerminalNode, "enabled")
		cfg.Compute.IntegratedTerminal.Enabled = enabled && ok
		image := cfgutil.OptionalChildText(filePath, integratedTerminalNode, "image", &success)
		if image != "" {
			cfg.Compute.IntegratedTerminal.Image.Set(image)
		}
		mountBaseDir := cfgutil.OptionalChildText(filePath, integratedTerminalNode, "mountBaseDir", &success)
		if mountBaseDir != "" {
			cfg.Compute.IntegratedTerminal.MountBaseDir = mountBaseDir
		}
		nodeSelectorNode, _ := cfgutil.GetChildOrNil(filePath, integratedTerminalNode, "nodeSelector")
		if nodeSelectorNode != nil {
			if nodeSelectorNode.Kind != yaml.MappingNode {
				cfgutil.ReportError(filePath, integratedTerminalNode, "expected nodeSelector to be a dictionary")
				return false, cfg
			}

			for i := 0; i < len(nodeSelectorNode.Content); i += 2 {
				var key, value string
				_ = nodeSelectorNode.Content[i].Decode(&key)
				_ = nodeSelectorNode.Content[i+1].Decode(&value)
				cfg.Compute.IntegratedTerminal.NodeSelector[key] = value
			}
		}
	}

	vmNode, _ := cfgutil.GetChildOrNil(filePath, computeNode, "virtualMachines")
	if vmNode != nil {
		vms := &cfg.Compute.VirtualMachines

		enabled, ok := cfgutil.OptionalChildBool(filePath, vmNode, "enabled")
		vms.Enabled = enabled && ok

		if vms.Enabled {
			storageNode := cfgutil.RequireChild(filePath, vmNode, "storage", &success)
			if storageNode != nil {
				vms.Storage.Type = cfgutil.RequireChildEnum[KubernetesVmVolMode](filePath, storageNode, "type", KubernetesVmVolModeOptions, &success)

				switch vms.Storage.Type {
				case KubernetesVmVolHostPath:
					vms.Storage.HostPath = cfgutil.RequireChildText(filePath, storageNode, "hostPath", &success)

				case KubernetesVmVolCsi:
					csiNode := cfgutil.RequireChild(filePath, storageNode, "csi", &success)
					if csiNode == nil {
						break
					}

					csi := &vms.Storage.Csi
					csi.StorageClassName = cfgutil.RequireChildText(filePath, csiNode, "storageClassName", &success)
					csi.Driver = cfgutil.RequireChildText(filePath, csiNode, "driver", &success)
					csi.SubpathField = cfgutil.RequireChildText(filePath, csiNode, "subpathField", &success)

					attrsNode := cfgutil.RequireChild(filePath, csiNode, "volumeAttributes", &success)
					if attrsNode != nil {
						csi.VolumeAttributes = map[string]string{}
						cfgutil.Decode(filePath, attrsNode, &csi.VolumeAttributes, &success)
					}

					secretNode, _ := cfgutil.GetChildOrNil(filePath, csiNode, "nodeStageSecretRef")
					if secretNode != nil {
						secret := KubernetesVmVolCsiSecretRef{}
						secret.Name = cfgutil.RequireChildText(filePath, secretNode, "name", &success)
						secret.Namespace = cfgutil.RequireChildText(filePath, secretNode, "namespace", &success)
						if success {
							csi.NodeStageSecret.Set(secret)
						}
					}

					const subpathPrefix = "volumeAttributes."
					if _, ok := strings.CutPrefix(csi.SubpathField, subpathPrefix); !ok {
						cfgutil.ReportError(filePath, csiNode, "subpathField must start with 'volumeAttributes.'")
						success = false
					} else {
						key := strings.TrimPrefix(csi.SubpathField, subpathPrefix)
						if key == "" {
							cfgutil.ReportError(filePath, csiNode, "subpathField must target a volumeAttributes key")
							success = false
						} else {
							value, exists := csi.VolumeAttributes[key]
							if !exists || value == "" {
								cfgutil.ReportError(filePath, csiNode, "subpathField references missing or empty volumeAttributes key: %s", key)
								success = false
							}
						}
					}
				}
			}
		}
	}

	return success, cfg
}

func parseK8sMachineGroup(filePath string, node *yaml.Node, success *bool) K8sMachineCategoryGroup {
	result := K8sMachineCategoryGroup{}
	result.Fraction = apm.Fraction{Numerator: 1, Denominator: 1}
	result.CpuModel = cfgutil.OptionalChildText(filePath, node, "cpuModel", success)
	result.GpuModel = cfgutil.OptionalChildText(filePath, node, "gpuModel", success)
	result.MemoryModel = cfgutil.OptionalChildText(filePath, node, "memoryModel", success)

	allowVms, ok := cfgutil.OptionalChildBool(filePath, node, "allowVirtualMachines")
	result.AllowVirtualMachines = allowVms && ok

	allowContainers, ok := cfgutil.OptionalChildBool(filePath, node, "allowContainers")
	result.AllowsContainers = allowContainers || !ok

	// NOTE(Dan): The GPU resource type is set even if the machine doesn't have GPUs. This shouldn't matter in
	// practice since the machine will simply not report any usable GPUs and won't ever try to request any.
	result.GpuResourceType = cfgutil.OptionalChildText(filePath, node, "gpuType", success)
	if result.GpuResourceType == "" {
		result.GpuResourceType = "nvidia.com/gpu"
	}

	result.CustomRuntime = cfgutil.OptionalChildText(filePath, node, "customRuntime", success)
	if cfgutil.HasChild(node, "fraction") {
		cfgutil.Decode(filePath, cfgutil.RequireChild(filePath, node, "fraction", success), &result.Fraction, success)
	}

	var cpu []int
	var gpu []int
	var memory []int
	var price []float64

	{
		cfgutil.Decode(filePath, cfgutil.RequireChild(filePath, node, "cpu", success), &cpu, success)

		memoryNode := cfgutil.RequireChild(filePath, node, "memory", success)
		cfgutil.Decode(filePath, memoryNode, &memory, success)

		gpuNode, _ := cfgutil.GetChildOrNil(filePath, node, "gpu")
		if gpuNode != nil {
			cfgutil.Decode(filePath, gpuNode, &gpu, success)
		}

		priceNode, _ := cfgutil.GetChildOrNil(filePath, node, "price")
		if priceNode != nil {
			cfgutil.Decode(filePath, priceNode, &price, success)
		}

		machineLength := len(cpu)

		if machineLength == 0 {
			cfgutil.ReportError(filePath, node, "You must specify at least one machine via cpu, memory (+ gpu/price)")
			*success = false
		}

		if gpu != nil && len(gpu) != machineLength {
			cfgutil.ReportError(filePath, gpuNode, "gpu must have the same length as cpu (%v != %v)", machineLength, len(gpu))
			*success = false
		}

		if price != nil && len(price) != machineLength {
			cfgutil.ReportError(filePath, gpuNode, "price must have the same length as cpu (%v != %v)", machineLength, len(price))
			*success = false
		}

		if len(memory) != machineLength {
			cfgutil.ReportError(filePath, memoryNode, "memory must have the same length as cpu (%v != %v)", machineLength, len(memory))
			*success = false
		}
	}

	for _, count := range cpu {
		if count <= 0 {
			cfgutil.ReportError(filePath, node, "cpu count must be greater than zero")
			*success = false
			break
		}
	}

	for _, count := range memory {
		if count <= 0 {
			cfgutil.ReportError(filePath, node, "memory must be greater than zero")
			*success = false
			break
		}
	}

	for _, count := range price {
		if count <= 0 {
			cfgutil.ReportError(filePath, node, "price must be greater than zero")
			*success = false
			break
		}
	}

	for _, count := range gpu {
		if count < 0 {
			cfgutil.ReportError(filePath, node, "gpu count must be positive")
			*success = false
			break
		}
	}

	if cfgutil.HasChild(node, "nameSuffix") {
		result.NameSuffix = cfgutil.RequireChildEnum(filePath, node, "nameSuffix", MachineResourceTypeOptions, success)
	} else {
		if gpu != nil {
			result.NameSuffix = MachineResourceTypeGpu
		} else {
			result.NameSuffix = MachineResourceTypeCpu
		}
	}

	if *success {
		for i := 0; i < len(cpu); i++ {
			gpuCount := 0
			if gpu != nil {
				gpuCount = gpu[i]
			}
			configuration := K8sMachineConfiguration{
				AdvertisedCpu:     cpu[i],
				MemoryInGigabytes: memory[i],
				Gpu:               gpuCount,
			}
			if price != nil {
				configuration.Price = price[i]
			}
			result.Configs = append(result.Configs, configuration)
		}
	}

	return result
}

func parseK8sPrivateNetworkCidr(cidr string) (netip.Prefix, string) {
	prefix, err := netip.ParsePrefix(cidr)
	if err != nil {
		return netip.Prefix{}, err.Error()
	}

	if !prefix.Addr().Is4() {
		return netip.Prefix{}, "expected an IPv4 address"
	}

	if prefix != prefix.Masked() {
		return netip.Prefix{}, "host bits must be zero"
	}

	return prefix, ""
}

func k8sPrivateNetworkPoolHasBlock(pool netip.Prefix, prefixLen int, forbidden []netip.Prefix) bool {
	if !pool.IsValid() || pool.Bits() > prefixLen {
		return false
	}

	for _, forbiddenPrefix := range forbidden {
		if forbiddenPrefix.Bits() <= pool.Bits() && forbiddenPrefix.Contains(pool.Addr()) {
			return false
		}
	}

	blockSize := uint64(1) << (32 - uint64(prefixLen))
	addrBytes := pool.Masked().Addr().As4()
	first := uint64(binary.BigEndian.Uint32(addrBytes[:]))
	last := first + (uint64(1) << (32 - uint64(pool.Bits()))) - 1
	alignedFirst := (first + blockSize - 1) / blockSize * blockSize

	for blockStart := alignedFirst; blockStart+blockSize-1 <= last; blockStart += blockSize {
		var candidateBytes [4]byte
		binary.BigEndian.PutUint32(candidateBytes[:], uint32(blockStart))
		candidate := netip.PrefixFrom(netip.AddrFrom4(candidateBytes), prefixLen)

		blocked := false
		for _, forbiddenPrefix := range forbidden {
			if orc.PrivateNetworkCidrsOverlap(candidate, forbiddenPrefix) {
				blocked = true
				break
			}
		}

		if !blocked {
			return true
		}
	}

	return false
}

func parseK8sPrivateNetworkDuration(
	filePath string,
	node *yaml.Node,
	child string,
	defaultValue time.Duration,
	success *bool,
) time.Duration {
	text := cfgutil.OptionalChildText(filePath, node, child, success)
	if text == "" {
		return defaultValue
	}

	value, err := time.ParseDuration(text)
	if err != nil {
		cfgutil.ReportError(filePath, node, "%s must be a valid duration: %s (%s)", child, text, err)
		*success = false
		return defaultValue
	}

	return value
}
