/**
 * Unified Video & Title Verification Layer for LostShare (oulo)
 * Ensures every balancer (Turkish, HDRezka, KinoGo, Z01, Original+Subs)
 * strictly verifies that a candidate matches the requested movie/series
 * (title, year, media type) before returning it to the player.
 */

function normUniversal(str) {
  return String(str || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'i')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ё/g, 'е')
    .replace(/ı/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/['’`´"«»]/g, '')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

function tokenizeWords(str) {
  const n = normUniversal(str);
  if (!n) return [];
  return n.split(/\s+/).filter(Boolean);
}

function extractYearNum(val) {
  const m = String(val || '').match(/\b(19\d{2}|20\d{2})\b/);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Strictly verifies whether a balancer search candidate matches the requested movie/series.
 * Returns { ok: boolean, score: number, reason: string }
 */
function verifyTitleMatch(candidate, movie, opts = {}) {
  if (!candidate || !movie) {
    return { ok: false, score: -100, reason: 'missing_input' };
  }

  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 60;
  const maxYearDiff = Number.isFinite(opts.maxYearDiff) ? opts.maxYearDiff : 2;
  const wantSeries = Boolean(movie.serial === 1 || movie.type === 'tv' || movie.media_type === 'tv');

  // 1. Hard Media Type Gate (never play a movie when a series was requested or vice versa)
  if (typeof candidate.isSeries === 'boolean' && !opts.ignoreType) {
    if (candidate.isSeries !== wantSeries) {
      return { ok: false, score: -80, reason: 'type_mismatch' };
    }
  }

  // 2. Hard Year Gate (prevents remakes and unrelated titles from different decades)
  const targetYear = extractYearNum(movie.year || movie.release_date || movie.first_air_date);
  const candYear = extractYearNum(candidate.year || candidate.title || candidate.origTitle);
  let yearBonus = 0;
  if (targetYear > 0 && candYear > 0) {
    const diff = Math.abs(targetYear - candYear);
    if (diff > maxYearDiff) {
      return { ok: false, score: -60, reason: `year_mismatch:${candYear}!=${targetYear}` };
    }
    if (diff === 0) yearBonus = 18;
    else if (diff === 1) yearBonus = 10;
    else yearBonus = 2;
  }

  // 3. Normalized Title Comparison (word-boundary token matching, no substring false positives)
  const targetTitles = [
    movie.title,
    movie.name,
    movie.original_title,
    movie.original_name
  ].map(normUniversal).filter(Boolean);

  const candTitles = [
    candidate.title,
    candidate.origTitle,
    candidate.original_title,
    candidate.name
  ].map(normUniversal).filter(Boolean);

  if (!targetTitles.length || !candTitles.length) {
    return { ok: false, score: -50, reason: 'empty_title' };
  }

  let bestTitleScore = 0;

  for (const t of targetTitles) {
    const tWords = tokenizeWords(t);
    if (!tWords.length) continue;

    for (const c of candTitles) {
      if (c === t) {
        bestTitleScore = Math.max(bestTitleScore, 100);
        continue;
      }

      const cWords = tokenizeWords(c);
      if (!cWords.length) continue;
      const cSet = new Set(cWords);
      const tSet = new Set(tWords);

      let hits = 0;
      for (const w of tSet) {
        if (cSet.has(w)) hits++;
      }

      const recall = hits / tSet.size;
      const precision = hits / cSet.size;

      // Single-word titles are prone to false positives (e.g. "Aile", "Kuzey", "Up"):
      // require exact title match OR whole-word match with matching year & high precision
      if (tSet.size === 1) {
        if (recall === 1 && precision >= 0.5 && (yearBonus >= 10 || cWords[0] === tWords[0])) {
          bestTitleScore = Math.max(bestTitleScore, 68);
        }
        continue;
      }

      if (recall === 1 && precision >= 0.5) {
        // All target words present as whole words in candidate
        bestTitleScore = Math.max(bestTitleScore, Math.round(72 + precision * 20));
      } else if (recall >= 0.75 && precision >= 0.5) {
        const f1 = (2 * precision * recall) / (precision + recall);
        bestTitleScore = Math.max(bestTitleScore, Math.round(f1 * 76));
      }
    }
  }

  const totalScore = bestTitleScore + yearBonus;
  if (bestTitleScore < 50 || totalScore < minScore) {
    return { ok: false, score: totalScore, reason: `low_title_score:${bestTitleScore}` };
  }

  return { ok: true, score: totalScore, reason: 'verified' };
}

module.exports = {
  normUniversal,
  tokenizeWords,
  extractYearNum,
  verifyTitleMatch
};
