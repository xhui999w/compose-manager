package compose

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"gopkg.in/yaml.v3"
)

var imageRefPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/@:+-]{0,255}$`)

func ValidateImageRef(ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" || len(ref) > 256 || !imageRefPattern.MatchString(ref) || strings.ContainsAny(ref, " \t\r\n$`\"'\\;|&") {
		return "", errors.New("镜像名称或标签格式无效")
	}
	return ref, nil
}

// RewriteServiceImages updates the `image` scalar for the specified services
// while preserving comments and surrounding YAML formatting via yaml.Node.
func RewriteServiceImages(content string, overrides map[string]string) (string, bool, error) {
	if len(overrides) == 0 {
		return content, false, nil
	}
	cleaned := make(map[string]string, len(overrides))
	for service, image := range overrides {
		service = strings.TrimSpace(service)
		if !identifierPattern.MatchString(service) {
			return "", false, fmt.Errorf("invalid service identifier %q", service)
		}
		validImage, err := ValidateImageRef(image)
		if err != nil {
			return "", false, err
		}
		cleaned[service] = validImage
	}

	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(content), &doc); err != nil {
		return "", false, fmt.Errorf("YAML validation failed: %w", err)
	}
	if len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		return "", false, errors.New("Compose file root must be a YAML mapping")
	}
	servicesNode := mappingValue(doc.Content[0], "services")
	if servicesNode == nil || servicesNode.Kind != yaml.MappingNode {
		return "", false, errors.New("Compose file has no services section")
	}

	changed := false
	for service, newImage := range cleaned {
		serviceNode := mappingValue(servicesNode, service)
		if serviceNode == nil || serviceNode.Kind != yaml.MappingNode {
			return "", false, fmt.Errorf("service %q not found in Compose file", service)
		}
		imageNode := mappingValue(serviceNode, "image")
		if imageNode == nil {
			serviceNode.Content = append(serviceNode.Content,
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "image"},
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: newImage},
			)
			changed = true
			continue
		}
		if imageNode.Kind != yaml.ScalarNode {
			return "", false, fmt.Errorf("service %q image field is not a scalar", service)
		}
		if imageNode.Value != newImage {
			imageNode.Value = newImage
			imageNode.Style = 0
			changed = true
		}
	}
	if !changed {
		return content, false, nil
	}

	var buf bytes.Buffer
	encoder := yaml.NewEncoder(&buf)
	encoder.SetIndent(2)
	if err := encoder.Encode(&doc); err != nil {
		encoder.Close()
		return "", false, err
	}
	if err := encoder.Close(); err != nil {
		return "", false, err
	}
	return buf.String(), true, nil
}

func mappingValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return node.Content[i+1]
		}
	}
	return nil
}

// UpdateImages rewrites service images in a Compose file through the normal
// validate -> backup -> atomic replace pipeline (without applying).
func (e *Editor) UpdateImages(ctx context.Context, projectKey, path string, overrides map[string]string) (SaveResult, bool, error) {
	current, err := e.Read(path)
	if err != nil {
		return SaveResult{}, false, err
	}
	updated, changed, err := RewriteServiceImages(current.Content, overrides)
	if err != nil || !changed {
		return SaveResult{}, false, err
	}
	result, err := e.Save(ctx, projectKey, current.Path, updated, current.SHA256, false)
	return result, true, err
}
