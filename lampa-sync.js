
/**
 * Lampa Sync 1.1.1
 * External Player Timeline Synchronization
 * Just+ Player / Android Lampa Timeline
 * Dual Timeline Listener + Diagnostics
 * Cloudflare Workers + D1
 */
(function () {
    'use strict';

    if (window.lampa_sync_plugin_111) return;
    window.lampa_sync_plugin_111 = true;

    var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';

    var COMPONENT = 'lampa_sync';
    var TOKEN_KEY = 'lampa_sync_token';
    var ENABLE_KEY = 'lampa_sync_enabled';

    var remoteHashes = {};
    var lastSaved = {};
    var initialized = false;

    function notify(message, style) {
        if (window.Lampa && Lampa.Noty) {
            Lampa.Noty.show(message, {
                style: style || 'default',
                time: 4000
            });
        }
    }

    function enabled() {
        return Lampa.Storage.get(ENABLE_KEY, true) !== false;
    }

    function getToken() {
        return String(
            Lampa.Storage.get(TOKEN_KEY, '') || ''
        ).trim();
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

    function getCurrentCard() {
        try {
            var active = Lampa.Activity.active();

            if (active) {
                return active.movie ||
                    active.card ||
                    active.object ||
                    {};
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

    function makeMovieId(road) {
        if (!road || !road.card) return '';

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

    function getMovieType(card) {
        return /(^|_)tv_/.test(String(card))
            ? 'tv'
            : 'movie';
    }

    // Обробка обох форматів Timeline-подій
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
            console.log(
                '[Lampa Sync] Timeline event without road:',
                event
            );
            return;
        }

        var hash = String(data.hash || '');

        if (!hash || remoteHashes[hash]) return;

        var road = data.road;
        var movieId = makeMovieId(road);

        if (!movieId) {
    console.log(
        '[Lampa Sync] ROAD DATA:',
        JSON.stringify(road)
    );

    console.log(
        '[Lampa Sync] EVENT DATA:',
        JSON.stringify(data)
    );

    console.log(
        '[Lampa Sync] CURRENT CARD:',
        JSON.stringify(getCurrentCard())
    );

    notify(
        'Lampa Sync: діагностика записана в консоль'
    );

    return;
        }

        var time = Math.floor(Number(road.time) || 0);
        var duration = Math.floor(Number(road.duration) || 0);
        var percent = Number(road.percent) || 0;

        console.log('[Lampa Sync] Timeline detected:', {
            movieId: movieId,
            time: time,
            duration: duration,
            percent: percent
        });

        if (duration <= 0) return;
        if (time < 3 && percent < 95) return;

        var signature = [
            time,
            duration,
            Math.floor(percent)
        ].join('_');

        if (lastSaved[movieId] === signature) return;

        lastSaved[movieId] = signature;

        request('/api/history', 'POST', {
            movie_id: movieId,
            movie_type: getMovieType(road.card),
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

    function init() {
        if (initialized) return;

        if (
            !window.Lampa ||
            !Lampa.SettingsApi ||
            !Lampa.Timeline ||
            !Lampa.Timeline.listener
        ) {
            console.warn(
                '[Lampa Sync] Required Lampa APIs unavailable'
            );
            return;
        }

        initialized = true;

        registerSettings();

        // Основний Timeline listener
        Lampa.Timeline.listener.follow(
            'update',
            saveTimeline
        );

        // Додатковий глобальний listener
        if (Lampa.Listener && Lampa.Listener.follow) {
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
            '[Lampa Sync] Plugin 1.1.1 initialized'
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
        Lampa.Listener.follow('app', function (event) {
            if (event.type === 'ready') init();
        });
    }

})();
