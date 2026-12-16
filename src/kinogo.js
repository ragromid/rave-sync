const { safeFetchPublic } = require('./netsec');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Verified mirror order: kinogo.uk returns 200 OK directly from Oracle Cloud without Cloudflare challenge
const KINOGO_MIRRORS = [
  'https://kinogo.uk',
  'https://kinogo.biz',
  'https://kinogo.film'
];

const EMBED_DOMAINS = [
  'api.embf.net',
  'api.datavex.ws'
];

// Aggressive ad-domain / ad-path blocklist for zero-ad playback
const AD_URL_RE = /(?:1xbet|1xstavka|mostbet|melbet|fonbet|parimatch|betwinner|betboom|pin-?up|vulkan|vulcan|azino|vavada|joycasino|casino|doubleclick|googlesyndication|googleadservices|adfox|mgid|marketgid|exoclick|popads|popcash|bidgear|adriver|reklama|preroll|midroll|postroll|adserv|vast\.xml|vmap|yastatic\.net\/pcode|an\.yandex\.ru|\/ads\/|\/ad_|\/promo\/|\/banner|adv\.|ads\.)/i;

const CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE = 300;
const kinogoCache = new Map();

function getCached(key) {
  const entry = kinogoCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    kinogoCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (kinogoCache.size >= MAX_CACHE) {
    const oldest = kinogoCache.keys().next().value;
    if (oldest) kinogoCache.delete(oldest);
  }
  kinogoCache.set(key, { at: Date.now(), data });
  return data;
}

function isAdUrl(urlStr) {
  if (!urlStr) return false;
  return AD_URL_RE.test(String(urlStr));
}

/**
 * Strict HLS M3U8 Ad-Blocker:
 * 1. Strips #EXT-X-CUE-OUT / #EXT-X-CUE-IN / #EXT-X-DATERANGE / #EXT-X-SCTE35 ad markers.
 * 2. Strips any segment whose URI matches AD_URL_RE.
 * 3. Strips injected short discontinuity ad-breaks (<= 45s bumpers/pre-rolls/mid-rolls)
 *    when the playlist contains a main content block (> 180s).
 */
function stripAdsFromM3u8(m3u8Text, baseUrlStr = '') {
  const raw = String(m3u8Text || '');
  if (!raw.trim().startsWith('#EXTM3U')) return raw;

  // Master playlist: filter any ad-domain variants/media lines
  if (raw.includes('#EXT-X-STREAM-INF')) {
    const lines = raw.split(/\r?\n/);
    const out = [];
    let skipNextUri = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^#EXT-X-(?:CUE-OUT|CUE-IN|DATERANGE|SCTE35|OATCLS-SCTE35)/i.test(trimmed)) continue;
      if (trimmed.startsWith('#EXT-X-MEDIA:')) {
        const uriM = trimmed.match(/URI="([^"]+)"/i);
        if (uriM && isAdUrl(uriM[1])) continue;
      }
      if (trimmed.startsWith('#EXT-X-STREAM-INF:')) {
        const nextLine = (lines[i + 1] || '').trim();
        if (nextLine && !nextLine.startsWith('#') && isAdUrl(nextLine)) {
          skipNextUri = true;
          continue;
        }
      }
      if (skipNextUri && !trimmed.startsWith('#')) {
        skipNextUri = false;
        continue;
      }
      out.push(line);
    }
    return out.join('\n');
  }

  // Media playlist: parse header + discontinuity-separated segment groups
  const lines = raw.split(/\r?\n/);
  const header = [];
  const footer = [];
  const groups = [{ segments: [], totalDur: 0, hasAd: false }];
  let inSegments = false;
  let pendingMeta = [];
  let inCueAd = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^#EXT-X-CUE-OUT/i.test(trimmed)) {
      inCueAd = true;
      continue;
    }
    if (/^#EXT-X-CUE-IN/i.test(trimmed)) {
      inCueAd = false;
      continue;
    }
    if (/^#EXT-X-(?:DATERANGE|SCTE35|OATCLS-SCTE35|CUE-OUT-CONT)/i.test(trimmed)) {
      continue;
    }
    if (trimmed === '#EXT-X-ENDLIST') {
      footer.push(trimmed);
      continue;
    }
    if (trimmed === '#EXT-X-DISCONTINUITY') {
      inSegments = true;
      const last = groups[groups.length - 1];
      if (last.segments.length > 0 || last.hasAd) {
        groups.push({ segments: [], totalDur: 0, hasAd: false });
      }
      continue;
    }

    if (!inSegments && !trimmed.startsWith('#EXTINF:') && !trimmed.startsWith('#EXT-X-KEY:') && !trimmed.startsWith('#EXT-X-BYTERANGE:')) {
      header.push(line);
      continue;
    }

    inSegments = true;
    if (trimmed.startsWith('#')) {
      pendingMeta.push(line);
    } else {
      let fullUri = trimmed;
      try {
        if (baseUrlStr) fullUri = new URL(trimmed, baseUrlStr).toString();
      } catch {}
      const durLine = pendingMeta.find(l => l.trim().startsWith('#EXTINF:'));
      const dur = durLine ? (parseFloat(durLine.replace(/^#EXTINF:\s*/i, '')) || 0) : 0;
      const bad = inCueAd || isAdUrl(fullUri) || isAdUrl(trimmed);
      const grp = groups[groups.length - 1];
      if (bad) {
        grp.hasAd = true;
      } else {
        grp.segments.push({ meta: pendingMeta, uri: line, dur });
        grp.totalDur += dur;
      }
      pendingMeta = [];
    }
  }

  const totalMainDur = groups.reduce((acc, g) => acc + (g.totalDur > 90 ? g.totalDur : 0), 0);
  const keptGroups = groups.filter((g) => {
    if (g.segments.length === 0) return false;
    // Never drop main content blocks (> 90s) even if an inline CUE-OUT ad inside them was already stripped;
    // drop short injected discontinuity ad bumpers (<= 45s) when main content (> 3 min) is present.
    if (groups.length > 1 && totalMainDur > 180 && g.totalDur <= 45) {
      return false;
    }
    return true;
  });

  const finalGroups = keptGroups.length > 0 ? keptGroups : groups.filter(g => g.segments.length > 0);
  const out = [...header];
  finalGroups.forEach((g, gi) => {
    if (gi > 0) out.push('#EXT-X-DISCONTINUITY');
    for (const seg of g.segments) {
      out.push(...seg.meta, seg.uri);
    }
  });
  out.push(...footer);
  return out.join('\n');
}

function resolutionToQualityLabel(width, height) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (w >= 3200 || h >= 1900) return '2160p';
  if (w >= 2300 || h >= 1300) return '1440p';
  if (w >= 1750 || h >= 980) return '1080p';
  if (w >= 1150 || h >= 660) return '720p';
  if (w >= 780 || h >= 440) return '480p';
  if (w >= 540 || h >= 300) return '360p';
  if (h > 0) return `${h}p`;
  return 'Auto';
}

/**
 * Extracts available quality labels (e.g. ['1080p', '720p', '360p']) from an HLS master playlist.
 */
function extractQualitiesFromMasterM3u8(m3u8Text) {
  const found = new Set();
  for (const line of String(m3u8Text || '').split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const rm = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    if (rm) {
      found.add(resolutionToQualityLabel(rm[1], rm[2]));
    }
  }
  return [...found];
}

/**
 * Filters an HLS master playlist to keep only #EXT-X-STREAM-INF variants matching targetQuality (e.g. '720p'),
 * preserving all #EXT-X-MEDIA audio/subtitle tracks so Safari/iOS native HLS switches quality with audio intact.
 */
function filterQualityInMasterM3u8(m3u8Text, targetQuality) {
  const target = String(targetQuality || '').trim().toLowerCase();
  if (!target || target === 'авто' || target === 'auto' || target === 'auto hd') return m3u8Text;
  const raw = String(m3u8Text || '');
  if (!raw.includes('#EXT-X-STREAM-INF:')) return raw;

  const lines = raw.split(/\r?\n/);
  const out = [];
  let matchedCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const rm = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      const lbl = rm ? resolutionToQualityLabel(rm[1], rm[2]).toLowerCase() : '';
      const isPrimaryAudio = !/failover-audio/i.test(line);
      if (lbl === target && isPrimaryAudio) {
        out.push(line);
        if (i + 1 < lines.length) out.push(lines[i + 1]);
        matchedCount++;
      }
      i++; // skip URI line
      continue;
    }
    out.push(line);
  }
  return matchedCount > 0 ? out.join('\n') : raw;
}

/**
 * Rewrites #EXT-X-MEDIA:TYPE=AUDIO DEFAULT/AUTOSELECT flags in an HLS master playlist
 * so the selected audioIdx plays immediately in every browser & Smart TV.
 */
function selectAudioTrackInMasterM3u8(m3u8Text, audioIdx) {
  const idx = parseInt(audioIdx, 10);
  if (!Number.isInteger(idx) || idx < 0) return m3u8Text;
  const lines = String(m3u8Text || '').split(/\r?\n/);
  let audioSeen = 0;
  let totalAudio = 0;
  for (const l of lines) {
    if (/^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(l.trim())) totalAudio++;
  }
  if (totalAudio === 0 || idx >= totalAudio) return m3u8Text;

  return lines.map((line) => {
    if (!/^#EXT-X-MEDIA:.*TYPE=AUDIO/i.test(line.trim())) return line;
    const isTarget = audioSeen === idx;
    audioSeen++;
    let next = line
      .replace(/DEFAULT=(?:YES|NO)/gi, `DEFAULT=${isTarget ? 'YES' : 'NO'}`)
      .replace(/AUTOSELECT=(?:YES|NO)/gi, `AUTOSELECT=${isTarget ? 'YES' : 'NO'}`);
    if (!/DEFAULT=/i.test(next)) next += `,DEFAULT=${isTarget ? 'YES' : 'NO'}`;
    if (!/AUTOSELECT=/i.test(next)) next += `,AUTOSELECT=${isTarget ? 'YES' : 'NO'}`;
    return next;
  }).join('\n');
}

function normTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^a-zа-я0-9\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&laquo;|&raquo;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function scoreCandidate(candTitle, candUrl, movie) {
  const targetRu = normTitle(movie?.title || movie?.name || '');
  const targetEn = normTitle(movie?.original_title || movie?.original_name || '');
  const targetYear = String(movie?.year || (movie?.release_date || movie?.first_air_date || '').slice(0, 4) || '');
  const isTv = movie?.serial === 1 || movie?.type === 'tv' || !!movie?.name;

  const ct = normTitle(candTitle);
  const cu = String(candUrl || '').toLowerCase();
  let score = 0;

  if (targetRu && ct === targetRu) score += 120;
  else if (targetRu && ct.startsWith(targetRu)) score += 80;
  else if (targetRu && ct.includes(targetRu)) score += 55;

  if (targetEn && ct === targetEn) score += 100;
  else if (targetEn && ct.includes(targetEn)) score += 50;

  // Token overlap
  const targetWords = targetRu.split(' ').filter(w => w.length >= 2);
  if (targetWords.length) {
    const matched = targetWords.filter(w => ct.includes(w)).length;
    score += Math.round((matched / targetWords.length) * 40);
  }

  if (targetYear && (ct.includes(targetYear) || cu.includes(targetYear))) {
    score += 35;
  }

  // Penalize mini-episodes / behind-the-scenes / trailers unless requested
  if (/мини-?эпизод|наука|о фильме|трейлер|тизер|фильм о/i.test(candTitle) && !/наука|мини/i.test(targetRu)) {
    score -= 60;
  }

  // Bonus for matching serial vs movie
  const looksSerial = /сериал|сезон|serial/i.test(candTitle) || /serial/i.test(cu);
  if (isTv && looksSerial) score += 25;
  if (!isTv && looksSerial) score -= 20;

  return score;
}

/**
 * Search KinoGo mirrors via DLE POST /index.php?do=search
 */
async function searchKinogoOnMirror(mirror, query, movie) {
  const searchUrl = `${mirror}/index.php?do=search`;
  const { response: res } = await safeFetchPublic(searchUrl, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': `${mirror}/`,
      'Origin': mirror
    },
    body: `do=search&subaction=search&story=${encodeURIComponent(query)}`,
    signal: AbortSignal.timeout(7500)
  }, { allowHttp: false, maxRedirects: 3 });

  if (!res.ok) return [];
  const html = await res.text();
  if (/Just a moment|cf-browser-verification|challenges\.cloudflare/i.test(html)) {
    return [];
  }

  const seen = new Set();
  const candidates = [];
  // Match anchor tags pointing to movie/series pages: /12345-slug.html
  const linkRe = /<a[^>]+href=["']((?:https?:\/\/[^"']+)?\/\d+-[^"']+\.html)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) !== null) {
    const rawHref = m[1];
    const fullUrl = rawHref.startsWith('http') ? rawHref : `${mirror}${rawHref}`;
    const anchorText = stripTags(m[2]);
    if (!anchorText || anchorText.length < 2 || /^(смотреть|подробнее|далее)$/i.test(anchorText)) continue;
    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);
    candidates.push({
      url: fullUrl,
      title: anchorText,
      mirror,
      score: scoreCandidate(anchorText, fullUrl, movie)
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Extract clean embed URL (api.embf.net / api.datavex.ws) from a KinoGo movie page
 */
async function extractEmbedUrlFromPage(pageUrl, mirror) {
  const { response: res } = await safeFetchPublic(pageUrl, {
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Referer': `${mirror}/`
    },
    signal: AbortSignal.timeout(7500)
  }, { allowHttp: false, maxRedirects: 3 });

  if (!res.ok) return null;
  const html = await res.text();

  // Prefer direct Collaps/Datavex/Embf player URLs that contain clean multi-audio HLS makePlayer()
  const embedMatches = [
    ...html.matchAll(/(?:https?:)?\/\/(?:api\.embf\.net|api\.datavex\.ws)\/embed\/(?:movie|serial|kp|imdb)\/[^"'\\\s<>]+/gi)
  ].map(x => {
    const u = x[0].replace(/&amp;/g, '&');
    return u.startsWith('//') ? `https:${u}` : u;
  });

  if (embedMatches.length > 0) {
    return embedMatches[0];
  }
  return null;
}

/**
 * Safely extract balanced JSON/JS object literal from makePlayer({...}) without eval()
 */
function parseMakePlayerPayload(html) {
  const idx = html.indexOf('makePlayer(');
  if (idx === -1) return null;
  const slice = html.slice(idx);

  const result = {
    title: '',
    isSeries: false,
    source: null,
    seasons: []
  };

  const titleM = slice.match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (titleM) {
    try { result.title = JSON.parse(`"${titleM[1]}"`); } catch { result.title = titleM[1]; }
  }

  // Case 1: TV Series — `seasons: [...]` JSON array inside playlist
  const seasonsIdx = slice.indexOf('seasons:');
  if (seasonsIdx !== -1) {
    const arrStart = slice.indexOf('[', seasonsIdx);
    if (arrStart !== -1) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let arrEnd = -1;
      for (let i = arrStart; i < slice.length; i++) {
        const ch = slice[i];
        if (esc) { esc = false; continue; }
        if (ch === '\\' && inStr) { esc = true; continue; }
        if (ch === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (ch === '[') depth++;
        else if (ch === ']') {
          depth--;
          if (depth === 0) { arrEnd = i; break; }
        }
      }
      if (arrEnd !== -1) {
        try {
          const parsedSeasons = JSON.parse(slice.slice(arrStart, arrEnd + 1));
          if (Array.isArray(parsedSeasons) && parsedSeasons.length > 0) {
            result.isSeries = true;
            result.seasons = parsedSeasons;
            return result;
          }
        } catch {}
      }
    }
  }

  // Case 2: Movie — `source: { hls: "...", audio: {...}, cc: [...] }`
  const hlsM = slice.match(/\bhls\s*:\s*"((?:\\.|[^"\\])*)"/);
  if (hlsM && hlsM[1]) {
    let hlsUrl = hlsM[1];
    try { hlsUrl = JSON.parse(`"${hlsM[1]}"`); } catch {}
    if (isAdUrl(hlsUrl)) return null;

    let audioNames = ['Русский'];
    const audioM = slice.match(/\baudio\s*:\s*(\{[^\n]+\})/);
    if (audioM) {
      try {
        const audioObj = JSON.parse(audioM[1]);
        if (Array.isArray(audioObj.names) && audioObj.names.length > 0) {
          audioNames = audioObj.names.map(n => String(n || '').trim() || 'Озвучка');
        }
      } catch {}
    }

    let cc = [];
    const ccM = slice.match(/\bcc\s*:\s*(\[[\s\S]*?\])\s*(?:,|\n|\})/);
    if (ccM) {
      try {
        const parsedCc = JSON.parse(ccM[1]);
        if (Array.isArray(parsedCc)) {
          cc = parsedCc
            .filter(s => s && s.url && !isAdUrl(s.url))
            .map(s => ({ label: s.name || s.lang || 'Субтитры', url: s.url }));
        }
      } catch {}
    }

    result.source = {
      hls: hlsUrl,
      audioNames,
      cc
    };
    return result;
  }

  return null;
}

async function fetchEmbedMakePlayer(embedUrl, referer = 'https://kinogo.uk/') {
  const { response: res, finalUrl } = await safeFetchPublic(embedUrl, {
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'ru-RU,ru;q=0.9',
      'Referer': referer
    },
    signal: AbortSignal.timeout(8000)
  }, { allowHttp: false, maxRedirects: 4 });

  if (!res.ok) return null;
  const html = await res.text();
  const parsed = parseMakePlayerPayload(html);
  if (!parsed) return null;

  let origin = 'https://api.embf.net';
  try { origin = new URL(finalUrl || embedUrl).origin; } catch {}

  parsed.embedUrl = finalUrl || embedUrl;
  parsed.headers = {
    'Referer': `${origin}/`,
    'Origin': origin,
    'User-Agent': UA
  };
  return parsed;
}

/**
 * Main KinoGo resolver for a movie/TV series.
 * Returns normalized player data (direct clean HLS streams, multi-audio voices, seasons, episodes, subtitles).
 */
async function getKinogoDetails(movie) {
  const titleRu = String(movie?.title || movie?.name || '').trim();
  const titleEn = String(movie?.original_title || movie?.original_name || '').trim();
  const kpId = movie?.kinopoisk_id && String(movie.kinopoisk_id) !== '0' ? String(movie.kinopoisk_id) : '';
  const imdbId = movie?.imdb_id ? String(movie.imdb_id) : '';
  const isTv = movie?.serial === 1 || movie?.type === 'tv' || !!movie?.name;

  const cacheKey = `kg:${isTv ? 'tv' : 'm'}:${kpId || imdbId || normTitle(titleRu)}:${movie?.year || ''}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // Fast path 1: direct embed lookup by Kinopoisk ID or IMDb ID (zero HTML scraping needed when available!)
  const directEmbedUrls = [];
  if (kpId) {
    for (const dom of EMBED_DOMAINS) directEmbedUrls.push(`https://${dom}/embed/kp/${encodeURIComponent(kpId)}`);
  }
  if (imdbId) {
    for (const dom of EMBED_DOMAINS) directEmbedUrls.push(`https://${dom}/embed/imdb/${encodeURIComponent(imdbId)}`);
  }

  for (const eu of directEmbedUrls) {
    try {
      const parsed = await fetchEmbedMakePlayer(eu, 'https://kinogo.uk/');
      if (parsed && (parsed.source?.hls || parsed.seasons?.length > 0)) {
        return setCached(cacheKey, parsed);
      }
    } catch {}
  }

  // Path 2: Search KinoGo mirrors (kinogo.uk -> kinogo.biz -> kinogo.film)
  const queries = [];
  if (titleRu) queries.push(titleRu);
  const noYo = titleRu.replace(/ё/g, 'е').replace(/Ё/g, 'Е');
  if (noYo && noYo !== titleRu) queries.push(noYo);
  if (titleEn && normTitle(titleEn) !== normTitle(titleRu)) queries.push(titleEn);

  const { verifyTitleMatch } = require('./verify');
  for (const mirror of KINOGO_MIRRORS) {
    for (const q of queries) {
      try {
        const results = await searchKinogoOnMirror(mirror, q, movie);
        const top = results
          .filter(r => r.score >= 30 && verifyTitleMatch({
            title: r.title || '',
            year: r.year || ''
          }, movie, { ignoreType: true }).ok)
          .slice(0, 2);
        for (const cand of top) {
          const embedUrl = await extractEmbedUrlFromPage(cand.url, mirror);
          if (!embedUrl) continue;
          const parsed = await fetchEmbedMakePlayer(embedUrl, `${mirror}/`);
          if (parsed && (parsed.source?.hls || parsed.seasons?.length > 0)) {
            return setCached(cacheKey, parsed);
          }
        }
      } catch {}
    }
  }

  return null;
}

module.exports = {
  getKinogoDetails,
  fetchEmbedMakePlayer,
  isAdUrl,
  stripAdsFromM3u8,
  selectAudioTrackInMasterM3u8,
  extractQualitiesFromMasterM3u8,
  filterQualityInMasterM3u8,
  resolutionToQualityLabel
};
