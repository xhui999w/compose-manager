package api

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	authsvc "github.com/compose-manager/compose-manager/backend/internal/auth"
	"github.com/compose-manager/compose-manager/backend/internal/store"
)

func TestAuthenticationMiddleware(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	database, err := store.Open(filepath.Join(dir, "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	manager, err := authsvc.New(ctx, database, authsvc.Config{DataDir: dir, SetupToken: "setup-secret-1234567890", SessionTTL: time.Hour}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	result, err := manager.Setup(ctx, "setup-secret-1234567890", "admin", "a secure password 123")
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{auth: manager}
	handler := server.authenticate(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		request := httptest.NewRequest(method, "/api/v1/compose/projects/sample/deletion", nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusUnauthorized {
			t.Fatalf("deletion must require authentication: %d", response.Code)
		}
		if method == http.MethodPost {
			request.AddCookie(&http.Cookie{Name: manager.CookieName(), Value: result.SessionToken})
			response = httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusForbidden {
				t.Fatalf("deletion must require CSRF: %d", response.Code)
			}
		}
	}
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		probeRequest := httptest.NewRequest(method, "/api/v1/compose/projects/transmission2/web-access", nil)
		probeResponse := httptest.NewRecorder()
		handler.ServeHTTP(probeResponse, probeRequest)
		if probeResponse.Code != http.StatusUnauthorized {
			t.Fatalf("web access must require login, got %d", probeResponse.Code)
		}
		if method == http.MethodPut {
			probeRequest.AddCookie(&http.Cookie{Name: manager.CookieName(), Value: result.SessionToken})
			probeResponse = httptest.NewRecorder()
			handler.ServeHTTP(probeResponse, probeRequest)
			if probeResponse.Code != http.StatusForbidden {
				t.Fatalf("saving web access must require CSRF, got %d", probeResponse.Code)
			}
		}
	}

	request := httptest.NewRequest(http.MethodGet, "/api/v1/settings", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("expected unauthenticated request rejection, got %d", response.Code)
	}

	request = httptest.NewRequest(http.MethodPost, "/api/v1/settings", nil)
	request.AddCookie(&http.Cookie{Name: manager.CookieName(), Value: result.SessionToken})
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusForbidden {
		t.Fatalf("expected missing CSRF rejection, got %d", response.Code)
	}

	request = httptest.NewRequest(http.MethodPost, "/api/v1/settings", nil)
	request.AddCookie(&http.Cookie{Name: manager.CookieName(), Value: result.SessionToken})
	request.Header.Set("X-CSRF-Token", result.CSRFToken)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("expected authenticated request success, got %d", response.Code)
	}

	for _, protected := range []struct{ method, url string }{
		{http.MethodPost, "/api/v1/auth/password"},
		{http.MethodPost, "/api/v1/updates/check"},
		{http.MethodPost, "/api/v1/updates/batch"},
		{http.MethodPost, "/api/v1/updates/tasks/abc/cancel"},
		{http.MethodGet, "/api/v1/compose/export"},
		{http.MethodDelete, "/api/v1/compose/projects/sample/web-access"},
		{http.MethodGet, "/api/v1/compose/projects/sample/versions/1"},
		{http.MethodGet, "//api/v1/settings"},
	} {
		req := httptest.NewRequest(protected.method, protected.url, nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s must require auth, got %d", protected.method, protected.url, rec.Code)
		}
		if protected.method != http.MethodGet {
			req.AddCookie(&http.Cookie{Name: manager.CookieName(), Value: result.SessionToken})
			rec = httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s %s must require CSRF, got %d", protected.method, protected.url, rec.Code)
			}
		}
	}
}
