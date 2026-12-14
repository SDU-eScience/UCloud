package shared

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"time"

	cfg "ucloud.dk/pkg/config"
	"ucloud.dk/shared/pkg/log"
	"ucloud.dk/shared/pkg/util"
)

var ProviderHostname = ""
var ExecutableUcloudSha256 = ""

func InitExecutables() {
	// Small utility function to put ucmetrics, ucviz and similar into a shared directory which can be mounted by jobs
	// to gain access to these applications.
	conf := ServiceConfig
	dirPath := filepath.Join(conf.FileSystem.MountPoint, ExecutablesDir)
	err := os.MkdirAll(dirPath, 0755)
	if err != nil {
		log.Fatal("Failed to create UCloud exe dir: %s", err)
	}

	ExecutableUcloudSha256 = exeCopy("ucloud", dirPath, true)
	exeCopy("ucmetrics", dirPath, true)
	exeCopy("ucviz", dirPath, true)
	exeCopy("vmagent", dirPath, true)
	exeCopy("ucloud-job-introspection", dirPath, true)
	exeCopy("ucx-demo", dirPath, false)
	exeCopy("ucx-syncthing", dirPath, true)
	exeCopy("ucloud-inference-tools", dirPath, true)

	providerHostnamePath := filepath.Join(dirPath, "provider-hostname.txt")
	if util.DevelopmentModeEnabled() {
		// NOTE(Dan): The development setup has various issues with connecting the K8s DNS to the Docker Compose DNS.
		// As a result, it is much simpler to just point the VMs directly at the IP address of the integration module.
		ips := func() []net.IP {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()

			ips, err := net.DefaultResolver.LookupIP(ctx, "ip", cfg.Provider.Hosts.Self.Address)
			if err != nil {
				return nil
			}
			return ips
		}()

		if len(ips) > 0 {
			ProviderHostname = ips[0].String()
		}
	} else {
		if ProviderHostname = os.Getenv("UCLOUD_IM_SERVICE_NAME"); ProviderHostname == "" {
			log.Fatal("UCLOUD_IM_SERVICE_NAME must be set for production providers!")
		}
	}

	_ = os.WriteFile(providerHostnamePath, []byte(ProviderHostname), 0644)
}

func exeCopy(name string, targetDir string, mandatory bool) string {
	sourceFd, err := os.OpenFile(fmt.Sprintf("/usr/bin/%s", name), os.O_RDONLY, 0)
	if err != nil {
		if !mandatory {
			return ""
		}
		log.Fatal("Failed to open file at /usr/bin/%s: %s", name, err)
	}

	defer util.SilentClose(sourceFd)

	tempFile := filepath.Join(targetDir, util.SecureToken())
	targetFd, err := os.OpenFile(tempFile, os.O_WRONLY|os.O_TRUNC|os.O_CREATE, 0755)
	if err != nil {
		log.Fatal("Failed to open file at %s: %s", tempFile, err)
	}

	hasher := sha256.New()
	_, err = io.Copy(io.MultiWriter(targetFd, hasher), sourceFd)
	util.SilentClose(targetFd)
	if err != nil {
		log.Fatal("Failed to copy file at %s: %s", tempFile, err)
	}

	err = os.Rename(tempFile, filepath.Join(targetDir, name))
	if err != nil {
		log.Fatal("Failed to replace file at %s: %s", tempFile, err)
	}

	return hex.EncodeToString(hasher.Sum(nil))
}

const ExecutablesDir = "ucloud-exe"
const ExecutablesMountPath = "/opt/ucloud-exe"
