'use strict';

const crypto = require('crypto');

const PROXY_MANDATORY_URL_RE = /srcIp=|werkecdn|rstprgapipt|okcdn|vkvd|geosaitebi/i;
const IP_BOUND_URL_RE = /srcIp=|voidboost\.|okcdn\.|vkvd\d*\./i;
const PLAYLIST_URI_RE = /\.m3u8?(\?|$)|\/manifests\/|manifest\.php|\/__stream\/hls/i;
const KEY_OR_SUB_URI_RE = /\.(?:key|vtt|srt)(\?|$)/i;
const DIRECT_SEGMENT_EXT_RE = /\.(?:ts|m4s|m4a|m4v|aac|mp4|fmp4|cmfv|cmfa|webm|ogg|mp3)(\?|$)/i;
const WORKER_MEDIA_EXT_RE = /\.(?:mp4|webm|mkv|mov|m4v|m4a|ts|m4s|fmp4|cmfv|cmfa|aac|mp3|ogg)(\?|$)/i;

/**
 * Determines whether a resolved absolute URI inside an HLS playlist is structurally eligible
 * to be downloaded directly by the viewer's browser without passing through /api/stream-proxy.
 */
function isSegmentEligibleForDirect(absUrl, customHeaders = {}) {
  if (!absUrl || typeof absUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(absUrl);
  } catch {
    return false;
  }
  // Never emit plain http:// segments onto an HTTPS page (mixed-content block)
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  // Keep sub-playlists, encryption keys, and subtitles proxied (tiny files, need ad-strip/CORS/WebVTT)
  if (PLAYLIST_URI_RE.test(absUrl) || KEY_OR_SUB_URI_RE.test(absUrl)) return false;

  // Known IP-bound or proxy-mandatory hosts must stay proxied
  if (PROXY_MANDATORY_URL_RE.test(absUrl)) return false;

  // Streams requiring dynamic proof headers (X-Sp) cannot be fetched directly by browsers
  if (customHeaders && customHeaders['X-Oulo-Sp']) return false;

  return true;
}

/**
 * Determines whether a media stream URL (MP4/WebM/MKV/TS/M4S) can be offloaded to an external
 * proxy worker (e.g. Cloudflare Worker or secondary VPS).
 * Playlists (.m3u8), subtitles (.vtt/.srt), encryption keys, dynamic X-Oulo-Sp headers, and
 * IP-bound links (srcIp=) must stay on the local VPS proxy.
 */
function isMediaEligibleForWorker(rawUrl, customHeaders = {}, { treatAsBinary = false } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;

  if (PLAYLIST_URI_RE.test(rawUrl) || KEY_OR_SUB_URI_RE.test(rawUrl)) return false;
  if (IP_BOUND_URL_RE.test(rawUrl)) return false;
  if (customHeaders && (customHeaders['X-Oulo-Sub'] === '1' || customHeaders['X-Oulo-Sp'])) return false;

  return treatAsBinary || WORKER_MEDIA_EXT_RE.test(rawUrl);
}

/**
 * Extracts the first direct-eligible media segment URL from a media HLS playlist (#EXTINF).
 * Returns '' for master playlists (#EXT-X-STREAM-INF) or when no eligible segment is found.
 */
function extractFirstEligibleSegmentUrl(m3u8Text, baseUrlStr, customHeaders = {}, keepSignedQuery = false) {
  if (!m3u8Text || /#EXT-X-STREAM-INF/i.test(m3u8Text)) return '';
  let baseUrl;
  try {
    baseUrl = new URL(baseUrlStr);
  } catch {
    return '';
  }

  const lines = String(m3u8Text).split(/\r?\n/);
  let sawExtinf = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      if (trimmed.startsWith('#EXTINF')) sawExtinf = true;
      continue;
    }
    try {
      const parsedAbs = new URL(trimmed, baseUrl);
      if (keepSignedQuery && !parsedAbs.search && !trimmed.includes('?') && baseUrl.search) {
        parsedAbs.search = baseUrl.search;
      }
      const abs = parsedAbs.toString();
      if ((sawExtinf || DIRECT_SEGMENT_EXT_RE.test(abs)) && isSegmentEligibleForDirect(abs, customHeaders)) {
        return abs;
      }
    } catch {}
    sawExtinf = false;
  }
  return '';
}

/**
 * Parses comma- or whitespace-separated external proxy worker URLs from env (e.g. Cloudflare Workers
 * or secondary Oracle VPS /api/stream-proxy instances).
 */
function parseStreamProxyWorkers(rawEnv = '') {
  if (!rawEnv || typeof rawEnv !== 'string') return [];
  const items = rawEnv
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);
  const valid = [];
  const seen = new Set();
  for (const item of items) {
    try {
      const u = new URL(item);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
      if (u.username || u.password) continue;
      // Preserve path (e.g. /api/stream-proxy) but strip trailing slash on bare origins
      const normalized = u.pathname === '/' ? u.origin : `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        valid.push(normalized);
      }
    } catch {}
  }
  return valid;
}

/**
 * Deterministic FNV-1a 32-bit hash for consistent worker selection per segment URL.
 * Same-room viewers hit the same worker (cache locality), while different streams spread across all IPs.
 */
function pickWorkerForUrl(workers, targetUrl) {
  if (!Array.isArray(workers) || workers.length === 0) return '';
  if (workers.length === 1) return workers[0];
  let hash = 2166136261;
  const str = String(targetUrl || '');
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % workers.length;
  return workers[idx];
}

/**
 * Computes HMAC-SHA256 base64url signature (24 chars) matching both /api/stream-proxy and cf-stream-proxy-worker.js.
 */
function signProxyUrlWithSecret(rawUrl, headersJson, secret) {
  return crypto
    .createHmac('sha256', `${secret}:stream-proxy`)
    .update(`${rawUrl}|${headersJson || ''}`)
    .digest('base64url')
    .slice(0, 24);
}

/**
 * Builds a signed external worker proxy URL.
 */
function buildWorkerProxyUrl(workerBase, rawUrl, rawHeadersParam, secret) {
  const q = new URLSearchParams();
  q.set('url', rawUrl);
  if (rawHeadersParam) q.set('headers', rawHeadersParam);
  q.set('sig', signProxyUrlWithSecret(rawUrl, rawHeadersParam || '', secret));
  const sep = workerBase.includes('?') ? '&' : '?';
  return `${workerBase}${sep}${q.toString()}`;
}

/**
 * Selects and signs an external worker proxy URL for an eligible binary media stream (e.g. HDRezka MP4).
 * Returns '' when offloading is disabled, forced local, or ineligible.
 */
function selectWorkerUrlForMedia({
  rawUrl,
  rawHeadersParam = '',
  customHeaders = {},
  workers = [],
  workerSecret = '',
  forceLocal = false,
  treatAsBinary = false
} = {}) {
  if (forceLocal || !Array.isArray(workers) || workers.length === 0 || !workerSecret) return '';
  if (!isMediaEligibleForWorker(rawUrl, customHeaders, { treatAsBinary })) return '';
  const workerBase = pickWorkerForUrl(workers, rawUrl);
  if (!workerBase) return '';
  return buildWorkerProxyUrl(workerBase, rawUrl, rawHeadersParam, workerSecret);
}

/**
 * Rewrites an HLS (.m3u8) playlist with 3-tier bandwidth offloading:
 *  1) Direct CDN segments (when directAllowed && eligible && !forceProxySegments)
 *  2) External proxy workers (when workers[] configured and segment requires proxying)
 *  3) Local /api/stream-proxy (always used for sub-playlists, #EXT-X-KEY, and fallback)
 */
function rewriteM3u8Playlist({
  text,
  finalTargetUrl,
  rawHeadersParam = '',
  customHeaders = {},
  signLocalFn,
  directAllowed = false,
  forceProxySegments = false,
  workers = [],
  workerSecret = ''
}) {
  const baseUrl = new URL(finalTargetUrl);
  const keepSignedQuery = !!(customHeaders && customHeaders['X-Oulo-Keep-Query'] === '1');
  const isMaster = /#EXT-X-STREAM-INF/i.test(text);

  let directCount = 0;
  let workerCount = 0;
  let localCount = 0;

  const buildLocalProxyUrl = (abs, propagateForceProxy = false) => {
    const q = new URLSearchParams();
    q.set('url', abs);
    if (rawHeadersParam) q.set('headers', rawHeadersParam);
    q.set('sig', signLocalFn(abs, rawHeadersParam));
    if (propagateForceProxy && forceProxySegments) q.set('seg', 'proxy');
    return `/api/stream-proxy?${q.toString()}`;
  };

  const resolveAbs = (uri) => {
    const parsedAbs = new URL(uri.trim(), baseUrl);
    if (keepSignedQuery && !parsedAbs.search && !uri.includes('?') && baseUrl.search) {
      parsedAbs.search = baseUrl.search;
    }
    return parsedAbs.toString();
  };

  const rewriteUri = (uri, { isMediaSegment = false, isTagUri = false } = {}) => {
    try {
      const abs = resolveAbs(uri);
      const isPlaylist = PLAYLIST_URI_RE.test(abs);
      const isKeyOrSub = KEY_OR_SUB_URI_RE.test(abs);

      // Sub-playlists and DRM/AES keys always stay on local /api/stream-proxy (tiny, fast, ad-stripped)
      if (isMaster || isPlaylist || isKeyOrSub || (isTagUri && !isMediaSegment)) {
        localCount++;
        return buildLocalProxyUrl(abs, isPlaylist || isMaster);
      }

      // Path 1: Direct CDN segment download (0 VPS bandwidth!)
      if (!forceProxySegments && directAllowed && isSegmentEligibleForDirect(abs, customHeaders)) {
        directCount++;
        return abs;
      }

      // Path 3: External worker proxy pool (Cloudflare Workers / secondary Oracle instance)
      // Skip external workers for IP-bound URLs (srcIp=) or dynamic X-Oulo-Sp headers
      if (
        Array.isArray(workers) &&
        workers.length > 0 &&
        workerSecret &&
        !IP_BOUND_URL_RE.test(abs) &&
        !(customHeaders && customHeaders['X-Oulo-Sp'])
      ) {
        const workerBase = pickWorkerForUrl(workers, abs);
        if (workerBase) {
          workerCount++;
          return buildWorkerProxyUrl(workerBase, abs, rawHeadersParam, workerSecret);
        }
      }

      // Path 2: Local optimized Keep-Alive streaming /api/stream-proxy
      localCount++;
      return buildLocalProxyUrl(abs, false);
    } catch {
      return uri;
    }
  };

  let nextLineIsSegment = false;
  const rewritten = String(text)
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        if (trimmed.startsWith('#EXTINF')) {
          nextLineIsSegment = true;
          return line;
        }
        // #EXT-X-MAP (fMP4 init segment) can go direct just like media segments when CORS allows
        const isMapTag = /^#EXT-X-MAP:/i.test(trimmed);
        return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${rewriteUri(u, { isMediaSegment: isMapTag, isTagUri: !isMapTag })}"`);
      }
      const treatAsSeg = nextLineIsSegment || (!isMaster && !PLAYLIST_URI_RE.test(trimmed));
      nextLineIsSegment = false;
      return rewriteUri(trimmed, { isMediaSegment: treatAsSeg, isTagUri: false });
    })
    .join('\n');

  let segMode = 'proxy';
  if (isMaster) segMode = forceProxySegments ? 'master-proxy' : 'master';
  else if (directCount > 0 && workerCount === 0) segMode = 'direct';
  else if (workerCount > 0) segMode = 'workers';

  return {
    rewritten,
    segMode,
    counts: { direct: directCount, workers: workerCount, local: localCount }
  };
}

/**
 * Per-origin CORS direct-fetch probe cache (15 min TTL, in-flight dedup).
 * Probes a sample segment URL WITHOUT Referer and WITH Origin via an SSRF-safe fetch function.
 */
function createDirectCorsProber({ ttlMs = 15 * 60 * 1000, timeoutMs = 1500, maxOrigins = 500 } = {}) {
  const cache = new Map();
  const inflight = new Map();

  function isCorsAllowedHeader(acao, testOrigin) {
    if (!acao) return false;
    const val = String(acao).trim().toLowerCase();
    if (val === '*') return true;
    return val === String(testOrigin || '').trim().toLowerCase();
  }

  async function probe(sampleSegUrl, testOrigin, safeFetchFn) {
    if (!sampleSegUrl || typeof safeFetchFn !== 'function') return false;
    let originKey;
    try {
      originKey = new URL(sampleSegUrl).origin;
    } catch {
      return false;
    }

    const now = Date.now();
    const cached = cache.get(originKey);
    if (cached && (now - cached.at) < ttlMs) {
      return cached.allowed;
    }

    if (inflight.has(originKey)) {
      return inflight.get(originKey);
    }

    const probeOrigin = testOrigin || 'https://oulo.duckdns.org';
    const promise = (async () => {
      let allowed = false;
      try {
        const probeHeaders = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Origin': probeOrigin,
          'Accept': '*/*'
        };
        let res = null;
        try {
          const out = await safeFetchFn(sampleSegUrl, {
            method: 'HEAD',
            headers: probeHeaders,
            signal: AbortSignal.timeout(timeoutMs)
          }, { allowHttp: false, maxRedirects: 3 });
          res = out.response;
          if (res?.body && typeof res.body.cancel === 'function') {
            res.body.cancel().catch(() => {});
          }
        } catch {}

        // Some video CDNs reject HEAD (405/501/403 on HEAD) but allow GET Range: bytes=0-0
        if (!res || res.status === 405 || res.status === 501) {
          try {
            const out = await safeFetchFn(sampleSegUrl, {
              method: 'GET',
              headers: { ...probeHeaders, Range: 'bytes=0-0' },
              signal: AbortSignal.timeout(timeoutMs)
            }, { allowHttp: false, maxRedirects: 3 });
            res = out.response;
            if (res?.body && typeof res.body.cancel === 'function') {
              res.body.cancel().catch(() => {});
            }
          } catch {}
        }

        if (res && (res.status === 200 || res.status === 204 || res.status === 206)) {
          const acao = res.headers.get('access-control-allow-origin');
          if (isCorsAllowedHeader(acao, probeOrigin)) {
            allowed = true;
          }
        }
      } catch {
        allowed = false;
      }

      if (cache.size >= maxOrigins) {
        cache.delete(cache.keys().next().value);
      }
      cache.set(originKey, { allowed, at: Date.now() });
      return allowed;
    })().finally(() => {
      inflight.delete(originKey);
    });

    inflight.set(originKey, promise);
    return promise;
  }

  return {
    probe,
    clear() { cache.clear(); inflight.clear(); },
    size() { return cache.size; }
  };
}

/**
 * Bounded LRU in-memory micro-cache + in-flight request coalescer for Watch Party HLS segments.
 * Keeps memory strictly under maxBytes while eliminating duplicate upstream fetches when
 * multiple viewers in the same room watch the exact same segment simultaneously.
 */
class SegmentMicroCache {
  constructor({ maxBytes = 48 * 1024 * 1024, maxItemBytes = 6 * 1024 * 1024, ttlMs = 30000 } = {}) {
    this.maxBytes = Math.max(0, Number(maxBytes) || 0);
    this.maxItemBytes = Math.max(0, Number(maxItemBytes) || 0);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 30000);
    this.entries = new Map();
    this.inflight = new Map();
    this.totalBytes = 0;
  }

  get enabled() {
    return this.maxBytes > 0 && this.maxItemBytes > 0;
  }

  get(key) {
    if (!this.enabled) return null;
    const item = this.entries.get(key);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.delete(key);
      return null;
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, item);
    return item;
  }

  set(key, { status, contentType, body }) {
    if (!this.enabled || !Buffer.isBuffer(body)) return false;
    if (body.length === 0 || body.length > this.maxItemBytes || body.length > this.maxBytes) {
      return false;
    }
    if (this.entries.has(key)) {
      this.delete(key);
    }
    while (this.totalBytes + body.length > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      this.delete(oldestKey);
    }
    if (this.totalBytes + body.length > this.maxBytes) return false;
    this.entries.set(key, {
      status: status || 200,
      contentType: contentType || 'application/octet-stream',
      body,
      size: body.length,
      expiresAt: Date.now() + this.ttlMs
    });
    this.totalBytes += body.length;
    return true;
  }

  delete(key) {
    const existing = this.entries.get(key);
    if (!existing) return false;
    this.totalBytes = Math.max(0, this.totalBytes - existing.size);
    return this.entries.delete(key);
  }

  getInflight(key) {
    return this.inflight.get(key) || null;
  }

  setInflight(key, promise) {
    this.inflight.set(key, promise);
  }

  deleteInflight(key) {
    this.inflight.delete(key);
  }

  clear() {
    this.entries.clear();
    this.inflight.clear();
    this.totalBytes = 0;
  }

  stats() {
    return {
      items: this.entries.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
      inflight: this.inflight.size
    };
  }
}

module.exports = {
  isSegmentEligibleForDirect,
  isMediaEligibleForWorker,
  extractFirstEligibleSegmentUrl,
  parseStreamProxyWorkers,
  pickWorkerForUrl,
  signProxyUrlWithSecret,
  buildWorkerProxyUrl,
  selectWorkerUrlForMedia,
  rewriteM3u8Playlist,
  createDirectCorsProber,
  SegmentMicroCache
};
