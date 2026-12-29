// lib/resolveAudio.js — shared YouTube audio URL resolver
// Used by routes/audio.js (legacy endpoint) and routes/stream.js (new stream proxy).
//
// ⚠️ 呢個檔案只 cache「googlevideo 音源 URL」(一串網址)同過期時間,**唔存音訊內容**
// (PERF-FAST-START-PLAN v2:Eric 拍板唔存副本)。

import { exec as execCb } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import { storageRoot } from './storageRoot.js';
import path from 'path';
import { zeroFragmentedMp4Durations } from './fixFragmentedMp4Duration.js';
import { YTDLP } from './ytdlpBin.js';
import { ensurePotServer } from './potServer.js';
import { initYtdlpPool, tryResolveFromPool } from './ytdlpWorkerPool.js';
import { recordResolveAttempt, recordResolveOutcome, recordBotCheckCooldown, recordBotCheckHit } from './opsMetrics.js';
import { traceUpstreamMedia } from './mediaRefusal.js';
import { extractItagClen } from './urlItagClen.js';

const exec = promisify(execCb);

const cache = new Map(); // youtubeId -> { url, expiresAt }
const inFlight = new Map(); // youtubeId -> Promise<cache entry>
const failCache = new Map(); // youtubeId -> failedUntil (ms)

const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000; // fallback when expire= can't be parsed
const MAX_TTL_MS = 5 * 60 * 60 * 1000; // cap even if googlevideo expire= is further out
const EXPIRE_BUFFER_MS = 10 * 60 * 1000; // refresh before the real expiry hits
// Remember recent failures. A dead link costs ~6.4s to re-confirm (3 yt-dlp
// strategies each running to failure), and that whole wait happens again every
// time the queue hits it — which is most of the app's ~22s dead-link skip.
// Short enough that a temporary glitch (network blip, throttle) recovers on its
// own; long enough that skipping through a run of dead links is ~instant.
const FAIL_TTL_MS = 15 * 60 * 1000;
// APP-HANG-2026-08-17 —— 上面 15 分鐘嗰個視野對「批量掃死鏈」係啱嘅,但對「真人
// 等緊出聲」就太狠。2026-08-17 個事故:05:48:15 一個**預取**(POST /warm,純
// speculative)resolve 失敗 arm 咗 failCache,7 分 54 秒之後用戶真係撳去播同一首
// (id=8608),即刻食 502,連 client 嗰個 TrackPlayer.retry() 都注定死 —— 明明嗰
// 條片本身完全冇事(事後 curl 返 206 / 2.8s)。跟住冇聲 → iOS 收返 audio
// assertion → process 俾 suspend → 成個 app hang。
//
// 修法唔係拆咗個負面快取(佢真係有用),而係**同一個 entry、按 caller 用唔同視野**:
//   · 批量/預取/keep-warm(冇人等):維持 FAIL_TTL_MS,死鏈照樣即刻跳過,行為零改動。
//   · 真實播放請求(routes/stream.js,真人等緊):用下面呢個短視野。
// 60 秒係咁揀嘅 —— 15 分鐘快取真正嘅價值係「連環跳過一串死鏈」,而嗰種 cascade
// 係幾秒之內發生,60 秒完全罩得住;但一個 8 分鐘前、由 speculative 預取 arm 落嚟
// 嘅 entry 就唔應該再擋住一個真人。而且每次真失敗都會重寫 failedUntil,所以同一
// 首歌最多每 60 秒俾人真試一次(再加 inFlight 合併同時嘅 range 連線),唔會有
// stampede。
const FAIL_TTL_PLAYBACK_MS = 60 * 1000;

// §2b PERF-FAST-START-PLAN:冷 resolve timeout 由 30s → 12s。實測冷 resolve 6.6s,
// 12s 綽綽有餘;死鏈全 fail 由最壞 90s(3×30)縮到 36s(3×12)。
// 2026-12-01 VPN(~106 KB/s)實測修正:warm Python pool 免載 player.js 維持 12s;
// CLI exec 冷啟動要拉 player.js 實測常貼近 11-14s,12s 會誤殺第一招跌落第二招,放寬至 18s。
const RESOLVE_TIMEOUT_MS = 12000;
const CLI_RESOLVE_TIMEOUT_MS = 18000;
// ⚠️ 2026-07-20 止血:parallel resolve **預設關咗**(要開先 RESOLVE_PARALLEL=1)。
// 點解:tv 同 default 係兩個唔同 YouTube client,`bestaudio[ext=m4a]` 揀到嘅可能係
// **唔同 itag / bitrate / 檔案大細**。平行 race 邊個贏唔一定,所以同一首歌喺唔同時間
// resolve 可能出唔同 format。一旦播緊途中要重 resolve(URL 過期 / keep-warm 續熱),
// ExoPlayer 就會由 format A 嘅 byte offset 跳去 format B,byte 對唔上 → 播下停下。
// 順序固定(唔理邊個排先)= 同一首歌永遠出同一個 format,冇呢個問題
// (= v238 之前嘅行為,嗰陣冇 stutter)。冷 resolve 慢返少少係可接受嘅代價。
// ⚠️ 2026-07-29 Fable 5 診斷(SUPERVISION-LOG「tv client DRM experiment 全面化」
// 條目):yt-dlp #12563 —— YouTube 對 tv client 有個 session 級 DRM 實驗,越來越多
// 片嘅 tv 策略一律「DRM protected/format not available」,要靠 default fallback
// 先收到,每首白蝕一次注定失敗嘅 tv 請求(~4s + 多打一次 YouTube)。原本 STRATEGIES
// 次序 tv 行先,而家改做 **default 行先、tv 做後備**(下面陣列)——上面條 invariant
// 淨係要求「次序固定」,唔理邊個排第一,呢個位換晒都唔會累到 stutter 個 fix。
const RESOLVE_PARALLEL = process.env.RESOLVE_PARALLEL === '1';

// ── 「而家播緊邊幾首」登記(止血用)──────────────────────────────
// stream.js 開始 pipe 一首歌就 mark,收線就 unmark(refcount 應付 ExoPlayer 嘅
// 多個 range 連線)。keep-warm 靠呢個避開:①唔續正播緊嗰首(唔好中途換佢個 URL)
// ②有任何歌播緊就成個 tick 唔行(唔好 spawn yt-dlp 同串流爭頻寬/CPU)。
const streaming = new Map(); // youtubeId -> refcount
export function markStreaming(id) { if (id) streaming.set(id, (streaming.get(id) || 0) + 1); }
export function unmarkStreaming(id) {
  if (!id) return;
  const n = (streaming.get(id) || 0) - 1;
  if (n <= 0) streaming.delete(id); else streaming.set(id, n);
}
export function isStreaming(id) { return (streaming.get(id) || 0) > 0; }
export function anyStreaming() { return streaming.size > 0; }

let foregroundResolveCount = 0;
export function isForegroundResolving() { return foregroundResolveCount > 0; }
export function markForegroundResolveStart() { foregroundResolveCount++; }
export function markForegroundResolveEnd() { if (foregroundResolveCount > 0) foregroundResolveCount--; }

// Preemptible background warm/preverify tracking:
// On a ~106-131 KB/s VPN link, an in-flight background `warmBuffer` download
// saturates 100% of upstream bandwidth. The instant a real user hits `/api/hls/*`
// or foreground `/api/stream/*`, `registerForegroundActivity()` aborts every
// active background warm HTTP stream in <1ms so foreground playback gets 100%
// of the VPN pipe immediately.
const activeBgWarmControllers = new Set();
let foregroundActiveUntil = 0;
let startupGateUntil = 0;

export function registerForegroundActivity(windowMs = 20000, { isStartup = false } = {}) {
  const now = Date.now();
  if (windowMs > 0) {
    foregroundActiveUntil = Math.max(foregroundActiveUntil, now + windowMs);
  }
  if (isStartup) {
    startupGateUntil = Math.max(startupGateUntil, now + 12000);
  }
  let aborted = 0;
  for (const ctrl of activeBgWarmControllers) {
    try {
      ctrl.abort(new Error('preempted by foreground playback'));
      aborted++;
    } catch (_) {}
  }
  activeBgWarmControllers.clear();
  return aborted;
}

export function isForegroundMediaActive() {
  return anyStreaming() || isForegroundResolving() || Date.now() < foregroundActiveUntil;
}

export function isStartupGateActive() {
  return isForegroundResolving() || Date.now() < startupGateUntil;
}

export function __resetForegroundActivityForTest() {
  foregroundActiveUntil = 0;
  startupGateUntil = 0;
  for (const ctrl of activeBgWarmControllers) {
    try { ctrl.abort(); } catch (_) {}
  }
  activeBgWarmControllers.clear();
}

function runWithPreemptibleBgSignal(timeoutMs, fn) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try { ctrl.abort(new Error('bg warm timeout')); } catch (_) {}
  }, timeoutMs);
  if (timer.unref) timer.unref();
  activeBgWarmControllers.add(ctrl);
  return Promise.resolve()
    .then(() => fn(ctrl.signal))
    .finally(() => {
      clearTimeout(timer);
      activeBgWarmControllers.delete(ctrl);
    });
}

ensurePotServer();
initYtdlpPool();

// ⚠️ 2026-09-06 DEEP-AUDIT W2 §C9:`youtube:player_client=tv` 策略實測 14 日
// 1087 次 tries / 0 次 ok,預設唔加入,`RESOLVE_TV=1` 先加返入 STRATEGIES。
const RESOLVE_TV = process.env.RESOLVE_TV === '1';
const FAST_SKIP_ARGS = '-4 --extractor-args "youtube:skip=hls,translated_subs"';
const WEB_MUSIC_ARGS = '-4 --extractor-args "youtube:player_client=web_music;skip=hls,translated_subs"';
const WEB_EMBEDDED_ARGS = '-4 --extractor-args "youtube:player_client=web_embedded;skip=hls,translated_subs"';
const TV_STRATEGY = { name: 'youtube:player_client=tv', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: '-4 --extractor-args "youtube:player_client=tv;skip=hls,translated_subs"' };
// 2026-12-22 rootfix:固定共享 VPN IP 被 YouTube 對 default/ios/android/tv/web 無登入請求長期擋 bot-check,
// 而 web_music + 本機 bgutil PO-Token(127.0.0.1:4416)免帳號免轉 VPN 直接出純正 itag=140(audio/mp4 帶 sidx,~2.7s 全段 206);
// 非 Music 類別嘅教會見證/短片由第 2 招 web_embedded(bestaudio[ext=m4a]/bestaudio/18)兜底同樣全段 206。
export const STRATEGIES = [
  { name: 'web_music', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: WEB_MUSIC_ARGS },
  { name: 'web_embedded', fmt: 'bestaudio[ext=m4a]/bestaudio/18', extra: WEB_EMBEDDED_ARGS },
  ...(RESOLVE_TV ? [TV_STRATEGY] : []),
  { name: 'default', fmt: 'bestaudio[ext=m4a]/bestaudio', extra: FAST_SKIP_ARGS },
];
// 啟動時記一行,令 restart 後可以喺 /tmp/hymn_backend.log 核實邊個策略名單真係生效。
console.log(`[resolve] strategies=${STRATEGIES.map((s) => s.name).join(',')}`);

export function isWebmAudioUrl(url) {
  const s = String(url || '');
  if (!s) return false;
  return /[?&]mime=audio(?:%2F|\/)(?:webm|ogg)/i.test(s)
    || /[?&]itag=(?:249|250|251|600)(?:&|$)/.test(s);
}

export function isPoisonedWebmEntry(entry) {
  return !!(entry && isWebmAudioUrl(entry.url) && !entry.m4aUnavailable);
}

// ── §1a URL cache 持久化落碟 ──────────────────────────────────────
// backend 重啟即全冷嘅缺口:每次寫入 debounce flush 落 cache/resolve-cache.json,
// 開機讀返、棄咗過期嘅。存嘅只係網址 + 過期時間。
const CACHE_DIR = path.join(storageRoot, 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'resolve-cache.json');
let flushTimer = null;

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const obj = {};
      const now = Date.now();
      for (const [id, v] of cache) {
        if (v.expiresAt > now) obj[id] = v; // 唔好寫已過期嘅
      }
      fs.writeFileSync(CACHE_FILE, JSON.stringify(obj), 'utf8');
    } catch (e) {
      console.warn('resolve-cache flush failed:', e?.message);
    }
  }, 5000);
  if (flushTimer.unref) flushTimer.unref(); // 唔好因為個 timer 阻住 process 收工
}

function loadCacheFromDisk() {
  try {
    const raw = fs.readFileSync(CACHE_FILE, 'utf8');
    const obj = JSON.parse(raw);
    const now = Date.now();
    let n = 0;
    let purgedWebm = 0;
    for (const [id, v] of Object.entries(obj)) {
      if (v && typeof v.url === 'string' && v.expiresAt > now) {
        if (isPoisonedWebmEntry(v)) {
          purgedWebm++;
          continue;
        }
        cache.set(id, v);
        n++;
      }
    }
    if (n || purgedWebm) {
      console.log(`🗃️  resolve-cache:由碟載返 ${n} 條未過期 URL` + (purgedWebm ? `（已自動剔除 ${purgedWebm} 條舊 webm 污染快取）` : ''));
    }
    if (purgedWebm > 0) scheduleFlush();
  } catch (_) { /* 第一次冇檔,正常 */ }
}
loadCacheFromDisk();

function computeExpiresAt(url) {
  try {
    const expireParam = new URL(url).searchParams.get('expire');
    const expireMs = Number(expireParam) * 1000;
    if (expireParam && Number.isFinite(expireMs)) {
      return Math.min(expireMs - EXPIRE_BUFFER_MS, Date.now() + MAX_TTL_MS);
    }
  } catch (_) {}
  return Date.now() + DEFAULT_TTL_MS;
}

// ⚠️ 2026-07-28 Fable 5 診斷「神我屬祢」卡 loading 事故加嘅 logging(SUPERVISION-LOG
// 條目):之前逐個 strategy `catch (_)` 靜吞,一條片喺 in-process 持續 resolve 失敗
// 完全冇跡可尋(全 log grep 'All yt-dlp' = 0 條)。改一處(呢個 function 本身)就
// 兩條調用路徑(下面 parallel/順序)自動受惠 —— 唔使逐個 call site 加。err.message
// 通常帶埋 yt-dlp 嘅 stderr(例如「tv client formats skipped as DRM protected」),
// 順手令呢類 YouTube 側實驗性擋法有得追蹤,唔使靠估。
// ── NEXT-TRACK-LATENCY 2026-08-12 追加:YouTube 429/bot-check 全局冷卻 ──────
// backend log 實測(2026-08-12 晚 - 08-13 朝):103 條「HTTP Error 429」/「Sign in
// to confirm you're not a bot」,係一輪連續唔同 video id 嘅 resolve 連環撞出嚟
// (大機會係夜晚維護 job 冚成庫冇 spacing)。呢種 429 係 IP 級,唔係單條片級 ——
// 一撞到就代表呢個 IP 而家俾 YouTube 睇住,繼續打(包括仲未撞過嘅其他片、仲有
// 同一個 strategy loop 入面剩低嗰兩個 strategy)只會累加多幾次 429 hit,拖長個
// block、仲要每次陪足 12s timeout。而家:①撞到即刻停晒呢次 resolve 剩低嘅
// strategy(唔好再打)②全局冷卻一段時間,期間新嚟嘅 resolve 直接 fail fast,
// 唔好再打 YouTube 火上加油。
let ytRateLimitedUntil = 0;
const YT_RATE_LIMIT_COOLDOWN_MS = 30 * 1000;
// ── STREAM-PHONE-NOTIFY-EXEC-20261015 R5(b):冷卻改指數退避 ───────────────────────────────
// 10-14 事故(出口 IP 被 bot-check)背景 keep-warm / warmColdBacklog 每次冷卻一過就再撞一次,穩定 60-80 次/小時,
// 佔當日 466 次 bot-check 約 80%,對換 server 之前完全冇益處,仲可能延長 IP 信譽懲罰。
// 連續第 n 次撞(中間冇任何一次 resolve 成功)→ 冷卻 min(30s × 2^(n-1), 30min):30/60/120/240/480/960/1800s…
// 任何一次 resolve 成功(runStrategy 出到有效 URL)→ n 歸零。
// ⚠️ 真人播放(opts.playbackRetry)唔受長冷卻影響:佢只被「最近一次撞 + 30s」(ytRateLimitedBaseUntil,即舊行為)擋住。
//    否則 Eric 換咗 VPN server 之後,backend 仲要 fail-fast 到 30 分鐘,播放照死;真人嘗試一次成功即歸零,背景即刻恢復。
const YT_RATE_LIMIT_COOLDOWN_MAX_MS = 30 * 60 * 1000;
let ytRateLimitStreak = 0;
let ytRateLimitedBaseUntil = 0;
export function nextRateLimitCooldownMs(streak) {
  return Math.min(YT_RATE_LIMIT_COOLDOWN_MS * 2 ** Math.max(0, streak - 1), YT_RATE_LIMIT_COOLDOWN_MAX_MS);
}
function armRateLimitCooldown() {
  const now = Date.now();
  recordBotCheckHit();   // 第三輪 #3:「撞次數」(hits)同「冷卻窗數」(cooldownWindows)分開記
  // 第二輪 #2:每個冷卻窗只加一次。窗內(until 未到)再撞——例如 5 個並發背景 resolve 同時撞 bot-check——
  // 唔累加 streak、唔延長 until,只刷新 base(真人播放 30s 閘)。否則並發 N 個 = streak 一跳 N 級。
  if (now < ytRateLimitedUntil) {
    ytRateLimitedBaseUntil = now + YT_RATE_LIMIT_COOLDOWN_MS;
    return ytRateLimitedUntil - now;
  }
  ytRateLimitStreak = Math.min(ytRateLimitStreak + 1, 30);   // 封頂防 2**n 溢出;cap 早喺第 7 次已到
  const ms = nextRateLimitCooldownMs(ytRateLimitStreak);
  ytRateLimitedUntil = now + ms;
  ytRateLimitedBaseUntil = now + YT_RATE_LIMIT_COOLDOWN_MS;
  recordBotCheckCooldown(ytRateLimitStreak, Math.round(ms / 1000));
  console.warn(`⚠️ 冷卻 ${Math.round(ms / 1000)}s（第 ${ytRateLimitStreak} 次）`);
  return ms;
}
// 測試/觀測 hook(純讀寫模組內 state,唔掂網絡)
export function __rateLimitStateForTest(set) {
  if (set) {
    if ('streak' in set) ytRateLimitStreak = set.streak;
    if ('until' in set) ytRateLimitedUntil = set.until;
    if ('baseUntil' in set) ytRateLimitedBaseUntil = set.baseUntil;
  }
  return { streak: ytRateLimitStreak, until: ytRateLimitedUntil, baseUntil: ytRateLimitedBaseUntil };
}
export function isRateLimitCooldownActive() {
  return Date.now() < ytRateLimitedUntil;
}
export function isRateLimitError(msg) {
  return /HTTP Error 429|Too Many Requests|Sign in to confirm you.{0,3}re not a bot/i.test(String(msg || ''));
}

// ⚠️ 2026-08-23 THIRD-PASS-REVIEW §5 Batch D-4:加咗 `[resolve]` 成功行 + 逐招耗時。
// 之前得**失敗**先有 log(下面 console.warn),所以「三招入面邊招真係做緊嘢、
// 後備招救到幾多」無從得知——只可以靠反推,而舊統計又溝埋咗 2026-08-22 yt-dlp
// 統一之前嗰啲壞 binary 年代嘅數,唔準。而家由呢一刻起收乾淨數據。
// 純加 log/計數器,exec 命令、timeout、成功/失敗判斷、拋咩 error 全部冇郁。
let resolverOverrideForTest = null;
export function __setResolverForTest(fn) {
  resolverOverrideForTest = typeof fn === 'function' ? fn : null;
}

function execStrategyCli(youtubeId, strat, timeoutMs = CLI_RESOLVE_TIMEOUT_MS) {
  return exec(
    `"${YTDLP}" -f "${strat.fmt}" ${strat.extra} --get-url --no-playlist "https://www.youtube.com/watch?v=${youtubeId}"`,
    {
      timeout: timeoutMs,
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
      },
    }
  ).then(({ stdout }) => ({ rawUrl: stdout.trim(), via: 'exec' }));
}

function runStrategy(youtubeId, strat, isForeground = false) {
  const t0 = Date.now();
  const cliTimeout = isForeground ? RESOLVE_TIMEOUT_MS : CLI_RESOLVE_TIMEOUT_MS;
  const poolAttempt = tryResolveFromPool(youtubeId, strat, RESOLVE_TIMEOUT_MS, { foreground: isForeground });
  const sourcePromise = poolAttempt
    ? poolAttempt.then(
        (rawUrl) => ({ rawUrl, via: 'pool' }),
        // If a warm worker failed for a transient worker reason (not rate-limit),
        // fall back once to concurrent CLI exec so foreground playback never suffers.
        (err) => {
          if (isRateLimitError(err?.message)) throw err;
          return execStrategyCli(youtubeId, strat, cliTimeout);
        }
      )
    : execStrategyCli(youtubeId, strat, cliTimeout);

  return sourcePromise.then(({ rawUrl, via }) => {
    const url = String(rawUrl || '').trim();
    if (url && url.startsWith('http')) {
      const ms = Date.now() - t0;
      recordResolveAttempt(strat.name, true, ms);
      ytRateLimitStreak = 0;   // R5(b):任何一次 resolve 成功 = IP 暫時冇事,退避歸零
      ytRateLimitedUntil = 0;  // 第二輪 #3:同時即時解除冷卻(背景即刻恢復,同上面註釋一致)
      ytRateLimitedBaseUntil = 0; // 第三輪 B1:base 一齊歸零,否則窗內 straggler 撞過之後背景成功,真人閘仲擋最多 ~25s
      console.log(`[resolve] ok via=${via} strategy=${strat.name} id=${youtubeId} ms=${ms}`);
      return { url, ytdlp: { strategy: strat.name, fmt: strat.fmt, extra: strat.extra } };
    }
    throw new Error(`empty url (${strat.name})`);
  }).catch((e) => {
    const ms = Date.now() - t0;
    recordResolveAttempt(strat.name, false, ms);
    console.warn(`⚠️ resolve strategy failed: strategy=${strat.name} id=${youtubeId} ms=${ms} err=${e?.message || e}`);
    throw e;
  });
}

async function resolveViaYtDlp(youtubeId, opts = {}) {
  if (resolverOverrideForTest) {
    return resolverOverrideForTest(youtubeId, opts);
  }
  // R5(b):真人播放只受 base 冷卻(最近一次撞 + 30s)管;背景/預取受指數冷卻管
  const gateUntil = opts.playbackRetry ? ytRateLimitedBaseUntil : ytRateLimitedUntil;
  if (Date.now() < gateUntil) {
    const secsLeft = Math.ceil((gateUntil - Date.now()) / 1000);
    console.warn(`⚠️ yt-dlp rate-limit 冷卻中(仲有 ${secsLeft}s)—— 跳過 ${youtubeId},唔好加重個 block`);
    const skipErr = new Error(`yt-dlp rate-limited (cooldown), skipping ${youtubeId}`);
    skipErr.rateLimitedSkip = true;   // 第三輪 B2:冷卻 fail-fast 唔係「試過 YouTube 失敗」,catch 唔好寫 failCache
    throw skipErr;
  }
  // D-4 觀測:一次完整 resolve(可能試幾招)嘅結局 —— 邊招最後贏、成個過程幾耐。
  // `rescued` = 唔係第一招贏,即係後備招(tv / default-any)真係救返呢一次。
  const resolveT0 = Date.now();
  const firstName = STRATEGIES[0].name;
  const isFg = !!opts.foreground;
  if (RESOLVE_PARALLEL) {
    // §2a:tv + default 同時開跑,邊個先返有效 URL 用邊個。Promise.any 只喺全部
    // reject 先 reject,所以兩個都死先落去第三個順序後備。
    try {
      const parRes = await Promise.any([
        runStrategy(youtubeId, STRATEGIES[0], isFg),
        runStrategy(youtubeId, STRATEGIES[1], isFg),
      ]);
      // parallel mode 贏家名分唔到(Promise.any 唔講邊個),記做 'parallel'。
      // 呢個 mode 預設關咗(RESOLVE_PARALLEL=1 先開),D-4 個窗口實際行順序路徑。
      recordResolveOutcome('parallel', Date.now() - resolveT0, firstName);
      return parRes;
    } catch (aggErr) {
      const hitRateLimit = (aggErr?.errors || []).some((e) => isRateLimitError(e?.message));
      if (hitRateLimit) {
        const cdMs = armRateLimitCooldown();
        console.warn(`⚠️ YouTube rate-limit/bot-check 偵測到(parallel)—— 全局冷卻 ${cdMs / 1000}s,唔再試第三個 strategy`);
        console.error(`❌ All yt-dlp strategies failed for ${youtubeId}`);
        recordResolveOutcome(null, Date.now() - resolveT0, firstName);
        const rlErr = new Error(`All yt-dlp strategies failed for ${youtubeId}`);
        rlErr.rateLimitedHit = true;
        throw rlErr;
      }
      try {
        const lastRes = await runStrategy(youtubeId, STRATEGIES[2], isFg);
        recordResolveOutcome(STRATEGIES[2].name, Date.now() - resolveT0, firstName);
        return lastRes;
      } catch (_) {}
      console.error(`❌ All yt-dlp strategies failed for ${youtubeId}`);
      recordResolveOutcome(null, Date.now() - resolveT0, firstName);
      throw new Error(`All yt-dlp strategies failed for ${youtubeId}`);
    }
  }
  // 順序後備(RESOLVE_PARALLEL=0)—— 加埋 429 偵測即停 + 真落架片唔落去 default 誤觸 VPN bot-check。
  let sawRateLimit = false;
  let sawNonRateLimitFailure = false;
  const PERM_UNAVAIL_RE = /Video unavailable|Private video|This video has been removed|account associated with this video has been terminated/i;
  for (let idx = 0; idx < STRATEGIES.length; idx++) {
    const strat = STRATEGIES[idx];
    try {
      const res = await runStrategy(youtubeId, strat, isFg);
      recordResolveOutcome(strat.name, Date.now() - resolveT0, firstName);
      return res;
    } catch (e) {
      const msg = String(e?.message || '');
      if (isRateLimitError(msg)) {
        // 只有第一招(主力免封鎖通道)本身都撞 rate-limit 先啟動全局冷卻;
        // 如果前面 web_music/web_embedded 係因為條片本身冇格式/落架而跌落尾招 default 撞 VPN IP bot-check,唔好誤鎖全局!
        if (!sawNonRateLimitFailure) {
          sawRateLimit = true;
          const cdMs = armRateLimitCooldown();
          console.warn(`⚠️ YouTube rate-limit/bot-check 偵測到 id=${youtubeId} strategy=${strat.name} —— 全局冷卻 ${cdMs / 1000}s,停晒呢次剩低嘅 strategy`);
        }
        break;
      }
      sawNonRateLimitFailure = true;
      // web_music 對非 Music 類別會報 Video unavailable,所以一定要落第 2 招 web_embedded;
      // 但連 web_embedded(唔限類別)都報 Video unavailable / Private video,就係真死鏈,即停免白跑 default。
      if (strat.name === 'web_embedded' && PERM_UNAVAIL_RE.test(msg)) {
        break;
      }
    }
  }
  console.error(`❌ All yt-dlp strategies failed for ${youtubeId}`);
  recordResolveOutcome(null, Date.now() - resolveT0, firstName);
  const finalErr = new Error(`All yt-dlp strategies failed for ${youtubeId}`);
  if (sawRateLimit) finalErr.rateLimitedHit = true;
  throw finalErr;
}

async function runResolveAndBuildEntry(youtubeId, { playbackRetry, foreground, forceRefresh = false }) {
  if (foreground) markForegroundResolveStart();
  try {
    const { url, ytdlp } = await resolveViaYtDlp(youtubeId, { playbackRetry: !!playbackRetry, foreground: !!foreground });
    const m4aUnavailable = isWebmAudioUrl(url);
    const entry = {
      url,
      expiresAt: computeExpiresAt(url),
      resolvedAt: Date.now(),
      ytdlp,
      ...(m4aUnavailable ? { m4aUnavailable: true } : {}),
    };
    const existing = cache.get(youtubeId);
    const wouldDowngradeToWebm = existing && !isWebmAudioUrl(existing.url) && isPoisonedWebmEntry(entry);
    if (!wouldDowngradeToWebm && (!existing || forceRefresh || entry.expiresAt >= existing.expiresAt || isPoisonedWebmEntry(existing))) {
      cache.set(youtubeId, entry);
      failCache.delete(youtubeId);
      scheduleFlush();
    }
    return cache.get(youtubeId) || entry;
  } finally {
    if (foreground) markForegroundResolveEnd();
  }
}

// Coalesces concurrent resolves per youtubeId, WITH foreground priority upgrade:
// If a slow background resolve (`foreground: false`, e.g. Odely CFNetwork prefetch)
// started 100ms earlier, an arriving foreground request (`hls.js` / `AppleCoreMedia`)
// immediately races a warm foreground pool worker instead of waiting 11-18s on CLI!
function startManagedResolve(youtubeId, { playbackRetry = false, foreground = false, forceRefresh = false } = {}) {
  const isFg = !!foreground;
  let settled = false;
  let activeCount = 1;
  let lastErr = null;
  let resolveOuter;
  let rejectOuter;

  const state = {
    isFg,
    upgraded: false,
    upgrade: null,
    promise: new Promise((res, rej) => {
      resolveOuter = res;
      rejectOuter = rej;
    }),
  };

  const finishResolve = (entry) => {
    if (settled) return;
    settled = true;
    if (inFlight.get(youtubeId) === state) inFlight.delete(youtubeId);
    resolveOuter(entry);
  };

  const finishReject = (err) => {
    if (err?.rateLimitedSkip || !lastErr) lastErr = err;
    activeCount--;
    if (activeCount > 0 || settled) return;
    settled = true;
    if (inFlight.get(youtubeId) === state) inFlight.delete(youtubeId);
    if (!lastErr?.rateLimitedSkip) failCache.set(youtubeId, Date.now() + FAIL_TTL_MS);
    rejectOuter(lastErr);
  };

  runResolveAndBuildEntry(youtubeId, { playbackRetry, foreground: isFg, forceRefresh })
    .then(finishResolve, finishReject);

  if (!isFg) {
    state.upgrade = () => {
      if (settled || state.upgraded) return;
      state.upgraded = true;
      activeCount++;
      runResolveAndBuildEntry(youtubeId, { playbackRetry: true, foreground: true })
        .then(finishResolve, finishReject);
    };
  }

  inFlight.set(youtubeId, state);
  return state;
}

// opts.playbackRetry —— 淨係 routes/stream.js 嗰兩個「真人等緊出聲」嘅 call site
// 傳 true(見 FAIL_TTL_PLAYBACK_MS 上面嘅註釋)。其他所有 caller(預取 /warm、
// keep-warm、開機 pre-cache、growLibrary/curateLibrary/checkDeadLinks/refetchKids
// /channelScan/backfillCore/admin preview)一律唔傳,行為同改之前一模一樣。
export async function resolveAudioUrl(youtubeId, opts = {}) {
  const cached = cache.get(youtubeId);
  if (cached && cached.expiresAt > Date.now()) {
    if (!isPoisonedWebmEntry(cached)) {
      return opts.returnEntry ? cached : cached.url;
    }
    cache.delete(youtubeId);
    evictBufferedChunk(youtubeId);
  }

  // Known-dead recently? Fail immediately instead of paying ~6.4s to rediscover
  // the same dead link.
  const failedUntil = failCache.get(youtubeId);
  if (failedUntil && failedUntil > Date.now()) {
    // failCache 存嘅係「幾時到期」,而寫入嗰兩處一律用 `Date.now() + FAIL_TTL_MS`,
    // 所以 failedUntil - FAIL_TTL_MS 就係上次真失敗嘅時刻(反推,冇改 entry 嘅
    // 資料形狀 —— routes/audio.js 個 /cache/stats 同 server.js keep-warm 都仲係
    // 讀一個 number,唔會壞)。
    const failedAt = failedUntil - FAIL_TTL_MS;
    const horizon = opts.playbackRetry ? FAIL_TTL_PLAYBACK_MS : FAIL_TTL_MS;
    if (Date.now() - failedAt < horizon) {
      throw new Error(`Known-bad (cached failure) for ${youtubeId}`);
    }
    // 過咗播放視野 → 落去真真正正 resolve 一次。再失敗嘅話下面 catch 會重寫
    // failedUntil,即係又要再等 60 秒,唔會連環燒 yt-dlp。
  }

  const isFg = !!opts.foreground;
  const pending = inFlight.get(youtubeId);
  if (pending) {
    if (isFg && !pending.isFg && pending.upgrade) {
      pending.upgrade();
    }
    const entry = await pending.promise;
    return opts.returnEntry ? entry : entry.url;
  }

  const state = startManagedResolve(youtubeId, {
    playbackRetry: !!opts.playbackRetry,
    foreground: isFg,
  });
  const entry = await state.promise;
  return opts.returnEntry ? entry : entry.url;
}

// §1c 保溫用:就算 cache 仲有效都強制 resolve 一次,拎條新 URL 原子換入 cache
// (唔 bust 先 → 唔會有短暫「冇 entry」嘅空窗俾播放請求撞冷)。
export async function refreshAudioUrl(youtubeId) {
  const pending = inFlight.get(youtubeId);
  if (pending) return (await pending.promise).url;
  const state = startManagedResolve(youtubeId, { playbackRetry: false, foreground: false, forceRefresh: true });
  return (await state.promise).url;
}

// §4 1-byte 預驗:向 googlevideo 發 Range 攞 1 byte,收到即棄(唔存)。
// URL 已失效(403/410)→ 即場 bust + 重 resolve,唔使等用戶撳播先發現;
// 順手令 CDN 節點行完 TLS/定位檔案,正式播放首 byte 快啲。回傳最終有效 URL。
//
// ⚠️ 2026-08-22:個 offset 由 `bytes=0-0` 改咗做 2MiB(YTDLP-UNIFY-PLAN-20260822.md)。
// 點解:嗰日全庫事故個病係「舊 yt-dlp 簽出嚟嘅 URL 只開放**頭 1MiB**,之後全 403」。
// 舊寫法攞 offset 0 嗰 1 byte,啱啱好落喺仲開放嗰段,所以預驗**全部過**,而跟住嘅
// 真實播放(warm 攞 bytes=0-12582911、冷路徑 forward AVFoundation 開放式 range)
// 一過 1MiB 即死 —— 探測同真實負載唔喺同一個象限,典型假陽性。改咗之後,同一個病
// 喺 warm 階段就會引爆現有嘅 bust + re-resolve 自癒鏈,唔使等用戶撞。
// (同一個盲點喺 ops/lyrics/stream-healthcheck.sh 個 Layer B 都補咗。)
const PREVERIFY_OFFSET = 2 * 1024 * 1024; // 2MiB —— 過咗「頭 1MiB」呢個病灶邊界
export function getResolveMeta(youtubeId) {
  const entry = cache.get(youtubeId);
  if (!entry) return null;
  const { itag, clen } = extractItagClen(entry.url);
  return {
    strategy: entry.ytdlp?.strategy || 'cached-unknown',
    fmt: entry.ytdlp?.fmt || null,
    extra: entry.ytdlp?.extra || null,
    m4aUnavailable: !!entry.m4aUnavailable,
    itag,
    clen,
  };
}

export async function preVerifyUrl(youtubeId, url) {
  if (isForegroundMediaActive()) return url;
  try {
    return await runWithPreemptibleBgSignal(10000, async (signal) => {
      const candidates = buildMnFailoverCandidates(url);
      let sawAuthDeny = false;
      for (let idx = 0; idx < candidates.length; idx++) {
        if (signal.aborted || isForegroundMediaActive()) return url;
        const candUrl = candidates[idx];
        const stepCtrl = new AbortController();
        const onOuterAbort = () => { try { stepCtrl.abort(signal.reason); } catch (_) {} };
        signal.addEventListener('abort', onOuterAbort, { once: true });
        const stepTimer = setTimeout(() => { try { stepCtrl.abort(new Error('preverify step timeout')); } catch (_) {} }, 3800);
        if (stepTimer.unref) stepTimer.unref();
        let r;
        try {
          r = await traceUpstreamMedia(
            { source: 'preverify', youtubeId, retry: idx > 0, retryAttempt: idx > 0 ? idx : null, ytdlp: getResolveMeta(youtubeId) },
            fetch,
            candUrl,
            {
              method: 'GET',
              headers: { Range: `bytes=${PREVERIFY_OFFSET}-${PREVERIFY_OFFSET}` },
              signal: stepCtrl.signal,
            }
          );
        } catch (_) {
          continue;
        } finally {
          clearTimeout(stepTimer);
          signal.removeEventListener('abort', onOuterAbort);
        }
        if (r.body) { try { await r.body.cancel(); } catch (_) {} }
        // ⚠️ 416 = 成個檔案細過 2MiB(短歌 / 短講),**唔係** URL 死咗。
        if (r.status === 206 || r.status === 200 || r.status === 416) {
          if (idx > 0) promoteWorkingUrl(youtubeId, candUrl);
          return candUrl;
        }
        if (r.status === 403 || r.status === 410) {
          sawAuthDeny = true;
          continue;
        }
        return url;
      }
      if (sawAuthDeny) {
        if (isForegroundMediaActive() || isRateLimitCooldownActive()) return url;
        const cur = cache.get(youtubeId);
        // 啱啱新鮮 resolve 出嚟(<2 分鐘)而全節點仍 403 時,唔好即刻再打第二次 yt-dlp(防雙倍刺激風控)
        if (cur?.resolvedAt && Date.now() - cur.resolvedAt < 2 * 60 * 1000) {
          return url;
        }
        try {
          return await refreshAudioUrl(youtubeId);
        } catch (err) {
          if (!err?.rateLimitedSkip && !err?.rateLimitedHit && !isRateLimitError(err?.message)) {
            const latest = cache.get(youtubeId);
            if (!latest || latest.expiresAt <= Date.now()) {
              bustCache(youtubeId);
            }
          }
          return url;
        }
      }
      return url;
    });
  } catch (_) {
    return url; // 網絡問題或被前台搶佔 abort 唔當 URL 死;交返俾正式播放路徑處理
  }
}

export function bustCache(youtubeId) {
  cache.delete(youtubeId);
  // Also clear any failure record: bustCache is called when a previously-good
  // URL got rejected (403/410), which is an expiry, not a dead link — the next
  // attempt must be allowed to actually re-resolve.
  failCache.delete(youtubeId);
}

// Builds YouTube CDN (`googlevideo.com`) failover URLs from the signed URL's own
// `mn=` backup PoP list (e.g. `mn=sn-qja5mc-54,sn-a5meknsd`). Hostname and
// `fallback_count` are not part of `sparams`, allowing 0ms failover away from
// congested/403 regional ISP GGC caches onto Google's tier-1 metro backbone PoPs
// without re-running yt-dlp or changing VPN settings.
export function buildMnFailoverCandidates(rawUrl, maxCandidates = 4) {
  const s = String(rawUrl || '').trim();
  if (!s) return [];
  const out = [s];
  try {
    const parsed = new URL(s);
    const hostMatch = /^(rr\d+)---([a-z0-9-]+)\.googlevideo\.com$/i.exec(parsed.hostname);
    if (!hostMatch) return out;
    const origRr = hostMatch[1].toLowerCase();
    const mnRaw = parsed.searchParams.get('mn') || '';
    const mns = mnRaw
      .split(',')
      .map((x) => x.trim().toLowerCase())
      .filter((x) => /^[a-z0-9-]+$/.test(x));
    const seenHosts = new Set([parsed.hostname.toLowerCase()]);
    const addCandidate = (rr, sn) => {
      if (out.length >= maxCandidates) return;
      const host = `${rr}---${sn}.googlevideo.com`;
      if (seenHosts.has(host)) return;
      seenHosts.add(host);
      const u2 = new URL(s);
      u2.hostname = host;
      if (!u2.searchParams.has('fallback_count')) {
        u2.searchParams.set('fallback_count', '1');
      }
      out.push(u2.toString());
    };
    for (const altSn of mns.slice(1)) {
      for (const rr of [origRr, 'rr1', 'rr2', 'rr3']) {
        addCandidate(rr, altSn);
      }
    }
    if (mns[0] && origRr !== 'rr1') {
      addCandidate('rr1', mns[0]);
    }
  } catch (_) {}
  return out;
}

// Updates a cached entry's URL in-place when an `mn=` backup CDN PoP succeeds,
// preserving object identity (WeakMap generation), TTL, and metadata so subsequent
// HLS segment requests hit the fast healthy PoP directly on Try #0.
export function promoteWorkingUrl(youtubeId, workingUrl) {
  if (!youtubeId || !workingUrl) return;
  const existing = cache.get(youtubeId);
  if (!existing || existing.url === workingUrl) return;
  existing.url = workingUrl;
  scheduleFlush();
}

// Seeds the exact MP4 `ftyp+moov` init segment downloaded during HLS `.m3u8`
// construction into `bufferCache` so AVPlayer's immediate `EXT-X-MAP` request
// (`bytes=0-(initSize-1)`) is served from RAM in 1ms with zero upstream RTT.
export function seedInitBufferFromHls(youtubeId, url, initBuf, totalLength) {
  if (!youtubeId || !url || !initBuf || !initBuf.length || !totalLength) return;
  const existing = bufferCache.get(youtubeId);
  if (existing && existing.expiresAt > Date.now() && existing.url === url && existing.buf && existing.buf.length >= initBuf.length) {
    return;
  }
  const bufCopy = Buffer.from(initBuf);
  try { zeroFragmentedMp4Durations(bufCopy); } catch (_) {}
  touchBufferEntry(youtubeId, {
    url,
    buf: bufCopy,
    tailBuf: null,
    tailOffset: null,
    totalLength,
    contentType: 'audio/mp4',
    expiresAt: Date.now() + BUFFER_TTL_MS,
  });
  evictBufferCacheOverflow();
}

// ── IOS-NEXT-TRACK-PRELOAD-PLAN 方向3:warm 升級做真正 buffer ──────────
// 舊 warm 止步喺「resolve 到 CDN URL」,`GET /api/stream/:id` 打嚟嗰刻仲要
// 由零開一條新 backend↔googlevideo TCP/TLS 連線,呢段 RTT 之前完全冇慳到。
// 而家 warm 順手用 Range 攞埋頭一截音訊落嚟,擺喺記憶體,俾 stream.js 嗰個
// GET handler 一收到「由頭播」嘅請求就可以即刻吐呢截,唔使等新連線。
// NEXT-TRACK-LATENCY 2026-08-12:256KB 曾經係「頭幾百KB」量級嘅估計,但實測
// (真 AVFoundation probe 打真 backend)發現 AVFoundation 對「呢個 asset 係咪
// playable」嘅判斷,唔止睇 moov(632 bytes 已經夠),仲會主動開多條 range
// 連線去攞遠超 256KB 嘅內容;仲揪出真正嘅根因(見 probe_run5.log/logproxy.log,
// scratchpad「4fa328cb」session)——AVFoundation 一定會另外開一條**尾巴** range
// 連線(例:5.78MB 嘅檔攞 bytes=4194304-5780700),用嚟讀 duration/index,4MB
// 頭截完全冚唔到呢條尾巴 range,呢條連線每次都要行冷路徑(對正呢次「換歌等
// 16s」嘅大部份時間)。而家索性:淨係一個 fetch 就攞盡呢首歌(絕大部份詩歌
// 3-8MB,封頂 12MB 已經覆蓋成首歌);萬一真係大過 cap,另外補攞返最尾一截,
// 令尾巴 range probe 都命中記憶體。
const WARM_CAP_BYTES = 12 * 1024 * 1024; // 12MB 封頂——大部份詩歌全首得 3-8MB,一次過攞晒成首歌
const TAIL_BYTES = 512 * 1024; // 511KB 尾巴,俾 cap 都唔夠嘅大檔一個安全網,冚 AVFoundation 嘅尾巴 range probe

// INSTRUMENTAL-CATEGORY-PLAN §6 P1 / §9 Phase 3b(Eric 2026-08-23 拍板:Q1=600
// 秒、Q2=(a) 細 head + 尾):上面 12MB cap 個底層假設係「一首詩歌 3-8MB」。純
// 音樂 tab 一出街,#739(57:58 ≈ 57MB)、#4820(25:48 ≈ 25MB)呢類 soaking 長
// 片就有咗高流量入口。長檔攞足 12MB 要 820KB/s 先趕得切 WARM_FETCH_TIMEOUT_MS,
// 而呢條 fetch 係喺 withWarmLock 全局串行隊入面 —— 一首長檔慢 fetch = 塞住後面
// 所有歌嘅 warm。長檔改攞 4MB(只需 273KB/s,15 秒內好穩)+ 照補 512KB 尾,
// 夠 AVFoundation 起播;中段行返冷路徑(佢本身一直都係咁播,唔會變差)。
const LONG_TRACK_SECONDS = 600; // 10 分鐘 —— 跟前端 3a 嘅 MAX_PREFETCH_SECONDS 同一條線
const LONG_WARM_CAP_BYTES = 4 * 1024 * 1024; // 長檔 head cap,夠起播就算

// "M:SS"(純分鐘制,62:30 = 62 分 30 秒)同 "H:MM:SS" 都收。parse 唔到回 null。
// 完全鏡住前端 audioPrefetch.js 嘅同名 helper(3a 嗰條閘),兩層同一個語意。
// ⚠️ 回 null = 「唔知」,唔等於「短」—— 見 warmBuffer() 入面點處理。
export function parseDurationSec(text) {
  if (typeof text === 'number' && Number.isFinite(text)) return text > 0 ? text : null;
  if (typeof text !== 'string') return null;
  const parts = text.trim().split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let sec = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    sec = sec * 60 + Number(p);
  }
  return sec > 0 ? sec : null;
}

// NEXT-TRACK-LATENCY 2026-08-12 追加(Opus 5 驗收 punch list):3 分鐘 TTL 太短
// ——warm() 喺 App.js 一開波/換歌就即刻叫,但用戶真正撳到「下一首」可能係幾
// 分鐘之後(聽緊成首歌先轉),舊 TTL 好多時等唔切就過期,變返冷路徑。加長到
// 25 分鐘,俾夠晒 lead time,對記憶體嘅代價由下面嘅 LRU 上限頂住。
const BUFFER_TTL_MS = 25 * 60 * 1000; // ⚠️ 紅線:呢個數 W1 唔准郁(見 §1.3)
// STARTUP-ROOTFIX-EXEC-BC-20260831 §1 W1:8 格對 6,400 首庫嚟講細得誇張(App
// 自己個預載器一開機就抽 5 首、加 skip cascade,一輪就洗清)。實測證實嘅平
// 槓桿:唯一一次串流成功嘅 attempt 亦係唯一一次 backend 由記憶體派貨(§0)。
// 由 8 → 40 格,並且加返總字節閘(見下面 MAX_BUFFER_TOTAL_BYTES)—— 純數格
// 冇預算(8 格可以係 8×3MB 都可以係 8×12MB,差 4 倍),雙閘先真係鎖得住尖峰
// 記憶體。40/256MB 呢兩個數已經用真實 backend 度過 RSS(落 patch 前後 + 塞滿
// buffer 之後),量出嚟嘅結果同覆核紀律見 STARTUP-ROOTFIX-EXEC-BC 交付報告。
const MAX_BUFFER_ENTRIES = 40;
// 雙閘嘅第二條:總字節數上限。單靠格數冇預算——短歌 3MB、長檔 head 4MB、
// 短講/短歌埋單都可能細過 1MB,40 格喺最壞情況(全部撞 12MB WARM_CAP_BYTES
// 上限)先至等於 480MB,但實測絕大部份詩歌 3-8MB,真實尖峰遠低於呢個數。
// 呢個閘保證即使 40 格全部係大檔,都唔會無底洞噉食記憶體。
// BACKEND-CACHE-FIX-EXEC-20260831 §1:256MB → 128MB。實測 `/api/audio/cache/
// warm-stats` 穩態 13 格/59MB/RSS ~151MB(2026-08-31 量,同 STARTUP-ROOTFIX-
// EXEC-BC 交付報告嘅 13格/59MB/RSS141MB 基本吻合,呢部 Mac 一直都有呢個穩態
// 特徵),而 `vm.swapusage` 同一刻仲用緊 3.74GB/5GB——記憶體壓力持續存在。
// 128MB 對住 59MB 實測穩態仍然有 ~2.2× headroom,W4 加嘅背景 rescue warm
// (見 routes/stream.js)最多都係再加返 40 格入面嘅幾格,唔會單憑呢個改動就
// 撞到呢條新上限。
const MAX_BUFFER_TOTAL_BYTES = 128 * 1024 * 1024; // 128MB
const bufferCache = new Map(); // youtubeId -> { url, buf, tailBuf, tailOffset, totalLength, contentType, expiresAt }
let bufferCacheTotalBytes = 0; // touchBufferEntry/evictBufferCacheOverflow 維護,唔喺其他地方直接改

// ── FIRST-TRACK-STEP01-EXEC-20260907 §2 N5:熱池保底(pinned)────────────
// `pinnedIds` = 一組 youtubeId,俾 `evictBufferCacheOverflow()` 跳過唔踢。
// 呢個模組本身**唔識揀邊啲 id 熱門**(冇 DB、冇 hotIds.js 依賴,避免整多一
// 條循環/交叉 import——同 opsMetrics.js sampler 果句「避免反過來 import
// resolveAudio.js」係同一條紀律)。真正嘅揀法(`lib/hotIds.js` 24h 滾動
// 熱門 + DB id→youtube_id 對應)由 server.js 定期(30 分鐘)算好,經
// `setPinnedIds()` 灌落嚟——呢度淨係負責「俾咗名單就唔踢」呢個純粹嘅
// 記憶體管理決定。
//
// 記憶體預算(執行單原文數字):pinned 入池一律 head-only(`LONG_WARM_CAP_
// BYTES` 4MB,見 warmBuffer() 入面),pinned 總數硬 clamp 喺
// `128MB(MAX_BUFFER_TOTAL_BYTES)的一半 ÷ 4MB` = 16 個,防 caller(理論上
// 應該傳 12 個)傳漏咗上限都唔會爆錶——12×4MB=48MB,喺 64MB 嘅一半閘之內。
//
// FIRST-TRACK-STEP01-OPUS-20260907 P1-3——上面呢個「16×4MB=64MB」淨係
// PINNED_MAX_COUNT(個數)嘅算術,冇任何代碼真正逼住成個 pinned 集合嘅
// **總 bytes**唔准超過 64MB。Opus 實測拆到兩條缺口:(a) `adoptStreamedHead()`
// (真播放順手 tee 入池嗰條**主**路)完全冇理 pinnedIds,可以帶成隻
// `WARM_CAP_BYTES`(12MB)head 入池;(b) `warmBuffer()` 喺 pin 之前已經
// 用 12MB cap 入咗池嘅 entry,pin 落嚟嗰刻冇被追溯裁剪,一世留喺 12MB。
// 兩條都已經修(見 `adoptStreamedHead()`/`setPinnedIds()`),但呢度仲加多
// 一條硬閘做保險絲:`evictBufferCacheOverflow()` 入面實測 pinned 總 bytes,
// 超咗 `PINNED_TOTAL_CAP_BYTES` 就 unpin 最舊嗰個(等佢下一輪可以正常俾
// LRU 踢),先至再行返原本嘅格數/總字節 eviction loop——三條路一齊守住
// 「pinned 唔准食晒成個 128MB 閘」呢個保證,唔淨係靠個數上限嘅算術。
let pinnedIds = new Set();
const PINNED_MAX_COUNT = Math.floor((MAX_BUFFER_TOTAL_BYTES / 2) / LONG_WARM_CAP_BYTES); // = 16
const PINNED_TOTAL_CAP_BYTES = Math.floor(MAX_BUFFER_TOTAL_BYTES / 2); // = 64MB(執行單原文數字)

function entryByteSize(entry) {
  if (!entry) return 0;
  return (entry.buf ? entry.buf.length : 0) + (entry.tailBuf ? entry.tailBuf.length : 0);
}

function touchBufferEntry(youtubeId, entry) {
  const existing = bufferCache.get(youtubeId);
  if (existing) bufferCacheTotalBytes -= entryByteSize(existing);
  bufferCache.delete(youtubeId);
  bufferCache.set(youtubeId, entry);
  bufferCacheTotalBytes += entryByteSize(entry);
}

// P1-3(b)——`setPinnedIds()` 灌入新名單嗰刻,對已經喺 bufferCache 入面、
// 但大過 `LONG_WARM_CAP_BYTES`(4MB)cap 嘅 entry 即刻裁剪(唔係「唔 pin
// 佢」):揀裁剪而唔係揀跳過唔 pin,理由——pinned 嘅存在意義係「呢首熱門
// 歌唔准俾冷門歌擠走」,寧願淨係保住個 4MB head 都好過完全冇保底(4MB 已
// 經夠 AVFoundation 起播,warmBuffer() 對新入池嘅 pinned entry 本身都係
// 用同一個 cap)。裁剪掉尾巴(tailBuf/tailOffset 對嘅係原本嘅完整檔案
// offset,截短咗個 head 之後呢兩個字段唔再準,清埋佢——中段續播行返冷
// 路徑,可接受)。用 `touchBufferEntry()` 入嚟做,四條記帳路徑(warm入/
// adopt入/evict出/呢度嘅 pin裁剪)全部經同一個「先扣舊、後加新」嘅函式,
// `bufferCacheTotalBytes` 唔會有第二份唔一致嘅算法。
function truncateEntryForPin(youtubeId) {
  const entry = bufferCache.get(youtubeId);
  if (!entry || !entry.buf || entry.buf.length <= LONG_WARM_CAP_BYTES) return;
  touchBufferEntry(youtubeId, {
    ...entry,
    // Opus2 P1:subarray 係 view,唔 copy,真記憶體一個 byte 都唔慳——要 Buffer.from copy。
    buf: Buffer.from(entry.buf.subarray(0, LONG_WARM_CAP_BYTES)),
    tailBuf: null,
    tailOffset: null,
  });
}

// 俾 server.js 嘅定期 refresh(每 30 分鐘)call。純設值,唔做任何網絡/DB
// 嘢——呢個模組保持「淨係識 resolve+buffer」嘅單一職責。
export function setPinnedIds(youtubeIds) {
  const arr = Array.isArray(youtubeIds) ? youtubeIds.filter((x) => typeof x === 'string' && x).slice(0, PINNED_MAX_COUNT) : [];
  pinnedIds = new Set(arr);
  for (const id of arr) truncateEntryForPin(id);
}

// 俾 opsMetrics gauge / harness 讀,純觀測。
export function getPinnedIds() {
  return new Set(pinnedIds);
}

// P1-3(c)——pinned entry 合共食緊幾多 bytes(唔理呢個 id 而家有冇入池,
// 純粹掃 bufferCache 入面同時喺 pinnedIds 嘅 entry 加埋佢哋嘅
// entryByteSize)。俾下面 evictBufferCacheOverflow() 同 getBufferCacheStats()
// 用,純讀。
function pinnedTotalBytes() {
  let total = 0;
  for (const [key, entry] of bufferCache) {
    if (pinnedIds.has(key)) total += entryByteSize(entry);
  }
  return total;
}

// P1-3(c)——unpin「最舊」嗰個 pinned entry(bufferCache Map 插入/touch 順序
// = LRU 順序,第一個「入面有 entry 又係 pinned」嘅 key 就係最舊)。淨係
// unpin(剷走 pinnedIds 呢個「唔准踢」標籤),唔直接刪 entry——刪唔刪、
// 幾時刪留返俾下面正常嘅 LRU eviction loop 決定,呢度只負責解除保護。
function unpinOldestPinned() {
  for (const key of bufferCache.keys()) {
    if (pinnedIds.has(key)) { pinnedIds.delete(key); return key; }
  }
  return null;
}

// 雙閘:格數 OR 總字節數,兩個任何一個超咗就踢最舊(Map 插入順序 = LRU 順序,
// 同 touchBufferEntry 嘅「攞中/寫入都搬去尾」配合)。
// N5:揀「最舊」嗰陣跳過 pinned entry——揾第一個唔喺 `pinnedIds` 入面嘅
// key 先踢。
// FIRST-TRACK-STEP01-FIX-20260907 #3(c)——之前呢個 while loop 對 pinned
// entry 全面豁免,冇任何嘢逼住 pinned 總 bytes 唔准超過 `PINNED_TOTAL_CAP_
// BYTES`(64MB)——理論上 PINNED_MAX_COUNT×LONG_WARM_CAP_BYTES=64MB 啱啱貼
// 頂閘,但 warmBuffer()/adoptStreamedHead() 嘅尾巴補攞(`fetchTailBuf`)
// 對 pinned entry 一樣會加多 ≤512KB,16 個就係 +8MB,實測足以撞穿 64MB。
// 而家喺原本嘅 eviction loop 之前加一個獨立嘅 while:pinned 總 bytes 超咗
// 就 unpin 最舊嗰個,等佢喺下面嘅正常 loop 可以被當普通 entry 踢走,直至
// 冇更多 pinned 可以 unpin(`unpinOldestPinned()` 回 null)先停手。
function evictBufferCacheOverflow() {
  while (pinnedTotalBytes() > PINNED_TOTAL_CAP_BYTES) {
    if (unpinOldestPinned() === null) break;
  }
  while (bufferCache.size > MAX_BUFFER_ENTRIES || bufferCacheTotalBytes > MAX_BUFFER_TOTAL_BYTES) {
    let victimKey;
    for (const key of bufferCache.keys()) {
      if (!pinnedIds.has(key)) { victimKey = key; break; }
    }
    if (victimKey === undefined) break;
    const victim = bufferCache.get(victimKey);
    bufferCacheTotalBytes -= entryByteSize(victim);
    bufferCache.delete(victimKey);
  }
}

// ── VPN 頻寬爭用止血:全局序列化 warmBuffer 嘅實際 fetch ──────────────
// NEXT-TRACK-LATENCY punch list 第4點:換歌一刻/開 App 一刻,前後可以有多個
// `/warm` POST 疊埋一齊到(開機「繼續收聽」+「今日為你預備」兩組各暖3首、
// 換歌又觸發新一組),每個 warmBuffer() call 而家會扯成首歌(至多 12MB)—
// 完全平行嘅話 backend↔googlevideo 條 VPN link 一次過要扛幾條 12MB 連線,
// 同「而家正播緊嗰首」爭緊同一條頻寬。單一 /warm request 入面本身已經係
// sequential for-loop(見 routes/stream.js),但唔同 request 之間冇隔離。
// 呢度加一條全局隊列,確保**成個 process 入面同一時間淨係得一個 warmBuffer
// fetch 真正喺度扯緊 bytes**,唔理幾多個 /warm call 疊埋嚟都好——純粹減低
// peak 併發,唔改任何暖法本身。
let warmQueueTail = Promise.resolve();
function withWarmLock(fn) {
  const run = warmQueueTail.then(fn, fn);
  warmQueueTail = run.then(() => {}, () => {});
  return run;
}

// url 由呼叫方(warm 路由)傳入,一定係 resolveAudioUrl/preVerifyUrl 啱啱拎到嗰條——
// 存埋佢係為咗喺 getBufferedChunk() 度可以核對「而家播放請求攞到嘅 url 係咪
// 同warm嗰陣一樣」,唔一樣就唔用(避免罕見情況下 URL 被 bust 重 resolve 換咗
// 唔同 format/itag,叉埋舊 buffer 落新 stream 會爛檔)。
// LOCKSCREEN-FREEZE-LOAD-STALL-HARDENING(2026-08-13,Eric假設查證後追加)——
// id=6/id=44兩單真.凍結事件,查落原始log都喺轉歌後嗰15-25秒窗口撞到YouTube
// 403(見STREAM-LOCKSCREEN-FREEZE-OPUS5-2026-08-13.md §3)。之前呢個head-fetch
// 一撞非2xx就直接放棄、靜靜哋行返冷路徑("熱身失敗唔緊要")——但warmBuffer()
// 通常喺client真正播到嗰首歌之前幾分鐘/幾首歌就已經call緊(§3b滾動預熱),
// 呢個階段完全冇用戶等緊,加一次retry零代價,可以攔截住呢種一次性403,等
// client真正播到嗰陣呢首歌已經係暖㗎。唔喺呢度加無限重試/長backoff——單次
// 短delay就夠(呢層本身已經有前置嘅429全局冷卻,唔會同嗰層打交)。
// BATCH5 §7.3-A:尾巴補攞邏輯抽做共用 helper,warmBuffer 同 adoptStreamedHead
// 兩邊共用,唔抄第二份。headLen 係已經有幾多 bytes 喺手(head buf 嘅長度)——
// 細過 totalLength 先值得補攞;唔值得補(headLen 已經冚晒或者冇 totalLength)
// 就直接 return null。
// BATCH7 B7-5:兩個 warm-lock fetch 冧接冇 timeout/AbortSignal——一條 hang
// 住嘅 googlevideo 連線會塞住成個 withWarmLock 隊(每個排隊緊嘅 closure 揸住
// 幾個 MB headBuf 唔放),15s 夠成首詩歌用嘅 range 完成,長過就當佢死咗
// (SECOND-PASS-REVIEW-20260820.md b2)。
const WARM_FETCH_TIMEOUT_MS = 15000;
// On ~106-131 KB/s VPN link, 12MB takes ~96s > 15s timeout (causing 100% timeout
// + 30s VPN pipe starvation). 1MB (~65s of 128kbps m4a) completes in ~7.5s when
// idle and aborts in <1ms if foreground playback starts.
const BG_WARM_HEAD_BYTES = 1024 * 1024;

async function fetchTailBuf(url, totalLength, headLen, meta = {}) {
  if (!totalLength || headLen >= totalLength || isForegroundMediaActive()) return null;
  try {
    const tailStart = Math.max(headLen, totalLength - TAIL_BYTES);
    return await runWithPreemptibleBgSignal(WARM_FETCH_TIMEOUT_MS, async (signal) => {
      const tr = await traceUpstreamMedia(
        { source: 'warm-tail', ...meta },
        fetch,
        url,
        {
          method: 'GET',
          headers: { Range: `bytes=${tailStart}-${totalLength - 1}` },
          signal,
        }
      );
      if (tr.status === 200 || tr.status === 206) {
        return { tailBuf: Buffer.from(await tr.arrayBuffer()), tailOffset: tailStart };
      }
      try { await tr.body?.cancel?.(); } catch (_) {}
      return null;
    });
  } catch (_) { /* 尾巴攞唔到或被前台搶佔唔緊要,頭截照用 */ }
  return null;
}

async function fetchHeadPreemptible(url, capBytes = BG_WARM_HEAD_BYTES, meta = {}) {
  if (isForegroundMediaActive()) return null;
  try {
    return await runWithPreemptibleBgSignal(WARM_FETCH_TIMEOUT_MS, async (signal) => {
      const r = await traceUpstreamMedia(
        { source: 'warm-head', ...meta, retry: false, retryAttempt: 0 },
        fetch,
        url,
        {
          method: 'GET',
          headers: { Range: `bytes=0-${capBytes - 1}` },
          signal,
        }
      );
      if (r.status === 200 || r.status === 206) {
        const buf = Buffer.from(await r.arrayBuffer());
        return { r, buf };
      }
      try { await r.body?.cancel?.(); } catch (_) {}
      return null;
    });
  } catch (_) {
    return null;
  }
}

// Phase 3b:durationSec 由 caller(routes/stream.js 個 POST /warm,佢本身已經
// 逐個 id 打 DB)傳入。傳 null / 唔傳 = 「唔知長度」→ 照舊行 12MB cap ——「唔
// 知」唔可以當長檔處理,否則一批 duration 係 NULL 嘅普通短歌會無端端只 warm
// 到 4MB(同前端 3a 嗰條閘同一個保守方向)。
// BUILD17-FIX-EXEC-20260831 §2-1:`onDequeue` 係可選嘅第四個參數——喺
// withWarmLock 個隊排到呢個 call、真正開始 fetch 之前果一刻 fire 一次,
// 俾 caller(stream.js W4 rescue)可以拆返「排隊等咗幾耐」(queueMs)同
// 「真正 fetch 使咗幾耐」(fetchMs)。冇傳就乜都唔做,對現有 caller
// (routes/stream.js:180 POST /warm)零行為改動。
export async function warmBuffer(youtubeId, url, durationSec = null, onDequeue = null) {
  return withWarmLock(async () => {
    if (typeof onDequeue === 'function') { try { onDequeue(); } catch (_) {} }
    if (isForegroundMediaActive()) return;
    try {
      const capBytes = BG_WARM_HEAD_BYTES;
      const meta = { youtubeId, ytdlp: getResolveMeta(youtubeId) };
      const resHead = await fetchHeadPreemptible(url, capBytes, meta);
      if (!resHead) return;
      const { r, buf } = resHead;
      // STREAM-MIDTRACK-SILENCE-ROOTCAUSE-2026-08-12:呢截頭一定包住成個
      // moov(mvhd/tkhd/mdhd 實測喺 632 bytes 之內),喺存入 cache 之前就地修好,
      // 之後 getBufferedChunk() 攞返嚟嘅永遠係已修版本,唔使逐次 stream.js 補。
      try { zeroFragmentedMp4Durations(buf); } catch (_) {}
      let totalLength = null;
      const cr = r.headers.get('content-range'); // "bytes 0-12582911/12345678"
      const m = cr && /\/(\d+)$/.exec(cr);
      if (m) totalLength = Number(m[1]);
      else {
        const cl = r.headers.get('content-length'); // 全首歌細過 cap,直接 200 —— 呢個 fetch 已經係成首歌
        if (cl) totalLength = Number(cl);
      }

      // 檔案大過 12MB cap,頭截冚唔到尾——補攞返最後 TAIL_BYTES,俾
      // AVFoundation 嘅尾巴 range probe(讀 duration/index)都有得命中記憶體。
      // 呢個 fetch 都排喺同一個 warm lock 入面,唔會加多一條*同時*嘅連線。
      const tail = await fetchTailBuf(url, totalLength, buf.length, meta);
      const tailBuf = tail ? tail.tailBuf : null;
      const tailOffset = tail ? tail.tailOffset : null;

      touchBufferEntry(youtubeId, {
        url,
        buf,
        tailBuf,
        tailOffset,
        totalLength,
        contentType: r.headers.get('content-type') || null,
        expiresAt: Date.now() + BUFFER_TTL_MS,
      });
      evictBufferCacheOverflow();
    } catch (_) { /* 熱身失敗唔緊要,行返冷路徑 */ }
  });
}

export function getBufferedChunk(youtubeId, url) {
  const c = bufferCache.get(youtubeId);
  if (!c) return null;
  // BACKEND-CACHE-FIX-EXEC-20260831 §1 W3:呢度以前直接 `bufferCache.delete()`,
  // 冇扣返 `bufferCacheTotalBytes`(:419 註釋自己都寫住總字節數唔准喺呢度以外
  // 直接改)。expiresAt 過期/url 唔match 呢兩條路每次 getBufferedChunk() miss
  // 都會行到,長期運作落嚟 phantom bytes 只會加唔會減,總字節數最終會遠超實際
  // Map 入面嘅內容,令 evictBufferCacheOverflow() 嘅字節閘形同虛設(格數閘
  // 仲頂住,但字節預算個保證失效)。改用 evictBufferedChunk() ——佢本身已經
  // 有齊「扣字節 + delete」兩步,同 evictBufferCacheOverflow()/touchBufferEntry
  // 用緊嘅同一套記帳邏輯,唔會再有第二份重複代碼分岔。
  if (c.expiresAt <= Date.now() || c.url !== url) { evictBufferedChunk(youtubeId); return null; }
  // INSTRUMENTAL-CATEGORY-PLAN §6 P1(Eric 2026-08-23 拍板 Q3①):BUFFER_TTL_MS
  // = 25 分鐘 < 長檔嘅播放長度(#739 = 57:58)—— 播到中段佢個 entry 已經自己
  // 過期,之後連頭截都命中唔到。命中就刷新 TTL(touch-on-hit):有人真係用緊
  // 嘅 entry 唔應該淨係因為夠鐘就被剷。正確性唔係靠 TTL 撐 —— 上面嘅 url-match
  // 同 evictBufferedChunk() 先係安全網;記憶體上限有 MAX_BUFFER_ENTRIES 個 LRU 頂住。
  c.expiresAt = Date.now() + BUFFER_TTL_MS;
  touchBufferEntry(youtubeId, c); // LRU:攞中就搬去最新
  return c;
}

// BATCH7 B7-3:stream.js fast-path 送咗 buffered 頭截之後,續播(補剩低部分)
// fetch 失敗(例如 403 風暴)嗰陣要踢走呢個 entry——唔係 client retry 會一直
// 命中同一截 buffered head,先送 206 再喺 buffer 之外撞返同一條死 URL,
// 永遠跌唔落冷路徑嘅 backoff→bustCache→re-resolve 自癒鏈,要等 25 分鐘 TTL
// 過先甩身(SECOND-PASS-REVIEW-20260820.md §3.3)。
export function evictBufferedChunk(youtubeId) {
  const existing = bufferCache.get(youtubeId);
  if (existing) bufferCacheTotalBytes -= entryByteSize(existing);
  bufferCache.delete(youtubeId);
}

// W1 觀測:俾 opsMetrics sampler 讀,量返而家 bufferCache 實際食緊幾多格/幾多
// bytes(唔係 cache.size 嗰個 URL cache)。純讀,唔改任何行為。
// N5:加返 `pinned` count(而家有幾多個 id 受保底保護——唔等於呢啲 id
// 一定已經入咗 bufferCache,`pinnedIds` 純粹係「唔准踢」名單本身)。
// FIRST-TRACK-STEP01-FIX-20260907 #3(d)——加返 `pinnedBytes`(pinned entry
// 合共實際食緊幾多 bytes,唔淨係個數),俾 harness 直接斷言 P1-3 嗰條
// 「pinned 總 bytes ≤64MB」修好咗未,亦俾 production 監察「totalBytes 長
// 期貼住 128MB 而 pinned 又高」呢個 Opus 報告點名嘅病徵。
export function getBufferCacheStats() {
  return { entries: bufferCache.size, totalBytes: bufferCacheTotalBytes, pinned: pinnedIds.size, pinnedBytes: pinnedTotalBytes() };
}

// BATCH5 §7.3-A:冷路徑 stream 順手收落嚟嘅頭截,採納入 bufferCache(tee)。
// buf 必須由 byte 0 開始(caller 保證)。同 warmBuffer 共用 tail 補攞邏輯,
// 用同一個 withWarmLock 排隊(唔會加多一條*同時*嘅 tail-fetch 連線,同
// warmBuffer/其他 tee 一齊排喺 VPN 頻寬止血隊入面)。
export async function adoptStreamedHead(youtubeId, url, buf, totalLength, contentType) {
  return withWarmLock(async () => {
    try {
      // FIRST-TRACK-STEP01-FIX-20260907 #3(a)(Opus P1-3 主缺口修正)——
      // 「真播放順手 tee」係熱門歌入池嘅**主**路徑,之前完全冇理 pinnedIds,
      // 可以帶成隻 `WARM_CAP_BYTES`(12MB)head 入池,同 warmBuffer() 對
      // pinned id 已經做緊嘅 4MB head-only cap 唔一致——Opus 實測正正係
      // 呢條路徑令 16 個 pinned entry 冧到 120MB。截喺任何長度比較之前,
      // 令下面「新 buf 冇長過現存嗰個就跳過」嗰個 guard 都係對住截完之後
      // 嘅長度比,唔會因為截短咗反而誤判做「更短」而錯誤跳過真正嘅更新。
      const isPinned = pinnedIds.has(youtubeId);
      // Opus2 P1:同上,裁剪要真 copy,否則 12MB 底層 ArrayBuffer 照霸住。
      const cappedBuf = (isPinned && buf.length > LONG_WARM_CAP_BYTES) ? Buffer.from(buf.subarray(0, LONG_WARM_CAP_BYTES)) : buf;
      // 已經有同 url 嘅未過期 entry,新嚟嘅冇長過佢就唔好蓋——BATCH7 B7-4:
      // 舊 guard 淨係睇「有冇 entry」,唔睇長度,令「最快完成嗰條 tee 永久
      // 贏」:AVFoundation 冷開常見一條 1MB probe 最先完成,佢個 1MB stub
      // 就霸住成個 25 分鐘 TTL,之後嚟緊嘅完整 12MB head 全部被呢句擋咗
      // (SECOND-PASS-REVIEW-20260820.md b1)。改成:淨係新 buf 冇長過現存
      // 嗰個先跳過,等真正大嘅 head 有機會蓋返個 stub。
      const existing = bufferCache.get(youtubeId);
      if (existing && existing.expiresAt > Date.now() && existing.url === url && cappedBuf.length <= existing.buf.length) return;
      try { zeroFragmentedMp4Durations(cappedBuf); } catch (_) {}
      // BATCH6 C1:B2 同款「有人聽緊就讓路」——head 係正播 stream 順手抄嘅,零
      // 額外頻寬,照 adopt;補尾巴係額外一條 upstream 連線,聽緊就跳過(entry
      // tail-less 係合法狀態,尾巴 range 行返冷路徑;之後 /warm 嘅 warmBuffer
      // 會無條件蓋寫補完整)。喺 lock 入面執行嗰刻先 check,唔係入隊嗰刻。
      // ⚠️ pinned id 呢度冇額外攔尾巴——同 warmBuffer() 一致(佢對 pinned
      // 都係無條件補尾),頭 4MB cap 已經係 Opus 揪出嗰個主缺口。
      const tail = (totalLength && cappedBuf.length < totalLength && !anyStreaming())
        ? await fetchTailBuf(url, totalLength, cappedBuf.length, { youtubeId, ytdlp: getResolveMeta(youtubeId) })
        : null;
      touchBufferEntry(youtubeId, {
        url,
        buf: cappedBuf,
        tailBuf: tail ? tail.tailBuf : null,
        tailOffset: tail ? tail.tailOffset : null,
        totalLength,
        contentType: contentType || null,
        expiresAt: Date.now() + BUFFER_TTL_MS,
      });
      evictBufferCacheOverflow();
    } catch (_) { /* tee 收集失敗唔緊要,下次冷路徑再嚟 */ }
  });
}

export { cache, failCache, FAIL_TTL_MS, FAIL_TTL_PLAYBACK_MS, WARM_CAP_BYTES };
