import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';

const testStorage = '/tmp/odely-test-storage-403';
fs.mkdirSync(`${testStorage}/public`, { recursive: true });
fs.writeFileSync(`${testStorage}/hymns.db`, '');
fs.writeFileSync(`${testStorage}/users.db`, '');
fs.writeFileSync(`${testStorage}/public/app-version.json`, '{}');
process.env.ODELY_BACKEND_STORAGE_ROOT = testStorage;
process.env.HLS_PLAYLIST_CACHE_FILE = `${testStorage}/hls-playlist-cache.json`;
process.env.YTDLP_BIN = '/usr/bin/false';

const {
  mediaTrace,
  traceUpstreamMedia,
  first403Snapshots,
  clear403SnapshotsForTest,
} = await import('../lib/mediaRefusal.js');

const { fetchHeadBytes } = await import('../routes/hls.js');
const { preVerifyUrl } = await import('../lib/resolveAudio.js');

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('unconditional 403 logging without phone observe grant or headers', async () => {
  clear403SnapshotsForTest();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };

  const { server, baseUrl } = await startMockUpstream((req, res) => {
    res.writeHead(403, {
      'Content-Type': 'text/plain',
      'Server': 'gvs 1.0',
      'Set-Cookie': 'secret_cookie=abc123',
      'X-Cache': 'miss',
    });
    res.end('SENSITIVE_BODY_DO_NOT_LOG');
  });

  try {
    const trace = mediaTrace(null, performance.now());
    const url = `${baseUrl}/videoplayback?itag=140&clen=123456&sig=SECRET_SIG_XYZ&expire=1999999999`;

    // Attempt 1 (initial)
    const r1 = await trace.fetchMedia(
      fetch,
      url,
      {
        method: 'GET',
        headers: {
          Range: 'bytes=0-1023',
          Authorization: 'Bearer SUPER_SECRET_TOKEN',
          Cookie: 'session=SECRET_SESSION',
        },
      },
      false,
      null,
      {
        source: 'stream',
        songId: 42,
        youtubeId: 'abc12345678',
        ytdlp: {
          strategy: 'default',
          fmt: 'bestaudio[ext=m4a]/bestaudio',
          extra: '',
          itag: '140',
          clen: '123456',
        },
      }
    );
    assert.equal(r1.status, 403);
    await r1.body?.cancel?.();

    // Attempt 2 (retry) — must ALSO be logged, never deduplicated away
    const r2 = await trace.fetchMedia(
      fetch,
      url,
      { method: 'GET', headers: { Range: 'bytes=0-1023' } },
      true,
      null,
      {
        source: 'stream',
        songId: 42,
        youtubeId: 'abc12345678',
        ytdlp: {
          strategy: 'default-any',
          fmt: 'bestaudio',
          extra: '--extractor-args "youtube:player_client=tv"',
          itag: '140',
          clen: '123456',
        },
      }
    );
    assert.equal(r2.status, 403);
    await r2.body?.cancel?.();

    const first403Lines = logs.filter((l) => l.startsWith('[playback-first403] '));
    assert.equal(first403Lines.length, 2, 'Both initial and retry 403 must be logged immediately');

    const snaps = first403Snapshots();
    assert.equal(snaps.length, 2);
    assert.equal(snaps[0].retry, false);
    assert.equal(snaps[1].retry, true);
    assert.equal(snaps[0].status, 403);
    assert.equal(snaps[0].ipFamily, 'IPv4');
    assert.equal(snaps[0].songId, 42);
    assert.equal(snaps[0].youtubeId, 'abc12345678');
    assert.equal(snaps[0].ytdlp.strategy, 'default');
    assert.equal(snaps[1].ytdlp.strategy, 'default-any');
    assert.equal(snaps[0].outbound.fields.range, 'bytes=0-1023');
    assert.equal(snaps[0].outbound.fields.authorization, null);
    assert.equal(snaps[0].outbound.fields.cookie, null);
    assert.equal(snaps[0].inbound.fields.server, 'gvs 1.0');
    assert.equal(snaps[0].inbound.fields['set-cookie'], null);

    // Ensure no secrets, signed URLs, real IPs, or body leaked into logs
    const joined = first403Lines.join('\n');
    for (const forbidden of [
      'SUPER_SECRET_TOKEN',
      'SECRET_SESSION',
      'SECRET_SIG_XYZ',
      'secret_cookie',
      'SENSITIVE_BODY_DO_NOT_LOG',
      '127.0.0.1',
      'videoplayback',
    ]) {
      assert.equal(joined.includes(forbidden), false, `Log must not contain ${forbidden}`);
    }
  } finally {
    console.log = origLog;
    server.close();
  }
});

test('non-403 responses do not emit [playback-first403]', async () => {
  clear403SnapshotsForTest();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };

  const { server, baseUrl } = await startMockUpstream((req, res) => {
    if (req.url.includes('ok')) {
      res.writeHead(206, { 'Content-Range': 'bytes 0-3/10' });
      res.end('abcd');
    } else {
      res.writeHead(404);
      res.end('nope');
    }
  });

  try {
    const rOk = await traceUpstreamMedia({ source: 'stream' }, fetch, `${baseUrl}/ok`, { method: 'GET' });
    assert.equal(rOk.status, 206);
    await rOk.body?.cancel?.();

    const r404 = await traceUpstreamMedia({ source: 'stream' }, fetch, `${baseUrl}/missing`, { method: 'GET' });
    assert.equal(r404.status, 404);
    await r404.body?.cancel?.();

    assert.equal(first403Snapshots().length, 0);
    assert.equal(logs.filter((l) => l.startsWith('[playback-first403] ')).length, 0);
  } finally {
    console.log = origLog;
    server.close();
  }
});

test('hls.js fetchHeadBytes and resolveAudio.js preVerifyUrl capture 403', async () => {
  clear403SnapshotsForTest();
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => { logs.push(args.join(' ')); };

  const { server, baseUrl } = await startMockUpstream((req, res) => {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('denied');
  });

  try {
    const hlsRes = await fetchHeadBytes(`${baseUrl}/hls`, 8192, {
      songId: 99,
      youtubeId: 'hlsYtId0001',
      ytdlp: { strategy: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '', itag: '140', clen: '5000' },
    });
    assert.equal(hlsRes.status, 403);

    // preVerifyUrl busts cache & re-resolves on 403; here we just check 403 was captured before re-resolve
    await preVerifyUrl('preverifyYt1', `${baseUrl}/preverify`).catch(() => {});

    const snaps = first403Snapshots();
    assert.equal(snaps.some((s) => s.source === 'hls-head' && s.songId === 99), true);
    assert.equal(snaps.some((s) => s.source === 'preverify' && s.youtubeId === 'preverifyYt1'), true);
  } finally {
    console.log = origLog;
    server.close();
  }
});
