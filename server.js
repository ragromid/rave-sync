const fs = require('fs');
const path = require('path');
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const rawLine of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) process.env[key] = val;
    }
  }
} catch {}

const express = require('express');
const http = require('http');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { Readable, pipeline } = require('stream');
const { Server } = require('socket.io');

const db = require('./src/db');
const z01 = require('./src/z01');
const rezka = require('./src/rezka');
const kinogo = require('./src/kinogo');
const filmcehennemi = require('./src/filmcehennemi');
const diziyou = require('./src/diziyou');
const filmpalast = require('./src/filmpalast');
const vidsrc = require('./src/vidsrc');
const origsubs = require('./src/origsubs');
const availability = require('./src/availability');
const webPush = require('./src/push');
const streamProxyHelper = require('./src/streamProxyHelper');
const {
  APP_SECRET,
  getOrCreateLocalSecret,
  timingSafeStringEqual,
  isSafeImageUrl,
  assertSafePublicUrl,
  safeFetchPublic,
  safeStreamPublic,
  signStreamProxy,
  verifyStreamProxySignature,
  createRateLimiter
} = require('./src/netsec');

async function sendPushToUser(userId, payload) {
  if (!userId || !payload) return;
  // Skip OS Web Push if user has an active visible window connected via Socket.IO
  if (!payload.forcePush) {
    const sids = userSockets.get(userId);
    if (sids && sids.size > 0) {
      for (const sid of sids) {
        const meta = socketMeta.get(sid);
        if (meta && meta.visible !== false) {
          return;
        }
      }
    }
  }
  const subs = db.getUserPushSubscriptions(userId);
  if (!subs || subs.length === 0) return;
  await Promise.all(subs.map(async (sub) => {
    const res = await webPush.sendWebPush(sub, payload);
    if (res.status === 404 || res.status === 410) {
      db.removeUserPushSubscription(userId, sub.endpoint);
    }
  }));
}

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

// Built-in lightweight Brotli / Gzip response compression for text/JSON/JS/CSS (0 extra npm deps)
const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:javascript|json|manifest\+json|vnd\.apple\.mpegurl)|image\/svg\+xml)/i;
app.use((req, res, next) => {
  if (req.path === '/api/stream-proxy' || req.path.startsWith('/api/uploads/stream/')) return next();
  const ae = String(req.headers['accept-encoding'] || '');
  const useBr = /\bbr\b/i.test(ae);
  const useGzip = !useBr && /\bgzip\b/i.test(ae);
  if (!useBr && !useGzip) return next();

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  const origWriteHead = res.writeHead.bind(res);
  let encoder = null;
  let decided = false;

  function initEncoder() {
    if (decided) return;
    decided = true;
    const ct = String(res.getHeader('Content-Type') || '');
    const ce = res.getHeader('Content-Encoding');
    if (ce || !COMPRESSIBLE_RE.test(ct) || res.statusCode === 204 || res.statusCode === 304 || req.method === 'HEAD') {
      return;
    }
    res.removeHeader('Content-Length');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Encoding', useBr ? 'br' : 'gzip');
    encoder = useBr
      ? zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
      : zlib.createGzip({ level: 6 });
    encoder.on('data', chunk => origWrite(chunk));
    encoder.on('drain', () => res.emit('drain'));
    encoder.on('end', () => {
      if (!res.writableEnded) origEnd();
    });
    encoder.on('error', () => {
      if (!res.writableEnded) try { origEnd(); } catch {}
    });
    res.on('close', () => {
      if (encoder && !encoder.destroyed) encoder.destroy();
    });
  }

  res.writeHead = (statusCode, statusMessage, headers) => {
    if (typeof statusMessage === 'object' && statusMessage !== null) {
      headers = statusMessage;
      statusMessage = undefined;
    }
    if (headers && typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers)) {
        res.setHeader(k, v);
      }
    }
    res.statusCode = statusCode;
    initEncoder();
    return statusMessage !== undefined ? origWriteHead(statusCode, statusMessage) : origWriteHead(statusCode);
  };

  res.write = (chunk, encoding, cb) => {
    initEncoder();
    if (encoder) {
      if (typeof encoding === 'function') return encoder.write(chunk, encoding);
      return encoder.write(chunk, encoding, cb);
    }
    return origWrite(chunk, encoding, cb);
  };
  res.end = (chunk, encoding, cb) => {
    initEncoder();
    if (encoder) {
      if (typeof chunk === 'function') {
        encoder.end(chunk);
      } else if (typeof encoding === 'function') {
        if (chunk !== undefined) encoder.write(chunk);
        encoder.end(encoding);
      } else {
        if (chunk !== undefined) encoder.write(chunk, encoding);
        encoder.end(cb);
      }
      return res;
    }
    return origEnd(chunk, encoding, cb);
  };
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use((err, req, res, next) => {
  if (err && (err instanceof SyntaxError || err.type === 'entity.parse.failed')) {
    return res.status(400).json({ error: 'Некорректный JSON в запросе' });
  }
  next(err);
});

// Optional Canonical Origin Redirect (enabled ONLY when PUBLIC_ORIGIN env var is explicitly set)
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || '').replace(/\/+$/, '');
if (PUBLIC_ORIGIN) {
  let pubHost = '';
  try { pubHost = new URL(PUBLIC_ORIGIN).host.toLowerCase(); } catch {}
  if (pubHost) {
    app.use((req, res, next) => {
      const rawHost = String(req.headers.host || '').trim().toLowerCase();
      const hostname = rawHost.split(':')[0];
      const isLocal = hostname === '127.0.0.1' || hostname === 'localhost';
      if (!isLocal && rawHost && rawHost !== pubHost) {
        return res.redirect(301, `${PUBLIC_ORIGIN}${req.originalUrl}`);
      }
      next();
    });
  }
}

// Защита от индексации, AI-скраперов, клонирования сайта и базовые security-заголовки
const AI_SCRAPER_UA_RE = /(?:GPTBot|ChatGPT-User|OAI-SearchBot|ClaudeBot|Claude-Web|anthropic-ai|Google-Extended|PerplexityBot|Perplexity-User|CCBot|Bytespider|Applebot-Extended|Meta-ExternalAgent|Meta-ExternalFetcher|Amazonbot|Diffbot|YouBot|cohere-ai|ImagesiftBot|Omgilibot|Scrapy|HTTrack|WebCopier|SiteSucker|Teleport|Wget|curl\/|python-requests|python-urllib|aiohttp|httpx|Go-http-client|libwww-perl|HeadlessChrome|PhantomJS|SlimerJS|Playwright|Puppeteer)/i;
const RAW_SOURCE_BLOCK_RE = /^\/(?:app\.js|styles\.css|en\.js|de\.js|tr\.js|.*\.map|(?:\.|src\/|scripts\/))/i;

app.use((req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noai, noimageai');
  res.setHeader('TDM-Reservation', '1');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!req.path.startsWith('/msx/') && req.path !== '/api/stream-proxy' && !req.path.startsWith('/api/uploads/stream/')) {
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  }

  // Always allow robots.txt so compliant crawlers see explicit Disallow rules
  if (req.path === '/robots.txt') return next();

  // Block raw unminified source files, source maps, and dotfiles everywhere
  if (RAW_SOURCE_BLOCK_RE.test(req.path)) {
    return res.status(404).end();
  }

  // Block automated AI scrapers / site cloners on public production traffic (exempt localhost for dev/testing)
  const hostHeader = String(req.headers.host || '').split(':')[0].toLowerCase();
  const isLocalReq = hostHeader === '127.0.0.1' || hostHeader === 'localhost';
  if (!isLocalReq && req.path !== '/api/stream-proxy' && !req.path.startsWith('/downloads/')) {
    const ua = String(req.headers['user-agent'] || '').trim();
    if (!ua || AI_SCRAPER_UA_RE.test(ua)) {
      return res.status(403).type('text/plain').send('Access denied');
    }
  }
  next();
});

const authLimiter = createRateLimiter({ windowMs: 60000, max: 25, message: 'Слишком много попыток входа. Попробуйте через минуту.' });
const adminLoginLimiter = createRateLimiter({ windowMs: 60000, max: 10, message: 'Слишком много попыток входа в админ-панель.' });
const proxyLimiter = createRateLimiter({ windowMs: 60000, max: 2500, message: 'Превышен лимит запросов к видеопрокси.' });

// Dynamic OpenGraph social preview & Zero-RTT Bootstrap HTML Renderer
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATIC_MEM_CACHE = new Map();
const STATIC_MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function getPrecompressedStaticAsset(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  const contentType = STATIC_MIME[ext];
  if (!contentType) return null;
  const fullPath = path.resolve(PUBLIC_DIR, '.' + relPath);
  if (!fullPath.startsWith(PUBLIC_DIR + path.sep)) return null;
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    const prev = STATIC_MEM_CACHE.get(fullPath);
    if (prev && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) return prev;
    const raw = fs.readFileSync(fullPath);
    const br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 }
    });
    const gzip = zlib.gzipSync(raw, { level: 7 });
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, raw, br, gzip, etag, contentType };
    STATIC_MEM_CACHE.set(fullPath, entry);
    return entry;
  } catch {
    return null;
  }
}

let cachedIndexHtml = '';
let cachedIndexMtime = 0;
function getIndexHtmlTemplate() {
  try {
    const idxPath = path.join(PUBLIC_DIR, 'index.html');
    const st = fs.statSync(idxPath);
    if (!cachedIndexHtml || cachedIndexMtime !== st.mtimeMs) {
      cachedIndexHtml = fs.readFileSync(idxPath, 'utf8');
      cachedIndexMtime = st.mtimeMs;
    }
    return cachedIndexHtml;
  } catch {
    return '';
  }
}

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sizeTmdbUrlServer(url, size) {
  if (!url || !size) return '';
  return String(url).replace(/\/t\/p\/(?:original|w\d+)\//i, `/t/p/${size}/`);
}

const LOCALIZED_TITLES = {
  tr: 'oulo — birlikte izle',
  de: 'oulo — zusammen schauen',
  en: 'oulo — watch together'
};

function renderBootstrappedIndexHtml(lang = 'ru', extraHeadTags = '') {
  let html = getIndexHtmlTemplate();
  if (!html) return '';
  const normLang = (lang === 'tr' || lang === 'de' || lang === 'en') ? lang : 'ru';
  if (LOCALIZED_TITLES[normLang]) {
    html = html
      .replace('<html lang="ru">', `<html lang="${normLang}">`)
      .replace('<title>oulo — совместный просмотр</title>', `<title>${LOCALIZED_TITLES[normLang]}</title>`);
  }

  const preloadTags = [];
  if (extraHeadTags) preloadTags.push(extraHeadTags);

  let inlineFeedScript = '';
  const warmFeed = typeof z01.getCachedCatalogFeed === 'function'
    ? z01.getCachedCatalogFeed('trending', 1, normLang)
    : null;
  if (warmFeed && Array.isArray(warmFeed.results) && warmFeed.results.length > 0) {
    const heroCandidate = warmFeed.results.find(m => m && !m.is_upcoming && m.has_backdrop !== false && m.backdrop && m.backdrop_path)
      || warmFeed.results.find(m => m && !m.is_upcoming && (m.backdrop || m.poster));
    if (heroCandidate) {
      const heroImg = sizeTmdbUrlServer(heroCandidate.backdrop || heroCandidate.poster_hq || heroCandidate.poster || '', 'w1280');
      if (heroImg) {
        preloadTags.push(`<link rel="preload" as="image" href="${escapeHtmlAttr(heroImg)}" fetchpriority="high" />`);
      }
      if (heroCandidate.logo) {
        preloadTags.push(`<link rel="preload" as="image" href="${escapeHtmlAttr(heroCandidate.logo)}" crossorigin="anonymous" />`);
      }
    }
    const payload = {
      category: 'trending',
      lang: normLang,
      page: warmFeed.page || 1,
      total_pages: warmFeed.total_pages || 1,
      results: warmFeed.results
    };
    inlineFeedScript = `<script>window.__OULO_INIT_FEED__=${safeInlineJson(payload)};</script>\n  `;
  }

  if (preloadTags.length > 0) {
    html = html.replace('</head>', `  ${preloadTags.join('\n  ')}\n</head>`);
  }
  if (inlineFeedScript) {
    if (html.includes('<!--OULO_BOOTSTRAP-->')) {
      html = html.replace('<!--OULO_BOOTSTRAP-->', inlineFeedScript.trim());
    } else {
      html = html.replace('</body>', `  ${inlineFeedScript}</body>`);
    }
  }
  return html;
}

function maybeRedirectToAccountLang(req, res, currentLang) {
  const ua = String(req.headers['user-agent'] || '');
  if (/facebookexternalhit|TelegramBot|Twitterbot|WhatsApp|Discordbot|Slackbot|vkShare|Googlebot|bingbot|YandexBot/i.test(ua)) {
    return false;
  }
  if (req.query && req.query.noredir === '1') return false;
  try {
    const cookies = parseCookies(req.headers.cookie);
    const rawToken = cookies.ravelampa_token || '';
    if (!rawToken) return false;
    const payload = db.verifyToken(rawToken);
    if (!payload || !payload.id) return false;
    const user = db.getUserById(payload.id);
    const userLang = (user && (user.lang === 'ru' || user.lang === 'tr' || user.lang === 'de' || user.lang === 'en')) ? user.lang : '';
    if (!userLang || userLang === currentLang) return false;
    const langMatch = req.path.match(/^\/(tr|de|en)(\/|$)/i);
    let basePath = langMatch ? (req.path.slice(3) || '/') : (req.path || '/');
    if (basePath === '/index.html') basePath = '/';
    const nextPath = userLang === 'ru'
      ? basePath
      : (basePath === '/' ? `/${userLang}/` : `/${userLang}${basePath}`);
    const qIdx = (req.originalUrl || '').indexOf('?');
    const qs = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.redirect(302, nextPath + qs);
    return true;
  } catch {
    return false;
  }
}

app.get(['/', '/index.html'], (req, res) => {
  if (maybeRedirectToAccountLang(req, res, 'ru')) return;
  const roomCode = String(req.query.room || '').replace(/^#/, '').trim();
  const ogTags = roomCode ? buildRoomOgTags(roomCode) : '';
  const html = renderBootstrappedIndexHtml('ru', ogTags);
  if (!html) return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(html);
});

// ================= MEDIA STATION X (MSX) SMART TV PORTAL (LIKE LAMPA.MX) =================
function buildMsxStartJson(req) {
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
  const hostname = rawHost.split(':')[0].toLowerCase();
  const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';
  const proto = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : (isLocal ? 'http' : 'https');
  const origin = PUBLIC_ORIGIN || (rawHost ? `${proto}://${rawHost}` : 'https://oulo.duckdns.org');
  return {
    name: 'oulo',
    version: '1.0.0',
    parameter: `menu:request:interaction:init@${origin}/msx/plugin.html`
  };
}

app.options(['/msx/*', '/start.json'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.sendStatus(204);
});

app.get(['/msx/start.json', '/start.json', '/msx', '/msx/'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.json(buildMsxStartJson(req));
});

app.get(['/msx/plugin.html', '/msx/index.html'], (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'msx', 'plugin.html'));
});

// ================= DEDICATED DESKTOP APP DOWNLOAD PAGE & BINARY HOSTING =================
const DOWNLOADS_DIR = path.join(__dirname, 'data', 'downloads');
const ALLOWED_DOWNLOAD_FILES = new Set(['oulo-desktop.exe', 'ffmpeg.exe']);

app.get(['/download', '/app', '/desktop'], (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'download.html'));
});

app.get('/api/desktop/release', (req, res) => {
  try {
    const exePath = path.join(DOWNLOADS_DIR, 'oulo-desktop.exe');
    if (!fs.existsSync(exePath)) {
      return res.json({ ok: true, available: false, version: '1.1', downloadUrl: '/downloads/oulo-desktop.exe', pageUrl: '/download' });
    }
    const st = fs.statSync(exePath);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.json({
      ok: true,
      available: true,
      version: '1.1',
      filename: 'oulo-desktop.exe',
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
      downloadUrl: '/downloads/oulo-desktop.exe',
      pageUrl: '/download'
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/downloads/:filename', (req, res) => {
  const filename = String(req.params.filename || '').trim();
  if (!ALLOWED_DOWNLOAD_FILES.has(filename)) {
    return res.status(404).send('Not found');
  }
  const filePath = path.join(DOWNLOADS_DIR, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Binary not uploaded yet');
  }
  res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.sendFile(filePath);
});

// Zero-I/O, Zero-CPU RAM Pre-Compressed Static Asset Server for JS/CSS/JSON/SVG
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const asset = getPrecompressedStaticAsset(req.path);
  if (!asset) return next();

  const hasVersion = Boolean(req.query && req.query.v);
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('ETag', asset.etag);
  res.setHeader('Vary', 'Accept-Encoding');
  res.setHeader(
    'Cache-Control',
    hasVersion ? 'public, max-age=31536000, immutable' : 'public, max-age=3600, must-revalidate'
  );

  if (req.headers['if-none-match'] === asset.etag) {
    return res.status(304).end();
  }

  const ae = String(req.headers['accept-encoding'] || '');
  let body = asset.raw;
  if (/\bbr\b/i.test(ae)) {
    res.setHeader('Content-Encoding', 'br');
    body = asset.br;
  } else if (/\bgzip\b/i.test(ae)) {
    res.setHeader('Content-Encoding', 'gzip');
    body = asset.gzip;
  }
  res.setHeader('Content-Length', String(body.length));
  if (req.method === 'HEAD') return res.status(200).end();
  return res.status(200).end(body);
});

app.use(express.static(PUBLIC_DIR, {
  index: false,
  etag: true,
  setHeaders(res, filePath) {
    if (/\.(html)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    } else if (/\.(js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    } else if (/\.(png|jpg|jpeg|webp|svg|ico|woff2)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    }
  }
}));

// Active rooms in memory (persisted to local DB for restart resilience)
// roomCode -> roomObject
const rooms = new Map();
// userId -> Set of socketIds
const userSockets = new Map();
// socketId -> { userId, roomCode, visible, isTv }
const socketMeta = new Map();

function findLiveRoom(rawCode) {
  const raw = String(rawCode || '').replace(/^#/, '').trim();
  if (!raw) return null;
  return rooms.get(raw) || rooms.get(raw.toUpperCase()) || rooms.get(raw.toLowerCase()) || null;
}

function findOrWakePersonalRoom(rawCode, joiningUser = null) {
  const existing = findLiveRoom(rawCode);
  if (existing) return existing;
  const slug = db.normalizePersonalRoomSlug(rawCode);
  if (!slug) return null;
  const owner = db.getUserByPersonalRoomSlug(slug);
  if (!owner || !owner.personalRoom) return null;

  const pr = owner.personalRoom;
  const room = {
    code: pr.slug,
    name: pr.name || `Кинозал ${owner.displayName}`,
    isPublic: !!pr.isPublic,
    isPersonal: true,
    personalOwnerId: owner.id,
    personalOwnerName: owner.displayName || owner.username,
    creatorId: owner.id,
    hostId: (joiningUser && joiningUser.id === owner.id) ? owner.id : (joiningUser ? joiningUser.id : owner.id),
    hostOnlyControl: !!pr.hostOnlyControl,
    createdAt: Date.now(),
    participants: new Map(),
    media: null,
    playback: { playing: false, currentTime: 0, rate: 1, updatedAt: Date.now() },
    queue: [],
    messages: [],
    viewOnceStore: {}
  };
  rooms.set(room.code, room);
  return room;
}

function buildRoomOgTags(rawCode) {
  const clean = String(rawCode || '').replace(/^#/, '').trim();
  if (!clean) return '';
  hydrateRoomsFromDb();
  const room = findLiveRoom(clean);
  let ogTitle = '';
  let ogDesc = '';
  let ogImage = '';
  if (room) {
    const isPriv = room.isPublic === false;
    const mediaTitle = isPriv ? (room.isPersonal ? room.name : 'Приватная комната') : (room.media?.title || room.name || 'Совместный просмотр');
    const epTag = !isPriv && room.media?.season && room.media?.episode ? ` (S${room.media.season}E${room.media.episode})` : '';
    const viewers = Math.max(1, getUniqueParticipants(room).length || 1);
    ogTitle = room.isPersonal
      ? `${room.name} — Личный зал /room/${room.code} в oulo`
      : (isPriv ? `Приватная комната #${room.code} в oulo` : `${mediaTitle}${epTag} — Комната #${room.code} в oulo`);
    ogDesc = isPriv
      ? 'Присоединяйтесь к совместному просмотру по приглашению.'
      : `Сейчас смотрят: ${viewers} чел. Присоединяйтесь к синхронному просмотру в 1 клик!`;
    ogImage = isPriv ? '' : (room.media?.backdrop || room.media?.poster || '');
  } else {
    const owner = db.getUserByPersonalRoomSlug(clean);
    if (!owner || !owner.personalRoom) return '';
    ogTitle = `${owner.personalRoom.name} — Личный зал в oulo`;
    ogDesc = `Постоянный кинозал ${owner.displayName}. Откройте ссылку, чтобы смотреть фильмы синхронно.`;
  }
  return [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="oulo" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(ogTitle)}" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(ogDesc)}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(ogTitle)}" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(ogDesc)}" />`,
    ogImage ? `<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />` : '',
    ogImage ? `<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}" />` : ''
  ].filter(Boolean).join('\n  ');
}

function persistRoomsToDb(immediate = true) {
  const out = {};
  for (const [code, r] of rooms.entries()) {
    out[code] = {
      code: r.code,
      name: r.name,
      isPublic: r.isPublic,
      isPersonal: !!r.isPersonal,
      personalOwnerId: r.personalOwnerId || null,
      personalOwnerName: r.personalOwnerName || '',
      creatorId: r.creatorId || r.hostId,
      hostId: r.hostId,
      hostOnlyControl: !!r.hostOnlyControl,
      createdAt: r.createdAt,
      participants: Array.from(r.participants.values()).map(p => ({
        socketId: p.socketId,
        id: p.id,
        username: p.username,
        displayName: p.displayName,
        avatar: p.avatar,
        avatarFrame: p.avatarFrame || 'none',
        moodStatus: p.moodStatus || '',
        statusText: p.statusText || '',
        accentTheme: p.accentTheme || 'emerald',
        color: p.color,
        inVoice: !!p.inVoice,
        muted: !!p.muted
      })),
      media: r.media,
      playback: r.playback,
      queue: Array.isArray(r.queue) ? r.queue.slice(0, 30) : [],
      messages: (r.messages || []).slice(-30).map(m => ({
        id: m.id,
        system: !!m.system,
        user: m.user ? {
          id: m.user.id,
          displayName: m.user.displayName,
          avatar: m.user.avatar,
          color: m.user.color
        } : null,
        text: m.text,
        hasPhoto: !!m.hasPhoto,
        imageUrl: (m.imageUrl && !m.imageUrl.startsWith('data:')) ? m.imageUrl : '',
        createdAt: m.createdAt,
        reactions: m.reactions || {}
      }))
      // Intentionally omit viewOnceStore from DB persistence (ephemeral in-memory only)
    };
  }
  db.saveRoomsSnapshot(out, immediate);
}

function pruneDeadParticipants(room) {
  if (!room || !room.participants) return 0;
  const now = Date.now();
  const activeSockets = (typeof io !== 'undefined' && io && io.sockets && io.sockets.sockets) ? io.sockets.sockets : null;
  let removed = false;
  for (const [key, p] of room.participants.entries()) {
    if (String(key).startsWith('http_')) {
      const ts = (p && (p.joinedAt || p.lastSeenAt)) || room.createdAt || 0;
      // HTTP placeholder only bridges room create/join until Socket.io connects (45s max)
      if (now - ts > 45000) {
        room.participants.delete(key);
        removed = true;
      }
    } else if (activeSockets && !activeSockets.has(key)) {
      room.participants.delete(key);
      removed = true;
    }
  }
  if (removed && room.participants.size > 0 && !Array.from(room.participants.values()).some(p => p.id === room.hostId)) {
    const remaining = Array.from(room.participants.values());
    room.hostId = remaining[0].id;
  }
  return room.participants.size;
}

function closeEmptyRoom(code) {
  const room = rooms.get(code);
  if (!room) return false;
  if (pruneDeadParticipants(room) > 0) return false;
  if (room._cleanupTimer) {
    clearTimeout(room._cleanupTimer);
    room._cleanupTimer = null;
  }
  if (room._hostTransferTimer) {
    clearTimeout(room._hostTransferTimer);
    room._hostTransferTimer = null;
  }
  rooms.delete(code);
  db.deleteSavedRoom(code);
  persistRoomsToDb(true);
  broadcastPublicRooms();
  return true;
}

function hydrateRoomsFromDb() {
  const saved = db.getSavedRoomsSnapshot();
  const now = Date.now();
  const activeSockets = (typeof io !== 'undefined' && io && io.sockets && io.sockets.sockets) ? io.sockets.sockets : null;
  for (const [code, sr] of Object.entries(saved)) {
    if (!sr || !sr.code) continue;
    if (!rooms.has(code)) {
      const pMap = new Map();
      if (Array.isArray(sr.participants)) {
        sr.participants.forEach(p => {
          if (!p || !(p.socketId || p.id)) return;
          const key = p.socketId || `http_${p.id}`;
          if (String(key).startsWith('http_')) {
            const ts = p.joinedAt || sr.createdAt || 0;
            if (now - ts <= 45000) pMap.set(key, p);
          } else if (activeSockets && activeSockets.has(key)) {
            pMap.set(key, p);
          }
        });
      }
      // Never resurrect empty zombie rooms from DB
      if (pMap.size === 0) {
        db.deleteSavedRoom(code);
        continue;
      }
      rooms.set(code, {
        code: sr.code,
        name: sr.name || 'Комната',
        isPublic: sr.isPublic !== false,
        isPersonal: !!sr.isPersonal,
        personalOwnerId: sr.personalOwnerId || null,
        personalOwnerName: sr.personalOwnerName || '',
        creatorId: sr.creatorId || sr.hostId,
        hostId: sr.hostId,
        hostOnlyControl: !!sr.hostOnlyControl,
        createdAt: sr.createdAt || now,
        participants: pMap,
        media: sr.media || null,
        playback: sr.playback || { playing: false, currentTime: 0, rate: 1, updatedAt: now },
        queue: Array.isArray(sr.queue) ? sr.queue : [],
        messages: Array.isArray(sr.messages) ? sr.messages : [],
        viewOnceStore: sr.viewOnceStore || {}
      });
    } else {
      // Merge newer messages and playback state from Cloud DB into warm in-memory room (NEVER resurrect departed participants!)
      const existing = rooms.get(code);
      if (Array.isArray(sr.messages) && sr.messages.length > 0) {
        const msgMap = new Map();
        for (const m of (existing.messages || [])) {
          if (m && m.id) msgMap.set(m.id, m);
        }
        for (const m of sr.messages) {
          if (m && m.id) msgMap.set(m.id, m);
        }
        existing.messages = Array.from(msgMap.values())
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
          .slice(-80);
      }
      if (sr.playback && (sr.playback.updatedAt || 0) > (existing.playback?.updatedAt || 0)) {
        existing.playback = sr.playback;
        if (sr.media) existing.media = sr.media;
      }
    }
  }
}

// Lightweight background reaper: auto-close any room that loses all live participants
setInterval(() => {
  for (const [code, room] of Array.from(rooms.entries())) {
    if (!room) continue;
    const prevSize = room.participants.size;
    const nextSize = pruneDeadParticipants(room);
    if (nextSize === 0 && !room._cleanupTimer) {
      closeEmptyRoom(code);
    } else if (nextSize !== prevSize) {
      io.to(code).emit('room:participants', getUniqueParticipants(room));
      persistRoomsToDb(false);
      broadcastPublicRooms();
    }
  }
}, 30000).unref();

// Middleware to ensure optional Cloud DB is hydrated before DB-backed API requests
app.use(async (req, res, next) => {
  const p = req.path || '';
  const isStatelessMediaRoute = p.startsWith('/api/catalog') || p.startsWith('/api/z01') || p.startsWith('/api/rezka') || p.startsWith('/api/stream');
  if (!isStatelessMediaRoute && (p.startsWith('/api/') || p === '/admin')) {
    await db.ensureCloudLoaded();
    hydrateRoomsFromDb();
  }
  next();
});

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return rooms.has(code) ? generateRoomCode() : code;
}

function getEffectiveTime(playback) {
  if (!playback) return 0;
  if (!playback.playing) return playback.currentTime || 0;
  const elapsed = Math.max(0, (Date.now() - (playback.updatedAt || Date.now())) / 1000);
  return (playback.currentTime || 0) + elapsed * (playback.rate || 1);
}

function buildRoomParticipant(socketId, user, prev = null) {
  return {
    socketId,
    joinedAt: Date.now(),
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatar: user.avatar,
    avatarUrl: user.avatarUrl || '',
    avatarFrame: user.avatarFrame || 'none',
    moodStatus: user.moodStatus || '',
    statusText: user.statusText || '',
    accentTheme: user.accentTheme || 'emerald',
    bio: user.bio || '',
    color: user.color,
    bannerPreset: user.bannerPreset || 'adaptive',
    bannerUrl: user.bannerUrl || '',
    bannerPosition: user.bannerPosition || 'center',
    bannerOverlay: user.bannerOverlay || 'medium',
    nameStyle: user.nameStyle || 'gradient',
    favoriteTitle: user.favoriteTitle || '',
    favoriteQuote: user.favoriteQuote || '',
    favoriteMovie: user.favoriteMovie || null,
    cardStyle: user.cardStyle || 'obsidian',
    passCode: user.passCode || '',
    isPremium: !!(user.isPremium || user.isAdmin || String(user.username || '').toLowerCase() === 'rashid'),
    inVoice: prev ? !!prev.inVoice : false,
    muted: prev ? !!prev.muted : false
  };
}

function getUniqueParticipants(room) {
  if (!room || !room.participants) return [];
  const uniqueMap = new Map();
  for (const p of room.participants.values()) {
    if (p && p.id) uniqueMap.set(p.id, p);
  }
  return Array.from(uniqueMap.values());
}

function serializeRoom(room, brief = false) {
  if (!room) return null;
  const participants = getUniqueParticipants(room);
  const effectiveTime = getEffectiveTime(room.playback);
  const base = {
    code: room.code,
    name: room.name,
    isPublic: room.isPublic,
    isPersonal: !!room.isPersonal,
    personalOwnerId: room.personalOwnerId || null,
    personalOwnerName: room.personalOwnerName || '',
    creatorId: room.creatorId || room.hostId,
    hostId: room.hostId,
    hostOnlyControl: !!room.hostOnlyControl,
    createdAt: room.createdAt,
    participantCount: participants.length,
    participants,
    media: room.media,
    queue: Array.isArray(room.queue) ? room.queue : [],
    playback: {
      ...room.playback,
      currentTime: effectiveTime,
      serverTime: Date.now()
    }
  };
  if (brief) return base;
  return {
    ...base,
    messages: (room.messages || []).slice(-80).map(m => ({
      ...m,
      imageUrl: m.viewOnce ? '' : (m.imageUrl || '')
    }))
  };
}

function broadcastPublicRooms() {
  const list = [];
  for (const r of rooms.values()) {
    if (r.isPublic && r.participants.size > 0) {
      list.push(serializeRoom(r, true));
    }
  }
  list.sort((a, b) => b.participantCount - a.participantCount || b.createdAt - a.createdAt);
  io.emit('rooms:public_list', list);
}

function getUserPresence(userId) {
  const sockets = userSockets.get(userId);
  const hasSocket = !!(sockets && sockets.size > 0);
  const online = hasSocket || db.isUserRecentlyActive(userId, 45000);
  let currentRoom = null;
  if (hasSocket) {
    for (const sid of sockets) {
      const meta = socketMeta.get(sid);
      if (meta && meta.roomCode && rooms.has(meta.roomCode)) {
        const r = rooms.get(meta.roomCode);
        currentRoom = {
          code: r.code,
          name: r.name,
          isPublic: r.isPublic,
          mediaTitle: r.media?.title || r.name,
          poster: r.media?.poster || ''
        };
        break;
      }
    }
  }
  if (!currentRoom) {
    for (const r of rooms.values()) {
      for (const p of r.participants.values()) {
        if (p.id === userId) {
          currentRoom = {
            code: r.code,
            name: r.name,
            isPublic: r.isPublic,
            mediaTitle: r.media?.title || r.name,
            poster: r.media?.poster || ''
          };
          break;
        }
      }
      if (currentRoom) break;
    }
  }
  const u = db.getUserById(userId);
  return {
    online,
    currentRoom,
    moodStatus: u?.moodStatus || '',
    statusText: u?.statusText || '',
    avatarFrame: u?.avatarFrame || 'none'
  };
}

function notifyFriendsPresence(userId) {
  const data = db.getFriendsData(userId);
  for (const f of data.friends) {
    const fSockets = userSockets.get(f.id);
    if (fSockets) {
      for (const sid of fSockets) {
        io.to(sid).emit('friends:update');
      }
    }
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  });
  return out;
}

function isHttpsRequest(req) {
  return !!(req && (req.secure || req.headers?.['x-forwarded-proto'] === 'https'));
}

function setAuthCookie(res, token, req) {
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `ravelampa_token=${encodeURIComponent(token)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly${secureFlag}`
  );
}

function clearAuthCookie(res, req) {
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `ravelampa_token=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly${secureFlag}`
  );
}

function getClientDeviceMeta(req, extra = {}) {
  const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = xff || req?.ip || req?.socket?.remoteAddress || '';
  const userAgent = String(req?.headers?.['user-agent'] || '');
  return { userAgent, ip, ...extra };
}

function kickRevokedSockets(userId, predicateFn) {
  const sockIds = userSockets.get(userId);
  if (!sockIds || sockIds.size === 0) return 0;
  let kicked = 0;
  for (const sockId of Array.from(sockIds)) {
    const meta = socketMeta.get(sockId);
    if (!meta || meta.userId !== userId) continue;
    if (predicateFn(meta)) {
      const sock = io.sockets.sockets.get(sockId);
      if (sock) {
        sock.emit('session:revoked', { reason: 'remote_logout' });
        if (meta.roomCode) {
          const room = rooms.get(meta.roomCode);
          if (room) {
            room.participants.delete(sockId);
            sock.to(meta.roomCode).emit('voice:peer_left', { socketId: sockId });
            io.to(meta.roomCode).emit('room:participants', getUniqueParticipants(room));
          }
          sock.leave(meta.roomCode);
          meta.roomCode = null;
        }
        sockIds.delete(sockId);
        socketMeta.delete(sockId);
        kicked++;
      }
    }
  }
  if (sockIds.size === 0) userSockets.delete(userId);
  if (kicked > 0) notifyFriendsPresence(userId);
  return kicked;
}

function getAuthUserFromReq(req) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : (cookies.ravelampa_token || '');
    const payload = db.verifyToken(token);
    if (!payload || !payload.id) return null;
    const user = db.getUserById(payload.id);
    if (!user || (user.username && user.username.startsWith('guest_'))) return null;
    return user;
  } catch {
    return null;
  }
}

// Auth Middleware (reads Server HttpOnly Cookie or Bearer token)
function authMiddleware(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (cookies.ravelampa_token || '');
  const payload = db.verifyToken(token);
  if (!payload || !payload.id) {
    if (token) {
      clearAuthCookie(res, req);
      return res.status(401).json({ code: 'SESSION_REVOKED', error: 'Сеанс завершён. Войдите снова.' });
    }
    return res.status(401).json({ error: 'Требуется авторизация' });
  }
  const user = db.getUserById(payload.id);
  if (!user || (user.username && user.username.startsWith('guest_'))) {
    clearAuthCookie(res, req);
    return res.status(401).json({ error: 'Требуется авторизация' });
  }
  db.touchUserOnline(user.id);
  if (payload.sid) {
    db.touchUserSession(user.id, payload.sid, getClientDeviceMeta(req));
  }
  req.user = user;
  req.token = token;
  req.sessionId = payload.sid || null;
  next();
}

// ================= AUTH & PROFILE ROUTES =================

app.post('/api/auth/register', authLimiter, (req, res) => {
  try {
    const result = db.registerUser(req.body || {}, getClientDeviceMeta(req, { isTv: !!req.body?.isTv }));
    setAuthCookie(res, result.token, req);
    db.addInboxNotification(result.user.id, {
      type: 'system',
      title: 'Добро пожаловать в oulo',
      body: 'Здесь будут собираться приглашения в комнаты, заявки в друзья, личные сообщения и новые серии из ваших закладок.'
    });
    res.json({
      ...result,
      bookmarks: db.getBookmarks(result.user.id),
      history: db.getWatchHistory(result.user.id),
      progress: db.getUserProgress(result.user.id),
      ratings: db.getUserRatings(result.user.id)
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/auth/login', authLimiter, (req, res) => {
  try {
    const result = db.loginUser(req.body || {}, getClientDeviceMeta(req, { isTv: !!req.body?.isTv }));
    setAuthCookie(res, result.token, req);
    res.json({
      ...result,
      bookmarks: db.getBookmarks(result.user.id),
      history: db.getWatchHistory(result.user.id),
      progress: db.getUserProgress(result.user.id),
      ratings: db.getUserRatings(result.user.id)
    });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Fast 1-click Guest login disabled
app.post('/api/auth/guest', (req, res) => {
  res.status(403).json({ error: 'Гостевой доступ отключен. Пожалуйста, войдите или зарегистрируйтесь.' });
});

app.post('/api/auth/logout', (req, res) => {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : (cookies.ravelampa_token || '');
    const payload = db.verifyToken(token);
    if (payload?.id && payload?.sid) {
      db.revokeUserSession(payload.id, payload.sid);
    }
  } catch {}
  clearAuthCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const authHeader = req.headers.authorization || '';
  const rawToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (cookies.ravelampa_token || '');
  const payload = db.verifyToken(rawToken);
  if (!payload || !payload.id) {
    if (rawToken) clearAuthCookie(res, req);
    return res.json({ authenticated: false, user: null });
  }
  const user = db.getUserById(payload.id);
  if (!user || (user.username && user.username.startsWith('guest_'))) {
    clearAuthCookie(res, req);
    return res.json({ authenticated: false, user: null });
  }
  db.touchUserOnline(user.id);

  let activeToken = rawToken;
  let sessionId = payload.sid || null;
  // Transparently upgrade pre-update legacy cookies into tracked device sessions without forcing logout
  if (!sessionId) {
    const created = db.createUserSession(user.id, getClientDeviceMeta(req));
    if (created) {
      activeToken = created.token;
      sessionId = created.session.id;
      setAuthCookie(res, activeToken, req);
    }
  } else {
    db.touchUserSession(user.id, sessionId, getClientDeviceMeta(req));
  }

  res.json({
    authenticated: true,
    user,
    token: activeToken,
    sessionId,
    bookmarks: db.getBookmarks(user.id),
    history: db.getWatchHistory(user.id),
    progress: db.getUserProgress(user.id),
    ratings: db.getUserRatings(user.id)
  });
});

app.get('/api/auth/sessions', authMiddleware, (req, res) => {
  let currentSid = req.sessionId;
  let upgradedToken = null;
  if (!currentSid) {
    const created = db.createUserSession(req.user.id, getClientDeviceMeta(req));
    if (created) {
      currentSid = created.session.id;
      upgradedToken = created.token;
      setAuthCookie(res, upgradedToken, req);
    }
  }
  const onlineSids = new Set();
  const sockIds = userSockets.get(req.user.id);
  if (sockIds) {
    for (const sockId of sockIds) {
      const meta = socketMeta.get(sockId);
      if (meta && meta.sessionId) onlineSids.add(meta.sessionId);
    }
  }
  const sessions = db.listUserSessions(req.user.id).map(s => ({
    id: s.id,
    deviceName: s.deviceName || 'Устройство',
    deviceType: s.deviceType || 'desktop',
    os: s.os || '',
    browser: s.browser || '',
    ip: s.ip || '',
    createdAt: s.createdAt || 0,
    lastActiveAt: s.lastActiveAt || s.createdAt || 0,
    isCurrent: !!(currentSid && s.id === currentSid),
    online: !!(onlineSids.has(s.id) || (currentSid && s.id === currentSid))
  }));
  res.json({ currentSessionId: currentSid, sessions, ...(upgradedToken ? { token: upgradedToken } : {}) });
});

app.delete('/api/auth/sessions/:sid', authMiddleware, (req, res) => {
  const sid = String(req.params.sid || '').trim();
  if (!sid) return res.status(400).json({ error: 'Не указан ID устройства' });
  const removed = db.revokeUserSession(req.user.id, sid);
  if (!removed) {
    return res.status(404).json({ error: 'Устройство не найдено' });
  }
  const isCurrent = !!(req.sessionId && sid === req.sessionId);
  if (isCurrent) {
    clearAuthCookie(res, req);
  } else {
    kickRevokedSockets(req.user.id, (meta) => meta.sessionId === sid);
  }
  res.json({ ok: true, revokedId: sid, isCurrent });
});

app.post('/api/auth/sessions/revoke-others', authMiddleware, (req, res) => {
  const keepSid = req.sessionId || null;
  const revokedIds = db.revokeOtherUserSessions(req.user.id, keepSid);
  kickRevokedSockets(req.user.id, (meta) => !keepSid || meta.sessionId !== keepSid);
  res.json({ ok: true, revokedCount: revokedIds.length });
});

app.put('/api/auth/profile', authMiddleware, (req, res) => {
  try {
    const { user: updated, token } = db.updateUserProfile(req.user.id, req.body || {}, req.sessionId);
    setAuthCookie(res, token, req);
    // Also update user info in any active room
    for (const r of rooms.values()) {
      for (const [sid, p] of r.participants.entries()) {
        if (p.id === req.user.id) {
          r.participants.set(sid, buildRoomParticipant(sid, updated, p));
          io.to(r.code).emit('room:participants', getUniqueParticipants(r));
        }
      }
    }
    notifyFriendsPresence(req.user.id);
    res.json({ user: updated, token });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/auth/change-password', authMiddleware, (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    const result = db.changeUserPassword(req.user.id, currentPassword, newPassword);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/users/search', authMiddleware, (req, res) => {
  const results = db.searchUsers(req.query.q || '', req.user.id);
  res.json({ users: results });
});

app.get('/api/users/:id', authMiddleware, (req, res) => {
  const u = db.getUserById(req.params.id);
  if (!u) return res.status(404).json({ error: 'Пользователь не найден' });

  const isSelf = !!(req.user && req.user.id === u.id);
  const isFriend = !isSelf && req.user ? db.areFriends(req.user.id, u.id) : false;
  const canViewShowcase = isSelf
    || u.showcasePrivacy === 'everyone'
    || (u.showcasePrivacy === 'friends' && isFriend);

  let tasteMatch = null;
  if (req.user && req.user.id !== u.id && canViewShowcase) {
    const myBm = db.getBookmarks(req.user.id) || [];
    const theirBm = db.getBookmarks(u.id) || [];
    const myHist = (db.getWatchHistory(req.user.id) || []).map(h => h.movie).filter(Boolean);
    const theirHist = (db.getWatchHistory(u.id) || []).map(h => h.movie).filter(Boolean);

    const myPool = new Map();
    [...myBm, ...myHist].forEach(m => { if (m && m.id) myPool.set(String(m.id), m); });

    const theirPool = new Map();
    [...theirBm, ...theirHist].forEach(m => { if (m && m.id) theirPool.set(String(m.id), m); });

    const sharedMovies = [];
    for (const [id, movie] of myPool.entries()) {
      if (theirPool.has(id)) {
        sharedMovies.push(movie);
      }
    }

    const minSize = Math.min(myPool.size, theirPool.size);
    let matchPercent = 0;
    if (sharedMovies.length > 0 && minSize > 0) {
      matchPercent = Math.min(99, Math.round(45 + (sharedMovies.length / Math.max(1, Math.min(minSize, 8))) * 54));
    } else if (myPool.size > 0 && theirPool.size > 0) {
      const myTvRatio = Array.from(myPool.values()).filter(m => m.type === 'tv').length / myPool.size;
      const theirTvRatio = Array.from(theirPool.values()).filter(m => m.type === 'tv').length / theirPool.size;
      matchPercent = Math.round((1 - Math.abs(myTvRatio - theirTvRatio) * 0.5) * 42);
    }

    tasteMatch = {
      matchPercent,
      sharedMovies: sharedMovies.slice(0, 12),
      theirBookmarks: theirBm.slice(0, 8)
    };
  }

  const exposedUser = canViewShowcase ? u : { ...u, favoriteGenres: [] };
  res.json({
    user: exposedUser,
    presence: getUserPresence(u.id),
    tasteMatch,
    showcaseHidden: !canViewShowcase
  });
});

// ================= WEB PUSH (VAPID) ROUTES =================

app.get('/api/push/vapid-public-key', (req, res) => {
  res.json({ publicKey: webPush.vapidPublicKey });
});

app.post('/api/push/subscribe', authMiddleware, async (req, res) => {
  try {
    const { subscription } = req.body || {};
    if (!subscription || !subscription.endpoint) {
      return res.status(400).json({ error: 'Некорректная push-подписка' });
    }
    await assertSafePublicUrl(subscription.endpoint, { allowHttp: false });
    const ok = db.saveUserPushSubscription(req.user.id, subscription);
    res.json({ ok });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Недопустимый endpoint подписки' });
  }
});

// ================= NOTIFICATIONS INBOX & FRIENDS/INVITES ROUTES =================

function emitInboxNotification(userId, notif) {
  if (!userId || !notif) return null;
  const saved = db.addInboxNotification(userId, notif);
  if (!saved) return null;
  const { unreadCount } = db.getInboxNotifications(userId);
  const sids = userSockets.get(userId);
  if (sids && sids.size > 0) {
    for (const sid of sids) {
      io.to(sid).emit('notification:new', { notification: saved, unreadCount });
    }
  }
  return saved;
}

app.get('/api/notifications', authMiddleware, (req, res) => {
  const inboxData = db.getInboxNotifications(req.user.id);
  const friendsData = db.getFriendsData(req.user.id);
  const pendingReqIds = new Set((friendsData.incoming || []).map(r => r.id));

  // Ensure any active incoming friend requests are visible even for accounts created before inbox existed
  const existingReqIds = new Set(
    inboxData.notifications
      .filter(n => n.type === 'friend_request' && n.requestId)
      .map(n => n.requestId)
  );
  const extraPending = [];
  for (const r of (friendsData.incoming || [])) {
    if (!r || !r.id || existingReqIds.has(r.id)) continue;
    extraPending.push({
      id: 'freq_live_' + r.id,
      type: 'friend_request',
      title: 'Заявка в друзья',
      body: `${r.user?.displayName || 'Пользователь'} (@${r.user?.username || ''}) хочет добавить вас в друзья`,
      read: false,
      createdAt: r.createdAt || Date.now(),
      requestId: r.id,
      from: r.user
    });
  }

  const enriched = [...extraPending, ...inboxData.notifications]
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    .map(n => {
      if (n.type === 'friend_request' && n.requestId) {
        return { ...n, pending: pendingReqIds.has(n.requestId) };
      }
      return n;
    });

  const unreadCount = enriched.reduce((sum, n) => sum + (n && !n.read ? 1 : 0), 0);
  res.json({ notifications: enriched, unreadCount });
});

app.post('/api/notifications/read', authMiddleware, (req, res) => {
  const { id, ids, all } = req.body || {};
  const target = all ? null : (Array.isArray(ids) ? ids : (id ? [id] : null));
  const result = db.markInboxNotificationsRead(req.user.id, target);
  res.json({ ok: true, unreadCount: result.unreadCount });
});

app.delete('/api/notifications/:id', authMiddleware, (req, res) => {
  const result = db.deleteInboxNotification(req.user.id, req.params.id);
  res.json({ ok: true, unreadCount: result.unreadCount });
});

app.delete('/api/notifications', authMiddleware, (req, res) => {
  const result = db.clearInboxNotifications(req.user.id);
  res.json({ ok: true, unreadCount: result.unreadCount });
});

app.get('/api/friends', authMiddleware, (req, res) => {
  const data = db.getFriendsData(req.user.id);
  const friendsWithPresence = data.friends.map(f => ({
    ...f,
    ...getUserPresence(f.id)
  }));
  res.json({
    friends: friendsWithPresence,
    incoming: data.incoming,
    outgoing: data.outgoing,
    notifications: db.popUserNotifications(req.user.id)
  });
});

app.post('/api/friends/request', authMiddleware, async (req, res) => {
  try {
    const { target } = req.body || {};
    const result = db.sendFriendRequest(req.user.id, target);
    const targetSockets = userSockets.get(result.friend.id);
    if (targetSockets && targetSockets.size > 0) {
      for (const sid of targetSockets) {
        io.to(sid).emit('friends:update');
        io.to(sid).emit('toast', {
          type: 'friend_request',
          text: `${req.user.avatar} ${req.user.displayName} отправил(а) заявку в друзья`
        });
      }
    } else {
      db.pushUserNotification(result.friend.id, {
        type: 'friend_request',
        title: 'Заявка в друзья',
        body: `${req.user.avatar} ${req.user.displayName} хочет добавить вас в друзья`
      });
    }
    emitInboxNotification(result.friend.id, {
      type: 'friend_request',
      title: 'Заявка в друзья',
      body: `${req.user.displayName} (@${req.user.username}) хочет добавить вас в друзья`,
      requestId: result.request?.id || '',
      from: req.user
    });
    await sendPushToUser(result.friend.id, {
      title: 'Новая заявка в друзья',
      body: `${req.user.avatar} ${req.user.displayName} (@${req.user.username}) хочет добавить вас в друзья`,
      tag: 'freq-' + (result.request?.id || Date.now()),
      data: { view: 'friends' }
    });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/friends/respond', authMiddleware, async (req, res) => {
  try {
    const { requestId, accept } = req.body || {};
    const rel = db.respondFriendRequest(req.user.id, requestId, !!accept);
    // Mark matching friend_request inbox item as read on responder side
    try {
      const myInbox = db.getInboxNotifications(req.user.id).notifications;
      const matchIds = myInbox
        .filter(n => n.type === 'friend_request' && n.requestId === requestId)
        .map(n => n.id);
      if (matchIds.length) db.markInboxNotificationsRead(req.user.id, matchIds);
    } catch {}
    const otherSockets = userSockets.get(rel.fromId);
    if (otherSockets && otherSockets.size > 0) {
      for (const sid of otherSockets) {
        io.to(sid).emit('friends:update');
        if (accept) {
          io.to(sid).emit('toast', {
            type: 'friend_accepted',
            text: `${req.user.avatar} ${req.user.displayName} принял(а) заявку в друзья!`
          });
        }
      }
    } else if (accept) {
      db.pushUserNotification(rel.fromId, {
        type: 'friend_accepted',
        title: 'Новый друг!',
        body: `${req.user.avatar} ${req.user.displayName} принял(а) вашу заявку в друзья`
      });
    }
    if (accept) {
      emitInboxNotification(rel.fromId, {
        type: 'friend_accepted',
        title: 'Заявка в друзья принята',
        body: `${req.user.displayName} принял(а) вашу заявку в друзья`,
        from: req.user,
        fromId: req.user.id
      });
      await sendPushToUser(rel.fromId, {
        title: 'Новый друг!',
        body: `${req.user.avatar} ${req.user.displayName} принял(а) вашу заявку в друзья`,
        tag: 'facc-' + Date.now(),
        data: { view: 'friends' }
      });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/friends/:friendId', authMiddleware, async (req, res) => {
  db.removeFriend(req.user.id, req.params.friendId);
  const otherSockets = userSockets.get(req.params.friendId);
  if (otherSockets) {
    for (const sid of otherSockets) {
      io.to(sid).emit('friends:update');
    }
  }
  res.json({ ok: true });
});

app.get('/api/dms/:friendId', authMiddleware, (req, res) => {
  const friend = db.getUserById(req.params.friendId);
  if (!friend) return res.status(404).json({ error: 'Друг не найден' });
  if (!db.areFriends(req.user.id, friend.id)) {
    return res.status(403).json({ error: 'Переписка доступна только с друзьями' });
  }
  const messages = db.getDirectMessages(req.user.id, friend.id);
  const friendSids = userSockets.get(friend.id);
  if (friendSids) {
    for (const sid of friendSids) {
      io.to(sid).emit('dm:read_ack', { readerId: req.user.id });
    }
  }
  res.json({
    friend: {
      ...friend,
      ...getUserPresence(friend.id)
    },
    messages
  });
});

app.post('/api/dms/:friendId', authMiddleware, async (req, res) => {
  try {
    const msg = db.sendDirectMessage(req.user.id, req.params.friendId, req.body || {});
    // Emit to all sockets of recipient and sender
    for (const uid of [req.user.id, req.params.friendId]) {
      const sids = userSockets.get(uid);
      if (sids) {
        for (const sid of sids) {
          io.to(sid).emit('dm:message', msg);
        }
      }
    }
    const preview = msg.text || (msg.viewOnce ? 'Одноразовое фото' : (msg.hasImage ? 'Фотография' : 'Новое сообщение'));
    const targetSockets = userSockets.get(req.params.friendId);
    if (!targetSockets || targetSockets.size === 0) {
      db.pushUserNotification(req.params.friendId, {
        type: 'dm_message',
        msgId: msg.id,
        fromId: req.user.id,
        from: msg.sender,
        title: msg.sender?.displayName || req.user.displayName,
        body: preview
      });
    }
    emitInboxNotification(req.params.friendId, {
      type: 'dm_message',
      msgId: msg.id,
      fromId: req.user.id,
      from: msg.sender || req.user,
      title: msg.sender?.displayName || req.user.displayName,
      body: preview
    });
    await sendPushToUser(req.params.friendId, {
      type: 'dm_message',
      title: msg.sender?.displayName || req.user.displayName,
      body: preview,
      tag: 'dm-msg-' + msg.id,
      data: { friendId: req.user.id },
      msg: {
        ...msg,
        imageUrl: '', // keep push payload under 4KB limit
        sender: {
          id: req.user.id,
          username: req.user.username,
          displayName: req.user.displayName,
          avatar: req.user.avatar,
          color: req.user.color
        }
      }
    });
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/dms/:friendId/react', authMiddleware, async (req, res) => {
  try {
    const { messageId, emoji } = req.body || {};
    const msg = db.toggleDmReaction(req.user.id, req.params.friendId, messageId, emoji);
    for (const uid of [req.user.id, req.params.friendId]) {
      const sids = userSockets.get(uid);
      if (sids) {
        for (const sid of sids) {
          io.to(sid).emit('dm:updated', msg);
        }
      }
    }
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/dms/:friendId/view-once', authMiddleware, async (req, res) => {
  try {
    const { messageId } = req.body || {};
    const result = db.consumeDmViewOnce(req.user.id, req.params.friendId, messageId);
    for (const uid of [req.user.id, req.params.friendId]) {
      const sids = userSockets.get(uid);
      if (sids) {
        for (const sid of sids) {
          if (result.message) io.to(sid).emit('dm:updated', result.message);
        }
      }
    }
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/dms/:friendId/:messageId', authMiddleware, async (req, res) => {
  try {
    const msg = db.editDirectMessage(req.user.id, req.params.friendId, req.params.messageId, req.body?.text);
    for (const uid of [req.user.id, req.params.friendId]) {
      const sids = userSockets.get(uid);
      if (sids) {
        for (const sid of sids) {
          io.to(sid).emit('dm:updated', msg);
        }
      }
    }
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/dms/:friendId/:messageId', authMiddleware, async (req, res) => {
  try {
    const result = db.deleteDirectMessage(req.user.id, req.params.friendId, req.params.messageId);
    for (const uid of [req.user.id, req.params.friendId]) {
      const sids = userSockets.get(uid);
      if (sids) {
        for (const sid of sids) {
          io.to(sid).emit('dm:deleted', result);
        }
      }
    }
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ================= BOOKMARKS & HISTORY ROUTES =================

app.get('/api/bookmarks', authMiddleware, (req, res) => {
  res.json({ bookmarks: db.getBookmarks(req.user.id) });
});

app.post('/api/bookmarks/toggle', authMiddleware, (req, res) => {
  const { movie } = req.body || {};
  if (!movie || !movie.id) return res.status(400).json({ error: 'Invalid movie' });
  const result = db.toggleBookmark(req.user.id, movie);
  res.json(result);
});

app.get('/api/history', authMiddleware, (req, res) => {
  res.json({ history: db.getWatchHistory(req.user.id) });
});

app.post('/api/history', authMiddleware, (req, res) => {
  const list = db.addWatchHistory(req.user.id, req.body || {});
  res.json({
    history: list,
    progress: db.getUserProgress(req.user.id)
  });
});

app.get('/api/user/progress', authMiddleware, (req, res) => {
  res.json({
    progress: db.getUserProgress(req.user.id),
    history: db.getWatchHistory(req.user.id),
    ratings: db.getUserRatings(req.user.id)
  });
});

app.post('/api/user/progress', authMiddleware, (req, res) => {
  const entry = db.updatePlaybackProgress(req.user.id, req.body || {});
  // Broadcast live progress update to this user's other open devices (laptop <-> phone <-> Smart TV)
  const sockets = userSockets.get(req.user.id);
  if (sockets && entry && req.body?.movieId) {
    const compKey = String(req.body.movieId).includes(':')
      ? String(req.body.movieId)
      : `${req.body.movieType === 'tv' ? 'tv' : 'movie'}:${req.body.movieId}`;
    for (const sid of sockets) {
      io.to(sid).emit('user:progress_sync', { key: compKey, entry });
    }
  }
  res.json({ progress: entry });
});

app.post('/api/user/rating', authMiddleware, (req, res) => {
  try {
    const ratings = db.setMovieRating(req.user.id, req.body || {});
    res.json({ ratings });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/user/cinema-profile', authMiddleware, (req, res) => {
  res.json({ profile: db.getCinemaProfile(req.user.id) });
});

app.post('/api/user/easter-unlock', authMiddleware, (req, res) => {
  db.unlockUserEasterEgg(req.user.id);
  res.json({ ok: true, profile: db.getCinemaProfile(req.user.id) });
});

app.get('/api/availability/status', (req, res) => {
  res.json(availability.getStatus());
});

app.post('/api/availability/report', (req, res) => {
  const { movie, lang = 'ru', available, source = '' } = req.body || {};
  if (!movie || !movie.id || typeof available !== 'boolean') {
    return res.status(400).json({ error: 'Invalid payload' });
  }
  const rec = availability.recordAvailability(movie, lang, available, source);
  if (!available || rec?.becameAvailable) {
    if (typeof z01.invalidateCatalogCache === 'function') {
      z01.invalidateCatalogCache(lang);
    }
  }
  res.json({ ok: true, record: rec });
});

app.post('/api/admin/availability-scan', adminMiddleware, (req, res) => {
  const force = req.body?.force !== false;
  const maxPerLang = Math.min(60, Math.max(8, parseInt(req.body?.maxPerLang || '36', 10) || 36));
  availability.runWeeklyAvailabilityScan({
    deps: { z01, filmcehennemi, diziyou, filmpalast, vidsrc, origsubs },
    onBecameAvailable: notifyTitleBecameAvailable,
    force,
    maxPerLang
  }).catch(() => {});
  res.json({ ok: true, started: true, status: availability.getStatus() });
});

// ================= ADMIN PANEL & USER MANAGEMENT ROUTES =================

const ADMIN_KEY = getOrCreateLocalSecret('ADMIN_KEY', '.admin_key', 18);

function setAdminCookie(res, key, req) {
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `ravelampa_admin_key=${encodeURIComponent(key)}; Path=/; Max-Age=2592000; SameSite=Strict; HttpOnly${secureFlag}`
  );
}

function clearAdminCookie(res, req) {
  const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `ravelampa_admin_key=; Path=/; Max-Age=0; SameSite=Strict; HttpOnly${secureFlag}`
  );
}

function adminMiddleware(req, res, next) {
  const cookies = parseCookies(req.headers.cookie);
  const providedKey = String(req.headers['x-admin-key'] || cookies.ravelampa_admin_key || '');
  if (providedKey && timingSafeStringEqual(providedKey, ADMIN_KEY)) {
    return next();
  }
  // Also allow logged-in users with isAdmin === true
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (cookies.ravelampa_token || '');
  const payload = db.verifyToken(token);
  if (payload && payload.id) {
    const allUsers = db.adminListUsers();
    const u = allUsers.find(x => x.id === payload.id);
    if (u && u.isAdmin) return next();
  }
  return res.status(403).json({ error: 'Неверный ключ администратора' });
}

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
  const { key } = req.body || {};
  if (!timingSafeStringEqual(String(key || '').trim(), ADMIN_KEY)) {
    return res.status(403).json({ error: 'Неверный мастер-ключ администратора' });
  }
  setAdminCookie(res, ADMIN_KEY, req);
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  clearAdminCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const providedKey = String(req.headers['x-admin-key'] || cookies.ravelampa_admin_key || '');
  if (providedKey && timingSafeStringEqual(providedKey, ADMIN_KEY)) {
    return res.json({ authenticated: true });
  }
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : (cookies.ravelampa_token || '');
  const payload = db.verifyToken(token);
  if (payload && payload.id) {
    const u = db.adminListUsers().find(x => x.id === payload.id);
    if (u && u.isAdmin) return res.json({ authenticated: true });
  }
  return res.json({ authenticated: false });
});

app.get('/api/admin/overview', adminMiddleware, (req, res) => {
  const users = db.adminListUsers().map(u => ({
    ...u,
    ...getUserPresence(u.id)
  }));
  const activeRooms = Array.from(rooms.values()).map(r => serializeRoom(r, true));
  res.json({
    users,
    rooms: activeRooms,
    stats: {
      totalUsers: users.length,
      onlineUsers: users.filter(u => u.online).length,
      activeRooms: activeRooms.length
    }
  });
});

app.post('/api/admin/users', adminMiddleware, (req, res) => {
  try {
    const { username, password, displayName, isAdmin } = req.body || {};
    const { user } = db.registerUser({ username, password, displayName });
    if (isAdmin) db.adminUpdateUser(user.id, { isAdmin: true });
    res.json({ user: db.getUserById(user.id) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/users/:id/password', adminMiddleware, (req, res) => {
  try {
    const { password } = req.body || {};
    const user = db.adminResetPassword(req.params.id, password);
    res.json({ ok: true, user });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/admin/users/:id', adminMiddleware, (req, res) => {
  try {
    const user = db.adminUpdateUser(req.params.id, req.body || {});
    res.json({ ok: true, user });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/users/:id/plan', adminMiddleware, (req, res) => {
  try {
    const plan = req.body?.plan === 'premium' ? 'premium' : 'free';
    const days = Number(req.body?.days) || 0;
    const premiumUntil = (plan === 'premium' && days > 0) ? (Date.now() + days * 86400 * 1000) : null;
    const user = db.adminUpdateUser(req.params.id, { plan, premiumUntil });
    res.json({ ok: true, user });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/admin/users/:id/impersonate', adminMiddleware, (req, res) => {
  try {
    const { user, token } = db.adminImpersonateUser(req.params.id);
    setAuthCookie(res, token, req);
    res.json({ ok: true, user, token });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/admin/users/:id', adminMiddleware, (req, res) => {
  try {
    const userId = req.params.id;
    db.adminDeleteUser(userId);
    const sids = userSockets.get(userId);
    if (sids) {
      for (const sid of sids) {
        const s = io.sockets.sockets.get(sid);
        if (s) s.disconnect(true);
      }
      userSockets.delete(userId);
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/admin/rooms/:code', adminMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const room = findLiveRoom(req.params.code);
  const code = room ? room.code : String(req.params.code || '').replace(/^#/, '').trim();

  const reason = 'Комната закрыта администратором';

  // 1. Notify room channel directly
  io.to(code).emit('room:closed', { code, reason });
  io.to(code).emit('room:kicked', { code, reason });
  io.to(code).emit('room:evicted', { code, reason });
  io.to(code).emit('toast', { text: reason });

  // 2. Global broadcast to catch any clients whose socket adapter got desynced
  io.emit('room:closed', { code, reason });
  io.emit('room:kicked', { code, reason });
  io.emit('room:evicted', { code, reason });

  if (room) {
    if (room._cleanupTimer) clearTimeout(room._cleanupTimer);
    if (room._hostTransferTimer) clearTimeout(room._hostTransferTimer);
    const sids = io.sockets.adapter.rooms.get(code);
    if (sids) {
      for (const sid of Array.from(sids)) {
        const s = io.sockets.sockets.get(sid);
        if (s) {
          s.emit('room:closed', { code, reason });
          s.emit('room:kicked', { code, reason });
          s.emit('room:evicted', { code, reason });
          try { s.leave(code); } catch {}
          socketMeta.delete(sid);
        }
      }
    }
    rooms.delete(code);
  }
  db.deleteSavedRoom(code);
  persistRoomsToDb(true);
  broadcastPublicRooms();
  res.json({ ok: true, code });
});

app.delete('/api/admin/rooms', adminMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const reason = 'Все комнаты закрыты администратором';
  io.emit('room:closed', { reason });
  io.emit('room:kicked', { reason });
  io.emit('room:evicted', { reason });
  io.emit('toast', { text: reason });

  for (const [code, room] of Array.from(rooms.entries())) {
    if (room._cleanupTimer) clearTimeout(room._cleanupTimer);
    if (room._hostTransferTimer) clearTimeout(room._hostTransferTimer);
    io.to(code).emit('room:closed', { code, reason });
    io.to(code).emit('room:kicked', { code, reason });
    io.to(code).emit('room:evicted', { code, reason });
    const sids = io.sockets.adapter.rooms.get(code);
    if (sids) {
      for (const sid of Array.from(sids)) {
        const s = io.sockets.sockets.get(sid);
        if (s) {
          s.emit('room:closed', { code, reason });
          s.emit('room:kicked', { code, reason });
          s.emit('room:evicted', { code, reason });
          try { s.leave(code); } catch {}
        }
      }
    }
    rooms.delete(code);
    db.deleteSavedRoom(code);
  }
  persistRoomsToDb(true);
  broadcastPublicRooms();
  res.json({ ok: true, message: 'Все комнаты закрыты' });
});

// ================= CATALOG & Z01 STREAMING ROUTES =================

app.get('/api/catalog/feed', async (req, res) => {
  try {
    const { category = 'trending', page = 1, lang = 'ru' } = req.query;
    const data = await z01.getCatalogFeed(category, page, lang);
    res.setHeader('Cache-Control', 'public, max-age=120, stale-while-revalidate=300');
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка загрузки каталога' });
  }
});

app.get('/api/catalog/search', async (req, res) => {
  try {
    const { q = '', page = 1, lang = 'ru' } = req.query;
    const data = await z01.searchCatalog(q, page, lang);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка поиска' });
  }
});

app.get('/api/catalog/details', async (req, res) => {
  try {
    const { id, type = 'movie', lang = 'ru' } = req.query;
    if (!id) return res.status(400).json({ error: 'Missing id' });
    const card = await z01.getCatalogDetails(id, type, lang);
    res.setHeader('Cache-Control', 'public, max-age=300, stale-while-revalidate=600');
    res.json({ movie: card });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка получения деталей' });
  }
});

app.get('/api/catalog/logo', async (req, res) => {
  try {
    const { id, type = 'movie', lang = 'ru' } = req.query;
    if (!id) return res.status(400).json({ error: 'Missing id' });
    const info = await z01.getMovieLogo(id, type, lang);
    res.setHeader('Cache-Control', 'public, max-age=21600');
    res.json({ logo: info?.url || '', logo_lang: info?.lang || '' });
  } catch {
    res.json({ logo: '', logo_lang: '' });
  }
});

// ================= P2P TORRENT METADATA & FAST-PEER HINT CACHE (ZERO VIDEO BYTES ON VPS) =================
const TORRENT_HINTS_FILE = path.join(process.env.OULO_DATA_DIR ? path.resolve(process.env.OULO_DATA_DIR) : path.join(__dirname, 'data'), 'torrent-hints.json');
const MAX_TORRENT_HINTS = 1500;
const MAX_TORRENT_META_BYTES = 384 * 1024; // 384 KB max .torrent info/metainfo blob
const TORRENT_PEER_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const TORRENT_META_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d
const torrentHintCache = new Map(); // infoHash (40 hex) -> { torrentBase64, peers: [{ addr, seenAt }], updatedAt }
let torrentHintsSaveTimer = null;

function isValidPublicPeerAddr(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{2,5})$/);
  if (!m) return '';
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]), port = Number(m[5]);
  if (a > 255 || b > 255 || c > 255 || d > 255 || port < 1024 || port > 65535) return '';
  if (a === 0 || a === 10 || a === 127 || a >= 224) return '';
  if (a === 169 && b === 254) return '';
  if (a === 172 && b >= 16 && b <= 31) return '';
  if (a === 192 && b === 168) return '';
  if (a === 100 && b >= 64 && b <= 127) return '';
  return `${a}.${b}.${c}.${d}:${port}`;
}

function loadTorrentHintsFromDisk() {
  try {
    if (!fs.existsSync(TORRENT_HINTS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TORRENT_HINTS_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    for (const [hash, entry] of Object.entries(raw)) {
      if (!/^[a-f0-9]{40}$/.test(hash) || !entry || typeof entry !== 'object') continue;
      if (now - (Number(entry.updatedAt) || 0) > TORRENT_META_TTL_MS) continue;
      const peers = Array.isArray(entry.peers)
        ? entry.peers
            .filter(p => p && isValidPublicPeerAddr(p.addr) && (now - (Number(p.seenAt) || 0) <= TORRENT_PEER_TTL_MS))
            .slice(0, 40)
        : [];
      const tb64 = typeof entry.torrentBase64 === 'string' && entry.torrentBase64.length <= 540000 ? entry.torrentBase64 : '';
      if (!tb64 && !peers.length) continue;
      torrentHintCache.set(hash, {
        torrentBase64: tb64,
        peers,
        updatedAt: Number(entry.updatedAt) || now
      });
    }
  } catch {}
}
loadTorrentHintsFromDisk();

function scheduleSaveTorrentHints() {
  if (torrentHintsSaveTimer) return;
  torrentHintsSaveTimer = setTimeout(() => {
    torrentHintsSaveTimer = null;
    try {
      const obj = {};
      for (const [k, v] of torrentHintCache.entries()) obj[k] = v;
      const tmp = TORRENT_HINTS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
      fs.renameSync(tmp, TORRENT_HINTS_FILE);
    } catch {}
  }, 5000);
}

const torrentHintWriteLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 45 });

app.get('/api/torrents/hint/:infoHash', (req, res) => {
  const hash = String(req.params.infoHash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    return res.status(400).json({ error: 'Invalid infoHash' });
  }
  const entry = torrentHintCache.get(hash);
  if (!entry) {
    return res.status(404).json({ ok: false });
  }
  const now = Date.now();
  const freshPeers = (entry.peers || [])
    .filter(p => now - (p.seenAt || 0) <= TORRENT_PEER_TTL_MS)
    .sort((a, b) => (b.seenAt || 0) - (a.seenAt || 0))
    .slice(0, 35)
    .map(p => p.addr);
  if (!entry.torrentBase64 && !freshPeers.length) {
    torrentHintCache.delete(hash);
    return res.status(404).json({ ok: false });
  }
  // LRU refresh
  torrentHintCache.delete(hash);
  torrentHintCache.set(hash, { ...entry, peers: entry.peers.filter(p => now - (p.seenAt || 0) <= TORRENT_PEER_TTL_MS) });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    infoHash: hash,
    torrentBase64: entry.torrentBase64 || '',
    peers: freshPeers,
    updatedAt: entry.updatedAt
  });
});

app.post('/api/torrents/hint/:infoHash', torrentHintWriteLimiter, (req, res) => {
  const hash = String(req.params.infoHash || '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(hash)) {
    return res.status(400).json({ error: 'Invalid infoHash' });
  }
  const body = req.body || {};
  const now = Date.now();
  const prev = torrentHintCache.get(hash) || { torrentBase64: '', peers: [], updatedAt: now };

  let nextTorrentB64 = prev.torrentBase64 || '';
  if (typeof body.torrentBase64 === 'string' && body.torrentBase64.length > 0 && body.torrentBase64.length <= 540000) {
    try {
      const buf = Buffer.from(body.torrentBase64, 'base64');
      if (buf.length >= 24 && buf.length <= MAX_TORRENT_META_BYTES && buf[0] === 0x64 && buf[buf.length - 1] === 0x65) {
        nextTorrentB64 = body.torrentBase64;
      }
    } catch {}
  }

  const peerMap = new Map();
  for (const p of (prev.peers || [])) {
    if (p && p.addr && now - (p.seenAt || 0) <= TORRENT_PEER_TTL_MS) {
      peerMap.set(p.addr, p.seenAt);
    }
  }
  if (Array.isArray(body.peers)) {
    for (const rawAddr of body.peers.slice(0, 50)) {
      const cleanAddr = isValidPublicPeerAddr(rawAddr);
      if (cleanAddr) peerMap.set(cleanAddr, now);
    }
  }
  const mergedPeers = Array.from(peerMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([addr, seenAt]) => ({ addr, seenAt }));

  if (!nextTorrentB64 && !mergedPeers.length) {
    return res.status(400).json({ error: 'Nothing valid to cache' });
  }

  torrentHintCache.delete(hash);
  torrentHintCache.set(hash, {
    torrentBase64: nextTorrentB64,
    peers: mergedPeers,
    updatedAt: now
  });
  while (torrentHintCache.size > MAX_TORRENT_HINTS) {
    const oldestKey = torrentHintCache.keys().next().value;
    if (!oldestKey) break;
    torrentHintCache.delete(oldestKey);
  }
  scheduleSaveTorrentHints();
  res.json({ ok: true, infoHash: hash, hasMeta: !!nextTorrentB64, peerCount: mergedPeers.length });
});

app.post('/api/z01/sources', async (req, res) => {
  try {
    const { movie, lang = 'ru' } = req.body || {};
    if (!movie) return res.status(400).json({ error: 'Missing movie object' });
    const data = await z01.getZ01Sources(movie, lang);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Не удалось получить источники Z01' });
  }
});

app.post('/api/z01/balancer', async (req, res) => {
  try {
    const { url, movie, uid } = req.body || {};
    if (!url) return res.status(400).json({ error: 'Missing balancer url' });
    const data = await z01.queryZ01Balancer({ url, movie, uid });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка опроса балансера' });
  }
});

const STREAM_PROXY_DIRECT_SEGMENTS = !/^(0|false|off|no)$/i.test(String(process.env.STREAM_PROXY_DIRECT_SEGMENTS || '1').trim());
const STREAM_PROXY_WORKERS = streamProxyHelper.parseStreamProxyWorkers(process.env.STREAM_PROXY_WORKERS || '');
const STREAM_PROXY_WORKER_SECRET = String(process.env.STREAM_PROXY_WORKER_SECRET || '').trim() || APP_SECRET;

function buildProxyStreamUrl(rawUrl, headers) {
  if (!rawUrl) return '';
  const q = new URLSearchParams();
  q.set('url', rawUrl);
  let headersJson = '';
  if (headers && Object.keys(headers).length > 0) {
    headersJson = JSON.stringify(headers);
    q.set('headers', headersJson);
  }
  q.set('sig', signStreamProxy(rawUrl, headersJson));
  return `/api/stream-proxy?${q.toString()}`;
}

function buildWorkerMediaUrl(rawUrl, headers, treatAsBinary = false) {
  if (!rawUrl || STREAM_PROXY_WORKERS.length === 0 || !STREAM_PROXY_WORKER_SECRET) return '';
  const rawHeadersParam = headers && Object.keys(headers).length > 0 ? JSON.stringify(headers) : '';
  return streamProxyHelper.selectWorkerUrlForMedia({
    rawUrl,
    rawHeadersParam,
    customHeaders: headers || {},
    workers: STREAM_PROXY_WORKERS,
    workerSecret: STREAM_PROXY_WORKER_SECRET,
    treatAsBinary
  });
}

app.post('/api/z01/resolve', async (req, res) => {
  try {
    let resolveTimer = null;
    const resolved = await Promise.race([
      z01.resolveZ01Stream(req.body || {}),
      new Promise((_, reject) => {
        resolveTimer = setTimeout(() => reject(new Error('Превышено время извлечения потока (18с)')), 18000);
      })
    ]).finally(() => {
      if (resolveTimer) clearTimeout(resolveTimer);
    });
    if (!resolved || (!resolved.url && !resolved.youtubeId)) {
      return res.status(502).json({ error: 'Источник не вернул рабочую ссылку на видео' });
    }
    if (resolved.streamType === 'youtube' && resolved.youtubeId) {
      return res.json({
        url: resolved.url || `https://www.youtube.com/watch?v=${resolved.youtubeId}`,
        youtubeId: resolved.youtubeId,
        proxyUrl: '',
        recommendedUrl: resolved.url || `https://www.youtube.com/watch?v=${resolved.youtubeId}`,
        streamType: 'youtube',
        qualities: {},
        proxiedQualities: {},
        subtitles: [],
        defaultSubtitle: ''
      });
    }
    const proxyUrl = buildProxyStreamUrl(resolved.url, resolved.headers);
    const proxiedQualities = {};
    const rawQKeys = Object.keys(resolved.qualities || {});

    // For single-URL adaptive HLS master playlists (e.g. KinoGo, FilmCehennemi), probe master playlist to expose real quality selector options
    if (resolved.streamType === 'hls' && rawQKeys.length <= 1 && resolved.url && (/\.m3u8(\?|$)|\/manifests\/|manifest\.php/i.test(resolved.url))) {
      try {
        const probeHdrs = {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          'Accept': '*/*'
        };
        for (const [k, v] of Object.entries(resolved.headers || {})) {
          if (!k.toLowerCase().startsWith('x-oulo-') && PROXY_ALLOWED_REQ_HEADERS.has(k.toLowerCase()) && typeof v === 'string') {
            probeHdrs[k] = v;
          }
        }
        if (resolved.headers && resolved.headers['X-Oulo-Sp'] && filmcehennemi.buildXSpHeader) {
          const xSp = filmcehennemi.buildXSpHeader(resolved.headers['X-Oulo-Sp'], resolved.url);
          if (xSp) probeHdrs['X-Sp'] = xSp;
        }
        const { response: mRes } = await safeFetchPublic(resolved.url, {
          headers: probeHdrs,
          signal: AbortSignal.timeout(5000)
        }, { allowHttp: true, maxRedirects: 4 });
        if (mRes.ok) {
          const mTxt = await mRes.text();
          const detected = kinogo.extractQualitiesFromMasterM3u8 ? kinogo.extractQualitiesFromMasterM3u8(mTxt) : [];
          if (detected.length > 0) {
            for (const qLabel of detected) {
              const qHeaders = { ...(resolved.headers || {}), 'X-Oulo-Quality': qLabel };
              proxiedQualities[qLabel] = {
                raw: resolved.url,
                proxy: buildProxyStreamUrl(resolved.url, qHeaders)
              };
            }
            proxiedQualities['Авто'] = {
              raw: resolved.url,
              proxy: proxyUrl
            };
          }
        }
      } catch {}
    }

    if (Object.keys(proxiedQualities).length === 0) {
      const treatAsBin = resolved.streamType === 'mp4';
      for (const [qk, qv] of Object.entries(resolved.qualities || {})) {
        const wUrl = buildWorkerMediaUrl(qv, resolved.headers, treatAsBin);
        proxiedQualities[qk] = {
          raw: qv,
          proxy: buildProxyStreamUrl(qv, resolved.headers),
          ...(wUrl ? { worker: wUrl } : {})
        };
      }
    }
    const needsProxy =
      (resolved.headers && Object.keys(resolved.headers).length > 0) ||
      /srcIp=|werkecdn|rstprgapipt|okcdn|vkvd|geosaitebi|^http:\/\//i.test(resolved.url || '');

    // Enrich with universal multi-site external subtitles (RU / TR / DE / EN) when requested or missing
    const rawSubs = Array.isArray(resolved.subtitles) ? [...resolved.subtitles] : [];
    const rawReqLang = String(req.body?.lang || 'ru').toLowerCase().trim();
    const reqLang = (rawReqLang === 'tr' || rawReqLang === 'de' || rawReqLang === 'en') ? rawReqLang : 'ru';
    const defaultSub = resolved.defaultSubtitle || req.body?.defaultSubtitle || '';
    const reqImdb = String(req.body?.imdb_id || req.body?.movie?.imdb_id || '').trim();
    const reqSeason = parseInt(req.body?.season || 0, 10) || 0;
    const reqEpisode = parseInt(req.body?.episode || 0, 10) || 0;
    const targetSubLang = (defaultSub === 'ru' || defaultSub === 'tr' || defaultSub === 'de' || defaultSub === 'en') ? defaultSub : reqLang;
    const hasTargetSub = rawSubs.some(s => s && !s.forced && s.lang === targetSubLang);

    if ((reqLang !== 'ru' || defaultSub === 'ru' || defaultSub === 'tr' || defaultSub === 'de' || defaultSub === 'en') && reqImdb && !hasTargetSub && origsubs.fetchExternalSubtitles) {
      try {
        const extSubs = await Promise.race([
          origsubs.fetchExternalSubtitles(reqImdb, reqSeason, reqEpisode, targetSubLang === 'en' ? reqLang : targetSubLang),
          new Promise(r => setTimeout(() => r([]), 3200))
        ]);
        if (Array.isArray(extSubs) && extSubs.length > 0) {
          const merged = origsubs.mergeSubtitles(rawSubs, extSubs, reqLang);
          rawSubs.length = 0;
          rawSubs.push(...merged);
        }
      } catch {}
    }

    // Wrap all subtitle URLs through signed /api/stream-proxy for 100% CORS-free UTF-8 WebVTT delivery
    const proxiedSubtitles = rawSubs
      .filter(s => s && s.url && /^https?:\/\//i.test(s.url))
      .map(s => {
        const lbl = s.label || '';
        const subLang = s.lang || (
          /рус|russian/i.test(lbl) ? 'ru' : (
            /t[uü]rk[cç]e|turkish/i.test(lbl) ? (/zorunlu|forced/i.test(lbl) ? 'tr-forced' : 'tr') : (
              /deutsch|german/i.test(lbl) ? 'de' : (
                /англ|ingilizce|englisch|english/i.test(lbl) ? 'en' : 'und'
              )
            )
          )
        );
        const subHdrs = { ...(resolved.headers || {}), ...(s.headers || {}), 'X-Oulo-Sub': '1', 'X-Oulo-Sub-Lang': subLang };
        if (s.encoding) subHdrs['X-Oulo-Sub-Enc'] = s.encoding;
        delete subHdrs['X-Oulo-Audio'];
        delete subHdrs['X-Oulo-Quality'];
        delete subHdrs['X-Oulo-Sp'];
        return {
          label: String(s.label || 'Subtitles').trim(),
          lang: subLang,
          forced: !!s.forced,
          url: buildProxyStreamUrl(s.url, subHdrs)
        };
      });

    const workerUrl = buildWorkerMediaUrl(resolved.url, resolved.headers, resolved.streamType === 'mp4');
    res.json({
      ...resolved,
      defaultSubtitle: defaultSub,
      subtitles: proxiedSubtitles,
      proxyUrl,
      ...(workerUrl ? { workerUrl } : {}),
      proxiedQualities,
      recommendedUrl: needsProxy ? proxyUrl : resolved.url
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Не удалось извлечь видеопоток' });
  }
});

// Universal multi-site WebVTT Subtitles endpoint (RU / TR / DE / EN) for any IMDb movie or TV episode
app.get(['/api/subtitles/search', '/api/subtitles/tr'], async (req, res) => {
  try {
    const imdb = String(req.query.imdb || '').trim();
    const season = parseInt(req.query.season || '0', 10) || 0;
    const episode = parseInt(req.query.episode || '0', 10) || 0;
    const rawQ = String(req.query.lang || 'ru').toLowerCase().trim();
    const prefLang = req.path.endsWith('/tr')
      ? 'tr'
      : ((rawQ === 'tr' || rawQ === 'de' || rawQ === 'en') ? rawQ : 'ru');
    if (!/^tt\d{6,}$/i.test(imdb)) return res.json({ subtitles: [] });
    const list = await origsubs.fetchExternalSubtitles(imdb, season, episode, prefLang);
    const proxied = (list || []).map(s => {
      const hdrs = { 'X-Oulo-Sub': '1', 'X-Oulo-Sub-Lang': s.lang || prefLang };
      if (s.encoding) hdrs['X-Oulo-Sub-Enc'] = s.encoding;
      return {
        label: s.label,
        lang: s.lang || prefLang,
        forced: !!s.forced,
        url: buildProxyStreamUrl(s.url, hdrs)
      };
    });
    res.json({ subtitles: proxied });
  } catch {
    res.json({ subtitles: [] });
  }
});

// ================= HDREZKA API ROUTES =================
app.get('/api/rezka/resolve-by-title', async (req, res) => {
  try {
    const { title = '', orig_title = '', year = '', serial = '' } = req.query;
    const query = title || orig_title;
    if (!query) return res.status(400).json({ error: 'Параметр title обязателен' });

    const yrNum = year ? parseInt(year, 10) : null;
    let items = await rezka.search(query, undefined, yrNum);
    if (!items.length && orig_title && orig_title !== title) {
      items = await rezka.search(orig_title, undefined, yrNum);
    }
    if (!items.length) {
      return res.status(404).json({ error: 'Фильм или сериал не найден на HDRezka' });
    }

    const mockMovie = {
      title,
      original_title: orig_title,
      year: yrNum,
      serial: serial === '1' || serial === 'true' ? 1 : 0
    };
    const best = (rezka.findBestMatch ? rezka.findBestMatch(items, mockMovie) : null) || items[0];

    const details = await rezka.getDetails(best.url);
    res.json({
      match: best,
      details
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка поиска по названию на HDRezka' });
  }
});

app.get('/api/rezka/search', async (req, res) => {
  try {
    const { q = '' } = req.query;
    if (!q) return res.status(400).json({ error: 'Параметр поиска q обязателен' });
    const items = await rezka.search(q);
    res.json({ results: items });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка поиска на HDRezka' });
  }
});

app.get('/api/rezka/details', async (req, res) => {
  try {
    const { id, url } = req.query;
    const target = id || url;
    if (!target) return res.status(400).json({ error: 'Параметр id или url обязателен' });
    const data = await rezka.getDetails(target);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка загрузки данных HDRezka' });
  }
});

app.get('/api/rezka/episodes', async (req, res) => {
  try {
    const { id, translator_id, url } = req.query;
    if (!id || !translator_id) return res.status(400).json({ error: 'Параметры id и translator_id обязательны' });
    const data = await rezka.getEpisodes(id, translator_id, url);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка загрузки эпизодов HDRezka' });
  }
});

app.get('/api/rezka/stream', async (req, res) => {
  try {
    const { id, translator_id, season, episode, is_movie, url } = req.query;
    if (!id) return res.status(400).json({ error: 'Параметр id обязателен' });
    const resolved = await rezka.getStream({
      id,
      translatorId: translator_id,
      season: season ? parseInt(season, 10) : null,
      episode: episode ? parseInt(episode, 10) : null,
      isMovie: is_movie === 'true' || is_movie === '1',
      refererUrl: url
    });

    const proxyUrl = buildProxyStreamUrl(resolved.primaryUrl, resolved.headers);
    const workerUrl = buildWorkerMediaUrl(resolved.primaryUrl, resolved.headers, false);
    const proxiedQualities = {};
    for (const [qk, qv] of Object.entries(resolved.qualities || {})) {
      const wUrl = buildWorkerMediaUrl(qv, resolved.headers, false);
      proxiedQualities[qk] = {
        raw: qv,
        proxy: buildProxyStreamUrl(qv, resolved.headers),
        ...(wUrl ? { worker: wUrl } : {})
      };
    }

    res.json({
      ...resolved,
      proxyUrl,
      ...(workerUrl ? { workerUrl } : {}),
      proxiedQualities,
      recommendedUrl: proxyUrl
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка получения потока HDRezka' });
  }
});

app.post('/api/rezka/stream', async (req, res) => {
  try {
    const { id, translatorId, season, episode, isMovie, url } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Параметр id обязателен' });
    const resolved = await rezka.getStream({
      id,
      translatorId,
      season: season ? parseInt(season, 10) : null,
      episode: episode ? parseInt(episode, 10) : null,
      isMovie: Boolean(isMovie),
      refererUrl: url
    });

    const proxyUrl = buildProxyStreamUrl(resolved.primaryUrl, resolved.headers);
    const workerUrl = buildWorkerMediaUrl(resolved.primaryUrl, resolved.headers, false);
    const proxiedQualities = {};
    for (const [qk, qv] of Object.entries(resolved.qualities || {})) {
      const wUrl = buildWorkerMediaUrl(qv, resolved.headers, false);
      proxiedQualities[qk] = {
        raw: qv,
        proxy: buildProxyStreamUrl(qv, resolved.headers),
        ...(wUrl ? { worker: wUrl } : {})
      };
    }

    res.json({
      ...resolved,
      proxyUrl,
      ...(workerUrl ? { workerUrl } : {}),
      proxiedQualities,
      recommendedUrl: proxyUrl
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка получения потока HDRezka' });
  }
});

// Smart HLS (.m3u8) & MP4 Range Stream Proxy with HMAC signature, SSRF validation,
// Keep-Alive connection pooling, direct CDN segment offloading, multi-worker pool & Watch Party micro-cache
const PROXY_ALLOWED_REQ_HEADERS = new Set(['user-agent', 'referer', 'origin', 'accept', 'accept-language']);
const STREAM_PROXY_CACHE_MB = Math.max(0, Math.min(256, parseInt(process.env.STREAM_PROXY_CACHE_MB ?? '48', 10) || 0));

const directCorsProber = streamProxyHelper.createDirectCorsProber({
  ttlMs: 15 * 60 * 1000,
  timeoutMs: 1500,
  maxOrigins: 500
});

const segmentMicroCache = new streamProxyHelper.SegmentMicroCache({
  maxBytes: STREAM_PROXY_CACHE_MB * 1024 * 1024,
  maxItemBytes: 6 * 1024 * 1024,
  ttlMs: 30000
});

function collectNodeStream(stream, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy(new Error('Upstream text response too large'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks, total)));
    stream.on('error', reject);
  });
}

app.get('/api/stream-proxy', proxyLimiter, async (req, res) => {
  const upstreamController = new AbortController();
  let connectTimer = null;
  let upstreamDestroy = null;
  const onClientAbort = () => {
    if (res.writableEnded) return;
    if (connectTimer) clearTimeout(connectTimer);
    try { upstreamController.abort(); } catch {}
    if (upstreamDestroy) {
      try { upstreamDestroy(); } catch {}
    }
  };
  const cleanupAbort = () => {
    if (connectTimer) clearTimeout(connectTimer);
    res.off('close', onClientAbort);
  };

  try {
    const targetUrl = String(req.query.url || '');
    const rawHeadersParam = typeof req.query.headers === 'string' ? req.query.headers : '';
    const sig = String(req.query.sig || '');
    const forceProxySegments = String(req.query.seg || '').toLowerCase() === 'proxy';

    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return res.status(400).send('Invalid stream URL');
    }
    if (!verifyStreamProxySignature(targetUrl, rawHeadersParam, sig)) {
      return res.status(403).send('Invalid or missing stream proxy signature');
    }
    if (rezka.isKnownStubStreamUrl && rezka.isKnownStubStreamUrl(targetUrl)) {
      return res.status(404).json({ error: 'Этого фильма нет на HDRezka' });
    }
    if (kinogo.isAdUrl && kinogo.isAdUrl(targetUrl)) {
      return res.status(403).json({ error: 'Заблокировано блокировщиком рекламы' });
    }

    let customHeaders = {};
    if (rawHeadersParam) {
      try {
        customHeaders = JSON.parse(rawHeadersParam);
      } catch {}
    }

    const requestedAudioIdx = customHeaders && customHeaders['X-Oulo-Audio'] !== undefined
      ? parseInt(customHeaders['X-Oulo-Audio'], 10)
      : -1;
    const requestedQuality = customHeaders && typeof customHeaders['X-Oulo-Quality'] === 'string'
      ? customHeaders['X-Oulo-Quality'].trim()
      : '';

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'X-Oulo-Seg-Mode, X-Oulo-Proxy-Cache');

    // Path 3 for binary streams (MP4/WebM/MKV/TS/M4S, e.g. HDRezka MP4 Range):
    // Redirect directly to external proxy worker pool unless caller explicitly forced local (&seg=proxy)
    if (!forceProxySegments && STREAM_PROXY_WORKERS.length > 0 && STREAM_PROXY_WORKER_SECRET) {
      const workerRedirectUrl = streamProxyHelper.selectWorkerUrlForMedia({
        rawUrl: targetUrl,
        rawHeadersParam,
        customHeaders,
        workers: STREAM_PROXY_WORKERS,
        workerSecret: STREAM_PROXY_WORKER_SECRET,
        forceLocal: forceProxySegments
      });
      if (workerRedirectUrl) {
        cleanupAbort();
        res.setHeader('X-Oulo-Seg-Mode', 'workers');
        res.setHeader('Cache-Control', 'no-store');
        return res.redirect(302, workerRedirectUrl);
      }
    }

    // Fast path: Watch Party RAM micro-cache & single-flight coalescing for identical HLS segments
    const looksLikePlaylistOrSub =
      customHeaders['X-Oulo-Sub'] === '1' ||
      /\.(?:m3u8?|vtt|srt)(\?|$)|\/manifests\/|manifest\.php|\/__stream\/hls/i.test(targetUrl);
    const canUseSegCache =
      segmentMicroCache.enabled &&
      !req.headers.range &&
      !looksLikePlaylistOrSub &&
      !/\.mp4(\?|$)/i.test(targetUrl);
    const segCacheKey = canUseSegCache ? `${targetUrl}|${rawHeadersParam}` : '';

    if (canUseSegCache) {
      const hit = segmentMicroCache.get(segCacheKey);
      if (hit) {
        res.status(hit.status);
        res.setHeader('Content-Type', hit.contentType);
        res.setHeader('Content-Length', String(hit.body.length));
        res.setHeader('Cache-Control', 'public, max-age=180');
        res.setHeader('X-Oulo-Proxy-Cache', 'HIT');
        return res.end(hit.body);
      }
      const pending = segmentMicroCache.getInflight(segCacheKey);
      if (pending) {
        const coalesced = await pending.catch(() => null);
        if (coalesced && coalesced.body) {
          if (res.writableEnded || res.destroyed) return;
          res.status(coalesced.status);
          res.setHeader('Content-Type', coalesced.contentType);
          res.setHeader('Content-Length', String(coalesced.body.length));
          res.setHeader('Cache-Control', 'public, max-age=180');
          res.setHeader('X-Oulo-Proxy-Cache', 'COALESCED');
          return res.end(coalesced.body);
        }
      }
    }

    const fetchHeaders = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': '*/*'
    };

    for (const [k, v] of Object.entries(customHeaders || {})) {
      const kl = k.toLowerCase();
      if (kl.startsWith('x-oulo-')) continue;
      if (v && typeof v === 'string' && PROXY_ALLOWED_REQ_HEADERS.has(kl)) {
        fetchHeaders[k] = v;
      }
    }

    // Dynamic fresh X-Sp proof header for SetPlay / FastPlay same-origin manifest requests
    if (customHeaders && customHeaders['X-Oulo-Sp'] && filmcehennemi.buildXSpHeader) {
      const freshXSp = filmcehennemi.buildXSpHeader(customHeaders['X-Oulo-Sp'], targetUrl);
      if (freshXSp) fetchHeaders['X-Sp'] = freshXSp;
    }

    if (req.headers.range) {
      fetchHeaders['Range'] = req.headers.range;
    }

    // Headers-only connect timeout so long-running MP4 video streams are NEVER aborted mid-playback
    connectTimer = setTimeout(() => upstreamController.abort(new Error('Upstream response timeout')), 20000);
    res.on('close', onClientAbort);

    let upstream;
    let finalTargetUrl;
    try {
      upstream = await safeStreamPublic(targetUrl, {
        headers: fetchHeaders,
        signal: upstreamController.signal
      }, { allowHttp: true, maxRedirects: 5 });
      finalTargetUrl = upstream.finalUrl;
      upstreamDestroy = upstream.destroy;
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    }

    if (rezka.isKnownStubStreamUrl && rezka.isKnownStubStreamUrl(finalTargetUrl)) {
      if (upstream.stream) upstream.stream.resume();
      cleanupAbort();
      return res.status(404).json({ error: 'Этого фильма нет на данном источнике' });
    }
    if (kinogo.isAdUrl && kinogo.isAdUrl(finalTargetUrl)) {
      if (upstream.stream) upstream.stream.resume();
      cleanupAbort();
      return res.status(403).json({ error: 'Заблокировано блокировщиком рекламы' });
    }

    const contentType = upstream.headers.get('content-type') || '';

    // Handle VTT / SRT / .gz subtitle proxy (unzips .gz, decodes CP1251/CP1254/UTF-8, strips ads, converts to WebVTT)
    const isSubtitle =
      customHeaders['X-Oulo-Sub'] === '1' ||
      /\.(?:vtt|srt)(\?|$)/i.test(finalTargetUrl) ||
      /subencoding-stremio-utf8|dl\.opensubtitles\.org/i.test(finalTargetUrl);

    if (isSubtitle) {
      if (!upstream.ok) {
        if (upstream.stream) upstream.stream.resume();
        cleanupAbort();
        return res.status(upstream.status).send('Subtitle unavailable');
      }
      const rawBuf = await collectNodeStream(upstream.stream, 10 * 1024 * 1024);
      cleanupAbort();
      const encHint = customHeaders['X-Oulo-Sub-Enc'] || '';
      const langHint = customHeaders['X-Oulo-Sub-Lang'] || '';
      const vttText = origsubs.decodeAndConvertSubtitle
        ? origsubs.decodeAndConvertSubtitle(rawBuf, encHint, langHint)
        : rawBuf.toString('utf8');
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.status(200).send(vttText);
    }

    // Check if this is an HLS M3U8/M3U playlist (including SetPlay/FastPlay .txt / manifest.php HLS manifests)
    const isM3u8 =
      /mpegurl|m3u8|audio\/x-mpegurl/i.test(contentType) ||
      /\.m3u8?(\?|$)|\/manifests\/|manifest\.php|\/__stream\/hls/i.test(finalTargetUrl);

    if (isM3u8) {
      const buf = await collectNodeStream(upstream.stream, 25 * 1024 * 1024);
      cleanupAbort();
      let text = buf.toString('utf8');
      if (text.trim().startsWith('#EXTM3U')) {
        if (rezka.isKnownStubPlaylist && rezka.isKnownStubPlaylist(text)) {
          return res.status(404).json({ error: 'Этого фильма нет на данном источнике' });
        }
        // Strict HLS Ad-Blocker: strip VAST/CUE-OUT markers, ad segments, and injected discontinuity ad-breaks
        if (kinogo.stripAdsFromM3u8) {
          text = kinogo.stripAdsFromM3u8(text, finalTargetUrl);
        }
        // Apply multi-audio voice selection for KinoGo / multi-track master playlists
        if (Number.isInteger(requestedAudioIdx) && requestedAudioIdx >= 0 && kinogo.selectAudioTrackInMasterM3u8) {
          text = kinogo.selectAudioTrackInMasterM3u8(text, requestedAudioIdx);
        }
        // Apply explicit quality selection in master playlists (works on Safari/iOS native HLS & Chrome)
        if (requestedQuality && kinogo.filterQualityInMasterM3u8) {
          text = kinogo.filterQualityInMasterM3u8(text, requestedQuality);
        }

        const keepSignedQuery = !!(customHeaders && customHeaders['X-Oulo-Keep-Query'] === '1');
        const hasAudioPidRemap = !!(customHeaders && customHeaders['X-Oulo-Audio-Pid']);
        const effectiveForceProxy = forceProxySegments || hasAudioPidRemap;

        // Path 1: Probe CDN CORS once per origin (cached 15m) to let browsers fetch heavy .ts/.m4s directly
        let directAllowed = false;
        if (STREAM_PROXY_DIRECT_SEGMENTS && !effectiveForceProxy) {
          const sampleSegUrl = streamProxyHelper.extractFirstEligibleSegmentUrl(
            text,
            finalTargetUrl,
            customHeaders,
            keepSignedQuery
          );
          if (sampleSegUrl) {
            const probeOrigin = (req.headers.origin && /^https?:\/\//i.test(req.headers.origin))
              ? req.headers.origin
              : (process.env.PUBLIC_ORIGIN || 'https://oulo.duckdns.org');
            directAllowed = await directCorsProber.probe(sampleSegUrl, probeOrigin, safeFetchPublic);
          }
        }

        const { rewritten, segMode } = streamProxyHelper.rewriteM3u8Playlist({
          text,
          finalTargetUrl,
          rawHeadersParam,
          customHeaders,
          signLocalFn: signStreamProxy,
          directAllowed,
          forceProxySegments: effectiveForceProxy,
          workers: hasAudioPidRemap ? [] : STREAM_PROXY_WORKERS,
          workerSecret: STREAM_PROXY_WORKER_SECRET
        });

        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=15');
        res.setHeader('X-Oulo-Seg-Mode', segMode);
        return res.status(200).send(rewritten);
      }

      // Not an #EXTM3U playlist: send the already-buffered bytes
      res.status(upstream.status);
      if (contentType) res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', String(buf.length));
      if (upstream.status === 200 && !req.headers.range && buf.length <= 25 * 1024 * 1024) {
        res.setHeader('Cache-Control', 'public, max-age=180');
      }
      return res.end(buf);
    }

    // Zero-reencode MPEG-TS audio PID swap (selects English/Turkish track over Hindi/Tamil/Telugu on multi-audio TS streams)
    const audioPidSpec = String(customHeaders?.['X-Oulo-Audio-Pid'] || '').trim();
    if (audioPidSpec && upstream.stream && upstream.status === 200) {
      const parts = audioPidSpec.split(':');
      const primaryPid = parseInt(parts[0], 10) || 0;
      const targetPid = parseInt(parts[1], 10) || 0;
      const dropSet = new Set(String(parts[2] || '').split(',').map(x => parseInt(x, 10)).filter(n => n > 0 && n !== targetPid));
      if (primaryPid > 0 && targetPid > 0 && primaryPid !== targetPid) {
        const tsBuf = await collectNodeStream(upstream.stream, 25 * 1024 * 1024);
        cleanupAbort();
        if (tsBuf.length >= 188 && tsBuf[0] === 0x47) {
          for (let i = 0; i + 188 <= tsBuf.length; i += 188) {
            if (tsBuf[i] !== 0x47) continue;
            const pid = ((tsBuf[i + 1] & 0x1F) << 8) | tsBuf[i + 2];
            if (pid === targetPid) {
              tsBuf[i + 1] = (tsBuf[i + 1] & 0xE0) | ((primaryPid >> 8) & 0x1F);
              tsBuf[i + 2] = primaryPid & 0xFF;
            } else if (dropSet.has(pid)) {
              tsBuf[i + 1] = (tsBuf[i + 1] & 0xE0) | 0x1F;
              tsBuf[i + 2] = 0xFF;
            }
          }
        }
        res.status(200);
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Content-Length', String(tsBuf.length));
        res.setHeader('Cache-Control', 'public, max-age=180');
        return res.end(tsBuf);
      }
    }

    // Binary stream (MP4, TS segment, AAC, etc.) with Keep-Alive connection reuse & zero-delay streaming
    const contentLenNum = parseInt(upstream.headers.get('content-length') || '0', 10) || 0;
    const isSmallChunk = contentLenNum > 0 && contentLenNum <= 25 * 1024 * 1024;
    const isCacheableSegment =
      (upstream.status === 200 || upstream.status === 206) &&
      !req.headers.range &&
      (
        /\.(ts|m4s|aac|m4a|vtt|key)(\?|$)/i.test(finalTargetUrl) ||
        (isSmallChunk && !/\.mp4(\?|$)/i.test(finalTargetUrl))
      );

    // Normalize 206 without client Range to 200 so Nginx/micro-cache shares it cleanly across room viewers
    const outStatus = (isCacheableSegment && upstream.status === 206) ? 200 : upstream.status;
    res.status(outStatus);
    const forwardHeaders = outStatus === 200
      ? ['content-type', 'content-length', 'accept-ranges']
      : ['content-type', 'content-length', 'content-range', 'accept-ranges'];
    for (const h of forwardHeaders) {
      const val = upstream.headers.get(h);
      if (val) res.setHeader(h, val);
    }
    if (isCacheableSegment) {
      res.setHeader('Cache-Control', 'public, max-age=180');
    } else if (upstream.status === 200 && !req.headers.range && /\.(ts|m4s|aac|vtt)(\?|$)/i.test(finalTargetUrl)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, immutable');
    } else {
      res.setHeader('Cache-Control', 'no-store');
      // Disable Nginx buffering/disk temp-files for MP4 & Range byte streams so playback & seeking start instantly
      res.setHeader('X-Accel-Buffering', 'no');
    }

    if (!upstream.stream) {
      cleanupAbort();
      return res.end();
    }

    // Stream straight through via Keep-Alive Node IncomingMessage; optionally tee small HLS segments into RAM micro-cache
    const shouldTeeToCache =
      canUseSegCache &&
      isCacheableSegment &&
      outStatus === 200 &&
      contentLenNum > 0 &&
      contentLenNum <= segmentMicroCache.maxItemBytes &&
      !segmentMicroCache.getInflight(segCacheKey);

    let teeChunks = null;
    let teeBytes = 0;
    let resolveInflight = null;
    if (shouldTeeToCache) {
      teeChunks = [];
      const inflightPromise = new Promise((r) => { resolveInflight = r; });
      segmentMicroCache.setInflight(segCacheKey, inflightPromise);
      res.setHeader('X-Oulo-Proxy-Cache', 'MISS');
      upstream.stream.on('data', (chunk) => {
        if (!teeChunks) return;
        teeBytes += chunk.length;
        if (teeBytes > segmentMicroCache.maxItemBytes) {
          teeChunks = null;
          return;
        }
        teeChunks.push(chunk);
      });
    }

    const finishInflight = (entry) => {
      if (shouldTeeToCache) {
        segmentMicroCache.deleteInflight(segCacheKey);
        if (resolveInflight) {
          resolveInflight(entry || null);
          resolveInflight = null;
        }
      }
    };

    const nodeStream = upstream.stream;
    const onStreamClose = () => {
      if (!res.writableEnded) {
        nodeStream.destroy();
      }
    };
    res.on('close', onStreamClose);
    pipeline(nodeStream, res, (pipeErr) => {
      cleanupAbort();
      res.off('close', onStreamClose);
      if (!pipeErr && teeChunks && teeBytes > 0 && (!contentLenNum || teeBytes === contentLenNum)) {
        const bodyBuf = Buffer.concat(teeChunks, teeBytes);
        const cachedEntry = {
          status: outStatus,
          contentType: contentType || 'application/octet-stream',
          body: bodyBuf
        };
        segmentMicroCache.set(segCacheKey, cachedEntry);
        finishInflight(cachedEntry);
      } else {
        finishInflight(null);
      }
      if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    });
  } catch (e) {
    cleanupAbort();
    if (!res.headersSent) {
      const status = /запрещ|подпис|некоррект/i.test(e.message || '') ? 403 : 502;
      res.status(status).send('Stream proxy error: ' + e.message);
    }
  }
});

// ================= M3U / M3U8 PLAYLIST & STREAM PARSER =================
function parseM3uPlaylistText(rawText, baseUrl = '') {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);

  // Detect real HLS media/master stream vs multi-channel/video M3U playlist
  const isHlsManifest =
    /^#EXT-X-(?:STREAM-INF|TARGETDURATION|MEDIA-SEQUENCE|ENDLIST|PLAYLIST-TYPE|KEY|MAP|BYTERANGE)/m.test(text);
  if (isHlsManifest) {
    return { kind: 'hls', items: [], groups: [] };
  }

  let base = null;
  if (baseUrl) {
    try { base = new URL(baseUrl); } catch {}
  }

  const items = [];
  const groupSet = new Set();
  let curTitle = '';
  let curGroup = '';
  let curLogo = '';
  let curHeaders = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const groupMatch = line.match(/group-title="([^"]*)"/i);
      const logoMatch = line.match(/tvg-logo="([^"]*)"/i);
      const nameAttr = line.match(/tvg-name="([^"]*)"/i);
      const commaIdx = line.lastIndexOf(',');
      const tailTitle = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : '';
      curTitle = tailTitle || (nameAttr ? nameAttr[1].trim() : '');
      curGroup = groupMatch ? groupMatch[1].trim() : '';
      curLogo = logoMatch ? logoMatch[1].trim() : '';
      continue;
    }
    if (line.startsWith('#EXTGRP:')) {
      curGroup = line.slice(8).trim();
      continue;
    }
    if (line.startsWith('#EXTVLCOPT:')) {
      const opt = line.slice(11).trim();
      const refM = opt.match(/^http-referrer=(.+)$/i);
      const uaM = opt.match(/^http-user-agent=(.+)$/i);
      if (refM) curHeaders.Referer = refM[1].trim();
      if (uaM) curHeaders['User-Agent'] = uaM[1].trim();
      continue;
    }
    if (line.startsWith('#')) continue;

    // Resolve stream URL (must be http/https)
    let resolvedUrl = '';
    try {
      const u = base ? new URL(line, base) : new URL(line);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        resolvedUrl = u.toString();
      }
    } catch {}

    if (resolvedUrl) {
      const idx = items.length;
      const streamType = /\.(?:mp4|webm|mkv|mov)(\?|$)/i.test(resolvedUrl) ? 'mp4' : 'hls';
      const hdrObj = Object.keys(curHeaders).length > 0 ? { ...curHeaders } : null;
      const title = curTitle || `Поток ${idx + 1}`;
      const group = curGroup || 'Плейлист';
      groupSet.add(group);
      items.push({
        index: idx,
        title,
        group,
        logo: /^https?:\/\//i.test(curLogo) ? curLogo : '',
        url: resolvedUrl,
        proxyUrl: buildProxyStreamUrl(resolvedUrl, hdrObj),
        streamType
      });
      if (items.length >= 500) break;
    }

    curTitle = '';
    curGroup = '';
    curLogo = '';
    curHeaders = {};
  }

  return { kind: 'playlist', items, groups: Array.from(groupSet) };
}

app.post('/api/m3u/parse', async (req, res) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!rawUrl && !rawText) {
      return res.status(400).json({ error: 'Укажите URL или загрузите файл .m3u' });
    }

    if (rawText) {
      if (rawText.length > 4 * 1024 * 1024) {
        return res.status(413).json({ error: 'Файл плейлиста слишком большой (макс. 4 МБ)' });
      }
      const parsed = parseM3uPlaylistText(rawText, rawUrl);
      if (parsed.kind === 'playlist' && !parsed.items.length) {
        return res.status(400).json({ error: 'В M3U-файле не найдено рабочих http/https потоков' });
      }
      return res.json(parsed);
    }

    const { response: upstream, finalUrl } = await safeFetchPublic(rawUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': '*/*'
      },
      signal: AbortSignal.timeout(12000)
    }, { allowHttp: true, maxRedirects: 5 });

    if (!upstream.ok) {
      return res.status(502).json({ error: `Источник вернул HTTP ${upstream.status}` });
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    const contentLen = parseInt(upstream.headers.get('content-length') || '0', 10) || 0;
    const isBinaryVideo = /^video\//i.test(ct) || /\.(?:mp4|webm|mkv|mov)(\?|$)/i.test(finalUrl) || contentLen > 4 * 1024 * 1024;
    if (isBinaryVideo) {
      try { upstream.body?.cancel(); } catch {}
      return res.json({
        kind: 'direct',
        url: finalUrl,
        proxyUrl: buildProxyStreamUrl(finalUrl),
        streamType: 'mp4'
      });
    }

    const text = await upstream.text();
    const parsed = parseM3uPlaylistText(text, finalUrl);
    if (parsed.kind === 'hls') {
      return res.json({
        kind: 'hls',
        url: finalUrl,
        proxyUrl: buildProxyStreamUrl(finalUrl),
        streamType: 'hls'
      });
    }
    if (!parsed.items.length) {
      // Fallback: treat URL as direct HLS/stream if it wasn't parseable as a multi-entry M3U
      return res.json({
        kind: 'hls',
        url: finalUrl,
        proxyUrl: buildProxyStreamUrl(finalUrl),
        streamType: /\.(?:mp4|webm)(\?|$)/i.test(finalUrl) ? 'mp4' : 'hls'
      });
    }
    return res.json({
      ...parsed,
      sourceUrl: finalUrl
    });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось разобрать M3U' });
  }
});

// ================= 4D CINEMA FX WEBVTT ANALYZER & METADATA TRACK API =================
const FX_CACHE_DIR = path.join(__dirname, 'data', 'fx-cache');
try { fs.mkdirSync(FX_CACHE_DIR, { recursive: true }); } catch {}

const fxJobs = new Map(); // hash -> { status: 'analyzing'|'ready'|'error', startedAt, cueCount, duration, error }
const MAX_CONCURRENT_FX_JOBS = 2;
const fxAnalyzeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 10 });

function fxKeyToHash(rawKey) {
  const clean = String(rawKey || '').trim().slice(0, 512);
  if (!clean) return '';
  return crypto.createHash('sha256').update(clean).digest('hex').slice(0, 24);
}

function getFxCachePath(hash) {
  return path.join(FX_CACHE_DIR, `${hash}.vtt`);
}

function countVttCues(vttText) {
  const matches = String(vttText || '').match(/\d{2}:\d{2}:\d{2}\.\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}\.\d{3}/g);
  return matches ? matches.length : 0;
}

function formatVttTimestamp(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const msTotal = Math.round(s * 1000);
  const hrs = Math.floor(msTotal / 3600000);
  const rem1 = msTotal % 3600000;
  const mins = Math.floor(rem1 / 60000);
  const rem2 = rem1 % 60000;
  const secs = Math.floor(rem2 / 1000);
  const ms = rem2 % 1000;
  const pad2 = (n) => (n < 10 ? '0' + n : String(n));
  const pad3 = (n) => (n < 10 ? '00' + n : (n < 100 ? '0' + n : String(n)));
  return `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}.${pad3(ms)}`;
}

function convertJsonToWebVtt(items) {
  const list = Array.isArray(items) ? items : [];
  const lines = ['WEBVTT', `NOTE oulo-fx custom cues=${list.length}`, ''];
  for (const item of list.slice(0, 2000)) {
    if (!item || typeof item !== 'object') continue;
    const start = Number(item.start ?? item.time ?? item.t ?? 0);
    if (!Number.isFinite(start) || start < 0) continue;
    const end = Number.isFinite(Number(item.end)) ? Math.max(start + 0.18, Number(item.end)) : start + 0.5;
    const type = String(item.type || item.event || 'bass').slice(0, 24);
    const intensity = Math.max(0.1, Math.min(1, Number(item.intensity ?? 0.8) || 0.8));
    const rgb = Array.isArray(item.rgb) && item.rgb.length === 3
      ? item.rgb.map(v => Math.max(0, Math.min(255, Math.round(Number(v) || 0))))
      : [255, 128, 40];
    const payload = { type, intensity: Math.round(intensity * 100) / 100, rgb };
    if (item.haptic) payload.haptic = String(item.haptic).slice(0, 24);
    lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`);
    lines.push(JSON.stringify(payload));
    lines.push('');
  }
  return lines.join('\n');
}

function unwrapStreamUrlForAnalyzer(rawUrl, fallbackRef = '', fallbackOrigin = '') {
  let targetUrl = String(rawUrl || '').trim();
  let referer = String(fallbackRef || '').trim();
  let origin = String(fallbackOrigin || '').trim();
  let userAgent = '';
  if (!targetUrl) return { url: '', referer, origin, userAgent };

  const extractProxyParams = (parsed) => {
    const inner = parsed.searchParams.get('url');
    const ref = parsed.searchParams.get('ref');
    const rawHeaders = parsed.searchParams.get('headers');
    if (inner) targetUrl = inner;
    if (ref && !referer) referer = ref;
    if (rawHeaders) {
      try {
        const hdr = JSON.parse(rawHeaders);
        if (hdr && typeof hdr === 'object') {
          for (const [k, v] of Object.entries(hdr)) {
            const lk = String(k).toLowerCase();
            const sv = String(v || '').trim();
            if (!sv) continue;
            if (lk === 'referer' && !referer) referer = sv;
            else if (lk === 'origin' && !origin) origin = sv;
            else if (lk === 'user-agent' && !userAgent) userAgent = sv;
          }
        }
      } catch {}
    }
  };

  if (targetUrl.startsWith('/api/stream-proxy')) {
    try {
      extractProxyParams(new URL(targetUrl, 'http://localhost'));
    } catch {}
  } else if (/^https?:\/\/[^/]+\/api\/stream-proxy/i.test(targetUrl)) {
    try {
      extractProxyParams(new URL(targetUrl));
    } catch {}
  }

  if (referer && !origin) {
    try {
      origin = new URL(referer).origin;
    } catch {}
  }
  return { url: targetUrl, referer, origin, userAgent };
}

function inspectFxCacheFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { valid: false, stale: false, cueCount: 0 };
  }
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const head = content.slice(0, 200);
    const stale = /NOTE oulo-fx v(?:2|3|4(?:\.1)?(?:\s|-))/.test(head);
    const covMatch = head.match(/coverage=(\d+)\/(\d+)/);
    const lowCoverage = !!(covMatch && Number(covMatch[2]) > 0 && (Number(covMatch[1]) / Number(covMatch[2])) < 0.55);
    const cueCount = countVttCues(content);
    if (cueCount <= 0 || lowCoverage) {
      return { valid: false, stale: true, cueCount: 0 };
    }
    return { valid: !stale, stale, cueCount };
  } catch {
    return { valid: false, stale: true, cueCount: 0 };
  }
}

function buildVersionedVttUrl(hash, filePath) {
  let ver = Date.now();
  try { ver = Math.round(fs.statSync(filePath).mtimeMs); } catch {}
  return `/api/fx/track/${hash}.vtt?v=${ver}`;
}

app.get('/api/fx/models', (req, res) => {
  const yamnetOk = fs.existsSync(path.join(__dirname, 'models', 'yamnet', 'yamnet.tflite'));
  const visionOk = fs.existsSync(path.join(__dirname, 'models', 'vision', 'vision_model_quantized.onnx'))
    && fs.existsSync(path.join(__dirname, 'models', 'vision', 'scene_embeddings.npz'));
  res.json({
    yamnet: { installed: yamnetOk, name: 'YAMNet AudioSet-521' },
    vision: { installed: visionOk, name: 'CLIP ViT-B/32 Vision' },
    ready: yamnetOk || visionOk
  });
});

app.get('/api/fx/track/:hash.vtt', (req, res) => {
  const hash = String(req.params.hash || '').replace(/[^a-f0-9]/gi, '').slice(0, 24);
  if (!hash) return res.status(400).send('Invalid track key');
  const filePath = getFxCachePath(hash);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send('FX track not found');
  }
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.setHeader('Access-Control-Allow-Origin', '*');
  fs.createReadStream(filePath).pipe(res);
});

app.get('/api/fx/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const hash = fxKeyToHash(req.query.key || '');
  if (!hash) return res.status(400).json({ error: 'key required' });
  const filePath = getFxCachePath(hash);
  const job = fxJobs.get(hash);
  if (job && job.status === 'analyzing') {
    const hasPartial = !!(job.vttRev > 0 && fs.existsSync(filePath));
    return res.json({
      status: 'analyzing',
      hash,
      progress: job.progress || 0,
      analyzedSec: job.analyzedSec || 0,
      totalSec: job.totalSec || 0,
      stage: job.stage || 'scanning',
      cueCount: job.cueCount || 0,
      vttRev: job.vttRev || 0,
      vttUrl: hasPartial ? `/api/fx/track/${hash}.vtt?rev=${job.vttRev}&t=${Date.now()}` : '',
      startedAt: job.startedAt
    });
  }
  if (fs.existsSync(filePath)) {
    const info = inspectFxCacheFile(filePath);
    if (info.cueCount > 0 && info.valid) {
      return res.json({
        status: 'ready',
        hash,
        vttUrl: buildVersionedVttUrl(hash, filePath),
        cueCount: info.cueCount,
        progress: 100
      });
    }
    if (info.cueCount <= 0) {
      try { fs.unlinkSync(filePath); } catch {}
    }
  }
  if (job && job.status === 'error') {
    return res.json({ status: 'error', hash, error: job.error || 'Analysis failed' });
  }
  return res.json({ status: 'none', hash });
});

app.post('/api/fx/analyze', fxAnalyzeLimiter, async (req, res) => {
  try {
    // Premium gate: require authenticated Premium/Admin account for server AI 4D analysis
    const authUser = getAuthUserFromReq(req);
    if (!authUser || (!authUser.isPremium && !authUser.isAdmin)) {
      return res.status(403).json({
        code: 'PREMIUM_REQUIRED',
        error: '4D AI-анализ сцен доступен по подписке oulo Premium'
      });
    }
    const rawKey = String(req.body?.key || '').trim();
    const rawStream = String(req.body?.streamUrl || '').trim();
    const rawFallbackStream = String(req.body?.fallbackStreamUrl || '').trim();
    const rawReferer = String(req.body?.referer || '').trim();
    const rawOrigin = String(req.body?.origin || '').trim();
    const durationHint = Number(req.body?.duration) || 0;
    const forceReanalyze = !!req.body?.force;
    const hash = fxKeyToHash(rawKey || rawStream);
    if (!hash || !rawStream) {
      return res.status(400).json({ error: 'Укажите key и streamUrl' });
    }

    const filePath = getFxCachePath(hash);
    const cacheInfo = inspectFxCacheFile(filePath);
    if (!forceReanalyze && cacheInfo.valid && cacheInfo.cueCount > 0) {
      return res.json({ status: 'ready', hash, vttUrl: buildVersionedVttUrl(hash, filePath), cueCount: cacheInfo.cueCount, progress: 100 });
    }
    if (fs.existsSync(filePath) && (forceReanalyze || !cacheInfo.valid)) {
      try { fs.unlinkSync(filePath); } catch {}
    }

    const existing = fxJobs.get(hash);
    if (existing && existing.status === 'analyzing') {
      return res.json({
        status: 'analyzing',
        hash,
        progress: existing.progress || 0,
        analyzedSec: existing.analyzedSec || 0,
        totalSec: existing.totalSec || 0,
        stage: existing.stage || 'scanning',
        startedAt: existing.startedAt
      });
    }

    let runningCount = 0;
    for (const j of fxJobs.values()) {
      if (j.status === 'analyzing') runningCount++;
    }
    if (runningCount >= MAX_CONCURRENT_FX_JOBS) {
      return res.status(429).json({ error: 'Анализатор занят другим фильмом, попробуйте через минуту' });
    }

    let targetInput = '';
    let fallbackInput = '';
    let referer = '';
    let origin = '';
    let userAgent = '';
    // Support analyzing user-uploaded local server videos directly from disk
    const localUploadMatch = rawStream.match(/^\/api\/uploads\/stream\/([a-f0-9]{20,32}\.(?:mp4|m4v|webm|mov|mkv|ogg|ogv))$/i);
    if (localUploadMatch) {
      const localPath = path.join(USER_UPLOADS_DIR, localUploadMatch[1].toLowerCase());
      if (!fs.existsSync(localPath)) {
        return res.status(404).json({ error: 'Загруженное видео не найдено' });
      }
      targetInput = localPath;
    } else {
      const unwrapped = unwrapStreamUrlForAnalyzer(rawStream, rawReferer, rawOrigin);
      await assertSafePublicUrl(unwrapped.url, { allowHttp: true });
      targetInput = unwrapped.url;
      referer = unwrapped.referer;
      origin = unwrapped.origin;
      userAgent = unwrapped.userAgent;
      if (rawFallbackStream && rawFallbackStream !== rawStream) {
        try {
          const fbUnwrapped = unwrapStreamUrlForAnalyzer(rawFallbackStream, referer, origin);
          if (fbUnwrapped.url && fbUnwrapped.url !== targetInput) {
            await assertSafePublicUrl(fbUnwrapped.url, { allowHttp: true });
            fallbackInput = fbUnwrapped.url;
            if (!referer && fbUnwrapped.referer) referer = fbUnwrapped.referer;
            if (!origin && fbUnwrapped.origin) origin = fbUnwrapped.origin;
          }
        } catch {}
      }
    }

    const scriptPath = path.join(__dirname, 'scripts', 'analyze_fx.py');
    if (!fs.existsSync(scriptPath)) {
      return res.status(500).json({ error: 'Скрипт анализатора не найден' });
    }

    if (forceReanalyze && fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch {}
    }

    fxJobs.set(hash, {
      status: 'analyzing',
      startedAt: Date.now(),
      cueCount: 0,
      vttRev: 0,
      progress: 1,
      analyzedSec: 0,
      totalSec: durationHint > 0 ? durationHint : 0,
      stage: 'scanning'
    });
    const pyArgs = [scriptPath, '--url', targetInput, '--out', filePath, '--workers', '1'];
    if (fallbackInput) pyArgs.push('--fallback-url', fallbackInput);
    if (referer) pyArgs.push('--referer', referer);
    if (origin) pyArgs.push('--origin', origin);
    if (userAgent) pyArgs.push('--ua', userAgent);
    if (Number.isFinite(durationHint) && durationHint > 5 && durationHint < 86400) {
      pyArgs.push('--duration', String(Math.round(durationHint)));
    }

    const venvPy = path.join(__dirname, '.fx-venv', 'bin', 'python');
    const pyCmd = (process.platform !== 'win32' && fs.existsSync(venvPy))
      ? venvPy
      : (process.platform === 'win32' ? 'python' : 'python3');
    const child = spawn(pyCmd, pyArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutBuf = '';
    let lastSummaryLine = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('PROGRESS ')) {
          try {
            const p = JSON.parse(line.slice(9));
            const cur = fxJobs.get(hash);
            if (cur && cur.status === 'analyzing') {
              cur.progress = Math.max(cur.progress || 0, Number(p.pct) || 0);
              if (typeof p.analyzedSec === 'number') cur.analyzedSec = p.analyzedSec;
              if (typeof p.totalSec === 'number' && p.totalSec > 0) cur.totalSec = p.totalSec;
              if (p.stage) cur.stage = String(p.stage);
              if (p.partialReady && typeof p.cueCount === 'number' && p.cueCount > (cur.cueCount || 0)) {
                cur.cueCount = p.cueCount;
                cur.vttRev = (cur.vttRev || 0) + 1;
              }
            }
          } catch {}
        } else {
          lastSummaryLine = line;
        }
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

    const hardKill = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 420000);

    child.on('error', (err) => {
      clearTimeout(hardKill);
      fxJobs.set(hash, { status: 'error', error: err.message || 'spawn_error' });
    });

    child.on('close', (code) => {
      clearTimeout(hardKill);
      if (stdoutBuf.trim() && !stdoutBuf.trim().startsWith('PROGRESS ')) {
        lastSummaryLine = stdoutBuf.trim();
      }
      if (code === 0 && fs.existsSync(filePath)) {
        let cueCount = 0;
        let duration = 0;
        try {
          const parsed = JSON.parse(lastSummaryLine || '{}');
          cueCount = Number(parsed.cueCount) || 0;
          duration = Number(parsed.duration) || 0;
        } catch {
          try { cueCount = countVttCues(fs.readFileSync(filePath, 'utf8')); } catch {}
        }
        if (cueCount <= 0) {
          try { fs.unlinkSync(filePath); } catch {}
          const errMsg = 'Не удалось прочитать видеопоток для AI-анализа (0 сцен). Попробуйте другой источник.';
          console.error('[FX] empty analysis for', hash, 'stderr:', stderr.slice(0, 300));
          fxJobs.set(hash, { status: 'error', error: errMsg });
        } else {
          console.log('[FX] ready', hash, `cues=${cueCount}`, lastSummaryLine.slice(0, 180));
          fxJobs.set(hash, { status: 'ready', cueCount, duration, progress: 100, finishedAt: Date.now() });
        }
      } else {
        try { if (fs.existsSync(filePath) && countVttCues(fs.readFileSync(filePath, 'utf8')) <= 0) fs.unlinkSync(filePath); } catch {}
        const errText = (lastSummaryLine || stderr || `exit_${code}`).trim().slice(0, 260);
        console.error('[FX] analyzer exited with code', code, 'for', hash, errText);
        fxJobs.set(hash, { status: 'error', error: errText });
      }
    });

    return res.json({ status: 'analyzing', hash, progress: 1 });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось запустить анализ FX' });
  }
});

app.post('/api/fx/upload', (req, res) => {
  try {
    const rawKey = String(req.body?.key || '').trim();
    const hash = fxKeyToHash(rawKey);
    if (!hash) return res.status(400).json({ error: 'key required' });

    let vttText = '';
    if (typeof req.body?.vtt === 'string' && req.body.vtt.trim()) {
      vttText = req.body.vtt.trim();
      if (!/^WEBVTT\b/i.test(vttText)) {
        vttText = 'WEBVTT\n\n' + vttText;
      }
    } else if (Array.isArray(req.body?.json)) {
      vttText = convertJsonToWebVtt(req.body.json);
    } else {
      return res.status(400).json({ error: 'Передайте WebVTT (.vtt) или JSON таймингов' });
    }

    if (vttText.length > 2 * 1024 * 1024) {
      return res.status(413).json({ error: 'Файл FX слишком большой (макс. 2 МБ)' });
    }

    const cueCount = countVttCues(vttText);
    if (cueCount === 0) {
      return res.status(400).json({ error: 'В файле не найдено валидных WebVTT-таймингов' });
    }

    const filePath = getFxCachePath(hash);
    fs.writeFileSync(filePath, vttText, 'utf8');
    fxJobs.set(hash, { status: 'ready', cueCount, finishedAt: Date.now() });
    return res.json({ ok: true, hash, vttUrl: buildVersionedVttUrl(hash, filePath), cueCount });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось сохранить FX-трек' });
  }
});

// ================= USER VIDEO CHUNKED UPLOAD & HTTP 206 RANGE STREAMING =================
const USER_UPLOADS_DIR = path.join(__dirname, 'data', 'user-uploads');
try { fs.mkdirSync(USER_UPLOADS_DIR, { recursive: true }); } catch {}

const USER_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per video
const USER_UPLOAD_POOL_CAP_BYTES = 15 * 1024 * 1024 * 1024; // 15 GB total rolling pool
const USER_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 24h TTL
const ALLOWED_VIDEO_EXTS = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  ogg: 'video/ogg',
  ogv: 'video/ogg'
};
const activeUploads = new Map(); // id -> { id, userId, ext, title, totalSize, receivedBytes, partPath, finalPath, createdAt }
const uploadInitLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });

function cleanupUserUploadsPool() {
  try {
    const now = Date.now();
    // Clean stale incomplete sessions (>2h)
    for (const [id, sess] of activeUploads.entries()) {
      if (now - sess.createdAt > 2 * 60 * 60 * 1000) {
        try { if (fs.existsSync(sess.partPath)) fs.unlinkSync(sess.partPath); } catch {}
        activeUploads.delete(id);
      }
    }
    const entries = fs.readdirSync(USER_UPLOADS_DIR)
      .map((name) => {
        const full = path.join(USER_UPLOADS_DIR, name);
        try {
          const st = fs.statSync(full);
          return { name, full, size: st.size, mtimeMs: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);

    let total = 0;
    const kept = [];
    for (const f of entries) {
      if (f.name.endsWith('.part')) {
        if (now - f.mtimeMs > 2 * 60 * 60 * 1000) {
          try { fs.unlinkSync(f.full); } catch {}
        }
        continue;
      }
      if (now - f.mtimeMs > USER_UPLOAD_TTL_MS) {
        try { fs.unlinkSync(f.full); } catch {}
        continue;
      }
      total += f.size;
      kept.push(f);
    }

    if (total > USER_UPLOAD_POOL_CAP_BYTES) {
      kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of kept) {
        if (total <= USER_UPLOAD_POOL_CAP_BYTES * 0.85) break;
        try {
          fs.unlinkSync(f.full);
          total -= f.size;
        } catch {}
      }
    }
  } catch {}
}
setInterval(cleanupUserUploadsPool, 30 * 60 * 1000).unref();
cleanupUserUploadsPool();

app.post('/api/uploads/init', authMiddleware, uploadInitLimiter, (req, res) => {
  try {
    const rawName = String(req.body?.filename || 'video.mp4').trim();
    const totalSize = Number(req.body?.size) || 0;
    const title = String(req.body?.title || rawName.replace(/\.[^.]+$/, '')).trim().slice(0, 120) || 'Моё видео';
    const extMatch = rawName.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
    const ext = (extMatch && ALLOWED_VIDEO_EXTS[extMatch[1]]) ? extMatch[1] : 'mp4';

    if (!Number.isFinite(totalSize) || totalSize <= 0) {
      return res.status(400).json({ error: 'Укажите корректный видеофайл' });
    }
    if (totalSize > USER_UPLOAD_MAX_BYTES) {
      return res.status(413).json({ error: 'Максимальный размер для комнаты — 2 ГБ. Для больших файлов выберите режим «Мгновенно (у меня)».' });
    }

    cleanupUserUploadsPool();
    const id = crypto.randomBytes(12).toString('hex');
    const partPath = path.join(USER_UPLOADS_DIR, `${id}.part`);
    const finalPath = path.join(USER_UPLOADS_DIR, `${id}.${ext}`);
    fs.writeFileSync(partPath, Buffer.alloc(0));

    activeUploads.set(id, {
      id,
      userId: req.user.id,
      ext,
      title,
      totalSize,
      receivedBytes: 0,
      partPath,
      finalPath,
      createdAt: Date.now()
    });

    return res.json({ ok: true, uploadId: id, chunkSize: 8 * 1024 * 1024, ext });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Не удалось начать загрузку видео' });
  }
});

app.post('/api/uploads/:id/chunk', authMiddleware, express.raw({ type: 'application/octet-stream', limit: '12mb' }), (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^a-f0-9]/gi, '');
    const sess = activeUploads.get(id);
    if (!sess) return res.status(404).json({ error: 'Сессия загрузки не найдена или истекла' });
    if (sess.userId !== req.user.id) return res.status(403).json({ error: 'Нет доступа к этой загрузке' });

    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) return res.status(400).json({ error: 'Пустой фрагмент файла' });
    if (sess.receivedBytes + buf.length > USER_UPLOAD_MAX_BYTES) {
      try { fs.unlinkSync(sess.partPath); } catch {}
      activeUploads.delete(id);
      return res.status(413).json({ error: 'Превышен лимит 2 ГБ' });
    }

    fs.appendFileSync(sess.partPath, buf);
    sess.receivedBytes += buf.length;
    return res.json({ ok: true, receivedBytes: sess.receivedBytes });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Ошибка записи фрагмента видео' });
  }
});

app.post('/api/uploads/:id/complete', authMiddleware, (req, res) => {
  try {
    const id = String(req.params.id || '').replace(/[^a-f0-9]/gi, '');
    const sess = activeUploads.get(id);
    if (!sess) return res.status(404).json({ error: 'Сессия загрузки не найдена' });
    if (sess.userId !== req.user.id) return res.status(403).json({ error: 'Нет доступа' });
    if (!fs.existsSync(sess.partPath) || sess.receivedBytes <= 0) {
      activeUploads.delete(id);
      return res.status(400).json({ error: 'Файл не был загружен' });
    }

    fs.renameSync(sess.partPath, sess.finalPath);
    activeUploads.delete(id);
    const filename = `${id}.${sess.ext}`;
    return res.json({
      ok: true,
      id,
      url: `/api/uploads/stream/${filename}`,
      size: sess.receivedBytes,
      title: sess.title,
      streamType: 'mp4'
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Не удалось завершить загрузку видео' });
  }
});

app.delete('/api/uploads/:id', authMiddleware, (req, res) => {
  const id = String(req.params.id || '').replace(/[^a-f0-9]/gi, '');
  const sess = activeUploads.get(id);
  if (sess && sess.userId === req.user.id) {
    try { if (fs.existsSync(sess.partPath)) fs.unlinkSync(sess.partPath); } catch {}
    activeUploads.delete(id);
  }
  return res.json({ ok: true });
});

app.get('/api/uploads/stream/:filename', (req, res) => {
  const filename = String(req.params.filename || '');
  const m = filename.match(/^([a-f0-9]{20,32})\.(mp4|m4v|webm|mov|mkv|ogg|ogv)$/i);
  if (!m) return res.status(400).send('Invalid video filename');

  const ext = m[2].toLowerCase();
  const mime = ALLOWED_VIDEO_EXTS[ext] || 'video/mp4';
  const filePath = path.join(USER_UPLOADS_DIR, `${m[1].toLowerCase()}.${ext}`);
  if (!fs.existsSync(filePath)) return res.status(404).send('Video not found or expired');

  let stat;
  try { stat = fs.statSync(filePath); } catch { return res.status(404).send('Video not found'); }
  const fileSize = stat.size;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Cache-Control', 'private, max-age=3600');

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/i, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? Math.min(fileSize - 1, parseInt(parts[1], 10)) : Math.min(fileSize - 1, start + 4 * 1024 * 1024 - 1);
    if (!Number.isFinite(start) || start < 0 || start >= fileSize || end < start) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`);
      return res.end();
    }
    const chunkSize = (end - start) + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkSize,
      'Content-Type': mime
    });
    const stream = fs.createReadStream(filePath, { start, end });
    res.on('close', () => { try { stream.destroy(); } catch {} });
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mime
    });
    const stream = fs.createReadStream(filePath);
    res.on('close', () => { try { stream.destroy(); } catch {} });
    stream.pipe(res);
  }
});

// ================= EXTERNAL -> M3U8 LINK CONVERTER ROUTE =================
let phConverterModulePromise = null;
function getPhConverterModule() {
  if (!phConverterModulePromise) {
    phConverterModulePromise = import('./m3u8-converter/src/index.js');
  }
  return phConverterModulePromise;
}

const phExtractLimiter = createRateLimiter({
  windowMs: 60000,
  max: 30,
  message: 'Слишком много запросов на конвертацию ссылок. Попробуйте через минуту.'
});

app.post('/api/ph/extract', authMiddleware, phExtractLimiter, async (req, res) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const customCookie = typeof req.body?.cookie === 'string' ? req.body.cookie.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ error: 'Укажите ссылку на видео' });
    }

    const { extractM3U8Links } = await getPhConverterModule();

    const phSafeFetch = async (targetUrl, fetchOpts = {}) => {
      const { response, finalUrl } = await safeFetchPublic(
        targetUrl,
        {
          headers: fetchOpts.headers,
          signal: fetchOpts.signal,
          method: fetchOpts.method || 'GET'
        },
        { allowHttp: true, maxRedirects: 5 }
      );
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText || '',
        url: finalUrl || response.url || targetUrl,
        headers: response.headers,
        text: () => response.text(),
        json: () => response.json()
      };
    };

    const result = await extractM3U8Links(rawUrl, {
      expandMaster: true,
      cookie: customCookie || process.env.PH_COOKIE || '',
      fetchImpl: phSafeFetch,
      timeoutMs: 14000
    });

    const refererUrl = result.pageUrl || 'https://www.pornhub.com/';
    let originUrl = 'https://www.pornhub.com';
    try {
      originUrl = new URL(refererUrl).origin;
    } catch {}

    const phHeaders = {
      Referer: refererUrl,
      Origin: originUrl,
      'X-Oulo-Keep-Query': '1'
    };

    const qualities = {};
    const streams = (result.streams || []).map((s) => {
      const label = s.type === 'master' ? 'Авто' : (s.quality || 'HLS');
      const proxyUrl = buildProxyStreamUrl(s.url, phHeaders);
      if (!qualities[label]) {
        qualities[label] = {
          raw: s.url,
          proxy: proxyUrl
        };
      }
      return {
        ...s,
        label,
        rawUrl: s.url,
        proxyUrl
      };
    });

    const primary = streams.find((s) => s.type !== 'master') || streams[0];
    if (!primary) {
      return res.status(404).json({ error: 'Не найдено рабочих .m3u8 потоков' });
    }

    res.json({
      id: result.id,
      title: result.title,
      duration: result.duration,
      pageUrl: result.pageUrl,
      streams,
      qualities,
      recommendedQuality: primary.label,
      rawUrl: primary.rawUrl,
      proxyUrl: primary.proxyUrl,
      recommendedUrl: primary.proxyUrl,
      streamType: 'hls',
      needsProxy: true
    });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось извлечь .m3u8 ссылки' });
  }
});

// ================= ROOMS REST API & SERVERLESS SYNC =================

function isRoomParticipant(room, userId) {
  if (!room || !userId) return false;
  if (room.hostId === userId || room.creatorId === userId) return true;
  for (const p of room.participants.values()) {
    if (p && p.id === userId) return true;
  }
  return false;
}

function createRoomChatMessage(room, user, payload = {}) {
  const raw = typeof payload === 'string' ? { text: payload } : (payload || {});
  const text = String(raw.text || '').trim().slice(0, 800);
  const imageUrl = String(raw.imageUrl || '').trim();
  const viewOnce = !!raw.viewOnce && !!imageUrl;

  if (!text && !imageUrl) {
    throw new Error('Сообщение не может быть пустым');
  }
  if (imageUrl && !isSafeImageUrl(imageUrl, 2500000)) {
    throw new Error('Недопустимый формат или размер фото');
  }

  let replyTo = null;
  if (raw.replyTo && raw.replyTo.id) {
    replyTo = {
      id: String(raw.replyTo.id),
      senderName: String(raw.replyTo.senderName || 'Участник').slice(0, 40),
      text: String(raw.replyTo.text || (raw.replyTo.hasPhoto ? 'Фото' : '')).slice(0, 120),
      hasPhoto: !!raw.replyTo.hasPhoto
    };
  }

  const msgId = 'm_' + crypto.randomBytes(5).toString('hex');
  if (!room.viewOnceStore) room.viewOnceStore = {};
  if (viewOnce) {
    room.viewOnceStore[msgId] = imageUrl;
  }

  const msg = {
    id: msgId,
    system: false,
    user: {
      id: user.id,
      displayName: user.displayName,
      avatar: user.avatar,
      avatarUrl: (user.avatarUrl && !user.avatarUrl.startsWith('data:')) ? user.avatarUrl : '',
      avatarFrame: user.avatarFrame || 'none',
      color: user.color
    },
    text,
    imageUrl: viewOnce ? '' : imageUrl,
    hasPhoto: !!imageUrl,
    viewOnce,
    viewed: false,
    replyTo,
    reactions: {},
    createdAt: Date.now()
  };

  db.incrementUserStat(user.id, 'messagesSent', 1);
  room.messages.push(msg);
  if (room.messages.length > 100) room.messages.shift();
  persistRoomsToDb();
  return msg;
}

function toggleRoomChatReaction(room, userId, messageId, emoji) {
  const msg = (room.messages || []).find(m => m.id === messageId && !m.system);
  if (!msg) throw new Error('Сообщение не найдено');
  const cleanEmoji = String(emoji || '❤️').trim().slice(0, 8);
  if (!msg.reactions) msg.reactions = {};
  if (!Array.isArray(msg.reactions[cleanEmoji])) msg.reactions[cleanEmoji] = [];
  const idx = msg.reactions[cleanEmoji].indexOf(userId);
  if (idx >= 0) {
    msg.reactions[cleanEmoji].splice(idx, 1);
    if (msg.reactions[cleanEmoji].length === 0) delete msg.reactions[cleanEmoji];
  } else {
    msg.reactions[cleanEmoji].push(userId);
  }
  persistRoomsToDb();
  return msg;
}

function consumeRoomChatViewOnce(room, userId, messageId) {
  const msg = (room.messages || []).find(m => m.id === messageId && !m.system);
  if (!msg) throw new Error('Сообщение не найдено');
  if (!msg.viewOnce) throw new Error('Это обычное фото');
  if (!room.viewOnceStore) room.viewOnceStore = {};
  const rawImage = room.viewOnceStore[messageId] || msg.imageUrl || '';
  if (msg.viewed || !rawImage) {
    throw new Error('Фото уже было просмотрено и удалено');
  }
  // Anyone in the room other than sender consumes the one-time photo (or sender can preview if they tap, let's consume when a recipient opens it; if sender opens before recipient, allow preview without destroying, or consume for everyone else)
  if (msg.user && msg.user.id !== userId) {
    msg.viewed = true;
    msg.viewedBy = userId;
    msg.viewedAt = Date.now();
    msg.imageUrl = '';
    delete room.viewOnceStore[messageId];
    persistRoomsToDb();
  }
  return { imageUrl: rawImage, message: msg };
}

app.get('/api/rooms', (req, res) => {
  hydrateRoomsFromDb();
  const list = [];
  for (const r of rooms.values()) {
    if (r.isPublic && r.participants.size > 0) {
      list.push(serializeRoom(r, true));
    }
  }
  list.sort((a, b) => b.participantCount - a.participantCount || b.createdAt - a.createdAt);
  res.json({ rooms: list });
});

// ================= PERSONAL PERMANENT ROOM (oulo PRO) =================
app.get('/api/rooms/personal', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const u = db.getUserById(req.user.id);
  const pr = u?.personalRoom || null;
  const live = pr ? findLiveRoom(pr.slug) : null;
  res.json({
    isPremium: !!u?.isPremium,
    personalRoom: pr,
    suggestedSlug: pr ? pr.slug : db.suggestPersonalRoomSlug(u),
    liveRoom: live && live.participants.size > 0 ? serializeRoom(live, true) : null
  });
});

app.put('/api/rooms/personal', authMiddleware, (req, res) => {
  try {
    hydrateRoomsFromDb();
    const { slug, name, isPublic = false, hostOnlyControl = false } = req.body || {};
    const cleanSlug = db.normalizePersonalRoomSlug(slug);
    if (!cleanSlug) {
      return res.status(400).json({ error: 'Адрес комнаты: 3–24 символа (латиница, цифры, - и _), без служебных слов' });
    }
    const existingLive = findLiveRoom(cleanSlug);
    if (existingLive && existingLive.personalOwnerId !== req.user.id && existingLive.creatorId !== req.user.id) {
      return res.status(409).json({ error: 'Этот адрес сейчас занят другой комнатой' });
    }
    const { user: updatedUser, prevSlug } = db.updatePersonalRoom(req.user.id, {
      slug: cleanSlug,
      name,
      isPublic: !!isPublic,
      hostOnlyControl: !!hostOnlyControl
    });
    const pr = updatedUser.personalRoom;
    if (prevSlug && prevSlug === pr.slug) {
      const liveRoom = findLiveRoom(prevSlug);
      if (liveRoom) {
        liveRoom.name = pr.name;
        liveRoom.isPublic = !!pr.isPublic;
        liveRoom.hostOnlyControl = !!pr.hostOnlyControl;
        persistRoomsToDb(true);
        io.to(liveRoom.code).emit('room:state', serializeRoom(liveRoom, false));
        broadcastPublicRooms();
      }
    }
    res.json({ ok: true, user: updatedUser, personalRoom: pr });
  } catch (e) {
    const status = e && e.code === 'PREMIUM_REQUIRED' ? 403 : 400;
    res.status(status).json({ error: e.message || 'Не удалось сохранить личную комнату', code: e.code || undefined });
  }
});

app.post('/api/rooms/personal/open', authMiddleware, (req, res) => {
  try {
    hydrateRoomsFromDb();
    let u = db.getUserById(req.user.id);
    if (!u || !u.isPremium) {
      return res.status(403).json({
        code: 'PREMIUM_REQUIRED',
        error: 'Личная постоянная комната доступна по подписке oulo PRO'
      });
    }
    if (!u.personalRoom) {
      const autoSlug = db.suggestPersonalRoomSlug(u);
      if (!autoSlug) {
        return res.status(400).json({ error: 'Укажите адрес личной комнаты в настройках' });
      }
      const saved = db.updatePersonalRoom(u.id, {
        slug: autoSlug,
        name: `Кинозал ${u.displayName || u.username}`,
        isPublic: false,
        hostOnlyControl: false
      });
      u = saved.user;
    }
    const room = findOrWakePersonalRoom(u.personalRoom.slug, u);
    if (!room) {
      return res.status(500).json({ error: 'Не удалось открыть личную комнату' });
    }
    if (room._cleanupTimer) {
      clearTimeout(room._cleanupTimer);
      room._cleanupTimer = null;
    }
    room.hostId = u.id;
    const existingEntry = Array.from(room.participants.entries()).find(([, p]) => p.id === u.id);
    const key = existingEntry ? existingEntry[0] : ('http_' + u.id);
    room.participants.set(key, buildRoomParticipant(key, u, existingEntry ? existingEntry[1] : null));
    persistRoomsToDb();
    io.to(room.code).emit('room:participants', getUniqueParticipants(room));
    broadcastPublicRooms();
    res.json({ room: serializeRoom(room, false), user: u });
  } catch (e) {
    res.status(400).json({ error: e.message || 'Не удалось открыть личную комнату' });
  }
});

app.delete('/api/rooms/personal', authMiddleware, (req, res) => {
  try {
    const { user: updatedUser } = db.deletePersonalRoom(req.user.id);
    res.json({ ok: true, user: updatedUser });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/rooms/:code', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const room = findLiveRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'Комната не найдена' });
  const member = isRoomParticipant(room, req.user.id);
  if (!room.isPublic && !member) {
    return res.status(403).json({ error: 'Доступ к приватной комнате только для участников' });
  }
  res.json({ room: serializeRoom(room, !member) });
});

app.post('/api/rooms', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const { name, isPublic = false, hostOnlyControl = false, media = null, playback = null } = req.body || {};
  const initTime = playback && typeof playback.currentTime === 'number' && !isNaN(playback.currentTime)
    ? Math.max(0, playback.currentTime)
    : 0;
  const initPlaying = playback && typeof playback.playing === 'boolean' ? playback.playing : false;
  const code = generateRoomCode();
  const room = {
    code,
    name: String(name || (media && media.title) || `Комната ${req.user.displayName}`).trim().slice(0, 60),
    isPublic: !!isPublic,
    creatorId: req.user.id,
    hostId: req.user.id,
    hostOnlyControl: !!hostOnlyControl,
    createdAt: Date.now(),
    participants: new Map(), // socketId -> userObj
    media: media || null,
    playback: {
      playing: initPlaying,
      currentTime: initTime,
      rate: 1,
      updatedAt: Date.now()
    },
    queue: [],
    messages: [],
    viewOnceStore: {}
  };
  room.participants.set('http_' + req.user.id, buildRoomParticipant('http_' + req.user.id, req.user));
  rooms.set(code, room);
  persistRoomsToDb();
  broadcastPublicRooms();
  db.incrementUserStat(req.user.id, 'roomsCreated', 1);
  res.json({ room: serializeRoom(room, false) });
});

// HTTP Room Join / Poll / Sync
app.post('/api/rooms/:code/join', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const room = findOrWakePersonalRoom(req.params.code, req.user);
  if (!room) return res.status(404).json({ error: 'Комната не найдена или уже закрыта' });

  if (room._cleanupTimer) {
    clearTimeout(room._cleanupTimer);
    room._cleanupTimer = null;
  }
  if (room.creatorId === req.user.id) {
    room.hostId = req.user.id;
  }

  const existingEntry = Array.from(room.participants.entries()).find(([, p]) => p.id === req.user.id);
  const key = existingEntry ? existingEntry[0] : ('http_' + req.user.id);
  room.participants.set(key, buildRoomParticipant(key, req.user, existingEntry ? existingEntry[1] : null));
  persistRoomsToDb();
  io.to(room.code).emit('room:participants', getUniqueParticipants(room));
  broadcastPublicRooms();
  res.json({ room: serializeRoom(room, false) });
});

app.post('/api/rooms/:code/leave', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const room = findLiveRoom(req.params.code);
  if (room) {
    const code = room.code;
    for (const [k, p] of room.participants.entries()) {
      if (p.id === req.user.id) {
        room.participants.delete(k);
      }
    }
    if (pruneDeadParticipants(room) === 0) {
      closeEmptyRoom(code);
      return res.json({ ok: true, deleted: true });
    }
    // Transfer host to next active viewer instead of kicking everyone out
    if (room.hostId === req.user.id) {
      const remaining = Array.from(room.participants.values());
      if (remaining.length > 0) {
        room.hostId = remaining[0].id;
        io.to(code).emit('room:state', serializeRoom(room, false));
      }
    } else {
      io.to(code).emit('room:participants', getUniqueParticipants(room));
    }
    persistRoomsToDb(true);
    broadcastPublicRooms();
  }
  res.json({ ok: true });
});

app.post('/api/rooms/:code/sync', authMiddleware, (req, res) => {
  hydrateRoomsFromDb();
  const room = findLiveRoom(req.params.code);
  if (!room) return res.status(404).json({ error: 'Комната не найдена' });
  const code = room.code;
  if (!isRoomParticipant(room, req.user.id)) {
    return res.status(403).json({ error: 'Сначала войдите в комнату' });
  }

  const { action, currentTime, playing, rate, media, initialTime, settings, clientId, remoteCmd } = req.body || {};

  const canControl = !room.hostOnlyControl || room.hostId === req.user.id;
  let stateChangedImmediate = false;
  let stateChangedLazy = false;

  if (canControl) {
    if (media) {
      const startSec = typeof initialTime === 'number' && !isNaN(initialTime) ? Math.max(0, initialTime) : 0;
      room.media = media;
      room.playback = {
        playing: typeof playing === 'boolean' ? playing : true,
        currentTime: startSec,
        rate: 1,
        updatedAt: Date.now(),
        lastAction: 'media_changed',
        lastActionId: 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        lastActionAt: Date.now(),
        actorClientId: clientId || '',
        actor: { id: req.user.id, displayName: req.user.displayName, avatar: req.user.avatar }
      };
      io.to(code).emit('room:media_changed', {
        media: room.media,
        playback: { ...room.playback, serverTime: Date.now() }
      });
      stateChangedImmediate = true;
    } else if (action === 'play' || action === 'pause' || action === 'seek' || action === 'rate' || action === 'remote' || action === 'heartbeat') {
      const effectiveNow = getEffectiveTime(room.playback);
      const isRecentExplicitCmd = room.playback && room.playback.lastActionAt && (Date.now() - room.playback.lastActionAt < 4000);
      if (action === 'heartbeat' && isRecentExplicitCmd && clientId && room.playback.actorClientId && room.playback.actorClientId !== clientId) {
        // Ignore stale heartbeat so remote command wins
      } else {
        const nextPlayback = {
          ...room.playback,
          playing: typeof playing === 'boolean' ? playing : room.playback.playing,
          currentTime: typeof currentTime === 'number' && !isNaN(currentTime) ? Math.max(0, currentTime) : effectiveNow,
          rate: typeof rate === 'number' && Number.isFinite(rate) ? Math.max(0.25, Math.min(3, rate)) : (room.playback.rate || 1),
          updatedAt: Date.now()
        };
        if (action !== 'heartbeat') {
          nextPlayback.lastAction = remoteCmd || action;
          nextPlayback.lastActionId = 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
          nextPlayback.lastActionAt = Date.now();
          nextPlayback.actorClientId = clientId || '';
          nextPlayback.actor = { id: req.user.id, displayName: req.user.displayName, avatar: req.user.avatar };
        }
        room.playback = nextPlayback;
        if (action !== 'heartbeat') {
          io.to(code).emit('player:sync', {
            ...room.playback,
            action: remoteCmd || action,
            serverTime: Date.now(),
            actor: nextPlayback.actor
          });
          stateChangedImmediate = true;
        } else {
          stateChangedLazy = true;
        }
      }
    }
    if (settings && (room.hostId === req.user.id || room.creatorId === req.user.id)) {
      if (typeof settings.isPublic === 'boolean') room.isPublic = settings.isPublic;
      if (typeof settings.hostOnlyControl === 'boolean') room.hostOnlyControl = settings.hostOnlyControl;
      if (typeof settings.name === 'string' && settings.name.trim()) room.name = settings.name.trim().slice(0, 60);
      if (room.isPersonal && room.personalOwnerId === req.user.id) {
        try {
          db.updatePersonalRoom(req.user.id, {
            slug: room.code,
            name: room.name,
            isPublic: room.isPublic,
            hostOnlyControl: room.hostOnlyControl
          });
        } catch {}
      }
      stateChangedImmediate = true;
      io.to(room.code).emit('room:state', serializeRoom(room, false));
      broadcastPublicRooms();
    }
    if (stateChangedImmediate) {
      persistRoomsToDb(true);
    } else if (stateChangedLazy) {
      persistRoomsToDb('lazy');
    }
  }

  res.json({ room: serializeRoom(room, false) });
});

app.post('/api/rooms/:code/chat', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const msg = createRoomChatMessage(room, req.user, req.body || {});
    io.to(code).emit('chat:message', msg);

    const preview = msg.text || (msg.viewOnce ? 'Одноразовое фото' : 'Фотография');
    const otherUserIds = new Set();
    for (const p of room.participants.values()) {
      if (p && p.id && p.id !== req.user.id) otherUserIds.add(p.id);
    }
    await Promise.all(
      Array.from(otherUserIds).map(uid => sendPushToUser(uid, {
        type: 'room_chat',
        title: `${req.user.displayName} (в комнате)`,
        body: preview,
        tag: 'roomchat-' + msg.id,
        data: { roomCode: code, openChat: true },
        msg: { ...msg, imageUrl: '' }
      }))
    );
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/rooms/:code/chat/react', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const msg = toggleRoomChatReaction(room, req.user.id, req.body?.messageId, req.body?.emoji);
    io.to(code).emit('chat:updated', msg);
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/rooms/:code/chat/view-once', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const result = consumeRoomChatViewOnce(room, req.user.id, req.body?.messageId);
    io.to(code).emit('chat:updated', result.message);
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.put('/api/rooms/:code/chat/:messageId', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const msg = (room.messages || []).find(m => m.id === req.params.messageId && !m.system);
    if (!msg) return res.status(404).json({ error: 'Сообщение не найдено' });
    if (msg.user?.id !== req.user.id) return res.status(403).json({ error: 'Можно редактировать только свои сообщения' });
    const clean = String(req.body?.text || '').trim().slice(0, 800);
    if (!clean && !msg.hasPhoto) return res.status(400).json({ error: 'Текст не может быть пустым' });
    msg.text = clean;
    msg.editedAt = Date.now();
    persistRoomsToDb();
    io.to(code).emit('chat:updated', msg);
    res.json({ message: msg });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/rooms/:code/chat/:messageId', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const idx = (room.messages || []).findIndex(m => m.id === req.params.messageId && !m.system);
    if (idx === -1) return res.status(404).json({ error: 'Сообщение не найдено' });
    if (room.messages[idx].user?.id !== req.user.id && room.hostId !== req.user.id) {
      return res.status(403).json({ error: 'Нет прав для удаления' });
    }
    const removed = room.messages.splice(idx, 1)[0];
    persistRoomsToDb();
    io.to(code).emit('chat:deleted', { id: removed.id });
    res.json({ id: removed.id, deleted: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/rooms/:code/invite', authMiddleware, async (req, res) => {
  try {
    hydrateRoomsFromDb();
    const room = findLiveRoom(req.params.code);
    if (!room) return res.status(404).json({ error: 'Комната не найдена' });
    const code = room.code;
    if (!isRoomParticipant(room, req.user.id)) return res.status(403).json({ error: 'Сначала войдите в комнату' });
    const { friendId } = req.body || {};
    if (!friendId) return res.status(400).json({ error: 'Не указан друг' });
    if (!db.areFriends(req.user.id, friendId)) {
      return res.status(403).json({ error: 'Приглашать можно только друзей' });
    }

    const invitePayload = {
      from: {
        id: req.user.id,
        displayName: req.user.displayName,
        avatar: req.user.avatar
      },
      room: {
        code: room.code,
        name: room.name,
        mediaTitle: room.media?.title || room.name,
        poster: room.media?.poster || ''
      }
    };

    const targetSockets = userSockets.get(friendId);
    if (targetSockets && targetSockets.size > 0) {
      for (const sid of targetSockets) {
        io.to(sid).emit('room:invite_received', invitePayload);
      }
    } else {
      db.pushUserNotification(friendId, {
        type: 'room_invite',
        title: 'Приглашение в комнату',
        body: `${req.user.avatar} ${req.user.displayName} зовёт смотреть «${invitePayload.room.mediaTitle}»`,
        roomCode: room.code,
        invitePayload
      });
    }
    emitInboxNotification(friendId, {
      type: 'room_invite',
      title: `${req.user.displayName} зовёт в комнату`,
      body: `Смотреть вместе: «${invitePayload.room.mediaTitle}»`,
      from: req.user,
      roomCode: room.code,
      roomName: room.name,
      mediaTitle: invitePayload.room.mediaTitle,
      poster: invitePayload.room.poster,
      invitePayload
    });
    await sendPushToUser(friendId, {
      type: 'room_invite',
      title: `${req.user.displayName} зовёт в комнату`,
      body: `Смотреть вместе: «${invitePayload.room.mediaTitle}»`,
      tag: 'invite-' + room.code,
      data: { roomCode: room.code },
      invitePayload
    });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ================= SOCKET.IO REAL-TIME ENGINE =================

io.on('connection', (socket) => {
  let currentUser = null;

  socket.on('auth:identify', ({ token, visible, isTv }) => {
    const payload = db.verifyToken(token);
    if (!payload || !payload.id) {
      if (token) socket.emit('session:revoked', { reason: 'invalid_token' });
      return;
    }
    const user = db.getUserById(payload.id);
    if (!user || (user.username && user.username.startsWith('guest_'))) return;
    currentUser = user;
    const prevMeta = socketMeta.get(socket.id);
    const nextIsTv = typeof isTv === 'boolean' ? isTv : !!prevMeta?.isTv;
    socketMeta.set(socket.id, {
      userId: user.id,
      sessionId: payload.sid || null,
      roomCode: prevMeta?.roomCode || null,
      visible: typeof visible === 'boolean' ? visible : true,
      isTv: nextIsTv
    });
    if (payload.sid) {
      const sockUa = String(socket.handshake?.headers?.['user-agent'] || '');
      const sockIp = String(socket.handshake?.headers?.['x-forwarded-for'] || socket.handshake?.address || '').split(',')[0].trim();
      db.touchUserSession(user.id, payload.sid, { userAgent: sockUa, ip: sockIp, isTv: nextIsTv });
    }

    if (!userSockets.has(user.id)) userSockets.set(user.id, new Set());
    userSockets.get(user.id).add(socket.id);

    notifyFriendsPresence(user.id);
  });

  socket.on('app:visibility', ({ visible }) => {
    const meta = socketMeta.get(socket.id);
    if (meta) {
      meta.visible = !!visible;
    }
  });

  function leaveCurrentRoom(isExplicitLeave = false) {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode) return;
    const code = meta.roomCode;
    meta.roomCode = null;
    socket.leave(code);

    const room = rooms.get(code);
    if (!room) return;

    const departing = room.participants.get(socket.id);
    room.participants.delete(socket.id);
    if (currentUser?.id) {
      room.participants.delete('http_' + currentUser.id);
    }

    if (departing) {
      socket.to(code).emit('voice:peer_left', { socketId: socket.id });
    }
    if (room.meshPeers && room.meshPeers.delete(socket.id)) {
      socket.to(code).emit('mesh:peer_left', { socketId: socket.id });
    }

    // 1. If room is now empty (after pruning any stale sockets)
    if (pruneDeadParticipants(room) === 0) {
      if (room._cleanupTimer) {
        clearTimeout(room._cleanupTimer);
        room._cleanupTimer = null;
      }
      if (isExplicitLeave) {
        // Last person exited room -> close & delete room immediately
        closeEmptyRoom(code);
        if (currentUser) notifyFriendsPresence(currentUser.id);
        return;
      }
      // Tab/app closed or network drop -> short 15s grace window for F5 reload, then auto-close empty room!
      room._cleanupTimer = setTimeout(() => {
        closeEmptyRoom(code);
      }, 15000);
    } else {
      // Room still has other viewers — transfer host cleanly instead of kicking active viewers!
      if (room.hostId === currentUser?.id) {
        if (isExplicitLeave) {
          const remaining = Array.from(room.participants.values());
          room.hostId = remaining[0].id;
          addSystemMessage(room, `${remaining[0].displayName} теперь хост комнаты`);
          io.to(code).emit('room:state', serializeRoom(room, false));
        } else {
          if (room._hostTransferTimer) clearTimeout(room._hostTransferTimer);
          room._hostTransferTimer = setTimeout(() => {
            const r = rooms.get(code);
            if (!r) return;
            const remaining = Array.from(r.participants.values());
            if (remaining.length > 0 && !remaining.some(p => p.id === r.hostId)) {
              r.hostId = remaining[0].id;
              addSystemMessage(r, `${remaining[0].displayName} теперь хост комнаты`);
              io.to(code).emit('room:state', serializeRoom(r, false));
              persistRoomsToDb();
            }
          }, 45000);
        }
      }
      io.to(code).emit('room:state', serializeRoom(room, false));
    }

    persistRoomsToDb();
    broadcastPublicRooms();
    if (currentUser) notifyFriendsPresence(currentUser.id);
  }

  function addSystemMessage(room, text) {
    const msg = {
      id: 'm_' + crypto.randomBytes(4).toString('hex'),
      system: true,
      text,
      createdAt: Date.now()
    };
    room.messages.push(msg);
    if (room.messages.length > 100) room.messages.shift();
    persistRoomsToDb();
    io.to(room.code).emit('chat:message', msg);
  }

  socket.on('room:join', ({ code, token }) => {
    hydrateRoomsFromDb();
    if (!currentUser && token) {
      const payload = db.verifyToken(token);
      if (payload && payload.id) currentUser = db.getUserById(payload.id);
    }
    if (!currentUser || (currentUser.username && currentUser.username.startsWith('guest_'))) {
      return socket.emit('room:error', { error: 'Войдите в аккаунт для входа в комнату' });
    }

    let room = findOrWakePersonalRoom(code, currentUser);
    if (!room) {
      return socket.emit('room:error', { error: 'Комната не найдена или уже закрыта' });
    }
    const cleanCode = room.code;

    const prevMetaBefore = socketMeta.get(socket.id);
    if (prevMetaBefore && prevMetaBefore.roomCode && prevMetaBefore.roomCode !== cleanCode) {
      leaveCurrentRoom(true);
    }

    // Cancel pending cleanup timer if any
    if (room._cleanupTimer) {
      clearTimeout(room._cleanupTimer);
      room._cleanupTimer = null;
    }

    // If original creator / host returned, cancel transfer timer and restore host
    if (room.creatorId === currentUser.id || room.hostId === currentUser.id) {
      if (room._hostTransferTimer) {
        clearTimeout(room._hostTransferTimer);
        room._hostTransferTimer = null;
      }
      room.hostId = currentUser.id;
    }

    const wasAlreadyInRoom = Array.from(room.participants.values()).some(p => p.id === currentUser.id);

    // Remove stale http_ placeholder for this user if upgrading to Socket.io
    room.participants.delete('http_' + currentUser.id);

    const prevMeta = socketMeta.get(socket.id);
    socket.join(cleanCode);
    socketMeta.set(socket.id, {
      userId: currentUser.id,
      roomCode: cleanCode,
      visible: prevMeta ? prevMeta.visible !== false : true,
      isTv: !!prevMeta?.isTv
    });

    currentUser = db.getUserById(currentUser.id) || currentUser;
    room.participants.set(socket.id, buildRoomParticipant(socket.id, currentUser));

    persistRoomsToDb();
    socket.emit('room:joined', serializeRoom(room, false));
    io.to(cleanCode).emit('room:participants', getUniqueParticipants(room));
    if (!wasAlreadyInRoom) {
      addSystemMessage(room, `${currentUser.avatar} ${currentUser.displayName} в комнате`);
      socket.to(cleanCode).emit('room:pass_entry', buildRoomParticipant(socket.id, currentUser));
    }

    broadcastPublicRooms();
    notifyFriendsPresence(currentUser.id);
  });

  socket.on('room:leave', () => {
    leaveCurrentRoom(true);
  });

  // Synchronized playback (Play, Pause, Seek, Rate — volume/mute are strictly local!)
  socket.on('player:sync', ({ action, currentTime, playing, rate, clientId, remoteCmd }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;

    if (room.hostOnlyControl && room.hostId !== currentUser.id) {
      return socket.emit('player:sync', {
        ...room.playback,
        currentTime: getEffectiveTime(room.playback),
        serverTime: Date.now(),
        actor: null
      });
    }

    const effectiveNow = getEffectiveTime(room.playback);

    if (action === 'play' && typeof currentTime === 'number' && currentTime < 2 && effectiveNow > 5 && room.playback.playing) {
      return socket.emit('player:sync', {
        ...room.playback,
        currentTime: effectiveNow,
        serverTime: Date.now(),
        action: 'resync'
      });
    }

    const nextPlayback = {
      ...room.playback,
      playing: typeof playing === 'boolean' ? playing : room.playback.playing,
      currentTime: typeof currentTime === 'number' && !isNaN(currentTime) ? Math.max(0, currentTime) : effectiveNow,
      rate: typeof rate === 'number' && Number.isFinite(rate) ? Math.max(0.25, Math.min(3, rate)) : (room.playback.rate || 1),
      updatedAt: Date.now(),
      lastAction: remoteCmd || action || 'sync',
      lastActionId: 'act_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      lastActionAt: Date.now(),
      actorClientId: clientId || '',
      actor: {
        id: currentUser.id,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar
      }
    };
    room.playback = nextPlayback;
    persistRoomsToDb();

    socket.to(room.code).emit('player:sync', {
      ...room.playback,
      action: remoteCmd || action || 'sync',
      serverTime: Date.now(),
      actor: nextPlayback.actor
    });
  });

  // Addressable TV Remote Audio Control (routes ONLY to the same user's own TV session, never other viewers)
  socket.on('tv:remote_audio', ({ volume, muted }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const mySockets = userSockets.get(currentUser.id);
    if (!mySockets) return;
    for (const sid of mySockets) {
      if (sid === socket.id) continue;
      const otherMeta = socketMeta.get(sid);
      if (otherMeta && otherMeta.roomCode === meta.roomCode && otherMeta.isTv) {
        io.to(sid).emit('tv:remote_audio', {
          volume: typeof volume === 'number' ? Math.max(0, Math.min(2.5, volume)) : undefined,
          muted: typeof muted === 'boolean' ? muted : undefined
        });
      }
    }
  });

  // Continuous heartbeat from host / active player to keep all devices tightly in sync
  socket.on('player:heartbeat', ({ currentTime, playing, rate, clientId }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;

    // Only accept authoritative heartbeat from host (or anyone if host isn't in room)
    if (room.hostId !== currentUser.id) return;
    if (typeof currentTime !== 'number' || isNaN(currentTime)) return;
    const isRecentExplicitCmd = room.playback && room.playback.lastActionAt && (Date.now() - room.playback.lastActionAt < 4000);
    if (isRecentExplicitCmd && clientId && room.playback.actorClientId && room.playback.actorClientId !== clientId) return;

    room.playback = {
      ...room.playback,
      playing: typeof playing === 'boolean' ? playing : room.playback.playing,
      currentTime: Math.max(0, currentTime),
      rate: typeof rate === 'number' && Number.isFinite(rate) ? Math.max(0.25, Math.min(3, rate)) : (room.playback.rate || 1),
      updatedAt: Date.now()
    };

    socket.to(room.code).emit('player:heartbeat', {
      ...room.playback,
      serverTime: Date.now()
    });
  });

  socket.on('player:request_sync', () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    socket.emit('player:sync', {
      ...room.playback,
      currentTime: getEffectiveTime(room.playback),
      serverTime: Date.now(),
      action: 'resync'
    });
  });

  // Change media / Z01 balancer / voice / episode / custom link in room
  socket.on('room:set_media', ({ media, initialTime, playing, roomCode } = {}) => {
    const meta = socketMeta.get(socket.id) || {};
    const targetCode = meta.roomCode || (roomCode ? String(roomCode).trim() : '');
    if (!targetCode || !currentUser) return;
    const room = findLiveRoom(targetCode);
    if (!room) return;
    if (!meta.roomCode) {
      socket.join(room.code);
      socketMeta.set(socket.id, { ...meta, roomCode: room.code });
    }

    if (room.hostOnlyControl && room.hostId !== currentUser.id) {
      return socket.emit('toast', { type: 'warn', text: 'Только хост может менять видео в этой комнате' });
    }

    const startSec = typeof initialTime === 'number' && !isNaN(initialTime) ? Math.max(0, initialTime) : 0;
    room.media = media;
    if (media && media.title && !room.isPersonal && room.name.startsWith('Комната ')) {
      room.name = media.title;
    }
    room.playback = {
      playing: typeof playing === 'boolean' ? playing : true,
      currentTime: startSec,
      rate: 1,
      updatedAt: Date.now()
    };
    persistRoomsToDb();

    const epTag = media?.season && media?.episode ? ` (S${media.season}E${media.episode})` : '';
    const voiceTag = media?.voiceName ? ` · ${media.voiceName}` : '';
    addSystemMessage(room, `${currentUser.displayName} включил(а): ${media?.title || 'Видео'}${epTag}${voiceTag}`);

    io.to(room.code).emit('room:media_changed', {
      media: room.media,
      playback: {
        ...room.playback,
        serverTime: Date.now()
      }
    });

    broadcastPublicRooms();
    notifyFriendsPresence(currentUser.id);
  });

  // Room settings update (public/private, hostOnlyControl, room name)
  socket.on('room:settings', ({ isPublic, hostOnlyControl, name }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room || (room.hostId !== currentUser.id && room.creatorId !== currentUser.id)) return;

    if (typeof isPublic === 'boolean') room.isPublic = isPublic;
    if (typeof hostOnlyControl === 'boolean') room.hostOnlyControl = hostOnlyControl;
    if (typeof name === 'string' && name.trim()) room.name = name.trim().slice(0, 60);

    persistRoomsToDb();
    io.to(room.code).emit('room:state', serializeRoom(room, false));
    broadcastPublicRooms();
  });

  // Chat messages (text, photos, view-once photos, replies)
  socket.on('chat:send', (payload) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;

    try {
      const msg = createRoomChatMessage(room, currentUser, payload);
      io.to(room.code).emit('chat:message', msg);
    } catch (e) {
      socket.emit('toast', { type: 'error', text: e.message });
    }
  });

  // Toggle emoji reaction on a specific room chat message
  socket.on('chat:react', ({ messageId, emoji }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    try {
      const msg = toggleRoomChatReaction(room, currentUser.id, messageId, emoji);
      io.to(room.code).emit('chat:updated', msg);
    } catch {}
  });

  socket.on('chat:edit', ({ messageId, text }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const msg = (room.messages || []).find(m => m.id === messageId && !m.system);
    if (!msg || msg.user?.id !== currentUser.id) return;
    const clean = String(text || '').trim().slice(0, 800);
    if (!clean && !msg.hasPhoto) return;
    msg.text = clean;
    msg.editedAt = Date.now();
    persistRoomsToDb();
    io.to(room.code).emit('chat:updated', msg);
  });

  socket.on('chat:delete', ({ messageId }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const idx = (room.messages || []).findIndex(m => m.id === messageId && !m.system);
    if (idx === -1) return;
    if (room.messages[idx].user?.id !== currentUser.id && room.hostId !== currentUser.id) return;
    const removed = room.messages.splice(idx, 1)[0];
    persistRoomsToDb();
    io.to(room.code).emit('chat:deleted', { id: removed.id });
  });

  // Floating emoji reactions over the video player
  socket.on('room:reaction', ({ emoji }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;

    db.incrementUserStat(currentUser.id, 'reactionsSent', 1);
    io.to(room.code).emit('room:reaction', {
      id: 'rx_' + crypto.randomBytes(3).toString('hex'),
      emoji: String(emoji || '🔥').slice(0, 8),
      user: {
        id: currentUser.id,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar
      }
    });
  });

  // Invite friend to room
  socket.on('room:invite', ({ friendId }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !friendId) return;
    if (!db.areFriends(currentUser.id, friendId)) {
      return socket.emit('toast', { type: 'error', text: 'Приглашать можно только друзей' });
    }
    const room = rooms.get(meta.roomCode);
    if (!room) return;

    const invitePayload = {
      from: {
        id: currentUser.id,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar,
        avatarUrl: currentUser.avatarUrl || '',
        avatarFrame: currentUser.avatarFrame || 'none',
        color: currentUser.color || '#22c55e'
      },
      room: {
        code: room.code,
        name: room.name,
        mediaTitle: room.media?.title || room.name,
        poster: room.media?.poster || ''
      }
    };

    const targetSockets = userSockets.get(friendId);
    emitInboxNotification(friendId, {
      type: 'room_invite',
      title: `${currentUser.displayName} зовёт в комнату`,
      body: `Смотреть вместе: «${invitePayload.room.mediaTitle}»`,
      from: currentUser,
      roomCode: room.code,
      roomName: room.name,
      mediaTitle: invitePayload.room.mediaTitle,
      poster: invitePayload.room.poster,
      invitePayload
    });
    if (!targetSockets || targetSockets.size === 0) {
      return socket.emit('toast', { type: 'info', text: 'Приглашение сохранено в уведомлениях друга' });
    }

    for (const sid of targetSockets) {
      io.to(sid).emit('room:invite_received', invitePayload);
    }
    socket.emit('toast', { type: 'success', text: 'Приглашение отправлено!' });
  });

  // Direct Messages (Friends Private Chat: text, photo, viewOnce, reply)
  socket.on('dm:send', (payload = {}) => {
    const { toId } = payload;
    if (!currentUser || !toId) return;
    try {
      const msg = db.sendDirectMessage(currentUser.id, toId, payload);
      const safeForSockets = {
        ...msg,
        imageUrl: msg.viewOnce ? '' : msg.imageUrl
      };
      for (const uid of [currentUser.id, toId]) {
        const sids = userSockets.get(uid);
        if (sids) {
          for (const sid of sids) {
            io.to(sid).emit('dm:message', safeForSockets);
          }
        }
      }
      const preview = msg.text || (msg.viewOnce ? 'Одноразовое фото' : (msg.hasImage ? 'Фотография' : 'Новое сообщение'));
      emitInboxNotification(toId, {
        type: 'dm_message',
        msgId: msg.id,
        fromId: currentUser.id,
        from: msg.sender || currentUser,
        title: msg.sender?.displayName || currentUser.displayName,
        body: preview
      });
    } catch (e) {
      socket.emit('toast', { type: 'error', text: e.message });
    }
  });

  socket.on('dm:react', ({ friendId, messageId, emoji }) => {
    if (!currentUser || !friendId || !messageId) return;
    try {
      const msg = db.toggleDmReaction(currentUser.id, friendId, messageId, emoji);
      const safeMsg = { ...msg, imageUrl: msg.viewOnce ? '' : msg.imageUrl };
      for (const uid of [currentUser.id, friendId]) {
        const sids = userSockets.get(uid);
        if (sids) {
          for (const sid of sids) {
            io.to(sid).emit('dm:updated', safeMsg);
          }
        }
      }
    } catch {}
  });

  socket.on('dm:edit', ({ friendId, messageId, text }) => {
    if (!currentUser || !friendId || !messageId) return;
    try {
      const msg = db.editDirectMessage(currentUser.id, friendId, messageId, text);
      for (const uid of [currentUser.id, friendId]) {
        const sids = userSockets.get(uid);
        if (sids) {
          for (const sid of sids) {
            io.to(sid).emit('dm:updated', msg);
          }
        }
      }
    } catch {}
  });

  socket.on('dm:delete', ({ friendId, messageId }) => {
    if (!currentUser || !friendId || !messageId) return;
    try {
      const result = db.deleteDirectMessage(currentUser.id, friendId, messageId);
      for (const uid of [currentUser.id, friendId]) {
        const sids = userSockets.get(uid);
        if (sids) {
          for (const sid of sids) {
            io.to(sid).emit('dm:deleted', result);
          }
        }
      }
    } catch {}
  });

  socket.on('dm:read', ({ friendId }) => {
    if (!currentUser || !friendId) return;
    db.markDirectMessagesRead(currentUser.id, friendId);
    const friendSids = userSockets.get(friendId);
    if (friendSids) {
      for (const sid of friendSids) {
        io.to(sid).emit('dm:read_ack', { readerId: currentUser.id });
      }
    }
  });

  socket.on('dm:typing', ({ toId, typing }) => {
    if (!currentUser || !toId) return;
    if (!db.areFriends(currentUser.id, toId)) return;
    const friendSids = userSockets.get(toId);
    if (friendSids) {
      for (const sid of friendSids) {
        io.to(sid).emit('dm:typing_state', {
          fromId: currentUser.id,
          displayName: currentUser.displayName,
          avatar: currentUser.avatar,
          avatarUrl: currentUser.avatarUrl || '',
          color: currentUser.color || '#00e676',
          typing: !!typing
        });
      }
    }
  });

  socket.on('chat:typing', ({ typing }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    socket.to(meta.roomCode).emit('chat:typing_state', {
      userId: currentUser.id,
      displayName: currentUser.displayName,
      avatar: currentUser.avatar,
      avatarUrl: currentUser.avatarUrl || '',
      color: currentUser.color || '#00e676',
      typing: !!typing
    });
  });

  // WebRTC Voice Chat signaling inside room
  socket.on('voice:toggle', ({ active, muted }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const p = room.participants.get(socket.id);
    if (!p) return;

    const wasInVoice = p.inVoice;
    p.inVoice = !!active;
    p.muted = !!muted;
    room.participants.set(socket.id, p);

    io.to(room.code).emit('room:participants', getUniqueParticipants(room));

    if (!wasInVoice && p.inVoice) {
      socket.to(room.code).emit('voice:peer_joined', { socketId: socket.id, user: p });
    } else if (wasInVoice && !p.inVoice) {
      socket.to(room.code).emit('voice:peer_left', { socketId: socket.id });
    }
  });

  socket.on('voice:signal', ({ toSocketId, data }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !toSocketId) return;
    const targetMeta = socketMeta.get(toSocketId);
    if (!targetMeta || targetMeta.roomCode !== meta.roomCode) return;
    io.to(toSocketId).emit('voice:signal', {
      fromSocketId: socket.id,
      data
    });
  });

  socket.on('voice:speaking', ({ speaking }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const userSummary = {
      id: currentUser.id,
      displayName: currentUser.displayName,
      avatar: currentUser.avatar,
      avatarUrl: currentUser.avatarUrl || '',
      avatarFrame: currentUser.avatarFrame || 'none',
      color: currentUser.color || '#22c55e'
    };
    io.to(meta.roomCode).emit('voice:speaking', {
      socketId: socket.id,
      userId: currentUser.id,
      user: userSummary,
      displayName: userSummary.displayName,
      avatar: userSummary.avatar,
      avatarUrl: userSummary.avatarUrl,
      color: userSummary.color,
      speaking: !!speaking
    });
  });

  // Oulo Mesh v1 P2P Room Signaling (SDP/ICE relay only — zero media bytes touch VPS!)
  socket.on('mesh:join', () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    if (!room.meshPeers) room.meshPeers = new Set();
    const existing = Array.from(room.meshPeers).filter((sid) => sid !== socket.id && io.sockets.sockets.has(sid)).slice(-6);
    room.meshPeers.add(socket.id);
    socket.emit('mesh:peers', { peers: existing });
    socket.to(room.code).emit('mesh:peer_joined', { socketId: socket.id });
  });

  socket.on('mesh:leave', () => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode) return;
    const room = rooms.get(meta.roomCode);
    if (!room || !room.meshPeers) return;
    if (room.meshPeers.delete(socket.id)) {
      socket.to(room.code).emit('mesh:peer_left', { socketId: socket.id });
    }
  });

  socket.on('mesh:signal', ({ toSocketId, data }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !toSocketId || !data) return;
    const targetMeta = socketMeta.get(toSocketId);
    if (!targetMeta || targetMeta.roomCode !== meta.roomCode) return;
    io.to(toSocketId).emit('mesh:signal', {
      fromSocketId: socket.id,
      data
    });
  });

  // Smart Buffering Wait (sync buffering status across room)
  socket.on('player:buffering', ({ buffering, currentTime }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    socket.to(room.code).emit('player:buffering_state', {
      userId: currentUser.id,
      buffering: !!buffering,
      currentTime: typeof currentTime === 'number' ? currentTime : 0,
      user: {
        id: currentUser.id,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar
      }
    });
  });

  // Room Playlist Queue & Voting
  socket.on('room:queue_add', ({ movie }) => {
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !movie) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    if (!Array.isArray(room.queue)) room.queue = [];
    const mType = movie.type === 'tv' || movie.serial === 1 ? 'tv' : 'movie';
    const mKey = `${mType}:${String(movie.id)}`;
    if (room.queue.some(q => `${(q.movie?.type === 'tv' || q.movie?.serial === 1) ? 'tv' : 'movie'}:${String(q.movie?.id)}` === mKey)) {
      return socket.emit('toast', { type: 'info', text: 'Этот фильм уже в очереди комнаты' });
    }
    const item = {
      id: 'q_' + crypto.randomBytes(4).toString('hex'),
      movie: {
        id: movie.id,
        title: String(movie.title || 'Фильм').slice(0, 140),
        original_title: String(movie.original_title || '').slice(0, 140),
        year: String(movie.year || '').slice(0, 10),
        poster: String(movie.poster || '').slice(0, 400),
        backdrop: String(movie.backdrop || '').slice(0, 400),
        type: mType,
        serial: mType === 'tv' ? 1 : 0,
        vote_average: movie.vote_average || ''
      },
      addedBy: {
        id: currentUser.id,
        displayName: currentUser.displayName,
        avatar: currentUser.avatar
      },
      votes: [currentUser.id],
      createdAt: Date.now()
    };
    room.queue.push(item);
    persistRoomsToDb();
    addSystemMessage(room, `${currentUser.displayName} добавил(а) в очередь: «${item.movie.title}»`);
    io.to(room.code).emit('room:queue_updated', room.queue);
  });

  socket.on('room:queue_vote', ({ queueId, itemId }) => {
    const targetId = queueId || itemId;
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !targetId) return;
    const room = rooms.get(meta.roomCode);
    if (!room || !Array.isArray(room.queue)) return;
    const item = room.queue.find(q => q.id === targetId);
    if (!item) return;
    if (!Array.isArray(item.votes)) item.votes = [];
    const idx = item.votes.indexOf(currentUser.id);
    if (idx >= 0) item.votes.splice(idx, 1);
    else item.votes.push(currentUser.id);
    room.queue.sort((a, b) => (b.votes?.length || 0) - (a.votes?.length || 0) || a.createdAt - b.createdAt);
    persistRoomsToDb();
    io.to(room.code).emit('room:queue_updated', room.queue);
  });

  socket.on('room:queue_remove', ({ queueId, itemId }) => {
    const targetId = queueId || itemId;
    const meta = socketMeta.get(socket.id);
    if (!meta || !meta.roomCode || !currentUser || !targetId) return;
    const room = rooms.get(meta.roomCode);
    if (!room || !Array.isArray(room.queue)) return;
    const idx = room.queue.findIndex(q => q.id === targetId);
    if (idx === -1) return;
    const item = room.queue[idx];
    if (room.hostOnlyControl && room.hostId !== currentUser.id && item.addedBy?.id !== currentUser.id) {
      return socket.emit('toast', { type: 'warn', text: 'Удалить из очереди может только хост или автор' });
    }
    room.queue.splice(idx, 1);
    persistRoomsToDb();
    io.to(room.code).emit('room:queue_updated', room.queue);
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom();
    if (currentUser && userSockets.has(currentUser.id)) {
      const set = userSockets.get(currentUser.id);
      set.delete(socket.id);
      if (set.size === 0) userSockets.delete(currentUser.id);
      notifyFriendsPresence(currentUser.id);
    }
    socketMeta.delete(socket.id);
  });
});

// Healthcheck endpoint
app.get('/healthz', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

// Explicit 404 JSON for unknown /api/* routes (never return HTML 200 for bad API calls)
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API маршрут не найден' });
});

// SPA fallback (serves bootstrapped localized HTML on /, /tr, /de, /en and nested routes; respects account-bound language)
app.get('*', (req, res) => {
  const langMatch = req.path.match(/^\/(tr|de|en)(\/|$)/i);
  const lang = langMatch ? langMatch[1].toLowerCase() : 'ru';
  if (maybeRedirectToAccountLang(req, res, lang)) return;
  const cleanPath = req.path.replace(/^\/(tr|de|en)(?=\/|$)/i, '') || '/';
  const roomPathMatch = cleanPath.match(/^\/room\/([A-Za-z0-9_-]+)\/?$/i);
  const ogTags = roomPathMatch ? buildRoomOgTags(roomPathMatch[1]) : '';
  const html = renderBootstrappedIndexHtml(lang, ogTags);
  if (html) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    return res.status(200).send(html);
  }
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

function notifyTitleBecameAvailable(movie, lang, sourceLabel) {
  if (!movie || !movie.id) return;
  const type = movie.type === 'tv' || movie.serial === 1 ? 'tv' : 'movie';
  const compKey = `${type}:${movie.id}`;
  const subscribers = db.getUsersWhoBookmarked(compKey);
  for (const uid of subscribers) {
    const title = movie.title || movie.name || 'Фильм';
    const notif = {
      id: 'avail_' + crypto.randomBytes(5).toString('hex'),
      type: 'content_update',
      title: `Доступно к просмотру: ${title}`,
      body: `Появилось в источнике ${sourceLabel || 'oulo'} (${String(lang || 'ru').toUpperCase()})`,
      movie,
      createdAt: Date.now()
    };
    db.pushUserNotification(uid, notif);
    emitInboxNotification(uid, notif);
    const sockets = userSockets.get(uid);
    if (sockets) {
      for (const sid of sockets) io.to(sid).emit('user:content_update', notif);
    }
    sendPushToUser(uid, {
      title: notif.title,
      body: notif.body,
      tag: `avail_${compKey}`,
      url: lang && lang !== 'ru' ? `/${lang}/` : '/'
    }).catch(() => {});
  }
}

async function checkBookmarkedTvUpdates() {
  try {
    const shows = db.getAllBookmarkedTvShows();
    if (!shows.length) return;
    for (const item of shows.slice(0, 40)) {
      const latest = await z01.getTvLastAiredEpisode(item.movie.id, 'ru');
      if (!latest || !latest.season || !latest.episode) continue;
      const prev = db.getEpisodeTracker(item.key);
      if (prev && (latest.season > prev.lastSeason || (latest.season === prev.lastSeason && latest.episode > prev.lastEpisode))) {
        const showTitle = latest.title || item.movie.title || 'Сериал';
        const epTag = `S${String(latest.season).padStart(2, '0')}E${String(latest.episode).padStart(2, '0')}`;
        for (const uid of item.userIds) {
          const notif = {
            id: 'ep_' + crypto.randomBytes(5).toString('hex'),
            type: 'new_episode',
            title: `Новая серия: ${showTitle}`,
            body: `Вышла серия ${epTag} — уже можно посмотреть!`,
            movie: item.movie,
            season: latest.season,
            episode: latest.episode,
            createdAt: Date.now()
          };
          db.pushUserNotification(uid, notif);
          emitInboxNotification(uid, notif);
          const sockets = userSockets.get(uid);
          if (sockets) {
            for (const sid of sockets) io.to(sid).emit('user:content_update', notif);
          }
          sendPushToUser(uid, {
            title: notif.title,
            body: notif.body,
            tag: `ep_${item.key}_${epTag}`,
            url: '/'
          }).catch(() => {});
        }
      }
      db.updateEpisodeTracker(item.key, {
        lastSeason: latest.season,
        lastEpisode: latest.episode,
        lastAirDate: latest.airDate,
        title: latest.title || item.movie.title || ''
      });
      await new Promise(r => setTimeout(r, 350));
    }
  } catch (err) {
    console.warn('[EpisodeWatcher] check error:', err.message);
  }
}

const PORT = process.env.PORT || 3000;
db.initCloudDb().finally(() => {
  hydrateRoomsFromDb();
  server.listen(PORT, () => {
    console.log(`oulo server running at http://localhost:${PORT}`);
    // Pre-compress key static bundles into RAM immediately so first client hits 0ms disk/CPU cache
    for (const rel of ['/styles.min.css', '/app.min.js', '/app.tv.js', '/tr.min.js', '/de.min.js', '/en.min.js', '/manifest.json']) {
      getPrecompressedStaticAsset(rel);
    }

    // Keep homepage catalog feeds permanently hot in RAM across all 4 languages (0ms SSR bootstrap!)
    const warmFeeds = (forceRefresh = false) => {
      Promise.allSettled([
        z01.getCatalogFeed('trending', 1, 'ru', { forceRefresh }),
        z01.getCatalogFeed('trending', 1, 'tr', { forceRefresh }),
        z01.getCatalogFeed('trending', 1, 'de', { forceRefresh }),
        z01.getCatalogFeed('trending', 1, 'en', { forceRefresh }),
        z01.getCatalogFeed('popular_movies', 1, 'ru', { forceRefresh }),
        z01.getCatalogFeed('popular_tv', 1, 'ru', { forceRefresh }),
        z01.getCatalogFeed('turkish_tv', 1, 'tr', { forceRefresh })
      ]).catch(() => {});
    };
    setTimeout(() => warmFeeds(false), 400);
    const feedWarmTimer = setInterval(() => warmFeeds(true), 8 * 60 * 1000);
    if (feedWarmTimer.unref) feedWarmTimer.unref();

    // Weekly Availability Cron disabled by default to protect VPS IP from upstream rate-limits
    // (enable explicitly via ENABLE_AVAILABILITY_CRON=1 or trigger manually via /api/admin/availability-scan)
    if (process.env.ENABLE_AVAILABILITY_CRON === '1') {
      availability.startWeeklyScheduler(
        { z01, filmcehennemi, diziyou, filmpalast, vidsrc, origsubs },
        notifyTitleBecameAvailable
      );
    }

    // Start New Episode Update Watcher (checks bookmarked TV shows every 6h)
    setTimeout(() => checkBookmarkedTvUpdates().catch(() => {}), 3 * 60 * 1000).unref();
    const epTimer = setInterval(() => checkBookmarkedTvUpdates().catch(() => {}), 6 * 60 * 60 * 1000);
    if (epTimer.unref) epTimer.unref();
  });
});

let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] Received ${signal}, preserving active rooms to database...`);
  try {
    persistRoomsToDb(true);
    db.flushCloudDb();
  } catch (err) {
    console.error('[Server] Error during graceful shutdown:', err);
  }
  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 4000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

module.exports = app;
