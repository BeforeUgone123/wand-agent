'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const go = require('./go');
const log = require('./log');
const paths = require('./paths');
const { run } = require('./proc');

const BUILD_INFO = 'build-info.json';

function buildInfoPath(dir) {
  return path.join(dir, BUILD_INFO);
}

function readBuildInfo(dir) {
  try {
    return JSON.parse(fs.readFileSync(buildInfoPath(dir), 'utf8'));
  } catch {
    return null;
  }
}

function newestSourceMtime() {
  let newest = 0;
  for (const file of paths.sourceFiles()) {
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs > newest) newest = stat.mtimeMs;
    } catch {
      // a missing source file will surface as a build error later
    }
  }
  return newest;
}

// A binary is current when it exists and is at least as new as every Go source
// file shipped with the package.
function isUpToDate(binary) {
  if (!binary) return false;
  let stat;
  try {
    stat = fs.statSync(binary);
  } catch {
    return false;
  }
  return stat.mtimeMs >= newestSourceMtime();
}

function buildEnv(toolchain) {
  const env = { ...process.env };

  if (toolchain.goroot) {
    env.GOROOT = toolchain.goroot;
    env.PATH = `${path.join(toolchain.goroot, 'bin')}${path.delimiter}${env.PATH || ''}`;
  }

  // goproxy.cn keeps `go build` working from mainland China, which is where the
  // Fusion Development Engine VM sits. An explicit GOPROXY always wins.
  if (!env.GOPROXY) {
    env.GOPROXY = 'https://goproxy.cn,https://proxy.golang.org,direct';
  }

  // Reproducible enough and independent of a .git directory that may not exist
  // inside an npm tarball.
  env.GOFLAGS = env.GOFLAGS ? `${env.GOFLAGS} -buildvcs=false` : '-buildvcs=false';

  // A root-owned or read-only HOME (some global-install setups) would break the
  // default module/build caches; keep them beside our own cache instead.
  const home = os.homedir();
  if (!home || !paths.isWritable(home)) {
    env.GOCACHE = env.GOCACHE || path.join(paths.cacheRoot(), 'go-build');
    env.GOMODCACHE = env.GOMODCACHE || path.join(paths.cacheRoot(), 'go-mod');
  }

  return env;
}

/**
 * Make sure a runnable wand-agent binary exists, compiling it if necessary.
 * Returns the absolute path to the binary.
 */
async function ensureBinary(options = {}) {
  const { force = false, goVersion = null, allowUnverified = false, offline = false } = options;

  const existing = paths.resolveBinary();
  if (!force && isUpToDate(existing)) {
    return existing;
  }

  if (process.platform === 'win32') {
    throw new Error('wand-agent needs a Unix PTY; Windows is not supported (use WSL)');
  }

  if (existing) {
    log.info('sources are newer than the installed binary — rebuilding');
  }

  const toolchain = await go.ensureGo({
    requestedVersion: goVersion,
    allowUnverified,
    offline,
  });

  const outDir = paths.ensureDir(paths.buildDir());
  const target = path.join(outDir, paths.binaryName());
  const staging = `${target}.tmp`;

  log.step(`building wand-agent with Go ${go.formatVersion(toolchain.version)}`);
  const status = run(
    toolchain.bin,
    ['build', '-trimpath', '-ldflags', '-s -w', '-o', staging, '.'],
    { cwd: paths.packageRoot, env: buildEnv(toolchain) },
  );
  if (status !== 0) {
    fs.rmSync(staging, { force: true });
    throw new Error(`go build failed with exit code ${status}`);
  }

  fs.rmSync(target, { force: true });
  fs.renameSync(staging, target);
  fs.chmodSync(target, 0o755);

  fs.writeFileSync(
    buildInfoPath(outDir),
    `${JSON.stringify(
      {
        goVersion: go.formatVersion(toolchain.version),
        goSource: toolchain.source,
        platform: go.goPlatform().key,
        packageVersion: require('../../package.json').version,
      },
      null,
      2,
    )}\n`,
  );

  log.ok(`binary ready: ${target}`);
  return target;
}

module.exports = { ensureBinary, isUpToDate, readBuildInfo, newestSourceMtime };
