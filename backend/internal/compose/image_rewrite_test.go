package compose

import (
	"strings"
	"testing"
)

func TestRewriteServiceImagesPreservesCommentsAndStructure(t *testing.T) {
	src := `# keep top comment
services:
  web:
    # keep service comment
    image: nginx:1.26-alpine
    restart: unless-stopped
  db:
    image: postgres:17
`
	updated, changed, err := RewriteServiceImages(src, map[string]string{"web": "nginx:1.27-alpine"})
	if err != nil {
		t.Fatal(err)
	}
	if !changed {
		t.Fatal("expected changed=true")
	}
	if !strings.Contains(updated, "# keep top comment") || !strings.Contains(updated, "# keep service comment") {
		t.Fatalf("comments were lost:\n%s", updated)
	}
	if !strings.Contains(updated, "image: nginx:1.27-alpine") || !strings.Contains(updated, "image: postgres:17") {
		t.Fatalf("unexpected rewritten yaml:\n%s", updated)
	}
}

func TestRewriteServiceImagesRejectsUnsafeOrMissingTarget(t *testing.T) {
	src := "services:\n  web:\n    image: nginx:latest\n"
	if _, _, err := RewriteServiceImages(src, map[string]string{"web": "nginx:latest; rm -rf /"}); err == nil {
		t.Fatal("expected shell metacharacters to be rejected")
	}
	if _, _, err := RewriteServiceImages(src, map[string]string{"missing": "nginx:1.27"}); err == nil {
		t.Fatal("expected missing service to fail")
	}
}
