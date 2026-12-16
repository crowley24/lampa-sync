
/**
 * Lampa Sync 1.0.1
 * Cross-device watch progress synchronization
 * Cloudflare Workers + D1
 * Settings compatibility fix
 */
(function () {
    'use strict';

    if (window.lampa_sync_plugin_101) return;
    window.lampa_sync_plugin_101 = true;

    var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';
    var COMPONENT = 'lampa_sync';
    var TOKEN_KEY = 'lampa_sync_token';
    var ENABLE_KEY = 'lampa_sync_enabled';

    var activeSession = null;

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
            return Promise.reject(new Error('Токен не введено'));
        }

        var options = {
            method: method || 'GET',
            headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            cache: 'no-store'
        };

        if (body) options.body = JSON.stringify(body);

        return fetch(API + path, options).then(function (res) {
            return res.json().then(function (data) {
                if (!res.ok || data.success === false) {
                    throw new Error(data.error || 'Помилка API');
                }

                return data;
            });
        });
    }

    function verifyToken() {
        var token = getToken();

        if (!token) {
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
            })
            .catch(function (error) {
                notify(
                    'Помилка авторизації: ' + error.message,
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

    function getContent(data) {
        var movie = data.movie || data.card || {};

        var rawId =
            movie.id ||
            movie.tmdb_id ||
            movie.movie_id ||
            data.movie_id;

        if (rawId === undefined || rawId === null || rawId === '') {
            return null;
        }

        var season =
            data.season ||
            movie.season_number ||
            movie.season ||
            0;

        var episode =
            data.episode ||
            movie.episode_number ||
            movie.episode ||
            0;

        var type =
            movie.media_type ||
            movie.movie_type ||
            movie.type ||
            (movie.name || movie.original_name ? 'tv' : 'movie');

        var movieId = String(rawId);

        if (Number(season) > 0 && Number(episode) > 0) {
            movieId += ':s' + season + ':e' + episode;
        }

        return {
            movie_id: movieId,
            movie_type: String(type),
            title: String(
                movie.title ||
                movie.name ||
                data.title ||
                'Без назви'
            )
        };
    }

    function getVideo() {
        try {
            return Lampa.PlayerVideo.video();
        } catch (e) {
            return null;
        }
    }

    function cleanupSession() {
        if (!activeSession) return;

        var s = activeSession;

        try {
            Lampa.PlayerVideo.listener.remove(
                'canplay',
                s.onCanPlay
            );

            Lampa.PlayerVideo.listener.remove(
                'timeupdate',
                s.onTimeUpdate
            );

            Lampa.PlayerVideo.listener.remove(
                'pause',
                s.onPause
            );

            Lampa.PlayerVideo.listener.remove(
                'ended',
                s.onEnded
            );

            Lampa.Player.listener.remove(
                'destroy',
                s.onDestroy
            );
        } catch (e) {}

        activeSession = null;
    }

    function saveProgress(session, force) {
        if (!session || !enabled() || !getToken()) return;

        var now = Date.now();

        if (!force && now - session.lastSent < 20000) return;
        if (session.saving) return;

        var video = getVideo();

        if (!video) return;

        var time = Number(video.currentTime) || 0;
        var duration = Number(video.duration) || 0;

        if (!Number.isFinite(time) || !Number.isFinite(duration)) {
            return;
        }

        if (duration <= 0 || time < 3) return;

        session.lastSent = now;
        session.saving = true;

        request('/api/history', 'POST', {
            movie_id: session.movie_id,
            movie_type: session.movie_type,
            title: session.title,
            time: Math.floor(time),
            duration: Math.floor(duration)
        })
        .catch(function (error) {
            console.warn(
                '[Lampa Sync] Save error:',
                error.message
            );
        })
        .finally(function () {
            session.saving = false;
        });
    }

    function loadRemoteProgress(session) {
        if (!session || !enabled() || !getToken()) return;

        request('/api/history', 'GET')
            .then(function (data) {
                if (activeSession !== session) return;

                var history = data.history || [];

                var item = history.find(function (entry) {
                    return String(entry.movie_id) === session.movie_id;
                });

                if (!item) return;

                var remoteTime = Number(item.time) || 0;
                var remoteDuration = Number(item.duration) || 0;
                var video = getVideo();

                if (!video || remoteTime < 20) return;

                var localTime = Number(video.currentTime) || 0;
                var duration = Number(video.duration) || remoteDuration;

                // Do not seek if the remote position is already behind.
                if (remoteTime <= localTime + 20) return;

                // Avoid seeking to the very end of a completed video.
                if (duration > 0 && remoteTime >= duration - 30) {
                    return;
                }

                try {
                    video.currentTime = remoteTime;

                    notify(
                        'Відновлено перегляд з ' +
                        Math.floor(remoteTime / 60) + ' хв.',
                        'success'
                    );
                } catch (e) {
                    console.warn('[Lampa Sync] Seek error:', e);
                }
            })
            .catch(function (error) {
                console.warn(
                    '[Lampa Sync] Load error:',
                    error.message
                );
            });
    }

    function playerStart(data) {
        cleanupSession();

        if (!enabled() || !getToken()) return;

        var content = getContent(data || {});

        if (!content) {
            console.warn(
                '[Lampa Sync] Не вдалося визначити ID фільму'
            );
            return;
        }

        var session = {
            movie_id: content.movie_id,
            movie_type: content.movie_type,
            title: content.title,
            lastSent: 0,
            saving: false,
            remoteLoaded: false
        };

        session.onCanPlay = function () {
            if (session.remoteLoaded) return;

            session.remoteLoaded = true;
            loadRemoteProgress(session);
        };

        session.onTimeUpdate = function () {
            saveProgress(session, false);
        };

        session.onPause = function () {
            saveProgress(session, true);
        };

        session.onEnded = function () {
            saveProgress(session, true);
        };

        session.onDestroy = function () {
            saveProgress(session, true);
            cleanupSession();
        };

        activeSession = session;

        Lampa.PlayerVideo.listener.follow(
            'canplay',
            session.onCanPlay
        );

        Lampa.PlayerVideo.listener.follow(
            'timeupdate',
            session.onTimeUpdate
        );

        Lampa.PlayerVideo.listener.follow(
            'pause',
            session.onPause
        );

        Lampa.PlayerVideo.listener.follow(
            'ended',
            session.onEnded
        );

        Lampa.Player.listener.follow(
            'destroy',
            session.onDestroy
        );

        console.log(
            '[Lampa Sync] Playback:',
            session.title,
            session.movie_id
        );
    }

    function init() {
        if (!window.Lampa || !Lampa.SettingsApi) return;

        registerSettings();

        Lampa.Player.listener.follow(
            'start',
            playerStart
        );

        console.log('[Lampa Sync] Plugin 1.0.1 initialized');
    }

    if (window.appready) {
        init();
    } else {
        Lampa.Listener.follow('app', function (event) {
            if (event.type === 'ready') init();
        });
    }
})();
