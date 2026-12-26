package api

import (
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func liveRequest(t *testing.T, method, target string, header ...string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequest(method, target, nil)
	for i := 0; i+1 < len(header); i += 2 {
		request.Header.Set(header[i], header[i+1])
	}
	response := httptest.NewRecorder()
	landingTestHandler().ServeHTTP(response, request)
	return response
}

func TestLivePage(t *testing.T) {
	response := liveRequest(t, http.MethodGet, "/live")
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", response.Code)
	}
	if got := response.Header().Get("Content-Type"); got != "text/html; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
	if got := response.Header().Get("Cache-Control"); got != "no-cache" {
		t.Errorf("Cache-Control = %q", got)
	}
	if got := response.Header().Get("Permissions-Policy"); !strings.Contains(got, "geolocation=(self)") {
		t.Errorf("live page must be allowed to ask for location, got %q", got)
	}
	csp := response.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "script-src 'self';") || strings.Contains(csp, "unsafe") {
		t.Errorf("Content-Security-Policy = %q", csp)
	}
	body := response.Body.String()
	if strings.Contains(body, "{{") {
		t.Error("live page contains an unfilled placeholder")
	}
	if regexp.MustCompile(`<script(>| type="module">)|<style| style="| on\w+="`).MatchString(body) {
		t.Error("inline script or style would be blocked by the page's own policy")
	}
}

func TestLivePageAssetsAllResolve(t *testing.T) {
	body := liveRequest(t, http.MethodGet, "/live").Body.String()
	urls := regexp.MustCompile(`(?:src|href)="(/live/assets/[^"]+)"`).FindAllStringSubmatch(body, -1)
	if len(urls) == 0 {
		t.Fatal("live page links no assets")
	}
	seen := make(map[string]bool)
	for _, match := range urls {
		seen[match[1]] = true
	}
	// Loaded by app.js rather than named in the page.
	seen["/live/assets/"+live.version+"/maplibre-gl-worker.js"] = true
	for target := range seen {
		response := liveRequest(t, http.MethodGet, target)
		if response.Code != http.StatusOK || response.Body.Len() == 0 {
			t.Errorf("%s = %d with %d bytes", target, response.Code, response.Body.Len())
		}
		if response.Header().Get("Content-Type") == "" {
			t.Errorf("%s has no Content-Type", target)
		}
		if got := response.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
			t.Errorf("%s Cache-Control = %q", target, got)
		}
	}
}

func TestLiveAssetFromAnotherVersionIsNeverCached(t *testing.T) {
	response := liveRequest(t, http.MethodGet, "/live/assets/0000000000000000/app.js")
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("response = %d, Cache-Control %q", response.Code, response.Header().Get("Cache-Control"))
	}
	missing := liveRequest(t, http.MethodGet, "/live/assets/"+live.version+"/nope.js")
	if missing.Code != http.StatusNotFound || missing.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing = %d, Cache-Control %q", missing.Code, missing.Header().Get("Cache-Control"))
	}
}

func TestLivePageHeadConditionalAndTrailingSlash(t *testing.T) {
	head := liveRequest(t, http.MethodHead, "/live")
	if head.Code != http.StatusOK || head.Body.Len() != 0 || head.Header().Get("Content-Length") != strconv.Itoa(len(live.page)) {
		t.Fatalf("HEAD = %d, %d bytes, Content-Length %q", head.Code, head.Body.Len(), head.Header().Get("Content-Length"))
	}
	// Cloudflare weakens the ETag when it compresses the page.
	cached := liveRequest(t, http.MethodGet, "/live", "If-None-Match", "W/"+live.pageETag)
	if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 {
		t.Fatalf("conditional GET = %d", cached.Code)
	}
	slash := liveRequest(t, http.MethodGet, "/live/")
	if slash.Code != http.StatusPermanentRedirect || slash.Header().Get("Location") != "/live" {
		t.Fatalf("/live/ = %d to %q", slash.Code, slash.Header().Get("Location"))
	}
}
