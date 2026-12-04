import { execute, query } from "../../config/db.js";
import { SenderAccount } from "../../models/sender-account.model.js";
import { mapRow } from "../../models/mapRow.js";
import { encryptSecret } from "./secretCipher.js";
import { emailProviderService } from "./emailProvider.service.js";
import { smtpConnectionService } from "./smtpConnection.service.js";
import { toMysqlDateTime } from "../../utils/datetime.js";
import { ASE_ADMIN_ROLES, roleAllowed } from "../ase/roles.constants.js";
import { senderAccountSchema } from "../../schema/sender-account.schema.js";

const { table, columns } = senderAccountSchema;

function sanitizeSafe(row) {
    const sanitized = SenderAccount.sanitize(row);
    if (!sanitized) return null;
    delete sanitized.oauth_access_token_encrypted;
    delete sanitized.oauth_refresh_token_encrypted;
    sanitized.has_oauth_tokens = Boolean(row?.oauth_refresh_token_encrypted || row?.oauth_access_token_encrypted);
    return sanitized;
}

export function canAccessAccount(account, user) {
    if (!account || !user) return false;
    const orgId = Number(user.organization_id || 1);
    if (Number(account.organization_id) !== orgId) return false;
    if (account.scope === "user") {
        return Number(account.user_id) === Number(user.id);
    }
    return true;
}

export function canManageAccount(account, user) {
    if (!account || !user) return false;
    const orgId = Number(user.organization_id || 1);
    if (Number(account.organization_id) !== orgId) return false;
    if (account.scope === "user") {
        return Number(account.user_id) === Number(user.id);
    }
    return roleAllowed(user.role, ASE_ADMIN_ROLES);
}

export async function listAccessibleAccounts(user, { scope = "", status = "" } = {}) {
    const orgId = Number(user.organization_id || 1);
    const userId = Number(user.id);
    let sql = `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND (scope = 'organization' OR (scope = 'user' AND user_id = ?))`;
    const params = [orgId, userId];

    if (scope === "organization") {
        sql = `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND scope = 'organization'`;
        params.length = 1;
    } else if (scope === "user") {
        sql = `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND scope = 'user' AND user_id = ?`;
    }

    if (status) {
        sql += " AND status = ?";
        params.push(status);
    }

    sql += " ORDER BY is_default DESC, scope ASC, current_day_sends ASC, id ASC";
    const rows = await query(sql, params);
    return rows.map((row) => sanitizeSafe(mapRow(row)));
}

export async function getAuthorizedAccount(id, user) {
    const raw = await SenderAccount.findById(id, Number(user.organization_id || 1));
    if (!raw || !canAccessAccount(raw, user)) {
        return null;
    }
    return sanitizeSafe(raw);
}

export async function createSmtpAccount(user, payload) {
    const orgId = Number(user.organization_id || 1);
    const scope = payload.scope === "user" ? "user" : "organization";
    if (scope === "organization" && !roleAllowed(user.role, ASE_ADMIN_ROLES)) {
        throw Object.assign(new Error("Only organization admins can add organization email accounts"), { status: 403 });
    }

    const provider = emailProviderService.normalizeProvider(payload.provider);
    const preset = emailProviderService.getProviderPreset(provider);
    const host = String(payload.host || preset.smtp.host || "").trim();
    const port = Number(payload.port || preset.smtp.port || 587);
    const secure = port === 465 ? true : (port === 587 ? false : (payload.secure !== undefined ? Boolean(payload.secure) : false));
    const email = String(payload.email || "").toLowerCase().trim();
    const username = String(payload.username || email).trim();
    const password = String(payload.password || "");

    if (!email || !host || !username || !password) {
        throw Object.assign(new Error("Missing required fields: email, host, username, and password are required"), { status: 400 });
    }

    const today = new Date().toISOString().slice(0, 10);
    const currentHour = new Date().toISOString().slice(0, 13);
    const encryptedPass = encryptSecret(password);

    const existingRows = await query(
        `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND scope = ? AND email = ? AND (? = 'organization' OR user_id = ?) LIMIT 1`,
        [orgId, scope, email, scope, Number(user.id)]
    );

    if (existingRows.length) {
        const existing = mapRow(existingRows[0]);
        await execute(
            `UPDATE ${table}
             SET provider = ?, auth_type = 'smtp', name = ?, reply_to = ?,
                 host = ?, port = ?, username = ?, password_encrypted = ?,
                 imap_host = ?, imap_port = ?, imap_secure = ?, secure = ?, tls_ciphers = ?,
                 daily_limit = ?, hourly_limit = ?,
                 status = 'active', last_error = NULL, disconnected_at = NULL,
                 metadata = COALESCE(?, metadata)
             WHERE id = ?`,
            [
                provider,
                String(payload.name || existing.name || email).trim(),
                payload.replyTo ? String(payload.replyTo).toLowerCase().trim() : email,
                host,
                port,
                username,
                encryptedPass,
                payload.imapHost || preset.imap.host || null,
                payload.imapPort ? Number(payload.imapPort) : (preset.imap.port || null),
                payload.imapSecure !== undefined ? (payload.imapSecure ? 1 : 0) : (preset.imap.secure ? 1 : 0),
                secure ? 1 : 0,
                payload.tlsCiphers || null,
                Number(payload.dailyLimit) || preset.defaultDailyLimit,
                Number(payload.hourlyLimit) || preset.defaultHourlyLimit,
                payload.metadata ? JSON.stringify(payload.metadata) : null,
                Number(existing.id),
            ]
        );
        smtpConnectionService.evictTransporterCache(existing.id);
        if (payload.isDefault) {
            await setDefaultAccount(existing.id, user);
        }
        return getAuthorizedAccount(existing.id, user);
    }

    const result = await execute(
        `INSERT INTO ${table} (
            organization_id, user_id, scope, provider, auth_type, is_default, name, email, reply_to,
            host, port, username, password_encrypted, imap_host, imap_port, imap_secure,
            secure, tls_ciphers, daily_limit, hourly_limit, current_day_sends, current_hour_sends,
            last_used_at, last_reset_date, last_reset_hour, status, metadata
        ) VALUES (?, ?, ?, ?, 'smtp', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?, 'active', ?)`,
        [
            orgId,
            Number(user.id),
            scope,
            provider,
            String(payload.name || email).trim(),
            email,
            payload.replyTo ? String(payload.replyTo).toLowerCase().trim() : email,
            host,
            port,
            username,
            encryptedPass,
            payload.imapHost || preset.imap.host || null,
            payload.imapPort ? Number(payload.imapPort) : (preset.imap.port || null),
            payload.imapSecure !== undefined ? (payload.imapSecure ? 1 : 0) : (preset.imap.secure ? 1 : 0),
            secure ? 1 : 0,
            payload.tlsCiphers || null,
            Number(payload.dailyLimit) || preset.defaultDailyLimit,
            Number(payload.hourlyLimit) || preset.defaultHourlyLimit,
            today,
            currentHour,
            payload.metadata ? JSON.stringify(payload.metadata) : null,
        ]
    );

    if (payload.isDefault) {
        await setDefaultAccount(result.insertId, user);
    }

    return getAuthorizedAccount(result.insertId, user);
}

export async function upsertOAuthAccount(user, { provider, scope = "organization", oauthData }) {
    const orgId = Number(user.organization_id || 1);
    const resolvedScope = scope === "user" ? "user" : "organization";
    if (resolvedScope === "organization" && !roleAllowed(user.role, ASE_ADMIN_ROLES)) {
        throw Object.assign(new Error("Only organization admins can connect organization email accounts"), { status: 403 });
    }

    const normalizedProvider = emailProviderService.normalizeProvider(provider);
    const preset = emailProviderService.getProviderPreset(normalizedProvider);
    const email = String(oauthData.email || "").toLowerCase().trim();
    if (!email) {
        throw Object.assign(new Error("OAuth provider did not return an email address"), { status: 400 });
    }

    const existingRows = await query(
        `SELECT ${columns} FROM ${table} WHERE organization_id = ? AND scope = ? AND email = ? AND (? = 'organization' OR user_id = ?) LIMIT 1`,
        [orgId, resolvedScope, email, resolvedScope, Number(user.id)]
    );

    const encryptedAccess = encryptSecret(oauthData.accessToken);
    const encryptedRefresh = oauthData.refreshToken ? encryptSecret(oauthData.refreshToken) : null;
    const expiresAt = toMysqlDateTime(oauthData.expiresAt);

    if (existingRows.length) {
        const existing = mapRow(existingRows[0]);
        await execute(
            `UPDATE ${table}
             SET provider = ?, auth_type = 'oauth2', host = ?, port = ?, secure = ?, username = ?,
                 oauth_access_token_encrypted = ?,
                 oauth_refresh_token_encrypted = COALESCE(?, oauth_refresh_token_encrypted),
                 oauth_expires_at = ?, oauth_scopes = ?, status = 'active', last_error = NULL,
                 verified_at = NOW(), disconnected_at = NULL
             WHERE id = ?`,
            [
                normalizedProvider,
                preset.smtp.host,
                preset.smtp.port,
                preset.smtp.secure ? 1 : 0,
                email,
                encryptedAccess,
                encryptedRefresh,
                expiresAt,
                oauthData.scopes || null,
                Number(existing.id),
            ]
        );
        smtpConnectionService.evictTransporterCache(existing.id);
        return getAuthorizedAccount(existing.id, user);
    }

    const today = new Date().toISOString().slice(0, 10);
    const currentHour = new Date().toISOString().slice(0, 13);
    const result = await execute(
        `INSERT INTO ${table} (
            organization_id, user_id, scope, provider, auth_type, is_default, name, email, reply_to,
            host, port, username, password_encrypted, oauth_access_token_encrypted, oauth_refresh_token_encrypted,
            oauth_expires_at, oauth_scopes, imap_host, imap_port, imap_secure, secure,
            daily_limit, hourly_limit, current_day_sends, current_hour_sends, last_reset_date, last_reset_hour,
            status, verified_at
        ) VALUES (?, ?, ?, ?, 'oauth2', 0, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'active', NOW())`,
        [
            orgId,
            Number(user.id),
            resolvedScope,
            normalizedProvider,
            oauthData.name || email,
            email,
            email,
            preset.smtp.host,
            preset.smtp.port,
            email,
            encryptedAccess,
            encryptedRefresh,
            expiresAt,
            oauthData.scopes || null,
            preset.imap.host || null,
            preset.imap.port || null,
            preset.imap.secure ? 1 : 0,
            preset.smtp.secure ? 1 : 0,
            preset.defaultDailyLimit,
            preset.defaultHourlyLimit,
            today,
            currentHour,
        ]
    );

    return getAuthorizedAccount(result.insertId, user);
}

export async function updateManagedAccount(id, user, updatesPayload) {
    const orgId = Number(user.organization_id || 1);
    const existing = await SenderAccount.findById(id, orgId);
    if (!existing) return null;
    if (!canManageAccount(existing, user)) {
        throw Object.assign(new Error("Forbidden: You do not have permission to modify this email account"), { status: 403 });
    }

    const updates = {};
    if (updatesPayload.name !== undefined) updates.name = updatesPayload.name;
    if (updatesPayload.email !== undefined) updates.email = String(updatesPayload.email).toLowerCase().trim();
    if (updatesPayload.replyTo !== undefined) updates.reply_to = updatesPayload.replyTo;
    if (updatesPayload.host !== undefined) updates.host = updatesPayload.host;
    if (updatesPayload.port !== undefined) updates.port = Number(updatesPayload.port);
    if (updatesPayload.username !== undefined) updates.username = updatesPayload.username;
    if (updatesPayload.password) updates.password = updatesPayload.password;
    if (updatesPayload.secure !== undefined) updates.secure = updatesPayload.secure ? 1 : 0;
    if (updatesPayload.dailyLimit !== undefined) updates.daily_limit = Number(updatesPayload.dailyLimit);
    if (updatesPayload.hourlyLimit !== undefined) updates.hourly_limit = Number(updatesPayload.hourlyLimit);
    if (updatesPayload.status !== undefined) updates.status = updatesPayload.status;
    if (updatesPayload.provider !== undefined) updates.provider = emailProviderService.normalizeProvider(updatesPayload.provider);

    await SenderAccount.updateById(id, updates, orgId);
    smtpConnectionService.evictTransporterCache(id);

    if (updatesPayload.isDefault === true) {
        await setDefaultAccount(id, user);
    }

    return getAuthorizedAccount(id, user);
}

export async function setDefaultAccount(id, user) {
    const orgId = Number(user.organization_id || 1);
    const existing = await SenderAccount.findById(id, orgId);
    if (!existing) return null;
    if (!canManageAccount(existing, user)) {
        throw Object.assign(new Error("Forbidden: You cannot set default for this email account"), { status: 403 });
    }

    if (existing.scope === "user") {
        await execute(
            `UPDATE ${table} SET is_default = 0 WHERE organization_id = ? AND scope = 'user' AND user_id = ?`,
            [orgId, Number(existing.user_id)]
        );
    } else {
        await execute(
            `UPDATE ${table} SET is_default = 0 WHERE organization_id = ? AND scope = 'organization'`,
            [orgId]
        );
    }

    await execute(`UPDATE ${table} SET is_default = 1 WHERE id = ?`, [Number(id)]);
    return getAuthorizedAccount(id, user);
}

export async function disconnectAccount(id, user) {
    const orgId = Number(user.organization_id || 1);
    const existing = await SenderAccount.findById(id, orgId);
    if (!existing) return null;
    if (!canManageAccount(existing, user)) {
        throw Object.assign(new Error("Forbidden: You cannot disconnect this email account"), { status: 403 });
    }

    await execute(
        `UPDATE ${table}
         SET status = 'disconnected', is_default = 0, password_encrypted = '',
             oauth_access_token_encrypted = NULL, oauth_refresh_token_encrypted = NULL,
             oauth_expires_at = NULL, disconnected_at = NOW()
         WHERE id = ? AND organization_id = ?`,
        [Number(id), orgId]
    );
    await clearSelectedSender(orgId, Number(id));
    smtpConnectionService.evictTransporterCache(id);
    return getAuthorizedAccount(id, user);
}

export async function deleteManagedAccount(id, user) {
    const orgId = Number(user.organization_id || 1);
    const existing = await SenderAccount.findById(id, orgId);
    if (!existing) return false;
    if (!canManageAccount(existing, user)) {
        throw Object.assign(new Error("Forbidden: You cannot delete this email account"), { status: 403 });
    }
    await clearSelectedSender(orgId, Number(id));
    smtpConnectionService.evictTransporterCache(id);
    return SenderAccount.deleteById(id, orgId);
}

export async function getOrgEmailPolicy(orgId) {
    const rows = await query("SELECT settings FROM organizations WHERE id = ? LIMIT 1", [Number(orgId)]);
    let settings = rows[0]?.settings || {};
    if (typeof settings === "string") {
        try {
            settings = JSON.parse(settings);
        } catch {
            settings = {};
        }
    }
    const emailPolicy = settings?.email_policy || {};
    return {
        allowGlobalSmtpFallback: emailPolicy.allow_global_smtp_fallback !== undefined ? Boolean(emailPolicy.allow_global_smtp_fallback) : true,
        defaultSenderPriority: emailPolicy.default_sender_priority || "user_then_org",
        rotationEnabled: Boolean(emailPolicy.rotation_enabled),
        selectedSenderAccountId: emailPolicy.selected_sender_account_id ? Number(emailPolicy.selected_sender_account_id) : null,
        selectedSenderByUser: emailPolicy.selected_sender_by_user && typeof emailPolicy.selected_sender_by_user === "object"
            ? emailPolicy.selected_sender_by_user
            : {},
    };
}

export async function getSelectedSenderId(orgId, userId = null) {
    const policy = await getOrgEmailPolicy(orgId);
    if (userId && policy.selectedSenderByUser?.[String(userId)]) {
        return Number(policy.selectedSenderByUser[String(userId)]);
    }
    return policy.selectedSenderAccountId || null;
}

export async function getSelectedSender(user) {
    const orgId = Number(user?.organization_id || 1);
    const selectedId = await getSelectedSenderId(orgId, user?.id);
    if (!selectedId) {
        return {
            selectedSenderAccountId: null,
            account: null,
            available: false,
            error: null,
        };
    }
    const raw = await SenderAccount.findById(selectedId, orgId);
    if (!raw || !canAccessAccount(raw, user)) {
        return {
            selectedSenderAccountId: selectedId,
            account: null,
            available: false,
            error: "Previously selected email account is no longer available. Please select an active account.",
        };
    }
    const sanitized = sanitizeSafe(raw);
    if (raw.status !== "active") {
        return {
            selectedSenderAccountId: selectedId,
            account: sanitized,
            available: false,
            error: `Selected email account (${raw.email}) is ${raw.status}. Please reconnect or select another active account.`,
        };
    }
    return {
        selectedSenderAccountId: raw.id,
        account: sanitized,
        available: true,
        error: null,
    };
}

export async function clearSelectedSender(orgId, accountId = null, userId = null) {
    const rows = await query("SELECT settings FROM organizations WHERE id = ? LIMIT 1", [Number(orgId)]);
    let settings = rows[0]?.settings || {};
    if (typeof settings === "string") {
        try {
            settings = JSON.parse(settings);
        } catch {
            settings = {};
        }
    }
    const currentPolicy = settings?.email_policy || {};
    const byUser = currentPolicy.selected_sender_by_user && typeof currentPolicy.selected_sender_by_user === "object"
        ? { ...currentPolicy.selected_sender_by_user }
        : {};
    let changed = false;

    if (accountId === null && userId !== null) {
        if (currentPolicy.selected_sender_account_id) {
            delete currentPolicy.selected_sender_account_id;
            changed = true;
        }
        if (byUser[String(userId)]) {
            delete byUser[String(userId)];
            changed = true;
        }
    } else if (accountId !== null) {
        const targetId = Number(accountId);
        if (Number(currentPolicy.selected_sender_account_id) === targetId) {
            delete currentPolicy.selected_sender_account_id;
            changed = true;
        }
        for (const [uid, selId] of Object.entries(byUser)) {
            if (Number(selId) === targetId) {
                delete byUser[uid];
                changed = true;
            }
        }
    }

    if (!changed) return;
    const nextPolicy = { ...currentPolicy, selected_sender_by_user: byUser };
    const nextSettings = { ...(settings || {}), email_policy: nextPolicy };
    await execute("UPDATE organizations SET settings = ? WHERE id = ?", [JSON.stringify(nextSettings), Number(orgId)]);
}

export async function selectSenderAccount(accountId, user) {
    const orgId = Number(user?.organization_id || 1);
    if (accountId === null || accountId === undefined || accountId === "") {
        await clearSelectedSender(orgId, null, user?.id ?? null);
        return {
            selectedSenderAccountId: null,
            account: null,
            available: false,
            error: null,
        };
    }
    const id = Number(accountId);
    if (!Number.isFinite(id) || id <= 0) {
        throw Object.assign(new Error("Valid senderAccountId is required"), { status: 400 });
    }
    const existing = await SenderAccount.findById(id, orgId);
    if (!existing) {
        throw Object.assign(new Error("Email account not found in this organization"), { status: 404 });
    }
    if (!canAccessAccount(existing, user)) {
        throw Object.assign(new Error("Forbidden: You do not have permission to select this email account"), { status: 403 });
    }
    if (existing.status !== "active") {
        throw Object.assign(new Error(`Cannot select ${existing.status} email account (${existing.email}). Only active accounts can be selected.`), { status: 400 });
    }

    const rows = await query("SELECT settings FROM organizations WHERE id = ? LIMIT 1", [orgId]);
    let settings = rows[0]?.settings || {};
    if (typeof settings === "string") {
        try {
            settings = JSON.parse(settings);
        } catch {
            settings = {};
        }
    }
    const currentPolicy = settings?.email_policy || {};
    const byUser = currentPolicy.selected_sender_by_user && typeof currentPolicy.selected_sender_by_user === "object"
        ? { ...currentPolicy.selected_sender_by_user }
        : {};

    const nextPolicy = { ...currentPolicy };
    if (existing.scope === "user") {
        byUser[String(user.id)] = id;
        nextPolicy.selected_sender_by_user = byUser;
    } else {
        delete byUser[String(user.id)];
        nextPolicy.selected_sender_account_id = id;
        nextPolicy.selected_sender_by_user = byUser;
    }

    const nextSettings = { ...(settings || {}), email_policy: nextPolicy };
    await execute("UPDATE organizations SET settings = ? WHERE id = ?", [JSON.stringify(nextSettings), orgId]);
    return {
        selectedSenderAccountId: existing.id,
        account: sanitizeSafe(existing),
        available: true,
        error: null,
    };
}

export async function updateOrgEmailPolicy(orgId, policyUpdates) {
    const rows = await query("SELECT settings FROM organizations WHERE id = ? LIMIT 1", [Number(orgId)]);
    let settings = rows[0]?.settings || {};
    if (typeof settings === "string") {
        try {
            settings = JSON.parse(settings);
        } catch {
            settings = {};
        }
    }
    const current = settings?.email_policy || {};
    const nextPolicy = {
        ...current,
        ...(policyUpdates.allowGlobalSmtpFallback !== undefined ? { allow_global_smtp_fallback: Boolean(policyUpdates.allowGlobalSmtpFallback) } : {}),
        ...(policyUpdates.defaultSenderPriority ? { default_sender_priority: String(policyUpdates.defaultSenderPriority) } : {}),
        ...(policyUpdates.rotationEnabled !== undefined ? { rotation_enabled: Boolean(policyUpdates.rotationEnabled) } : {}),
    };
    const nextSettings = { ...(settings || {}), email_policy: nextPolicy };
    await execute("UPDATE organizations SET settings = ? WHERE id = ?", [JSON.stringify(nextSettings), Number(orgId)]);
    return getOrgEmailPolicy(orgId);
}

export const emailAccountService = {
    canAccessAccount,
    canManageAccount,
    listAccessibleAccounts,
    getAuthorizedAccount,
    createSmtpAccount,
    upsertOAuthAccount,
    updateManagedAccount,
    setDefaultAccount,
    disconnectAccount,
    deleteManagedAccount,
    getOrgEmailPolicy,
    updateOrgEmailPolicy,
    getSelectedSenderId,
    getSelectedSender,
    selectSenderAccount,
};
