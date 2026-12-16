package command

import (
	"fmt"

	"ucloud.dk/shared/pkg/cli"
	fndapi "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type ProjectListCommand struct {
}
type ProjectUseCommand struct {
	Name string `positional:"name" usage:"Project name" required:"true"`
}
type ProjectGetCommand struct {
	Name string `positional:"name" usage:"Project name" required:"true"`
}
type ProjectRenameCommand struct {
	FromName string `positional:"from" usage:"Project name" required:"true"`
	ToName   string `positional:"to" usage:"Project name" required:"true"`
}
type ProjectCreateCommand struct {
	Name string `positional:"name" usage:"Project name" required:"true"`
}
type ProjectCurrentCommand struct{}

var ProjectCommands = map[string]CommandFunc{
	"list":    func() Command { return &ProjectListCommand{} },
	"ls":       func() Command { return &ProjectListCommand{} },
	"use":      func() Command { return &ProjectUseCommand{} },
	"current":  func() Command { return &ProjectCurrentCommand{} },
	"get":      func() Command { return &ProjectGetCommand{} },
	"rename":    func() Command { return &ProjectRenameCommand{} },
}

func (c ProjectCreateCommand) Execute() error {
	shared.InitializeUCloudClient()
	_, httpErr := fndapi.ProjectCreate.Invoke(fndapi.BulkRequest[fndapi.ProjectSpecification]{
		Items: []fndapi.ProjectSpecification{
			{
				Title:               c.Name,
				CanConsumeResources: true,
			},
		},
	})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to create project with name %s: %s", c.Name, httpErr.Why)
	}
	fmt.Printf("Successfully created project %v\n", c.Name)
	return nil
}

func (c ProjectCurrentCommand) Execute() error {
	cfg, err := shared.ReadConfig()
	if err != nil {
		return err
	}
	fmt.Println(shared.GetActiveProject(cfg))
	return nil
}

func (c ProjectListCommand) Execute() error {
	shared.InitializeUCloudClient()
	cfg, err := shared.ReadConfig()
	if err != nil {
		return err
	}
	current := shared.GetActiveProject(cfg)
	projects, err := shared.RetrieveProjects()
	if err != nil {
		return err
	}
	t := termio.Table{}
	t.AppendHeader("Projects")
	t.AppendHeader("Id")
	t.AppendHeader("Created")

	t.Cell("%v", projectLabel(shared.PersonalProjectName, current))
	t.Cell("%v", "-")
	t.Cell("%v", "-")
	for key, v := range projects {
		t.Cell("%v", projectLabel(key, current))
		t.Cell("%v", v.Id)
		t.Cell("%v", cli.FormatTime(v.CreatedAt))
	}
	t.Print()
	return nil
}

func projectLabel(name string, current string) string {
	if name == current {
		return fmt.Sprintf("%s (current)", name)
	}
	return name
}

func checkIfEnviromentExists(name string) bool {
	cfg, err := shared.ReadConfig()
	if err != nil {
		return false
	}
	_, ok := cfg.Environments[name]
	return ok
}

func (c ProjectUseCommand) Execute() error {
	shared.InitializeUCloudClient()
	projectName := c.Name
	if projectName == shared.PersonalProjectName {
		shared.SetActiveProject("")
	} else {
		ws, err := shared.FindProjectByName(projectName)
		if err != nil {
			return err
		}
		projectName = ws.Name
		shared.SetActiveProject(ws.Id)
	}
	cfg, err := shared.UpdateConfig(&shared.Config{
		CurrentProject: util.OptValue(projectName),
	})
	if err != nil {
		return err
	}
	fmt.Println("Project updated to ", projectName)
	shared.PrintConfig(cfg)
	return nil

}

func (c ProjectGetCommand) Execute() error {
	shared.InitializeUCloudClient()
	if c.Name == shared.PersonalProjectName {
		t := termio.Table{}
		t.AppendHeader("Project")
		t.AppendHeader("Id")
		t.AppendHeader("Parent")
		t.AppendHeader("CreatedAt")
		t.AppendHeader("CanConsumeResources")
		t.Cell("%v", shared.PersonalProjectName)
		t.Cell("%v", "-")
		t.Cell("%v", "-")
		t.Cell("%v", "-")
		t.Cell("%v", true)
		t.Print()
		return nil
	}
	projects, err := shared.RetrieveProjects()
	if err != nil {
		return err
	}
	found, ok := projects[c.Name]
	if !ok {
		return fmt.Errorf("project %s not found", c.Name)
	}
	t := termio.Table{}

	t.AppendHeader("Project")
	t.AppendHeader("Id")
	t.AppendHeader("Parent")
	t.AppendHeader("CreatedAt")
	t.AppendHeader("CanConsumeResources")
	t.Cell("%v", c.Name)
	t.Cell("%v", found.Id)
	t.Cell("%v", found.Specification.Parent.GetOrDefault(""))
	t.Cell("%v", found.Specification.CanConsumeResources)
	t.Cell("%v", cli.FormatTime(found.CreatedAt))
	t.Print()

	t = termio.Table{}
	if len(found.Status.Members) == 0 {
		fmt.Println("Has members")
		return nil
	}
	fmt.Println("Members:")

	t.AppendHeader("Username")
	t.AppendHeader("Email")
	t.AppendHeader("Role")

	for _, m := range found.Status.Members {
		t.Cell("%v", m.Username)
		t.Cell("%v", m.Email)
		t.Cell("%v", m.Role)
	}

	t.Print()

	return nil
}

func (c ProjectRenameCommand) Execute() error {
	if c.FromName == shared.PersonalProjectName {
		return fmt.Errorf("the personal project cannot be renamed")
	}
	if shared.RepositoryProjectName(c.ToName) == shared.PersonalProjectName {
		return fmt.Errorf("project name %s is reserved", shared.PersonalProjectName)
	}

	shared.InitializeUCloudClient()
	projects, err := shared.RetrieveProjects()
	if err != nil {
		return err
	}
	w, ok := projects[c.FromName]
	if !ok {
		return fmt.Errorf("project %s not found", c.FromName)
	}

	requestBulk := fndapi.BulkRequest[fndapi.ProjectRenameRequest]{
		Items: []fndapi.ProjectRenameRequest{
			{
				Id:       w.Id,
				NewTitle: c.ToName,
			},
		},
	}
	_, httpErr := fndapi.ProjectRename.Invoke(requestBulk)

	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to rename project: %s", httpErr.Why)
	}
	t := termio.Table{}
	fmt.Println("Project successfully renamed")
	t.AppendHeader("From")
	t.AppendHeader("To")
	t.Cell("%v", c.FromName)
	t.Cell("%v", c.ToName)
	t.Print()

	return nil
}
