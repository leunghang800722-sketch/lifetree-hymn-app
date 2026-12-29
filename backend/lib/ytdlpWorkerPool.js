// Zero-queue persistent yt-dlp worker pool dedicated ONLY to foreground playback.
//
// Invariants (prevents head-of-line blocking under all conditions):
// 1. NEVER queues requests. `tryResolveFromPool()` only dispatches when a slot is
//    already warmed (`ready === true`) AND idle (`busy === false`).
// 2. If all slots are busy or still warming up, `tryResolveFromPool()` immediately
//    returns `null` in 0ms so `resolveAudio.js` runs concurrent `exec(yt-dlp)` with
//    zero waiting.
// 3. Background jobs (`/warm`, `keep-warm`, `warmColdBacklog`) never touch this pool.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { YTDLP } from './ytdlpBin.js';
import { ensurePotServer } from './potServer.js';

const WORKER_SCRIPT = fileURLToPath(new URL('./ytdlpWorker.py', import.meta.url));
const POOL_SIZE = Number(process.env.YTDLP_POOL_SIZE) > 0 ? Number(process.env.YTDLP_POOL_SIZE) : 3;
const WARMUP_VIDEO_ID = process.env.YTDLP_WARMUP_ID || 'PG_J_0gsMXA';
const WARMUP_TIMEOUT_MS = 35000;
const WARMUP_EXTRA = '-4 --extractor-args "youtube:player_client=web_music;skip=hls,translated_subs"';

let nextReqId = 1;
let poolStarted = false;
const slots = [];

function resolvePythonBin() {
  if (process.env.YTDLP_DISABLE_POOL === '1') return null;
  try {
    const realBin = fs.realpathSync(YTDLP);
    const pyBin = path.join(path.dirname(realBin), 'python3');
    if (fs.existsSync(pyBin)) {
      fs.accessSync(pyBin, fs.constants.X_OK);
      return pyBin;
    }
  } catch (_) {}
  return null;
}

function destroySlot(slot, reason) {
  slot.ready = false;
  slot.busy = false;
  if (slot.warmupTimer) {
    clearTimeout(slot.warmupTimer);
    slot.warmupTimer = null;
  }
  if (slot.rl) {
    try { slot.rl.close(); } catch (_) {}
    slot.rl = null;
  }
  if (slot.proc) {
    const p = slot.proc;
    slot.proc = null;
    try { p.kill('SIGKILL'); } catch (_) {}
  }
  if (slot.pending) {
    const pending = slot.pending;
    slot.pending = null;
    clearTimeout(pending.timer);
    pending.reject(new Error(reason || 'ytdlp pool worker terminated'));
  }
}

function sendToSlot(slot, youtubeId, fmt, extra, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!slot.proc || slot.proc.exitCode !== null || slot.proc.killed) {
      reject(new Error('slot process not running'));
      return;
    }
    const id = nextReqId++;
    const timer = setTimeout(() => {
      if (slot.pending && slot.pending.id === id) {
        destroySlot(slot, `ytdlp pool worker#${slot.index} timeout after ${timeoutMs}ms`);
        scheduleSlotBoot(slot, 2000);
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    slot.pending = { id, resolve, reject, timer };
    const payload = JSON.stringify({
      id,
      url: `https://www.youtube.com/watch?v=${youtubeId}`,
      fmt,
      extra: extra || '',
    });
    try {
      slot.proc.stdin.write(payload + '\n');
    } catch (e) {
      destroySlot(slot, e?.message || 'worker stdin write failed');
      scheduleSlotBoot(slot, 2000);
    }
  });
}

function bootSlot(slot) {
  const pyBin = resolvePythonBin();
  if (!pyBin) return;
  destroySlot(slot, 'rebooting slot');
  slot.pyBin = pyBin;
  try {
    const proc = spawn(pyBin, ['-u', WORKER_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
      },
    });
    proc.unref();
    slot.proc = proc;
    slot.rl = readline.createInterface({ input: proc.stdout });
    slot.rl.on('line', (line) => {
      if (!slot.pending) return;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { return; }
      if (msg.id !== slot.pending.id) return;
      const pending = slot.pending;
      slot.pending = null;
      clearTimeout(pending.timer);
      if (msg.ok && typeof msg.url === 'string' && msg.url.startsWith('http')) {
        pending.resolve(msg.url);
      } else {
        pending.reject(new Error(msg.err || 'worker resolve failed'));
      }
    });
    proc.on('exit', () => {
      if (slot.proc === proc) {
        destroySlot(slot, `ytdlp pool worker#${slot.index} exited`);
        scheduleSlotBoot(slot, 3000);
      }
    });
    proc.on('error', () => {
      if (slot.proc === proc) {
        destroySlot(slot, `ytdlp pool worker#${slot.index} spawn error`);
      }
    });

    // Warm player.js in background before marking ready=true
    slot.busy = true;
    const t0 = Date.now();
    sendToSlot(slot, WARMUP_VIDEO_ID, 'bestaudio[ext=m4a]/bestaudio', WARMUP_EXTRA, WARMUP_TIMEOUT_MS)
      .then(() => {
        slot.busy = false;
        slot.ready = true;
        console.log(`[ytdlp-pool] worker#${slot.index} ready (player.js warmed in ${Date.now() - t0}ms)`);
      })
      .catch((e) => {
        slot.busy = false;
        slot.ready = false;
        console.warn(`[ytdlp-pool] worker#${slot.index} warmup failed (${e?.message || e}), retrying in 15s`);
        destroySlot(slot, 'warmup failed');
        scheduleSlotBoot(slot, 15000);
      });
  } catch (_) {
    slot.busy = false;
    slot.ready = false;
  }
}

function scheduleSlotBoot(slot, delayMs) {
  if (process.env.YTDLP_DISABLE_POOL === '1' || process.env.NODE_TEST_CONTEXT) return;
  if (slot.warmupTimer) clearTimeout(slot.warmupTimer);
  slot.warmupTimer = setTimeout(() => {
    slot.warmupTimer = null;
    bootSlot(slot);
  }, delayMs);
  if (slot.warmupTimer.unref) slot.warmupTimer.unref();
}

export function initYtdlpPool() {
  if (poolStarted) return;
  if (process.env.YTDLP_DISABLE_POOL === '1' || process.env.NODE_TEST_CONTEXT) return;
  const pyBin = resolvePythonBin();
  if (!pyBin) return;
  poolStarted = true;
  ensurePotServer();
  for (let i = 0; i < POOL_SIZE; i++) {
    const slot = { index: i + 1, proc: null, rl: null, pyBin: null, ready: false, busy: false, pending: null, warmupTimer: null };
    slots.push(slot);
    // Give potServer ~2.5s to listen + prewarm on boot, then stagger workers by 3.5s
    scheduleSlotBoot(slot, i * 3500 + 2500);
  }
}

process.on('exit', () => {
  for (const slot of slots) {
    if (slot.proc) {
      try { slot.proc.kill('SIGKILL'); } catch (_) {}
    }
  }
});

const FG_RESERVED_SLOTS = 2;

// Synchronously picks a warmed, idle worker or returns null in 0ms (NEVER queues).
// Foreground callers (`opts.foreground !== false`) can take any ready idle slot.
// Background callers (`opts.foreground === false`) can ONLY borrow a slot when
// strictly more than `FG_RESERVED_SLOTS` (2) workers are idle, guaranteeing at
// least 2 warm workers stay reserved exclusively for foreground playback while
// eliminating 2.5MB cold CLI `player.js` downloads for serialized background warms.
export function tryResolveFromPool(youtubeId, strat, timeoutMs, opts = {}) {
  initYtdlpPool();
  const pyBin = resolvePythonBin();
  if (!pyBin) return null;

  const isFg = opts?.foreground !== false;
  const idleReady = [];
  for (const slot of slots) {
    if (slot.ready && !slot.busy && slot.proc && slot.proc.exitCode === null) {
      // If yt-dlp symlink switched to another venv slot, recycle this worker lazily
      if (slot.pyBin !== pyBin) {
        scheduleSlotBoot(slot, 100);
        continue;
      }
      idleReady.push(slot);
    }
  }
  if (!idleReady.length) return null;
  if (!isFg && idleReady.length <= FG_RESERVED_SLOTS) {
    return null;
  }
  const slot = idleReady[0];
  slot.busy = true;
  return sendToSlot(slot, youtubeId, strat.fmt, strat.extra || '', timeoutMs)
    .finally(() => {
      if (slot.proc && slot.proc.exitCode === null) {
        slot.busy = false;
      }
    });
}

export function getPoolStats() {
  return {
    total: slots.length,
    ready: slots.filter((s) => s.ready && !s.busy).length,
    busy: slots.filter((s) => s.busy).length,
  };
}

export function shutdownPoolForTest() {
  for (const slot of slots) destroySlot(slot, 'shutdown');
  slots.length = 0;
  poolStarted = false;
}
