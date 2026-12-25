package auth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"testing"
	"time"

	"github.com/compose-manager/compose-manager/backend/internal/store"
)

func TestManagerSetupLoginAndLogout(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	database, err := store.Open(filepath.Join(dir, "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	manager, err := New(ctx, database, Config{DataDir: dir, SetupToken: "setup-secret-1234567890", SessionTTL: time.Hour}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	required, err := manager.SetupRequired(ctx)
	if err != nil || !required {
		t.Fatalf("expected setup required: required=%t err=%v", required, err)
	}
	if _, err := manager.Setup(ctx, "wrong-token", "admin", "a secure password 123"); !errors.Is(err, ErrInvalidSetupToken) {
		t.Fatalf("expected invalid setup token, got %v", err)
	}
	result, err := manager.Setup(ctx, "setup-secret-1234567890", "admin", "a secure password 123")
	if err != nil {
		t.Fatal(err)
	}
	if result.Username != "admin" || result.SessionToken == "" || result.CSRFToken == "" {
		t.Fatalf("incomplete setup result: %+v", result)
	}
	session, err := manager.Authenticate(ctx, result.SessionToken)
	if err != nil {
		t.Fatal(err)
	}
	if session.Username != "admin" || !manager.ValidCSRF(session, result.CSRFToken) || manager.ValidCSRF(session, "wrong") {
		t.Fatal("session identity or CSRF validation failed")
	}
	if _, err := manager.Login(ctx, "admin", "wrong password"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("expected invalid credentials, got %v", err)
	}
	login, err := manager.Login(ctx, "ADMIN", "a secure password 123")
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Logout(ctx, login.SessionToken); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Authenticate(ctx, login.SessionToken); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected logged out session to be missing, got %v", err)
	}
}

func TestLimiter(t *testing.T) {
	limiter := NewLimiter(2, time.Minute)
	if allowed, _ := limiter.Allow("client"); !allowed {
		t.Fatal("new client should be allowed")
	}
	limiter.Failure("client")
	limiter.Failure("client")
	if allowed, retry := limiter.Allow("client"); allowed || retry <= 0 {
		t.Fatalf("expected client to be limited: allowed=%t retry=%s", allowed, retry)
	}
	limiter.Success("client")
	if allowed, _ := limiter.Allow("client"); !allowed {
		t.Fatal("successful login should clear limit")
	}
}

func TestLimiterHardCapEvictsOldest(t *testing.T) {
	limiter := NewLimiter(5, time.Minute)
	for i := 0; i < limiterCleanupThreshold+50; i++ {
		limiter.Failure(fmt.Sprintf("user-%d", i))
	}
	if len(limiter.attempts) > limiterCleanupThreshold {
		t.Fatalf("expected limiter map <= %d, got %d", limiterCleanupThreshold, len(limiter.attempts))
	}
}

func TestManagerChangePasswordRevokesOtherSessions(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	database, err := store.Open(filepath.Join(dir, "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	manager, err := New(ctx, database, Config{DataDir: dir, SetupToken: "setup-secret-1234567890", SessionTTL: time.Hour}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	s1, err := manager.Setup(ctx, "setup-secret-1234567890", "admin", "original password 123")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := manager.Login(ctx, "admin", "original password 123")
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.ChangePassword(ctx, s1.SessionToken, "wrong current pass", "brand new password 456"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("expected ErrInvalidCredentials, got %v", err)
	}
	if err := manager.ChangePassword(ctx, s1.SessionToken, "original password 123", "original password 123"); !errors.Is(err, ErrSamePassword) {
		t.Fatalf("expected ErrSamePassword, got %v", err)
	}
	if err := manager.ChangePassword(ctx, s1.SessionToken, "original password 123", "brand new password 456"); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Authenticate(ctx, s1.SessionToken); err != nil {
		t.Fatalf("current session must remain valid: %v", err)
	}
	if _, err := manager.Authenticate(ctx, s2.SessionToken); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("other session must be revoked, got %v", err)
	}
	if _, err := manager.Login(ctx, "admin", "brand new password 456"); err != nil {
		t.Fatalf("new password login failed: %v", err)
	}
}
