'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const log = require('./log');
const paths = require('./paths');
const { which, run, capture, isRoot } = require('./proc');

const DEFAULT_UNIT = 'wand-agent';

function unitName(name) {
  const base = name || DEFAULT_UNIT;
  if (!/^[A-Za-z0-9_.-]+$/.test(base)) {
    throw new Error(`invalid service name "${base}"`);
  }
  return base.endsWith('.service') ? base : `${base}.service`;
}

// A systemctl binary is not enough: containers often ship one while PID 1 is
// something else entirely, and every unit action would then fail confusingly.
function systemdAvailable() {
  return Boolean(which('systemctl')) && fs.existsSync('/run/systemd/system');
}

function assertSystemd() {
  if (systemdAvailable()) return;
  throw new Error(
    'systemd is not running here. Start the agent under your own supervisor instead:\n' +
    '  wand-agent --host <ip> --token <token>\n' +
    '(zinit, nohup or a tmux session all work; see the README for a zinit unit).',
  );
}

function systemctl() {
  assertSystemd();
  return which('systemctl');
}

function systemctlArgs(userMode) {
  return userMode ? ['--user'] : [];
}

// Who the PTY sessions should belong to. Running the agent as root would hand
// out root shells over the network, so a sudo-invoked install targets the
// calling user instead.
function defaultServiceUser() {
  if (process.env.SUDO_USER) return process.env.SUDO_USER;
  if (typeof os.userInfo === 'function') {
    try {
      return os.userInfo().username;
    } catch {
      // fall through
    }
  }
  return process.env.USER || 'root';
}

// The VM bridge address the HarmonyOS device connects to. 172.16.100.x is the
// Fusion Development Engine default, so it wins when present.
function detectBridgeAddress() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      const family = entry.family === 'IPv4' || entry.family === 4;
      if (!family || entry.internal) continue;
      candidates.push(entry.address);
    }
  }
  const fusion = candidates.find((addr) => addr.startsWith('172.16.100.'));
  return fusion || candidates[0] || null;
}

function generateToken() {
  return crypto.randomBytes(16).toString('hex');
}

function envFilePath(userMode, unit) {
  const base = unit.replace(/\.service$/, '');
  if (userMode) {
    const home = os.homedir();
    return path.join(home, '.config', 'wand-agent', `${base}.env`);
  }
  return path.join('/etc', 'wand-agent', `${base}.env`);
}

function unitFilePath(userMode, unit) {
  if (userMode) {
    return path.join(os.homedir(), '.config', 'systemd', 'user', unit);
  }
  return path.join('/etc/systemd/system', unit);
}

// The unit must not point into node_modules: upgrading or removing the npm
// package would leave systemd restarting a binary that no longer exists. The
// service gets its own copy at a stable path instead.
function runtimeBinaryPath(userMode) {
  if (userMode) {
    return path.join(os.homedir(), '.local', 'lib', 'wand-agent', 'wand-agent');
  }
  return '/usr/local/lib/wand-agent/wand-agent';
}

// Write a file that may live under /etc: as root we write directly, otherwise
// we stage it and let `sudo install` place it with the right mode and owner.
function writePrivileged(dest, content, mode, userMode) {
  if (userMode || isRoot()) {
    paths.ensureDir(path.dirname(dest));
    fs.writeFileSync(dest, content, { mode });
    fs.chmodSync(dest, mode);
    return;
  }

  const sudo = which('sudo');
  const install = which('install');
  if (!sudo || !install) {
    throw new Error(`writing ${dest} needs root; re-run with sudo (or use --user for a user-level service)`);
  }

  const staging = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wand-agent-')), path.basename(dest));
  fs.writeFileSync(staging, content, { mode: 0o600 });

  const mkdir = run(sudo, ['install', '-d', '-m', '0755', path.dirname(dest)]);
  if (mkdir !== 0) throw new Error(`could not create ${path.dirname(dest)} (sudo install exited ${mkdir})`);

  const status = run(sudo, ['install', '-m', mode.toString(8).padStart(4, '0'), '-o', 'root', '-g', 'root', staging, dest]);
  fs.rmSync(path.dirname(staging), { recursive: true, force: true });
  if (status !== 0) throw new Error(`could not write ${dest} (sudo install exited ${status})`);
}

function removePrivileged(target, userMode) {
  if (!fs.existsSync(target) && !userMode) {
    // /etc may not be readable to us; try the removal anyway.
  }
  if (userMode || isRoot()) {
    fs.rmSync(target, { force: true });
    return;
  }
  const sudo = which('sudo');
  if (!sudo) throw new Error(`removing ${target} needs root; re-run with sudo`);
  run(sudo, ['rm', '-f', target]);
}

function runSystemctl(userMode, args, { privileged = true } = {}) {
  const bin = systemctl();
  const full = [...systemctlArgs(userMode), ...args];
  if (userMode || isRoot() || !privileged) {
    return run(bin, full);
  }
  const sudo = which('sudo');
  if (!sudo) throw new Error('this action needs root; re-run with sudo (or use --user)');
  return run(sudo, [bin, ...full]);
}

function buildExecStart(binary, opts) {
  const args = [binary, '--host', opts.host, '--port', String(opts.port)];
  if (opts.shell) args.push('--shell', opts.shell);
  if (opts.maxSessions) args.push('--max-sessions', String(opts.maxSessions));
  if (opts.allowOrigins) args.push('--allow-origins', opts.allowOrigins);
  if (opts.allowQueryToken === false) args.push('--allow-query-token=false');
  // The token is never on the command line: it would show up in `ps` for every
  // user on the box. It arrives through the 0600 EnvironmentFile instead.
  return args
    .map((part) => (/[\s"'\\]/.test(part) ? JSON.stringify(part) : part))
    .join(' ');
}

function renderUnit(binary, opts) {
  const lines = [
    '[Unit]',
    'Description=wand-agent WebSocket PTY for Emberline',
    'Documentation=https://github.com/BeforeUgone123/wand-agent',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
  ];

  if (!opts.userMode) {
    lines.push(`User=${opts.serviceUser}`);
  }
  lines.push(
    `EnvironmentFile=${opts.envFile}`,
    `ExecStart=${buildExecStart(binary, opts)}`,
    'Restart=always',
    'RestartSec=2',
    '',
    '[Install]',
    `WantedBy=${opts.userMode ? 'default.target' : 'multi-user.target'}`,
    '',
  );
  return lines.join('\n');
}

async function install(binary, opts) {
  const unit = unitName(opts.name);
  const userMode = Boolean(opts.userMode);
  const envFile = envFilePath(userMode, unit);
  const unitFile = unitFilePath(userMode, unit);

  systemctl(); // fail early with a clear message when systemd is absent

  let execBinary = binary;
  if (opts.copyBinary !== false) {
    execBinary = runtimeBinaryPath(userMode);
    log.step(`installing the binary to ${execBinary}`);
    writePrivileged(execBinary, fs.readFileSync(binary), 0o755, userMode);
  }

  const resolved = {
    ...opts,
    userMode,
    envFile,
    serviceUser: opts.serviceUser || defaultServiceUser(),
  };

  log.step(`writing ${envFile}`);
  writePrivileged(envFile, `WAND_AGENT_TOKEN=${opts.token}\n`, 0o600, userMode);

  log.step(`writing ${unitFile}`);
  writePrivileged(unitFile, renderUnit(execBinary, resolved), 0o644, userMode);

  log.step('systemctl daemon-reload');
  if (runSystemctl(userMode, ['daemon-reload']) !== 0) {
    throw new Error('systemctl daemon-reload failed');
  }

  log.step(`systemctl enable --now ${unit}`);
  if (runSystemctl(userMode, ['enable', '--now', unit]) !== 0) {
    throw new Error(`could not start ${unit}; inspect it with \`wand-agent service logs\``);
  }

  if (userMode) {
    log.warn(
      'user services stop when your last session ends — run `loginctl enable-linger` ' +
      'to keep the agent alive after logout',
    );
  }

  return { unit, unitFile, envFile, execBinary, userMode };
}

function uninstall(opts) {
  const unit = unitName(opts.name);
  const userMode = Boolean(opts.userMode);

  runSystemctl(userMode, ['disable', '--now', unit]);
  removePrivileged(unitFilePath(userMode, unit), userMode);
  removePrivileged(envFilePath(userMode, unit), userMode);
  if (opts.keepBinary !== true) {
    removePrivileged(runtimeBinaryPath(userMode), userMode);
  }
  runSystemctl(userMode, ['daemon-reload']);
  return unit;
}

function control(action, opts) {
  const unit = unitName(opts.name);
  const userMode = Boolean(opts.userMode);

  if (action === 'status') {
    // Read-only: never escalate, and a "not running" status is not an error we
    // should turn into a stack trace.
    return runSystemctl(userMode, ['status', '--no-pager', unit], { privileged: false });
  }

  if (action === 'logs') {
    const journalctl = which('journalctl');
    if (!journalctl) throw new Error('journalctl was not found on PATH');
    const args = [...(userMode ? ['--user'] : []), '-u', unit, '-n', String(opts.lines || 100)];
    if (opts.follow) args.push('-f');
    return run(journalctl, args);
  }

  return runSystemctl(userMode, [action, unit]);
}

function readToken(opts) {
  const unit = unitName(opts.name);
  const file = envFilePath(Boolean(opts.userMode), unit);
  const res = isRoot() || opts.userMode
    ? { status: 0, stdout: (() => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } })() }
    : capture(which('sudo') || 'sudo', ['cat', file]);
  const match = (res.stdout || '').match(/^WAND_AGENT_TOKEN=(.*)$/m);
  return match ? match[1].trim() : null;
}

module.exports = {
  install,
  uninstall,
  control,
  readToken,
  unitName,
  systemdAvailable,
  assertSystemd,
  detectBridgeAddress,
  generateToken,
  defaultServiceUser,
  envFilePath,
  unitFilePath,
  runtimeBinaryPath,
  renderUnit,
};
