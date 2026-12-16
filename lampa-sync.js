
/**
 * Lampa Sync 1.2.6
 * Premium Settings UI
 * Shared Token Synchronization
 * Just+ Player / VIY / Android Lampa Timeline
 * Original Title Hash Restoration
 * Cross-device Watch History
 * Configurable Automatic Background History Refresh
 * Newer Progress Protection
 * Priority Save Queue
 * Abort History GET When Local Progress Changes
 * Automatic Save Retry
 * Improved GET Timeout and Request Control
 * Duplicate Connection Check Protection
 * Continue Watching Row for Lampa 3.0
 * TMDB Posters and Native Timeline Progress
 * Network Retry and Diagnostics
 * Cloudflare Workers + D1
 */
(function () {
    'use strict';

    if (window.lampa_sync_plugin_126) return;
    window.lampa_sync_plugin_126 = true;

    var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';
    var COMPONENT = 'lampa_sync';

    var TOKEN_KEY = 'lampa_sync_token';
    var ENABLE_KEY = 'lampa_sync_enabled';
    var AUTO_REFRESH_KEY = 'lampa_sync_auto_refresh';

    var DIAGNOSTIC_KEY = 'lampa_sync_copy_diagnostic';
    var DIAGNOSTIC_DATA_KEY = 'lampa_sync_diagnostic_data';
    var CHECK_KEY = 'lampa_sync_check_connection';

    var VERSION = '1.2.6';

    var SYNC_INTERVAL = 120000;
    var RETRY_MIN = 30000;
    var RETRY_MAX = 300000;

    var LOCAL_PROTECTION_TIME = 300000;
    var SAVE_RETRY_MIN = 10000;
    var SAVE_RETRY_MAX = 180000;

    var GET_TIMEOUT = 25000;
    var POST_TIMEOUT = 30000;

    var remoteHashes = {};
    var lastSaved = {};
    var lastLocalSaved = {};
    var lastRemoteState = {};
    var localChanges = {};
    var pendingSaves = {};

    var saveQueue = {};
    var saveRunning = false;
    var activeSaveId = '';
    var activeSaveSignature = '';
    var saveRetryTimer = null;
    var saveDrainTimer = null;
    var saveRetryCount = 0;

    var initialized = false;
    var diagnosticText = '';

    var historyLoading = null;
    var historyController = null;
    var historyAbortForSave = false;
    var historyLastOutcome = '';
    var historyNotifyOnComplete = false;

    var connectionCheckPromise = null;

    var syncTimer = null;
    var retryCount = 0;

    // --------------------------------------------------
    // CONTINUE WATCHING ROW
    // --------------------------------------------------

    var CONTINUE_ROW_NAME = 'lampa_sync_continue_watching';
    var CONTINUE_ROW_TITLE = 'Продовжити перегляд';

    var remoteHistoryCache = [];
    var tmdbCardCache = {};
    var continueRowRegistered = false;
    var continueRowLoading = false;
    var continueRowRefreshTimer = null;

    function isLampa3() {
        return !!(
            Lampa.Manifest &&
            Number(Lampa.Manifest.app_digital) >= 300
        );
    }

    function parseTmdbId(cardId) {
        var value = String(cardId || '');
        var type = getMovieType(value);

        var match = value.match(
            /(?:^|_)(?:movie|tv)_(\d+)$/
        );

        if (!match) {
            match = value.match(/(\d+)$/);
        }

        if (!match) return null;

        return {
            id: Number(match[1]),
            type: type
        };
    }

    function getContinueHistory() {
        var history = remoteHistoryCache.slice();

        history.sort(function (a, b) {
            return Number(b.updated_at || 0) -
                Number(a.updated_at || 0);
        });

        var result = [];
        var seen = {};

        history.forEach(function (item) {
            if (!item || !item.movie_id) return;

            var parsed = parseMovieId(item.movie_id);
            if (!parsed.card) return;

            var time = Number(item.time) || 0;
            var duration = Number(item.duration) || 0;

            if (duration <= 0 || time <= 0) return;

            var percent = time / duration * 100;

            // Не показуємо повністю переглянуті позиції.
            if (percent >= 95) return;

            // Для серіалу залишаємо тільки останню серію.
            var uniqueId = parsed.card;

            if (seen[uniqueId]) return;

            seen[uniqueId] = true;

            result.push({
                item: item,
                parsed: parsed
            });
        });

        return result.slice(0, 20);
    }

    function getTmdbCard(entry, callback) {
        var parsed = entry.parsed;
        var tmdb = parseTmdbId(parsed.card);

        if (!tmdb || !tmdb.id) {
            callback(null);
            return;
        }

        var cacheKey = tmdb.type + '_' + tmdb.id;

        if (tmdbCardCache[cacheKey]) {
            callback(tmdbCardCache[cacheKey]);
            return;
        }

        if (
            !Lampa.Api ||
            !Lampa.Api.sources ||
            !Lampa.Api.sources.tmdb ||
            typeof Lampa.Api.sources.tmdb.get !== 'function'
        ) {
            callback(null);
            return;
        }

        var method = tmdb.type + '/' + tmdb.id;
        var completed = false;

        function finish(card) {
            if (completed) return;
            completed = true;

            if (card && card.id) {
                card.source = 'tmdb';
                card.url = method;

                tmdbCardCache[cacheKey] = card;
                callback(card);
            } else {
                callback(null);
            }
        }

        try {
            Lampa.Api.sources.tmdb.get(
                method,
                {},
                function (card) {
                    finish(card);
                },
                function () {
                    finish(null);
                }
            );
        } catch (error) {
            console.warn(
                '[Lampa Sync] TMDB card error:',
                error
            );

            finish(null);
        }

        // Захист від завислого TMDB-запиту.
        setTimeout(function () {
            if (!completed) finish(null);
        }, 12000);
    }

    function refreshContinueRow() {
        if (!isLampa3()) return;

        if (continueRowRefreshTimer) {
            clearTimeout(continueRowRefreshTimer);
        }

        continueRowRefreshTimer = setTimeout(function () {
            continueRowRefreshTimer = null;

            try {
                var active = Lampa.Activity.active();

                if (
                    active &&
                    active.component === 'main' &&
                    Lampa.Activity.refresh
                ) {
                    Lampa.Activity.refresh();
                }
            } catch (e) {}
        }, 500);
    }

    function updateContinueHistory(history) {
        if (!Array.isArray(history)) return;

        var previous = JSON.stringify(
            remoteHistoryCache.map(function (item) {
                return [
                    item.movie_id,
                    item.time,
                    item.duration,
                    item.updated_at
                ].join(':');
            })
        );

        remoteHistoryCache = history.slice();

        var current = JSON.stringify(
            remoteHistoryCache.map(function (item) {
                return [
                    item.movie_id,
                    item.time,
                    item.duration,
                    item.updated_at
                ].join(':');
            })
        );

        if (previous !== current) {
            refreshContinueRow();
        }
    }

    function updateContinueItem(payload) {
        if (!payload || !payload.movie_id) return;

        var updated = false;

        for (var i = 0; i < remoteHistoryCache.length; i++) {
            if (
                remoteHistoryCache[i].movie_id ===
                payload.movie_id
            ) {
                remoteHistoryCache[i].time = payload.time;
                remoteHistoryCache[i].duration = payload.duration;
                remoteHistoryCache[i].title = payload.title;
                remoteHistoryCache[i].movie_type = payload.movie_type;
                remoteHistoryCache[i].updated_at =
                    Math.floor(Date.now() / 1000);

                updated = true;
                break;
            }
        }

        if (!updated) {
            remoteHistoryCache.push({
                movie_id: payload.movie_id,
                movie_type: payload.movie_type,
                title: payload.title,
                time: payload.time,
                duration: payload.duration,
                updated_at: Math.floor(Date.now() / 1000)
            });
        }

        refreshContinueRow();
    }

    function loadContinueRowCards(callback) {
        if (continueRowLoading) return;

        var history = getContinueHistory();

        if (!history.length) {
            callback([]);
            return;
        }

        continueRowLoading = true;

        var results = [];
        var pending = history.length;
        var finished = false;

        function completeOne(card) {
            if (card) results.push(card);

            pending--;

            if (pending <= 0 && !finished) {
                finished = true;
                continueRowLoading = false;

                // Зберігаємо порядок за датою останнього перегляду.
                results.sort(function (a, b) {
                    return Number(b._sync_updated || 0) -
                        Number(a._sync_updated || 0);
                });

                callback(results);
            }
        }

        history.forEach(function (entry) {
            getTmdbCard(entry, function (card) {
                if (!card) {
                    completeOne(null);
                    return;
                }

                var item = entry.item;

                card._sync_updated = Number(item.updated_at || 0);
                card._sync_movie_id = item.movie_id;
                card._sync_time = Number(item.time) || 0;
                card._sync_duration = Number(item.duration) || 0;

                // Джерело потрібне для штатного відкриття картки Lampa.
                card.source = 'tmdb';

                completeOne(card);
            });
        });

        setTimeout(function () {
            if (finished) return;

            finished = true;
            continueRowLoading = false;

            results.sort(function (a, b) {
                return Number(b._sync_updated || 0) -
                    Number(a._sync_updated || 0);
            });

            callback(results);
        }, 15000);
    }

    function registerContinueRow() {
        if (continueRowRegistered) return;
        if (!isLampa3()) return;

        if (
            !Lampa.ContentRows ||
            typeof Lampa.ContentRows.add !== 'function'
        ) {
            writeDiagnostic('CONTINUE ROW UNAVAILABLE', {
                reason: 'ContentRows API unavailable'
            });

            return;
        }

        var row = {
            name: CONTINUE_ROW_NAME,
            title: CONTINUE_ROW_TITLE,
            index: 1,
            screen: ['main'],

            call: function () {
                return function (call) {
                    loadContinueRowCards(function (results) {
                        if (!results.length) return;

                        call({
                            title: CONTINUE_ROW_TITLE,
                            results: results,
                            source: 'tmdb'
                        });
                    });
                };
            }
        };

        try {
            Lampa.ContentRows.add(row);
            continueRowRegistered = true;

            writeDiagnostic('CONTINUE ROW REGISTERED', {
                row: CONTINUE_ROW_NAME,
                screen: 'main',
                index: 1
            });
        } catch (error) {
            writeDiagnostic('CONTINUE ROW REGISTRATION FAILURE', {
                error: error.message
            });
        }
    }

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
    // SETTINGS HELPERS
    // --------------------------------------------------

    function enabled() {
        return Lampa.Storage.get(ENABLE_KEY, true) !== false;
    }

    function autoRefreshEnabled() {
        return Lampa.Storage.get(AUTO_REFRESH_KEY, true) !== false;
    }

    function getToken() {
        return String(
            Lampa.Storage.get(TOKEN_KEY, '') || ''
        ).trim();
    }

    // --------------------------------------------------
    // DIAGNOSTICS
    // --------------------------------------------------

    function safeStringify(value) {
        try {
            return JSON.stringify(value, function (key, val) {
                if (/token|password|authorization|secret/i.test(key)) {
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

    function writeDiagnostic(eventName, details) {
        var previous = '';

        try {
            previous = String(
                Lampa.Storage.get(DIAGNOSTIC_DATA_KEY, '') || ''
            );
        } catch (e) {}

        var entry =
            '[' + new Date().toISOString() + ']\n' +
            'EVENT: ' + eventName + '\n' +
            safeStringify(details || {}) +
            '\n\n';

        diagnosticText =
            'LAMPA SYNC ' + VERSION + ' DIAGNOSTICS\n' +
            '============================\n\n' +
            entry +
            previous;

        diagnosticText = diagnosticText.substring(0, 16000);

        try {
            Lampa.Storage.set(
                DIAGNOSTIC_DATA_KEY,
                diagnosticText
            );
        } catch (e) {
            console.warn(
                '[Lampa Sync] Diagnostic storage error:',
                e
            );
        }

        console.log(
            '[Lampa Sync] Diagnostic:',
            eventName,
            details || {}
        );
    }

    function saveDiagnostic(event, data, road) {
        writeDiagnostic('TIMELINE EVENT', {
            road: road,
            data: data,
            current_card: getCurrentCard(),
            event: event
        });
    }

    function getDiagnostic() {
        try {
            return String(
                Lampa.Storage.get(DIAGNOSTIC_DATA_KEY, '') ||
                diagnosticText ||
                ''
            );
        } catch (e) {
            return diagnosticText;
        }
    }

    function copyDiagnostic() {
        var text = getDiagnostic();

        if (!text) {
            notify('Діагностичних даних ще немає', 'default');
            return;
        }

        if (
            navigator.clipboard &&
            navigator.clipboard.writeText
        ) {
            navigator.clipboard.writeText(text)
                .then(function () {
                    notify('Діагностику скопійовано', 'success');
                })
                .catch(copyDiagnosticFallback);
        } else {
            copyDiagnosticFallback();
        }
    }

    function copyDiagnosticFallback() {
        var text = getDiagnostic();

        if (!text) {
            notify('Діагностичних даних ще немає');
            return;
        }

        var area = document.createElement('textarea');

        area.value = text;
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
    // HTTP REQUEST
    // --------------------------------------------------

    function fetchJson(url, options, timeout, externalController) {
        timeout = timeout || GET_TIMEOUT;
        options = options || {};

        return new Promise(function (resolve, reject) {
            var finished = false;
            var timer = null;
            var controller = externalController || null;

            if (
                !controller &&
                typeof AbortController !== 'undefined'
            ) {
                try {
                    controller = new AbortController();
                } catch (e) {
                    controller = null;
                }
            }

            if (controller && controller.signal) {
                options.signal = controller.signal;
            }

            function finishError(error) {
                if (finished) return;

                finished = true;

                if (timer) {
                    clearTimeout(timer);
                    timer = null;
                }

                reject(error);
            }

            timer = setTimeout(function () {
                if (finished) return;

                var error = new Error(
                    'Час очікування відповіді сервера вичерпано'
                );

                error.name = 'TimeoutError';
                error.isTimeout = true;

                if (controller) {
                    try {
                        controller.abort();
                    } catch (e) {}
                }

                finishError(error);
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
                                (
                                    data.error ||
                                    data.message ||
                                    'Помилка сервера'
                                )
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

                    if (timer) {
                        clearTimeout(timer);
                        timer = null;
                    }

                    resolve(result);
                })
                .catch(function (error) {
                    if (finished) return;

                    finishError(error);
                });
        });
    }

    function request(path, method, body, controller) {
        var token = getToken();
        method = method || 'GET';

        if (!token) {
            return Promise.reject(
                new Error('Токен не введено')
            );
        }

        var options = {
            method: method,
            headers: {
                'Authorization': 'Bearer ' + token,
                'Content-Type': 'application/json'
            },
            cache: 'no-store'
        };

        if (body) {
            options.body = JSON.stringify(body);
        }

        var timeout = method === 'POST'
            ? POST_TIMEOUT
            : GET_TIMEOUT;

        return fetchJson(
            API + path,
            options,
            timeout,
            controller
        )
            .then(function (result) {
                writeDiagnostic('HTTP SUCCESS', {
                    path: path,
                    method: method,
                    http_status: result.status,
                    success: result.data.success
                });

                return result.data;
            })
            .catch(function (error) {
                writeDiagnostic('HTTP ERROR', {
                    path: path,
                    method: method,
                    error: error.message,
                    error_name: error.name || '',
                    timeout: !!error.isTimeout,
                    aborted: error.name === 'AbortError'
                });

                throw error;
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

    function getOriginalTimelineTitle(card) {
        card = card || getCurrentCard();

        if (!card) return '';

        if (card.original_name) {
            return String(card.original_name);
        }

        return String(card.original_title || '');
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

            source = [
                parsed.season,
                parsed.season > 10 ? ':' : '',
                parsed.episode,
                originalTitle
            ].join('');
        } else {
            source = originalTitle;
        }

        return String(Lampa.Utils.hash(source) || '');
    }

    // --------------------------------------------------
    // SAVE QUEUE HELPERS
    // --------------------------------------------------

    function hasQueuedSaves() {
        return Object.keys(saveQueue).length > 0;
    }

    function scheduleSaveDrain(delay) {
        if (saveDrainTimer) {
            clearTimeout(saveDrainTimer);
        }

        saveDrainTimer = setTimeout(function () {
            saveDrainTimer = null;
            drainSaveQueue();
        }, delay || 0);
    }

    function scheduleSaveRetry(delay) {
        if (saveRetryTimer) return;

        saveRetryTimer = setTimeout(function () {
            saveRetryTimer = null;

            writeDiagnostic('SAVE RETRY START', {
                queued: Object.keys(saveQueue).length,
                retry_count: saveRetryCount
            });

            drainSaveQueue();
        }, delay);
    }

    function getSaveRetryDelay(attempt) {
        return Math.min(
            SAVE_RETRY_MAX,
            SAVE_RETRY_MIN * Math.pow(
                2,
                Math.min(Math.max(attempt - 1, 0), 5)
            )
        );
    }

    // --------------------------------------------------
    // PRIORITY: INTERRUPT HISTORY GET FOR LOCAL SAVE
    // --------------------------------------------------

    function interruptHistoryForSave(movieId) {
        if (!historyLoading || !historyController) {
            return false;
        }

        if (historyAbortForSave) return true;

        historyAbortForSave = true;

        writeDiagnostic('HISTORY LOAD INTERRUPTED FOR SAVE', {
            movie_id: movieId,
            reason: 'new_local_progress',
            action: 'abort_get'
        });

        try {
            historyController.abort();
            return true;
        } catch (error) {
            writeDiagnostic('HISTORY ABORT FAILURE', {
                movie_id: movieId,
                error: error.message
            });

            return false;
        }
    }

    // --------------------------------------------------
    // SAVE QUEUE
    // --------------------------------------------------

    function enqueueSave(movieId, payload, signature, localChangeTime) {
        var previous = saveQueue[movieId];
        var attempts = 0;

        if (previous && previous.signature === signature) {
            attempts = previous.attempts || 0;
        }

        saveQueue[movieId] = {
            movie_id: movieId,
            payload: payload,
            signature: signature,
            local_change_time: localChangeTime,
            attempts: attempts,
            queued_at: Date.now()
        };

        pendingSaves[movieId] = true;

        writeDiagnostic('SAVE QUEUED', {
            movie_id: movieId,
            time: payload.time,
            duration: payload.duration,
            queue_size: Object.keys(saveQueue).length
        });

        if (historyLoading) {
            interruptHistoryForSave(movieId);
            return;
        }

        if (!saveRetryTimer && !saveRunning) {
            scheduleSaveDrain(100);
        }
    }

    function drainSaveQueue() {
        if (saveRunning) return;
        if (!enabled() || !getToken()) return;

        if (historyLoading) {
            if (historyAbortForSave && historyController) {
                try {
                    historyController.abort();
                } catch (e) {}
            }

            return;
        }

        if (saveRetryTimer) return;

        var ids = Object.keys(saveQueue);
        if (!ids.length) return;

        var movieId = ids[0];
        var item = saveQueue[movieId];

        if (!item) return;

        delete saveQueue[movieId];

        saveRunning = true;
        activeSaveId = movieId;
        activeSaveSignature = item.signature;
        pendingSaves[movieId] = true;

        writeDiagnostic('TIMELINE SAVE ATTEMPT', {
            movie_id: movieId,
            time: item.payload.time,
            duration: item.payload.duration,
            attempt: (item.attempts || 0) + 1
        });

        request('/api/history', 'POST', item.payload)
            .then(function () {
                saveRunning = false;
                activeSaveId = '';
                activeSaveSignature = '';

                lastSaved[movieId] = item.signature;

                lastLocalSaved[movieId] = [
                    item.payload.time,
                    item.payload.duration
                ].join('_');

                if (
                    localChanges[movieId] ===
                    item.local_change_time
                ) {
                    delete localChanges[movieId];
                }

                if (!saveQueue[movieId]) {
                    delete pendingSaves[movieId];
                } else {
                    pendingSaves[movieId] = true;
                }

                saveRetryCount = 0;

                // Оновлюємо рядок після успішного локального збереження.
                updateContinueItem(item.payload);

                writeDiagnostic('TIMELINE SAVE SUCCESS', {
                    movie_id: movieId,
                    time: item.payload.time,
                    duration: item.payload.duration,
                    remaining_queue: Object.keys(saveQueue).length
                });

                console.log(
                    '[Lampa Sync] Saved:',
                    movieId,
                    item.payload.time,
                    item.payload.duration
                );

                notify(
                    'Прогрес збережено: ' + getTitle(),
                    'success'
                );

                if (hasQueuedSaves()) {
                    scheduleSaveDrain(100);
                }
            })
            .catch(function (error) {
                saveRunning = false;
                activeSaveId = '';
                activeSaveSignature = '';

                item.attempts = (item.attempts || 0) + 1;

                if (!saveQueue[movieId]) {
                    saveQueue[movieId] = item;
                }

                pendingSaves[movieId] = true;

                localChanges[movieId] =
                    item.local_change_time || Date.now();

                saveRetryCount++;

                var retryDelay = getSaveRetryDelay(item.attempts);

                writeDiagnostic('TIMELINE SAVE FAILURE', {
                    movie_id: movieId,
                    time: item.payload.time,
                    duration: item.payload.duration,
                    attempt: item.attempts,
                    retry_in_ms: retryDelay,
                    error: error.message,
                    queue_size: Object.keys(saveQueue).length
                });

                console.warn(
                    '[Lampa Sync] Save error:',
                    error
                );

                notify(
                    'Не вдалося зберегти прогрес. Повторимо автоматично.',
                    'error',
                    7000
                );

                scheduleSaveRetry(retryDelay);
            });
    }

    // --------------------------------------------------
    // AUTHENTICATION
    // --------------------------------------------------

    function verifyToken(showMessage) {
        if (connectionCheckPromise) {
            writeDiagnostic('CONNECTION CHECK ALREADY RUNNING', {
                action: 'reuse_existing_check'
            });

            return connectionCheckPromise;
        }

        if (!getToken()) {
            writeDiagnostic('AUTH ERROR', {
                error: 'Токен не введено'
            });

            if (showMessage) {
                notify(
                    'Введи спільний токен Lampa Sync',
                    'error'
                );
            }

            return Promise.reject(
                new Error('Токен не введено')
            );
        }

        writeDiagnostic('AUTH START', {
            endpoint: '/api/me',
            token_present: true
        });

        var checkPromise = request('/api/me', 'GET')
            .then(function (data) {
                writeDiagnostic('AUTH SUCCESS', {
                    user_id: data.user_id || null,
                    device_name: data.device_name || null,
                    success: data.success
                });

                notify(
                    'Lampa Sync підключено: ' +
                    (data.device_name || 'пристрій'),
                    'success'
                );

                return loadRemoteHistory(true).then(function () {
                    return data;
                });
            })
            .catch(function (error) {
                writeDiagnostic('AUTH FAILURE', {
                    error: error.message
                });

                if (showMessage) {
                    notify(
                        'Помилка підключення: ' + error.message,
                        'error',
                        10000
                    );
                }

                throw error;
            });

        connectionCheckPromise = checkPromise.then(
            function (result) {
                connectionCheckPromise = null;
                return result;
            },
            function (error) {
                connectionCheckPromise = null;
                throw error;
            }
        );

        return connectionCheckPromise;
    }

    function checkConnection() {
        writeDiagnostic('MANUAL CONNECTION CHECK', {
            enabled: enabled(),
            token_present: !!getToken(),
            api: API
        });

        if (!enabled()) {
            notify(
                'Спочатку увімкни синхронізацію',
                'error'
            );
            return;
        }

        if (!getToken()) {
            notify(
                'Спочатку введи спільний токен',
                'error'
            );
            return;
        }

        if (connectionCheckPromise) {
            notify(
                'Перевірка підключення вже виконується',
                'default'
            );
            return;
        }

        notify('Перевіряю підключення...', 'default');
        verifyToken(true).catch(function () {});
    }

    // --------------------------------------------------
    // AUTOMATIC REFRESH SETTING
    // --------------------------------------------------

    function updateAutomaticRefresh() {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }

        retryCount = 0;

        if (!autoRefreshEnabled()) {
            writeDiagnostic('AUTOMATIC SYNC DISABLED', {
                reason: 'setting_disabled',
                periodic_get: false
            });

            return;
        }

        writeDiagnostic('AUTOMATIC SYNC SETTING ENABLED', {
            interval_ms: SYNC_INTERVAL,
            next_check_ms: SYNC_INTERVAL
        });

        if (initialized) {
            scheduleHistorySync(SYNC_INTERVAL);
        }
    }

    // --------------------------------------------------
    // SETTINGS UI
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
                name: 'lampa_sync_section_general',
                type: 'title'
            },
            field: {
                name: 'ЗАГАЛЬНІ НАЛАШТУВАННЯ'
            }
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
                description: 'Дозволити збереження та відновлення прогресу перегляду'
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: AUTO_REFRESH_KEY,
                type: 'trigger',
                default: true
            },
            field: {
                name: 'Автоматичне оновлення з інших пристроїв',
                description: 'Перевіряти новий прогрес кожні 2 хвилини'
            },
            onChange: function () {
                setTimeout(updateAutomaticRefresh, 200);
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: 'lampa_sync_section_account',
                type: 'title'
            },
            field: {
                name: 'ОБЛІКОВИЙ ЗАПИС'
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
                description: 'Використовуй однаковий токен на всіх своїх пристроях'
            },
            onChange: function () {
                setTimeout(function () {
                    verifyToken(true).catch(function () {});
                }, 500);
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: CHECK_KEY,
                type: 'button'
            },
            field: {
                name: 'Перевірити підключення',
                description: 'Перевірити токен і завантажити історію перегляду'
            },
            onChange: function () {
                setTimeout(checkConnection, 100);
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: 'lampa_sync_section_diagnostics',
                type: 'title'
            },
            field: {
                name: 'ДІАГНОСТИКА'
            }
        });

        Lampa.SettingsApi.addParam({
            component: COMPONENT,
            param: {
                name: DIAGNOSTIC_KEY,
                type: 'button'
            },
            field: {
                name: 'Скопіювати діагностику',
                description: 'Скопіювати технічний звіт для пошуку та виправлення помилок'
            },
            onChange: function () {
                setTimeout(copyDiagnostic, 100);
            }
        });
    }

    // --------------------------------------------------
    // TIMELINE SAVE EVENT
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

        if (
            hash &&
            remoteHashes[hash] &&
            remoteHashes[hash] > Date.now()
        ) {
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

        if (
            saveRunning &&
            activeSaveId === movieId &&
            activeSaveSignature === signature
        ) {
            return;
        }

        if (
            saveQueue[movieId] &&
            saveQueue[movieId].signature === signature
        ) {
            return;
        }

        var currentCard = getCurrentCard();
        var originalTitle = getOriginalTimelineTitle(currentCard);

        if (!originalTitle) {
            saveDiagnostic(event, data, road);

            notify(
                'Не знайдено оригінальну назву для Timeline. Діагностику підготовлено.'
            );

            return;
        }

        var localChangeTime = Date.now();
        localChanges[movieId] = localChangeTime;

        var payload = {
            movie_id: movieId,
            movie_type: getMovieType(
                road.card || currentCard
            ),
            title: originalTitle,
            time: time,
            duration: duration
        };

        writeDiagnostic('TIMELINE SAVE START', {
            movie_id: movieId,
            time: time,
            duration: duration,
            title: originalTitle
        });

        enqueueSave(
            movieId,
            payload,
            signature,
            localChangeTime
        );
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

        if (isTv && (!parsed.season || !parsed.episode)) {
            return false;
        }

        var movieId = String(item.movie_id);
        var remoteUpdated = Number(item.updated_at || 0) * 1000;

        if (
            pendingSaves[movieId] ||
            saveQueue[movieId] ||
            (saveRunning && activeSaveId === movieId)
        ) {
            return false;
        }

        if (localChanges[movieId]) {
            var localChangeTime = localChanges[movieId];

            if (
                Date.now() - localChangeTime <
                LOCAL_PROTECTION_TIME
            ) {
                if (remoteUpdated < localChangeTime - 1500) {
                    return false;
                }

                delete localChanges[movieId];
            } else {
                delete localChanges[movieId];
            }
        }

        var localSignature = [time, duration].join('_');

        if (lastLocalSaved[movieId] === localSignature) {
            lastRemoteState[movieId] = [
                time,
                duration,
                remoteUpdated
            ].join('_');

            return false;
        }

        var remoteSignature = [
            time,
            duration,
            remoteUpdated
        ].join('_');

        if (lastRemoteState[movieId] === remoteSignature) {
            return false;
        }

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
            updated: remoteUpdated,
            card: parsed.card,
            received: true
        };

        if (isTv) {
            params.season = parsed.season;
            params.episode = parsed.episode;
        }

        var blockUntil = Date.now() + 5000;
        remoteHashes[hash] = blockUntil;

        try {
            Lampa.Timeline.update(params);

            lastRemoteState[movieId] = remoteSignature;

            console.log(
                '[Lampa Sync] Restored:',
                item.movie_id,
                'hash:',
                hash,
                'time:',
                time
            );

            setTimeout(function () {
                if (remoteHashes[hash] === blockUntil) {
                    delete remoteHashes[hash];
                }
            }, 5100);

            return true;
        } catch (error) {
            delete remoteHashes[hash];

            console.warn(
                '[Lampa Sync] Timeline restore error:',
                error
            );

            writeDiagnostic('TIMELINE RESTORE FAILURE', {
                movie_id: item.movie_id,
                error: error.message
            });

            return false;
        }
    }

    // --------------------------------------------------
    // REMOTE HISTORY LOAD
    // --------------------------------------------------

    function loadRemoteHistory(showResult) {
        if (showResult) {
            historyNotifyOnComplete = true;
        }

        if (!enabled() || !getToken()) {
            historyLastOutcome = 'disabled';

            writeDiagnostic('HISTORY NOT STARTED', {
                enabled: enabled(),
                token_present: !!getToken()
            });

            return Promise.resolve(false);
        }

        if (
            !Lampa.Timeline ||
            !Lampa.Timeline.update ||
            !Lampa.Utils ||
            !Lampa.Utils.hash
        ) {
            historyLastOutcome = 'unavailable';

            writeDiagnostic('TIMELINE API UNAVAILABLE', {});
            return Promise.resolve(false);
        }

        if (historyLoading) {
            writeDiagnostic('HISTORY LOAD ALREADY RUNNING', {
                action: 'reuse_existing_request'
            });

            return historyLoading;
        }

        if (saveRunning || hasQueuedSaves()) {
            historyLastOutcome = 'deferred';

            writeDiagnostic('HISTORY LOAD WAITING FOR SAVES', {
                save_running: saveRunning,
                queue_size: Object.keys(saveQueue).length
            });

            return Promise.resolve(false);
        }

        var controller = null;

        if (typeof AbortController !== 'undefined') {
            try {
                controller = new AbortController();
            } catch (e) {
                controller = null;
            }
        }

        historyController = controller;
        historyAbortForSave = false;
        historyLastOutcome = 'loading';

        writeDiagnostic('HISTORY LOAD START', {
            endpoint: '/api/history',
            reason: showResult ? 'manual' : 'automatic_or_startup',
            abort_supported: !!controller,
            timeout_ms: GET_TIMEOUT
        });

        var thisHistoryRequest;

        thisHistoryRequest = request(
            '/api/history',
            'GET',
            null,
            controller
        )
            .then(function (data) {
                var history = data.history || [];

                // Кешуємо історію для рядка головного екрана.
                updateContinueHistory(history);

                var restored = 0;
                var skipped = 0;

                history.forEach(function (item) {
                    if (applyRemoteItem(item)) {
                        restored++;
                    } else {
                        skipped++;
                    }
                });

                var result = {
                    total: history.length,
                    restored: restored,
                    skipped: skipped
                };

                historyLastOutcome = 'success';

                writeDiagnostic('HISTORY LOAD SUCCESS', result);

                console.log(
                    '[Lampa Sync] History result:',
                    result
                );

                if (restored > 0) {
                    notify(
                        'Оновлено прогрес: ' + restored +
                        ' із ' + history.length,
                        'success'
                    );
                } else if (historyNotifyOnComplete) {
                    notify(
                        history.length
                            ? 'Історія перевірена. Нового прогресу немає.'
                            : 'Історія перегляду поки порожня.',
                        'success'
                    );
                }

                historyNotifyOnComplete = false;

                return true;
            })
            .catch(function (error) {
                if (historyAbortForSave) {
                    historyLastOutcome = 'preempted';

                    writeDiagnostic('HISTORY LOAD PREEMPTED', {
                        reason: 'local_save_priority',
                        error: error.message
                    });

                    return false;
                }

                if (error.name === 'AbortError') {
                    historyLastOutcome = 'aborted';

                    writeDiagnostic('HISTORY LOAD ABORTED', {
                        reason: 'request_aborted',
                        error: error.message
                    });

                    return false;
                }

                historyLastOutcome = 'failure';

                writeDiagnostic('HISTORY LOAD FAILURE', {
                    endpoint: '/api/history',
                    error: error.message,
                    error_name: error.name || '',
                    timeout: !!error.isTimeout
                });

                console.warn(
                    '[Lampa Sync] History load error:',
                    error.message
                );

                notify(
                    'Помилка завантаження історії: ' +
                    error.message,
                    'error',
                    10000
                );

                historyNotifyOnComplete = false;

                return false;
            })
            .then(function (result) {
                if (historyLoading === thisHistoryRequest) {
                    historyLoading = null;
                    historyController = null;
                    historyAbortForSave = false;
                }

                if (hasQueuedSaves()) {
                    scheduleSaveDrain(0);
                }

                return result;
            });

        historyLoading = thisHistoryRequest;
        return historyLoading;
    }

    // --------------------------------------------------
    // AUTOMATIC BACKGROUND SYNCHRONIZATION
    // --------------------------------------------------

    function scheduleHistorySync(delay) {
        if (syncTimer) {
            clearTimeout(syncTimer);
            syncTimer = null;
        }

        if (!initialized || !autoRefreshEnabled()) return;

        syncTimer = setTimeout(
            runScheduledHistorySync,
            delay
        );
    }

    function runScheduledHistorySync() {
        syncTimer = null;

        if (!initialized || !autoRefreshEnabled()) return;

        if (!enabled() || !getToken()) {
            scheduleHistorySync(60000);
            return;
        }

        if (connectionCheckPromise) {
            writeDiagnostic('AUTOMATIC SYNC DEFERRED', {
                reason: 'manual_connection_check_running'
            });

            scheduleHistorySync(15000);
            return;
        }

        if (saveRunning || hasQueuedSaves()) {
            writeDiagnostic('AUTOMATIC SYNC DEFERRED', {
                reason: 'save_has_priority',
                queue_size: Object.keys(saveQueue).length
            });

            scheduleHistorySync(SYNC_INTERVAL);
            return;
        }

        writeDiagnostic('AUTOMATIC SYNC START', {
            interval: SYNC_INTERVAL,
            retry_count: retryCount,
            auto_refresh_enabled: true
        });

        loadRemoteHistory().then(function (success) {
            if (!autoRefreshEnabled()) return;

            if (success) {
                retryCount = 0;

                writeDiagnostic('AUTOMATIC SYNC SUCCESS', {
                    next_check_ms: SYNC_INTERVAL
                });

                scheduleHistorySync(SYNC_INTERVAL);
                return;
            }

            if (
                historyLastOutcome === 'preempted' ||
                historyLastOutcome === 'deferred' ||
                historyLastOutcome === 'aborted'
            ) {
                writeDiagnostic('AUTOMATIC SYNC DEFERRED', {
                    reason: historyLastOutcome,
                    next_check_ms: SYNC_INTERVAL
                });

                scheduleHistorySync(SYNC_INTERVAL);
                return;
            }

            retryCount++;

            var retryDelay = Math.min(
                RETRY_MAX,
                RETRY_MIN * Math.pow(
                    2,
                    Math.min(retryCount - 1, 4)
                )
            );

            writeDiagnostic('AUTOMATIC SYNC RETRY', {
                retry_count: retryCount,
                next_retry_ms: retryDelay,
                outcome: historyLastOutcome
            });

            scheduleHistorySync(retryDelay);
        });
    }

    function startAutomaticSync() {
        if (!initialized) return;

        retryCount = 0;

        if (!autoRefreshEnabled()) {
            writeDiagnostic('AUTOMATIC SYNC DISABLED', {
                reason: 'setting_disabled',
                periodic_get: false
            });

            return;
        }

        writeDiagnostic('AUTOMATIC SYNC ENABLED', {
            interval_ms: SYNC_INTERVAL,
            retry_min_ms: RETRY_MIN,
            retry_max_ms: RETRY_MAX
        });

        scheduleHistorySync(SYNC_INTERVAL);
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

        // Рядок додається лише в Lampa 3.0 і вище.
        registerContinueRow();

        writeDiagnostic('PLUGIN INITIALIZED', {
            version: VERSION,
            enabled: enabled(),
            token_present: !!getToken(),
            timeline_available: !!Lampa.Timeline,
            hash_available: !!(
                Lampa.Utils &&
                Lampa.Utils.hash
            ),
            automatic_sync_interval: SYNC_INTERVAL,
            automatic_refresh_enabled: autoRefreshEnabled(),
            priority_save_queue_enabled: true,
            abort_history_for_save: true,
            save_retry_enabled: true,
            improved_get_timeout: GET_TIMEOUT,
            duplicate_connection_check_protection: true,
            continue_row_enabled: continueRowRegistered
        });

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
            '[Lampa Sync] Plugin ' + VERSION + ' initialized'
        );

        // Початкове завантаження історії не залежить
        // від перемикача автоматичного оновлення.
        if (getToken()) {
            loadRemoteHistory();
        }

        startAutomaticSync();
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
