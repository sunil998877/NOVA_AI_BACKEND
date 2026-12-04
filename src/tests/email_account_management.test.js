import test from "node:test";
import assert from "node:assert/strict";
import { emailProviderService } from "../services/email/emailProvider.service.js";
import { emailAccountResolverService } from "../services/email/emailAccountResolver.service.js";
import { emailAccountService } from "../services/email/emailAccount.service.js";

test("EmailProviderService returns presets for all supported providers", () => {
    const presets = emailProviderService.listProviderPresets();
    const ids = presets.map((p) => p.id);
    for (const expected of ["gmail", "google_workspace", "outlook", "microsoft_365", "hostinger", "zoho", "custom"]) {
        assert.ok(ids.includes(expected), `missing preset ${expected}`);
    }
    const hostinger = emailProviderService.getProviderPreset("hostinger");
    assert.equal(hostinger.smtp.host, "smtp.hostinger.com");
    assert.equal(hostinger.smtp.port, 465);
    assert.ok(hostinger.dnsGuidance.spf.includes("hostinger"));
});

test("EmailAccountResolverService uses explicit user account when active and owned", async () => {
    const userAccount = {
        id: 11,
        organization_id: 1,
        user_id: 7,
        scope: "user",
        email: "rep@company.com",
        status: "active",
        daily_limit: 200,
        hourly_limit: 50,
        current_day_sends: 10,
        current_hour_sends: 2,
    };

    const res = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        explicitSenderAccountId: 11,
        findAccountById: async () => userAccount,
        resetLimits: async () => {},
    });

    assert.equal(res.ok, true);
    assert.equal(res.source, "explicit_user");
    assert.equal(res.account.id, 11);
});

test("EmailAccountResolverService blocks sending from another user's private account", async () => {
    const otherUsersAccount = {
        id: 12,
        organization_id: 1,
        user_id: 99,
        scope: "user",
        email: "other@company.com",
        status: "active",
        daily_limit: 200,
        hourly_limit: 50,
        current_day_sends: 0,
        current_hour_sends: 0,
    };

    const res = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        explicitSenderAccountId: 12,
        findAccountById: async () => otherUsersAccount,
        resetLimits: async () => {},
        getGlobalFallback: () => ({ id: 0, email: "global@nova.test" }),
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, "SENDER_FORBIDDEN");
});

test("EmailAccountResolverService never silently falls back when explicit account is inactive or over limit", async () => {
    const pausedAccount = {
        id: 15,
        organization_id: 1,
        user_id: 7,
        scope: "organization",
        email: "sales@company.com",
        status: "paused",
        daily_limit: 200,
        hourly_limit: 50,
        current_day_sends: 0,
        current_hour_sends: 0,
    };

    const inactiveRes = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        explicitSenderAccountId: 15,
        findAccountById: async () => pausedAccount,
        resetLimits: async () => {},
        getGlobalFallback: () => ({ id: 0, email: "global@nova.test" }),
    });

    assert.equal(inactiveRes.ok, false);
    assert.equal(inactiveRes.code, "SENDER_INACTIVE");

    const cappedAccount = { ...pausedAccount, status: "active", current_day_sends: 200 };
    const cappedRes = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        explicitSenderAccountId: 15,
        findAccountById: async () => cappedAccount,
        resetLimits: async () => {},
        getGlobalFallback: () => ({ id: 0, email: "global@nova.test" }),
    });

    assert.equal(cappedRes.ok, false);
    assert.equal(cappedRes.code, "SENDER_LIMIT_REACHED");
});

test("EmailAccountResolverService respects org policy for global SMTP fallback", async () => {
    const blockedRes = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        policyOverride: { allowGlobalSmtpFallback: false, defaultSenderPriority: "user_then_org" },
        loadDefault: async () => null,
        getGlobalFallback: () => ({ id: 0, email: "global@nova.test" }),
    });

    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.code, "NO_ACTIVE_SENDER");

    const allowedRes = await emailAccountResolverService.resolveSenderAccount({
        orgId: 1,
        userId: 7,
        policyOverride: { allowGlobalSmtpFallback: true, defaultSenderPriority: "user_then_org" },
        loadDefault: async () => null,
        getGlobalFallback: () => ({ id: 0, email: "global@nova.test" }),
    });

    assert.equal(allowedRes.ok, true);
    assert.equal(allowedRes.source, "global_smtp");
});

test("EmailAccountService enforces strict user and organization access isolation", () => {
    const privateUserAccount = { id: 1, organization_id: 1, user_id: 10, scope: "user" };
    const orgAccount = { id: 2, organization_id: 1, user_id: 5, scope: "organization" };

    const owner = { id: 10, organization_id: 1, role: "SALESPERSON" };
    const orgAdmin = { id: 5, organization_id: 1, role: "ORG_ADMIN" };
    const otherOrgAdmin = { id: 8, organization_id: 2, role: "ORG_ADMIN" };

    assert.equal(emailAccountService.canAccessAccount(privateUserAccount, owner), true);
    assert.equal(emailAccountService.canManageAccount(privateUserAccount, owner), true);
    assert.equal(emailAccountService.canAccessAccount(privateUserAccount, orgAdmin), false);
    assert.equal(emailAccountService.canManageAccount(privateUserAccount, orgAdmin), false);

    assert.equal(emailAccountService.canAccessAccount(orgAccount, owner), true);
    assert.equal(emailAccountService.canManageAccount(orgAccount, owner), false);
    assert.equal(emailAccountService.canManageAccount(orgAccount, orgAdmin), true);
    assert.equal(emailAccountService.canAccessAccount(orgAccount, otherOrgAdmin), false);
});

test("unifiedDeliveryService uses explicit selected sender and never silently falls back", async () => {
    const { unifiedDeliveryService } = await import("../services/email/unifiedDelivery.service.js");
    const { SenderAccount } = await import("../models/sender-account.model.js");
    const { Suppression } = await import("../models/suppression.model.js");

    const origFindById = SenderAccount.findById;
    const origResetLimits = SenderAccount.resetLimitsIfNeeded;
    const origReserve = SenderAccount.reserveSenderCapacity;
    const origSelectNext = SenderAccount.selectNextAvailableSender;
    const origFallback = SenderAccount.getDefaultFallbackSender;
    const origIsSuppressed = Suppression.isSuppressed;

    let fallbackCalled = false;
    let randomSelectCalled = false;

    try {
        Suppression.isSuppressed = async () => false;
        SenderAccount.resetLimitsIfNeeded = async () => {};
        SenderAccount.reserveSenderCapacity = async () => true;
        SenderAccount.selectNextAvailableSender = async () => {
            randomSelectCalled = true;
            return { id: 99, name: "Other", email: "other@example.com", status: "active", daily_limit: 200, hourly_limit: 50, current_day_sends: 0, current_hour_sends: 0 };
        };
        SenderAccount.getDefaultFallbackSender = () => {
            fallbackCalled = true;
            return { id: 0, name: "Global", email: "global@example.com", status: "active", is_fallback: true };
        };

        const mortalAccount = {
            id: 22,
            organization_id: 1,
            name: "Mortal",
            email: "mortal73150@gmail.com",
            status: "active",
            daily_limit: 500,
            hourly_limit: 100,
            current_day_sends: 0,
            current_hour_sends: 0,
        };

        SenderAccount.findById = async (id, orgId) => (Number(id) === 22 && Number(orgId) === 1 ? mortalAccount : null);

        const okRes = await unifiedDeliveryService.deliverSingle({
            orgId: 1,
            to: "prospect@example.com",
            subject: "Hello",
            html: "<p>Hi</p>",
            text: "Hi",
            fromAddress: "\"Old Campaign\" <old@example.com>",
            senderAccountId: 22,
        });

        assert.equal(okRes.status, "SUCCEEDED");
        assert.equal(okRes.senderAccountId, 22);
        assert.equal(okRes.senderEmail, "mortal73150@gmail.com");
        assert.equal(randomSelectCalled, false);
        assert.equal(fallbackCalled, false);

        SenderAccount.findById = async () => ({ ...mortalAccount, status: "disconnected" });
        const inactiveRes = await unifiedDeliveryService.deliverSingle({
            orgId: 1,
            to: "prospect@example.com",
            subject: "Hello",
            html: "<p>Hi</p>",
            text: "Hi",
            senderAccountId: 22,
        });

        assert.equal(inactiveRes.success, false);
        assert.equal(inactiveRes.status, "FAILED");
        assert.equal(inactiveRes.code, "SENDER_INACTIVE");
        assert.equal(randomSelectCalled, false);
        assert.equal(fallbackCalled, false);
    } finally {
        Suppression.isSuppressed = origIsSuppressed;
        SenderAccount.findById = origFindById;
        SenderAccount.resetLimitsIfNeeded = origResetLimits;
        SenderAccount.reserveSenderCapacity = origReserve;
        SenderAccount.selectNextAvailableSender = origSelectNext;
        SenderAccount.getDefaultFallbackSender = origFallback;
    }
});

test("unifiedDeliveryService respects allowGlobalSmtpFallback policy for default SMTP and user SMTP", async () => {
    const { unifiedDeliveryService } = await import("../services/email/unifiedDelivery.service.js");
    const { SenderAccount } = await import("../models/sender-account.model.js");
    const { Suppression } = await import("../models/suppression.model.js");
    const { emailAccountService } = await import("../services/email/emailAccount.service.js");

    const origSelectNext = SenderAccount.selectNextAvailableSender;
    const origFallback = SenderAccount.getDefaultFallbackSender;
    const origIsSuppressed = Suppression.isSuppressed;
    const origGetSelected = emailAccountService.getSelectedSenderId;
    const origGetPolicy = emailAccountService.getOrgEmailPolicy;
    const origReserve = SenderAccount.reserveSenderCapacity;

    try {
        Suppression.isSuppressed = async () => false;
        emailAccountService.getSelectedSenderId = async () => null;
        SenderAccount.reserveSenderCapacity = async () => true;
        SenderAccount.selectNextAvailableSender = async () => null;
        SenderAccount.getDefaultFallbackSender = () => ({
            id: 0,
            name: "Global SMTP",
            email: "global@nova.test",
            status: "active",
            is_fallback: true,
        });

        emailAccountService.getOrgEmailPolicy = async () => ({
            allowGlobalSmtpFallback: true,
            defaultSenderPriority: "user_then_org",
        });

        const fallbackAllowed = await unifiedDeliveryService.deliverSingle({
            orgId: 1,
            to: "prospect@example.com",
            subject: "Hello",
            html: "<p>Hi</p>",
            text: "Hi",
        });
        assert.equal(fallbackAllowed.status, "SUCCEEDED");
        assert.equal(fallbackAllowed.senderEmail, "global@nova.test");

        emailAccountService.getOrgEmailPolicy = async () => ({
            allowGlobalSmtpFallback: false,
            defaultSenderPriority: "user_then_org",
        });

        const fallbackBlocked = await unifiedDeliveryService.deliverSingle({
            orgId: 1,
            to: "prospect@example.com",
            subject: "Hello",
            html: "<p>Hi</p>",
            text: "Hi",
        });
        assert.equal(fallbackBlocked.success, false);

        SenderAccount.selectNextAvailableSender = async (_orgId, opts) => ({
            id: 31,
            name: "User SMTP",
            email: `user-${opts?.userId || 0}@acme.test`,
            status: "active",
            daily_limit: 200,
            hourly_limit: 50,
            current_day_sends: 0,
            current_hour_sends: 0,
        });

        const userSmtp = await unifiedDeliveryService.deliverSingle({
            orgId: 1,
            userId: 42,
            to: "prospect@example.com",
            subject: "Hello",
            html: "<p>Hi</p>",
            text: "Hi",
        });
        assert.equal(userSmtp.status, "SUCCEEDED");
        assert.equal(userSmtp.senderAccountId, 31);
        assert.equal(userSmtp.senderEmail, "user-42@acme.test");
    } finally {
        Suppression.isSuppressed = origIsSuppressed;
        SenderAccount.selectNextAvailableSender = origSelectNext;
        SenderAccount.getDefaultFallbackSender = origFallback;
        SenderAccount.reserveSenderCapacity = origReserve;
        emailAccountService.getSelectedSenderId = origGetSelected;
        emailAccountService.getOrgEmailPolicy = origGetPolicy;
    }
});

test("emailReplyListener builds IMAP configs for active user SMTP and OAuth2 accounts", async () => {
    const { emailReplyListener } = await import("../services/ase/emailReplyListener.service.js");
    const { encryptSecret } = await import("../services/email/secretCipher.js");

    const smtpAcc = {
        id: 41,
        organization_id: 3,
        scope: "user",
        auth_type: "smtp",
        status: "active",
        email: "rep@acme.io",
        username: "rep@acme.io",
        host: "smtp.acme.io",
        imap_host: "imap.acme.io",
        imap_port: 993,
        imap_secure: 1,
        password_encrypted: encryptSecret("app-pass-123"),
    };

    const smtpCfg = await emailReplyListener.buildImapConfigFromAccount(smtpAcc);
    assert.equal(smtpCfg.host, "imap.acme.io");
    assert.equal(smtpCfg.port, 993);
    assert.equal(smtpCfg.secure, true);
    assert.equal(smtpCfg.auth.user, "rep@acme.io");
    assert.equal(smtpCfg.auth.pass, "app-pass-123");
    assert.equal(smtpCfg.organizationId, 3);
    assert.equal(smtpCfg.senderAccountId, 41);

    const oauthAcc = {
        id: 42,
        organization_id: 3,
        scope: "organization",
        provider: "gmail",
        auth_type: "oauth2",
        status: "active",
        email: "skp66235@gmail.com",
        username: "skp66235@gmail.com",
        imap_host: "imap.gmail.com",
        imap_port: 993,
        imap_secure: 1,
        oauth_access_token_encrypted: encryptSecret("ya29.fresh-token"),
        oauth_expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
    };

    const oauthCfg = await emailReplyListener.buildImapConfigFromAccount(oauthAcc);
    assert.equal(oauthCfg.host, "imap.gmail.com");
    assert.equal(oauthCfg.auth.user, "skp66235@gmail.com");
    assert.equal(oauthCfg.auth.accessToken, "ya29.fresh-token");
    assert.equal(oauthCfg.organizationId, 3);
    assert.equal(oauthCfg.senderAccountId, 42);

    const disconnectedCfg = await emailReplyListener.buildImapConfigFromAccount({ ...smtpAcc, status: "disconnected" });
    assert.equal(disconnectedCfg, null);
});

test("emailReplyListener groups shared mailboxes across organizations so no org is skipped", async () => {
    const { emailReplyListener } = await import("../services/ase/emailReplyListener.service.js");
    const origGetConfig = emailReplyListener.getConfig;
    const origListMailboxes = emailReplyListener.listActiveAccountMailboxes;
    const origPollSingle = emailReplyListener.pollSingleMailbox;
    const origRunning = emailReplyListener.isRunning;

    const polled = [];
    emailReplyListener.isRunning = true;
    emailReplyListener.getConfig = () => ({ enabled: false });
    emailReplyListener.listActiveAccountMailboxes = async () => [
        { host: "imap.gmail.com", port: 993, secure: true, user: "mortal73150@gmail.com", organizationId: 3, senderAccountId: 5, isAccount: true },
        { host: "imap.gmail.com", port: 993, secure: true, user: "mortal73150@gmail.com", organizationId: 5, senderAccountId: 13, isAccount: true },
    ];
    emailReplyListener.pollSingleMailbox = async (cfg) => {
        polled.push(cfg);
        return { success: true, processedCount: 0 };
    };

    try {
        const res = await emailReplyListener.pollInbox();
        assert.equal(res.success, true);
        assert.equal(polled.length, 1);
        assert.deepEqual(polled[0].organizationIds, [3, 5]);
    } finally {
        emailReplyListener.getConfig = origGetConfig;
        emailReplyListener.listActiveAccountMailboxes = origListMailboxes;
        emailReplyListener.pollSingleMailbox = origPollSingle;
        emailReplyListener.isRunning = origRunning;
    }
});
