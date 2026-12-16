package command

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	apm "ucloud.dk/shared/pkg/accounting"
	"ucloud.dk/shared/pkg/cli"
	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

func JobAppCommandGroup() *CommandNode {
	return commandGroup(map[string]*CommandNode{
		"search": commandLeaf(func() Command {
			return &AppSearchCommand{}
		}),
		"get": commandLeaf(func() Command {
			return &AppJobGetCommand{}
		}),
		"categories": commandLeaf(func() Command {
			return &AppCategoriesCommand{}
		}),
		"list": commandLeaf(func() Command { return &AppJobListCommand{} }),
		"ls":   commandLeaf(func() Command { return &AppJobListCommand{} }),
	})
}

func jobAppGroupHelp() string {
	return "Find applications with 'search', inspect parameters and versions with 'get', or browse all with 'list'."
}

type JobGetCommand struct {
	JobID  string `positional:"job-id" usage:"Job ID" required:"true"`
	Output string `flag:"output" usage:"Output format: table or json"`
}

type JobListCommand struct {
	Project  string `flag:"project" usage:"Project to list jobs for"`
	State    string `flag:"state" usage:"Job state"`
	App      string `flag:"app" usage:"Application name"`
	Provider string `flag:"provider" usage:"Provider name"`
}
type JobCreateCommand struct {
	App        string            `flag:"app" usage:"Application name (use name:version to pin a version). Find application names with: ucloud job app ls"`
	Machine    string            `flag:"machine" usage:"Machine type"`
	Name       string            `flag:"name" usage:"Job name"`
	Duration   string            `flag:"duration" usage:"Job expiry time, using h/m/s units, e.g. 1h, 90m or 1h30m (defaults to 1h)"`
	SSH        bool              `flag:"ssh" usage:"Use SSH"`
	Folder     string            `flag:"folder" usage:"Folder path to mount, e.g. /19/mysubdrive/"`
	PublicLink string            `flag:"public-link" usage:"Public link"`
	Project    string            `flag:"project" usage:"Project to create the job in"`
	Parameters map[string]string `flag:"param" usage:"eg. image=ubuntu"`
	Wait       bool              `flag:"wait" usage:"Wait until the job starts running"`
	File       string            `flag:"file" usage:"Read the job from a YAML file, or - for standard input" completion:"file"`
	Template   bool              `flag:"template" usage:"Write a YAML template instead of creating a job"`
	Save       string            `flag:"save" usage:"Template file path" completion:"file"`
	Stdout     bool              `flag:"stdout" usage:"Print the template to standard output instead of writing a file"`
	Force      bool              `flag:"force" usage:"Overwrite the template file if it already exists"`

	// Internal use
	Id string
}

type JobRenameCommand struct {
	JobID   string `positional:"job-id" usage:"Job ID" required:"true"`
	NewName string `positional:"new-name" usage:"New job name" required:"true"`
}

type JobSearchCommand struct {
	JobName string `positional:"job-name" usage:"Search your existing jobs by name, application, or ID (not applications; use 'ucloud job app search <query>' for that)" required:"true"`
	Project string `flag:"project" usage:"Project to search jobs in"`
}

type JobExtendCommand struct {
	JobID    string `positional:"job-id" usage:"Job ID" required:"true"`
	Duration string `positional:"duration" usage:"Time to add to the job, using h/m/s units, e.g. 1h, 90m or 1h30m" required:"true"`
}

type JobResumeCommand struct {
	JobID string `positional:"job-id" usage:"Job ID"`
}

type JobTerminateCommand struct {
	JobID string `positional:"job-id" usage:"Job ID"`
}

type JobLogsCommand struct {
	JobID    string `positional:"job-id" usage:"Job ID" required:"true"`
	Project  string `flag:"project" usage:"Project to search jobs in"`
	Provider string `flag:"provider" usage:"Provider"`
	Follow   bool   `flag:"follow" usage:"Follow logs"`
}

type JobMachineTypeCommand struct {
	Provider string `flag:"provider" usage:"Provider"`
	Project  string `flag:"project" usage:"Project"`
}

type JobShellCommand struct {
	JobID   string `positional:"job-id" usage:"Job ID"`
	Rank    int    `flag:"rank" usage:"Rank" default:"0"`
	Browser bool   `flag:"browser" usage:"Browser to use"`
	Project string `flag:"project" usage:"Project"`
}

// open primary interface to the job, if one eixst (web or VNC in a browser)
type JobOpenCommand struct {
	JobID   string `positional:"job-id" usage:"Job ID"`
	Creator bool   `flag:"creator" usage:"Open the job creator page" visibility:"hidden"`
	Version string `flag:"version" usage:"Specify the version of the application to open"`
	Name    string `flag:"name" usage:"opens dynamic interface by name"`
}

type JobAttachCommand struct {
	JobID          string `positional:"job-id" usage:"Job ID"`
	PublicIp       string `flag:"public-ip" usage:"Public IP"`
	PublicLink     string `flag:"public-link" usage:"Public link"`
	PrivateNetwork string `flag:"private-network" usage:"Private network"`
}

type JobDetachCommand struct {
	JobID    string `positional:"job-id" usage:"Job ID"`
	PublicIp string `flag:"public-ip" usage:"Public IP"`
}

func jobCommandTree() *CommandNode {
	return commandGroup(map[string]*CommandNode{
		"rename":       commandLeaf(func() Command { return &JobRenameCommand{} }),
		"search":       commandLeaf(func() Command { return &JobSearchCommand{} }),
		"extend":       commandLeaf(func() Command { return &JobExtendCommand{} }),
		"list":         commandLeaf(func() Command { return &JobListCommand{} }),
		"ls":           commandLeaf(func() Command { return &JobListCommand{} }), // alias for "list"
		"get":          commandLeaf(func() Command { return &JobGetCommand{} }),
		"create":       commandLeaf(func() Command { return &JobCreateCommand{} }),
		"terminate":    commandLeaf(func() Command { return &JobTerminateCommand{} }),
		"rm":           commandLeaf(func() Command { return &JobTerminateCommand{} }),
		"resume":       commandLeaf(func() Command { return &JobResumeCommand{} }),
		"attach":       commandLeaf(func() Command { return &JobAttachCommand{} }),
		"detach":       commandLeaf(func() Command { return &JobDetachCommand{} }),
		"open":         commandLeaf(func() Command { return &JobOpenCommand{} }),
		"shell":        commandLeaf(func() Command { return &JobShellCommand{} }),
		"logs":         commandLeaf(func() Command { return &JobLogsCommand{} }),
		"machine-type": commandLeaf(func() Command { return &JobMachineTypeCommand{} }),
		"app":          JobAppCommandGroup(),
	})
}

func (c *JobCreateCommand) HelpNotes() []string {
	return []string{
		"Use --app name:version to pin an application version, for example --app terminal-ubuntu:1.0.1.",
		"Use app get <name> to list the application's parameters.",
		"Use --template to generate a YAML job template. Use --save to change the path, --stdout to print it, and --force to overwrite.",
		"Use --file to create a job from YAML, or - to read from standard input.",
	}
}

func retrieveJobs(filter orcapi.JobFlags) (map[string][]orcapi.Job, error) {
	result, httpErr := orcapi.JobsBrowse.Invoke(orcapi.JobsBrowseRequest{
		JobFlags: filter,
	})

	if err := shared.HandleHttpErrCtx("failed to list jobs", httpErr); err != nil {
		return map[string][]orcapi.Job{}, err
	}
	jobs := make(map[string][]orcapi.Job)
	for _, job := range result.Items {
		repoName := shared.RepositoryProjectName(job.Specification.Name)
		jobs[repoName] = append(jobs[repoName], job)

	}
	return jobs, nil
}

func printJobs(jobsMap map[string][]orcapi.Job) error {
	t := termio.Table{}
	t.AppendHeader("Id")
	t.AppendHeader("Provider")
	t.AppendHeader("Application")
	t.AppendHeader("Name")
	t.AppendHeader("Status")
	t.AppendHeader("Owner")
	t.AppendHeader("SubmissionTime")
	t.AppendHeader("ExpiresAt")

	// Flatten to a stable, sorted list (newest first) instead of map
	// iteration order.
	jobs := make([]orcapi.Job, 0)
	for _, jobMap := range jobsMap {
		jobs = append(jobs, jobMap...)
	}
	sort.SliceStable(jobs, func(i, j int) bool {
		return jobs[i].CreatedAt.Time().After(jobs[j].CreatedAt.Time())
	})

	providerLabels := make(map[string]string)
	for _, job := range jobs {
		providerId := job.Specification.Product.Provider
		label, ok := providerLabels[providerId]
		if !ok {
			label = k8sStatusProviderLabel(providerId)
			providerLabels[providerId] = label
		}
		t.Cell("%v", job.Id)
		t.Cell("%v", label)
		t.Cell("%v", job.Specification.Application.Name)
		t.Cell("%v", job.Specification.Name)
		t.Cell("%v", jobStatusLabel(job.Status.State))
		t.Cell("%v", job.Owner.Project.GetOrDefault(""))
		t.Cell("%v", cli.FormatTime(job.CreatedAt))
		t.Cell("%v", jobExpiresAt(job))
	}
	t.Print()
	return nil
}

func jobExpiresAt(job orcapi.Job) string {
	if job.Status.ExpiresAt.Present {
		return cli.FormatTime(job.Status.ExpiresAt.Value)
	}
	return "-"
}

func jobStatusLabel(state orcapi.JobState) string {
	switch state {
	case orcapi.JobStateInQueue:
		return "In queue"
	case orcapi.JobStateRunning:
		return "Running"
	case orcapi.JobStateSuccess:
		return "Success"
	case orcapi.JobStateFailure:
		return "Failure"
	case orcapi.JobStateExpired:
		return "Expired"
	case orcapi.JobStateSuspended:
		return "Suspended"
	default:
		return strings.ToLower(strings.ReplaceAll(string(state), "_", " "))
	}
}

func (c JobRenameCommand) Execute() error {
	shared.InitializeUCloudClient()

	if c.JobID == "" {
		return fmt.Errorf("this command requires a job id, use: ucloud job rename <job-id> <new-name>")
	}
	if c.NewName == "" {
		return fmt.Errorf("this command requires a new name, use: ucloud job rename <job-id> <new-name>")
	}

	_, httpErr := orcapi.JobsRename.Invoke(fnd.BulkRequestOf(orcapi.JobRenameRequest{
		Id:       c.JobID,
		NewTitle: c.NewName,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to rename job: %s", httpErr.Why)
	}

	fmt.Printf("Job renamed: %s -> %s\n", c.JobID, c.NewName)
	return nil
}

func (c JobSearchCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()

	if c.JobName == "" {
		return fmt.Errorf("this command requires a job name, use: ucloud job search <job-name>")
	}

	// Jobs are searched in the context of a project (defaults to the
	// active project if none is given).
	projectName, err := shared.SetOrUseDefaultProject(cfg, c.Project)
	if err != nil {
		return err
	}

	result, httpErr := orcapi.JobsSearch.Invoke(orcapi.JobsSearchRequest{
		Query: c.JobName,
	})
	if httpErr != nil {
		return fmt.Errorf("failed to search for jobs: %s", httpErr.Why)
	}

	jobs := make(map[string][]orcapi.Job)
	for _, job := range result.Items {
		repoName := shared.RepositoryProjectName(job.Specification.Name)
		jobs[repoName] = append(jobs[repoName], job)
	}
	fmt.Printf("Jobs of %v\n", projectName)
	return printJobs(jobs)
}

func (c JobExtendCommand) Execute() error {
	shared.InitializeUCloudClient()

	if c.JobID == "" {
		return fmt.Errorf("this command requires a job id, eg. ucloud job extend <job-id> 1h30m")
	}
	if c.Duration == "" {
		return fmt.Errorf("this command requires a duration string, eg. ucloud job extend <job-id> 1h30m")
	}

	simpleDuration, err := shared.DurationStrToSimpleDuration(c.Duration)
	if err != nil {
		return err
	}

	_, httpErr := orcapi.JobsExtend.Invoke(fnd.BulkRequestOf(orcapi.JobsExtendRequestItem{
		JobId:         c.JobID,
		RequestedTime: *simpleDuration,
	}))

	if httpErr != nil {
		return fmt.Errorf("failed to extend job: %s", httpErr.Why)
	}

	fmt.Printf("Job extended: %s by %s\n", c.JobID, c.Duration)
	return nil
}

func (c JobGetCommand) Execute() error {
	shared.InitializeUCloudClient()

	if c.JobID == "" {
		return fmt.Errorf("this command requires a job id, use: ucloud job get <job-id>")
	}

	job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{
		Id: c.JobID,
	})
	if httpErr != nil {
		return fmt.Errorf("failed to retrieve job: %s", httpErr.Why)
	}

	switch c.Output {
	case "", "table":
		if err := printJobDetails(job); err != nil {
			return err
		}
	case "json":
		data, err := json.MarshalIndent(job, "", "  ")
		if err != nil {
			return fmt.Errorf("failed to encode job as json: %s", err)
		}
		fmt.Println(string(data))
	default:
		return fmt.Errorf("unknown output format %q, expected table or json", c.Output)
	}

	return nil
}

func printJobDetails(job orcapi.Job) error {
	project := "Personal"
	if projectId := job.Owner.Project.GetOrDefault(""); projectId != "" {
		proj, err := shared.FindProjectById(projectId)
		if err != nil {
			return fmt.Errorf("failed to retrieve the job's project: %w", err)
		}
		project = proj.Name
	}

	jobName := strings.TrimSpace(job.Specification.Name)
	if jobName == "" {
		jobName = "-"
	}

	frame := termio.Frame{}
	frame.AppendField("Job ID", job.Id)
	frame.AppendField("Name", jobName)
	frame.AppendField("Application", job.Specification.Application.Name)
	frame.AppendField("Version", job.Specification.Application.Version)
	frame.AppendField("Provider", k8sStatusProviderLabel(job.Specification.Product.Provider))
	frame.AppendField("Machine type", job.Specification.Product.Id)
	frame.AppendField("Machine category", job.Specification.Product.Category)
	frame.AppendField("Status", jobStatusLabel(job.Status.State))
	frame.AppendField("Project", project)
	frame.AppendField("Created at", cli.FormatTime(job.CreatedAt))
	frame.AppendField("Expires at", jobExpiresAt(job))
	frame.Print()
	return nil
}

func (c JobListCommand) Execute() error {
	cfg := shared.InitializeUCloudClient()
	currentWs, err := shared.SetOrUseDefaultProject(cfg, c.Project)
	if err != nil {
		return err
	}

	filter := jobListFilter(c)
	jobs, err := retrieveJobs(filter)
	if err != nil {
		return err
	}
	fmt.Printf("Jobs of %v\n", currentWs)
	return printJobs(jobs)
}

func jobListFilter(command JobListCommand) orcapi.JobFlags {
	filter := orcapi.JobFlags{
		FilterType:        util.OptValue(orcapi.JobTypeFilterJobsOnly),
		FilterApplication: util.OptValue(command.App),
	}
	if command.State != "" {
		filter.FilterState = util.OptValue(orcapi.JobState(command.State))
	}
	filter.FilterProvider = util.OptValue(command.Provider)
	return filter
}

// looks up an application by its name (e.g. "terminal-ubuntu").
// The name may include a version suffix (e.g. "terminal-ubuntu:1.0.1"); when
// omitted, the newest version of the application is returned.
func findApp(appName string) (*orcapi.Application, error) {
	if appName == "" {
		return nil, fmt.Errorf("no application specified, use --app <name>")
	}

	request := orcapi.AppCatalogFindByNameAndVersionRequest{
		AppName: appName,
	}
	if name, version, found := strings.Cut(appName, ":"); found {
		if name == "" || version == "" {
			return nil, fmt.Errorf("invalid application %q, expected <name> or <name>:<version>", appName)
		}
		request.AppName = name
		request.AppVersion = util.OptValue(version)
	}

	app, httpErr := orcapi.AppsFindByNameAndVersion.Invoke(request)
	if httpErr != nil {
		if request.AppVersion.Present {
			return nil, appVersionNotFoundError(request.AppName, request.AppVersion.Value, httpErr.Why)
		}
		return nil, shared.HandleHttpErrCtx(fmt.Sprintf("no application found with name %s", appName), httpErr)
	}
	return &app, nil
}

// Builds an error for a failed name+version lookup.
// When possible it lists the versions that actually exist for the application
// so the user can immediately correct the command.
func appVersionNotFoundError(name, version, why string) error {
	group, groupErr := orcapi.AppsFindGroupByApplication.Invoke(orcapi.AppCatalogFindGroupByApplicationRequest{
		AppName: name,
	})
	if groupErr != nil || len(group.Status.Applications) == 0 {
		return fmt.Errorf("no application found with name %s and version %s: %s", name, version, why)
	}

	versions := make([]string, 0, len(group.Status.Applications))
	seen := make(map[string]bool, len(group.Status.Applications))
	for _, a := range group.Status.Applications {
		if seen[a.Metadata.Version] {
			continue
		}
		seen[a.Metadata.Version] = true
		versions = append(versions, a.Metadata.Version)
	}
	sort.Strings(versions)

	return fmt.Errorf(
		"application %s has no version %s. Available versions: %s",
		name, version, strings.Join(versions, ", "),
	)
}

// Picks a compute product capable of running the given application.
// Only products in categories the active project has allocations for are considered.
// productName may be given as "name" or "provider/name"; when empty the first
// supported product is used.
func findProductForApp(app *orcapi.Application, productName string) (apm.ProductReference, error) {
	wantProvider, wantName := "", ""
	if productName != "" {
		p, n, found := strings.Cut(productName, "/")
		if found && (p == "" || n == "") {
			return apm.ProductReference{}, fmt.Errorf("invalid product %q, expected <name> or <provider>/<name>", productName)
		}
		wantProvider, wantName = p, n
	}

	support, httpErr := orcapi.JobsRetrieveProducts.Invoke(util.Empty{})
	if httpErr != nil {
		return apm.ProductReference{}, fmt.Errorf("failed to retrieve products: %s", httpErr.Why)
	}

	// Categories the active project has allocations for.
	wallets, httpErr := apm.WalletsBrowse.Invoke(apm.WalletsBrowseRequest{})
	if httpErr != nil {
		return apm.ProductReference{}, fmt.Errorf("failed to retrieve wallets: %s", httpErr.Why)
	}
	paidCategories := make(map[string]bool)
	for _, wallet := range wallets.Items {
		if wallet.HasAllocations() {
			paidCategories[fmt.Sprintf("%s/%s", wallet.PaysFor.Provider, wallet.PaysFor.Name)] = true
		}
	}

	backend := app.Invocation.Tool.Tool.Value.Description.Backend

	var fallback apm.ProductReference
	found := false
	for _, products := range support.ProductsByProvider {
		for _, resolved := range products {
			if !productSupportsBackend(resolved.Support, backend) {
				continue
			}
			if !paidCategories[fmt.Sprintf("%s/%s", resolved.Product.Category.Provider, resolved.Product.Category.Name)] {
				continue
			}
			if wantName != "" {
				if resolved.Product.Name != wantName {
					continue
				}
				if wantProvider != "" && resolved.Product.Category.Provider != wantProvider {
					continue
				}
			}
			ref := resolved.Product.ToReference()
			if wantName != "" {
				return ref, nil
			}
			if !found {
				fallback = ref
				found = true
			}
		}
	}

	if wantName != "" {
		return apm.ProductReference{}, fmt.Errorf("product %s is not available for application %s", productName, app.Metadata.Name)
	}
	if !found {
		return apm.ProductReference{}, fmt.Errorf("no products available to run application %s", app.Metadata.Name)
	}
	return fallback, nil
}

func productSupportsBackend(support orcapi.JobSupport, backend orcapi.ToolBackend) bool {
	switch backend {
	case orcapi.ToolBackendDocker:
		return support.Docker.Enabled
	case orcapi.ToolBackendVirtualMachine:
		return support.VirtualMachine.Enabled
	case orcapi.ToolBackendNative:
		return support.Native.Enabled
	default:
		return false
	}
}

// Looks up a public link (ingress) by domain or ID. The query is matched
// against the domain by the server (case-insensitive substring match).
func findPublicLink(query string) (*orcapi.Ingress, error) {
	result, httpErr := orcapi.IngressesSearch.Invoke(orcapi.IngressesSearchRequest{
		Query: query,
	})
	if httpErr != nil {
		return nil, fmt.Errorf("failed to search for public links: %s", httpErr.Why)
	}

	// Prefer an exact (case-insensitive) domain match, fall back to the
	// first substring match.
	for i := range result.Items {
		if strings.EqualFold(result.Items[i].Specification.Domain, query) {
			return &result.Items[i], nil
		}
	}
	if len(result.Items) > 0 {
		return &result.Items[0], nil
	}
	return nil, fmt.Errorf("no public link found matching %q", query)
}

// Checks that a public link can be attached to a new job: it must be READY,
// not bound to another job, and belong to the same provider as the job's
// machine type.
func validatePublicLinkForJob(link *orcapi.Ingress, productProvider string) error {
	if link.Status.State != orcapi.IngressStateReady {
		return fmt.Errorf("public link %s is not ready (state: %s)", link.Specification.Domain, link.Status.State)
	}
	if len(link.Status.BoundTo) > 0 {
		return fmt.Errorf("public link %s is already in use by job %s", link.Specification.Domain, strings.Join(link.Status.BoundTo, ", "))
	}
	linkProvider := link.Specification.Product.Provider
	if linkProvider != "" && productProvider != "" && linkProvider != productProvider {
		return fmt.Errorf(
			"public link %s belongs to provider %s and cannot be used with machines from provider %s",
			link.Specification.Domain, linkProvider, productProvider,
		)
	}
	return nil
}

func buildParameters(app *orcapi.Application, userParams map[string]string) (map[string]orcapi.AppParameterValue, error) {
	declared := make(map[string]orcapi.ApplicationParameter)
	for _, p := range app.Invocation.Parameters {
		declared[p.Name] = p
	}

	missing := make([]string, 0)
	for _, p := range app.Invocation.Parameters {
		if !p.Optional {
			if _, supplied := userParams[p.Name]; !supplied {
				missing = append(missing, p.Name)
			}
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return nil, fmt.Errorf("missing required parameter(s) for application %s: %s", app.Metadata.Name, strings.Join(missing, ", "))
	}

	result := make(map[string]orcapi.AppParameterValue, len(userParams))
	for key, rawValue := range userParams {
		param, ok := declared[key]
		if !ok {
			return nil, fmt.Errorf("unknown parameter %q for application %s", key, app.Metadata.Name)
		}

		value, err := parseParameterValue(param, rawValue)
		if err != nil {
			return nil, err
		}
		result[key] = value
	}
	return result, nil
}

func parseParameterValue(param orcapi.ApplicationParameter, rawValue string) (orcapi.AppParameterValue, error) {
	switch param.Type {
	case orcapi.ApplicationParameterTypeInteger:
		n, err := strconv.ParseInt(rawValue, 10, 64)
		if err != nil {
			return orcapi.AppParameterValue{}, fmt.Errorf("parameter %q expects an integer, got %q", param.Name, rawValue)
		}
		return orcapi.AppParameterValueInteger(n), nil
	case orcapi.ApplicationParameterTypeFloatingPoint:
		f, err := strconv.ParseFloat(rawValue, 64)
		if err != nil {
			return orcapi.AppParameterValue{}, fmt.Errorf("parameter %q expects a floating point number, got %q", param.Name, rawValue)
		}
		return orcapi.AppParameterValueFloatingPoint(f), nil
	case orcapi.ApplicationParameterTypeBoolean:
		b, err := strconv.ParseBool(rawValue)
		if err != nil {
			return orcapi.AppParameterValue{}, fmt.Errorf("parameter %q expects a boolean, got %q", param.Name, rawValue)
		}
		return orcapi.AppParameterValueBoolean(b), nil
	case orcapi.ApplicationParameterTypeText, orcapi.ApplicationParameterTypeTextArea:
		return orcapi.AppParameterValueText(rawValue), nil
	case orcapi.ApplicationParameterTypeEnumeration:
		for _, opt := range param.Options {
			if opt.Value == rawValue {
				return orcapi.AppParameterValueText(rawValue), nil
			}
		}
		return orcapi.AppParameterValue{}, fmt.Errorf("parameter %q does not allow value %q", param.Name, rawValue)
	default:
		return orcapi.AppParameterValue{}, fmt.Errorf("parameter %q of type %s is not supported by the CLI", param.Name, param.Type)
	}
}

func createApp(job *JobCreateCommand, app *orcapi.Application, extraResources ...orcapi.AppParameterValue) error {
	product, err := findProductForApp(app, job.Machine)
	if err != nil {
		return err
	}

	parameters, err := buildParameters(app, job.Parameters)
	if err != nil {
		return err
	}

	spec := orcapi.JobSpecification{
		ResourceSpecification: orcapi.ResourceSpecification{
			Product: product,
		},
		Application: orcapi.NameAndVersion{
			Name:    app.Metadata.Name,
			Version: app.Metadata.Version,
		},
		Name:       job.Name,
		Replicas:   1,
		Parameters: parameters,
		SshEnabled: job.SSH,
		Resources:  append([]orcapi.AppParameterValue{}, extraResources...),
	}

	if job.Duration != "" {
		duration, err := shared.DurationStrToSimpleDuration(job.Duration)
		if err != nil {
			return err
		}
		spec.TimeAllocation = util.OptValue(*duration)
	} else {
		spec.TimeAllocation = util.OptValue(orcapi.SimpleDuration{Hours: 1})
	}
	if job.Folder != "" {
		file := orcapi.AppParameterValue{
			Type: orcapi.AppParameterValueTypeFile,
			Path: job.Folder,
		}
		spec.Resources = append(spec.Resources, file)
	}
	if job.PublicLink != "" {
		link, err := findPublicLink(job.PublicLink)
		if err != nil {
			return err
		}
		if err := validatePublicLinkForJob(link, spec.Product.Provider); err != nil {
			return err
		}
		spec.Resources = append(spec.Resources, orcapi.AppParameterValue{
			Type: orcapi.AppParameterValueTypeIngress,
			Id:   link.Id,
		})
	}

	response, httpErr := orcapi.JobsCreate.Invoke(fnd.BulkRequestOf(spec))
	if httpErr != nil {
		return fmt.Errorf("failed to create job: %s", httpErr.Why)
	}

	for _, created := range response.Responses {
		fmt.Printf("Job created: %s\n", created.Id)
	}
	job.Id = response.Responses[0].Id

	return nil
}

func (c *JobCreateCommand) Execute() error {
	if c.File != "" && c.Template {
		return fmt.Errorf("--file cannot be combined with --template")
	}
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
		c.App = spec.App
		c.Machine = spec.Machine
		c.Name = spec.Name
		c.Duration = spec.Duration
		c.SSH = spec.SSH
		c.Folder = spec.Folder
		c.PublicLink = spec.PublicLink
		c.Parameters = spec.Parameters
	} else if c.App == "" {
		return fmt.Errorf("this command requires an application, use --app <name> or --file <file>")
	}

	cfg := shared.InitializeUCloudClient()

	// Jobs are created in the context of a project (defaults to the
	// personal project if none is active).
	_, err := shared.SetOrUseDefaultProject(cfg, c.Project)
	if err != nil {
		return err
	}

	foundApp, appErr := findApp(c.App)
	if appErr != nil {
		return appErr
	}

	if err := createApp(c, foundApp); err != nil {
		return err
	}
	if c.Wait {
		return waitForJobStart(c.Id)
	}
	return nil
}

const (
	jobWaitTimeout      = 30 * time.Minute
	jobWaitPollInterval = 2 * time.Second
)

func waitForJobStart(jobId string) error {
	progress := termio.NewProgressList(os.Stdout, fmt.Sprintf("Waiting for job %s", jobId))
	progress.SetItem(termio.ProgressItem{
		Key:    "job",
		Label:  "Job",
		Status: "Waiting for the job to start",
		State:  termio.ProgressRunning,
	})
	progress.Start()
	defer progress.Stop()

	deadline := time.Now().Add(jobWaitTimeout)
	for {
		job, httpErr := orcapi.JobsRetrieve.Invoke(orcapi.JobsRetrieveRequest{Id: jobId})
		if httpErr != nil {
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: "Failed to retrieve job status",
				State:  termio.ProgressFailure,
			})
			return fmt.Errorf("failed to wait for job %s: %s", jobId, httpErr.Why)
		}

		switch job.Status.State {
		case orcapi.JobStateRunning:
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: "Job is running",
				State:  termio.ProgressSuccess,
			})
			return nil
		case orcapi.JobStateSuccess:
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: "Job completed",
				State:  termio.ProgressSuccess,
			})
			return nil
		case orcapi.JobStateFailure, orcapi.JobStateExpired:
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: fmt.Sprintf("Job ended with state %s", job.Status.State),
				State:  termio.ProgressFailure,
			})
			return fmt.Errorf("job %s ended with state %s before it started running", jobId, job.Status.State)
		case orcapi.JobStateSuspended:
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: "Job is suspended",
				State:  termio.ProgressWarning,
			})
			return fmt.Errorf("job %s was suspended before it started running", jobId)
		}

		status := "Waiting for the job to start"
		if job.Status.State != "" {
			status = fmt.Sprintf("Waiting for the job to start (%s)", job.Status.State)
		}
		progress.SetItem(termio.ProgressItem{
			Key:    "job",
			Label:  "Job",
			Status: status,
			State:  termio.ProgressRunning,
		})

		if time.Until(deadline) <= 0 {
			progress.SetItem(termio.ProgressItem{
				Key:    "job",
				Label:  "Job",
				Status: "Timed out waiting for the job to start",
				State:  termio.ProgressFailure,
			})
			return fmt.Errorf("job %s did not start within %s (last state: %s)", jobId, jobWaitTimeout, job.Status.State)
		}
		time.Sleep(jobWaitPollInterval)
	}
}

func (c JobTerminateCommand) Execute() error {
	shared.InitializeUCloudClient()

	if c.JobID == "" {
		return fmt.Errorf("this command requires a job id, use: ucloud job terminate <job-id>")
	}

	_, httpErr := orcapi.JobsTerminate.Invoke(fnd.BulkRequestOf(fnd.FindByStringId{
		Id: c.JobID,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to terminate job: %s", httpErr.Why)
	}

	fmt.Printf("Job terminated: %s\n", c.JobID)
	return nil
}

func (c JobResumeCommand) Execute() error {
	shared.InitializeUCloudClient()

	if c.JobID == "" {
		return fmt.Errorf("this command requires a job id, use: ucloud job resume <job-id>")
	}

	_, httpErr := orcapi.JobsUnsuspend.Invoke(fnd.BulkRequestOf(fnd.FindByStringId{
		Id: c.JobID,
	}))
	if httpErr != nil {
		return fmt.Errorf("failed to resume job: %s", httpErr.Why)
	}

	fmt.Printf("Job resumed: %s\n", c.JobID)
	return nil
}

func (c JobAttachCommand) Execute() error {
	return fmt.Errorf("job attach not implemented")
}

func (c JobDetachCommand) Execute() error {
	return fmt.Errorf("job detach not implemented")
}

func (c JobOpenCommand) Execute() error {
	if c.Creator {
		return shared.OpenCreatorInterface(c.JobID, c.Version)
	}
	return shared.JobOpenInterface(c.JobID)
}

func (c JobShellCommand) Execute() error {
	return shared.JobShell(c.JobID, c.Rank, c.Browser, c.Project)
}

func (c JobLogsCommand) Execute() error {
	shared.InitializeUCloudClient()
	return shared.JobLogs(c.JobID, c.Project, c.Provider, c.Follow)
}

func (c JobMachineTypeCommand) Execute() error {
	return ListProducts(ComputeProductsCommand{
		Provider: c.Provider,
		Project:  c.Project,
	}, MachineTypeSupportJob)
}
