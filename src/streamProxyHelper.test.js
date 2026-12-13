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
