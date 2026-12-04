import { test } from "node:test";
import assert from "node:assert/strict";
import {
    CALL_RESULT,
    CADENCE_ACTIONS,
    ENROLLMENT_STATUS,
    STEP_PURPOSE,
    isFirstTouchEmailPurpose,
    isMissedCallPurpose,
} from "../services/ase/cadence/cadence.constants.js";
import {
    decideAfterCall,
    normalizeCadenceSettings,
    planFirstStep,
    precheckStep,
} from "../services/ase/cadence/cadencePolicy.js";
import { zonedParts } from "../services/ase/cadence/cadenceTime.js";
import {
    buildCadenceTemplate,
    draftCadenceEmail,
    isConnectedCallOutcome,
} from "../services/ase/cadence/cadenceEmailDrafter.js";
import { validateEmailDraft } from "../services/ase/emailQuality.service.js";

const TZ = "Asia/Kolkata";
const MONDAY_11_IST = new Date("2026-11-02T05:30:00.000Z");
const MONDAY_22_IST = new Date("2026-11-02T16:30:00.000Z");
const { settings } = normalizeCadenceSettings({});
const channels = { call: true, email: true };

function makeEnrollment(extra = {}) {
    return {
        id: 1,
        status: ENROLLMENT_STATUS.ACTIVE,
        call_attempts: 1,
        email_attempts: 0,
        started_at: MONDAY_11_IST,
        flags: {},
        ...extra,
    };
}

function makeLead(extra = {}) {
    return {
        id: 101,
        organization_id: 1,
        status: "NEW",
        first_name: "Priya",
        company: "Zenith Logistics",
        email: "priya@zenithlogistics.in",
        phone: "+919876543210",
        phone_e164: "+919876543210",
        phone_validation: "VALID",
        voice_consent: { status: "GRANTED" },
        email_consent: { status: "GRANTED" },
        do_not_contact: 0,
        ...extra,
    };
}

function minutesBetween(a, b) {
    return Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000);
}

test("first action EMAIL schedules FIRST_TOUCH_EMAIL and never mentions a missed call", async () => {
    const { settings: emailFirst } = normalizeCadenceSettings({ firstAction: CADENCE_ACTIONS.EMAIL });
    const first = planFirstStep({ settings: emailFirst, now: MONDAY_11_IST, timezone: TZ, channels });
    assert.equal(first.stepKey, "email:first");
    assert.equal(first.action, CADENCE_ACTIONS.EMAIL);
    assert.equal(first.purpose, STEP_PURPOSE.FIRST_TOUCH_EMAIL);
    assert.equal(isFirstTouchEmailPurpose(first.purpose), true);

    const lead = makeLead({
        metadata: {
            company_research: {
                companyName: "Zenith Logistics",
                industry: "Logistics and Transportation",
                summary: "Zenith Logistics provides freight and supply chain services across India.",
                qualityStatus: "VERIFIED",
                sources: [{ url: "https://zenithlogistics.in" }],
            },
        },
    });
    const draft = await draftCadenceEmail(lead, { purpose: first.purpose });
    assert.equal(draft.purpose, STEP_PURPOSE.FIRST_TOUCH_EMAIL);
    assert.match(draft.text, /NOVA AI/);
    assert.match(draft.text, /prospect research|personalized email campaigns|automated follow-ups|engagement tracking|AI voice calling/i);
    assert.doesNotMatch(draft.text, /tried calling|missed call|couldn't connect|left a .*voicemail/i);
    assert.equal(draft.qualityChecks.eligibleToSend, true);
});

test("first action CALL schedules FIRST_CALL and no first-touch email before call outcome", () => {
    const first = planFirstStep({ settings, now: MONDAY_11_IST, timezone: TZ, channels });
    assert.equal(first.stepKey, "call:1");
    assert.equal(first.action, CADENCE_ACTIONS.CALL);
    assert.equal(first.purpose, STEP_PURPOSE.FIRST_CALL);
    assert.notEqual(first.purpose, STEP_PURPOSE.FIRST_TOUCH_EMAIL);
});

test("unanswered call sequence: NO_ANSWER retries after 2h, then schedules missed-call email 30m after final retry", () => {
    const afterFirst = decideAfterCall({
        settings,
        step: { step_key: "call:1" },
        enrollment: makeEnrollment({ call_attempts: 1 }),
        result: CALL_RESULT.NO_ANSWER,
        now: MONDAY_11_IST,
        timezone: TZ,
        channels,
    });
    assert.equal(afterFirst.newSteps[0].stepKey, "call:2");
    assert.equal(minutesBetween(MONDAY_11_IST, afterFirst.newSteps[0].dueAt), 120);

    const afterRetry = decideAfterCall({
        settings,
        step: { step_key: "call:2" },
        enrollment: makeEnrollment({ call_attempts: 2 }),
        result: CALL_RESULT.NO_ANSWER,
        now: MONDAY_11_IST,
        timezone: TZ,
        channels,
    });
    assert.equal(afterRetry.newSteps[0].stepKey, "email:missed_call");
    assert.equal(afterRetry.newSteps[0].purpose, STEP_PURPOSE.MISSED_CALL_EMAIL);
    assert.equal(minutesBetween(MONDAY_11_IST, afterRetry.newSteps[0].dueAt), 30);
});

test("missed-call email wording adapts to NO_ANSWER vs VOICEMAIL and stays compliant", () => {
    const noAnswer = buildCadenceTemplate({
        purpose: STEP_PURPOSE.MISSED_CALL_FOLLOWUP,
        firstName: "Priya",
        company: "Zenith Logistics",
        senderName: "NOVA AI Team",
        brandName: "NOVA AI",
        research: null,
        grounded: false,
        callOutcome: CALL_RESULT.NO_ANSWER,
    });
    assert.match(noAnswer.subject, /Following up on my call.*Zenith Logistics/);
    assert.match(noAnswer.text, /couldn't connect/i);
    assert.doesNotMatch(noAnswer.text, /voicemail/i);
    assert.equal(validateEmailDraft({ ...noAnswer, noPriorConversation: true }).eligibleToSend, true);

    const voicemail = buildCadenceTemplate({
        purpose: STEP_PURPOSE.MISSED_CALL_EMAIL,
        firstName: "Priya",
        company: "Zenith Logistics",
        senderName: "NOVA AI Team",
        brandName: "NOVA AI",
        research: null,
        grounded: false,
        callOutcome: CALL_RESULT.VOICEMAIL,
    });
    assert.match(voicemail.text, /left a quick voicemail/i);
    assert.equal(validateEmailDraft({ ...voicemail, noPriorConversation: true }).eligibleToSend, true);
});

test("connected/answered calls never trigger or allow generating a missed-call email", async () => {
    assert.equal(isMissedCallPurpose(STEP_PURPOSE.MISSED_CALL_EMAIL), true);
    assert.equal(isMissedCallPurpose(STEP_PURPOSE.MISSED_CALL_FOLLOWUP), true);
    assert.equal(isConnectedCallOutcome("CONNECTED"), true);
    assert.equal(isConnectedCallOutcome(CALL_RESULT.INTERESTED), true);
    assert.equal(isConnectedCallOutcome(CALL_RESULT.NO_ANSWER), false);

    for (const outcome of ["CONNECTED", CALL_RESULT.INTERESTED, CALL_RESULT.MEETING_REQUESTED, CALL_RESULT.FOLLOW_UP_REQUIRED]) {
        assert.throws(
            () => buildCadenceTemplate({
                purpose: STEP_PURPOSE.MISSED_CALL_EMAIL,
                firstName: "Priya",
                company: "Zenith Logistics",
                senderName: "NOVA AI",
                brandName: "NOVA AI",
                research: null,
                grounded: false,
                callOutcome: outcome,
            }),
            /connected call/i
        );
        await assert.rejects(
            () => draftCadenceEmail(makeLead(), { purpose: STEP_PURPOSE.MISSED_CALL_FOLLOWUP, callOutcome: outcome }),
            /connected call/i
        );
    }

    const interestedPlan = decideAfterCall({
        settings,
        step: { step_key: "call:1" },
        enrollment: makeEnrollment(),
        result: CALL_RESULT.INTERESTED,
        now: MONDAY_11_IST,
        timezone: TZ,
        channels,
    });
    assert.equal(interestedPlan.status, ENROLLMENT_STATUS.HANDOFF);
    assert.equal(interestedPlan.newSteps.length, 0);
});

test("BUSY schedules 4h retry without missed-call email; CALLBACK pauses; NOT_INTERESTED/OPT_OUT stop", () => {
    const busy = decideAfterCall({
        settings,
        step: { step_key: "call:1" },
        enrollment: makeEnrollment(),
        result: CALL_RESULT.BUSY,
        now: MONDAY_11_IST,
        timezone: TZ,
        channels,
    });
    assert.equal(busy.newSteps[0].stepKey, "call:2");
    assert.equal(minutesBetween(MONDAY_11_IST, busy.newSteps[0].dueAt), 240);

    const callback = decideAfterCall({
        settings,
        step: { step_key: "call:1" },
        enrollment: makeEnrollment(),
        result: CALL_RESULT.CALLBACK_REQUESTED,
        now: MONDAY_11_IST,
        timezone: TZ,
        channels,
    });
    assert.equal(callback.status, ENROLLMENT_STATUS.CALLBACK);
    assert.equal(callback.cancelOpen, true);
    assert.equal(callback.newSteps.length, 0);

    for (const stopResult of [CALL_RESULT.NOT_INTERESTED, CALL_RESULT.OPT_OUT]) {
        const stopped = decideAfterCall({
            settings,
            step: { step_key: "call:1" },
            enrollment: makeEnrollment(),
            result: stopResult,
            now: MONDAY_11_IST,
            timezone: TZ,
            channels,
        });
        assert.equal(stopped.status, ENROLLMENT_STATUS.STOPPED);
        assert.equal(stopped.cancelOpen, true);
        assert.equal(stopped.newSteps.length, 0);
    }
});

test("precheckStep enforces emailWindow, reply detection, and DNC suppression", () => {
    const lead = makeLead({ status: "CONTACTED" });
    const enr = makeEnrollment();

    const outsideWindow = precheckStep({
        step: { action: CADENCE_ACTIONS.EMAIL, step_key: "email:missed_call" },
        enrollment: enr,
        lead,
        settings,
        now: MONDAY_22_IST,
        timezone: TZ,
    });
    assert.equal(outsideWindow.proceed, false);
    assert.equal(outsideWindow.verdict, "RESCHEDULE");
    assert.equal(zonedParts(outsideWindow.dueAt, TZ).hour, 9);

    const replied = precheckStep({
        step: { action: CADENCE_ACTIONS.EMAIL, step_key: "email:missed_call" },
        enrollment: enr,
        lead,
        settings,
        now: MONDAY_11_IST,
        timezone: TZ,
        replySinceStep: true,
    });
    assert.equal(replied.verdict, "REPLIED");

    const dnc = precheckStep({
        step: { action: CADENCE_ACTIONS.EMAIL, step_key: "email:missed_call" },
        enrollment: enr,
        lead: makeLead({ do_not_contact: 1 }),
        settings,
        now: MONDAY_11_IST,
        timezone: TZ,
    });
    assert.equal(dnc.verdict, "STOP");
});

test("fallback without company research stays generic and never invents facts", async () => {
    const draft = await draftCadenceEmail(
        makeLead({ email: "priya@gmail.com", company: "", metadata: {} }),
        { purpose: STEP_PURPOSE.FIRST_TOUCH_EMAIL }
    );
    assert.equal(draft.grounding, "conservative");
    assert.equal(draft.qualityChecks.eligibleToSend, true);
    assert.doesNotMatch(draft.text, /great speaking|as we discussed|per our call/i);
});
