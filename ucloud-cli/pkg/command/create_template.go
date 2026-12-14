package command

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type jobCreateTemplateSpec struct {
	App        string             `yaml:"app"`
	Name       string             `yaml:"name"`
	Machine    string             `yaml:"machine"`
	Duration   string             `yaml:"duration"`
	SSH        bool               `yaml:"ssh"`
	Folder     string             `yaml:"folder"`
	PublicLink string             `yaml:"publicLink"`
	Parameters templateParameters `yaml:"parameters"`
}

// templateParameters decodes application parameters written as natural YAML values, e.g. both enableTmux: true and
// enableTmux: "true" are accepted. This allows a user to simply uncomment a parameter line in the template.
type templateParameters map[string]string

func (p *templateParameters) UnmarshalYAML(value *yaml.Node) error {
	if value.Tag == "!!null" {
		*p = nil
		return nil
	}
	if value.Kind != yaml.MappingNode {
		return fmt.Errorf("parameters must be a mapping of parameter names to values")
	}

	result := make(templateParameters, len(value.Content)/2)
	for i := 0; i+1 < len(value.Content); i += 2 {
		key := value.Content[i]
		raw := value.Content[i+1]

		var decoded any
		if err := raw.Decode(&decoded); err != nil {
			return fmt.Errorf("could not read parameter %q: %w", key.Value, err)
		}

		switch v := decoded.(type) {
		case nil:
			return fmt.Errorf("parameter %q has no value", key.Value)
		case string:
			result[key.Value] = v
		case bool:
			result[key.Value] = strconv.FormatBool(v)
		case int:
			result[key.Value] = strconv.Itoa(v)
		case int64:
			result[key.Value] = strconv.FormatInt(v, 10)
		case uint64:
			result[key.Value] = strconv.FormatUint(v, 10)
		case float64:
			result[key.Value] = strconv.FormatFloat(v, 'f', -1, 64)
		default:
			return fmt.Errorf("parameter %q has an unsupported value, expected a boolean, number or string", key.Value)
		}
	}

	*p = result
	return nil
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
	if len(app.Invocation.Parameters) > 0 {
		builder.WriteString("parameters:\n")
		builder.WriteString("  # Application parameters: uncomment the ones you want to use\n")
		for _, parameter := range app.Invocation.Parameters {
			key, _ := k8sTemplateYamlValue(parameter.Name)
			fmt.Fprintf(&builder, "  # %s: %s # %s\n", key, templateParameterExample(parameter), templateParameterRemark(parameter))
		}
	} else {
		builder.WriteString("parameters: {}\n")
	}
	return builder.String()
}

// Describes the parameter in the trailing comment of the template line.
func templateParameterRemark(parameter orcapi.ApplicationParameter) string {
	switch parameter.Type {
	case orcapi.ApplicationParameterTypeInputFile:
		return "optional, file parameters are not supported by the CLI yet"
	case orcapi.ApplicationParameterTypeInputDirectory:
		return "optional, directory parameters are not supported by the CLI yet"
	default:
		if parameter.Optional {
			return "optional"
		}
		return "required"
	}
}

func templateParameterExample(parameter orcapi.ApplicationParameter) string {
	switch parameter.Type {
	case orcapi.ApplicationParameterTypeBoolean:
		if defaultValue, ok := parameterDefaultAsString(parameter); ok {
			return defaultValue
		}
		return "true"
	case orcapi.ApplicationParameterTypeInteger:
		if defaultValue, ok := parameterDefaultAsString(parameter); ok {
			return defaultValue
		}
		return "2"
	case orcapi.ApplicationParameterTypeFloatingPoint:
		if defaultValue, ok := parameterDefaultAsString(parameter); ok {
			return defaultValue
		}
		return "1.5"
	case orcapi.ApplicationParameterTypeEnumeration:
		if len(parameter.Options) > 0 {
			return parameter.Options[0].Value
		}
		return "<value>"
	case orcapi.ApplicationParameterTypeInputFile, orcapi.ApplicationParameterTypeInputDirectory:
		return "<path>"
	default:
		return "<value>"
	}
}

func parameterDefaultAsString(parameter orcapi.ApplicationParameter) (string, bool) {
	if len(parameter.DefaultValue) == 0 {
		return "", false
	}

	var decoded any
	if err := json.Unmarshal(parameter.DefaultValue, &decoded); err != nil {
		return "", false
	}

	switch v := decoded.(type) {
	case bool:
		return strconv.FormatBool(v), true
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64), true
	case string:
		return v, true
	default:
		return "", false
	}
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
