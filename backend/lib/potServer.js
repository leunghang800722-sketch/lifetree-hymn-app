// Self-healing local BotGuard Proof-of-Origin Token (PO-Token) HTTP provider
// supervisor (`127.0.0.1:4416`). Works completely locally via Node.js with zero
// Google account, zero cookies, zero external proxy, and zero VPN modification.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { YTDLP } from './ytdlpBin.js';

const POT_PORT = Number(process.env.ODELY_POT_PORT || 4416);
const POT_HOST = '127.0.0.1';
const DEFAULT_SCRIPT = path.join(os.homedir(), '.hymn-deploy', 'bgutil-pot-server', 'server', 'build', 'main.js');

let childProc = null;
let monitorTimer = null;
let starting = false;
let prewarmed = false;

function isTestOrStubEnv() {
  if (process.env.ODELY_DISABLE_POT_SERVER === '1' || process.env.NODE_TEST_CONTEXT) return true;
  const bin = String(process.env.YTDLP_BIN || YTDLP || '');
  if (!bin || bin === '/usr/bin/false') return true;
  if (/^\/(?:private\/)?(?:tmp|var\/folders)\//.test(bin)) return true;
  return false;
}

function getServerScriptPath() {
  const p = process.env.ODELY_POT_SERVER_SCRIPT || DEFAULT_SCRIPT;
  try {
    return fs.statSync(p).isFile() ? p : null;
  } catch (_) {
    return null;
  }
}

export function checkPotPortOpen(port = POT_PORT, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (_) {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try {
      sock.connect(port, POT_HOST);
    } catch (_) {
      finish(false);
    }
  });
}

async function prewarmIntegrityToken() {
  if (prewarmed) return;
  prewarmed = true;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 25000);
    if (t.unref) t.unref();
    try {
      const r = await fetch(`http://${POT_HOST}:${POT_PORT}/get_pot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content_binding: 'PG_J_0gsMXA' }),
        signal: ctrl.signal,
      });
      if (r.ok) {
        console.log(`[pot-server] IntegrityToken pre-warmed on ${POT_HOST}:${POT_PORT}`);
      } else {
        prewarmed = false;
      }
    } finally {
      clearTimeout(t);
    }
  } catch (_) {
    prewarmed = false;
  }
}

async function ensureRunningOnce() {
  if (starting || isTestOrStubEnv()) return;
  const scriptPath = getServerScriptPath();
  if (!scriptPath) return;

  const alreadyOpen = await checkPotPortOpen();
  if (alreadyOpen) {
    if (!prewarmed) prewarmIntegrityToken();
    return;
  }

  starting = true;
  prewarmed = false;
  try {
    const serverDir = path.dirname(path.dirname(scriptPath));
    const logFd = (() => {
      try { return fs.openSync('/tmp/hymn_bgutil_pot.log', 'a'); } catch (_) { return 'ignore'; }
    })();
    const proc = spawn(process.execPath, [scriptPath, '--port', String(POT_PORT)], {
      cwd: serverDir,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
      },
    });
    if (typeof logFd === 'number') {
      try { fs.closeSync(logFd); } catch (_) {}
    }
    proc.unref();
    childProc = proc;
    proc.on('exit', () => {
      if (childProc === proc) {
        childProc = null;
        prewarmed = false;
      }
    });
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => {
        const t = setTimeout(r, 250);
        if (t.unref) t.unref();
      });
      if (await checkPotPortOpen()) {
        console.log(`[pot-server] local PO-Token provider listening on ${POT_HOST}:${POT_PORT}`);
        prewarmIntegrityToken();
        break;
      }
    }
  } catch (e) {
    console.warn('[pot-server] failed to start local PO-Token server:', e?.message);
  } finally {
    starting = false;
  }
}

export function ensurePotServer() {
  if (isTestOrStubEnv()) return;
  ensureRunningOnce();
  if (!monitorTimer) {
    monitorTimer = setInterval(() => {
      ensureRunningOnce();
    }, 30 * 1000);
    if (monitorTimer.unref) monitorTimer.unref();
  }
}

export function shutdownPotServer() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  if (childProc) {
    const p = childProc;
    childProc = null;
    try { p.kill('SIGTERM'); } catch (_) {}
  }
}

process.on('exit', () => {
  if (childProc) {
    try { childProc.kill('SIGKILL'); } catch (_) {}
  }
});
