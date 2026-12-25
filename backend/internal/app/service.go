package app

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/compose-manager/compose-manager/backend/internal/access"
	"github.com/compose-manager/compose-manager/backend/internal/compose"
	"github.com/compose-manager/compose-manager/backend/internal/config"
	dockerapi "github.com/compose-manager/compose-manager/backend/internal/docker"
	"github.com/compose-manager/compose-manager/backend/internal/model"
	"github.com/compose-manager/compose-manager/backend/internal/store"
	"github.com/compose-manager/compose-manager/backend/internal/update"
)

var (
	ErrInvalidSetting      = errors.New("invalid setting")
	ErrImageNotFound       = errors.New("image not found")
	ErrImageReferenced     = errors.New("image is still referenced")
	ErrUpdateCheckRunning  = errors.New("镜像更新检查正在进行中，请稍后再试")
	ErrUpdateTaskNotActive = errors.New("更新任务已结束或不存在")
)

type UpdateCheckStatus struct {
	Checking      bool       `json:"checking"`
	LastCheckedAt *time.Time `json:"lastCheckedAt,omitempty"`
	CheckTime     string     `json:"checkTime"`
	CheckTimezone string     `json:"checkTimezone"`
}

type Service struct {
	configMu        sync.RWMutex
	config          config.Config
	docker          *dockerapi.Engine
	discovery       *compose.Discovery
	guard           *compose.PathGuard
	runner          *compose.Runner
	editor          *compose.Editor
	workspace       *compose.Workspace
	store           *store.Store
	checker         *update.RegistryChecker
	updateMu        sync.RWMutex
	updateMap       map[string]string
	lastUpdateCheck time.Time
	updateCheckMu   sync.Mutex
	checkingUpdates bool
	taskMu          sync.RWMutex
	updateTasks     map[string]*model.UpdateTask
	activeUpdates   map[string]string
	taskCancels     map[string]context.CancelFunc
	webScanMu       sync.Mutex
	removalGate     sync.RWMutex
	removalTicketMu sync.Mutex
	removalTickets  map[string]removalTicket
	statsMu         sync.Mutex
	statsCache      map[string]containerStat
}

func New(cfg config.Config, engine *dockerapi.Engine, guard *compose.PathGuard, runner *compose.Runner, editor *compose.Editor, store *store.Store) *Service {
	s := &Service{
		config:        cfg,
		docker:        engine,
		discovery:     compose.NewDiscovery(guard),
		guard:         guard,
		runner:        runner,
		editor:        editor,
		workspace:     compose.NewWorkspace(guard, runner, cfg.BackupDir),
		store:         store,
		checker:       update.NewRegistryChecker(cfg.ProxyURL),
		updateMap:     map[string]string{},
		updateTasks:   map[string]*model.UpdateTask{},
		activeUpdates: map[string]string{},
		taskCancels:   map[string]context.CancelFunc{},
	}
	if store != nil {
		if persisted, checkedAt, err := store.ImageUpdateStatuses(context.Background()); err == nil && len(persisted) > 0 {
			s.updateMap = persisted
			s.lastUpdateCheck = checkedAt
		}
	}
	return s
}

func (s *Service) currentConfig() config.Config {
	s.configMu.RLock()
	defer s.configMu.RUnlock()
	return s.config
}

func (s *Service) Health(ctx context.Context) map[string]any {
	status := "ok"
	dockerStatus := "available"
	if s.config.DemoMode {
		dockerStatus = "demo"
	} else if _, err := s.docker.Info(ctx); err != nil {
		status = "degraded"
		dockerStatus = err.Error()
	}
	return map[string]any{"status": status, "docker": dockerStatus, "time": time.Now().UTC(), "version": "0.2.0"}
}

func (s *Service) Projects(ctx context.Context) ([]model.Project, error) {
	return s.projects(ctx, true)
}

func (s *Service) RefreshProjects(ctx context.Context) ([]model.Project, error) {
	s.invalidateReadCaches()
	return s.Projects(ctx)
}

func (s *Service) projects(ctx context.Context, display bool) ([]model.Project, error) {
	if s.config.DemoMode {
		return demoProjects(s.config.NASIP), nil
	}
	var files []compose.DiscoveredProject
	var scanErr error
	if display {
		files, scanErr = s.discovery.CachedScan(ctx)
	} else {
		files, scanErr = s.discovery.Scan(ctx)
	}
	containers, dockerErr := s.docker.Containers(ctx)
	if scanErr != nil && dockerErr != nil {
		return nil, errors.Join(scanErr, dockerErr)
	}
	files = filterNestedProjects(files, containers)
	s.sampleStats(ctx, containers)
	s.enrichContainerUpdates(containers)
	projects := map[string]*model.Project{}
	projectImages := map[string]map[string]struct{}{}
	for _, file := range files {
		project := &model.Project{Key: file.Key, Name: file.Name, Status: "not-running", UpdateStatus: "unknown", ConfigFile: file.File, WorkingDir: file.WorkingDir, DiscoverySource: "scan", Editable: true, Containers: []model.Container{}}
		projects[file.Key] = project
		projectImages[file.Key] = map[string]struct{}{}
		for _, image := range file.Images {
			projectImages[file.Key][canonicalImageRef(image)] = struct{}{}
		}
	}
	for _, container := range containers {
		key := strings.TrimSpace(container.Project)
		if key == "" {
			continue
		}
		project := projects[key]
		if project == nil {
			configPath := firstConfigPath(container.Labels["com.docker.compose.project.config_files"])
			if configPath == "" {
				continue
			}
			resolved, resolveErr := s.guard.ResolveComposeFile(configPath)
			// A Compose project label alone is not enough: NAS applications often
			// attach these labels to generated containers without leaving a
			// manageable Compose file. Keep those containers on the Containers page,
			// but do not present them as Compose projects.
			if resolveErr != nil {
				continue
			}
			project = &model.Project{Key: key, Name: key, Status: "not-running", UpdateStatus: "unknown", ConfigFile: resolved, WorkingDir: filepath.Dir(resolved), DiscoverySource: "labels+file", Editable: true, Containers: []model.Container{}}
			projects[key] = project
			projectImages[key] = map[string]struct{}{}
		}
		project.Containers = append(project.Containers, container)
		if projectImages[key] == nil {
			projectImages[key] = map[string]struct{}{}
		}
		projectImages[key][canonicalImageRef(container.Image)] = struct{}{}
	}
	result := make([]model.Project, 0, len(projects))
	webConfigs, webErr := s.store.WebAccess(ctx)
	if webErr != nil {
		return nil, webErr
	}
	cfg := s.currentConfig()
	updateStatuses := s.updateStatusSnapshot()
	for _, project := range projects {
		enrichProject(project, cfg.NASIP, cfg.DefaultScheme)
		if webCfg, ok := webConfigs[project.Key]; ok {
			project.InternalURL = access.ResolveSaved(project.Containers, cfg.NASIP, webCfg)
		}
		project.UpdateStatus, project.UpdateCount = summarizeProjectUpdates(projectImages[project.Key], updateStatuses)
		result = append(result, *project)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	return result, nil
}

// filterNestedProjects prevents stale installer/export Compose files from
// becoming cards. A nested file is kept only when it represents a distinct
// Docker Compose project; a top-level file with the same key always wins.
// RemovalInventory intentionally still scans nested files so image/volume
// deletion remains conservative.
func filterNestedProjects(files []compose.DiscoveredProject, containers []model.Container) []compose.DiscoveredProject {
	topLevelKeys := make(map[string]struct{}, len(files))
	containerProjects := make(map[string]struct{}, len(containers))
	for _, file := range files {
		if !file.Nested {
			topLevelKeys[file.Key] = struct{}{}
		}
	}
	for _, container := range containers {
		if key := strings.TrimSpace(container.Project); key != "" {
			containerProjects[key] = struct{}{}
		}
	}
	filtered := make([]compose.DiscoveredProject, 0, len(files))
	for _, file := range files {
		if file.Nested {
			if _, exists := topLevelKeys[file.Key]; exists {
				continue
			}
			if _, exists := containerProjects[file.Key]; !exists {
				continue
			}
		}
		filtered = append(filtered, file)
	}
	return filtered
}

func (s *Service) Overview(ctx context.Context) (model.SystemInfo, error) {
	if s.config.DemoMode {
		projects := demoProjects(s.config.NASIP)
		return model.SystemInfo{DockerAvailable: true, DockerVersion: "demo", CPUs: 8, CPUPercent: 8.2, MemoryUsed: 5800000000, MemoryTotal: 16000000000, ContainersRun: 37, ContainersTotal: 42, Images: 68, Projects: len(projects), Reclaimable: 12600000000}, nil
	}
	info, infoErr := s.docker.Info(ctx)
	projects, projectErr := s.Projects(ctx)
	if infoErr != nil {
		return model.SystemInfo{DockerAvailable: false, Projects: len(projects)}, infoErr
	}
	info.Projects = len(projects)
	for _, project := range projects {
		info.CPUPercent += project.CPUPercent
		info.MemoryUsed += project.MemoryBytes
	}
	return info, projectErr
}

func (s *Service) Containers(ctx context.Context) ([]model.Container, error) {
	if s.config.DemoMode {
		var result []model.Container
		for _, project := range demoProjects(s.config.NASIP) {
			result = append(result, project.Containers...)
		}
		return result, nil
	}
	items, err := s.docker.Containers(ctx)
	if err != nil {
		return nil, err
	}
	s.sampleStats(ctx, items)
	s.enrichContainerUpdates(items)
	return items, nil
}

func (s *Service) Project(ctx context.Context, key string) (model.Project, error) {
	projects, err := s.projects(ctx, false)
	if err != nil && len(projects) == 0 {
		return model.Project{}, err
	}
	for _, project := range projects {
		if project.Key == key {
			return project, nil
		}
	}
	return model.Project{}, fmt.Errorf("project %q not found", key)
}

func (s *Service) ProjectAction(ctx context.Context, key, action, service string) (string, error) {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return "演示模式未执行真实操作", nil
	}
	project, err := s.Project(ctx, key)
	if err != nil {
		return "", err
	}
	if project.ConfigFile == "" {
		return "", errors.New("project has no validated Compose file")
	}
	output, err := s.runner.Run(ctx, project.Key, project.ConfigFile, action, service, 0)
	result := "success"
	if err != nil {
		result = "failed"
	}
	_ = s.store.Audit(ctx, "compose."+action, "project", key, result, output)
	return output, err
}

func (s *Service) ProjectLogs(ctx context.Context, key, service string, tail int) (string, error) {
	if s.config.DemoMode {
		return "2026-09-19T10:00:00Z service ready\n2026-09-19T10:00:01Z health check passed\n", nil
	}
	project, err := s.Project(ctx, key)
	if err != nil {
		return "", err
	}
	return s.runner.Run(ctx, project.Key, project.ConfigFile, "logs", service, tail)
}

func (s *Service) File(ctx context.Context, key string) (compose.FileContent, error) {
	project, err := s.Project(ctx, key)
	if err != nil {
		return compose.FileContent{}, err
	}
	if s.config.DemoMode {
		content := "services:\n  web:\n    image: nginx:1.27\n    restart: unless-stopped\n    ports:\n      - 8080:80\n"
		return compose.FileContent{Path: "/compose/" + key + "/compose.yaml", Content: content, SHA256: "demo"}, nil
	}
	return s.editor.Read(project.ConfigFile)
}

func (s *Service) ValidateFile(ctx context.Context, key, content string) (string, string, error) {
	current, err := s.File(ctx, key)
	if err != nil {
		return "", "", err
	}
	if s.config.DemoMode {
		return "", "--- before\n+++ after\n", nil
	}
	output, err := s.editor.Validate(ctx, key, current.Path, content)
	if err != nil {
		return output, "", err
	}
	diff, err := s.editor.Diff(current.Path, content)
	return output, diff, err
}

func (s *Service) SaveFile(ctx context.Context, key, content, baseSHA string, apply bool) (compose.SaveResult, error) {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return compose.SaveResult{}, errors.New("demo mode is read-only")
	}
	project, err := s.Project(ctx, key)
	if err != nil {
		return compose.SaveResult{}, err
	}
	result, err := s.editor.Save(ctx, key, project.ConfigFile, content, baseSHA, apply)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "compose.save", "project", key, status, fmt.Sprintf("apply=%t", apply))
	return result, err
}

func (s *Service) Versions(ctx context.Context, key string) ([]model.ComposeVersion, error) {
	return s.store.Versions(ctx, key)
}

func (s *Service) VersionContent(ctx context.Context, key string, id int64) (compose.VersionContent, error) {
	if s.config.DemoMode {
		return compose.VersionContent{}, errors.New("demo mode has no version backup files")
	}
	return s.editor.ReadVersion(ctx, key, id)
}

func (s *Service) Restore(ctx context.Context, key string, id int64, baseSHA string, apply bool) (compose.SaveResult, error) {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return compose.SaveResult{}, errors.New("demo mode is read-only")
	}
	result, err := s.editor.Restore(ctx, key, id, baseSHA, apply)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "compose.restore", "project", key, status, fmt.Sprintf("version=%d apply=%t", id, apply))
	return result, err
}

func (s *Service) WorkspaceRoots() []compose.WorkspaceRoot {
	return s.workspace.Roots()
}

func (s *Service) WorkspaceEntries(rootID int, path string) ([]compose.WorkspaceEntry, error) {
	if s.config.DemoMode {
		return []compose.WorkspaceEntry{}, nil
	}
	return s.workspace.List(rootID, path)
}

func (s *Service) WorkspaceFile(rootID int, path string) (compose.WorkspaceFile, error) {
	if s.config.DemoMode {
		return compose.WorkspaceFile{}, errors.New("demo mode is read-only")
	}
	return s.workspace.ReadFile(rootID, path)
}

func (s *Service) SaveWorkspaceFile(ctx context.Context, rootID int, path, content, baseSHA string) (compose.WorkspaceFile, error) {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return compose.WorkspaceFile{}, errors.New("demo mode is read-only")
	}
	result, err := s.workspace.SaveFile(ctx, rootID, path, content, baseSHA)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "workspace.save", "file", fmt.Sprintf("root-%d:%s", rootID, path), status, "")
	return result, err
}

func (s *Service) CreateWorkspaceDirectory(ctx context.Context, rootID int, path string) error {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return errors.New("demo mode is read-only")
	}
	err := s.workspace.CreateDirectory(rootID, path)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "workspace.mkdir", "directory", fmt.Sprintf("root-%d:%s", rootID, path), status, "")
	return err
}

func (s *Service) CreateProject(ctx context.Context, rootID int, directory, name, content string, apply bool) (compose.CreatedProject, error) {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return compose.CreatedProject{}, errors.New("demo mode is read-only")
	}
	result, err := s.workspace.CreateProject(ctx, rootID, directory, name, content, apply)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "compose.create", "project", name, status, fmt.Sprintf("root=%d directory=%s apply=%t", rootID, directory, apply))
	return result, err
}

func (s *Service) ContainerAction(ctx context.Context, id, action string) error {
	defer s.invalidateReadCaches()
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if s.config.DemoMode {
		return nil
	}
	err := s.docker.ContainerAction(ctx, id, action)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "container."+action, "container", id, status, "")
	return err
}

func (s *Service) ContainerLogs(ctx context.Context, id string, tail int) (string, error) {
	if s.config.DemoMode {
		return "2026-09-19T10:00:00Z container started\n2026-09-19T10:00:01Z health check passed\n", nil
	}
	return s.docker.ContainerLogs(ctx, id, tail)
}

func (s *Service) Images(ctx context.Context) ([]model.ImageReference, error) {
	return s.images(ctx, true)
}

func (s *Service) images(ctx context.Context, display bool) ([]model.ImageReference, error) {
	if s.config.DemoMode {
		return demoImages(), nil
	}
	images, err := s.docker.Images(ctx)
	if err != nil {
		return nil, err
	}
	containers, containersErr := s.docker.Containers(ctx)
	var projects []compose.DiscoveredProject
	var scanErr error
	if display {
		projects, scanErr = s.discovery.CachedScan(ctx)
	} else {
		projects, scanErr = s.discovery.Scan(ctx)
	}
	// Incomplete reference data must never authorize deletion.
	if !display && (containersErr != nil || scanErr != nil) {
		return nil, errors.Join(containersErr, scanErr)
	}
	for index := range images {
		image := &images[index]
		normalizeImageReferences(image)
		s.updateMu.RLock()
		if cached, ok := s.updateMap[canonicalImageRef(image.Repository+":"+image.Tag)]; ok {
			image.UpdateStatus = cached
		}
		s.updateMu.RUnlock()
		for _, container := range containers {
			if container.ImageID != image.ID {
				continue
			}
			if container.State == "running" {
				image.RunningReferences = append(image.RunningReferences, container.Name)
			} else {
				image.StoppedReferences = append(image.StoppedReferences, container.Name)
			}
		}
		ref := image.Repository + ":" + image.Tag
		for _, project := range projects {
			for _, composeImage := range project.Images {
				if imageRefEqual(ref, composeImage) {
					image.ComposeReferences = append(image.ComposeReferences, project.Name)
				}
			}
		}
		classifyImage(image)
	}
	return images, nil
}

func (s *Service) DeleteImage(ctx context.Context, id string) error {
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	images, err := s.images(ctx, false)
	if err != nil {
		return err
	}
	found := false
	running := map[string]struct{}{}
	stopped := map[string]struct{}{}
	compose := map[string]struct{}{}
	for _, image := range images {
		if image.ID != id {
			continue
		}
		found = true
		for _, value := range image.RunningReferences {
			running[value] = struct{}{}
		}
		for _, value := range image.StoppedReferences {
			stopped[value] = struct{}{}
		}
		for _, value := range image.ComposeReferences {
			compose[value] = struct{}{}
		}
	}
	if !found {
		return ErrImageNotFound
	}
	if len(running)+len(stopped)+len(compose) > 0 {
		return fmt.Errorf("%w: running=%d stopped=%d compose=%d", ErrImageReferenced, len(running), len(stopped), len(compose))
	}
	if s.config.DemoMode {
		return errors.New("demo mode is read-only")
	}
	err = s.docker.DeleteImage(ctx, id)
	status := "success"
	if err != nil {
		status = "failed"
	}
	_ = s.store.Audit(ctx, "image.delete", "image", id, status, "reference counts rechecked across all tags")
	return err
}

func (s *Service) UpdateCheckStatus() UpdateCheckStatus {
	cfg := s.currentConfig()
	s.updateCheckMu.Lock()
	checking := s.checkingUpdates
	s.updateCheckMu.Unlock()
	s.updateMu.RLock()
	last := s.lastUpdateCheck
	s.updateMu.RUnlock()
	result := UpdateCheckStatus{
		Checking:      checking,
		CheckTime:     cfg.UpdateCheckTime,
		CheckTimezone: cfg.UpdateCheckTimezone,
	}
	if !last.IsZero() {
		copyLast := last
		result.LastCheckedAt = &copyLast
	}
	return result
}

func (s *Service) CheckImageUpdates(ctx context.Context) ([]model.ImageReference, error) {
	s.updateCheckMu.Lock()
	if s.checkingUpdates {
		s.updateCheckMu.Unlock()
		return nil, ErrUpdateCheckRunning
	}
	s.checkingUpdates = true
	s.updateCheckMu.Unlock()
	defer func() {
		s.updateCheckMu.Lock()
		s.checkingUpdates = false
		s.updateCheckMu.Unlock()
	}()

	images, err := s.Images(ctx)
	if err != nil {
		return nil, err
	}
	if s.config.DemoMode {
		now := time.Now().UTC()
		s.updateMu.Lock()
		s.lastUpdateCheck = now
		s.updateMu.Unlock()
		return images, nil
	}
	mirrors, _ := s.docker.RegistryMirrors(ctx)
	semaphore := make(chan struct{}, 12)
	var wait sync.WaitGroup
	for index := range images {
		if images[index].Repository == "<none>" {
			continue
		}
		wait.Add(1)
		go func(index int) {
			defer wait.Done()
			select {
			case semaphore <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-semaphore }()
			remoteDigests, digestErr := s.checker.Digests(ctx, images[index].Repository+":"+images[index].Tag, mirrors...)
			if digestErr != nil || len(remoteDigests) == 0 {
				images[index].UpdateStatus = "unknown"
				return
			}
			local := images[index].Digest
			if marker := strings.LastIndex(local, "@"); marker >= 0 {
				local = local[marker+1:]
			}
			if local == "" {
				images[index].UpdateStatus = "unknown"
				return
			}
			matched := false
			for _, remote := range remoteDigests {
				if local == remote {
					matched = true
					break
				}
			}
			if matched {
				images[index].UpdateStatus = "current"
			} else {
				images[index].UpdateStatus = "available"
			}
		}(index)
	}
	wait.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	now := time.Now().UTC()
	nextStatuses := make(map[string]string, len(images))
	s.updateMu.Lock()
	for _, image := range images {
		if image.Repository == "<none>" {
			continue
		}
		ref := canonicalImageRef(image.Repository + ":" + image.Tag)
		s.updateMap[ref] = image.UpdateStatus
		nextStatuses[ref] = image.UpdateStatus
	}
	s.lastUpdateCheck = now
	s.updateMu.Unlock()
	if s.store != nil {
		_ = s.store.SaveImageUpdateStatuses(context.Background(), nextStatuses, now, true)
	}
	available, current, unknown := 0, 0, 0
	for _, image := range images {
		switch image.UpdateStatus {
		case "available":
			available++
		case "current":
			current++
		default:
			unknown++
		}
	}
	if s.store != nil {
		_ = s.store.Audit(ctx, "image.update-check", "images", "all", "success", fmt.Sprintf("available=%d current=%d unknown=%d", available, current, unknown))
	}
	return images, nil
}

func (s *Service) enrichContainerUpdates(containers []model.Container) {
	statuses := s.updateStatusSnapshot()
	for index := range containers {
		status, ok := statuses[canonicalImageRef(containers[index].Image)]
		if !ok {
			status = "unknown"
		}
		containers[index].UpdateStatus = status
	}
}

func (s *Service) markUpdatedImagesCurrent(projectKey, service string, containers []model.Container) {
	references := make(map[string]struct{})
	for _, container := range containers {
		if container.Project != projectKey || (service != "" && container.Service != service) {
			continue
		}
		if reference := canonicalImageRef(container.Image); reference != "" {
			references[reference] = struct{}{}
		}
	}
	if len(references) == 0 {
		return
	}
	updated := make(map[string]string, len(references))
	s.updateMu.Lock()
	for reference := range references {
		s.updateMap[reference] = "current"
		updated[reference] = "current"
	}
	s.updateMu.Unlock()
	if s.store != nil {
		_ = s.store.SaveImageUpdateStatuses(context.Background(), updated, time.Now().UTC(), false)
	}
}

var ErrUpdateAlreadyRunning = errors.New("update task is already running")

type UpdateOptions struct {
	Project          string            `json:"project"`
	Service          string            `json:"service"`
	ImageOverrides   map[string]string `json:"imageOverrides,omitempty"`
	CleanupOldImages bool              `json:"cleanupOldImages,omitempty"`
}

func (s *Service) StartUpdate(ctx context.Context, key, service string) (model.UpdateTask, error) {
	return s.StartUpdateWithOptions(ctx, UpdateOptions{Project: key, Service: service})
}

func (s *Service) StartUpdateWithOptions(ctx context.Context, opts UpdateOptions) (model.UpdateTask, error) {
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	key := strings.TrimSpace(opts.Project)
	service := strings.TrimSpace(opts.Service)
	project, err := s.Project(ctx, key)
	if err != nil {
		return model.UpdateTask{}, err
	}
	if project.ConfigFile == "" && !s.config.DemoMode {
		return model.UpdateTask{}, errors.New("Compose file path is unavailable")
	}
	if len(opts.ImageOverrides) > 0 && !s.config.DemoMode {
		if s.editor == nil {
			return model.UpdateTask{}, errors.New("Compose editor is unavailable")
		}
		if _, changed, rewriteErr := s.editor.UpdateImages(ctx, project.Key, project.ConfigFile, opts.ImageOverrides); rewriteErr != nil {
			return model.UpdateTask{}, rewriteErr
		} else if changed {
			s.invalidateReadCaches()
			if s.store != nil {
				_ = s.store.Audit(ctx, "compose.image-tag-update", "project", key, "success", fmt.Sprintf("services=%d", len(opts.ImageOverrides)))
			}
		}
	}
	id, task, err := s.enqueueUpdateTask(key, service)
	if err != nil {
		return model.UpdateTask{}, err
	}
	go s.runUpdateTask(id, key, opts.CleanupOldImages)
	return task, nil
}

func (s *Service) StartBatchUpdate(ctx context.Context, projectKeys []string, cleanupOldImages bool) ([]model.UpdateTask, error) {
	s.removalGate.RLock()
	defer s.removalGate.RUnlock()
	if len(projectKeys) == 0 {
		return nil, errors.New("请至少选择一个需要更新的项目")
	}
	if len(projectKeys) > 50 {
		return nil, errors.New("单次批量更新最多选择 50 个项目")
	}
	projects, err := s.projects(ctx, false)
	if err != nil && len(projects) == 0 {
		return nil, err
	}
	validProjects := make(map[string]model.Project, len(projects))
	for _, project := range projects {
		validProjects[project.Key] = project
	}
	seen := map[string]bool{}
	queued := make([]model.UpdateTask, 0, len(projectKeys))
	type pendingRun struct {
		id, key string
	}
	runs := make([]pendingRun, 0, len(projectKeys))
	for _, rawKey := range projectKeys {
		key := strings.TrimSpace(rawKey)
		if key == "" || seen[key] {
			continue
		}
		seen[key] = true
		project, ok := validProjects[key]
		if !ok || (project.ConfigFile == "" && !s.config.DemoMode) {
			continue
		}
		id, task, enqueueErr := s.enqueueUpdateTask(key, "")
		if enqueueErr != nil {
			continue
		}
		queued = append(queued, task)
		runs = append(runs, pendingRun{id: id, key: key})
	}
	if len(queued) == 0 {
		return nil, errors.New("所选项目均已在更新中或缺少有效的 Compose 文件")
	}
	// Run batch items strictly sequentially to keep NAS memory and bandwidth bounded.
	go func() {
		for _, item := range runs {
			if s.isTaskAlreadyFinished(item.id) {
				continue
			}
			s.runUpdateTask(item.id, item.key, cleanupOldImages)
		}
	}()
	return queued, nil
}

func (s *Service) enqueueUpdateTask(key, service string) (string, model.UpdateTask, error) {
	id, err := updateTaskID()
	if err != nil {
		return "", model.UpdateTask{}, err
	}
	now := time.Now().UTC()
	task := &model.UpdateTask{ID: id, Project: key, Service: service, Status: "queued", Stage: "queued", Progress: 0, Message: "等待开始", Output: []string{}, CreatedAt: now, UpdatedAt: now}
	s.taskMu.Lock()
	if _, exists := s.activeUpdates[key]; exists {
		s.taskMu.Unlock()
		return "", model.UpdateTask{}, ErrUpdateAlreadyRunning
	}
	s.pruneUpdateTasksLocked(100)
	s.updateTasks[id] = task
	s.activeUpdates[key] = id
	result := cloneUpdateTask(task)
	s.taskMu.Unlock()
	return id, result, nil
}

func (s *Service) isTaskAlreadyFinished(id string) bool {
	s.taskMu.RLock()
	defer s.taskMu.RUnlock()
	task := s.updateTasks[id]
	return task == nil || (task.Status != "queued" && task.Status != "running")
}

func (s *Service) CancelUpdateTask(id string) error {
	s.taskMu.Lock()
	cancel, hasCancel := s.taskCancels[id]
	task := s.updateTasks[id]
	if task == nil || (task.Status != "queued" && task.Status != "running") {
		s.taskMu.Unlock()
		return ErrUpdateTaskNotActive
	}
	if !hasCancel {
		// Task is still queued (e.g. waiting in a batch queue) and has not started yet.
		now := time.Now().UTC()
		task.Status, task.Stage, task.Message, task.Error = "failed", "failed", "更新已取消", "用户取消了排队中的更新任务"
		task.UpdatedAt, task.FinishedAt = now, &now
		delete(s.activeUpdates, task.Project)
		s.taskMu.Unlock()
		return nil
	}
	task.Message = "正在取消更新…"
	task.UpdatedAt = time.Now().UTC()
	s.taskMu.Unlock()
	cancel()
	return nil
}

func (s *Service) CancelAllUpdateTasks() {
	s.taskMu.RLock()
	cancels := make([]context.CancelFunc, 0, len(s.taskCancels))
	for _, cancel := range s.taskCancels {
		cancels = append(cancels, cancel)
	}
	s.taskMu.RUnlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (s *Service) UpdateTasks() []model.UpdateTask {
	s.taskMu.RLock()
	result := make([]model.UpdateTask, 0, len(s.updateTasks))
	for _, task := range s.updateTasks {
		result = append(result, cloneUpdateTask(task))
	}
	s.taskMu.RUnlock()
	sort.Slice(result, func(i, j int) bool { return result[i].CreatedAt.After(result[j].CreatedAt) })
	return result
}

func (s *Service) runUpdateTask(id, taskKey string, cleanupOldImages bool) {
	defer s.invalidateReadCaches()
	timeout := s.operationTimeout() * 3
	if timeout <= 0 {
		timeout = 6 * time.Minute
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	s.taskMu.Lock()
	if s.taskCancels == nil {
		s.taskCancels = map[string]context.CancelFunc{}
	}
	s.taskCancels[id] = cancel
	s.taskMu.Unlock()
	defer func() {
		cancel()
		s.taskMu.Lock()
		delete(s.taskCancels, id)
		s.taskMu.Unlock()
	}()
	s.setUpdateTask(id, "running", "pulling", 8, "正在下载镜像", "")
	if s.config.DemoMode {
		select {
		case <-ctx.Done():
			s.finishUpdateTask(id, taskKey, "failed", "failed", 8, "更新已取消", "用户取消了更新任务")
			return
		case <-time.After(150 * time.Millisecond):
		}
		s.appendUpdateTaskOutput(id, "演示模式：镜像下载完成")
		s.setUpdateTask(id, "running", "applying", 72, "正在重新创建容器", "")
		select {
		case <-ctx.Done():
			s.finishUpdateTask(id, taskKey, "failed", "failed", 72, "更新已取消", "用户取消了更新任务")
			return
		case <-time.After(150 * time.Millisecond):
		}
		if cleanupOldImages {
			s.appendUpdateTaskOutput(id, "演示模式：已跳过旧镜像清理")
		}
		s.finishUpdateTask(id, taskKey, "success", "completed", 100, "更新完成", "")
		return
	}

	task := s.updateTask(id)
	project, err := s.Project(ctx, task.Project)
	if err != nil {
		s.finishUpdateTask(id, taskKey, "failed", "failed", task.Progress, "更新失败", err.Error())
		return
	}
	beforeContainers, _ := s.docker.Containers(ctx)
	beforeImages, _ := s.docker.Images(ctx)
	output, updateErr := s.runner.RunWithProgress(ctx, task.Project, project.ConfigFile, "pull", task.Service, 0, func(line string) { s.appendUpdateTaskOutput(id, line) })
	if updateErr == nil {
		s.setUpdateTask(id, "running", "applying", 72, "正在重新创建容器", "")
		output, updateErr = s.runner.RunWithProgress(ctx, task.Project, project.ConfigFile, "apply", task.Service, 0, func(line string) { s.appendUpdateTaskOutput(id, line) })
	}
	var afterContainers []model.Container
	var afterImages []model.ImageReference
	if updateErr == nil {
		s.setUpdateTask(id, "running", "checking", 92, "正在检查容器状态", "")
		var containersErr, imagesErr error
		afterContainers, containersErr = s.docker.Containers(ctx)
		afterImages, imagesErr = s.docker.Images(ctx)
		if containersErr != nil || imagesErr != nil {
			updateErr = errors.Join(containersErr, imagesErr)
		} else {
			s.markUpdatedImagesCurrent(task.Project, task.Service, afterContainers)
		}
	}
	if updateErr != nil {
		statusMessage := "更新失败"
		errText := publicTaskError(updateErr)
		if errors.Is(ctx.Err(), context.Canceled) {
			statusMessage = "更新已取消"
			errText = "用户取消了更新任务"
		}
		oldImage, oldDigest := updateSnapshot(task.Project, task.Service, beforeContainers, beforeImages)
		record := model.UpdateRecord{Project: task.Project, Service: task.Service, OldImage: oldImage, OldDigest: oldDigest, Status: "failed", Error: sanitizeError(errText + " " + output)}
		_, _ = s.store.AddUpdate(context.Background(), record)
		s.finishUpdateTask(id, taskKey, "failed", "failed", s.updateTask(id).Progress, statusMessage, errText)
		return
	}
	records := buildUpdateRecords(task.Project, task.Service, beforeContainers, beforeImages, afterContainers, afterImages)
	for _, record := range records {
		if _, err := s.store.AddUpdate(context.Background(), record); err != nil {
			s.finishUpdateTask(id, taskKey, "failed", "failed", 96, "更新记录保存失败", publicTaskError(err))
			return
		}
	}
	if cleanupOldImages {
		s.cleanupReplacedImages(ctx, id, task.Project, task.Service, beforeContainers, afterContainers)
	}
	s.finishUpdateTask(id, taskKey, "success", "completed", 100, "更新完成", "")
}

func (s *Service) cleanupReplacedImages(ctx context.Context, taskID, projectKey, service string, beforeContainers, afterContainers []model.Container) {
	afterIDs := make(map[string]bool)
	for _, c := range afterContainers {
		if c.Project == projectKey && (service == "" || c.Service == service) && c.ImageID != "" {
			afterIDs[c.ImageID] = true
		}
	}
	seen := make(map[string]bool)
	for _, c := range beforeContainers {
		if c.Project != projectKey || (service != "" && c.Service != service) {
			continue
		}
		if c.ImageID == "" || afterIDs[c.ImageID] || seen[c.ImageID] {
			continue
		}
		seen[c.ImageID] = true
		if err := s.DeleteImage(ctx, c.ImageID); err != nil {
			s.appendUpdateTaskOutput(taskID, fmt.Sprintf("旧镜像 %s 已保留（%s）", dockerapi.ShortID(c.ImageID), err.Error()))
		} else {
			s.appendUpdateTaskOutput(taskID, fmt.Sprintf("已安全清理替换下的旧镜像 %s", dockerapi.ShortID(c.ImageID)))
		}
	}
}

func (s *Service) setUpdateTask(id, status, stage string, progress int, message, taskError string) {
	s.taskMu.Lock()
	defer s.taskMu.Unlock()
	if task := s.updateTasks[id]; task != nil {
		task.Status, task.Stage, task.Progress, task.Message, task.Error = status, stage, progress, message, sanitizeTaskLine(taskError)
		task.UpdatedAt = time.Now().UTC()
	}
}

func (s *Service) finishUpdateTask(id, taskKey, status, stage string, progress int, message, taskError string) {
	now := time.Now().UTC()
	s.taskMu.Lock()
	if task := s.updateTasks[id]; task != nil {
		task.Status, task.Stage, task.Progress, task.Message, task.Error = status, stage, progress, message, sanitizeTaskLine(taskError)
		task.UpdatedAt, task.FinishedAt = now, &now
	}
	delete(s.activeUpdates, taskKey)
	s.taskMu.Unlock()
}

func (s *Service) appendUpdateTaskOutput(id, line string) {
	line = sanitizeTaskLine(line)
	if line == "" {
		return
	}
	s.taskMu.Lock()
	if task := s.updateTasks[id]; task != nil {
		task.Output = append(task.Output, line)
		if len(task.Output) > 300 {
			task.Output = append([]string(nil), task.Output[len(task.Output)-300:]...)
		}
		task.UpdatedAt = time.Now().UTC()
	}
	s.taskMu.Unlock()
}

func (s *Service) updateTask(id string) model.UpdateTask {
	s.taskMu.RLock()
	defer s.taskMu.RUnlock()
	if task := s.updateTasks[id]; task != nil {
		return cloneUpdateTask(task)
	}
	return model.UpdateTask{}
}

func (s *Service) pruneUpdateTasksLocked(limit int) {
	if len(s.updateTasks) < limit {
		return
	}
	var oldest *model.UpdateTask
	for _, task := range s.updateTasks {
		if task.Status == "queued" || task.Status == "running" {
			continue
		}
		if oldest == nil || task.CreatedAt.Before(oldest.CreatedAt) {
			oldest = task
		}
	}
	if oldest != nil {
		delete(s.updateTasks, oldest.ID)
	}
}

func cloneUpdateTask(task *model.UpdateTask) model.UpdateTask {
	result := *task
	if len(task.Output) == 0 {
		result.Output = []string{}
	} else {
		result.Output = append([]string(nil), task.Output...)
	}
	return result
}

func updateTaskID() (string, error) {
	raw := make([]byte, 12)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("generate update task id: %w", err)
	}
	return hex.EncodeToString(raw), nil
}

var taskANSI = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)
var taskSecret = regexp.MustCompile(`(?i)(token|password|secret|authorization)=\S+`)

func sanitizeTaskLine(value string) string {
	value = taskANSI.ReplaceAllString(value, "")
	value = taskSecret.ReplaceAllString(value, "$1=[已隐藏]")
	value = strings.Map(func(r rune) rune {
		if r == '\t' || r >= 32 {
			return r
		}
		return -1
	}, value)
	value = strings.TrimSpace(value)
	return truncateUTF8(value, 500)
}

func truncateUTF8(value string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= maxRunes {
		return value
	}
	return string(runes[:maxRunes])
}

func publicTaskError(err error) string {
	if err == nil {
		return ""
	}
	return sanitizeTaskLine(err.Error())
}

func (s *Service) Updates(ctx context.Context) ([]model.UpdateRecord, error) {
	return s.store.Updates(ctx)
}

func (s *Service) Settings(ctx context.Context) (map[string]any, error) {
	values, err := s.store.Settings(ctx)
	if err != nil {
		return nil, err
	}
	cfg := s.currentConfig()
	defaults := map[string]any{
		"dockerHost":              cfg.DockerHost,
		"composeRoots":            strings.Join(cfg.ComposeRoots, ","),
		"nasIP":                   cfg.NASIP,
		"defaultScheme":           cfg.DefaultScheme,
		"externalURL":             "",
		"proxyURL":                cfg.ProxyURL,
		"operationTimeoutMinutes": int(s.operationTimeout() / time.Minute),
		"density":                 "compact",
		"updateCheckTime":         cfg.UpdateCheckTime,
		"updateCheckTimezone":     cfg.UpdateCheckTimezone,
	}
	for key, fallback := range defaults {
		if _, exists := values[key]; !exists {
			values[key] = fallback
		}
	}
	return values, nil
}

func (s *Service) PutSettings(ctx context.Context, values map[string]any) error {
	allowed := map[string]bool{"dockerHost": true, "composeRoots": true, "nasIP": true, "updateInterval": true, "defaultScheme": true, "externalURL": true, "density": true, "proxyURL": true, "operationTimeoutMinutes": true}
	for key := range values {
		if !allowed[key] {
			return fmt.Errorf("%w: unsupported setting %q", ErrInvalidSetting, key)
		}
	}
	if raw, ok := values["dockerHost"]; ok {
		host, isStr := raw.(string)
		host = strings.TrimSpace(host)
		if !isStr || host == "" || !(strings.HasPrefix(host, "unix://") || strings.HasPrefix(host, "tcp://") || strings.HasPrefix(host, "http://") || strings.HasPrefix(host, "https://")) {
			return fmt.Errorf("%w: Docker Socket 地址必须以 unix://、tcp://、http:// 或 https:// 开头", ErrInvalidSetting)
		}
		values["dockerHost"] = host
	}
	if raw, ok := values["composeRoots"]; ok {
		rootsStr, isStr := raw.(string)
		if !isStr {
			return fmt.Errorf("%w: Compose 扫描目录格式无效", ErrInvalidSetting)
		}
		parts := strings.Split(rootsStr, ",")
		cleaned := make([]string, 0, len(parts))
		for _, part := range parts {
			if p := strings.TrimSpace(part); p != "" {
				cleaned = append(cleaned, p)
			}
		}
		if len(cleaned) == 0 {
			return fmt.Errorf("%w: 至少需要配置一个 Compose 扫描目录", ErrInvalidSetting)
		}
		values["composeRoots"] = strings.Join(cleaned, ",")
	}
	newNASIP := ""
	hasNASIP := false
	if raw, ok := values["nasIP"]; ok {
		ipStr, isStr := raw.(string)
		ipStr = strings.TrimSpace(ipStr)
		if !isStr || net.ParseIP(ipStr) == nil {
			return fmt.Errorf("%w: NAS 内网 IP 必须是有效的 IPv4 或 IPv6 地址", ErrInvalidSetting)
		}
		values["nasIP"] = ipStr
		newNASIP = ipStr
		hasNASIP = true
	}
	newScheme := ""
	hasScheme := false
	if raw, ok := values["defaultScheme"]; ok {
		schemeStr, isStr := raw.(string)
		if !isStr || (schemeStr != "http" && schemeStr != "https") {
			return fmt.Errorf("%w: 默认协议只能为 http 或 https", ErrInvalidSetting)
		}
		newScheme = schemeStr
		hasScheme = true
	}
	if raw, ok := values["externalURL"]; ok {
		extStr, isStr := raw.(string)
		if !isStr {
			return fmt.Errorf("%w: 外网 URL 格式无效", ErrInvalidSetting)
		}
		extStr = strings.TrimSpace(extStr)
		if extStr != "" {
			parsed, err := url.ParseRequestURI(extStr)
			if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
				return fmt.Errorf("%w: 外网 URL 必须是有效的 http:// 或 https:// 地址", ErrInvalidSetting)
			}
		}
		values["externalURL"] = extStr
	}
	if raw, ok := values["density"]; ok {
		densityStr, isStr := raw.(string)
		if !isStr || (densityStr != "compact" && densityStr != "comfortable") {
			return fmt.Errorf("%w: 页面紧凑度只能为 compact 或 comfortable", ErrInvalidSetting)
		}
	}
	proxyURL, hasProxy := values["proxyURL"]
	if hasProxy {
		proxyString, ok := proxyURL.(string)
		if !ok {
			return fmt.Errorf("%w: 代理地址格式无效", ErrInvalidSetting)
		}
		if _, err := update.ParseProxyURL(proxyString); err != nil {
			return fmt.Errorf("%w: %v", ErrInvalidSetting, err)
		}
		values["proxyURL"] = strings.TrimSpace(proxyString)
	}
	timeoutValue, hasTimeout := values["operationTimeoutMinutes"]
	timeoutMinutes := 0
	if hasTimeout {
		var ok bool
		timeoutMinutes, ok = numberSetting(timeoutValue)
		if !ok || timeoutMinutes < 2 || timeoutMinutes > 60 {
			return fmt.Errorf("%w: 更新超时必须为 2～60 分钟的整数", ErrInvalidSetting)
		}
	}
	if err := s.store.PutSettings(ctx, values); err != nil {
		return err
	}
	if hasProxy {
		if err := s.checker.SetProxy(values["proxyURL"].(string)); err != nil {
			return err
		}
	}
	if hasTimeout && s.runner != nil {
		s.runner.SetTimeout(time.Duration(timeoutMinutes) * time.Minute)
	}
	if hasNASIP || hasScheme || hasProxy || hasTimeout {
		s.configMu.Lock()
		if hasNASIP {
			s.config.NASIP = newNASIP
		}
		if hasScheme {
			s.config.DefaultScheme = newScheme
		}
		if hasProxy {
			s.config.ProxyURL = values["proxyURL"].(string)
		}
		if hasTimeout {
			s.config.OperationTimeout = time.Duration(timeoutMinutes) * time.Minute
		}
		s.configMu.Unlock()
		s.invalidateReadCaches()
	}
	return nil
}

func (s *Service) operationTimeout() time.Duration {
	if s.runner != nil && s.runner.Timeout() > 0 {
		return s.runner.Timeout()
	}
	if s.config.OperationTimeout > 0 {
		return s.config.OperationTimeout
	}
	return 15 * time.Minute
}

func numberSetting(value any) (int, bool) {
	switch number := value.(type) {
	case float64:
		return int(number), number == float64(int(number))
	case int:
		return number, true
	default:
		return 0, false
	}
}

func (s *Service) sampleStats(ctx context.Context, containers []model.Container) {
	if s.docker == nil {
		return
	}
	s.sampleContainerStats(ctx, containers, s.docker.Stats)
}

func enrichProject(project *model.Project, nasIP, scheme string) {
	project.Total = len(project.Containers)
	running := 0
	for _, container := range project.Containers {
		project.CPUPercent += container.CPUPercent
		project.MemoryBytes += container.MemoryBytes
		if container.State == "running" {
			running++
			project.Healthy++
		}
	}
	switch {
	case project.Total == 0:
		project.Status = "not-running"
	case running == project.Total:
		project.Status = "running"
	case running == 0:
		project.Status = "stopped"
	default:
		project.Status = "degraded"
	}
}

func firstConfigPath(value string) string {
	if value == "" {
		return ""
	}
	return strings.TrimSpace(strings.Split(value, ",")[0])
}

func imageRefEqual(a, b string) bool {
	return canonicalImageRef(a) == canonicalImageRef(b)
}

func canonicalImageRef(value string) string {
	value = strings.TrimSpace(value)
	if value == "" || value == "<none>" || strings.Contains(value, "@") {
		return value
	}
	parts := strings.Split(value, "/")
	registry := "docker.io"
	if len(parts) > 1 && (strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":") || parts[0] == "localhost") {
		registry = strings.ToLower(parts[0])
		parts = parts[1:]
	}
	last := parts[len(parts)-1]
	tag := "latest"
	if index := strings.LastIndex(last, ":"); index >= 0 {
		tag = last[index+1:]
		parts[len(parts)-1] = last[:index]
	}
	if registry == "docker.io" && len(parts) == 1 {
		parts = append([]string{"library"}, parts...)
	}
	return registry + "/" + strings.ToLower(strings.Join(parts, "/")) + ":" + tag
}

func (s *Service) updateStatusSnapshot() map[string]string {
	s.updateMu.RLock()
	defer s.updateMu.RUnlock()
	result := make(map[string]string, len(s.updateMap))
	for reference, status := range s.updateMap {
		result[reference] = status
	}
	return result
}

func summarizeProjectUpdates(references map[string]struct{}, statuses map[string]string) (string, int) {
	if len(references) == 0 {
		return "unknown", 0
	}
	available, current := 0, 0
	for reference := range references {
		switch statuses[reference] {
		case "available":
			available++
		case "current":
			current++
		}
	}
	if available > 0 {
		return "available", available
	}
	if current == len(references) {
		return "current", 0
	}
	return "unknown", 0
}

func classifyImage(image *model.ImageReference) {
	switch {
	case len(image.RunningReferences) > 0:
		image.Category = "in-use"
	case len(image.ComposeReferences) > 0:
		image.Category = "compose-referenced"
	case image.Repository == "<none>":
		image.Category = "dangling"
		image.Reclaimable = image.Size
	case len(image.StoppedReferences) > 0:
		image.Category = "old-version"
	default:
		image.Category = "unused"
		image.Reclaimable = image.Size
	}
}

func normalizeImageReferences(image *model.ImageReference) {
	if image.RunningReferences == nil {
		image.RunningReferences = []string{}
	}
	if image.StoppedReferences == nil {
		image.StoppedReferences = []string{}
	}
	if image.ComposeReferences == nil {
		image.ComposeReferences = []string{}
	}
}

func sanitizeError(value string) string {
	value = strings.ReplaceAll(value, "\x00", "")
	return truncateUTF8(value, 2048)
}

type serviceImageState struct {
	image  string
	digest string
}

func serviceImageMap(projectKey, service string, containers []model.Container, images []model.ImageReference) map[string]serviceImageState {
	digestByID := make(map[string]string, len(images))
	for _, image := range images {
		if image.Digest != "" {
			digestByID[image.ID] = image.Digest
		}
	}
	result := map[string]serviceImageState{}
	for _, container := range containers {
		if container.Project != projectKey || (service != "" && container.Service != service) {
			continue
		}
		svcKey := container.Service
		if svcKey == "" {
			svcKey = container.Name
		}
		if _, exists := result[svcKey]; exists {
			continue
		}
		digest := digestByID[container.ImageID]
		if digest == "" {
			digest = container.ImageID
		}
		result[svcKey] = serviceImageState{image: container.Image, digest: digest}
	}
	return result
}

func buildUpdateRecords(projectKey, service string, beforeContainers []model.Container, beforeImages []model.ImageReference, afterContainers []model.Container, afterImages []model.ImageReference) []model.UpdateRecord {
	before := serviceImageMap(projectKey, service, beforeContainers, beforeImages)
	after := serviceImageMap(projectKey, service, afterContainers, afterImages)
	keys := make([]string, 0, len(after))
	seen := map[string]bool{}
	for k := range after {
		seen[k] = true
		keys = append(keys, k)
	}
	for k := range before {
		if !seen[k] {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	changed := []model.UpdateRecord{}
	for _, svc := range keys {
		b := before[svc]
		a := after[svc]
		if b.image != a.image || b.digest != a.digest {
			changed = append(changed, model.UpdateRecord{
				Project:   projectKey,
				Service:   svc,
				OldImage:  b.image,
				OldDigest: b.digest,
				NewImage:  a.image,
				NewDigest: a.digest,
				Status:    "success",
			})
		}
	}
	if len(changed) > 0 {
		return changed
	}
	oldImage, oldDigest := updateSnapshot(projectKey, service, beforeContainers, beforeImages)
	newImage, newDigest := updateSnapshot(projectKey, service, afterContainers, afterImages)
	return []model.UpdateRecord{{
		Project:   projectKey,
		Service:   service,
		OldImage:  oldImage,
		OldDigest: oldDigest,
		NewImage:  newImage,
		NewDigest: newDigest,
		Status:    "success",
	}}
}

func updateSnapshot(projectKey, service string, containers []model.Container, images []model.ImageReference) (string, string) {
	states := serviceImageMap(projectKey, service, containers, images)
	if len(states) == 0 {
		return "", ""
	}
	if service != "" {
		if st, ok := states[service]; ok {
			return st.image, st.digest
		}
	}
	keys := make([]string, 0, len(states))
	for k := range states {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	st := states[keys[0]]
	return st.image, st.digest
}
