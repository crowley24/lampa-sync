
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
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

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";

        if (request.method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: CORS_HEADERS
            });
        }

        if (!env.DB) {
            return response({
                success: false,
                error: "D1 database binding DB is missing"
            }, 500);
        }

        try {
            // Health check
            if (path === "/health" && request.method === "GET") {
                const result = await env.DB
                    .prepare("SELECT 1 AS status")
                    .first();

                return response({
                    success: true,
                    status: "ok",
                    database: result?.status === 1
                });
            }

            // Get watch history
            if (
                (path === "/history" || path === "/api/history") &&
                request.method === "GET"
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
                    history: result.results || []
                });
            }

            // Add or update watch history
            if (
                (path === "/history" || path === "/api/history") &&
                (request.method === "POST" || request.method === "PUT")
            ) {
                const body = await readBody(request);

                if (!body) {
                    return response({
                        success: false,
                        error: "Invalid JSON body"
                    }, 400);
                }

                const userId = String(
                    body.user_id || request.headers.get("X-User-Id") || ""
                ).trim();

                const movieId = String(body.movie_id || "").trim();

                if (!userId || !movieId) {
                    return response({
                        success: false,
                        error: "user_id and movie_id are required"
                    }, 400);
                }

                const id = String(
                    body.id || `${userId}_${movieId}`
                );

                const movieType = body.movie_type
                    ? String(body.movie_type)
                    : null;

                const title = body.title
                    ? String(body.title)
                    : null;

                const time = Math.max(
                    0,
                    Math.floor(Number(body.time) || 0)
                );

                const duration = Math.max(
                    0,
                    Math.floor(Number(body.duration) || 0)
                );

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
                    id
                });
            }

            // Delete one history entry
            if (
                (path === "/history" || path === "/api/history") &&
                request.method === "DELETE"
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

            // Delete all history for a user
            if (
                (path === "/history/clear" || path === "/api/history/clear") &&
                request.method === "POST"
            ) {
                const body = await readBody(request);
                const userId = String(
                    body?.user_id || request.headers.get("X-User-Id") || ""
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
                    deleted: result.meta?.changes || 0
                });
            }

            return response({
                success: false,
                error: "Route not found",
                path
            }, 404);

        } catch (error) {
            return response({
                success: false,
                error: error.message || "Internal server error"
            }, 500);
        }
    }
};
