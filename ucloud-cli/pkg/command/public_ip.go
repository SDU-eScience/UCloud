package command

import (
	"fmt"
	"net/netip"
	"strconv"
	"strings"

	accapi "ucloud.dk/shared/pkg/accounting"
	"ucloud.dk/shared/pkg/cli"
	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type PublicIPListCommand struct {
	Workspace string   `flag:"workspace" short:"ws" usage:"Workspace to list public-ips"`
	IPAddress []string `flag:"ip" usage:"eg. --ip 10.99.0.7-10.99.0.8 --ip 10.99.0.0/24"`
}

type PublicIPGetCommand struct {
	//using id for now, since named public-ip is not supported yet
	Id        []string `flag:"id" usage:"eg. --id 15 --id 13" required:"true"`
	Workspace string   `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
}

type PublicIPRemoveCommand struct {
	Ids       []string `positional:"id" usage:"Public IP IDs"`
	IPAddress []string `flag:"ip" usage:"--ip 10.99.0.2 10.99.0.7-10.99.0.8"`
	Workspace string   `flag:"workspace" short:"ws" usage:"eg. --workspace myworkspace"`
}

type PublicIPCreateCommand struct {
	// TODO: add named public-ip, when it is supported by the API
	Rule      []string `flag:"rule" usage:"eg. 1234-2345/tcp" required:"true"`
	Workspace string   `flag:"workspace" short:"ws" usage:"Workspace to create the public-ip in"`
	Provider  string   `flag:"provider" usage:"Provider name (required when multiple are available)"`
	//Internal use
	Id string
}

type PublicIPFirewallCommand struct {
	Id        string   `positional:"id" usage:"Public IP ID"`
	IPAddress string   `flag:"ip" usage:"eg. --ip 10.99.0.3"`
	Rule      []string `flag:"rule" usage:"eg. --rule 1234-2345/tcp" required:"true"`
	Workspace string   `flag:"workspace" short:"ws" usage:"Workspace to create the public-ip in"`
}

type PortRange struct {
	Start    int
	End      int
	Protocol string
}

var PublicIPCommands = map[string]CommandFunc{
	"list":     func() Command { return &PublicIPListCommand{} },
	"ls":       func() Command { return &PublicIPListCommand{} },
	"get":      func() Command { return &PublicIPGetCommand{} },
	"remove":   func() Command { return &PublicIPRemoveCommand{} },
	"rm":       func() Command { return &PublicIPRemoveCommand{} },
	"create":   func() Command { return &PublicIPCreateCommand{} },
	"firewall": func() Command { return &PublicIPFirewallCommand{} },
}

func makeHeader(t *termio.Table) {
	t.AppendHeader("Id")
	t.AppendHeader("Owner")
	t.AppendHeader("Workspace")
	t.AppendHeader("IpAddress")
	t.AppendHeader("State")
	t.AppendHeader("Ports")
	t.AppendHeader("Created")

}

func portsToStr(ports []orcapi.PortRangeAndProto) string {
	var s string
	for i, p := range ports {
		s += fmt.Sprintf("%v-%v/%v", p.Start, p.End, p.Protocol)
		if i != len(ports)-1 {
			s += ", "
		}
	}
	return s
}

func printPublicIpCells(t *termio.Table, workspaceName string, p orcapi.PublicIp) {
	t.Cell(p.Id)
	t.Cell("%v", p.Owner.CreatedBy)
	t.Cell("%v", workspaceName)
	t.Cell("%v", p.Status.IpAddress.GetOrDefault(""))
	t.Cell("%v", p.Status.State)
	t.Cell("%v", portsToStr(p.Specification.Firewall.GetOrDefault(orcapi.Firewall{}).OpenPorts))
	t.Cell("%v", cli.FormatTime(p.CreatedAt))
}
func retrievePublicIps(ids []string) ([]orcapi.PublicIp, error) {
	strId := strings.Join(ids, ",")
	flags := orcapi.PublicIpFlags{
		ResourceFlags: orcapi.ResourceFlags{
			FilterIds: util.OptValue(strId),
		},
	}

	request := orcapi.PublicIpsBrowseRequest{}
	if len(ids) > 0 {
		request.PublicIpFlags = flags
	}
	result, httpErr := orcapi.PublicIpsBrowse.Invoke(request)
	if httpErr.AsError() != nil {
		return nil, fmt.Errorf("failed to list public ips: %s", httpErr.Why)
	}
	return result.Items, nil
}

func printPublicIps(wsName string, publicIps []orcapi.PublicIp) {
	t := termio.Table{}
	makeHeader(&t)
	for _, ip := range publicIps {
		printPublicIpCells(&t, wsName, ip)
	}
	t.Print()
}

func (c PublicIPListCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	wsName, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}

	result, err := retrievePublicIps(make([]string, 0))
	if err != nil {
		return err
	}
	foundIps := result
	if len(c.IPAddress) > 0 {
		found, err := findPublicIpByIpRange(c.IPAddress, result)
		if err != nil {
			return err
		}
		foundIps = found
	}
	printPublicIps(wsName, foundIps)
	return nil
}

func (c PublicIPGetCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	wsName, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	foundIps, err := retrievePublicIps(c.Id)
	if err != nil {
		return err
	}
	printPublicIps(wsName, foundIps)
	return nil
}

func findPublicIpByIpRange(ips []string, publicIps []orcapi.PublicIp) ([]orcapi.PublicIp, error) {
	foundPublicIps := make([]orcapi.PublicIp, 0)
	for _, ip := range ips {
		ipRange, err := shared.ParseIPRange(ip)
		if err != nil {
			return nil, err
		}
		for _, publicIp := range publicIps {
			if ipRange.Contains(publicIp.Status.IpAddress.GetOrDefault("")) {
				foundPublicIps = append(foundPublicIps, publicIp)
			}
		}
	}
	if len(foundPublicIps) > 0 {
		return foundPublicIps, nil
	}
	return nil, fmt.Errorf("no public ip found")
}

func findPublicIpByIds(ids []string, publicIps []orcapi.PublicIp) ([]orcapi.PublicIp, error) {
	foundPublicIps := make([]orcapi.PublicIp, 0)
	notFound := make([]string, 0)
	for _, id := range ids {
		found := false
		for _, publicIp := range publicIps {
			if id == publicIp.Id {
				foundPublicIps = append(foundPublicIps, publicIp)
				found = true
				break
			}
		}
		if !found {
			notFound = append(notFound, id)
		}
	}
	if len(notFound) > 0 {
		fmt.Printf("public ip with id %s wasn't found\n", notFound)
	}
	if len(foundPublicIps) > 0 {
		return foundPublicIps, nil
	}
	return nil, fmt.Errorf("public ip with id %s wasn't found", notFound)
}

func FindPublicIp(query string) (*orcapi.PublicIp, error) {
	publicIps, err := retrievePublicIps(make([]string, 0))
	if err != nil {
		return nil, err
	}

	for i := range publicIps {
		if publicIps[i].Id == query || publicIps[i].Status.IpAddress.GetOrDefault("") == query {
			return &publicIps[i], nil
		}
	}
	return nil, fmt.Errorf("no public ip found matching %q", query)
}

func validatePublicIpForJob(publicIp *orcapi.PublicIp) error {
	if publicIp.Status.State != orcapi.PublicIpStateReady {
		return fmt.Errorf("public ip %s is not ready (state: %s)", publicIp.Status.IpAddress.GetOrDefault(publicIp.Id), publicIp.Status.State)
	}
	if len(publicIp.Status.BoundTo) > 0 {
		return fmt.Errorf("public ip %s is already in use by job %s", publicIp.Status.IpAddress.GetOrDefault(publicIp.Id), strings.Join(publicIp.Status.BoundTo, ", "))
	}
	return nil
}

func (c PublicIPRemoveCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	result, err := retrievePublicIps(make([]string, 0))
	if err != nil {
		return err
	}

	toBeRemoved := make([]orcapi.PublicIp, 0)
	if len(c.IPAddress) > 0 {
		found, err := findPublicIpByIpRange(c.IPAddress, result)
		if err != nil {
			return err
		}
		toBeRemoved = append(toBeRemoved, found...)
	}
	if len(c.Ids) > 0 {
		found, err := findPublicIpByIds(c.Ids, result)
		if err != nil {
			return err
		}
		toBeRemoved = append(toBeRemoved, found...)
	}

	if len(toBeRemoved) == 0 {
		return fmt.Errorf("no public ip found")
	}

	removeBulk := fnd.BulkRequest[fnd.FindByStringId]{}
	removeMessage := ""
	for _, ip := range toBeRemoved {
		removeMessage += fmt.Sprintf("%v\n", ip.Id)
		removeBulk.Items = append(removeBulk.Items, fnd.FindByStringId{Id: ip.Id})
	}
	_, httpErr := orcapi.PublicIpsDelete.Invoke(removeBulk)
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to remove public ip: %s", httpErr.Why)
	}
	fmt.Printf("Successfully removed:\n")
	fmt.Printf("%v\n", removeMessage)
	return nil

}

func extractProtocol(rule string) (string, orcapi.IpProtocol, error) {
	splt := strings.Split(rule, "/")
	proto := ""
	if len(splt) == 2 && splt[1] != "" {
		proto = strings.ToUpper(splt[1])
	} else {
		return "", "", fmt.Errorf("protocol was not specified: %s", rule)
	}
	return splt[0], orcapi.IpProtocol(proto), nil
}

func extractPortRange(rule string) (int, int, error) {
	splt := strings.Split(rule, "-")
	if len(splt) == 2 && splt[1] != "" {
		start, err := strconv.Atoi(splt[0])
		if err != nil {
			return 0, 0, fmt.Errorf("start port is not a number")
		}
		end, err := strconv.Atoi(splt[1])
		if err != nil {
			return 0, 0, fmt.Errorf("end port is not a number")
		}
		return start, end, nil
	}
	if len(splt) == 1 {
		start, err := strconv.Atoi(splt[0])
		if err != nil {
			return 0, 0, fmt.Errorf("start port is not a number")
		}
		return start, start, nil
	}
	return 0, 0, fmt.Errorf("invalid port range: %s", rule)
}

func createPortRangeAndProto(rules []string) ([]orcapi.PortRangeAndProto, error) {
	portRanges := make([]orcapi.PortRangeAndProto, 0)

	for _, rule := range rules {
		ports, protocol, err := extractProtocol(rule)
		if err != nil {
			return nil, err
		}
		start, end, err := extractPortRange(ports)
		if err != nil {
			return nil, err
		}
		portRanges = append(portRanges, orcapi.PortRangeAndProto{
			Start:    start,
			End:      end,
			Protocol: protocol,
		})
	}
	return portRanges, nil
}

func publicIPFirewallPortsToString(ports []orcapi.PortRangeAndProto) string {
	portLines := make([]string, 0, len(ports))
	for _, port := range ports {
		if port.Start == port.End {
			portLines = append(portLines, fmt.Sprintf("%v/%v", port.Start, port.Protocol))
		} else {
			portLines = append(portLines, fmt.Sprintf("%v-%v/%v", port.Start, port.End, port.Protocol))
		}
	}
	return strings.Join(portLines, "\n")
}

func (c *PublicIPCreateCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	ports, err := createPortRangeAndProto(c.Rule)
	if err != nil {
		return err
	}

	products, httpErr := orcapi.PublicIpsRetrieveProducts.Invoke(util.Empty{})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to retrieve products: %s", httpErr.Why)
	}

	wallets, httpErr := accapi.WalletsBrowse.Invoke(accapi.WalletsBrowseRequest{
		FilterType: util.OptValue(accapi.ProductTypeNetworkIp),
	})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to retrieve workspace allocations: %w", err)
	}

	provider, err := chooseWorkspaceProvider(
		c.Provider,
		availableProvidersForWorkspace(products, wallets.Items),
		"public IP",
	)
	if err != nil {
		return err
	}
	supports := products.ProductsByProvider[provider]
	if len(supports) == 0 {
		return fmt.Errorf("no public IP products are available for provider %s", termio.QuoteName(provider))
	}

	res, httpErr := orcapi.PublicIpsCreate.Invoke(fnd.BulkRequest[orcapi.PublicIPSpecification]{
		Items: []orcapi.PublicIPSpecification{{
			ResourceSpecification: orcapi.ResourceSpecification{
				Product: supports[0].Product.ToReference(),
				Labels:  map[string]string{},
			},
			Firewall: util.OptValue(orcapi.Firewall{
				OpenPorts: ports,
			}),
		},
		},
	})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to create public ip: %s", httpErr.Why)
	}
	fmt.Printf("Successfully create public ip %v\n", res.Responses[0].Id)
	c.Id = res.Responses[0].Id
	return nil
}

func (c PublicIPFirewallCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	if c.Id != "" && c.IPAddress != "" {
		fmt.Println("Currently id and ip are mutually exclusive, ip addresses will be ignored")
	}
	// id takes precedence over ip address
	filterId := make([]string, 0)
	if c.Id != "" {
		filterId = append(filterId, c.Id)
	}

	foundIps, err := retrievePublicIps(filterId)

	if err != nil {
		return err
	}
	// TODO: make it no longer mutually exclusive, by expanding filtering by ip address to the API
	if c.IPAddress != "" && c.Id == "" {
		parsedIp, err := netip.ParseAddr(strings.TrimSpace(c.IPAddress))
		if err != nil {
			return fmt.Errorf("invalid start IP %q: %w", parsedIp, err)
		}
		foundIps, err = findPublicIpByIpRange([]string{parsedIp.String()}, foundIps)
	}

	if len(foundIps) == 0 {
		return fmt.Errorf("public ip not found")
	}

	// we found the id
	foundPublicIp := foundIps[0]
	ports, err := createPortRangeAndProto(c.Rule)

	if err != nil {
		return err
	}
	requests := fnd.BulkRequest[orcapi.PublicIpUpdateFirewallRequest]{
		Items: []orcapi.PublicIpUpdateFirewallRequest{
			{Id: foundPublicIp.Id,
				Firewall: orcapi.Firewall{
					OpenPorts: ports,
				},
			},
		},
	}
	_, httpErr := orcapi.PublicIpsUpdateFirewall.Invoke(requests)
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to update public ip: %s", httpErr.Why)
	}
	fmt.Println("Successfully updated public ip")
	t := termio.Table{}
	t.AppendHeader("Id")
	t.AppendHeader("IP Address")
	t.AppendHeader("Ports")
	t.Cell(foundPublicIp.Id)
	t.Cell(foundPublicIp.Status.IpAddress.GetOrDefault(""))
	t.Cell(publicIPFirewallPortsToString(ports))
	t.Print()
	return nil
}
