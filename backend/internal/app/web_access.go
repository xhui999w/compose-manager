package app

import (
	"context"
	"errors"
	"net"

	"github.com/compose-manager/compose-manager/backend/internal/access"
	"github.com/compose-manager/compose-manager/backend/internal/model"
)

func (s *Service) webContainers(ctx context.Context, key string) ([]model.Container, error) {
	if key == "" || len(key) > 256 {
		return nil, errors.New("项目标识无效")
	}
	cfg := s.currentConfig()
	if net.ParseIP(cfg.NASIP) == nil {
		return nil, errors.New("请先在设置中填写 NAS 内网 IP 地址")
	}
	var containers []model.Container
	if cfg.DemoMode {
		for _, p := range demoProjects(cfg.NASIP) {
			containers = append(containers, p.Containers...)
		}
	} else {
		var err error
		containers, err = s.docker.Containers(ctx)
		if err != nil {
			return nil, err
		}
	}
	result := []model.Container{}
	for _, c := range containers {
		if c.Project == key {
			result = append(result, c)
		}
	}
	return result, nil
}

func (s *Service) ProjectWebAccess(ctx context.Context, key string) (access.WebResult, error) {
	if !s.webScanMu.TryLock() {
		return access.WebResult{}, errors.New("另一个网页检测正在进行，请稍后重试")
	}
	defer s.webScanMu.Unlock()
	cfg := s.currentConfig()
	containers, err := s.webContainers(ctx, key)
	if err != nil {
		return access.WebResult{}, err
	}
	configs, err := s.store.WebAccess(ctx)
	if err != nil {
		return access.WebResult{}, err
	}
	var saved *access.WebConfig
	if savedCfg, ok := configs[key]; ok {
		saved = &savedCfg
	}
	candidates := access.Candidates(containers, cfg.NASIP, cfg.DefaultScheme)
	if cfg.DemoMode {
		return access.WebResult{Candidates: candidates, Saved: saved}, nil
	}
	return access.Detect(ctx, candidates, cfg.NASIP, saved), nil
}

func (s *Service) SaveProjectWebAccess(ctx context.Context, key string, webCfg access.WebConfig) error {
	cfg := s.currentConfig()
	if cfg.DemoMode {
		return errors.New("演示模式不能保存设置")
	}
	if err := access.ValidateWebConfig(webCfg); err != nil {
		return err
	}
	containers, err := s.webContainers(ctx, key)
	if err != nil {
		return err
	}
	if access.ResolveSaved(containers, cfg.NASIP, webCfg) == "" {
		return errors.New("端口映射已变化，请重新检测并选择该项目的 TCP 映射端口")
	}
	if err := s.store.PutWebAccess(ctx, key, webCfg); err != nil {
		return err
	}
	return s.store.Audit(ctx, "compose.web-access", "project", key, "success", "默认网页入口已保存")
}

func (s *Service) DeleteProjectWebAccess(ctx context.Context, key string) error {
	cfg := s.currentConfig()
	if cfg.DemoMode {
		return errors.New("演示模式不能修改设置")
	}
	if key == "" || len(key) > 256 {
		return errors.New("项目标识无效")
	}
	if err := s.store.DeleteWebAccess(ctx, key); err != nil {
		return err
	}
	return s.store.Audit(ctx, "compose.web-access-clear", "project", key, "success", "默认网页入口已清除")
}
