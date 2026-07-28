'use strict';

// Minimal flag parser for the JS-side subcommands. The Go binary keeps its own
// flag set: anything meant for it is passed through untouched.

function parseFlags(argv, spec = {}) {
  const booleans = new Set(spec.booleans || []);
  const aliases = spec.aliases || {};
  const flags = {};
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];

    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (!token.startsWith('-') || token === '-') {
      positional.push(token);
      continue;
    }

    let name = token.replace(/^--?/, '');
    let value = null;
    const eq = name.indexOf('=');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    name = aliases[name] || name;

    if (booleans.has(name)) {
      flags[name] = value === null ? true : !/^(0|false|no)$/i.test(value);
      continue;
    }

    if (value === null) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('-') && next !== '-')) {
        throw new Error(`flag --${name} needs a value`);
      }
      value = next;
      i += 1;
    }
    flags[name] = value;
  }

  return { flags, positional };
}

function asInt(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${label} must be a positive integer, got "${value}"`);
  }
  return n;
}

module.exports = { parseFlags, asInt };
