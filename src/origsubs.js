const zlib = require('zlib');
const { safeFetchPublic } = require('./netsec');
const filmcehennemi = require('./filmcehennemi');
const vidsrc = require('./vidsrc');
const rezka = require('./rezka');
const kinogo = require('./kinogo');

const SUPPORTED_SUB_LANGS = new Set(['ru', 'tr', 'de', 'en']);
function normalizeSubLang(lang) {
  const s = String(lang || 'ru').toLowerCase().trim();
  return SUPPORTED_SUB_LANGS.has(s) ? s : 'ru';
}

const OS_REST_UA = 'TemporaryUserAgent';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const origCache = new Map();
const SUB_CACHE_TTL = 6 * 60 * 60 * 1000;
const DETAILS_CACHE_TTL = 15 * 60 * 1000;

function getCached(key, ttl) {
  const entry = origCache.get(key);
  if (entry && Date.now() - entry.time < ttl) return entry.data;
  return null;
}

function setCached(key, data) {
  if (origCache.size > 500) {
    const oldest = origCache.keys().next().value;
    origCache.delete(oldest);
  }
  origCache.set(key, { time: Date.now(), data });
  return data;
}

// Spam/ad cue lines injected by free subtitle portals
const SUB_AD_LINE_RE = /opensubtitles\.(?:org|com)|(?:get|try)ray\.app|osdb\.link|watch online movies and series for free|advertise your product|support us and become vip|устали искать субтитры|ray создает их мгновенно|нажмите воспроизведение\.?\s*субтитры появятся|200\+\s*языков\.?\s*одно приложение|press play\.?\s*subtitles appear|subscene\.com|yifysubtitles|addic7ed\.com|titlovi\.com|turkcealtyazi\.org|alt(?:yazi)?\.org/i;

function normalizeEncodingName(enc, langHint = '') {
  const s = String(enc || '').toLowerCase().trim();
  if (s.includes('1251') || s.includes('cyrillic')) return 'windows-1251';
  if (s.includes('1254') || s.includes('8859-9') || s.includes('turkish')) return 'windows-1254';
  if (s.includes('1252') || s.includes('8859-1')) return 'windows-1252';
  if (s.includes('utf-16le')) return 'utf-16le';
  if (s.includes('utf-16be')) return 'utf-16be';
  if (s.includes('utf-8') || s.includes('utf8')) return 'utf-8';
  if (langHint === 'ru') return 'windows-1251';
  if (langHint === 'tr') return 'windows-1254';
  if (langHint === 'de') return 'windows-1252';
  return 'utf-8';
}

/**
 * Unzips optional gzip buffer, decodes CP1251/CP1254/UTF-8 cleanly, strips subtitle spam ads,
 * and converts SRT -> clean WebVTT.
 */
function decodeAndConvertSubtitle(rawBuf, encodingHint = '', langHint = '') {
  let buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf || '');
  if (!buf.length) return 'WEBVTT\n\n';

  // Auto-gunzip OpenSubtitles .gz subtitle downloads
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      buf = zlib.gunzipSync(buf);
    } catch {}
  }

  let text = '';
  const hinted = normalizeEncodingName(encodingHint, '');
  if (encodingHint && hinted !== 'utf-8') {
    try {
      text = new TextDecoder(hinted).decode(buf);
    } catch {
      text = buf.toString('utf8');
    }
  } else {
    text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    // If UTF-8 produced replacement glyphs, retry with language-appropriate Windows codepage
    if (text.includes('\uFFFD')) {
      const fb = normalizeEncodingName('', langHint || 'ru');
      try {
        const alt = new TextDecoder(fb).decode(buf);
        if (!alt.includes('\uFFFD')) text = alt;
      } catch {}
    }
  }

  let clean = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!clean) return 'WEBVTT\n\n';

  const isVtt = /^WEBVTT\b/i.test(clean);
  const blocks = clean.split(/\n{2,}/);
  const out = ['WEBVTT', ''];

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd());
    if (!lines.length) continue;
    if (isVtt && /^WEBVTT\b/i.test(lines[0].trim())) continue;
    if (isVtt && /^(?:NOTE|STYLE|REGION)\b/i.test(lines[0].trim())) continue;

    let startIdx = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines.length > 1 && lines[1].includes('-->')) {
      startIdx = 1;
    }
    const timeLine = lines[startIdx];
    if (!timeLine || !timeLine.includes('-->')) continue;

    const vttTime = timeLine.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    const cueLines = lines.slice(startIdx + 1).filter(l => l.trim().length > 0);
    if (!cueLines.length) continue;

    // Strip promotional ad cues injected by subtitle portals
    const joined = cueLines.join(' ');
    if (SUB_AD_LINE_RE.test(joined)) continue;

    out.push(vttTime, ...cueLines, '');
  }
  return out.join('\n');
}

function scoreSubtitleMeta(nameStr, fpsMilli, downloads = 0) {
  const name = String(nameStr || '').toLowerCase();
  let sc = 0;
  if (/bluray|bdrip|brrip|bdremux|web-?dl|webrip|1080p|2160p|720p/i.test(name)) sc += 30;
  if (/hdtv|dvdrip|netflix|amzn|dsnp|atvp|hmax/i.test(name)) sc += 16;
  if (/\b(?:cam|hdcam|ts|telesync|tc|workprint|r5)\b/i.test(name)) sc -= 45;
  if (Number(fpsMilli) === 23976 || Number(fpsMilli) === 24000) sc += 8;
  sc += Math.min(18, Math.log2(Math.max(1, Number(downloads) || 1)) * 2.2);
  return sc;
}

/**
 * Fetches subtitles from OpenSubtitles Legacy REST API for a specific 3-letter language ('rus', 'tur', 'eng').
 */
async function fetchOpenSubtitlesRest(imdbId, season, episode, iso3) {
  const numericImdb = String(imdbId || '').replace(/^tt/i, '').trim();
  if (!/^\d{5,}$/.test(numericImdb)) return [];
  const s = parseInt(season, 10) || 0;
  const e = parseInt(episode, 10) || 0;
  const cacheKey = `osrest:${numericImdb}:${s}:${e}:${iso3}`;
  const cached = getCached(cacheKey, SUB_CACHE_TTL);
  if (cached) return cached;

  try {
    // OpenSubtitles REST requires alphabetically sorted path segments!
    const segs = [];
    if (s > 0 && e > 0) segs.push(`episode-${e}`);
    segs.push(`imdbid-${numericImdb}`);
    if (s > 0 && e > 0) segs.push(`season-${s}`);
    segs.push(`sublanguageid-${iso3}`);
    const url = `https://rest.opensubtitles.org/search/${segs.join('/')}`;

    const { response } = await safeFetchPublic(url, {
      headers: { 'User-Agent': OS_REST_UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    }, { allowHttp: false, maxRedirects: 3 });

    if (!response.ok) return setCached(cacheKey, []);
    const list = await response.json();
    if (!Array.isArray(list) || list.length === 0) return setCached(cacheKey, []);

    const srtOnly = list.filter(x =>
      x && x.SubDownloadLink &&
      /^srt$/i.test(String(x.SubFormat || 'srt')) &&
      (!s || !e || (Number(x.SeriesSeason) === s && Number(x.SeriesEpisode) === e) || !Number(x.SeriesSeason))
    );
    const pool = srtOnly.length > 0 ? srtOnly : list.filter(x => x && x.SubDownloadLink && !/\.sub$/i.test(x.SubFileName || ''));

    pool.sort((a, b) =>
      scoreSubtitleMeta(`${b.SubFileName} ${b.MovieReleaseName}`, Number(b.MovieFPS) * 1000, b.SubDownloadsCnt) -
      scoreSubtitleMeta(`${a.SubFileName} ${a.MovieReleaseName}`, Number(a.MovieFPS) * 1000, a.SubDownloadsCnt)
    );

    const lang2 = iso3 === 'rus' ? 'ru' : (iso3 === 'tur' ? 'tr' : (iso3 === 'ger' || iso3 === 'deu' ? 'de' : 'en'));
    const langLabel = iso3 === 'rus' ? 'Русские' : (iso3 === 'tur' ? 'Türkçe' : (iso3 === 'ger' || iso3 === 'deu' ? 'Deutsch' : 'English'));

    const picked = pool.slice(0, 2).map((sub, idx) => ({
      label: idx === 0 ? `${langLabel} (OpenSubtitles)` : `${langLabel} (OpenSubtitles #${idx + 1})`,
      lang: lang2,
      forced: false,
      encoding: normalizeEncodingName(sub.SubEncoding, lang2),
      url: String(sub.SubDownloadLink)
    }));
    return setCached(cacheKey, picked);
  } catch {
    return [];
  }
}

/**
 * Fetches UTF-8 subtitles from OpenSubtitles v3 Stremio mirror (all languages in 1 call).
 */
async function fetchOpenSubtitlesV3(imdbId, season, episode) {
  const cleanImdb = String(imdbId || '').trim();
  if (!/^tt\d{6,}$/i.test(cleanImdb)) return [];
  const s = parseInt(season, 10) || 0;
  const e = parseInt(episode, 10) || 0;
  const cacheKey = `osv3_all:${cleanImdb}:${s}:${e}`;
  const cached = getCached(cacheKey, SUB_CACHE_TTL);
  if (cached) return cached;

  try {
    const apiPath = (s > 0 && e > 0)
      ? `series/${encodeURIComponent(cleanImdb)}:${s}:${e}.json`
      : `movie/${encodeURIComponent(cleanImdb)}.json`;
    const { response } = await safeFetchPublic(`https://opensubtitles-v3.strem.io/subtitles/${apiPath}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(4500)
    }, { allowHttp: false, maxRedirects: 3 });

    if (!response.ok) return setCached(cacheKey, []);
    const json = await response.json();
    const list = Array.isArray(json?.subtitles) ? json.subtitles : [];
    const results = [];

    for (const [isoList, lang2, label] of [
      [['rus'], 'ru', 'Русские'],
      [['tur'], 'tr', 'Türkçe'],
      [['ger', 'deu'], 'de', 'Deutsch'],
      [['eng'], 'en', 'English']
    ]) {
      const matched = list.filter(x => x && x.url && isoList.includes(String(x.lang || '').toLowerCase()));
      if (!matched.length) continue;
      matched.sort((a, b) =>
        scoreSubtitleMeta(`${b.subtitleFileName} ${b.movieReleaseName}`, b.fpsMilli, 0) -
        scoreSubtitleMeta(`${a.subtitleFileName} ${a.movieReleaseName}`, a.fpsMilli, 0)
      );
      results.push({
        label: `${label} (OSv3)`,
        lang: lang2,
        forced: false,
        encoding: 'utf-8',
        url: matched[0].url
      });
    }
    return setCached(cacheKey, results);
  } catch {
    return [];
  }
}

/**
 * Multi-site external subtitle aggregator for RU, TR, DE, and EN (movies & TV series).
 */
async function fetchExternalSubtitles(imdbId, season = 0, episode = 0, prefLang = 'ru') {
  const cleanImdb = String(imdbId || '').trim();
  if (!/^tt\d{6,}$/i.test(cleanImdb)) return [];
  const normPref = normalizeSubLang(prefLang);
  const primaryIso3 = normPref === 'tr' ? 'tur' : (normPref === 'de' ? 'ger' : (normPref === 'en' ? 'eng' : 'rus'));

  const [primaryRest, ruExtraRest, engRest, osv3] = await Promise.all([
    fetchOpenSubtitlesRest(cleanImdb, season, episode, primaryIso3).catch(() => []),
    normPref === 'de'
      ? fetchOpenSubtitlesRest(cleanImdb, season, episode, 'rus').catch(() => [])
      : Promise.resolve([]),
    primaryIso3 === 'eng'
      ? Promise.resolve([])
      : fetchOpenSubtitlesRest(cleanImdb, season, episode, 'eng').catch(() => []),
    fetchOpenSubtitlesV3(cleanImdb, season, episode).catch(() => [])
  ]);

  const combined = [];
  const seen = new Set();
  const pushUnique = (list) => {
    for (const item of (list || [])) {
      if (!item || !item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      combined.push(item);
    }
  };

  // Order: scored BluRay/WEB-DL OpenSubtitles REST first -> OSv3 fallback -> Russian (on DE) -> English CC -> other
  const osv3Pref = osv3.filter(s => s.lang === normPref);
  const osv3Ru = osv3.filter(s => s.lang === 'ru');
  const osv3Eng = osv3.filter(s => s.lang === 'en');
  const osv3Other = osv3.filter(s => s.lang !== normPref && s.lang !== 'en' && s.lang !== 'ru');

  pushUnique(primaryRest);
  pushUnique(osv3Pref);
  pushUnique(ruExtraRest);
  if (normPref === 'de') pushUnique(osv3Ru);
  pushUnique(engRest.slice(0, 1));
  pushUnique(osv3Eng);
  if (normPref !== 'de') pushUnique(osv3Ru);
  pushUnique(osv3Other);

  return combined;
}

function mergeSubtitles(nativeSubs = [], externalSubs = [], prefLang = 'ru') {
  const normPref = normalizeSubLang(prefLang);
  const all = [];
  const seen = new Set();
  for (const s of [...(nativeSubs || []), ...(externalSubs || [])]) {
    if (!s || !s.url || seen.has(s.url)) continue;
    seen.add(s.url);
    const lbl = String(s.label || 'Subtitles').trim();
    const isForced = !!s.forced || /zorunlu|forced|форсир|erzwungen/i.test(lbl);
    let lang = s.lang || '';
    if (!lang) {
      if (/рус|russian|\bru\b|\brus\b/i.test(lbl)) lang = isForced ? 'ru-forced' : 'ru';
      else if (/t[uü]rk[cç]e|turkish|\btr\b|\btur\b/i.test(lbl)) lang = isForced ? 'tr-forced' : 'tr';
      else if (/deutsch|german|\bde\b|\bger\b|\bdeu\b/i.test(lbl)) lang = isForced ? 'de-forced' : 'de';
      else if (/англ|ingilizce|englisch|english|\ben\b|\beng\b/i.test(lbl)) lang = 'en';
      else lang = 'und';
    }
    all.push({ ...s, label: lbl, lang, forced: isForced });
  }
  const rank = (s) => {
    if (s.lang === normPref && !s.forced) return 5;
    if (s.lang === 'en' && !s.forced) return 4;
    if ((s.lang === 'ru' || s.lang === 'tr' || s.lang === 'de') && !s.forced) return 3;
    if (s.forced) return 1;
    return 2;
  };
  all.sort((a, b) => rank(b) - rank(a));
  return all;
}

function findOriginalAudioTrack(audioTracks) {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return null;
  const isTr = (t) => /t[uü]rk[cç]e|dublaj/i.test(t.name || t.rawName || '') || t.lang === 'tur' || t.lang === 'tr';
  return audioTracks.find(t => !isTr(t)) || null;
}

function findRezkaOriginalTranslator(translators) {
  if (!Array.isArray(translators) || translators.length === 0) return null;
  return translators.find(t => String(t.id) === '238')
    || translators.find(t => /оригинал|original/i.test(t.name || ''))
    || null;
}

/**
 * Discovers an Original-Audio stream source for a movie or TV series across:
 * 1) FilmCehennemi Original (EN) 1080p HLS (zero rate limits, fast IMDb search)
 * 2) HDRezka Original (+субтитры) 1080p/720p
 * 3) KinoGo Original audio track
 * 4) VidSrc (TMDB-native English/Original 1080p HLS, verified playable)
 */
async function discoverOriginalSource(movie, prefLang = 'ru') {
  const normPref = normalizeSubLang(prefLang);
  const cacheKey = `orig_det:${normPref}:${movie?.serial || 0}:${movie?.id || ''}:${movie?.imdb_id || ''}:${movie?.title || ''}`;
  const cached = getCached(cacheKey, DETAILS_CACHE_TTL);
  if (cached) return cached;

  const isTv = !!(movie?.serial === 1 || movie?.type === 'tv' || movie?.name);
  const imdbId = String(movie?.imdb_id || '').trim();

  // --- Engine 1: FilmCehennemi Original Audio Track (1080p HLS, fast IMDb search) ---
  try {
    const fcData = await filmcehennemi.getFilmcehennemiDetails(movie);
    if (fcData) {
      if (fcData.isSeries && Array.isArray(fcData.seasons) && fcData.seasons.length > 0) {
        const origTrack = findOriginalAudioTrack(fcData.audioTracks);
        if (origTrack) {
          return setCached(cacheKey, {
            provider: 'filmcehennemi',
            isSeries: true,
            imdbId,
            pageUrl: fcData.pageUrl,
            audioIdx: origTrack.index,
            seasons: fcData.seasons
          });
        }
      } else if (!fcData.isSeries && fcData.stream) {
        const origTrack = findOriginalAudioTrack(fcData.stream.audioTracks);
        if (origTrack) {
          const extSubs = imdbId ? await fetchExternalSubtitles(imdbId, 0, 0, normPref) : [];
          return setCached(cacheKey, {
            provider: 'filmcehennemi',
            isSeries: false,
            imdbId,
            stream: {
              url: fcData.stream.masterUrl,
              streamType: 'hls',
              headers: { ...(fcData.stream.headers || {}), 'X-Oulo-Audio': String(origTrack.index) },
              qualities: fcData.stream.qualities || ['1080p'],
              subtitles: mergeSubtitles(fcData.stream.subtitles || [], extSubs, normPref)
            }
          });
        }
      }
    }
  } catch {}

  // --- Engine 2: HDRezka Original (+субтитры) Translator ---
  try {
    const qTitle = movie?.title || movie?.name || movie?.original_title || '';
    const qOrig = movie?.original_title || movie?.original_name || '';
    const year = String(movie?.year || movie?.release_date || movie?.first_air_date || '').slice(0, 4);
    const searchRes = await rezka.search(qTitle || qOrig, rezka.DEFAULT_MIRROR, year || null);
    let match = rezka.findBestMatch
      ? rezka.findBestMatch(searchRes, movie)
      : (searchRes && searchRes[0]);
    if (!match && qOrig && qOrig !== qTitle) {
      const searchOrig = await rezka.search(qOrig, rezka.DEFAULT_MIRROR, year || null);
      match = rezka.findBestMatch
        ? rezka.findBestMatch(searchOrig, movie)
        : (searchOrig && searchOrig[0]);
    }
    if (match && match.url) {
      const det = await rezka.getDetails(match.url);
      const origTr = findRezkaOriginalTranslator(det?.translators || []);
      if (det && det.id && origTr) {
        if (det.isSeries) {
          const epData = await rezka.getEpisodes(det.id, origTr.id, match.url);
          const seasonMap = new Map();
          for (const ep of (epData?.episodes || [])) {
            const sNum = parseInt(ep.season, 10) || 1;
            const eNum = parseInt(ep.episode, 10) || 1;
            if (!seasonMap.has(sNum)) seasonMap.set(sNum, []);
            seasonMap.get(sNum).push({
              season: sNum,
              episode: eNum,
              title: ep.name || `Серия ${eNum}`
            });
          }
          const seasons = [...seasonMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([season, episodes]) => ({
              season,
              episodes: episodes.sort((a, b) => a.episode - b.episode)
            }));
          if (seasons.length > 0) {
            return setCached(cacheKey, {
              provider: 'rezka',
              isSeries: true,
              imdbId,
              rezkaId: det.id,
              translatorId: origTr.id,
              movieUrl: match.url,
              seasons
            });
          }
        } else {
          const st = await rezka.getStream({
            id: det.id,
            translatorId: origTr.id,
            isMovie: true,
            refererUrl: match.url
          });
          const stUrl = st && (st.primaryUrl || st.url);
          if (stUrl) {
            const extSubs = imdbId ? await fetchExternalSubtitles(imdbId, 0, 0, normPref) : [];
            const nativeSubs = Array.isArray(st.subtitles)
              ? st.subtitles.map(s => ({ label: s.label || s.lang || 'Субтитры', url: s.url }))
              : [];
            return setCached(cacheKey, {
              provider: 'rezka',
              isSeries: false,
              imdbId,
              stream: {
                url: stUrl,
                streamType: /\.m3u8(\?|$)/i.test(stUrl) ? 'hls' : 'mp4',
                headers: st.headers || null,
                qualitiesMap: st.qualities || {},
                qualities: Object.keys(st.qualities || {}),
                subtitles: mergeSubtitles(nativeSubs, extSubs, normPref)
              }
            });
          }
        }
      }
    }
  } catch {}

  // --- Engine 3: KinoGo Multi-Audio Original Track ---
  try {
    const kgData = await kinogo.getKinogoDetails(movie);
    if (kgData) {
      const findKgOrigIdx = (names) => {
        if (!Array.isArray(names)) return -1;
        return names.findIndex(n => /оригинал|original|\beng\b|english|англ/i.test(String(n || '')));
      };
      if (kgData.isSeries && Array.isArray(kgData.seasons) && kgData.seasons.length > 0) {
        const firstEp = kgData.seasons[0]?.episodes?.find(e => e?.audio?.names?.length);
        const origIdx = findKgOrigIdx(firstEp?.audio?.names);
        if (origIdx >= 0) {
          return setCached(cacheKey, {
            provider: 'kinogo',
            isSeries: true,
            imdbId,
            embedUrl: kgData.embedUrl,
            headers: kgData.headers || {},
            audioIdx: origIdx,
            seasons: kgData.seasons
          });
        }
      } else if (!kgData.isSeries && kgData.source?.hls) {
        const origIdx = findKgOrigIdx(kgData.source.audioNames);
        if (origIdx >= 0) {
          const extSubs = imdbId ? await fetchExternalSubtitles(imdbId, 0, 0, normPref) : [];
          return setCached(cacheKey, {
            provider: 'kinogo',
            isSeries: false,
            imdbId,
            stream: {
              url: kgData.source.hls,
              streamType: 'hls',
              headers: { ...(kgData.headers || {}), 'X-Oulo-Audio': String(origIdx) },
              qualities: ['Auto HD'],
              subtitles: mergeSubtitles(kgData.source.cc || [], extSubs, normPref)
            }
          });
        }
      }
    }
  } catch {}

  // --- Engine 4: VidSrc Original Audio (verified playable 1080p HLS fallback) ---
  try {
    const vsData = await vidsrc.getVidsrcDetails(movie);
    if (vsData) {
      if (vsData.isSeries && Array.isArray(vsData.seasons) && vsData.seasons.length > 0) {
        // Verify S1E1 is playable before committing to VidSrc for TV
        const probeEp = await vidsrc.resolveTvEpisodeStream(vsData.tmdbId, vsData.seasons[0].season || 1, 1);
        if (probeEp && probeEp.masterUrl) {
          return setCached(cacheKey, {
            provider: 'vidsrc',
            isSeries: true,
            imdbId,
            tmdbId: vsData.tmdbId,
            seasons: vsData.seasons
          });
        }
      } else if (!vsData.isSeries && vsData.stream?.masterUrl) {
        const extSubs = imdbId ? await fetchExternalSubtitles(imdbId, 0, 0, normPref) : [];
        return setCached(cacheKey, {
          provider: 'vidsrc',
          isSeries: false,
          imdbId,
          stream: {
            url: vsData.stream.masterUrl,
            streamType: 'hls',
            headers: vsData.stream.headers || null,
            qualities: vsData.stream.qualities || ['1080p'],
            subtitles: mergeSubtitles(vsData.stream.subtitles || [], extSubs, normPref)
          }
        });
      }
    }
  } catch {}

  return null;
}

/**
 * Resolves a single TV episode stream in Original Audio + External Subtitles on demand.
 */
async function resolveOriginalEpisode({ provider, tmdbId, pageUrl, audioIdx, rezkaId, translatorId, movieUrl, season, episode, imdbId, hlsUrl, referer, prefLang = 'ru', subPref = '' }) {
  const normPref = normalizeSubLang(prefLang);
  const extSubsPromise = imdbId ? fetchExternalSubtitles(imdbId, season, episode, normPref) : Promise.resolve([]);

  if (provider === 'vidsrc' && tmdbId) {
    const [stream, extSubs] = await Promise.all([
      vidsrc.resolveTvEpisodeStream(tmdbId, season, episode),
      extSubsPromise
    ]);
    if (!stream || !stream.masterUrl) throw new Error('Не удалось загрузить оригинальный поток серии');
    const topQ = (stream.qualities && stream.qualities[0]) || '1080p';
    return {
      url: stream.masterUrl,
      streamType: 'hls',
      defaultSubtitle: subPref,
      headers: stream.headers || null,
      qualities: { [topQ]: stream.masterUrl },
      subtitles: mergeSubtitles(stream.subtitles || [], extSubs, normPref)
    };
  }

  if (provider === 'filmcehennemi' && pageUrl) {
    const [stream, extSubs] = await Promise.all([
      filmcehennemi.resolvePageStream(pageUrl),
      extSubsPromise
    ]);
    if (!stream || !stream.masterUrl) throw new Error('Не удалось загрузить оригинальный поток серии');
    const origTrack = findOriginalAudioTrack(stream.audioTracks);
    const chosenIdx = Number.isFinite(audioIdx) && audioIdx >= 0 ? audioIdx : (origTrack ? origTrack.index : 0);
    const topQ = (stream.qualities && stream.qualities[0]) || '1080p';
    return {
      url: stream.masterUrl,
      streamType: 'hls',
      defaultSubtitle: subPref,
      headers: { ...(stream.headers || {}), 'X-Oulo-Audio': String(chosenIdx) },
      qualities: { [topQ]: stream.masterUrl },
      subtitles: mergeSubtitles(stream.subtitles || [], extSubs, normPref)
    };
  }

  if (provider === 'rezka' && rezkaId) {
    const [st, extSubs] = await Promise.all([
      rezka.getStream({
        id: rezkaId,
        translatorId: translatorId || '238',
        season: Number(season) || 1,
        episode: Number(episode) || 1,
        isMovie: false,
        refererUrl: movieUrl || undefined
      }),
      extSubsPromise
    ]);
    const stUrl = st && (st.primaryUrl || st.url);
    if (!stUrl) throw new Error('Не удалось загрузить оригинальный поток серии');
    const nativeSubs = Array.isArray(st.subtitles)
      ? st.subtitles.map(s => ({ label: s.label || s.lang || 'Субтитры', url: s.url }))
      : [];
    return {
      url: stUrl,
      streamType: /\.m3u8(\?|$)/i.test(stUrl) ? 'hls' : 'mp4',
      defaultSubtitle: subPref,
      headers: st.headers || null,
      qualities: st.qualities || {},
      subtitles: mergeSubtitles(nativeSubs, extSubs, normPref)
    };
  }

  if (provider === 'kinogo' && hlsUrl) {
    const extSubs = await extSubsPromise;
    return {
      url: hlsUrl,
      streamType: 'hls',
      defaultSubtitle: subPref,
      headers: {
        ...(referer ? { Referer: referer } : {}),
        'X-Oulo-Audio': String(Math.max(0, audioIdx || 0))
      },
      qualities: { 'Auto HD': hlsUrl },
      subtitles: mergeSubtitles([], extSubs, normPref)
    };
  }

  throw new Error('Неизвестный провайдер оригинального потока');
}

module.exports = {
  decodeAndConvertSubtitle,
  fetchExternalSubtitles,
  mergeSubtitles,
  discoverOriginalSource,
  resolveOriginalEpisode
};
