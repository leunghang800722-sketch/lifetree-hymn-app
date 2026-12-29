import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';

const testStorage = '/tmp/odely-test-storage-pool';
fs.mkdirSync(`${testStorage}/public`, { recursive: true });
fs.writeFileSync(`${testStorage}/hymns.db`, '');
fs.writeFileSync(`${testStorage}/users.db`, '');
fs.writeFileSync(`${testStorage}/public/app-version.json`, '{}');
process.env.ODELY_BACKEND_STORAGE_ROOT = testStorage;
process.env.HLS_PLAYLIST_CACHE_FILE = `${testStorage}/hls-playlist-cache.json`;
process.env.YTDLP_BIN = '/usr/bin/false';

const { tryResolveFromPool, shutdownPoolForTest } = await import('../lib/ytdlpWorkerPool.js');
const {
  resolveAudioUrl,
  refreshAudioUrl,
  preVerifyUrl,
  isForegroundResolving,
  markForegroundResolveStart,
  markForegroundResolveEnd,
  registerForegroundActivity,
  __resetForegroundActivityForTest,
  __rateLimitStateForTest,
  STRATEGIES,
  isWebmAudioUrl,
  isPoisonedWebmEntry,
  cache,
  warmBuffer,
  buildMnFailoverCandidates,
  promoteWorkingUrl,
  __setResolverForTest,
} = await import('../lib/resolveAudio.js');
const { default: streamRoutes, createBgPacingTransform } = await import('../routes/stream.js');
const { default: hlsRoutes, fetchHeadBytes } = await import('../routes/hls.js');
const { default: express } = await import('express');

test('tryResolveFromPool never queues and returns null in 0ms when no idle slot', () => {
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) {
    const res = tryResolveFromPool(`vid_${i}`, { fmt: 'bestaudio', extra: '' }, 12000);
    assert.equal(res, null);
  }
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 20, `Expected <20ms for 20 synchronous checks, got ${elapsed}ms`);
  shutdownPoolForTest();
});

test('isForegroundResolving always resets to false even when resolve fails', async () => {
  assert.equal(isForegroundResolving(), false);
  markForegroundResolveStart();
  assert.equal(isForegroundResolving(), true);
  markForegroundResolveEnd();
  assert.equal(isForegroundResolving(), false);

  await assert.rejects(
    () => resolveAudioUrl('failVidPoolTest', { playbackRetry: true, foreground: true }),
    /All yt-dlp strategies failed/
  );
  assert.equal(isForegroundResolving(), false, 'foregroundResolveCount must not leak on failure');
});

test('createBgPacingTransform paces chunks when real player active and passes through when idle', async () => {
  const payload = Buffer.alloc(40960, 0x61); // 40KB = 3 slices of 16KB (2 delays)

  // 1. Idle: fast pass-through
  const tIdle0 = performance.now();
  const idleOut = [];
  await new Promise((resolve, reject) => {
    const pacer = createBgPacingTransform(() => false, 16384, 60);
    Readable.from([payload]).pipe(pacer);
    pacer.on('data', (c) => idleOut.push(c));
    pacer.on('end', resolve);
    pacer.on('error', reject);
  });
  const idleMs = performance.now() - tIdle0;
  assert.equal(Buffer.concat(idleOut).equals(payload), true);
  assert.ok(idleMs < 40, `Expected fast pass-through (<40ms), got ${idleMs}ms`);

  // 2. Active real player: smoothed into slices with pacing delay
  const tAct0 = performance.now();
  const actOut = [];
  await new Promise((resolve, reject) => {
    const pacer = createBgPacingTransform(() => true, 16384, 50);
    Readable.from([payload]).pipe(pacer);
    pacer.on('data', (c) => actOut.push(c));
    pacer.on('end', resolve);
    pacer.on('error', reject);
  });
  const actMs = performance.now() - tAct0;
  assert.equal(actOut.length, 3, '40KB should be split into 3 <=16KB chunks');
  assert.equal(Buffer.concat(actOut).equals(payload), true, 'Payload bytes must be 100% intact');
  assert.ok(actMs >= 85, `Expected paced delivery (>=85ms for 2 intervals of 50ms), got ${actMs}ms`);
});

test('hls fetchHeadBytes retries once on transient socket reset instead of failing immediately', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (hits === 1) {
      req.socket.destroy();
      return;
    }
    res.writeHead(206, { 'Content-Range': 'bytes 0-15/1000', 'Content-Type': 'audio/mp4' });
    res.end(Buffer.alloc(16, 0x42));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const out = await fetchHeadBytes(`http://127.0.0.1:${port}/head`, 16, { songId: 1, youtubeId: 'yt1' });
    assert.equal(hits, 2, 'Should retry once after socket reset');
    assert.equal(out.status, 206);
    assert.equal(out.buf?.length, 16);
    assert.equal(out.clen, 1000);
  } finally {
    server.close();
  }
});

test('all yt-dlp strategies prefer ext=m4a before bestaudio fallback', () => {
  assert.ok(STRATEGIES.length >= 2);
  for (const s of STRATEGIES) {
    assert.ok(
      s.fmt.startsWith('bestaudio[ext=m4a]/'),
      `Strategy ${s.name} fmt="${s.fmt}" must prefer ext=m4a first`
    );
  }
  assert.equal(isWebmAudioUrl('https://rr1---sn.googlevideo.com/videoplayback?itag=251&mime=audio%2Fwebm&clen=123'), true);
  assert.equal(isWebmAudioUrl('https://rr1---sn.googlevideo.com/videoplayback?itag=140&mime=audio%2Fmp4&clen=123'), false);
  assert.equal(isPoisonedWebmEntry({ url: 'https://x/videoplayback?itag=251&mime=audio%2Fwebm', expiresAt: Date.now() + 99999 }), true);
  assert.equal(isPoisonedWebmEntry({ url: 'https://x/videoplayback?itag=251&mime=audio%2Fwebm', expiresAt: Date.now() + 99999, m4aUnavailable: true }), false);
});

test('inFlight priority upgrade: foreground caller upgrades slow background resolve instead of waiting', async () => {
  const ytId = 'upgradeRaceVid';
  cache.delete(ytId);
  const calls = [];
  __setResolverForTest(async (_id, opts) => {
    calls.push(!!opts.foreground);
    const delay = opts.foreground ? 25 : 450;
    await new Promise((r) => setTimeout(r, delay));
    return {
      url: `https://example.test/videoplayback?itag=140&mime=audio%2Fmp4&clen=4096&fg=${opts.foreground ? 1 : 0}`,
      ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
    };
  });
  try {
    const t0 = performance.now();
    const bgPromise = resolveAudioUrl(ytId, { foreground: false });
    await new Promise((r) => setTimeout(r, 15));
    const fgUrl = await resolveAudioUrl(ytId, { playbackRetry: true, foreground: true });
    const fgMs = performance.now() - t0;
    const bgUrl = await bgPromise;
    assert.deepEqual(calls, [false, true], 'Should launch slow bg first, then fast fg upgrade');
    assert.ok(fgMs < 200, `Foreground caller should finish in <200ms via upgrade, took ${fgMs}ms`);
    assert.match(fgUrl, /fg=1/);
    assert.equal(bgUrl, fgUrl, 'Waiting background caller also receives the fast upgraded URL');
  } finally {
    __setResolverForTest(null);
    cache.delete(ytId);
    // Let slow background timer finish cleanly
    await new Promise((r) => setTimeout(r, 460));
  }
});

test('AppleCoreMedia stream request self-heals poisoned webm buffer into 206 audio/mp4 without 502', async () => {
  const ytId = 'D8Ao8g8_rxA';
  const m4aPayload = Buffer.alloc(1024, 0x55);
  const webmPayload = Buffer.alloc(1024, 0x77);

  const upstream = http.createServer((req, res) => {
    if (req.url.includes('itag=251')) {
      res.writeHead(206, {
        'Content-Type': 'audio/webm',
        'Content-Range': `bytes 0-${webmPayload.length - 1}/${webmPayload.length}`,
        'Content-Length': String(webmPayload.length),
      });
      res.end(webmPayload);
      return;
    }
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': 'bytes 0-15/1024',
      'Content-Length': '16',
      'Accept-Ranges': 'bytes',
    });
    res.end(m4aPayload.subarray(0, 16));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const poisonedWebmUrl = `http://127.0.0.1:${upPort}/videoplayback?itag=251&mime=audio%2Fwebm&clen=1024`;
  const cleanM4aUrl = `http://127.0.0.1:${upPort}/videoplayback?itag=140&mime=audio%2Fmp4&clen=1024`;

  // Seed poisoned webm in BOTH resolve cache AND bufferCache (simulating pre-fix state)
  cache.set(ytId, {
    url: poisonedWebmUrl,
    expiresAt: Date.now() + 3600_000,
    ytdlp: { strategy: 'default-any', fmt: 'bestaudio', extra: '' },
  });
  await warmBuffer(ytId, poisonedWebmUrl, 180);

  __setResolverForTest(async () => ({
    url: cleanM4aUrl,
    ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
  }));

  const fakeDb = {
    prepare() {
      let done = false;
      return {
        bind() {},
        step() { if (done) return false; done = true; return true; },
        getAsObject() { return { youtube_id: ytId, duration: '3:00' }; },
        free() {},
      };
    },
  };
  const app = express();
  app.use('/api/stream', streamRoutes(async () => fakeDb));
  const apiServer = http.createServer(app);
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  const apiPort = apiServer.address().port;

  try {
    const r = await fetch(`http://127.0.0.1:${apiPort}/api/stream/4736`, {
      headers: {
        'User-Agent': 'AppleCoreMedia/1.0.0.22A3354 (iPhone; U; CPU OS 18_0 like Mac OS X)',
        Range: 'bytes=0-15',
      },
    });
    assert.equal(r.status, 206, 'Should heal poisoned webm and return 206 instead of 502');
    assert.match(r.headers.get('content-type') || '', /audio\/mp4/);
    const body = Buffer.from(await r.arrayBuffer());
    assert.equal(body.length, 16);
    assert.equal(body.equals(m4aPayload.subarray(0, 16)), true);

    // Genuine opus-only video (m4aUnavailable: true) still returns 502 on iOS
    __setResolverForTest(async () => ({
      url: poisonedWebmUrl,
      ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
    }));
    cache.delete(ytId);
    const r2 = await fetch(`http://127.0.0.1:${apiPort}/api/stream/4736`, {
      headers: {
        'User-Agent': 'AppleCoreMedia/1.0.0.22A3354 (iPhone; U; CPU OS 18_0 like Mac OS X)',
        Range: 'bytes=0-15',
      },
    });
    assert.equal(r2.status, 502, 'Genuine opus-only video must return 502 on iOS');
  } finally {
    __setResolverForTest(null);
    __resetForegroundActivityForTest();
    cache.delete(ytId);
    apiServer.close();
    upstream.close();
  }
});

test('registerForegroundActivity immediately aborts an in-flight background warmBuffer stream', async () => {
  __resetForegroundActivityForTest();
  let streamClosedEarly = false;
  let timer = null;
  const slowServer = http.createServer((req, res) => {
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': 'bytes 0-1048575/4000000',
      'Content-Length': '1048576',
    });
    res.write(Buffer.alloc(4096, 0x41));
    req.on('close', () => {
      streamClosedEarly = true;
      if (timer) clearTimeout(timer);
    });
    // Hold open for 8 seconds unless preempted
    timer = setTimeout(() => {
      try { res.end(Buffer.alloc(1044480, 0x41)); } catch (_) {}
    }, 8000);
    if (timer.unref) timer.unref();
  });
  await new Promise((r) => slowServer.listen(0, '127.0.0.1', r));
  const port = slowServer.address().port;

  try {
    const t0 = performance.now();
    const warmPromise = warmBuffer('bgPreemptVid', `http://127.0.0.1:${port}/videoplayback?itag=140&clen=4000000`, 240);
    await new Promise((r) => setTimeout(r, 40));
    const abortedCount = registerForegroundActivity(5000, { isStartup: true });
    await warmPromise;
    const elapsedMs = performance.now() - t0;
    assert.equal(abortedCount, 1, 'Should abort 1 active background warm controller');
    assert.ok(elapsedMs < 300, `warmBuffer should abort in <300ms (not 8000ms), got ${elapsedMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(streamClosedEarly, true, 'Upstream TCP socket must be closed immediately on preemption');
  } finally {
    __resetForegroundActivityForTest();
    if (timer) clearTimeout(timer);
    slowServer.close();
  }
});

test('hls route fast-retries 403 once via fresh resolve and returns 200 m3u8 instead of 404', async () => {
  __resetForegroundActivityForTest();
  // Build minimal valid 60-byte ftyp + moov + sidx MP4 header
  const mp4Head = Buffer.alloc(60, 0);
  mp4Head.writeUInt32BE(8, 0);
  mp4Head.write('ftyp', 4, 4, 'latin1');
  mp4Head.writeUInt32BE(8, 8);
  mp4Head.write('moov', 12, 4, 'latin1');
  mp4Head.writeUInt32BE(44, 16);
  mp4Head.write('sidx', 20, 4, 'latin1');
  mp4Head.writeUInt32BE(1000, 32);  // timescale = 1000
  mp4Head.writeUInt16BE(1, 46);     // reference_count = 1
  mp4Head.writeUInt32BE(50000, 48); // referenced_size = 50000
  mp4Head.writeUInt32BE(10000, 52); // subsegment_duration = 10s

  const upstream = http.createServer((req, res) => {
    if (req.url.includes('stale=1')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Type': 'audio/mp4',
      'Content-Range': `bytes 0-${mp4Head.length - 1}/50060`,
      'Content-Length': String(mp4Head.length),
    });
    res.end(mp4Head);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  const ytId = 'ggb4cWNyZtk';
  cache.set(ytId, {
    url: `http://127.0.0.1:${upPort}/videoplayback?stale=1&itag=140&clen=50060`,
    expiresAt: Date.now() + 3600_000,
    ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
  });
  __setResolverForTest(async () => ({
    url: `http://127.0.0.1:${upPort}/videoplayback?fresh=1&itag=140&clen=50060`,
    ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
  }));

  const fakeDb = {
    prepare() {
      let done = false;
      return {
        bind() {},
        step() { if (done) return false; done = true; return true; },
        getAsObject() { return { youtube_id: ytId }; },
        free() {},
      };
    },
  };
  const app = express();
  app.use('/api/hls', hlsRoutes(async () => fakeDb));
  app.use('/api/stream', streamRoutes(async () => fakeDb));
  const apiServer = http.createServer(app);
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  const apiPort = apiServer.address().port;

  try {
    const r = await fetch(`http://127.0.0.1:${apiPort}/api/hls/5730.m3u8`);
    assert.equal(r.status, 200, 'HLS route should recover from stale 403 via fast retry');
    const m3u8 = await r.text();
    assert.match(m3u8, /^#EXTM3U/);
    assert.match(m3u8, /#EXT-X-MAP:URI="\/api\/stream\/5730",BYTERANGE="16@0"/);

    // Shut down upstream BEFORE requesting EXT-X-MAP to prove it is served 100% from RAM!
    await new Promise((rClose) => upstream.close(rClose));
    const initResp = await fetch(`http://127.0.0.1:${apiPort}/api/stream/5730`, {
      headers: {
        'User-Agent': 'AppleCoreMedia/1.0.0',
        Range: 'bytes=0-15',
      },
    });
    assert.equal(initResp.status, 206, 'EXT-X-MAP init segment must be served from RAM bufferCache');
    const initBody = Buffer.from(await initResp.arrayBuffer());
    assert.equal(initBody.length, 16);
    assert.equal(initBody.subarray(4, 8).toString('latin1'), 'ftyp');
  } finally {
    __setResolverForTest(null);
    __resetForegroundActivityForTest();
    cache.delete(ytId);
    apiServer.close();
    try { upstream.close(); } catch (_) {}
  }
});

test('buildMnFailoverCandidates builds Google backbone PoP failover URLs and promoteWorkingUrl preserves entry identity', () => {
  const src = 'https://rr3---sn-qja5mc-54.googlevideo.com/videoplayback?expire=1799999999&itag=140&clen=4000000&mn=sn-qja5mc-54%2Csn-a5meknsd&mm=31%2C29';
  const cands = buildMnFailoverCandidates(src);
  assert.equal(cands.length, 4);
  assert.equal(cands[0], src);
  assert.match(cands[1], /^https:\/\/rr3---sn-a5meknsd\.googlevideo\.com\/videoplayback\?/);
  assert.match(cands[1], /fallback_count=1/);
  assert.match(cands[2], /^https:\/\/rr1---sn-a5meknsd\.googlevideo\.com\/videoplayback\?/);
  assert.match(cands[3], /^https:\/\/rr2---sn-a5meknsd\.googlevideo\.com\/videoplayback\?/);

  const entryRef = { url: src, expiresAt: Date.now() + 60_000, ytdlp: { strategy: 'default' } };
  cache.set('mnPromoteVid', entryRef);
  promoteWorkingUrl('mnPromoteVid', cands[1]);
  assert.equal(cache.get('mnPromoteVid'), entryRef, 'Must mutate in-place to preserve WeakMap identity');
  assert.equal(cache.get('mnPromoteVid').url, cands[1]);
  cache.delete('mnPromoteVid');
});

test('refreshAudioUrl atomically updates expiring cache entry instead of discarding fresh 5h URL', async () => {
  const ytId = 'refreshExpiringVid';
  const oldExpireSec = Math.floor((Date.now() + 25 * 60 * 1000) / 1000);
  const newExpireSec = Math.floor((Date.now() + 5 * 3600 * 1000) / 1000);
  const oldUrl = `https://rr2---sn-old.googlevideo.com/videoplayback?expire=${oldExpireSec}&itag=140&clen=4000000`;
  const freshUrl = `https://rr1---sn-fresh.googlevideo.com/videoplayback?expire=${newExpireSec}&itag=140&clen=4000000`;

  cache.set(ytId, {
    url: oldUrl,
    expiresAt: Date.now() + 15 * 60 * 1000,
    ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
  });

  __setResolverForTest(async () => ({
    url: freshUrl,
    ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '' },
  }));

  try {
    const out = await refreshAudioUrl(ytId);
    assert.equal(out, freshUrl, 'refreshAudioUrl must return the newly resolved URL');
    assert.equal(cache.get(ytId)?.url, freshUrl, 'cache must store the new 5h URL so keep-warm does not loop every minute');
    assert.ok(cache.get(ytId).expiresAt > Date.now() + 3 * 3600 * 1000, 'cache expiresAt must advance to the new TTL');
  } finally {
    __setResolverForTest(null);
    cache.delete(ytId);
  }
});

test('preVerifyUrl fails over across mn= backbone PoPs on 403 without spawning duplicate yt-dlp resolve', async () => {
  __resetForegroundActivityForTest();
  __rateLimitStateForTest({ streak: 0, until: 0, baseUntil: 0 });
  const ytId = 'preverifyMnVid';
  const primaryUrl = 'https://rr3---sn-qja5mc-54.googlevideo.com/videoplayback?expire=1999999999&itag=140&clen=4000000&mn=sn-qja5mc-54%2Csn-a5meknsd';
  cache.set(ytId, {
    url: primaryUrl,
    expiresAt: Date.now() + 3600_000,
    resolvedAt: Date.now() - 10 * 60_000,
    ytdlp: { strategy: 'default' },
  });

  let resolveCalls = 0;
  __setResolverForTest(async () => {
    resolveCalls++;
    throw new Error('Should not re-resolve when mn= failover succeeds');
  });

  const origFetch = globalThis.fetch;
  const requestedHosts = [];
  globalThis.fetch = async (u) => {
    const h = new URL(String(u)).hostname;
    requestedHosts.push(h);
    if (h.includes('sn-qja5mc-54')) {
      return new Response('denied', { status: 403 });
    }
    return new Response('x', { status: 206 });
  };

  try {
    const finalUrl = await preVerifyUrl(ytId, primaryUrl);
    assert.match(finalUrl, /sn-a5meknsd\.googlevideo\.com/, 'Should return healthy mn= backup PoP');
    assert.equal(cache.get(ytId)?.url, finalUrl, 'Should promote working mn= URL in cache');
    assert.equal(resolveCalls, 0, 'Must spawn 0 yt-dlp calls when mn= backup PoP returns 206');
    assert.ok(requestedHosts.length >= 2, 'Should try primary then backup mn= host');
  } finally {
    globalThis.fetch = origFetch;
    __setResolverForTest(null);
    cache.delete(ytId);
  }
});

test('preVerifyUrl skips duplicate re-resolve on freshly resolved URL and preserves unexpired cache on bot-check', async () => {
  __resetForegroundActivityForTest();
  __rateLimitStateForTest({ streak: 0, until: 0, baseUntil: 0 });
  const upstream = http.createServer((req, res) => {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('denied');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const port = upstream.address().port;
  const testUrl = `http://127.0.0.1:${port}/videoplayback?itag=140&clen=4000000`;

  let resolveCalls = 0;
  __setResolverForTest(async () => {
    resolveCalls++;
    const err = new Error("Sign in to confirm you're not a bot");
    err.rateLimitedHit = true;
    throw err;
  });

  const ytFresh = 'freshNoDoubleHit';
  const ytStale = 'staleKeepOnBotcheck';
  try {
    // Case A: Just resolved 5 seconds ago -> must NOT immediately spawn a 2nd yt-dlp resolve
    cache.set(ytFresh, {
      url: testUrl,
      expiresAt: Date.now() + 3600_000,
      resolvedAt: Date.now() - 5000,
      ytdlp: { strategy: 'default' },
    });
    await preVerifyUrl(ytFresh, testUrl);
    assert.equal(resolveCalls, 0, 'Freshly resolved URL (<2m) must not double-hit yt-dlp');
    assert.equal(cache.has(ytFresh), true, 'Fresh cache entry must be preserved');

    // Case B: Older cached URL (>2m) where refresh hits bot-check -> must NOT wipe unexpired cache entry
    cache.set(ytStale, {
      url: testUrl,
      expiresAt: Date.now() + 1800_000,
      resolvedAt: Date.now() - 30 * 60_000,
      ytdlp: { strategy: 'default' },
    });
    await preVerifyUrl(ytStale, testUrl);
    assert.equal(resolveCalls, 1, 'Stale URL should attempt 1 atomic refresh');
    assert.equal(cache.has(ytStale), true, 'Unexpired cache entry must NOT be deleted when refresh hits bot-check');
  } finally {
    __setResolverForTest(null);
    __rateLimitStateForTest({ streak: 0, until: 0, baseUntil: 0 });
    cache.delete(ytFresh);
    cache.delete(ytStale);
    upstream.close();
  }
});

test('STRATEGIES puts web_music first for pure m4a with PO-Token and web_embedded second for non-Music hymns', () => {
  assert.equal(STRATEGIES[0].name, 'web_music');
  assert.match(STRATEGIES[0].extra, /player_client=web_music/);
  assert.equal(STRATEGIES[0].fmt, 'bestaudio[ext=m4a]/bestaudio');
  assert.equal(STRATEGIES[1].name, 'web_embedded');
  assert.match(STRATEGIES[1].extra, /player_client=web_embedded/);
  assert.ok(STRATEGIES[1].fmt.startsWith('bestaudio[ext=m4a]/bestaudio'));
});
