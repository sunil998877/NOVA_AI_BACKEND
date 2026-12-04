import { test } from "node:test";
import assert from "node:assert/strict";
import {
    computeEmailRiskScore,
    evaluateOutboundEmailApproval,
} from "../services/ase/emailApprovalEngine.service.js";
import { runEmailComplianceGate } from "../services/ase/emailComplianceGate.service.js";
import { EMAIL_RISK_DECISIONS, EMAIL_RISK_TIERS } from "../services/ase/emailApproval.constants.js";
import { OPERATING_MODES } from "../services/ase/operatingMode.constants.js";

const lead = {
    id: 42,
    organization_id: 1,
    email: "alex@acme.io",
    company: "Acme",
    status: "QUEUED",
    do_not_contact: 0,
    metadata: {},
    email_consent: { status: "GRANTED" },
    attempt_counters: { email: 0, voice: 0 },
};

function highQualityDraft(extra = {}) {
    return {
        subject: "Quick idea for Acme's outreach workflow",
        text: "Hi Alex,\n\nNoticed Acme helps mid-market teams run outreach. NOVA can research prospects and keep follow-ups consistent.\n\nWould a brief conversation help?\n\nBest,\nPriya",
        quality_score: 90,
        quality_band: "HIGH",
        research_confidence: 88,
        hard_gate: { passed: true, failures: [] },
        validation_warnings: [],
        grounding: { grounded: true, confidence: 0.9 },
        ...extra,
    };
}

test("low-risk high-quality draft scores LOW_RISK", () => {
    const risk = computeEmailRiskScore(highQualityDraft());
    assert.equal(risk.riskTier, EMAIL_RISK_TIERS.LOW);
    assert.ok(risk.riskScore <= 20);
    assert.ok(risk.qualityScore >= 85);
});

test("insufficient research raises risk above low tier", () => {
    const risk = computeEmailRiskScore(highQualityDraft({
        quality_score: 72,
        quality_band: "ACCEPTABLE",
        research_confidence: 40,
        validation_warnings: ["INSUFFICIENT_RESEARCH", "WEAK_COMPANY_PERSONALIZATION"],
        needsReview: true,
    }));
    assert.ok(risk.riskScore > 20);
    assert.ok([EMAIL_RISK_TIERS.MEDIUM, EMAIL_RISK_TIERS.HIGH].includes(risk.riskTier));
});

test("guarantee language adds content risk", () => {
    const risk = computeEmailRiskScore(highQualityDraft({
        text: "We guarantee 100% ROI if you switch this week.",
        quality_score: 88,
    }));
    assert.ok(risk.reasons.includes("GUARANTEE_OR_PROMISE"));
    assert.ok(risk.riskScore > 20);
});

test("Fully Autonomous auto-approves low-risk email when compliance passes", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft(),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.AUTO_APPROVE);
    assert.equal(evaluation.canAutoSend, true);
    assert.equal(evaluation.blocked, false);
    assert.match(evaluation.label, /AUTO-APPROVED/i);
});

test("Semi-Autonomous auto-approves low-risk email", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft(),
        mode: OPERATING_MODES.AI_RECOMMENDED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.AUTO_APPROVE);
    assert.equal(evaluation.canAutoSend, true);
});

test("Manual cadence mode forces human review even for low risk", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft(),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "MANUAL",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.HUMAN_REVIEW);
    assert.equal(evaluation.requiresHuman, true);
    assert.equal(evaluation.canAutoSend, false);
});

test("Human Escalation never auto-sends", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft(),
        mode: OPERATING_MODES.HUMAN_ESCALATION,
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.HUMAN_REVIEW);
    assert.equal(evaluation.canAutoSend, false);
});

test("medium risk with Good score (65-89) auto-approves under Fully Autonomous", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft({
            quality_score: 68,
            quality_band: "GOOD",
            research_confidence: 72,
            validation_warnings: ["WEAK_COMPANY_PERSONALIZATION", "WEAK_ROLE_RELEVANCE"],
        }),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.AUTO_APPROVE);
    assert.equal(evaluation.canAutoSend, true);
});

test("Needs Improvement score (60-64) routes to human review under Fully Autonomous", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft({
            quality_score: 62,
            quality_band: "NEEDS_IMPROVEMENT",
            research_confidence: 72,
            validation_warnings: [],
        }),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.HUMAN_REVIEW);
    assert.equal(evaluation.requiresHuman, true);
    assert.equal(evaluation.canAutoSend, false);
});

test("Poor score (0-59) blocks sending under Fully Autonomous", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft({
            quality_score: 55,
            quality_band: "POOR",
            research_confidence: 72,
            validation_warnings: [],
        }),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.BLOCK);
    assert.equal(evaluation.blocked, true);
    assert.equal(evaluation.canAutoSend, false);
});

test("high quality band auto-approves under Fully Autonomous even with soft medium risk", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft({
            quality_score: 94,
            quality_band: "HIGH",
            research_confidence: 88,
            validation_warnings: ["REPEATED_OPENING_ACROSS_LEADS", "WEAK_ROLE_RELEVANCE"],
        }),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.AUTO_APPROVE);
    assert.equal(evaluation.canAutoSend, true);
    assert.equal(evaluation.blocked, false);
});

test("hard gate failure blocks regardless of quality score", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft({
            quality_score: 95,
            hard_gate: { passed: false, failures: ["UNSUPPORTED_PROMISE"] },
        }),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.BLOCK);
    assert.equal(evaluation.blocked, true);
    assert.equal(evaluation.canAutoSend, false);
});

test("compliance gate blocks DNC lead", async () => {
    const result = await runEmailComplianceGate(
        { ...lead, do_not_contact: 1, status: "SUPPRESSED_DNC" },
        highQualityDraft(),
        { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true }
    );
    assert.equal(result.passed, false);
    assert.ok(result.failures.some((f) => f.code === "DNC_OR_SUPPRESSED"));
});

test("empty draft fails compliance", async () => {
    const result = await runEmailComplianceGate(lead, { subject: "", text: "" }, {
        bypassCooldown: true,
        enforceSendingHours: false,
        skipDispatchEligibility: true,
    });
    assert.equal(result.passed, false);
    assert.ok(result.failures.some((f) => f.code === "EMPTY_DRAFT"));
});

test("invalid recipient fails compliance", async () => {
    const result = await runEmailComplianceGate({ ...lead, email: "not-an-email" }, highQualityDraft(), {
        bypassCooldown: true,
        enforceSendingHours: false,
        skipDispatchEligibility: true,
    });
    assert.equal(result.passed, false);
    assert.ok(result.failures.some((f) => f.code === "INVALID_RECIPIENT"));
});

test("duplicateDetected blocks via compliance", async () => {
    const evaluation = await evaluateOutboundEmailApproval({
        lead,
        draft: highQualityDraft(),
        mode: OPERATING_MODES.FULLY_AUTOMATED,
        emailApprovalMode: "AUTO",
        context: { duplicateDetected: true },
        options: { bypassCooldown: true, enforceSendingHours: false, skipDispatchEligibility: true },
    });
    assert.equal(evaluation.blocked, true);
    assert.equal(evaluation.decision, EMAIL_RISK_DECISIONS.BLOCK);
});
