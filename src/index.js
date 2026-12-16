

/**
 * LAMPA SYNC API 1.0
 * Cloudflare Workers + D1
 * Personal Sync Token Authentication
 */

const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Content-Type": "application/json; charset=utf-8"
};

function response(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: corsHeaders
    });
}

function generateToken() {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);

    return Array.from(bytes)
        .map(b => b.toString(16).padStart(2, "0"))
        .join("");
}

async function hashToken(token) {
    const data = new TextEncoder().encode(token);
    const hash = await crypto.subtle.digest("SHA-256", data);

    return Array.from(new Uint8Array(hash))
        .map(b => b.toString(16).padStart(2, "0"))
        .join("");
}

async function authenticate(request, env) {
    const authorization = request.headers.get("Authorization") || "";
    const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);

    if (!match) return null;

    const tokenHash = await hashToken(match[1]);

    return await env.DB.prepare(
        "SELECT id FROM users WHERE token_hash = ?"
    ).bind(tokenHash).first();
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;

        if (request.method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: corsHeaders
            });
        }

        try {
            // API STATUS
            if (path === "/" || path === "/api/status") {
                return response({
                    success: true,
                    service: "Lampa Sync API",
                    version: "1.0",
                    status: "online"
                });
            }

            // CREATE ACCOUNT
            if (path === "/api/register" && request.method === "POST") {
                const token = generateToken();
                const tokenHash = await hashToken(token);
                const userId = crypto.randomUUID();

                await env.DB.prepare(
                    "INSERT INTO users (id, token_hash) VALUES (?, ?)"
                ).bind(userId, tokenHash).run();

                return response({
                    success: true,
                    user_id: userId,
                    sync_code: token,
                    message: "Sync account created. Save your sync code!"
                }, 201);
            }

            // AUTHENTICATION
            const user = await authenticate(request, env);

            if (!user) {
                return response({
                    success: false,
                    error: "Invalid or missing sync code"
                }, 401);
            }

            // DOWNLOAD HISTORY
            if (path === "/api/sync" && request.method === "GET") {
                const result = await env.DB.prepare(
                    `SELECT item_id, payload, updated_at
                     FROM watch_history
                     WHERE user_id = ?
                     ORDER BY updated_at DESC`
                ).bind(user.id).all();

                const items = (result.results || []).map(row => ({
                    item_id: row.item_id,
                    data: JSON.parse(row.payload),
                    updated_at: row.updated_at
                }));

                return response({
                    success: true,
                    count: items.length,
                    items
                });
            }

            // UPLOAD / UPDATE HISTORY
            if (path === "/api/sync" && request.method === "POST") {
                const body = await request.json();

                if (!Array.isArray(body.items)) {
                    return response({
                        success: false,
                        error: "The items field must be an array"
                    }, 400);
                }

                if (body.items.length > 500) {
                    return response({
                        success: false,
                        error: "Maximum 500 items per request"
                    }, 400);
                }

                let saved = 0;

                for (const item of body.items) {
                    if (!item || typeof item !== "object" || Array.isArray(item)) {
                        continue;
                    }

                    const itemId = String(item.item_id || item.id || "");

                    if (!itemId || itemId.length > 255) {
                        continue;
                    }

                    const payload = JSON.stringify(item);

                    if (payload.length > 100000) {
                        continue;
                    }

                    await env.DB.prepare(
                        `INSERT INTO watch_history
                         (user_id, item_id, payload, updated_at)
                         VALUES (?, ?, ?, datetime('now'))
                         ON CONFLICT(user_id, item_id)
                         DO UPDATE SET
                           payload = excluded.payload,
                           updated_at = datetime('now')`
                    ).bind(user.id, itemId, payload).run();

                    saved++;
                }

                return response({
                    success: true,
                    saved,
                    message: "History synchronized"
                });
            }

            return response({
                success: false,
                error: "Endpoint not found"
            }, 404);

        } catch (error) {
            return response({
                success: false,
                error: "Internal server error"
            }, 500);
        }
    }
};
