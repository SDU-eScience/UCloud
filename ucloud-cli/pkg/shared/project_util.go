package shared

import (
	"errors"
	"fmt"

	fndapi "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

const PersonalProjectName = "personal"

func SetActiveProject(projectId string) {
	rpc.DefaultClient.ProjectId = util.OptStringIfNotEmpty(projectId)
}

func SetProvider(provider string) {
	rpc.DefaultClient.CoreForProvider = util.OptStringIfNotEmpty(provider)
}

// SetOrUseDefaultProject set active if name is set else use the stored one
func SetOrUseDefaultProject(cfg *Config, projectName string) (string, error) {
	if projectName == "" {
		projectName = GetActiveProject(cfg)
	}

	if projectName == PersonalProjectName {
		SetActiveProject("")
		return PersonalProjectName, nil
	}

	ws, err := FindProjectByName(projectName)
	if err != nil {
		return "", err
	}
	SetActiveProject(ws.Id)
	return ws.Name, nil
}

func FindProjectByName(name string) (*Project, error) {
	projects, err := RetrieveProjects()
	if err != nil {
		return nil, err
	}
	proj, ok := projects[name]
	if !ok {
		return nil, errors.New(fmt.Sprintf("Project %s does not exist", name))
	}
	return &Project{
		Id:   proj.Id,
		Name: name,
	}, nil
}

func RetrieveProjects() (map[string]fndapi.Project, error) {
	result, httpErr := fndapi.ProjectBrowse.Invoke(fndapi.ProjectBrowseRequest{})
	if httpErr != nil {
		return map[string]fndapi.Project{}, HandleHttpErrCtx("Failed to retrieve projects", httpErr)
	}
	projects := make(map[string]fndapi.Project)
	for _, project := range result.Items {
		repoName := RepositoryProjectName(project.Specification.Title)
		projects[repoName] = project

	}
	return projects, nil
}

func FindProjectById(id string) (*Project, error) {
	projects, err := RetrieveProjects()
	if err != nil {
		return nil, err
	}
	for name, v := range projects {
		if v.Id == id {
			return &Project{
				Id:   v.Id,
				Name: name,
			}, nil
		}
	}
	return nil, errors.New(fmt.Sprintf("Project %s does not exist", id))
}
