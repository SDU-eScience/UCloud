package inference

import (
	"sort"
	"strconv"
	"strings"

	"ucloud.dk/pkg/integrations/k8s/inference/agentloop"
	"ucloud.dk/pkg/integrations/k8s/shared"
)

func playgroundAvailableMachineOptions() []agentloop.AgentMachineOption {
	products := make(map[string]playgroundMachineProduct, len(shared.Machines))
	for _, product := range shared.Machines {
		products[playgroundMachineKey(product.Category.Provider, product.Category.Name, product.Name)] = playgroundMachineProduct{
			name:     product.Name,
			cpu:      product.Cpu,
			memoryGb: product.MemoryInGigs,
			gpu:      product.Gpu,
		}
	}

	options := make([]agentloop.AgentMachineOption, 0, len(shared.MachineSupport))
	seen := map[string]bool{}
	for _, support := range shared.MachineSupport {
		if !support.Docker.Enabled {
			continue
		}
		category := strings.TrimSpace(support.Product.Category)
		if category == "" || category == "terminal" || category == "syncthing" {
			continue
		}
		product, ok := products[playgroundMachineKey(support.Product.Provider, category, support.Product.Id)]
		if !ok || product.gpu > 0 || product.cpu <= 0 || product.memoryGb <= 0 {
			continue
		}
		key := strings.Join([]string{
			strconv.Itoa(product.cpu),
			strconv.Itoa(product.memoryGb),
		}, "/")
		if seen[key] {
			continue
		}
		seen[key] = true
		options = append(options, agentloop.AgentMachineOption{
			Name:     product.name,
			Cpu:      product.cpu,
			MemoryGb: product.memoryGb,
		})
	}

	sort.Slice(options, func(i, j int) bool {
		if options[i].Cpu != options[j].Cpu {
			return options[i].Cpu < options[j].Cpu
		}
		if options[i].MemoryGb != options[j].MemoryGb {
			return options[i].MemoryGb < options[j].MemoryGb
		}
		return options[i].Name < options[j].Name
	})
	return options
}

type playgroundMachineProduct struct {
	name     string
	cpu      int
	memoryGb int
	gpu      int
}

func playgroundMachineKey(provider string, category string, name string) string {
	return strings.Join([]string{
		strings.TrimSpace(provider),
		strings.TrimSpace(category),
		strings.TrimSpace(name),
	}, "/")
}
