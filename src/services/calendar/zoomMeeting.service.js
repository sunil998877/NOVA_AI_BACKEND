const ZOOM_TOKEN_URL = "https://zoom.us/oauth/token";
const ZOOM_API_BASE = "https://api.zoom.us/v2";
const REQUEST_TIMEOUT_MS = 15000;
const TOKEN_EXPIRY_BUFFER_MS = 60 * 1000;

let tokenCache = {
    accessToken: null,
    expiresAt: 0,
    accountKey: null,
};

function getZoomConfig() {
    const accountId = String(process.env.ZOOM_ACCOUNT_ID || "").trim();
    const clientId = String(process.env.ZOOM_CLIENT_ID || "").trim();
    const clientSecret = String(process.env.ZOOM_CLIENT_SECRET || "").trim();
    const defaultUserId = String(process.env.ZOOM_USER_ID || "me").trim() || "me";
    const staticMeetingUrl = String(process.env.ZOOM_STATIC_MEETING_URL || "").trim();
    return { accountId, clientId, clientSecret, defaultUserId, staticMeetingUrl };
}

export function resetZoomTokenCache() {
    tokenCache = { accessToken: null, expiresAt: 0, accountKey: null };
}

export function isZoomApiConfigured() {
    const { accountId, clientId, clientSecret } = getZoomConfig();
    return Boolean(accountId && clientId && clientSecret);
}

export function isZoomConfigured() {
    const { staticMeetingUrl } = getZoomConfig();
    return isZoomApiConfigured() || Boolean(staticMeetingUrl);
}

export async function getZoomAccessToken({ fetchImpl = globalThis.fetch } = {}) {
    const { accountId, clientId, clientSecret } = getZoomConfig();
    if (!accountId || !clientId || !clientSecret) {
        const err = new Error("Zoom credentials missing (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET)");
        err.code = "ZOOM_NOT_CONFIGURED";
        throw err;
    }

    const accountKey = `${accountId}:${clientId}`;
    if (
        tokenCache.accessToken &&
        tokenCache.accountKey === accountKey &&
        Date.now() < tokenCache.expiresAt - TOKEN_EXPIRY_BUFFER_MS
    ) {
        return tokenCache.accessToken;
    }

    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
    const url = `${ZOOM_TOKEN_URL}?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`;
    const response = await fetchImpl(url, {
        method: "POST",
        headers: {
            Authorization: `Basic ${basicAuth}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data?.access_token) {
        const err = new Error(data?.reason || data?.message || `Zoom OAuth failed (${response.status})`);
        err.code = "ZOOM_AUTH_FAILED";
        err.status = response.status;
        throw err;
    }

    const expiresInSec = Number(data.expires_in || 3600);
    tokenCache = {
        accessToken: data.access_token,
        expiresAt: Date.now() + expiresInSec * 1000,
        accountKey,
    };
    return tokenCache.accessToken;
}

export async function createZoomMeeting({
    topic = "Discovery Meeting",
    startTime = null,
    durationMinutes = 30,
    timezone = "Asia/Kolkata",
    agenda = "",
    hostEmail = "",
    fetchImpl = globalThis.fetch,
} = {}) {
    const cfg = getZoomConfig();
    const duration = Math.max(5, Math.min(Number(durationMinutes) || 30, 480));
    const startIso = startTime ? new Date(startTime).toISOString() : null;

    if (!isZoomApiConfigured()) {
        if (cfg.staticMeetingUrl) {
            return {
                ok: true,
                provider: "zoom_static",
                meetingId: null,
                topic,
                joinUrl: cfg.staticMeetingUrl,
                startUrl: null,
                password: null,
                startTime: startIso,
                durationMinutes: duration,
                timezone,
            };
        }
        return {
            ok: false,
            code: "ZOOM_NOT_CONFIGURED",
            message: "Set ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET (or ZOOM_STATIC_MEETING_URL) in Backend/.env",
        };
    }

    try {
        const accessToken = await getZoomAccessToken({ fetchImpl });
        const userId = encodeURIComponent(String(hostEmail || cfg.defaultUserId || "me").trim());
        const payload = {
            topic: String(topic || "Discovery Meeting").slice(0, 200),
            type: startIso ? 2 : 1,
            duration,
            timezone,
            agenda: String(agenda || "").slice(0, 2000),
            settings: {
                waiting_room: true,
                join_before_host: false,
                mute_upon_entry: true,
                approval_type: 2,
                auto_recording: "none",
            },
        };
        if (startIso) payload.start_time = startIso;

        const response = await fetchImpl(`${ZOOM_API_BASE}/users/${userId}/meetings`, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok || !data?.join_url) {
            return {
                ok: false,
                code: "ZOOM_CREATE_FAILED",
                status: response.status,
                message: data?.message || `Zoom API error (${response.status})`,
            };
        }

        return {
            ok: true,
            provider: "zoom",
            meetingId: data.id ? String(data.id) : null,
            topic: data.topic || topic,
            joinUrl: data.join_url,
            startUrl: data.start_url || null,
            password: data.password || null,
            startTime: data.start_time || startIso,
            durationMinutes: Number(data.duration || duration),
            timezone: data.timezone || timezone,
        };
    } catch (err) {
        return {
            ok: false,
            code: err?.code || "ZOOM_ERROR",
            message: err?.message || "Could not create Zoom meeting",
        };
    }
}

function escapeHtml(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function formatDisplayTime(startTime, timezone) {
    if (!startTime) return "";
    const date = new Date(startTime);
    if (Number.isNaN(date.getTime())) return "";
    try {
        return new Intl.DateTimeFormat("en-IN", {
            timeZone: timezone || "Asia/Kolkata",
            dateStyle: "medium",
            timeStyle: "short",
        }).format(date);
    } catch {
        return date.toISOString();
    }
}

export function formatZoomEmailBlock({
    topic = "Discovery Meeting",
    joinUrl = "",
    startTime = null,
    durationMinutes = 30,
    timezone = "Asia/Kolkata",
    password = null,
} = {}) {
    if (!joinUrl) return { text: "", html: "" };
    const when = formatDisplayTime(startTime, timezone);
    const lines = [
        `Meeting: ${topic}`,
        ...(when ? [`Time: ${when} (${timezone}) · ${durationMinutes} min`] : []),
        `Join Zoom Meeting: ${joinUrl}`,
        ...(password ? [`Passcode: ${password}`] : []),
    ];

    const htmlLines = [
        `<p><strong>${escapeHtml(topic)}</strong></p>`,
        ...(when ? [`<p>Time: ${escapeHtml(when)} (${escapeHtml(timezone)}) &middot; ${Number(durationMinutes)} min</p>`] : []),
        `<p>Join Zoom Meeting: <a href="${escapeHtml(joinUrl)}">${escapeHtml(joinUrl)}</a></p>`,
        ...(password ? [`<p>Passcode: <code>${escapeHtml(password)}</code></p>`] : []),
    ];

    return {
        text: lines.join("\n"),
        html: htmlLines.join("\n"),
    };
}

export async function getZoomMeetingEmailPayload(options = {}) {
    const meeting = await createZoomMeeting(options);
    if (!meeting.ok) return meeting;
    return {
        ...meeting,
        email: formatZoomEmailBlock(meeting),
    };
}
