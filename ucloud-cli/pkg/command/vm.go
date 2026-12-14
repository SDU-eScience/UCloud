package command

import (
	"fmt"

	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

const supportedVMs = "vm-ubuntu"

type VMListCommand struct {
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMGetCommand struct {
	VMId      string `positional:"vm-id" usage:"VM Id" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMRemoveCommand struct {
	VMId      string `positional:"vm-id" usage:"VM Id" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMStopCommand struct {
	VMId      string `positional:"vm-id" usage:"VM Id" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMStartCommand struct {
	VMId      string `positional:"vm-id" usage:"VM Id" required:"true"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMShellCommand struct {
	VMId      string `positional:"vm-id" usage:"VM Id" required:"true"`
	Rank      int    `flag:"rank" usage:"Rank" default:"0"`
	Browser   bool   `flag:"browser" usage:"Open the shell in a browser"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMCreateCommand struct {
	Image          string `flag:"image" usage:"Image"`
	Machine        string `flag:"machine" usage:"Machine type"`
	SSH            bool   `flag:"ssh" usage:"Enable SSH"`
	PublicIp       string `flag:"public-ip" usage:"Public IP"`
	PublicLink     string `flag:"public-link" usage:"Public Link"`
	PrivateNetwork string `flag:"private-network" usage:"Private Network"`
	Workspace      string `flag:"workspace" short:"ws" usage:"Workspace"`
	Wait           bool   `flag:"wait" usage:"Wait until the VM starts running"`
	File           string `flag:"file" short:"f" usage:"Read the VM from a YAML file, or - for standard input" completion:"file"`
	Template       bool   `flag:"template" usage:"Write a YAML template instead of creating a VM"`
	Save           string `flag:"save" usage:"Template file path" completion:"file"`
	Stdout         bool   `flag:"stdout" usage:"Print the template to standard output instead of writing a file"`
	Force          bool   `flag:"force" usage:"Overwrite the template file if it already exists"`

	Id string
}

type VMMachineTypeCommand struct {
	Provider  string `flag:"provider" usage:"Provider"`
	Workspace string `flag:"workspace" short:"ws" usage:"Workspace"`
}
type VMDetachCommand struct {
	VMId         string `positional:"vm-id" usage:"VM Id" required:"true"`
	PublicIpId   string `flag:"public-ip-id" usage:"Public IP Id"`
	PublicLinkId string `flag:"public-link-id" usage:"Public Link Id"`

	PublicIp   string `flag:"public-ip" usage:"Public IP"`
	PublicLink string `flag:"public-link" usage:"The name of the public link eg. testlink"`

	PublicLinkPort int    `flag:"port" usage:"Public Link Port"`
	Workspace      string `flag:"workspace" short:"ws" usage:"Workspace"`
}

type VMAttachCommand struct {
	VMId         string `positional:"vm-id" usage:"VM Id" required:"true"`
	PublicIpId   string `flag:"public-ip-id" usage:"Public IP Id"`
	PublicLinkId string `flag:"public-link-id" usage:"Public Link Id"`

	PublicIp   string `flag:"public-ip" usage:"Public IP"`
	PublicLink string `flag:"public-link" usage:"The name of the public link eg. testlink"`

	PublicLinkPort int    `flag:"port" usage:"Public Link Port"`
	Workspace      string `flag:"workspace" short:"ws" usage:"Workspace"`
}

func (c *VMCreateCommand) HelpNotes() []string {
	return []string{
		"Use --template to generate a YAML VM template. Use --save to change the path, --stdout to print it, and --force to overwrite.",
		"Use --file to create a VM from YAML, or - to read from standard input.",
	}
}

func vmCommandTree() *CommandNode {
	return commandGroup(map[string]*CommandNode{
		"list":         commandLeaf(func() Command { return &VMListCommand{} }),
		"get":          commandLeaf(func() Command { return &VMGetCommand{} }),
		"remove":       commandLeaf(func() Command { return &VMRemoveCommand{} }),
		"rm":           commandLeaf(func() Command { return &VMRemoveCommand{} }),
		"shell":        commandLeaf(func() Command { return &VMShellCommand{} }),
		"create":       commandLeaf(func() Command { return &VMCreateCommand{} }),
		"stop":         commandLeaf(func() Command { return &VMStopCommand{} }),
		"start":        commandLeaf(func() Command { return &VMStartCommand{} }),
		"machine-type": commandLeaf(func() Command { return &VMMachineTypeCommand{} }),
		"attach":       commandLeaf(func() Command { return &VMAttachCommand{} }),
		"detach":       commandLeaf(func() Command { return &VMDetachCommand{} }),
		"app":          vMAppCommandGroup(),
	})
}

func vMAppCommandGroup() *CommandNode {
	return commandGroup(map[string]*CommandNode{
		"get": commandLeaf(func() Command {
			return &AppVMGetCommand{}
		}),
		"list": commandLeaf(func() Command {
			return &AppVMListCommand{}
		}),
		"ls": commandLeaf(func() Command {
			return &AppVMListCommand{}
		}),
	})
}

func (c *VMListCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	jobs, httpErr := retrieveJobs(orcapi.JobFlags{
		FilterApplication: util.OptStringIfNotEmpty(supportedVMs),
	})
	if httpErr != nil {
		return httpErr
	}
	return printJobs(jobs)
}

func (c *VMGetCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	jobs, httpErr := retrieveJobs(orcapi.JobFlags{
		ResourceFlags: orcapi.ResourceFlags{
			FilterIds: util.OptStringIfNotEmpty(c.VMId),
		},
	})
	if httpErr != nil {
		return httpErr
	}
	return printJobs(jobs)
}

func (c *VMRemoveCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}

	_, httpErr := orcapi.JobsTerminate.Invoke(fnd.BulkRequestOf(fnd.FindByStringId{
		Id: c.VMId,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to remove VM: %s", httpErr.Why)
	}

	fmt.Printf("VM removed: %s\n", c.VMId)
	return nil
}

func (c *VMShellCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	return shared.JobShell(c.VMId, c.Rank, c.Browser, c.Workspace)
}

func (c *VMCreateCommand) Execute() error {
	if c.Template {
		return c.executeTemplate()
	}
	if c.Save != "" {
		return fmt.Errorf("--save requires --template")
	}
	if c.Stdout {
		return fmt.Errorf("--stdout requires --template")
	}
	if c.Force {
		return fmt.Errorf("--force requires --template")
	}

	if c.File != "" {
		spec, err := c.readTemplateFile()
		if err != nil {
			return err
		}
		c.Image = spec.Image
		c.Machine = spec.Machine
		c.SSH = spec.SSH
		c.PublicIp = spec.PublicIp
		c.PublicLink = spec.PublicLink
		c.PrivateNetwork = spec.PrivateNetwork
	} else if c.Image == "" {
		return fmt.Errorf("this command requires an image, use --image <name> or --file <file>")
	}

	cfg := shared.InitializeUCloudClient()

	if c.PrivateNetwork != "" {
		return fmt.Errorf("--private-network is not implemented yet")
	}

	_, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace)
	if err != nil {
		return err
	}

	foundApp, appErr := findApp(c.Image)
	if appErr != nil {
		return appErr
	}
	if foundApp.Invocation.Tool.Tool.Value.Description.Backend != orcapi.ToolBackendVirtualMachine {
		return fmt.Errorf("%s is not a virtual machine image", c.Image)
	}

	var resources []orcapi.AppParameterValue
	if c.PublicIp != "" {
		publicIp, ipErr := FindPublicIp(c.PublicIp)
		if ipErr != nil {
			return ipErr
		}
		if err := validatePublicIpForJob(publicIp); err != nil {
			return err
		}
		resources = append(resources, orcapi.AppParameterValue{
			Type: orcapi.AppParameterValueTypeNetwork,
			Id:   publicIp.Id,
		})
	}

	job := &JobCreateCommand{
		App:        c.Image,
		Machine:    c.Machine,
		SSH:        c.SSH,
		PublicLink: c.PublicLink,
		Workspace:  c.Workspace,
	}
	if err := createApp(job, foundApp, resources...); err != nil {
		return err
	}
	c.Id = job.Id
	if c.Wait {
		return waitForJobStart(c.Id)
	}
	return nil
}

func (c *VMStopCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}

	_, httpErr := orcapi.JobsSuspend.Invoke(fnd.BulkRequestOf(fnd.FindByStringId{
		Id: c.VMId,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to stop VM: %s", httpErr.Why)
	}

	fmt.Printf("VM stopped: %s\n", c.VMId)
	return nil
}

func (c *VMStartCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}

	_, httpErr := orcapi.JobsUnsuspend.Invoke(fnd.BulkRequestOf(fnd.FindByStringId{
		Id: c.VMId,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to start VM: %s", httpErr.Why)
	}

	fmt.Printf("VM started: %s\n", c.VMId)
	return nil
}

func (c VMMachineTypeCommand) Execute() error {
	return ListProducts(ComputeProductsCommand{
		Provider:  c.Provider,
		Workspace: c.Workspace,
	}, MachineTypeSupportVM)
}

func detachNetwork(vmId, resourceId string) error {
	_, httpErr := orcapi.JobsDetachResource.Invoke(orcapi.JobsDetachResourceRequest{
		JobId: vmId,
		Resource: orcapi.AppParameterValue{
			Id:   resourceId,
			Type: orcapi.AppParameterValueTypeNetwork,
		},
	})

	err := shared.HandleHttpErrCtx("Failed to detached", httpErr)
	if err != nil {
		return err
	}
	return nil
}

func attachNetwork(vmId, resourceId string) error {
	_, httpErr := orcapi.JobsAttachResource.Invoke(orcapi.JobsAttachResourceRequest{
		JobId: vmId,
		Resource: orcapi.AppParameterValue{
			Id:   resourceId,
			Type: orcapi.AppParameterValueTypeNetwork,
		},
	})

	err := shared.HandleHttpErrCtx("Failed to attach network", httpErr)
	if err != nil {
		return err
	}
	return nil
}

func attachPublicLink(vmId string, resourceId string, port int) error {
	_, httpErr := orcapi.JobsAttachResource.Invoke(orcapi.JobsAttachResourceRequest{
		JobId: vmId,
		Resource: orcapi.AppParameterValue{
			Id:   resourceId,
			Type: orcapi.AppParameterValueTypeIngress,
			Port: port,
		},
	})

	err := shared.HandleHttpErrCtx("Failed to attach public link", httpErr)
	if err != nil {
		return err
	}
	return nil
}

func detachPublicLink(vmId string, resourceId string, port int) error {
	_, httpErr := orcapi.JobsDetachResource.Invoke(orcapi.JobsDetachResourceRequest{
		JobId: vmId,
		Resource: orcapi.AppParameterValue{
			Id:   resourceId,
			Type: orcapi.AppParameterValueTypeIngress,
			Port: port,
		},
	})

	err := shared.HandleHttpErrCtx("Failed to detached", httpErr)
	if err != nil {
		return err
	}
	return nil
}

func (c VMAttachCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	publicIpId := c.PublicIpId
	publicLinkId := c.PublicLinkId

	if c.PublicLink != "" {
		if c.PublicLinkPort == 0 {
			return fmt.Errorf("port is required for public link")
		}
		var err error
		publicLinkId, err = FindPublicLinkId(c.PublicLink)
		if err != nil {
			return err
		}
	}
	if c.PublicIp != "" {
		publicIp, err := FindPublicIp(c.PublicIp)
		if err != nil {
			return err
		}
		publicIpId = publicIp.Id
	}

	if publicIpId != "" {
		return attachNetwork(c.VMId, publicIpId)
	}

	if publicLinkId != "" {
		if c.PublicLinkPort == 0 {
			return fmt.Errorf("port is required for public link")
		}
		return attachPublicLink(c.VMId, publicLinkId, c.PublicLinkPort)
	}
	if publicIpId == "" && publicLinkId == "" {
		return fmt.Errorf("either public ip or public link is required")
	}
	return nil
}

func (c VMDetachCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	if _, err := shared.SetOrUseDefaultWorkspace(cfg, c.Workspace); err != nil {
		return err
	}
	publicIpId := c.PublicIpId
	publicLinkId := c.PublicLinkId

	if c.PublicLink != "" {
		if c.PublicLinkPort == 0 {
			return fmt.Errorf("port is required for public link")
		}
		var err error
		publicLinkId, err = FindPublicLinkId(c.PublicLink)
		if err != nil {
			return err
		}
	}
	if c.PublicIp != "" {
		publicIp, err := FindPublicIp(c.PublicIp)
		if err != nil {
			return err
		}
		publicIpId = publicIp.Id
	}

	if publicIpId != "" {
		return detachNetwork(c.VMId, publicIpId)
	}

	if publicLinkId != "" {
		if c.PublicLinkPort == 0 {
			return fmt.Errorf("port is required for public link")
		}
		return detachPublicLink(c.VMId, publicLinkId, c.PublicLinkPort)
	}
	if publicIpId == "" && publicLinkId == "" {
		return fmt.Errorf("either public ip or public link is required")
	}
	return nil
}
