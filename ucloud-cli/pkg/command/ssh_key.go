package command

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"ucloud.dk/shared/pkg/cli"
	fnd "ucloud.dk/shared/pkg/foundation"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/ucloud_cli/pkg/shared"
)

type SSHKeyListCommand struct{}

type SSHKeyAddCommand struct {
	Name string `positional:"name" usage:"SSH key name" required:"true"`
	Path string `positional:"public-key" usage:"Path to public key file" required:"true" completion:"file"`
	Id   string
}

type SSHKeyGetCommand struct {
	Id string `positional:"id" usage:"SSH key ID" required:"true"`
}

type SSHKeyRemoveCommand struct {
	Id string `positional:"id" usage:"SSH key ID" required:"true"`
}

var SSHKeyCommands = map[string]CommandFunc{
	"list":   func() Command { return &SSHKeyListCommand{} },
	"ls":     func() Command { return &SSHKeyListCommand{} },
	"add":    func() Command { return &SSHKeyAddCommand{} },
	"get":    func() Command { return &SSHKeyGetCommand{} },
	"remove": func() Command { return &SSHKeyRemoveCommand{} },
	"rm":     func() Command { return &SSHKeyRemoveCommand{} },
}

func browseSshKeys() ([]orcapi.SshKey, error) {
	shared.InitializeUCloudClient()
	found, httpErr := orcapi.SshBrowse.Invoke(orcapi.SshKeysBrowseRequest{})
	if httpErr.AsError() != nil {
		return nil, httpErr.AsError()
	}
	return found.Items, nil
}

func (c SSHKeyListCommand) Execute() error {
	shared.InitializeUCloudClient()
	sshKeys, err := browseSshKeys()
	if err != nil {
		return err
	}
	printSshkeys(sshKeys)
	return nil
}

func readSshKey(path string) (string, error) {
	if strings.HasPrefix(path, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("get home directory: %w", err)
		}
		path = filepath.Join(home, path[2:])
	}
	_, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("file %s does not exist", path)
	}
	key, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read file %s: %w", path, err)
	}
	if len(key) == 0 {
		return "", fmt.Errorf("file %s is empty", path)
	}
	return string(key), nil
}

func (c *SSHKeyAddCommand) Execute() error {
	key, err := readSshKey(c.Path)
	if err != nil {
		return err
	}
	shared.InitializeUCloudClient()
	result, httpErr := orcapi.SshCreate.Invoke(
		fnd.BulkRequest[orcapi.SshKeySpecification]{
			Items: []orcapi.SshKeySpecification{{Title: c.Name, Key: key}},
		})
	if httpErr.AsError() != nil {
		return fmt.Errorf("failed to add SSH key: %s", httpErr.Why)
	}
	if len(result.Responses) != 1 {
		return fmt.Errorf("failed to add SSH key: expected one ID, received %d", len(result.Responses))
	}
	c.Id = result.Responses[0].Id
	fmt.Printf("Successfully added SSH key %s\n", c.Id)
	return nil
}

func printSshkey(sshKey orcapi.SshKey) {
	printSshkeys([]orcapi.SshKey{sshKey})
}

func printSshkeys(sshKeys []orcapi.SshKey) {
	t := sshKeysTable(sshKeys)
	t.Print()
}

func sshKeysTable(sshKeys []orcapi.SshKey) termio.Table {
	t := termio.Table{}
	t.AppendHeader("Id")
	t.AppendHeader("Title")
	t.AppendHeader("Owner")
	t.AppendHeader("Fingerprint")
	t.AppendHeader("Key")
	t.AppendHeader("Created")
	t.SetRowSeparators(true)
	for _, sshKey := range sshKeys {
		t.Cell(sshKey.Id)
		t.Cell(sshKey.Specification.Title)
		t.Cell(sshKey.Owner)
		t.Cell(sshKey.Fingerprint)
		t.Cell(sshKey.Specification.Key)
		t.Cell("%v", cli.FormatTime(sshKey.CreatedAt))
	}
	return t
}

func retrieveSshKeyById(id string) (orcapi.SshKey, error) {
	sshKey, httpErr := orcapi.SshRetrieve.Invoke(fnd.FindByStringId{Id: id})
	if httpErr != nil {
		if httpErr.StatusCode == http.StatusNotFound {
			return orcapi.SshKey{}, fmt.Errorf("ssh key %s not found", id)
		}
		return orcapi.SshKey{}, httpErr.AsError()
	}
	return sshKey, nil
}

func (c SSHKeyGetCommand) Execute() error {
	shared.InitializeUCloudClient()
	found, err := retrieveSshKeyById(c.Id)
	if err != nil {
		return err
	}
	printSshkey(found)
	return nil
}

func (c SSHKeyRemoveCommand) Execute() error {
	shared.InitializeUCloudClient()
	found, err := retrieveSshKeyById(c.Id)
	if err != nil {
		return err
	}
	_, httpErr := orcapi.SshDelete.Invoke(fnd.BulkRequest[fnd.FindByStringId]{
		Items: []fnd.FindByStringId{{Id: found.Id}},
	})
	if err := httpErr.AsError(); err != nil {
		return fmt.Errorf("failed to remove SSH key %s: %w", c.Id, err)
	}
	fmt.Printf("Successfully removed SSH key %s\n", c.Id)
	return nil
}
