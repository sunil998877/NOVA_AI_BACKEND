import dotenv from "dotenv";
dotenv.config({ quiet: true });

const parseOrigins = (value) => {
    const defaultOrigins = [
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "https://salmon-spoonbill-632915.hostingersite.com",
    ];
    const cleaned = String(value || "").replace(/^["']|["']$/g, "");
    const parsed = cleaned
        .split(",")
        .map((origin) => origin.trim().replace(/\/$/, ""))
        .filter(Boolean);
    return [...new Set([...defaultOrigins, ...parsed])];
};

const parseList = (value) =>
    String(value || "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);

const googleClientIds = [
    ...new Set([
        ...parseList(process.env.GOOGLE_CLIENT_ID),
        ...parseList(process.env.GOOGLE_CLIENT_ID_ALT),
    ]),
];

const parseMysqlConfig = () => {
    const rawUrl =
        process.env.MYSQL_PUBLIC_URL ||
        process.env.MYSQL_URL ||
        process.env.DATABASE_URL ||
        (process.env.MYSQL_HOST?.startsWith("mysql://") ? process.env.MYSQL_HOST : null);

    if (rawUrl) {
        try {
            const parsed = new URL(rawUrl);
            return {
                host: parsed.hostname,
                port: Number(parsed.port || 3306),
                user: decodeURIComponent(parsed.username || "root"),
                password: decodeURIComponent(parsed.password || ""),
                database: parsed.pathname.replace(/^\//, "") || "railway",
            };
        } catch (e) {
            console.warn("[env] Failed to parse MySQL connection URL:", e.message);
        }
    }

    let rawHost = process.env.MYSQL_HOST || process.env.MYSQLHOST || "127.0.0.1";
    rawHost = rawHost.replace(/^mysql:\/\//i, "").replace(/^https?:\/\//i, "").trim();
    if (rawHost.includes(":")) {
        const [h, p] = rawHost.split(":");
        return {
            host: h,
            port: Number(process.env.MYSQL_PORT || process.env.MYSQLPORT || p || 3306),
            user: process.env.MYSQL_USER || process.env.MYSQLUSER || "root",
            password: process.env.MYSQL_PASSWORD || process.env.MYSQLPASSWORD || "",
            database: process.env.MYSQL_DATABASE || process.env.MYSQLDATABASE || "nova_ai",
        };
    }

    return {
        host: rawHost,
        port: Number(process.env.MYSQL_PORT || process.env.MYSQLPORT || 3306),
        user: process.env.MYSQL_USER || process.env.MYSQLUSER || "root",
        password: process.env.MYSQL_PASSWORD || process.env.MYSQLPASSWORD || "",
        database: process.env.MYSQL_DATABASE || process.env.MYSQLDATABASE || "nova_ai",
    };
};

export function resolveRedisConfig(source = process.env) {
    const pick = (key) => String(source[key] || "").trim();
    const publicUrl = pick("REDIS_PUBLIC_URL");
    const rawUrl = pick("REDIS_URL");
    const hostEnv = pick("REDIS_HOST") || pick("REDISHOST");
    const isInternal = (value) => {
        const text = String(value || "");
        if (/\.railway\.internal(?:[:/]|$)/i.test(text)) return true;
        try {
            return /\.railway\.internal$/i.test(new URL(text).hostname);
        } catch {
            return /\.railway\.internal$/i.test(text);
        }
    };
    const onRailway = Boolean(source.RAILWAY_ENVIRONMENT || source.RAILWAY_PROJECT_ID);
    const localMachine = !onRailway;

    const parseUrl = (value) => {
        try {
            const parsed = new URL(value);
            return {
                url: value,
                host: parsed.hostname,
                port: Number(parsed.port || 6379),
                username: decodeURIComponent(parsed.username || ""),
                password: decodeURIComponent(parsed.password || ""),
                tls: parsed.protocol === "rediss:",
            };
        } catch {
            return null;
        }
    };

    if (localMachine && rawUrl && !isInternal(rawUrl) && !isInternal(hostEnv)) {
        const local = parseUrl(rawUrl);
        if (local) {
            return {
                ...local,
                username: "",
                password: "",
                url: `redis://${local.host}:${local.port}`,
            };
        }
    }

    if (localMachine && publicUrl && !isInternal(publicUrl)) {
        const pub = parseUrl(publicUrl);
        if (pub) return pub;
    }

    if (rawUrl && !isInternal(rawUrl) && !isInternal(hostEnv)) {
        const fromUrl = parseUrl(rawUrl);
        if (fromUrl) return fromUrl;
    }

    if (hostEnv && !isInternal(hostEnv)) {
        const port = Number(pick("REDIS_PORT") || pick("REDISPORT") || 6379);
        const username = pick("REDIS_USER") || pick("REDISUSER") || "";
        const password = pick("REDIS_PASSWORD") || pick("REDISPASSWORD") || "";
        const auth = username || password
            ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
            : "";
        return {
            host: hostEnv,
            port,
            username,
            password,
            tls: false,
            url: `redis://${auth}${hostEnv}:${port}`,
        };
    }

    if (localMachine && (isInternal(rawUrl) || isInternal(hostEnv) || isInternal(publicUrl))) {
        return {
            host: "127.0.0.1",
            port: 6379,
            username: "",
            password: "",
            tls: false,
            url: "redis://127.0.0.1:6379",
            fallbackFromInternal: true,
        };
    }

    return {
        host: "",
        port: 6379,
        username: "",
        password: "",
        tls: false,
        url: "",
    };
}

const redisConfig = resolveRedisConfig();

export const env = {
    port: Number(process.env.PORT || 3000),
    nodeEnv: process.env.NODE_ENV || "development",
    trustProxy:
        process.env.TRUST_PROXY !== undefined && String(process.env.TRUST_PROXY).trim() !== ""
            ? (String(process.env.TRUST_PROXY).toLowerCase() === "false"
                ? false
                : (Number.isInteger(Number(process.env.TRUST_PROXY)) ? Number(process.env.TRUST_PROXY) : 1))
            : ((process.env.NODE_ENV === "production" || Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT)) ? 1 : false),
    mysql: parseMysqlConfig(),
    jwtSecret: process.env.JWT_SECRET || "NOVA_AI_JWT_SECRET_9f7K2mP4xL8vQ6sR3tY5nW1aZ0cD8eF7",
    jwtExpiresIn: process.env.JWT_EXPIRES_IN || "7d",
    allowedOrigins: parseOrigins(process.env.ALLOWED_ORIGINS),
    googleClientId: googleClientIds[0] || "",
    googleClientIds,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiAssistantId: process.env.OPENAI_ASSISTANT_ID || "",
    openai: {
        apiKey: process.env.OPENAI_API_KEY || "",
        model: String(process.env.OPENAI_MODEL || process.env.ASE_EMAIL_MODEL || "gpt-6.2-sol").trim(),
        scoringModel: String(process.env.OPENAI_SCORING_MODEL || "gpt-6-luna").trim(),
        researchModel: String(process.env.ASE_RESEARCH_MODEL || process.env.OPENAI_MODEL || "gpt-6.2-sol").trim(),
    },
    tavily: {
        apiKey: String(process.env.TAVILY_API_KEY || "").trim(),
        enabled: process.env.TAVILY_ENABLED !== "false",
        timeoutMs: Number(process.env.TAVILY_TIMEOUT_MS || 15000),
        maxRetries: Number(process.env.TAVILY_MAX_RETRIES || 2),
    },
    recaptchaSecret: process.env.RECAPTCHA_SECRET_KEY || "",
    recaptchaSiteKey:
        process.env.RECAPTCHA_SITE_KEY ||
        process.env.REACT_APP_RECAPTCHA_SITE_KEY ||
        "",
    n8nUser: process.env.N8N_USER || "",
    n8nPassword: process.env.N8N_PASSWORD || "",
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 15_000),
    openaiTimeoutMs: Number(process.env.OPENAI_TIMEOUT_MS || 45_000),
    n8nWebhookUrl: process.env.N8N_WEBHOOK_URL || process.env.N8N_MAIN_WEBHOOK || "",
    n8nWebhookMethod: process.env.N8N_WEBHOOK_METHOD || "POST",
    n8nMainWebhook: process.env.N8N_MAIN_WEBHOOK || process.env.N8N_WEBHOOK_URL || "",
    n8nFollowupWebhooks: {
        send_followup_1: process.env.N8N_FOLLOWUP_1_WEBHOOK || "",
        send_followup_2: process.env.N8N_FOLLOWUP_2_WEBHOOK || "",
        send_followup_3: process.env.N8N_FOLLOWUP_3_WEBHOOK || "",
        send_followup_4: process.env.N8N_FOLLOWUP_4_WEBHOOK || "",
    },
    smtp: {
        host: process.env.SMTP_HOST || "smtp.hostinger.com",
        port: Number(process.env.SMTP_PORT || 587),
        user: process.env.SMTP_USER || "",
        pass: process.env.SMTP_PASS || "",
        from: (process.env.EMAIL_FROM || process.env.SMTP_USER || "").replace(/^["']|["']$/g, ""),
    },
    resend: {
        apiKey: String(process.env.RESEND_API_KEY || "").trim(),
        from: String(process.env.RESEND_FROM || process.env.EMAIL_FROM || process.env.SMTP_USER || "").replace(/^["']|["']$/g, "").trim(),
    },
    imap: {
        host: process.env.IMAP_HOST || (process.env.SMTP_HOST ? process.env.SMTP_HOST.replace(/^smtp\./i, "imap.") : "imap.hostinger.com"),
        port: Number(process.env.IMAP_PORT || 993),
        secure: process.env.IMAP_SECURE !== "false",
        user: process.env.IMAP_USER || process.env.SMTP_USER || "nova@evokeaisolutions.com",
        pass: process.env.IMAP_PASS || process.env.SMTP_PASS || "Nova@1200",
        enabled: process.env.IMAP_ENABLED !== "false",
    },
    novaSenderEmail: (process.env.NOVA_SENDER_EMAIL || "nova@yourdomain.com").replace(/^["']|["']$/g, "").trim(),
    novaSenderName: (process.env.NOVA_SENDER_NAME || "NOVA AI").replace(/^["']|["']$/g, "").trim(),
    frontendUrl: String(process.env.FRONTEND_URL || "http://localhost:5173")
        .split("||")[0]
        .split(",")[0]
        .trim()
        .replace(/\/$/, ""),
    publicApiUrl: (process.env.PUBLIC_API_URL || "").replace(/\/$/, ""),
    youtubeApiKey: (process.env.YOUTUBE_API_KEY || "").trim(),
    instagramApiKey: (process.env.INSTAGRAM_API_KEY || process.env.RAPIDAPI_KEY || "").trim(),
    twitterBearerToken: (process.env.TWITTER_BEARER_TOKEN || "").trim(),
    leadsApiKey: (process.env.LEADS_API_KEY || "ase-lead-key-nova-2026").trim(),
    leadsApiUserId: (process.env.LEADS_API_USER_ID || "1").trim(),
    leadsApiOrgId: Number(process.env.LEADS_API_ORG_ID || 1),
    aseMlUrl: (process.env.ASE_ML_URL || "http://127.0.0.1:8091").trim(),
    prospectingUrl: (process.env.PROSPECTING_SERVICE_URL || "http://127.0.0.1:8092").trim(),
    prospectingServiceSecret: (process.env.PROSPECTING_SERVICE_SECRET || "").trim(),
    sellbird: {
        enabled: String(process.env.SELLBIRD_ENABLED || "").toLowerCase() === "true",
        managed: String(process.env.SELLBIRD_MANAGED || "true").toLowerCase() !== "false",
        url: (process.env.SELLBIRD_SERVICE_URL || "http://127.0.0.1:8093").trim().replace(/\/$/, ""),
        serviceSecret: (process.env.SELLBIRD_SERVICE_SECRET || "").trim(),
        useForAi: String(process.env.SELLBIRD_USE_FOR_AI || "true").toLowerCase() !== "false",
        useForWriter: String(process.env.SELLBIRD_USE_FOR_WRITER || "false").toLowerCase() === "true",
        useForResearch: String(process.env.SELLBIRD_USE_FOR_RESEARCH || "true").toLowerCase() !== "false",
        useForGate: String(process.env.SELLBIRD_USE_FOR_GATE || "true").toLowerCase() !== "false",
        fallbackToNova: String(process.env.SELLBIRD_FALLBACK_TO_NOVA || "true").toLowerCase() !== "false",
        timeoutMs: Number(process.env.SELLBIRD_TIMEOUT_MS || 90_000),
    },
    redis: redisConfig,
    redisUrl: redisConfig.url || "",
    queueRole: String(process.env.ASE_QUEUE_ROLE || "all").toLowerCase(),
    bypassTimingGates: String(process.env.ASE_BYPASS_TIMING_GATES || "").toLowerCase() === "true",
    calendar: {
        provider: String(process.env.CALENDAR_PROVIDER || "none").toLowerCase(),
        defaultCalendarId: (process.env.GOOGLE_CALENDAR_DEFAULT_ID || "").trim(),
        clientId: process.env.GOOGLE_CALENDAR_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || "",
        clientSecret: process.env.GOOGLE_CALENDAR_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || "",
        refreshToken: process.env.GOOGLE_CALENDAR_REFRESH_TOKEN || "",
        serviceAccountKey: process.env.GOOGLE_CALENDAR_SERVICE_ACCOUNT_KEY || "",
        impersonateRep: String(process.env.GOOGLE_CALENDAR_IMPERSONATE_REP || "false").toLowerCase() === "true",
        sendUpdates: process.env.GOOGLE_CALENDAR_SEND_UPDATES || "all",
        defaultDurationMinutes: Number(process.env.MEETING_DEFAULT_DURATION_MINUTES || 30),
    },
};

if (env.nodeEnv === "production") {
    const missing = [];
    if (!env.jwtSecret || env.jwtSecret.length < 32) missing.push("JWT_SECRET (minimum 32 characters)");
    if (!env.mysql.password) missing.push("MYSQL_PASSWORD");
    if (!process.env.ALLOWED_ORIGINS) missing.push("ALLOWED_ORIGINS");
    if (!process.env.LEADS_API_KEY || env.leadsApiKey === "ase-lead-key-nova-2026") missing.push("LEADS_API_KEY");
    if (!process.env.PUBLIC_API_URL) missing.push("PUBLIC_API_URL");

    if (missing.length > 0) {
        console.warn(`[env] Insecure or missing production configuration: ${missing.join(", ")}`);
    }
}
