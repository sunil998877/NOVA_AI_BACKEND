import { Campaign } from "../../models/campaign.model.js";
import { emailAccountResolverService } from "./emailAccountResolver.service.js";
import { smtpConnectionService } from "./smtpConnection.service.js";
import { unifiedDeliveryService } from "./unifiedDelivery.service.js";

export async function validateCampaignSenderSelection({ user, senderAccountId }) {
    if (!senderAccountId) {
        return { ok: true, senderAccount: null };
    }
    const resolution = await emailAccountResolverService.resolveSenderAccount({
        orgId: Number(user.organization_id || 1),
        userId: Number(user.id),
        explicitSenderAccountId: Number(senderAccountId),
    });
    if (!resolution.ok) {
        return { ok: false, error: resolution.error, code: resolution.code };
    }
    return { ok: true, senderAccount: resolution.account };
}

export async function sendWithSelectedAccount({
    orgId = 1,
    userId = null,
    senderAccountId = null,
    to,
    subject,
    html,
    text,
    replyTo = null,
    headers = null,
    idempotencyKey = null,
    leadId = null,
    campaignId = null,
    mailId = null,
}) {
    const resolution = await emailAccountResolverService.resolveSenderAccount({
        orgId,
        userId,
        explicitSenderAccountId: senderAccountId,
    });

    if (!resolution.ok) {
        return {
            success: false,
            status: "FAILED",
            code: resolution.code,
            error: resolution.error,
        };
    }

    const account = resolution.account;
    if (account.id > 0 && account.auth_type === "oauth2") {
        const transporter = await smtpConnectionService.getTransporterForAccount(account);
        const fromAddress = `"${account.name}" <${account.email}>`;
        const info = await transporter.sendMail({
            from: fromAddress,
            to,
            subject,
            html,
            text: text || (html ? html.replace(/<[^>]+>/g, "") : ""),
            replyTo: replyTo || account.reply_to || account.email,
            headers: {
                "X-Nova-Delivery-Id": idempotencyKey || `nova-${Date.now()}`,
                "X-Nova-Sender-Id": String(account.id),
                ...(headers || {}),
            },
        });
        return {
            success: true,
            status: "SUCCEEDED",
            deliveryMethod: "oauth2_smtp",
            messageId: info.messageId,
            senderAccountId: account.id,
            senderEmail: account.email,
        };
    }

    return unifiedDeliveryService.deliverSingle({
        orgId,
        to,
        subject,
        html,
        text,
        fromAddress: `"${account.name}" <${account.email}>`,
        replyTo: replyTo || account.reply_to || account.email,
        headers,
        senderAccountId: account.id > 0 ? account.id : null,
        idempotencyKey,
        leadId,
        campaignId,
        mailId,
    });
}

export async function assignSenderToCampaign(campaignId, user, senderAccountId) {
    const campaign = await Campaign.findOwned(campaignId, user.id);
    if (!campaign) {
        return { ok: false, status: 404, error: "Campaign not found or access denied" };
    }
    const validation = await validateCampaignSenderSelection({ user, senderAccountId });
    if (!validation.ok) {
        return { ok: false, status: 400, error: validation.error, code: validation.code };
    }
    const updated = await Campaign.updateById(campaign.id, {
        sender_account_id: senderAccountId ? Number(senderAccountId) : null,
    });
    return { ok: true, campaign: updated };
}

export const campaignEmailSendingService = {
    validateCampaignSenderSelection,
    sendWithSelectedAccount,
    assignSenderToCampaign,
};
