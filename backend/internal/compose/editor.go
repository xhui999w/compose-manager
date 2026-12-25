package compose

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/compose-manager/compose-manager/backend/internal/model"
	"github.com/compose-manager/compose-manager/backend/internal/store"
	"github.com/pmezard/go-difflib/difflib"
)

var ErrConflict = errors.New("Compose file changed since it was opened")

const maxBackupsPerProject = 50

type Editor struct {
	guard     *PathGuard
	runner    *Runner
	store     *store.Store
	backupDir string
	fileLocks sync.Map
}

type FileContent struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	SHA256  string `json:"sha256"`
}

type VersionContent struct {
	Version model.ComposeVersion `json:"version"`
	Content string               `json:"content"`
	Diff    string               `json:"diff"`
}

type SaveResult struct {
	FileContent
	Diff    string               `json:"diff"`
	Version model.ComposeVersion `json:"version"`
	Output  string               `json:"output,omitempty"`
}

func NewEditor(guard *PathGuard, runner *Runner, store *store.Store, backupDir string) *Editor {
	return &Editor{guard: guard, runner: runner, store: store, backupDir: backupDir}
}

func (e *Editor) Read(path string) (FileContent, error) {
	resolved, err := e.guard.ResolveComposeFile(path)
	if err != nil {
		return FileContent{}, err
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return FileContent{}, err
	}
	return FileContent{Path: resolved, Content: string(data), SHA256: hash(data)}, nil
}

func (e *Editor) Validate(ctx context.Context, projectKey, originalPath, content string) (string, error) {
	resolved, err := e.guard.ResolveComposeFile(originalPath)
	if err != nil {
		return "", err
	}
	if err := validateComposeDocument(content); err != nil {
		return "", err
	}
	temp, err := os.CreateTemp(filepath.Dir(resolved), ".cm-candidate-*.yaml")
	if err != nil {
		return "", err
	}
	tempPath := temp.Name()
	defer os.Remove(tempPath)
	mode := os.FileMode(0o600)
	if info, statErr := os.Stat(resolved); statErr == nil {
		mode = info.Mode().Perm()
	}
	if err := temp.Chmod(mode); err != nil {
		temp.Close()
		return "", err
	}
	if _, err := io.WriteString(temp, content); err != nil {
		temp.Close()
		return "", err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return "", err
	}
	if err := temp.Close(); err != nil {
		return "", err
	}
	return e.runner.Run(ctx, projectKey, tempPath, "config", "", 0)
}

func (e *Editor) Diff(path, content string) (string, error) {
	current, err := e.Read(path)
	if err != nil {
		return "", err
	}
	return unifiedDiff(current.Content, content), nil
}

func (e *Editor) Save(ctx context.Context, projectKey, path, content, baseSHA string, apply bool) (SaveResult, error) {
	resolved, err := e.guard.ResolveComposeFile(path)
	if err != nil {
		return SaveResult{}, err
	}
	lockValue, _ := e.fileLocks.LoadOrStore(resolved, &sync.Mutex{})
	lock := lockValue.(*sync.Mutex)
	lock.Lock()
	current, err := e.Read(resolved)
	if err != nil {
		lock.Unlock()
		return SaveResult{}, err
	}
	if baseSHA == "" || current.SHA256 != baseSHA {
		lock.Unlock()
		return SaveResult{}, ErrConflict
	}
	if _, err := e.Validate(ctx, projectKey, current.Path, content); err != nil {
		lock.Unlock()
		return SaveResult{}, err
	}
	version, err := e.backup(ctx, projectKey, current)
	if err != nil {
		lock.Unlock()
		return SaveResult{}, err
	}
	temp, err := os.CreateTemp(filepath.Dir(current.Path), ".cm-save-*.yaml")
	if err != nil {
		lock.Unlock()
		return SaveResult{}, err
	}
	tempPath := temp.Name()
	mode := os.FileMode(0o600)
	if info, statErr := os.Stat(current.Path); statErr == nil {
		mode = info.Mode().Perm()
	}
	if err := temp.Chmod(mode); err != nil {
		temp.Close()
		os.Remove(tempPath)
		lock.Unlock()
		return SaveResult{}, err
	}
	if _, err := io.WriteString(temp, content); err != nil {
		temp.Close()
		os.Remove(tempPath)
		lock.Unlock()
		return SaveResult{}, err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		os.Remove(tempPath)
		lock.Unlock()
		return SaveResult{}, err
	}
	if err := temp.Close(); err != nil {
		os.Remove(tempPath)
		lock.Unlock()
		return SaveResult{}, err
	}
	if err := atomicReplace(tempPath, current.Path); err != nil {
		os.Remove(tempPath)
		lock.Unlock()
		return SaveResult{}, fmt.Errorf("atomic replace failed: %w", err)
	}
	lock.Unlock()
	result := SaveResult{FileContent: FileContent{Path: current.Path, Content: content, SHA256: hash([]byte(content))}, Diff: unifiedDiff(current.Content, content), Version: version}
	if apply {
		result.Output, err = e.runner.Run(ctx, projectKey, current.Path, "apply", "", 0)
		if err != nil {
			return result, err
		}
	}
	return result, nil
}

func (e *Editor) ReadVersion(ctx context.Context, projectKey string, id int64) (VersionContent, error) {
	version, err := e.store.Version(ctx, projectKey, id)
	if err != nil {
		return VersionContent{}, err
	}
	if !e.backupPathAllowed(version.BackupPath) {
		return VersionContent{}, errors.New("backup path is outside backup directory")
	}
	backupData, err := os.ReadFile(version.BackupPath)
	if err != nil {
		return VersionContent{}, err
	}
	diff := ""
	if current, readErr := e.Read(version.FilePath); readErr == nil {
		diff = unifiedDiff(current.Content, string(backupData))
	}
	return VersionContent{Version: version, Content: string(backupData), Diff: diff}, nil
}

func (e *Editor) Restore(ctx context.Context, projectKey string, id int64, currentSHA string, apply bool) (SaveResult, error) {
	version, err := e.store.Version(ctx, projectKey, id)
	if err != nil {
		return SaveResult{}, err
	}
	if !e.backupPathAllowed(version.BackupPath) {
		return SaveResult{}, errors.New("backup path is outside backup directory")
	}
	backup, err := os.ReadFile(version.BackupPath)
	if err != nil {
		return SaveResult{}, err
	}
	return e.Save(ctx, projectKey, version.FilePath, string(backup), currentSHA, apply)
}

func (e *Editor) backupPathAllowed(backupPath string) bool {
	baseAbs, err := filepath.Abs(e.backupDir)
	if err != nil {
		return false
	}
	targetAbs, err := filepath.Abs(backupPath)
	if err != nil {
		return false
	}
	return PathContains(baseAbs, targetAbs)
}

func (e *Editor) backup(ctx context.Context, projectKey string, current FileContent) (model.ComposeVersion, error) {
	dir := filepath.Join(e.backupDir, safeSegment(projectKey))
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return model.ComposeVersion{}, err
	}
	name := time.Now().UTC().Format("20060102T150405.000000000Z") + "-" + current.SHA256[:12] + ".yaml"
	backupPath := filepath.Join(dir, name)
	if err := os.WriteFile(backupPath, []byte(current.Content), 0o600); err != nil {
		return model.ComposeVersion{}, err
	}
	version, err := e.store.AddVersion(ctx, model.ComposeVersion{ProjectKey: projectKey, FilePath: current.Path, SHA256: current.SHA256, BackupPath: backupPath})
	if err != nil {
		return model.ComposeVersion{}, err
	}
	pruneOldBackups(dir, maxBackupsPerProject)
	return version, nil
}

func pruneOldBackups(dir string, keep int) {
	if keep <= 0 {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) <= keep {
		return
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".yaml") {
			names = append(names, entry.Name())
		}
	}
	if len(names) <= keep {
		return
	}
	sort.Strings(names)
	for _, name := range names[:len(names)-keep] {
		_ = os.Remove(filepath.Join(dir, name))
	}
}

func hash(data []byte) string {
	value := sha256.Sum256(data)
	return hex.EncodeToString(value[:])
}

func unifiedDiff(before, after string) string {
	diff := difflib.UnifiedDiff{A: difflib.SplitLines(before), B: difflib.SplitLines(after), FromFile: "before", ToFile: "after", Context: 3}
	text, _ := difflib.GetUnifiedDiffString(diff)
	return text
}

func safeSegment(value string) string {
	value = normalizeProjectKey(value)
	return strings.Trim(value, ".")
}
