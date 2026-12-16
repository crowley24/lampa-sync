
const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-User-Id",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
};

const VERSION = "2.0.0";
const PAIRING_LIFETIME = 600;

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

function randomHex(bytes = 32) {
    const array = new Uint8Array(bytes);
    crypto.getRandomValues(array);

    return Array.from(array)
        .map(value => value.toString(16).padStart(2, "0"))
        .join("");
}

function randomPairingCode() {
    const array = new Uint32Array(1);
    crypto.getRandomValues(array);

    return String(10000000 + (array[0] % 90000000));
}

async function hash(value) {
    const data = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest("SHA-256", data);

    return Array.from(new Uint8Array(digest))
        .map(value => value.toString(16).padStart(2, "0"))
        .join("");
}

async function createPairingCode(env, userId) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomPairingCode();
        const codeHash = await hash(code);

        try {
            await env.DB.prepare(`
                INSERT INTO pairing_codes (
                    code_hash,
                    user_id,
                    expires_at
                )
                VALUES (?, ?, unixepoch() + ?)
            `)
            .bind(codeHash, userId, PAIRING_LIFETIME)
            .run();

            return {
                code,
                expires_in: PAIRING_LIFETIME
            };
        } catch (error) {
            if (attempt === 4) throw error;
        }
    }

    throw new Error("Could not generate pairing code");
}

async function authenticate(request, env) {
    const authorization = request.headers.get("Authorization") || "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);

    if (!match) return null;

    const token = match[1].trim();
    if (!token) return null;

    const tokenHash = await hash(token);

    const device = await env.DB.prepare(`
        SELECT id, user_id, device_name
        FROM device_tokens
        WHERE token_hash = ?
    `)
    .bind(tokenHash)
    .first();

    if (!device) return null;

    await env.DB.prepare(`
        UPDATE device_tokens
        SET last_used = unixepoch()
        WHERE id = ?
    `)
    .bind(device.id)
    .run();

    return {
        user_id: device.user_id,
        device_id: device.id,
        device_name: device.device_name
    };
}

async function resolveUser(request, env, url) {
    const authorization = request.headers.get("Authorization");

    if (authorization) {
        const device = await authenticate(request, env);
        return device ? device.user_id : null;
    }

    // Legacy compatibility.
    // This fallback is not token-protected.
    return getUserId(request, url) || null;
}

async function registerUser(env, body) {
    const userId = crypto.randomUUID();
    const token = randomHex(32);
    const tokenHash = await hash(token);

    const deviceName = String(
        body.device_name || "Перший пристрій"
    ).trim().slice(0, 100);

    await env.DB.batch([
        env.DB.prepare(`
            INSERT INTO users (id, token_hash)
            VALUES (?, ?)
        `).bind(userId, tokenHash),

        env.DB.prepare(`
            INSERT INTO device_tokens (
                id,
                user_id,
                token_hash,
                device_name
            )
            VALUES (?, ?, ?, ?)
        `).bind(
            crypto.randomUUID(),
            userId,
            tokenHash,
            deviceName
        )
    ]);

    const pairing = await createPairingCode(env, userId);

    return {
        success: true,
        user_id: userId,
        token,
        device_name: deviceName,
        pairing_code: pairing.code,
        pairing_expires_in: pairing.expires_in,
        message: "Account created successfully"
    };
}

async function pairDevice(env, body) {
    const code = String(body.code || "").trim();

    if (!/^\d{8}$/.test(code)) {
        return response({
            success: false,
            error: "Invalid pairing code"
        }, 400);
    }

    const codeHash = await hash(code);
    const now = Math.floor(Date.now() / 1000);

    // Atomically consume the code: it can only be used once.
    const pairing = await env.DB.prepare(`
        UPDATE pairing_codes
        SET used_at = ?
        WHERE code_hash = ?
          AND used_at IS NULL
          AND expires_at > ?
        RETURNING user_id
    `)
    .bind(now, codeHash, now)
    .first();

    if (!pairing) {
        return response({
            success: false,
            error: "Pairing code is invalid, expired or already used"
        }, 400);
    }

    const token = randomHex(32);
    const tokenHash = await hash(token);
    const deviceId = crypto.randomUUID();

    const deviceName = String(
        body.device_name || "Новий пристрій"
    ).trim().slice(0, 100);

    await env.DB.prepare(`
        INSERT INTO device_tokens (
            id,
            user_id,
            token_hash,
            device_name
        )
        VALUES (?, ?, ?, ?)
    `)
    .bind(
        deviceId,
        pairing.user_id,
        tokenHash,
        deviceName
    )
    .run();

    return response({
        success: true,
        user_id: pairing.user_id,
        device_id: deviceId,
        token,
        device_name: deviceName,
        message: "Device paired successfully"
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, "") || "/";
        const method = request.method;

        if (method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: CORS_HEADERS
            });
        }

        try {
            if (!env.DB) {
                return response({
                    success: false,
                    error: "D1 database binding DB is missing"
                }, 500);
            }

            // API HOME
            if (path === "/" && method === "GET") {
                return response({
                    success: true,
                    name: "Lampa Sync API",
                    version: VERSION,
                    status: "running",
                    database: true,
                    endpoints: {
                        register: "POST /api/register",
                        me: "GET /api/me",
                        pairingCode: "POST /api/pairing-code",
                        pair: "POST /api/pair",
                        status: "GET /api/status",
                        history: "/api/history"
                    }
                });
            }

            // API STATUS
            if (
                (path === "/api/status" || path === "/health") &&
                method === "GET"
            ) {
                await env.DB.prepare("SELECT 1").first();

                return response({
                    success: true,
                    name: "Lampa Sync API",
                    version: VERSION,
                    status: "ok",
                    database: true
                });
            }

            // REGISTER USER
            if (path === "/api/register" && method === "POST") {
                const body = await readBody(request);

                if (!body || typeof body !== "object") {
                    return response({
                        success: false,
                        error: "Invalid JSON body"
                    }, 400);
                }

                return response(await registerUser(env, body));
            }

            // PAIR DEVICE
            if (path === "/api/pair" && method === "POST") {
                const body = await readBody(request);

                if (!body || typeof body !== "object") {
                    return response({
                        success: false,
                        error: "Invalid JSON body"
                    }, 400);
                }

                return await pairDevice(env, body);
            }

            // AUTHENTICATED ROUTES
            if (
                path === "/api/me" ||
                path === "/api/pairing-code"
            ) {
                const device = await authenticate(request, env);

                if (!device) {
                    return response({
                        success: false,
                        error: "Unauthorized"
                    }, 401);
                }

                if (path === "/api/me" && method === "GET") {
                    return response({
                        success: true,
                        user_id: device.user_id,
                        device_id: device.device_id,
                        device_name: device.device_name
                    });
                }

                if (
                    path === "/api/pairing-code" &&
                    method === "POST"
                ) {
                    const pairing = await createPairingCode(
                        env,
                        device.user_id
                    );

                    return response({
                        success: true,
                        pairing_code: pairing.code,
                        expires_in: pairing.expires_in
                    });
                }
            }

            // GET WATCH HISTORY
            if (
                (path === "/history" || path === "/api/history") &&
                method === "GET"
            ) {
                const userId = await resolveUser(request, env, url);

                if (!userId) {
                    return response({
                        success: false,
                        error: "Unauthorized or user_id is required"
                    }, 401);
                }

                const result = await env.DB.prepare(`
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

                const authorization = request.headers.get("Authorization");

                let userId;

                if (authorization) {
                    const device = await authenticate(request, env);
                    userId = device?.user_id;
                } else {
                    userId = String(
                        body.user_id ||
                        request.headers.get("X-User-Id") ||
                        ""
                    ).trim();
                }

                const movieId = String(body.movie_id || "").trim();

                if (!userId || !movieId) {
                    return response({
                        success: false,
                        error: "Authorized device and movie_id are required"
                    }, 400);
                }

                const id = String(
                    body.id || `${userId}_${movieId}`
                ).trim();

                const movieType = body.movie_type != null
                    ? String(body.movie_type)
                    : null;

                const title = body.title != null
                    ? String(body.title)
                    : null;

                const time = normalizeNumber(body.time);
                const duration = normalizeNumber(body.duration);

                await env.DB.prepare(`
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
                const userId = await resolveUser(request, env, url);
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
                    result = await env.DB.prepare(`
                        DELETE FROM watch_history
                        WHERE user_id = ? AND id = ?
                    `)
                    .bind(userId, id)
                    .run();
                } else {
                    result = await env.DB.prepare(`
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

            // CLEAR HISTORY
            if (
                (
                    path === "/history/clear" ||
                    path === "/api/history/clear"
                ) &&
                method === "POST"
            ) {
                const body = await readBody(request);
                const authorization = request.headers.get("Authorization");

                let userId;

                if (authorization) {
                    const device = await authenticate(request, env);
                    userId = device?.user_id;
                } else {
                    userId = String(
                        body?.user_id ||
                        request.headers.get("X-User-Id") ||
                        ""
                    ).trim();
                }

                if (!userId) {
                    return response({
                        success: false,
                        error: "Unauthorized or user_id is required"
                    }, 401);
                }

                const result = await env.DB.prepare(`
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
