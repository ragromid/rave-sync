const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const AVAIL_FILE = path.join(DATA_DIR, 'availability.json');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const ENTRY_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SUPPORTED_LANGS = ['ru', 'tr', 'de', 'en'];

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function emptyStore() {
  return {
    lastWeeklyScanAt: 0,
    lastScanDurationMs: 0,
    lastScanSummary: null,
    byLang: { ru: {}, tr: {}, de: {}, en: {} }
  };
}

let store = loadStore();
let scanInProgress = false;
let schedulerTimer = null;

function loadStore() {
  try {
    if (fs.existsSync(AVAIL_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AVAIL_FILE, 'utf8'));
      const base = emptyStore();
      if (parsed && typeof parsed === 'object') {
        base.lastWeeklyScanAt = Number(parsed.lastWeeklyScanAt) || 0;
        base.lastScanDurationMs = Number(parsed.lastScanDurationMs) || 0;
        base.lastScanSummary = parsed.lastScanSummary || null;
        for (const l of SUPPORTED_LANGS) {
          if (parsed.byLang && parsed.byLang[l] && typeof parsed.byLang[l] === 'object') {
            base.byLang[l] = parsed.byLang[l];
          }
        }
      }
      return base;
    }
  } catch (err) {
    console.warn('[Availability] Failed to read availability.json:', err.message);
  }
  return emptyStore();
}

let saveTimer = null;
function saveStore(immediate = false) {
  const flush = () => {
    saveTimer = null;
    try {
      fs.writeFileSync(AVAIL_FILE, JSON.stringify(store, null, 2), 'utf8');
    } catch (err) {
      console.warn('[Availability] Failed to save availability.json:', err.message);
    }
  };
  if (immediate) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    flush();
  } else if (!saveTimer) {
    saveTimer = setTimeout(flush, 1500);
  }
}

function normLang(lang) {
  const l = String(lang || 'ru').toLowerCase().trim();
  return SUPPORTED_LANGS.includes(l) ? l : 'ru';
}

function compKeyOf(movieOrKey) {
  if (!movieOrKey) return '';
  if (typeof movieOrKey === 'string') return movieOrKey;
  const type = (movieOrKey.type === 'tv' || movieOrKey.serial === 1) ? 'tv' : 'movie';
  return `${type}:${String(movieOrKey.id || '')}`;
}

function isMarkedUnavailable(movieOrKey, lang = 'ru') {
  const l = normLang(lang);
  const key = compKeyOf(movieOrKey);
  if (!key) return false;
  const entry = store.byLang[l]?.[key];
  if (!entry) return false;
  if (Date.now() - (entry.checkedAt || 0) > ENTRY_TTL_MS) return false;
  return entry.available === false;
}

function recordAvailability(movie, lang, isAvailable, sourceLabel = '') {
  if (!movie || !movie.id) return null;
  const l = normLang(lang);
  const key = compKeyOf(movie);
  if (!store.byLang[l]) store.byLang[l] = {};
  const prev = store.byLang[l][key];
  const wasUnavailable = prev && prev.available === false;
  const type = (movie.type === 'tv' || movie.serial === 1) ? 'tv' : 'movie';

  store.byLang[l][key] = {
    available: !!isAvailable,
    source: String(sourceLabel || '').slice(0, 40),
    checkedAt: Date.now(),
    card: !isAvailable ? {
      id: movie.id,
      tmdb_id: movie.tmdb_id || movie.id,
      type,
      serial: type === 'tv' ? 1 : 0,
      title: String(movie.title || movie.name || '').slice(0, 140),
      original_title: String(movie.original_title || movie.original_name || '').slice(0, 140),
      overview: String(movie.overview || '').slice(0, 500),
      year: String(movie.year || '').slice(0, 10),
      release_date: String(movie.release_date || '').slice(0, 20),
      vote_average: Number(movie.vote_average) || 0,
      poster: String(movie.poster || '').slice(0, 400),
      poster_hq: String(movie.poster_hq || movie.poster || '').slice(0, 400),
      backdrop: String(movie.backdrop || '').slice(0, 400),
      is_upcoming: true,
      unavailable_on_lang: true
    } : undefined
  };

  // Prune per-language map if oversized (> 1500 entries)
  const keys = Object.keys(store.byLang[l]);
  if (keys.length > 1500) {
    keys.sort((a, b) => (store.byLang[l][a].checkedAt || 0) - (store.byLang[l][b].checkedAt || 0));
    for (const oldK of keys.slice(0, keys.length - 1200)) {
      delete store.byLang[l][oldK];
    }
  }

  saveStore(false);
  return { becameAvailable: wasUnavailable && !!isAvailable, key, lang: l };
}

function getUnavailableCardsForLang(lang = 'ru') {
  const l = normLang(lang);
  const bucket = store.byLang[l] || {};
  const now = Date.now();
  const out = [];
  for (const entry of Object.values(bucket)) {
    if (entry && entry.available === false && entry.card && (now - (entry.checkedAt || 0) <= ENTRY_TTL_MS)) {
      out.push({ ...entry.card, is_upcoming: true, unavailable_on_lang: true });
    }
  }
  out.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0));
  return out;
}

function getStatus() {
  const counts = {};
  for (const l of SUPPORTED_LANGS) {
    const vals = Object.values(store.byLang[l] || {});
    counts[l] = {
      checked: vals.length,
      available: vals.filter(v => v.available).length,
      unavailable: vals.filter(v => v.available === false).length
    };
  }
  return {
    scanning: scanInProgress,
    lastWeeklyScanAt: store.lastWeeklyScanAt,
    nextWeeklyScanAt: store.lastWeeklyScanAt ? (store.lastWeeklyScanAt + WEEK_MS) : 0,
    lastScanDurationMs: store.lastScanDurationMs,
    lastScanSummary: store.lastScanSummary,
    counts
  };
}

/**
 * Checks whether a single movie/TV show is playable on ANY balancer for the given language.
 */
async function probeTitleOnLang(movie, lang, deps) {
  const l = normLang(lang);
  const { z01, filmcehennemi, diziyou, filmpalast, vidsrc, origsubs } = deps;
  try {
    // 1. Turkish: FilmCehennemi -> DiziYou (TV) -> VidSrc -> OrigSubs
    if (l === 'tr') {
      const fc = await Promise.race([
        filmcehennemi.getFilmcehennemiDetails(movie).catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (fc && ((fc.isSeries && fc.seasons?.length > 0) || fc.stream?.masterUrl)) {
        return { available: true, source: 'FilmCehennemi' };
      }
      if (diziyou && (movie.type === 'tv' || movie.serial === 1)) {
        const dy = await Promise.race([
          diziyou.getDiziyouDetails(movie).catch(() => null),
          new Promise(r => setTimeout(() => r(null), 9000))
        ]);
        if (dy && dy.seasons?.length > 0) {
          return { available: true, source: 'DiziYou' };
        }
      }
      if (vidsrc) {
        const vs = await Promise.race([
          vidsrc.getVidsrcDetails(movie).catch(() => null),
          new Promise(r => setTimeout(() => r(null), 9000))
        ]);
        if (vs && ((vs.isSeries && vs.seasons?.length > 0) || vs.stream?.masterUrl)) {
          return { available: true, source: 'VidSrc TR' };
        }
      }
      const orig = await Promise.race([
        origsubs.discoverOriginalSource(movie, 'tr').catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (orig) return { available: true, source: 'Orijinal + Altyazı' };
      return { available: false, source: '' };
    }

    // 2. German: FilmPalast -> OrigSubs
    if (l === 'de') {
      const fp = await Promise.race([
        filmpalast.getFilmpalastDetails(movie).catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (fp && ((fp.isSeries && fp.seasons?.length > 0) || fp.stream?.masterUrl)) {
        return { available: true, source: 'FilmPalast' };
      }
      const orig = await Promise.race([
        origsubs.discoverOriginalSource(movie, 'de').catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (orig) return { available: true, source: 'Original + Untertitel' };
      return { available: false, source: '' };
    }

    // 3. English: VidSrc -> OrigSubs
    if (l === 'en') {
      const vs = await Promise.race([
        vidsrc.getVidsrcDetails(movie).catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (vs && ((vs.isSeries && vs.seasons?.length > 0) || vs.stream?.masterUrl)) {
        return { available: true, source: 'VidSrc' };
      }
      const orig = await Promise.race([
        origsubs.discoverOriginalSource(movie, 'en').catch(() => null),
        new Promise(r => setTimeout(() => r(null), 9000))
      ]);
      if (orig) return { available: true, source: 'Original + Subtitles' };
      return { available: false, source: '' };
    }

    // 4. Russian: Z01 sources check + OrigSubs (never hammers HDRezka)
    const srcRes = await Promise.race([
      z01.getZ01Sources(movie, 'ru').catch(() => null),
      new Promise(r => setTimeout(() => r(null), 10000))
    ]);
    const shownZ01 = (srcRes?.sources || []).filter(s =>
      s.show && s.key !== 'hdrezka' && s.key !== 'kinogo' && s.key !== 'original_subs'
    );
    if (shownZ01.length > 0) {
      return { available: true, source: shownZ01[0].name || 'Z01' };
    }
    const orig = await Promise.race([
      origsubs.discoverOriginalSource(movie, 'ru').catch(() => null),
      new Promise(r => setTimeout(() => r(null), 9000))
    ]);
    if (orig) return { available: true, source: 'Оригинал + Субтитры' };
    return { available: false, source: '' };
  } catch {
    return { available: true, source: 'skip-on-error' };
  }
}

/**
 * Weekly per-language catalog availability scan.
 * Marks titles unavailable in ANY balancer for a given language so their cover moves to "Скоро / Unavailable" on that language.
 */
async function runWeeklyAvailabilityScan({ deps, onBecameAvailable, force = false, maxPerLang = 36 } = {}) {
  if (scanInProgress) return { skipped: true, reason: 'already_running' };
  if (!force && store.lastWeeklyScanAt && (Date.now() - store.lastWeeklyScanAt) < WEEK_MS) {
    return { skipped: true, reason: 'not_due_yet', nextAt: store.lastWeeklyScanAt + WEEK_MS };
  }

  scanInProgress = true;
  const startedAt = Date.now();
  const summary = { ru: { ok: 0, miss: 0 }, tr: { ok: 0, miss: 0 }, de: { ok: 0, miss: 0 }, en: { ok: 0, miss: 0 } };
  console.log('[AvailabilityCron] Starting weekly per-language catalog availability scan...');

  try {
    for (const lang of SUPPORTED_LANGS) {
      const seen = new Map();
      for (const cat of ['trending', 'popular_movies', 'popular_tv']) {
        try {
          const feed = await deps.z01.getCatalogFeed(cat, 1, lang);
          for (const item of (feed?.results || [])) {
            if (!item || !item.id || item.is_upcoming) continue;
            const k = compKeyOf(item);
            if (!seen.has(k)) seen.set(k, item);
          }
        } catch {}
      }

      const items = Array.from(seen.values()).slice(0, maxPerLang);
      // Gentle sequential rate (1 item / 1.5s) to protect VPS IP from upstream rate-limits even on manual scan
      for (const movie of items) {
        const res = await probeTitleOnLang(movie, lang, deps);
        if (res.source !== 'skip-on-error') {
          const rec = recordAvailability(movie, lang, res.available, res.source);
          if (res.available) {
            summary[lang].ok++;
            if (rec?.becameAvailable && typeof onBecameAvailable === 'function') {
              try { onBecameAvailable(movie, lang, res.source); } catch {}
            }
          } else {
            summary[lang].miss++;
          }
        }
        await new Promise(r => setTimeout(r, 1500));
      }
    }

    store.lastWeeklyScanAt = Date.now();
    store.lastScanDurationMs = Date.now() - startedAt;
    store.lastScanSummary = summary;
    saveStore(true);
    console.log('[AvailabilityCron] Weekly scan completed in', Math.round(store.lastScanDurationMs / 1000) + 's:', JSON.stringify(summary));
    return { ok: true, durationMs: store.lastScanDurationMs, summary };
  } catch (err) {
    console.error('[AvailabilityCron] Scan error:', err.message);
    return { ok: false, error: err.message };
  } finally {
    scanInProgress = false;
  }
}

/**
 * Starts the weekly cron scheduler (persists lastWeeklyScanAt across restarts, ticks every 6h).
 */
function startWeeklyScheduler(deps, onBecameAvailable) {
  if (schedulerTimer) return;
  // Initial delayed check 90s after boot (runs only if >= 7 days since last scan)
  setTimeout(() => {
    runWeeklyAvailabilityScan({ deps, onBecameAvailable, force: false }).catch(() => {});
  }, 90 * 1000).unref();

  // Periodic check every 6 hours to fire right when 7 days elapse
  schedulerTimer = setInterval(() => {
    runWeeklyAvailabilityScan({ deps, onBecameAvailable, force: false }).catch(() => {});
  }, 6 * 60 * 60 * 1000);
  if (schedulerTimer.unref) schedulerTimer.unref();
}

module.exports = {
  isMarkedUnavailable,
  recordAvailability,
  getUnavailableCardsForLang,
  getStatus,
  runWeeklyAvailabilityScan,
  startWeeklyScheduler
};
