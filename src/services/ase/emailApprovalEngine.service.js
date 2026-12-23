import { OPERATING_MODES, normalizeOperatingMode } from "./operatingMode.constants.js";
import { runEmailComplianceGate } from "./emailComplianceGate.service.js";
import { evaluateSellbirdGateLocal, isSellbirdGateEnabled } from "../sellbird/sellbirdBridge.service.js";
import {
    CONTENT_RISK_PATTERNS,
    EMAIL_APPROVAL_DECISIONS,
    EMAIL_APPROVAL_SOURCES,
    EMAIL_RISK_DECISIONS,
    EMAIL_RISK_TIERS,
    QUALITY_WARNING_WEIGHTS,
    getEmailApprovalThresholds,
} from "./emailApproval.constants.js";

function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}

function asList(value) {
    if (Array.isArray(value)) return value.map(String);
    return [];
}

function draftBody(draft = {}) {
    return `${draft.subject || ""}\n${draft.text || draft.body || ""}`;
}

function researchConfidenceFromDraft(draft = {}) {
    if (typeof draft.research_confidence === "number") return clamp(draft.research_confidence, 0, 100);
    if (typeof draft.grounding?.confidence === "number") return clamp(draft.grounding.confidence * 100, 0, 100);
    const band = String(draft.quality_band || "").toUpperCase();
    const score = Number(draft.quality_score);
    if (Number.isFinite(score)) {
        if (band === "HIGH" || band === "EXCELLENT") return Math.max(score, 85);
        if (asList(draft.validation_warnings).includes("INSUFFICIENT_RESEARCH")) return Math.min(score, 45);
        return score;
    }
    if (draft.needsReview) return 40;
    if (draft.grounding?.grounded) return 75;
    return 55;
}

function qualityScoreFromDraft(draft = {}) {
    const score = Number(draft.quality_score);
    if (Number.isFinite(score)) return clamp(score, 0, 100);
    if (draft.needsReview) return 60;
    if (draft.blocked) return 20;
    return 70;
}

function scoreContentRisk(draft = {}) {
    const text = draftBody(draft);
    let score = 0;
    const reasons = [];
    for (const rule of CONTENT_RISK_PATTERNS) {
        if (rule.pattern.test(text)) {
            score += rule.weight;
            reasons.push(rule.code);
        }
    }
    return { score, reasons };
}

function scoreQualityWarnings(draft = {}) {
    let score = 0;
    const reasons = [];
    for (const warning of asList(draft.validation_warnings)) {
        const weight = QUALITY_WARNING_WEIGHTS[warning] || 6;
        score += weight;
        reasons.push(warning);
    }
    if (draft.needsReview) {
        score += 12;
        reasons.push("DRAFT_NEEDS_REVIEW");
    }
    return { score, reasons };
}

function scoreConversationContext(draft = {}, context = {}) {
    let score = 0;
    const reasons = [];
    if (context.duplicateDetected || asList(draft.validation_warnings).includes("DUPLICATE_EMAIL")) {
        score += 30;
        reasons.push("DUPLICATE_EMAIL");
    }
    if (context.hasOpenReply) {
        score += 15;
        reasons.push("OPEN_REPLY_PENDING");
    }
    if (context.replyRequestedMeeting) {
        score += 8;
        reasons.push("MEETING_CONTEXT");
    }
    const stage = String(draft.personalization_context?.stage || context.stage || "").toUpperCase();
    if (stage.includes("REPLY") && !context.hasOpenReply) {
        score += 10;
        reasons.push("REPLY_STAGE_WITHOUT_INBOUND");
    }
    return { score, reasons };
}

export function computeEmailRiskScore(draft = {}, context = {}) {
    const content = scoreContentRisk(draft);
    const quality = scoreQualityWarnings(draft);
    const conversation = scoreConversationContext(draft, context);
    const qualityScore = qualityScoreFromDraft(draft);
    const research = researchConfidenceFromDraft(draft);

    let score = content.score + quality.score + conversation.score;
    if (qualityScore < 70) score += 20;
    else if (qualityScore < 85) score += 8;
    if (research < 50) score += 18;
    else if (research < 70) score += 10;

    const hardFails = asList(draft.hard_gate?.failures);
    if (draft.hard_gate && draft.hard_gate.passed === false) {
        score += 40 + Math.min(30, hardFails.length * 5);
    }

    score = clamp(Math.round(score), 0, 100);
    const thresholds = getEmailApprovalThresholds();
    let tier = EMAIL_RISK_TIERS.LOW;
    if (score > thresholds.mediumRiskMax) tier = EMAIL_RISK_TIERS.HIGH;
    else if (score > thresholds.lowRiskMax) tier = EMAIL_RISK_TIERS.MEDIUM;

    return {
        riskScore: score,
        riskTier: tier,
        qualityScore,
        researchConfidence: Math.round(research),
        reasons: [...new Set([...content.reasons, ...quality.reasons, ...conversation.reasons, ...hardFails])],
        thresholds,
    };
}

function modePolicy(mode, emailApprovalMode, thresholds) {
    const current = normalizeOperatingMode(mode) || OPERATING_MODES.FULLY_AUTOMATED;
    const cadenceManual = String(emailApprovalMode || "").toUpperCase() === "MANUAL";

    if (current === OPERATING_MODES.HUMAN_ESCALATION || cadenceManual) {
        return {
            mode: current,
            label: cadenceManual ? "Manual Approval" : "Manual / Human Escalation",
            autoLow: false,
            autoMedium: false,
            queueMedium: true,
        };
    }
    if (current === OPERATING_MODES.AI_RECOMMENDED) {
        return {
            mode: current,
            label: "Semi-Autonomous",
            autoLow: true,
            autoMedium: false,
            queueMedium: true,
        };
    }
    return {
        mode: current,
        label: "Fully Autonomous",
        autoLow: true,
        autoMedium: !thresholds.fullyAutoQueueMedium,
        queueMedium: thresholds.fullyAutoQueueMedium,
    };
}

export async function evaluateOutboundEmailApproval({
    lead,
    draft,
    mode,
    emailApprovalMode = null,
    context = {},
    options = {},
} = {}) {
    const thresholds = getEmailApprovalThresholds();
    const risk = computeEmailRiskScore(draft || {}, context);
    const compliance = await runEmailComplianceGate(lead, draft || {}, {
        organizationId: lead?.organization_id,
        cadence: Boolean(options.cadence),
        duplicateDetected: Boolean(context.duplicateDetected),
        bypassCooldown: Boolean(options.bypassCooldown),
        enforceSendingHours: options.enforceSendingHours,
        skipDispatchEligibility: Boolean(options.skipDispatchEligibility),
    });

    const policy = modePolicy(mode, emailApprovalMode, thresholds);
    const base = {
        riskScore: risk.riskScore,
        riskTier: risk.riskTier,
        qualityScore: risk.qualityScore,
        researchConfidence: risk.researchConfidence,
        reasons: risk.reasons,
        thresholds,
        compliance,
        policy,
        evaluatedAt: new Date().toISOString(),
    };

    if (!compliance.passed) {
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.BLOCK,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.BLOCKED,
            source: EMAIL_APPROVAL_SOURCES.COMPLIANCE,
            label: "BLOCKED",
            reason: compliance.reason || "Compliance gate failed",
            canAutoSend: false,
            requiresHuman: false,
            blocked: true,
        };
    }

    if (isSellbirdGateEnabled()) {
        const leadEmail = String(lead?.email || "");
        const recipientDomain = leadEmail.includes("@") ? leadEmail.split("@")[1] : "";
        const sellbirdGate = evaluateSellbirdGateLocal({
            subject: draft?.subject || "",
            body: draft?.text || draft?.body || "",
            senderDomain: context?.senderDomain || "",
            companyDomain: context?.companyDomain || recipientDomain,
            recipientDomain,
            bookingUrl: context?.bookingUrl || "",
            allowedDomains: Array.isArray(context?.allowedDomains) ? context.allowedDomains : [],
            allowedPhones: Array.isArray(context?.allowedPhones) ? context.allowedPhones : [],
        });
        if (sellbirdGate.held) {
            return {
                ...base,
                decision: EMAIL_RISK_DECISIONS.HUMAN_REVIEW,
                approvalStatus: EMAIL_APPROVAL_DECISIONS.PENDING_REVIEW,
                source: EMAIL_APPROVAL_SOURCES.POLICY,
                label: "HELD",
                reason: `Sellbird hold: ${sellbirdGate.heldReasons.join(", ")}`,
                canAutoSend: false,
                requiresHuman: true,
                blocked: false,
            };
        }
    }

    const duplicate = asList(draft?.validation_warnings).includes("DUPLICATE_EMAIL");
    const hardGateOk = !draft?.hard_gate || draft.hard_gate.passed !== false;
    const qualityBand = String(draft?.quality_band || "").toUpperCase();
    const highQualityAuto =
        policy.autoLow
        && hardGateOk
        && !duplicate
        && risk.qualityScore >= thresholds.autoMinQuality
        && (qualityBand === "HIGH" || qualityBand === "EXCELLENT" || risk.qualityScore >= 90);

    const qualifiesLowAuto =
        risk.riskTier === EMAIL_RISK_TIERS.LOW
        && risk.riskScore <= thresholds.lowRiskMax
        && risk.qualityScore >= thresholds.autoMinQuality
        && risk.researchConfidence >= thresholds.autoMinResearchConfidence
        && !duplicate;

    if (risk.qualityScore < thresholds.blockBelowQuality) {
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.BLOCK,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.BLOCKED,
            source: EMAIL_APPROVAL_SOURCES.POLICY,
            label: "BLOCKED",
            reason: `Poor quality score ${risk.qualityScore}/100 (< ${thresholds.blockBelowQuality})`,
            canAutoSend: false,
            requiresHuman: true,
            blocked: true,
        };
    }

    if (risk.riskTier === EMAIL_RISK_TIERS.HIGH) {
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.BLOCK,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.BLOCKED,
            source: EMAIL_APPROVAL_SOURCES.POLICY,
            label: "BLOCKED",
            reason: `High risk (${risk.riskScore}): ${risk.reasons.slice(0, 4).join(", ") || "content risk"}`,
            canAutoSend: false,
            requiresHuman: risk.reasons.some((r) => !String(r).startsWith("SENSITIVE")),
            blocked: true,
        };
    }

    if (highQualityAuto) {
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.AUTO_APPROVE,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.AUTO_APPROVED,
            source: EMAIL_APPROVAL_SOURCES.POLICY,
            label: "AUTO-APPROVED",
            reason: `High quality score ${risk.qualityScore} under ${policy.label}`,
            canAutoSend: true,
            requiresHuman: false,
            blocked: false,
        };
    }

    if (risk.riskTier === EMAIL_RISK_TIERS.MEDIUM || !qualifiesLowAuto) {
        if (policy.autoMedium && !qualifiesLowAuto && risk.riskTier === EMAIL_RISK_TIERS.MEDIUM) {
            if (risk.qualityScore >= thresholds.autoMinQuality && risk.researchConfidence >= 60) {
                return {
                    ...base,
                    decision: EMAIL_RISK_DECISIONS.AUTO_APPROVE,
                    approvalStatus: EMAIL_APPROVAL_DECISIONS.AUTO_APPROVED,
                    source: EMAIL_APPROVAL_SOURCES.POLICY,
                    label: "AUTO-APPROVED",
                    reason: `Medium risk accepted under ${policy.label} (score ${risk.riskScore}, quality ${risk.qualityScore})`,
                    canAutoSend: true,
                    requiresHuman: false,
                    blocked: false,
                };
            }
        }
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.HUMAN_REVIEW,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.PENDING_REVIEW,
            source: EMAIL_APPROVAL_SOURCES.POLICY,
            label: "NEEDS HUMAN APPROVAL",
            reason: !qualifiesLowAuto && risk.riskTier === EMAIL_RISK_TIERS.LOW
                ? `Quality/research below auto thresholds (quality ${risk.qualityScore}, research ${risk.researchConfidence})`
                : `Medium risk (${risk.riskScore}): ${risk.reasons.slice(0, 4).join(", ") || "needs review"}`,
            canAutoSend: false,
            requiresHuman: true,
            blocked: false,
        };
    }

    if (!policy.autoLow) {
        return {
            ...base,
            decision: EMAIL_RISK_DECISIONS.HUMAN_REVIEW,
            approvalStatus: EMAIL_APPROVAL_DECISIONS.PENDING_REVIEW,
            source: EMAIL_APPROVAL_SOURCES.POLICY,
            label: "NEEDS HUMAN APPROVAL",
            reason: `${policy.label}: all emails require human approval`,
            canAutoSend: false,
            requiresHuman: true,
            blocked: false,
        };
    }

    return {
        ...base,
        decision: EMAIL_RISK_DECISIONS.AUTO_APPROVE,
        approvalStatus: EMAIL_APPROVAL_DECISIONS.AUTO_APPROVED,
        source: EMAIL_APPROVAL_SOURCES.POLICY,
        label: "AUTO-APPROVED",
        reason: `Low risk (${risk.riskScore}) and quality ${risk.qualityScore} under ${policy.label}`,
        canAutoSend: true,
        requiresHuman: false,
        blocked: false,
    };
}

export function approvalPayloadFromEvaluation(evaluation, extra = {}) {
    if (!evaluation) return extra;
    return {
        ...extra,
        risk_score: evaluation.riskScore,
        risk_tier: evaluation.riskTier,
        quality_score: evaluation.qualityScore,
        research_confidence: evaluation.researchConfidence,
        approval_decision: evaluation.approvalStatus,
        approval_label: evaluation.label,
        approval_reason: evaluation.reason,
        approval_source: evaluation.source,
        decision: evaluation.decision,
        reasons: evaluation.reasons,
        compliance_passed: evaluation.compliance?.passed !== false,
        compliance_failures: evaluation.compliance?.failures || [],
        policy_mode: evaluation.policy?.mode || null,
        policy_label: evaluation.policy?.label || null,
        evaluated_at: evaluation.evaluatedAt,
    };
}
