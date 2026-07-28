'use strict';

// Every diagnostic goes to stderr so `wand-agent where` and friends keep a
// clean, pipeable stdout.

const useColor = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;

function paint(code, text) {
  return useColor ? `[${code}m${text}[0m` : text;
}

const dim = (t) => paint('2', t);
const bold = (t) => paint('1', t);
const red = (t) => paint('31', t);
const green = (t) => paint('32', t);
const yellow = (t) => paint('33', t);
const cyan = (t) => paint('36', t);

const TAG = cyan('wand-agent');

function info(msg) {
  console.error(`${TAG} ${msg}`);
}

function step(msg) {
  console.error(`${TAG} ${cyan('›')} ${msg}`);
}

function ok(msg) {
  console.error(`${TAG} ${green('✓')} ${msg}`);
}

function warn(msg) {
  console.error(`${TAG} ${yellow('!')} ${msg}`);
}

function fail(msg) {
  console.error(`${TAG} ${red('✗')} ${msg}`);
}

function plain(msg) {
  console.error(msg);
}

module.exports = { info, step, ok, warn, fail, plain, dim, bold, red, green, yellow, cyan };
