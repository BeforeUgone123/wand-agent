#!/usr/bin/env node
'use strict';

// postinstall: build the agent so the first `wand-agent` run starts instantly.
//
// This must never fail the install. A VM without network access, a locked-down
// npm prefix, or pnpm skipping lifecycle scripts entirely are all recoverable —
// `bin/wand-agent.js` rebuilds lazily on first use, and `wand-agent setup`
// forces it explicitly.

const build = require('./lib/build');
const log = require('./lib/log');

async function run() {
  if (process.env.WAND_AGENT_SKIP_INSTALL_BUILD) {
    log.info('WAND_AGENT_SKIP_INSTALL_BUILD is set — skipping the build');
    return;
  }

  if (process.platform === 'win32') {
    log.warn('wand-agent needs a Unix PTY; install it inside WSL or on the Linux VM');
    return;
  }

  try {
    await build.ensureBinary({});
    log.ok('run `wand-agent service install` to keep the agent running via systemd');
  } catch (err) {
    log.warn(`could not build during install: ${err.message}`);
    log.warn('run `wand-agent setup` once the problem is fixed, or `wand-agent doctor` to diagnose it');
  }
}

run().catch((err) => {
  log.warn(`postinstall skipped: ${err && err.message ? err.message : String(err)}`);
});
