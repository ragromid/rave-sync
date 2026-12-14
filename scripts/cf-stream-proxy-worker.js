/**
 * oulo — Cloudflare Worker Stream Proxy (Path 3: Multi-IP / High-Bandwidth Offload)
 *
 * Deploy (FREE up to 100,000 requests/day per Cloudflare account):
 *   1. Cloudflare Dashboard -> Workers & Pages -> Create Worker -> paste this file -> Deploy
 *   2. Worker Settings -> Variables and Secrets -> Add Secret:
 *        STREAM_PROXY_SECRET = <same value as STREAM_PROXY_WORKER_SECRET (or JWT_SECRET) in your VPS .env>
 *   3. On your VPS in .env add:
 *        STREAM_PROXY_WORKERS=https://your-worker-1.workers.dev,https://your-worker-2.workers.dev
 *        STREAM_PROXY_WORKER_SECRET=<same secret>
 *   4. Restart PM2: pm2 restart ravelampa --update-env
 *
 * Security:
 *   - Verifies HMAC-SHA256 signature (`sig`) matching oulo's signProxyUrlWithSecret()
 *   - Blocks non-HTTP(S) schemes, embedded URL credentials, and loopback/private/metadata hosts
 *   - Enforces strict outbound request header allowlist
 *   - Streams binary video segments directly without buffering in Worker memory
 */

const ALLOWED_REQ_HEADERS = new Set([
  'user-agent',
  'referer',
  'origin',
  'accept',
  'accept-language'
]);

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function isBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata' ||
    h === 'metadata.google.internal' ||
    h === '::' ||
    h === '::1'
  ) {
    return true;
  }
  // IPv4 private / loopback / link-local / CGNAT / multicast checks
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a > 255 || b > 255 || Number(ipv4[3]) > 255 || Number(ipv4[4]) > 255) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  // IPv6 private / ULA / link-local / multicast
  if (h.includes(':')) {
    if (
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('fe8') ||
      h.startsWith('fe9') ||
      h.startsWith('fea') ||
      h.startsWith('feb') ||
      h.startsWith('ff') ||
      h.startsWith('::ffff:127.') ||
      h.startsWith('::ffff:10.') ||
      h.startsWith('::ffff:192.168.') ||
      h.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }
  return false;
}

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

async function verifySignature(rawUrl, headersJson, sig, secret) {
  if (!rawUrl || !sig || !secret) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(`${secret}:stream-proxy`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${rawUrl}|${headersJson || ''}`));
  const expected = toBase64Url(new Uint8Array(mac)).slice(0, 24);
  return timingSafeEqualStr(sig, expected);
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Range, If-Range, Origin, Accept',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type, Accept-Ranges, ETag, X-Oulo-Worker',
    'Vary': 'Origin, Range',
    ...extra
  };
}

function isAllowedTargetUrl(parsed) {
  return (
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    !parsed.username &&
    !parsed.password &&
    !isBlockedHost(parsed.hostname)
  );
}

async function fetchWithSafeRedirects(initialUrl, init, maxRedirects = 5) {
  let current = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await fetch(current.toString(), { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      let nextUrl;
      try {
        nextUrl = new URL(loc, current);
      } catch {
        return new Response('Invalid redirect URL', { status: 502, headers: corsHeaders() });
      }
      if (!isAllowedTargetUrl(nextUrl)) {
        return new Response('Blocked redirect target', { status: 403, headers: corsHeaders() });
      }
      current = nextUrl;
      continue;
    }
    return res;
  }
  return new Response('Too many redirects', { status: 502, headers: corsHeaders() });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders({ 'Access-Control-Max-Age': '86400' }) });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405, headers: corsHeaders() });
    }

    const reqUrl = new URL(request.url);
    if (reqUrl.pathname === '/health') {
      const configured = Boolean(String(env?.STREAM_PROXY_SECRET || '').trim());
      return new Response(
        JSON.stringify({ ok: configured, service: 'oulo-stream-proxy-worker', version: 'oulo_147' }),
        { status: configured ? 200 : 500, headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' }) }
      );
    }

    const secret = String(env?.STREAM_PROXY_SECRET || '').trim();
    if (!secret) {
      return new Response('Worker misconfigured: missing STREAM_PROXY_SECRET', { status: 500, headers: corsHeaders() });
    }

    const targetUrl = reqUrl.searchParams.get('url') || '';
    const rawHeadersParam = reqUrl.searchParams.get('headers') || '';
    const sig = reqUrl.searchParams.get('sig') || '';

    let parsedTarget;
    try {
      parsedTarget = new URL(targetUrl);
    } catch {
      return new Response('Invalid stream URL', { status: 400, headers: corsHeaders() });
    }

    if (!isAllowedTargetUrl(parsedTarget)) {
      return new Response('Blocked target URL', { status: 403, headers: corsHeaders() });
    }

    const sigOk = await verifySignature(targetUrl, rawHeadersParam, sig, secret);
    if (!sigOk) {
      return new Response('Invalid or missing signature', { status: 403, headers: corsHeaders() });
    }

    const outHeaders = new Headers({
      'User-Agent': DEFAULT_UA,
      'Accept': '*/*'
    });

    if (rawHeadersParam) {
      try {
        const parsedHdrs = JSON.parse(rawHeadersParam);
        if (parsedHdrs && typeof parsedHdrs === 'object') {
          for (const [k, v] of Object.entries(parsedHdrs)) {
            const kl = k.toLowerCase();
            if (kl.startsWith('x-oulo-')) continue;
            if (typeof v === 'string' && v && ALLOWED_REQ_HEADERS.has(kl)) {
              outHeaders.set(k, v);
            }
          }
        }
      } catch {}
    }

    const range = request.headers.get('range');
    if (range) outHeaders.set('Range', range);
    const ifRange = request.headers.get('if-range');
    if (ifRange) outHeaders.set('If-Range', ifRange);

    let upstream;
    try {
      upstream = await fetchWithSafeRedirects(parsedTarget, {
        method: request.method,
        headers: outHeaders,
        cf: {
          cacheEverything: !range,
          cacheTtlByStatus: { '200-299': 180, '404': 5, '500-599': 0 }
        }
      }, 5);
    } catch (err) {
      return new Response(`Upstream error: ${err?.message || 'fetch failed'}`, { status: 502, headers: corsHeaders() });
    }

    const respHeaders = new Headers(corsHeaders());
    const copyKeys = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified'];
    for (const k of copyKeys) {
      const v = upstream.headers.get(k);
      if (v) respHeaders.set(k, v);
    }
    if (!respHeaders.has('accept-ranges') && (range || upstream.status === 206 || /video\/mp4/i.test(respHeaders.get('content-type') || ''))) {
      respHeaders.set('Accept-Ranges', 'bytes');
    }
    respHeaders.set('Cache-Control', range ? 'no-store' : 'public, max-age=180');
    respHeaders.set('X-Oulo-Worker', '1');

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: respHeaders
    });
  }
};
