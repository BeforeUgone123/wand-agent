package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/websocket"
)

func TestValidateRelayTarget(t *testing.T) {
	valid := []string{"devbox", "root@devbox", "user@100.64.0.7", "a@host-1.tailnet.ts.net"}
	for _, value := range valid {
		if err := validateRelayTarget(value); err != nil {
			t.Errorf("expected %q valid, got %v", value, err)
		}
	}
	invalid := []string{
		"", "-oProxyCommand=evil", "user@-evil", "host name", "host;rm -rf /",
		"user@host:extra", "a@b@c", "$(whoami)@host",
	}
	for _, value := range invalid {
		if err := validateRelayTarget(value); err == nil {
			t.Errorf("expected %q rejected", value)
		}
	}
}

func TestValidateRelayDir(t *testing.T) {
	valid := []string{"/tmp", "/tmp/emberline-paste", "/home/user/.cache/paste"}
	for _, value := range valid {
		if err := validateRelayDir(value); err != nil {
			t.Errorf("expected %q valid, got %v", value, err)
		}
	}
	invalid := []string{"", "relative/dir", "/tmp/../etc", "/tmp/a b", "/tmp/a:b", "/tmp/$(x)", "/tmp/a;b"}
	for _, value := range invalid {
		if err := validateRelayDir(value); err == nil {
			t.Errorf("expected %q rejected", value)
		}
	}
}

func TestValidateRelaySrcConfinedToShare(t *testing.T) {
	if err := validateRelaySrc("/etc/passwd"); err == nil {
		t.Error("src outside the shared folder must be rejected")
	}
	if err := validateRelaySrc(relaySrcPrefix + "x/../../etc/passwd"); err == nil {
		t.Error("path traversal must be rejected")
	}
	if err := validateRelaySrc(relaySrcPrefix + "definitely-missing-emberline-test.png"); err == nil ||
		!strings.Contains(err.Error(), "not readable") {
		t.Errorf("missing src should fail as not readable, got %v", err)
	}
}

func TestUploadRelayRejectsBadRequest(t *testing.T) {
	_, wsURL := newTestServer(t, 4)
	header := http.Header{"Authorization": []string{"Bearer secret"}}
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, header)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	req := map[string]interface{}{
		"type": "upload-relay", "relayId": 42,
		"src": "/etc/passwd", "target": "root@devbox", "dir": "/tmp/x",
	}
	payload, _ := json.Marshal(req)
	if err := conn.WriteMessage(websocket.TextMessage, payload); err != nil {
		t.Fatalf("write: %v", err)
	}

	readUntil(t, conn, func(messageType int, msg []byte) bool {
		if messageType != websocket.TextMessage {
			return false
		}
		var reply struct {
			Type    string `json:"type"`
			RelayID int64  `json:"relayId"`
			OK      bool   `json:"ok"`
			Error   string `json:"error"`
		}
		if json.Unmarshal(msg, &reply) != nil || reply.Type != "upload-relay-result" {
			return false
		}
		if reply.RelayID != 42 || reply.OK || reply.Error == "" {
			t.Fatalf("unexpected relay result: %+v", reply)
		}
		return true
	})
}

func TestRelaySrcSizeLimitPath(t *testing.T) {
	if _, err := os.Stat(strings.TrimSuffix(relaySrcPrefix, "/")); err != nil {
		t.Skip("shared folder not present on this machine")
	}
	dir := relaySrcPrefix + "emberline-relay-test"
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Skip("shared folder not writable")
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, "probe.png")
	if err := os.WriteFile(file, []byte("png"), 0o644); err != nil {
		t.Skip("shared folder not writable")
	}
	if err := validateRelaySrc(file); err != nil {
		t.Errorf("small file under share should validate, got %v", err)
	}

	outsideDir := t.TempDir()
	outside := filepath.Join(outsideDir, "outside.png")
	if err := os.WriteFile(outside, []byte("private"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	link := filepath.Join(dir, "escape.png")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("cannot create symlink in shared folder: %v", err)
	}
	if err := validateRelaySrc(link); err == nil {
		t.Error("a shared-folder symlink resolving outside the share must be rejected")
	}
}
