package command

func CommandTree() map[string]*CommandNode {
	k8s := k8sCommandTree()
	jobs := jobCommandTree()
	vms := vmCommandTree()
	return map[string]*CommandNode{
		"workspace":       commandRoute("workspace", WorkspaceCommands),
		"ws":              commandRoute("workspace", WorkspaceCommands),
		"environment":     commandRoute("environment", EnvironmentCommands),
		"env":             commandRoute("environment", EnvironmentCommands), // alias
		"ssh-key":         commandRoute("ssh-key", SSHKeyCommands),
		"job":             jobs,
		"k8s":             k8s,
		"k8s-clusters":    k8s,
		"vm":              vms,
		"connect":         commandRoute("connect", ConnectCommands),
		"shell":           commandRoute("shell", ShellCommands),
		"public-ip":       commandRoute("public-ip", PublicIPCommands),
		"public-link":     commandRoute("public-link", PublicLinkCommands),
		"private-network": commandRoute("private-network", PrivateNetworkCommands),
		"folder":          commandRoute("folder", FolderCommands),
		"completion":      commandRoute("completion", CompletionCommands),
		"update":          commandRoute("update", UpdateCommands),
		"version":         commandRoute("version", VersionCommands),
		"-v":              commandRoute("version", VersionCommands),
		"progress-test":   commandRoute("progress-test", ProgressTestCommands),
		"help":            commandRoute("help", HelpCommands),
	}
}

func commandRoute(name string, commands map[string]CommandFunc) *CommandNode {
	node := commandGroup(map[string]*CommandNode{})
	if factory, ok := commands[name]; ok {
		node.Factory = factory
	}
	for subName, factory := range commands {
		if subName == name {
			continue
		}
		node.Children[subName] = commandLeaf(factory)
	}
	return node
}
