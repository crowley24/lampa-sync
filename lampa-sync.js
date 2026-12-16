
/**
 * Lampa Sync 1.1.8
 * Shared Token Synchronization
 * Just+ Player / VIY / Android Lampa Timeline
 * Original Title Hash Restoration
 * Cross-device Watch History
 * Cloudflare Workers + D1
 */
(function () {
    'use strict';

    if (window.lampa_sync_plugin_118) return;
    window.lampa_sync_plugin_118 = true;

    var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';

    var COMPONENT = 'lampa_sync';

    var TOKEN_KEY = 'lampa_sync_token';
    var ENABLE_KEY = 'lampa_sync_enabled';
    var DIAGNOSTIC_KEY = 'lampa_sync_copy_diagnostic';

    var remoteHashes = {};
    var lastSaved = {};
    var initialized = false;
    var diagnosticText = '';

    // --------------------------------------------------
    // NOTIFICATIONS
    // --------------------------------------------------

    function notify(message, style, time) {
        if (window.Lampa && Lampa.Noty) {
            Lampa.Noty.show(message, {
                style: style || 'default',
                time: time || 7000
            });
        }

        console.log('[Lampa Sync]', message);
    }

    // --------------------------------------------------
    // SETTINGS
    // --------------------------------------------------

    function enabled() {
        return Lampa.Storage.get(ENABLE_KEY, true) !== false;
    }

    function getToken() {
        return String(
            Lampa.Storage.get(TOKEN_KEY, '') || ''
        ).trim();
    }

    // --------------------------------------------------
    // HTTP REQUEST
    // --------------------------------------------------

    function fetchJson(url, options, timeout) {
        timeout = timeout || 20000;

        return new Promise(function (resolve, reject) {
            var finished = false;

            var timer = setTimeout(function () {
                if (finished) return;
                finished = true;

                reject(new Error(
                    'Час очікування відповіді сервера вичерпано'
                ));
            }, timeout);

            fetch(url, options)
                .then(function (response) {
                    return response.text().then(function (text) {
                        var data;

                        try {
                            data = JSON.parse(text);
                        } catch (e) {
                            throw new Error(
                                'Некоректна відповідь сервера. HTTP ' +
                                response.status
                            );
                        }

                        if (!response.ok || data.success === false) {
                            throw new Error(
                                'HTTP ' + response.status + ': ' +
                                (data.error || data.message || 'Помилка сервера')
                            );
                        }

                        return {
                            data: data,
                            status: response.status
                        };
                    });
                })
                .then(function (result) {
                    if (finished) return;

                    finished = true;
                    clearTimeout(timer);
                    resolve(result);
                })
                .catch(function (error) {
                    if (finished) return;

                    finished = true;
                    clearTimeout(timer);
                    reject(error);
                });
        });
    }

    function request(path, method, body) {
        var token = getToken();

        if (!token) {
            return Promise.reject(
                new Error('Токен не введено')
            );
        }

        var options = {
            method: method || 'GET',
            headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            cache: 'no-store'
        };

        if (body) {
            options.body = JSON.stringify(body);
        }

        return fetchJson(API + path, options, 20000)
            .then(function (result) {
                return result.data;
            });
    }

    // --------------------------------------------------
    // CURRENT CARD
    // --------------------------------------------------

    function getCurrentCard() {
        try {
            var active = Lampa.Activity.active();

            if (active) {
                return active.movie ||
                    active.card ||
                    active.object ||
                    active;
            }
        } catch (e) {}

        return {};
    }

    function getTitle() {
        var card = getCurrentCard();

        return String(
            card.title ||
            card.name ||
            card.original_title ||
            card.original_name ||
            'Перегляд Lampa'
        );
    }

    // Назва, з якої Lampa створює справжній Timeline hash.
    function getOriginalTimelineTitle(card) {
        card = card || getCurrentCard();

        if (!card) return '';

        if (card.original_name) {
            return String(card.original_name);
        }

        return String(
            card.original_title ||
            ''
        );
    }

    // --------------------------------------------------
    // MOVIE ID DETECTION
    // --------------------------------------------------

    function makeMovieId(road) {
        if (road && road.card) {
            var id = String(road.card);

            if (
                Number(road.season) > 0 &&
                Number(road.episode) > 0
            ) {
                id += ':s' + Number(road.season);
                id += ':e' + Number(road.episode);
            }

            return id;
        }

        var card = getCurrentCard();

        if (!card || !card.id) return '';

        try {
            if (
                Lampa.Timeline &&
                typeof Lampa.Timeline.link === 'function'
            ) {
                var linked = Lampa.Timeline.link(
                    card,
                    road && road.season,
                    road && road.episode
                );

                if (linked && linked.card) {
                    var linkedId = String(linked.card);

                    var season = Number(
                        road && road.season
                    ) || Number(linked.season) || 0;

                    var episode = Number(
                        road && road.episode
                    ) || Number(linked.episode) || 0;

                    if (season > 0 && episode > 0) {
                        linkedId += ':s' + season;
                        linkedId += ':e' + episode;
                    }

                    return linkedId;
                }
            }
        } catch (error) {
            console.warn(
                '[Lampa Sync] Timeline.link error:',
                error
            );
        }

        var type = card.original_name ? 'tv' : 'movie';

        return type + '_' + String(card.id);
    }

    function getMovieType(card) {
        if (card && typeof card === 'object') {
            return card.original_name ? 'tv' : 'movie';
        }

        return /(^|_)tv_/.test(String(card))
            ? 'tv'
            : 'movie';
    }

    function parseMovieId(value) {
        var id = String(value || '');

        var episode = id.match(
            /^(.+):s(\d+):e(\d+)$/
        );

        if (episode) {
            return {
                card: episode[1],
                season: Number(episode[2]),
                episode: Number(episode[3])
            };
        }

        return {
            card: id,
            season: 0,
            episode: 0
        };
    }

    // --------------------------------------------------
    // REAL LAMPA HASH
    // --------------------------------------------------

    function makeTimelineHash(item, parsed) {
        if (!item || !item.title) return '';

        var originalTitle = String(item.title);

        var isTv = getMovieType(parsed.card) === 'tv';

        var source;

        if (isTv) {
            if (!parsed.season || !parsed.episode) {
                return '';
            }

            // Повторюємо формулу Lampa:
            // [season, separator, episode, original_name].join('')
            source = [
                parsed.season,
                parsed.season > 10 ? ':' : '',
                parsed.episode,
                originalTitle
            ].join('');
        } else {
            // Для фільмів Lampa використовує:
            // Utils.hash(card.original_title)
            source = originalTitle;
        }

        return String(Lampa.Utils.hash(source) || '');
    }

    // --------------------------------------------------
    // DIAGNOSTICS
    // --------------------------------------------------

    function safeStringify(value) {
        try {
            return JSON.stringify(value, function (key, val) {
                if (
                    /token|password|authorization|secret/i.test(key)
                ) {
                    return '[приховано]';
                }

                if (typeof val === 'function') {
                    return '[function]';
                }

                return val;
            }, 2);
        } catch (e) {
            return String(value);
        }
    }

    function saveDiagnostic(event, data, road) {
        diagnosticText =
            'LAMPA SYNC 1.1.8 DIAGNOSTICS\n' +
            '============================\n\n' +
            'ROAD DATA:\n' +
            safeStringify(road) +
            '\n\nEVENT DATA:\n' +
            safeStringify(data) +
            '\n\nCURRENT CARD:\n' +
            safeStringify(getCurrentCard()) +
            '\n\nFULL EVENT:\n' +
            safeStringify(event);
    }

    function copyDiagnostic() {
        if (!diagnosticText) {
            notify('Діагностичних даних ще немає');
            return;
        }

        if (
            navigator.clipboard &&
            navigator.clipboard.writeText
        ) {
            navigator.clipboard.writeText(diagnosticText)
                .then(function () {
                    notify('Діагностику скопійовано', 'success');
                })
                .catch(copyDiagnosticFallback);
        } else {
            copyDiagnosticFallback();
        }
    }

    function copyDiagnosticFallback() {
        var area = document.createElement('textarea');

        area.value = diagnosticText;
        area.style.position = 'fixed';
        area.style.left = '0';
        area.style.top = '0';
        area.style.width = '100%';
        area.style.height = '200px';
        area.style.zIndex = '999999';

        document.body.appendChild(area);

        area.focus();
        area.select();

        try {
            var copied = document.execCommand('copy');

            notify(
                copied
                    ? 'Діагностику скопійовано'
                    : 'Не вдалося скопіювати діагностику'
            );
        } catch (e) {
            notify('Не вдалося скопіювати текст');
        }

        area.remove();
    }

    // --------------------------------------------------
    // AUTHENTICATION
    // --------------------------------------------------

    function verifyToken(showMessage) {
        if (!getToken()) {
            if (showMessage) {
                notify('Введи спільний токен Lampa Sync', 'error');
            }

            return Promise.reject(
                new Error('Токен не введено')
            );
        }

        return request('/api/me', 'GET')
            .then(function (data) {
                notify(
                    'Lampa Sync підключено: ' +
                    (data.device_name || 'пристрій'),
                    'success'
                );

                loadRemoteHistory();

                return data;
            })
            .catch(function (error) {
                if (showMessage) {
                    notify(
                        'Помилка авторизації: ' + error.message,
                        'error',
                        10000
                    );
                }

                throw error;
            });
    }

    // --------------------------------------------------
    // SETTINGS
    // --------------------------------------------------

    function registerSettings() {
        if (!Lampa.SettingsApi) return;

        Lampa.SettingsApi.addComponent({
            component: COMPONENT,
            name: 'Lampa Sync',
            icon: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M5.6 9A7 7 0 0 1 18 6l2 6"/><path d="M18.4 15A7 7 0 0 1 6 18l-2-6"/></svg>'
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: ENABLE_KEY,
                type: 'trigger',
                default: true
            },
            field: {
                name: 'Увімкнути синхронізацію',
                description: 'Автоматична синхронізація перегляду'
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: TOKEN_KEY,
                type: 'input',
                values: '',
                placeholder: 'Встав спільний токен',
                default: ''
            },
            field: {
                name: 'Спільний токен доступу',
                description: 'Однаковий токен на всіх пристроях'
            },
            onChange: function () {
                setTimeout(function () {
                    verifyToken(true).catch(function () {});
                }, 300);
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: DIAGNOSTIC_KEY,
                type: 'trigger',
                default: false
            },
            field: {
                name: 'Скопіювати діагностику',
                description: 'Копіює дані останньої події Timeline'
            },
            onChange: function () {
                setTimeout(copyDiagnostic, 200);
            }
        });
    }

    // --------------------------------------------------
    // TIMELINE SAVE
    // --------------------------------------------------

    function saveTimeline(event) {
        if (!enabled() || !getToken()) return;

        var data = event && event.data;

        if (data && data.target === 'timeline') {
            data = data.data;
        }

        if (data && data.data && !data.road) {
            data = data.data;
        }

        if (!data || !data.road) return;

        var road = data.road;
        var hash = String(data.hash || '');

        if (hash && remoteHashes[hash]) return;

        var movieId = makeMovieId(road);

        if (!movieId) {
            saveDiagnostic(event, data, road);

            notify(
                'Прогрес отримано, але ID не знайдено. Діагностику підготовлено.'
            );

            return;
        }

        var time = Math.floor(Number(road.time) || 0);
        var duration = Math.floor(Number(road.duration) || 0);
        var percent = Number(road.percent) || 0;

        if (duration <= 0) return;
        if (time < 3 && percent < 95) return;

        var signature = [
            time,
            duration,
            Math.floor(percent)
        ].join('_');

        if (lastSaved[movieId] === signature) return;

        lastSaved[movieId] = signature;

        var currentCard = getCurrentCard();
        var originalTitle = getOriginalTimelineTitle(currentCard);

        if (!originalTitle) {
            saveDiagnostic(event, data, road);

            notify(
                'Не знайдено оригінальну назву для Timeline. Діагностику підготовлено.'
            );

            delete lastSaved[movieId];
            return;
        }

        request('/api/history', 'POST', {
            movie_id: movieId,
            movie_type: getMovieType(
                road.card || currentCard
            ),

            // Важливо: зберігаємо original_title/original_name,
            // а не локалізований title.
            title: originalTitle,

            time: time,
            duration: duration
        })
        .then(function () {
            console.log(
                '[Lampa Sync] Saved:',
                movieId,
                time,
                duration,
                originalTitle
            );

            notify(
                'Прогрес збережено: ' + getTitle(),
                'success'
            );
        })
        .catch(function (error) {
            delete lastSaved[movieId];

            console.warn(
                '[Lampa Sync] Save error:',
                error
            );

            notify(
                'Помилка збереження: ' + error.message,
                'error'
            );
        });
    }

    // --------------------------------------------------
    // REMOTE HISTORY RESTORE
    // --------------------------------------------------

    function applyRemoteItem(item) {
        if (!item || !item.movie_id) return false;

        var parsed = parseMovieId(item.movie_id);

        if (!parsed.card) return false;

        var time = Number(item.time) || 0;
        var duration = Number(item.duration) || 0;

        if (duration <= 0 || time <= 0) return false;

        var isTv = getMovieType(parsed.card) === 'tv';

        if (
            isTv &&
            (!parsed.season || !parsed.episode)
        ) {
            return false;
        }

        // Використовуємо справжній hash Lampa,
        // а не штучний hash із movie_id.
        var hash = makeTimelineHash(item, parsed);

        if (!hash) {
            console.warn(
                '[Lampa Sync] Cannot calculate Timeline hash:',
                item.movie_id,
                item.title
            );

            return false;
        }

        var params = {
            hash: hash,

            percent: Math.min(
                100,
                Math.round(time / duration * 100)
            ),

            time: time,
            duration: duration,

            updated: Number(item.updated_at || 0) * 1000,

            card: parsed.card,
            received: true
        };

        if (isTv) {
            params.season = parsed.season;
            params.episode = parsed.episode;
        }

        remoteHashes[hash] = true;

        try {
            Lampa.Timeline.update(params);

            console.log(
                '[Lampa Sync] Restored:',
                item.movie_id,
                'hash:',
                hash,
                'time:',
                time
            );

            return true;
        } catch (error) {
            console.warn(
                '[Lampa Sync] Timeline restore error:',
                error
            );

            return false;
        } finally {
            delete remoteHashes[hash];
        }
    }

    function loadRemoteHistory() {
        if (!enabled() || !getToken()) return;

        if (
            !Lampa.Timeline ||
            !Lampa.Timeline.update ||
            !Lampa.Utils ||
            !Lampa.Utils.hash
        ) {
            console.warn(
                '[Lampa Sync] Timeline API unavailable'
            );
            return;
        }

        request('/api/history', 'GET')
            .then(function (data) {
                var history = data.history || [];
                var restored = 0;
                var skipped = 0;

                history.forEach(function (item) {
                    if (applyRemoteItem(item)) {
                        restored++;
                    } else {
                        skipped++;
                    }
                });

                console.log(
                    '[Lampa Sync] History result:',
                    {
                        total: history.length,
                        restored: restored,
                        skipped: skipped
                    }
                );

                notify(
                    'Відновлено прогрес: ' + restored +
                    '. Пропущено: ' + skipped,
                    restored > 0 ? 'success' : 'default'
                );
            })
            .catch(function (error) {
                console.warn(
                    '[Lampa Sync] History load error:',
                    error.message
                );

                notify(
                    'Помилка завантаження історії: ' +
                    error.message,
                    'error'
                );
            });
    }

    // --------------------------------------------------
    // INITIALIZATION
    // --------------------------------------------------

    function init() {
        if (initialized) return;

        if (
            !window.Lampa ||
            !Lampa.SettingsApi ||
            !Lampa.Timeline ||
            !Lampa.Timeline.listener
        ) {
            return;
        }

        initialized = true;

        registerSettings();

        Lampa.Timeline.listener.follow(
            'update',
            saveTimeline
        );

        if (
            Lampa.Listener &&
            Lampa.Listener.follow
        ) {
            Lampa.Listener.follow(
                'state:changed',
                function (event) {
                    if (
                        event &&
                        event.data &&
                        event.data.target === 'timeline'
                    ) {
                        saveTimeline(event);
                    }
                }
            );
        }

        console.log(
            '[Lampa Sync] Plugin 1.1.8 initialized'
        );

        if (getToken()) {
            loadRemoteHistory();
        }
    }

    if (window.appready) {
        init();
    } else if (
        window.Lampa &&
        Lampa.Listener &&
        Lampa.Listener.follow
    ) {
        Lampa.Listener.follow(
            'app',
            function (event) {
                if (event.type === 'ready') {
                    init();
                }
            }
        );
    }

})();
