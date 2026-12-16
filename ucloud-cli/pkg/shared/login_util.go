package shared

import (
	"fmt"

	fndapi "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/util"
)

func LoginDirectlyIntoDev() {
	cfg := InitializeUCloudClient()
	login, httpErr := fndapi.AuthPasswordLoginServer.Invoke(fndapi.PasswordLoginRequest{
		Username: "user",
		Password: "mypassword",
		Service:  "ucloud-cli",
	})
	if httpErr.AsError() != nil {
		panic(httpErr.Why)
	}
	env := cfg.Environments[cfg.DefaultEnvironment]
	env.TokenRef = login.RefreshToken
	cfg.Username = login.Username
	cfg.Environments[cfg.DefaultEnvironment] = env
	_, err := SaveConfig(cfg)
	if err != nil {
		panic(err)
	}
}

func HandleHttpErrCtx(context string, httpErr *util.HttpError) error {
	if httpErr == nil {
		return nil
	}
	if httpErr.StatusCode == 403 {
		return fmt.Errorf("Your session may have expired. Try re-connecting with: ucloud connect")
	}
	if httpErr.StatusCode == 502 {
		return fmt.Errorf("Please ensure you have a selected an environment: ucloud env use <name>")
	}
	return fmt.Errorf("%s: %s", context, httpErr.Why)
}
