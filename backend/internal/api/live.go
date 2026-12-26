package api

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"io/fs"
	"net/http"
	"path"
	"strconv"
	"strings"
)

//go:embed web/live.html web/assets
var webFiles embed.FS

var liveContentTypes = map[string]string{
	".css": "text/css; charset=utf-8",
	".js":  "text/javascript; charset=utf-8",
	".svg": "image/svg+xml",
}

type liveSite struct {
	page     []byte
	pageETag string
	// version names the exact set of embedded assets. It is part of every asset
	// URL, so files can be cached forever and a deploy never mixes old and new.
	version string
	assets  map[string][]byte
}

var live = loadLiveSite()

func loadLiveSite() liveSite {
	entries, err := fs.ReadDir(webFiles, "web/assets")
	if err != nil {
		panic(err)
	}
	site := liveSite{assets: make(map[string][]byte, len(entries))}
	digest := sha256.New()
	for _, entry := range entries { // ReadDir sorts by name, so the hash is stable
		body, err := webFiles.ReadFile("web/assets/" + entry.Name())
		if err != nil {
			panic(err)
		}
		site.assets[entry.Name()] = body
		digest.Write([]byte(entry.Name()))
		digest.Write(body)
	}
	site.version = hex.EncodeToString(digest.Sum(nil)[:8])

	page, err := webFiles.ReadFile("web/live.html")
	if err != nil {
		panic(err)
	}
	site.page = []byte(strings.ReplaceAll(string(page), "{{ASSETS}}", "/live/assets/"+site.version+"/"))
	pageDigest := sha256.Sum256(site.page)
	site.pageETag = `"` + hex.EncodeToString(pageDigest[:8]) + `"`
	return site
}

const livePageCSP = "default-src 'none'; " +
	"script-src 'self'; " +
	"worker-src 'self'; " +
	"style-src 'self'; " +
	"img-src 'self' data: blob: https://tiles.openfreemap.org; " +
	"connect-src 'self' https://tiles.openfreemap.org; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"

func (s *Server) livePage(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	// Always revalidate: the page names the current asset version.
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Security-Policy", livePageCSP)
	w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Permissions-Policy", "accelerometer=(), camera=(), geolocation=(self), gyroscope=(), microphone=(), screen-wake-lock=(self)")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("ETag", live.pageETag)
	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), live.pageETag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	writeStatic(w, r, live.page)
}

func (s *Server) liveAsset(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	body, ok := live.assets[name]
	if !ok {
		w.Header().Set("Cache-Control", "no-store")
		writeError(w, http.StatusNotFound, "not_found", "no such file")
		return
	}
	w.Header().Set("Content-Type", liveContentTypes[path.Ext(name)])
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	if r.PathValue("version") == live.version {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		// During a rolling deploy the page and its files can come from different
		// replicas. Answer with this replica's copy, but never let it be cached
		// under the other version's URL.
		w.Header().Set("Cache-Control", "no-store")
	}
	writeStatic(w, r, body)
}

func writeStatic(w http.ResponseWriter, r *http.Request, body []byte) {
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}
