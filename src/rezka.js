/**
 * HDRezka Scraper & Streaming Engine for RaveLampa
 * Supports automatic Anubis Proof-of-Work solver, Cookie persistence,
 * search, translator/voice selection, TV series season/episode mapping,
 * stream decoding (#h cipher) and subtitle extraction.
 */

const crypto = require('crypto');
const { assertSafePublicUrl, safeFetchPublic } = require('./netsec');

const DEFAULT_MIRROR = 'https://hdrezka.me';
const FALLBACK_MIRRORS = [
  'https://hdrezka.me',
  'https://rezka.ag',
  'https://hdrezka.ag',
  'https://hdrezka.ac'
];
const REZKA_ALLOWED_HOSTS = [
  'hdrezka.me',
  'rezka.ag',
  'hdrezka.ag',
  'hdrezka.ac',
  'hdrezka.co',
  'hdrezka.cc',
  'hdrezka.cm',
  'hdrezka.website',
  'rezka-ua.tv',
  'rezka-ua.in',
  'kinopub.me'
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  setFromHeader(header) {
    if (!header) return;
    const items = Array.isArray(header) ? header : [header];
    for (const item of items) {
      if (!item) continue;
      const first = item.split(';')[0];
      const eqIdx = first.indexOf('=');
      if (eqIdx !== -1) {
        const key = first.slice(0, eqIdx).trim();
        const val = first.slice(eqIdx + 1).trim();
        if (val) {
          this.cookies.set(key, val);
        } else if (!this.cookies.has(key)) {
          this.cookies.set(key, '');
        }
      }
    }
  }
  toString() {
    return Array.from(this.cookies.entries())
      .filter(([_, v]) => Boolean(v))
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
}

// In-memory cookie jar and bounded caches
const jar = new CookieJar();
const searchCache = new Map();
const detailsCache = new Map();
const episodesCache = new Map();
const idToUrlMap = new Map();
const visitedPages = new Set();

function setIdUrl(id, url) {
  if (!id || !url) return;
  const k = String(id);
  if (idToUrlMap.has(k)) idToUrlMap.delete(k);
  if (idToUrlMap.size >= 1000) {
    idToUrlMap.delete(idToUrlMap.keys().next().value);
  }
  idToUrlMap.set(k, url);
}

function markVisitedPage(url) {
  if (!url) return;
  if (visitedPages.has(url)) return;
  if (visitedPages.size >= 500) {
    visitedPages.delete(visitedPages.values().next().value);
  }
  visitedPages.add(url);
}

function getCached(map, key, ttl = 5 * 60 * 1000) {
  const item = map.get(key);
  if (item && Date.now() - item.time < ttl) return item.data;
  if (item) map.delete(key);
  return null;
}

function setCached(map, key, data) {
  if (map.size > 400) {
    const first = map.keys().next().value;
    map.delete(first);
  }
  map.set(key, { time: Date.now(), data });
  return data;
}

/**
 * Solves Anubis Proof-of-Work challenge asynchronously without blocking Node's event loop.
 */
async function solveAnubis(domain, html) {
  const match = html.match(/<script id="anubis_challenge"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return false;

  let challengeData;
  try {
    challengeData = JSON.parse(match[1].trim());
  } catch {
    return false;
  }

  const { challenge, rules } = challengeData;
  if (!challenge || !rules) return false;
  const { randomData, id } = challenge;
  const difficulty = Math.min(6, Math.max(1, Number(rules.difficulty) || 2));

  const p = Math.floor(difficulty / 2);
  const u = difficulty % 2 !== 0;

  let nonce = 0;
  let hashStr = '';
  const t0 = Date.now();
  const MAX_NONCE = 2000000;
  const MAX_MS = 12000;
  const BATCH_SIZE = 4000;

  while (nonce < MAX_NONCE) {
    const batchEnd = Math.min(MAX_NONCE, nonce + BATCH_SIZE);
    let found = false;
    for (; nonce < batchEnd; nonce++) {
      const input = randomData + nonce;
      const buf = crypto.createHash('sha256').update(input).digest();
      let ok = true;
      for (let s = 0; s < p; s++) {
        if (buf[s] !== 0) { ok = false; break; }
      }
      if (ok && u && (buf[p] >> 4) !== 0) ok = false;
      if (ok) {
        hashStr = buf.toString('hex');
        found = true;
        break;
      }
    }
    if (found) break;
    if (Date.now() - t0 > MAX_MS) return false;
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!hashStr) return false;
  const elapsed = Date.now() - t0;

  const passUrl = `${domain}/.within.website/x/cmd/anubis/api/pass-challenge?id=${encodeURIComponent(id)}&response=${encodeURIComponent(hashStr)}&nonce=${encodeURIComponent(nonce)}&redir=%2F&elapsedTime=${elapsed}`;

  const passRes = await fetch(passUrl, {
    headers: {
      'User-Agent': UA,
      'Cookie': jar.toString(),
      'Referer': `${domain}/`
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(10000)
  });

  const setCookies = passRes.headers.getSetCookie ? passRes.headers.getSetCookie() : [passRes.headers.get('set-cookie')];
  jar.setFromHeader(setCookies);
  return true;
}

/**
 * Standard fetch with SSRF validation, timeout, automatic Anubis resolution and cookie retention
 */
async function rezkaFetch(url, options = {}) {
  const parsed = await assertSafePublicUrl(url, { allowHttp: true });
  const domain = parsed.origin;
  const headers = {
    'User-Agent': UA,
    'Referer': `${domain}/`,
    ...(options.headers || {})
  };
  const cookieStr = jar.toString();
  if (cookieStr) headers['Cookie'] = cookieStr;

  const signal = options.signal || AbortSignal.timeout(10000);
  let { response: res } = await safeFetchPublic(url, { ...options, headers, signal }, { allowHttp: true });
  jar.setFromHeader(res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]);

  // Check if we hit an Anubis challenge
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('text/html')) {
    const text = await res.text();
    if (text.includes('anubis_challenge') || text.includes('Проверяем, что вы не бот')) {
      const solved = await solveAnubis(domain, text);
      if (solved) {
        // Re-execute request with new session cookies
        const newHeaders = {
          ...headers,
          'Cookie': jar.toString()
        };
        ({ response: res } = await safeFetchPublic(url, { ...options, headers: newHeaders, signal: AbortSignal.timeout(10000) }, { allowHttp: true }));
        jar.setFromHeader(res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')]);
        return res;
      }
    }
    // Return mock response object with the text already consumed
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers,
      text: async () => text,
      json: async () => JSON.parse(text)
    };
  }

  return res;
}

/**
 * Decodes HDRezka stream URL string (#h obfuscation)
 */
function decodeHDRezkaUrl(encoded) {
  if (!encoded || typeof encoded !== 'string') return '';
  if (!encoded.startsWith('#h')) return encoded;

  let data = encoded.slice(2);
  const trashList = [
    '@', '#', '!', '^', '$',
    'IyMjI14hISMjIUBA',
    'QEBAQEAhIyMhXl5e',
    'JCQhIUAkJEBeIUAjJCRA',
    'JCQjISFAIyFAIyM=',
    'Xl5eIUAjIyEhIyM='
  ];

  const parts = data.split('//_//');
  const cleanParts = parts.filter(p => !trashList.includes(p));
  data = cleanParts.join('');

  data = data.replace(/-/g, '+').replace(/_/g, '/');
  while (data.length % 4 !== 0) {
    data += '=';
  }

  try {
    return Buffer.from(data, 'base64').toString('utf8');
  } catch (e) {
    return encoded;
  }
}

/**
 * Extract the CDN directory prefix from a voidboost/rezka stream URL (e.g. "/1/5/6/9/7/9/7/")
 * so we can detect HDRezka Premium stub videos whose directory differs from the actual movie streams.
 */
function extractStreamDirPrefix(urlStr) {
  const m = String(urlStr || '').match(/\/(\d+(?:\/\d+){3,})\/[^/]+$/);
  return m ? m[1] : '';
}

function isPremiumQualityLabel(rawLabel, cleanLabel) {
  if (/pjs-prem-quality|prem-icon|premium/i.test(rawLabel || '')) return true;
  if (/ultra|\b2k\b|\b4k\b|1440|2160|uhd|prem/i.test(cleanLabel || '')) return true;
  return false;
}

function isKnownStubStreamUrl(urlStr) {
  const u = String(urlStr || '');
  if (!u) return false;
  // Block entire CDN video directories of known HDRezka Premium / unavailable stub videos (all qualities 360p..1080p)
  // and known Z01 proxy stub manifests/segments
  return /\/1\/5\/3\/6\/4\/2\/4\//i.test(u) ||
         /\/1\/5\/3\/5\/0\/9\/8\//i.test(u) ||
         /\/(?:zrkms|slcw0|03c98)\.mp4(?:$|[?:])/i.test(u) ||
         /7a9556abeb8777892102786cfd31490f\.m3u8/i.test(u) ||
         /e0c545462847f422c09226551701788f\.ts/i.test(u);
}

function isKnownStubPlaylist(m3u8Text) {
  const t = String(m3u8Text || '');
  if (!t) return false;
  if (/e0c545462847f422c09226551701788f\.ts/i.test(t)) return true;
  if (
    t.includes('#EXTINF:10.425356,') &&
    t.includes('#EXTINF:9.049200,') &&
    t.includes('#EXTINF:13.552967,') &&
    t.includes('#EXTINF:7.839867,')
  ) {
    return true;
  }
  return false;
}

/**
 * Parses decoded HDRezka stream string into { "1080p": "url", "720p": "url", ... }
 * Strictly strips all HDRezka Premium qualities & promo/unavailable stub URLs.
 */
function parseStreamQualities(rawStreams) {
  const qualities = {};
  if (!rawStreams) return qualities;
  const decoded = decodeHDRezkaUrl(rawStreams);
  const parts = decoded.split(',');
  const stubUrls = new Set();

  for (const part of parts) {
    const match = part.trim().match(/^\[([^\]]+)\](.*)$/);
    if (match) {
      const rawLabel = match[1];
      const q = rawLabel.replace(/<[^>]+>/g, '').trim();
      const urls = match[2].trim().split(' or ').map(s => s.trim()).filter(Boolean);
      const chosenUrl = urls[urls.length - 1] || '';
      if (!chosenUrl) continue;

      // Skip any HDRezka Premium quality (marked with pjs-prem-quality / prem-icon.svg or 1080p Ultra / 2K / 4K)
      if (isPremiumQualityLabel(rawLabel, q)) {
        for (const u of urls) {
          const tail = extractStreamDirPrefix(u);
          if (tail) stubUrls.add(tail);
          stubUrls.add(u.split('/').pop() || '');
        }
        continue;
      }

      qualities[q] = chosenUrl;
    } else if (part.trim().startsWith('http')) {
      qualities['auto'] = part.trim();
    }
  }

  // Defense-in-depth: remove any remaining quality that points to the exact same stub directory/file as a detected premium stub
  if (stubUrls.size > 0) {
    for (const [qk, qu] of Object.entries(qualities)) {
      const dir = extractStreamDirPrefix(qu);
      const file = (qu.split('/').pop() || '').split(':')[0];
      if ((dir && stubUrls.has(dir)) || (file && stubUrls.has(file))) {
        delete qualities[qk];
      }
    }
  }

  // Also reject known HDRezka Premium / unavailable stub videos (e.g. zrkms.mp4, slcw0.mp4)
  for (const [qk, qu] of Object.entries(qualities)) {
    if (isKnownStubStreamUrl(qu)) {
      delete qualities[qk];
    }
  }

  return qualities;
}

/**
 * Parses HDRezka subtitles string
 */
function parseSubtitles(subStr) {
  const subs = [];
  if (!subStr) return subs;
  const parts = subStr.split(',');
  for (const part of parts) {
    const match = part.trim().match(/^\[([^\]]+)\](.*)$/);
    if (match) {
      subs.push({
        label: match[1].trim(),
        url: match[2].trim()
      });
    }
  }
  return subs;
}

const TMDB_MIRRORS = ['https://apitmdb.cub.red/3', 'https://api.themoviedb.org/3'];
const TMDB_KEY = '4ef0d7355d9ffb5151e987764708ce96';

async function getAlternativeTitles(query) {
  for (const base of TMDB_MIRRORS) {
    try {
      const u = `${base}/search/multi?api_key=${TMDB_KEY}&language=ru-RU&query=${encodeURIComponent(query)}&page=1`;
      const res = await fetch(u, { signal: AbortSignal.timeout(4000) });
      const json = await res.json();
      if (Array.isArray(json.results) && json.results.length > 0) {
        const top = json.results[0];
        const titles = [
          top.title || top.name,
          top.original_title || top.original_name
        ].filter(Boolean);
        return [...new Set(titles)];
      }
    } catch {}
  }
  return [];
}

function parseSearchPageHtml(html) {
  const results = [];
  const itemBlocks = html.split('<div class="b-content__inline_item"');
  for (let i = 1; i < itemBlocks.length; i++) {
    const block = itemBlocks[i];
    const idMatch = block.match(/data-id="(\d+)"/);
    const dataUrlMatch = block.match(/data-url="([^"]+)"/);
    const linkMatch = block.match(/<div class="b-content__inline_item-link">\s*<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/i);
    if (!idMatch || (!dataUrlMatch && !linkMatch)) continue;

    const id = idMatch[1];
    const url = (dataUrlMatch ? dataUrlMatch[1] : linkMatch[1]).trim();
    const title = linkMatch ? linkMatch[2].trim() : '';

    const posterMatch = block.match(/<img[^>]*src="([^"]+)"/i);
    const poster = posterMatch ? posterMatch[1] : '';

    const linkDivMatch = block.match(/<div class="b-content__inline_item-link">[\s\S]*?<div>([^<]+)<\/div>/i);
    const extra = linkDivMatch ? linkDivMatch[1].trim() : '';

    let year = null;
    const yrMatch = extra.match(/\b(19\d\d|20\d\d)\b/) || url.match(/-(\d{4})\.html/);
    if (yrMatch) year = parseInt(yrMatch[1], 10);

    const entityMatch = block.match(/<i class="entity">([^<]+)<\/i>/i);
    const entity = entityMatch ? entityMatch[1].trim().toLowerCase() : '';

    const isSeries = url.includes('/series/') || entity.includes('сериал');
    const isAnime = url.includes('/animation/') || entity.includes('аниме');
    const isCartoon = url.includes('/cartoons/') || entity.includes('мульт');
    const type = isSeries ? 'series' : (isAnime ? 'anime' : (isCartoon ? 'cartoon' : 'movie'));

    let origTitle = '';
    const parts = extra.split(',').map(s => s.trim()).filter(s => !/^\d{4}$/.test(s));
    if (parts.length > 0 && !/^\d{4}/.test(parts[0])) {
      origTitle = parts[0];
    }

    const ratingMatch = block.match(/<span class="rating">[\s\S]*?<i>([^<]+)<\/i>/i);
    const rating = ratingMatch ? ratingMatch[1].trim() : null;

    results.push({ id, title, origTitle, year, type, isSeries, rating, poster, url });
  }
  return results;
}

function parseAjaxSearchHtml(html) {
  const items = [];
  const liMatches = html.matchAll(/<li[^>]*>\s*<a\s+href="([^"]+)">([\s\S]*?)<\/a>\s*<\/li>/gi);
  for (const m of liMatches) {
    const url = m[1];
    const inner = m[2];

    const idMatch = url.match(/\/(\d+)-[^/]+\.html/);
    const id = idMatch ? idMatch[1] : null;
    if (!id) continue;

    const entyMatch = inner.match(/<span class="enty">([^<]+)<\/span>/i);
    const title = entyMatch ? entyMatch[1].trim() : '';

    const parenMatch = inner.match(/\(([^)]+)\)/);
    const parenText = parenMatch ? parenMatch[1].trim() : '';

    let year = null;
    const yrMatch = parenText.match(/\b(19\d\d|20\d\d)\b/) || url.match(/-(\d{4})\.html/);
    if (yrMatch) year = parseInt(yrMatch[1], 10);

    const isSeries = url.includes('/series/') || /сериал/i.test(parenText);
    const isAnime = url.includes('/animation/') || /аниме/i.test(parenText);
    const isCartoon = url.includes('/cartoons/') || /мультфильм/i.test(parenText);
    const type = isSeries ? 'series' : (isAnime ? 'anime' : (isCartoon ? 'cartoon' : 'movie'));

    let origTitle = '';
    if (parenText) {
      const parts = parenText.split(',').map(s => s.trim()).filter(s => !/сериал|мультфильм|аниме/i.test(s) && !/^\d{4}$/.test(s));
      if (parts.length > 0) origTitle = parts[0];
    }

    const ratingMatch = inner.match(/<span class="rating">[\s\S]*?<i>([^<]+)<\/i>/i);
    const rating = ratingMatch ? ratingMatch[1].trim() : null;

    items.push({ id, title, origTitle, year, type, isSeries, rating, poster: '', url });
  }
  return items;
}

async function searchOnce(q, domain = DEFAULT_MIRROR) {
  const items = [];
  const seenIds = new Set();

  // 1. Full search page (rich results, full catalog)
  try {
    const pageUrl = `${domain}/search/?do=search&subaction=search&q=${encodeURIComponent(q)}`;
    const pageRes = await rezkaFetch(pageUrl);
    const pageHtml = await pageRes.text();
    const pageItems = parseSearchPageHtml(pageHtml);
    for (const item of pageItems) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        setIdUrl(item.id, item.url);
        items.push(item);
      }
    }
  } catch {}

  // 2. Ajax quick search
  try {
    const ajaxUrl = `${domain}/engine/ajax/search.php?q=${encodeURIComponent(q)}`;
    const ajaxRes = await rezkaFetch(ajaxUrl, {
      headers: { 'X-Requested-With': 'XMLHttpRequest' }
    });
    const ajaxHtml = await ajaxRes.text();
    const ajaxItems = parseAjaxSearchHtml(ajaxHtml);
    for (const item of ajaxItems) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        setIdUrl(item.id, item.url);
        items.push(item);
      }
    }
  } catch {}

  return items;
}

function cleanTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreMatch(item, movie) {
  let score = 0;
  const targetTitleRu = cleanTitle(movie.title || movie.name);
  const targetTitleEn = cleanTitle(movie.original_title);
  const itemTitleRu = cleanTitle(item.title);
  const itemTitleEn = cleanTitle(item.origTitle);

  const targetYear = parseInt(movie.year || (movie.release_date || '').slice(0, 4), 10);
  const isTargetSeries = !!(movie.serial === 1 || movie.type === 'tv' || movie.number_of_seasons > 0);

  // 1. Series vs Movie type match (high weight)
  if (isTargetSeries === !!item.isSeries) {
    score += 50;
  } else {
    score -= 40;
  }

  // 2. Year match (CRITICAL for distinguishing remakes and different films with identical titles)
  if (targetYear && item.year) {
    const diff = Math.abs(item.year - targetYear);
    if (diff === 0) {
      score += 150; // Exact year match
    } else if (diff === 1) {
      score += 60;  // 1 year difference (festival premiere vs release date)
    } else if (diff === 2) {
      score += 15;
    } else {
      score -= 90;  // Completely different year
    }
  } else if (targetYear && !item.year) {
    score -= 10;
  }

  // 3. Title match
  const exactRu = targetTitleRu && itemTitleRu === targetTitleRu;
  const exactEn = targetTitleEn && itemTitleEn === targetTitleEn;

  if (exactRu || exactEn) {
    score += 100;
  } else if ((targetTitleRu && itemTitleRu.startsWith(targetTitleRu)) || (targetTitleEn && itemTitleEn.startsWith(targetTitleEn))) {
    score += 40;
  } else if ((targetTitleRu && itemTitleRu.includes(targetTitleRu)) || (targetTitleEn && itemTitleEn.includes(targetTitleEn))) {
    score += 20;
  }

  return score;
}

function findBestMatch(items, movie) {
  if (!Array.isArray(items) || !items.length) return null;
  if (!movie) return items[0];

  const { verifyTitleMatch } = require('./verify');
  const scored = items
    .map(item => ({
      item,
      score: scoreMatch(item, movie),
      verified: verifyTitleMatch({
        title: item.title || '',
        origTitle: item.origTitle || '',
        year: item.year || '',
        isSeries: Boolean(item.isSeries)
      }, movie)
    }))
    .filter(x => x.verified.ok && x.score >= 20);
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score);
  return scored[0].item;
}

/**
 * Search movies & series on HDRezka (hybrid full search + ajax + year targeting + TMDB language fallback)
 */
async function search(query, domain = DEFAULT_MIRROR, targetYear = null) {
  const q = String(query || '').trim();
  if (!q) return [];

  const parsedYear = targetYear ? parseInt(targetYear, 10) : null;
  const cacheKey = `${domain}:search:${q.toLowerCase()}:${parsedYear || 'any'}`;
  const cached = getCached(searchCache, cacheKey);
  if (cached) return cached;

  let items = await searchOnce(q, domain);

  // If a specific year is requested, check if we found any match with that year (or +-1 year)
  const hasYearMatch = parsedYear && items.some(it => it.year && Math.abs(it.year - parsedYear) <= 1);

  // If no year match, search directly with the year appended: e.g. "Нюрнберг 2023", "Дюна 1984"
  if (parsedYear && !hasYearMatch) {
    const yearItems = await searchOnce(`${q} ${parsedYear}`, domain);
    for (const it of yearItems) {
      if (!items.some(x => x.id === it.id)) {
        items.push(it);
      }
    }
  }

  // Fallback: TMDB alternative titles (Russian <-> English)
  const stillNeedsFallback = !items.length || (parsedYear && !items.some(it => it.year && Math.abs(it.year - parsedYear) <= 1));
  if (stillNeedsFallback) {
    const altTitles = await getAlternativeTitles(q);
    for (const alt of altTitles) {
      if (alt.toLowerCase() === q.toLowerCase()) continue;
      const altItems = await searchOnce(alt, domain);
      for (const it of altItems) {
        if (!items.some(x => x.id === it.id)) {
          items.push(it);
        }
      }
      if (parsedYear && !items.some(it => it.year && Math.abs(it.year - parsedYear) <= 1)) {
        const altYearItems = await searchOnce(`${alt} ${parsedYear}`, domain);
        for (const it of altYearItems) {
          if (!items.some(x => x.id === it.id)) {
            items.push(it);
          }
        }
      }
      if (items.some(it => parsedYear && it.year && Math.abs(it.year - parsedYear) <= 1)) break;
    }
  }

  setCached(searchCache, cacheKey, items);
  return items;
}

/**
 * Get full details for a movie or TV series on HDRezka
 */
async function getDetails(idOrUrl, domain = DEFAULT_MIRROR) {
  let targetUrl = idOrUrl;
  if (!/^https?:\/\//i.test(targetUrl)) {
    if (idToUrlMap.has(String(idOrUrl))) {
      targetUrl = idToUrlMap.get(String(idOrUrl));
    } else {
      targetUrl = `${domain}/films/fiction/${encodeURIComponent(String(idOrUrl))}.html`; // fallback format
    }
  } else {
    // Validate external URL against SSRF and restrict to HDRezka domains
    await assertSafePublicUrl(targetUrl, { allowHttp: true, allowedHosts: REZKA_ALLOWED_HOSTS });
  }

  const cacheKey = `details:${targetUrl}`;
  const cached = getCached(detailsCache, cacheKey);
  if (cached) return cached;

  const res = await rezkaFetch(targetUrl);
  const html = await res.text();

  // Extract ID
  const idMatch = targetUrl.match(/\/(\d+)-/) || html.match(/sof\.tv\.initCDN(?:Movies|Series)Events\((\d+)/);
  const id = idMatch ? idMatch[1] : null;
  if (!id) throw new Error('Не удалось определить ID медиа на HDRezka');

  setIdUrl(id, targetUrl);
  markVisitedPage(targetUrl);

  // Title & Poster
  const titleMatch = html.match(/<h1[^>]*itemprop="name"[^>]*>([^<]+)<\/h1>/i) || html.match(/<title>([^<]+)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/смотреть онлайн.*/i, '').trim() : '';

  const origTitleMatch = html.match(/<div class="b-post__origtitle"[^>]*>([^<]+)<\/div>/i);
  const origTitle = origTitleMatch ? origTitleMatch[1].trim() : '';

  const posterMatch = html.match(/<div class="b-sidecover"[^>]*>\s*<a[^>]*href="([^"]+)"/i) || html.match(/itemprop="image"\s+src="([^"]+)"/i);
  const poster = posterMatch ? posterMatch[1] : '';

  // Check if it's a series or movie
  const isSeries = Boolean(html.match(/sof\.tv\.initCDNSeriesEvents\(/i) || html.match(/id="simple-episodes-tabs"/i));

  // Extract Translators / Voice Studios
  const translatorsMap = new Map();
  const ulMatch = html.match(/<ul[^>]*id="translators-list"[^>]*>([\s\S]*?)<\/ul>/i);
  const searchBlock = ulMatch ? ulMatch[1] : html;

  const tagRegex = /<(?:li|a)\b([^>]*\bdata-translator_id=["']?(\d+)["']?[^>]*)>([\s\S]*?)<\/(?:li|a)>/gi;
  let trm;
  while ((trm = tagRegex.exec(searchBlock)) !== null) {
    const attrStr = trm[1];
    const trId = trm[2];
    const innerHtml = trm[3];

    const titleAttrMatch = attrStr.match(/\btitle=["']([^"']+)["']/i);
    let name = titleAttrMatch ? titleAttrMatch[1].trim() : '';
    if (!name) {
      name = innerHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    }

    const isActive = /\bclass=["'][^"']*\bactive\b[^"']*["']/i.test(attrStr) || /\bclass=["'][^"']*\bactive\b[^"']*["']/i.test(trm[0]);
    const isPremium = /\bb-prem_translator\b|\bprem_translator\b|data-premium=["']?1["']?/i.test(attrStr) ||
                      /\bb-prem_translator\b|\bprem_translator\b|prem-icon|pjs-prem/i.test(trm[0]) ||
                      /prem-icon|pjs-prem/i.test(innerHtml);

    if (!translatorsMap.has(trId)) {
      translatorsMap.set(trId, {
        id: trId,
        name,
        isDefault: isActive,
        isPremium
      });
    } else {
      const existing = translatorsMap.get(trId);
      if (isActive) existing.isDefault = true;
      if (isPremium) existing.isPremium = true;
      if (!existing.name && name) existing.name = name;
    }
  }

  let translators = Array.from(translatorsMap.values());

  // If no multiple translators list, check default single translator from init
  if (!translators.length) {
    const singleMatch = html.match(/sof\.tv\.initCDN(?:Movies|Series)Events\(\d+,\s*(\d+)/);
    if (singleMatch) {
      translators.push({
        id: singleMatch[1],
        name: 'Оригинал / Дубляж',
        isDefault: true,
        isPremium: false
      });
    }
  }

  // Filter out HDRezka premium stub translators (which play a 1-minute "Buy Premium" stub video instead of actual content)
  // Never fall back to premium translators: let the player auto-switch to the next free balancer instead.
  translators = translators.filter(t => !t.isPremium);

  // If the page embeds an inline CDN stream string (initCDNMoviesEvents/initCDNSeriesEvents) and it decodes ONLY to a known stub (e.g. slcw0.mp4 / zrkms.mp4) with no other translators, treat the movie as absent on HDRezka
  const inlineStreamsMatch = html.match(/["']streams["']\s*:\s*["']([^"']+)["']/);
  if (inlineStreamsMatch && inlineStreamsMatch[1] && translators.length <= 1) {
    const rawDecoded = decodeHDRezkaUrl(inlineStreamsMatch[1]);
    if (rawDecoded && isKnownStubStreamUrl(rawDecoded)) {
      const cleaned = parseStreamQualities(inlineStreamsMatch[1]);
      if (Object.keys(cleaned).length === 0) {
        translators = [];
      }
    }
  }

  // Ensure at least one is active/default among the valid translators
  if (translators.length > 0 && !translators.some(t => t.isDefault)) {
    translators[0].isDefault = true;
  }

  // Default translator
  const defaultTranslator = translators.find(t => t.isDefault) || translators[0] || { id: '0', name: 'Стандартная' };

  let seasons = [];
  let episodes = [];

  if (isSeries) {
    const epData = await getEpisodes(id, defaultTranslator.id, targetUrl, domain);
    seasons = epData.seasons || [];
    episodes = epData.episodes || [];
  }

  const details = {
    id,
    title,
    origTitle,
    poster,
    isSeries,
    url: targetUrl,
    translators,
    defaultTranslatorId: defaultTranslator.id,
    seasons,
    episodes
  };

  setCached(detailsCache, cacheKey, details);
  return details;
}

/**
 * Get seasons and episodes list for TV series for a given translator
 */
async function getEpisodes(id, translatorId, refererUrl = `${DEFAULT_MIRROR}/`, domain = DEFAULT_MIRROR) {
  const cacheKey = `episodes:${id}:${translatorId}`;
  const cached = getCached(episodesCache, cacheKey);
  if (cached) return cached;

  const url = `${domain}/ajax/get_cdn_series/?t=${Date.now()}`;
  const res = await rezkaFetch(url, {
    method: 'POST',
    headers: {
      'Referer': refererUrl,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
    },
    body: `id=${encodeURIComponent(id)}&translator_id=${encodeURIComponent(translatorId)}&action=get_episodes`
  });

  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    return { seasons: [], episodes: [] };
  }

  const seasonsList = [...(data.seasons || '').matchAll(/data-tab_id="(\d+)"[^>]*>([^<]+)/g)].map(m => ({
    id: m[1],
    name: m[2].trim()
  }));

  const episodesList = [...(data.episodes || '').matchAll(/data-season_id="(\d+)"\s+data-episode_id="(\d+)"[^>]*>([^<]+)/g)].map(m => ({
    season: m[1],
    episode: m[2],
    name: m[3].trim()
  }));

  const result = { seasons: seasonsList, episodes: episodesList };
  setCached(episodesCache, cacheKey, result);
  return result;
}

/**
 * Resolves direct playable stream links for a movie or specific episode of TV series
 */
async function getStream({ id, translatorId, season = null, episode = null, isMovie = false, refererUrl = null, domain = DEFAULT_MIRROR }) {
  if (!id) throw new Error('Missing ID for stream resolution');
  let tId = translatorId && translatorId !== '0' ? String(translatorId) : '';
  let ref = refererUrl || idToUrlMap.get(String(id));

  if (!ref || !ref.includes('://') || !tId) {
    try {
      const d = await getDetails(ref || id, domain);
      if (d && d.url) ref = d.url;
      if (!tId && d && d.defaultTranslatorId) {
        tId = String(d.defaultTranslatorId);
      }
    } catch {
      if (!ref) ref = `${domain}/films/fiction/${id}.html`;
    }
  }
  if (!tId) tId = '0';

  // Validate user-supplied refererUrl against SSRF
  if (ref && /^https?:\/\//i.test(ref)) {
    await assertSafePublicUrl(ref, { allowHttp: true, allowedHosts: REZKA_ALLOWED_HOSTS });
  }

  // Ensure page has been visited in current session so HDRezka sets proper session cookies
  if (ref && /^https?:\/\//i.test(ref) && !visitedPages.has(ref)) {
    try {
      await rezkaFetch(ref);
      markVisitedPage(ref);
    } catch {}
  }

  let body = '';
  if (isMovie || (!season && !episode)) {
    body = `id=${encodeURIComponent(id)}&translator_id=${encodeURIComponent(tId)}&action=get_movie`;
  } else {
    body = `id=${encodeURIComponent(id)}&translator_id=${encodeURIComponent(tId)}&season=${encodeURIComponent(season || 1)}&episode=${encodeURIComponent(episode || 1)}&action=get_stream`;
  }

  const url = `${domain}/ajax/get_cdn_series/?t=${Date.now()}`;
  let res = await rezkaFetch(url, {
    method: 'POST',
    headers: {
      'Referer': ref,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
    },
    body
  });

  let json = await res.json().catch(() => ({}));
  if (!json.success && json.message && json.message.includes('сессии')) {
    // If session expired, refresh target page and retry once
    try {
      await rezkaFetch(ref);
      markVisitedPage(ref);
      res = await rezkaFetch(url, {
        method: 'POST',
        headers: {
          'Referer': ref,
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
        },
        body
      });
      json = await res.json().catch(() => ({}));
    } catch {}
  }

  if (!json.success) {
    throw new Error(json.message || 'Не удалось получить видеопоток от HDRezka');
  }

  const rawUrl = json.url || '';
  const qualities = parseStreamQualities(rawUrl);
  const subtitles = parseSubtitles(json.subtitle || '');

  // Strictly omit any premium / ultra / 2K / 4K keys as defense-in-depth
  for (const qk of Object.keys(qualities)) {
    if (isPremiumQualityLabel('', qk)) {
      delete qualities[qk];
    }
  }

  // Recommended URL: prefer 1080p -> 720p -> 480p -> 360p
  const order = ['1080p', '720p', '480p', '360p', 'auto'];
  let primaryUrl = '';
  let primaryQuality = 'HD';
  for (const q of order) {
    if (qualities[q]) {
      primaryUrl = qualities[q];
      primaryQuality = q;
      break;
    }
  }
  if (!primaryUrl) {
    primaryUrl = Object.values(qualities)[0] || '';
    primaryQuality = Object.keys(qualities)[0] || 'HD';
  }

  if (!primaryUrl || isKnownStubStreamUrl(primaryUrl)) {
    throw new Error('Этого фильма нет на HDRezka (видео-заглушка). Переключаем на другой источник.');
  }

  return {
    success: true,
    primaryUrl,
    primaryQuality,
    qualities,
    subtitles,
    qualityLabel: json.quality || primaryQuality,
    headers: {
      'Referer': `${domain}/`,
      'User-Agent': UA
    }
  };
}

module.exports = {
  search,
  findBestMatch,
  getDetails,
  getEpisodes,
  getStream,
  isKnownStubStreamUrl,
  isKnownStubPlaylist,
  decodeHDRezkaUrl,
  parseStreamQualities,
  DEFAULT_MIRROR,
  rezkaFetch
};
