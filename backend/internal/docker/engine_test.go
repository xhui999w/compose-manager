package docker

import (
	"context"
	"encoding/binary"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDemuxLogs(t *testing.T) {
	frame := func(stream byte, text string) []byte {
		header := make([]byte, 8)
		header[0] = stream
		binary.BigEndian.PutUint32(header[4:], uint32(len(text)))
		return append(header, []byte(text)...)
	}
	data := append(frame(1, "hello\n"), frame(2, "error\n")...)
	if got := demuxLogs(data); got != "hello\nerror\n" {
		t.Fatalf("got %q", got)
	}
}

func TestDemuxTTYLogs(t *testing.T) {
	if got := demuxLogs([]byte("plain\n")); got != "plain\n" {
		t.Fatalf("got %q", got)
	}
}

func TestDigestForRepository(t *testing.T) {
	digests := []string{"docker.io/library/nginx@sha256:aaa", "ghcr.io/example/app@sha256:bbb"}
	if got := digestForRepository("nginx", digests); got != digests[0] {
		t.Fatalf("digestForRepository() Docker Hub alias = %q, want %q", got, digests[0])
	}
	if got := digestForRepository("ghcr.io/example/app", digests); got != digests[1] {
		t.Fatalf("digestForRepository() = %q, want %q", got, digests[1])
	}
	if got := digestForRepository("example/missing", digests); got != "" {
		t.Fatalf("digestForRepository() = %q, want empty", got)
	}
}

func TestMemoryUsageExcludesReclaimableFileCache(t *testing.T) {
	var data statsResponse
	data.MemoryStats.Usage = 120
	data.MemoryStats.Stats.ActiveFile = 70
	data.MemoryStats.Stats.InactiveFile = 30
	if got := memoryUsage(data); got != 20 {
		t.Fatalf("memoryUsage() = %d, want 20", got)
	}
}

func TestMemoryUsageUsesLargestCompatibleCacheField(t *testing.T) {
	var data statsResponse
	data.MemoryStats.Usage = 100
	data.MemoryStats.Stats.InactiveFile = 10
	data.MemoryStats.Stats.TotalCache = 80
	if got := memoryUsage(data); got != 20 {
		t.Fatalf("memoryUsage() = %d, want 20", got)
	}
}

func TestEngineNegotiatesLowerAPIVersion(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1.43/") {
			http.Error(w, `{"message":"client version 1.43 is too new. Maximum supported API version is 1.41"}`, http.StatusBadRequest)
			return
		}
		if r.URL.Path == "/v1.41/info" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ServerVersion":"20.10.24","NCPU":4,"MemTotal":8589934592}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()
	engine, err := New(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	info, err := engine.Info(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if info.DockerVersion != "20.10.24" || engine.currentAPIVersion() != "v1.41" {
		t.Fatalf("expected negotiated v1.41, got info=%+v api=%s", info, engine.currentAPIVersion())
	}
}
