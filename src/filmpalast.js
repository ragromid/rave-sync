const { safeFetchPublic } = require('./netsec');

const FP_BASE = 'https://filmpalast.to';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const fpCache = new Map();
const DETAILS_TTL = 15 * 60 * 1000;
const STREAM_TTL = 10 * 60 * 1000;

function getCached(key, ttl) {
  const e = fpCache.get(key);
  if (e && Date.now() - e.time < ttl) return e.data;
  return null;
}

function setCached(key, data) {
  if (fpCache.size > 400) {
    const oldest = fpCache.keys().next().value;
    fpCache.delete(oldest);
  }
  fpCache.set(key, { time: Date.now(), data });
  return data;
}

function normalizeUrl(u, base = FP_BASE) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return base.replace(/\/+$/, '') + s;
  if (/^https?:\/\//i.test(s)) return s;
  return '';
}

function normTitle(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function slugifyTitle(str) {
  return normTitle(str).replace(/\s+/g, '-');
}

function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

/**
 * 7-step VOE <script type="application/json"> payload decoder:
 * ROT13 -> strip junk tokens -> base64 -> shift -3 -> reverse -> base64 -> JSON
 */
function decodeVoePayload(encoded) {
  if (!encoded || typeof encoded !== 'string') return null;
  try {
    let s = encoded.replace(/[a-zA-Z]/g, c => {
      const base = c <= 'Z' ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    for (const tok of ['@$', '^^', '~@', '%?', '*~', '!!', '#&']) {
      s = s.split(tok).join('');
    }
    s = Buffer.from(s, 'base64').toString('utf8');
    s = [...s].map(ch => String.fromCharCode(ch.charCodeAt(0) - 3)).join('');
    s = [...s].reverse().join('');
    s = Buffer.from(s, 'base64').toString('utf8');
    return JSON.parse(s);
  } catch {
    return null;
  }
}

async function fetchText(url, headers = {}, timeoutMs = 8000) {
  const { response, finalUrl } = await safeFetchPublic(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs)
  }, { allowHttp: true, maxRedirects: 5 });
  const text = await response.text();
  return { status: response.status, ok: response.ok, finalUrl, text };
}

/**
 * Extracts direct HLS/MP4 stream from a VIDARA embed (odysseusa.cc / vabiou.com / vidara.*)
 */
async function extractVidara(embedUrl) {
  const u = new URL(embedUrl);
  const m = u.pathname.match(/\/(?:e|v)\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const filecode = m[1];
  const apiUrl = `${u.origin}/api/stream`;

  const { response } = await safeFetchPublic(apiUrl, {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      'Content-Type': 'application/json',
      'Referer': embedUrl,
      'Origin': u.origin,
      'Accept': 'application/json'
    },
    body: JSON.stringify({ filecode }),
    signal: AbortSignal.timeout(8000)
  }, { allowHttp: false, maxRedirects: 3 });

  if (!response.ok) return null;
  const json = await response.json();
  const streamUrl = json?.streaming_url || json?.url || '';
  if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) return null;

  const subtitles = [];
  if (Array.isArray(json.subtitles)) {
    for (const sub of json.subtitles) {
      const subUrl = sub?.file_path || sub?.url || '';
      if (!subUrl || !/^https?:\/\//i.test(subUrl)) continue;
      const rawLang = String(sub.language || sub.lang || sub.label || json.default_sub_lang || 'Deutsch').trim();
      let lang = 'und';
      if (/german|deutsch|\bde\b|\bger\b/i.test(rawLang)) lang = 'de';
      else if (/english|englisch|\ben\b|\beng\b/i.test(rawLang)) lang = 'en';
      subtitles.push({
        label: rawLang || 'Deutsch',
        lang,
        url: subUrl,
        headers: { Referer: `${u.origin}/` }
      });
    }
  }

  return {
    masterUrl: streamUrl,
    streamType: /\.m3u8(\?|$)/i.test(streamUrl) ? 'hls' : 'mp4',
    headers: { Referer: `${u.origin}/`, Origin: u.origin },
    qualities: ['1080p'],
    subtitles,
    hoster: 'VIDARA'
  };
}

/**
 * Extracts direct HLS/MP4 stream from a VOE embed (voe.sx -> mirror -> 7-step JSON decode)
 */
async function extractVoe(embedUrl) {
  let res = await fetchText(embedUrl, { Referer: `${FP_BASE}/` }, 8000);
  if (!res.ok) return null;

  // Follow JS redirect if present
  const redirMatch = res.text.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i);
  if (redirMatch && redirMatch[1]) {
    res = await fetchText(redirMatch[1], { Referer: res.finalUrl || embedUrl }, 8000);
    if (!res.ok) return null;
  }

  const origin = new URL(res.finalUrl || embedUrl).origin;

  // Method A: Modern VOE <script type="application/json">["..."]</script>
  const jsonScripts = [...res.text.matchAll(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const js of jsonScripts) {
    try {
      const parsed = JSON.parse(js[1].trim());
      const payload = Array.isArray(parsed) ? parsed[0] : (typeof parsed === 'string' ? parsed : null);
      if (typeof payload === 'string' && payload.length > 30) {
        const decoded = decodeVoePayload(payload);
        const src = decoded?.source || decoded?.direct_access_url || '';
        if (src && /^https?:\/\//i.test(src)) {
          const subtitles = [];
          if (Array.isArray(decoded.captions)) {
            for (const c of decoded.captions) {
              const cu = normalizeUrl(c.file || c.url || '', origin);
              if (!cu) continue;
              const lbl = String(c.label || c.language || 'Deutsch').trim();
              let lang = 'und';
              if (/german|deutsch|\bde\b|\bger\b/i.test(lbl)) lang = 'de';
              else if (/english|englisch|\ben\b|\beng\b/i.test(lbl)) lang = 'en';
              subtitles.push({ label: lbl, lang, url: cu, headers: { Referer: `${origin}/` } });
            }
          }
          return {
            masterUrl: src,
            streamType: /\.m3u8(\?|$)/i.test(src) ? 'hls' : 'mp4',
            headers: { Referer: `${origin}/`, Origin: origin },
            qualities: ['1080p'],
            subtitles,
            hoster: 'VOE'
          };
        }
      }
    } catch {}
  }

  // Method B: Legacy VOE inline hls base64 or direct m3u8
  const hlsB64 = res.text.match(/['"]hls['"]\s*:\s*['"]([A-Za-z0-9+/=]{20,})['"]/i);
  if (hlsB64) {
    try {
      const dec = Buffer.from(hlsB64[1], 'base64').toString('utf8');
      if (/^https?:\/\//i.test(dec)) {
        return {
          masterUrl: dec,
          streamType: 'hls',
          headers: { Referer: `${origin}/`, Origin: origin },
          qualities: ['1080p'],
          subtitles: [],
          hoster: 'VOE'
        };
      }
    } catch {}
  }

  const directM3u8 = res.text.match(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/i);
  if (directM3u8) {
    return {
      masterUrl: directM3u8[0],
      streamType: 'hls',
      headers: { Referer: `${origin}/`, Origin: origin },
      qualities: ['1080p'],
      subtitles: [],
      hoster: 'VOE'
    };
  }

  return null;
}

/**
 * Extracts hoster links from a Filmpalast movie or episode page HTML.
 */
function parseFilmpalastHosts(html) {
  const hosts = [];
  const seen = new Set();
  const re = /class="hostName"[^>]*>([^<]+)<[\s\S]{0,450}?(?:data-player-url|href)="(https?:\/\/[^"]+)"/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const name = decodeHtmlEntities(m[1]);
    const url = decodeHtmlEntities(m[2]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    hosts.push({ name, url });
  }
  // Fallback: direct data-player-url attributes
  const re2 = /data-player-url="(https?:\/\/[^"]+)"/gi;
  while ((m = re2.exec(html)) !== null) {
    const url = decodeHtmlEntities(m[1]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    hosts.push({ name: new URL(url).hostname, url });
  }
  return hosts;
}

/**
 * Resolves a single Filmpalast movie or episode page to a playable German HLS/MP4 stream.
 */
async function resolvePageStream(pageUrl) {
  const normPage = normalizeUrl(pageUrl);
  if (!normPage) return null;
  const cacheKey = `fp_stream:${normPage}`;
  const cached = getCached(cacheKey, STREAM_TTL);
  if (cached) return cached;

  const page = await fetchText(normPage, { Referer: `${FP_BASE}/` }, 9000);
  if (!page.ok || !page.text) return null;

  const hosts = parseFilmpalastHosts(page.text);
  if (hosts.length === 0) return null;

  // Prioritize VIDARA (fast JSON POST + subtitles) -> VOE (7-step decode) -> others
  const priority = (h) => {
    const s = `${h.name} ${h.url}`.toLowerCase();
    if (/vidara|odysseusa|vabiou/.test(s)) return 10;
    if (/voe/.test(s)) return 8;
    return 1;
  };
  hosts.sort((a, b) => priority(b) - priority(a));

  for (const h of hosts) {
    const s = `${h.name} ${h.url}`.toLowerCase();
    try {
      let res = null;
      if (/vidara|odysseusa|vabiou/.test(s)) {
        res = await extractVidara(h.url);
      } else if (/voe/.test(s)) {
        res = await extractVoe(h.url);
      }
      if (res && res.masterUrl) {
        return setCached(cacheKey, res);
      }
    } catch {}
  }

  return null;
}

/**
 * Searches Filmpalast.to by title and returns scored stream page candidates.
 */
async function searchFilmpalast(query) {
  const q = String(query || '').trim();
  if (!q) return [];
  const url = `${FP_BASE}/search/title/${encodeURIComponent(q)}`;
  const res = await fetchText(url, { Referer: `${FP_BASE}/` }, 8000);
  if (!res.ok || !res.text) return [];

  const results = [];
  const seen = new Set();
  const re = /href="([^"]*\/stream\/([a-z0-9-]+))"[^>]*title="([^"]*)"/gi;
  let m;
  while ((m = re.exec(res.text)) !== null) {
    const fullUrl = normalizeUrl(m[1]);
    const slug = m[2].toLowerCase();
    const title = decodeHtmlEntities(m[3]);
    if (!fullUrl || seen.has(fullUrl)) continue;
    seen.add(fullUrl);
    results.push({ url: fullUrl, slug, title });
  }
  // Fallback anchor extraction without title attribute
  if (results.length === 0) {
    const re2 = /href="([^"]*\/stream\/([a-z0-9-]+))"/gi;
    while ((m = re2.exec(res.text)) !== null) {
      const fullUrl = normalizeUrl(m[1]);
      const slug = m[2].toLowerCase();
      if (!fullUrl || seen.has(fullUrl)) continue;
      seen.add(fullUrl);
      results.push({ url: fullUrl, slug, title: slug.replace(/-/g, ' ') });
    }
  }
  return results;
}

function pickBestFilmpalastMatch(results, movie, isTv) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const targets = [
    movie?.title,
    movie?.name,
    movie?.original_title,
    movie?.original_name
  ].filter(Boolean).map(normTitle).filter(Boolean);
  const targetSlugs = targets.map(t => t.replace(/\s+/g, '-'));

  let best = null;
  let bestScore = -999;

  for (const r of results) {
    const isEpSlug = /-s\d{1,2}e\d{1,2}(?:$|-)/i.test(r.slug);
    if (isTv && !isEpSlug) continue;
    if (!isTv && isEpSlug) continue;

    const cleanSlug = r.slug.replace(/-s\d{1,2}e\d{1,2}.*$/i, '').replace(/-\d+$/, '');
    const cleanTitle = normTitle(r.title.replace(/\s*S\d{1,2}E\d{1,2}.*$/i, ''));

    let score = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const ts = targetSlugs[i];
      if (cleanTitle === t || cleanSlug === ts) score = Math.max(score, 100);
      else if (cleanSlug.startsWith(ts) || ts.startsWith(cleanSlug)) score = Math.max(score, 72);
      else if (cleanTitle.includes(t) || t.includes(cleanTitle)) score = Math.max(score, 58);
      else {
        const words = t.split(' ').filter(w => w.length > 2);
        const hits = words.filter(w => cleanTitle.includes(w) || cleanSlug.includes(w)).length;
        if (words.length > 0 && hits > 0) {
          score = Math.max(score, Math.round((hits / words.length) * 52));
        }
      }
    }

    // Prefer S01E01 slightly when matching TV shows
    if (isTv && /-s0?1e0?1$/i.test(r.slug)) score += 6;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }

  return bestScore >= 40 ? best : null;
}

/**
 * Extracts all seasons & episodes of a series from a Filmpalast episode page.
 */
function parseFilmpalastSeriesEpisodes(html, baseSeriesSlug) {
  const epMap = new Map(); // "S:E" -> { season, episode, url }
  const escaped = baseSeriesSlug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`href="([^"]*\\/stream\\/${escaped}-s(\\d{1,2})e(\\d{1,2})[^"]*)"`, 'gi');
  let m;
  while ((m = re.exec(html)) !== null) {
    const url = normalizeUrl(m[1]);
    const s = parseInt(m[2], 10);
    const e = parseInt(m[3], 10);
    if (!url || !s || !e) continue;
    const key = `${s}:${e}`;
    if (!epMap.has(key)) {
      epMap.set(key, { season: s, episode: e, title: `Folge ${e}`, url });
    }
  }

  const seasonMap = new Map();
  for (const ep of epMap.values()) {
    if (!seasonMap.has(ep.season)) seasonMap.set(ep.season, []);
    seasonMap.get(ep.season).push(ep);
  }

  return [...seasonMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season, episodes]) => ({
      season,
      episodes: episodes.sort((a, b) => a.episode - b.episode)
    }));
}

/**
 * Discovers German movie stream or TV series seasons/episodes on Filmpalast.to
 */
async function getFilmpalastDetails(movie) {
  const isTv = !!(movie?.serial === 1 || movie?.type === 'tv' || (movie?.name && !movie?.title));
  const cacheKey = `fp_det:${isTv ? 'tv' : 'm'}:${movie?.id || ''}:${movie?.title || movie?.name || ''}`;
  const cached = getCached(cacheKey, DETAILS_TTL);
  if (cached) return cached;

  const queries = [];
  const pushQ = (s) => {
    const v = String(s || '').trim();
    if (v && !queries.includes(v)) queries.push(v);
  };
  pushQ(movie?.title || movie?.name);
  pushQ(movie?.original_title || movie?.original_name);
  // Shortened query before colon (e.g. "Dune: Part Two" -> "Dune")
  const rawMain = String(movie?.title || movie?.name || movie?.original_title || '').split(/[:\-–—]/)[0].trim();
  if (rawMain.length >= 3) pushQ(rawMain);

  let match = null;
  for (const q of queries) {
    try {
      const results = await searchFilmpalast(q);
      match = pickBestFilmpalastMatch(results, movie, isTv);
      if (match) break;
    } catch {}
  }

  // Direct slug probe fallback for clean titles (e.g. breaking-bad-s01e01 or inception)
  if (!match) {
    const slugs = [movie?.title || movie?.name, movie?.original_title || movie?.original_name]
      .filter(Boolean)
      .map(slugifyTitle)
      .filter(Boolean);
    for (const sl of [...new Set(slugs)]) {
      const probeUrl = isTv ? `${FP_BASE}/stream/${sl}-s01e01` : `${FP_BASE}/stream/${sl}`;
      try {
        const pr = await fetchText(probeUrl, { Referer: `${FP_BASE}/` }, 6000);
        if (pr.ok && pr.text && /class="hostName"/i.test(pr.text)) {
          match = { url: probeUrl, slug: isTv ? `${sl}-s01e01` : sl, title: movie?.title || movie?.name || sl };
          break;
        }
      } catch {}
    }
  }

  if (!match) return null;

  if (isTv) {
    const baseSeriesSlug = match.slug.replace(/-s\d{1,2}e\d{1,2}.*$/i, '');
    const page = await fetchText(match.url, { Referer: `${FP_BASE}/` }, 9000);
    if (!page.ok || !page.text) return null;
    const seasons = parseFilmpalastSeriesEpisodes(page.text, baseSeriesSlug);
    if (seasons.length === 0) {
      // Fallback to at least the matched episode
      const seM = match.slug.match(/-s(\d{1,2})e(\d{1,2})/i);
      const sNum = seM ? parseInt(seM[1], 10) : 1;
      const eNum = seM ? parseInt(seM[2], 10) : 1;
      seasons.push({
        season: sNum,
        episodes: [{ season: sNum, episode: eNum, title: `Folge ${eNum}`, url: match.url }]
      });
    }
    return setCached(cacheKey, {
      isSeries: true,
      pageUrl: match.url,
      seasons
    });
  }

  // Movie: resolve playable German stream immediately
  const stream = await resolvePageStream(match.url);
  if (!stream || !stream.masterUrl) return null;

  return setCached(cacheKey, {
    isSeries: false,
    pageUrl: match.url,
    stream
  });
}

module.exports = {
  getFilmpalastDetails,
  resolvePageStream,
  decodeVoePayload
};
