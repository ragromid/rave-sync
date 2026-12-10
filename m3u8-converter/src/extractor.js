import { normalizeVideoUrl, unescapeExtractedUrl } from './url.js';
import { extractFlashvarsFromHtml } from './html-parser.js';
import { parseM3U8 } from './m3u8-parser.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const DEFAULT_COOKIES = {
  accessAgeDisclaimerPH: '1',
  accessAgeDisclaimerUK: '1',
  age_verified: '1',
};

/**
 * Простой Cookie Jar для сохранения сессионных кук между запросами
 * (страница видео -> /video/get_media -> .m3u8 плейлисты).
 */
export class CookieJar {
  constructor(initialCookieHeader = '') {
    this.cookies = new Map(Object.entries(DEFAULT_COOKIES));
    if (initialCookieHeader) {
      this.addCookieHeader(initialCookieHeader);
    }
  }

  addCookieHeader(header) {
    for (const part of String(header).split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (name) this.cookies.set(name, value);
    }
  }

  captureFromResponse(response) {
    let setCookies = [];
    if (typeof response.headers.getSetCookie === 'function') {
      setCookies = response.headers.getSetCookie();
    } else {
      const raw = response.headers.get('set-cookie');
      if (raw) setCookies = [raw];
    }

    for (const raw of setCookies) {
      const firstPair = String(raw).split(';')[0];
      const idx = firstPair.indexOf('=');
      if (idx === -1) continue;
      const name = firstPair.slice(0, idx).trim();
      const value = firstPair.slice(idx + 1).trim();
      if (name) this.cookies.set(name, value);
    }
  }

  toHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

function buildHeaders(refererUrl, jar, accept = '*/*') {
  let origin = 'https://www.pornhub.com';
  try {
    origin = new URL(refererUrl).origin;
  } catch {
    // fallback
  }

  const headers = {
    'User-Agent': USER_AGENT,
    Accept: accept,
    'Accept-Language': 'en-US,en;q=0.9',
    Referer: refererUrl,
    Origin: origin,
  };

  const cookieHeader = jar?.toHeader?.();
  if (cookieHeader) {
    headers.Cookie = cookieHeader;
  }

  return headers;
}

function parseQualityHeight(item) {
  const q = item?.quality;
  if (Array.isArray(q)) {
    const nums = q.map((v) => parseInt(v, 10)).filter((n) => Number.isFinite(n) && n > 0);
    return nums.length === 1 ? nums[0] : null;
  }
  const n = parseInt(q, 10);
  if (Number.isFinite(n) && n > 0) return n;
  const h = parseInt(item?.height, 10);
  return Number.isFinite(h) && h > 0 ? h : null;
}

function isHlsDefinition(def) {
  const url = String(def?.videoUrl || def?.url || '');
  const fmt = String(def?.format || '').toLowerCase();
  return fmt === 'hls' || url.includes('.m3u8') || url.includes('m3u8');
}

/**
 * Основная функция конвертера: URL страницы видео -> список всех .m3u8 ссылок.
 */
export async function extractM3U8Links(inputUrl, options = {}) {
  const {
    expandMaster = true,
    cookie = process.env.PH_COOKIE || '',
    fetchImpl = fetch,
    timeoutMs = 15000,
  } = options;

  const pageUrl = normalizeVideoUrl(inputUrl);
  const jar = new CookieJar(cookie);

  const fetchWithTimeout = async (url, init = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        redirect: 'follow',
        ...init,
        signal: controller.signal,
      });
      jar.captureFromResponse(res);
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  // 1. Загружаем HTML страницы видео
  const pageRes = await fetchWithTimeout(pageUrl, {
    headers: buildHeaders(
      pageUrl,
      jar,
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    ),
  });

  if (!pageRes.ok) {
    throw new Error(
      `Не удалось загрузить страницу видео: HTTP ${pageRes.status} ${pageRes.statusText}`
    );
  }

  const finalPageUrl = pageRes.url || pageUrl;
  const html = await pageRes.text();
  const parsedPage = extractFlashvarsFromHtml(html);

  const viewkeyMatch = finalPageUrl.match(/viewkey=([a-zA-Z0-9_-]+)/);
  const videoId = viewkeyMatch ? viewkeyMatch[1] : null;

  // 2. Собираем первичные HLS-определения из flashvars.mediaDefinitions (и резолвим /video/get_media)
  const rawDefs = Array.isArray(parsedPage.flashvars?.mediaDefinitions)
    ? [...parsedPage.flashvars.mediaDefinitions]
    : [];

  if (rawDefs.length === 0) {
    for (const u of parsedPage.fallbackGetMediaUrls) {
      rawDefs.push({ format: 'hls', videoUrl: u, quality: null });
    }
    for (const u of parsedPage.fallbackM3U8Urls) {
      rawDefs.push({ format: 'hls', videoUrl: u, quality: null });
    }
  }

  const resolvedHlsEntries = [];
  const seenSourceUrls = new Set();

  for (const def of rawDefs) {
    const rawUrl = unescapeExtractedUrl(def?.videoUrl || '');
    if (!rawUrl || seenSourceUrls.has(rawUrl)) continue;
    seenSourceUrls.add(rawUrl);

    if (rawUrl.includes('/video/get_media')) {
      try {
        const mediaRes = await fetchWithTimeout(rawUrl, {
          headers: buildHeaders(finalPageUrl, jar, 'application/json,text/plain,*/*'),
        });
        if (!mediaRes.ok) continue;
        const json = await mediaRes.json();
        if (Array.isArray(json)) {
          for (const item of json) {
            if (!item?.videoUrl || !isHlsDefinition(item)) continue;
            resolvedHlsEntries.push({
              url: unescapeExtractedUrl(item.videoUrl),
              height: parseQualityHeight(item),
              defaultQuality: Boolean(item.defaultQuality),
            });
          }
        }
      } catch {
        // пропускаем недоступный get_media, если есть другие
      }
    } else if (isHlsDefinition(def)) {
      resolvedHlsEntries.push({
        url: rawUrl,
        height: parseQualityHeight(def),
        defaultQuality: Boolean(def.defaultQuality),
      });
    }
  }

  if (resolvedHlsEntries.length === 0) {
    throw new Error(
      'Не удалось найти HLS (.m3u8) ссылки на этой странице. Возможно, видео удалено, требует авторизации/cookies (--cookie) или защищено проверкой.'
    );
  }

  // 3. Раскрываем Master .m3u8 плейлисты в отдельные .m3u8 по каждому качеству
  const streamsMap = new Map();
  const masterUrls = [];

  const upsertStream = (stream) => {
    const existing = streamsMap.get(stream.url);
    if (!existing) {
      streamsMap.set(stream.url, stream);
      return;
    }
    streamsMap.set(stream.url, {
      ...existing,
      height: existing.height || stream.height || null,
      width: existing.width || stream.width || null,
      quality: existing.height || !stream.height ? existing.quality : stream.quality,
      bandwidth: existing.bandwidth || stream.bandwidth || null,
      bitrateKbps: existing.bitrateKbps || stream.bitrateKbps || null,
      fps: existing.fps || stream.fps || null,
      codecs: existing.codecs || stream.codecs || null,
      segmentCount: existing.segmentCount || stream.segmentCount || null,
      duration: existing.duration || stream.duration || null,
    });
  };

  for (const entry of resolvedHlsEntries) {
    if (!expandMaster) {
      const h = entry.height;
      upsertStream({
        quality: h ? `${h}p` : 'master/auto',
        height: h,
        width: null,
        bitrateKbps: null,
        fps: null,
        codecs: null,
        type: h ? 'media' : 'master',
        url: entry.url,
      });
      continue;
    }

    try {
      const plRes = await fetchWithTimeout(entry.url, {
        headers: buildHeaders(
          finalPageUrl,
          jar,
          'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*'
        ),
      });

      if (!plRes.ok) {
        upsertStream({
          quality: entry.height ? `${entry.height}p` : 'hls',
          height: entry.height,
          width: null,
          bitrateKbps: null,
          fps: null,
          codecs: null,
          type: 'unknown',
          url: entry.url,
        });
        continue;
      }

      const finalPlUrl = plRes.url || entry.url;
      const text = await plRes.text();
      const parsed = parseM3U8(text, finalPlUrl);

      if (parsed.kind === 'master' && parsed.variants.length > 0) {
        if (!masterUrls.includes(finalPlUrl)) {
          masterUrls.push(finalPlUrl);
        }
        for (const v of parsed.variants) {
          upsertStream({
            quality: v.quality,
            height: v.height,
            width: v.width,
            bitrateKbps: v.bitrateKbps,
            fps: v.fps,
            codecs: v.codecs,
            type: 'media',
            url: v.url,
          });
        }
      } else if (parsed.kind === 'media') {
        const h = entry.height;
        upsertStream({
          quality: h ? `${h}p` : 'media',
          height: h,
          width: null,
          bitrateKbps: null,
          fps: null,
          codecs: null,
          type: 'media',
          segmentCount: parsed.segmentCount,
          duration: parsed.duration,
          url: finalPlUrl,
        });
      } else {
        upsertStream({
          quality: entry.height ? `${entry.height}p` : 'hls',
          height: entry.height,
          width: null,
          bitrateKbps: null,
          fps: null,
          codecs: null,
          type: 'unknown',
          url: finalPlUrl,
        });
      }
    } catch {
      upsertStream({
        quality: entry.height ? `${entry.height}p` : 'hls',
        height: entry.height,
        width: null,
        bitrateKbps: null,
        fps: null,
        codecs: null,
        type: 'unknown',
        url: entry.url,
      });
    }
  }

  // Сортировка: сначала самые высокие разрешения и битрейт
  const streams = Array.from(streamsMap.values()).sort((a, b) => {
    const ha = a.height || 0;
    const hb = b.height || 0;
    if (hb !== ha) return hb - ha;
    return (b.bitrateKbps || 0) - (a.bitrateKbps || 0);
  });

  // Добавляем master-плейлист в конец списка (если он был)
  for (const mUrl of masterUrls) {
    if (!streams.some((s) => s.url === mUrl)) {
      streams.push({
        quality: 'master (auto)',
        height: null,
        width: null,
        bitrateKbps: null,
        fps: null,
        codecs: null,
        type: 'master',
        url: mUrl,
      });
    }
  }

  return {
    id: videoId,
    title: parsedPage.title || 'Untitled Video',
    duration: parsedPage.duration,
    pageUrl: finalPageUrl,
    streams,
  };
}
