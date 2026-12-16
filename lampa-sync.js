
/**
 * Lampa Sync 1.1.5
 * External Player Timeline Synchronization
 * Just+ Player / Android Lampa Timeline
 * Automatic Movie ID Detection
 * Cross-device Pairing
 * Cloudflare Workers + D1
 */
(function () {
    'use strict';

    if (window.lampa_sync_plugin_115) return;
    window.lampa_sync_plugin_115 = true;

    var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';

    var COMPONENT = 'lampa_sync';

    var TOKEN_KEY = 'lampa_sync_token';
    var ENABLE_KEY = 'lampa_sync_enabled';
    var DIAGNOSTIC_KEY = 'lampa_sync_copy_diagnostic';

    var PAIR_CODE_KEY = 'lampa_sync_pair_code';
    var PAIR_CREATE_KEY = 'lampa_sync_create_pair';
    var PAIR_JOIN_KEY = 'lampa_sync_join_pair';

    var remoteHashes = {};
    var lastSaved = {};
    var initialized = false;
    var diagnosticText = '';

    // --------------------------------------------------
    // NOTIFICATIONS
    // --------------------------------------------------

    function notify(message, style) {
        if (window.Lampa && Lampa.Noty) {
            Lampa.Noty.show(message, {
                style: style || 'default',
                time: 7000
            });
        }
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
    // API REQUEST
    // --------------------------------------------------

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

        return fetch(API + path, options).then(function (res) {
            return res.json().then(function (data) {
                if (!res.ok || data.success === false) {
                    throw new Error(
                        data.error || 'Помилка API'
                    );
                }

                return data;
            });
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

        if (!card || !card.id) {
            return '';
        }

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

                    console.log(
                        '[Lampa Sync] ID detected by Timeline.link:',
                        linkedId
                    );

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

        var fallbackId = type + '_' + String(card.id);

        console.log(
            '[Lampa Sync] ID detected by fallback:',
            fallbackId
        );

        return fallbackId;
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
        var active = getCurrentCard();

        diagnosticText =
            'LAMPA SYNC 1.1.5 DIAGNOSTICS\n' +
            '============================\n\n' +
            'ROAD DATA:\n' +
            safeStringify(road) +
            '\n\nEVENT DATA:\n' +
            safeStringify(data) +
            '\n\nCURRENT CARD:\n' +
            safeStringify(active) +
            '\n\nFULL EVENT:\n' +
            safeStringify(event);

        console.log(
            '[Lampa Sync] Diagnostic data prepared'
        );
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
                    notify(
                        'Діагностику скопійовано',
                        'success'
                    );
                })
                .catch(function () {
                    copyDiagnosticFallback();
                });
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

    function verifyToken() {
        if (!getToken()) {
            notify('Введи токен Lampa Sync');
            return;
        }

        request('/api/me', 'GET')
            .then(function (data) {
                notify(
                    'Lampa Sync підключено: ' +
                    (data.device_name || 'пристрій'),
                    'success'
                );

                loadRemoteHistory();
            })
            .catch(function (error) {
                notify(
                    'Помилка авторизації: ' +
                    error.message,
                    'error'
                );
            });
    }

    // --------------------------------------------------
    // DEVICE PAIRING
    // --------------------------------------------------

    function createPairingCode() {
        notify('Створюю код сполучення...');

        if (!getToken()) {
            notify(
                'Спочатку підключи перший пристрій через токен',
                'error'
            );
            return;
        }

        request('/api/pairing-code', 'POST', {})
            .then(function (data) {
                var code = String(
                    data.pairing_code || ''
                );

                if (!/^\d{8}$/.test(code)) {
                    throw new Error(
                        'Сервер не повернув правильний код'
                    );
                }

                notify(
                    'КОД СПОЛУЧЕННЯ: ' + code +
                    '. Дійсний 10 хвилин.',
                    'success'
                );

                if (
                    navigator.clipboard &&
                    navigator.clipboard.writeText
                ) {
                    navigator.clipboard.writeText(code)
                        .then(function () {
                            notify(
                                'Код скопійовано. Введи його на другому пристрої.',
                                'success'
                            );
                        })
                        .catch(function () {
                            console.log(
                                '[Lampa Sync] Pairing code:',
                                code
                            );
                        });
                }

                console.log(
                    '[Lampa Sync] Pairing code created'
                );
            })
            .catch(function (error) {
                notify(
                    'Помилка створення коду: ' +
                    error.message,
                    'error'
                );

                console.error(
                    '[Lampa Sync] Pairing error:',
                    error
                );
            });
    }

    function pairDevice() {
        var code = String(
            Lampa.Storage.get(PAIR_CODE_KEY, '') || ''
        ).trim();

        if (!/^\d{8}$/.test(code)) {
            notify('Введи правильний 8-значний код');
            return;
        }

        notify('Підключаю другий пристрій...');

        fetch(API + '/api/pair', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            cache: 'no-store',
            body: JSON.stringify({
                code: code,
                device_name: 'Другий пристрій Lampa'
            })
        })
        .then(function (res) {
            return res.json().then(function (data) {
                if (!res.ok || data.success === false) {
                    throw new Error(
                        data.error || 'Помилка сполучення'
                    );
                }

                return data;
            });
        })
        .then(function (data) {
            if (!data.token) {
                throw new Error(
                    'Сервер не повернув токен пристрою'
                );
            }

            Lampa.Storage.set(TOKEN_KEY, data.token);
            Lampa.Storage.set(PAIR_CODE_KEY, '');

            notify(
                'Другий пристрій успішно підключено!',
                'success'
            );

            verifyToken();
        })
        .catch(function (error) {
            notify(
                'Помилка сполучення: ' +
                error.message,
                'error'
            );
        });
    }

    // --------------------------------------------------
    // SETTINGS REGISTRATION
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

        // Токен пристрою
        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: TOKEN_KEY,
                type: 'input',
                values: '',
                placeholder: 'Встав токен пристрою',
                default: ''
            },
            field: {
                name: 'Токен доступу',
                description: 'Персональний токен цього пристрою'
            },
            onChange: function () {
                setTimeout(verifyToken, 300);
            }
        });

        // СПРАВЖНЯ КНОПКА СТВОРЕННЯ КОДУ
        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: PAIR_CREATE_KEY,
                type: 'static'
            },
            field: {
                name: 'Створити код сполучення',
                description: 'Натисни, щоб отримати одноразовий код на 10 хвилин'
            },
            onRender: function (item) {
                item.on('hover:enter', function () {
                    console.log(
                        '[Lampa Sync] Create pairing button pressed'
                    );

                    createPairingCode();
                });
            }
        });

        // Введення коду на другому пристрої
        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: PAIR_CODE_KEY,
                type: 'input',
                values: '',
                placeholder: 'Введи 8-значний код',
                default: ''
            },
            field: {
                name: 'Код сполучення',
                description: 'Введи код, створений на першому пристрої'
            }
        });

        // СПРАВЖНЯ КНОПКА ПІДКЛЮЧЕННЯ
        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: PAIR_JOIN_KEY,
                type: 'static'
            },
            field: {
                name: 'Підключити цей пристрій',
                description: 'Натисни, щоб підключити пристрій до облікового запису'
            },
            onRender: function (item) {
                item.on('hover:enter', function () {
                    pairDevice();
                });
            }
        });

        // Діагностика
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

        if (!data || !data.road) {
            return;
        }

        var road = data.road;
        var hash = String(data.hash || '');

        if (hash && remoteHashes[hash]) {
            return;
        }

        var movieId = makeMovieId(road);

        if (!movieId) {
            saveDiagnostic(event, data, road);

            notify(
                'Прогрес отримано, але ID не знайдено. Діагностику підготовлено.'
            );

            return;
        }

        var time = Math.floor(
            Number(road.time) || 0
        );

        var duration = Math.floor(
            Number(road.duration) || 0
        );

        var percent = Number(road.percent) || 0;

        console.log(
            '[Lampa Sync] Timeline detected:',
            {
                movieId: movieId,
                time: time,
                duration: duration,
                percent: percent
            }
        );

        if (duration <= 0) return;
        if (time < 3 && percent < 95) return;

        var signature = [
            time,
            duration,
            Math.floor(percent)
        ].join('_');

        if (lastSaved[movieId] === signature) {
            return;
        }

        lastSaved[movieId] = signature;

        var currentCard = getCurrentCard();

        request('/api/history', 'POST', {
            movie_id: movieId,
            movie_type: getMovieType(
                road.card || currentCard
            ),
            title: getTitle(),
            time: time,
            duration: duration
        })
        .then(function () {
            console.log(
                '[Lampa Sync] Saved:',
                movieId,
                time,
                duration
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

    function makeRemoteHash(movieId) {
        var hash = Lampa.Utils.hash(
            'lampa_sync_' + movieId
        );

        return String(hash || 1);
    }

    function applyRemoteItem(item) {
        if (!item || !item.movie_id) return;

        var parsed = parseMovieId(item.movie_id);

        if (!parsed.card) return;

        var time = Number(item.time) || 0;
        var duration = Number(item.duration) || 0;

        if (duration <= 0 || time <= 0) return;

        var isTv = getMovieType(parsed.card) === 'tv';

        if (
            isTv &&
            (!parsed.season || !parsed.episode)
        ) {
            return;
        }

        var hash = makeRemoteHash(item.movie_id);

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
        } catch (error) {
            console.warn(
                '[Lampa Sync] Timeline restore error:',
                error
            );
        }

        delete remoteHashes[hash];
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

                history.forEach(function (item) {
                    if (
                        item.movie_id &&
                        Number(item.duration) > 0
                    ) {
                        applyRemoteItem(item);
                        restored++;
                    }
                });

                console.log(
                    '[Lampa Sync] Remote history loaded:',
                    restored
                );

                notify(
                    'Синхронізовано записів: ' + restored,
                    'success'
                );
            })
            .catch(function (error) {
                console.warn(
                    '[Lampa Sync] History load error:',
                    error.message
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
            '[Lampa Sync] Plugin 1.1.5 initialized'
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
