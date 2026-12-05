// Package viewer embeds the zero-dependency WebXR + WebTransport + WebCodecs
// client modules directly into the opencloudxr executable.
package viewer

import (
	"embed"
	"io/fs"
	"net/http"
)

//go:embed web/*
var webFS embed.FS

// Handler returns an http.Handler serving the embedded WebXR viewer assets.
func Handler() http.Handler {
	sub, err := fs.Sub(webFS, "web")
	if err != nil {
		panic("viewer: embedded web directory missing: " + err.Error())
	}
	return http.FileServer(http.FS(sub))
}
