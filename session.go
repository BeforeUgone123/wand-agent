package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

// replayBufferSize bounds the output history kept for a detached session. On
// reattach the buffer is replayed before live streaming resumes, so a client
// that was suspended (lock screen, VM pause) sees exactly what it missed.
const replayBufferSize = 512 << 10

// replayChunkSize keeps replay frames the same size as live PTY frames.
const replayChunkSize = 65536

// replayBuffer is a bounded scrollback of PTY bytes produced while no client
// was attached. When full, the oldest bytes are dropped — a reattached
// terminal loses deep history but never the tail of the output.
type replayBuffer struct {
	data []byte
	max  int
}

func newReplayBuffer(max int) *replayBuffer {
	return &replayBuffer{max: max}
}

func (b *replayBuffer) Write(p []byte) {
	b.data = append(b.data, p...)
	if len(b.data) > b.max {
		b.data = append([]byte(nil), b.data[len(b.data)-b.max:]...)
	}
}

// DropPrefix discards n bytes that were successfully handed to a connection.
func (b *replayBuffer) DropPrefix(n int) {
	if n >= len(b.data) {
		b.data = nil
		return
	}
	b.data = append([]byte(nil), b.data[n:]...)
}

func (b *replayBuffer) Len() int {
	return len(b.data)
}

func (b *replayBuffer) Clear() {
	b.data = nil
}

type Session struct {
	ID    string
	PTY   *os.File
	Cmd   *exec.Cmd
	Shell string

	mu         sync.Mutex
	cwd        string
	closed     bool
	reaping    bool
	attached   *wsWriter
	graceTimer *time.Timer
	replay     *replayBuffer
}

type SessionManager struct {
	mu          sync.Mutex
	sessions    map[string]*Session
	maxSessions int
}

func NewSessionManager(maxSessions int) *SessionManager {
	if maxSessions <= 0 {
		maxSessions = 16
	}
	return &SessionManager{
		sessions:    make(map[string]*Session),
		maxSessions: maxSessions,
	}
}

var loginShell string

func init() {
	loginShell = os.Getenv("SHELL")
	if loginShell == "" {
		loginShell = "/bin/bash"
	}
}

func (sm *SessionManager) Create(cwd string, cols, rows int, shell ...string) (*Session, error) {
	sm.mu.Lock()
	if len(sm.sessions) >= sm.maxSessions {
		count := len(sm.sessions)
		sm.mu.Unlock()
		return nil, fmt.Errorf("session limit reached (%d/%d)", count, sm.maxSessions)
	}
	sm.mu.Unlock()

	shellPath := loginShell
	if len(shell) > 0 && shell[0] != "" {
		shellPath = shell[0]
	}
	cmd := exec.Command(shellPath, "-l")
	if cwd != "" {
		cmd.Dir = cwd
	} else if home, err := os.UserHomeDir(); err == nil {
		cmd.Dir = home
	}
	// A terminal server should not leak a supervisor's color-disabling setting
	// into every interactive PTY it creates.
	env := make([]string, 0, len(os.Environ())+8)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "NO_COLOR=") {
			continue
		}
		env = append(env, kv)
	}
	if os.Getenv("LANG") == "" {
		env = append(env, "LANG=C.UTF-8")
	}
	cmd.Env = append(env,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"TERM_PROGRAM=wand",
		"TERM_PROGRAM_VERSION=0.1.0",
	)

	// pty.StartWithSize sets Setsid+Setctty, so the shell leads its own
	// session/process group and Terminate can signal the whole group.
	fd, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: uint16(rows), Cols: uint16(cols)})
	if err != nil {
		return nil, fmt.Errorf("pty start: %w", err)
	}

	session := &Session{
		ID:     newID(),
		PTY:    fd,
		Cmd:    cmd,
		cwd:    cwd,
		Shell:  shellPath,
		replay: newReplayBuffer(replayBufferSize),
	}

	if cwd == "" {
		link := fmt.Sprintf("/proc/%d/cwd", cmd.Process.Pid)
		if wd, err := os.Readlink(link); err == nil {
			session.setCwd(wd)
		}
	}

	sm.mu.Lock()
	if len(sm.sessions) >= sm.maxSessions {
		count := len(sm.sessions)
		sm.mu.Unlock()
		session.Terminate(time.Second)
		return nil, fmt.Errorf("session limit reached (%d/%d)", count, sm.maxSessions)
	}
	sm.sessions[session.ID] = session
	sm.mu.Unlock()

	// The PTY is drained for the whole session lifetime, not per connection:
	// while detached, output goes into the replay buffer so the shell never
	// blocks on a full kernel buffer and a reattach can replay what was missed.
	go session.runPump(sm)

	return session, nil
}

func (sm *SessionManager) Get(id string) *Session {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	return sm.sessions[id]
}

func (sm *SessionManager) Remove(id string) {
	sm.mu.Lock()
	defer sm.mu.Unlock()
	delete(sm.sessions, id)
}

// Expire reaps a session whose detach grace period elapsed. A session that
// reattached in time — or is already being reaped — is left alone.
func (sm *SessionManager) Expire(id string) {
	s := sm.Get(id)
	if s == nil {
		return
	}
	if !s.beginReapIfDetached() {
		return
	}
	s.Terminate(3 * time.Second)
	sm.Remove(id)
}

// Attach binds a new WebSocket writer to a live session, replaying buffered
// output before live streaming resumes. Returns false when the session is
// gone or already being reaped; the caller then falls back to a fresh session.
func (s *Session) Attach(w *wsWriter) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.reaping {
		return false
	}
	old := s.attached
	s.attached = w
	// Replay under the session lock so the pump cannot interleave live output
	// with the backlog. Successfully written prefixes are dropped; on a write
	// failure the unwritten remainder stays buffered for the next attempt.
	for s.replay.Len() > 0 {
		n := s.replay.Len()
		if n > replayChunkSize {
			n = replayChunkSize
		}
		if err := w.writeBinary(s.replay.data[:n]); err != nil {
			s.attached = nil
			return false
		}
		s.replay.DropPrefix(n)
	}
	if old != nil && old != w {
		// The previous connection may still look open server-side (half-open
		// TCP). Close it so its handler exits instead of lingering until the
		// read deadline, and so it cannot race the new attachment.
		go old.close()
	}
	return true
}

// Detach releases the connection's claim on the session without killing the
// PTY: the session enters its grace period and is only reaped when the timer
// fires. A newer attachment (w mismatch) or a dead shell must not be
// disturbed. grace <= 0 restores the legacy immediate cleanup.
func (s *Session) Detach(w *wsWriter, sm *SessionManager, grace time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.reaping {
		return
	}
	if w != nil && s.attached != w {
		return
	}
	s.attached = nil
	if s.graceTimer != nil {
		s.graceTimer.Stop()
	}
	if grace < 0 {
		grace = 0
	}
	s.graceTimer = time.AfterFunc(grace, func() { sm.Expire(s.ID) })
}

// deliver routes one PTY chunk to the attached connection or, while detached,
// into the replay buffer. The write happens under the session lock so replay
// and live streaming can never overtake each other across an attach.
func (s *Session) deliver(chunk []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.attached
	if w == nil {
		s.replay.Write(chunk)
		return
	}
	if err := w.writeBinary(chunk); err != nil {
		// The connection died mid-write: keep the chunk for replay and force
		// the dead conn's read loop to fail so its handler runs the detach
		// path instead of blocking on a zombie socket.
		s.attached = nil
		s.replay.Write(chunk)
		w.close()
	}
}

// runPump drains the PTY for the session lifetime and turns shell exit into
// an explicit terminal event plus a reaped process group.
func (s *Session) runPump(sm *SessionManager) {
	buf := make([]byte, 65536)
	for {
		n, err := s.PTY.Read(buf)
		if n > 0 {
			s.deliver(buf[:n])
		}
		if err != nil {
			s.handlePumpExit(sm)
			return
		}
	}
}

func (s *Session) handlePumpExit(sm *SessionManager) {
	s.mu.Lock()
	if s.closed || s.reaping {
		s.mu.Unlock()
		return
	}
	s.reaping = true
	if s.graceTimer != nil {
		s.graceTimer.Stop()
		s.graceTimer = nil
	}
	w := s.attached
	s.attached = nil
	s.mu.Unlock()

	if w != nil {
		// Best effort: report the exit, then close so the client's reconnect
		// logic does not wait for the read deadline. Output the client never
		// received stays in the replay buffer but the shell is gone, so the
		// session itself is reaped instead of entering a grace period.
		w.writeJSON(map[string]string{"type": "exit", "message": "shell exited"})
		w.close()
	}
	s.Terminate(3 * time.Second)
	sm.Remove(s.ID)
}

// beginReapIfDetached atomically claims a detached, still-live session for
// teardown; an attached or already-dying session reports false.
func (s *Session) beginReapIfDetached() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.attached != nil || s.closed || s.reaping {
		return false
	}
	s.reaping = true
	if s.graceTimer != nil {
		s.graceTimer.Stop()
		s.graceTimer = nil
	}
	return true
}

func (s *Session) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	s.PTY.Close()
}

func (s *Session) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *Session) currentCwd() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cwd
}

func (s *Session) setCwd(cwd string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cwd = cwd
}

// Terminate closes the PTY, asks the whole process group to hang up, and
// escalates to SIGKILL after the timeout so background children of the shell
// cannot linger after the session is reaped.
func (s *Session) Terminate(timeout time.Duration) {
	s.mu.Lock()
	if s.graceTimer != nil {
		s.graceTimer.Stop()
		s.graceTimer = nil
	}
	s.attached = nil
	s.mu.Unlock()

	s.Close()

	if s.Cmd == nil || s.Cmd.Process == nil {
		return
	}
	pid := s.Cmd.Process.Pid

	// Negative pid signals the process group led by the shell.
	syscall.Kill(-pid, syscall.SIGHUP)

	waited := make(chan struct{})
	go func() {
		s.Cmd.Wait()
		close(waited)
	}()

	select {
	case <-waited:
	case <-time.After(timeout):
		syscall.Kill(-pid, syscall.SIGKILL)
		<-waited
	}
}

func newID() string {
	buf := make([]byte, 16)
	rand.Read(buf)
	return hex.EncodeToString(buf)
}
