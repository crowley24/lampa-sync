/**
 * Lampa Sync 1.4.1 Stability Update
 * Cross-device Watch History
 *
 * Based on Lampa Sync 1.4.0 Premium Sync
 *
 * NEW:
 * - Exponential backoff after failed history requests
 * - Automatic requests respect retry cooldown
 * - Manual sync can bypass cooldown
 * - Separate manual / automatic sync statistics
 * - Safer diagnostic export: user_id redaction
 * - Improved invalid TV episode diagnostics
 * - Better protection against stale request results
 *
 * PRESERVED:
 * - Worker API 2.0.2 compatibility
 * - Just+ Player selected episode detection
 * - Timeline hash restore
 * - Priority Save Queue / Retry
 * - Local progress protection
 * - Premium Sync Indicator
 * - Request diagnostics and timeouts
 */
(function () {
'use strict';

if (window.lampa_sync_plugin_141) return;
window.lampa_sync_plugin_141 = true;

var API = 'https://lampa-sync-api.unclezhenya24.workers.dev';
var COMPONENT = 'lampa_sync';
var VERSION = '1.4.1';

var KEYS = {
    token: 'lampa_sync_token',
    enabled: 'lampa_sync_enabled',
    autoRefresh: 'lampa_sync_auto_refresh',
    diagnosticBtn: 'lampa_sync_copy_diagnostic',
    diagnosticExport: 'lampa_sync_export_diagnostic',
    diagnosticData: 'lampa_sync_diagnostic_data',
    checkConn: 'lampa_sync_check_connection',
    checkServer: 'lampa_sync_check_server',
    metrics: 'lampa_sync_diagnostic_metrics',
    errors: 'lampa_sync_diagnostic_errors',
    statistics: 'lampa_sync_statistics'
};

var SYNC_INTERVAL = 120000;
var RETRY_MIN = 30000;
var RETRY_MAX = 300000;
var LOCAL_PROTECTION_TIME = 300000;
var SAVE_RETRY_MIN = 10000;
var SAVE_RETRY_MAX = 180000;
var GET_TIMEOUT = 25000;
var POST_TIMEOUT = 30000;

var MIN_HISTORY_INTERVAL = 30000;
var lastHistoryCheck = 0;
var lastSuccessfulHistoryCheck = 0;
var historyRequestGeneration = 0;
var authGeneration = 0;

/* History retry protection */
var historyFailureCount = 0;
var historyRetryAfter = 0;

/* Runtime state */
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
var historyNoticeRequested = false;
var historyCurrentMode = '';

var connectionCheckPromise = null;
var syncTimer = null;
var retryCount = 0;

var lastRequestMetrics = {};
var recentErrors = [];
var lastHistoryRestoreSummary = null;
var playlistDiagnosticSignature = '';
var lastStartupNoticeAt = 0;
var toastTimer = null;
var toastElement = null;

var statistics = {
    sync_attempts: 0,
    sync_successes: 0,
    sync_failures: 0,

    manual_sync_attempts: 0,
    manual_sync_successes: 0,
    manual_sync_failures: 0,

    automatic_sync_attempts: 0,
    automatic_sync_successes: 0,
    automatic_sync_failures: 0,

    restored_total: 0,
    skipped_total: 0,
    restore_errors: 0,
    save_successes: 0,
    save_failures: 0,
    retry_attempts: 0,

    last_sync_at: null,
    last_success_at: null,
    last_sync_duration_ms: null,
    last_api_latency_ms: null,
    last_restored_count: 0,
    last_history_count: 0,
    started_at: new Date().toISOString()
};

function notify(message, style, time) {
    if (window.Lampa && Lampa.Noty) {
        Lampa.Noty.show(message, {
            style: style || 'default',
            time: time || 7000
        });
    }
    console.log('[Lampa Sync]', message);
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

function isReadyForSync() {
    return enabled() && !!getToken();
}

function readStorage(key, fallback) {
    try {
        var value = Lampa.Storage.get(key, fallback);
        return value === undefined ? fallback : value;
    } catch (e) {
        return fallback;
    }
}

function writeStorage(key, value) {
    try {
        Lampa.Storage.set(key, value);
    } catch (e) {}
}

function saveStatistics() {
    writeStorage(KEYS.statistics, statistics);
}

function loadStatistics() {
    var stored = readStorage(KEYS.statistics, {});

    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
        return;
    }

    Object.keys(statistics).forEach(function (key) {
        if (stored[key] !== undefined) statistics[key] = stored[key];
    });
}

function updateStatistics(values) {
    Object.keys(values || {}).forEach(function (key) {
        statistics[key] = values[key];
    });
    saveStatistics();
}

function incrementStatistic(key, amount) {
    statistics[key] = (Number(statistics[key]) || 0) +
        (Number(amount) || 1);
    saveStatistics();
}

function sanitizeDiagnosticText(value) {
    return String(value || '')
        .replace(
            /(["']?user_id["']?\s*:\s*["']?)[^"',}\s]+/gi,
            '$1[приховано]'
        )
        .replace(
            /(["']?userId["']?\s*:\s*["']?)[^"',}\s]+/gi,
            '$1[приховано]'
        );
}

function safeStringify(value) {
    try {
        return JSON.stringify(value, function (key, item) {
            if (/token|password|authorization|secret|credential|user_id|userid/i.test(key)) {
                return '[приховано]';
            }

            if (typeof item === 'function') return '[function]';

            if (typeof item === 'string' &&
                /^https?:\/\//i.test(item)) {
                return sanitizeUrl(item);
            }

            if (typeof item === 'string') {
                return sanitizeDiagnosticText(item);
            }

            return item;
        }, 2);
    } catch (e) {
        return sanitizeDiagnosticText(value);
    }
}

function sanitizeUrl(value) {
    try {
        var url = new URL(value);
        var sensitive = /token|key|secret|auth|password|session|code/i;
        var keys = [];

        url.searchParams.forEach(function (v, k) {
            keys.push(k);
        });

        keys.forEach(function (key) {
            if (sensitive.test(key)) {
                url.searchParams.set(key, '[приховано]');
            }
        });

        return url.toString();
    } catch (e) {
        return String(value).replace(
            /([?&](?:token|key|secret|auth|password|session|code)=)[^&]*/ig,
            '$1[приховано]'
        );
    }
}

function writeDiagnostic(name, details) {
    var entry = '[' + new Date().toISOString() + ']\nEVENT: ' +
        name + '\n' + safeStringify(details || {}) + '\n\n';

    writeStorage(KEYS.diagnosticData, (
        'LAMPA SYNC ' + VERSION +
        ' DIAGNOSTICS\n============================\n\n' +
        entry + String(readStorage(KEYS.diagnosticData, '') || '')
    ).substring(0, 24000));

    console.log('[Lampa Sync] Diagnostic:', name, details || {});
}

function getStatisticsSummary() {
    var result = {};

    Object.keys(statistics).forEach(function (key) {
        result[key] = statistics[key];
    });

    return result;
}

function getDiagnosticObject() {
    return {
        report: 'Lampa Sync Diagnostic Export',
        generated_at: new Date().toISOString(),
        plugin_version: VERSION,
        api: API,
        worker_compatibility: '2.0.2',

        settings: {
            enabled: enabled(),
            token_present: !!getToken(),
            automatic_refresh_enabled: autoRefreshEnabled(),
            automatic_refresh_interval_ms: SYNC_INTERVAL,
            minimum_history_interval_ms: MIN_HISTORY_INTERVAL,
            get_timeout_ms: GET_TIMEOUT,
            post_timeout_ms: POST_TIMEOUT
        },

        runtime: {
            initialized: initialized,
            history_loading: !!historyLoading,
            history_mode: historyCurrentMode || null,
            history_last_outcome: historyLastOutcome,
            last_history_check: lastHistoryCheck || null,
            last_successful_history_check:
                lastSuccessfulHistoryCheck || null,

            history_failure_count: historyFailureCount,
            history_retry_after: historyRetryAfter || null,
            history_retry_remaining_ms: Math.max(
                0,
                historyRetryAfter - Date.now()
            ),

            save_queue_size: Object.keys(saveQueue).length,
            save_queue_ids: Object.keys(saveQueue),
            save_running: saveRunning,
            active_save_id: activeSaveId || null,
            retry_count: retryCount,
            save_retry_count: saveRetryCount,
            pending_save_count: Object.keys(pendingSaves).length,
            local_changes_count: Object.keys(localChanges).length
        },

        statistics: getStatisticsSummary(),
        last_requests: lastRequestMetrics,
        recent_errors: recentErrors,
        last_history_restore: lastHistoryRestoreSummary
    };
}

function getDiagnostic() {
    return 'LAMPA SYNC ' + VERSION +
        ' — ПОВНА ДІАГНОСТИКА\n' +
        '============================================\n\n' +
        safeStringify(getDiagnosticObject()) +
        '\n\nЖУРНАЛ ПОДІЙ:\n============================================\n\n' +
        sanitizeDiagnosticText(
            String(readStorage(KEYS.diagnosticData, '') || '')
        );
}

function copyText(text, successMessage) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
            notify(successMessage || 'Скопійовано', 'success');
        }).catch(function () {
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
        'position:fixed;left:0;top:0;width:100%;height:200px;z-index:999999';
    document.body.appendChild(area);
    area.focus();
    area.select();

    try {
        notify(document.execCommand('copy')
            ? 'Діагностику скопійовано'
            : 'Не вдалося скопіювати діагностику');
    } catch (e) {
        notify('Не вдалося скопіювати текст');
    }

    area.remove();
}

function copyDiagnostic() {
    copyText(getDiagnostic(), 'Діагностику скопійовано');
}

function exportDiagnostic() {
    var report = {
        diagnostic: getDiagnosticObject(),
        event_log: sanitizeDiagnosticText(
            String(readStorage(KEYS.diagnosticData, '') || '')
        ),
        exported_at: new Date().toISOString()
    };

    var content = JSON.stringify(report, null, 2);
    var blob;
    var url;
    var link;

    try {
        blob = new Blob([content], {
            type: 'application/json;charset=utf-8'
        });

        if (window.URL && URL.createObjectURL) {
            url = URL.createObjectURL(blob);
            link = document.createElement('a');
            link.href = url;
            link.download = 'lampa-sync-diagnostic-' +
                new Date().toISOString().replace(/[:.]/g, '-') + '.json';
            link.style.display = 'none';

            document.body.appendChild(link);
            link.click();
            link.remove();

            setTimeout(function () {
                try { URL.revokeObjectURL(url); } catch (e) {}
            }, 30000);

            writeDiagnostic('DIAGNOSTIC EXPORT', {
                method: 'json_download',
                size: content.length
            });

            notify('Звіт діагностики сформовано', 'success');
            return;
        }
    } catch (e) {
        writeDiagnostic('DIAGNOSTIC EXPORT FAILURE', {
            error: e.message || String(e)
        });
    }

    copyText(content, 'Звіт скопійовано в буфер обміну');
}

function showPremiumNotice(title, subtitle, type) {
    if (!document || !document.body) return;

    if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
    }

    if (toastElement && toastElement.parentNode) {
        toastElement.parentNode.removeChild(toastElement);
    }

    var success = type !== 'error';
    var accent = success ? '#d8b66a' : '#e18b75';
    var symbol = success ? '✓' : '!';

    var node = document.createElement('div');
    node.className = 'lampa-sync-premium-toast';

    node.innerHTML =
        '<div class="lsp-icon">' + symbol + '</div>' +
        '<div class="lsp-content">' +
            '<div class="lsp-title"></div>' +
            '<div class="lsp-subtitle"></div>' +
        '</div>' +
        '<div class="lsp-line"></div>';

    node.querySelector('.lsp-title').textContent = title;
    node.querySelector('.lsp-subtitle').textContent = subtitle;
    node.style.setProperty('--lsp-accent', accent);

    var style = document.getElementById('lampa-sync-premium-style');

    if (!style) {
        style = document.createElement('style');
        style.id = 'lampa-sync-premium-style';
        style.textContent =
            '.lampa-sync-premium-toast{' +
                'position:fixed;z-index:9999999;top:24px;right:24px;' +
                'display:flex;align-items:center;gap:13px;' +
                'min-width:245px;max-width:calc(100vw - 36px);' +
                'padding:13px 17px 15px 14px;' +
                'background:linear-gradient(145deg,#242424,#151515);' +
                'border:1px solid rgba(216,182,106,.35);' +
                'border-radius:12px;color:#f5f0e5;' +
                'box-shadow:0 10px 38px rgba(0,0,0,.38);' +
                'font-family:Arial,sans-serif;opacity:0;' +
                'transform:translateY(-9px);' +
                'transition:opacity .28s ease,transform .28s ease;' +
                'pointer-events:none;overflow:hidden}' +
            '.lampa-sync-premium-toast.lsp-visible{' +
                'opacity:1;transform:translateY(0)}' +
            '.lampa-sync-premium-toast.lsp-hide{' +
                'opacity:0;transform:translateY(-7px)}' +
            '.lampa-sync-premium-toast .lsp-icon{' +
                'width:31px;height:31px;flex:0 0 31px;' +
                'border:1px solid var(--lsp-accent);' +
                'border-radius:50%;display:flex;align-items:center;' +
                'justify-content:center;color:var(--lsp-accent);' +
                'font-size:18px;font-weight:bold}' +
            '.lampa-sync-premium-toast .lsp-content{' +
                'min-width:0;display:flex;flex-direction:column;gap:4px}' +
            '.lampa-sync-premium-toast .lsp-title{' +
                'font-size:11px;letter-spacing:1.4px;' +
                'font-weight:bold;color:var(--lsp-accent)}' +
            '.lampa-sync-premium-toast .lsp-subtitle{' +
                'font-size:12px;color:#e2ded5;line-height:1.35}' +
            '.lampa-sync-premium-toast .lsp-line{' +
                'position:absolute;bottom:0;left:0;height:2px;width:100%;' +
                'background:var(--lsp-accent);transform-origin:left;' +
                'animation:lsp-progress 3.2s linear forwards}' +
            '@keyframes lsp-progress{' +
                'from{transform:scaleX(1)}to{transform:scaleX(0)}}' +
            '@media(max-width:600px){' +
                '.lampa-sync-premium-toast{top:14px;right:12px;left:12px;' +
                'min-width:0;max-width:none}}';
        document.head.appendChild(style);
    }

    document.body.appendChild(node);
    toastElement = node;

    requestAnimationFrame(function () {
        node.classList.add('lsp-visible');
    });

    toastTimer = setTimeout(function () {
        if (!node.parentNode) return;

        node.classList.remove('lsp-visible');
        node.classList.add('lsp-hide');

        setTimeout(function () {
            if (node.parentNode) node.parentNode.removeChild(node);
            if (toastElement === node) toastElement = null;
        }, 350);
    }, 3300);
}

function showSyncSuccess(summary) {
    var now = Date.now();

    if (now - lastStartupNoticeAt < 5000) return;
    lastStartupNoticeAt = now;

    showPremiumNotice(
        'SYNC COMPLETE',
        summary && summary.restored > 0
            ? 'Історію перегляду синхронізовано'
            : 'Історія перегляду актуальна',
        'success'
    );
}

function rememberError(path, method, error, metrics) {
    recentErrors.unshift({
        time: new Date().toISOString(),
        path: path,
        method: method,
        error: error && error.message ? error.message : String(error),
        error_name: error && error.name || '',
        timeout: !!(error && error.isTimeout),
        aborted: !!(error && error.name === 'AbortError'),
        response_time_ms: metrics.response_time_ms || null,
        http_status: metrics.http_status || null,
        request_id: metrics.request_id || null
    });

    recentErrors = recentErrors.slice(0, 10);
    writeStorage(KEYS.errors, recentErrors);
}

function recordHttpOutcome(path, method, result, extra, isError) {
    var metrics = {
        path: path,
        method: method,
        response_time_ms: isError
            ? result.responseTimeMs || null
            : result.duration_ms,
        http_status: isError
            ? result.httpStatus || null
            : result.status,
        request_id: isError
            ? result.requestId || null
            : result.request_id || null,
        server_timing: isError
            ? result.serverTiming || null
            : result.server_timing || null
    };

    if (!isError && extra) {
        Object.keys(extra).forEach(function (key) {
            metrics[key] = extra[key];
        });
    }

    lastRequestMetrics[path] = metrics;
    writeStorage(KEYS.metrics, lastRequestMetrics);

    if (isError) {
        rememberError(path, method, result, metrics);

        writeDiagnostic('HTTP ERROR', {
            path: path,
            method: method,
            error: result.message,
            error_name: result.name || '',
            timeout: !!result.isTimeout,
            aborted: result.name === 'AbortError',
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

function fetchJson(url, options, timeout, externalController) {
    options = options || {};
    timeout = timeout || GET_TIMEOUT;

    return new Promise(function (resolve, reject) {
        var finished = false;
        var started = Date.now();
        var timedOut = false;

        var controller = externalController ||
            (typeof AbortController !== 'undefined'
                ? new AbortController()
                : null);

        if (controller) options.signal = controller.signal;

        var timer = setTimeout(function () {
            timedOut = true;

            var error = new Error(
                'Час очікування відповіді сервера вичерпано'
            );
            error.name = 'TimeoutError';
            error.isTimeout = true;

            if (controller) {
                try { controller.abort(); } catch (e) {}
            }

            done(error);
        }, timeout);

        function done(error, result) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);

            if (error) {
                if (!error.responseTimeMs) {
                    error.responseTimeMs = Date.now() - started;
                }

                if (timedOut) error.isTimeout = true;
                reject(error);
            } else {
                resolve(result);
            }
        }

        fetch(url, options).then(function (response) {
            var requestId = response.headers.get('X-Request-Id') || '';
            var timing = response.headers.get('Server-Timing') || '';
            var status = response.status;
            var duration = Date.now() - started;

            return response.text().then(function (body) {
                var data;

                try {
                    data = JSON.parse(body);
                } catch (e) {
                    var parseError = new Error(
                        'Некоректна відповідь сервера. HTTP ' + status
                    );
                    parseError.httpStatus = status;
                    parseError.requestId = requestId;
                    parseError.serverTiming = timing;
                    parseError.responseTimeMs = duration;
                    throw parseError;
                }

                if (!response.ok || data.success === false) {
                    var httpError = new Error(
                        'HTTP ' + status + ': ' +
                        (data.error || data.message || 'Помилка сервера')
                    );
                    httpError.httpStatus = status;
                    httpError.requestId = requestId;
                    httpError.serverTiming = timing;
                    httpError.responseTimeMs = duration;
                    throw httpError;
                }

                return {
                    data: data,
                    status: status,
                    duration_ms: duration,
                    request_id: requestId,
                    server_timing: timing
                };
            });
        }).then(function (result) {
            done(null, result);
        }).catch(done);
    });
}

function request(path, method, body, controller) {
    method = method || 'GET';

    if (!getToken()) {
        return Promise.reject(new Error('Токен не введено'));
    }

    var token = getToken();

    var options = {
        method: method,
        headers: {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json'
        },
        cache: 'no-store'
    };

    if (body) options.body = JSON.stringify(body);

    return fetchJson(
        API + path,
        options,
        method === 'POST' ? POST_TIMEOUT : GET_TIMEOUT,
        controller
    ).then(function (result) {
        recordHttpOutcome(path, method, result, {
            history_count: Array.isArray(result.data.history)
                ? result.data.history.length
                : null,
            success: result.data.success
        }, false);

        return result.data;
    }).catch(function (error) {
        recordHttpOutcome(path, method, error, null, true);
        throw error;
    });
}

function getCurrentCard() {
    try {
        var active = Lampa.Activity.active();
        if (active) return active.movie || active.card || active.object || active;
    } catch (e) {}
    return {};
}

function getTitle() {
    var card = getCurrentCard();
    return String(
        card.title || card.name ||
        card.original_title || card.original_name ||
        'Перегляд Lampa'
    );
}

function getOriginalTimelineTitle(card) {
    card = card || getCurrentCard();
    return String(card && (card.original_name || card.original_title) || '');
}

function getMovieType(card, fallback) {
    if (card && typeof card === 'object') {
        if (
            card.original_name || card.name_original ||
            card.media_type === 'tv' || card.type === 'tv'
        ) return 'tv';

        if (
            card.original_title ||
            card.media_type === 'movie' || card.type === 'movie'
        ) return 'movie';
    }

    if (fallback === 'tv' || fallback === 'movie') return fallback;

    var value = String(card || '');
    return /^(tv[-_]|tv_)/i.test(value) || /(^|_)tv_/.test(value)
        ? 'tv'
        : 'movie';
}

function parseEpisodeUrl(url) {
    var match = String(url || '').match(
        /(?:^|[._/-])s(\d{1,2})e(\d{1,3})(?=[._/?&#-]|$)/i
    );

    return match
        ? { season: Number(match[1]), episode: Number(match[2]) }
        : { season: 0, episode: 0 };
}

function getPlayerPlaylistEpisode() {
    try {
        if (!Lampa.PlayerPlaylist ||
            typeof Lampa.PlayerPlaylist.get !== 'function') return null;

        var playlist = Lampa.PlayerPlaylist.get();

        if (playlist && !Array.isArray(playlist) &&
            Array.isArray(playlist.items)) {
            playlist = playlist.items;
        }

        if (!Array.isArray(playlist)) return null;

        var selected = playlist.filter(function (item) {
            return item && (
                item.selected === true ||
                item.selected === 1 ||
                item.selected === 'true'
            );
        });

        if (selected.length !== 1) {
            writePlaylistDiagnostic(playlist, selected.length);
            return null;
        }

        var item = selected[0];
        var episode = parseEpisodeUrl(item.url);

        writePlaylistDiagnostic(playlist, selected.length, episode);

        return episode.season && episode.episode
            ? {
                season: episode.season,
                episode: episode.episode,
                index: playlist.indexOf(item),
                title: item.title || item.name || '',
                url: String(item.url || '').split('?')[0]
            }
            : null;
    } catch (e) {
        writeDiagnostic('JUST PLAYER PLAYLIST ERROR', {
            error: e.message || String(e)
        });
        return null;
    }
}

function writePlaylistDiagnostic(playlist, selectedCount, currentEpisode) {
    var result = {
        count: playlist.length,
        selected_count: selectedCount,
        current_episode: currentEpisode || null,
        items: playlist.slice(0, 100).map(function (item, index) {
            item = item || {};
            var episode = parseEpisodeUrl(item.url);

            return {
                index: index,
                title: item.title || item.name || null,
                selected: item.selected == null ? null : item.selected,
                position: item.position == null ? null : item.position,
                timeline: item.timeline || null,
                season: episode.season || null,
                episode: episode.episode || null,
                url_preview: item.url
                    ? String(item.url).split('?')[0].substring(0, 180)
                    : null
            };
        })
    };

    var signature = safeStringify(result);

    if (signature !== playlistDiagnosticSignature) {
        playlistDiagnosticSignature = signature;
        writeDiagnostic('JUST PLAYER PLAYLIST', result);
    }
}

function parseMovieId(value) {
    var match = String(value || '').match(/^(.+):s(\d+):e(\d+)$/);

    return match
        ? {
            card: match[1],
            season: Number(match[2]),
            episode: Number(match[3])
        }
        : { card: String(value || ''), season: 0, episode: 0 };
}

function getEpisodeData(road) {
    road = road || {};

    var season = Number(road.season) || 0;
    var episode = Number(road.episode) || 0;

    [road.id, road.card].some(function (value) {
        if (season && episode) return true;

        var text = String(value || '');
        var match = text.match(/(?:^|[-_])s(\d+)e(\d+)(?:[-_]|$)/i);

        if (match) {
            season = season || Number(match[1]);
            episode = episode || Number(match[2]);
        }

        var parsed = parseMovieId(text);
        season = season || parsed.season;
        episode = episode || parsed.episode;

        return season && episode;
    });

    if (!season || !episode) {
        var playerEpisode = getPlayerPlaylistEpisode();

        if (playerEpisode) {
            season = season || playerEpisode.season;
            episode = episode || playerEpisode.episode;
        }
    }

    return { season: season, episode: episode };
}

function getTimelineCardId(road, card) {
    road = road || {};
    card = card || {};

    var values = [road.card, road.id];

    for (var i = 0; i < values.length; i++) {
        var value = String(values[i] || '');
        if (!value) continue;

        var match = value.match(/^tv[-_](\d+)(?:[-_]s\d+e\d+)?$/i);
        if (match) return 'tv_' + match[1];

        match = value.match(/^movie[-_](\d+)(?:[-_]s\d+e\d+)?$/i);
        if (match) return 'movie_' + match[1];

        var parsed = parseMovieId(value);
        if (parsed.card && parsed.card !== value) return parsed.card;

        if (/^(tv|movie)_\d+$/i.test(value)) return value;
    }

    return card && card.id
        ? getMovieType(card) + '_' + String(card.id)
        : '';
}

function makeMovieId(road) {
    road = road || {};

    var card = getCurrentCard();
    var episode = getEpisodeData(road);
    var season = episode.season;
    var number = episode.episode;
    var id = getTimelineCardId(road, card);

    try {
        if (Lampa.Timeline &&
            typeof Lampa.Timeline.link === 'function' && card && card.id) {
            var linked = Lampa.Timeline.link(
                card,
                season || undefined,
                number || undefined
            );

            if (linked) {
                var linkedId = linked.card ? String(linked.card) : '';
                var parsed = parseMovieId(linkedId);

                if (!id && linkedId) {
                    id = getTimelineCardId({ card: linkedId }, card);
                }

                season = season || Number(linked.season) || parsed.season;
                number = number || Number(linked.episode) || parsed.episode;
            }
        }
    } catch (e) {
        console.warn('[Lampa Sync] Timeline.link error:', e);
    }

    if (!id) return '';

    var parsedId = parseMovieId(id);
    var type = getMovieType(card, getMovieType(id));

    season = season || parsedId.season;
    number = number || parsedId.episode;

    if (type === 'tv') {
        if (!season || !number) return '';
        return parsedId.card + ':s' + season + ':e' + number;
    }

    return parsedId.card || id;
}

function makeTimelineHash(item, parsed) {
    if (!item || !item.title) return '';

    var title = String(item.title);

    if (getMovieType(parsed.card, item.movie_type) === 'tv') {
        if (!parsed.season || !parsed.episode) return '';

        title = [
            parsed.season,
            parsed.season > 10 ? ':' : '',
            parsed.episode,
            title
        ].join('');
    }

    return String(Lampa.Utils.hash(title) || '');
}

function hasQueuedSaves() {
    return Object.keys(saveQueue).length > 0;
}

function abortActiveHistory(reason) {
    if (!historyLoading || !historyController) return false;
    if (historyAbortForSave) return true;

    historyAbortForSave = true;

    writeDiagnostic('HISTORY LOAD INTERRUPTED FOR SAVE', {
        movie_id: reason,
        reason: 'new_local_progress',
        action: 'abort_get'
    });

    try {
        historyController.abort();
        return true;
    } catch (e) {
        writeDiagnostic('HISTORY ABORT FAILURE', {
            movie_id: reason,
            error: e.message
        });
        return false;
    }
}

function getRetryDelay(min, max, attempt, cap) {
    return Math.min(max, min * Math.pow(2, Math.min(
        Math.max(attempt - 1, 0), cap
    )));
}

function getHistoryRetryDelay() {
    return getRetryDelay(
        RETRY_MIN,
        RETRY_MAX,
        Math.max(1, historyFailureCount),
        4
    );
}

function scheduleSaveDrain(delay) {
    if (saveDrainTimer) clearTimeout(saveDrainTimer);

    saveDrainTimer = setTimeout(function () {
        saveDrainTimer = null;
        drainSaveQueue();
    }, immediateSaveRequested ? 0 : (delay || 0));
}

function enqueueSave(movieId, payload, signature, localChangeTime) {
    var previous = saveQueue[movieId];

    saveQueue[movieId] = {
        movie_id: movieId,
        payload: payload,
        signature: signature,
        local_change_time: localChangeTime,
        attempts: previous && previous.signature === signature
            ? previous.attempts || 0
            : 0
    };

    pendingSaves[movieId] = true;

    writeDiagnostic('SAVE QUEUED', {
        movie_id: movieId,
        time: payload.time,
        duration: payload.duration,
        queue_size: Object.keys(saveQueue).length,
        active_same_movie: saveRunning && activeSaveId === movieId
    });

    if (historyLoading) {
        abortActiveHistory(movieId);
    } else if (!saveRetryTimer && !saveRunning) {
        scheduleSaveDrain(immediateSaveRequested ? 0 : 100);
    }
}

function flushSaveQueueImmediately() {
    if (!isReadyForSync() || !hasQueuedSaves()) {
        immediateSaveRequested = false;
        return;
    }

    immediateSaveRequested = true;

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

    if (!saveRunning) drainSaveQueue();
}

function drainSaveQueue() {
    if (saveRunning || !isReadyForSync()) return;

    if (historyLoading) {
        if (historyAbortForSave && historyController) {
            try { historyController.abort(); } catch (e) {}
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

    request('/api/history', 'POST', item.payload).then(function () {
        saveRunning = false;
        activeSaveId = '';
        activeSaveSignature = '';

        lastSaved[movieId] = item.signature;
        lastLocalSaved[movieId] =
            item.payload.time + '_' + item.payload.duration;

        if (localChanges[movieId] === item.local_change_time) {
            delete localChanges[movieId];
        }

        if (!saveQueue[movieId]) delete pendingSaves[movieId];

        saveRetryCount = 0;
        incrementStatistic('save_successes');

        writeDiagnostic('TIMELINE SAVE SUCCESS', {
            movie_id: movieId,
            time: item.payload.time,
            duration: item.payload.duration,
            remaining_queue: Object.keys(saveQueue).length
        });

        if (hasQueuedSaves()) {
            scheduleSaveDrain(immediateSaveRequested ? 0 : 100);
        } else {
            immediateSaveRequested = false;
        }
    }).catch(function (error) {
        saveRunning = false;
        activeSaveId = '';
        activeSaveSignature = '';

        item.attempts = (item.attempts || 0) + 1;
        incrementStatistic('save_failures');
        incrementStatistic('retry_attempts');

        var queued = saveQueue[movieId];

        if (!queued) {
            saveQueue[movieId] = item;
        } else if (queued.signature === item.signature) {
            queued.attempts = Math.max(queued.attempts || 0, item.attempts);
        }

        pendingSaves[movieId] = true;

        if (!localChanges[movieId] ||
            localChanges[movieId] < item.local_change_time) {
            localChanges[movieId] = item.local_change_time || Date.now();
        }

        saveRetryCount++;
        immediateSaveRequested = false;

        var retryItem = saveQueue[movieId] || item;
        var delay = getRetryDelay(
            SAVE_RETRY_MIN,
            SAVE_RETRY_MAX,
            retryItem.attempts || 1,
            5
        );

        writeDiagnostic('TIMELINE SAVE FAILURE', {
            movie_id: movieId,
            attempt: retryItem.attempts || 1,
            retry_in_ms: delay,
            newer_item_preserved: !!queued && queued.signature !== item.signature,
            error: error.message
        });

        notify(
            'Не вдалося зберегти прогрес. Повторимо автоматично.',
            'error',
            7000
        );

        if (!saveRetryTimer) {
            saveRetryTimer = setTimeout(function () {
                saveRetryTimer = null;

                writeDiagnostic('SAVE RETRY START', {
                    queued: Object.keys(saveQueue).length,
                    retry_count: saveRetryCount
                });

                drainSaveQueue();
            }, delay);
        }
    });
}

function saveTimeline(event) {
    if (!isReadyForSync()) return;

    var data = event && event.data;
    if (data && data.target === 'timeline') data = data.data;
    if (data && data.data && !data.road) data = data.data;
    if (!data || !data.road) return;

    var road = data.road;
    var card = getCurrentCard();
    var episode = getEpisodeData(road);
    var season = episode.season;
    var number = episode.episode;
    var roadId = String(road.id || road.card || '');
    var type = getMovieType(roadId, getMovieType(card));

    if (type === 'tv' && (!season || !number)) {
        writeDiagnostic('TV EPISODE NOT IDENTIFIED', {
            problem: 'selected_playlist_episode_unavailable',
            season: season || null,
            episode: number || null,
            road: road,
            current_card: {
                id: card.id || null,
                title: card.title || card.name || null,
                original_name: card.original_name || null
            }
        });
    }

    var hash = String(data.hash || '');
    if (hash && remoteHashes[hash] && remoteHashes[hash] > Date.now()) return;

    var movieId = makeMovieId(road);

    if (!movieId) {
        writeDiagnostic('TIMELINE SAVE SKIPPED', {
            reason: type === 'tv'
                ? 'tv_episode_not_identified'
                : 'movie_id_not_found',
            road: road,
            season: season || null,
            episode: number || null
        });
        return;
    }

    var time = Math.floor(Number(road.time) || 0);
    var duration = Math.floor(Number(road.duration) || 0);
    var percent = Number(road.percent) || 0;

    if (duration <= 0 || (time < 3 && percent < 95)) return;

    var signature = [time, duration, Math.floor(percent)].join('_');

    if (lastSaved[movieId] === signature) return;

    if (saveRunning && activeSaveId === movieId &&
        activeSaveSignature === signature) return;

    if (saveQueue[movieId] &&
        saveQueue[movieId].signature === signature) return;

    var originalTitle = getOriginalTimelineTitle(card);

    if (!originalTitle) {
        writeDiagnostic('TIMELINE SAVE SKIPPED', {
            reason: 'original_title_missing',
            movie_id: movieId
        });
        return;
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
        movie_type: type,
        season: season || null,
        episode: number || null,
        source_id: road.id || null,
        time: time,
        duration: duration,
        title: originalTitle
    });

    enqueueSave(movieId, payload, signature, now);
}

function makeRestoreResult(status, reason, item, error) {
    item = item && typeof item === 'object' ? item : {};

    var result = {
        status: status,
        reason: reason,
        movie_id: item.movie_id || null,
        title: item.title || null,
        movie_type: item.movie_type || null,
        time: Number(item.time) || 0,
        duration: Number(item.duration) || 0
    };

    if (error) {
        result.error = error.message || String(error);
        result.error_name = error.name || '';
    }

    return result;
}

function classifyInvalidTvId(movieId) {
    var value = String(movieId || '');

    if (!/^tv[_-]\d+/i.test(value)) return 'not_tv_id';

    if (/^tv[_-]\d+$/i.test(value)) {
        return 'tv_series_id_without_episode';
    }

    if (/^tv[_-]\d+:[s]\d+:[e]\d+$/i.test(value)) {
        return 'valid_tv_episode_id';
    }

    if (/^tv[_-]\d+/.test(value)) {
        return 'malformed_tv_episode_id';
    }

    return 'invalid_tv_episode_id';
}

function applyRemoteItem(item) {
    if (!item || typeof item !== 'object') {
        return makeRestoreResult('skipped', 'invalid_item', item);
    }

    if (!item.movie_id) {
        return makeRestoreResult('skipped', 'invalid_movie_id', item);
    }

    var parsed = parseMovieId(item.movie_id);

    if (!parsed.card) {
        return makeRestoreResult('skipped', 'invalid_movie_id', item);
    }

    var time = Number(item.time) || 0;
    var duration = Number(item.duration) || 0;

    if (time <= 0 || duration <= 0) {
        return makeRestoreResult('skipped', 'invalid_time_or_duration', item);
    }

    var isTv = getMovieType(parsed.card, item.movie_type) === 'tv';

    if (isTv && (!parsed.season || !parsed.episode)) {
        var invalidReason = classifyInvalidTvId(item.movie_id);

        writeDiagnostic('INVALID TV EPISODE SKIPPED', {
            movie_id: item.movie_id,
            classification: invalidReason,
            movie_type: item.movie_type || null,
            season: parsed.season || null,
            episode: parsed.episode || null
        });

        return makeRestoreResult(
            'skipped',
            invalidReason,
            item
        );
    }

    if (isTv && (
        !Number.isInteger(parsed.season) ||
        !Number.isInteger(parsed.episode) ||
        parsed.season < 1 ||
        parsed.episode < 1
    )) {
        return makeRestoreResult(
            'skipped',
            'invalid_tv_episode_numbers',
            item
        );
    }

    var movieId = String(item.movie_id);
    var remoteUpdated = Number(item.updated_at || 0) * 1000;

    if (pendingSaves[movieId] || saveQueue[movieId] ||
        (saveRunning && activeSaveId === movieId)) {
        return makeRestoreResult('skipped', 'pending_local_save', item);
    }

    if (localChanges[movieId]) {
        if (Date.now() - localChanges[movieId] < LOCAL_PROTECTION_TIME &&
            remoteUpdated < localChanges[movieId] - 1500) {
            return makeRestoreResult('skipped', 'protected_newer_local', item);
        }
        delete localChanges[movieId];
    }

    var remoteSignature = [time, duration, remoteUpdated].join('_');

    if (lastLocalSaved[movieId] === time + '_' + duration) {
        lastRemoteState[movieId] = remoteSignature;
        return makeRestoreResult('skipped', 'same_as_last_local_save', item);
    }

    if (lastRemoteState[movieId] === remoteSignature) {
        return makeRestoreResult('skipped', 'already_applied_remote_state', item);
    }

    var hash;

    try {
        hash = makeTimelineHash(item, parsed);
    } catch (e) {
        writeDiagnostic('TIMELINE HASH ERROR', {
            movie_id: movieId,
            error: e.message || String(e)
        });
        return makeRestoreResult('error', 'timeline_hash_error', item, e);
    }

    if (!hash) {
        return makeRestoreResult('skipped', 'invalid_timeline_hash', item);
    }

    var params = {
        hash: hash,
        percent: Math.min(100, Math.round(time / duration * 100)),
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

        setTimeout(function () {
            if (remoteHashes[hash] === blockUntil) delete remoteHashes[hash];
        }, 5100);

        return makeRestoreResult('restored', 'timeline_updated', item);
    } catch (e) {
        delete remoteHashes[hash];

        writeDiagnostic('TIMELINE RESTORE FAILURE', {
            movie_id: movieId,
            error: e.message || String(e)
        });

        return makeRestoreResult('error', 'timeline_update_error', item, e);
    }
}

/*
 * History request protection:
 * - one active GET at a time;
 * - local Save Queue has priority;
 * - automatic retries use exponential backoff;
 * - manual requests can bypass the cooldown;
 * - stale requests cannot update history after token changes.
 */
function loadRemoteHistory(options) {
    options = options || {};

    if (options === true) options = { manual: true };
    if (options === false) options = {};

    var showResult = !!options.manual;
    var premiumNotice = !!options.premiumNotice;
    var mode = showResult ? 'manual' :
        premiumNotice ? 'startup' : 'automatic';

    if (showResult) historyNotifyOnComplete = true;
    if (premiumNotice) historyNoticeRequested = true;

    if (!isReadyForSync()) {
        historyLastOutcome = 'disabled';
        historyNotifyOnComplete = false;
        historyNoticeRequested = false;
        return Promise.resolve(false);
    }

    if (!Lampa.Timeline || !Lampa.Timeline.update ||
        !Lampa.Utils || !Lampa.Utils.hash) {
        historyLastOutcome = 'unavailable';
        return Promise.resolve(false);
    }

    /* Join an existing request instead of starting another GET. */
    if (historyLoading) {
        if (showResult) historyNotifyOnComplete = true;
        if (premiumNotice) historyNoticeRequested = true;

        writeDiagnostic('HISTORY REQUEST JOINED', {
            requested_mode: mode,
            active_mode: historyCurrentMode
        });

        return historyLoading;
    }

    /* Never GET while a local save is pending. */
    if (saveRunning || hasQueuedSaves()) {
        historyLastOutcome = 'deferred';

        writeDiagnostic('SMART SYNC DEFERRED', {
            reason: 'local_save_priority',
            queue_size: Object.keys(saveQueue).length,
            save_running: saveRunning,
            mode: mode
        });

        return Promise.resolve(false);
    }

    var now = Date.now();

    /* Automatic calls respect the retry cooldown. Manual calls bypass it. */
    if (!showResult && historyRetryAfter && now < historyRetryAfter) {
        historyLastOutcome = 'retry_cooldown';

        writeDiagnostic('HISTORY RETRY COOLDOWN', {
            mode: mode,
            remaining_ms: historyRetryAfter - now,
            failure_count: historyFailureCount
        });

        return Promise.resolve(false);
    }

    if (!showResult && !premiumNotice &&
        lastHistoryCheck &&
        now - lastHistoryCheck < MIN_HISTORY_INTERVAL) {
        historyLastOutcome = 'skipped_recent_check';
        return Promise.resolve(true);
    }

    var controller = typeof AbortController !== 'undefined'
        ? new AbortController()
        : null;

    var generation = historyRequestGeneration;
    var currentAuthGeneration = authGeneration;

    historyController = controller;
    historyAbortForSave = false;
    historyLastOutcome = 'loading';
    historyCurrentMode = mode;
    lastHistoryCheck = now;

    var started = Date.now();

    incrementStatistic('sync_attempts');

    if (showResult) {
        incrementStatistic('manual_sync_attempts');
    } else {
        incrementStatistic('automatic_sync_attempts');
    }

    updateStatistics({
        last_sync_at: new Date().toISOString()
    });

    writeDiagnostic('HISTORY LOAD START', {
        endpoint: '/api/history',
        reason: mode,
        timeout_ms: GET_TIMEOUT,
        smart_sync: true,
        failure_count: historyFailureCount,
        retry_cooldown_remaining_ms: Math.max(
            0,
            historyRetryAfter - now
        )
    });

    var req = request('/api/history', 'GET', null, controller)
        .then(function (data) {
            if (
                generation !== historyRequestGeneration ||
                currentAuthGeneration !== authGeneration
            ) {
                historyLastOutcome = 'stale_generation';

                writeDiagnostic('HISTORY RESULT IGNORED', {
                    reason: 'authentication_generation_changed'
                });

                return false;
            }

            var history = Array.isArray(data.history) ? data.history : [];
            var restored = 0;
            var skipped = 0;
            var errors = 0;
            var reasonCounts = {};
            var itemResults = [];

            history.forEach(function (item) {
                var result;

                try {
                    result = applyRemoteItem(item);
                } catch (e) {
                    result = makeRestoreResult(
                        'error',
                        'unexpected_restore_error',
                        item,
                        e
                    );
                }

                if (result.status === 'restored') restored++;
                else if (result.status === 'error') errors++;
                else skipped++;

                reasonCounts[result.reason] =
                    (reasonCounts[result.reason] || 0) + 1;

                itemResults.push(result);
            });

            var metrics = lastRequestMetrics['/api/history'] || {};
            var duration = Date.now() - started;

            lastHistoryRestoreSummary = {
                total: history.length,
                restored: restored,
                skipped: skipped,
                errors: errors,
                reason_counts: reasonCounts,
                item_results: itemResults,
                response_time_ms: metrics.response_time_ms || null,
                request_id: metrics.request_id || null
            };

            historyLastOutcome = 'success';
            lastSuccessfulHistoryCheck = Date.now();

            /* Reset backoff only after a successful history response. */
            historyFailureCount = 0;
            historyRetryAfter = 0;
            retryCount = 0;

            incrementStatistic('sync_successes');

            if (showResult) {
                incrementStatistic('manual_sync_successes');
            } else {
                incrementStatistic('automatic_sync_successes');
            }

            incrementStatistic('restored_total', restored);
            incrementStatistic('skipped_total', skipped);
            incrementStatistic('restore_errors', errors);

            updateStatistics({
                last_success_at: new Date().toISOString(),
                last_sync_duration_ms: duration,
                last_api_latency_ms: metrics.response_time_ms || null,
                last_restored_count: restored,
                last_history_count: history.length
            });

            writeDiagnostic('HISTORY LOAD SUCCESS', {
                mode: mode,
                summary: lastHistoryRestoreSummary
            });

            if (historyNotifyOnComplete) {
                if (restored > 0) {
                    notify(
                        'Синхронізовано: ' + restored + ' нових записів',
                        'success'
                    );
                } else {
                    notify(
                        history.length
                            ? 'Історія перевірена. Нового прогресу немає.'
                            : 'Історія перегляду поки порожня.',
                        'success'
                    );
                }
            }

            if (historyNoticeRequested) {
                showSyncSuccess(lastHistoryRestoreSummary);
            }

            historyNotifyOnComplete = false;
            historyNoticeRequested = false;

            return true;
        })
        .catch(function (error) {
            historyNotifyOnComplete = false;
            historyNoticeRequested = false;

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

            incrementStatistic('sync_failures');

            if (showResult) {
                incrementStatistic('manual_sync_failures');
            } else {
                incrementStatistic('automatic_sync_failures');
            }

            /* Backoff is independent of the scheduler timer. */
            historyFailureCount++;

            var retryDelay = getHistoryRetryDelay();
            historyRetryAfter = Date.now() + retryDelay;

            updateStatistics({
                last_sync_duration_ms: Date.now() - started
            });

            writeDiagnostic('HISTORY LOAD FAILURE', {
                endpoint: '/api/history',
                mode: mode,
                error: error.message,
                error_name: error.name || '',
                timeout: !!error.isTimeout,
                failure_count: historyFailureCount,
                retry_in_ms: retryDelay,
                retry_after: new Date(historyRetryAfter).toISOString()
            });

            notify(
                'Помилка синхронізації: ' + error.message,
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
                historyCurrentMode = '';
            }

            if (hasQueuedSaves()) {
                scheduleSaveDrain(immediateSaveRequested ? 0 : 100);
            } else if (!saveRunning) {
                immediateSaveRequested = false;
            }

            return ok;
        });

    historyLoading = req;
    return req;
}

function getRetryDelayForSync() {
    return getRetryDelay(RETRY_MIN, RETRY_MAX, retryCount, 4);
}

function scheduleHistorySync(delay) {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = null;

    if (!initialized || !autoRefreshEnabled() || !enabled()) return;

    var requestedDelay = Math.max(0, Number(delay) || 0);

    /* Do not let the automatic timer bypass history backoff. */
    if (historyRetryAfter > Date.now()) {
        requestedDelay = Math.max(
            requestedDelay,
            historyRetryAfter - Date.now()
        );
    }

    syncTimer = setTimeout(function () {
        syncTimer = null;

        if (!initialized || !autoRefreshEnabled() || !enabled()) return;
        if (!isReadyForSync()) return scheduleHistorySync(60000);
        if (connectionCheckPromise) return scheduleHistorySync(15000);

        if (saveRunning || hasQueuedSaves()) {
            writeDiagnostic('SMART SYNC SKIPPED', {
                reason: 'pending_local_saves',
                queue_size: Object.keys(saveQueue).length
            });

            return scheduleHistorySync(SYNC_INTERVAL);
        }

        loadRemoteHistory().then(function (ok) {
            if (!autoRefreshEnabled() || !enabled()) return;

            if (ok || [
                'preempted',
                'deferred',
                'aborted',
                'skipped_recent_check',
                'retry_cooldown'
            ].indexOf(historyLastOutcome) !== -1) {
                if (historyLastOutcome !== 'retry_cooldown') {
                    retryCount = 0;
                }

                return scheduleHistorySync(SYNC_INTERVAL);
            }

            retryCount++;
            scheduleHistorySync(getRetryDelayForSync());
        });
    }, requestedDelay);
}

function updateAutomaticRefresh() {
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = null;
    retryCount = 0;

    if (initialized && autoRefreshEnabled() && enabled()) {
        scheduleHistorySync(SYNC_INTERVAL);
    }
}

function handleEnabledChange() {
    if (!enabled()) {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = null;

        if (historyLoading && historyController) {
            try { historyController.abort(); } catch (e) {}
        }

        writeDiagnostic('SYNC DISABLED BY USER', {});
        notify('Синхронізацію вимкнено');
        return;
    }

    writeDiagnostic('SYNC ENABLED BY USER', {});
    updateAutomaticRefresh();

    if (getToken()) {
        loadRemoteHistory({ premiumNotice: true });
    }
}

function handleTokenChange() {
    authGeneration++;
    historyRequestGeneration++;

    if (historyLoading && historyController) {
        try { historyController.abort(); } catch (e) {}
    }

    connectionCheckPromise = null;
    lastHistoryCheck = 0;
    lastSuccessfulHistoryCheck = 0;
    historyFailureCount = 0;
    historyRetryAfter = 0;
    lastRemoteState = {};
    remoteHashes = {};

    writeDiagnostic('TOKEN CHANGED', {
        token_present: !!getToken(),
        auth_generation: authGeneration
    });

    if (getToken() && enabled()) {
        setTimeout(function () {
            verifyToken(true).catch(function () {});
        }, 500);
    }
}

function verifyToken(showMessage) {
    if (connectionCheckPromise) return connectionCheckPromise;

    if (!getToken()) {
        if (showMessage) notify('Введи спільний токен Lampa Sync', 'error');
        return Promise.reject(new Error('Токен не введено'));
    }

    var currentGeneration = authGeneration;

    writeDiagnostic('AUTH START', {
        endpoint: '/api/me',
        token_present: true
    });

    var promise = request('/api/me', 'GET').then(function (data) {
        if (currentGeneration !== authGeneration) {
            throw new Error('Токен змінено під час перевірки');
        }

        /* Never include user_id in diagnostic output. */
        writeDiagnostic('AUTH SUCCESS', {
            device_name: data.device_name || null,
            success: data.success
        });

        notify(
            'Lampa Sync підключено: ' + (data.device_name || 'пристрій'),
            'success'
        );

        return loadRemoteHistory({
            manual: true,
            premiumNotice: true
        }).then(function () {
            return data;
        });
    }).catch(function (error) {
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

    connectionCheckPromise = promise.finally(function () {
        connectionCheckPromise = null;
    });

    return connectionCheckPromise;
}

function checkConnection() {
    if (!enabled()) return notify('Спочатку увімкни синхронізацію', 'error');
    if (!getToken()) return notify('Спочатку введи спільний токен', 'error');
    if (connectionCheckPromise) return notify('Перевірка вже виконується');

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

    notify('Перевіряю сервер і базу даних...', 'default');

    fetchJson(API + '/api/status', {
        method: 'GET',
        cache: 'no-store'
    }, GET_TIMEOUT).then(function (result) {
        recordHttpOutcome('/api/status', 'GET', result, {
            server_version: result.data.version || null,
            server_status: result.data.status || null,
            database: result.data.database === true,
            success: result.data.success === true
        }, false);

        notify('Сервер доступний: ' + result.duration_ms + ' мс', 'success');
    }).catch(function (error) {
        if (!error.responseTimeMs) {
            error.responseTimeMs = Date.now() - started;
        }

        recordHttpOutcome('/api/status', 'GET', error, null, true);

        notify(
            'Помилка перевірки сервера: ' + error.message,
            'error',
            10000
        );
    });
}

function formatDate(value) {
    if (!value) return 'Ще не було';

    try {
        return new Date(value).toLocaleString();
    } catch (e) {
        return String(value);
    }
}

function showStatistics() {
    var s = getStatisticsSummary();

    var message =
        '<div style="text-align:left;line-height:1.65">' +
        '<b>СТАТИСТИКА СИНХРОНІЗАЦІЇ</b><br><br>' +

        'Усього перевірок: <b>' + s.sync_attempts + '</b><br>' +
        'Успішних: <b>' + s.sync_successes + '</b><br>' +
        'Помилок: <b>' + s.sync_failures + '</b><br><br>' +

        '<b>РУЧНА СИНХРОНІЗАЦІЯ</b><br>' +
        'Запитів: <b>' + s.manual_sync_attempts + '</b><br>' +
        'Успішних: <b>' + s.manual_sync_successes + '</b><br>' +
        'Помилок: <b>' + s.manual_sync_failures + '</b><br><br>' +

        '<b>АВТОМАТИЧНА СИНХРОНІЗАЦІЯ</b><br>' +
        'Запитів: <b>' + s.automatic_sync_attempts + '</b><br>' +
        'Успішних: <b>' + s.automatic_sync_successes + '</b><br>' +
        'Помилок: <b>' + s.automatic_sync_failures + '</b><br><br>' +

        'Відновлено записів: <b>' + s.restored_total + '</b><br>' +
        'Пропущено: <b>' + s.skipped_total + '</b><br>' +
        'Помилок відновлення: <b>' + s.restore_errors + '</b><br><br>' +

        'Збережень: <b>' + s.save_successes + '</b><br>' +
        'Помилок збереження: <b>' + s.save_failures + '</b><br>' +
        'Повторних спроб: <b>' + s.retry_attempts + '</b><br><br>' +

        'Остання перевірка: ' + formatDate(s.last_sync_at) + '<br>' +
        'Остання успішна: ' + formatDate(s.last_success_at) + '<br>' +
        'Час останнього запиту: ' +
            (s.last_api_latency_ms || '—') + ' мс<br>' +
        'Останнє відновлення: ' +
            s.last_restored_count + ' / ' + s.last_history_count +
        '</div>';

    if (Lampa.Noty) {
        Lampa.Noty.show(message, {
            style: 'default',
            time: 18000
        });
    }
}

function resetStatistics() {
    statistics = {
        sync_attempts: 0,
        sync_successes: 0,
        sync_failures: 0,

        manual_sync_attempts: 0,
        manual_sync_successes: 0,
        manual_sync_failures: 0,

        automatic_sync_attempts: 0,
        automatic_sync_successes: 0,
        automatic_sync_failures: 0,

        restored_total: 0,
        skipped_total: 0,
        restore_errors: 0,
        save_successes: 0,
        save_failures: 0,
        retry_attempts: 0,

        last_sync_at: null,
        last_success_at: null,
        last_sync_duration_ms: null,
        last_api_latency_ms: null,
        last_restored_count: 0,
        last_history_count: 0,
        started_at: new Date().toISOString()
    };

    saveStatistics();
    writeDiagnostic('STATISTICS RESET', {});
    notify('Статистику синхронізації скинуто', 'success');
}

function registerSettings() {
    if (!Lampa.SettingsApi) return;

    Lampa.SettingsApi.addComponent({
        component: COMPONENT,
        name: 'Lampa Sync',
        icon: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 7v5h-5"/><path d="M4 17v-5h5"/><path d="M5.6 9A7 7 0 0 1 18 6l2 6"/><path d="M18.4 15A7 7 0 0 1 6 18l-2-6"/></svg>'
    });

    var items = [
        { title: 'ЗАГАЛЬНІ НАЛАШТУВАННЯ', name: 'lampa_sync_section_general' },
        {
            name: KEYS.enabled,
            type: 'trigger',
            default: true,
            label: 'Увімкнути синхронізацію',
            desc: 'Дозволити збереження та відновлення прогресу перегляду',
            onChange: function () {
                setTimeout(handleEnabledChange, 200);
            }
        },
        {
            name: KEYS.autoRefresh,
            type: 'trigger',
            default: true,
            label: 'Автоматичне оновлення з інших пристроїв',
            desc: 'Перевіряти новий прогрес кожні 2 хвилини',
            onChange: function () {
                setTimeout(updateAutomaticRefresh, 200);
            }
        },
        { title: 'ОБЛІКОВИЙ ЗАПИС', name: 'lampa_sync_section_account' },
        {
            name: KEYS.token,
            type: 'input',
            values: '',
            placeholder: 'Встав спільний токен',
            default: '',
            label: 'Спільний токен доступу',
            desc: 'Використовуй однаковий токен на всіх своїх пристроях',
            onChange: function () {
                setTimeout(handleTokenChange, 500);
            }
        },
        {
            name: KEYS.checkConn,
            type: 'button',
            label: 'Перевірити підключення',
            desc: 'Перевірити токен і синхронізувати історію',
            onChange: function () {
                setTimeout(checkConnection, 100);
            }
        },
        {
            name: KEYS.checkServer,
            type: 'button',
            label: 'Перевірити сервер',
            desc: 'Перевірити доступність Worker і бази даних',
            onChange: function () {
                setTimeout(checkServer, 100);
            }
        },
        { title: 'СТАТИСТИКА', name: 'lampa_sync_section_statistics' },
        {
            name: 'lampa_sync_show_statistics',
            type: 'button',
            label: 'Статистика синхронізації',
            desc: 'Переглянути ручну й автоматичну синхронізацію',
            onChange: function () {
                setTimeout(showStatistics, 100);
            }
        },
        {
            name: 'lampa_sync_reset_statistics',
            type: 'button',
            label: 'Скинути статистику',
            desc: 'Обнулити локальні лічильники синхронізації',
            onChange: function () {
                setTimeout(resetStatistics, 100);
            }
        },
        { title: 'ДІАГНОСТИКА', name: 'lampa_sync_section_diagnostics' },
        {
            name: KEYS.diagnosticExport,
            type: 'button',
            label: 'Експортувати звіт JSON',
            desc: 'Створити файл із повною діагностикою та статистикою',
            onChange: function () {
                setTimeout(exportDiagnostic, 100);
            }
        },
        {
            name: KEYS.diagnosticBtn,
            type: 'button',
            label: 'Скопіювати діагностику',
            desc: 'Скопіювати повний звіт у буфер обміну',
            onChange: function () {
                setTimeout(copyDiagnostic, 100);
            }
        }
    ];

    items.forEach(function (item) {
        if (item.title) {
            Lampa.SettingsApi.addParam({
                component: COMPONENT,
                param: { name: item.name, type: 'title' },
                field: { name: item.title }
            });
            return;
        }

        var param = {
            name: item.name,
            type: item.type
        };

        if ('default' in item) param.default = item.default;
        if ('values' in item) param.values = item.values;
        if ('placeholder' in item) param.placeholder = item.placeholder;

        var entry = {
            component: COMPONENT,
            param: param,
            field: {
                name: item.label,
                description: item.desc
            }
        };

        if (item.onChange) entry.onChange = item.onChange;
        Lampa.SettingsApi.addParam(entry);
    });
}

function init() {
    if (initialized) return;

    if (!window.Lampa || !Lampa.SettingsApi ||
        !Lampa.Timeline || !Lampa.Timeline.listener) {
        return false;
    }

    initialized = true;

    var metrics = readStorage(KEYS.metrics, {});
    var errors = readStorage(KEYS.errors, []);

    lastRequestMetrics = metrics && typeof metrics === 'object' &&
        !Array.isArray(metrics) ? metrics : {};

    recentErrors = Array.isArray(errors) ? errors.slice(0, 10) : [];

    loadStatistics();
    registerSettings();

    Lampa.Timeline.listener.follow('update', saveTimeline);

    if (Lampa.Player && Lampa.Player.listener &&
        typeof Lampa.Player.listener.follow === 'function') {
        try {
            Lampa.Player.listener.follow('close', function () {
                writeDiagnostic('PLAYER CLOSE EVENT RECEIVED', {
                    queued: Object.keys(saveQueue).length,
                    save_running: saveRunning,
                    history_loading: !!historyLoading
                });

                flushSaveQueueImmediately();
            });
        } catch (e) {}
    }

    if (Lampa.Listener && Lampa.Listener.follow) {
        Lampa.Listener.follow('state:changed', function (event) {
            if (event && event.data &&
                event.data.target === 'timeline') {
                saveTimeline(event);
            }
        });
    }

    writeDiagnostic('PLUGIN INITIALIZED', {
        version: VERSION,
        enabled: enabled(),
        token_present: !!getToken(),
        worker_compatibility: '2.0.2',
        get_timeout_ms: GET_TIMEOUT,
        post_timeout_ms: POST_TIMEOUT
    });

    if (getToken() && enabled()) {
        loadRemoteHistory({ premiumNotice: true });
    }

    updateAutomaticRefresh();

    return true;
}

function start() {
    if (init()) return;

    if (window.Lampa && Lampa.Listener && Lampa.Listener.follow) {
        Lampa.Listener.follow('app', function (event) {
            if (event && event.type === 'ready') init();
        });
    }
}

if (window.appready) {
    start();
} else if (window.Lampa && Lampa.Listener && Lampa.Listener.follow) {
    Lampa.Listener.follow('app', function (event) {
        if (event && event.type === 'ready') start();
    });
}

})();
