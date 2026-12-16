const crypto = require('crypto');
const dns = require('dns').promises;
const http = require('http');
const https = require('https');
const { Readable } = require('stream');
const net = require('net');
const fs = require('fs');
const path = require('path');

const fallbackResolver = new dns.Resolver();
try { fallbackResolver.setServers(['1.1.1.1', '8.8.8.8']); } catch {}

const DATA_DIR = path.join(__dirname, '..', 'data');

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Loads an env var or falls back to a locally persisted random secret in data/<fileName>
 * so zero secrets are hardcoded in source code while Oracle Cloud restarts keep sessions alive.
 */
function getOrCreateLocalSecret(envName, fileName, byteLen = 32) {
  const fromEnv = process.env[envName];
  if (fromEnv && String(fromEnv).trim().length >= 8) {
    return String(fromEnv).trim();
  }
  ensureDataDir();
  const fullPath = path.join(DATA_DIR, fileName);
  try {
    if (fs.existsSync(fullPath)) {
      const existing = fs.readFileSync(fullPath, 'utf8').trim();
      if (existing.length >= 8) return existing;
    }
  } catch {}
  const generated = crypto.randomBytes(byteLen).toString('hex');
  try {
    fs.writeFileSync(fullPath, generated, { mode: 0o600 });
  } catch {}
  return generated;
}

const APP_SECRET = getOrCreateLocalSecret('JWT_SECRET', '.app_secret', 32);

function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Normalize Russian ё/Ё to е/Е and lowercase for search equivalence.
 */
function normYo(str) {
  return String(str == null ? '' : str)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .trim();
}

/**
 * Validate a hex color string (#rgb or #rrggbb) to prevent CSS injection.
 */
function sanitizeHexColor(color, fallback = '#22c55e') {
  const c = String(color || '').trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c) ? c : fallback;
}

/**
 * Validate image URLs (avatars, chat images) — only allow safe raster data URIs or https URLs.
 * Explicitly rejects SVG data URIs (XSS) and javascript: URLs.
 */
function isSafeImageUrl(url, maxLen = 2500000) {
  if (!url) return true;
  const s = String(url).trim();
  if (s.length > maxLen) return false;
  if (/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)) {
    return true;
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'https:') {
      return !isPrivateHostnameSync(u.hostname);
    }
  } catch {}
  return false;
}

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIPv6(ip) {
  const low = ip.toLowerCase().trim();
  if (low === '::' || low === '::1') return true;
  if (/^(?:0+:){7}0*[01]$/.test(low)) return true; // expanded :: or ::1
  if (low.startsWith('fc') || low.startsWith('fd')) return true; // ULA fc00::/7
  if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) return true; // link-local fe80::/10
  if (low.startsWith('ff')) return true; // multicast
  if (low.startsWith('100::')) return true; // discard-only 100::/64
  if (low.startsWith('2001:db8:')) return true; // documentation
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::a.b.c.d)
  const v4Match = low.match(/^(?:::ffff:|::|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) return isPrivateIPv4(v4Match[1]);
  // Hex form of IPv4-mapped (::ffff:7f00:1), IPv4-compatible (::7f00:1), or NAT64 (64:ff9b::7f00:1)
  const hexMatch = low.match(/^(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    const mapped = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    return isPrivateIPv4(mapped);
  }
  return false;
}

function isPrivateIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) return isPrivateIPv6(ip);
  return true;
}

function isPrivateHostnameSync(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal' ||
    h === 'metadata'
  ) {
    return true;
  }
  if (net.isIP(h)) return isPrivateIp(h);
  return false;
}

// Short-lived DNS safety cache (60s) to avoid repeated DNS round-trips on HLS segments
const dnsSafetyCache = new Map();

/**
 * Validates that rawUrl is an http(s) URL resolving exclusively to public, non-private IPs.
 * Protects against SSRF to localhost, RFC1918, cloud metadata (169.254.169.254), and IPv6 ULA.
 */
async function assertSafePublicUrl(rawUrl, { allowHttp = true, allowedHosts = null } = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Некорректный URL');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Некорректный формат URL');
  }

  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowHttp && proto === 'http:')) {
    throw new Error('Разрешены только HTTP/HTTPS URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Учётные данные в URL запрещены');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateHostnameSync(host)) {
    throw new Error('Доступ к локальным и внутренним адресам запрещён');
  }

  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const matched = allowedHosts.some(h => host === h || host.endsWith('.' + h));
    if (!matched) {
      throw new Error('Неразрешённый домен');
    }
  }

  // If literal IP, already checked by isPrivateHostnameSync
  if (net.isIP(host)) {
    return parsed;
  }

  const now = Date.now();
  const cached = dnsSafetyCache.get(host);
  if (cached && now - cached.at < 60000) {
    if (!cached.safe) throw new Error('Доступ к внутренним IP-адресам запрещён');
    return parsed;
  }

  let addrs = [];
  let usedFallback = false;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    // Fallback to public resolvers (1.1.1.1 / 8.8.8.8) when systemd-resolved fails on multi-hop wildcard CNAMEs
    try {
      const v4 = await fallbackResolver.resolve4(host).catch(() => []);
      const v6 = v4.length ? [] : await fallbackResolver.resolve6(host).catch(() => []);
      addrs = [
        ...v4.map(address => ({ address, family: 4 })),
        ...v6.map(address => ({ address, family: 6 }))
      ];
      usedFallback = addrs.length > 0;
    } catch {
      addrs = [];
    }
  }

  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw new Error('Не удалось разрешить домен');
  }

  for (const rec of addrs) {
    if (!rec || !rec.address || isPrivateIp(rec.address)) {
      if (dnsSafetyCache.size > 500) dnsSafetyCache.delete(dnsSafetyCache.keys().next().value);
      dnsSafetyCache.set(host, { safe: false, at: now, ips: [], usedFallback: false });
      throw new Error('Доступ к внутренним IP-адресам запрещён');
    }
  }

  if (dnsSafetyCache.size > 500) dnsSafetyCache.delete(dnsSafetyCache.keys().next().value);
  dnsSafetyCache.set(host, { safe: true, at: now, ips: addrs, usedFallback });
  return parsed;
}

/**
 * HMAC signature for /api/stream-proxy URLs so arbitrary third parties cannot abuse it as an open proxy.
 */
function signStreamProxy(rawUrl, headersJson = '') {
  return crypto
    .createHmac('sha256', APP_SECRET + ':stream-proxy')
    .update(`${rawUrl}|${headersJson || ''}`)
    .digest('base64url')
    .slice(0, 24);
}

function verifyStreamProxySignature(rawUrl, headersJson = '', sig = '') {
  if (!rawUrl || !sig) return false;
  const expected = signStreamProxy(rawUrl, headersJson || '');
  return timingSafeStringEqual(sig, expected);
}

// Persistent HTTP/HTTPS Keep-Alive agents to reuse TCP+TLS connections across HLS segments
const keepAliveHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 256,
  maxFreeSockets: 64,
  timeout: 60000,
  scheduling: 'lifo'
});

const keepAliveHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 256,
  maxFreeSockets: 64,
  timeout: 60000,
  scheduling: 'lifo'
});

function openPinnedStreamRequest(urlObj, ipRec, fetchOptions = {}) {
  return new Promise((resolve, reject) => {
    const isHttps = urlObj.protocol === 'https:';
    const mod = isHttps ? https : http;
    const method = (fetchOptions.method || 'GET').toUpperCase();
    const headers = { ...(fetchOptions.headers || {}) };
    if (!headers.Host && !headers.host) headers.Host = urlObj.host;
    if (!headers.Connection && !headers.connection) headers.Connection = 'keep-alive';

    const reqOpts = {
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttps ? 443 : 80),
      path: `${urlObj.pathname}${urlObj.search}`,
      method,
      headers,
      agent: isHttps ? keepAliveHttpsAgent : keepAliveHttpAgent
    };
    if (ipRec && ipRec.address) {
      reqOpts.lookup = (_host, opts, cb) => {
        if (typeof opts === 'function') return opts(null, ipRec.address, ipRec.family || (net.isIP(ipRec.address) || 4));
        if (opts && opts.all) return cb(null, [{ address: ipRec.address, family: ipRec.family || (net.isIP(ipRec.address) || 4) }]);
        return cb(null, ipRec.address, ipRec.family || (net.isIP(ipRec.address) || 4));
      };
    }
    if (isHttps) reqOpts.servername = urlObj.hostname;

    let settled = false;
    const req = mod.request(reqOpts, (incoming) => {
      if (settled) {
        incoming.resume();
        return;
      }
      settled = true;
      const hdrs = new Headers();
      for (const [k, v] of Object.entries(incoming.headers || {})) {
        if (Array.isArray(v)) {
          for (const item of v) hdrs.append(k, String(item));
        } else if (v !== undefined) {
          hdrs.set(k, String(v));
        }
      }
      const status = incoming.statusCode || 502;
      resolve({
        status,
        ok: status >= 200 && status < 300,
        headers: hdrs,
        stream: incoming,
        destroy: () => {
          try { incoming.destroy(); } catch {}
          try { req.destroy(); } catch {}
        }
      });
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    if (fetchOptions.signal) {
      if (fetchOptions.signal.aborted) {
        settled = true;
        req.destroy(new Error('Aborted'));
        reject(new Error('Aborted'));
        return;
      }
      const onAbort = () => {
        req.destroy(new Error('Aborted'));
        if (!settled) {
          settled = true;
          reject(new Error('Aborted'));
        }
      };
      fetchOptions.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => fetchOptions.signal.removeEventListener('abort', onAbort));
    }

    if (fetchOptions.body) {
      req.write(fetchOptions.body);
    }
    req.end();
  });
}

function fetchWithPinnedIp(urlObj, ipRec, fetchOptions = {}) {
  return openPinnedStreamRequest(urlObj, ipRec, fetchOptions).then((resObj) => {
    const incoming = resObj.stream;
    let webBody = null;
    const getWebBody = () => {
      if (!webBody) webBody = Readable.toWeb(incoming);
      return webBody;
    };
    const collectBuf = () => new Promise((resB, rejB) => {
      const chunks = [];
      incoming.on('data', c => chunks.push(c));
      incoming.on('end', () => resB(Buffer.concat(chunks)));
      incoming.on('error', rejB);
    });
    return {
      status: resObj.status,
      ok: resObj.ok,
      headers: resObj.headers,
      get body() { return getWebBody(); },
      async arrayBuffer() {
        const b = await collectBuf();
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      async text() {
        return (await collectBuf()).toString('utf8');
      },
      async json() {
        return JSON.parse((await collectBuf()).toString('utf8'));
      }
    };
  });
}

// Short-lived redirect cache (5 min) so repeated MP4 Range requests skip slow 302 redirectors (e.g. stream.voidboost.one)
const streamRedirectCache = new Map();
const STREAM_REDIRECT_TTL = 5 * 60 * 1000;

/**
 * High-throughput Keep-Alive streaming HTTP(S) client with SSRF validation on every redirect hop.
 * Returns a native Node IncomingMessage stream (no WebStream conversion, no memory buffering).
 */
async function safeStreamPublic(rawUrl, fetchOptions = {}, { allowHttp = true, allowedHosts = null, maxRedirects = 5 } = {}) {
  const origUrl = String(rawUrl || '');
  const cachedRedir = streamRedirectCache.get(origUrl);
  const usingCached = !!(cachedRedir && (Date.now() - cachedRedir.at) < STREAM_REDIRECT_TTL);

  const runAttempt = async (startUrl) => {
    let currentUrl = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const parsedUrl = await assertSafePublicUrl(currentUrl, { allowHttp, allowedHosts: hop === 0 ? allowedHosts : null });
      const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const cached = dnsSafetyCache.get(host);
      const ipRec = net.isIP(host)
        ? { address: host, family: net.isIP(host) }
        : (cached && cached.ips && cached.ips[0] ? cached.ips[0] : null);

      const res = await openPinnedStreamRequest(parsedUrl, ipRec, fetchOptions);

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) return { ...res, finalUrl: currentUrl, hops: hop };
        // Drain small redirect body so Keep-Alive socket is cleanly returned to pool
        if (res.stream) res.stream.resume();
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      return { ...res, finalUrl: currentUrl, hops: hop };
    }
    throw new Error('Слишком много перенаправлений');
  };

  if (usingCached) {
    try {
      const res = await runAttempt(cachedRedir.url);
      if (res.status >= 200 && res.status < 300) {
        return res;
      }
      if (res.stream) res.stream.resume();
    } catch {}
    streamRedirectCache.delete(origUrl);
  }

  const res = await runAttempt(origUrl);
  if (res.hops > 0 && res.status >= 200 && res.status < 300 && res.finalUrl && res.finalUrl !== origUrl) {
    if (streamRedirectCache.size >= 500) {
      streamRedirectCache.delete(streamRedirectCache.keys().next().value);
    }
    streamRedirectCache.set(origUrl, { url: res.finalUrl, at: Date.now() });
  }
  return res;
}

/**
 * Fetch a public URL while validating EVERY redirect hop against SSRF BEFORE connecting.
 * Falls back to pinned public-DNS transport if system DNS (systemd-resolved) cannot resolve wildcard CNAMEs.
 */
async function safeFetchPublic(rawUrl, fetchOptions = {}, { allowHttp = true, allowedHosts = null, maxRedirects = 5 } = {}) {
  let currentUrl = String(rawUrl || '');
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsedUrl = await assertSafePublicUrl(currentUrl, { allowHttp, allowedHosts: hop === 0 ? allowedHosts : null });
    const host = parsedUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const cached = dnsSafetyCache.get(host);

    let res;
    if (cached && cached.usedFallback && cached.ips && cached.ips[0]) {
      res = await fetchWithPinnedIp(parsedUrl, cached.ips[0], fetchOptions);
    } else {
      try {
        res = await fetch(currentUrl, {
          ...fetchOptions,
          redirect: 'manual'
        });
      } catch (err) {
        const code = err?.cause?.code || err?.code || '';
        if ((code === 'ENOTFOUND' || code === 'EAI_AGAIN') && cached && cached.ips && cached.ips[0]) {
          res = await fetchWithPinnedIp(parsedUrl, cached.ips[0], fetchOptions);
        } else {
          throw err;
        }
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { response: res, finalUrl: currentUrl };
      // Drain/cancel body to free socket
      if (res.body && typeof res.body.cancel === 'function') {
        res.body.cancel().catch(() => {});
      }
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    return { response: res, finalUrl: currentUrl };
  }
  throw new Error('Слишком много перенаправлений');
}

/**
 * Lightweight sliding-window in-memory rate limiter middleware (no external deps).
 */
function createRateLimiter({ windowMs = 60000, max = 60, message = 'Слишком много запросов. Подождите немного.' } = {}) {
  const hits = new Map();
  const MAX_KEYS = 5000;
  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, arr] of hits.entries()) {
      const kept = arr.filter(t => t > cutoff);
      if (kept.length === 0) hits.delete(k);
      else hits.set(k, kept);
    }
  }, Math.max(15000, windowMs));
  if (typeof timer.unref === 'function') timer.unref();

  return (req, res, next) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').trim();
    const now = Date.now();
    const cutoff = now - windowMs;
    let arr = hits.get(ip);
    if (!arr) {
      if (hits.size >= MAX_KEYS) {
        hits.delete(hits.keys().next().value);
      }
      arr = [];
      hits.set(ip, arr);
    }
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (arr.length >= max) {
      return res.status(429).json({ error: message });
    }
    arr.push(now);
    next();
  };
}

module.exports = {
  APP_SECRET,
  getOrCreateLocalSecret,
  timingSafeStringEqual,
  normYo,
  sanitizeHexColor,
  isSafeImageUrl,
  assertSafePublicUrl,
  safeFetchPublic,
  safeStreamPublic,
  keepAliveHttpAgent,
  keepAliveHttpsAgent,
  signStreamProxy,
  verifyStreamProxySignature,
  createRateLimiter
};
