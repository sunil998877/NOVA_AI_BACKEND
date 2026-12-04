import { validateDispatchEligibility } from "./complianceGate.service.js";
import { isLeadOnHold } from "./approvalQueue.service.js";
import { isWithinCallingHours } from "./callingHours.service.js";
import { EMAIL_APPROVAL_DECISIONS, EMAIL_APPROVAL_SOURCES } from "./emailApproval.constants.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function draftLooksSendable(draft = {}) {
    const subject = String(draft.subject || "").trim();
    const text = String(draft.text || draft.body || "").trim();
    return Boolean(subject && text);
}

export async function runEmailComplianceGate(lead, draft = {}, options = {}) {
    const failures = [];
    const warnings = [];
    const orgId = Number(lead?.organization_id || options.organizationId || 1);

    if (!lead) {
        failures.push({ code: "LEAD_MISSING", message: "Lead record not found" });
        return blocked(failures, warnings);
    }

    if (isLeadOnHold(lead)) {
        failures.push({ code: "OUTREACH_HOLD", message: "Lead outreach is on hold" });
    }

    if (lead.do_not_contact || String(lead.status || "").toUpperCase() === "SUPPRESSED_DNC") {
        failures.push({ code: "DNC_OR_SUPPRESSED", message: "Lead is on DNC or suppression list" });
    }

    if (String(lead.status || "").toUpperCase() === "PAUSED" || lead.metadata?.campaign_paused) {
        failures.push({ code: "CAMPAIGN_PAUSED", message: "Campaign or outreach is paused" });
    }

    const email = String(lead.email || "").trim();
    if (!email || !EMAIL_RE.test(email)) {
        failures.push({ code: "INVALID_RECIPIENT", message: "Recipient email is missing or invalid" });
    }

    if (!draftLooksSendable(draft) && !options.skipDraftCheck) {
        failures.push({ code: "EMPTY_DRAFT", message: "Email subject or body is empty" });
    }

    if (draft.hard_gate && draft.hard_gate.passed === false) {
        const hardFails = Array.isArray(draft.hard_gate.failures) ? draft.hard_gate.failures : ["HARD_GATE_FAILED"];
        for (const code of hardFails) {
            failures.push({ code: String(code), message: `Hard quality gate failed: ${code}` });
        }
    }

    if (draft.blocked || draft.generation_status === "BLOCKED_COMPLIANCE") {
        failures.push({ code: "DRAFT_BLOCKED", message: "Draft is marked blocked for compliance" });
    }

    if (options.duplicateDetected) {
        failures.push({ code: "DUPLICATE_EMAIL", message: "Duplicate of a recently sent email" });
    }

    if (failures.length) {
        return blocked(failures, warnings);
    }

    if (!options.skipDispatchEligibility) {
        const eligibility = await validateDispatchEligibility(lead, "EMAIL", {
            organizationId: orgId,
            cadence: Boolean(options.cadence),
            bypassCooldown: Boolean(options.bypassCooldown),
            isEngagementTrigger: Boolean(options.isEngagementTrigger),
        });
        if (!eligibility.eligible) {
            failures.push({
                code: "DISPATCH_INELIGIBLE",
                message: eligibility.reason || "Dispatch eligibility failed",
            });
        }
    }

    if (options.enforceSendingHours !== false && !options.cadence) {
        try {
            const inside = isWithinCallingHours(lead, {});
            if (inside === false) {
                failures.push({ code: "OUTSIDE_SENDING_HOURS", message: "Outside allowed sending hours" });
            }
        } catch {
            warnings.push({ code: "HOURS_CHECK_SKIPPED", message: "Sending-hours check unavailable" });
        }
    }

    if (failures.length) {
        return blocked(failures, warnings);
    }

    return {
        passed: true,
        decision: EMAIL_APPROVAL_DECISIONS.APPROVED,
        source: EMAIL_APPROVAL_SOURCES.COMPLIANCE,
        failures: [],
        warnings,
        checkedAt: new Date().toISOString(),
    };
}

function blocked(failures, warnings) {
    return {
        passed: false,
        decision: EMAIL_APPROVAL_DECISIONS.BLOCKED,
        source: EMAIL_APPROVAL_SOURCES.COMPLIANCE,
        failures,
        warnings,
        reason: failures.map((f) => f.message).join("; "),
        checkedAt: new Date().toISOString(),
    };
}

export async function revalidateBeforeSend(lead, draft, options = {}) {
    return runEmailComplianceGate(lead, draft, { ...options, skipDraftCheck: false });
}
