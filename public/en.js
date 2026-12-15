(function () {
  'use strict';

  var IS_EN = /^\/en(\/|$)/i.test(window.location.pathname || '/');
  if (!IS_EN) return;

  window.__OULO_LANG__ = 'en';
  window.__OULO_LANG_PREFIX__ = '/en';
  document.documentElement.lang = 'en';
  document.title = 'oulo — watch together';

  var EN_EXACT = {
    'oulo — совместный просмотр': 'oulo — watch together',
    'В комнату': 'Back to Room',
    'Войти': 'Sign In',
    'Войти →': 'Join →',
    'Включить уведомления oulo?': 'Enable oulo notifications?',
    'Получайте мгновенные уведомления о сообщениях друзей, фото и приглашениях в комнаты': 'Get instant alerts for friend messages, photos, and room invites',
    'Разрешить': 'Allow',
    'Позже': 'Later',
    'Каталог': 'Explore',
    'Комнаты': 'Rooms',
    'Друзья': 'Friends',
    'Моё': 'My List',
    'Уведомления': 'Notifications',
    'Все': 'All',
    'Приглашения': 'Invites',
    'Сообщения': 'Messages',
    'Новинки': 'Updates',
    'Прочитать все': 'Mark all read',
    'Очистить': 'Clear',
    'Новые': 'Unread',
    'Сегодня': 'Today',
    'Ранее': 'Earlier',
    'Пока нет уведомлений': 'No notifications yet',
    'В этой категории пока пусто': 'Nothing in this category yet',
    'Показать все': 'Show all',
    'Перейти в каталог': 'Browse catalog',
    'Войти в аккаунт': 'Sign in',
    'Фильм': 'Movie',
    'Сериал': 'TV Show',
    'Загрузка...': 'Loading...',
    'Смотреть вместе': 'Watch Together',
    'Сейчас смотрят': 'Watching Now',
    'Все комнаты →': 'All Rooms →',
    'В тренде': 'Trending',
    'Фильмы': 'Movies',
    'Сериалы': 'TV Shows',
    'Турецкие': 'Turkish Series',
    'Аниме': 'Anime',
    'Мультфильмы': 'Animation',
    'Топ фильмов': 'Top Movies',
    'Топ сериалов': 'Top TV Shows',
    'Скоро': 'Upcoming',
    'Показать ещё': 'Show More',
    'По коду': 'Join by Code',
    'Своя ссылка': 'Custom URL',
    '+ Создать комнату': '+ Create Room',
    'Друзья и чаты': 'Friends & Chat',
    'Найти': 'Search',
    'Входящие заявки': 'Incoming Requests',
    'Мои друзья': 'My Friends',
    'Личный чат с друзьями': 'Direct Chat with Friends',
    'Выберите друга слева, чтобы написать сообщение или позвать в комнату': 'Select a friend on the left to message or invite them to a room',
    'Друг': 'Friend',
    'В сети': 'Online',
    'Не в сети': 'Offline',
    '▶️ Войти к другу': '▶️ Join Room',
    '🍿 Позвать': '🍿 Invite',
    'Закладки': 'Saved',
    'История': 'History',
    'Комната': 'Room',
    'Публичная': 'Public',
    'Приватная': 'Private',
    'Выберите фильм или источник': 'Choose a movie or source',
    'Выберите фильм из каталога или источник ниже': 'Pick a title from the catalog or choose a source below',
    'Каталог фильмов': 'Movie Catalog',
    'Вставить ссылку': 'Paste Link',
    'Синхронизация...': 'Syncing...',
    'Ждём подгрузку у участника...': 'Waiting for a viewer to buffer...',
    'Следующая серия через 10с': 'Next episode in 10s',
    'Далее': 'Next',
    '🔇 Нажмите, чтобы включить звук': '🔇 Click to unmute',
    'СЕАНС В ЗАЛЕ': 'NOW SHOWING',
    'Воспроизведение': 'Playing',
    'Пауза': 'Paused',
    '10с': '10s',
    'Озвучка': 'Audio',
    'Озвучка и серии': 'Audio & Episodes',
    'Субтитры': 'Subtitles',
    'Субтитры (C)': 'Subtitles (C)',
    'Субтитры выключены': 'Subtitles off',
    'Извлекаем поток видео...': 'Loading video stream...',
    'Источник': 'Source',
    'Качество': 'Quality',
    'Сезон': 'Season',
    'Серии': 'Episodes',
    'Чат': 'Chat',
    'Зрители': 'Viewers',
    'Синхр.': 'Sync',
    'Прокси: Авто': 'Proxy: Auto',
    'Прокси: Вкл': 'Proxy: On',
    'Прокси: Выкл': 'Proxy: Off',
    'Позвать': 'Invite',
    'В комнате (': 'In Room (',
    'Очередь (': 'Queue (',
    '+ Добавить': '+ Add',
    'Назад': 'Back',
    'Название': 'Title',
    'Читать полностью': 'Read More',
    'Свернуть': 'Show Less',
    'Описание скоро появится.': 'Overview coming soon.',
    'Включить в этой комнате': 'Play in This Room',
    'Смотреть фильм': 'Watch Movie',
    'Смотреть сериал': 'Watch Series',
    'В очередь': 'Add to Queue',
    'В закладки': 'Save',
    'В закладках': 'Saved ✓',
    '★ Скоро': '★ Upcoming',
    '★ Новинка': '★ New',
    'Скоро выйдет': 'Coming Soon',
    'Недоступно': 'Unavailable',
    'Вход': 'Sign In',
    'Регистрация': 'Sign Up',
    'Логин': 'Username',
    'Имя в профиле': 'Display Name',
    'Пароль': 'Password',
    'Аватар': 'Avatar',
    'Профиль': 'Profile',
    'Аккаунт': 'Account',
    'Настройки': 'Settings',
    'Сменить фото': 'Change Photo',
    'Удалить': 'Delete',
    'Просмотрено': 'Watched',
    '0 мин': '0 min',
    'Время': 'Time',
    'Имя': 'Name',
    'О себе': 'Bio',
    'Цвет': 'Color',
    'Иконка (без фото)': 'Icon (no photo)',
    'Сохранить': 'Save',
    'Выйти': 'Sign Out',
    'Уведомления и чат': 'Notifications & Chat',
    'Push-уведомления': 'Push Notifications',
    'Оповещения в браузере': 'Browser alerts',
    'Проверить': 'Test',
    'Звук сообщений': 'Message Sound',
    'Сигнал при новых сообщениях': 'Play sound on new messages',
    'Всплывающие баннеры': 'Top Toast Banners',
    'Уведомления сверху экрана': 'Show alerts at top of screen',
    'Видео и плеер': 'Video & Player',
    'Режим прокси': 'Proxy Mode',
    'Обход блокировок видеопотока': 'Bypass stream restrictions',
    'Авто': 'Auto',
    'Через прокси': 'Via Proxy',
    'Напрямую': 'Direct',
    'Автосинхронизация': 'Auto Sync',
    'Подстройка таймкода под комнату': 'Align timestamp with room',
    'Усиление громкости': 'Volume Boost',
    'Локально на этом устройстве': 'Local to this device only',
    'Кэш просмотра': 'Playback Cache',
    'Сбросить сохранённые таймкоды': 'Clear saved timestamps',
    'Очистить': 'Clear',
    'Телевизор (Media Station X)': 'TV (Media Station X)',
    'Режим Smart TV': 'Smart TV Mode',
    'Крупная сетка и управление пультом': 'Large grid & remote control',
    'Адрес для Media Station X': 'Media Station X Address',
    'Копировать': 'Copy',
    'Своя ссылка на видео': 'Custom Video Link',
    'Поддерживаются ссылки YouTube, прямые потоки HLS (.m3u8) и видео (.mp4)': 'Supports YouTube links, direct HLS (.m3u8), and MP4 streams',
    'Название (необязательно)': 'Title (optional)',
    'URL видео': 'Video URL',
    'Запустить просмотр': 'Start Watching',
    'Войти по коду комнаты': 'Join by Room Code',
    'Код комнаты': 'Room Code',
    'Войти в комнату': 'Join Room',
    'Создать комнату': 'Create Room',
    'Название комнаты': 'Room Name',
    'Доступ': 'Privacy',
    'Управление плеером': 'Player Control',
    'Все зрители': 'All Viewers',
    'Только создатель': 'Host Only',
    'Видео по ссылке / PornHub → M3U8 (необязательно)': 'Video Link / PornHub → M3U8 (optional)',
    'Копировать .m3u8': 'Copy .m3u8',
    'Извлекаем .m3u8 качества...': 'Extracting .m3u8 qualities...',
    'Конвертация в .m3u8...': 'Converting to .m3u8...',
    'Создать и войти': 'Create & Join',
    'Настройки комнаты': 'Room Settings',
    'Связь и друзья': 'Voice & Friends',
    'Пригласить друзей': 'Invite Friends',
    'Отправить уведомление друзьям': 'Send invite notification to friends',
    '+ Друг': '+ Friend',
    'Голосовой чат': 'Voice Chat',
    'Микрофон отключен': 'Microphone muted',
    'Микрофон включён': 'Microphone active',
    'Включить': 'Enable',
    'Выключить': 'Disable',
    'Отключить': 'Disconnect',
    'Настройки создателя': 'Host Settings',
    'Отображается в шапке и списке комнат': 'Shown in header and room directory',
    'Видимость': 'Visibility',
    'В общем каталоге': 'Listed publicly',
    'В общем каталоге комнат': 'Listed in public rooms',
    'Только по коду': 'Invite code only',
    'Сделать приватной': 'Make Private',
    'Сделать публичной': 'Make Public',
    'Только создатель управляет': 'Host-only controls',
    'Зрители могут ставить паузу и менять видео': 'Viewers can pause and change video',
    'Только создатель может управлять плеером': 'Only the host can control playback',
    'Плеер и поток': 'Player & Stream',
    'Эмбиент-подсветка': 'Ambient Glow',
    'Мягкое свечение вокруг видео': 'Soft ambient light around the player',
    'Бас-импульс эмбиента': 'Bass-Reactive Ambilight',
    'Свет мягко реагирует на взрывы и глубокий бас': 'Ambient glow pulses on explosions & deep bass hits',
    'Бас-импульс эмбиента включён': 'Bass-Reactive Ambilight enabled',
    'Бас-импульс эмбиента выключен': 'Bass-Reactive Ambilight disabled',
    'Бесшовные края': 'Seamless Edge-Blend',
    'Мягко растворяет рамку видео в эмбиент-подсветке': 'Feathers the player edges smoothly into the ambient glow',
    'Бесшовные края включены': 'Seamless Edge-Blend enabled',
    'Бесшовные края выключены': 'Seamless Edge-Blend disabled',
    'Звук в зале': 'Theater Audio',
    'Пространственный 3D-объём IMAX и тихий ночной режим': 'Spatial 3D IMAX hall acoustics & clear Night mode',
    'Стандарт': 'Standard',
    'Кинозал 3D': '3D Cinema',
    'Ночь': 'Night',
    'Звук: Стандарт': 'Audio: Standard',
    'Звук: Кинозал 3D': 'Audio: 3D Cinema',
    'Звук: Ночной режим': 'Audio: Night Mode',
    'Звук в зале: Стандарт / Кинозал 3D / Ночь': 'Theater Audio: Standard / 3D Cinema / Night',
    'Звук в зале: Стандарт (нажмите для Кинозал 3D)': 'Theater Audio: Standard (click for 3D Cinema)',
    'Звук в зале: Кинозал 3D активен (нажмите для Ночь)': 'Theater Audio: 3D Cinema active (click for Night)',
    'Звук в зале: Ночной режим активен (нажмите для Стандарт)': 'Theater Audio: Night Mode active (click for Standard)',
    'Переключаем поток через прокси для 3D-звука...': 'Switching stream through proxy for 3D audio...',
    '3D-звук доступен только для потоков через прокси': '3D audio is only available on proxied streams',
    '4D-разметка сцен (WebVTT)': '4D Scene FX Track (WebVTT)',
    '4D AI-разметка сцен': '4D AI Scene Analysis',
    'AI-анализ': 'AI Analyze',
    'Тест 4D': 'Test 4D',
    '4D Кино-эффекты': '4D Cinema Effects',
    'Стерео-свет, ударная волна, молнии, сердцебиение и засветы': 'Stereo sweep, shockwave, lightning, heartbeat & flash bloom',
    'Погодные частицы': 'Weather Particles',
    'Искры, снег и дождь строго за пределами видео': 'Sparks, snow & rain strictly outside the video frame',
    'Луч кинопроектора': 'Cinema Projector Beam',
    'Мягкий объёмный луч сверху в цвет сцены': 'Subtle overhead light cone tinted to the live scene',
    'Скример-эффект (Jumpscare)': 'Jumpscare Effect',
    'Микро-зум и резкий импульс при внезапном крике': 'Quick micro-zoom & sharp impact on sudden screams',
    '4D AI Кинотеатр': '4D AI Cinema',
    'Нейросети YAMNet и CLIP Vision анализируют звук и кадры фильма, оживляя кинозал вокруг экрана.': 'YAMNet & CLIP Vision AI analyze audio and frames to bring the cinema hall alive around the screen.',
    'У вас активен тариф oulo PRO ✨ Все 8 4D-эффектов и AI-анализ открыты': 'oulo PRO is active ✨ All 8 4D effects & AI analysis unlocked',
    'Текущий тариф: Базовый (Free) · Откройте 4D AI Кинотеатр': 'Current plan: Free · Unlock 4D AI Cinema',
    'Спасибо за поддержку oulo! AI-модели YAMNet и CLIP Vision готовы к работе.': 'Thank you for supporting oulo! YAMNet & CLIP Vision AI models are ready.',
    'Активация oulo PRO сейчас доступна через администратора.': 'oulo PRO activation is currently available via administrator.',
    'Понятно': 'Got it',
    'Активные устройства': 'Active Devices',
    'Обновить': 'Refresh',
    'Загрузка устройств...': 'Loading devices...',
    'Нет активных устройств': 'No active devices',
    'Это устройство': 'This device',
    'Онлайн': 'Online',
    'Только что': 'Just now',
    'мин назад': 'min ago',
    'ч назад': 'h ago',
    'Выйти со всех остальных устройств': 'Log out all other devices',
    'Устройство отключено': 'Device logged out',
    'Вы вышли с этого устройства': 'Logged out from this device',
    'Завершено сеансов': 'Sessions terminated',
    'Других активных устройств нет': 'No other active devices',
    'Сеанс на этом устройстве завершён удалённо': 'This device was logged out remotely',
    'активны на сервере': 'active on server',
    'AI: базовый DSP-режим': 'AI: basic DSP mode',
    'Серверный AI-анализ сцен (YAMNet + CLIP Vision) доступен по подписке oulo PRO.': 'Server AI scene analysis (YAMNet + CLIP Vision) requires oulo PRO.',
    'Пакет из 8 4D Кино-эффектов доступен по подписке oulo PRO.': 'The 8-effect 4D Cinema pack requires oulo PRO.',
    'Живой анализ · нажмите «AI-анализ» для 4D-эффектов (PRO)': 'Live mode · click AI Analyze for 4D effects (PRO)',
    'Живой анализ · нажмите «Авто-разметка» для точных таймингов': 'Live detection · click Auto-Analyze for frame-exact cues',
    'Авто-разметка': 'Auto-Analyze',
    'Анализ...': 'Analyzing...',
    'Загрузить .vtt': 'Upload .vtt',
    'Тест FX': 'Test FX',
    'Вибрация смартфона': 'Smartphone Haptics',
    'Тактильная отдача при выстрелах и взрывах (Web Vibration)': 'Tactile vibration on explosions & gunshots (Web Vibration)',
    'Мягко': 'Light',
    'Средне': 'Medium',
    'Мощно': 'Strong',
    'Умный свет (WLED / Home Assistant)': 'Smart Lights (WLED / Home Assistant)',
    'RGB-ленты и вебхуки в такт взрывам и сценам': 'Sync RGB strips & webhooks with explosions and scenes',
    'WLED контроллер (IP или URL)': 'WLED Controller (IP or URL)',
    'Синхронизировать живой цвет сцены с WLED': 'Sync live scene color with WLED',
    'Home Assistant Webhook URL': 'Home Assistant Webhook URL',
    'Bearer Token (необязательно)': 'Bearer Token (optional)',
    'Только для HA REST API': 'Only for HA REST API',
    'Настройки сохраняются локально в браузере': 'Settings are saved locally in your browser',
    'Тест света': 'Test Lights',
    'Совет: для локального http:// WLED разрешите «Небезопасный контент» в настройках сайта Chrome или используйте HTTPS / Home Assistant': 'Tip: for local http:// WLED allow Insecure Content in site settings or use HTTPS / Home Assistant',
    'Анализируем аудио и сцены на сервере...': 'Analyzing audio & scenes on server...',
    'Запускаем серверный анализ (аудио + сцены)...': 'Starting server FX analysis (audio + scenes)...',
    'Тестовая вспышка отправлена на умный свет': 'Test flash sent to smart lights',
    'Вибрация смартфона включена': 'Smartphone haptics enabled',
    'Вибрация смартфона выключена': 'Smartphone haptics disabled',
    'Умный свет (WLED / HA) включён': 'Smart lights (WLED / HA) enabled',
    'Умный свет выключен': 'Smart lights disabled',
    'На iPhone Apple блокирует вибрацию в браузере — работает кино-импульс экрана': 'Apple blocks browser vibration on iPhone — kinetic screen impact active',
    'На ПК работает визуальный кино-импульс при взрывах': 'Kinetic screen impact pulse active on explosions',
    'Вибрация заблокирована системой (проверьте режим «Без звука» или энергосбережение)': 'Vibration blocked by OS (check Silent mode or Battery Saver)',
    'Своё видео / Ссылка': 'Own Video / Link',
    'Своё видео': 'Own Video',
    'Файл с устройства': 'Device File',
    'Ссылка / M3U': 'Link / M3U',
    'Выберите видеофайл с устройства': 'Choose a video file from your device',
    'MP4, WebM, MOV, MKV · нажмите или перетащите сюда': 'MP4, WebM, MOV, MKV · click or drag & drop here',
    'Название видео': 'Video title',
    'Режим просмотра': 'Playback mode',
    'Мгновенно (у меня)': 'Instant (Local)',
    'Для друзей (до 2 ГБ)': 'Share with Room (up to 2 GB)',
    'Открывается сразу с устройства без загрузки и без лимита размера': 'Plays instantly from your device with zero upload and no size limit',
    'Загружается на сервер (до 2 ГБ, хранится 24 ч) — все друзья в комнате увидят видео синхронно': 'Uploads to server (up to 2 GB, 24h) — everyone in the room watches in sync',
    'Добавить субтитры (.srt / .vtt)': 'Add subtitles (.srt / .vtt)',
    'Запустить видео': 'Play Video',
    'Включить свой файл с устройства или ссылку': 'Play your own video file or stream link',
    'Открыть': 'Open',
    'Локальный файл': 'Local file',
    'Локально': 'Local',
    'Отмена': 'Cancel',
    'Динамический акцент': 'Dynamic Scene Accent',
    'Цвет плеера подстраивается под сцену': 'Player accent adapts to the video scene',
    'Кинотеатр': 'Cinema Mode',
    'Гасит свет вокруг плеера и кино-титр старта (D)': 'Dims room lights and shows opening title card (D)',
    'Картинка кинозала': 'Picture Profile',
    'Цветовой профиль и глубина чёрного': 'Color preset & black depth',
    'Оригинал': 'Original',
    'Кинозал': 'Cinema',
    'Ночной': 'Night',
    'Синхронизация': 'Synchronization',
    'Выровнять таймкод с комнатой': 'Sync playback time with room',
    'Выровнять': 'Sync Now',
    'Пульт Smart TV': 'Smart TV Remote',
    'Управление на телевизоре': 'Control on TV',
    'Открыть пульт': 'Open Remote',
    'Выйти из комнаты': 'Leave Room',
    'Пригласить в комнату': 'Invite to Room',
    'Друзья онлайн': 'Friends Online',
    'Ответить': 'Reply',
    'Копировать текст': 'Copy Text',
    'Изменить': 'Edit',
    '📺 ПУЛЬТ УПРАВЛЕНИЯ ТВ': '📺 TV REMOTE',
    'Управление видео в комнате': 'Room video control',
    'Управляйте видео кнопками пульта телевизора (стрелки ◀ ▶ ▲ ▼ и OK) или с телефона (если телевизор открыт в этой же комнате)': 'Control video with TV remote arrows (◀ ▶ ▲ ▼ & OK) or from your phone',
    'Синхронно': 'Sync',
    '-30 сек': '-30 sec',
    '-10 сек': '-10 sec',
    'Плей / Пауза': 'Play / Pause',
    '+10 сек': '+10 sec',
    '+30 сек': '+30 sec',
    'Пред. серия': 'Prev Ep',
    'Тише': 'Vol -',
    'Без звука': 'Mute',
    'Громче': 'Vol +',
    'След. серия': 'Next Ep',
    '🖥️ Режим Smart TV (крупные кнопки для пульта)': '🖥️ Smart TV Mode (large remote buttons)',
    '🎞️ Выбрать озвучку / серию / сезон': '🎞️ Choose audio / episode / season',
    'На пульте телевизора:': 'On TV remote:',
    'OK / Enter / Пробел': 'OK / Enter / Space',
    '— Пауза / Воспроизведение': '— Pause / Play',
    'Стрелки ◀ / ▶': 'Arrows ◀ / ▶',
    '— Перемотка на -10 / +10 секунд': '— Seek -10 / +10 seconds',
    'Стрелки ▲ / ▼': 'Arrows ▲ / ▼',
    '— Громкость или выбор кнопок плеера': '— Volume or player buttons',
    '🔥 Одноразовое фото — исчезнет после закрытия': '🔥 View-once photo — disappears after closing',
    'Поиск фильмов и сериалов...': 'Search movies and TV shows...',
    'Вернуться в комнату': 'Return to room',
    'Мой профиль и настройки': 'My profile & settings',
    'Предыдущий фильм': 'Previous title',
    'Подборка на главном экране': 'Featured titles',
    'Следующий фильм': 'Next title',
    'Найти друга по логину или имени...': 'Find friend by username or name...',
    'Назад к списку друзей': 'Back to friends list',
    'Прикрепить фото': 'Attach photo',
    'Написать сообщение...': 'Write a message...',
    'Отправить': 'Send',
    'Отмена': 'Cancel',
    'Полоса перемотки видео': 'Video seek bar',
    'Плей / Пауза (Пробел)': 'Play / Pause (Space)',
    'Предыдущая серия (P)': 'Previous episode (P)',
    'Следующая серия (N)': 'Next episode (N)',
    'Назад 10 сек (←)': 'Back 10 sec (←)',
    'Вперёд 10 сек (→)': 'Forward 10 sec (→)',
    'Звук (M / ↑↓)': 'Volume (M / ↑↓)',
    'Озвучка, серии и источник': 'Audio, episodes & source',
    'Кинотеатр: приглушить свет в зале (D)': 'Cinema Mode: dim lights (D)',
    'Широкий экран (скрыть чат)': 'Theater width (hide chat)',
    'Полный экран (F)': 'Fullscreen (F)',
    'Синхронизировать таймкод с комнатой': 'Sync timestamp with room',
    'Переключить прокси потока (если видео не грузится)': 'Toggle stream proxy (if video won\'t load)',
    'Режим Картинка в картинке (PiP)': 'Picture-in-Picture (PiP)',
    'Написать в комнату...': 'Message room...',
    'К списку друзей': 'To friends list',
    'Личное сообщение другу...': 'Direct message to friend...',
    'Назад к каталогу': 'Back to catalog',
    'Предыдущий фильм (←)': 'Previous title (←)',
    'Следующий фильм (→)': 'Next title (→)',
    'Закрыть': 'Close',
    'Аккаунт и настройки': 'Account & settings',
    'Например: alex': 'e.g. alex',
    'Как вас видят друзья': 'How friends see you',
    'Минимум 4 символа': 'At least 4 characters',
    'Нажмите, чтобы загрузить фото': 'Click to upload photo',
    'Короткий статус...': 'Short status...',
    'Видео по ссылке': 'Video from URL',
    '6-значный код (напр. AB12CD)': '6-character code (e.g. AB12CD)',
    'Например: Киновечер': 'e.g. Movie Night',
    'Название комнаты...': 'Room name...',
    'Профиль картинки': 'Picture preset',
    'Просмотр фото': 'Photo viewer',
    'Пока пусто': 'Nothing here yet',
    'Нет активных комнат': 'No active rooms',
    'Создайте первую комнату и позовите друзей!': 'Create the first room and invite friends!',
    'Выкл': 'Off',
    'Создатель': 'Host',
    'Обычный режим': 'Standard view',
    'Широкий экран (подведите курсор к краю для панелей)': 'Widescreen (hover edge for panels)',
    'Эмбиент-подсветка включена': 'Ambient glow enabled',
    'Эмбиент-подсветка выключена': 'Ambient glow disabled',
    'Динамический акцент включён': 'Dynamic accent enabled',
    'Динамический акцент выключен': 'Dynamic accent disabled',
    'Режим кинотеатра включён': 'Cinema mode enabled',
    'Режим кинотеатра выключен': 'Cinema mode disabled',
    'Кинотеатр: свет приглушён': 'Cinema: lights dimmed',
    'Свет в зале включён': 'Room lights restored',
    'Картинка: Оригинал': 'Picture: Original',
    'Картинка: Кинозал': 'Picture: Cinema',
    'Картинка: Ночной': 'Picture: Night',
    'Картинка: OLED Чёрный': 'Picture: OLED Black',
    'Поиск источников...': 'Finding sources...',
    'Загрузка потока...': 'Loading stream...',
    'Очередь пуста': 'Queue is empty',
    'Друзей пока нет': 'No friends yet',
    'Ничего не найдено': 'Nothing found',
    'Для входа в комнату войдите или зарегистрируйтесь': 'Sign in or sign up to join a room',
    'Без названия': 'Untitled',
    'Без постера': 'No poster',
    'Одна серия / фильм': 'Single episode / movie',
    'Это последняя серия': 'This is the last episode',
    'Это первая серия': 'This is the first episode',
    'Запустите видео для включения «Картинки в картинке»': 'Start video to enable Picture-in-Picture',
    'Принять': 'Accept',
    'Отклонить': 'Decline',
    'Добавить в друзья': 'Add Friend',
    'Заявка отправлена': 'Request sent',
    'Приглашён': 'Invited',
    'Приглашение отправлено': 'Invite sent',
    'Скопировано!': 'Copied!',
    'Ссылка скопирована!': 'Link copied!',
    'Код комнаты скопирован': 'Room code copied',
    'ИСТОЧНИК': 'SOURCE',
    'ОЗВУЧКА': 'AUDIO',
    'КАЧЕСТВО': 'QUALITY',
    'СЕЗОН': 'SEASON',
    'Продолжить просмотр': 'Continue Watching',
    'Синхронизировать ↻': 'Sync Devices ↻',
    'Подборки:': 'Collections:',
    '🌙 На вечер': '🌙 Tonight',
    '🧠 Взрыв мозга': '🧠 Mind-Bending',
    '☕ Уютное кино': '☕ Cozy Picks',
    '⚡ Киберпанк': '⚡ Cyberpunk',
    '⏱ До 100 мин': '⏱ Under 100m',
    '✦ Секретная полка': '✦ Secret Vault',
    'Трейлер': 'Trailer',
    '🎬 Трейлер': '🎬 Trailer',
    'Звук трейлера': 'Trailer audio',
    'Скрыть трейлер': 'Hide trailer',
    'Моя оценка:': 'My Rating:',
    'Похожие фильмы': 'Similar Titles',
    'Кинопрофиль': 'Cinema Profile',
    'Статус киномана': 'Cinema Rank',
    'Зритель': 'Viewer',
    'Любитель кино': 'Movie Buff',
    'Киноман': 'Cinephile',
    'Режиссёр': 'Director',
    'Легенда IMAX': 'IMAX Legend',
    '✦ Пасхалка открыта': '✦ Easter Egg Found',
    'Фильмов': 'Movies',
    'Серий': 'Episodes',
    'В эфире': 'Watch Time',
    'Ср. оценка': 'Avg Score',
    'Любимые жанры': 'Favorite Genres',
    'Мои оценки': 'My Ratings',
    'Смотрите фильмы и ставьте оценки, чтобы собрать статистику жанров': 'Watch titles and rate them to build your genre stats',
    'Оцените любой фильм в его карточке от 1 до 10': 'Rate any movie from 1 to 10 in its detail card',
    'Сдвиг': 'Offset',
    'Размер': 'Size',
    'Фон': 'Box',
    'Установить oulo как приложение': 'Install oulo as an App',
    'Быстрый запуск без адресной строки и мгновенный доступ с рабочего стола': 'Fullscreen launch without browser chrome right from your home screen',
    'Установить приложение (PWA)': 'Install App (PWA)',
    'Добавить oulo на главный экран': 'Add oulo to your home screen',
    'Установить': 'Install',
    'Установлено ✓': 'Installed ✓',
    'Скоро на сайте': 'Coming Soon',
    'Доступ только по прямой ссылке': 'Invite link / code only',
    'Кино с эффектом присутствия': 'Immersive Cinema Experience',
    'Умные эффекты сами подстраиваются под каждую сцену — свет, атмосфера и отклик работают автоматически.': 'Smart effects adapt to every scene automatically — lighting, atmosphere, and haptics in sync.',
    'Подписка oulo PRO активна · все возможности открыты': 'oulo PRO is active · all features unlocked',
    'Текущий план — Бесплатный': 'Current plan — Free',
    'Базовый': 'Basic',
    'Бесплатно': 'Free',
    'Текущий': 'Current',
    'Активен': 'Active',
    'Всё включено': 'All-inclusive',
    'Совместный просмотр': 'Watch Together',
    'Комнаты с друзьями и общий чат': 'Private rooms with friends & live chat',
    'Подсветка экрана': 'Ambient Glow',
    'Мягкий свет в цветах фильма': 'Soft screen-matched ambient lighting',
    'Объёмный звук': 'Cinema Audio',
    'Режимы «Кинозал» и «Ночь»': 'Cinema 3D and Night sound modes',
    'Синхронизация': 'Device Sync',
    'История и пауза на всех устройствах': 'Resume playback across all devices',
    'Живые 4D-эффекты': 'Live 4D Effects',
    'Молнии, взрывы и вспышки в такт сценам': 'Lightning, shockwaves & flashes in sync',
    'Погода вокруг экрана': 'Screen Atmosphere',
    'Снег, дождь и искры за рамками кадра': 'Snow, rain & sparks around the frame',
    'Атмосфера кинозала': 'Theater Ambience',
    'Стерео-свет, сердцебиение и луч проектора': 'Stereo light, heartbeat & projector beam',
    'Умный дом и отклик': 'Smart Home & Haptics',
    'Синхронизация ламп и вибрация в руках': 'Smart light sync & tactile vibration',
    'Спасибо за поддержку oulo! Включайте 4D-эффекты прямо в настройках плеера.': 'Thank you for supporting oulo! Turn on 4D effects right inside the player settings.',
    'Для подключения oulo PRO обратитесь к администратору.': 'Contact the administrator to activate oulo PRO.',
    'Отлично': 'Awesome',
    'Автоматические 4D-эффекты для фильма доступны в подписке oulo PRO.': 'Automatic 4D cinema effects are available with oulo PRO.',
    'Все 4D-эффекты кинозала доступны в подписке oulo PRO.': 'All 4D cinema effects are available with oulo PRO.',
    'IMAX Динамика и блики': 'IMAX Zoom & Anamorphic Flares',
    'Плавный IMAX-зум на экшене и оптические анаморфные блики': 'Dynamic IMAX action breathing & optical anamorphic lens flares',
    'IMAX Динамика и блики включены': 'IMAX Zoom & Anamorphic Flares enabled',
    'IMAX Динамика и блики выключены': 'IMAX Zoom & Anamorphic Flares disabled',
    '4D Ветер по картинке': '4D Visual Wind',
    'Потоки воздуха и пыли вокруг экрана по движению и цвету кадра': 'Airflow ribbons & dust around the screen driven by live frame motion and palette',
    '4D Ветер по картинке включён': '4D Visual Wind enabled',
    '4D Ветер по картинке выключен': '4D Visual Wind disabled',
    'Выберите фильм стрелками': 'Use arrows to select a title',
    'Выбор': 'Navigate',
    'Открыть': 'Select',
    'Назад': 'Back',
    'Озвучка и серии': 'Audio & Episodes',
    'Поле ввода': 'Input field',
    'Нажмите «Назад» ещё раз для выхода': 'Press Back again to exit',
    'Перемотка': 'Seek',
    'Меню': 'Menu',
    'Пауза': 'Pause',
    'Громкость': 'Volume',
    'Кнопки': 'Controls',
    'Звук': 'Mute',
    'Нажать': 'Click',
    'Скрыть': 'Hide',
    'Полноэкранный TV-режим (Назад — выход)': 'Fullscreen TV mode (Back to exit)'
  };

  var EN_PATTERNS = [
    [/^СЕЗОН\s+(\d+)\s*·\s*СЕРИЯ\s+(\d+)$/i, 'SEASON $1 · EPISODE $2'],
    [/^Сезон\s+(\d+),\s*Серия\s+(\d+)$/i, 'Season $1, Episode $2'],
    [/^Сезон\s+(\d+)$/i, 'Season $1'],
    [/^Серия\s+(\d+)$/i, 'Episode $1'],
    [/^(\d+)\s+серия$/i, 'Episode $1'],
    [/^Следующая серия через\s+(\d+)с$/i, 'Next episode in $1s'],
    [/^Громкость\s+(\d+)%(\s*\(Усиление\))?$/i, function (_, p, b) { return 'Volume ' + p + '%' + (b ? ' (Boost)' : ''); }],
    [/^Звук\s+(\d+)%$/i, 'Volume $1%'],
    [/^([+-]?\d+)\s+сек(\s*\([^)]+\))?$/i, '$1 sec$2'],
    [/^(\d+)\s+мин$/i, '$1 min'],
    [/^(\d+)\s+ч\s+(\d+)\s+мин$/i, '$1h $2m'],
    [/^(\d+)\s+сезон(?:а|ов)?$/i, '$1 seasons'],
    [/^(\d+)\s+(?:чел\.?|зрител(?:ь|я|ей))$/i, '$1 viewers'],
    [/^В комнате\s*\((\d+)\)$/i, 'In Room ($1)'],
    [/^Очередь\s*\((\d+)\)$/i, 'Queue ($1)'],
    [/^Поиск:\s*(.+)$/i, 'Search: $1'],
    [/^Плей$/i, 'Play'],
    [/^Пауза$/i, 'Pause'],
    [/^▶️\s*Идёт показ$/i, '▶️ Playing'],
    [/^⏸\s*Пауза$/i, '⏸ Paused'],
    [/^Прокси:\s*Авто$/i, 'Proxy: Auto'],
    [/^Прокси:\s*Вкл$/i, 'Proxy: On'],
    [/^Прокси:\s*Выкл$/i, 'Proxy: Off'],
    [/^«([^»]+)» не найден в ([^.]+)\.\s*Выберите другой источник\.?$/i, '«$1» was not found on $2. Choose another source.'],
    [/^Ошибка\s+([^:]+):\s*(.+)$/i, '$1 Error: $2'],
    [/^Этого фильма нет на данном источнике.*$/i, 'This title is not available on this source'],
    [/^Выход из комнаты\.\.\.$/i, 'Leaving room...'],
    [/^Переключаем на (.+)\.\.\.$/i, 'Switching to $1...'],
    [/^Субтитры:\s*(.+)$/i, 'Subtitles: $1'],
    [/^Качество:\s*(.+)$/i, 'Quality: $1']
  ];

  function translateText(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    if (!/[а-яА-ЯёЁ]/.test(raw)) return raw;
    var lead = raw.match(/^\s*/)[0];
    var trail = raw.match(/\s*$/)[0];
    var core = raw.trim();
    if (!core) return raw;

    if (Object.prototype.hasOwnProperty.call(EN_EXACT, core)) {
      return lead + EN_EXACT[core] + trail;
    }
    for (var i = 0; i < EN_PATTERNS.length; i++) {
      var re = EN_PATTERNS[i][0];
      var rep = EN_PATTERNS[i][1];
      if (re.test(core)) {
        return lead + core.replace(re, rep) + trail;
      }
    }

    var out = core
      .replace(/Сезон\s+(\d+),\s*Серия\s+(\d+)/g, 'Season $1, Episode $2')
      .replace(/\(без рекламы\)/gi, '(Ad-Free)')
      .replace(/ · Дубляж\b/g, ' · Dub')
      .replace(/\bДубляж\b/g, 'Dub')
      .replace(/\bОзвучка\b/g, 'Audio')
      .replace(/\bСубтитры\b/g, 'Subtitles')
      .replace(/\bФильм\b/g, 'Movie')
      .replace(/\bСериал\b/g, 'Series');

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
