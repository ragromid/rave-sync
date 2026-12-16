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
