package main

import (
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

// resolveToken picks the auth token from --token, then WAND_AGENT_TOKEN, then a
// fresh random one. The environment variable exists so a supervisor can pass
// the token through a 0600 EnvironmentFile instead of the command line, where
// every user on the box could read it out of `ps`.
func resolveToken(flagToken, envToken string) (string, bool, error) {
	if flagToken != "" {
		return flagToken, false, nil
	}
	if envToken != "" {
		return envToken, false, nil
	}
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", false, err
	}
	return hex.EncodeToString(buf), true, nil
}

// resolveLoginShell validates an operator-supplied shell. Under systemd the
// agent starts without an interactive environment, so $SHELL is rarely the
// shell the operator actually uses; --shell is the reliable way to pin it.
func resolveLoginShell(flagShell string) (string, error) {
	if flagShell == "" {
		return loginShell, nil
	}
	info, err := os.Stat(flagShell)
	if err != nil {
		return "", fmt.Errorf("--shell %s: %w", flagShell, err)
	}
	if info.IsDir() || info.Mode()&0o111 == 0 {
		return "", fmt.Errorf("--shell %s: not an executable file", flagShell)
	}
	return flagShell, nil
}

func main() {
	addr := flag.String("addr", "", "listen address host:port (overrides --host/--port)")
	host := flag.String("host", "127.0.0.1",
		"listen host; use the VM bridge IP (e.g. 172.16.100.2) to expose the agent to the host device")
	port := flag.Int("port", 8765, "listen port")
	token := flag.String("token", "",
		"auth token (falls back to $WAND_AGENT_TOKEN, then auto-generated)")
	shell := flag.String("shell", "",
		"login shell for new sessions (default: $SHELL, then /bin/bash); pin this when running under systemd")
	maxSessions := flag.Int("max-sessions", 16, "maximum concurrent PTY sessions")
	sessionGrace := flag.Int("session-grace-seconds", 120,
		"seconds a detached PTY session stays alive for attach-based rebind after its WebSocket drops (0 restores legacy immediate cleanup)")
	allowQueryToken := flag.Bool("allow-query-token", true,
		"also accept ?token= query auth for legacy clients (Authorization: Bearer is always accepted)")
	allowOrigins := flag.String("allow-origins", "",
		"enable a strict comma-separated Origin allowlist (browser deployments); empty accepts any Origin since the bearer token is the auth gate")
	flag.Parse()

	authToken, generated, err := resolveToken(*token, os.Getenv("WAND_AGENT_TOKEN"))
	if err != nil {
		log.Fatalf("failed to generate auth token: %v", err)
	}
	if generated {
		// Only print the token when we generated it ourselves; a token supplied
		// by the operator stays out of the logs.
		log.Printf("auth token: %s", authToken)
	}

	resolvedShell, err := resolveLoginShell(*shell)
	if err != nil {
		log.Fatalf("invalid shell: %v", err)
	}
	loginShell = resolvedShell

	listenAddr := *addr
	if listenAddr == "" {
		listenAddr = fmt.Sprintf("%s:%d", *host, *port)
	}

	auth := newAuthConfig(authToken, *allowQueryToken, *allowOrigins)
	sm := NewSessionManager(*maxSessions)
	grace := time.Duration(*sessionGrace) * time.Second

	log.Printf("login shell: %s", loginShell)
	if data, err := os.ReadFile("/etc/shells"); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(line)
			if line != "" && !strings.HasPrefix(line, "#") {
				log.Printf("available shell: %s", line)
			}
		}
	}

	http.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		if !auth.authorize(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		handleWS(sm, auth, grace, w, r)
	})

	log.Printf("wand-agent listening on %s (max sessions: %d, session grace: %ds)",
		listenAddr, *maxSessions, *sessionGrace)
	log.Fatal(http.ListenAndServe(listenAddr, nil))
}
