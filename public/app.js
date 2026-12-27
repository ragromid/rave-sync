(() => {
  'use strict';

  // ================= APPLICATION STATE =================
  const WATCH_STATE_KEY = 'oulo_watch_state_v1';
  const MOVIE_PROGRESS_KEY = 'oulo_movie_progress_v1';
  const WATCH_STATE_MAX_AGE_MS = 12 * 60 * 60 * 1000; // 12 hours

  const state = {
    token: '',
    user: null,
    bookmarks: [],
    history: [],
    progress: {},
    friends: [],
    incomingRequests: [],
    outgoingRequests: [],
    notifications: [],
    notificationsUnread: 0,
    notificationsFilter: 'all',
    notificationsLoading: false,
    publicRooms: [],

    // Catalog
    currentView: 'explore',
    category: 'trending',
    page: 1,
    searchQuery: '',
    heroMovie: null,
    heroSlides: [],
    heroSlideIdx: 0,
    selectedMovie: null,
    movieBrowseList: [],
    movieBrowseIndex: -1,
    savedTab: 'bookmarks',

    // Active Watch Party Room
    room: null,
    proxyMode: localStorage.getItem('ravelampa_proxy_mode') || 'auto', // 'auto' | 'always' | 'off'
    soundEnabled: localStorage.getItem('ravelampa_sound_enabled') !== 'false',
    inAppNotifsEnabled: localStorage.getItem('ravelampa_inapp_notifs') !== 'false',
    autoSync: localStorage.getItem('ravelampa_auto_sync') !== 'false',

    // Z01 State for the active movie/series in Room
    z01: {
      movie: null,
      uid: '',
      sources: [],
      activeSourceKey: '',
      seasons: [],
      activeSeasonIdx: 0,
      voices: [],
      activeVoiceIdx: 0,
      videos: [],
      activeVideoIdx: 0,
      qualities: {},
      activeQuality: '',
      openDropdown: '' // '' | 'source' | 'season' | 'voice' | 'quality'
    },

    // Player & Sync
    clientId: 'dev_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36),
    lastAppliedActionId: '',
    tvMode: /[?&](msx|tv)=1/i.test(window.location.search || '') ||
      (() => { try { return sessionStorage.getItem('oulo_msx_session') === '1'; } catch { return false; } })() ||
      localStorage.getItem('oulo_tv_mode') === 'true' ||
      /SMART-TV|SmartTV|Tizen|Web0S|WebOS|NetCast|BRAVIA|TCL|AFT|Android TV|GoogleTV|Viera|Hisense|VIDAA|PhilipsTV|Opera TV|HbbTV|MSX|CrKey|MiTV|Skyworth|Haier|Xbox|PlayStation/i.test(navigator.userAgent || ''),
    tvCinemaMode: false,
    hls: null,
    ytPlayer: null,
    ytReady: false,
    suppressSyncEmit: false,
    justLoadedMediaUntil: 0,
    lastSyncAt: 0,
    mobileRoomTab: 'chat',
    unreadChatCount: 0,
    pendingRestoreState: null,

    // WebRTC Voice Chat
    voiceActive: false,
    localStream: null,
    peers: new Map() // socketId -> RTCPeerConnection
  };

  const socket = (typeof window.io === 'function')
    ? window.io({
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
        timeout: 20000
      })
    : { connected: false, on() {}, emit() {} };

  // ================= HELPERS & API =================
  const $ = (id) => document.getElementById(id);

  function normYo(str) {
    return String(str == null ? '' : str).toLowerCase().replace(/ё/g, 'е').trim();
  }

  function safeColor(color, fallback = '#22c55e') {
    const c = String(color || '').trim();
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c) ? c : fallback;
  }

  function movieKey(movie) {
    if (!movie || !movie.id) return '';
    const t = movie.type === 'tv' || movie.serial === 1 ? 'tv' : 'movie';
    return `${t}:${String(movie.id)}`;
  }

  function copyTextSafe(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text).catch(() => fallbackCopyText(text));
    }
    return fallbackCopyText(text);
  }

  function fallbackCopyText(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      ta.remove();
      return Promise.resolve();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  // Lazy HLS.js loader (loads instant local /vendor/hls.min.js first; falls back to CDN only if needed)
  let hlsLoadPromise = null;
  function ensureHlsLoaded() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsLoadPromise) return hlsLoadPromise;
    const loadScript = (src) => new Promise((resolve, reject) => {
      const sc = document.createElement('script');
      sc.src = src;
      sc.async = true;
      sc.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('Hls missing')));
      sc.onerror = () => reject(new Error('Script load failed: ' + src));
      document.head.appendChild(sc);
    });
    hlsLoadPromise = loadScript('/vendor/hls.min.js')
      .catch(() => loadScript('https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js'))
      .catch(() => {
        hlsLoadPromise = null;
        throw new Error('Не удалось загрузить HLS-плеер');
      });
    return hlsLoadPromise;
  }

  // Lazy Oulo Mesh v1 binary P2P engine loader (WebRTC DataChannel HLS segment sharing)
  let ouloMeshEngine = null;
  let ouloMeshLoadingPromise = null;
  let p2pMeshEnabled = true;
  try { p2pMeshEnabled = localStorage.getItem('oulo_p2p_mesh') !== '0'; } catch {}

  function updateP2pMeshStatusUi(stats) {
    const sub = $('roomP2pMeshSub');
    if (!sub) return;
    if (!p2pMeshEnabled) {
      sub.textContent = 'Отключено · поток идёт напрямую по HTTP';
      return;
    }
    if (!stats || stats.peers === 0) {
      sub.textContent = 'Активно · ожидание зрителей в комнате';
      return;
    }
    const savedMb = (stats.p2pBytesIn / (1024 * 1024)).toFixed(1);
    const sentMb = (stats.p2pBytesOut / (1024 * 1024)).toFixed(1);
    const rtt = stats.avgRttMs > 0 ? ` · ${stats.avgRttMs} мс` : '';
    sub.textContent = `Пиров: ${stats.peers}${rtt} · P2P: ${savedMb} МБ (${stats.p2pRatioPct}%) · отдано ${sentMb} МБ`;
  }

  function ensureP2pMeshLoaded() {
    if (state.tvMode || typeof RTCPeerConnection === 'undefined') return Promise.resolve(null);
    if (ouloMeshEngine) return Promise.resolve(ouloMeshEngine);
    if (ouloMeshLoadingPromise) return ouloMeshLoadingPromise;
    try {
      const dynamicImport = new Function('u', 'return import(u)');
      ouloMeshLoadingPromise = dynamicImport('/p2p-mesh.js?v=20261217_oulo_236')
        .then((mod) => {
          ouloMeshEngine = mod.default || window.__ouloMesh || null;
          if (ouloMeshEngine) {
            ouloMeshEngine.setEnabled(p2pMeshEnabled);
            ouloMeshEngine.attachSocket(socket, updateP2pMeshStatusUi);
            updateP2pMeshStatusUi(ouloMeshEngine.getStatsSnapshot());
          }
          return ouloMeshEngine;
        })
        .catch(() => {
          ouloMeshLoadingPromise = null;
          return null;
        });
      return ouloMeshLoadingPromise;
    } catch {
      return Promise.resolve(null);
    }
  }
  window.__ouloEnsureP2pMeshLoaded = ensureP2pMeshLoaded;

  // ================= MOBILE & CROSS-SESSION WATCH STATE PERSISTENCE =================
  function loadLocalProgressMap() {
    try {
      const raw = localStorage.getItem(MOVIE_PROGRESS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveLocalMovieProgress(movie, prog) {
    const key = movieKey(movie);
    if (!key) return;
    try {
      const map = loadLocalProgressMap();
      map[key] = { ...(map[key] || {}), ...prog, updatedAt: Date.now() };
      const keys = Object.keys(map);
      if (keys.length > 80) {
        keys.sort((a, b) => (map[a]?.updatedAt || 0) - (map[b]?.updatedAt || 0));
        for (let i = 0; i < keys.length - 80; i++) delete map[keys[i]];
      }
      localStorage.setItem(MOVIE_PROGRESS_KEY, JSON.stringify(map));
    } catch {}
  }

  function getMergedMovieProgress(movie) {
    const compKey = movieKey(movie);
    const legacyId = movie?.id ? String(movie.id) : '';
    const srv = (compKey && state.progress?.[compKey]) || (legacyId && state.progress?.[legacyId]) || null;
    const locMap = loadLocalProgressMap();
    const loc = (compKey && locMap[compKey]) || (legacyId && locMap[legacyId]) || null;
    if (srv && loc) {
      return (loc.updatedAt || 0) >= (srv.updatedAt || 0) ? { ...srv, ...loc } : { ...loc, ...srv };
    }
    return loc || srv || null;
  }

  let lastWatchStateSaveAt = 0;
  function saveWatchState(force = false) {
    if (!state.room) return;
    const now = Date.now();
    if (!force && now - lastWatchStateSaveAt < 2500) return;
    lastWatchStateSaveAt = now;

    const vid = $('mainVideo');
    const media = state.room.media || null;
    let curTime = 0;
    let dur = 0;
    if (media && media.streamType === 'youtube' && state.ytPlayer && typeof state.ytPlayer.getCurrentTime === 'function') {
      try {
        curTime = state.ytPlayer.getCurrentTime() || 0;
        dur = state.ytPlayer.getDuration() || 0;
      } catch {}
    } else if (vid && (vid.src || state.hls)) {
      curTime = isFinite(vid.currentTime) ? vid.currentTime : 0;
      dur = isFinite(vid.duration) ? vid.duration : 0;
    } else if (state.room.playback?.currentTime) {
      curTime = state.room.playback.currentTime;
    }

    const activeMovie = media?.movie || state.z01.movie || null;
    const snapshot = {
      roomCode: state.room.code,
      roomName: state.room.name || '',
      isPublic: state.room.isPublic !== false,
      mobileRoomTab: state.mobileRoomTab || 'chat',
      currentTime: Math.max(0, Math.floor(curTime)),
      duration: Math.max(0, Math.floor(dur)),
      playing: vid ? !vid.paused : !!state.room.playback?.playing,
      balancerKey: media?.balancerKey || state.z01.activeSourceKey || '',
      balancerName: media?.balancerName || '',
      season: media?.season || 0,
      episode: media?.episode || 0,
      voiceName: media?.voiceName || '',
      quality: media?.quality || state.z01.activeQuality || '',
      media: media ? {
        type: media.type,
        title: media.title,
        poster: media.poster,
        backdrop: media.backdrop,
        streamUrl: media.type === 'z01' ? '' : (media.streamUrl || ''),
        youtubeId: media.youtubeId || '',
        streamType: media.streamType || 'hls',
        movie: activeMovie ? {
          id: activeMovie.id,
          tmdb_id: activeMovie.tmdb_id || activeMovie.id,
          type: activeMovie.type || (activeMovie.serial === 1 ? 'tv' : 'movie'),
          serial: activeMovie.serial || (activeMovie.type === 'tv' ? 1 : 0),
          title: activeMovie.title || activeMovie.name || '',
          original_title: activeMovie.original_title || '',
          year: activeMovie.year || '',
          poster: activeMovie.poster || '',
          backdrop: activeMovie.backdrop || ''
        } : null
      } : null,
      savedAt: now
    };

    try {
      localStorage.setItem(WATCH_STATE_KEY, JSON.stringify(snapshot));
      sessionStorage.setItem('active_room_code', state.room.code);
    } catch {}

    if (activeMovie && activeMovie.id && curTime >= 3) {
      saveLocalMovieProgress(activeMovie, {
        balancerKey: snapshot.balancerKey,
        balancerName: snapshot.balancerName,
        season: snapshot.season,
        episode: snapshot.episode,
        voiceName: snapshot.voiceName,
        quality: snapshot.quality,
        currentTime: snapshot.currentTime,
        duration: snapshot.duration
      });
    }
  }

  function loadSavedWatchState() {
    try {
      const raw = localStorage.getItem(WATCH_STATE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.savedAt || (Date.now() - parsed.savedAt > WATCH_STATE_MAX_AGE_MS)) {
        localStorage.removeItem(WATCH_STATE_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function clearSavedWatchState() {
    try { localStorage.removeItem(WATCH_STATE_KEY); } catch {}
    try { sessionStorage.removeItem('active_room_code'); } catch {}
    try { localStorage.removeItem('active_room_code'); } catch {}
  }

  let lastServerProgressAt = 0;
  function flushProgressToServer(useKeepalive = false) {
    const vid = $('mainVideo');
    const m = state.room?.media;
    if (!state.user || !m?.movie?.id || !vid) return;
    const cur = isFinite(vid.currentTime) ? Math.floor(vid.currentTime) : 0;
    if (cur < 5) return;
    const now = Date.now();
    if (!useKeepalive && now - lastServerProgressAt < 8000) return;
    lastServerProgressAt = now;

    const payload = {
      movieId: movieKey(m.movie),
      movieType: m.movie.type || (m.movie.serial === 1 ? 'tv' : 'movie'),
      movie: {
        id: m.movie.id,
        tmdb_id: m.movie.tmdb_id || m.movie.id,
        type: m.movie.type || (m.movie.serial === 1 ? 'tv' : 'movie'),
        serial: m.movie.serial || (m.movie.type === 'tv' ? 1 : 0),
        title: m.movie.title || m.movie.name || '',
        original_title: m.movie.original_title || '',
        year: m.movie.year || '',
        vote_average: m.movie.vote_average || 0,
        genres: Array.isArray(m.movie.genres) ? m.movie.genres : [],
        poster: m.movie.poster || '',
        backdrop: m.movie.backdrop || ''
      },
      balancerKey: m.balancerKey || state.z01.activeSourceKey || '',
      balancerName: m.balancerName || '',
      season: m.season || 0,
      episode: m.episode || 0,
      voiceName: m.voiceName || '',
      quality: m.quality || state.z01.activeQuality || '',
      currentTime: cur,
      duration: isFinite(vid.duration) ? Math.floor(vid.duration) : 0
    };
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
    fetch('/api/user/progress', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: !!useKeepalive,
      headers,
      body: JSON.stringify(payload)
    }).then(r => r.ok ? r.json() : null).then(d => {
      if (d?.progress) {
        state.progress[movieKey(m.movie)] = d.progress;
        if (typeof renderContinueWatchingStrip === 'function') renderContinueWatchingStrip();
      }
    }).catch(() => {});
  }

  function formatResumeTime(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
  }

  function formatResumeBadge(prog, isTv) {
    if (!prog || (prog.currentTime || 0) < 15) return '';
    if (prog.duration > 0 && prog.currentTime >= prog.duration * 0.96) return '';
    const tStr = formatResumeTime(prog.currentTime);
    if (isTv && (prog.season > 0 || prog.episode > 0)) {
      return `С${prog.season || 1} Е${prog.episode || 1} · ${tStr}`;
    }
    return tStr;
  }

  async function syncProgressFromServer(silent = true) {
    if (!state.user) return;
    try {
      const data = await api('/api/user/progress');
      if (data?.progress && typeof data.progress === 'object') {
        state.progress = { ...(state.progress || {}), ...data.progress };
      }
      if (Array.isArray(data?.history)) state.history = data.history;
      if (data?.ratings && typeof data.ratings === 'object') state.ratings = data.ratings;
      if (typeof renderContinueWatchingStrip === 'function') renderContinueWatchingStrip();
      if (state.selectedMovie && !$('movieModal')?.classList.contains('hidden')) {
        applyMovieAvailabilityUi(state.selectedMovie);
      }
    } catch {}
  }

  // ================= UNIFIED MOBILE KEYBOARD & VIEWPORT HANDLER (rAF-THROTTLED) =================
  function setupMobileViewport() {
    let isTyping = false;
    let rafId = 0;
    let lastH = -1;
    let lastTop = -1;
    let lastKb = null;

    function applyUpdate() {
      rafId = 0;
      const vv = window.visualViewport;
      const windowH = window.innerHeight;
      const vvH = vv ? Math.round(vv.height) : windowH;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;

      const keyboardOverlap = Math.max(0, Math.round(windowH - (offsetTop + vvH)));
      const isKeyboardOpen = isTyping || keyboardOverlap > 50 || (windowH - vvH > 80);

      if (vvH !== lastH) {
        lastH = vvH;
        document.documentElement.style.setProperty('--app-height', `${vvH}px`);
        const shell = document.querySelector('.app-shell');
        if (shell) shell.style.height = `${vvH}px`;
      }
      if (offsetTop !== lastTop) {
        lastTop = offsetTop;
        document.documentElement.style.setProperty('--app-top', `${offsetTop}px`);
        const shell = document.querySelector('.app-shell');
        if (shell) shell.style.top = `${offsetTop}px`;
      }
      if (isKeyboardOpen !== lastKb) {
        lastKb = isKeyboardOpen;
        document.body.classList.toggle('keyboard-open', isKeyboardOpen);
        if (isKeyboardOpen) {
          if (state.currentView === 'room') {
            const chatMsgs = $('chatMessages');
            if (chatMsgs) chatMsgs.scrollTop = chatMsgs.scrollHeight;
            const rDMs = $('roomDmMessages');
            if (rDMs) rDMs.scrollTop = rDMs.scrollHeight;
          } else if (state.currentView === 'friends') {
            const fDMs = $('dmMessages');
            if (fDMs) fDMs.scrollTop = fDMs.scrollHeight;
          }
        }
      }
    }

    function scheduleUpdate() {
      if (rafId) return;
      rafId = requestAnimationFrame(applyUpdate);
    }

    document.addEventListener('focusin', (e) => {
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        if (target.classList.contains('chat-input-field') || target.id === 'chatInput' || target.id === 'roomDmInput' || target.id === 'dmInput') {
          isTyping = true;
          scheduleUpdate();
          setTimeout(scheduleUpdate, 140);
        }
      }
    });

    document.addEventListener('focusout', (e) => {
      const target = e.target;
      if (target && (target.classList.contains('chat-input-field') || target.id === 'chatInput' || target.id === 'roomDmInput' || target.id === 'dmInput')) {
        setTimeout(() => {
          const active = document.activeElement;
          if (!active || (!active.classList?.contains('chat-input-field') && active.id !== 'chatInput' && active.id !== 'roomDmInput' && active.id !== 'dmInput')) {
            isTyping = false;
            scheduleUpdate();
          }
        }, 120);
      }
    });

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', scheduleUpdate, { passive: true });
      window.visualViewport.addEventListener('scroll', scheduleUpdate, { passive: true });
    }
    window.addEventListener('resize', scheduleUpdate, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(scheduleUpdate, 200));
    applyUpdate();
  }
  setupMobileViewport();

  // Helper functions for contenteditable and input fields
  function getChatInputValue(elOrId) {
    const el = typeof elOrId === 'string' ? $(elOrId) : elOrId;
    if (!el) return '';
    if (el.isContentEditable) {
      return (el.innerText || el.textContent || '').trim();
    }
    return (el.value || '').trim();
  }

  function setChatInputValue(elOrId, val) {
    const el = typeof elOrId === 'string' ? $(elOrId) : elOrId;
    if (!el) return;
    if (el.isContentEditable) {
      el.innerText = val || '';
    } else {
      el.value = val || '';
    }
  }

  function clearChatInput(elOrId) {
    const el = typeof elOrId === 'string' ? $(elOrId) : elOrId;
    if (!el) return;
    if (el.isContentEditable) {
      el.innerHTML = '';
      el.innerText = '';
    } else {
      el.value = '';
    }
  }

  function focusChatInput(elOrId) {
    const el = typeof elOrId === 'string' ? $(elOrId) : elOrId;
    if (!el) return;
    el.focus();
    if (el.isContentEditable && window.getSelection && document.createRange) {
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch (_) {}
    }
  }

  function attachChatInputHandlers(inputId, sendBtnId, sendFn) {
    const input = $(inputId);
    const btn = $(sendBtnId);

    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendFn();
        }
      });
      if (input.isContentEditable) {
        input.addEventListener('paste', (e) => {
          e.preventDefault();
          const text = (e.clipboardData || window.clipboardData)?.getData('text/plain') || '';
          document.execCommand('insertText', false, text);
        });
      }
    }

    if (btn) {
      btn.addEventListener('pointerdown', (e) => {
        // Crucial for iOS: prevent input from losing focus / keyboard from retracting on send click
        e.preventDefault();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        sendFn();
      });
    }
  }

  async function api(path, options = {}) {
    const { timeoutMs = 18000, signal: externalSignal, ...fetchOpts } = options;
    const headers = { 'Content-Type': 'application/json', ...(fetchOpts.headers || {}) };
    if (state.token) headers['Authorization'] = `Bearer ${state.token}`;

    let controller = null;
    let timer = null;
    let onExternalAbort = null;
    if (typeof window.AbortController === 'function') {
      controller = new window.AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) controller.abort();
        else {
          onExternalAbort = () => controller.abort();
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      if (timeoutMs > 0) {
        timer = setTimeout(() => controller.abort(), timeoutMs);
      }
    }

    try {
      const res = await fetch(path, {
        credentials: 'same-origin',
        ...fetchOpts,
        headers,
        signal: controller ? controller.signal : externalSignal
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 401 && data.code === 'SESSION_REVOKED' && state.user) {
          handleLocalForcedLogout('Сеанс на этом устройстве завершён');
        }
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      return data;
    } catch (err) {
      if (err && err.name === 'AbortError') {
        if (externalSignal && externalSignal.aborted) throw err;
        throw new Error('Превышено время ожидания ответа сервера');
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        try { externalSignal.removeEventListener('abort', onExternalAbort); } catch {}
      }
    }
  }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const DEFAULT_USER_SVG = '<svg class="avatar-svg-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
  const EMOJI_CHAR_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u;

  function resolveAvatarBadgeHtml(u, fallbackChar = '') {
    if (u && u.avatarUrl) {
      return `<img class="avatar-img" src="${esc(u.avatarUrl)}" alt="" />`;
    }
    const nameInitial = (u && (u.displayName || u.username)) ? String(u.displayName || u.username).trim().charAt(0).toUpperCase() : '';
    if (nameInitial && !EMOJI_CHAR_RE.test(nameInitial)) return esc(nameInitial);
    const fb = String(fallbackChar || '').trim();
    if (fb && !EMOJI_CHAR_RE.test(fb)) return esc(fb);
    return DEFAULT_USER_SVG;
  }

  function avatarInnerHtml(u, fallbackChar = '') {
    return resolveAvatarBadgeHtml(u, fallbackChar);
  }

  const AVATAR_FRAME_KEYS = ['none', 'emerald', 'gold', 'neon', 'holo', 'cinema'];

  function applyAvatarFrame(el, frame) {
    if (!el || !el.classList) return;
    AVATAR_FRAME_KEYS.forEach((f) => el.classList.remove(`avatar-frame-${f}`));
    const valid = AVATAR_FRAME_KEYS.includes(frame) ? frame : 'none';
    if (valid !== 'none') {
      el.classList.add(`avatar-frame-${valid}`);
    }
  }

  function setAvatarElement(el, u, fallbackChar = '') {
    if (!el) return;
    el.style.background = safeColor(u && u.color, '#22c55e');
    el.innerHTML = resolveAvatarBadgeHtml(u, fallbackChar);
    applyAvatarFrame(el, u && u.avatarFrame ? u.avatarFrame : 'none');
  }

  function formatWatchTime(seconds) {
    const sec = Math.max(0, Number(seconds) || 0);
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `${mins} мин`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? `${hrs} ч ${remMins} м` : `${hrs} ч`;
  }

  function showToast(text, actionLabel, onAction, duration = 4500) {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast-item';
    el.innerHTML = `<div>${esc(text)}</div>`;
    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.className = 'btn primary tiny';
      btn.style.height = '30px';
      btn.textContent = actionLabel;
      btn.onclick = () => {
        el.remove();
        onAction();
      };
      el.appendChild(btn);
    }
    container.appendChild(el);
    setTimeout(() => {
      if (el.parentNode) el.remove();
    }, duration);
  }

  // ================= TELEGRAM-STYLE NOTIFICATIONS & PERMISSION ENGINE =================
  let swRegistration = null;
  let audioCtx = null;
  let notifBannerDismissed = false;
  const notifiedDmIds = new Set();
  const notifiedReqIds = new Set();
  const notifiedEventIds = new Set();
  const recentNotifTags = new Set();
  let initialFriendsLoaded = false;
  let friendsPollInFlight = false;
  let dmPollInFlight = false;
  let lastVisibilityResumeAt = 0;

  try {
    const savedDmIds = JSON.parse(sessionStorage.getItem('oulo_notified_dm_ids') || '[]');
    savedDmIds.forEach(id => notifiedDmIds.add(id));
    const savedTags = JSON.parse(sessionStorage.getItem('oulo_notified_tags') || '[]');
    savedTags.forEach(t => recentNotifTags.add(t));
  } catch {}

  function markDmNotified(id) {
    if (!id) return;
    notifiedDmIds.add(id);
    try {
      const arr = Array.from(notifiedDmIds).slice(-250);
      sessionStorage.setItem('oulo_notified_dm_ids', JSON.stringify(arr));
    } catch {}
  }

  function markTagNotified(tag) {
    if (!tag) return;
    recentNotifTags.add(tag);
    if (recentNotifTags.size > 300) {
      const first = recentNotifTags.values().next().value;
      recentNotifTags.delete(first);
    }
    try {
      const arr = Array.from(recentNotifTags).slice(-250);
      sessionStorage.setItem('oulo_notified_tags', JSON.stringify(arr));
    } catch {}
  }

  function clearActiveOsNotifications() {
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_NOTIFICATIONS' });
      }
      if (swRegistration && typeof swRegistration.getNotifications === 'function') {
        swRegistration.getNotifications().then(list => {
          list.forEach(n => { try { n.close(); } catch {} });
        }).catch(() => {});
      }
    } catch {}
  }

  socket.on('connect', () => {
    if (state.token) {
      socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: !!state.tvMode });
    }
    // Auto-rejoin active room if connection was interrupted (server restart, deploy, Wi-Fi blink, mobile unlock)
    let activeCode = state.room?.code;
    if (!activeCode) {
      try { activeCode = sessionStorage.getItem('active_room_code') || loadSavedWatchState()?.roomCode || ''; } catch {}
    }
    if (activeCode && state.token && (state.room || state.currentView === 'room')) {
      socket.emit('room:join', { code: activeCode, token: state.token });
    }
  });

  socket.on('session:revoked', () => {
    if (state.user || state.token) {
      handleLocalForcedLogout('Сеанс на этом устройстве завершён удалённо');
    }
  });

  function syncAppVisibilityToServer() {
    const isVisible = !document.hidden;
    if (isVisible) {
      lastVisibilityResumeAt = Date.now();
      clearActiveOsNotifications();
      // Mobile foreground resume: ensure socket & playback position are preserved after screen lock / app switch
      if (state.room && state.currentView === 'room') {
        const saved = loadSavedWatchState();
        const vid = $('mainVideo');
        if (saved && saved.roomCode === state.room.code && vid && (vid.src || state.hls)) {
          if (saved.currentTime > 5 && (vid.currentTime || 0) < 2) {
            try { vid.currentTime = saved.currentTime; } catch {}
          }
        }
        if (socket && socket.connected) {
          socket.emit('player:request_sync');
        } else if (socket && typeof socket.connect === 'function') {
          try { socket.connect(); } catch {}
        }
      }
    } else {
      // Mobile backgrounding / screen lock: persist exact watch state & timecode immediately
      saveWatchState(true);
      flushProgressToServer(true);
    }
    if (socket && socket.connected) {
      socket.emit('app:visibility', { visible: isVisible });
    }
  }
  document.addEventListener('visibilitychange', syncAppVisibilityToServer);
  window.addEventListener('focus', () => {
    lastVisibilityResumeAt = Date.now();
    clearActiveOsNotifications();
    if (socket && socket.connected) socket.emit('app:visibility', { visible: true });
  });
  window.addEventListener('pagehide', () => {
    saveWatchState(true);
    flushProgressToServer(true);
    if (socket && socket.connected) socket.emit('app:visibility', { visible: false });
  });
  window.addEventListener('beforeunload', () => {
    saveWatchState(true);
    flushProgressToServer(true);
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && state.room) {
      syncAppVisibilityToServer();
    }
  });

  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
      outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
  }

  async function ensureWebPushSubscribed() {
    try {
      if (!state.user || !swRegistration || !swRegistration.pushManager) return;
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      let sub = await swRegistration.pushManager.getSubscription();
      if (!sub) {
        const keyRes = await api('/api/push/vapid-public-key');
        if (!keyRes?.publicKey) return;
        sub = await swRegistration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(keyRes.publicKey)
        });
      }
      if (sub) {
        await api('/api/push/subscribe', {
          method: 'POST',
          body: JSON.stringify({ subscription: sub.toJSON ? sub.toJSON() : sub })
        });
      }
    } catch {}
  }

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then(reg => {
      swRegistration = reg;
      ensureWebPushSubscribed();
    }).catch(() => {});

    navigator.serviceWorker.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'RAVELAMPA_NOTIFICATION_CLICK') {
        const d = msg.data || {};
        clearActiveOsNotifications();
        if (d.friendId) {
          if (state.currentView === 'room' && state.room) {
            setMobileRoomTab('dms');
            openRoomDmChat(d.friendId);
          } else {
            switchView('friends');
            openFriendChat(d.friendId);
          }
        } else if (d.roomCode) {
          if (state.room && state.room.code === d.roomCode) {
            switchView('room');
            setMobileRoomTab('chat');
          } else {
            joinRoomByCode(d.roomCode);
          }
        } else if (d.view) {
          switchView(d.view);
        }
      } else if (msg.type === 'RAVELAMPA_PUSH_SILENT_ACK') {
        if (msg.msgId) markDmNotified(msg.msgId);
        if (msg.tag) markTagNotified(msg.tag);
      } else if (msg.type === 'RAVELAMPA_PUSH_EVENT' && msg.payload) {
        const p = msg.payload;
        if (p.type === 'dm_message' && p.msg) {
          const dm = p.msg;
          handleIncomingOrOutgoingDm(dm);
          if (activeDmFriendId === dm.fromId || roomActiveDmFriendId === dm.fromId) {
            pollActiveDmChat();
          }
        } else if (p.type === 'room_chat' && p.msg) {
          appendChatMessage(p.msg, true);
        } else if (p.title) {
          triggerAppNotification({
            title: p.title,
            body: p.body || '',
            user: p.invitePayload?.from || null,
            kind: 'invite',
            data: { ...(p.data || {}), tag: p.tag || ('push-' + Date.now()) },
            onClick: () => {
              if (p.data?.roomCode) joinRoomByCode(p.data.roomCode);
              else switchView('friends');
            }
          });
          loadFriends();
        }
      }
    });
  }

  function playNotificationSound(kind = 'message') {
    if (state.soundEnabled === false) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});

      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const osc2 = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      osc2.type = 'sine';
      if (kind === 'invite') {
        osc.frequency.setValueAtTime(587.33, now); // D5
        osc.frequency.setValueAtTime(880, now + 0.11); // A5
        osc2.frequency.setValueAtTime(1174.66, now + 0.11); // D6
      } else {
        osc.frequency.setValueAtTime(659.25, now); // E5
        osc.frequency.setValueAtTime(783.99, now + 0.08); // G5
        osc2.frequency.setValueAtTime(1318.5, now + 0.08); // E6
      }
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.55, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      osc.connect(gain);
      osc2.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc2.start(now);
      osc.stop(now + 0.35);
      osc2.stop(now + 0.35);
    } catch {}
  }

  let inAppSoundUnlocked = false;
  try {
    inAppSoundUnlocked = localStorage.getItem('ravelampa_notif_enabled') === '1';
  } catch {}

  function isIosSafariTab() {
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isStandalone = window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;
    return isIOS && !isStandalone;
  }

  function updateNotificationBellUi() {
    const hasNotifApi = 'Notification' in window;
    const perm = hasNotifApi ? Notification.permission : (inAppSoundUnlocked ? 'granted' : 'default');
    const bellIcon = $('notifBellIcon');
    const bellBtn = $('notifBellBtn');
    const banner = $('notifPermissionBanner');

    if (bellIcon && bellBtn) {
      if (perm === 'granted' || inAppSoundUnlocked) {
        bellIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;display:block;"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
        bellBtn.title = 'Уведомления включены (нажмите для проверки)';
      } else {
        bellIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;display:block;"><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M18.63 13A17.89 17.89 0 0 1 18 8"/><path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14"/><path d="M18 8a6 6 0 0 0-9.33-5"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';
        bellBtn.title = 'Нажмите, чтобы разрешить уведомления';
      }
    }

    if (banner) {
      if (!state.tvMode && perm === 'default' && !inAppSoundUnlocked && state.user && !notifBannerDismissed) {
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }
    }
  }

  function requestPermissionCompat() {
    return new Promise((resolve) => {
      try {
        const res = Notification.requestPermission((perm) => resolve(perm));
        if (res && typeof res.then === 'function') {
          res.then(resolve).catch(() => resolve(Notification.permission));
        }
      } catch {
        resolve('denied');
      }
    });
  }

  async function requestBrowserNotificationPermission() {
    // Unlock WebAudio immediately inside user gesture (required by Safari!)
    playNotificationSound('invite');
    inAppSoundUnlocked = true;
    try { localStorage.setItem('ravelampa_notif_enabled', '1'); } catch {}

    if (!('Notification' in window)) {
      updateNotificationBellUi();
      if (isIosSafariTab()) {
        triggerAppNotification({
          title: 'Звук и уведомления в Safari включены',
          body: 'На iPhone системные уведомления на экран блокировки работают, если нажать «Поделиться → На экран Домой»',
          user: state.user || { avatar: '◆', color: '#00e676' }
        });
      } else {
        triggerAppNotification({
          title: 'Встроенные уведомления включены',
          body: 'Вы будете получать всплывающие карточки и звуковой сигнал при новых сообщениях.',
          user: state.user || { avatar: '◆', color: '#00e676' }
        });
      }
      return;
    }

    try {
      const perm = await requestPermissionCompat();
      updateNotificationBellUi();
      if (perm === 'granted') {
        ensureWebPushSubscribed();
        triggerAppNotification({
          title: 'Уведомления включены',
          body: 'Теперь вы будете получать сообщения от друзей и приглашения в комнаты.',
          user: state.user || { avatar: '◆', color: '#00e676' },
          forceSystem: true
        });
      } else if (perm === 'denied') {
        showToast('Системные уведомления запрещены в настройках Safari, но встроенные уведомления со звуком работают!');
      }
    } catch {}
  }

  $('notifAllowBtn')?.addEventListener('click', requestBrowserNotificationPermission);
  $('notifDismissBtn')?.addEventListener('click', () => {
    notifBannerDismissed = true;
    $('notifPermissionBanner')?.classList.add('hidden');
  });
  $('notifBellBtn')?.addEventListener('click', () => {
    const hasGrant = ('Notification' in window && Notification.permission === 'granted');
    if (!hasGrant) {
      requestBrowserNotificationPermission();
    } else {
      triggerAppNotification({
        title: 'Проверка уведомлений',
        body: 'Уведомления и звук oulo работают отлично!',
        user: state.user || { avatar: '◆', color: '#00e676' },
        forceSystem: true
      });
    }
  });

  function showTelegramTopCard({ title, body, user, onClick }) {
    if (state.inAppNotifsEnabled === false) return;
    if (state.currentView === 'notifications') return;
    const container = $('tgTopNotifContainer');
    if (!container) return;
    const card = document.createElement('div');
    card.className = 'tg-notif-card';
    const avHtml = avatarInnerHtml(user, '');
    const avBg = (user && user.color) || '#00e676';
    card.innerHTML = `
      <div class="avatar-circle" style="background:${esc(avBg)};width:38px;height:38px;font-size:1.1rem;flex-shrink:0;">${avHtml}</div>
      <div class="tg-notif-body">
        <div class="tg-notif-title">${esc(title)}</div>
        <div class="tg-notif-sub">${esc(body)}</div>
      </div>
      <button type="button" class="tg-notif-close" title="Закрыть">✕</button>
    `;
    card.querySelector('.tg-notif-close').onclick = (e) => {
      e.stopPropagation();
      card.remove();
    };
    card.onclick = () => {
      card.remove();
      if (typeof onClick === 'function') onClick();
    };
    container.appendChild(card);
    while (container.children.length > 3) {
      container.firstElementChild.remove();
    }
    setTimeout(() => {
      if (card.parentNode) card.remove();
    }, 6000);
  }

  let titleFlashTimer = null;
  function flashTabTitle(text) {
    clearTimeout(titleFlashTimer);
    document.title = `${text} — oulo`;
    titleFlashTimer = setTimeout(() => {
      document.title = 'oulo — совместный просмотр';
    }, 5000);
  }

  function triggerAppNotification({ title, body, user, onClick, data = {}, kind = 'message', forceSystem = false }) {
    const tag = data.tag || '';
    if (!forceSystem && tag) {
      if (recentNotifTags.has(tag)) return;
      markTagNotified(tag);
    }

    // Never fire notifications while app is in background (OS Web Push handles lock-screen notifications)
    // Also suppress stale sync notifications within 2.5s of waking the app back up from background
    if (!forceSystem && (document.hidden || (Date.now() - lastVisibilityResumeAt < 2500))) {
      return;
    }

    // Do not show banner if user is already actively looking at that exact chat
    if (!forceSystem && !document.hidden) {
      if (data.friendId) {
        const viewingDm = (state.currentView === 'friends' && activeDmFriendId === data.friendId) ||
                          (state.currentView === 'room' && state.mobileRoomTab === 'dms' && roomActiveDmFriendId === data.friendId);
        if (viewingDm) return;
      }
      if (data.roomCode && String(tag).startsWith('roomchat-')) {
        const viewingRoomChat = state.currentView === 'room' && (window.innerWidth > 900 || state.mobileRoomTab === 'chat');
        if (viewingRoomChat) return;
      }
    }

    playNotificationSound(kind);
    showTelegramTopCard({ title, body, user, onClick });
    flashTabTitle(title);

    // Only show OS/iPhone system notification when explicitly testing (`forceSystem`)
    // Background lock-screen notifications are delivered via Service Worker Web Push when app is hidden
    if (forceSystem && 'Notification' in window && Notification.permission === 'granted') {
      const opts = {
        body,
        tag: tag || 'oulo-' + Date.now(),
        data,
        renotify: false
      };
      if (swRegistration && typeof swRegistration.showNotification === 'function') {
        swRegistration.showNotification(title, opts).catch(() => {
          try { new Notification(title, opts); } catch {}
        });
      } else {
        try {
          const n = new Notification(title, opts);
          n.onclick = () => {
            window.focus();
            n.close();
            if (typeof onClick === 'function') onClick();
          };
        } catch {}
      }
    }
  }

  // ================= VIEW NAVIGATION & SPA ROUTER =================
  const _langPathMatch = (window.location.pathname || '/').match(/^\/(tr|de|en)(\/|$)/i);
  const OULO_LANG = _langPathMatch ? _langPathMatch[1].toLowerCase() : 'ru';
  const LANG_PREFIX = OULO_LANG === 'ru' ? '' : `/${OULO_LANG}`;
  const VALID_VIEWS = new Set(['explore', 'rooms', 'friends', 'saved', 'notifications', 'room']);

  function stripLangPrefix(rawPath) {
    const p = String(rawPath || '/');
    if (/^\/(tr|de|en)(\/|$)/i.test(p)) {
      const rest = p.slice(3);
      return rest || '/';
    }
    return p;
  }

  function buildLangUrl(targetLang, rawPath = window.location.pathname || '/') {
    const norm = (targetLang === 'tr' || targetLang === 'de' || targetLang === 'en') ? targetLang : 'ru';
    const basePath = stripLangPrefix(rawPath);
    const nextPath = norm === 'ru'
      ? (basePath || '/')
      : (basePath === '/' ? `/${norm}/` : `/${norm}${basePath}`);
    return nextPath + (window.location.search || '') + (window.location.hash || '');
  }

  // Bind ALL RU / TR / DE / EN language switchers (Settings cards, Guest modal bar, etc.)
  (function initLangSwitcher() {
    if ($('navLangBtn')) {
      $('navLangBtn').textContent = OULO_LANG.toUpperCase();
    }
    const allBtns = document.querySelectorAll('.lang-btn[data-lang]');
    let switchingLang = false;
    allBtns.forEach(btn => {
      const isAct = String(btn.dataset.lang || '').toLowerCase() === OULO_LANG;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
      btn.addEventListener('click', async () => {
        if (switchingLang) return;
        const rawTarget = String(btn.dataset.lang || 'ru').toLowerCase();
        const targetLang = (rawTarget === 'tr' || rawTarget === 'de' || rawTarget === 'en') ? rawTarget : 'ru';
        try { localStorage.setItem('oulo_lang', targetLang); } catch {}
        if (targetLang === OULO_LANG) {
          if (state.user && state.user.lang !== targetLang) {
            state.user.lang = targetLang;
            api('/api/auth/profile', {
              method: 'PUT',
              body: JSON.stringify({ lang: targetLang })
            }).catch(() => {});
          }
          return;
        }
        switchingLang = true;
        if (state.user) {
          state.user.lang = targetLang;
          try {
            await Promise.race([
              api('/api/auth/profile', {
                method: 'PUT',
                body: JSON.stringify({ lang: targetLang })
              }),
              new Promise(r => setTimeout(r, 1500))
            ]);
          } catch {}
        }
        window.location.href = buildLangUrl(targetLang);
      });
    });
    $('navQuickSettingsBtn')?.addEventListener('click', () => {
      if (state.user) openAuthModal('settings');
      else openAuthModal('profile');
    });
  })();

  function buildUrlForView(viewName) {
    let pathname = LANG_PREFIX ? `${LANG_PREFIX}/` : '/';
    if (viewName === 'room' && state.room?.code) {
      pathname = `${LANG_PREFIX}/room/${encodeURIComponent(state.room.code)}`;
    } else if (viewName === 'rooms' || viewName === 'friends' || viewName === 'saved' || viewName === 'notifications') {
      pathname = `${LANG_PREFIX}/${viewName}`;
    }
    try {
      const url = new URL(window.location.href);
      if (url && url.searchParams) {
        url.searchParams.delete('view');
        url.searchParams.delete('tab');
        url.searchParams.delete('room');
        url.pathname = pathname;
        return url.pathname + url.search + url.hash;
      }
    } catch {}
    const qs = (state.tvMode && /[?&]msx=1/i.test(window.location.search || '')) ? '?msx=1&tv=1' : '';
    return pathname + qs;
  }

  const WORKSPACE_VIEWS = ['explore', 'rooms', 'friends', 'saved', 'notifications'];
  let viewTransitionTimer = null;

  function prefersReducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch {
      return false;
    }
  }

  function clearViewSlideClasses() {
    if (viewTransitionTimer) {
      clearTimeout(viewTransitionTimer);
      viewTransitionTimer = null;
    }
    document.querySelectorAll('.view-page').forEach(p => {
      p.classList.remove('is-leaving-left', 'is-leaving-right', 'is-entering-left', 'is-entering-right', 'is-dragging');
      p.style.transform = '';
      p.style.transition = '';
      p.style.removeProperty('--drag-x');
      p.style.removeProperty('--drag-scale');
    });
  }

  // VisionOS Floating Topbar Scroll-Glass State & Apple Liquid Glass Sliding Nav Pill
  document.body.classList.add('on-explore-view');
  const exploreViewScrollEl = $('view-explore');
  const mainTopbarEl = $('mainTopbar');
  const navGlassSliderEl = $('navGlassSlider');
  let navGlideTimer = null;

  function syncNavGlassSlider(instant = false) {
    if (!navGlassSliderEl || window.innerWidth <= 768) return;
    const activeTab = document.querySelector('.nav-rail .nav-item[data-view].active');
    if (!activeTab) {
      navGlassSliderEl.classList.remove('is-ready');
      return;
    }
    const left = activeTab.offsetLeft;
    const width = activeTab.offsetWidth;
    if (!width) return;

    if (instant || !navGlassSliderEl.classList.contains('is-ready')) {
      navGlassSliderEl.classList.add('no-transition');
      navGlassSliderEl.style.width = `${width}px`;
      navGlassSliderEl.style.transform = `translate3d(${left}px, 0, 0)`;
      navGlassSliderEl.classList.add('is-ready');
      void navGlassSliderEl.offsetWidth;
      navGlassSliderEl.classList.remove('no-transition');
      return;
    }

    navGlassSliderEl.classList.add('is-gliding');
    navGlassSliderEl.style.width = `${width}px`;
    navGlassSliderEl.style.transform = `translate3d(${left}px, 0, 0)`;
    clearTimeout(navGlideTimer);
    navGlideTimer = setTimeout(() => {
      navGlassSliderEl.classList.remove('is-gliding');
    }, 360);
  }

  requestAnimationFrame(() => syncNavGlassSlider(true));
  window.addEventListener('resize', () => syncNavGlassSlider(true), { passive: true });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => syncNavGlassSlider(true)).catch(() => {});
  }
  window.__ouloSyncNavPill = syncNavGlassSlider;

  if (exploreViewScrollEl && mainTopbarEl) {
    exploreViewScrollEl.addEventListener('scroll', () => {
      mainTopbarEl.classList.toggle('is-scrolled', exploreViewScrollEl.scrollTop > 36);
    }, { passive: true });
  }
  $('globalSearchForm')?.addEventListener('click', (e) => {
    if (!e.target.closest('#clearSearchBtn')) $('globalSearchInput')?.focus();
  });

  function switchView(viewName, opts = {}) {
    const safeView = VALID_VIEWS.has(viewName) ? viewName : 'explore';
    const prevView = state.currentView;
    const prevEl = prevView ? $(`view-${prevView}`) : null;
    const target = $(`view-${safeView}`);

    state.currentView = safeView;
    document.body.classList.toggle('in-room-view', safeView === 'room');
    document.body.classList.toggle('on-explore-view', safeView === 'explore');
    if (mainTopbarEl) {
      mainTopbarEl.classList.toggle('is-scrolled', safeView !== 'explore' || (exploreViewScrollEl ? exploreViewScrollEl.scrollTop > 36 : false));
    }
    requestAnimationFrame(() => syncNavGlassSlider(opts.animate === false));
    if (safeView !== 'room') {
      state.tvCinemaMode = false;
      document.body.classList.remove('tv-cinema-mode', 'cinema-reveal-top', 'cinema-reveal-right', 'cinema-reveal-left', 'cinema-lights-dim', 'cursor-hidden');
      $('ytCinematicsCanvas')?.classList.remove('active');
      $('cinemaTitleCard')?.classList.remove('visible');
    }
    if (safeView !== 'friends') document.body.classList.remove('in-friends-chat');

    clearViewSlideClasses();

    const prevIdx = WORKSPACE_VIEWS.indexOf(prevView);
    const nextIdx = WORKSPACE_VIEWS.indexOf(safeView);
    const canSlide = opts.animate !== false &&
      !state.tvMode &&
      !prefersReducedMotion() &&
      prevEl && target && prevEl !== target &&
      prevIdx !== -1 && nextIdx !== -1;

    document.querySelectorAll('.view-page').forEach(p => {
      if (p !== target) p.classList.remove('active');
    });

    if (canSlide) {
      const dir = (opts.direction === 1 || opts.direction === -1)
        ? opts.direction
        : (nextIdx > prevIdx ? 1 : -1);
      if (typeof opts.dragX === 'number' && opts.dragX !== 0) {
        prevEl.style.setProperty('--drag-x', `${Math.round(opts.dragX)}px`);
      }
      if (typeof opts.dragScale === 'number' && opts.dragScale !== 1) {
        prevEl.style.setProperty('--drag-scale', opts.dragScale.toFixed(4));
      }
      prevEl.classList.add(dir > 0 ? 'is-leaving-left' : 'is-leaving-right');
      target.classList.add('active', dir > 0 ? 'is-entering-right' : 'is-entering-left');
      viewTransitionTimer = setTimeout(() => {
        clearViewSlideClasses();
      }, 420);
    } else if (target) {
      target.classList.add('active');
    }

    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.view === safeView);
    });

    // Show "Return to Room" pill in topbar if user is in a room but browsing catalog/friends
    const returnBtn = $('returnToRoomBtn');
    if (state.room && safeView !== 'room') {
      returnBtn.classList.remove('hidden');
    } else {
      returnBtn.classList.add('hidden');
    }

    // Update browser History API so native Back button works cleanly
    if (opts.updateHistory !== false && typeof window.history?.pushState === 'function') {
      const nextUrl = buildUrlForView(safeView);
      const curUrl = window.location.pathname + window.location.search + window.location.hash;
      if (nextUrl !== curUrl) {
        if (opts.replace || prevView === safeView) {
          window.history.replaceState({ view: safeView, roomCode: state.room?.code || '' }, '', nextUrl);
        } else {
          window.history.pushState({ view: safeView, roomCode: state.room?.code || '' }, '', nextUrl);
        }
      }
    }

    if (safeView === 'rooms') loadPublicRooms();
    if (safeView === 'friends') loadFriends();
    if (safeView === 'saved') renderSavedGrid();
    if (safeView === 'notifications') loadNotifications();

    if (state.tvMode && typeof scheduleTvAutoFocus === 'function') {
      scheduleTvAutoFocus(safeView, { fromViewSwitch: true });
    }
  }

  function stepWorkspace(delta, wrap = false, extraOpts = {}) {
    const idx = WORKSPACE_VIEWS.indexOf(state.currentView);
    if (idx === -1) return false;
    let nextIdx = idx + delta;
    if (wrap) {
      nextIdx = (nextIdx + WORKSPACE_VIEWS.length) % WORKSPACE_VIEWS.length;
    } else if (nextIdx < 0 || nextIdx >= WORKSPACE_VIEWS.length) {
      return false;
    }
    switchView(WORKSPACE_VIEWS[nextIdx], {
      ...extraOpts,
      direction: delta >= 0 ? 1 : -1
    });
    return true;
  }

  // Detect if a touch target lives inside any horizontally scrollable slider/strip so workspace/modal swipes never hijack it
  function isInsideHorizontalScroller(target, stopAt) {
    if (!target || typeof target.closest !== 'function') return false;
    if (target.closest('.category-bar, .rooms-horizontal, .continue-watching-strip, .continue-watching-section, .modal-similar-grid, .modal-similar-wrap, .taste-shared-strip, .z01-episodes-strip, .hero-banner, .profile-tabs, .notif-filter-bar, .tg-reaction-strip, [role="slider"], input, textarea, select')) {
      return true;
    }
    let el = target;
    while (el && el !== stopAt && el !== document.body && el !== document.documentElement) {
      if (el.scrollWidth > el.clientWidth + 2) {
        try {
          const ox = window.getComputedStyle(el).overflowX;
          if (ox === 'auto' || ox === 'scroll' || ox === 'overlay') {
            return true;
          }
        } catch {}
      }
      el = el.parentElement;
    }
    return false;
  }

  // Touch swipe between workspaces (Windows Virtual Desktop feel on mobile & touch)
  (function setupWorkspaceSwipe() {
    const vc = $('viewContainer');
    if (!vc) return;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let dragging = false;
    let lockedAxis = '';
    let activeEl = null;
    let snapTimer = null;

    function shouldIgnoreSwipe(target) {
      if (!target || state.tvMode) return true;
      if (!WORKSPACE_VIEWS.includes(state.currentView)) return true;
      if (document.body.classList.contains('in-friends-chat')) return true;
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return true;
      if (isInsideHorizontalScroller(target, vc)) return true;
      return false;
    }

    vc.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      if (shouldIgnoreSwipe(e.target)) return;
      if (snapTimer) {
        clearTimeout(snapTimer);
        snapTimer = null;
      }
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startTime = Date.now();
      dragging = true;
      lockedAxis = '';
      activeEl = $(`view-${state.currentView}`);
    }, { passive: true });

    vc.addEventListener('touchmove', (e) => {
      if (!dragging || !e.touches || e.touches.length !== 1 || !activeEl) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!lockedAxis) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        lockedAxis = Math.abs(dx) > Math.abs(dy) * 1.35 ? 'x' : 'y';
      }
      if (lockedAxis !== 'x') return;
      const idx = WORKSPACE_VIEWS.indexOf(state.currentView);
      const atEdge = (idx === 0 && dx > 0) || (idx === WORKSPACE_VIEWS.length - 1 && dx < 0);
      const damped = atEdge ? dx * 0.22 : dx * 0.55;
      activeEl.classList.add('is-dragging');
      activeEl.style.transition = 'none';
      activeEl.style.transform = `translate3d(${Math.round(damped)}px, 0, 0) scale(${(1 - Math.min(Math.abs(damped) / 2400, 0.03)).toFixed(4)})`;
    }, { passive: true });

    function finishSwipe(endX) {
      if (!dragging) return;
      dragging = false;
      const dx = endX - startX;
      const dt = Math.max(1, Date.now() - startTime);
      const vel = Math.abs(dx) / dt;
      const el = activeEl;
      activeEl = null;

      if (lockedAxis === 'x' && (Math.abs(dx) > 64 || (vel > 0.45 && Math.abs(dx) > 34))) {
        const delta = dx < 0 ? 1 : -1;
        const damped = dx * 0.55;
        const dragScale = 1 - Math.min(Math.abs(damped) / 2400, 0.03);
        if (stepWorkspace(delta, false, { dragX: damped, dragScale })) return;
      }

      if (el && el.classList.contains('is-dragging')) {
        el.style.transition = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';
        el.style.transform = 'translate3d(0, 0, 0) scale(1)';
        snapTimer = setTimeout(() => {
          snapTimer = null;
          el.classList.remove('is-dragging');
          el.style.transition = '';
          el.style.transform = '';
        }, 270);
      }
    }

    vc.addEventListener('touchend', (e) => {
      const t = e.changedTouches && e.changedTouches[0];
      finishSwipe(t ? t.clientX : startX);
    }, { passive: true });
    vc.addEventListener('touchcancel', () => finishSwipe(startX), { passive: true });
  })();

  window.addEventListener('popstate', () => {
    const path = stripLangPrefix(window.location.pathname || '/');
    const roomMatch = path.match(/^\/room\/([A-Za-z0-9_-]+)/i);
    const params = new URLSearchParams(window.location.search);
    const qRoom = params.get('room');
    const code = (roomMatch && roomMatch[1]) || qRoom;
    if (code) {
      if (state.room && String(state.room.code || '').toLowerCase() === String(code).toLowerCase()) {
        switchView('room', { updateHistory: false });
      } else if (state.user) {
        joinRoomByCode(code);
      }
      return;
    }
    const nextView = path === '/rooms' ? 'rooms'
      : (path === '/friends' ? 'friends'
        : (path === '/saved' ? 'saved'
          : (path === '/notifications' ? 'notifications' : 'explore')));
    if (state.currentView === 'room' && state.room) {
      leaveRoom({ targetView: nextView, updateHistory: false });
      return;
    }
    switchView(nextView, { updateHistory: false });
  });

  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextView = btn.dataset.view;
      if (state.currentView === 'room' && state.room && nextView !== 'room') {
        // If user is alone in the room, leaving to another tab closes the empty room immediately
        const viewerCount = Array.isArray(state.room.participants) ? state.room.participants.length : 1;
        if (viewerCount <= 1) {
          leaveRoom({ targetView: nextView });
          return;
        }
      }
      switchView(nextView);
    });
  });

  document.querySelectorAll('[data-goto]').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  // Interactive Easter Egg on Brand Logo (#brandLogo)
  let brandClickCombo = 0;
  let brandComboResetTimer = null;
  const easterSecretQuotes = [
    'Секретный режим oulo активирован — запущен рандомный топ-фильм!',
    'Пасхалка найдена! Включаем случайный шедевр на вечер...',
    'oulo OVERDRIVE: выбираем для вас лучший фильм из каталога!',
    'Магия кино активирована — ловите случайную рекомендацию!'
  ];

  function playBrandEasterSound(stage = 1) {
    if (!state.soundEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const now = ctx.currentTime;
      const notes = stage >= 5
        ? [523.25, 659.25, 783.99, 1046.5] // C5 - E5 - G5 - C6 chord arpeggio
        : [587.33 + stage * 70, 880 + stage * 90];
      notes.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = stage >= 5 ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, now + i * 0.055);
        gain.gain.setValueAtTime(0.08, now + i * 0.055);
        gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.055 + 0.28);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + i * 0.055);
        osc.stop(now + i * 0.055 + 0.3);
      });
      setTimeout(() => ctx.close().catch(() => {}), 800);
    } catch {}
  }

  function spawnBrandParticles(originEl, count = 14, spread = 65) {
    if (!originEl) return;
    const rect = originEl.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    for (let i = 0; i < count; i++) {
      const p = document.createElement('div');
      p.className = 'oulo-easter-particle';
      const isGreen = i % 3 !== 0;
      const size = Math.round(4 + Math.random() * 5);
      const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.4;
      const dist = spread * (0.45 + Math.random() * 0.75);
      const tx = Math.round(Math.cos(angle) * dist);
      const ty = Math.round(Math.sin(angle) * dist);
      p.style.width = `${size}px`;
      p.style.height = `${size}px`;
      p.style.left = `${cx - size / 2}px`;
      p.style.top = `${cy - size / 2}px`;
      p.style.background = isGreen ? '#00e676' : '#ffffff';
      p.style.boxShadow = isGreen ? '0 0 10px #00e676' : '0 0 8px #ffffff';
      p.style.setProperty('--tx', `${tx}px`);
      p.style.setProperty('--ty', `${ty}px`);
      p.style.setProperty('--dur', `${500 + Math.round(Math.random() * 350)}ms`);
      document.body.appendChild(p);
      setTimeout(() => p.remove(), 900);
    }
  }

  $('brandLogo').addEventListener('click', () => {
    switchView('explore');
    const brand = $('brandLogo');
    const icon = brand?.querySelector('.brand-icon') || brand;
    brandClickCombo++;
    clearTimeout(brandComboResetTimer);
    brandComboResetTimer = setTimeout(() => {
      brandClickCombo = 0;
    }, 1800);

    if (brand) {
      brand.classList.remove('easter-spin');
      void brand.offsetWidth;
      brand.classList.add('easter-spin');
    }

    if (brandClickCombo >= 5) {
      brandClickCombo = 0;
      spawnBrandParticles(icon, 36, 130);
      playBrandEasterSound(5);
      if (brand) {
        brand.classList.add('easter-overdrive');
        setTimeout(() => brand.classList.remove('easter-overdrive'), 2600);
      }
      try { localStorage.setItem('oulo_easter_unlocked', '1'); } catch {}
      if (state.user) {
        api('/api/user/easter-unlock', { method: 'POST' }).catch(() => {});
      }
      const msg = easterSecretQuotes[Math.floor(Math.random() * easterSecretQuotes.length)];
      showToast(msg);
      // Pick a surprise cult masterpiece from the secret smart collection!
      api(`/api/catalog/feed?category=smart_secret&page=1&lang=${OULO_LANG}`).then(d => {
        const list = (d?.results || []).filter(m => m && !m.is_upcoming);
        if (list.length > 0) {
          const pick = list[Math.floor(Math.random() * list.length)];
          openMovieModal(pick);
        }
      }).catch(() => {
        const cards = Array.from(document.querySelectorAll('#catalogGrid .poster-card'));
        if (cards.length > 0) cards[Math.floor(Math.random() * cards.length)].click();
      });
    } else {
      spawnBrandParticles(icon, 12 + brandClickCombo * 4, 55 + brandClickCombo * 12);
      playBrandEasterSound(brandClickCombo);
      if (brandClickCombo === 3) {
        showToast('Ещё 2 нажатия до секретной пасхалки oulo...');
      }
    }
  });
  $('returnToRoomBtn').addEventListener('click', () => switchView('room'));

  // Modal open/close helpers with A11y focus management & focus trap
  let lastFocusedBeforeModal = null;
  function openModal(id) {
    const el = $(id);
    if (!el) return;
    if (!document.querySelector('.modal-backdrop:not(.hidden)')) {
      lastFocusedBeforeModal = document.activeElement;
    }
    el.classList.remove('hidden');
    if (id === 'movieModal') document.body.classList.add('movie-showcase-open');
    const pickModalInitialFocus = () => {
      const preferredSelectors = id === 'movieModal'
        ? [
            '#modalPlayInCurrentRoomBtn',
            '#modalStartPublicRoomBtn',
            '#modalStartPrivateRoomBtn',
            '.movie-cta-main',
            'button:not(.modal-close):not([disabled])',
            '.modal-close'
          ]
        : [
            '.btn.primary:not([disabled])',
            'input:not([type="hidden"]):not([disabled])',
            'button:not(.modal-close):not([disabled])',
            '[tabindex]:not([tabindex="-1"])',
            '.modal-close'
          ];
      for (const sel of preferredSelectors) {
        const candidates = el.querySelectorAll(sel);
        for (const c of candidates) {
          if (typeof isElemVisible === 'function' ? isElemVisible(c) : (!c.classList.contains('hidden') && !c.closest('.hidden') && c.offsetParent !== null)) {
            return c;
          }
        }
      }
      return el.querySelector('input:not([type="hidden"]):not([disabled]), button:not([disabled]), [tabindex]:not([tabindex="-1"])');
    };
    setTimeout(() => {
      const target = pickModalInitialFocus();
      if (!target) return;
      if (state.tvMode && typeof setTvFocusedElement === 'function') {
        setTvFocusedElement(target, { scroll: true });
        setTimeout(() => {
          if (typeof syncTvFocusBox === 'function') syncTvFocusBox(target);
        }, 120);
      } else {
        try { target.focus(); } catch {}
      }
    }, 35);
  }
  function closeModal(id) {
    const el = $(id);
    if (el) el.classList.add('hidden');
    if (id === 'movieModal') {
      document.body.classList.remove('movie-showcase-open');
      if (typeof stopModalTrailer === 'function') stopModalTrailer();
    }
    const stillOpen = document.querySelectorAll('.modal-backdrop:not(.hidden)');
    if (stillOpen.length > 0 && state.tvMode && typeof ensureTvFocus === 'function') {
      setTimeout(() => ensureTvFocus(), 40);
      return;
    }
    if (!stillOpen.length && lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
      const prev = lastFocusedBeforeModal;
      lastFocusedBeforeModal = null;
      if (state.tvMode && typeof setTvFocusedElement === 'function') {
        if (typeof isElemVisible === 'function' && isElemVisible(prev)) {
          setTvFocusedElement(prev, { scroll: true });
        } else if (typeof ensureTvFocus === 'function') {
          ensureTvFocus();
        }
      } else {
        try { prev.focus(); } catch {}
      }
    } else if (!stillOpen.length && state.tvMode && typeof ensureTvFocus === 'function') {
      setTimeout(() => ensureTvFocus(), 40);
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
    if (!openModals.length) return;
    const activeModal = openModals[openModals.length - 1];
    const focusables = Array.from(activeModal.querySelectorAll('button:not([disabled]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(el => el.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  // Universal Smart TV & Keyboard Select / OK key detector
  // Handles Samsung Tizen (13, 29443), LG webOS (13, 10182), Android TV / Fire TV (23, 66), and desktop
  function isTvSelectKey(e) {
    if (!e) return false;
    const k = e.key;
    const c = e.keyCode || e.which;
    return (
      k === 'Enter' ||
      k === ' ' ||
      k === 'Spacebar' ||
      k === 'Select' ||
      k === 'OK' ||
      k === 'Accept' ||
      c === 13 ||       // Enter
      c === 32 ||       // Space
      c === 23 ||       // Android TV KEYCODE_DPAD_CENTER
      c === 66 ||       // Android KEYCODE_ENTER
      c === 29443 ||    // Samsung Tizen Enter / OK
      c === 10182 ||    // LG webOS Select
      c === 1536 ||     // LG webOS Wheel Click
      c === 1537 ||     // LG webOS Wheel Click Alt
      c === 10252       // Smart TV OK
    );
  }

  // Modal close handlers
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal(backdrop.id);
    });
  });

  // ================= AUTH & PROFILE =================
  let authMode = 'login';
  let pendingAvatarUrl = null; // null = unchanged, '' = removed, 'data:image/...' = new photo
  let pendingBannerUrl = null; // null = unchanged, '' = removed, 'data:image/...' = new banner

  const PROFILE_PREFS_KEY = 'oulo_profile_prefs';
  const ACCENT_THEME_KEY = 'oulo_accent_theme';
  const CUSTOM_CURSOR_KEY = 'oulo_custom_cursor';

  const ACCENT_THEMES = {
    emerald: { accent: '#22C55E', hover: '#16A34A', on: '#052E16', rgb: '34, 197, 94', focus: '#34D399' },
    crimson: { accent: '#EF4444', hover: '#DC2626', on: '#FFFFFF', rgb: '239, 68, 68', focus: '#F87171' },
    amber:   { accent: '#F59E0B', hover: '#D97706', on: '#1C1104', rgb: '245, 158, 11', focus: '#FBBF24' },
    cyan:    { accent: '#38BDF8', hover: '#0EA5E9', on: '#041C2C', rgb: '56, 189, 248', focus: '#7DD3FC' },
    violet:  { accent: '#A855F7', hover: '#9333EA', on: '#FFFFFF', rgb: '168, 85, 247', focus: '#C084FC' },
    rose:    { accent: '#F43F5E', hover: '#E11D48', on: '#FFFFFF', rgb: '244, 63, 94', focus: '#FB7185' }
  };

  const BANNER_PRESET_KEYS = ['adaptive', 'obsidian', 'emerald', 'crimson', 'cyber', 'gold', 'aurora', 'midnight', 'custom'];

  const MOOD_META = {
    watching: { emoji: '', label: 'Смотрю кино' },
    open:     { emoji: '', label: 'Жду компанию' },
    chill:    { emoji: '', label: 'На чиле' },
    popcorn:  { emoji: '', label: 'Марафон' },
    dnd:      { emoji: '', label: 'Не беспокоить' }
  };

  function loadLocalProfilePrefs() {
    try {
      const raw = localStorage.getItem(PROFILE_PREFS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveLocalProfilePrefs(patch) {
    try {
      const next = { ...loadLocalProfilePrefs(), ...(patch || {}) };
      localStorage.setItem(PROFILE_PREFS_KEY, JSON.stringify(next));
      return next;
    } catch {
      return patch || {};
    }
  }

  const NAME_STYLE_KEYS = ['default', 'gradient', 'glow', 'gold', 'mono'];
  const CARD_STYLE_KEYS = ['obsidian', 'holo', 'foil', 'liquid', 'pearl', 'cosmos', 'gold', 'aurora', 'minimal', 'prism', 'neon', 'cinema', 'glass'];
  const CARD_MATERIAL_LABELS = {
    obsidian: 'Обсидиан',
    holo: 'Голограмма',
    foil: 'Фольга',
    liquid: 'Жидкий хром',
    pearl: 'Перламутр',
    cosmos: 'Космос',
    gold: 'Золото',
    aurora: 'Аврора',
    minimal: 'Монолит'
  };
  const BANNER_POS_KEYS = ['top', 'center', 'bottom'];
  const BANNER_OVERLAY_KEYS = ['soft', 'medium', 'dark'];

  function hashString32(str) {
    let h = 2166136261 >>> 0;
    const s = String(str || 'oulo');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function resolveUserPassCode(u) {
    if (u && typeof u.passCode === 'string' && /^OULO-[0-9A-F]{4}-[0-9A-F]{4}$/i.test(u.passCode)) {
      return u.passCode.toUpperCase();
    }
    const seed = String((u && (u.id || u.username)) || 'guest');
    const h1 = hashString32(`oulo-a:${seed}`).toString(16).toUpperCase().padStart(8, '0');
    return `OULO-${h1.slice(0, 4)}-${h1.slice(4, 8)}`;
  }

  function buildUniqueSigilSvg(seed) {
    const h1 = hashString32(`sig1:${seed}`);
    const h2 = hashString32(`sig2:${seed}`);
    const rects = [];
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 3; x++) {
        const bit = ((y * 3 + x) < 16) ? ((h1 >>> (y * 3 + x)) & 1) : ((h2 >>> ((y * 3 + x) - 16)) & 1);
        const on = bit === 1 || (x === 2 && y === 2);
        if (!on) continue;
        const opacity = (x === 2 && y === 2) ? '1' : (((h2 >>> (y + x)) & 1) ? '0.92' : '0.6');
        rects.push(`<rect x="${x * 12 + 2}" y="${y * 12 + 2}" width="9" height="9" rx="2.2" fill="currentColor" opacity="${opacity}"/>`);
        if (x < 2) {
          rects.push(`<rect x="${(4 - x) * 12 + 2}" y="${y * 12 + 2}" width="9" height="9" rx="2.2" fill="currentColor" opacity="${opacity}"/>`);
        }
      }
    }
    return `<svg viewBox="0 0 62 62" fill="none" xmlns="http://www.w3.org/2000/svg">${rects.join('')}</svg>`;
  }

  function buildUniqueBarcodeSvg(seed) {
    let stateHash = hashString32(`bar:${seed}`);
    const bars = [];
    let x = 2;
    while (x < 296) {
      stateHash = (Math.imul(stateHash, 1664525) + 1013904223) >>> 0;
      const w = (stateHash % 3) + 1.5;
      const gap = ((stateHash >>> 4) % 3) + 2;
      const op = ((stateHash >>> 8) % 2 === 0) ? '0.9' : '0.52';
      bars.push(`<rect x="${x.toFixed(1)}" y="1" width="${w.toFixed(1)}" height="22" rx="0.6" fill="currentColor" opacity="${op}"/>`);
      x += w + gap;
    }
    return `<svg viewBox="0 0 300 24" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">${bars.join('')}</svg>`;
  }

  function populatePassBack(prefix, u, cardStyle, cinemaTag = '') {
    const isUc = prefix === 'uc';
    const code = resolveUserPassCode(u);
    const seed = String((u && (u.id || u.username)) || code);
    const codeEl = $(isUc ? 'ucPassCode' : 'profilePassCode');
    const matEl = $(isUc ? 'ucBackMaterialTag' : 'profileBackMaterialTag');
    const idEl = $(isUc ? 'ucBackIdentity' : 'profileBackIdentity');
    const yearEl = $(isUc ? 'ucBackSerialYear' : 'profileBackSerialYear');
    const sigilEl = $(isUc ? 'ucPassSigil' : 'profilePassSigil');
    const barEl = $(isUc ? 'ucPassBarcode' : 'profilePassBarcode');
    if (codeEl) codeEl.textContent = code;
    if (matEl) matEl.textContent = (CARD_MATERIAL_LABELS[cardStyle] || 'Обсидиан').toUpperCase();
    if (idEl) {
      const handle = `@${(u && u.username) || 'user'}`;
      idEl.textContent = cinemaTag ? `${handle} · ${cinemaTag}` : handle;
    }
    if (yearEl) {
      const yr = u && u.createdAt ? new Date(u.createdAt).getFullYear() : new Date().getFullYear();
      yearEl.textContent = `EST. ${yr || 2026}`;
    }
    if (sigilEl && sigilEl.dataset.seed !== seed) {
      sigilEl.dataset.seed = seed;
      sigilEl.innerHTML = buildUniqueSigilSvg(seed);
    }
    if (barEl && barEl.dataset.seed !== seed) {
      barEl.dataset.seed = seed;
      barEl.innerHTML = buildUniqueBarcodeSvg(seed);
    }
  }

  // Shared Mobile Gyroscope Engine (iOS 13+ Safari/Chrome permission gate + Android auto-tilt + screen-orientation aware)
  const ouloGyro = (() => {
    const subscribers = new Set();
    let permissionState = 'unknown'; // 'unknown' | 'granted' | 'denied' | 'auto' | 'unsupported'
    let listening = false;
    let hasReading = false;
    let baseLR = null;
    let baseFB = null;
    let pendingRequest = null;

    const hasDeviceOrientation = () => typeof window !== 'undefined' && typeof window.DeviceOrientationEvent !== 'undefined';
    const isMobileOrTouch = () => (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || ''))
      || (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    const needsIosPermission = () => isMobileOrTouch() && hasDeviceOrientation() && typeof window.DeviceOrientationEvent.requestPermission === 'function';

    const syncButtons = () => {
      const showBtn = needsIosPermission() && permissionState === 'unknown' && !hasReading;
      document.querySelectorAll('.pass-gyro-btn').forEach((btn) => {
        btn.classList.toggle('hidden', !showBtn);
      });
    };

    const getScreenAngle = () => {
      if (typeof screen !== 'undefined' && screen.orientation && typeof screen.orientation.angle === 'number') {
        return ((screen.orientation.angle % 360) + 360) % 360;
      }
      if (typeof window !== 'undefined' && typeof window.orientation === 'number') {
        return ((window.orientation % 360) + 360) % 360;
      }
      return 0;
    };

    const extractScreenTilt = (beta, gamma) => {
      const a = getScreenAngle();
      if (a === 90) return { lr: beta, fb: -gamma };
      if (a === 270) return { lr: -beta, fb: gamma };
      if (a === 180) return { lr: -gamma, fb: -beta };
      return { lr: gamma, fb: beta };
    };

    const angleDelta = (cur, base) => {
      let d = cur - base;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      return d;
    };

    const recalibrate = () => {
      baseLR = null;
      baseFB = null;
    };

    const onDeviceOrientation = (ev) => {
      if (typeof ev.beta !== 'number' || typeof ev.gamma !== 'number' || !Number.isFinite(ev.beta) || !Number.isFinite(ev.gamma)) return;

      // Only compute while at least one profile card scene is actually visible (0 battery cost otherwise)
      const visibleSubs = [];
      subscribers.forEach((sub) => {
        if (sub.isVisible()) visibleSubs.push(sub);
      });
      if (!visibleSubs.length) {
        recalibrate();
        return;
      }

      if (!hasReading) {
        hasReading = true;
        if (permissionState === 'unknown') permissionState = 'auto';
        syncButtons();
      }

      const { lr, fb } = extractScreenTilt(ev.beta, ev.gamma);
      if (baseLR === null || baseFB === null) {
        baseLR = lr;
        baseFB = fb;
      }

      const dLR = angleDelta(lr, baseLR);
      const dFB = angleDelta(fb, baseFB);

      // Gentle adaptive resting-angle drift so changing posture naturally re-centers without freezing tilt
      baseLR += dLR * 0.0045;
      baseFB += dFB * 0.0045;

      // Full silky optical sweep within a comfortable +/-23 deg wrist tilt
      const normX = Math.max(0.02, Math.min(0.98, 0.5 + dLR / 46));
      const normY = Math.max(0.02, Math.min(0.98, 0.5 + dFB / 46));

      for (let i = 0; i < visibleSubs.length; i++) {
        visibleSubs[i].onGyro(normX, normY);
      }
    };

    const startListening = () => {
      if (listening || !hasDeviceOrientation()) return;
      listening = true;
      window.addEventListener('deviceorientation', onDeviceOrientation, { passive: true });
      window.addEventListener('orientationchange', recalibrate, { passive: true });
    };

    // Must be called synchronously inside a direct click/touchend gesture on iOS 13+!
    const requestPermission = (silent = false) => {
      if (!hasDeviceOrientation()) {
        permissionState = 'unsupported';
        syncButtons();
        return Promise.resolve('unsupported');
      }
      if (!needsIosPermission()) {
        permissionState = 'auto';
        startListening();
        syncButtons();
        return Promise.resolve('granted');
      }
      if (permissionState === 'granted') {
        startListening();
        syncButtons();
        return Promise.resolve('granted');
      }
      if (pendingRequest) return pendingRequest;

      try {
        // Call requestPermission synchronously inside the user gesture!
        const req = window.DeviceOrientationEvent.requestPermission();
        pendingRequest = Promise.resolve(req).then((res) => {
          pendingRequest = null;
          if (res === 'granted') {
            permissionState = 'granted';
            recalibrate();
            startListening();
            syncButtons();
            return 'granted';
          }
          permissionState = 'denied';
          syncButtons();
          if (!silent) showToast('Гироскоп отклонён — проведите пальцем по карте');
          return 'denied';
        }).catch(() => {
          pendingRequest = null;
          permissionState = 'denied';
          syncButtons();
          if (!silent) showToast('Для гироскопа на iPhone нужен HTTPS');
          return 'denied';
        });
        return pendingRequest;
      } catch {
        permissionState = 'denied';
        syncButtons();
        return Promise.resolve('denied');
      }
    };

    const subscribe = (sub) => {
      subscribers.add(sub);
      if (hasDeviceOrientation() && !needsIosPermission()) {
        startListening();
      }
      syncButtons();
    };

    return {
      subscribe,
      requestPermission,
      recalibrate,
      needsIosPermission,
      syncButtons,
      getState: () => permissionState
    };
  })();

  function bindInteractivePassScene(sceneId, flipFrontId, flipBackId, copyBtnId, codeElId) {
    const scene = $(sceneId);
    if (!scene || scene.dataset.passBound === '1') return;
    scene.dataset.passBound = '1';

    const toggleFlip = (forceState) => {
      const next = typeof forceState === 'boolean' ? forceState : !scene.classList.contains('is-flipped');
      scene.classList.toggle('is-flipped', next);
      scene.classList.remove('is-tilting');
      scene.style.setProperty('--tilt-x', '0deg');
      scene.style.setProperty('--tilt-y', '0deg');
      ouloGyro.recalibrate();
    };
    $(flipFrontId)?.addEventListener('click', (e) => { e.stopPropagation(); toggleFlip(true); });
    $(flipBackId)?.addEventListener('click', (e) => { e.stopPropagation(); toggleFlip(false); });
    $(copyBtnId)?.addEventListener('click', (e) => {
      e.stopPropagation();
      const val = ($(codeElId)?.textContent || '').trim();
      if (!val) return;
      copyTextSafe(val).catch(() => {});
      showToast(`Код пропуска скопирован: ${val}`);
    });

    // Dedicated iOS 3D gyro activation button inside the card header (auto-hidden on desktop & once active)
    const gyroBtn = scene.querySelector('.pass-gyro-btn');
    gyroBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      ouloGyro.requestPermission(false);
    });

    // Silky spring-damped pointer + mobile gyroscope physics + dynamic SVG fePointLight
    let cachedRect = null;
    let springRaf = 0;
    let isHovering = false;
    let touchActive = false;
    let gyroEngaged = false;
    let touchCooldownUntil = 0;
    let flipLockUntil = 0;
    let targetX = 0.34;
    let targetY = 0.26;
    let targetOp = 0.32;
    let curX = 0.34;
    let curY = 0.26;
    let curOp = 0.32;

    const foilLight = $('ouloFoilPointLight');
    const metalLight = $('ouloMetalPointLight');
    const cosmosLight = $('ouloCosmosPointLight');

    const isSceneVisible = () => {
      const modal = scene.closest('.modal-backdrop');
      if (modal && modal.classList.contains('hidden')) return false;
      const tab = scene.closest('.pfolder-content');
      if (tab && !tab.classList.contains('active')) return false;
      const authView = scene.closest('#authProfileView');
      if (authView && authView.classList.contains('hidden')) return false;
      return scene.offsetParent !== null;
    };

    const applyOpticalFrame = () => {
      const hoverWeight = Math.max(0, Math.min(1, (curOp - 0.32) / 0.68));
      const dx = curX - 0.5;
      const dy = curY - 0.5;
      const pfc = Math.min(1, Math.hypot(dx * 2, dy * 2));
      const flippedSign = scene.classList.contains('is-flipped') ? -1 : 1;
      const tiltX = (-dy * 20 * hoverWeight);
      const tiltY = (dx * 24 * hoverWeight * flippedSign);

      // Fixed overhead studio key-light physics: tilting the card reflects light at the INVERSE/angled vector,
      // NOT as a flashlight glued to the cursor tip!
      const reflectX = Math.max(0.06, Math.min(0.94, 0.5 - dx * 0.94));
      const reflectY = Math.max(0.05, Math.min(0.88, 0.24 - dy * 0.62));
      const sheenAngle = 118 + dx * 32 - dy * 14;
      const sheenPos = Math.max(2, Math.min(98, 50 - dx * 98 - dy * 20));
      const bgXPct = (28 + reflectX * 44).toFixed(2);
      const bgYPct = (22 + reflectY * 56).toFixed(2);

      scene.style.setProperty('--pointer-x', `${(curX * 100).toFixed(2)}%`);
      scene.style.setProperty('--pointer-y', `${(curY * 100).toFixed(2)}%`);
      scene.style.setProperty('--light-x', `${(reflectX * 100).toFixed(2)}%`);
      scene.style.setProperty('--light-y', `${(reflectY * 100).toFixed(2)}%`);
      scene.style.setProperty('--sheen-angle', `${sheenAngle.toFixed(1)}deg`);
      scene.style.setProperty('--sheen-pos', `${sheenPos.toFixed(2)}%`);
      scene.style.setProperty('--bg-x', `${bgXPct}%`);
      scene.style.setProperty('--bg-y', `${bgYPct}%`);
      scene.style.setProperty('--pfc', pfc.toFixed(3));
      scene.style.setProperty('--card-opacity', curOp.toFixed(3));
      if (Date.now() > flipLockUntil) {
        scene.style.setProperty('--tilt-x', `${tiltX.toFixed(2)}deg`);
        scene.style.setProperty('--tilt-y', `${tiltY.toFixed(2)}deg`);
      }

      // Position overhead SVG fePointLight along the reflected ceiling-light arc (separate from cursor!)
      const rw = (cachedRect && cachedRect.width) ? cachedRect.width : 420;
      const rh = (cachedRect && cachedRect.height) ? cachedRect.height : 280;
      const lx = (reflectX * rw).toFixed(1);
      const ly = (reflectY * rh).toFixed(1);
      const lz = (240 + (1 - pfc) * 70).toFixed(1);
      if (foilLight) { foilLight.setAttribute('x', lx); foilLight.setAttribute('y', ly); foilLight.setAttribute('z', lz); }
      if (metalLight) { metalLight.setAttribute('x', lx); metalLight.setAttribute('y', ly); metalLight.setAttribute('z', lz); }
      if (cosmosLight) { cosmosLight.setAttribute('x', lx); cosmosLight.setAttribute('y', ly); cosmosLight.setAttribute('z', (165 + (1 - pfc) * 50).toFixed(1)); }
    };

    const stepSpring = () => {
      springRaf = 0;
      const activeControl = isHovering || touchActive || gyroEngaged;
      const ease = isHovering || touchActive ? 0.16 : (gyroEngaged ? 0.14 : 0.09);
      curX += (targetX - curX) * ease;
      curY += (targetY - curY) * ease;
      curOp += (targetOp - curOp) * ease;
      applyOpticalFrame();

      const settled = Math.abs(targetX - curX) < 0.0015
        && Math.abs(targetY - curY) < 0.0015
        && Math.abs(targetOp - curOp) < 0.004;
      if (!settled) {
        springRaf = requestAnimationFrame(stepSpring);
      } else {
        curX = targetX;
        curY = targetY;
        curOp = targetOp;
        applyOpticalFrame();
        if (!activeControl) scene.classList.remove('is-tilting');
      }
    };

    const kickSpring = () => {
      if (!springRaf) springRaf = requestAnimationFrame(stepSpring);
    };

    // Pause tilt cleanly during 0.62s 3D flip spin so flip stays razor-smooth
    const origFlipFront = $(flipFrontId);
    const origFlipBack = $(flipBackId);
    const lockDuringFlip = () => {
      flipLockUntil = Date.now() + 650;
      scene.classList.remove('is-tilting');
      scene.style.setProperty('--tilt-x', '0deg');
      scene.style.setProperty('--tilt-y', '0deg');
    };
    origFlipFront?.addEventListener('click', lockDuringFlip, { capture: true });
    origFlipBack?.addEventListener('click', lockDuringFlip, { capture: true });

    // Subscribe to shared mobile gyroscope (Android auto-starts; iOS activates on 3D button or card tap)
    ouloGyro.subscribe({
      isVisible: isSceneVisible,
      onGyro: (gx, gy) => {
        if (isHovering || touchActive || Date.now() < touchCooldownUntil) return;
        if (!cachedRect || !cachedRect.width) cachedRect = scene.getBoundingClientRect();
        gyroEngaged = true;
        targetX = gx;
        targetY = gy;
        targetOp = 0.96;
        if (Date.now() > flipLockUntil) scene.classList.add('is-tilting');
        kickSpring();
      }
    });

    // Tapping anywhere on the card surface on iPhone also prompts iOS gyro permission cleanly
    scene.addEventListener('click', (e) => {
      if (!ouloGyro.needsIosPermission() || ouloGyro.getState() !== 'unknown') return;
      if (e.target && e.target.closest('button, a, input, .profile-avatar-wrap, .cinema-ticket-minimal')) return;
      ouloGyro.requestPermission(false);
    });

    // Desktop mouse hover physics
    scene.addEventListener('pointerenter', (e) => {
      if (e.pointerType === 'touch') return;
      cachedRect = scene.getBoundingClientRect();
      isHovering = true;
      gyroEngaged = false;
      targetOp = 1;
      if (Date.now() > flipLockUntil) scene.classList.add('is-tilting');
      kickSpring();
    }, { passive: true });
    scene.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      if (!cachedRect) cachedRect = scene.getBoundingClientRect();
      isHovering = true;
      gyroEngaged = false;
      targetOp = 1;
      if (Date.now() > flipLockUntil) scene.classList.add('is-tilting');
      targetX = Math.max(0, Math.min(1, (e.clientX - cachedRect.left) / (cachedRect.width || 1)));
      targetY = Math.max(0, Math.min(1, (e.clientY - cachedRect.top) / (cachedRect.height || 1)));
      kickSpring();
    }, { passive: true });
    scene.addEventListener('pointerleave', () => {
      isHovering = false;
      cachedRect = null;
      if (!gyroEngaged) {
        targetX = 0.34;
        targetY = 0.26;
        targetOp = 0.32;
      }
      kickSpring();
    }, { passive: true });

    // Passive mobile touch-scrub fallback (never blocks modal scrolling!)
    const updateFromTouch = (touch) => {
      if (!touch) return;
      if (!cachedRect || !cachedRect.width) cachedRect = scene.getBoundingClientRect();
      targetX = Math.max(0, Math.min(1, (touch.clientX - cachedRect.left) / (cachedRect.width || 1)));
      targetY = Math.max(0, Math.min(1, (touch.clientY - cachedRect.top) / (cachedRect.height || 1)));
      targetOp = 1;
      if (Date.now() > flipLockUntil) scene.classList.add('is-tilting');
      kickSpring();
    };
    scene.addEventListener('touchstart', (e) => {
      if (!e.touches || !e.touches.length) return;
      cachedRect = scene.getBoundingClientRect();
      touchActive = true;
      touchCooldownUntil = Date.now() + 900;
      updateFromTouch(e.touches[0]);
    }, { passive: true });
    scene.addEventListener('touchmove', (e) => {
      if (!e.touches || !e.touches.length) return;
      touchActive = true;
      touchCooldownUntil = Date.now() + 900;
      updateFromTouch(e.touches[0]);
    }, { passive: true });
    const endTouch = () => {
      if (!touchActive) return;
      touchActive = false;
      touchCooldownUntil = Date.now() + 350;
      cachedRect = null;
      if (!gyroEngaged) {
        targetX = 0.34;
        targetY = 0.26;
        targetOp = 0.32;
        kickSpring();
      }
    };
    scene.addEventListener('touchend', endTouch, { passive: true });
    scene.addEventListener('touchcancel', endTouch, { passive: true });
  }

  function formatSocialHref(raw) {
    const s = String(raw || '').trim();
    if (!s || /^(?:javascript|data|vbscript|file):/i.test(s)) return '';
    if (/^@[a-zA-Z0-9_.-]{2,32}$/.test(s)) return `https://t.me/${encodeURIComponent(s.slice(1))}`;
    if (/^https?:\/\//i.test(s)) return s;
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$)/i.test(s)) return `https://${s}`;
    return '';
  }

  function hexToRgbTuple(hex) {
    const clean = String(hex || '').trim().replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) return [0, 230, 118];
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16)
    ];
  }

  function rgbToHsl(r, g, b) {
    const rn = r / 255, gn = g / 255, bn = b / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    let h = 0, s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h /= 6;
    }
    return [h * 360, s * 100, l * 100];
  }

  function hslToHex(h, s, l) {
    const hh = ((h % 360) + 360) % 360;
    const ss = Math.max(0, Math.min(100, s)) / 100;
    const ll = Math.max(0, Math.min(100, l)) / 100;
    const c = (1 - Math.abs(2 * ll - 1)) * ss;
    const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
    const m = ll - c / 2;
    let r = 0, g = 0, b = 0;
    if (hh < 60) { r = c; g = x; }
    else if (hh < 120) { r = x; g = c; }
    else if (hh < 180) { g = c; b = x; }
    else if (hh < 240) { g = x; b = c; }
    else if (hh < 300) { r = x; b = c; }
    else { r = c; b = x; }
    const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  function computeProfilePalette(hex) {
    const safe = /^#[0-9a-f]{6}$/i.test(String(hex || '').trim()) ? String(hex).trim() : '#00e676';
    const [r, g, b] = hexToRgbTuple(safe);
    const [h, s, l] = rgbToHsl(r, g, b);
    const isNeutral = s < 14;
    const hi = isNeutral ? '#f8fafc' : hslToHex(h + 22, Math.min(96, Math.max(58, s + 8)), Math.min(84, Math.max(66, l + 18)));
    const lo = isNeutral ? '#1e293b' : hslToHex(h - 26, Math.min(92, Math.max(48, s + 5)), Math.max(18, Math.min(36, l - 22)));
    const mid = (isNeutral && l < 24) ? '#64748b' : safe;
    const [mr, mg, mb] = hexToRgbTuple(mid);
    return { color: mid, rgb: `${mr}, ${mg}, ${mb}`, hi, lo };
  }

  function applyProfileChromaticVars(el, hex) {
    if (!el) return;
    const pal = computeProfilePalette(hex);
    el.style.setProperty('--profile-color', pal.color);
    el.style.setProperty('--profile-color-rgb', pal.rgb);
    el.style.setProperty('--profile-color-hi', pal.hi);
    el.style.setProperty('--profile-color-lo', pal.lo);
    el.style.setProperty('--profile-accent', pal.color);
  }

  function normalizeFavMovieObj(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = String(raw.title || raw.name || '').trim().slice(0, 60);
    if (!title) return null;
    const ratingVal = raw.rating !== undefined && raw.rating !== '' ? raw.rating : raw.vote_average;
    const ratingNum = Number(ratingVal);
    return {
      id: String(raw.id || '').trim().slice(0, 40),
      type: raw.type === 'tv' || raw.media_type === 'tv' || raw.serial === 1 ? 'tv' : 'movie',
      title,
      year: String(raw.year || (raw.release_date || raw.first_air_date || '').slice(0, 4) || '').replace(/[^0-9]/g, '').slice(0, 4),
      rating: Number.isFinite(ratingNum) && ratingNum > 0 && ratingNum <= 10 ? ratingNum.toFixed(1) : '',
      poster: String(raw.poster || raw.poster_hq || '').trim(),
      backdrop: String(raw.backdrop || '').trim()
    };
  }

  function getMergedUserPrefs(u) {
    const local = loadLocalProfilePrefs();
    const src = u || {};
    return {
      bannerPreset: BANNER_PRESET_KEYS.includes(src.bannerPreset) ? src.bannerPreset : (BANNER_PRESET_KEYS.includes(local.bannerPreset) ? local.bannerPreset : 'adaptive'),
      bannerUrl: typeof src.bannerUrl === 'string' ? src.bannerUrl : (typeof local.bannerUrl === 'string' ? local.bannerUrl : ''),
      bannerPosition: BANNER_POS_KEYS.includes(src.bannerPosition) ? src.bannerPosition : (BANNER_POS_KEYS.includes(local.bannerPosition) ? local.bannerPosition : 'center'),
      bannerOverlay: BANNER_OVERLAY_KEYS.includes(src.bannerOverlay) ? src.bannerOverlay : (BANNER_OVERLAY_KEYS.includes(local.bannerOverlay) ? local.bannerOverlay : 'medium'),
      avatarFrame: AVATAR_FRAME_KEYS.includes(src.avatarFrame) ? src.avatarFrame : (AVATAR_FRAME_KEYS.includes(local.avatarFrame) ? local.avatarFrame : 'none'),
      nameStyle: NAME_STYLE_KEYS.includes(src.nameStyle) ? src.nameStyle : (NAME_STYLE_KEYS.includes(local.nameStyle) ? local.nameStyle : 'gradient'),
      cardStyle: CARD_STYLE_KEYS.includes(src.cardStyle) ? src.cardStyle : (CARD_STYLE_KEYS.includes(local.cardStyle) ? local.cardStyle : 'obsidian'),
      moodStatus: (src.moodStatus !== undefined && src.moodStatus !== null) ? String(src.moodStatus) : (local.moodStatus || ''),
      statusText: (src.statusText !== undefined && src.statusText !== null) ? String(src.statusText) : (local.statusText || ''),
      location: (src.location !== undefined && src.location !== null) ? String(src.location) : (local.location || ''),
      socialLink: (src.socialLink !== undefined && src.socialLink !== null) ? String(src.socialLink) : (local.socialLink || ''),
      favoriteTitle: (src.favoriteTitle !== undefined && src.favoriteTitle !== null) ? String(src.favoriteTitle) : (local.favoriteTitle || ''),
      favoriteQuote: (src.favoriteQuote !== undefined && src.favoriteQuote !== null) ? String(src.favoriteQuote) : (local.favoriteQuote || ''),
      favoriteMovie: src.favoriteMovie !== undefined ? normalizeFavMovieObj(src.favoriteMovie) : normalizeFavMovieObj(local.favoriteMovie),
      cinemaTag: (src.cinemaTag !== undefined && src.cinemaTag !== null) ? String(src.cinemaTag) : (local.cinemaTag || ''),
      accentTheme: ACCENT_THEMES[src.accentTheme] ? src.accentTheme : (ACCENT_THEMES[local.accentTheme] ? local.accentTheme : (localStorage.getItem(ACCENT_THEME_KEY) || 'emerald')),
      favoriteGenres: Array.isArray(src.favoriteGenres) ? src.favoriteGenres.slice(0, 5) : (Array.isArray(local.favoriteGenres) ? local.favoriteGenres.slice(0, 5) : []),
      showcasePrivacy: ['everyone', 'friends', 'private'].includes(src.showcasePrivacy) ? src.showcasePrivacy : (['everyone', 'friends', 'private'].includes(local.showcasePrivacy) ? local.showcasePrivacy : 'everyone')
    };
  }

  function applyAccentTheme(themeKey, { saveLocal = true } = {}) {
    const key = ACCENT_THEMES[themeKey] ? themeKey : 'emerald';
    const pal = ACCENT_THEMES[key];
    const root = document.documentElement;
    root.style.setProperty('--accent', pal.accent);
    root.style.setProperty('--accent-hover', pal.hover);
    root.style.setProperty('--accent-on', pal.on);
    root.style.setProperty('--accent-pink', pal.accent);
    root.style.setProperty('--accent-rgb', pal.rgb);
    root.style.setProperty('--border-focus', pal.focus);
    root.style.setProperty('--user-accent', pal.accent);
    root.style.setProperty('--user-accent-hover', pal.hover);
    root.style.setProperty('--user-accent-rgb', pal.rgb);
    root.style.setProperty('--user-accent-on', pal.on);
    root.dataset.accentTheme = key;
    if (saveLocal) {
      try { localStorage.setItem(ACCENT_THEME_KEY, key); } catch {}
      saveLocalProfilePrefs({ accentTheme: key });
    }
    const picker = $('profileAccentPicker');
    if (picker) {
      picker.querySelectorAll('[data-accent-theme]').forEach((b) => {
        b.classList.toggle('active', b.dataset.accentTheme === key);
      });
    }
    return key;
  }

  // Hydrate saved accent theme immediately on startup
  try {
    const bootAccent = localStorage.getItem(ACCENT_THEME_KEY) || loadLocalProfilePrefs().accentTheme || 'emerald';
    applyAccentTheme(bootAccent, { saveLocal: false });
  } catch {}

  function applyBannerElement(el, preset, bannerUrl, bannerPos = 'center', bannerOverlay = 'medium') {
    if (!el) return;
    const validPreset = BANNER_PRESET_KEYS.includes(preset) && preset !== 'custom' ? preset : 'adaptive';
    el.dataset.bannerPreset = validPreset;
    el.dataset.bannerPos = BANNER_POS_KEYS.includes(bannerPos) ? bannerPos : 'center';
    el.dataset.bannerOverlay = BANNER_OVERLAY_KEYS.includes(bannerOverlay) ? bannerOverlay : 'medium';
    const urlStr = typeof bannerUrl === 'string' ? bannerUrl.trim() : '';
    const safeUrl = urlStr && (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,/i.test(urlStr) || /^https?:\/\//i.test(urlStr) || urlStr.startsWith('/')) ? urlStr : '';
    if (safeUrl) {
      el.style.backgroundImage = `url("${safeUrl.replace(/"/g, '%22')}")`;
      el.classList.add('has-custom-banner');
    } else {
      el.style.backgroundImage = '';
      el.classList.remove('has-custom-banner');
    }
  }

  function formatMoodBadgeText(moodStatus, statusText) {
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    const meta = MOOD_META[moodStatus] || null;
    const cleanText = String(statusText || '').trim().slice(0, 48);
    if (meta && cleanText) return meta.emoji ? `${meta.emoji} ${cleanText}` : cleanText;
    if (meta) return meta.emoji ? `${meta.emoji} ${tr(meta.label)}` : tr(meta.label);
    if (cleanText) return cleanText;
    return '';
  }

  function updateProfileMoodBadgeEl(el, moodStatus, statusText) {
    if (!el) return;
    const text = formatMoodBadgeText(moodStatus, statusText);
    if (text) {
      el.textContent = text;
      el.classList.remove('hidden');
    } else {
      el.textContent = '';
      el.classList.add('hidden');
    }
  }

  function updateHeaderStatusDot(moodStatus, statusText) {
    const dot = $('headerUserStatusDot');
    if (!dot) return;
    const hasMood = Boolean(MOOD_META[moodStatus] || String(statusText || '').trim());
    if (state.user && hasMood) {
      dot.dataset.mood = MOOD_META[moodStatus] ? moodStatus : 'watching';
      dot.classList.remove('hidden');
    } else {
      delete dot.dataset.mood;
      dot.classList.add('hidden');
    }
  }

  function applyCustomCursorPreference(enabled) {
    const on = enabled === true;
    try { localStorage.setItem(CUSTOM_CURSOR_KEY, on ? 'true' : 'false'); } catch {}
    document.body.classList.toggle('custom-cursor-disabled', !on);
    if (!on) {
      document.body.classList.remove('custom-cursor-active');
    }
    const toggle = $('profileCustomCursorToggle');
    if (toggle) toggle.checked = on;
  }

  // Default to native OS hardware cursor (0ms latency, zero snap-box artifacts over text/modals); opt-in via Settings
  try {
    const savedCursorPref = localStorage.getItem(CUSTOM_CURSOR_KEY);
    if (savedCursorPref !== 'true') {
      document.body.classList.add('custom-cursor-disabled');
    }
    const toggle = $('profileCustomCursorToggle');
    if (toggle) toggle.checked = savedCursorPref === 'true';
  } catch {
    document.body.classList.add('custom-cursor-disabled');
  }

  let profilePatchTimer = null;
  function persistProfilePatch(patch, toastMsg) {
    saveLocalProfilePrefs(patch);
    if (state.user) {
      state.user = { ...state.user, ...patch };
    }
    if (!state.user) return;
    clearTimeout(profilePatchTimer);
    profilePatchTimer = setTimeout(async () => {
      try {
        const data = await api('/api/auth/profile', {
          method: 'PUT',
          body: JSON.stringify(patch)
        });
        if (data?.user) {
          state.user = { ...state.user, ...data.user };
          updateHeaderUser();
        }
        if (toastMsg) showToast(toastMsg);
      } catch {}
    }, 260);
  }

  function isTargetUserPremium(u) {
    if (!u) return false;
    return !!(u.isPremium || u.isAdmin || String(u.username || '').toLowerCase() === 'rashid');
  }

  function isUserPremium() {
    return isTargetUserPremium(state.user);
  }

  function resolveEffectiveCardStyle(u, requestedStyle) {
    if (!isTargetUserPremium(u)) return 'obsidian';
    return requestedStyle === 'obsidian' ? 'obsidian' : 'holo';
  }

  let lastPassEntryRoomCode = '';
  let roomPassStackHovered = false;
  let roomPassHostBound = false;

  function reindexRoomPassStack() {
    const host = $('roomPassEntryHost');
    if (!host) return;
    const activeCards = Array.from(host.querySelectorAll('.room-pass-entry:not(.is-leaving)'));
    // Newest card is at the front (index 0), older cards peek behind (1, 2, 3) like iPhone screenshots
    const total = activeCards.length;
    activeCards.forEach((el, i) => {
      const idx = total - 1 - i;
      el.style.setProperty('--stack-idx', String(idx));
    });
  }

  function scheduleRoomPassDismiss(card, delayMs = 3400) {
    if (!card || !card.isConnected) return;
    clearTimeout(card._dismissTimer);
    card._dismissTimer = setTimeout(() => {
      if (roomPassStackHovered) {
        scheduleRoomPassDismiss(card, 1200);
        return;
      }
      card.classList.add('is-leaving');
      reindexRoomPassStack();
      setTimeout(() => {
        card.remove();
        reindexRoomPassStack();
      }, 420);
    }, delayMs);
  }

  function showRoomPassEntry(userObj, isSelf = false) {
    const host = $('roomPassEntryHost');
    if (!host || !userObj) return;
    if (!roomPassHostBound) {
      roomPassHostBound = true;
      host.addEventListener('pointerenter', () => { roomPassStackHovered = true; }, { passive: true });
      host.addEventListener('pointerleave', () => {
        roomPassStackHovered = false;
        host.querySelectorAll('.room-pass-entry:not(.is-leaving)').forEach((el, idx) => {
          scheduleRoomPassDismiss(el, 1800 + idx * 350);
        });
      }, { passive: true });
    }

    const isPro = isTargetUserPremium(userObj);
    const displayName = userObj.displayName || userObj.username || 'Зритель';
    const username = userObj.username ? `@${userObj.username}` : '';
    const passCode = userObj.passCode || '';
    const hex = userObj.color || '#00e676';
    const bioOrQuote = (userObj.favoriteQuote ? `«${userObj.favoriteQuote}»` : '') || userObj.bio || '';

    const card = document.createElement('div');
    card.className = 'room-pass-entry is-entering';
    card.dataset.pro = isPro ? '1' : '0';
    applyProfileChromaticVars(card, hex);

    const avatarHtml = userObj.avatarUrl
      ? `<img src="${esc(userObj.avatarUrl)}" alt="" />`
      : esc((displayName[0] || 'U').toUpperCase());

    const statusLine = isSelf ? 'Ваш пропуск в зал' : 'Вошёл в зал';
    const tierBadge = isPro ? 'PRO PASS' : 'OULO PASS';
    card.innerHTML = `
      <div class="room-pass-banner profile-cover-banner">
        <span class="room-pass-tier">${tierBadge}</span>
      </div>
      <div class="room-pass-body">
        <div class="room-pass-head">
          <div class="room-pass-avatar">${avatarHtml}</div>
          <div class="room-pass-meta">
            <div class="room-pass-name" data-name-style="${esc(userObj.nameStyle || 'gradient')}">${esc(displayName)}</div>
            ${username ? `<div class="room-pass-handle">${esc(username)}</div>` : ''}
          </div>
        </div>
        ${bioOrQuote ? `<div class="room-pass-bio">${esc(bioOrQuote)}</div>` : ''}
        <div class="room-pass-footer">
          <span>${esc(statusLine)}</span>
          ${passCode ? `<span class="room-pass-code">${esc(passCode)}</span>` : ''}
        </div>
      </div>
    `;

    card.addEventListener('click', () => {
      if (typeof renderUserCardModal === 'function') {
        renderUserCardModal(userObj);
        openModal('userCardModal');
      }
    });

    const bannerEl = card.querySelector('.room-pass-banner');
    if (bannerEl) {
      applyBannerElement(
        bannerEl,
        userObj.bannerPreset || 'adaptive',
        userObj.bannerUrl || '',
        userObj.bannerPosition || 'center',
        userObj.bannerOverlay || 'medium'
      );
    }

    // Keep up to 4 cards stacked neatly like iPhone screenshots
    const existing = host.querySelectorAll('.room-pass-entry:not(.is-leaving)');
    if (existing.length >= 4) {
      existing[0].remove();
    }
    host.appendChild(card);
    reindexRoomPassStack();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        card.classList.remove('is-entering');
      });
    });

    scheduleRoomPassDismiss(card, 3800);
  }
  window.__ouloShowRoomPassEntry = showRoomPassEntry;

  function updatePremiumUi() {
    const pro = isUserPremium();
    const proNav = $('openPremiumBtn');
    const proNavLbl = $('headerProLabel');
    const proChipBadge = $('headerUserProBadge');
    const banner = $('premiumPlanBanner');
    const statusTxt = $('premiumPlanStatusText');
    const actionNote = $('premiumActionNote');
    const freeTag = $('premiumFreeTag');
    const proTag = $('premiumProTag');
    const closeBtn = $('premiumModalCloseBtn');
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);

    if (proNav) {
      proNav.classList.toggle('is-active-pro', pro);
      proNav.title = pro ? tr('oulo PRO активен') : 'oulo PRO';
    }
    $('userMenuBtn')?.classList.toggle('is-pro-user', pro);
    document.querySelector('#profileCardStylePicker .pro-tier-opt')?.classList.toggle('is-locked', !pro);
    if (proNavLbl) proNavLbl.textContent = 'PRO';
    if (proChipBadge) proChipBadge.classList.add('hidden');
    if (banner) banner.classList.toggle('is-pro', pro);
    if (statusTxt) {
      statusTxt.textContent = pro
        ? tr('Подписка oulo PRO активна · все возможности открыты')
        : tr('Текущий план — Бесплатный');
    }
    if (freeTag) freeTag.textContent = pro ? tr('Бесплатно') : tr('Текущий');
    if (proTag) proTag.textContent = pro ? tr('Активен') : tr('Всё включено');
    if (actionNote) {
      actionNote.textContent = pro
        ? tr('Спасибо за поддержку oulo! Включайте 4D-эффекты прямо в настройках плеера.')
        : tr('Для подключения oulo PRO обратитесь к администратору.');
    }
    if (closeBtn) {
      closeBtn.classList.toggle('is-pro-active', pro);
      closeBtn.textContent = pro ? tr('Отлично') : tr('Понятно');
    }
    if (typeof window.__ouloFxEngine?.onPremiumChanged === 'function') {
      window.__ouloFxEngine.onPremiumChanged(pro);
    }
    if (typeof renderPersonalRoomBanner === 'function') {
      renderPersonalRoomBanner();
    }
  }

  function openPremiumModal(customDesc) {
    updatePremiumUi();
    const descEl = $('premiumStatusDesc');
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    if (descEl) {
      descEl.textContent = customDesc || tr('Умные эффекты сами подстраиваются под каждую сцену — свет, атмосфера и отклик работают автоматически.');
    }
    openModal('premiumModal');
  }

  $('openPremiumBtn')?.addEventListener('click', () => openPremiumModal());

  function updateHeaderUser() {
    if (state.user) {
      const prefs = getMergedUserPrefs(state.user);
      setAvatarElement($('headerUserAvatar'), { ...state.user, avatarFrame: prefs.avatarFrame });
      $('headerUserName').textContent = state.user.displayName;
      updateHeaderStatusDot(prefs.moodStatus, prefs.statusText);
    } else {
      $('headerUserAvatar').innerHTML = DEFAULT_USER_SVG;
      $('headerUserAvatar').style.background = 'var(--accent)';
      applyAvatarFrame($('headerUserAvatar'), 'none');
      $('headerUserName').textContent = 'Войти';
      updateHeaderStatusDot('', '');
    }
    updatePremiumUi();
  }

  function applyServerUserData(data) {
    state.token = data.token || state.token || '';
    state.user = data.user || null;
    state.bookmarks = data.bookmarks || [];
    state.history = data.history || [];
    state.progress = data.progress || {};
    state.ratings = data.ratings || {};
    if (state.user) {
      const accountLang = (state.user.lang === 'ru' || state.user.lang === 'tr' || state.user.lang === 'de' || state.user.lang === 'en') ? state.user.lang : '';
      if (accountLang && accountLang !== OULO_LANG) {
        let shouldRedirect = true;
        try {
          const lastGuard = JSON.parse(sessionStorage.getItem('oulo_lang_sync_guard') || 'null');
          if (lastGuard && lastGuard.lang === accountLang && (Date.now() - Number(lastGuard.ts || 0)) < 4000) {
            shouldRedirect = false;
          } else {
            sessionStorage.setItem('oulo_lang_sync_guard', JSON.stringify({ lang: accountLang, ts: Date.now() }));
          }
        } catch {}
        if (shouldRedirect) {
          let targetPath = window.location.pathname || '/';
          try {
            const pendingRoom = sessionStorage.getItem('active_room_code');
            if (pendingRoom) {
              sessionStorage.removeItem('active_room_code');
              targetPath = `/room/${encodeURIComponent(pendingRoom)}`;
            }
          } catch {}
          window.location.replace(buildLangUrl(accountLang, targetPath));
          return;
        }
      }
      const prefs = getMergedUserPrefs(state.user);
      applyAccentTheme(prefs.accentTheme, { saveLocal: true });
      saveLocalProfilePrefs({
        bannerPreset: prefs.bannerPreset,
        bannerUrl: prefs.bannerUrl,
        avatarFrame: prefs.avatarFrame,
        moodStatus: prefs.moodStatus,
        statusText: prefs.statusText,
        accentTheme: prefs.accentTheme,
        favoriteGenres: prefs.favoriteGenres,
        showcasePrivacy: prefs.showcasePrivacy
      });
    }
    if (state.user?.easterUnlocked || localStorage.getItem('oulo_easter_unlocked') === '1') {
      $('secretCollectionPill')?.classList.remove('hidden');
    }
    if (typeof renderContinueWatchingStrip === 'function') renderContinueWatchingStrip();
    if (state.user?.settings?.proxyMode) {
      state.proxyMode = state.user.settings.proxyMode;
      const labels = { auto: 'Прокси: Авто', always: 'Прокси: Вкл', off: 'Прокси: Выкл' };
      document.querySelectorAll('.btn-toggle-proxy, #toggleProxyStreamBtn').forEach(btn => {
        const btnSpan = btn.querySelector('span');
        if (btnSpan && labels[state.proxyMode]) btnSpan.textContent = labels[state.proxyMode];
        else if (labels[state.proxyMode]) btn.textContent = labels[state.proxyMode];
      });
    }
    updateHeaderUser();
    updateNotificationBellUi();
    ensureWebPushSubscribed();
    if (state.token) {
      socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: !!state.tvMode });
    }
  }

  async function initAuth() {
    try {
      try { localStorage.removeItem('ravelampa_token'); } catch {}
      const data = await api('/api/auth/me');
      if (!data || !data.user) {
        state.token = '';
        state.user = null;
        updateHeaderUser();
        return;
      }
      if (data.user.username && data.user.username.startsWith('guest_')) {
        try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
        state.token = '';
        state.user = null;
        updateHeaderUser();
        return;
      }
      applyServerUserData(data);
      loadFriends();
      loadNotifications({ silent: true });
    } catch {
      state.token = '';
      state.user = null;
      updateHeaderUser();
    }
  }

  function populateProfileStats(user) {
    const st = user?.stats || {};
    if ($('statWatchTime')) $('statWatchTime').textContent = formatWatchTime(st.watchSeconds || 0);
    const watchedTotal = (st.moviesWatched || 0) + (st.episodesWatched || 0) || (st.historyCount || state.history.length || 0);
    if ($('statWatchedCount')) $('statWatchedCount').textContent = watchedTotal;
    const friendsCnt = st.friendsCount ?? state.friends.length ?? 0;
    if ($('statSocialCount')) $('statSocialCount').textContent = `${friendsCnt}`;
  }

  function switchProfileFolder(target) {
    const mapped = target === 'cinema'
      ? 'cinema'
      : ((target === 'settings' || target === 'notifications' || target === 'playback') ? 'settings' : 'profile');
    document.querySelectorAll('.pfolder-tab').forEach(t => {
      const isAct = t.dataset.ptab === mapped;
      t.classList.toggle('active', isAct);
      t.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    document.querySelectorAll('.pfolder-content').forEach(c => {
      c.classList.toggle('active', c.id === `ptab-${mapped}`);
    });
    const authModalEl = $('authModal');
    if (authModalEl) authModalEl.classList.toggle('auth-profile-tab-profile', mapped === 'profile');
    const scrollEl = document.querySelector('#authProfileView .profile-modal-scroll');
    if (scrollEl) scrollEl.scrollTop = 0;
    if (mapped === 'settings') {
      updateProfileNotifUI();
      updateProfilePlaybackUI();
      loadActiveDevices();
    } else if (mapped === 'cinema') {
      if (typeof loadCinemaProfile === 'function') loadCinemaProfile();
    }
  }

  document.querySelectorAll('.pfolder-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchProfileFolder(tab.dataset.ptab);
    });
  });

  function updateProfileNotifUI() {
    const hasNotifApi = 'Notification' in window;
    const perm = hasNotifApi ? Notification.permission : (inAppSoundUnlocked ? 'granted' : 'default');
    const sub = $('notifFolderSub');
    const btn = $('profileNotifToggleBtn');
    const soundToggle = $('profileSoundToggle');
    const inAppToggle = $('profileInAppNotifToggle');

    if (soundToggle) soundToggle.checked = state.soundEnabled !== false;
    if (inAppToggle) inAppToggle.checked = state.inAppNotifsEnabled !== false;

    if (!btn) return;
    if (perm === 'granted' || inAppSoundUnlocked) {
      if (sub) sub.textContent = 'Активны в браузере';
      btn.textContent = 'Тест';
      btn.className = 'pill-btn tiny accent';
    } else if (perm === 'denied') {
      if (sub) sub.textContent = 'Заблокированы в браузере';
      btn.textContent = 'Разрешить';
      btn.className = 'pill-btn tiny danger';
    } else {
      if (sub) sub.textContent = 'Разрешить оповещения';
      btn.textContent = 'Включить';
      btn.className = 'pill-btn tiny accent';
    }
  }

  $('profileNotifToggleBtn')?.addEventListener('click', async () => {
    const hasGrant = ('Notification' in window && Notification.permission === 'granted');
    if (!hasGrant) {
      await requestBrowserNotificationPermission();
      updateProfileNotifUI();
    } else {
      triggerAppNotification({
        title: 'Проверка уведомлений',
        body: 'Уведомления и звук oulo работают отлично!',
        user: state.user || { avatar: '◆', color: '#00e676' },
        forceSystem: true
      });
      showToast('Тестовое уведомление отправлено!');
    }
  });

  $('profileSoundToggle')?.addEventListener('change', (e) => {
    state.soundEnabled = e.target.checked;
    localStorage.setItem('ravelampa_sound_enabled', state.soundEnabled ? 'true' : 'false');
  });

  $('profileInAppNotifToggle')?.addEventListener('change', (e) => {
    state.inAppNotifsEnabled = e.target.checked;
    localStorage.setItem('ravelampa_inapp_notifs', state.inAppNotifsEnabled ? 'true' : 'false');
  });

  function updateProfilePlaybackUI() {
    const grid = $('profileProxyGrid');
    if (grid) {
      grid.querySelectorAll('.proxy-opt-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.pmode === state.proxyMode);
      });
    }
    const syncToggle = $('profileSyncToggle');
    if (syncToggle) syncToggle.checked = state.autoSync !== false;
    const tvToggle = $('profileTvModeToggle');
    if (tvToggle) tvToggle.checked = !!state.tvMode;
    const cursorToggle = $('profileCustomCursorToggle');
    if (cursorToggle) cursorToggle.checked = localStorage.getItem(CUSTOM_CURSOR_KEY) !== 'false';
    const prefs = getMergedUserPrefs(state.user);
    const privGrid = $('profilePrivacyGrid');
    if (privGrid) {
      privGrid.querySelectorAll('[data-privacy]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.privacy === prefs.showcasePrivacy);
      });
    }
    const accentGrid = $('profileAccentPicker');
    if (accentGrid) {
      accentGrid.querySelectorAll('[data-accent-theme]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.accentTheme === prefs.accentTheme);
      });
    }

    document.querySelectorAll('.audio-boost-btn').forEach(btn => {
      const val = parseFloat(btn.dataset.boost);
      btn.classList.toggle('active', Math.abs(val - currentVolumeMultiplier) < 0.05);
    });
  }

  $('profileTvModeToggle')?.addEventListener('change', (e) => {
    const enabled = !!e.target.checked;
    try { localStorage.setItem('oulo_tv_mode', enabled ? 'true' : 'false'); } catch {}
    setSmartTvMode(enabled);
    if (state.token && socket.connected) {
      socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: enabled });
    }
  });

  document.querySelectorAll('.audio-boost-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = parseFloat(btn.dataset.boost);
      setLocalVolume(target, false);
    });
  });

  $('profileProxyGrid')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.proxy-opt-btn');
    if (!btn) return;
    state.proxyMode = btn.dataset.pmode || 'auto';
    localStorage.setItem('ravelampa_proxy_mode', state.proxyMode);
    updateProfilePlaybackUI();
  });

  $('profileSyncToggle')?.addEventListener('change', (e) => {
    state.autoSync = e.target.checked;
    localStorage.setItem('ravelampa_auto_sync', state.autoSync ? 'true' : 'false');
  });

  $('profileClearCacheBtn')?.addEventListener('click', () => {
    try {
      localStorage.removeItem(MOVIE_PROGRESS_KEY);
      localStorage.removeItem(WATCH_STATE_KEY);
      localStorage.removeItem('ravelampa_progress');
    } catch {}
    showToast('Кэш просмотра и сохранённые таймкоды очищены');
  });

  $('copyMsxUrlBtn')?.addEventListener('click', () => {
    const msxHost = window.location.host || 'oulo.duckdns.org';
    copyTextSafe(msxHost).catch(() => {});
    showToast(`Скопировано: ${msxHost} (вставьте в Start Parameter в Media Station X)`);
  });

  async function openAuthModal(defaultTab = 'profile') {
    if (typeof setCardStudioMode === 'function') setCardStudioMode(false);
    const modal = $('authModal');
    modal.classList.remove('hidden');
    modal.classList.toggle('auth-profile-mode', !!state.user);
    if (state.tvMode && typeof ensureTvFocus === 'function') {
      setTimeout(() => ensureTvFocus(), 60);
      setTimeout(() => { if (typeof syncTvFocusBox === 'function') syncTvFocusBox(); }, 380);
    }
    if (state.user) {
      $('authGuestView').classList.add('hidden');
      $('authProfileView').classList.remove('hidden');
      switchProfileFolder(defaultTab);
      pendingAvatarUrl = null;
      pendingBannerUrl = null;
      const prefs = getMergedUserPrefs(state.user);
      setAvatarElement($('profileBigAvatar'), { ...state.user, avatarFrame: prefs.avatarFrame });
      $('removePhotoBtn').classList.toggle('hidden', !state.user.avatarUrl);
      $('profileUsernameTag').textContent = `@${state.user.username}`;
      if ($('profileUsernameInput')) $('profileUsernameInput').value = state.user.username || '';
      if ($('profileDisplayPreview')) {
        $('profileDisplayPreview').textContent = state.user.displayName || state.user.username || 'Профиль';
        $('profileDisplayPreview').dataset.nameStyle = prefs.nameStyle || 'default';
      }
      $('profileDisplayName').value = state.user.displayName || '';
      $('profileBio').value = state.user.bio || '';
      if ($('profileLocation')) $('profileLocation').value = prefs.location || '';
      if ($('profileSocialLink')) $('profileSocialLink').value = prefs.socialLink || '';
      if ($('profileFavoriteQuote')) $('profileFavoriteQuote').value = prefs.favoriteQuote || '';
      if ($('profileFavMovieSearch')) $('profileFavMovieSearch').value = '';
      if ($('profileFavMovieResults')) { $('profileFavMovieResults').innerHTML = ''; $('profileFavMovieResults').classList.add('hidden'); }
      pendingFavoriteMovie = prefs.favoriteMovie || (prefs.favoriteTitle ? { id: '', type: 'movie', title: prefs.favoriteTitle, year: '', rating: '', poster: '', backdrop: '' } : null);
      renderSelectedFavMovieBar();
      renderFavQuickShelf();

      // Hydrate Cover Banner, Position, Overlay, Styles (2-Tier Standard vs PRO Hologram) & Dynamic PRO Border
      const isProMe = isUserPremium();
      const effectiveStyle = resolveEffectiveCardStyle(state.user, prefs.cardStyle);
      applyBannerElement($('profileCoverBanner'), prefs.bannerPreset, prefs.bannerUrl, prefs.bannerPosition, prefs.bannerOverlay);
      if ($('profileHeroCard')) {
        $('profileHeroCard').dataset.cardStyle = effectiveStyle;
        $('profileHeroCard').dataset.proPass = isProMe ? '1' : '0';
        $('profileHeroCard').classList.remove('is-flipped');
      }
      $('profileBigAvatar')?.classList.toggle('is-pro-border', isProMe);
      bindInteractivePassScene('profileHeroCard', 'profileFlipFrontBtn', 'profileFlipBackBtn', 'profileCopyPassCodeBtn', 'profilePassCode');
      $('removeBannerBtn')?.classList.toggle('hidden', !prefs.bannerUrl);
      document.querySelectorAll('#profileBannerPicker .banner-preset-swatch').forEach(b => {
        b.classList.toggle('selected', !prefs.bannerUrl && b.dataset.bannerPreset === prefs.bannerPreset);
      });
      document.querySelectorAll('#profileBannerPosPicker .fine-pill').forEach(b => {
        b.classList.toggle('active', b.dataset.bannerPos === (prefs.bannerPosition || 'center'));
      });
      document.querySelectorAll('#profileBannerOverlayPicker .fine-pill').forEach(b => {
        b.classList.toggle('active', b.dataset.bannerOverlay === (prefs.bannerOverlay || 'medium'));
      });
      document.querySelectorAll('#profileNameStylePicker .style-opt-pill').forEach(b => {
        b.classList.toggle('active', b.dataset.nameStyle === (prefs.nameStyle || 'gradient'));
      });
      if ($('profileHoloToggle')) {
        $('profileHoloToggle').checked = isProMe && effectiveStyle === 'holo';
      }
      document.querySelectorAll('#profileCinemaTagPicker .style-opt-pill').forEach(b => {
        b.classList.toggle('active', (b.dataset.cinemaTag || '') === (prefs.cinemaTag || ''));
      });
      syncQuotePickerHighlight(prefs.favoriteQuote || '');
      document.querySelectorAll('#profileFramePicker .frame-opt-btn').forEach(b => {
        b.classList.toggle('selected', b.dataset.avatarFrame === prefs.avatarFrame);
      });
      document.querySelectorAll('#profileMoodPicker .mood-pill').forEach(b => {
        b.classList.toggle('active', (b.dataset.mood || '') === (prefs.moodStatus || ''));
      });
      if ($('profileStatusText')) $('profileStatusText').value = prefs.statusText || '';
      updateProfileMoodBadgeEl($('profileMoodBadge'), prefs.moodStatus, prefs.statusText);

      // Hydrate Favorite Genres chips
      syncFavoriteGenresUI(prefs.favoriteGenres);

      const activeColor = state.user.color || '#00e676';
      syncProfileColorChrome(activeColor);

      document.querySelectorAll('#profileAvatarPicker .av-pick').forEach(b => {
        b.classList.toggle('selected', b.dataset.av === state.user.avatar);
      });
      const colorSwatches = Array.from(document.querySelectorAll('#profileColorPicker .color-swatch'));
      const normColor = String(activeColor || '#00e676').toLowerCase();
      const matchedSwatch = colorSwatches.find(sw => String(sw.dataset.color || '').toLowerCase() === normColor);
      colorSwatches.forEach(sw => {
        sw.classList.toggle('selected', sw === matchedSwatch);
      });
      const customColorInput = $('profileCustomColorInput');
      const customColorHex = $('profileCustomColorHex');
      const customWrap = customColorInput?.closest('.color-custom-wrap');
      if (customColorInput) {
        customColorInput.value = /^#[0-9a-f]{6}$/i.test(normColor) ? normColor : '#00e676';
      }
      if (customColorHex) customColorHex.textContent = (customColorInput?.value || '#00E676').toUpperCase();
      if (customWrap) customWrap.classList.toggle('selected', !matchedSwatch);

      if ($('profileSecurityDetails')) $('profileSecurityDetails').open = false;
      if ($('profileCurrentPassword')) $('profileCurrentPassword').value = '';
      if ($('profileNewPassword')) $('profileNewPassword').value = '';
      if ($('profileConfirmPassword')) $('profileConfirmPassword').value = '';
      syncProfileHeroLivePreview();

      populateProfileStats(state.user);
      updateProfileNotifUI();
      updateProfilePlaybackUI();

      // Refresh latest stats from server in background
      try {
        const fresh = await api('/api/auth/me');
        if (fresh.user) {
          state.user = fresh.user;
          populateProfileStats(state.user);
          const freshPrefs = getMergedUserPrefs(state.user);
          syncFavoriteGenresUI(freshPrefs.favoriteGenres);
        }
      } catch {}
    } else {
      $('authGuestView').classList.remove('hidden');
      $('authProfileView').classList.add('hidden');
    }
  }

  function syncFavoriteGenresUI(genres) {
    const list = Array.isArray(genres) ? genres.slice(0, 5) : [];
    const set = new Set(list);
    document.querySelectorAll('#favoriteGenresPicker .genre-chip-btn').forEach(btn => {
      btn.classList.toggle('selected', set.has(btn.dataset.genre));
    });
    if ($('favGenresCounter')) {
      $('favGenresCounter').textContent = `${list.length} / 5`;
    }
  }

  function getSelectedFavoriteGenres() {
    return Array.from(document.querySelectorAll('#favoriteGenresPicker .genre-chip-btn.selected'))
      .map(b => b.dataset.genre)
      .filter(Boolean)
      .slice(0, 5);
  }

  // Banner Upload, Preset Picker, Avatar Frame Picker, Mood Picker, Settings Studio Pickers
  $('uploadBannerBtn')?.addEventListener('click', () => {
    $('profileBannerInput')?.click();
  });

  $('profileBannerInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const targetW = 960;
        const targetH = 320;
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        const targetRatio = targetW / targetH;
        const srcRatio = img.width / img.height;
        let sx = 0, sy = 0, sw = img.width, sh = img.height;
        if (srcRatio > targetRatio) {
          sw = img.height * targetRatio;
          sx = (img.width - sw) / 2;
        } else {
          sh = img.width / targetRatio;
          sy = (img.height - sh) / 2;
        }
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.84);
        pendingBannerUrl = dataUrl;
        applyBannerElement($('profileCoverBanner'), 'custom', dataUrl);
        $('removeBannerBtn')?.classList.remove('hidden');
        document.querySelectorAll('#profileBannerPicker .banner-preset-swatch').forEach(b => b.classList.remove('selected'));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  });

  $('removeBannerBtn')?.addEventListener('click', () => {
    pendingBannerUrl = '';
    const activePreset = document.querySelector('#profileBannerPicker .banner-preset-swatch.selected')?.dataset.bannerPreset || 'obsidian';
    applyBannerElement($('profileCoverBanner'), activePreset, '');
    $('removeBannerBtn')?.classList.add('hidden');
    document.querySelectorAll('#profileBannerPicker .banner-preset-swatch').forEach(b => {
      b.classList.toggle('selected', b.dataset.bannerPreset === activePreset);
    });
  });

  $('profileBannerPicker')?.addEventListener('click', (e) => {
    const sw = e.target.closest('.banner-preset-swatch');
    if (!sw) return;
    const preset = sw.dataset.bannerPreset || 'obsidian';
    document.querySelectorAll('#profileBannerPicker .banner-preset-swatch').forEach(b => b.classList.toggle('selected', b === sw));
    pendingBannerUrl = '';
    applyBannerElement($('profileCoverBanner'), preset, '');
    $('removeBannerBtn')?.classList.add('hidden');
  });

  $('profileFramePicker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.frame-opt-btn');
    if (!btn) return;
    const frame = btn.dataset.avatarFrame || 'none';
    document.querySelectorAll('#profileFramePicker .frame-opt-btn').forEach(b => b.classList.toggle('selected', b === btn));
    applyAvatarFrame($('profileBigAvatar'), frame);
    applyAvatarFrame($('headerUserAvatar'), frame);
  });

  $('profileMoodPicker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.mood-pill');
    if (!pill) return;
    document.querySelectorAll('#profileMoodPicker .mood-pill').forEach(b => b.classList.toggle('active', b === pill));
    const mood = pill.dataset.mood || '';
    const statusText = ($('profileStatusText')?.value || '').trim();
    updateProfileMoodBadgeEl($('profileMoodBadge'), mood, statusText);
    updateHeaderStatusDot(mood, statusText);
  });

  $('profileStatusText')?.addEventListener('input', (e) => {
    const mood = document.querySelector('#profileMoodPicker .mood-pill.active')?.dataset.mood || '';
    const statusText = (e.target.value || '').trim();
    updateProfileMoodBadgeEl($('profileMoodBadge'), mood, statusText);
    updateHeaderStatusDot(mood, statusText);
  });

  $('favoriteGenresPicker')?.addEventListener('click', (e) => {
    const chip = e.target.closest('.genre-chip-btn');
    if (!chip) return;
    const isSelected = chip.classList.contains('selected');
    const current = getSelectedFavoriteGenres();
    if (!isSelected && current.length >= 5) {
      showToast('Можно выбрать не более 5 любимых жанров');
      return;
    }
    chip.classList.toggle('selected', !isSelected);
    const updated = getSelectedFavoriteGenres();
    if ($('favGenresCounter')) $('favGenresCounter').textContent = `${updated.length} / 5`;
    persistProfilePatch({ favoriteGenres: updated });
  });

  $('profileAccentPicker')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-accent-theme]');
    if (!btn) return;
    const key = applyAccentTheme(btn.dataset.accentTheme, { saveLocal: true });
    persistProfilePatch({ accentTheme: key });
  });

  $('profilePrivacyGrid')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-privacy]');
    if (!btn) return;
    const val = btn.dataset.privacy || 'everyone';
    document.querySelectorAll('#profilePrivacyGrid [data-privacy]').forEach(b => b.classList.toggle('active', b === btn));
    persistProfilePatch({ showcasePrivacy: val });
  });

  $('profileCustomCursorToggle')?.addEventListener('change', (e) => {
    const on = !!e.target.checked;
    applyCustomCursorPreference(on);
  });

  $('userMenuBtn')?.addEventListener('click', () => openAuthModal('profile'));

  // Custom photo upload with client-side square crop & compression (160x160 JPEG)
  $('uploadPhotoBtn').addEventListener('click', () => {
    $('profilePhotoInput').click();
  });
  $('profileBigAvatar')?.addEventListener('click', () => {
    $('profilePhotoInput')?.click();
  });

  function cropSquareAvatarFile(file, onDone) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const size = 160;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        onDone(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  let pendingRegisterAvatarUrl = '';
  function syncRegisterAvatarPreview() {
    const prev = $('registerAvatarPreview');
    if (!prev) return;
    if (pendingRegisterAvatarUrl) {
      prev.innerHTML = `<img class="avatar-img" src="${esc(pendingRegisterAvatarUrl)}" alt="" />`;
      $('registerRemovePhotoBtn')?.classList.remove('hidden');
    } else {
      const label = ($('authDisplayName')?.value || $('authUsername')?.value || '').trim();
      const initial = label ? label.charAt(0).toUpperCase() : '';
      prev.innerHTML = (initial && !EMOJI_CHAR_RE.test(initial)) ? esc(initial) : DEFAULT_USER_SVG;
      $('registerRemovePhotoBtn')?.classList.add('hidden');
    }
  }

  $('registerUploadPhotoBtn')?.addEventListener('click', () => $('registerPhotoInput')?.click());
  $('registerAvatarPreview')?.addEventListener('click', () => $('registerPhotoInput')?.click());
  $('registerPhotoInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    cropSquareAvatarFile(file, (dataUrl) => {
      pendingRegisterAvatarUrl = dataUrl;
      syncRegisterAvatarPreview();
    });
    e.target.value = '';
  });
  $('registerRemovePhotoBtn')?.addEventListener('click', () => {
    pendingRegisterAvatarUrl = '';
    syncRegisterAvatarPreview();
  });
  $('authDisplayName')?.addEventListener('input', syncRegisterAvatarPreview);
  $('authUsername')?.addEventListener('input', syncRegisterAvatarPreview);

  $('profilePhotoInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    cropSquareAvatarFile(file, (dataUrl) => {
      pendingAvatarUrl = dataUrl;
      $('profileBigAvatar').innerHTML = `<img class="avatar-img" src="${esc(dataUrl)}" alt="" />`;
      $('removePhotoBtn').classList.remove('hidden');
    });
    e.target.value = '';
  });

  $('removePhotoBtn').addEventListener('click', () => {
    pendingAvatarUrl = '';
    const displayName = ($('profileDisplayName')?.value || state.user?.displayName || '').trim();
    const username = ($('profileUsernameInput')?.value || state.user?.username || '').trim();
    setAvatarElement($('profileBigAvatar'), { ...state.user, displayName, username, avatar: '', avatarUrl: '', color: getActiveProfileColor() });
    $('removePhotoBtn').classList.add('hidden');
  });

  var pendingFavoriteMovie = null;

  function hexToHue(hex) {
    const clean = String(hex || '').replace('#', '');
    if (clean.length !== 6) return 160;
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const d = max - min;
    if (d === 0) return 0;
    let h = 0;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return Math.round((h * 60 + 360) % 360);
  }

  function hslToHex(h, s, l) {
    const ss = s / 100, ll = l / 100;
    const c = (1 - Math.abs(2 * ll - 1)) * ss;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = ll - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    const toHex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }

  function syncProfileColorChrome(hex, explicitName) {
    applyProfileChromaticVars($('profileHeroCard'), hex);
    applyProfileChromaticVars($('profileNameStylePicker'), hex);
    applyProfileChromaticVars(document.querySelector('#profileBannerPicker .banner-preset-swatch[data-banner-preset="adaptive"]'), hex);
    const sheet = document.querySelector('.card-appearance-sheet');
    if (sheet && hex) sheet.style.setProperty('--cas-active-color', hex);
    const dot = $('profileColorReadoutDot');
    if (dot && hex) {
      dot.style.background = hex;
      dot.style.boxShadow = `0 0 8px ${hex}`;
    }
    const nameEl = $('profileColorReadoutName');
    if (nameEl) {
      if (explicitName) {
        nameEl.textContent = explicitName;
      } else {
        const norm = String(hex || '').toLowerCase();
        const match = Array.from(document.querySelectorAll('#profileColorPicker .color-swatch')).find(
          sw => String(sw.dataset.color || '').toLowerCase() === norm
        );
        nameEl.textContent = match?.dataset.name || 'Свой оттенок';
      }
    }
    const hueSlider = $('profileHueSlider');
    if (hueSlider && document.activeElement !== hueSlider && /^#[0-9a-f]{6}$/i.test(hex || '')) {
      hueSlider.value = String(hexToHue(hex));
    }
  }

  function getActiveProfileColor() {
    const sw = document.querySelector('#profileColorPicker .color-swatch.selected');
    if (sw && sw.dataset.color) return sw.dataset.color;
    const custom = $('profileCustomColorInput')?.value;
    if (custom && /^#[0-9a-f]{6}$/i.test(custom)) return custom;
    return state.user?.color || '#00e676';
  }

  function renderCinemaTicketShowcase(prefix, favMovie, favTitle, favQuote) {
    const isUc = prefix === 'uc';
    const wrap = $(isUc ? 'ucCinemaTicket' : 'profileCinemaTicket');
    if (!wrap) return;
    const bgEl = $(isUc ? 'ucTicketBackdrop' : 'profileTicketBackdrop');
    const posterWrap = $(isUc ? 'ucTicketPosterWrap' : 'profileTicketPosterWrap');
    const posterImg = $(isUc ? 'ucTicketPoster' : 'profileTicketPoster');
    const kickerEl = $(isUc ? 'ucTicketKicker' : 'profileTicketKicker');
    const titleEl = $(isUc ? 'ucFavTitle' : 'profileFavTitlePreview');
    const quoteEl = $(isUc ? 'ucFavQuote' : 'profileFavQuotePreview');

    const title = String(favMovie?.title || favTitle || '').trim();
    const quote = String(favQuote || '').trim();
    if (!title && !quote) {
      wrap.classList.add('hidden');
      return;
    }
    wrap.classList.remove('hidden');

    const posterSrc = favMovie?.poster ? sizeTmdbImg(favMovie.poster, 'w342') : '';
    const bgSrc = favMovie?.backdrop ? sizeTmdbImg(favMovie.backdrop, 'w780') : posterSrc;
    if (bgEl) {
      bgEl.style.backgroundImage = bgSrc ? `url("${bgSrc.replace(/"/g, '%22')}")` : '';
    }
    if (posterWrap && posterImg) {
      if (posterSrc) {
        posterImg.src = posterSrc;
        posterImg.alt = title;
        posterWrap.classList.remove('hidden');
      } else {
        posterImg.removeAttribute('src');
        posterWrap.classList.add('hidden');
      }
    }
    if (kickerEl) {
      const parts = [];
      if (favMovie?.year) parts.push(favMovie.year);
      if (favMovie?.rating) parts.push(`★ ${favMovie.rating}`);
      kickerEl.textContent = parts.join(' · ');
    }
    if (titleEl) {
      titleEl.textContent = title;
      titleEl.classList.toggle('hidden', !title);
    }
    if (quoteEl) {
      quoteEl.textContent = quote ? `«${quote}»` : '';
      quoteEl.classList.toggle('hidden', !quote);
    }
  }

  function renderSelectedFavMovieBar() {
    const bar = $('profileSelectedMovieBar');
    if (!bar) return;
    if (!pendingFavoriteMovie || !pendingFavoriteMovie.title) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const thumb = $('profileSelectedMovieThumb');
    const posterSrc = pendingFavoriteMovie.poster ? sizeTmdbImg(pendingFavoriteMovie.poster, 'w185') : '';
    if (thumb) {
      if (posterSrc) { thumb.src = posterSrc; thumb.classList.remove('hidden'); }
      else { thumb.removeAttribute('src'); thumb.classList.add('hidden'); }
    }
    if ($('profileSelectedMovieTitle')) $('profileSelectedMovieTitle').textContent = pendingFavoriteMovie.title;
    const subParts = [];
    if (pendingFavoriteMovie.year) subParts.push(pendingFavoriteMovie.year);
    if (pendingFavoriteMovie.rating) subParts.push(`★ ${pendingFavoriteMovie.rating}`);
    if ($('profileSelectedMovieSub')) $('profileSelectedMovieSub').textContent = subParts.join(' · ') || (pendingFavoriteMovie.type === 'tv' ? 'Сериал' : 'Фильм');
    if ($('useFavBackdropBtn')) {
      $('useFavBackdropBtn').classList.toggle('hidden', !(pendingFavoriteMovie.backdrop || pendingFavoriteMovie.poster));
    }
  }

  function collectQuickPickMovies() {
    const seen = new Set();
    const out = [];
    const pushMovie = (raw) => {
      const m = normalizeFavMovieObj(raw);
      if (!m || !m.poster) return;
      const key = `${m.type}:${m.id || m.title.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(m);
    };
    (state.bookmarks || []).slice(0, 6).forEach(pushMovie);
    (state.history || []).slice(0, 6).forEach(h => pushMovie(h?.movie || h));
    for (const entry of catalogTabCache.values()) {
      (entry?.data?.results || []).slice(0, 10).forEach(pushMovie);
      if (out.length >= 12) break;
    }
    return out.slice(0, 12);
  }

  function renderFavQuickShelf() {
    const shelf = $('profileFavQuickShelf');
    if (!shelf) return;
    const items = collectQuickPickMovies();
    if (!items.length) {
      shelf.innerHTML = '';
      return;
    }
    const activeKey = pendingFavoriteMovie ? `${pendingFavoriteMovie.type}:${pendingFavoriteMovie.id || pendingFavoriteMovie.title.toLowerCase()}` : '';
    shelf.innerHTML = items.map((m, idx) => {
      const key = `${m.type}:${m.id || m.title.toLowerCase()}`;
      const poster = sizeTmdbImg(m.poster, 'w185');
      return `<button type="button" class="fav-quick-card${key === activeKey ? ' selected' : ''}" data-qpick-idx="${idx}" title="${esc(m.title)}"><img src="${esc(poster)}" alt="${esc(m.title)}" loading="lazy" /><span>${esc(m.title)}</span></button>`;
    }).join('');
    shelf.querySelectorAll('.fav-quick-card').forEach(btn => {
      btn.onclick = () => {
        const picked = items[Number(btn.dataset.qpickIdx)];
        if (!picked) return;
        selectFavoriteMovie(picked);
      };
    });
  }

  function selectFavoriteMovie(rawMovie) {
    pendingFavoriteMovie = normalizeFavMovieObj(rawMovie);
    renderSelectedFavMovieBar();
    renderFavQuickShelf();
    if ($('profileFavMovieResults')) {
      $('profileFavMovieResults').innerHTML = '';
      $('profileFavMovieResults').classList.add('hidden');
    }
    if ($('profileFavMovieSearch')) $('profileFavMovieSearch').value = '';
    syncProfileHeroLivePreview();
  }

  function syncQuotePickerHighlight(val) {
    const clean = String(val || '').trim();
    document.querySelectorAll('#profileQuotePicker .quote-pick-card').forEach(btn => {
      btn.classList.toggle('active', Boolean(clean) && (btn.dataset.quote || '') === clean);
    });
  }

  function syncProfileHeroLivePreview() {
    const nameVal = ($('profileDisplayName')?.value || '').trim();
    const userVal = ($('profileUsernameInput')?.value || '').trim().toLowerCase() || state.user?.username || 'user';
    const bioVal = ($('profileBio')?.value || '').trim();
    const locVal = ($('profileLocation')?.value || '').trim();
    const socialVal = ($('profileSocialLink')?.value || '').trim();
    const favQuoteVal = ($('profileFavoriteQuote')?.value || '').trim();
    const nameStyle = document.querySelector('#profileNameStylePicker .style-opt-pill.active')?.dataset.nameStyle || 'gradient';
    const cardStyle = ($('profileHoloToggle')?.checked && isUserPremium()) ? 'holo' : 'obsidian';
    const cinemaTag = document.querySelector('#profileCinemaTagPicker .style-opt-pill.active')?.dataset.cinemaTag || '';

    if ($('profileDisplayPreview')) {
      $('profileDisplayPreview').textContent = nameVal || userVal || 'Профиль';
      $('profileDisplayPreview').dataset.nameStyle = nameStyle;
    }
    if ($('profileUsernameTag')) $('profileUsernameTag').textContent = `@${userVal}`;
    if ($('profileHeroCard')) $('profileHeroCard').dataset.cardStyle = cardStyle;
    populatePassBack('profile', { ...(state.user || {}), username: userVal }, cardStyle, cinemaTag);
    if ($('profileCinemaTagBadge')) {
      $('profileCinemaTagBadge').textContent = cinemaTag;
      $('profileCinemaTagBadge').classList.toggle('hidden', !cinemaTag);
    }

    if ($('profileBioCounter')) {
      $('profileBioCounter').textContent = `${($('profileBio')?.value || '').length} / 160`;
    }
    const bioPrev = $('profileBioPreview');
    if (bioPrev) {
      bioPrev.textContent = bioVal;
      bioPrev.classList.toggle('hidden', !bioVal);
    }
    const locPrev = $('profileLocationPreview');
    if (locPrev) {
      locPrev.textContent = locVal;
      locPrev.classList.toggle('hidden', !locVal);
    }
    const socPrev = $('profileSocialPreview');
    if (socPrev) {
      socPrev.textContent = socialVal.replace(/^https?:\/\/(?:www\.)?/i, '');
      socPrev.classList.toggle('hidden', !socialVal);
    }
    syncQuotePickerHighlight(favQuoteVal);
    renderCinemaTicketShowcase('profile', pendingFavoriteMovie, pendingFavoriteMovie?.title || '', favQuoteVal);
  }

  ['profileDisplayName', 'profileUsernameInput', 'profileBio', 'profileLocation', 'profileSocialLink', 'profileFavoriteQuote'].forEach((id) => {
    $(id)?.addEventListener('input', syncProfileHeroLivePreview);
  });

  // Live Favorite Movie Catalog Search
  let favMovieSearchTimer = null;
  let favMovieSearchSeq = 0;
  $('profileFavMovieSearch')?.addEventListener('input', (e) => {
    const q = (e.target.value || '').trim();
    const box = $('profileFavMovieResults');
    if (!box) return;
    clearTimeout(favMovieSearchTimer);
    if (q.length < 2) {
      box.innerHTML = '';
      box.classList.add('hidden');
      return;
    }
    const reqId = ++favMovieSearchSeq;
    favMovieSearchTimer = setTimeout(async () => {
      try {
        const data = await api(`/api/catalog/search?q=${encodeURIComponent(q)}&page=1&lang=${OULO_LANG}`);
        if (reqId !== favMovieSearchSeq) return;
        const results = (data?.results || []).map(normalizeFavMovieObj).filter(Boolean).slice(0, 6);
        if (!results.length) {
          box.innerHTML = '<div style="padding:8px;font-size:0.76rem;color:var(--text-muted);">Ничего не найдено</div>';
          box.classList.remove('hidden');
          return;
        }
        box.innerHTML = results.map((m, idx) => {
          const poster = m.poster ? sizeTmdbImg(m.poster, 'w185') : '';
          const meta = [m.year, m.rating ? `★ ${m.rating}` : '', m.type === 'tv' ? 'Сериал' : 'Фильм'].filter(Boolean).join(' · ');
          return `<button type="button" class="fav-movie-result-btn" data-res-idx="${idx}">${poster ? `<img src="${esc(poster)}" alt="" />` : ''}<div class="fav-movie-result-info"><div class="fav-movie-result-name">${esc(m.title)}</div><div class="fav-movie-result-sub">${esc(meta)}</div></div></button>`;
        }).join('');
        box.classList.remove('hidden');
        box.querySelectorAll('.fav-movie-result-btn').forEach(btn => {
          btn.onclick = () => {
            const picked = results[Number(btn.dataset.resIdx)];
            if (picked) selectFavoriteMovie(picked);
          };
        });
      } catch {}
    }, 220);
  });

  $('clearFavMovieBtn')?.addEventListener('click', () => {
    selectFavoriteMovie(null);
  });

  $('useFavBackdropBtn')?.addEventListener('click', () => {
    if (!pendingFavoriteMovie) return;
    const rawBg = pendingFavoriteMovie.backdrop || pendingFavoriteMovie.poster;
    if (!rawBg) return;
    const bgUrl = sizeTmdbImg(rawBg, 'w1280');
    pendingBannerUrl = bgUrl;
    const bannerPos = document.querySelector('#profileBannerPosPicker .fine-pill.active')?.dataset.bannerPos || 'center';
    const bannerOverlay = document.querySelector('#profileBannerOverlayPicker .fine-pill.active')?.dataset.bannerOverlay || 'medium';
    applyBannerElement($('profileCoverBanner'), 'custom', bgUrl, bannerPos, bannerOverlay);
    $('removeBannerBtn')?.classList.remove('hidden');
    document.querySelectorAll('#profileBannerPicker .banner-preset-swatch').forEach(b => b.classList.remove('selected'));
    showToast('Кадр фильма установлен на обложку');
  });

  $('profileQuotePicker')?.addEventListener('click', (e) => {
    const card = e.target.closest('.quote-pick-card');
    if (!card) return;
    const q = card.dataset.quote || '';
    const input = $('profileFavoriteQuote');
    if (input) {
      input.value = input.value.trim() === q ? '' : q;
    }
    syncProfileHeroLivePreview();
  });

  $('profileCinemaTagPicker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.style-opt-pill');
    if (!pill) return;
    document.querySelectorAll('#profileCinemaTagPicker .style-opt-pill').forEach(b => b.classList.toggle('active', b === pill));
    syncProfileHeroLivePreview();
  });

  $('profileNameStylePicker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.style-opt-pill');
    if (!pill) return;
    document.querySelectorAll('#profileNameStylePicker .style-opt-pill').forEach(b => b.classList.toggle('active', b === pill));
    syncProfileHeroLivePreview();
  });

  $('profileHoloToggle')?.addEventListener('change', (e) => {
    if (e.target.checked && !isUserPremium()) {
      e.target.checked = false;
      openPremiumModal('Эксклюзивная голографическая карта доступна с подпиской oulo PRO');
      return;
    }
    syncProfileHeroLivePreview();
  });
  bindInteractivePassScene('profileHeroCard', 'profileFlipFrontBtn', 'profileFlipBackBtn', 'profileCopyPassCodeBtn', 'profilePassCode');
  bindInteractivePassScene('ucCardStudio', 'ucFlipFrontBtn', 'ucFlipBackBtn', 'ucCopyPassCodeBtn', 'ucPassCode');

  $('profileBannerPosPicker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.fine-pill');
    if (!pill) return;
    document.querySelectorAll('#profileBannerPosPicker .fine-pill').forEach(b => b.classList.toggle('active', b === pill));
    if ($('profileCoverBanner')) $('profileCoverBanner').dataset.bannerPos = pill.dataset.bannerPos || 'center';
  });

  $('profileBannerOverlayPicker')?.addEventListener('click', (e) => {
    const pill = e.target.closest('.fine-pill');
    if (!pill) return;
    document.querySelectorAll('#profileBannerOverlayPicker .fine-pill').forEach(b => b.classList.toggle('active', b === pill));
    if ($('profileCoverBanner')) $('profileCoverBanner').dataset.bannerOverlay = pill.dataset.bannerOverlay || 'medium';
  });

  $('profileHueSlider')?.addEventListener('input', (e) => {
    const hue = Math.max(0, Math.min(360, Number(e.target.value) || 0));
    const hex = hslToHex(hue, 72, 54);
    document.querySelectorAll('#profileColorPicker .color-swatch').forEach(b => b.classList.remove('selected'));
    if ($('profileCustomColorInput')) $('profileCustomColorInput').value = hex;
    if ($('profileCustomColorHex')) $('profileCustomColorHex').textContent = hex.toUpperCase();
    if ($('profileBigAvatar')) $('profileBigAvatar').style.background = hex;
    syncProfileColorChrome(hex, 'Свой оттенок');
  });

  $('profileCustomColorInput')?.addEventListener('input', (e) => {
    const hex = String(e.target.value || '#00e676');
    document.querySelectorAll('#profileColorPicker .color-swatch').forEach(b => b.classList.remove('selected'));
    e.target.closest('.color-custom-wrap')?.classList.add('selected');
    if ($('profileCustomColorHex')) $('profileCustomColorHex').textContent = hex.toUpperCase();
    if ($('profileBigAvatar')) $('profileBigAvatar').style.background = hex;
    syncProfileColorChrome(hex, 'Свой оттенок');
  });

  // Toggle between Serious Account Info and Card Appearance Editor ("Оформить")
  function setCardStudioMode(open) {
    const core = $('profileAccountCore');
    const studio = $('profileCardStudioPanel');
    const toggleBtn = $('toggleCardStudioBtn');
    const isOpen = Boolean(open);
    if (core) core.classList.toggle('hidden', isOpen);
    if (studio) studio.classList.toggle('hidden', !isOpen);
    if (toggleBtn) {
      toggleBtn.classList.toggle('active', isOpen);
      toggleBtn.title = isOpen ? 'Готово' : 'Оформление карточки';
      toggleBtn.setAttribute('aria-pressed', isOpen ? 'true' : 'false');
    }
  }
  $('toggleCardStudioBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = !$('profileCardStudioPanel')?.classList.contains('hidden');
    setCardStudioMode(!isOpen);
  });
  $('closeCardStudioBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setCardStudioMode(false);
  });

  $('previewPublicProfileBtn')?.addEventListener('click', () => {
    if (!state.user) return;
    const draft = {
      ...state.user,
      displayName: ($('profileDisplayName')?.value || '').trim() || state.user.displayName,
      username: ($('profileUsernameInput')?.value || '').trim().toLowerCase() || state.user.username,
      bio: ($('profileBio')?.value || '').trim(),
      avatar: (state.user.displayName || state.user.username || 'U').charAt(0).toUpperCase(),
      avatarUrl: pendingAvatarUrl !== null ? pendingAvatarUrl : state.user.avatarUrl,
      color: getActiveProfileColor(),
      bannerPreset: pendingBannerUrl ? 'custom' : 'adaptive',
      bannerUrl: pendingBannerUrl !== null ? pendingBannerUrl : (state.user.bannerUrl || ''),
      bannerPosition: document.querySelector('#profileBannerPosPicker .fine-pill.active')?.dataset.bannerPos || 'center',
      bannerOverlay: document.querySelector('#profileBannerOverlayPicker .fine-pill.active')?.dataset.bannerOverlay || 'medium',
      avatarFrame: document.querySelector('#profileFramePicker .frame-opt-btn.selected')?.dataset.avatarFrame || 'none',
      nameStyle: document.querySelector('#profileNameStylePicker .style-opt-pill.active')?.dataset.nameStyle || 'gradient',
      cardStyle: ($('profileHoloToggle')?.checked && isUserPremium()) ? 'holo' : 'obsidian',
      moodStatus: document.querySelector('#profileMoodPicker .mood-pill.active')?.dataset.mood || '',
      statusText: ($('profileStatusText')?.value || '').trim(),
      location: ($('profileLocation')?.value || '').trim(),
      socialLink: ($('profileSocialLink')?.value || '').trim(),
      favoriteTitle: pendingFavoriteMovie?.title || '',
      favoriteMovie: pendingFavoriteMovie,
      favoriteQuote: ($('profileFavoriteQuote')?.value || '').trim(),
      cinemaTag: document.querySelector('#profileCinemaTagPicker .style-opt-pill.active')?.dataset.cinemaTag || '',
      favoriteGenres: getSelectedFavoriteGenres()
    };
    renderUserCardModal(draft, null);
  });

  $('changePasswordBtn')?.addEventListener('click', async () => {
    const currentPassword = $('profileCurrentPassword')?.value || '';
    const newPassword = $('profileNewPassword')?.value || '';
    const confirmPassword = $('profileConfirmPassword')?.value || '';
    if (!currentPassword) {
      showToast('Введите текущий пароль');
      return;
    }
    if (newPassword.length < 4) {
      showToast('Новый пароль должен быть не менее 4 символов');
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast('Пароли не совпадают');
      return;
    }
    const btn = $('changePasswordBtn');
    if (btn) btn.disabled = true;
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword })
      });
      if ($('profileCurrentPassword')) $('profileCurrentPassword').value = '';
      if ($('profileNewPassword')) $('profileNewPassword').value = '';
      if ($('profileConfirmPassword')) $('profileConfirmPassword').value = '';
      if ($('profileSecurityDetails')) $('profileSecurityDetails').open = false;
      showToast('Пароль успешно обновлён');
    } catch (err) {
      showToast(err.message || 'Не удалось обновить пароль');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('profileColorPicker').addEventListener('click', (e) => {
    const sw = e.target.closest('.color-swatch');
    if (!sw) return;
    document.querySelectorAll('#profileColorPicker .color-swatch').forEach(b => b.classList.remove('selected'));
    sw.classList.add('selected');
    const customWrap = $('profileCustomColorInput')?.closest('.color-custom-wrap');
    if (customWrap) customWrap.classList.remove('selected');
    if ($('profileCustomColorInput') && /^#[0-9a-f]{6}$/i.test(sw.dataset.color || '')) {
      $('profileCustomColorInput').value = sw.dataset.color;
    }
    if ($('profileCustomColorHex') && sw.dataset.color) {
      $('profileCustomColorHex').textContent = sw.dataset.color.toUpperCase();
    }
    $('profileBigAvatar').style.background = sw.dataset.color;
    syncProfileColorChrome(sw.dataset.color || '#10b981', sw.dataset.name || '');
  });

  document.querySelectorAll('.auth-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      authMode = tab.dataset.atab;
      document.querySelectorAll('.auth-tab').forEach(t => {
        const isAct = t === tab;
        t.classList.toggle('active', isAct);
        t.setAttribute('aria-selected', isAct ? 'true' : 'false');
      });
      const isReg = authMode === 'register';
      $('authDisplayNameGroup').style.display = isReg ? 'flex' : 'none';
      $('authAvatarGroup').style.display = isReg ? 'flex' : 'none';
      $('authSubmitBtn').textContent = isReg ? 'Создать аккаунт' : 'Войти';
      $('authError').classList.add('hidden');
    });
  });

  document.querySelectorAll('.avatar-picker').forEach(picker => {
    picker.addEventListener('click', (e) => {
      const btn = e.target.closest('.av-pick');
      if (!btn) return;
      picker.querySelectorAll('.av-pick').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      if (picker.id === 'profileAvatarPicker' && (pendingAvatarUrl === '' || (!pendingAvatarUrl && !state.user?.avatarUrl))) {
        $('profileBigAvatar').textContent = btn.dataset.av;
      }
    });
  });

  let authSubmitting = false;
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (authSubmitting) return;
    authSubmitting = true;
    const submitBtn = $('authSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;
    const errEl = $('authError');
    errEl.classList.add('hidden');
    const username = $('authUsername').value.trim();
    const password = $('authPassword').value;
    const displayName = $('authDisplayName').value.trim();
    const initialAv = (displayName || username || 'U').trim().charAt(0).toUpperCase() || 'U';

    try {
      const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const bodyPayload = authMode === 'register'
        ? { username, password, displayName, avatar: initialAv, avatarUrl: pendingRegisterAvatarUrl || '', lang: OULO_LANG }
        : { username, password };
      const data = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify(bodyPayload)
      });
      pendingRegisterAvatarUrl = '';
      syncRegisterAvatarPreview();
      applyServerUserData(data);
      closeModal('authModal');
      loadFriends();
      loadNotifications({ silent: state.currentView !== 'notifications' });
      try {
        const pendingRoom = sessionStorage.getItem('active_room_code');
        if (pendingRoom) {
          sessionStorage.removeItem('active_room_code');
          joinRoomByCode(pendingRoom);
        }
      } catch {}
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      authSubmitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  let profileSubmitting = false;
  $('profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (profileSubmitting) return;
    profileSubmitting = true;
    const submitBtn = $('profileForm')?.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    const displayName = $('profileDisplayName').value.trim();
    const username = ($('profileUsernameInput')?.value || '').trim().toLowerCase();
    const bio = $('profileBio').value.trim();
    const location = ($('profileLocation')?.value || '').trim().slice(0, 36);
    const socialLink = ($('profileSocialLink')?.value || '').trim().slice(0, 80);
    const favoriteTitle = (pendingFavoriteMovie?.title || '').trim().slice(0, 60);
    const favoriteMovie = pendingFavoriteMovie || null;
    const favoriteQuote = ($('profileFavoriteQuote')?.value || '').trim().slice(0, 110);
    const cinemaTag = document.querySelector('#profileCinemaTagPicker .style-opt-pill.active')?.dataset.cinemaTag || '';
    const avatar = (displayName || username || state.user.username || 'U').charAt(0).toUpperCase();
    const color = getActiveProfileColor();
    const selectedBannerPreset = pendingBannerUrl ? 'custom' : 'adaptive';
    const bannerPosition = document.querySelector('#profileBannerPosPicker .fine-pill.active')?.dataset.bannerPos || 'center';
    const bannerOverlay = document.querySelector('#profileBannerOverlayPicker .fine-pill.active')?.dataset.bannerOverlay || 'medium';
    const avatarFrame = document.querySelector('#profileFramePicker .frame-opt-btn.selected')?.dataset.avatarFrame || 'none';
    const nameStyle = document.querySelector('#profileNameStylePicker .style-opt-pill.active')?.dataset.nameStyle || 'gradient';
    const cardStyle = ($('profileHoloToggle')?.checked && isUserPremium()) ? 'holo' : 'obsidian';
    const moodStatus = document.querySelector('#profileMoodPicker .mood-pill.active')?.dataset.mood || '';
    const statusText = ($('profileStatusText')?.value || '').trim().slice(0, 48);
    const accentTheme = document.querySelector('#profileAccentPicker .accent-theme-btn.active')?.dataset.accentTheme || localStorage.getItem(ACCENT_THEME_KEY) || 'emerald';
    const favoriteGenres = getSelectedFavoriteGenres();
    const showcasePrivacy = document.querySelector('#profilePrivacyGrid .proxy-opt-btn.active')?.dataset.privacy || 'everyone';

    const payload = {
      username,
      displayName,
      bio,
      location,
      socialLink,
      favoriteTitle,
      favoriteMovie,
      favoriteQuote,
      cinemaTag,
      avatar,
      color,
      bannerPreset: pendingBannerUrl ? 'custom' : selectedBannerPreset,
      bannerPosition,
      bannerOverlay,
      avatarFrame,
      nameStyle,
      cardStyle,
      moodStatus,
      statusText,
      accentTheme,
      favoriteGenres,
      showcasePrivacy
    };
    if (pendingAvatarUrl !== null) {
      payload.avatarUrl = pendingAvatarUrl;
    }
    if (pendingBannerUrl !== null) {
      payload.bannerUrl = pendingBannerUrl;
    }

    // Immediate local cache fallback so customizations stick cleanly even before reload
    saveLocalProfilePrefs({
      bannerPreset: payload.bannerPreset,
      bannerUrl: pendingBannerUrl !== null ? pendingBannerUrl : (state.user?.bannerUrl || ''),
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
      favoriteMovie,
      favoriteQuote,
      cinemaTag,
      accentTheme,
      favoriteGenres,
      showcasePrivacy
    });

    try {
      const data = await api('/api/auth/profile', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      state.user = { ...state.user, ...payload, ...(data.user || {}) };
      if (data.token) state.token = data.token;
      pendingAvatarUrl = null;
      pendingBannerUrl = null;
      applyAccentTheme(state.user.accentTheme || accentTheme, { saveLocal: true });
      updateHeaderUser();
      if (state.token) socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: !!state.tvMode });
      closeModal('authModal');
      showToast('Профиль обновлён');
    } catch (err) {
      showToast(err.message);
    } finally {
      profileSubmitting = false;
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  // Public User Card Modal (inspect any user's profile & stats OR preview own draft)
  function renderUserCardModal(u, tasteMatch = null) {
    if (!u) return;
    const isPro = isTargetUserPremium(u);
    const cardStyle = resolveEffectiveCardStyle(u, u.cardStyle);
    if ($('ucCardStudio')) {
      $('ucCardStudio').dataset.cardStyle = cardStyle;
      $('ucCardStudio').dataset.proPass = isPro ? '1' : '0';
      $('ucCardStudio').classList.remove('is-flipped');
      applyProfileChromaticVars($('ucCardStudio'), u.color || '#00e676');
      bindInteractivePassScene('ucCardStudio', 'ucFlipFrontBtn', 'ucFlipBackBtn', 'ucCopyPassCodeBtn', 'ucPassCode');
    }
    $('ucAvatar')?.classList.toggle('is-pro-border', isPro);
    populatePassBack('uc', u, cardStyle, String(u.cinemaTag || '').trim());
    applyBannerElement($('ucCoverBanner'), u.bannerPreset || 'adaptive', u.bannerUrl || '', u.bannerPosition || 'center', u.bannerOverlay || 'medium');
    setAvatarElement($('ucAvatar'), u);
    $('ucDisplayName').textContent = u.displayName || u.username || 'Пользователь';
    $('ucDisplayName').dataset.nameStyle = u.nameStyle || 'gradient';
    $('ucUsername').textContent = `@${u.username || 'user'}`;
    if ($('ucCinemaTagBadge')) {
      const cTag = String(u.cinemaTag || '').trim();
      $('ucCinemaTagBadge').textContent = cTag;
      $('ucCinemaTagBadge').classList.toggle('hidden', !cTag);
    }
    const ucLoc = $('ucLocation');
    if (ucLoc) {
      const loc = String(u.location || '').trim();
      ucLoc.textContent = loc;
      ucLoc.classList.toggle('hidden', !loc);
    }
    const ucSoc = $('ucSocialLink');
    if (ucSoc) {
      const rawSoc = String(u.socialLink || '').trim();
      const href = formatSocialHref(rawSoc);
      if (rawSoc && href) {
        ucSoc.textContent = rawSoc.replace(/^https?:\/\/(?:www\.)?/i, '');
        ucSoc.href = href;
        ucSoc.classList.remove('hidden');
      } else {
        ucSoc.textContent = '';
        ucSoc.removeAttribute('href');
        ucSoc.classList.add('hidden');
      }
    }
    updateProfileMoodBadgeEl($('ucMoodBadge'), u.moodStatus || '', u.statusText || '');
    $('ucBio').textContent = u.bio || 'Участник oulo';
    const ucFavMov = normalizeFavMovieObj(u.favoriteMovie);
    renderCinemaTicketShowcase('uc', ucFavMov, u.favoriteTitle || '', u.favoriteQuote || '');
    const ucTicket = $('ucCinemaTicket');
    if (ucTicket) {
      ucTicket.classList.toggle('clickable', Boolean(ucFavMov && ucFavMov.id));
      ucTicket.onclick = (ucFavMov && ucFavMov.id) ? () => {
        $('userCardModal').classList.add('hidden');
        openMovieModal(ucFavMov);
      } : null;
    }

    const fgEl = $('ucFavGenres');
    if (fgEl) {
      const genres = Array.isArray(u.favoriteGenres) ? u.favoriteGenres.filter(Boolean) : [];
      if (genres.length > 0) {
        fgEl.innerHTML = genres.map(g => `<span class="uc-genre-tag">${esc(g)}</span>`).join('');
        fgEl.classList.remove('hidden');
      } else {
        fgEl.innerHTML = '';
        fgEl.classList.add('hidden');
      }
    }
    const st = u.stats || {};

    const tmBox = $('ucTasteMatchBox');
    if (tmBox) {
      const tm = tasteMatch;
      if (tm && (tm.matchPercent > 0 || (tm.theirBookmarks && tm.theirBookmarks.length > 0))) {
        tmBox.classList.remove('hidden');
        const sharedList = (tm.sharedMovies && tm.sharedMovies.length > 0) ? tm.sharedMovies : (tm.theirBookmarks || []).slice(0, 6);
        const sharedLabel = (tm.sharedMovies && tm.sharedMovies.length > 0)
          ? `Общие фильмы (${tm.sharedMovies.length}):`
          : 'В закладках:';
        tmBox.innerHTML = `
          <div class="taste-match-header">
            <span>Совпадение вкусов</span>
            <span class="taste-match-pct">${tm.matchPercent || 0}%</span>
          </div>
          <div class="taste-match-bar">
            <div class="taste-match-fill" style="width:${Math.max(6, tm.matchPercent || 0)}%"></div>
          </div>
          ${sharedList.length ? `
            <div style="font-size:0.72rem;color:var(--text-muted);margin-top:8px;">${esc(sharedLabel)}</div>
            <div class="taste-shared-strip">
              ${sharedList.map((m, idx) => `<button type="button" class="taste-shared-chip" data-tm-idx="${idx}">${esc(m.title)}</button>`).join('')}
            </div>
          ` : ''}
        `;
        tmBox.querySelectorAll('[data-tm-idx]').forEach(btn => {
          btn.onclick = () => {
            const mv = sharedList[Number(btn.dataset.tmIdx)];
            if (mv) {
              $('userCardModal').classList.add('hidden');
              openMovieModal(mv);
            }
          };
        });
      } else {
        tmBox.classList.add('hidden');
        tmBox.innerHTML = '';
      }
    }

    $('ucStatsGrid').innerHTML = `
      <div class="stat-card"><div class="stat-val">${(st.moviesWatched || 0) + (st.episodesWatched || 0)}</div><div class="stat-label">Просмотрено</div></div>
      <div class="stat-card"><div class="stat-val">${esc(formatWatchTime(st.watchSeconds || 0))}</div><div class="stat-label">Время</div></div>
      <div class="stat-card"><div class="stat-val">${st.friendsCount || 0}</div><div class="stat-label">Друзья</div></div>
    `;
    $('userCardModal').classList.remove('hidden');
  }

  async function openUserCard(userId) {
    if (!userId) return;
    if (state.user && userId === state.user.id) {
      openAuthModal();
      return;
    }
    try {
      const data = await api(`/api/users/${encodeURIComponent(userId)}`);
      if (!data.user) return;
      renderUserCardModal(data.user, data.tasteMatch);
    } catch {}
  }

  function handleLocalForcedLogout(toastMsg = 'Вы вышли из аккаунта') {
    if (state.room) leaveRoom();
    clearSavedWatchState();
    state.token = '';
    state.user = null;
    state.bookmarks = [];
    state.history = [];
    state.progress = {};
    state.friends = [];
    state.incomingRequests = [];
    state.outgoingRequests = [];
    state.notifications = [];
    state.notificationsUnread = 0;
    state.notificationsFilter = 'all';
    activeDmFriendId = null;
    roomActiveDmFriendId = null;
    lastFriendsRenderSig = '';
    if ($('friendsList')) $('friendsList').innerHTML = '';
    if ($('dmMessages')) $('dmMessages').innerHTML = '';
    if ($('roomDmMessages')) $('roomDmMessages').innerHTML = '';
    if ($('dmActiveBox')) $('dmActiveBox').classList.add('hidden');
    if ($('dmEmptyPrompt')) $('dmEmptyPrompt').classList.remove('hidden');
    updateDmBadges();
    updateNotificationsBadge();
    if (state.currentView === 'notifications') renderNotificationsView();
    updateHeaderUser();
    closeModal('authModal');
    if (toastMsg) showToast(toastMsg);
  }

  // --- ACTIVE LOGGED-IN DEVICES MANAGEMENT ---
  function getDeviceIconSvg(type) {
    if (type === 'mobile') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
    }
    if (type === 'tablet') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="2" width="16" height="20" rx="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';
    }
    if (type === 'tv') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="15" rx="2"/><polyline points="17 2 12 7 7 2"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  }

  function formatDeviceActivity(ts, isOnline) {
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    if (isOnline) return tr('Онлайн');
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (diffSec < 90) return tr('Только что');
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} ${tr('мин назад')}`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ${tr('ч назад')}`;
    try {
      const d = new Date(Number(ts || 0));
      return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  async function loadActiveDevices() {
    const listEl = $('activeDevicesList');
    const countEl = $('activeDevicesCount');
    const revokeAllBtn = $('revokeOtherDevicesBtn');
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    if (!listEl || !state.user) return;
    listEl.innerHTML = `<div class="devices-empty-hint">${esc(tr('Загрузка устройств...'))}</div>`;
    try {
      const data = await api('/api/auth/sessions');
      if (data.token && data.token !== state.token) {
        state.token = data.token;
        socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: !!state.tvMode });
      }
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      if (countEl) countEl.textContent = String(sessions.length);
      if (revokeAllBtn) revokeAllBtn.classList.toggle('hidden', sessions.length <= 1);
      if (!sessions.length) {
        listEl.innerHTML = `<div class="devices-empty-hint">${esc(tr('Нет активных устройств'))}</div>`;
        return;
      }
      listEl.innerHTML = '';
      sessions.forEach((s) => {
        const row = document.createElement('div');
        row.className = `device-row${s.isCurrent ? ' is-current' : ''}`;
        const metaParts = [];
        if (s.ip) metaParts.push(s.ip);
        metaParts.push(formatDeviceActivity(s.lastActiveAt, s.online));
        row.innerHTML = `
          <div class="device-row-left">
            <span class="device-icon" aria-hidden="true">${getDeviceIconSvg(s.deviceType)}</span>
            <div class="device-info">
              <div class="device-title-line">
                ${s.online ? '<span class="device-online-dot" aria-hidden="true"></span>' : ''}
                <span class="device-name">${esc(s.deviceName || 'Устройство')}</span>
                ${s.isCurrent ? `<span class="device-badge-current">${esc(tr('Это устройство'))}</span>` : ''}
              </div>
              <div class="device-meta">${esc(metaParts.join(' · '))}</div>
            </div>
          </div>
          <button type="button" class="pill-btn tiny device-logout-btn" data-revoke-sid="${esc(s.id)}">${esc(tr('Выйти'))}</button>
        `;
        const btn = row.querySelector('[data-revoke-sid]');
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          try {
            const res = await api(`/api/auth/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
            if (res.isCurrent) {
              handleLocalForcedLogout(tr('Вы вышли с этого устройства'));
              return;
            }
            showToast(`${tr('Устройство отключено')}: ${s.deviceName || ''}`);
            loadActiveDevices();
          } catch (err) {
            btn.disabled = false;
            showToast(err.message || tr('Не удалось выйти с устройства'));
          }
        });
        listEl.appendChild(row);
      });
    } catch (err) {
      listEl.innerHTML = `<div class="devices-empty-hint">${esc(err.message || tr('Не удалось загрузить устройства'))}</div>`;
    }
  }

  $('refreshDevicesBtn')?.addEventListener('click', () => loadActiveDevices());
  $('revokeOtherDevicesBtn')?.addEventListener('click', async () => {
    const btn = $('revokeOtherDevicesBtn');
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/auth/sessions/revoke-others', { method: 'POST' });
      showToast(res.revokedCount > 0 ? `${tr('Завершено сеансов')}: ${res.revokedCount}` : tr('Других активных устройств нет'));
      loadActiveDevices();
    } catch (err) {
      showToast(err.message || tr('Ошибка завершения сеансов'));
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    handleLocalForcedLogout('Вы вышли из аккаунта');
  });

  async function ensureAuthenticated() {
    if (state.user && (!state.user.username || !state.user.username.startsWith('guest_'))) {
      return true;
    }
    openAuthModal();
    showToast('Войдите или зарегистрируйтесь для продолжения');
    return false;
  }

  // ================= CATALOG (LAMPA x TMDB) =================
  let catalogLoading = false;
  let catalogHasMore = true;
  let catalogReqSeq = 0;
  let sentinelIntersecting = false;
  const seenCatalogIds = new Set();
  const catalogTabCache = new Map();
  const CATALOG_TAB_CACHE_TTL = 4 * 60 * 1000;
  const movieByKeyMap = new Map();

  function indexMoviesForFastLookup(list) {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || !m.id) continue;
      movieByKeyMap.set(movieKey(m), m);
      movieByKeyMap.set(String(m.id), m);
    }
  }

  async function loadCatalog(reset = true) {
    if (!reset && (catalogLoading || !catalogHasMore)) return;
    $('heroBanner').classList.toggle('hidden', !!state.searchQuery);
    const reqId = ++catalogReqSeq;
    catalogLoading = true;

    const loaderEl = $('catalogInfiniteLoader');
    const tabCacheKey = !state.searchQuery ? `${OULO_LANG}:${state.category}` : '';
    let instantData = null;

    if (reset) {
      state.page = 1;
      catalogHasMore = true;
      seenCatalogIds.clear();

      // 1. Zero-RTT server-bootstrapped initial feed (0ms render on first page load!)
      if (!state.searchQuery && window.__OULO_INIT_FEED__) {
        const bootFeed = window.__OULO_INIT_FEED__;
        if (bootFeed.category === state.category && bootFeed.lang === OULO_LANG && Array.isArray(bootFeed.results) && bootFeed.results.length > 0) {
          instantData = bootFeed;
          catalogTabCache.set(tabCacheKey, { time: Date.now(), data: bootFeed });
          window.__OULO_INIT_FEED__ = null;
        }
      }
      // 2. Client-side RAM cache for instant category tab switching
      if (!instantData && tabCacheKey) {
        const cachedTab = catalogTabCache.get(tabCacheKey);
        if (cachedTab && (Date.now() - cachedTab.time) < CATALOG_TAB_CACHE_TTL) {
          instantData = cachedTab.data;
        }
      }

      if (!instantData) {
        const skelCount = window.innerWidth <= 600 ? 6 : 12;
        let skelHtml = '';
        for (let i = 0; i < skelCount; i++) {
          skelHtml += '<div class="oulo-skel-card" aria-hidden="true"><div class="oulo-skel-poster oulo-skel"></div><div class="oulo-skel-line oulo-skel"></div><div class="oulo-skel-line short oulo-skel"></div></div>';
        }
        $('catalogGrid').innerHTML = skelHtml;
      }
      if (loaderEl) loaderEl.classList.add('hidden');
    } else if (loaderEl) {
      loaderEl.classList.remove('hidden');
    }

    try {
      let data = instantData;
      if (!data) {
        if (state.searchQuery) {
          data = await api(`/api/catalog/search?q=${encodeURIComponent(state.searchQuery)}&page=${state.page}&lang=${OULO_LANG}`);
        } else {
          data = await api(`/api/catalog/feed?category=${encodeURIComponent(state.category)}&page=${state.page}&lang=${OULO_LANG}`);
          if (state.page === 1 && tabCacheKey && Array.isArray(data?.results) && data.results.length > 0) {
            catalogTabCache.set(tabCacheKey, { time: Date.now(), data });
          }
        }
      }
      if (reqId !== catalogReqSeq) return;

      const rawItems = data.results || [];
      const items = [];
      for (const it of rawItems) {
        const key = `${it.type || 'm'}_${it.id}`;
        if (!seenCatalogIds.has(key)) {
          seenCatalogIds.add(key);
          items.push(it);
        }
      }

      if (reset) {
        $('catalogGrid').innerHTML = '';
        if (items.length === 0) {
          $('catalogGrid').innerHTML = `
            <div class="state-card">
              <h3>${state.searchQuery ? 'Ничего не найдено' : 'Каталог пуст'}</h3>
              <p>${state.searchQuery ? `По запросу «${esc(state.searchQuery)}» фильмов и сериалов не нашлось.` : 'Не удалось получить подборку.'}</p>
              <button type="button" class="btn primary" id="catalogResetEmptyBtn">${state.searchQuery ? 'Сбросить поиск' : 'Обновить'}</button>
            </div>
          `;
          $('catalogResetEmptyBtn')?.addEventListener('click', () => {
            if (state.searchQuery) {
              state.searchQuery = '';
              $('globalSearchInput').value = '';
              $('clearSearchBtn')?.classList.add('hidden');
            }
            loadCatalog(true);
          });
        } else if (!state.searchQuery && state.page === 1 && state.category !== 'upcoming') {
          const availableItems = items.filter(m => m && !isMovieUnavailable(m));
          const withWideArt = availableItems.filter(m => m.has_backdrop !== false && m.backdrop && m.backdrop_path);
          const withAnyArt = availableItems.filter(m => m.backdrop || m.poster);
          const spotlight = (withWideArt.length >= 3 ? withWideArt : (withAnyArt.length ? withAnyArt : availableItems)).slice(0, 5);
          if (spotlight.length > 0) setHeroSlides(spotlight);
        }
      }
      renderPosterCards(items, $('catalogGrid'), false, reset);
      state.catalogItems = reset ? items : [...(state.catalogItems || []), ...items];
      indexMoviesForFastLookup(items);
      if (reset && items.length > 0 && state.tvMode) {
        setTimeout(() => {
          const firstCard = $('catalogGrid').querySelector('.poster-card');
          const cur = document.activeElement;
          const inSearch = cur && cur.id === 'globalSearchInput';
          const inModal = cur && cur.closest && cur.closest('.modal-backdrop:not(.hidden)');
          if (firstCard && !inSearch && !inModal && (!cur || cur === document.body || !isElemVisible(cur))) {
            setTvFocusedElement(firstCard, { scroll: false });
          }
        }, 120);
      }

      const totalPages = data.total_pages || 1;
      catalogHasMore = state.page < totalPages && rawItems.length > 0;
      $('loadMoreCatalogBtn')?.classList.add('hidden');
    } catch (e) {
      if (reqId !== catalogReqSeq) return;
      if (reset) {
        $('catalogGrid').innerHTML = `
          <div class="state-card">
            <h3>Не удалось загрузить каталог</h3>
            <p>${esc(e.message || 'Проверьте подключение к интернету')}</p>
            <button type="button" class="btn primary" id="catalogRetryBtn">Повторить</button>
          </div>
        `;
        $('catalogRetryBtn')?.addEventListener('click', () => loadCatalog(true));
      }
      catalogHasMore = false;
    } finally {
      if (reqId === catalogReqSeq) {
        catalogLoading = false;
        if (loaderEl) loaderEl.classList.add('hidden');
        // If viewport is large and sentinel is still within prefetch zone, load next page
        if (sentinelIntersecting && catalogHasMore && state.currentView === 'explore') {
          requestAnimationFrame(() => {
            if (sentinelIntersecting && !catalogLoading && catalogHasMore && state.currentView === 'explore') {
              state.page++;
              loadCatalog(false);
            }
          });
        }
      }
    }
  }

  const movieAvailabilityCache = new Map();

  function isMovieUnavailable(movie) {
    if (!movie) return true;
    const key = movieKey(movie);
    if (movieAvailabilityCache.has(key)) {
      return movieAvailabilityCache.get(key) === false;
    }
    if (movie.available === false || movie.is_upcoming === true) return true;
    const relStr = movie.release_date || movie.first_air_date || '';
    if (relStr) {
      const relMs = Date.parse(`${relStr}T00:00:00Z`);
      if (Number.isFinite(relMs) && relMs > Date.now()) return true;
      if (!movie.vote_average && Number.isFinite(relMs) && relMs > Date.now() - 14 * 86400 * 1000) return true;
    } else if (movie.year && Number(movie.year) > new Date().getUTCFullYear()) {
      return true;
    }
    return false;
  }

  function applyMovieAvailabilityUi(m) {
    if (!m) return;
    const unavailable = isMovieUnavailable(m);
    const isTv = m.type === 'tv' || m.serial === 1;
    const prog = !unavailable ? getMergedMovieProgress(m) : null;
    const resumeTag = !unavailable ? formatResumeBadge(prog, isTv) : '';

    if ($('modalRating')) {
      $('modalRating').textContent = unavailable
        ? '★ Скоро'
        : (m.vote_average ? `★ ${m.vote_average}` : '★ Скоро');
    }
    if ($('modalStartPublicRoomLabel')) {
      $('modalStartPublicRoomLabel').textContent = unavailable
        ? 'Скоро на сайте'
        : (resumeTag ? 'Продолжить просмотр' : (isTv ? 'Смотреть сериал' : 'Смотреть фильм'));
    }
    const resumeTagEl = $('modalResumeTag');
    if (resumeTagEl) {
      resumeTagEl.textContent = resumeTag;
      resumeTagEl.classList.toggle('hidden', !resumeTag);
    }
    const actionIds = ['modalStartPublicRoomBtn', 'modalStartPrivateRoomBtn', 'modalPlayInCurrentRoomBtn', 'modalAddToQueueBtn'];
    for (const bid of actionIds) {
      const b = $(bid);
      if (!b) continue;
      b.disabled = unavailable;
      b.classList.toggle('is-unavailable', unavailable);
      b.setAttribute('aria-disabled', unavailable ? 'true' : 'false');
    }
  }

  const LOCK_BADGE_SVG = '<svg class="lock-badge-ico" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

  function markMovieUnavailableInUi(movie) {
    if (!movie) return;
    const key = movieKey(movie);
    movie.available = false;
    movie.is_upcoming = true;
    movieAvailabilityCache.set(key, false);
    // Invalidate local tab caches so "Скоро" immediately shows this title and normal tabs hide it
    try { catalogTabCache.clear(); } catch {}
    document.querySelectorAll(`.poster-card[data-movie-key="${CSS.escape(key)}"]`).forEach(card => {
      // Remove locked card immediately from active non-upcoming catalog tabs (keep in search & upcoming tab!)
      const inCatalogGrid = card.parentElement && card.parentElement.id === 'catalogGrid';
      if (inCatalogGrid && !state.searchQuery && state.category !== 'upcoming') {
        card.remove();
        return;
      }
      card.classList.add('upcoming-locked');
      const art = card.querySelector('.poster-art');
      if (!art) return;
      let badge = art.querySelector('.poster-rating');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'poster-rating upcoming';
        art.appendChild(badge);
      } else {
        badge.classList.add('upcoming');
      }
      badge.innerHTML = `${LOCK_BADGE_SVG}<span>Скоро</span>`;
    });
    if (state.selectedMovie && movieKey(state.selectedMovie) === key) {
      state.selectedMovie.available = false;
      state.selectedMovie.is_upcoming = true;
      applyMovieAvailabilityUi(state.selectedMovie);
    }
  }

  function reportMovieUnavailableOnAllBalancers(movie) {
    if (!movie || !movie.id) return;
    markMovieUnavailableInUi(movie);
    fetch('/api/availability/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ movie, lang: OULO_LANG, available: false })
    }).catch(() => {});
  }

  async function checkMovieSourcesAvailable(movie) {
    if (!movie || isMovieUnavailable(movie)) return false;
    const key = movieKey(movie);
    if (movieAvailabilityCache.has(key)) return movieAvailabilityCache.get(key);
    return true;
  }

  // Right-size TMDB CDN images to match their UI container (prevents 33MB 4K /original/ GPU decode stalls on hover!)
  function sizeTmdbImg(url, size) {
    if (!url || !size) return url || '';
    return String(url).replace(/\/t\/p\/(?:original|w\d+)\//i, `/t/p/${size}/`);
  }

  function updateHeroPeekCards() {
    if (state.tvMode) return;
    const slides = state.heroSlides || [];
    const total = slides.length;
    const prevBtn = $('heroPeekPrev');
    const nextBtn = $('heroPeekNext');
    if (!prevBtn || !nextBtn) return;
    if (total <= 1) {
      prevBtn.classList.add('hidden');
      nextBtn.classList.add('hidden');
      return;
    }
    prevBtn.classList.remove('hidden');
    nextBtn.classList.remove('hidden');
    const prevMovie = slides[(state.heroSlideIdx - 1 + total) % total];
    const nextMovie = slides[(state.heroSlideIdx + 1) % total];
    const prevBg = sizeTmdbImg(prevMovie ? (prevMovie.backdrop || prevMovie.poster_hq || prevMovie.poster || '') : '', 'w780');
    const nextBg = sizeTmdbImg(nextMovie ? (nextMovie.backdrop || nextMovie.poster_hq || nextMovie.poster || '') : '', 'w780');
    if ($('heroPeekPrevBg')) $('heroPeekPrevBg').style.backgroundImage = prevBg ? `url("${encodeURI(prevBg)}")` : 'none';
    if ($('heroPeekNextBg')) $('heroPeekNextBg').style.backgroundImage = nextBg ? `url("${encodeURI(nextBg)}")` : 'none';
    if ($('heroPeekPrevTitle')) $('heroPeekPrevTitle').textContent = prevMovie?.title || '';
    if ($('heroPeekNextTitle')) $('heroPeekNextTitle').textContent = nextMovie?.title || '';
  }

  let heroAutoTimer = null;
  let heroHoverPaused = false;
  let heroSlideAnimTimer = null;

  function setHeroSlides(slides) {
    state.heroSlides = Array.isArray(slides) ? slides.filter(Boolean) : [];
    state.heroSlideIdx = 0;
    renderHeroDots();
    if (state.heroSlides.length > 0) {
      setHeroMovie(state.heroSlides[0], 0);
      // Pre-decode all Hero slide logos immediately so slide transitions are 0ms instant
      state.heroSlides.forEach(m => prefetchMovieLogo(m));
    }
    restartHeroAutoplay();
  }

  function renderHeroDots() {
    const dotsEl = $('heroDots');
    const ctrls = $('heroControls');
    const total = state.heroSlides.length;
    if (ctrls) ctrls.classList.toggle('hidden', total <= 1);
    if (!dotsEl) return;
    dotsEl.innerHTML = '';
    for (let i = 0; i < total; i++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hero-dot' + (i === state.heroSlideIdx ? ' active' : '');
      btn.setAttribute('aria-label', `Слайд ${i + 1}`);
      btn.addEventListener('click', () => {
        if (i === state.heroSlideIdx) return;
        const dir = i > state.heroSlideIdx ? 1 : -1;
        state.heroSlideIdx = i;
        setHeroMovie(state.heroSlides[i], dir);
        restartHeroAutoplay();
      });
      dotsEl.appendChild(btn);
    }
  }

  function restartHeroAutoplay() {
    if (heroAutoTimer) {
      clearInterval(heroAutoTimer);
      heroAutoTimer = null;
    }
    if (state.tvMode || prefersReducedMotion() || state.heroSlides.length <= 1) return;
    heroAutoTimer = setInterval(() => {
      if (heroHoverPaused || document.hidden || state.currentView !== 'explore' || state.searchQuery) return;
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
      stepHeroSlide(1);
    }, 9000);
  }

  function stepHeroSlide(delta) {
    const total = state.heroSlides.length;
    if (total <= 1) return;
    state.heroSlideIdx = (state.heroSlideIdx + delta + total) % total;
    setHeroMovie(state.heroSlides[state.heroSlideIdx], delta >= 0 ? 1 : -1);
    restartHeroAutoplay();
  }

  // ================= KINOPOISK-STYLE OFFICIAL MOVIE TITLE LOGOS (HERO + MODAL) =================
  const movieLogoCache = new Map();
  const movieLogoInFlight = new Map();
  const preloadedLogoSet = new Set();
  const logoDarkCache = new Map();
  let logoProbeCanvas = null;
  let logoProbeCtx = null;

  function detectDarkLogo(img, url) {
    if (!url || !img || !img.naturalWidth || !img.naturalHeight) return false;
    if (logoDarkCache.has(url)) return logoDarkCache.get(url);
    try {
      if (!logoProbeCanvas) {
        logoProbeCanvas = document.createElement('canvas');
        logoProbeCanvas.width = 28;
        logoProbeCanvas.height = 12;
        logoProbeCtx = logoProbeCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!logoProbeCtx) return false;
      logoProbeCtx.clearRect(0, 0, 28, 12);
      logoProbeCtx.drawImage(img, 0, 0, 28, 12);
      const px = logoProbeCtx.getImageData(0, 0, 28, 12).data;
      let lumSum = 0;
      let count = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 85) continue;
        lumSum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
        count++;
      }
      const isDark = count > 8 && (lumSum / count) < 42;
      logoDarkCache.set(url, isDark);
      return isDark;
    } catch {
      return false;
    }
  }

  function preloadLogoImage(url) {
    if (!url || preloadedLogoSet.has(url)) return;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      preloadedLogoSet.add(url);
      detectDarkLogo(img, url);
    };
    img.src = url;
  }

  async function fetchMovieLogoCached(movie) {
    if (!movie || !movie.id) return { logo: '', logo_lang: '' };
    const key = `${movie.type || 'movie'}:${movie.id}`;
    if (movie.logo) {
      const entry = { logo: movie.logo, logo_lang: movie.logo_lang || '' };
      movieLogoCache.set(key, entry);
      preloadLogoImage(entry.logo);
      return entry;
    }
    if (movieLogoCache.has(key)) return movieLogoCache.get(key);
    if (movieLogoInFlight.has(key)) return movieLogoInFlight.get(key);

    const p = api(`/api/catalog/logo?id=${encodeURIComponent(movie.id)}&type=${encodeURIComponent(movie.type || 'movie')}&lang=${OULO_LANG}`)
      .then((data) => {
        const entry = { logo: data?.logo || '', logo_lang: data?.logo_lang || '' };
        movieLogoCache.set(key, entry);
        if (entry.logo) {
          movie.logo = entry.logo;
          movie.logo_lang = entry.logo_lang;
          preloadLogoImage(entry.logo);
        }
        return entry;
      })
      .catch(() => ({ logo: '', logo_lang: '' }))
      .finally(() => {
        movieLogoInFlight.delete(key);
      });

    movieLogoInFlight.set(key, p);
    return p;
  }

  function prefetchMovieLogo(movie) {
    if (!movie || !movie.id) return;
    if (movie.logo) {
      movieLogoCache.set(`${movie.type || 'movie'}:${movie.id}`, { logo: movie.logo, logo_lang: movie.logo_lang || '' });
      preloadLogoImage(movie.logo);
      return;
    }
    fetchMovieLogoCached(movie).catch(() => {});
  }

  const titleLogoSeq = { hero: 0, modal: 0 };
  function applyTitleLogoUi(slot, movie, logoUrl, logoLang) {
    const wrapEl = $(slot === 'hero' ? 'heroTitleLogoWrap' : 'modalTitleLogoWrap');
    const imgEl = $(slot === 'hero' ? 'heroTitleLogo' : 'modalTitleLogo');
    const titleEl = $(slot === 'hero' ? 'heroTitle' : 'modalTitle');
    const origEl = slot === 'modal' ? $('modalOrigTitle') : null;
    if (!wrapEl || !imgEl || !titleEl) return;

    const seq = ++titleLogoSeq[slot];
    const showTextOnly = () => {
      wrapEl.classList.add('hidden');
      imgEl.classList.remove('is-loaded', 'is-dark-logo');
      titleEl.classList.remove('hidden', 'is-logo-caption');
      if (origEl && movie) {
        const orig = movie.original_title && movie.original_title !== movie.title ? movie.original_title : '';
        origEl.classList.toggle('hidden', !orig);
      }
    };

    if (!logoUrl) {
      showTextOnly();
      return;
    }

    const revealLogo = (instant = false) => {
      if (titleLogoSeq[slot] !== seq) return;
      preloadedLogoSet.add(logoUrl);
      const isDark = detectDarkLogo(imgEl, logoUrl);
      imgEl.classList.toggle('is-dark-logo', isDark);
      wrapEl.classList.remove('hidden');

      const titleStr = String(movie?.title || '').trim();
      const origStr = String(movie?.original_title || '').trim();
      const isNativeLogo = logoLang === OULO_LANG;
      const titleMatchesOrig = !!(origStr && titleStr.toLowerCase() === origStr.toLowerCase());

      if (isNativeLogo || titleMatchesOrig || (OULO_LANG === 'ru' && !/[а-яё]/i.test(titleStr))) {
        titleEl.classList.add('hidden');
        titleEl.classList.remove('is-logo-caption');
      } else {
        titleEl.classList.remove('hidden');
        titleEl.classList.add('is-logo-caption');
        if (origEl) origEl.classList.add('hidden');
      }

      if (instant) {
        imgEl.classList.add('is-loaded');
      } else {
        requestAnimationFrame(() => {
          if (titleLogoSeq[slot] !== seq) return;
          imgEl.classList.add('is-loaded');
        });
      }
    };

    // Fast path: already preloaded in browser cache -> render immediately in the SAME frame (0ms, zero text flash!)
    if (preloadedLogoSet.has(logoUrl)) {
      imgEl.alt = movie?.title || '';
      imgEl.onload = () => revealLogo(true);
      imgEl.onerror = () => { if (titleLogoSeq[slot] === seq) showTextOnly(); };
      if (imgEl.getAttribute('src') !== logoUrl) imgEl.src = logoUrl;
      revealLogo(true);
      return;
    }

    // Cold path: keep text title visible while image downloads, then swap cleanly
    showTextOnly();
    imgEl.alt = movie?.title || '';
    imgEl.onload = () => revealLogo(false);
    imgEl.onerror = () => {
      if (titleLogoSeq[slot] !== seq) return;
      showTextOnly();
    };
    if (imgEl.getAttribute('src') === logoUrl && imgEl.complete && imgEl.naturalWidth > 0) {
      revealLogo(true);
    } else {
      imgEl.src = logoUrl;
    }
  }

  function setHeroMovie(movie, slideDir = 0) {
    if (!movie) return;
    const prevMovie = state.heroMovie;
    state.heroMovie = movie;
    const bgEl = $('heroBackdrop');
    const prevEl = $('heroBackdropPrev');
    const contentEl = $('heroContent');
    const bgUrl = sizeTmdbImg(movie.backdrop || movie.poster_hq || movie.poster || '', 'w1280');
    const isPortraitOnly = movie.has_backdrop === false || (!movie.backdrop_path && !movie.backdrop);
    const nextBgCss = bgUrl ? `url("${encodeURI(bgUrl)}")` : 'none';
    if (bgEl) bgEl.classList.toggle('is-portrait-art', isPortraitOnly);

    if (slideDir !== 0 && prevMovie && bgEl && prevEl && !state.tvMode && !prefersReducedMotion()) {
      clearTimeout(heroSlideAnimTimer);
      prevEl.style.backgroundImage = bgEl.style.backgroundImage || 'none';
      prevEl.classList.remove('hero-out-left', 'hero-out-right');
      bgEl.classList.remove('hero-in-left', 'hero-in-right');
      if (contentEl) contentEl.classList.remove('hero-content-in-left', 'hero-content-in-right');
      void bgEl.offsetWidth;
      bgEl.style.backgroundImage = nextBgCss;
      prevEl.classList.add(slideDir > 0 ? 'hero-out-left' : 'hero-out-right');
      bgEl.classList.add(slideDir > 0 ? 'hero-in-right' : 'hero-in-left');
      if (contentEl) contentEl.classList.add(slideDir > 0 ? 'hero-content-in-right' : 'hero-content-in-left');
      heroSlideAnimTimer = setTimeout(() => {
        prevEl.classList.remove('hero-out-left', 'hero-out-right');
        bgEl.classList.remove('hero-in-left', 'hero-in-right');
        if (contentEl) contentEl.classList.remove('hero-content-in-left', 'hero-content-in-right');
      }, 460);
    } else if (bgEl) {
      bgEl.style.backgroundImage = nextBgCss;
    }

    $('heroType').textContent = movie.type === 'tv' ? 'Сериал' : 'Фильм';
    $('heroRating').textContent = movie.vote_average ? `★ ${movie.vote_average}` : '★ Новинка';
    $('heroYear').textContent = movie.year || '';
    $('heroTitle').textContent = movie.title;
    const cachedHeroLogo = movie.logo ? { logo: movie.logo, logo_lang: movie.logo_lang || '' } : movieLogoCache.get(`${movie.type || 'movie'}:${movie.id}`);
    if (cachedHeroLogo && cachedHeroLogo.logo) {
      applyTitleLogoUi('hero', movie, cachedHeroLogo.logo, cachedHeroLogo.logo_lang);
    } else {
      applyTitleLogoUi('hero', movie, '', '');
      fetchMovieLogoCached(movie).then((info) => {
        if (info.logo && state.heroMovie && String(state.heroMovie.id) === String(movie.id)) {
          applyTitleLogoUi('hero', movie, info.logo, info.logo_lang);
        }
      }).catch(() => {});
    }
    if ($('heroOverview')) {
      $('heroOverview').textContent = movie.overview || '';
      $('heroOverview').classList.toggle('hidden', !movie.overview);
    }
    const total = Math.max(1, state.heroSlides.length || 1);
    const curNum = String((state.heroSlideIdx || 0) + 1).padStart(2, '0');
    const totNum = String(total).padStart(2, '0');
    if ($('heroSlideCounter')) $('heroSlideCounter').textContent = `${curNum} / ${totNum}`;
    document.querySelectorAll('#heroDots .hero-dot').forEach((d, idx) => {
      d.classList.toggle('active', idx === state.heroSlideIdx);
    });
    updateHeroPeekCards();
  }

  $('heroPrevBtn')?.addEventListener('click', () => stepHeroSlide(-1));
  $('heroNextBtn')?.addEventListener('click', () => stepHeroSlide(1));
  $('heroPeekPrev')?.addEventListener('click', () => stepHeroSlide(-1));
  $('heroPeekNext')?.addEventListener('click', () => stepHeroSlide(1));
  $('heroBanner')?.addEventListener('mouseenter', () => { heroHoverPaused = true; });
  $('heroBanner')?.addEventListener('mouseleave', () => { heroHoverPaused = false; });

  // Swipe left/right on Hero Spotlight to flip featured films
  (function setupHeroSwipe() {
    const hb = $('heroBanner');
    if (!hb) return;
    let sx = 0, sy = 0;
    hb.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) return;
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      heroHoverPaused = true;
    }, { passive: true });
    hb.addEventListener('touchend', (e) => {
      heroHoverPaused = false;
      const t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      const dx = t.clientX - sx;
      const dy = t.clientY - sy;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        stepHeroSlide(dx < 0 ? 1 : -1);
      }
    }, { passive: true });
  })();

  $('heroWatchPartyBtn')?.addEventListener('click', () => {
    if (state.heroMovie) startRoomWithMovie(state.heroMovie, true);
  });

  // Event delegation helper for movie grids so zero per-card listeners are needed
  function setupGridDelegation(gridEl) {
    if (!gridEl || gridEl._delegatedBound) return;
    gridEl._delegatedBound = true;
    const resolveCardItem = (cardEl) => {
      if (!cardEl) return null;
      const mKey = cardEl.dataset.movieKey || '';
      const movieId = cardEl.dataset.movieId || '';
      if (mKey && movieByKeyMap.has(mKey)) return movieByKeyMap.get(mKey);
      if (movieId && movieByKeyMap.has(movieId)) return movieByKeyMap.get(movieId);
      const matchItem = (x) => x && (mKey ? movieKey(x) === mKey : String(x.id) === String(movieId));
      const found = (state.catalogItems || []).find(matchItem) ||
             (state.bookmarks || []).find(matchItem) ||
             (state.history || []).map(h => h.movie).find(matchItem) || null;
      if (found) indexMoviesForFastLookup([found]);
      return found;
    };
    const activateCard = (cardEl) => {
      const item = resolveCardItem(cardEl);
      if (item) openMovieModal(item);
    };
    // Debounced hover-intent logo prefetch (avoids firing fetches & image decodes while sweeping across cards)
    let prefetchHoverTimer = null;
    let lastPrefetchCard = null;
    const runPrefetchForCard = (card) => {
      if (!card) return;
      const item = resolveCardItem(card);
      if (item) prefetchMovieLogo(item);
    };
    const prefetchCardOnHover = (e) => {
      const card = e.target && e.target.closest ? e.target.closest('.poster-card') : null;
      if (!card || card === lastPrefetchCard) return;
      lastPrefetchCard = card;
      clearTimeout(prefetchHoverTimer);
      prefetchHoverTimer = setTimeout(() => {
        prefetchHoverTimer = null;
        runPrefetchForCard(card);
      }, 160);
    };
    gridEl.addEventListener('mouseover', prefetchCardOnHover, { passive: true });
    gridEl.addEventListener('mouseleave', () => {
      clearTimeout(prefetchHoverTimer);
      prefetchHoverTimer = null;
      lastPrefetchCard = null;
    }, { passive: true });
    gridEl.addEventListener('focusin', (e) => {
      const card = e.target && e.target.closest ? e.target.closest('.poster-card') : null;
      if (card) runPrefetchForCard(card);
    }, { passive: true });
    gridEl.addEventListener('touchstart', (e) => {
      const card = e.target && e.target.closest ? e.target.closest('.poster-card') : null;
      if (card) runPrefetchForCard(card);
    }, { passive: true });
    gridEl.addEventListener('click', (e) => {
      const card = e.target.closest('.poster-card');
      if (card) activateCard(card);
    });
    gridEl.addEventListener('keydown', (e) => {
      if (!isTvSelectKey(e)) return;
      const card = e.target.closest('.poster-card');
      if (card) {
        e.preventDefault();
        e.stopPropagation();
        activateCard(card);
      }
    });
  }

  function renderPosterCards(items, container, clear = true, eagerFirstRow = false) {
    if (clear) container.innerHTML = '';
    if (!items.length && clear) {
      container.innerHTML = '<div class="state-card"><h3>Пока пусто</h3></div>';
      return;
    }
    if (!items.length) return;

    // Ensure delegated clicks & keydowns are active on container
    setupGridDelegation(container);
    indexMoviesForFastLookup(items);

    const frag = document.createDocumentFragment();
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      // Use <div role="button"> instead of <button>: old Chromium/Tizen LayoutButton shrinks block children to text width!
      const card = document.createElement('div');
      card.setAttribute('role', 'button');
      const unavailable = isMovieUnavailable(item);
      card.className = 'poster-card tv-focusable' + (unavailable ? ' upcoming-locked' : '');
      card.tabIndex = 0;
      card.setAttribute('aria-label', item.title || 'Фильм');
      card.dataset.movieId = String(item.id);
      card.dataset.movieKey = movieKey(item);
      const posterUrl = sizeTmdbImg(item.poster || item.backdrop || '', 'w342');
      const loadAttr = (eagerFirstRow && idx < 8) ? 'eager' : 'lazy';
      const prioAttr = (eagerFirstRow && idx < 4) ? ' fetchpriority="high"' : '';
      const artHtml = posterUrl
        ? `<img src="${esc(posterUrl)}" width="200" height="300" loading="${loadAttr}"${prioAttr} decoding="async" alt="${esc(item.title)}" />`
        : `<span class="poster-fallback-txt">${esc(item.title || 'Без постера')}</span>`;
      const ratingBadgeHtml = unavailable
        ? `<span class="poster-rating upcoming">${LOCK_BADGE_SVG}<span>Скоро</span></span>`
        : (item.vote_average ? `<span class="poster-rating">★ ${esc(item.vote_average)}</span>` : '');
      card.innerHTML = `
        <div class="poster-art ${posterUrl ? '' : 'poster-fallback'}">
          ${artHtml}
          ${ratingBadgeHtml}
          <span class="poster-type">${item.type === 'tv' ? 'Сериал' : 'Фильм'}</span>
        </div>
        <div class="poster-title">${esc(item.title)}</div>
        <div class="poster-sub">${esc(item.year || '')}</div>
      `;
      const img = card.querySelector('img');
      if (img) {
        img.onerror = () => {
          const art = img.parentElement;
          img.remove();
          if (art) {
            art.classList.add('poster-fallback');
            const sp = document.createElement('span');
            sp.textContent = item.title || 'Нет постера';
            art.prepend(sp);
          }
        };
      }
      frag.appendChild(card);
    }
    container.appendChild(frag);
  }

  // Category bar
  document.querySelectorAll('#categoryBar .cat-pill').forEach(pill => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('#categoryBar .cat-pill').forEach(p => p.classList.remove('active'));
      pill.classList.add('active');
      state.category = pill.dataset.cat;
      state.searchQuery = '';
      $('globalSearchInput').value = '';
      $('clearSearchBtn').classList.add('hidden');
      loadCatalog(true);
    });
  });

  $('loadMoreCatalogBtn')?.addEventListener('click', () => {
    if (!catalogLoading && catalogHasMore) {
      state.page++;
      loadCatalog(false);
    }
  });

  // Zero-jank Infinite Scroll via IntersectionObserver
  const sentinelEl = $('catalogScrollSentinel');
  if (sentinelEl && 'IntersectionObserver' in window) {
    const viewRoot = document.querySelector('.view-container') || null;
    const io = new IntersectionObserver((entries) => {
      const entry = entries[0];
      sentinelIntersecting = !!entry?.isIntersecting;
      if (sentinelIntersecting && !catalogLoading && catalogHasMore && state.currentView === 'explore') {
        state.page++;
        loadCatalog(false);
      }
    }, {
      root: viewRoot,
      rootMargin: '700px 0px',
      threshold: 0
    });
    io.observe(sentinelEl);
  }

  // Global search
  let searchTimer = null;
  const searchInput = $('globalSearchInput');
  const clearSearchBtn = $('clearSearchBtn');
  const mainTopbar = $('mainTopbar');

  searchInput.addEventListener('focus', () => {
    mainTopbar.classList.add('search-focused');
    clearSearchBtn.classList.toggle('hidden', !searchInput.value.trim());
  });

  searchInput.addEventListener('blur', () => {
    setTimeout(() => {
      mainTopbar.classList.remove('search-focused');
      clearSearchBtn.classList.toggle('hidden', !searchInput.value.trim());
    }, 180);
  });

  searchInput.addEventListener('input', (e) => {
    const val = e.target.value.trim();
    $('globalSearchForm')?.classList.toggle('has-query', Boolean(val));
    clearSearchBtn.classList.toggle('hidden', !val && document.activeElement !== searchInput);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.searchQuery = val;
      if (state.currentView !== 'explore') switchView('explore');
      loadCatalog(true);
    }, 350);
  });

  $('globalSearchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(searchTimer);
    const val = searchInput.value.trim();
    $('globalSearchForm')?.classList.toggle('has-query', Boolean(val));
    state.searchQuery = val;
    if (state.currentView !== 'explore') switchView('explore');
    loadCatalog(true);
    searchInput.blur();
  });

  clearSearchBtn.addEventListener('click', (e) => {
    e.preventDefault();
    searchInput.value = '';
    $('globalSearchForm')?.classList.remove('has-query');
    mainTopbar.classList.remove('search-focused');
    clearSearchBtn.classList.add('hidden');
    if (state.searchQuery) {
      state.searchQuery = '';
      loadCatalog(true);
    }
    searchInput.blur();
  });

  // ================= FULL-WINDOW MOVIE SHOWCASE MODAL =================
  let movieSlideAnimTimer = null;

  function formatRuntimeRu(mins) {
    const n = Number(mins) || 0;
    if (n <= 0) return '';
    const h = Math.floor(n / 60);
    const m = n % 60;
    if (h > 0 && m > 0) return `${h} ч ${m} мин`;
    if (h > 0) return `${h} ч`;
    return `${m} мин`;
  }

  function formatSeasonsRu(count) {
    const n = Number(count) || 0;
    if (n <= 0) return '';
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return `${n} сезон`;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} сезона`;
    return `${n} сезонов`;
  }

  function resolveMovieBrowseContext(movie) {
    const key = movieKey(movie);
    const candidates = [];
    if (state.currentView === 'saved') {
      const savedList = state.savedTab === 'history'
        ? (state.history || []).map(h => h.movie).filter(Boolean)
        : (state.bookmarks || []);
      candidates.push(savedList, state.catalogItems || []);
    } else {
      candidates.push(
        state.catalogItems || [],
        state.heroSlides || [],
        state.bookmarks || [],
        (state.history || []).map(h => h.movie).filter(Boolean)
      );
    }
    for (const list of candidates) {
      if (!Array.isArray(list) || !list.length) continue;
      const idx = list.findIndex(x => x && (movieKey(x) === key || String(x.id) === String(movie.id)));
      if (idx !== -1) return { list, index: idx };
    }
    return { list: [movie], index: 0 };
  }

  function applyMovieExtraMeta(movie) {
    const rtEl = $('modalRuntime');
    const seEl = $('modalSeasons');
    const gnEl = $('modalGenres');
    const rtText = formatRuntimeRu(movie?.runtime);
    if (rtEl) {
      rtEl.textContent = rtText;
      rtEl.classList.toggle('hidden', !rtText);
    }
    const seText = (movie?.type === 'tv' || movie?.serial === 1) ? formatSeasonsRu(movie?.number_of_seasons) : '';
    if (seEl) {
      seEl.textContent = seText;
      seEl.classList.toggle('hidden', !seText);
    }
    if (gnEl) {
      const genres = Array.isArray(movie?.genres) ? movie.genres.filter(Boolean).slice(0, 4) : [];
      gnEl.textContent = genres.join('  ·  ');
      gnEl.classList.toggle('hidden', !genres.length);
    }
  }

  function syncModalOverviewClamp(reset = true) {
    const ov = $('modalOverview');
    const toggle = $('modalOverviewToggle');
    if (!ov || !toggle) return;
    if (reset) {
      ov.classList.remove('is-clamped');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.textContent = 'Читать полностью';
    }
    const text = (ov.textContent || '').trim();
    const isMobile = window.innerWidth <= 900;
    const minLen = isMobile ? 135 : 220;
    if (text.length <= minLen) {
      ov.classList.remove('is-clamped');
      toggle.classList.add('hidden');
      return;
    }
    if (reset) {
      ov.classList.add('is-clamped');
    }
    requestAnimationFrame(() => {
      if (!ov.classList.contains('is-clamped')) return;
      const isOverflowing = ov.scrollHeight > ov.clientHeight + 4;
      toggle.classList.toggle('hidden', !isOverflowing);
      if (!isOverflowing) ov.classList.remove('is-clamped');
    });
  }

  $('modalOverviewToggle')?.addEventListener('click', () => {
    const ov = $('modalOverview');
    const toggle = $('modalOverviewToggle');
    if (!ov || !toggle) return;
    const expanding = ov.classList.contains('is-clamped');
    ov.classList.toggle('is-clamped', !expanding);
    toggle.setAttribute('aria-expanded', expanding ? 'true' : 'false');
    toggle.textContent = expanding ? 'Свернуть' : 'Читать полностью';
  });

  function updateMovieShowcasePager() {
    const total = state.movieBrowseList.length;
    const idx = state.movieBrowseIndex;
    const hasMany = total > 1 && idx >= 0;
    const pager = $('movieShowcasePager');
    const counter = $('movieModalCounter');
    if (pager) pager.classList.toggle('hidden', !hasMany);
    if (counter && hasMany) {
      counter.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`;
    }
    if ($('moviePrevBtn')) $('moviePrevBtn').classList.toggle('hidden', !hasMany);
    if ($('movieNextBtn')) $('movieNextBtn').classList.toggle('hidden', !hasMany);
  }

  async function openMovieModal(movie, opts = {}) {
    if (!movie) return;
    const slideDir = opts.slideDir || 0;
    const backdropEl = $('modalBackdrop');
    const ghostEl = $('modalBackdropGhost');
    const stageEl = $('movieStageLayer');
    const wasAlreadyOpen = !$('movieModal')?.classList.contains('hidden');

    // Snapshot previous artwork for Windows Virtual Desktop slide transition between films
    if (wasAlreadyOpen && slideDir !== 0 && backdropEl && ghostEl && stageEl && !state.tvMode && !prefersReducedMotion()) {
      clearTimeout(movieSlideAnimTimer);
      ghostEl.style.setProperty('--modal-bg-desktop', backdropEl.style.getPropertyValue('--modal-bg-desktop') || backdropEl.style.backgroundImage || 'none');
      ghostEl.style.setProperty('--modal-bg-mobile', backdropEl.style.getPropertyValue('--modal-bg-mobile') || backdropEl.style.backgroundImage || 'none');
      ghostEl.style.backgroundImage = backdropEl.style.backgroundImage || 'none';
      ghostEl.style.removeProperty('--drag-x');
      ghostEl.style.removeProperty('--drag-scale');
      if (typeof opts.dragX === 'number' && opts.dragX !== 0) {
        ghostEl.style.setProperty('--drag-x', `${Math.round(opts.dragX)}px`);
      }
      if (typeof opts.dragScale === 'number' && opts.dragScale !== 1) {
        ghostEl.style.setProperty('--drag-scale', opts.dragScale.toFixed(4));
      }
      ghostEl.classList.remove('movie-out-left', 'movie-out-right');
      stageEl.classList.remove('movie-in-left', 'movie-in-right');
      void stageEl.offsetWidth;
      ghostEl.classList.add(slideDir > 0 ? 'movie-out-left' : 'movie-out-right');
      stageEl.classList.add(slideDir > 0 ? 'movie-in-right' : 'movie-in-left');
      movieSlideAnimTimer = setTimeout(() => {
        ghostEl.classList.remove('movie-out-left', 'movie-out-right');
        stageEl.classList.remove('movie-in-left', 'movie-in-right');
        ghostEl.style.removeProperty('--drag-x');
        ghostEl.style.removeProperty('--drag-scale');
      }, 420);
    }

    state.selectedMovie = movie;
    if (!opts.keepBrowseList) {
      const ctx = resolveMovieBrowseContext(movie);
      state.movieBrowseList = ctx.list;
      state.movieBrowseIndex = ctx.index;
    }

    try {
      const desktopBg = movie.backdrop || movie.poster_hq || movie.poster || '';
      const mobileBg = movie.poster_hq || movie.poster || movie.backdrop || '';
      if (backdropEl) {
        const dCss = desktopBg ? `url("${encodeURI(desktopBg)}")` : 'none';
        const mCss = mobileBg ? `url("${encodeURI(mobileBg)}")` : 'none';
        backdropEl.style.backgroundImage = dCss;
        backdropEl.style.setProperty('--modal-bg-desktop', dCss);
        backdropEl.style.setProperty('--modal-bg-mobile', mCss);
      }
      if ($('modalPoster')) {
        const pUrl = movie.poster || movie.backdrop || '';
        $('modalPoster').src = pUrl;
        $('modalPoster').alt = movie.title || '';
        $('modalPoster').parentElement?.classList.toggle('hidden', !pUrl);
      }
      if ($('modalType')) $('modalType').textContent = movie.type === 'tv' ? 'Сериал' : 'Фильм';
      if ($('modalYear')) {
        $('modalYear').textContent = movie.year || '';
        $('modalYear').classList.toggle('hidden', !movie.year);
      }
      if ($('modalTitle')) $('modalTitle').textContent = movie.title || '';
      if ($('modalOrigTitle')) {
        const orig = movie.original_title && movie.original_title !== movie.title ? movie.original_title : '';
        $('modalOrigTitle').textContent = orig;
        $('modalOrigTitle').classList.toggle('hidden', !orig);
      }
      const cachedModalLogo = movie.logo ? { logo: movie.logo, logo_lang: movie.logo_lang || '' } : movieLogoCache.get(`${movie.type || 'movie'}:${movie.id}`);
      if (cachedModalLogo && cachedModalLogo.logo) {
        applyTitleLogoUi('modal', movie, cachedModalLogo.logo, cachedModalLogo.logo_lang);
      } else {
        applyTitleLogoUi('modal', movie, '', '');
        // Fast parallel logo fetch (never wait for slower external_ids lookup in /api/catalog/details!)
        fetchMovieLogoCached(movie).then((info) => {
          if (info.logo && state.selectedMovie && String(state.selectedMovie.id) === String(movie.id)) {
            applyTitleLogoUi('modal', state.selectedMovie, info.logo, info.logo_lang);
          }
        }).catch(() => {});
      }
      // Preload neighbor movie logos for 0ms instant ← / → showcase flipping
      if (Array.isArray(state.movieBrowseList) && state.movieBrowseList.length > 1) {
        const curIdx = state.movieBrowseIndex || 0;
        const nextM = state.movieBrowseList[(curIdx + 1) % state.movieBrowseList.length];
        const prevM = state.movieBrowseList[(curIdx - 1 + state.movieBrowseList.length) % state.movieBrowseList.length];
        if (nextM) prefetchMovieLogo(nextM);
        if (prevM) prefetchMovieLogo(prevM);
      }
      if ($('modalOverview')) {
        $('modalOverview').textContent = movie.overview || 'Описание скоро появится.';
      }
      if (typeof stopModalTrailer === 'function') stopModalTrailer();
      if (typeof renderModalUserRating === 'function') renderModalUserRating(movie);
      if (typeof renderModalSimilar === 'function') renderModalSimilar(movie.similar || []);
      applyMovieAvailabilityUi(movie);
      applyMovieExtraMeta(movie);
      updateMovieShowcasePager();

      const scrollWrap = document.querySelector('#movieModal .movie-showcase-scroll');
      if (scrollWrap) scrollWrap.scrollTop = 0;

      const targetMKey = movieKey(movie);
      const isBookmarked = Array.isArray(state.bookmarks) && state.bookmarks.some(m => movieKey(m) === targetMKey);
      updateModalBookmarkUi(isBookmarked);

      if ($('modalPlayInCurrentRoomBtn')) {
        $('modalPlayInCurrentRoomBtn').classList.toggle('hidden', !state.room);
      }
      if ($('modalAddToQueueBtn')) {
        $('modalAddToQueueBtn').classList.toggle('hidden', !state.room);
      }
      if (!wasAlreadyOpen) {
        openModal('movieModal');
      }
      syncModalOverviewClamp(true);

      // Auto-focus primary Watch button so Smart TV remote OK/Enter immediately starts watching
      if (!wasAlreadyOpen) {
        setTimeout(() => {
          const primaryBtn = state.room ? $('modalPlayInCurrentRoomBtn') : $('modalStartPublicRoomBtn');
          if (primaryBtn && !primaryBtn.classList.contains('hidden')) {
            primaryBtn.focus();
          }
        }, 50);
      }

      // Enrich details in background (imdb_id, kinopoisk_id, runtime, genres, high-res backdrop)
      try {
        const det = await api(`/api/catalog/details?id=${encodeURIComponent(movie.id)}&type=${encodeURIComponent(movie.type || 'movie')}&lang=${OULO_LANG}`);
        if (det.movie && state.selectedMovie && String(state.selectedMovie.id) === String(movie.id)) {
          state.selectedMovie = det.movie;
          if (det.movie.logo) {
            movie.logo = det.movie.logo;
            movie.logo_lang = det.movie.logo_lang || '';
            movieLogoCache.set(`${det.movie.type || 'movie'}:${det.movie.id}`, { logo: det.movie.logo, logo_lang: det.movie.logo_lang || '' });
            applyTitleLogoUi('modal', det.movie, det.movie.logo, det.movie.logo_lang || '');
          }
          if (det.movie.overview && $('modalOverview')) {
            const wasExpanded = $('modalOverviewToggle')?.getAttribute('aria-expanded') === 'true';
            $('modalOverview').textContent = det.movie.overview;
            syncModalOverviewClamp(!wasExpanded);
          }
          applyMovieAvailabilityUi(det.movie);
          applyMovieExtraMeta(det.movie);
          if (typeof renderModalUserRating === 'function') renderModalUserRating(det.movie);
          if (typeof renderModalSimilar === 'function') renderModalSimilar(det.movie.similar || []);
          if (det.movie.trailerKey && typeof startModalTrailer === 'function' && !$('movieModal')?.classList.contains('hidden')) {
            startModalTrailer(det.movie.trailerKey);
          }
          if (det.movie.backdrop && backdropEl && !movie.backdrop) {
            const dCss = `url("${encodeURI(det.movie.backdrop)}")`;
            backdropEl.style.backgroundImage = dCss;
            backdropEl.style.setProperty('--modal-bg-desktop', dCss);
          }
          if (!$('movieModal')?.classList.contains('hidden') && !isMovieUnavailable(det.movie)) {
            scheduleMovieTorrentPrewarm(det.movie);
          }
          if (!isMovieUnavailable(det.movie)) {
            checkMovieSourcesAvailable(det.movie).then(ok => {
              if (!ok && state.selectedMovie && String(state.selectedMovie.id) === String(det.movie.id)) {
                applyMovieAvailabilityUi(state.selectedMovie);
              }
            }).catch(() => {});
          }
        }
      } catch {}
    } catch (err) {
      console.error('openMovieModal error, launching movie directly:', err);
      startRoomWithMovie(movie, true);
    }
  }

  function navigateMovieModal(delta, extraOpts = {}) {
    const list = state.movieBrowseList;
    if (!Array.isArray(list) || list.length <= 1) return false;
    const nextIdx = (state.movieBrowseIndex + delta + list.length) % list.length;
    state.movieBrowseIndex = nextIdx;
    openMovieModal(list[nextIdx], { ...extraOpts, slideDir: delta >= 0 ? 1 : -1, keepBrowseList: true });
    return true;
  }

  $('moviePrevBtn')?.addEventListener('click', () => navigateMovieModal(-1));
  $('movieNextBtn')?.addEventListener('click', () => navigateMovieModal(1));

  // Touch swipe inside full-window movie showcase to flip between covers
  (function setupMovieModalSwipe() {
    const modal = $('movieModal');
    const stage = $('movieStageLayer');
    if (!modal || !stage) return;
    let sx = 0, sy = 0, st = 0, active = false, axis = '', snapTimer = null;
    modal.addEventListener('touchstart', (e) => {
      if (state.tvMode || !e.touches || e.touches.length !== 1) return;
      if (state.movieBrowseList.length <= 1) return;
      if (isInsideHorizontalScroller(e.target, modal)) return;
      if (snapTimer) {
        clearTimeout(snapTimer);
        snapTimer = null;
      }
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
      st = Date.now();
      active = true;
      axis = '';
    }, { passive: true });
    modal.addEventListener('touchmove', (e) => {
      if (!active || !e.touches || e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - sx;
      const dy = e.touches[0].clientY - sy;
      if (!axis) {
        if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
        axis = Math.abs(dx) > Math.abs(dy) * 1.35 ? 'x' : 'y';
      }
      if (axis !== 'x') return;
      const damped = dx * 0.55;
      stage.style.transition = 'none';
      stage.style.transform = `translate3d(${Math.round(damped)}px, 0, 0) scale(${(1 - Math.min(Math.abs(damped) / 2600, 0.03)).toFixed(4)})`;
    }, { passive: true });
    function endMovieSwipe(ex) {
      if (!active) return;
      active = false;
      const dx = ex - sx;
      const dt = Math.max(1, Date.now() - st);
      const vel = Math.abs(dx) / dt;
      if (axis === 'x' && (Math.abs(dx) > 58 || (vel > 0.42 && Math.abs(dx) > 30))) {
        const damped = dx * 0.55;
        const dragScale = 1 - Math.min(Math.abs(damped) / 2600, 0.03);
        stage.style.transition = '';
        stage.style.transform = '';
        navigateMovieModal(dx < 0 ? 1 : -1, { dragX: damped, dragScale });
        return;
      }
      if (axis === 'x' && Math.abs(dx) > 4) {
        stage.style.transition = 'transform 0.24s cubic-bezier(0.22, 1, 0.36, 1)';
        stage.style.transform = 'translate3d(0, 0, 0) scale(1)';
        snapTimer = setTimeout(() => {
          snapTimer = null;
          stage.style.transition = '';
          stage.style.transform = '';
        }, 250);
      } else {
        stage.style.transition = '';
        stage.style.transform = '';
      }
    }
    modal.addEventListener('touchend', (e) => {
      const t = e.changedTouches && e.changedTouches[0];
      endMovieSwipe(t ? t.clientX : sx);
    }, { passive: true });
    modal.addEventListener('touchcancel', () => endMovieSwipe(sx), { passive: true });
  })();

  $('modalStartPublicRoomBtn').addEventListener('click', () => {
    if (!state.selectedMovie) return;
    if (isMovieUnavailable(state.selectedMovie)) {
      showToast('Этот фильм ещё не вышел на сайте');
      return;
    }
    closeModal('movieModal');
    // Private room by default (can be switched to Public anytime in Room Settings!)
    startRoomWithMovie(state.selectedMovie, false);
  });

  $('modalStartPrivateRoomBtn').addEventListener('click', () => {
    if (!state.selectedMovie) return;
    if (isMovieUnavailable(state.selectedMovie)) {
      showToast('Этот фильм ещё не вышел на сайте');
      return;
    }
    closeModal('movieModal');
    // Secondary button starts a Public room explicitly
    startRoomWithMovie(state.selectedMovie, true);
  });

  $('modalPlayInCurrentRoomBtn').addEventListener('click', async () => {
    if (!state.selectedMovie || !state.room) return;
    if (isMovieUnavailable(state.selectedMovie)) {
      showToast('Этот фильм ещё не вышел на сайте');
      return;
    }
    closeModal('movieModal');
    switchView('room');
    await loadZ01ForMovieInRoom(state.selectedMovie, true);
  });

  $('modalAddToQueueBtn')?.addEventListener('click', () => {
    if (!state.selectedMovie || !state.room) return;
    if (isMovieUnavailable(state.selectedMovie)) {
      showToast('Этот фильм ещё не вышел на сайте');
      return;
    }
    socket.emit('room:queue_add', { movie: state.selectedMovie });
    closeModal('movieModal');
  });

  function updateModalBookmarkUi(isBookmarked) {
    const btn = $('modalBookmarkBtn');
    const lbl = $('modalBookmarkLabel');
    const ico = $('modalBookmarkIcon');
    if (btn) btn.classList.toggle('bookmarked', !!isBookmarked);
    if (lbl) lbl.textContent = isBookmarked ? 'В закладках' : 'В закладки';
    if (ico) ico.setAttribute('fill', isBookmarked ? 'currentColor' : 'none');
  }

  let bookmarkToggleBusy = false;
  $('modalBookmarkBtn').addEventListener('click', async () => {
    if (bookmarkToggleBusy) return;
    if (!(await ensureAuthenticated()) || !state.selectedMovie) return;
    bookmarkToggleBusy = true;
    const btn = $('modalBookmarkBtn');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/bookmarks/toggle', {
        method: 'POST',
        body: JSON.stringify({ movie: state.selectedMovie })
      });
      state.bookmarks = res.bookmarks || [];
      updateModalBookmarkUi(res.added);
      if (state.currentView === 'saved') renderSavedGrid();
      showToast(res.added ? 'Добавлено в закладки' : 'Удалено из закладок');
    } catch (e) {
      showToast(e.message);
    } finally {
      bookmarkToggleBusy = false;
      if (btn) btn.disabled = false;
    }
  });

  // Saved Tab (Bookmarks & History)
  function renderSavedGrid() {
    const bmList = state.bookmarks || [];
    const histList = (state.history || []).map(h => h.movie).filter(Boolean);
    if ($('savedBookmarksCount')) $('savedBookmarksCount').textContent = bmList.length;
    if ($('savedHistoryCount')) $('savedHistoryCount').textContent = histList.length;

    const isBm = state.savedTab === 'bookmarks';
    const list = isBm ? bmList : histList;
    const grid = $('savedGrid');
    if (!grid) return;

    if (!list.length) {
      grid.innerHTML = `
        <div class="saved-empty-card">
          <div class="saved-empty-ico">
            ${isBm
              ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>'
            }
          </div>
          <div class="saved-empty-title">${isBm ? 'Закладок пока нет' : 'История просмотров пуста'}</div>
          <div class="saved-empty-sub">${isBm ? 'Сохраняйте фильмы и сериалы в закладки, чтобы быстро вернуться к ним позже' : 'Здесь появятся фильмы и сериалы, которые вы запускали'}</div>
          <button type="button" class="btn primary" id="savedGoExploreBtn">Перейти в каталог</button>
        </div>
      `;
      $('savedGoExploreBtn')?.addEventListener('click', () => switchView('explore'));
      return;
    }

    renderPosterCards(list, grid, true);
  }

  document.querySelectorAll('[data-saved-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-saved-tab]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.savedTab = btn.dataset.savedTab;
      renderSavedGrid();
    });
  });

  // ================= ROOMS & WATCH PARTY ENGINE =================
  let personalRoomLiveMeta = null;
  let personalRoomSuggestedSlug = '';

  function buildPersonalRoomUrl(slug) {
    const clean = String(slug || '').trim().toLowerCase();
    return `${window.location.origin}${LANG_PREFIX}/room/${encodeURIComponent(clean)}`;
  }

  async function refreshPersonalRoomState() {
    if (!state.user || !state.token) {
      personalRoomLiveMeta = null;
      renderPersonalRoomBanner();
      return;
    }
    try {
      const data = await api('/api/rooms/personal');
      if (data && data.personalRoom && state.user) {
        state.user.personalRoom = data.personalRoom;
      }
      personalRoomSuggestedSlug = data?.suggestedSlug || '';
      personalRoomLiveMeta = data?.liveRoom || null;
      renderPersonalRoomBanner();
    } catch {}
  }

  function renderPersonalRoomBanner() {
    const box = $('personalRoomBanner');
    if (!box) return;
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    const isPro = isUserPremium();
    const pr = (state.user && isPro) ? (state.user.personalRoom || null) : null;
    const liveMatch = pr
      ? ((state.publicRooms || []).find(r => r && String(r.code || '').toLowerCase() === pr.slug) || personalRoomLiveMeta)
      : null;
    const liveCount = liveMatch && liveMatch.participantCount > 0 ? liveMatch.participantCount : 0;

    box.classList.remove('hidden', 'is-pro', 'is-locked');

    if (isPro && pr) {
      box.classList.add('is-pro');
      const fullUrl = buildPersonalRoomUrl(pr.slug);
      const shortUrl = `${window.location.host}${LANG_PREFIX}/room/${pr.slug}`;
      const statusHtml = liveCount > 0
        ? `<span class="personal-room-status live">LIVE · ${liveCount}</span>`
        : `<span class="personal-room-status">${esc(tr('Постоянный зал'))}</span>`;
      const accessLabel = pr.isPublic ? tr('Публичная') : tr('По ссылке');
      box.innerHTML = `
        <div class="personal-room-main">
          <div class="personal-room-badges">
            <span class="pro-badge tiny">PRO</span>
            ${statusHtml}
            <span class="personal-room-access">${esc(accessLabel)}</span>
          </div>
          <div class="personal-room-title">${esc(pr.name)}</div>
          <div class="personal-room-url" title="${esc(fullUrl)}">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
            <span>${esc(shortUrl)}</span>
          </div>
        </div>
        <div class="personal-room-actions">
          <button type="button" class="btn primary tv-focusable" id="personalRoomOpenBtn">${esc(tr('Войти в зал'))}</button>
          <button type="button" class="btn glass tv-focusable" id="personalRoomCopyBtn">${esc(tr('Ссылка'))}</button>
          <button type="button" class="btn glass tv-focusable" id="personalRoomEditBtn">${esc(tr('Настроить'))}</button>
        </div>
      `;
      $('personalRoomOpenBtn')?.addEventListener('click', () => openMyPersonalRoom());
      $('personalRoomCopyBtn')?.addEventListener('click', () => {
        copyTextSafe(fullUrl).then(() => {
          showToast(`${tr('Ссылка скопирована')}: /room/${pr.slug}`);
        }).catch(() => {
          showToast(fullUrl);
        });
      });
      $('personalRoomEditBtn')?.addEventListener('click', () => openPersonalRoomModal());
      return;
    }

    if (isPro && !pr) {
      box.classList.add('is-pro');
      const suggested = personalRoomSuggestedSlug || String(state.user?.username || 'cinema').toLowerCase().replace(/[^a-z0-9_-]/g, '');
      box.innerHTML = `
        <div class="personal-room-main">
          <div class="personal-room-badges">
            <span class="pro-badge tiny">PRO</span>
            <span class="personal-room-status">${esc(tr('Личная комната'))}</span>
          </div>
          <div class="personal-room-title">${esc(tr('Создайте свой постоянный кинозал'))}</div>
          <div class="personal-room-sub">${esc(tr('Закрепите красивую ссылку'))} <code>/room/${esc(suggested || 'cinema')}</code> — ${esc(tr('комната всегда открыта для друзей'))}</div>
        </div>
        <div class="personal-room-actions">
          <button type="button" class="btn primary tv-focusable" id="personalRoomSetupBtn">${esc(tr('Настроить зал'))}</button>
        </div>
      `;
      $('personalRoomSetupBtn')?.addEventListener('click', () => openPersonalRoomModal());
      return;
    }

    // Free user or guest: sleek PRO showcase card
    box.classList.add('is-locked');
    const previewSlug = state.user?.username ? String(state.user.username).toLowerCase().replace(/[^a-z0-9_-]/g, '') : 'your-name';
    box.innerHTML = `
      <div class="personal-room-main">
        <div class="personal-room-badges">
          <span class="pro-badge tiny">PRO</span>
          <span class="personal-room-status">${esc(tr('Личная комната'))}</span>
        </div>
        <div class="personal-room-title">${esc(tr('Постоянный кинозал по красивой ссылке'))}</div>
        <div class="personal-room-sub"><code>${esc(window.location.host)}/room/${esc(previewSlug || 'cinema')}</code> — ${esc(tr('всегда открыт для ваших друзей по одной ссылке'))}</div>
      </div>
      <div class="personal-room-actions">
        <button type="button" class="btn glass tv-focusable" id="personalRoomUpgradeBtn">${esc(tr('Открыть с PRO'))}</button>
      </div>
    `;
    $('personalRoomUpgradeBtn')?.addEventListener('click', () => {
      openPremiumModal(tr('Личная постоянная комната с красивым адресом /room/ваше-имя доступна в подписке oulo PRO.'));
    });
  }

  let personalRoomFormPrivacy = false;
  let personalRoomFormHostOnly = false;

  function syncPersonalRoomModalSwitches() {
    document.querySelectorAll('#personalRoomPrivacySwitch .proxy-opt-btn').forEach(btn => {
      btn.classList.toggle('active', (btn.dataset.pub === 'true') === personalRoomFormPrivacy);
    });
    document.querySelectorAll('#personalRoomControlSwitch .proxy-opt-btn').forEach(btn => {
      btn.classList.toggle('active', (btn.dataset.hostonly === 'true') === personalRoomFormHostOnly);
    });
  }

  async function openPersonalRoomModal() {
    if (!(await ensureAuthenticated())) return;
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    if (!isUserPremium()) {
      openPremiumModal(tr('Личная постоянная комната с красивым адресом /room/ваше-имя доступна в подписке oulo PRO.'));
      return;
    }
    const pr = state.user?.personalRoom || null;
    const prefixEl = $('personalRoomSlugPrefix');
    if (prefixEl) prefixEl.textContent = `${window.location.host}${LANG_PREFIX}/room/`;

    const defaultSlug = pr?.slug || personalRoomSuggestedSlug || String(state.user?.username || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const slugInput = $('personalRoomSlugInput');
    const nameInput = $('personalRoomNameInput');
    if (slugInput) slugInput.value = defaultSlug;
    if (nameInput) nameInput.value = pr?.name || `Кинозал ${state.user?.displayName || state.user?.username || ''}`.trim();

    personalRoomFormPrivacy = !!pr?.isPublic;
    personalRoomFormHostOnly = !!pr?.hostOnlyControl;
    syncPersonalRoomModalSwitches();
    openModal('personalRoomModal');
    setTimeout(() => slugInput?.focus(), 60);
  }

  async function savePersonalRoomForm(openAfter = true) {
    const slugInput = $('personalRoomSlugInput');
    const nameInput = $('personalRoomNameInput');
    const slug = String(slugInput?.value || '').trim().toLowerCase();
    const name = String(nameInput?.value || '').trim();
    if (!slug) {
      showToast('Введите адрес комнаты');
      return;
    }
    try {
      const res = await api('/api/rooms/personal', {
        method: 'PUT',
        body: JSON.stringify({
          slug,
          name,
          isPublic: personalRoomFormPrivacy,
          hostOnlyControl: personalRoomFormHostOnly
        })
      });
      if (res?.user) {
        state.user = res.user;
        updateHeaderUser();
      }
      closeModal('personalRoomModal');
      renderPersonalRoomBanner();
      if (openAfter && res?.personalRoom?.slug) {
        await joinRoomByCode(res.personalRoom.slug);
      } else {
        showToast(`Личная комната сохранена: /room/${res?.personalRoom?.slug || slug}`);
      }
    } catch (e) {
      showToast(e.message || 'Не удалось сохранить личную комнату');
    }
  }

  async function openMyPersonalRoom() {
    if (!(await ensureAuthenticated())) return;
    if (!isUserPremium()) {
      openPremiumModal('Личная постоянная комната доступна по подписке oulo PRO.');
      return;
    }
    try {
      const res = await api('/api/rooms/personal/open', { method: 'POST' });
      if (res?.user) {
        state.user = res.user;
        updateHeaderUser();
      }
      if (res?.room?.code) {
        await joinRoomByCode(res.room.code);
      }
    } catch (e) {
      showToast(e.message || 'Не удалось открыть личную комнату');
    }
  }

  document.querySelectorAll('#personalRoomPrivacySwitch .proxy-opt-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      personalRoomFormPrivacy = btn.dataset.pub === 'true';
      syncPersonalRoomModalSwitches();
    });
  });
  document.querySelectorAll('#personalRoomControlSwitch .proxy-opt-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      personalRoomFormHostOnly = btn.dataset.hostonly === 'true';
      syncPersonalRoomModalSwitches();
    });
  });
  $('personalRoomSlugInput')?.addEventListener('input', (e) => {
    const clean = String(e.target.value || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24);
    if (e.target.value !== clean) e.target.value = clean;
  });
  $('personalRoomSaveOnlyBtn')?.addEventListener('click', () => savePersonalRoomForm(false));
  $('personalRoomForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    savePersonalRoomForm(true);
  });

  async function loadPublicRooms() {
    renderPersonalRoomBanner();
    refreshPersonalRoomState();
    const roomsGrid = $('publicRoomsGrid');
    if (roomsGrid && !roomsGrid.children.length) {
      roomsGrid.innerHTML = Array.from({ length: 4 }, () =>
        '<div class="oulo-skel-room" aria-hidden="true"><div class="oulo-skel-room-thumb oulo-skel"></div><div class="oulo-skel-line oulo-skel"></div><div class="oulo-skel-line short oulo-skel"></div></div>'
      ).join('');
    }
    try {
      const data = await api('/api/rooms');
      renderPublicRooms(data.rooms || []);
    } catch {}
  }

  function renderPublicRooms(roomsList) {
    state.publicRooms = roomsList;
    renderPersonalRoomBanner();
    const badge = $('publicRoomsBadge');
    if (roomsList.length > 0) {
      badge.textContent = roomsList.length;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }

    // 1. Live strip on Explore page
    const stripWrap = $('liveRoomsStripWrap');
    const strip = $('liveRoomsStrip');
    if (roomsList.length > 0) {
      stripWrap.classList.remove('hidden');
      strip.innerHTML = '';
      roomsList.slice(0, 8).forEach(r => strip.appendChild(createRoomCardEl(r)));
    } else {
      stripWrap.classList.add('hidden');
    }

    // 2. Full Rooms Grid
    const grid = $('publicRoomsGrid');
    grid.innerHTML = '';
    if (roomsList.length === 0) {
      grid.innerHTML = `
        <div class="rooms-empty-card">
          <div class="rooms-empty-ico" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
          </div>
          <div class="rooms-empty-title">Сейчас нет открытых комнат</div>
          <div class="rooms-empty-sub">Выберите фильм в каталоге или создайте комнату в шапке выше, чтобы смотреть синхронно с друзьями</div>
          <div class="rooms-empty-actions">
            <button type="button" class="btn glass" id="emptyRoomsCatalogBtn">Перейти в каталог</button>
          </div>
        </div>
      `;
      $('emptyRoomsCatalogBtn')?.addEventListener('click', () => switchView('explore', { showHud: true }));
      return;
    }
    roomsList.forEach(r => grid.appendChild(createRoomCardEl(r)));
  }

  function createRoomCardEl(r) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'room-card tv-focusable';
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    const bannerImg = r.media?.backdrop || r.media?.poster || '';
    const avatarsHtml = (r.participants || []).slice(0, 5).map(p => `<span title="${esc(p.displayName)}" style="background:${safeColor(p.color || 'var(--bg-elevated)')}">${avatarInnerHtml(p)}</span>`).join('');
    const epInfo = r.media?.season && r.media?.episode ? ` · S${r.media.season}E${r.media.episode}` : '';
    const subInfo = r.media?.title ? `${r.media.title}${epInfo}` : 'Выбирают фильм...';

    el.innerHTML = `
      <div class="room-card-banner" style="${bannerImg ? `background-image:url('${esc(bannerImg)}')` : ''}">
        <span class="room-live-pill">LIVE · ${r.participantCount || 1}</span>
      </div>
      <div class="room-card-body">
        <div class="room-card-title">${esc(r.name)}</div>
        <div class="room-card-sub">${esc(subInfo)}</div>
        <div class="room-card-users">
          <div class="avatar-stack">${avatarsHtml}</div>
          <span class="badge tiny accent">Войти →</span>
        </div>
      </div>
    `;
    el.addEventListener('click', () => joinRoomByCode(r.code));
    el.addEventListener('keydown', (e) => {
      if (isTvSelectKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        joinRoomByCode(r.code);
      }
    });
    return el;
  }

  let startingRoomBusy = false;
  async function startRoomWithMovie(movie, isPublic = false) {
    if (!movie || startingRoomBusy) return;
    if (isMovieUnavailable(movie)) {
      showToast('Этот фильм ещё не вышел на сайте');
      return;
    }
    startingRoomBusy = true;
    try {
      if (!(await ensureAuthenticated())) return;
      const initialMedia = {
        type: 'z01',
        title: movie.title,
        poster: movie.poster,
        backdrop: movie.backdrop,
        movie: movie,
        streamUrl: '',
        streamType: 'hls'
      };
      const res = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          name: movie.title,
          isPublic,
          media: initialMedia
        })
      });
      await joinRoomByCode(res.room.code);
    } catch (e) {
      showToast(e.message);
    } finally {
      startingRoomBusy = false;
    }
  }

  function isPornhubLink(url) {
    const raw = String(url || '').trim();
    if (!raw) return false;
    return /(?:^|\/\/|\.)(pornhub|pornhubpremium|thumbzilla)\.(com|net|org)(?:\/|$|\?)/i.test(raw);
  }

  function buildMediaFromPhResult(phRes, preferredQuality = '', customTitle = '') {
    const streams = Array.isArray(phRes?.streams) ? phRes.streams : [];
    const chosen =
      (preferredQuality && streams.find(s => s.label === preferredQuality || s.quality === preferredQuality)) ||
      streams.find(s => s.type !== 'master') ||
      streams[0] ||
      null;
    const rawUrl = chosen?.rawUrl || chosen?.url || phRes?.rawUrl || '';
    const proxyUrl = chosen?.proxyUrl || phRes?.proxyUrl || '';
    const qualityLabel = chosen?.label || chosen?.quality || phRes?.recommendedQuality || '';
    const finalTitle = (customTitle && customTitle !== 'Видео по ссылке')
      ? customTitle
      : (phRes?.title || 'Видео по ссылке');
    return {
      type: 'direct',
      title: finalTitle,
      balancerName: 'HLS Поток',
      rawUrl,
      proxyUrl,
      recommendedUrl: proxyUrl || rawUrl,
      streamUrl: proxyUrl || rawUrl,
      streamType: 'hls',
      needsProxy: true,
      quality: qualityLabel,
      qualities: phRes?.qualities || {}
    };
  }

  let createRoomPhState = {
    sourceUrl: '',
    data: null,
    selectedQuality: '',
    nameAutoFilled: false,
    extracting: false
  };

  function resetCreateRoomPhState() {
    createRoomPhState = {
      sourceUrl: '',
      data: null,
      selectedQuality: '',
      nameAutoFilled: false,
      extracting: false
    };
    if ($('createRoomVideoUrlInput')) $('createRoomVideoUrlInput').value = '';
    if ($('createRoomPhResult')) $('createRoomPhResult').classList.add('hidden');
    if ($('createRoomPhStatus')) $('createRoomPhStatus').textContent = '';
    if ($('createRoomPhQualities')) $('createRoomPhQualities').innerHTML = '';
    if ($('createRoomPhM3u8Preview')) {
      $('createRoomPhM3u8Preview').value = '';
      $('createRoomPhM3u8Preview').classList.add('hidden');
    }
    if ($('createRoomCopyM3u8Btn')) $('createRoomCopyM3u8Btn').classList.add('hidden');
    if ($('createRoomConvertPhBtn')) {
      $('createRoomConvertPhBtn').disabled = false;
      $('createRoomConvertPhBtn').textContent = 'M3U8';
    }
  }

  function renderCreateRoomPhResult() {
    const box = $('createRoomPhResult');
    const statusEl = $('createRoomPhStatus');
    const qWrap = $('createRoomPhQualities');
    const previewEl = $('createRoomPhM3u8Preview');
    const copyBtn = $('createRoomCopyM3u8Btn');
    const data = createRoomPhState.data;
    if (!box || !data || !Array.isArray(data.streams) || !data.streams.length) return;

    box.classList.remove('hidden');
    const chosen =
      data.streams.find(s => s.label === createRoomPhState.selectedQuality) ||
      data.streams.find(s => s.type !== 'master') ||
      data.streams[0];
    createRoomPhState.selectedQuality = chosen?.label || '';

    if (statusEl) {
      statusEl.textContent = `${data.title || 'Видео'} · ${data.streams.length} M3U8`;
      statusEl.title = data.title || '';
    }
    if (qWrap) {
      qWrap.innerHTML = '';
      data.streams.forEach((s) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `proxy-opt-btn${s.label === createRoomPhState.selectedQuality ? ' active' : ''}`;
        btn.textContent = s.label || s.quality || 'HLS';
        btn.addEventListener('click', () => {
          createRoomPhState.selectedQuality = s.label;
          renderCreateRoomPhResult();
        });
        qWrap.appendChild(btn);
      });
    }
    if (previewEl) {
      previewEl.value = chosen?.rawUrl || chosen?.url || '';
      previewEl.classList.toggle('hidden', !previewEl.value);
    }
    if (copyBtn) {
      copyBtn.classList.toggle('hidden', !(chosen?.rawUrl || chosen?.url));
    }
  }

  async function extractCreateRoomPhUrl(rawUrl, silent = false) {
    const url = String(rawUrl || '').trim();
    if (!url) return null;
    if (createRoomPhState.extracting) return null;

    createRoomPhState.extracting = true;
    const convBtn = $('createRoomConvertPhBtn');
    const box = $('createRoomPhResult');
    const statusEl = $('createRoomPhStatus');
    const qWrap = $('createRoomPhQualities');
    const previewEl = $('createRoomPhM3u8Preview');
    const copyBtn = $('createRoomCopyM3u8Btn');

    if (convBtn) {
      convBtn.disabled = true;
      convBtn.textContent = '...';
    }
    if (box) box.classList.remove('hidden');
    if (statusEl) statusEl.textContent = 'Извлекаем .m3u8 качества...';
    if (qWrap) qWrap.innerHTML = '';
    if (previewEl) previewEl.classList.add('hidden');
    if (copyBtn) copyBtn.classList.add('hidden');

    try {
      const data = await api('/api/ph/extract', {
        method: 'POST',
        timeoutMs: 18000,
        body: JSON.stringify({ url })
      });
      createRoomPhState.sourceUrl = url;
      createRoomPhState.data = data;
      createRoomPhState.selectedQuality = data.recommendedQuality || data.streams?.[0]?.label || '';
      renderCreateRoomPhResult();

      const nameInput = $('createRoomNameInput');
      const defaultName = state.user ? `Комната ${state.user.displayName}` : '';
      if (nameInput && data.title && (!nameInput.value.trim() || nameInput.value.trim() === defaultName || createRoomPhState.nameAutoFilled)) {
        nameInput.value = String(data.title).trim().slice(0, 60);
        createRoomPhState.nameAutoFilled = true;
      }
      return data;
    } catch (err) {
      createRoomPhState.data = null;
      createRoomPhState.sourceUrl = '';
      if (statusEl) statusEl.textContent = `Ошибка: ${err.message || 'не удалось извлечь .m3u8'}`;
      if (!silent) showToast(err.message || 'Не удалось извлечь .m3u8');
      return null;
    } finally {
      createRoomPhState.extracting = false;
      if (convBtn) {
        convBtn.disabled = false;
        convBtn.textContent = 'M3U8';
      }
    }
  }

  $('createCustomRoomBtn').addEventListener('click', async () => {
    if (!(await ensureAuthenticated())) return;
    resetCreateRoomPhState();
    if ($('createRoomNameInput')) {
      $('createRoomNameInput').value = `Комната ${state.user.displayName}`;
    }
    openModal('createRoomModal');
  });

  $('createRoomNameInput')?.addEventListener('input', () => {
    createRoomPhState.nameAutoFilled = false;
  });

  $('createRoomVideoUrlInput')?.addEventListener('input', () => {
    const cur = ($('createRoomVideoUrlInput')?.value || '').trim();
    if (createRoomPhState.sourceUrl && cur !== createRoomPhState.sourceUrl) {
      createRoomPhState.data = null;
      createRoomPhState.sourceUrl = '';
      createRoomPhState.selectedQuality = '';
      if ($('createRoomPhResult')) $('createRoomPhResult').classList.add('hidden');
    }
  });

  $('createRoomVideoUrlInput')?.addEventListener('paste', () => {
    setTimeout(() => {
      const cur = ($('createRoomVideoUrlInput')?.value || '').trim();
      if (cur && isPornhubLink(cur)) {
        extractCreateRoomPhUrl(cur, true);
      }
    }, 30);
  });

  $('createRoomConvertPhBtn')?.addEventListener('click', async () => {
    if (!(await ensureAuthenticated())) return;
    const raw = ($('createRoomVideoUrlInput')?.value || '').trim();
    if (!raw) {
      showToast('Вставьте ссылку на видео для конвертации в .m3u8');
      return;
    }
    await extractCreateRoomPhUrl(raw, false);
  });

  $('createRoomCopyM3u8Btn')?.addEventListener('click', () => {
    const m3u8Url = ($('createRoomPhM3u8Preview')?.value || '').trim();
    if (!m3u8Url) return;
    copyTextSafe(m3u8Url).then(() => {
      showToast(`Ссылка .m3u8 скопирована (${createRoomPhState.selectedQuality || 'HLS'})`);
    }).catch(() => {
      showToast('Не удалось скопировать ссылку');
    });
  });

  $('createRoomPrivacySwitch')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.proxy-opt-btn');
    if (!btn) return;
    $('createRoomPrivacySwitch').querySelectorAll('.proxy-opt-btn').forEach(b => b.classList.toggle('active', b === btn));
  });

  $('createRoomControlSwitch')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.proxy-opt-btn');
    if (!btn) return;
    $('createRoomControlSwitch').querySelectorAll('.proxy-opt-btn').forEach(b => b.classList.toggle('active', b === btn));
  });

  let createRoomBusy = false;
  $('createRoomForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (createRoomBusy) return;
    if (!(await ensureAuthenticated())) return;
    createRoomBusy = true;
    const submitBtn = $('createRoomForm')?.querySelector('button[type="submit"]');
    const origSubmitText = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) submitBtn.disabled = true;
    let name = ($('createRoomNameInput')?.value || '').trim() || `Комната ${state.user.displayName}`;
    const isPublic = $('createRoomPrivacySwitch')?.querySelector('.proxy-opt-btn.active')?.dataset.pub !== 'false';
    const hostOnlyControl = $('createRoomControlSwitch')?.querySelector('.proxy-opt-btn.active')?.dataset.hostonly === 'true';
    const rawVideoUrl = ($('createRoomVideoUrlInput')?.value || '').trim();

    let media = null;
    let playback = null;

    try {
      if (rawVideoUrl) {
        const looksLikePh = isPornhubLink(rawVideoUrl) || /^[a-zA-Z0-9_-]{8,32}$/.test(rawVideoUrl);
        if (looksLikePh) {
          if (submitBtn) submitBtn.textContent = 'Конвертация в .m3u8...';
          let phData = createRoomPhState.data && createRoomPhState.sourceUrl === rawVideoUrl
            ? createRoomPhState.data
            : null;
          if (!phData) {
            phData = await api('/api/ph/extract', {
              method: 'POST',
              timeoutMs: 18000,
              body: JSON.stringify({ url: rawVideoUrl })
            });
          }
          media = buildMediaFromPhResult(phData, createRoomPhState.selectedQuality, '');
          playback = { playing: true, currentTime: 0 };
          if (phData.title && name === `Комната ${state.user.displayName}`) {
            name = String(phData.title).trim().slice(0, 60);
          }
        } else {
          const ytId = extractYouTubeId(rawVideoUrl);
          if (ytId) {
            media = {
              type: 'youtube',
              title: name,
              streamUrl: rawVideoUrl,
              rawUrl: rawVideoUrl,
              youtubeId: ytId,
              streamType: 'youtube'
            };
            playback = { playing: true, currentTime: 0 };
          } else {
            const isHls = /\.m3u8?(\?|$)/i.test(rawVideoUrl);
            if (isHls) {
              if (submitBtn) submitBtn.textContent = 'Загрузка .m3u8...';
              const parsed = await api('/api/m3u/parse', {
                method: 'POST',
                timeoutMs: 18000,
                body: JSON.stringify({ url: rawVideoUrl })
              });
              const streamTarget = parsed.url || rawVideoUrl;
              const proxyTarget = parsed.proxyUrl || '';
              const chosenUrl = state.proxyMode === 'always' && proxyTarget ? proxyTarget : streamTarget;
              media = {
                type: 'direct',
                title: name,
                rawUrl: streamTarget,
                proxyUrl: proxyTarget,
                recommendedUrl: chosenUrl,
                streamUrl: chosenUrl,
                streamType: parsed.streamType || 'hls'
              };
            } else {
              media = {
                type: 'direct',
                title: name,
                streamUrl: rawVideoUrl,
                rawUrl: rawVideoUrl,
                streamType: 'mp4'
              };
            }
            playback = { playing: true, currentTime: 0 };
          }
        }
      }

      const res = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          name,
          isPublic,
          hostOnlyControl,
          media,
          playback
        })
      });
      resetCreateRoomPhState();
      closeModal('createRoomModal');
      await joinRoomByCode(res.room.code);
    } catch (err) {
      showToast(err.message);
    } finally {
      createRoomBusy = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        if (origSubmitText) submitBtn.textContent = origSubmitText;
      }
    }
  });

  async function joinRoomByCode(code) {
    if (!(await ensureAuthenticated())) return;
    const clean = String(code || '').replace(/^#/, '').trim();
    if (!clean) return;
    if (socket.connected) {
      socket.emit('room:join', { code: clean, token: state.token });
    } else {
      try {
        const res = await api(`/api/rooms/${encodeURIComponent(clean)}/join`, { method: 'POST' });
        if (res.room) handleRoomJoined(res.room);
      } catch (e) {
        if (state.pendingRestoreState && String(state.pendingRestoreState.roomCode || '').toLowerCase() === clean.toLowerCase()) {
          const snap = state.pendingRestoreState;
          state.pendingRestoreState = null;
          await restoreExpiredMobileSession(snap);
        } else {
          showToast(e.message);
        }
      }
    }
  }

  function leaveRoom(opts = {}) {
    const targetView = (opts && typeof opts.targetView === 'string') ? opts.targetView : 'explore';
    const updateHistory = !(opts && opts.updateHistory === false);
    const prevCode = state.room?.code;
    flushProgressToServer(true);
    clearSavedWatchState();
    state.pendingRestoreState = null;
    stopVoiceChat();
    destroyPlayers();
    // Clear room transient state maps to prevent memory/UI leaks across rooms
    if (typeof activeBufferingPeers !== 'undefined') {
      activeBufferingPeers.clear();
      renderBufferingBanner();
    }
    if (typeof activeVoiceSpeakers !== 'undefined') {
      activeVoiceSpeakers.clear();
      renderVoiceSpeakersOverlay();
    }
    if (typeof roomTypingUsers !== 'undefined') {
      for (const v of roomTypingUsers.values()) { if (v?.timer) clearTimeout(v.timer); }
      roomTypingUsers.clear();
      if (typeof syncRoomTypingUi === 'function') syncRoomTypingUi();
    }
    if (socket && socket.connected) {
      socket.emit('room:leave');
    }
    if (prevCode) {
      api(`/api/rooms/${encodeURIComponent(prevCode)}/leave`, { method: 'POST' }).catch(() => {});
    }
    state.room = null;
    if (ouloMeshEngine) ouloMeshEngine.leaveRoom();
    document.body.classList.remove('ios-video-fullscreen', 'fs-chat-open');
    $('tvFsChatBtn')?.classList.remove('active');
    switchView(targetView, { updateHistory });
  }

  $('leaveRoomBtn').addEventListener('click', () => leaveRoom());

  $('copyRoomCodeBtn').addEventListener('click', () => {
    if (!state.room) return;
    const shareUrl = state.room.isPersonal
      ? `${window.location.origin}${LANG_PREFIX}/room/${encodeURIComponent(state.room.code)}`
      : `${window.location.origin}/?room=${state.room.code}`;
    const toastHint = state.room.isPersonal
      ? `Ссылка скопирована! /room/${state.room.code}`
      : `Ссылка скопирована! Код: ${state.room.code}`;
    copyTextSafe(shareUrl).then(() => {
      showToast(toastHint);
    }).catch(() => {
      showToast(state.room.isPersonal ? shareUrl : `Код комнаты: ${state.room.code}`);
    });
  });

  $('joinByCodeBtn')?.addEventListener('click', () => {
    openModal('joinCodeModal');
  });

  $('joinCodeForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = $('joinCodeInput').value.trim().replace(/^.*\/room\//i, '').replace(/[?#].*$/, '').trim();
    if (!raw) return;
    closeModal('joinCodeModal');
    $('joinCodeInput').value = '';
    joinRoomByCode(raw);
  });

  // Custom video file (local instant / room chunked upload) & Custom link (YouTube / MP4 / M3U8 / M3U playlists)
  let pendingM3uFileText = '';
  let pendingM3uFileName = '';
  let pendingLocalVideoFile = null;
  let pendingLocalSubText = '';
  let pendingLocalSubName = '';
  let localVideoMode = 'local'; // 'local' | 'room'
  let activeLocalVideoBlobUrl = '';
  let activeLocalSubBlobUrl = '';
  let activeVideoUploadAbort = null;
  let activeVideoUploadId = '';

  function formatBytesCompact(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} МБ`;
    if (b >= 1024) return `${Math.round(b / 1024)} КБ`;
    return `${b} Б`;
  }

  function convertSrtToWebVtt(rawText) {
    const clean = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (/^WEBVTT\b/i.test(clean)) return clean;
    const body = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2 --> $3.$4');
    return 'WEBVTT\n\n' + body;
  }

  function setCustomModalTab(tab) {
    const activeTab = (tab === 'link' || tab === 'torrent') ? tab : 'file';
    $('customFilePane')?.classList.toggle('hidden', activeTab !== 'file');
    $('customLinkPane')?.classList.toggle('hidden', activeTab !== 'link');
    $('customTorrentPane')?.classList.toggle('hidden', activeTab !== 'torrent');
    document.querySelectorAll('#customModalTabs [data-cmtab]').forEach(btn => {
      const act = btn.dataset.cmtab === activeTab;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-selected', act ? 'true' : 'false');
    });
    if (activeTab === 'torrent') {
      refreshLocalTorrentDaemonUi();
    }
  }

  function setLocalVideoMode(mode) {
    localVideoMode = mode === 'room' ? 'room' : 'local';
    document.querySelectorAll('#localVideoModeSwitch [data-vmode]').forEach(btn => {
      const act = btn.dataset.vmode === localVideoMode;
      btn.classList.toggle('active', act);
      btn.setAttribute('aria-checked', act ? 'true' : 'false');
    });
    const hint = $('localVideoModeHint');
    if (hint) {
      const msg = localVideoMode === 'room'
        ? 'Загружается на сервер (до 2 ГБ, хранится 24 ч) — все друзья в комнате увидят видео синхронно'
        : 'Открывается сразу с устройства без загрузки и без лимита размера';
      hint.textContent = typeof window.__ouloTr === 'function' ? window.__ouloTr(msg) : msg;
    }
  }

  function setSelectedLocalVideoFile(file) {
    pendingLocalVideoFile = file || null;
    const chip = $('localVideoSelectedChip');
    const dz = $('localVideoDropzone');
    if (pendingLocalVideoFile) {
      if ($('localVideoSelectedName')) $('localVideoSelectedName').textContent = pendingLocalVideoFile.name;
      if ($('localVideoSelectedSize')) $('localVideoSelectedSize').textContent = formatBytesCompact(pendingLocalVideoFile.size);
      chip?.classList.remove('hidden');
      dz?.classList.add('has-file');
      if ($('localVideoTitle') && !$('localVideoTitle').value.trim()) {
        $('localVideoTitle').value = pendingLocalVideoFile.name.replace(/\.[^.]+$/, '');
      }
    } else {
      chip?.classList.add('hidden');
      dz?.classList.remove('has-file');
      if ($('localVideoFileInput')) $('localVideoFileInput').value = '';
    }
  }

  function resetCustomLinkModalInputs() {
    pendingM3uFileText = '';
    pendingM3uFileName = '';
    pendingLocalSubText = '';
    pendingLocalSubName = '';
    setSelectedLocalVideoFile(null);
    if ($('localVideoTitle')) $('localVideoTitle').value = '';
    if ($('localSubFileInput')) $('localSubFileInput').value = '';
    if ($('localSubFileName')) {
      $('localSubFileName').textContent = '';
      $('localSubFileName').classList.add('hidden');
    }
    if ($('localVideoUploadProgress')) $('localVideoUploadProgress').classList.add('hidden');
    if ($('localVideoLaunchBtn')) $('localVideoLaunchBtn').disabled = false;
    if ($('customLinkUrl')) $('customLinkUrl').value = '';
    if ($('customLinkTitle')) $('customLinkTitle').value = '';
    if ($('customLinkM3uFile')) $('customLinkM3uFile').value = '';
    if ($('customLinkM3uFileName')) {
      $('customLinkM3uFileName').textContent = '';
      $('customLinkM3uFileName').classList.add('hidden');
    }
  }

  function openCustomLinkModal(defaultTab = 'file', prefillFile = null) {
    resetCustomLinkModalInputs();
    setCustomModalTab(defaultTab);
    setLocalVideoMode(state.room && (state.room.viewers?.length || 0) > 1 ? 'room' : 'local');
    if (prefillFile) setSelectedLocalVideoFile(prefillFile);
    openModal('customLinkModal');
  }

  $('customLinkBtn')?.addEventListener('click', () => openCustomLinkModal('file'));
  $('openLinkFromRoomBtn')?.addEventListener('click', () => openCustomLinkModal('file'));
  $('openMyVideoBtn')?.addEventListener('click', () => openCustomLinkModal('file'));
  $('settingsCustomVideoBtn')?.addEventListener('click', () => {
    closeModal('roomSettingsModal');
    openCustomLinkModal('file');
  });
  $('openCatalogFromRoomBtn')?.addEventListener('click', () => switchView('explore'));

  $('customModalTabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cmtab]');
    if (!btn) return;
    setCustomModalTab(btn.dataset.cmtab || 'file');
  });
  $('localVideoModeSwitch')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-vmode]');
    if (!btn) return;
    setLocalVideoMode(btn.dataset.vmode || 'local');
  });

  // Dropzone & file pickers for local video + subtitles
  const localDropzone = $('localVideoDropzone');
  const localFileInput = $('localVideoFileInput');
  localDropzone?.addEventListener('click', () => localFileInput?.click());
  localDropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      localFileInput?.click();
    }
  });
  localFileInput?.addEventListener('change', (e) => {
    const file = e.target?.files?.[0];
    if (file) setSelectedLocalVideoFile(file);
  });
  $('localVideoClearBtn')?.addEventListener('click', () => setSelectedLocalVideoFile(null));

  if (localDropzone) {
    ['dragenter', 'dragover'].forEach(ev => {
      localDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        localDropzone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach(ev => {
      localDropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        localDropzone.classList.remove('drag-over');
      });
    });
    localDropzone.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) setSelectedLocalVideoFile(file);
    });
  }

  // Drag & drop a local video file directly onto the video player in room view!
  const playerDropTarget = $('playerWrapper');
  if (playerDropTarget) {
    playerDropTarget.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    });
    playerDropTarget.addEventListener('drop', (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (/^video\//i.test(file.type) || /\.(mp4|webm|mov|m4v|mkv|ogg|ogv)$/i.test(file.name)) {
        e.preventDefault();
        openCustomLinkModal('file', file);
      }
    });
  }

  $('localSubFileBtn')?.addEventListener('click', () => $('localSubFileInput')?.click());
  $('localSubFileInput')?.addEventListener('change', async (e) => {
    const file = e.target?.files?.[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      showToast('Файл субтитров слишком большой (макс. 5 МБ)');
      return;
    }
    try {
      pendingLocalSubText = convertSrtToWebVtt(await file.text());
      pendingLocalSubName = file.name || 'subtitles.vtt';
      if ($('localSubFileName')) {
        $('localSubFileName').textContent = `Субтитры: ${pendingLocalSubName}`;
        $('localSubFileName').classList.remove('hidden');
      }
    } catch {
      showToast('Не удалось прочитать файл субтитров');
    }
  });

  $('localVideoCancelUploadBtn')?.addEventListener('click', () => {
    if (activeVideoUploadAbort) {
      try { activeVideoUploadAbort.abort(); } catch {}
    }
  });

  async function launchSelectedLocalVideo() {
    if (!pendingLocalVideoFile) {
      showToast('Выберите видеофайл с устройства');
      return;
    }
    const file = pendingLocalVideoFile;
    const title = ($('localVideoTitle')?.value || '').trim() || file.name.replace(/\.[^.]+$/, '') || 'Моё видео';

    let subtitlesArr = [];
    if (pendingLocalSubText) {
      if (activeLocalSubBlobUrl) { try { URL.revokeObjectURL(activeLocalSubBlobUrl); } catch {} }
      activeLocalSubBlobUrl = URL.createObjectURL(new Blob([pendingLocalSubText], { type: 'text/vtt;charset=utf-8' }));
      subtitlesArr = [{
        url: activeLocalSubBlobUrl,
        label: pendingLocalSubName.replace(/\.[^.]+$/, '') || 'Субтитры',
        lang: OULO_LANG || 'ru'
      }];
    }

    // Mode 1: Instant Local Playback (0s upload, unlimited file size, works even without login!)
    if (localVideoMode === 'local') {
      if (activeLocalVideoBlobUrl) { try { URL.revokeObjectURL(activeLocalVideoBlobUrl); } catch {} }
      activeLocalVideoBlobUrl = URL.createObjectURL(file);
      const localMedia = {
        type: 'local',
        title,
        balancerName: 'Локальный файл',
        streamUrl: activeLocalVideoBlobUrl,
        recommendedUrl: activeLocalVideoBlobUrl,
        rawUrl: activeLocalVideoBlobUrl,
        streamType: 'mp4',
        subtitles: subtitlesArr,
        defaultSubtitle: subtitlesArr.length ? (OULO_LANG || 'ru') : ''
      };
      state.m3uPlaylist = null;
      if (!state.room || state.room.isLocalOnly) {
        state.room = {
          code: 'LOCAL',
          name: title,
          isLocalOnly: true,
          isPublic: false,
          hostId: state.user?.id || 'local',
          media: localMedia,
          viewers: [],
          playback: { playing: true, currentTime: 0, rate: 1, updatedAt: Date.now() }
        };
      } else {
        state.room.media = localMedia;
        state.room.playback = { playing: true, currentTime: 0, rate: 1, updatedAt: Date.now() };
      }
      closeModal('customLinkModal');
      switchView('room');
      if ($('roomTitleText')) $('roomTitleText').textContent = title;
      if ($('roomSubText')) $('roomSubText').textContent = `${formatBytesCompact(file.size)} · Локальный файл`;
      if ($('roomPrivacyBadge')) $('roomPrivacyBadge').textContent = 'Локально';
      if ($('z01Panel')) $('z01Panel').classList.add('hidden');
      loadMediaIntoPlayer(localMedia, { playing: true, currentTime: 0 });
      return;
    }

    // Mode 2: Chunked Upload for Watch Party Room (up to 2 GB, synced with all friends!)
    if (!(await ensureAuthenticated())) return;
    if (file.size > 2 * 1024 * 1024 * 1024) {
      showToast('Файл больше 2 ГБ — используйте режим «Мгновенно (у меня)»');
      return;
    }

    const progBox = $('localVideoUploadProgress');
    const progFill = $('localVideoUploadFill');
    const progStatus = $('localVideoUploadStatus');
    const launchBtn = $('localVideoLaunchBtn');

    activeVideoUploadAbort = new AbortController();
    activeVideoUploadId = '';
    if (launchBtn) launchBtn.disabled = true;
    progBox?.classList.remove('hidden');
    if (progFill) progFill.style.width = '2%';
    if (progStatus) progStatus.textContent = 'Подготовка загрузки...';

    try {
      const initRes = await api('/api/uploads/init', {
        method: 'POST',
        body: JSON.stringify({ filename: file.name, size: file.size, title })
      });
      const uploadId = initRes.uploadId;
      const chunkSize = initRes.chunkSize || (8 * 1024 * 1024);
      activeVideoUploadId = uploadId;

      let offset = 0;
      const authHeaders = {};
      if (state.token) authHeaders['Authorization'] = `Bearer ${state.token}`;

      while (offset < file.size) {
        if (activeVideoUploadAbort.signal.aborted) {
          throw new Error('UPLOAD_CANCELLED');
        }
        const slice = file.slice(offset, Math.min(file.size, offset + chunkSize));
        const resp = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}/chunk`, {
          method: 'POST',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/octet-stream'
          },
          body: slice,
          signal: activeVideoUploadAbort.signal
        });
        if (!resp.ok) {
          let errMsg = `HTTP ${resp.status}`;
          try { const j = await resp.json(); if (j.error) errMsg = j.error; } catch {}
          throw new Error(errMsg);
        }
        offset += slice.size;
        const pct = Math.min(99, Math.round((offset / file.size) * 100));
        if (progFill) progFill.style.width = `${pct}%`;
        if (progStatus) progStatus.textContent = `Загрузка: ${pct}% (${formatBytesCompact(offset)} / ${formatBytesCompact(file.size)})`;
      }

      if (progStatus) progStatus.textContent = 'Завершаем...';
      const done = await api(`/api/uploads/${encodeURIComponent(uploadId)}/complete`, {
        method: 'POST',
        body: '{}'
      });
      if (progFill) progFill.style.width = '100%';

      const sharedMedia = {
        type: 'upload',
        title: done.title || title,
        balancerName: 'Своё видео',
        streamUrl: done.url,
        recommendedUrl: done.url,
        proxyUrl: done.url,
        rawUrl: done.url,
        streamType: 'mp4',
        subtitles: subtitlesArr,
        defaultSubtitle: subtitlesArr.length ? (OULO_LANG || 'ru') : ''
      };
      state.m3uPlaylist = null;
      if ($('z01Panel')) $('z01Panel').classList.add('hidden');
      closeModal('customLinkModal');
      await broadcastOrCreateDirectRoom(sharedMedia, done.title || title);
      showToast('Видео загружено и запущено в комнате!');
    } catch (err) {
      if (activeVideoUploadId) {
        api(`/api/uploads/${encodeURIComponent(activeVideoUploadId)}`, { method: 'DELETE' }).catch(() => {});
      }
      if (err?.name === 'AbortError' || err?.message === 'UPLOAD_CANCELLED') {
        showToast('Загрузка отменена');
      } else {
        showToast('Ошибка загрузки видео: ' + (err?.message || 'попробуйте снова'));
      }
    } finally {
      activeVideoUploadAbort = null;
      activeVideoUploadId = '';
      if (launchBtn) launchBtn.disabled = false;
      progBox?.classList.add('hidden');
    }
  }

  $('localVideoLaunchBtn')?.addEventListener('click', launchSelectedLocalVideo);
  $('customLinkM3uFileBtn')?.addEventListener('click', () => $('customLinkM3uFile')?.click());
  $('customLinkM3uFile')?.addEventListener('change', async (e) => {
    const file = e.target?.files?.[0];
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      showToast('Файл плейлиста слишком большой (макс. 4 МБ)');
      return;
    }
    try {
      pendingM3uFileText = await file.text();
      pendingM3uFileName = file.name || 'playlist.m3u';
      if ($('customLinkM3uFileName')) {
        $('customLinkM3uFileName').textContent = `Файл: ${pendingM3uFileName}`;
        $('customLinkM3uFileName').classList.remove('hidden');
      }
      if ($('customLinkTitle') && !$('customLinkTitle').value.trim()) {
        $('customLinkTitle').value = pendingM3uFileName.replace(/\.(m3u8?|txt)$/i, '');
      }
    } catch {
      showToast('Не удалось прочитать M3U-файл');
    }
  });

  function extractYouTubeId(url) {
    const m = String(url || '').match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
    return m && /^[A-Za-z0-9_-]{11}$/.test(m[1]) ? m[1] : null;
  }

  async function broadcastOrCreateDirectRoom(media, roomTitle) {
    if (state.room) {
      switchView('room');
      state.room.media = media;
      state.room.playback = { playing: true, currentTime: 0, rate: 1, updatedAt: Date.now() };
      loadMediaIntoPlayer(media, { playing: true, currentTime: 0 });
      if (socket.connected) {
        socket.emit('room:set_media', { roomCode: state.room.code, media, initialTime: 0, playing: true });
      } else {
        await api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
          method: 'POST',
          body: JSON.stringify({ media })
        }).catch(() => {});
      }
    } else {
      const res = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name: roomTitle || media.title || 'Видео по ссылке', isPublic: false, media })
      });
      await joinRoomByCode(res.room.code);
    }
  }

  async function playM3uPlaylistItem(itemIdx, broadcast = true) {
    const pl = state.m3uPlaylist;
    if (!pl || !pl.items[itemIdx]) return;
    pl.activeIdx = itemIdx;
    pl.openDropdown = '';
    const it = pl.items[itemIdx];
    const media = {
      type: 'm3u',
      title: it.title || pl.title || 'M3U поток',
      balancerName: it.group || 'M3U',
      rawUrl: it.url,
      proxyUrl: it.proxyUrl || '',
      recommendedUrl: state.proxyMode === 'always' && it.proxyUrl ? it.proxyUrl : (it.url || it.proxyUrl),
      streamUrl: state.proxyMode === 'always' && it.proxyUrl ? it.proxyUrl : (it.url || it.proxyUrl),
      streamType: it.streamType || 'hls',
      poster: it.logo || ''
    };
    renderZ01Panel();
    if (broadcast) {
      await broadcastOrCreateDirectRoom(media, pl.title || it.title);
    } else {
      loadMediaIntoPlayer(media, { playing: true, currentTime: 0 });
    }
    if ($('z01Panel')) $('z01Panel').classList.remove('hidden');
    renderZ01Panel();
  }

  async function handleLaunchCustomVideo(rawUrl, customTitle, rawM3uText = '') {
    if (!(await ensureAuthenticated())) return;
    if (!rawUrl && !rawM3uText) {
      showToast('Вставьте ссылку или выберите файл .m3u');
      return;
    }

    closeModal('customLinkModal');
    closeModal('authModal');

    if (rawUrl && /rezka/i.test(rawUrl)) {
      try {
        setPlayerOverlay(true, true, 'Загружаем HDRezka...');
        const details = await api(`/api/rezka/details?url=${encodeURIComponent(rawUrl)}`);
        const movieObj = {
          id: details.id,
          title: details.title,
          original_title: details.origTitle,
          poster: details.poster,
          serial: details.isSeries ? 1 : 0,
          type: details.isSeries ? 'tv' : 'movie'
        };
        if (state.room) {
          switchView('room');
          await loadZ01ForMovieInRoom(movieObj, true);
        } else {
          await startRoomWithMovie(movieObj, true);
        }
      } catch (err) {
        setPlayerOverlay(false, false, '');
        showToast('Не удалось загрузить ссылку HDRezka: ' + err.message);
      }
      return;
    }

    if (rawUrl && isPornhubLink(rawUrl)) {
      try {
        if (state.room) switchView('room');
        setPlayerOverlay(true, true, 'Конвертируем ссылку в .m3u8...');
        const phRes = await api('/api/ph/extract', {
          method: 'POST',
          timeoutMs: 18000,
          body: JSON.stringify({ url: rawUrl })
        });
        state.m3uPlaylist = null;
        state.z01.sources = [];
        state.z01.videos = [];
        const media = buildMediaFromPhResult(phRes, '', customTitle);
        state.z01.qualities = media.qualities || {};
        state.z01.activeQuality = media.quality || '';
        await broadcastOrCreateDirectRoom(media, media.title);
        if (Object.keys(media.qualities || {}).length > 1 && $('z01Panel')) {
          $('z01Panel').classList.remove('hidden');
          renderZ01Panel();
        }
      } catch (err) {
        setPlayerOverlay(false, false, '');
        showToast('Ошибка конвертации .m3u8: ' + (err.message || 'не удалось извлечь'));
      }
      return;
    }

    const ytId = rawUrl ? extractYouTubeId(rawUrl) : null;
    const looksLikeM3u = !!rawM3uText || (!ytId && (/\.m3u8?(\?|$)/i.test(rawUrl) || /[?&](?:type|format)=m3u/i.test(rawUrl) || /\/playlist\.m3u/i.test(rawUrl)));

    if (looksLikeM3u) {
      try {
        if (state.room) switchView('room');
        setPlayerOverlay(true, true, 'Загружаем M3U плейлист...');
        const parsed = await api('/api/m3u/parse', {
          method: 'POST',
          timeoutMs: 18000,
          body: JSON.stringify(rawM3uText ? { text: rawM3uText, url: rawUrl } : { url: rawUrl })
        });

        if (parsed.kind === 'playlist' && Array.isArray(parsed.items) && parsed.items.length > 0) {
          if (parsed.items.length === 1) {
            state.m3uPlaylist = null;
            const only = parsed.items[0];
            const media = {
              type: 'direct',
              title: customTitle !== 'Видео по ссылке' ? customTitle : (only.title || customTitle),
              rawUrl: only.url,
              proxyUrl: only.proxyUrl || '',
              recommendedUrl: state.proxyMode === 'always' && only.proxyUrl ? only.proxyUrl : (only.url || only.proxyUrl),
              streamUrl: state.proxyMode === 'always' && only.proxyUrl ? only.proxyUrl : (only.url || only.proxyUrl),
              streamType: only.streamType || 'hls'
            };
            await broadcastOrCreateDirectRoom(media, media.title);
          } else {
            state.z01.sources = [];
            state.z01.videos = [];
            state.m3uPlaylist = {
              title: customTitle || 'M3U Плейлист',
              groups: parsed.groups || [],
              activeGroup: 'Все',
              items: parsed.items,
              activeIdx: 0,
              openDropdown: ''
            };
            await playM3uPlaylistItem(0, true);
            showToast(`M3U загружен: ${parsed.items.length} потоков`);
          }
          return;
        }

        // Single HLS or direct stream resolved from .m3u/.m3u8 URL
        state.m3uPlaylist = null;
        const streamTarget = parsed.url || rawUrl;
        const proxyTarget = parsed.proxyUrl || '';
        const chosenUrl = state.proxyMode === 'always' && proxyTarget ? proxyTarget : streamTarget;
        const media = {
          type: 'direct',
          title: customTitle,
          rawUrl: streamTarget,
          proxyUrl: proxyTarget,
          recommendedUrl: chosenUrl,
          streamUrl: chosenUrl,
          streamType: parsed.streamType || 'hls'
        };
        await broadcastOrCreateDirectRoom(media, customTitle);
        return;
      } catch (err) {
        setPlayerOverlay(false, false, '');
        showToast('Ошибка M3U: ' + (err.message || 'не удалось загрузить'));
        return;
      }
    }

    state.m3uPlaylist = null;
    const isHls = /\.m3u8?(\?|$)/i.test(rawUrl);
    const media = {
      type: ytId ? 'youtube' : 'direct',
      title: customTitle,
      streamUrl: rawUrl,
      rawUrl: rawUrl,
      youtubeId: ytId || '',
      streamType: ytId ? 'youtube' : (isHls ? 'hls' : 'mp4')
    };

    try {
      await broadcastOrCreateDirectRoom(media, customTitle);
    } catch (err) {
      showToast('Не удалось запустить видео: ' + (err.message || 'ошибка сети'));
    }
  }

  $('customLinkForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const rawUrl = $('customLinkUrl').value.trim();
    const m3uText = pendingM3uFileText;
    const customTitle = $('customLinkTitle').value.trim() || (pendingM3uFileName ? pendingM3uFileName.replace(/\.(m3u8?|txt)$/i, '') : 'Видео по ссылке');
    resetCustomLinkModalInputs();
    handleLaunchCustomVideo(rawUrl, customTitle, m3uText);
  });

  // ================= LOCAL RUST P2P TORRENT ENGINE CLIENT (127.0.0.1:47321) =================
  const LOCAL_TORRENT_DEFAULT = 'http://127.0.0.1:47321';
  let localTorrentOnline = false;
  let activeLocalTorrentId = null;
  const localOpenedTorrents = new Map();

  function parseOuloReleaseVoice(item) {
    if (Array.isArray(item.voices) && item.voices.length) {
      return item.voices.slice(0, 2).join(', ');
    }
    const t = String(item.title || '');
    const low = t.toLowerCase();
    const knownStudios = [
      ['Red Head Sound', /\bred\s*head\s*sound\b|\brhs\b/i],
      ['HDRezka', /\bhdrezka\b/i],
      ['LostFilm', /\blostfilm\b/i],
      ['Кубик в кубе', /кубик\s*в\s*кубе|kubik/i],
      ['Пифагор', /пифагор/i],
      ['Дубляж', /дубляж|\bdub\b|\|\s*d\b/i],
      ['Многоголосый', /многоголос|\bmvo\b/i],
      ['Авторский', /авторск|\bavo\b/i],
      ['Субтитры', /субтитр|\bsub\b/i],
      ['Original', /\boriginal\b|\beng\b/i]
    ];
    for (const [label, rx] of knownStudios) {
      if (rx.test(t)) return label;
    }
    return /[а-яё]/i.test(low) ? 'Русский' : 'Original';
  }

  function parseOuloReleaseRipTag(item) {
    const t = String(item.title || '');
    const q = item.quality || 'HD';
    if (q === '4K' || /\b2160p\b|\b4k\b/i.test(t)) {
      if (/hdr/i.test(t)) return '4K HDR';
      if (/web-?dl/i.test(t)) return 'WEB-DL 4K';
      if (/bdremux|remux/i.test(t)) return '4K Remux';
      return '4K UHD';
    }
    if (/web-?dl/i.test(t)) return q === '1080p' ? 'WEB-DL 1080p' : `WEB-DL ${q}`;
    if (/web-?rip/i.test(t)) return `WEBRip ${q}`;
    if (/bdrip-?avc/i.test(t)) return 'BDRip-AVC';
    if (/bdremux|remux/i.test(t)) return `Remux ${q}`;
    if (/bdrip|blu-?ray/i.test(t)) return /hdr/i.test(t) ? `${q} HDR` : `BDRip ${q}`;
    if (/hdrip/i.test(t)) return 'HDRip';
    return q;
  }

  function scoreOuloTorrentRelease(item) {
    const t = String(item.title || '').toLowerCase();
    const seeders = Number(item.seeders || 0);
    const sizeGb = Number(item.sizeBytes || 0) / (1024 * 1024 * 1024);

    // Raw disc structures & camrips cannot stream cleanly in browser
    const isUnplayableDisc = /\bbdmv\b|\bdvd5\b|\bdvd9\b|blu-?ray\s*disc|\.iso\b|\b3d\b|half-?sbs|half-?ou|\bcamrip\b|\btelesync\b|\bts\s+720/i.test(t);
    if (isUnplayableDisc) return -10000 + seeders;

    let score = Math.log2(seeders + 1) * 32;
    if (seeders === 0) score -= 220;
    else if (seeders >= 20) score += 28;
    else if (seeders >= 5) score += 14;

    // Prefer fast, Chromium/WebView2-friendly 1080p / WEB-DL / AVC releases for instant start
    if (item.quality === '1080p') score += 34;
    else if (item.quality === '4K') score += (sizeGb > 0 && sizeGb <= 24 ? 32 : 12);
    else if (item.quality === '720p' || item.quality === 'HD') score += 18;

    if (item.isMp4 || /web-?dl|bdrip-?avc|h\.?264|avc/i.test(t)) score += 22;
    if (/hevc|h\.?265|x265/i.test(t)) score += 4;
    if (/dolby\s*vision|\bdovi\b|\bdv\b/i.test(t)) score -= 26;
    if (/bdremux|remux/i.test(t) || sizeGb > 26) score -= 28;
    if (sizeGb >= 1.2 && sizeGb <= 15) score += 18;

    // Prefer Russian dub when UI is Russian
    if (OULO_LANG === 'ru' && (/дубляж|\bdub\b/i.test(t) || (Array.isArray(item.voices) && item.voices.some(v => /дубляж/i.test(v))))) {
      score += 20;
    }
    return score;
  }

  const ouloSearchResultCache = new Map(); // cacheKey -> { ts, releases }

  function pickPreferredOuloReleaseIdx(releases, activeMagnet = '') {
    if (!Array.isArray(releases) || !releases.length) return 0;
    if (activeMagnet) {
      const mIdx = releases.findIndex(r => r.magnet === activeMagnet);
      if (mIdx >= 0) return mIdx;
    }
    const prefVoice = (localStorage.getItem('oulo_preferred_voice') || '').toLowerCase();
    if (prefVoice) {
      const vIdx = releases.findIndex(r => r.title.toLowerCase().includes(prefVoice));
      if (vIdx >= 0) return vIdx;
    }
    return 0;
  }

  async function searchOuloBalancerReleases(movie, signal) {
    const base = getLocalTorrentBaseUrl();
    const title = String(movie?.title || movie?.name || '').trim();
    const orig = String(movie?.original_title || movie?.original_name || '').trim();
    const year = String(movie?.year || movie?.release_date || movie?.first_air_date || '').slice(0, 4);
    const imdb = String(movie?.imdb_id || '').trim();

    const cacheKey = `${imdb || title.toLowerCase()}|${year}`;
    const cached = ouloSearchResultCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < 180000 && cached.releases.length) {
      return cached.releases.map((r, idx) => ({ ...r, active: idx === 0 }));
    }

    const fetchQuery = async (q, y, im) => {
      if (!q && !im) return [];
      const params = new URLSearchParams();
      if (q) params.set('q', q);
      if (y) params.set('year', y);
      if (im) params.set('imdb', im);
      const res = await fetch(`${base}/api/search?${params.toString()}`, { signal, cache: 'no-store' });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data?.results) ? data.results : [];
    };

    let raw = await fetchQuery(title || orig, year, imdb);
    if (raw.length < 3 && orig && orig.toLowerCase() !== title.toLowerCase()) {
      const extra = await fetchQuery(orig, year, '');
      raw = raw.concat(extra);
    }
    if (!raw.length && year) {
      raw = await fetchQuery(title || orig, '', imdb);
    }

    // Deduplicate by magnet and by (size + rip + voice), keeping highest seeders
    const byMagnet = new Map();
    for (const r of raw) {
      if (!r || !r.magnet || !String(r.magnet).startsWith('magnet:')) continue;
      const existing = byMagnet.get(r.magnet);
      if (!existing || Number(r.seeders || 0) > Number(existing.seeders || 0)) {
        byMagnet.set(r.magnet, r);
      }
    }

    const deduped = [];
    const seenSignature = new Map();
    const sortedRaw = Array.from(byMagnet.values()).sort((a, b) => scoreOuloTorrentRelease(b) - scoreOuloTorrentRelease(a));
    for (const r of sortedRaw) {
      const voice = parseOuloReleaseVoice(r);
      const rip = parseOuloReleaseRipTag(r);
      const sig = `${voice.toLowerCase()}|${rip.toLowerCase()}|${String(r.size || '').toLowerCase()}`;
      const prevIdx = seenSignature.get(sig);
      if (prevIdx !== undefined) {
        if (Number(r.seeders || 0) > Number(deduped[prevIdx].seeders || 0)) {
          deduped[prevIdx] = { ...r, _voiceLabel: voice, _ripTag: rip, _score: scoreOuloTorrentRelease(r) };
        }
        continue;
      }
      seenSignature.set(sig, deduped.length);
      deduped.push({ ...r, _voiceLabel: voice, _ripTag: rip, _score: scoreOuloTorrentRelease(r) });
    }

    const playable = deduped.filter(r => r._score > -5000);
    const finalItems = (playable.length ? playable : deduped).slice(0, 30);

    const mapped = finalItems.map((r, idx) => {
      const metaParts = [r.size, `${r.seeders || 0} сидов`].filter(Boolean);
      return {
        title: `${r._voiceLabel} · ${r._ripTag}`,
        fullTitle: r.title || '',
        groupTitle: metaParts.join(' · '),
        badge: r.quality || 'P2P',
        quality: r.quality || 'P2P',
        size: r.size || '',
        seeders: Number(r.seeders || 0),
        magnet: r.magnet,
        isMp4: !!r.isMp4,
        _isOuloRelease: true,
        active: idx === 0
      };
    });
    if (mapped.length) {
      ouloSearchResultCache.set(cacheKey, { ts: Date.now(), releases: mapped });
      if (ouloSearchResultCache.size > 30) {
        const oldest = ouloSearchResultCache.keys().next().value;
        if (oldest) ouloSearchResultCache.delete(oldest);
      }
    }
    return mapped;
  }

  function extractTorrentEpisodeLabel(fileName, fallbackNum) {
    const m = String(fileName || '').match(/s(\d{1,2})[\s._-]*e(\d{1,3})/i)
      || String(fileName || '').match(/(\d{1,2})x(\d{1,3})/i);
    if (m) {
      const s = Number(m[1]);
      const e = Number(m[2]);
      return { season: s, episode: e, label: `S${s < 10 ? '0' + s : s}E${e < 10 ? '0' + e : e}` };
    }
    const eOnly = String(fileName || '').match(/(?:ep|episode|серия|сер\.?)[\s._-]*(\d{1,3})/i);
    if (eOnly) {
      const e = Number(eOnly[1]);
      return { season: 0, episode: e, label: `${e < 10 ? '0' + e : e} серия` };
    }
    return { season: 0, episode: fallbackNum, label: `${fallbackNum < 10 ? '0' + fallbackNum : fallbackNum} серия` };
  }

  let moviePrewarmTimer = null;
  let lastPrewarmMovieKey = '';
  let prewarmedMagnetUrl = '';
  function scheduleMovieTorrentPrewarm(movie) {
    clearTimeout(moviePrewarmTimer);
    if (!movie || state.tvMode || !localTorrentOnline) return;
    const key = `${movie.type || 'movie'}:${movie.id || ''}:${movie.imdb_id || ''}`;
    if (key === lastPrewarmMovieKey) return;
    moviePrewarmTimer = setTimeout(async () => {
      if (!localTorrentOnline || $('movieModal')?.classList.contains('hidden')) return;
      if (!state.selectedMovie || String(state.selectedMovie.id) !== String(movie.id)) return;
      lastPrewarmMovieKey = key;
      try {
        // Use the EXACT same search + scorer + preferred-voice picker that "Watch" uses
        const releases = await searchOuloBalancerReleases(movie);
        if (!releases.length || $('movieModal')?.classList.contains('hidden')) return;
        if (!state.selectedMovie || String(state.selectedMovie.id) !== String(movie.id)) return;
        const chosen = releases[pickPreferredOuloReleaseIdx(releases)] || releases[0];
        if (!chosen || !chosen.magnet) return;
        prewarmedMagnetUrl = chosen.magnet;
        const base = getLocalTorrentBaseUrl();
        fetch(`${base}/api/prewarm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            magnet: chosen.magnet,
            title: movie.title || chosen.title || '',
            hintServer: window.location.origin
          })
        }).catch(() => {});
      } catch {}
    }, 450);
  }

  async function openOuloBalancerRelease(releaseIdx, broadcastToRoom = true) {
    const rel = state.z01.voices[releaseIdx];
    if (!rel || !rel.magnet) return;
    const { seq, signal } = beginZ01Request();
    state.z01.activeVoiceIdx = releaseIdx;
    state.z01.openDropdown = '';
    renderZ01Panel();
    setPlayerOverlay(true, true, `Подключаемся к раздаче oulo (${rel.quality || 'P2P'})...`);

    try {
      const base = getLocalTorrentBaseUrl();
      const res = await fetch(`${base}/api/open`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          magnet: rel.magnet,
          title: state.z01.movie?.title || rel.fullTitle || rel.title,
          hintServer: window.location.origin
        })
      });
      if (isZ01Stale(seq)) return;
      const data = await res.json();
      if (!res.ok || !data || !data.ok) {
        throw new Error(data?.error || 'Не удалось открыть P2P-раздачу');
      }

      localOpenedTorrents.set(rel.magnet, data);
      const files = Array.isArray(data.files) ? data.files : [];
      if (!files.length) {
        throw new Error('В торренте не найдено видеофайлов');
      }

      const isMulti = files.length > 1;
      state.z01.videos = files.map((f, i) => {
        const epMeta = isMulti ? extractTorrentEpisodeLabel(f.name, i + 1) : { season: 0, episode: 0, label: '' };
        return {
          _isOuloTorrentFile: true,
          title: f.name || state.z01.movie?.title || rel.title,
          voice_name: rel.title,
          quality: rel.quality || 'P2P',
          season: epMeta.season,
          episode: epMeta.episode,
          epLabel: epMeta.label,
          fileSizeStr: f.size ? formatBytesCompact(f.size) : '',
          torrentId: data.id,
          torrentFileIdx: f.idx,
          magnet: rel.magnet,
          streamUrl: f.streamUrl,
          streamType: f.streamType || (/\.m3u8(\?|$)/i.test(f.streamUrl || '') ? 'hls' : 'mp4')
        };
      });

      let targetIdx = 0;
      if (isMulti) {
        const savedProg = state.pendingRestoreState || getMergedMovieProgress(state.z01.movie);
        if (savedProg?.episode > 0) {
          const matched = state.z01.videos.findIndex((v, i) => Number(v.episode) === Number(savedProg.episode) || (i + 1) === Number(savedProg.episode));
          if (matched >= 0) targetIdx = matched;
        }
      } else if (typeof data.defaultFileIdx === 'number') {
        const defMatch = state.z01.videos.findIndex(v => v.torrentFileIdx === data.defaultFileIdx);
        if (defMatch >= 0) targetIdx = defMatch;
      }

      state.z01.activeVideoIdx = targetIdx;
      renderZ01Panel();
      await selectZ01VideoItem(targetIdx, broadcastToRoom);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (isZ01Stale(seq)) return;
      // Try next release automatically if first failed
      const nextRelIdx = releaseIdx + 1;
      if (broadcastToRoom && nextRelIdx < Math.min(state.z01.voices.length, 3) && !rel._retried) {
        rel._retried = true;
        return openOuloBalancerRelease(nextRelIdx, broadcastToRoom);
      }
      setPlayerOverlay(true, false, `Ошибка oulo P2P: ${e.message}. Выберите другую раздачу или источник.`);
    }
  }

  function getLocalTorrentBaseUrl() {
    if (window.__OULO_LOCAL_TORRENT_URL) return String(window.__OULO_LOCAL_TORRENT_URL).replace(/\/$/, '');
    try {
      const custom = localStorage.getItem('oulo_local_torrent_url');
      if (custom && /^https?:\/\//i.test(custom)) return custom.replace(/\/$/, '');
    } catch {}
    return LOCAL_TORRENT_DEFAULT;
  }

  async function probeLocalTorrentDaemon() {
    if (state.tvMode) {
      localTorrentOnline = false;
      return null;
    }
    const base = getLocalTorrentBaseUrl();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = setTimeout(() => ctrl?.abort(), 1400);
    try {
      const res = await fetch(`${base}/health`, { signal: ctrl?.signal, cache: 'no-store' });
      clearTimeout(t);
      if (!res.ok) return null;
      const data = await res.json();
      if (data && data.ok) {
        localTorrentOnline = true;
        return data;
      }
    } catch {
      clearTimeout(t);
    }
    localTorrentOnline = false;
    return null;
  }

  async function refreshLocalTorrentDaemonUi() {
    const bar = $('torrentDaemonStatus');
    const txt = $('torrentDaemonStatusText');
    const searchInput = $('torrentSearchInput');
    if (searchInput && !searchInput.value.trim()) {
      const curTitle = state.z01?.movie?.title || state.room?.media?.title || '';
      if (curTitle && curTitle !== 'Видео по ссылке') searchInput.value = curTitle;
    }
    if (bar && txt) {
      bar.classList.remove('online', 'offline');
      txt.textContent = 'Проверяем локальный Rust-движок...';
    }
    const info = await probeLocalTorrentDaemon();
    if (!bar || !txt) return;
    if (info) {
      bar.classList.add('online');
      txt.textContent = `Rust P2P-движок активен (${info.engine || 'oulo-rqbit'}) · 0% трафика через VPS`;
    } else {
      bar.classList.add('offline');
      txt.innerHTML = 'Для P2P-источника oulo установите <a href="/download" style="color:var(--accent);text-decoration:underline;font-weight:600;">oulo-desktop.exe</a>';
    }
  }

  async function playLocalTorrentFile(torrentData, fileObj, magnet) {
    if (!fileObj || !fileObj.streamUrl) return;
    activeLocalTorrentId = torrentData.id;
    const title = torrentData.files && torrentData.files.length > 1
      ? `${torrentData.name} · ${fileObj.name}`
      : (torrentData.name || fileObj.name || 'Торрент');

    const torrentStreamType = (fileObj.streamType === 'hls' || /\.m3u8(\?|$)/i.test(fileObj.streamUrl)) ? 'hls' : 'mp4';
    const torrentMedia = {
      type: 'torrent',
      title,
      magnet,
      torrentId: torrentData.id,
      torrentFileIdx: fileObj.idx,
      streamUrl: fileObj.streamUrl,
      rawUrl: fileObj.streamUrl,
      streamType: torrentStreamType,
      needsProxy: false
    };

    closeModal('customLinkModal');
    if (state.room && state.currentView === 'room') {
      state.room.media = torrentMedia;
      state.room.playback = { playing: true, currentTime: 0, rate: 1, updatedAt: Date.now() };
      renderRoomHeader(state.room);
      loadMediaIntoPlayer(torrentMedia, { playing: true, currentTime: 0 });
      if (socket.connected) {
        socket.emit('room:set_media', {
          roomCode: state.room.code,
          media: torrentMedia,
          initialTime: 0,
          playing: true
        });
      }
    } else {
      if (!(await ensureAuthenticated())) return;
      const res = await api('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({ name: title, isPublic: false, media: torrentMedia })
      });
      await joinRoomByCode(res.room.code);
    }
  }

  async function openLocalTorrentMagnet(magnet, title = '', preferredFileIdx = null, silentRoomJoin = false) {
    const cleanMagnet = String(magnet || '').trim();
    if (!cleanMagnet.startsWith('magnet:')) {
      if (!silentRoomJoin) showToast('Вставьте корректную magnet-ссылку');
      return null;
    }
    const alive = localTorrentOnline ? true : !!(await probeLocalTorrentDaemon());
    if (!alive) {
      if (!silentRoomJoin) showToast('Для торрентов запустите десктопное приложение oulo-desktop.exe');
      return null;
    }
    const base = getLocalTorrentBaseUrl();
    const res = await fetch(`${base}/api/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet: cleanMagnet, title, hintServer: window.location.origin })
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      if (!silentRoomJoin) showToast(data.error || 'Не удалось открыть торрент');
      return null;
    }

    localOpenedTorrents.set(cleanMagnet, data);
    const files = Array.isArray(data.files) ? data.files : [];
    if (typeof preferredFileIdx === 'number') {
      const exact = files.find((f) => f.idx === preferredFileIdx) || files[0];
      return exact ? { data, file: exact } : null;
    }

    if (files.length <= 1) {
      const first = files[0];
      if (first) await playLocalTorrentFile(data, first, cleanMagnet);
      return { data, file: first };
    }

    const box = $('torrentFilesBox');
    const list = $('torrentFilesList');
    const head = $('torrentFilesTitle');
    if (box && list) {
      if (head) head.textContent = `${data.name || 'Раздача'} (${files.length} видео)`;
      list.innerHTML = '';
      files.forEach((f) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'torrent-item-row';
        btn.innerHTML = `
          <div class="torrent-item-main">
            <span class="torrent-item-title">${esc(f.name)}</span>
            <span class="torrent-item-meta">
              <span class="torrent-q-pill">${esc(f.ext.toUpperCase())}</span>
              <span>${formatBytesCompact(f.size)}</span>
            </span>
          </div>
        `;
        btn.addEventListener('click', () => playLocalTorrentFile(data, f, cleanMagnet));
        list.appendChild(btn);
      });
      box.classList.remove('hidden');
    }
    return { data, file: files[0] };
  }

  $('torrentSearchForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = ($('torrentSearchInput')?.value || '').trim();
    if (!q) return;
    const btn = $('torrentSearchBtn');
    const list = $('torrentResultsList');
    const filesBox = $('torrentFilesBox');
    filesBox?.classList.add('hidden');

    const alive = localTorrentOnline ? true : !!(await probeLocalTorrentDaemon());
    if (!alive) {
      showToast('Запустите oulo-desktop.exe — поиск торрентов идёт локально без участия VPS');
      refreshLocalTorrentDaemonUi();
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '...'; }
    try {
      const base = getLocalTorrentBaseUrl();
      const params = new URLSearchParams({ q });
      const curMovie = state.z01?.movie;
      if (curMovie?.year) params.set('year', String(curMovie.year).slice(0, 4));
      if (curMovie?.imdb_id) params.set('imdb', String(curMovie.imdb_id));
      const res = await fetch(`${base}/api/search?${params.toString()}`);
      const data = await res.json();
      const items = Array.isArray(data.results) ? data.results : [];
      if (!list) return;
      list.innerHTML = '';
      if (!items.length) {
        list.innerHTML = '<div class="torrent-status-bar">Ничего не найдено — попробуйте другое название или вставьте magnet-ссылку ниже</div>';
        list.classList.remove('hidden');
        return;
      }
      items.forEach((item) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'torrent-item-row';
        const voiceTxt = Array.isArray(item.voices) && item.voices.length ? item.voices.slice(0, 2).join(', ') : '';
        row.innerHTML = `
          <div class="torrent-item-main">
            <span class="torrent-item-title">${esc(item.title)}</span>
            <span class="torrent-item-meta">
              <span class="torrent-q-pill">${esc(item.quality || 'HD')}</span>
              ${item.size ? `<span>${esc(item.size)}</span>` : ''}
              <span>Сиды: ${Number(item.seeders) || 0}</span>
              ${voiceTxt ? `<span>${esc(voiceTxt)}</span>` : ''}
            </span>
          </div>
        `;
        row.addEventListener('click', async () => {
          row.disabled = true;
          row.style.opacity = '0.6';
          try {
            await openLocalTorrentMagnet(item.magnet, item.title);
          } finally {
            row.disabled = false;
            row.style.opacity = '';
          }
        });
        list.appendChild(row);
      });
      list.classList.remove('hidden');
    } catch {
      showToast('Не удалось выполнить поиск торрентов');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Найти'; }
    }
  });

  $('torrentOpenMagnetBtn')?.addEventListener('click', async () => {
    const magnet = ($('torrentMagnetInput')?.value || '').trim();
    const btn = $('torrentOpenMagnetBtn');
    if (btn) btn.disabled = true;
    try {
      await openLocalTorrentMagnet(magnet, '');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // ================= Z01 ONLINE ENGINE IN ROOM (WITH RACE PROTECTION & PROGRESS RESTORE) =================
  let z01ReqSeq = 0;
  let z01AbortCtrl = null;

  function beginZ01Request() {
    if (z01AbortCtrl) {
      try { z01AbortCtrl.abort(); } catch {}
    }
    z01AbortCtrl = typeof window.AbortController === 'function' ? new window.AbortController() : null;
    return { seq: ++z01ReqSeq, signal: z01AbortCtrl ? z01AbortCtrl.signal : undefined };
  }

  function isZ01Stale(seq) {
    return seq !== z01ReqSeq;
  }

  async function loadZ01ForMovieInRoom(movie, autoBroadcastFirstStream = false) {
    if (!movie) return;
    state.m3uPlaylist = null;
    const { seq, signal } = beginZ01Request();
    $('z01Panel').classList.remove('hidden');
    setPlayerOverlay(true, true, `Опрашиваем источники для «${movie.title}»...`);

    state.z01 = {
      movie,
      uid: '',
      sources: [],
      activeSourceKey: '',
      seasons: [],
      activeSeasonIdx: 0,
      voices: [],
      activeVoiceIdx: 0,
      videos: [],
      activeVideoIdx: 0,
      qualities: {},
      activeQuality: '',
      openDropdown: ''
    };
    renderZ01Panel();

    try {
      const [sourcesRes, daemonInfo] = await Promise.all([
        api('/api/z01/sources', {
          method: 'POST',
          timeoutMs: 25000,
          signal,
          body: JSON.stringify({ movie, lang: OULO_LANG })
        }).catch((err) => ({ _error: err })),
        probeLocalTorrentDaemon().catch(() => null)
      ]);
      if (isZ01Stale(seq)) return;

      const remoteSources = (!sourcesRes || sourcesRes._error) ? [] : (sourcesRes.sources || []);
      state.z01.movie = (sourcesRes && !sourcesRes._error && sourcesRes.movie) ? sourcesRes.movie : movie;
      state.z01.uid = (sourcesRes && !sourcesRes._error && sourcesRes.uid) ? sourcesRes.uid : '';

      const mergedSources = [...remoteSources];
      if (daemonInfo && daemonInfo.ok) {
        mergedSources.unshift({
          key: 'oulo_p2p',
          name: 'oulo',
          badge: 'P2P',
          show: true,
          isOuloP2p: true
        });
      }
      state.z01.sources = mergedSources;

      const shownSources = state.z01.sources.filter(s => s.show);
      const firstSource = shownSources[0] || state.z01.sources[0];
      if (!firstSource) {
        if (sourcesRes && sourcesRes._error) {
          if (sourcesRes._error.name === 'AbortError') return;
          setPlayerOverlay(true, false, `Ошибка загрузки источников: ${sourcesRes._error.message}`);
        } else {
          setPlayerOverlay(true, false, 'Источники не найдены для этого названия');
        }
        renderZ01Panel();
        return;
      }

      // Prefer room's active balancer, pending mobile restore state, or user's saved progress
      const savedProg = getMergedMovieProgress(movie);
      const restoreHint = state.pendingRestoreState;
      const preferredKey = state.room?.media?.balancerKey || restoreHint?.balancerKey || savedProg?.balancerKey;
      const targetSource = state.z01.sources.find(s => s.key === preferredKey) || firstSource;
      await selectZ01Balancer(targetSource.key, autoBroadcastFirstStream);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (isZ01Stale(seq)) return;
      setPlayerOverlay(true, false, `Ошибка загрузки источников: ${e.message}`);
    }
  }

  async function selectZ01Balancer(sourceKey, autoPlay = true) {
    const src = state.z01.sources.find(s => s.key === sourceKey);
    if (!src) return;
    const { seq, signal } = beginZ01Request();

    state.z01.activeSourceKey = src.key;
    state.z01.openDropdown = '';
    state.z01.seasons = [];
    state.z01.activeSeasonIdx = 0;
    state.z01.voices = [];
    state.z01.activeVoiceIdx = 0;
    state.z01.videos = [];
    state.z01.activeVideoIdx = 0;
    state.z01.qualities = {};
    state.z01.activeQuality = '';
    if (autoPlay || !state.loadedStreamKey) {
      setPlayerOverlay(true, true, src.key === 'oulo_p2p'
        ? `Ищем P2P-раздачи oulo для «${state.z01.movie?.title || 'фильма'}»...`
        : `Загрузка «${src.name}»...`);
    }
    renderZ01Panel();

    if (src.key === 'oulo_p2p') {
      try {
        const releases = await searchOuloBalancerReleases(state.z01.movie, signal);
        if (isZ01Stale(seq)) return;

        if (!releases.length) {
          src._tried = true;
          const nextCandidate = state.z01.sources.find(s => s.show && s.key !== src.key && !s._tried);
          if (nextCandidate) {
            return selectZ01Balancer(nextCandidate.key, autoPlay);
          }
          setPlayerOverlay(true, false, 'Раздачи P2P не найдены. Выберите другой источник.');
          renderZ01Panel();
          return;
        }

        state.z01.seasons = [];
        state.z01.activeSeasonIdx = 0;
        state.z01.voices = releases;
        state.z01.videos = [];
        state.z01.activeVideoIdx = 0;
        state.z01.qualities = {};
        state.z01.activeQuality = '';

        const activeMagnet = state.room?.media?.magnet || '';
        const chosenIdx = pickPreferredOuloReleaseIdx(releases, activeMagnet);
        state.z01.activeVoiceIdx = chosenIdx;
        renderZ01Panel();

        if (autoPlay) {
          await openOuloBalancerRelease(chosenIdx, true);
        } else if (!state.loadedStreamKey) {
          setPlayerOverlay(false, false, '');
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        if (isZ01Stale(seq)) return;
        src._tried = true;
        const nextCandidate = state.z01.sources.find(s => s.show && s.key !== src.key && !s._tried);
        if (nextCandidate) {
          return selectZ01Balancer(nextCandidate.key, autoPlay);
        }
        setPlayerOverlay(true, false, `Ошибка балансера oulo: ${e.message}`);
      }
      return;
    }

    try {
      const bData = await api('/api/z01/balancer', {
        method: 'POST',
        timeoutMs: 25000,
        signal,
        body: JSON.stringify({
          url: src.url,
          movie: state.z01.movie,
          uid: state.z01.uid
        })
      });
      if (isZ01Stale(seq)) return;

      if (bData.error || (!bData.videos?.length)) {
        const nextCandidate = state.z01.sources.find(
          s => s.show && s.key !== src.key && !s._tried
        );
        src._tried = true;
        if (nextCandidate) {
          return selectZ01Balancer(nextCandidate.key, autoPlay);
        }
        // All balancers for current page language returned empty -> move to "Скоро" and lock!
        if (state.z01.movie && state.z01.movie.id) {
          reportMovieUnavailableOnAllBalancers(state.z01.movie);
        }
        setPlayerOverlay(true, false, 'Фильм пока недоступен ни на одном балансере — перенесён во вкладку «Скоро» и заблокирован.');
        renderZ01Panel();
        return;
      }

      if (state.z01.movie && state.z01.movie.id) {
        fetch('/api/availability/report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ movie: state.z01.movie, lang: OULO_LANG, available: true, source: src.name })
        }).catch(() => {});
      }

      state.z01.seasons = bData.seasons || [];
      state.z01.voices = bData.voices || [];
      state.z01.videos = bData.videos || [];
      state.z01.activeSeasonIdx = Math.max(0, state.z01.seasons.findIndex(s => s.active));
      state.z01.activeVoiceIdx = Math.max(0, state.z01.voices.findIndex(v => v.active));
      state.z01.activeVideoIdx = 0;

      // Restore saved voice / season / episode from mobile restore snapshot or saved movie progress
      const savedProg = state.pendingRestoreState || getMergedMovieProgress(state.z01.movie);
      const targetVoice = (savedProg?.voiceName || localStorage.getItem('oulo_preferred_voice') || '').trim().toLowerCase();
      if (targetVoice) {
        if (state.z01.voices.length > 1) {
          const matchVIdx = state.z01.voices.findIndex(v => normYo(v.title).includes(normYo(targetVoice)));
          if (matchVIdx >= 0 && matchVIdx !== state.z01.activeVoiceIdx && state.z01.voices[matchVIdx].url) {
            renderZ01Panel();
            return queryZ01SubUrl(state.z01.voices[matchVIdx].url, 'voice', matchVIdx, autoPlay);
          }
        } else if (state.z01.videos.length > 1 && !state.z01.seasons.length && !state.z01.videos[0]?.episode) {
          const matchVidIdx = state.z01.videos.findIndex(v => normYo(v.voice_name || v.title).includes(normYo(targetVoice)));
          if (matchVidIdx >= 0) {
            state.z01.activeVideoIdx = matchVidIdx;
          }
        }
      }

      // Restore saved season if series has multiple seasons
      if (savedProg?.season > 0 && state.z01.seasons.length > 1) {
        const matchSIdx = state.z01.seasons.findIndex((s, i) => Number(s.season) === Number(savedProg.season) || (i + 1) === Number(savedProg.season));
        if (matchSIdx >= 0 && matchSIdx !== state.z01.activeSeasonIdx && state.z01.seasons[matchSIdx].url) {
          renderZ01Panel();
          return queryZ01SubUrl(state.z01.seasons[matchSIdx].url, 'season', matchSIdx, autoPlay);
        }
      }

      // Restore saved episode index inside active season
      if (savedProg?.episode > 0 && state.z01.videos.length > 1) {
        const matchEIdx = state.z01.videos.findIndex((v, i) => Number(v.episode) === Number(savedProg.episode) || (i + 1) === Number(savedProg.episode));
        if (matchEIdx >= 0) {
          state.z01.activeVideoIdx = matchEIdx;
        }
      }

      renderZ01Panel();

      if (autoPlay && state.z01.videos[state.z01.activeVideoIdx]) {
        await selectZ01VideoItem(state.z01.activeVideoIdx, true);
      } else {
        setPlayerOverlay(false, false, '');
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (isZ01Stale(seq)) return;
      setPlayerOverlay(true, false, `Ошибка балансера ${src.name}: ${e.message}`);
    }
  }

  async function queryZ01SubUrl(url, type, index, autoPlay = true) {
    const { seq, signal } = beginZ01Request();
    state.z01.openDropdown = '';
    setPlayerOverlay(true, true, 'Обновляем список...');
    try {
      const bData = await api('/api/z01/balancer', {
        method: 'POST',
        timeoutMs: 25000,
        signal,
        body: JSON.stringify({
          url,
          movie: state.z01.movie,
          uid: state.z01.uid
        })
      });
      if (isZ01Stale(seq)) return;
      if (bData.seasons?.length) state.z01.seasons = bData.seasons;
      if (bData.voices?.length) state.z01.voices = bData.voices;
      if (bData.videos?.length) state.z01.videos = bData.videos;

      if (type === 'season') state.z01.activeSeasonIdx = index;
      if (type === 'voice') state.z01.activeVoiceIdx = index;
      state.z01.activeVideoIdx = 0;

      // Match saved episode if restoring
      const savedProg = state.pendingRestoreState || getMergedMovieProgress(state.z01.movie);
      if (savedProg?.episode > 0 && state.z01.videos.length > 1) {
        const matchEIdx = state.z01.videos.findIndex((v, i) => Number(v.episode) === Number(savedProg.episode) || (i + 1) === Number(savedProg.episode));
        if (matchEIdx >= 0) state.z01.activeVideoIdx = matchEIdx;
      }

      renderZ01Panel();
      if (autoPlay && state.z01.videos[state.z01.activeVideoIdx]) {
        await selectZ01VideoItem(state.z01.activeVideoIdx, true);
      } else {
        setPlayerOverlay(false, false, '');
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (isZ01Stale(seq)) return;
      showToast(e.message);
      setPlayerOverlay(false, false, '');
    }
  }

  async function selectZ01VideoItem(videoIndex, broadcastToRoom = true) {
    const item = state.z01.videos[videoIndex];
    if (!item) return;
    const { seq, signal } = beginZ01Request();
    state.z01.activeVideoIdx = videoIndex;
    renderZ01Panel();

    const restoreHint = state.pendingRestoreState;
    let newMedia = null;

    try {
      if (item._isOuloTorrentFile) {
        activeLocalTorrentId = item.torrentId;
        state.z01.qualities = {};
        state.z01.activeQuality = item.quality || 'P2P';
        renderZ01Panel();
        newMedia = {
          type: 'torrent',
          title: state.z01.movie?.title || item.title,
          poster: state.z01.movie?.poster || '',
          backdrop: state.z01.movie?.backdrop || '',
          movie: state.z01.movie,
          balancerKey: 'oulo_p2p',
          balancerName: 'oulo',
          season: item.season || 0,
          episode: item.episode || 0,
          voiceName: item.voice_name || (state.z01.voices[state.z01.activeVoiceIdx]?.title) || '',
          quality: item.quality || 'P2P',
          qualities: {},
          needsProxy: false,
          magnet: item.magnet,
          torrentId: item.torrentId,
          torrentFileIdx: item.torrentFileIdx,
          rawUrl: item.streamUrl,
          proxyUrl: '',
          workerUrl: '',
          recommendedUrl: item.streamUrl,
          streamUrl: item.streamUrl,
          youtubeId: '',
          streamType: item.streamType || (/\.m3u8(\?|$)/i.test(item.streamUrl || '') ? 'hls' : 'mp4'),
          subtitles: [],
          defaultSubtitle: ''
        };
      } else {
        setPlayerOverlay(true, true, 'Извлекаем поток видео...');
        const resolved = await api('/api/z01/resolve', {
          method: 'POST',
          timeoutMs: 25000,
          signal,
          body: JSON.stringify({
            url: item.url,
            method: item.method,
            headers: item.headers,
            qualities: item.qualities,
            subtitles: item.subtitles,
            defaultSubtitle: item.defaultSubtitle || '',
            imdb_id: state.z01.movie?.imdb_id || '',
            season: item.season || (state.z01.seasons[state.z01.activeSeasonIdx] ? state.z01.activeSeasonIdx + 1 : 0),
            episode: item.episode || 0,
            lang: OULO_LANG,
            uid: state.z01.uid
          })
        });
        if (isZ01Stale(seq)) return;

        const rawQualities = resolved.proxiedQualities || {};
        const sortedQKeys = sortQualityKeys(Object.keys(rawQualities));
        const sortedQualities = {};
        sortedQKeys.forEach(k => { sortedQualities[k] = rawQualities[k]; });
        state.z01.qualities = sortedQualities;

        const prefQuality = restoreHint?.quality || localStorage.getItem('oulo_preferred_quality') || '';
        const matchedQ = (prefQuality && sortedQKeys.find(k => k.toLowerCase() === prefQuality.toLowerCase())) || sortedQKeys[0] || item.quality || 'Auto';
        state.z01.activeQuality = matchedQ;
        const needsProxy = resolved.recommendedUrl === resolved.proxyUrl;
        if (state.z01.qualities[matchedQ]) {
          resolved.url = state.z01.qualities[matchedQ].raw || resolved.url;
          resolved.proxyUrl = state.z01.qualities[matchedQ].proxy || resolved.proxyUrl;
          resolved.workerUrl = state.z01.qualities[matchedQ].worker || resolved.workerUrl || '';
          resolved.recommendedUrl = state.proxyMode === 'off'
            ? resolved.url
            : (needsProxy ? (resolved.proxyUrl || resolved.url) : resolved.url);
        }
        renderZ01Panel();

        const activeSource = state.z01.sources.find(s => s.key === state.z01.activeSourceKey);
        const isYoutubeResolved = resolved.streamType === 'youtube' && !!resolved.youtubeId;
        const streamUrl = isYoutubeResolved ? '' : pickStreamUrl(resolved);
        if (!isYoutubeResolved && !streamUrl) {
          if (tryFallbackToNextBalancer()) return;
          setPlayerOverlay(true, false, 'Источник не вернул рабочую ссылку на поток. Выберите другой источник.');
          return;
        }
        const isHlsResolved = !isYoutubeResolved && (/\.m3u8(\?|$)|\/manifests\/|manifest\.php/i.test(resolved.url || '') || String(resolved.url || '').includes('manifest.m3u8'));

        newMedia = {
          type: 'z01',
          title: state.z01.movie?.title || item.title,
          poster: state.z01.movie?.poster || '',
          backdrop: state.z01.movie?.backdrop || '',
          movie: state.z01.movie,
          balancerKey: state.z01.activeSourceKey,
          balancerName: activeSource ? activeSource.name : state.z01.activeSourceKey,
          season: item.season || (state.z01.seasons[state.z01.activeSeasonIdx] ? state.z01.activeSeasonIdx + 1 : 0),
          episode: item.episode || 0,
          voiceName: item.voice_name || (state.z01.voices[state.z01.activeVoiceIdx]?.title) || '',
          quality: state.z01.activeQuality,
          qualities: state.z01.qualities,
          needsProxy: isYoutubeResolved ? false : needsProxy,
          rawUrl: resolved.url,
          proxyUrl: isYoutubeResolved ? '' : resolved.proxyUrl,
          workerUrl: isYoutubeResolved ? '' : (resolved.workerUrl || ''),
          recommendedUrl: resolved.recommendedUrl,
          streamUrl,
          youtubeId: isYoutubeResolved ? resolved.youtubeId : '',
          streamType: isYoutubeResolved ? 'youtube' : (isHlsResolved ? 'hls' : (resolved.streamType || 'hls')),
          subtitles: resolved.subtitles || [],
          defaultSubtitle: resolved.defaultSubtitle || item.defaultSubtitle || ''
        };
      }

      // Determine resume timestamp from mobile restore snapshot or saved movie progress (if same episode)
      let resumeSec = 0;
      const prog = restoreHint || getMergedMovieProgress(state.z01.movie);
      if (prog && prog.currentTime > 10) {
        const sameEpisode = (!newMedia.episode && !prog.episode) ||
          (Number(prog.season || 0) === Number(newMedia.season || 0) && Number(prog.episode || 0) === Number(newMedia.episode || 0));
        const notFinished = !prog.duration || prog.currentTime < (prog.duration - 20);
        if (sameEpisode && notFinished) {
          resumeSec = Math.floor(prog.currentTime);
        }
      }
      if (state.pendingRestoreState) {
        state.pendingRestoreState = null;
      }

      // Save to user watch history on server
      if (state.user && state.z01.movie) {
        api('/api/history', {
          method: 'POST',
          body: JSON.stringify({
            movie: state.z01.movie,
            balancerKey: newMedia.balancerKey,
            balancer: newMedia.balancerName,
            season: newMedia.season,
            episode: newMedia.episode,
            voiceName: newMedia.voiceName,
            quality: newMedia.quality,
            currentTime: resumeSec
          })
        }).then(r => {
          if (r.history) state.history = r.history;
          if (r.progress) state.progress = r.progress;
        }).catch(() => {});
      }

      const initialPlaying = restoreHint ? !!restoreHint.playing : true;
      const initialPlayback = { playing: initialPlaying, currentTime: resumeSec };
      if (broadcastToRoom && state.room) {
        const isHost = !state.room.hostOnlyControl || (state.user && state.room.hostId === state.user.id);
        if (!isHost) {
          setPlayerOverlay(false, false, '');
          showToast('Только хост может менять видео в этой комнате');
          return;
        }
        state.room.media = newMedia;
        state.room.playback = { ...initialPlayback, rate: 1, updatedAt: Date.now() };
        // Always load locally right away so the player never stalls on "Извлекаем поток видео..." if socket is mid-reconnect
        loadMediaIntoPlayer(newMedia, initialPlayback);
        if (socket.connected) {
          socket.emit('room:set_media', {
            roomCode: state.room.code,
            media: newMedia,
            initialTime: resumeSec,
            playing: initialPlaying
          });
        } else {
          api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
            method: 'POST',
            body: JSON.stringify({ media: newMedia, initialTime: resumeSec, playing: initialPlaying })
          }).catch(() => {});
        }
      } else {
        loadMediaIntoPlayer(newMedia, initialPlayback);
      }
      saveWatchState(true);
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      if (isZ01Stale(seq)) return;
      if (tryFallbackToNextBalancer()) return;
      setPlayerOverlay(true, false, `Ошибка потока: ${e.message}. Попробуйте другой источник.`);
    }
  }

  function sortQualityKeys(keys) {
    const rank = (k) => {
      const s = String(k || '').toLowerCase();
      if (s.includes('2160') || s.includes('4k')) return 2160;
      if (s.includes('1440') || s.includes('2k')) return 1440;
      if (s.includes('1080') || s.includes('fhd')) return 1080;
      if (s.includes('720') || s.includes('hd')) return 720;
      if (s.includes('480')) return 480;
      if (s.includes('360')) return 360;
      if (s.includes('240')) return 240;
      if (s.includes('auto') || s.includes('авто')) return 1;
      return parseInt(s, 10) || 0;
    };
    return [...keys].sort((a, b) => rank(b) - rank(a));
  }

  function pickStreamUrl(mediaOrResolved) {
    if (!mediaOrResolved) return '';
    if (state.proxyMode === 'always' && mediaOrResolved.proxyUrl) return mediaOrResolved.proxyUrl;
    if (state.proxyMode === 'off' && mediaOrResolved.rawUrl) return mediaOrResolved.rawUrl;
    return mediaOrResolved.recommendedUrl || mediaOrResolved.streamUrl || mediaOrResolved.rawUrl || '';
  }

  function renderZ01Panel() {
    const segBox = $('z01Segments');
    const dropGrid = $('z01DropdownGrid');
    const epStrip = $('z01EpisodesStrip');
    segBox.innerHTML = '';
    dropGrid.innerHTML = '';

    // Custom M3U multi-channel / multi-item playlist UI inside #z01Panel
    if (state.m3uPlaylist && Array.isArray(state.m3uPlaylist.items) && state.m3uPlaylist.items.length > 1) {
      const pl = state.m3uPlaylist;
      const curItem = pl.items[pl.activeIdx] || pl.items[0];
      const filtered = pl.activeGroup && pl.activeGroup !== 'Все'
        ? pl.items.filter(x => x.group === pl.activeGroup)
        : pl.items;

      if (pl.groups.length > 1) {
        const gBtn = document.createElement('button');
        gBtn.type = 'button';
        gBtn.className = `z01-seg${pl.openDropdown === 'm3u_group' ? ' open' : ''}`;
        gBtn.innerHTML = `<span class="z01-seg-label">ГРУППА</span><span class="z01-seg-val"><span class="z01-tag">M3U</span>${esc(pl.activeGroup || 'Все')}</span>`;
        gBtn.addEventListener('click', () => {
          pl.openDropdown = pl.openDropdown === 'm3u_group' ? '' : 'm3u_group';
          renderZ01Panel();
        });
        segBox.appendChild(gBtn);
      }

      const cBtn = document.createElement('button');
      cBtn.type = 'button';
      cBtn.className = `z01-seg${pl.openDropdown === 'm3u_item' ? ' open' : ''}`;
      cBtn.innerHTML = `<span class="z01-seg-label">ПЛЕЙЛИСТ (${filtered.length})</span><span class="z01-seg-val">${esc(curItem?.title || 'Поток')}</span>`;
      cBtn.addEventListener('click', () => {
        pl.openDropdown = pl.openDropdown === 'm3u_item' ? '' : 'm3u_item';
        renderZ01Panel();
      });
      segBox.appendChild(cBtn);

      if (pl.openDropdown === 'm3u_group') {
        dropGrid.classList.remove('hidden');
        ['Все', ...pl.groups].forEach(grp => {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = `z01-opt${pl.activeGroup === grp ? ' active' : ''}`;
          opt.textContent = grp;
          opt.addEventListener('click', () => {
            pl.activeGroup = grp;
            pl.openDropdown = '';
            renderZ01Panel();
          });
          dropGrid.appendChild(opt);
        });
      } else if (pl.openDropdown === 'm3u_item') {
        dropGrid.classList.remove('hidden');
        filtered.slice(0, 120).forEach(it => {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = `z01-opt${pl.activeIdx === it.index ? ' active' : ''}`;
          opt.textContent = `${it.index + 1}. ${it.title}`;
          opt.addEventListener('click', () => playM3uPlaylistItem(it.index, true));
          dropGrid.appendChild(opt);
        });
      } else {
        dropGrid.classList.add('hidden');
      }

      epStrip.innerHTML = '';
      epStrip.classList.remove('hidden');
      filtered.slice(0, 80).forEach(it => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `ep-btn${pl.activeIdx === it.index ? ' active' : ''}`;
        b.textContent = it.title.length > 26 ? it.title.slice(0, 25) + '…' : it.title;
        b.title = it.title;
        b.addEventListener('click', () => playM3uPlaylistItem(it.index, true));
        epStrip.appendChild(b);
      });
      return;
    }

    const { sources, activeSourceKey, seasons, activeSeasonIdx, voices, activeVoiceIdx, videos, activeVideoIdx, qualities, activeQuality, openDropdown } = state.z01;
    const standaloneQKeys = Object.keys(qualities || {});

    if (!sources.length && standaloneQKeys.length <= 1) {
      dropGrid.classList.add('hidden');
      epStrip.classList.add('hidden');
      return;
    }

    const activeSrc = sources.length ? (sources.find(s => s.key === activeSourceKey) || sources[0]) : null;

    const addSegment = (key, label, value, badge = '') => {
      const seg = document.createElement('div');
      seg.className = `z01-seg ${openDropdown === key ? 'open' : ''}`;
      seg.innerHTML = `
        <div class="z01-seg-top">
          <span class="z01-seg-label">${esc(label)}</span>
          <svg class="z01-seg-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>
        </div>
        <div class="z01-seg-val">
          ${badge ? `<span class="z01-tag">${esc(badge)}</span>` : ''}
          <span>${esc(value)}</span>
        </div>
      `;
      seg.addEventListener('click', () => {
        state.z01.openDropdown = state.z01.openDropdown === key ? '' : key;
        renderZ01Panel();
      });
      segBox.appendChild(seg);
    };

    // 1. Unified Source selector (HDRezka, KinoGo, and all Z01 balancers in one list)
    if (sources.length) {
      addSegment('source', 'Источник', activeSrc ? activeSrc.name : 'Источник', activeSrc?.badge || '');
    }

    // 2. Season segment (if series)
    if (seasons.length > 1) {
      const curS = seasons[activeSeasonIdx] || seasons[0];
      addSegment('season', 'Сезон', curS.title);
    }

    // 3. Voice / P2P Release segment
    if (voices.length >= 1) {
      const curV = voices[activeVoiceIdx] || voices[0];
      const segTitle = activeSourceKey === 'oulo_p2p' ? 'Раздача' : 'Озвучка';
      const segBadge = activeSourceKey === 'oulo_p2p' ? (curV.badge || curV.quality || 'P2P') : curV.groupTitle;
      addSegment('voice', segTitle, curV.title, segBadge);
    } else if (videos.length > 1 && !seasons.length && !videos[0]?.episode) {
      // Movie with multiple voice items inside videos
      const curItem = videos[activeVideoIdx] || videos[0];
      addSegment('movie_voice', 'Перевод', curItem.voice_name || curItem.title, curItem.quality);
    }

    // 4. Quality segment (show whenever at least 1 quality is known; open dropdown if multiple)
    const qKeys = Object.keys(qualities || {});
    if (qKeys.length >= 1) {
      addSegment('quality', 'Качество', activeQuality || qKeys[0]);
    }

    // Populate Dropdown Grid if open
    if (openDropdown === 'source') {
      dropGrid.classList.remove('hidden');
      sources.forEach(s => {
        const btn = document.createElement('button');
        btn.className = `z01-opt ${s.key === activeSourceKey ? 'active' : ''}`;
        const noteText = s.key === 'oulo_p2p'
          ? 'P2P · Локальный движок'
          : (s.key === 'kinogo'
            ? 'Без рекламы'
            : (s.show ? 'Онлайн' : 'Доп. источник'));
        btn.innerHTML = `
          <div class="z01-opt-title">${s.badge ? `<span class="z01-tag">${esc(s.badge)}</span> ` : ''}${esc(s.name)}</div>
          <div class="z01-opt-note">${noteText}</div>
        `;
        btn.onclick = () => selectZ01Balancer(s.key, true);
        dropGrid.appendChild(btn);
      });
    } else if (openDropdown === 'season') {
      dropGrid.classList.remove('hidden');
      seasons.forEach((s, idx) => {
        const btn = document.createElement('button');
        btn.className = `z01-opt ${idx === activeSeasonIdx ? 'active' : ''}`;
        btn.innerHTML = `<div class="z01-opt-title">${esc(s.title)}</div>`;
        btn.onclick = () => queryZ01SubUrl(s.url, 'season', idx);
        dropGrid.appendChild(btn);
      });
    } else if (openDropdown === 'voice') {
      dropGrid.classList.remove('hidden');
      voices.forEach((v, idx) => {
        const btn = document.createElement('button');
        btn.className = `z01-opt ${idx === activeVoiceIdx ? 'active' : ''}`;
        if (v.fullTitle) btn.title = v.fullTitle;
        btn.innerHTML = `
          <div class="z01-opt-title">${v._isOuloRelease && v.badge ? `<span class="z01-tag">${esc(v.badge)}</span> ` : ''}${esc(v.title)}</div>
          <div class="z01-opt-note">${esc(v.groupTitle || '')}</div>
        `;
        btn.onclick = () => {
          if (v._isOuloRelease) {
            openOuloBalancerRelease(idx, true);
            return;
          }
          if (v.title) localStorage.setItem('oulo_preferred_voice', v.title);
          queryZ01SubUrl(v.url, 'voice', idx);
        };
        dropGrid.appendChild(btn);
      });
    } else if (openDropdown === 'movie_voice') {
      dropGrid.classList.remove('hidden');
      videos.forEach((v, idx) => {
        const btn = document.createElement('button');
        btn.className = `z01-opt ${idx === activeVideoIdx ? 'active' : ''}`;
        btn.innerHTML = `
          <div class="z01-opt-title">${esc(v.voice_name || v.title)}</div>
          <div class="z01-opt-note">${esc(v.quality || '')}</div>
        `;
        btn.onclick = () => {
          const vName = v.voice_name || v.title || '';
          if (vName) localStorage.setItem('oulo_preferred_voice', vName);
          state.z01.openDropdown = '';
          selectZ01VideoItem(idx, true);
        };
        dropGrid.appendChild(btn);
      });
    } else if (openDropdown === 'quality') {
      dropGrid.classList.remove('hidden');
      qKeys.forEach(qk => {
        const btn = document.createElement('button');
        btn.className = `z01-opt ${qk === activeQuality ? 'active' : ''}`;
        btn.innerHTML = `<div class="z01-opt-title">${esc(qk)}</div>`;
        btn.onclick = () => {
          localStorage.setItem('oulo_preferred_quality', qk);
          state.z01.activeQuality = qk;
          state.z01.openDropdown = '';
          const qObj = qualities[qk];
          if (qObj) {
            if (typeof qObj.hlsLevel === 'number' && state.hls) {
              state.hls.currentLevel = qObj.hlsLevel;
              state.hls.nextLevel = qObj.hlsLevel;
              if (state.room && state.room.media) state.room.media.quality = qk;
            } else if (qObj.raw && state.room && state.room.media) {
              const video = $('mainVideo');
              const currentTime = video.currentTime || 0;
              const wasPlaying = !video.paused;
              const needsProxy = state.room.media.needsProxy !== undefined
                ? state.room.media.needsProxy
                : (state.room.media.recommendedUrl === state.room.media.proxyUrl);
              const nextRecommended = needsProxy ? (qObj.proxy || qObj.raw) : qObj.raw;
              const isHlsUrl = /\.m3u8(\?|$)|\/manifests\/|manifest\.php/i.test(qObj.raw) || String(qObj.raw).includes('manifest.m3u8');

              state.room.media.rawUrl = qObj.raw;
              state.room.media.proxyUrl = qObj.proxy;
              state.room.media.workerUrl = qObj.worker || '';
              state.room.media.recommendedUrl = nextRecommended;
              state.room.media.quality = qk;
              state.room.media.streamType = isHlsUrl ? 'hls' : 'mp4';
              state.room.media.streamUrl = pickStreamUrl(state.room.media);
              loadMediaIntoPlayer(state.room.media, { playing: wasPlaying, currentTime });
            }
          }
          renderZ01Panel();
        };
        dropGrid.appendChild(btn);
      });
    } else {
      dropGrid.classList.add('hidden');
    }

    // Episodes Strip for TV series
    const isSeriesEpisodes = videos.length > 1 && (seasons.length > 0 || videos.some(v => v.episode > 0));
    if ($('mobileZ01TabLabel')) {
      $('mobileZ01TabLabel').textContent = isSeriesEpisodes ? 'Серии' : 'Озвучка';
    }
    const tvSrcLbl = document.querySelector('#tvSourceBtn .tv-ctrl-lbl');
    if (tvSrcLbl) {
      tvSrcLbl.textContent = isSeriesEpisodes ? 'Озвучка и серии' : 'Озвучка';
    }
    if (isSeriesEpisodes) {
      epStrip.classList.remove('hidden');
      epStrip.innerHTML = '';
      videos.forEach((v, idx) => {
        const epBtn = document.createElement('button');
        epBtn.className = `ep-btn ${idx === activeVideoIdx ? 'active' : ''}`;
        const epNum = v.episode || idx + 1;
        const epTitle = v.epLabel || `${epNum < 10 ? '0' + epNum : epNum} серия`;
        const epSub = v._isOuloTorrentFile ? (v.fileSizeStr || v.quality || '') : (v.quality || v.voice_name || '');
        if (v._isOuloTorrentFile && v.title) epBtn.title = v.title;
        epBtn.innerHTML = `
          <span class="ep-num">${esc(epTitle)}</span>
          <span class="ep-sub">${esc(epSub)}</span>
        `;
        epBtn.onclick = () => selectZ01VideoItem(idx, true);
        epStrip.appendChild(epBtn);
      });
    } else {
      epStrip.classList.add('hidden');
    }
  }

  // Proxy Mode Toggle button
  function toggleProxyStreamMode() {
    const modes = ['auto', 'always', 'off'];
    const labels = { auto: 'Прокси: Авто', always: 'Прокси: Вкл', off: 'Прокси: Выкл' };
    const nextIdx = (modes.indexOf(state.proxyMode) + 1) % modes.length;
    state.proxyMode = modes[nextIdx];

    document.querySelectorAll('.btn-toggle-proxy, #toggleProxyStreamBtn').forEach(btn => {
      const span = btn.querySelector('span');
      if (span) span.textContent = labels[state.proxyMode];
      else btn.textContent = labels[state.proxyMode];
    });

    // Persist proxyMode preference on the server
    if (state.user) {
      api('/api/auth/profile', {
        method: 'PUT',
        body: JSON.stringify({ settings: { proxyMode: state.proxyMode } })
      }).catch(() => {});
    }

    if (state.room && state.room.media && state.room.media.rawUrl) {
      const video = $('mainVideo');
      const curTime = video.currentTime || 0;
      const wasPlaying = !video.paused;
      state.room.media.streamUrl = pickStreamUrl(state.room.media);
      loadMediaIntoPlayer(state.room.media, { playing: wasPlaying, currentTime: curTime });
    }
  }

  document.querySelectorAll('.btn-toggle-proxy, #toggleProxyStreamBtn').forEach(btn => {
    btn.addEventListener('click', toggleProxyStreamMode);
  });

  // ================= VIDEO & YOUTUBE PLAYER + SYNC =================
  function setPlayerOverlay(visible, loading = false, text = '') {
    const ov = $('playerEmptyOverlay');
    const sp = $('playerLoadingSpinner');
    const txt = $('playerStatusText');
    ov.classList.toggle('hidden', !visible);
    sp.classList.toggle('hidden', !loading);
    if (text) txt.textContent = text;
  }

  let ytApiPromise = null;
  function ensureYouTubeApi() {
    if (window.YT && typeof window.YT.Player === 'function') return Promise.resolve(window.YT);
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve) => {
      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prevReady === 'function') try { prevReady(); } catch {}
        resolve(window.YT);
      };
      const sc = document.createElement('script');
      sc.src = 'https://www.youtube.com/iframe_api';
      sc.async = true;
      document.head.appendChild(sc);
    });
    return ytApiPromise;
  }

  // ================= PLAYER SUBTITLES (WebVTT TRACKS + CUSTOM OVERLAY + POSITION + CC MENU) =================
  let currentSubList = [];
  let activeSubIndex = -1;
  let boundSubTrack = null;
  let subPreviewTimer = null;
  let subNativeFsActive = false;

  const SUB_POS_DEFAULT = 10;
  const SUB_POS_MIN = 2;
  const SUB_POS_MAX = 45;

  let subOffsetSec = 0;
  let subSizePref = 'm';
  let subBgPref = 'box';
  let subPosPct = SUB_POS_DEFAULT;
  try {
    subSizePref = localStorage.getItem('oulo_sub_size') || 'm';
    subBgPref = localStorage.getItem('oulo_sub_bg') || 'box';
    const savedPos = Number(localStorage.getItem('oulo_sub_pos'));
    if (Number.isFinite(savedPos)) {
      subPosPct = Math.max(SUB_POS_MIN, Math.min(SUB_POS_MAX, Math.round(savedPos)));
    }
  } catch {}

  function applySubtitleStylePrefs() {
    const sizeMap = { s: 'clamp(0.85rem, 1.7vw, 1.15rem)', m: 'clamp(1rem, 2.2vw, 1.45rem)', l: 'clamp(1.2rem, 2.8vw, 1.85rem)' };
    document.documentElement.style.setProperty('--oulo-sub-size', sizeMap[subSizePref] || sizeMap.m);
    document.documentElement.style.setProperty('--oulo-sub-bg', subBgPref === 'shadow' ? 'transparent' : 'rgba(6, 7, 10, 0.78)');
    document.documentElement.style.setProperty('--oulo-sub-bottom', `${subPosPct}%`);
    const overlay = $('ouloSubOverlay');
    if (overlay) {
      overlay.classList.toggle('sub-style-shadow', subBgPref === 'shadow');
      overlay.classList.toggle('sub-style-box', subBgPref !== 'shadow');
    }
  }
  applySubtitleStylePrefs();

  function sanitizeSubCueNode(node, outFrag) {
    if (!node) return;
    if (node.nodeType === 3) {
      const parts = String(node.nodeValue || '').split(/\r?\n/);
      parts.forEach((p, idx) => {
        if (idx > 0) outFrag.appendChild(document.createElement('br'));
        if (p) outFrag.appendChild(document.createTextNode(p));
      });
      return;
    }
    if (node.nodeType === 1) {
      const tag = node.nodeName.toUpperCase();
      if (tag === 'BR') {
        outFrag.appendChild(document.createElement('br'));
        return;
      }
      if (tag === 'I' || tag === 'B' || tag === 'U' || tag === 'EM' || tag === 'STRONG') {
        const el = document.createElement(tag.toLowerCase());
        Array.from(node.childNodes).forEach(ch => sanitizeSubCueNode(ch, el));
        outFrag.appendChild(el);
        return;
      }
      Array.from(node.childNodes).forEach(ch => sanitizeSubCueNode(ch, outFrag));
    }
  }

  function appendSanitizedCueContent(cue, targetEl) {
    const frag = document.createDocumentFragment();
    let usedHtml = false;
    if (cue && typeof cue.getCueAsHTML === 'function') {
      try {
        const rawFrag = cue.getCueAsHTML();
        if (rawFrag && rawFrag.childNodes && rawFrag.childNodes.length) {
          Array.from(rawFrag.childNodes).forEach(ch => sanitizeSubCueNode(ch, frag));
          usedHtml = true;
        }
      } catch {}
    }
    if (!usedHtml && cue && typeof cue.text === 'string') {
      const cleaned = cue.text.replace(/<[^>]+>/g, '');
      const parts = cleaned.split(/\r?\n/);
      parts.forEach((p, idx) => {
        if (idx > 0) frag.appendChild(document.createElement('br'));
        if (p) frag.appendChild(document.createTextNode(p));
      });
    }
    targetEl.appendChild(frag);
  }

  function clearSubtitleOverlay() {
    if (subPreviewTimer) {
      clearTimeout(subPreviewTimer);
      subPreviewTimer = null;
    }
    const overlay = $('ouloSubOverlay');
    if (overlay) {
      overlay.innerHTML = '';
      overlay.classList.remove('has-cues', 'is-preview');
    }
  }

  function renderActiveSubtitleCues(forceTimeScan = false) {
    const overlay = $('ouloSubOverlay');
    const video = $('mainVideo');
    if (!overlay) return;
    if (subNativeFsActive || !video || activeSubIndex < 0 || !boundSubTrack) {
      if (!overlay.classList.contains('is-preview')) {
        overlay.innerHTML = '';
        overlay.classList.remove('has-cues');
      }
      return;
    }

    let cuesToShow = [];
    try {
      if (!forceTimeScan && boundSubTrack.activeCues && boundSubTrack.activeCues.length) {
        cuesToShow = Array.from(boundSubTrack.activeCues);
      } else if (boundSubTrack.cues && boundSubTrack.cues.length) {
        const now = Number(video.currentTime) || 0;
        for (let i = 0; i < boundSubTrack.cues.length; i++) {
          const c = boundSubTrack.cues[i];
          if (now >= c.startTime && now <= c.endTime) {
            cuesToShow.push(c);
          }
        }
      }
    } catch {}

    if (!cuesToShow.length) {
      if (!overlay.classList.contains('is-preview')) {
        overlay.innerHTML = '';
        overlay.classList.remove('has-cues');
      }
      return;
    }

    if (subPreviewTimer) {
      clearTimeout(subPreviewTimer);
      subPreviewTimer = null;
    }
    overlay.classList.remove('is-preview');
    overlay.innerHTML = '';

    const seen = new Set();
    let rendered = 0;
    cuesToShow.forEach((cue) => {
      const key = String(cue.text || '').trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      const lineEl = document.createElement('div');
      lineEl.className = 'oulo-sub-line';
      const spanEl = document.createElement('span');
      spanEl.className = 'oulo-sub-cue';
      appendSanitizedCueContent(cue, spanEl);
      if (spanEl.textContent && spanEl.textContent.trim()) {
        lineEl.appendChild(spanEl);
        overlay.appendChild(lineEl);
        rendered++;
      }
    });
    overlay.classList.toggle('has-cues', rendered > 0);
  }

  function showSubtitlePositionPreview() {
    const overlay = $('ouloSubOverlay');
    if (!overlay) return;
    // If real cues are already visible on screen, moving --oulo-sub-bottom shifts them live!
    if (overlay.classList.contains('has-cues') && !overlay.classList.contains('is-preview')) {
      return;
    }
    const sampleText = OULO_LANG === 'tr'
      ? `Altyazı konumu · ${subPosPct}%`
      : (OULO_LANG === 'de'
        ? `Untertitel-Position · ${subPosPct}%`
        : (OULO_LANG === 'en'
          ? `Subtitle position · ${subPosPct}%`
          : `Позиция субтитров · ${subPosPct}%`));
    overlay.innerHTML = '';
    const lineEl = document.createElement('div');
    lineEl.className = 'oulo-sub-line';
    const spanEl = document.createElement('span');
    spanEl.className = 'oulo-sub-cue';
    spanEl.textContent = sampleText;
    lineEl.appendChild(spanEl);
    overlay.appendChild(lineEl);
    overlay.classList.add('has-cues', 'is-preview');
    if (subPreviewTimer) clearTimeout(subPreviewTimer);
    subPreviewTimer = setTimeout(() => {
      subPreviewTimer = null;
      overlay.classList.remove('is-preview');
      renderActiveSubtitleCues(false);
    }, 2200);
  }

  function setSubtitlePositionPct(nextPct, showPreview = true) {
    const clamped = Math.max(SUB_POS_MIN, Math.min(SUB_POS_MAX, Math.round(Number(nextPct) || SUB_POS_DEFAULT)));
    subPosPct = clamped;
    try { localStorage.setItem('oulo_sub_pos', String(subPosPct)); } catch {}
    applySubtitleStylePrefs();
    const valEl = $('tvSubPosVal');
    if (valEl) valEl.textContent = `${subPosPct}%`;
    const sliderEl = $('tvSubPosSlider');
    if (sliderEl && Number(sliderEl.value) !== subPosPct) {
      sliderEl.value = String(subPosPct);
    }
    if (showPreview) showSubtitlePositionPreview();
  }

  function detachBoundSubTrack() {
    if (boundSubTrack) {
      try { boundSubTrack.oncuechange = null; } catch {}
      boundSubTrack = null;
    }
  }

  // Keep custom subtitle overlay in sync on seek / native iOS video fullscreen transitions
  (() => {
    const video = $('mainVideo');
    if (!video || video._ouloSubEventsBound) return;
    video._ouloSubEventsBound = true;
    video.addEventListener('seeked', () => renderActiveSubtitleCues(true));
    video.addEventListener('emptied', () => clearSubtitleOverlay());
    video.addEventListener('webkitbeginfullscreen', () => {
      subNativeFsActive = true;
      clearSubtitleOverlay();
      if (boundSubTrack) {
        try { boundSubTrack.mode = 'showing'; } catch {}
      }
    });
    video.addEventListener('webkitendfullscreen', () => {
      subNativeFsActive = false;
      if (boundSubTrack) {
        try { boundSubTrack.mode = 'hidden'; } catch {}
        renderActiveSubtitleCues(true);
      }
    });
  })();

  function clearPlayerSubtitles() {
    currentSubList = [];
    activeSubIndex = -1;
    detachBoundSubTrack();
    clearSubtitleOverlay();
    const video = $('mainVideo');
    if (video) {
      Array.from(video.querySelectorAll('track[data-oulo-sub]')).forEach(t => t.remove());
      try {
        for (let i = 0; i < video.textTracks.length; i++) {
          if (video.textTracks[i].kind !== 'metadata') {
            video.textTracks[i].mode = 'disabled';
          }
        }
      } catch {}
    }
    const menu = $('tvSubtitleMenu');
    const btn = $('tvSubtitlesBtn');
    const wrap = $('playerWrapper');
    if (menu) { menu.innerHTML = ''; menu.classList.add('hidden'); }
    if (btn) { btn.classList.remove('active'); btn.classList.add('hidden'); }
    if (wrap) wrap.classList.remove('sub-menu-open');
  }

  function applySubtitleTimingOffset(track, offsetSec) {
    if (!track || !track.cues) return;
    try {
      const cues = track.cues;
      for (let i = 0; i < cues.length; i++) {
        const c = cues[i];
        if (typeof c._ouloOrigStart !== 'number') {
          c._ouloOrigStart = c.startTime;
          c._ouloOrigEnd = c.endTime;
        }
        const nextStart = Math.max(0, c._ouloOrigStart + offsetSec);
        const nextEnd = Math.max(nextStart + 0.15, c._ouloOrigEnd + offsetSec);
        c.startTime = nextStart;
        c.endTime = nextEnd;
      }
    } catch {}
  }

  function applyOffsetToActiveSubtitleTrack() {
    const video = $('mainVideo');
    if (!video || activeSubIndex < 0) return;
    const trackEls = Array.from(video.querySelectorAll('track[data-oulo-sub]'));
    const activeEl = trackEls[activeSubIndex];
    if (activeEl && activeEl.track) {
      applySubtitleTimingOffset(activeEl.track, subOffsetSec);
      renderActiveSubtitleCues(true);
    }
  }

  function selectPlayerSubtitle(idx, announce = false) {
    const video = $('mainVideo');
    const menu = $('tvSubtitleMenu');
    const btn = $('tvSubtitlesBtn');
    const lbl = $('tvSubtitlesLbl');
    if (!video) return;

    const safeIdx = (idx >= 0 && idx < currentSubList.length) ? idx : -1;
    activeSubIndex = safeIdx;
    detachBoundSubTrack();

    const trackEls = Array.from(video.querySelectorAll('track[data-oulo-sub]'));
    trackEls.forEach((trEl, i) => {
      if (trEl.track) {
        if (i === safeIdx) {
          trEl.track.mode = subNativeFsActive ? 'showing' : 'hidden';
          boundSubTrack = trEl.track;
          boundSubTrack.oncuechange = () => renderActiveSubtitleCues(false);
          if (subOffsetSec !== 0) {
            applySubtitleTimingOffset(trEl.track, subOffsetSec);
          }
        } else {
          trEl.track.mode = 'disabled';
        }
      }
    });
    // Also ensure any other browser/HLS native caption/subtitle textTracks stay disabled to prevent double captions (preserve metadata tracks!)
    try {
      const ownedTracks = new Set(trackEls.map(t => t.track));
      for (let i = 0; i < video.textTracks.length; i++) {
        const tt = video.textTracks[i];
        if (!ownedTracks.has(tt) && tt.kind !== 'metadata') {
          tt.mode = 'disabled';
        }
      }
    } catch {}

    if (safeIdx < 0) {
      clearSubtitleOverlay();
    } else {
      renderActiveSubtitleCues(true);
    }

    if (btn) btn.classList.toggle('active', safeIdx >= 0);
    if (lbl) {
      if (safeIdx >= 0) {
        const s = currentSubList[safeIdx];
        lbl.textContent = s.lang === 'ru' ? 'RU' : (s.lang === 'tr' ? 'TR' : (s.lang === 'de' ? 'DE' : (s.lang === 'en' ? 'EN' : 'CC')));
      } else {
        lbl.textContent = 'CC';
      }
    }
    if (menu) {
      menu.querySelectorAll('.tv-sub-opt').forEach(el => {
        el.classList.toggle('active', Number(el.dataset.subIdx) === safeIdx);
      });
    }
  }

  function closeSubtitleMenu() {
    $('tvSubtitleMenu')?.classList.add('hidden');
    $('playerWrapper')?.classList.remove('sub-menu-open');
  }

  function renderSubtitleMenu() {
    const menu = $('tvSubtitleMenu');
    const btn = $('tvSubtitlesBtn');
    if (!menu || !btn) return;
    if (!currentSubList.length) {
      btn.classList.add('hidden');
      closeSubtitleMenu();
      return;
    }
    btn.classList.remove('hidden');
    menu.innerHTML = '';

    const offBtn = document.createElement('button');
    offBtn.type = 'button';
    offBtn.className = `tv-sub-opt ${activeSubIndex === -1 ? 'active' : ''}`;
    offBtn.dataset.subIdx = '-1';
    const offLabel = OULO_LANG === 'tr' ? 'Kapalı' : (OULO_LANG === 'de' ? 'Aus' : (OULO_LANG === 'en' ? 'Off' : 'Выкл'));
    offBtn.innerHTML = `<span>${offLabel}</span><span class="sub-check">✓</span>`;
    offBtn.onclick = (e) => {
      e.stopPropagation();
      selectPlayerSubtitle(-1, true);
      closeSubtitleMenu();
    };
    menu.appendChild(offBtn);

    currentSubList.forEach((s, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `tv-sub-opt ${idx === activeSubIndex ? 'active' : ''}`;
      b.dataset.subIdx = String(idx);
      b.innerHTML = `<span>${esc(s.label || 'Subtitles')}</span><span class="sub-check">✓</span>`;
      b.onclick = (e) => {
        e.stopPropagation();
        selectPlayerSubtitle(idx, true);
        closeSubtitleMenu();
      };
      menu.appendChild(b);
    });

    // Timing Offset (±0.5s), Size (S/M/L), Background, and Vertical Position (Up / Down + slider)
    const ctrlWrap = document.createElement('div');
    ctrlWrap.className = 'tv-sub-controls';
    ctrlWrap.onclick = (e) => e.stopPropagation();
    const fmtOff = `${subOffsetSec > 0 ? '+' : ''}${subOffsetSec.toFixed(1)}s`;
    ctrlWrap.innerHTML = `
      <div class="tv-sub-ctrl-row">
        <span>Сдвиг</span>
        <div class="tv-sub-ctrl-btns">
          <button type="button" class="tv-sub-mini-btn" data-sub-delta="-0.5">-0.5</button>
          <button type="button" class="tv-sub-mini-btn" data-sub-reset="1" id="tvSubOffsetVal">${fmtOff}</button>
          <button type="button" class="tv-sub-mini-btn" data-sub-delta="0.5">+0.5</button>
        </div>
      </div>
      <div class="tv-sub-ctrl-row">
        <span>Размер</span>
        <div class="tv-sub-ctrl-btns">
          <button type="button" class="tv-sub-mini-btn ${subSizePref === 's' ? 'active' : ''}" data-sub-size="s">S</button>
          <button type="button" class="tv-sub-mini-btn ${subSizePref === 'm' ? 'active' : ''}" data-sub-size="m">M</button>
          <button type="button" class="tv-sub-mini-btn ${subSizePref === 'l' ? 'active' : ''}" data-sub-size="l">L</button>
          <button type="button" class="tv-sub-mini-btn ${subBgPref === 'box' ? 'active' : ''}" data-sub-bg="toggle">Фон</button>
        </div>
      </div>
      <div class="tv-sub-ctrl-row">
        <span>Позиция</span>
        <div class="tv-sub-ctrl-btns">
          <button type="button" class="tv-sub-mini-btn" data-sub-pos-delta="-2" title="Опустить субтитры" aria-label="Опустить субтитры">↓</button>
          <button type="button" class="tv-sub-mini-btn" data-sub-pos-reset="1" id="tvSubPosVal" title="Сбросить позицию">${subPosPct}%</button>
          <button type="button" class="tv-sub-mini-btn" data-sub-pos-delta="2" title="Поднять субтитры" aria-label="Поднять субтитры">↑</button>
        </div>
      </div>
      <div class="tv-sub-ctrl-row tv-sub-pos-slider-row">
        <input type="range" class="tv-sub-pos-slider" id="tvSubPosSlider" min="${SUB_POS_MIN}" max="${SUB_POS_MAX}" step="1" value="${subPosPct}" aria-label="Позиция субтитров" />
      </div>
    `;
    ctrlWrap.querySelectorAll('[data-sub-delta]').forEach(el => {
      el.addEventListener('click', () => {
        subOffsetSec = Math.round((subOffsetSec + Number(el.dataset.subDelta)) * 10) / 10;
        applyOffsetToActiveSubtitleTrack();
        const valEl = ctrlWrap.querySelector('#tvSubOffsetVal');
        if (valEl) valEl.textContent = `${subOffsetSec > 0 ? '+' : ''}${subOffsetSec.toFixed(1)}s`;
      });
    });
    ctrlWrap.querySelector('[data-sub-reset]')?.addEventListener('click', () => {
      subOffsetSec = 0;
      applyOffsetToActiveSubtitleTrack();
      const valEl = ctrlWrap.querySelector('#tvSubOffsetVal');
      if (valEl) valEl.textContent = '0.0s';
    });
    ctrlWrap.querySelectorAll('[data-sub-size]').forEach(el => {
      el.addEventListener('click', () => {
        subSizePref = el.dataset.subSize;
        try { localStorage.setItem('oulo_sub_size', subSizePref); } catch {}
        applySubtitleStylePrefs();
        renderSubtitleMenu();
      });
    });
    ctrlWrap.querySelector('[data-sub-bg]')?.addEventListener('click', () => {
      subBgPref = subBgPref === 'box' ? 'shadow' : 'box';
      try { localStorage.setItem('oulo_sub_bg', subBgPref); } catch {}
      applySubtitleStylePrefs();
      renderSubtitleMenu();
    });
    ctrlWrap.querySelectorAll('[data-sub-pos-delta]').forEach(el => {
      el.addEventListener('click', () => {
        setSubtitlePositionPct(subPosPct + Number(el.dataset.subPosDelta), true);
      });
    });
    ctrlWrap.querySelector('[data-sub-pos-reset]')?.addEventListener('click', () => {
      setSubtitlePositionPct(SUB_POS_DEFAULT, true);
    });
    const posSlider = ctrlWrap.querySelector('#tvSubPosSlider');
    if (posSlider) {
      posSlider.addEventListener('input', (e) => {
        e.stopPropagation();
        setSubtitlePositionPct(Number(posSlider.value), true);
      });
      posSlider.addEventListener('pointerdown', (e) => e.stopPropagation());
    }
    menu.appendChild(ctrlWrap);
  }

  function mountPlayerSubtitles(subs, defaultSubPref = '') {
    const video = $('mainVideo');
    if (!video) return;
    clearPlayerSubtitles();
    subOffsetSec = 0;

    const valid = (Array.isArray(subs) ? subs : []).filter(s => s && s.url);
    if (valid.length === 0) return;

    currentSubList = valid;
    valid.forEach((s, idx) => {
      const tr = document.createElement('track');
      tr.setAttribute('data-oulo-sub', '1');
      tr.kind = 'subtitles';
      tr.label = s.label || `Subtitles ${idx + 1}`;
      tr.srclang = (s.lang || 'en').split('-')[0];
      tr.src = s.url;
      tr.addEventListener('load', () => {
        if (idx === activeSubIndex) {
          if (subOffsetSec !== 0) {
            applySubtitleTimingOffset(tr.track, subOffsetSec);
          }
          renderActiveSubtitleCues(true);
        }
      });
      video.appendChild(tr);
    });

    // Auto-select matching language subtitles when user chose Original + Subtitles (ru / tr / de / en)
    let autoIdx = -1;
    if (defaultSubPref === 'ru' || defaultSubPref === 'tr' || defaultSubPref === 'de' || defaultSubPref === 'en') {
      autoIdx = valid.findIndex(s => s.lang === defaultSubPref && !s.forced);
      if (autoIdx === -1 && defaultSubPref === 'ru') {
        autoIdx = valid.findIndex(s => /рус|russian/i.test(s.label || '') && !/forced|форсир/i.test(s.label || ''));
      }
      if (autoIdx === -1 && defaultSubPref === 'tr') {
        autoIdx = valid.findIndex(s => /t[uü]rk[cç]e/i.test(s.label || '') && !/zorunlu|forced/i.test(s.label || ''));
      }
      if (autoIdx === -1 && defaultSubPref === 'de') {
        autoIdx = valid.findIndex(s => /deutsch|german/i.test(s.label || '') && !/forced|erzwungen/i.test(s.label || ''));
      }
      if (autoIdx === -1 && defaultSubPref === 'en') {
        autoIdx = valid.findIndex(s => /eng|англ|ingilizce|englisch/i.test(s.label || ''));
      }
      if (autoIdx === -1) autoIdx = 0;
    }

    renderSubtitleMenu();
    // Apply track mode immediately and once more after browser registers <track> nodes
    selectPlayerSubtitle(autoIdx, false);
    setTimeout(() => {
      if (currentSubList === valid) selectPlayerSubtitle(activeSubIndex, false);
    }, 180);
  }

  async function applyPlayerSubtitles(media) {
    if (!media) {
      clearPlayerSubtitles();
      return;
    }
    const existing = Array.isArray(media.subtitles) ? media.subtitles.filter(s => s && s.url) : [];
    let defaultPref = media.defaultSubtitle || '';
    if (!defaultPref) {
      if (/t[uü]rk[cç]e altyaz/i.test(media.voiceName || '')) defaultPref = 'tr';
      else if (/русские субтитры|russische untertitel/i.test(media.voiceName || '')) defaultPref = 'ru';
      else if (/deutsche untertitel|\+ untertitel/i.test(media.voiceName || '')) defaultPref = 'de';
      else if (/english cc|\+ cc subtitles/i.test(media.voiceName || '')) defaultPref = 'en';
    }

    if (existing.length > 0) {
      mountPlayerSubtitles(existing, defaultPref);
      return;
    }

    clearPlayerSubtitles();
    // Automatically fetch external subtitles by IMDb ID if stream didn't include them
    const imdbId = media.movie?.imdb_id || state.z01?.movie?.imdb_id || '';
    if ((OULO_LANG !== 'ru' || defaultPref) && /^tt\d{6,}$/i.test(imdbId)) {
      const streamKeyAtStart = state.loadedStreamKey;
      try {
        const q = new URLSearchParams({
          imdb: imdbId,
          season: String(media.season || 0),
          episode: String(media.episode || 0),
          lang: OULO_LANG
        });
        const data = await api(`/api/subtitles/search?${q.toString()}`);
        if (state.loadedStreamKey !== streamKeyAtStart) return;
        if (Array.isArray(data?.subtitles) && data.subtitles.length > 0) {
          media.subtitles = data.subtitles;
          mountPlayerSubtitles(data.subtitles, defaultPref);
        }
      } catch {}
    }
  }

  $('tvSubtitlesBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('tvSpeedMenu')?.classList.add('hidden');
    const menu = $('tvSubtitleMenu');
    if (!menu || !currentSubList.length) return;
    const willOpen = menu.classList.contains('hidden');
    menu.classList.toggle('hidden', !willOpen);
    $('playerWrapper')?.classList.toggle('sub-menu-open', willOpen);
    wakeTvOsd(false);
  });

  // ================= PLAYBACK SPEED CONTROL (0.5x .. 2x, HTML5 + YouTube + Room Sync) =================
  const PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  let currentPlaybackRate = 1;

  function formatSpeedLabel(rate) {
    const num = Number(rate) || 1;
    const rounded = Math.round(num * 100) / 100;
    return `${rounded}×`;
  }

  function updateTvSpeedUi(rate) {
    const safe = Math.max(0.25, Math.min(3, Math.round((Number(rate) || 1) * 100) / 100));
    currentPlaybackRate = safe;
    const lbl = $('tvSpeedLbl');
    const btn = $('tvSpeedBtn');
    if (lbl) lbl.textContent = formatSpeedLabel(safe);
    if (btn) btn.classList.toggle('active', Math.abs(safe - 1) > 0.01);
    const menu = $('tvSpeedMenu');
    if (menu) {
      menu.querySelectorAll('.tv-sub-opt[data-speed]').forEach((opt) => {
        const val = Number(opt.dataset.speed);
        opt.classList.toggle('active', Math.abs(val - safe) < 0.01);
      });
    }
  }

  function renderTvSpeedMenu() {
    const menu = $('tvSpeedMenu');
    if (!menu) return;
    const tr = typeof window.__ouloTr === 'function' ? window.__ouloTr : (s) => s;
    menu.innerHTML = PLAYBACK_SPEEDS.map((spd) => {
      const isAct = Math.abs(spd - currentPlaybackRate) < 0.01;
      const normalTag = spd === 1 ? `<span class="speed-tag">${esc(tr('Обычная'))}</span>` : '';
      return `<button type="button" class="tv-sub-opt tv-focusable${isAct ? ' active' : ''}" data-speed="${spd}" role="menuitemradio" aria-checked="${isAct}"><span>${formatSpeedLabel(spd)}${normalTag}</span><span class="sub-check">✓</span></button>`;
    }).join('');
    menu.querySelectorAll('.tv-sub-opt[data-speed]').forEach((opt) => {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const val = Number(opt.dataset.speed) || 1;
        setPlayerPlaybackRate(val);
        menu.classList.add('hidden');
      });
    });
  }

  function setPlayerPlaybackRate(rate, opts = {}) {
    const { silentHud = false, fromRemote = false } = opts;
    const safe = Math.max(0.25, Math.min(3, Math.round((Number(rate) || 1) * 100) / 100));

    if (!fromRemote && state.room && state.room.hostOnlyControl && state.user && state.room.hostId !== state.user.id) {
      showToast('Только создатель комнаты может управлять плеером');
      return;
    }

    const isYt = Boolean(state.room?.media?.streamType === 'youtube' || state.room?.media?.youtubeId);
    updateTvSpeedUi(safe);

    if (isYt && state.ytReady && state.ytPlayer && typeof state.ytPlayer.setPlaybackRate === 'function') {
      try { state.ytPlayer.setPlaybackRate(safe); } catch {}
      if (!fromRemote) emitPlayerSync('rate', { rate: safe });
    } else if (mainVideo) {
      try {
        if ('preservesPitch' in mainVideo) mainVideo.preservesPitch = true;
        else if ('webkitPreservesPitch' in mainVideo) mainVideo.webkitPreservesPitch = true;
      } catch {}
      const changed = Math.abs((mainVideo.playbackRate || 1) - safe) > 0.005;
      if (fromRemote) {
        mainVideo.playbackRate = safe;
      } else {
        mainVideo.playbackRate = safe;
        if (!changed) emitPlayerSync('rate', { rate: safe });
      }
    }

    if (!silentHud) {
      showTvCenterFeedback('speed', formatSpeedLabel(safe));
      wakeTvOsd(false);
    }
  }

  function stepPlayerPlaybackRate(delta) {
    let idx = PLAYBACK_SPEEDS.findIndex((s) => Math.abs(s - currentPlaybackRate) < 0.01);
    if (idx < 0) {
      idx = PLAYBACK_SPEEDS.reduce((best, s, i) => (Math.abs(s - currentPlaybackRate) < Math.abs(PLAYBACK_SPEEDS[best] - currentPlaybackRate) ? i : best), 2);
    }
    const nextIdx = Math.max(0, Math.min(PLAYBACK_SPEEDS.length - 1, idx + delta));
    setPlayerPlaybackRate(PLAYBACK_SPEEDS[nextIdx]);
  }

  renderTvSpeedMenu();
  $('tvSpeedBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeSubtitleMenu();
    const menu = $('tvSpeedMenu');
    if (!menu) return;
    if (menu.classList.contains('hidden')) renderTvSpeedMenu();
    menu.classList.toggle('hidden');
    wakeTvOsd(false);
  });

  document.addEventListener('click', (e) => {
    const menu = $('tvSubtitleMenu');
    if (menu && !menu.classList.contains('hidden') && !e.target.closest('.tv-sub-wrap')) {
      closeSubtitleMenu();
    }
    const speedMenu = $('tvSpeedMenu');
    if (speedMenu && !speedMenu.classList.contains('hidden') && !e.target.closest('.tv-speed-wrap')) {
      speedMenu.classList.add('hidden');
    }
  });

  function destroyPlayers() {
    clearPlayerSubtitles();
    if (window.__ouloFxEngine) window.__ouloFxEngine.clearTrack();
    if (typeof resetTimelinePreviewEngine === 'function') resetTimelinePreviewEngine();
    state.loadedStreamKey = '';
    if (state.hls) {
      try { state.hls.destroy(); } catch {}
      state.hls = null;
    }
    if (state.ytPlayer) {
      try { state.ytPlayer.destroy(); } catch {}
      state.ytPlayer = null;
      state.ytReady = false;
    }
    const video = $('mainVideo');
    video.pause();
    video.removeAttribute('src');
    video.load();
    $('youtubeContainer').innerHTML = '';
    $('youtubeContainer').classList.add('hidden');
    video.classList.remove('hidden');
  }

  function loadMediaIntoPlayer(media, playback = { playing: true, currentTime: 0 }) {
    clearTimeout(state.streamStartWatchdog);
    destroyPlayers();
    state.loadedStreamKey = media?.streamUrl || media?.youtubeId || '';
    $('unmuteSyncBtn').classList.add('hidden');
    if (!media || (!media.streamUrl && !media.youtubeId)) {
      setPlayerOverlay(true, false, 'Выберите фильм из каталога или источник ниже');
      return;
    }

    setPlayerOverlay(false, false, '');
    const video = $('mainVideo');
    if (window.__ouloFxEngine) window.__ouloFxEngine.onMediaChanged(media);
    video.controls = false;
    video.removeAttribute('controls');
    video.volume = audioBoostGain ? 1.0 : Math.min(1, currentVolumeMultiplier);
    video.muted = currentVolumeMultiplier === 0;
    state.justLoadedMediaUntil = Date.now() + 2600;

    if (media.qualities && Object.keys(media.qualities).length > 0 && (!state.z01.qualities || Object.keys(state.z01.qualities).length === 0 || media.type !== 'z01')) {
      if (media.type !== 'z01') {
        state.z01.sources = [];
        state.z01.seasons = [];
        state.z01.voices = [];
        state.z01.videos = [];
      }
      state.z01.qualities = media.qualities;
      state.z01.activeQuality = media.quality || Object.keys(media.qualities)[0] || '';
      if (Object.keys(media.qualities).length > 1 && $('z01Panel')) {
        $('z01Panel').classList.remove('hidden');
      }
      renderZ01Panel();
    }

    const epTag = media.season && media.episode ? ` · Сезон ${media.season}, Серия ${media.episode}` : '';
    const balTag = media.balancerName ? ` [${media.balancerName}]` : '';
    const voiceTag = media.voiceName ? ` · ${media.voiceName}` : '';
    $('roomSubText').textContent = `${media.title || 'Видео'}${epTag}${voiceTag}${balTag}`;
    applyPlayerSubtitles(media);

    // Case 1: YouTube (with real IFrame Player API sync & strict 11-char ID validation)
    if (media.streamType === 'youtube' || media.youtubeId) {
      video.classList.add('hidden');
      const ytBox = $('youtubeContainer');
      ytBox.classList.remove('hidden');
      const rawYtId = media.youtubeId || extractYouTubeId(media.streamUrl) || '';
      const ytId = /^[A-Za-z0-9_-]{11}$/.test(rawYtId) ? rawYtId : '';
      if (!ytId) {
        setPlayerOverlay(true, false, 'Некорректная ссылка YouTube');
        return;
      }
      const startSec = Math.max(0, Math.floor(playback.currentTime || 0));
      const hostEl = document.createElement('div');
      hostEl.id = 'ytPlayerMount';
      ytBox.innerHTML = '';
      ytBox.appendChild(hostEl);
      ensureYouTubeApi().then((YT) => {
        if (!YT || !document.getElementById('ytPlayerMount')) return;
        state.ytPlayer = new YT.Player('ytPlayerMount', {
          videoId: ytId,
          playerVars: {
            autoplay: playback.playing ? 1 : 0,
            start: startSec,
            rel: 0,
            playsinline: 1,
            origin: window.location.origin
          },
          events: {
            onReady: (ev) => {
              state.ytReady = true;
              if (startSec > 0) try { ev.target.seekTo(startSec, true); } catch {}
              if (playback.playing) try { ev.target.playVideo(); } catch {}
              if (state.room && socket.connected) socket.emit('player:request_sync');
            },
            onStateChange: (ev) => {
              if (!state.room || state.suppressSyncEmit) return;
              const cur = typeof ev.target.getCurrentTime === 'function' ? ev.target.getCurrentTime() : 0;
              if (ev.data === YT.PlayerState.PLAYING) {
                emitPlayerSync('play', { playing: true, currentTime: cur });
              } else if (ev.data === YT.PlayerState.PAUSED) {
                emitPlayerSync('pause', { playing: false, currentTime: cur });
              }
              saveWatchState(true);
            }
          }
        });
      }).catch(() => {
        ytBox.innerHTML = `<iframe src="https://www.youtube.com/embed/${esc(ytId)}?autoplay=${playback.playing ? 1 : 0}&start=${startSec}&enablejsapi=1&rel=0" allow="autoplay; fullscreen" allowfullscreen></iframe>`;
      });
      return;
    }

    // Case 2: Local Rust P2P Torrent or HLS (.m3u8 / .m3u) or MP4 stream
    if (media && media.type === 'torrent' && media.magnet) {
      const localBase = getLocalTorrentBaseUrl();
      const alreadyOpenedHere = localOpenedTorrents.has(media.magnet);
      if (!alreadyOpenedHere || !String(media.streamUrl || '').startsWith(localBase)) {
        setPlayerOverlay(true, true, 'Подключаемся к P2P-торренту локально...');
        openLocalTorrentMagnet(
          media.magnet,
          media.title || '',
          typeof media.torrentFileIdx === 'number' ? media.torrentFileIdx : 0,
          true
        ).then((res) => {
          if (res && res.file && res.file.streamUrl) {
            activeLocalTorrentId = res.data?.id ?? media.torrentId ?? null;
            const resolvedType = (res.file.streamType === 'hls' || /\.m3u8(\?|$)/i.test(res.file.streamUrl)) ? 'hls' : 'mp4';
            const resolved = {
              ...media,
              torrentId: res.data?.id ?? media.torrentId,
              torrentFileIdx: res.file.idx,
              streamUrl: res.file.streamUrl,
              rawUrl: res.file.streamUrl,
              recommendedUrl: res.file.streamUrl,
              streamType: resolvedType,
              needsProxy: false
            };
            if (state.room) state.room.media = resolved;
            loadMediaIntoPlayer(resolved, playback);
          } else {
            setPlayerOverlay(true, false, 'Для просмотра P2P-торрентов комнаты откройте oulo-desktop.exe');
          }
        });
        return;
      }
    }
    const streamUrl = pickStreamUrl(media);
    const isHls = media.streamType === 'hls' || /\.m3u8?(\?|$)/i.test(streamUrl);
    const isSameOriginStream = streamUrl.startsWith('/') || streamUrl.startsWith(window.location.origin) || streamUrl.startsWith(getLocalTorrentBaseUrl());

    // Only set crossorigin="anonymous" on same-origin/proxied streams when Web Audio / FX features are active so direct non-CORS streams & Smart TV hardware decoders never lose picture/audio!
    const fxNeedsCors = !state.tvMode && (
      currentVolumeMultiplier > 1.01
      || currentAudioMode !== 'standard'
      || bassAmbientEnabled
      || localStorage.getItem('oulo_fx_haptic') !== '0'
      || localStorage.getItem('oulo_smarthome_enabled') === '1'
    );
    if (isSameOriginStream && fxNeedsCors) {
      video.setAttribute('crossorigin', 'anonymous');
    } else if (!audioBoostGain) {
      video.removeAttribute('crossorigin');
    }

    const tryAutoplaySynced = () => {
      if (!playback.playing) return;
      video.play().then(() => {
        $('unmuteSyncBtn').classList.toggle('hidden', !video.muted);
      }).catch(() => {
        video.muted = true;
        $('unmuteSyncBtn').classList.remove('hidden');
        video.play().catch(() => {
          showToast('Нажмите Play на плеере для синхронного запуска');
        });
      });
    };

    let userActedSinceLoad = false;
    const markUserSeeked = () => { userActedSinceLoad = true; };
    video.addEventListener('seeking', markUserSeeked, { once: true });

    let streamReady = false;
    let triedStartupFallback = false;
    const loadKeyForWatchdog = state.loadedStreamKey;
    clearTimeout(state.streamStartWatchdog);
    const clearStreamWatchdog = () => {
      streamReady = true;
      clearTimeout(state.streamStartWatchdog);
      if (state.torrentStatsTimer) {
        clearInterval(state.torrentStatsTimer);
        state.torrentStatsTimer = 0;
      }
    };

    if (state.torrentStatsTimer) {
      clearInterval(state.torrentStatsTimer);
      state.torrentStatsTimer = 0;
    }
    const isTorrentMedia = Boolean(media && media.type === 'torrent');
    if (isTorrentMedia) {
      const tid = typeof media.torrentId === 'number' ? media.torrentId : activeLocalTorrentId;
      setPlayerOverlay(true, true, 'Подключаемся к пирам торрента...');
      if (typeof tid === 'number') {
        const localBase = getLocalTorrentBaseUrl();
        state.torrentStatsTimer = setInterval(async () => {
          if (streamReady || state.loadedStreamKey !== loadKeyForWatchdog) {
            clearInterval(state.torrentStatsTimer);
            state.torrentStatsTimer = 0;
            return;
          }
          try {
            const r = await fetch(`${localBase}/api/stats/${tid}`, { cache: 'no-store' });
            if (!r.ok) return;
            const st = await r.json();
            if (!st || !st.ok || streamReady) return;
            const mb = (Number(st.progressBytes || 0) / (1024 * 1024)).toFixed(1);
            const spd = Number(st.downloadMbps || 0).toFixed(1);
            const peers = Number(st.peers || 0);
            setPlayerOverlay(true, true, `Буферизация P2P · пиры: ${peers} · ${spd} МБ/с · ${mb} МБ`);
          } catch {}
        }, 900);
      }
    }

    const onLoaded = () => {
      clearStreamWatchdog();
      setPlayerOverlay(false, false, '');
      state.suppressSyncEmit = true;
      state.justLoadedMediaUntil = Date.now() + 2200;
      if (playback.currentTime && Math.abs(video.currentTime - playback.currentTime) > 1.0) {
        try { video.currentTime = playback.currentTime; } catch {}
      }
      tryAutoplaySynced();
      saveWatchState(true);
      setTimeout(() => {
        state.suppressSyncEmit = false;
        if (!userActedSinceLoad && state.room && socket.connected) {
          socket.emit('player:request_sync');
        }
      }, 650);
    };

    const attachNativeStream = () => {
      const appendForceProxySeg = (u) => {
        if (!u || !u.includes('/api/stream-proxy') || /[?&]seg=proxy\b/i.test(u)) return u || '';
        return `${u}${u.includes('?') ? '&' : '?'}seg=proxy`;
      };
      const preferWorker = !isHls && Boolean(media.workerUrl) && state.proxyMode !== 'off';
      const initialUrl = preferWorker ? media.workerUrl : streamUrl;
      const fallbackLocalProxyUrl = media.proxyUrl ? appendForceProxySeg(media.proxyUrl) : '';
      let usedNativeFallback = false;

      const triggerNativeFallback = (timeoutMsg) => {
        if (!usedNativeFallback && fallbackLocalProxyUrl && video.src !== new URL(fallbackLocalProxyUrl, window.location.origin).href) {
          usedNativeFallback = true;
          const resumeAt = Number.isFinite(video.currentTime) && video.currentTime > 1 ? video.currentTime : 0;
          media.workerUrl = '';
          media.proxyUrl = fallbackLocalProxyUrl;
          media.recommendedUrl = fallbackLocalProxyUrl;
          media.streamUrl = fallbackLocalProxyUrl;
          video.addEventListener('error', () => {
            clearTimeout(state.streamStartWatchdog);
            if (!tryFallbackToNextBalancer()) {
              setPlayerOverlay(true, false, 'Не удалось воспроизвести поток. Попробуйте другой источник.');
            }
          }, { once: true });
          if (resumeAt > 0) {
            video.addEventListener('loadedmetadata', () => {
              try { video.currentTime = resumeAt; } catch {}
            }, { once: true });
          }
          video.src = fallbackLocalProxyUrl;
          video.load();
          return;
        }
        if (!tryFallbackToNextBalancer()) {
          setPlayerOverlay(true, false, timeoutMsg || 'Не удалось воспроизвести поток. Попробуйте другой источник.');
        }
      };

      video.src = initialUrl;
      video.addEventListener('loadedmetadata', onLoaded, { once: true });
      video.addEventListener('canplay', () => {
        clearStreamWatchdog();
        setPlayerOverlay(false, false, '');
      }, { once: true });
      video.addEventListener('error', () => {
        clearStreamWatchdog();
        triggerNativeFallback(isTorrentMedia
          ? 'Браузер не поддерживает кодек этого MKV-торрента — выберите раздачу с MP4 / H.264'
          : 'Не удалось воспроизвести поток. Попробуйте другой источник.');
      }, { once: true });
      const watchdogMs = isTorrentMedia ? 60000 : 12000;
      state.streamStartWatchdog = setTimeout(() => {
        if (streamReady || state.loadedStreamKey !== loadKeyForWatchdog || video.readyState >= 1) return;
        clearStreamWatchdog();
        if (!triedStartupFallback) {
          triedStartupFallback = true;
          triggerNativeFallback(isTorrentMedia
            ? 'Торрент слишком долго ищет пиров — попробуйте раздачу с большим числом сидов.'
            : 'Источник слишком долго не отвечает. Выберите другой источник.');
        } else if (!tryFallbackToNextBalancer()) {
          setPlayerOverlay(true, false, 'Источник слишком долго не отвечает. Выберите другой источник.');
        }
      }, watchdogMs);
    };

    // Only use native HLS on Apple Safari / iOS where MSE isn't preferred; always use Hls.js on Chrome/Edge/WebView2/Firefox!
    const hasMse = typeof window !== 'undefined' && Boolean(window.MediaSource || window.ManagedMediaSource);
    const isAppleSafari = /Safari/i.test(navigator.userAgent || '') && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(navigator.userAgent || '');
    const supportsNativeHls = Boolean(video.canPlayType && (video.canPlayType('application/vnd.apple.mpegurl') || video.canPlayType('application/x-mpegURL')));
    const canNativeHls = supportsNativeHls && (!hasMse || isAppleSafari);

    if (isHls && !canNativeHls) {
      const loadKeyAtStart = state.loadedStreamKey;
      Promise.all([ensureHlsLoaded(), state.tvMode ? Promise.resolve(null) : ensureP2pMeshLoaded()]).then(([Hls, mesh]) => {
        if (state.loadedStreamKey !== loadKeyAtStart) return;
        if (!Hls || !Hls.isSupported()) {
          attachNativeStream();
          return;
        }
        if (!isTorrentMedia && mesh) {
          mesh.setMediaIdentity(media);
          if (state.room && state.room.code) mesh.joinRoom(state.room.code);
        }
        // Smart TVs (LG WebOS / TCL / Tizen / MSX) have strict 4MB audio MSE / 60MB GPU / 64MB external heap limits -> disable worker, cap resolution & buffers!
        const hlsCfg = {
          enableWorker: !state.tvMode,
          enableWebVTT: false,
          lowLatencyMode: false,
          capLevelToPlayerSize: !!state.tvMode,
          maxBufferLength: state.tvMode ? 8 : (isTorrentMedia ? 20 : 35),
          maxMaxBufferLength: state.tvMode ? 14 : (isTorrentMedia ? 60 : 90),
          maxBufferSize: (state.tvMode ? 12 : 45) * 1000 * 1000,
          backBufferLength: state.tvMode ? 4 : 15,
          maxBufferHole: 0.6,
          highBufferWatchdogPeriod: 2,
          nudgeOffset: 0.1,
          nudgeMaxRetry: 4,
          manifestLoadingTimeOut: isTorrentMedia ? 35000 : 8000,
          manifestLoadingMaxRetry: isTorrentMedia ? 3 : 1,
          levelLoadingTimeOut: isTorrentMedia ? 35000 : 9000,
          fragLoadingTimeOut: isTorrentMedia ? 55000 : 18000,
          fragLoadingMaxRetry: isTorrentMedia ? 4 : 3,
          levelLoadingMaxRetry: 2
        };
        if (!isTorrentMedia && mesh && typeof mesh.createHlsFragmentLoader === 'function' && Hls.DefaultConfig?.loader) {
          hlsCfg.fLoader = mesh.createHlsFragmentLoader(Hls.DefaultConfig.loader);
        }
        const hls = new Hls(hlsCfg);
        state.hls = hls;
        let fatalRecoveries = 0;
        let triedProxyFallback = false;
        let triedFullProxyFallback = false;
        const appendForceProxySeg = (u) => {
          if (!u || !u.includes('/api/stream-proxy') || /[?&]seg=proxy\b/i.test(u)) return '';
          return `${u}${u.includes('?') ? '&' : '?'}seg=proxy`;
        };
        hls.loadSource(streamUrl);
        hls.attachMedia(video);
        // Smart TV black-screen guard: 2-pass check (5.5s & 10.5s) — if TV MSE decodes audio-only (videoWidth === 0), hand off to native TV hardware HLS or next balancer!
        if (state.tvMode) {
          const checkTvVideoPicture = () => {
            if (state.loadedStreamKey !== loadKeyAtStart || state.hls !== hls) return;
            if (!video.paused && video.videoWidth === 0 && (video.readyState >= 2 || video.currentTime > 1.2)) {
              try { hls.destroy(); } catch {}
              state.hls = null;
              if (supportsNativeHls) attachNativeStream();
              else tryFallbackToNextBalancer();
            }
          };
          setTimeout(checkTvVideoPicture, 5500);
          setTimeout(checkTvVideoPicture, 10500);
        }
        state.streamStartWatchdog = setTimeout(() => {
          if (streamReady || state.loadedStreamKey !== loadKeyAtStart || state.hls !== hls) return;
          if (!triedProxyFallback && media.proxyUrl && streamUrl !== media.proxyUrl) {
            triedProxyFallback = true;
            media.recommendedUrl = media.proxyUrl;
            media.streamUrl = media.proxyUrl;
            hls.loadSource(media.proxyUrl);
            return;
          }
          hls.destroy();
          state.hls = null;
          if (!tryFallbackToNextBalancer()) {
            setPlayerOverlay(true, false, isTorrentMedia
              ? 'Торрент слишком долго буферизуется — попробуйте раздачу с большим числом сидов.'
              : 'Источник не отвечает. Выберите другой источник.');
          }
        }, isTorrentMedia ? 60000 : 11000);
        if (isTorrentMedia) {
          video.addEventListener('canplay', () => {
            clearStreamWatchdog();
            setPlayerOverlay(false, false, '');
          }, { once: true });
        }
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (!isTorrentMedia) clearStreamWatchdog();
          fatalRecoveries = 0;
          const existingQKeys = Object.keys(state.z01.qualities || {});
          const hasUrlMap = existingQKeys.length > 1 && state.z01.qualities[existingQKeys[0]]?.raw;
          if (!hasUrlMap && Array.isArray(hls.levels) && hls.levels.length > 1) {
            const levelMap = {};
            hls.levels.forEach((lvl, idx) => {
              const resStr = (lvl.attrs && lvl.attrs.RESOLUTION) ? String(lvl.attrs.RESOLUTION) : '';
              const parts = resStr.split('x');
              const w = lvl.width || parseInt(parts[0], 10) || 0;
              const h = lvl.height || parseInt(parts[1], 10) || 0;
              let label = `Уровень ${idx + 1}`;
              if (w >= 3200 || h >= 1900) label = '2160p';
              else if (w >= 2300 || h >= 1300) label = '1440p';
              else if (w >= 1750 || h >= 980) label = '1080p';
              else if (w >= 1150 || h >= 660) label = '720p';
              else if (w >= 780 || h >= 440) label = '480p';
              else if (w >= 540 || h >= 300) label = '360p';
              else if (h > 0) label = `${h}p`;
              // Keep the first (primary audio0) level for each resolution; do not overwrite with failover duplicates
              if (!levelMap[label]) {
                levelMap[label] = { hlsLevel: idx };
              }
            });
            const sortedLabels = sortQualityKeys(Object.keys(levelMap));
            const orderedMap = {};
            sortedLabels.forEach(k => { orderedMap[k] = levelMap[k]; });
            orderedMap['Авто'] = { hlsLevel: -1 };
            state.z01.qualities = orderedMap;

            const prefQ = localStorage.getItem('oulo_preferred_quality') || '';
            const matchKey = (prefQ && Object.keys(orderedMap).find(k => k.toLowerCase() === prefQ.toLowerCase())) || sortedLabels[0] || 'Авто';
            state.z01.activeQuality = matchKey;
            if (orderedMap[matchKey] && typeof orderedMap[matchKey].hlsLevel === 'number') {
              hls.currentLevel = orderedMap[matchKey].hlsLevel;
            }
            renderZ01Panel();
          }
          onLoaded();
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (!data.fatal) return;
          // If an unproxied manifest immediately fails/blocks CORS, switch to proxy on the first attempt
          if (!triedProxyFallback && media.proxyUrl && streamUrl !== media.proxyUrl &&
              (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT)) {
            triedProxyFallback = true;
            fatalRecoveries = 0;
            media.recommendedUrl = media.proxyUrl;
            media.streamUrl = media.proxyUrl;
            hls.loadSource(media.proxyUrl);
            return;
          }
          // If a direct-segment proxied playlist fails on a fragment (ISP block or CDN CORS change), force full segment proxying
          if (!triedFullProxyFallback &&
              (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR || data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT)) {
            const fullProxyUrl = appendForceProxySeg(media.proxyUrl || media.streamUrl || streamUrl);
            if (fullProxyUrl) {
              triedFullProxyFallback = true;
              fatalRecoveries = 0;
              const resumeAt = Number.isFinite(video.currentTime) && video.currentTime > 1 ? video.currentTime : 0;
              media.proxyUrl = fullProxyUrl;
              media.recommendedUrl = fullProxyUrl;
              media.streamUrl = fullProxyUrl;
              hls.loadSource(fullProxyUrl);
              if (resumeAt > 0) {
                hls.once(Hls.Events.MANIFEST_PARSED, () => {
                  try { video.currentTime = resumeAt; } catch {}
                });
              }
              return;
            }
          }
          fatalRecoveries++;
          if (fatalRecoveries <= 2 && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
            return;
          }
          if (fatalRecoveries <= 2 && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
            return;
          }
          if (!triedProxyFallback && media.proxyUrl && streamUrl !== media.proxyUrl) {
            triedProxyFallback = true;
            fatalRecoveries = 0;
            media.recommendedUrl = media.proxyUrl;
            media.streamUrl = media.proxyUrl;
            hls.loadSource(media.proxyUrl);
            return;
          }
          clearTimeout(state.streamStartWatchdog);
          hls.destroy();
          state.hls = null;
          // On Smart TVs (LG WebOS / TCL / Tizen), if MSE fails with MEDIA_ERROR, try TV's native hardware HLS decoder before giving up!
          if (state.tvMode && supportsNativeHls && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            attachNativeStream();
            return;
          }
          if (!tryFallbackToNextBalancer()) {
            setPlayerOverlay(true, false, 'Не удалось воспроизвести поток. Попробуйте другой источник или включите прокси.');
          }
        });
      }).catch(() => {
        if (state.loadedStreamKey === loadKeyAtStart) attachNativeStream();
      });
    } else {
      attachNativeStream();
    }
  }

  function tryFallbackToNextBalancer() {
    if (!state.z01 || !Array.isArray(state.z01.sources) || !state.z01.sources.length) return false;
    const curSrc = state.z01.sources.find(s => s.key === state.z01.activeSourceKey);
    if (curSrc) curSrc._tried = true;
    const nextCandidate = state.z01.sources.find(s => s.show && s.key !== state.z01.activeSourceKey && !s._tried);
    if (nextCandidate) {
      selectZ01Balancer(nextCandidate.key, true);
      return true;
    }
    // Every available balancer for this language failed -> move movie to "Скоро" and lock
    if (state.z01.movie && state.z01.movie.id) {
      reportMovieUnavailableOnAllBalancers(state.z01.movie);
    }
    return false;
  }

  $('unmuteSyncBtn').addEventListener('click', () => {
    const video = $('mainVideo');
    video.muted = false;
    $('unmuteSyncBtn').classList.add('hidden');
    video.play().catch(() => {});
    socket.emit('player:request_sync');
  });

  // Bind HTML5 Video Events for Real-Time Room Synchronization
  const mainVideo = $('mainVideo');

  function emitPlayerSync(action, extra = {}) {
    if (!state.room || state.suppressSyncEmit) return;
    if (!state.room.media || state.room.isLocalOnly || state.room.media.type === 'local') return;

    const isYt = state.room.media.streamType === 'youtube' || !!state.room.media.youtubeId;
    const curPos = typeof extra.currentTime === 'number'
      ? extra.currentTime
      : (isYt && state.ytPlayer && typeof state.ytPlayer.getCurrentTime === 'function'
          ? (state.ytPlayer.getCurrentTime() || 0)
          : (mainVideo.currentTime || 0));

    // Guard: if this device just loaded the stream at 0:00 while the room is already ahead, request sync instead of resetting room!
    if (!isYt && Date.now() < state.justLoadedMediaUntil && curPos < 2 && action !== 'seek' && action !== 'remote') {
      socket.emit('player:request_sync');
      return;
    }

    const now = Date.now();
    if (action === 'timeupdate' && now - state.lastSyncAt < 3000) return;
    state.lastSyncAt = now;

    const payload = {
      action,
      playing: typeof extra.playing === 'boolean' ? extra.playing : !mainVideo.paused,
      currentTime: curPos,
      rate: isYt ? currentPlaybackRate : (mainVideo.playbackRate || 1),
      clientId: state.clientId,
      ...extra
    };

    if (socket.connected) {
      socket.emit('player:sync', payload);
    } else {
      api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
        method: 'POST',
        body: JSON.stringify(payload)
      }).then(res => {
        if (res?.room?.playback?.lastActionId) {
          state.lastAppliedActionId = res.room.playback.lastActionId;
        }
      }).catch(() => {});
    }

    saveWatchState(action !== 'timeupdate');
    flushProgressToServer(false);
  }

  mainVideo.addEventListener('play', () => {
    updateTvOsdUi();
    emitPlayerSync('play');
  });
  mainVideo.addEventListener('pause', () => {
    updateTvOsdUi();
    saveWatchState(true);
    flushProgressToServer(false);
    if (mainVideo.seeking) return;
    emitPlayerSync('pause');
  });
  mainVideo.addEventListener('seeked', () => {
    updateTvOsdUi();
    saveWatchState(true);
    flushProgressToServer(false);
    emitPlayerSync('seek');
  });
  mainVideo.addEventListener('timeupdate', () => {
    updateTvOsdUi();
    saveWatchState(false);
  });
  mainVideo.addEventListener('loadedmetadata', () => {
    if (Math.abs(currentPlaybackRate - 1) > 0.01 && Math.abs((mainVideo.playbackRate || 1) - currentPlaybackRate) > 0.01) {
      state.suppressSyncEmit = true;
      mainVideo.playbackRate = currentPlaybackRate;
      setTimeout(() => { state.suppressSyncEmit = false; }, 120);
    }
    updateTvSpeedUi(mainVideo.playbackRate || currentPlaybackRate);
    updateTvOsdUi(true);
    saveWatchState(true);
  });
  mainVideo.addEventListener('ratechange', () => {
    if (!state.suppressSyncEmit) {
      updateTvSpeedUi(mainVideo.playbackRate || 1);
      emitPlayerSync('rate');
    }
  });
  mainVideo.addEventListener('volumechange', () => {
    if (!mainVideo.muted) $('unmuteSyncBtn').classList.add('hidden');
    updateTvOsdUi(true);
  });

  // Periodic 2.5s Heartbeat for tight multi-device sync + fallback HTTP room poll ONLY when Socket.IO is disconnected
  setInterval(async () => {
    if (!state.room || document.hidden) return;

    if (!socket.connected) {
      try {
        const isHost = state.user && state.room.hostId === state.user.id;
        const recentlyActed = Date.now() - state.lastSyncAt < 3500;
        const body = isHost && state.room.media && state.room.media.streamType !== 'youtube' && !mainVideo.paused && !recentlyActed
          ? { action: 'heartbeat', playing: true, currentTime: mainVideo.currentTime || 0, rate: mainVideo.playbackRate || 1, clientId: state.clientId }
          : { clientId: state.clientId };
        const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
          method: 'POST',
          body: JSON.stringify(body)
        });
        if (res.room) {
          const prevMediaUrl = state.room.media?.streamUrl || state.room.media?.youtubeId || '';
          const nextMediaUrl = res.room.media?.streamUrl || res.room.media?.youtubeId || '';
          state.room = res.room;
          renderRoomHeader(res.room);
          renderRoomParticipants(res.room.participants || []);
          syncRoomMessagesFromPoll(res.room.messages || []);
          if (nextMediaUrl && nextMediaUrl !== prevMediaUrl) {
            loadMediaIntoPlayer(res.room.media, res.room.playback);
          } else if (res.room.playback) {
            const pb = res.room.playback;
            const hasNewExplicitCmd = pb.lastActionId && pb.lastActionId !== state.lastAppliedActionId && pb.actorClientId !== state.clientId;
            if (hasNewExplicitCmd) {
              state.lastAppliedActionId = pb.lastActionId;
              applyRemoteSync({ ...pb, action: pb.lastAction || 'sync' }, false);
            } else if (!isHost) {
              applyRemoteSync(pb, true);
            }
          }
        }
      } catch (err) {
        if (err && err.message && (err.message.includes('найдена') || err.message.includes('закрыта') || err.message.includes('404'))) {
          showToast('Комната была закрыта');
          leaveRoom();
          switchView('explore');
        }
      }
      return;
    }

    if (!state.room.media) return;
    if (state.room.media.streamType === 'youtube' || state.room.media.youtubeId) {
      if (state.ytReady && state.ytPlayer && typeof state.ytPlayer.getPlayerState === 'function') {
        try {
          if (state.ytPlayer.getPlayerState() === 1 && !state.suppressSyncEmit) {
            socket.emit('player:heartbeat', {
              playing: true,
              currentTime: state.ytPlayer.getCurrentTime() || 0,
              rate: 1,
              watchDelta: 2.5,
              clientId: state.clientId
            });
            saveWatchState(false);
          }
        } catch {}
      }
      return;
    }
    if (mainVideo.paused || state.suppressSyncEmit) return;
    if (Date.now() < state.justLoadedMediaUntil && (mainVideo.currentTime || 0) < 2) return;
    socket.emit('player:heartbeat', {
      playing: !mainVideo.paused,
      currentTime: mainVideo.currentTime || 0,
      rate: mainVideo.playbackRate || 1,
      watchDelta: 2.5,
      clientId: state.clientId
    });
  }, 2500);

  // Fallback HTTP DM poll ONLY when Socket.IO is disconnected and page is visible
  async function pollActiveDmChat(force = false) {
    if (!state.user || dmPollInFlight) return;
    if (!force && (socket.connected || document.hidden)) return;
    const targetFriendId = state.currentView === 'friends' ? activeDmFriendId : (state.currentView === 'room' ? roomActiveDmFriendId : null);
    if (!targetFriendId) return;
    dmPollInFlight = true;
    try {
      const data = await api(`/api/dms/${encodeURIComponent(targetFriendId)}`);
      if (data.friend) {
        const idx = state.friends.findIndex(x => x.id === data.friend.id);
        if (idx >= 0) state.friends[idx] = { ...state.friends[idx], ...data.friend };
        if (activeDmFriendId === data.friend.id) updateDmHeader(data.friend);
      }
      syncDmMessagesFromPoll(targetFriendId, data.messages || []);
    } catch {} finally {
      dmPollInFlight = false;
    }
  }
  setInterval(() => pollActiveDmChat(false), 10000);

  async function triggerPlayerResync() {
    if (socket.connected) {
      socket.emit('player:request_sync');
    } else if (state.room) {
      try {
        const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}`);
        if (res.room?.playback) applyRemoteSync({ ...res.room.playback, action: 'resync' }, false);
      } catch {}
    }
  }

  document.querySelectorAll('.btn-resync-player, #resyncPlayerBtn').forEach(btn => {
    btn.addEventListener('click', triggerPlayerResync);
  });

  function applyRemoteSync(data, isHeartbeat = false) {
    if (!state.room || !state.room.media) return;
    // Respect user's Auto-Sync setting for passive drift heartbeats (explicit resync always works)
    if (isHeartbeat && state.autoSync === false) return;

    if (data.lastActionId) {
      state.lastAppliedActionId = data.lastActionId;
    }

    const targetTime = Number(data.currentTime) || 0;

    // YouTube IFrame Player Sync
    if (state.room.media.streamType === 'youtube' || state.room.media.youtubeId) {
      if (!state.ytReady || !state.ytPlayer) return;
      try {
        const ytCur = typeof state.ytPlayer.getCurrentTime === 'function' ? state.ytPlayer.getCurrentTime() : 0;
        const ytState = typeof state.ytPlayer.getPlayerState === 'function' ? state.ytPlayer.getPlayerState() : -1;
        state.suppressSyncEmit = true;
        if (Math.abs(targetTime - ytCur) > (isHeartbeat ? 2.5 : 1.5)) {
          state.ytPlayer.seekTo(targetTime, true);
        }
        if (typeof data.rate === 'number' && data.rate > 0 && typeof state.ytPlayer.setPlaybackRate === 'function') {
          state.ytPlayer.setPlaybackRate(data.rate);
          updateTvSpeedUi(data.rate);
        }
        if (data.playing && ytState !== 1) state.ytPlayer.playVideo();
        else if (!data.playing && ytState === 1 && !isHeartbeat) state.ytPlayer.pauseVideo();
      } catch {}
      setTimeout(() => { state.suppressSyncEmit = false; }, 450);
      return;
    }

    if (!mainVideo.src && !state.hls) return;

    const curTime = mainVideo.currentTime || 0;
    const timeDiff = targetTime - curTime;
    const absDiff = Math.abs(timeDiff);

    state.suppressSyncEmit = true;

    if (isHeartbeat) {
      if (absDiff < 0.8) {
        if (mainVideo.playbackRate !== (data.rate || 1.0)) {
          mainVideo.playbackRate = data.rate || 1.0;
        }
      } else if (absDiff <= 3.5) {
        const baseRate = data.rate || 1.0;
        const adjustedRate = timeDiff > 0 ? baseRate * 1.04 : baseRate * 0.96;
        if (Math.abs(mainVideo.playbackRate - adjustedRate) > 0.01) {
          mainVideo.playbackRate = adjustedRate;
        }
      } else {
        mainVideo.playbackRate = data.rate || 1.0;
        try { mainVideo.currentTime = targetTime; } catch {}
      }
    } else if (data.action === 'seek' || data.action === 'resync' || absDiff > 4.0) {
      mainVideo.playbackRate = data.rate || 1.0;
      try { mainVideo.currentTime = targetTime; } catch {}
      if (data.actor) {
        showSyncBadge(`${data.actor.displayName} перемотал(а)`);
      }
    }

    if (data.rate && !isHeartbeat) {
      if (mainVideo.playbackRate !== data.rate) {
        mainVideo.playbackRate = data.rate;
      }
      updateTvSpeedUi(data.rate);
      if (data.action === 'rate' && data.actor) {
        showSyncBadge(`${data.actor.displayName}: ${formatSpeedLabel(data.rate)}`);
        showTvCenterFeedback('speed', formatSpeedLabel(data.rate));
      }
    }

    if (data.playing && mainVideo.paused) {
      mainVideo.play().then(() => {
        $('unmuteSyncBtn').classList.toggle('hidden', !mainVideo.muted);
        updateTvOsdUi(true);
      }).catch(() => {
        mainVideo.muted = true;
        $('unmuteSyncBtn').classList.remove('hidden');
        mainVideo.play().catch(() => {});
        updateTvOsdUi(true);
      });
      if (!isHeartbeat && data.actor) {
        showSyncBadge(`${data.actor.displayName} нажал(а) Play`);
        showTvCenterFeedback('play', 'Воспроизведение');
      }
    } else if (!data.playing && !mainVideo.paused && !isHeartbeat) {
      mainVideo.pause();
      updateTvOsdUi(true);
      if (data.actor) {
        showSyncBadge(`${data.actor.displayName} поставил(а) на паузу`);
        showTvCenterFeedback('pause', 'Пауза');
      }
    }

    updateTvOsdUi(true);
    setTimeout(() => { state.suppressSyncEmit = false; }, 450);
  }

  let syncBadgeTimer = null;
  function showSyncBadge(text) {
    const el = $('syncIndicator');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(syncBadgeTimer);
    syncBadgeTimer = setTimeout(() => el.classList.add('hidden'), 2000);
  }

  // ================= SMART TV PLAYER OSD, REMOTE DECK & D-PAD ENGINE =================
  let tvOsdHideTimer = null;
  let tvFeedbackTimer = null;

  function formatTvTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const mm = mins < 10 ? '0' + mins : String(mins);
    const ss = rem < 10 ? '0' + rem : String(rem);
    return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  let tvFeedbackFadeTimer = null;
  const HUD_ICONS = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7.5 4.8c0-.9 1-1.45 1.78-.98l11.2 6.7c.74.44.74 1.52 0 1.96l-11.2 6.7c-.78.47-1.78-.08-1.78-.98V4.8z"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4.5" width="4.2" height="15" rx="1.4"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.4"/></svg>',
    fwd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 18 21 12 13 6 13 18" fill="currentColor" stroke="none"/><polygon points="4 18 12 12 4 6 4 18" fill="currentColor" stroke="none"/></svg>',
    rew: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 18 3 12 11 6 11 18" fill="currentColor" stroke="none"/><polygon points="20 18 12 12 20 6 20 18" fill="currentColor" stroke="none"/></svg>',
    vol: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
    boost: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M22 12h-2"/></svg>',
    mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 5 15 12 5 19 5 5"/><rect x="17" y="5" width="2.4" height="14" rx="1"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="19 5 9 12 19 19 19 5"/><rect x="4.6" y="5" width="2.4" height="14" rx="1"/></svg>',
    screen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/></svg>',
    cinema: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V16a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-1.3A7 7 0 0 0 12 2z"/></svg>',
    spatial: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>',
    night: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    speed: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>',
    film: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2.2"/><line x1="7" y1="3" x2="7" y2="21"/><line x1="17" y1="3" x2="17" y2="21"/><line x1="2" y1="12" x2="22" y2="12"/></svg>'
  };

  function resolveHudPreset(rawIcon) {
    const s = String(rawIcon || '').trim();
    if (s === '▶️' || s === '▶' || s === 'play') return { svg: HUD_ICONS.play, mode: 'mode-state' };
    if (s === '⏸️' || s === '⏸' || s === 'pause') return { svg: HUD_ICONS.pause, mode: 'mode-state' };
    if (s === '⏩' || s === 'fwd') return { svg: HUD_ICONS.fwd, mode: 'mode-seek-right' };
    if (s === '⏪' || s === 'rew') return { svg: HUD_ICONS.rew, mode: 'mode-seek-left' };
    if (s === '🔇' || s === 'mute') return { svg: HUD_ICONS.mute, mode: 'mode-volume', muted: true };
    if (s === '📢' || s === 'boost') return { svg: HUD_ICONS.boost, mode: 'mode-volume' };
    if (s === '🔊' || s === 'vol') return { svg: HUD_ICONS.vol, mode: 'mode-volume' };
    if (s === '⏭' || s === '⏭️' || s === 'next') return { svg: HUD_ICONS.next, mode: 'mode-pill' };
    if (s === '⏮' || s === '⏮️' || s === 'prev') return { svg: HUD_ICONS.prev, mode: 'mode-pill' };
    if (s === '📺' || s === 'screen') return { svg: HUD_ICONS.screen, mode: 'mode-pill' };
    if (s === '💡' || s === 'theater') return { svg: HUD_ICONS.cinema, mode: 'mode-pill' };
    if (s === '🎧' || s === 'spatial') return { svg: HUD_ICONS.spatial, mode: 'mode-pill' };
    if (s === '🌙' || s === 'night') return { svg: HUD_ICONS.night, mode: 'mode-pill' };
    if (s === 'speed') return { svg: HUD_ICONS.speed, mode: 'mode-pill' };
    if (s === '🎬' || s === 'film') return { svg: HUD_ICONS.film, mode: 'mode-pill' };
    return { svg: HUD_ICONS.film, mode: 'mode-pill' };
  }

  function showTvCenterFeedback(icon, text) {
    const box = $('tvCenterFeedback');
    const icoEl = $('tvFeedbackIcon');
    const txtEl = $('tvFeedbackText');
    const metaEl = $('tvFeedbackMeta');
    const barEl = $('tvFeedbackBar');
    const fillEl = $('tvFeedbackBarFill');
    if (!box || !icoEl || !txtEl) return;

    const preset = resolveHudPreset(icon);
    const rawText = String(text || '').trim();
    const displayText = typeof window.__ouloTr === 'function' ? window.__ouloTr(rawText) : rawText;

    let mainLabel = displayText;
    let subLabel = '';
    // Split seek delta + timestamp cleanly: "+10 сек (14:22)" -> "+10 сек" & "14:22"
    if (preset.mode === 'mode-seek-left' || preset.mode === 'mode-seek-right') {
      const m = displayText.match(/^(.+?)\s*\(([^)]+)\)$/);
      if (m) {
        mainLabel = m[1].trim();
        subLabel = m[2].trim();
      }
    }

    icoEl.innerHTML = preset.svg;
    txtEl.textContent = mainLabel;
    if (metaEl) {
      metaEl.textContent = subLabel;
      metaEl.classList.toggle('hidden', !subLabel);
    }

    // Live accent bar for volume/mute HUD
    if (barEl && fillEl) {
      if (preset.mode === 'mode-volume') {
        const pctMatch = rawText.match(/(\d+)\s*%/);
        const pct = preset.muted ? 0 : (pctMatch ? Math.min(100, Math.round((Number(pctMatch[1]) / 100) * 100)) : 100);
        const isBoost = pctMatch && Number(pctMatch[1]) > 100;
        fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        fillEl.classList.toggle('is-boost', !!isBoost);
        barEl.classList.remove('hidden');
      } else {
        barEl.classList.add('hidden');
      }
    }

    clearTimeout(tvFeedbackTimer);
    clearTimeout(tvFeedbackFadeTimer);
    box.className = `tv-center-feedback ${preset.mode}${preset.muted ? ' is-muted' : ''}`;
    // Force crisp re-trigger on rapid consecutive taps (e.g. +10s, +10s, +10s)
    void box.offsetWidth;
    box.classList.add('is-active');

    const holdMs = preset.mode === 'mode-state' ? 760 : 1050;
    tvFeedbackTimer = setTimeout(() => {
      box.classList.add('is-leaving');
      tvFeedbackFadeTimer = setTimeout(() => {
        box.classList.add('hidden');
        box.classList.remove('is-active', 'is-leaving');
      }, 220);
    }, holdMs);
  }

  // Memoized OSD updater (0 DOM innerHTML reparsing during playback when values haven't changed or OSD is hidden)
  const osdCache = { curSec: -1, durSec: -1, paused: null, muted: null, volPct: '' };
  const SVG_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
  const SVG_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
  const SVG_MUTE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
  const SVG_VOL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

  function updateTvOsdUi(force = false) {
    const osd = $('tvPlayerOsd');
    const remoteModal = $('tvRemoteModal');
    const osdVisible = osd && !osd.classList.contains('hidden') && !osd.classList.contains('osd-faded');
    const remoteVisible = remoteModal && !remoteModal.classList.contains('hidden');
    if (!force && !osdVisible && !remoteVisible) return;

    const cur = mainVideo.currentTime || 0;
    const dur = (mainVideo.duration && isFinite(mainVideo.duration)) ? mainVideo.duration : 0;
    const curSec = Math.floor(cur);
    const durSec = Math.floor(dur);

    if ((force || curSec !== osdCache.curSec || durSec !== osdCache.durSec) && !isTimelineScrubbing) {
      osdCache.curSec = curSec;
      osdCache.durSec = durSec;
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      const fmtCur = formatTvTime(curSec);
      const fmtDur = formatTvTime(durSec);
      if ($('tvTimeCurrent')) $('tvTimeCurrent').textContent = fmtCur;
      if ($('tvTimeDuration')) $('tvTimeDuration').textContent = fmtDur;
      if ($('tvTimelineFill')) $('tvTimelineFill').style.width = `${pct.toFixed(2)}%`;
      if ($('tvTimelineThumb')) $('tvTimelineThumb').style.left = `${pct.toFixed(2)}%`;
      if ($('tvRemoteTimeText')) $('tvRemoteTimeText').textContent = `${fmtCur} / ${fmtDur}`;
    }

    const isPaused = mainVideo.paused;
    if (force || isPaused !== osdCache.paused) {
      osdCache.paused = isPaused;
      if ($('tvPlayPauseIcon')) $('tvPlayPauseIcon').innerHTML = isPaused ? SVG_PLAY : SVG_PAUSE;
      if ($('tvRemoteStateBadge')) $('tvRemoteStateBadge').textContent = isPaused ? 'Пауза' : 'Идёт показ';
      if ($('tvRemotePlayIcon')) $('tvRemotePlayIcon').innerHTML = isPaused ? SVG_PLAY : SVG_PAUSE;
      if ($('tvRemotePlayLbl')) $('tvRemotePlayLbl').textContent = isPaused ? 'Плей' : 'Пауза';
    }

    const effectiveVol = (typeof currentVolumeMultiplier === 'number') ? currentVolumeMultiplier : (mainVideo.volume ?? 1);
    const isMuted = mainVideo.muted || effectiveVol === 0;
    const displayPctNum = isMuted ? 0 : Math.round(effectiveVol * 100);
    const volPct = mainVideo.muted ? 'Выкл' : `${Math.round(effectiveVol * 100)}%`;
    if (force || isMuted !== osdCache.muted) {
      osdCache.muted = isMuted;
      if ($('tvMuteIcon')) $('tvMuteIcon').innerHTML = isMuted ? SVG_MUTE : SVG_VOL;
    }
    if (force || volPct !== osdCache.volPct) {
      osdCache.volPct = volPct;
      if ($('tvVolumeLabel')) $('tvVolumeLabel').textContent = volPct;
      const slider = $('tvVolumeSlider');
      const fill = $('tvVolumeFill');
      const thumb = $('tvVolumeThumb');
      const sliderVal = Math.max(0, Math.min(100, displayPctNum));
      if (fill) fill.style.width = `${sliderVal}%`;
      if (thumb) thumb.style.left = `${sliderVal}%`;
      if (slider) {
        slider.setAttribute('aria-valuenow', String(sliderVal));
        slider.classList.toggle('is-boost', !isMuted && effectiveVol > 1.01);
      }
    }
  }

  let osdPointerHovering = false;
  function hideTvOsdNow() {
    const osd = $('tvPlayerOsd');
    const fsTop = $('tvFsTopBar');
    const wrap = $('playerWrapper');
    if (osd) osd.classList.add('osd-faded');
    if (fsTop) fsTop.classList.add('osd-faded');
    if (wrap) {
      wrap.classList.remove('osd-visible');
      if (!mainVideo.paused) wrap.classList.add('osd-idle');
    }
    if (state.tvMode && typeof hideTvFocusVisuals === 'function') {
      hideTvFocusVisuals();
    }
  }

  function wakeTvOsd(focusFirstBtn = false) {
    const osd = $('tvPlayerOsd');
    const fsTop = $('tvFsTopBar');
    const wrap = $('playerWrapper');
    if (!osd || !state.room || !state.room.media) return;
    const wasHiddenOrFaded = osd.classList.contains('hidden') || osd.classList.contains('osd-faded');
    if (wasHiddenOrFaded) {
      osd.classList.remove('hidden', 'osd-faded');
      if (fsTop) fsTop.classList.remove('osd-faded');
      if (wrap) {
        wrap.classList.remove('osd-idle');
        wrap.classList.add('osd-visible');
      }
      updateTvOsdUi(true);
    } else {
      if (fsTop) fsTop.classList.remove('osd-faded');
      if (wrap) {
        if (wrap.classList.contains('osd-idle')) wrap.classList.remove('osd-idle');
        wrap.classList.add('osd-visible');
      }
      updateTvOsdUi(false);
    }
    clearTimeout(tvOsdHideTimer);
    if (focusFirstBtn) {
      const playBtn = $('tvPlayPauseBtn');
      if (playBtn && !osd.contains(document.activeElement)) {
        if (state.tvMode && typeof setTvFocusedElement === 'function') {
          const stage = document.querySelector('.room-stage');
          if (stage && stage.scrollTop > 0) stage.scrollTop = 0;
          setTvFocusedElement(playBtn, { scroll: false });
          setTimeout(() => { if (typeof syncTvFocusBox === 'function') syncTvFocusBox(playBtn); }, 60);
        } else {
          playBtn.focus();
        }
      }
    }
    const isIosFs = document.body.classList.contains('ios-video-fullscreen');
    tvOsdHideTimer = setTimeout(() => {
      if (mainVideo.paused) return;
      if ($('tvSubtitleMenu') && !$('tvSubtitleMenu').classList.contains('hidden')) return;
      if ($('tvSpeedMenu') && !$('tvSpeedMenu').classList.contains('hidden')) return;
      if (state.tvMode && osd.contains(document.activeElement)) {
        try { document.activeElement.blur(); } catch {}
      }
      hideTvOsdNow();
    }, state.tvMode ? 7000 : (isIosFs ? 3600 : 2400));
  }

  function toggleTvPlayPause() {
    if (!state.room || !state.room.media) return;
    wakeTvOsd();
    if (mainVideo.paused) {
      mainVideo.play().then(() => {
        showTvCenterFeedback('play', 'Воспроизведение');
        updateTvOsdUi();
      }).catch(() => {
        mainVideo.muted = true;
        $('unmuteSyncBtn').classList.remove('hidden');
        mainVideo.play().catch(() => {});
        showTvCenterFeedback('play', 'Воспроизведение');
        updateTvOsdUi();
      });
    } else {
      mainVideo.pause();
      showTvCenterFeedback('pause', 'Пауза');
      updateTvOsdUi();
    }
  }

  function seekTvRelative(deltaSec) {
    if (!state.room || !state.room.media) return;
    wakeTvOsd();
    const baseTime = (mainVideo.src || state.hls)
      ? (mainVideo.currentTime || 0)
      : (state.room?.playback?.currentTime || 0);
    const dur = (mainVideo.duration && isFinite(mainVideo.duration)) ? mainVideo.duration : 999999;
    const nextTime = Math.max(0, Math.min(dur, baseTime + deltaSec));
    if (mainVideo.src || state.hls) {
      try { mainVideo.currentTime = nextTime; } catch {}
    }
    const sign = deltaSec > 0 ? '+' : '';
    showTvCenterFeedback(deltaSec > 0 ? 'fwd' : 'rew', `${sign}${deltaSec} сек (${formatTvTime(nextTime)})`);
    updateTvOsdUi();
    emitPlayerSync('seek', { currentTime: nextTime, playing: !mainVideo.paused });
  }

  // ================= OPT-IN CORS-SAFE LOCAL AUDIO BOOSTER (DEFAULT 100%, NEVER TAINT DIRECT STREAMS) =================
  // ================= UNIFIED SPATIAL 3D CINEMA AUDIO ENGINE & SUB-BASS ANALYSER =================
  let audioBoostCtx = null;
  let audioBoostSource = null;
  let audioBoostGain = null;
  let audioBoostCompressor = null;
  let audioModeCompressor = null;
  let audioModeMakeupGain = null;
  let audioEqLow = null;
  let audioEqMid = null;
  let audioEqHigh = null;
  let audioDryGain = null;
  let audioWetGain = null;
  let audioWidenerGain = null;
  let audioSubAnalyser = null;
  let audioFullAnalyser = null;
  let audioLeftAnalyser = null;
  let audioRightAnalyser = null;
  let audioResumeHooked = false;

  const savedVolRaw = parseFloat(localStorage.getItem('oulo_volume_multiplier') || '1.0');
  let currentVolumeMultiplier = (isFinite(savedVolRaw) && savedVolRaw >= 0 && savedVolRaw <= 2.5) ? savedVolRaw : 1.0;
  mainVideo.volume = Math.min(1, currentVolumeMultiplier);

  const savedAudioModeRaw = localStorage.getItem('oulo_audio_mode') || 'standard';
  let currentAudioMode = ['standard', 'imax', 'night'].includes(savedAudioModeRaw) ? savedAudioModeRaw : 'standard';
  let bassAmbientEnabled = localStorage.getItem('oulo_bass_ambient') !== '0';

  function canUseWebAudioBoost() {
    const src = mainVideo.currentSrc || mainVideo.src || '';
    if (!src) return false;
    return src.startsWith('/') || src.startsWith(window.location.origin) || src.startsWith('blob:');
  }

  function createCinemaImpulseResponse(ctx) {
    // Procedural stereo IMAX/Cinema Hall impulse response (0.92s):
    // 18ms crisp pre-delay (dialogue stays tight) + asymmetrical wall reflections + warm velvet low-passed tail
    const sr = ctx.sampleRate || 48000;
    const duration = 0.92;
    const length = Math.max(1, Math.floor(sr * duration));
    const ir = ctx.createBuffer(2, length, sr);
    const preDelaySamples = Math.floor(sr * 0.018);

    // Deterministic PRNG (Mulberry32) so hall acoustics are 100% consistent and glitch-free
    let seed = 0x51a7c0de;
    const rand = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296 * 2 - 1;
    };

    const earlyReflections = [
      { ms: 20, l: 0.52, r: 0.14 },
      { ms: 29, l: -0.16, r: 0.48 },
      { ms: 41, l: 0.36, r: -0.22 },
      { ms: 56, l: -0.18, r: 0.32 },
      { ms: 73, l: 0.24, r: 0.18 }
    ];

    for (let ch = 0; ch < 2; ch++) {
      const data = ir.getChannelData(ch);
      for (const tap of earlyReflections) {
        const idx = Math.floor(sr * (tap.ms / 1000));
        if (idx < length) data[idx] += (ch === 0 ? tap.l : tap.r);
      }
      let lp = 0;
      const lpAlpha = 0.24; // Warm plush-hall high-frequency damping
      for (let i = preDelaySamples; i < length; i++) {
        const t = (i - preDelaySamples) / (length - preDelaySamples);
        const env = Math.pow(1 - t, 2.35) * Math.exp(-t * 4.4);
        const white = rand();
        lp = lp + lpAlpha * (white - lp);
        data[i] += lp * env * 0.28;
      }
    }
    return ir;
  }

  function applyAudioModeParams(immediate = false) {
    if (!audioBoostCtx || !audioEqLow || !audioModeCompressor) return;
    const t = audioBoostCtx.currentTime;
    const setParam = (param, val) => {
      try {
        if (immediate) {
          param.cancelScheduledValues(t);
          param.setValueAtTime(val, t);
        } else {
          param.setTargetAtTime(val, t, 0.045);
        }
      } catch {}
    };

    if (currentAudioMode === 'imax') {
      // IMAX / Cinema 3D Hall: deep sub-bass weight, crisp dialogue center, airy highs, wide M/S stage & hall reflections
      setParam(audioEqLow.frequency, 68);
      setParam(audioEqLow.gain, 4.2);
      setParam(audioEqMid.frequency, 2400);
      setParam(audioEqMid.Q, 0.85);
      setParam(audioEqMid.gain, 1.8);
      setParam(audioEqHigh.frequency, 9800);
      setParam(audioEqHigh.gain, 2.4);

      setParam(audioDryGain.gain, 0.94);
      setParam(audioWetGain.gain, 0.26);
      setParam(audioWidenerGain.gain, 0.38);

      setParam(audioModeCompressor.threshold, -14);
      setParam(audioModeCompressor.knee, 12);
      setParam(audioModeCompressor.ratio, 3.5);
      setParam(audioModeCompressor.attack, 0.008);
      setParam(audioModeCompressor.release, 0.22);
      setParam(audioModeMakeupGain.gain, 0.98);
    } else if (currentAudioMode === 'night') {
      // Night Dialogue Mode: tame booming bass, lift whispers & speech clarity, tight DRC leveling
      setParam(audioEqLow.frequency, 85);
      setParam(audioEqLow.gain, -5.5);
      setParam(audioEqMid.frequency, 2600);
      setParam(audioEqMid.Q, 0.9);
      setParam(audioEqMid.gain, 5.0);
      setParam(audioEqHigh.frequency, 10000);
      setParam(audioEqHigh.gain, -1.5);

      setParam(audioDryGain.gain, 1.0);
      setParam(audioWetGain.gain, 0.0);
      setParam(audioWidenerGain.gain, 0.0);

      setParam(audioModeCompressor.threshold, -28);
      setParam(audioModeCompressor.knee, 18);
      setParam(audioModeCompressor.ratio, 9.0);
      setParam(audioModeCompressor.attack, 0.004);
      setParam(audioModeCompressor.release, 0.18);
      setParam(audioModeMakeupGain.gain, 1.46);
    } else {
      // Standard: transparent flat passthrough
      setParam(audioEqLow.frequency, 68);
      setParam(audioEqLow.gain, 0);
      setParam(audioEqMid.frequency, 2400);
      setParam(audioEqMid.Q, 0.85);
      setParam(audioEqMid.gain, 0);
      setParam(audioEqHigh.frequency, 9800);
      setParam(audioEqHigh.gain, 0);

      setParam(audioDryGain.gain, 1.0);
      setParam(audioWetGain.gain, 0.0);
      setParam(audioWidenerGain.gain, 0.0);

      setParam(audioModeCompressor.threshold, -2);
      setParam(audioModeCompressor.knee, 4);
      setParam(audioModeCompressor.ratio, 1.2);
      setParam(audioModeCompressor.attack, 0.005);
      setParam(audioModeCompressor.release, 0.18);
      setParam(audioModeMakeupGain.gain, 1.0);
    }
  }

  function hookAudioContextResumeOnce() {
    if (audioResumeHooked) return;
    audioResumeHooked = true;
    const resumeNow = () => {
      if (audioBoostCtx && audioBoostCtx.state === 'suspended') {
        audioBoostCtx.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeNow, { passive: true });
    window.addEventListener('keydown', resumeNow, { passive: true });
  }

  function initAudioBoosterIfSafe(opts = {}) {
    if (audioBoostGain) {
      if (audioBoostCtx && audioBoostCtx.state === 'suspended') {
        audioBoostCtx.resume().catch(() => {});
      }
      applyAudioModeParams(false);
      return true;
    }
    if (!canUseWebAudioBoost()) return false;
    // Never attach AudioContext before a user gesture if caller is passive (prevents suspended-context silence on autoplay)
    if (opts.passive && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      return false;
    }
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return false;
      audioBoostCtx = new AudioCtx();
      hookAudioContextResumeOnce();

      audioBoostSource = audioBoostCtx.createMediaElementSource(mainVideo);

      // 1. Dual-band analysis taps for Audio-Reactive Ambilight:
      //    a) Sub-bass (95Hz lowpass -> audioSubAnalyser) for explosions & bass punch
      //    b) Warm broadband (1800Hz lowpass -> audioFullAnalyser) for subtle, organic glow reaction to music & sound
      const subLowpass = audioBoostCtx.createBiquadFilter();
      subLowpass.type = 'lowpass';
      subLowpass.frequency.setValueAtTime(95, audioBoostCtx.currentTime);
      subLowpass.Q.setValueAtTime(0.85, audioBoostCtx.currentTime);
      audioSubAnalyser = audioBoostCtx.createAnalyser();
      audioSubAnalyser.fftSize = 512;
      audioSubAnalyser.smoothingTimeConstant = 0.5;
      audioBoostSource.connect(subLowpass);
      subLowpass.connect(audioSubAnalyser);

      const warmLowpass = audioBoostCtx.createBiquadFilter();
      warmLowpass.type = 'lowpass';
      warmLowpass.frequency.setValueAtTime(1800, audioBoostCtx.currentTime);
      warmLowpass.Q.setValueAtTime(0.7, audioBoostCtx.currentTime);
      audioFullAnalyser = audioBoostCtx.createAnalyser();
      audioFullAnalyser.fftSize = 512;
      audioFullAnalyser.smoothingTimeConstant = 0.65;
      audioBoostSource.connect(warmLowpass);
      warmLowpass.connect(audioFullAnalyser);

      //    c) Lightweight Stereo L/R tap for live directional Stereo Sweep 4D glow
      const stereoTap = audioBoostCtx.createChannelSplitter(2);
      audioLeftAnalyser = audioBoostCtx.createAnalyser();
      audioLeftAnalyser.fftSize = 256;
      audioLeftAnalyser.smoothingTimeConstant = 0.55;
      audioRightAnalyser = audioBoostCtx.createAnalyser();
      audioRightAnalyser.fftSize = 256;
      audioRightAnalyser.smoothingTimeConstant = 0.55;
      audioBoostSource.connect(stereoTap);
      stereoTap.connect(audioLeftAnalyser, 0);
      stereoTap.connect(audioRightAnalyser, 1);

      // 2. 3-band Cinema EQ
      audioEqLow = audioBoostCtx.createBiquadFilter();
      audioEqLow.type = 'lowshelf';
      audioEqMid = audioBoostCtx.createBiquadFilter();
      audioEqMid.type = 'peaking';
      audioEqHigh = audioBoostCtx.createBiquadFilter();
      audioEqHigh.type = 'highshelf';

      audioBoostSource.connect(audioEqLow);
      audioEqLow.connect(audioEqMid);
      audioEqMid.connect(audioEqHigh);

      // 3. Dry branch
      audioDryGain = audioBoostCtx.createGain();
      audioEqHigh.connect(audioDryGain);

      // 4. Spatial Cinema Hall Convolver branch (high-passed at 240Hz to keep sub-bass punchy)
      const reverbHpf = audioBoostCtx.createBiquadFilter();
      reverbHpf.type = 'highpass';
      reverbHpf.frequency.setValueAtTime(240, audioBoostCtx.currentTime);
      const convolver = audioBoostCtx.createConvolver();
      convolver.buffer = createCinemaImpulseResponse(audioBoostCtx);
      audioWetGain = audioBoostCtx.createGain();
      audioEqHigh.connect(reverbHpf);
      reverbHpf.connect(convolver);
      convolver.connect(audioWetGain);

      // 5. Phase-safe Mid/Side Stereo Widener (high-passed at 220Hz; mono center dialogue stays 100% pure)
      const widenerHpf = audioBoostCtx.createBiquadFilter();
      widenerHpf.type = 'highpass';
      widenerHpf.frequency.setValueAtTime(220, audioBoostCtx.currentTime);
      const splitter = audioBoostCtx.createChannelSplitter(2);
      const merger = audioBoostCtx.createChannelMerger(2);
      const msLL = audioBoostCtx.createGain(); msLL.gain.value = 1;
      const msRL = audioBoostCtx.createGain(); msRL.gain.value = -1;
      const msRR = audioBoostCtx.createGain(); msRR.gain.value = 1;
      const msLR = audioBoostCtx.createGain(); msLR.gain.value = -1;
      audioWidenerGain = audioBoostCtx.createGain();

      audioEqHigh.connect(widenerHpf);
      widenerHpf.connect(splitter);
      splitter.connect(msLL, 0); msLL.connect(merger, 0, 0);
      splitter.connect(msRL, 1); msRL.connect(merger, 0, 0);
      splitter.connect(msRR, 1); msRR.connect(merger, 0, 1);
      splitter.connect(msLR, 0); msLR.connect(merger, 0, 1);
      merger.connect(audioWidenerGain);

      // 6. Mode DRC compressor -> makeup gain -> user volume/boost gain -> safety peak limiter -> speakers
      audioModeCompressor = audioBoostCtx.createDynamicsCompressor();
      audioModeMakeupGain = audioBoostCtx.createGain();
      audioBoostGain = audioBoostCtx.createGain();
      audioBoostCompressor = audioBoostCtx.createDynamicsCompressor();
      audioBoostCompressor.threshold.setValueAtTime(-2.5, audioBoostCtx.currentTime);
      audioBoostCompressor.knee.setValueAtTime(6, audioBoostCtx.currentTime);
      audioBoostCompressor.ratio.setValueAtTime(16, audioBoostCtx.currentTime);
      audioBoostCompressor.attack.setValueAtTime(0.002, audioBoostCtx.currentTime);
      audioBoostCompressor.release.setValueAtTime(0.14, audioBoostCtx.currentTime);

      audioDryGain.connect(audioModeCompressor);
      audioWetGain.connect(audioModeCompressor);
      audioWidenerGain.connect(audioModeCompressor);
      audioModeCompressor.connect(audioModeMakeupGain);
      audioModeMakeupGain.connect(audioBoostGain);
      audioBoostGain.connect(audioBoostCompressor);
      audioBoostCompressor.connect(audioBoostCtx.destination);

      mainVideo.volume = 1.0;
      audioBoostGain.gain.setValueAtTime(mainVideo.muted ? 0 : currentVolumeMultiplier, audioBoostCtx.currentTime);
      applyAudioModeParams(true);
      if (audioBoostCtx.state === 'suspended') {
        audioBoostCtx.resume().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function syncAudioModeUi() {
    const modeGroup = $('roomAudioModeGroup');
    if (modeGroup) {
      modeGroup.querySelectorAll('[data-audio-mode]').forEach(btn => {
        const isAct = btn.dataset.audioMode === currentAudioMode;
        btn.classList.toggle('active', isAct);
        btn.setAttribute('aria-checked', isAct ? 'true' : 'false');
      });
    }
    const osdBtn = $('tvAudioModeBtn');
    if (osdBtn) {
      const active = currentAudioMode !== 'standard';
      osdBtn.classList.toggle('active', active);
      osdBtn.dataset.mode = currentAudioMode;
      const titles = {
        standard: 'Звук в зале: Стандарт (нажмите для Кинозал 3D)',
        imax: 'Звук в зале: Кинозал 3D активен (нажмите для Ночь)',
        night: 'Звук в зале: Ночной режим активен (нажмите для Стандарт)'
      };
      osdBtn.title = typeof window.__ouloTr === 'function' ? window.__ouloTr(titles[currentAudioMode]) : titles[currentAudioMode];
    }
  }

  function reloadCurrentStreamThroughProxyForAudio() {
    const media = state.room?.media;
    if (!media || media.youtubeId || media.streamType === 'youtube') return false;
    if (!media.proxyUrl) return false;
    const curTime = Number.isFinite(mainVideo.currentTime) ? mainVideo.currentTime : 0;
    const wasPlaying = !mainVideo.paused && !mainVideo.ended;
    const patchedMedia = { ...media, recommendedUrl: media.proxyUrl, streamUrl: media.proxyUrl };
    loadMediaIntoPlayer(patchedMedia, { playing: wasPlaying, currentTime: curTime });
    return true;
  }

  function applyAudioMode(mode, announce = true) {
    if (!['standard', 'imax', 'night'].includes(mode)) mode = 'standard';

    if (mode !== 'standard' && state.currentView === 'room' && (mainVideo.currentSrc || mainVideo.src)) {
      if (!canUseWebAudioBoost()) {
        currentAudioMode = mode;
        try { localStorage.setItem('oulo_audio_mode', currentAudioMode); } catch {}
        syncAudioModeUi();
        if (reloadCurrentStreamThroughProxyForAudio()) {
          return;
        }
        currentAudioMode = 'standard';
        try { localStorage.setItem('oulo_audio_mode', 'standard'); } catch {}
        syncAudioModeUi();
        if (announce) showToast('3D-звук доступен только для потоков через прокси');
        return;
      }
      initAudioBoosterIfSafe();
    }

    currentAudioMode = mode;
    try { localStorage.setItem('oulo_audio_mode', currentAudioMode); } catch {}
    if (audioBoostGain) {
      applyAudioModeParams(false);
    }
    syncAudioModeUi();

    if (announce) {
      const meta = {
        standard: { icon: 'vol', label: 'Звук: Стандарт' },
        imax: { icon: 'spatial', label: 'Звук: Кинозал 3D' },
        night: { icon: 'night', label: 'Звук: Ночной режим' }
      }[currentAudioMode];
      if (state.currentView === 'room') {
        showTvCenterFeedback(meta.icon, meta.label);
      }
    }
  }

  function cycleAudioMode() {
    wakeTvOsd();
    const order = ['standard', 'imax', 'night'];
    const next = order[(order.indexOf(currentAudioMode) + 1) % order.length];
    applyAudioMode(next, true);
  }

  $('tvAudioModeBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    cycleAudioMode();
  });
  $('roomAudioModeGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-audio-mode]');
    if (!btn) return;
    applyAudioMode(btn.dataset.audioMode || 'standard', true);
  });

  // Auto-attach unified Web Audio graph on playback when user wants 3D audio, boost, bass-reactive ambient, or mobile haptics/smart home
  function tryAttachAudioEngineOnPlayback(fromGesture = false) {
    if (state.currentView !== 'room') return;
    const fxWantsLive = !!(window.__ouloFxEngine && window.__ouloFxEngine.needsLiveSubBass());
    if (currentAudioMode === 'standard' && !bassAmbientEnabled && !fxWantsLive && currentVolumeMultiplier <= 1.01) return;
    if (!canUseWebAudioBoost()) return;
    initAudioBoosterIfSafe({ passive: !fromGesture });
  }
  mainVideo.addEventListener('play', () => tryAttachAudioEngineOnPlayback(false));
  mainVideo.addEventListener('playing', () => tryAttachAudioEngineOnPlayback(false));
  const wakeAudioOnGesture = () => {
    if (state.currentView === 'room' && !audioBoostGain && !mainVideo.paused && !mainVideo.ended) {
      tryAttachAudioEngineOnPlayback(true);
    }
  };
  window.addEventListener('pointerdown', wakeAudioOnGesture, { passive: true });
  window.addEventListener('touchstart', wakeAudioOnGesture, { passive: true });
  syncAudioModeUi();

  function setLocalVolume(targetVol, sendToOwnTv = false, opts = {}) {
    const precise = !!(opts && opts.precise);
    let nextVol = precise ? Math.round(targetVol * 100) / 100 : Math.round(targetVol * 10) / 10;
    nextVol = Math.max(0, Math.min(2.5, nextVol));

    // Only activate Web Audio booster when user explicitly exceeds 100% AND stream is CORS-safe
    if (nextVol > 1.0 && !initAudioBoosterIfSafe()) {
      nextVol = 1.0;
      showToast('Усиление >100% доступно только для потоков через прокси');
    }

    currentVolumeMultiplier = nextVol;
    try { localStorage.setItem('oulo_volume_multiplier', String(currentVolumeMultiplier)); } catch {}

    if (nextVol === 0) {
      mainVideo.muted = true;
      mainVideo.volume = 0;
      if (audioBoostGain && audioBoostCtx) {
        audioBoostGain.gain.cancelScheduledValues(audioBoostCtx.currentTime);
        audioBoostGain.gain.setValueAtTime(0, audioBoostCtx.currentTime);
      }
      if (state.ytPlayer && typeof state.ytPlayer.mute === 'function') {
        try { state.ytPlayer.mute(); state.ytPlayer.setVolume(0); } catch {}
      }
    } else {
      mainVideo.muted = false;
      if (audioBoostGain && audioBoostCtx) {
        if (audioBoostCtx.state === 'suspended') audioBoostCtx.resume().catch(() => {});
        // Keep native element at 1.0 so Web Audio GainNode controls volume linearly without double attenuation
        mainVideo.volume = 1.0;
        audioBoostGain.gain.cancelScheduledValues(audioBoostCtx.currentTime);
        audioBoostGain.gain.setValueAtTime(nextVol, audioBoostCtx.currentTime);
      } else {
        mainVideo.volume = Math.min(1, nextVol);
      }
      if (state.ytPlayer && typeof state.ytPlayer.setVolume === 'function') {
        try { state.ytPlayer.unMute(); state.ytPlayer.setVolume(Math.round(Math.min(1, nextVol) * 100)); } catch {}
      }
    }

    if (!mainVideo.muted) $('unmuteSyncBtn').classList.add('hidden');
    const pct = Math.round(nextVol * 100);
    const boostLabel = nextVol > 1 ? ' (Усиление)' : '';
    if (!(opts && opts.silentHud)) {
      showTvCenterFeedback(nextVol === 0 ? 'mute' : (nextVol > 1 ? 'boost' : 'vol'), nextVol === 0 ? 'Без звука' : `Громкость ${pct}%${boostLabel}`);
    }
    updateTvOsdUi(true);
    updateProfilePlaybackUI();

    if (sendToOwnTv && state.room && socket.connected) {
      socket.emit('tv:remote_audio', { volume: nextVol, muted: mainVideo.muted });
    }
  }

  function adjustTvVolume(delta, sendToOwnTv = false) {
    wakeTvOsd();
    setLocalVolume(currentVolumeMultiplier + delta, sendToOwnTv);
  }

  function toggleTvMute(sendToOwnTv = false) {
    wakeTvOsd();
    mainVideo.muted = !mainVideo.muted;
    if (!mainVideo.muted && currentVolumeMultiplier === 0) {
      currentVolumeMultiplier = 1.0;
      try { localStorage.setItem('oulo_volume_multiplier', '1.0'); } catch {}
    }
    if (!mainVideo.muted) {
      if (audioBoostGain && audioBoostCtx) {
        mainVideo.volume = 1.0;
        audioBoostGain.gain.cancelScheduledValues(audioBoostCtx.currentTime);
        audioBoostGain.gain.setValueAtTime(currentVolumeMultiplier, audioBoostCtx.currentTime);
      } else {
        mainVideo.volume = Math.min(1, currentVolumeMultiplier);
      }
      if (state.ytPlayer && typeof state.ytPlayer.unMute === 'function') {
        try { state.ytPlayer.unMute(); state.ytPlayer.setVolume(Math.round(Math.min(1, currentVolumeMultiplier) * 100)); } catch {}
      }
      $('unmuteSyncBtn').classList.add('hidden');
    } else {
      if (audioBoostGain && audioBoostCtx) {
        audioBoostGain.gain.cancelScheduledValues(audioBoostCtx.currentTime);
        audioBoostGain.gain.setValueAtTime(0, audioBoostCtx.currentTime);
      }
      if (state.ytPlayer && typeof state.ytPlayer.mute === 'function') {
        try { state.ytPlayer.mute(); } catch {}
      }
    }
    const pct = Math.round(currentVolumeMultiplier * 100);
    showTvCenterFeedback(mainVideo.muted ? 'mute' : 'vol', mainVideo.muted ? 'Без звука' : `Звук ${pct}%`);
    updateTvOsdUi(true);
    updateProfilePlaybackUI();

    if (sendToOwnTv && state.room && socket.connected) {
      socket.emit('tv:remote_audio', { volume: currentVolumeMultiplier, muted: mainVideo.muted });
    }
  }

  // Receive addressable audio remote control ONLY on Smart TV devices for the same account
  socket.on('tv:remote_audio', ({ volume, muted }) => {
    if (!state.tvMode) return;
    if (typeof volume === 'number') setLocalVolume(volume, false);
    if (typeof muted === 'boolean' && mainVideo.muted !== muted) {
      mainVideo.muted = muted;
      $('unmuteSyncBtn').classList.toggle('hidden', !mainVideo.muted);
      updateTvOsdUi(true);
    }
  });

  function switchTvEpisode(deltaIdx) {
    const videos = state.z01?.videos || [];
    if (videos.length <= 1) {
      showTvCenterFeedback('film', 'Одна серия / фильм');
      return;
    }
    const nextIdx = (state.z01.activeVideoIdx || 0) + deltaIdx;
    if (nextIdx < 0 || nextIdx >= videos.length) {
      showTvCenterFeedback('film', deltaIdx > 0 ? 'Это последняя серия' : 'Это первая серия');
      return;
    }
    const item = videos[nextIdx];
    const epNum = item.episode || (nextIdx + 1);
    showTvCenterFeedback(deltaIdx > 0 ? 'next' : 'prev', `${epNum} серия`);
    selectZ01VideoItem(nextIdx, true);
  }

  function isPlayerOnlyFullscreen() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    return !!(fsEl && fsEl !== document.documentElement && fsEl !== document.body);
  }

  async function lockEscapeForFullscreen() {
    try {
      if (navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
        await navigator.keyboard.lock(['Escape']);
      }
    } catch {}
  }

  function unlockEscapeFromFullscreen() {
    try {
      if (navigator.keyboard && typeof navigator.keyboard.unlock === 'function') {
        navigator.keyboard.unlock();
      }
    } catch {}
  }

  function syncFullscreenButtonUi() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    const isIosFs = document.body.classList.contains('ios-video-fullscreen');
    const isFs = !!fsEl || isIosFs;
    const isPageFs = fsEl === document.documentElement || fsEl === document.body;
    document.body.classList.toggle('is-page-fullscreen', isPageFs);
    if (!isFs) {
      document.body.classList.remove('fs-chat-open');
      $('tvFsChatBtn')?.classList.remove('active');
    }
    if (isPageFs || isIosFs) {
      document.body.classList.remove('cinema-reveal-top', 'cinema-reveal-right', 'cinema-reveal-left');
      const stage = $('roomStage');
      if (stage) stage.scrollTop = 0;
      if (isPageFs && !isIosFs && mainVideo && !mainVideo.paused) {
        try {
          $('tvPlayerOsd')?.classList.add('osd-faded');
          $('tvFsTopBar')?.classList.add('osd-faded');
          $('playerWrapper')?.classList.remove('osd-visible');
        } catch {}
      }
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    }
    const btn = $('tvFullscreenBtn');
    if (btn) {
      btn.classList.toggle('active', isFs);
      btn.title = isFs ? 'Выйти из полноэкранного режима' : 'Полный экран (F)';
      btn.innerHTML = isFs
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
    }
    if (isFs) {
      lockEscapeForFullscreen();
    } else {
      unlockEscapeFromFullscreen();
    }
  }
  document.addEventListener('fullscreenchange', syncFullscreenButtonUi);
  document.addEventListener('webkitfullscreenchange', syncFullscreenButtonUi);

  function toggleIosPseudoFullscreen(force) {
    const next = typeof force === 'boolean' ? force : !document.body.classList.contains('ios-video-fullscreen');
    document.body.classList.toggle('ios-video-fullscreen', next);
    if (!next) {
      document.body.classList.remove('fs-chat-open');
      $('tvFsChatBtn')?.classList.remove('active');
    }
    if (typeof syncFullscreenButtonUi === 'function') syncFullscreenButtonUi();
    wakeTvOsd(false);
  }

  function toggleTvFullscreen() {
    if (state.tvMode) {
      toggleTvCinemaMode();
      return;
    }
    if (document.body.classList.contains('ios-video-fullscreen')) {
      toggleIosPseudoFullscreen(false);
      return;
    }
    const root = document.documentElement;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      unlockEscapeFromFullscreen();
      if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } else if (root && root.requestFullscreen) {
      root.requestFullscreen().then(() => {
        lockEscapeForFullscreen();
      }).catch(() => {
        const wrapper = $('playerWrapper');
        if (wrapper && wrapper.requestFullscreen) {
          wrapper.requestFullscreen().then(() => lockEscapeForFullscreen()).catch(() => {
            toggleIosPseudoFullscreen(true);
          });
        } else {
          toggleIosPseudoFullscreen(true);
        }
      });
    } else if (root && root.webkitRequestFullscreen) {
      root.webkitRequestFullscreen();
      lockEscapeForFullscreen();
    } else {
      // iPhone Safari: keep custom oulo player & controls instead of native QuickTime player
      toggleIosPseudoFullscreen(true);
    }
  }

  function toggleTvCinemaMode() {
    state.tvCinemaMode = !state.tvCinemaMode;
    document.body.classList.toggle('tv-cinema-mode', state.tvCinemaMode);
    if (!state.tvCinemaMode) {
      document.body.classList.remove('cinema-reveal-top', 'cinema-reveal-right', 'cinema-reveal-left');
    } else if (state.tvMode) {
      wakeTvOsd(false);
    }
    const msg = state.tvMode
      ? (state.tvCinemaMode ? 'Полноэкранный TV-режим (Назад — выход)' : 'Обычный режим')
      : (state.tvCinemaMode ? 'Широкий экран (подведите курсор к краю для панелей)' : 'Обычный режим');
    showTvCenterFeedback('screen', msg);
  }

  // Edge-hover reveal for top bar, right chat sidebar, and left nav in Wide Screen (tv-cinema-mode)
  (function setupCinemaEdgeReveal() {
    let hideTopTimer = null;
    let hideRightTimer = null;
    let hideLeftTimer = null;
    const roomTopbar = document.querySelector('#view-room .room-topbar');
    const roomSidebar = $('roomSidebar');
    const navRail = document.querySelector('.nav-rail');

    const isCinemaActive = () =>
      state.tvCinemaMode &&
      state.currentView === 'room' &&
      !state.tvMode &&
      window.innerWidth > 900 &&
      !isPlayerOnlyFullscreen();

    const showEdge = (cls, timerSetter) => {
      timerSetter(null);
      document.body.classList.add(cls);
    };

    const scheduleHideEdge = (cls, getter, setter, guardFn) => {
      if (getter()) clearTimeout(getter());
      setter(setTimeout(() => {
        if (guardFn && guardFn()) return;
        document.body.classList.remove(cls);
      }, 360));
    };

    let lastEdgeCheck = 0;
    document.addEventListener('mousemove', (e) => {
      if (!isCinemaActive()) return;
      const now = Date.now();
      if (now - lastEdgeCheck < 40) return;
      lastEdgeCheck = now;

      const x = e.clientX;
      const y = e.clientY;
      const vw = window.innerWidth;

      // Top edge (<= 22px) -> reveal room topbar
      if (y <= 22 || (roomTopbar && roomTopbar.matches(':hover'))) {
        if (hideTopTimer) { clearTimeout(hideTopTimer); hideTopTimer = null; }
        document.body.classList.add('cinema-reveal-top');
      } else if (document.body.classList.contains('cinema-reveal-top') && y > 64) {
        scheduleHideEdge('cinema-reveal-top', () => hideTopTimer, (v) => { hideTopTimer = v; }, () => roomTopbar && roomTopbar.matches(':hover'));
      }

      // Right edge (>= vw - 22px) -> reveal right chat sidebar
      if (x >= vw - 22 || (roomSidebar && roomSidebar.matches(':hover'))) {
        if (hideRightTimer) { clearTimeout(hideRightTimer); hideRightTimer = null; }
        document.body.classList.add('cinema-reveal-right');
      } else if (document.body.classList.contains('cinema-reveal-right') && x < vw - 370) {
        scheduleHideEdge('cinema-reveal-right', () => hideRightTimer, (v) => { hideRightTimer = v; }, () => {
          if (roomSidebar && roomSidebar.matches(':hover')) return true;
          const ae = document.activeElement;
          return !!(ae && roomSidebar && roomSidebar.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'));
        });
      }

      // Left edge (<= 16px) -> reveal left nav rail
      if (x <= 16 || (navRail && navRail.matches(':hover'))) {
        if (hideLeftTimer) { clearTimeout(hideLeftTimer); hideLeftTimer = null; }
        document.body.classList.add('cinema-reveal-left');
      } else if (document.body.classList.contains('cinema-reveal-left') && x > 92) {
        scheduleHideEdge('cinema-reveal-left', () => hideLeftTimer, (v) => { hideLeftTimer = v; }, () => navRail && navRail.matches(':hover'));
      }
    }, { passive: true });

    // Keep right sidebar open while typing in chat; hide once blurred if pointer isn't over it
    roomSidebar?.addEventListener('focusout', () => {
      if (!isCinemaActive()) return;
      scheduleHideEdge('cinema-reveal-right', () => hideRightTimer, (v) => { hideRightTimer = v; }, () => {
        if (roomSidebar.matches(':hover')) return true;
        const ae = document.activeElement;
        return !!(ae && roomSidebar.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'));
      });
    });

    document.addEventListener('mouseleave', () => {
      if (!isCinemaActive()) return;
      scheduleHideEdge('cinema-reveal-top', () => hideTopTimer, (v) => { hideTopTimer = v; });
      scheduleHideEdge('cinema-reveal-left', () => hideLeftTimer, (v) => { hideLeftTimer = v; });
      scheduleHideEdge('cinema-reveal-right', () => hideRightTimer, (v) => { hideRightTimer = v; }, () => {
        const ae = document.activeElement;
        return !!(ae && roomSidebar && roomSidebar.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'));
      });
    });
  })();

  function setSmartTvMode(enabled) {
    state.tvMode = !!enabled;
    document.body.classList.toggle('tv-mode', state.tvMode);
    if (state.tvMode) {
      document.querySelectorAll('label.switch-ui').forEach(lbl => {
        if (!lbl.hasAttribute('tabindex')) lbl.setAttribute('tabindex', '0');
      });
      if (typeof ensureTvFocus === 'function') {
        setTimeout(() => ensureTvFocus(), 80);
      }
    } else if (typeof hideTvFocusVisuals === 'function') {
      hideTvFocusVisuals(true);
    }
    if ($('tvModeToggleBtn')) {
      $('tvModeToggleBtn').textContent = state.tvMode
        ? 'Режим Smart TV включён (крупные кнопки + пульт)'
        : 'Режим Smart TV (крупные кнопки для пульта)';
    }
  }
  if (state.tvMode) setSmartTvMode(true);

  // Bind TV OSD Buttons
  $('tvPlayPauseBtn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleTvPlayPause(); });
  $('tvRewindBtn')?.addEventListener('click', (e) => { e.stopPropagation(); seekTvRelative(-10); });
  $('tvForwardBtn')?.addEventListener('click', (e) => { e.stopPropagation(); seekTvRelative(10); });
  $('tvPrevEpBtn')?.addEventListener('click', (e) => { e.stopPropagation(); switchTvEpisode(-1); });
  $('tvNextEpBtn')?.addEventListener('click', (e) => { e.stopPropagation(); switchTvEpisode(1); });
  $('tvMuteBtn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleTvMute(); });
  // Active slider rail target for magnetic cursor lock during timeline/volume drag
  var activeCursorDragSliderEl = null;
  // Bulletproof pointer-captured inline volume slider + mouse wheel inside OSD
  const tvVolSlider = $('tvVolumeSlider');
  const tvVolTrack = $('tvVolumeTrack');
  const tvVolControl = $('tvVolumeControl');
  if (tvVolSlider && tvVolTrack) {
    let draggingVol = false;
    let lastVolHudAt = 0;
    const applyVolumeFromClientX = (clientX, forceHud = false) => {
      const rect = tvVolTrack.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const now = Date.now();
      const showHud = forceHud || (now - lastVolHudAt > 90);
      if (showHud) lastVolHudAt = now;
      wakeTvOsd(false);
      setLocalVolume(ratio, false, { precise: true, silentHud: !showHud });
    };
    const onVolWindowMove = (e) => {
      if (!draggingVol) return;
      e.preventDefault();
      applyVolumeFromClientX(e.clientX, false);
    };
    const endVolDrag = (e) => {
      if (!draggingVol) return;
      draggingVol = false;
      activeCursorDragSliderEl = null;
      tvVolControl?.classList.remove('is-dragging');
      window.removeEventListener('pointermove', onVolWindowMove);
      window.removeEventListener('pointerup', endVolDrag);
      window.removeEventListener('pointercancel', endVolDrag);
      try { tvVolSlider.releasePointerCapture(e.pointerId); } catch {}
      applyVolumeFromClientX(e.clientX, true);
    };
    tvVolSlider.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      draggingVol = true;
      activeCursorDragSliderEl = tvVolTrack;
      tvVolControl?.classList.add('is-dragging');
      try { tvVolSlider.setPointerCapture(e.pointerId); } catch {}
      window.addEventListener('pointermove', onVolWindowMove);
      window.addEventListener('pointerup', endVolDrag);
      window.addEventListener('pointercancel', endVolDrag);
      applyVolumeFromClientX(e.clientX, true);
    });
    tvVolSlider.addEventListener('click', (e) => { e.stopPropagation(); });
  }
  tvVolControl?.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    wakeTvOsd();
    const step = e.deltaY < 0 ? 0.05 : -0.05;
    const base = mainVideo.muted ? 0 : currentVolumeMultiplier;
    setLocalVolume(Math.max(0, Math.min(1, base + step)), false, { precise: true });
  }, { passive: false });
  $('tvCinemaBtn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleTvCinemaMode(); });
  $('tvFullscreenBtn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleTvFullscreen(); });
  $('tvFsExitBtn')?.addEventListener('click', (e) => { e.stopPropagation(); toggleTvFullscreen(); });
  $('tvFsChatBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const nextOpen = !document.body.classList.contains('fs-chat-open');
    document.body.classList.toggle('fs-chat-open', nextOpen);
    $('tvFsChatBtn')?.classList.toggle('active', nextOpen);
    if (nextOpen && typeof setMobileRoomTab === 'function') {
      setMobileRoomTab('chat');
    }
    wakeTvOsd(false);
    requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
  });
  $('tvSourceBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setMobileRoomTab('z01');
    const panel = $('z01Panel');
    if (panel) {
      panel.classList.remove('hidden');
      panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const firstBtn = panel.querySelector('button');
      if (firstBtn) firstBtn.focus();
    }
  });

  // Timeline click/scrub
  // ================= DRAG-SCRUBBING TIMELINE + LIVE VIDEO FRAME PREVIEW =================
  var isTimelineScrubbing = false;
  let timelineScrubTarget = 0;
  let timelinePreviewVideo = null;
  let timelinePreviewHls = null;
  let timelinePreviewKey = '';
  let timelinePreviewSeekTimer = null;
  let timelinePreviewSeeking = false;
  let timelinePreviewPendingSec = -1;
  const timelinePreviewCache = new Map(); // bucketSec -> ImageBitmap / HTMLCanvasElement

  function resetTimelinePreviewEngine(keepVisible = false) {
    clearTimeout(timelinePreviewSeekTimer);
    timelinePreviewSeekTimer = null;
    timelinePreviewSeeking = false;
    timelinePreviewPendingSec = -1;
    timelinePreviewKey = '';
    timelinePreviewCache.clear();
    if (timelinePreviewHls) {
      try { timelinePreviewHls.destroy(); } catch {}
      timelinePreviewHls = null;
    }
    if (timelinePreviewVideo) {
      try {
        timelinePreviewVideo.pause();
        timelinePreviewVideo.removeAttribute('src');
        timelinePreviewVideo.load();
      } catch {}
    }
    const prevEl = $('tvTimelinePreview');
    if (prevEl) {
      prevEl.classList.remove('has-frame');
      if (!keepVisible) prevEl.classList.remove('visible');
    }
  }

  function ensureTimelinePreviewSource() {
    const media = state.room?.media;
    if (media && (media.streamType === 'youtube' || media.youtubeId)) return false;
    const hlsActiveUrl = state.hls && typeof state.hls.url === 'string' ? state.hls.url : '';
    const liveSrc = (mainVideo && mainVideo.currentSrc && !mainVideo.currentSrc.startsWith('blob:')) ? mainVideo.currentSrc : '';
    const url = hlsActiveUrl || pickStreamUrl(media) || liveSrc;
    if (!url) return false;
    if (timelinePreviewKey === url && timelinePreviewVideo) return true;

    resetTimelinePreviewEngine(true);
    timelinePreviewKey = url;

    if (!timelinePreviewVideo) {
      const pv = document.createElement('video');
      pv.muted = true;
      pv.playsInline = true;
      pv.preload = 'metadata';
      pv.crossOrigin = 'anonymous';
      pv.addEventListener('seeked', () => {
        timelinePreviewSeeking = false;
        const canvas = $('tvTimelinePreviewCanvas');
        const prevEl = $('tvTimelinePreview');
        if (canvas && pv.videoWidth > 0 && pv.videoHeight > 0) {
          const ctx = canvas.getContext('2d', { alpha: false });
          if (ctx) {
            try {
              ctx.drawImage(pv, 0, 0, canvas.width, canvas.height);
              if (prevEl) prevEl.classList.add('has-frame');
              const bucket = Math.floor((pv.currentTime || 0) / 5);
              if (timelinePreviewCache.size >= 60) {
                timelinePreviewCache.delete(timelinePreviewCache.keys().next().value);
              }
              const snap = document.createElement('canvas');
              snap.width = canvas.width;
              snap.height = canvas.height;
              const sctx = snap.getContext('2d', { alpha: false });
              if (sctx) {
                sctx.drawImage(canvas, 0, 0);
                timelinePreviewCache.set(bucket, snap);
              }
            } catch {}
          }
        }
        if (timelinePreviewPendingSec >= 0) {
          const nextSec = timelinePreviewPendingSec;
          timelinePreviewPendingSec = -1;
          seekTimelinePreviewNow(nextSec);
        }
      });
      timelinePreviewVideo = pv;
    }

    const isHls = (media && media.streamType === 'hls') || Boolean(hlsActiveUrl) || /\.m3u8?(\?|$)|\/manifests\/|manifest\.php/i.test(url);
    const isSameOrigin = url.startsWith('/') || url.startsWith(window.location.origin);
    if (isSameOrigin) timelinePreviewVideo.setAttribute('crossorigin', 'anonymous');
    else timelinePreviewVideo.removeAttribute('crossorigin');

    if (isHls && window.Hls && window.Hls.isSupported()) {
      const phls = new window.Hls({
        enableWorker: true,
        autoStartLoad: false,
        maxBufferLength: 2,
        maxMaxBufferLength: 4,
        backBufferLength: 0,
        startLevel: 0 // lowest resolution level for instant lightweight thumbnails!
      });
      phls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (timelinePreviewPendingSec >= 0) {
          const nextSec = timelinePreviewPendingSec;
          timelinePreviewPendingSec = -1;
          seekTimelinePreviewNow(nextSec);
        }
      });
      phls.loadSource(url);
      phls.attachMedia(timelinePreviewVideo);
      timelinePreviewHls = phls;
    } else {
      timelinePreviewVideo.src = url;
      timelinePreviewVideo.addEventListener('loadedmetadata', () => {
        if (timelinePreviewPendingSec >= 0) {
          const nextSec = timelinePreviewPendingSec;
          timelinePreviewPendingSec = -1;
          seekTimelinePreviewNow(nextSec);
        }
      }, { once: true });
      try { timelinePreviewVideo.load(); } catch {}
    }
    return true;
  }

  function seekTimelinePreviewNow(targetSec) {
    if (!timelinePreviewVideo || !isFinite(targetSec)) return;
    if (timelinePreviewHls) {
      if (!timelinePreviewHls.levels || !timelinePreviewHls.levels.length) {
        timelinePreviewPendingSec = targetSec;
        return;
      }
      try { timelinePreviewHls.startLoad(Math.max(0, targetSec)); } catch {}
    } else if (timelinePreviewVideo.readyState < 1) {
      timelinePreviewPendingSec = targetSec;
      return;
    }
    if (timelinePreviewSeeking) {
      timelinePreviewPendingSec = targetSec;
      return;
    }
    timelinePreviewSeeking = true;
    try {
      timelinePreviewVideo.currentTime = Math.max(0, targetSec);
    } catch {
      timelinePreviewSeeking = false;
    }
  }

  function requestTimelineFramePreview(targetSec) {
    const prevEl = $('tvTimelinePreview');
    const canvas = $('tvTimelinePreviewCanvas');
    if (!prevEl || !canvas) return;

    // 1. Instant 0ms cache hit if user already hovered near this timestamp!
    const bucket = Math.floor(targetSec / 5);
    const cached = timelinePreviewCache.get(bucket);
    if (cached) {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (ctx) {
        ctx.drawImage(cached, 0, 0);
        prevEl.classList.add('has-frame');
      }
      return;
    }

    // 2. If hovering within ±2s of current live playback position, snapshot mainVideo immediately (0 bytes!)
    if (mainVideo && mainVideo.readyState >= 2 && Math.abs((mainVideo.currentTime || 0) - targetSec) <= 2.5) {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (ctx) {
        try {
          ctx.drawImage(mainVideo, 0, 0, canvas.width, canvas.height);
          prevEl.classList.add('has-frame');
          return;
        } catch {}
      }
    }

    // 3. Debounced lightweight hidden preview seek
    if (!ensureTimelinePreviewSource()) return;
    clearTimeout(timelinePreviewSeekTimer);
    timelinePreviewSeekTimer = setTimeout(() => {
      timelinePreviewSeekTimer = null;
      seekTimelinePreviewNow(targetSec);
    }, 150);
  }

  (function initTimelineScrubAndPreview() {
    const bar = $('tvTimelineBar');
    if (!bar) return;

    function calcTimelineRatio(clientX) {
      const rect = bar.getBoundingClientRect();
      if (!rect.width) return { ratio: 0, px: 0, width: 0 };
      const px = Math.max(0, Math.min(rect.width, clientX - rect.left));
      return { ratio: px / rect.width, px, width: rect.width };
    }

    function updatePreviewPopup(clientX) {
      const dur = mainVideo.duration;
      if (!dur || !isFinite(dur) || dur <= 0) return null;
      const { ratio, px, width } = calcTimelineRatio(clientX);
      const targetSec = ratio * dur;
      const hoverEl = $('tvTimelineHover');
      if (hoverEl) hoverEl.style.width = `${(ratio * 100).toFixed(2)}%`;

      const prevEl = $('tvTimelinePreview');
      const timeEl = $('tvTimelinePreviewTime');
      if (prevEl && timeEl) {
        timeEl.textContent = formatTvTime(targetSec);
        const halfW = 84;
        const clampedPx = Math.max(halfW, Math.min(width - halfW, px));
        prevEl.style.left = `${clampedPx.toFixed(1)}px`;
        prevEl.classList.add('visible');
      }
      requestTimelineFramePreview(targetSec);
      return { ratio, targetSec };
    }

    function hidePreviewPopup() {
      const prevEl = $('tvTimelinePreview');
      const hoverEl = $('tvTimelineHover');
      if (prevEl) prevEl.classList.remove('visible');
      if (hoverEl) hoverEl.style.width = '0%';
      clearTimeout(timelinePreviewSeekTimer);
      timelinePreviewSeekTimer = null;
    }

    const onWindowDragMove = (e) => {
      if (!isTimelineScrubbing) return;
      const info = updatePreviewPopup(e.clientX);
      if (!info) return;
      e.preventDefault();
      timelineScrubTarget = info.targetSec;
      const pct = (info.ratio * 100).toFixed(2) + '%';
      if ($('tvTimelineFill')) $('tvTimelineFill').style.width = pct;
      if ($('tvTimelineThumb')) $('tvTimelineThumb').style.left = pct;
      if ($('tvTimeCurrent')) $('tvTimeCurrent').textContent = formatTvTime(info.targetSec);
      wakeTvOsd(false);
    };

    const finishScrub = (e) => {
      if (!isTimelineScrubbing) return;
      isTimelineScrubbing = false;
      activeCursorDragSliderEl = null;
      bar.classList.remove('is-scrubbing');
      window.removeEventListener('pointermove', onWindowDragMove);
      window.removeEventListener('pointerup', finishScrub);
      window.removeEventListener('pointercancel', finishScrub);
      try { bar.releasePointerCapture(e.pointerId); } catch {}
      const dur = mainVideo.duration;
      if (dur && isFinite(dur) && dur > 0) {
        const info = calcTimelineRatio(e.clientX);
        const prevTime = mainVideo.currentTime || 0;
        const target = Math.max(0, Math.min(dur - 0.2, isFinite(info.ratio) ? info.ratio * dur : timelineScrubTarget));
        try { mainVideo.currentTime = target; } catch {}
        showTvCenterFeedback(target < prevTime ? 'rew' : 'fwd', formatTvTime(target));
        updateTvOsdUi(true);
        emitPlayerSync('seek', { currentTime: target, playing: !mainVideo.paused });
      }
      if (!bar.matches(':hover')) hidePreviewPopup();
    };

    bar.addEventListener('pointermove', (e) => {
      if (isTimelineScrubbing) return;
      updatePreviewPopup(e.clientX);
    });

    bar.addEventListener('pointerleave', () => {
      if (!isTimelineScrubbing) hidePreviewPopup();
    });

    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      const dur = mainVideo.duration;
      if (!dur || !isFinite(dur) || dur <= 0) return;
      e.stopPropagation();
      e.preventDefault();
      isTimelineScrubbing = true;
      activeCursorDragSliderEl = bar;
      bar.classList.add('is-scrubbing');
      try { bar.setPointerCapture(e.pointerId); } catch {}
      window.addEventListener('pointermove', onWindowDragMove);
      window.addEventListener('pointerup', finishScrub);
      window.addEventListener('pointercancel', finishScrub);
      const info = updatePreviewPopup(e.clientX);
      if (info) {
        timelineScrubTarget = info.targetSec;
        const pct = (info.ratio * 100).toFixed(2) + '%';
        if ($('tvTimelineFill')) $('tvTimelineFill').style.width = pct;
        if ($('tvTimelineThumb')) $('tvTimelineThumb').style.left = pct;
        if ($('tvTimeCurrent')) $('tvTimeCurrent').textContent = formatTvTime(info.targetSec);
      }
      wakeTvOsd(false);
    });

    bar.addEventListener('click', (e) => e.stopPropagation());
  })();

  // Wake OSD on real pointer movement inside playerWrapper or fullscreen, and auto-hide smoothly when idle
  let lastOsdMoveAt = 0;
  let lastOsdX = -1;
  let lastOsdY = -1;
  const onPlayerPointerMove = (e) => {
    if (e && typeof e.clientX === 'number' && e.clientX === lastOsdX && e.clientY === lastOsdY) return;
    if (e && typeof e.clientX === 'number') {
      lastOsdX = e.clientX;
      lastOsdY = e.clientY;
    }
    const osd = $('tvPlayerOsd');
    const alreadyVisible = osd && !osd.classList.contains('hidden') && !osd.classList.contains('osd-faded');
    const now = Date.now();
    // Wake immediately when hidden; throttle timer resets to 220ms while already visible
    if (alreadyVisible && now - lastOsdMoveAt < 220) return;
    lastOsdMoveAt = now;
    wakeTvOsd(false);
  };
  $('playerWrapper')?.addEventListener('pointermove', onPlayerPointerMove, { passive: true });
  $('playerWrapper')?.addEventListener('mousemove', onPlayerPointerMove, { passive: true });
  $('playerWrapper')?.addEventListener('mouseenter', () => wakeTvOsd(false), { passive: true });
  $('playerWrapper')?.addEventListener('mouseleave', () => {
    osdPointerHovering = false;
    if (!mainVideo.paused && !state.tvMode) {
      clearTimeout(tvOsdHideTimer);
      tvOsdHideTimer = setTimeout(() => {
        if (!mainVideo.paused && !osdPointerHovering) hideTvOsdNow();
      }, 450);
    }
  });
  $('playerWrapper')?.addEventListener('touchstart', () => wakeTvOsd(false), { passive: true });

  // Video Fill-to-Screen / Black-Bar Crop toggle (#tvZoomBtn) + YouTube-style 2-finger Pinch-to-Zoom
  let videoFillCrop = false;
  function setVideoFillCrop(enabled, showHud = true) {
    videoFillCrop = Boolean(enabled);
    const wrap = $('playerWrapper');
    const btn = $('tvZoomBtn');
    if (wrap) wrap.classList.toggle('video-fill-crop', videoFillCrop);
    if (btn) {
      btn.classList.toggle('active', videoFillCrop);
      btn.setAttribute('aria-pressed', videoFillCrop ? 'true' : 'false');
    }
    if (showHud && typeof showTvFeedback === 'function') {
      showTvFeedback(
        videoFillCrop ? 'Заполнить экран' : 'Оригинал',
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>'
      );
    }
  }
  $('tvZoomBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setVideoFillCrop(!videoFillCrop, true);
    wakeTvOsd(false);
  });
  (function initPlayerPinchZoom() {
    const wrap = $('playerWrapper');
    if (!wrap) return;
    let pinchStartDist = 0;
    let pinchHandled = false;
    const dist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
    wrap.addEventListener('touchstart', (e) => {
      if (e.touches && e.touches.length === 2) {
        pinchStartDist = dist(e.touches[0], e.touches[1]);
        pinchHandled = false;
      }
    }, { passive: true });
    wrap.addEventListener('touchmove', (e) => {
      if (!pinchStartDist || pinchHandled || !e.touches || e.touches.length !== 2) return;
      const cur = dist(e.touches[0], e.touches[1]);
      const ratio = cur / pinchStartDist;
      if (ratio >= 1.18 && !videoFillCrop) {
        pinchHandled = true;
        setVideoFillCrop(true, true);
      } else if (ratio <= 0.84 && videoFillCrop) {
        pinchHandled = true;
        setVideoFillCrop(false, true);
      }
    }, { passive: true });
    wrap.addEventListener('touchend', (e) => {
      if (!e.touches || e.touches.length < 2) {
        pinchStartDist = 0;
        pinchHandled = false;
      }
    }, { passive: true });
  })();
  $('tvPlayerOsd')?.addEventListener('mouseenter', () => {
    osdPointerHovering = true;
    wakeTvOsd(false);
  });
  $('tvPlayerOsd')?.addEventListener('mouseleave', () => {
    osdPointerHovering = false;
    wakeTvOsd(false);
  });

  // Global Room Cursor Auto-Hide: completely hides mouse cursor anywhere in the room after 2.2s of stillness during playback
  (function initRoomCursorAutoHide() {
    let cursorHideTimer = null;
    let cursorHidden = false;
    let lastRescheduleAt = 0;
    let lastX = -1;
    let lastY = -1;

    function canHideCursor() {
      if (state.currentView !== 'room' || state.tvMode) return false;
      if (!mainVideo || mainVideo.paused || mainVideo.ended || mainVideo.readyState < 2) return false;
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return false;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) {
        return false;
      }
      return true;
    }

    function showCursorAndReschedule(fromMove = false) {
      if (cursorHidden) {
        cursorHidden = false;
        document.body.classList.remove('cursor-hidden');
      }
      const now = Date.now();
      if (fromMove && cursorHideTimer && now - lastRescheduleAt < 260) return;
      lastRescheduleAt = now;
      clearTimeout(cursorHideTimer);
      cursorHideTimer = null;
      if (state.currentView === 'room' && !state.tvMode && mainVideo && !mainVideo.paused && !mainVideo.ended) {
        cursorHideTimer = setTimeout(() => {
          cursorHideTimer = null;
          if (canHideCursor()) {
            cursorHidden = true;
            document.body.classList.add('cursor-hidden');
          }
        }, 2200);
      }
    }

    document.addEventListener('pointermove', (e) => {
      if (state.currentView !== 'room') return;
      if (e.clientX === lastX && e.clientY === lastY) return;
      lastX = e.clientX;
      lastY = e.clientY;
      showCursorAndReschedule(true);
    }, { passive: true });

    document.addEventListener('mousedown', () => {
      if (state.currentView === 'room') showCursorAndReschedule();
    }, { passive: true });

    document.addEventListener('keydown', () => {
      if (state.currentView === 'room') showCursorAndReschedule();
    }, { passive: true });

    function revealCursorNow() {
      clearTimeout(cursorHideTimer);
      cursorHideTimer = null;
      if (cursorHidden) {
        cursorHidden = false;
        document.body.classList.remove('cursor-hidden');
      }
    }

    document.addEventListener('focusin', (e) => {
      if (state.currentView !== 'room') return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) {
        revealCursorNow();
      }
    });

    mainVideo.addEventListener('play', () => showCursorAndReschedule());
    mainVideo.addEventListener('playing', () => showCursorAndReschedule());
    mainVideo.addEventListener('pause', revealCursorNow);
    mainVideo.addEventListener('ended', revealCursorNow);
    mainVideo.addEventListener('emptied', revealCursorNow);
  })();
  mainVideo.addEventListener('pause', () => wakeTvOsd(false));
  mainVideo.addEventListener('play', () => wakeTvOsd(false));

  // On desktop (> 900px), native video controls are hidden so only the custom oulo OSD is shown:
  // single-click on video toggles Play/Pause, double-click toggles Fullscreen
  mainVideo.addEventListener('click', (e) => {
    if (window.innerWidth > 900) {
      e.preventDefault();
      toggleTvPlayPause();
    }
  });
  mainVideo.addEventListener('dblclick', (e) => {
    if (window.innerWidth > 900) {
      e.preventDefault();
      toggleTvFullscreen();
    }
  });
  window.addEventListener('resize', () => {
    if (state.loadedStreamKey) {
      mainVideo.controls = false;
      mainVideo.removeAttribute('controls');
    }
  });
  function toggleSmartTvOsd() {
    const isTv = !document.body.classList.contains('tv-mode');
    setSmartTvMode(isTv);
    if (isTv) {
      wakeTvOsd(true);
    } else {
      $('tvPlayerOsd')?.classList.add('hidden');
    }
  }

  document.querySelectorAll('.btn-toggle-tv-osd, #toggleTvOsdBtn').forEach(btn => {
    btn.addEventListener('click', toggleSmartTvOsd);
  });

  // Open TV Remote Control Modal Deck
  function openTvRemoteModalDeck() {
    if ($('tvRemoteMovieTitle')) {
      $('tvRemoteMovieTitle').textContent = state.room?.media?.title || state.room?.name || 'Управление видео на ТВ';
    }
    updateTvOsdUi();
    openModal('tvRemoteModal');
  }

  document.querySelectorAll('.btn-open-tv-remote, #openTvRemoteBtn').forEach(btn => {
    btn.addEventListener('click', openTvRemoteModalDeck);
  });

  // Room Options Deck helper buttons
  $('optionsInviteBtn')?.addEventListener('click', () => $('inviteFriendsModalBtn')?.click());
  $('optionsCopyLinkBtn')?.addEventListener('click', () => $('copyRoomCodeBtn')?.click());
  $('optionsLeaveRoomBtn')?.addEventListener('click', leaveRoom);

  document.querySelectorAll('[data-tv-cmd]').forEach(btn => {
    btn.addEventListener('click', () => {
      const cmd = btn.dataset.tvCmd;
      if (cmd === 'toggle_play') toggleTvPlayPause();
      else if (cmd === 'seek_-10') seekTvRelative(-10);
      else if (cmd === 'seek_+10') seekTvRelative(10);
      else if (cmd === 'seek_-30') seekTvRelative(-30);
      else if (cmd === 'seek_+30') seekTvRelative(30);
      else if (cmd === 'vol_up') adjustTvVolume(0.1, true);
      else if (cmd === 'vol_down') adjustTvVolume(-0.1, true);
      else if (cmd === 'toggle_mute') toggleTvMute(true);
      else if (cmd === 'prev_ep') switchTvEpisode(-1);
      else if (cmd === 'next_ep') switchTvEpisode(1);
      else if (cmd === 'toggle_tv_mode') {
        const nextTv = !state.tvMode;
        try { localStorage.setItem('oulo_tv_mode', nextTv ? 'true' : 'false'); } catch {}
        setSmartTvMode(nextTv);
        if (state.token && socket.connected) {
          socket.emit('auth:identify', { token: state.token, visible: !document.hidden, isTv: nextTv });
        }
      } else if (cmd === 'open_z01') {
        closeModal('tvRemoteModal');
        setMobileRoomTab('z01');
        const panel = $('z01Panel');
        if (panel) {
          panel.classList.remove('hidden');
          panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    });
  });

  // 2D Spatial D-Pad Navigation & Visual Focus Manager for Smart TV / MSX Remotes
  function isElemVisible(el) {
    if (!el || el.disabled || el.nodeType !== 1) return false;
    if (el.offsetWidth <= 4 || el.offsetHeight <= 4) return false;
    if (el.classList && el.classList.contains('hidden')) return false;
    if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
    let style;
    try { style = window.getComputedStyle(el); } catch { return false; }
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return true;
  }

  const tvFocusState = {
    el: null,
    lastContentEl: null,
    rafId: 0,
    settleTimer: 0
  };

  function getTvElementMeta(el) {
    const tr = (s) => (typeof window.ouloT === 'function' ? window.ouloT(s) : s);
    if (!el || el.nodeType !== 1) return { zone: tr('Каталог'), label: '' };

    let zone = tr('Каталог');
    if (el.closest('.modal-backdrop:not(.hidden)')) {
      const m = el.closest('.modal-backdrop:not(.hidden)');
      if (m && m.id === 'movieModal') zone = tr('Фильм');
      else if (m && m.id === 'settingsModal') zone = tr('Настройки');
      else if (m && m.id === 'authModal') zone = tr('Аккаунт');
      else if (m && m.id === 'tvRemoteModal') zone = tr('Пульт');
      else zone = tr('Окно');
    } else if (el.closest('.nav-rail, .bottom-nav')) {
      zone = tr('Меню');
    } else if (el.closest('.search-box')) {
      zone = tr('Поиск');
    } else if (el.closest('.topbar')) {
      zone = tr('Панель');
    } else if (el.closest('.category-bar, .cat-pills')) {
      zone = tr('Категории');
    } else if (el.closest('.continue-watching-section, .cw-track')) {
      zone = tr('Продолжить');
    } else if (el.closest('#tvPlayerOsd, .tv-player-osd')) {
      zone = tr('Плеер');
    } else if (el.closest('#z01Panel')) {
      zone = tr('Озвучка и серии');
    } else if (el.closest('.room-topbar')) {
      zone = tr('Комната');
    } else if (el.closest('.room-sidebar')) {
      zone = tr('Чат');
    } else if (el.closest('#viewRooms')) {
      zone = tr('Комнаты');
    } else if (el.closest('#viewFriends')) {
      zone = tr('Друзья');
    } else if (el.closest('#viewSaved')) {
      zone = tr('Закладки');
    } else if (el.closest('.hero-banner')) {
      zone = tr('Главное');
    }

    const clean = (txt) => String(txt || '').replace(/\s+/g, ' ').trim();
    let label = '';

    if (el.classList.contains('poster-card') || el.classList.contains('modal-sim-card')) {
      const t = clean(el.querySelector('.poster-title, .modal-sim-title')?.textContent);
      const y = clean(el.querySelector('.poster-year, .modal-sim-year')?.textContent);
      label = y ? `${t} (${y})` : t;
    } else if (el.classList.contains('cw-card')) {
      const t = clean(el.querySelector('.cw-title')?.textContent);
      const ep = clean(el.querySelector('.cw-sub, .cw-meta')?.textContent);
      label = ep ? `${t} · ${ep}` : t;
    } else if (el.classList.contains('room-card')) {
      label = clean(el.querySelector('.room-name, .room-card-title')?.textContent);
    } else if (el.matches && el.matches('label.switch-ui')) {
      const cb = el.querySelector('input[type="checkbox"]');
      const row = el.closest('.settings-row, .switch-row, .fx-toggle-row, .room-setting-row, div');
      const rowTitle = clean(row?.querySelector('strong, .setting-title, .settings-label, span:not(.slider)')?.textContent);
      const stateTxt = cb && cb.checked ? tr('Вкл') : tr('Выкл');
      label = rowTitle ? `${rowTitle}: ${stateTxt}` : stateTxt;
    } else if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      label = clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || tr('Поле ввода'));
    }

    if (!label) {
      label = clean(
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.dataset?.tvLabel ||
        el.textContent
      );
    }
    if (label.length > 56) label = label.slice(0, 55) + '…';
    return { zone, label: label || zone };
  }

  function hideTvFocusVisuals(clearClass = false) {
    const box = $('tvFocusBox');
    const hud = $('tvFocusHud');
    if (box) box.classList.remove('is-visible');
    if (hud) hud.classList.remove('is-visible');
    if (clearClass && tvFocusState.el) {
      try { tvFocusState.el.classList.remove('tv-focused'); } catch {}
      tvFocusState.el = null;
    }
  }

  function syncTvFocusBox(targetEl) {
    const box = $('tvFocusBox');
    const hud = $('tvFocusHud');
    if (!state.tvMode) {
      hideTvFocusVisuals(false);
      return;
    }
    // Hide focus frame & bottom HUD when watching video with OSD hidden
    const osd = $('tvPlayerOsd');
    const osdHidden = osd && (osd.classList.contains('hidden') || osd.classList.contains('osd-faded'));
    const hasOpenModal = document.querySelectorAll('.modal-backdrop:not(.hidden)').length > 0;
    if (!hasOpenModal && state.currentView === 'room' && state.tvCinemaMode && osdHidden) {
      hideTvFocusVisuals(false);
      return;
    }

    const el = targetEl || tvFocusState.el || document.activeElement;
    if (!el || el === document.body || el === document.documentElement || !isElemVisible(el)) {
      if (box) box.classList.remove('is-visible');
      return;
    }

    // For movie cards, hug the poster artwork tightly (clean cinema style without empty box around title text)
    let visualEl = el;
    if (el.classList.contains('poster-card') || el.classList.contains('modal-sim-card')) {
      const art = el.querySelector('.poster-art, .modal-sim-art');
      if (art && isElemVisible(art)) visualEl = art;
    } else if (el.classList.contains('cw-card')) {
      const thumb = el.querySelector('.cw-thumb, .cw-poster');
      if (thumb && isElemVisible(thumb)) visualEl = thumb;
    }

    const r = visualEl.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    if (r.bottom < -4 || r.top > vh + 4 || r.right < -4 || r.left > vw + 4) {
      if (box) box.classList.remove('is-visible');
      return;
    }

    const isCompactTab = el.classList.contains('nav-item') || el.classList.contains('cat-pill') || el.classList.contains('side-tab') || el.classList.contains('bnav-item');
    const pad = isCompactTab ? 0 : (el.classList.contains('tv-timeline-bar') ? 2 : 2);
    const left = Math.max(2, Math.round(r.left - pad));
    const top = Math.max(2, Math.round(r.top - pad));
    const width = Math.min(vw - left - 2, Math.round(r.width + pad * 2));
    const height = Math.min(vh - top - 2, Math.round(r.height + pad * 2));

    let rad = 12;
    try {
      const br = parseFloat(window.getComputedStyle(visualEl).borderRadius);
      if (!isNaN(br)) rad = Math.min(999, Math.max(6, Math.round(br + pad)));
    } catch {}

    if (box) {
      box.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      box.style.width = `${Math.max(16, width)}px`;
      box.style.height = `${Math.max(16, height)}px`;
      box.style.borderRadius = `${rad}px`;
      box.classList.add('is-visible');
    }

    if (hud) {
      const meta = getTvElementMeta(el);
      const zoneEl = $('tvFocusHudZone');
      const labelEl = $('tvFocusHudLabel');
      const keysEl = $('tvFocusHudKeys');
      if (zoneEl) zoneEl.textContent = meta.zone;
      if (labelEl) labelEl.textContent = meta.label;
      if (keysEl) {
        const tr = (s) => (typeof window.ouloT === 'function' ? window.ouloT(s) : s);
        if (el.id === 'tvTimelineBar') {
          keysEl.innerHTML = `<span class="tv-hud-key"><kbd>◄►</kbd> ${tr('Перемотка')}</span><span class="tv-hud-key"><kbd>▲▼</kbd> ${tr('Меню')}</span><span class="tv-hud-key"><kbd>OK</kbd> ${tr('Пауза')}</span>`;
        } else if (el.id === 'tvMuteBtn' || el.id === 'tvVolumeSlider') {
          keysEl.innerHTML = `<span class="tv-hud-key"><kbd>▲▼</kbd> ${tr('Громкость')}</span><span class="tv-hud-key"><kbd>◄►</kbd> ${tr('Кнопки')}</span><span class="tv-hud-key"><kbd>OK</kbd> ${tr('Звук')}</span>`;
        } else if (el.closest('#tvPlayerOsd')) {
          keysEl.innerHTML = `<span class="tv-hud-key"><kbd>▲▼◄►</kbd> ${tr('Меню')}</span><span class="tv-hud-key"><kbd>OK</kbd> ${tr('Нажать')}</span><span class="tv-hud-key"><kbd>Назад</kbd> ${tr('Скрыть')}</span>`;
        } else {
          keysEl.innerHTML = `<span class="tv-hud-key"><kbd>▲▼◄►</kbd> ${tr('Выбор')}</span><span class="tv-hud-key"><kbd>OK</kbd> ${tr('Открыть')}</span><span class="tv-hud-key"><kbd>${tr('Назад')}</kbd></span>`;
        }
      }
      hud.classList.add('is-visible');
    }
  }

  function scheduleTvFocusBoxSync() {
    if (!state.tvMode) return;
    if (tvFocusState.rafId) return;
    tvFocusState.rafId = requestAnimationFrame(() => {
      tvFocusState.rafId = 0;
      syncTvFocusBox(tvFocusState.el || document.activeElement);
    });
  }

  function scrollIntoViewSafe(el) {
    if (!el || typeof el.scrollIntoView !== 'function') return;
    if (!state.tvMode) {
      try {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      } catch {
        try { el.scrollIntoView(false); } catch {}
      }
      return;
    }

    // Smart TV Centered Scroll: keeps focused card comfortably visible below fixed .topbar and above bottom #tvFocusHud
    const hudReserveBottom = 98;
    const topReserve = 92;
    const isTopOfPageEl = !!(el.closest('.hero-banner, .page-header, .room-topbar'));
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      let st;
      try { st = window.getComputedStyle(p); } catch { st = null; }
      if (st) {
        const canScrollX = (st.overflowX === 'auto' || st.overflowX === 'scroll') && p.scrollWidth > p.clientWidth + 4;
        const canScrollY = (st.overflowY === 'auto' || st.overflowY === 'scroll') && p.scrollHeight > p.clientHeight + 4;
        if (canScrollX || canScrollY) {
          const pr = p.getBoundingClientRect();
          const er = el.getBoundingClientRect();
          if (canScrollX) {
            const marginX = Math.min(72, pr.width * 0.16);
            if (er.left < pr.left + marginX) {
              p.scrollLeft -= (pr.left + marginX - er.left);
            } else if (er.right > pr.right - marginX) {
              p.scrollLeft += (er.right - (pr.right - marginX));
            }
          }
          if (canScrollY) {
            if (isTopOfPageEl && p.classList && p.classList.contains('view-page')) {
              p.scrollTop = 0;
            } else {
              const safeTop = Math.max(pr.top + 30, topReserve);
              const safeBottom = Math.min(pr.bottom - 28, window.innerHeight - hudReserveBottom);
              if (er.top < safeTop) {
                p.scrollTop = Math.max(0, p.scrollTop - (safeTop - er.top + 32));
              } else if (er.bottom > safeBottom) {
                p.scrollTop += (er.bottom - safeBottom + 32);
              }
            }
          }
        }
      }
      p = p.parentElement;
    }

    // Window vertical scroll fallback
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || 720;
    if (isTopOfPageEl && window.scrollY > 0) {
      window.scrollTo(0, 0);
    } else if (rect.top < topReserve) {
      window.scrollBy(0, Math.round(rect.top - Math.max(topReserve + 20, vh * 0.22)));
    } else if (rect.bottom > vh - hudReserveBottom) {
      window.scrollBy(0, Math.round(rect.bottom - (vh - hudReserveBottom - 26)));
    }
  }

  function setTvFocusedElement(el, opts = {}) {
    if (!el || !isElemVisible(el)) return false;

    const nativeTag = (el.tagName || '').toUpperCase();
    if (nativeTag !== 'BUTTON' && nativeTag !== 'A' && nativeTag !== 'INPUT' && nativeTag !== 'SELECT' && nativeTag !== 'TEXTAREA') {
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
    }

    if (tvFocusState.el && tvFocusState.el !== el) {
      try { tvFocusState.el.classList.remove('tv-focused'); } catch {}
    }
    tvFocusState.el = el;
    if (state.tvMode) {
      el.classList.add('tv-focused');
      if (!el.closest('.nav-rail, .bottom-nav, .modal-backdrop')) {
        tvFocusState.lastContentEl = el;
      }
    }

    try {
      el.focus({ preventScroll: true });
    } catch {
      try { el.focus(); } catch {}
    }

    if (opts.scroll !== false) {
      scrollIntoViewSafe(el);
    }
    if (state.tvMode) {
      syncTvFocusBox(el);
      clearTimeout(tvFocusState.settleTimer);
      clearTimeout(tvFocusState.settleTimer2);
      tvFocusState.settleTimer = setTimeout(() => syncTvFocusBox(el), 130);
      tvFocusState.settleTimer2 = setTimeout(() => syncTvFocusBox(el), 390);
    }
    return true;
  }

  function ensureTvFocus(preferredSelectors) {
    if (!state.tvMode) return false;
    const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
    if (openModals.length > 0) {
      const topModal = openModals[openModals.length - 1];
      const cur = document.activeElement;
      if (cur && topModal.contains(cur) && isElemVisible(cur)) {
        setTvFocusedElement(cur, { scroll: false });
        return true;
      }
      const fallback = topModal.querySelector('.btn.primary:not([disabled]), button:not(.modal-close):not([disabled]), input:not([type="hidden"]):not([disabled]), .modal-close');
      if (fallback && isElemVisible(fallback)) {
        return setTvFocusedElement(fallback, { scroll: true });
      }
    }

    if (Array.isArray(preferredSelectors)) {
      for (const sel of preferredSelectors) {
        const el = document.querySelector(sel);
        if (el && isElemVisible(el)) return setTvFocusedElement(el, { scroll: false });
      }
    }

    const items = getFocusableElements();
    if (!items.length) return false;
    const primary = items.find(el =>
      el.classList.contains('poster-card') ||
      el.classList.contains('cw-card') ||
      el.classList.contains('room-card') ||
      el.id === 'heroWatchPartyBtn'
    ) || items[0];
    return setTvFocusedElement(primary, { scroll: false });
  }

  function scheduleTvAutoFocus(viewName, opts = {}) {
    if (!state.tvMode) return;
    setTimeout(() => {
      if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
      const selMap = {
        explore: ['#catalogGrid .poster-card', '.cw-card', '#heroWatchPartyBtn', '.cat-pill'],
        rooms: ['#publicRoomsList .room-card', '#openCreateRoomBtn', '#joinByCodeBtn'],
        saved: ['#savedGrid .poster-card', '.nav-item.active'],
        friends: ['#friendsList .user-row', '#friendSearchInput', '.nav-item.active'],
        notifications: ['#notificationsFeed .notif-cta-btn', '#notifFilterBar .notif-filter-tab', '.nav-item.active'],
        room: ['#tvPlayPauseBtn', '#z01Panel button', '#leaveRoomBtn']
      };
      const cur = document.activeElement;
      // When switching views via click/OK, move focus right into the view content
      if (opts.fromViewSwitch || !cur || cur === document.body || !isElemVisible(cur)) {
        ensureTvFocus(selMap[viewName] || selMap.explore);
      } else {
        syncTvFocusBox(cur);
      }
      // Second settle pass after async hero logo/backdrop images finish sizing so #tvFocusBox never drifts
      setTimeout(() => {
        if (state.tvMode) syncTvFocusBox(tvFocusState.el || document.activeElement);
      }, 360);
    }, 90);
  }

  // Keep #tvFocusBox & .tv-focused synced across any focus change, scroll, or resize
  document.addEventListener('focusin', (e) => {
    if (!state.tvMode) return;
    const t = e.target;
    if (!t || t === document.body || t === document.documentElement) return;
    if (tvFocusState.el && tvFocusState.el !== t) {
      try { tvFocusState.el.classList.remove('tv-focused'); } catch {}
    }
    tvFocusState.el = t;
    t.classList.add('tv-focused');
    if (!t.closest('.nav-rail, .bottom-nav, .modal-backdrop')) {
      tvFocusState.lastContentEl = t;
    }
    scheduleTvFocusBoxSync();
  }, true);

  window.addEventListener('scroll', scheduleTvFocusBoxSync, { capture: true, passive: true });
  window.addEventListener('resize', scheduleTvFocusBoxSync, { passive: true });
  document.addEventListener('animationend', (e) => {
    if (state.tvMode && e.target && e.target.closest && e.target.closest('.modal-backdrop')) {
      scheduleTvFocusBoxSync();
    }
  }, true);

  // ================= LG MAGIC REMOTE / SMART TV AIR-MOUSE POINTER SUPPORT =================
  // Fixes 4 real LG webOS Magic Remote issues:
  // 1) Hover follows Magic Remote pointer so OK/Enter/Wheel-Click ALWAYS hits the hovered card/button
  // 2) Prevents native mousedown focus-scroll from jumping clipped bottom cards out from under the cursor
  // 3) Jitter-tolerant click fallback (<=56px hand shake while pressing the Magic Remote scroll wheel)
  // 4) Listens to official webOS `cursorStateChange` event (Pointer mode <-> 5-Way D-Pad mode)
  (function initMagicRemoteSupport() {
    const MAGIC_INTERACTIVE_SEL = [
      '.poster-card', '.cw-card', '.modal-sim-card', '.room-card',
      '.cat-pill', '.nav-item', '.bnav-item', '.side-tab', '.m-rtab',
      '.tv-ctrl-btn', '.z01-seg', '.z01-seg-btn', '.z01-opt', '.ep-btn',
      '.cinema-preset-pill', '.user-row', '.pro-nav-pill', '.user-chip',
      '.lang-btn', '.lang-card', '.accent-theme-btn', '.proxy-opt-btn',
      '.pfolder-tab', '.saved-tab-btn', '.notif-filter-tab', '.notif-cta-btn',
      '.brand', 'label.switch-ui', 'button:not(:disabled)', 'a[href]', '[role="button"]'
    ].join(', ');

    function findMagicTarget(node) {
      if (!node || node.nodeType !== 1) return null;
      const el = node.closest ? node.closest(MAGIC_INTERACTIVE_SEL) : null;
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
      if (!isElemVisible(el)) return null;
      const osd = el.closest('#tvPlayerOsd');
      if (osd && osd.classList.contains('osd-faded')) return null;
      return el;
    }

    let lastHoverSyncAt = 0;
    let lastHoveredEl = null;

    document.addEventListener('mousemove', (e) => {
      if (!state.tvMode) return;
      const now = Date.now();
      if (now - lastHoverSyncAt < 45) return;
      lastHoverSyncAt = now;
      const target = findMagicTarget(e.target);
      if (!target || target === lastHoveredEl) return;
      lastHoveredEl = target;
      if (tvFocusState.el !== target) {
        if (tvFocusState.el) {
          try { tvFocusState.el.classList.remove('tv-focused'); } catch {}
        }
        tvFocusState.el = target;
        target.classList.add('tv-focused');
        try {
          if (document.activeElement && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
            target.focus({ preventScroll: true });
          }
        } catch {}
        syncTvFocusBox(target);
      }
    }, { passive: true });

    let pressState = null;

    document.addEventListener('mousedown', (e) => {
      if (!state.tvMode || e.button !== 0) return;
      const rawTag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
      if (rawTag === 'INPUT' || rawTag === 'TEXTAREA' || rawTag === 'SELECT' || rawTag === 'OPTION') {
        pressState = null;
        return;
      }
      if (e.target && e.target.closest && e.target.closest('#tvTimelineBar, #tvVolumeSlider, .tv-vol-slider-wrap')) {
        pressState = null;
        return;
      }
      const target = findMagicTarget(e.target);
      if (!target) {
        pressState = null;
        return;
      }
      // Prevent native focus-scroll on mousedown so partially-clipped cards NEVER jump away before mouseup!
      e.preventDefault();
      if (tvFocusState.el && tvFocusState.el !== target) {
        try { tvFocusState.el.classList.remove('tv-focused'); } catch {}
      }
      tvFocusState.el = target;
      target.classList.add('tv-focused');
      try { target.focus({ preventScroll: true }); } catch {}
      syncTvFocusBox(target);

      pressState = {
        el: target,
        x: e.clientX,
        y: e.clientY,
        ts: Date.now(),
        clicked: false
      };
    }, true);

    document.addEventListener('click', (e) => {
      if (!state.tvMode || !pressState) return;
      if (pressState.el === e.target || (pressState.el.contains && pressState.el.contains(e.target)) || (e.target && e.target.closest && findMagicTarget(e.target) === pressState.el)) {
        pressState.clicked = true;
      }
    }, true);

    document.addEventListener('mouseup', (e) => {
      if (!state.tvMode || e.button !== 0 || !pressState) return;
      const st = pressState;
      pressState = null;
      const dt = Date.now() - st.ts;
      const dist = Math.hypot((e.clientX || 0) - st.x, (e.clientY || 0) - st.y);
      if (dt > 850 || dist > 56) return;
      // Wait 35ms for native click; if LG Magic Remote mid-air gyro jitter canceled native click, fire it cleanly!
      setTimeout(() => {
        if (st.clicked) return;
        if (!st.el || !document.body.contains(st.el) || !isElemVisible(st.el)) return;
        st.clicked = true;
        if (st.el.matches && st.el.matches('label.switch-ui')) {
          const cb = st.el.querySelector('input[type="checkbox"]');
          if (cb) { cb.click(); return; }
        }
        st.el.click();
      }, 35);
    }, true);

    // Official LG webOS Magic Remote event when switching between Pointer and 5-Way D-Pad modes
    document.addEventListener('cursorStateChange', (e) => {
      if (!state.tvMode) return;
      const vis = !!(e && e.detail && e.detail.visibility);
      document.body.classList.toggle('webos-cursor-visible', vis);
      if (!vis && typeof ensureTvFocus === 'function') {
        setTimeout(() => ensureTvFocus(), 40);
      }
    });
  })();

  function getFocusableElements() {
    const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
    if (openModals.length > 0) {
      const topModal = openModals[openModals.length - 1];
      if (state.tvMode) {
        topModal.querySelectorAll('label.switch-ui, .modal-sim-card, .cinema-preset-pill').forEach(el => {
          if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
        });
      }
      return Array.from(topModal.querySelectorAll('button, [href], input:not([type="hidden"]):not([type="checkbox"]), select, textarea, label.switch-ui, .modal-sim-card, .cinema-preset-pill, [tabindex]:not([tabindex="-1"])')).filter(isElemVisible);
    }
    const selector = '.poster-card, .cw-card, .room-card, .cat-pill, .ep-btn, .z01-seg, .z01-seg-btn, .z01-opt, .tv-ctrl-btn, .tv-timeline-bar, .nav-item, .bnav-item, .side-tab, .cinema-preset-pill, .user-row, label.switch-ui, button, input:not([type="hidden"]):not([type="checkbox"])';
    // Scope strictly to active/visible UI containers (avoids scanning hidden views & closed modals on every D-pad click!)
    const roots = [
      $('mainTopbar'),
      document.querySelector('.nav-rail'),
      document.querySelector('.bottom-nav'),
      document.querySelector('.view-page.active')
    ];
    const out = [];
    const seen = new Set();
    for (let ri = 0; ri < roots.length; ri++) {
      const root = roots[ri];
      if (!root) continue;
      const list = root.querySelectorAll(selector);
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isElemVisible(el)) continue;
        if (state.tvMode && (el.classList.contains('hero-peek') || el.classList.contains('hero-dot') || el.classList.contains('hero-arrow-btn'))) continue;
        const osd = el.closest('#tvPlayerOsd');
        if (osd && osd.classList.contains('osd-faded')) continue;
        out.push(el);
      }
    }
    return out;
  }

  function moveSpatialDpadFocus(dir) {
    // Do NOT force tv-mode on desktop keyboard navigation — tv-mode is explicit only!
    const items = getFocusableElements();
    if (!items.length) return false;

    const cur = (document.activeElement && items.includes(document.activeElement))
      ? document.activeElement
      : (tvFocusState.el && items.includes(tvFocusState.el) ? tvFocusState.el : null);

    if (!cur) {
      const firstPoster = items.find(el =>
        el.classList.contains('poster-card') ||
        el.classList.contains('cw-card') ||
        el.classList.contains('room-card') ||
        el.id === 'heroWatchPartyBtn'
      ) || items[0];
      return setTvFocusedElement(firstPoster, { scroll: true });
    }

    const inModal = document.querySelectorAll('.modal-backdrop:not(.hidden)').length > 0;
    const curInNav = !inModal && !!cur.closest('.nav-rail');
    const curInTopbar = !inModal && !!cur.closest('.topbar');
    const curInView = !inModal && !curInNav && !curInTopbar;

    // Smart Zone Jump 1: Moving RIGHT out of left sidebar (.nav-rail) returns to last focused content item
    if (curInNav && dir === 'right') {
      if (tvFocusState.lastContentEl && items.includes(tvFocusState.lastContentEl) && isElemVisible(tvFocusState.lastContentEl)) {
        return setTvFocusedElement(tvFocusState.lastContentEl, { scroll: true });
      }
      const contentFirst = items.find(el =>
        !el.closest('.nav-rail') && !el.closest('.topbar') &&
        (el.classList.contains('poster-card') || el.classList.contains('cw-card') || el.classList.contains('room-card') || el.id === 'heroWatchPartyBtn')
      );
      if (contentFirst) return setTvFocusedElement(contentFirst, { scroll: true });
    }

    // Smart Zone Jump 1b: Moving DOWN out of .topbar (Search / Header) enters topmost visible content item in active view
    if (curInTopbar && dir === 'down') {
      const viewCandidates = items.filter(el => !el.closest('.topbar') && !el.closest('.nav-rail'));
      const onScreen = viewCandidates.filter(el => {
        const r = el.getBoundingClientRect();
        return r.bottom > 80 && r.top < (window.innerHeight || 720);
      });
      const pool = onScreen.length ? onScreen : viewCandidates;
      if (pool.length) {
        pool.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        return setTvFocusedElement(pool[0], { scroll: true });
      }
    }

    const curRect = cur.getBoundingClientRect();
    const cx = curRect.left + curRect.width / 2;
    const cy = curRect.top + curRect.height / 2;
    const isHoriz = dir === 'left' || dir === 'right';
    const curParent = cur.parentElement;

    let bestAlignedEl = null;
    let bestAlignedScore = Infinity;
    let bestFallbackEl = null;
    let bestFallbackScore = Infinity;

    for (const el of items) {
      if (el === cur) continue;
      // Strict zone isolation so fixed .topbar (Search!) NEVER hijacks Up/Left/Right while scrolling inside page content!
      if (curInNav && !isHoriz && !el.closest('.nav-rail')) continue;
      if (curInTopbar && isHoriz && !el.closest('.topbar')) continue;
      if (curInTopbar && dir === 'up') continue;
      if (curInView && (el.closest('.topbar') || el.closest('.nav-rail'))) continue;

      const r = el.getBoundingClientRect();
      const ex = r.left + r.width / 2;
      const ey = r.top + r.height / 2;
      const dx = ex - cx;
      const dy = ey - cy;

      if (dir === 'left' && !(ex < cx - 4 && r.left < curRect.left - 2)) continue;
      if (dir === 'right' && !(ex > cx + 4 && r.right > curRect.right + 2)) continue;
      if (dir === 'up' && !(ey < cy - 4 && r.top < curRect.top - 2)) continue;
      if (dir === 'down' && !(ey > cy + 4 && r.bottom > curRect.bottom + 2)) continue;

      // Orthogonal overlap & nearest-edge gap (W3C / Netflix TV Spatial Navigation)
      const overlap = isHoriz
        ? (Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top))
        : (Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left));

      let edgeGap = 0;
      if (dir === 'right') edgeGap = Math.max(0, r.left - curRect.right);
      else if (dir === 'left') edgeGap = Math.max(0, curRect.left - r.right);
      else if (dir === 'down') edgeGap = Math.max(0, r.top - curRect.bottom);
      else if (dir === 'up') edgeGap = Math.max(0, curRect.top - r.bottom);

      const crossCenterDist = isHoriz ? Math.abs(dy) : Math.abs(dx);
      const sameContainerBonus = (el.parentElement === curParent) ? -18 : 0;

      if (overlap > -8) {
        const score = edgeGap + crossCenterDist * 0.35 + sameContainerBonus;
        if (score < bestAlignedScore) {
          bestAlignedScore = score;
          bestAlignedEl = el;
        }
      } else {
        // Prevent horizontal arrows from wildly teleporting across unrelated vertical rows
        if (isHoriz && crossCenterDist > Math.max(curRect.height * 1.4, 140)) continue;
        // Prefer nearest edge on cross axis too
        const crossEdgeGap = isHoriz
          ? Math.max(0, Math.max(r.top - curRect.bottom, curRect.top - r.bottom))
          : Math.max(0, Math.max(r.left - curRect.right, curRect.left - r.right));
        const score = edgeGap * 1.35 + crossEdgeGap * 3.4 + crossCenterDist * 0.6 + sameContainerBonus;
        if (score < bestFallbackScore) {
          bestFallbackScore = score;
          bestFallbackEl = el;
        }
      }
    }

    const chosen = bestAlignedEl || bestFallbackEl;
    if (chosen) {
      return setTvFocusedElement(chosen, { scroll: true });
    }

    // Smart Zone Jump 2: Pressing LEFT at the left edge of main content enters .nav-rail cleanly!
    if (!inModal && !curInNav && dir === 'left') {
      const navItems = items.filter(el => el.closest('.nav-rail'));
      if (navItems.length > 0) {
        const activeNav = navItems.find(el => el.classList.contains('active')) || navItems[0];
        return setTvFocusedElement(activeNav, { scroll: true });
      }
    }

    // Smart Zone Jump 3 (LAST RESORT ONLY!): Pressing UP when ZERO content elements remain above inside .view-page or top of .nav-rail -> enter .topbar (Search / Language / Profile)!
    if ((curInView || curInNav) && dir === 'up') {
      const activeView = curInView ? cur.closest('.view-page') : null;
      if (activeView && activeView.scrollTop > 8) {
        activeView.scrollTop = 0;
        syncTvFocusBox(cur);
        return true;
      }
      const topbarItems = items.filter(el => el.closest('.topbar'));
      if (topbarItems.length > 0) {
        let targetTop = topbarItems[0];
        let bestDx = Infinity;
        for (const el of topbarItems) {
          const r = el.getBoundingClientRect();
          const ex = r.left + r.width / 2;
          const d = Math.abs(ex - cx);
          if (d < bestDx) {
            bestDx = d;
            targetTop = el;
          }
        }
        return setTvFocusedElement(targetTop, { scroll: false });
      }
    }

    return false;
  }

  let lastTvExitBackAt = 0;

  // Global Smart TV Remote (D-Pad / Media Keys / WebOS / Tizen / Android TV) Key Handler
  window.addEventListener('keydown', (e) => {
    const key = e.key || '';
    const kc = e.keyCode || e.which || 0;
    const tag = (e.target && e.target.tagName) ? e.target.tagName.toUpperCase() : '';
    const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable;
    if (isInput) {
      if (key === 'Escape' || kc === 27 || kc === 10009 || kc === 461 || kc === 4) {
        e.preventDefault();
        e.target.blur();
        if (state.tvMode) syncTvFocusBox(e.target);
        return;
      }
      // On Smart TV / MSX, let Down/Up escape out of search/text inputs so user is NEVER trapped!
      if (state.tvMode && tag !== 'SELECT') {
        if (key === 'ArrowDown' || key === 'Down' || kc === 40) {
          e.preventDefault();
          const fromEl = e.target;
          fromEl.blur();
          if (state.currentView === 'room' && !!(state.room?.media?.streamUrl || state.room?.media?.youtubeId) && fromEl.closest('.topbar')) {
            wakeTvOsd(true);
            return;
          }
          moveSpatialDpadFocus('down');
          return;
        }
        if (key === 'ArrowUp' || key === 'Up' || kc === 38) {
          e.preventDefault();
          e.target.blur();
          moveSpatialDpadFocus('up');
          return;
        }
        const valLen = String(e.target.value || '').length;
        const isAtStart = !valLen || typeof e.target.selectionStart !== 'number' || (e.target.selectionStart === 0 && e.target.selectionEnd === 0);
        const isAtEnd = !valLen || typeof e.target.selectionEnd !== 'number' || (e.target.selectionStart === valLen && e.target.selectionEnd === valLen);
        if ((key === 'ArrowLeft' || key === 'Left' || kc === 37) && isAtStart) {
          e.preventDefault();
          e.target.blur();
          moveSpatialDpadFocus('left');
          return;
        }
        if ((key === 'ArrowRight' || key === 'Right' || kc === 39) && isAtEnd) {
          e.preventDefault();
          e.target.blur();
          moveSpatialDpadFocus('right');
          return;
        }
      }
      return;
    }

    // 1. Hardware Media Keys on Smart TV Remotes (Tizen, webOS, Android TV, Hisense, Philips)
    if (key === 'MediaPlayPause' || kc === 179) {
      e.preventDefault();
      toggleTvPlayPause();
      return;
    }
    if (key === 'MediaPlay' || kc === 415) {
      e.preventDefault();
      if (mainVideo.paused) toggleTvPlayPause();
      return;
    }
    if (key === 'MediaPause' || key === 'MediaStop' || kc === 19 || kc === 413) {
      e.preventDefault();
      if (!mainVideo.paused) toggleTvPlayPause();
      return;
    }
    if (key === 'MediaRewind' || kc === 412) {
      e.preventDefault();
      seekTvRelative(-10);
      return;
    }
    if (key === 'MediaFastForward' || kc === 417) {
      e.preventDefault();
      seekTvRelative(10);
      return;
    }
    if (key === 'MediaTrackNext' || kc === 176 || kc === 425) {
      e.preventDefault();
      switchTvEpisode(1);
      return;
    }
    if (key === 'MediaTrackPrevious' || kc === 177 || kc === 424) {
      e.preventDefault();
      switchTvEpisode(-1);
      return;
    }

    // Back button on MSX / Android TV (Backspace=8, Escape=27, 4) / Tizen (10009) / webOS (461)
    // NEVER kick desktop users out of room on Backspace!
    const isTvBackKey = key === 'GoBack' || key === 'BrowserBack' || kc === 10009 || kc === 461 || kc === 4 ||
      (state.tvMode && (key === 'Backspace' || kc === 8 || key === 'Escape' || kc === 27));
    if (key === 'Escape' || kc === 27 || isTvBackKey) {
      const openModals = document.querySelectorAll('.modal-backdrop:not(.hidden)');
      if (openModals.length > 0) {
        e.preventDefault();
        // Close topmost modal cleanly (restores previous TV focus inside closeModal)
        const topModal = openModals[openModals.length - 1];
        closeModal(topModal.id);
        return;
      }
      if (state.tvMode && state.currentView === 'room' && !e.repeat) {
        const osd = $('tvPlayerOsd');
        const osdVisible = osd && !osd.classList.contains('hidden') && !osd.classList.contains('osd-faded');
        if (osdVisible && osd.contains(document.activeElement) && !mainVideo.paused) {
          // Back while OSD is open -> dismiss OSD cleanly back to Watch Mode (quick seek/volume)
          e.preventDefault();
          try { document.activeElement.blur(); } catch {}
          hideTvOsdNow();
          return;
        }
      }
      if (state.tvCinemaMode && !e.repeat) {
        e.preventDefault();
        toggleTvCinemaMode();
        if (state.tvMode) setTimeout(() => wakeTvOsd(true), 80);
        return;
      }
      if (isTvBackKey && state.currentView === 'room') {
        e.preventDefault();
        leaveRoom();
        return;
      }
      if (isTvBackKey && state.currentView !== 'explore') {
        e.preventDefault();
        switchView('explore');
        return;
      }
      if (state.tvMode && isTvBackKey && state.currentView === 'explore') {
        const nowTs = Date.now();
        if (nowTs - lastTvExitBackAt > 2500) {
          e.preventDefault();
          lastTvExitBackAt = nowTs;
          showToast('Нажмите «Назад» ещё раз для выхода');
          return;
        }
      }
    }

    const anyModalOpen = document.querySelectorAll('.modal-backdrop:not(.hidden)').length > 0;

    // Global Keyboard Navigation (desktop): '/' or Ctrl+K -> Search, Alt+1..5 -> Views, '?' -> Shortcuts help
    if (!state.tvMode && !anyModalOpen) {
      if ((key === '/' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) ||
          ((e.ctrlKey || e.metaKey) && (e.code === 'KeyK' || key.toLowerCase() === 'k'))) {
        const searchEl = $('globalSearchInput') || $('searchInput');
        if (searchEl) {
          e.preventDefault();
          searchEl.focus();
          try { searchEl.select(); } catch {}
          return;
        }
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const viewByDigit = { Digit1: 'explore', Digit2: 'rooms', Digit3: 'friends', Digit4: 'saved', Digit5: 'notifications' };
        const targetView = viewByDigit[e.code];
        if (targetView) {
          e.preventDefault();
          switchView(targetView);
          return;
        }
      }
      if (key === '?' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        showToast('Клавиши: Space/K пауза · ←/→/J/L ±10с · ↑/↓ звук · 0-9 перемотка · F экран · M звук · C субтитры · / поиск · Alt+1-5 разделы');
        return;
      }
    }

    // Full-window Movie Showcase horizontal flip (ArrowLeft / ArrowRight)
    if (!state.tvMode && !$('movieModal')?.classList.contains('hidden')) {
      if (key === 'ArrowRight' || kc === 39) {
        if (navigateMovieModal(1)) {
          e.preventDefault();
          return;
        }
      } else if (key === 'ArrowLeft' || kc === 37) {
        if (navigateMovieModal(-1)) {
          e.preventDefault();
          return;
        }
      }
    }

    // Windows Virtual Desktop spatial workspace switching (Ctrl+Shift+←/→, Alt+←/→, Ctrl+Win+←/→, Ctrl+Shift+D, Ctrl+Win+D, Alt+D)
    if (!state.tvMode && !anyModalOpen && WORKSPACE_VIEWS.includes(state.currentView)) {
      const code = e.code || '';
      const hasWorkspaceMod = e.altKey || (e.ctrlKey && e.metaKey) || (e.ctrlKey && e.shiftKey);
      if (hasWorkspaceMod && (key === 'ArrowRight' || kc === 39)) {
        e.preventDefault();
        stepWorkspace(1, false);
        return;
      }
      if (hasWorkspaceMod && (key === 'ArrowLeft' || kc === 37)) {
        e.preventDefault();
        stepWorkspace(-1, false);
        return;
      }
      if ((code === 'KeyD' || key.toLowerCase() === 'd' || key.toLowerCase() === 'в') &&
          ((e.ctrlKey && e.shiftKey) || (e.ctrlKey && e.metaKey) || (e.altKey && !e.ctrlKey))) {
        e.preventDefault();
        stepWorkspace(1, true);
        return;
      }
    }

    const dirMap = {
      ArrowLeft: 'left', Left: 'left', 37: 'left',
      ArrowRight: 'right', Right: 'right', 39: 'right',
      ArrowUp: 'up', Up: 'up', 38: 'up',
      ArrowDown: 'down', Down: 'down', 40: 'down'
    };
    const dpadDir = dirMap[key] || dirMap[kc] || null;

    // 2. If any modal is open OR we are in Catalog / Rooms / Saved / Friends view OR focus is in ANY UI panel outside the video player -> D-Pad navigates cards & buttons!
    const hasLoadedStream = !!(state.room?.media?.streamUrl || state.room?.media?.youtubeId);
    const activeElForZone = (document.activeElement && document.activeElement !== document.body)
      ? document.activeElement
      : (tvFocusState.el && isElemVisible(tvFocusState.el) ? tvFocusState.el : null);
    const inUiPanelOutsidePlayer = !!(activeElForZone && (
      activeElForZone.closest('#z01Panel') ||
      activeElForZone.closest('#playerEmptyOverlay') ||
      activeElForZone.closest('.room-topbar') ||
      activeElForZone.closest('.nav-rail') ||
      activeElForZone.closest('.topbar') ||
      activeElForZone.closest('.room-sidebar')
    ));

    if (anyModalOpen || state.currentView !== 'room' || !hasLoadedStream || inUiPanelOutsidePlayer) {
      if (dpadDir) {
        e.preventDefault();

        // In Room view on Smart TV, NEVER skip over the video player when OSD is faded!
        // Intercept directional transitions from #z01Panel (Up), .room-topbar/.topbar (Down), .nav-rail (Right), and .room-sidebar (Left) directly into the video player!
        if (state.tvMode && !anyModalOpen && state.currentView === 'room' && hasLoadedStream && activeElForZone) {
          const curR = activeElForZone.getBoundingClientRect();
          const curCy = curR.top + curR.height / 2;
          const curCx = curR.left + curR.width / 2;

          // 1) Pressing UP from top row of #z01Panel -> enter video player OSD (never jump over player to Search!)
          const z01 = activeElForZone.closest('#z01Panel');
          if (dpadDir === 'up' && z01) {
            const hasAboveInsideZ01 = Array.from(z01.querySelectorAll('button, .z01-seg, .z01-seg-btn, .z01-opt, .ep-btn, [tabindex]:not([tabindex="-1"])'))
              .some(el => {
                if (el === activeElForZone || !isElemVisible(el)) return false;
                const r = el.getBoundingClientRect();
                return (r.top + r.height / 2) < curCy - 12 && r.top < curR.top - 4;
              });
            if (!hasAboveInsideZ01) {
              wakeTvOsd(true);
              return;
            }
          }

          // 2) Pressing DOWN from .room-topbar or .topbar (Search bar / Header) -> enter video player OSD!
          if (dpadDir === 'down' && activeElForZone.closest('.room-topbar, .topbar')) {
            wakeTvOsd(true);
            return;
          }

          // 3) Pressing RIGHT from .nav-rail in room view -> enter video player OSD!
          if (dpadDir === 'right' && activeElForZone.closest('.nav-rail')) {
            wakeTvOsd(true);
            return;
          }

          // 4) Pressing LEFT from left edge of .room-sidebar -> enter video player OSD (rightmost control button)!
          const sidebar = activeElForZone.closest('.room-sidebar');
          if (dpadDir === 'left' && sidebar) {
            const hasLeftInsideSidebar = Array.from(sidebar.querySelectorAll('button, .side-tab, input, textarea, [tabindex]:not([tabindex="-1"])'))
              .some(el => {
                if (el === activeElForZone || !isElemVisible(el)) return false;
                const r = el.getBoundingClientRect();
                return (r.left + r.width / 2) < curCx - 10 && r.left < curR.left - 4;
              });
            if (!hasLeftInsideSidebar) {
              wakeTvOsd(false);
              const controlsRow = $('tvControlsRow');
              const btns = controlsRow ? Array.from(controlsRow.querySelectorAll('.tv-ctrl-btn')).filter(isElemVisible) : [];
              const targetBtn = btns.length ? btns[btns.length - 1] : $('tvPlayPauseBtn');
              if (targetBtn) setTvFocusedElement(targetBtn, { scroll: false });
              return;
            }
          }
        }

        const moved = moveSpatialDpadFocus(dpadDir);
        if (!moved && state.tvMode && state.currentView === 'room' && hasLoadedStream) {
          if (dpadDir === 'up' && activeElForZone?.closest('#z01Panel')) {
            wakeTvOsd(true);
          } else if (dpadDir === 'down' && activeElForZone?.closest('.room-topbar, .topbar')) {
            wakeTvOsd(true);
          } else if (dpadDir === 'right' && activeElForZone?.closest('.nav-rail')) {
            wakeTvOsd(true);
          }
        }
        return;
      }
      if (isTvSelectKey(e)) {
        let active = document.activeElement;
        if (!active || active === document.body) {
          active = tvFocusState.el && isElemVisible(tvFocusState.el)
            ? tvFocusState.el
            : document.querySelector('.modal-backdrop:not(.hidden) button, #catalogGrid .poster-card, .cw-card, #heroWatchPartyBtn');
        }
        if (active && active !== document.body) {
          e.preventDefault();
          if (active.matches && active.matches('label.switch-ui')) {
            const cb = active.querySelector('input[type="checkbox"]');
            if (cb) {
              cb.click();
              if (state.tvMode) setTimeout(() => syncTvFocusBox(active), 40);
              return;
            }
          }
          active.click();
          return;
        }
      }
      return;
    }

    // 3. Room Video Player Keyboard & D-Pad Shortcuts (Dual-Mode on Smart TV: Watch Mode vs Navigation Mode)
    if (state.currentView === 'room' && state.room && !anyModalOpen) {
      const osd = $('tvPlayerOsd');
      const osdHidden = !osd || osd.classList.contains('hidden') || osd.classList.contains('osd-faded');
      const controlsRow = $('tvControlsRow');
      const activeInControls = !!(controlsRow && controlsRow.contains(document.activeElement));
      const isTimelineFocused = document.activeElement === $('tvTimelineBar');
      const isVolumeFocused = document.activeElement === $('tvMuteBtn') || document.activeElement === $('tvVolumeSlider');

      // Space or K: Play/Pause anytime in room (unless a specific button is focused and Enter was pressed)
      if (key === ' ' || key === 'Spacebar' || key.toLowerCase() === 'k') {
        if (!activeInControls) {
          e.preventDefault();
          toggleTvPlayPause();
          return;
        }
      }

      // Enter / OK on TV remote:
      // - In Smart TV Watch Mode (OSD hidden while playing): OK wakes OSD & enters Navigation Mode cleanly!
      // - In Smart TV Navigation Mode (OSD open with button focused): OK clicks the focused control!
      // - Otherwise (timeline/desktop): toggles Play/Pause!
      if (isTvSelectKey(e)) {
        if (state.tvMode && osdHidden) {
          e.preventDefault();
          wakeTvOsd(true);
          return;
        }
        if (state.tvMode && activeInControls && document.activeElement && document.activeElement !== $('tvTimelineBar')) {
          e.preventDefault();
          document.activeElement.click();
          wakeTvOsd(false);
          return;
        }
        const focusedTag = document.activeElement ? document.activeElement.tagName.toUpperCase() : '';
        if (!focusedTag || focusedTag === 'BODY' || focusedTag === 'VIDEO' || document.activeElement === $('playerWrapper') || isTimelineFocused) {
          e.preventDefault();
          toggleTvPlayPause();
          return;
        }
      }

      // Left / Right Arrows:
      // - Watch Mode (OSD hidden) or Timeline focused -> instant seek -10s / +10s!
      // - Navigation Mode (OSD open & button focused) -> move cleanly between player buttons, and escape Left to .nav-rail / Right to .room-sidebar!
      if (dpadDir === 'left') {
        if (document.activeElement === $('tvVolumeSlider') && !state.tvMode) {
          e.preventDefault();
          adjustTvVolume(-0.05);
          return;
        }
        if (state.tvMode && !osdHidden && activeInControls && !isTimelineFocused) {
          e.preventDefault();
          const btns = Array.from(controlsRow.querySelectorAll('.tv-ctrl-btn')).filter(isElemVisible);
          const idx = btns.indexOf(document.activeElement);
          if (idx > 0) {
            setTvFocusedElement(btns[idx - 1], { scroll: false });
            wakeTvOsd();
          } else if (!state.tvCinemaMode) {
            // Left edge of player buttons -> jump straight to left menu (.nav-rail) to browse movies!
            const navTarget = document.querySelector('.nav-rail .nav-item.active, .nav-rail .nav-item');
            if (navTarget && isElemVisible(navTarget)) setTvFocusedElement(navTarget, { scroll: true });
          }
          return;
        }
        e.preventDefault();
        seekTvRelative(e.shiftKey ? -30 : -10);
        return;
      }

      if (dpadDir === 'right') {
        if (document.activeElement === $('tvVolumeSlider') && !state.tvMode) {
          e.preventDefault();
          adjustTvVolume(0.05);
          return;
        }
        if (state.tvMode && !osdHidden && activeInControls && !isTimelineFocused) {
          e.preventDefault();
          const btns = Array.from(controlsRow.querySelectorAll('.tv-ctrl-btn')).filter(isElemVisible);
          const idx = btns.indexOf(document.activeElement);
          if (idx >= 0 && idx < btns.length - 1) {
            setTvFocusedElement(btns[idx + 1], { scroll: false });
            wakeTvOsd();
          } else if (!state.tvCinemaMode) {
            const sideTarget = document.querySelector('.room-sidebar .side-tab, .room-sidebar button');
            if (sideTarget && isElemVisible(sideTarget)) setTvFocusedElement(sideTarget, { scroll: true });
          }
          return;
        }
        e.preventDefault();
        seekTvRelative(e.shiftKey ? 30 : 10);
        return;
      }

      // Down / Up Arrows in Room:
      // - Watch Mode (OSD hidden): instant volume -10% / +10% (keeps quick volume control!)
      // - Volume button focused in Navigation Mode: Up/Down also adjusts volume +10% / -10%!
      // - Navigation Mode (OSD open): freely moves between .room-topbar <-> #tvTimelineBar <-> #tvControlsRow <-> #z01Panel!
      if (dpadDir === 'down') {
        if (state.tvMode && !osdHidden) {
          if (isVolumeFocused) {
            e.preventDefault();
            adjustTvVolume(-0.1);
            wakeTvOsd(false);
            return;
          }
          if (isTimelineFocused) {
            e.preventDefault();
            setTvFocusedElement($('tvPlayPauseBtn'), { scroll: false });
            wakeTvOsd();
            return;
          }
          if (activeInControls && !state.tvCinemaMode) {
            const z01First = document.querySelector('#z01Panel:not(.hidden) button, #z01Panel:not(.hidden) .z01-seg');
            if (z01First && isElemVisible(z01First)) {
              e.preventDefault();
              setTvFocusedElement(z01First, { scroll: true });
              return;
            }
          }
          if (activeInControls) {
            e.preventDefault();
            return;
          }
        }
        e.preventDefault();
        adjustTvVolume(-0.1);
        return;
      }

      if (dpadDir === 'up') {
        if (state.tvMode && !osdHidden) {
          if (isVolumeFocused) {
            e.preventDefault();
            adjustTvVolume(0.1);
            wakeTvOsd(false);
            return;
          }
          if (activeInControls) {
            e.preventDefault();
            setTvFocusedElement($('tvTimelineBar'), { scroll: false });
            wakeTvOsd();
            return;
          }
          if (isTimelineFocused && !state.tvCinemaMode) {
            e.preventDefault();
            const topTarget = $('leaveRoomBtn') || document.querySelector('.room-topbar button, .topbar button');
            if (topTarget && isElemVisible(topTarget)) setTvFocusedElement(topTarget, { scroll: true });
            return;
          }
          if (isTimelineFocused) {
            e.preventDefault();
            return;
          }
        }
        e.preventDefault();
        adjustTvVolume(0.1);
        return;
      }

      // Quick keys (work on both EN & RU layouts via e.code):
      // F (Fullscreen), M (Mute), J/L (-10s/+10s), C (Subtitles), T (Cinema), 0-9 (0%..90%), ,/. (frame step), N/P (episodes), D (Theater lights)
      const kCode = e.code || '';
      const kLow = key.toLowerCase();
      if (!e.ctrlKey && !e.altKey && !e.metaKey) {
        if (kCode === 'KeyF' || kLow === 'f') {
          e.preventDefault();
          toggleTvFullscreen();
          return;
        }
        if (kCode === 'KeyM' || kLow === 'm') {
          e.preventDefault();
          toggleTvMute();
          return;
        }
        if (kCode === 'KeyJ') {
          e.preventDefault();
          seekTvRelative(-10);
          return;
        }
        if (kCode === 'KeyL') {
          e.preventDefault();
          seekTvRelative(10);
          return;
        }
        if (kCode === 'KeyC') {
          e.preventDefault();
          $('tvSubtitlesBtn')?.click();
          return;
        }
        if (kCode === 'KeyT') {
          e.preventDefault();
          toggleTvCinemaMode();
          return;
        }
        if (kCode === 'KeyN' || kLow === 'n') {
          e.preventDefault();
          switchTvEpisode(1);
          return;
        }
        if (kCode === 'KeyP' || kLow === 'p') {
          e.preventDefault();
          switchTvEpisode(-1);
          return;
        }
        if (/^Digit[0-9]$/.test(kCode) && !e.shiftKey && mainVideo && Number.isFinite(mainVideo.duration) && mainVideo.duration > 10) {
          e.preventDefault();
          const pct = parseInt(kCode.slice(5), 10) / 10;
          const targetSec = Math.max(0, Math.min(mainVideo.duration - 1, mainVideo.duration * pct));
          mainVideo.currentTime = targetSec;
          emitPlayerSync('seek', { currentTime: targetSec, playing: !mainVideo.paused });
          wakeTvOsd(false);
          return;
        }
        if (e.shiftKey && (kCode === 'Comma' || kCode === 'Period' || key === '<' || key === '>')) {
          e.preventDefault();
          stepPlayerPlaybackRate((kCode === 'Period' || key === '>') ? 1 : -1);
          return;
        }
        if ((kCode === 'Comma' || kCode === 'Period') && !e.shiftKey && mainVideo && mainVideo.paused && Number.isFinite(mainVideo.duration)) {
          e.preventDefault();
          const step = kCode === 'Period' ? 0.04 : -0.04;
          const targetSec = Math.max(0, Math.min(mainVideo.duration, mainVideo.currentTime + step));
          mainVideo.currentTime = targetSec;
          wakeTvOsd(false);
          return;
        }
      }
      if ((e.code === 'KeyD' || key.toLowerCase() === 'd' || key.toLowerCase() === 'в') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        if (typeof window.__ouloToggleCinemaTheater === 'function') {
          window.__ouloToggleCinemaTheater();
        }
        return;
      }
      if ((e.code === 'KeyC' || key.toLowerCase() === 'c' || key.toLowerCase() === 'с') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        if (currentSubList.length > 0) {
          e.preventDefault();
          const nextIdx = activeSubIndex >= 0 ? -1 : 0;
          selectPlayerSubtitle(nextIdx, true);
          return;
        }
      }
    }
  });

  // ================= SOCKET.IO & ROOM EVENTS =================
  socket.on('rooms:public_list', (list) => {
    renderPublicRooms(list || []);
  });

  function forceEvictToHomeScreen(reason = 'Комната закрыта администратором') {
    // 1. Immediately exit full-screen mode if video was fullscreen
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement) {
        if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      }
    } catch {}

    // 2. Tear down players, audio streams and WebRTC
    try { stopVoiceChat(); } catch {}
    try { destroyPlayers(); } catch {}

    // 3. Clear stored room tokens and state
    clearSavedWatchState();
    state.room = null;

    // 4. Save eviction notice to show toast on home screen
    try {
      sessionStorage.setItem('eviction_notice', reason);
    } catch {}

    // 5. Force instant navigation to main screen (/)
    window.location.replace('/');
  }

  function handleRoomClosedEviction(data) {
    const targetCode = data?.code ? String(data.code).replace(/^#/, '').trim().toUpperCase() : null;
    const currentCode = state.room?.code ? String(state.room.code).replace(/^#/, '').trim().toUpperCase() : null;
    const urlCode = new URLSearchParams(window.location.search).get('room')?.replace(/^#/, '').trim().toUpperCase();
    let storedCode = '';
    try { storedCode = (sessionStorage.getItem('active_room_code') || '').replace(/^#/, '').trim().toUpperCase(); } catch {}

    // If specific room code given, check if this client is part of it
    if (targetCode) {
      const match = (currentCode && currentCode === targetCode) ||
                    (urlCode && urlCode === targetCode) ||
                    (storedCode && storedCode === targetCode);
      if (!match && state.currentView !== 'room') {
        return; // Client not in this room
      }
    }

    forceEvictToHomeScreen(data?.reason || data?.message || 'Комната закрыта администратором');
  }

  socket.on('room:closed', handleRoomClosedEviction);
  socket.on('room:kicked', handleRoomClosedEviction);
  socket.on('room:evicted', handleRoomClosedEviction);

  async function restoreExpiredMobileSession(snap) {
    if (!snap || !state.user) return false;
    const media = snap.media;
    if (!media) {
      clearSavedWatchState();
      return false;
    }
    try {
      if (media.type === 'z01' && media.movie) {
        const res = await api('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({
            name: snap.roomName || media.title || 'Комната',
            isPublic: snap.isPublic !== false,
            media: {
              type: 'z01',
              title: media.title,
              poster: media.poster,
              backdrop: media.backdrop,
              movie: media.movie,
              balancerKey: snap.balancerKey || '',
              streamUrl: '',
              streamType: 'hls'
            },
            playback: {
              currentTime: Math.max(0, Number(snap.currentTime) || 0),
              playing: !!snap.playing
            }
          })
        });
        state.pendingRestoreState = { ...snap, roomCode: res.room.code };
        await joinRoomByCode(res.room.code);
        return true;
      } else if (media.streamUrl || media.youtubeId) {
        const res = await api('/api/rooms', {
          method: 'POST',
          body: JSON.stringify({
            name: snap.roomName || media.title || 'Комната',
            isPublic: snap.isPublic !== false,
            media,
            playback: {
              currentTime: Math.max(0, Number(snap.currentTime) || 0),
              playing: !!snap.playing
            }
          })
        });
        state.pendingRestoreState = { ...snap, roomCode: res.room.code };
        await joinRoomByCode(res.room.code);
        return true;
      }
    } catch {
      state.pendingRestoreState = null;
      clearSavedWatchState();
    }
    return false;
  }

  socket.on('room:error', async ({ error }) => {
    const snap = state.pendingRestoreState;
    if (snap && state.user) {
      state.pendingRestoreState = null;
      const restored = await restoreExpiredMobileSession(snap);
      if (restored) return;
    }
    clearSavedWatchState();
    if (state.currentView === 'room' || window.location.search.includes('room=') || /^\/room\//i.test(window.location.pathname)) {
      forceEvictToHomeScreen(error || 'Комната недоступна');
    } else {
      showToast(error || 'Ошибка комнаты');
    }
  });

  async function handleRoomJoined(room) {
    const isRejoin = state.room && state.room.code === room.code;
    state.room = room;
    try { sessionStorage.setItem('active_room_code', room.code); } catch {}
    const savedTab = (!isRejoin && state.pendingRestoreState?.roomCode === room.code && state.pendingRestoreState?.mobileRoomTab)
      ? state.pendingRestoreState.mobileRoomTab
      : null;
    switchView('room');
    if (!isRejoin) {
      setMobileRoomTab(savedTab || state.pendingInitialTab || 'chat');
      state.pendingInitialTab = '';
      if (state.user && lastPassEntryRoomCode !== room.code) {
        lastPassEntryRoomCode = room.code;
        setTimeout(() => showRoomPassEntry(state.user, true), 180);
      }
    }

    renderRoomHeader(room);
    renderRoomParticipants(room.participants || []);
    renderRoomMessages(room.messages || []);
    renderRoomQueue(room.queue || []);
    ensureP2pMeshLoaded().then((mesh) => {
      if (mesh && state.room && state.room.code === room.code) {
        mesh.joinRoom(room.code);
        if (room.media) mesh.setMediaIdentity(room.media);
      }
    });
    // Do not overwrite saved watch snapshot with t=0 while an expired mobile session is still resolving its stream
    const waitingForZ01Restore = !!(state.pendingRestoreState && room.media?.type === 'z01' && !room.media.streamUrl);
    if (!waitingForZ01Restore) {
      saveWatchState(true);
    }

    if (room.media) {
      const streamKey = room.media.streamUrl || room.media.youtubeId || '';
      const isAlreadyPlayingSameMedia = isRejoin && state.loadedStreamKey && state.loadedStreamKey === streamKey;

      if ((room.media.type === 'z01' || room.media.type === 'torrent') && room.media.movie) {
        if (room.media.streamUrl || room.media.youtubeId || room.media.magnet) {
          state.pendingRestoreState = null;
          if (isAlreadyPlayingSameMedia) {
            applyRemoteSync(room.playback, false);
          } else {
            loadMediaIntoPlayer(room.media, room.playback);
          }
          loadZ01ForMovieInRoom(room.media.movie, false);
        } else {
          await loadZ01ForMovieInRoom(room.media.movie, true);
        }
      } else {
        state.pendingRestoreState = null;
        const hasStandaloneQualities = room.media.qualities && Object.keys(room.media.qualities).length > 1;
        if (!hasStandaloneQualities) {
          $('z01Panel').classList.add('hidden');
        } else {
          $('z01Panel').classList.remove('hidden');
        }
        if (isAlreadyPlayingSameMedia) {
          applyRemoteSync(room.playback, false);
        } else {
          loadMediaIntoPlayer(room.media, room.playback);
        }
      }
    } else {
      state.pendingRestoreState = null;
      $('z01Panel').classList.add('hidden');
      setPlayerOverlay(true, false, 'Выберите фильм из каталога или вставьте ссылку');
    }
  }

  socket.on('room:joined', handleRoomJoined);
  socket.on('room:pass_entry', (participant) => {
    if (!participant || (state.user && participant.id === state.user.id)) return;
    if (state.currentView === 'room') {
      showRoomPassEntry(participant, false);
    }
  });

  socket.on('room:state', (room) => {
    state.room = room;
    renderRoomHeader(room);
    renderRoomParticipants(room.participants || []);
    renderRoomQueue(room.queue || []);
  });

  socket.on('room:queue_updated', (queue) => {
    if (state.room) state.room.queue = queue || [];
    renderRoomQueue(queue || []);
  });

  socket.on('room:participants', (list) => {
    if (state.room) state.room.participants = list;
    renderRoomParticipants(list || []);
  });

  socket.on('room:media_changed', ({ media, playback }) => {
    if (!state.room) return;
    state.room.media = media;
    state.room.playback = playback;
    renderRoomHeader(state.room);
    const incomingKey = media?.streamUrl || media?.youtubeId || '';
    const alreadyJustLoaded = incomingKey && state.loadedStreamKey === incomingKey && Date.now() < (state.justLoadedMediaUntil || 0);
    if (!alreadyJustLoaded) {
      loadMediaIntoPlayer(media, playback);
    }
    if (media && (media.type === 'z01' || media.type === 'torrent') && media.movie && (!state.z01.movie || String(state.z01.movie.id) !== String(media.movie.id))) {
      loadZ01ForMovieInRoom(media.movie, false);
    }
  });

  socket.on('player:sync', (data) => {
    applyRemoteSync(data, false);
  });

  socket.on('player:heartbeat', (data) => {
    applyRemoteSync(data, true);
  });

  socket.on('chat:message', (msg) => {
    appendChatMessage(msg, true);
  });

  socket.on('chat:updated', (msg) => {
    updateChatMessageDom(msg, 'room');
  });

  socket.on('chat:deleted', ({ id }) => {
    removeChatMessageDom(id);
  });

  socket.on('room:reaction', ({ emoji }) => {
    spawnFloatingEmoji(emoji);
  });

  socket.on('room:invite_received', ({ from, room }) => {
    triggerAppNotification({
      title: `${from.displayName} зовёт в комнату`,
      body: `Смотреть вместе: «${room.mediaTitle}»`,
      user: from,
      kind: 'invite',
      data: { roomCode: room.code, tag: 'invite-' + room.code },
      onClick: () => joinRoomByCode(room.code)
    });
  });

  socket.on('friends:update', () => {
    if (state.user) loadFriends();
  });

  socket.on('toast', ({ text }) => {
    if (!text) return;
    const lower = text.toLowerCase();
    if (lower.includes('закрыта администратором') || lower.includes('закрыты администратором') || lower.includes('выселен')) {
      forceEvictToHomeScreen(text);
      return;
    }
    showToast(text);
  });

  // ================= TELEGRAM-STYLE CHAT ENGINE (PHOTOS, VIEW-ONCE, REPLIES, REACTIONS, EDIT, DELETE) =================
  const composers = {
    room: { replyTo: null, editingMsg: null, imageUrl: '', viewOnce: false, barId: 'chatComposerBar', inputId: 'chatInput' },
    dm: { replyTo: null, editingMsg: null, imageUrl: '', viewOnce: false, barId: 'dmComposerBar', inputId: 'dmInput' },
    roomDm: { replyTo: null, editingMsg: null, imageUrl: '', viewOnce: false, barId: 'roomDmComposerBar', inputId: 'roomDmInput' }
  };
  let activePhotoTarget = 'room';
  let activeTgMenuCtx = null; // { msg, el, contextType, composerTarget, friendId }
  let viewOnceTimerId = null;

  function resizeChatImageFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('Не удалось прочитать фото'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('Некорректный формат изображения'));
        img.onload = () => {
          const maxDim = 1080;
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            if (width >= height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', 0.8));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function renderComposerBar(target) {
    const c = composers[target];
    if (!c) return;
    const bar = $(c.barId);
    if (!bar) return;

    if (!c.replyTo && !c.editingMsg && !c.imageUrl) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }

    bar.classList.remove('hidden');
    let html = '';
    if (c.editingMsg) {
      html += `
        <div class="composer-item">
          <div class="composer-item-left">
            <svg class="composer-ico-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
            <div class="composer-text"><strong>Редактирование</strong>: ${esc(c.editingMsg.text || '')}</div>
          </div>
          <button type="button" class="composer-cancel-btn" data-clear-edit="${esc(target)}">✕</button>
        </div>
      `;
    } else if (c.replyTo) {
      html += `
        <div class="composer-item">
          <div class="composer-item-left">
            <svg class="composer-ico-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>
            <div class="composer-text"><strong>${esc(c.replyTo.senderName)}</strong>: ${esc(c.replyTo.text || 'Фотография')}</div>
          </div>
          <button type="button" class="composer-cancel-btn" data-clear-reply="${esc(target)}">✕</button>
        </div>
      `;
    }
    if (c.imageUrl) {
      html += `
        <div class="composer-item">
          <div class="composer-item-left">
            <img class="composer-thumb" src="${esc(c.imageUrl)}" alt="" />
            <div class="composer-text">${c.viewOnce ? '<strong>Одноразовое фото</strong> (исчезнет после просмотра)' : '<strong>Фотография</strong>'}</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button type="button" class="composer-viewonce-btn ${c.viewOnce ? 'active' : ''}" data-toggle-viewonce="${esc(target)}" title="Одноразовое фото">
              ${c.viewOnce ? '1 просмотр' : '1 раз'}
            </button>
            <button type="button" class="composer-cancel-btn" data-clear-photo="${esc(target)}">✕</button>
          </div>
        </div>
      `;
    }
    bar.innerHTML = html;

    bar.querySelectorAll('[data-clear-reply]').forEach(btn => {
      btn.onclick = () => {
        c.replyTo = null;
        renderComposerBar(target);
      };
    });
    bar.querySelectorAll('[data-clear-edit]').forEach(btn => {
      btn.onclick = () => {
        c.editingMsg = null;
        clearChatInput(c.inputId);
        renderComposerBar(target);
      };
    });
    bar.querySelectorAll('[data-clear-photo]').forEach(btn => {
      btn.onclick = () => {
        c.imageUrl = '';
        c.viewOnce = false;
        renderComposerBar(target);
      };
    });
    bar.querySelectorAll('[data-toggle-viewonce]').forEach(btn => {
      btn.onclick = () => {
        c.viewOnce = !c.viewOnce;
        renderComposerBar(target);
      };
    });
  }

  function setComposerReply(target, msg) {
    const c = composers[target];
    if (!c) return;
    c.editingMsg = null;
    const senderName = msg.user?.displayName || msg.sender?.displayName || 'Собеседник';
    c.replyTo = {
      id: msg.id,
      senderName,
      text: msg.text || (msg.viewOnce ? 'Одноразовое фото' : (msg.hasPhoto || msg.hasImage || msg.imageUrl ? 'Фотография' : '')),
      hasPhoto: !!(msg.hasPhoto || msg.hasImage || msg.imageUrl)
    };
    renderComposerBar(target);
    focusChatInput(c.inputId);
  }

  function setComposerEdit(target, msg, friendId = null) {
    const c = composers[target];
    if (!c) return;
    c.replyTo = null;
    c.editingMsg = { id: msg.id, text: msg.text || '', friendId };
    renderComposerBar(target);
    setChatInputValue(c.inputId, msg.text || '');
    focusChatInput(c.inputId);
  }

  document.querySelectorAll('.attach-photo-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      activePhotoTarget = btn.dataset.chatTarget || 'room';
      $('chatPhotoInput').value = '';
      $('chatPhotoInput').click();
    });
  });

  $('chatPhotoInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await resizeChatImageFile(file);
      const c = composers[activePhotoTarget];
      if (c) {
        c.imageUrl = dataUrl;
        renderComposerBar(activePhotoTarget);
        $(c.inputId)?.focus();
      }
    } catch (err) {
      showToast(err.message);
    }
  });

  function openPhotoLightbox(imageUrl, caption = '', isViewOnce = false) {
    if (!imageUrl) return;
    clearTimeout(viewOnceTimerId);
    $('photoViewerImg').src = imageUrl;
    $('photoViewerCaption').textContent = caption || '';
    $('photoViewerBadge').classList.toggle('hidden', !isViewOnce);
    const timerWrap = $('photoViewerTimerWrap');
    const timerBar = $('photoViewerTimerBar');
    if (isViewOnce && timerWrap && timerBar) {
      timerWrap.classList.remove('hidden');
      timerBar.style.transition = 'none';
      timerBar.style.transform = 'scaleX(1)';
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          timerBar.style.transition = 'transform 10s linear';
          timerBar.style.transform = 'scaleX(0)';
        });
      });
      viewOnceTimerId = setTimeout(() => {
        $('photoViewerModal').classList.add('hidden');
        $('photoViewerImg').src = '';
      }, 10000);
    } else if (timerWrap) {
      timerWrap.classList.add('hidden');
    }
    $('photoViewerModal').classList.remove('hidden');
  }

  async function handleViewOnceClick(msg, contextType, friendId = null) {
    const uid = msg.fromId || msg.user?.id || '';
    const isSender = state.user && uid === state.user.id;
    if (msg.viewed) {
      showToast('Фотография уже была просмотрена и удалена');
      return;
    }
    if (isSender && contextType === 'dm') {
      showToast('Вы отправили одноразовое фото — его может открыть только получатель');
      return;
    }
    try {
      if (contextType === 'room') {
        if (!state.room) return;
        const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}/chat/view-once`, {
          method: 'POST',
          body: JSON.stringify({ messageId: msg.id })
        });
        if (res.imageUrl) {
          openPhotoLightbox(res.imageUrl, msg.text || '', true);
        }
        if (res.message) updateChatMessageDom(res.message, 'room');
      } else {
        const targetFriend = friendId || activeDmFriendId || roomActiveDmFriendId;
        if (!targetFriend) return;
        const res = await api(`/api/dms/${encodeURIComponent(targetFriend)}/view-once`, {
          method: 'POST',
          body: JSON.stringify({ messageId: msg.id })
        });
        if (res.imageUrl) {
          openPhotoLightbox(res.imageUrl, msg.text || '', true);
        }
        if (res.message) updateChatMessageDom(res.message, 'dm');
      }
    } catch (e) {
      showToast(e.message);
    }
  }

  async function handleToggleMessageReaction(msg, emoji, contextType, friendId = null) {
    if (contextType === 'room') {
      if (!state.room) return;
      if (socket.connected) {
        socket.emit('chat:react', { messageId: msg.id, emoji });
      } else {
        try {
          const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}/chat/react`, {
            method: 'POST',
            body: JSON.stringify({ messageId: msg.id, emoji })
          });
          if (res.message) updateChatMessageDom(res.message, 'room');
        } catch {}
      }
    } else {
      const targetFriend = friendId || (msg.fromId === state.user?.id ? msg.toId : msg.fromId) || activeDmFriendId || roomActiveDmFriendId;
      if (!targetFriend) return;
      if (socket.connected) {
        socket.emit('dm:react', { friendId: targetFriend, messageId: msg.id, emoji });
      } else {
        try {
          const res = await api(`/api/dms/${encodeURIComponent(targetFriend)}/react`, {
            method: 'POST',
            body: JSON.stringify({ messageId: msg.id, emoji })
          });
          if (res.message) updateChatMessageDom(res.message, 'dm');
        } catch {}
      }
    }
  }

  async function handleDeleteMessage(msg, contextType, friendId = null) {
    if (contextType === 'room') {
      if (!state.room) return;
      if (socket.connected) {
        socket.emit('chat:delete', { messageId: msg.id });
      } else {
        try {
          await api(`/api/rooms/${encodeURIComponent(state.room.code)}/chat/${encodeURIComponent(msg.id)}`, { method: 'DELETE' });
          removeChatMessageDom(msg.id);
        } catch (e) { showToast(e.message); }
      }
    } else {
      const targetFriend = friendId || (msg.fromId === state.user?.id ? msg.toId : msg.fromId) || activeDmFriendId || roomActiveDmFriendId;
      if (!targetFriend) return;
      if (socket.connected) {
        socket.emit('dm:delete', { friendId: targetFriend, messageId: msg.id });
      } else {
        try {
          await api(`/api/dms/${encodeURIComponent(targetFriend)}/${encodeURIComponent(msg.id)}`, { method: 'DELETE' });
          removeChatMessageDom(msg.id);
        } catch (e) { showToast(e.message); }
      }
    }
  }

  // Telegram Floating Context Menu & Reaction Popup
  function openTelegramMsgMenu(clientX, clientY, ctx) {
    closeTelegramMsgMenu();
    activeTgMenuCtx = ctx;
    const { msg, el } = ctx;
    el.classList.add('context-active');

    const uid = msg.fromId || msg.user?.id || '';
    const isOwn = state.user && uid === state.user.id;
    const canDelete = isOwn || (ctx.contextType === 'room' && state.room && state.room.hostId === state.user?.id);

    $('tgMenuCopyBtn').classList.toggle('hidden', !msg.text);
    $('tgMenuEditBtn').classList.toggle('hidden', !isOwn || !msg.text);
    $('tgMenuDeleteBtn').classList.toggle('hidden', !canDelete);

    // Highlight user's active reactions in the strip
    const myReactions = new Set();
    if (msg.reactions && state.user) {
      for (const [em, arr] of Object.entries(msg.reactions)) {
        if (Array.isArray(arr) && arr.includes(state.user.id)) myReactions.add(em);
      }
    }
    document.querySelectorAll('#tgReactionStrip .tg-rx-btn').forEach(btn => {
      btn.classList.toggle('active', myReactions.has(btn.dataset.tgRx));
    });

    const overlay = $('tgMsgOverlay');
    const popup = $('tgMsgPopup');
    overlay.classList.remove('hidden');

    const popW = 248;
    const popH = isOwn ? 225 : 150;
    const rect = el.querySelector('.chat-bubble')?.getBoundingClientRect() || { left: clientX, top: clientY, right: clientX };
    let left = isOwn ? (rect.right - popW) : rect.left;
    let top = (clientY || rect.top) - 52;

    left = Math.max(10, Math.min(window.innerWidth - popW - 10, left));
    top = Math.max(12, Math.min(window.innerHeight - popH - 12, top));

    popup.style.left = `${Math.round(left)}px`;
    popup.style.top = `${Math.round(top)}px`;
  }

  function closeTelegramMsgMenu() {
    if (activeTgMenuCtx?.el) {
      activeTgMenuCtx.el.classList.remove('context-active');
    }
    activeTgMenuCtx = null;
    $('tgMsgOverlay')?.classList.add('hidden');
  }

  $('tgMsgOverlay')?.addEventListener('click', (e) => {
    if (e.target === $('tgMsgOverlay')) closeTelegramMsgMenu();
  });

  document.querySelectorAll('#tgReactionStrip .tg-rx-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!activeTgMenuCtx) return;
      const { msg, contextType, friendId } = activeTgMenuCtx;
      closeTelegramMsgMenu();
      handleToggleMessageReaction(msg, btn.dataset.tgRx, contextType, friendId);
    });
  });

  $('tgMenuReplyBtn')?.addEventListener('click', () => {
    if (!activeTgMenuCtx) return;
    const { msg, composerTarget } = activeTgMenuCtx;
    closeTelegramMsgMenu();
    setComposerReply(composerTarget, msg);
  });

  $('tgMenuCopyBtn')?.addEventListener('click', () => {
    if (!activeTgMenuCtx) return;
    const txt = activeTgMenuCtx.msg?.text || '';
    closeTelegramMsgMenu();
    if (txt) {
      navigator.clipboard.writeText(txt).then(() => showToast('Скопировано в буфер обмена')).catch(() => {});
    }
  });

  $('tgMenuEditBtn')?.addEventListener('click', () => {
    if (!activeTgMenuCtx) return;
    const { msg, composerTarget, friendId } = activeTgMenuCtx;
    closeTelegramMsgMenu();
    setComposerEdit(composerTarget, msg, friendId);
  });

  $('tgMenuDeleteBtn')?.addEventListener('click', () => {
    if (!activeTgMenuCtx) return;
    const { msg, contextType, friendId } = activeTgMenuCtx;
    closeTelegramMsgMenu();
    handleDeleteMessage(msg, contextType, friendId);
  });

  function getMsgDayKey(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) || ts);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatMsgDayLabel(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) || ts);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const todayKey = getMsgDayKey(now);
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const yesterdayKey = getMsgDayKey(yesterday);
    const key = getMsgDayKey(d);
    if (key === todayKey) return 'Сегодня';
    if (key === yesterdayKey) return 'Вчера';
    const opts = { day: 'numeric', month: 'long' };
    if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('ru-RU', opts);
  }

  function renderTickIcon(isRead) {
    if (isRead) {
      return `<span class="chat-ticks read" title="Прочитано"><svg class="chat-tick-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/></svg></span>`;
    }
    return `<span class="chat-ticks" title="Отправлено"><svg class="chat-tick-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></span>`;
  }

  function buildRichBubbleInner(msg, options = {}) {
    const { showAuthor = false, isOwn = false, contextType = 'room' } = options;
    const u = msg.user || msg.sender || {};
    let html = '';

    if (showAuthor && !isOwn) {
      html += `<div class="chat-author" style="color:${esc(u.color || '#00e676')}">${esc(u.displayName || 'Пользователь')}</div>`;
    }

    if (msg.replyTo && msg.replyTo.id) {
      html += `
        <div class="msg-reply-quote" data-scroll-msg="${esc(msg.replyTo.id)}">
          <div class="msg-reply-author">${esc(msg.replyTo.senderName || 'Сообщение')}</div>
          <div class="msg-reply-text">${esc(msg.replyTo.text || 'Фотография')}</div>
        </div>
      `;
    }

    if (msg.viewOnce) {
      if (msg.viewed) {
        html += `
          <div class="tg-viewonce-card viewed">
            <div class="tg-viewonce-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><line x1="1" y1="1" x2="23" y2="23"/></svg></div>
            <div class="tg-viewonce-info">
              <div class="tg-viewonce-title">Фотография</div>
              <div class="tg-viewonce-sub">Просмотрено</div>
            </div>
          </div>
        `;
      } else {
        html += `
          <div class="tg-viewonce-card" data-open-viewonce="1">
            <div class="tg-viewonce-icon">1</div>
            <div class="tg-viewonce-info">
              <div class="tg-viewonce-title">Фотография</div>
              <div class="tg-viewonce-sub">${isOwn ? 'Одноразовое · Отправлено' : 'Нажмите для просмотра'}</div>
            </div>
          </div>
        `;
      }
    } else if (msg.imageUrl) {
      html += `<img class="msg-photo" src="${esc(msg.imageUrl)}" alt="Фото" loading="lazy" />`;
    }

    const timeStr = formatMsgTime(msg.createdAt);
    const editedTag = msg.editedAt ? 'изм. ' : '';
    const ticksHtml = (contextType === 'dm' && isOwn)
      ? renderTickIcon(!!msg.read)
      : '';
    const metaInline = `<span class="chat-meta-inline">${esc(editedTag)}${esc(timeStr)}${ticksHtml}</span>`;

    if (msg.text) {
      html += `<div class="chat-text-wrap"><span class="chat-text">${esc(msg.text)}</span>${metaInline}</div>`;
    } else {
      html += `<div class="chat-text-wrap">${metaInline}</div>`;
    }

    // Active reaction pills inside the bubble (only rendered if reactions exist!)
    const reactions = msg.reactions || {};
    const rxEntries = Object.entries(reactions).filter(([, arr]) => Array.isArray(arr) && arr.length > 0);
    if (rxEntries.length > 0) {
      html += `<div class="msg-reactions-bar">` + rxEntries.map(([emoji, users]) => {
        const mine = state.user && users.includes(state.user.id);
        return `<button type="button" class="msg-rx-pill ${mine ? 'mine' : ''}" data-rx="${esc(emoji)}"><span>${esc(emoji)}</span><span>${users.length}</span></button>`;
      }).join('') + `</div>`;
    }

    return html;
  }

  function bindRichMessageEvents(el, msg, contextType, composerTarget, friendId = null) {
    const u = msg.user || msg.sender || {};
    const av = el.querySelector('.chat-av');
    if (av && u.id) av.onclick = (e) => {
      e.stopPropagation();
      openUserCard(u.id);
    };

    const photo = el.querySelector('.msg-photo');
    if (photo && msg.imageUrl) {
      photo.onclick = (e) => {
        e.stopPropagation();
        openPhotoLightbox(msg.imageUrl, msg.text || '', false);
      };
    }

    const voBtn = el.querySelector('[data-open-viewonce]');
    if (voBtn) {
      voBtn.onclick = (e) => {
        e.stopPropagation();
        handleViewOnceClick(msg, contextType, friendId);
      };
    }

    const quote = el.querySelector('[data-scroll-msg]');
    if (quote) {
      quote.onclick = (e) => {
        e.stopPropagation();
        const targetEl = document.querySelector(`[data-msg-id="${CSS.escape(msg.replyTo.id)}"]`);
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          targetEl.classList.add('context-active');
          setTimeout(() => targetEl.classList.remove('context-active'), 1100);
        }
      };
    }

    el.querySelectorAll('[data-rx]').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        handleToggleMessageReaction(msg, btn.dataset.rx, contextType, friendId);
      };
    });

    const ctxObj = { msg, el, contextType, composerTarget, friendId };
    const bubble = el.querySelector('.chat-bubble');
    const hoverTrig = el.querySelector('.tg-hover-trigger');

    if (hoverTrig) {
      hoverTrig.onclick = (e) => {
        e.stopPropagation();
        openTelegramMsgMenu(e.clientX, e.clientY, ctxObj);
      };
    }

    if (bubble) {
      // 1. Right-click on PC -> Telegram Context Menu + Reactions
      bubble.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openTelegramMsgMenu(e.clientX, e.clientY, ctxObj);
      });

      // 2. Double-click on PC -> Quick Reply like Telegram Desktop
      bubble.addEventListener('dblclick', (e) => {
        e.preventDefault();
        setComposerReply(composerTarget, msg);
      });

      // 3. Single click / tap on bubble (if not clicking photo, quote, or reaction pill) -> open Telegram menu
      bubble.addEventListener('click', (e) => {
        if (e.target.closest('.msg-photo, [data-open-viewonce], .msg-reply-quote, .msg-rx-pill')) return;
        if (window.getSelection && String(window.getSelection()).length > 0) return;
        openTelegramMsgMenu(e.clientX, e.clientY, ctxObj);
      });

      // 4. Mobile Touch: Swipe-left to Reply like Telegram iOS/Android
      let touchStartX = 0;
      let touchStartY = 0;
      let swipedReply = false;
      bubble.addEventListener('touchstart', (e) => {
        const t = e.touches[0];
        touchStartX = t.clientX;
        touchStartY = t.clientY;
        swipedReply = false;
      }, { passive: true });

      bubble.addEventListener('touchmove', (e) => {
        const t = e.touches[0];
        const dx = t.clientX - touchStartX;
        const dy = Math.abs(t.clientY - touchStartY);
        if (dx < -18 && dy < 30) {
          const shift = Math.max(-56, dx);
          el.style.transform = `translateX(${shift}px)`;
          if (dx < -46 && !swipedReply) {
            swipedReply = true;
          }
        }
      }, { passive: true });

      bubble.addEventListener('touchend', () => {
        el.style.transform = '';
        if (swipedReply) {
          setComposerReply(composerTarget, msg);
        }
      });
    }
  }

  function createRichMessageElement(msg, contextType = 'room', composerTarget = 'room', friendId = null) {
    const el = document.createElement('div');
    el.dataset.msgId = msg.id || '';

    if (msg.system) {
      el.className = 'chat-msg system';
      el.textContent = msg.text;
      return el;
    }

    const uid = msg.fromId || msg.user?.id || '';
    const isOwn = !!(state.user && uid === state.user.id);
    const u = msg.user || msg.sender || (isOwn ? state.user : {});
    el.className = `chat-msg ${isOwn ? 'own' : ''}`;
    el.dataset.authorId = uid;
    el.dataset.dayKey = getMsgDayKey(msg.createdAt);
    el.dataset.createdAt = msg.createdAt || '';
    el.dataset.msgSig = JSON.stringify({
      t: msg.text,
      e: msg.editedAt,
      v: msg.viewed,
      r: msg.read,
      rx: msg.reactions
    });

    el.innerHTML = `
      <div class="chat-av" style="background:${safeColor(u?.color || '#00e676')}">${avatarInnerHtml(u)}</div>
      <div class="chat-msg-body">
        <div class="chat-bubble">
          ${buildRichBubbleInner(msg, { showAuthor: contextType === 'room', isOwn, contextType })}
        </div>
      </div>
    `;

    bindRichMessageEvents(el, msg, contextType, composerTarget, friendId);
    return el;
  }

  // Group consecutive messages from the same sender and insert day dividers
  function refreshMessageGrouping(container) {
    if (!container) return;
    container.querySelectorAll('.chat-day-divider').forEach(d => d.remove());
    const items = Array.from(container.querySelectorAll('.chat-msg'));
    let lastDayKey = '';
    for (let i = 0; i < items.length; i++) {
      const cur = items[i];
      const prev = items[i - 1];
      const next = items[i + 1];
      const curDay = cur.dataset.dayKey || '';
      if (curDay && curDay !== lastDayKey) {
        const div = document.createElement('div');
        div.className = 'chat-day-divider';
        div.dataset.day = curDay;
        div.innerHTML = `<span>${esc(formatMsgDayLabel(cur.dataset.createdAt))}</span>`;
        container.insertBefore(div, cur);
        lastDayKey = curDay;
      }
      const curAuthor = cur.dataset.authorId;
      if (!curAuthor || cur.classList.contains('system')) continue;
      const samePrev = prev && !prev.classList.contains('system') && prev.dataset.authorId === curAuthor && (prev.dataset.dayKey || '') === curDay;
      const sameNext = next && !next.classList.contains('system') && next.dataset.authorId === curAuthor && (next.dataset.dayKey || '') === curDay;
      cur.classList.toggle('grouped-prev', !!samePrev);
      cur.classList.toggle('grouped-next', !!sameNext);
    }
    const typingRow = container.querySelector('.chat-typing-row');
    if (typingRow) container.appendChild(typingRow);
  }

  // ================= LIVE TYPING INDICATOR ENGINE (DM & ROOM CHAT) =================
  const dmTypingUsers = new Map(); // friendId -> { displayName, avatar, avatarUrl, color, timer }
  const roomTypingUsers = new Map(); // userId -> { displayName, avatar, avatarUrl, color, timer }
  const localTypingTimers = new Map(); // key -> { lastSent, stopTimer }

  function renderTypingDotsHtml() {
    return '<span class="typing-dots"><span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span></span>';
  }

  function updateChatBoxTypingBubble(boxId, typers) {
    const box = $(boxId);
    if (!box) return;
    let row = box.querySelector('.chat-typing-row');
    if (!typers || typers.length === 0) {
      if (row) row.remove();
      return;
    }
    const nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) < 120;
    const first = typers[0];
    const labelText = boxId === 'chatMessages'
      ? (typers.length === 1 ? `${first.displayName} печатает` : `${first.displayName} и ещё ${typers.length - 1} печатают`)
      : '';
    if (!row) {
      row = document.createElement('div');
      row.className = 'chat-typing-row';
      box.appendChild(row);
    } else if (box.lastElementChild !== row) {
      box.appendChild(row);
    }
    row.innerHTML = `
      <div class="chat-av" style="background:${safeColor(first.color || '#00e676')}">${avatarInnerHtml(first)}</div>
      <div class="chat-typing-bubble">
        ${labelText ? `<span class="chat-typing-label">${esc(labelText)}</span>` : ''}
        ${renderTypingDotsHtml()}
      </div>
    `;
    if (nearBottom) {
      box.scrollTop = box.scrollHeight;
    }
  }

  function syncDmTypingUi(friendId) {
    const entry = dmTypingUsers.get(friendId);
    const typers = entry ? [entry] : [];
    if (activeDmFriendId === friendId) {
      updateChatBoxTypingBubble('dmMessages', typers);
      const friend = state.friends.find(x => x.id === friendId);
      if (friend) updateDmHeader(friend);
    }
    if (roomActiveDmFriendId === friendId) {
      updateChatBoxTypingBubble('roomDmMessages', typers);
    }
    renderFriendsView();
    renderRoomDmFriendsList();
  }

  function syncRoomTypingUi() {
    const typers = Array.from(roomTypingUsers.values());
    updateChatBoxTypingBubble('chatMessages', typers);
  }

  function emitLocalTyping(kind, targetId = '', isTyping = true) {
    if (!socket || !socket.connected || !state.user) return;
    const key = `${kind}:${targetId}`;
    const prev = localTypingTimers.get(key) || { lastSent: 0, stopTimer: null };
    clearTimeout(prev.stopTimer);

    if (!isTyping) {
      if (prev.lastSent > 0) {
        if (kind === 'dm' && targetId) socket.emit('dm:typing', { toId: targetId, typing: false });
        else if (kind === 'room') socket.emit('chat:typing', { typing: false });
      }
      localTypingTimers.delete(key);
      return;
    }

    const now = Date.now();
    if (now - prev.lastSent > 1400) {
      prev.lastSent = now;
      if (kind === 'dm' && targetId) socket.emit('dm:typing', { toId: targetId, typing: true });
      else if (kind === 'room') socket.emit('chat:typing', { typing: true });
    }
    prev.stopTimer = setTimeout(() => {
      emitLocalTyping(kind, targetId, false);
    }, 2600);
    localTypingTimers.set(key, prev);
  }

  socket.on('dm:typing_state', ({ fromId, displayName, avatar, avatarUrl, color, typing }) => {
    if (!fromId || (state.user && fromId === state.user.id)) return;
    const existing = dmTypingUsers.get(fromId);
    if (existing?.timer) clearTimeout(existing.timer);
    if (typing) {
      const timer = setTimeout(() => {
        dmTypingUsers.delete(fromId);
        syncDmTypingUi(fromId);
      }, 3600);
      dmTypingUsers.set(fromId, { id: fromId, displayName: displayName || 'Друг', avatar, avatarUrl, color, timer });
    } else {
      dmTypingUsers.delete(fromId);
    }
    syncDmTypingUi(fromId);
  });

  socket.on('chat:typing_state', ({ userId, displayName, avatar, avatarUrl, color, typing }) => {
    if (!userId || (state.user && userId === state.user.id)) return;
    const existing = roomTypingUsers.get(userId);
    if (existing?.timer) clearTimeout(existing.timer);
    if (typing) {
      const timer = setTimeout(() => {
        roomTypingUsers.delete(userId);
        syncRoomTypingUi();
      }, 3600);
      roomTypingUsers.set(userId, { id: userId, displayName: displayName || 'Участник', avatar, avatarUrl, color, timer });
    } else {
      roomTypingUsers.delete(userId);
    }
    syncRoomTypingUi();
  });

  function updateChatMessageDom(msg, contextType = 'room') {
    if (!msg || !msg.id) return;
    document.querySelectorAll(`[data-msg-id="${CSS.escape(msg.id)}"]`).forEach(existing => {
      const parent = existing.parentElement;
      const parentId = parent?.id || '';
      const composerTarget = parentId === 'roomDmMessages' ? 'roomDm' : (parentId === 'dmMessages' ? 'dm' : 'room');
      const friendId = composerTarget === 'roomDm' ? roomActiveDmFriendId : activeDmFriendId;
      const fresh = createRichMessageElement(msg, contextType, composerTarget, friendId);
      existing.replaceWith(fresh);
      refreshMessageGrouping(parent);
    });
  }

  function removeChatMessageDom(messageId) {
    if (!messageId) return;
    document.querySelectorAll(`[data-msg-id="${CSS.escape(messageId)}"]`).forEach(existing => {
      const parent = existing.parentElement;
      existing.remove();
      refreshMessageGrouping(parent);
    });
  }

  function syncRoomMessagesFromPoll(messages) {
    const box = $('chatMessages');
    if (!box) return;
    const validIds = new Set(messages.map(m => m.id));
    box.querySelectorAll('.chat-msg[data-msg-id]').forEach(el => {
      if (el.dataset.msgId && !validIds.has(el.dataset.msgId)) el.remove();
    });
    messages.forEach(m => {
      const existing = box.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`);
      if (!existing) {
        appendChatMessage(m, true);
      } else {
        const nextSig = JSON.stringify({ t: m.text, e: m.editedAt, v: m.viewed, r: m.read, rx: m.reactions });
        if (existing.dataset.msgSig !== nextSig) {
          updateChatMessageDom(m, 'room');
        }
      }
    });
    refreshMessageGrouping(box);
  }

  function syncDmMessagesFromPoll(friendId, messages) {
    ['dmMessages', 'roomDmMessages'].forEach(boxId => {
      const box = $(boxId);
      if (!box) return;
      const isTarget = (boxId === 'dmMessages' && activeDmFriendId === friendId) ||
                       (boxId === 'roomDmMessages' && roomActiveDmFriendId === friendId);
      if (!isTarget) return;
      const validIds = new Set(messages.map(m => m.id));
      box.querySelectorAll('.chat-msg[data-msg-id]').forEach(el => {
        if (el.dataset.msgId && !validIds.has(el.dataset.msgId)) el.remove();
      });
      messages.forEach(m => {
        const existing = box.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`);
        if (!existing) {
          if (box.querySelector('div[style*="text-align:center"]')) box.innerHTML = '';
          const compTarget = boxId === 'roomDmMessages' ? 'roomDm' : 'dm';
          box.appendChild(createRichMessageElement(m, 'dm', compTarget, friendId));
          box.scrollTop = box.scrollHeight;

          if (state.user && m.fromId !== state.user.id && !notifiedDmIds.has(m.id)) {
            notifiedDmIds.add(m.id);
            const friend = state.friends.find(x => x.id === friendId) || m.sender || { id: friendId, displayName: 'Друг' };
            const preview = m.text || (m.viewOnce ? 'Одноразовое фото' : 'Фотография');
            triggerAppNotification({
              title: friend.displayName || 'Друг',
              body: preview,
              user: friend,
              data: { friendId, tag: 'dm-msg-' + m.id },
              onClick: () => {
                if (state.currentView === 'room') {
                  setMobileRoomTab('dms');
                  openRoomDmChat(friendId);
                } else {
                  switchView('friends');
                  openFriendChat(friendId);
                }
              }
            });
          }
        } else {
          const nextSig = JSON.stringify({ t: m.text, e: m.editedAt, v: m.viewed, r: m.read, rx: m.reactions });
          if (existing.dataset.msgSig !== nextSig) {
            updateChatMessageDom(m, 'dm');
          }
        }
      });
      refreshMessageGrouping(box);
    });
  }

  // ================= ROOM UI: HEADER, CHAT, REACTIONS, PARTICIPANTS =================
  function updateVoiceSettingsUi() {
    const active = !!state.voiceActive;
    const voiceToggleBtn = $('voiceToggleBtn');
    if (voiceToggleBtn) voiceToggleBtn.classList.toggle('active', active);

    const voiceBtn = $('settingsVoiceToggleBtn');
    const quickVoiceBtn = $('roomQuickVoiceBtn');
    const voiceSub = $('settingsVoiceSub');
    const voiceBadge = $('settingsVoiceBadge');

    if (voiceBtn) voiceBtn.classList.toggle('active', active);
    if (quickVoiceBtn) {
      quickVoiceBtn.classList.toggle('voice-active', active);
      quickVoiceBtn.title = active ? 'Отключить микрофон' : 'Голосовой чат';
    }
    if (voiceSub) voiceSub.textContent = active ? 'Микрофон включен' : 'Микрофон отключен';
    if (voiceBadge) voiceBadge.textContent = active ? 'Отключить' : 'Включить';
  }

  function openRoomSettingsModal() {
    if (!state.room) return;
    const room = state.room;
    if ($('settingsRoomCode')) $('settingsRoomCode').textContent = `#${room.code}`;
    if ($('settingsModalRoomTitle')) $('settingsModalRoomTitle').textContent = room.name || 'Комната';
    if ($('settingsRoomNameInput')) $('settingsRoomNameInput').value = room.name || '';

    const isHost = !!(state.user && (
      room.hostId === state.user.id ||
      room.creatorId === state.user.id ||
      !room.hostId ||
      (Array.isArray(room.participants) && room.participants.length <= 1)
    ));
    const hostGroup = $('settingsHostGroup');
    if (hostGroup) hostGroup.style.display = isHost ? 'flex' : 'none';

    const hostOnlyToggle = $('settingsHostOnlyToggle');
    if (hostOnlyToggle) hostOnlyToggle.checked = !!room.hostOnlyControl;
    const hostOnlySub = $('settingsHostOnlySub');
    if (hostOnlySub) {
      hostOnlySub.textContent = room.hostOnlyControl
        ? 'Только создатель ставит паузу и меняет видео'
        : 'Зрители могут ставить паузу и менять видео';
    }

    const privBadge = $('settingsModalPrivacyBadge');
    if (privBadge) {
      privBadge.textContent = room.isPublic ? 'Публичная' : 'Приватная';
      privBadge.className = `badge tiny ${room.isPublic ? 'accent' : ''}`;
    }

    const privAction = $('settingsPrivacyAction');
    if (privAction) {
      privAction.textContent = room.isPublic ? 'Сделать приватной' : 'Сделать публичной';
    }

    const privIcon = $('settingsPrivacyIcon');
    if (privIcon) {
      privIcon.innerHTML = room.isPublic
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    }

    const privSub = $('settingsPrivacySub');
    if (privSub) {
      privSub.textContent = room.isPublic ? 'В общем каталоге комнат' : 'Доступ только по прямой ссылке';
    }

    updateVoiceSettingsUi();
    openModal('roomSettingsModal');
  }

  function toggleRoomPrivacy() {
    if (!state.room) return;
    const nextPublic = !state.room.isPublic;
    state.room.isPublic = nextPublic;
    socket.emit('room:settings', { isPublic: nextPublic });
    if (!socket.connected) {
      api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ settings: { isPublic: nextPublic } })
      }).catch(() => {});
    }
    const privBadge = $('settingsModalPrivacyBadge');
    if (privBadge) {
      privBadge.textContent = nextPublic ? 'Публичная' : 'Приватная';
      privBadge.className = `badge tiny ${nextPublic ? 'accent' : ''}`;
    }
    const roomBadge = $('roomPrivacyBadge');
    if (roomBadge) {
      roomBadge.textContent = nextPublic ? 'Публичная' : 'Приватная';
      roomBadge.className = `badge tiny ${nextPublic ? 'accent' : ''}`;
    }
    const privAction = $('settingsPrivacyAction');
    if (privAction) privAction.textContent = nextPublic ? 'Сделать приватной' : 'Сделать публичной';
    const privIcon = $('settingsPrivacyIcon');
    if (privIcon) {
      privIcon.innerHTML = nextPublic
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';
    }
    const privSub = $('settingsPrivacySub');
    if (privSub) privSub.textContent = nextPublic ? 'В общем каталоге комнат' : 'Доступ только по прямой ссылке';
  }

  function renderRoomHeader(room) {
    $('roomTitleText').textContent = room.name;
    const privBadge = $('roomPrivacyBadge');
    if (privBadge) {
      if (room.isPersonal) {
        privBadge.textContent = room.isPublic ? 'Личный зал · Публичная' : 'Личный зал';
        privBadge.className = 'badge tiny accent';
      } else {
        privBadge.textContent = room.isPublic ? 'Публичная' : 'Приватная';
        privBadge.className = `badge tiny ${room.isPublic ? 'accent' : ''}`;
      }
    }
    const codeDisplay = room.isPersonal ? `/room/${room.code}` : `#${room.code}`;
    $('roomCodeLabel').textContent = codeDisplay;
    if ($('roomCodeOptionsDisplay')) $('roomCodeOptionsDisplay').textContent = codeDisplay;
    if ($('settingsRoomCode')) $('settingsRoomCode').textContent = codeDisplay;
    $('roomSettingsBtn')?.classList.remove('hidden');
  }

  $('roomSettingsBtn')?.addEventListener('click', openRoomSettingsModal);
  $('roomQuickInviteBtn')?.addEventListener('click', () => $('inviteFriendsModalBtn')?.click());
  $('roomQuickVoiceBtn')?.addEventListener('click', () => {
    toggleVoiceChat();
    updateVoiceSettingsUi();
  });
  document.querySelectorAll('.room-settings-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.rsetTab;
      if (!targetTab) return;
      document.querySelectorAll('.room-settings-tab-btn').forEach((b) => {
        const isActive = b.dataset.rsetTab === targetTab;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', isActive ? 'true' : 'false');
      });
      document.querySelectorAll('.room-settings-tab-pane').forEach((p) => {
        p.classList.toggle('active', p.dataset.rsetPane === targetTab);
      });
    });
  });
  $('viewersInviteBtn')?.addEventListener('click', () => $('inviteFriendsModalBtn')?.click());
  $('settingsInviteFriendsBtn')?.addEventListener('click', () => {
    closeModal('roomSettingsModal');
    $('inviteFriendsModalBtn')?.click();
  });
  $('settingsVoiceToggleBtn')?.addEventListener('click', () => {
    toggleVoiceChat();
    updateVoiceSettingsUi();
  });
  $('settingsTogglePrivacyBtn')?.addEventListener('click', toggleRoomPrivacy);
  $('settingsSaveRoomNameBtn')?.addEventListener('click', () => {
    if (!state.room) return;
    const nextName = ($('settingsRoomNameInput')?.value || '').trim();
    if (!nextName) return;
    state.room.name = nextName;
    if ($('roomTitleText')) $('roomTitleText').textContent = nextName;
    if ($('settingsModalRoomTitle')) $('settingsModalRoomTitle').textContent = nextName;
    socket.emit('room:settings', { name: nextName });
    if (!socket.connected) {
      api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ settings: { name: nextName } })
      }).catch(() => {});
    }
    showToast('Название комнаты сохранено');
  });
  $('settingsRoomNameInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('settingsSaveRoomNameBtn')?.click();
    }
  });
  $('settingsHostOnlyToggle')?.addEventListener('change', (e) => {
    if (!state.room) return;
    const hostOnly = !!e.target.checked;
    state.room.hostOnlyControl = hostOnly;
    const hostOnlySub = $('settingsHostOnlySub');
    if (hostOnlySub) {
      hostOnlySub.textContent = hostOnly
        ? 'Только создатель ставит паузу и меняет видео'
        : 'Зрители могут ставить паузу и менять видео';
    }
    socket.emit('room:settings', { hostOnlyControl: hostOnly });
    if (!socket.connected) {
      api(`/api/rooms/${encodeURIComponent(state.room.code)}/sync`, {
        method: 'POST',
        body: JSON.stringify({ settings: { hostOnlyControl: hostOnly } })
      }).catch(() => {});
    }
  });
  $('settingsResyncBtn')?.addEventListener('click', () => {
    closeModal('roomSettingsModal');
    $('resyncPlayerBtn')?.click();
  });
  $('settingsTvRemoteBtn')?.addEventListener('click', () => {
    closeModal('roomSettingsModal');
    openModal('tvRemoteModal');
  });
  $('settingsLeaveRoomBtn')?.addEventListener('click', () => {
    closeModal('roomSettingsModal');
    leaveRoom();
  });

  function renderRoomParticipants(list) {
    const uniqMap = new Map();
    (list || []).forEach(p => { if (p && p.id) uniqMap.set(p.id, p); });
    const uniqueList = Array.from(uniqMap.values());
    $('roomUserCount').textContent = uniqueList.length;
    const mobCnt = $('roomUserCountMobile');
    if (mobCnt) mobCnt.textContent = uniqueList.length;
    const headCnt = $('roomViewersHeadCount');
    if (headCnt) headCnt.textContent = uniqueList.length;
    const container = $('roomParticipantsList');
    container.innerHTML = '';
    uniqueList.forEach(p => {
      const isHost = state.room && p.id === state.room.hostId;
      const row = document.createElement('div');
      row.className = 'user-row viewer-card-row';
      row.innerHTML = `
        <div class="user-row-left">
          <div class="viewer-avatar-wrap">
            <div class="avatar-circle" style="background:${safeColor(p.color || '#00e676')}">${avatarInnerHtml(p)}</div>
            <span class="viewer-online-dot"></span>
          </div>
          <div class="viewer-meta-col">
            <div class="user-row-name">
              <span>${esc(p.displayName)}</span>
              ${isHost ? '<span class="viewer-role-badge">Хост</span>' : ''}
              ${p.inVoice ? '<span class="viewer-voice-badge">В эфире</span>' : ''}
            </div>
            <div class="user-row-sub">@${esc(p.username)}</div>
          </div>
        </div>
        <svg class="viewer-row-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
      `;
      row.addEventListener('click', () => openUserCard(p.id));
      container.appendChild(row);
    });
  }

  function renderRoomMessages(messages) {
    const box = $('chatMessages');
    box.innerHTML = '';
    messages.forEach(m => {
      if (m.id) notifiedDmIds.add(m.id);
      appendChatMessage(m, false);
    });
  }

  function spawnVideoChatPill(msg) {
    if (!msg || msg.system || !msg.user) return;
    const overlay = $('videoChatOverlay');
    if (!overlay) return;
    const pill = document.createElement('div');
    pill.className = 'vchat-pill';
    const preview = msg.text || (msg.viewOnce ? 'Одноразовое фото' : 'Фото');
    pill.innerHTML = `<strong>${esc(msg.user.displayName)}:</strong> <span>${esc(preview)}</span>`;
    overlay.appendChild(pill);
    while (overlay.children.length > 3) {
      overlay.firstElementChild.remove();
    }
    setTimeout(() => {
      if (pill.parentNode) pill.remove();
    }, 4500);
  }

  function appendChatMessage(msg, isLive = false) {
    const box = $('chatMessages');
    if (msg.id && box.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)) return;
    if (msg.user?.id && roomTypingUsers.has(msg.user.id)) {
      const t = roomTypingUsers.get(msg.user.id);
      if (t?.timer) clearTimeout(t.timer);
      roomTypingUsers.delete(msg.user.id);
      syncRoomTypingUi();
    }
    const el = createRichMessageElement(msg, 'room', 'room', null);
    if (!msg.system && isLive) {
      spawnVideoChatPill(msg);
      const isOwn = state.user && msg.user?.id === state.user.id;
      if (!isOwn && (!msg.id || !notifiedDmIds.has(msg.id))) {
        if (msg.id) notifiedDmIds.add(msg.id);
        if (state.mobileRoomTab !== 'chat') {
          state.unreadChatCount++;
          const badge = $('chatUnreadBadge');
          if (badge) {
            badge.textContent = state.unreadChatCount;
            badge.classList.remove('hidden');
          }
        }
        const preview = msg.text || (msg.viewOnce ? 'Одноразовое фото' : 'Фотография');
        triggerAppNotification({
          title: `${msg.user?.displayName || 'Участник'} (в комнате)`,
          body: preview,
          user: msg.user,
          data: { roomCode: state.room?.code, tag: 'roomchat-' + (msg.id || Date.now()) },
          onClick: () => setMobileRoomTab('chat')
        });
      }
    }
    box.appendChild(el);
    refreshMessageGrouping(box);
    box.scrollTop = box.scrollHeight;
  }

  let roomChatSending = false;
  async function sendActiveRoomChat() {
    if (!state.room || roomChatSending) return;
    const input = $('chatInput');
    const text = getChatInputValue(input);
    const comp = composers.room;

    // Handle Edit Mode in Room Chat
    if (comp.editingMsg) {
      const editId = comp.editingMsg.id;
      if (!text) return;
      roomChatSending = true;
      try {
        if (socket.connected) {
          socket.emit('chat:edit', { messageId: editId, text });
        } else {
          const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}/chat/${encodeURIComponent(editId)}`, {
            method: 'PUT',
            body: JSON.stringify({ text })
          });
          if (res.message) updateChatMessageDom(res.message, 'room');
        }
        clearChatInput(input);
        comp.editingMsg = null;
        renderComposerBar('room');
      } catch (err) {
        showToast(err.message);
      } finally {
        roomChatSending = false;
      }
      return;
    }

    if (!text && !comp.imageUrl) return;

    const payload = {
      text,
      imageUrl: comp.imageUrl || '',
      viewOnce: !!comp.viewOnce,
      replyTo: comp.replyTo || null
    };

    roomChatSending = true;
    const sendBtn = $('chatSendBtn');
    if (sendBtn) sendBtn.disabled = true;
    try {
      const res = await api(`/api/rooms/${encodeURIComponent(state.room.code)}/chat`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      // Clear draft ONLY after server confirms delivery so network blips never destroy user input
      clearChatInput(input);
      emitLocalTyping('room', '', false);
      focusChatInput(input);
      comp.imageUrl = '';
      comp.viewOnce = false;
      comp.replyTo = null;
      renderComposerBar('room');
      if (res.message) appendChatMessage(res.message, false);
    } catch (err) {
      showToast(err.message || 'Не удалось отправить сообщение');
    } finally {
      roomChatSending = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  attachChatInputHandlers('chatInput', 'chatSendBtn', sendActiveRoomChat);
  $('chatInput')?.addEventListener('input', (e) => {
    const val = (e.target.value || '').trim();
    emitLocalTyping('room', '', val.length > 0);
  });

  // Mobile Room Quick Switcher (💬 Чат | 🎬 Серии | 👥 Зрители | 💌 Друзья | ⚙️ Опции)
  function setMobileRoomTab(tabName) {
    state.mobileRoomTab = tabName;
    const layout = document.querySelector('.room-layout');
    document.querySelectorAll('.m-rtab').forEach(b => {
      b.classList.toggle('active', b.dataset.mrtab === tabName);
    });
    if (tabName === 'z01') {
      layout?.classList.add('mobile-tab-z01');
      $('z01Panel')?.classList.remove('hidden');
    } else {
      layout?.classList.remove('mobile-tab-z01');
      const validTabs = ['chat', 'users', 'dms', 'options'];
      const rtab = validTabs.includes(tabName) ? tabName : 'chat';
      document.querySelectorAll('.side-tab').forEach(t => t.classList.toggle('active', t.dataset.rtab === rtab));
      document.querySelectorAll('.rtab-content').forEach(c => c.classList.remove('active'));
      $(`rtab-${rtab}`)?.classList.add('active');
      if (rtab === 'chat') {
        state.unreadChatCount = 0;
        $('chatUnreadBadge')?.classList.add('hidden');
        const box = $('chatMessages');
        if (box) box.scrollTop = box.scrollHeight;
      } else if (rtab === 'dms') {
        renderRoomDmFriendsList();
      } else if (rtab === 'options') {
        openRoomSettingsModal();
      }
    }
    if (state.room) saveWatchState(true);
  }

  document.querySelectorAll('.m-rtab').forEach(btn => {
    btn.addEventListener('click', () => setMobileRoomTab(btn.dataset.mrtab));
  });

  // Mobile Landscape auto-switch to Chat
  function checkMobileOrientation() {
    const isLandscape = window.innerWidth > window.innerHeight && window.innerHeight <= 600;
    if (isLandscape) {
      document.body.classList.add('mobile-landscape');
      // If currently viewing room, immediately switch to Chat tab
      if (state.room || $('view-room')?.classList.contains('active')) {
        setMobileRoomTab('chat');
      }
    } else {
      document.body.classList.remove('mobile-landscape');
    }
  }
  window.addEventListener('resize', checkMobileOrientation);
  window.addEventListener('orientationchange', () => {
    setTimeout(checkMobileOrientation, 60);
    setTimeout(checkMobileOrientation, 220);
  });

  // Desktop Sidebar tabs (💬 Чат | 👥 Зрители | 💌 Друзья | ⚙️ Опции)
  document.querySelectorAll('.side-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      const rtab = tab.dataset.rtab;
      document.querySelectorAll('.side-tab').forEach(t => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.rtab-content').forEach(c => c.classList.remove('active'));
      $(`rtab-${rtab}`)?.classList.add('active');
      if (rtab === 'chat') {
        state.unreadChatCount = 0;
        $('chatUnreadBadge')?.classList.add('hidden');
        const box = $('chatMessages');
        if (box) box.scrollTop = box.scrollHeight;
      } else if (rtab === 'dms') {
        renderRoomDmFriendsList();
      } else if (rtab === 'options') {
        openRoomSettingsModal();
      }
    });
  });

  // Floating Reactions
  document.querySelectorAll('.emoji-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      socket.emit('room:reaction', { emoji: btn.dataset.emoji });
      if (!socket.connected) spawnFloatingEmoji(btn.dataset.emoji);
    });
  });

  function spawnFloatingEmoji(emoji) {
    const layer = $('reactionsLayer');
    const el = document.createElement('div');
    el.className = 'floating-emoji';
    el.textContent = emoji;
    el.style.left = `${15 + Math.random() * 70}%`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 2600);
  }

  // ================= FRIENDS & PRIVATE CHAT (DMs) =================
  let activeDmFriendId = null;
  let roomActiveDmFriendId = null;

  function formatMsgTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }

  function formatDialogListTime(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts) || ts);
    if (isNaN(d.getTime())) return '';
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const msgDayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((todayStart - msgDayStart) / 86400000);
    if (diffDays <= 0) {
      return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    }
    if (diffDays < 7) {
      const daysShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      return daysShort[d.getDay()];
    }
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    if (d.getFullYear() === now.getFullYear()) {
      return `${dd}.${mm}`;
    }
    return `${dd}.${mm}.${String(d.getFullYear()).slice(-2)}`;
  }

  function updateDmBadges() {
    const unreadDmTotal = (state.friends || []).reduce((acc, f) => acc + (f.unreadCount || 0), 0);
    const totalNavBadge = (state.incomingRequests?.length || 0) + unreadDmTotal;

    const reqBadge = $('friendsReqBadge');
    if (totalNavBadge > 0) {
      reqBadge.textContent = totalNavBadge;
      reqBadge.classList.remove('hidden');
    } else {
      reqBadge.classList.add('hidden');
    }

    ['roomDmBadge', 'roomDmBadgeMobile'].forEach(id => {
      const b = $(id);
      if (!b) return;
      if (unreadDmTotal > 0) {
        b.textContent = unreadDmTotal;
        b.classList.remove('hidden');
      } else {
        b.classList.add('hidden');
      }
    });
  }

  async function inviteFriendToCurrentRoom(friendId) {
    if (!state.room || !friendId) return;
    if (socket.connected) {
      socket.emit('room:invite', { friendId });
    } else {
      try {
        await api(`/api/rooms/${encodeURIComponent(state.room.code)}/invite`, {
          method: 'POST',
          body: JSON.stringify({ friendId })
        });
        showToast('Приглашение отправлено другу');
      } catch (e) {
        showToast(e.message);
      }
    }
  }

  async function loadFriends() {
    if (!state.user) {
      $('friendsList').innerHTML = '<div style="color:var(--text-muted);padding:20px 0;">Войдите в аккаунт, чтобы добавлять друзей и переписываться с ними.</div>';
      return;
    }
    if (friendsPollInFlight) return;
    friendsPollInFlight = true;
    try {
      const data = await api('/api/friends');
      const newFriends = data.friends || [];
      const newIncoming = data.incoming || [];
      const serverNotifs = data.notifications || [];

      // Detect new incoming DMs & friend requests for notifications
      for (const f of newFriends) {
        const incomingCandidates = Array.isArray(f.recentIncoming) && f.recentIncoming.length > 0
          ? f.recentIncoming
          : (f.lastMessage && f.lastMessage.fromId !== state.user.id ? [f.lastMessage] : []);

        for (const msgItem of incomingCandidates) {
          if (!msgItem || !msgItem.id || msgItem.fromId === state.user.id) continue;
          if (!initialFriendsLoaded) {
            markDmNotified(msgItem.id);
          } else if (!notifiedDmIds.has(msgItem.id)) {
            markDmNotified(msgItem.id);
            triggerAppNotification({
              title: f.displayName,
              body: msgItem.text || 'Новое сообщение',
              user: f,
              data: { friendId: f.id, tag: 'dm-msg-' + msgItem.id },
              onClick: () => {
                if (state.currentView === 'room') {
                  setMobileRoomTab('dms');
                  openRoomDmChat(f.id);
                } else {
                  switchView('friends');
                  openFriendChat(f.id);
                }
              }
            });
            if (activeDmFriendId === f.id || roomActiveDmFriendId === f.id) {
              pollActiveDmChat();
            }
          }
        }
      }

      for (const req of newIncoming) {
        if (!initialFriendsLoaded) {
          notifiedReqIds.add(req.id);
        } else if (!notifiedReqIds.has(req.id)) {
          notifiedReqIds.add(req.id);
          triggerAppNotification({
            title: 'Новая заявка в друзья',
            body: `${req.user.displayName} (@${req.user.username}) хочет добавить вас в друзья`,
            user: req.user,
            kind: 'invite',
            data: { view: 'friends', tag: 'freq-' + req.id },
            onClick: () => switchView('friends')
          });
        }
      }

      for (const n of serverNotifs) {
        if (!n) continue;
        if (!initialFriendsLoaded) {
          if (n.id) notifiedEventIds.add(n.id);
          if (n.msgId) markDmNotified(n.msgId);
          continue;
        }
        if (n.id && notifiedEventIds.has(n.id)) continue;
        if (n.id) notifiedEventIds.add(n.id);

        if (n.type === 'room_invite' && n.invitePayload) {
          const { from, room } = n.invitePayload;
          triggerAppNotification({
            title: `${from.displayName} зовёт в комнату`,
            body: `Смотреть вместе: «${room.mediaTitle}»`,
            user: from,
            kind: 'invite',
            data: { roomCode: room.code, tag: 'invite-' + (n.id || room.code) },
            onClick: () => joinRoomByCode(room.code)
          });
        } else if (n.type === 'dm_message') {
          if (!n.msgId || !notifiedDmIds.has(n.msgId)) {
            if (n.msgId) markDmNotified(n.msgId);
            const senderId = n.fromId || n.from?.id;
            triggerAppNotification({
              title: n.title || n.from?.displayName || 'Новое сообщение',
              body: n.body || 'Новое сообщение',
              user: n.from,
              data: { friendId: senderId, tag: 'dm-msg-' + (n.msgId || n.id || Date.now()) },
              onClick: () => {
                if (!senderId) return switchView('friends');
                if (state.currentView === 'room') {
                  setMobileRoomTab('dms');
                  openRoomDmChat(senderId);
                } else {
                  switchView('friends');
                  openFriendChat(senderId);
                }
              }
            });
            if (senderId && (activeDmFriendId === senderId || roomActiveDmFriendId === senderId)) {
              pollActiveDmChat();
            }
          }
        } else if (n.title) {
          triggerAppNotification({
            title: n.title,
            body: n.body || '',
            kind: 'invite',
            data: { tag: 'ntf-' + (n.id || Date.now()) },
            onClick: () => switchView('friends')
          });
        }
      }

      initialFriendsLoaded = true;
      state.friends = newFriends;
      state.incomingRequests = newIncoming;
      state.outgoingRequests = data.outgoing || [];

      updateDmBadges();
      renderFriendsView();
      renderRoomDmFriendsList();

      if (activeDmFriendId) {
        const f = state.friends.find(x => x.id === activeDmFriendId);
        if (f) updateDmHeader(f);
      }
    } catch {} finally {
      friendsPollInFlight = false;
    }
  }

  // Event-driven architecture: only run lightweight 10s fallback polling when Socket.IO is disconnected and page is visible (zero bgWorker!)
  let lastFriendsRenderSig = '';
  function runFallbackSyncTick() {
    if (!state.user || document.hidden || socket.connected) return;
    loadFriends();
    pollActiveDmChat(false);
  }
  setInterval(runFallbackSyncTick, 10000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.user) {
      loadFriends();
      loadNotifications({ silent: state.currentView !== 'notifications' });
      pollActiveDmChat(true);
    }
  });
  window.addEventListener('focus', () => {
    if (state.user && !socket.connected) {
      loadFriends();
      pollActiveDmChat(true);
    }
  });

  function renderFriendsView() {
    const sig = JSON.stringify({
      active: activeDmFriendId,
      typing: Array.from(dmTypingUsers.keys()),
      inc: state.incomingRequests.map(r => r.id),
      fr: state.friends.map(f => [f.id, f.online, f.unreadCount, f.currentRoom?.code || '', f.lastMessage?.id || '', f.displayName])
    });
    if (sig === lastFriendsRenderSig) return;
    lastFriendsRenderSig = sig;
    // Incoming requests
    const incBlock = $('incomingRequestsBlock');
    const incList = $('incomingRequestsList');
    if (state.incomingRequests.length > 0) {
      incBlock.classList.remove('hidden');
      incList.innerHTML = '';
      state.incomingRequests.forEach(req => {
        const row = document.createElement('div');
        row.className = 'user-row';
        row.innerHTML = `
          <div class="user-row-left" style="cursor:pointer;">
            <div class="avatar-circle" style="background:${safeColor(req.user.color)}">${avatarInnerHtml(req.user)}</div>
            <div>
              <div class="user-row-name">${esc(req.user.displayName)}</div>
              <div class="user-row-sub">@${esc(req.user.username)}</div>
            </div>
          </div>
          <div style="display:flex;gap:6px;">
            <button class="pill-btn tiny accent" data-accept="${esc(req.id)}">Принять</button>
            <button class="pill-btn tiny" data-decline="${esc(req.id)}">✕</button>
          </div>
        `;
        row.querySelector('.user-row-left').onclick = () => openUserCard(req.user.id);
        row.querySelector('[data-accept]').onclick = () => respondFriend(req.id, true);
        row.querySelector('[data-decline]').onclick = () => respondFriend(req.id, false);
        incList.appendChild(row);
      });
    } else {
      incBlock.classList.add('hidden');
    }

    // Friends list
    const fList = $('friendsList');
    fList.innerHTML = '';
    if (state.friends.length === 0) {
      fList.innerHTML = '<div style="color:var(--text-muted);padding:16px 0;">У вас пока нет друзей. Найдите друга по логину выше!</div>';
      return;
    }

    state.friends.forEach(f => {
      const row = document.createElement('div');
      row.className = `user-row ${activeDmFriendId === f.id ? 'active-dm' : ''}`;
      row.style.cursor = 'pointer';
      const isFriendTyping = dmTypingUsers.has(f.id);
      const roomStatus = f.currentRoom
        ? `Смотрит: ${f.currentRoom.mediaTitle}`
        : (f.lastMessage ? `${f.lastMessage.fromId === state.user?.id ? 'Вы: ' : ''}${f.lastMessage.text}` : (f.online ? 'В сети' : 'Не в сети'));
      const subHtml = isFriendTyping
        ? `<span class="dm-typing-status"><span>печатает</span>${renderTypingDotsHtml()}</span>`
        : esc(roomStatus);
      const lastTimeLabel = f.lastMessage?.createdAt ? formatDialogListTime(f.lastMessage.createdAt) : '';

      row.innerHTML = `
        <div class="user-row-left">
          <span class="status-dot ${f.online ? 'online' : ''}"></span>
          <div class="avatar-circle" style="background:${safeColor(f.color)}">${avatarInnerHtml(f)}</div>
          <div style="min-width:0;">
            <div class="user-row-name">${esc(f.displayName)}</div>
            <div class="user-row-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:190px;">${subHtml}</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
          ${f.currentRoom ? `<button class="pill-btn tiny accent" data-join-friend="${esc(f.currentRoom.code)}" title="Войти в комнату друга"><svg viewBox="0 0 24 24" fill="currentColor" style="width:12px;height:12px;display:block;"><polygon points="6 4 20 12 6 20 6 4"/></svg></button>` : ''}
          ${f.unreadCount > 0 ? `<span class="nav-badge inline-badge">${f.unreadCount}</span>` : ''}
          ${lastTimeLabel ? `<span class="dialog-time-label">${esc(lastTimeLabel)}</span>` : ''}
        </div>
      `;
      row.addEventListener('click', (e) => {
        if (e.target.closest('[data-join-friend]')) return;
        openFriendChat(f.id);
      });
      const joinBtn = row.querySelector('[data-join-friend]');
      if (joinBtn) joinBtn.onclick = (e) => {
        e.stopPropagation();
        joinRoomByCode(f.currentRoom.code);
      };
      fList.appendChild(row);
    });
  }

  function updateDmHeader(friend) {
    setAvatarElement($('dmFriendAvatar'), friend);
    $('dmFriendName').textContent = friend.displayName;
    if ($('dmFriendStatus')) {
      if (dmTypingUsers.has(friend.id)) {
        $('dmFriendStatus').innerHTML = `<span class="dm-typing-status"><span>печатает</span>${renderTypingDotsHtml()}</span>`;
      } else if (friend.currentRoom) {
        $('dmFriendStatus').innerHTML = `<span class="dm-status-dot online"></span><span>Смотрит: ${esc(friend.currentRoom.mediaTitle)}</span>`;
      } else if (friend.online) {
        $('dmFriendStatus').innerHTML = '<span class="dm-status-dot online"></span><span>В сети</span>';
      } else {
        $('dmFriendStatus').innerHTML = '<span class="dm-status-dot"></span><span>Не в сети</span>';
      }
    }
    $('dmFriendHeaderMeta').onclick = () => openUserCard(friend.id);

    const joinBtn = $('dmJoinRoomBtn');
    if (friend.currentRoom) {
      joinBtn.classList.remove('hidden');
      joinBtn.onclick = () => joinRoomByCode(friend.currentRoom.code);
    } else {
      joinBtn.classList.add('hidden');
    }

    const invBtn = $('dmInviteRoomBtn');
    if (state.room) {
      invBtn.classList.remove('hidden');
      invBtn.onclick = () => inviteFriendToCurrentRoom(friend.id);
    } else {
      invBtn.classList.add('hidden');
    }
  }

  let dmOpenSeq = 0;
  async function openFriendChat(friendId) {
    const seq = ++dmOpenSeq;
    activeDmFriendId = friendId;
    $('friendsLayout')?.classList.add('chat-open');
    document.body.classList.add('in-friends-chat');
    $('dmEmptyPrompt')?.classList.add('hidden');
    $('dmActiveBox')?.classList.remove('hidden');

    const localFriend = state.friends.find(x => x.id === friendId);
    if (localFriend) {
      localFriend.unreadCount = 0;
      updateDmHeader(localFriend);
    }
    updateDmBadges();
    renderFriendsView();

    const box = $('dmMessages');
    box.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:20px;">Загрузка переписки...</div>';

    try {
      const data = await api(`/api/dms/${encodeURIComponent(friendId)}`);
      if (seq !== dmOpenSeq || activeDmFriendId !== friendId) return;
      if (data.friend) updateDmHeader(data.friend);
      box.innerHTML = '';
      const msgs = data.messages || [];
      if (msgs.length === 0) {
        box.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:24px;font-size:0.84rem;">Сообщений пока нет. Напишите привет или отправьте фото!</div>';
      } else {
        msgs.forEach(m => {
          if (m.id) notifiedDmIds.add(m.id);
          box.appendChild(createRichMessageElement(m, 'dm', 'dm', friendId));
        });
        refreshMessageGrouping(box);
        box.scrollTop = box.scrollHeight;
      }
      focusChatInput('dmInput');
    } catch (e) {
      if (seq !== dmOpenSeq) return;
      box.innerHTML = `<div class="state-card"><p>${esc(e.message || 'Ошибка загрузки чата')}</p><button type="button" class="btn primary tiny" id="retryDmLoadBtn">Повторить</button></div>`;
      $('retryDmLoadBtn')?.addEventListener('click', () => openFriendChat(friendId));
    }
  }

  $('dmBackBtn')?.addEventListener('click', () => {
    $('friendsLayout')?.classList.remove('chat-open');
    document.body.classList.remove('in-friends-chat');
  });

  let dmSending = false;
  async function submitDirectMessageForm(friendId, inputId, composerKey) {
    if (!friendId || dmSending) return;
    const input = $(inputId);
    const text = getChatInputValue(input);
    const comp = composers[composerKey];

    // Handle Edit Mode in Direct Messages
    if (comp && comp.editingMsg) {
      const editId = comp.editingMsg.id;
      if (!text) return;
      dmSending = true;
      try {
        if (socket.connected) {
          socket.emit('dm:edit', { friendId, messageId: editId, text });
        } else {
          const res = await api(`/api/dms/${encodeURIComponent(friendId)}/${encodeURIComponent(editId)}`, {
            method: 'PUT',
            body: JSON.stringify({ text })
          });
          if (res.message) updateChatMessageDom(res.message, 'dm');
        }
        clearChatInput(input);
        comp.editingMsg = null;
        renderComposerBar(composerKey);
      } catch (err) {
        showToast(err.message);
      } finally {
        dmSending = false;
      }
      return;
    }

    if (!text && (!comp || !comp.imageUrl)) return;

    const payload = {
      toId: friendId,
      text,
      imageUrl: comp?.imageUrl || '',
      viewOnce: !!comp?.viewOnce,
      replyTo: comp?.replyTo || null
    };

    dmSending = true;
    try {
      const res = await api(`/api/dms/${encodeURIComponent(friendId)}`, {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      // Clear draft only after confirmed send
      clearChatInput(input);
      emitLocalTyping('dm', friendId, false);
      focusChatInput(input);
      if (comp) {
        comp.imageUrl = '';
        comp.viewOnce = false;
        comp.replyTo = null;
        renderComposerBar(composerKey);
      }
      if (res.message) handleIncomingOrOutgoingDm(res.message);
    } catch (err) {
      showToast(err.message || 'Не удалось отправить сообщение');
    } finally {
      dmSending = false;
    }
  }

  attachChatInputHandlers('dmInput', 'dmSendBtn', () => {
    submitDirectMessageForm(activeDmFriendId, 'dmInput', 'dm');
  });
  $('dmInput')?.addEventListener('input', (e) => {
    if (!activeDmFriendId) return;
    const val = (e.target.value || '').trim();
    emitLocalTyping('dm', activeDmFriendId, val.length > 0);
  });

  // Friends Private Chat inside Watch Party Room (#rtab-dms)
  function renderRoomDmFriendsList() {
    const container = $('roomDmFriendsList');
    if (!container) return;
    container.innerHTML = '';
    if (!state.friends.length) {
      container.innerHTML = '<div style="color:var(--text-muted);padding:16px;font-size:0.84rem;text-align:center;">Добавьте друзей во вкладке «Друзья», чтобы переписываться с ними прямо во время просмотра.</div>';
      return;
    }
    state.friends.forEach(f => {
      const row = document.createElement('div');
      row.className = 'user-row';
      row.style.cursor = 'pointer';
      const isFriendTyping = dmTypingUsers.has(f.id);
      const sub = f.lastMessage
        ? `${f.lastMessage.fromId === state.user?.id ? 'Вы: ' : ''}${f.lastMessage.text}`
        : (f.online ? 'В сети' : 'Не в сети');
      const subHtml = isFriendTyping
        ? `<span class="dm-typing-status"><span>печатает</span>${renderTypingDotsHtml()}</span>`
        : esc(sub);
      const lastTimeLabel = f.lastMessage?.createdAt ? formatDialogListTime(f.lastMessage.createdAt) : '';
      row.innerHTML = `
        <div class="user-row-left">
          <span class="status-dot ${f.online ? 'online' : ''}"></span>
          <div class="avatar-circle" style="background:${safeColor(f.color)}">${avatarInnerHtml(f)}</div>
          <div style="min-width:0;">
            <div class="user-row-name">${esc(f.displayName)}</div>
            <div class="user-row-sub" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:150px;">${subHtml}</div>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">
          ${f.unreadCount > 0 ? `<span class="nav-badge inline-badge">${f.unreadCount}</span>` : ''}
          ${lastTimeLabel ? `<span class="dialog-time-label">${esc(lastTimeLabel)}</span>` : ''}
        </div>
      `;
      row.onclick = () => openRoomDmChat(f.id);
      container.appendChild(row);
    });
  }

  let roomDmOpenSeq = 0;
  async function openRoomDmChat(friendId) {
    const seq = ++roomDmOpenSeq;
    roomActiveDmFriendId = friendId;
    $('roomDmFriendsView')?.classList.add('hidden');
    $('roomDmChatView')?.classList.remove('hidden');

    const f = state.friends.find(x => x.id === friendId);
    if (f) {
      f.unreadCount = 0;
      setAvatarElement($('roomDmFriendAvatar'), f);
      $('roomDmFriendName').textContent = f.displayName;
      $('roomDmInviteBtn').onclick = () => inviteFriendToCurrentRoom(f.id);
    }
    updateDmBadges();
    renderRoomDmFriendsList();

    const box = $('roomDmMessages');
    box.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:16px;font-size:0.82rem;">Загрузка...</div>';
    try {
      const data = await api(`/api/dms/${encodeURIComponent(friendId)}`);
      if (seq !== roomDmOpenSeq || roomActiveDmFriendId !== friendId) return;
      box.innerHTML = '';
      const msgs = data.messages || [];
      if (!msgs.length) {
        box.innerHTML = '<div style="text-align:center;color:var(--text-muted);padding:16px;font-size:0.82rem;">Сообщений пока нет</div>';
      } else {
        msgs.forEach(m => {
          if (m.id) notifiedDmIds.add(m.id);
          box.appendChild(createRichMessageElement(m, 'dm', 'roomDm', friendId));
        });
        refreshMessageGrouping(box);
        box.scrollTop = box.scrollHeight;
      }
      focusChatInput('roomDmInput');
    } catch (e) {
      if (seq !== roomDmOpenSeq) return;
      box.innerHTML = `<div class="state-card"><p>${esc(e.message || 'Не удалось загрузить переписку')}</p><button type="button" class="btn primary tiny" id="retryRoomDmBtn">Повторить</button></div>`;
      $('retryRoomDmBtn')?.addEventListener('click', () => openRoomDmChat(friendId));
    }
  }

  $('roomDmBackBtn')?.addEventListener('click', () => {
    roomActiveDmFriendId = null;
    $('roomDmChatView')?.classList.add('hidden');
    $('roomDmFriendsView')?.classList.remove('hidden');
    renderRoomDmFriendsList();
  });

  attachChatInputHandlers('roomDmInput', 'roomDmSendBtn', () => {
    submitDirectMessageForm(roomActiveDmFriendId, 'roomDmInput', 'roomDm');
  });
  $('roomDmInput')?.addEventListener('input', (e) => {
    if (!roomActiveDmFriendId) return;
    const val = (e.target.value || '').trim();
    emitLocalTyping('dm', roomActiveDmFriendId, val.length > 0);
  });

  function handleIncomingOrOutgoingDm(msg) {
    if (!state.user) return;
    const otherId = msg.fromId === state.user.id ? msg.toId : msg.fromId;
    if (msg.fromId !== state.user.id && dmTypingUsers.has(otherId)) {
      const t = dmTypingUsers.get(otherId);
      if (t?.timer) clearTimeout(t.timer);
      dmTypingUsers.delete(otherId);
      updateChatBoxTypingBubble('dmMessages', []);
      updateChatBoxTypingBubble('roomDmMessages', []);
    }
    const friend = state.friends.find(x => x.id === otherId);
    const previewText = msg.text || (msg.viewOnce ? 'Одноразовое фото' : (msg.hasPhoto || msg.hasImage || msg.imageUrl ? 'Фотография' : ''));
    if (friend) {
      friend.lastMessage = {
        id: msg.id,
        text: previewText,
        fromId: msg.fromId,
        createdAt: msg.createdAt
      };
    }

    const isViewingInFriendsPage = state.currentView === 'friends' && activeDmFriendId === otherId;
    const isViewingInRoomSidebar = state.currentView === 'room' && roomActiveDmFriendId === otherId && !$('roomDmChatView')?.classList.contains('hidden');

    if (activeDmFriendId === otherId) {
      const box = $('dmMessages');
      if (box && !box.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)) {
        if (box.querySelector('div[style*="text-align:center"]')) box.innerHTML = '';
        box.appendChild(createRichMessageElement(msg, 'dm', 'dm', otherId));
        refreshMessageGrouping(box);
        box.scrollTop = box.scrollHeight;
      }
    }

    if (roomActiveDmFriendId === otherId) {
      const rBox = $('roomDmMessages');
      if (rBox && !rBox.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)) {
        rBox.appendChild(createRichMessageElement(msg, 'dm', 'roomDm', otherId));
        refreshMessageGrouping(rBox);
        rBox.scrollTop = rBox.scrollHeight;
      }
    }

    if (msg.fromId !== state.user.id) {
      if ((isViewingInFriendsPage || isViewingInRoomSidebar) && !document.hidden) {
        socket.emit('dm:read', { friendId: otherId });
      } else if (friend) {
        friend.unreadCount = (friend.unreadCount || 0) + 1;
      }

      if (!notifiedDmIds.has(msg.id)) {
        markDmNotified(msg.id);
        triggerAppNotification({
          title: msg.sender?.displayName || friend?.displayName || 'Друг',
          body: previewText,
          user: msg.sender || friend,
          data: { friendId: otherId, tag: 'dm-msg-' + msg.id },
          onClick: () => {
            if (state.currentView === 'room') {
              setMobileRoomTab('dms');
              openRoomDmChat(otherId);
            } else {
              switchView('friends');
              openFriendChat(otherId);
            }
          }
        });
      }
    }

    updateDmBadges();
    renderFriendsView();
    renderRoomDmFriendsList();
  }

  // Real-time incoming/outgoing Direct Message handler
  socket.on('dm:message', handleIncomingOrOutgoingDm);

  socket.on('dm:updated', (msg) => {
    updateChatMessageDom(msg, 'dm');
  });

  socket.on('dm:deleted', ({ id }) => {
    removeChatMessageDom(id);
  });

  socket.on('dm:read_ack', ({ readerId }) => {
    if (!readerId) return;
    ['dmMessages', 'roomDmMessages'].forEach(boxId => {
      const box = $(boxId);
      if (!box) return;
      const isTarget = (boxId === 'dmMessages' && activeDmFriendId === readerId) ||
                       (boxId === 'roomDmMessages' && roomActiveDmFriendId === readerId);
      if (!isTarget) return;
      box.querySelectorAll('.chat-msg.own .chat-ticks:not(.read)').forEach(t => {
        t.outerHTML = renderTickIcon(true);
      });
    });
  });

  // Refresh day divider labels across midnight
  setInterval(() => {
    ['chatMessages', 'dmMessages', 'roomDmMessages'].forEach(id => {
      const box = $(id);
      if (box && box.children.length > 0) refreshMessageGrouping(box);
    });
  }, 60000);

  async function respondFriend(requestId, accept) {
    try {
      await api('/api/friends/respond', {
        method: 'POST',
        body: JSON.stringify({ requestId, accept })
      });
      loadFriends();
      if (state.user) loadNotifications({ silent: true });
    } catch (e) {
      showToast(e.message);
    }
  }

  // ================= NOTIFICATIONS INBOX TAB =================
  function getNotifCategory(type) {
    switch (String(type || '')) {
      case 'room_invite': return 'invite';
      case 'friend_request':
      case 'friend_accepted': return 'friends';
      case 'dm_message': return 'messages';
      case 'content_update':
      case 'new_episode': return 'content';
      default: return 'system';
    }
  }

  function getNotifCategoryLabel(type) {
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    switch (String(type || '')) {
      case 'room_invite': return tr('Приглашение в комнату');
      case 'friend_request': return tr('Заявка в друзья');
      case 'friend_accepted': return tr('Друзья');
      case 'dm_message': return tr('Личное сообщение');
      case 'new_episode': return tr('Новая серия');
      case 'content_update': return tr('Новинка каталога');
      default: return 'oulo';
    }
  }

  function formatNotifTime(ts) {
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts || 0)) / 1000));
    if (diffSec < 60) return tr('Только что');
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} ${tr('мин назад')}`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ${tr('ч назад')}`;
    try {
      const d = new Date(Number(ts || 0));
      return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' +
        d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function updateNotificationsBadge() {
    const badge = $('notificationsBadge');
    if (!badge) return;
    const count = state.user ? Number(state.notificationsUnread || 0) : 0;
    if (count > 0) {
      badge.textContent = count > 99 ? '99+' : String(count);
      badge.classList.remove('hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('hidden');
    }
  }

  function updateNotificationFilterCounts() {
    const list = Array.isArray(state.notifications) ? state.notifications : [];
    const counts = { all: list.length, invite: 0, friends: 0, messages: 0, content: 0 };
    for (const n of list) {
      const cat = getNotifCategory(n?.type);
      if (Object.prototype.hasOwnProperty.call(counts, cat)) counts[cat] += 1;
    }
    const map = [
      ['notifCountAll', counts.all],
      ['notifCountInvite', counts.invite],
      ['notifCountFriends', counts.friends],
      ['notifCountMessages', counts.messages],
      ['notifCountContent', counts.content]
    ];
    for (const [id, val] of map) {
      const el = $(id);
      if (!el) continue;
      el.textContent = String(val);
      el.classList.toggle('hidden', val <= 0);
    }
  }

  async function loadNotifications(opts = {}) {
    if (!state.user) {
      state.notifications = [];
      state.notificationsUnread = 0;
      updateNotificationsBadge();
      if (state.currentView === 'notifications') renderNotificationsView();
      return;
    }
    if (!opts.silent && state.currentView === 'notifications' && state.notifications.length === 0) {
      state.notificationsLoading = true;
      renderNotificationsView();
    }
    try {
      const data = await api('/api/notifications');
      state.notifications = Array.isArray(data.notifications) ? data.notifications : [];
      state.notificationsUnread = Number(data.unreadCount || 0);
    } catch {
      // keep existing local list on transient offline error
    } finally {
      state.notificationsLoading = false;
      updateNotificationsBadge();
      updateNotificationFilterCounts();
      if (state.currentView === 'notifications') renderNotificationsView();
    }
  }

  async function markNotificationsRead(ids = null) {
    if (!state.user) return;
    const idSet = Array.isArray(ids) ? new Set(ids.map(String)) : null;
    for (const n of state.notifications) {
      if (!n) continue;
      if (!idSet || idSet.has(String(n.id))) n.read = true;
    }
    state.notificationsUnread = state.notifications.reduce((s, n) => s + (n && !n.read ? 1 : 0), 0);
    updateNotificationsBadge();
    if (state.currentView === 'notifications') renderNotificationsView();
    try {
      const body = idSet ? { ids: Array.from(idSet) } : { all: true };
      const res = await api('/api/notifications/read', { method: 'POST', body: JSON.stringify(body) });
      if (typeof res?.unreadCount === 'number') {
        state.notificationsUnread = res.unreadCount;
        updateNotificationsBadge();
      }
    } catch {}
  }

  async function deleteNotificationItem(id) {
    if (!state.user || !id) return;
    state.notifications = state.notifications.filter(n => n && String(n.id) !== String(id));
    state.notificationsUnread = state.notifications.reduce((s, n) => s + (n && !n.read ? 1 : 0), 0);
    updateNotificationsBadge();
    updateNotificationFilterCounts();
    if (state.currentView === 'notifications') renderNotificationsView();
    try {
      await api(`/api/notifications/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch {}
  }

  async function clearAllNotifications() {
    if (!state.user) return;
    state.notifications = [];
    state.notificationsUnread = 0;
    updateNotificationsBadge();
    updateNotificationFilterCounts();
    if (state.currentView === 'notifications') renderNotificationsView();
    try {
      await api('/api/notifications', { method: 'DELETE' });
      showToast('Уведомления очищены');
    } catch {}
  }

  function createNotificationRow(n) {
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    const row = document.createElement('div');
    row.className = 'notif-row' + (n.read ? '' : ' is-unread');
    row.dataset.notifId = n.id;

    // Leading visual (poster / user avatar / emerald icon)
    const leading = document.createElement('div');
    leading.className = 'notif-leading';
    const posterUrl = n.movie?.poster || n.poster || n.invitePayload?.room?.poster || '';
    if ((n.type === 'content_update' || n.type === 'new_episode') && posterUrl) {
      const img = document.createElement('img');
      img.className = 'notif-poster';
      img.src = posterUrl;
      img.alt = n.movie?.title || n.title || '';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      leading.appendChild(img);
    } else if (n.from && (n.from.avatarUrl || n.from.avatar || n.from.displayName)) {
      const av = document.createElement('div');
      av.className = 'notif-avatar';
      setAvatarElement(av, n.from);
      leading.appendChild(av);
    } else {
      const ico = document.createElement('div');
      ico.className = 'notif-icon-badge';
      ico.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';
      leading.appendChild(ico);
    }
    if (!n.read) {
      const dot = document.createElement('span');
      dot.className = 'notif-unread-dot';
      dot.setAttribute('aria-hidden', 'true');
      leading.appendChild(dot);
    }
    row.appendChild(leading);

    // Middle text column
    const bodyCol = document.createElement('div');
    bodyCol.className = 'notif-body-col';
    const titleEl = document.createElement('div');
    titleEl.className = 'notif-title';
    titleEl.textContent = n.title || tr('Уведомление');
    bodyCol.appendChild(titleEl);

    if (n.body) {
      const descEl = document.createElement('div');
      descEl.className = 'notif-desc';
      descEl.textContent = n.body;
      bodyCol.appendChild(descEl);
    }

    const meta = document.createElement('div');
    meta.className = 'notif-meta-line';
    const catSpan = document.createElement('span');
    catSpan.textContent = getNotifCategoryLabel(n.type);
    const sep = document.createElement('span');
    sep.className = 'notif-meta-sep';
    sep.setAttribute('aria-hidden', 'true');
    sep.textContent = '·';
    const timeSpan = document.createElement('span');
    timeSpan.textContent = formatNotifTime(n.createdAt);
    meta.append(catSpan, sep, timeSpan);
    bodyCol.appendChild(meta);
    row.appendChild(bodyCol);

    // Right inline action controls
    const actions = document.createElement('div');
    actions.className = 'notif-row-actions';

    const roomCode = n.roomCode || n.invitePayload?.room?.code || '';
    const senderId = n.fromId || n.from?.id || '';

    if (n.type === 'room_invite' && roomCode) {
      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'notif-cta-btn primary';
      joinBtn.textContent = tr('Войти');
      joinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        markNotificationsRead([n.id]);
        joinRoomByCode(roomCode);
      });
      actions.appendChild(joinBtn);
    } else if (n.type === 'friend_request' && n.requestId && n.pending !== false) {
      const accBtn = document.createElement('button');
      accBtn.type = 'button';
      accBtn.className = 'notif-cta-btn primary';
      accBtn.textContent = tr('Принять');
      accBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        accBtn.disabled = true;
        await respondFriend(n.requestId, true);
        n.pending = false;
        n.read = true;
        loadNotifications({ silent: true });
      });
      const decBtn = document.createElement('button');
      decBtn.type = 'button';
      decBtn.className = 'notif-cta-btn';
      decBtn.textContent = tr('Отклонить');
      decBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        decBtn.disabled = true;
        await respondFriend(n.requestId, false);
        deleteNotificationItem(n.id);
      });
      actions.append(accBtn, decBtn);
    } else if (n.type === 'dm_message' && senderId) {
      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'notif-cta-btn primary';
      replyBtn.textContent = tr('Ответить');
      replyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        markNotificationsRead([n.id]);
        switchView('friends');
        openFriendChat(senderId);
      });
      actions.appendChild(replyBtn);
    } else if (n.type === 'friend_accepted' && senderId) {
      const chatBtn = document.createElement('button');
      chatBtn.type = 'button';
      chatBtn.className = 'notif-cta-btn';
      chatBtn.textContent = tr('Написать');
      chatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        markNotificationsRead([n.id]);
        switchView('friends');
        openFriendChat(senderId);
      });
      actions.appendChild(chatBtn);
    } else if ((n.type === 'content_update' || n.type === 'new_episode') && n.movie) {
      const watchBtn = document.createElement('button');
      watchBtn.type = 'button';
      watchBtn.className = 'notif-cta-btn primary';
      watchBtn.textContent = tr('Смотреть');
      watchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        markNotificationsRead([n.id]);
        openMovieModal(n.movie);
      });
      actions.appendChild(watchBtn);
    }

    if (actions.children.length === 0) {
      actions.classList.add('is-dismiss-only');
    }

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'notif-dismiss-btn';
    dismissBtn.setAttribute('aria-label', `${tr('Удалить уведомление')}: ${n.title || ''}`);
    dismissBtn.title = tr('Удалить');
    dismissBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    dismissBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteNotificationItem(n.id);
    });
    actions.appendChild(dismissBtn);

    row.appendChild(actions);

    // Clicking an unread row marks it read
    row.addEventListener('click', () => {
      if (!n.read) markNotificationsRead([n.id]);
    });

    return row;
  }

  function renderNotificationsView() {
    const feed = $('notificationsFeed');
    const summaryEl = $('notifUnreadSummary');
    const markAllBtn = $('notifMarkAllReadBtn');
    const clearAllBtn = $('notifClearAllBtn');
    const filterBar = $('notifFilterBar');
    if (!feed) return;
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);

    // Sync filter tab active state
    document.querySelectorAll('#notifFilterBar .notif-filter-tab').forEach(btn => {
      const isAct = btn.dataset.notifFilter === state.notificationsFilter;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });

    if (!state.user) {
      if (summaryEl) summaryEl.textContent = tr('Войдите, чтобы получать и сохранять события');
      if (markAllBtn) markAllBtn.classList.add('hidden');
      if (clearAllBtn) clearAllBtn.classList.add('hidden');
      if (filterBar) filterBar.classList.add('hidden');
      feed.innerHTML = `
        <div class="notif-empty-state">
          <div class="notif-empty-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          </div>
          <h3>${esc(tr('Центр уведомлений oulo'))}</h3>
          <p>${esc(tr('Войдите в аккаунт, чтобы видеть приглашения в комнаты, заявки в друзья, сообщения и выход новых серий.'))}</p>
          <button type="button" class="notif-empty-cta" id="notifGuestSignInBtn">${esc(tr('Войти в аккаунт'))}</button>
        </div>
      `;
      $('notifGuestSignInBtn')?.addEventListener('click', () => openAuthModal());
      return;
    }

    if (filterBar) filterBar.classList.remove('hidden');
    updateNotificationFilterCounts();

    const total = state.notifications.length;
    const unread = state.notificationsUnread;
    if (summaryEl) {
      if (total === 0) {
        summaryEl.textContent = tr('Пока нет новых событий');
      } else if (unread > 0) {
        summaryEl.textContent = `${unread} ${tr('непрочитанных')} · ${total} ${tr('всего')}`;
      } else {
        summaryEl.textContent = `${tr('Все прочитаны')} · ${total} ${tr('всего')}`;
      }
    }
    if (markAllBtn) markAllBtn.classList.toggle('hidden', unread <= 0);
    if (clearAllBtn) clearAllBtn.classList.toggle('hidden', total <= 0);

    if (state.notificationsLoading) {
      feed.innerHTML = `
        <div class="notif-list-surface">
          ${[0, 1, 2].map(() => `
            <div class="notif-skeleton-row">
              <div class="notif-skel-circle"></div>
              <div class="notif-skel-lines">
                <div class="notif-skel-bar"></div>
                <div class="notif-skel-bar short"></div>
              </div>
            </div>
          `).join('')}
        </div>
      `;
      return;
    }

    const activeFilter = state.notificationsFilter || 'all';
    const filtered = activeFilter === 'all'
      ? state.notifications
      : state.notifications.filter(n => getNotifCategory(n?.type) === activeFilter);

    if (filtered.length === 0) {
      const isFiltered = activeFilter !== 'all' && total > 0;
      feed.innerHTML = `
        <div class="notif-empty-state">
          <div class="notif-empty-icon">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
          </div>
          <h3>${esc(isFiltered ? tr('В этой категории пока пусто') : tr('Пока нет уведомлений'))}</h3>
          <p>${esc(isFiltered
            ? tr('Попробуйте переключиться на другую вкладку или посмотреть все события.')
            : tr('Когда друзья позовут в комнату, отправят заявку или выйдет новая серия из закладок — всё появится здесь.'))}</p>
          <button type="button" class="notif-empty-cta" id="notifEmptyActionBtn">${esc(isFiltered ? tr('Показать все') : tr('Перейти в каталог'))}</button>
        </div>
      `;
      $('notifEmptyActionBtn')?.addEventListener('click', () => {
        if (isFiltered) {
          state.notificationsFilter = 'all';
          renderNotificationsView();
        } else {
          switchView('explore');
        }
      });
      return;
    }

    // Group into Unread / Today / Earlier
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayCutoff = startOfToday.getTime();
    const groups = [
      { key: 'unread', label: tr('Новые'), items: [] },
      { key: 'today', label: tr('Сегодня'), items: [] },
      { key: 'earlier', label: tr('Ранее'), items: [] }
    ];
    for (const n of filtered) {
      if (!n.read) groups[0].items.push(n);
      else if (Number(n.createdAt || 0) >= todayCutoff) groups[1].items.push(n);
      else groups[2].items.push(n);
    }

    feed.innerHTML = '';
    for (const grp of groups) {
      if (grp.items.length === 0) continue;
      const section = document.createElement('div');
      section.className = 'notif-group';

      const head = document.createElement('div');
      head.className = 'notif-group-label';
      const lblSpan = document.createElement('span');
      lblSpan.textContent = grp.label;
      const cntSpan = document.createElement('span');
      cntSpan.textContent = String(grp.items.length);
      head.append(lblSpan, cntSpan);

      const surface = document.createElement('div');
      surface.className = 'notif-list-surface';
      for (const item of grp.items) {
        surface.appendChild(createNotificationRow(item));
      }
      section.append(head, surface);
      feed.appendChild(section);
    }
  }

  $('notifFilterBar')?.addEventListener('click', (e) => {
    const tab = e.target.closest('.notif-filter-tab');
    if (!tab) return;
    const nextFilter = tab.dataset.notifFilter || 'all';
    if (state.notificationsFilter === nextFilter) return;
    state.notificationsFilter = nextFilter;
    renderNotificationsView();
  });

  $('notifMarkAllReadBtn')?.addEventListener('click', () => {
    markNotificationsRead(null);
  });

  $('notifClearAllBtn')?.addEventListener('click', () => {
    clearAllNotifications();
  });

  socket.on('notification:new', (payload) => {
    if (!state.user || !payload?.notification) return;
    const incoming = payload.notification;
    state.notifications = [
      incoming,
      ...state.notifications.filter(n => n && String(n.id) !== String(incoming.id))
    ].slice(0, 60);
    state.notificationsUnread = typeof payload.unreadCount === 'number'
      ? payload.unreadCount
      : state.notifications.reduce((s, n) => s + (n && !n.read ? 1 : 0), 0);
    updateNotificationsBadge();
    updateNotificationFilterCounts();
    if (state.currentView === 'notifications') renderNotificationsView();
  });

  $('friendSearchBtn').addEventListener('click', async () => {
    if (!(await ensureAuthenticated())) return;
    const q = $('friendSearchInput').value.trim();
    if (!q) return;
    try {
      const data = await api(`/api/users/search?q=${encodeURIComponent(q)}`);
      const box = $('friendSearchResults');
      box.classList.remove('hidden');
      box.innerHTML = '';
      if (!data.users?.length) {
        box.innerHTML = '<div style="color:var(--text-muted);padding:8px 0;">Пользователи не найдены</div>';
        return;
      }
      data.users.forEach(u => {
        const row = document.createElement('div');
        row.className = 'user-row';
        row.innerHTML = `
          <div class="user-row-left" style="cursor:pointer;">
            <div class="avatar-circle" style="background:${safeColor(u.color)}">${avatarInnerHtml(u)}</div>
            <div>
              <div class="user-row-name">${esc(u.displayName)}</div>
              <div class="user-row-sub">@${esc(u.username)}</div>
            </div>
          </div>
          <button class="pill-btn tiny accent">+ Добавить</button>
        `;
        row.querySelector('.user-row-left').onclick = () => openUserCard(u.id);
        row.querySelector('button').onclick = async () => {
          try {
            await api('/api/friends/request', {
              method: 'POST',
              body: JSON.stringify({ target: u.id })
            });
            showToast(`Заявка отправлена ${u.displayName}`);
            box.classList.add('hidden');
            loadFriends();
          } catch (err) {
            showToast(err.message);
          }
        };
        box.appendChild(row);
      });
    } catch (e) {
      showToast(e.message);
    }
  });

  // Invite Friends Modal inside Room
  $('inviteFriendsModalBtn').addEventListener('click', async () => {
    if (!state.room) return;
    const shareUrl = `${window.location.origin}/?room=${state.room.code}`;
    $('inviteShareUrl').value = shareUrl;
    $('inviteModal').classList.remove('hidden');
    await loadFriends();

    const list = $('inviteFriendsList');
    list.innerHTML = '';
    if (!state.friends.length) {
      list.innerHTML = '<div style="color:var(--text-muted);font-size:0.84rem;">Скопируйте ссылку выше и отправьте друзьям!</div>';
      return;
    }
    state.friends.forEach(f => {
      const row = document.createElement('div');
      row.className = 'user-row';
      row.innerHTML = `
        <div class="user-row-left">
          <span class="status-dot ${f.online ? 'online' : ''}"></span>
          <div class="avatar-circle" style="background:${safeColor(f.color)}">${avatarInnerHtml(f)}</div>
          <div class="user-row-name">${esc(f.displayName)}</div>
        </div>
        <button class="pill-btn tiny accent">Пригласить</button>
      `;
      row.querySelector('button').onclick = () => {
        inviteFriendToCurrentRoom(f.id);
      };
      list.appendChild(row);
    });
  });

  $('copyShareUrlBtn').addEventListener('click', () => {
    copyTextSafe($('inviteShareUrl').value).then(() => {
      showToast('Ссылка скопирована!');
    }).catch(() => {
      showToast('Не удалось скопировать ссылку');
    });
  });

  // ================= WEBRTC VOICE CHAT IN ROOM =================
  const rtcConfig = {
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
  };

  async function toggleVoiceChat() {
    if (!state.room) return;
    if (state.voiceActive) {
      stopVoiceChat();
      return;
    }
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      state.voiceActive = true;
      updateVoiceSettingsUi();
      startVoiceActivityMonitor();
      socket.emit('voice:toggle', { active: true, muted: false });
    } catch {
      showToast('Нет доступа к микрофону');
    }
  }

  function stopVoiceChat() {
    state.voiceActive = false;
    stopVoiceActivityMonitor();
    updateVoiceSettingsUi();
    if (state.localStream) {
      state.localStream.getTracks().forEach(t => t.stop());
      state.localStream = null;
    }
    if (localVoiceCtx) {
      try { localVoiceCtx.close().catch(() => {}); } catch {}
      localVoiceCtx = null;
      localAnalyser = null;
      localAnalyserStream = null;
    }
    for (const pc of state.peers.values()) {
      try { pc.close(); } catch {}
    }
    state.peers.clear();
    $('remoteAudioContainer').innerHTML = '';
    if (state.room) {
      socket.emit('voice:toggle', { active: false, muted: false });
    }
  }

  $('voiceToggleBtn').addEventListener('click', toggleVoiceChat);

  function createPeerConnection(peerSocketId, initiator) {
    if (state.peers.has(peerSocketId)) return state.peers.get(peerSocketId);
    const pc = new RTCPeerConnection(rtcConfig);
    state.peers.set(peerSocketId, pc);

    if (state.localStream) {
      state.localStream.getTracks().forEach(track => pc.addTrack(track, state.localStream));
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        socket.emit('voice:signal', { toSocketId: peerSocketId, data: { candidate: e.candidate } });
      }
    };

    pc.ontrack = (e) => {
      let audio = document.getElementById(`audio_${peerSocketId}`);
      if (!audio) {
        audio = document.createElement('audio');
        audio.id = `audio_${peerSocketId}`;
        audio.autoplay = true;
        $('remoteAudioContainer').appendChild(audio);
      }
      audio.srcObject = e.streams[0];
    };

    if (initiator) {
      pc.createOffer().then(offer => {
        pc.setLocalDescription(offer);
        socket.emit('voice:signal', { toSocketId: peerSocketId, data: { sdp: offer } });
      });
    }

    return pc;
  }

  socket.on('voice:peer_joined', ({ socketId }) => {
    if (!state.voiceActive) return;
    createPeerConnection(socketId, true);
  });

  socket.on('voice:signal', async ({ fromSocketId, data }) => {
    if (!state.voiceActive || !fromSocketId || !data) return;
    try {
      const pc = createPeerConnection(fromSocketId, false);
      if (data.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        if (data.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          socket.emit('voice:signal', { toSocketId: fromSocketId, data: { sdp: answer } });
        }
      } else if (data.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      }
    } catch {}
  });

  socket.on('voice:peer_left', ({ socketId }) => {
    const pc = state.peers.get(socketId);
    if (pc) {
      try { pc.close(); } catch {}
      state.peers.delete(socketId);
    }
    const audio = document.getElementById(`audio_${socketId}`);
    if (audio) audio.remove();
  });

  // ================= ROOM QUEUE, SKIP INTRO, AUTO-NEXT, AMBIENT GLOW, PIP, SLEEP TIMER, BUFFERING WAIT & VOICE SPEAKERS =================
  function renderRoomQueue(queue = []) {
    const countEl = $('roomQueueCount');
    const listEl = $('roomQueueList');
    if (countEl) countEl.textContent = queue.length;
    if (!listEl) return;
    if (!queue.length) {
      listEl.innerHTML = '<div class="queue-empty-state">Очередь пуста — добавьте фильмы из каталога</div>';
      return;
    }
    listEl.innerHTML = '';
    queue.forEach(item => {
      const m = item.movie || {};
      const votes = Array.isArray(item.votes) ? item.votes : [];
      const hasVoted = state.user && votes.includes(state.user.id);
      const row = document.createElement('div');
      row.className = 'queue-item-row';
      row.innerHTML = `
        <img class="queue-item-poster" src="${esc(m.poster || m.backdrop || '')}" alt="" />
        <div class="queue-item-info">
          <div class="queue-item-title">${esc(m.title || 'Фильм')}</div>
          <div class="queue-item-meta">${esc(m.year || '')}${item.addedBy?.displayName ? ` · от ${esc(item.addedBy.displayName)}` : ''}</div>
        </div>
        <div class="queue-item-actions">
          <button type="button" class="queue-vote-btn ${hasVoted ? 'voted' : ''}" title="Голосовать">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:12px;height:12px;"><path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3"/></svg>
            <span>${votes.length}</span>
          </button>
          <button type="button" class="pill-btn tiny accent queue-play-btn" title="Включить сейчас">
            <svg viewBox="0 0 24 24" fill="currentColor" style="width:12px;height:12px;"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          </button>
          <button type="button" class="pill-btn tiny queue-del-btn" title="Удалить">✕</button>
        </div>
      `;
      row.querySelector('.queue-vote-btn').onclick = () => {
        socket.emit('room:queue_vote', { queueId: item.id });
      };
      row.querySelector('.queue-play-btn').onclick = async () => {
        socket.emit('room:queue_remove', { queueId: item.id });
        await loadZ01ForMovieInRoom(m, true);
      };
      row.querySelector('.queue-del-btn').onclick = () => {
        socket.emit('room:queue_remove', { queueId: item.id });
      };
      listEl.appendChild(row);
    });
  }

  $('addQueueFromCatalogBtn')?.addEventListener('click', () => {
    switchView('explore');
    showToast('Выберите фильм в каталоге и нажмите «В очередь комнаты»');
  });

  // Auto-Next Episode / Queue Prompt
  let nextEpDismissedForVideo = '';

  function getNextPlayableCandidate() {
    const videos = state.z01?.videos || [];
    const curIdx = state.z01?.activeVideoIdx || 0;
    const isSeries = videos.length > 1 && ((state.z01?.seasons?.length > 0) || videos.some(v => v.episode > 0));
    if (isSeries && curIdx + 1 < videos.length) {
      const nextVid = videos[curIdx + 1];
      const epNum = nextVid.episode || (curIdx + 2);
      return { type: 'episode', index: curIdx + 1, label: `След. серия (${epNum})` };
    }
    const q = state.room?.queue || [];
    if (q.length > 0 && q[0].movie) {
      return { type: 'queue', item: q[0], label: `Далее: «${q[0].movie.title}»` };
    }
    return null;
  }

  async function triggerNextPlayable() {
    $('nextEpisodePrompt')?.classList.add('hidden');
    const cand = getNextPlayableCandidate();
    if (!cand) return;
    if (cand.type === 'episode') {
      selectZ01VideoItem(cand.index, true);
    } else if (cand.type === 'queue' && cand.item) {
      socket.emit('room:queue_remove', { queueId: cand.item.id });
      await loadZ01ForMovieInRoom(cand.item.movie, true);
    }
  }

  $('playNextEpNowBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    triggerNextPlayable();
  });

  $('cancelNextEpBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    nextEpDismissedForVideo = state.loadedStreamKey || 'dismissed';
    $('nextEpisodePrompt')?.classList.add('hidden');
  });

  mainVideo.addEventListener('timeupdate', () => {
    const cur = mainVideo.currentTime || 0;
    const dur = (mainVideo.duration && isFinite(mainVideo.duration)) ? mainVideo.duration : 0;

    // Auto-Next Episode / Queue countdown during the last 12 seconds
    const nextPrompt = $('nextEpisodePrompt');
    if (nextPrompt) {
      const rem = dur - cur;
      const cand = dur > 120 && rem > 0.5 && rem <= 12 ? getNextPlayableCandidate() : null;
      if (cand && nextEpDismissedForVideo !== (state.loadedStreamKey || 'dismissed')) {
        nextPrompt.classList.remove('hidden');
        if ($('nextEpCountdownText')) {
          $('nextEpCountdownText').textContent = `${cand.label} через ${Math.ceil(rem)}с...`;
        }
      } else {
        nextPrompt.classList.add('hidden');
      }
    }
  });

  mainVideo.addEventListener('ended', () => {
    // Only room host (or solo viewer) auto-advances to avoid multi-viewer episode race
    const isHostOrSolo = !state.room || !state.user || state.room.hostId === state.user.id || (state.room.participants?.length || 1) <= 1;
    if (!isHostOrSolo) return;
    const cand = getNextPlayableCandidate();
    if (cand && nextEpDismissedForVideo !== (state.loadedStreamKey || 'dismissed')) {
      triggerNextPlayable();
    }
  });

  // Picture-in-Picture (PiP)
  $('togglePipBtn')?.addEventListener('click', async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (mainVideo.requestPictureInPicture) {
        await mainVideo.requestPictureInPicture();
      } else if (mainVideo.webkitSetPresentationMode) {
        mainVideo.webkitSetPresentationMode(mainVideo.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
      } else {
        showToast('Режим «Картинка в картинке» не поддерживается браузером');
      }
    } catch {
      showToast('Запустите видео для включения «Картинки в картинке»');
    }
  });

  // ================= DEVICE-ADAPTIVE QUALITY ENGINE (AUTO-TUNED PER DEVICE) =================
  const DEVICE_QUALITY_PROFILES = {
    tv:   { tier: 'tv',   label: 'Smart TV', ambientW: 240, ambientH: 135, ambientMs: 66, particleDpr: 0.85, particleMs: 55, particleDensity: 0.40, imaxMaxW: 420,  imaxMaxH: 236, imaxFrameMs: 55, imaxProbeMs: 360 },
    low:  { tier: 'low',  label: 'Эконом',   ambientW: 320, ambientH: 180, ambientMs: 42, particleDpr: 0.95, particleMs: 48, particleDensity: 0.55, imaxMaxW: 480,  imaxMaxH: 270, imaxFrameMs: 48, imaxProbeMs: 300 },
    mid:  { tier: 'mid',  label: 'Баланс',   ambientW: 512, ambientH: 288, ambientMs: 33, particleDpr: 1.00, particleMs: 33, particleDensity: 0.85, imaxMaxW: 640,  imaxMaxH: 360, imaxFrameMs: 36, imaxProbeMs: 260 },
    high: { tier: 'high', label: 'Ультра',   ambientW: 768, ambientH: 432, ambientMs: 24, particleDpr: 1.05, particleMs: 20, particleDensity: 1.05, imaxMaxW: 960,  imaxMaxH: 540, imaxFrameMs: 22, imaxProbeMs: 240 },
    max:  { tier: 'max',  label: 'Максимум', ambientW: 960, ambientH: 540, ambientMs: 16, particleDpr: 1.15, particleMs: 16, particleDensity: 1.25, imaxMaxW: 1280, imaxMaxH: 720, imaxFrameMs: 16, imaxProbeMs: 220 }
  };

  function detectDeviceHardwareTier() {
    if (state.tvMode) return { tier: 'tv', reason: 'Smart TV' };
    const cores = Number(navigator.hardwareConcurrency || 4);
    const mem = Number(navigator.deviceMemory || 0);
    const reducedMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const isSmallScreen = window.innerWidth <= 900;

    let gpuName = '';
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl', { powerPreference: 'high-performance' }) || c.getContext('experimental-webgl');
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (ext) gpuName = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
      }
    } catch {}

    const lowGpu = /swiftshader|llvmpipe|software|microsoft basic|basic render|warp|mesa|intel\(r\) hd graphics|intel hd |uhd graphics 6[012]|mali-4|mali-t|adreno \(tm\) [234]|powervr/i.test(gpuName);
    const integratedGpu = /iris\(r\) xe|iris xe|intel\(r\) iris|uhd graphics|intel\(r\) graphics|radeon\(tm\) graphics|vega [3-9]|vega 1[01]/i.test(gpuName);
    const strongGpu = /rtx|gtx|radeon rx|radeon pro|apple m[1-9]|apple gpu|intel\(r\) arc|geforce|quadro/i.test(gpuName);

    let tier = 'mid';
    if (reducedMotion || lowGpu || cores <= 4 || (mem > 0 && mem <= 4)) {
      tier = 'low';
    } else if (!isSmallScreen && (strongGpu || (!integratedGpu && cores >= 10 && (!mem || mem >= 8)))) {
      tier = 'high';
    } else if (isSmallScreen && cores <= 6) {
      tier = 'low';
    }

    const gpuShort = gpuName
      ? gpuName.replace(/ANGLE \(|Direct3D.*|\)|OpenGL.*|Metal.*/gi, '').replace(/NVIDIA |AMD |Intel\(R\) /i, '').trim().slice(0, 26)
      : '';
    const reason = [gpuShort, cores ? `${cores} потоков` : '', mem ? `${mem} ГБ` : ''].filter(Boolean).join(' · ');
    return { tier, reason };
  }

  const detectedDeviceTierInfo = detectDeviceHardwareTier();

  function applyDeviceQualityProfile(modeOverride) {
    const saved = modeOverride || localStorage.getItem('oulo_perf_tier') || 'auto';
    const mode = ['auto', 'low', 'mid', 'high', 'max'].includes(saved) ? saved : 'auto';
    const effectiveKey = mode === 'auto' ? detectedDeviceTierInfo.tier : mode;
    const profile = DEVICE_QUALITY_PROFILES[effectiveKey] || DEVICE_QUALITY_PROFILES.mid;
    if (modeOverride) {
      try { localStorage.setItem('oulo_perf_tier', mode); } catch {}
    }
    window.__ouloQualityProfile = { ...profile, mode, detectedTier: detectedDeviceTierInfo.tier };

    document.body.classList.remove('perf-tier-tv', 'perf-tier-low', 'perf-tier-mid', 'perf-tier-high', 'perf-tier-max');
    document.body.classList.add(`perf-tier-${profile.tier}`);

    ['roomPerfTierGroup', 'profilePerfTierGroup'].forEach((id) => {
      const grp = $(id);
      if (!grp) return;
      grp.querySelectorAll('[data-perf-tier]').forEach((b) => {
        b.classList.toggle('active', b.dataset.perfTier === mode);
      });
    });
    const subText = mode === 'auto'
      ? `Авто · ${profile.label}`
      : profile.label;
    if ($('roomPerfTierSub')) $('roomPerfTierSub').textContent = subText;
    if ($('profilePerfTierSub')) $('profilePerfTierSub').textContent = subText;
    window.dispatchEvent(new CustomEvent('oulo:perf-tier-change', { detail: window.__ouloQualityProfile }));
  }

  applyDeviceQualityProfile();
  ['roomPerfTierGroup', 'profilePerfTierGroup'].forEach((id) => {
    $(id)?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-perf-tier]');
      if (!btn) return;
      applyDeviceQualityProfile(btn.dataset.perfTier);
    });
  });

  // ================= FULL-VIEWPORT SEAMLESS AMBIENT LIGHTING (DEVICE-ADAPTIVE EMA CANVAS) =================
  (function initYouTubeCinematicsAmbient() {
    const stageEl = $('roomStage');
    const canvas = $('ytCinematicsCanvas');
    const playerWrap = $('playerWrapper');
    const roomToggle = $('roomAmbientToggle');
    const bassToggle = $('roomBassAmbientToggle');
    const edgeBlendToggle = $('roomEdgeBlendToggle');
    if (!stageEl || !canvas || !playerWrap) return;

    const isIOSAmbient = /iP(?:hone|ad|od)/i.test(navigator.userAgent || '')
      || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
    const shouldUseCssBlurAmbient = () => isIOSAmbient || window.innerWidth <= 900;

    // ================= EXACT 1:1 WEBGL REPLICA OF ORIGINAL 2-LAYER EDGE-BLEND (CHAINSAW-MAN LOOK) + IGN DITHER =================
    // Reproduces the exact original 2-layer Canvas math 100% on GPU with zero CPU blur & zero 8-bit banding:
    //   Layer A (96x54 FBO): Full active video padded on #06070A -> wide blur(~16px@160x90) Gaussian
    //   Layer B (160x90 RGBA FBO): Exact video rect with premultiplied RGBA -> blur(5px@160x90) RGBA Gaussian (Porter-Duff over Layer A!)
    //   Final Pass (HD 1280x720): Layer B over Layer A + Interleaved Gradient Noise dithering + EMA temporal blend!
    let gl = null;
    let glState = null;
    let ctx = null;
    let bctx = null;
    let hasPaintedFrame = false;
    const buf = document.createElement('canvas');

    function initWebGlAmbient() {
      try {
        const g = canvas.getContext('webgl', {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false,
          powerPreference: 'high-performance'
        }) || canvas.getContext('experimental-webgl', {
          alpha: false,
          antialias: false,
          depth: false,
          stencil: false,
          preserveDrawingBuffer: false
        });
        if (!g) return null;

        const vsSrc = `
          attribute vec2 aPos;
          varying vec2 vUv;
          void main() {
            vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
            gl_Position = vec4(aPos, 0.0, 1.0);
          }
        `;

        // Pass 0A (Layer A seed): Full active video padded on #06070A (exact b28fbc2 Layer A!)
        const fsSeedA = `
          precision mediump float;
          varying vec2 vUv;
          uniform sampler2D uTex;
          uniform vec2 uVidMin;
          uniform vec2 uVidMax;
          uniform float uCropY;
          uniform float uPadX;
          uniform float uPadY;
          uniform float uSat;
          uniform float uBright;

          void main() {
            vec3 bg = vec3(6.0 / 255.0, 7.0 / 255.0, 10.0 / 255.0);
            vec2 pMin = uVidMin - vec2(uPadX, uPadY);
            vec2 pMax = uVidMax + vec2(uPadX, uPadY);
            if (vUv.x < pMin.x || vUv.x > pMax.x || vUv.y < pMin.y || vUv.y > pMax.y) {
              gl_FragColor = vec4(bg, 1.0);
              return;
            }
            vec2 uv = (vUv - pMin) / max(pMax - pMin, vec2(0.0001));
            float activeH = max(0.1, 1.0 - 2.0 * uCropY);
            vec2 baseTex = vec2(0.03 + uv.x * 0.94, uCropY + uv.y * activeH);
            vec3 col = vec3(0.0);
            for (int y = -1; y <= 1; y++) {
              for (int x = -1; x <= 1; x++) {
                vec2 sUv = baseTex + vec2(float(x) * 0.0045, float(y) * 0.0075);
                sUv.x = clamp(sUv.x, 0.002, 0.998);
                sUv.y = clamp(sUv.y, uCropY + 0.002, 1.0 - uCropY - 0.002);
                col += texture2D(uTex, sUv).rgb;
              }
            }
            col /= 9.0;
            float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
            col = clamp(mix(vec3(luma), col, uSat) * uBright, 0.0, 1.0);
            gl_FragColor = vec4(col, 1.0);
          }
        `;

        // Pass 0B (Layer B seed): Exact 1:1 video rect in premultiplied RGBA (transparent outside [uVidMin, uVidMax]!)
        const fsSeedB = `
          precision mediump float;
          varying vec2 vUv;
          uniform sampler2D uTex;
          uniform vec2 uVidMin;
          uniform vec2 uVidMax;
          uniform float uExactCropY;

          void main() {
            if (vUv.x < uVidMin.x || vUv.x > uVidMax.x || vUv.y < uVidMin.y || vUv.y > uVidMax.y) {
              gl_FragColor = vec4(0.0, 0.0, 0.0, 0.0);
              return;
            }
            vec2 uv = (vUv - uVidMin) / max(uVidMax - uVidMin, vec2(0.0001));
            float activeH = max(0.1, 1.0 - 2.0 * uExactCropY);
            vec2 texUv = vec2(clamp(uv.x, 0.002, 0.998), uExactCropY + clamp(uv.y, 0.002, 0.998) * activeH);
            vec3 col = texture2D(uTex, texUv).rgb;
            float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
            col = clamp(mix(vec3(luma), col, 1.06) * 1.01, 0.0, 1.0);
            gl_FragColor = vec4(col, 1.0);
          }
        `;

        // Reusable separable 19-tap 1D RGBA Gaussian (blurs premultiplied RGB AND Alpha cleanly!)
        const fsBlur1D = `
          precision mediump float;
          varying vec2 vUv;
          uniform sampler2D uSrcTex;
          uniform vec2 uStep;
          uniform float uSigmaK;
          void main() {
            vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
            vec4 acc = vec4(0.0);
            float wSum = 0.0;
            for (int i = -9; i <= 9; i++) {
              float fi = float(i);
              float w = exp(-uSigmaK * fi * fi);
              vec2 sp = clamp(uv + uStep * fi, vec2(0.003, 0.005), vec2(0.997, 0.995));
              acc += texture2D(uSrcTex, sp) * w;
              wSum += w;
            }
            gl_FragColor = acc / wSum;
          }
        `;

        // Pass 1 (EMA Composite): Porter-Duff Layer B (premultiplied RGBA) over Layer A into 160x90 persistent EMA FBO
        const fsEma = `
          precision mediump float;
          varying vec2 vUv;
          uniform sampler2D uLayerA;
          uniform sampler2D uLayerB;
          uniform float uEdgeBlend;
          uniform float uBlendAlpha;

          void main() {
            vec2 fboUv = vec2(vUv.x, 1.0 - vUv.y);
            vec3 colA = texture2D(uLayerA, fboUv).rgb;
            vec3 outCol = colA;
            if (uEdgeBlend > 0.5) {
              vec4 colB = texture2D(uLayerB, fboUv);
              // Exact Porter-Duff source-over (identical to 2D canvas drawImage of blur(5px) over blur(16px)!)
              outCol = colB.rgb + colA * (1.0 - colB.a);
            }
            gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), uBlendAlpha);
          }
        `;

        // Pass 2 (Zero-copy Present): Full-res IGN anti-banding dither onto flip-chain screen canvas (preserveDrawingBuffer: false!)
        const fsPresent = `
          precision mediump float;
          varying vec2 vUv;
          uniform sampler2D uEmaTex;
          uniform float uSeed;

          void main() {
            vec2 fboUv = vec2(vUv.x, 1.0 - vUv.y);
            vec3 outCol = texture2D(uEmaTex, fboUv).rgb;
            // Interleaved Gradient Noise dithering at native output resolution -> ZERO 8-bit dark shadow banding!
            float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy + vec2(uSeed, uSeed * 0.73), vec2(0.06711056, 0.00583715))));
            outCol += (ign - 0.5) * (1.35 / 255.0);
            gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), 1.0);
          }
        `;

        const compile = (type, src) => {
          const sh = g.createShader(type);
          g.shaderSource(sh, src);
          g.compileShader(sh);
          if (!g.getShaderParameter(sh, g.COMPILE_STATUS)) {
            g.deleteShader(sh);
            return null;
          }
          return sh;
        };
        const buildProg = (vsCode, fsCode) => {
          const vs = compile(g.VERTEX_SHADER, vsCode);
          const fs = compile(g.FRAGMENT_SHADER, fsCode);
          if (!vs || !fs) return null;
          const p = g.createProgram();
          g.attachShader(p, vs);
          g.attachShader(p, fs);
          g.linkProgram(p);
          if (!g.getProgramParameter(p, g.LINK_STATUS)) return null;
          return p;
        };

        const progSeedA = buildProg(vsSrc, fsSeedA);
        const progSeedB = buildProg(vsSrc, fsSeedB);
        const progBlur = buildProg(vsSrc, fsBlur1D);
        const progEma = buildProg(vsSrc, fsEma);
        const progPresent = buildProg(vsSrc, fsPresent);
        if (!progSeedA || !progSeedB || !progBlur || !progEma || !progPresent) return null;

        const vbo = g.createBuffer();
        g.bindBuffer(g.ARRAY_BUFFER, vbo);
        g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);

        const makeTex = () => {
          const t = g.createTexture();
          g.bindTexture(g.TEXTURE_2D, t);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MIN_FILTER, g.LINEAR);
          g.texParameteri(g.TEXTURE_2D, g.TEXTURE_MAG_FILTER, g.LINEAR);
          return t;
        };
        const videoTex = makeTex();

        const makeFbo = (w, h) => {
          const tex = makeTex();
          g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, w, h, 0, g.RGBA, g.UNSIGNED_BYTE, null);
          const fbo = g.createFramebuffer();
          g.bindFramebuffer(g.FRAMEBUFFER, fbo);
          g.framebufferTexture2D(g.FRAMEBUFFER, g.COLOR_ATTACHMENT0, g.TEXTURE_2D, tex, 0);
          const ok = g.checkFramebufferStatus(g.FRAMEBUFFER) === g.FRAMEBUFFER_COMPLETE;
          return ok ? { fbo, tex, w, h } : null;
        };
        // Layer A FBOs (96x54 -> ultra-fast wide blur(16px@160x90) equivalent)
        const fboA1 = makeFbo(96, 54);
        const fboA2 = makeFbo(96, 54);
        // Layer B FBOs (160x90 RGBA -> EXACT 1:1 blur(5px@160x90) translucent edge bridge!)
        const fboB1 = makeFbo(160, 90);
        const fboB2 = makeFbo(160, 90);
        // Persistent EMA FBO (160x90 -> unlocks preserveDrawingBuffer:false D3D11 zero-copy flip-chain!)
        const fboEma = makeFbo(160, 90);
        g.bindFramebuffer(g.FRAMEBUFFER, null);
        if (!fboA1 || !fboA2 || !fboB1 || !fboB2 || !fboEma) return null;

        gl = g;
        return {
          progSeedA,
          progSeedB,
          progBlur,
          progEma,
          progPresent,
          vbo,
          videoTex,
          fboA1,
          fboA2,
          fboB1,
          fboB2,
          fboEma,
          aPosA: g.getAttribLocation(progSeedA, 'aPos'),
          aPosB: g.getAttribLocation(progSeedB, 'aPos'),
          aPosBlur: g.getAttribLocation(progBlur, 'aPos'),
          aPosEma: g.getAttribLocation(progEma, 'aPos'),
          aPosPresent: g.getAttribLocation(progPresent, 'aPos'),
          uA: {
            uTex: g.getUniformLocation(progSeedA, 'uTex'),
            uVidMin: g.getUniformLocation(progSeedA, 'uVidMin'),
            uVidMax: g.getUniformLocation(progSeedA, 'uVidMax'),
            uCropY: g.getUniformLocation(progSeedA, 'uCropY'),
            uPadX: g.getUniformLocation(progSeedA, 'uPadX'),
            uPadY: g.getUniformLocation(progSeedA, 'uPadY'),
            uSat: g.getUniformLocation(progSeedA, 'uSat'),
            uBright: g.getUniformLocation(progSeedA, 'uBright')
          },
          uB: {
            uTex: g.getUniformLocation(progSeedB, 'uTex'),
            uVidMin: g.getUniformLocation(progSeedB, 'uVidMin'),
            uVidMax: g.getUniformLocation(progSeedB, 'uVidMax'),
            uExactCropY: g.getUniformLocation(progSeedB, 'uExactCropY')
          },
          uBlur: {
            uSrcTex: g.getUniformLocation(progBlur, 'uSrcTex'),
            uStep: g.getUniformLocation(progBlur, 'uStep'),
            uSigmaK: g.getUniformLocation(progBlur, 'uSigmaK')
          },
          uEma: {
            uLayerA: g.getUniformLocation(progEma, 'uLayerA'),
            uLayerB: g.getUniformLocation(progEma, 'uLayerB'),
            uEdgeBlend: g.getUniformLocation(progEma, 'uEdgeBlend'),
            uBlendAlpha: g.getUniformLocation(progEma, 'uBlendAlpha')
          },
          uPresent: {
            uEmaTex: g.getUniformLocation(progPresent, 'uEmaTex'),
            uSeed: g.getUniformLocation(progPresent, 'uSeed')
          },
          frameCounter: 0
        };
      } catch {
        return null;
      }
    }

    glState = initWebGlAmbient();
    if (!glState) {
      // Safe 2D fallback only if WebGL is unavailable
      ctx = (!isIOSAmbient ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null)
        || canvas.getContext('2d', { alpha: false })
        || canvas.getContext('2d');
      if (!ctx) return;
      bctx = buf.getContext('2d', { alpha: false }) || buf.getContext('2d');
    } else {
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        hasPaintedFrame = false;
      });
      canvas.addEventListener('webglcontextrestored', () => {
        hasPaintedFrame = false;
        glState = initWebGlAmbient();
      });
    }

    const syncAmbientResolution = (repaintNow = false) => {
      const qp = window.__ouloQualityProfile || DEVICE_QUALITY_PROFILES.mid;
      const targetW = state.tvMode ? 240 : (shouldUseCssBlurAmbient() ? 320 : qp.ambientW);
      const targetH = state.tvMode ? 135 : (shouldUseCssBlurAmbient() ? 180 : qp.ambientH);
      let resized = false;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        resized = true;
      }
      if (gl && glState) {
        gl.viewport(0, 0, targetW, targetH);
      } else if (buf.width !== targetW || buf.height !== targetH) {
        buf.width = targetW;
        buf.height = targetH;
        resized = true;
      }
      if (resized && repaintNow) {
        hasPaintedFrame = false;
        if (typeof paintAmbientFrame === 'function' && mainVideo && mainVideo.readyState >= 2) {
          paintAmbientFrame(true, 1);
        }
      }
    };
    syncAmbientResolution(false);
    window.addEventListener('oulo:perf-tier-change', () => syncAmbientResolution(true));

    // ================= ZERO-FILTER 1-GRAB 2PX PERIMETER AMBILIGHT (ZERO GPU STALL!) =================
    // Single 32x18 video grab per tick (instead of 4x hardware video syncs!) + zero ctx.filter blur + pre-baked dithered vignette!
    const GRAB_W = 32;
    const GRAB_H = 18;
    const FAR_W = 10;
    const FAR_H = 6;
    const makeStrip = (w, h) => {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const g = c.getContext('2d', { alpha: false }) || c.getContext('2d');
      if (g) {
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
      }
      return { c, g };
    };
    const tinyGrab = makeStrip(GRAB_W, GRAB_H);
    const topFar = makeStrip(FAR_W, 1);
    const botFar = makeStrip(FAR_W, 1);
    const leftFar = makeStrip(1, FAR_H);
    const rightFar = makeStrip(1, FAR_H);
    const spreadBuf = makeStrip(48, 27);
    const spreadPyr = makeStrip(16, 9);
    const spreadSoft = makeStrip(32, 18);

    // Cached C2 smooth distance falloff + baked anti-banding micro-dither (rebuilt ONLY on resize -> 0.00ms/frame!)
    const vignetteBuf = document.createElement('canvas');
    const vctx = vignetteBuf.getContext('2d');
    let lastVignetteKey = '';
    function ensureVignetteMask(cw, ch, dx, dy, dw, dh) {
      const key = `${cw}|${ch}|${Math.round(dx)}|${Math.round(dy)}|${Math.round(dw)}|${Math.round(dh)}`;
      if (key === lastVignetteKey || !vctx) return;
      lastVignetteKey = key;
      vignetteBuf.width = cw;
      vignetteBuf.height = ch;
      vctx.clearRect(0, 0, cw, ch);
      const cx = dx + dw * 0.5;
      const cy = dy + dh * 0.5;
      vctx.save();
      const rx = Math.max(dw * 0.58, cw * 0.34);
      const ry = Math.max(dh * 0.58, ch * 0.34);
      const maxR = Math.max(cw, ch) * 0.72;
      const scaleX = rx / maxR;
      const scaleY = ry / maxR;
      vctx.translate(cx, cy);
      vctx.scale(scaleX > 0.01 ? scaleX : 1, scaleY > 0.01 ? scaleY : 1);
      const grad = vctx.createRadialGradient(0, 0, maxR * 0.60, 0, 0, maxR * 1.92);
      grad.addColorStop(0.00, 'rgba(6, 7, 10, 0)');
      grad.addColorStop(0.28, 'rgba(6, 7, 10, 0.16)');
      grad.addColorStop(0.55, 'rgba(6, 7, 10, 0.48)');
      grad.addColorStop(0.80, 'rgba(6, 7, 10, 0.80)');
      grad.addColorStop(1.00, 'rgba(6, 7, 10, 0.97)');
      vctx.fillStyle = grad;
      vctx.fillRect(-cw * 3, -ch * 3, cw * 6, ch * 6);
      vctx.restore();
      const edgePxX = Math.max(10, Math.round(cw * 0.09));
      const edgePxY = Math.max(10, Math.round(ch * 0.11));
      const gTop = vctx.createLinearGradient(0, 0, 0, edgePxY);
      gTop.addColorStop(0, 'rgba(6, 7, 10, 0.85)');
      gTop.addColorStop(1, 'rgba(6, 7, 10, 0)');
      vctx.fillStyle = gTop;
      vctx.fillRect(0, 0, cw, edgePxY);
      const gBot = vctx.createLinearGradient(0, ch - edgePxY, 0, ch);
      gBot.addColorStop(0, 'rgba(6, 7, 10, 0)');
      gBot.addColorStop(1, 'rgba(6, 7, 10, 0.90)');
      vctx.fillStyle = gBot;
      vctx.fillRect(0, ch - edgePxY, cw, edgePxY);
      const gLeft = vctx.createLinearGradient(0, 0, edgePxX, 0);
      gLeft.addColorStop(0, 'rgba(6, 7, 10, 0.85)');
      gLeft.addColorStop(1, 'rgba(6, 7, 10, 0)');
      vctx.fillStyle = gLeft;
      vctx.fillRect(0, 0, edgePxX, ch);
      const gRight = vctx.createLinearGradient(cw - edgePxX, 0, cw, 0);
      gRight.addColorStop(0, 'rgba(6, 7, 10, 0)');
      gRight.addColorStop(1, 'rgba(6, 7, 10, 0.85)');
      vctx.fillStyle = gRight;
      vctx.fillRect(cw - edgePxX, 0, edgePxX, ch);
      // Bake +/-1.5 alpha micro-dither ONCE into vignetteBuf (zero per-frame overlay pass!)
      try {
        const img = vctx.getImageData(0, 0, cw, ch);
        const d = img.data;
        let seed = 133791;
        for (let i = 3; i < d.length; i += 4) {
          const a = d[i];
          if (a > 6 && a < 248) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            const jitter = ((seed >>> 29) - 3.5);
            d[i] = Math.max(0, Math.min(255, Math.round(a + jitter)));
          }
        }
        vctx.putImageData(img, 0, 0);
      } catch {}
    }

    let ambientTimer = null;
    let ambientEnabled = localStorage.getItem('oulo_ambient_mode') !== '0';
    let edgeBlendEnabled = localStorage.getItem('oulo_edge_blend') !== '0';
    let cachedWrapRect = null;

    // --- Audio-Reactive Ambilight (subtle broadband sound glow + adaptive sub-bass explosion bloom) ---
    let bassRaf = 0;
    let bassTimeBuf = null;
    let fullTimeBuf = null;
    let bassBaseline = 0.05;
    let soundGlow = 0;
    let visualPunch = 0;
    let wasBassPulsing = false;
    let lastBassTick = 0;
    let lastHapticAt = 0;

    function resetBassPulseVisual() {
      soundGlow = 0;
      visualPunch = 0;
      runBassReactiveTick._lastScale = '';
      runBassReactiveTick._lastOp = '';
      if (wasBassPulsing) {
        wasBassPulsing = false;
        canvas.classList.remove('bass-pulsing');
        canvas.style.transform = '';
        canvas.style.opacity = '';
      }
    }

    function stopBassReactiveLoop() {
      if (bassRaf) {
        cancelAnimationFrame(bassRaf);
        bassRaf = 0;
      }
      resetBassPulseVisual();
    }

    function shouldRunSubBassDetector() {
      if (document.hidden || state.currentView !== 'room') return false;
      if (mainVideo.paused || mainVideo.ended) return false;
      if (state.room?.media?.streamType === 'youtube' || state.room?.media?.youtubeId) return false;
      const ambNeeds = isAmbientAllowed() && bassAmbientEnabled;
      const fxNeeds = !!(window.__ouloFxEngine && window.__ouloFxEngine.needsLiveSubBass());
      return ambNeeds || fxNeeds;
    }

    function runBassReactiveTick(now) {
      bassRaf = 0;
      if (!shouldRunSubBassDetector()) {
        resetBassPulseVisual();
        return;
      }
      // Schedule next tick while playback & either Ambilight-bass or Mobile Haptics/SmartHome needs sub-bass
      bassRaf = requestAnimationFrame(runBassReactiveTick);
      if (now - lastBassTick < 30) return; // ~33fps lightweight cadence
      lastBassTick = now;

      if (!audioSubAnalyser || !audioBoostCtx || audioBoostCtx.state !== 'running' || mainVideo.muted || currentVolumeMultiplier <= 0.01) {
        resetBassPulseVisual();
        return;
      }

      const len = audioSubAnalyser.fftSize || 512;
      if (!bassTimeBuf || bassTimeBuf.length !== len) {
        bassTimeBuf = new Uint8Array(len);
      }
      audioSubAnalyser.getByteTimeDomainData(bassTimeBuf);

      // 1) Sub-bass RMS energy from the 95Hz low-passed waveform (0..1)
      let sumSq = 0;
      for (let i = 0; i < len; i++) {
        const v = (bassTimeBuf[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / len);

      // 2) Warm broadband audio RMS (20..1800Hz) for subtle, organic light reaction to sound/music/voices
      let fullRms = rms;
      if (audioFullAnalyser) {
        const flen = audioFullAnalyser.fftSize || 512;
        if (!fullTimeBuf || fullTimeBuf.length !== flen) {
          fullTimeBuf = new Uint8Array(flen);
        }
        audioFullAnalyser.getByteTimeDomainData(fullTimeBuf);
        let fSumSq = 0;
        for (let i = 0; i < flen; i++) {
          const v = (fullTimeBuf[i] - 128) / 128;
          fSumSq += v * v;
        }
        fullRms = Math.sqrt(fSumSq / flen);
      }

      // Subtle continuous audio envelope (silky smooth attack/release, no harsh strobe)
      const targetGlow = Math.min(1, Math.max(0, (fullRms - 0.012) * 3.8));
      soundGlow += (targetGlow - soundGlow) * (targetGlow > soundGlow ? 0.22 : 0.10);
      if (soundGlow < 0.005) soundGlow = 0;

      // Adaptive moving baseline for crisp sub-bass impact bloom
      bassBaseline += (rms - bassBaseline) * (rms > bassBaseline ? 0.04 : 0.14);
      const threshold = Math.max(0.075, bassBaseline * 1.32 + 0.022);
      const excess = rms - threshold;
      const targetPunch = excess > 0 ? Math.min(1, excess * 4.4) : 0;

      // Fast punch attack, silky exponential cinema decay
      if (targetPunch > visualPunch) {
        visualPunch += (targetPunch - visualPunch) * 0.58;
      } else {
        visualPunch *= 0.80;
        if (visualPunch < 0.008) visualPunch = 0;
      }

      const allowCanvasPulse = isAmbientAllowed() && bassAmbientEnabled;
      if (allowCanvasPulse && (soundGlow > 0.006 || visualPunch > 0.008)) {
        if (!wasBassPulsing) {
          wasBassPulsing = true;
          canvas.classList.add('bass-pulsing');
        }
        const scale = Math.min(1.088, 1 + soundGlow * 0.030 + visualPunch * 0.056);
        const isOled = document.body.dataset.picPreset === 'oled';
        const baseOp = isOled ? 0.48 : (edgeBlendEnabled ? 0.94 : (canvas.classList.contains('mobile-css-blur') ? 0.88 : 0.80));
        const op = Math.min(1, Math.max(baseOp - 0.04, baseOp - 0.02 + soundGlow * 0.09 + visualPunch * 0.14));
        const sStr = scale.toFixed(4);
        const oStr = op.toFixed(3);
        if (runBassReactiveTick._lastScale !== sStr) {
          runBassReactiveTick._lastScale = sStr;
          canvas.style.transform = `scale3d(${sStr},${sStr},1)`;
        }
        if (runBassReactiveTick._lastOp !== oStr) {
          runBassReactiveTick._lastOp = oStr;
          canvas.style.opacity = oStr;
        }
      } else {
        resetBassPulseVisual();
      }

      // Feed live bass & impact hits into unified 4D FX + IMAX Optics router even without pre-analyzed VTT
      if (targetPunch > 0.42 && now - lastHapticAt > 380) {
        lastHapticAt = now;
        if (window.__ouloFxEngine && !window.__ouloFxEngine.hasActiveVttTrack()) {
          const canExplode = targetPunch > 0.62 && (now - (runBassReactiveTick._lastExpAt || 0) > 1600);
          if (canExplode) runBassReactiveTick._lastExpAt = now;
          window.__ouloFxEngine.dispatchLiveCue({
            type: canExplode ? 'explosion' : 'bass',
            intensity: Math.round(Math.min(1, targetPunch * 1.12) * 100) / 100,
            haptic: canExplode ? 'explosion' : 'bass',
            shockwave: canExplode
          });
        }
      }

      // Live Stereo L/R directional pan tap (intentional threshold — avoids abrupt white edge-orb flicker on speech)
      if (audioLeftAnalyser && audioRightAnalyser && window.__ouloFxEngine?.onLiveStereoPan && fullRms > 0.068) {
        if (!runBassReactiveTick._lBuf || runBassReactiveTick._lBuf.length !== audioLeftAnalyser.fftSize) {
          runBassReactiveTick._lBuf = new Uint8Array(audioLeftAnalyser.fftSize);
          runBassReactiveTick._rBuf = new Uint8Array(audioRightAnalyser.fftSize);
          runBassReactiveTick._lastPanAt = 0;
        }
        if (now - runBassReactiveTick._lastPanAt > 360) {
          runBassReactiveTick._lastPanAt = now;
          const lb = runBassReactiveTick._lBuf;
          const rb = runBassReactiveTick._rBuf;
          audioLeftAnalyser.getByteTimeDomainData(lb);
          audioRightAnalyser.getByteTimeDomainData(rb);
          let ls = 0; let rs = 0;
          for (let i = 0; i < lb.length; i += 2) {
            const lv = (lb[i] - 128) / 128;
            const rv = (rb[i] - 128) / 128;
            ls += lv * lv;
            rs += rv * rv;
          }
          const lRms = Math.sqrt(ls / (lb.length * 0.5));
          const rRms = Math.sqrt(rs / (rb.length * 0.5));
          const pan = (rRms - lRms) / (rRms + lRms + 0.0005);
          if (Math.abs(pan) >= 0.42) {
            window.__ouloFxEngine.onLiveStereoPan(pan, Math.min(1, fullRms * 3.0));
          }
        }
      }
    }

    // Allow WebVTT <track kind="metadata"> cues to emit an instant Ambilight shockwave
    let fxPulseTimer = null;
    window.__ouloTriggerAmbientFxPulse = (intensity = 0.8) => {
      if (!isAmbientAllowed() || !hasPaintedFrame) return;
      const p = Math.max(0.2, Math.min(1, Number(intensity) || 0.75));
      visualPunch = Math.max(visualPunch, p);
      if (!wasBassPulsing) {
        wasBassPulsing = true;
        canvas.classList.add('bass-pulsing');
      }
      const scale = 1 + p * 0.062;
      const baseOp = document.body.dataset.picPreset === 'oled' ? 0.44 : 0.78;
      const op = Math.min(1, baseOp + p * 0.24);
      canvas.style.transform = `scale(${scale.toFixed(4)})`;
      canvas.style.opacity = op.toFixed(3);
      clearTimeout(fxPulseTimer);
      fxPulseTimer = setTimeout(() => {
        if (!bassRaf) resetBassPulseVisual();
      }, 280);
    };

    function startBassReactiveLoop() {
      if (!shouldRunSubBassDetector()) {
        stopBassReactiveLoop();
        return;
      }
      if (!bassRaf) {
        lastBassTick = 0;
        bassRaf = requestAnimationFrame(runBassReactiveTick);
      }
    }
    function refreshCachedRect() {
      const r = playerWrap.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        cachedWrapRect = { left: r.left, top: r.top, width: r.width, height: r.height };
      }
      return cachedWrapRect;
    }

    function isAmbientAllowed() {
      if (state.tvMode) return false;
      if (!ambientEnabled) return false;
      if (prefersReducedMotion()) return false;
      if (document.hidden || state.currentView !== 'room') return false;
      if (isPlayerOnlyFullscreen()) return false;
      if (state.room?.media?.streamType === 'youtube' || state.room?.media?.youtubeId) return false;
      return true;
    }

    // --- SMART AUTO-LETTERBOX CROP (detects & removes baked-in CinemaScope black bars inside 16:9 streams) ---
    const lbCanvas = document.createElement('canvas');
    lbCanvas.width = 64;
    lbCanvas.height = 72;
    const lbCtx = lbCanvas.getContext('2d', { willReadFrequently: true, alpha: false }) || lbCanvas.getContext('2d');
    let detectedLetterboxFrac = 0;
    let pendingLetterboxFrac = 0;
    let pendingLetterboxHits = 0;
    let letterboxStableScans = 0;
    let letterboxScanTimer = null;

    function resetLetterboxCrop() {
      detectedLetterboxFrac = 0;
      pendingLetterboxFrac = 0;
      pendingLetterboxHits = 0;
      letterboxStableScans = 0;
      if (playerWrap) {
        playerWrap.classList.remove('letterbox-cropped');
        playerWrap.style.removeProperty('--lb-zoom');
      }
    }

    function applyVideoAspectWithCrop() {
      if (!playerWrap || !mainVideo) return;
      const vw = mainVideo.videoWidth || 0;
      const vh = mainVideo.videoHeight || 0;
      if (vw > 0 && vh > 0) {
        const effVh = detectedLetterboxFrac > 0.04 ? Math.max(1, Math.round(vh * (1 - 2 * detectedLetterboxFrac))) : vh;
        const ar = Math.min(2.48, Math.max(1.33, vw / effVh));
        playerWrap.style.aspectRatio = `${vw} / ${effVh}`;
        playerWrap.style.setProperty('--vid-ar', ar.toFixed(4));
        stageEl.style.setProperty('--vid-ar', ar.toFixed(4));
        if (detectedLetterboxFrac > 0.04) {
          const zoom = Math.min(1.42, 1 / (1 - 2 * detectedLetterboxFrac));
          playerWrap.classList.add('letterbox-cropped');
          playerWrap.style.setProperty('--lb-zoom', zoom.toFixed(4));
        } else {
          playerWrap.classList.remove('letterbox-cropped');
          playerWrap.style.removeProperty('--lb-zoom');
        }
      } else {
        playerWrap.style.aspectRatio = '';
        playerWrap.style.removeProperty('--vid-ar');
        stageEl.style.removeProperty('--vid-ar');
        resetLetterboxCrop();
      }
      refreshCachedRect();
      if (hasPaintedFrame) paintAmbientFrame(true, 1);
    }

    function detectAndCropLetterboxBars() {
      if (!lbCtx || !mainVideo || mainVideo.readyState < 2 || mainVideo.videoWidth === 0 || mainVideo.videoHeight === 0) return;
      if (state.room?.media?.streamType === 'youtube' || state.room?.media?.youtubeId) return;
      const vw = mainVideo.videoWidth;
      const vh = mainVideo.videoHeight;
      // Already native CinemaScope (e.g. 1920x800) -> no baked-in bars
      if (vw / vh >= 2.08) {
        if (detectedLetterboxFrac > 0) {
          resetLetterboxCrop();
          applyVideoAspectWithCrop();
        }
        return;
      }

      const w = lbCanvas.width;
      const h = lbCanvas.height;
      let data = null;
      try {
        lbCtx.drawImage(mainVideo, 0, 0, w, h);
        data = lbCtx.getImageData(0, 0, w, h).data;
      } catch {
        return; // Cross-origin non-CORS stream: keep native aspect cleanly
      }

      // 1. Ensure center active region (25%..75%) is not a dark fade-to-black frame
      let midLumaSum = 0;
      let midCount = 0;
      const yStart = Math.floor(h * 0.25);
      const yEnd = Math.floor(h * 0.75);
      for (let y = yStart; y < yEnd; y++) {
        for (let x = 4; x < w - 4; x += 2) {
          const idx = (y * w + x) * 4;
          midLumaSum += 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
          midCount++;
        }
      }
      const midAvgLuma = midCount ? (midLumaSum / midCount) : 0;
      if (midAvgLuma < 24) return; // Skip dark scenes to prevent false cropping

      const isRowBlack = (y) => {
        let darkPx = 0;
        let totalPx = 0;
        let lumaSum = 0;
        for (let x = 3; x < w - 3; x++) {
          const idx = (y * w + x) * 4;
          const r = data[idx], g = data[idx + 1], b = data[idx + 2];
          const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          lumaSum += l;
          if (r <= 24 && g <= 24 && b <= 24) darkPx++;
          totalPx++;
        }
        return totalPx > 0 && (darkPx / totalPx) >= 0.94 && (lumaSum / totalPx) <= 13;
      };

      let topRows = 0;
      const maxScan = Math.floor(h * 0.24);
      while (topRows < maxScan && isRowBlack(topRows)) topRows++;

      let botRows = 0;
      while (botRows < maxScan && isRowBlack(h - 1 - botRows)) botRows++;

      const topFrac = topRows / h;
      const botFrac = botRows / h;
      const symmetric = Math.abs(topFrac - botFrac) <= 0.035;
      const barFrac = Math.min(topFrac, botFrac);

      let candidate = 0;
      if (symmetric && barFrac >= 0.055 && barFrac <= 0.20) {
        candidate = Math.max(0, barFrac - 0.006);
      } else if (topFrac < 0.025 || botFrac < 0.025) {
        candidate = 0; // Active full-frame IMAX scene!
      } else {
        return; // Asymmetric (e.g. dark sky or floor): keep current state
      }

      if (Math.abs(candidate - detectedLetterboxFrac) < 0.018) {
        pendingLetterboxHits = 0;
        letterboxStableScans++;
        return;
      }
      letterboxStableScans = 0;
      if (Math.abs(candidate - pendingLetterboxFrac) < 0.025) {
        pendingLetterboxHits++;
      } else {
        pendingLetterboxFrac = candidate;
        pendingLetterboxHits = 1;
      }

      // Require 2 consecutive bright frame confirmations so intro logos/credits never cause jumpy aspect shifts
      if (pendingLetterboxHits >= 2) {
        detectedLetterboxFrac = candidate;
        pendingLetterboxHits = 0;
        applyVideoAspectWithCrop();
      }
    }

    function stopLetterboxScanner() {
      if (letterboxScanTimer) {
        clearTimeout(letterboxScanTimer);
        letterboxScanTimer = null;
      }
    }

    function startLetterboxScanner() {
      stopLetterboxScanner();
      if (state.tvMode) return;
      if (document.hidden || state.currentView !== 'room' || mainVideo.paused || mainVideo.ended) return;
      const scheduleNext = (delayMs) => {
        letterboxScanTimer = setTimeout(() => {
          letterboxScanTimer = null;
          if (document.hidden || state.currentView !== 'room' || mainVideo.paused || mainVideo.ended) return;
          detectAndCropLetterboxBars();
          // Back off to 6.5s once aspect ratio is confirmed (avoids periodic getImageData PCIe stalls!)
          scheduleNext(letterboxStableScans >= 3 ? 6500 : 2400);
        }, delayMs);
      };
      scheduleNext(650);
    }

    function syncVideoAspectRatio() {
      applyVideoAspectWithCrop();
    }

    function syncAmbientUiState() {
      const allowed = isAmbientAllowed();
      const onFlag = !state.tvMode && ambientEnabled && !prefersReducedMotion();
      stageEl.classList.toggle('ambient-on', onFlag);
      document.body.classList.toggle('ambient-on', onFlag);
      document.body.classList.toggle('edge-blend-on', onFlag && edgeBlendEnabled);
      if (roomToggle) {
        roomToggle.checked = ambientEnabled;
      }
      if (bassToggle) {
        bassToggle.checked = bassAmbientEnabled;
      }
      if (edgeBlendToggle) {
        edgeBlendToggle.checked = edgeBlendEnabled;
      }
      if (!allowed || !hasPaintedFrame) {
        canvas.classList.remove('active');
        stopBassReactiveLoop();
      } else {
        canvas.classList.add('active');
        if (bassAmbientEnabled && !mainVideo.paused && !mainVideo.ended) {
          startBassReactiveLoop();
        }
      }
    }

    function paintAmbientFrame(force = false, blendAlpha = 0.14) {
      if (!isAmbientAllowed()) {
        canvas.classList.remove('active');
        return;
      }
      if (!mainVideo || mainVideo.readyState < 2 || mainVideo.videoWidth === 0 || mainVideo.videoHeight === 0) {
        return;
      }
      if (!force && (mainVideo.paused || mainVideo.ended)) return;

      const r = (force || !cachedWrapRect) ? refreshCachedRect() : cachedWrapRect;
      const winW = window.innerWidth || 1;
      const winH = window.innerHeight || 1;
      if (!r || r.width <= 0 || r.height <= 0) return;

      const cw = canvas.width;
      const ch = canvas.height;
      // Exact normalized video rect inside the full-viewport 160x90 canvas (adapts cleanly to 21:9, 16:9, 4:3, portrait!)
      const dx = (r.left / winW) * cw;
      const dy = (r.top / winH) * ch;
      const dw = (r.width / winW) * cw;
      const dh = (r.height / winH) * ch;

      // Crop baked-in CinemaScope black letterbox bars when sampling so top/bottom glow is always vibrant
      const vw = mainVideo.videoWidth;
      const vh = mainVideo.videoHeight;
      const baseCropFrac = detectedLetterboxFrac > 0.04 ? (detectedLetterboxFrac + 0.02) : ((vw / vh) < 2.0 ? 0.12 : 0.03);
      const cropY = Math.round(vh * baseCropFrac);
      const cropX = Math.round(vw * 0.03);
      const sw = Math.max(1, vw - cropX * 2);
      const sh = Math.max(1, vh - cropY * 2);

      // 1. EXACT 1:1 WEBGL REPLICA OF ORIGINAL 2-LAYER EDGE-BLEND (CHAINSAW-MAN LOOK) + ZERO-COPY SWAPCHAIN + IGN DITHER!
      canvas.classList.remove('mobile-css-blur');
      if (gl && glState) {
        // Account for .yt-cinematics-canvas-full's exact position (top:-16px, left:-16px, +32px bleed) -> 0.00px alignment with #mainVideo!
        const cLeft = -16;
        const cTop = -16;
        const cW = winW + 32;
        const cH = winH + 32;
        const vidMinX = (r.left - cLeft) / cW;
        const vidMinY = (r.top - cTop) / cH;
        const vidMaxX = (r.left + r.width - cLeft) / cW;
        const vidMaxY = (r.top + r.height - cTop) / cH;
        const vidWFrac = Math.max(0.05, r.width / cW);
        const vidHFrac = Math.max(0.05, r.height / cH);
        const cropYFrac = detectedLetterboxFrac > 0.04 ? (detectedLetterboxFrac + 0.02) : ((vw / vh) < 2.0 ? 0.12 : 0.03);
        const exactCropYFrac = detectedLetterboxFrac > 0.04 ? detectedLetterboxFrac : 0.0;
        // Exact b28fbc2 padding ratios
        const padX = edgeBlendEnabled ? Math.max(0.044, Math.min(0.088, vidWFrac * 0.08)) : Math.max(0.019, Math.min(0.05, vidWFrac * 0.05));
        const padY = edgeBlendEnabled ? Math.max(0.078, Math.min(0.155, vidHFrac * 0.10)) : Math.max(0.033, Math.min(0.088, vidHFrac * 0.07));

        const curVidTime = mainVideo.currentTime || 0;
        const geomKey = `${vidMinX.toFixed(4)}|${vidMinY.toFixed(4)}|${vidMaxX.toFixed(4)}|${vidMaxY.toFixed(4)}|${cropYFrac.toFixed(4)}|${edgeBlendEnabled ? 1 : 0}`;
        const timeDelta = Math.abs(curVidTime - lastUploadedVideoTime);
        const needVideoPass = force || !hasPaintedFrame || geomKey !== lastUploadedGeomKey
          || (hasRvfc ? (videoFrameDirty || timeDelta > 0.05) : timeDelta > 0.002);

        if (!needVideoPass && emaSameFrameCount >= 6) {
          // EMA already converged on the current video frame (e.g. buffering) -> 0.00ms GPU cost!
          return;
        }

        glState.frameCounter = (glState.frameCounter + 1) & 1023;
        gl.bindBuffer(gl.ARRAY_BUFFER, glState.vbo);

        if (needVideoPass) {
          try {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, glState.videoTex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mainVideo);
          } catch {
            return;
          }
          videoFrameDirty = false;
          lastUploadedVideoTime = curVidTime;
          lastUploadedGeomKey = geomKey;
          emaSameFrameCount = 0;

          gl.disable(gl.BLEND);

          // --- LAYER A: Exact blur(16px@160x90) full-frame atmospheric halo on 96x54 FBO ---
          gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboA1.fbo);
          gl.viewport(0, 0, glState.fboA1.w, glState.fboA1.h);
          gl.useProgram(glState.progSeedA);
          gl.enableVertexAttribArray(glState.aPosA);
          gl.vertexAttribPointer(glState.aPosA, 2, gl.FLOAT, false, 0, 0);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, glState.videoTex);
          gl.uniform1i(glState.uA.uTex, 0);
          gl.uniform2f(glState.uA.uVidMin, vidMinX, vidMinY);
          gl.uniform2f(glState.uA.uVidMax, vidMaxX, vidMaxY);
          gl.uniform1f(glState.uA.uCropY, cropYFrac);
          gl.uniform1f(glState.uA.uPadX, padX);
          gl.uniform1f(glState.uA.uPadY, padY);
          gl.uniform1f(glState.uA.uSat, edgeBlendEnabled ? 1.48 : 1.75);
          gl.uniform1f(glState.uA.uBright, edgeBlendEnabled ? 1.04 : 1.12);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          // Wide separable Gaussian for Layer A (2 iterations on 96x54 = exact blur(16px@160x90)!)
          gl.useProgram(glState.progBlur);
          gl.enableVertexAttribArray(glState.aPosBlur);
          gl.vertexAttribPointer(glState.aPosBlur, 2, gl.FLOAT, false, 0, 0);
          gl.uniform1i(glState.uBlur.uSrcTex, 0);
          gl.uniform1f(glState.uBlur.uSigmaK, 0.017);

          gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboA2.fbo);
          gl.bindTexture(gl.TEXTURE_2D, glState.fboA1.tex);
          gl.uniform2f(glState.uBlur.uStep, 1.0 / glState.fboA1.w, 0.0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboA1.fbo);
          gl.bindTexture(gl.TEXTURE_2D, glState.fboA2.tex);
          gl.uniform2f(glState.uBlur.uStep, 0.0, 1.0 / glState.fboA1.h);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboA2.fbo);
          gl.bindTexture(gl.TEXTURE_2D, glState.fboA1.tex);
          gl.uniform2f(glState.uBlur.uStep, 1.4 / glState.fboA1.w, 0.0);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboA1.fbo);
          gl.bindTexture(gl.TEXTURE_2D, glState.fboA2.tex);
          gl.uniform2f(glState.uBlur.uStep, 0.0, 1.4 / glState.fboA1.h);
          gl.drawArrays(gl.TRIANGLES, 0, 3);

          // --- LAYER B: Exact blur(5px@160x90) premultiplied RGBA translucent bridge (the Chainsaw-Man secret sauce!) ---
          if (edgeBlendEnabled) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboB1.fbo);
            gl.viewport(0, 0, glState.fboB1.w, glState.fboB1.h);
            gl.useProgram(glState.progSeedB);
            gl.enableVertexAttribArray(glState.aPosB);
            gl.vertexAttribPointer(glState.aPosB, 2, gl.FLOAT, false, 0, 0);
            gl.bindTexture(gl.TEXTURE_2D, glState.videoTex);
            gl.uniform1i(glState.uB.uTex, 0);
            gl.uniform2f(glState.uB.uVidMin, vidMinX, vidMinY);
            gl.uniform2f(glState.uB.uVidMax, vidMaxX, vidMaxY);
            gl.uniform1f(glState.uB.uExactCropY, exactCropYFrac);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            // Exact sigma=5px RGBA Gaussian on 160x90 FBO (blurs both RGB and Alpha outward seamlessly!)
            gl.useProgram(glState.progBlur);
            gl.enableVertexAttribArray(glState.aPosBlur);
            gl.vertexAttribPointer(glState.aPosBlur, 2, gl.FLOAT, false, 0, 0);
            gl.uniform1i(glState.uBlur.uSrcTex, 0);
            gl.uniform1f(glState.uBlur.uSigmaK, 0.042);

            gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboB2.fbo);
            gl.bindTexture(gl.TEXTURE_2D, glState.fboB1.tex);
            gl.uniform2f(glState.uBlur.uStep, 1.0 / glState.fboB1.w, 0.0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);

            gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboB1.fbo);
            gl.bindTexture(gl.TEXTURE_2D, glState.fboB2.tex);
            gl.uniform2f(glState.uBlur.uStep, 0.0, 1.0 / glState.fboB1.h);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
          }
        } else {
          emaSameFrameCount++;
        }

        // --- EMA PASS: Porter-Duff Layer B over Layer A blended into persistent 160x90 fboEma (0.01ms!) ---
        const effAlpha = hasPaintedFrame ? blendAlpha : 1.0;
        gl.bindFramebuffer(gl.FRAMEBUFFER, glState.fboEma.fbo);
        gl.viewport(0, 0, glState.fboEma.w, glState.fboEma.h);
        if (effAlpha < 0.999) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        } else {
          gl.disable(gl.BLEND);
        }
        gl.useProgram(glState.progEma);
        gl.enableVertexAttribArray(glState.aPosEma);
        gl.vertexAttribPointer(glState.aPosEma, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glState.fboA1.tex);
        gl.uniform1i(glState.uEma.uLayerA, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, glState.fboB1.tex);
        gl.uniform1i(glState.uEma.uLayerB, 1);
        gl.uniform1f(glState.uEma.uEdgeBlend, edgeBlendEnabled ? 1.0 : 0.0);
        gl.uniform1f(glState.uEma.uBlendAlpha, effAlpha);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        // --- PRESENT PASS: Zero-copy swapchain blit + full-res IGN anti-banding dither (preserveDrawingBuffer: false!) ---
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, cw, ch);
        gl.disable(gl.BLEND);
        gl.useProgram(glState.progPresent);
        gl.enableVertexAttribArray(glState.aPosPresent);
        gl.vertexAttribPointer(glState.aPosPresent, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glState.fboEma.tex);
        gl.uniform1i(glState.uPresent.uEmaTex, 0);
        gl.uniform1f(glState.uPresent.uSeed, glState.frameCounter * 1.6180339);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        hasPaintedFrame = true;
        canvas.classList.add('active');
        return;
      }

      // 2D fallback (only if WebGL is unavailable)
      if (!ctx || !bctx) return;
      const activeCropY = detectedLetterboxFrac > 0.04 ? Math.round(vh * (detectedLetterboxFrac + 0.008)) : Math.round(vh * 0.008);
      const activeCropX = Math.round(vw * 0.008);
      const asw = Math.max(4, vw - activeCropX * 2);
      const ash = Math.max(4, vh - activeCropY * 2);

      try {
        tinyGrab.g.drawImage(mainVideo, activeCropX, activeCropY, asw, ash, 0, 0, GRAB_W, GRAB_H);
        topFar.g.drawImage(tinyGrab.c, 0, 0, GRAB_W, 1, 0, 0, FAR_W, 1);
        botFar.g.drawImage(tinyGrab.c, 0, GRAB_H - 1, GRAB_W, 1, 0, 0, FAR_W, 1);
        leftFar.g.drawImage(tinyGrab.c, 0, 0, 1, GRAB_H, 0, 0, 1, FAR_H);
        rightFar.g.drawImage(tinyGrab.c, GRAB_W - 1, 0, 1, GRAB_H, 0, 0, 1, FAR_H);

        const swb = spreadBuf.c.width;
        const shb = spreadBuf.c.height;
        const sdx = (dx / cw) * swb;
        const sdy = (dy / ch) * shb;
        const sdw = (dw / cw) * swb;
        const sdh = (dh / ch) * shb;
        const sg = spreadBuf.g;
        sg.globalAlpha = 1;
        sg.fillStyle = '#06070A';
        sg.fillRect(0, 0, swb, shb);
        const midY = sdy + sdh * 0.5;
        sg.drawImage(topFar.c, 0, 0, FAR_W, 1, 0, 0, swb, Math.max(1, midY + 1));
        sg.drawImage(botFar.c, 0, 0, FAR_W, 1, 0, Math.max(0, midY - 1), swb, Math.max(1, shb - midY + 1));
        const midX = sdx + sdw * 0.5;
        sg.globalAlpha = 0.52;
        sg.drawImage(leftFar.c, 0, 0, 1, FAR_H, 0, 0, Math.max(1, midX + 1), shb);
        sg.drawImage(rightFar.c, 0, 0, 1, FAR_H, Math.max(0, midX - 1), 0, Math.max(1, swb - midX + 1), shb);
        sg.globalAlpha = 0.85;
        sg.drawImage(leftFar.c, 0, 0, 1, FAR_H, 0, sdy, Math.max(1, sdx + sdw * 0.14), sdh);
        sg.drawImage(rightFar.c, 0, 0, 1, FAR_H, Math.max(0, sdx + sdw * 0.86), sdy, Math.max(1, swb - (sdx + sdw * 0.86)), sdh);
        if (edgeBlendEnabled) {
          sg.globalAlpha = 0.72;
          sg.drawImage(tinyGrab.c, 0, 0, GRAB_W, GRAB_H, sdx, sdy, sdw, sdh);
        }
        sg.globalAlpha = 1;

        spreadPyr.g.drawImage(spreadBuf.c, 0, 0, swb, shb, 0, 0, spreadPyr.c.width, spreadPyr.c.height);
        spreadSoft.g.drawImage(spreadPyr.c, 0, 0, spreadPyr.c.width, spreadPyr.c.height, 0, 0, spreadSoft.c.width, spreadSoft.c.height);

        bctx.imageSmoothingEnabled = true;
        bctx.imageSmoothingQuality = 'high';
        bctx.globalAlpha = 1;
        bctx.drawImage(spreadSoft.c, 0, 0, spreadSoft.c.width, spreadSoft.c.height, 0, 0, cw, ch);
        ensureVignetteMask(cw, ch, dx, dy, dw, dh);
        bctx.drawImage(vignetteBuf, 0, 0, cw, ch);
      } catch {
        return;
      }

      // 2. Smooth exponential moving average (EMA) blend onto visible canvas -> 100% constant luminance, ZERO breathing/pulsing!
      ctx.save();
      ctx.globalAlpha = hasPaintedFrame ? blendAlpha : 1;
      ctx.drawImage(buf, 0, 0, cw, ch);
      ctx.restore();

      hasPaintedFrame = true;
      canvas.classList.add('active');
    }

    let ambientRaf = 0;
    let lastAmbientFrameAt = 0;
    let videoFrameDirty = true;
    let lastUploadedVideoTime = -1;
    let lastUploadedGeomKey = '';
    let emaSameFrameCount = 0;
    let rvfcId = 0;
    const hasRvfc = typeof HTMLVideoElement !== 'undefined' && typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function';

    function armVideoFrameWatch() {
      if (!hasRvfc || !mainVideo || rvfcId) return;
      try {
        rvfcId = mainVideo.requestVideoFrameCallback(() => {
          rvfcId = 0;
          videoFrameDirty = true;
          if (ambientRaf && !mainVideo.paused && !mainVideo.ended) {
            armVideoFrameWatch();
          }
        });
      } catch {
        rvfcId = 0;
      }
    }

    function disarmVideoFrameWatch() {
      if (rvfcId && mainVideo && typeof mainVideo.cancelVideoFrameCallback === 'function') {
        try { mainVideo.cancelVideoFrameCallback(rvfcId); } catch {}
      }
      rvfcId = 0;
    }

    function stopAmbientLoop() {
      disarmVideoFrameWatch();
      if (ambientTimer) {
        clearInterval(ambientTimer);
        ambientTimer = null;
      }
      if (ambientRaf) {
        cancelAnimationFrame(ambientRaf);
        ambientRaf = 0;
      }
      stopLetterboxScanner();
      stopBassReactiveLoop();
    }

    function runAmbientRafTick(now) {
      ambientRaf = 0;
      if (!isAmbientAllowed() || mainVideo.paused || mainVideo.ended) {
        disarmVideoFrameWatch();
        if (!isAmbientAllowed()) canvas.classList.remove('active');
        return;
      }
      ambientRaf = requestAnimationFrame(runAmbientRafTick);
      // Device-adaptive EMA-synced refresh (tv: 90ms, low: 42ms, mid: 33ms, high: 24ms, max: 16ms)
      const qp = window.__ouloQualityProfile;
      const intervalMs = state.tvMode ? 90 : (shouldUseCssBlurAmbient() ? 66 : (qp ? qp.ambientMs : 55));
      if (now - lastAmbientFrameAt < intervalMs) return;
      lastAmbientFrameAt = now;
      // Snappier EMA alpha at high fps so fast camera movement & Edge-Blend stay tightly locked with zero lag
      paintAmbientFrame(false, edgeBlendEnabled ? 0.36 : 0.28);
    }

    function startAmbientLoop() {
      stopAmbientLoop();
      if (!mainVideo.paused && !mainVideo.ended) {
        startLetterboxScanner();
        startBassReactiveLoop();
      }
      if (!isAmbientAllowed()) {
        syncAmbientUiState();
        return;
      }
      videoFrameDirty = true;
      paintAmbientFrame(true, hasPaintedFrame ? 0.45 : 1);
      if (!mainVideo.paused && !mainVideo.ended) {
        lastAmbientFrameAt = performance.now();
        ambientRaf = requestAnimationFrame(runAmbientRafTick);
        armVideoFrameWatch();
      }
    }

    let layoutSyncRaf = 0;
    const onLayoutChange = () => {
      if (!hasPaintedFrame || !isAmbientAllowed() || layoutSyncRaf) return;
      layoutSyncRaf = requestAnimationFrame(() => {
        layoutSyncRaf = 0;
        paintAmbientFrame(true, 0.85);
      });
    };

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(onLayoutChange);
      ro.observe(playerWrap);
    }
    stageEl.addEventListener('scroll', onLayoutChange, { passive: true });
    window.addEventListener('resize', onLayoutChange, { passive: true });

    mainVideo.addEventListener('loadedmetadata', () => syncVideoAspectRatio());
    mainVideo.addEventListener('resize', () => syncVideoAspectRatio());
    mainVideo.addEventListener('loadeddata', () => {
      syncVideoAspectRatio();
      hasPaintedFrame = false;
      videoFrameDirty = true;
      lastUploadedVideoTime = -1;
      lastUploadedGeomKey = '';
      emaSameFrameCount = 0;
      startAmbientLoop();
    });
    mainVideo.addEventListener('play', () => startAmbientLoop());
    mainVideo.addEventListener('playing', () => startAmbientLoop());
    // iOS Safari often decodes the first real video texture slightly after 'playing' -> ensure first frame paints cleanly
    mainVideo.addEventListener('timeupdate', () => {
      if (!hasPaintedFrame && isAmbientAllowed() && mainVideo.readyState >= 2 && mainVideo.videoWidth > 0) {
        paintAmbientFrame(true, 1);
        if (!ambientRaf && !mainVideo.paused && !mainVideo.ended) startAmbientLoop();
      }
    });
    mainVideo.addEventListener('seeked', () => {
      videoFrameDirty = true;
      letterboxStableScans = 0;
      paintAmbientFrame(true, 0.5);
      setTimeout(detectAndCropLetterboxBars, 350);
    });
    mainVideo.addEventListener('pause', () => stopAmbientLoop());
    mainVideo.addEventListener('ended', () => stopAmbientLoop());
    mainVideo.addEventListener('emptied', () => {
      stopAmbientLoop();
      resetLetterboxCrop();
      hasPaintedFrame = false;
      videoFrameDirty = true;
      lastUploadedVideoTime = -1;
      lastUploadedGeomKey = '';
      emaSameFrameCount = 0;
      canvas.classList.remove('active');
    });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopAmbientLoop();
      } else if (!mainVideo.paused && state.currentView === 'room') {
        startAmbientLoop();
      }
    });
    document.addEventListener('fullscreenchange', () => { syncAmbientUiState(); onLayoutChange(); });
    document.addEventListener('webkitfullscreenchange', () => { syncAmbientUiState(); onLayoutChange(); });

    roomToggle?.addEventListener('change', () => {
      ambientEnabled = !!roomToggle.checked;
      localStorage.setItem('oulo_ambient_mode', ambientEnabled ? '1' : '0');
      if (ambientEnabled) {
        syncAmbientUiState();
        hasPaintedFrame = false;
        paintAmbientFrame(true, 1);
        startAmbientLoop();
      } else {
        stopAmbientLoop();
        canvas.classList.remove('active');
        syncAmbientUiState();
      }
    });

    bassToggle?.addEventListener('change', () => {
      bassAmbientEnabled = !!bassToggle.checked;
      try { localStorage.setItem('oulo_bass_ambient', bassAmbientEnabled ? '1' : '0'); } catch {}
      if (bassAmbientEnabled) {
        if (state.currentView === 'room' && canUseWebAudioBoost()) {
          initAudioBoosterIfSafe();
        }
        startBassReactiveLoop();
      } else {
        stopBassReactiveLoop();
      }
    });

    edgeBlendToggle?.addEventListener('change', () => {
      edgeBlendEnabled = !!edgeBlendToggle.checked;
      try { localStorage.setItem('oulo_edge_blend', edgeBlendEnabled ? '1' : '0'); } catch {}
      syncAmbientUiState();
      if (hasPaintedFrame) paintAmbientFrame(true, 1);
    });

    syncAmbientUiState();
  })();

  // ================= ADAPTIVE SCENE ACCENT & CINEMA THEATER MODE =================
  (function initDynamicAccentAndCinemaTheater() {
    const rootStyle = document.documentElement.style;
    const dynamicToggle = $('roomDynamicAccentToggle');
    const theaterToggle = $('roomCinemaTheaterToggle');
    const theaterBtn = $('tvTheaterBtn');
    const presetGroup = $('roomPicturePresetGroup');
    const titleCard = $('cinemaTitleCard');
    const titleEyebrow = $('cinemaTitleEyebrow');
    const titleMain = $('cinemaTitleMain');
    const titleSub = $('cinemaTitleSub');

    let dynamicAccentEnabled = localStorage.getItem('oulo_dynamic_accent') !== '0';
    let cinemaTheaterEnabled = localStorage.getItem('oulo_cinema_theater') !== '0';
    let activePicPreset = localStorage.getItem('oulo_picture_preset') || 'original';
    if (!['original', 'cinema', 'night', 'oled'].includes(activePicPreset)) {
      activePicPreset = 'original';
    }

    // --- 1. ADAPTIVE SCENE ACCENT (16x9 Perceptual Circular-Hue Sampler + RGB EMA) ---
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = 16;
    sampleCanvas.height = 9;
    const sctx = sampleCanvas.getContext('2d', { willReadFrequently: true, alpha: false }) || sampleCanvas.getContext('2d');

    const DEFAULT_ACCENT = [142, 154, 170];
    let smoothRgb = [...DEFAULT_ACCENT];
    let accentTimer = null;

    function rgbToHsl(r, g, b) {
      r /= 255; g /= 255; b /= 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const l = (max + min) * 0.5;
      if (max === min) return [0, 0, l];
      const d = max - min;
      const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      let h = 0;
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
      return [h, s, l];
    }

    function hslToRgb(h, s, l) {
      if (s === 0) {
        const v = Math.round(l * 255);
        return [v, v, v];
      }
      const hue2rgb = (p, q, t) => {
        if (t < 0) t += 1;
        if (t > 1) t -= 1;
        if (t < 1 / 6) return p + (q - p) * 6 * t;
        if (t < 1 / 2) return q;
        if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
        return p;
      };
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      return [
        Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
        Math.round(hue2rgb(p, q, h) * 255),
        Math.round(hue2rgb(p, q, h - 1 / 3) * 255)
      ];
    }

    let lastAppliedAccentRgb = [-999, -999, -999];
    function applyAccentCss(rgb, force = false) {
      const r = Math.max(0, Math.min(255, Math.round(rgb[0])));
      const g = Math.max(0, Math.min(255, Math.round(rgb[1])));
      const b = Math.max(0, Math.min(255, Math.round(rgb[2])));
      // Skip :root style invalidation when scene color barely changed (prevents full-DOM recalc spikes)
      const diff = Math.abs(r - lastAppliedAccentRgb[0]) + Math.abs(g - lastAppliedAccentRgb[1]) + Math.abs(b - lastAppliedAccentRgb[2]);
      if (!force && diff < 9) return;
      lastAppliedAccentRgb = [r, g, b];
      const [h, s, l] = rgbToHsl(r, g, b);
      const [hr, hg, hb] = hslToRgb(h, Math.min(0.42, s + 0.02), Math.max(0.40, l - 0.06));
      // Perceptual luminance for guaranteed crisp contrast on muted matte surfaces
      const relLum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      const onColor = relLum > 0.46 ? '#0A0D12' : '#F4F6FA';
      rootStyle.setProperty('--scene-accent', `rgb(${r}, ${g}, ${b})`);
      rootStyle.setProperty('--scene-accent-hover', `rgb(${hr}, ${hg}, ${hb})`);
      if (window.__ouloFxEngine) window.__ouloFxEngine.syncSceneColor([r, g, b]);
      rootStyle.setProperty('--scene-accent-rgb', `${r}, ${g}, ${b}`);
      rootStyle.setProperty('--scene-accent-on', onColor);
    }

    function resetAccentCss() {
      smoothRgb = [...DEFAULT_ACCENT];
      lastAppliedAccentRgb = [-999, -999, -999];
      rootStyle.removeProperty('--scene-accent');
      rootStyle.removeProperty('--scene-accent-hover');
      rootStyle.removeProperty('--scene-accent-rgb');
      rootStyle.removeProperty('--scene-accent-on');
    }

    function isAccentSamplingAllowed() {
      if (!dynamicAccentEnabled) return false;
      if (document.hidden || state.currentView !== 'room') return false;
      if (state.room?.media?.streamType === 'youtube' || state.room?.media?.youtubeId) return false;
      return true;
    }

    function sampleSceneAccent(forceImmediate = false) {
      if (!sctx || !isAccentSamplingAllowed()) return;
      if (!mainVideo || mainVideo.readyState < 2 || mainVideo.videoWidth === 0 || mainVideo.videoHeight === 0) return;

      const vw = mainVideo.videoWidth;
      const vh = mainVideo.videoHeight;
      const cropX = Math.round(vw * 0.05);
      const cropY = Math.round(vh * 0.12);
      const sw = Math.max(1, vw - cropX * 2);
      const sh = Math.max(1, vh - cropY * 2);

      let data;
      try {
        sctx.drawImage(mainVideo, cropX, cropY, sw, sh, 0, 0, 16, 9);
        data = sctx.getImageData(0, 0, 16, 9).data;
      } catch {
        return;
      }

      let sumCos = 0;
      let sumSin = 0;
      let sumSat = 0;
      let sumLum = 0;
      let totalW = 0;

      for (let i = 0; i < data.length; i += 4) {
        const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
        if (l < 0.08 || l > 0.94) continue;
        // Prefer rich midtones over muddy shadows or washed-out highlights
        const midToneBias = Math.max(0.15, 1 - Math.abs(l - 0.5) * 1.35);
        const w = (Math.pow(s, 1.55) + 0.06) * midToneBias;
        const rad = h * Math.PI * 2;
        sumCos += Math.cos(rad) * w;
        sumSin += Math.sin(rad) * w;
        sumSat += s * w;
        sumLum += l * w;
        totalW += w;
      }

      let targetRgb;
      if (totalW < 0.4) {
        // Very dark / fade-to-black scene: settle softly into muted slate
        targetRgb = [smoothRgb[0] * 0.86 + 140 * 0.14, smoothRgb[1] * 0.86 + 148 * 0.14, smoothRgb[2] * 0.86 + 162 * 0.14];
      } else {
        let avgHue = Math.atan2(sumSin, sumCos) / (Math.PI * 2);
        if (avgHue < 0) avgHue += 1;
        const avgSat = sumSat / totalW;
        const avgLum = sumLum / totalW;
        // Faded, muted filmic palette (low saturation 18-34%, soft washed lightness 55-67%)
        const uiSat = avgSat < 0.10 ? 0.12 : Math.max(0.18, Math.min(0.34, avgSat * 0.42 + 0.11));
        const uiLum = Math.max(0.55, Math.min(0.67, avgLum * 0.24 + 0.48));
        targetRgb = hslToRgb(avgHue, uiSat, uiLum);
      }

      const alpha = forceImmediate ? 0.65 : 0.22;
      smoothRgb[0] += (targetRgb[0] - smoothRgb[0]) * alpha;
      smoothRgb[1] += (targetRgb[1] - smoothRgb[1]) * alpha;
      smoothRgb[2] += (targetRgb[2] - smoothRgb[2]) * alpha;
      applyAccentCss(smoothRgb);
    }

    function stopAccentLoop() {
      if (accentTimer) {
        clearInterval(accentTimer);
        accentTimer = null;
      }
    }

    function startAccentLoop() {
      stopAccentLoop();
      if (!isAccentSamplingAllowed()) return;
      sampleSceneAccent(true);
      if (!mainVideo.paused && !mainVideo.ended) {
        accentTimer = setInterval(() => {
          if (!isAccentSamplingAllowed() || mainVideo.paused || mainVideo.ended) {
            stopAccentLoop();
            return;
          }
          sampleSceneAccent(false);
        }, 1100);
      }
    }

    function syncDynamicAccentUi() {
      document.body.classList.toggle('dynamic-accent-on', dynamicAccentEnabled);
      if (dynamicToggle) dynamicToggle.checked = dynamicAccentEnabled;
      if (!dynamicAccentEnabled) {
        stopAccentLoop();
        resetAccentCss();
      } else if (state.currentView === 'room' && mainVideo && mainVideo.readyState >= 2) {
        startAccentLoop();
      }
    }

    dynamicToggle?.addEventListener('change', () => {
      dynamicAccentEnabled = !!dynamicToggle.checked;
      localStorage.setItem('oulo_dynamic_accent', dynamicAccentEnabled ? '1' : '0');
      syncDynamicAccentUi();
    });

    // --- 2. CINEMA THEATER MODE (LIGHTS-OUT DIMMER + OPENING TITLE CARD + PICTURE PRESETS) ---
    let dimTimer = null;
    let titleCardTimer = null;
    let lastTitleShownKey = '';

    function isAnyModalOpen() {
      return document.querySelectorAll('.modal-backdrop:not(.hidden)').length > 0;
    }

    function isUserInteractingWithChrome(targetEl) {
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || ae.isContentEditable)) {
        return true;
      }
      if (targetEl && targetEl.closest && targetEl.closest('.topbar, .nav-rail, .room-topbar, .z01-panel, .room-sidebar, .modal-card')) {
        return true;
      }
      return false;
    }

    function canDimHallLights() {
      if (!cinemaTheaterEnabled) return false;
      if (state.tvMode || state.currentView !== 'room') return false;
      if (window.innerWidth <= 900) return false;
      if (isPlayerOnlyFullscreen()) return false;
      if (!mainVideo || mainVideo.paused || mainVideo.ended || mainVideo.readyState < 2) return false;
      if (isAnyModalOpen()) return false;
      if (isUserInteractingWithChrome(null)) return false;
      return true;
    }

    let hallLightsDimmed = false;
    function setHallLightsDimmed(dim) {
      if (hallLightsDimmed === dim) return;
      hallLightsDimmed = dim;
      document.body.classList.toggle('cinema-lights-dim', dim);
    }

    function wakeHallLights(reschedule = true) {
      clearTimeout(dimTimer);
      dimTimer = null;
      setHallLightsDimmed(false);
      if (reschedule && canDimHallLights()) {
        dimTimer = setTimeout(() => {
          dimTimer = null;
          if (canDimHallLights()) {
            setHallLightsDimmed(true);
          }
        }, 3500);
      }
    }

    function scheduleHallDim(delayMs = 3500) {
      clearTimeout(dimTimer);
      dimTimer = null;
      if (!canDimHallLights()) {
        setHallLightsDimmed(false);
        return;
      }
      if (delayMs <= 0) {
        setHallLightsDimmed(true);
        return;
      }
      dimTimer = setTimeout(() => {
        dimTimer = null;
        if (canDimHallLights()) {
          setHallLightsDimmed(true);
        }
      }, delayMs);
    }

    function syncCinemaTheaterUi() {
      if (theaterToggle) theaterToggle.checked = cinemaTheaterEnabled;
      if (theaterBtn) theaterBtn.classList.toggle('active', cinemaTheaterEnabled);
      if (!cinemaTheaterEnabled) {
        wakeHallLights(false);
        hideCinemaTitleCard();
      } else {
        scheduleHallDim(1200);
      }
    }

    function toggleCinemaTheaterMode() {
      cinemaTheaterEnabled = !cinemaTheaterEnabled;
      localStorage.setItem('oulo_cinema_theater', cinemaTheaterEnabled ? '1' : '0');
      syncCinemaTheaterUi();
      if (cinemaTheaterEnabled && canDimHallLights()) {
        scheduleHallDim(150);
      }
      showTvCenterFeedback(cinemaTheaterEnabled ? 'film' : 'theater', cinemaTheaterEnabled ? 'Кинотеатр: свет приглушён' : 'Свет в зале включён');
    }
    window.__ouloToggleCinemaTheater = toggleCinemaTheaterMode;

    theaterToggle?.addEventListener('change', () => {
      cinemaTheaterEnabled = !!theaterToggle.checked;
      localStorage.setItem('oulo_cinema_theater', cinemaTheaterEnabled ? '1' : '0');
      syncCinemaTheaterUi();
    });

    theaterBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleCinemaTheaterMode();
    });

    // Picture Presets (original / cinema / night / oled)
    const PRESET_LABELS = {
      original: 'Оригинал',
      cinema: 'Кинозал',
      night: 'Ночной',
      oled: 'OLED Чёрный'
    };
    function applyPicturePreset(preset, announce = false) {
      activePicPreset = PRESET_LABELS[preset] ? preset : 'cinema';
      localStorage.setItem('oulo_picture_preset', activePicPreset);
      document.body.dataset.picPreset = activePicPreset;
      if (presetGroup) {
        presetGroup.querySelectorAll('.cinema-preset-pill').forEach(btn => {
          btn.classList.toggle('active', btn.dataset.picPreset === activePicPreset);
        });
      }
    }
    presetGroup?.addEventListener('click', (e) => {
      const btn = e.target.closest('.cinema-preset-pill');
      if (!btn) return;
      applyPicturePreset(btn.dataset.picPreset, true);
    });

    // Cinema Opening Title Card (shown once per loaded stream when playback begins)
    function hideCinemaTitleCard() {
      clearTimeout(titleCardTimer);
      titleCardTimer = null;
      if (titleCard) titleCard.classList.remove('visible');
    }

    function maybeShowCinemaTitleCard() {
      if (!cinemaTheaterEnabled || !titleCard || state.tvMode || prefersReducedMotion()) return;
      if (state.currentView !== 'room' || !state.room?.media) return;
      const streamKey = state.loadedStreamKey || state.room.media.streamUrl || '';
      if (!streamKey || streamKey === lastTitleShownKey) return;

      const media = state.room.media;
      const titleText = String(media.title || state.room.name || '').trim();
      if (!titleText) return;

      lastTitleShownKey = streamKey;
      const isSeries = !!(media.season && media.episode);
      if (titleEyebrow) {
        titleEyebrow.textContent = isSeries
          ? `СЕЗОН ${media.season} · СЕРИЯ ${media.episode}`
          : 'СЕАНС В ЗАЛЕ';
      }
      if (titleMain) titleMain.textContent = titleText;
      if (titleSub) {
        const parts = [];
        if (media.year) parts.push(String(media.year));
        if (media.voiceName) parts.push(media.voiceName);
        if (media.balancerName) parts.push(media.balancerName);
        titleSub.textContent = parts.join('  ·  ');
      }

      clearTimeout(titleCardTimer);
      requestAnimationFrame(() => {
        if (!cinemaTheaterEnabled || state.currentView !== 'room') return;
        titleCard.classList.add('visible');
        titleCardTimer = setTimeout(() => {
          titleCard.classList.remove('visible');
        }, 2600);
      });
    }

    // Wake house lights smoothly when user interacts with surrounding panels; re-dim once cursor returns to video
    let lastDimMoveCheck = 0;
    document.addEventListener('pointermove', (e) => {
      if (!cinemaTheaterEnabled || state.currentView !== 'room') return;
      const now = Date.now();
      if (now - lastDimMoveCheck < 240) return;
      lastDimMoveCheck = now;
      if (isUserInteractingWithChrome(e.target)) {
        if (hallLightsDimmed || dimTimer) wakeHallLights(true);
      } else if (!hallLightsDimmed && !dimTimer && canDimHallLights()) {
        scheduleHallDim(3500);
      }
    }, { passive: true });

    document.addEventListener('focusin', (e) => {
      if (state.currentView === 'room' && isUserInteractingWithChrome(e.target)) {
        wakeHallLights(false);
      }
    });
    document.addEventListener('focusout', () => {
      if (state.currentView === 'room' && canDimHallLights()) {
        scheduleHallDim(3000);
      }
    });

    // Video lifecycle bindings for both Dynamic Accent and Cinema Theater
    mainVideo.addEventListener('loadeddata', () => {
      if (dynamicAccentEnabled) startAccentLoop();
    });
    mainVideo.addEventListener('play', () => {
      if (dynamicAccentEnabled) startAccentLoop();
      scheduleHallDim(3500);
    });
    mainVideo.addEventListener('playing', () => {
      if (dynamicAccentEnabled) startAccentLoop();
      scheduleHallDim(3500);
      maybeShowCinemaTitleCard();
    });
    mainVideo.addEventListener('seeked', () => {
      if (dynamicAccentEnabled) sampleSceneAccent(true);
      hideCinemaTitleCard();
    });
    mainVideo.addEventListener('pause', () => {
      stopAccentLoop();
      wakeHallLights(false);
      hideCinemaTitleCard();
    });
    mainVideo.addEventListener('ended', () => {
      stopAccentLoop();
      wakeHallLights(false);
      hideCinemaTitleCard();
    });
    mainVideo.addEventListener('emptied', () => {
      stopAccentLoop();
      lastTitleShownKey = '';
      hideCinemaTitleCard();
      wakeHallLights(false);
      if (dynamicAccentEnabled) resetAccentCss();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopAccentLoop();
      } else if (!mainVideo.paused && state.currentView === 'room' && dynamicAccentEnabled) {
        startAccentLoop();
      }
    });
    document.addEventListener('fullscreenchange', () => {
      if (isPlayerOnlyFullscreen()) wakeHallLights(false);
      else scheduleHallDim(3000);
    });

    // Keep modals bright while open
    $('roomSettingsBtn')?.addEventListener('click', () => wakeHallLights(false));

    // Initial sync
    applyPicturePreset(activePicPreset, false);
    syncDynamicAccentUi();
    syncCinemaTheaterUi();
  })();

  // ================= 4D AI CINEMA FX ENGINE (YAMNet + CLIP Vision WebVTT + 8 VISUAL FX + WLED/HA + HAPTICS) =================
  (function initCinema4dFxEngine() {
    const statusSub = $('fxTrackStatusSub');
    const aiModelsSub = $('fxAiModelsSub');
    const analyzeBtn = $('fxAnalyzeBtn');
    const uploadBtn = $('fxUploadBtn');
    const fileInput = $('fxFileInput');
    const testBtn = $('fxTestBtn');
    const markersBox = $('tvFxMarkers');
    const progressBox = $('fxAnalyzeProgressBox');
    const progressLabel = $('fxAnalyzeProgressLabel');
    const progressPct = $('fxAnalyzeProgressPct');
    const progressFill = $('fxAnalyzeProgressFill');
    const livePill = $('fxLiveProgressPill');
    const livePillText = $('fxLiveProgressText');
    const livePillFill = $('fxLiveProgressFill');

    // 8-FX DOM Layers
    const particlesCanvas = $('fxParticlesCanvas');
    const projectorBeamEl = $('fxProjectorBeam');
    const stereoGlowEl = $('fxStereoGlow');
    const shockwaveEl = $('fxShockwaveRing');
    const lightningEl = $('fxLightningLayer');
    const heartbeatEl = $('fxHeartbeatVignette');
    const flashBloomEl = $('fxFlashBloom');

    // 4D FX Settings Toggles
    const cinemaFxToggle = $('roomCinemaFxToggle');
    const particlesToggle = $('roomParticlesToggle');
    const projectorBeamToggle = $('roomProjectorBeamToggle');
    const jumpscareToggle = $('roomJumpscareToggle');
    const imaxOpticsToggle = $('roomImaxOpticsToggle');
    const visualWindToggle = $('roomVisualWindToggle');
    const anamorphicCanvas = $('fxAnamorphicCanvas');

    const hapticToggle = $('roomHapticToggle');
    const hapticSub = $('roomHapticSub');
    const hapticStrengthGroup = $('roomHapticStrengthGroup');
    const playerWrapEl = $('playerWrapper');

    const isIOSDevice = /iP(?:hone|ad|od)/i.test(navigator.userAgent || '')
      || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
    const hasNativeVibrate = typeof navigator.vibrate === 'function' && !isIOSDevice;

    const smartHomeToggle = $('roomSmartHomeToggle');
    const smartHomeBox = $('smartHomeConfigBox');
    const wledInput = $('wledEndpointInput');
    const wledAmbientCheck = $('wledAmbientSyncToggle');
    const haWebhookInput = $('haWebhookInput');
    const haTokenInput = $('haTokenInput');
    const smartHomeHint = $('smartHomeHintText');
    const smartHomeTestBtn = $('smartHomeTestBtn');

    let cinemaFxEnabled = localStorage.getItem('oulo_fx_cinema') !== '0';
    let particlesEnabled = localStorage.getItem('oulo_fx_particles') !== '0';
    let projectorBeamEnabled = localStorage.getItem('oulo_fx_beam') !== '0';
    let jumpscareEnabled = localStorage.getItem('oulo_fx_jumpscare') !== '0';
    let imaxOpticsEnabled = localStorage.getItem('oulo_fx_imax_optics') !== '0';
    let visualWindEnabled = localStorage.getItem('oulo_fx_wind') !== '0';
    let imaxEngine = null;
    let imaxLoadingPromise = null;

    const p2pMeshToggle = $('roomP2pMeshToggle');
    if (p2pMeshToggle) {
      p2pMeshToggle.checked = p2pMeshEnabled;
      updateP2pMeshStatusUi(ouloMeshEngine ? ouloMeshEngine.getStatsSnapshot() : null);
      p2pMeshToggle.addEventListener('change', () => {
        p2pMeshEnabled = !!p2pMeshToggle.checked;
        try { localStorage.setItem('oulo_p2p_mesh', p2pMeshEnabled ? '1' : '0'); } catch {}
        if (ouloMeshEngine) {
          ouloMeshEngine.setEnabled(p2pMeshEnabled);
          if (p2pMeshEnabled && state.room?.code) ouloMeshEngine.joinRoom(state.room.code);
          updateP2pMeshStatusUi(ouloMeshEngine.getStatsSnapshot());
        } else {
          updateP2pMeshStatusUi(null);
          if (p2pMeshEnabled && state.room?.code) {
            ensureP2pMeshLoaded().then((m) => m && state.room?.code && m.joinRoom(state.room.code));
          }
        }
      });
    }

    let hapticEnabled = localStorage.getItem('oulo_fx_haptic') !== '0';
    let hapticLevel = localStorage.getItem('oulo_fx_haptic_level') || 'medium';
    if (!['light', 'medium', 'strong'].includes(hapticLevel)) hapticLevel = 'medium';

    let smartHomeEnabled = localStorage.getItem('oulo_smarthome_enabled') === '1';
    let wledEndpoint = localStorage.getItem('oulo_wled_url') || '';
    let wledAmbientSync = localStorage.getItem('oulo_wled_ambient') !== '0';
    let haWebhookUrl = localStorage.getItem('oulo_ha_webhook') || '';
    let haBearerToken = localStorage.getItem('oulo_ha_token') || '';

    let activeTrackEl = null;
    let activeBlobUrl = '';
    let activeFxKey = '';
    let activeMediaRef = null;
    let activeCueCount = 0;
    let lastMountedVttRev = 0;
    let pollTimer = null;
    let firedCueKeys = new Set();
    let lastSceneRgb = [142, 154, 170];
    let lastWledSentRgb = [-999, -999, -999];
    let lastWledSceneAt = 0;
    let lastWledFxReturnTimer = null;
    let lastHaFxAt = 0;
    let lastHapticFxAt = 0;
    let aiModelsChecked = false;

    function tr(s) {
      return typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s;
    }

    function setStatusText(text) {
      if (statusSub) statusSub.textContent = tr(text);
    }

    function canRunProVisualFx(forceDemo = false) {
      if (state.tvMode || prefersReducedMotion()) return false;
      if (document.hidden || state.currentView !== 'room') return false;
      if (isPlayerOnlyFullscreen()) return false;
      if (!forceDemo && !isUserPremium()) return false;
      return true;
    }

    // Fetch installed AI models status from server once
    function checkServerAiModels() {
      if (aiModelsChecked || !aiModelsSub) return;
      aiModelsChecked = true;
      fetch('/api/fx/models', { cache: 'no-store' })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (!data || !aiModelsSub) return;
          const names = [];
          if (data.yamnet?.installed) names.push('YAMNet');
          if (data.vision?.installed) names.push('CLIP Vision');
          aiModelsSub.textContent = names.length
            ? `AI: ${names.join(' + ')} ${tr('активны на сервере')}`
            : tr('AI: базовый DSP-режим');
        })
        .catch(() => {});
    }

    // --- A. 8 CINEMA VISUAL EFFECTS ENGINE (PURE GPU + STRICT OUTSIDE-VIDEO PARTICLES) ---
    let stereoTimer = null;
    let lastStereoAt = 0;
    function triggerStereoSweep(pan, rgb = null, intensity = 0.75, forceDemo = false) {
      if (!stereoGlowEl || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      const now = Date.now();
      if (!forceDemo && now - lastStereoAt < 780) return;
      lastStereoAt = now;
      const dir = pan >= 0 ? 'right' : 'left';
      const base = Array.isArray(rgb) && rgb.length === 3 ? rgb : lastSceneRgb;
      // Avoid desaturated white flashes on neutral scenes: push softly toward cinema cyan/amber edge tint
      const maxC = Math.max(base[0], base[1], base[2]);
      const minC = Math.min(base[0], base[1], base[2]);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      const col = sat < 0.20
        ? (dir === 'left' ? [82, 178, 255] : [255, 148, 86])
        : base;
      const op = Math.max(0.24, Math.min(0.56, 0.24 + Math.abs(pan) * 0.34 * intensity));
      stereoGlowEl.style.setProperty('--fx-sweep-rgb', `${col[0]}, ${col[1]}, ${col[2]}`);
      stereoGlowEl.style.setProperty('--fx-sweep-op', op.toFixed(2));
      stereoGlowEl.classList.remove('sweep-left', 'sweep-right');
      void stereoGlowEl.offsetWidth;
      stereoGlowEl.classList.add(dir === 'right' ? 'sweep-right' : 'sweep-left');
      clearTimeout(stereoTimer);
      stereoTimer = setTimeout(() => {
        stereoGlowEl.classList.remove('sweep-left', 'sweep-right');
      }, 620);
    }

    let shockwaveTimer = null;
    function triggerShockwave(rgb = [255, 128, 46], intensity = 0.85, forceDemo = false) {
      if (!shockwaveEl || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      const rect = playerWrapEl ? playerWrapEl.getBoundingClientRect() : null;
      if (rect && rect.width > 60 && rect.height > 60) {
        shockwaveEl.style.setProperty('--fx-sw-x', `${Math.round(rect.left + rect.width * 0.5)}px`);
        shockwaveEl.style.setProperty('--fx-sw-y', `${Math.round(rect.top + rect.height * 0.5)}px`);
        shockwaveEl.style.setProperty('--fx-sw-w', `${Math.round(rect.width)}px`);
        shockwaveEl.style.setProperty('--fx-sw-h', `${Math.round(rect.height)}px`);
      }
      const col = Array.isArray(rgb) && rgb.length === 3 ? rgb : [255, 128, 46];
      shockwaveEl.style.setProperty('--fx-sw-rgb', `${col[0]}, ${col[1]}, ${col[2]}`);
      shockwaveEl.classList.remove('firing');
      void shockwaveEl.offsetWidth;
      shockwaveEl.classList.add('firing');
      clearTimeout(shockwaveTimer);
      shockwaveTimer = setTimeout(() => shockwaveEl.classList.remove('firing'), 740);
      triggerKineticScreenThump(intensity, 1.15);
      burstExplosionSparks(Math.round(22 + intensity * 18), col, forceDemo);
    }
    window.__ouloPreviewShockwave = (rgb, intensity) => triggerShockwave(rgb || [255, 118, 34], intensity ?? 0.96, true);

    let lightningTimer = null;
    function triggerLightning(intensity = 0.9, forceDemo = false) {
      if (!lightningEl || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      lightningEl.classList.remove('firing');
      void lightningEl.offsetWidth;
      lightningEl.classList.add('firing');
      clearTimeout(lightningTimer);
      lightningTimer = setTimeout(() => lightningEl.classList.remove('firing'), 600);
      pulseProjectorBeam(forceDemo);
      triggerFlashBloom([214, 236, 255], Math.min(1, intensity * 0.85), forceDemo);
    }

    let heartbeatTimer = null;
    function triggerHeartbeat(intensity = 0.75, forceDemo = false) {
      if (!heartbeatEl || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      heartbeatEl.classList.remove('firing');
      void heartbeatEl.offsetWidth;
      heartbeatEl.classList.add('firing');
      clearTimeout(heartbeatTimer);
      heartbeatTimer = setTimeout(() => heartbeatEl.classList.remove('firing'), 2150);
    }

    let flashBloomTimer = null;
    function triggerFlashBloom(rgb = [255, 245, 232], intensity = 0.8, forceDemo = false) {
      if (!flashBloomEl || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      const col = Array.isArray(rgb) && rgb.length === 3 ? rgb : [255, 245, 232];
      flashBloomEl.style.setProperty('--fx-bloom-rgb', `${col[0]}, ${col[1]}, ${col[2]}`);
      flashBloomEl.classList.remove('firing');
      void flashBloomEl.offsetWidth;
      flashBloomEl.classList.add('firing');
      clearTimeout(flashBloomTimer);
      flashBloomTimer = setTimeout(() => flashBloomEl.classList.remove('firing'), 780);
      pulseProjectorBeam(forceDemo);
    }

    let jumpscareTimer = null;
    function triggerJumpscare(intensity = 0.95, forceDemo = false) {
      if (!playerWrapEl || (!forceDemo && (!cinemaFxEnabled || !jumpscareEnabled)) || !canRunProVisualFx(forceDemo)) return;
      playerWrapEl.classList.remove('fx-jumpscare');
      void playerWrapEl.offsetWidth;
      playerWrapEl.classList.add('fx-jumpscare');
      clearTimeout(jumpscareTimer);
      jumpscareTimer = setTimeout(() => playerWrapEl.classList.remove('fx-jumpscare'), 390);
      triggerFlashBloom([255, 236, 242], intensity, forceDemo);
    }

    let beamPulseTimer = null;
    let beamFilmActive = false;

    function positionProjectorBeam() {
      if (!projectorBeamEl) return;
      const target = playerWrapEl || mainVideo;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      if (!rect || rect.width < 40 || rect.height < 40) return;
      const cx = Math.round(rect.left + rect.width / 2);
      const topY = Math.max(-44, Math.round(rect.top - 48));
      const beamW = Math.round(Math.min(window.innerWidth * 0.9, Math.max(rect.width * 1.04, 420)));
      const beamH = Math.round(Math.min(window.innerHeight * 0.6, Math.max(rect.height * 0.7, 250)));
      projectorBeamEl.style.setProperty('--fx-beam-x', `${cx}px`);
      projectorBeamEl.style.setProperty('--fx-beam-top', `${topY}px`);
      projectorBeamEl.style.setProperty('--fx-beam-w', `${beamW}px`);
      projectorBeamEl.style.setProperty('--fx-beam-h', `${beamH}px`);
    }

    if (typeof ResizeObserver === 'function' && playerWrapEl) {
      try {
        const beamRo = new ResizeObserver(() => positionProjectorBeam());
        beamRo.observe(playerWrapEl);
      } catch {}
    }

    function syncProjectorBeamState() {
      if (!projectorBeamEl) return;
      const hasStream = !!(mainVideo && state.loadedStreamKey && !mainVideo.ended);
      if (!hasStream) beamFilmActive = false;
      const allowed = projectorBeamEnabled && cinemaFxEnabled && canRunProVisualFx(false);
      const shouldShow = allowed && hasStream && (beamFilmActive || !mainVideo.paused);
      if (shouldShow) {
        beamFilmActive = true;
        positionProjectorBeam();
      }
      projectorBeamEl.classList.toggle('active', !!shouldShow);
      projectorBeamEl.classList.toggle('is-paused', !!(shouldShow && mainVideo && mainVideo.paused));
    }
    function pulseProjectorBeam(forceDemo = false) {
      if (!projectorBeamEl || (!forceDemo && (!projectorBeamEnabled || !cinemaFxEnabled || !beamFilmActive)) || !canRunProVisualFx(forceDemo)) return;
      positionProjectorBeam();
      projectorBeamEl.classList.add('active', 'pulse');
      clearTimeout(beamPulseTimer);
      beamPulseTimer = setTimeout(() => {
        projectorBeamEl.classList.remove('pulse');
        syncProjectorBeamState();
      }, 280);
    }

    // --- B. OUTSIDE-VIDEO ATMOSPHERIC PARTICLES + PICTURE-BASED 4D WIND ENGINE ---
    const pCtx = particlesCanvas ? particlesCanvas.getContext('2d') : null;
    let particleMode = 'neutral';
    let particleModeUntil = 0;
    let particlesArr = [];
    let sparkBursts = [];
    let shockwaveWaves = [];
    let shockwaveRays = [];
    let windRibbons = [];
    let windMotes = [];
    let windState = { vx: 0.9, vy: 0.05, strength: 0, rgb: [204, 226, 248], demoUntil: 0, demoStrength: 0, demoVx: 1.0 };
    let particleRaf = 0;
    let lastParticleTick = 0;
    let cachedExcludeRect = null;
    let cachedRectAt = 0;

    function resizeParticlesCanvas() {
      if (!particlesCanvas) return;
      const qp = window.__ouloQualityProfile;
      const maxDpr = qp ? qp.particleDpr : 1.25;
      const dpr = Math.min(maxDpr, window.devicePixelRatio || 1);
      const w = Math.max(1, Math.round(window.innerWidth * dpr));
      const h = Math.max(1, Math.round(window.innerHeight * dpr));
      if (particlesCanvas.width !== w || particlesCanvas.height !== h) {
        particlesCanvas.width = w;
        particlesCanvas.height = h;
      }
      if (pCtx) pCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    window.addEventListener('oulo:perf-tier-change', () => {
      if (particleRaf) resizeParticlesCanvas();
    });

    function getExcludeRect(now) {
      if (!playerWrapEl) return null;
      if (!cachedExcludeRect || now - cachedRectAt > 600) {
        cachedRectAt = now;
        const r = playerWrapEl.getBoundingClientRect();
        if (r.width > 40 && r.height > 40) {
          cachedExcludeRect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        }
      }
      return cachedExcludeRect;
    }

    function isInsidePlayerRect(x, y, rect) {
      if (!rect) return false;
      return x >= rect.left - 8 && x <= rect.right + 8 && y >= rect.top - 8 && y <= rect.bottom + 8;
    }

    function spawnAmbientParticle(mode, vw, vh, rect) {
      for (let attempt = 0; attempt < 6; attempt++) {
        let x = Math.random() * vw;
        let y = mode === 'fire' ? vh + Math.random() * 24 : -Math.random() * 30;
        if (attempt >= 3 && rect) {
          // Bias into side margins if viewport is tight
          x = Math.random() < 0.5 ? Math.random() * Math.max(20, rect.left) : rect.right + Math.random() * Math.max(20, vw - rect.right);
          y = Math.random() * vh;
        }
        if (isInsidePlayerRect(x, y, rect)) continue;
        if (mode === 'fire') {
          return { x, y, vx: (Math.random() - 0.5) * 0.7, vy: -(0.8 + Math.random() * 1.9), r: 1.4 + Math.random() * 2.2, alpha: 0.45 + Math.random() * 0.45, life: 1, decay: 0.004 + Math.random() * 0.005, col: Math.random() < 0.5 ? '255,138,42' : '255,204,88' };
        }
        if (mode === 'snow') {
          return { x, y, vx: (Math.random() - 0.5) * 0.55, vy: 0.45 + Math.random() * 0.95, r: 1.8 + Math.random() * 2.6, alpha: 0.32 + Math.random() * 0.42, life: 1, decay: 0.0022, col: '215,236,255' };
        }
        if (mode === 'rain') {
          return { x, y, vx: -1.4 - Math.random() * 0.8, vy: 6.5 + Math.random() * 4.5, r: 1.1, len: 10 + Math.random() * 10, alpha: 0.22 + Math.random() * 0.28, life: 1, decay: 0.012, col: '156,204,255' };
        }
        // neon / ocean subtle motes
        const col = mode === 'neon' ? '210,110,255' : '82,212,240';
        return { x, y: Math.random() * vh, vx: (Math.random() - 0.5) * 0.35, vy: -0.25 - Math.random() * 0.35, r: 1.6 + Math.random() * 2.2, alpha: 0.26 + Math.random() * 0.32, life: 1, decay: 0.003, col };
      }
      return null;
    }

    function stopParticlesLoop() {
      if (particleRaf) {
        cancelAnimationFrame(particleRaf);
        particleRaf = 0;
      }
      windRibbons.length = 0;
      windMotes.length = 0;
      shockwaveWaves.length = 0;
      shockwaveRays.length = 0;
      if (pCtx && particlesCanvas) {
        pCtx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      }
      particlesCanvas?.classList.remove('active');
    }

    function spawnWindRibbon(vw, vh, rect, vx, vy, strength, rgb) {
      const dir = vx >= 0 ? 1 : -1;
      const len = (130 + Math.random() * 170) * (0.75 + strength * 0.55);
      // Distribute across top/bottom/side Ambilight strips around the video
      let x = dir > 0 ? -len * 0.45 + Math.random() * (vw * 0.45) : vw + len * 0.45 - Math.random() * (vw * 0.45);
      let y = Math.random() * vh;
      if (rect && Math.random() < 0.65) {
        // Favor upper/lower cinema Ambilight bands or outer side wings where wind is most visible
        const topSpace = Math.max(0, rect.top);
        const botSpace = Math.max(0, vh - rect.bottom);
        if (topSpace > 22 && Math.random() < 0.45) {
          y = 6 + Math.random() * (topSpace - 10);
        } else if (botSpace > 22 && Math.random() < 0.55) {
          y = rect.bottom + 6 + Math.random() * (botSpace - 10);
        } else {
          x = dir > 0 ? -len * 0.3 : vw + len * 0.3;
          y = Math.random() * vh;
        }
      }
      const speed = (6.5 + Math.random() * 7.5) * (0.65 + strength * 0.85);
      return {
        x,
        y,
        vx: dir * speed,
        vy: vy * speed * 0.35 + (Math.random() - 0.5) * 0.6,
        len,
        amp: 4 + Math.random() * 12,
        freq: 0.018 + Math.random() * 0.022,
        phase: Math.random() * Math.PI * 2,
        width: 1.6 + Math.random() * 1.9,
        alpha: (0.24 + Math.random() * 0.30) * Math.min(1, 0.62 + strength * 0.65),
        life: 1,
        decay: 0.009 + Math.random() * 0.009,
        col: `${rgb[0]},${rgb[1]},${rgb[2]}`
      };
    }

    function spawnWindMote(vw, vh, rect, vx, vy, strength, rgb) {
      const dir = vx >= 0 ? 1 : -1;
      for (let attempt = 0; attempt < 5; attempt++) {
        const x = attempt < 2
          ? (dir > 0 ? -12 + Math.random() * (vw * 0.35) : vw + 12 - Math.random() * (vw * 0.35))
          : Math.random() * vw;
        const y = Math.random() * vh;
        if (isInsidePlayerRect(x, y, rect)) continue;
        const speed = (3.6 + Math.random() * 5.8) * (0.6 + strength * 0.85);
        return {
          x,
          y,
          vx: dir * speed,
          vy: vy * speed * 0.35 + (Math.random() - 0.5) * 0.85,
          r: 0.9 + Math.random() * 1.6,
          phase: Math.random() * Math.PI * 2,
          alpha: (0.20 + Math.random() * 0.30) * Math.min(1, 0.55 + strength * 0.6),
          life: 1,
          decay: 0.010 + Math.random() * 0.012,
          col: `${rgb[0]},${rgb[1]},${rgb[2]}`
        };
      }
      return null;
    }

    function onVisualWind(data) {
      if (!data || typeof data !== 'object') return;
      if (!visualWindEnabled || !cinemaFxEnabled || !canRunProVisualFx(false)) {
        windState.strength = 0;
        return;
      }
      const s = Math.max(0, Math.min(1, Number(data.strength) || 0));
      windState.strength = s;
      if (s > 0.03) {
        windState.vx = Number.isFinite(Number(data.vx)) ? Number(data.vx) : 1;
        windState.vy = Number.isFinite(Number(data.vy)) ? Number(data.vy) : 0;
        if (Array.isArray(data.rgb) && data.rgb.length === 3) windState.rgb = data.rgb;
      }
      if (s > 0.08 && particlesCanvas && pCtx) {
        ensureParticlesLoop();
      }
    }

    function triggerWindGust(dir = 1, strength = 0.85, rgb = [198, 228, 255], forceDemo = false, durationMs = 2400) {
      if (!particlesCanvas || !pCtx || (!forceDemo && (!visualWindEnabled || !cinemaFxEnabled)) || !canRunProVisualFx(forceDemo)) return;
      windState.demoVx = dir >= 0 ? 1.15 : -1.15;
      windState.demoStrength = Math.max(0.25, Math.min(1, strength));
      windState.demoUntil = Date.now() + durationMs;
      if (Array.isArray(rgb) && rgb.length === 3) windState.rgb = rgb;
      ensureParticlesLoop();
    }

    function ensureParticlesLoop() {
      if (!particlesCanvas || !pCtx) return;
      if (particleRaf) return;
      resizeParticlesCanvas();
      particlesCanvas.classList.add('active');
      lastParticleTick = 0;
      particleRaf = requestAnimationFrame(tickParticles);
    }

    function setAtmosphereMode(mode, intensity = 0.7, durationMs = 13500) {
      const m = String(mode || 'neutral').toLowerCase();
      if (!cinemaFxEnabled || !canRunProVisualFx(false)) {
        particleMode = 'neutral';
        return;
      }
      if (m === 'wind') {
        if (visualWindEnabled) {
          triggerWindGust(Math.random() < 0.5 ? 1 : -1, Math.max(0.45, intensity), lastSceneRgb.map(c => Math.round(c * 0.42 + 230 * 0.58)), false, Math.min(12000, durationMs));
        }
        return;
      }
      if (!particlesEnabled || !['fire', 'snow', 'rain', 'neon', 'ocean'].includes(m)) {
        particleMode = 'neutral';
        return;
      }
      particleMode = m;
      particleModeUntil = Date.now() + durationMs;
      ensureParticlesLoop();
    }

    function spawnCanvasShockwave(rgb = [255, 128, 46], fringe = [118, 206, 255], intensity = 0.9, forceDemo = false) {
      if (!particlesCanvas || !pCtx || (!forceDemo && !cinemaFxEnabled) || !canRunProVisualFx(forceDemo)) return;
      const now = Date.now();
      const rect = getExcludeRect(now);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cx = rect ? rect.left + rect.width * 0.5 : vw * 0.5;
      const cy = rect ? rect.top + rect.height * 0.5 : vh * 0.45;
      // Circumscribe the video corners so the volumetric wave is immediately visible around the whole frame
      const rx = rect ? rect.width * 0.56 : vw * 0.36;
      const ry = rect ? rect.height * 0.60 : vh * 0.28;
      const colStr = `${rgb[0]},${rgb[1]},${rgb[2]}`;
      const fringeStr = `${fringe[0]},${fringe[1]},${fringe[2]}`;

      // Wave rings & refractive optical distortion are handled on GPU CSS + 160x90 Ambient Canvas (<0.3ms total!).
      // Keep only lightweight volumetric blast light cones on the particle canvas (eliminates 10x full-screen lineWidth=42 strokes!).
      const coneCount = Math.round(6 + intensity * 3);
      for (let i = 0; i < coneCount; i++) {
        const ang = (Math.PI * 2 * i) / coneCount + (Math.random() - 0.5) * 0.24;
        shockwaveRays.push({
          cx, cy,
          ang,
          spread: 0.085 + Math.random() * 0.11,
          innerDist: Math.hypot(Math.cos(ang) * (rx * 0.84), Math.sin(ang) * (ry * 0.84)),
          reach: (180 + Math.random() * 230) * (0.85 + intensity * 0.35),
          life: 1,
          decay: 0.046 + Math.random() * 0.022,
          alpha: (0.09 + Math.random() * 0.09) * intensity,
          col: i % 3 === 0 ? fringeStr : colStr
        });
      }
      if (shockwaveRays.length > 28) shockwaveRays.splice(0, shockwaveRays.length - 28);
      ensureParticlesLoop();
    }

    function burstExplosionSparks(count = 34, rgb = [255, 138, 42], forceDemo = false) {
      if (!particlesCanvas || !pCtx || (!forceDemo && (!particlesEnabled || !cinemaFxEnabled)) || !canRunProVisualFx(forceDemo)) return;
      const rect = getExcludeRect(Date.now());
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const cx = rect ? rect.left + rect.width * 0.5 : vw * 0.5;
      const cy = rect ? rect.top + rect.height * 0.5 : vh * 0.45;
      const hw = rect ? rect.width * 0.5 : vw * 0.32;
      const hh = rect ? rect.height * 0.5 : vh * 0.25;
      const colStr = `${rgb[0]},${rgb[1]},${rgb[2]}`;
      const isWarm = rgb[0] > rgb[2] + 35;
      const hotCol = isWarm ? '255,232,162' : '212,246,255';
      const qp = window.__ouloQualityProfile;
      const density = qp ? qp.particleDensity : 1;
      const effCount = Math.max(6, Math.round(count * density));
      for (let i = 0; i < effCount; i++) {
        const ang = ((Math.PI * 2 * i) / Math.max(1, effCount)) + (Math.random() - 0.5) * 0.34;
        const cos = Math.cos(ang);
        const sin = Math.sin(ang);
        // Project neatly onto the rounded rectangular border of the video screen
        const ax = Math.abs(cos);
        const ay = Math.abs(sin);
        const edgeScale = 1 / Math.max(ax / Math.max(1, hw), ay / Math.max(1, hh));
        const sx = cx + cos * (edgeScale + 4 + Math.random() * 14);
        const sy = cy + sin * (edgeScale + 4 + Math.random() * 14);
        const tier = i % 7 === 0 ? 'hero' : (i % 3 === 0 ? 'mote' : 'ember');
        const spd = tier === 'hero'
          ? (4.2 + Math.random() * 5.2)
          : (tier === 'mote' ? (1.4 + Math.random() * 2.6) : (2.6 + Math.random() * 4.4));
        const swirl = (Math.random() - 0.5) * (tier === 'mote' ? 0.14 : 0.08);
        sparkBursts.push({
          x: sx,
          y: sy,
          vx: cos * spd,
          vy: sin * spd - 0.28,
          swirl,
          r: tier === 'hero' ? (2.6 + Math.random() * 1.4) : (tier === 'mote' ? (1.0 + Math.random() * 0.8) : (1.5 + Math.random() * 1.3)),
          life: 1,
          decay: tier === 'mote' ? (0.014 + Math.random() * 0.012) : (0.019 + Math.random() * 0.018),
          phase: Math.random() * Math.PI * 2,
          tier,
          col: tier === 'hero' ? hotCol : colStr
        });
      }
      if (sparkBursts.length > 96) sparkBursts.splice(0, sparkBursts.length - 96);
      ensureParticlesLoop();
    }

    function tickParticles(ts) {
      particleRaf = 0;
      if (!pCtx || !particlesCanvas) return;
      if (document.hidden || state.currentView !== 'room' || isPlayerOnlyFullscreen()) {
        stopParticlesLoop();
        return;
      }
      const pInterval = (window.__ouloQualityProfile && window.__ouloQualityProfile.particleMs) || 32;
      if (lastParticleTick && ts - lastParticleTick < pInterval) {
        particleRaf = requestAnimationFrame(tickParticles);
        return;
      }
      lastParticleTick = ts;

      const now = Date.now();
      const videoPaused = mainVideo && (mainVideo.paused || mainVideo.ended);
      if (now > particleModeUntil || videoPaused) {
        particleMode = 'neutral';
      }

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const rect = getExcludeRect(now);
      pCtx.clearRect(0, 0, vw, vh);

      // Compute active picture-based 4D wind vector (optical flow + gust/demo)
      const demoWindActive = now < windState.demoUntil;
      const liveWindActive = !videoPaused && visualWindEnabled && cinemaFxEnabled && windState.strength > 0.06;
      const effWindStrength = demoWindActive
        ? Math.max(windState.demoStrength * Math.min(1, (windState.demoUntil - now) / 600), liveWindActive ? windState.strength : 0)
        : (liveWindActive ? windState.strength : 0);
      const effWindVx = demoWindActive ? windState.demoVx : (windState.vx || 1);
      const effWindVy = demoWindActive ? 0.06 : (windState.vy || 0);
      const windRgb = windState.rgb || [204, 226, 248];

      const targetCount = (particleMode !== 'neutral' && particlesEnabled && cinemaFxEnabled)
        ? (particleMode === 'rain' ? 28 : 22)
        : 0;
      while (particlesArr.length < targetCount) {
        const np = spawnAmbientParticle(particleMode, vw, vh, rect);
        if (!np) break;
        particlesArr.push(np);
      }

      for (let i = particlesArr.length - 1; i >= 0; i--) {
        const p = particlesArr[i];
        // Physical wind coupling: snow, rain and sparks bend naturally with picture wind!
        p.x += p.vx + effWindVx * effWindStrength * 2.4;
        p.y += p.vy + effWindVy * effWindStrength * 0.9;
        p.life -= p.decay;
        if (p.life <= 0 || p.x < -30 || p.x > vw + 30 || p.y < -40 || p.y > vh + 40) {
          particlesArr.splice(i, 1);
          continue;
        }
        if (isInsidePlayerRect(p.x, p.y, rect)) continue;
        const a = Math.max(0, Math.min(1, p.alpha * Math.min(1, p.life * 2)));
        if (p.len) {
          pCtx.strokeStyle = `rgba(${p.col},${a.toFixed(2)})`;
          pCtx.lineWidth = p.r;
          pCtx.beginPath();
          pCtx.moveTo(p.x, p.y);
          pCtx.lineTo(p.x + (p.vx + effWindVx * effWindStrength * 2.4) * 1.4, p.y + p.len);
          pCtx.stroke();
        } else {
          pCtx.fillStyle = `rgba(${p.col},${a.toFixed(2)})`;
          pCtx.beginPath();
          pCtx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          pCtx.fill();
        }
      }

      // Picture-based 4D Wind Ribbons (silky aerodynamic airflow curves outside video frame)
      const targetRibbons = effWindStrength > 0.06 ? Math.round(6 + effWindStrength * 12) : 0;
      while (windRibbons.length < targetRibbons) {
        windRibbons.push(spawnWindRibbon(vw, vh, rect, effWindVx, effWindVy, effWindStrength, windRgb));
      }
      const targetMotes = effWindStrength > 0.06 ? Math.round(8 + effWindStrength * 18) : 0;
      while (windMotes.length < targetMotes) {
        const nm = spawnWindMote(vw, vh, rect, effWindVx, effWindVy, effWindStrength, windRgb);
        if (!nm) break;
        windMotes.push(nm);
      }

      if (windRibbons.length > 0) {
        pCtx.save();
        pCtx.lineCap = 'round';
        for (let i = windRibbons.length - 1; i >= 0; i--) {
          const wb = windRibbons[i];
          wb.x += wb.vx;
          wb.y += wb.vy + Math.sin(wb.phase + wb.x * wb.freq) * 0.45;
          wb.phase += 0.09;
          wb.life -= wb.decay;
          if (wb.life <= 0 || wb.x < -wb.len - 60 || wb.x > vw + wb.len + 60 || wb.y < -60 || wb.y > vh + 60) {
            windRibbons.splice(i, 1);
            continue;
          }
          const env = Math.sin(Math.min(1, Math.max(0, wb.life)) * Math.PI);
          const a = Math.max(0, Math.min(0.62, wb.alpha * env));
          if (a < 0.015) continue;

          const dir = wb.vx >= 0 ? 1 : -1;
          const tailX = wb.x - dir * wb.len;
          const grad = pCtx.createLinearGradient(tailX, wb.y, wb.x, wb.y);
          grad.addColorStop(0, `rgba(${wb.col},0)`);
          grad.addColorStop(0.35, `rgba(${wb.col},${(a * 0.65).toFixed(3)})`);
          grad.addColorStop(0.72, `rgba(${wb.col},${a.toFixed(3)})`);
          grad.addColorStop(1, `rgba(${wb.col},0)`);

          pCtx.strokeStyle = grad;
          pCtx.lineWidth = wb.width;
          pCtx.beginPath();
          const steps = 6;
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const px = tailX + dir * wb.len * t;
            const py = wb.y + Math.sin(wb.phase + px * wb.freq) * wb.amp * Math.sin(t * Math.PI);
            if (s === 0) pCtx.moveTo(px, py);
            else pCtx.lineTo(px, py);
          }
          pCtx.stroke();
        }
        pCtx.restore();
      }

      for (let i = windMotes.length - 1; i >= 0; i--) {
        const m = windMotes[i];
        m.phase += 0.14;
        m.x += m.vx;
        m.y += m.vy + Math.sin(m.phase) * 0.7;
        m.life -= m.decay;
        if (m.life <= 0 || m.x < -30 || m.x > vw + 30 || m.y < -30 || m.y > vh + 30) {
          windMotes.splice(i, 1);
          continue;
        }
        if (isInsidePlayerRect(m.x, m.y, rect)) continue;
        const a = Math.max(0, Math.min(0.55, m.alpha * Math.sin(Math.min(1, Math.max(0, m.life)) * Math.PI)));
        if (a < 0.015) continue;
        pCtx.strokeStyle = `rgba(${m.col},${a.toFixed(3)})`;
        pCtx.lineWidth = m.r;
        pCtx.lineCap = 'round';
        pCtx.beginPath();
        pCtx.moveTo(m.x, m.y);
        pCtx.lineTo(m.x - m.vx * 1.35, m.y - m.vy * 1.1);
        pCtx.stroke();
      }

      // Soft Volumetric Blast God-Ray Cones (atmospheric light flooding outward from behind the screen)
      if (shockwaveRays.length > 0) {
        pCtx.save();
        pCtx.globalCompositeOperation = 'lighter';
        for (let i = shockwaveRays.length - 1; i >= 0; i--) {
          const r = shockwaveRays[i];
          r.life -= r.decay;
          if (r.life <= 0) {
            shockwaveRays.splice(i, 1);
            continue;
          }
          const progress = 1 - r.life;
          const ease = 1 - Math.pow(1 - progress, 2.4);
          const outerDist = r.innerDist + r.reach * (0.42 + ease * 0.68);
          const a = Math.max(0, Math.min(0.24, r.alpha * Math.pow(r.life, 1.35)));
          const a1 = r.ang - r.spread;
          const a2 = r.ang + r.spread;
          const midX = r.cx + Math.cos(r.ang) * outerDist;
          const midY = r.cy + Math.sin(r.ang) * outerDist;
          const startX = r.cx + Math.cos(r.ang) * (r.innerDist * 0.78);
          const startY = r.cy + Math.sin(r.ang) * (r.innerDist * 0.78);
          const grad = pCtx.createLinearGradient(startX, startY, midX, midY);
          grad.addColorStop(0, `rgba(${r.col},${a.toFixed(3)})`);
          grad.addColorStop(0.52, `rgba(${r.col},${(a * 0.42).toFixed(3)})`);
          grad.addColorStop(1, `rgba(${r.col},0)`);
          pCtx.fillStyle = grad;
          pCtx.beginPath();
          pCtx.moveTo(r.cx + Math.cos(a1) * (r.innerDist * 0.8), r.cy + Math.sin(a1) * (r.innerDist * 0.8));
          pCtx.lineTo(r.cx + Math.cos(a1) * outerDist, r.cy + Math.sin(a1) * outerDist);
          pCtx.lineTo(r.cx + Math.cos(a2) * outerDist, r.cy + Math.sin(a2) * outerDist);
          pCtx.lineTo(r.cx + Math.cos(a2) * (r.innerDist * 0.8), r.cy + Math.sin(a2) * (r.innerDist * 0.8));
          pCtx.closePath();
          pCtx.fill();
        }
        pCtx.restore();
      }

      // Volumetric Canvas Shockwave Pressure Fronts + RGB Chromatic Dispersion + Plasma Crest Arcs
      if (shockwaveWaves.length > 0) {
        pCtx.save();
        pCtx.globalCompositeOperation = 'lighter';
        pCtx.lineCap = 'round';
        for (let i = shockwaveWaves.length - 1; i >= 0; i--) {
          const w = shockwaveWaves[i];
          const age = now - w.bornAt;
          if (age < 0) continue;
          const t = age / w.duration;
          if (t >= 1) {
            shockwaveWaves.splice(i, 1);
            continue;
          }
          const ease = 1 - Math.pow(1 - t, 3.0);
          const scale = 0.98 + ease * w.maxExpand;
          const erx = w.rx * scale;
          const ery = w.ry * scale;
          const env = Math.pow(1 - t, 1.45) * Math.min(1, t * 8.5);
          const baseAlpha = Math.max(0, Math.min(0.86, env * (w.isEcho ? 0.46 : 0.78) * w.intensity));
          if (baseAlpha < 0.01) continue;

          // 1. Wide atmospheric pressure wake (soft luminous cushion)
          pCtx.beginPath();
          pCtx.ellipse(w.cx, w.cy, erx * 0.99, ery * 0.99, 0, 0, Math.PI * 2);
          pCtx.strokeStyle = `rgba(${w.col},${(baseAlpha * 0.24).toFixed(3)})`;
          pCtx.lineWidth = (w.isEcho ? 26 : 42) * (1 - t * 0.42);
          pCtx.stroke();

          // 2. Mid volumetric compression band
          pCtx.beginPath();
          pCtx.ellipse(w.cx, w.cy, erx, ery, 0, 0, Math.PI * 2);
          pCtx.strokeStyle = `rgba(${w.col},${(baseAlpha * 0.48).toFixed(3)})`;
          pCtx.lineWidth = (w.isEcho ? 10 : 16) * (1 - t * 0.5);
          pCtx.stroke();

          // 3. Leading chromatic refraction rim (dispersed fringe color slightly ahead of front)
          pCtx.beginPath();
          pCtx.ellipse(w.cx, w.cy, erx * 1.032, ery * 1.032, 0, 0, Math.PI * 2);
          pCtx.strokeStyle = `rgba(${w.fringe},${(baseAlpha * (w.isEcho ? 0.34 : 0.56)).toFixed(3)})`;
          pCtx.lineWidth = (w.isEcho ? 3.2 : 5.2) * (1 - t * 0.48);
          pCtx.stroke();

          // 4. Crisp incandescent pressure crest
          pCtx.beginPath();
          pCtx.ellipse(w.cx, w.cy, erx * 0.996, ery * 0.996, 0, 0, Math.PI * 2);
          pCtx.strokeStyle = w.isEcho
            ? `rgba(${w.col},${(baseAlpha * 0.74).toFixed(3)})`
            : `rgba(255,252,244,${(baseAlpha * 0.92).toFixed(3)})`;
          pCtx.lineWidth = (w.isEcho ? 1.8 : 2.8) * (1 - t * 0.45);
          pCtx.stroke();

          // 5. Organic high-energy plasma crest arcs shimmering along the shock front
          if (w.arcs && w.arcs.length) {
            for (let a = 0; a < w.arcs.length; a++) {
              const arc = w.arcs[a];
              const aStart = arc.start + arc.drift * ease;
              const aEnd = aStart + arc.span * (1 - t * 0.25);
              pCtx.beginPath();
              pCtx.ellipse(w.cx, w.cy, erx * 1.008, ery * 1.008, 0, aStart, aEnd);
              pCtx.strokeStyle = a % 2 === 0
                ? `rgba(255,252,246,${(baseAlpha * 0.78).toFixed(3)})`
                : `rgba(${w.fringe},${(baseAlpha * 0.62).toFixed(3)})`;
              pCtx.lineWidth = (w.isEcho ? 2.4 : 4.2) * arc.wMul * (1 - t * 0.55);
              pCtx.stroke();
            }
          }
        }
        pCtx.restore();
      }

      // 3-Tier Swirling Incandescent Embers, Hero Sparks & Stardust Motes
      if (sparkBursts.length > 0) {
        pCtx.save();
        pCtx.globalCompositeOperation = 'lighter';
        pCtx.lineCap = 'round';
        for (let i = sparkBursts.length - 1; i >= 0; i--) {
          const s = sparkBursts[i];
          const prevX = s.x;
          const prevY = s.y;
          // Gentle aerodynamic curl swirl so sparks curve organically instead of stiff straight rays
          const sw = s.swirl || 0;
          if (sw) {
            const nvx = s.vx - s.vy * sw * 0.35;
            const nvy = s.vy + s.vx * sw * 0.35;
            s.vx = nvx;
            s.vy = nvy;
          }
          s.x += s.vx + effWindVx * effWindStrength * 1.2;
          s.y += s.vy;
          s.vy += s.tier === 'mote' ? 0.018 : 0.048;
          s.vx *= s.tier === 'mote' ? 0.972 : 0.952;
          s.vy *= s.tier === 'mote' ? 0.975 : 0.962;
          s.phase = (s.phase || 0) + 0.32;
          s.life -= s.decay;
          if (s.life <= 0) {
            sparkBursts.splice(i, 1);
            continue;
          }
          if (isInsidePlayerRect(s.x, s.y, rect)) continue;
          const flicker = 0.74 + 0.26 * Math.sin(s.phase);
          const alpha = Math.max(0, Math.min(0.98, s.life * 0.96 * flicker));

          if (s.tier !== 'mote') {
            const tailMul = s.tier === 'hero' ? 2.9 : 2.1;
            const tailX = prevX - s.vx * tailMul;
            const tailY = prevY - s.vy * tailMul;
            const trailGrad = pCtx.createLinearGradient(tailX, tailY, s.x, s.y);
            trailGrad.addColorStop(0, `rgba(${s.col},0)`);
            trailGrad.addColorStop(0.62, `rgba(${s.col},${(alpha * 0.78).toFixed(3)})`);
            trailGrad.addColorStop(1, `rgba(255,252,244,${alpha.toFixed(3)})`);
            pCtx.strokeStyle = trailGrad;
            pCtx.lineWidth = Math.max(1, s.r * (0.48 + s.life * 0.56));
            pCtx.beginPath();
            pCtx.moveTo(tailX, tailY);
            pCtx.lineTo(s.x, s.y);
            pCtx.stroke();
          }

          // Soft incandescent bloom halo for hero sparks
          if (s.tier === 'hero') {
            pCtx.fillStyle = `rgba(${s.col},${(alpha * 0.28).toFixed(3)})`;
            pCtx.beginPath();
            pCtx.arc(s.x, s.y, s.r * 3.1, 0, Math.PI * 2);
            pCtx.fill();
          }

          // Bright spark core
          pCtx.fillStyle = s.tier === 'hero'
            ? `rgba(255,253,246,${alpha.toFixed(3)})`
            : `rgba(${s.col},${alpha.toFixed(3)})`;
          pCtx.beginPath();
          pCtx.arc(s.x, s.y, s.r * (0.45 + s.life * 0.52), 0, Math.PI * 2);
          pCtx.fill();
        }
        pCtx.restore();
      }

      // Hard safety clip: guarantee ZERO pixels ever overlap the video frame
      if (rect) {
        pCtx.clearRect(rect.left - 2, rect.top - 2, rect.width + 4, rect.height + 4);
      }

      if (particlesArr.length > 0 || sparkBursts.length > 0 || shockwaveWaves.length > 0 || shockwaveRays.length > 0 || windRibbons.length > 0 || windMotes.length > 0 || targetCount > 0 || effWindStrength > 0.06) {
        particleRaf = requestAnimationFrame(tickParticles);
      } else {
        stopParticlesLoop();
      }
    }

    window.addEventListener('resize', () => {
      cachedExcludeRect = null;
      if (particleRaf) resizeParticlesCanvas();
      positionProjectorBeam();
    }, { passive: true });
    mainVideo?.addEventListener('play', () => { beamFilmActive = true; syncProjectorBeamState(); });
    mainVideo?.addEventListener('playing', () => { beamFilmActive = true; syncProjectorBeamState(); });
    mainVideo?.addEventListener('pause', () => { syncProjectorBeamState(); particleMode = 'neutral'; });
    mainVideo?.addEventListener('ended', () => { beamFilmActive = false; syncProjectorBeamState(); stopParticlesLoop(); });
    mainVideo?.addEventListener('emptied', () => { beamFilmActive = false; syncProjectorBeamState(); });
    document.addEventListener('fullscreenchange', () => {
      cachedExcludeRect = null;
      if (particleRaf) resizeParticlesCanvas();
      positionProjectorBeam();
      syncProjectorBeamState();
      if (isPlayerOnlyFullscreen()) stopParticlesLoop();
    });

    function computeFxKey(media) {
      if (!media) return '';
      if (media.youtubeId || media.streamType === 'youtube') return '';
      const stableId = media.tmdbId || media.kpId || media.movie?.id || state.z01?.movie?.id || '';
      const s = media.season ? `:s${media.season}` : '';
      const e = media.episode ? `:e${media.episode}` : '';
      if (stableId) {
        return `media:${stableId}${s}${e}`;
      }
      const rawUrl = String(media.rawUrl || media.streamUrl || media.recommendedUrl || '').split('?')[0].trim();
      if (rawUrl.startsWith('/api/uploads/stream/')) {
        return `upload:${rawUrl}`;
      }
      const normTitle = String(media.title || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
      if (normTitle) {
        return `title:${normTitle}${s}${e}`;
      }
      return rawUrl ? `url:${rawUrl.slice(0, 260)}` : '';
    }

    function setFxProgressUi(visible, pct = 0, analyzedSec = 0, totalSec = 0, stage = 'scanning') {
      const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      if (!visible) {
        progressBox?.classList.add('hidden');
        livePill?.classList.add('hidden');
        return;
      }
      const stageText = stage === 'detecting' ? tr('AI распознаёт сцены...') : tr('AI-анализ фильма...');
      const timeSuffix = (totalSec > 10 && analyzedSec > 0)
        ? ` (${formatTvTime(Math.min(analyzedSec, totalSec))} / ${formatTvTime(totalSec)})`
        : '';
      progressBox?.classList.remove('hidden');
      if (progressLabel) progressLabel.textContent = `${stageText}${timeSuffix}`;
      if (progressPct) progressPct.textContent = `${clamped}%`;
      if (progressFill) progressFill.style.width = `${Math.max(3, clamped)}%`;

      livePill?.classList.remove('hidden');
      if (livePillText) livePillText.textContent = `4D AI-эффекты: ${clamped}%${timeSuffix}`;
      if (livePillFill) livePillFill.style.width = `${Math.max(3, clamped)}%`;
    }

    function clearTrack() {
      clearTimeout(pollTimer);
      pollTimer = null;
      firedCueKeys.clear();
      activeCueCount = 0;
      lastMountedVttRev = 0;
      particleMode = 'neutral';
      beamFilmActive = false;
      stopParticlesLoop();
      syncProjectorBeamState();
      setFxProgressUi(false);
      if (activeTrackEl) {
        try { activeTrackEl.remove(); } catch {}
        activeTrackEl = null;
      }
      if (activeBlobUrl) {
        try { URL.revokeObjectURL(activeBlobUrl); } catch {}
        activeBlobUrl = '';
      }
      if (markersBox) markersBox.innerHTML = '';
    }

    // --- 1. SMARTPHONE WEB VIBRATION API (ANDROID) + KINETIC SCREEN IMPACT FALLBACK (iPHONE / iOS) ---
    let thumpTimer = null;
    function triggerKineticScreenThump(intensity, mult) {
      if (!playerWrapEl || prefersReducedMotion()) return;
      const px = Math.max(1.2, Math.min(4.2, 2.2 * mult * (0.65 + intensity * 0.45)));
      playerWrapEl.style.setProperty('--fx-thump-px', `${px.toFixed(1)}px`);
      playerWrapEl.classList.remove('fx-thump');
      void playerWrapEl.offsetWidth;
      playerWrapEl.classList.add('fx-thump');
      clearTimeout(thumpTimer);
      thumpTimer = setTimeout(() => {
        playerWrapEl.classList.remove('fx-thump');
      }, 220);
    }

    function triggerSmartphoneHaptic(cue, fromUserTest = false) {
      if (!hapticEnabled) return false;
      const now = Date.now();
      if (!fromUserTest && now - lastHapticFxAt < 280) return false;

      const mult = hapticLevel === 'strong' ? 1.45 : (hapticLevel === 'light' ? 0.65 : 1.0);
      const intensity = Math.max(0.35, Math.min(1, Number(cue?.intensity) || 0.75));
      const kind = String(cue?.haptic || cue?.type || 'bass').toLowerCase();

      let basePattern = null;
      if (kind === 'explosion') basePattern = [55, 26, 110, 30, 62];
      else if (kind === 'gunshot') basePattern = [28, 18, 22];
      else if (kind === 'thunder' || kind === 'lightning') basePattern = [42, 28, 84, 36, 46];
      else if (kind === 'heartbeat') basePattern = [48, 95, 62];
      else if (kind === 'jumpscare') basePattern = [90, 22, 48];
      else if (kind === 'flash') basePattern = [22];
      else if (kind === 'bass') basePattern = [38];
      if (!basePattern) return false;

      lastHapticFxAt = now;

      if (hasNativeVibrate) {
        const scaled = basePattern.map((ms, idx) => {
          if (idx % 2 === 1) return ms;
          return Math.max(14, Math.min(260, Math.round(ms * mult * (0.65 + intensity * 0.45))));
        });
        try {
          const ok = navigator.vibrate(scaled);
          if (fromUserTest && ok === false) {
            showToast('Вибрация заблокирована системой (проверьте режим «Без звука» или энергосбережение)');
          }
          return ok !== false;
        } catch {
          return false;
        }
      }

      if (kind === 'explosion' || kind === 'gunshot' || kind === 'thunder' || kind === 'lightning' || fromUserTest) {
        triggerKineticScreenThump(intensity, mult);
      }
      return false;
    }

    // --- 2. SMART HOME LIGHTING: WLED JSON API + HOME ASSISTANT WEBHOOK (NO PHILIPS HUE) ---
    function normalizeWledStateUrl(raw) {
      let s = String(raw || '').trim();
      if (!s) return '';
      if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
      s = s.replace(/\/+$/, '');
      if (!/\/json\/state$/i.test(s)) s += '/json/state';
      return s;
    }

    function updateSmartHomeHint() {
      if (!smartHomeHint) return;
      const wledUrl = normalizeWledStateUrl(wledEndpoint);
      if (window.location.protocol === 'https:' && wledUrl.startsWith('http://')) {
        smartHomeHint.textContent = tr('Совет: для локального http:// WLED разрешите «Небезопасный контент» в настройках сайта Chrome или используйте HTTPS / Home Assistant');
      } else {
        smartHomeHint.textContent = tr('Настройки сохраняются локально в браузере');
      }
    }

    function sendToWled(payload) {
      const url = normalizeWledStateUrl(wledEndpoint);
      if (!url) return false;
      try {
        fetch(url, {
          method: 'POST',
          mode: 'no-cors',
          keepalive: true,
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify(payload)
        }).catch(() => {});
        return true;
      } catch {
        return false;
      }
    }

    function sendToHomeAssistant(eventPayload) {
      const url = String(haWebhookUrl || '').trim();
      if (!url || !/^https?:\/\//i.test(url)) return false;
      const bodyStr = JSON.stringify(eventPayload);
      const token = String(haBearerToken || '').trim();
      try {
        if (token) {
          fetch(url, {
            method: 'POST',
            mode: 'cors',
            keepalive: true,
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${token}`
            },
            body: bodyStr
          }).catch(() => {});
        } else {
          fetch(url, {
            method: 'POST',
            mode: 'cors',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: bodyStr
          }).catch(() => {
            fetch(url, {
              method: 'POST',
              mode: 'no-cors',
              keepalive: true,
              headers: { 'Content-Type': 'text/plain' },
              body: bodyStr
            }).catch(() => {});
          });
        }
        return true;
      } catch {
        return false;
      }
    }

    function dispatchSmartHomeCue(cue) {
      if (!smartHomeEnabled) return;
      const type = String(cue?.type || 'bass').toLowerCase();
      const intensity = Math.max(0.15, Math.min(1, Number(cue?.intensity) || 0.75));
      const rgb = Array.isArray(cue?.rgb) && cue.rgb.length === 3
        ? cue.rgb.map(v => Math.max(0, Math.min(255, Math.round(Number(v) || 0))))
        : lastSceneRgb;
      const bri = Math.max(35, Math.min(255, Math.round(115 + intensity * 140)));

      if (wledEndpoint) {
        if (type === 'explosion' || type === 'flash' || type === 'gunshot' || type === 'bass' || type === 'lightning' || type === 'jumpscare') {
          sendToWled({
            on: true,
            bri: type === 'lightning' ? 255 : bri,
            transition: (type === 'flash' || type === 'gunshot' || type === 'lightning' || type === 'jumpscare') ? 0 : 1,
            seg: [{ col: [rgb] }]
          });
          clearTimeout(lastWledFxReturnTimer);
          lastWledFxReturnTimer = setTimeout(() => {
            if (!smartHomeEnabled || !wledEndpoint) return;
            sendToWled({
              on: true,
              bri: 135,
              transition: 6,
              seg: [{ col: [lastSceneRgb] }]
            });
          }, type === 'explosion' || type === 'lightning' ? 420 : 260);
        } else if (type === 'scene' || type === 'atmosphere' || type === 'heartbeat') {
          sendToWled({
            on: true,
            bri: type === 'heartbeat' ? 95 : 140,
            transition: 5,
            seg: [{ col: [rgb] }]
          });
        }
      }

      if (haWebhookUrl) {
        const now = Date.now();
        const minGap = (type === 'scene' || type === 'atmosphere') ? 1200 : 280;
        if (now - lastHaFxAt >= minGap) {
          lastHaFxAt = now;
          sendToHomeAssistant({
            source: 'oulo',
            event: type,
            mode: cue?.mode || undefined,
            pan: typeof cue?.pan === 'number' ? cue.pan : undefined,
            intensity: Math.round(intensity * 100) / 100,
            rgb,
            brightness: bri,
            transition: (type === 'scene' || type === 'atmosphere') ? 0.6 : 0.12,
            title: state.room?.media?.title || state.room?.name || '',
            timecode: Number.isFinite(mainVideo.currentTime) ? Math.round(mainVideo.currentTime * 100) / 100 : 0
          });
        }
      }
    }

    function syncSceneColor(rgb) {
      if (!Array.isArray(rgb) || rgb.length !== 3) return;
      lastSceneRgb = [rgb[0], rgb[1], rgb[2]];
      if (!smartHomeEnabled || !wledAmbientSync || !wledEndpoint) return;
      if (state.currentView !== 'room' || mainVideo.paused || mainVideo.ended) return;
      const now = Date.now();
      if (now - lastWledSceneAt < 480) return;
      const diff = Math.abs(rgb[0] - lastWledSentRgb[0]) + Math.abs(rgb[1] - lastWledSentRgb[1]) + Math.abs(rgb[2] - lastWledSentRgb[2]);
      if (diff < 18) return;
      lastWledSceneAt = now;
      lastWledSentRgb = [rgb[0], rgb[1], rgb[2]];
      sendToWled({
        on: true,
        bri: 145,
        transition: 5,
        seg: [{ col: [lastSceneRgb] }]
      });
    }

    // --- 3. UNIFIED 8-FX ROUTER ---
    function dispatchCinemaFxCue(cue, fromVtt = true) {
      if (!cue || typeof cue !== 'object') return;
      const type = String(cue.type || 'bass').toLowerCase();
      const intensity = Math.max(0.15, Math.min(1, Number(cue.intensity) || 0.75));
      if (!Array.isArray(cue.rgb) || cue.rgb.length !== 3) {
        cue = { ...cue, rgb: lastSceneRgb };
      }

      // 1) Ambilight visual pulse
      if (fromVtt && (type === 'explosion' || type === 'flash' || type === 'gunshot' || type === 'bass' || type === 'lightning')) {
        if (typeof window.__ouloTriggerAmbientFxPulse === 'function') {
          window.__ouloTriggerAmbientFxPulse(intensity);
        }
      }

      // 2) All 8 PRO Cinema Visual FX
      if (cinemaFxEnabled && isUserPremium()) {
        if (type === 'explosion') {
          if (cue.shockwave !== false && intensity >= 0.62) triggerShockwave(cue.rgb, intensity);
          if (cue.bloom || intensity >= 0.76) triggerFlashBloom(cue.rgb, intensity);
          if (typeof cue.pan === 'number' && Math.abs(cue.pan) >= 0.18) triggerStereoSweep(cue.pan, cue.rgb, intensity);
        } else if (type === 'stereo_sweep') {
          const pan = typeof cue.pan === 'number' ? cue.pan : (cue.dir === 'left' ? -0.75 : 0.75);
          triggerStereoSweep(pan, cue.rgb, intensity);
        } else if (type === 'gunshot') {
          if (typeof cue.pan === 'number' && Math.abs(cue.pan) >= 0.16) triggerStereoSweep(cue.pan, cue.rgb, intensity);
          pulseProjectorBeam();
        } else if (type === 'lightning') {
          triggerLightning(intensity);
        } else if (type === 'atmosphere') {
          setAtmosphereMode(cue.mode || 'neutral', intensity);
        } else if (type === 'heartbeat') {
          triggerHeartbeat(intensity);
        } else if (type === 'jumpscare') {
          triggerJumpscare(intensity);
        } else if (type === 'flash') {
          triggerFlashBloom(cue.rgb, intensity);
        } else if (type === 'scene') {
          syncProjectorBeamState();
        }
        if (imaxOpticsEnabled && imaxEngine) {
          imaxEngine.onCue(cue);
        }
      }

      // 3) Smartphone Web Vibration API / iOS kinetic fallback
      if (type !== 'jumpscare' || jumpscareEnabled) {
        triggerSmartphoneHaptic(cue);
      }

      // 4) Smart Home (WLED / Home Assistant)
      dispatchSmartHomeCue(cue);
    }

    // --- 4. HTML5 <track kind="metadata"> + WebVTT cuechange SYNC ---
    function renderFxTimelineMarkers(textTrack) {
      if (!markersBox || !textTrack || !textTrack.cues) return;
      const dur = Number(mainVideo.duration) || 0;
      if (!Number.isFinite(dur) || dur <= 1) return;
      markersBox.innerHTML = '';
      const cues = textTrack.cues;
      const SLOTS = 240;
      const rank = {
        jumpscare: 6,
        lightning: 5,
        explosion: 4,
        heartbeat: 4,
        flash: 3,
        gunshot: 3,
        stereo_sweep: 2,
        atmosphere: 1
      };
      const slots = new Array(SLOTS);
      for (let i = 0; i < cues.length; i++) {
        let data = null;
        try { data = JSON.parse(cues[i].text); } catch { continue; }
        const t = String(data?.type || '');
        if (t === 'atmosphere' && (!data.mode || data.mode === 'neutral')) continue;
        const r = rank[t] || 0;
        if (!r) continue;
        const pct = Math.max(0, Math.min(100, (cues[i].startTime / dur) * 100));
        const slotIdx = Math.min(SLOTS - 1, Math.floor((pct / 100) * SLOTS));
        const cur = slots[slotIdx];
        if (!cur || r > cur.r || (r === cur.r && (Number(data.intensity) || 0) > cur.intensity)) {
          const cls = t === 'atmosphere' ? `atmo-${String(data.mode || 'rain')}` : t;
          slots[slotIdx] = { type: cls, pct, r, intensity: Number(data.intensity) || 0.7 };
        }
      }
      const frag = document.createDocumentFragment();
      for (let s = 0; s < SLOTS; s++) {
        const item = slots[s];
        if (!item) continue;
        const dot = document.createElement('span');
        dot.className = `tv-fx-dot fx-${item.type}`;
        dot.style.left = `${item.pct.toFixed(2)}%`;
        frag.appendChild(dot);
      }
      markersBox.appendChild(frag);
    }

    function mountFxMetadataTrack(vttSrc, cueCountHint = 0) {
      if (!mainVideo || !vttSrc) return;
      if (activeTrackEl) {
        try { activeTrackEl.remove(); } catch {}
        activeTrackEl = null;
      }
      firedCueKeys.clear();

      const trackEl = document.createElement('track');
      trackEl.id = 'ouloFxTrack';
      trackEl.kind = 'metadata';
      trackEl.label = 'oulo 4D FX';
      trackEl.srclang = 'en';
      trackEl.src = vttSrc;
      trackEl.default = false;
      mainVideo.appendChild(trackEl);
      activeTrackEl = trackEl;

      const bindTrack = () => {
        const tt = trackEl.track;
        if (!tt) return;
        tt.mode = 'hidden';
        const total = tt.cues ? tt.cues.length : cueCountHint;
        activeCueCount = total || cueCountHint;
        if (activeCueCount > 0) {
          setStatusText(`4D AI-трек активен: ${activeCueCount} эффектов`);
          renderFxTimelineMarkers(tt);
        }
        tt.oncuechange = () => {
          if (mainVideo.paused || mainVideo.ended) return;
          const active = tt.activeCues;
          if (!active || !active.length) return;
          for (let i = 0; i < active.length; i++) {
            const c = active[i];
            const key = `${c.startTime.toFixed(2)}:${c.text}`;
            if (firedCueKeys.has(key)) continue;
            firedCueKeys.add(key);
            if (firedCueKeys.size > 250) firedCueKeys.clear();
            try {
              const payload = JSON.parse(c.text);
              dispatchCinemaFxCue(payload, true);
            } catch {}
          }
        };
      };

      trackEl.addEventListener('load', bindTrack, { once: true });
      bindTrack();
    }

    mainVideo.addEventListener('seeked', () => {
      firedCueKeys.clear();
      particleMode = 'neutral';
    });
    mainVideo.addEventListener('loadedmetadata', () => {
      if (activeTrackEl && activeTrackEl.track) {
        renderFxTimelineMarkers(activeTrackEl.track);
      }
    });

    // --- 5. SERVER AI AUTO-ANALYZER & PROGRESSIVE LIVE POLLING ---
    function pickLowestQualityUrlForFx(media) {
      const qMap = (media && media.qualities && Object.keys(media.qualities).length > 0)
        ? media.qualities
        : (state.z01?.qualities && Object.keys(state.z01.qualities).length > 0 ? state.z01.qualities : null);
      if (qMap) {
        const candidates = [];
        for (const [label, val] of Object.entries(qMap)) {
          const raw = typeof val === 'string'
            ? val.trim()
            : (val && typeof val === 'object' ? String(val.proxy || val.proxyUrl || val.raw || val.url || val.rawUrl || '').trim() : '');
          if (!raw || !(/^https?:\/\//i.test(raw) || raw.startsWith('/'))) continue;
          const m = String(label).match(/(\d{3,4})/);
          const score = m ? parseInt(m[1], 10) : 9999;
          candidates.push({ score, label, url: raw });
        }
        if (candidates.length > 0) {
          candidates.sort((a, b) => a.score - b.score);
          return candidates[0].url;
        }
      }
      return media ? pickStreamUrl(media) : '';
    }

    async function checkServerFxStatus(key, autoPoll = false) {
      if (!key) return;
      try {
        const res = await fetch(`/api/fx/status?key=${encodeURIComponent(key)}`, { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        if (activeFxKey !== key) return;
        if (data.status === 'ready' && data.vttUrl) {
          clearTimeout(pollTimer);
          pollTimer = null;
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          mountFxMetadataTrack(data.vttUrl, data.cueCount || 0);
        } else if (data.status === 'analyzing') {
          const pct = Number(data.progress) || 2;
          const totalSec = Number(data.totalSec) || (Number.isFinite(mainVideo.duration) ? mainVideo.duration : 0);
          setFxProgressUi(true, pct, Number(data.analyzedSec) || 0, totalSec, data.stage || 'scanning');
          setStatusText(`AI-анализ: ${pct}%${data.cueCount ? ` · уже ${data.cueCount} эффектов` : ''}`);
          if (analyzeBtn) { analyzeBtn.disabled = true; analyzeBtn.textContent = `${pct}%`; }
          if (data.vttUrl && Number(data.vttRev) > lastMountedVttRev) {
            lastMountedVttRev = Number(data.vttRev);
            mountFxMetadataTrack(data.vttUrl, data.cueCount || 0);
          }
          pollTimer = setTimeout(() => checkServerFxStatus(key, true), 1400);
        } else if (data.status === 'error') {
          clearTimeout(pollTimer);
          pollTimer = null;
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          setStatusText('Живой анализ · авто-разметка недоступна для этого потока');
          if (autoPoll) {
            showToast('Не удалось проанализировать этот поток — попробуйте другой источник');
          }
        } else {
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          setStatusText('Живой анализ · нажмите «AI-анализ» для 4D-эффектов (PRO)');
        }
      } catch {}
    }

    async function triggerServerFxAnalyze() {
      if (!isUserPremium()) {
        openPremiumModal(tr('Автоматические 4D-эффекты для фильма доступны в подписке oulo PRO.'));
        return;
      }
      const media = activeMediaRef || state.room?.media;
      const key = computeFxKey(media);
      const streamUrl = pickLowestQualityUrlForFx(media);
      if (!key || !streamUrl || media?.youtubeId || media?.streamType === 'youtube' || media?.type === 'local') {
        showToast('AI-анализ доступен для онлайн-фильмов и загруженных в комнату видео');
        return;
      }
      activeFxKey = key;
      lastMountedVttRev = 0;
      const knownDur = Number.isFinite(mainVideo.duration) && mainVideo.duration > 5 ? mainVideo.duration : 0;
      if (analyzeBtn) { analyzeBtn.disabled = true; analyzeBtn.textContent = '1%'; }
      setFxProgressUi(true, 2, 0, knownDur, 'scanning');
      setStatusText('Запускаем AI-анализ (YAMNet + CLIP Vision)...');
      try {
        const res = await fetch('/api/fx/analyze', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key,
            streamUrl,
            fallbackStreamUrl: media ? (pickStreamUrl(media) || '') : '',
            referer: media.referer || media.headers?.Referer || media.headers?.referer || '',
            origin: media.headers?.Origin || media.headers?.origin || '',
            title: media.title || '',
            duration: knownDur
          })
        });
        const data = await res.json();
        if (res.status === 403 && data.code === 'PREMIUM_REQUIRED') {
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          openPremiumModal(data.error);
          return;
        }
        if (!res.ok) {
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          setStatusText('Живой анализ · нажмите «AI-анализ» для 4D-эффектов (PRO)');
          showToast(data.error || 'Не удалось запустить AI-анализ');
          return;
        }
        if (data.status === 'ready' && data.vttUrl) {
          setFxProgressUi(false);
          if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
          mountFxMetadataTrack(data.vttUrl, data.cueCount || 0);
        } else {
          pollTimer = setTimeout(() => checkServerFxStatus(key, true), 1200);
        }
      } catch {
        setFxProgressUi(false);
        if (analyzeBtn) { analyzeBtn.disabled = false; analyzeBtn.textContent = tr('AI-анализ'); }
        showToast('Ошибка связи с сервером анализа');
      }
    }

    function clientJsonToWebVtt(arr) {
      const fmt = (sec) => {
        const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
        const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
        const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
        const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
        const f = String(ms % 1000).padStart(3, '0');
        return `${h}:${m}:${s}.${f}`;
      };
      const out = ['WEBVTT', ''];
      for (const it of arr) {
        if (!it || typeof it !== 'object') continue;
        const st = Number(it.start ?? it.time ?? it.t ?? 0);
        if (!Number.isFinite(st) || st < 0) continue;
        const en = Number.isFinite(Number(it.end)) ? Math.max(st + 0.18, Number(it.end)) : st + 0.5;
        out.push(`${fmt(st)} --> ${fmt(en)}`);
        const payload = {
          type: it.type || it.event || 'bass',
          intensity: Number(it.intensity ?? 0.8) || 0.8,
          rgb: Array.isArray(it.rgb) && it.rgb.length === 3 ? it.rgb : [255, 128, 40]
        };
        for (const k of ['haptic', 'pan', 'dir', 'mode', 'shockwave', 'bloom']) {
          if (it[k] !== undefined && it[k] !== null && it[k] !== false) payload[k] = it[k];
        }
        out.push(JSON.stringify(payload));
        out.push('');
      }
      return out.join('\n');
    }

    // --- 6. UI WIRING ---
    function syncUi() {
      const pro = isUserPremium();
      if (cinemaFxToggle) cinemaFxToggle.checked = pro && cinemaFxEnabled;
      if (particlesToggle) particlesToggle.checked = pro && particlesEnabled;
      if (projectorBeamToggle) projectorBeamToggle.checked = pro && projectorBeamEnabled;
      if (jumpscareToggle) jumpscareToggle.checked = pro && jumpscareEnabled;
      if (imaxOpticsToggle) imaxOpticsToggle.checked = pro && imaxOpticsEnabled && !state.tvMode;
      if (visualWindToggle) visualWindToggle.checked = pro && visualWindEnabled && !state.tvMode;
      syncImaxEngineState();

      if (hapticToggle) hapticToggle.checked = hapticEnabled;
      if (hapticSub) {
        if (isIOSDevice) {
          hapticSub.textContent = tr('На iPhone Apple блокирует вибрацию в браузере — работает кино-импульс экрана');
        } else if (!hasNativeVibrate) {
          hapticSub.textContent = tr('На ПК работает визуальный кино-импульс при взрывах');
        } else {
          hapticSub.textContent = tr('Тактильная отдача при выстрелах и взрывах (Web Vibration)');
        }
      }
      if (hapticStrengthGroup) {
        hapticStrengthGroup.classList.toggle('disabled-row', !hapticEnabled);
        hapticStrengthGroup.querySelectorAll('[data-haptic-level]').forEach(btn => {
          const act = btn.dataset.hapticLevel === hapticLevel;
          btn.classList.toggle('active', act);
          btn.setAttribute('aria-checked', act ? 'true' : 'false');
        });
      }
      if (smartHomeToggle) smartHomeToggle.checked = smartHomeEnabled;
      if (smartHomeBox) smartHomeBox.classList.toggle('hidden', !smartHomeEnabled);
      if (wledInput && wledInput.value !== wledEndpoint) wledInput.value = wledEndpoint;
      if (wledAmbientCheck) wledAmbientCheck.checked = wledAmbientSync;
      if (haWebhookInput && haWebhookInput.value !== haWebhookUrl) haWebhookInput.value = haWebhookUrl;
      if (haTokenInput && haTokenInput.value !== haBearerToken) haTokenInput.value = haBearerToken;
      updateSmartHomeHint();
      syncProjectorBeamState();
    }

    function guardProToggle(inputEl, onAllowed) {
      if (!isUserPremium()) {
        if (inputEl) inputEl.checked = false;
        openPremiumModal(tr('Все 4D-эффекты кинозала доступны в подписке oulo PRO.'));
        return;
      }
      onAllowed();
    }

    cinemaFxToggle?.addEventListener('change', () => guardProToggle(cinemaFxToggle, () => {
      cinemaFxEnabled = !!cinemaFxToggle.checked;
      try { localStorage.setItem('oulo_fx_cinema', cinemaFxEnabled ? '1' : '0'); } catch {}
      if (!cinemaFxEnabled) stopParticlesLoop();
      syncProjectorBeamState();
      syncImaxEngineState();
    }));

    particlesToggle?.addEventListener('change', () => guardProToggle(particlesToggle, () => {
      particlesEnabled = !!particlesToggle.checked;
      try { localStorage.setItem('oulo_fx_particles', particlesEnabled ? '1' : '0'); } catch {}
      if (!particlesEnabled) stopParticlesLoop();
    }));

    projectorBeamToggle?.addEventListener('change', () => guardProToggle(projectorBeamToggle, () => {
      projectorBeamEnabled = !!projectorBeamToggle.checked;
      try { localStorage.setItem('oulo_fx_beam', projectorBeamEnabled ? '1' : '0'); } catch {}
      syncProjectorBeamState();
    }));

    jumpscareToggle?.addEventListener('change', () => guardProToggle(jumpscareToggle, () => {
      jumpscareEnabled = !!jumpscareToggle.checked;
      try { localStorage.setItem('oulo_fx_jumpscare', jumpscareEnabled ? '1' : '0'); } catch {}
    }));

    function loadImaxEngine() {
      if (imaxEngine) return Promise.resolve(imaxEngine);
      if (imaxLoadingPromise) return imaxLoadingPromise;
      try {
        const dynamicImport = new Function('u', 'return import(u)');
        imaxLoadingPromise = dynamicImport('/fx-imax.js?v=20261217_oulo_242')
          .then((mod) => {
            imaxEngine = mod.default || window.__ouloImaxEngine || null;
            if (imaxEngine && typeof imaxEngine.attach === 'function') {
              imaxEngine.attach({
                video: mainVideo,
                wrapper: playerWrapEl,
                canvas: anamorphicCanvas,
                onVisualWind
              });
            }
            return imaxEngine;
          })
          .catch((err) => {
            console.warn('[IMAX Optics] Module load failed:', err);
            imaxLoadingPromise = null;
            return null;
          });
        return imaxLoadingPromise;
      } catch {
        return Promise.resolve(null);
      }
    }

    function syncImaxEngineState() {
      const baseOk = isUserPremium() && cinemaFxEnabled && !state.tvMode && !prefersReducedMotion();
      const opticsOn = baseOk && imaxOpticsEnabled;
      const windOn = baseOk && visualWindEnabled;
      if (!opticsOn && !windOn) {
        if (imaxEngine) imaxEngine.setEnabled(false, false);
        else document.body.classList.remove('fx-imax-on');
        windState.strength = 0;
        return;
      }
      loadImaxEngine().then((eng) => {
        if (!eng) return;
        const okNow = isUserPremium() && cinemaFxEnabled && !state.tvMode && !prefersReducedMotion();
        eng.setEnabled(okNow && imaxOpticsEnabled, okNow && visualWindEnabled);
      });
    }

    imaxOpticsToggle?.addEventListener('change', () => guardProToggle(imaxOpticsToggle, () => {
      imaxOpticsEnabled = !!imaxOpticsToggle.checked;
      try { localStorage.setItem('oulo_fx_imax_optics', imaxOpticsEnabled ? '1' : '0'); } catch {}
      syncImaxEngineState();
    }));

    visualWindToggle?.addEventListener('change', () => guardProToggle(visualWindToggle, () => {
      visualWindEnabled = !!visualWindToggle.checked;
      try { localStorage.setItem('oulo_fx_wind', visualWindEnabled ? '1' : '0'); } catch {}
      if (!visualWindEnabled) windState.strength = 0;
      syncImaxEngineState();
    }));

    analyzeBtn?.addEventListener('click', triggerServerFxAnalyze);

    uploadBtn?.addEventListener('click', () => {
      fileInput?.click();
    });

    fileInput?.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      try {
        let text = await file.text();
        let isJson = /\.json$/i.test(file.name) || text.trim().startsWith('[');
        let parsedArr = null;
        if (isJson) {
          parsedArr = JSON.parse(text);
          if (!Array.isArray(parsedArr)) throw new Error('JSON должен быть массивом событий');
          text = clientJsonToWebVtt(parsedArr);
        } else if (!/^WEBVTT\b/i.test(text.trim())) {
          text = 'WEBVTT\n\n' + text.trim();
        }
        if (activeBlobUrl) { try { URL.revokeObjectURL(activeBlobUrl); } catch {} }
        const blob = new Blob([text], { type: 'text/vtt;charset=utf-8' });
        activeBlobUrl = URL.createObjectURL(blob);
        const matches = text.match(/\d{2}:\d{2}:\d{2}\.\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}\.\d{3}/g);
        const count = matches ? matches.length : 0;
        mountFxMetadataTrack(activeBlobUrl, count);
        showToast(`Загружен FX-трек: ${count} эффектов`);

        const key = activeFxKey || computeFxKey(state.room?.media);
        if (key && count > 0) {
          fetch('/api/fx/upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(parsedArr ? { key, json: parsedArr } : { key, vtt: text })
          }).catch(() => {});
        }
      } catch (err) {
        showToast(err.message || 'Неверный формат .vtt или .json');
      }
    });

    function runFxTestCue(label = 'Тест 4D PRO: ударная волна + искры + молния + стерео') {
      const testCue = {
        type: 'explosion',
        intensity: 0.96,
        rgb: [255, 108, 28],
        haptic: 'explosion',
        shockwave: true,
        bloom: true
      };
      if (typeof window.__ouloTriggerAmbientFxPulse === 'function') {
        window.__ouloTriggerAmbientFxPulse(testCue.intensity);
      }
      // Show a crisp 1-click preview of the new 4D pack!
      triggerShockwave(testCue.rgb, 0.96, true);
      triggerFlashBloom(testCue.rgb, 0.9, true);
      triggerStereoSweep(-0.85, [96, 200, 255], 0.9, true);
      triggerWindGust(1, 0.9, [202, 232, 255], true, 2400);
      if (imaxEngine) imaxEngine.runDemo();
      setTimeout(() => triggerStereoSweep(0.85, [255, 138, 60], 0.9, true), 420);
      setTimeout(() => triggerLightning(0.95, true), 780);
      triggerSmartphoneHaptic(testCue, true);
      dispatchSmartHomeCue(testCue);
    }

    testBtn?.addEventListener('click', () => runFxTestCue());
    smartHomeTestBtn?.addEventListener('click', () => {
      if (!wledEndpoint && !haWebhookUrl) {
        showToast('Укажите IP WLED или Home Assistant Webhook URL');
        return;
      }
      const prev = smartHomeEnabled;
      smartHomeEnabled = true;
      dispatchSmartHomeCue({ type: 'explosion', intensity: 0.95, rgb: [255, 96, 24] });
      smartHomeEnabled = prev;
      showToast('Тестовая вспышка отправлена на умный свет');
    });

    hapticToggle?.addEventListener('change', () => {
      hapticEnabled = !!hapticToggle.checked;
      try { localStorage.setItem('oulo_fx_haptic', hapticEnabled ? '1' : '0'); } catch {}
      syncUi();
      if (hapticEnabled) triggerSmartphoneHaptic({ type: 'gunshot', intensity: 0.8 });
    });

    hapticStrengthGroup?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-haptic-level]');
      if (!btn) return;
      hapticLevel = btn.dataset.hapticLevel || 'medium';
      try { localStorage.setItem('oulo_fx_haptic_level', hapticLevel); } catch {}
      syncUi();
      if (hapticEnabled) triggerSmartphoneHaptic({ type: 'explosion', intensity: 0.85 });
    });

    smartHomeToggle?.addEventListener('change', () => {
      smartHomeEnabled = !!smartHomeToggle.checked;
      try { localStorage.setItem('oulo_smarthome_enabled', smartHomeEnabled ? '1' : '0'); } catch {}
      syncUi();
    });

    wledInput?.addEventListener('input', () => {
      wledEndpoint = wledInput.value.trim();
      try { localStorage.setItem('oulo_wled_url', wledEndpoint); } catch {}
      updateSmartHomeHint();
    });
    wledAmbientCheck?.addEventListener('change', () => {
      wledAmbientSync = !!wledAmbientCheck.checked;
      try { localStorage.setItem('oulo_wled_ambient', wledAmbientSync ? '1' : '0'); } catch {}
    });
    haWebhookInput?.addEventListener('input', () => {
      haWebhookUrl = haWebhookInput.value.trim();
      try { localStorage.setItem('oulo_ha_webhook', haWebhookUrl); } catch {}
    });
    haTokenInput?.addEventListener('input', () => {
      haBearerToken = haTokenInput.value.trim();
      try { localStorage.setItem('oulo_ha_token', haBearerToken); } catch {}
    });

    window.__ouloFxEngine = {
      clearTrack,
      hasActiveVttTrack: () => !!(activeTrackEl && activeCueCount > 0),
      needsLiveSubBass: () => !(activeTrackEl && activeCueCount > 0) && (hapticEnabled || smartHomeEnabled || (cinemaFxEnabled && isUserPremium())),
      dispatchLiveCue: (cue) => dispatchCinemaFxCue(cue, false),
      onLiveStereoPan: (pan, energy) => {
        if (cinemaFxEnabled && isUserPremium()) triggerStereoSweep(pan, lastSceneRgb, energy);
      },
      onPremiumChanged: () => syncUi(),
      syncSceneColor,
      onMediaChanged: (media) => {
        clearTrack();
        imaxEngine?.resetForNewMedia?.();
        checkServerAiModels();
        activeMediaRef = media || null;
        activeFxKey = computeFxKey(media);
        if (!activeFxKey) {
          setStatusText('Доступно для фильмов и сериалов (MP4 / HLS)');
          return;
        }
        setStatusText('Живой анализ · проверяем кэш 4D AI-трека...');
        checkServerFxStatus(activeFxKey, false);
      }
    };

    syncUi();
    updatePremiumUi();
  })();

  // ================= CUSTOM MORPHING CINEMA CURSOR (0MS DIRECT GPU COMPOSITOR, ZERO REFLOWS) =================
  (function initCustomCinemaCursor() {
    if (state.tvMode) return;
    const cursorEl = $('ouloCursor');
    const moverEl = $('ouloCursorMover');
    const ringEl = $('ouloCursorRing');
    const dotMoverEl = $('ouloCursorDotMover');
    if (!cursorEl || !moverEl || !ringEl || !dotMoverEl) return;

    const finePointerMq = window.matchMedia ? window.matchMedia('(hover: hover) and (pointer: fine)') : null;
    const coarsePointerMq = window.matchMedia ? window.matchMedia('(pointer: coarse)') : null;
    const isTouchPrimary = (coarsePointerMq && coarsePointerMq.matches) ||
      (finePointerMq && !finePointerMq.matches) ||
      (('ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0) && window.innerWidth <= 1024 && !(finePointerMq && finePointerMq.matches));

    if (isTouchPrimary) {
      document.body.classList.add('touch-device');
      document.body.classList.remove('custom-cursor-active');
      cursorEl.classList.remove('is-visible');
      cursorEl.style.display = 'none';
      return;
    }

    let active = false;
    let visible = false;
    let currentMode = 'default';
    let lastHoverTarget = null;
    let lastTouchAt = 0;

    function disableCursorForTouch() {
      lastTouchAt = Date.now();
      active = false;
      visible = false;
      document.body.classList.add('touch-device');
      document.body.classList.remove('custom-cursor-active');
      cursorEl.classList.remove('is-visible');
      cursorEl.style.display = 'none';
    }

    window.addEventListener('touchstart', disableCursorForTouch, { passive: true, capture: true });
    if (coarsePointerMq && typeof coarsePointerMq.addEventListener === 'function') {
      coarsePointerMq.addEventListener('change', (ev) => {
        if (ev.matches) disableCursorForTouch();
      });
    }

    // Activate custom cursor class once at boot on fine-pointer desktop so first mouse move never triggers a full-DOM style recalc
    if (!state.tvMode && !document.body.classList.contains('custom-cursor-disabled')) {
      active = true;
      document.body.classList.add('custom-cursor-active');
    }

    function resolveCursorMode(el) {
      if (!el || el.nodeType !== 1) return 'default';
      // O(1) fast-paths for home catalog sweeping (zero expensive closest() DOM walks between poster cards!)
      const cl = el.classList;
      if (cl.contains('poster-card') || cl.contains('room-card')) {
        return cl.contains('upcoming-locked') ? 'disabled' : 'card';
      }
      if (cl.contains('poster-grid') || cl.contains('explore-body') || el.id === 'catalogGrid') return 'default';
      if (el.closest(':disabled, .upcoming-locked, [aria-disabled="true"]')) return 'disabled';
      if (el.closest('#tvTimelineBar, .tv-timeline-bar, #tvVolumeSlider, .tv-vol-slider-wrap, .oulo-hscroll-bar, .oulo-hscroll-track, .oulo-hscroll-thumb')) return 'timeline';
      if (el.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"]')) return 'text';
      if (el.closest('.hero-peek, .poster-card, .room-card, .modal-sim-card')) return 'card';
      if (el.closest('button, a, .brand, label.switch-ui, .switch-slider, select, [role="button"], .z01-seg, .z01-opt, .ep-btn, .side-tab, .m-rtab, .cat-pill, .nav-item, .user-chip, .cinema-preset-pill, .dm-friend-meta, .user-row, .cw-card')) return 'pointer';
      if (el.closest('#playerWrapper') && !el.closest('.tv-player-osd, .player-overlay, .next-ep-prompt, .unmute-sync-btn') && state.loadedStreamKey) {
        return 'default';
      }
      return 'default';
    }

    function applyCursorMode(mode) {
      if (mode === currentMode) return;
      currentMode = mode;
      cursorEl.dataset.mode = mode;
    }

    const SNAP_SELECTOR = [
      'button:not(:disabled)',
      'a[href]',
      '.brand',
      'label.switch-ui',
      '.color-custom-wrap',
      '.profile-security-summary',
      '[role="button"]:not([aria-disabled="true"])',
      '.z01-seg',
      '.z01-opt',
      '.ep-btn',
      '.side-tab',
      '.m-rtab',
      '.cat-pill',
      '.nav-item',
      '.user-chip',
      '.pro-nav-pill',
      '.cinema-preset-pill',
      '.proxy-opt-btn',
      '.lang-card',
      '.accent-theme-btn',
      '.room-settings-tab-btn',
      '.pfolder-tab',
      '.saved-tab-btn',
      '.mood-pick-btn',
      '.genre-pick-chip',
      '.banner-preset-btn',
      '.frame-pick-btn',
      '.tv-ctrl-btn',
      '.hero-arrow-btn',
      '.modal-close',
      '.cw-card',
      '.modal-sim-card',
      '.dm-friend-meta',
      '.user-row',
      '.poster-card:not(.upcoming-locked)',
      '.room-card'
    ].join(',');

    let snapEl = null;
    let snapRect = null;
    let snapRadius = '12px';
    let isSnapped = false;

    function clearMagneticSnap() {
      if (!snapEl && !isSnapped) return;
      snapEl = null;
      snapRect = null;
      isSnapped = false;
      cursorEl.dataset.snapped = '0';
      ringEl.style.width = '';
      ringEl.style.height = '';
      ringEl.style.borderRadius = '';
    }

    function computeSnapTarget(el) {
      if (!el || el.nodeType !== 1) return null;
      if (el.classList.contains('poster-grid') || el.classList.contains('explore-body') || el.id === 'catalogGrid') return null;
      if (el.closest('.oulo-hscroll-bar, .oulo-hscroll-track, .oulo-hscroll-thumb')) return null;
      // Magnetic rail snap for timeline bar and volume slider (makes hitting & scrubbing effortless!)
      const timelineHit = el.closest('#tvTimelineBar, .tv-timeline-bar');
      if (timelineHit) return timelineHit;
      const volHit = el.closest('#tvVolumeSlider, .tv-vol-slider-wrap');
      if (volHit) return $('tvVolumeTrack') || volHit;
      if (el.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"]')) return null;
      let target = el.classList.contains('poster-card') ? el : el.closest(SNAP_SELECTOR);
      if (!target) return null;
      if (target.classList.contains('upcoming-locked') || target.hasAttribute('disabled') || target.getAttribute('aria-disabled') === 'true') return null;
      // For poster cards & similar movie cards, embrace the rounded artwork frame cleanly (not the text underneath)
      if (target.classList.contains('poster-card')) {
        const art = target.querySelector('.poster-art');
        if (art) target = art;
      } else if (target.classList.contains('modal-sim-card') || target.classList.contains('fav-quick-card')) {
        const img = target.querySelector('img');
        if (img) target = img;
      } else if (target.classList.contains('switch-ui')) {
        const slider = target.querySelector('.switch-slider');
        if (slider) target = slider;
      }
      return target;
    }

    function applyMagneticSnap(target) {
      if (target === snapEl && snapRect) return;
      if (!target) {
        clearMagneticSnap();
        return;
      }
      const isSliderRail = target.id === 'tvTimelineBar'
        || target.classList.contains('tv-timeline-bar')
        || target.id === 'tvVolumeTrack'
        || target.classList.contains('tv-vol-track')
        || target.id === 'tvVolumeSlider'
        || target.classList.contains('tv-vol-slider-wrap');
      const isCardArt = target.classList.contains('poster-art') || target.matches('.modal-sim-card > img, .fav-quick-card > img');
      const isTogglePill = target.classList.contains('switch-slider') || target.classList.contains('switch-ui');
      const isLockedCard = isCardArt || target.classList.contains('cw-card');
      const rect = target.getBoundingClientRect();
      if (isSliderRail) {
        if (rect.width < 24 || rect.height < 2) {
          clearMagneticSnap();
          return;
        }
        const w = Math.round(rect.width + 14);
        const h = 22;
        snapRadius = '999px';
        snapEl = target;
        snapRect = {
          cx: rect.left + rect.width * 0.5,
          cy: rect.top + rect.height * 0.5,
          left: rect.left,
          right: rect.right,
          w,
          h,
          isSliderRail: true,
          isLockedCard: true
        };
        isSnapped = true;
        cursorEl.dataset.snapped = '1';
        ringEl.style.width = `${w}px`;
        ringEl.style.height = `${h}px`;
        ringEl.style.borderRadius = snapRadius;
        return;
      }
      // Skip oversized containers (> 520px wide or > 420px tall) or collapsed/hidden elements
      if (rect.width < 12 || rect.height < 12 || rect.width > 520 || rect.height > 420) {
        clearMagneticSnap();
        return;
      }
      const cs = getComputedStyle(target);
      const rawBr = parseFloat(cs.borderRadius) || 0;
      const isPill = isTogglePill || rawBr >= Math.min(rect.width, rect.height) * 0.45;
      const pad = isCardArt ? 0 : (isTogglePill ? 4 : (rect.width <= 44 && rect.height <= 44 ? 4 : 6));
      const w = Math.round(rect.width + pad);
      const h = Math.round(rect.height + pad);
      // Account for CSS hover lift so ring aligns pixel-perfect with lifted cards!
      let liftOffsetY = 0;
      if (target.classList.contains('poster-art')) {
        const parentCard = target.closest('.poster-card');
        if (parentCard) {
          const m = getComputedStyle(parentCard).transform;
          let curTy = 0;
          if (m && m !== 'none') {
            const parts = m.match(/matrix\(([^)]+)\)/);
            if (parts) curTy = parseFloat(parts[1].split(',')[5]) || 0;
          }
          liftOffsetY = -5 - curTy;
        }
      } else if (target.classList.contains('cw-card')) {
        const m = cs.transform;
        let curTy = 0;
        if (m && m !== 'none') {
          const parts = m.match(/matrix\(([^)]+)\)/);
          if (parts) curTy = parseFloat(parts[1].split(',')[5]) || 0;
        }
        liftOffsetY = -2 - curTy;
      }
      snapRadius = isPill
        ? '999px'
        : (rawBr < 1 && !isCardArt ? '10px' : `${Math.round(rawBr + (isCardArt ? 0 : Math.min(4, pad / 2)))}px`);
      snapEl = target;
      snapRect = {
        cx: rect.left + rect.width * 0.5,
        cy: rect.top + rect.height * 0.5 + liftOffsetY,
        w,
        h,
        isLockedCard
      };
      isSnapped = true;
      cursorEl.dataset.snapped = '1';
      ringEl.style.width = `${w}px`;
      ringEl.style.height = `${h}px`;
      ringEl.style.borderRadius = snapRadius;
    }

    let cursorRaf = 0;
    let pendingX = -100;
    let pendingY = -100;
    let pendingTarget = null;

    function applyCursorTransformImmediate(x, y) {
      if (isSnapped && snapRect) {
        if (snapRect.isSliderRail) {
          const railDotX = Math.max(snapRect.left, Math.min(snapRect.right, x));
          const railDotY = snapRect.cy + Math.max(-2.5, Math.min(2.5, (y - snapRect.cy) * 0.14));
          dotMoverEl.style.transform = `translate3d(${railDotX.toFixed(1)}px,${railDotY.toFixed(1)}px,0)`;
          moverEl.style.transform = `translate3d(${snapRect.cx.toFixed(1)}px,${snapRect.cy.toFixed(1)}px,0)`;
          return;
        }
        dotMoverEl.style.transform = `translate3d(${x}px,${y}px,0)`;
        const pull = snapRect.isLockedCard ? 0 : 0.12;
        const dx = pull ? Math.max(-5, Math.min(5, (x - snapRect.cx) * pull)) : 0;
        const dy = pull ? Math.max(-5, Math.min(5, (y - snapRect.cy) * pull)) : 0;
        moverEl.style.transform = `translate3d(${(snapRect.cx + dx).toFixed(1)}px,${(snapRect.cy + dy).toFixed(1)}px,0)`;
      } else {
        const tf = `translate3d(${x}px,${y}px,0)`;
        dotMoverEl.style.transform = tf;
        moverEl.style.transform = tf;
      }
    }

    function flushCursorFrame() {
      cursorRaf = 0;

      // Update mode & magnetic snap ONLY when target changes or slider drag is active (zero per-pixel reflows!)
      if (activeCursorDragSliderEl) {
        applyCursorMode('timeline');
        applyMagneticSnap(activeCursorDragSliderEl);
        applyCursorTransformImmediate(pendingX, pendingY);
      } else if (pendingTarget && pendingTarget !== lastHoverTarget) {
        lastHoverTarget = pendingTarget;
        const nextMode = resolveCursorMode(pendingTarget);
        applyCursorMode(nextMode);
        if (nextMode === 'pointer' || nextMode === 'card' || nextMode === 'timeline') {
          applyMagneticSnap(computeSnapTarget(pendingTarget));
        } else {
          clearMagneticSnap();
        }
        applyCursorTransformImmediate(pendingX, pendingY);
      }
    }

    // Release snap cleanly on scroll/resize so the morphing frame never drifts off a moving button
    window.addEventListener('scroll', () => {
      if (snapEl && !activeCursorDragSliderEl) {
        clearMagneticSnap();
        lastHoverTarget = null;
      }
    }, { passive: true, capture: true });
    window.addEventListener('resize', () => {
      if (snapEl) {
        clearMagneticSnap();
        lastHoverTarget = null;
      }
    }, { passive: true });

    function onMove(e) {
      if (e.pointerType === 'touch' || (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen')) {
        disableCursorForTouch();
        return;
      }
      // Ignore synthetic mouse events emitted by mobile browsers right after touch
      if (lastTouchAt && Date.now() - lastTouchAt < 1000) return;
      if (state.tvMode || document.body.classList.contains('custom-cursor-disabled')) return;
      if (document.body.classList.contains('touch-device')) {
        document.body.classList.remove('touch-device');
        cursorEl.style.display = '';
      }

      pendingX = e.clientX;
      pendingY = e.clientY;
      pendingTarget = e.target;

      if (!active) {
        active = true;
        document.body.classList.add('custom-cursor-active');
      }
      if (!visible) {
        visible = true;
        cursorEl.classList.add('is-visible');
      }
      // ZERO-rAF immediate GPU transform (eliminates 1-2 frame lag behind WebGL/IMAX/particles!)
      applyCursorTransformImmediate(pendingX, pendingY);
      // Coalesce hover mode & magnetic snap DOM reads ONLY when target changes or slider drag is active
      if (!cursorRaf && (activeCursorDragSliderEl || pendingTarget !== lastHoverTarget)) {
        cursorRaf = requestAnimationFrame(flushCursorFrame);
      }
    }

    // Capture phase ensures stopPropagation() inside timeline/volume drags NEVER freezes the custom cursor!
    document.addEventListener('pointermove', onMove, { passive: true, capture: true });

    document.addEventListener('pointerdown', (e) => {
      if (!active || (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen')) return;
      cursorEl.classList.add('is-pressing');
    }, { passive: true, capture: true });

    document.addEventListener('pointerup', (e) => {
      cursorEl.classList.remove('is-pressing');
      if (active) {
        // Re-evaluate hovered target on release (especially after dragging off a slider rail)
        pendingX = e.clientX;
        pendingY = e.clientY;
        pendingTarget = document.elementFromPoint(e.clientX, e.clientY) || e.target;
        lastHoverTarget = null;
        if (!cursorRaf) cursorRaf = requestAnimationFrame(flushCursorFrame);
      }
    }, { passive: true, capture: true });

    document.addEventListener('mouseleave', () => {
      visible = false;
      clearMagneticSnap();
      lastHoverTarget = null;
      cursorEl.classList.remove('is-visible', 'is-pressing');
    });
    window.addEventListener('blur', () => {
      visible = false;
      clearMagneticSnap();
      lastHoverTarget = null;
      cursorEl.classList.remove('is-visible', 'is-pressing');
    });

    const refreshVideoHoverMode = () => {
      if (!active || !lastHoverTarget) return;
      if (currentMode === 'video-play' || currentMode === 'video-pause') {
        applyCursorMode(resolveCursorMode(lastHoverTarget));
      }
    };
    mainVideo.addEventListener('play', refreshVideoHoverMode);
    mainVideo.addEventListener('pause', refreshVideoHoverMode);

    const syncCursorHost = () => {
      const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
      const host = (fsEl && fsEl !== document.documentElement) ? fsEl : document.body;
      if (cursorEl.parentNode !== host) {
        host.appendChild(cursorEl);
      }
    };
    document.addEventListener('fullscreenchange', syncCursorHost);
    document.addEventListener('webkitfullscreenchange', syncCursorHost);
  })();

  // Mobile Double-Tap Left/Right Edge to Seek (-10s / +10s)
  let lastPlayerTapTime = 0;
  let lastPlayerTapSide = '';
  $('playerWrapper')?.addEventListener('touchend', (e) => {
    if (e.target.closest('button, input, .tv-player-osd, .skip-intro-btn, .next-ep-prompt')) return;
    const touch = e.changedTouches?.[0];
    if (!touch) return;
    const rect = $('playerWrapper').getBoundingClientRect();
    const relX = (touch.clientX - rect.left) / Math.max(1, rect.width);
    const side = relX < 0.32 ? 'left' : (relX > 0.68 ? 'right' : '');
    if (!side) return;

    const now = Date.now();
    if (now - lastPlayerTapTime < 310 && lastPlayerTapSide === side) {
      e.preventDefault();
      const delta = side === 'left' ? -10 : 10;
      seekTvRelative(delta);
      const ind = document.createElement('div');
      ind.className = `double-tap-indicator ${side}`;
      ind.textContent = side === 'left' ? '-10 сек' : '+10 сек';
      $('playerWrapper').appendChild(ind);
      setTimeout(() => ind.remove(), 550);
      lastPlayerTapTime = 0;
    } else {
      lastPlayerTapTime = now;
      lastPlayerTapSide = side;
    }
  }, { passive: false });

  // Smart Buffering Wait Indicator
  let bufferingDebounceTimer = null;
  let isCurrentlyBuffering = false;
  const activeBufferingPeers = new Map();

  function renderBufferingBanner() {
    const banner = $('bufferingWaitBanner');
    const txt = $('bufferingWaitText');
    if (!banner || !txt) return;
    const names = Array.from(activeBufferingPeers.values());
    if (names.length === 0) {
      banner.classList.add('hidden');
    } else {
      txt.textContent = `Ждём подгрузку у ${names.join(', ')}...`;
      banner.classList.remove('hidden');
    }
  }

  mainVideo.addEventListener('waiting', () => {
    if (!state.room || mainVideo.paused) return;
    clearTimeout(bufferingDebounceTimer);
    bufferingDebounceTimer = setTimeout(() => {
      if (!mainVideo.paused && mainVideo.readyState < 3) {
        isCurrentlyBuffering = true;
        socket.emit('player:buffering', { buffering: true });
      }
    }, 1300);
  });

  const clearBufferingState = () => {
    clearTimeout(bufferingDebounceTimer);
    if (isCurrentlyBuffering) {
      isCurrentlyBuffering = false;
      if (state.room) socket.emit('player:buffering', { buffering: false });
    }
  };
  mainVideo.addEventListener('playing', clearBufferingState);
  mainVideo.addEventListener('canplay', clearBufferingState);
  mainVideo.addEventListener('pause', clearBufferingState);

  socket.on('player:buffering_state', (payload = {}) => {
    const uid = payload.userId || payload.user?.id;
    const userObj = payload.user || null;
    if (!uid || (state.user && uid === state.user.id)) return;
    if (payload.buffering && userObj) {
      activeBufferingPeers.set(uid, userObj.displayName || 'зрителя');
    } else {
      activeBufferingPeers.delete(uid);
    }
    renderBufferingBanner();
  });

  // Fullscreen Voice Speaking Overlay
  const activeVoiceSpeakers = new Map();
  let localVoiceSpeaking = false;

  function renderVoiceSpeakersOverlay() {
    const box = $('voiceSpeakersOverlay');
    if (!box) return;
    if (activeVoiceSpeakers.size === 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = Array.from(activeVoiceSpeakers.values()).map(u => `
      <div class="voice-speaker-pill">
        <span class="voice-speaker-av">${avatarInnerHtml(u)}</span>
        <span>${esc(u.displayName || 'Участник')}</span>
        <span class="voice-speaker-wave"></span>
      </div>
    `).join('');
  }

  socket.on('voice:speaking', (payload = {}) => {
    const uid = payload.userId || payload.user?.id;
    if (!uid) return;
    const userObj = payload.user || (payload.displayName ? {
      id: uid,
      displayName: payload.displayName,
      avatar: payload.avatar,
      avatarUrl: payload.avatarUrl || '',
      color: payload.color || '#22c55e'
    } : null);
    if (payload.speaking && userObj) {
      activeVoiceSpeakers.set(uid, userObj);
    } else {
      activeVoiceSpeakers.delete(uid);
    }
    renderVoiceSpeakersOverlay();
  });

  // Detect local microphone activity ONLY while voice chat is active (0 idle wakeups on low-end devices)
  let localVoiceCtx = null;
  let localAnalyser = null;
  let localAnalyserStream = null;
  let voiceMonitorTimer = null;

  function stopVoiceActivityMonitor() {
    if (voiceMonitorTimer) {
      clearInterval(voiceMonitorTimer);
      voiceMonitorTimer = null;
    }
    if (localVoiceSpeaking) {
      localVoiceSpeaking = false;
      if (state.user) activeVoiceSpeakers.delete(state.user.id);
      renderVoiceSpeakersOverlay();
      if (state.room) socket.emit('voice:speaking', { speaking: false });
    }
  }

  function startVoiceActivityMonitor() {
    if (voiceMonitorTimer) return;
    voiceMonitorTimer = setInterval(() => {
      if (!state.voiceActive || !state.localStream || !state.room) {
        stopVoiceActivityMonitor();
        return;
      }
      try {
        if (localAnalyserStream !== state.localStream) {
          if (localVoiceCtx) {
            try { localVoiceCtx.close().catch(() => {}); } catch {}
            localVoiceCtx = null;
          }
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          if (AudioCtx) {
            localVoiceCtx = new AudioCtx();
            const src = localVoiceCtx.createMediaStreamSource(state.localStream);
            localAnalyser = localVoiceCtx.createAnalyser();
            localAnalyser.fftSize = 256;
            src.connect(localAnalyser);
            localAnalyserStream = state.localStream;
          }
        }
        if (localAnalyser) {
          const data = new Uint8Array(localAnalyser.frequencyBinCount);
          localAnalyser.getByteFrequencyData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i];
          const avg = sum / data.length;
          const nowSpeaking = avg > 16;
          if (nowSpeaking !== localVoiceSpeaking) {
            localVoiceSpeaking = nowSpeaking;
            if (state.user) {
              if (nowSpeaking) activeVoiceSpeakers.set(state.user.id, state.user);
              else activeVoiceSpeakers.delete(state.user.id);
              renderVoiceSpeakersOverlay();
            }
            socket.emit('voice:speaking', { speaking: nowSpeaking });
          }
        }
      } catch {}
    }, 240);
  }

  // ================= INITIALIZATION =================
  async function boot() {
    try {
      const notice = sessionStorage.getItem('eviction_notice');
      if (notice) {
        sessionStorage.removeItem('eviction_notice');
        setTimeout(() => showToast(notice), 300);
      }
    } catch {}

    updateNotificationBellUi();
    loadCatalog(true);
    loadPublicRooms();
    await initAuth();
    updateNotificationBellUi();

    // Media Station X / Smart TV: enable big-button TV mode and focus first card immediately for remote D-Pad
    if (state.tvMode) {
      setSmartTvMode(true);
      setTimeout(() => {
        if (typeof ensureTvFocus === 'function') ensureTvFocus();
      }, 180);
    }

    // Parse SPA pathname & URL query deep-links (?dm=, ?view=, ?room=, ?tab=chat, /room/:code, /tr/room/:code)
    const params = new URLSearchParams(window.location.search);
    const path = stripLangPrefix(window.location.pathname || '/');
    const pathRoomMatch = path.match(/^\/room\/([A-Za-z0-9_-]+)/i);
    const dmFriendId = params.get('dm');
    const targetView = params.get('view') || (path === '/rooms' ? 'rooms' : path === '/friends' ? 'friends' : path === '/saved' ? 'saved' : path === '/notifications' ? 'notifications' : '');
    const tabParam = params.get('tab');
    let roomCode = params.get('room') || (pathRoomMatch ? pathRoomMatch[1] : '');

    if (tabParam === 'chat' || tabParam === 'z01' || tabParam === 'users' || tabParam === 'dms') {
      state.pendingInitialTab = tabParam;
    }

    if (dmFriendId && state.user) {
      switchView('friends', { replace: true });
      await loadFriends();
      openFriendChat(dmFriendId);
      return;
    }

    if (targetView) {
      switchView(VALID_VIEWS.has(targetView) ? targetView : 'explore', { replace: true });
    }

    // Mobile & cross-session watch state auto-restore (works with or without sessionStorage)
    const savedSnap = loadSavedWatchState();
    if (!roomCode && !targetView) {
      try { roomCode = sessionStorage.getItem('active_room_code') || ''; } catch {}
      if (!roomCode && savedSnap && savedSnap.roomCode) {
        roomCode = savedSnap.roomCode;
      }
    }
    if (roomCode && savedSnap && String(savedSnap.roomCode || '').toLowerCase() === String(roomCode).toLowerCase()) {
      state.pendingRestoreState = savedSnap;
    }

    if (roomCode) {
      if (!state.user) {
        try { sessionStorage.setItem('active_room_code', roomCode); } catch {}
        openAuthModal();
        showToast('Для входа в комнату войдите или зарегистрируйтесь');
      } else {
        joinRoomByCode(roomCode);
      }
    }
  }

  // ================= CONTINUE WATCHING, SHORT AUTO-TRAILER, CINEMA PROFILE & PWA =================
  let modalTrailerStopTimer = null;
  let modalTrailerMuted = true;
  const TRAILER_SVG_MUTED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
  const TRAILER_SVG_UNMUTED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';

  function stopModalTrailer() {
    clearTimeout(modalTrailerStopTimer);
    modalTrailerStopTimer = null;
    const wrap = $('modalTrailerWrap');
    const slot = $('modalTrailerSlot');
    if (wrap) {
      wrap.classList.remove('is-playing');
      wrap.classList.add('hidden');
    }
    if (slot) slot.innerHTML = '';
    $('modalTrailerMuteBtn')?.classList.add('hidden');
  }

  function startModalTrailer(ytKey) {
    stopModalTrailer();
    if (!ytKey || state.tvMode) return;
    const wrap = $('modalTrailerWrap');
    const slot = $('modalTrailerSlot');
    if (!wrap || !slot) return;
    modalTrailerMuted = true;
    const muteBtn = $('modalTrailerMuteBtn');
    if (muteBtn) {
      muteBtn.innerHTML = TRAILER_SVG_MUTED;
      muteBtn.classList.remove('hidden');
    }

    // Automatic short 35-second muted preview (start=10&end=45) whenever a movie card opens
    const src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(ytKey)}?autoplay=1&mute=1&controls=0&rel=0&modestbranding=1&start=10&end=45&playsinline=1&iv_load_policy=3&enablejsapi=1`;
    const ifr = document.createElement('iframe');
    ifr.id = 'modalTrailerIframe';
    ifr.src = src;
    ifr.allow = 'autoplay; encrypted-media';
    ifr.setAttribute('tabindex', '-1');
    ifr.onload = () => {
      if (slot.contains(ifr)) {
        wrap.classList.remove('hidden');
        requestAnimationFrame(() => wrap.classList.add('is-playing'));
      }
    };
    slot.appendChild(ifr);
    wrap.classList.remove('hidden');
    setTimeout(() => {
      if (slot.contains(ifr)) wrap.classList.add('is-playing');
    }, 350);

    // Auto-stop and return cleanly to cover after 36 seconds
    modalTrailerStopTimer = setTimeout(() => {
      stopModalTrailer();
    }, 36000);
  }

  $('modalTrailerMuteBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const ifr = $('modalTrailerIframe');
    if (!ifr || !ifr.contentWindow) return;
    modalTrailerMuted = !modalTrailerMuted;
    $('modalTrailerMuteBtn').innerHTML = modalTrailerMuted ? TRAILER_SVG_MUTED : TRAILER_SVG_UNMUTED;
    try {
      ifr.contentWindow.postMessage(JSON.stringify({
        event: 'command',
        func: modalTrailerMuted ? 'mute' : 'unMute',
        args: ''
      }), '*');
    } catch {}
  });

  // Smooth horizontal mouse-wheel glide + drag-to-scroll (clean minimalist strips without bottom slider bar)
  ['continueWatchingStrip', 'liveRoomsStrip', 'modalSimilarGrid'].forEach(id => {
    const el = $(id);
    if (!el) return;

    el.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && el.scrollWidth > el.clientWidth) {
        e.preventDefault();
        el.scrollLeft += e.deltaY * 1.15;
      }
    }, { passive: false });

    let pointerDown = false;
    let dragged = false;
    let startX = 0;
    let startScroll = 0;

    const onDragMove = (e) => {
      if (!pointerDown) return;
      const dx = e.clientX - startX;
      if (!dragged && Math.abs(dx) > 6) {
        dragged = true;
        el.classList.add('is-dragging');
      }
      if (dragged) {
        el.scrollLeft = startScroll - dx;
      }
    };

    const endDrag = () => {
      if (!pointerDown) return;
      pointerDown = false;
      el.classList.remove('is-dragging');
      window.removeEventListener('pointermove', onDragMove);
      window.removeEventListener('pointerup', endDrag);
      window.removeEventListener('pointercancel', endDrag);
      if (dragged) {
        setTimeout(() => { dragged = false; }, 0);
      }
    };

    el.addEventListener('pointerdown', (e) => {
      if (state.tvMode || e.pointerType !== 'mouse' || e.button !== 0 || el.scrollWidth <= el.clientWidth) return;
      pointerDown = true;
      dragged = false;
      startX = e.clientX;
      startScroll = el.scrollLeft;
      window.addEventListener('pointermove', onDragMove, { passive: true });
      window.addEventListener('pointerup', endDrag, { passive: true });
      window.addEventListener('pointercancel', endDrag, { passive: true });
    });

    el.addEventListener('click', (e) => {
      if (dragged) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  });

  function renderModalUserRating() {}

  // Similar Movies inside Showcase Modal
  function renderModalSimilar(list) {
    const wrap = $('modalSimilarWrap');
    const grid = $('modalSimilarGrid');
    if (!wrap || !grid) return;
    const items = Array.isArray(list) ? list.filter(x => x && x.id && x.poster) : [];
    if (!items.length) {
      wrap.classList.add('hidden');
      grid.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    grid.innerHTML = '';
    items.forEach(item => {
      const btn = document.createElement('div');
      btn.setAttribute('role', 'button');
      btn.tabIndex = 0;
      btn.className = 'modal-sim-card';
      btn.innerHTML = `<img src="${esc(item.poster)}" alt="${esc(item.title)}" loading="lazy" /><span>${esc(item.title)}</span>`;
      btn.addEventListener('click', () => openMovieModal(item));
      btn.addEventListener('keydown', (e) => {
        if (isTvSelectKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          openMovieModal(item);
        }
      });
      grid.appendChild(btn);
    });
  }

  // Account-Synced Continue Watching Strip (Laptop <-> Phone <-> Smart TV)
  function renderContinueWatchingStrip() {
    const wrap = $('continueWatchingWrap');
    const strip = $('continueWatchingStrip');
    if (!wrap || !strip) return;

    const mergedMap = new Map();
    const historyByKey = new Map();
    for (const h of (Array.isArray(state.history) ? state.history : [])) {
      if (h?.movie?.id) historyByKey.set(movieKey(h.movie), h);
    }

    const addEntry = (key, prog) => {
      if (!prog || (prog.currentTime || 0) < 15) return;
      if (prog.duration > 0 && prog.currentTime >= prog.duration * 0.96) return;
      const hist = historyByKey.get(key);
      const movieObj = prog.movie?.id ? prog.movie : (hist?.movie || null);
      if (!movieObj || !movieObj.id) return;
      const prev = mergedMap.get(key);
      if (!prev || (prog.updatedAt || 0) >= (prev.prog.updatedAt || 0)) {
        mergedMap.set(key, { key, movie: movieObj, prog });
      }
    };

    for (const [k, p] of Object.entries(state.progress || {})) addEntry(k, p);
    for (const [k, p] of Object.entries(loadLocalProgressMap() || {})) addEntry(k, p);

    const items = Array.from(mergedMap.values())
      .sort((a, b) => (b.prog.updatedAt || 0) - (a.prog.updatedAt || 0))
      .slice(0, 12);

    if (!items.length) {
      wrap.classList.add('hidden');
      strip.innerHTML = '';
      return;
    }

    wrap.classList.remove('hidden');
    strip.innerHTML = '';
    items.forEach(({ movie, prog }) => {
      const isTv = movie.type === 'tv' || movie.serial === 1 || prog.season > 0;
      const pct = prog.duration > 0 ? Math.min(98, Math.max(4, Math.round((prog.currentTime / prog.duration) * 100))) : 25;
      const badge = formatResumeBadge(prog, isTv);
      const thumb = sizeTmdbImg(movie.backdrop || movie.poster || '', 'w500');
      const card = document.createElement('div');
      card.setAttribute('role', 'button');
      card.tabIndex = 0;
      card.className = 'cw-card tv-focusable';
      card.innerHTML = `
        <div class="cw-thumb" style="${thumb ? `background-image:url('${esc(thumb)}')` : ''}">
          <span class="cw-play-dot"><svg viewBox="0 0 24 24" fill="currentColor" style="width:14px;height:14px;"><path d="M8 5v14l11-7z"/></svg></span>
          <span class="cw-time-badge">${esc(badge)}</span>
        </div>
        <div class="cw-progress-track"><div class="cw-progress-fill" style="width:${pct}%"></div></div>
        <div class="cw-meta">
          <div class="cw-title">${esc(movie.title || 'Без названия')}</div>
          <div class="cw-sub">${isTv ? `Сезон ${prog.season || 1}, Серия ${prog.episode || 1}` : 'Продолжить просмотр'}</div>
        </div>
      `;
      card.addEventListener('click', () => openMovieModal(movie));
      card.addEventListener('keydown', (e) => {
        if (isTvSelectKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          openMovieModal(movie);
        }
      });
      strip.appendChild(card);
    });
  }

  $('continueWatchingSyncBtn')?.addEventListener('click', async () => {
    const btn = $('continueWatchingSyncBtn');
    if (btn) btn.classList.add('is-syncing');
    const started = Date.now();
    try {
      await syncProgressFromServer(false);
    } finally {
      const wait = Math.max(0, 480 - (Date.now() - started));
      setTimeout(() => btn?.classList.remove('is-syncing'), wait);
    }
  });

  // Real-time cross-device sync (Laptop <-> Phone <-> Smart TV)
  socket.on('user:progress_sync', ({ key, entry }) => {
    if (!key || !entry) return;
    if (!state.progress) state.progress = {};
    state.progress[key] = entry;
    renderContinueWatchingStrip();
    if (state.selectedMovie && movieKey(state.selectedMovie) === key && !$('movieModal')?.classList.contains('hidden')) {
      applyMovieAvailabilityUi(state.selectedMovie);
    }
  });

  // Real-time Content Update Notifications (new TV episodes & newly available movies)
  socket.on('user:content_update', (notif) => {
    if (!notif) return;
    showToast(`${notif.title || 'Обновление'}: ${notif.body || ''}`);
    if (typeof showTgTopNotif === 'function') {
      showTgTopNotif({
        id: notif.id || ('upd_' + Date.now()),
        avatar: '◆',
        title: notif.title || 'Новое обновление',
        body: notif.body || '',
        onClick: () => {
          if (notif.movie) openMovieModal(notif.movie);
        }
      });
    }
  });

  // Flush exact progress immediately on pause or page hide, and pull fresh progress when returning to tab
  $('mainVideo')?.addEventListener('pause', () => {
    saveWatchState(true);
    flushProgressToServer(true);
  });
  window.addEventListener('pagehide', () => {
    saveWatchState(true);
    flushProgressToServer(true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      saveWatchState(true);
      flushProgressToServer(true);
    } else if (state.user) {
      syncProgressFromServer(true);
    }
  });

  // Smart Curated Collections Bar (including Secret Easter Egg Shelf)
  function selectSmartCollection(cat) {
    if (!cat) return;
    state.searchQuery = '';
    if ($('globalSearchInput')) $('globalSearchInput').value = '';
    state.category = cat;
    document.querySelectorAll('#categoryBar .cat-pill').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('#smartCollectionsBar .smart-pill').forEach(b => {
      b.classList.toggle('active', b.dataset.cat === cat);
    });
    if (state.currentView !== 'explore') switchView('explore');
    loadCatalog(true);
  }

  document.querySelectorAll('#smartCollectionsBar .smart-pill').forEach(btn => {
    btn.addEventListener('click', () => selectSmartCollection(btn.dataset.cat));
  });
  document.querySelectorAll('#categoryBar .cat-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#smartCollectionsBar .smart-pill').forEach(p => p.classList.remove('active'));
    });
  });
  if (localStorage.getItem('oulo_easter_unlocked') === '1') {
    $('secretCollectionPill')?.classList.remove('hidden');
  }

  // Cinema Profile Tab Loader
  function renderCinemaRankProgress(stats) {
    const totalItems = (stats?.moviesWatched || 0) + (stats?.episodesWatched || 0);
    const watchHours = (stats?.watchSeconds || 0) / 3600;
    const tiers = [
      { name: 'Зритель', next: 'Любитель кино', items: 3, hours: 2 },
      { name: 'Любитель кино', next: 'Киноман', items: 10, hours: 12 },
      { name: 'Киноман', next: 'Режиссёр', items: 25, hours: 35 },
      { name: 'Режиссёр', next: 'Легенда IMAX', items: 50, hours: 80 }
    ];
    let pct = 100;
    let hint = 'Максимальный ранг достигнут';
    if (totalItems < 50 && watchHours < 80) {
      let cur = tiers[0];
      if (totalItems >= 25 || watchHours >= 35) cur = tiers[3];
      else if (totalItems >= 10 || watchHours >= 12) cur = tiers[2];
      else if (totalItems >= 3 || watchHours >= 2) cur = tiers[1];
      const itemPct = Math.min(100, Math.round((totalItems / cur.items) * 100));
      const hourPct = Math.min(100, Math.round((watchHours / cur.hours) * 100));
      pct = Math.max(4, Math.max(itemPct, hourPct));
      const remain = Math.max(1, cur.items - totalItems);
      hint = `До «${cur.next}»: ещё ${remain}`;
    }
    if ($('cinemaRankProgressFill')) $('cinemaRankProgressFill').style.width = `${pct}%`;
    if ($('cinemaRankPct')) $('cinemaRankPct').textContent = `${pct}%`;
    if ($('cinemaRankNextHint')) $('cinemaRankNextHint').textContent = hint;
  }

  function renderCinemaAchievements(stats) {
    const grid = $('cinemaAchievementsGrid');
    if (!grid) return;
    const tr = (s) => (typeof window.__ouloTr === 'function' ? window.__ouloTr(s) : s);
    const watchedTotal = Math.max(
      (stats?.moviesWatched || 0) + (stats?.episodesWatched || 0),
      state.history?.length || 0
    );
    const watchSeconds = Number(stats?.watchSeconds || 0);
    const bookmarksCount = Math.max(Number(stats?.bookmarksCount || 0), state.bookmarks?.length || 0);
    const friendsCount = Math.max(Number(stats?.friendsCount || 0), state.friends?.length || 0);
    const hasNightWatch = (state.history || []).some((h) => {
      const ts = h?.watchedAt || h?.updatedAt || 0;
      if (!ts) return false;
      const hr = new Date(ts).getHours();
      return hr >= 23 || hr < 5;
    }) || new Date().getHours() >= 23 || new Date().getHours() < 5 && watchedTotal >= 1;

    const badges = [
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>', title: 'Первый сеанс', sub: 'Посмотреть первый фильм или серию', unlocked: watchedTotal >= 1 },
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/></svg>', title: 'Киноман', sub: '10+ просмотренных тайтлов', unlocked: watchedTotal >= 10 },
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>', title: 'Марафонец', sub: '5+ часов совместного просмотра', unlocked: watchSeconds >= 18000 },
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>', title: 'Коллекционер', sub: '5+ фильмов в закладках', unlocked: bookmarksCount >= 5 },
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>', title: 'Душа компании', sub: '3+ друзей в oulo', unlocked: friendsCount >= 3 },
      { ico: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>', title: 'Ночной зритель', sub: 'Ночной сеанс (23:00–05:00)', unlocked: hasNightWatch || watchSeconds >= 72000 }
    ];

    const unlockedCount = badges.filter(b => b.unlocked).length;
    if ($('achievementsCounter')) $('achievementsCounter').textContent = `${unlockedCount} / ${badges.length}`;
    grid.innerHTML = badges.map(b => `
      <div class="achievement-card${b.unlocked ? ' is-unlocked' : ''}">
        <span class="achievement-ico" aria-hidden="true">${b.ico}</span>
        <div class="achievement-info">
          <div class="achievement-title">${esc(tr(b.title))}</div>
          <div class="achievement-sub">${esc(tr(b.sub))}</div>
        </div>
      </div>
    `).join('');
  }

  async function loadCinemaProfile() {
    if (!state.user) return;
    const prefs = getMergedUserPrefs(state.user);
    syncFavoriteGenresUI(prefs.favoriteGenres);
    renderCinemaRankProgress(state.user?.stats || {});
    renderCinemaAchievements(state.user?.stats || {});
    try {
      const data = await api('/api/user/cinema-profile');
      const cp = data?.profile;
      if (!cp) return;
      if ($('cinemaProfileRank')) $('cinemaProfileRank').textContent = cp.rank || 'Зритель';
      if ($('cinemaEasterBadge')) $('cinemaEasterBadge').classList.toggle('hidden', !cp.easterUnlocked);
      if ($('cpMoviesCount')) $('cpMoviesCount').textContent = String(cp.stats?.moviesWatched || 0);
      if ($('cpEpisodesCount')) $('cpEpisodesCount').textContent = String(cp.stats?.episodesWatched || 0);
      if ($('cpWatchHours')) $('cpWatchHours').textContent = formatWatchTime(cp.stats?.watchSeconds || 0);
      if ($('cpAvgRating')) $('cpAvgRating').textContent = cp.avgRating ? `★ ${cp.avgRating}` : '—';
      renderCinemaRankProgress(cp.stats || state.user?.stats || {});
      renderCinemaAchievements(cp.stats || state.user?.stats || {});

      const gList = $('cpGenresList');
      if (gList) {
        if (!cp.topGenres || !cp.topGenres.length) {
          gList.innerHTML = '<div class="cp-empty-hint">Смотрите фильмы и ставьте оценки, чтобы собрать статистику жанров</div>';
        } else {
          const maxC = Math.max(1, cp.topGenres[0].count || 1);
          gList.innerHTML = cp.topGenres.map(g => {
            const pct = Math.max(12, Math.round((g.count / maxC) * 100));
            return `<div class="cp-genre-row"><div class="cp-genre-head"><span>${esc(g.name)}</span><span>${g.count}</span></div><div class="cp-genre-bar"><div class="cp-genre-fill" style="width:${pct}%"></div></div></div>`;
          }).join('');
        }
      }

      const rList = $('cpRatingsList');
      if (rList) {
        if (!cp.recentRatings || !cp.recentRatings.length) {
          rList.innerHTML = '<div class="cp-empty-hint">Оцените любой фильм в его карточке от 1 до 10</div>';
        } else {
          rList.innerHTML = '';
          cp.recentRatings.forEach(item => {
            if (!item?.movie) return;
            const row = document.createElement('div');
            row.className = 'cp-rating-item';
            row.innerHTML = `
              ${item.movie.poster ? `<img src="${esc(item.movie.poster)}" alt="" />` : ''}
              <span class="cp-rating-title">${esc(item.movie.title || 'Без названия')}</span>
              <span class="cp-rating-score">★ ${item.score}/10</span>
            `;
            row.addEventListener('click', () => {
              closeModal('authModal');
              openMovieModal(item.movie);
            });
            rList.appendChild(row);
          });
        }
      }
    } catch {}
  }

  // Smart App Install Prompt:
  // - Desktop browsers: NEVER offer PWA web-app; offer native Windows desktop app (.exe) via /download!
  // - Already inside oulo-desktop.exe: hide install banner cleanly.
  // - Mobile devices (iOS / Android): keep native PWA install flow.
  let deferredPwaPrompt = null;
  const isStandalonePwa = window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true;
  const isIosDevice = /iphone|ipad|ipod/i.test(navigator.userAgent || '');
  const isMobileOrTablet = /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent || '')
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isDesktopBrowser = !isMobileOrTablet && !state.tvMode;
  const isRunningInDesktopApp = () => Boolean(window.__ouloDesktopInit || localTorrentOnline);

  function syncDesktopInstallUi() {
    if (!isDesktopBrowser) return;
    const runningApp = isRunningInDesktopApp();
    const titleEl = $('settingsInstallPwaTitle');
    const subEl = $('settingsInstallPwaSub');
    const btnEl = $('settingsInstallPwaBtn');
    const bannerTitle = $('pwaInstallBannerTitle');
    const bannerSub = $('pwaInstallBannerSub');
    const bannerBtn = $('pwaInstallNowBtn');

    if (titleEl) titleEl.textContent = 'Приложение oulo для ПК';
    if (subEl) {
      subEl.textContent = runningApp
        ? 'Вы уже используете десктопное приложение oulo'
        : 'Нативный клиент (.exe) со встроенным источником oulo 4K/1080p';
    }
    if (btnEl) {
      btnEl.textContent = runningApp ? 'Установлено ✓' : 'Скачать .exe';
    }
    if (bannerTitle) bannerTitle.textContent = 'Приложение oulo для ПК';
    if (bannerSub) bannerSub.textContent = 'Собственный источник oulo 4K/1080p и плавный Ambilight';
    if (bannerBtn) bannerBtn.textContent = 'Скачать .exe';
    if (runningApp) {
      $('pwaInstallBanner')?.classList.add('hidden');
    }
  }

  async function triggerPwaInstall() {
    if (isDesktopBrowser) {
      if (isRunningInDesktopApp()) {
        showToast('Десктопное приложение oulo уже запущено');
        return;
      }
      window.location.href = '/download';
      return;
    }
    if (deferredPwaPrompt) {
      deferredPwaPrompt.prompt();
      try {
        const choice = await deferredPwaPrompt.userChoice;
        if (choice?.outcome === 'accepted') {
          showToast('oulo установлен как приложение!');
        }
      } catch {}
      deferredPwaPrompt = null;
      $('pwaInstallBanner')?.classList.add('hidden');
      return;
    }
    if (isIosDevice && !isStandalonePwa) {
      showToast('На iPhone/iPad: нажмите «Поделиться» (□↑) → «На экран «Домой»»');
    } else if (isStandalonePwa) {
      showToast('Приложение уже установлено');
    } else {
      showToast('Нажмите иконку установки в адресной строке браузера');
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    if (isDesktopBrowser) {
      // Never offer PWA web-app on desktop computers
      deferredPwaPrompt = null;
      return;
    }
    deferredPwaPrompt = e;
    const dismissedAt = Number(localStorage.getItem('oulo_pwa_dismissed_at') || 0);
    if (!isStandalonePwa && !state.tvMode && (Date.now() - dismissedAt > 3 * 86400000)) {
      setTimeout(() => {
        if (deferredPwaPrompt) $('pwaInstallBanner')?.classList.remove('hidden');
      }, 2800);
    }
  });

  window.addEventListener('appinstalled', () => {
    deferredPwaPrompt = null;
    $('pwaInstallBanner')?.classList.add('hidden');
    if (!isDesktopBrowser && $('settingsInstallPwaBtn')) {
      $('settingsInstallPwaBtn').textContent = 'Установлено ✓';
    }
  });

  if (isDesktopBrowser) {
    syncDesktopInstallUi();
    setTimeout(async () => {
      if (!isRunningInDesktopApp()) {
        await probeLocalTorrentDaemon().catch(() => null);
      }
      syncDesktopInstallUi();
      const dismissedAt = Number(localStorage.getItem('oulo_desktop_banner_dismissed_at') || 0);
      if (!isRunningInDesktopApp() && (Date.now() - dismissedAt > 3 * 86400000)) {
        $('pwaInstallBanner')?.classList.remove('hidden');
      }
    }, 2200);
  } else if (isIosDevice && !isStandalonePwa && !state.tvMode) {
    const dismissedAt = Number(localStorage.getItem('oulo_pwa_dismissed_at') || 0);
    if (Date.now() - dismissedAt > 7 * 86400000) {
      setTimeout(() => {
        if ($('pwaInstallBannerSub')) $('pwaInstallBannerSub').textContent = 'Нажмите «Поделиться» (□↑) → «На экран «Домой»»';
        $('pwaInstallBanner')?.classList.remove('hidden');
      }, 5000);
    }
  }

  $('pwaInstallNowBtn')?.addEventListener('click', triggerPwaInstall);
  $('settingsInstallPwaBtn')?.addEventListener('click', triggerPwaInstall);
  $('pwaInstallDismissBtn')?.addEventListener('click', () => {
    $('pwaInstallBanner')?.classList.add('hidden');
    try {
      const k = isDesktopBrowser ? 'oulo_desktop_banner_dismissed_at' : 'oulo_pwa_dismissed_at';
      localStorage.setItem(k, String(Date.now()));
    } catch {}
  });

  boot();
})();
