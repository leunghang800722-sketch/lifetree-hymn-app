// Unconditional Undici HTTP/1 wire diagnostics for upstream 403s.
// No URL, request line, token, real IP, body or raw error is retained.
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants as http2 } from 'node:http2';
import { channel } from 'node:diagnostics_channel';

const context = new AsyncLocalStorage();
const requests = new WeakMap();
const connections = new WeakMap();
const retained = new Map();
const minute = 60000;
const ttl = 10 * minute;
const logTag = '[playback-first403]';

let subscribed = false;

const known = new Set(('accept accept-encoding accept-language accept-ranges age allow authorization ' +
  'alt-svc cache-control connection content-disposition content-encoding content-length content-range ' +
  'content-type cookie cross-origin-resource-policy date etag expires host keep-alive last-modified ' +
  'location origin pragma proxy-authorization range referer retry-after sec-fetch-mode server ' +
  'set-cookie strict-transport-security timing-allow-origin transfer-encoding user-agent vary via ' +
  'www-authenticate x-api-key x-cache x-cache-hits x-content-type-options x-goog-generation ' +
  'x-goog-hash x-goog-storage-class x-goog-stored-content-length x-guploader-uploadid x-signature ' +
  'access-control-allow-origin access-control-expose-headers').split(' '));

for (const [key, name] of Object.entries(http2)) {
  if (key.startsWith('HTTP2_HEADER_') && typeof name === 'string') known.add(name);
}

function safeValue(name, value) {
  if (value.length > 128) return null;
  switch (name) {
    case 'range':
      return /^bytes=\d{0,15}-\d{0,15}$/.test(value) && value !== 'bytes=-' ? value : null;
    case 'content-range':
      return /^bytes (?:\d{1,15}-\d{1,15}|\*)\/(?:\d{1,15}|\*)$/.test(value) ? value : null;
    case 'retry-after':
      if (/^\d{1,15}$/.test(value)) return Number(value);
      if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
        const at = Date.parse(value);
        return Number.isFinite(at) ? Math.max(0, Math.round((at - Date.now()) / 1000)) : null;
      }
      return null;
    case 'content-length':
    case 'age':
      return /^\d{1,15}$/.test(value) ? Number(value) : null;
    case 'user-agent':
      return /^(node|undici)(?:\/\d+(?:\.\d+){0,2})?$/i.test(value) ? value.toLowerCase() : null;
    case 'content-type': {
      const mime = value.split(';', 1)[0].toLowerCase();
      return /^(?:audio\/(?:mp4|mpeg|webm|ogg)|video\/(?:mp4|webm)|text\/(?:html|plain)|application\/(?:octet-stream|json))$/.test(mime) ? mime : null;
    }
    case 'x-cache':
      return /^(hit|miss|bypass|stale)$/i.test(value) ? value.toLowerCase() : null;
    case 'server':
      return /^[a-z0-9 .\/_-]{1,32}$/i.test(value) ? value : null;
    case 'host':
      return /^(?:[a-z0-9-]+\.)*googlevideo\.com(?::443)?$/i.test(value) ? 'googlevideo.com' : null;
    default:
      return null;
  }
}

function headers(raw, wire) {
  const fields = Object.create(null);
  let truncated = false;
  let unknown = 0;
  let count = 0;
  function add(k, v) {
    if (++count > 40) { truncated = true; return; }
    if (k.length > 64) { unknown++; return; }
    const name = String(k).toLowerCase();
    if (!known.has(name)) { unknown++; return; }
    fields[name] = Object.hasOwn(fields, name) || String(v).length > 128 ? null : safeValue(name, String(v).trim());
  }
  if (wire && typeof raw === 'string') {
    const end = Math.min(raw.length, 16384);
    let i = raw.indexOf('\r\n') + 2;
    if (i < 2 || i > end) return null;
    while (i < end && count < 40) {
      const j = raw.indexOf('\r\n', i);
      if (j < i || j >= end) { truncated = true; break; }
      if (j === i) break;
      const colon = raw.indexOf(':', i);
      if (colon > i && colon < j) add(raw.slice(i, Math.min(colon, i + 65)), raw.slice(colon + 1, Math.min(j, colon + 131)));
      i = j + 2;
    }
    truncated ||= i < end && !raw.startsWith('\r\n', i) || raw.length > end;
  } else if (!wire && Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length && i < 80; i += 2) add(raw[i], raw[i + 1]);
    truncated = raw.length > 80;
  } else {
    return null;
  }
  return { fields, unknown, truncated };
}

function detectIpFamily(socket) {
  const fam = socket?.remoteFamily;
  if (fam === 'IPv4' || fam === 'IPv6') return fam;
  return '未知';
}

function sanitizeYtdlpMeta(ytdlp) {
  if (!ytdlp || typeof ytdlp !== 'object') return null;
  const pickStr = (v, max = 96) => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
  return {
    strategy: pickStr(ytdlp.strategy, 48),
    fmt: pickStr(ytdlp.fmt, 64),
    extra: pickStr(ytdlp.extra, 96),
    itag: pickStr(ytdlp.itag, 16),
    clen: pickStr(ytdlp.clen, 24),
  };
}

function emitSnapshot(event) {
  try {
    let line = logTag + ' ' + JSON.stringify(event);
    if (Buffer.byteLength(line) + 1 > 4096) {
      const compact = { ...event, outbound: null, inbound: null, truncated: true };
      line = logTag + ' ' + JSON.stringify(compact);
      if (Buffer.byteLength(line) + 1 > 4096) return;
    }
    console.log(line);
  } catch { /* Never interrupt playback on logger failure. */ }
}

function install() {
  if (subscribed) return;
  subscribed = true;
  function on(name, callback) {
    channel('undici:' + name).subscribe(message => {
      try { callback(message); } catch { /* Telemetry must never interrupt playback. */ }
    });
  }
  on('request:create', ({ request }) => {
    const leg = context.getStore();
    if (leg) requests.set(request, { leg });
  });
  on('client:beforeConnect', () => {
    const leg = context.getStore();
    if (leg) leg.connectStart = leg.elapsed();
  });
  on('client:connected', ({ socket }) => {
    const leg = context.getStore();
    if (leg) {
      connections.set(socket, {
        leg: new WeakRef(leg),
        end: leg.elapsed(),
        ipFamily: detectIpFamily(socket),
      });
    }
  });
  on('client:sendHeaders', ({ request, headers: raw, socket }) => {
    const state = requests.get(request);
    if (!state) return;
    state.out = headers(raw, true);
    state.sent = state.leg.elapsed();
    const conn = connections.get(socket);
    if (conn?.leg.deref() === state.leg) {
      state.connect = [state.leg.connectStart ?? null, conn.end];
      state.ipFamily = conn.ipFamily !== '未知' ? conn.ipFamily : detectIpFamily(socket);
      connections.delete(socket);
    } else {
      state.ipFamily = detectIpFamily(socket);
    }
  });
  on('request:headers', ({ request, response }) => {
    const state = requests.get(request);
    if (state && response.statusCode === 403) state.leg.capture(state, request, response);
  });
}

export function first403Snapshots() {
  return structuredClone([...retained.values()].map(x => x.event));
}

export function clear403SnapshotsForTest() {
  retained.clear();
}

function buildCaptureLeg({ start, correlation, meta }) {
  const elapsed = () => Math.min(86400000, Math.max(0, Math.round(performance.now() - start)));
  return {
    elapsed,
    capture(state, request, response) {
      let expiresInSec = null;
      try {
        const expiry = request.path?.length <= 16384
          ? new URL(request.path, 'https://fixture.invalid').searchParams.get('expire')
          : null;
        if (/^\d{10}$/.test(expiry)) {
          expiresInSec = Math.max(-86400, Math.min(86400, Number(expiry) - Math.floor(Date.now() / 1000)));
        }
      } catch {}

      const event = {
        observedAt: new Date().toISOString(),
        source: meta?.source || 'stream',
        songId: meta?.songId ?? null,
        youtubeId: meta?.youtubeId ?? null,
        retry: meta?.retry ?? false,
        retryAttempt: meta?.retryAttempt ?? null,
        resolution: meta?.resolution ?? null,
        ytdlp: sanitizeYtdlpMeta(meta?.ytdlp),
        ipFamily: state.ipFamily || '未知',
        method: ['GET', 'HEAD'].includes(request.method) ? request.method : null,
        status: response.statusCode,
        errorClass: 'media-denied',
        expiresInSec,
        connectMs: state.connect ?? null,
        sendMs: state.sent ?? null,
        responseMs: elapsed(),
        outbound: state.out ?? null,
        inbound: headers(response.headers, false),
      };

      if (correlation) {
        event.intent = correlation.intent;
        event.request = correlation.request;
        event.attempt = correlation.attempt;
        event.generation = correlation.generation;
      }

      if (meta?.stages) event.stages = meta.stages;

      if (retained.size >= 64) {
        const oldestKey = retained.keys().next().value;
        if (oldestKey !== undefined) retained.delete(oldestKey);
      }
      const retainKey = `${event.observedAt}:${Math.random().toString(36).slice(2, 8)}`;
      retained.set(retainKey, { event });
      setTimeout(() => retained.delete(retainKey), ttl).unref();
      emitSnapshot(event);
    },
  };
}

export function traceUpstreamMedia(meta, fetcher, url, options) {
  install();
  const leg = buildCaptureLeg({ start: performance.now(), correlation: null, meta });
  return context.run(leg, () => fetcher(url, options));
}

export function mediaTrace(correlation, start = performance.now(), baseMeta = {}) {
  install();
  const traceStart = typeof start === 'number' && Number.isFinite(start) ? start : performance.now();
  const elapsed = () => Math.min(86400000, Math.max(0, Math.round(performance.now() - traceStart)));
  const stages = {};
  function mark(name) {
    if (['resolveStart', 'resolveEnd', 'retryResolveStart', 'retryResolveEnd', 'loadRetry', 'firstByte', 'error', 'cancel'].includes(name)) {
      stages[name] ??= elapsed();
    }
  }
  function fetchMedia(fetcher, url, options, retry, resolution, extraMeta = {}) {
    const leg = buildCaptureLeg({
      start: traceStart,
      correlation,
      meta: { ...baseMeta, ...extraMeta, retry, resolution, stages },
    });
    return context.run(leg, () => fetcher(url, options));
  }
  return { mark, fetchMedia };
}
