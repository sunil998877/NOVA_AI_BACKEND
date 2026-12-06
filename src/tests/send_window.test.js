import { test } from "node:test";
import assert from "node:assert/strict";
import {
    buildOptimalSendWindow,
    isWithinCallingHours,
    calculateNextCallingTime,
} from "../services/ase/callingHours.service.js";

test("each lead gets its own send window from status, location, and id", () => {
    const sarah = buildOptimalSendWindow(
        { id: 13, status: "INTERESTED", email: "sarah@apextech.io", city: "San Francisco", state: "CA" },
        { action: "EMAIL", delayHours: 0, status: "INTERESTED", engagementScore: 40, emailOpens: 1 }
    );
    const kabir = buildOptimalSendWindow(
        { id: 11, status: "CONTACTED", email: "kabir@example.com", city: "Pune", state: "Maharashtra" },
        { action: "WAIT", delayHours: 4, status: "CONTACTED", engagementScore: 10, emailOpens: 0 }
    );
    const callLead = buildOptimalSendWindow(
        { id: 7, status: "ENGAGED", email: "reyansh@example.com", city: "Mumbai" },
        { action: "CALL", delayHours: 1, status: "ENGAGED", engagementScore: 70, emailOpens: 3 }
    );

    assert.equal(sarah.timezone, "America/Los_Angeles");
    assert.equal(kabir.timezone, "Asia/Kolkata");
    assert.notEqual(sarah.start, kabir.start);
    assert.notEqual(sarah.localHour, callLead.localHour);
    assert.ok(sarah.localHour >= 9 && sarah.localHour < 20);
    assert.ok(new Date(sarah.end) > new Date(sarah.start));
});

test("calculateNextCallingTime lands inside Mon-Fri 9:00-20:00 in lead timezone", () => {
    const lead = { id: 190, email: "skp66235@gmail.com", city: "Mohali", state: "India" };
    const next = calculateNextCallingTime(lead, { delaySeconds: 0 });
    assert.ok(next instanceof Date);
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat("en-US", {
            timeZone: "Asia/Kolkata",
            weekday: "short",
            hour: "numeric",
            hour12: false,
        }).formatToParts(next).map((p) => [p.type, p.value])
    );
    assert.ok(["Mon", "Tue", "Wed", "Thu", "Fri"].includes(parts.weekday), `Expected weekday, got ${parts.weekday}`);
    const hour = Number(parts.hour) % 24;
    assert.ok(hour >= 9 && hour < 20, `Expected hour in [9, 20), got ${hour}`);
    assert.equal(typeof isWithinCallingHours(lead), "boolean");
});
