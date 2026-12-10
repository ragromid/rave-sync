/**
 * Резолвит относительную ссылку внутри M3U8 и переносит query-подпись
 * (ttl, ipa, hash и т.д.) от родительского плейлиста, если у дочерней её нет.
 */
export function resolveSignedM3U8Url(baseUrl, relativeOrAbsoluteUrl) {
  const candidate = String(relativeOrAbsoluteUrl || '').trim();
  if (!candidate) return candidate;
  try {
    const base = new URL(baseUrl);
    const resolved = new URL(candidate, base);
    if (!resolved.search && !candidate.includes('?') && base.search) {
      resolved.search = base.search;
    }
    return resolved.toString();
  } catch {
    return candidate;
  }
}

/**
 * Парсинг атрибутов строки #EXT-X-STREAM-INF:...
 */
function parseM3U8Attributes(attrString) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))/g;
  let match;
  while ((match = re.exec(attrString)) !== null) {
    attrs[match[1]] = match[2] !== undefined ? match[2] : match[3];
  }
  return attrs;
}

/**
 * Разбирает текст .m3u8 плейлиста (master или media).
 */
export function parseM3U8(content, baseUrl) {
  const lines = String(content || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const hasStreamInf = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:'));
  const hasExtInf = lines.some((l) => l.startsWith('#EXTINF:'));

  if (hasStreamInf) {
    const variants = [];
    let pending = null;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseM3U8Attributes(line.slice(18));
        let width = null;
        let height = null;
        if (attrs.RESOLUTION && attrs.RESOLUTION.includes('x')) {
          const [w, h] = attrs.RESOLUTION.split('x').map((v) => parseInt(v, 10));
          if (Number.isFinite(w) && w > 0) width = w;
          if (Number.isFinite(h) && h > 0) height = h;
        }
        const bandwidth = attrs.BANDWIDTH ? parseInt(attrs.BANDWIDTH, 10) : null;
        const fps = attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : null;

        pending = {
          width,
          height,
          quality: height
            ? `${height}p`
            : bandwidth
              ? `${Math.round(bandwidth / 1000)}k`
              : 'unknown',
          bandwidth: Number.isFinite(bandwidth) ? bandwidth : null,
          bitrateKbps: Number.isFinite(bandwidth) ? Math.round(bandwidth / 1000) : null,
          fps: Number.isFinite(fps) ? fps : null,
          codecs: attrs.CODECS || null,
        };
      } else if (!line.startsWith('#') && pending) {
        variants.push({
          ...pending,
          type: 'media',
          url: resolveSignedM3U8Url(baseUrl, line),
        });
        pending = null;
      }
    }

    return {
      kind: 'master',
      variants,
    };
  }

  if (hasExtInf) {
    let segmentCount = 0;
    let totalDuration = 0;
    let pendingDur = 0;

    for (const line of lines) {
      if (line.startsWith('#EXTINF:')) {
        const m = line.match(/#EXTINF:([\d.]+)/);
        pendingDur = m ? parseFloat(m[1]) : 0;
      } else if (!line.startsWith('#')) {
        segmentCount += 1;
        if (Number.isFinite(pendingDur)) totalDuration += pendingDur;
        pendingDur = 0;
      }
    }

    return {
      kind: 'media',
      segmentCount,
      duration: totalDuration > 0 ? Math.round(totalDuration) : null,
      variants: [],
    };
  }

  return {
    kind: 'unknown',
    variants: [],
  };
}
