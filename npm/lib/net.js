'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { which, run, capture } = require('./proc');
const log = require('./log');

// Downloads go through curl/wget when available: they already honour
// http_proxy/https_proxy, show a progress bar for the ~70 MB Go archive, and
// exist on every target VM. The Node fallback keeps the package working on a
// stripped-down image that has neither.

function fetchText(url) {
  const curl = which('curl');
  if (curl) {
    const res = capture(curl, ['-fsSL', '--connect-timeout', '20', url]);
    if (res.status === 0) return res.stdout;
    return null;
  }
  const wget = which('wget');
  if (wget) {
    const res = capture(wget, ['-q', '-O', '-', url]);
    if (res.status === 0) return res.stdout;
    return null;
  }
  return null;
}

function downloadWithNode(url, dest) {
  // Synchronous-looking wrapper around a promise: callers are all in async
  // command handlers.
  const https = require('node:https');
  const http = require('node:http');

  return new Promise((resolve, reject) => {
    const visit = (target, redirects) => {
      if (redirects > 10) {
        reject(new Error('too many redirects'));
        return;
      }
      const mod = target.startsWith('http://') ? http : https;
      const req = mod.get(target, { timeout: 60000 }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          visit(new URL(res.headers.location, target).toString(), redirects + 1);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status}`));
          return;
        }
        const total = Number(res.headers['content-length'] || 0);
        let seen = 0;
        let lastReport = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (chunk) => {
          seen += chunk.length;
          const now = Date.now();
          if (total && now - lastReport > 1000) {
            lastReport = now;
            log.info(`downloading… ${Math.round((seen / total) * 100)}%`);
          }
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('connection timed out')));
      req.on('error', reject);
    };
    visit(url, 0);
  });
}

async function download(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partial = `${dest}.part`;
  try {
    fs.rmSync(partial, { force: true });
  } catch {
    // best effort
  }

  const curl = which('curl');
  if (curl) {
    const status = run(curl, [
      '-fL',
      '--retry', '3',
      '--retry-delay', '1',
      '--connect-timeout', '20',
      '--progress-bar',
      '-o', partial,
      url,
    ]);
    if (status !== 0) throw new Error(`curl failed with exit code ${status}`);
    fs.renameSync(partial, dest);
    return dest;
  }

  const wget = which('wget');
  if (wget) {
    const status = run(wget, ['--tries=3', '--timeout=20', '-O', partial, url]);
    if (status !== 0) throw new Error(`wget failed with exit code ${status}`);
    fs.renameSync(partial, dest);
    return dest;
  }

  await downloadWithNode(url, partial);
  fs.renameSync(partial, dest);
  return dest;
}

module.exports = { download, fetchText };
