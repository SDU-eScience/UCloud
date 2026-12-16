package command

import (
	"fmt"
	"strings"

	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type AppJobListCommand struct {
	Category string `flag:"category" usage:"Application category"`
}
type AppVMListCommand struct {
	Category string `flag:"category" usage:"Application category"`
}
type CategoryTypeSupport string

const (
	CategoryTypeJob CategoryTypeSupport = "JOB"
	CategoryTypeVM  CategoryTypeSupport = "VM"
)

type AppCategoriesCommand struct{}
type AppSearchCommand struct {
	Query string `positional:"query" usage:"Search query"`
}
type AppVMSearchCommand struct {
	Query string `positional:"query" usage:"Search query"`
}

type AppJobGetCommand struct {
	Application string `positional:"application" usage:"Application flavor name" required:"true"`
	Verbose     bool   `flag:"verbose" usage:"Show verbose output"`
}
type AppVMGetCommand struct {
	Application string `positional:"application" usage:"Image flavor name" required:"true"`
	Verbose     bool   `flag:"verbose" usage:"Show verbose output"`
}

func retrieveAppCategories(categorySupport CategoryTypeSupport) (map[string]orcapi.ApplicationCategory, error) {
	categories := make(map[string]orcapi.ApplicationCategory)

	result, httpErr := orcapi.AppsBrowseStudioCategories.Invoke(orcapi.AppCatalogBrowseStudioCategoriesRequest{})
	if err := shared.HandleHttpErrCtx("failed to list categories", httpErr); err != nil {
		return categories, err
	}
	for _, category := range result.Items {
		repoName := shared.RepositoryProjectName(category.Specification.Title)
		if categorySupport == CategoryTypeVM && repoName == "virtual-machines" {
			categories[repoName] = category
		} else if categorySupport == CategoryTypeJob && repoName != "virtual-machines" {
			categories[repoName] = category
		}
	}
	return categories, nil
}

func (c AppCategoriesCommand) Execute() error {
	shared.InitializeUCloudClient()
	categories, err := retrieveAppCategories(CategoryTypeJob)
	if err != nil {
		return fmt.Errorf("failed to retrieve app categories: %s", err)
	}
	t := termio.Table{}
	t.AppendHeader("Category")
	for _, v := range categories {
		t.Cell("%v", shared.RepositoryProjectName(v.Specification.Title))
	}
	t.Print()
	return nil
}
func retrieveApps(category string, appName string, categorySupport CategoryTypeSupport) (map[string]orcapi.ApplicationCategory, *orcapi.Application, error) {
	categories, err := retrieveAppCategories(categorySupport)
	if err != nil {
		return map[string]orcapi.ApplicationCategory{}, nil, fmt.Errorf("failed to retrieve app categories: %s", err)
	}
	if category != "" {
		found, ok := categories[category]
		if !ok {
			return map[string]orcapi.ApplicationCategory{}, nil, fmt.Errorf("category %s not found", category)
		}
		res, httpErr := orcapi.AppsRetrieveCategory.Invoke(
			orcapi.AppCatalogRetrieveCategoryRequest{
				Id: found.Metadata.Id,
			},
		)
		if httpErr.AsError() != nil {
			return map[string]orcapi.ApplicationCategory{}, nil,
				fmt.Errorf("failed to retrieve app category: %s", httpErr.Why)
		}
		found.Status.Groups = res.Status.Groups
		populateGroupApplications(found.Status.Groups)
		categories[category] = found
		if appName != "" {
			foundApp := findAppInGroup(found, strings.Split(appName, ":"))
			return categories, foundApp, nil
		}
		return categories, nil, nil
	}

	// If no category is specified, we need to retrieve all categories

	var foundApp *orcapi.Application
	for key, v := range categories {
		// Calling AppsRetrieveCategory for each category, maybe create a new endpoint for this
		res, httpErr := orcapi.AppsRetrieveCategory.Invoke(
			orcapi.AppCatalogRetrieveCategoryRequest{
				Id: v.Metadata.Id,
			},
		)

		if httpErr.AsError() != nil {
			return map[string]orcapi.ApplicationCategory{}, nil,
				fmt.Errorf("failed to retrieve app category: %s", httpErr.Why)
		}

		v.Status.Groups = res.Status.Groups
		if appName == "" {
			populateGroupApplications(v.Status.Groups)
		}
		categories[key] = v

		if appName != "" {
			// since we are already looping, then we can also find the app that the user is looking for
			if foundApp == nil {
				foundApp = findAppInGroup(v, strings.Split(appName, ":"))
			}
		}
	}

	return categories, foundApp, nil
}

func populateGroupApplications(groups []orcapi.ApplicationGroup) {
	for i := range groups {
		foundGroup, httpErr := orcapi.AppsRetrieveGroup.Invoke(
			orcapi.AppCatalogRetrieveGroupRequest{Id: int64(groups[i].Metadata.Id)},
		)
		if httpErr.AsError() != nil {
			continue
		}
		groups[i].Status.Applications = foundGroup.Status.Applications
	}
}

func findAppInGroup(v orcapi.ApplicationCategory, nameVersion []string) *orcapi.Application {
	// since we are already looping, then we can also find the app that the user is looking for
	for _, group := range v.Status.Groups {
		foundGroup, httpErr := orcapi.AppsRetrieveGroup.Invoke(orcapi.AppCatalogRetrieveGroupRequest{Id: int64(group.Metadata.Id)})
		if httpErr.AsError() != nil {
			return nil
		}
		group.Status.Applications = foundGroup.Status.Applications
		for _, app := range group.Status.Applications {
			if len(nameVersion) > 1 {
				if app.Metadata.NameAndVersion.Name == nameVersion[0] {
					if app.Versions != nil {
						for _, version := range app.Versions {
							if version == nameVersion[1] {
								return &app
							}
						}
					}
				}
			} else if app.Metadata.NameAndVersion.Name == nameVersion[0] {
				return &app
			}
		}
	}
	return nil
}
func (c AppVMListCommand) Execute() error {
	shared.InitializeUCloudClient()
	categories, _, err := retrieveApps(c.Category, "", CategoryTypeVM)
	if err != nil {
		return err
	}
	if c.Category != "" {
		fmt.Printf("Applications in category %s\n", c.Category)
	}
	printCategories(categories)
	return nil
}
func (c AppJobListCommand) Execute() error {
	shared.InitializeUCloudClient()
	categories, _, err := retrieveApps(c.Category, "", CategoryTypeJob)
	if err != nil {
		return err
	}
	if c.Category != "" {
		fmt.Printf("Applications in category %s\n", c.Category)
	}
	printCategories(categories)
	return nil
}

func printCategories(categories map[string]orcapi.ApplicationCategory) {
	t := termio.Table{}
	t.AppendHeader("Flavor")
	t.AppendHeader("Title")
	t.AppendHeader("Category")
	t.AppendHeader("Description")
	t.AppendHeader("Version")
	t.SetRowSeparators(true)
	for cat, v := range categories {
		for _, group := range v.Status.Groups {
			for _, app := range group.Status.Applications {
				t.Cell("%v", app.Metadata.FlavorName.GetOrDefault(app.Metadata.NameAndVersion.Name))
				t.Cell("%v", app.Metadata.Title)
				t.Cell("%v", cat)
				t.Cell("%v", renderMarkdown(app.Metadata.Description))
				t.Cell("%v", app.Metadata.Version)
			}
		}
	}
	t.Print()
}

func searchForApp(query string, categorySupport CategoryTypeSupport) ([]orcapi.Application, error) {
	shared.InitializeUCloudClient()
	apps := make([]orcapi.Application, 0)
	result, httpErr := orcapi.AppsSearch.Invoke(orcapi.AppCatalogSearchRequest{
		Query: query,
	})
	if httpErr.AsError() != nil {
		return nil, fmt.Errorf("failed to search for applications: %s", httpErr.Why)
	}
	for _, app := range result.Items {
		if categorySupport == CategoryTypeJob && strings.HasPrefix(app.Metadata.NameAndVersion.Name, "vm") {
			// Skipping vm apps for job searches
			continue
		}
		if categorySupport == CategoryTypeVM && !strings.HasPrefix(app.Metadata.NameAndVersion.Name, "vm") {
			// Skipping non-vm apps for VM searches
			continue
		}
		apps = append(apps, app)
	}
	return apps, nil
}

func (c AppSearchCommand) Execute() error {
	return searchAppExecute(c.Query, CategoryTypeJob)
}

func (c AppVMSearchCommand) Execute() error {
	return searchAppExecute(c.Query, CategoryTypeVM)
}

func searchAppExecute(query string, categorySupport CategoryTypeSupport) error {
	c := AppSearchCommand{Query: query}
	apps, err := searchForApp(c.Query, categorySupport)
	if err != nil {
		return err
	}
	t := termio.Table{}
	t.AppendHeader("Flavor")
	t.AppendHeader("Title")
	t.AppendHeader("Description")
	t.AppendHeader("Version")
	t.SetRowSeparators(true)
	for _, app := range apps {
		t.Cell("%v", app.Metadata.FlavorName.GetOrDefault(app.Metadata.NameAndVersion.Name))
		t.Cell("%v", app.Metadata.Title)
		t.Cell("%v", renderMarkdown(app.Metadata.Description))
		t.Cell("%v", app.Metadata.Version)
	}
	t.Print()
	return nil
}

func getAppByCategorySupport(categorySupport CategoryTypeSupport, category string, appFlavorName string, verbose bool) error {
	shared.InitializeUCloudClient()
	_, found, err := retrieveApps("", appFlavorName, categorySupport)
	if err != nil {
		return err
	}
	if found == nil {
		return fmt.Errorf("application flavor %s not found", appFlavorName)
	}
	nameVersion := strings.Split(appFlavorName, ":")
	hasVersion := len(nameVersion) > 1
	versionHeader := "Version"
	if !hasVersion {
		versionHeader = "Latests version"
	}
	err2, done := printApp(appFlavorName, versionHeader, found, hasVersion, nameVersion, verbose)
	if done {
		return err2
	}

	return nil
}

func (c AppVMGetCommand) Execute() error {
	return getAppByCategorySupport(CategoryTypeVM, "", c.Application, c.Verbose)
}

func (c AppJobGetCommand) Execute() error {
	return getAppByCategorySupport(CategoryTypeJob, "", c.Application, c.Verbose)
}

func printApp(flavor string, versionHeader string, found *orcapi.Application, hasVersion bool, nameVersion []string, verbose bool) (error, bool) {
	t := termio.Table{}
	t.AppendHeader("Flavor")
	t.AppendHeader("Title")
	t.AppendHeader("Description")
	t.AppendHeader(versionHeader)
	if verbose {
		t.AppendHeader("Versions")
	}
	t.Cell("%v", found.Metadata.FlavorName.GetOrDefault(flavor))
	t.Cell("%v", found.Metadata.Title)
	t.Cell("%v", renderMarkdown(found.Metadata.Description))
	if hasVersion {
		t.Cell("%v", nameVersion[1])
	} else {
		t.Cell("%v", found.Metadata.Version)
	}
	if verbose {
		versionsSupported := strings.Join(found.Versions, "\n")
		t.Cell("%v", versionsSupported)
	}
	t.Print()

	if len(found.Invocation.Parameters) == 0 {
		fmt.Println("\nParameters: none")
		return nil, true
	}

	fmt.Println("\nParameters:")
	pt := termio.Table{}
	pt.AppendHeader("Name")
	pt.AppendHeader("Title")
	pt.AppendHeader("Type")
	pt.AppendHeader("Required")
	pt.AppendHeader("Default")
	pt.AppendHeader("Description")
	for _, param := range found.Invocation.Parameters {
		defaultValue := strings.Trim(string(param.DefaultValue), "\"")
		if defaultValue == "null" {
			defaultValue = ""
		}
		required := "yes"
		if param.Optional {
			required = "no"
		}
		pt.Cell("%v", param.Name)
		pt.Cell("%v", param.Title)
		pt.Cell("%v", param.Type)
		pt.Cell("%v", required)
		pt.Cell("%v", defaultValue)
		pt.Cell("%v", renderMarkdown(param.Description))
	}
	pt.Print()
	return nil, false
}
