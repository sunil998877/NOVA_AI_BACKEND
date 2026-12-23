import { SenderAccount } from "../../models/sender-account.model.js";
import { EmailDelivery } from "../../models/email-delivery.model.js";
import { Campaign } from "../../models/campaign.model.js";
import { Mail } from "../../models/mail.model.js";
import { Lead } from "../../models/lead.model.js";
import { isConsentGranted } from "../ase/consent.service.js";
import { smtpConnectionService } from "./smtpConnection.service.js";
import { emailAccountService } from "./emailAccount.service.js";
import { checkRecipientCompliance } from "./complianceCheck.service.js";
import { isTimeInSendingWindow, calculateNextWindowOpening, getPacingDelayMs } from "./pacingWindow.service.js";
import nodemailer from "nodemailer";
import { toMysqlDateTime } from "../../utils/datetime.js";
import { env } from "../../config/env.js";

async function sendViaGmailApi({ accessToken, mailOptions }) {
    const rawTransport = nodemailer.createTransport({ streamTransport: true, newline: "unix", buffer: true });
    const built = await rawTransport.sendMail(mailOptions);
    const raw = Buffer.from(built.message)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/g, "");
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(data?.error?.message || `Gmail API failed (${response.status})`);
    }
    return { messageId: data?.id || `gmail_${Date.now()}` };
}

function resolveResendFromAddress(sender, effectiveFrom) {
    const configured = String(env.resend?.from || env.smtp?.from || "").trim();
    const senderDomain = String(sender?.email || "").split("@")[1]?.toLowerCase() || "";
    const configuredEmail = configured.match(/<([^>]+)>/)?.[1] || configured;
    const configuredDomain = String(configuredEmail).split("@")[1]?.toLowerCase() || "";
    if (senderDomain && configuredDomain && senderDomain === configuredDomain) {
        return effectiveFrom;
    }
    return configured || effectiveFrom;
}

async function sendViaResendApi({ apiKey, from, to, subject, html, text, replyTo, headers }) {
    const payload = {
        from,
        to: Array.isArray(to) ? to : [to],
        subject,
        html: html || undefined,
        text: text || undefined,
        reply_to: replyTo || undefined,
        headers: headers || undefined,
    };
    const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(data?.message || data?.error || `Resend API failed (${response.status})`);
    }
    return { messageId: data?.id || `resend_${Date.now()}` };
}

export const unifiedDeliveryService = {
    async deliverSingle({
        orgId = 1,
        to,
        subject,
        html,
        text,
        fromAddress = null,
        replyTo = null,
        headers = null,
        senderAccountId = null,
        userId = null,
        idempotencyKey = null,
        leadId = null,
        campaignId = null,
        mailId = null,
    }) {
        const preSendLead = leadId ? await Lead.findById(leadId, orgId).catch(() => null) : null;
        if (preSendLead) {
            const leadStatus = String(preSendLead.status || "").toUpperCase();
            if (preSendLead.do_not_contact || leadStatus === "SUPPRESSED_DNC" || leadStatus === "DNC") {
                return {
                    success: false,
                    status: "SKIPPED",
                    skipReason: "DNC_FLAGGED",
                };
            }
            if (preSendLead.email_consent && !isConsentGranted(preSendLead.email_consent)) {
                return {
                    success: false,
                    status: "SKIPPED",
                    skipReason: preSendLead.email_consent?.status === "DENIED" ? "CONSENT_DENIED" : "CONSENT_NOT_GRANTED",
                };
            }
        }
        const compliance = await checkRecipientCompliance(orgId, {
            email: to,
            phone: preSendLead?.phone || null,
            do_not_contact: Boolean(preSendLead?.do_not_contact),
            email_consent: preSendLead?.email_consent || null,
        });
        if (!compliance.eligible) {
            return {
                success: false,
                status: "SKIPPED",
                skipReason: compliance.reason,
            };
        }

        const orgSelectedId = senderAccountId ? null : await emailAccountService.getSelectedSenderId(orgId, userId).catch(() => null);
        const explicitSenderId = senderAccountId || orgSelectedId || null;

        let sender = null;
        if (explicitSenderId) {
            sender = await SenderAccount.findById(explicitSenderId, orgId);
            if (!sender) {
                return {
                    success: false,
                    status: "FAILED",
                    code: "SENDER_NOT_FOUND",
                    error: "Selected email account was not found in this organization",
                };
            }
            if (sender.status !== "active") {
                return {
                    success: false,
                    status: "FAILED",
                    code: "SENDER_INACTIVE",
                    error: `Selected email account (${sender.email}) is ${sender.status}. Please reconnect or select another account.`,
                };
            }
            await SenderAccount.resetLimitsIfNeeded(sender);
            if (sender.current_day_sends >= sender.daily_limit || sender.current_hour_sends >= sender.hourly_limit) {
                return {
                    success: false,
                    status: "FAILED",
                    code: "SENDER_LIMIT_REACHED",
                    error: `Selected email account (${sender.email}) has reached its daily or hourly sending limit`,
                };
            }
        }

        let policy = null;
        if (!sender && !explicitSenderId) {
            policy = await emailAccountService.getOrgEmailPolicy(orgId).catch(() => ({ allowGlobalSmtpFallback: true, defaultSenderPriority: "user_then_org" }));
            sender = await SenderAccount.selectNextAvailableSender(orgId, {
                userId,
                priority: policy.defaultSenderPriority || "user_then_org",
            });
        }

        if (!sender && !explicitSenderId && (policy?.allowGlobalSmtpFallback !== false)) {
            sender = SenderAccount.getDefaultFallbackSender();
        }

        if (!sender) {
            if (!env.smtp?.host && (!env.smtpUser || env.smtpUser === "")) {
                const simId = `sim_smtp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
                return {
                    success: true,
                    status: "SUCCEEDED",
                    messageId: simId,
                    provider: "SIMULATED_LOCAL",
                    note: "Delivered via simulated local dispatcher",
                };
            }
            return {
                success: false,
                status: "CAPACITY_EXHAUSTED",
                error: "All sender accounts have reached their sending limits or are inactive",
            };
        }

        if (sender.id > 0) {
            const reserved = await SenderAccount.reserveSenderCapacity(sender.id);
            if (!reserved && !sender.is_fallback) {
                return {
                    success: false,
                    status: "CAPACITY_EXHAUSTED",
                    error: "Could not reserve sender capacity",
                };
            }
        }

        const effectiveFrom = explicitSenderId
            ? `"${sender.name}" <${sender.email}>`
            : (fromAddress || `"${sender.name}" <${sender.email}>`);
        const effectiveReplyTo = explicitSenderId
            ? (sender.reply_to || sender.email)
            : (replyTo || sender.reply_to || sender.email);
        const plainText = text || (html ? html.replace(/<[^>]+>/g, "") : "");

        const mailOptions = {
            from: effectiveFrom,
            to,
            subject,
            html: html || undefined,
            text: plainText,
            replyTo: effectiveReplyTo,
            headers: {
                "X-Nova-Delivery-Id": idempotencyKey || `nova-${Date.now()}`,
                "X-Nova-Sender-Id": String(sender.id || 0),
                ...(headers || {}),
            },
        };

        const domain = (to.split("@")[1] || "").toLowerCase();
        const reservedDomains = ["example.com", "example.net", "example.org", "test", "invalid", "localhost"];
        if (reservedDomains.includes(domain)) {
            const simMessageId = `sim_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
            return {
                success: true,
                status: "SUCCEEDED",
                deliveryMethod: "simulated",
                messageId: simMessageId,
                senderAccountId: sender.id,
                senderEmail: sender.email,
            };
        }

        try {
            const isResendSender = String(sender.host || "").trim().toLowerCase() === "smtp.resend.com";
            const useEnvResend = Boolean(sender.is_fallback && env.resend?.apiKey);
            if (isResendSender || useEnvResend) {
                const auth = isResendSender ? await smtpConnectionService.resolveAuthOptions(sender) : null;
                const apiKey = isResendSender ? auth?.pass : env.resend.apiKey;
                const resendFrom = (useEnvResend && env.resend?.from) ? env.resend.from : effectiveFrom;
                if (apiKey) {
                    const resendResult = await sendViaResendApi({
                        apiKey,
                        from: resendFrom,
                        to,
                        subject,
                        html,
                        text: plainText,
                        replyTo: effectiveReplyTo,
                        headers: mailOptions.headers,
                    });
                    return {
                        success: true,
                        status: "SUCCEEDED",
                        deliveryMethod: "resend_api",
                        messageId: resendResult.messageId,
                        senderAccountId: sender.id,
                        senderEmail: sender.email,
                    };
                }
            }

            let transporter = await smtpConnectionService.getTransporterForAccount(sender);
            let info;
            let deliveryMethod = sender.auth_type === "oauth2" ? "oauth2_smtp" : (sender.secure ? "smtp_ssl" : "smtp");
            try {
                info = await transporter.sendMail(mailOptions);
            } catch (firstErr) {
                const msg = String(firstErr?.message || "").toLowerCase();
                const isTransientOrPool = msg.includes("connection was closed")
                    || msg.includes("connection closed")
                    || msg.includes("connection timeout")
                    || msg.includes("greeting never received")
                    || msg.includes("etimedout")
                    || msg.includes("econnrefused")
                    || msg.includes("maximum number of retries")
                    || msg.includes("econnreset")
                    || msg.includes("badcredentials")
                    || msg.includes("535");
                if (!isTransientOrPool) throw firstErr;
                if (sender.id > 0) smtpConnectionService.evictTransporterCache(sender.id);
                const useAltPort = (msg.includes("timeout") || msg.includes("etimedout") || msg.includes("greeting"))
                    && sender.auth_type !== "oauth2"
                    && Number(sender.port || 587) === 587;
                const retrySender = useAltPort
                    ? { ...sender, port: 465, secure: true }
                    : sender;
                try {
                    const fresh = await smtpConnectionService.createFreshTransporter(retrySender, sender?.auth_type === "oauth2");
                    try {
                        info = await fresh.sendMail(mailOptions);
                    } finally {
                        try { fresh.close(); } catch (_) {}
                    }
                } catch (secondErr) {
                    const secondMsg = String(secondErr?.message || "").toLowerCase();
                    const isNetworkTimeout = secondMsg.includes("timeout")
                        || secondMsg.includes("etimedout")
                        || secondMsg.includes("econnrefused")
                        || secondMsg.includes("greeting");
                    if (!isNetworkTimeout) throw secondErr;

                    if (sender.auth_type === "oauth2" && sender.provider === "gmail") {
                        try {
                            const oauth = await smtpConnectionService.resolveAuthOptions(sender, true);
                            if (oauth?.accessToken) {
                                info = await sendViaGmailApi({ accessToken: oauth.accessToken, mailOptions });
                                deliveryMethod = "gmail_api";
                            }
                        } catch (_) {}
                    }

                    if (!info && env.resend?.apiKey) {
                        const resendFrom = resolveResendFromAddress(sender, effectiveFrom);
                        info = await sendViaResendApi({
                            apiKey: env.resend.apiKey,
                            from: resendFrom,
                            to,
                            subject,
                            html,
                            text: plainText,
                            replyTo: effectiveReplyTo,
                            headers: mailOptions.headers,
                        });
                        deliveryMethod = "resend_api_fallback";
                    }

                    if (!info) throw secondErr;
                }
            } finally {
                if (sender?.auth_type === "oauth2") {
                    try { transporter.close(); } catch (_) {}
                }
            }
            return {
                success: true,
                status: "SUCCEEDED",
                deliveryMethod,
                messageId: info.messageId,
                senderAccountId: sender.id,
                senderEmail: sender.email,
            };
        } catch (err) {
            const classification = smtpConnectionService.classifySmtpError(err);
            if (sender.id > 0 && !classification.retryable) {
                await SenderAccount.recordFailure(sender.id, err.message).catch(() => {});
            }
            return {
                success: false,
                status: classification.ambiguous ? "UNKNOWN" : (classification.retryable ? "RETRY_WAIT" : "FAILED"),
                error: err.message,
                retryable: classification.retryable,
                ambiguous: classification.ambiguous,
                senderAccountId: sender.id,
            };
        }
    },

    async processCampaignQueue(campaignId, { workerId = "worker-1", maxItems = 100 } = {}) {
        const campaign = await Campaign.findById(campaignId);
        if (!campaign) return { processed: 0, status: "not_found" };

        const currentStatus = String(campaign.status || "").toLowerCase();
        if (["paused", "cancelled", "completed"].includes(currentStatus)) {
            return { processed: 0, status: currentStatus };
        }

        const inWindow = isTimeInSendingWindow(campaign);
        if (!inWindow) {
            const nextWindow = calculateNextWindowOpening(campaign);
            await Campaign.updateById(campaignId, {
                status: "scheduled",
                scheduledDate: toMysqlDateTime(nextWindow),
            });
            return {
                processed: 0,
                status: "scheduled_outside_window",
                nextOpening: nextWindow.toISOString(),
            };
        }

        let processedCount = 0;
        const concurrency = Math.max(1, Math.min(Number(campaign.max_concurrency || 2), 10));

        while (processedCount < maxItems) {
            const refreshedCamp = await Campaign.findById(campaignId);
            const refStatus = String(refreshedCamp?.status || "").toLowerCase();
            if (["paused", "cancelled"].includes(refStatus)) {
                break;
            }

            const pendingDeliveries = [];
            for (let i = 0; i < concurrency; i += 1) {
                const delivery = await EmailDelivery.reserveNextPending(campaignId, workerId);
                if (delivery) pendingDeliveries.push(delivery);
                else break;
            }

            if (pendingDeliveries.length === 0) {
                break;
            }

            const results = await Promise.allSettled(
                pendingDeliveries.map(async (delivery) => {
                    const delayMs = getPacingDelayMs(campaign);
                    if (delayMs > 0) {
                        await new Promise((resolve) => setTimeout(resolve, Math.min(delayMs, 500)));
                    }

                    const selectedOrgSenderId = (delivery.sender_account_id || campaign.sender_account_id)
                        ? null
                        : await emailAccountService.getSelectedSenderId(delivery.organization_id || campaign.organization_id || 1).catch(() => null);
                    const targetSenderId = delivery.sender_account_id || campaign.sender_account_id || selectedOrgSenderId || null;

                    await EmailDelivery.markSending(delivery.id, targetSenderId);

                    const sendRes = await this.deliverSingle({
                        orgId: delivery.organization_id || 1,
                        to: delivery.recipient_email,
                        subject: delivery.subject,
                        html: delivery.body_html,
                        text: delivery.body_text,
                        fromAddress: targetSenderId
                            ? null
                            : (campaign.sender_name && campaign.sender_email ? `"${campaign.sender_name}" <${campaign.sender_email}>` : null),
                        replyTo: targetSenderId ? null : (campaign.workMail || campaign.sender_email || undefined),
                        headers: delivery.headers ? JSON.parse(delivery.headers) : null,
                        senderAccountId: targetSenderId,
                        idempotencyKey: delivery.idempotency_key,
                        campaignId: campaign.id,
                        mailId: delivery.mail_id,
                        leadId: delivery.lead_id,
                    });

                    if (sendRes.status === "SUCCEEDED") {
                        await EmailDelivery.markSent(delivery.id, {
                            messageId: sendRes.messageId,
                            deliveryMethod: sendRes.deliveryMethod,
                            senderAccountId: sendRes.senderAccountId,
                        });
                        if (delivery.mail_id) {
                            await Mail.updateById(delivery.mail_id, {
                                status: 1,
                                delivery_status: "sent",
                                sent_at: toMysqlDateTime(new Date()),
                                message_id: sendRes.messageId,
                            }).catch(() => {});
                        }
                    } else if (sendRes.status === "SKIPPED") {
                        await EmailDelivery.markSkipped(delivery.id, { reason: sendRes.skipReason });
                        if (delivery.mail_id) {
                            await Mail.updateById(delivery.mail_id, {
                                status: 0,
                                delivery_status: "failed",
                                skip_reason: sendRes.skipReason,
                            }).catch(() => {});
                        }
                    } else if (sendRes.status === "UNKNOWN") {
                        await EmailDelivery.markUnknown(delivery.id, { error: sendRes.error });
                    } else if (sendRes.status === "RETRY_WAIT") {
                        await EmailDelivery.markFailed(delivery.id, { error: sendRes.error, retryable: true });
                    } else {
                        await EmailDelivery.markFailed(delivery.id, { error: sendRes.error, retryable: false });
                        if (delivery.mail_id) {
                            await Mail.updateById(delivery.mail_id, {
                                status: 0,
                                delivery_status: "failed",
                                last_error: sendRes.error,
                            }).catch(() => {});
                        }
                    }

                    return sendRes;
                })
            );

            processedCount += results.length;
        }

        const stats = await EmailDelivery.getStatsByCampaign(campaignId);
        const isFinished = stats.pending === 0 && stats.processing === 0 && stats.scheduled === 0 && stats.retry_wait === 0;

        await Campaign.updateById(campaignId, {
            sent_count: stats.sent,
            failed_count: stats.failed + stats.skipped,
            status: isFinished ? (stats.sent > 0 ? "completed" : "failed") : "processing",
            camp_status: isFinished ? (stats.sent > 0 ? "Completed" : "Failed") : "Processing",
        });

        return {
            processed: processedCount,
            stats,
            isFinished,
        };
    },
};
