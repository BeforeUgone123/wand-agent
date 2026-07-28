'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..', '..');

// The build output lives inside the package when that directory is writable
// (the normal `npm i -g` case) and falls back to a per-user cache when it is
// not — e.g. a root-owned global prefix used by an unprivileged caller.
function cacheRoot() {
  if (process.env.WAND_AGENT_CACHE) {
    return path.resolve(process.env.WAND_AGENT_CACHE);
  }
  const xdg = process.env.XDG_CACHE_HOME;
  const base = xdg ? path.resolve(xdg) : path.join(os.homedir(), '.cache');
  return path.join(base, 'wand-agent');
}

function isWritable(dir) {
  // Walk up to the nearest existing ancestor: creating build/ inside a
  // writable package root is fine even though build/ does not exist yet.
  let probe = dir;
  for (;;) {
    if (fs.existsSync(probe)) {
      try {
        fs.accessSync(probe, fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
}

function buildDir() {
  const inPackage = path.join(packageRoot, 'build');
  if (isWritable(inPackage)) return inPackage;
  return path.join(cacheRoot(), 'build');
}

function binaryName() {
  return process.platform === 'win32' ? 'wand-agent.exe' : 'wand-agent';
}

// Every place a built binary may live, most specific first.
function binaryCandidates() {
  const out = [];
  if (process.env.WAND_AGENT_BIN) out.push(path.resolve(process.env.WAND_AGENT_BIN));
  out.push(path.join(packageRoot, 'build', binaryName()));
  out.push(path.join(cacheRoot(), 'build', binaryName()));
  return out;
}

function resolveBinary() {
  for (const candidate of binaryCandidates()) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function toolchainDir() {
  return path.join(cacheRoot(), 'toolchain');
}

function downloadDir() {
  return path.join(cacheRoot(), 'downloads');
}

function goModPath() {
  return path.join(packageRoot, 'go.mod');
}

// Source files whose mtime decides whether a rebuild is needed.
function sourceFiles() {
  const entries = fs.readdirSync(packageRoot, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.go') || entry.name === 'go.mod' || entry.name === 'go.sum') {
      files.push(path.join(packageRoot, entry.name));
    }
  }
  return files;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = {
  packageRoot,
  cacheRoot,
  buildDir,
  binaryName,
  binaryCandidates,
  resolveBinary,
  toolchainDir,
  downloadDir,
  goModPath,
  sourceFiles,
  ensureDir,
  isWritable,
};
