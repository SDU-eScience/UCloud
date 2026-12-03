package shared

import (
	"math"

	"ucloud.dk/pkg/config"
	ctrl "ucloud.dk/pkg/controller"
	apm "ucloud.dk/shared/pkg/accounting"

	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
)

var (
	MachineSupport          []orc.JobSupport
	IpSupport               []orc.PublicIpSupport
	LinkSupport             []orc.IngressSupport
	PrivateNetworkSupport   []orc.PrivateNetworkSupport
	PrivateNetworkIpSupport []orc.PrivateNetworkIpSupport
	ServiceSupport          []orc.ServiceSupport
)

var (
	Machines                 []apm.ProductV2
	StorageProducts          []apm.ProductV2
	IpProducts               []apm.ProductV2
	LinkProducts             []apm.ProductV2
	LicenseProducts          []apm.ProductV2
	PrivateNetworkProducts   []apm.ProductV2
	PrivateNetworkIpProducts []apm.ProductV2
	ServiceProducts          []apm.ProductV2
)

func initProducts() {
	vms := map[string]bool{}
	containers := map[string]bool{}

	for categoryName, category := range ServiceConfig.Compute.Machines {
		productCategory := apm.ProductCategory{
			AccountingModel:     apm.AccountingModelConsumption,
			Name:                categoryName,
			Provider:            config.Provider.Id,
			ProductType:         apm.ProductTypeCompute,
			AccountingFrequency: apm.AccountingFrequencyPeriodicMinute,
			FreeToUse:           false,
			AllowSubAllocations: true,
		}

		usePrice := false
		switch category.Payment.Type {
		case config.PaymentTypeMoney:
			productCategory.AccountingUnit.Name = category.Payment.Currency
			productCategory.AccountingUnit.NamePlural = category.Payment.Currency
			productCategory.AccountingUnit.DisplayFrequencySuffix = false
			productCategory.AccountingUnit.FloatingPoint = true
			usePrice = true

		case config.PaymentTypeResource:
			switch category.Payment.Unit {
			case config.MachineResourceTypeCpu:
				productCategory.AccountingUnit.Name = "Core"
			case config.MachineResourceTypeGpu:
				productCategory.AccountingUnit.Name = "GPU"
			case config.MachineResourceTypeMemory:
				productCategory.AccountingUnit.Name = "GB"
			}

			productCategory.AccountingUnit.NamePlural = productCategory.AccountingUnit.Name
			productCategory.AccountingUnit.FloatingPoint = false
			productCategory.AccountingUnit.DisplayFrequencySuffix = true
		}

		switch category.Payment.Interval {
		case config.PaymentIntervalSecondly:
			productCategory.AccountingFrequency = apm.AccountingFrequencyPeriodicSecond
		case config.PaymentIntervalMinutely:
			productCategory.AccountingFrequency = apm.AccountingFrequencyPeriodicMinute
		case config.PaymentIntervalHourly:
			productCategory.AccountingFrequency = apm.AccountingFrequencyPeriodicHour
		case config.PaymentIntervalDaily:
			productCategory.AccountingFrequency = apm.AccountingFrequencyPeriodicDay
		}

		for groupName, group := range category.Groups {
			// TODO This property should br moved?
			vms[categoryName] = group.AllowVirtualMachines
			containers[categoryName] = group.AllowsContainers

			for _, machineConfig := range group.Configs {
				name := config.BuildMachineName(categoryName, groupName, group, machineConfig)
				product := apm.ProductV2{
					Type:        apm.ProductTypeCCompute,
					Category:    productCategory,
					Name:        name,
					Description: "A compute product", // TODO

					ProductType:               apm.ProductTypeCompute,
					Price:                     int64(math.Floor(machineConfig.Price * 1_000_000)),
					HiddenInGrantApplications: false,

					Cpu:          machineConfig.AdvertisedCpu,
					CpuModel:     group.CpuModel,
					MemoryInGigs: machineConfig.MemoryInGigabytes,
					MemoryModel:  group.MemoryModel,
					Gpu:          machineConfig.Gpu,
					GpuModel:     group.GpuModel,
					Fraction:     group.Fraction,
				}

				if !usePrice {
					product.Price = int64(pickResource(category.Payment.Unit, machineConfig))
				}

				Machines = append(Machines, product)
			}
		}
	}

	for _, machine := range Machines {
		support := orc.JobSupport{
			Product: apm.ProductReference{
				Id:       machine.Name,
				Category: machine.Category.Name,
				Provider: config.Provider.Id,
			},
		}

		allowContainer := containers[machine.Category.Name]
		allowVirtualMachine := vms[machine.Category.Name]

		if allowContainer {
			support.Docker.Enabled = true
			support.Docker.ApplicationVariants = ServiceConfig.Registry.Enabled
			support.Docker.ContainerSnapshots = ServiceConfig.Registry.Enabled
			support.Docker.DynamicFolderMounts = ServiceConfig.Compute.TaskNamespace != "" && ServiceConfig.FileSystem.ClaimName != ""
			support.Docker.Web = ServiceConfig.Compute.Web.Enabled
			support.Docker.Vnc = ServiceConfig.Compute.Web.Enabled
			support.Docker.Logs = true
			support.Docker.Terminal = true
			support.Docker.Peers = true
			support.Docker.TimeExtension = true
		}

		if allowVirtualMachine {
			support.VirtualMachine.Enabled = true
			support.VirtualMachine.Web = ServiceConfig.Compute.Web.Enabled
			support.VirtualMachine.Vnc = true
			support.VirtualMachine.Logs = true
			support.VirtualMachine.Terminal = true
			support.VirtualMachine.Peers = true
			support.VirtualMachine.TimeExtension = false
			support.VirtualMachine.Suspension = true
			support.VirtualMachine.BindLinkToPort = true
		}

		MachineSupport = append(MachineSupport, support)
	}

	if ServiceConfig.Compute.Syncthing.Enabled {
		// NOTE(Dan): This block must be placed after the general machine loop

		support := orc.JobSupport{
			Product: apm.ProductReference{
				Id:       "syncthing",
				Category: "syncthing",
				Provider: config.Provider.Id,
			},
		}

		support.Docker.Enabled = false
		support.VirtualMachine.Enabled = false
		support.Native.Enabled = false

		machine := apm.ProductV2{
			Type: apm.ProductTypeCCompute,
			Category: apm.ProductCategory{
				Name:        "syncthing",
				Provider:    config.Provider.Id,
				ProductType: apm.ProductTypeCompute,
				AccountingUnit: apm.AccountingUnit{
					Name:                   "Core",
					NamePlural:             "Core",
					FloatingPoint:          false,
					DisplayFrequencySuffix: true,
				},
				AccountingFrequency: apm.AccountingFrequencyPeriodicHour,
				AccountingModel:     apm.AccountingModelConsumption,
				FreeToUse:           true,
				AllowSubAllocations: false,
			},
			Name:                      "syncthing",
			Description:               "Product for syncthing",
			ProductType:               apm.ProductTypeCompute,
			Price:                     1,
			HiddenInGrantApplications: true,
			Cpu:                       1,
			MemoryInGigs:              1,
		}

		Machines = append(Machines, machine)
		MachineSupport = append(MachineSupport, support)
	}

	if ServiceConfig.Compute.IntegratedTerminal.Enabled {
		// NOTE(Dan): This block must be placed after the general machine loop

		{
			support := orc.JobSupport{
				Product: apm.ProductReference{
					Id:       IntegratedTerminalAppName,
					Category: IntegratedTerminalAppName,
					Provider: config.Provider.Id,
				},
			}

			support.Docker.Enabled = false
			support.Docker.DynamicFolderMounts = ServiceConfig.Compute.TaskNamespace != "" && ServiceConfig.FileSystem.ClaimName != ""
			support.VirtualMachine.Enabled = false
			support.Native.Enabled = false

			machine := apm.ProductV2{
				Type: apm.ProductTypeCCompute,
				Category: apm.ProductCategory{
					Name:        IntegratedTerminalAppName,
					Provider:    config.Provider.Id,
					ProductType: apm.ProductTypeCompute,
					AccountingUnit: apm.AccountingUnit{
						Name:                   "Core",
						NamePlural:             "Core",
						FloatingPoint:          false,
						DisplayFrequencySuffix: true,
					},
					AccountingFrequency: apm.AccountingFrequencyPeriodicHour,
					AccountingModel:     apm.AccountingModelConsumption,
					FreeToUse:           true,
					AllowSubAllocations: false,
				},
				Name:                      IntegratedTerminalAppName,
				Description:               "Product for the integrated terminal",
				ProductType:               apm.ProductTypeCompute,
				Price:                     1,
				HiddenInGrantApplications: true,
				Cpu:                       1,
				MemoryInGigs:              2,
			}

			Machines = append(Machines, machine)
			MachineSupport = append(MachineSupport, support)
		}
	}

	if ServiceConfig.Compute.PublicIps.Enabled {
		ipName := ServiceConfig.Compute.PublicIps.Name
		IpProducts = []apm.ProductV2{
			{
				Type: apm.ProductTypeCNetworkIp,
				Category: apm.ProductCategory{
					Name:        ipName,
					Provider:    config.Provider.Id,
					ProductType: apm.ProductTypeNetworkIp,
					AccountingUnit: apm.AccountingUnit{
						Name:                   "IP",
						NamePlural:             "IPs",
						FloatingPoint:          false,
						DisplayFrequencySuffix: false,
					},
					AccountingFrequency: apm.AccountingFrequencyOnce,
					AccountingModel:     apm.AccountingModelCapacity,
					FreeToUse:           false,
					AllowSubAllocations: true,
				},
				Name:        ipName,
				Description: "A public IP",
				ProductType: apm.ProductTypeNetworkIp,
				Price:       1,
			},
		}

		IpSupport = []orc.PublicIpSupport{
			{
				Product: apm.ProductReference{
					Id:       ipName,
					Category: ipName,
					Provider: config.Provider.Id,
				},
				Firewall: orc.FirewallSupport{
					Enabled: true,
				},
			},
		}
	}

	if ServiceConfig.Compute.PublicLinks.Enabled {
		ingressName := ServiceConfig.Compute.PublicLinks.Name
		LinkProducts = []apm.ProductV2{
			{
				Type: apm.ProductTypeCIngress,
				Category: apm.ProductCategory{
					Name:        ingressName,
					Provider:    config.Provider.Id,
					ProductType: apm.ProductTypeIngress,
					AccountingUnit: apm.AccountingUnit{
						Name:                   "link",
						NamePlural:             "links",
						FloatingPoint:          false,
						DisplayFrequencySuffix: false,
					},
					AccountingFrequency: apm.AccountingFrequencyOnce,
					AccountingModel:     apm.AccountingModelCapacity,
					FreeToUse:           true,
				},
				Name:        ingressName,
				Description: "A public link",
				ProductType: apm.ProductTypeIngress,
				Price:       1,
			},
		}

		LinkSupport = []orc.IngressSupport{
			{
				Prefix: config.Services.Kubernetes().Compute.PublicLinks.Prefix,
				Suffix: config.Services.Kubernetes().Compute.PublicLinks.Suffix,
				Product: apm.ProductReference{
					Id:       ingressName,
					Category: ingressName,
					Provider: config.Provider.Id,
				},
			},
		}
	}

	if ServiceConfig.Compute.PrivateNetworks.Enabled {
		privateNetworkCategory := apm.ProductCategory{
			Name:        "private-network",
			Provider:    config.Provider.Id,
			ProductType: apm.ProductTypePrivateNetwork,
			AccountingUnit: apm.AccountingUnit{
				Name:                   "network",
				NamePlural:             "networks",
				FloatingPoint:          false,
				DisplayFrequencySuffix: false,
			},
			AccountingFrequency: apm.AccountingFrequencyOnce,
			AccountingModel:     apm.AccountingModelCapacity,
			FreeToUse:           true,
		}

		PrivateNetworkProducts = []apm.ProductV2{
			{
				Type:        apm.ProductTypeCPrivateNetwork,
				Category:    privateNetworkCategory,
				Name:        "private-network",
				Description: "A private network",
				ProductType: apm.ProductTypePrivateNetwork,
				Price:       1,
			},
		}

		PrivateNetworkSupport = []orc.PrivateNetworkSupport{
			{
				Product: apm.ProductReference{
					Id:       PrivateNetworkProducts[0].Name,
					Category: PrivateNetworkProducts[0].Category.Name,
					Provider: config.Provider.Id,
				},
				NetworkType:     orc.NetworkTypeEthernet,
				AddressPools:    ServiceConfig.Compute.PrivateNetworks.CidrPools,
				ExcludedRanges:  privateNetworkExcludedRanges(ServiceConfig.Compute.PrivateNetworks.CidrPools, ServiceConfig.Compute.PrivateNetworks.ForbiddenCidrs),
				MinPrefixLength: 16,
				MaxPrefixLength: 24,
			},
		}

		if ctrl.PrivateNetworkInfinibandEnabled() {
			infiniband := ServiceConfig.Compute.PrivateNetworks.Infiniband
			PrivateNetworkProducts = append(PrivateNetworkProducts, apm.ProductV2{
				Type:        apm.ProductTypeCPrivateNetwork,
				Category:    privateNetworkCategory,
				Name:        "infiniband-network",
				Description: "An InfiniBand network",
				ProductType: apm.ProductTypePrivateNetwork,
				Price:       1,
			})

			product := PrivateNetworkProducts[len(PrivateNetworkProducts)-1]
			PrivateNetworkSupport = append(PrivateNetworkSupport, orc.PrivateNetworkSupport{
				Product: apm.ProductReference{
					Id:       product.Name,
					Category: product.Category.Name,
					Provider: config.Provider.Id,
				},
				NetworkType:      orc.NetworkTypeInfiniband,
				AddressPools:     infiniband.CidrPools,
				ExcludedRanges:   privateNetworkExcludedRanges(infiniband.CidrPools, ServiceConfig.Compute.PrivateNetworks.ForbiddenCidrs),
				MinPrefixLength:  orc.PrivateNetworkInfinibandPrefixLength,
				MaxPrefixLength:  orc.PrivateNetworkInfinibandPrefixLength,
				RdmaResourceName: infiniband.RdmaResourceName,
				ReclaimPolicy: orc.ReclaimPolicy{
					Enabled:              infiniband.Reclaim.Enabled,
					LowWatermarkPercent:  infiniband.Reclaim.LowWatermarkPercent,
					HighWatermarkPercent: infiniband.Reclaim.HighWatermarkPercent,
					GracePeriod:          infiniband.Reclaim.GracePeriod,
					MinAge:               infiniband.Reclaim.MinAge,
					MaxPerRun:            infiniband.Reclaim.MaxPerRun,
				},
			})
		}

		PrivateNetworkIpProducts = []apm.ProductV2{
			{
				Type: apm.ProductTypeCPrivateNetworkIp,
				Category: apm.ProductCategory{
					Name:        "private-network-ip",
					Provider:    config.Provider.Id,
					ProductType: apm.ProductTypePrivateNetworkIp,
					AccountingUnit: apm.AccountingUnit{
						Name:                   "IP",
						NamePlural:             "IPs",
						FloatingPoint:          false,
						DisplayFrequencySuffix: false,
					},
					AccountingFrequency: apm.AccountingFrequencyOnce,
					AccountingModel:     apm.AccountingModelCapacity,
					FreeToUse:           true,
				},
				Name:        "private-network-ip",
				Description: "A reserved private network IP address",
				ProductType: apm.ProductTypePrivateNetworkIp,
				Price:       1,
			},
		}

		PrivateNetworkIpSupport = []orc.PrivateNetworkIpSupport{
			{
				Product: apm.ProductReference{
					Id:       PrivateNetworkIpProducts[0].Name,
					Category: PrivateNetworkIpProducts[0].Category.Name,
					Provider: config.Provider.Id,
				},
			},
		}
	}

	LicenseProducts = ctrl.LicenseFetchProducts()

	ServiceProducts = []apm.ProductV2{
		{
			Type: apm.ProductTypeCService,
			Category: apm.ProductCategory{
				Name:        "service",
				Provider:    config.Provider.Id,
				ProductType: apm.ProductTypeService,
				AccountingUnit: apm.AccountingUnit{
					Name:                   "service",
					NamePlural:             "services",
					FloatingPoint:          false,
					DisplayFrequencySuffix: false,
				},
				AccountingFrequency: apm.AccountingFrequencyOnce,
				AccountingModel:     apm.AccountingModelCapacity,
				FreeToUse:           true,
			},
			Name:        "service",
			Description: "A load balanced service",
			ProductType: apm.ProductTypeService,
			Price:       1,
		},
	}

	ServiceSupport = []orc.ServiceSupport{
		{
			Product: apm.ProductReference{
				Id:       ServiceProducts[0].Name,
				Category: ServiceProducts[0].Category.Name,
				Provider: config.Provider.Id,
			},
		},
	}
}

func privateNetworkProductSupport(product apm.ProductReference) (orc.PrivateNetworkSupport, bool) {
	for _, support := range PrivateNetworkSupport {
		if support.Product == product {
			return support, true
		}
	}

	return orc.PrivateNetworkSupport{}, false
}

func privateNetworkExcludedRanges(pools []string, forbidden []string) []string {
	var result []string
	for _, excludedRange := range forbidden {
		excludedPrefix, ok := orc.PrivateNetworkParseCidr(excludedRange)
		if !ok {
			continue
		}

		for _, addressPool := range pools {
			pool, ok := orc.PrivateNetworkParseCidr(addressPool)
			if ok && orc.PrivateNetworkCidrsOverlap(excludedPrefix, pool) {
				result = append(result, excludedRange)
				break
			}
		}
	}

	return result
}

func pickResource(resource config.MachineResourceType, machineConfig config.K8sMachineConfiguration) int {
	switch resource {
	case config.MachineResourceTypeCpu:
		return machineConfig.AdvertisedCpu
	case config.MachineResourceTypeGpu:
		return machineConfig.Gpu
	case config.MachineResourceTypeMemory:
		return machineConfig.MemoryInGigabytes
	default:
		log.Warn("Unhandled machine resource type: %v", resource)
		return 0
	}
}
