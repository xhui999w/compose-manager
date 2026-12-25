package app

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// ExportComposeArchive streams all discovered Compose YAML files under allowed
// scan roots as a .tar.gz archive. It intentionally exports only Compose files
// and never includes .env secrets, application data, or backups.
func (s *Service) ExportComposeArchive(ctx context.Context, dst io.Writer) (int, error) {
	cfg := s.currentConfig()
	if cfg.DemoMode {
		return 0, errors.New("演示模式不支持导出备份")
	}
	files, err := s.discovery.Scan(ctx)
	if err != nil {
		return 0, err
	}
	roots := s.guard.Roots()
	gz := gzip.NewWriter(dst)
	tw := tar.NewWriter(gz)
	exported := 0
	for _, item := range files {
		if err := ctx.Err(); err != nil {
			tw.Close()
			gz.Close()
			return exported, err
		}
		resolved, resolveErr := s.guard.ResolveComposeFile(item.File)
		if resolveErr != nil {
			continue
		}
		info, statErr := os.Stat(resolved)
		if statErr != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
			continue
		}
		data, readErr := os.ReadFile(resolved)
		if readErr != nil {
			continue
		}
		archiveName := archiveRelativeName(roots, resolved)
		header := &tar.Header{
			Name:    archiveName,
			Mode:    0o644,
			Size:    int64(len(data)),
			ModTime: info.ModTime(),
		}
		if err := tw.WriteHeader(header); err != nil {
			tw.Close()
			gz.Close()
			return exported, err
		}
		if _, err := tw.Write(data); err != nil {
			tw.Close()
			gz.Close()
			return exported, err
		}
		exported++
	}
	if err := tw.Close(); err != nil {
		gz.Close()
		return exported, err
	}
	if err := gz.Close(); err != nil {
		return exported, err
	}
	if s.store != nil {
		auditCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = s.store.Audit(auditCtx, "compose.export", "archive", "all", "success", fmt.Sprintf("files=%d", exported))
	}
	return exported, nil
}

func archiveRelativeName(roots []string, file string) string {
	for idx, root := range roots {
		rel, err := filepath.Rel(root, file)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
			if len(roots) == 1 {
				return filepath.ToSlash(rel)
			}
			return filepath.ToSlash(filepath.Join(fmt.Sprintf("root-%d", idx), rel))
		}
	}
	return filepath.ToSlash(filepath.Join(filepath.Base(filepath.Dir(file)), filepath.Base(file)))
}
