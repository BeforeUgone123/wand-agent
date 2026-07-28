'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// No shell anywhere in this package: every command is spawned as argv so a
// token or path containing shell metacharacters can never be re-interpreted.

function which(cmd) {
  if (cmd.includes(path.sep)) {
    try {
      fs.accessSync(cmd, fs.constants.X_OK);
      return cmd;
    } catch {
      return null;
    }
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const full = path.join(dir, cmd);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // keep looking
    }
  }
  return null;
}

// Run with inherited stdio; returns the exit status.
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (res.error) throw res.error;
  return res.status === null ? 1 : res.status;
}

// Run capturing stdout/stderr; never throws on a non-zero exit.
function capture(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  return {
    status: res.error ? -1 : res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error || null,
  };
}

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

// Prefix a privileged command with sudo when we are not already root.
// Returns null when elevation is needed but unavailable.
function elevate(cmd, args) {
  if (isRoot()) return { cmd, args };
  const sudo = which('sudo');
  if (!sudo) return null;
  return { cmd: sudo, args: [cmd, ...args] };
}

module.exports = { which, run, capture, isRoot, elevate };
