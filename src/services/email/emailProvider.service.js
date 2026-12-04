import { OAuth2Client } from "google-auth-library";
import { env } from "../../config/env.js";
import { fetchWithTimeout } from "../../utils/fetch.js";

export const EMAIL_PROVIDERS = Object.freeze({
    gmail: {
        id: "gmail",
        label: "Gmail",
        authTypes: ["oauth2", "smtp"],
        recommendedAuth: "oauth2",
        smtp: { host: "smtp.gmail.com", port: 465, secure: true },
        imap: { host: "imap.gmail.com", port: 993, secure: true },
        defaultDailyLimit: 500,
        defaultHourlyLimit: 100,
        dnsGuidance: {
            spf: "v=spf1 include:_spf.google.com ~all",
            dkim: "Managed automatically by Google or configured via Google Admin for custom domains.",
            dmarc: "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com",
            notes: "For SMTP password auth on Gmail, enable 2FA and use an App Password instead of your account password.",
        },
    },
    google_workspace: {
        id: "google_workspace",
        label: "Google Workspace",
        authTypes: ["oauth2", "smtp"],
        recommendedAuth: "oauth2",
        smtp: { host: "smtp.gmail.com", port: 465, secure: true },
        imap: { host: "imap.gmail.com", port: 993, secure: true },
        defaultDailyLimit: 1500,
        defaultHourlyLimit: 250,
        dnsGuidance: {
            spf: "v=spf1 include:_spf.google.com ~all",
            dkim: "Generate a 2048-bit DKIM key in Google Workspace Admin Console > Apps > Gmail > Authenticate email.",
            dmarc: "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com",
            notes: "OAuth2 is recommended. If using SMTP, enable SMTP relay or App Passwords.",
        },
    },
    outlook: {
        id: "outlook",
        label: "Microsoft Outlook",
        authTypes: ["oauth2", "smtp"],
        recommendedAuth: "oauth2",
        smtp: { host: "smtp-mail.outlook.com", port: 587, secure: false },
        imap: { host: "outlook.office365.com", port: 993, secure: true },
        defaultDailyLimit: 300,
        defaultHourlyLimit: 60,
        dnsGuidance: {
            spf: "v=spf1 include:spf.protection.outlook.com -all",
            dkim: "Configure CNAME DKIM selectors in Microsoft 365 Defender for custom domains.",
            dmarc: "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com",
            notes: "Microsoft requires OAuth2 or an App Password when MFA is enabled.",
        },
    },
    microsoft_365: {
        id: "microsoft_365",
        label: "Microsoft 365",
        authTypes: ["oauth2", "smtp"],
        recommendedAuth: "oauth2",
        smtp: { host: "smtp.office365.com", port: 587, secure: false },
        imap: { host: "outlook.office365.com", port: 993, secure: true },
        defaultDailyLimit: 1000,
        defaultHourlyLimit: 200,
        dnsGuidance: {
            spf: "v=spf1 include:spf.protection.outlook.com -all",
            dkim: "Enable DKIM signing in Microsoft 365 Defender > Email authentication.",
            dmarc: "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com",
            notes: "Ensure Authenticated SMTP is enabled for the mailbox in Microsoft 365 Admin Center.",
        },
    },
    hostinger: {
        id: "hostinger",
        label: "Hostinger",
        authTypes: ["smtp"],
        recommendedAuth: "smtp",
        smtp: { host: "smtp.hostinger.com", port: 465, secure: true },
        imap: { host: "imap.hostinger.com", port: 993, secure: true },
        defaultDailyLimit: 500,
        defaultHourlyLimit: 100,
        dnsGuidance: {
            spf: "v=spf1 include:_spf.mail.hostinger.com ~all",
            dkim: "Enable DKIM in Hostinger hPanel > Emails > Manage > Email Deliverability.",
            dmarc: "v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com",
            notes: "Use port 465 (SSL/TLS) or 587 (STARTTLS) with your full Hostinger email address as username.",
        },
    },
    zoho: {
        id: "zoho",
        label: "Zoho Mail",
        authTypes: ["smtp"],
        recommendedAuth: "smtp",
        smtp: { host: "smtp.zoho.com", port: 465, secure: true },
        imap: { host: "imap.zoho.com", port: 993, secure: true },
        defaultDailyLimit: 500,
        defaultHourlyLimit: 100,
        dnsGuidance: {
            spf: "v=spf1 include:zoho.com ~all",
            dkim: "Configure DKIM selector in Zoho Mail Admin Console > Domains.",
            dmarc: "v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com",
            notes: "Use an App-Specific Password if 2FA is enabled on your Zoho account.",
        },
    },
    custom: {
        id: "custom",
        label: "Custom SMTP",
        authTypes: ["smtp"],
        recommendedAuth: "smtp",
        smtp: { host: "", port: 587, secure: false },
        imap: { host: "", port: 993, secure: true },
        defaultDailyLimit: 200,
        defaultHourlyLimit: 50,
        dnsGuidance: {
            spf: "v=spf1 include:your-smtp-provider.com ~all",
            dkim: "Add your provider's DKIM TXT/CNAME record to your domain DNS.",
            dmarc: "v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com",
            notes: "Verify port (465 for SSL/TLS, 587 for STARTTLS) and credentials with your mail provider.",
        },
    },
});

export function normalizeProvider(provider) {
    const key = String(provider || "custom").toLowerCase().trim();
    return EMAIL_PROVIDERS[key] ? key : "custom";
}

export function getProviderPreset(provider) {
    return EMAIL_PROVIDERS[normalizeProvider(provider)];
}

export function listProviderPresets() {
    return Object.values(EMAIL_PROVIDERS).map((p) => ({
        ...p,
        oauthConfigured: isOAuthConfiguredForProvider(p.id),
    }));
}

export function isGoogleProvider(provider) {
    const id = normalizeProvider(provider);
    return id === "gmail" || id === "google_workspace";
}

export function isMicrosoftProvider(provider) {
    const id = normalizeProvider(provider);
    return id === "outlook" || id === "microsoft_365";
}

export function getOAuthConfig(provider) {
    const baseApi = String(process.env.PUBLIC_API_URL || process.env.API_BASE_URL || `http://localhost:${env.port || 3001}`).replace(/\/$/, "");
    if (isGoogleProvider(provider)) {
        const clientId = String(process.env.GOOGLE_EMAIL_CLIENT_ID || env.googleClientId || "").trim();
        const clientSecret = String(process.env.GOOGLE_EMAIL_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || "").trim();
        const redirectUri = String(process.env.GOOGLE_EMAIL_REDIRECT_URI || `${baseApi}/api/email-accounts/oauth/google/callback`).trim();
        return { family: "google", clientId, clientSecret, redirectUri, configured: Boolean(clientId && clientSecret) };
    }
    if (isMicrosoftProvider(provider)) {
        const clientId = String(process.env.MICROSOFT_EMAIL_CLIENT_ID || "").trim();
        const clientSecret = String(process.env.MICROSOFT_EMAIL_CLIENT_SECRET || "").trim();
        const redirectUri = String(process.env.MICROSOFT_EMAIL_REDIRECT_URI || `${baseApi}/api/email-accounts/oauth/microsoft/callback`).trim();
        const tenant = String(process.env.MICROSOFT_EMAIL_TENANT || "common").trim();
        return { family: "microsoft", clientId, clientSecret, redirectUri, tenant, configured: Boolean(clientId && clientSecret && redirectUri) };
    }
    return { family: null, configured: false };
}

export function isOAuthConfiguredForProvider(provider) {
    return getOAuthConfig(provider).configured;
}

export function buildOAuthAuthorizationUrl(provider, { state, loginHint = "" } = {}) {
    const cfg = getOAuthConfig(provider);
    if (!cfg.configured) {
        throw Object.assign(new Error(`OAuth is not configured for provider '${provider}'`), { status: 400 });
    }
    if (cfg.family === "google") {
        const client = new OAuth2Client(cfg.clientId, cfg.clientSecret, cfg.redirectUri);
        return client.generateAuthUrl({
            access_type: "offline",
            prompt: "consent",
            scope: [
                "https://mail.google.com/",
                "https://www.googleapis.com/auth/userinfo.email",
                "https://www.googleapis.com/auth/userinfo.profile",
            ],
            state,
            login_hint: loginHint || undefined,
        });
    }
    const params = new URLSearchParams({
        client_id: cfg.clientId,
        response_type: "code",
        redirect_uri: cfg.redirectUri,
        response_mode: "query",
        scope: "openid profile email offline_access https://outlook.office.com/SMTP.Send https://outlook.office.com/User.Read",
        state,
    });
    if (loginHint) params.set("login_hint", loginHint);
    return `https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/authorize?${params.toString()}`;
}

export async function exchangeOAuthCode(provider, code, { redirectUriOverride = null } = {}) {
    const cfg = getOAuthConfig(provider);
    if (!cfg.configured) {
        throw Object.assign(new Error(`OAuth is not configured for provider '${provider}'`), { status: 400 });
    }
    if (cfg.family === "google") {
        const client = new OAuth2Client(cfg.clientId, cfg.clientSecret, redirectUriOverride || cfg.redirectUri);
        const { tokens } = await client.getToken(code);
        client.setCredentials(tokens);
        const infoRes = await fetchWithTimeout("https://www.googleapis.com/oauth2/v2/userinfo", {
            headers: { Authorization: `Bearer ${tokens.access_token}` },
        }, 8000);
        const profile = infoRes.ok ? await infoRes.json() : {};
        return {
            email: String(profile.email || "").toLowerCase().trim(),
            name: String(profile.name || profile.email || "").trim(),
            accessToken: tokens.access_token || "",
            refreshToken: tokens.refresh_token || "",
            expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : new Date(Date.now() + 3600 * 1000),
            scopes: tokens.scope || "https://mail.google.com/",
        };
    }
    const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: cfg.redirectUri,
        grant_type: "authorization_code",
    });
    const tokenRes = await fetchWithTimeout(`https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
    }, 10000);
    const data = await tokenRes.json();
    if (!tokenRes.ok) {
        throw new Error(data.error_description || data.error || "Microsoft OAuth token exchange failed");
    }
    const meRes = await fetchWithTimeout("https://graph.microsoft.com/v1.0/me", {
        headers: { Authorization: `Bearer ${data.access_token}` },
    }, 8000);
    const profile = meRes.ok ? await meRes.json() : {};
    let idClaims = {};
    if (data.id_token && String(data.id_token).includes(".")) {
        try {
            const payloadB64 = String(data.id_token).split(".")[1];
            idClaims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
        } catch {
            idClaims = {};
        }
    }
    const email = String(
        profile.mail || profile.userPrincipalName || idClaims.email || idClaims.preferred_username || ""
    ).toLowerCase().trim();
    return {
        email,
        name: String(profile.displayName || idClaims.name || email).trim(),
        accessToken: data.access_token || "",
        refreshToken: data.refresh_token || "",
        expiresAt: new Date(Date.now() + Number(data.expires_in || 3600) * 1000),
        scopes: data.scope || "SMTP.Send offline_access",
    };
}

export async function refreshOAuthAccessToken(provider, refreshToken) {
    const cfg = getOAuthConfig(provider);
    if (!cfg.configured || !refreshToken) {
        throw new Error("OAuth refresh token or client configuration is missing");
    }
    if (cfg.family === "google") {
        const client = new OAuth2Client(cfg.clientId, cfg.clientSecret, cfg.redirectUri);
        client.setCredentials({ refresh_token: refreshToken });
        const { credentials } = await client.refreshAccessToken();
        return {
            accessToken: credentials.access_token,
            expiresAt: credentials.expiry_date ? new Date(credentials.expiry_date) : new Date(Date.now() + 3600 * 1000),
        };
    }
    const body = new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
    });
    const res = await fetchWithTimeout(`https://login.microsoftonline.com/${cfg.tenant}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
    }, 10000);
    const data = await res.json();
    if (!res.ok) {
        throw new Error(data.error_description || data.error || "Microsoft OAuth refresh failed");
    }
    return {
        accessToken: data.access_token,
        expiresAt: new Date(Date.now() + Number(data.expires_in || 3600) * 1000),
    };
}

export const emailProviderService = {
    listProviderPresets,
    getProviderPreset,
    normalizeProvider,
    isOAuthConfiguredForProvider,
    getOAuthConfig,
    buildOAuthAuthorizationUrl,
    exchangeOAuthCode,
    refreshOAuthAccessToken,
};
