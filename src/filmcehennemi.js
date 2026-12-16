const { safeFetchPublic } = require('./netsec');
const kinogo = require('./kinogo');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
};

// Verified working mirror(s) without Cloudflare JS challenge on both local and Oracle Cloud VPS
const FC_MIRRORS = [
  'https://www.hdfilmcehennemi.land'
];

const fcCache = new Map();
const SEARCH_CACHE_TTL = 15 * 60 * 1000;
const STREAM_CACHE_TTL = 10 * 60 * 1000;

function getCached(key, ttl) {
  const entry = fcCache.get(key);
  if (entry && Date.now() - entry.time < ttl) return entry.data;
  return null;
}

function setCached(key, data) {
  if (fcCache.size > 400) {
    const oldest = fcCache.keys().next().value;
    fcCache.delete(oldest);
  }
  fcCache.set(key, { time: Date.now(), data });
  return data;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function normTr(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function xorDecode(b64Data, b64Key) {
  const dataBuf = Buffer.from(String(b64Data || '').replace(/\\\//g, '/'), 'base64');
  const keyBuf = Buffer.from(String(b64Key || '').replace(/\\\//g, '/'), 'base64');
  if (!dataBuf.length || !keyBuf.length) return [];
  let out = '';
  for (let i = 0; i < dataBuf.length; i++) {
    out += String.fromCharCode(dataBuf[i] ^ keyBuf[i % keyBuf.length]);
  }
  return out.split('|');
}

function fnv1aHex(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(16);
}

/**
 * Generates a fresh X-Sp proof header matching SetPlay / FastPlay SPG_A logic.
 */
function makeXSp(sp, spT, elapsedSec = 0) {
  if (!sp || !spT) return '';
  const n = Math.floor(Number(spT) + Math.max(0, Number(elapsedSec) || 0));
  const r = Math.floor(2176782336 * Math.random()).toString(36);
  return `${n}.${r}.${fnv1aHex(`${sp}|${n}|${r}`)}`;
}

/**
 * Computes a fresh X-Sp header from our internal X-Oulo-Sp descriptor (`sp|spT|fetchedAtSec|origin`)
 * ONLY when targetUrl shares the same origin as the manifest host (never sent to CDN segments).
 */
function buildXSpHeader(xOuloSp, targetUrl) {
  if (!xOuloSp || !targetUrl) return '';
  const parts = String(xOuloSp).split('|');
  if (parts.length < 4) return '';
  const [sp, spTStr, fetchedAtStr, expectedOrigin] = parts;
  const spT = parseInt(spTStr, 10);
  const fetchedAt = parseInt(fetchedAtStr, 10);
  if (!sp || !Number.isFinite(spT)) return '';
  try {
    const tgtOrigin = new URL(targetUrl).origin;
    if (expectedOrigin && tgtOrigin !== expectedOrigin) return '';
  } catch {
    return '';
  }
  const elapsed = Number.isFinite(fetchedAt) ? Math.max(0, Math.floor(Date.now() / 1000) - fetchedAt) : 0;
  return makeXSp(sp, spT, elapsed);
}

async function fetchText(url, extraHeaders = {}, opts = {}) {
  const { response, finalUrl } = await safeFetchPublic(url, {
    method: opts.method || 'GET',
    headers: { ...BASE_HEADERS, ...extraHeaders },
    body: opts.body,
    signal: AbortSignal.timeout(opts.timeout || 10000)
  }, { allowHttp: true, maxRedirects: 5 });
  const text = await response.text();
  return { status: response.status, ok: response.ok, text, finalUrl, contentType: response.headers.get('content-type') || '' };
}

/**
 * Searches HDFilmCehennemi by IMDb ID or title query.
 */
async function searchFilmcehennemi(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const cacheKey = `search:${q.toLowerCase()}`;
  const cached = getCached(cacheKey, SEARCH_CACHE_TTL);
  if (cached) return cached;

  for (const base of FC_MIRRORS) {
    try {
      const { ok, text } = await fetchText(`${base}/?s=${encodeURIComponent(q)}`, { Referer: `${base}/` }, { timeout: 9000 });
      if (!ok || !text || text.includes('cf-browser-verification') || text.includes('Just a moment')) continue;

      const bodyIdx = text.indexOf('<body');
      const body = bodyIdx !== -1 ? text.slice(bodyIdx) : text;
      const items = [];
      const seen = new Set();

      const blockRe = /<div class="result-item">([\s\S]*?)<\/article>\s*<\/div>/gi;
      let m;
      while ((m = blockRe.exec(body)) !== null) {
        const block = m[1];
        const hrefMatch = block.match(/<div class="title"[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
          || block.match(/<a[^>]+href="(https?:\/\/[^"]+\/(?:film|dizi)\/[^"]+)"/i);
        if (!hrefMatch) continue;
        const url = hrefMatch[1].trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);

        const rawTitle = hrefMatch[2]
          ? decodeHtmlEntities(hrefMatch[2].replace(/<[^>]+>/g, '').trim())
          : decodeHtmlEntities((block.match(/alt="([^"]+)"/i) || [])[1] || '');
        const isSeries = /\/dizi\//i.test(url) || /class="tvshows"/i.test(block);
        const yearMatch = block.match(/<span class="year"[^>]*>\s*(\d{4})\s*<\/span>/i)
          || url.match(/-((?:19|20)\d{2})(?:-izle|\/|$)/i);
        const year = yearMatch ? parseInt(yearMatch[1], 10) : 0;

        items.push({ url, title: rawTitle, isSeries, year, base });
      }
      return setCached(cacheKey, items);
    } catch {}
  }
  return [];
}

function scoreCandidate(cand, movie) {
  const wantSeries = !!(movie?.serial === 1 || movie?.type === 'tv' || movie?.name);
  let score = 0;
  if (cand.isSeries === wantSeries) score += 45;
  else score -= 35;

  const targetYear = parseInt(String(movie?.year || movie?.release_date || movie?.first_air_date || '').slice(0, 4), 10) || 0;
  if (targetYear && cand.year) {
    const diff = Math.abs(targetYear - cand.year);
    if (diff === 0) score += 30;
    else if (diff === 1) score += 15;
    else score -= Math.min(25, diff * 4);
  }

  const candNorm = normTr(cand.title);
  const titles = [movie?.original_title, movie?.original_name, movie?.title, movie?.name]
    .filter(Boolean)
    .map(normTr)
    .filter(Boolean);

  for (const t of titles) {
    if (candNorm === t) {
      score += 60;
      break;
    }
    if (candNorm.includes(t) || t.includes(candNorm)) {
      score += 32;
      break;
    }
    const tWords = t.split(' ').filter(w => w.length >= 2);
    const cWords = new Set(candNorm.split(' ').filter(w => w.length >= 2));
    if (tWords.length > 0) {
      const hits = tWords.filter(w => cWords.has(w)).length;
      score += Math.round((hits / tWords.length) * 28);
    }
  }
  return score;
}

/**
 * Finds the best matching HDFilmCehennemi page for a TMDB movie/series object.
 */
async function findFilmcehennemiItem(movie) {
  if (!movie) return null;
  const { verifyTitleMatch } = require('./verify');
  const imdbId = String(movie.imdb_id || '').trim();
  const wantSeries = !!(movie.serial === 1 || movie.type === 'tv' || movie.media_type === 'tv');

  // 1. Direct exact IMDb ID search — strictly verify media type (never return a movie for a series or vice versa!)
  if (/^tt\d{6,}$/i.test(imdbId)) {
    const imdbResults = await searchFilmcehennemi(imdbId);
    if (imdbResults.length > 0) {
      const exactType = imdbResults.find(r => r.isSeries === wantSeries);
      if (exactType) return exactType;
    }
  }

  // 2. Fallback: original title (usually English, matches Turkish site slugs/alt titles well), then localized title
  const queries = [];
  const orig = String(movie.original_title || movie.original_name || '').trim();
  const loc = String(movie.title || movie.name || '').trim();
  if (orig) queries.push(orig);
  if (loc && normTr(loc) !== normTr(orig)) queries.push(loc);

  const allCandidates = [];
  const seen = new Set();
  for (const q of queries) {
    const found = await searchFilmcehennemi(q);
    for (const item of found) {
      if (!seen.has(item.url)) {
        seen.add(item.url);
        allCandidates.push(item);
      }
    }
    // Only stop early if we already found a strictly verified match
    if (allCandidates.some(c => verifyTitleMatch(c, movie).ok)) break;
  }

  if (allCandidates.length === 0) return null;
  const verified = allCandidates
    .map(c => ({ item: c, check: verifyTitleMatch(c, movie), legacy: scoreCandidate(c, movie) }))
    .filter(x => x.check.ok);
  if (verified.length === 0) return null;
  verified.sort((a, b) => (b.check.score + b.legacy) - (a.check.score + a.legacy));
  return verified[0].item;
}

/**
 * Parses seasons and episodes from a /dizi/... series page HTML.
 */
function parseSeriesSeasons(html) {
  const seasons = [];
  const seBlockRe = /<div class="se-c">([\s\S]*?)<\/ul>\s*<\/div>\s*<\/div>/gi;
  let sm;
  while ((sm = seBlockRe.exec(html)) !== null) {
    const block = sm[1];
    const sNumMatch = block.match(/<span class="se-t[^"]*"[^>]*>\s*(\d+)\s*<\/span>/i)
      || block.match(/Sezon\s+(\d+)/i);
    const seasonNum = sNumMatch ? parseInt(sNumMatch[1], 10) : (seasons.length + 1);

    const episodes = [];
    const liRe = /<li>([\s\S]*?)<\/li>/gi;
    let lm;
    while ((lm = liRe.exec(block)) !== null) {
      const li = lm[1];
      const epLink = li.match(/<h2 class="episodiotitle"[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i)
        || li.match(/<a[^>]+href="(https?:\/\/[^"]+\/bolum\/[^"]+)"/i);
      if (!epLink) continue;
      const epUrl = epLink[1].trim();
      const numMatch = li.match(/<div class="numerando"[^>]*>\s*(\d+)\s*-\s*(\d+)\s*<\/div>/i);
      const epNum = numMatch ? parseInt(numMatch[2], 10) : (episodes.length + 1);
      const rawName = epLink[2]
        ? decodeHtmlEntities(epLink[2].replace(/<span[\s\S]*?<\/span>/gi, '').replace(/<[^>]+>/g, '').trim())
        : `Серия ${epNum}`;
      episodes.push({
        season: seasonNum,
        episode: epNum,
        title: rawName || `Серия ${epNum}`,
        url: epUrl
      });
    }

    if (episodes.length > 0) {
      episodes.sort((a, b) => a.episode - b.episode);
      seasons.push({ season: seasonNum, episodes });
    }
  }

  seasons.sort((a, b) => a.season - b.season);
  return seasons;
}

/**
 * Parses #EXT-X-MEDIA:TYPE=AUDIO tracks from an HLS master playlist.
 */
function parseAudioTracksFromMaster(m3u8Text) {
  const tracks = [];
  let idx = 0;
  for (const rawLine of String(m3u8Text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(line)) continue;
    const nameMatch = line.match(/NAME="([^"]+)"/i);
    const langMatch = line.match(/LANGUAGE="([^"]+)"/i);
    const isDef = /DEFAULT=YES/i.test(line);
    const rawName = nameMatch ? nameMatch[1].trim() : `Audio ${idx + 1}`;
    const lang = langMatch ? langMatch[1].trim().toLowerCase() : '';
    let label = rawName;
    if (/t[uü]rk[cç]e/i.test(rawName) || lang === 'tur' || lang === 'tr') {
      label = /dublaj/i.test(rawName) ? rawName : 'Türkçe (Дубляж)';
    } else if (/ingilizce|english|orijinal/i.test(rawName) || lang === 'eng' || lang === 'en') {
      label = 'Original (EN)';
    }
    tracks.push({ index: idx, rawName, name: label, lang, isDefault: isDef });
    idx++;
  }
  // Put Turkish dub first if present (default track first), while preserving true manifest `index` for X-Oulo-Audio
  tracks.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0));
  return tracks;
}

function parseVttTracksFromConfig(html) {
  const subs = [];
  const match = html.match(/tracks\s*:\s*(\[[\s\S]*?\])\s*,/);
  if (!match) return subs;
  try {
    const parsed = JSON.parse(match[1]);
    if (Array.isArray(parsed)) {
      for (const t of parsed) {
        if (!t || !t.file) continue;
        if (String(t.kind || '').toLowerCase() === 'thumbnails') continue;
        const label = String(t.label || 'Altyazı').trim();
        const url = String(t.file).replace(/\\\//g, '/');
        const isForced = /zorunlu|forced/i.test(label) || /forced/i.test(url);
        const isTr = /t[uü]rk[cç]e|\btur\b|\btr\b/i.test(label) || /\/tur(?:\.|-)/i.test(url);
        const isEn = /ingilizce|english|\beng\b/i.test(label) || /\/eng(?:\.|-)/i.test(url);
        subs.push({
          label,
          lang: isTr ? (isForced ? 'tr-forced' : 'tr') : (isEn ? 'en' : 'und'),
          forced: isForced,
          url
        });
      }
    }
  } catch {}
  // Sort full Turkish subtitle first, then English, then forced
  subs.sort((a, b) => {
    const rank = (s) => (s.lang === 'tr' ? 3 : s.lang === 'en' ? 2 : s.lang === 'tr-forced' ? 1 : 0);
    return rank(b) - rank(a);
  });
  return subs;
}

/**
 * Converts SRT subtitle text into clean WebVTT (or normalizes existing WebVTT).
 */
function srtToVtt(rawText) {
  let txt = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!txt) return 'WEBVTT\n\n';
  if (/^WEBVTT\b/i.test(txt)) return txt + '\n';

  // Convert SRT timestamp commas (00:01:21,240 --> 00:01:24,120) to WebVTT dots and drop bare sequence indices
  const blocks = txt.split(/\n{2,}/);
  const out = ['WEBVTT', ''];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd());
    if (!lines.length) continue;
    let startIdx = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines.length > 1 && lines[1].includes('-->')) {
      startIdx = 1;
    }
    const timeLine = lines[startIdx];
    if (!timeLine || !timeLine.includes('-->')) continue;
    const vttTime = timeLine.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    const cueLines = lines.slice(startIdx + 1).filter(l => l !== undefined);
    if (!cueLines.length) continue;
    out.push(vttTime, ...cueLines, '');
  }
  return out.join('\n');
}

/**
 * Universal Turkish subtitles fallback via OpenSubtitles v3 (works for any IMDb movie or TV episode).
 */
async function fetchTurkishOpenSubtitles(imdbId, season = 0, episode = 0) {
  const cleanImdb = String(imdbId || '').trim();
  if (!/^tt\d{6,}$/i.test(cleanImdb)) return [];
  const s = parseInt(season, 10) || 0;
  const e = parseInt(episode, 10) || 0;
  const cacheKey = `osv3_tr:${cleanImdb}:${s}:${e}`;
  const cached = getCached(cacheKey, 6 * 60 * 60 * 1000);
  if (cached) return cached;

  try {
    const apiPath = (s > 0 && e > 0)
      ? `series/${encodeURIComponent(cleanImdb)}:${s}:${e}.json`
      : `movie/${encodeURIComponent(cleanImdb)}.json`;
    const res = await fetchText(`https://opensubtitles-v3.strem.io/subtitles/${apiPath}`, { Accept: 'application/json' }, { timeout: 3500 });
    if (!res.ok || !res.text) return setCached(cacheKey, []);
    const json = JSON.parse(res.text);
    const list = Array.isArray(json?.subtitles) ? json.subtitles : [];
    const turSubs = list.filter(x => x && x.url && /^tur|tr$/i.test(String(x.lang || '')));
    if (turSubs.length === 0) return setCached(cacheKey, []);

    const scoreSub = (sub) => {
      const name = `${sub.subtitleFileName || ''} ${sub.movieReleaseName || ''} ${sub.releaseFormat || ''}`.toLowerCase();
      let sc = 0;
      if (/bluray|bdrip|brrip|web-?dl|webrip|1080p|2160p|720p/i.test(name)) sc += 30;
      if (/hdtv|dvdrip|netflix|amzn|dsnp/i.test(name)) sc += 15;
      if (/\b(?:cam|hdcam|ts|telesync|tc|workprint)\b/i.test(name)) sc -= 40;
      if (Number(sub.fpsMilli) === 23976 || Number(sub.fpsMilli) === 24000) sc += 8;
      return sc;
    };
    turSubs.sort((a, b) => scoreSub(b) - scoreSub(a));

    const picked = turSubs.slice(0, 2).map((sub, idx) => ({
      label: idx === 0 ? 'Türkçe (OpenSubtitles)' : `Türkçe (OpenSubtitles #${idx + 1})`,
      lang: 'tr',
      forced: false,
      url: sub.url
    }));
    return setCached(cacheKey, picked);
  } catch {
    return [];
  }
}

async function extractFromPlayerHtml(playerHtml, playerUrl) {
  const spgMatch = playerHtml.match(/window\.SPG_A\s*=\s*(\{[^;]+\});/);
  let spg = {};
  if (spgMatch) {
    try { spg = JSON.parse(spgMatch[1]); } catch {}
  }

  const streamMatch = playerHtml.match(/window\.(?:FSP|STP)\s*=\s*\{[\s\S]*?stream\s*:\s*"([^"]+)"/);
  if (!streamMatch || !streamMatch[1]) return null;

  const masterUrl = new URL(streamMatch[1].replace(/\\\//g, '/'), playerUrl).toString();
  const origin = new URL(playerUrl).origin;
  const fetchedAtSec = Math.floor(Date.now() / 1000);
  const xOuloSp = (spg.sp && spg.spT) ? `${spg.sp}|${spg.spT}|${fetchedAtSec}|${origin}` : '';

  const reqHeaders = {
    Accept: '*/*',
    Referer: playerUrl,
    Origin: origin
  };
  if (spg.sp && spg.spT) {
    reqHeaders['X-Sp'] = makeXSp(spg.sp, spg.spT, 0);
  }

  const masterRes = await fetchText(masterUrl, reqHeaders, { timeout: 9000 });
  if (!masterRes.ok || !masterRes.text || !masterRes.text.trim().startsWith('#EXTM3U')) {
    return null;
  }

  const audioTracks = parseAudioTracksFromMaster(masterRes.text);
  const detectedQualities = kinogo.extractQualitiesFromMasterM3u8
    ? kinogo.extractQualitiesFromMasterM3u8(masterRes.text)
    : [];
  const subtitles = parseVttTracksFromConfig(playerHtml);

  const proxyHeaders = {
    Referer: playerUrl,
    Origin: origin
  };
  if (xOuloSp) proxyHeaders['X-Oulo-Sp'] = xOuloSp;

  return {
    masterUrl,
    headers: proxyHeaders,
    audioTracks: audioTracks.length > 0 ? audioTracks : [{ index: 0, name: 'Türkçe / Original', lang: 'tur', isDefault: true }],
    qualities: detectedQualities.length > 0 ? detectedQualities : ['1080p'],
    subtitles
  };
}

/**
 * Resolves a movie or episode page on HDFilmCehennemi into a playable HLS master manifest + audio tracks + subtitles.
 */
async function resolvePageStream(pageUrl) {
  if (!pageUrl) return null;
  const cacheKey = `stream:${pageUrl}`;
  const cached = getCached(cacheKey, STREAM_CACHE_TTL);
  if (cached) return cached;

  const pageOrigin = new URL(pageUrl).origin;
  const pageRes = await fetchText(pageUrl, { Referer: `${pageOrigin}/` }, { timeout: 10000 });
  if (!pageRes.ok || !pageRes.text) {
    throw new Error(`FilmCehennemi вернул HTTP ${pageRes.status}`);
  }
  const html = pageRes.text;

  if (/Telif Hakk[ıi]ndan Dolay[ıi] Kald[ıi]r[ıi]ld[ıi]/i.test(html)) {
    throw new Error('Контент удалён на FilmCehennemi по требованию правообладателя');
  }

  const ajaxUrl = (html.match(/videoAjax\s*=\s*\{[^}]*ajaxurl\s*:\s*['"]([^'"]+)['"]/i) || [])[1]
    || `${pageOrigin}/wp-admin/admin-ajax.php`;
  const nonce = (html.match(/videoAjax\s*=\s*\{[^}]*nonce\s*:\s*['"]([^'"]+)['"]/i) || [])[1] || '';

  const opts = [];
  const optRe = /<a[^>]+class="[^"]*\boptions\b[^"]*"[^>]*>/gi;
  let om;
  while ((om = optRe.exec(html)) !== null) {
    const tag = om[0];
    const postId = (tag.match(/data-post-id="([^"]+)"/i) || [])[1] || '';
    const playerName = (tag.match(/data-player-name="([^"]+)"/i) || [])[1] || '';
    const partKey = (tag.match(/data-part-key="([^"]*)"/i) || [])[1] || '';
    if (postId) opts.push({ postId, playerName, partKey });
  }
  if (opts.length === 0) {
    const fimMatch = html.match(/id="fimcnt"[^>]*data-post-id="([^"]+)"/i);
    if (fimMatch) opts.push({ postId: fimMatch[1], playerName: 'SetPlay', partKey: '' });
  }

  if (opts.length === 0 || !nonce) {
    throw new Error('Плеер не найден на странице FilmCehennemi');
  }

  let lastErr = null;
  for (const opt of opts) {
    try {
      const formBody = new URLSearchParams({
        action: 'get_video_url',
        nonce,
        post_id: opt.postId,
        player_name: opt.playerName || 'SetPlay',
        part_key: opt.partKey || ''
      }).toString();

      const ajaxRes = await fetchText(ajaxUrl, {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        'Origin': pageOrigin,
        'Referer': pageUrl
      }, { method: 'POST', body: formBody, timeout: 9000 });

      let ajaxJson = null;
      try { ajaxJson = JSON.parse(ajaxRes.text); } catch {}
      const iframeUrl = ajaxJson?.data?.url;
      if (!iframeUrl || !/^https?:\/\//i.test(iframeUrl)) continue;

      const iframeRes = await fetchText(iframeUrl, { Referer: `${pageOrigin}/` }, { timeout: 9000 });
      if (!iframeRes.ok || !iframeRes.text) continue;
      const ih = iframeRes.text;

      // 1. Primary path: SetPlay -> XOR-encoded FastPlay embed (`SPG.cerceve("b2", data, key)`)
      const cerceveMatch = ih.match(/SPG\.cerceve\("[^"]+","([^"]+)","([^"]+)"\)/);
      if (cerceveMatch) {
        const fastPlayUrl = xorDecode(cerceveMatch[1], cerceveMatch[2])[0];
        if (fastPlayUrl && /^https?:\/\//i.test(fastPlayUrl)) {
          try {
            const fpRes = await fetchText(fastPlayUrl, { Referer: `${new URL(iframeUrl).origin}/` }, { timeout: 9000 });
            if (fpRes.ok && fpRes.text) {
              const extracted = await extractFromPlayerHtml(fpRes.text, fpRes.finalUrl || fastPlayUrl);
              if (extracted) return setCached(cacheKey, extracted);
            }
          } catch (e) {
            lastErr = e;
          }
        }
      }

      // 2. Direct player config on iframe itself (if already STP/FSP)
      const directExtracted = await extractFromPlayerHtml(ih, iframeRes.finalUrl || iframeUrl);
      if (directExtracted) return setCached(cacheKey, directExtracted);

      // 3. Built-in SetPlay fallback node (`?nb2=1`) when FastPlay is unavailable
      try {
        const nb2Obj = new URL(iframeUrl);
        nb2Obj.searchParams.set('nb2', '1');
        const nb2Res = await fetchText(nb2Obj.toString(), { Referer: `${pageOrigin}/` }, { timeout: 9000 });
        if (nb2Res.ok && nb2Res.text) {
          const nb2Extracted = await extractFromPlayerHtml(nb2Res.text, nb2Res.finalUrl || nb2Obj.toString());
          if (nb2Extracted) return setCached(cacheKey, nb2Extracted);
        }
      } catch (e) {
        lastErr = e;
      }
    } catch (e) {
      lastErr = e;
    }
  }

  throw lastErr || new Error('Не удалось извлечь видеопоток с FilmCehennemi');
}

/**
 * Full details lookup for a movie or TV series on HDFilmCehennemi.
 */
async function getFilmcehennemiDetails(movie) {
  const match = await findFilmcehennemiItem(movie);
  if (!match) return null;

  if (match.isSeries) {
    const cacheKey = `series:${match.url}`;
    let seasons = getCached(cacheKey, SEARCH_CACHE_TTL);
    if (!seasons) {
      const res = await fetchText(match.url, { Referer: `${match.base}/` }, { timeout: 10000 });
      if (!res.ok || !res.text) return null;
      seasons = parseSeriesSeasons(res.text);
      setCached(cacheKey, seasons);
    }
    if (!seasons || seasons.length === 0) return null;

    // Probe first episode of Season 1 once to discover real audio tracks (e.g. Türkçe + Original EN)
    let audioTracks = [
      { index: 1, name: 'Türkçe (Дубляж)', lang: 'tur', isDefault: true },
      { index: 0, name: 'Original (EN)', lang: 'eng', isDefault: false }
    ];
    const firstEp = seasons[0]?.episodes?.[0];
    if (firstEp?.url) {
      try {
        const probed = await resolvePageStream(firstEp.url);
        if (probed?.audioTracks?.length) {
          audioTracks = probed.audioTracks;
        }
      } catch {}
    }

    return {
      isSeries: true,
      pageUrl: match.url,
      title: match.title,
      seasons,
      audioTracks
    };
  }

  // Movie: resolve stream directly so exact audio tracks, qualities & subtitles appear immediately
  const stream = await resolvePageStream(match.url);
  if (!stream) return null;

  return {
    isSeries: false,
    pageUrl: match.url,
    title: match.title,
    stream
  };
}

module.exports = {
  searchFilmcehennemi,
  findFilmcehennemiItem,
  resolvePageStream,
  getFilmcehennemiDetails,
  buildXSpHeader,
  srtToVtt,
  fetchTurkishOpenSubtitles
};
