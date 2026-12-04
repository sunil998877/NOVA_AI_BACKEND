import { LeadEvent } from "../../models/lead-event.model.js";
import { AseApproval } from "../../models/ase-approval.model.js";
import { APPROVAL_STATUSES } from "../../schema/ase-approval.schema.js";
import { EMAIL_APPROVAL_DECISIONS, EMAIL_APPROVAL_SOURCES } from "./emailApproval.constants.js";
import { approvalPayloadFromEvaluation } from "./emailApprovalEngine.service.js";

export async function recordEmailApprovalDecision({
    organizationId,
    leadId,
    evaluation,
    previousStatus = null,
    actionType = "EMAIL",
    extra = {},
    createApprovalRow = false,
    reviewedBy = null,
} = {}) {
    const orgId = Number(organizationId || 1);
    const lead = Number(leadId);
    if (!lead || !evaluation) return { event: null, approval: null };

    const payload = approvalPayloadFromEvaluation(evaluation, {
        previous_status: previousStatus,
        new_status: evaluation.approvalStatus,
        action_type: actionType,
        ...extra,
    });

    const idempotency = [
        "email_risk_decision",
        orgId,
        lead,
        evaluation.decision,
        evaluation.riskScore,
        String(evaluation.evaluatedAt || "").slice(0, 19),
        extra.cadenceStepId || extra.jobId || "na",
    ].join("_");

    const event = await LeadEvent.create({
        organization_id: orgId,
        lead_id: lead,
        channel: "EMAIL",
        event_type: "EMAIL_RISK_DECISION",
        status: evaluation.approvalStatus || evaluation.decision,
        payload,
        idempotency_key: idempotency.slice(0, 190),
    }).catch(() => null);

    let approval = null;
    if (createApprovalRow && evaluation.decision === "AUTO_APPROVE") {
        approval = await AseApproval.recordTerminalDecision({
            organization_id: orgId,
            lead_id: lead,
            action_type: actionType,
            status: APPROVAL_STATUSES.AUTO_APPROVED,
            payload,
            reviewedBy,
        }).catch(() => null);
    }
    if (createApprovalRow && evaluation.decision === "BLOCK" && evaluation.blocked) {
        approval = await AseApproval.recordTerminalDecision({
            organization_id: orgId,
            lead_id: lead,
            action_type: actionType,
            status: APPROVAL_STATUSES.BLOCKED,
            payload,
            reviewedBy,
        }).catch(() => null);
    }

    return { event, approval, payload };
}

export function mapEvaluationToHumanQueueStatus(evaluation) {
    if (!evaluation) return APPROVAL_STATUSES.PENDING;
    if (evaluation.blocked || evaluation.decision === "BLOCK") return APPROVAL_STATUSES.BLOCKED;
    if (evaluation.decision === "AUTO_APPROVE") return APPROVAL_STATUSES.AUTO_APPROVED;
    return APPROVAL_STATUSES.PENDING;
}

export { EMAIL_APPROVAL_DECISIONS, EMAIL_APPROVAL_SOURCES };
