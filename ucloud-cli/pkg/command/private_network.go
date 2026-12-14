package command

import (
	"fmt"

	acc "ucloud.dk/shared/pkg/accounting"
	"ucloud.dk/shared/pkg/cli"
	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type PrivateNetworkListCommand struct {
	Workspace string `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
}

type PrivateNetworkCreateCommand struct {
	Name      string `positional:"name" usage:"Private network name" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
	Provider  string `flag:"provider" usage:"Provider name (required when multiple are available)"`
	//Internal use
	Id string
}
type PrivateNetworkGetCommand struct {
	Name      string `positional:"name" usage:"Private network name" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
}

type PrivateNetworkRemoveCommand struct {
	Name      []string `positional:"name" usage:"Private network name" required:"true"`
	Workspace string   `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
}

type PrivateNetworkMembersCommand struct {
	Name      string `positional:"name" usage:"Private network name" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
	Provider  string `flag:"provider" usage:"Compute provider (required when multiple are available)"`
}

var PrivateNetworkCommands = map[string]CommandFunc{
	"list":    func() Command { return &PrivateNetworkListCommand{} },
	"ls":      func() Command { return &PrivateNetworkListCommand{} },
	"create":  func() Command { return &PrivateNetworkCreateCommand{} },
	"get":     func() Command { return &PrivateNetworkGetCommand{} },
	"remove":  func() Command { return &PrivateNetworkRemoveCommand{} },
	"rm":      func() Command { return &PrivateNetworkRemoveCommand{} },
	"members": func() Command { return &PrivateNetworkMembersCommand{} },
}

func retrievePrivateNetworks() (map[string]orcapi.PrivateNetwork, error) {
	result, httpErr := orcapi.PrivateNetworksBrowse.Invoke(orcapi.PrivateNetworksBrowseRequest{})
	if httpErr != nil {
		return nil, httpErr
	}
	networks := make(map[string]orcapi.PrivateNetwork)
	for _, network := range result.Items {
		networks[network.Specification.Name] = network
	}
	return networks, nil
}

func printPrivateNetworks(networks map[string]orcapi.PrivateNetwork) {
	t := termio.Table{}
	t.AppendHeader("Name")
	t.AppendHeader("Subdomain")
	t.AppendHeader("CreatedAt")
	for name, network := range networks {
		t.Cell("%v", name)
		t.Cell("%v", network.Status.Subdomain)
		t.Cell("%v", cli.FormatTime(network.CreatedAt))
	}
	t.Print()
}

func (c PrivateNetworkListCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	networks, err := retrievePrivateNetworks()
	if err != nil {
		return err
	}
	printPrivateNetworks(networks)
	return nil
}

func (c *PrivateNetworkCreateCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}

	products, httpErr := orcapi.PrivateNetworksRetrieveProducts.Invoke(util.Empty{})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve private network products: %w", err)
	}
	products = privateNetworkCreationProducts(products)

	wallets, httpErr := acc.WalletsBrowse.Invoke(acc.WalletsBrowseRequest{
		FilterType: util.OptValue(acc.ProductTypePrivateNetwork),
	})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve workspace allocations: %w", err)
	}

	provider, err := chooseWorkspaceProvider(
		c.Provider,
		availableProvidersForWorkspace(products, wallets.Items),
		"private network",
	)
	if err != nil {
		return err
	}
	supports := products.ProductsByProvider[provider]
	if len(supports) == 0 {
		return fmt.Errorf("no private network products are available for provider %s", termio.QuoteName(provider))
	}

	created, httpErr := orcapi.PrivateNetworksCreate.Invoke(fnd.BulkRequest[orcapi.PrivateNetworkSpecification]{
		Items: []orcapi.PrivateNetworkSpecification{
			{
				Name: c.Name,
				ResourceSpecification: orcapi.ResourceSpecification{
					Product: supports[0].Product.ToReference(),
					Labels:  map[string]string{},
				},
			},
		},
	})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to create private network: %s", httpErr.Why)
	}
	fmt.Printf("Successfully created private network %v\n", created.Responses[0].Id)
	networks, err := retrievePrivateNetworks()
	if err != nil {
		return err
	}
	printPrivateNetworks(networks)
	c.Id = created.Responses[0].Id
	return nil
}

func privateNetworkCreationProducts(
	products orcapi.SupportByProvider[orcapi.PrivateNetworkSupport],
) orcapi.SupportByProvider[orcapi.PrivateNetworkSupport] {
	result := orcapi.SupportByProvider[orcapi.PrivateNetworkSupport]{
		ProductsByProvider: make(map[string][]orcapi.ResolvedSupport[orcapi.PrivateNetworkSupport]),
	}
	for provider, supports := range products.ProductsByProvider {
		for _, support := range supports {
			if support.Product.Name == "private-network" &&
				support.Support.EffectiveType() == orcapi.NetworkTypeEthernet {
				result.ProductsByProvider[provider] = append(result.ProductsByProvider[provider], support)
			}
		}
	}
	return result
}

func (c PrivateNetworkGetCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	networks, err := retrievePrivateNetworks()
	if err != nil {
		return err
	}
	network, ok := networks[c.Name]
	if !ok {
		return fmt.Errorf("private network %s not found", c.Name)
	}
	printPrivateNetworks(map[string]orcapi.PrivateNetwork{c.Name: network})
	return nil
}

func (c PrivateNetworkRemoveCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	networks, err := retrievePrivateNetworks()
	foundNetworks := map[string]fnd.FindByStringId{}
	notFoundNetworkNames := make([]string, 0)
	for _, name := range c.Name {
		network, ok := networks[name]
		if !ok {
			notFoundNetworkNames = append(notFoundNetworkNames, name)
			continue
		}
		foundNetworks[name] = fnd.FindByStringId{Id: network.Id}

	}
	if len(foundNetworks) == 0 {
		return fmt.Errorf("no private network found with name: %s", c.Name)
	}
	_, httpDeleteErr := orcapi.PrivateNetworksDelete.Invoke(fnd.BulkRequest[fnd.FindByStringId]{
		Items: util.MapValues(foundNetworks),
	})
	if httpDeleteErr.AsError() != nil {
		return fmt.Errorf("failed to remove private network: %s", httpDeleteErr.Why)
	}
	if len(notFoundNetworkNames) > 0 {
		fmt.Printf("The following private networks were not found: %v\n", notFoundNetworkNames)
	}
	fmt.Printf("Successfully removed private network %v\n", util.MapKeys(foundNetworks))

	return nil
}

func (c PrivateNetworkMembersCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	networks, err := retrievePrivateNetworks()
	if err != nil {
		return err
	}
	network, ok := networks[c.Name]
	if !ok {
		return fmt.Errorf("private network %s not found", c.Name)
	}

	products, httpErr := orcapi.JobsRetrieveProducts.Invoke(util.Empty{})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve compute products: %w", err)
	}
	wallets, httpErr := acc.WalletsBrowse.Invoke(acc.WalletsBrowseRequest{
		FilterType: util.OptValue(acc.ProductTypeCompute),
	})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve workspace allocations: %w", err)
	}
	provider, err := chooseWorkspaceProvider(
		c.Provider,
		availableProvidersForWorkspace(products, wallets.Items),
		"compute",
	)
	if err != nil {
		return err
	}
	privateNetworkJobs, err := privateNetworkJobs(provider)
	if err != nil {
		return err
	}
	foundJobs := make([]orcapi.Job, 0)
	for _, jobArr := range privateNetworkJobs {
		for _, job := range jobArr {
			if job.ResourceId == network.Id {
				foundJobs = append(foundJobs, job.Job)
			}
		}
	}
	fmt.Printf("Found %d jobs using private network %s\n", len(foundJobs), c.Name)
	return printJobs(map[string][]orcapi.Job{c.Name: foundJobs})
}

type JobPrivateNetwork struct {
	orcapi.Job
	ResourceId string
}

func privateNetworkJobs(provider string) (map[string][]JobPrivateNetwork, error) {
	filter := orcapi.JobFlags{
		FilterType: util.OptValue(orcapi.JobTypeFilterJobsOnly),
	}
	filter.FilterProvider = util.OptValue(provider)
	jobsMap, err := retrieveJobs(filter)
	if err != nil {
		return nil, err
	}
	privateNetworkJobs := make(map[string][]JobPrivateNetwork, 0)

	// Find all jobs that use a private network
	for name, jobArr := range jobsMap {
		for _, job := range jobArr {
			for _, r := range job.Specification.Resources {
				if !orcapi.IsNetworkValue(r) {
					continue
				}
				privateNetworkJobs[name] = append(privateNetworkJobs[name], JobPrivateNetwork{
					Job:        job,
					ResourceId: r.Id,
				})
			}
		}
	}
	return privateNetworkJobs, nil
}
