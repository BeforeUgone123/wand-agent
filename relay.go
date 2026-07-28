package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	relayTimeout   = 30 * time.Second
	relaySrcPrefix = "/mnt/linux_share/"
	relayMaxBytes  = 64 << 20
)

// A target may be a host or user@host. Requiring an alphanumeric first
// character prevents a crafted value from being parsed as an ssh option.
var relayTargetRe = regexp.MustCompile(`^([A-Za-z0-9][A-Za-z0-9._-]*@)?[A-Za-z0-9][A-Za-z0-9._-]*$`)

// Keep remote paths free of the scp delimiter and shell metacharacters.
var relayDirRe = regexp.MustCompile(`^/[A-Za-z0-9._/-]*$`)

func resolveRelaySrc(src string) (string, error) {
	shareRoot, err := filepath.EvalSymlinks(strings.TrimSuffix(relaySrcPrefix, "/"))
	if err != nil {
		return "", fmt.Errorf("shared folder unavailable: %v", err)
	}
	resolved, err := filepath.EvalSymlinks(src)
	if err != nil {
		return "", fmt.Errorf("src not readable: %v", err)
	}
	rel, err := filepath.Rel(shareRoot, resolved)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("src must live under %s", relaySrcPrefix)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", fmt.Errorf("src not readable: %v", err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("src is not a regular file")
	}
	if info.Size() > relayMaxBytes {
		return "", fmt.Errorf("src exceeds %d MiB relay limit", relayMaxBytes>>20)
	}
	return resolved, nil
}

func validateRelaySrc(src string) error {
	_, err := resolveRelaySrc(src)
	return err
}

func validateRelayTarget(target string) error {
	if !relayTargetRe.MatchString(target) {
		return fmt.Errorf("target must be host or user@host")
	}
	return nil
}

func validateRelayDir(dir string) error {
	if !relayDirRe.MatchString(dir) || strings.Contains(dir, "..") {
		return fmt.Errorf("dir must be an absolute path without spaces, colons or '..'")
	}
	return nil
}

func relayResult(writer *wsWriter, id int64, ok bool, pathOrErr string) {
	msg := map[string]interface{}{"type": "upload-relay-result", "relayId": id, "ok": ok}
	if ok {
		msg["path"] = pathOrErr
	} else {
		msg["error"] = pathOrErr
	}
	writer.writeJSON(msg)
}

func runUploadRelay(writer *wsWriter, id int64, src, target, dir string) {
	resolvedSrc, err := resolveRelaySrc(src)
	if err != nil {
		relayResult(writer, id, false, err.Error())
		return
	}
	if err := validateRelayTarget(target); err != nil {
		relayResult(writer, id, false, err.Error())
		return
	}
	if err := validateRelayDir(dir); err != nil {
		relayResult(writer, id, false, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), relayTimeout)
	defer cancel()

	sshOpts := []string{
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=8",
		"-o", "StrictHostKeyChecking=accept-new",
	}

	mkdirArgs := append(append([]string{}, sshOpts...), target, "mkdir", "-p", dir)
	if out, err := exec.CommandContext(ctx, "ssh", mkdirArgs...).CombinedOutput(); err != nil {
		relayResult(writer, id, false, "mkdir on target failed: "+summarize(out, err))
		return
	}

	scpArgs := append(append([]string{}, sshOpts...), resolvedSrc, target+":"+strings.TrimSuffix(dir, "/")+"/")
	if out, err := exec.CommandContext(ctx, "scp", scpArgs...).CombinedOutput(); err != nil {
		relayResult(writer, id, false, "scp failed: "+summarize(out, err))
		return
	}

	relayResult(writer, id, true, strings.TrimSuffix(dir, "/")+"/"+filepath.Base(resolvedSrc))
}

func summarize(out []byte, err error) string {
	text := strings.TrimSpace(string(out))
	if len(text) > 200 {
		text = text[:200]
	}
	if text == "" {
		return err.Error()
	}
	return text
}
