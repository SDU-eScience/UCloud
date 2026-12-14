package command

import (
	"fmt"
	"regexp"

	"ucloud.dk/shared/pkg/cli"
	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

var linkNameRegex = regexp.MustCompile(`-(.*?)\.`)

type PublicLinkListCommand struct {
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace to list links from"`
}

type PublicLinkGetCommand struct {
	Name      string `positional:"name" usage:"Public link name"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace to get link from"`
}

type PublicLinkCreateCommand struct {
	Provider  string `flag:"provider"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace to create link in"`
	Name      string `positional:"name" usage:"Public link name"`
	Domain    string `flag:"domain" usage:"Domain"`
	Product   string `flag:"product" usage:"Product"`
	//Internal use
	Id string
}

type PublicLinkRemoveCommand struct {
	Name      []string `positional:"name" usage:"Public link name"`
	Workspace string   `flag:"workspace" short:"ws" usage:"Workspace to remove link from"`
}

var PublicLinkCommands = map[string]CommandFunc{
	"list": func() Command { return &PublicLinkListCommand{} },
	"ls":   func() Command { return &PublicLinkListCommand{} },
	"get":  func() Command { return &PublicLinkGetCommand{} },
	"create": func() Command {
		return &PublicLinkCreateCommand{}
	},
	"remove": func() Command {
		return &PublicLinkRemoveCommand{}
	},
	"rm": func() Command {
		return &PublicLinkRemoveCommand{}
	},
}

func retrievePublicLinks() (map[string]orcapi.Ingress, error) {
	flags := orcapi.ResourceFlags{
		IncludeOthers:  true,
		IncludeUpdates: true,
	}
	request := orcapi.IngressesBrowseRequest{}
	request.ResourceFlags = flags
	result, httpErr := orcapi.IngressesBrowse.Invoke(request)

	links := make(map[string]orcapi.Ingress)
	err := shared.HandleHttpErrCtx("Failed to retrieve public links", httpErr)
	if err != nil {
		return nil, err
	}
	match := ""
	for _, link := range result.Items {
		matches := linkNameRegex.FindStringSubmatch(link.Specification.Domain)
		if len(matches) > 1 {
			match = matches[1]
		}
		links[match] = link
		match = ""
	}
	return links, nil
}

func printPublicLinks(links map[string]orcapi.Ingress) {
	t := termio.Table{}
	t.AppendHeader("Name")
	t.AppendHeader("Link")
	t.AppendHeader("State")
	t.AppendHeader("Created")
	for name, v := range links {
		t.Cell("%v", name)
		t.Cell("%v", v.Specification.Domain)
		t.Cell("%v", v.Status.State)
		t.Cell("%v", cli.FormatTime(v.CreatedAt))
	}
	t.Print()
}
func (c PublicLinkListCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	res, e := retrievePublicLinks()
	if e != nil {
		return e
	}
	printPublicLinks(res)
	return nil
}

func (c PublicLinkGetCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	retrieved, err := retrievePublicLinks()
	if err != nil {
		return err
	}
	link, ok := retrieved[c.Name]
	if !ok {
		return fmt.Errorf("public link %s not found", c.Name)
	}
	printPublicLinks(map[string]orcapi.Ingress{c.Name: link})
	return nil
}

func FindPublicLinkId(name string) (string, error) {
	links, err := retrievePublicLinks()
	if err != nil {
		return "", err
	}
	link, ok := links[name]
	if !ok {
		return "", fmt.Errorf("public link %s not found", name)
	}
	return link.Id, nil
}

func (c *PublicLinkCreateCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}

	products, httpErr := orcapi.IngressesRetrieveProducts.Invoke(util.Empty{})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to retrieve products: %s", httpErr.Why)
	}
	if len(products.ProductsByProvider) == 0 {
		return fmt.Errorf("no products found")
	}
	supports, ok := products.ProductsByProvider[c.Provider]
	if !ok {
		return fmt.Errorf("provider %s not found", c.Provider)
	}
	if len(supports) == 0 {
		return fmt.Errorf("no products found for provider %s", c.Provider)
	}

	createdLinks := make([]string, 0)
	for _, p := range supports {
		createLink := fmt.Sprintf("%s%s%s", p.Support.Prefix, c.Name, p.Support.Suffix)
		createdLinks = append(createdLinks, createLink)
	}

	request := fnd.BulkRequest[orcapi.IngressSpecification]{
		Items: []orcapi.IngressSpecification{{
			Domain: createdLinks[0],
			ResourceSpecification: orcapi.ResourceSpecification{
				Product: supports[0].Product.ToReference(),
			},
		}},
	}
	publicLink, httpCreateErr := orcapi.IngressesCreate.Invoke(request)
	if httpCreateErr.AsError() != nil {
		return fmt.Errorf("failed to create public link: %s", httpCreateErr.Why)
	}
	c.Id = publicLink.Responses[0].Id
	fmt.Printf("Successfully created public link %v\n", createdLinks)
	return nil
}

func (c PublicLinkRemoveCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}
	request := fnd.BulkRequest[fnd.FindByStringId]{}

	links, err := retrievePublicLinks()
	if err != nil {
		return err
	}

	removedLinks := make([]string, 0)
	notFoundLinks := make([]string, 0)
	for _, name := range c.Name {
		found, ok := links[name]
		if ok {
			request.Items = append(request.Items, fnd.FindByStringId{Id: found.Id})
			removedLinks = append(removedLinks, name)
		} else {
			notFoundLinks = append(notFoundLinks, name)
		}

	}
	if len(request.Items) == 0 {
		return fmt.Errorf("the names %v were not found", c.Name)
	}
	_, httpDeleteErr := orcapi.IngressesDelete.Invoke(request)
	if httpDeleteErr.AsError() != nil {
		return fmt.Errorf("failed to remove public link: %s", httpDeleteErr.Why)
	}
	fmt.Printf("Successfully removed public link %v\n", removedLinks)
	if len(notFoundLinks) > 0 {
		fmt.Printf("public link with name %v wasn't found\n", notFoundLinks)
	}
	return nil
}
