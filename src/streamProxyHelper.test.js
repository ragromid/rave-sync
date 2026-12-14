'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const helper = require('./streamProxyHelper');

test('isSegmentEligibleForDirect allows clean HTTPS segments and blocks unsafe/mandatory-proxy URLs', () => {
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/seg_001.ts'), true);
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/seg_001.m4s?token=abc'), true);
  assert.equal(helper.isSegmentEligibleForDirect('http://cdn.example.com/hls/seg_001.ts'), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/sub.m3u8'), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/enc.key'), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/seg.ts?srcIp=1.2.3.4'), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://s1.okcdn.ru/video/seg.ts'), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://cdn.example.com/hls/seg.ts', { 'X-Oulo-Sp': '123' }), false);
  assert.equal(helper.isSegmentEligibleForDirect('https://user:pass@cdn.example.com/seg.ts'), false);
});

test('extractFirstEligibleSegmentUrl ignores master playlists and finds first media segment', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
1080p/index.m3u8`;
  assert.equal(helper.extractFirstEligibleSegmentUrl(master, 'https://cdn.example.com/master.m3u8'), '');

  const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=AES-128,URI="key.key"
#EXTINF:6.0,
seg_001.ts
#EXTINF:6.0,
seg_002.ts`;
  assert.equal(
    helper.extractFirstEligibleSegmentUrl(media, 'https://cdn.example.com/video/index.m3u8?tk=99', {}, true),
    'https://cdn.example.com/video/seg_001.ts?tk=99'
  );
});

test('rewriteM3u8Playlist emits direct CDN URLs when directAllowed=true while keeping keys proxied', () => {
  const media = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=AES-128,URI="secret.key"
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.0,
chunk_001.ts
#EXTINF:6.0,
chunk_002.ts`;

  const out = helper.rewriteM3u8Playlist({
    text: media,
    finalTargetUrl: 'https://cdn.example.com/hls/1080p/index.m3u8',
    rawHeadersParam: '',
    customHeaders: {},
    signLocalFn: (u) => `sig_${u.length}`,
    directAllowed: true,
    forceProxySegments: false,
    workers: [],
    workerSecret: ''
  });

  assert.equal(out.segMode, 'direct');
  assert.equal(out.counts.direct, 3); // init.mp4 + 2 .ts chunks
  assert.equal(out.counts.local, 1);  // secret.key stays proxied
  assert.match(out.rewritten, /#EXT-X-KEY:METHOD=AES-128,URI="\/api\/stream-proxy\?/);
  assert.match(out.rewritten, /#EXT-X-MAP:URI="https:\/\/cdn\.example\.com\/hls\/1080p\/init\.mp4"/);
  assert.match(out.rewritten, /\nhttps:\/\/cdn\.example\.com\/hls\/1080p\/chunk_001\.ts\n/);
  assert.match(out.rewritten, /\nhttps:\/\/cdn\.example\.com\/hls\/1080p\/chunk_002\.ts$/);
});

test('rewriteM3u8Playlist routes segments to multi-worker pool with valid HMAC signatures when not direct', async () => {
  const workers = helper.parseStreamProxyWorkers(
    'https://w1.example.workers.dev/, https://w2.example.workers.dev/api/stream-proxy, invalid-url'
  );
  assert.deepEqual(workers, [
    'https://w1.example.workers.dev',
    'https://w2.example.workers.dev/api/stream-proxy'
  ]);

  const secret = 'test-shared-worker-secret-123456';
  const media = `#EXTM3U
#EXTINF:6.0,
seg_1.ts
#EXTINF:6.0,
seg_2.ts
#EXTINF:6.0,
seg_3.ts
#EXTINF:6.0,
seg_4.ts`;

  const out = helper.rewriteM3u8Playlist({
    text: media,
    finalTargetUrl: 'https://locked.example.com/hls/index.m3u8',
    rawHeadersParam: '{"Referer":"https://locked.example.com/"}',
    customHeaders: { Referer: 'https://locked.example.com/' },
    signLocalFn: (u, h) => helper.signProxyUrlWithSecret(u, h, secret),
    directAllowed: false,
    forceProxySegments: false,
    workers,
    workerSecret: secret
  });

  assert.equal(out.segMode, 'workers');
  assert.equal(out.counts.workers, 4);

  // Verify Web Crypto HMAC parity (identical to scripts/cf-stream-proxy-worker.js)
  const segLines = out.rewritten.split('\n').filter(l => l.startsWith('https://'));
  assert.equal(segLines.length, 4);
  for (const line of segLines) {
    const u = new URL(line);
    const rawTarget = u.searchParams.get('url');
    const hdrs = u.searchParams.get('headers') || '';
    const sig = u.searchParams.get('sig');
    const enc = new TextEncoder();
    const key = await webcrypto.subtle.importKey(
      'raw',
      enc.encode(`${secret}:stream-proxy`),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const mac = await webcrypto.subtle.sign('HMAC', key, enc.encode(`${rawTarget}|${hdrs}`));
    const expected = Buffer.from(mac).toString('base64url').slice(0, 24);
    assert.equal(sig, expected);
  }
});

test('rewriteM3u8Playlist propagates seg=proxy in master playlist when forceProxySegments=true', () => {
  const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080
1080p.m3u8`;
  const out = helper.rewriteM3u8Playlist({
    text: master,
    finalTargetUrl: 'https://cdn.example.com/master.m3u8',
    signLocalFn: () => 'abc123',
    directAllowed: true,
    forceProxySegments: true
  });
  assert.equal(out.segMode, 'master-proxy');
  assert.match(out.rewritten, /seg=proxy/);
});

test('createDirectCorsProber caches per origin, falls back from HEAD 405 to GET Range, and dedups inflight', async () => {
  const prober = helper.createDirectCorsProber({ ttlMs: 60000, timeoutMs: 1000 });
  let calls = 0;
  const mockFetch = async (_url, opts) => {
    calls++;
    if (opts.method === 'HEAD') {
      return { response: { status: 405, headers: new Headers() } };
    }
    return {
      response: {
        status: 206,
        headers: new Headers({ 'access-control-allow-origin': '*' })
      }
    };
  };

  const [r1, r2] = await Promise.all([
    prober.probe('https://cdn1.example.com/a.ts', 'https://oulo.duckdns.org', mockFetch),
    prober.probe('https://cdn1.example.com/b.ts', 'https://oulo.duckdns.org', mockFetch)
  ]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(calls, 2); // 1 HEAD + 1 GET Range, deduped across both concurrent callers

  // Third call hits cache -> 0 new fetch calls
  const r3 = await prober.probe('https://cdn1.example.com/c.ts', 'https://oulo.duckdns.org', mockFetch);
  assert.equal(r3, true);
  assert.equal(calls, 2);

  // Origin without ACAO returns false
  const blockedFetch = async () => ({ response: { status: 200, headers: new Headers() } });
  const r4 = await prober.probe('https://strict.example.com/a.ts', 'https://oulo.duckdns.org', blockedFetch);
  assert.equal(r4, false);
});

test('SegmentMicroCache enforces maxBytes LRU eviction and maxItemBytes limit', () => {
  const cache = new helper.SegmentMicroCache({ maxBytes: 100, maxItemBytes: 60, ttlMs: 5000 });
  assert.equal(cache.set('tooBig', { status: 200, contentType: 'video/mp2t', body: Buffer.alloc(61) }), false);
  assert.equal(cache.set('k1', { status: 200, contentType: 'video/mp2t', body: Buffer.alloc(50, 1) }), true);
  assert.equal(cache.set('k2', { status: 200, contentType: 'video/mp2t', body: Buffer.alloc(50, 2) }), true);
  assert.equal(cache.stats().totalBytes, 100);

  // Touch k1 so k2 becomes LRU
  assert.ok(cache.get('k1'));
  // Adding k3 (40B) must evict k2 (not k1)
  assert.equal(cache.set('k3', { status: 200, contentType: 'video/mp2t', body: Buffer.alloc(40, 3) }), true);
  assert.ok(cache.get('k1'));
  assert.equal(cache.get('k2'), null);
  assert.ok(cache.get('k3'));
  assert.equal(cache.stats().totalBytes, 90);
});

test('isMediaEligibleForWorker & selectWorkerUrlForMedia offload MP4/TS while keeping playlists, subs, and IP-bound links local', () => {
  const workers = ['https://w1.example.workers.dev', 'https://w2.example.workers.dev'];
  const secret = 'worker-secret-test-999';

  // Eligible: HDRezka MP4 and HLS .ts
  assert.equal(helper.isMediaEligibleForWorker('https://stream.voidboost.cc/1/2/3/1080.mp4'), true);
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/seg_01.ts'), true);
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/stream/raw', {}, { treatAsBinary: true }), true);

  // Ineligible: playlists, subtitles, keys, IP-bound srcIp, dynamic X-Oulo-Sp, credentials
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/index.m3u8'), false);
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/sub.vtt'), false);
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/video.mp4', { 'X-Oulo-Sub': '1' }), false);
  assert.equal(helper.isMediaEligibleForWorker('https://cdn.example.com/video.mp4', { 'X-Oulo-Sp': 'proof' }), false);
  assert.equal(helper.isMediaEligibleForWorker('https://s1.okcdn.ru/video.mp4?srcIp=1.2.3.4'), false);
  assert.equal(helper.isMediaEligibleForWorker('https://user:pass@cdn.example.com/video.mp4'), false);

  const selected = helper.selectWorkerUrlForMedia({
    rawUrl: 'https://stream.voidboost.cc/1/2/3/1080.mp4',
    rawHeadersParam: '{"Referer":"https://hdrezka.me/"}',
    customHeaders: { Referer: 'https://hdrezka.me/' },
    workers,
    workerSecret: secret
  });
  assert.match(selected, /^https:\/\/w[12]\.example\.workers\.dev\/?\?url=/);
  const parsed = new URL(selected);
  assert.equal(parsed.searchParams.get('url'), 'https://stream.voidboost.cc/1/2/3/1080.mp4');
  assert.equal(
    parsed.searchParams.get('sig'),
    helper.signProxyUrlWithSecret(
      'https://stream.voidboost.cc/1/2/3/1080.mp4',
      '{"Referer":"https://hdrezka.me/"}',
      secret
    )
  );

  // forceLocal=true suppresses worker selection
  assert.equal(
    helper.selectWorkerUrlForMedia({
      rawUrl: 'https://stream.voidboost.cc/1/2/3/1080.mp4',
      workers,
      workerSecret: secret,
      forceLocal: true
    }),
    ''
  );

  // rewriteM3u8Playlist keeps srcIp= segments local even when workers are configured
  const out = helper.rewriteM3u8Playlist({
    text: '#EXTM3U\n#EXTINF:6.0,\nhttps://s1.okcdn.ru/seg_1.ts?srcIp=1.2.3.4\n',
    finalTargetUrl: 'https://s1.okcdn.ru/master.m3u8',
    signLocalFn: () => 'local_sig',
    directAllowed: false,
    workers,
    workerSecret: secret
  });
  assert.equal(out.segMode, 'proxy');
  assert.equal(out.counts.workers, 0);
  assert.equal(out.counts.local, 1);
});

test('cf-stream-proxy-worker.js verifies /health, HMAC sig, SSRF redirect blocking, and MP4 Range streaming', async () => {
  const path = require('node:path');
  const { pathToFileURL } = require('node:url');
  const workerMod = await import(pathToFileURL(path.resolve(__dirname, '../scripts/cf-stream-proxy-worker.js')).href);
  const worker = workerMod.default;
  const secret = 'cf-worker-unit-test-secret';
  const env = { STREAM_PROXY_SECRET: secret };

  // 1. /health probe
  const healthRes = await worker.fetch(new Request('https://oulo.workers.dev/health'), env);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  // 2. Reject invalid signature
  const badSigRes = await worker.fetch(
    new Request('https://oulo.workers.dev/?url=https%3A%2F%2Fcdn.example.com%2Fmovie.mp4&sig=wrong'),
    env
  );
  assert.equal(badSigRes.status, 403);

  // 3. Reject private/metadata target even with valid signature
  const metaUrl = 'http://169.254.169.254/latest/meta-data/';
  const metaSig = helper.signProxyUrlWithSecret(metaUrl, '', secret);
  const ssrfRes = await worker.fetch(
    new Request(`https://oulo.workers.dev/?url=${encodeURIComponent(metaUrl)}&sig=${metaSig}`),
    env
  );
  assert.equal(ssrfRes.status, 403);

  // 4. Mock global fetch to verify Range forwarding AND redirect SSRF blocking
  const origFetch = globalThis.fetch;
  try {
    let seenHeaders = null;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes('evil-redirect.example.com')) {
        return new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:3000/api/admin/session' } });
      }
      seenHeaders = init.headers;
      return new Response('MP4_CHUNK_BYTES', {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 0-14/1000',
          'Content-Length': '15'
        }
      });
    };

    // 4a. Redirect to loopback must be blocked (403)
    const redirUrl = 'https://evil-redirect.example.com/movie.mp4';
    const redirSig = helper.signProxyUrlWithSecret(redirUrl, '', secret);
    const blockedRedir = await worker.fetch(
      new Request(`https://oulo.workers.dev/?url=${encodeURIComponent(redirUrl)}&sig=${redirSig}`),
      env
    );
    assert.equal(blockedRedir.status, 403);

    // 4b. Valid MP4 Range request streams 206 + CORS + X-Oulo-Worker
    const mp4Url = 'https://stream.voidboost.cc/movie/1080.mp4';
    const hdrs = '{"Referer":"https://hdrezka.me/","X-Secret":"blocked"}';
    const mp4Sig = helper.signProxyUrlWithSecret(mp4Url, hdrs, secret);
    const okRes = await worker.fetch(
      new Request(
        `https://oulo.workers.dev/?url=${encodeURIComponent(mp4Url)}&headers=${encodeURIComponent(hdrs)}&sig=${mp4Sig}`,
        { headers: { Range: 'bytes=0-14' } }
      ),
      env
    );
    assert.equal(okRes.status, 206);
    assert.equal(okRes.headers.get('x-oulo-worker'), '1');
    assert.equal(okRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(okRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(await okRes.text(), 'MP4_CHUNK_BYTES');
    assert.equal(seenHeaders.get('referer'), 'https://hdrezka.me/');
    assert.equal(seenHeaders.get('range'), 'bytes=0-14');
    assert.equal(seenHeaders.get('x-secret'), null); // stripped by allowlist
  } finally {
    globalThis.fetch = origFetch;
  }
});
