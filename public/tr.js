(function () {
  'use strict';

  var IS_TR = /^\/tr(\/|$)/i.test(window.location.pathname || '/');
  window.__OULO_LANG__ = IS_TR ? 'tr' : 'ru';
  window.__OULO_LANG_PREFIX__ = IS_TR ? '/tr' : '';

  if (!IS_TR) return;

  document.documentElement.lang = 'tr';
  document.title = 'oulo — birlikte izle';

  // Exact Russian -> Turkish UI dictionary (100% of static index.html + dynamic app.js UI strings)
  var TR_EXACT = {
    'oulo — совместный просмотр': 'oulo — birlikte izle',
    'В комнату': 'Odaya Dön',
    'Войти': 'Giriş Yap',
    'Войти →': 'Katıl →',
    'Включить уведомления oulo?': 'oulo bildirimleri açılsın mı?',
    'Получайте мгновенные уведомления о сообщениях друзей, фото и приглашениях в комнаты': 'Arkadaş mesajları, fotoğraflar ve oda davetleri için anlık bildirim alın',
    'Разрешить': 'İzin Ver',
    'Позже': 'Sonra',
    'Каталог': 'Keşfet',
    'Комнаты': 'Odalar',
    'Друзья': 'Arkadaşlar',
    'Моё': 'Listem',
    'Уведомления': 'Bildirimler',
    'Все': 'Tümü',
    'Приглашения': 'Davetler',
    'Сообщения': 'Mesajlar',
    'Новинки': 'Yenilikler',
    'Прочитать все': 'Tümünü oku',
    'Очистить': 'Temizle',
    'Новые': 'Okunmamış',
    'Сегодня': 'Bugün',
    'Ранее': 'Önceki',
    'Пока нет уведомлений': 'Henüz bildirim yok',
    'В этой категории пока пусто': 'Bu kategoride henüz bildirim yok',
    'Показать все': 'Tümünü göster',
    'Перейти в каталог': 'Kataloğa git',
    'Войти в аккаунт': 'Giriş yap',
    'Фильм': 'Film',
    'Сериал': 'Dizi',
    'Загрузка...': 'Yükleniyor...',
    'Смотреть вместе': 'Birlikte İzle',
    'Сейчас смотрят': 'Şimdi İzleniyor',
    'Все комнаты →': 'Tüm Odalar →',
    'В тренде': 'Trendler',
    'Фильмы': 'Filmler',
    'Сериалы': 'Diziler',
    'Турецкие': 'Yerli Diziler',
    'Аниме': 'Anime',
    'Мультфильмы': 'Animasyon',
    'Топ фильмов': 'En İyi Filmler',
    'Топ сериалов': 'En İyi Diziler',
    'Скоро': 'Yakında',
    'Показать ещё': 'Daha Fazla Göster',
    'По коду': 'Kod ile Katıl',
    'Своя ссылка': 'Özel Bağlantı',
    '+ Создать комнату': '+ Oda Oluştur',
    'Друзья и чаты': 'Arkadaşlar ve Sohbet',
    'Найти': 'Ara',
    'Входящие заявки': 'Gelen İstekler',
    'Мои друзья': 'Arkadaşlarım',
    'Личный чат с друзьями': 'Arkadaşlarla Özel Sohbet',
    'Выберите друга слева, чтобы написать сообщение или позвать в комнату': 'Mesaj göndermek veya odaya davet etmek için soldan bir arkadaş seçin',
    'Друг': 'Arkadaş',
    'В сети': 'Çevrimiçi',
    'Не в сети': 'Çevrimdışı',
    '▶️ Войти к другу': '▶️ Odasına Katıl',
    '🍿 Позвать': '🍿 Davet Et',
    'Закладки': 'Kaydedilenler',
    'История': 'Geçmiş',
    'Комната': 'Oda',
    'Публичная': 'Herkese Açık',
    'Приватная': 'Özel',
    'Выберите фильм или источник': 'Bir film veya kaynak seçin',
    'Выберите фильм из каталога или источник ниже': 'Katalogdan bir film veya aşağıdan bir kaynak seçin',
    'Каталог фильмов': 'Film Kataloğu',
    'Вставить ссылку': 'Bağlantı Yapıştır',
    'Синхронизация...': 'Senkronize ediliyor...',
    'Ждём подгрузку у участника...': 'Katılımcının yüklemesi bekleniyor...',
    'Следующая серия через 10с': 'Sonraki bölüm 10 sn içinde',
    'Далее': 'Sonraki',
    '🔇 Нажмите, чтобы включить звук': '🔇 Sesi açmak için tıklayın',
    'СЕАНС В ЗАЛЕ': 'SİNEMA GÖSTERİMİ',
    'Воспроизведение': 'Oynatılıyor',
    'Пауза': 'Duraklatıldı',
    '10с': '10s',
    'Озвучка': 'Seslendirme',
    'Озвучка и серии': 'Seslendirme ve Bölümler',
    'Субтитры': 'Altyazı',
    'Субтитры (C)': 'Altyazı (C)',
    'Субтитры выключены': 'Altyazı kapalı',
    'Извлекаем поток видео...': 'Video akışı hazırlanıyor...',
    'Источник': 'Kaynak',
    'Качество': 'Kalite',
    'Сезон': 'Sezon',
    'Серии': 'Bölümler',
    'Чат': 'Sohbet',
    'Зрители': 'İzleyiciler',
    'Синхр.': 'Senkron',
    'Прокси: Авто': 'Proxy: Oto',
    'Прокси: Вкл': 'Proxy: Açık',
    'Прокси: Выкл': 'Proxy: Kapalı',
    'Позвать': 'Davet Et',
    'В комнате (': 'Odada (',
    'Очередь (': 'Sıra (',
    '+ Добавить': '+ Ekle',
    'Назад': 'Geri',
    'Название': 'Başlık',
    'Читать полностью': 'Devamını Oku',
    'Свернуть': 'Daha Az Göster',
    'Описание скоро появится.': 'Açıklama yakında eklenecektir.',
    'Включить в этой комнате': 'Bu Odada Oynat',
    'Смотреть фильм': 'Filmi İzle',
    'Смотреть сериал': 'Diziyi İzle',
    'В очередь': 'Sıraya Ekle',
    'В закладки': 'Listeme Ekle',
    'В закладках': 'Listemde',
    '★ Скоро': '★ Yakında',
    '★ Новинка': '★ Yeni',
    'Скоро выйдет': 'Yakında Vizyonda',
    'Недоступно': 'Mevcut Değil',
    'Вход': 'Giriş Yap',
    'Регистрация': 'Kayıt Ol',
    'Логин': 'Kullanıcı Adı',
    'Имя в профиле': 'Görünen Ad',
    'Пароль': 'Şifre',
    'Аватар': 'Avatar',
    'Профиль': 'Profil',
    'Аккаунт': 'Hesap',
    'Настройки': 'Ayarlar',
    'Сменить фото': 'Fotoğrafı Değiştir',
    'Удалить': 'Sil',
    'Просмотрено': 'İzlenen',
    '0 мин': '0 dk',
    'Время': 'Süre',
    'Имя': 'Ad',
    'О себе': 'Hakkımda',
    'Цвет': 'Renk',
    'Иконка (без фото)': 'Simge (fotoğrafsız)',
    'Сохранить': 'Kaydet',
    'Выйти': 'Çıkış Yap',
    'Уведомления и чат': 'Bildirimler ve Sohbet',
    'Push-уведомления': 'Anlık Bildirimler',
    'Оповещения в браузере': 'Tarayıcı bildirimleri',
    'Проверить': 'Test Et',
    'Звук сообщений': 'Mesaj Sesi',
    'Сигнал при новых сообщениях': 'Yeni mesajlarda ses çal',
    'Всплывающие баннеры': 'Üst Bildirim Kartları',
    'Уведомления сверху экрана': 'Ekranın üstünde bildirim göster',
    'Видео и плеер': 'Video ve Oynatıcı',
    'Режим прокси': 'Proxy Modu',
    'Обход блокировок видеопотока': 'Video akışı erişim engellerini aş',
    'Авто': 'Otomatik',
    'Через прокси': 'Proxy Üzerinden',
    'Напрямую': 'Doğrudan',
    'Автосинхронизация': 'Otomatik Senkronizasyon',
    'Подстройка таймкода под комнату': 'Zamanı odaya göre hizala',
    'Усиление громкости': 'Ses Yükseltme',
    'Локально на этом устройстве': 'Yalnızca bu cihazda geçerli',
    'Кэш просмотра': 'İzleme Önbelleği',
    'Сбросить сохранённые таймкоды': 'Kayıtlı zaman damgalarını sıfırla',
    'Очистить': 'Temizle',
    'Телевизор (Media Station X)': 'Televizyon (Media Station X)',
    'Режим Smart TV': 'Smart TV Modu',
    'Крупная сетка и управление пультом': 'Büyük ızgara ve kumanda kontrolü',
    'Адрес для Media Station X': 'Media Station X Adresi',
    'Копировать': 'Kopyala',
    'Своя ссылка на видео': 'Özel Video Bağlantısı',
    'Поддерживаются ссылки YouTube, прямые потоки HLS (.m3u8) и видео (.mp4)': 'YouTube bağlantıları, doğrudan HLS (.m3u8) ve MP4 akışları desteklenir',
    'Название (необязательно)': 'Başlık (isteğe bağlı)',
    'URL видео': 'Video URL',
    'Запустить просмотр': 'İzlemeyi Başlat',
    'Войти по коду комнаты': 'Oda Kodu ile Katıl',
    'Код комнаты': 'Oda Kodu',
    'Войти в комнату': 'Odaya Katıl',
    'Создать комнату': 'Oda Oluştur',
    'Название комнаты': 'Oda Adı',
    'Доступ': 'Gizlilik',
    'Управление плеером': 'Oynatıcı Kontrolü',
    'Все зрители': 'Tüm İzleyiciler',
    'Только создатель': 'Sadece Oda Sahibi',
    'Видео по ссылке / PornHub → M3U8 (необязательно)': 'Video Bağlantısı / PornHub → M3U8 (isteğe bağlı)',
    'Копировать .m3u8': '.m3u8 kopyala',
    'Извлекаем .m3u8 качества...': '.m3u8 kaliteleri alınıyor...',
    'Конвертация в .m3u8...': '.m3u8 formatına dönüştürülüyor...',
    'Создать и войти': 'Oluştur ve Katıl',
    'Настройки комнаты': 'Oda Ayarları',
    'Связь и друзья': 'İletişim ve Arkadaşlar',
    'Пригласить друзей': 'Arkadaşları Davet Et',
    'Отправить уведомление друзьям': 'Arkadaşlara davet bildirimi gönder',
    '+ Друг': '+ Arkadaş',
    'Голосовой чат': 'Sesli Sohbet',
    'Микрофон отключен': 'Mikrofon kapalı',
    'Микрофон включён': 'Mikrofon açık',
    'Включить': 'Aç',
    'Выключить': 'Kapat',
    'Отключить': 'Kapat',
    'Настройки создателя': 'Oda Sahibi Ayarları',
    'Отображается в шапке и списке комнат': 'Üst barda ve oda listesinde görünür',
    'Видимость': 'Görünürlük',
    'В общем каталоге': 'Genel katalogda',
    'В общем каталоге комнат': 'Genel oda kataloğunda',
    'Только по коду': 'Sadece kodla erişim',
    'Сделать приватной': 'Özel Yap',
    'Сделать публичной': 'Herkese Açık Yap',
    'Только создатель управляет': 'Sadece oda sahibi yönetsin',
    'Зрители могут ставить паузу и менять видео': 'İzleyiciler duraklatabilir ve video değiştirebilir',
    'Только создатель может управлять плеером': 'Yalnızca oda sahibi oynatıcıyı yönetebilir',
    'Плеер и поток': 'Oynatıcı ve Akış',
    'Эмбиент-подсветка': 'Ambiyans Işığı',
    'Мягкое свечение вокруг видео': 'Videonun etrafında yumuşak ışık',
    'Бас-импульс эмбиента': 'Bas Tepkili Ambiyans',
    'Свет мягко реагирует на взрывы и глубокий бас': 'Işık patlamalara ve derin baslara tepki verir',
    'Бас-импульс эмбиента включён': 'Bas tepkili ambiyans açıldı',
    'Бас-импульс эмбиента выключен': 'Bas tepkili ambiyans kapatıldı',
    'Бесшовные края': 'Çerçevesiz Geçiş',
    'Мягко растворяет рамку видео в эмбиент-подсветке': 'Video kenarlarını yumuşakça ambiyans ışığına kaynaştırır',
    'Бесшовные края включены': 'Çerçevesiz geçiş açıldı',
    'Бесшовные края выключены': 'Çerçevesiz geçiş kapatıldı',
    'Звук в зале': 'Salon Sesi',
    'Пространственный 3D-объём IMAX и тихий ночной режим': 'Uzamsal 3D IMAX akustiği ve gece diyalog modu',
    'Стандарт': 'Standart',
    'Кинозал 3D': '3D Sinema',
    'Ночь': 'Gece',
    'Звук: Стандарт': 'Ses: Standart',
    'Звук: Кинозал 3D': 'Ses: 3D Sinema',
    'Звук: Ночной режим': 'Ses: Gece Modu',
    'Звук в зале: Стандарт / Кинозал 3D / Ночь': 'Salon Sesi: Standart / 3D Sinema / Gece',
    'Звук в зале: Стандарт (нажмите для Кинозал 3D)': 'Salon Sesi: Standart (3D Sinema için tıklayın)',
    'Звук в зале: Кинозал 3D активен (нажмите для Ночь)': 'Salon Sesi: 3D Sinema aktif (Gece için tıklayın)',
    'Звук в зале: Ночной режим активен (нажмите для Стандарт)': 'Salon Sesi: Gece Modu aktif (Standart için tıklayın)',
    'Переключаем поток через прокси для 3D-звука...': '3D ses için akış proxy üzerinden açılıyor...',
    '3D-звук доступен только для потоков через прокси': '3D ses yalnızca proxy akışlarında kullanılabilir',
    '4D-разметка сцен (WebVTT)': '4D Sahne Efektleri (WebVTT)',
    '4D AI-разметка сцен': '4D AI Sahne Analizi',
    'AI-анализ': 'AI Analiz',
    'Тест 4D': '4D Test',
    '4D Кино-эффекты': '4D Sinema Efektleri',
    'Стерео-свет, ударная волна, молнии, сердцебиение и засветы': 'Stereo ışık, şok dalgası, şimşek, kalp atışı ve parlama',
    'Погодные частицы': 'Hava Parçacıkları',
    'Искры, снег и дождь строго за пределами видео': 'Video çerçevesinin dışında kıvılcım, kar ve yağmur',
    'Луч кинопроектора': 'Projektör Işığı',
    'Мягкий объёмный луч сверху в цвет сцены': 'Sahne renginde yumuşak üst projektör ışığı',
    'Скример-эффект (Jumpscare)': 'Jumpscare Efekti',
    'Микро-зум и резкий импульс при внезапном крике': 'Ani çığlıklarda mikro yakınlaştırma ve darbe',
    '4D AI Кинотеатр': '4D AI Sinema',
    'Нейросети YAMNet и CLIP Vision анализируют звук и кадры фильма, оживляя кинозал вокруг экрана.': 'YAMNet ve CLIP Vision yapay zekaları ses ve kareleri analiz ederek salonu canlandırır.',
    'У вас активен тариф oulo PRO ✨ Все 8 4D-эффектов и AI-анализ открыты': 'oulo PRO aktif ✨ Tüm 8 4D efekt ve AI analizi açık',
    'Текущий тариф: Базовый (Free) · Откройте 4D AI Кинотеатр': 'Mevcut plan: Ücretsiz · 4D AI Sinemayı aç',
    'Спасибо за поддержку oulo! AI-модели YAMNet и CLIP Vision готовы к работе.': 'oulo desteği için teşekkürler! YAMNet ve CLIP Vision hazır.',
    'Активация oulo PRO сейчас доступна через администратора.': 'oulo PRO aktivasyonu şu anda yönetici üzerinden yapılmaktadır.',
    'Понятно': 'Anladım',
    'Активные устройства': 'Aktif Cihazlar',
    'Обновить': 'Yenile',
    'Загрузка устройств...': 'Cihazlar yükleniyor...',
    'Нет активных устройств': 'Aktif cihaz yok',
    'Это устройство': 'Bu cihaz',
    'Онлайн': 'Çevrimiçi',
    'Только что': 'Az önce',
    'мин назад': 'dk önce',
    'ч назад': 'sa önce',
    'Выйти со всех остальных устройств': 'Diğer tüm cihazlardan çıkış yap',
    'Устройство отключено': 'Cihaz bağlantısı kesildi',
    'Вы вышли с этого устройства': 'Bu cihazdan çıkış yapıldı',
    'Завершено сеансов': 'Sonlandırılan oturum',
    'Других активных устройств нет': 'Başka aktif cihaz yok',
    'Сеанс на этом устройстве завершён удалённо': 'Bu cihazdaki oturum uzaktan sonlandırıldı',
    'активны на сервере': 'sunucuda aktif',
    'AI: базовый DSP-режим': 'AI: temel DSP modu',
    'Серверный AI-анализ сцен (YAMNet + CLIP Vision) доступен по подписке oulo PRO.': 'Sunucu AI sahne analizi (YAMNet + CLIP Vision) oulo PRO gerektirir.',
    'Пакет из 8 4D Кино-эффектов доступен по подписке oulo PRO.': '8 efektli 4D Sinema paketi oulo PRO gerektirir.',
    'Живой анализ · нажмите «AI-анализ» для 4D-эффектов (PRO)': 'Canlı mod · 4D efektler için AI Analiz (PRO)',
    'Живой анализ · нажмите «Авто-разметка» для точных таймингов': 'Canlı analiz · tam zamanlama için Otomatik Analiz',
    'Авто-разметка': 'Otomatik Analiz',
    'Анализ...': 'Analiz...',
    'Загрузить .vtt': '.vtt Yükle',
    'Тест FX': 'FX Test',
    'Вибрация смартфона': 'Telefon Titreşimi',
    'Тактильная отдача при выстрелах и взрывах (Web Vibration)': 'Patlama ve silahlarda titreşim geri bildirimi',
    'Мягко': 'Hafif',
    'Средне': 'Orta',
    'Мощно': 'Güçlü',
    'Умный свет (WLED / Home Assistant)': 'Akıllı Işık (WLED / Home Assistant)',
    'RGB-ленты и вебхуки в такт взрывам и сценам': 'Patlama ve sahnelere göre RGB şerit ve webhook senkronu',
    'WLED контроллер (IP или URL)': 'WLED Denetleyici (IP veya URL)',
    'Синхронизировать живой цвет сцены с WLED': 'Canlı sahne rengini WLED ile eşitle',
    'Home Assistant Webhook URL': 'Home Assistant Webhook URL',
    'Bearer Token (необязательно)': 'Bearer Token (isteğe bağlı)',
    'Только для HA REST API': 'Sadece HA REST API için',
    'Настройки сохраняются локально в браузере': 'Ayarlar tarayıcınızda yerel olarak saklanır',
    'Тест света': 'Işık Testi',
    'Совет: для локального http:// WLED разрешите «Небезопасный контент» в настройках сайта Chrome или используйте HTTPS / Home Assistant': 'İpucu: yerel http:// WLED için site ayarlarından güvenli olmayan içeriğe izin verin veya HTTPS / HA kullanın',
    'Анализируем аудио и сцены на сервере...': 'Sunucuda ses ve sahneler analiz ediliyor...',
    'Запускаем серверный анализ (аудио + сцены)...': 'Sunucu FX analizi başlatılıyor...',
    'Тестовая вспышка отправлена на умный свет': 'Akıllı ışıklara test sinyali gönderildi',
    'Вибрация смартфона включена': 'Telefon titreşimi açıldı',
    'Вибрация смартфона выключена': 'Telefon titreşimi kapatıldı',
    'Умный свет (WLED / HA) включён': 'Akıllı ışık (WLED / HA) açıldı',
    'Умный свет выключен': 'Akıllı ışık kapatıldı',
    'На iPhone Apple блокирует вибрацию в браузере — работает кино-импульс экрана': 'Apple iPhone tarayıcıda titreşimi engelliyor — kinetik ekran darbesi aktif',
    'На ПК работает визуальный кино-импульс при взрывах': 'Patlamalarda görsel kinetik darbe efekti aktif',
    'Вибрация заблокирована системой (проверьте режим «Без звука» или энергосбережение)': 'Titreşim sistem tarafından engellendi (Sessiz/Güç Tasarrufu modunu kontrol edin)',
    'Своё видео / Ссылка': 'Kendi Videon / Link',
    'Своё видео': 'Kendi Videon',
    'Файл с устройства': 'Cihazdan Dosya',
    'Ссылка / M3U': 'Link / M3U',
    'Выберите видеофайл с устройства': 'Cihazınızdan bir video dosyası seçin',
    'MP4, WebM, MOV, MKV · нажмите или перетащите сюда': 'MP4, WebM, MOV, MKV · tıklayın veya sürükleyip bırakın',
    'Название видео': 'Video adı',
    'Режим просмотра': 'İzleme modu',
    'Мгновенно (у меня)': 'Anında (Yerel)',
    'Для друзей (до 2 ГБ)': 'Oda ile Paylaş (2 GB)',
    'Открывается сразу с устройства без загрузки и без лимита размера': 'Yükleme olmadan ve boyut sınırı olmaksızın cihazdan anında oynatır',
    'Загружается на сервер (до 2 ГБ, хранится 24 ч) — все друзья в комнате увидят видео синхронно': 'Sunucuya yüklenir (maks. 2 GB, 24 saat) — odadaki herkes senkron izler',
    'Добавить субтитры (.srt / .vtt)': 'Altyazı ekle (.srt / .vtt)',
    'Запустить видео': 'Videoyu Başlat',
    'Включить свой файл с устройства или ссылку': 'Cihazdan video dosyası veya bağlantı aç',
    'Открыть': 'Aç',
    'Локальный файл': 'Yerel dosya',
    'Локально': 'Yerel',
    'Отмена': 'İptal',
    'Динамический акцент': 'Dinamik Vurgu',
    'Цвет плеера подстраивается под сцену': 'Oynatıcı rengi sahneye göre değişir',
    'Кинотеатр': 'Sinema Modu',
    'Гасит свет вокруг плеера и кино-титр старта (D)': 'Çevreyi karartır ve açılış jeneriği gösterir (D)',
    'Картинка кинозала': 'Görüntü Profili',
    'Цветовой профиль и глубина чёрного': 'Renk profili ve siyah derinliği',
    'Оригинал': 'Orijinal',
    'Кинозал': 'Sinema',
    'Ночной': 'Gece',
    'Синхронизация': 'Senkronizasyon',
    'Выровнять таймкод с комнатой': 'Zamanı oda ile hizala',
    'Выровнять': 'Hizala',
    'Пульт Smart TV': 'Smart TV Kumanda',
    'Управление на телевизоре': 'Televizyondan kontrol',
    'Открыть пульт': 'Kumandayı Aç',
    'Выйти из комнаты': 'Odadan Ayrıl',
    'Пригласить в комнату': 'Odaya Davet Et',
    'Друзья онлайн': 'Çevrimiçi Arkadaşlar',
    'Ответить': 'Yanıtla',
    'Копировать текст': 'Metni Kopyala',
    'Изменить': 'Düzenle',
    '📺 ПУЛЬТ УПРАВЛЕНИЯ ТВ': '📺 TV KUMANDASI',
    'Управление видео в комнате': 'Oda video kontrolü',
    'Управляйте видео кнопками пульта телевизора (стрелки ◀ ▶ ▲ ▼ и OK) или с телефона (если телевизор открыт в этой же комнате)': 'Videoyu TV kumandasıyla (◀ ▶ ▲ ▼ ve OK) veya telefonunuzdan kontrol edin',
    'Синхронно': 'Senkron',
    '-30 сек': '-30 sn',
    '-10 сек': '-10 sn',
    'Плей / Пауза': 'Oynat / Duraklat',
    '+10 сек': '+10 sn',
    '+30 сек': '+30 sn',
    'Пред. серия': 'Önceki Bölüm',
    'Тише': 'Sesi Azalt',
    'Без звука': 'Sessiz',
    'Громче': 'Sesi Artır',
    'След. серия': 'Sonraki Bölüm',
    '🖥️ Режим Smart TV (крупные кнопки для пульта)': '🖥️ Smart TV Modu (kumanda için büyük tuşlar)',
    '🎞️ Выбрать озвучку / серию / сезон': '🎞️ Seslendirme / bölüm / sezon seç',
    'На пульте телевизора:': 'TV kumandasında:',
    'OK / Enter / Пробел': 'OK / Enter / Boşluk',
    '— Пауза / Воспроизведение': '— Duraklat / Oynat',
    'Стрелки ◀ / ▶': 'Ok tuşları ◀ / ▶',
    '— Перемотка на -10 / +10 секунд': '— -10 / +10 saniye sar',
    'Стрелки ▲ / ▼': 'Ok tuşları ▲ / ▼',
    '— Громкость или выбор кнопок плеера': '— Ses veya oynatıcı tuşları',
    '🔥 Одноразовое фото — исчезнет после закрытия': '🔥 Tek seferlik fotoğraf — kapatınca silinir',
    'Поиск фильмов и сериалов...': 'Film ve dizi ara...',
    'Вернуться в комнату': 'Odaya dön',
    'Мой профиль и настройки': 'Profilim ve ayarlar',
    'Предыдущий фильм': 'Önceki film',
    'Подборка на главном экране': 'Öne çıkan filmler',
    'Следующий фильм': 'Sonraki film',
    'Найти друга по логину или имени...': 'Kullanıcı adı veya isimle arkadaş ara...',
    'Назад к списку друзей': 'Arkadaş listesine dön',
    'Прикрепить фото': 'Fotoğraf ekle',
    'Написать сообщение...': 'Mesaj yaz...',
    'Отправить': 'Gönder',
    'Отмена': 'İptal',
    'Полоса перемотки видео': 'Video zaman çizelgesi',
    'Плей / Пауза (Пробел)': 'Oynat / Duraklat (Boşluk)',
    'Предыдущая серия (P)': 'Önceki bölüm (P)',
    'Следующая серия (N)': 'Sonraki bölüm (N)',
    'Назад 10 сек (←)': '10 sn geri (←)',
    'Вперёд 10 сек (→)': '10 sn ileri (→)',
    'Звук (M / ↑↓)': 'Ses (M / ↑↓)',
    'Озвучка, серии и источник': 'Seslendirme, bölüm ve kaynak',
    'Кинотеатр: приглушить свет в зале (D)': 'Sinema Modu: ışıkları kıs (D)',
    'Широкий экран (скрыть чат)': 'Geniş ekran (sohbeti gizle)',
    'Полный экран (F)': 'Tam ekran (F)',
    'Синхронизировать таймкод с комнатой': 'Zamanı oda ile senkronize et',
    'Переключить прокси потока (если видео не грузится)': 'Akış proxy değiştir (video açılmıyorsa)',
    'Режим Картинка в картинке (PiP)': 'Resim İçinde Resim (PiP)',
    'Написать в комнату...': 'Odaya yaz...',
    'К списку друзей': 'Arkadaş listesine',
    'Личное сообщение другу...': 'Arkadaşına özel mesaj...',
    'Назад к каталогу': 'Keşfet’e dön',
    'Предыдущий фильм (←)': 'Önceki film (←)',
    'Следующий фильм (→)': 'Sonraki film (→)',
    'Закрыть': 'Kapat',
    'Аккаунт и настройки': 'Hesap ve ayarlar',
    'Например: alex': 'Örnek: ahmet',
    'Как вас видят друзья': 'Arkadaşlarının göreceği ad',
    'Минимум 4 символа': 'En az 4 karakter',
    'Нажмите, чтобы загрузить фото': 'Fotoğraf yüklemek için tıklayın',
    'Короткий статус...': 'Kısa durum...',
    'Видео по ссылке': 'Bağlantıdan video',
    '6-значный код (напр. AB12CD)': '6 haneli kod (örn. AB12CD)',
    'Например: Киновечер': 'Örnek: Sinema Gecesi',
    'Название комнаты...': 'Oda adı...',
    'Профиль картинки': 'Görüntü profili',
    'Просмотр фото': 'Fotoğraf görünümü',
    'Пока пусто': 'Henüz boş',
    'Нет активных комнат': 'Aktif oda yok',
    'Создайте первую комнату и позовите друзей!': 'İlk odayı oluşturun ve arkadaşlarınızı davet edin!',
    'Выкл': 'Kapalı',
    'Создатель': 'Kurucu',
    'Обычный режим': 'Normal mod',
    'Широкий экран (подведите курсор к краю для панелей)': 'Geniş ekran (paneller için imleci kenara götürün)',
    'Эмбиент-подсветка включена': 'Ambiyans ışığı açıldı',
    'Эмбиент-подсветка выключена': 'Ambiyans ışığı kapatıldı',
    'Динамический акцент включён': 'Dinamik vurgu açıldı',
    'Динамический акцент выключен': 'Dinamik vurgu kapatıldı',
    'Режим кинотеатра включён': 'Sinema modu açıldı',
    'Режим кинотеатра выключен': 'Sinema modu kapatıldı',
    'Кинотеатр: свет приглушён': 'Sinema: ışıklar kısıldı',
    'Свет в зале включён': 'Salon ışıkları açıldı',
    'Картинка: Оригинал': 'Görüntü: Orijinal',
    'Картинка: Кинозал': 'Görüntü: Sinema',
    'Картинка: Ночной': 'Görüntü: Gece',
    'Картинка: OLED Чёрный': 'Görüntü: OLED Siyah',
    'Поиск источников...': 'Kaynaklar aranıyor...',
    'Загрузка потока...': 'Akış yükleniyor...',
    'Очередь пуста': 'Sıra boş',
    'Друзей пока нет': 'Henüz arkadaş yok',
    'Ничего не найдено': 'Sonuç bulunamadı',
    'Для входа в комнату войдите или зарегистрируйтесь': 'Odaya katılmak için giriş yapın veya kayıt olun',
    'Без названия': 'İsimsiz',
    'Без постера': 'Afiş yok',
    'Одна серия / фильм': 'Tek bölüm / film',
    'Это последняя серия': 'Bu son bölüm',
    'Это первая серия': 'Bu ilk bölüm',
    'Запустите видео для включения «Картинки в картинке»': 'PiP için önce videoyu başlatın',
    'Принять': 'Kabul Et',
    'Отклонить': 'Reddet',
    'Добавить в друзья': 'Arkadaş Ekle',
    'Заявка отправлена': 'İstek gönderildi',
    'Приглашён': 'Davet edildi',
    'Приглашение отправлено': 'Davet gönderildi',
    'Скопировано!': 'Kopyalandı!',
    'Ссылка скопирована!': 'Bağlantı kopyalandı!',
    'Код комнаты скопирован': 'Oda kodu kopyalandı',
    'ИСТОЧНИК': 'KAYNAK',
    'ОЗВУЧКА': 'SESLENDİRME',
    'КАЧЕСТВО': 'KALİTE',
    'СЕЗОН': 'SEZON',
    'Продолжить просмотр': 'İzlemeye Devam Et',
    'Синхронизировать ↻': 'Senkronize Et ↻',
    'Подборки:': 'Listeler:',
    '🌙 На вечер': '🌙 Akşamlık',
    '🧠 Взрыв мозга': '🧠 Akıl Oyunları',
    '☕ Уютное кино': '☕ Sıcak Filmler',
    '⚡ Киберпанк': '⚡ Siberpunk',
    '⏱ До 100 мин': '⏱ 100 Dk Altı',
    '✦ Секретная полка': '✦ Gizli Raf',
    'Трейлер': 'Fragman',
    '🎬 Трейлер': '🎬 Fragman',
    'Звук трейлера': 'Fragman sesi',
    'Скрыть трейлер': 'Fragmanı gizle',
    'Моя оценка:': 'Puanım:',
    'Похожие фильмы': 'Benzer Yapımlar',
    'Кинопрофиль': 'Sinema Profili',
    'Статус киномана': 'Sinema Seviyesi',
    'Зритель': 'İzleyici',
    'Любитель кино': 'Film Sever',
    'Киноман': 'Sinefil',
    'Режиссёр': 'Yönetmen',
    'Легенда IMAX': 'IMAX Efsanesi',
    '✦ Пасхалка открыта': '✦ Sürpriz Açıldı',
    'Фильмов': 'Film',
    'Серий': 'Bölüm',
    'В эфире': 'İzleme Süresi',
    'Ср. оценка': 'Ort. Puan',
    'Любимые жанры': 'Favori Türler',
    'Мои оценки': 'Puanlarım',
    'Смотрите фильмы и ставьте оценки, чтобы собрать статистику жанров': 'Tür istatistiklerini görmek için film izleyin ve puan verin',
    'Оцените любой фильм в его карточке от 1 до 10': 'Herhangi bir filmi kartından 1 ile 10 arasında puanlayın',
    'Сдвиг': 'Gecikme',
    'Размер': 'Boyut',
    'Фон': 'Arka Plan',
    'Установить oulo как приложение': 'oulo’yu uygulama olarak yükle',
    'Быстрый запуск без адресной строки и мгновенный доступ с рабочего стола': 'Adres çubuğu olmadan tam ekran ve ana ekrandan tek dokunuşla açılış',
    'Установить приложение (PWA)': 'Uygulamayı Yükle (PWA)',
    'Добавить oulo на главный экран': 'oulo’yu ana ekrana ekle',
    'Установить': 'Yükle',
    'Установлено ✓': 'Yüklendi ✓',
    'Кино с эффектом присутствия': 'Sürükleyici Sinema Deneyimi',
    'Умные эффекты сами подстраиваются под каждую сцену — свет, атмосфера и отклик работают автоматически.': 'Akıllı efektler her sahneye otomatik uyum sağlar — ışık, atmosfer ve titreşim bir arada.',
    'Подписка oulo PRO активна · все возможности открыты': 'oulo PRO aktif · tüm özellikler açık',
    'Текущий план — Бесплатный': 'Mevcut plan — Ücretsiz',
    'Базовый': 'Temel',
    'Бесплатно': 'Ücretsiz',
    'Текущий': 'Mevcut',
    'Активен': 'Aktif',
    'Всё включено': 'Her şey dahil',
    'Совместный просмотр': 'Birlikte İzle',
    'Комнаты с друзьями и общий чат': 'Arkadaşlarla odalar ve canlı sohbet',
    'Подсветка экрана': 'Ortam Işığı',
    'Мягкий свет в цветах фильма': 'Film renklerine uyumlu yumuşak ışık',
    'Объёмный звук': 'Sinema Sesi',
    'Режимы «Кинозал» и «Ночь»': 'Sinema ve Gece ses modları',
    'Синхронизация': 'Cihaz Eşitleme',
    'История и пауза на всех устройствах': 'Tüm cihazlarda kaldığın yerden devam et',
    'Живые 4D-эффекты': 'Canlı 4D Efektler',
    'Молнии, взрывы и вспышки в такт сценам': 'Sahnelere uyumlu şimşek, patlama ve flaşlar',
    'Погода вокруг экрана': 'Ekran Atmosferi',
    'Снег, дождь и искры за рамками кадра': 'Çerçeve dışında kar, yağmur ve kıvılcımlar',
    'Атмосфера кинозала': 'Sinema Salonu Hissi',
    'Стерео-свет, сердцебиение и луч проектора': 'Stereo ışık, kalp atışı ve projektör ışığı',
    'Умный дом и отклик': 'Akıllı Ev ve Titreşim',
    'Синхронизация ламп и вибрация в руках': 'Akıllı lamba eşitleme ve dokunsal titreşim',
    'Спасибо за поддержку oulo! Включайте 4D-эффекты прямо в настройках плеера.': 'oulo’yu desteklediğiniz için teşekkürler! 4D efektleri oynatıcı ayarlarından açabilirsiniz.',
    'Для подключения oulo PRO обратитесь к администратору.': 'oulo PRO aktivasyonu için yönetici ile iletişime geçin.',
    'Отлично': 'Harika',
    'Автоматические 4D-эффекты для фильма доступны в подписке oulo PRO.': 'Otomatik 4D sinema efektleri oulo PRO aboneliği ile kullanılabilir.',
    'Все 4D-эффекты кинозала доступны в подписке oulo PRO.': 'Tüm 4D sinema efektleri oulo PRO aboneliği ile kullanılabilir.',
    'Скоро на сайте': 'Yakında Sitede',
    'Доступ только по прямой ссылке': 'Yalnızca davet bağlantısıyla erişim',
    'IMAX Динамика и блики': 'IMAX Zoom ve Anamorfik Parlamalar',
    'Плавный IMAX-зум на экшене и оптические анаморфные блики': 'Aksiyon sahnelerinde yumuşak IMAX zoom ve optik anamorfik lens parlamaları',
    'IMAX Динамика и блики включены': 'IMAX Zoom ve Anamorfik Parlamalar açıldı',
    'IMAX Динамика и блики выключены': 'IMAX Zoom ve Anamorfik Parlamalar kapatıldı',
    '4D Ветер по картинке': '4D Görüntü Tabanlı Rüzgar',
    'Потоки воздуха и пыли вокруг экрана по движению и цвету кадра': 'Kare hareketine ve rengine göre ekran etrafında hava akımları ve toz',
    '4D Ветер по картинке включён': '4D Görüntü Tabanlı Rüzgar açıldı',
    '4D Ветер по картинке выключен': '4D Görüntü Tabanlı Rüzgar kapatıldı',
    'Выберите фильм стрелками': 'Ok tuşlarıyla film seçin',
    'Выбор': 'Gezin',
    'Открыть': 'Seç',
    'Назад': 'Geri',
    'Озвучка и серии': 'Ses ve Bölümler',
    'Поле ввода': 'Giriş alanı',
    'Нажмите «Назад» ещё раз для выхода': 'Çıkmak için Geri tuşuna tekrar basın',
    'Перемотка': 'Sar',
    'Меню': 'Menü',
    'Пауза': 'Duraklat',
    'Громкость': 'Ses',
    'Кнопки': 'Kontroller',
    'Звук': 'Sessiz',
    'Нажать': 'Seç',
    'Скрыть': 'Gizle',
    'Полноэкранный TV-режим (Назад — выход)': 'Tam ekran TV modu (Çıkmak için Geri)'
  };

  var TR_PATTERNS = [
    [/^СЕЗОН\s+(\d+)\s*·\s*СЕРИЯ\s+(\d+)$/i, '$1. SEZON · $2. BÖLÜM'],
    [/^Сезон\s+(\d+),\s*Серия\s+(\d+)$/i, '$1. Sezon, $2. Bölüm'],
    [/^Сезон\s+(\d+)$/i, '$1. Sezon'],
    [/^Серия\s+(\d+)$/i, '$1. Bölüm'],
    [/^(\d+)\s+серия$/i, '$1. Bölüm'],
    [/^Следующая серия через\s+(\d+)с$/i, 'Sonraki bölüm $1 sn içinde'],
    [/^Громкость\s+(\d+)%(\s*\(Усиление\))?$/i, function (_, p, b) { return 'Ses %' + p + (b ? ' (Yükseltilmiş)' : ''); }],
    [/^Звук\s+(\d+)%$/i, 'Ses %$1'],
    [/^([+-]?\d+)\s+сек(\s*\([^)]+\))?$/i, '$1 sn$2'],
    [/^(\d+)\s+мин$/i, '$1 dk'],
    [/^(\d+)\s+ч\s+(\d+)\s+мин$/i, '$1 sa $2 dk'],
    [/^(\d+)\s+сезон(?:а|ов)?$/i, '$1 sezon'],
    [/^(\d+)\s+(?:чел\.?|зрител(?:ь|я|ей))$/i, '$1 izleyici'],
    [/^В комнате\s*\((\d+)\)$/i, 'Odada ($1)'],
    [/^Очередь\s*\((\d+)\)$/i, 'Sıra ($1)'],
    [/^Поиск:\s*(.+)$/i, 'Arama: $1'],
    [/^Плей$/i, 'Oynat'],
    [/^Пауза$/i, 'Duraklat'],
    [/^▶️\s*Идёт показ$/i, '▶️ Oynatılıyor'],
    [/^⏸\s*Пауза$/i, '⏸ Duraklatıldı'],
    [/^Прокси:\s*Авто$/i, 'Proxy: Oto'],
    [/^Прокси:\s*Вкл$/i, 'Proxy: Açık'],
    [/^Прокси:\s*Выкл$/i, 'Proxy: Kapalı'],
    [/^«([^»]+)» не найден в ([^.]+)\.\s*Выберите другой источник\.?$/i, '«$1» $2 kaynağında bulunamadı. Başka bir kaynak seçin.'],
    [/^Ошибка\s+([^:]+):\s*(.+)$/i, '$1 hatası: $2'],
    [/^Контент удалён на FilmCehennemi по требованию правообладателя$/i, 'Bu içerik FilmCehennemi üzerinde telif hakkı nedeniyle kaldırıldı'],
    [/^Этого фильма нет на данном источнике.*$/i, 'Bu film seçili kaynakta mevcut değil'],
    [/^Этого фильма нет на HDRezka$/i, 'Bu film HDRezka kaynağında mevcut değil'],
    [/^Выход из комнаты\.\.\.$/i, 'Odadan çıkılıyor...'],
    [/^Переключаем на (.+)\.\.\.$/i, '$1 kaynağına geçiliyor...'],
    [/^Субтитры:\s*(.+)$/i, 'Altyazı: $1'],
    [/^Качество:\s*(.+)$/i, 'Kalite: $1']
  ];

  function translateText(raw) {
    if (!raw || typeof raw !== 'string') return raw;
    if (!/[а-яА-ЯёЁ]/.test(raw)) return raw;
    var lead = raw.match(/^\s*/)[0];
    var trail = raw.match(/\s*$/)[0];
    var core = raw.trim();
    if (!core) return raw;

    if (Object.prototype.hasOwnProperty.call(TR_EXACT, core)) {
      return lead + TR_EXACT[core] + trail;
    }

    for (var i = 0; i < TR_PATTERNS.length; i++) {
      var re = TR_PATTERNS[i][0];
      var rep = TR_PATTERNS[i][1];
      if (re.test(core)) {
        return lead + core.replace(re, rep) + trail;
      }
    }

    // Inline fragments inside room sub-titles / mixed strings (e.g. "Dune · Сезон 1, Серия 2 · Дубляж")
    var out = core
      .replace(/Сезон\s+(\d+),\s*Серия\s+(\d+)/g, '$1. Sezon, $2. Bölüm')
      .replace(/\(без рекламы\)/gi, '(Reklamsız)')
      .replace(/Türkçe \(Дубляж\)/g, 'Türkçe (Dublaj)')
      .replace(/ · Дубляж\b/g, ' · Dublaj')
      .replace(/\bДубляж\b/g, 'Dublaj')
      .replace(/\bОзвучка\b/g, 'Seslendirme')
      .replace(/\bСубтитры\b/g, 'Altyazı')
      .replace(/\bФильм\b/g, 'Film')
      .replace(/\bСериал\b/g, 'Dizi');

    if (out !== core) return lead + out + trail;
    return raw;
  }

  window.__ouloTr = translateText;

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, TEXTAREA: 1, CODE: 1, PRE: 1 };
  function shouldSkipTextParent(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS[el.tagName]) return true;
    // Never overwrite user chat messages or localized TMDB movie titles/overviews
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
