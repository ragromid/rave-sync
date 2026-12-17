'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DB_MODULE_PATH = require.resolve('./db');

function loadIsolatedDb(seedData = null) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oulo-profile-test-'));
  const dbPath = path.join(tmpDir, 'database.json');
  if (seedData !== null) {
    fs.writeFileSync(dbPath, JSON.stringify(seedData, null, 2), 'utf8');
  }
  const prevDataDir = process.env.OULO_DATA_DIR;
  const prevDbFile = process.env.OULO_DB_FILE;
  process.env.OULO_DATA_DIR = tmpDir;
  process.env.OULO_DB_FILE = dbPath;
  delete require.cache[DB_MODULE_PATH];
  const db = require('./db');

  function reload() {
    delete require.cache[DB_MODULE_PATH];
    return require('./db');
  }

  function cleanup() {
    delete require.cache[DB_MODULE_PATH];
    if (prevDataDir === undefined) delete process.env.OULO_DATA_DIR;
    else process.env.OULO_DATA_DIR = prevDataDir;
    if (prevDbFile === undefined) delete process.env.OULO_DB_FILE;
    else process.env.OULO_DB_FILE = prevDbFile;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }

  return { db, tmpDir, dbPath, reload, cleanup };
}

test('new registered user gets all default profile customization fields', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user } = ctx.db.registerUser({
      username: 'alice_cinema',
      password: 'secret123',
      displayName: 'Alice'
    });

    assert.equal(user.bannerPreset, 'obsidian');
    assert.equal(user.bannerUrl, '');
    assert.equal(user.avatarFrame, 'none');
    assert.equal(user.moodStatus, '');
    assert.equal(user.statusText, '');
    assert.equal(user.accentTheme, 'emerald');
    assert.deepEqual(user.favoriteGenres, []);
    assert.equal(user.showcasePrivacy, 'everyone');

    // sanitizeUser alias matches getUserById / publicUser
    assert.equal(typeof ctx.db.sanitizeUser, 'function');
    assert.equal(ctx.db.sanitizeUser, ctx.db.publicUser);
    assert.deepEqual(ctx.db.getUserById(user.id), user);
  } finally {
    ctx.cleanup();
  }
});

test('valid profile customization updates persist across all enum values, URLs, and partial updates', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user } = ctx.db.registerUser({
      username: 'bob_director',
      password: 'password123',
      displayName: 'Bob'
    });

    const validDataBanner = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
    const { user: updated } = ctx.db.updateUserProfile(user.id, {
      bannerPreset: '  AURORA  ',
      bannerUrl: validDataBanner,
      avatarFrame: 'holo',
      moodStatus: 'watching',
      statusText: '🍿 Смотрю Дюну 2 в IMAX',
      accentTheme: 'violet',
      favoriteGenres: ['Фантастика', 'Триллер', 'Драма'],
      showcasePrivacy: 'friends'
    });

    assert.equal(updated.bannerPreset, 'aurora');
    assert.equal(updated.bannerUrl, validDataBanner);
    assert.equal(updated.avatarFrame, 'holo');
    assert.equal(updated.moodStatus, 'watching');
    assert.equal(updated.statusText, '🍿 Смотрю Дюну 2 в IMAX');
    assert.equal(updated.accentTheme, 'violet');
    assert.deepEqual(updated.favoriteGenres, ['Фантастика', 'Триллер', 'Драма']);
    assert.equal(updated.showcasePrivacy, 'friends');

    // Verify all allowed enum values are accepted
    for (const preset of ctx.db.PROFILE_SCHEMA.bannerPresets) {
      const r = ctx.db.updateUserProfile(user.id, { bannerPreset: preset });
      assert.equal(r.user.bannerPreset, preset);
    }
    for (const frame of ctx.db.PROFILE_SCHEMA.avatarFrames) {
      const r = ctx.db.updateUserProfile(user.id, { avatarFrame: frame });
      assert.equal(r.user.avatarFrame, frame);
    }
    for (const mood of ctx.db.PROFILE_SCHEMA.moodStatuses) {
      const r = ctx.db.updateUserProfile(user.id, { moodStatus: mood });
      assert.equal(r.user.moodStatus, mood);
    }
    for (const theme of ctx.db.PROFILE_SCHEMA.accentThemes) {
      const r = ctx.db.updateUserProfile(user.id, { accentTheme: theme });
      assert.equal(r.user.accentTheme, theme);
    }
    for (const privacy of ctx.db.PROFILE_SCHEMA.showcasePrivacy) {
      const r = ctx.db.updateUserProfile(user.id, { showcasePrivacy: privacy });
      assert.equal(r.user.showcasePrivacy, privacy);
    }

    // Valid HTTPS bannerUrl works and partial updates do not clobber customization fields
    const httpsBanner = 'https://images.example.com/covers/cinema-banner.jpg';
    ctx.db.updateUserProfile(user.id, {
      bannerPreset: 'custom',
      bannerUrl: httpsBanner,
      avatarFrame: 'cinema',
      moodStatus: 'popcorn',
      accentTheme: 'amber',
      showcasePrivacy: 'private'
    });
    const { user: afterPartial } = ctx.db.updateUserProfile(user.id, {
      displayName: 'Bob Nolan'
    });
    assert.equal(afterPartial.displayName, 'Bob Nolan');
    assert.equal(afterPartial.bannerPreset, 'custom');
    assert.equal(afterPartial.bannerUrl, httpsBanner);
    assert.equal(afterPartial.avatarFrame, 'cinema');
    assert.equal(afterPartial.moodStatus, 'popcorn');
    assert.equal(afterPartial.accentTheme, 'amber');
    assert.equal(afterPartial.showcasePrivacy, 'private');
    assert.deepEqual(afterPartial.favoriteGenres, ['Фантастика', 'Триллер', 'Драма']);

    // Reload from disk to verify persistence
    const reloadedDb = ctx.reload();
    const persisted = reloadedDb.getUserById(user.id);
    assert.equal(persisted.bannerPreset, 'custom');
    assert.equal(persisted.bannerUrl, httpsBanner);
    assert.equal(persisted.avatarFrame, 'cinema');
    assert.equal(persisted.moodStatus, 'popcorn');
    assert.equal(persisted.statusText, '🍿 Смотрю Дюну 2 в IMAX');
    assert.equal(persisted.accentTheme, 'amber');
    assert.deepEqual(persisted.favoriteGenres, ['Фантастика', 'Триллер', 'Драма']);
    assert.equal(persisted.showcasePrivacy, 'private');

    // Clearing bannerUrl and moodStatus works cleanly
    const { user: cleared } = reloadedDb.updateUserProfile(user.id, {
      bannerUrl: '',
      moodStatus: null
    });
    assert.equal(cleared.bannerUrl, '');
    assert.equal(cleared.moodStatus, '');
  } finally {
    ctx.cleanup();
  }
});

test('invalid enum values are rejected and fall back safely to previous valid value or default', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user } = ctx.db.registerUser({
      username: 'enum_tester',
      password: 'password123'
    });

    // Invalid enums on a fresh user fall back to defaults
    const { user: afterBadFirst } = ctx.db.updateUserProfile(user.id, {
      bannerPreset: 'rainbow',
      avatarFrame: 'diamond',
      moodStatus: 'flying',
      accentTheme: 'neonpink',
      showcasePrivacy: 'public_all'
    });
    assert.equal(afterBadFirst.bannerPreset, 'obsidian');
    assert.equal(afterBadFirst.avatarFrame, 'none');
    assert.equal(afterBadFirst.moodStatus, '');
    assert.equal(afterBadFirst.accentTheme, 'emerald');
    assert.equal(afterBadFirst.showcasePrivacy, 'everyone');

    // Set valid values first, then send invalid values -> must preserve previous valid values
    ctx.db.updateUserProfile(user.id, {
      bannerPreset: 'crimson',
      avatarFrame: 'gold',
      moodStatus: 'chill',
      accentTheme: 'cyan',
      showcasePrivacy: 'friends'
    });

    const { user: afterBadSecond } = ctx.db.updateUserProfile(user.id, {
      bannerPreset: '<script>alert(1)</script>',
      avatarFrame: 12345,
      moodStatus: { bad: true },
      accentTheme: null,
      showcasePrivacy: ['private']
    });
    assert.equal(afterBadSecond.bannerPreset, 'crimson');
    assert.equal(afterBadSecond.avatarFrame, 'gold');
    assert.equal(afterBadSecond.moodStatus, 'chill');
    assert.equal(afterBadSecond.accentTheme, 'cyan');
    assert.equal(afterBadSecond.showcasePrivacy, 'friends');
  } finally {
    ctx.cleanup();
  }
});

test('unsafe bannerUrl values (XSS, SSRF, non-HTTPS, oversized, non-string) are rejected without corrupting state', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user } = ctx.db.registerUser({
      username: 'sec_tester',
      password: 'password123'
    });

    const safeBanner = 'https://cdn.example.com/safe-cover.png';
    ctx.db.updateUserProfile(user.id, { bannerUrl: safeBanner });

    const oversizedDataUri = 'data:image/jpeg;base64,' + 'A'.repeat(2500001);
    const unsafeInputs = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.cookie)',
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'http://example.com/plain-http.jpg',
      'https://127.0.0.1/internal.png',
      'https://localhost/internal.png',
      'https://169.254.169.254/latest/meta-data',
      'https://192.168.1.10/private.jpg',
      oversizedDataUri,
      { url: 'https://cdn.example.com/object.png' }
    ];

    for (const badUrl of unsafeInputs) {
      assert.throws(
        () => ctx.db.updateUserProfile(user.id, { bannerUrl: badUrl }),
        /Неподдерживаемый формат обложки/
      );
    }

    // Previously saved valid banner must remain untouched
    assert.equal(ctx.db.getUserById(user.id).bannerUrl, safeBanner);
  } finally {
    ctx.cleanup();
  }
});

test('statusText and favoriteGenres enforce max length, sanitization, deduplication, and array limits', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user } = ctx.db.registerUser({
      username: 'limits_tester',
      password: 'password123'
    });

    const overlongStatus = '   Привет\tмир\n\r\u0000 ' + 'x'.repeat(80);
    const { user: u1 } = ctx.db.updateUserProfile(user.id, {
      statusText: overlongStatus,
      favoriteGenres: [
        '  Боевик  ',
        'боевик', // case-insensitive duplicate
        '',
        '   ',
        123,
        null,
        { name: 'obj' },
        'ОченьДлинноеНазваниеЖанраКотороеПревышаетЛимит24Символов',
        'Фантастика\n\tКиберпанк',
        'Комедия',
        'Триллер',
        'Ужасы',
        'Аниме' // exceeds max 5
      ]
    });

    assert.equal(Array.from(u1.statusText).length, 48);
    assert.ok(u1.statusText.startsWith('Привет мир '));
    assert.ok(!/[\u0000-\u001F\u007F]/.test(u1.statusText));

    assert.equal(u1.favoriteGenres.length, 5);
    assert.equal(u1.favoriteGenres[0], 'Боевик');
    assert.equal(Array.from(u1.favoriteGenres[1]).length, 24);
    assert.equal(u1.favoriteGenres[2], 'Фантастика Киберпанк');
    assert.equal(u1.favoriteGenres[3], 'Комедия');
    assert.equal(u1.favoriteGenres[4], 'Триллер');

    // Non-array favoriteGenres falls back to existing valid array
    const { user: u2 } = ctx.db.updateUserProfile(user.id, {
      favoriteGenres: 'Драма'
    });
    assert.deepEqual(u2.favoriteGenres, u1.favoriteGenres);

    // Explicit empty array clears favoriteGenres
    const { user: u3 } = ctx.db.updateUserProfile(user.id, {
      favoriteGenres: []
    });
    assert.deepEqual(u3.favoriteGenres, []);
  } finally {
    ctx.cleanup();
  }
});

test('backwards compatibility with legacy database.json users, corrupted records, friends payload, and mergeUserRecord', () => {
  const legacySeed = {
    users: [
      {
        id: 'u_legacy01',
        username: 'legacy_user',
        displayName: 'Legacy Viewer',
        passwordHash: '',
        avatar: '🦊',
        color: '#7c5cff',
        bio: 'Old school account',
        settings: { proxyMode: 'auto' },
        stats: { watchSeconds: 3600, moviesWatched: 4, episodesWatched: 2, roomsCreated: 1, messagesSent: 5, reactionsSent: 2 },
        createdAt: 1700000000000,
        updatedAt: 1700000000000
      },
      {
        id: 'u_legacy02',
        username: 'corrupted_user',
        displayName: 'Corrupted Record',
        passwordHash: '',
        avatar: '🎬',
        color: '#00e676',
        bio: '',
        bannerPreset: 'nonexistent_preset',
        bannerUrl: 'javascript:alert(1)',
        avatarFrame: 'bogus_frame',
        moodStatus: 'unknown_mood',
        statusText: 'line1\nline2\u0000' + 'z'.repeat(60),
        accentTheme: 'bad_theme',
        favoriteGenres: 'not-an-array',
        showcasePrivacy: 'everyone_plus',
        createdAt: 1700000000000,
        updatedAt: 1700000000000
      }
    ],
    friendships: [
      {
        id: 'fr_legacy',
        fromId: 'u_legacy01',
        toId: 'u_legacy02',
        status: 'accepted',
        createdAt: 1700000001000
      }
    ],
    bookmarks: {},
    history: {},
    progress: {},
    ratings: {},
    episodeTrackers: {},
    dms: {},
    deletedUsers: {},
    deletedMessages: {},
    notifications: {},
    inbox: {},
    savedRooms: {}
  };

  const ctx = loadIsolatedDb(legacySeed);
  try {
    // 1. Legacy user missing all 8 new fields gets safe defaults
    const legacy = ctx.db.getUserById('u_legacy01');
    assert.ok(legacy);
    assert.equal(legacy.bannerPreset, 'obsidian');
    assert.equal(legacy.bannerUrl, '');
    assert.equal(legacy.avatarFrame, 'none');
    assert.equal(legacy.moodStatus, '');
    assert.equal(legacy.statusText, '');
    assert.equal(legacy.accentTheme, 'emerald');
    assert.deepEqual(legacy.favoriteGenres, []);
    assert.equal(legacy.showcasePrivacy, 'everyone');

    // 2. Corrupted record is sanitized cleanly on read
    const corrupted = ctx.db.getUserById('u_legacy02');
    assert.ok(corrupted);
    assert.equal(corrupted.bannerPreset, 'obsidian');
    assert.equal(corrupted.bannerUrl, '');
    assert.equal(corrupted.avatarFrame, 'none');
    assert.equal(corrupted.moodStatus, '');
    assert.equal(Array.from(corrupted.statusText).length, 48);
    assert.ok(!/[\u0000-\u001F\u007F]/.test(corrupted.statusText));
    assert.equal(corrupted.accentTheme, 'emerald');
    assert.deepEqual(corrupted.favoriteGenres, []);
    assert.equal(corrupted.showcasePrivacy, 'everyone');

    // 3. Updating a legacy user upgrades cleanly without breaking existing fields
    const { user: upgraded } = ctx.db.updateUserProfile('u_legacy01', {
      bannerPreset: 'midnight',
      avatarFrame: 'emerald',
      moodStatus: 'open',
      statusText: 'Готов смотреть сериал',
      accentTheme: 'rose',
      favoriteGenres: ['Детектив', 'Драма'],
      showcasePrivacy: 'friends'
    });
    assert.equal(upgraded.bio, 'Old school account');
    assert.equal(upgraded.bannerPreset, 'midnight');
    assert.equal(upgraded.avatarFrame, 'emerald');
    assert.equal(upgraded.moodStatus, 'open');
    assert.equal(upgraded.statusText, 'Готов смотреть сериал');
    assert.equal(upgraded.accentTheme, 'rose');
    assert.deepEqual(upgraded.favoriteGenres, ['Детектив', 'Драма']);
    assert.equal(upgraded.showcasePrivacy, 'friends');

    // 4. Friends payload includes upgraded customization fields
    const friendsData = ctx.db.getFriendsData('u_legacy02');
    assert.equal(friendsData.friends.length, 1);
    const friendObj = friendsData.friends[0];
    assert.equal(friendObj.id, 'u_legacy01');
    assert.equal(friendObj.bannerPreset, 'midnight');
    assert.equal(friendObj.avatarFrame, 'emerald');
    assert.equal(friendObj.moodStatus, 'open');
    assert.equal(friendObj.statusText, 'Готов смотреть сериал');
    assert.equal(friendObj.accentTheme, 'rose');
    assert.deepEqual(friendObj.favoriteGenres, ['Детектив', 'Драма']);
    assert.equal(friendObj.showcasePrivacy, 'friends');

    // 5. mergeUserRecord preserves newer customization fields and falls back cleanly on legacy records
    const merged = ctx.db.mergeUserRecord(
      {
        id: 'u_m1',
        username: 'm1',
        updatedAt: 1000,
        bannerPreset: 'gold',
        favoriteGenres: ['Комедия']
      },
      {
        id: 'u_m1',
        username: 'm1',
        updatedAt: 2000,
        avatarFrame: 'neon',
        moodStatus: 'dnd',
        statusText: 'Не беспокоить',
        favoriteGenres: []
      }
    );
    assert.equal(merged.bannerPreset, 'gold');
    assert.equal(merged.avatarFrame, 'neon');
    assert.equal(merged.moodStatus, 'dnd');
    assert.equal(merged.statusText, 'Не беспокоить');
    assert.deepEqual(merged.favoriteGenres, []);
    assert.equal(merged.showcasePrivacy, 'everyone');
  } finally {
    ctx.cleanup();
  }
});


test('extended profile studio fields, username change, socialLink validation, and password change', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user: u1 } = ctx.db.registerUser({ username: 'editor_one', password: 'oldpassword' });
    const { user: u2 } = ctx.db.registerUser({ username: 'taken_nick', password: 'secret2' });

    const { user: updated } = ctx.db.updateUserProfile(u1.id, {
      username: 'cinema_boss',
      nameStyle: 'gradient',
      cardStyle: 'neon',
      bannerPosition: 'top',
      bannerOverlay: 'dark',
      location: 'Москва',
      socialLink: '@cinema_boss',
      favoriteTitle: 'Интерстеллар',
      favoriteQuote: 'Не уходи смиренно в сумрак вечной тьмы'
    });
    assert.equal(updated.username, 'cinema_boss');
    assert.equal(updated.nameStyle, 'gradient');
    assert.equal(updated.cardStyle, 'neon');
    assert.equal(updated.bannerPosition, 'top');
    assert.equal(updated.bannerOverlay, 'dark');
    assert.equal(updated.location, 'Москва');
    assert.equal(updated.socialLink, '@cinema_boss');
    assert.equal(updated.favoriteTitle, 'Интерстеллар');
    assert.equal(updated.favoriteQuote, 'Не уходи смиренно в сумрак вечной тьмы');

    // Duplicate username rejected
    assert.throws(() => {
      ctx.db.updateUserProfile(u1.id, { username: u2.username });
    }, /занят/i);

    // XSS / unsafe socialLink rejected
    assert.throws(() => {
      ctx.db.updateUserProfile(u1.id, { socialLink: 'javascript:alert(1)' });
    });

    // Valid HTTPS socialLink accepted
    const { user: withUrl } = ctx.db.updateUserProfile(u1.id, { socialLink: 'https://t.me/cinema_boss' });
    assert.equal(withUrl.socialLink, 'https://t.me/cinema_boss');

    // Password change requires correct current password
    assert.throws(() => {
      ctx.db.changeUserPassword(u1.id, 'wrongpass', 'newpass123');
    });
    const res = ctx.db.changeUserPassword(u1.id, 'oldpassword', 'newpass123');
    assert.equal(res.ok, true);
    const logged = ctx.db.loginUser({ username: 'cinema_boss', password: 'newpass123' });
    assert.equal(logged.user.id, u1.id);
  } finally {
    ctx.cleanup();
  }
});


test('favoriteMovie poster/backdrop sanitization, cinemaTag, and adaptive banner preset persist safely', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user: u } = ctx.db.registerUser({ username: 'director_pass', password: 'secret123' });
    const { user: updated } = ctx.db.updateUserProfile(u.id, {
      bannerPreset: 'adaptive',
      cinemaTag: 'Эстет кадра',
      favoriteMovie: {
        id: '157336',
        type: 'movie',
        title: 'Интерстеллар',
        year: '2014',
        rating: '8.6',
        poster: 'https://image.tmdb.org/t/p/w342/poster.jpg',
        backdrop: 'https://image.tmdb.org/t/p/w1280/backdrop.jpg'
      }
    });
    assert.equal(updated.bannerPreset, 'adaptive');
    assert.equal(updated.cinemaTag, 'Эстет кадра');
    assert.equal(updated.favoriteTitle, 'Интерстеллар');
    assert.deepEqual(updated.favoriteMovie, {
      id: '157336',
      type: 'movie',
      title: 'Интерстеллар',
      year: '2014',
      rating: '8.6',
      poster: 'https://image.tmdb.org/t/p/w342/poster.jpg',
      backdrop: 'https://image.tmdb.org/t/p/w1280/backdrop.jpg'
    });

    // Unsafe poster/backdrop schemes are stripped while keeping clean metadata
    const { user: safe } = ctx.db.updateUserProfile(u.id, {
      favoriteMovie: {
        id: '1',
        type: 'movie',
        title: 'Дюна',
        year: '2021',
        rating: '8.1',
        poster: 'javascript:alert(1)',
        backdrop: 'data:text/html,<script>1</script>'
      }
    });
    assert.equal(safe.favoriteMovie.poster, '');
    assert.equal(safe.favoriteMovie.backdrop, '');
  } finally {
    ctx.cleanup();
  }
});


test('all 9 collector card styles and deterministic unique passCode persist cleanly', () => {
  const ctx = loadIsolatedDb();
  try {
    const { user: u1 } = ctx.db.registerUser({ username: 'foil_collector', password: 'secret123' });
    const { user: u2 } = ctx.db.registerUser({ username: 'holo_collector', password: 'secret123' });

    assert.match(u1.passCode, /^OULO-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.match(u2.passCode, /^OULO-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.notEqual(u1.passCode, u2.passCode);

    for (const style of ['obsidian', 'holo', 'foil', 'liquid', 'pearl', 'cosmos', 'gold', 'aurora', 'minimal']) {
      const { user: updated } = ctx.db.updateUserProfile(u1.id, { cardStyle: style });
      assert.equal(updated.cardStyle, style);
      assert.equal(updated.passCode, u1.passCode);
    }
  } finally {
    ctx.cleanup();
  }
});
