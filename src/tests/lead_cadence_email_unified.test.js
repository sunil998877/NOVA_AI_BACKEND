process.env.OPENAI_API_KEY = "";
process.env.ASE_OPENAI_API_KEY = "";

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LEAD_DETAIL_TAB_IDS,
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
