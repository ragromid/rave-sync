import { unescapeExtractedUrl } from './url.js';

/**
 * Безопасное извлечение JSON-объекта с балансировкой фигурных скобок
 * начиная с позиции открывающей `{`.
 */
function extractBalancedJsonObject(text, startIndex) {
  let depth = 0;
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        inString = false;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }

  return null;
}

/**
 * Извлекает объект flashvars и метаданные видео со страницы HTML.
 */
export function extractFlashvarsFromHtml(html) {
  const result = {
    flashvars: null,
    title: null,
    duration: null,
    fallbackGetMediaUrls: [],
    fallbackM3U8Urls: [],
  };

  // 1. Поиск var flashvars_<id> = { ... };
  const flashvarsRe = /(?:var\s+|window\.)?flashvars_\d+\s*=\s*\{/g;
  let m;
  while ((m = flashvarsRe.exec(html)) !== null) {
    const braceStart = m.index + m[0].length - 1;
    const jsonSlice = extractBalancedJsonObject(html, braceStart);
    if (!jsonSlice) continue;
    try {
      const parsed = JSON.parse(jsonSlice);
      if (parsed && typeof parsed === 'object') {
        result.flashvars = parsed;
        if (parsed.video_title) result.title = String(parsed.video_title).trim();
        const dur = parseInt(parsed.video_duration || parsed.videoDuration, 10);
        if (Number.isFinite(dur) && dur > 0) result.duration = dur;
        if (Array.isArray(parsed.mediaDefinitions) && parsed.mediaDefinitions.length > 0) {
          break;
        }
      }
    } catch {
      // продолжаем искать следующее совпадение
    }
  }

  // 2. Заголовок из og:title / <title>, если не было в flashvars
  if (!result.title) {
    const ogTitle =
      html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
      html.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:title["']/i) ||
      html.match(/<title>([^<]+)<\/title>/i);
    if (ogTitle) {
      result.title = ogTitle[1]
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, "'")
        .replace(/\s*-\s*Pornhub\.com\s*$/i, '')
        .trim();
    }
  }

  // 3. Резервный поиск URL /video/get_media и .m3u8 прямо в HTML
  const getMediaRe = /https?:\\?\/\\?\/[^"'\s<>]*\/video\/get_media\?[^"'\s<>]+/gi;
  for (const match of html.matchAll(getMediaRe)) {
    const u = unescapeExtractedUrl(match[0]);
    if (u && !result.fallbackGetMediaUrls.includes(u)) {
      result.fallbackGetMediaUrls.push(u);
    }
  }

  const m3u8Re = /https?:\\?\/\\?\/[^"'\s<>]*\.m3u8(?:\?[^"'\s<>]*)?/gi;
  for (const match of html.matchAll(m3u8Re)) {
    const u = unescapeExtractedUrl(match[0]);
    if (u && !result.fallbackM3U8Urls.includes(u)) {
      result.fallbackM3U8Urls.push(u);
    }
  }

  return result;
}
