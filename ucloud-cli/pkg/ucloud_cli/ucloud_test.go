package ucloud_cli

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/command"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

var Project = "test-project"

// Generated dummy ssh-key
const testPublicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJmYVqwRf2mciOlSNAsgNKeYiTB0RmtfCde64CZlAUBR ucloud-cli-test"

func TestMain(m *testing.M) {
	login()
	_, err := shared.FindWorkspaceByName(Project)
	if err == nil {
		fmt.Println("Test project already exists, skipping test setup")
	} else if err := CreateAllocationsForTesting(); err != nil {
		panic(err)
	}
	if err := CleanupTestJobs(); err != nil {
		fmt.Printf("Failed to cleanup leftover jobs: %s\n", err)
	}

	code := m.Run()
	os.Exit(code)
}

func TestComputeProductCommand(t *testing.T) {
	input := []string{"job", "machine-type", "--provider", "ucloud"}

	cmd, err := Parse(input)

	assert.NoError(t, err)
	assert.NotNil(t, cmd)
}

func TestComputeCLI(t *testing.T) {
	input := []string{"compute", "products", "--provider"}

	cmd, err := Parse(input)

	assert.Error(t, err)
	assert.Nil(t, cmd)
}

func TestReadConfig(t *testing.T) {
	_, err := shared.ReadConfig()
	assert.NoError(t, err)
	homeDir, err := os.UserHomeDir()
	assert.NoError(t, err)
	expectedPath := homeDir + "/.config/test_ucloud/config.yaml"
	assert.Equal(t, shared.GetConfigPath(), expectedPath)
}

func TestProjectUse(t *testing.T) {
	input := []string{"project", "use", "test-project"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestProjectCreate(t *testing.T) {
	cmd := command.ProjectCreateCommand{
		Name: "test-juju",
	}
	assert.NotNil(t, cmd)
	err := cmd.Execute()
	assert.NoError(t, err)
}

func TestProjectRename(t *testing.T) {
	input := []string{"project", "rename", "test-juju", "test-juju-renamed"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	input = []string{"project", "rename", "test-juju-renamed", "test-juju"}
	cmd, err = Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestProjectList(t *testing.T) {
	input := []string{"project", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestProjectGet(t *testing.T) {
	input := []string{"project", "get", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestProjectGetMissingName(t *testing.T) {
	input := []string{"project", "get"}
	_, err := Parse(input)
	// expects error, since we are missing name
	assert.Error(t, err)
}

// Add dev environment to test locally
func TestEnvironmentAddDev(t *testing.T) {
	devServerUrl := "https://ucloud.localhost.direct"
	input := []string{"environment", "add", "dev2", "--url", devServerUrl}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	cmd.Execute()
	assert.NoError(t, err)
}

// Use dev environment to test locally
func TestEnvironmentUseDev(t *testing.T) {
	input := []string{"environment", "use", "dev"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestEnvironmentUse(t *testing.T) {
	input := []string{"environment", "use", "ucloud"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	err = cmd.Execute()
	assert.NoError(t, err)

	// restore dev so the rest of the suite stays on the dev server
	input = []string{"environment", "use", "dev"}
	cmd, err = Parse(input)
	assert.NoError(t, err)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestEnvironmentAdd(t *testing.T) {
	input := []string{"environment", "add", "foo", "--url", "www.bar.com"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestEnvironmentRemove(t *testing.T) {
	name := "remove-test-" + util.UUid()
	remainingName := "remaining-test-" + util.UUid()
	originalConfig, err := shared.ReadConfig()
	if !assert.NoError(t, err) {
		return
	}
	t.Cleanup(func() {
		_, saveErr := shared.SaveConfig(originalConfig)
		assert.NoError(t, saveErr)
	})

	input := []string{"environment", "add", name, "--url", "https://example.test"}
	cmd, err := Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
		return
	}

	input = []string{"environment", "add", remainingName, "--url", "https://example.test"}
	cmd, err = Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
		return
	}

	input = []string{"environment", "use", name}
	cmd, err = Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
		return
	}

	input = []string{"environment", "remove", name}
	cmd, err = Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
		return
	}

	cfg, err := shared.ReadConfig()
	if !assert.NoError(t, err) {
		return
	}
	assert.Empty(t, cfg.DefaultEnvironment, "removing the active environment should not select a fallback")
	_, remainingExists := cfg.Environments[remainingName]
	assert.True(t, remainingExists, "other environments should remain configured")

	names := make([]string, 0, len(cfg.Environments))
	for environment := range cfg.Environments {
		names = append(names, environment)
	}
	for _, environment := range names {
		input = []string{"environment", "remove", environment}
		cmd, err = Parse(input)
		if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
			return
		}
	}

	cfg, err = shared.ReadConfig()
	if !assert.NoError(t, err) {
		return
	}
	assert.Empty(t, cfg.Environments, "all environments should be removable")
	assert.Empty(t, cfg.DefaultEnvironment, "default should be empty when no environments remain")

	input = []string{"environment", "add", name, "--url", "https://example.test"}
	cmd, err = Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) || !assert.NoError(t, cmd.Execute()) {
		return
	}
	cfg, err = shared.ReadConfig()
	if assert.NoError(t, err) {
		assert.Equal(t, name, cfg.DefaultEnvironment, "adding the first environment should make it the default")
	}
}

func TestEnvironmentList(t *testing.T) {
	input := []string{"environment", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobCreateParams(t *testing.T) {
	input := []string{"job", "create", "--app", "terminal-ubuntu", "--param", "image=ubuntu", "--param", "cpu=1", "--param", "memory=1024"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	assert.IsType(t, &command.JobCreateCommand{}, cmd)
	var concrete = cmd.(*command.JobCreateCommand)
	assert.NotNil(t, cmd)
	var params = map[string]string{"image": "ubuntu", "cpu": "1", "memory": "1024"}
	assert.Equal(t, concrete.Parameters, params)
}

func TestJobCreateTemplateFlags(t *testing.T) {
	cmd, err := Parse([]string{"job", "create", "--app", "terminal-ubuntu", "--template", "--save", "job.yaml", "--force"})
	assert.NoError(t, err)
	concrete, ok := cmd.(*command.JobCreateCommand)
	assert.True(t, ok)
	assert.Equal(t, "terminal-ubuntu", concrete.App)
	assert.True(t, concrete.Template)
	assert.Equal(t, "job.yaml", concrete.Save)
	assert.True(t, concrete.Force)
}

func TestVMCreateTemplateFlags(t *testing.T) {
	cmd, err := Parse([]string{"vm", "create", "--image", "vm-ubuntu", "--template", "--stdout"})
	assert.NoError(t, err)
	concrete, ok := cmd.(*command.VMCreateCommand)
	assert.True(t, ok)
	assert.Equal(t, "vm-ubuntu", concrete.Image)
	assert.True(t, concrete.Template)
	assert.True(t, concrete.Stdout)
}

func TestVMCreateMachineFlag(t *testing.T) {
	cmd, err := Parse([]string{"vm", "create", "--image", "vm-ubuntu", "--machine", "cpu-intel-skylake-1"})
	assert.NoError(t, err)
	concrete, ok := cmd.(*command.VMCreateCommand)
	assert.True(t, ok)
	assert.Equal(t, "cpu-intel-skylake-1", concrete.Machine)
}

func TestJobList(t *testing.T) {
	input := []string{"job", "list", "--project", "test-project", "--provider", "k8s", "--app", "terminal-ubuntu"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobListAllFlags(t *testing.T) {
	input := []string{"job", "list", "--project", "test-project", "--state", "SUCCESS", "--app", "terminal-ubuntu", "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobCreateWithVersion(t *testing.T) {
	input := []string{
		"job", "create",
		"--app", "terminal-almalinux:Jan2026",
		"--project", "test-project",
		"--name", "test-job",
	}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobCreateCommand)
	assert.Equal(t, "terminal-almalinux:Jan2026", concrete.App)
	err = cmd.Execute()
	assert.NoError(t, err)
	t.Cleanup(func() { cleanupTestJob(t, concrete.Id) })
}

func TestJobCreateFromFileRejectsFlags(t *testing.T) {
	jobFile := filepath.Join(t.TempDir(), "terminal_app_params.yaml")
	err := os.WriteFile(jobFile, []byte("app: terminal-ubuntu\n"), 0o600)
	assert.NoError(t, err)

	cmd, err := Parse([]string{"job", "create", "--file", jobFile, "--app", "terminal-ubuntu"})
	assert.NoError(t, err)
	assert.Error(t, cmd.Execute(), "--file should not be combinable with --app")
}

func TestJobCreateWithProviderProduct(t *testing.T) {
	computeProduct := FindCompute()
	productStr := fmt.Sprintf("k8s/%s", computeProduct.Name)
	input := []string{
		"job", "create",
		"--app", "terminal-almalinux",
		"--machine", productStr,
		"--folder", "/5/",
		"--project", "test-project",
		"--name", "test-job",
		"--wait",
	}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobCreateCommand)
	assert.Equal(t, productStr, concrete.Machine)
	err = cmd.Execute()
	assert.NoError(t, err)
	t.Cleanup(func() { cleanupTestJob(t, concrete.Id) })
}

func TestJobCreateWithPublicLink(t *testing.T) {
	// creating the public link
	computeProduct := FindCompute()
	productStr := fmt.Sprintf("k8s/%s", computeProduct.Name)
	uuid := util.UUid()
	link := fmt.Sprintf("test-link-%s", uuid)
	input := []string{"public-link", "create", link, "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)

	fullLink := fmt.Sprintf("k8s-%s.%s", link, "localhost.direct")
	input = []string{
		"job", "create",
		"--app", "terminal-almalinux",
		"--machine", productStr,
		"--project", "test-project",
		"--public-link", fullLink,
		"--name", "test-job",
	}
	cmd, err = Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobCreateCommand)
	err = cmd.Execute()
	assert.NoError(t, err)
	t.Cleanup(func() { cleanupTestJob(t, concrete.Id) })
}

func TestJobCreateWithInvalidPublicLink(t *testing.T) {
	computeProduct := FindCompute()
	productStr := fmt.Sprintf("k8s/%s", computeProduct.Name)
	input := []string{
		"job", "create",
		"--app", "terminal-almalinux",
		"--machine", productStr,
		"--project", "test-project",
		"--public-link", "no-such-link-exists",
		"--name", "test-invalid-public-link-job",
	}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.Error(t, err)
}

func createTestJob(t *testing.T, name string) string {
	return createTestJobWithFolder(t, name, "")
}

func createTestJobWithFolder(t *testing.T, name string, folder string) string {
	t.Helper()
	if folder == "" {
		folder = "/5/"
	}
	input := []string{
		"job", "create",
		"--app", "terminal-ubuntu",
		"--project", "test-project",
		"--name", name,
		"--duration", "1h30m",
		"--ssh",
		"--folder", folder,
	}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobCreateCommand)
	assert.Equal(t, "terminal-ubuntu", concrete.App)
	assert.Equal(t, "test-project", concrete.Workspace)
	assert.Equal(t, name, concrete.Name)
	assert.Equal(t, "1h30m", concrete.Duration)
	assert.True(t, concrete.SSH)
	err = cmd.Execute()
	t.Cleanup(func() { cleanupTestJob(t, concrete.Id) })
	return concrete.Id
}

func TestJobTerminate(t *testing.T) {
	// Supply the ID of a job to terminate before running this test.
	jobID := createTestJob(t, "job-to-terminate")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	input := []string{"job", "terminate", jobID}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobTerminateCommand)
	assert.Equal(t, jobID, concrete.JobID)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobTerminateMissingID(t *testing.T) {
	input := []string{"job", "terminate"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.Error(t, err)
}

func TestJobResume(t *testing.T) {
	// Supply the ID of a suspended job to resume before running this test.
	jobID := createTestJob(t, "job-to-resume")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "resume", jobID}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobResumeCommand)
	assert.Equal(t, jobID, concrete.JobID)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobResumeMissingID(t *testing.T) {
	input := []string{"job", "resume"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.Error(t, err)
}

func TestJobGet(t *testing.T) {
	// Supply the ID of a job to retrieve before running this test.
	jobID := createTestJob(t, "job-to-get")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "get", jobID}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobGetCommand)
	assert.Equal(t, jobID, concrete.JobID)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobGetJSON(t *testing.T) {
	// Supply the ID of a job to retrieve before running this test.
	jobID := createTestJob(t, "job-to-get-json")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "get", jobID, "--output", "json"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobGetCommand)
	assert.Equal(t, jobID, concrete.JobID)
	assert.Equal(t, "json", concrete.Output)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobGetMissingID(t *testing.T) {
	input := []string{"job", "get"}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestJobGetInvalidOutput(t *testing.T) {
	// Supply the ID of an existing job before running this test.
	jobID := createTestJob(t, "job-to-get-invalid-output")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "get", jobID, "--output", "xml"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.Error(t, err)
}

func TestJobRename(t *testing.T) {
	// Supply the ID of a job to rename before running this test.
	jobID := createTestJob(t, "job-to-rename")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	newName := "renamed-job"
	input := []string{"job", "rename", jobID, newName}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobRenameCommand)
	assert.Equal(t, jobID, concrete.JobID)
	assert.Equal(t, newName, concrete.NewName)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobRenameMissingID(t *testing.T) {
	input := []string{"job", "rename", "new-name"}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestJobRenameMissingName(t *testing.T) {
	jobID := createTestJob(t, "job-to-rename")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "rename", jobID}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestJobSearch(t *testing.T) {
	input := []string{"job", "search", "test-currently-job2", "--project", "test-project"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobSearchCommand)
	assert.Equal(t, "test-currently-job2", concrete.JobName)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobSearchMissingName(t *testing.T) {
	input := []string{"job", "search"}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestJobExtend(t *testing.T) {
	// Supply the ID of a running job to extend before running this test.
	jobID := createTestJob(t, "test-job-to-extend")
	waitForJobState(t, jobID, orcapi.JobStateRunning, 5*time.Minute)
	defer terminateTestJob(t, jobID)
	input := []string{"job", "extend", jobID, "1h"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.JobExtendCommand)
	assert.Equal(t, jobID, concrete.JobID)
	assert.Equal(t, "1h", concrete.Duration)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobExtendMissingID(t *testing.T) {
	input := []string{"job", "extend", "2h"}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestJobExtendMissingTime(t *testing.T) {
	input := []string{"job", "extend", "10m"}
	_, err := Parse(input)
	assert.Error(t, err)
}

func TestCompletion(t *testing.T) {
	input := []string{"completion"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppList(t *testing.T) {
	input := []string{"job", "app", "ls", "--category", "slurm-hpc"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppCategories(t *testing.T) {
	input := []string{"job", "app", "categories"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppSearch(t *testing.T) {
	input := []string{"job", "app", "search"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppGet(t *testing.T) {
	input := []string{"job", "app", "get", "coder"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestComputeProducts(t *testing.T) {
	input := []string{"job", "machine-type", "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestSshKeyList(t *testing.T) {
	input := []string{"ssh-key", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func createSshKeyForTest(t *testing.T) (string, func()) {
	t.Helper()
	keyPath := filepath.Join(t.TempDir(), "id_test.pub")
	err := os.WriteFile(keyPath, []byte(testPublicKey), 0o600)
	if !assert.NoError(t, err) {
		return "", func() {}
	}

	name := fmt.Sprintf("ssh-key-test-%s", util.UUid())
	input := []string{"ssh-key", "add", name, keyPath}
	cmd, err := Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) {
		return "", func() {}
	}
	concrete := cmd.(*command.SSHKeyAddCommand)
	if !assert.NoError(t, cmd.Execute()) {
		return "", func() {}
	}
	if !assert.NotEmpty(t, concrete.Id) {
		return "", func() {}
	}

	removed := false
	remove := func() {
		if removed {
			return
		}
		removeCmd, err := Parse([]string{"ssh-key", "remove", concrete.Id})
		if !assert.NoError(t, err) || !assert.NotNil(t, removeCmd) {
			return
		}
		if !assert.NoError(t, removeCmd.Execute()) {
			return
		}
		removed = true
	}
	t.Cleanup(remove)
	return concrete.Id, remove
}

func TestSshKeyAdd(t *testing.T) {
	id, _ := createSshKeyForTest(t)
	assert.NotEmpty(t, id)
}

func TestSshKeyGet(t *testing.T) {
	id, _ := createSshKeyForTest(t)
	if !assert.NotEmpty(t, id) {
		return
	}
	input := []string{"ssh-key", "get", id}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestSshKeyRemove(t *testing.T) {
	_, remove := createSshKeyForTest(t)
	remove()
}

func TestSshKeyRmAlias(t *testing.T) {
	cmd, err := Parse([]string{"ssh-key", "rm", "5"})
	assert.NoError(t, err)
	assert.IsType(t, &command.SSHKeyRemoveCommand{}, cmd)
}

func TestRemoveRmAliasesParse(t *testing.T) {
	tests := []struct {
		args []string
		want command.Command
	}{
		{args: []string{"vm", "rm", "123"}, want: &command.VMRemoveCommand{}},
		{args: []string{"private-network", "rm", "test"}, want: &command.PrivateNetworkRemoveCommand{}},
		{args: []string{"public-ip", "rm", "123"}, want: &command.PublicIPRemoveCommand{}},
		{args: []string{"public-link", "rm", "test"}, want: &command.PublicLinkRemoveCommand{}},
		{args: []string{"k8s", "rm", "test"}, want: &command.K8sClusterRemoveCommand{}},
		{args: []string{"k8s-clusters", "rm", "test"}, want: &command.K8sClusterRemoveCommand{}},
	}

	for _, test := range tests {
		cmd, err := Parse(test.args)
		if assert.NoError(t, err, "Parse(%v)", test.args) {
			assert.IsType(t, test.want, cmd, "Parse(%v)", test.args)
		}
	}
}

func TestPublicIPList(t *testing.T) {
	input := []string{"public-ip", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func createPublicIPIp(t *testing.T) string {
	id := createPublicIP(t)
	page, httpErr := orcapi.PublicIpsBrowse.Invoke(orcapi.PublicIpsBrowseRequest{})
	if httpErr.AsError() != nil {
		t.Fatalf("failed to list public ips: %s", httpErr.Why)
	}
	for _, ip := range page.Items {
		if ip.Id == id {
			return ip.Status.IpAddress.GetOrDefault("")
		}
	}
	t.Fatal("created public ip not found in browse")
	return ""
}

func createPublicIP(t *testing.T) string {
	input := []string{"public-ip", "create", "--rule", "1234-2345/tcp", "--rule", "12344/udp", "--project", Project}
	cmd, err := Parse(input)
	concrete := cmd.(*command.PublicIPCreateCommand)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	return concrete.Id
}

func TestPublicIPCreate(t *testing.T) {
	createPublicIP(t)
}

func TestPublicIPListByIP(t *testing.T) {
	input := []string{"public-ip", "list", "--ip", "10.99.0.0-10.99.0.255", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPRemove(t *testing.T) {
	ip := createPublicIPIp(t)
	input := []string{"public-ip", "remove", "--ip", ip}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPRemoveCidr(t *testing.T) {
	ip := createPublicIPIp(t)
	input := []string{"public-ip", "remove", "--ip", ip}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPRemoveById(t *testing.T) {
	id := createPublicIP(t)
	input := []string{"public-ip", "rm", id}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPGet(t *testing.T) {
	id := createPublicIP(t)
	input := []string{"public-ip", "get", "--id", id}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPFirewall(t *testing.T) {
	id := createPublicIP(t)
	input := []string{"public-ip", "firewall", id, "--rule", "1337/tcp", "--rule", "8821-8825/udp", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPFirewallByIp(t *testing.T) {
	ip := createPublicIPIp(t)
	input := []string{"public-ip", "firewall", "--ip", ip, "--rule", "1337/tcp", "--rule", "1234-1235/udp", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicIPFirewallByIdAndIp(t *testing.T) {
	id := createPublicIP(t)
	input := []string{"public-ip", "firewall", id, "--rule", "1337/tcp", "--rule", "1234-1235/udp", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicLinkList(t *testing.T) {
	input := []string{"public-link", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func createPublicLink(t *testing.T, name string) string {
	input := []string{"public-link", "create", name, "--provider", "k8s"}
	cmd, err := Parse(input)
	concrete := cmd.(*command.PublicLinkCreateCommand)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	return concrete.Id
}

func TestPublicLinkCreate(t *testing.T) {
	createPublicLink(t, "foobarlink")
}

func TestPublicLinkGet(t *testing.T) {
	createPublicLink(t, "get-test-link")
	input := []string{"public-link", "get", "get-test-link"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)

	// deleting the link to be able to rerun the test
	removePublicLink(t, "get-test-link")
}

func removePublicLink(t *testing.T, name string) {
	input := []string{"public-link", "remove", name, "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicLinkRemove(t *testing.T) {
	removePublicLink(t, "foobarlink")
}

func TestPrivateNetworkList(t *testing.T) {
	input := []string{"private-network", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPrivateNetworkGet(t *testing.T) {
	name := "fooprivate"
	createPrivateNetwork(t, name)
	input := []string{"private-network", "get", name}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	removePrivateNetwork(t, name)
}

func createPrivateNetwork(t *testing.T, name string) string {
	input := []string{"private-network", "create", name}
	cmd, err := Parse(input)
	concrete := cmd.(*command.PrivateNetworkCreateCommand)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	return concrete.Id
}

func TestPrivateNetworkCreate(t *testing.T) {
	createPrivateNetwork(t, "mynetwork")
}

func removePrivateNetwork(t *testing.T, name ...string) {
	input := []string{"private-network", "remove"}
	input = append(input, name...)
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPrivateNetworkRemove(t *testing.T) {
	removePrivateNetwork(t, "mynetwork", "lolex")
}

func TestPrivateNetworkMembers(t *testing.T) {
	name := "my-private-network"
	createPrivateNetwork(t, name)
	input := []string{"private-network", "members", name, "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	removePrivateNetwork(t, name)
}

func waitForJobState(t *testing.T, jobId string, state orcapi.JobState, timeout time.Duration) orcapi.Job {
	t.Helper()

	deadline := time.Now().Add(timeout)
	for {
		job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{
			Id: jobId,
		})
		if httpErr != nil {
			t.Fatalf("failed to retrieve job %s: %s", jobId, httpErr.Why)
		}

		if job.Status.State == state {
			return job
		}
		if job.Status.State.IsFinal() {
			t.Fatalf("job %s reached final state %s while waiting for %s", jobId, job.Status.State, state)
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for job %s to reach %s (last state: %s)", jobId, state, job.Status.State)
		}

		time.Sleep(2 * time.Second)
	}
}

func TestJobShell(t *testing.T) {
	jobId := createTestJob(t, "test-job-shell")
	waitForJobState(t, jobId, orcapi.JobStateRunning, 5*time.Minute)

	// The shell reads stdin until EOF; keep it open long enough for the session to start and
	// for a command to round-trip before closing.
	r, w, err := os.Pipe()
	assert.NoError(t, err)
	originalStdin := os.Stdin
	os.Stdin = r
	defer func() { os.Stdin = originalStdin }()

	go func() {
		time.Sleep(10 * time.Second)
		_ = w.Close()
	}()

	input := []string{"job", "shell", jobId}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)

	terminateTestJob(t, jobId)
}

func terminateTestJob(t *testing.T, jobId string) {
	t.Helper()
	input := []string{"job", "terminate", jobId}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func cleanupTestJob(t *testing.T, jobId string) {
	t.Helper()
	input := []string{"job", "terminate", jobId}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	if err != nil {
		t.Logf("failed to cleanup job %s: %s", jobId, err)
	}
}

func TestJobLogs(t *testing.T) {
	jobId := createTestJob(t, "test-job-logs")
	waitForJobState(t, jobId, orcapi.JobStateRunning, 5*time.Minute)
	input := []string{"job", "logs", jobId, "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	terminateTestJob(t, jobId)
}

func TestJobOpenWeb(t *testing.T) {
	t.Skip("Skipped due to browser launching issues on CI")
	jobId := createTestJob(t, "test-job-web")
	waitForJobState(t, jobId, orcapi.JobStateRunning, 5*time.Minute)
	input := []string{"job", "open", jobId, "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	time.Sleep(30 * time.Second) // give the browser time to load
	terminateTestJob(t, jobId)
}

func createFolder(t *testing.T, path string) string {
	t.Helper()
	input := []string{"folder", "create", path}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	return path
}

func TestFolderCreate(t *testing.T) {
	createFolder(t, "/5/foo/bar/stuff")
}

func TestFolderShell(t *testing.T) {
	path := "/5/jobs/alice/projects/genomes"
	jobId := createTestJobWithFolder(t, "test-folder-shell", path)
	waitForJobState(t, jobId, orcapi.JobStateRunning, 5*time.Minute)

	r, w, err := os.Pipe()
	assert.NoError(t, err)
	originalStdin := os.Stdin
	os.Stdin = r
	defer func() { os.Stdin = originalStdin }()

	go func() {
		time.Sleep(10 * time.Second)
		_ = w.Close()
	}()
	input := []string{"shell", path, "--provider", "k8s"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
	terminateTestJob(t, jobId)
}

func TestVMList(t *testing.T) {
	input := []string{"vm", "list"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.VMListCommand)
	assert.Equal(t, "", concrete.Workspace)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMListWithProject(t *testing.T) {
	input := []string{"vm", "list", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.VMListCommand)
	assert.Equal(t, Project, concrete.Workspace)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMMachineTypeWithProject(t *testing.T) {
	input := []string{"vm", "machine-type", "--provider", "K8", "--project", Project}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	concrete := cmd.(*command.VMMachineTypeCommand)
	assert.Equal(t, Project, concrete.Workspace)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMMachineTypeWithoutProvider(t *testing.T) {
	input := []string{"vm", "machine-type"}
	cmd, err := Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)

	concrete := cmd.(*command.VMMachineTypeCommand)
	assert.Empty(t, concrete.Provider)
	assert.NoError(t, cmd.Execute())
}
