
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-User-Id",
    "Content-Type": "application/json; charset=utf-8"
};

function response(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: CORS_HEADERS
    });
}

function getUserId(request, url) {
    return (
        request.headers.get("X-User-Id") ||
        url.searchParams.get("user_id") ||
        ""
    ).trim();
}

async function readBody(request) {
    try {
        return await request.json();
    } catch {
        return null;
    }
}

function normalizeNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0;
    return Math.max(0, Math.floor(number));
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const method = request.method;

        // CORS preflight
        if (method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: CORS_HEADERS
            });
        }

        try {
            // API home
            if (path === "/" && method === "GET") {
                return response({
                    success: true,
                    name: "Lampa Sync API",
                    version: "1.0.0",
                    status: "running",
                    database: Boolean(env.DB),
                    endpoints: {
                        status: "/api/status",
                        health: "/health",
                        getHistory: "GET /api/history",
                        saveHistory: "POST /api/history",
                        updateHistory: "PUT /api/history",
                        deleteHistory: "DELETE /api/history",
                        clearHistory: "POST /api/history/clear"
                    }
                });
            }




            
            // TEMPORARY API WRITE TEST
            if (path === "/api/test-write" && method === "GET") {
                const userId = "test_user";
                const id = "test_api_002";

                await env.DB.prepare(`
                    INSERT INTO watch_history (
                        id, user_id, movie_id, movie_type,
                        title, time, duration, updated_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
                    ON CONFLICT(id) DO UPDATE SET
                        time = excluded.time,
                        updated_at = unixepoch()
                `).bind(
                    id,
                    userId,
                    "67890",
                    "movie",
                    "Тест запису через API",
                    1200,
                    5400
                ).run();

                return response({
                    success: true,
                    message: "API write test successful",
                    id: id
                });
            }
            
            // Check database binding
            if (!env.DB) {
                return response({
                    success: false,
                    error: "D1 database binding DB is missing"
                }, 500);
            }

            // API status
            if (
                (path === "/api/status" || path === "/health") &&
                method === "GET"
            ) {
                const result = await env.DB
                    .prepare("SELECT 1 AS status")
                    .first();

                return response({
                    success: true,
                    name: "Lampa Sync API",
                    version: "1.0.0",
                    status: "ok",
                    database: result?.status === 1
                });
            }

            // GET WATCH HISTORY
            if (
                (path === "/history" || path === "/api/history") &&
                method === "GET"
            ) {
                const userId = getUserId(request, url);

                if (!userId) {
                    return response({
                        success: false,
                        error: "user_id is required"
                    }, 400);
                }

                const result = await env.DB
                    .prepare(`
                        SELECT
                            id,
                            user_id,
                            movie_id,
                            movie_type,
                            title,
                            time,
                            duration,
                            updated_at
                        FROM watch_history
                        WHERE user_id = ?
                        ORDER BY updated_at DESC
                    `)
                    .bind(userId)
                    .all();

                return response({
                    success: true,
                    count: result.results?.length || 0,
                    history: result.results || []
                });
            }

            // ADD OR UPDATE WATCH HISTORY
            if (
                (path === "/history" || path === "/api/history") &&
                (method === "POST" || method === "PUT")
            ) {
                const body = await readBody(request);

                if (!body || typeof body !== "object") {
                    return response({
                        success: false,
                        error: "Invalid JSON body"
                    }, 400);
                }

                const userId = String(
                    body.user_id ||
                    request.headers.get("X-User-Id") ||
                    ""
                ).trim();

                const movieId = String(
                    body.movie_id || ""
                ).trim();

                if (!userId || !movieId) {
                    return response({
                        success: false,
                        error: "user_id and movie_id are required"
                    }, 400);
                }

                const id = String(
                    body.id || `${userId}_${movieId}`
                ).trim();

                const movieType =
                    body.movie_type != null
                        ? String(body.movie_type)
                        : null;

                const title =
                    body.title != null
                        ? String(body.title)
                        : null;

                const time = normalizeNumber(body.time);
                const duration = normalizeNumber(body.duration);

                await env.DB
                    .prepare(`
                        INSERT INTO watch_history (
                            id,
                            user_id,
                            movie_id,
                            movie_type,
                            title,
                            time,
                            duration,
                            updated_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())

                        ON CONFLICT(id) DO UPDATE SET
                            user_id = excluded.user_id,
                            movie_id = excluded.movie_id,
                            movie_type = excluded.movie_type,
                            title = excluded.title,
                            time = excluded.time,
                            duration = excluded.duration,
                            updated_at = unixepoch()
                    `)
                    .bind(
                        id,
                        userId,
                        movieId,
                        movieType,
                        title,
                        time,
                        duration
                    )
                    .run();

                return response({
                    success: true,
                    message: "History saved",
                    id,
                    user_id: userId,
                    movie_id: movieId,
                    time,
                    duration
                });
            }

            // DELETE ONE HISTORY ENTRY
            if (
                (path === "/history" || path === "/api/history") &&
                method === "DELETE"
            ) {
                const userId = getUserId(request, url);
                const movieId = url.searchParams.get("movie_id");
                const id = url.searchParams.get("id");

                if (!userId || (!movieId && !id)) {
                    return response({
                        success: false,
                        error: "user_id and movie_id or id are required"
                    }, 400);
                }

                let result;

                if (id) {
                    result = await env.DB
                        .prepare(`
                            DELETE FROM watch_history
                            WHERE user_id = ? AND id = ?
                        `)
                        .bind(userId, id)
                        .run();
                } else {
                    result = await env.DB
                        .prepare(`
                            DELETE FROM watch_history
                            WHERE user_id = ? AND movie_id = ?
                        `)
                        .bind(userId, movieId)
                        .run();
                }

                return response({
                    success: true,
                    deleted: result.meta?.changes || 0
                });
            }

            // CLEAR ALL HISTORY FOR ONE USER
            if (
                (
                    path === "/history/clear" ||
                    path === "/api/history/clear"
                ) &&
                method === "POST"
            ) {
                const body = await readBody(request);

                const userId = String(
                    body?.user_id ||
                    request.headers.get("X-User-Id") ||
                    ""
                ).trim();

                if (!userId) {
                    return response({
                        success: false,
                        error: "user_id is required"
                    }, 400);
                }

                const result = await env.DB
                    .prepare(`
                        DELETE FROM watch_history
                        WHERE user_id = ?
                    `)
                    .bind(userId)
                    .run();

                return response({
                    success: true,
                    message: "History cleared",
                    deleted: result.meta?.changes || 0
                });
            }

            // UNKNOWN ROUTE
            return response({
                success: false,
                error: "Route not found",
                path,
                method
            }, 404);

        } catch (error) {
            return response({
                success: false,
                error: error.message || "Internal server error"
            }, 500);
        }
    }
};
