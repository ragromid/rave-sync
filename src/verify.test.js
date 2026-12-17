const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyTitleMatch, normUniversal } = require('./verify');

test('normUniversal normalizes Russian yo and Turkish diacritics', () => {
  assert.equal(normUniversal('Ёлки 11'), 'елки 11');
  assert.equal(normUniversal('Eşref Rüya — İstanbul'), 'esref ruya istanbul');
});

test('accepts exact title + year + type match', () => {
  const movie = { title: 'Проект «Конец света»', original_title: 'Project Hail Mary', year: '2026', type: 'movie', serial: 0 };
  const res = verifyTitleMatch({ title: 'Project Hail Mary', year: '2026', isSeries: false }, movie);
  assert.equal(res.ok, true);
  assert.ok(res.score >= 100);
});

test('rejects unrelated movie returned by Turkish search (filmcehennemi bug)', () => {
  const movie = { title: 'Проект «Конец света»', original_title: 'Project Hail Mary', year: '2026', type: 'movie', serial: 0 };
  const res = verifyTitleMatch({ title: 'Süper Kahramanlar', year: '2024', isSeries: false }, movie);
  assert.equal(res.ok, false);
});

test('rejects movie when TV series was requested (type mismatch)', () => {
  const tv = { title: 'Дневники вампира', original_title: 'The Vampire Diaries', year: '2009', type: 'tv', serial: 1 };
  const res = verifyTitleMatch({ title: 'The Vampire Diaries', year: '2009', isSeries: false }, tv);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'type_mismatch');
});

test('rejects remake from a different decade (year mismatch > 2)', () => {
  const movie = { title: 'Дюна', original_title: 'Dune', year: '2021', type: 'movie', serial: 0 };
  const res = verifyTitleMatch({ title: 'Dune', year: '1984', isSeries: false }, movie);
  assert.equal(res.ok, false);
  assert.match(res.reason, /^year_mismatch/);
});

test('rejects single-word substring collision ("Aile" vs "Aileler Savasi")', () => {
  const tv = { title: 'Aile', original_title: 'Aile', year: '2023', type: 'tv', serial: 1 };
  const res = verifyTitleMatch({ title: 'Büyük Aileler Savaşı', year: '2023', isSeries: true }, tv);
  assert.equal(res.ok, false);
});

test('accepts exact Turkish series with diacritic differences', () => {
  const tv = { title: 'Eşref Rüya', original_title: 'Eşref Rüya', year: '2025', type: 'tv', serial: 1 };
  const res = verifyTitleMatch({ title: 'Esref Ruya', year: '2025', isSeries: true }, tv);
  assert.equal(res.ok, true);
});

const { pickBestYouTubeTrailer } = require('./z01');

test('pickBestYouTubeTrailer rejects unofficial, fan-made, and non-trailer clips', () => {
  assert.equal(pickBestYouTubeTrailer({
    results: [
      { site: 'YouTube', key: 'abc12345678', official: false, type: 'Trailer', name: 'Fan Made Trailer' },
      { site: 'YouTube', key: 'def12345678', official: true, type: 'Clip', name: 'Official Clip' },
      { site: 'YouTube', key: 'ghi12345678', official: true, type: 'Featurette', name: 'Behind the Scenes' }
    ]
  }), '');
});

test('pickBestYouTubeTrailer selects official Trailer over official Teaser and ignores unofficial entries', () => {
  assert.equal(pickBestYouTubeTrailer({
    results: [
      { site: 'YouTube', key: 'unoff123456', official: false, type: 'Trailer', name: 'Official Trailer (Unofficial Upload)' },
      { site: 'YouTube', key: 'teas1234567', official: true, type: 'Teaser', name: 'Official Teaser', size: 1080 },
      { site: 'YouTube', key: 'trai1234567', official: true, type: 'Trailer', name: 'Official Trailer', size: 1080 }
    ]
  }), 'trai1234567');
});
