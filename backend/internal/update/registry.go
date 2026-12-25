package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

const manifestAccept = "application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.index.v1+json"

var bearerParamPattern = regexp.MustCompile(`([A-Za-z0-9_-]+)=("([^"\\]|\\.)*"|[^,\s]+)`)

type RegistryChecker struct {
	mu     sync.RWMutex
	client *http.Client
}

func NewRegistryChecker(proxyURL ...string) *RegistryChecker {
	checker := &RegistryChecker{client: registryHTTPClient(nil)}
	if len(proxyURL) > 0 {
		_ = checker.SetProxy(proxyURL[0])
	}
	return checker
}

func (c *RegistryChecker) SetProxy(value string) error {
	proxy, err := ParseProxyURL(value)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.client = registryHTTPClient(proxy)
	c.mu.Unlock()
	return nil
}

func ParseProxyURL(value string) (*url.URL, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	parsed, err := url.Parse(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, errors.New("代理地址必须使用 http:// 或 https://，且只能包含主机和端口")
	}
	return parsed, nil
}

func registryHTTPClient(proxy *url.URL) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.MaxIdleConns = 4
	transport.MaxIdleConnsPerHost = 2
	transport.IdleConnTimeout = 15 * time.Second
	if proxy != nil {
		transport.Proxy = http.ProxyURL(proxy)
	}
	return &http.Client{Timeout: 15 * time.Second, Transport: transport}
}

func (c *RegistryChecker) httpClient() *http.Client {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.client
}

func (c *RegistryChecker) Digest(ctx context.Context, image string, dockerHubMirrors ...string) (string, error) {
	digests, err := c.Digests(ctx, image, dockerHubMirrors...)
	if err != nil {
		return "", err
	}
	return digests[0], nil
}

// Digests returns the canonical remote manifest digest and, for multi-arch
// manifest lists / OCI indexes, the matching host-platform child manifest
// digest as well so local RepoDigests match regardless of whether Docker
// recorded the list digest or the platform digest.
func (c *RegistryChecker) Digests(ctx context.Context, image string, dockerHubMirrors ...string) ([]string, error) {
	registry, repository, tag, err := parseReference(image)
	if err != nil {
		return nil, err
	}
	var failures []error
	for _, baseURL := range registryEndpoints(registry, dockerHubMirrors) {
		digests, digestErr := c.digestsFromEndpoint(ctx, baseURL, repository, tag)
		if digestErr == nil && len(digests) > 0 {
			return digests, nil
		}
		if digestErr != nil {
			failures = append(failures, digestErr)
		}
	}
	return nil, errors.Join(failures...)
}

func (c *RegistryChecker) digestsFromEndpoint(ctx context.Context, baseURL, repository, tag string) ([]string, error) {
	endpoint := strings.TrimRight(baseURL, "/") + "/v2/" + repository + "/manifests/" + url.PathEscape(tag)
	response, token, err := c.doManifestRequest(ctx, http.MethodHead, endpoint, "")
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("registry returned %s", response.Status)
	}
	digest := strings.TrimSpace(response.Header.Get("Docker-Content-Digest"))
	if digest == "" {
		return nil, errors.New("registry did not return Docker-Content-Digest")
	}
	result := []string{digest}
	contentType := strings.ToLower(response.Header.Get("Content-Type"))
	if strings.Contains(contentType, "manifest.list") || strings.Contains(contentType, "image.index") {
		if platformDigest := c.platformManifestDigest(ctx, endpoint, token); platformDigest != "" && platformDigest != digest {
			result = append(result, platformDigest)
		}
	}
	return result, nil
}

func (c *RegistryChecker) doManifestRequest(ctx context.Context, method, endpoint, existingToken string) (*http.Response, string, error) {
	client := c.httpClient()
	token := existingToken
	for attempt := 0; attempt < 2; attempt++ {
		req, err := http.NewRequestWithContext(ctx, method, endpoint, nil)
		if err != nil {
			return nil, token, err
		}
		req.Header.Set("Accept", manifestAccept)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, token, err
		}
		if resp.StatusCode == http.StatusUnauthorized && token == "" {
			challenge := resp.Header.Get("WWW-Authenticate")
			resp.Body.Close()
			fetched, tokenErr := c.token(ctx, challenge)
			if tokenErr != nil {
				return nil, "", tokenErr
			}
			token = fetched
			req, err = http.NewRequestWithContext(ctx, method, endpoint, nil)
			if err != nil {
				return nil, token, err
			}
			req.Header.Set("Accept", manifestAccept)
			req.Header.Set("Authorization", "Bearer "+token)
			resp, err = client.Do(req)
			if err != nil {
				return nil, token, err
			}
		}
		if attempt == 0 && (resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusGatewayTimeout) {
			resp.Body.Close()
			select {
			case <-ctx.Done():
				return nil, token, ctx.Err()
			case <-time.After(500 * time.Millisecond):
			}
			continue
		}
		return resp, token, nil
	}
	return nil, token, errors.New("registry request retries exhausted")
}

func (c *RegistryChecker) platformManifestDigest(ctx context.Context, endpoint, token string) string {
	resp, _, err := c.doManifestRequest(ctx, http.MethodGet, endpoint, token)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ""
	}
	var index struct {
		Manifests []struct {
			Digest   string `json:"digest"`
			Platform struct {
				OS           string `json:"os"`
				Architecture string `json:"architecture"`
			} `json:"platform"`
		} `json:"manifests"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 512<<10)).Decode(&index); err != nil {
		return ""
	}
	for _, entry := range index.Manifests {
		if entry.Platform.OS == runtime.GOOS && entry.Platform.Architecture == runtime.GOARCH && strings.TrimSpace(entry.Digest) != "" {
			return strings.TrimSpace(entry.Digest)
		}
	}
	return ""
}

func registryEndpoints(registry string, dockerHubMirrors []string) []string {
	seen := map[string]struct{}{}
	result := make([]string, 0, len(dockerHubMirrors)+1)
	add := func(value string) {
		value = strings.TrimRight(strings.TrimSpace(value), "/")
		parsed, err := url.Parse(value)
		if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.Path != "" {
			return
		}
		key := strings.ToLower(parsed.String())
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		result = append(result, parsed.String())
	}
	if registry == "registry-1.docker.io" {
		for _, mirror := range dockerHubMirrors {
			add(mirror)
		}
	}
	add("https://" + registry)
	return result
}

func parseBearerChallenge(challenge string) map[string]string {
	values := map[string]string{}
	rest := challenge[len("Bearer "):]
	for _, match := range bearerParamPattern.FindAllStringSubmatch(rest, -1) {
		key := strings.ToLower(strings.TrimSpace(match[1]))
		value := strings.TrimSpace(match[2])
		if len(value) >= 2 && strings.HasPrefix(value, `"`) && strings.HasSuffix(value, `"`) {
			value = strings.ReplaceAll(value[1:len(value)-1], `\"`, `"`)
		}
		values[key] = value
	}
	return values
}

func (c *RegistryChecker) token(ctx context.Context, challenge string) (string, error) {
	if !strings.HasPrefix(strings.ToLower(challenge), "bearer ") {
		return "", errors.New("unsupported registry authentication challenge")
	}
	values := parseBearerChallenge(challenge)
	realm := values["realm"]
	parsed, err := url.Parse(realm)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return "", errors.New("registry token realm is invalid")
	}
	query := parsed.Query()
	if values["service"] != "" {
		query.Set("service", values["service"])
	}
	if values["scope"] != "" {
		query.Set("scope", values["scope"])
	}
	parsed.RawQuery = query.Encode()
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
	response, err := c.httpClient().Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return "", fmt.Errorf("registry token service returned %s", response.Status)
	}
	var payload struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(&payload); err != nil {
		return "", err
	}
	if payload.Token != "" {
		return payload.Token, nil
	}
	if payload.AccessToken != "" {
		return payload.AccessToken, nil
	}
	return "", errors.New("registry token response was empty")
}

func parseReference(image string) (registry, repository, tag string, err error) {
	image = strings.TrimSpace(strings.Split(image, "@")[0])
	if image == "" || strings.ContainsAny(image, " \t\r\n") {
		return "", "", "", errors.New("invalid image reference")
	}
	parts := strings.Split(image, "/")
	registry = "registry-1.docker.io"
	if len(parts) > 1 && (strings.Contains(parts[0], ".") || strings.Contains(parts[0], ":") || parts[0] == "localhost") {
		registry = parts[0]
		parts = parts[1:]
	}
	if registry == "docker.io" || registry == "index.docker.io" {
		registry = "registry-1.docker.io"
	}
	last := parts[len(parts)-1]
	if index := strings.LastIndex(last, ":"); index >= 0 {
		tag = last[index+1:]
		parts[len(parts)-1] = last[:index]
	} else {
		tag = "latest"
	}
	repository = strings.Join(parts, "/")
	if registry == "registry-1.docker.io" && !strings.Contains(repository, "/") {
		repository = "library/" + repository
	}
	if repository == "" || tag == "" {
		return "", "", "", errors.New("invalid image reference")
	}
	return registry, repository, tag, nil
}
