// routes/hls.js — HLS-ROOTFIX-PLAN-20260901 §1.4:新 route,由 sidx 生成
// byte-range HLS playlist。**唔改任何現有 route**——segment/init bytes 一律
// 照舊行 `/api/stream/:id`(routes/stream.js 完全冇改一個字)。
//
// 呢個 route 淨係做兩件事:
//   1. 攞返首歌 resolve 出嚟嘅 googlevideo URL 嘅頭一截 bytes(唔經過我哋自己
//      個 /api/stream proxy——避免遞迴、避免拖埋 markStreaming/warm 呢啲同
//      「真播放」綁死嘅語義,單純讀 box 結構)。
//   2. 解 ftyp/moov/sidx,砌一張 playlist 字串,回應。
//
// HLS-EXEC-AB-20260901 §1 A3:冇 sidx 嘅檔(非 fragmented / webm fallback)→
// 404,唔回 500、唔回爛 playlist,俾 JS 側見 404 即刻 fallback 返 `/api/stream/:id`。

import { Router } from 'express';
import fs from 'fs';
import { storageRoot } from '../lib/storageRoot.js';
import path from 'path';
import { resolveAudioUrl, bustCache, getResolveMeta, registerForegroundActivity, buildMnFailoverCandidates, promoteWorkingUrl, seedInitBufferFromHls } from '../lib/resolveAudio.js';
import { parsePlaylistStructure, buildM3U8 } from '../lib/hlsPlaylist.js';
import { recordUpstream403, recordHlsPlaylist } from '../lib/opsMetrics.js';
import { extractItagClen } from '../lib/urlItagClen.js';
import { traceUpstreamMedia } from '../lib/mediaRefusal.js';

// 逐級加大嘅 head fetch 大細——大部份 YouTube DASH 音訊 ftyp+moov+sidx 頭都
// 喺 4KB 之內(實測 id=4423:723+248=971 bytes),但唔准假設呢個上限一定夠
// (紅線:唔准 hardcode),搵唔齊就加大再攞一次,封頂 1MB 先死心(呢個上限
// 純粹防止異常檔案累到攞成個檔落嚟,唔係業務數字)。
const HEAD_FETCH_SIZES = [8 * 1024, 65 * 1024, 256 * 1024, 1024 * 1024];

// FIRST-TRACK-STEP01-EXEC-20260907 §2 N1 —— playlist 解析結果快取。sidx 嘅
// byte offset 係**媒體檔本身**嘅屬性(唔係嗰條簽名 URL 嘅屬性):YouTube
// 簽名 URL 每 4-5 小時續期一次,但 ftyp/moov/sidx 嘅結構(同一個
// itag/variant 之下)唔會變。舊 key(`${youtubeId}::${url}`)帶住 url,URL
// 一續期 key 就自然報廢,實測 `playlistCacheSize` gauge 長期停留喺個位數
// (DEEP-AUDIT-W1-EXEC-20260906 B4(c))。而家 key 改做純 `youtubeId`,entry
// 埋首咗 `clen`(對應嗰次 resolve 到嘅 googlevideo `content-range` 總長),
// 俾下面嘅「命中校驗」用嚟偵測「同一個 youtube_id 換咗 format/variant」
// (HLS Stage B 記錄過 1.7% no-sidx「同一首歌隨機」,唔可以假設 itag 永遠
// 一致)。TTL 24 小時。
// FIRST-TRACK-STEP01-OPUS-20260907 其餘細項——上限由執行單原文 2,000 收窄
// 做 500:entry 存住成個 `segments` array(一首 5 分鐘歌 ≈75 段 ≈4KB
// JSON),2,000 條 = 最壞 ~8MB `writeFileSync` 每 5 秒一次,阻塞 event
// loop;而家 gauge 實測長期得個位數,500 已經有 60 倍以上 headroom。
// 兩個都做成 env 可覆蓋(純測試用途,harness 可以用細上限/短 TTL 快速驗
// LRU/過期,production 冇設呢兩個 env 就用返呢度嘅預設值)。
const PLAYLIST_CACHE_TTL_MS = Number(process.env.HLS_PLAYLIST_CACHE_TTL_MS) > 0
  ? Number(process.env.HLS_PLAYLIST_CACHE_TTL_MS) : 24 * 60 * 60 * 1000;
const PLAYLIST_CACHE_MAX_ENTRIES = Number(process.env.HLS_PLAYLIST_CACHE_MAX_ENTRIES) > 0
  ? Number(process.env.HLS_PLAYLIST_CACHE_MAX_ENTRIES) : 500;
const playlistCache = new Map(); // key: youtubeId -> { structure, clen, itag, initSize, expiresAt, savedAt }

// §2 N1 ——「命中要唔要校驗」由 env 控制,兩個 mode 都做(FIRST-TRACK-
// STEP01-EXEC-20260907 §2 N1 原文:S0-2 sidx 穩定性數據俾 Fable 睇完先定
// 要唔要切 `0`,執行者兩個 mode 都要做)。預設 `1`(校驗)。
//
// FIRST-TRACK-STEP01-FIX-20260907 #2(Opus P1-2 修正)——預設 `1` 而家嘅
// 行為唔再係「一定打一次 googlevideo」:`resolveAudioUrl()` 攞返嚟嗰條
// URL 個 query string 本身已經帶住 `clen`/`itag`(383/383 抽查樣本全部
// 有),同 routes/stream.js 已經有嘅 `extractItagClen()` 一樣攞得到——校驗
// 呢兩個值同快取存低嘅一唔一致,係完全離線嘅字串比較,零上游請求。淨係
// 極罕見「URL 冇 clen」(理論上唔會,防禦性)先退返舊嘅 `Range: bytes=0-0`
// 網絡校驗(見 `verifyClenMatches`,保留做 fallback)。`HLS_PLAYLIST_
// VERIFY=0` 保留做「完全唔校驗」嘅逃生門(純測試/緊急止血用),production
// 用返預設 `1`。
const VERIFY_ON_HIT = process.env.HLS_PLAYLIST_VERIFY !== '0';

// ── §2 N1 持久化:backend/cache/hls-playlist-cache.json ─────────────────
// 同 resolveAudio.js 嘅 resolve-cache.json 一樣嘅 debounce flush 手法。
// ⚠️ 單一寫手紀律(2026-08-25 project-catalog-gap-ingest 事故教訓):呢個
// 檔淨係俾 backend server process 寫,scripts/harness 一律唔准直接寫呢個
// production 路徑——`HLS_PLAYLIST_CACHE_FILE` env 俾 harness 指去隔離
// scratch 檔案,production(冇設呢個 env)先寫真身路徑。
const DEFAULT_PLAYLIST_CACHE_FILE = path.join(storageRoot, 'cache', 'hls-playlist-cache.json');
const PLAYLIST_CACHE_FILE = process.env.HLS_PLAYLIST_CACHE_FILE || DEFAULT_PLAYLIST_CACHE_FILE;
const PLAYLIST_CACHE_DIR = path.dirname(PLAYLIST_CACHE_FILE);
let playlistFlushTimer = null;

function schedulePlaylistFlush() {
  if (playlistFlushTimer) return;
  playlistFlushTimer = setTimeout(() => {
    playlistFlushTimer = null;
    try {
      fs.mkdirSync(PLAYLIST_CACHE_DIR, { recursive: true });
      const obj = {};
      const now = Date.now();
      for (const [id, v] of playlistCache) {
        if (v.expiresAt > now) obj[id] = v; // 唔好寫已過期嘅
      }
      fs.writeFileSync(PLAYLIST_CACHE_FILE, JSON.stringify(obj), 'utf8');
    } catch (e) {
      console.warn('hls-playlist-cache flush failed:', e?.message);
    }
  }, 5000);
  if (playlistFlushTimer.unref) playlistFlushTimer.unref();
}

function loadPlaylistCacheFromDisk() {
  try {
    const raw = fs.readFileSync(PLAYLIST_CACHE_FILE, 'utf8');
    const obj = JSON.parse(raw);
    const now = Date.now();
    let n = 0;
    for (const [id, v] of Object.entries(obj)) {
      if (v && v.structure && v.expiresAt > now) { playlistCache.set(id, v); n++; }
    }
    if (n) console.log(`🗃️  hls-playlist-cache:由碟載返 ${n} 條未過期 playlist 結構`);
  } catch (_) { /* 第一次冇檔,正常 */ }
}
loadPlaylistCacheFromDisk();

// LRU:Map 插入順序 = LRU 順序(同 resolveAudio.js bufferCache 同一手法)。
function touchPlaylistCache(youtubeId, entry) {
  playlistCache.delete(youtubeId);
  playlistCache.set(youtubeId, entry);
}

function evictPlaylistCacheOverflow() {
  while (playlistCache.size > PLAYLIST_CACHE_MAX_ENTRIES) {
    const oldestKey = playlistCache.keys().next().value;
    if (oldestKey === undefined) break;
    playlistCache.delete(oldestKey);
  }
}

// FIRST-TRACK-STEP01-FIX-20260907 #2 —— 免費(零上游請求)命中校驗:直接
// 由 `resolveAudioUrl()` 攞返嚟嗰條 URL 個 query string 讀 `clen`/`itag`
// (`extractItagClen()`,同 routes/stream.js 用緊嗰個係同一份共用函式),
// 同快取存低嘅 `{ clen, itag }` 比對。淨係比較字串/數字,冧成本網絡請求
// 都冇。回傳 `true`(一致)/`false`(唔一致,verifyfail)/`null`(URL 冇
// clen,理論上唔會發生,叫 caller 退返網絡校驗)。
//   - clen 一定要一致先算數(檔案大細變咗 = 唔同 itag/variant,byte offset
//     唔可信)。
//   - itag 「順手」對埋(比淨係對 clen 更準):快取入面冇存過 itag(理論上
//     唔會,舊碟升級過渡期)或者 URL 冇帶 itag,就唔當佢係唔一致嘅證據。
function urlClenMatches(url, cached) {
  const { itag: urlItag, clen: urlClenStr } = extractItagClen(url);
  if (urlClenStr === '-') return null; // URL 冇 clen —— 叫 caller 退返網絡校驗
  const urlClen = Number(urlClenStr);
  if (!Number.isFinite(urlClen)) return null;
  const clenMatches = urlClen === cached.clen;
  const itagMatches = urlItag === '-' || cached.itag == null || urlItag === cached.itag;
  return clenMatches && itagMatches;
}

// §2 N1 命中校驗(fallback 路徑):`urlClenMatches()` 讀唔到 URL 帶嘅 clen
// 先會行到呢度——淨係攞 `Range: bytes=0-0` 嘅 1 byte,讀 `content-range`
// 嘅總長(clen)同快取入面存低嘅 clen 對比。呢個係一個輕量 round trip(唔使
// 好似 miss 咁解成個 sidx),但足以偵測「同一個 youtube_id 換咗 format/
// variant」(clen 唔同 = 唔同檔案大細 = 唔同 itag,快取嘅 byte offset 唔可信)。
// FIRST-TRACK-STEP01-FIX-20260907 §細項——加返 `recordUpstream403`:呢個
// fallback 本身都係一次真.googlevideo head-fetch,之前完全冇入呢個 403
// metric 嘅分母/分子,403 風暴期間對呢條路徑係隱形。
async function verifyClenMatches(url, storedClen, meta = {}) {
  if (storedClen == null) return false; // 冇記錄過 clen(理論上唔會,防禦性)—— 當要重新resolve
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, HEAD_FETCH_TIMEOUT_MS);
  try {
    const r = await traceUpstreamMedia(
      { source: 'hls-verify', ...meta },
      fetch,
      url,
      { method: 'GET', headers: { Range: 'bytes=0-0' }, signal: controller.signal }
    );
    clearTimeout(timer);
    recordUpstream403('hls', r.status === 403);
    if (r.status !== 200 && r.status !== 206) { try { await r.body?.cancel?.(); } catch (_) {} return false; }
    const cr = r.headers.get('content-range');
    try { await r.body?.cancel?.(); } catch (_) {}
    const m = cr && /\/(\d+)$/.exec(cr);
    const total = m ? Number(m[1]) : null;
    return total != null && total === storedClen;
  } catch (_) {
    clearTimeout(timer);
    recordUpstream403('hls', false);
    return false;
  }
}

// HLS-PREFLIGHT-EXEC-20260907 §6 修訂 A 點 2 —— 並行預檢之下,同一首歌會有
// 兩個幾乎同一刻嘅 GET `/:hymnId.m3u8` 請求(JS `preflightHls()` 一個、
// AVPlayer 真正 fetch 一個)。`resolveAudioUrl()` 本身已經對 yt-dlp resolve
// 做緊 in-flight coalescing(resolveAudio.js `inFlight` Map),但呢度嘅
// head-fetch+parse-sidx(`resolveStructure()`)之前完全冇做——兩個並發請求
// 撞正 `playlistCache` 未暖(cold resolve)嗰陣,會各自對 googlevideo 發一輪
// escalating-size range fetch,即係「檔頭 range fetch 做兩次」。呢度加一個
// pending Map,將同一個 cacheKey(`${youtubeId}::${url}`)嘅並發 call 全部
// 指去同一個 in-flight promise——第一個 call 真正去 fetch,之後嚟嘅全部
// 攞返同一份結果,唔會重複打 googlevideo。唔改 `resolveStructure()` 本身
// 嘅重試/cache 邏輯,純粹喺出面加一層 de-dup。
// FIRST-TRACK-STEP01-EXEC-20260907 §2 N1 ——「structureInFlight key 同步改」:
// 舊 key 帶住 url,而家 playlistCache 本身已經改用純 youtubeId 做 key(sidx
// offset 係媒體檔屬性,唔跟簽名 URL),呢度嘅 in-flight de-dup key 都應該
// 跟埋轉,先可以喺「快取命中」路徑都繼續做到「兩個幾乎同一刻嘅並發請求
// 淨係校驗一次」(唔改 dedup 目的本身,只係令佢對得住新 key 空間)。
// FIRST-TRACK-STEP01-OPUS-20260907 其餘細項——呢個 key 由 `${youtubeId}::${url}`
// 改咗做純 `youtubeId` 之後,理論上有個新窿:兩條**URL 唔同**嘅並發請求
// (例如撞正 URL 續期嗰一刻)而家會共用第一條嘅結果,B 可能繼承 A 條已死
// URL 嘅 404。接受呢個風險,唔改埋——(a) `resolveAudioUrl()` 本身已經
// 對 yt-dlp resolve 做緊 per-id in-flight coalescing,兩個幾乎同一刻嘅
// request 絕大部份情況本身就會攞到同一條 url,呢個窿嘅觸發窗口好窄;
// (b) 呢層 de-dup 本身只係「慳一次 head-fetch」嘅效能優化,唔係正確性
// 保證——就算撞正,壞極都係當次 404(client 側已經有 hlsPreflight 熱換
// progressive 嘅後備路)。改用 `${youtubeId}::${url}` 做 key 會令 playlist
// cache key(`youtubeId`)同 in-flight de-dup key 語意分裂,兩個 map 各自
// 追唔同粒度嘅「重複」,得不償失。
const structureInFlight = new Map(); // cacheKey(youtubeId) -> Promise<{ structure, badStatus, retried, finalUrl, cacheStatus }>

async function resolveStructureShared(youtubeId, url, songId = null) {
  const cacheKey = youtubeId;
  const pending = structureInFlight.get(cacheKey);
  if (pending) return pending;
  const promise = resolveStructureInner(youtubeId, url, songId).finally(() => {
    structureInFlight.delete(cacheKey);
  });
  structureInFlight.set(cacheKey, promise);
  return promise;
}

// HLS-PREFLIGHT-EXEC-20260907 §2.1 —— head fetch 加 3 秒 AbortController
// timeout,唔重試(重試留返俾外層 403/410 嗰一次)。timeout 當
// `badStatus: 'timeout'`,同其他「攞唔到 bytes」嘅原因分開報(唔會撞入
// 403/410 嗰條重試路——timeout ≠ 認證過期,換 URL 冇用)。
// DEEP-AUDIT-W1-EXEC-20260906 §2.2 —— 每次完成一次 head fetch(唔理成敗)
// 就計一次 `upstream403` 嘅分母,403 先計分子,俾長期追出口 IP 問題。
const HEAD_FETCH_TIMEOUT_MS = Number(process.env.HLS_HEAD_FETCH_TIMEOUT_MS) > 0
  ? Number(process.env.HLS_HEAD_FETCH_TIMEOUT_MS) : 6500;
const MN_CANDIDATE_TIMEOUT_MS = Number(process.env.HLS_MN_CANDIDATE_TIMEOUT_MS) > 0
  ? Number(process.env.HLS_MN_CANDIDATE_TIMEOUT_MS) : 3200;

async function fetchHeadSingleAttempt(candUrl, nBytes, timeoutMs, meta, attemptIdx) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs);
  let r;
  try {
    r = await traceUpstreamMedia(
      { source: 'hls-head', ...meta, retry: attemptIdx > 0, retryAttempt: attemptIdx },
      fetch,
      candUrl,
      { method: 'GET', headers: { Range: `bytes=0-${nBytes - 1}` }, signal: controller.signal }
    );
  } catch (e) {
    clearTimeout(timer);
    const timedOut = !!(e && (e.name === 'AbortError' || String(e.message || '').toLowerCase().includes('abort')));
    recordUpstream403('hls', false);
    return { status: null, buf: null, err: e, timedOut };
  }
  recordUpstream403('hls', r.status === 403);
  if (r.status !== 200 && r.status !== 206) {
    clearTimeout(timer);
    try { await r.body?.cancel?.(); } catch (_) {}
    return { status: r.status, buf: null, timedOut: false };
  }
  try {
    const ab = await r.arrayBuffer();
    clearTimeout(timer);
    const cr = r.headers.get('content-range');
    const m = cr && /\/(\d+)$/.exec(cr);
    const clen = m ? Number(m[1]) : null;
    return { status: r.status, buf: Buffer.from(ab), clen, workingUrl: candUrl, timedOut: false };
  } catch (e) {
    clearTimeout(timer);
    const timedOut = !!(e && (e.name === 'AbortError' || String(e.message || '').toLowerCase().includes('abort')));
    return { status: null, buf: null, err: e, timedOut };
  }
}

async function fetchHeadBytes(url, nBytes, meta = {}) {
  const candidates = buildMnFailoverCandidates(url);
  if (candidates.length > 1) {
    let lastOut = null;
    for (let i = 0; i < candidates.length; i++) {
      const out = await fetchHeadSingleAttempt(candidates[i], nBytes, MN_CANDIDATE_TIMEOUT_MS, meta, i);
      lastOut = out;
      if (out.buf && (out.status === 200 || out.status === 206)) {
        return out;
      }
    }
    return lastOut || { status: null, buf: null, err: new Error('mn candidates exhausted'), timedOut: false };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const out = await fetchHeadSingleAttempt(url, nBytes, HEAD_FETCH_TIMEOUT_MS, meta, attempt);
    if (out.buf && (out.status === 200 || out.status === 206)) return out;
    if (out.status != null) return out; // explicit HTTP status (e.g. 403/410)
    if (!out.timedOut && attempt === 0) {
      await new Promise((res) => setTimeout(res, 150));
      continue;
    }
    return out;
  }
  return { status: null, buf: null, err: new Error('unreachable'), timedOut: false };
}

// 單一條 URL(單一 generation)嘅 escalating-size loop。
//   - 解到 sidx  → { structure, clen }
//   - 撞 403/410 → 即刻停手唔再加大(換 URL 都仲係嗰個節流窗口,加大冇用)
//                  → { badStatus: 403|410 },俾 caller 決定值唔值得重試
//   - timeout(3秒攞唔到)→ { badStatus: 'timeout' }
//   - 其他任何攞唔到 bytes 嘅原因(其他 status / 網絡錯誤)→ { badStatus: status||'network' }
//   - 真係讀齊晒 bytes 但解唔到 sidx(唔係 bytes 唔夠嗰種)→ { structure: null, badStatus: null }(真 no-sidx)
async function resolveStructureOnce(url, meta = {}) {
  let lastClen = null;
  let currentUrl = url;
  for (const nBytes of HEAD_FETCH_SIZES) {
    const { status, buf, err, timedOut, clen, workingUrl } = await fetchHeadBytes(currentUrl, nBytes, meta);
    if (workingUrl) currentUrl = workingUrl;
    if (clen != null) lastClen = clen;
    if (status === 403 || status === 410) return { structure: null, badStatus: status, clen: lastClen, workingUrl: currentUrl };
    if (!buf || buf.length === 0) {
      const bad = timedOut ? 'timeout' : (err ? 'network' : (status && status !== 200 && status !== 206 ? status : null));
      return { structure: null, badStatus: bad, clen: lastClen, workingUrl: currentUrl };
    }
    const result = parsePlaylistStructure(buf);
    if (result.ok) {
      const initBuf = buf.length >= result.initSize ? buf.subarray(0, result.initSize) : null;
      return { structure: result, badStatus: null, clen: lastClen, workingUrl: currentUrl, initBuf };
    }
    if (!result.needMoreBytes) return { structure: null, badStatus: null, clen: lastClen, workingUrl: currentUrl }; // 明確「唔係 bytes 唔夠」= 真 no-sidx
    if (buf.length < nBytes) return { structure: null, badStatus: null, clen: lastClen, workingUrl: currentUrl }; // upstream 送嘅已經細過要求,真係冇更多
  }
  return { structure: null, badStatus: null, clen: lastClen, workingUrl: currentUrl }; // 封頂 1MB 都夠唔到 sidx —— 當真 no-sidx
}

// 回傳 { structure, badStatus, retried, finalUrl, cacheStatus }——badStatus
// 淨係喺 structure 攞唔到嗰陣先有意義,俾 route 層分開報 no-sidx /
// headfetch-failed。`cacheStatus` ∈ 'hit' | 'miss' | 'verifyfail',俾 route
// 層印落 `[hls]` log 行 + opsMetrics 計數(FIRST-TRACK-STEP01-EXEC-20260907
// §2 N1)。
// HLS-PREFLIGHT-EXEC-20260907 §6 修訂 A 點 2 —— 改名做 `*Inner`,對外(route
// handler + 舊 export 名)一律經 `resolveStructureShared()` 入嚟做
// in-flight de-dup。
async function resolveStructureInner(youtubeId, url, songId = null) {
  const cached = playlistCache.get(youtubeId);
  const hasFreshCached = !!(cached && cached.expiresAt > Date.now());
  const meta = { songId, youtubeId, ytdlp: getResolveMeta(youtubeId) };

  if (hasFreshCached) {
    // FIRST-TRACK-STEP01-FIX-20260907 #2:命中要唔要校驗由 `HLS_PLAYLIST_
    // VERIFY` env 控制(預設校驗)。校驗優先行「離線 URL clen/itag 比對」
    // (`urlClenMatches`,零網絡)——URL 冇 clen(理論上唔會發生,防禦性)
    // 先退返舊嘅網絡 `Range: bytes=0-0` fallback(`verifyClenMatches`)。
    // 唔校驗嗰個 mode(`HLS_PLAYLIST_VERIFY=0`)純粹信 24 小時 TTL 內嘅快取。
    let verified = true;
    if (VERIFY_ON_HIT) {
      const offlineResult = urlClenMatches(url, cached);
      verified = offlineResult != null ? offlineResult : await verifyClenMatches(url, cached.clen, meta);
    }
    if (verified) {
      touchPlaylistCache(youtubeId, cached); // LRU:命中就搬去最新
      recordHlsPlaylist('hit');
      return { structure: cached.structure, badStatus: null, retried: false, finalUrl: url, cacheStatus: 'hit' };
    }
    // 校驗失敗(clen 對唔上,= 呢個 youtube_id 換咗 format/variant)——快取
    // 唔可信,落去下面完整重新 resolve;呢個 entry 而家已經作廢,即刻
    // 剷走(唔留住個錯 offset 等下一個 request 再校驗一次先發現)。
    // FIRST-TRACK-STEP01-FIX-20260907 §細項——即刻排一次 flush:之前呢個
    // delete 冇觸發 flush,如果之後嘅重新 resolve 撞 403/410 唔成功
    // (`structure` 保持 null),呢個作廢 entry 會停留喺記憶體(冇問題)
    // 但下次 flush 之前碟上舊版本仲喺度,萬一之後即刻 restart 就會由碟
    // 讀返個已經知道錯咗嘅 entry。排喺呢度確保刪除本身都會落實到碟。
    playlistCache.delete(youtubeId);
    recordHlsPlaylist('verifyFail');
    schedulePlaylistFlush();
  } else {
    recordHlsPlaylist('miss');
  }

  const { structure, badStatus, clen, workingUrl, initBuf } = await resolveStructureOnce(url, meta);
  const effectiveUrl = workingUrl || url;
  const cacheStatus = hasFreshCached ? 'verifyfail' : 'miss';

  if (!structure && (badStatus === 403 || badStatus === 410)) {
    try { bustCache(youtubeId); } catch (_) {}
    return { structure: null, badStatus, retried: false, finalUrl: effectiveUrl, cacheStatus };
  }

  if (structure) {
    promoteWorkingUrl(youtubeId, effectiveUrl);
    if (initBuf && clen) {
      seedInitBufferFromHls(youtubeId, effectiveUrl, initBuf, clen);
    }
    // FIRST-TRACK-STEP01-FIX-20260907 #2 —— entry 同時存 `itag`(由呢次
    // resolve 到嘅 url 攞),俾下次命中做 `urlClenMatches()` 順手校 itag。
    const { itag: resolvedItag } = extractItagClen(effectiveUrl);
    touchPlaylistCache(youtubeId, {
      structure,
      clen,
      itag: resolvedItag !== '-' ? resolvedItag : null,
      initSize: structure.initSize,
      expiresAt: Date.now() + PLAYLIST_CACHE_TTL_MS,
      savedAt: Date.now(),
    });
    evictPlaylistCacheOverflow();
    schedulePlaylistFlush();
  }
  return { structure, badStatus, retried: false, finalUrl: effectiveUrl, cacheStatus };
}

export default function hlsRoutes(getDb) {
  const router = Router();

  router.get('/:hymnId.m3u8', async (req, res) => {
    // HLS-PREFLIGHT-EXEC-20260907 §2.1 —— 「總耗時」量法:由呢個 request
    // handler 一開始計,俾 log 行印低 ms=<總耗時>,答返 §2.1 目標「403 路徑
    // backend 回 404 嘅時間 ~14s → ≤4s(暖)/≤8s(冷)」有冇達到。
    const reqStart0 = Date.now();
    const id = Number(req.params.hymnId);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'bad id' });
    }
    // Preempt any in-flight background warmBuffer/preverify immediately so
    // HLS head-fetch + initial segments get 100% of the ~131 KB/s VPN pipe.
    registerForegroundActivity(20000, { isStartup: true });

    const db = await getDb();
    const stmt = db.prepare('SELECT youtube_id FROM hymns WHERE id = ?');
    stmt.bind([id]);
    const found = stmt.step();
    const hymn = found ? stmt.getAsObject() : null;
    stmt.free();

    if (!hymn?.youtube_id) {
      return res.status(404).json({ error: 'not found' });
    }

    let url;
    try {
      // 第二輪 #1:傳 `playbackRetry: true`(同 routes/stream.js 真人播放一致)——HLS 起播係真人等緊出聲,
      // 只受 base 30s 冷卻管、唔受指數長冷卻(≤30min)擋,失敗亦只入短視野 failCache(60s),
      // 避免 HLS 預檢降級去 progressive 時同一首歌撞 `Known-bad`。
      url = await resolveAudioUrl(hymn.youtube_id, { playbackRetry: true, foreground: true });
    } catch (e) {
      console.warn(`[hls] resolve failed: id=${id} yt=${hymn.youtube_id} err=${e?.message || e} ms=${Date.now() - reqStart0}`);
      return res.status(404).json({ error: 'resolve failed' });
    }

    let structure, badStatus, retried, cacheStatus;
    try {
      ({ structure, badStatus, retried, cacheStatus } = await resolveStructureShared(hymn.youtube_id, url, id));
    } catch (e) {
      console.warn(`[hls] structure parse threw: id=${id} yt=${hymn.youtube_id} err=${e?.message || e}`);
      structure = null; badStatus = null; retried = false; cacheStatus = null;
    }

    // With the warm ytdlp-pool (~1.7s resolve), if the initial cached/fresh URL
    // hit an upstream 403/410 and we still have >=4.5s inside the client's 9s
    // preflight window, do 1 fast pool re-resolve + head-fetch so HLS succeeds
    // instead of downgrading to progressive MP4 (which stalls on slow VPN links).
    if (!structure && (badStatus === 403 || badStatus === 410) && (Date.now() - reqStart0) < 4500) {
      try {
        bustCache(hymn.youtube_id);
        url = await resolveAudioUrl(hymn.youtube_id, { playbackRetry: true, foreground: true });
        const retryRes = await resolveStructureShared(hymn.youtube_id, url, id);
        structure = retryRes.structure;
        badStatus = retryRes.badStatus;
        cacheStatus = retryRes.cacheStatus;
        retried = true;
      } catch (e) {
        console.warn(`[hls] 403 fast-retry failed: id=${id} yt=${hymn.youtube_id} err=${e?.message || e}`);
      }
    }

    if (!structure) {
      // HLS-EXEC-PREWINDOW-20260901 §1 W-a —— 404 分開報:真 no-sidx(badStatus
      // 冇)vs head-fetch 撞非 200/206(badStatus 有,即使已經 retry 過都仲係
      // 失敗)。之前一個 code 冚兩種病,統計數字冇意義。
      const reason = badStatus ? `headfetch-failed(status=${badStatus})` : 'no-sidx';
      console.log(`[hls] ${new Date().toISOString()} id=${id} yt=${hymn.youtube_id} result=404-${reason} retried=${retried} cache=${cacheStatus || '-'} ms=${Date.now() - reqStart0}`);
      return res.status(404).json({ error: reason });
    }

    // HLS-EXEC-D-FIXES-20260901 §3.2(a) D4 —— native `swReloadFresh()`
    // (AVPlayerWrapper.swift)靠加/遞增 `?swr=N` 落佢手上嗰條 URL 嚟令
    // mediaserverd 當佢係全新 resource(NATIVE-STALL-ROOTFIX §6 B1,實測
    // 「舊 reload 0/5 成功率」)。HLS 之下 wrapper 手上嗰條係呢張 playlist
    // 嘅 URL,`?swr=N` 加落嚟淨係換咗 playlist 本身嘅 identity——playlist
    // *入面* 18-66 條 segment URI 如果原封不動照用 `/api/stream/:id`,
    // zombie 風暴真正發生嗰個 resource(segment bytes)一個字都冇變。
    // 呢度將收到嘅 `swr` nonce 逐字傳落 EXT-X-MAP + 每條 segment URI,等
    // reload 之後成張 playlist(init + 全部 segment)都變成新 resource。
    // 只准純數字(native 個 counter 係遞增 Int),其他一律當冇帶。
    const swrRaw = req.query.swr;
    const swr = typeof swrRaw === 'string' && /^[0-9]+$/.test(swrRaw) ? swrRaw : null;
    const streamPath = swr ? `/api/stream/${id}?swr=${swr}` : `/api/stream/${id}`;
    const body = buildM3U8({ streamPath, initSize: structure.initSize, segments: structure.segments });
    console.log(`[hls] ${new Date().toISOString()} id=${id} yt=${hymn.youtube_id} result=ok initSize=${structure.initSize} refs=${structure.referenceCount} segBytes=${structure.segmentsByteTotal} cache=${cacheStatus || '-'} ms=${Date.now() - reqStart0}`);
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(body);
  });

  return router;
}

// HLS-EXEC-PREWINDOW-20260901 §7 —— 淨係俾驗證 harness import,唔改任何
// route 行為。俾方法可以喺唔起 server(唔撞紅線「唔准另起 node server.js」/
// 「唔准 restart backend」)嘅情況下,直接對真實 googlevideo URL 測試新嘅
// retry 邏輯。
export { fetchHeadBytes, resolveStructureOnce, resolveStructureInner, resolveStructureShared };
// 保留舊名俾未改過嘅 harness/caller 用——語義而家係「入面經 in-flight
// de-dup」,同 route handler 用緊嘅係同一個函式。
export { resolveStructureShared as resolveStructure };

// DEEP-AUDIT-W1-EXEC-20260906 B4(c)—— playlistCache 冇 eviction/size cap
// (1D HLS-1),之前完全冇得睇實際格數。俾 server.js sampler 讀,寫落
// opsMetrics gauge,純觀測,唔改呢個 Map 本身任何行為。
export function getPlaylistCacheSize() {
  return playlistCache.size;
}
