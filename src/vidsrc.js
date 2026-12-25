const { safeFetchPublic } = require('./netsec');

const VIDSRC_ORIGIN = 'https://embed.vidsrc.pk';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Verified fallback Next.js Server Action IDs (auto-refreshed from live bundle when needed)
const DEFAULT_ACTIONS = {
  movie: '12263fdf4fddedc6f0d883111b4d2d0d7f2e9340',
  tv: '10611e4c34eb5137c88df5c41fad5ff0a0c52d01'
};

let cachedActions = { ...DEFAULT_ACTIONS, fetchedAt: 0 };
const ACTIONS_TTL = 6 * 60 * 60 * 1000;

const vsCache = new Map();
const STREAM_TTL = 10 * 60 * 1000;
const SEASONS_TTL = 30 * 60 * 1000;

function getCached(key, ttl) {
  const e = vsCache.get(key);
  if (e && Date.now() - e.time < ttl) return e.data;
  return null;
}

function setCached(key, data) {
  if (vsCache.size > 400) {
    const oldest = vsCache.keys().next().value;
    vsCache.delete(oldest);
  }
  vsCache.set(key, { time: Date.now(), data });
  return data;
}

/**
 * Dynamically refreshes the Next.js Server Action IDs (TR=movie, mU=tv) from embed.vidsrc.pk
 * so the parser stays resilient across upstream Next.js deployments.
 */
async function getActionIds(forceRefresh = false) {
  if (!forceRefresh && cachedActions.fetchedAt && Date.now() - cachedActions.fetchedAt < ACTIONS_TTL) {
    return cachedActions;
  }
  try {
    const { response: pageRes } = await safeFetchPublic(`${VIDSRC_ORIGIN}/movies/27205`, {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(7000)
    }, { allowHttp: false, maxRedirects: 3 });
    if (pageRes.ok) {
      const html = await pageRes.text();
      const chunks = [...html.matchAll(/\/_next\/static\/chunks\/([a-zA-Z0-9._-]+\.js)/g)].map(m => m[1]);
      for (const chunk of [...new Set(chunks)]) {
        if (/^(?:webpack|polyfills|main-app|framework)/i.test(chunk)) continue;
        try {
          const { response: jsRes } = await safeFetchPublic(`${VIDSRC_ORIGIN}/_next/static/chunks/${chunk}`, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(7000)
          }, { allowHttp: false, maxRedirects: 2 });
          if (!jsRes.ok) continue;
          const js = await jsRes.text();
          if (!js.includes('/api/providers')) continue;
          // Extract TR (movie) and mU (tv) action IDs from module export block
          const expMatch = js.match(/TR:function\(\)\{return\s+(\w+)\},mU:function\(\)\{return\s+(\w+)\}/);
          if (expMatch) {
            const trVar = expMatch[1];
            const muVar = expMatch[2];
            const trRe = new RegExp(`(?:var|let|const|,)\\s*${trVar}=\\(0,[\\w$.]+\\)\\("([0-9a-f]{40})"\\)`);
            const muRe = new RegExp(`(?:var|let|const|,)\\s*${muVar}=\\(0,[\\w$.]+\\)\\("([0-9a-f]{40})"\\)`);
            const trId = (js.match(trRe) || [])[1];
            const muId = (js.match(muRe) || [])[1];
            if (trId && muId) {
              cachedActions = { movie: trId, tv: muId, fetchedAt: Date.now() };
              return cachedActions;
            }
          }
        } catch {}
      }
    }
  } catch {}
  cachedActions = { ...cachedActions, fetchedAt: Date.now() };
  return cachedActions;
}

/**
 * Calls a Next.js Server Action on embed.vidsrc.pk and parses the Flight response payload.
 */
async function callServerAction(path, actionId, args) {
  const url = `${VIDSRC_ORIGIN}${path}`;
  const { response } = await safeFetchPublic(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Next-Action': actionId,
      'Accept': 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Referer': url,
      'Origin': VIDSRC_ORIGIN
    },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(12000)
  }, { allowHttp: false, maxRedirects: 3 });

  if (!response.ok) return null;
  const text = await response.text();
  const lines = text.split('\n');
  for (const line of lines) {
    if (line.startsWith('1:')) {
      try {
        return JSON.parse(line.slice(2));
      } catch {}
    }
  }
  return null;
}

function pickVidsrcAudioSpec(audioTracks) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) {
    return { rejected: false, audioPidHeader: '' };
  }
  const isEng = (t) => /\b(eng|en|english)\b/i.test(`${t?.lang || ''} ${t?.label || ''}`);
  const isTr = (t) => /\b(tur|tr|turkish)\b|t[uü]rk[cç]e/i.test(`${t?.lang || ''} ${t?.label || ''}`);
  const isOrigUnd = (t) => /^und$/i.test(String(t?.lang || '').trim()) || /\boriginal\b/i.test(String(t?.label || ''));
  const isRegionalNonEng = (t) => /\b(hin|hindi|tam|tamil|tel|telugu|mal|malayalam|kan|kannada|ben|bengali|urd|urdu|mar|marathi|pun|punjabi|guj|gujarati|ind|indonesian|tha|thai|vie|vietnamese)\b/i.test(`${t?.lang || ''} ${t?.label || ''}`);

  const chosen = audioTracks.find(isTr) || audioTracks.find(isEng) || audioTracks.find(t => isOrigUnd(t) && !isRegionalNonEng(t));
  if (!chosen) {
    // Reject streams that ONLY contain Hindi/Tamil/Telugu/regional dubs with no English/Turkish/Original track
    if (audioTracks.every(isRegionalNonEng)) {
      return { rejected: true, audioPidHeader: '' };
    }
    return { rejected: false, audioPidHeader: '' };
  }

  const first = audioTracks[0];
  const primaryPid = parseInt(first?.pid, 10) || 0;
  const targetPid = parseInt(chosen?.pid, 10) || 0;
  if (!primaryPid || !targetPid || primaryPid === targetPid) {
    return { rejected: false, audioPidHeader: '' };
  }
  const dropPids = audioTracks
    .map(t => parseInt(t?.pid, 10) || 0)
    .filter(p => p > 0 && p !== targetPid);
  return {
    rejected: false,
    audioPidHeader: `${primaryPid}:${targetPid}:${dropPids.join(',')}`
  };
}

function normalizeVidsrcPayload(payload) {
  if (!payload || !payload.success || !payload.data) return null;
  const d = payload.data;
  const link = typeof d.link === 'string' && d.link.startsWith('http')
    ? d.link
    : (Array.isArray(d.links) ? d.links.find(u => typeof u === 'string' && u.startsWith('http')) : '');
  if (!link) return null;

  const audioTracks = Array.isArray(d.audioTracks) ? d.audioTracks : [];
  const audioSel = pickVidsrcAudioSpec(audioTracks);
  if (audioSel.rejected) return null;

  const subtitles = [];
  if (Array.isArray(d.subtitles)) {
    for (const s of d.subtitles) {
      const su = s?.url || s?.file || '';
      if (!su || !/^https?:\/\//i.test(su)) continue;
      const lbl = String(s.label || s.lang || 'English').trim();
      let lang = 'und';
      if (/english|\ben\b|\beng\b/i.test(lbl)) lang = 'en';
      else if (/german|deutsch|\bde\b|\bger\b/i.test(lbl)) lang = 'de';
      else if (/turkish|t[uü]rk[cç]e|\btr\b|\btur\b/i.test(lbl)) lang = 'tr';
      else if (/russian|рус|\bru\b|\brus\b/i.test(lbl)) lang = 'ru';
      subtitles.push({ label: lbl, lang, url: su, headers: { Referer: `${VIDSRC_ORIGIN}/` } });
    }
  }

  const headers = { Referer: `${VIDSRC_ORIGIN}/`, Origin: VIDSRC_ORIGIN };
  if (audioSel.audioPidHeader) {
    headers['X-Oulo-Audio-Pid'] = audioSel.audioPidHeader;
  }

  return {
    masterUrl: link,
    streamType: 'hls',
    headers,
    qualities: ['1080p'],
    subtitles,
    audioTracks
  };
}

async function verifyHlsPlayable(url, headers = {}) {
  try {
    const { response } = await safeFetchPublic(url, {
      headers: { 'User-Agent': UA, ...headers },
      signal: AbortSignal.timeout(4500)
    }, { allowHttp: false, maxRedirects: 3 });
    if (!response.ok) return false;
    const text = await response.text();
    return text.includes('#EXTM3U');
  } catch {
    return false;
  }
}

/**
 * Resolves a Movie stream in English via VidSrc (by TMDB ID), verified playable (200 #EXTM3U).
 */
async function resolveMovieStream(tmdbId) {
  const id = String(tmdbId || '').trim();
  if (!/^\d+$/.test(id)) return null;
  const cacheKey = `vs_movie:${id}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  let actions = await getActionIds(false);
  for (const provider of ['auto', 'netmirror']) {
    let payload = await callServerAction(`/movies/${id}`, actions.movie, [id, '', provider]).catch(() => null);
    if (!payload && provider === 'auto') {
      actions = await getActionIds(true);
      payload = await callServerAction(`/movies/${id}`, actions.movie, [id, '', provider]).catch(() => null);
    }
    const stream = normalizeVidsrcPayload(payload);
    if (stream && await verifyHlsPlayable(stream.masterUrl, stream.headers)) {
      return setCached(cacheKey, stream);
    }
  }
  return null;
}

/**
 * Resolves a TV Episode stream in English via VidSrc (by TMDB ID, season, episode), verified playable.
 */
async function resolveTvEpisodeStream(tmdbId, season, episode) {
  const id = String(tmdbId || '').trim();
  const s = parseInt(season, 10) || 1;
  const e = parseInt(episode, 10) || 1;
  if (!/^\d+$/.test(id)) return null;
  const cacheKey = `vs_tv:${id}:${s}:${e}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  let actions = await getActionIds(false);
  for (const provider of ['auto', 'netmirror']) {
    let payload = await callServerAction(`/tv/${id}/${s}/${e}`, actions.tv, [id, s, e, '', provider]).catch(() => null);
    if (!payload && provider === 'auto') {
      actions = await getActionIds(true);
      payload = await callServerAction(`/tv/${id}/${s}/${e}`, actions.tv, [id, s, e, '', provider]).catch(() => null);
    }
    const stream = normalizeVidsrcPayload(payload);
    if (stream && await verifyHlsPlayable(stream.masterUrl, stream.headers)) {
      return setCached(cacheKey, stream);
    }
  }
  return null;
}

/**
 * Fetches exact TV seasons & episode counts from VidSrc /api/season-list (with fallback to TMDB count).
 */
async function getTvSeasons(tmdbId, fallbackSeasonCount = 0) {
  const id = String(tmdbId || '').trim();
  if (!/^\d+$/.test(id)) return [];
  const cacheKey = `vs_seasons:${id}`;
  const cached = getCached(cacheKey, SEASONS_TTL);
  if (cached) return cached;

  try {
    const { response } = await safeFetchPublic(`${VIDSRC_ORIGIN}/api/season-list?id=${encodeURIComponent(id)}&type=tv`, {
      headers: { 'User-Agent': UA, Accept: 'application/json', Referer: `${VIDSRC_ORIGIN}/` },
      signal: AbortSignal.timeout(7000)
    }, { allowHttp: false, maxRedirects: 3 });

    if (response.ok) {
      const json = await response.json();
      const rawSeasons = json?.data?.seasons;
      if (Array.isArray(rawSeasons) && rawSeasons.length > 0) {
        const seasons = [];
        for (let i = 0; i < rawSeasons.length; i++) {
          const rs = rawSeasons[i];
          const numMatch = String(rs.season || '').match(/\d+/);
          const sNum = numMatch ? parseInt(numMatch[0], 10) : (i + 1);
          const totalEp = Math.max(1, parseInt(rs.totalEpisodes, 10) || 1);
          const episodes = [];
          for (let ep = 1; ep <= totalEp; ep++) {
            episodes.push({ season: sNum, episode: ep, title: `Episode ${ep}` });
          }
          seasons.push({ season: sNum, episodes });
        }
        if (seasons.length > 0) return setCached(cacheKey, seasons);
      }
    }
  } catch {}

  const count = Math.max(1, parseInt(fallbackSeasonCount, 10) || 1);
  const fallback = [];
  for (let s = 1; s <= count; s++) {
    const episodes = [];
    for (let ep = 1; ep <= 10; ep++) {
      episodes.push({ season: s, episode: ep, title: `Episode ${ep}` });
    }
    fallback.push({ season: s, episodes });
  }
  return fallback;
}

/**
 * High-level discovery for VidSrc English parser (Movies & TV Series).
 */
async function getVidsrcDetails(movie) {
  const tmdbId = String(movie?.id || '').trim();
  if (!/^\d+$/.test(tmdbId)) return null;
  const isTv = !!(movie?.serial === 1 || movie?.type === 'tv' || (movie?.name && !movie?.title));

  if (isTv) {
    const seasons = await getTvSeasons(tmdbId, movie?.number_of_seasons || 1);
    if (!seasons.length) return null;
    return { isSeries: true, tmdbId, seasons };
  }

  const stream = await resolveMovieStream(tmdbId);
  if (!stream) return null;
  return { isSeries: false, tmdbId, stream };
}

module.exports = {
  getVidsrcDetails,
  resolveMovieStream,
  resolveTvEpisodeStream,
  getTvSeasons
};
