# PornHub -> M3U8 Converter (Node.js)

Независимый Node.js-конвертер (без внешних пакетов, требуется Node.js 18+), который извлекает прямые `.m3u8` (HLS) ссылки всех доступных качеств со страниц `pornhub.com`, `pornhubpremium.com` и `thumbzilla.com`.

## Структура

- `src/cli.js` — CLI и интерактивный режим с копированием в буфер обмена
- `src/extractor.js` — HTTP-клиент с CookieJar, резолвинг `/video/get_media` и раскрытие `master.m3u8`
- `src/html-parser.js` — извлечение `flashvars` и метаданных из HTML
- `src/m3u8-parser.js` — парсер `.m3u8` (master/media) с переносом query-подписей
- `src/url.js` — валидация и нормализация URL (`viewkey`, `/embed/...`)
- `src/clipboard.js` — копирование в буфер обмена (Windows / macOS / Linux)
- `src/index.js` — экспорт программного API
- `test/extractor.test.js` — автотесты (`node:test`)

## Использование

Перейди в папку `m3u8-converter`:

```powershell
cd m3u8-converter
```

**Интерактивный режим:**
```powershell
npm start
```

**Разовый запуск:**
```powershell
# Показать все качества и предложить скопировать нужное
node src/cli.js "https://www.pornhub.com/view_video.php?viewkey=..."

# Вывести конкретное качество
node src/cli.js "https://www.pornhub.com/view_video.php?viewkey=..." -q 1080

# Вывести и сразу скопировать лучшее качество в буфер
node src/cli.js "https://www.pornhub.com/view_video.php?viewkey=..." --best --copy

# Вывод в JSON
node src/cli.js "https://www.pornhub.com/view_video.php?viewkey=..." --json

# Передать cookies (например, для Premium)
node src/cli.js "https://www.pornhub.com/view_video.php?viewkey=..." --cookie "name=value"
```

## Использование как модуль в коде

```js
import { extractM3U8Links } from './src/index.js';

const { title, streams } = await extractM3U8Links('https://www.pornhub.com/view_video.php?viewkey=...');
console.log(title, streams);
```

## Тесты

```powershell
npm test
```
