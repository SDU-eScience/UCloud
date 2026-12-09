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

func HandleHttpErr(httpErr *util.HttpError) error {
	if httpErr == nil {
		return nil
	}
	switch httpErr.StatusCode {
	case 403:
		return fmt.Errorf("Your session may have expired. Try re-connecting with: ucloud connect")
	}
	return httpErr.AsError()
}

func HandleHttpErrCtx(context string, httpErr *util.HttpError) error {
	if httpErr == nil {
		return nil
	}
	if httpErr.StatusCode == 403 {
		return HandleHttpErr(httpErr)
	}
	return fmt.Errorf("%s: %s", context, httpErr.Why)
}
