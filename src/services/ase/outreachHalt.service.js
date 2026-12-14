import { AseExecution } from "../../models/ase-execution.model.js";
import { AseApproval } from "../../models/ase-approval.model.js";
import { Lead } from "../../models/lead.model.js";
import { LeadEvent } from "../../models/lead-event.model.js";
import { Callback } from "../../models/callback.model.js";
import { EmailReplyDraft } from "../../models/email-reply-draft.model.js";
import { followUpEngine } from "../followup/followUpEngine.service.js";
import { stopCadenceForLead } from "./cadence/cadenceHalt.js";
import { query } from "../../config/db.js";

const FREE_MAIL_DOMAINS = new Set([
    "gmail.com", "yahoo.com", "outlook.com", "hotmail.com",
    "icloud.com", "proton.me", "protonmail.com", "aol.com", "live.com",
]);

export async function haltOutreachForLead(orgId, leadId, reason = "Do not contact") {
    const id = Number(leadId);
    const org = Number(orgId || 1);
    if (!id) return { cancelledExecutions: 0, cancelledApprovals: 0, cancelledCallbacks: 0 };

    const [cancelledExecutions, cancelledApprovals, cancelledCallbacks, cancelledReplyDrafts] = await Promise.all([
        AseExecution.cancelOpenForLead(org, id, reason).catch(() => 0),
        AseApproval.cancelPendingForLead(org, id, reason).catch(() => 0),
        Callback.cancelOpenForLead(org, id, reason).catch(() => 0),
        EmailReplyDraft.cancelOpenForLead(org, id, reason).catch(() => 0),
        followUpEngine.handleSuppression(id, org, reason).catch(() => null),
        stopCadenceForLead(org, id, reason).catch(() => null),
        Lead.updateById(id, { next_action: null, next_action_time: null }, org).catch(() => null),
    ]);

    await LeadEvent.create({
        organization_id: org,
        lead_id: id,
        channel: "SYSTEM",
        event_type: "OUTREACH_HALTED",
        status: "CANCELLED",
        payload: { reason, cancelledExecutions, cancelledApprovals, cancelledCallbacks, cancelledReplyDrafts },
        idempotency_key: `outreach_halted_${org}_${id}_${String(reason).slice(0, 40)}`,
    }).catch(() => {});

    return { cancelledExecutions, cancelledApprovals, cancelledCallbacks };
}

export async function haltOutreachForCompanyDomain(orgId, emailOrDomain, { excludeLeadId = null, reason = "Colleague at company replied" } = {}) {
    const org = Number(orgId || 1);
    const raw = String(emailOrDomain || "").trim().toLowerCase();
    const domain = raw.includes("@") ? raw.split("@")[1] : raw;
    if (!domain || FREE_MAIL_DOMAINS.has(domain)) {
        return { haltedLeads: 0, domain: domain || null };
    }

    let colleagues = [];
    try {
        colleagues = await query(
            `SELECT id FROM leads
             WHERE organization_id = ?
               AND LOWER(email) LIKE ?
               AND status NOT IN ('CLOSED_WON', 'CLOSED_LOST', 'CLOSED_UNQUALIFIED', 'SUPPRESSED_DNC')`,
            [org, `%@${domain}`]
        );
    } catch {
        return { haltedLeads: 0, domain };
    }

    let haltedLeads = 0;
    for (const row of colleagues) {
        if (excludeLeadId && Number(row.id) === Number(excludeLeadId)) continue;
        await haltOutreachForLead(org, row.id, reason).catch(() => null);
        haltedLeads += 1;
    }
    return { haltedLeads, domain };
}
