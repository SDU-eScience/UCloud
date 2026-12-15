# UCloud CLI

Command line client for UCloud. Run `ucloud help` at any time.

## Install

```sh
curl -fsSL 'https://cloud.sdu.dk/cli/install.sh' | bash
```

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
| `vm` | Virtual machines: `create`, `list`, `get`, `start`, `stop`, `shell`, `attach`, `detach`, `machine-type`, `remove`, `app` |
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
ucloud job create --application 'ubuntu:22'    # start a job
ucloud job shell <id>                          # shell into a job
ucloud vm list --output json                   # VMs as JSON
ucloud k8s kubeconfig my-cluster               # fetch kubeconfig
```
