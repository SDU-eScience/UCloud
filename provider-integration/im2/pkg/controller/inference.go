package controller

import (
	"bytes"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	ws "github.com/gorilla/websocket"
	cfg "ucloud.dk/pkg/config"
	orcapi "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/rpc"
	"ucloud.dk/shared/pkg/util"
)

type inferencePlaygroundSession struct {
	Owner     orcapi.ResourceOwner
	ExpiresAt time.Time
}

var inferencePlaygroundSessions = struct {
	Mu       sync.RWMutex
	Sessions map[string]inferencePlaygroundSession
}{
	Sessions: map[string]inferencePlaygroundSession{},
}

var InferencePlaygroundImageRead func(owner orcapi.ResourceOwner, path string) ([]byte, *util.HttpError)
var InferencePlaygroundFileRead func(owner orcapi.ResourceOwner, path string) ([]byte, string, *util.HttpError)
var InferencePlaygroundVideoOpen func(owner orcapi.ResourceOwner, path string) (*os.File, string, *util.HttpError)
var InferencePlaygroundWsHandler func(conn *ws.Conn, lookupSession func(token string) (orcapi.ResourceOwner, bool))

type inferencePlaygroundImageLink struct {
	Owner     orcapi.ResourceOwner
	Path      string
	ExpiresAt time.Time
	Kind      string
}

type inferencePlaygroundImageLinkKey struct {
	Owner orcapi.ResourceOwner
	Path  string
	Kind  string
}

var inferencePlaygroundImageLinks = struct {
	sync.Mutex
	Links   map[string]inferencePlaygroundImageLink
	ByAsset map[inferencePlaygroundImageLinkKey]string
}{
	Links:   map[string]inferencePlaygroundImageLink{},
	ByAsset: map[inferencePlaygroundImageLinkKey]string{},
}

func InferencePlaygroundImageURL(owner orcapi.ResourceOwner, path string) string {
	return inferencePlaygroundAssetURL(owner, path, "images")
}

func InferencePlaygroundFileURL(owner orcapi.ResourceOwner, path string) string {
	return inferencePlaygroundAssetURL(owner, path, "files")
}

func InferencePlaygroundVideoURL(owner orcapi.ResourceOwner, path string) string {
	return inferencePlaygroundAssetURL(owner, path, "videos")
}

func inferencePlaygroundAssetURL(owner orcapi.ResourceOwner, path string, kind string) string {
	now := time.Now()
	ttl := 10 * time.Minute
	reuseMargin := time.Minute
	if kind == "videos" {
		ttl = time.Hour
		reuseMargin = 5 * time.Minute
	}
	assetKey := inferencePlaygroundImageLinkKey{Owner: owner, Path: path, Kind: kind}
	token := ""
	inferencePlaygroundImageLinks.Lock()
	if existingToken, ok := inferencePlaygroundImageLinks.ByAsset[assetKey]; ok {
		if link, exists := inferencePlaygroundImageLinks.Links[existingToken]; exists && link.ExpiresAt.Sub(now) > reuseMargin {
			token = existingToken
		} else {
			delete(inferencePlaygroundImageLinks.ByAsset, assetKey)
			if exists && now.After(link.ExpiresAt) {
				delete(inferencePlaygroundImageLinks.Links, existingToken)
			}
		}
	}
	if token == "" {
		token = util.SecureToken()
		inferencePlaygroundImageLinks.Links[token] = inferencePlaygroundImageLink{
			Owner: owner, Path: path, Kind: kind, ExpiresAt: now.Add(ttl),
		}
		inferencePlaygroundImageLinks.ByAsset[assetKey] = token
	}
	inferencePlaygroundImageLinks.Unlock()
	return fmt.Sprintf("%s/ucloud/%s/inference/playground/%s?token=%s",
		cfg.Provider.Hosts.SelfPublic.ToURL(), cfg.Provider.Id, kind, url.QueryEscape(token))
}

func inferencePlaygroundAssetLinkSweep() {
	now := time.Now()
	inferencePlaygroundImageLinks.Lock()
	for key, link := range inferencePlaygroundImageLinks.Links {
		if now.After(link.ExpiresAt) {
			delete(inferencePlaygroundImageLinks.Links, key)
			assetKey := inferencePlaygroundImageLinkKey{Owner: link.Owner, Path: link.Path, Kind: link.Kind}
			if inferencePlaygroundImageLinks.ByAsset[assetKey] == key {
				delete(inferencePlaygroundImageLinks.ByAsset, assetKey)
			}
		}
	}
	inferencePlaygroundImageLinks.Unlock()
}

func inferencePlaygroundServeImage(w http.ResponseWriter, r *http.Request) {
	inferencePlaygroundServeAsset(w, r, "images")
}

func inferencePlaygroundServeFile(w http.ResponseWriter, r *http.Request) {
	inferencePlaygroundServeAsset(w, r, "files")
}

func inferencePlaygroundServeVideo(w http.ResponseWriter, r *http.Request) {
	inferencePlaygroundServeAsset(w, r, "videos")
}

func inferencePlaygroundServeAsset(w http.ResponseWriter, r *http.Request, kind string) {
	w.Header().Set("Access-Control-Allow-Origin", cfg.Provider.Hosts.UCloudPublic.ToURL())
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Range")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
	w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "cross-origin")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var owner orcapi.ResourceOwner
	path := r.URL.Query().Get("path")
	if token := r.URL.Query().Get("token"); token != "" {
		inferencePlaygroundImageLinks.Lock()
		link, ok := inferencePlaygroundImageLinks.Links[token]
		inferencePlaygroundImageLinks.Unlock()
		if !ok || link.Kind != kind || time.Now().After(link.ExpiresAt) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		owner, path = link.Owner, link.Path
	} else {
		token, bearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		session, ok := inferencePlaygroundSessionLookup(token)
		if !bearer || !ok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		owner = session.Owner
	}
	if kind == "videos" {
		if InferencePlaygroundVideoOpen == nil {
			http.NotFound(w, r)
			return
		}
		file, contentType, err := InferencePlaygroundVideoOpen(owner, path)
		if err != nil {
			http.Error(w, err.Why, err.StatusCode)
			return
		}
		defer util.SilentClose(file)
		info, statErr := file.Stat()
		if statErr != nil || !info.Mode().IsRegular() {
			http.Error(w, "video not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", contentType)
		http.ServeContent(w, r, filepath.Base(path), info.ModTime(), file)
		return
	}
	if (kind == "images" && InferencePlaygroundImageRead == nil) || (kind == "files" && InferencePlaygroundFileRead == nil) {
		http.NotFound(w, r)
		return
	}
	var data []byte
	var contentType string
	var err *util.HttpError
	if kind == "images" {
		data, err = InferencePlaygroundImageRead(owner, path)
		contentType = http.DetectContentType(data)
	} else {
		data, contentType, err = InferencePlaygroundFileRead(owner, path)
		w.Header().Set("Content-Disposition", "attachment")
	}
	if err != nil {
		http.Error(w, err.Why, err.StatusCode)
		return
	}
	w.Header().Set("Content-Type", contentType)
	http.ServeContent(w, r, filepath.Base(path), time.Time{}, bytes.NewReader(data))
}

func initInference() {
	if RunsServerCode() {
		providerPath := fmt.Sprintf("/ucloud/%s/inference/playground", cfg.Provider.Id)
		Mux.HandleFunc(providerPath+"/images", inferencePlaygroundServeImage)
		Mux.HandleFunc(providerPath+"/files", inferencePlaygroundServeFile)
		Mux.HandleFunc(providerPath+"/videos", inferencePlaygroundServeVideo)
		upgrader := ws.Upgrader{
			EnableCompression: true,
			CheckOrigin: func(r *http.Request) bool {
				origin := strings.TrimSpace(r.Header.Get("Origin"))
				if origin == "" {
					return true
				}
				return origin == cfg.Provider.Hosts.UCloudPublic.ToURL() || origin == cfg.Provider.Hosts.SelfPublic.ToURL()
			},
		}

		go func() {
			ticker := time.NewTicker(10 * time.Minute)
			defer ticker.Stop()
			for range ticker.C {
				inferencePlaygroundSessionSweep()
				inferencePlaygroundAssetLinkSweep()
			}
		}()

		Mux.HandleFunc(providerPath, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("ucloud-generated-by-ai-model", "true")

			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer util.SilentClose(conn)
			conn.SetReadLimit(16 * 1024)

			handler := InferencePlaygroundWsHandler
			if handler == nil {
				return
			}

			handler(conn, func(token string) (orcapi.ResourceOwner, bool) {
				session, ok := inferencePlaygroundSessionLookup(token)
				if !ok {
					return orcapi.ResourceOwner{}, false
				}
				return session.Owner, true
			})
		})
	}

	orcapi.InferenceOpenPlaygroundProvider.Handler(func(info rpc.RequestInfo, request orcapi.InferenceOpenPlaygroundProviderRequest) (orcapi.InferenceOpenPlaygroundProviderResponse, *util.HttpError) {
		if !RunsServerCode() {
			return orcapi.InferenceOpenPlaygroundProviderResponse{}, util.HttpErr(http.StatusNotFound, "not found")
		}

		sessionId := util.SecureToken()
		inferencePlaygroundSessionStore(sessionId, request.Owner)

		return orcapi.InferenceOpenPlaygroundProviderResponse{
			ConnectTo:    fmt.Sprintf("%s/ucloud/%s/inference/playground", cfg.Provider.Hosts.SelfPublic.ToURL(), cfg.Provider.Id),
			SessionToken: sessionId,
		}, nil
	})

}

func inferencePlaygroundSessionStore(token string, owner orcapi.ResourceOwner) {
	inferencePlaygroundSessions.Mu.Lock()
	inferencePlaygroundSessions.Sessions[token] = inferencePlaygroundSession{
		Owner:     owner,
		ExpiresAt: time.Now().Add(24 * time.Hour),
	}
	inferencePlaygroundSessions.Mu.Unlock()
}

func inferencePlaygroundSessionLookup(token string) (inferencePlaygroundSession, bool) {
	inferencePlaygroundSessions.Mu.RLock()
	session, ok := inferencePlaygroundSessions.Sessions[token]
	inferencePlaygroundSessions.Mu.RUnlock()
	if !ok {
		return inferencePlaygroundSession{}, false
	}

	if time.Now().After(session.ExpiresAt) {
		inferencePlaygroundSessions.Mu.Lock()
		delete(inferencePlaygroundSessions.Sessions, token)
		inferencePlaygroundSessions.Mu.Unlock()
		return inferencePlaygroundSession{}, false
	}

	return session, true
}

func inferencePlaygroundSessionSweep() {
	now := time.Now()
	inferencePlaygroundSessions.Mu.Lock()
	for token, session := range inferencePlaygroundSessions.Sessions {
		if now.After(session.ExpiresAt) {
			delete(inferencePlaygroundSessions.Sessions, token)
		}
	}
	inferencePlaygroundSessions.Mu.Unlock()
}
