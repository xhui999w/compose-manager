package app

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/compose-manager/compose-manager/backend/internal/compose"
	"github.com/compose-manager/compose-manager/backend/internal/config"
	"github.com/compose-manager/compose-manager/backend/internal/model"
	"github.com/compose-manager/compose-manager/backend/internal/store"
)

func TestDemoUpdateTaskLifecycle(t *testing.T) {
	database, err := store.Open(filepath.Join(t.TempDir(), "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	service := New(config.Config{DemoMode: true, NASIP: "127.0.0.1", OperationTimeout: time.Second}, nil, nil, compose.NewRunner(time.Second), nil, database)

	task, err := service.StartUpdate(context.Background(), "immich", "server")
	if err != nil {
		t.Fatal(err)
	}
	if task.Status != "queued" {
		t.Fatalf("expected queued task, got %q", task.Status)
	}
	if _, err := service.StartUpdate(context.Background(), "immich", "database"); err == nil {
		t.Fatal("expected a second update for the same project to be rejected")
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tasks := service.UpdateTasks()
		if len(tasks) == 1 && tasks[0].Status == "success" {
			if tasks[0].Progress != 100 || tasks[0].FinishedAt == nil {
				t.Fatalf("completed task has incomplete state: %#v", tasks[0])
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("update task did not complete")
}

func TestPutSettingsSupportsOptionalProxyAndTimeout(t *testing.T) {
	database, err := store.Open(filepath.Join(t.TempDir(), "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	runner := compose.NewRunner(15 * time.Minute)
	service := New(config.Config{DemoMode: true, OperationTimeout: 15 * time.Minute}, nil, nil, runner, nil, database)

	if err := service.PutSettings(context.Background(), map[string]any{"density": "compact"}); err != nil {
		t.Fatalf("partial settings update failed: %v", err)
	}
	if err := service.PutSettings(context.Background(), map[string]any{
		"proxyURL":                "http://192.168.31.126:7890",
		"operationTimeoutMinutes": float64(20),
	}); err != nil {
		t.Fatal(err)
	}
	if runner.Timeout() != 20*time.Minute {
		t.Fatalf("expected a 20 minute timeout, got %s", runner.Timeout())
	}
	values, err := service.Settings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if values["proxyURL"] != "http://192.168.31.126:7890" || values["operationTimeoutMinutes"] != float64(20) {
		t.Fatalf("unexpected persisted settings: %#v", values)
	}
}

func TestPutSettingsRejectsInvalidProxyAndTimeout(t *testing.T) {
	database, err := store.Open(filepath.Join(t.TempDir(), "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	service := New(config.Config{DemoMode: true, OperationTimeout: 15 * time.Minute}, nil, nil, compose.NewRunner(15*time.Minute), nil, database)

	if err := service.PutSettings(context.Background(), map[string]any{"proxyURL": "socks5://127.0.0.1:7890"}); err == nil {
		t.Fatal("expected an invalid proxy to be rejected")
	}
	if err := service.PutSettings(context.Background(), map[string]any{"operationTimeoutMinutes": float64(1)}); err == nil {
		t.Fatal("expected an invalid timeout to be rejected")
	}
}

func TestMarkUpdatedImagesCurrentOnlyTouchesUpdatedService(t *testing.T) {
	updatedRef := canonicalImageRef("jxxghp/moviepilot-v3:latest")
	otherRef := canonicalImageRef("postgres:17")
	service := &Service{updateMap: map[string]string{updatedRef: "available", otherRef: "available"}}
	service.markUpdatedImagesCurrent("moviepilot", "app", []model.Container{
		{Project: "moviepilot", Service: "app", Image: "jxxghp/moviepilot-v3:latest"},
		{Project: "moviepilot", Service: "database", Image: "postgres:17"},
		{Project: "other", Service: "app", Image: "redis:latest"},
	})

	statuses := service.updateStatusSnapshot()
	if statuses[updatedRef] != "current" {
		t.Fatalf("expected updated service to be current, got %q", statuses[updatedRef])
	}
	if statuses[otherRef] != "available" {
		t.Fatalf("expected other service to remain available, got %q", statuses[otherRef])
	}
}

func TestSanitizeTaskLine(t *testing.T) {
	got := sanitizeTaskLine("\x1b[32mPulling\x1b[0m token=secret-value")
	if got != "Pulling token=[已隐藏]" {
		t.Fatalf("unexpected sanitized output %q", got)
	}
}

func TestCloneUpdateTaskNeverSerializesNullOutput(t *testing.T) {
	task := cloneUpdateTask(&model.UpdateTask{ID: "t1", Output: []string{}})
	raw, err := json.Marshal(task)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) == "" || !json.Valid(raw) {
		t.Fatal("invalid json")
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["output"] == nil {
		t.Fatalf("expected empty JSON array for output, got null: %s", string(raw))
	}
}

func TestSettingsIncludesEffectiveRuntimeDefaultsAndValidates(t *testing.T) {
	database, err := store.Open(filepath.Join(t.TempDir(), "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	cfg := config.Config{
		DemoMode:            true,
		DockerHost:          "unix:///var/run/docker.sock",
		ComposeRoots:        []string{"/compose", "/volume1/docker"},
		NASIP:               "192.168.31.126",
		DefaultScheme:       "http",
		OperationTimeout:    15 * time.Minute,
		UpdateCheckTime:     "03:00",
		UpdateCheckTimezone: "Asia/Shanghai",
	}
	service := New(cfg, nil, nil, compose.NewRunner(15*time.Minute), nil, database)
	values, err := service.Settings(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if values["nasIP"] != "192.168.31.126" || values["composeRoots"] != "/compose,/volume1/docker" {
		t.Fatalf("expected runtime config in Settings(), got %#v", values)
	}
	if err := service.PutSettings(context.Background(), map[string]any{"externalURL": "javascript:alert(1)"}); !errors.Is(err, ErrInvalidSetting) {
		t.Fatalf("expected ErrInvalidSetting for javascript URL, got %v", err)
	}
	if err := service.PutSettings(context.Background(), map[string]any{"nasIP": "not-an-ip"}); !errors.Is(err, ErrInvalidSetting) {
		t.Fatalf("expected ErrInvalidSetting for invalid IP, got %v", err)
	}
	if err := service.PutSettings(context.Background(), map[string]any{"nasIP": "192.168.31.200", "defaultScheme": "https"}); err != nil {
		t.Fatalf("expected valid hot-reload settings to succeed: %v", err)
	}
	if got := service.currentConfig(); got.NASIP != "192.168.31.200" || got.DefaultScheme != "https" {
		t.Fatalf("expected hot-reloaded config, got %+v", got)
	}
}

func TestUpdateStatusesPersistAcrossRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "compose-manager.db")
	database, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	ref := canonicalImageRef("nginx:latest")
	now := time.Now().UTC().Truncate(time.Second)
	if err := database.SaveImageUpdateStatuses(context.Background(), map[string]string{ref: "available"}, now, true); err != nil {
		t.Fatal(err)
	}
	database.Close()

	reopened, err := store.Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	service := New(config.Config{DemoMode: true, OperationTimeout: time.Minute}, nil, nil, compose.NewRunner(time.Minute), nil, reopened)
	snapshot := service.updateStatusSnapshot()
	if snapshot[ref] != "available" {
		t.Fatalf("expected persisted status available, got %q", snapshot[ref])
	}
	status := service.UpdateCheckStatus()
	if status.LastCheckedAt == nil || !status.LastCheckedAt.Equal(now) {
		t.Fatalf("expected persisted LastCheckedAt %v, got %+v", now, status)
	}
}

func TestBuildUpdateRecordsTracksChangedServicesAccurately(t *testing.T) {
	beforeC := []model.Container{
		{Project: "stack", Service: "api", Image: "app:v1", ImageID: "sha256:111"},
		{Project: "stack", Service: "db", Image: "postgres:17", ImageID: "sha256:222"},
	}
	afterC := []model.Container{
		{Project: "stack", Service: "db", Image: "postgres:17", ImageID: "sha256:222"},
		{Project: "stack", Service: "api", Image: "app:v1", ImageID: "sha256:333"},
	}
	records := buildUpdateRecords("stack", "", beforeC, nil, afterC, nil)
	if len(records) != 1 || records[0].Service != "api" || records[0].OldDigest != "sha256:111" || records[0].NewDigest != "sha256:333" {
		t.Fatalf("unexpected records: %+v", records)
	}
}

func TestStartBatchUpdateRunsSequentiallyAndSupportsCancel(t *testing.T) {
	database, err := store.Open(filepath.Join(t.TempDir(), "compose-manager.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	service := New(config.Config{DemoMode: true, NASIP: "127.0.0.1", OperationTimeout: time.Second}, nil, nil, compose.NewRunner(time.Second), nil, database)

	tasks, err := service.StartBatchUpdate(context.Background(), []string{"immich", "media-stack", "immich"}, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 2 {
		t.Fatalf("expected 2 deduplicated tasks, got %d", len(tasks))
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		all := service.UpdateTasks()
		done := 0
		for _, item := range all {
			if item.Status == "success" {
				done++
			}
		}
		if done == 2 {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("batch update tasks did not finish")
}

func TestExportComposeArchiveExcludesEnvFiles(t *testing.T) {
	root := t.TempDir()
	appDir := filepath.Join(root, "demo-app")
	if err := os.MkdirAll(appDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, "compose.yaml"), []byte("services:\n  web:\n    image: nginx:alpine\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(appDir, ".env"), []byte("SECRET_KEY=super-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	guard, err := compose.NewPathGuard([]string{root})
	if err != nil {
		t.Fatal(err)
	}
	service := New(config.Config{ComposeRoots: []string{root}}, nil, guard, compose.NewRunner(time.Second), nil, nil)
	var buf bytes.Buffer
	count, err := service.ExportComposeArchive(context.Background(), &buf)
	if err != nil || count != 1 {
		t.Fatalf("ExportComposeArchive() count=%d err=%v", count, err)
	}
	gz, err := gzip.NewReader(&buf)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	names := []string{}
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, hdr.Name)
		content, _ := io.ReadAll(tr)
		if strings.Contains(string(content), "super-secret") {
			t.Fatal("exported archive must never include .env secrets")
		}
	}
	if len(names) != 1 || names[0] != "demo-app/compose.yaml" {
		t.Fatalf("unexpected archive entries: %#v", names)
	}
}
