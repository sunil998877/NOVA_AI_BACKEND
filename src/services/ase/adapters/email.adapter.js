import crypto from "crypto";
import { BaseChannelAdapter } from "./base.adapter.js";
import { unifiedDeliveryService } from "../../email/unifiedDelivery.service.js";
import { emailAccountService } from "../../email/emailAccount.service.js";
import { env } from "../../../config/env.js";
import { draftCompanyPersonalizedEmail } from "../leadEmailDrafter.service.js";
import { Lead } from "../../../models/lead.model.js";
import { LeadEvent } from "../../../models/lead-event.model.js";
import { resolvePublicBaseUrl } from "../../../utils/publicBaseUrl.js";
import { bodyToHtml, sanitizeOutreachEmail, stripMarkdownStars } from "../../../utils/outreachEmail.js";
import { isSendableDraft, readLeadMetadata, recordSentOutreach, toStoredOutreachEmail } from "../emailEngine/salesEmailEngine.service.js";
import { prepareAseTrackedHtml } from "../aseEmailTracking.js";
import { isSellbirdExactFormatEnabled, isSellbirdPlainTextEnabled } from "../../sellbird/sellbirdBridge.service.js";

export class NovaEmailAdapter extends BaseChannelAdapter {
    constructor() {
        super("EMAIL");
    }

    async execute(lead, action, payload = {}) {
        if (!lead.email) {
            return {
                channel: "EMAIL",
                status: "FAILED",
                error: "Lead has no email address",
                rawResponse: null,
            };
        }

        const domain = (lead.email.split("@")[1] || "").toLowerCase();
        const reservedDomains = ["example.com", "example.net", "example.org", "test", "invalid", "localhost"];

        const senderEmail = payload.from || env.novaSenderEmail || "outreach@nova-sales.internal";
        const senderName = payload.senderName || env.novaSenderName || "NOVA AI";
        const fromAddress = `"${senderName}" <${senderEmail}>`;

        let currentMeta = { ...(typeof lead.metadata === "object" && lead.metadata ? lead.metadata : {}) };
        const unsentStored = currentMeta.outreach_email && !currentMeta.outreach_email.sent_at ? currentMeta.outreach_email : null;
        const keepEngineText = Boolean(unsentStored?.generation_version);
        const storedEmail = unsentStored
            ? (keepEngineText ? unsentStored : sanitizeOutreachEmail(unsentStored, senderName))
            : null;

        let subject = payload.subject || storedEmail?.subject;
        let bodyText = payload.text || storedEmail?.text;
        let bodyHtml = payload.html || storedEmail?.html;
        let companyResearch = payload.research || currentMeta.company_research || null;
        let outgoing = storedEmail;

        if (!subject || (!bodyHtml && !bodyText)) {
            const drafted = await draftCompanyPersonalizedEmail(lead, { senderName });
            if (drafted.blocked) {
                return {
                    channel: "EMAIL",
                    status: "FAILED",
                    error: `Email generation blocked: ${drafted.block_message || drafted.block_reason}`,
                    rawResponse: null,
                };
            }
            outgoing = drafted.generation_version ? toStoredOutreachEmail(drafted) : null;
            subject = subject || drafted.subject;
            bodyText = bodyText || drafted.text;
            bodyHtml = bodyHtml || drafted.html;
            companyResearch = drafted.research || companyResearch;
            if (outgoing) {
                currentMeta.outreach_email = outgoing;
                currentMeta.outreach_status = "ready";
            }
        }

        if (!payload.subject && outgoing?.generation_version) {
            const verdict = isSendableDraft(outgoing, { approved: Boolean(payload.approved) });
            if (!verdict.sendable) {
                if (lead.id && outgoing !== storedEmail) {
                    await Lead.updateById(lead.id, { metadata: { ...currentMeta, company_research: companyResearch || currentMeta.company_research || null } }, lead.organization_id || 1).catch(() => { });
                }
                return {
                    channel: "EMAIL",
                    status: "FAILED",
                    error: `Email draft requires review before sending (${verdict.reason})`,
                    reviewRequired: Boolean(verdict.reviewRequired),
                    rawResponse: null,
                };
            }
        }

        const isSellbirdExact = isSellbirdExactFormatEnabled() && (outgoing?.generator === "sellbird_claude" || currentMeta.outreach_email?.generator === "sellbird_claude");
        const plainTextOnly = isSellbirdPlainTextEnabled() && (isSellbirdExact || outgoing?.generator === "sellbird_claude");

        if (subject && (bodyText || bodyHtml) && !isSellbirdExact && !(keepEngineText && outgoing === storedEmail && !payload.text)) {
            const cleaned = sanitizeOutreachEmail({ subject, text: bodyText, html: bodyHtml }, senderName);
            subject = cleaned.subject;
            bodyText = cleaned.text;
            bodyHtml = cleaned.html;
        }

        if (bodyText) {
            const forHtml = String(bodyText);
            bodyText = stripMarkdownStars(forHtml);
            bodyHtml = plainTextOnly ? null : bodyToHtml(forHtml);
        }

        if (lead.id && subject && (bodyText || bodyHtml) && !currentMeta.outreach_email?.subject) {
            currentMeta.outreach_email = {
                subject,
                text: bodyText,
                html: bodyHtml || "",
                written_at: new Date().toISOString(),
                is_edited: false,
            };
            currentMeta.outreach_status = "ready";
        }

        const openToken = currentMeta.outreach_open_token || crypto.randomBytes(24).toString("hex");
        const trackingBase = await resolvePublicBaseUrl();
        const sentEmail = { ...(outgoing || {}), subject, text: bodyText, html: bodyHtml || "" };
        if (lead.id) {
            const tracked = (!plainTextOnly && bodyHtml)
                ? prepareAseTrackedHtml(bodyHtml, {
                    leadId: lead.id,
                    token: openToken,
                    baseUrl: trackingBase,
                })
                : { html: bodyHtml || null, linkCount: 0 };
            bodyHtml = tracked.html;
            currentMeta = {
                ...currentMeta,
                company_research: companyResearch || currentMeta.company_research || null,
                outreach_email: outgoing || currentMeta.outreach_email || {
                    subject,
                    text: bodyText,
                    html: bodyHtml,
                    written_at: new Date().toISOString(),
                },
                outreach_status: "ready",
                outreach_open_token: openToken,
                outreach_tracked_links: Number(tracked.linkCount || 0),
            };
            try {
                await Lead.updateById(lead.id, { metadata: currentMeta }, lead.organization_id || 1);
            } catch (_) { }
        }
        const markSent = async () => {
            if (!lead.id || payload.subject) return;
            try {
                const freshLead = await Lead.findById(lead.id, lead.organization_id || 1).catch(() => null);
                const latestMeta = freshLead ? { ...currentMeta, ...readLeadMetadata(freshLead) } : currentMeta;
                await Lead.updateById(lead.id, { metadata: recordSentOutreach(latestMeta, sentEmail) }, lead.organization_id || 1);
            } catch (err) {
                console.warn(`[EmailEngine] could not record sent outreach for lead ${lead.id}: ${err.message}`);
            }
        };

        if (lead.id && companyResearch && !currentMeta.company_research) {
            try {
                await LeadEvent.create({
                    organization_id: lead.organization_id || 1,
                    lead_id: lead.id,
                    user_id: lead.user_id || null,
                    channel: "AI_RESEARCH",
                    event_type: "COMPANY_RESEARCHED",
                    status: "COMPLETED",
                    payload: {
                        company: companyResearch.company,
                        summary: companyResearch.summary,
                        coreServices: companyResearch.coreServices,
                        industry: companyResearch.industry,
                        targetAudience: companyResearch.targetAudience,
                        growthOpportunity: companyResearch.growthOpportunity,
                        source: companyResearch.source,
                    },
                });
            } catch (_) { }
        }

        if (reservedDomains.includes(domain)) {
            await markSent();
            const simulatedId = `sim_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
            return {
                channel: "EMAIL",
                status: "SUCCEEDED",
                rawResponse: {
                    simulated: true,
                    messageId: simulatedId,
                    domain,
                    note: `Simulated outreach delivery for ${domain}`,
                },
                metadata: {
                    messageId: simulatedId,
                    to: lead.email,
                    subject,
                    research: companyResearch,
                    simulated: true,
                },
            };
        }

        try {
            const counters = typeof lead.attempt_counters === "string"
                ? JSON.parse(lead.attempt_counters || "{}")
                : (lead.attempt_counters || {});
            const idempotencyKey = payload.idempotencyKey || `ase_lead_${lead.id}_email_${Number(counters.email || 0)}`;
            const selectedSenderId = payload.senderAccountId || (await emailAccountService.getSelectedSenderId(lead.organization_id || 1, payload.userId || null).catch(() => null));
            const result = await unifiedDeliveryService.deliverSingle({
                orgId: lead.organization_id || 1,
                userId: payload.userId || null,
                to: lead.email,
                subject,
                html: bodyHtml,
                text: bodyText,
                fromAddress: selectedSenderId ? null : fromAddress,
                replyTo: selectedSenderId ? null : (payload.replyTo || senderEmail),
                senderAccountId: selectedSenderId || null,
                leadId: lead.id,
                idempotencyKey,
            });

            if (result.status === "SUCCEEDED") {
                await markSent();
                return {
                    channel: "EMAIL",
                    status: "SUCCEEDED",
                    rawResponse: result,
                    metadata: {
                        messageId: result.messageId || `nova-email-${Date.now()}`,
                        to: lead.email,
                        subject,
                        research: companyResearch,
                        senderAccountId: result.senderAccountId,
                    },
                };
            }

            if (result.status === "SKIPPED") {
                return {
                    channel: "EMAIL",
                    status: "FAILED",
                    error: `Compliance gate blocked delivery: ${result.skipReason}`,
                    rawResponse: result,
                };
            }

            return {
                channel: "EMAIL",
                status: "FAILED",
                error: result.error || "Delivery failed",
                rawResponse: result,
            };
        } catch (error) {
            return {
                channel: "EMAIL",
                status: "FAILED",
                error: error.message,
                rawResponse: null,
            };
        }
    }
}

export const emailAdapter = new NovaEmailAdapter();
