const { safeFetchPublic } = require('./netsec');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE_HEADERS = {
  'User-Agent': UA,
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
};

const tdCache = new Map();
const DETAILS_TTL = 20 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;

function getCached(key, ttl) {
  const entry = tdCache.get(key);
  if (entry && Date.now() - entry.time < ttl) return entry.data;
  return null;
}

function setCached(key, data) {
  if (tdCache.size > 400) {
    const oldest = tdCache.keys().next().value;
    tdCache.delete(oldest);
  }
  tdCache.set(key, { time: Date.now(), data });
  return data;
}

function normTr(str) {
  return String(str || '')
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

function slugifyTr(str) {
  return normTr(str).replace(/\s+/g, '-');
}

function decodeHtml(str) {
  return String(str || '')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/g, '=')
    .replace(/\\"/g, '"')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseDurationSec(lengthText) {
  const s = String(lengthText || '').trim();
  if (!s) return 0;
  const parts = s.split(':').map(n => parseInt(n, 10)).filter(Number.isFinite);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

async function fetchTextSafe(url, extraHeaders = {}, timeout = 7500) {
  const { response, finalUrl } = await safeFetchPublic(url, {
    headers: { ...BASE_HEADERS, ...extraHeaders },
    signal: AbortSignal.timeout(timeout)
  }, { allowHttp: true, maxRedirects: 5 });
  const text = await response.text();
  return { ok: response.ok, status: response.status, text, finalUrl };
}

// ================= 1. OFFICIAL ATV (Direct HD MP4) =================

async function probeAtvSeries(slug) {
  if (!slug) return null;
  const cacheKey = `atv_probe:${slug}`;
  const cached = getCached(cacheKey, DETAILS_TTL);
  if (cached !== null) return cached;

  try {
    const { ok, text } = await fetchTextSafe(`https://www.atv.com.tr/${slug}/bolumler`, {
      Referer: 'https://www.atv.com.tr/'
    }, 4500);
    if (!ok || !text) return setCached(cacheKey, false);

    const re = new RegExp(`href="(?:https?:\\/\\/www\\.atv\\.com\\.tr)?\\/${slug.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\/(\\d+)-bolum\\/izle"`, 'gi');
    let maxEp = 0;
    let count = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const n = parseInt(m[1], 10);
      if (n > 0) {
        count++;
        if (n > maxEp) maxEp = n;
      }
    }
    if (count === 0) return setCached(cacheKey, false);
    return setCached(cacheKey, { slug, maxEp });
  } catch {
    return null;
  }
}

async function resolveAtvEpisode(slug, bolum) {
  const ep = Math.max(1, parseInt(bolum, 10) || 1);
  const cacheKey = `atv_ep:${slug}:${ep}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  const pageUrl = `https://www.atv.com.tr/${slug}/${ep}-bolum/izle`;
  const { ok, text } = await fetchTextSafe(pageUrl, { Referer: `https://www.atv.com.tr/${slug}/bolumler` }, 8000);
  if (!ok || !text) return null;

  const mp4Matches = text.match(/https?:\/\/[^"'\s<>\\]+\.mp4[^"'\s<>\\]*/gi) || [];
  const m3u8Matches = text.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/gi) || [];

  const cleanMp4 = mp4Matches
    .map(u => decodeHtml(u))
    .filter(u => /ercdn|atv|tmgrup/i.test(u) && !/fragman|reklam|tanitim/i.test(u));
  const cleanM3u8 = m3u8Matches
    .map(u => decodeHtml(u))
    .filter(u => !/fragman|reklam/i.test(u));

  const streamUrl = cleanM3u8[0] || cleanMp4[0] || mp4Matches[0] || '';
  if (!streamUrl) return null;
  const isHls = /\.m3u8(\?|$)/i.test(streamUrl);
  return setCached(cacheKey, {
    url: streamUrl,
    streamType: isHls ? 'hls' : 'mp4',
    headers: { Referer: 'https://www.atv.com.tr/' },
    qualities: {},
    subtitles: []
  });
}

// ================= 2. OFFICIAL SHOW TV (Direct 1080p HLS .m3u8) =================

async function probeShowTvSeries(title, slug) {
  if (!title || !slug) return null;
  const cacheKey = `showtv_probe:${slug}`;
  const cached = getCached(cacheKey, DETAILS_TTL);
  if (cached !== null) return cached;

  try {
    const { ok, text } = await fetchTextSafe(`https://www.showtv.com.tr/arama?q=${encodeURIComponent(title)}`, {
      Referer: 'https://www.showtv.com.tr/'
    }, 4500);
    if (!ok || !text) return setCached(cacheKey, false);

    const escapedSlug = slug.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    const tanitimRe = new RegExp(`\\/dizi\\/tanitim\\/(${escapedSlug})\\/(\\d+)`, 'i');
    const tm = text.match(tanitimRe);
    if (!tm) return setCached(cacheKey, false);

    const showSlug = tm[1];
    const showId = tm[2];

    // Fetch episode index page on Show TV to collect direct episode page URLs
    const epMap = {};
    try {
      const listRes = await fetchTextSafe(`https://www.showtv.com.tr/dizi/tum_bolumler/${showSlug}/${showId}`, {
        Referer: `https://www.showtv.com.tr/dizi/tanitim/${showSlug}/${showId}`
      }, 5000);
      if (listRes.ok && listRes.text) {
        const epRe = new RegExp(`(\\/dizi\\/tum_bolumler\\/${escapedSlug}[^"'\\s<>]*?bolum-(\\d+)-izle\\/\\d+)`, 'gi');
        let em;
        while ((em = epRe.exec(listRes.text)) !== null) {
          const epNum = parseInt(em[2], 10);
          if (epNum > 0 && !epMap[epNum]) {
            epMap[epNum] = `https://www.showtv.com.tr${em[1]}`;
          }
        }
      }
    } catch {}

    return setCached(cacheKey, { slug: showSlug, showId, epMap });
  } catch {
    return null;
  }
}

async function resolveShowTvEpisode(title, slug, showId, season, epInSeason, absBolum, knownEpMap = {}) {
  const cacheKey = `showtv_ep:${slug}:${season}:${epInSeason}:${absBolum}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  let epPageUrl = knownEpMap[absBolum] || knownEpMap[epInSeason] || '';
  if (!epPageUrl) {
    // Search Show TV directly for the specific episode
    try {
      const q = `${title} ${absBolum}. bolum`;
      const { ok, text } = await fetchTextSafe(`https://www.showtv.com.tr/arama?q=${encodeURIComponent(q)}`, {
        Referer: 'https://www.showtv.com.tr/'
      }, 6000);
      if (ok && text) {
        const escapedSlug = slug.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        const re1 = new RegExp(`(\\/dizi\\/tum_bolumler\\/${escapedSlug}[^"'\\s<>]*?bolum-(?:${absBolum}|${epInSeason})-izle\\/\\d+)`, 'i');
        const m1 = text.match(re1);
        if (m1) epPageUrl = `https://www.showtv.com.tr${m1[1]}`;
      }
    } catch {}
  }

  if (!epPageUrl) return null;

  const { ok, text } = await fetchTextSafe(epPageUrl, { Referer: 'https://www.showtv.com.tr/' }, 8000);
  if (!ok || !text) return null;

  const cleanHtml = decodeHtml(text);
  const m3u8Match = cleanHtml.match(/https?:\/\/vmcdn\.ciner\.com\.tr\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/i)
    || cleanHtml.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/i);
  if (!m3u8Match) return null;

  return setCached(cacheKey, {
    url: m3u8Match[0],
    streamType: 'hls',
    headers: { Referer: 'https://www.showtv.com.tr/' },
    qualities: {},
    subtitles: []
  });
}

// ================= 3. OFFICIAL YOUTUBE FULL EPISODES (>20 min) =================

function scoreEpisodeCandidate(candTitle, targetTitle, targetBolum, altEpInSeason, isMovie, durationSec = 0, owner = '') {
  const nt = normTr(candTitle);
  const nq = normTr(targetTitle);
  if (!nt || !nq) return -999;

  // Check whole-word title overlap (prevents substring false positives like "ask" matching "baska")
  const qWords = nq.split(' ').filter(w => w.length >= 2);
  const candWordSet = new Set(nt.split(' ').filter(Boolean));
  let matchedWords = 0;
  for (const w of qWords) {
    if (candWordSet.has(w)) matchedWords++;
  }
  const wordRatio = qWords.length ? (matchedWords / qWords.length) : 0;
  if (wordRatio < 0.75) return -200;

  let score = Math.round(wordRatio * 80);

  // Exclude trailers, recaps, reactions, foreign dubs
  if (/\b(fragman|fragmani|on izleme|tanitim|ozet|ozeti|tepki|reaction|kamera arkasi|sahne|kesit|canli yayin|live stream)\b/i.test(nt)) {
    score -= 140;
  }
  if (/\b(dublado|sub esp|espanol|subtitulado|english dub|hindi|urdu|arabic|rusca|ozvuchka|subtitrare)\b/i.test(nt)) {
    score -= 110;
  }

  if (isMovie) {
    if (/\b(full film|tek parca|turkce|full hd|hd izle|yerli film)\b/i.test(nt)) score += 35;
    if (durationSec >= 3600) score += 35;
    else if (durationSec >= 2400) score += 20;
    else if (durationSec > 0 && durationSec < 1800) score -= 90;
    return score;
  }

  // Extract all explicit episode numbers mentioned in candidate title (e.g. "37. Bölüm", "Bolum 5", "Bölüm 1")
  const mentionedNums = new Set();
  const epRe1 = /(?:^|\D)(\d{1,3})\s*\.?\s*(?:bolum|ep|episode)\b/gi;
  const epRe2 = /\b(?:bolum|episode)\s*\.?\s*(\d{1,3})(?:\D|$)/gi;
  let m;
  while ((m = epRe1.exec(nt)) !== null) mentionedNums.add(parseInt(m[1], 10));
  while ((m = epRe2.exec(nt)) !== null) mentionedNums.add(parseInt(m[1], 10));

  if (mentionedNums.has(targetBolum)) {
    score += 130;
  } else if (altEpInSeason && altEpInSeason !== targetBolum && mentionedNums.has(altEpInSeason)) {
    score += 95;
  } else if (mentionedNums.size > 0) {
    // Explicitly a different episode!
    score -= 180;
  } else {
    // Series candidate without any explicit episode number is too risky (compilations/wrong clips)
    return -200;
  }

  // Penalize multi-part splits slightly vs full single-video episodes
  if (/\b(part\s*[2-9]|kisim\s*[2-9]|parca\s*[2-9])\b/i.test(nt)) score -= 50;
  if (/\b(part\s*1|kisim\s*1)\b/i.test(nt)) score -= 12;

  // Duration bonus (full Turkish dizi episodes are typically 45-160 min)
  if (durationSec >= 3000) score += 32;
  else if (durationSec >= 1800) score += 18;
  else if (durationSec > 0 && durationSec < 1200) score -= 80;

  // Official Turkish network / channel bonus
  const lowOwner = normTr(owner);
  if (/\b(full hd|4k|resmi|official|hd)\b/i.test(nt)) score += 16;
  if (lowOwner && (lowOwner.includes(nq) || /\b(star tv|show tv|atv|kanal d|now|fox|trt|ay yapim|ogm|pana|resmi|tims|gold film|dizi)\b/i.test(lowOwner))) {
    score += 24;
  }

  return score;
}

async function searchYouTubeLongVideos(query) {
  const cacheKey = `yt_long:${normTr(query)}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  try {
    // sp=EgIYAg%3D%3D filters strictly for Long videos (> 20 minutes)
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIYAg%253D%253D`;
    const { ok, text } = await fetchTextSafe(url, { Referer: 'https://www.youtube.com/' }, 7500);
    if (!ok || !text) return [];

    const out = [];
    const seen = new Set();
    const parts = text.split('"videoRenderer":{"videoId":"');
    for (let i = 1; i < parts.length && out.length < 12; i++) {
      const chunk = parts[i].slice(0, 3500);
      const idMatch = chunk.match(/^([A-Za-z0-9_-]{11})"/);
      if (!idMatch) continue;
      const videoId = idMatch[1];
      if (seen.has(videoId)) continue;
      seen.add(videoId);

      const titleMatch = chunk.match(/"title":\{"runs":\[\{"text":"([^"]+)"\}/);
      if (!titleMatch) continue;
      const title = decodeHtml(titleMatch[1]);
      const lenMatch = chunk.match(/"lengthText":\{[^}]*"simpleText":"([^"]+)"/);
      const durationSec = parseDurationSec(lenMatch ? lenMatch[1] : '');
      const ownerMatch = chunk.match(/"ownerText":\{"runs":\[\{"text":"([^"]+)"/);
      const owner = ownerMatch ? decodeHtml(ownerMatch[1]) : '';

      out.push({ videoId, title, durationSec, owner });
    }
    return setCached(cacheKey, out);
  } catch {
    return [];
  }
}

async function resolveYouTubeEpisode(trTitle, season, epInSeason, absBolum, isMovie = false) {
  const cacheKey = `yt_res:${normTr(trTitle)}:${isMovie ? 'mov' : `${season}_${epInSeason}_${absBolum}`}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  const queries = isMovie
    ? [`${trTitle} tek parca full film`, `${trTitle} full izle`]
    : [
        `${trTitle} ${absBolum}. Bölüm`,
        ...(season > 1 && absBolum !== epInSeason ? [`${trTitle} ${season}. Sezon ${epInSeason}. Bölüm`] : [])
      ];

  let best = null;
  let bestScore = -999;

  for (const q of queries) {
    const list = await searchYouTubeLongVideos(q);
    for (const item of list) {
      const sc = scoreEpisodeCandidate(item.title, trTitle, absBolum, epInSeason, isMovie, item.durationSec, item.owner);
      if (sc > bestScore) {
        bestScore = sc;
        best = item;
      }
    }
    if (best && bestScore >= 165) break;
  }

  if (!best || bestScore < 95) return null;

  return setCached(cacheKey, {
    url: `https://www.youtube.com/watch?v=${best.videoId}`,
    youtubeId: best.videoId,
    streamType: 'youtube',
    headers: null,
    qualities: {},
    subtitles: []
  });
}

// ================= 4. DAILYMOTION FULL EPISODES (Direct HLS .m3u8) =================

async function resolveDailymotionEpisode(trTitle, season, epInSeason, absBolum, isMovie = false) {
  const cacheKey = `dm_res:${normTr(trTitle)}:${isMovie ? 'mov' : `${season}_${epInSeason}_${absBolum}`}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  const queries = isMovie
    ? [`${trTitle} full film`, trTitle]
    : [
        `${trTitle} ${absBolum}. Bölüm`,
        ...(season > 1 && absBolum !== epInSeason ? [`${trTitle} ${season}. Sezon ${epInSeason}. Bölüm`] : [])
      ];

  let best = null;
  let bestScore = -999;

  for (const q of queries) {
    try {
      const minMins = isMovie ? 50 : 30;
      const apiUrl = `https://api.dailymotion.com/videos?search=${encodeURIComponent(q)}&longer_than=${minMins}&fields=id,title,duration&limit=10`;
      const { ok, text } = await fetchTextSafe(apiUrl, { Accept: 'application/json' }, 6500);
      if (!ok || !text) continue;
      const json = JSON.parse(text);
      const list = Array.isArray(json?.list) ? json.list : [];
      for (const item of list) {
        const sc = scoreEpisodeCandidate(item.title, trTitle, absBolum, epInSeason, isMovie, Number(item.duration || 0), '');
        if (sc > bestScore) {
          bestScore = sc;
          best = item;
        }
      }
      if (best && bestScore >= 160) break;
    } catch {}
  }

  if (!best || !best.id || bestScore < 90) return null;

  // Fetch Dailymotion HLS manifest
  try {
    const metaUrl = `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(best.id)}`;
    const { ok, text } = await fetchTextSafe(metaUrl, {
      Accept: 'application/json',
      Referer: `https://www.dailymotion.com/video/${best.id}`
    }, 6500);
    if (!ok || !text) return null;
    const meta = JSON.parse(text);
    const autoList = Array.isArray(meta?.qualities?.auto) ? meta.qualities.auto : [];
    const hlsEntry = autoList.find(x => x && x.url && /m3u8/i.test(x.url)) || autoList[0];
    if (!hlsEntry || !hlsEntry.url) return null;

    return setCached(cacheKey, {
      url: hlsEntry.url,
      streamType: 'hls',
      headers: { Referer: 'https://www.dailymotion.com/' },
      qualities: {},
      subtitles: []
    });
  } catch {
    return null;
  }
}

// ================= 5. PUBLIC API FOR Z01 BALANCER =================

function pickTurkishTitle(movie) {
  if (!movie) return '';
  if (movie.original_language === 'tr') {
    return String(movie.original_title || movie.original_name || movie.title || movie.name || '').trim();
  }
  return String(movie.title || movie.name || movie.original_title || movie.original_name || '').trim();
}

async function getTurkDiziDetails(movie, fetchTmdbFn) {
  const trTitle = pickTurkishTitle(movie);
  if (!trTitle) return null;
  const isSerial = movie.serial === 1 || movie.type === 'tv' || !!movie.name;
  const slug = slugifyTr(trTitle);
  const rawId = String(movie.tmdb_id || movie.id || '').trim();
  const isNumericTmdb = /^\d+$/.test(rawId);

  const cacheKey = `td_details:${isSerial ? 'tv' : 'mov'}:${rawId || slug}:${normTr(trTitle)}`;
  const cached = getCached(cacheKey, DETAILS_TTL);
  if (cached) return cached;

  // Probe official Turkish networks + TMDB season structure in parallel
  const [atvInfo, showTvInfo, tmdbShow] = await Promise.all([
    isSerial ? probeAtvSeries(slug) : Promise.resolve(null),
    isSerial ? probeShowTvSeries(trTitle, slug) : Promise.resolve(null),
    (isSerial && isNumericTmdb && typeof fetchTmdbFn === 'function')
      ? fetchTmdbFn(`tv/${rawId}`, { language: 'tr-TR' }).catch(() => null)
      : Promise.resolve(null)
  ]);

  const modes = [];
  if (atvInfo && atvInfo.slug) {
    modes.push({ id: 'atv', title: 'ATV Resmi (HD)', kind: 'hd' });
  }
  if (showTvInfo && showTvInfo.showId) {
    modes.push({ id: 'showtv', title: 'Show TV Resmi (FHD)', kind: 'hd' });
  }
  modes.push({ id: 'yt', title: 'YouTube Resmi (HD)', kind: 'yt' });
  modes.push({ id: 'dm', title: 'Dailymotion (HLS)', kind: 'hls' });

  if (!isSerial) {
    return setCached(cacheKey, {
      isSeries: false,
      trTitle,
      slug,
      modes,
      atvInfo: null,
      showTvInfo: null,
      seasons: []
    });
  }

  // Build seasons with cumulative Turkish "Bölüm" numbers
  const seasons = [];
  let runningBolum = 0;

  if (tmdbShow && Array.isArray(tmdbShow.seasons)) {
    const validSeasons = tmdbShow.seasons
      .filter(s => s && Number(s.season_number) > 0 && Number(s.episode_count) > 0)
      .sort((a, b) => Number(a.season_number) - Number(b.season_number));

    for (const s of validSeasons) {
      const sNum = Number(s.season_number);
      const count = Math.min(250, Number(s.episode_count) || 0);
      const episodes = [];
      for (let e = 1; e <= count; e++) {
        runningBolum++;
        episodes.push({
          season: sNum,
          episode: e,
          absBolum: runningBolum,
          title: `${runningBolum}. Bölüm`
        });
      }
      seasons.push({ season: sNum, episodes });
    }
  }

  // Fallback if TMDB had no episode list (e.g. non-TMDB card or newly aired series)
  if (seasons.length === 0) {
    const totalEps = (atvInfo && atvInfo.maxEp)
      ? Math.min(250, atvInfo.maxEp)
      : (showTvInfo && Object.keys(showTvInfo.epMap || {}).length > 0)
        ? Math.max(...Object.keys(showTvInfo.epMap).map(Number))
        : 30;
    const episodes = [];
    for (let e = 1; e <= totalEps; e++) {
      episodes.push({ season: 1, episode: e, absBolum: e, title: `${e}. Bölüm` });
    }
    seasons.push({ season: 1, episodes });
  } else if (atvInfo && atvInfo.maxEp && atvInfo.maxEp > runningBolum) {
    // Extend last season if ATV already aired newer episodes than TMDB knows
    const lastSeason = seasons[seasons.length - 1];
    let lastEpNum = lastSeason.episodes.length;
    while (runningBolum < Math.min(250, atvInfo.maxEp)) {
      runningBolum++;
      lastEpNum++;
      lastSeason.episodes.push({
        season: lastSeason.season,
        episode: lastEpNum,
        absBolum: runningBolum,
        title: `${runningBolum}. Bölüm`
      });
    }
  }

  return setCached(cacheKey, {
    isSeries: true,
    trTitle,
    slug,
    modes,
    atvInfo: atvInfo || null,
    showTvInfo: showTvInfo || null,
    seasons
  });
}

async function resolveTurkDiziStream({ mode, title, slug, showId, season, episode, absBolum, isMovie }) {
  const trTitle = String(title || '').trim();
  const s = Math.max(1, parseInt(season, 10) || 1);
  const e = Math.max(1, parseInt(episode, 10) || 1);
  const bolum = Math.max(1, parseInt(absBolum, 10) || e);
  const sl = slug || slugifyTr(trTitle);

  // 1. Requested primary mode
  if (mode === 'atv' && !isMovie) {
    const res = await resolveAtvEpisode(sl, bolum).catch(() => null);
    if (res) return res;
  }
  if (mode === 'showtv' && !isMovie) {
    const probe = await probeShowTvSeries(trTitle, sl).catch(() => null);
    const res = await resolveShowTvEpisode(trTitle, sl, showId || probe?.showId || '', s, e, bolum, probe?.epMap || {}).catch(() => null);
    if (res) return res;
  }
  if (mode === 'dm') {
    const res = await resolveDailymotionEpisode(trTitle, s, e, bolum, !!isMovie).catch(() => null);
    if (res) return res;
  }
  if (mode === 'yt') {
    const res = await resolveYouTubeEpisode(trTitle, s, e, bolum, !!isMovie).catch(() => null);
    if (res) return res;
  }

  // 2. Smart automatic fallback chain so playback succeeds seamlessly
  if (mode !== 'yt') {
    const ytFallback = await resolveYouTubeEpisode(trTitle, s, e, bolum, !!isMovie).catch(() => null);
    if (ytFallback) return ytFallback;
  }
  if (mode !== 'dm') {
    const dmFallback = await resolveDailymotionEpisode(trTitle, s, e, bolum, !!isMovie).catch(() => null);
    if (dmFallback) return dmFallback;
  }

  throw new Error(`«${trTitle}» ${isMovie ? '' : `${bolum}. Bölüm `}bulunamadı. Başka bir kaynak deneyin.`);
}

module.exports = {
  getTurkDiziDetails,
  resolveTurkDiziStream,
  slugifyTr
};
