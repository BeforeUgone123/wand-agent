'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const log = require('./log');
const net = require('./net');
const paths = require('./paths');
const { which, capture, run } = require('./proc');

const pinned = require('./go-pinned.json');

// golang.google.cn is the official mirror that stays reachable from mainland
// China, where the Fusion Development Engine VM normally lives; go.dev and the
// Aliyun mirror are the fallbacks. Override the whole list with
// WAND_AGENT_GO_MIRROR (comma separated).
const DEFAULT_MIRRORS = [
  'https://golang.google.cn/dl/',
  'https://go.dev/dl/',
  'https://mirrors.aliyun.com/golang/',
];

// Manifest queries only work against the two official sites.
const MANIFEST_BASES = ['https://golang.google.cn/dl/', 'https://go.dev/dl/'];

function mirrors() {
  const custom = process.env.WAND_AGENT_GO_MIRROR;
  if (!custom) return DEFAULT_MIRRORS;
  return custom
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.endsWith('/') ? entry : `${entry}/`));
}

function parseVersion(raw) {
  if (!raw) return null;
  const match = String(raw).match(/(?:go)?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

function formatVersion(parts) {
  return parts.join('.');
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

// The minimum acceptable toolchain is whatever go.mod declares, so bumping the
// module keeps the installer honest without touching this file.
function requiredGoVersion() {
  try {
    const text = fs.readFileSync(paths.goModPath(), 'utf8');
    const match = text.match(/^go\s+(\d+\.\d+(?:\.\d+)?)/m);
    if (match) return parseVersion(match[1]);
  } catch {
    // fall through to the conservative default
  }
  return [1, 21, 0];
}

const ARCH_MAP = {
  x64: 'amd64',
  arm64: 'arm64',
  ia32: '386',
  arm: 'armv6l',
  ppc64: 'ppc64le',
  s390x: 's390x',
  riscv64: 'riscv64',
  loong64: 'loong64',
};

function goPlatform() {
  const goos = process.platform;
  const goarch = ARCH_MAP[process.arch];
  if (!goarch) {
    throw new Error(`unsupported CPU architecture: ${process.arch}`);
  }
  return { goos, goarch, key: `${goos}-${goarch}` };
}

function probe(goBin) {
  const res = capture(goBin, ['version']);
  if (res.status !== 0) return null;
  const version = parseVersion(res.stdout);
  if (!version) return null;
  return { bin: goBin, version };
}

// Toolchains this package downloaded earlier, newest first.
function cachedToolchains() {
  const root = paths.toolchainDir();
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const version = parseVersion(entry.name);
    if (!version) continue;
    const goroot = path.join(root, entry.name, 'go');
    const bin = path.join(goroot, 'bin', 'go');
    try {
      fs.accessSync(bin, fs.constants.X_OK);
    } catch {
      continue;
    }
    found.push({ bin, goroot, version });
  }
  found.sort((a, b) => compareVersions(b.version, a.version));
  return found;
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

// Ask the official manifest for a specific (or the latest stable) release.
function lookupRelease(wanted) {
  const query = wanted === 'latest' ? '?mode=json' : '?mode=json&include=all';
  for (const base of MANIFEST_BASES) {
    const body = net.fetchText(`${base}${query}`);
    if (!body) continue;
    let releases;
    try {
      releases = JSON.parse(body);
    } catch {
      continue;
    }
    if (!Array.isArray(releases)) continue;
    const target = wanted === 'latest'
      ? releases.find((r) => r.stable)
      : releases.find((r) => parseVersion(r.version) && compareVersions(parseVersion(r.version), parseVersion(wanted)) === 0);
    if (!target) continue;
    const { key } = goPlatform();
    const file = (target.files || []).find(
      (f) => f.kind === 'archive' && `${f.os}-${f.arch}` === key,
    );
    if (!file) continue;
    return {
      version: parseVersion(target.version),
      filename: file.filename,
      sha256: file.sha256 || null,
    };
  }
  return null;
}

function pinnedRelease() {
  const { key } = goPlatform();
  const archive = pinned.archives[key];
  if (!archive) return null;
  return {
    version: parseVersion(pinned.version),
    filename: archive.filename,
    sha256: archive.sha256,
  };
}

function extract(archive, destDir) {
  const tar = which('tar');
  if (!tar) {
    throw new Error('`tar` is required to unpack the Go toolchain but was not found on PATH');
  }
  paths.ensureDir(destDir);
  const status = run(tar, ['-xzf', archive, '-C', destDir]);
  if (status !== 0) {
    throw new Error(`tar exited with code ${status} while unpacking ${path.basename(archive)}`);
  }
}

async function downloadToolchain(release, { allowUnverified = false } = {}) {
  const versionText = formatVersion(release.version);
  const target = path.join(paths.toolchainDir(), versionText);
  const goBin = path.join(target, 'go', 'bin', 'go');

  const archivePath = path.join(paths.downloadDir(), release.filename);
  let haveArchive = false;
  if (fs.existsSync(archivePath) && release.sha256) {
    haveArchive = sha256File(archivePath) === release.sha256;
    if (!haveArchive) fs.rmSync(archivePath, { force: true });
  }

  if (!haveArchive) {
    let lastError = null;
    for (const base of mirrors()) {
      const url = `${base}${release.filename}`;
      log.step(`downloading Go ${versionText} from ${base}`);
      try {
        await net.download(url, archivePath);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        log.warn(`mirror failed (${err.message}), trying the next one`);
      }
    }
    if (lastError) {
      throw new Error(
        `could not download Go ${versionText}: ${lastError.message}. ` +
        'Set WAND_AGENT_GO_MIRROR to a reachable mirror, or install Go manually and re-run.',
      );
    }
  }

  if (release.sha256) {
    const actual = sha256File(archivePath);
    if (actual !== release.sha256) {
      fs.rmSync(archivePath, { force: true });
      throw new Error(`checksum mismatch for ${release.filename} (expected ${release.sha256}, got ${actual})`);
    }
    log.ok(`checksum verified (sha256 ${release.sha256.slice(0, 12)}…)`);
  } else if (allowUnverified) {
    log.warn('no published checksum for this release — continuing because --allow-unverified was given');
  } else {
    fs.rmSync(archivePath, { force: true });
    throw new Error('no published checksum available for this Go release; re-run with --allow-unverified to accept it');
  }

  // Unpack into a temp sibling then swap, so an interrupted extract never
  // leaves a half-written toolchain that later runs would trust.
  const staging = `${target}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  extract(archivePath, staging);
  fs.rmSync(target, { recursive: true, force: true });
  paths.ensureDir(path.dirname(target));
  fs.renameSync(staging, target);

  const probed = probe(goBin);
  if (!probed) {
    throw new Error(`the unpacked toolchain at ${goBin} is not runnable`);
  }

  // The unpacked toolchain is what we keep; holding the ~70 MB archive too
  // would double the footprint on a VM for no benefit.
  fs.rmSync(archivePath, { force: true });

  log.ok(`Go ${formatVersion(probed.version)} ready at ${target}`);
  return { bin: goBin, goroot: path.join(target, 'go'), version: probed.version, source: 'downloaded' };
}

/**
 * Resolve a Go toolchain that satisfies go.mod, downloading one if needed.
 *
 * Order: WAND_AGENT_GO_BIN → a toolchain this package already downloaded →
 * the system `go` → a fresh download.
 */
async function ensureGo(options = {}) {
  const { requestedVersion = null, allowUnverified = false, offline = false } = options;
  const min = requiredGoVersion();
  const minText = formatVersion(min);

  const explicit = process.env.WAND_AGENT_GO_BIN;
  if (explicit) {
    const probed = probe(explicit);
    if (!probed) throw new Error(`WAND_AGENT_GO_BIN=${explicit} is not a runnable go binary`);
    if (compareVersions(probed.version, min) < 0) {
      throw new Error(
        `WAND_AGENT_GO_BIN points at Go ${formatVersion(probed.version)} but this module needs ${minText}+`,
      );
    }
    log.ok(`using Go ${formatVersion(probed.version)} from WAND_AGENT_GO_BIN`);
    return { ...probed, goroot: null, source: 'env' };
  }

  if (!requestedVersion) {
    for (const candidate of cachedToolchains()) {
      if (compareVersions(candidate.version, min) >= 0) {
        log.ok(`using cached Go ${formatVersion(candidate.version)}`);
        return { ...candidate, source: 'cache' };
      }
    }

    const systemGo = which('go');
    if (systemGo) {
      const probed = probe(systemGo);
      if (probed && compareVersions(probed.version, min) >= 0) {
        log.ok(`using system Go ${formatVersion(probed.version)} (${systemGo})`);
        return { ...probed, goroot: null, source: 'system' };
      }
      if (probed) {
        log.warn(`system Go ${formatVersion(probed.version)} is older than the required ${minText}`);
      }
    } else {
      log.info(`no Go on PATH; this module needs ${minText}+`);
    }
  }

  if (offline) {
    throw new Error(`no usable Go ${minText}+ toolchain found and downloads are disabled`);
  }

  let release = null;
  if (requestedVersion && requestedVersion !== 'latest') {
    release = lookupRelease(requestedVersion);
    if (!release) throw new Error(`Go ${requestedVersion} was not found in the official release manifest`);
  } else if (requestedVersion === 'latest') {
    release = lookupRelease('latest');
    if (!release) throw new Error('could not reach the Go release manifest to resolve the latest version');
  } else {
    release = pinnedRelease();
    if (release && compareVersions(release.version, min) < 0) {
      // go.mod moved past the pin: fall back to whatever is current.
      release = lookupRelease('latest') || release;
    }
    if (!release) {
      release = lookupRelease('latest');
    }
  }

  if (!release) {
    throw new Error(`no Go build is published for ${goPlatform().key}`);
  }
  if (compareVersions(release.version, min) < 0) {
    throw new Error(
      `the resolved Go ${formatVersion(release.version)} is older than the required ${minText}`,
    );
  }

  return downloadToolchain(release, { allowUnverified });
}

module.exports = {
  ensureGo,
  requiredGoVersion,
  parseVersion,
  formatVersion,
  compareVersions,
  goPlatform,
  probe,
  cachedToolchains,
  mirrors,
};
