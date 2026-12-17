/**
 * Lampa Sync 1.3.3 Diagnostic
 * Cross-device Watch History
 * Timeline Hash Restore
 * TV Episode ID Parsing
 * Just+ Player Playlist Diagnostics
 * Priority Save Queue
 * Safe Active Save Updates
 * Abort GET on Local Save
 * Immediate Save on Player Close
 * Retry & Diagnostics
 */
(function () {
'use strict';

if (window.lampa_sync_plugin_133) return;
window.lampa_sync_plugin_133 = true;

var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';
var COMPONENT = 'lampa_sync';
var VERSION = '1.3.3-diagnostic';

var KEYS = {
    token: 'lampa_sync_token',
    enabled: 'lampa_sync_enabled',
    autoRefresh: 'lampa_sync_auto_refresh',
    diagnosticBtn: 'lampa_sync_copy_diagnostic',
    diagnosticData: 'lampa_sync_diagnostic_data',
    checkConn: 'lampa_sync_check_connection',
    checkServer: 'lampa_sync_check_server',
    metrics: 'lampa_sync_diagnostic_metrics',
    errors: 'lampa_sync_diagnostic_errors'
};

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
var immediateSaveRequested = false;

var initialized = false;
var historyLoading = null;
var historyController = null;
var historyAbortForSave = false;
var historyLastOutcome = '';
var historyNotifyOnComplete = false;

var connectionCheckPromise = null;
var syncTimer = null;
var retryCount = 0;

var lastRequestMetrics = {};
var recentErrors = [];
var lastHistoryRestoreSummary = null;
var tvMetadataDiagnosticSeen = {};

var playerPlaylistDiagnosticSignature = '';

function notify(message, style, time) {
    if (window.Lampa && Lampa.Noty) {
        Lampa.Noty.show(message, {
            style: style || 'default',
            time: time || 7000
        });
    }

    console.log('[Lampa Sync]', message);
}

function isReadyForSync() {
    return enabled() && !!getToken();
}

function enabled() {
    return Lampa.Storage.get(KEYS.enabled, true) !== false;
}

function autoRefreshEnabled() {
    return Lampa.Storage.get(KEYS.autoRefresh, true) !== false;
}

function getToken() {
    return String(Lampa.Storage.get(KEYS.token, '') || '').trim();
}

function hasQueuedSaves() {
    return Object.keys(saveQueue).length > 0;
}

function readStorage(key, fallback) {
    try {
        var val = Lampa.Storage.get(key, fallback);
        return val === undefined ? fallback : val;
    } catch (e) {
        return fallback;
    }
}

function writeStorage(key, val) {
    try {
        Lampa.Storage.set(key, val);
    } catch (e) {}
}

function safeStringify(value) {
    try {
        return JSON.stringify(value, function (k, v) {
            if (/token|password|authorization|secret/i.test(k)) {
                return '[приховано]';
            }

            return typeof v === 'function'
                ? '[function]'
                : v;
        }, 2);
    } catch (e) {
        return String(value);
    }
}

function writeDiagnostic(eventName, details) {
    var prev = String(
        readStorage(KEYS.diagnosticData, '') || ''
    );

    var entry =
        '[' + new Date().toISOString() + ']\nEVENT: ' +
        eventName + '\n' +
        safeStringify(details || {}) + '\n\n';

    var full = (
        'LAMPA SYNC ' + VERSION +
        ' DIAGNOSTICS\n============================\n\n' +
        entry + prev
    ).substring(0, 16000);

    writeStorage(KEYS.diagnosticData, full);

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

/*
 * Діагностика списку епізодів Just+ Player.
 *
 * Нічого не змінює в плейлисті.
 * Не змінює поточний прогрес.
 * Не відправляє запити до API.
 */
function diagnosePlayerPlaylist(trigger, road) {
    var result = {
        trigger: trigger,
        available: false,
        playlist_type: '',
        count: 0,
        items: [],
        road: null,
        error: null
    };

    try {
        if (
            !Lampa.PlayerPlaylist ||
            typeof Lampa.PlayerPlaylist.get !== 'function'
        ) {
            result.error =
                'Lampa.PlayerPlaylist.get unavailable';
        } else {
            var playlist = Lampa.PlayerPlaylist.get();

            result.available = true;

            result.playlist_type = Array.isArray(playlist)
                ? 'array'
                : typeof playlist;

            if (Array.isArray(playlist)) {
                result.count = playlist.length;

                result.items = playlist.slice(0, 100).map(
                    function (item, index) {
                        item = item || {};

                        var url = String(item.url || '');
                        var urlHash = '';

                        try {
                            if (
                                url &&
                                Lampa.Utils &&
                                Lampa.Utils.hash
                            ) {
                                urlHash = String(
                                    Lampa.Utils.hash(url)
                                );
                            }
                        } catch (e) {}

                        return {
                            index: index,
                            keys: Object.keys(item),
                            title: item.title || item.name || null,
                            season: item.season == null
                                ? null
                                : item.season,
                            episode: item.episode == null
                                ? null
                                : item.episode,
                            id: item.id || null,
                            tmdb_id: item.tmdb_id || null,
                            imdb_id: item.imdb_id || null,
                            url_present: !!url,
                            url_hash: urlHash,
                            url_preview: url
                                ? url.split('?')[0].substring(0, 180)
                                : null
                        };
                    }
                );
            } else if (
                playlist &&
                typeof playlist === 'object'
            ) {
                result.keys = Object.keys(playlist);

                if (Array.isArray(playlist.items)) {
                    result.count = playlist.items.length;
                    result.items = playlist.items.slice(0, 100);
                }
            }
        }
    } catch (e) {
        result.error = e.message || String(e);
    }

    if (road) {
        result.road = {
            keys: Object.keys(road),
            id: road.id || null,
            card: road.card || null,
            season: road.season == null
                ? null
                : road.season,
            episode: road.episode == null
                ? null
                : road.episode,
            time: road.time || 0,
            duration: road.duration || 0,
            percent: road.percent || 0
        };
    }

    var signature = safeStringify(result);

    if (signature !== playerPlaylistDiagnosticSignature) {
        playerPlaylistDiagnosticSignature = signature;

        writeDiagnostic(
            'JUST PLAYER PLAYLIST DIAGNOSTIC',
            result
        );
    }
}

function rememberError(path, method, error, metrics) {
    recentErrors.unshift({
        time: new Date().toISOString(),
        path: path || '',
        method: method || '',
        error: error && error.message
            ? error.message
            : String(error || 'Unknown error'),
        error_name: (error && error.name) || '',
        timeout: !!(error && error.isTimeout),
        aborted: !!(error && error.name === 'AbortError'),
        response_time_ms: metrics
            ? metrics.response_time_ms
            : null,
        http_status: metrics
            ? metrics.http_status
            : null,
        request_id: metrics
            ? metrics.request_id
            : null
    });

    recentErrors = recentErrors.slice(0, 10);

    writeStorage(KEYS.errors, recentErrors);
}

function recordHttpOutcome(
    path,
    method,
    resOrErr,
    extra,
    isError
) {
    var metrics = {
        path: path,
        method: method,
        response_time_ms: isError
            ? (resOrErr.responseTimeMs || null)
            : resOrErr.duration_ms,
        http_status: isError
            ? (resOrErr.httpStatus || null)
            : resOrErr.status,
        request_id: (
            isError
                ? resOrErr.requestId
                : resOrErr.request_id
        ) || null,
        server_timing: (
            isError
                ? resOrErr.serverTiming
                : resOrErr.server_timing
        ) || null
    };

    if (!isError && extra) {
        for (var k in extra) {
            metrics[k] = extra[k];
        }
    }

    lastRequestMetrics[path] = metrics;

    writeStorage(KEYS.metrics, lastRequestMetrics);

    if (isError) {
        rememberError(path, method, resOrErr, metrics);

        writeDiagnostic('HTTP ERROR', {
            path: path,
            method: method,
            error: resOrErr.message,
            error_name: resOrErr.name || '',
            timeout: !!resOrErr.isTimeout,
            aborted: resOrErr.name === 'AbortError',
            response_time_ms: metrics.response_time_ms,
            http_status: metrics.http_status,
            request_id: metrics.request_id,
            server_timing: metrics.server_timing
        });
    } else {
        writeDiagnostic('HTTP SUCCESS', metrics);
    }

    return metrics;
}

function getDiagnostic() {
    var summary = {
        plugin_version: VERSION,
        api: API,
        enabled: enabled(),
        token_present: !!getToken(),
        automatic_refresh_enabled: autoRefreshEnabled(),
        automatic_refresh_interval_ms: SYNC_INTERVAL,
        get_timeout_ms: GET_TIMEOUT,
        post_timeout_ms: POST_TIMEOUT,
        last_requests: lastRequestMetrics,
        recent_errors: recentErrors,
        save_queue_size: Object.keys(saveQueue).length,
        save_running: saveRunning,
        active_save_id: activeSaveId || null,
        history_loading: !!historyLoading,
        history_last_outcome: historyLastOutcome,
        last_history_restore: lastHistoryRestoreSummary
    };

    var log = String(
        readStorage(KEYS.diagnosticData, '') || ''
    );

    return 'LAMPA SYNC ' + VERSION +
        ' — ПОВНА ДІАГНОСТИКА\n' +
        '============================================\n\n' +
        'ПОТОЧНИЙ СТАН:\n' +
        safeStringify(summary) +
        '\n\nЖУРНАЛ ПОДІЙ:\n' +
        '============================================\n\n' +
        log;
}

function copyDiagnostic() {
    var text = getDiagnostic();

    if (!text) {
        return notify(
            'Діагностичних даних ще немає',
            'default'
        );
    }

    if (
        navigator.clipboard &&
        navigator.clipboard.writeText
    ) {
        navigator.clipboard.writeText(text)
            .then(function () {
                notify(
                    'Діагностику скопійовано',
                    'success'
                );
            })
            .catch(function () {
                copyDiagnosticFallback(text);
            });
    } else {
        copyDiagnosticFallback(text);
    }
}

function copyDiagnosticFallback(text) {
    var area = document.createElement('textarea');

    area.value = text;

    area.style.cssText =
        'position:fixed;left:0;top:0;width:100%;' +
        'height:200px;z-index:999999';

    document.body.appendChild(area);
    area.focus();
    area.select();

    try {
        notify(
            document.execCommand('copy')
                ? 'Діагностику скопійовано'
                : 'Не вдалося скопіювати діагностику'
        );
    } catch (e) {
        notify('Не вдалося скопіювати текст');
    }

    area.remove();
}

function fetchJson(url, options, timeout, externalController) {
    timeout = timeout || GET_TIMEOUT;
    options = options || {};

    return new Promise(function (resolve, reject) {
        var finished = false;
        var started = Date.now();

        var controller = externalController ||
            (
                typeof AbortController !== 'undefined'
                    ? new AbortController()
                    : null
            );

        if (controller && controller.signal) {
            options.signal = controller.signal;
        }

        var timer = setTimeout(function () {
            var err = new Error(
                'Час очікування відповіді сервера вичерпано'
            );

            err.name = 'TimeoutError';
            err.isTimeout = true;

            if (controller) {
                try {
                    controller.abort();
                } catch (e) {}
            }

            done(err);
        }, timeout);

        function done(err, res) {
            if (finished) return;

            finished = true;
            clearTimeout(timer);

            if (err) {
                if (!err.responseTimeMs) {
                    err.responseTimeMs =
                        Date.now() - started;
                }

                reject(err);
            } else {
                resolve(res);
            }
        }

        fetch(url, options)
            .then(function (response) {
                var reqId =
                    response.headers.get('X-Request-Id') || '';

                var timing =
                    response.headers.get('Server-Timing') || '';

                var status = response.status;
                var duration = Date.now() - started;

                return response.text().then(function (text) {
                    var data;

                    try {
                        data = JSON.parse(text);
                    } catch (e) {
                        var pe = new Error(
                            'Некоректна відповідь сервера. HTTP ' +
                            status
                        );

                        pe.httpStatus = status;
                        pe.requestId = reqId;
                        pe.serverTiming = timing;
                        pe.responseTimeMs = duration;

                        throw pe;
                    }

                    if (!response.ok || data.success === false) {
                        var re = new Error(
                            'HTTP ' + status + ': ' +
                            (
                                data.error ||
                                data.message ||
                                'Помилка сервера'
                            )
                        );

                        re.httpStatus = status;
                        re.requestId = reqId;
                        re.serverTiming = timing;
                        re.responseTimeMs = duration;

                        throw re;
                    }

                    return {
                        data: data,
                        status: status,
                        duration_ms: duration,
                        request_id: reqId,
                        server_timing: timing
                    };
                });
            })
            .then(function (res) {
                done(null, res);
            })
            .catch(function (err) {
                done(err);
            });
    });
}

function request(path, method, body, controller) {
    method = method || 'GET';

    if (!getToken()) {
        return Promise.reject(
            new Error('Токен не введено')
        );
    }

    var opts = {
        method: method,
        headers: {
            'Authorization': 'Bearer ' + getToken(),
            'Content-Type': 'application/json'
        },
        cache: 'no-store'
    };

    if (body) {
        opts.body = JSON.stringify(body);
    }

    return fetchJson(
        API + path,
        opts,
        method === 'POST'
            ? POST_TIMEOUT
            : GET_TIMEOUT,
        controller
    )
        .then(function (res) {
            recordHttpOutcome(path, method, res, {
                history_count: Array.isArray(res.data.history)
                    ? res.data.history.length
                    : null,
                success: res.data.success
            }, false);

            return res.data;
        })
        .catch(function (err) {
            recordHttpOutcome(
                path,
                method,
                err,
                null,
                true
            );

            throw err;
        });
}

function getCurrentCard() {
    try {
        var active = Lampa.Activity.active();

        if (active) {
            return (
                active.movie ||
                active.card ||
                active.object ||
                active
            );
        }
    } catch (e) {}

    return {};
}

function getTitle() {
    var c = getCurrentCard();

    return String(
        c.title ||
        c.name ||
        c.original_title ||
        c.original_name ||
        'Перегляд Lampa'
    );
}

function getOriginalTimelineTitle(card) {
    card = card || getCurrentCard();

    if (!card) return '';

    return String(
        card.original_name ||
        card.original_title ||
        ''
    );
}

function getMovieType(card, fallback) {
    if (card && typeof card === 'object') {
        if (
            card.original_name ||
            card.name_original ||
            card.media_type === 'tv' ||
            card.type === 'tv'
        ) {
            return 'tv';
        }

        if (
            card.original_title ||
            card.media_type === 'movie' ||
            card.type === 'movie'
        ) {
            return 'movie';
        }
    }

    if (
        fallback === 'tv' ||
        fallback === 'movie'
    ) {
        return fallback;
    }

    var value = String(card || '');

    if (/^(tv[-_]|tv_)/i.test(value)) {
        return 'tv';
    }

    return /(^|_)tv_/.test(value)
        ? 'tv'
        : 'movie';
}

function getEpisodeData(road) {
    road = road || {};

    var season = Number(road.season) || 0;
    var episode = Number(road.episode) || 0;

    var sources = [
        road.id,
        road.card
    ];

    for (var i = 0; i < sources.length; i++) {
        if (season && episode) break;

        var value = String(sources[i] || '');

        if (!value) continue;

        var match = value.match(
            /(?:^|[-_])s(\d+)e(\d+)(?:[-_]|$)/i
        );

        if (match) {
            season = season || Number(match[1]);
            episode = episode || Number(match[2]);
        }

        var parsed = parseMovieId(value);

        season = season || parsed.season;
        episode = episode || parsed.episode;
    }

    return {
        season: season,
        episode: episode
    };
}

function getTimelineCardId(road, card) {
    road = road || {};
    card = card || {};

    var values = [
        road.card,
        road.id
    ];

    for (var i = 0; i < values.length; i++) {
        var value = String(values[i] || '');

        if (!value) continue;

        var tvMatch = value.match(
            /^tv[-_](\d+)(?:[-_]s\d+e\d+)?$/i
        );

        if (tvMatch) {
            return 'tv_' + tvMatch[1];
        }

        var movieMatch = value.match(
            /^movie[-_](\d+)(?:[-_]s\d+e\d+)?$/i
        );

        if (movieMatch) {
            return 'movie_' + movieMatch[1];
        }

        var parsed = parseMovieId(value);

        if (parsed.card && parsed.card !== value) {
            return parsed.card;
        }

        if (/^(tv|movie)_\d+$/i.test(value)) {
            return value;
        }
    }

    if (card && card.id) {
        return getMovieType(card) + '_' + String(card.id);
    }

    return '';
}

function parseMovieId(value) {
    var m = String(value || '').match(
        /^(.+):s(\d+):e(\d+)$/
    );

    return m
        ? {
            card: m[1],
            season: Number(m[2]),
            episode: Number(m[3])
        }
        : {
            card: String(value || ''),
            season: 0,
            episode: 0
        };
}

function makeMovieId(road) {
    road = road || {};

    var card = getCurrentCard() || {};
    var episodeData = getEpisodeData(road);

    var season = episodeData.season;
    var episode = episodeData.episode;

    var id = getTimelineCardId(road, card);
    var linked = null;

    try {
        if (
            Lampa.Timeline &&
            typeof Lampa.Timeline.link === 'function' &&
            card &&
            card.id
        ) {
            linked = Lampa.Timeline.link(
                card,
                season || undefined,
                episode || undefined
            );

            if (linked) {
                var linkedId = linked.card
                    ? String(linked.card)
                    : '';

                var linkedParsed = parseMovieId(linkedId);

                if (!id && linkedId) {
                    id = getTimelineCardId(
                        { card: linkedId },
                        card
                    );
                }

                season = season ||
                    Number(linked.season) ||
                    linkedParsed.season ||
                    0;

                episode = episode ||
                    Number(linked.episode) ||
                    linkedParsed.episode ||
                    0;

                if (!season || !episode) {
                    var linkedEpisode = getEpisodeData({
                        id: linkedId
                    });

                    season = season ||
                        linkedEpisode.season;

                    episode = episode ||
                        linkedEpisode.episode;
                }
            }
        }
    } catch (e) {
        console.warn(
            '[Lampa Sync] Timeline.link error:',
            e
        );
    }

    if (!id) return '';

    var parsedId = parseMovieId(id);

    if (parsedId.season && parsedId.episode) {
        return id;
    }

    if (season > 0 && episode > 0) {
        return (
            parsedId.card +
            ':s' + season +
            ':e' + episode
        );
    }

    return parsedId.card || id;
}

function makeTimelineHash(item, parsed) {
    if (!item || !item.title) return '';

    var title = String(item.title);

    var isTv = getMovieType(
        parsed.card,
        item.movie_type
    ) === 'tv';

    var source = title;

    if (isTv) {
        if (!parsed.season || !parsed.episode) {
            return '';
        }

        source = [
            parsed.season,
            parsed.season > 10 ? ':' : '',
            parsed.episode,
            title
        ].join('');
    }

    return String(
        Lampa.Utils.hash(source) || ''
    );
}

function abortActiveHistory(reason) {
    if (!historyLoading || !historyController) {
        return false;
    }

    if (historyAbortForSave) return true;

    historyAbortForSave = true;

    writeDiagnostic(
        'HISTORY LOAD INTERRUPTED FOR SAVE',
        {
            movie_id: reason,
            reason: 'new_local_progress',
            action: 'abort_get'
        }
    );

    try {
        historyController.abort();
        return true;
    } catch (e) {
        writeDiagnostic(
            'HISTORY ABORT FAILURE',
            {
                movie_id: reason,
                error: e.message
            }
        );

        return false;
    }
}

function scheduleSaveDrain(delay) {
    if (saveDrainTimer) {
        clearTimeout(saveDrainTimer);
    }

    saveDrainTimer = setTimeout(function () {
        saveDrainTimer = null;
        drainSaveQueue();
    }, immediateSaveRequested ? 0 : (delay || 0));
}

function getRetryDelay(min, max, attempt, capExp) {
    return Math.min(
        max,
        min * Math.pow(
            2,
            Math.min(
                Math.max(attempt - 1, 0),
                capExp
            )
        )
    );
}

function flushSaveQueueImmediately() {
    if (!isReadyForSync() || !hasQueuedSaves()) {
        immediateSaveRequested = false;

        if (!hasQueuedSaves()) {
            writeDiagnostic(
                'PLAYER CLOSE — NO QUEUED SAVES',
                {
                    save_running: saveRunning,
                    history_loading: !!historyLoading
                }
            );
        }

        return;
    }

    immediateSaveRequested = true;

    writeDiagnostic(
        'PLAYER CLOSED — IMMEDIATE SAVE',
        {
            queued: Object.keys(saveQueue).length,
            save_running: saveRunning,
            history_loading: !!historyLoading
        }
    );

    if (saveRetryTimer) {
        clearTimeout(saveRetryTimer);
        saveRetryTimer = null;
    }

    if (saveDrainTimer) {
        clearTimeout(saveDrainTimer);
        saveDrainTimer = null;
    }

    if (historyLoading) {
        abortActiveHistory('player_close');
        return;
    }

    if (!saveRunning) {
        drainSaveQueue();
    }
}

function enqueueSave(
    movieId,
    payload,
    signature,
    localChangeTime
) {
    var prev = saveQueue[movieId];

    saveQueue[movieId] = {
        movie_id: movieId,
        payload: payload,
        signature: signature,
        local_change_time: localChangeTime,
        attempts: prev && prev.signature === signature
            ? (prev.attempts || 0)
            : 0,
        queued_at: Date.now()
    };

    pendingSaves[movieId] = true;

    writeDiagnostic('SAVE QUEUED', {
        movie_id: movieId,
        time: payload.time,
        duration: payload.duration,
        queue_size: Object.keys(saveQueue).length,
        active_same_movie: (
            saveRunning &&
            activeSaveId === movieId
        )
    });

    if (historyLoading) {
        abortActiveHistory(movieId);
    } else if (!saveRetryTimer && !saveRunning) {
        scheduleSaveDrain(
            immediateSaveRequested ? 0 : 100
        );
    }
}

function drainSaveQueue() {
    if (saveRunning) return;

    if (!isReadyForSync()) {
        immediateSaveRequested = false;
        return;
    }

    if (historyLoading) {
        if (
            historyAbortForSave &&
            historyController
        ) {
            try {
                historyController.abort();
            } catch (e) {}
        }

        return;
    }

    if (saveRetryTimer) {
        if (!immediateSaveRequested) return;

        clearTimeout(saveRetryTimer);
        saveRetryTimer = null;
    }

    var ids = Object.keys(saveQueue);

    if (!ids.length) {
        immediateSaveRequested = false;
        return;
    }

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
        attempt: (item.attempts || 0) + 1,
        immediate: immediateSaveRequested
    });

    request('/api/history', 'POST', item.payload)
        .then(function () {
            saveRunning = false;
            activeSaveId = '';
            activeSaveSignature = '';

            lastSaved[movieId] = item.signature;

            lastLocalSaved[movieId] =
                item.payload.time +
                '_' +
                item.payload.duration;

            if (
                localChanges[movieId] ===
                item.local_change_time
            ) {
                delete localChanges[movieId];
            }

            if (!saveQueue[movieId]) {
                delete pendingSaves[movieId];
            }

            saveRetryCount = 0;

            writeDiagnostic(
                'TIMELINE SAVE SUCCESS',
                {
                    movie_id: movieId,
                    time: item.payload.time,
                    duration: item.payload.duration,
                    remaining_queue:
                        Object.keys(saveQueue).length
                }
            );

            notify(
                'Прогрес збережено: ' + getTitle(),
                'success'
            );

            if (hasQueuedSaves()) {
                scheduleSaveDrain(
                    immediateSaveRequested ? 0 : 100
                );
            } else {
                immediateSaveRequested = false;
            }
        })
        .catch(function (error) {
            saveRunning = false;
            activeSaveId = '';
            activeSaveSignature = '';

            item.attempts =
                (item.attempts || 0) + 1;

            var queued = saveQueue[movieId];

            if (!queued) {
                saveQueue[movieId] = item;
            } else if (
                queued.signature === item.signature
            ) {
                queued.attempts = Math.max(
                    queued.attempts || 0,
                    item.attempts
                );
            }

            pendingSaves[movieId] = true;

            if (
                !localChanges[movieId] ||
                localChanges[movieId] <
                    item.local_change_time
            ) {
                localChanges[movieId] =
                    item.local_change_time || Date.now();
            }

            saveRetryCount++;
            immediateSaveRequested = false;

            var retryItem =
                saveQueue[movieId] || item;

            var delay = getRetryDelay(
                SAVE_RETRY_MIN,
                SAVE_RETRY_MAX,
                retryItem.attempts || 1,
                5
            );

            writeDiagnostic(
                'TIMELINE SAVE FAILURE',
                {
                    movie_id: movieId,
                    attempt: retryItem.attempts || 1,
                    retry_in_ms: delay,
                    newer_item_preserved: !!queued &&
                        queued.signature !== item.signature,
                    error: error.message
                }
            );

            notify(
                'Не вдалося зберегти прогрес. Повторимо автоматично.',
                'error',
                7000
            );

            if (!saveRetryTimer) {
                saveRetryTimer = setTimeout(
                    function () {
                        saveRetryTimer = null;

                        writeDiagnostic(
                            'SAVE RETRY START',
                            {
                                queued:
                                    Object.keys(saveQueue).length,
                                retry_count: saveRetryCount
                            }
                        );

                        drainSaveQueue();
                    },
                    delay
                );
            }
        });
}

function verifyToken(showMessage) {
    if (connectionCheckPromise) {
        writeDiagnostic(
            'CONNECTION CHECK ALREADY RUNNING',
            {
                action: 'reuse_existing_check'
            }
        );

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

    var p = request('/api/me', 'GET')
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

            return loadRemoteHistory(true).then(
                function () {
                    return data;
                }
            );
        })
        .catch(function (err) {
            writeDiagnostic('AUTH FAILURE', {
                error: err.message
            });

            if (showMessage) {
                notify(
                    'Помилка підключення: ' + err.message,
                    'error',
                    10000
                );
            }

            throw err;
        });

    connectionCheckPromise = p.finally(
        function () {
            connectionCheckPromise = null;
        }
    );

    return connectionCheckPromise;
}

function checkConnection() {
    if (!enabled()) {
        return notify(
            'Спочатку увімкни синхронізацію',
            'error'
        );
    }

    if (!getToken()) {
        return notify(
            'Спочатку введи спільний токен',
            'error'
        );
    }

    if (connectionCheckPromise) {
        return notify(
            'Перевірка підключення вже виконується',
            'default'
        );
    }

    notify('Перевіряю підключення...', 'default');

    verifyToken(true).catch(function () {});
}

function checkServer() {
    var started = Date.now();

    writeDiagnostic('SERVER CHECK START', {
        endpoint: '/api/status',
        api: API,
        timeout_ms: GET_TIMEOUT
    });

    notify(
        'Перевіряю сервер і базу даних...',
        'default'
    );

    fetchJson(
        API + '/api/status',
        {
            method: 'GET',
            cache: 'no-store'
        },
        GET_TIMEOUT
    )
        .then(function (res) {
            recordHttpOutcome(
                '/api/status',
                'GET',
                res,
                {
                    server_version:
                        res.data.version || null,
                    server_status:
                        res.data.status || null,
                    database:
                        res.data.database === true,
                    success:
                        res.data.success === true
                },
                false
            );

            notify(
                'Сервер доступний: ' +
                res.duration_ms + ' мс',
                'success'
            );
        })
        .catch(function (err) {
            if (!err.responseTimeMs) {
                err.responseTimeMs =
                    Date.now() - started;
            }

            recordHttpOutcome(
                '/api/status',
                'GET',
                err,
                null,
                true
            );

            notify(
                'Помилка перевірки сервера: ' +
                err.message,
                'error',
                10000
            );
        });
}

function registerSettings() {
    if (!Lampa.SettingsApi) return;

    Lampa.SettingsApi.addComponent({
        component: COMPONENT,
        name: 'Lampa Sync',
        icon:
            '<svg viewBox="0 0 24 24" width="24" height="24" ' +
            'fill="none" stroke="currentColor" stroke-width="2">' +
            '<path d="M20 7v5h-5"/>' +
            '<path d="M4 17v-5h5"/>' +
            '<path d="M5.6 9A7 7 0 0 1 18 6l2 6"/>' +
            '<path d="M18.4 15A7 7 0 0 1 6 18l-2-6"/>' +
            '</svg>'
    });

    var items = [
        {
            title: 'ЗАГАЛЬНІ НАЛАШТУВАННЯ',
            name: 'lampa_sync_section_general'
        },
        {
            name: KEYS.enabled,
            type: 'trigger',
            default: true,
            label: 'Увімкнути синхронізацію',
            desc:
                'Дозволити збереження та відновлення ' +
                'прогресу перегляду'
        },
        {
            name: KEYS.autoRefresh,
            type: 'trigger',
            default: true,
            label:
                'Автоматичне оновлення з інших пристроїв',
            desc:
                'Перевіряти новий прогрес кожні 2 хвилини. ' +
                'Можна вимкнути.',
            onChange: function () {
                setTimeout(
                    updateAutomaticRefresh,
                    200
                );
            }
        },
        {
            title: 'ОБЛІКОВИЙ ЗАПИС',
            name: 'lampa_sync_section_account'
        },
        {
            name: KEYS.token,
            type: 'input',
            values: '',
            placeholder: 'Встав спільний токен',
            default: '',
            label: 'Спільний токен доступу',
            desc:
                'Використовуй однаковий токен ' +
                'на всіх своїх пристроях',
            onChange: function () {
                setTimeout(function () {
                    verifyToken(true).catch(
                        function () {}
                    );
                }, 500);
            }
        },
        {
            name: KEYS.checkConn,
            type: 'button',
            label: 'Перевірити підключення',
            desc:
                'Перевірити токен, отримати історію ' +
                'та виміряти час відповіді API',
            onChange: function () {
                setTimeout(checkConnection, 100);
            }
        },
        {
            name: KEYS.checkServer,
            type: 'button',
            label: 'Перевірити сервер',
            desc:
                'Перевірити доступність Worker ' +
                'і бази даних без перевірки токена',
            onChange: function () {
                setTimeout(checkServer, 100);
            }
        },
        {
            title: 'ДІАГНОСТИКА',
            name: 'lampa_sync_section_diagnostics'
        },
        {
            name: KEYS.diagnosticBtn,
            type: 'button',
            label: 'Скопіювати діагностику',
            desc:
                'Скопіювати час відповіді API, Request ID, ' +
                'історію помилок і журнал подій',
            onChange: function () {
                setTimeout(copyDiagnostic, 100);
            }
        }
    ];

    items.forEach(function (item) {
        if (item.title) {
            Lampa.SettingsApi.addParam({
                component: COMPONENT,
                param: {
                    name: item.name,
                    type: 'title'
                },
                field: {
                    name: item.title
                }
            });

            return;
        }

        var param = {
            name: item.name,
            type: item.type
        };

        if ('default' in item) {
            param.default = item.default;
        }

        if ('values' in item) {
            param.values = item.values;
        }

        if ('placeholder' in item) {
            param.placeholder = item.placeholder;
        }

        var entry = {
            component: COMPONENT,
            param: param,
            field: {
                name: item.label,
                description: item.desc
            }
        };

        if (item.onChange) {
            entry.onChange = item.onChange;
        }

        Lampa.SettingsApi.addParam(entry);
    });
}

function saveTimeline(event) {
    if (!isReadyForSync()) return;

    var data = event && event.data;

    if (data && data.target === 'timeline') {
        data = data.data;
    }

    if (data && data.data && !data.road) {
        data = data.data;
    }

    if (!data || !data.road) return;

    var road = data.road;
    var card = getCurrentCard();

    diagnosePlayerPlaylist(
        'timeline_update',
        road
    );

    var episodeData = getEpisodeData(road);

    var s = episodeData.season;
    var e = episodeData.episode;

    var roadId = String(
        road.id || road.card || ''
    );

    var type = getMovieType(
        roadId,
        getMovieType(card)
    );

    if (type === 'tv' && (!s || !e)) {
        var dKey = String(
            road.card ||
            road.id ||
            card.id ||
            'unknown'
        );

        if (!tvMetadataDiagnosticSeen[dKey]) {
            tvMetadataDiagnosticSeen[dKey] = true;

            writeDiagnostic(
                'TV TIMELINE METADATA MISSING',
                {
                    problem:
                        'season_or_episode_not_provided',
                    missing_season: !s,
                    missing_episode: !e,
                    road: road,
                    current_card: card
                }
            );
        }
    }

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

        return notify(
            'Прогрес отримано, але ID не знайдено. ' +
            'Діагностику підготовлено.'
        );
    }

    var time = Math.floor(
        Number(road.time) || 0
    );

    var duration = Math.floor(
        Number(road.duration) || 0
    );

    var percent = Number(road.percent) || 0;

    if (
        duration <= 0 ||
        (time < 3 && percent < 95)
    ) {
        return;
    }

    var signature = [
        time,
        duration,
        Math.floor(percent)
    ].join('_');

    if (lastSaved[movieId] === signature) {
        return;
    }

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

    var originalTitle =
        getOriginalTimelineTitle(card);

    if (!originalTitle) {
        saveDiagnostic(event, data, road);

        return notify(
            'Не знайдено оригінальну назву для Timeline. ' +
            'Діагностику підготовлено.'
        );
    }

    var now = Date.now();

    localChanges[movieId] = now;

    var payload = {
        movie_id: movieId,
        movie_type: type,
        title: originalTitle,
        time: time,
        duration: duration
    };

    writeDiagnostic('TIMELINE SAVE START', {
        movie_id: movieId,
        movie_type: payload.movie_type,
        season: s || null,
        episode: e || null,
        source_id: road.id || null,
        time: time,
        duration: duration,
        title: originalTitle
    });

    enqueueSave(
        movieId,
        payload,
        signature,
        now
    );
}

function makeRestoreResult(
    status,
    reason,
    item,
    error
) {
    item = item && typeof item === 'object'
        ? item
        : {};

    var out = {
        status: status,
        reason: reason,
        movie_id: item.movie_id || null,
        title: item.title || null,
        movie_type: item.movie_type || null,
        time: Number(item.time) || 0,
        duration: Number(item.duration) || 0
    };

    if (error) {
        out.error = error.message
            ? error.message
            : String(error);

        out.error_name = error.name || '';
    }

    return out;
}

function applyRemoteItem(item) {
    if (!item || typeof item !== 'object') {
        return makeRestoreResult(
            'skipped',
            'invalid_item',
            item
        );
    }

    if (!item.movie_id) {
        return makeRestoreResult(
            'skipped',
            'invalid_movie_id',
            item
        );
    }

    var parsed = parseMovieId(item.movie_id);

    if (!parsed.card) {
        return makeRestoreResult(
            'skipped',
            'invalid_movie_id',
            item
        );
    }

    var time = Number(item.time) || 0;
    var duration = Number(item.duration) || 0;

    if (time <= 0 || duration <= 0) {
        return makeRestoreResult(
            'skipped',
            'invalid_time_or_duration',
            item
        );
    }

    var isTv = getMovieType(
        parsed.card,
        item.movie_type
    ) === 'tv';

    if (
        isTv &&
        (!parsed.season || !parsed.episode)
    ) {
        return makeRestoreResult(
            'skipped',
            'invalid_tv_episode',
            item
        );
    }

    var movieId = String(item.movie_id);

    var remoteUpdated =
        Number(item.updated_at || 0) * 1000;

    if (
        pendingSaves[movieId] ||
        saveQueue[movieId] ||
        (
            saveRunning &&
            activeSaveId === movieId
        )
    ) {
        return makeRestoreResult(
            'skipped',
            'pending_local_save',
            item
        );
    }

    if (localChanges[movieId]) {
        if (
            Date.now() - localChanges[movieId] <
            LOCAL_PROTECTION_TIME
        ) {
            if (
                remoteUpdated <
                localChanges[movieId] - 1500
            ) {
                return makeRestoreResult(
                    'skipped',
                    'protected_newer_local',
                    item
                );
            }
        }

        delete localChanges[movieId];
    }

    var remoteSig = [
        time,
        duration,
        remoteUpdated
    ].join('_');

    if (
        lastLocalSaved[movieId] ===
        time + '_' + duration
    ) {
        lastRemoteState[movieId] = remoteSig;

        return makeRestoreResult(
            'skipped',
            'same_as_last_local_save',
            item
        );
    }

    if (lastRemoteState[movieId] === remoteSig) {
        return makeRestoreResult(
            'skipped',
            'already_applied_remote_state',
            item
        );
    }

    var hash = '';

    try {
        hash = makeTimelineHash(item, parsed);
    } catch (e) {
        writeDiagnostic(
            'TIMELINE HASH ERROR',
            {
                movie_id: movieId,
                error: e.message || String(e)
            }
        );

        return makeRestoreResult(
            'error',
            'timeline_hash_error',
            item,
            e
        );
    }

    if (!hash) {
        return makeRestoreResult(
            'skipped',
            'invalid_timeline_hash',
            item
        );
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

        lastRemoteState[movieId] = remoteSig;

        setTimeout(function () {
            if (remoteHashes[hash] === blockUntil) {
                delete remoteHashes[hash];
            }
        }, 5100);

        return makeRestoreResult(
            'restored',
            'timeline_updated',
            item
        );
    } catch (e) {
        delete remoteHashes[hash];

        writeDiagnostic(
            'TIMELINE RESTORE FAILURE',
            {
                movie_id: movieId,
                error: e.message || String(e)
            }
        );

        return makeRestoreResult(
            'error',
            'timeline_update_error',
            item,
            e
        );
    }
}

function loadRemoteHistory(showResult) {
    if (showResult) {
        historyNotifyOnComplete = true;
    }

    if (!isReadyForSync()) {
        historyLastOutcome = 'disabled';
        return Promise.resolve(false);
    }

    if (
        !Lampa.Timeline ||
        !Lampa.Timeline.update ||
        !Lampa.Utils ||
        !Lampa.Utils.hash
    ) {
        historyLastOutcome = 'unavailable';
        return Promise.resolve(false);
    }

    if (historyLoading) {
        return historyLoading;
    }

    if (saveRunning || hasQueuedSaves()) {
        historyLastOutcome = 'deferred';
        return Promise.resolve(false);
    }

    var controller =
        typeof AbortController !== 'undefined'
            ? new AbortController()
            : null;

    historyController = controller;
    historyAbortForSave = false;
    historyLastOutcome = 'loading';

    writeDiagnostic('HISTORY LOAD START', {
        endpoint: '/api/history',
        reason: showResult
            ? 'manual'
            : 'automatic_or_startup',
        timeout_ms: GET_TIMEOUT
    });

    var req = request(
        '/api/history',
        'GET',
        null,
        controller
    )
        .then(function (data) {
            var history = data.history || [];

            var restored = 0;
            var skipped = 0;
            var errors = 0;

            var reasonCounts = {};
            var itemResults = [];

            history.forEach(function (item) {
                var r;

                try {
                    r = applyRemoteItem(item);
                } catch (e) {
                    r = makeRestoreResult(
                        'error',
                        'unexpected_restore_error',
                        item,
                        e
                    );
                }

                if (r.status === 'restored') {
                    restored++;
                } else if (r.status === 'error') {
                    errors++;
                } else {
                    skipped++;
                }

                reasonCounts[r.reason] =
                    (reasonCounts[r.reason] || 0) + 1;

                itemResults.push(r);
            });

            var m =
                lastRequestMetrics['/api/history'] || {};

            var summary = {
                total: history.length,
                restored: restored,
                skipped: skipped,
                errors: errors,
                reason_counts: reasonCounts,
                item_results: itemResults,
                response_time_ms:
                    m.response_time_ms || null,
                request_id: m.request_id || null
            };

            lastHistoryRestoreSummary = summary;
            historyLastOutcome = 'success';

            writeDiagnostic(
                'HISTORY LOAD SUCCESS',
                summary
            );

            if (restored > 0) {
                notify(
                    'Оновлено прогрес: ' +
                    restored + ' із ' +
                    history.length,
                    'success'
                );
            } else if (historyNotifyOnComplete) {
                notify(
                    history.length
                        ? 'Історія перевірена. ' +
                          'Нового прогресу немає.'
                        : 'Історія перегляду поки порожня.',
                    'success'
                );
            }

            historyNotifyOnComplete = false;

            return true;
        })
        .catch(function (err) {
            historyNotifyOnComplete = false;

            if (historyAbortForSave) {
                historyLastOutcome = 'preempted';

                writeDiagnostic(
                    'HISTORY LOAD PREEMPTED',
                    {
                        reason: 'local_save_priority',
                        error: err.message
                    }
                );

                return false;
            }

            if (err.name === 'AbortError') {
                historyLastOutcome = 'aborted';

                writeDiagnostic(
                    'HISTORY LOAD ABORTED',
                    {
                        reason: 'request_aborted',
                        error: err.message
                    }
                );

                return false;
            }

            historyLastOutcome = 'failure';

            writeDiagnostic(
                'HISTORY LOAD FAILURE',
                {
                    endpoint: '/api/history',
                    error: err.message,
                    timeout: !!err.isTimeout
                }
            );

            notify(
                'Помилка завантаження історії: ' +
                err.message,
                'error',
                10000
            );

            return false;
        })
        .then(function (ok) {
            if (historyLoading === req) {
                historyLoading = null;
                historyController = null;
                historyAbortForSave = false;
            }

            if (hasQueuedSaves()) {
                scheduleSaveDrain(
                    immediateSaveRequested ? 0 : 100
                );
            } else if (!saveRunning) {
                immediateSaveRequested = false;
            }

            return ok;
        });

    historyLoading = req;

    return req;
}

function scheduleHistorySync(delay) {
    if (syncTimer) {
        clearTimeout(syncTimer);
    }

    syncTimer = null;

    if (
        !initialized ||
        !autoRefreshEnabled()
    ) {
        return;
    }

    syncTimer = setTimeout(function () {
        syncTimer = null;

        if (
            !initialized ||
            !autoRefreshEnabled()
        ) {
            return;
        }

        if (!isReadyForSync()) {
            return scheduleHistorySync(60000);
        }

        if (connectionCheckPromise) {
            return scheduleHistorySync(15000);
        }

        if (saveRunning || hasQueuedSaves()) {
            return scheduleHistorySync(SYNC_INTERVAL);
        }

        loadRemoteHistory().then(function (ok) {
            if (!autoRefreshEnabled()) return;

            if (
                ok ||
                [
                    'preempted',
                    'deferred',
                    'aborted'
                ].indexOf(historyLastOutcome) !== -1
            ) {
                retryCount = 0;

                return scheduleHistorySync(
                    SYNC_INTERVAL
                );
            }

            retryCount++;

            scheduleHistorySync(
                getRetryDelay(
                    RETRY_MIN,
                    RETRY_MAX,
                    retryCount,
                    4
                )
            );
        });
    }, delay);
}

function updateAutomaticRefresh() {
    if (syncTimer) {
        clearTimeout(syncTimer);
        syncTimer = null;
    }

    retryCount = 0;

    if (
        initialized &&
        autoRefreshEnabled()
    ) {
        scheduleHistorySync(SYNC_INTERVAL);
    }
}

function init() {
    if (initialized) return;

    if (
        !window.Lampa ||
        !Lampa.SettingsApi ||
        !Lampa.Timeline ||
        !Lampa.Timeline.listener
    ) {
        return false;
    }

    initialized = true;

    var storedMetrics =
        readStorage(KEYS.metrics, {});

    var storedErrors =
        readStorage(KEYS.errors, []);

    lastRequestMetrics =
        storedMetrics &&
        typeof storedMetrics === 'object' &&
        !Array.isArray(storedMetrics)
            ? storedMetrics
            : {};

    recentErrors = Array.isArray(storedErrors)
        ? storedErrors.slice(0, 10)
        : [];

    registerSettings();

    Lampa.Timeline.listener.follow(
        'update',
        saveTimeline
    );

    if (
        Lampa.Player &&
        Lampa.Player.listener &&
        typeof Lampa.Player.listener.follow === 'function'
    ) {
        try {
            Lampa.Player.listener.follow(
                'close',
                function () {
                    diagnosePlayerPlaylist(
                        'player_close'
                    );

                    writeDiagnostic(
                        'PLAYER CLOSE EVENT RECEIVED',
                        {
                            queued:
                                Object.keys(saveQueue).length,
                            save_running: saveRunning,
                            history_loading: !!historyLoading
                        }
                    );

                    flushSaveQueueImmediately();
                }
            );
        } catch (e) {}
    }

    if (
        Lampa.Listener &&
        Lampa.Listener.follow
    ) {
        Lampa.Listener.follow(
            'state:changed',
            function (ev) {
                if (
                    ev &&
                    ev.data &&
                    ev.data.target === 'timeline'
                ) {
                    saveTimeline(ev);
                }
            }
        );
    }

    writeDiagnostic('PLUGIN INITIALIZED', {
        version: VERSION,
        enabled: enabled(),
        token_present: !!getToken()
    });

    if (getToken()) {
        loadRemoteHistory();
    }

    updateAutomaticRefresh();

    return true;
}

function start() {
    if (init()) return;

    if (
        window.Lampa &&
        Lampa.Listener &&
        Lampa.Listener.follow
    ) {
        Lampa.Listener.follow(
            'app',
            function (e) {
                if (e && e.type === 'ready') {
                    init();
                }
            }
        );
    }
}

if (window.appready) {
    start();
} else if (
    window.Lampa &&
    Lampa.Listener &&
    Lampa.Listener.follow
) {
    Lampa.Listener.follow(
        'app',
        function (e) {
            if (e && e.type === 'ready') {
                start();
            }
        }
    );
}

})();
