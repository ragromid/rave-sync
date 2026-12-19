// oulo — Custom Binary P2P Streaming Protocol: OULO MESH v1
// Pure WebRTC DataChannel mesh for Watch Party rooms (Chrome / Safari / iOS / Android / oulo-desktop).
// Zero media bytes touch the VPS — server relays only tiny SDP/ICE signaling.
//
// Binary Wire Frame (16-byte Little-Endian Header + Payload):
//   [0..3]   Magic:   0x4F 0x55 0x4C 0x4F ("OULO")
//   [4]      Version: 0x01
//   [5]      OpCode:  0x01=HAVE, 0x02=WANT, 0x03=META, 0x04=PIECE, 0x05=NOPE, 0x06=PING, 0x07=PONG, 0x08=HELLO
//   [6..7]   Flags:   Uint16 (reserved)
//   [8..11]  ReqId:   Uint32 (correlation id)
//   [12..15] Arg0:    Uint32 (chunkIdx | totalBytes | pingTs)
//   [16..]   Payload: UTF-8 string or raw binary media bytes (<= 16 KiB per PIECE)

const MAGIC = 0x4F4C554F; // "OULO" little-endian ('O','U','L','O')
const PROTO_VER = 1;
const HEADER_LEN = 16;
const CHUNK_SIZE = 16384; // 16 KiB — safe across all WebRTC SCTP stacks (Chrome/Safari/Firefox)
const MAX_CACHE_BYTES = 48 * 1024 * 1024; // 48 MB bounded LRU segment cache
const MAX_SEG_BYTES = 12 * 1024 * 1024; // Safety cap per segment
const MAX_MESH_PEERS = 6;
const FIRST_BYTE_TIMEOUT_MS = 450;
const COMPLETE_TIMEOUT_MS = 2600;
const DC_HIGH_WATER = 512 * 1024;
const DC_LOW_WATER = 128 * 1024;

const OP = {
  HAVE: 0x01,
  WANT: 0x02,
  META: 0x03,
  PIECE: 0x04,
  NOPE: 0x05,
  PING: 0x06,
  PONG: 0x07,
  HELLO: 0x08
};

const ICE_CONFIG = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
};

// Precomputed IEEE 802.3 CRC32 table for byte-exact media integrity verification
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

function encodeFrame(op, reqId = 0, arg0 = 0, payloadBytes = null, flags = 0) {
  const pLen = payloadBytes ? payloadBytes.byteLength : 0;
  const buf = new ArrayBuffer(HEADER_LEN + pLen);
  const dv = new DataView(buf);
  dv.setUint32(0, MAGIC, true);
  dv.setUint8(4, PROTO_VER);
  dv.setUint8(5, op);
  dv.setUint16(6, flags, true);
  dv.setUint32(8, reqId >>> 0, true);
  dv.setUint32(12, arg0 >>> 0, true);
  if (pLen > 0) {
    new Uint8Array(buf, HEADER_LEN, pLen).set(
      payloadBytes instanceof Uint8Array ? payloadBytes : new Uint8Array(payloadBytes)
    );
  }
  return buf;
}

function decodeFrame(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < HEADER_LEN) return null;
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) return null;
  if (dv.getUint8(4) !== PROTO_VER) return null;
  return {
    op: dv.getUint8(5),
    flags: dv.getUint16(6, true),
    reqId: dv.getUint32(8, true),
    arg0: dv.getUint32(12, true),
    payload: new Uint8Array(buf, HEADER_LEN)
  };
}

class OuloMeshEngine {
  constructor() {
    this.socket = null;
    this.enabled = true;
    this.roomCode = '';
    this.streamHash = '';
    this.streamLabel = '';

    // socketId -> { pc, dc, open, rttMs, role, have: Set<string>, uploading: number, pingTimer }
    this.peers = new Map();

    // Bounded LRU segment cache: segKey -> { data: Uint8Array, crc: number, size: number }
    this.cache = new Map();
    this.cacheBytes = 0;

    // Active outgoing WANT requests: reqId -> { segKey, peerId, chunks, totalBytes, chunkCount, expectedCrc, receivedChunks, resolve, reject, timer }
    this.pendingReqs = new Map();
    this.nextReqId = 1;

    // Live telemetry
    this.stats = {
      p2pBytesIn: 0,
      p2pBytesOut: 0,
      httpBytesIn: 0,
      p2pHits: 0,
      httpHits: 0,
      cacheHits: 0
    };
    this.onStatsCallback = null;
    this.lastStatsEmitAt = 0;

    this.boundOnPeerJoined = this.handlePeerJoined.bind(this);
    this.boundOnPeerLeft = this.handlePeerLeft.bind(this);
    this.boundOnSignal = this.handleSignal.bind(this);
    this.boundOnPeersList = this.handlePeersList.bind(this);
  }

  attachSocket(socket, onStats) {
    if (this.socket === socket) {
      if (typeof onStats === 'function') this.onStatsCallback = onStats;
      return;
    }
    this.detachSocket();
    this.socket = socket;
    this.onStatsCallback = typeof onStats === 'function' ? onStats : null;
    if (!socket) return;

    socket.on('mesh:peers', this.boundOnPeersList);
    socket.on('mesh:peer_joined', this.boundOnPeerJoined);
    socket.on('mesh:peer_left', this.boundOnPeerLeft);
    socket.on('mesh:signal', this.boundOnSignal);
  }

  detachSocket() {
    if (!this.socket) return;
    this.socket.off('mesh:peers', this.boundOnPeersList);
    this.socket.off('mesh:peer_joined', this.boundOnPeerJoined);
    this.socket.off('mesh:peer_left', this.boundOnPeerLeft);
    this.socket.off('mesh:signal', this.boundOnSignal);
    this.socket = null;
  }

  setEnabled(on) {
    const next = !!on;
    if (this.enabled === next) return;
    this.enabled = next;
    if (!next) {
      this.leaveRoom();
    } else if (this.roomCode && this.socket && this.socket.connected) {
      this.socket.emit('mesh:join', { roomCode: this.roomCode, streamHash: this.streamHash });
    }
    this.emitStats(true);
  }

  joinRoom(roomCode) {
    const code = String(roomCode || '').trim();
    if (!code) return;
    if (this.roomCode && this.roomCode !== code) {
      this.leaveRoom();
    }
    this.roomCode = code;
    if (!this.enabled || !this.socket || !this.socket.connected || typeof RTCPeerConnection === 'undefined') {
      this.emitStats(true);
      return;
    }
    this.socket.emit('mesh:join', { roomCode: code, streamHash: this.streamHash });
    this.emitStats(true);
  }

  leaveRoom() {
    const hadRoom = !!this.roomCode;
    if (hadRoom && this.socket && this.socket.connected) {
      this.socket.emit('mesh:leave');
    }
    this.roomCode = '';
    for (const req of this.pendingReqs.values()) {
      clearTimeout(req.timer);
      req.reject(new Error('mesh_left'));
    }
    this.pendingReqs.clear();
    for (const sid of Array.from(this.peers.keys())) {
      this.closePeer(sid);
    }
    this.clearCache();
    this.emitStats(true);
  }

  setMediaIdentity(media) {
    if (!media) {
      this.streamHash = '';
      this.streamLabel = '';
      this.clearCache();
      return;
    }
    // Canonical identity shared by all room viewers regardless of proxy vs direct URL
    const parts = [
      media.tmdbId || media.movie?.id || '',
      media.season || '',
      media.episode || '',
      media.voiceName || media.voice_name || '',
      media.quality || '',
      media.title || ''
    ].filter(Boolean).join('|');
    const rawFallback = String(media.rawUrl || media.streamUrl || '').split('?')[0];
    const basis = parts || rawFallback || 'default';
    const nextHash = fnv1aHex(basis.toLowerCase());
    if (nextHash !== this.streamHash) {
      this.streamHash = nextHash;
      this.streamLabel = media.title || '';
      this.clearCache();
      // Inform open peers of new stream hash
      const helloPayload = textEnc.encode(JSON.stringify({
        role: window.__ouloDesktopInit ? 'rust-desktop' : 'browser',
        streamHash: this.streamHash
      }));
      const frame = encodeFrame(OP.HELLO, 0, 0, helloPayload);
      for (const peer of this.peers.values()) {
        peer.have.clear();
        if (peer.open && peer.dc && peer.dc.readyState === 'open') {
          try { peer.dc.send(frame); } catch {}
        }
      }
      this.emitStats(true);
    }
  }

  clearCache() {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  // Canonical key immune to proxy wrapping & expiring CDN query tokens
  makeSegmentKey(url, context) {
    const hash = this.streamHash || 'live';
    const frag = context && context.frag;
    if (frag && frag.sn !== undefined && frag.sn !== null && frag.sn !== 'initSegment') {
      const lvl = Number.isFinite(frag.level) ? frag.level : 0;
      return `${hash}:L${lvl}:S${frag.sn}`;
    }
    if (frag && frag.sn === 'initSegment') {
      const lvl = Number.isFinite(frag.level) ? frag.level : 0;
      return `${hash}:L${lvl}:INIT`;
    }
    try {
      const u = new URL(url, window.location.origin);
      if (u.pathname.includes('/api/stream-proxy')) {
        const inner = u.searchParams.get('url');
        if (inner) {
          const iu = new URL(inner);
          return `${hash}:P:${fnv1aHex(iu.pathname)}`;
        }
      }
      return `${hash}:P:${fnv1aHex(u.pathname)}`;
    } catch {
      return `${hash}:R:${fnv1aHex(String(url || '').split('?')[0])}`;
    }
  }

  putCache(segKey, dataBuf) {
    if (!segKey || !dataBuf) return;
    const bytes = dataBuf instanceof Uint8Array ? dataBuf : new Uint8Array(dataBuf);
    const size = bytes.byteLength;
    if (size === 0 || size > MAX_SEG_BYTES) return;

    if (this.cache.has(segKey)) {
      const old = this.cache.get(segKey);
      this.cacheBytes -= old.size;
      this.cache.delete(segKey);
    }
    while (this.cacheBytes + size > MAX_CACHE_BYTES && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value;
      const oldest = this.cache.get(oldestKey);
      this.cacheBytes -= oldest.size;
      this.cache.delete(oldestKey);
    }
    // Store an independent copy so detached ArrayBuffers from Hls.js workers never corrupt cache
    const copy = new Uint8Array(size);
    copy.set(bytes);
    const entry = { data: copy, crc: crc32(copy), size };
    this.cache.set(segKey, entry);
    this.cacheBytes += size;

    // Broadcast HAVE(segKey) to all connected mesh peers
    this.broadcastHave(segKey);
  }

  getCache(segKey) {
    const entry = this.cache.get(segKey);
    if (!entry) return null;
    // Refresh LRU position
    this.cache.delete(segKey);
    this.cache.set(segKey, entry);
    return entry;
  }

  broadcastHave(segKey) {
    if (!this.enabled || this.peers.size === 0) return;
    const payload = textEnc.encode(segKey);
    const frame = encodeFrame(OP.HAVE, 0, 0, payload);
    for (const peer of this.peers.values()) {
      if (peer.open && peer.dc && peer.dc.readyState === 'open') {
        try { peer.dc.send(frame); } catch {}
      }
    }
  }

  // ================= WEBRTC SIGNALING & PEER LIFECYCLE =================
  handlePeersList({ peers }) {
    if (!this.enabled || !Array.isArray(peers)) return;
    for (const sid of peers) {
      if (this.peers.size >= MAX_MESH_PEERS) break;
      this.ensurePeer(sid);
    }
  }

  handlePeerJoined({ socketId }) {
    if (!this.enabled || !socketId || socketId === this.socket?.id) return;
    if (this.peers.size >= MAX_MESH_PEERS && !this.peers.has(socketId)) return;
    this.ensurePeer(socketId);
  }

  handlePeerLeft({ socketId }) {
    if (!socketId) return;
    this.closePeer(socketId);
  }

  ensurePeer(remoteId) {
    if (!this.socket || !remoteId || remoteId === this.socket.id) return null;
    if (this.peers.has(remoteId)) return this.peers.get(remoteId);
    if (typeof RTCPeerConnection === 'undefined') return null;

    const myId = String(this.socket.id || '');
    const isInitiator = myId < String(remoteId);

    const pc = new RTCPeerConnection(ICE_CONFIG);
    const peer = {
      id: remoteId,
      pc,
      dc: null,
      open: false,
      rttMs: 120,
      role: 'browser',
      have: new Set(),
      uploading: 0,
      pingTimer: 0
    };
    this.peers.set(remoteId, peer);

    pc.onicecandidate = (e) => {
      if (e.candidate && this.socket && this.socket.connected) {
        this.socket.emit('mesh:signal', {
          toSocketId: remoteId,
          data: { candidate: e.candidate }
        });
      }
    };

    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed' || st === 'disconnected') {
        this.closePeer(remoteId);
      }
    };

    pc.ondatachannel = (ev) => {
      if (ev.channel) this.bindDataChannel(peer, ev.channel);
    };

    if (isInitiator) {
      const dc = pc.createDataChannel('oulo-mesh-v1', { ordered: true });
      this.bindDataChannel(peer, dc);
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (this.socket && this.socket.connected && pc.localDescription) {
            this.socket.emit('mesh:signal', {
              toSocketId: remoteId,
              data: { sdp: pc.localDescription }
            });
          }
        })
        .catch(() => this.closePeer(remoteId));
    }

    return peer;
  }

  bindDataChannel(peer, dc) {
    peer.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = DC_LOW_WATER;

    dc.onopen = () => {
      peer.open = true;
      // Send HELLO + announce our recent cached segments
      const helloPayload = textEnc.encode(JSON.stringify({
        role: window.__ouloDesktopInit ? 'rust-desktop' : 'browser',
        streamHash: this.streamHash
      }));
      try { dc.send(encodeFrame(OP.HELLO, 0, 0, helloPayload)); } catch {}
      // Announce up to 16 newest cached keys
      const keys = Array.from(this.cache.keys()).slice(-16);
      for (const k of keys) {
        try { dc.send(encodeFrame(OP.HAVE, 0, 0, textEnc.encode(k))); } catch {}
      }
      // Initial RTT ping + periodic 12s keepalive ping
      const sendPing = () => {
        if (!peer.open || dc.readyState !== 'open') return;
        const ts = (performance.now() & 0xFFFFFFFF) >>> 0;
        try { dc.send(encodeFrame(OP.PING, 0, ts)); } catch {}
      };
      sendPing();
      peer.pingTimer = setInterval(sendPing, 12000);
      this.emitStats(true);
    };

    dc.onclose = () => this.closePeer(peer.id);
    dc.onerror = () => this.closePeer(peer.id);
    dc.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        this.onWireFrame(peer, ev.data);
      } else if (ev.data instanceof Blob) {
        ev.data.arrayBuffer().then((ab) => this.onWireFrame(peer, ab)).catch(() => {});
      }
    };
  }

  async handleSignal({ fromSocketId, data }) {
    if (!this.enabled || !fromSocketId || !data) return;
    const peer = this.ensurePeer(fromSocketId);
    if (!peer) return;
    const pc = peer.pc;
    try {
      if (data.sdp) {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        if (data.sdp.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (this.socket && this.socket.connected) {
            this.socket.emit('mesh:signal', {
              toSocketId: fromSocketId,
              data: { sdp: pc.localDescription }
            });
          }
        }
      } else if (data.candidate) {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      }
    } catch {}
  }

  closePeer(remoteId) {
    const peer = this.peers.get(remoteId);
    if (!peer) return;
    this.peers.delete(remoteId);
    if (peer.pingTimer) clearInterval(peer.pingTimer);
    try { peer.dc?.close(); } catch {}
    try { peer.pc?.close(); } catch {}
    // Fail any pending requests assigned to this peer so they immediately fall back to HTTP
    for (const [reqId, req] of this.pendingReqs.entries()) {
      if (req.peerId === remoteId) {
        clearTimeout(req.timer);
        this.pendingReqs.delete(reqId);
        req.reject(new Error('peer_closed'));
      }
    }
    this.emitStats(true);
  }

  // ================= BINARY PROTOCOL HANDLER =================
  onWireFrame(peer, arrayBuf) {
    const f = decodeFrame(arrayBuf);
    if (!f) return;

    switch (f.op) {
      case OP.HELLO: {
        try {
          const info = JSON.parse(textDec.decode(f.payload));
          if (info && typeof info.role === 'string') peer.role = info.role;
        } catch {}
        break;
      }
      case OP.PING: {
        if (peer.dc && peer.dc.readyState === 'open') {
          try { peer.dc.send(encodeFrame(OP.PONG, f.reqId, f.arg0)); } catch {}
        }
        break;
      }
      case OP.PONG: {
        const nowTs = (performance.now() & 0xFFFFFFFF) >>> 0;
        const rtt = (nowTs - f.arg0) >>> 0;
        if (rtt > 0 && rtt < 5000) {
          peer.rttMs = Math.round(peer.rttMs * 0.65 + rtt * 0.35);
          this.emitStats(false);
        }
        break;
      }
      case OP.HAVE: {
        const key = textDec.decode(f.payload);
        if (key) {
          peer.have.add(key);
          if (peer.have.size > 160) {
            const first = peer.have.values().next().value;
            peer.have.delete(first);
          }
        }
        break;
      }
      case OP.WANT: {
        const key = textDec.decode(f.payload);
        this.serveSegmentToPeer(peer, f.reqId, key);
        break;
      }
      case OP.NOPE: {
        const req = this.pendingReqs.get(f.reqId);
        if (req && req.peerId === peer.id) {
          clearTimeout(req.timer);
          this.pendingReqs.delete(f.reqId);
          peer.have.delete(req.segKey);
          req.reject(new Error('peer_nope'));
        }
        break;
      }
      case OP.META: {
        const req = this.pendingReqs.get(f.reqId);
        if (!req || req.peerId !== peer.id) break;
        if (f.payload.byteLength < 8) break;
        const dv = new DataView(f.payload.buffer, f.payload.byteOffset, f.payload.byteLength);
        const totalBytes = f.arg0;
        const chunkCount = dv.getUint32(0, true);
        const expectedCrc = dv.getUint32(4, true);
        if (totalBytes === 0 || totalBytes > MAX_SEG_BYTES || chunkCount === 0 || chunkCount > 1024) {
          clearTimeout(req.timer);
          this.pendingReqs.delete(f.reqId);
          req.reject(new Error('invalid_meta'));
          break;
        }
        req.totalBytes = totalBytes;
        req.chunkCount = chunkCount;
        req.expectedCrc = expectedCrc;
        req.buffer = new Uint8Array(totalBytes);
        req.receivedMask = new Uint8Array(chunkCount);
        req.receivedChunks = 0;
        // Extend watchdog from first-byte (450ms) to full-transfer timeout (2600ms)
        clearTimeout(req.timer);
        req.timer = setTimeout(() => {
          if (this.pendingReqs.has(f.reqId)) {
            this.pendingReqs.delete(f.reqId);
            req.reject(new Error('p2p_complete_timeout'));
          }
        }, COMPLETE_TIMEOUT_MS);
        break;
      }
      case OP.PIECE: {
        const req = this.pendingReqs.get(f.reqId);
        if (!req || req.peerId !== peer.id || !req.buffer) break;
        const idx = f.arg0;
        if (idx >= req.chunkCount || req.receivedMask[idx]) break;
        const offset = idx * CHUNK_SIZE;
        if (offset + f.payload.byteLength > req.totalBytes) break;
        req.buffer.set(f.payload, offset);
        req.receivedMask[idx] = 1;
        req.receivedChunks++;

        if (req.receivedChunks === req.chunkCount) {
          clearTimeout(req.timer);
          this.pendingReqs.delete(f.reqId);
          const actualCrc = crc32(req.buffer);
          if (actualCrc !== req.expectedCrc) {
            req.reject(new Error('crc_mismatch'));
          } else {
            this.stats.p2pBytesIn += req.totalBytes;
            this.stats.p2pHits++;
            this.putCache(req.segKey, req.buffer);
            this.emitStats(false);
            req.resolve(req.buffer.buffer);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  async serveSegmentToPeer(peer, reqId, segKey) {
    const dc = peer.dc;
    if (!peer.open || !dc || dc.readyState !== 'open') return;
    const entry = this.getCache(segKey);
    if (!entry || peer.uploading >= 2) {
      try { dc.send(encodeFrame(OP.NOPE, reqId, 0)); } catch {}
      return;
    }

    peer.uploading++;
    try {
      const data = entry.data;
      const totalBytes = data.byteLength;
      const chunkCount = Math.ceil(totalBytes / CHUNK_SIZE);

      // Send META header first
      const metaPayload = new Uint8Array(8);
      const mdv = new DataView(metaPayload.buffer);
      mdv.setUint32(0, chunkCount, true);
      mdv.setUint32(4, entry.crc, true);
      dc.send(encodeFrame(OP.META, reqId, totalBytes, metaPayload));

      // Stream 16 KiB PIECE frames with SCTP backpressure control
      for (let i = 0; i < chunkCount; i++) {
        if (!peer.open || dc.readyState !== 'open') return;
        if (dc.bufferedAmount > DC_HIGH_WATER) {
          await new Promise((res) => {
            const onLow = () => {
              dc.removeEventListener('bufferedamountlow', onLow);
              clearTimeout(t);
              res();
            };
            const t = setTimeout(() => {
              dc.removeEventListener('bufferedamountlow', onLow);
              res();
            }, 300);
            dc.addEventListener('bufferedamountlow', onLow);
          });
        }
        if (!peer.open || dc.readyState !== 'open') return;
        const start = i * CHUNK_SIZE;
        const end = Math.min(totalBytes, start + CHUNK_SIZE);
        dc.send(encodeFrame(OP.PIECE, reqId, i, data.subarray(start, end)));
      }
      this.stats.p2pBytesOut += totalBytes;
      this.emitStats(false);
    } catch {
      // Peer disconnected mid-transfer — handled by receiver's HTTP fallback
    } finally {
      peer.uploading = Math.max(0, peer.uploading - 1);
    }
  }

  pickBestPeerForSegment(segKey) {
    let best = null;
    for (const peer of this.peers.values()) {
      if (!peer.open || !peer.dc || peer.dc.readyState !== 'open') continue;
      if (!peer.have.has(segKey)) continue;
      if (!best || peer.rttMs < best.rttMs) {
        best = peer;
      }
    }
    return best;
  }

  requestSegmentFromPeer(peer, segKey) {
    return new Promise((resolve, reject) => {
      if (!peer.open || !peer.dc || peer.dc.readyState !== 'open') {
        return reject(new Error('peer_not_open'));
      }
      const reqId = (this.nextReqId++) >>> 0 || 1;
      const timer = setTimeout(() => {
        if (this.pendingReqs.has(reqId)) {
          this.pendingReqs.delete(reqId);
          reject(new Error('p2p_first_byte_timeout'));
        }
      }, FIRST_BYTE_TIMEOUT_MS);

      this.pendingReqs.set(reqId, {
        segKey,
        peerId: peer.id,
        totalBytes: 0,
        chunkCount: 0,
        expectedCrc: 0,
        buffer: null,
        receivedMask: null,
        receivedChunks: 0,
        resolve,
        reject,
        timer
      });

      try {
        peer.dc.send(encodeFrame(OP.WANT, reqId, 0, textEnc.encode(segKey)));
      } catch (err) {
        clearTimeout(timer);
        this.pendingReqs.delete(reqId);
        reject(err);
      }
    });
  }

  getConnectedPeerCount() {
    let n = 0;
    for (const p of this.peers.values()) {
      if (p.open) n++;
    }
    return n;
  }

  getAverageRtt() {
    let sum = 0;
    let n = 0;
    for (const p of this.peers.values()) {
      if (p.open) {
        sum += p.rttMs;
        n++;
      }
    }
    return n ? Math.round(sum / n) : 0;
  }

  getStatsSnapshot() {
    const totalIn = this.stats.p2pBytesIn + this.stats.httpBytesIn;
    const ratio = totalIn > 0 ? Math.round((this.stats.p2pBytesIn / totalIn) * 100) : 0;
    return {
      enabled: this.enabled,
      peers: this.getConnectedPeerCount(),
      avgRttMs: this.getAverageRtt(),
      p2pBytesIn: this.stats.p2pBytesIn,
      p2pBytesOut: this.stats.p2pBytesOut,
      httpBytesIn: this.stats.httpBytesIn,
      p2pRatioPct: ratio,
      p2pHits: this.stats.p2pHits,
      cacheHits: this.stats.cacheHits,
      httpHits: this.stats.httpHits,
      cacheMb: Number((this.cacheBytes / (1024 * 1024)).toFixed(1))
    };
  }

  emitStats(force = false) {
    if (!this.onStatsCallback) return;
    const now = Date.now();
    if (!force && now - this.lastStatsEmitAt < 900) return;
    this.lastStatsEmitAt = now;
    try {
      this.onStatsCallback(this.getStatsSnapshot());
    } catch {}
  }

  // ================= HLS.JS CUSTOM FRAGMENT LOADER (ZERO-STALL HTTP FALLBACK) =================
  createHlsFragmentLoader(DefaultLoader) {
    const mesh = this;
    return class OuloMeshFragmentLoader {
      constructor(config) {
        this.inner = new DefaultLoader(config);
        this.aborted = false;
        this.stats = this.inner.stats || {};
        this.context = null;
      }

      destroy() {
        this.aborted = true;
        this.inner.destroy();
      }

      abort() {
        this.aborted = true;
        this.inner.abort();
      }

      load(context, config, callbacks) {
        this.context = context;
        this.aborted = false;

        // Only handle binary media fragments when P2P Mesh is active in a room
        const isBinaryFrag = context && context.responseType === 'arraybuffer';
        if (!mesh.enabled || !mesh.roomCode || !isBinaryFrag) {
          this.inner.load(context, config, callbacks);
          return;
        }

        const segKey = mesh.makeSegmentKey(context.url, context);
        const now = performance.now();

        const deliverArrayBuffer = (arrayBuf) => {
          if (this.aborted) return;
          const len = arrayBuf.byteLength;
          const done = performance.now();
          const stats = this.inner.stats || {};
          stats.aborted = false;
          stats.loaded = len;
          stats.total = len;
          stats.chunkCount = 1;
          stats.bwEstimate = len * 8 / Math.max(0.001, (done - now) / 1000);
          stats.loading = { start: now, first: now + 1, end: done };
          stats.parsing = { start: 0, end: 0 };
          stats.buffering = { start: 0, first: 0, end: 0 };
          this.stats = stats;
          callbacks.onSuccess({ url: context.url, data: arrayBuf }, stats, context, null);
        };

        const loadViaHttpAndSeed = () => {
          if (this.aborted) return;
          const wrappedCallbacks = {
            ...callbacks,
            onSuccess: (response, stats, ctx, networkDetails) => {
              if (response && response.data instanceof ArrayBuffer && response.data.byteLength > 0) {
                mesh.stats.httpBytesIn += response.data.byteLength;
                mesh.stats.httpHits++;
                mesh.putCache(segKey, response.data);
                mesh.emitStats(false);
              }
              callbacks.onSuccess(response, stats, ctx, networkDetails);
            }
          };
          this.inner.load(context, config, wrappedCallbacks);
        };

        // 1) Instant local LRU RAM cache hit (0ms!)
        const cached = mesh.getCache(segKey);
        if (cached) {
          mesh.stats.cacheHits++;
          const out = new Uint8Array(cached.size);
          out.set(cached.data);
          queueMicrotask(() => deliverArrayBuffer(out.buffer));
          return;
        }

        // 2) Try fastest connected peer that advertised HAVE(segKey)
        const bestPeer = mesh.pickBestPeerForSegment(segKey);
        if (!bestPeer) {
          loadViaHttpAndSeed();
          return;
        }

        mesh.requestSegmentFromPeer(bestPeer, segKey)
          .then((arrayBuf) => {
            if (this.aborted) return;
            deliverArrayBuffer(arrayBuf);
          })
          .catch(() => {
            // Instant, transparent fallback to HTTP — playback NEVER stalls!
            loadViaHttpAndSeed();
          });
      }
    };
  }
}

const singleton = new OuloMeshEngine();
export default singleton;
window.__ouloMesh = singleton;
