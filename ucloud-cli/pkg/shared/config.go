package shared

import (
	"net/http"
	"os"
	"path/filepath"
	"time"

	"gopkg.in/yaml.v3"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/termio"
	"ucloud.dk/shared/pkg/util"
)

type Config struct {
	Username           string                 `yaml:"username"`
	CurrentWorkspace   util.Option[string]    `yaml:"currentWorkspace"`
	DefaultEnvironment string                 `yaml:"defaultEnvironment"`
	Environments       map[string]Environment `yaml:"environments"`
	Defaults           Defaults               `yaml:"defaults"`
}

var TestMode = false

type Environment struct {
	URL      string `yaml:"url"`
	TokenRef string `yaml:"tokenRef,omitempty"`
}

type Workspace struct {
	Id   string `yaml:"Id"`
	Name string `yaml:"name"`
}

type Defaults struct {
	Output       string `yaml:"output"`
	ItemsPerPage int    `yaml:"itemsPerPage"`
}

func GetUCloudDir() string {
	if TestMode {
		return testUCloudDir()
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "ucloud")
}

func testUCloudDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", "test_ucloud")
}

func GetConfigPath() string {
	return filepath.Join(GetUCloudDir(), "config.yaml")
}

func ReadConfig() (*Config, error) {

	// Ensuring the config directory exists.
	if err := os.MkdirAll(GetUCloudDir(), 0700); err != nil {
		return nil, err
	}
	var cfg Config
	cfg.Defaults = Defaults{
		Output:       "table",
		ItemsPerPage: 100,
	}

	data, err := os.ReadFile(GetConfigPath())
	if err != nil {
		if !os.IsNotExist(err) {
			return nil, err
		}
		// Config doesn't exist yet, create an empty one.
		data = []byte{}
	}
	// Empty config is valid.
	if len(data) > 0 {
		if err := yaml.Unmarshal(data, &cfg); err != nil {
			return nil, err
		}
	}
	if cfg.Environments == nil {
		cfg.Environments = map[string]Environment{
			"ucloud": {URL: "https://cloud.sdu.dk"},
		}
		if cfg.DefaultEnvironment == "" {
			cfg.DefaultEnvironment = "ucloud"
		}
	}
	return &cfg, nil
}

func writeFileAtomically(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}

	// Write to a temporary file first, then atomically replace the target file.
	tmpFile, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()

	defer func() {
		_ = os.Remove(tmpPath)
	}()

	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return err
	}

	if err := tmpFile.Chmod(perm); err != nil {
		_ = tmpFile.Close()
		return err
	}

	if err := tmpFile.Close(); err != nil {
		return err
	}

	return os.Rename(tmpPath, path)
}

func SaveConfig(cfg *Config) (*Config, error) {
	data, err := yaml.Marshal(&cfg)
	if err != nil {
		return nil, err
	}
	return cfg, writeFileAtomically(GetConfigPath(), data, 0600)
}
func selectChange(first string, second string) string {
	if first != second && second != "" {
		return second
	}
	return first
}

func UpdateConfig(config *Config) (*Config, error) {
	cfg, err := ReadConfig()
	if err != nil {
		return nil, err
	}
	cfg.Username = selectChange(cfg.Username, config.Username)
	if cfg.CurrentWorkspace != config.CurrentWorkspace {
		cfg.CurrentWorkspace = config.CurrentWorkspace
	}
	cfg.DefaultEnvironment = selectChange(cfg.DefaultEnvironment, config.DefaultEnvironment)
	if config.Environments != nil {
		for name, env := range config.Environments {
			merged, ok := cfg.Environments[name]
			if !ok {
				cfg.Environments[name] = env
				continue
			}
			merged.URL = selectChange(merged.URL, env.URL)
			merged.TokenRef = selectChange(merged.TokenRef, env.TokenRef)
			cfg.Environments[name] = merged
		}
	}
	return SaveConfig(cfg)
}

func HasDefaultEnv() bool {
	cfg, err := ReadConfig()
	if err != nil {
		return false
	}
	return cfg.DefaultEnvironment != ""
}

func GetDefaultEnvURL() bool {
	cfg, err := ReadConfig()
	if err != nil {
		return false
	}
	return cfg.Environments[cfg.DefaultEnvironment].URL != ""
}

func (cfg *Config) initUCloudClient() {
	env := cfg.Environments[cfg.DefaultEnvironment]
	rpc.DefaultClient = &rpc.Client{
		RefreshToken: env.TokenRef,
		BasePath:     env.URL,
		Client: &http.Client{
			Timeout: 10 * time.Second,
		},
	}
}

func (cfg *Config) InitUCloudClient() {
	cfg.initUCloudClient()
}

func InitializeUCloudClient() *Config {
	cfg, err := ReadConfig()
	if err != nil {
		panic(err)
	}
	if cfg.DefaultEnvironment == "" {
		panic("No default environment set, please select a environment with: ucloud env use <env-name>")
	}
	cfg.InitUCloudClient()
	return cfg
}

func GetActiveWorkspace(cfg *Config) string {
	if cfg.CurrentWorkspace.Present {
		return cfg.CurrentWorkspace.Value
	}
	return PersonalWorkspaceName
}

func PrintConfig(cfg *Config) {
	t := termio.Table{}
	t.AppendHeader("Username")
	t.AppendHeader("CurrentWorkspace")
	t.AppendHeader("DefaultEnvironment")
	t.Cell("%v", cfg.Username)
	t.Cell("%v", cfg.CurrentWorkspace.GetOrDefault(""))
	t.Cell("%v", cfg.DefaultEnvironment)
	t.Print()
}

func PrintCurrentEnvironment(cfg *Config) {
	t := termio.Table{}
	t.AppendHeader("Current Environment")
	if cfg.DefaultEnvironment == "" {
		t.Cell("No default environment set, please select a environment with: ucloud env use <env-name>")
	} else {
		t.Cell("%v", cfg.DefaultEnvironment)
	}
	t.Print()
}

func PrintEnvironments(cfg *Config) {
	PrintCurrentEnvironment(cfg)
	t := termio.Table{}
	t.AppendHeader("Name")
	t.AppendHeader("URL")
	t.AppendHeader("Connected")
	for name, env := range cfg.Environments {
		t.Cell("%v", name)
		t.Cell("%v", env.URL)
		if env.TokenRef == "" {
			t.Cell("No")
		} else {
			t.Cell("Yes")

		}
	}
	t.Print()
}
