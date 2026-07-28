#!/usr/bin/env node
'use strict';

const { main } = require('../npm/cli');
const log = require('../npm/lib/log');

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0;
  })
  .catch((err) => {
    log.fail(err && err.message ? err.message : String(err));
    if (process.env.WAND_AGENT_DEBUG && err && err.stack) {
      log.plain(err.stack);
    }
    process.exitCode = 1;
  });
