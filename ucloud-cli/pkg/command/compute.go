package command

import (
	"fmt"
	"sort"
	"strings"

	accapi "ucloud.dk/shared/pkg/accounting"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type ComputeProductsCommand struct {
	Provider  string `flag:"provider" usage:"Provider name"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
	Verbose   bool   `flag:"verbose" usage:"Show verbose output"`
}

type MachineTypeSupport string

const (
	MachineTypeSupportJob MachineTypeSupport = "JOB"
	MachineTypeSupportVM  MachineTypeSupport = "VM"
)

func providerLabel(providerId string, providers map[string]orcapi.ProviderBranding) string {
	branding, ok := providers[providerId]
	if !ok {
		return capitalizedProviderId(providerId)
	}

	title := strings.TrimSpace(branding.ShortTitle)
	if title == "" {
		return capitalizedProviderId(providerId)
	}
	return title
}

type machineTypeRow struct {
	provider  string
	machine   string
	usingType string
	model     string
	memory    string
	status    string
}

func machineTypeStatusLabel(status orcapi.JobQueueStatus) string {
	switch status {
	case orcapi.JobQueueAvailable:
		return "Available"
	case orcapi.JobQueueBusy:
		return "Busy"
	case orcapi.JobQueueFull:
		return "Full"
	default:
		return "Unknown"
	}
}

func capitalizedProviderId(providerId string) string {
	providerId = strings.TrimSpace(providerId)
	if providerId == "" {
		return "-"
	}

	providerId = strings.ReplaceAll(providerId, "_", " ")
	providerId = strings.ReplaceAll(providerId, "-", " ")
	return strings.ToUpper(providerId[:1]) + strings.ToLower(providerId[1:])
}

func printMachineTypeDetails(t *termio.Table, row machineTypeRow) {
	t.Cell("%s", row.provider)
	t.Cell("%s", row.machine)
	t.Cell("%s", row.usingType)
	t.Cell("%s", row.model)
	t.Cell("%s", row.memory)
	t.Cell("%s", row.status)
}

func productsHeader(t *termio.Table) {
	t.AppendHeader("Provider")
	t.AppendHeader("Machine type")
	t.AppendHeader("Type")
	t.AppendHeader("Model")
	t.AppendHeader("Memory")
	t.AppendHeader("Status")
}

func ListProducts(c ComputeProductsCommand, machineType MachineTypeSupport) error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	products, httpErr := orcapi.JobsRetrieveProducts.Invoke(util.Empty{})
	if httpErr.AsError() != nil {
		return httpErr.AsError()
	}

	wallets, httpErr := accapi.WalletsBrowse.Invoke(accapi.WalletsBrowseRequest{
		FilterType: util.OptValue(accapi.ProductTypeCompute),
	})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve workspace allocations: %w", err)
	}
	allocatedCategories := make(map[string]bool)
	for _, wallet := range wallets.Items {
		if wallet.HasAllocations() {
			allocatedCategories[wallet.PaysFor.Provider+"/"+wallet.PaysFor.Name] = true
		}
	}

	providers := map[string]orcapi.ProviderBranding{}
	branding, brandingErr := orcapi.ProviderBrandingBrowse.Invoke(util.Empty{})
	if brandingErr == nil {
		providers = branding.Providers
	}

	rows := make([]machineTypeRow, 0)
	for _, product := range products.ProductsByProvider {
		for _, p := range product {
			category := p.Product.Category
			if !allocatedCategories[category.Provider+"/"+category.Name] {
				continue
			}

			if machineType == MachineTypeSupportVM {
				if !p.Support.VirtualMachine.Enabled {
					// Skip products that are not supported by VM
					continue
				}
			} else if machineType == MachineTypeSupportJob {
				if !p.Support.Docker.Enabled {
					// Skip products that are not supported by JOB
					continue
				}
			}
			if p.Product.Name == "terminal" || p.Product.Name == "syncthing" {
				continue
			}
			if p.Product.HiddenInGrantApplications {
				continue
			}
			if c.Provider == p.Product.Category.Provider {
				// Show only products from the specified provider
				usingType := "CPU"
				if p.Product.Gpu > 0 {
					usingType = "GPU"
				}
				rows = append(rows, machineTypeRow{
					provider:  providerLabel(p.Product.Category.Provider, providers),
					machine:   p.Product.Name,
					usingType: usingType,
					model:     p.Product.CpuModel,
					memory:    p.Product.MemoryModel,
					status:    machineTypeStatusLabel(p.Support.QueueStatus.GetOrDefault("")),
				})
			} else if c.Provider == "" { // Show all products
				usingType := "CPU"
				if p.Product.Gpu > 0 {
					usingType = "GPU"
				}
				rows = append(rows, machineTypeRow{
					provider:  providerLabel(p.Product.Category.Provider, providers),
					machine:   p.Product.Name,
					usingType: usingType,
					model:     p.Product.CpuModel,
					memory:    p.Product.MemoryModel,
					status:    machineTypeStatusLabel(p.Support.QueueStatus.GetOrDefault("")),
				})
			}
		}
	}

	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].usingType != rows[j].usingType {
			return rows[i].usingType == "CPU"
		}
		if rows[i].provider != rows[j].provider {
			return rows[i].provider < rows[j].provider
		}
		return rows[i].machine < rows[j].machine
	})

	t := termio.Table{}
	productsHeader(&t)
	for _, row := range rows {
		printMachineTypeDetails(&t, row)
	}
	t.Print()
	return nil
}

func (c ComputeProductsCommand) Execute() error {
	return ListProducts(c, MachineTypeSupportJob)
}
