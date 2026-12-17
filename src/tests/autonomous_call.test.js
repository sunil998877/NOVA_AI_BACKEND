import { test } from "node:test";
import assert from "node:assert/strict";
import { startAutonomousCall } from "../services/ase/autonomousCall.service.js";
import { plivoVoiceAdapter } from "../services/ase/adapters/plivoVoice.adapter.js";

test("autonomous start uses the scheduler, not click-to-call", async () => {
    let processed = null;
    const result = await startAutonomousCall(1, 218, {
        Lead: {
            findById: async () => ({
                id: 218,
                phone: "+919153011403",
                phone_country: "IN",
                do_not_contact: 0,
                organization_id: 1,
            }),
            updateById: async (_id, fields) => ({
                id: 218,
                phone: "+919153011403",
                phone_country: "IN",
                organization_id: 1,
                ...fields,
            }),
        },
        scheduler: {
            processLeadAction: async (lead, flags) => {
                processed = { lead, flags };
                return { executed: true };
            },
        },
    });
    assert.equal(result.executed, true);
    assert.equal(result.action, "CALL");
    assert.equal(processed.lead.id, 218);
    assert.ok(processed.flags);
});

test("autonomous start rejects countryless or invalid phone numbers", async () => {
    await assert.rejects(
        () =>
            startAutonomousCall(1, 219, {
                Lead: {
                    findById: async () => ({
                        id: 219,
                        phone: "9153011403",
                        do_not_contact: 0,
                        organization_id: 1,
                    }),
                },
            }),
        (err) => err?.status === 400
    );
    await assert.rejects(
        () =>
            startAutonomousCall(1, 220, {
                Lead: {
                    findById: async () => ({
                        id: 220,
                        phone: "+911234567890",
                        do_not_contact: 0,
                        organization_id: 1,
                    }),
                },
            }),
        (err) => err?.status === 400
    );
});

test("autonomous answer XML is Speak-only so the AI voice can talk", () => {
    const xml = plivoVoiceAdapter.generateAnswerXml({
        message: "Hello from Nova, this is an AI conversation.",
    });
    assert.match(xml, /<Speak/);
    assert.doesNotMatch(xml, /<Dial/);
    assert.doesNotMatch(xml, /MultiPartyCall/);
});
