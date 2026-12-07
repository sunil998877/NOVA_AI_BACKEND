import nodemailer from "nodemailer";
import { decryptSecret, encryptSecret } from "./secretCipher.js";
import { emailProviderService, getOAuthConfig } from "./emailProvider.service.js";
import { SenderAccount } from "../../models/sender-account.model.js";
import { execute } from "../../config/db.js";
import { toMysqlDateTime } from "../../utils/datetime.js";

const transporterCache = new Map();

function buildCacheKey(account) {
    const version = account.updatedAt ? new Date(account.updatedAt).getTime() : 0;
    return `${account.id || 0}_${account.host}_${account.port}_${account.username}_${account.auth_type || "smtp"}_${version}`;
}

export function evictTransporterCache(accountId) {
    const prefix = `${Number(accountId)}_`;
    for (const [key, transporter] of transporterCache.entries()) {
        if (key.startsWith(prefix)) {
            try {
                transporter.close();
            } catch (_) {}
            transporterCache.delete(key);
        }
    }
}

export function classifySmtpError(error) {
    const msg = String(error?.message || "").toLowerCase();
    const code = error?.responseCode || error?.code || 0;

    if (code >= 500 && code < 600) {
        return { retryable: false, permanent: true };
    }
    if (msg.includes("invalid login") || msg.includes("authentication failed") || msg.includes("username and password not accepted")) {
        return { retryable: false, permanent: true };
    }
    if (msg.includes("invalid mailbox") || msg.includes("does not exist") || msg.includes("recipient rejected")) {
        return { retryable: false, permanent: true };
    }
    if (msg.includes("timeout") || msg.includes("etimedout") || msg.includes("econnreset") || msg.includes("econnrefused")) {
        return { retryable: true, permanent: false, ambiguous: msg.includes("greeting") || msg.includes("socket") };
    }
    if (code >= 400 && code < 500) {
        return { retryable: true, permanent: false };
    }
    return { retryable: true, permanent: false };
}

export async function resolveAuthOptions(account, forceRefresh = false) {
    if (account.auth_type === "oauth2") {
        const cfg = getOAuthConfig(account.provider);
        let accessToken = decryptSecret(account.oauth_access_token_encrypted);
        const refreshToken = decryptSecret(account.oauth_refresh_token_encrypted);
        const expiresAt = account.oauth_expires_at ? new Date(account.oauth_expires_at).getTime() : 0;
        const ttlMs = expiresAt ? expiresAt - Date.now() : 0;
        const needsRefresh = forceRefresh || !accessToken || !expiresAt || ttlMs < 120_000 || ttlMs > 75 * 60 * 1000;

        if (needsRefresh && refreshToken && cfg.configured) {
            const refreshed = await emailProviderService.refreshOAuthAccessToken(account.provider, refreshToken);
            accessToken = refreshed.accessToken;
            if (account.id > 0) {
                await SenderAccount.updateById(account.id, {
                    oauth_access_token_encrypted: encryptSecret(accessToken),
                    oauth_expires_at: toMysqlDateTime(refreshed.expiresAt),
                }).catch(() => {});
            }
        }

        return {
            type: "OAuth2",
            user: account.username || account.email,
            clientId: cfg.clientId || undefined,
            clientSecret: cfg.clientSecret || undefined,
            refreshToken: refreshToken || undefined,
            accessToken: accessToken || undefined,
        };
    }

    return {
        user: account.username,
        pass: decryptSecret(account.password_encrypted),
    };
}

export async function buildTransportConfig(account, plainPasswordOverride = null, forceRefresh = false) {
    const auth = plainPasswordOverride !== null
        ? { user: account.username, pass: plainPasswordOverride }
        : await resolveAuthOptions(account, forceRefresh);

    return {
        host: account.host,
        port: Number(account.port || 587),
        secure: Boolean(account.secure),
        family: 4,
        auth,
        tls: {
            rejectUnauthorized: false,
            ciphers: account.tls_ciphers || undefined,
        },
        connectionTimeout: 15_000,
        greetingTimeout: 12_000,
        socketTimeout: 20_000,
    };
}

export async function createFreshTransporter(account, forceRefresh = false) {
    const baseConfig = await buildTransportConfig(account, null, forceRefresh);
    return nodemailer.createTransport(baseConfig);
}

export async function getTransporterForAccount(account) {
    if (account?.auth_type === "oauth2") {
        return createFreshTransporter(account);
    }

    const cacheKey = buildCacheKey(account);
    if (transporterCache.has(cacheKey)) {
        return transporterCache.get(cacheKey);
    }

    const baseConfig = await buildTransportConfig(account);
    const transporter = nodemailer.createTransport({
        ...baseConfig,
        pool: true,
        maxConnections: 3,
        maxMessages: 50,
    });

    transporterCache.set(cacheKey, transporter);
    return transporter;
}

async function verifyResendApiKey(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key) return { ok: false, error: "Resend API key is required" };
    try {
        const res = await fetch("https://api.resend.com/domains", {
            headers: { Authorization: `Bearer ${key}` },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
            return { ok: false, error: data?.message || `Resend verification failed (${res.status})` };
        }
        return { ok: true, message: "Resend API connection verified successfully" };
    } catch (err) {
        return { ok: false, error: err.message || "Failed to verify Resend API connection" };
    }
}

export async function testUnsavedSmtpConnection({ host, port, username, password, secure, tlsCiphers }) {
    if (String(host || "").trim().toLowerCase() === "smtp.resend.com") {
        return verifyResendApiKey(password);
    }
    const portNum = Number(port) || 587;
    const isSecure = portNum === 465 ? true : (portNum === 587 ? false : (secure !== undefined ? Boolean(secure) : false));
    const config = await buildTransportConfig(
        {
            host: String(host || "").trim(),
            port: portNum,
            username: String(username || "").trim(),
            secure: isSecure,
            tls_ciphers: tlsCiphers || null,
            auth_type: "smtp",
        },
        String(password || "")
    );

    let transporter = nodemailer.createTransport(config);
    try {
        try {
            await transporter.verify();
        } catch (firstErr) {
            const msg = String(firstErr?.message || "").toLowerCase();
            const isTimeout = msg.includes("timeout") || msg.includes("etimedout") || msg.includes("greeting");
            if (!isTimeout || portNum !== 587) throw firstErr;
            try { transporter.close(); } catch (_) {}
            const fallbackConfig = await buildTransportConfig(
                {
                    host: String(host || "").trim(),
                    port: 465,
                    username: String(username || "").trim(),
                    secure: true,
                    tls_ciphers: tlsCiphers || null,
                    auth_type: "smtp",
                },
                String(password || "")
            );
            transporter = nodemailer.createTransport(fallbackConfig);
            await transporter.verify();
        }
        return { ok: true, message: "SMTP connection verified successfully" };
    } catch (err) {
        return { ok: false, error: err.message || "Failed to verify SMTP connection" };
    } finally {
        try {
            transporter.close();
        } catch (_) {}
    }
}

export async function verifySavedAccountConnection(id, orgId = null) {
    const account = await SenderAccount.findById(id, orgId);
    if (!account) {
        return { ok: false, error: "Email account not found" };
    }
    if (account.status === "disconnected") {
        return { ok: false, error: "Email account is disconnected. Reconnect before verifying." };
    }

    if (String(account.host || "").trim().toLowerCase() === "smtp.resend.com") {
        const auth = await resolveAuthOptions(account);
        const check = await verifyResendApiKey(auth?.pass);
        if (check.ok) {
            await execute(
                "UPDATE sender_accounts SET verified_at = NOW(), status = 'active', last_error = NULL WHERE id = ?",
                [Number(account.id)]
            );
            evictTransporterCache(account.id);
            return { ok: true, message: check.message };
        }
        await execute(
            "UPDATE sender_accounts SET status = 'error', last_error = ? WHERE id = ?",
            [String(check.error || "Verification failed").slice(0, 500), Number(account.id)]
        );
        return check;
    }

    let transporter;
    try {
        const config = await buildTransportConfig(account);
        transporter = nodemailer.createTransport(config);
        try {
            await transporter.verify();
        } catch (firstErr) {
            const msg = String(firstErr?.message || "").toLowerCase();
            const isTimeout = msg.includes("timeout") || msg.includes("etimedout") || msg.includes("greeting");
            if (!isTimeout) throw firstErr;
            try { transporter.close(); } catch (_) {}
            const retryAccount = account.auth_type !== "oauth2" && Number(account.port || 587) === 587
                ? { ...account, port: 465, secure: true }
                : account;
            const retryConfig = await buildTransportConfig(retryAccount, null, account.auth_type === "oauth2");
            transporter = nodemailer.createTransport(retryConfig);
            try {
                await transporter.verify();
            } catch (secondErr) {
                if (account.auth_type === "oauth2" && account.provider === "gmail") {
                    const oauth = await resolveAuthOptions(account, true);
                    const gRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
                        headers: { Authorization: `Bearer ${oauth?.accessToken}` },
                    });
                    if (!gRes.ok) throw secondErr;
                } else {
                    throw secondErr;
                }
            }
        }
        await execute(
            "UPDATE sender_accounts SET verified_at = NOW(), status = 'active', last_error = NULL WHERE id = ?",
            [Number(account.id)]
        );
        evictTransporterCache(account.id);
        return { ok: true, message: "Email connection verified successfully" };
    } catch (err) {
        const errorMsg = err.message || "Failed to verify email connection";
        await execute(
            "UPDATE sender_accounts SET status = 'error', last_error = ? WHERE id = ?",
            [errorMsg.slice(0, 500), Number(account.id)]
        );
        return { ok: false, error: errorMsg };
    } finally {
        if (transporter) {
            try {
                transporter.close();
            } catch (_) {}
        }
    }
}

export const smtpConnectionService = {
    resolveAuthOptions,
    createFreshTransporter,
    getTransporterForAccount,
    evictTransporterCache,
    classifySmtpError,
    testUnsavedSmtpConnection,
    verifySavedAccountConnection,
};
