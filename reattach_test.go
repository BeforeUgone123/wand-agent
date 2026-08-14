package main

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

var bearerHeader = http.Header{"Authorization": []string{"Bearer secret"}}

// readControlID scans inbound frames for a control message of the given type
// and returns its sessionId.
func readControlID(t *testing.T, conn *websocket.Conn, wantType string) string {
	t.Helper()
	id := ""
	readUntil(t, conn, func(messageType int, msg []byte) bool {
		if messageType != websocket.TextMessage {
			return false
		}
		var ctrl map[string]interface{}
		if json.Unmarshal(msg, &ctrl) != nil {
			return false
		}
		if ctrl["type"] != wantType {
			return false
		}
		id, _ = ctrl["sessionId"].(string)
		return true
	})
	return id
}

func waitForSessionGone(t *testing.T, sm *SessionManager, id string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if sm.Get(id) == nil {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("session %s was not reaped before the deadline", id)
}

// A dropped WebSocket must not kill the PTY: within the grace period a new
// connection carrying attach=1&sessionId rebinds to the SAME shell (its
// variables survive) and replays the output produced while detached.
func TestReattachWithinGrace(t *testing.T) {
	_, _, wsURL := newTestServerWithGrace(t, 4, 5*time.Second)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, bearerHeader)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	sessionID := readControlID(t, conn, "ready")
	if sessionID == "" {
		t.Fatal("fresh session must announce a sessionId in the ready frame")
	}

	// Seed a shell variable, then schedule output that lands after the drop.
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("x=reattach-ok-7\n")); err != nil {
		t.Fatalf("write var: %v", err)
	}
	if err := conn.WriteMessage(websocket.BinaryMessage, []byte("sleep 0.5; echo detached-$x\n")); err != nil {
		t.Fatalf("write delayed echo: %v", err)
	}
	time.Sleep(200 * time.Millisecond)
	conn.Close()
	// The echo fires while detached and must land in the replay buffer.
	time.Sleep(700 * time.Millisecond)

	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"&attach=1&sessionId="+sessionID, bearerHeader)
	if err != nil {
		t.Fatalf("dial attach: %v", err)
	}
	defer conn2.Close()

	sawAttached := false
	sawReplay := false
	readUntil(t, conn2, func(messageType int, msg []byte) bool {
		if messageType == websocket.TextMessage {
			var ctrl map[string]interface{}
			if json.Unmarshal(msg, &ctrl) == nil &&
				ctrl["type"] == "attached" && ctrl["sessionId"] == sessionID {
				sawAttached = true
			}
		}
		if messageType == websocket.BinaryMessage && strings.Contains(string(msg), "detached-reattach-ok-7") {
			sawReplay = true
		}
		return sawAttached && sawReplay
	})

	// Same live shell: the variable set before the drop is still there.
	if err := conn2.WriteMessage(websocket.BinaryMessage, []byte("echo still-$x\n")); err != nil {
		t.Fatalf("write verify: %v", err)
	}
	readUntil(t, conn2, func(messageType int, msg []byte) bool {
		return messageType == websocket.BinaryMessage && strings.Contains(string(msg), "still-reattach-ok-7")
	})
}

// Once the grace period expires, the session is reaped for real and an attach
// attempt falls back to a fresh PTY with a new sessionId.
func TestGraceExpiryReapsSession(t *testing.T) {
	_, sm, wsURL := newTestServerWithGrace(t, 4, 700*time.Millisecond)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, bearerHeader)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	sessionID := readControlID(t, conn, "ready")
	conn.Close()

	waitForSessionGone(t, sm, sessionID)

	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"&attach=1&sessionId="+sessionID, bearerHeader)
	if err != nil {
		t.Fatalf("dial attach: %v", err)
	}
	defer conn2.Close()

	readUntil(t, conn2, func(messageType int, msg []byte) bool {
		if messageType != websocket.TextMessage {
			return false
		}
		var ctrl map[string]interface{}
		if json.Unmarshal(msg, &ctrl) != nil {
			return false
		}
		if ctrl["type"] == "attached" {
			t.Fatal("an expired session must not reattach")
		}
		if ctrl["type"] != "ready" {
			return false
		}
		if id, _ := ctrl["sessionId"].(string); id == "" || id == sessionID {
			t.Fatalf("expired attach must produce a fresh sessionId, got %q", id)
		}
		return true
	})
}

// grace=0 restores the legacy behavior: teardown kills the PTY immediately.
func TestZeroGraceDisablesReattach(t *testing.T) {
	_, sm, wsURL := newTestServerWithGrace(t, 4, 0)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL, bearerHeader)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	sessionID := readControlID(t, conn, "ready")
	conn.Close()

	waitForSessionGone(t, sm, sessionID)

	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"&attach=1&sessionId="+sessionID, bearerHeader)
	if err != nil {
		t.Fatalf("dial attach: %v", err)
	}
	defer conn2.Close()
	if id := readControlID(t, conn2, "ready"); id == sessionID {
		t.Fatal("zero grace must not reattach the old session")
	}
}

// An unknown session id must degrade gracefully to a fresh session instead of
// failing the connection.
func TestAttachUnknownSessionFallsBackToFresh(t *testing.T) {
	_, wsURL := newTestServer(t, 4)
	bogus := strings.Repeat("ab", 16)

	conn, _, err := websocket.DefaultDialer.Dial(wsURL+"&attach=1&sessionId="+bogus, bearerHeader)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()

	readUntil(t, conn, func(messageType int, msg []byte) bool {
		if messageType != websocket.TextMessage {
			return false
		}
		var ctrl map[string]interface{}
		if json.Unmarshal(msg, &ctrl) != nil {
			return false
		}
		if ctrl["type"] == "attached" {
			t.Fatal("an unknown session must not reattach")
		}
		if ctrl["type"] != "ready" {
			return false
		}
		if id, _ := ctrl["sessionId"].(string); id == "" || id == bogus {
			t.Fatalf("unknown attach must produce a fresh sessionId, got %q", id)
		}
		return true
	})
}

// Attaching while the previous connection is still (half-)open kicks the old
// connection so its handler exits instead of lingering until the read
// deadline.
func TestAttachKicksStaleConnection(t *testing.T) {
	_, _, wsURL := newTestServerWithGrace(t, 4, 5*time.Second)

	conn1, _, err := websocket.DefaultDialer.Dial(wsURL, bearerHeader)
	if err != nil {
		t.Fatalf("dial first: %v", err)
	}
	defer conn1.Close()
	sessionID := readControlID(t, conn1, "ready")

	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"&attach=1&sessionId="+sessionID, bearerHeader)
	if err != nil {
		t.Fatalf("dial attach: %v", err)
	}
	defer conn2.Close()
	if id := readControlID(t, conn2, "attached"); id != sessionID {
		t.Fatalf("expected attached frame for %s, got %q", sessionID, id)
	}

	// The stale connection must observe a close promptly. Leftover output
	// frames may still be in flight, so keep reading until the close (or the
	// deadline, which means the kick never happened).
	deadline := time.Now().Add(5 * time.Second)
	conn1.SetReadDeadline(deadline)
	closed := false
	for time.Now().Before(deadline) {
		if _, _, err := conn1.ReadMessage(); err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				break
			}
			closed = true
			break
		}
	}
	if !closed {
		t.Fatal("stale connection should have been closed by the reattach")
	}
}

func TestReplayBufferDropsOldest(t *testing.T) {
	buf := newReplayBuffer(8)
	buf.Write([]byte("abcdef"))
	buf.Write([]byte("ghij")) // overflow: drops "ab"
	if got := string(buf.data); got != "cdefghij" {
		t.Fatalf("expected oldest bytes dropped, got %q", got)
	}
	buf.DropPrefix(3)
	if got := string(buf.data); got != "fghij" {
		t.Fatalf("DropPrefix(3): got %q", got)
	}
	buf.DropPrefix(99)
	if buf.Len() != 0 {
		t.Fatalf("DropPrefix beyond the end must clear, got %q", string(buf.data))
	}
	buf.Write([]byte("xy"))
	buf.Clear()
	if buf.Len() != 0 {
		t.Fatal("Clear must empty the buffer")
	}
}
