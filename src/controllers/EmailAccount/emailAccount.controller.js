import jwt from "jsonwebtoken";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { env } from "../../config/env.js";
import { emailProviderService } from "../../services/email/emailProvider.service.js";
import { smtpConnectionService } from "../../services/email/smtpConnection.service.js";
import { emailAccountService } from "../../services/email/emailAccount.service.js";
import { campaignEmailSendingService } from "../../services/email/campaignEmailSending.service.js";
import { User } from "../../models/user.model.js";
import { scopedOrgId } from "../../services/ase/roles.constants.js";

export const listProviders = asyncHandler(async (_req, res) => {
    const providers = emailProviderService.listProviderPresets();
    return res.status(200).json({ success: true, data: providers });
});

export const listEmailAccounts = asyncHandler(async (req, res) => {
    const scope = req.query.scope ? String(req.query.scope) : "";
    const status = req.query.status ? String(req.query.status) : "";
    const accounts = await emailAccountService.listAccessibleAccounts(req.user, { scope, status });
    return res.status(200).json({ success: true, data: accounts });
});

export const getEmailAccount = asyncHandler(async (req, res) => {
    const account = await emailAccountService.getAuthorizedAccount(req.params.id, req.user);
    if (!account) {
        return res.status(404).json({ error: "Email account not found" });
    }
    return res.status(200).json({ success: true, data: account });
});

export const addEmailAccount = asyncHandler(async (req, res) => {
    const created = await emailAccountService.createSmtpAccount(req.user, req.body);
    return res.status(201).json({
        success: true,
        message: "Email account connected successfully",
        data: created,
    });
});

export const testSmtpConnection = asyncHandler(async (req, res) => {
    const { host, port, username, email, password, secure, tlsCiphers } = req.body || {};
    const resolvedUsername = String(username || email || "").trim();
    if (!host || !resolvedUsername || !password) {
        return res.status(400).json({ ok: false, error: "SMTP host, username/email, and password are required" });
    }
    const result = await smtpConnectionService.testUnsavedSmtpConnection({
        host,
        port,
        username: resolvedUsername,
        password,
        secure,
        tlsCiphers,
    });
    return res.status(result.ok ? 200 : 400).json(result);
});

export const verifyEmailAccount = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const result = await smtpConnectionService.verifySavedAccountConnection(req.params.id, orgId);
    if (!result.ok) {
        return res.status(400).json({ success: false, error: result.error });
    }
    const account = await emailAccountService.getAuthorizedAccount(req.params.id, req.user);
    return res.status(200).json({ success: true, message: result.message, data: account });
});

export const updateEmailAccount = asyncHandler(async (req, res) => {
    const updated = await emailAccountService.updateManagedAccount(req.params.id, req.user, req.body || {});
    if (!updated) {
        return res.status(404).json({ error: "Email account not found" });
    }
    return res.status(200).json({
        success: true,
        message: "Email account updated successfully",
        data: updated,
    });
});

export const setDefaultEmailAccount = asyncHandler(async (req, res) => {
    const updated = await emailAccountService.setDefaultAccount(req.params.id, req.user);
    if (!updated) {
        return res.status(404).json({ error: "Email account not found" });
    }
    return res.status(200).json({
        success: true,
        message: "Default email account updated",
        data: updated,
    });
});

export const disconnectEmailAccount = asyncHandler(async (req, res) => {
    const updated = await emailAccountService.disconnectAccount(req.params.id, req.user);
    if (!updated) {
        return res.status(404).json({ error: "Email account not found" });
    }
    return res.status(200).json({
        success: true,
        message: "Email account disconnected",
        data: updated,
    });
});

export const deleteEmailAccount = asyncHandler(async (req, res) => {
    const deleted = await emailAccountService.deleteManagedAccount(req.params.id, req.user);
    if (!deleted) {
        return res.status(404).json({ error: "Email account not found" });
    }
    return res.status(200).json({ success: true, message: "Email account deleted" });
});

export const startOAuthConnect = asyncHandler(async (req, res) => {
    const provider = emailProviderService.normalizeProvider(req.params.provider);
    const scope = req.query.scope === "user" ? "user" : "organization";
    if (!env.jwtSecret) {
        return res.status(503).json({ error: "Authentication secret not configured" });
    }
    const state = jwt.sign(
        {
            userId: req.user.id,
            organizationId: Number(req.user.organization_id || 1),
            provider,
            scope,
        },
        env.jwtSecret,
        { expiresIn: "15m" }
    );
    const cfg = emailProviderService.getOAuthConfig(provider);
    const url = emailProviderService.buildOAuthAuthorizationUrl(provider, {
        state,
        loginHint: req.query.email ? String(req.query.email) : "",
    });
    return res.status(200).json({ success: true, url, clientId: cfg.clientId || "" });
});

export const exchangeOAuthPopup = asyncHandler(async (req, res) => {
    const provider = emailProviderService.normalizeProvider(req.params.provider);
    const code = String(req.body?.code || "").trim();
    const scope = req.body?.scope === "user" ? "user" : "organization";
    if (!code) {
        return res.status(400).json({ error: "Missing OAuth authorization code" });
    }
    const oauthData = await emailProviderService.exchangeOAuthCode(provider, code, {
        redirectUriOverride: "postmessage",
    });
    const saved = await emailAccountService.upsertOAuthAccount(req.user, {
        provider,
        scope,
        oauthData,
    });
    return res.status(200).json({
        success: true,
        message: "OAuth email account connected successfully",
        data: saved,
    });
});

export const handleOAuthCallback = asyncHandler(async (req, res) => {
    const frontendUrl = String(process.env.FRONTEND_URL || env.frontendUrl || "http://localhost:5173").replace(/\/$/, "");
    const { code, state, error: oauthError } = req.query || {};
    if (oauthError) {
        return res.redirect(`${frontendUrl}/email-accounts?oauth=error&message=${encodeURIComponent(String(oauthError))}`);
    }
    if (!code || !state) {
        return res.redirect(`${frontendUrl}/email-accounts?oauth=error&message=${encodeURIComponent("Missing OAuth code or state")}`);
    }
    try {
        const decoded = jwt.verify(String(state), env.jwtSecret);
        const user = await User.findById(decoded.userId);
        if (!user) {
            return res.redirect(`${frontendUrl}/email-accounts?oauth=error&message=${encodeURIComponent("Invalid OAuth state user")}`);
        }
        const authUser = {
            ...user,
            id: String(user.id),
            organization_id: scopedOrgId(user) || decoded.organizationId || 1,
        };
        const oauthData = await emailProviderService.exchangeOAuthCode(decoded.provider, String(code));
        const saved = await emailAccountService.upsertOAuthAccount(authUser, {
            provider: decoded.provider,
            scope: decoded.scope,
            oauthData,
        });
        return res.redirect(`${frontendUrl}/email-accounts?oauth=success&email=${encodeURIComponent(saved?.email || "")}`);
    } catch (err) {
        return res.redirect(`${frontendUrl}/email-accounts?oauth=error&message=${encodeURIComponent(err.message || "OAuth failed")}`);
    }
});

export const getOrganizationEmailPolicy = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const policy = await emailAccountService.getOrgEmailPolicy(orgId);
    return res.status(200).json({ success: true, data: policy });
});

export const updateOrganizationEmailPolicy = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const policy = await emailAccountService.updateOrgEmailPolicy(orgId, req.body || {});
    return res.status(200).json({ success: true, data: policy });
});

export const assignCampaignSenderAccount = asyncHandler(async (req, res) => {
    const result = await campaignEmailSendingService.assignSenderToCampaign(
        req.params.campaignId,
        req.user,
        req.body?.senderAccountId ?? null
    );
    if (!result.ok) {
        return res.status(result.status || 400).json({ error: result.error, code: result.code });
    }
    return res.status(200).json({ success: true, data: result.campaign });
});

export const getSelectedSender = asyncHandler(async (req, res) => {
    const result = await emailAccountService.getSelectedSender(req.user);
    return res.status(200).json({ success: true, data: result });
});

export const selectSenderAccount = asyncHandler(async (req, res) => {
    const accountId = req.body?.senderAccountId ?? req.body?.accountId;
    const result = await emailAccountService.selectSenderAccount(accountId, req.user);
    return res.status(200).json({
        success: true,
        message: "Selected sender email account updated",
        data: result,
    });
});
