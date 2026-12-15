package probe_test

import (
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/command"
	"ucloud.dk/ucloud_cli/pkg/ucloud_cli"
)

const probeEnv = "dev_ucloud"

func TestMain(m *testing.M) {
	if err := selectEnv(probeEnv); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

func selectEnv(name string) error {
	input := []string{"environment", "use", name}
	cmd, err := ucloud_cli.Parse(input)
	if err != nil {
		return err
	}
	return cmd.Execute()
}

// Use these tests to probe different environments
func TestConnectCommand(t *testing.T) {
	input := []string{"connect"}
	cmd, _ := ucloud_cli.Parse(input)
	assert.NotNil(t, cmd)
	err := cmd.Execute()
	assert.NoError(t, err)
}

func TestSSHKeyRemoveAndRmAliasesProbe(t *testing.T) {
	for _, alias := range []string{"remove", "rm"} {
		cmd, err := ucloud_cli.Parse([]string{"ssh-key", alias, "probe-key"})
		if !assert.NoError(t, err) || !assert.NotNil(t, cmd) {
			continue
		}
		assert.IsType(t, &command.SSHKeyRemoveCommand{}, cmd)
	}
}

func TestJobListProbe(t *testing.T) {
	input := []string{"job", "list", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobGetProbe(t *testing.T) {
	jobId := "3284"
	input := []string{"job", "get", jobId}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobOpenCreatorProbe(t *testing.T) {
	input := []string{"job", "open", "3350", "--creator", "--version", "1.0"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobOpenProbe(t *testing.T) {
	input := []string{"job", "open", "3352"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobShellProbe(t *testing.T) {
	jobId := "3352"
	input := []string{"job", "shell", jobId, "--browser"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMListProbe(t *testing.T) {
	input := []string{"vm", "list"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMGetProbe(t *testing.T) {
	vmId := "3727"
	input := []string{"vm", "get", vmId}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMCreateProbe(t *testing.T) {
	input := []string{"vm", "create", "--image", "vm-ubuntu", "--wait"}
	cmd, err := ucloud_cli.Parse(input)
	if !assert.NoError(t, err) || !assert.NotNil(t, cmd) {
		return
	}

	concrete := cmd.(*command.VMCreateCommand)
	assert.True(t, concrete.Wait)
	t.Cleanup(func() {
		if concrete.Id == "" {
			return
		}
		terminate := []string{"job", "terminate", concrete.Id}
		termCmd, termErr := ucloud_cli.Parse(terminate)
		assert.NoError(t, termErr)
		if termCmd != nil {
			_ = termCmd.Execute()
		}
	})

	if !assert.NoError(t, cmd.Execute()) || !assert.NotEmpty(t, concrete.Id) {
		return
	}
	waitForVmState(t, concrete.Id, orcapi.JobStateRunning, time.Second)
}

func TestVMRemoveProbe(t *testing.T) {
	create := []string{"vm", "create", "--image", "vm-ubuntu"}
	createCmd, err := ucloud_cli.Parse(create)
	assert.NoError(t, err)
	assert.NoError(t, createCmd.Execute())
	vmId := createCmd.(*command.VMCreateCommand).Id
	assert.NotEmpty(t, vmId)

	input := []string{"vm", "remove", vmId}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMStopProbe(t *testing.T) {
	create := []string{"vm", "create", "--image", "vm-ubuntu"}
	createCmd, err := ucloud_cli.Parse(create)
	assert.NoError(t, err)
	assert.NoError(t, createCmd.Execute())
	vmId := createCmd.(*command.VMCreateCommand).Id
	assert.NotEmpty(t, vmId)
	t.Cleanup(func() {
		terminate := []string{"vm", "remove", vmId}
		termCmd, termErr := ucloud_cli.Parse(terminate)
		assert.NoError(t, termErr)
		if termCmd != nil {
			_ = termCmd.Execute()
		}
	})

	waitForVmState(t, vmId, orcapi.JobStateRunning, 5*time.Minute)

	input := []string{"vm", "stop", vmId}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)

	waitForVmState(t, vmId, orcapi.JobStateSuspended, 5*time.Minute)

	input = []string{"vm", "start", vmId}
	startCmd, startErr := ucloud_cli.Parse(input)
	assert.NoError(t, startErr)
	assert.NotNil(t, startCmd)
	err = startCmd.Execute()
	assert.NoError(t, err)

	waitForVmState(t, vmId, orcapi.JobStateRunning, 5*time.Minute)
}

func TestVMShellProbe(t *testing.T) {
	create := []string{"vm", "create", "--image", "vm-ubuntu"}
	createCmd, err := ucloud_cli.Parse(create)
	assert.NoError(t, err)
	assert.NoError(t, createCmd.Execute())
	vmId := createCmd.(*command.VMCreateCommand).Id
	assert.NotEmpty(t, vmId)
	t.Cleanup(func() {
		terminate := []string{"vm", "remove", vmId}
		termCmd, termErr := ucloud_cli.Parse(terminate)
		assert.NoError(t, termErr)
		if termCmd != nil {
			_ = termCmd.Execute()
		}
	})

	waitForVmState(t, vmId, orcapi.JobStateRunning, 5*time.Minute)

	input := []string{"vm", "shell", vmId, "--browser"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMCreateWithPublicIpProbe(t *testing.T) {
	ipCreate := []string{"public-ip", "create", "--rule", "22-22/tcp", "--provider", "K8"}
	ipCreateCmd, err := ucloud_cli.Parse(ipCreate)
	assert.NoError(t, err)
	assert.NoError(t, ipCreateCmd.Execute())
	ipId := ipCreateCmd.(*command.PublicIPCreateCommand).Id
	assert.NotEmpty(t, ipId)
	t.Cleanup(func() {
		ipDelete := []string{"public-ip", "remove", ipId}
		ipDeleteCmd, ipDeleteErr := ucloud_cli.Parse(ipDelete)
		assert.NoError(t, ipDeleteErr)
		if ipDeleteCmd != nil {
			_ = ipDeleteCmd.Execute()
		}
	})

	vmCreate := []string{"vm", "create", "--image", "vm-ubuntu", "--public-ip", ipId}
	vmCreateCmd, err := ucloud_cli.Parse(vmCreate)
	assert.NoError(t, err)
	assert.NoError(t, vmCreateCmd.Execute())
	vmId := vmCreateCmd.(*command.VMCreateCommand).Id
	assert.NotEmpty(t, vmId)
	t.Cleanup(func() {
		vmRemove := []string{"vm", "remove", vmId}
		vmRemoveCmd, vmRemoveErr := ucloud_cli.Parse(vmRemove)
		assert.NoError(t, vmRemoveErr)
		if vmRemoveCmd != nil {
			_ = vmRemoveCmd.Execute()
		}
	})

	job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{
		Id: vmId,
	})
	assert.NoError(t, httpErr.AsError())

	found := false
	for _, resc := range job.Specification.Resources {
		if resc.Type == orcapi.AppParameterValueTypeNetwork && resc.Id == ipId {
			found = true
		}
	}
	assert.True(t, found, "expected public ip %s to be attached to VM %s", ipId, vmId)
}

func TestVMCreateWithPrivateNetworkProbe(t *testing.T) {
	t.Skip("--private-network is not implemented yet")
}

func TestVMCreateWithPublicLinkProbe(t *testing.T) {
	uuid := util.UUid()
	linkName := fmt.Sprintf("vm-probe-link-%s", uuid)
	linkCreate := []string{"public-link", "create", linkName, "--provider", "K8"}
	linkCreateCmd, err := ucloud_cli.Parse(linkCreate)
	assert.NoError(t, err)
	assert.NoError(t, linkCreateCmd.Execute())
	t.Cleanup(func() {
		linkRemove := []string{"public-link", "remove", linkName}
		linkRemoveCmd, linkRemoveErr := ucloud_cli.Parse(linkRemove)
		assert.NoError(t, linkRemoveErr)
		if linkRemoveCmd != nil {
			_ = linkRemoveCmd.Execute()
		}
	})
	fullLink := fmt.Sprintf("app-%s.%s", linkName, "dev.cloud.sdu.dk")

	vmCreate := []string{"vm", "create", "--image", "vm-ubuntu", "--public-link", fullLink}
	vmCreateCmd, err := ucloud_cli.Parse(vmCreate)
	assert.NoError(t, err)
	assert.NoError(t, vmCreateCmd.Execute())
	vmId := vmCreateCmd.(*command.VMCreateCommand).Id
	assert.NotEmpty(t, vmId)
	t.Cleanup(func() {
		vmRemove := []string{"vm", "remove", vmId}
		vmRemoveCmd, vmRemoveErr := ucloud_cli.Parse(vmRemove)
		assert.NoError(t, vmRemoveErr)
		if vmRemoveCmd != nil {
			_ = vmRemoveCmd.Execute()
		}
	})

	job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{
		Id: vmId,
	})
	assert.NoError(t, httpErr.AsError())

	found := false
	for _, resc := range job.Specification.Resources {
		if resc.Type == orcapi.AppParameterValueTypeIngress {
			found = true
		}
	}
	assert.True(t, found, "expected public link %s to be attached to VM %s", linkName, vmId)
}

func waitForVmState(t *testing.T, vmId string, state orcapi.JobState, timeout time.Duration) orcapi.Job {
	t.Helper()

	deadline := time.Now().Add(timeout)
	for {
		job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{
			Id: vmId,
		})
		if httpErr != nil {
			t.Fatalf("failed to retrieve VM %s: %s", vmId, httpErr.Why)
		}

		if job.Status.State == state {
			return job
		}
		if job.Status.State.IsFinal() {
			t.Fatalf("VM %s reached final state %s while waiting for %s", vmId, job.Status.State, state)
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for VM %s to reach %s (last state: %s)", vmId, state, job.Status.State)
		}

		time.Sleep(2 * time.Second)
	}
}

func TestJobListProbeWithWorkspace(t *testing.T) {
	input := []string{"job", "list", "--project", "test-project"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobMachineType(t *testing.T) {
	input := []string{"job", "machine-type"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMMachineType(t *testing.T) {
	input := []string{"vm", "machine-type"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppJobListProbe(t *testing.T) {
	input := []string{"job", "app", "list"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppJobSearchProbe(t *testing.T) {
	input := []string{"job", "app", "search", "ubuntu"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppVMListProbe(t *testing.T) {
	input := []string{"vm", "app", "list"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}
func TestAppJobGetProbe(t *testing.T) {
	input := []string{"job", "app", "get", "star"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestAppVMGetProbe(t *testing.T) {
	input := []string{"vm", "app", "get", "vm-ubuntu"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMAttachProbe(t *testing.T) {
	input := []string{"vm", "attach", "3971", "--public-link", "testinglink", "--port", "1234", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestPublicLinkListProbe(t *testing.T) {
	input := []string{"public-link", "list", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMDeAttachProbe(t *testing.T) {
	input := []string{"vm", "detach", "3971", "--public-link", "testinglink", "--port", "1234", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestVMAttachWithPublicIpProbe(t *testing.T) {
	input := []string{"vm", "attach", "3971", "--public-ip", "10.44.17.10", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
}

func TestVMDetachWithPublicIpProbe(t *testing.T) {
	input := []string{"vm", "detach", "3971", "--public-ip", "10.44.17.10", "--project", "personal"}
	cmd, err := ucloud_cli.Parse(input)
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
}

func createTestYaml(t *testing.T) {
	cmd, err := ucloud_cli.Parse([]string{"job", "create", "--app", "star", "--template", "--save", "star.yaml", "--force"})
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobCreateFromFileProbe(t *testing.T) {
	createTestYaml(t)
	cmd, err := ucloud_cli.Parse([]string{"job", "create", "--file", "star.yaml", "--project", "personal"})
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}

func TestJobCreateFromFileWithParamsProbe(t *testing.T) {
	createTestYaml(t)
	cmd, err := ucloud_cli.Parse([]string{"job", "create", "--file", "terminal_app_params.yaml", "--project", "personal"})
	assert.NoError(t, err)
	assert.NotNil(t, cmd)
	err = cmd.Execute()
	assert.NoError(t, err)
}
