process.env.OPENAI_API_KEY = "";
process.env.ASE_OPENAI_API_KEY = "";

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LEAD_DETAIL_TAB_IDS,
  buildFollowUpDisplayState,
  normalizeLeadDetailTab,
  shouldRefreshFollowUpPause,
  shouldRefreshLeadOutreach,
} from "../../../frontend/src/lib/leadOutreachSync.mjs";
import { STEP_PURPOSE, CALL_RESULT } from "../services/ase/cadence/cadence.constants.js";
import { evaluateOutboundEmailApproval } from "../services/ase/emailApprovalEngine.service.js";
import { EMAIL_RISK_DECISIONS } from "../services/ase/emailApproval.constants.js";
import { OPERATING_MODES } from "../services/ase/operatingMode.constants.js";

function stripUrls(source) {
  return source.replace(/https?:\/\/[^\s"'`]+/g, "");
}

function hasComments(source) {
  const cleaned = stripUrls(source);
  return /\/\*|\{\/\*|(?:^|\s)\/\//m.test(cleaned);
}

test("separate lead detail tabs route cadence, sequence, and email cleanly", () => {
  assert.deepEqual(LEAD_DETAIL_TAB_IDS, [
    "overview",
    "timeline",
    "sequence",
    "cadence",
    "email",
    "meeting",
    "insights",
  ]);
  assert.equal(normalizeLeadDetailTab("cadence"), "cadence");
  assert.equal(normalizeLeadDetailTab("sequence"), "sequence");
  assert.equal(normalizeLeadDetailTab("followup"), "sequence");
  assert.equal(normalizeLeadDetailTab("follow-up"), "sequence");
  assert.equal(normalizeLeadDetailTab("email"), "email");
  assert.equal(normalizeLeadDetailTab("outreach"), "email");
  assert.equal(normalizeLeadDetailTab("overview"), "overview");
  assert.equal(normalizeLeadDetailTab(""), "overview");
  assert.equal(normalizeLeadDetailTab(null), "overview");
});

test("shouldRefreshLeadOutreach and shouldRefreshFollowUpPause filter events by lead id", () => {
  for (const eventType of ["CADENCE_STEP_COMPLETED", "FOLLOWUP_ENROLLED", "EMAIL_SENT", "ActionCompleted", "LeadStateChanged"]) {
    assert.equal(shouldRefreshLeadOutreach({ event_type: eventType, lead_id: 42 }, 42), true);
    assert.equal(shouldRefreshLeadOutreach({ event_type: eventType, payload: { lead_id: "42" } }, 42), true);
    assert.equal(shouldRefreshLeadOutreach({ event_type: eventType, lead_id: 99 }, 42), false);
  }
  assert.equal(shouldRefreshLeadOutreach({ event_type: "FOLLOWUP_PAUSED", lead_id: null }, 42), true);
  assert.equal(shouldRefreshLeadOutreach({ event_type: "UNRELATED", channel: "SYSTEM", lead_id: null }, 42), false);
  assert.equal(shouldRefreshFollowUpPause({ leadId: 42 }, 42), true);
  assert.equal(shouldRefreshFollowUpPause({ leadId: null }, 42), true);
  assert.equal(shouldRefreshFollowUpPause({ leadId: 77 }, 42), false);
});

test("cadence drafts produce the exact same email for Email tab outreach_email and auto-approve when grounded", async () => {
  const prevKey = process.env.OPENAI_API_KEY;
  const prevAseKey = process.env.ASE_OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "";
  process.env.ASE_OPENAI_API_KEY = "";

  try {
    const {
      draftCadenceEmail,
      enrichCadenceDraftScores,
      toOutreachEmailFromCadenceDraft,
    } = await import("../services/ase/cadence/cadenceEmailDrafter.js");
    const lead = {
      id: 701,
      organization_id: 1,
      name: "Subflower",
      first_name: "Subflower",
      email: "subflower@zaggle.in",
      company: "Zaggle Prepaid",
      status: "QUEUED",
      do_not_contact: 0,
      email_consent: { status: "GRANTED" },
      voice_consent: { status: "GRANTED" },
      metadata: {
        company_research: {
          company: "Zaggle Prepaid",
          industry: "Financial Technology",
          summary: "Zaggle Prepaid provides spend management software, corporate cards, and employee expense workflows for businesses.",
          coreServices: "Corporate cards, employee expense management, and B2B rewards software",
          qualityStatus: "ACCEPTABLE",
          sources: [{ url: "https://www.zaggle.in", title: "Zaggle Prepaid" }],
          researchedAt: new Date().toISOString(),
        },
      },
    };

    const missedDraft = await draftCadenceEmail(lead, {
      purpose: STEP_PURPOSE.MISSED_CALL_EMAIL,
      callOutcome: CALL_RESULT.NO_ANSWER,
    });
    assert.ok(missedDraft.subject);
    assert.ok(missedDraft.text);
    assert.equal(typeof missedDraft.quality_score, "number");
    assert.ok(missedDraft.quality_band);
    assert.ok(missedDraft.quality_breakdown);
    assert.ok(missedDraft.industry_context);
    assert.ok(missedDraft.contact_role_context);
    assert.equal(missedDraft.hard_gate?.passed, true);

    const step = {
      id: 88,
      enrollment_id: 19,
      step_key: "email:missed_call",
      purpose: STEP_PURPOSE.MISSED_CALL_EMAIL,
    };
    const unsentOutreach = toOutreachEmailFromCadenceDraft(missedDraft, step);
    assert.equal(unsentOutreach.subject, missedDraft.subject);
    assert.equal(unsentOutreach.text, missedDraft.text);
    assert.equal(unsentOutreach.cadence_step_id, 88);
    assert.equal(unsentOutreach.cadence_step_key, "email:missed_call");
    assert.equal(unsentOutreach.sent_at, undefined);

    const sentAt = "2026-12-11T06:30:00.000Z";
    const sentOutreach = toOutreachEmailFromCadenceDraft(missedDraft, step, {
      sentAt,
      approvedBy: 1,
      approvedAt: sentAt,
      approvalStatus: "approved",
    });
    assert.equal(sentOutreach.subject, missedDraft.subject);
    assert.equal(sentOutreach.text, missedDraft.text);
    assert.equal(sentOutreach.sent_at, sentAt);
    assert.equal(sentOutreach.approvalStatus, "approved");

    const evaluation = await evaluateOutboundEmailApproval({
      lead,
      draft: missedDraft,
      mode: OPERATING_MODES.FULLY_AUTOMATED,
      emailApprovalMode: "AUTO",
      context: { stage: STEP_PURPOSE.MISSED_CALL_EMAIL },
      options: { cadence: true, bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.AUTO_APPROVE);
    assert.equal(evaluation.canAutoSend, true);

    const legacyUnscored = {
      purpose: STEP_PURPOSE.VALUE_EMAIL,
      subject: "Streamlining outreach at Zaggle Prepaid",
      text: missedDraft.text,
      grounding: "grounded",
      quality_score: null,
    };
    const enriched = await enrichCadenceDraftScores(lead, legacyUnscored);
    assert.equal(typeof enriched.quality_score, "number");
    assert.ok(enriched.industry_context);
  } finally {
    if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevKey;
    if (prevAseKey === undefined) delete process.env.ASE_OPENAI_API_KEY;
    else process.env.ASE_OPENAI_API_KEY = prevAseKey;
  }
});

test("LeadCadenceCard removes inline email editor and AseLeadDetail keeps separate tabs with live sync", () => {
  const detailSource = readFileSync(new URL("../../../frontend/src/pages/ase/AseLeadDetail.jsx", import.meta.url), "utf8");
  const cadenceSource = readFileSync(new URL("../../../frontend/src/components/ase/LeadCadenceCard.jsx", import.meta.url), "utf8");
  const followUpSource = readFileSync(new URL("../../../frontend/src/components/ase/LeadFollowUpSequenceCard.jsx", import.meta.url), "utf8");
  const manageSource = readFileSync(new URL("../controllers/Lead/manage.controller.js", import.meta.url), "utf8");

  assert.equal(/function\s+EmailApproval\b/.test(cadenceSource), false);
  assert.equal(/aria-label="Email subject"/.test(cadenceSource), false);
  assert.equal(/aria-label="Email body"/.test(cadenceSource), false);
  assert.equal(/Approve & send/.test(cadenceSource), false);
  assert.match(cadenceSource, /Emails sent/);
  assert.match(cadenceSource, /CadenceStepCards/);

  assert.match(detailSource, /id:\s*["']sequence["']/);
  assert.match(detailSource, /id:\s*["']cadence["']/);
  assert.match(detailSource, /id:\s*["']email["']/);
  assert.match(detailSource, /activeTab\s*===\s*["']cadence["'][\s\S]*?<LeadCadenceCard\b/);
  assert.match(detailSource, /activeTab\s*===\s*["']email["'][\s\S]*?<AiGeneratedEmailCard\b/);
  assert.match(detailSource, /activeTab\s*===\s*["']sequence["'][\s\S]*?<LeadFollowUpSequenceCard\b/);

  for (const [name, src] of [
    ["LeadCadenceCard.jsx", cadenceSource],
    ["LeadFollowUpSequenceCard.jsx", followUpSource],
  ]) {
    assert.match(src, /useSocket/, `${name} must use useSocket`);
    assert.match(src, /shouldRefreshLeadOutreach/, `${name} must use shouldRefreshLeadOutreach`);
    assert.match(src, /refreshKey\s*=\s*0/, `${name} must accept refreshKey prop`);
    assert.match(src, /visibilitychange/, `${name} must refresh on visibilitychange`);
  }

  assert.match(manageSource, /syncLeadOutreachWithCadence/);
  assert.match(manageSource, /regenerateOpenCadenceEmail/);
  assert.match(manageSource, /saveOpenCadenceEmailDraft/);
  assert.match(manageSource, /approveAndSendOpenCadenceEmail/);

  const followUpControllerSource = readFileSync(new URL("../controllers/FollowUp/followUp.controller.js", import.meta.url), "utf8");
  const schedulerSource = readFileSync(new URL("../services/ase/scheduler.service.js", import.meta.url), "utf8");
  assert.match(followUpControllerSource, /getLeadCadence/);
  assert.match(schedulerSource, /CadenceEnrollment\.findOpenByLead/);
  assert.match(followUpSource, /buildFollowUpDisplayState/);
  assert.match(followUpSource, /cadenceApi/);
  assert.match(followUpSource, /CadenceEnrollDialog/);
});

test("buildFollowUpDisplayState keeps standard 5-step follow-up when no phone and switches to cadence follow-up when cadence or phone exists", () => {
  const emailOnlyLead = { id: 10, email: "a@example.com", phone: null };
  const standardState = buildFollowUpDisplayState({
    lead: emailOnlyLead,
    journey: { enrollments: [{ id: 1, status: "active" }], tasks: [{ id: 5, step_number: 1, status: "SCHEDULED" }] },
    cadence: null,
  });
  assert.equal(standardState.mode, "standard");
  assert.equal(standardState.tasks.length, 1);

  const phoneLeadNoEnroll = { id: 11, email: "b@example.com", phone: "+919876543210" };
  const pendingCadenceState = buildFollowUpDisplayState({
    lead: phoneLeadNoEnroll,
    journey: { enrollments: [], tasks: [] },
    cadence: null,
  });
  assert.equal(pendingCadenceState.mode, "cadence");
  assert.equal(pendingCadenceState.enrollment, null);
  assert.equal(pendingCadenceState.items.length, 6);
  assert.equal(pendingCadenceState.items[0].stepKey, "email:missed_call");
  assert.equal(pendingCadenceState.items[0].status, "PLANNED");
  assert.equal(pendingCadenceState.items[1].day, 3);
  assert.equal(pendingCadenceState.items[1].status, "PLANNED");

  const retryPendingState = buildFollowUpDisplayState({
    lead: phoneLeadNoEnroll,
    journey: { enrollments: [], tasks: [] },
    cadence: {
      open: true,
      timezone: "Asia/Kolkata",
      policy: {
        name: "Default smart cadence",
        settings: {
          firstAction: "CALL",
          emailAfterRetryDelayMinutes: 0,
          followUpSteps: [
            { key: "day3_email", day: 3, action: "EMAIL", purpose: "VALUE" },
          ],
        },
      },
      enrollment: { id: 21, status: "ACTIVE", started_at: "2026-12-11T10:00:00.000Z" },
      steps: [
        { id: 1, step_key: "call:1", action: "CALL", purpose: "FIRST_CALL", status: "DONE", completed_at: "2026-12-11T10:00:00.000Z" },
        { id: 2, step_key: "call:2", action: "CALL", purpose: "RETRY_CALL", status: "SCHEDULED", due_at: "2026-12-11T12:00:00.000Z" },
      ],
    },
  });
  assert.equal(retryPendingState.items.length, 4);
  assert.equal(retryPendingState.items[2].stepKey, "email:missed_call");
  assert.equal(retryPendingState.items[2].status, "PLANNED");
  assert.equal(retryPendingState.items[2].dueAt, "2026-12-11T12:00:00.000Z");
  assert.equal(retryPendingState.items[3].stepKey, "day3_email");

  const activeCadenceState = buildFollowUpDisplayState({
    lead: phoneLeadNoEnroll,
    journey: { enrollments: [], tasks: [] },
    cadence: {
      open: true,
      timezone: "Asia/Kolkata",
      policy: {
        name: "Default smart cadence",
        settings: {
          followUpSteps: [
            { key: "day3_email", day: 3, action: "EMAIL", purpose: "VALUE" },
            { key: "day5_call", day: 5, action: "CALL", purpose: "FOLLOW_UP_CALL" },
          ],
        },
      },
      enrollment: { id: 22, status: "ACTIVE", started_at: "2026-12-10T06:00:00.000Z" },
      steps: [
        {
          id: 1,
          step_key: "call:1",
          action: "CALL",
          purpose: "FIRST_CALL",
          status: "DONE",
          completed_at: "2026-12-10T06:05:00.000Z",
        },
        {
          id: 2,
          step_key: "email:missed_call",
          action: "EMAIL",
          purpose: "MISSED_CALL",
          status: "PENDING_APPROVAL",
          due_at: "2026-12-11T06:30:00.000Z",
          draft: { subject: "Following up", text: "Hi there" },
        },
      ],
    },
  });
  assert.equal(activeCadenceState.mode, "cadence");
  assert.equal(activeCadenceState.totalCount, 4);
  assert.equal(activeCadenceState.doneCount, 1);
  assert.equal(activeCadenceState.remainingCount, 3);
  assert.equal(activeCadenceState.nextItem?.stepKey, "email:missed_call");
  assert.equal(activeCadenceState.lastDoneItem?.stepKey, "call:1");
  assert.equal(activeCadenceState.items[1].draft?.subject, "Following up");
  assert.equal(activeCadenceState.items[2].title, "Day 3: Value email");
  assert.equal(activeCadenceState.items[2].status, "PLANNED");
});

test("all created and modified files contain zero comments", () => {
  const files = [
    "../../../frontend/src/lib/leadOutreachSync.mjs",
    "../../../frontend/src/pages/ase/AseLeadDetail.jsx",
    "../../../frontend/src/components/ase/LeadCadenceCard.jsx",
    "../../../frontend/src/components/ase/LeadFollowUpSequenceCard.jsx",
    "../services/ase/cadence/cadenceEmailDrafter.js",
    "../services/ase/cadence/cadence.service.js",
    "../controllers/Lead/manage.controller.js",
    "../controllers/FollowUp/followUp.controller.js",
    "../services/ase/scheduler.service.js",
    "../services/ase/emailEngine/salesEmailEngine.service.js",
    "../services/ase/emailEngine/emailScoring.js",
    "../config/migrations.js",
    "./lead_cadence_email_unified.test.js",
  ];
  for (const rel of files) {
    const content = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.equal(hasComments(content), false, `Unexpected comment found in ${rel}`);
  }
});
