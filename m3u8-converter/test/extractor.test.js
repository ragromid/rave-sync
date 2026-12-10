import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeVideoUrl,
  resolveSignedM3U8Url,
  parseM3U8,
  extractFlashvarsFromHtml,
  extractM3U8Links,
} from '../src/index.js';

describe('url helpers', () => {
  it('normalizes bare viewkey and embed URLs', () => {
    assert.equal(
      normalizeVideoUrl('ph5f1234567890'),
      'https://www.pornhub.com/view_video.php?viewkey=ph5f1234567890'
    );
    assert.equal(
      normalizeVideoUrl('https://www.pornhub.com/embed/65abc123def'),
      'https://www.pornhub.com/view_video.php?viewkey=65abc123def'
    );
  });

  it('rejects unsupported domains', () => {
    assert.throws(
      () => normalizeVideoUrl('https://example.com/video'),
      /Неподдерживаемый домен/
    );
  });
});

describe('m3u8 parser', () => {
  it('preserves signed query params on relative URLs', () => {
    assert.equal(
      resolveSignedM3U8Url(
        'https://cv-h.phncdn.com/hls/videos/master.m3u8?ttl=12345&hash=xyz',
        'index-f1-v1-a1.m3u8'
      ),
      'https://cv-h.phncdn.com/hls/videos/index-f1-v1-a1.m3u8?ttl=12345&hash=xyz'
    );
  });

  it('parses master playlists into variants', () => {
    const content = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.640028,mp4a.40.2"',
      'index-1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2100000,RESOLUTION=1280x720',
      'index-720.m3u8',
    ].join('\n');

    const parsed = parseM3U8(content, 'https://cv-h.phncdn.com/hls/master.m3u8?ttl=99');
    assert.equal(parsed.kind, 'master');
    assert.equal(parsed.variants.length, 2);
    assert.equal(parsed.variants[0].quality, '1080p');
    assert.equal(parsed.variants[0].fps, 60);
    assert.equal(
      parsed.variants[0].url,
      'https://cv-h.phncdn.com/hls/index-1080.m3u8?ttl=99'
    );
  });
});

describe('html parser & full extractor', () => {
  it('extracts balanced flashvars JSON even with braces inside strings', () => {
    const html = `
      <script>
        var flashvars_111 = {"video_title": "Test {braces}", "video_duration": 90, "mediaDefinitions": []};
      </script>
    `;
    const parsed = extractFlashvarsFromHtml(html);
    assert.equal(parsed.title, 'Test {braces}');
    assert.equal(parsed.duration, 90);
    assert.ok(Array.isArray(parsed.flashvars.mediaDefinitions));
  });

  it('extracts only .m3u8 qualities, expands master playlist, and forwards cookies', async () => {
    const mockFetch = async (url, init = {}) => {
      if (url.includes('/view_video.php')) {
        const html = `
          <html><head><title>Sample - Pornhub.com</title></head><body>
          <script>
            var flashvars_987654 = {
              "video_title": "Demo Video {braces} test",
              "video_duration": 245,
              "mediaDefinitions": [
                { "format": "mp4", "videoUrl": "https://www.pornhub.com/video/get_media?s=1", "quality": [] },
                { "format": "hls", "videoUrl": "https://cv-h.phncdn.com/hls/master.m3u8?ttl=999&hash=abc", "quality": [1080, 720, 480] }
              ]
            };
          </script></body></html>`;
        return new Response(html, {
          status: 200,
          headers: {
            'content-type': 'text/html',
            'set-cookie': 'sess=token123; Path=/; HttpOnly',
          },
        });
      }

      if (url.includes('/video/get_media')) {
        assert.ok(init.headers.Cookie.includes('sess=token123'));
        return new Response(
          JSON.stringify([
            { format: 'mp4', quality: '1080', videoUrl: 'https://ev.phncdn.com/video_1080.mp4' },
            {
              format: 'hls',
              quality: '240',
              videoUrl: 'https://cv-h.phncdn.com/hls/index-240.m3u8?ttl=999&hash=abc',
            },
          ]),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('master.m3u8')) {
        return new Response(
          [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=60.000',
            'index-1080.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=2100000,RESOLUTION=1280x720',
            'index-720.m3u8',
            '#EXT-X-STREAM-INF:BANDWIDTH=950000,RESOLUTION=854x480',
            'index-480.m3u8',
          ].join('\n'),
          { status: 200 }
        );
      }

      if (url.includes('index-240.m3u8')) {
        return new Response(
          ['#EXTM3U', '#EXTINF:4.0,', 'seg-1.ts', '#EXTINF:4.0,', 'seg-2.ts'].join('\n'),
          { status: 200 }
        );
      }

      return new Response('Not found', { status: 404 });
    };

    const result = await extractM3U8Links(
      'https://www.pornhub.com/view_video.php?viewkey=phTest123',
      { fetchImpl: mockFetch }
    );

    assert.equal(result.id, 'phTest123');
    assert.equal(result.title, 'Demo Video {braces} test');
    assert.equal(result.duration, 245);
    assert.deepEqual(
      result.streams.map((s) => s.quality),
      ['1080p', '720p', '480p', '240p', 'master (auto)']
    );
    assert.equal(
      result.streams[0].url,
      'https://cv-h.phncdn.com/hls/index-1080.m3u8?ttl=999&hash=abc'
    );
    assert.equal(result.streams[3].segmentCount, 2);
    assert.ok(result.streams.every((s) => s.url.includes('.m3u8')));
  });
});
