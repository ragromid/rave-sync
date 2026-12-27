const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  APP_SECRET,
  timingSafeStringEqual,
  normYo,
  sanitizeHexColor,
  isSafeImageUrl
} = require('./netsec');

const DATA_DIR = process.env.OULO_DATA_DIR
  ? path.resolve(process.env.OULO_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const DB_FILE = process.env.OULO_DB_FILE
  ? path.resolve(process.env.OULO_DB_FILE)
  : path.join(DATA_DIR, 'database.json');
const JWT_SECRET = APP_SECRET;

// Profile customization schema constants
const PROFILE_BANNER_PRESETS = ['adaptive', 'obsidian', 'emerald', 'crimson', 'cyber', 'gold', 'aurora', 'midnight', 'custom'];
const PROFILE_AVATAR_FRAMES = ['none', 'emerald', 'gold', 'neon', 'holo', 'cinema'];
const PROFILE_MOOD_STATUSES = ['', 'watching', 'open', 'chill', 'dnd', 'popcorn'];
const PROFILE_ACCENT_THEMES = ['emerald', 'crimson', 'amber', 'cyan', 'violet', 'rose'];
const PROFILE_SHOWCASE_PRIVACY = ['everyone', 'friends', 'private'];
const PROFILE_LANGS = ['ru', 'tr', 'de', 'en'];
function normalizeUserLang(raw, fallback = '') {
  const s = String(raw || '').trim().toLowerCase();
  return PROFILE_LANGS.includes(s) ? s : fallback;
}
const PERSONAL_ROOM_RESERVED_SLUGS = new Set([
  'admin', 'api', 'auth', 'login', 'logout', 'register', 'rooms', 'room',
  'explore', 'friends', 'saved', 'notifications', 'download', 'downloads',
  'tv', 'pro', 'premium', 'settings', 'profile', 'oulo', 'support', 'help',
  'status', 'public', 'static', 'assets', 'socket', 'tr', 'de', 'en', 'ru',
  'personal', 'create', 'join', 'leave', 'new', 'live', 'watch', 'movie', 'series'
]);
function normalizePersonalRoomSlug(raw) {
  const clean = String(raw || '').trim().toLowerCase().replace(/^\/+/, '').replace(/^room\//, '');
  if (!/^[a-z0-9][a-z0-9_-]{1,22}[a-z0-9]$/.test(clean)) return '';
  if (PERSONAL_ROOM_RESERVED_SLUGS.has(clean)) return '';
  return clean;
}
function sanitizePersonalRoom(raw, fallbackDisplayName = '') {
  if (!raw || typeof raw !== 'object') return null;
  const slug = normalizePersonalRoomSlug(raw.slug);
  if (!slug) return null;
  const fallbackName = fallbackDisplayName ? `Кинозал ${fallbackDisplayName}` : `Кинозал ${slug}`;
  const name = sanitizeStatusText(raw.name, 60) || fallbackName;
  return {
    slug,
    name,
    isPublic: !!raw.isPublic,
    hostOnlyControl: !!raw.hostOnlyControl,
    updatedAt: Number(raw.updatedAt) || Date.now()
  };
}
const PROFILE_NAME_STYLES = ['default', 'gradient', 'glow', 'gold', 'mono'];
const PROFILE_CARD_STYLES = ['obsidian', 'holo', 'foil', 'liquid', 'pearl', 'cosmos', 'gold', 'aurora', 'minimal', 'prism', 'neon', 'cinema', 'glass'];
const PROFILE_BANNER_POSITIONS = ['top', 'center', 'bottom'];
const PROFILE_BANNER_OVERLAYS = ['soft', 'medium', 'dark'];

const MAX_STATUS_TEXT_LEN = 48;
const MAX_FAVORITE_GENRES = 5;
const MAX_GENRE_LEN = 24;
const MAX_BANNER_URL_LEN = 2500000;
const MAX_LOCATION_LEN = 36;
const MAX_SOCIAL_LINK_LEN = 80;
const MAX_FAVORITE_TITLE_LEN = 60;
const MAX_FAVORITE_QUOTE_LEN = 110;
const MAX_CINEMA_TAG_LEN = 32;

function sanitizeFavoriteMovie(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = sanitizeStatusText(raw.title, MAX_FAVORITE_TITLE_LEN);
  if (!title) return null;
  const id = String(raw.id || '').trim().slice(0, 40);
  const type = raw.type === 'tv' ? 'tv' : 'movie';
  const year = String(raw.year || '').replace(/[^0-9]/g, '').slice(0, 4);
  const ratingNum = Number(raw.rating);
  const rating = Number.isFinite(ratingNum) && ratingNum > 0 && ratingNum <= 10
    ? ratingNum.toFixed(1)
    : '';
  const cleanImg = (val) => {
    if (typeof val !== 'string') return '';
    const s = val.trim();
    if (!s || s.length > 512) return '';
    if (s.startsWith('/') && !s.startsWith('//')) return s;
    return isSafeImageUrl(s, 512) ? s : '';
  };
  return {
    id,
    type,
    title,
    year,
    rating,
    poster: cleanImg(raw.poster),
    backdrop: cleanImg(raw.backdrop)
  };
}

function sanitizeSocialLink(value) {
  if (value === null || value === undefined) return '';
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, MAX_SOCIAL_LINK_LEN);
  if (!cleaned) return '';
  // Reject dangerous URI schemes (javascript:, data:, vbscript:, file:)
  if (/^(?:javascript|data|vbscript|file):/i.test(cleaned)) return '';
  // Allow @handle, t.me/..., instagram.com/..., or https://... / http://...
  if (/^@[a-zA-Z0-9_.-]{2,32}$/.test(cleaned)) return cleaned;
  if (/^https?:\/\/[^\s<>"{}|\\^`[\]]+$/i.test(cleaned)) return cleaned;
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/[^\s<>"{}|\\^`[\]]*)?$/i.test(cleaned)) return cleaned;
  return '';
}

function sanitizeProfileEnum(value, allowed, fallback) {
  if (typeof value !== 'string') return fallback;
  const norm = value.trim().toLowerCase();
  return allowed.includes(norm) ? norm : fallback;
}

function sanitizeStatusText(value, maxLen = MAX_STATUS_TEXT_LEN) {
  if (value === null || value === undefined) return '';
  const cleaned = String(value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, maxLen).join('');
}

function sanitizeFavoriteGenres(raw, fallback = []) {
  if (!Array.isArray(raw)) {
    return Array.isArray(fallback) ? [...fallback] : [];
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const truncated = Array.from(cleaned).slice(0, MAX_GENRE_LEN).join('').trim();
    if (!truncated) continue;
    const key = truncated.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(truncated);
    if (out.length >= MAX_FAVORITE_GENRES) break;
  }
  return out;
}

function sanitizeBannerUrl(url) {
  if (typeof url !== 'string') return '';
  const clean = url.trim();
  if (!clean) return '';
  return isSafeImageUrl(clean, MAX_BANNER_URL_LEN) ? clean : '';
}

// Optional Cloud persistence config (only active when GH_TOKEN env var is explicitly provided)
const GH_REPO = process.env.GH_REPO || 'ragromid/rave-sync';
const GH_BRANCH = 'db-storage';
const GH_FILE_PATH = 'database.json';

function getCloudToken() {
  return process.env.GH_TOKEN || '';
}

const dbDir = path.dirname(DB_FILE);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const DEFAULT_STATS = {
  watchSeconds: 0,
  moviesWatched: 0,
  episodesWatched: 0,
  roomsCreated: 0,
  messagesSent: 0,
  reactionsSent: 0
};

const DEFAULT_DB = {
  users: [],
  friendships: [], // { id, fromId, toId, status: 'pending' | 'accepted', createdAt }
  bookmarks: {},   // userId -> [ movieObj ]
  history: {},     // userId -> [ { movie, balancer, balancerKey, season, episode, voiceName, currentTime, duration, updatedAt } ]
  progress: {},    // userId -> { [movieId]: { balancerKey, balancerName, season, episode, voiceName, currentTime, duration, updatedAt } }
  ratings: {},     // userId -> { [compKey]: { score: 1..10, movie, updatedAt } }
  episodeTrackers: {}, // compKey -> { lastSeason, lastEpisode, lastAirDate, title, checkedAt }
  dms: {},         // pairKey ("u1:u2") -> [ { id, fromId, toId, text, createdAt, read } ]
  deletedUsers: {}, // userId -> deletedAt timestamp (so deleted users are not re-added during merge)
  deletedMessages: {}, // msgId -> deletedAt timestamp (so deleted DMs are not re-added during merge)
  notifications: {},   // userId -> [ { id, type, title, body, createdAt, ... } ]
  inbox: {},           // userId -> [ { id, type, title, body, read, createdAt, ... } ]
  savedRooms: {}   // roomCode -> serialized room state for serverless/Vercel persistence
};

let db = loadLocalDb();
let cloudInitialized = false;
let lastCloudLoadAt = 0;
let cloudInitPromise = null;
let cloudFileSha = null;
let lastCloudCommitSha = null;
let cloudSyncTimer = null;
let cloudSyncInFlight = null;
let cloudPendingSync = false;

function loadLocalDb() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      return mergeDb(DEFAULT_DB, parsed);
    }
  } catch (e) {
    console.error('Error loading local DB:', e.message);
  }
  return JSON.parse(JSON.stringify(DEFAULT_DB));
}

function mergeUserRecord(a, b) {
  if (!a) return b;
  if (!b) return a;
  const aTime = a.updatedAt || a.createdAt || 0;
  const bTime = b.updatedAt || b.createdAt || 0;
  const newer = bTime >= aTime ? b : a;
  const older = bTime >= aTime ? a : b;

  const statsA = a.stats || {};
  const statsB = b.stats || {};
  const mergedStats = { ...DEFAULT_STATS };
  for (const k of Object.keys(DEFAULT_STATS)) {
    mergedStats[k] = Math.max(Number(statsA[k]) || 0, Number(statsB[k]) || 0);
  }

  // Merge Web Push subscriptions by endpoint (up to 6 active devices per user)
  const subMap = new Map();
  for (const s of [...(Array.isArray(older.pushSubscriptions) ? older.pushSubscriptions : []), ...(Array.isArray(newer.pushSubscriptions) ? newer.pushSubscriptions : [])]) {
    if (s && s.endpoint && s.keys?.p256dh && s.keys?.auth) {
      subMap.set(s.endpoint, s);
    }
  }

  const sessTimeA = Number(a.sessionsUpdatedAt) || 0;
  const sessTimeB = Number(b.sessionsUpdatedAt) || 0;
  const latestSessions = sessTimeB >= sessTimeA
    ? (Array.isArray(b.sessions) ? b.sessions : (Array.isArray(a.sessions) ? a.sessions : []))
    : (Array.isArray(a.sessions) ? a.sessions : (Array.isArray(b.sessions) ? b.sessions : []));

  return {
    ...older,
    ...newer,
    passwordHash: newer.passwordHash || older.passwordHash || '',
    avatarUrl: newer.avatarUrl !== undefined ? newer.avatarUrl : (older.avatarUrl || ''),
    bio: newer.bio !== undefined ? newer.bio : (older.bio || ''),
    bannerPreset: newer.bannerPreset !== undefined ? newer.bannerPreset : (older.bannerPreset || 'obsidian'),
    bannerUrl: newer.bannerUrl !== undefined ? newer.bannerUrl : (older.bannerUrl || ''),
    bannerPosition: newer.bannerPosition !== undefined ? newer.bannerPosition : (older.bannerPosition || 'center'),
    bannerOverlay: newer.bannerOverlay !== undefined ? newer.bannerOverlay : (older.bannerOverlay || 'medium'),
    avatarFrame: newer.avatarFrame !== undefined ? newer.avatarFrame : (older.avatarFrame || 'none'),
    nameStyle: newer.nameStyle !== undefined ? newer.nameStyle : (older.nameStyle || 'default'),
    cardStyle: newer.cardStyle !== undefined ? newer.cardStyle : (older.cardStyle || 'obsidian'),
    moodStatus: newer.moodStatus !== undefined ? newer.moodStatus : (older.moodStatus || ''),
    statusText: newer.statusText !== undefined ? newer.statusText : (older.statusText || ''),
    location: newer.location !== undefined ? newer.location : (older.location || ''),
    socialLink: newer.socialLink !== undefined ? newer.socialLink : (older.socialLink || ''),
    favoriteTitle: newer.favoriteTitle !== undefined ? newer.favoriteTitle : (older.favoriteTitle || ''),
    favoriteQuote: newer.favoriteQuote !== undefined ? newer.favoriteQuote : (older.favoriteQuote || ''),
    favoriteMovie: newer.favoriteMovie !== undefined ? newer.favoriteMovie : (older.favoriteMovie || null),
    cinemaTag: newer.cinemaTag !== undefined ? newer.cinemaTag : (older.cinemaTag || ''),
    accentTheme: newer.accentTheme !== undefined ? newer.accentTheme : (older.accentTheme || 'emerald'),
    favoriteGenres: Array.isArray(newer.favoriteGenres)
      ? newer.favoriteGenres
      : (Array.isArray(older.favoriteGenres) ? older.favoriteGenres : []),
    showcasePrivacy: newer.showcasePrivacy !== undefined ? newer.showcasePrivacy : (older.showcasePrivacy || 'everyone'),
    lang: normalizeUserLang(newer.lang, '') || normalizeUserLang(older.lang, ''),
    isAdmin: newer.isAdmin !== undefined ? newer.isAdmin : !!older.isAdmin,
    plan: newer.plan !== undefined ? newer.plan : (older.plan || 'free'),
    premiumUntil: newer.premiumUntil !== undefined ? newer.premiumUntil : (older.premiumUntil || null),
    personalRoom: newer.personalRoom !== undefined ? newer.personalRoom : (older.personalRoom || null),
    sessions: latestSessions.slice(-15),
    sessionsUpdatedAt: Math.max(sessTimeA, sessTimeB),
    sessionsRevokedBefore: Math.max(Number(a.sessionsRevokedBefore) || 0, Number(b.sessionsRevokedBefore) || 0),
    pushSubscriptions: Array.from(subMap.values()).slice(-6),
    stats: mergedStats,
    lastSeenAt: Math.max(a.lastSeenAt || 0, b.lastSeenAt || 0),
    updatedAt: Math.max(aTime, bTime)
  };
}

function mergeDmMessage(a, b) {
  if (!a) return b;
  if (!b) return a;
  const aMod = Math.max(a.updatedAt || 0, a.editedAt || 0, a.viewedAt || 0, a.createdAt || 0);
  const bMod = Math.max(b.updatedAt || 0, b.editedAt || 0, b.viewedAt || 0, b.createdAt || 0);
  const newer = bMod >= aMod ? b : a;
  const older = bMod >= aMod ? a : b;
  const viewed = !!(a.viewed || b.viewed);
  return {
    ...older,
    ...newer,
    text: (b.editedAt || 0) >= (a.editedAt || 0) ? (b.text ?? a.text) : (a.text ?? b.text),
    editedAt: Math.max(a.editedAt || 0, b.editedAt || 0) || undefined,
    read: !!(a.read || b.read),
    viewed,
    viewedAt: Math.max(a.viewedAt || 0, b.viewedAt || 0) || undefined,
    imageUrl: viewed ? '' : (newer.imageUrl || older.imageUrl || ''),
    reactions: newer.reactions || older.reactions || {},
    updatedAt: Math.max(aMod, bMod)
  };
}

function mergeDb(base, incoming) {
  if (!incoming || typeof incoming !== 'object') return base;
  const deletedUsers = {
    ...(base?.deletedUsers || {}),
    ...(incoming.deletedUsers && typeof incoming.deletedUsers === 'object' ? incoming.deletedUsers : {})
  };
  const deletedMessages = {
    ...(base?.deletedMessages || {}),
    ...(incoming.deletedMessages && typeof incoming.deletedMessages === 'object' ? incoming.deletedMessages : {})
  };

  const userMap = new Map();
  for (const u of (Array.isArray(base?.users) ? base.users : [])) {
    if (u && u.id && !deletedUsers[u.id]) userMap.set(u.id, u);
  }
  for (const u of (Array.isArray(incoming.users) ? incoming.users : [])) {
    if (u && u.id && !deletedUsers[u.id]) {
      const prev = userMap.get(u.id);
      userMap.set(u.id, mergeUserRecord(prev, u));
    }
  }

  // Merge friendships by id
  const fMap = new Map();
  for (const f of (Array.isArray(base?.friendships) ? base.friendships : [])) {
    if (f && f.id) fMap.set(f.id, f);
  }
  for (const f of (Array.isArray(incoming.friendships) ? incoming.friendships : [])) {
    if (f && f.id) {
      const prev = fMap.get(f.id);
      fMap.set(f.id, prev && prev.status === 'accepted' ? prev : f);
    }
  }

  // Deep-merge Direct Messages per conversation pairKey by message.id
  const mergedDms = {};
  const dmKeys = new Set([
    ...Object.keys(base?.dms && typeof base.dms === 'object' ? base.dms : {}),
    ...Object.keys(incoming.dms && typeof incoming.dms === 'object' ? incoming.dms : {})
  ]);
  for (const pairKey of dmKeys) {
    const msgMap = new Map();
    const listA = Array.isArray(base?.dms?.[pairKey]) ? base.dms[pairKey] : [];
    const listB = Array.isArray(incoming?.dms?.[pairKey]) ? incoming.dms[pairKey] : [];
    for (const m of listA) {
      if (m && m.id && !deletedMessages[m.id]) msgMap.set(m.id, m);
    }
    for (const m of listB) {
      if (m && m.id && !deletedMessages[m.id]) {
        const prev = msgMap.get(m.id);
        msgMap.set(m.id, mergeDmMessage(prev, m));
      }
    }
    mergedDms[pairKey] = Array.from(msgMap.values())
      .sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0))
      .slice(-150);
  }

  // Deep-merge savedRooms by roomCode (combining messages by id)
  const mergedRooms = {};
  const roomCodes = new Set([
    ...Object.keys(base?.savedRooms && typeof base.savedRooms === 'object' ? base.savedRooms : {}),
    ...Object.keys(incoming.savedRooms && typeof incoming.savedRooms === 'object' ? incoming.savedRooms : {})
  ]);
  for (const code of roomCodes) {
    const rA = base?.savedRooms?.[code];
    const rB = incoming?.savedRooms?.[code];
    if (!rA) { mergedRooms[code] = rB; continue; }
    if (!rB) { mergedRooms[code] = rA; continue; }
    const timeA = rA.playback?.updatedAt || rA.createdAt || 0;
    const timeB = rB.playback?.updatedAt || rB.createdAt || 0;
    const newerR = timeB >= timeA ? rB : rA;
    const olderR = timeB >= timeA ? rA : rB;
    const rMsgMap = new Map();
    for (const m of (Array.isArray(olderR.messages) ? olderR.messages : [])) {
      if (m && m.id && !deletedMessages[m.id]) rMsgMap.set(m.id, m);
    }
    for (const m of (Array.isArray(newerR.messages) ? newerR.messages : [])) {
      if (m && m.id && !deletedMessages[m.id]) {
        const prev = rMsgMap.get(m.id);
        rMsgMap.set(m.id, mergeDmMessage(prev, m));
      }
    }
    mergedRooms[code] = {
      ...olderR,
      ...newerR,
      messages: Array.from(rMsgMap.values())
        .sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0))
        .slice(-100)
    };
  }

  // Merge notifications per userId by notif.id
  const mergedNotifs = {};
  const notifUsers = new Set([
    ...Object.keys(base?.notifications && typeof base.notifications === 'object' ? base.notifications : {}),
    ...Object.keys(incoming.notifications && typeof incoming.notifications === 'object' ? incoming.notifications : {})
  ]);
  for (const uid of notifUsers) {
    const nMap = new Map();
    for (const n of (Array.isArray(base?.notifications?.[uid]) ? base.notifications[uid] : [])) {
      if (n && n.id && !deletedMessages[n.id]) nMap.set(n.id, n);
    }
    for (const n of (Array.isArray(incoming?.notifications?.[uid]) ? incoming.notifications[uid] : [])) {
      if (n && n.id && !deletedMessages[n.id]) nMap.set(n.id, n);
    }
    const arr = Array.from(nMap.values()).sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0)).slice(-25);
    if (arr.length > 0) mergedNotifs[uid] = arr;
  }

  // Merge persistent inbox notifications per userId by notif.id (preserving read=true)
  const mergedInbox = {};
  const inboxUsers = new Set([
    ...Object.keys(base?.inbox && typeof base.inbox === 'object' ? base.inbox : {}),
    ...Object.keys(incoming.inbox && typeof incoming.inbox === 'object' ? incoming.inbox : {})
  ]);
  for (const uid of inboxUsers) {
    const iMap = new Map();
    for (const n of (Array.isArray(base?.inbox?.[uid]) ? base.inbox[uid] : [])) {
      if (n && n.id && !deletedMessages[n.id]) iMap.set(n.id, n);
    }
    for (const n of (Array.isArray(incoming?.inbox?.[uid]) ? incoming.inbox[uid] : [])) {
      if (n && n.id && !deletedMessages[n.id]) {
        const prev = iMap.get(n.id);
        iMap.set(n.id, prev ? { ...prev, ...n, read: !!(prev.read || n.read) } : n);
      }
    }
    const arr = Array.from(iMap.values())
      .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0))
      .slice(0, 60);
    if (arr.length > 0) mergedInbox[uid] = arr;
  }

  const out = {
    users: Array.from(userMap.values()),
    friendships: Array.from(fMap.values()),
    bookmarks: { ...(base?.bookmarks || {}), ...(incoming.bookmarks && typeof incoming.bookmarks === 'object' ? incoming.bookmarks : {}) },
    history: { ...(base?.history || {}), ...(incoming.history && typeof incoming.history === 'object' ? incoming.history : {}) },
    progress: { ...(base?.progress || {}), ...(incoming.progress && typeof incoming.progress === 'object' ? incoming.progress : {}) },
    ratings: { ...(base?.ratings || {}), ...(incoming.ratings && typeof incoming.ratings === 'object' ? incoming.ratings : {}) },
    episodeTrackers: { ...(base?.episodeTrackers || {}), ...(incoming.episodeTrackers && typeof incoming.episodeTrackers === 'object' ? incoming.episodeTrackers : {}) },
    dms: mergedDms,
    deletedUsers,
    deletedMessages,
    notifications: mergedNotifs,
    inbox: mergedInbox,
    savedRooms: mergedRooms
  };
  return out;
}

async function ensureCloudLoaded() {
  if (!cloudInitialized) {
    if (!cloudInitPromise) {
      cloudInitPromise = initCloudDb().finally(() => { cloudInitPromise = null; });
    }
    await cloudInitPromise;
    return;
  }
  // On Vercel Serverless, refresh from cloud if more than 15s elapsed since last pull
  if (process.env.VERCEL && Date.now() - lastCloudLoadAt > 15000 && !cloudSyncInFlight) {
    await initCloudDb();
  }
}

// Initialize & pull persistent DB from cloud branch on server startup or serverless refresh
async function initCloudDb() {
  if (!process.env.VERCEL) {
    cloudInitialized = true;
    return;
  }
  const token = getCloudToken();
  if (!token) {
    cloudInitialized = true;
    return;
  }
  const headers = {
    'Authorization': `Bearer ${token}`,
    'Accept': 'application/vnd.github+json',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'If-None-Match': `"bypass-${Date.now()}-${Math.random()}"`,
    'User-Agent': 'RaveLampa-Server'
  };

  try {
    // 1. Check `db-storage` branch ref to get exact latest commit SHA (bypasses /contents/ branch CDN cache)
    const branchRes = await fetch(`https://api.github.com/repos/${GH_REPO}/git/ref/heads/${GH_BRANCH}?t=${Date.now()}`, {
      headers,
      signal: AbortSignal.timeout(7000)
    });

    let commitSha = '';
    if (branchRes.status === 404) {
      const mainRes = await fetch(`https://api.github.com/repos/${GH_REPO}/git/ref/heads/main`, {
        headers,
        signal: AbortSignal.timeout(7000)
      });
      if (mainRes.ok) {
        const mainRef = await mainRes.json();
        await fetch(`https://api.github.com/repos/${GH_REPO}/git/refs`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ref: `refs/heads/${GH_BRANCH}`,
            sha: mainRef.object.sha
          }),
          signal: AbortSignal.timeout(7000)
        });
        commitSha = mainRef.object?.sha || '';
      }
    } else if (branchRes.ok) {
      const branchData = await branchRes.json();
      commitSha = branchData?.object?.sha || '';
    }

    // Fast path: if commit SHA on `db-storage` has not changed since our last pull, skip downloading database.json
    if (cloudInitialized && commitSha && commitSha === lastCloudCommitSha && cloudFileSha) {
      lastCloudLoadAt = Date.now();
      return;
    }

    // 2. Fetch `database.json` by exact commitSha (immutable ref -> 0% CDN staleness!)
    const refParam = commitSha || GH_BRANCH;
    const fileRes = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_FILE_PATH}?ref=${refParam}&t=${Date.now()}`, {
      headers,
      signal: AbortSignal.timeout(8000)
    });

    if (fileRes.ok) {
      const fileData = await fileRes.json();
      cloudFileSha = fileData.sha;
      if (commitSha) lastCloudCommitSha = commitSha;
      let contentStr = '';
      if (fileData.content) {
        contentStr = Buffer.from(fileData.content, 'base64').toString('utf8');
      } else if (fileData.download_url) {
        // Fallback for files where GitHub omits content
        const rawRes = await fetch(fileData.download_url, { signal: AbortSignal.timeout(6000) });
        if (rawRes.ok) contentStr = await rawRes.text();
      }
      if (contentStr && contentStr.trim().startsWith('{')) {
        try {
          const remoteDb = JSON.parse(contentStr);
          db = mergeDb(remoteDb, db);
          try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8'); } catch {}
        } catch (parseErr) {
          console.error('[CloudDB] JSON parse warning:', parseErr.message);
        }
      }
      cloudInitialized = true;
      lastCloudLoadAt = Date.now();
    } else if (fileRes.status === 404) {
      cloudInitialized = true;
      lastCloudLoadAt = Date.now();
      await pushToCloudDb();
    } else {
      cloudInitialized = true;
      lastCloudLoadAt = Date.now();
    }
  } catch (e) {
    cloudInitialized = true;
    lastCloudLoadAt = Date.now();
    console.error('[CloudDB] Sync warning:', e.message);
  }
}

async function _doPushToCloudDb() {
  const token = getCloudToken();
  if (!token) return;

  for (let attempt = 0; attempt < 4; attempt++) {
    const headers = {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'If-None-Match': `"bypass-${Date.now()}-${attempt}"`,
      'User-Agent': 'RaveLampa-Server'
    };
    try {
      // Always verify latest commit SHA on branch before PUT so concurrent writes are merged cleanly
      const branchRes = await fetch(`https://api.github.com/repos/${GH_REPO}/git/ref/heads/${GH_BRANCH}?t=${Date.now()}`, {
        headers,
        signal: AbortSignal.timeout(6000)
      });
      let remoteCommitSha = '';
      if (branchRes.ok) {
        const bData = await branchRes.json();
        remoteCommitSha = bData?.object?.sha || '';
      }

      if (!cloudFileSha || attempt > 0 || (remoteCommitSha && remoteCommitSha !== lastCloudCommitSha)) {
        const refParam = remoteCommitSha || GH_BRANCH;
        const getRes = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_FILE_PATH}?ref=${refParam}&t=${Date.now()}`, {
          headers,
          signal: AbortSignal.timeout(7000)
        });
        if (getRes.ok) {
          const j = await getRes.json();
          cloudFileSha = j.sha;
          if (remoteCommitSha) lastCloudCommitSha = remoteCommitSha;
          let remoteContent = '';
          if (j.content) {
            remoteContent = Buffer.from(j.content, 'base64').toString('utf8');
          } else if (j.download_url) {
            const rawRes = await fetch(j.download_url, { signal: AbortSignal.timeout(6000) });
            if (rawRes.ok) remoteContent = await rawRes.text();
          }
          if (remoteContent && remoteContent.trim().startsWith('{')) {
            try {
              const remoteDb = JSON.parse(remoteContent);
              db = mergeDb(remoteDb, db);
              fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
            } catch {}
          }
        }
      }

      const body = {
        message: `Sync DB (${db.users.length} users) [skip ci] [skip vercel]`,
        content: Buffer.from(JSON.stringify(db, null, 2), 'utf8').toString('base64'),
        branch: GH_BRANCH
      };
      if (cloudFileSha) body.sha = cloudFileSha;

      const putRes = await fetch(`https://api.github.com/repos/${GH_REPO}/contents/${GH_FILE_PATH}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      });

      if (putRes.ok) {
        const putData = await putRes.json();
        cloudFileSha = putData.content?.sha || cloudFileSha;
        lastCloudCommitSha = putData.commit?.sha || lastCloudCommitSha;
        lastCloudLoadAt = Date.now();
        return;
      } else if (putRes.status === 409 || putRes.status === 422) {
        cloudFileSha = null;
        lastCloudCommitSha = null;
        await new Promise(r => setTimeout(r, 150 * (attempt + 1)));
        continue;
      } else {
        console.error('[CloudDB] Push HTTP error:', putRes.status);
        return;
      }
    } catch (e) {
      console.error('[CloudDB] Push warning:', e.message);
      return;
    }
  }
}

let lastCloudPushDoneAt = 0;

async function pushToCloudDb() {
  if (!process.env.VERCEL) return;
  if (!cloudInitialized) {
    cloudPendingSync = true;
    return;
  }
  // Debounce cloud pushes to at most once every 30 seconds to prevent GitHub API rate limits & deployment storms
  if (Date.now() - lastCloudPushDoneAt < 30000 && !cloudPendingSync) {
    if (!cloudSyncTimer) {
      cloudSyncTimer = setTimeout(() => {
        cloudSyncTimer = null;
        pushToCloudDb();
      }, Math.max(1000, 30000 - (Date.now() - lastCloudPushDoneAt)));
    }
    return;
  }
  if (cloudSyncInFlight) {
    cloudPendingSync = true;
    return cloudSyncInFlight;
  }
  lastCloudPushDoneAt = Date.now();
  cloudSyncInFlight = _doPushToCloudDb().finally(() => {
    cloudSyncInFlight = null;
    if (cloudPendingSync) {
      cloudPendingSync = false;
      setTimeout(() => { pushToCloudDb(); }, 20000);
    }
  });
  return cloudSyncInFlight;
}

async function flushCloudDb() {
  if (!process.env.VERCEL) return;
  if (cloudSyncTimer) {
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = null;
  }
  await pushToCloudDb();
}

function saveDb(immediateCloud = true) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (e) {
    console.error('Error saving local DB:', e.message);
  }

  if (immediateCloud === 'localOnly') return;
  if (immediateCloud === 'lazy') {
    if (!cloudSyncTimer) {
      cloudSyncTimer = setTimeout(() => {
        cloudSyncTimer = null;
        pushToCloudDb();
      }, 45000);
    }
    return;
  }

  if (cloudSyncTimer) {
    clearTimeout(cloudSyncTimer);
    cloudSyncTimer = null;
  }
  if (immediateCloud) {
    pushToCloudDb();
  } else {
    cloudSyncTimer = setTimeout(() => {
      cloudSyncTimer = null;
      pushToCloudDb();
    }, 600);
  }
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string' || !stored.includes(':')) return false;
  try {
    if (stored.startsWith('scrypt:')) {
      const parts = stored.split(':');
      if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
      const [, salt, originalHash] = parts;
      const expectedBuf = Buffer.from(originalHash, 'hex');
      const actualBuf = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
      if (expectedBuf.length !== actualBuf.length) return false;
      return crypto.timingSafeEqual(actualBuf, expectedBuf);
    }
    // Backward compatibility with legacy pbkdf2 hashes
    const [salt, originalHash] = stored.split(':');
    if (!salt || !originalHash) return false;
    const expectedBuf = Buffer.from(originalHash, 'hex');
    const actualBuf = crypto.pbkdf2Sync(String(password), salt, 10000, 64, 'sha512');
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
}

function parseDeviceInfo(meta = {}) {
  const ua = String(meta.userAgent || '').trim();
  const isTvFlag = !!meta.isTv;

  let deviceType = 'desktop';
  let os = 'Устройство';
  if (isTvFlag || /Smart-?TV|Tizen|Web0S|WebOS|BRAVIA|AppleTV|Android\s?TV|AFT[A-Z0-9]+|MSX|Media Station X|VIDAA|NetCast/i.test(ua)) {
    deviceType = 'tv';
    if (/Tizen/i.test(ua)) os = 'Samsung Smart TV';
    else if (/Web0S|WebOS/i.test(ua)) os = 'LG Smart TV';
    else if (/Android/i.test(ua)) os = 'Android TV';
    else if (/MSX|Media Station X/i.test(ua)) os = 'Media Station X';
    else os = 'Smart TV';
  } else if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
    deviceType = 'tablet';
    os = /iPad/i.test(ua) ? 'iPad' : 'Планшет Android';
  } else if (/iPhone|iPod/i.test(ua)) {
    deviceType = 'mobile';
    os = 'iPhone';
  } else if (/Android/i.test(ua)) {
    deviceType = 'mobile';
    os = 'Android';
  } else if (/Windows NT/i.test(ua)) {
    deviceType = 'desktop';
    os = 'Windows';
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    deviceType = 'desktop';
    os = 'macOS';
  } else if (/CrOS/i.test(ua)) {
    deviceType = 'desktop';
    os = 'ChromeOS';
  } else if (/Linux/i.test(ua)) {
    deviceType = 'desktop';
    os = 'Linux';
  }

  let browser = '';
  if (/YaBrowser/i.test(ua)) browser = 'Яндекс Браузер';
  else if (/Edg(?:A|iOS)?\//i.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
  else if (/Firefox|FxiOS/i.test(ua)) browser = 'Firefox';
  else if (/SamsungBrowser/i.test(ua)) browser = 'Samsung Internet';
  else if (/CriOS|Chrome/i.test(ua) && !/Edg|OPR|YaBrowser/i.test(ua)) browser = 'Chrome';
  else if (/Safari/i.test(ua) && !/Chrome|CriOS/i.test(ua)) browser = 'Safari';
  else if (/Telegram/i.test(ua)) browser = 'Telegram';

  const deviceName = browser ? `${os} · ${browser}` : os;
  const rawIp = String(meta.ip || '').replace(/^::ffff:/i, '').trim().slice(0, 64);

  return {
    deviceName,
    deviceType,
    os,
    browser,
    ip: rawIp
  };
}

function signToken(user, sessionId = null) {
  const payload = {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    avatar: user.avatar,
    color: user.color,
    iat: Date.now()
  };
  if (sessionId) payload.sid = String(sessionId);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest('base64url');
  if (!timingSafeStringEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || !payload.id || db.deletedUsers?.[payload.id]) return null;
    const u = db.users.find(x => x.id === payload.id);
    if (!u) return null;
    if (payload.sid) {
      const list = Array.isArray(u.sessions) ? u.sessions : [];
      if (!list.some(s => s && s.id === payload.sid)) {
        return null; // Session was revoked!
      }
    } else if (u.sessionsRevokedBefore && Number(payload.iat || 0) < Number(u.sessionsRevokedBefore)) {
      return null; // Legacy token invalidated via "log out all other devices"
    }
    return payload;
  } catch {
    return null;
  }
}

function createUserSession(userId, meta = {}) {
  const u = db.users.find(x => x.id === userId);
  if (!u) return null;
  if (!Array.isArray(u.sessions)) u.sessions = [];
  const info = parseDeviceInfo(meta);
  const now = Date.now();
  const sess = {
    id: 's_' + crypto.randomBytes(8).toString('hex'),
    deviceName: info.deviceName,
    deviceType: info.deviceType,
    os: info.os,
    browser: info.browser,
    ip: info.ip,
    createdAt: now,
    lastActiveAt: now
  };
  u.sessions.push(sess);
  if (u.sessions.length > 15) {
    u.sessions = u.sessions.slice(-15);
  }
  u.sessionsUpdatedAt = now;
  u.updatedAt = now;
  saveDb(true);
  return { session: sess, token: signToken(u, sess.id) };
}

function touchUserSession(userId, sid, meta = {}) {
  if (!userId || !sid) return;
  const u = db.users.find(x => x.id === userId);
  if (!u || !Array.isArray(u.sessions)) return;
  const sess = u.sessions.find(s => s && s.id === sid);
  if (!sess) return;
  const now = Date.now();
  const prev = Number(sess.lastActiveAt) || 0;
  sess.lastActiveAt = now;
  if (meta.ip) {
    const cleanIp = String(meta.ip).replace(/^::ffff:/i, '').trim().slice(0, 64);
    if (cleanIp) sess.ip = cleanIp;
  }
  if (meta.isTv && sess.deviceType !== 'tv') {
    const info = parseDeviceInfo({ ...meta, isTv: true });
    sess.deviceType = info.deviceType;
    sess.deviceName = info.deviceName;
  }
  if (now - prev >= 5 * 60 * 1000) {
    u.sessionsUpdatedAt = now;
    saveDb(false);
  }
}

function listUserSessions(userId) {
  const u = db.users.find(x => x.id === userId);
  if (!u || !Array.isArray(u.sessions)) return [];
  return [...u.sessions]
    .filter(Boolean)
    .sort((a, b) => (Number(b.lastActiveAt) || 0) - (Number(a.lastActiveAt) || 0));
}

function revokeUserSession(userId, sid) {
  if (!userId || !sid) return false;
  const u = db.users.find(x => x.id === userId);
  if (!u || !Array.isArray(u.sessions)) return false;
  const before = u.sessions.length;
  u.sessions = u.sessions.filter(s => s && s.id !== sid);
  if (u.sessions.length !== before) {
    const now = Date.now();
    u.sessionsUpdatedAt = now;
    u.updatedAt = now;
    saveDb(true);
    return true;
  }
  return false;
}

function revokeOtherUserSessions(userId, keepSid) {
  const u = db.users.find(x => x.id === userId);
  if (!u) return [];
  const prev = Array.isArray(u.sessions) ? u.sessions : [];
  const revokedIds = prev.filter(s => s && s.id !== keepSid).map(s => s.id);
  u.sessions = keepSid ? prev.filter(s => s && s.id === keepSid) : [];
  const now = Date.now();
  u.sessionsRevokedBefore = now;
  u.sessionsUpdatedAt = now;
  u.updatedAt = now;
  saveDb(true);
  return revokedIds;
}

function isUserPremium(u) {
  if (!u) return false;
  if (u.isAdmin || String(u.username || '').toLowerCase() === 'rashid') return true;
  if (u.plan === 'premium') {
    if (!u.premiumUntil) return true;
    return Number(u.premiumUntil) > Date.now();
  }
  return false;
}

function computeUserPassCode(userId) {
  const hash = crypto.createHash('sha256').update(`oulo-pass:${String(userId || 'guest')}`).digest('hex').toUpperCase();
  return `OULO-${hash.slice(0, 4)}-${hash.slice(4, 8)}`;
}

function publicUser(u) {
  if (!u) return null;
  const historyList = db.history[u.id] || [];
  const bookmarksList = db.bookmarks[u.id] || [];
  const friendsCount = db.friendships.filter(
    f => f.status === 'accepted' && (f.fromId === u.id || f.toId === u.id)
  ).length;

  const isPrem = isUserPremium(u);
  const stats = { ...DEFAULT_STATS, ...(u.stats || {}) };
  return {
    id: u.id,
    passCode: computeUserPassCode(u.id),
    username: u.username,
    displayName: u.displayName || u.username,
    avatar: u.avatar || '◆',
    avatarUrl: u.avatarUrl || '',
    color: u.color || '#7c5cff',
    bio: u.bio || '',
    bannerPreset: sanitizeProfileEnum(u.bannerPreset, PROFILE_BANNER_PRESETS, 'obsidian'),
    bannerUrl: sanitizeBannerUrl(u.bannerUrl),
    bannerPosition: sanitizeProfileEnum(u.bannerPosition, PROFILE_BANNER_POSITIONS, 'center'),
    bannerOverlay: sanitizeProfileEnum(u.bannerOverlay, PROFILE_BANNER_OVERLAYS, 'medium'),
    avatarFrame: sanitizeProfileEnum(u.avatarFrame, PROFILE_AVATAR_FRAMES, 'none'),
    nameStyle: sanitizeProfileEnum(u.nameStyle, PROFILE_NAME_STYLES, 'default'),
    cardStyle: sanitizeProfileEnum(u.cardStyle, PROFILE_CARD_STYLES, 'obsidian'),
    moodStatus: sanitizeProfileEnum(u.moodStatus, PROFILE_MOOD_STATUSES, ''),
    statusText: sanitizeStatusText(u.statusText),
    location: sanitizeStatusText(u.location, MAX_LOCATION_LEN),
    socialLink: sanitizeSocialLink(u.socialLink),
    favoriteTitle: sanitizeStatusText(u.favoriteTitle, MAX_FAVORITE_TITLE_LEN),
    favoriteQuote: sanitizeStatusText(u.favoriteQuote, MAX_FAVORITE_QUOTE_LEN),
    favoriteMovie: sanitizeFavoriteMovie(u.favoriteMovie),
    cinemaTag: sanitizeStatusText(u.cinemaTag, MAX_CINEMA_TAG_LEN),
    accentTheme: sanitizeProfileEnum(u.accentTheme, PROFILE_ACCENT_THEMES, 'emerald'),
    favoriteGenres: sanitizeFavoriteGenres(u.favoriteGenres),
    showcasePrivacy: sanitizeProfileEnum(u.showcasePrivacy, PROFILE_SHOWCASE_PRIVACY, 'everyone'),
    lang: normalizeUserLang(u.lang, ''),
    isAdmin: !!u.isAdmin,
    plan: isPrem ? 'premium' : 'free',
    isPremium: isPrem,
    premiumUntil: u.premiumUntil || null,
    personalRoom: isPrem ? sanitizePersonalRoom(u.personalRoom, u.displayName || u.username) : null,
    settings: u.settings || { proxyMode: 'auto' },
    stats: {
      ...stats,
      historyCount: historyList.length,
      bookmarksCount: bookmarksList.length,
      friendsCount
    },
    createdAt: u.createdAt
  };
}

const sanitizeUser = publicUser;

const AVATARS = ['◆', '▲', '●', '✦', '◈', '◉', '◎', '◇'];
const COLORS = ['#7c5cff', '#ff4d79', '#00d2ff', '#00e676', '#ffab00', '#ff6d00', '#e040fb', '#1de9b6'];

function registerUser({ username, password, displayName, avatar, avatarUrl, color, lang }, deviceMeta = null) {
  const cleanUser = String(username || '').trim().toLowerCase();
  if (!/^[a-z0-9_.-]{3,24}$/.test(cleanUser)) {
    throw new Error('Логин должен быть от 3 до 24 символов (латиница, цифры, _ . -)');
  }
  if (!password || String(password).length < 4) {
    throw new Error('Пароль должен быть не менее 4 символов');
  }
  const existing = db.users.find(u => u.username === cleanUser);
  if (existing && existing.passwordHash) {
    throw new Error('Этот логин уже занят');
  }

  let safeAvatarUrl = '';
  if (avatarUrl !== undefined && avatarUrl !== null) {
    const cleanUrl = String(avatarUrl).trim();
    if (cleanUrl) {
      if (isSafeImageUrl(cleanUrl, 250000)) {
        safeAvatarUrl = cleanUrl;
      } else {
        throw new Error('Неподдерживаемый формат аватара (допустимы JPEG/PNG/WebP)');
      }
    }
  }

  const fallbackColor = COLORS[Math.floor(Math.random() * COLORS.length)];
  const safeColor = color ? sanitizeHexColor(color, fallbackColor) : fallbackColor;
  const cleanDisplayName = String(displayName || username).trim().slice(0, 30) || cleanUser;
  const defaultInitial = cleanDisplayName.charAt(0).toUpperCase() || 'U';
  let user;
  if (existing && !existing.passwordHash) {
    existing.passwordHash = hashPassword(String(password));
    existing.displayName = cleanDisplayName;
    existing.avatar = avatar ? String(avatar).slice(0, 8) : defaultInitial;
    if (safeAvatarUrl) existing.avatarUrl = safeAvatarUrl;
    if (color) existing.color = safeColor;
    const regLang = normalizeUserLang(lang, '');
    if (regLang) existing.lang = regLang;
    existing.updatedAt = Date.now();
    user = existing;
  } else {
    const regLang = normalizeUserLang(lang, '');
    user = {
      id: 'u_' + crypto.randomBytes(6).toString('hex'),
      username: cleanUser,
      displayName: cleanDisplayName,
      passwordHash: hashPassword(String(password)),
      avatar: avatar ? String(avatar).slice(0, 8) : defaultInitial,
      avatarUrl: safeAvatarUrl,
      color: safeColor,
      bio: '',
      bannerPreset: 'obsidian',
      bannerUrl: '',
      bannerPosition: 'center',
      bannerOverlay: 'medium',
      avatarFrame: 'none',
      nameStyle: 'default',
      cardStyle: 'obsidian',
      moodStatus: '',
      statusText: '',
      location: '',
      socialLink: '',
      favoriteTitle: '',
      favoriteQuote: '',
      favoriteMovie: null,
      cinemaTag: '',
      accentTheme: 'emerald',
      favoriteGenres: [],
      showcasePrivacy: 'everyone',
      lang: regLang,
      settings: { proxyMode: 'auto' },
      stats: { ...DEFAULT_STATS },
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    db.users.push(user);
  }

  saveDb(true);
  if (deviceMeta) {
    const created = createUserSession(user.id, deviceMeta);
    if (created) return { user: publicUser(user), token: created.token, sessionId: created.session.id };
  }
  return { user: publicUser(user), token: signToken(user) };
}

function loginUser({ username, password }, deviceMeta = null) {
  const cleanUser = String(username || '').trim().toLowerCase();
  const user = db.users.find(u => u.username === cleanUser);
  if (!user || !user.passwordHash) {
    throw new Error('Неверный логин или пароль');
  }
  if (!verifyPassword(String(password || ''), user.passwordHash)) {
    throw new Error('Неверный логин или пароль');
  }
  // Transparently upgrade legacy pbkdf2 hash to scrypt on successful login
  if (!user.passwordHash.startsWith('scrypt:')) {
    user.passwordHash = hashPassword(String(password));
    user.updatedAt = Date.now();
    saveDb(false);
  }
  if (deviceMeta) {
    const created = createUserSession(user.id, deviceMeta);
    if (created) return { user: publicUser(user), token: created.token, sessionId: created.session.id };
  }
  return { user: publicUser(user), token: signToken(user) };
}

function getUserById(id) {
  const u = db.users.find(x => x.id === id);
  return publicUser(u);
}

function getUserByPersonalRoomSlug(rawSlug) {
  const slug = normalizePersonalRoomSlug(rawSlug);
  if (!slug) return null;
  const u = db.users.find(x => x && isUserPremium(x) && x.personalRoom && normalizePersonalRoomSlug(x.personalRoom.slug) === slug);
  return u ? publicUser(u) : null;
}

function suggestPersonalRoomSlug(u) {
  if (!u) return '';
  const baseRaw = String(u.username || u.displayName || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 20);
  const candidates = [];
  if (baseRaw.length >= 3) candidates.push(baseRaw);
  if (baseRaw.length >= 2) candidates.push(`${baseRaw}-hall`, `${baseRaw}-tv`);
  for (let i = 1; i <= 9; i++) {
    candidates.push(`${baseRaw || 'cinema'}${i}`);
  }
  for (const c of candidates) {
    const clean = normalizePersonalRoomSlug(c);
    if (!clean) continue;
    const taken = db.users.some(x => x && x.id !== u.id && x.personalRoom && normalizePersonalRoomSlug(x.personalRoom.slug) === clean);
    if (!taken) return clean;
  }
  return '';
}

function updatePersonalRoom(userId, payload = {}) {
  const u = db.users.find(x => x.id === userId);
  if (!u) throw new Error('Пользователь не найден');
  if (!isUserPremium(u)) {
    const err = new Error('Личная постоянная комната доступна по подписке oulo PRO');
    err.code = 'PREMIUM_REQUIRED';
    throw err;
  }
  const slug = normalizePersonalRoomSlug(payload.slug);
  if (!slug) {
    throw new Error('Адрес комнаты: 3–24 символа (латиница, цифры, - и _), без служебных слов');
  }
  const conflict = db.users.find(
    x => x && x.id !== u.id && x.personalRoom && normalizePersonalRoomSlug(x.personalRoom.slug) === slug
  );
  if (conflict) {
    throw new Error('Этот адрес комнаты уже занят');
  }
  const prevSlug = u.personalRoom ? normalizePersonalRoomSlug(u.personalRoom.slug) : '';
  const cleanName = sanitizeStatusText(payload.name, 60) || `Кинозал ${u.displayName || u.username}`;
  u.personalRoom = {
    slug,
    name: cleanName,
    isPublic: !!payload.isPublic,
    hostOnlyControl: !!payload.hostOnlyControl,
    updatedAt: Date.now()
  };
  u.updatedAt = Date.now();
  saveDb(true);
  return { user: publicUser(u), prevSlug };
}

function deletePersonalRoom(userId) {
  const u = db.users.find(x => x.id === userId);
  if (!u) throw new Error('Пользователь не найден');
  const prevSlug = u.personalRoom ? normalizePersonalRoomSlug(u.personalRoom.slug) : '';
  u.personalRoom = null;
  u.updatedAt = Date.now();
  saveDb(true);
  return { user: publicUser(u), prevSlug };
}

function sanitizeUserSettings(raw, prev = {}) {
  const out = { proxyMode: 'auto', ...prev };
  if (!raw || typeof raw !== 'object') return out;
  if (raw.proxyMode === 'auto' || raw.proxyMode === 'always' || raw.proxyMode === 'off') {
    out.proxyMode = raw.proxyMode;
  }
  if (typeof raw.autoSync === 'boolean') out.autoSync = raw.autoSync;
  if (typeof raw.soundEnabled === 'boolean') out.soundEnabled = raw.soundEnabled;
  if (typeof raw.inAppNotifsEnabled === 'boolean') out.inAppNotifsEnabled = raw.inAppNotifsEnabled;
  return out;
}

function updateUserProfile(userId, payload = {}, currentSid = null) {
  const {
    username,
    displayName,
    avatar,
    avatarUrl,
    color,
    bio,
    settings,
    bannerPreset,
    bannerUrl,
    bannerPosition,
    bannerOverlay,
    avatarFrame,
    nameStyle,
    cardStyle,
    moodStatus,
    statusText,
    location,
    socialLink,
    favoriteTitle,
    favoriteQuote,
    favoriteMovie,
    cinemaTag,
    accentTheme,
    favoriteGenres,
    showcasePrivacy,
    lang
  } = payload || {};
  const u = db.users.find(x => x.id === userId);
  if (!u) throw new Error('Пользователь не найден');
  if (username !== undefined) {
    const cleanUser = String(username || '').trim().toLowerCase();
    if (cleanUser && cleanUser !== u.username) {
      if (!/^[a-z0-9_.-]{3,24}$/.test(cleanUser)) {
        throw new Error('Логин должен быть от 3 до 24 символов (латиница, цифры, _ . -)');
      }
      const conflict = db.users.find(x => x.id !== u.id && String(x.username || '').toLowerCase() === cleanUser);
      if (conflict) {
        throw new Error('Этот логин уже занят');
      }
      u.username = cleanUser;
    }
  }
  if (displayName !== undefined) u.displayName = String(displayName).trim().slice(0, 30) || u.username;
  if (avatar !== undefined) u.avatar = String(avatar).slice(0, 8);
  if (avatarUrl !== undefined) {
    const cleanUrl = String(avatarUrl || '').trim();
    if (!cleanUrl) {
      u.avatarUrl = '';
    } else if (isSafeImageUrl(cleanUrl, 250000)) {
      u.avatarUrl = cleanUrl;
    } else {
      throw new Error('Неподдерживаемый формат аватара (допустимы JPEG/PNG/WebP)');
    }
  }
  if (color !== undefined) u.color = sanitizeHexColor(color, u.color || '#22c55e');
  if (bio !== undefined) u.bio = String(bio).trim().slice(0, 160);
  if (bannerPreset !== undefined) {
    const prevPreset = sanitizeProfileEnum(u.bannerPreset, PROFILE_BANNER_PRESETS, 'obsidian');
    u.bannerPreset = sanitizeProfileEnum(bannerPreset, PROFILE_BANNER_PRESETS, prevPreset);
  }
  if (bannerUrl !== undefined) {
    if (bannerUrl === null || bannerUrl === '') {
      u.bannerUrl = '';
    } else if (typeof bannerUrl !== 'string') {
      throw new Error('Неподдерживаемый формат обложки профиля (допустимы JPEG/PNG/WebP/GIF или HTTPS до 2.5 МБ)');
    } else {
      const cleanBannerUrl = bannerUrl.trim();
      if (!cleanBannerUrl) {
        u.bannerUrl = '';
      } else if (isSafeImageUrl(cleanBannerUrl, MAX_BANNER_URL_LEN)) {
        u.bannerUrl = cleanBannerUrl;
      } else {
        throw new Error('Неподдерживаемый формат обложки профиля (допустимы JPEG/PNG/WebP/GIF или HTTPS до 2.5 МБ)');
      }
    }
  }
  if (bannerPosition !== undefined) {
    const prevPos = sanitizeProfileEnum(u.bannerPosition, PROFILE_BANNER_POSITIONS, 'center');
    u.bannerPosition = sanitizeProfileEnum(bannerPosition, PROFILE_BANNER_POSITIONS, prevPos);
  }
  if (bannerOverlay !== undefined) {
    const prevOv = sanitizeProfileEnum(u.bannerOverlay, PROFILE_BANNER_OVERLAYS, 'medium');
    u.bannerOverlay = sanitizeProfileEnum(bannerOverlay, PROFILE_BANNER_OVERLAYS, prevOv);
  }
  if (avatarFrame !== undefined) {
    const prevFrame = sanitizeProfileEnum(u.avatarFrame, PROFILE_AVATAR_FRAMES, 'none');
    u.avatarFrame = sanitizeProfileEnum(avatarFrame, PROFILE_AVATAR_FRAMES, prevFrame);
  }
  if (nameStyle !== undefined) {
    const prevStyle = sanitizeProfileEnum(u.nameStyle, PROFILE_NAME_STYLES, 'default');
    u.nameStyle = sanitizeProfileEnum(nameStyle, PROFILE_NAME_STYLES, prevStyle);
  }
  if (cardStyle !== undefined) {
    const prevCard = sanitizeProfileEnum(u.cardStyle, PROFILE_CARD_STYLES, 'obsidian');
    u.cardStyle = sanitizeProfileEnum(cardStyle, PROFILE_CARD_STYLES, prevCard);
  }
  if (location !== undefined) {
    u.location = sanitizeStatusText(location, MAX_LOCATION_LEN);
  }
  if (socialLink !== undefined) {
    const rawSocial = String(socialLink ?? '').trim();
    if (!rawSocial) {
      u.socialLink = '';
    } else {
      const safeSocial = sanitizeSocialLink(rawSocial);
      if (!safeSocial) {
        throw new Error('Некорректная ссылка или @ник для соцсети');
      }
      u.socialLink = safeSocial;
    }
  }
  if (favoriteMovie !== undefined) {
    if (favoriteMovie === null || favoriteMovie === '') {
      u.favoriteMovie = null;
    } else {
      u.favoriteMovie = sanitizeFavoriteMovie(favoriteMovie);
      if (u.favoriteMovie && favoriteTitle === undefined) {
        u.favoriteTitle = u.favoriteMovie.title;
      }
    }
  }
  if (favoriteTitle !== undefined) {
    u.favoriteTitle = sanitizeStatusText(favoriteTitle, MAX_FAVORITE_TITLE_LEN);
    if (!u.favoriteTitle && favoriteMovie === undefined) {
      u.favoriteMovie = null;
    }
  }
  if (favoriteQuote !== undefined) {
    u.favoriteQuote = sanitizeStatusText(favoriteQuote, MAX_FAVORITE_QUOTE_LEN);
  }
  if (cinemaTag !== undefined) {
    u.cinemaTag = sanitizeStatusText(cinemaTag, MAX_CINEMA_TAG_LEN);
  }
  if (moodStatus !== undefined) {
    if (moodStatus === null) {
      u.moodStatus = '';
    } else {
      const prevMood = sanitizeProfileEnum(u.moodStatus, PROFILE_MOOD_STATUSES, '');
      u.moodStatus = sanitizeProfileEnum(moodStatus, PROFILE_MOOD_STATUSES, prevMood);
    }
  }
  if (statusText !== undefined) {
    u.statusText = sanitizeStatusText(statusText);
  }
  if (accentTheme !== undefined) {
    const prevTheme = sanitizeProfileEnum(u.accentTheme, PROFILE_ACCENT_THEMES, 'emerald');
    u.accentTheme = sanitizeProfileEnum(accentTheme, PROFILE_ACCENT_THEMES, prevTheme);
  }
  if (favoriteGenres !== undefined) {
    const prevGenres = sanitizeFavoriteGenres(u.favoriteGenres);
    u.favoriteGenres = sanitizeFavoriteGenres(favoriteGenres, prevGenres);
  }
  if (showcasePrivacy !== undefined) {
    const prevPrivacy = sanitizeProfileEnum(u.showcasePrivacy, PROFILE_SHOWCASE_PRIVACY, 'everyone');
    u.showcasePrivacy = sanitizeProfileEnum(showcasePrivacy, PROFILE_SHOWCASE_PRIVACY, prevPrivacy);
  }
  if (lang !== undefined) {
    const nextLang = normalizeUserLang(lang, '');
    if (nextLang) u.lang = nextLang;
  }
  if (settings && typeof settings === 'object') {
    u.settings = sanitizeUserSettings(settings, u.settings || {});
  }
  u.updatedAt = Date.now();
  saveDb(true);
  return { user: publicUser(u), token: signToken(u, currentSid) };
}

function changeUserPassword(userId, currentPassword, newPassword) {
  const u = db.users.find(x => x.id === userId);
  if (!u || !u.passwordHash) throw new Error('Пользователь не найден');
  if (!verifyPassword(String(currentPassword || ''), u.passwordHash)) {
    throw new Error('Текущий пароль указан неверно');
  }
  const cleanNew = String(newPassword || '');
  if (cleanNew.length < 4) {
    throw new Error('Новый пароль должен быть не менее 4 символов');
  }
  if (cleanNew.length > 128) {
    throw new Error('Пароль слишком длинный');
  }
  u.passwordHash = hashPassword(cleanNew);
  u.updatedAt = Date.now();
  saveDb(true);
  return { ok: true };
}

function incrementUserStat(userId, field, amount = 1) {
  const u = db.users.find(x => x.id === userId);
  if (!u) return;
  if (!u.stats) u.stats = { ...DEFAULT_STATS };
  u.stats[field] = Math.max(0, (u.stats[field] || 0) + amount);
  saveDb(false);
}

function searchUsers(query, excludeUserId) {
  const q = normYo(query);
  if (!q) return [];
  return db.users
    .filter(u => u.id !== excludeUserId && (normYo(u.username).includes(q) || normYo(u.displayName || '').includes(q)))
    .slice(0, 15)
    .map(publicUser);
}

function areFriends(userA, userB) {
  if (!userA || !userB) return false;
  return db.friendships.some(
    f => f.status === 'accepted' &&
      ((f.fromId === userA && f.toId === userB) || (f.fromId === userB && f.toId === userA))
  );
}

function sendFriendRequest(fromId, toUsernameOrId) {
  const targetQuery = String(toUsernameOrId || '').trim().toLowerCase();
  const target = db.users.find(u => u.id === toUsernameOrId || u.username === targetQuery);
  if (!target) throw new Error('Пользователь не найден');
  if (target.id === fromId) throw new Error('Нельзя добавить себя в друзья');

  const existing = db.friendships.find(
    f => (f.fromId === fromId && f.toId === target.id) || (f.fromId === target.id && f.toId === fromId)
  );
  if (existing) {
    if (existing.status === 'accepted') throw new Error('Уже у вас в друзьях');
    if (existing.toId === fromId) {
      existing.status = 'accepted';
      saveDb();
      return { status: 'accepted', friend: publicUser(target) };
    }
    throw new Error('Заявка уже отправлена');
  }

  const rel = {
    id: 'fr_' + crypto.randomBytes(5).toString('hex'),
    fromId,
    toId: target.id,
    status: 'pending',
    createdAt: Date.now()
  };
  db.friendships.push(rel);
  saveDb();
  return { status: 'pending', friend: publicUser(target), request: rel };
}

function respondFriendRequest(userId, requestId, accept) {
  const idx = db.friendships.findIndex(f => f.id === requestId && f.toId === userId);
  if (idx === -1) throw new Error('Заявка не найдена');
  if (accept) {
    db.friendships[idx].status = 'accepted';
    saveDb();
    return db.friendships[idx];
  } else {
    const removed = db.friendships.splice(idx, 1)[0];
    saveDb();
    return removed;
  }
}

function removeFriend(userId, friendId) {
  db.friendships = db.friendships.filter(
    f => !((f.fromId === userId && f.toId === friendId) || (f.fromId === friendId && f.toId === userId))
  );
  saveDb();
}

function getDmPairKey(userA, userB) {
  return [String(userA), String(userB)].sort().join(':');
}

function formatDmPreview(m) {
  if (!m) return '';
  if (m.viewOnce) return m.viewed ? 'Фото просмотрено' : 'Одноразовое фото';
  if (m.imageUrl || m.hasImage) return m.text ? `${m.text}` : 'Фотография';
  return m.text || '';
}

function getFriendsData(userId) {
  const friends = [];
  const incoming = [];
  const outgoing = [];
  if (!db.dms) db.dms = {};

  for (const f of db.friendships) {
    if (f.status === 'accepted') {
      const friendId = f.fromId === userId ? f.toId : (f.toId === userId ? f.fromId : null);
      if (friendId) {
        const u = getUserById(friendId);
        if (u) {
          const pairKey = getDmPairKey(userId, friendId);
          const msgs = db.dms[pairKey] || [];
          const unreadCount = msgs.filter(m => m.toId === userId && !m.read).length;
          const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
          const recentIncoming = msgs
            .filter(m => m.fromId === friendId && m.id)
            .slice(-6)
            .map(m => ({
              id: m.id,
              text: formatDmPreview(m),
              fromId: m.fromId,
              createdAt: m.createdAt
            }));

          friends.push({
            ...u,
            unreadCount,
            recentIncoming,
            lastMessage: lastMsg ? {
              id: lastMsg.id,
              text: formatDmPreview(lastMsg),
              fromId: lastMsg.fromId,
              createdAt: lastMsg.createdAt
            } : null
          });
        }
      }
    } else if (f.status === 'pending') {
      if (f.toId === userId) {
        const u = getUserById(f.fromId);
        if (u) incoming.push({ id: f.id, user: u, createdAt: f.createdAt });
      } else if (f.fromId === userId) {
        const u = getUserById(f.toId);
        if (u) outgoing.push({ id: f.id, user: u, createdAt: f.createdAt });
      }
    }
  }
  return { friends, incoming, outgoing };
}

function getDirectMessages(userId, friendId) {
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  let changed = false;
  for (const m of msgs) {
    if (m.toId === userId && !m.read) {
      m.read = true;
      changed = true;
    }
  }
  if (changed) {
    try { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8'); } catch {}
  }
  return msgs.map(m => ({
    ...m,
    // For view-once photos, do not expose raw imageUrl in history list until explicitly opened!
    imageUrl: m.viewOnce ? '' : (m.imageUrl || ''),
    hasImage: !!(m.imageUrl || m.hasImage),
    sender: getUserById(m.fromId)
  }));
}

function markDirectMessagesRead(userId, friendId) {
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  let changed = false;
  for (const m of msgs) {
    if (m.toId === userId && !m.read) {
      m.read = true;
      changed = true;
    }
  }
  if (changed) saveDb(false);
}

function sendDirectMessage(fromId, toId, payload) {
  const opts = typeof payload === 'string' ? { text: payload } : (payload || {});
  const cleanText = String(opts.text || '').trim().slice(0, 600);
  const cleanImage = String(opts.imageUrl || '').trim();
  if (!cleanText && !cleanImage) throw new Error('Пустое сообщение');
  if (cleanImage && !isSafeImageUrl(cleanImage, 900000)) {
    throw new Error('Недопустимый формат или размер изображения');
  }

  const sender = getUserById(fromId);
  const recipient = getUserById(toId);
  if (!sender || !recipient) throw new Error('Пользователь не найден');
  if (!areFriends(fromId, toId)) {
    throw new Error('Отправлять личные сообщения можно только друзьям');
  }

  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(fromId, toId);
  if (!db.dms[pairKey]) db.dms[pairKey] = [];

  let replyTo = null;
  if (opts.replyTo && opts.replyTo.id) {
    replyTo = {
      id: String(opts.replyTo.id),
      authorName: String(opts.replyTo.authorName || '').slice(0, 40),
      text: String(opts.replyTo.text || '').slice(0, 140),
      hasImage: !!opts.replyTo.hasImage
    };
  }

  const isViewOnce = !!(cleanImage && opts.viewOnce);
  const msg = {
    id: 'dm_' + crypto.randomBytes(6).toString('hex'),
    fromId,
    toId,
    text: cleanText,
    imageUrl: cleanImage,
    hasImage: !!cleanImage,
    viewOnce: isViewOnce,
    viewed: false,
    replyTo,
    reactions: {},
    createdAt: Date.now(),
    read: false
  };
  db.dms[pairKey].push(msg);
  if (db.dms[pairKey].length > 150) {
    db.dms[pairKey] = db.dms[pairKey].slice(-150);
  }
  incrementUserStat(fromId, 'messagesSent', 1);
  saveDb(true);

  return {
    ...msg,
    imageUrl: isViewOnce ? '' : msg.imageUrl,
    sender,
    recipient
  };
}

function toggleDmReaction(userId, friendId, messageId, emoji) {
  if (!areFriends(userId, friendId)) throw new Error('Доступно только для друзей');
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  const msg = msgs.find(m => m.id === messageId);
  if (!msg) throw new Error('Сообщение не найдено');

  const cleanEmoji = String(emoji || '❤️').slice(0, 8);
  if (!msg.reactions || typeof msg.reactions !== 'object') msg.reactions = {};
  if (!Array.isArray(msg.reactions[cleanEmoji])) msg.reactions[cleanEmoji] = [];

  const idx = msg.reactions[cleanEmoji].indexOf(userId);
  if (idx >= 0) {
    msg.reactions[cleanEmoji].splice(idx, 1);
    if (msg.reactions[cleanEmoji].length === 0) delete msg.reactions[cleanEmoji];
  } else {
    msg.reactions[cleanEmoji].push(userId);
  }
  msg.updatedAt = Date.now();
  saveDb(true);
  const sender = getUserById(msg.fromId);
  return {
    ...msg,
    id: msg.id,
    messageId: msg.id,
    imageUrl: msg.viewOnce ? '' : (msg.imageUrl || ''),
    sender
  };
}

function consumeDmViewOnce(userId, friendId, messageId) {
  if (!areFriends(userId, friendId)) throw new Error('Доступно только для друзей');
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  const msg = msgs.find(m => m.id === messageId);
  if (!msg) throw new Error('Сообщение не найдено');
  if (!msg.viewOnce) throw new Error('Это обычное фото');
  if (msg.viewed || !msg.imageUrl) {
    throw new Error('Одноразовое фото уже было просмотрено и удалено');
  }
  const dataUrl = msg.imageUrl;
  msg.viewed = true;
  msg.viewedAt = Date.now();
  msg.updatedAt = Date.now();
  msg.imageUrl = ''; // Permanently wipe photo after 1 view
  saveDb(true);
  const sender = getUserById(msg.fromId);
  const updatedMsg = {
    ...msg,
    id: msg.id,
    imageUrl: '',
    viewed: true,
    sender
  };
  return {
    messageId: msg.id,
    fromId: msg.fromId,
    toId: msg.toId,
    imageUrl: dataUrl,
    viewed: true,
    message: updatedMsg
  };
}

function editDirectMessage(userId, friendId, messageId, newText) {
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  const msg = msgs.find(m => m.id === messageId);
  if (!msg) throw new Error('Сообщение не найдено');
  if (msg.fromId !== userId) throw new Error('Можно редактировать только свои сообщения');
  const clean = String(newText || '').trim().slice(0, 1000);
  if (!clean && !msg.hasImage && !msg.imageUrl) throw new Error('Текст сообщения не может быть пустым');
  msg.text = clean;
  msg.editedAt = Date.now();
  msg.updatedAt = Date.now();
  saveDb(true);
  const sender = getUserById(msg.fromId);
  return {
    ...msg,
    imageUrl: msg.viewOnce ? '' : (msg.imageUrl || ''),
    sender
  };
}

function deleteDirectMessage(userId, friendId, messageId) {
  if (!db.dms) db.dms = {};
  const pairKey = getDmPairKey(userId, friendId);
  const msgs = db.dms[pairKey] || [];
  const idx = msgs.findIndex(m => m.id === messageId);
  if (idx === -1) throw new Error('Сообщение не найдено');
  if (msgs[idx].fromId !== userId) throw new Error('Можно удалять только свои сообщения');
  const removed = msgs.splice(idx, 1)[0];
  if (!db.deletedMessages) db.deletedMessages = {};
  db.deletedMessages[removed.id] = Date.now();
  saveDb(true);
  return { id: removed.id, fromId: removed.fromId, toId: removed.toId, deleted: true };
}

const userLastSeen = new Map();
function touchUserOnline(userId) {
  if (!userId) return;
  userLastSeen.set(userId, Date.now());
  const u = db.users.find(x => x.id === userId);
  if (u) u.lastSeenAt = Date.now();
}

function isUserRecentlyActive(userId, windowMs = 40000) {
  const mem = userLastSeen.get(userId) || 0;
  const u = db.users.find(x => x.id === userId);
  const ts = Math.max(mem, u?.lastSeenAt || 0);
  return ts > 0 && (Date.now() - ts) < windowMs;
}

function movieCompositeKey(movieOrId, typeHint) {
  if (movieOrId && typeof movieOrId === 'object') {
    const t = movieOrId.type === 'tv' || movieOrId.serial === 1 ? 'tv' : 'movie';
    return `${t}:${String(movieOrId.id)}`;
  }
  const s = String(movieOrId || '');
  if (s.includes(':')) return s;
  return typeHint ? `${typeHint === 'tv' ? 'tv' : 'movie'}:${s}` : s;
}

function sanitizeMovieSummary(movie) {
  if (!movie || typeof movie !== 'object' || !movie.id) return null;
  const type = movie.type === 'tv' || movie.serial === 1 ? 'tv' : 'movie';
  return {
    id: movie.id,
    tmdb_id: movie.tmdb_id || movie.id,
    imdb_id: String(movie.imdb_id || '').slice(0, 32),
    kinopoisk_id: String(movie.kinopoisk_id || '').slice(0, 32),
    type,
    serial: type === 'tv' ? 1 : 0,
    title: String(movie.title || movie.name || 'Без названия').slice(0, 140),
    original_title: String(movie.original_title || movie.original_name || '').slice(0, 140),
    overview: String(movie.overview || '').slice(0, 1000),
    year: String(movie.year || '').slice(0, 10),
    vote_average: Number(movie.vote_average) || 0,
    genres: Array.isArray(movie.genres) ? movie.genres.filter(Boolean).slice(0, 5).map(g => String(g).slice(0, 40)) : [],
    poster: String(movie.poster || '').slice(0, 400),
    backdrop: String(movie.backdrop || '').slice(0, 400)
  };
}

function toggleBookmark(userId, movie) {
  const cleanMovie = sanitizeMovieSummary(movie);
  if (!cleanMovie) throw new Error('Некорректный фильм');
  if (!db.bookmarks[userId]) db.bookmarks[userId] = [];
  const list = db.bookmarks[userId];
  const targetKey = movieCompositeKey(cleanMovie);
  const idx = list.findIndex(m => movieCompositeKey(m) === targetKey);
  let added = false;
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.unshift({ ...cleanMovie, bookmarkedAt: Date.now() });
    added = true;
  }
  saveDb();
  return { added, bookmarks: list };
}

function getBookmarks(userId) {
  return db.bookmarks[userId] || [];
}

function addWatchHistory(userId, entry) {
  if (!userId || !entry || !entry.movie) return;
  const cleanMovie = sanitizeMovieSummary(entry.movie);
  if (!cleanMovie) return;
  if (!db.history[userId]) db.history[userId] = [];
  const list = db.history[userId];
  const compKey = movieCompositeKey(cleanMovie);
  const legacyId = String(cleanMovie.id);
  const idx = list.findIndex(x => x.movie && movieCompositeKey(x.movie) === compKey);
  const isNewEntry = idx === -1;
  const record = {
    movie: cleanMovie,
    balancer: String(entry.balancer || '').slice(0, 60),
    balancerKey: String(entry.balancerKey || '').slice(0, 60),
    season: Number(entry.season) || 0,
    episode: Number(entry.episode) || 0,
    voiceName: String(entry.voiceName || '').slice(0, 80),
    quality: String(entry.quality || '').slice(0, 24),
    currentTime: typeof entry.currentTime === 'number' ? Math.max(0, entry.currentTime) : 0,
    duration: typeof entry.duration === 'number' ? Math.max(0, entry.duration) : 0,
    updatedAt: Date.now()
  };
  if (idx >= 0) list.splice(idx, 1);
  list.unshift(record);
  if (list.length > 50) list.length = 50;

  if (!db.progress[userId]) db.progress[userId] = {};
  const prevProg = db.progress[userId][compKey] || db.progress[userId][legacyId] || {};
  if (isNewEntry) {
    incrementUserStat(userId, cleanMovie.type === 'tv' || record.season ? 'episodesWatched' : 'moviesWatched', 1);
  } else if (record.episode && prevProg.episode !== record.episode) {
    incrementUserStat(userId, 'episodesWatched', 1);
  }

  // Save per-movie playback progress under composite key (movie:id / tv:id)
  db.progress[userId][compKey] = {
    ...prevProg,
    balancerKey: record.balancerKey || prevProg.balancerKey || '',
    balancerName: record.balancer || prevProg.balancerName || '',
    season: record.season || prevProg.season || 0,
    episode: record.episode || prevProg.episode || 0,
    voiceName: record.voiceName || prevProg.voiceName || '',
    quality: record.quality || prevProg.quality || '',
    currentTime: typeof entry.currentTime === 'number' ? Math.max(0, entry.currentTime) : (prevProg.currentTime || 0),
    duration: typeof entry.duration === 'number' ? Math.max(0, entry.duration) : (prevProg.duration || 0),
    updatedAt: Date.now()
  };

  saveDb();
  return list;
}

function updatePlaybackProgress(userId, { movieId, movieType, movie, balancerKey, balancerName, season, episode, voiceName, quality, currentTime, duration, watchedDeltaSec }) {
  if (!userId || !movieId) return null;
  if (typeof watchedDeltaSec === 'number' && watchedDeltaSec > 0 && watchedDeltaSec <= 120) {
    const u = db.users.find(x => x.id === userId);
    if (u) {
      if (!u.stats) u.stats = { ...DEFAULT_STATS };
      u.stats.watchSeconds = (Number(u.stats.watchSeconds) || 0) + Math.round(watchedDeltaSec);
    }
  }
  if (!db.progress[userId]) db.progress[userId] = {};
  const key = movieCompositeKey(movieId, movieType);
  const legacyKey = String(movieId).includes(':') ? String(movieId).split(':')[1] : String(movieId);
  const prev = db.progress[userId][key] || db.progress[userId][legacyKey] || {};
  const cleanMovie = movie ? sanitizeMovieSummary(movie) : (prev.movie || null);
  const updated = {
    movie: cleanMovie,
    balancerKey: balancerKey !== undefined ? String(balancerKey).slice(0, 60) : (prev.balancerKey || ''),
    balancerName: balancerName !== undefined ? String(balancerName).slice(0, 60) : (prev.balancerName || ''),
    season: season !== undefined ? (Number(season) || 0) : (prev.season || 0),
    episode: episode !== undefined ? (Number(episode) || 0) : (prev.episode || 0),
    voiceName: voiceName !== undefined ? String(voiceName).slice(0, 80) : (prev.voiceName || ''),
    quality: quality !== undefined ? String(quality).slice(0, 24) : (prev.quality || ''),
    currentTime: typeof currentTime === 'number' && !isNaN(currentTime) ? Math.max(0, currentTime) : (prev.currentTime || 0),
    duration: typeof duration === 'number' && !isNaN(duration) ? Math.max(0, duration) : (prev.duration || 0),
    updatedAt: Date.now()
  };
  db.progress[userId][key] = updated;

  // Keep watch history record synced with latest exact timestamp & episode for cross-device resume
  if (Array.isArray(db.history[userId])) {
    const hItem = db.history[userId].find(h => h?.movie && movieCompositeKey(h.movie) === key);
    if (hItem) {
      hItem.currentTime = updated.currentTime;
      if (updated.duration > 0) hItem.duration = updated.duration;
      if (updated.season > 0) hItem.season = updated.season;
      if (updated.episode > 0) hItem.episode = updated.episode;
      if (updated.voiceName) hItem.voiceName = updated.voiceName;
      hItem.updatedAt = updated.updatedAt;
    }
  }

  saveDb('lazy');
  return updated;
}

function getWatchHistory(userId) {
  return db.history[userId] || [];
}

function getUserProgress(userId) {
  return db.progress[userId] || {};
}

function setMovieRating(userId, { movie, score }) {
  if (!userId || !movie || !movie.id) throw new Error('Некорректный фильм');
  const numScore = Math.round(Number(score));
  if (!db.ratings) db.ratings = {};
  if (!db.ratings[userId]) db.ratings[userId] = {};
  const key = movieCompositeKey(movie);
  if (!numScore || numScore < 1 || numScore > 10) {
    delete db.ratings[userId][key];
  } else {
    db.ratings[userId][key] = {
      score: numScore,
      movie: sanitizeMovieSummary(movie),
      updatedAt: Date.now()
    };
  }
  saveDb(false);
  return db.ratings[userId];
}

function getUserRatings(userId) {
  return (db.ratings && db.ratings[userId]) ? db.ratings[userId] : {};
}

function unlockUserEasterEgg(userId) {
  const u = db.users.find(x => x.id === userId);
  if (!u) return false;
  if (!u.easterUnlocked) {
    u.easterUnlocked = true;
    u.updatedAt = Date.now();
    saveDb(false);
  }
  return true;
}

function getCinemaProfile(userId) {
  const u = db.users.find(x => x.id === userId);
  const stats = { ...DEFAULT_STATS, ...(u?.stats || {}) };
  const history = getWatchHistory(userId);
  const bookmarks = getBookmarks(userId);
  const progress = getUserProgress(userId);
  const ratingsMap = getUserRatings(userId);
  const ratings = Object.values(ratingsMap).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  // Aggregate favorite genres across watched history, ratings, and bookmarks
  const genreCounts = {};
  const addGenres = (m, weight = 1) => {
    for (const g of (Array.isArray(m?.genres) ? m.genres : [])) {
      const clean = String(g || '').trim();
      if (!clean) continue;
      genreCounts[clean] = (genreCounts[clean] || 0) + weight;
    }
  };
  for (const h of history) addGenres(h.movie, 2);
  for (const r of ratings) addGenres(r.movie, r.score >= 8 ? 3 : 1);
  for (const b of bookmarks) addGenres(b, 1);

  const topGenres = Object.entries(genreCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count]) => ({ name, count }));

  const totalItems = (stats.moviesWatched || 0) + (stats.episodesWatched || 0);
  const watchHours = Math.floor((stats.watchSeconds || 0) / 3600);
  let rank = 'Зритель';
  if (totalItems >= 50 || watchHours >= 80) rank = 'Легенда IMAX';
  else if (totalItems >= 25 || watchHours >= 35) rank = 'Режиссёр';
  else if (totalItems >= 10 || watchHours >= 12) rank = 'Киноман';
  else if (totalItems >= 3 || watchHours >= 2) rank = 'Любитель кино';

  const avgRating = ratings.length > 0
    ? Number((ratings.reduce((sum, r) => sum + (Number(r.score) || 0), 0) / ratings.length).toFixed(1))
    : 0;

  return {
    stats,
    rank,
    avgRating,
    ratingsCount: ratings.length,
    bookmarksCount: bookmarks.length,
    easterUnlocked: !!u?.easterUnlocked,
    favoriteGenres: sanitizeFavoriteGenres(u?.favoriteGenres),
    topGenres,
    recentRatings: ratings.slice(0, 12),
    inProgressCount: Object.values(progress).filter(p => (p?.currentTime || 0) >= 15).length
  };
}

function getAllBookmarkedTvShows() {
  const tvMap = new Map();
  for (const [uid, list] of Object.entries(db.bookmarks || {})) {
    for (const m of (Array.isArray(list) ? list : [])) {
      if (!m || !m.id || (m.type !== 'tv' && m.serial !== 1)) continue;
      const key = movieCompositeKey(m);
      if (!tvMap.has(key)) {
        tvMap.set(key, { key, movie: m, userIds: new Set() });
      }
      tvMap.get(key).userIds.add(uid);
    }
  }
  return Array.from(tvMap.values()).map(v => ({
    key: v.key,
    movie: v.movie,
    userIds: Array.from(v.userIds)
  }));
}

function getUsersWhoBookmarked(compKey) {
  const users = [];
  for (const [uid, list] of Object.entries(db.bookmarks || {})) {
    if ((Array.isArray(list) ? list : []).some(m => m && movieCompositeKey(m) === compKey)) {
      users.push(uid);
    }
  }
  return users;
}

function getEpisodeTracker(compKey) {
  return (db.episodeTrackers && db.episodeTrackers[compKey]) || null;
}

function updateEpisodeTracker(compKey, data) {
  if (!db.episodeTrackers) db.episodeTrackers = {};
  db.episodeTrackers[compKey] = { ...data, checkedAt: Date.now() };
  saveDb('lazy');
}

// ================= ADMIN MANAGEMENT FUNCTIONS =================

function adminListUsers() {
  return db.users.map(u => ({
    ...publicUser(u),
    isAdmin: !!u.isAdmin,
    hasPassword: !!u.passwordHash
  }));
}

function adminResetPassword(userId, newPassword) {
  const u = db.users.find(x => x.id === userId || x.username === String(userId).toLowerCase());
  if (!u) throw new Error('Пользователь не найден');
  if (!newPassword || String(newPassword).length < 4) {
    throw new Error('Новый пароль должен быть не менее 4 символов');
  }
  u.passwordHash = hashPassword(String(newPassword));
  u.updatedAt = Date.now();
  saveDb(true);
  return publicUser(u);
}

function adminUpdateUser(userId, { username, displayName, bio, avatar, color, isAdmin, plan, premiumUntil }) {
  const u = db.users.find(x => x.id === userId);
  if (!u) throw new Error('Пользователь не найден');
  if (username !== undefined) {
    const clean = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,24}$/.test(clean)) {
      throw new Error('Логин должен быть от 3 до 24 символов (латиница, цифры, _ . -)');
    }
    const conflict = db.users.find(x => x.username === clean && x.id !== u.id);
    if (conflict) throw new Error('Этот логин уже занят другим пользователем');
    u.username = clean;
  }
  if (displayName !== undefined) u.displayName = String(displayName).trim().slice(0, 30) || u.username;
  if (bio !== undefined) u.bio = String(bio).trim().slice(0, 160);
  if (avatar !== undefined) u.avatar = String(avatar).slice(0, 8);
  if (color !== undefined) u.color = sanitizeHexColor(color, u.color || '#22c55e');
  if (isAdmin !== undefined) u.isAdmin = !!isAdmin;
  if (plan !== undefined) u.plan = plan === 'premium' ? 'premium' : 'free';
  if (premiumUntil !== undefined) u.premiumUntil = premiumUntil ? Number(premiumUntil) : null;
  u.updatedAt = Date.now();
  saveDb(true);
  return { ...publicUser(u), isAdmin: !!u.isAdmin };
}

function adminDeleteUser(userId) {
  const idx = db.users.findIndex(x => x.id === userId);
  if (idx === -1) throw new Error('Пользователь не найден');
  const removed = db.users.splice(idx, 1)[0];
  if (!db.deletedUsers) db.deletedUsers = {};
  db.deletedUsers[userId] = Date.now();
  db.friendships = db.friendships.filter(f => f.fromId !== userId && f.toId !== userId);
  delete db.bookmarks[userId];
  delete db.history[userId];
  delete db.progress[userId];
  saveDb(true);
  return removed;
}

function adminImpersonateUser(userId) {
  const u = db.users.find(x => x.id === userId || x.username === String(userId).toLowerCase());
  if (!u) throw new Error('Пользователь не найден');
  return { user: publicUser(u), token: signToken(u) };
}

function saveRoomsSnapshot(roomsObj, immediate = false) {
  db.savedRooms = roomsObj || {};
  saveDb(immediate ? false : 'lazy');
}

function getSavedRoomsSnapshot() {
  return db.savedRooms || {};
}

function deleteSavedRoom(code) {
  if (!code) return;
  const c = String(code).replace(/^#/, '').trim().toUpperCase();
  if (db.savedRooms && db.savedRooms[c]) {
    delete db.savedRooms[c];
    saveDb(true);
  }
}

function pushUserNotification(toUserId, notif) {
  if (!toUserId || !notif) return;
  if (!db.notifications) db.notifications = {};
  if (!Array.isArray(db.notifications[toUserId])) db.notifications[toUserId] = [];
  const cleanNotif = { ...notif };
  if (cleanNotif.from && typeof cleanNotif.from === 'object') {
    cleanNotif.from = {
      id: cleanNotif.from.id,
      username: cleanNotif.from.username,
      displayName: cleanNotif.from.displayName,
      avatar: cleanNotif.from.avatar,
      color: cleanNotif.from.color
    };
  }
  db.notifications[toUserId].push({
    id: 'ntf_' + crypto.randomBytes(4).toString('hex'),
    createdAt: Date.now(),
    ...cleanNotif
  });
  if (db.notifications[toUserId].length > 20) {
    db.notifications[toUserId] = db.notifications[toUserId].slice(-20);
  }
  saveDb(true);
}

function popUserNotifications(userId) {
  if (!userId || !db.notifications || !Array.isArray(db.notifications[userId]) || db.notifications[userId].length === 0) {
    return [];
  }
  const now = Date.now();
  // Keep notifications from the last 90 seconds so concurrent/retried GET /api/friends polls never drop an event,
  // and do NOT trigger pushToCloudDb() on read-only polling!
  const recent = db.notifications[userId].filter(n => n && (now - (n.createdAt || 0) < 90000));
  db.notifications[userId] = recent;
  return recent;
}

function addInboxNotification(toUserId, notif) {
  if (!toUserId || !notif) return null;
  if (!db.inbox || typeof db.inbox !== 'object') db.inbox = {};
  if (!Array.isArray(db.inbox[toUserId])) db.inbox[toUserId] = [];

  const clean = { ...notif };
  delete clean.imageUrl;
  if (clean.from && typeof clean.from === 'object') {
    clean.from = {
      id: clean.from.id,
      username: clean.from.username || '',
      displayName: clean.from.displayName || clean.from.username || 'Пользователь',
      avatar: clean.from.avatar || '◆',
      avatarUrl: clean.from.avatarUrl || '',
      avatarFrame: sanitizeProfileEnum(clean.from.avatarFrame, PROFILE_AVATAR_FRAMES, 'none'),
      color: clean.from.color || '#22c55e'
    };
  }
  if (clean.movie && typeof clean.movie === 'object') {
    clean.movie = {
      id: clean.movie.id,
      type: clean.movie.type || (clean.movie.serial === 1 ? 'tv' : 'movie'),
      title: clean.movie.title || clean.movie.name || '',
      poster: clean.movie.poster || '',
      year: clean.movie.year || '',
      rating: clean.movie.rating || ''
    };
  }

  const entry = {
    id: clean.id || ('inb_' + crypto.randomBytes(5).toString('hex')),
    type: String(clean.type || 'system'),
    title: String(clean.title || 'Уведомление').slice(0, 140),
    body: String(clean.body || '').slice(0, 280),
    read: !!clean.read,
    createdAt: Number(clean.createdAt || Date.now()),
    ...(clean.from ? { from: clean.from } : {}),
    ...(clean.fromId ? { fromId: clean.fromId } : {}),
    ...(clean.requestId ? { requestId: clean.requestId } : {}),
    ...(clean.msgId ? { msgId: clean.msgId } : {}),
    ...(clean.roomCode ? { roomCode: clean.roomCode } : {}),
    ...(clean.roomName ? { roomName: clean.roomName } : {}),
    ...(clean.mediaTitle ? { mediaTitle: clean.mediaTitle } : {}),
    ...(clean.poster ? { poster: clean.poster } : {}),
    ...(clean.movie ? { movie: clean.movie } : {}),
    ...(clean.season ? { season: clean.season } : {}),
    ...(clean.episode ? { episode: clean.episode } : {}),
    ...(clean.invitePayload ? { invitePayload: clean.invitePayload } : {})
  };

  // Deduplicate by id (or same dm_message msgId / same pending friend_request requestId)
  const list = db.inbox[toUserId].filter(item => {
    if (!item) return false;
    if (item.id === entry.id) return false;
    if (entry.msgId && item.msgId === entry.msgId) return false;
    if (entry.requestId && item.type === 'friend_request' && item.requestId === entry.requestId) return false;
    return true;
  });
  list.unshift(entry);
  db.inbox[toUserId] = list.slice(0, 60);
  saveDb(true);
  return entry;
}

function getInboxNotifications(userId) {
  if (!userId || !db.inbox || !Array.isArray(db.inbox[userId])) {
    return { notifications: [], unreadCount: 0 };
  }
  const list = db.inbox[userId]
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const unreadCount = list.reduce((sum, n) => sum + (n.read ? 0 : 1), 0);
  return { notifications: list, unreadCount };
}

function markInboxNotificationsRead(userId, ids = null) {
  if (!userId || !db.inbox || !Array.isArray(db.inbox[userId])) {
    return { unreadCount: 0 };
  }
  const idSet = Array.isArray(ids)
    ? new Set(ids.map(String))
    : (typeof ids === 'string' && ids ? new Set([ids]) : null);
  let changed = false;
  for (const n of db.inbox[userId]) {
    if (!n || n.read) continue;
    if (!idSet || idSet.has(String(n.id))) {
      n.read = true;
      changed = true;
    }
  }
  if (changed) saveDb(false);
  const unreadCount = db.inbox[userId].reduce((sum, n) => sum + (n && !n.read ? 1 : 0), 0);
  return { unreadCount };
}

function deleteInboxNotification(userId, notifId) {
  if (!userId || !notifId || !db.inbox || !Array.isArray(db.inbox[userId])) {
    return { unreadCount: 0 };
  }
  const target = String(notifId);
  const before = db.inbox[userId].length;
  db.inbox[userId] = db.inbox[userId].filter(n => n && String(n.id) !== target);
  if (db.inbox[userId].length !== before) {
    if (!db.deletedMessages) db.deletedMessages = {};
    db.deletedMessages[target] = Date.now();
    saveDb(false);
  }
  const unreadCount = db.inbox[userId].reduce((sum, n) => sum + (n && !n.read ? 1 : 0), 0);
  return { unreadCount };
}

function clearInboxNotifications(userId) {
  if (!userId || !db.inbox || !Array.isArray(db.inbox[userId])) {
    return { unreadCount: 0 };
  }
  if (db.inbox[userId].length > 0) {
    if (!db.deletedMessages) db.deletedMessages = {};
    const now = Date.now();
    for (const n of db.inbox[userId]) {
      if (n && n.id) db.deletedMessages[String(n.id)] = now;
    }
    db.inbox[userId] = [];
    saveDb(false);
  }
  return { unreadCount: 0 };
}

function saveUserPushSubscription(userId, sub) {
  if (!userId || !sub || !sub.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) return false;
  const u = db.users.find(x => x.id === userId);
  if (!u) return false;
  if (!Array.isArray(u.pushSubscriptions)) u.pushSubscriptions = [];
  const existingIdx = u.pushSubscriptions.findIndex(s => s && s.endpoint === sub.endpoint);
  const cleanSub = {
    endpoint: String(sub.endpoint),
    keys: {
      p256dh: String(sub.keys.p256dh),
      auth: String(sub.keys.auth)
    },
    updatedAt: Date.now()
  };
  if (existingIdx >= 0) {
    u.pushSubscriptions[existingIdx] = cleanSub;
    u.updatedAt = Date.now();
    saveDb(true);
    return true;
  }
  u.pushSubscriptions.push(cleanSub);
  if (u.pushSubscriptions.length > 6) {
    u.pushSubscriptions = u.pushSubscriptions.slice(-6);
  }
  u.updatedAt = Date.now();
  saveDb(true);
  return true;
}

function removeUserPushSubscription(userId, endpoint) {
  const u = db.users.find(x => x.id === userId);
  if (!u || !Array.isArray(u.pushSubscriptions)) return;
  const before = u.pushSubscriptions.length;
  u.pushSubscriptions = u.pushSubscriptions.filter(s => s && s.endpoint !== endpoint);
  if (u.pushSubscriptions.length !== before) {
    u.updatedAt = Date.now();
    saveDb(false);
  }
}

function getUserPushSubscriptions(userId) {
  const u = db.users.find(x => x.id === userId);
  return Array.isArray(u?.pushSubscriptions) ? u.pushSubscriptions : [];
}

module.exports = {
  initCloudDb,
  ensureCloudLoaded,
  flushCloudDb,
  saveRoomsSnapshot,
  getSavedRoomsSnapshot,
  deleteSavedRoom,
  pushUserNotification,
  popUserNotifications,
  addInboxNotification,
  getInboxNotifications,
  markInboxNotificationsRead,
  deleteInboxNotification,
  clearInboxNotifications,
  saveUserPushSubscription,
  removeUserPushSubscription,
  getUserPushSubscriptions,
  registerUser,
  loginUser,
  verifyToken,
  createUserSession,
  touchUserSession,
  listUserSessions,
  revokeUserSession,
  revokeOtherUserSessions,
  getUserById,
  normalizePersonalRoomSlug,
  getUserByPersonalRoomSlug,
  suggestPersonalRoomSlug,
  updatePersonalRoom,
  deletePersonalRoom,
  publicUser,
  sanitizeUser,
  mergeUserRecord,
  PROFILE_SCHEMA: {
    bannerPresets: PROFILE_BANNER_PRESETS,
    bannerPositions: PROFILE_BANNER_POSITIONS,
    bannerOverlays: PROFILE_BANNER_OVERLAYS,
    avatarFrames: PROFILE_AVATAR_FRAMES,
    nameStyles: PROFILE_NAME_STYLES,
    cardStyles: PROFILE_CARD_STYLES,
    moodStatuses: PROFILE_MOOD_STATUSES,
    accentThemes: PROFILE_ACCENT_THEMES,
    showcasePrivacy: PROFILE_SHOWCASE_PRIVACY,
    maxStatusTextLen: MAX_STATUS_TEXT_LEN,
    maxLocationLen: MAX_LOCATION_LEN,
    maxSocialLinkLen: MAX_SOCIAL_LINK_LEN,
    maxFavoriteTitleLen: MAX_FAVORITE_TITLE_LEN,
    maxFavoriteQuoteLen: MAX_FAVORITE_QUOTE_LEN,
    maxFavoriteGenres: MAX_FAVORITE_GENRES,
    maxGenreLen: MAX_GENRE_LEN,
    maxBannerUrlLen: MAX_BANNER_URL_LEN
  },
  updateUserProfile,
  changeUserPassword,
  incrementUserStat,
  searchUsers,
  areFriends,
  sendFriendRequest,
  respondFriendRequest,
  removeFriend,
  getFriendsData,
  getDirectMessages,
  sendDirectMessage,
  toggleDmReaction,
  consumeDmViewOnce,
  editDirectMessage,
  deleteDirectMessage,
  touchUserOnline,
  isUserRecentlyActive,
  markDirectMessagesRead,
  toggleBookmark,
  getBookmarks,
  addWatchHistory,
  updatePlaybackProgress,
  getWatchHistory,
  getUserProgress,
  setMovieRating,
  getUserRatings,
  unlockUserEasterEgg,
  getCinemaProfile,
  getAllBookmarkedTvShows,
  getUsersWhoBookmarked,
  getEpisodeTracker,
  updateEpisodeTracker,
  adminListUsers,
  adminResetPassword,
  adminUpdateUser,
  adminDeleteUser,
  adminImpersonateUser
};
