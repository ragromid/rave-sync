const SUPPORTED_HOST_RE =
  /(^|\.)(pornhub|pornhubpremium|thumbzilla)\.(com|net|org)$/i;

/**
 * Нормализация входной ссылки (или голого viewkey) в канонический URL видео.
 */
export function normalizeVideoUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) {
    throw new Error('Пустая ссылка.');
  }

  // Если вставили просто viewkey (например, ph5f... или 65a...)
  if (/^[a-zA-Z0-9_-]{8,32}$/.test(raw) && !raw.includes('.')) {
    return `https://www.pornhub.com/view_video.php?viewkey=${raw}`;
  }

  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch {
    throw new Error(`Некорректный URL: ${raw}`);
  }

  if (!SUPPORTED_HOST_RE.test(parsed.hostname)) {
    throw new Error(
      `Неподдерживаемый домен: ${parsed.hostname}. Ожидается pornhub.com, pornhubpremium.com или thumbzilla.com.`
    );
  }

  // Поддержка /embed/<viewkey> -> /view_video.php?viewkey=<viewkey>
  const embedMatch = parsed.pathname.match(/^\/embed\/([a-zA-Z0-9_-]+)/);
  if (embedMatch) {
    return `${parsed.origin}/view_video.php?viewkey=${embedMatch[1]}`;
  }

  return parsed.toString();
}

/**
 * Декодирует экранированные URL из HTML/JS-строк.
 */
export function unescapeExtractedUrl(url) {
  return String(url || '')
    .replace(/\\\//g, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/&amp;/g, '&')
    .trim();
}
