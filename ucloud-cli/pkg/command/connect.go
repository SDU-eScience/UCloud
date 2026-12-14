package command

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"

	"ucloud.dk/shared/pkg/util"
	"ucloud.dk/ucloud_cli/pkg/shared"
	"ucloud.dk/ucloud_cli/pkg/web/connect"
)

const (
	Port          = ":59421"
	UCloudCliPath = "/app/login/external?service=ucloud-cli"
)

type ConnectCommand struct {
	Token  string `flag:"token" usage:"Token"`
	Server string `flag:"server" usage:"Server"`
}

var ConnectCommands = map[string]CommandFunc{
	"connect": func() Command { return &ConnectCommand{} },
}

func (c *ConnectCommand) Execute() error {
	return performConnection()
}

func successPage() (string, error) {
	content, err := connect.ConnectSuccessHTML()
	if err != nil {
		return "", err
	}

	return string(content), nil
}
func cliAuth(w http.ResponseWriter, r *http.Request) error {
	token := r.URL.Query().Get("token")
	username := r.URL.Query().Get("username")
	if token == "" {
		return fmt.Errorf("no token received")
	}

	if err := saveConfig(token, username); err != nil {
		return err
	}

	http.Redirect(w, r, "/connected", http.StatusSeeOther)
	return nil
}
func shutdownServer(server *http.Server) {
	if server == nil {
		return
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	_ = server.Shutdown(shutdownCtx)
}

func startAuthServer(authServerCtx context.Context, ready chan<- struct{}, authDone chan<- error) error {
	mux := http.NewServeMux()

	var server *http.Server

	assetsHandler := connect.ConnectAssetsHandler()

	mux.Handle("/assets/", http.StripPrefix("/assets/", assetsHandler))
	mux.HandleFunc("/connected", func(w http.ResponseWriter, r *http.Request) {
		page, err := successPage()
		if err != nil {
			http.Error(w, "Failed to load the connection confirmation page.", http.StatusInternalServerError)
			return
		}

		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, page)
	})
	mux.HandleFunc("/auth-error", func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "Authorization could not be completed. Return to the CLI for details.", http.StatusInternalServerError)
	})
	mux.HandleFunc("/auth", func(w http.ResponseWriter, r *http.Request) {
		err := cliAuth(w, r)
		if err != nil {
			http.Redirect(w, r, "/auth-error", http.StatusSeeOther)
		}

		go func() {
			// Keep the local server alive briefly so the browser can fetch assets.
			time.Sleep(2 * time.Second)

			select {
			case authDone <- err:
			default:
			}
			shutdownServer(server)

		}()
	})

	ln, err := net.Listen("tcp4", "127.0.0.1"+Port)
	if err != nil {
		return fmt.Errorf("start auth server: %w", err)
	}
	defer ln.Close()

	server = &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	// Shut down the server when the context is canceled.
	go func() {
		<-authServerCtx.Done()
		shutdownServer(server)
	}()

	ready <- util.Empty{}

	err = server.Serve(ln)
	if err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("serve auth requests: %w", err)
	}

	return nil
}

func saveConfig(token string, username string) error {
	cfg, err := shared.ReadConfig()
	if err != nil {
		return err
	}
	env := cfg.Environments[cfg.DefaultEnvironment]
	env.TokenRef = token
	cfg.Environments[cfg.DefaultEnvironment] = env
	cfg.Username = username

	_, saveErr := shared.SaveConfig(cfg)
	return saveErr
}

func performConnection() error {
	if !shared.HasDefaultEnv() {
		return fmt.Errorf("No default environment set, please select an environment with: ucloud env use <env-name> or ucloud env add <env-name> --url <url>")
	}
	if !shared.GetDefaultEnvURL() {
		return fmt.Errorf("URL isn't set for your default environment, do: ucloud env add <env-name> --url <url> or chose an existing environment with: ucloud env use <env-name>")
	}
	ready := make(chan struct{})
	authDone := make(chan error, 1)
	serverErr := make(chan error, 1)

	authServerCtx, cancelServer := context.WithCancel(context.Background())
	defer cancelServer()

	cfg, err := shared.ReadConfig()
	if err != nil {
		return err

	}
	currentEnv := cfg.Environments[cfg.DefaultEnvironment]
	baseURL := currentEnv.URL

	go func() {
		if err := startAuthServer(authServerCtx, ready, authDone); err != nil {
			serverErr <- err
		}
	}()

	select {
	case <-ready:
	case err := <-serverErr:
		return err
	case <-time.After(5 * time.Second):
		return fmt.Errorf("auth server did not become ready in time")
	}

	connectionURL := baseURL + UCloudCliPath
	if err := shared.OpenBrowser(connectionURL); err != nil {
		return err
	}
	fmt.Println("Waiting for authorization in your browser...")

	select {
	case err := <-authDone:
		if err != nil {
			return err
		}
		cfg, err := shared.ReadConfig()
		if err != nil {
			return err
		}
		fmt.Println("✓ Authorized")
		fmt.Printf("✓ Connected as %s\n", cfg.Username)
		fmt.Printf("✓ Configuration saved: %s\n", shared.GetConfigPath())
		return nil
	case err := <-serverErr:
		return err
	case <-time.After(5 * time.Minute):
		return fmt.Errorf("timed out waiting for authentication")
	}
}
