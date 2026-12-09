const crypto = require('crypto');
const rezka = require('./rezka');
const kinogo = require('./kinogo');
const filmcehennemi = require('./filmcehennemi');
const filmpalast = require('./filmpalast');
const vidsrc = require('./vidsrc');
const origsubs = require('./origsubs');
const availability = require('./availability');
const { assertSafePublicUrl, safeFetchPublic } = require('./netsec');

const TMDB_KEY = '4ef0d7355d9ffb5151e987764708ce96';
const TMDB_MIRRORS = [
  'https://apitmdb.cub.red/3',
  'https://api.themoviedb.org/3'
];
const IMG_BASE = 'https://imagetmdb.com/t/p';

const Z01_MAIN = 'https://z01.online';
const Z01_SERVERS = [
  'https://z01.online',
  'http://s2.z01.online',
  'http://s3.z01.online',
  'http://z01.online'
];

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Simple in-memory caches
const catalogCache = new Map();
const z01Cache = new Map();
const logoCache = new Map();
const logoInFlight = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const LOGO_CACHE_TTL = 6 * 60 * 60 * 1000;

const SUPPORTED_LANGS = new Set(['ru', 'tr', 'de', 'en']);

function normalizeLang(lang) {
  const s = String(lang || '').toLowerCase().trim();
  return SUPPORTED_LANGS.has(s) ? s : 'ru';
}

function tmdbLanguageFor(lang) {
  const l = normalizeLang(lang);
  if (l === 'tr') return 'tr-TR';
  if (l === 'de') return 'de-DE';
  if (l === 'en') return 'en-US';
  return 'ru-RU';
}

function tmdbImageLangsFor(lang) {
  const l = normalizeLang(lang);
  if (l === 'en') return 'en,null';
  return `${l},en,null`;
}

function pickBestLogo(imagesObj, lang = 'ru') {
  const logos = Array.isArray(imagesObj?.logos) ? imagesObj.logos : [];
  if (logos.length === 0) return null;

  const valid = logos.filter(l => l && typeof l.file_path === 'string' && l.file_path.startsWith('/'));
  if (valid.length === 0) return null;

  const prefLang = normalizeLang(lang);
  // Prefer active UI language official title logo -> English -> language-neutral -> any
  const tiers = [
    valid.filter(l => l.iso_639_1 === prefLang),
    valid.filter(l => l.iso_639_1 === 'en'),
    valid.filter(l => !l.iso_639_1),
    valid
  ];
  const pool = tiers.find(t => t.length > 0) || valid;

  const scoreLogo = (l) => {
    const isPng = /\.png$/i.test(l.file_path);
    const w = Number(l.width || 0);
    const ar = Number(l.aspect_ratio || 2.5);
    const votes = Number(l.vote_count || 0);
    const rating = Number(l.vote_average || 0);
    const arBonus = (ar >= 1.2 && ar <= 6.8) ? 8 : (ar < 1.0 ? -6 : 2);
    const resBonus = w >= 400 ? 5 : (w >= 240 ? 2 : -4);
    return (isPng ? 10 : 0) + arBonus + resBonus + Math.log2(votes + 1) * 4 + rating * 1.4;
  };

  pool.sort((a, b) => scoreLogo(b) - scoreLogo(a));
  const best = pool[0];
  if (!best) return null;

  const isSvg = /\.svg$/i.test(best.file_path);
  const sizeSeg = isSvg ? 'original' : 'w500';
  return {
    url: `${IMG_BASE}/${sizeSeg}${best.file_path}`,
    lang: best.iso_639_1 || '',
    aspect_ratio: Number(best.aspect_ratio || 3)
  };
}

async function getMovieLogo(id, type = 'movie', lang = 'ru') {
  if (!id) return null;
  const prefLang = normalizeLang(lang);
  const isTv = type === 'tv' || type === '1' || type === 'serial';
  const cacheKey = `${isTv ? 'tv' : 'movie'}:${id}:${prefLang}`;
  const cached = getCached(logoCache, cacheKey, LOGO_CACHE_TTL);
  if (cached !== null) return cached;
  if (logoInFlight.has(cacheKey)) return logoInFlight.get(cacheKey);

  const reqPromise = (async () => {
    try {
      const endpoint = isTv ? `tv/${id}/images` : `movie/${id}/images`;
      const qs = new URLSearchParams({
        api_key: TMDB_KEY,
        include_image_language: tmdbImageLangsFor(prefLang)
      }).toString();
      let data = null;
      for (const base of TMDB_MIRRORS) {
        try {
          const res = await fetch(`${base}/${endpoint}?${qs}`, {
            headers: { 'User-Agent': UA, 'Accept': 'application/json' },
            signal: AbortSignal.timeout(3500)
          });
          if (res.ok) {
            data = await res.json();
            break;
          }
        } catch {}
      }
      const picked = pickBestLogo(data, prefLang);
      return setCached(logoCache, cacheKey, picked || { url: '', lang: '' });
    } catch {
      return setCached(logoCache, cacheKey, { url: '', lang: '' });
    } finally {
      logoInFlight.delete(cacheKey);
    }
  })();

  logoInFlight.set(cacheKey, reqPromise);
  return reqPromise;
}

function getCached(map, key, ttl = CACHE_TTL) {
  const entry = map.get(key);
  if (entry && Date.now() - entry.time < ttl) return entry.data;
  return null;
}

function setCached(map, key, data) {
  if (map.size > 500) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  map.set(key, { time: Date.now(), data });
  return data;
}

// Quality & Voice classification ported from https://z01.online/online.js
function shortQuality(text) {
  if (!text) return '';
  const s = String(text);
  const match = s.match(/(2160|1440|1080|720|576|480|360)\s*p?/i);
  if (match) {
    const val = parseInt(match[1], 10);
    if (val >= 2160) return '4K';
    if (val >= 1080) return 'FHD';
    if (val >= 720) return 'HD';
    return 'SD';
  }
  if (/4k|uhd/i.test(s)) return '4K';
  if (/fhd/i.test(s)) return 'FHD';
  if (/\bhd\b/i.test(s)) return 'HD';
  return '';
}

function splitSourceName(name) {
  let n = String(name || '');
  let badge = '';
  const match = n.match(/\s*[-~–]\s*(2160p?|1440p?|1080p?|720p?|480p?|4k|uhd|fhd|hd)\b[^,]*$/i);
  if (match) {
    badge = shortQuality(match[1]);
    if (badge) n = n.slice(0, match.index);
  }
  return { name: n.trim(), badge };
}

const VOICE_KINDS = [
  { key: 'dub', title: 'Дубляж', re: /дубляж|дублирован|\bdub\b|\bdubbing\b/i },
  { key: 'mvo', title: 'Многоголосый', re: /многоголос|\bmvo\b|\bpmvo\b|lostfilm|лостфильм|tvshows|dniprofilm|невафильм|newstudio|baibako|байбако|alexfilm|jaskier|coldfilm|hdrezka|rezkastudio|red head sound|sunshine|amedia|zakadry|закадры|linefilm|1win|kerob|profix|октопус/i },
  { key: 'dvo', title: 'Двухголосый', re: /двухголос|\bdvo\b|кубик в кубе|kubik|viruseproject|вирус|green ?tea|paradox/i },
  { key: 'avo', title: 'Авторский', re: /авторск|одноголос|\bavo\b|\bvo\b|яроцк|гаврилов|володарск|сербин|горчаков|михал[её]в|живов|пучков|гоблин|кураж|карповск/i },
  { key: 'orig', title: 'Оригинал', re: /оригинал|original|\beng\b|\bua\b|\bukr\b/i },
  { key: 'sub', title: 'Субтитры', re: /субтитр|sub(title)?s?\b/i }
];

function classifyVoice(title) {
  const s = String(title || '');
  for (const vk of VOICE_KINDS) {
    if (vk.re.test(s)) return { key: vk.key, groupTitle: vk.title };
  }
  return { key: 'other', groupTitle: 'Озвучка' };
}

function cleanVoiceLabel(title) {
  const s = String(title == null ? '' : title);
  const out = s
    .replace(/\s*,\s*(?:4k|uhd|2160p?)(?=\s*(?:[\],)]|$))/gi, '')
    .replace(/(\[|\()\s*(?:4k|uhd|2160p?)\s*,\s*/gi, '$1')
    .replace(/\s*[\[(]\s*(?:4k|uhd|2160p?)\s*[\])]/gi, '')
    .replace(/\s+(?:4k|uhd)\s*$/i, '')
    .trim()
    .replace(/\[/g, '(')
    .replace(/\]/g, ')');
  return out || s;
}

function isSeasonLabel(text) {
  const t = String(text || '').trim();
  return /^\d+\s*(-?[йя])?\s*(сезон|season)$/i.test(t) || /^(сезон|season)\s*\d+$/i.test(t);
}

function normName(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^0-9a-zа-я]+/g, ' ')
    .trim();
}

function nameParts(text) {
  return String(text || '')
    .split(/\s*[\/|]\s*/)
    .map(normName)
    .filter(Boolean);
}

function yearOf(val) {
  const m = String(val == null ? '' : val).match(/\d{4}/);
  const y = m ? parseInt(m[0], 10) : 0;
  return y > 1900 && y < 2200 ? y : 0;
}

function matchScore(elem, movie) {
  if (!elem || !movie) return 0;
  const mine = [];
  for (const f of ['title', 'name', 'original_title', 'original_name']) {
    for (const p of nameParts(movie[f])) {
      if (!mine.includes(p)) mine.push(p);
    }
  }
  const theirs = nameParts(elem.title || elem.text || '');
  let score = 0;
  for (const a of theirs) {
    for (const b of mine) {
      let hit = 0;
      if (a === b) hit = 60;
      else if (a.length > 3 && b.length > 3 && (a.startsWith(b) || b.startsWith(a))) hit = 34;
      else if (a.length > 5 && b.length > 5 && (a.includes(b) || b.includes(a))) hit = 22;
      if (hit > score) score = hit;
    }
  }
  const myYear = yearOf(movie.release_date || movie.first_air_date || movie.year);
  const theirYear = yearOf(elem.year || elem.start_date);
  if (myYear && theirYear) {
    const diff = Math.abs(myYear - theirYear);
    if (diff === 0) score += 34;
    else if (diff === 1) score += 16;
    else score -= 30;
  }
  return score;
}

function rankSimilars(list, movie) {
  const ranked = (list || []).map((elem, index) => ({
    elem,
    index,
    score: matchScore(elem, movie)
  }));
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  const best = ranked[0] || null;
  const second = ranked[1] || null;
  const gap = best ? best.score - (second ? second.score : -100) : 0;
  return {
    list: ranked.map(r => ({ ...r.elem, matchScore: r.score })),
    best: best ? best.elem : null,
    likely: !!(best && best.score >= 45 && gap >= 10),
    sure: !!(best && best.score >= 70 && gap >= 25)
  };
}

// Normalize a TMDB card for our frontend + Z01 engine
function normalizeCard(item, forceType) {
  if (!item) return null;
  const isTv = forceType === 'tv' || item.media_type === 'tv' || (!!item.name && !item.title);
  const title = item.title || item.name || item.original_title || item.original_name || 'Без названия';
  const original_title = item.original_title || item.original_name || title;
  const release_date = item.release_date || item.first_air_date || '';
  const year = release_date ? release_date.slice(0, 4) : (item.year ? String(item.year) : '');
  const poster = item.poster_path
    ? (item.poster_path.startsWith('http') ? item.poster_path : `${IMG_BASE}/w500${item.poster_path}`)
    : '';
  const poster_hq = item.poster_path
    ? (item.poster_path.startsWith('http') ? item.poster_path : `${IMG_BASE}/w780${item.poster_path}`)
    : poster;
  const backdrop = item.backdrop_path
    ? (item.backdrop_path.startsWith('http') ? item.backdrop_path : `${IMG_BASE}/original${item.backdrop_path}`)
    : poster_hq;
  const vote_average = item.vote_average ? Number(Number(item.vote_average).toFixed(1)) : 0;
  const vote_count = Number(item.vote_count || 0);
  const relMs = release_date ? Date.parse(`${release_date}T00:00:00Z`) : NaN;
  const nowMs = Date.now();
  const statusStr = String(item.status || '').toLowerCase();
  const futureYear = !release_date && year && Number(year) > new Date().getUTCFullYear();
  const is_upcoming = Boolean(
    (Number.isFinite(relMs) && relMs > nowMs) ||
    futureYear ||
    ['planned', 'in production', 'post production', 'rumored'].includes(statusStr) ||
    (vote_average === 0 && (!Number.isFinite(relMs) || relMs > nowMs - 14 * 86400 * 1000))
  );

  return {
    id: item.id,
    tmdb_id: item.id,
    imdb_id: item.imdb_id || (item.external_ids && item.external_ids.imdb_id) || '',
    kinopoisk_id: item.kinopoisk_id || '',
    type: isTv ? 'tv' : 'movie',
    serial: isTv ? 1 : 0,
    title,
    name: isTv ? title : undefined,
    original_title,
    original_name: isTv ? original_title : undefined,
    original_language: item.original_language || 'en',
    overview: item.overview || '',
    release_date,
    first_air_date: isTv ? release_date : undefined,
    year,
    vote_average,
    vote_count,
    is_upcoming,
    poster,
    poster_hq,
    backdrop,
    has_backdrop: !!item.backdrop_path,
    poster_path: item.poster_path || '',
    backdrop_path: item.backdrop_path || '',
    number_of_seasons: item.number_of_seasons || (isTv ? 1 : 0),
    runtime: item.runtime || (Array.isArray(item.episode_run_time) && item.episode_run_time[0]) || 0,
    genres: Array.isArray(item.genres) ? item.genres.map(g => g.name) : []
  };
}

async function fetchTmdb(endpoint, queryParams = {}) {
  const qs = new URLSearchParams({
    api_key: TMDB_KEY,
    language: 'ru-RU',
    ...queryParams
  }).toString();

  const cacheKey = `${endpoint}?${qs}`;
  const cached = getCached(catalogCache, cacheKey, 10 * 60 * 1000);
  if (cached) return cached;

  let lastErr;
  for (const base of TMDB_MIRRORS) {
    try {
      const res = await fetch(`${base}/${endpoint}?${qs}`, {
        headers: { 'User-Agent': UA, 'Accept': 'application/json' },
        signal: AbortSignal.timeout(7000)
      });
      if (res.ok) {
        const json = await res.json();
        return setCached(catalogCache, cacheKey, json);
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Failed to fetch TMDB');
}

async function getCatalogFeed(category = 'trending', page = 1, lang = 'ru') {
  const p = String(page || 1);
  const prefLang = normalizeLang(lang);
  const tmdbLang = tmdbLanguageFor(prefLang);
  let data;
  let forceType = null;

  switch (category) {
    case 'popular_movies':
      data = await fetchTmdb('movie/popular', { page: p, language: tmdbLang });
      forceType = 'movie';
      break;
    case 'popular_tv':
      data = await fetchTmdb('tv/popular', { page: p, language: tmdbLang });
      forceType = 'tv';
      break;
    case 'top_movies':
      data = await fetchTmdb('movie/top_rated', { page: p, language: tmdbLang });
      forceType = 'movie';
      break;
    case 'top_tv':
      data = await fetchTmdb('tv/top_rated', { page: p, language: tmdbLang });
      forceType = 'tv';
      break;
    case 'anime':
      data = await fetchTmdb('discover/tv', {
        page: p,
        language: tmdbLang,
        with_genres: '16',
        with_original_language: 'ja',
        sort_by: 'popularity.desc'
      });
      forceType = 'tv';
      break;
    case 'cartoons':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        with_genres: '16',
        sort_by: 'popularity.desc'
      });
      forceType = 'movie';
      break;
    case 'upcoming': {
      const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        'primary_release_date.gte': tomorrow,
        sort_by: 'popularity.desc'
      });
      forceType = 'movie';
      break;
    }
    case 'smart_evening':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        sort_by: 'popularity.desc',
        'vote_average.gte': '7.2',
        'vote_count.gte': '600',
        'with_runtime.gte': '85',
        'with_runtime.lte': '138'
      });
      forceType = 'movie';
      break;
    case 'smart_mind':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        with_genres: '878,9648,53',
        sort_by: 'vote_average.desc',
        'vote_count.gte': '800'
      });
      forceType = 'movie';
      break;
    case 'smart_cozy':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        with_genres: '35,10751,12',
        sort_by: 'popularity.desc',
        'vote_average.gte': '7.1',
        'vote_count.gte': '500'
      });
      forceType = 'movie';
      break;
    case 'smart_cyber':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        with_genres: '878,28',
        sort_by: 'popularity.desc',
        'vote_average.gte': '6.8',
        'vote_count.gte': '500'
      });
      forceType = 'movie';
      break;
    case 'smart_short':
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        sort_by: 'popularity.desc',
        'with_runtime.lte': '100',
        'with_runtime.gte': '65',
        'vote_average.gte': '7.0',
        'vote_count.gte': '400'
      });
      forceType = 'movie';
      break;
    case 'smart_secret':
      // Secret Cult Cinema & Director's Cut shelf unlocked via #brandLogo Easter Egg!
      data = await fetchTmdb('discover/movie', {
        page: p,
        language: tmdbLang,
        sort_by: 'vote_average.desc',
        'vote_average.gte': '8.0',
        'vote_count.gte': '1500'
      });
      forceType = 'movie';
      break;
    case 'trending':
    default:
      data = await fetchTmdb('trending/all/week', { page: p, language: tmdbLang });
      break;
  }

  let results = (data.results || [])
    .filter(x => x.media_type !== 'person' && (x.poster_path || x.backdrop_path))
    .map(x => {
      const card = normalizeCard(x, forceType);
      if (availability.isMarkedUnavailable(card, prefLang)) {
        card.is_upcoming = true;
        card.unavailable_on_lang = true;
      }
      const cachedLogo = getCached(logoCache, `${card.type}:${card.id}:${prefLang}`, LOGO_CACHE_TTL);
      if (cachedLogo && cachedLogo.url) {
        card.logo = cachedLogo.url;
        card.logo_lang = cachedLogo.lang || '';
      }
      return card;
    });

  // On the Upcoming ("Скоро") tab, also surface titles marked unavailable by the weekly per-language cron check
  if (category === 'upcoming' && Number(p) === 1) {
    const langUnavail = availability.getUnavailableCardsForLang(prefLang);
    if (langUnavail.length > 0) {
      const existingKeys = new Set(results.map(r => `${r.type}:${r.id}`));
      const extra = langUnavail.filter(c => !existingKeys.has(`${c.type}:${c.id}`));
      results = [...extra, ...results];
    }
  }

  // Exclude unreleased or language-unavailable "Скоро" titles from Trending & Smart collections
  if (!category || category === 'trending' || String(category).startsWith('smart_')) {
    results = results.filter(card => !card.is_upcoming);
  }

  // Enrich first 6 Hero-eligible items on page 1 immediately, and warm remaining page-1 logos in background
  if (Number(p) === 1 && results.length > 0) {
    const heroCandidates = results
      .filter(m => !m.is_upcoming && m.has_backdrop && !m.logo)
      .slice(0, 6);
    if (heroCandidates.length > 0) {
      await Promise.race([
        Promise.all(heroCandidates.map(async (m) => {
          const info = await getMovieLogo(m.id, m.type, prefLang);
          if (info && info.url) {
            m.logo = info.url;
            m.logo_lang = info.lang || '';
          }
        })),
        new Promise(resolve => setTimeout(resolve, 2000))
      ]).catch(() => {});
    }
    // Fire-and-forget warm rest of first screen cards in server RAM so hover/click is ~1ms
    const restToWarm = results.filter(m => !m.logo).slice(0, 14);
    if (restToWarm.length > 0) {
      Promise.allSettled(restToWarm.map(m => getMovieLogo(m.id, m.type, prefLang))).catch(() => {});
    }
  }

  return {
    page: data.page || 1,
    total_pages: data.total_pages || 1,
    results
  };
}

// Common Russian ё-stems for fast 1-shot е -> ё query enrichment (uses Cyrillic-safe boundaries, NOT ASCII \b)
const YO_STEM_RULES = [
  [/(?<![а-яёА-ЯЁ])ежик/gi, 'ёжик'], [/(?<![а-яёА-ЯЁ])елк/gi, 'ёлк'], [/(?<![а-яёА-ЯЁ])елоч/gi, 'ёлоч'], [/(?<![а-яёА-ЯЁ])лед(?![а-яёА-ЯЁ])/gi, 'лёд'],
  [/зелен/gi, 'зелён'], [/звезд/gi, 'звёзд'], [/черн/gi, 'чёрн'], [/темн/gi, 'тёмн'],
  [/желт/gi, 'жёлт'], [/мертв/gi, 'мёртв'], [/тверд/gi, 'твёрд'], [/легк/gi, 'лёгк'],
  [/тепл/gi, 'тёпл'], [/весел/gi, 'весёл'], [/ореш/gi, 'орёш'], [/(?<![а-яёА-ЯЁ])черт/gi, 'чёрт'],
  [/котен/gi, 'котён'], [/ребен/gi, 'ребён'], [/актер/gi, 'актёр'], [/режиссер/gi, 'режиссёр'],
  [/ковер/gi, 'ковёр'], [/костер/gi, 'костёр'], [/(?<![а-яёА-ЯЁ])орел/gi, 'орёл'], [/(?<![а-яёА-ЯЁ])пес(?![а-яёА-ЯЁ])/gi, 'пёс'],
  [/(?<![а-яёА-ЯЁ])мед(?![а-яёА-ЯЁ])/gi, 'мёд'], [/слез/gi, 'слёз'], [/грез/gi, 'грёз'], [/берез/gi, 'берёз'],
  [/полет/gi, 'полёт'], [/самолет/gi, 'самолёт'], [/вертолет/gi, 'вертолёт'], [/звездолет/gi, 'звездолёт'],
  [/прием/gi, 'приём'], [/подъем/gi, 'подъём'], [/объем/gi, 'объём'], [/ружье/gi, 'ружьё'],
  [/белье/gi, 'бельё'], [/жилье/gi, 'жильё'], [/тяжел/gi, 'тяжёл'], [/жестк/gi, 'жёстк'],
  [/четк/gi, 'чётк'], [/дешев/gi, 'дешёв'], [/перекрест/gi, 'перекрёст'],
  [/пришел/gi, 'пришёл'], [/нашел/gi, 'нашёл'], [/ушел/gi, 'ушёл'], [/пошел/gi, 'пошёл'],
  [/(?<![а-яёА-ЯЁ])все(?![а-яёА-ЯЁ])/gi, 'всё'], [/(?<![а-яёА-ЯЁ])ее(?![а-яёА-ЯЁ])/gi, 'её'], [/(?<![а-яёА-ЯЁ])мое(?![а-яёА-ЯЁ])/gi, 'моё'], [/(?<![а-яёА-ЯЁ])твое(?![а-яёА-ЯЁ])/gi, 'твоё'], [/(?<![а-яёА-ЯЁ])свое(?![а-яёА-ЯЁ])/gi, 'своё'],
  [/идет/gi, 'идёт'], [/живет/gi, 'живёт'], [/поет/gi, 'поёт'], [/ждет/gi, 'ждёт'],
  [/зовет/gi, 'зовёт'], [/несет/gi, 'несёт'], [/ведет/gi, 'ведёт'], [/берет/gi, 'берёт'],
  [/дает/gi, 'даёт'], [/придет/gi, 'придёт'], [/найдет/gi, 'найдёт'], [/уйдет/gi, 'уйдёт'],
  [/пойдет/gi, 'пойдёт'], [/умрет/gi, 'умрёт'], [/вернет/gi, 'вернёт'], [/убьет/gi, 'убьёт'],
  [/спасет/gi, 'спасёт'], [/четверт/gi, 'четвёрт'], [/королек/gi, 'королёк'], [/огонек/gi, 'огонёк'],
  [/конек/gi, 'конёк'], [/зверек/gi, 'зверёк'], [/пленк/gi, 'плёнк'], [/съемк/gi, 'съёмк'],
  [/матрешк/gi, 'матрёшк'], [/серьезн/gi, 'серьёзн'], [/надежн/gi, 'надёжн'],
  [/унесенн/gi, 'унесённ'], [/обреченн/gi, 'обречённ'], [/влюбленн/gi, 'влюблённ'],
  [/запрещенн/gi, 'запрещённ'], [/вооруженн/gi, 'вооружённ'], [/рожденн/gi, 'рождённ'],
  [/федор/gi, 'фёдор'], [/семен/gi, 'семён'], [/ален/gi, 'алён'], [/(?<![а-яёА-ЯЁ])петр/gi, 'пётр'], [/артем/gi, 'артём'],
  [/сестр/gi, 'сёстр'], [/пчел/gi, 'пчёл'], [/озер/gi, 'озёр'], [/гнезд/gi, 'гнёзд'],
  [/колес/gi, 'колёс'], [/зерн/gi, 'зёрн'], [/решетк/gi, 'решётк'], [/посел/gi, 'посёл'],
  [/бобер/gi, 'бобёр'], [/(?<![а-яёА-ЯЁ])осел(?![а-яёА-ЯЁ])/gi, 'осёл'], [/козел/gi, 'козёл'], [/котел/gi, 'котёл'],
  [/шофер/gi, 'шофёр'], [/боксер/gi, 'боксёр'], [/сапер/gi, 'сапёр']
];

function generateYoQueryVariants(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const variants = [];
  const seen = new Set([q.toLowerCase()]);

  const add = (v) => {
    const clean = String(v || '').trim();
    const low = clean.toLowerCase();
    if (clean && !seen.has(low)) {
      seen.add(low);
      variants.push(clean);
    }
  };

  // 1. Reverse normalization: if user typed ё, also search with е
  if (/[ёЁ]/.test(q)) {
    add(q.replace(/ё/g, 'е').replace(/Ё/g, 'Е'));
  }

  // 2. If query contains Cyrillic е, build smart stem-based ё variant first
  if (/[еЕ]/.test(q)) {
    let smart = q;
    for (const [re, rep] of YO_STEM_RULES) {
      smart = smart.replace(re, rep);
    }
    if (smart.toLowerCase() !== q.toLowerCase()) {
      add(smart);
    }

    // 3. General single-letter е -> ё expansion (works for ANY Russian word not in YO_STEM_RULES)
    const tokens = q.split(/(\s+)/);
    const shortEndAllow = new Set(['все', 'ее', 'мое', 'твое', 'свое', 'нее']);
    for (let ti = 0; ti < tokens.length && variants.length < 4; ti++) {
      const tok = tokens[ti];
      if (!/[еЕ]/.test(tok)) continue;
      const lowTok = tok.toLowerCase();
      for (let ci = 0; ci < tok.length && variants.length < 4; ci++) {
        if (tok[ci] !== 'е' && tok[ci] !== 'Е') continue;
        // Skip trailing unstressed -е on words >= 4 chars (e.g. "тумане", "мире") unless pronoun
        if (ci === tok.length - 1 && tok.length >= 4 && !shortEndAllow.has(lowTok)) continue;
        const repChar = tok[ci] === 'Е' ? 'Ё' : 'ё';
        const modTok = tok.slice(0, ci) + repChar + tok.slice(ci + 1);
        const copy = tokens.slice();
        copy[ti] = modTok;
        add(copy.join(''));
      }
    }
  }

  return variants.slice(0, 4);
}

function scoreSearchResult(card, normQuery) {
  const tRu = normName(card.title || card.name || '');
  const tEn = normName(card.original_title || card.original_name || '');
  let s = 0;
  if (tRu === normQuery || tEn === normQuery) s += 200;
  else if (tRu.startsWith(normQuery) || tEn.startsWith(normQuery)) s += 110;
  else if (tRu.includes(normQuery) || tEn.includes(normQuery)) s += 60;
  if (card.poster) s += 15;
  if (card.vote_average) s += Math.min(10, Number(card.vote_average));
  return s;
}

async function searchCatalog(query, page = 1, lang = 'ru') {
  const q = String(query || '').trim();
  if (!q) return { page: 1, total_pages: 1, results: [] };
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const prefLang = normalizeLang(lang);
  const tmdbLang = tmdbLanguageFor(prefLang);

  const primaryPromise = fetchTmdb('search/multi', {
    query: q,
    page: String(pageNum),
    language: tmdbLang,
    include_adult: 'false'
  });

  // Run Russian е/ё equivalent variants in parallel (only for Russian queries)
  const allYoVariants = prefLang !== 'ru' ? [] : generateYoQueryVariants(q);
  const yoVariants = pageNum === 1 ? allYoVariants : allYoVariants.slice(0, 1);
  if (yoVariants.length === 0) {
    const data = await primaryPromise;
    const results = (data.results || [])
      .filter(x => (x.media_type === 'movie' || x.media_type === 'tv') && (x.poster_path || x.backdrop_path || x.title || x.name))
      .map(x => {
        const card = normalizeCard(x);
        if (availability.isMarkedUnavailable(card, prefLang)) {
          card.is_upcoming = true;
          card.unavailable_on_lang = true;
        }
        return card;
      });
    return {
      page: data.page || pageNum,
      total_pages: data.total_pages || 1,
      results
    };
  }

  const settled = await Promise.allSettled([
    primaryPromise,
    ...yoVariants.map(vq => fetchTmdb('search/multi', {
      query: vq,
      page: String(pageNum),
      include_adult: 'false'
    }))
  ]);

  const seen = new Map();
  let maxTotalPages = 1;
  for (const entry of settled) {
    if (entry.status !== 'fulfilled' || !entry.value) continue;
    const data = entry.value;
    if ((data.total_pages || 1) > maxTotalPages) maxTotalPages = data.total_pages || 1;
    const list = (data.results || [])
      .filter(x => (x.media_type === 'movie' || x.media_type === 'tv') && (x.poster_path || x.backdrop_path || x.title || x.name));
    for (const raw of list) {
      const card = normalizeCard(raw);
      if (availability.isMarkedUnavailable(card, prefLang)) {
        card.is_upcoming = true;
        card.unavailable_on_lang = true;
      }
      const key = `${card.type}:${card.id}`;
      if (!seen.has(key)) {
        seen.set(key, { card, pop: Number(raw.popularity) || 0, votes: Number(raw.vote_count) || 0 });
      }
    }
  }

  const normQ = normName(q);
  const merged = Array.from(seen.values());
  merged.sort((a, b) => {
    const sa = scoreSearchResult(a.card, normQ) + Math.min(40, Math.log10(1 + a.pop) * 14 + Math.log10(1 + a.votes) * 6);
    const sb = scoreSearchResult(b.card, normQ) + Math.min(40, Math.log10(1 + b.pop) * 14 + Math.log10(1 + b.votes) * 6);
    return sb - sa;
  });

  return {
    page: pageNum,
    total_pages: maxTotalPages,
    results: merged.map(x => x.card)
  };
}

async function resolveExternalIds(movie) {
  const id = movie.tmdb_id || movie.id;
  const serial = movie.serial || (movie.type === 'tv' ? 1 : 0);
  const cacheKey = `ext_${serial}_${id}`;
  const cached = getCached(z01Cache, cacheKey, 60 * 60 * 1000);
  if (cached) return cached;

  let imdb_id = movie.imdb_id || '';
  let kinopoisk_id = movie.kinopoisk_id || '';

  // 1. Try TMDB external_ids if imdb_id is missing
  if (!imdb_id && id) {
    try {
      const tmdbExt = await fetchTmdb(`${serial ? 'tv' : 'movie'}/${id}/external_ids`);
      if (tmdbExt && tmdbExt.imdb_id) imdb_id = tmdbExt.imdb_id;
    } catch {}
  }

  // 2. Query Z01 externalids servers (s2.z01.online and z01.online)
  const uid = 'rave' + crypto.randomBytes(3).toString('hex');
  for (const srv of ['http://s2.z01.online', 'https://z01.online', 'http://s3.z01.online']) {
    if (imdb_id && kinopoisk_id && kinopoisk_id !== '0') break;
    try {
      const q = new URLSearchParams({
        id: String(id || ''),
        serial: String(serial ? 1 : 0),
        uid
      });
      if (imdb_id) q.set('imdb_id', imdb_id);
      if (kinopoisk_id) q.set('kinopoisk_id', kinopoisk_id);
      const r = await fetch(`${srv}/externalids?${q.toString()}`, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(3500)
      });
      if (r.ok) {
        const j = await r.json();
        if (j.imdb_id && !imdb_id) imdb_id = j.imdb_id;
        if (j.kinopoisk_id && String(j.kinopoisk_id) !== '0' && !kinopoisk_id) {
          kinopoisk_id = String(j.kinopoisk_id);
        }
      }
    } catch {}
  }

  return setCached(z01Cache, cacheKey, { imdb_id, kinopoisk_id });
}

function pickBestYouTubeTrailer(videosObj) {
  const list = Array.isArray(videosObj?.results) ? videosObj.results : [];
  const yt = list.filter(v => v && v.site === 'YouTube' && typeof v.key === 'string' && /^[a-zA-Z0-9_-]{6,20}$/.test(v.key));
  if (!yt.length) return '';
  const score = (v) => {
    let s = 0;
    if (v.official) s += 30;
    if (v.type === 'Teaser') s += 26; // Prefer punchy shorter Teasers when available
    else if (v.type === 'Trailer') s += 22;
    else if (v.type === 'Clip') s += 10;
    return s;
  };
  yt.sort((a, b) => score(b) - score(a));
  return yt[0]?.key || '';
}

async function getCatalogDetails(id, type = 'movie', lang = 'ru') {
  const prefLang = normalizeLang(lang);
  const isTv = type === 'tv' || type === '1' || type === 'serial';
  const endpoint = isTv ? `tv/${id}` : `movie/${id}`;
  const raw = await fetchTmdb(endpoint, {
    language: tmdbLanguageFor(prefLang),
    append_to_response: 'external_ids,images,videos,recommendations',
    include_image_language: tmdbImageLangsFor(prefLang)
  });
  const card = normalizeCard(raw, isTv ? 'tv' : 'movie');
  if (availability.isMarkedUnavailable(card, prefLang)) {
    card.is_upcoming = true;
    card.unavailable_on_lang = true;
  }
  const pickedLogo = pickBestLogo(raw?.images, prefLang);
  const logoKey = `${isTv ? 'tv' : 'movie'}:${id}:${prefLang}`;
  setCached(logoCache, logoKey, pickedLogo || { url: '', lang: '' });
  if (pickedLogo && pickedLogo.url) {
    card.logo = pickedLogo.url;
    card.logo_lang = pickedLogo.lang || '';
  }

  // Pick localized YouTube trailer, falling back to en-US trailer if none in local language
  let trailerKey = pickBestYouTubeTrailer(raw?.videos);
  if (!trailerKey && prefLang !== 'en') {
    try {
      const enVids = await fetchTmdb(`${endpoint}/videos`, { language: 'en-US' });
      trailerKey = pickBestYouTubeTrailer(enVids);
    } catch {}
  }
  if (trailerKey) card.trailerKey = trailerKey;

  // Similar / Recommended titles for in-modal discovery
  const recRaw = Array.isArray(raw?.recommendations?.results) ? raw.recommendations.results : [];
  card.similar = recRaw
    .filter(x => x && x.id && (x.poster_path || x.backdrop_path))
    .slice(0, 8)
    .map(x => {
      const c = normalizeCard(x, isTv ? 'tv' : 'movie');
      if (availability.isMarkedUnavailable(c, prefLang)) {
        c.is_upcoming = true;
        c.unavailable_on_lang = true;
      }
      return c;
    });

  const ext = await resolveExternalIds(card);
  if (ext.imdb_id) card.imdb_id = ext.imdb_id;
  if (ext.kinopoisk_id) card.kinopoisk_id = ext.kinopoisk_id;
  return card;
}

async function getTvLastAiredEpisode(tvId, lang = 'ru') {
  try {
    const raw = await fetchTmdb(`tv/${tvId}`, { language: tmdbLanguageFor(lang) });
    const ep = raw?.last_episode_to_air;
    if (!ep || !ep.season_number || !ep.episode_number) return null;
    return {
      title: raw.name || raw.original_name || '',
      season: Number(ep.season_number) || 0,
      episode: Number(ep.episode_number) || 0,
      airDate: String(ep.air_date || ''),
      status: String(raw.status || '')
    };
  } catch {
    return null;
  }
}

function buildZ01Params(movie, uid) {
  const isSerial = movie.serial === 1 || movie.type === 'tv' || !!movie.name;
  const title = movie.title || movie.name || '';
  const original_title = movie.original_title || movie.original_name || title;
  const year = String(movie.year || movie.release_date || movie.first_air_date || '0000').slice(0, 4);

  const q = new URLSearchParams();
  q.set('id', String(movie.tmdb_id || movie.id || ''));
  if (movie.imdb_id) q.set('imdb_id', String(movie.imdb_id));
  if (movie.kinopoisk_id && String(movie.kinopoisk_id) !== '0') {
    q.set('kinopoisk_id', String(movie.kinopoisk_id));
  }
  q.set('tmdb_id', String(movie.tmdb_id || movie.id || ''));
  q.set('title', title);
  q.set('original_title', original_title);
  q.set('serial', isSerial ? '1' : '0');
  q.set('original_language', movie.original_language || 'en');
  q.set('year', year);
  q.set('source', 'tmdb');
  q.set('clarification', movie.clarification ? '1' : '0');
  q.set('similar', movie.similar ? 'true' : 'false');
  q.set('rchtype', 'web');
  q.set('uid', uid);
  return q;
}

function appendAccountParams(rawUrl, uid) {
  let u = String(rawUrl || '');
  if (!u) return u;
  if (u.startsWith('/')) u = `${Z01_MAIN}${u}`;
  if (!u.includes('uid=')) {
    u += (u.includes('?') ? '&' : '?') + `uid=${encodeURIComponent(uid)}`;
  }
  return u;
}

// Step 1: Discover active Z01 balancers for a movie/series
async function getZ01Sources(movie, lang = 'ru') {
  const prefLang = normalizeLang(lang);
  const ext = await resolveExternalIds(movie);
  const enrichedMovie = {
    ...movie,
    imdb_id: movie.imdb_id || ext.imdb_id || '',
    kinopoisk_id: movie.kinopoisk_id || ext.kinopoisk_id || ''
  };

  const cacheKey = `sources_${prefLang}_${enrichedMovie.serial || 0}_${enrichedMovie.id}_${enrichedMovie.clarification || 0}_${enrichedMovie.title}`;
  const cached = getCached(z01Cache, cacheKey, 4 * 60 * 1000);
  if (cached) return cached;

  const uid = 'rave' + crypto.randomBytes(4).toString('hex');

  // Strict language-matched source lists (hide any parser whose language doesn't match the page language!)
  if (prefLang === 'tr') {
    return setCached(z01Cache, cacheKey, {
      movie: enrichedMovie,
      uid,
      sources: [
        {
          key: 'filmcehennemi',
          name: 'FilmCehennemi',
          fullName: 'FilmCehennemi (TR)',
          badge: 'FHD',
          url: 'filmcehennemi://details',
          show: true
        },
        {
          key: 'original_subs',
          name: 'Orijinal + Altyazı',
          fullName: 'Orijinal + Altyazı (TR Sub)',
          badge: 'ORIG',
          url: 'origsubs://details?lang=tr',
          show: true
        }
      ]
    });
  }

  if (prefLang === 'de') {
    return setCached(z01Cache, cacheKey, {
      movie: enrichedMovie,
      uid,
      sources: [
        {
          key: 'filmpalast',
          name: 'FilmPalast',
          fullName: 'FilmPalast (Deutsch)',
          badge: 'FHD',
          url: 'filmpalast://details',
          show: true
        },
        {
          key: 'original_subs',
          name: 'Original + Untertitel',
          fullName: 'Original + Untertitel (DE Sub)',
          badge: 'ORIG',
          url: 'origsubs://details?lang=de',
          show: true
        }
      ]
    });
  }

  if (prefLang === 'en') {
    return setCached(z01Cache, cacheKey, {
      movie: enrichedMovie,
      uid,
      sources: [
        {
          key: 'vidsrc',
          name: 'VidSrc',
          fullName: 'VidSrc (English HD)',
          badge: 'FHD',
          url: 'vidsrc://details',
          show: true
        },
        {
          key: 'original_subs',
          name: 'Original + Subtitles',
          fullName: 'Original + Subtitles (EN CC)',
          badge: 'ORIG',
          url: 'origsubs://details?lang=en',
          show: true
        }
      ]
    });
  }

  const params = buildZ01Params(enrichedMovie, uid);

  let onlineList = [];
  try {
    const eventsUrl = `${Z01_MAIN}/lite/events?life=true&${params.toString()}`;
    const evRes = await fetch(eventsUrl, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(12000)
    });
    const evJson = await evRes.json();

    if (evJson && evJson.life && evJson.memkey) {
      const memkey = evJson.memkey;
      for (let attempt = 0; attempt < 6; attempt++) {
        await new Promise(r => setTimeout(r, attempt === 0 ? 900 : 1000));
        try {
          const lifeUrl = `${Z01_MAIN}/lifeevents?memkey=${encodeURIComponent(memkey)}&${params.toString()}`;
          const lifeRes = await fetch(lifeUrl, {
            headers: { 'User-Agent': UA },
            signal: AbortSignal.timeout(5000)
          });
          const lifeJson = await lifeRes.json();
          if (Array.isArray(lifeJson.online)) {
            onlineList = lifeJson.online;
          }
          const shownCount = onlineList.filter(x => x.show).length;
          if (lifeJson.ready || (shownCount >= 4 && attempt >= 1) || (shownCount >= 1 && attempt >= 3)) {
            break;
          }
        } catch {}
      }
    } else if (Array.isArray(evJson)) {
      onlineList = evJson;
    } else if (evJson && Array.isArray(evJson.online)) {
      onlineList = evJson.online;
    }
  } catch (err) {
    console.warn('[Z01] Upstream events query error:', err.message);
  }

  const isSerial = enrichedMovie.serial === 1 || enrichedMovie.type === 'tv' || !!enrichedMovie.name;
  const sources = [];
  const seenKeys = new Set();

  for (const item of onlineList) {
    const key = String(item.balanser || (item.name || '').split(' ')[0] || '').toLowerCase();
    if (!key || seenKeys.has(key)) continue;
    // Skip Z01's unfiltered rezka/hdrezka mirror since we provide native premium-filtered HDRezka
    if (key === 'rezka' || key === 'hdrezka' || key === 'rezkaprem') continue;
    // Skip movie-only ultra sources on series (same as Z01UI.isMovieOnlySource)
    if (isSerial && (key === 'xvideocdnultra' || key === 'xvideocdn60fps')) continue;
    seenKeys.add(key);

    const parts = splitSourceName(item.name || key);
    sources.push({
      key,
      name: parts.name || item.name || key,
      fullName: item.name || key,
      badge: parts.badge || '',
      url: item.url,
      show: item.show !== undefined ? !!item.show : true
    });
  }

  // Sort: shown first, then higher quality badge
  const qRank = { '4K': 4, 'FHD': 3, 'HD': 2, 'SD': 1, '': 0 };
  sources.sort((a, b) => {
    if (a.show !== b.show) return a.show ? -1 : 1;
    return (qRank[b.badge] || 0) - (qRank[a.badge] || 0);
  });

  // Russian (/) version: ONLY Russian balancers + Russian Original + Subtitles (hides TR/DE/EN parsers!)
  const rezkaSource = {
    key: 'hdrezka',
    name: 'HDRezka',
    fullName: 'HDRezka',
    badge: 'FHD',
    url: 'rezka://details',
    show: true
  };
  const kinogoSource = {
    key: 'kinogo',
    name: 'KinoGo',
    fullName: 'KinoGo (без рекламы)',
    badge: 'AD-FREE',
    url: 'kinogo://details',
    show: true
  };
  const origSubsSource = {
    key: 'original_subs',
    name: 'Оригинал + Субтитры',
    fullName: 'Оригинал + Субтитры',
    badge: 'ORIG',
    url: 'origsubs://details?lang=ru',
    show: true
  };
  sources.unshift(rezkaSource, kinogoSource, origSubsSource);

  const result = {
    movie: enrichedMovie,
    uid,
    sources
  };
  return setCached(z01Cache, cacheKey, result);
}

// Parse HTML returned by Lampac/Z01 balancers (exact port of parseJsonDate from online.js)
function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseZ01HtmlElements(htmlStr, classToken, movie) {
  const results = [];
  if (!htmlStr || typeof htmlStr !== 'string') return results;

  // Match <div ... class="...classToken..." ...> ... </div>
  // Note: videos__button has no nested divs; videos__item may have inner divs for title
  const tagRegex = new RegExp(`<div\\b([^>]*\\bclass=["'][^"']*\\b${classToken}\\b[^"']*["'][^>]*)>([\\s\\S]*?)<\\/div>(?:\\s*<\\/div>)*`, 'gi');
  let match;

  // Wait: because videos__item can contain nested <div>s (like <div class="videos__item-title">1 сезон</div>),
  // let's scan opening <div ...> tags that have `classToken` and `data-json`, and extract text up to the next `videos__item` or `videos__button`!
  const openTagRegex = new RegExp(`<div\\b([^>]*\\bclass=["'][^"']*\\b${classToken}\\b[^"']*["'][^>]*)>`, 'gi');
  const matches = [];
  while ((match = openTagRegex.exec(htmlStr)) !== null) {
    matches.push({
      attrStr: match[1],
      startIndex: match.index,
      contentStart: match.index + match[0].length
    });
  }

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].startIndex : htmlStr.length;
    const rawSlice = htmlStr.slice(cur.contentStart, nextStart);

    // Extract data-json='...' or data-json="..."
    const djSingle = cur.attrStr.match(/\bdata-json='([^']*)'/i);
    const djDouble = !djSingle && cur.attrStr.match(/\bdata-json="([^"]*)"/i);
    const rawJson = djSingle ? djSingle[1] : (djDouble ? djDouble[1] : '');
    if (!rawJson) continue;

    let data;
    try {
      data = JSON.parse(decodeHtmlEntities(rawJson));
    } catch {
      continue;
    }

    const sMatch = cur.attrStr.match(/\bs=["']?(\d+)["']?/i);
    const eMatch = cur.attrStr.match(/\be=["']?(\d+)["']?/i);
    const classMatch = cur.attrStr.match(/\bclass=["']([^"']*)["']/i);
    const classStr = classMatch ? classMatch[1] : '';
    const isActive = /\bactive\b/.test(classStr);

    // Extract inner text before closing or next element
    // Stop at first </div></div> or strip tags
    let innerHtml = rawSlice.split(/<div\b[^>]*\bclass=["'][^"']*\bvideos__/i)[0];
    let text = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());

    const isSerial = movie && (movie.serial === 1 || movie.type === 'tv' || !!movie.name);
    if (!isSerial && movie) {
      if (/\d+p/i.test(text)) {
        if (!data.quality && data.url) {
          data.quality = { [text]: data.url };
        }
        text = movie.title || movie.name || text;
      }
      if (text === 'По умолчанию') {
        text = movie.title || movie.name || text;
      }
    }

    if (eMatch) data.episode = parseInt(eMatch[1], 10);
    if (sMatch) data.season = parseInt(sMatch[1], 10);
    if (text) data.text = text;
    data.active = isActive;

    results.push(data);
  }

  return results;
}

// Step 2: Query a specific balancer URL (handles seasons, voices, similars, and episodes)
async function handleRezkaBalancerQuery({ url, movie, prevSeasons = [], prevVoices = [] }) {
  try {
    const u = new URL(url);
    const pathname = u.hostname || u.pathname.replace(/^\/\//, '');
    const query = u.searchParams;

    if (pathname === 'details' || url === 'rezka://details') {
      const q = movie?.title || movie?.name || movie?.original_title || '';
      const targetYear = parseInt(movie?.year || (movie?.release_date || '').slice(0, 4), 10) || null;

      let items = await rezka.search(q, undefined, targetYear);
      if (!items.length && movie?.original_title && movie.original_title !== q) {
        items = await rezka.search(movie.original_title, undefined, targetYear);
      }

      if (!items.length) {
        return {
          error: `«${q}»${targetYear ? ` (${targetYear})` : ''} не найден в HDRezka. Выберите другой источник.`,
          videos: [],
          seasons: [],
          voices: [],
          similars: []
        };
      }

      const best = (rezka.findBestMatch ? rezka.findBestMatch(items, movie) : null) || items[0];
      const details = await rezka.getDetails(best.url);
      const translators = details.translators || [];
      if (!translators.length) {
        return {
          error: 'На HDRezka доступны только Premium-озвучки для этого видео. Переключаем на другой источник.',
          videos: [],
          seasons: [],
          voices: [],
          similars: []
        };
      }
      const defaultTr = translators.find(t => t.isDefault) || translators[0] || { id: '0', name: 'Стандартная' };

      const voices = translators.map((t, idx) => ({
        index: idx,
        title: t.name,
        rawTitle: t.name,
        kind: 'mvo',
        groupTitle: 'Озвучка',
        url: `rezka://episodes?id=${details.id}&tr=${t.id}&movie_url=${encodeURIComponent(details.url)}&is_series=${details.isSeries ? 1 : 0}`,
        active: t.id === defaultTr.id
      }));

      const seasons = (details.seasons || []).map((s, idx) => {
        const sNum = parseInt(s.id ?? s.season, 10) || (idx + 1);
        const sTitle = s.name || s.title || `${sNum} сезон`;
        return {
          index: idx,
          title: sTitle,
          season: sNum,
          url: `rezka://episodes?id=${details.id}&tr=${defaultTr.id}&season=${sNum}&movie_url=${encodeURIComponent(details.url)}&is_series=1`,
          active: idx === 0
        };
      });

      const activeSeasonNum = seasons[0]?.season || 1;
      let episodes = details.episodes || [];
      if (details.isSeries && seasons.length > 0) {
        episodes = episodes.filter(e => String(e.season) === String(activeSeasonNum));
      }

      let videos = [];
      if (details.isSeries) {
        videos = episodes.map((ep, idx) => ({
          index: idx,
          title: ep.name || `${ep.episode} серия`,
          season: parseInt(ep.season, 10),
          episode: parseInt(ep.episode, 10),
          voice_name: defaultTr.name,
          method: 'call',
          url: `rezka://stream?id=${details.id}&tr=${defaultTr.id}&season=${ep.season}&episode=${ep.episode}&movie_url=${encodeURIComponent(details.url)}&is_movie=0`,
          quality: 'FHD',
          qualities: {},
          headers: null,
          subtitles: []
        }));
      } else {
        videos = [{
          index: 0,
          title: details.title || (movie && (movie.title || movie.name)) || 'Фильм',
          season: 0,
          episode: 0,
          voice_name: defaultTr.name,
          method: 'call',
          url: `rezka://stream?id=${details.id}&tr=${defaultTr.id}&is_movie=1&movie_url=${encodeURIComponent(details.url)}`,
          quality: 'FHD',
          qualities: {},
          headers: null,
          subtitles: []
        }];
      }

      return {
        videos,
        seasons,
        voices,
        similars: []
      };
    }

    if (pathname === 'episodes' || url.startsWith('rezka://episodes')) {
      const id = query.get('id');
      const tr = query.get('tr') || '0';
      const season = query.get('season') || '1';
      const movieUrl = query.get('movie_url') || '';
      const isSeries = query.get('is_series') === '1';

      let voices = prevVoices;
      if (!voices.length && movieUrl) {
        try {
          const details = await rezka.getDetails(movieUrl);
          if (details.translators?.length) {
            voices = details.translators.map((t, idx) => ({
              index: idx,
              title: t.name,
              rawTitle: t.name,
              kind: 'mvo',
              groupTitle: 'Озвучка',
              url: `rezka://episodes?id=${id}&tr=${t.id}&movie_url=${encodeURIComponent(movieUrl)}&is_series=${isSeries ? 1 : 0}`,
              active: String(t.id) === String(tr)
            }));
          }
        } catch {}
      }

      const activeVoice = voices.find(v => v.url && v.url.includes(`tr=${tr}`)) || voices.find(v => v.active) || voices[0];
      const voiceName = activeVoice ? activeVoice.title : '';

      if (!isSeries) {
        return {
          videos: [{
            index: 0,
            title: movie?.title || movie?.name || 'Фильм',
            season: 0,
            episode: 0,
            voice_name: voiceName,
            method: 'call',
            url: `rezka://stream?id=${id}&tr=${tr}&is_movie=1&movie_url=${encodeURIComponent(movieUrl)}`,
            quality: 'FHD',
            qualities: {},
            headers: null,
            subtitles: []
          }],
          seasons: [],
          voices: voices.map(v => ({
            ...v,
            active: v.url.includes(`tr=${tr}`)
          })),
          similars: []
        };
      }

      const epData = await rezka.getEpisodes(id, tr, movieUrl);
      const seasons = (epData.seasons || []).map((s, idx) => {
        const sNum = parseInt(s.id ?? s.season, 10) || (idx + 1);
        const sTitle = s.name || s.title || `${sNum} сезон`;
        return {
          index: idx,
          title: sTitle,
          season: sNum,
          url: `rezka://episodes?id=${id}&tr=${tr}&season=${sNum}&movie_url=${encodeURIComponent(movieUrl)}&is_series=1`,
          active: String(sNum) === String(season)
        };
      });

      const activeSeasonNum = season || seasons[0]?.season || 1;
      const filteredEps = (epData.episodes || []).filter(e => String(e.season) === String(activeSeasonNum));

      const videos = filteredEps.map((ep, idx) => ({
        index: idx,
        title: ep.name || `${ep.episode} серия`,
        season: parseInt(ep.season, 10),
        episode: parseInt(ep.episode, 10),
        voice_name: voiceName,
        method: 'call',
        url: `rezka://stream?id=${id}&tr=${tr}&season=${ep.season}&episode=${ep.episode}&movie_url=${encodeURIComponent(movieUrl)}&is_movie=0`,
        quality: 'FHD',
        qualities: {},
        headers: null,
        subtitles: []
      }));

      return {
        videos,
        seasons,
        voices: voices.map(v => ({
          ...v,
          active: v.url.includes(`tr=${tr}`)
        })),
        similars: []
      };
    }
  } catch (err) {
    return {
      error: `Ошибка HDRezka: ${err.message}`,
      videos: [],
      seasons: prevSeasons,
      voices: prevVoices,
      similars: []
    };
  }
}

async function handleRezkaStreamResolve({ url }) {
  const u = new URL(url);
  const q = u.searchParams;
  const id = q.get('id');
  const tr = q.get('tr');
  const season = q.get('season') ? parseInt(q.get('season'), 10) : null;
  const episode = q.get('episode') ? parseInt(q.get('episode'), 10) : null;
  const isMovie = q.get('is_movie') === '1';
  const movieUrl = q.get('movie_url');

  const streamData = await rezka.getStream({
    id,
    translatorId: tr,
    season,
    episode,
    isMovie,
    refererUrl: movieUrl
  });

  const cleanedQualities = {};
  for (const [qk, qv] of Object.entries(streamData.qualities || {})) {
    if (/ultra|\b2k\b|\b4k\b|1440|2160|uhd|prem/i.test(qk)) continue; // Strictly no HDRezka Premium qualities
    if (rezka.isKnownStubStreamUrl && rezka.isKnownStubStreamUrl(qv)) continue;
    cleanedQualities[qk] = qv;
  }

  const order = ['1080p', '720p', '480p', '360p', 'auto'];
  let finalUrl = '';
  for (const ord of order) {
    if (cleanedQualities[ord]) {
      finalUrl = cleanedQualities[ord];
      break;
    }
  }
  if (!finalUrl) {
    finalUrl = Object.values(cleanedQualities)[0] || '';
  }
  if (!finalUrl || (rezka.isKnownStubStreamUrl && rezka.isKnownStubStreamUrl(finalUrl))) {
    throw new Error('Этого фильма нет на HDRezka');
  }

  return {
    url: finalUrl,
    headers: streamData.headers,
    qualities: cleanedQualities,
    subtitles: streamData.subtitles || [],
    streamType: 'mp4'
  };
}

async function handleKinogoBalancerQuery({ url, movie }) {
  try {
    const parsed = new URL(url.replace('kinogo://', 'http://kinogo.local/'));
    const action = parsed.pathname.replace(/^\/+/, ''); // 'details' or 'episodes'
    const embedOverride = parsed.searchParams.get('embed') || '';
    const reqSeason = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
    const reqAudio = parseInt(parsed.searchParams.get('audio') || '0', 10) || 0;

    let data = null;
    if (action === 'episodes' && embedOverride) {
      data = await kinogo.fetchEmbedMakePlayer(embedOverride, 'https://kinogo.uk/');
    } else {
      const ext = movie ? await resolveExternalIds(movie) : {};
      const enriched = {
        ...(movie || {}),
        imdb_id: movie?.imdb_id || ext.imdb_id || '',
        kinopoisk_id: movie?.kinopoisk_id || ext.kinopoisk_id || ''
      };
      data = await kinogo.getKinogoDetails(enriched);
    }

    if (!data || (!data.source?.hls && (!data.seasons || !data.seasons.length))) {
      return {
        error: `«${movie?.title || 'Видео'}» не найден в KinoGo. Выберите другой источник.`,
        videos: [],
        seasons: [],
        voices: [],
        similars: []
      };
    }

    const encEmbed = encodeURIComponent(data.embedUrl || '');

    // TV Series on KinoGo
    if (data.isSeries && Array.isArray(data.seasons) && data.seasons.length > 0) {
      const sortedSeasons = [...data.seasons].sort((a, b) => Number(a.season) - Number(b.season));
      const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
      const activeSeasonNum = Number(activeSeasonObj.season) || 1;
      const rawEps = Array.isArray(activeSeasonObj.episodes) ? activeSeasonObj.episodes : [];

      // Collect audio track names from the first episode that has them
      const firstWithAudio = rawEps.find(ep => ep?.audio?.names?.length) || rawEps[0];
      const audioNames = Array.isArray(firstWithAudio?.audio?.names) && firstWithAudio.audio.names.length > 0
        ? firstWithAudio.audio.names
        : ['Русский'];
      const safeAudioIdx = Math.min(Math.max(0, reqAudio), audioNames.length - 1);

      const voices = audioNames.map((vName, idx) => ({
        index: idx,
        title: String(vName || 'Озвучка').trim(),
        rawTitle: String(vName || 'Озвучка').trim(),
        kind: 'mvo',
        groupTitle: 'Озвучка',
        url: `kinogo://episodes?embed=${encEmbed}&season=${activeSeasonNum}&audio=${idx}`,
        active: idx === safeAudioIdx
      }));

      const seasons = sortedSeasons.map((s, idx) => {
        const sNum = Number(s.season) || (idx + 1);
        return {
          index: idx,
          title: `Сезон ${sNum}`,
          season: sNum,
          url: `kinogo://episodes?embed=${encEmbed}&season=${sNum}&audio=${safeAudioIdx}`,
          active: sNum === activeSeasonNum
        };
      });

      const videos = rawEps
        .filter(ep => ep && ep.hls && !kinogo.isAdUrl(ep.hls))
        .map((ep, idx) => {
          const epNum = parseInt(ep.episode, 10) || (idx + 1);
          const epAudioNames = Array.isArray(ep?.audio?.names) ? ep.audio.names : audioNames;
          const epAudioIdx = Math.min(safeAudioIdx, Math.max(0, epAudioNames.length - 1));
          const vTitle = epAudioNames[epAudioIdx] || audioNames[safeAudioIdx] || 'Озвучка';
          const subs = Array.isArray(ep.cc)
            ? ep.cc.filter(c => c && c.url && !kinogo.isAdUrl(c.url)).map(c => ({ label: c.name || 'Субтитры', url: c.url }))
            : [];
          return {
            index: idx,
            title: `Серия ${epNum}`,
            voice_name: vTitle,
            season: activeSeasonNum,
            episode: epNum,
            quality: 'HD',
            method: 'play',
            url: ep.hls,
            headers: {
              ...(data.headers || {}),
              'X-Oulo-Audio': String(epAudioIdx)
            },
            qualities: { 'Auto HD': ep.hls },
            subtitles: subs,
            streamType: 'hls'
          };
        });

      return { videos, seasons, voices, similars: [] };
    }

    // Movie on KinoGo
    const src = data.source;
    const audioNames = Array.isArray(src?.audioNames) && src.audioNames.length > 0 ? src.audioNames : ['Русский'];
    const videos = audioNames.map((vName, idx) => ({
      index: idx,
      title: String(vName || 'Озвучка').trim(),
      voice_name: String(vName || 'Озвучка').trim(),
      season: 0,
      episode: 0,
      quality: 'FHD',
      method: 'play',
      url: src.hls,
      headers: {
        ...(data.headers || {}),
        'X-Oulo-Audio': String(idx)
      },
      qualities: { 'Auto HD': src.hls },
      subtitles: src.cc || [],
      streamType: 'hls'
    }));

    return { videos, seasons: [], voices: [], similars: [] };
  } catch (err) {
    return {
      error: `Ошибка KinoGo: ${err.message}`,
      videos: [],
      seasons: [],
      voices: [],
      similars: []
    };
  }
}

function buildFilmcehennemiVoiceChoices(audioTracks) {
  const raw = Array.isArray(audioTracks) && audioTracks.length > 0
    ? audioTracks
    : [{ index: 0, name: 'Türkçe / Original', lang: 'tur', isDefault: true }];

  const isTrTrack = (t) => /t[uü]rk[cç]e|dublaj/i.test(t.name || '') || t.lang === 'tur' || t.lang === 'tr';
  const dubTrack = raw.find(isTrTrack) || null;
  const origTrack = raw.find(t => !isTrTrack(t)) || (!dubTrack ? raw[0] : null);

  const choices = [];
  if (dubTrack) {
    choices.push({
      id: `dub_${dubTrack.index}`,
      audioIdx: dubTrack.index,
      title: 'Türkçe Dublaj',
      rawTitle: dubTrack.rawName || 'Türkçe Dublaj',
      kind: 'dub',
      defaultSubtitle: ''
    });
  }
  if (origTrack) {
    choices.push({
      id: `orig_sub_${origTrack.index}`,
      audioIdx: origTrack.index,
      title: 'Orijinal + Türkçe Altyazı',
      rawTitle: 'Orijinal + Türkçe Altyazı',
      kind: 'sub',
      defaultSubtitle: 'tr'
    });
    choices.push({
      id: `orig_${origTrack.index}`,
      audioIdx: origTrack.index,
      title: 'Orijinal (Altyazısız)',
      rawTitle: origTrack.rawName || 'Original (EN)',
      kind: 'orig',
      defaultSubtitle: ''
    });
  }
  return choices.length > 0 ? choices : [{
    id: 'default_0',
    audioIdx: 0,
    title: 'Orijinal + Türkçe Altyazı',
    rawTitle: 'Orijinal + Türkçe Altyazı',
    kind: 'sub',
    defaultSubtitle: 'tr'
  }];
}

async function handleFilmcehennemiBalancerQuery({ url, movie }) {
  try {
    const parsed = new URL(url.replace('filmcehennemi://', 'http://filmcehennemi.local/'));
    const pageOverride = parsed.searchParams.get('page') || '';
    const reqSeason = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
    const reqAudioParam = parsed.searchParams.get('audio');
    const reqAudio = reqAudioParam !== null ? parseInt(reqAudioParam, 10) : -1;
    const reqSub = parsed.searchParams.get('sub') || '';

    const ext = movie ? await resolveExternalIds(movie) : {};
    const enriched = {
      ...(movie || {}),
      imdb_id: movie?.imdb_id || ext.imdb_id || '',
      kinopoisk_id: movie?.kinopoisk_id || ext.kinopoisk_id || ''
    };

    const data = await filmcehennemi.getFilmcehennemiDetails(enriched);
    if (!data) {
      return {
        error: `«${movie?.title || 'Видео'}» не найден в FilmCehennemi. Выберите другой источник.`,
        videos: [],
        seasons: [],
        voices: [],
        similars: []
      };
    }

    // TV Series on FilmCehennemi
    if (data.isSeries && Array.isArray(data.seasons) && data.seasons.length > 0) {
      const sortedSeasons = [...data.seasons].sort((a, b) => Number(a.season) - Number(b.season));
      const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
      const activeSeasonNum = Number(activeSeasonObj.season) || 1;
      const choices = buildFilmcehennemiVoiceChoices(data.audioTracks);
      const activeChoice = (reqAudio >= 0
        ? choices.find(c => c.audioIdx === reqAudio && c.defaultSubtitle === reqSub)
          || choices.find(c => c.audioIdx === reqAudio)
        : null) || choices[0];
      const encPage = encodeURIComponent(pageOverride || data.pageUrl || '');

      const voices = choices.map((c, idx) => ({
        index: idx,
        title: c.title,
        rawTitle: c.rawTitle,
        kind: c.kind,
        groupTitle: 'Seslendirme',
        url: `filmcehennemi://episodes?page=${encPage}&season=${activeSeasonNum}&audio=${c.audioIdx}&sub=${encodeURIComponent(c.defaultSubtitle)}`,
        active: c.id === activeChoice.id
      }));

      const seasons = sortedSeasons.map((s, idx) => {
        const sNum = Number(s.season) || (idx + 1);
        return {
          index: idx,
          title: `Сезон ${sNum}`,
          season: sNum,
          url: `filmcehennemi://episodes?page=${encPage}&season=${sNum}&audio=${activeChoice.audioIdx}&sub=${encodeURIComponent(activeChoice.defaultSubtitle)}`,
          active: sNum === activeSeasonNum
        };
      });

      const videos = (activeSeasonObj.episodes || []).map((ep, idx) => ({
        index: idx,
        title: `Серия ${ep.episode}`,
        voice_name: activeChoice.title,
        season: activeSeasonNum,
        episode: ep.episode,
        quality: 'FHD',
        method: 'call',
        url: `filmcehennemi://play?page=${encodeURIComponent(ep.url)}&audio=${activeChoice.audioIdx}&sub=${encodeURIComponent(activeChoice.defaultSubtitle)}`,
        defaultSubtitle: activeChoice.defaultSubtitle,
        qualities: {},
        subtitles: [],
        streamType: 'hls'
      }));

      return { videos, seasons, voices, similars: [] };
    }

    // Movie on FilmCehennemi
    const stream = data.stream;
    const choices = buildFilmcehennemiVoiceChoices(stream?.audioTracks);
    const topQuality = (Array.isArray(stream?.qualities) && stream.qualities[0]) || '1080p';
    const baseQualities = {};
    if (Array.isArray(stream?.qualities) && stream.qualities.length > 1) {
      for (const q of stream.qualities) baseQualities[q] = stream.masterUrl;
    } else {
      baseQualities[topQuality] = stream.masterUrl;
    }

    const videos = choices.map((c, idx) => ({
      index: idx,
      title: c.title,
      voice_name: c.title,
      season: 0,
      episode: 0,
      quality: topQuality,
      method: 'play',
      url: stream.masterUrl,
      defaultSubtitle: c.defaultSubtitle,
      headers: {
        ...(stream.headers || {}),
        'X-Oulo-Audio': String(c.audioIdx)
      },
      qualities: { ...baseQualities },
      subtitles: stream.subtitles || [],
      streamType: 'hls'
    }));

    return { videos, seasons: [], voices: [], similars: [] };
  } catch (err) {
    return {
      error: `Ошибка FilmCehennemi: ${err.message}`,
      videos: [],
      seasons: [],
      voices: [],
      similars: []
    };
  }
}

async function handleFilmcehennemiStreamResolve({ url }) {
  const parsed = new URL(url.replace('filmcehennemi://', 'http://filmcehennemi.local/'));
  const epUrl = parsed.searchParams.get('page') || '';
  const audioIdx = parseInt(parsed.searchParams.get('audio') || '0', 10);
  const subPref = parsed.searchParams.get('sub') || '';
  if (!epUrl || !/^https?:\/\//i.test(epUrl)) {
    throw new Error('Некорректная ссылка серии FilmCehennemi');
  }
  const stream = await filmcehennemi.resolvePageStream(epUrl);
  if (!stream || !stream.masterUrl) {
    throw new Error('Поток не найден на FilmCehennemi');
  }
  const safeAudioIdx = Number.isFinite(audioIdx) && audioIdx >= 0 ? audioIdx : (stream.audioTracks?.[0]?.index || 0);
  const topQ = (stream.qualities && stream.qualities[0]) || '1080p';
  const qualities = { [topQ]: stream.masterUrl };
  return {
    url: stream.masterUrl,
    streamType: 'hls',
    defaultSubtitle: subPref,
    headers: {
      ...(stream.headers || {}),
      'X-Oulo-Audio': String(safeAudioIdx)
    },
    qualities,
    subtitles: stream.subtitles || []
  };
}

async function handleFilmpalastBalancerQuery({ url, movie }) {
  try {
    const parsed = new URL(url.replace('filmpalast://', 'http://filmpalast.local/'));
    const reqSeason = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
    const reqSub = parsed.searchParams.get('sub') || '';

    const ext = movie ? await resolveExternalIds(movie) : {};
    const enriched = {
      ...(movie || {}),
      imdb_id: movie?.imdb_id || ext.imdb_id || ''
    };

    const data = await filmpalast.getFilmpalastDetails(enriched);
    if (!data) {
      return {
        error: `«${movie?.title || movie?.name || 'Video'}» wurde auf FilmPalast nicht gefunden. Wählen Sie eine andere Quelle.`,
        videos: [],
        seasons: [],
        voices: [],
        similars: []
      };
    }

    const deVoices = [
      { id: 'de', title: 'Deutsch (HD)', sub: '' },
      { id: 'de_sub', title: 'Deutsch + Deutsche Untertitel', sub: 'de' },
      { id: 'de_ru', title: 'Deutsch + Russische Untertitel (RU)', sub: 'ru' }
    ];
    const activeVoice = deVoices.find(v => v.sub === reqSub) || deVoices[0];

    if (data.isSeries && Array.isArray(data.seasons) && data.seasons.length > 0) {
      const sortedSeasons = [...data.seasons].sort((a, b) => Number(a.season) - Number(b.season));
      const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
      const activeSeasonNum = Number(activeSeasonObj.season) || 1;

      const voices = deVoices.map((v, idx) => ({
        index: idx,
        title: v.title,
        rawTitle: v.title,
        kind: v.sub ? 'sub' : 'dub',
        groupTitle: 'Deutsch',
        url: `filmpalast://episodes?season=${activeSeasonNum}&sub=${encodeURIComponent(v.sub)}`,
        active: v.id === activeVoice.id
      }));

      const seasons = sortedSeasons.map((s, idx) => {
        const sNum = Number(s.season) || (idx + 1);
        return {
          index: idx,
          title: `Сезон ${sNum}`,
          season: sNum,
          url: `filmpalast://episodes?season=${sNum}&sub=${encodeURIComponent(activeVoice.sub)}`,
          active: sNum === activeSeasonNum
        };
      });

      const videos = (activeSeasonObj.episodes || []).map((ep, idx) => {
        const epNum = parseInt(ep.episode, 10) || (idx + 1);
        const q = new URLSearchParams();
        q.set('page', ep.url || '');
        q.set('season', String(activeSeasonNum));
        q.set('episode', String(epNum));
        if (enriched.imdb_id) q.set('imdb', enriched.imdb_id);
        if (activeVoice.sub) q.set('sub', activeVoice.sub);
        return {
          index: idx,
          title: `Серия ${epNum}`,
          voice_name: activeVoice.title,
          season: activeSeasonNum,
          episode: epNum,
          quality: '1080p',
          method: 'call',
          url: `filmpalast://play?${q.toString()}`,
          defaultSubtitle: activeVoice.sub,
          qualities: {},
          subtitles: [],
          streamType: 'hls'
        };
      });

      return { videos, seasons, voices, similars: [] };
    }

    // Movie on FilmPalast (always enrich with German + Russian + English subtitles)
    const st = data.stream;
    const extSubs = enriched.imdb_id
      ? await origsubs.fetchExternalSubtitles(enriched.imdb_id, 0, 0, 'de').catch(() => [])
      : [];
    const mergedSubs = origsubs.mergeSubtitles(st.subtitles || [], extSubs, 'de');
    const topQ = (st.qualities && st.qualities[0]) || '1080p';
    const videos = deVoices.map((v, idx) => ({
      index: idx,
      title: v.title,
      voice_name: v.title,
      season: 0,
      episode: 0,
      quality: topQ,
      method: 'play',
      url: st.masterUrl,
      defaultSubtitle: v.sub,
      headers: st.headers || null,
      qualities: { [topQ]: st.masterUrl },
      subtitles: mergedSubs,
      streamType: st.streamType || 'hls'
    }));
    return { videos, seasons: [], voices: [], similars: [] };
  } catch (err) {
    return {
      error: `FilmPalast Fehler: ${err.message}`,
      videos: [],
      seasons: [],
      voices: [],
      similars: []
    };
  }
}

async function handleFilmpalastStreamResolve({ url }) {
  const parsed = new URL(url.replace('filmpalast://', 'http://filmpalast.local/'));
  const epUrl = parsed.searchParams.get('page') || '';
  const subPref = parsed.searchParams.get('sub') || '';
  const imdbId = parsed.searchParams.get('imdb') || '';
  const season = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
  const episode = parseInt(parsed.searchParams.get('episode') || '0', 10) || 0;
  if (!epUrl || !/^https?:\/\//i.test(epUrl)) {
    throw new Error('Ungültiger FilmPalast-Link');
  }
  const [st, extSubs] = await Promise.all([
    filmpalast.resolvePageStream(epUrl),
    imdbId ? origsubs.fetchExternalSubtitles(imdbId, season, episode, 'de').catch(() => []) : Promise.resolve([])
  ]);
  if (!st || !st.masterUrl) {
    throw new Error('Stream auf FilmPalast nicht gefunden');
  }
  const topQ = (st.qualities && st.qualities[0]) || '1080p';
  return {
    url: st.masterUrl,
    streamType: st.streamType || 'hls',
    defaultSubtitle: subPref,
    headers: st.headers || null,
    qualities: { [topQ]: st.masterUrl },
    subtitles: origsubs.mergeSubtitles(st.subtitles || [], extSubs, subPref === 'ru' ? 'ru' : 'de')
  };
}

async function handleVidsrcBalancerQuery({ url, movie }) {
  try {
    const parsed = new URL(url.replace('vidsrc://', 'http://vidsrc.local/'));
    const reqSeason = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
    const reqSubParam = parsed.searchParams.get('sub');

    const ext = movie ? await resolveExternalIds(movie) : {};
    const enriched = {
      ...(movie || {}),
      imdb_id: movie?.imdb_id || ext.imdb_id || ''
    };

    const isTv = !!(enriched.serial === 1 || enriched.type === 'tv' || (enriched.name && !enriched.title));
    let data = await vidsrc.getVidsrcDetails(enriched);
    // Verify TV stream availability on VidSrc before committing (guards against upstream 403 rate-limits)
    if (data && data.isSeries) {
      const firstS = data.seasons?.[0]?.season || 1;
      const probe = await vidsrc.resolveTvEpisodeStream(data.tmdbId, firstS, 1).catch(() => null);
      if (!probe || !probe.masterUrl) data = null;
    }

    // Seamless fallback to verified 1080p English original-audio stream if VidSrc is rate-limited
    if (!data) {
      const fb = await origsubs.discoverOriginalSource(enriched, 'en');
      if (fb) {
        const enVoices = [
          { id: 'en', title: 'English (HD)', sub: '' },
          { id: 'en_cc', title: 'English + CC Subtitles', sub: 'en' }
        ];
        const activeVoice = (reqSubParam !== null ? enVoices.find(v => v.sub === reqSubParam) : null) || enVoices[0];

        if (fb.isSeries && Array.isArray(fb.seasons) && fb.seasons.length > 0) {
          const sortedSeasons = [...fb.seasons].sort((a, b) => Number(a.season) - Number(b.season));
          const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
          const activeSeasonNum = Number(activeSeasonObj.season) || 1;
          const voices = enVoices.map((v, idx) => ({
            index: idx,
            title: v.title,
            rawTitle: v.title,
            kind: v.sub ? 'sub' : 'orig',
            groupTitle: 'English',
            url: `vidsrc://episodes?season=${activeSeasonNum}&sub=${encodeURIComponent(v.sub)}`,
            active: v.id === activeVoice.id
          }));
          const seasons = sortedSeasons.map((s, idx) => {
            const sNum = Number(s.season) || (idx + 1);
            return {
              index: idx,
              title: `Сезон ${sNum}`,
              season: sNum,
              url: `vidsrc://episodes?season=${sNum}&sub=${encodeURIComponent(activeVoice.sub)}`,
              active: sNum === activeSeasonNum
            };
          });
          const videos = (activeSeasonObj.episodes || []).map((ep, idx) => {
            const epNum = parseInt(ep.episode, 10) || (idx + 1);
            const q = new URLSearchParams();
            q.set('provider', fb.provider);
            q.set('lang', 'en');
            q.set('sub', activeVoice.sub);
            q.set('season', String(activeSeasonNum));
            q.set('episode', String(epNum));
            if (fb.imdbId) q.set('imdb', fb.imdbId);
            if (fb.provider === 'filmcehennemi') {
              q.set('page', ep.url || '');
              q.set('audio', String(fb.audioIdx ?? 0));
            } else if (fb.provider === 'rezka') {
              q.set('rezka_id', String(fb.rezkaId || ''));
              q.set('tr', String(fb.translatorId || '238'));
              q.set('movie_url', fb.movieUrl || '');
            } else if (fb.provider === 'kinogo') {
              q.set('hls', ep.hls || '');
              q.set('audio', String(fb.audioIdx ?? 0));
              q.set('ref', fb.headers?.Referer || 'https://kinogo.uk/');
            }
            return {
              index: idx,
              title: `Серия ${epNum}`,
              voice_name: activeVoice.title,
              season: activeSeasonNum,
              episode: epNum,
              quality: '1080p',
              method: 'call',
              url: `origsubs://play?${q.toString()}`,
              defaultSubtitle: activeVoice.sub,
              qualities: {},
              subtitles: [],
              streamType: 'hls'
            };
          });
          return { videos, seasons, voices, similars: [] };
        } else if (!fb.isSeries && fb.stream?.url) {
          const st = fb.stream;
          const qualitiesMap = (st.qualitiesMap && Object.keys(st.qualitiesMap).length > 0)
            ? st.qualitiesMap
            : { [(Array.isArray(st.qualities) && st.qualities[0]) || '1080p']: st.url };
          const topQ = Object.keys(qualitiesMap)[0] || '1080p';
          const videos = enVoices.map((v, idx) => ({
            index: idx,
            title: v.title,
            voice_name: v.title,
            season: 0,
            episode: 0,
            quality: topQ,
            method: 'play',
            url: st.url,
            defaultSubtitle: v.sub,
            headers: st.headers || null,
            qualities: { ...qualitiesMap },
            subtitles: st.subtitles || [],
            streamType: st.streamType || 'hls'
          }));
          return { videos, seasons: [], voices: [], similars: [] };
        }
      }
      return {
        error: `«${movie?.title || movie?.name || 'Video'}» was not found on VidSrc. Please try another source.`,
        videos: [],
        seasons: [],
        voices: [],
        similars: []
      };
    }

    const enVoices = [
      { id: 'en', title: 'English (HD)', sub: '' },
      { id: 'en_cc', title: 'English + CC Subtitles', sub: 'en' }
    ];
    const activeVoice = (reqSubParam !== null ? enVoices.find(v => v.sub === reqSubParam) : null) || enVoices[0];

    if (data.isSeries && Array.isArray(data.seasons) && data.seasons.length > 0) {
      const sortedSeasons = [...data.seasons].sort((a, b) => Number(a.season) - Number(b.season));
      const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
      const activeSeasonNum = Number(activeSeasonObj.season) || 1;

      const voices = enVoices.map((v, idx) => ({
        index: idx,
        title: v.title,
        rawTitle: v.title,
        kind: v.sub ? 'sub' : 'orig',
        groupTitle: 'English',
        url: `vidsrc://episodes?season=${activeSeasonNum}&sub=${encodeURIComponent(v.sub)}`,
        active: v.id === activeVoice.id
      }));

      const seasons = sortedSeasons.map((s, idx) => {
        const sNum = Number(s.season) || (idx + 1);
        return {
          index: idx,
          title: `Сезон ${sNum}`,
          season: sNum,
          url: `vidsrc://episodes?season=${sNum}&sub=${encodeURIComponent(activeVoice.sub)}`,
          active: sNum === activeSeasonNum
        };
      });

      const videos = (activeSeasonObj.episodes || []).map((ep, idx) => {
        const epNum = parseInt(ep.episode, 10) || (idx + 1);
        const q = new URLSearchParams();
        q.set('tmdb', String(data.tmdbId));
        q.set('season', String(activeSeasonNum));
        q.set('episode', String(epNum));
        if (enriched.imdb_id) q.set('imdb', enriched.imdb_id);
        if (activeVoice.sub) q.set('sub', activeVoice.sub);
        return {
          index: idx,
          title: `Серия ${epNum}`,
          voice_name: activeVoice.title,
          season: activeSeasonNum,
          episode: epNum,
          quality: '1080p',
          method: 'call',
          url: `vidsrc://play?${q.toString()}`,
          defaultSubtitle: activeVoice.sub,
          qualities: {},
          subtitles: [],
          streamType: 'hls'
        };
      });

      return { videos, seasons, voices, similars: [] };
    }

    // Movie on VidSrc
    const st = data.stream;
    const extSubs = enriched.imdb_id ? await origsubs.fetchExternalSubtitles(enriched.imdb_id, 0, 0, 'en').catch(() => []) : [];
    const mergedSubs = origsubs.mergeSubtitles(st.subtitles || [], extSubs, 'en');
    const topQ = (st.qualities && st.qualities[0]) || '1080p';
    const videos = enVoices.map((v, idx) => ({
      index: idx,
      title: v.title,
      voice_name: v.title,
      season: 0,
      episode: 0,
      quality: topQ,
      method: 'play',
      url: st.masterUrl,
      defaultSubtitle: v.sub,
      headers: st.headers || null,
      qualities: { [topQ]: st.masterUrl },
      subtitles: mergedSubs,
      streamType: 'hls'
    }));

    return { videos, seasons: [], voices: [], similars: [] };
  } catch (err) {
    return {
      error: `VidSrc Error: ${err.message}`,
      videos: [],
      seasons: [],
      voices: [],
      similars: []
    };
  }
}

async function handleVidsrcStreamResolve({ url }) {
  const parsed = new URL(url.replace('vidsrc://', 'http://vidsrc.local/'));
  const tmdbId = parsed.searchParams.get('tmdb') || '';
  const season = parseInt(parsed.searchParams.get('season') || '1', 10) || 1;
  const episode = parseInt(parsed.searchParams.get('episode') || '1', 10) || 1;
  const imdbId = parsed.searchParams.get('imdb') || '';
  const subPref = parsed.searchParams.get('sub') || '';

  const [st, extSubs] = await Promise.all([
    vidsrc.resolveTvEpisodeStream(tmdbId, season, episode),
    imdbId ? origsubs.fetchExternalSubtitles(imdbId, season, episode, 'en').catch(() => []) : Promise.resolve([])
  ]);
  if (!st || !st.masterUrl) {
    throw new Error('Could not resolve English episode stream from VidSrc');
  }
  const topQ = (st.qualities && st.qualities[0]) || '1080p';
  return {
    url: st.masterUrl,
    streamType: 'hls',
    defaultSubtitle: subPref,
    headers: st.headers || null,
    qualities: { [topQ]: st.masterUrl },
    subtitles: origsubs.mergeSubtitles(st.subtitles || [], extSubs, 'en')
  };
}

function buildOrigSubsChoices(prefLang) {
  if (prefLang === 'tr') {
    return [
      { id: 'tr', title: 'Orijinal + Türkçe Altyazı', sub: 'tr' },
      { id: 'en', title: 'Orijinal + English CC', sub: 'en' },
      { id: 'off', title: 'Orijinal (Altyazısız)', sub: '' }
    ];
  }
  if (prefLang === 'de') {
    return [
      { id: 'de', title: 'Original + Deutsche Untertitel', sub: 'de' },
      { id: 'ru', title: 'Original + Russische Untertitel (RU)', sub: 'ru' },
      { id: 'en', title: 'Original + English CC', sub: 'en' },
      { id: 'off', title: 'Original (Ohne Untertitel)', sub: '' }
    ];
  }
  if (prefLang === 'en') {
    return [
      { id: 'en', title: 'Original + English CC', sub: 'en' },
      { id: 'off', title: 'Original (No Subtitles)', sub: '' }
    ];
  }
  return [
    { id: 'ru', title: 'Оригинал + Русские субтитры', sub: 'ru' },
    { id: 'en', title: 'Оригинал + English CC', sub: 'en' },
    { id: 'off', title: 'Оригинал (без субтитров)', sub: '' }
  ];
}

async function handleOrigSubsBalancerQuery({ url, movie }) {
  try {
    const parsed = new URL(url.replace('origsubs://', 'http://origsubs.local/'));
    const prefLang = normalizeLang(parsed.searchParams.get('lang') || 'ru');
    const reqSeason = parseInt(parsed.searchParams.get('season') || '0', 10) || 0;
    const reqSubParam = parsed.searchParams.get('sub');

    const ext = movie ? await resolveExternalIds(movie) : {};
    const enriched = {
      ...(movie || {}),
      imdb_id: movie?.imdb_id || ext.imdb_id || '',
      kinopoisk_id: movie?.kinopoisk_id || ext.kinopoisk_id || ''
    };

    const data = await origsubs.discoverOriginalSource(enriched, prefLang);
    if (!data) {
      return {
        error: prefLang === 'tr'
          ? `«${movie?.title || 'Video'}» için orijinal ses kaynağı bulunamadı.`
          : prefLang === 'de'
            ? `Keine Originalton-Quelle für «${movie?.title || 'Video'}» gefunden.`
            : prefLang === 'en'
              ? `No original-audio source found for «${movie?.title || 'Video'}».`
              : `Оригинальная дорожка для «${movie?.title || 'Видео'}» не найдена. Выберите другой источник.`,
        videos: [],
        seasons: [],
        voices: [],
        similars: []
      };
    }

    const choices = buildOrigSubsChoices(prefLang);
    const activeChoice = (reqSubParam !== null
      ? choices.find(c => c.sub === reqSubParam)
      : null) || choices[0];

    // TV Series in Original Audio + External Subtitles
    if (data.isSeries && Array.isArray(data.seasons) && data.seasons.length > 0) {
      const sortedSeasons = [...data.seasons].sort((a, b) => Number(a.season) - Number(b.season));
      const activeSeasonObj = sortedSeasons.find(s => Number(s.season) === reqSeason) || sortedSeasons[0];
      const activeSeasonNum = Number(activeSeasonObj.season) || 1;

      const voices = choices.map((c, idx) => ({
        index: idx,
        title: c.title,
        rawTitle: c.title,
        kind: c.sub ? 'sub' : 'orig',
        groupTitle: prefLang === 'tr' ? 'Altyazı Modu' : 'Субтитры',
        url: `origsubs://episodes?lang=${prefLang}&season=${activeSeasonNum}&sub=${encodeURIComponent(c.sub)}`,
        active: c.id === activeChoice.id
      }));

      const seasons = sortedSeasons.map((s, idx) => {
        const sNum = Number(s.season) || (idx + 1);
        return {
          index: idx,
          title: `Сезон ${sNum}`,
          season: sNum,
          url: `origsubs://episodes?lang=${prefLang}&season=${sNum}&sub=${encodeURIComponent(activeChoice.sub)}`,
          active: sNum === activeSeasonNum
        };
      });

      const videos = (activeSeasonObj.episodes || []).map((ep, idx) => {
        const epNum = parseInt(ep.episode, 10) || (idx + 1);
        const q = new URLSearchParams();
        q.set('provider', data.provider);
        q.set('lang', prefLang);
        q.set('sub', activeChoice.sub);
        q.set('season', String(activeSeasonNum));
        q.set('episode', String(epNum));
        if (data.imdbId) q.set('imdb', data.imdbId);
        if (data.provider === 'vidsrc') {
          q.set('tmdb', String(data.tmdbId || ''));
        } else if (data.provider === 'filmcehennemi') {
          q.set('page', ep.url || '');
          q.set('audio', String(data.audioIdx ?? 0));
        } else if (data.provider === 'rezka') {
          q.set('rezka_id', String(data.rezkaId || ''));
          q.set('tr', String(data.translatorId || '238'));
          q.set('movie_url', data.movieUrl || '');
        } else if (data.provider === 'kinogo') {
          q.set('hls', ep.hls || '');
          q.set('audio', String(data.audioIdx ?? 0));
          q.set('ref', data.headers?.Referer || 'https://kinogo.uk/');
        }
        return {
          index: idx,
          title: `Серия ${epNum}`,
          voice_name: activeChoice.title,
          season: activeSeasonNum,
          episode: epNum,
          quality: 'FHD',
          method: 'call',
          url: `origsubs://play?${q.toString()}`,
          defaultSubtitle: activeChoice.sub,
          qualities: {},
          subtitles: [],
          streamType: 'hls'
        };
      });

      return { videos, seasons, voices, similars: [] };
    }

    // Movie in Original Audio + External Subtitles
    const st = data.stream;
    const qualitiesMap = (st.qualitiesMap && Object.keys(st.qualitiesMap).length > 0)
      ? st.qualitiesMap
      : { [(Array.isArray(st.qualities) && st.qualities[0]) || '1080p']: st.url };
    const topQ = Object.keys(qualitiesMap)[0] || '1080p';

    const videos = choices.map((c, idx) => ({
      index: idx,
      title: c.title,
      voice_name: c.title,
      season: 0,
      episode: 0,
      quality: topQ,
      method: 'play',
      url: st.url,
      defaultSubtitle: c.sub,
      headers: st.headers || null,
      qualities: { ...qualitiesMap },
      subtitles: st.subtitles || [],
      streamType: st.streamType || 'hls'
    }));

    return { videos, seasons: [], voices: [], similars: [] };
  } catch (err) {
    return {
      error: `Ошибка Оригинал + Субтитры: ${err.message}`,
      videos: [],
      seasons: [],
      voices: [],
      similars: []
    };
  }
}

async function handleOrigSubsStreamResolve({ url }) {
  const parsed = new URL(url.replace('origsubs://', 'http://origsubs.local/'));
  const provider = parsed.searchParams.get('provider') || '';
  const prefLang = normalizeLang(parsed.searchParams.get('lang') || 'ru');
  const subPref = parsed.searchParams.get('sub') || '';
  const season = parseInt(parsed.searchParams.get('season') || '1', 10) || 1;
  const episode = parseInt(parsed.searchParams.get('episode') || '1', 10) || 1;
  const imdbId = parsed.searchParams.get('imdb') || '';

  return origsubs.resolveOriginalEpisode({
    provider,
    tmdbId: parsed.searchParams.get('tmdb') || '',
    pageUrl: parsed.searchParams.get('page') || '',
    audioIdx: parseInt(parsed.searchParams.get('audio') || '0', 10),
    rezkaId: parsed.searchParams.get('rezka_id') || '',
    translatorId: parsed.searchParams.get('tr') || '238',
    movieUrl: parsed.searchParams.get('movie_url') || '',
    hlsUrl: parsed.searchParams.get('hls') || '',
    referer: parsed.searchParams.get('ref') || '',
    season,
    episode,
    imdbId,
    prefLang,
    subPref
  });
}

async function queryZ01Balancer({ url, movie, uid, depth = 0, prevSeasons = [], prevVoices = [] }) {
  if (typeof url === 'string' && url.startsWith('rezka://')) {
    return handleRezkaBalancerQuery({ url, movie, prevSeasons, prevVoices });
  }
  if (typeof url === 'string' && url.startsWith('kinogo://')) {
    return handleKinogoBalancerQuery({ url, movie });
  }
  if (typeof url === 'string' && url.startsWith('filmcehennemi://')) {
    return handleFilmcehennemiBalancerQuery({ url, movie });
  }
  if (typeof url === 'string' && url.startsWith('filmpalast://')) {
    return handleFilmpalastBalancerQuery({ url, movie });
  }
  if (typeof url === 'string' && url.startsWith('vidsrc://')) {
    return handleVidsrcBalancerQuery({ url, movie });
  }
  if (typeof url === 'string' && url.startsWith('origsubs://')) {
    return handleOrigSubsBalancerQuery({ url, movie });
  }
  if (!url || depth > 4) {
    return { videos: [], seasons: prevSeasons, voices: prevVoices, similars: [] };
  }

  const reqUid = uid || ('rave' + crypto.randomBytes(4).toString('hex'));
  let fullUrl = url;

  // If this is a base balancer URL (e.g. https://z01.online/lite/veoveo), attach movie search params
  if (!fullUrl.includes('id=') && !fullUrl.includes('postid=') && !fullUrl.includes('movieid=') && !fullUrl.includes('kinopoisk_id=') && movie) {
    const ext = await resolveExternalIds(movie);
    const enriched = { ...movie, imdb_id: movie.imdb_id || ext.imdb_id, kinopoisk_id: movie.kinopoisk_id || ext.kinopoisk_id };
    const params = buildZ01Params(enriched, reqUid);
    fullUrl = `${fullUrl}${fullUrl.includes('?') ? '&' : '?'}${params.toString()}`;
  } else {
    fullUrl = appendAccountParams(fullUrl, reqUid);
  }

  const { response: res } = await safeFetchPublic(fullUrl, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(15000)
  }, { allowHttp: true });
  const str = await res.text();

  // Check if response is JSON (e.g., error or RCH)
  try {
    const maybeJson = JSON.parse(str);
    if (maybeJson && (maybeJson.rch || maybeJson.accsdb || maybeJson.error)) {
      return {
        error: maybeJson.msg || (maybeJson.rch ? 'Источник требует прямое клиентское подключение (попробуйте другой источник)' : 'Источник недоступен'),
        rch: !!maybeJson.rch,
        videos: [],
        seasons: prevSeasons,
        voices: prevVoices,
        similars: []
      };
    }
  } catch {}

  const items = parseZ01HtmlElements(str, 'videos__item', movie);
  let buttons = parseZ01HtmlElements(str, 'videos__button', movie);

  let seasons = prevSeasons;
  let voices = prevVoices;

  const seasonButtons = buttons.filter(b => isSeasonLabel(b.text));
  if (seasonButtons.length > 0) {
    seasons = seasonButtons.map((b, idx) => ({
      index: idx,
      title: b.text,
      url: b.url,
      active: !!b.active
    }));
    buttons = buttons.filter(b => !isSeasonLabel(b.text));
  }

  if (buttons.length > 0) {
    voices = buttons.map((b, idx) => {
      const vInfo = classifyVoice(b.text);
      return {
        index: idx,
        title: cleanVoiceLabel(b.text),
        rawTitle: b.text,
        kind: vInfo.key,
        groupTitle: vInfo.groupTitle,
        url: b.url,
        active: !!b.active
      };
    });
  }

  // Exact port of z01_online.js parse() branching:
  if (items.length === 1 && items[0].method === 'link' && !items[0].similar) {
    if (seasons.length < 2) {
      seasons = items.map((s, idx) => ({
        index: idx,
        title: s.text,
        url: s.url,
        active: true
      }));
    }
    return queryZ01Balancer({
      url: items[0].url,
      movie,
      uid: reqUid,
      depth: depth + 1,
      prevSeasons: seasons,
      prevVoices: voices
    });
  }

  const videos = items.filter(v => v.method === 'play' || v.method === 'call');
  const similar = items.filter(v => v.similar);

  if (videos.length > 0) {
    const activeVoice = voices.find(v => v.active) || voices[0];
    const formattedVideos = videos.map((v, idx) => {
      let qualities = {};
      let primaryQuality = '';
      if (v.quality && typeof v.quality === 'object') {
        qualities = v.quality;
        primaryQuality = Object.keys(v.quality)[0] || '';
      } else if (v.qualitys && typeof v.qualitys === 'object') {
        qualities = v.qualitys;
        primaryQuality = Object.keys(v.qualitys)[0] || '';
      } else if (typeof v.quality === 'string') {
        primaryQuality = v.quality;
      }

      // Clean " or " in quality URLs
      const cleanedQualities = {};
      for (const [qk, qv] of Object.entries(qualities)) {
        if (typeof qv === 'string') {
          cleanedQualities[qk] = qv.split(' or ')[0].trim();
        }
      }

      const rawUrl = typeof v.url === 'string' ? v.url.split(' or ')[0].trim() : '';
      const voiceName = v.voice_name || v.translate || (activeVoice ? activeVoice.title : '') || v.text || '';

      return {
        index: idx,
        title: v.title || v.text || (v.episode ? `${v.episode} серия` : (movie && (movie.title || movie.name)) || 'Видео'),
        text: v.text || '',
        season: v.season || 0,
        episode: v.episode || (movie && (movie.serial || movie.type === 'tv') ? idx + 1 : 0),
        voice_name: cleanVoiceLabel(voiceName),
        method: v.method,
        url: rawUrl,
        qualities: cleanedQualities,
        quality: shortQuality(primaryQuality) || shortQuality(v.translate) || shortQuality(v.title) || primaryQuality,
        headers: v.headers || null,
        subtitles: Array.isArray(v.subtitles) ? v.subtitles : []
      };
    });

    return {
      videos: formattedVideos,
      seasons,
      voices,
      similars: []
    };
  }

  if (items.length > 0) {
    if (similar.length > 0) {
      const ranked = rankSimilars(similar, movie);
      // Automatically open the best matching similar item if we haven't recursed deeply yet
      if (ranked.best && ranked.best.url && depth < 2) {
        const subResult = await queryZ01Balancer({
          url: ranked.best.url,
          movie,
          uid: reqUid,
          depth: depth + 1,
          prevSeasons: seasons,
          prevVoices: voices
        });
        subResult.similars = ranked.list;
        return subResult;
      }
      return {
        videos: [],
        seasons,
        voices,
        similars: ranked.list
      };
    } else {
      // Items are season links! Save them as seasons and follow the first season
      seasons = items.map((s, idx) => ({
        index: idx,
        title: s.text || `${idx + 1} сезон`,
        url: s.url,
        active: idx === 0
      }));
      if (seasons[0] && seasons[0].url) {
        return queryZ01Balancer({
          url: seasons[0].url,
          movie,
          uid: reqUid,
          depth: depth + 1,
          prevSeasons: seasons,
          prevVoices: voices
        });
      }
    }
  }

  return {
    videos: [],
    seasons,
    voices,
    similars: []
  };
}

// Step 3: Resolve a video item (if method === 'call', fetch its JSON to get the actual stream URL)
async function resolveZ01Stream({ url, method, headers, qualities, subtitles, uid }) {
  if (typeof url === 'string' && url.startsWith('rezka://stream')) {
    return handleRezkaStreamResolve({ url });
  }
  if (typeof url === 'string' && url.startsWith('filmcehennemi://play')) {
    return handleFilmcehennemiStreamResolve({ url });
  }
  if (typeof url === 'string' && url.startsWith('filmpalast://play')) {
    return handleFilmpalastStreamResolve({ url });
  }
  if (typeof url === 'string' && url.startsWith('vidsrc://play')) {
    return handleVidsrcStreamResolve({ url });
  }
  if (typeof url === 'string' && url.startsWith('origsubs://play')) {
    return handleOrigSubsStreamResolve({ url });
  }
  const reqUid = uid || ('rave' + crypto.randomBytes(4).toString('hex'));
  let finalUrl = typeof url === 'string' ? url.split(' or ')[0].trim() : '';
  let finalHeaders = headers || null;
  let finalQualities = qualities || {};
  let finalSubtitles = Array.isArray(subtitles) ? subtitles : [];

  if (method === 'call' && finalUrl) {
    const callUrl = appendAccountParams(finalUrl, reqUid);
    const { response: res, finalUrl: resolvedCallUrl } = await safeFetchPublic(callUrl, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(15000)
    }, { allowHttp: true });
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      if (json.rch) {
        throw new Error('Этот балансер требует RCH, выберите другой источник');
      }
      if (json.url) {
        finalUrl = String(json.url).split(' or ')[0].trim();
      }
      if (json.headers) finalHeaders = json.headers;
      if (json.quality && typeof json.quality === 'object') {
        finalQualities = {};
        for (const [qk, qv] of Object.entries(json.quality)) {
          if (typeof qv === 'string') {
            finalQualities[qk] = qv.split(' or ')[0].trim();
          }
        }
      }
      if (Array.isArray(json.subtitles)) finalSubtitles = json.subtitles;
    } catch (e) {
      // Sometimes a `method: call` endpoint redirects directly to an .m3u8 manifest!
      if (text.includes('#EXTM3U')) {
        finalUrl = resolvedCallUrl || callUrl;
      } else if (e.message && e.message.includes('RCH')) {
        throw e;
      }
    }
  }

  // Strip any known stub URLs (HDRezka / Z01 decoy playlists) across all qualities
  if (rezka.isKnownStubStreamUrl) {
    for (const [qk, qv] of Object.entries(finalQualities)) {
      if (rezka.isKnownStubStreamUrl(qv)) delete finalQualities[qk];
    }
    if (rezka.isKnownStubStreamUrl(finalUrl)) finalUrl = '';
  }

  // Pick highest quality by default if qualities map is provided
  if (Object.keys(finalQualities).length > 0) {
    const qOrder = ['2160p', '1440p', '1080p', '720p', '480p', '360p'];
    for (const pref of qOrder) {
      if (finalQualities[pref]) {
        finalUrl = finalQualities[pref];
        break;
      }
    }
    if (!finalUrl) finalUrl = Object.values(finalQualities)[0] || '';
  }

  if (!finalUrl || (rezka.isKnownStubStreamUrl && rezka.isKnownStubStreamUrl(finalUrl))) {
    throw new Error('Этого фильма нет на данном источнике (видео-заглушка)');
  }

  const isHls = /\.m3u8(\?|$)/i.test(finalUrl) || finalUrl.includes('manifest.m3u8') || /\/manifests\/|manifest\.php/i.test(finalUrl);
  return {
    url: finalUrl,
    streamType: isHls ? 'hls' : 'mp4',
    headers: finalHeaders,
    qualities: finalQualities,
    subtitles: finalSubtitles
  };
}

module.exports = {
  getCatalogFeed,
  searchCatalog,
  getCatalogDetails,
  getTvLastAiredEpisode,
  getMovieLogo,
  getZ01Sources,
  queryZ01Balancer,
  resolveZ01Stream
};
