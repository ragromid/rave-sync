const { safeFetchPublic } = require('./netsec');
const filmcehennemi = require('./filmcehennemi');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
};

const DY_MIRRORS = [
  'https://www.diziyou.love',
  'https://diziyou.net'
];

const dyCache = new Map();
const SEARCH_TTL = 20 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;

function getCached(key, ttl) {
  const entry = dyCache.get(key);
  if (entry && Date.now() - entry.time < ttl) return entry.data;
  return null;
}

function setCached(key, data) {
  if (dyCache.size > 400) {
    const oldest = dyCache.keys().next().value;
    dyCache.delete(oldest);
  }
  dyCache.set(key, { time: Date.now(), data });
  return data;
}

function normTr(s) {
  return String(s || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLowerCase()
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchHtml(url, referer = '', timeout = 8000) {
  const headers = { ...BASE_HEADERS };
  if (referer) headers.Referer = referer;
  const { response, finalUrl } = await safeFetchPublic(url, {
    headers,
    signal: AbortSignal.timeout(timeout)
  }, { allowHttp: true, maxRedirects: 4 });
  if (!response.ok) return { ok: false, status: response.status, text: '', finalUrl };
  const text = await response.text();
  if (/Just a moment|cf-browser-verification|challenges\.cloudflare/i.test(text)) {
    return { ok: false, status: 403, text: '', finalUrl };
  }
  return { ok: true, status: response.status, text, finalUrl };
}

function scoreSeriesMatch(candidateUrl, candidateTitle, targetTitles, targetYear) {
  const slug = String(candidateUrl || '')
    .replace(/^https?:\/\/[^/]+\//i, '')
    .replace(/\/+$/, '')
    .replace(/\d+$/, ''); // strip trailing clone digits like breaking-bad2
  // Reject episode URLs (only series root pages)
  if (/-\d+-sezon-\d+-bolum/i.test(slug)) return -999;
  if (!slug || /^(category|kategori|tur|tag|page|wp-|player|feed|uye|giris|kayit|iletisim)/i.test(slug)) return -999;

  const normSlug = normTr(slug.replace(/-/g, ' '));
  const normTitle = normTr(candidateTitle || '');

  let best = -500;
  for (const rawT of targetTitles) {
    const nt = normTr(rawT);
    if (!nt) continue;
    let sc = 0;
    if (normSlug === nt || normTitle === nt) {
      sc = 220;
    } else if (normTitle.startsWith(nt + ' ') || normSlug.startsWith(nt + ' ')) {
      // Penalize spin-offs like "squid game the challenge" when searching "squid game"
      const extraWords = Math.max(0, normSlug.split(' ').length - nt.split(' ').length);
      sc = 110 - extraWords * 35;
    } else {
      const tWords = nt.split(' ').filter(w => w.length >= 2);
      const sWords = new Set((normTitle || normSlug).split(' ').filter(Boolean));
      const matched = tWords.filter(w => sWords.has(w)).length;
      const ratio = tWords.length ? matched / tWords.length : 0;
      if (ratio >= 0.75) {
        const extraWords = Math.max(0, sWords.size - tWords.length);
        sc = Math.round(ratio * 120) - extraWords * 25;
      } else {
        sc = -100;
      }
    }
    if (targetYear && candidateTitle && candidateTitle.includes(String(targetYear))) {
      sc += 18;
    }
    if (sc > best) best = sc;
  }
  return best;
}

async function searchDiziyouSeries(queries, targetTitles, year) {
  for (const base of DY_MIRRORS) {
    for (const q of queries) {
      if (!q) continue;
      const cacheKey = `search:${base}:${normTr(q)}`;
      let candidates = getCached(cacheKey, SEARCH_TTL);
      if (!candidates) {
        try {
          const res = await fetchHtml(`${base}/?s=${encodeURIComponent(q)}`, `${base}/`, 7500);
          if (!res.ok || !res.text) continue;
          const seen = new Set();
          candidates = [];
          const linkRe = /<a[^>]+href="(https?:\/\/(?:www\.)?diziyou\.[a-z]+\/([a-z0-9-]+)\/?)"[^>]*>([\s\S]{0,220}?)<\/a>/gi;
          let m;
          while ((m = linkRe.exec(res.text)) !== null) {
            const href = m[1];
            const slug = m[2];
            if (seen.has(href) || /-\d+-sezon-\d+-bolum/i.test(slug)) continue;
            seen.add(href);
            const rawText = m[3].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            const titleAttr = (m[0].match(/title="([^"]+)"/i) || [])[1] || '';
            candidates.push({ url: href, title: titleAttr || rawText || slug.replace(/-/g, ' '), origin: base });
          }
          setCached(cacheKey, candidates);
        } catch {
          continue;
        }
      }
      if (!Array.isArray(candidates) || !candidates.length) continue;

      let best = null;
      let bestScore = 65;
      for (const c of candidates) {
        const sc = scoreSeriesMatch(c.url, c.title, targetTitles, year);
        if (sc > bestScore) {
          bestScore = sc;
          best = c;
        }
      }
      if (best) return best;
    }
  }
  return null;
}

async function getDiziyouDetails(movie) {
  if (!movie) return null;
  const isTv = Boolean(movie.serial === 1 || movie.type === 'tv' || (movie.name && !movie.title));
  if (!isTv) return null; // DiziYou is a Turkish TV series catalog

  const cacheKey = `details:${movie.id || ''}:${normTr(movie.original_title || movie.title || '')}`;
  const cached = getCached(cacheKey, SEARCH_TTL);
  if (cached !== null) return cached;

  const origTitle = String(movie.original_title || movie.original_name || '').trim();
  const trTitle = String(movie.title || movie.name || '').trim();
  const year = String(movie.year || movie.first_air_date || movie.release_date || '').slice(0, 4);
  const queries = [...new Set([origTitle, trTitle].filter(Boolean))];
  const targetTitles = [...new Set([origTitle, trTitle].filter(Boolean))];
  if (!queries.length) return setCached(cacheKey, false);

  const match = await searchDiziyouSeries(queries, targetTitles, year);
  if (!match) return setCached(cacheKey, false);

  const pageRes = await fetchHtml(match.url, `${match.origin}/`, 8500);
  if (!pageRes.ok || !pageRes.text) return setCached(cacheKey, false);

  // Extract all season/episode links: /<slug>-<S>-sezon-<E>-bolum/
  const epRe = /href="(https?:\/\/(?:www\.)?diziyou\.[a-z]+\/[^"]*-(\d+)-sezon-(\d+)-bolum\/?)"/gi;
  const seasonMap = new Map();
  let em;
  while ((em = epRe.exec(pageRes.text)) !== null) {
    const epUrl = em[1];
    const sNum = parseInt(em[2], 10);
    const eNum = parseInt(em[3], 10);
    if (!sNum || !eNum) continue;
    if (!seasonMap.has(sNum)) seasonMap.set(sNum, new Map());
    const epMap = seasonMap.get(sNum);
    if (!epMap.has(eNum)) {
      epMap.set(eNum, { season: sNum, episode: eNum, url: epUrl });
    }
  }

  if (seasonMap.size === 0) return setCached(cacheKey, false);

  const seasons = Array.from(seasonMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sNum, epMap]) => ({
      season: sNum,
      episodes: Array.from(epMap.values()).sort((a, b) => a.episode - b.episode)
    }));

  // Quick probe on first episode to see if Türkçe Dublaj (`_tr`) is available
  let hasDublaj = false;
  try {
    const firstEp = seasons[0]?.episodes?.[0];
    if (firstEp) {
      const probe = await resolveDiziyouEpisode(firstEp.url, 'probe');
      hasDublaj = Boolean(probe && probe.dubUrl);
    }
  } catch {}

  return setCached(cacheKey, {
    isSeries: true,
    origin: match.origin,
    pageUrl: match.url,
    title: match.title,
    imdbId: movie.imdb_id || '',
    hasDublaj,
    seasons
  });
}

async function checkM3u8Playable(url, referer) {
  if (!url) return false;
  try {
    const { response } = await safeFetchPublic(url, {
      headers: { ...BASE_HEADERS, Referer: referer },
      signal: AbortSignal.timeout(5500)
    }, { allowHttp: true, maxRedirects: 3 });
    if (!response.ok) return false;
    const txt = await response.text();
    return txt.includes('#EXTM3U');
  } catch {
    return false;
  }
}

async function resolveDiziyouEpisode(episodeUrl, mode = 'tr', imdbId = '', season = 0, episode = 0) {
  if (!episodeUrl) return null;
  const cacheKey = `ep:${episodeUrl}`;
  let epData = getCached(cacheKey, STREAM_TTL);

  if (!epData) {
    const origin = (episodeUrl.match(/^https?:\/\/[^/]+/i) || ['https://www.diziyou.love'])[0];
    const epRes = await fetchHtml(episodeUrl, `${origin}/`, 8500);
    if (!epRes.ok || !epRes.text) return null;

    const playerMatch = epRes.text.match(/id="diziyouPlayer"[^>]+src="([^"]+)"/i)
      || epRes.text.match(/<iframe[^>]+src="(https?:\/\/[^"]*diziyou\.[^"]*\/player\/(\d+)\.html[^"]*)"/i);
    if (!playerMatch) return null;

    let playerUrl = playerMatch[1];
    if (playerUrl.startsWith('//')) playerUrl = 'https:' + playerUrl;
    else if (playerUrl.startsWith('/')) playerUrl = origin + playerUrl;

    const plRes = await fetchHtml(playerUrl, episodeUrl, 8500);
    if (!plRes.ok || !plRes.text) return null;

    const origMatch = plRes.text.match(/(https?:\/\/storage\.diziyou\.[a-z]+\/episodes\/(\d+)\/play\.m3u8)/i);
    const idMatch = origMatch || playerUrl.match(/\/player\/(\d+)\.html/i);
    const storageHost = origMatch
      ? origMatch[1].replace(/\/episodes\/\d+\/play\.m3u8$/i, '')
      : 'https://storage.diziyou.love';
    const epId = origMatch ? origMatch[2] : (idMatch ? idMatch[1] : '');
    if (!epId) return null;

    const origUrl = `${storageHost}/episodes/${epId}/play.m3u8`;
    const dubCandidate = `${storageHost}/episodes/${epId}_tr/play.m3u8`;

    const [origOk, dubOk] = await Promise.all([
      checkM3u8Playable(origUrl, `${origin}/`),
      checkM3u8Playable(dubCandidate, `${origin}/`)
    ]);
    if (!origOk && !dubOk) return null;

    const subtitles = [];
    const trSubMatch = plRes.text.match(/(https?:\/\/storage\.diziyou\.[a-z]+\/subtitles\/\d+\/tr\.vtt)/i);
    const enSubMatch = plRes.text.match(/(https?:\/\/storage\.diziyou\.[a-z]+\/subtitles\/\d+\/en\.vtt)/i);
    if (trSubMatch) {
      subtitles.push({ lang: 'tr', label: 'Türkçe (DiziYou)', url: trSubMatch[1], headers: { Referer: `${origin}/` } });
    }
    if (enSubMatch) {
      subtitles.push({ lang: 'en', label: 'English (DiziYou)', url: enSubMatch[1], headers: { Referer: `${origin}/` } });
    }

    epData = setCached(cacheKey, {
      origin,
      epId,
      origUrl: origOk ? origUrl : '',
      dubUrl: dubOk ? dubCandidate : '',
      subtitles
    });
  }

  if (mode === 'probe') return epData;

  const wantDub = mode === 'dub';
  const chosenUrl = wantDub
    ? (epData.dubUrl || epData.origUrl)
    : (epData.origUrl || epData.dubUrl);
  if (!chosenUrl) return null;

  let subs = [...(epData.subtitles || [])];
  if (!wantDub && imdbId && !subs.some(s => s.lang === 'tr')) {
    const extTr = await filmcehennemi.fetchTurkishOpenSubtitles(imdbId, season, episode).catch(() => []);
    if (Array.isArray(extTr) && extTr.length) subs = [...subs, ...extTr];
  }

  return {
    url: chosenUrl,
    streamType: 'hls',
    defaultSubtitle: wantDub ? '' : 'tr',
    headers: { Referer: `${epData.origin}/` },
    qualities: { '1080p': chosenUrl },
    subtitles: subs
  };
}

module.exports = {
  getDiziyouDetails,
  resolveDiziyouEpisode
};
