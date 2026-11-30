package command

import (
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type ComputeProductsCommand struct {
	Provider  string `flag:"provider" usage:"Provider name"`
	Workspace string `flag:"workspace" usage:"Workspace"`
	Verbose   bool   `flag:"verbose" usage:"Show verbose output"`
}

type MachineTypeSupport string

const (
	MachineTypeSupportJob MachineTypeSupport = "JOB"
	MachineTypeSupportVM  MachineTypeSupport = "VM"
)

var ComputeCommands = map[string]CommandFunc{
	"products": func() Command { return &ComputeProductsCommand{} },
}

func printMachineTypeDetails(t *termio.Table, p orcapi.ResolvedSupport[orcapi.JobSupport]) {

	queueStatus := p.Support.QueueStatus.GetOrDefault("Unknown")
	usingType := "CPU"
	if p.Product.Gpu > 0 {
		usingType = "GPU"
	}

	t.Cell(p.Product.Category.Provider)
	t.Cell(usingType)
	t.Cell(p.Product.CpuModel)
	t.Cell(p.Product.Name)
	t.Cell(p.Product.MemoryModel)
	t.Cell("%v", queueStatus)
}

func productsHeader(t *termio.Table) {
	t.AppendHeader("Provider")
	t.AppendHeader("Type")
	t.AppendHeader("Model")
	t.AppendHeader("Machine type")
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
	t := termio.Table{}
	productsHeader(&t)
	for _, product := range products.ProductsByProvider {
		for _, p := range product {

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
				printMachineTypeDetails(&t, p)
			} else if c.Provider == "" { // Show all products
				printMachineTypeDetails(&t, p)
			}
		}
	}
	t.Print()
	return nil
}

func (c ComputeProductsCommand) Execute() error {
	return ListProducts(c, MachineTypeSupportJob)
}
