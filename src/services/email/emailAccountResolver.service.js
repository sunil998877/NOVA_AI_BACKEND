import { query } from "../../config/db.js";
import { SenderAccount } from "../../models/sender-account.model.js";
import { mapRow } from "../../models/mapRow.js";
import { senderAccountSchema } from "../../schema/sender-account.schema.js";
import { getOrgEmailPolicy } from "./emailAccount.service.js";

const { table, columns } = senderAccountSchema;

function hasRemainingQuota(account) {
    return Number(account.current_day_sends || 0) < Number(account.daily_limit || 200)
        && Number(account.current_hour_sends || 0) < Number(account.hourly_limit || 50);
}

async function loadActiveDefault({ orgId, scope, userId = null }) {
    let sql = `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND scope = ? AND status = 'active'`;
    const params = [Number(orgId), scope];
    if (scope === "user") {
        sql += " AND user_id = ?";
        params.push(Number(userId));
    }
    sql += " ORDER BY is_default DESC, current_day_sends ASC, last_used_at ASC, id ASC";
    const rows = await query(sql, params);
    for (const row of rows) {
        const account = mapRow(row);
        await SenderAccount.resetLimitsIfNeeded(account);
        if (hasRemainingQuota(account)) {
            return account;
        }
    }
    return null;
}

export async function resolveSenderAccount({
    orgId = 1,
    userId = null,
    explicitSenderAccountId = null,
    policyOverride = null,
    findAccountById = (id, oId) => SenderAccount.findById(id, oId),
    resetLimits = (acc) => SenderAccount.resetLimitsIfNeeded(acc),
    loadPolicy = (oId) => getOrgEmailPolicy(oId),
    loadDefault = loadActiveDefault,
    getGlobalFallback = () => SenderAccount.getDefaultFallbackSender(),
} = {}) {
    if (explicitSenderAccountId) {
        const account = await findAccountById(Number(explicitSenderAccountId), Number(orgId));
        if (!account) {
            return {
                ok: false,
                code: "SENDER_NOT_FOUND",
                error: "Selected email account was not found in this organization",
            };
        }
        if (account.scope === "user" && userId && Number(account.user_id) !== Number(userId)) {
            return {
                ok: false,
                code: "SENDER_FORBIDDEN",
                error: "You do not have permission to send from another user's private email account",
            };
        }
        if (account.status !== "active") {
            return {
                ok: false,
                code: "SENDER_INACTIVE",
                error: `Selected email account (${account.email}) is ${account.status}. Please reconnect or select another account.`,
            };
        }
        await resetLimits(account);
        if (!hasRemainingQuota(account)) {
            return {
                ok: false,
                code: "SENDER_LIMIT_REACHED",
                error: `Selected email account (${account.email}) has reached its daily or hourly sending limit`,
            };
        }
        return {
            ok: true,
            source: account.scope === "user" ? "explicit_user" : "explicit_organization",
            account,
        };
    }

    const policy = policyOverride || await loadPolicy(orgId);
    const priority = policy.defaultSenderPriority || "user_then_org";

    if (priority === "user_then_org" && userId) {
        const userAccount = await loadDefault({ orgId, scope: "user", userId });
        if (userAccount) {
            return { ok: true, source: "default_user", account: userAccount };
        }
    }

    const orgAccount = await loadDefault({ orgId, scope: "organization" });
    if (orgAccount) {
        return { ok: true, source: "default_organization", account: orgAccount };
    }

    if (priority === "org_then_user" && userId) {
        const userAccount = await loadDefault({ orgId, scope: "user", userId });
        if (userAccount) {
            return { ok: true, source: "default_user", account: userAccount };
        }
    }

    if (policy.allowGlobalSmtpFallback) {
        const globalSender = getGlobalFallback();
        if (globalSender) {
            return { ok: true, source: "global_smtp", account: globalSender };
        }
    }

    return {
        ok: false,
        code: "NO_ACTIVE_SENDER",
        error: "No active email account is configured and global SMTP fallback is disabled or unconfigured",
    };
}

export const emailAccountResolverService = {
    resolveSenderAccount,
};
