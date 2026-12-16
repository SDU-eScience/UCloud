# UCloud CLI

Command line client for UCloud. Run `ucloud help` at any time.

## Usage

```sh
ucloud <command> [subcommand] [flags]
```

Most commands take a name or ID as positional argument, plus `--project`, `--output json`, and command-specific flags.

## Commands

| Command | What it does |
|---|---|
| `project` | List (`list`), switch (`use`), get, rename projects |
| `environment` | Manage UCloud environments (`use`, `list`, `add`, `remove`) |
| `ssh-key` | Manage SSH keys (`list`, `add`, `get`, `remove`) |
| `job` | Jobs: `create`, `list`, `get`, `logs`, `shell`, `open`, `extend`, `terminate`, `resume`, `rename`, `attach`, `detach`, `machine-type`, `search`, `app` |
| `vm` | Virtual machines: `create`, `list`, `get`, `start`, `stop`, `shell`, `attach`, `detach`, `machine-type`, `remove`, `image` |
| `k8s` | Kubernetes clusters: `create`, `list`, `status`, `kubeconfig`, `scale`, `pool`, `releases`, `remove`, `recovery`, `maintenance` |
| `connect` | Log in to UCloud |
| `shell` | Start an interactive shell |
| `public-ip` | Public IPs: `create`, `list`, `get`, `remove`, `firewall` |
| `public-link` | Public links: `create`, `list`, `get`, `remove` |
| `private-network` | Private networks: `create`, `list`, `get`, `remove`, `members` |
| `completion` | Generate shell completion |
| `update` | Update the CLI (`ucloud update --check` to check only) |
| `version` | Print version |

`env`, `ls`, `rm` are aliases for `environment`, `list`, `remove`.

## Examples

```sh
ucloud connect                                # log in
ucloud project use my-project                   # work in a project
ucloud job list                                # list your jobs
ucloud job create --app 'ubuntu:22'            # start a job
ucloud job shell <id>                          # shell into a job
ucloud vm list                                 # list your vms
ucloud k8s kubeconfig my-cluster               # fetch kubeconfig
```

## Shells

The CLI offers interactive shells connected to UCloud:

```sh
ucloud shell <path>    # open a shell in a folder (starts a job with a terminal)
ucloud job shell <id>   # open a shell in a running job
ucloud vm shell <id>   # open a shell in a running virtual machine
```

To exit a shell, type `exit` or press `Ctrl+D` — just like a regular
terminal session.

## Templates: save and reuse creation parameters

Instead of passing every parameter on the command line, you can generate a YAML
template with all creation parameters, edit it, and later create jobs or VMs
from it. This is convenient for repeated or complex setups.

1. Generate a template instead of creating right away with `--template`. By
   default it is written to `job-template.yaml` (jobs) or `vm-template.yaml`
   (VMs); use `--save <path>` to choose another location, `--stdout` to print
   it instead of writing a file, and `--force` to overwrite an existing file.

   ```sh
   ucloud job create --app 'ubuntu:22' --template          # writes job-template.yaml
   ucloud job create --app 'ubuntu:22' --template --save my-job.yaml
   ucloud vm create --image 'ubuntu:22' --template          # writes vm-template.yaml
   ucloud vm create --image 'ubuntu:22' --template --stdout # print, don't write
   ```

   Any parameters you pass alongside `--template` (machine type, hours,
   parameters, networks, etc.) are captured in the template.

2. Edit the template file to tune values to your liking.

3. Create from the template later with `--file`:

   ```sh
   ucloud job create --file my-job.yaml          # create a job from the template
   ucloud vm create --file vm-template.yaml      # create a VM from the template
   ucloud job create --file -                    # read the template from stdin
   ```

When using `--file`, most other creation flags are not needed (and several are
not allowed); `--project`, `--output`, and similar non-creation flags still
work.
