package command

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"gopkg.in/yaml.v3"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type jobCreateTemplateSpec struct {
	App        string            `yaml:"app"`
	Name       string            `yaml:"name"`
	Machine    string            `yaml:"machine"`
	Duration   string            `yaml:"duration"`
	SSH        bool              `yaml:"ssh"`
	Folder     string            `yaml:"folder"`
	PublicLink string            `yaml:"publicLink"`
	Parameters map[string]string `yaml:"parameters"`
}

type vmCreateTemplateSpec struct {
	Image          string `yaml:"image"`
	Machine        string `yaml:"machine"`
	SSH            bool   `yaml:"ssh"`
	PublicIp       string `yaml:"publicIp"`
	PublicLink     string `yaml:"publicLink"`
	PrivateNetwork string `yaml:"privateNetwork"`
}

func (c *JobCreateCommand) executeTemplate() error {
	//if c.File != "" {
	//	return fmt.Errorf("--template cannot be combined with --file")
	//}
	if c.Wait {
		return fmt.Errorf("--template cannot be combined with --wait")
	}
	if c.Save != "" && c.Stdout {
		return fmt.Errorf("--save cannot be combined with --stdout")
	}
	if strings.TrimSpace(c.App) == "" {
		return fmt.Errorf("an application is required with --template")
	}

	if _, err := sharedInitializeCreateTemplateWorkspace(c.Workspace); err != nil {
		return err
	}

	app, err := findApp(c.App)
	if err != nil {
		return err
	}
	product, err := findProductForApp(app, c.Machine)
	if err != nil {
		return err
	}

	content := generateJobCreateTemplate(app, c.App, c.Name, product.Id)
	defaultName := strings.TrimSpace(c.Name)
	if defaultName == "" {
		defaultName = "job-template"
	}
	return k8sTemplateWrite(content, defaultName, c.Save, c.Stdout, c.Force)
}

func sharedInitializeCreateTemplateWorkspace(workspace string) (bool, error) {
	cfg := shared.InitializeUCloudClient()
	_, err := shared.SetOrUseDefaultWorkspace(cfg, workspace)
	return err == nil, err
}

func generateJobCreateTemplate(app *orcapi.Application, appName string, name string, machine string) string {
	appValue, _ := k8sTemplateYamlValue(appName)
	nameValue, _ := k8sTemplateYamlValue(name)
	machineValue, _ := k8sTemplateYamlValue(machine)

	builder := strings.Builder{}
	builder.WriteString("# Create the job with: ucloud job create --file <file>\n")
	fmt.Fprintf(&builder, "app: %s\n", appValue)
	if name != "" {
		fmt.Fprintf(&builder, "name: %s\n", nameValue)
	} else {
		builder.WriteString("# name: my-job\n")
	}
	fmt.Fprintf(&builder, "machine: %s\n", machineValue)
	builder.WriteString("# duration: 1h30m\n")
	builder.WriteString("ssh: false\n")
	builder.WriteString("# folder: /id/myfolder/\n")
	builder.WriteString("# publicLink: example-domain\n")
	builder.WriteString("parameters: {}\n")

	if len(app.Invocation.Parameters) > 0 {
		builder.WriteString("# Application parameters:\n")
		for _, parameter := range app.Invocation.Parameters {
			key, _ := k8sTemplateYamlValue(parameter.Name)
			fmt.Fprintf(&builder, "#   %s: <value> # optional: %t\n", key, parameter.Optional)
		}
	}
	return builder.String()
}

func (c *JobCreateCommand) readTemplateFile() (jobCreateTemplateSpec, error) {
	var spec jobCreateTemplateSpec
	if c.App != "" || c.Machine != "" || c.Name != "" || c.Duration != "" ||
		c.SSH || c.Folder != "" || c.PublicLink != "" || len(c.Parameters) > 0 {
		return spec, fmt.Errorf("--file cannot be combined with job creation flags")
	}
	if err := readCreateTemplateFile(c.File, &spec); err != nil {
		return spec, err
	}
	spec.App = strings.TrimSpace(spec.App)
	spec.Machine = strings.TrimSpace(spec.Machine)
	if spec.App == "" {
		return spec, fmt.Errorf("the template must specify app")
	}
	return spec, nil
}

func (c *VMCreateCommand) executeTemplate() error {
	if c.File != "" {
		return fmt.Errorf("--template cannot be combined with --file")
	}
	if c.Wait {
		return fmt.Errorf("--template cannot be combined with --wait")
	}
	if c.Save != "" && c.Stdout {
		return fmt.Errorf("--save cannot be combined with --stdout")
	}
	if strings.TrimSpace(c.Image) == "" {
		return fmt.Errorf("a virtual machine image is required with --template")
	}

	if _, err := sharedInitializeCreateTemplateWorkspace(c.Workspace); err != nil {
		return err
	}

	app, err := findApp(c.Image)
	if err != nil {
		return err
	}
	if app.Invocation.Tool.Tool.Value.Description.Backend != orcapi.ToolBackendVirtualMachine {
		return fmt.Errorf("%s is not a virtual machine image", c.Image)
	}
	product, err := findProductForApp(app, c.Machine)
	if err != nil {
		return err
	}

	content := generateVMCreateTemplate(app, c.Image, c.SSH, c.PublicIp, c.PublicLink, c.PrivateNetwork, product.Id)
	defaultName := "vm-template"
	return k8sTemplateWrite(content, defaultName, c.Save, c.Stdout, c.Force)
}

func generateVMCreateTemplate(app *orcapi.Application, image string, ssh bool, publicIp string, publicLink string, privateNetwork string, machine string) string {
	imageValue, _ := k8sTemplateYamlValue(image)
	machineValue, _ := k8sTemplateYamlValue(machine)
	publicIpValue, _ := k8sTemplateYamlValue(publicIp)
	publicLinkValue, _ := k8sTemplateYamlValue(publicLink)
	privateNetworkValue, _ := k8sTemplateYamlValue(privateNetwork)

	builder := strings.Builder{}
	builder.WriteString("# Create the VM with: ucloud vm create --file <file>\n")
	fmt.Fprintf(&builder, "image: %s\n", imageValue)
	fmt.Fprintf(&builder, "machine: %s\n", machineValue)
	fmt.Fprintf(&builder, "ssh: %t\n", ssh)
	if publicIp != "" {
		fmt.Fprintf(&builder, "publicIp: %s\n", publicIpValue)
	} else {
		builder.WriteString("# publicIp: my-public-ip\n")
	}
	if publicLink != "" {
		fmt.Fprintf(&builder, "publicLink: %s\n", publicLinkValue)
	} else {
		builder.WriteString("# publicLink: my-public-link\n")
	}
	if privateNetwork != "" {
		fmt.Fprintf(&builder, "privateNetwork: %s\n", privateNetworkValue)
	} else {
		builder.WriteString("# privateNetwork: my-private-network\n")
	}
	return builder.String()
}

func (c *VMCreateCommand) readTemplateFile() (vmCreateTemplateSpec, error) {
	var spec vmCreateTemplateSpec
	if c.Image != "" || c.Machine != "" || c.SSH || c.PublicIp != "" ||
		c.PublicLink != "" || c.PrivateNetwork != "" {
		return spec, fmt.Errorf("--file cannot be combined with VM creation flags")
	}
	if err := readCreateTemplateFile(c.File, &spec); err != nil {
		return spec, err
	}
	spec.Image = strings.TrimSpace(spec.Image)
	spec.Machine = strings.TrimSpace(spec.Machine)
	if spec.Image == "" {
		return spec, fmt.Errorf("the template must specify image")
	}
	return spec, nil
}

func readCreateTemplateFile(path string, target any) error {
	var reader io.Reader
	if path == "-" {
		reader = os.Stdin
	} else {
		file, err := os.Open(path)
		if err != nil {
			return fmt.Errorf("could not open %s: %w", path, err)
		}
		defer file.Close()
		reader = file
	}

	source := path
	if source == "-" {
		source = "standard input"
	}
	decoder := yaml.NewDecoder(reader)
	decoder.KnownFields(true)
	if err := decoder.Decode(target); err != nil {
		if errors.Is(err, io.EOF) {
			return fmt.Errorf("%s is empty", source)
		}
		return fmt.Errorf("could not read %s: %w", source, err)
	}

	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		if err == nil {
			return fmt.Errorf("%s contains multiple YAML documents", source)
		}
		return fmt.Errorf("could not read %s: %w", source, err)
	}
	return nil
}
