import test from "node:test";
import assert from "node:assert/strict";
import {
    createZoomMeeting,
    formatZoomEmailBlock,
    getZoomMeetingEmailPayload,
    resetZoomTokenCache,
} from "../services/calendar/zoomMeeting.service.js";

function withEnv(vars, fn) {
    const saved = {};
    for (const [k, v] of Object.entries(vars)) {
        saved[k] = process.env[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            resetZoomTokenCache();
            for (const [k, v] of Object.entries(saved)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        });
}

test("returns ZOOM_NOT_CONFIGURED when no API credentials or static URL are set", async () => {
    await withEnv(
        {
            ZOOM_ACCOUNT_ID: undefined,
            ZOOM_CLIENT_ID: undefined,
            ZOOM_CLIENT_SECRET: undefined,
            ZOOM_STATIC_MEETING_URL: undefined,
        },
        async () => {
            const res = await createZoomMeeting({ topic: "Intro Call" });
            assert.equal(res.ok, false);
            assert.equal(res.code, "ZOOM_NOT_CONFIGURED");
        }
    );
});

test("falls back to ZOOM_STATIC_MEETING_URL when API keys are omitted", async () => {
    await withEnv(
        {
            ZOOM_ACCOUNT_ID: undefined,
            ZOOM_CLIENT_ID: undefined,
            ZOOM_CLIENT_SECRET: undefined,
            ZOOM_STATIC_MEETING_URL: "https://zoom.us/j/1234567890",
        },
        async () => {
            const res = await getZoomMeetingEmailPayload({
                topic: "NOVA Demo",
                startTime: "2026-12-24T09:30:00.000Z",
                durationMinutes: 30,
                timezone: "Asia/Kolkata",
            });
            assert.equal(res.ok, true);
            assert.equal(res.provider, "zoom_static");
            assert.equal(res.joinUrl, "https://zoom.us/j/1234567890");
            assert.match(res.email.text, /https:\/\/zoom\.us\/j\/1234567890/);
            assert.match(res.email.html, /<a href="https:\/\/zoom\.us\/j\/1234567890">/);
        }
    );
});

test("creates scheduled Zoom meeting with OAuth token caching", async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, headers: init?.headers, body: init?.body });
        if (String(url).includes("/oauth/token")) {
            return {
                ok: true,
                status: 200,
                json: async () => ({ access_token: "tok_abc", expires_in: 3600 }),
            };
        }
        return {
            ok: true,
            status: 201,
            json: async () => ({
                id: 987654321,
                topic: "Product Walkthrough",
                join_url: "https://zoom.us/j/987654321?pwd=xyz",
                start_url: "https://zoom.us/s/987654321",
                password: "xyz",
                start_time: "2026-12-24T09:30:00Z",
                duration: 30,
                timezone: "Asia/Kolkata",
            }),
        };
    };

    await withEnv(
        {
            ZOOM_ACCOUNT_ID: "acct_1",
            ZOOM_CLIENT_ID: "cli_1",
            ZOOM_CLIENT_SECRET: "sec_1",
            ZOOM_USER_ID: "me",
        },
        async () => {
            resetZoomTokenCache();
            const first = await createZoomMeeting({
                topic: "Product Walkthrough",
                startTime: "2026-12-24T09:30:00.000Z",
                durationMinutes: 30,
                timezone: "Asia/Kolkata",
                fetchImpl: fakeFetch,
            });
            const second = await createZoomMeeting({
                topic: "Follow-up",
                startTime: "2026-12-25T09:30:00.000Z",
                durationMinutes: 30,
                timezone: "Asia/Kolkata",
                fetchImpl: fakeFetch,
            });

            assert.equal(first.ok, true);
            assert.equal(first.provider, "zoom");
            assert.equal(first.joinUrl, "https://zoom.us/j/987654321?pwd=xyz");
            assert.equal(second.ok, true);

            const tokenCalls = calls.filter((c) => c.url.includes("/oauth/token"));
            const meetingCalls = calls.filter((c) => c.url.includes("/v2/users/me/meetings"));
            assert.equal(tokenCalls.length, 1);
            assert.equal(meetingCalls.length, 2);

            const block = formatZoomEmailBlock(first);
            assert.match(block.text, /Join Zoom Meeting:/);
            assert.match(block.text, /Passcode: xyz/);
            assert.match(block.html, /<code>xyz<\/code>/);
        }
    );
});
