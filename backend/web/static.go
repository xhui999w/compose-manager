package web

import (
	"embed"
	"io/fs"
	"net/http"
	"path"
	"strings"
)

//go:embed dist/*
var assets embed.FS

func Handler() http.Handler {
	root, _ := fs.Sub(assets, "dist")
	files := http.FileServer(http.FS(root))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cleanedPath := path.Clean("/" + r.URL.Path)
		if strings.HasPrefix(cleanedPath, "/api/") {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"API endpoint not found"}}`))
			return
		}
		cleaned := strings.TrimPrefix(cleanedPath, "/")
		if cleaned == "." || cleaned == "" {
			cleaned = "index.html"
		}
		req := r
		if _, err := fs.Stat(root, cleaned); err != nil {
			cloned := r.Clone(r.Context())
			cloned.URL.Path = "/index.html"
			req = cloned
			cleaned = "index.html"
		}
		if strings.HasPrefix(cleaned, "assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else if cleaned == "index.html" {
			w.Header().Set("Cache-Control", "no-cache")
		}
		files.ServeHTTP(w, req)
	})
}
