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
