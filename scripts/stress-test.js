#!/usr/bin/env node
'use strict';

/**
 * oulo Production-Safe REAL Video Watching Stress Test (~2 min stepped ramp)
 *
 * - Zero external dependencies (pure Node.js 18+/20+/22+ built-ins)
 * - Every virtual viewer ACTUALLY WATCHES a real HLS/MP4 video stream through
 *   the server's real playback pipeline (/api/z01/resolve -> /api/stream-proxy
 *   M3U8 master/variant rewrite + real binary .ts/.mp4 segment downloads at 1x speed)
 *   AND stays in private Watch Party rooms (isPublic: false) with Socket.IO sync!
 * - Measures real video rebuffer/stall rate ("фризы видео"), total live video bandwidth
 *   (Mbps), segment download p95, HTTP p95, Socket.IO sync RTT p95, and CPU%
 * - Production circuit breaker stops ramp-up before overloading live users
 * - Guaranteed cleanup (including on Ctrl+C / SIGTERM): aborts all active video
 *   streams, closes all private test rooms, deletes every created test user from DB,
 *   and verifies 0 test users & 0 test rooms remain
 *
 * Usage:
 *   node scripts/stress-test.js
 *   node scripts/stress-test.js --url=http://127.0.0.1:3000 --quality=1080p --duration=120
 *   node scripts/stress-test.js --quality=720p --steps=5,15,30,50,80,120,180,250
 *   node scripts/stress-test.js --stream-url=https://example.com/movie/index.m3u8
 *   node scripts/stress-test.js --real-movie
 *   node scripts/stress-test.js --cleanup-only
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { performance } = require('perf_hooks');

// ================= CLI ARGUMENTS =================

function parseArgs(argv) {
  const args = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq === -1) {
      args[raw.slice(2)] = true;
    } else {
      args[raw.slice(2, eq)] = raw.slice(eq + 1);
    }
  }
  return args;
}

const CLI = parseArgs(process.argv.slice(2));
const BASE_URL = String(CLI.url || process.env.STRESS_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const DURATION_SEC = Math.max(15, Math.min(600, Number(CLI.duration || 120)));
const ROOM_SIZE = Math.max(1, Math.min(50, Number(CLI['room-size'] || 4)));
const QUALITY = String(CLI.quality || '1080p').trim();
const CUSTOM_STREAM_URL = String(CLI['stream-url'] || '').trim();
const USE_REAL_MOVIE = Boolean(CLI['real-movie']);
const MOVIE_ID = String(CLI['movie-id'] || '550').trim();

const MAX_HTTP_P95_MS = Math.max(50, Number(CLI['max-http-p95'] || 250));
const MAX_WS_P95_MS = Math.max(30, Number(CLI['max-ws-p95'] || 150));
const MAX_ERR_PCT = Math.max(0.1, Number(CLI['max-err'] || 1.0));
const MAX_STALL_PCT = Math.max(0.1, Number(CLI['max-stall'] || 1.0));

const ABORT_HTTP_P95_MS = Math.max(MAX_HTTP_P95_MS * 2, Number(CLI['abort-http-p95'] || 1500));
const ABORT_WS_P95_MS = Math.max(MAX_WS_P95_MS * 2, Number(CLI['abort-ws-p95'] || 1000));
const ABORT_ERR_PCT = Math.max(5, Number(CLI['abort-err'] || 15));
const ABORT_STALL_PCT = Math.max(5, Number(CLI['abort-stall'] || 20));
const CLEANUP_ONLY = Boolean(CLI['cleanup-only']);

const FALLBACK_HLS_STREAMS = [
  'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8'
];

const DEFAULT_STEPS = [5, 10, 20, 35, 50, 75, 100, 150, 200, 300, 400, 500];
const STEPS = CLI.steps
  ? String(CLI.steps)
      .split(',')
      .map(s => parseInt(s.trim(), 10))
      .filter(n => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b)
  : DEFAULT_STEPS;

if (!STEPS.length) {
  console.error('Ошибка: неверный список --steps (пример: --steps=5,15,30,50,100)');
  process.exit(1);
}

// ================= ADMIN KEY RESOLUTION =================

function resolveAdminKey() {
  if (CLI['admin-key']) return String(CLI['admin-key']).trim();
  if (process.env.ADMIN_KEY) return String(process.env.ADMIN_KEY).trim();

  const roots = [process.cwd(), path.resolve(__dirname, '..')];
  for (const root of roots) {
    const envPath = path.join(root, '.env');
    if (fs.existsSync(envPath)) {
      try {
        const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const m = line.match(/^\s*ADMIN_KEY\s*=\s*(.+?)\s*$/);
          if (m && m[1]) {
            return m[1].replace(/^['"]|['"]$/g, '').trim();
          }
        }
      } catch {}
    }
    const keyFile = path.join(root, 'data', '.admin_key');
    if (fs.existsSync(keyFile)) {
      try {
        const val = fs.readFileSync(keyFile, 'utf8').trim();
        if (val) return val;
      } catch {}
    }
  }
  return '';
}

const ADMIN_KEY = resolveAdminKey();
if (!ADMIN_KEY) {
  console.error('Ошибка: не найден ADMIN_KEY.');
  console.error('Запустите скрипт из папки ~/rave-sync (где лежит data/.admin_key или .env),');
  console.error('либо передайте ключ явно: --admin-key=ВАШ_КЛЮЧ');
  process.exit(1);
}

// ================= HTTP & STREAMING HELPERS =================

const parsedBase = new URL(BASE_URL);
const isHttps = parsedBase.protocol === 'https:';
const httpAgent = new (isHttps ? https.Agent : http.Agent)({
  keepAlive: true,
  maxSockets: 1024,
  keepAliveMsecs: 15000
});

const activeStreamReqs = new Set();

function syntheticIpFor(index) {
  const third = Math.floor(index / 250) % 250;
  const fourth = (index % 250) + 1;
  return `198.51.${third}.${fourth}`;
}

function httpRequest(method, urlPath, { headers = {}, body = null, timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const reqHeaders = {
      'User-Agent': 'oulo-stress-test/2.0',
      'Accept': 'application/json, text/html, */*',
      ...headers
    };
    if (payload !== null) {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const transport = isHttps ? https : http;
    const req = transport.request(
      {
        protocol: parsedBase.protocol,
        hostname: parsedBase.hostname,
        port: parsedBase.port || (isHttps ? 443 : 80),
        path: urlPath,
        method,
        headers: reqHeaders,
        agent: httpAgent,
        rejectUnauthorized: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const ms = performance.now() - started;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, ms, text, json, headers: res.headers });
        });
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`HTTP timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.on('close', () => clearTimeout(timer));

    if (payload !== null) req.write(payload);
    req.end();
  });
}

// Streams binary video bytes without buffering them in RAM (zero memory bloat at 500+ viewers)
const _wExtHttps = new https.Agent({ keepAlive: true, maxSockets: 2048, keepAliveMsecs: 10000 });
const _wExtHttp = new http.Agent({ keepAlive: true, maxSockets: 2048, keepAliveMsecs: 10000 });
function downloadVideoSegment(urlPath, { headers = {}, timeoutMs = 15000, onBytes = null, maxRedirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let ttfbMs = 0, totalBytes = 0, settled = false, currentReq = null, finalUrl = urlPath;
    const finish = (err, val) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (currentReq) activeStreamReqs.delete(currentReq);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => currentReq ? currentReq.destroy(new Error("Segment timeout")) : finish(new Error("Segment timeout")), timeoutMs);
    const doReq = (targetUrl, hops) => {
      if (settled) return; finalUrl = targetUrl;
      const isAbs = /^https?:\/\//i.test(targetUrl);
      let proto = parsedBase.protocol, host = parsedBase.hostname, useHttps = isHttps;
      let port = parsedBase.port || (isHttps ? 443 : 80), reqPath = targetUrl, agent = httpAgent;
      const reqHeaders = { "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36", "Accept": "*/*", ...headers };
      if (isAbs) {
        const u = new URL(targetUrl); proto = u.protocol; host = u.hostname; useHttps = u.protocol === "https:";
        port = u.port || (useHttps ? 443 : 80); reqPath = u.pathname + u.search;
        agent = useHttps ? _wExtHttps : _wExtHttp; delete reqHeaders["X-Forwarded-For"];
      }
      const req = (useHttps ? https : http).request({ protocol: proto, hostname: host, port, path: reqPath, method: "GET", headers: reqHeaders, agent, rejectUnauthorized: false }, (res) => {
        const code = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && hops > 0) {
          res.resume(); activeStreamReqs.delete(req);
          try { doReq(new URL(res.headers.location, isAbs ? targetUrl : BASE_URL + targetUrl).toString(), hops - 1); } catch (e) { finish(e); }
          return;
        }
        ttfbMs = performance.now() - started;
        res.on("data", (c) => { totalBytes += c.length; if (onBytes) onBytes(c.length); });
        res.on("end", () => finish(null, { status: code, bytes: totalBytes, ttfbMs, ms: performance.now() - started, finalUrl, headers: res.headers }));
        res.on("error", (err) => finish(err));
      });
      currentReq = req; activeStreamReqs.add(req); req.on("error", (err) => finish(err)); req.end();
    };
    doReq(urlPath, maxRedirects);
  });
}

// ================= REAL STREAM DISCOVERY & M3U8 PARSING =================

function parseM3u8Variants(text) {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue;
    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
    const height = resMatch ? parseInt(resMatch[2], 10) : 0;
    let url = '';
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j].trim();
      if (!next) continue;
      if (next.startsWith('#')) continue;
      url = next;
      break;
    }
    if (url) variants.push({ bandwidth, height, url });
  }
  return variants;
}

function parseM3u8Segments(text) {
  const lines = String(text || '').split(/\r?\n/);
  const segments = [];
  let nextDur = 6;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/#EXTINF:([0-9.]+)/);
      if (m) nextDur = Math.max(1, parseFloat(m[1]) || 6);
      continue;
    }
    if (line.startsWith('#')) continue;
    segments.push({ url: line, duration: nextDur });
    nextDur = 6;
  }
  return segments;
}

function pickVariantForQuality(variants, targetQuality) {
  if (!variants.length) return null;
  const sorted = variants.slice().sort((a, b) => (a.height || a.bandwidth) - (b.height || b.bandwidth));
  const wantH = parseInt(String(targetQuality || '1080').replace(/\D/g, ''), 10) || 1080;
  // Pick closest variant by height
  let best = sorted[sorted.length - 1];
  let bestDiff = Infinity;
  for (const v of sorted) {
    if (!v.height) continue;
    const diff = Math.abs(v.height - wantH);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = v;
    }
  }
  return best;
}

async function resolveRealMovieFromCatalog() {
  const movie = { id: Number(MOVIE_ID) || 550, title: 'Бойцовский клуб', original_title: 'Fight Club', year: '1999', serial: 0 };
  const srcRes = await httpRequest('POST', '/api/z01/sources', {
    body: { movie, lang: 'ru' },
    timeoutMs: 15000
  });
  if (srcRes.status !== 200 || !Array.isArray(srcRes.json?.sources)) {
    throw new Error(`Не удалось получить источники фильма (${srcRes.status})`);
  }
  const uid = srcRes.json.uid || '';
  const shown = srcRes.json.sources.filter(s => s && s.url && s.show);
  for (const s of shown.slice(0, 5)) {
    try {
      const bal = await httpRequest('POST', '/api/z01/balancer', {
        body: { url: s.url, movie: srcRes.json.movie || movie, uid },
        timeoutMs: 12000
      });
      const vid = Array.isArray(bal.json?.videos) ? bal.json.videos[0] : null;
      if (!vid || !vid.url) continue;
      const resv = await httpRequest('POST', '/api/z01/resolve', {
        body: { url: vid.url, method: vid.method || 'play', headers: vid.headers, qualities: vid.qualities, uid },
        timeoutMs: 15000
      });
      if (resv.status === 200 && resv.json?.proxyUrl) {
        return {
          label: `${s.name || s.key} (${vid.quality || QUALITY})`,
          streamType: resv.json.streamType || 'hls',
          proxyUrl: resv.json.proxyUrl,
          workerUrl: resv.json.workerUrl || "",
          rawUrl: resv.json.url || ''
        };
      }
    } catch {}
  }
  throw new Error('Не удалось извлечь рабочий видеопоток из каталога');
}

async function preparePlayableStream() {
  let resolved = null;

  if (USE_REAL_MOVIE) {
    console.log(`[Видео] Извлекаю реальный фильм (TMDB #${MOVIE_ID}) через /api/z01/...`);
    resolved = await resolveRealMovieFromCatalog();
  } else {
    const candidates = CUSTOM_STREAM_URL ? [CUSTOM_STREAM_URL] : FALLBACK_HLS_STREAMS;
    let lastErr = '';
    for (const candidateUrl of candidates) {
      try {
        const resv = await httpRequest('POST', '/api/z01/resolve', {
          body: { url: candidateUrl, method: 'play' },
          timeoutMs: 15000
        });
        if (resv.status === 200 && resv.json?.proxyUrl) {
          resolved = {
            label: CUSTOM_STREAM_URL ? 'Custom Stream' : `HLS Benchmark (${QUALITY})`,
            streamType: resv.json.streamType || 'hls',
            proxyUrl: resv.json.proxyUrl,
            rawUrl: candidateUrl
          };
          break;
        }
        lastErr = `HTTP ${resv.status}: ${resv.json?.error || resv.text.slice(0, 80)}`;
      } catch (e) {
        lastErr = e.message;
      }
    }
    if (!resolved) {
      throw new Error(`Не удалось подготовить видеопоток через /api/z01/resolve (${lastErr})`);
    }
  }

  // If HLS, fetch master playlist -> pick target quality -> fetch variant segment list
  if (resolved.streamType === 'hls') {
    const mRes = await httpRequest('GET', resolved.proxyUrl, { timeoutMs: 12000 });
    if (mRes.status !== 200 || !mRes.text.includes('#EXTM3U')) {
      throw new Error(`Мастер-плейлист недоступен через /api/stream-proxy (HTTP ${mRes.status})`);
    }
    const variants = parseM3u8Variants(mRes.text);
    let mediaPlaylistUrl = resolved.proxyUrl;
    let mediaText = mRes.text;
    let pickedInfo = QUALITY;

    if (variants.length > 0) {
      const picked = pickVariantForQuality(variants, QUALITY);
      mediaPlaylistUrl = picked.url;
      pickedInfo = picked.height ? `${picked.height}p (~${(picked.bandwidth / 1e6).toFixed(1)} Мбит/с)` : QUALITY;
      const vRes = await httpRequest('GET', mediaPlaylistUrl, { timeoutMs: 12000 });
      if (vRes.status !== 200 || !vRes.text.includes('#EXTM3U')) {
        throw new Error(`Медиа-плейлист недоступен через /api/stream-proxy (HTTP ${vRes.status})`);
      }
      mediaText = vRes.text;
    }

    const segments = parseM3u8Segments(mediaText);
    if (!segments.length) {
      throw new Error('В HLS-плейлисте не найдено видео-сегментов');
    }

    // Smoke-test segment #0 to verify actual byte delivery & measure real segment size
    const probeSeg = await downloadVideoSegment(segments[Math.min(1, segments.length - 1)].url, { timeoutMs: 12000 });
    if (probeSeg.status < 200 || probeSeg.status >= 300 || probeSeg.bytes < 1024) {
      throw new Error(`Тестовый видео-сегмент не загрузился (HTTP ${probeSeg.status}, ${probeSeg.bytes}B)`);
    }
    const avgDur = segments[0].duration || 6;
    const estMbps = (probeSeg.bytes * 8) / (avgDur * 1e6);

    return {
      kind: 'hls',
      label: `${resolved.label} | ${pickedInfo}`,
      masterUrl: resolved.proxyUrl,
      mediaPlaylistUrl,
      segments,
      sampleBytes: probeSeg.bytes,
      sampleDurSec: avgDur,
      estMbps
    };
  }

  // MP4 Range streaming (Cloudflare Worker or --force-proxy local Nginx RAM cache)
  const forceProxy = process.argv.includes("--force-proxy");
  const mp4Url = (!forceProxy && resolved.workerUrl) ? resolved.workerUrl : (resolved.proxyUrl + (forceProxy ? "&seg=proxy" : ""));
  const probeMp4 = await downloadVideoSegment(mp4Url, { headers: { Range: "bytes=0-1048575" }, timeoutMs: 12000 });
  if (probeMp4.status < 200 || probeMp4.status >= 300 || probeMp4.bytes < 1024) throw new Error("MP4 поток не загрузился (HTTP " + probeMp4.status + ")");
  const finalMp4 = probeMp4.finalUrl || mp4Url;
  const viaWorker = !forceProxy && (Boolean(resolved.workerUrl) || probeMp4.headers?.["x-oulo-worker"] === "1" || /^https?:\/\//i.test(finalMp4));
  console.log("Доставка:      " + (viaWorker ? "CLOUDFLARE WORKER (" + new URL(finalMp4).host + ")" : "VPS NGINX CACHE"));
  return { kind: "mp4", label: resolved.label + " | MP4 Range (~4 Мбит/с)", masterUrl: finalMp4, chunkBytes: 1536 * 1024, chunkDurSec: 3, estMbps: 4.0 };
}

// ================= ZERO-DEPENDENCY SOCKET.IO v4 (RFC 6455) CLIENT =================

class MiniSocketIOClient {
  constructor(baseUrl) {
    this.baseUrl = new URL(baseUrl);
    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.listeners = new Map();
    this.onCloseCb = null;
    this.onErrorCb = null;
    this.sioReadyResolve = null;
    this.sioReadyReject = null;
  }

  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, []);
    this.listeners.get(event).push(fn);
  }

  connect(timeoutMs = 8000, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      this.sioReadyResolve = resolve;
      this.sioReadyReject = reject;

      const wsKey = crypto.randomBytes(16).toString('base64');
      const secure = this.baseUrl.protocol === 'https:';
      const transport = secure ? https : http;
      const req = transport.request({
        protocol: this.baseUrl.protocol,
        hostname: this.baseUrl.hostname,
        port: this.baseUrl.port || (secure ? 443 : 80),
        path: '/socket.io/?EIO=4&transport=websocket',
        method: 'GET',
        headers: {
          'Connection': 'Upgrade',
          'Upgrade': 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': wsKey,
          'User-Agent': 'oulo-stress-test/2.0',
          ...extraHeaders
        },
        rejectUnauthorized: false
      });

      const timer = setTimeout(() => {
        if (!this.connected) {
          this.close();
          if (this.sioReadyReject) {
            this.sioReadyReject(new Error('WS connect timeout'));
            this.sioReadyReject = null;
            this.sioReadyResolve = null;
          }
        }
      }, timeoutMs);

      req.on('upgrade', (res, sock, head) => {
        this.socket = sock;
        sock.setNoDelay(true);
        if (head && head.length) this._onChunk(head);

        sock.on('data', (chunk) => this._onChunk(chunk));
        sock.on('error', (err) => {
          clearTimeout(timer);
          if (this.onErrorCb) this.onErrorCb(err);
          if (this.sioReadyReject) {
            this.sioReadyReject(err);
            this.sioReadyReject = null;
            this.sioReadyResolve = null;
          }
        });
        sock.on('close', () => {
          clearTimeout(timer);
          const wasConnected = this.connected;
          this.connected = false;
          this.closed = true;
          if (this.sioReadyReject) {
            this.sioReadyReject(new Error('WS closed before handshake'));
            this.sioReadyReject = null;
            this.sioReadyResolve = null;
          }
          if (wasConnected && this.onCloseCb) this.onCloseCb();
        });
      });

      req.on('response', (res) => {
        clearTimeout(timer);
        if (this.sioReadyReject) {
          this.sioReadyReject(new Error(`WS upgrade rejected: HTTP ${res.statusCode}`));
          this.sioReadyReject = null;
          this.sioReadyResolve = null;
        }
      });

      req.on('error', (err) => {
        clearTimeout(timer);
        if (this.sioReadyReject) {
          this.sioReadyReject(err);
          this.sioReadyReject = null;
          this.sioReadyResolve = null;
        }
      });

      req.end();
    });
  }

  _sendFrame(opcode, payloadBuf) {
    if (!this.socket || this.closed || this.socket.destroyed) return false;
    const len = payloadBuf.length;
    const mask = crypto.randomBytes(4);
    let header;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | len;
      mask.copy(header, 2);
    } else if (len < 65536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
    try {
      this.socket.write(Buffer.concat([header, masked]));
      return true;
    } catch {
      return false;
    }
  }

  sendRaw(str) {
    return this._sendFrame(0x1, Buffer.from(str, 'utf8'));
  }

  emit(event, data) {
    const packet = data === undefined
      ? `42${JSON.stringify([event])}`
      : `42${JSON.stringify([event, data])}`;
    return this.sendRaw(packet);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    try {
      if (this.socket && !this.socket.destroyed) {
        this._sendFrame(0x8, Buffer.alloc(0));
        this.socket.end();
        this.socket.destroy();
      }
    } catch {}
  }

  _onChunk(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const opcode = b0 & 0x0f;
      const isMasked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskLen = isMasked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (this.buffer.length < totalLen) return;

      let payload = this.buffer.subarray(offset + maskLen, totalLen);
      if (isMasked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      this.buffer = this.buffer.subarray(totalLen);

      if (opcode === 0x8) {
        this.close();
        return;
      }
      if (opcode === 0x9) {
        this._sendFrame(0xA, payload);
        continue;
      }
      if (opcode === 0x1) {
        this._handleEioMessage(payload.toString('utf8'));
      }
    }
  }

  _handleEioMessage(msg) {
    if (!msg) return;
    if (msg.startsWith('0')) {
      this.sendRaw('40');
      return;
    }
    if (msg === '2') {
      this.sendRaw('3');
      return;
    }
    if (msg.startsWith('40')) {
      this.connected = true;
      if (this.sioReadyResolve) {
        this.sioReadyResolve();
        this.sioReadyResolve = null;
        this.sioReadyReject = null;
      }
      return;
    }
    if (msg.startsWith('42')) {
      try {
        const parsed = JSON.parse(msg.slice(2));
        if (Array.isArray(parsed) && parsed.length >= 1) {
          const fns = this.listeners.get(parsed[0]);
          if (fns) {
            for (const fn of fns) fn(parsed[1]);
          }
        }
      } catch {}
    }
  }
}

// ================= STATS & UTILITIES =================

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = arr.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function runPool(items, concurrency, fn) {
  let idx = 0;
  const results = new Array(items.length);
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const cur = idx++;
      if (cur >= items.length) break;
      results[cur] = await fn(items[cur], cur);
    }
  });
  await Promise.all(workers);
  return results;
}

function sampleCpuSnapshot() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

function cpuDeltaPercent(a, b) {
  const dTotal = b.total - a.total;
  const dIdle = b.idle - a.idle;
  if (dTotal <= 0) return 0;
  return Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100));
}

// ================= STATE TRACKED FOR GUARANTEED CLEANUP =================

const RUN_ID = crypto.randomBytes(2).toString('hex');
const USER_PREFIX = `st_${RUN_ID}_`;

const createdUsers = [];
const createdRooms = [];
let cleanupPromise = null;
let abortRequested = false;

function adminHeaders() {
  return { 'x-admin-key': ADMIN_KEY };
}

async function createVirtualUser(index) {
  const username = `${USER_PREFIX}${String(index).padStart(4, '0')}`;
  const password = `St_${RUN_ID}_${index}!`;

  const reg = await httpRequest('POST', '/api/admin/users', {
    headers: adminHeaders(),
    body: { username, password, displayName: `Viewer ${index}`, isAdmin: false },
    timeoutMs: 10000
  });
  if (reg.status !== 200 || !reg.json?.user?.id) {
    throw new Error(`Create user failed (${reg.status}): ${reg.json?.error || reg.text.slice(0, 120)}`);
  }
  const userId = reg.json.user.id;
  const userRec = {
    index,
    fakeIp: syntheticIpFor(index),
    id: userId,
    username,
    token: '',
    roomCode: '',
    isHost: false,
    ws: null,
    joined: false,
    watching: false,
    dropped: false,
    pendingSyncAt: 0,
    intervals: []
  };
  createdUsers.push(userRec);

  const imp = await httpRequest('POST', `/api/admin/users/${encodeURIComponent(userId)}/impersonate`, {
    headers: adminHeaders(),
    body: {},
    timeoutMs: 8000
  });
  if (imp.status !== 200 || !imp.json?.token) {
    throw new Error(`Impersonate failed (${imp.status}): ${imp.json?.error || ''}`);
  }
  userRec.token = imp.json.token;
  return userRec;
}

async function createPrivateRoom(hostUser, roomIdx, streamInfo) {
  const res = await httpRequest('POST', '/api/rooms', {
    headers: {
      Authorization: `Bearer ${hostUser.token}`,
      'X-Forwarded-For': hostUser.fakeIp
    },
    body: {
      name: `ST-${RUN_ID}-${roomIdx}`,
      isPublic: false,
      hostOnlyControl: false,
      media: {
        id: MOVIE_ID,
        title: streamInfo.label,
        type: 'movie',
        streamUrl: streamInfo.masterUrl,
        streamType: streamInfo.kind
      },
      playback: { playing: true, currentTime: 60, rate: 1 }
    },
    timeoutMs: 8000
  });
  if (res.status !== 200 || !res.json?.room?.code) {
    throw new Error(`Create room failed (${res.status}): ${res.json?.error || ''}`);
  }
  const code = res.json.room.code;
  const roomRec = { code, hostToken: hostUser.token, members: [] };
  createdRooms.push(roomRec);
  return roomRec;
}

// Realistic 1x video playback loop per viewer (fetches M3U8 + real video segments through /api/stream-proxy)
function startVideoWatchingLoop(user, streamInfo, metricsCollector) {
  user.watching = true;
  const reqHeaders = { 'X-Forwarded-For': user.fakeIp };

  (async () => {
    // Stagger initial playback start over 0..3.5s like real viewers
    await sleep(Math.floor(Math.random() * 3500));
    if (abortRequested || !user.watching) return;

    // 1. Real viewer opens master + variant playlist via /api/stream-proxy once on player start
    let segments = streamInfo.kind === 'hls' ? streamInfo.segments : null;
    if (streamInfo.kind === 'hls') {
      try {
        const mRes = await httpRequest('GET', streamInfo.masterUrl, { headers: reqHeaders, timeoutMs: 10000 });
        if (mRes.status === 200 && streamInfo.mediaPlaylistUrl !== streamInfo.masterUrl) {
          const vRes = await httpRequest('GET', streamInfo.mediaPlaylistUrl, { headers: reqHeaders, timeoutMs: 10000 });
          if (vRes.status === 200) {
            const freshSegs = parseM3u8Segments(vRes.text);
            if (freshSegs.length > 0) segments = freshSegs;
          }
        }
      } catch {
        // Fallback to pre-parsed segment list if initial manifest timed out
        metricsCollector.recordVideoStall(10000, true);
      }
    }

    let segIdx = segments ? Math.floor(Math.random() * segments.length) : 0;
    let mp4Offset = Math.floor(Math.random() * 10) * (streamInfo.chunkBytes || 1536 * 1024);
    // Start with 1 segment pre-buffered (realistic initial playback buffer)
    let bufferSec = streamInfo.kind === 'hls' ? (segments[segIdx]?.duration || 6) * 0.75 : 3;
    let lastTickMs = performance.now();

    while (!abortRequested && user.watching) {
      const now = performance.now();
      const elapsedSec = (now - lastTickMs) / 1000;
      lastTickMs = now;
      bufferSec = Math.max(0, bufferSec - elapsedSec);

      // Determine next video chunk to download
      let segUrl;
      let segDurSec;
      let segHeaders = reqHeaders;

      if (streamInfo.kind === 'hls') {
        const seg = segments[segIdx % segments.length];
        segIdx++;
        segUrl = seg.url;
        segDurSec = seg.duration || 6;
      } else {
        const end = mp4Offset + streamInfo.chunkBytes - 1;
        segUrl = streamInfo.masterUrl;
        segDurSec = streamInfo.chunkDurSec || 3;
        segHeaders = { ...reqHeaders, Range: `bytes=${mp4Offset}-${end}` };
        mp4Offset += streamInfo.chunkBytes;
        if (mp4Offset > 30 * 1024 * 1024) mp4Offset = 0;
      }

      const dlStart = performance.now();
      try {
        const res = await downloadVideoSegment(segUrl, {
          headers: segHeaders,
          timeoutMs: Math.max(12000, Math.round(segDurSec * 2500)),
          onBytes: (n) => metricsCollector.recordVideoBytes(n)
        });
        if (abortRequested || !user.watching) break;

        const dlMs = performance.now() - dlStart;
        const dlSec = dlMs / 1000;
        lastTickMs = performance.now();

        if (res.status < 200 || res.status >= 300 || res.bytes < 512) {
          bufferSec = Math.max(0, bufferSec - dlSec);
          metricsCollector.recordVideoStall(dlMs, true);
          if (user.ws && user.ws.connected) {
            user.ws.emit('player:buffering', { buffering: true, currentTime: segIdx * segDurSec });
          }
          await sleep(1000);
          continue;
        }

        // Did playback buffer run dry while waiting for this segment? -> REAL VIDEO FREEZE!
        const bufferBeforeArrival = bufferSec - dlSec;
        const stalled = bufferBeforeArrival < 0 || dlSec > segDurSec * 1.15;
        if (stalled) {
          metricsCollector.recordVideoStall(dlMs, false);
          if (user.ws && user.ws.connected) {
            user.ws.emit('player:buffering', { buffering: true, currentTime: segIdx * segDurSec });
            user.ws.emit('player:buffering', { buffering: false, currentTime: segIdx * segDurSec });
          }
          bufferSec = segDurSec;
        } else {
          metricsCollector.recordVideoSegmentOk(dlMs);
          bufferSec = bufferBeforeArrival + segDurSec;
        }

        // Pace downloads at 1x real-time watching speed (like hls.js maxBufferLength)
        const targetLowWater = Math.max(2, segDurSec * 0.55);
        if (bufferSec > targetLowWater) {
          const waitMs = Math.round((bufferSec - targetLowWater) * 1000);
          // Sleep in short slices so abortRequested exits fast
          const wakeAt = Date.now() + waitMs;
          while (Date.now() < wakeAt && !abortRequested && user.watching) {
            await sleep(Math.min(400, wakeAt - Date.now()));
          }
        }
      } catch (e) {
        if (abortRequested || !user.watching) break;
        const dlMs = performance.now() - dlStart;
        if (e && (e.code === 'EMFILE' || e.code === 'ENFILE')) {
          metricsCollector.recordEmfile();
        }
        metricsCollector.recordVideoStall(dlMs, true);
        await sleep(1000);
      }
    }
  })();
}

async function connectViewerToRoom(user, roomRec, isHost, streamInfo, metricsCollector) {
  user.roomCode = roomRec.code;
  user.isHost = isHost;
  roomRec.members.push(user);

  const ws = new MiniSocketIOClient(BASE_URL);
  user.ws = ws;

  ws.onCloseCb = () => {
    if (!abortRequested && user.joined) {
      user.dropped = true;
      metricsCollector.recordDrop();
    }
  };

  await ws.connect(8000, { 'X-Forwarded-For': user.fakeIp });

  const joinedPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('room:joined timeout')), 8000);
    ws.on('room:joined', () => {
      clearTimeout(t);
      resolve();
    });
    ws.on('room:error', (err) => {
      clearTimeout(t);
      reject(new Error(err?.error || 'room:error'));
    });
  });

  ws.on('player:sync', () => {
    if (user.pendingSyncAt > 0) {
      const rtt = performance.now() - user.pendingSyncAt;
      user.pendingSyncAt = 0;
      metricsCollector.recordWsRtt(rtt);
    }
  });

  ws.emit('auth:identify', { token: user.token, visible: true, isTv: false });
  ws.emit('room:join', { code: roomRec.code, token: user.token });
  await joinedPromise;
  user.joined = true;

  // Start REAL video streaming playback for this viewer!
  startVideoWatchingLoop(user, streamInfo, metricsCollector);

  // Realistic playback sync loop
  let playPos = 60 + Math.random() * 400;
  if (isHost) {
    const hbTimer = setInterval(() => {
      if (!ws.connected) return;
      playPos += 3;
      ws.emit('player:heartbeat', {
        currentTime: playPos,
        playing: true,
        rate: 1,
        clientId: user.id
      });
    }, 3000);
    user.intervals.push(hbTimer);
  }

  const syncOffset = 2500 + Math.floor(Math.random() * 1500);
  const syncTimer = setInterval(() => {
    if (!ws.connected) return;
    if (user.pendingSyncAt > 0 && performance.now() - user.pendingSyncAt > 5000) {
      metricsCollector.recordWsError();
      user.pendingSyncAt = 0;
    }
    user.pendingSyncAt = performance.now();
    ws.emit('player:request_sync');
  }, syncOffset);
  user.intervals.push(syncTimer);
}

// ================= CLEANUP (GUARANTEED DB REMOVAL) =================

async function cleanupAll(reason = 'done') {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    abortRequested = true;
    const totalUsers = createdUsers.length;
    const totalRooms = createdRooms.length;

    if (totalUsers > 0 || totalRooms > 0) {
      console.log(`\n[Очистка] (${reason}) Останавливаю видеопотоки, закрываю ${totalRooms} приватных комнат и удаляю ${totalUsers} тестовых юзеров из БД...`);
    }

    // 0. Abort all active video downloads immediately so cleanup doesn't wait for 3MB chunks
    for (const req of Array.from(activeStreamReqs)) {
      try { req.destroy(); } catch {}
    }
    activeStreamReqs.clear();

    // 1. Stop viewer loops & explicitly leave rooms via Socket.IO
    for (const u of createdUsers) {
      u.watching = false;
      for (const iv of u.intervals) clearInterval(iv);
      u.intervals.length = 0;
      if (u.ws && u.ws.connected) {
        try { u.ws.emit('room:leave'); } catch {}
      }
    }
    if (totalUsers > 0) await sleep(250);
    for (const u of createdUsers) {
      if (u.ws) {
        try { u.ws.close(); } catch {}
      }
    }

    // 2. Check live overview for any still-open stress rooms & leave cleanly (zero global admin broadcast!)
    let closedRooms = totalRooms;
    let remainingRooms = 0;
    try {
      const ovRooms = await httpRequest('GET', '/api/admin/overview', {
        headers: adminHeaders(),
        timeoutMs: 8000
      });
      if (ovRooms.status === 200 && Array.isArray(ovRooms.json?.rooms)) {
        const roomPrefix = CLEANUP_ONLY ? 'ST-' : `ST-${RUN_ID}-`;
        const openTestCodes = new Set(
          ovRooms.json.rooms
            .filter(r => typeof r.name === 'string' && r.name.startsWith(roomPrefix))
            .map(r => r.code)
        );
        const roomsToLeave = createdRooms.filter(r => openTestCodes.has(r.code));
        await runPool(roomsToLeave, 6, async (room) => {
          for (const m of room.members) {
            if (!m.token) continue;
            try {
              await httpRequest('POST', `/api/rooms/${encodeURIComponent(room.code)}/leave`, {
                headers: { Authorization: `Bearer ${m.token}` },
                body: {},
                timeoutMs: 5000
              });
            } catch {}
          }
        });
      }
    } catch {}

    // 3. Delete every created stress-test user via Admin API (paced)
    let deletedCount = 0;
    await runPool(createdUsers, 8, async (u) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await httpRequest('DELETE', `/api/admin/users/${encodeURIComponent(u.id)}`, {
            headers: adminHeaders(),
            timeoutMs: 8000
          });
          if (r.status === 200 || r.status === 400) {
            deletedCount++;
            return;
          }
        } catch {}
        await sleep(150);
      }
    });

    // 4. Final verification against live DB overview + sweep stragglers
    let remainingCount = -1;
    try {
      const ov = await httpRequest('GET', '/api/admin/overview', {
        headers: adminHeaders(),
        timeoutMs: 10000
      });
      if (ov.status === 200 && Array.isArray(ov.json?.users)) {
        const prefixToSweep = CLEANUP_ONLY ? 'st_' : USER_PREFIX;
        const leftovers = ov.json.users.filter(u => typeof u.username === 'string' && u.username.startsWith(prefixToSweep));
        for (const u of leftovers) {
          try {
            await httpRequest('DELETE', `/api/admin/users/${encodeURIComponent(u.id)}`, {
              headers: adminHeaders(),
              timeoutMs: 8000
            });
            deletedCount++;
          } catch {}
        }
        const ov2 = await httpRequest('GET', '/api/admin/overview', {
          headers: adminHeaders(),
          timeoutMs: 10000
        });
        if (ov2.status === 200 && Array.isArray(ov2.json?.users)) {
          remainingCount = ov2.json.users.filter(u => typeof u.username === 'string' && u.username.startsWith(prefixToSweep)).length;
          const roomPrefix = CLEANUP_ONLY ? 'ST-' : `ST-${RUN_ID}-`;
          remainingRooms = Array.isArray(ov2.json.rooms)
            ? ov2.json.rooms.filter(r => typeof r.name === 'string' && r.name.startsWith(roomPrefix)).length
            : 0;
        }
      }
    } catch {}

    httpAgent.destroy();
    return { totalUsers, deletedCount, totalRooms, closedRooms, remainingCount, remainingRooms };
  })();
  return cleanupPromise;
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    const res = await cleanupAll(sig);
    console.log(`[Очистка завершена] Удалено юзеров: ${res.deletedCount}/${res.totalUsers}, остаток в БД: ${res.remainingCount} юзеров, ${res.remainingRooms} комнат`);
    process.exit(130);
  });
}

// ================= STAGE METRICS COLLECTOR =================

function createStageMetrics() {
  const startedAt = performance.now();
  const httpLatencies = [];
  const wsRtts = [];
  const segLatencies = [];
  let httpOk = 0;
  let httpFail = 0;
  let wsErrors = 0;
  let wsDrops = 0;
  let videoBytes = 0;
  let videoSegOk = 0;
  let videoStalls = 0;
  let videoSegErrs = 0;
  let hitEmfile = false;

  return {
    recordHttp(ms, ok) {
      if (ok) {
        httpOk++;
        httpLatencies.push(ms);
      } else {
        httpFail++;
      }
    },
    recordWsRtt(ms) {
      wsRtts.push(ms);
    },
    recordWsError() {
      wsErrors++;
    },
    recordDrop() {
      wsDrops++;
    },
    recordVideoBytes(n) {
      videoBytes += n;
    },
    recordVideoSegmentOk(ms) {
      videoSegOk++;
      segLatencies.push(ms);
    },
    recordVideoStall(ms, isHardError) {
      videoStalls++;
      if (isHardError) videoSegErrs++;
      else segLatencies.push(ms);
    },
    recordEmfile() {
      hitEmfile = true;
    },
    summary() {
      const elapsedSec = Math.max(0.5, (performance.now() - startedAt) / 1000);
      const mbps = (videoBytes * 8) / (elapsedSec * 1e6);
      const totalSegs = videoSegOk + videoStalls;
      const stallPct = totalSegs > 0 ? (videoStalls / totalSegs) * 100 : 0;
      const totalOps = httpOk + httpFail + wsRtts.length + wsErrors + wsDrops;
      const totalErrs = httpFail + wsErrors + wsDrops;
      const errPct = totalOps > 0 ? (totalErrs / totalOps) * 100 : 0;
      return {
        httpP50: percentile(httpLatencies, 50),
        httpP95: percentile(httpLatencies, 95),
        wsP50: percentile(wsRtts, 50),
        wsP95: percentile(wsRtts, 95),
        segP95: percentile(segLatencies, 95),
        videoBytes,
        mbps,
        totalSegs,
        videoStalls,
        videoSegErrs,
        stallPct,
        errPct,
        hitEmfile
      };
    }
  };
}

// ================= MAIN RUNNER =================

async function main() {
  console.log('========================================================================================');
  console.log('  oulo — Production-Safe Стресс-тест РЕАЛЬНОГО ПРОСМОТРА ВИДЕО (/api/stream-proxy + WS)');
  console.log('========================================================================================');
  console.log(`Цель:          ${BASE_URL}`);
  console.log(`ID прогона:    ${RUN_ID} (префикс тестовых юзеров: ${USER_PREFIX}*)`);

  // Verify connectivity & admin key before creating anything
  const check = await httpRequest('GET', '/api/admin/session', {
    headers: adminHeaders(),
    timeoutMs: 6000
  });
  if (check.status !== 200 || !check.json?.authenticated) {
    console.error(`Ошибка: не удалось авторизоваться с ADMIN_KEY на ${BASE_URL} (HTTP ${check.status}).`);
    process.exit(1);
  }

  if (CLEANUP_ONLY) {
    const res = await cleanupAll('cleanup-only');
    console.log(`Очистка завершена. Удалено тестовых аккаунтов (st_*): ${res.deletedCount}, осталось в БД: ${res.remainingCount} юзеров, ${res.remainingRooms} комнат`);
    return;
  }

  // Prepare real playable HLS/MP4 stream routed through /api/stream-proxy
  const streamInfo = await preparePlayableStream();
  console.log(`Видеопоток:    ${streamInfo.label} (реальный битрейт ~${streamInfo.estMbps.toFixed(1)} Мбит/с на зрителя)`);

  const testStartedAt = Date.now();
  const measureDeadline = testStartedAt + Math.max(12, DURATION_SEC - 10) * 1000;
  const approxDwellSec = Math.max(6, Math.round((DURATION_SEC - 14) / STEPS.length));
  console.log(`Ступени:       ${STEPS.join(' -> ')} зрителей (по ${ROOM_SIZE} чел. в приватной комнате)`);
  console.log(`Длительность:  ~${DURATION_SEC} сек (~${approxDwellSec}с просмотра на ступень)`);
  console.log(`SLA без фриз.: Фризы видео < ${MAX_STALL_PCT}% | HTTP p95 <= ${MAX_HTTP_P95_MS}ms | WS p95 <= ${MAX_WS_P95_MS}ms | Ошибки < ${MAX_ERR_PCT}%`);
  console.log(`Стоп-кран:     авто-стоп при фризах видео > ${ABORT_STALL_PCT}% или HTTP p95 > ${ABORT_HTTP_P95_MS}ms или WS p95 > ${ABORT_WS_P95_MS}ms`);
  console.log('----------------------------------------------------------------------------------------');
  console.log('Ступ. | Зрит. | Трафик      | Сегм. p95 | Фризы видео | HTTP p95 | WS p95 | CPU  | Статус');
  console.log('----------------------------------------------------------------------------------------');

  let activeCollector = createStageMetrics();
  const proxyCollector = {
    recordHttp: (ms, ok) => activeCollector.recordHttp(ms, ok),
    recordWsRtt: (ms) => activeCollector.recordWsRtt(ms),
    recordWsError: () => activeCollector.recordWsError(),
    recordDrop: () => activeCollector.recordDrop(),
    recordVideoBytes: (n) => activeCollector.recordVideoBytes(n),
    recordVideoSegmentOk: (ms) => activeCollector.recordVideoSegmentOk(ms),
    recordVideoStall: (ms, hard) => activeCollector.recordVideoStall(ms, hard),
    recordEmfile: () => activeCollector.recordEmfile()
  };

  const stageReports = [];
  let circuitBroken = false;
  let circuitReason = '';
  let nextUserNumber = 1;
  let nextRoomNumber = 1;
  let totalVideoBytesAllStages = 0;

  try {
    for (let sIdx = 0; sIdx < STEPS.length; sIdx++) {
      if (abortRequested) break;
      const targetUsers = STEPS[sIdx];
      const needMore = targetUsers - createdUsers.length;

      // 1. Ramp up new viewers gently
      if (needMore > 0) {
        const batchIndices = [];
        for (let i = 0; i < needMore; i++) batchIndices.push(nextUserNumber++);

        let rampFailures = 0;
        let hitEmfile = false;
        const newUsers = [];
        await runPool(batchIndices, 6, async (uNum) => {
          if (abortRequested) return;
          try {
            const u = await createVirtualUser(uNum);
            newUsers.push(u);
          } catch (e) {
            if (e && (e.code === 'EMFILE' || e.code === 'ENFILE')) hitEmfile = true;
            rampFailures++;
          }
          await sleep(10);
        });

        for (const u of newUsers) {
          if (abortRequested) break;
          let roomRec = createdRooms.find(r => r.members.length < ROOM_SIZE);
          let isHost = false;
          if (!roomRec) {
            try {
              roomRec = await createPrivateRoom(u, nextRoomNumber++, streamInfo);
              isHost = true;
            } catch (e) {
              if (e && (e.code === 'EMFILE' || e.code === 'ENFILE')) hitEmfile = true;
              rampFailures++;
              continue;
            }
          }
          try {
            await connectViewerToRoom(u, roomRec, isHost, streamInfo, proxyCollector);
          } catch (e) {
            if (e && (e.code === 'EMFILE' || e.code === 'ENFILE')) hitEmfile = true;
            rampFailures++;
          }
        }

        if (hitEmfile) {
          circuitBroken = true;
          circuitReason = 'Достигнут лимит открытых сокетов ОС (EMFILE). Запустите ulimit -n 8192 перед тестом';
        } else if (rampFailures > Math.max(3, needMore * 0.25)) {
          circuitBroken = true;
          circuitReason = `Много ошибок при подключении (${rampFailures}/${needMore})`;
        }
      }

      // Let newly connected viewers start streaming segments smoothly
      await sleep(1500);

      // 2. Measure steady-state REAL VIDEO WATCHING window
      const stagesLeft = Math.max(1, STEPS.length - sIdx);
      const secLeft = Math.max(6, (measureDeadline - Date.now()) / 1000);
      const dynamicDwellSec = Math.max(6, Math.min(18, Math.round(secLeft / stagesLeft)));

      activeCollector = createStageMetrics();
      const cpuStart = sampleCpuSnapshot();
      const windowEnd = Date.now() + dynamicDwellSec * 1000;

      const probeIntervalMs = Math.max(150, Math.min(450, Math.round(6000 / Math.max(10, targetUsers))));
      const sampleUsers = createdUsers.filter(u => u.token);
      let probeIdx = 0;

      while (Date.now() < windowEnd && !abortRequested) {
        const loopStart = Date.now();
        const u = sampleUsers.length ? sampleUsers[probeIdx % sampleUsers.length] : null;
        const mod = probeIdx % 3;
        probeIdx++;

        const probePath = mod === 0 ? '/' : (mod === 1 ? '/api/rooms' : '/api/auth/me');
        const probeHeaders = (mod === 2 && u) ? { Authorization: `Bearer ${u.token}` } : {};

        httpRequest('GET', probePath, { headers: probeHeaders, timeoutMs: 6000 })
          .then((r) => activeCollector.recordHttp(r.ms, r.status >= 200 && r.status < 400))
          .catch(() => activeCollector.recordHttp(6000, false));

        const elapsed = Date.now() - loopStart;
        await sleep(Math.max(25, probeIntervalMs - elapsed));
      }

      await sleep(300);
      const cpuEnd = sampleCpuSnapshot();
      const cpuPct = cpuDeltaPercent(cpuStart, cpuEnd);

      const connectedCount = createdUsers.filter(u => u.ws && u.ws.connected && u.joined).length;
      const connectedRatio = targetUsers > 0 ? connectedCount / targetUsers : 0;
      const sum = activeCollector.summary();
      totalVideoBytesAllStages += sum.videoBytes;

      const isFreezeFree =
        !circuitBroken &&
        !sum.hitEmfile &&
        connectedRatio >= 0.98 &&
        sum.stallPct < MAX_STALL_PCT &&
        sum.httpP95 <= MAX_HTTP_P95_MS &&
        sum.wsP95 <= MAX_WS_P95_MS &&
        sum.errPct < MAX_ERR_PCT;

      let statusLabel = isFreezeFree ? 'OK (без фризов)' : 'ЛАГИ / ФРИЗЫ';

      if (sum.hitEmfile) {
        circuitBroken = true;
        circuitReason = 'Достигнут лимит открытых сокетов ОС (EMFILE). Запустите ulimit -n 8192 перед тестом';
        statusLabel = 'СТОП (EMFILE)';
      } else if (
        sum.stallPct > ABORT_STALL_PCT ||
        sum.httpP95 > ABORT_HTTP_P95_MS ||
        sum.wsP95 > ABORT_WS_P95_MS ||
        sum.errPct > ABORT_ERR_PCT ||
        connectedRatio < 0.8
      ) {
        circuitBroken = true;
        circuitReason = `Сработал стоп-кран (фризы видео=${sum.stallPct.toFixed(1)}%, HTTP p95=${Math.round(sum.httpP95)}ms, WS p95=${Math.round(sum.wsP95)}ms)`;
        statusLabel = 'СТОП-КРАН';
      }

      stageReports.push({
        step: sIdx + 1,
        targetUsers,
        rooms: createdRooms.length,
        connectedCount,
        ...sum,
        cpuPct,
        isFreezeFree,
        statusLabel
      });

      const mbpsStr = `${sum.mbps.toFixed(1)} Мбит/с`.padEnd(11);
      const segStr = (sum.totalSegs > 0 ? `${Math.round(sum.segP95)}ms` : 'буфер...').padEnd(9);
      const stallStr = `${sum.stallPct.toFixed(1)}% (${sum.videoStalls}/${sum.totalSegs})`.padEnd(11);
      console.log(
        `${String(sIdx + 1).padEnd(5)} | ` +
        `${String(targetUsers).padEnd(5)} | ` +
        `${mbpsStr} | ` +
        `${segStr} | ` +
        `${stallStr} | ` +
        `${(Math.round(sum.httpP95) + 'ms').padEnd(8)} | ` +
        `${(Math.round(sum.wsP95) + 'ms').padEnd(6)} | ` +
        `${(Math.round(cpuPct) + '%').padEnd(4)} | ` +
        `${statusLabel}`
      );

      if (circuitBroken) {
        console.log(`\n[Защита продакшена] ${circuitReason}. Прекращаю наращивание нагрузки.`);
        break;
      }
    }
  } finally {
    const clean = await cleanupAll('completed');
    console.log('========================================================================================');
    console.log('  ИТОГОВЫЙ ОТЧЁТ (РЕАЛЬНЫЙ ПРОСМОТР ВИДЕО)');
    console.log('========================================================================================');

    const okStages = stageReports.filter(r => r.isFreezeFree);
    const maxSafe = okStages.length ? okStages[okStages.length - 1] : null;
    const firstLag = stageReports.find(r => !r.isFreezeFree);
    const elapsedSec = Math.round((Date.now() - testStartedAt) / 1000);
    const totalMb = (totalVideoBytesAllStages / (1024 * 1024)).toFixed(1);

    if (maxSafe) {
      const hitTop = maxSafe.targetUsers === STEPS[STEPS.length - 1];
      console.log(`БЕЗ ФРИЗОВ (реальный просмотр): ${hitTop ? maxSafe.targetUsers + '+' : maxSafe.targetUsers} одновременных зрителей (${maxSafe.rooms} комнат)`);
      console.log(`  На пике без фризов:           Трафик ${maxSafe.mbps.toFixed(1)} Мбит/с | Фризы видео ${maxSafe.stallPct.toFixed(1)}% | Сегм. p95 = ${Math.round(maxSafe.segP95)}ms | HTTP p95 = ${Math.round(maxSafe.httpP95)}ms | WS p95 = ${Math.round(maxSafe.wsP95)}ms | CPU ~${Math.round(maxSafe.cpuPct)}%`);
      if (hitTop) {
        const s1 = maxSafe.targetUsers;
        const nextSteps = [s1, Math.round(s1 * 1.5), s1 * 2, s1 * 3].join(',');
        console.log(`  Потолок ещё не достигнут! Можно повторить с --steps=${nextSteps}`);
      }
    } else {
      console.log(`БЕЗ ФРИЗОВ:                     меньше ${STEPS[0]} зрителей (фризы/лаги уже на первой ступени)`);
    }

    if (firstLag) {
      console.log(`Порог появления фризов:         ${firstLag.targetUsers} зрителей (Трафик ${firstLag.mbps.toFixed(1)} Мбит/с, фризы видео ${firstLag.stallPct.toFixed(1)}%, HTTP p95 = ${Math.round(firstLag.httpP95)}ms)`);
    }

    console.log('----------------------------------------------------------------------------------------');
    console.log(`Время теста / видео-трафик:     ${elapsedSec} сек / прокачано ${totalMb} МБ реального видео через /api/stream-proxy`);
    console.log(`Очистка БД:                     Удалено ${clean.deletedCount}/${clean.totalUsers} тестовых юзеров, закрыто ${clean.closedRooms}/${clean.totalRooms} комнат`);
    console.log(`Проверка БД после теста:        Осталось юзеров (${USER_PREFIX}*): ${clean.remainingCount} | комнат: ${clean.remainingRooms}`);
    console.log('========================================================================================');
  }
}

main().catch(async (err) => {
  console.error('Критическая ошибка стресс-теста:', err && err.message ? err.message : err);
  await cleanupAll('error');
  process.exit(1);
});
