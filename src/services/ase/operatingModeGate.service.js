import { canAutoDispatch, getOperatingMode } from "./operatingMode.service.js";
import { enqueuePendingApproval } from "./approvalQueue.service.js";
import { applyHotLeadAssignment } from "./routingAssign.service.js";
import { evaluateOutboundEmailApproval, approvalPayloadFromEvaluation } from "./emailApprovalEngine.service.js";
import { recordEmailApprovalDecision } from "./emailApprovalAudit.service.js";
import { revalidateBeforeSend } from "./emailComplianceGate.service.js";

async function assignRepIfMissing(lead) {
    if (lead.assigned_rep_id) return lead;
    try {
        const routed = await applyHotLeadAssignment(lead, { reason: "human_escalation" });
        return routed.lead || lead;
    } catch (err) {
        console.warn("[ASE] Could not auto-assign rep for Human Escalation:", err.message);
        return lead;
    }
}

function outreachDraftFromLead(lead) {
    const meta = lead?.metadata && typeof lead.metadata === "object" ? lead.metadata : {};
    return meta.outreach_email || null;
}

export async function applyOperatingModeGate(lead, action, options = {}) {
    const orgId = Number(lead?.organization_id || options.organizationId || 1);
    const act = String(action || "").toUpperCase();
    const mode = options.mode || await getOperatingMode(orgId);

    if (act === "EMAIL" && !options.approved && !options.manual) {
        const draft = options.draft || outreachDraftFromLead(lead) || {};
        const enforceSendingHours = options.skipTiming ? false : options.enforceSendingHours !== false;
        const evaluation = await evaluateOutboundEmailApproval({
            lead,
            draft,
            mode,
            emailApprovalMode: options.emailApprovalMode || null,
            context: options.riskContext || {},
            options: {
                cadence: false,
                bypassCooldown: Boolean(options.bypassCooldown || options.skipTiming),
                enforceSendingHours,
            },
        });

        const failures = evaluation?.compliance?.failures || [];
        const onlyOutsideHours = evaluation.blocked
            && failures.length > 0
            && failures.every((f) => f?.code === "OUTSIDE_SENDING_HOURS");

        await recordEmailApprovalDecision({
            organizationId: orgId,
            leadId: lead.id,
            evaluation,
            previousStatus: null,
            extra: { source: options.source || "scheduler" },
            createApprovalRow: (evaluation.canAutoSend || evaluation.blocked) && !onlyOutsideHours,
        }).catch(() => {});

        if (evaluation.blocked) {
            return {
                allowed: false,
                reason: evaluation.reason,
                enqueue: false,
                assignRep: false,
                mode,
                queued: false,
                approval: null,
                risk: evaluation,
                blocked: true,
            };
        }

        if (evaluation.canAutoSend) {
            const preSend = await revalidateBeforeSend(lead, draft, {
                organizationId: orgId,
                enforceSendingHours,
                bypassCooldown: Boolean(options.bypassCooldown || options.skipTiming),
            });
            if (!preSend.passed) {
                return {
                    allowed: false,
                    reason: preSend.reason,
                    enqueue: false,
                    assignRep: false,
                    mode,
                    queued: false,
                    approval: null,
                    risk: evaluation,
                    blocked: true,
                };
            }
            return {
                allowed: true,
                reason: evaluation.reason,
                enqueue: false,
                assignRep: false,
                mode,
                queued: false,
                approval: null,
                risk: evaluation,
                autoApproved: true,
            };
        }

        const queued = await enqueuePendingApproval({
            organizationId: orgId,
            leadId: lead.id,
            action: "EMAIL",
            payload: approvalPayloadFromEvaluation(evaluation, {
                source: options.source || "risk_engine",
                next_action_time: lead.next_action_time || null,
                subject: draft.subject || null,
                preview: String(draft.text || "").slice(0, 280),
            }),
        });
        return {
            allowed: false,
            reason: evaluation.reason,
            enqueue: true,
            assignRep: false,
            mode,
            queued: Boolean(queued.approval),
            approval: queued.approval,
            risk: evaluation,
        };
    }

    const verdict = await canAutoDispatch(action, {
        organizationId: orgId,
        mode,
        approved: Boolean(options.approved),
        manual: Boolean(options.manual),
    });

    if (verdict.allowed) {
        return { ...verdict, queued: false };
    }

    let approval = null;
    if (verdict.enqueue) {
        const queued = await enqueuePendingApproval({
            organizationId: orgId,
            leadId: lead.id,
            action,
            payload: {
                source: options.source || "scheduler",
                next_action_time: lead.next_action_time || null,
            },
        });
        approval = queued.approval;
    }

    if (verdict.assignRep) {
        await assignRepIfMissing(lead);
    }

    return { ...verdict, queued: Boolean(approval), approval };
}

export async function getOrgOperatingMode(orgId) {
    return getOperatingMode(orgId);
}
