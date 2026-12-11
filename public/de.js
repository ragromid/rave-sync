(function () {
  'use strict';

  var IS_DE = /^\/de(\/|$)/i.test(window.location.pathname || '/');
  if (!IS_DE) return;

  window.__OULO_LANG__ = 'de';
  window.__OULO_LANG_PREFIX__ = '/de';
  document.documentElement.lang = 'de';
  document.title = 'oulo — zusammen schauen';

  var DE_EXACT = {
    'oulo — совместный просмотр': 'oulo — zusammen schauen',
    'В комнату': 'Zum Raum',
    'Войти': 'Anmelden',
    'Войти →': 'Beitreten →',
    'Включить уведомления oulo?': 'oulo-Benachrichtigungen aktivieren?',
    'Получайте мгновенные уведомления о сообщениях друзей, фото и приглашениях в комнаты': 'Erhalte Sofortbenachrichtigungen zu Nachrichten, Fotos und Raumeinladungen',
    'Разрешить': 'Erlauben',
    'Позже': 'Später',
    'Каталог': 'Entdecken',
    'Комнаты': 'Räume',
    'Друзья': 'Freunde',
    'Моё': 'Meine Liste',
    'Фильм': 'Film',
    'Сериал': 'Serie',
    'Загрузка...': 'Lädt...',
    'Смотреть вместе': 'Zusammen schauen',
    'Сейчас смотрят': 'Wird gerade geschaut',
    'Все комнаты →': 'Alle Räume →',
    'В тренде': 'Im Trend',
    'Фильмы': 'Filme',
    'Сериалы': 'Serien',
    'Турецкие': 'Türkische Serien',
    'Аниме': 'Anime',
    'Мультфильмы': 'Animation',
    'Топ фильмов': 'Top-Filme',
    'Топ сериалов': 'Top-Serien',
    'Скоро': 'Demnächst',
    'Показать ещё': 'Mehr anzeigen',
    'По коду': 'Mit Code',
    'Своя ссылка': 'Eigener Link',
    '+ Создать комнату': '+ Raum erstellen',
    'Друзья и чаты': 'Freunde & Chats',
    'Найти': 'Suchen',
    'Входящие заявки': 'Eingehende Anfragen',
    'Мои друзья': 'Meine Freunde',
    'Личный чат с друзьями': 'Privater Chat mit Freunden',
    'Выберите друга слева, чтобы написать сообщение или позвать в комнату': 'Wähle links einen Freund aus, um zu schreiben oder in einen Raum einzuladen',
    'Друг': 'Freund',
    'В сети': 'Online',
    'Не в сети': 'Offline',
    '▶️ Войти к другу': '▶️ Raum beitreten',
    '🍿 Позвать': '🍿 Einladen',
    'Закладки': 'Merkliste',
    'История': 'Verlauf',
    'Комната': 'Raum',
    'Публичная': 'Öffentlich',
    'Приватная': 'Privat',
    'Выберите фильм или источник': 'Film oder Quelle wählen',
    'Выберите фильм из каталога или источник ниже': 'Wähle einen Film aus dem Katalog oder eine Quelle unten',
    'Каталог фильмов': 'Filmkatalog',
    'Вставить ссылку': 'Link einfügen',
    'Синхронизация...': 'Synchronisiere...',
    'Ждём подгрузку у участника...': 'Warte auf Pufferung eines Teilnehmers...',
    'Следующая серия через 10с': 'Nächste Folge in 10s',
    'Далее': 'Weiter',
    '🔇 Нажмите, чтобы включить звук': '🔇 Klicken, um Ton einzuschalten',
    'СЕАНС В ЗАЛЕ': 'KINOVORSTELLUNG',
    'Воспроизведение': 'Wiedergabe',
    'Пауза': 'Pause',
    '10с': '10s',
    'Озвучка': 'Tonspur',
    'Озвучка и серии': 'Tonspur & Folgen',
    'Субтитры': 'Untertitel',
    'Субтитры (C)': 'Untertitel (C)',
    'Субтитры выключены': 'Untertitel aus',
    'Извлекаем поток видео...': 'Videostream wird geladen...',
    'Источник': 'Quelle',
    'Качество': 'Qualität',
    'Сезон': 'Staffel',
    'Серии': 'Folgen',
    'Чат': 'Chat',
    'Зрители': 'Zuschauer',
    'Синхр.': 'Sync',
    'Прокси: Авто': 'Proxy: Auto',
    'Прокси: Вкл': 'Proxy: Ein',
    'Прокси: Выкл': 'Proxy: Aus',
    'Позвать': 'Einladen',
    'В комнате (': 'Im Raum (',
    'Очередь (': 'Warteschlange (',
    '+ Добавить': '+ Hinzufügen',
    'Назад': 'Zurück',
    'Название': 'Titel',
    'Читать полностью': 'Mehr lesen',
    'Свернуть': 'Weniger anzeigen',
    'Описание скоро появится.': 'Beschreibung folgt bald.',
    'Включить в этой комнате': 'In diesem Raum abspielen',
    'Смотреть фильм': 'Film ansehen',
    'Смотреть сериал': 'Serie ansehen',
    'В очередь': 'In Warteschlange',
    'В закладки': 'Auf Merkliste',
    'В закладках': 'Auf Merkliste ✓',
    '★ Скоро': '★ Demnächst',
    '★ Новинка': '★ Neu',
    'Скоро выйдет': 'Demnächst im Kino',
    'Недоступно': 'Nicht verfügbar',
    'Вход': 'Anmeldung',
    'Регистрация': 'Registrierung',
    'Логин': 'Benutzername',
    'Имя в профиле': 'Anzeigename',
    'Пароль': 'Passwort',
    'Аватар': 'Avatar',
    'Профиль': 'Profil',
    'Аккаунт': 'Konto',
    'Настройки': 'Einstellungen',
    'Сменить фото': 'Foto ändern',
    'Удалить': 'Löschen',
    'Просмотрено': 'Gesehen',
    '0 мин': '0 Min.',
    'Время': 'Zeit',
    'Имя': 'Name',
    'О себе': 'Über mich',
    'Цвет': 'Farbe',
    'Иконка (без фото)': 'Symbol (ohne Foto)',
    'Сохранить': 'Speichern',
    'Выйти': 'Abmelden',
    'Уведомления и чат': 'Benachrichtigungen & Chat',
    'Push-уведомления': 'Push-Benachrichtigungen',
    'Оповещения в браузере': 'Browser-Benachrichtigungen',
    'Проверить': 'Testen',
    'Звук сообщений': 'Nachrichtenton',
    'Сигнал при новых сообщениях': 'Ton bei neuen Nachrichten',
    'Всплывающие баннеры': 'Banner-Benachrichtigungen',
    'Уведомления сверху экрана': 'Benachrichtigungen oben anzeigen',
    'Видео и плеер': 'Video & Player',
    'Режим прокси': 'Proxy-Modus',
    'Обход блокировок видеопотока': 'Stream-Sperren umgehen',
    'Авто': 'Auto',
    'Через прокси': 'Über Proxy',
    'Напрямую': 'Direkt',
    'Автосинхронизация': 'Auto-Sync',
    'Подстройка таймкода под комнату': 'Zeitcode mit Raum abgleichen',
    'Усиление громкости': 'Lautstärke-Boost',
    'Локально на этом устройстве': 'Nur auf diesem Gerät',
    'Кэш просмотра': 'Wiedergabe-Cache',
    'Сбросить сохранённые таймкоды': 'Gespeicherte Zeitcodes löschen',
    'Очистить': 'Leeren',
    'Телевизор (Media Station X)': 'Fernseher (Media Station X)',
    'Режим Smart TV': 'Smart-TV-Modus',
    'Крупная сетка и управление пультом': 'Großes Raster & Fernbedienung',
    'Адрес для Media Station X': 'Media Station X Adresse',
    'Копировать': 'Kopieren',
    'Своя ссылка на видео': 'Eigener Videolink',
    'Поддерживаются ссылки YouTube, прямые потоки HLS (.m3u8) и видео (.mp4)': 'Unterstützt YouTube-Links, direkte HLS- (.m3u8) und MP4-Streams',
    'Название (необязательно)': 'Titel (optional)',
    'URL видео': 'Video-URL',
    'Запустить просмотр': 'Wiedergabe starten',
    'Войти по коду комнаты': 'Per Raumcode beitreten',
    'Код комнаты': 'Raumcode',
    'Войти в комнату': 'Raum beitreten',
    'Создать комнату': 'Raum erstellen',
    'Название комнаты': 'Raumname',
    'Доступ': 'Sichtbarkeit',
    'Управление плеером': 'Player-Steuerung',
    'Все зрители': 'Alle Zuschauer',
    'Только создатель': 'Nur Ersteller',
    'Видео по ссылке / PornHub → M3U8 (необязательно)': 'Videolink / PornHub → M3U8 (optional)',
    'Копировать .m3u8': '.m3u8 kopieren',
    'Извлекаем .m3u8 качества...': '.m3u8-Qualitäten werden geladen...',
    'Конвертация в .m3u8...': 'Konvertiere zu .m3u8...',
    'Создать и войти': 'Erstellen & Beitreten',
    'Настройки комнаты': 'Raumeinstellungen',
    'Связь и друзья': 'Sprache & Freunde',
    'Пригласить друзей': 'Freunde einladen',
    'Отправить уведомление друзьям': 'Einladung an Freunde senden',
    '+ Друг': '+ Freund',
    'Голосовой чат': 'Sprachchat',
    'Микрофон отключен': 'Mikrofon aus',
    'Микрофон включён': 'Mikrofon ein',
    'Включить': 'Aktivieren',
    'Выключить': 'Deaktivieren',
    'Отключить': 'Trennen',
    'Настройки создателя': 'Host-Einstellungen',
    'Отображается в шапке и списке комнат': 'Wird in der Kopfzeile und Raumliste angezeigt',
    'Видимость': 'Sichtbarkeit',
    'В общем каталоге': 'Im öffentlichen Katalog',
    'В общем каталоге комнат': 'In der öffentlichen Raumliste',
    'Только по коду': 'Nur per Code',
    'Сделать приватной': 'Privat machen',
    'Сделать публичной': 'Öffentlich machen',
    'Только создатель управляет': 'Nur Host steuert',
    'Зрители могут ставить паузу и менять видео': 'Zuschauer können pausieren und Videos wechseln',
    'Только создатель может управлять плеером': 'Nur der Ersteller kann den Player steuern',
    'Плеер и поток': 'Player & Stream',
    'Эмбиент-подсветка': 'Ambient-Beleuchtung',
    'Мягкое свечение вокруг видео': 'Sanftes Leuchten rund ums Video',
    'Бас-импульс эмбиента': 'Bass-reaktives Ambient',
    'Свет мягко реагирует на взрывы и глубокий бас': 'Licht reagiert dynamisch auf Explosionen & Tiefbass',
    'Бас-импульс эмбиента включён': 'Bass-reaktives Ambient aktiviert',
    'Бас-импульс эмбиента выключен': 'Bass-reaktives Ambient deaktiviert',
    'Бесшовные края': 'Nahtlose Ränder',
    'Мягко растворяет рамку видео в эмбиент-подсветке': 'Lässt die Videokanten sanft ins Ambient-Licht übergehen',
    'Бесшовные края включены': 'Nahtlose Ränder aktiviert',
    'Бесшовные края выключены': 'Nahtlose Ränder deaktiviert',
    'Звук в зале': 'Saal-Sound',
    'Пространственный 3D-объём IMAX и тихий ночной режим': 'Räumlicher 3D-IMAX-Klang & klarer Nachtmodus',
    'Стандарт': 'Standard',
    'Кинозал 3D': '3D-Kino',
    'Ночь': 'Nacht',
    'Звук: Стандарт': 'Sound: Standard',
    'Звук: Кинозал 3D': 'Sound: 3D-Kino',
    'Звук: Ночной режим': 'Sound: Nachtmodus',
    'Звук в зале: Стандарт / Кинозал 3D / Ночь': 'Saal-Sound: Standard / 3D-Kino / Nacht',
    'Звук в зале: Стандарт (нажмите для Кинозал 3D)': 'Saal-Sound: Standard (Klick für 3D-Kino)',
    'Звук в зале: Кинозал 3D активен (нажмите для Ночь)': 'Saal-Sound: 3D-Kino aktiv (Klick für Nacht)',
    'Звук в зале: Ночной режим активен (нажмите для Стандарт)': 'Saal-Sound: Nachtmodus aktiv (Klick für Standard)',
    'Переключаем поток через прокси для 3D-звука...': 'Wechsle Stream über Proxy für 3D-Sound...',
    '3D-звук доступен только для потоков через прокси': '3D-Sound ist nur für Proxy-Streams verfügbar',
    '4D-разметка сцен (WebVTT)': '4D-Szenen-Effekte (WebVTT)',
    '4D AI-разметка сцен': '4D KI-Szenenanalyse',
    'AI-анализ': 'KI-Analyse',
    'Тест 4D': '4D-Test',
    '4D Кино-эффекты': '4D-Kinoeffekte',
    'Стерео-свет, ударная волна, молнии, сердцебиение и засветы': 'Stereo-Licht, Druckwelle, Blitz, Herzschlag & Bloom',
    'Погодные частицы': 'Wetter-Partikel',
    'Искры, снег и дождь строго за пределами видео': 'Funken, Schnee & Regen streng außerhalb des Videos',
    'Луч кинопроектора': 'Projektorstrahl',
    'Мягкий объёмный луч сверху в цвет сцены': 'Sanfter Lichtkegel von oben in Szenenfarbe',
    'Скример-эффект (Jumpscare)': 'Jumpscare-Effekt',
    'Микро-зум и резкий импульс при внезапном крике': 'Mikro-Zoom & scharfer Impuls bei plötzlichem Schrei',
    '4D AI Кинотеатр': '4D KI-Kino',
    'Нейросети YAMNet и CLIP Vision анализируют звук и кадры фильма, оживляя кинозал вокруг экрана.': 'YAMNet & CLIP Vision analysieren Ton und Bild für echte 4D-Kinoeffekte.',
    'У вас активен тариф oulo PRO ✨ Все 8 4D-эффектов и AI-анализ открыты': 'oulo PRO aktiv ✨ Alle 8 4D-Effekte & KI-Analyse freigeschaltet',
    'Текущий тариф: Базовый (Free) · Откройте 4D AI Кинотеатр': 'Aktueller Tarif: Free · 4D KI-Kino freischalten',
    'Спасибо за поддержку oulo! AI-модели YAMNet и CLIP Vision готовы к работе.': 'Danke für deine Unterstützung! YAMNet & CLIP Vision sind bereit.',
    'Активация oulo PRO сейчас доступна через администратора.': 'Die Aktivierung von oulo PRO erfolgt derzeit über den Administrator.',
    'Понятно': 'Verstanden',
    'Активные устройства': 'Aktive Geräte',
    'Обновить': 'Aktualisieren',
    'Загрузка устройств...': 'Geräte werden geladen...',
    'Нет активных устройств': 'Keine aktiven Geräte',
    'Это устройство': 'Dieses Gerät',
    'Онлайн': 'Online',
    'Только что': 'Gerade eben',
    'мин назад': 'Min. her',
    'ч назад': 'Std. her',
    'Выйти со всех остальных устройств': 'Alle anderen Geräte abmelden',
    'Устройство отключено': 'Gerät abgemeldet',
    'Вы вышли с этого устройства': 'Von diesem Gerät abgemeldet',
    'Завершено сеансов': 'Beendete Sitzungen',
    'Других активных устройств нет': 'Keine weiteren aktiven Geräte',
    'Сеанс на этом устройстве завершён удалённо': 'Diese Sitzung wurde remote beendet',
    'активны на сервере': 'auf dem Server aktiv',
    'AI: базовый DSP-режим': 'KI: Basis-DSP-Modus',
    'Серверный AI-анализ сцен (YAMNet + CLIP Vision) доступен по подписке oulo PRO.': 'Server-KI-Analyse (YAMNet + CLIP Vision) erfordert oulo PRO.',
    'Пакет из 8 4D Кино-эффектов доступен по подписке oulo PRO.': 'Das 4D-Kino-Paket mit 8 Effekten erfordert oulo PRO.',
    'Живой анализ · нажмите «AI-анализ» для 4D-эффектов (PRO)': 'Live-Modus · KI-Analyse für 4D-Effekte starten (PRO)',
    'Живой анализ · нажмите «Авто-разметка» для точных таймингов': 'Live-Erkennung · Auto-Analyse für exakte Timings starten',
    'Авто-разметка': 'Auto-Analyse',
    'Анализ...': 'Analysiere...',
    'Загрузить .vtt': '.vtt laden',
    'Тест FX': 'FX-Test',
    'Вибрация смартфона': 'Smartphone-Vibration',
    'Тактильная отдача при выстрелах и взрывах (Web Vibration)': 'Haptisches Feedback bei Explosionen & Schüssen',
    'Мягко': 'Sanft',
    'Средне': 'Mittel',
    'Мощно': 'Stark',
    'Умный свет (WLED / Home Assistant)': 'Smart-Licht (WLED / Home Assistant)',
    'RGB-ленты и вебхуки в такт взрывам и сценам': 'RGB-Streifen & Webhooks synchron zu Explosionen & Szenen',
    'WLED контроллер (IP или URL)': 'WLED-Controller (IP oder URL)',
    'Синхронизировать живой цвет сцены с WLED': 'Live-Szenenfarbe mit WLED synchronisieren',
    'Home Assistant Webhook URL': 'Home Assistant Webhook-URL',
    'Bearer Token (необязательно)': 'Bearer Token (optional)',
    'Только для HA REST API': 'Nur für HA REST API',
    'Настройки сохраняются локально в браузере': 'Einstellungen werden lokal im Browser gespeichert',
    'Тест света': 'Lichttest',
    'Совет: для локального http:// WLED разрешите «Небезопасный контент» в настройках сайта Chrome или используйте HTTPS / Home Assistant': 'Tipp: für lokales http:// WLED unsichere Inhalte erlauben oder HTTPS / Home Assistant nutzen',
    'Анализируем аудио и сцены на сервере...': 'Analysiere Audio & Szenen auf dem Server...',
    'Запускаем серверный анализ (аудио + сцены)...': 'Starte Server-FX-Analyse (Audio + Szenen)...',
    'Тестовая вспышка отправлена на умный свет': 'Test-Blitz an Smart-Licht gesendet',
    'Вибрация смартфона включена': 'Smartphone-Vibration aktiviert',
    'Вибрация смартфона выключена': 'Smartphone-Vibration deaktiviert',
    'Умный свет (WLED / HA) включён': 'Smart-Licht (WLED / HA) aktiviert',
    'Умный свет выключен': 'Smart-Licht deaktiviert',
    'На iPhone Apple блокирует вибрацию в браузере — работает кино-импульс экрана': 'Apple blockiert Browser-Vibration auf dem iPhone — kinetischer Bildschirm-Impuls aktiv',
    'На ПК работает визуальный кино-импульс при взрывах': 'Kinetischer Bildschirm-Impuls bei Explosionen aktiv',
    'Вибрация заблокирована системой (проверьте режим «Без звука» или энергосбережение)': 'Vibration vom System blockiert (Lautlos-/Energiesparmodus prüfen)',
    'Своё видео / Ссылка': 'Eigenes Video / Link',
    'Своё видео': 'Eigenes Video',
    'Файл с устройства': 'Lokale Datei',
    'Ссылка / M3U': 'Link / M3U',
    'Выберите видеофайл с устройства': 'Videodatei vom Gerät auswählen',
    'MP4, WebM, MOV, MKV · нажмите или перетащите сюда': 'MP4, WebM, MOV, MKV · klicken oder hierher ziehen',
    'Название видео': 'Videotitel',
    'Режим просмотра': 'Wiedergabemodus',
    'Мгновенно (у меня)': 'Sofort (Lokal)',
    'Для друзей (до 2 ГБ)': 'Für Raum (bis 2 GB)',
    'Открывается сразу с устройства без загрузки и без лимита размера': 'Startet sofort lokal ohne Upload und ohne Größenlimit',
    'Загружается на сервер (до 2 ГБ, хранится 24 ч) — все друзья в комнате увидят видео синхронно': 'Wird hochgeladen (bis 2 GB, 24h) — alle im Raum schauen synchron',
    'Добавить субтитры (.srt / .vtt)': 'Untertitel hinzufügen (.srt / .vtt)',
    'Запустить видео': 'Video starten',
    'Включить свой файл с устройства или ссылку': 'Eigene Videodatei oder Stream-Link abspielen',
    'Открыть': 'Öffnen',
    'Локальный файл': 'Lokale Datei',
    'Локально': 'Lokal',
    'Отмена': 'Abbrechen',
    'Динамический акцент': 'Dynamischer Akzent',
    'Цвет плеера подстраивается под сцену': 'Playerfarbe passt sich der Szene an',
    'Кинотеатр': 'Kinomodus',
    'Гасит свет вокруг плеера и кино-титр старта (D)': 'Dimmt die Umgebung und zeigt Intro-Titel (D)',
    'Картинка кинозала': 'Bildprofil',
    'Цветовой профиль и глубина чёрного': 'Farbprofil & Schwarzwert',
    'Оригинал': 'Original',
    'Кинозал': 'Kino',
    'Ночной': 'Nacht',
    'Синхронизация': 'Synchronisation',
    'Выровнять таймкод с комнатой': 'Zeitcode an Raum angleichen',
    'Выровнять': 'Angleichen',
    'Пульт Smart TV': 'Smart-TV-Fernbedienung',
    'Управление на телевизоре': 'Steuerung am Fernseher',
    'Открыть пульт': 'Öffnen',
    'Выйти из комнаты': 'Raum verlassen',
    'Пригласить в комнату': 'In Raum einladen',
    'Друзья онлайн': 'Freunde online',
    'Ответить': 'Antworten',
    'Копировать текст': 'Text kopieren',
    'Изменить': 'Bearbeiten',
    '📺 ПУЛЬТ УПРАВЛЕНИЯ ТВ': '📺 TV-FERNBEDIENUNG',
    'Управление видео в комнате': 'Videosteuerung im Raum',
    'Управляйте видео кнопками пульта телевизора (стрелки ◀ ▶ ▲ ▼ и OK) или с телефона (если телевизор открыт в этой же комнате)': 'Steuere das Video per TV-Fernbedienung (◀ ▶ ▲ ▼ & OK) oder vom Smartphone',
    'Синхронно': 'Synchron',
    '-30 сек': '-30 Sek.',
    '-10 сек': '-10 Sek.',
    'Плей / Пауза': 'Play / Pause',
    '+10 сек': '+10 Sek.',
    '+30 сек': '+30 Sek.',
    'Пред. серия': 'Vorherige Folge',
    'Тише': 'Leiser',
    'Без звука': 'Stumm',
    'Громче': 'Lauter',
    'След. серия': 'Nächste Folge',
    '🖥️ Режим Smart TV (крупные кнопки для пульта)': '🖥️ Smart-TV-Modus (große Tasten)',
    '🎞️ Выбрать озвучку / серию / сезон': '🎞️ Tonspur / Folge / Staffel wählen',
    'На пульте телевизора:': 'Auf der TV-Fernbedienung:',
    'OK / Enter / Пробел': 'OK / Enter / Leertaste',
    '— Пауза / Воспроизведение': '— Pause / Wiedergabe',
    'Стрелки ◀ / ▶': 'Pfeiltasten ◀ / ▶',
    '— Перемотка на -10 / +10 секунд': '— -10 / +10 Sekunden spulen',
    'Стрелки ▲ / ▼': 'Pfeiltasten ▲ / ▼',
    '— Громкость или выбор кнопок плеера': '— Lautstärke oder Player-Tasten',
    '🔥 Одноразовое фото — исчезнет после закрытия': '🔥 Einmal-Foto — verschwindet nach dem Schließen',
    'Поиск фильмов и сериалов...': 'Filme und Serien suchen...',
    'Вернуться в комнату': 'Zurück zum Raum',
    'Мой профиль и настройки': 'Mein Profil & Einstellungen',
    'Предыдущий фильм': 'Vorheriger Film',
    'Подборка на главном экране': 'Empfehlungen',
    'Следующий фильм': 'Nächster Film',
    'Найти друга по логину или имени...': 'Freund nach Benutzername oder Name suchen...',
    'Назад к списку друзей': 'Zurück zur Freundesliste',
    'Прикрепить фото': 'Foto anhängen',
    'Написать сообщение...': 'Nachricht schreiben...',
    'Отправить': 'Senden',
    'Отмена': 'Abbrechen',
    'Полоса перемотки видео': 'Video-Zeitleiste',
    'Плей / Пауза (Пробел)': 'Play / Pause (Leertaste)',
    'Предыдущая серия (P)': 'Vorherige Folge (P)',
    'Следующая серия (N)': 'Nächste Folge (N)',
    'Назад 10 сек (←)': '10 Sek. zurück (←)',
    'Вперёд 10 сек (→)': '10 Sek. vor (→)',
    'Звук (M / ↑↓)': 'Ton (M / ↑↓)',
    'Озвучка, серии и источник': 'Tonspur, Folgen & Quelle',
    'Кинотеатр: приглушить свет в зале (D)': 'Kinomodus: Licht dimmen (D)',
    'Широкий экран (скрыть чат)': 'Breitbild (Chat ausblenden)',
    'Полный экран (F)': 'Vollbild (F)',
    'Синхронизировать таймкод с комнатой': 'Zeitcode mit Raum synchronisieren',
    'Переключить прокси потока (если видео не грузится)': 'Stream-Proxy umschalten (falls Video nicht lädt)',
    'Режим Картинка в картинке (PiP)': 'Bild-in-Bild (PiP)',
    'Написать в комнату...': 'In den Raum schreiben...',
    'К списку друзей': 'Zur Freundesliste',
    'Личное сообщение другу...': 'Private Nachricht an Freund...',
    'Назад к каталогу': 'Zurück zum Katalog',
    'Предыдущий фильм (←)': 'Vorheriger Film (←)',
    'Следующий фильм (→)': 'Nächster Film (→)',
    'Закрыть': 'Schließen',
    'Аккаунт и настройки': 'Konto & Einstellungen',
    'Например: alex': 'z. B. lukas',
    'Как вас видят друзья': 'Wie Freunde dich sehen',
    'Минимум 4 символа': 'Mindestens 4 Zeichen',
    'Нажмите, чтобы загрузить фото': 'Klicken, um Foto hochzuladen',
    'Короткий статус...': 'Kurzer Status...',
    'Видео по ссылке': 'Video per Link',
    '6-значный код (напр. AB12CD)': '6-stelliger Code (z. B. AB12CD)',
    'Например: Киновечер': 'z. B. Filmabend',
    'Название комнаты...': 'Raumname...',
    'Профиль картинки': 'Bildprofil',
    'Просмотр фото': 'Fotoansicht',
    'Пока пусто': 'Noch leer',
    'Нет активных комнат': 'Keine aktiven Räume',
    'Создайте первую комнату и позовите друзей!': 'Erstelle den ersten Raum und lade Freunde ein!',
    'Выкл': 'Aus',
    'Создатель': 'Ersteller',
    'Обычный режим': 'Normalmodus',
    'Широкий экран (подведите курсор к краю для панелей)': 'Breitbild (Maus an den Rand für Leisten)',
    'Эмбиент-подсветка включена': 'Ambient-Beleuchtung ein',
    'Эмбиент-подсветка выключена': 'Ambient-Beleuchtung aus',
    'Динамический акцент включён': 'Dynamischer Akzent ein',
    'Динамический акцент выключен': 'Dynamischer Akzent aus',
    'Режим кинотеатра включён': 'Kinomodus aktiviert',
    'Режим кинотеатра выключен': 'Kinomodus deaktiviert',
    'Кинотеатр: свет приглушён': 'Kino: Licht gedimmt',
    'Свет в зале включён': 'Saallicht eingeschaltet',
    'Картинка: Оригинал': 'Bild: Original',
    'Картинка: Кинозал': 'Bild: Kino',
    'Картинка: Ночной': 'Bild: Nacht',
    'Картинка: OLED Чёрный': 'Bild: OLED Schwarz',
    'Поиск источников...': 'Suche Quellen...',
    'Загрузка потока...': 'Lade Stream...',
    'Очередь пуста': 'Warteschlange leer',
    'Друзей пока нет': 'Noch keine Freunde',
    'Ничего не найдено': 'Nichts gefunden',
    'Для входа в комнату войдите или зарегистрируйтесь': 'Bitte anmelden oder registrieren, um beizutreten',
    'Без названия': 'Ohne Titel',
    'Без постера': 'Kein Poster',
    'Одна серия / фильм': 'Einzelfolge / Film',
    'Это последняя серия': 'Dies ist die letzte Folge',
    'Это первая серия': 'Dies ist die erste Folge',
    'Запустите видео для включения «Картинки в картинке»': 'Video starten für Bild-in-Bild',
    'Принять': 'Annehmen',
    'Отклонить': 'Ablehnen',
    'Добавить в друзья': 'Als Freund hinzufügen',
    'Заявка отправлена': 'Anfrage gesendet',
    'Приглашён': 'Eingeladen',
    'Приглашение отправлено': 'Einladung gesendet',
    'Скопировано!': 'Kopiert!',
    'Ссылка скопирована!': 'Link kopiert!',
    'Код комнаты скопирован': 'Raumcode kopiert',
    'ИСТОЧНИК': 'QUELLE',
    'ОЗВУЧКА': 'TONSPUR',
    'КАЧЕСТВО': 'QUALITÄT',
    'СЕЗОН': 'STAFFEL',
    'Продолжить просмотр': 'Weiterschauen',
    'Синхронизировать ↻': 'Synchronisieren ↻',
    'Подборки:': 'Listen:',
    '🌙 На вечер': '🌙 Für den Abend',
    '🧠 Взрыв мозга': '🧠 Mind-Bender',
    '☕ Уютное кино': '☕ Gemütlich',
    '⚡ Киберпанк': '⚡ Cyberpunk',
    '⏱ До 100 мин': '⏱ Unter 100 Min.',
    '✦ Секретная полка': '✦ Geheimregal',
    'Трейлер': 'Trailer',
    '🎬 Трейлер': '🎬 Trailer',
    'Звук трейлера': 'Trailer-Ton',
    'Скрыть трейлер': 'Trailer ausblenden',
    'Моя оценка:': 'Meine Bewertung:',
    'Похожие фильмы': 'Ähnliche Titel',
    'Кинопрофиль': 'Kinoprofil',
    'Статус киномана': 'Kino-Rang',
    'Зритель': 'Zuschauer',
    'Любитель кино': 'Filmfan',
    'Киноман': 'Cineast',
    'Режиссёр': 'Regisseur',
    'Легенда IMAX': 'IMAX-Legende',
    '✦ Пасхалка открыта': '✦ Easter Egg frei',
    'Фильмов': 'Filme',
    'Серий': 'Folgen',
    'В эфире': 'Sehzeit',
    'Ср. оценка': 'Ø Wertung',
    'Любимые жанры': 'Lieblingsgenres',
    'Мои оценки': 'Meine Wertungen',
    'Смотрите фильмы и ставьте оценки, чтобы собрать статистику жанров': 'Schaue Filme und bewerte sie für deine Genre-Statistik',
    'Оцените любой фильм в его карточке от 1 до 10': 'Bewerte einen beliebigen Film in seiner Ansicht von 1 bis 10',
    'Сдвиг': 'Versatz',
    'Размер': 'Größe',
    'Фон': 'Box',
    'Установить oulo как приложение': 'oulo als App installieren',
    'Быстрый запуск без адресной строки и мгновенный доступ с рабочего стола': 'Vollbild-Start ohne Adressleiste direkt vom Startbildschirm',
    'Установить приложение (PWA)': 'App installieren (PWA)',
    'Добавить oulo на главный экран': 'oulo zum Startbildschirm hinzufügen',
    'Установить': 'Installieren',
    'Установлено ✓': 'Installiert ✓',
    'Скоро на сайте': 'Bald verfügbar',
    'Доступ только по прямой ссылке': 'Zugriff nur über Einladungslink',
    'Кино с эффектом присутствия': 'Kino zum Eintauchen',
    'Умные эффекты сами подстраиваются под каждую сцену — свет, атмосфера и отклик работают автоматически.': 'Intelligente Effekte passen sich automatisch jeder Szene an — Licht, Atmosphäre und Haptik im Einklang.',
    'Подписка oulo PRO активна · все возможности открыты': 'oulo PRO ist aktiv · alle Funktionen freigeschaltet',
    'Текущий план — Бесплатный': 'Aktueller Tarif — Kostenlos',
    'Базовый': 'Basis',
    'Бесплатно': 'Kostenlos',
    'Текущий': 'Aktuell',
    'Активен': 'Aktiv',
    'Всё включено': 'Alles inklusive',
    'Совместный просмотр': 'Gemeinsam schauen',
    'Комнаты с друзьями и общий чат': 'Räume mit Freunden und Live-Chat',
    'Подсветка экрана': 'Ambient-Licht',
    'Мягкий свет в цветах фильма': 'Sanftes Licht passend zu den Filmfarben',
    'Объёмный звук': 'Kino-Sound',
    'Режимы «Кинозал» и «Ночь»': 'Kino- und Nacht-Soundmodi',
    'Синхронизация': 'Synchronisierung',
    'История и пауза на всех устройствах': 'Nahtlos weiterschauen auf allen Geräten',
    'Живые 4D-эффекты': 'Live-4D-Effekte',
    'Молнии, взрывы и вспышки в такт сценам': 'Blitze, Druckwellen und Lichtblitze zur Szene',
    'Погода вокруг экрана': 'Atmosphäre ums Bild',
    'Снег, дождь и искры за рамками кадра': 'Schnee, Regen und Funken außerhalb des Bildes',
    'Атмосфера кинозала': 'Kinosaal-Gefühl',
    'Стерео-свет, сердцебиение и луч проектора': 'Stereo-Licht, Herzschlag und Projektorstrahl',
    'Умный дом и отклик': 'Smart Home & Haptik',
    'Синхронизация ламп и вибрация в руках': 'Smarte Lampen und fühlbare Vibration',
    'Спасибо за поддержку oulo! Включайте 4D-эффекты прямо в настройках плеера.': 'Danke für deine Unterstützung! Aktiviere 4D-Effekte direkt in den Player-Einstellungen.',
    'Для подключения oulo PRO обратитесь к администратору.': 'Kontaktiere den Administrator, um oulo PRO zu aktivieren.',
    'Отлично': 'Super',
    'Автоматические 4D-эффекты для фильма доступны в подписке oulo PRO.': 'Automatische 4D-Kinoeffekte sind mit oulo PRO verfügbar.',
    'Все 4D-эффекты кинозала доступны в подписке oulo PRO.': 'Alle 4D-Kinoeffekte sind mit oulo PRO verfügbar.',
    'IMAX Динамика и блики': 'IMAX-Zoom & Anamorphe Flares',
    'Плавный IMAX-зум на экшене и оптические анаморфные блики': 'Sanfter IMAX-Action-Zoom und optische anamorphe Lens Flares',
    'IMAX Динамика и блики включены': 'IMAX-Zoom & Anamorphe Flares aktiviert',
    'IMAX Динамика и блики выключены': 'IMAX-Zoom & Anamorphe Flares deaktiviert',
    '4D Ветер по картинке': '4D-Bildwind',
    'Потоки воздуха и пыли вокруг экрана по движению и цвету кадра': 'Luftströme und Staub ums Bild, gesteuert von Bewegung und Farbe der Szene',
    '4D Ветер по картинке включён': '4D-Bildwind aktiviert',
    '4D Ветер по картинке выключен': '4D-Bildwind deaktiviert',
    'Выберите фильм стрелками': 'Mit Pfeiltasten Titel wählen',
    'Выбор': 'Navigieren',
    'Открыть': 'Öffnen',
    'Назад': 'Zurück',
    'Озвучка и серии': 'Ton & Episoden',
    'Поле ввода': 'Eingabefeld',
    'Нажмите «Назад» ещё раз для выхода': 'Zum Beenden erneut Zurück drücken',
    'Перемотка': 'Spulen',
    'Меню': 'Menü',
    'Пауза': 'Pause',
    'Громкость': 'Lautstärke',
    'Кнопки': 'Tasten',
    'Звук': 'Ton',
    'Нажать': 'Auswählen',
    'Скрыть': 'Ausblenden',
    'Нажмите «Назад» ещё раз для выхода': 'Zurück erneut drücken zum Beenden',
    'Полноэкранный TV-режим (Назад — выход)': 'TV-Vollbildmodus (Zurück zum Beenden)'
  };

  var DE_PATTERNS = [
    [/^СЕЗОН\s+(\d+)\s*·\s*СЕРИЯ\s+(\d+)$/i, 'STAFFEL $1 · FOLGE $2'],
    [/^Сезон\s+(\d+),\s*Серия\s+(\d+)$/i, 'Staffel $1, Folge $2'],
    [/^Сезон\s+(\d+)$/i, 'Staffel $1'],
    [/^Серия\s+(\d+)$/i, 'Folge $1'],
    [/^(\d+)\s+серия$/i, 'Folge $1'],
    [/^Следующая серия через\s+(\d+)с$/i, 'Nächste Folge in $1s'],
    [/^Громкость\s+(\d+)%(\s*\(Усиление\))?$/i, function (_, p, b) { return 'Lautstärke ' + p + '%' + (b ? ' (Boost)' : ''); }],
    [/^Звук\s+(\d+)%$/i, 'Ton $1%'],
    [/^([+-]?\d+)\s+сек(\s*\([^)]+\))?$/i, '$1 Sek.$2'],
    [/^(\d+)\s+мин$/i, '$1 Min.'],
    [/^(\d+)\s+ч\s+(\d+)\s+мин$/i, '$1 Std. $2 Min.'],
    [/^(\d+)\s+сезон(?:а|ов)?$/i, '$1 Staffeln'],
    [/^(\d+)\s+(?:чел\.?|зрител(?:ь|я|ей))$/i, '$1 Zuschauer'],
    [/^В комнате\s*\((\d+)\)$/i, 'Im Raum ($1)'],
    [/^Очередь\s*\((\d+)\)$/i, 'Warteschlange ($1)'],
    [/^Поиск:\s*(.+)$/i, 'Suche: $1'],
    [/^Плей$/i, 'Play'],
    [/^Пауза$/i, 'Pause'],
    [/^▶️\s*Идёт показ$/i, '▶️ Läuft'],
    [/^⏸\s*Пауза$/i, '⏸ Pausiert'],
    [/^Прокси:\s*Авто$/i, 'Proxy: Auto'],
    [/^Прокси:\s*Вкл$/i, 'Proxy: Ein'],
    [/^Прокси:\s*Выкл$/i, 'Proxy: Aus'],
    [/^«([^»]+)» не найден в ([^.]+)\.\s*Выберите другой источник\.?$/i, '«$1» wurde in $2 nicht gefunden. Wähle eine andere Quelle.'],
    [/^Ошибка\s+([^:]+):\s*(.+)$/i, '$1 Fehler: $2'],
    [/^Этого фильма нет на данном источнике.*$/i, 'Dieser Film ist in dieser Quelle nicht verfügbar'],
    [/^Выход из комнаты\.\.\.$/i, 'Verlasse Raum...'],
    [/^Переключаем на (.+)\.\.\.$/i, 'Wechsle zu $1...'],
    [/^Субтитры:\s*(.+)$/i, 'Untertitel: $1'],
    [/^Качество:\s*(.+)$/i, 'Qualität: $1']
  ];

  function translateText(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    if (!/[а-яА-ЯёЁ]/.test(raw)) return raw;
    var lead = raw.match(/^\s*/)[0];
    var trail = raw.match(/\s*$/)[0];
    var core = raw.trim();
    if (!core) return raw;

    if (Object.prototype.hasOwnProperty.call(DE_EXACT, core)) {
      return lead + DE_EXACT[core] + trail;
    }
    for (var i = 0; i < DE_PATTERNS.length; i++) {
      var re = DE_PATTERNS[i][0];
      var rep = DE_PATTERNS[i][1];
      if (re.test(core)) {
        return lead + core.replace(re, rep) + trail;
      }
    }

    var out = core
      .replace(/Сезон\s+(\d+),\s*Серия\s+(\d+)/g, 'Staffel $1, Folge $2')
      .replace(/\(без рекламы\)/gi, '(Werbefrei)')
      .replace(/ · Дубляж\b/g, ' · Deutsch')
      .replace(/\bДубляж\b/g, 'Synchro')
      .replace(/\bОзвучка\b/g, 'Tonspur')
      .replace(/\bСубтитры\b/g, 'Untertitel')
      .replace(/\bФильм\b/g, 'Film')
      .replace(/\bСериал\b/g, 'Serie');

    if (out !== core) return lead + out + trail;
    return raw;
  }

  window.__ouloTr = translateText;

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, PRE: 1 };
  function shouldSkipTextParent(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS[el.tagName]) return true;
    if (el.classList && (
      el.classList.contains('chat-msg-text') ||
      el.classList.contains('dm-msg-text') ||
      el.classList.contains('poster-title') ||
      el.classList.contains('hero-peek-title') ||
      (el.classList.contains('user-row-name') && el.textContent.trim() !== 'Друг') ||
      el.classList.contains('chat-msg-author')
    )) return true;
    if (el.id === 'roomTitleText' && el.textContent.trim() !== 'Комната') return true;
    if (el.id === 'headerUserName' && el.textContent.trim() !== 'Войти') return true;
    if (el.id === 'heroTitle' && el.textContent.trim() !== 'Загрузка...') return true;
    if (el.id === 'modalTitle' && el.textContent.trim() !== 'Название') return true;
    if (el.id === 'modalOverview' && el.textContent.trim() !== 'Описание скоро появится.') return true;
    return false;
  }

  var ATTRS = ['placeholder', 'title', 'aria-label'];
  function translateElementAttrs(el) {
    if (!el || el.nodeType !== 1) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var a = ATTRS[i];
      var v = el.getAttribute(a);
      if (v && /[а-яА-ЯёЁ]/.test(v)) {
        var next = translateText(v);
        if (next !== v) el.setAttribute(a, next);
      }
    }
  }

  function translateSubtree(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      if (shouldSkipTextParent(root.parentNode)) return;
      var nextT = translateText(root.nodeValue);
      if (nextT !== root.nodeValue) root.nodeValue = nextT;
      return;
    }
    if (root.nodeType !== 1) return;
    if (SKIP_TAGS[root.tagName]) return;
    translateElementAttrs(root);

    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    var node = walker.nextNode();
    while (node) {
      if (node.nodeType === 3) {
        if (!shouldSkipTextParent(node.parentNode)) {
          var nv = translateText(node.nodeValue);
          if (nv !== node.nodeValue) node.nodeValue = nv;
        }
      } else if (node.nodeType === 1) {
        translateElementAttrs(node);
      }
      node = walker.nextNode();
    }
  }

  function startTranslator() {
    translateSubtree(document.body);
    if (typeof MutationObserver !== 'function') return;
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var m = mutations[i];
        if (m.type === 'characterData') {
          translateSubtree(m.target);
        } else if (m.type === 'attributes') {
          translateElementAttrs(m.target);
        } else if (m.type === 'childList' && m.addedNodes.length) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            translateSubtree(m.addedNodes[j]);
          }
        }
      }
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startTranslator, { once: true });
  } else {
    startTranslator();
  }
})();
