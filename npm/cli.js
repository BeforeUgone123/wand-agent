'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseFlags, asInt } = require('./lib/args');
const build = require('./lib/build');
const go = require('./lib/go');
const log = require('./lib/log');
const paths = require('./lib/paths');
const service = require('./lib/service');
const { which, capture } = require('./lib/proc');

const pkg = require('../package.json');

const HELP = `wand-agent ${pkg.version} — WebSocket PTY agent for Emberline

USAGE
  wand-agent [agent flags...]        build if needed, then run the agent
  wand-agent <command> [options]

COMMANDS
  setup                 detect or download Go, then build the binary
  run [agent flags...]  explicitly run the agent (same as passing flags directly)
  service <action>      manage the systemd unit (see below)
  doctor                print toolchain, binary and systemd diagnostics
  where                 print the path of the built binary
  clean [--all]         drop the cached Go toolchain (--all also drops the build)
  version               print package and build information
  selftest              run the offline unit checks
  help                  show this message

SERVICE ACTIONS
  service install       build, write a 0600 EnvironmentFile + unit, enable --now
  service uninstall     stop, disable and remove the unit and its EnvironmentFile
  service status|start|stop|restart
  service logs [--follow] [--lines N]
  service token         print the token stored for the installed service

SERVICE INSTALL OPTIONS
  --host <ip>           bind address; defaults to the detected bridge address
  --port <n>            listen port (default 8765)
  --token <token>       auth token; a random one is generated when omitted
  --shell <path>        login shell for new sessions (default: your $SHELL)
  --max-sessions <n>    concurrent PTY limit (default 16)
  --allow-origins <l>   strict comma-separated Origin allowlist
  --allow-query-token=false   reject legacy ?token= auth
  --user                install a systemd --user unit instead of a system one
  --name <name>         unit name (default wand-agent)
  --service-user <u>    system unit only: user the shells run as
  --dry-run             print the unit and EnvironmentFile without writing them
  --no-copy-binary      point the unit at the package build instead of copying
                        it to a stable path (development only)

BUILD OPTIONS (setup, run, service install)
  --go-version <v>      use a specific Go release, or "latest"
  --allow-unverified    accept a Go archive with no published checksum
  --offline             never download a toolchain
  --force               rebuild even when the binary looks current

ENVIRONMENT
  WAND_AGENT_TOKEN      auth token read by the agent itself
  WAND_AGENT_GO_BIN     use this go binary instead of detecting one
  WAND_AGENT_GO_MIRROR  comma-separated Go download mirrors
  WAND_AGENT_CACHE      cache root for toolchains and build output
  WAND_AGENT_BIN        use a prebuilt agent binary and skip building
  GOPROXY               module proxy (defaults to goproxy.cn,proxy.golang.org,direct)
`;

const BUILD_BOOLEANS = ['allow-unverified', 'offline', 'force'];

function buildOptions(flags) {
  return {
    force: Boolean(flags.force),
    goVersion: flags['go-version'] || null,
    allowUnverified: Boolean(flags['allow-unverified']),
    offline: Boolean(flags.offline),
  };
}

async function runAgent(argv) {
  const binary = await build.ensureBinary({});
  const child = spawn(binary, argv, { stdio: 'inherit' });

  // Keep the shim transparent: forward the signals a supervisor or a terminal
  // would send, and exit exactly the way the agent did.
  const forward = (signal) => () => {
    if (child.exitCode === null) child.kill(signal);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];
  for (const signal of signals) process.on(signal, forward(signal));

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      for (const s of signals) process.removeAllListeners(s);
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code === null ? 1 : code);
    });
  });
}

async function cmdSetup(argv) {
  const { flags } = parseFlags(argv, { booleans: BUILD_BOOLEANS });
  const binary = await build.ensureBinary(buildOptions(flags));
  console.log(binary);
  return 0;
}

function cmdWhere() {
  const binary = paths.resolveBinary();
  if (!binary) {
    log.fail('no binary built yet — run `wand-agent setup`');
    return 1;
  }
  console.log(binary);
  return 0;
}

function cmdClean(argv) {
  const { flags } = parseFlags(argv, { booleans: ['all'] });
  const targets = [paths.toolchainDir(), paths.downloadDir()];
  if (flags.all) targets.push(paths.buildDir(), path.join(paths.cacheRoot(), 'build'));

  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    log.ok(`removed ${target}`);
  }
  if (flags.all) log.info('run `wand-agent setup` to rebuild');
  return 0;
}

function cmdVersion() {
  console.log(`wand-agent ${pkg.version}`);
  const dir = paths.buildDir();
  const info = build.readBuildInfo(dir) || build.readBuildInfo(path.join(paths.cacheRoot(), 'build'));
  if (info) {
    console.log(`built with Go ${info.goVersion} (${info.goSource}) for ${info.platform}`);
  } else {
    console.log('not built yet');
  }
  return 0;
}

function cmdDoctor() {
  const min = go.requiredGoVersion();
  const platform = (() => {
    try {
      return go.goPlatform().key;
    } catch (err) {
      return `unsupported (${err.message})`;
    }
  })();

  const rows = [];
  rows.push(['package', `wand-agent ${pkg.version}`]);
  rows.push(['package root', paths.packageRoot]);
  rows.push(['node', `${process.version} (${process.platform}/${process.arch})`]);
  rows.push(['go platform', platform]);
  rows.push(['go required', `${go.formatVersion(min)}+ (from go.mod)`]);

  if (process.env.WAND_AGENT_GO_BIN) {
    const probed = go.probe(process.env.WAND_AGENT_GO_BIN);
    rows.push(['go (env)', probed ? `${go.formatVersion(probed.version)} — ${probed.bin}` : 'not runnable']);
  }

  const systemGo = which('go');
  if (systemGo) {
    const probed = go.probe(systemGo);
    const verdict = probed && go.compareVersions(probed.version, min) >= 0 ? 'usable' : 'too old';
    rows.push(['go (system)', probed ? `${go.formatVersion(probed.version)} — ${systemGo} — ${verdict}` : `${systemGo} — not runnable`]);
  } else {
    rows.push(['go (system)', 'not installed — a toolchain will be downloaded on demand']);
  }

  const cached = go.cachedToolchains();
  rows.push(['go (cached)', cached.length ? cached.map((c) => go.formatVersion(c.version)).join(', ') : 'none']);
  rows.push(['go mirrors', go.mirrors().join(' ')]);
  rows.push(['GOPROXY', process.env.GOPROXY || 'goproxy.cn,proxy.golang.org,direct (default)']);
  rows.push(['cache root', paths.cacheRoot()]);
  rows.push(['build dir', paths.buildDir()]);

  const binary = paths.resolveBinary();
  if (binary) {
    const fresh = build.isUpToDate(binary) ? 'up to date' : 'stale — will rebuild on next run';
    rows.push(['binary', `${binary} — ${fresh}`]);
    const info = build.readBuildInfo(path.dirname(binary));
    if (info) rows.push(['built with', `Go ${info.goVersion} (${info.goSource})`]);
  } else {
    rows.push(['binary', 'not built — run `wand-agent setup`']);
  }

  rows.push([
    'systemd',
    service.systemdAvailable() ? which('systemctl') : 'not running — use your own supervisor (zinit, nohup, tmux)',
  ]);

  const bridge = service.detectBridgeAddress();
  rows.push(['bridge address', bridge ? `${bridge} (suggested --host)` : 'none detected — pass --host explicitly']);
  rows.push(['login shell', process.env.SHELL || 'unset — pass --shell explicitly']);

  const width = rows.reduce((max, [key]) => Math.max(max, key.length), 0);
  for (const [key, value] of rows) {
    console.log(`${key.padEnd(width)}  ${value}`);
  }
  return 0;
}

async function cmdService(argv) {
  const action = argv[0];
  const rest = argv.slice(1);

  if (!action || action === 'help') {
    console.log(HELP);
    return action ? 0 : 1;
  }

  const { flags } = parseFlags(rest, {
    booleans: [...BUILD_BOOLEANS, 'user', 'follow', 'allow-query-token', 'dry-run', 'no-copy-binary', 'keep-binary'],
  });

  const common = {
    name: flags.name || 'wand-agent',
    userMode: Boolean(flags.user),
  };

  switch (action) {
    case 'install': {
      const dryRun = Boolean(flags['dry-run']);

      // Check systemd before anything expensive: nobody should sit through a
      // Go download and a full build only to be told units cannot be written.
      if (!dryRun) service.assertSystemd();

      const binary = dryRun
        ? paths.resolveBinary() || path.join(paths.buildDir(), paths.binaryName())
        : await build.ensureBinary(buildOptions(flags));

      const host = flags.host || service.detectBridgeAddress();
      if (!host) {
        throw new Error('could not detect a bridge address; pass --host <ip> explicitly');
      }
      if (!flags.host) {
        log.info(`no --host given; using the detected address ${host}`);
      }

      const token = flags.token || service.generateToken();
      if (!flags.token) log.info('no --token given; generated a random one');

      // systemd starts the agent without your interactive environment, so the
      // shell has to be pinned or every session falls back to /bin/sh.
      const shell = flags.shell || process.env.SHELL || null;
      if (!flags.shell && shell) log.info(`pinning the session shell to ${shell} (override with --shell)`);

      const port = flags.port ? asInt(flags.port, '--port') : 8765;
      const options = {
        ...common,
        host,
        port,
        token,
        shell,
        maxSessions: flags['max-sessions'] ? asInt(flags['max-sessions'], '--max-sessions') : null,
        allowOrigins: flags['allow-origins'] || null,
        allowQueryToken: flags['allow-query-token'],
        serviceUser: flags['service-user'] || null,
        copyBinary: flags['no-copy-binary'] ? false : undefined,
      };

      if (dryRun) {
        const unit = service.unitName(common.name);
        const envFile = service.envFilePath(common.userMode, unit);
        const unitFile = service.unitFilePath(common.userMode, unit);
        const execBinary = options.copyBinary === false
          ? binary
          : service.runtimeBinaryPath(common.userMode);
        log.plain('');
        log.plain(`--- ${envFile} (0600) ---`);
        log.plain(`WAND_AGENT_TOKEN=${token}`);
        log.plain('');
        log.plain(`--- ${unitFile} (0644) ---`);
        log.plain(service.renderUnit(execBinary, {
          ...options,
          envFile,
          serviceUser: options.serviceUser || service.defaultServiceUser(),
        }));
        if (options.copyBinary !== false) {
          log.plain(`(${binary} would be copied to ${execBinary} first)`);
        }
        log.warn('dry run — nothing was written and no service was started');
        return 0;
      }

      const result = await service.install(binary, options);

      log.ok(`${result.unit} is enabled and running`);
      log.plain('');
      log.plain(`  ${log.bold('Emberline 连接信息 / connect from Emberline')}`);
      log.plain(`    endpoint  ws://${host}:${port}/ws`);
      log.plain(`    token     ${token}`);
      log.plain('');
      log.plain(`  unit      ${result.unitFile}`);
      log.plain(`  env file  ${result.envFile} (0600)`);
      log.plain(`  logs      wand-agent service logs --follow${common.userMode ? ' --user' : ''}`);
      log.plain('');
      return 0;
    }

    case 'uninstall': {
      const unit = service.uninstall({ ...common, keepBinary: Boolean(flags['keep-binary']) });
      log.ok(`${unit} removed`);
      return 0;
    }

    case 'token': {
      const token = service.readToken(common);
      if (!token) {
        log.fail('no stored token found for this service');
        return 1;
      }
      console.log(token);
      return 0;
    }

    case 'status':
    case 'start':
    case 'stop':
    case 'restart':
      return service.control(action, common);

    case 'logs':
      return service.control('logs', {
        ...common,
        follow: Boolean(flags.follow),
        lines: flags.lines ? asInt(flags.lines, '--lines') : 100,
      });

    default:
      throw new Error(`unknown service action "${action}"`);
  }
}

function cmdSelftest() {
  const assert = require('node:assert/strict');

  // Version handling
  assert.deepEqual(go.parseVersion('go version go1.23.4 linux/arm64'), [1, 23, 4]);
  assert.deepEqual(go.parseVersion('go1.21'), [1, 21, 0]);
  assert.deepEqual(go.parseVersion('1.26.5'), [1, 26, 5]);
  assert.equal(go.parseVersion('not a version'), null);
  assert.equal(go.compareVersions([1, 21, 0], [1, 26, 5]), -1);
  assert.equal(go.compareVersions([1, 26, 5], [1, 26, 5]), 0);
  assert.equal(go.compareVersions([1, 30, 0], [1, 9, 0]), 1);

  // go.mod is the single source of truth for the minimum toolchain.
  const required = go.requiredGoVersion();
  assert.ok(Array.isArray(required) && required[0] === 1, 'go.mod must declare a Go 1.x requirement');

  // Pinned archive table covers the platforms we ship to.
  const pinnedTable = require('./lib/go-pinned.json');
  for (const key of ['linux-amd64', 'linux-arm64', 'darwin-arm64']) {
    assert.ok(pinnedTable.archives[key], `missing pinned archive for ${key}`);
    assert.match(pinnedTable.archives[key].sha256, /^[0-9a-f]{64}$/, `bad checksum for ${key}`);
  }
  assert.ok(
    go.compareVersions(go.parseVersion(pinnedTable.version), required) >= 0,
    'the pinned Go release must satisfy go.mod',
  );

  // Flag parsing
  const parsed = parseFlags(['--host', '10.0.0.1', '--user', '--port=9000', 'extra'], {
    booleans: ['user'],
  });
  assert.equal(parsed.flags.host, '10.0.0.1');
  assert.equal(parsed.flags.user, true);
  assert.equal(parsed.flags.port, '9000');
  assert.deepEqual(parsed.positional, ['extra']);
  assert.throws(() => parseFlags(['--host'], {}), /needs a value/);
  assert.equal(parseFlags(['--allow-query-token=false'], { booleans: ['allow-query-token'] }).flags['allow-query-token'], false);

  // Unit rendering: the token must never reach the command line.
  const unit = service.renderUnit('/opt/wand-agent', {
    host: '172.16.100.2',
    port: 8765,
    shell: '/usr/bin/fish',
    maxSessions: 8,
    envFile: '/etc/wand-agent/wand-agent.env',
    serviceUser: 'bruce',
    userMode: false,
    token: 'super-secret',
  });
  assert.ok(!unit.includes('super-secret'), 'the token must stay out of the unit file');
  assert.match(unit, /EnvironmentFile=\/etc\/wand-agent\/wand-agent\.env/);
  assert.match(unit, /ExecStart=\/opt\/wand-agent --host 172\.16\.100\.2 --port 8765 --shell \/usr\/bin\/fish --max-sessions 8/);
  assert.match(unit, /User=bruce/);
  assert.match(unit, /WantedBy=multi-user\.target/);

  const userUnit = service.renderUnit('/opt/wand-agent', {
    host: '127.0.0.1',
    port: 8765,
    envFile: `${os.homedir()}/.config/wand-agent/wand-agent.env`,
    userMode: true,
  });
  assert.ok(!userUnit.includes('User='), 'user units must not pin a User=');
  assert.match(userUnit, /WantedBy=default\.target/);

  assert.equal(service.unitName('wand-agent'), 'wand-agent.service');
  assert.equal(service.unitName('alt.service'), 'alt.service');
  assert.throws(() => service.unitName('bad name; rm -rf /'), /invalid service name/);

  // Tokens are 128-bit hex, matching what the agent generates for itself.
  assert.match(service.generateToken(), /^[0-9a-f]{32}$/);

  // The published package must carry the Go sources; otherwise no install can
  // ever build.
  for (const file of ['main.go', 'go.mod', 'go.sum']) {
    assert.ok(fs.existsSync(path.join(paths.packageRoot, file)), `${file} must ship with the package`);
  }
  const files = pkg.files || [];
  for (const entry of ['*.go', 'go.mod', 'go.sum', 'npm/', 'bin/']) {
    assert.ok(files.includes(entry), `package.json files[] must include ${entry}`);
  }

  // The Go side must accept the token through the environment, which is what
  // the systemd unit relies on.
  const mainGo = fs.readFileSync(path.join(paths.packageRoot, 'main.go'), 'utf8');
  assert.match(mainGo, /WAND_AGENT_TOKEN/, 'main.go must read WAND_AGENT_TOKEN');

  console.log('selftest: OK');
  return 0;
}

async function main(argv) {
  const first = argv[0];

  if (first === undefined || first.startsWith('-')) {
    if (first === '-h' || first === '--help') {
      console.log(HELP);
      return 0;
    }
    return runAgent(argv);
  }

  switch (first) {
    case 'run':
      return runAgent(argv.slice(1));
    case 'setup':
    case 'build':
      return cmdSetup(argv.slice(1));
    case 'service':
      return cmdService(argv.slice(1));
    case 'doctor':
      return cmdDoctor();
    case 'where':
      return cmdWhere();
    case 'clean':
      return cmdClean(argv.slice(1));
    case 'version':
      return cmdVersion();
    case 'selftest':
      return cmdSelftest();
    case 'help':
      console.log(HELP);
      return 0;
    default:
      throw new Error(`unknown command "${first}" — run \`wand-agent help\``);
  }
}

module.exports = { main, HELP };
