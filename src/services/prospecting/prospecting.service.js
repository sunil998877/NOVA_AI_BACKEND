import crypto from "crypto";
import { env } from "../../config/env.js";
import { query } from "../../config/db.js";
import {
    CompanySignal,
    DiscoveredCompany,
    DiscoveredContact,
    ProspectingCampaign,
    ProspectingImportLog,
    ProspectingJob,
    ProspectingProfile,
    ProspectingProviderConfig,
    ProspectQualification,
    getProspectingOverviewMetrics,
} from "../../models/prospecting.model.js";
import { Suppression } from "../../models/suppression.model.js";
import { LeadIntakeService } from "../leads/leadIntake.service.js";
import { PlivoVoiceAdapter } from "../ase/adapters/plivoVoice.adapter.js";
import { getOrgPlaybook, saveOrgPlaybook } from "../ase/salesPlaybook.service.js";
import { addQueueJob, QUEUE_NAMES } from "../queue/queue.registry.js";
import { JOB_NAMES } from "../queue/queue.constants.js";
import { ensureProspectingService } from "./prospectingServiceProcess.js";
import { isSellbirdB2bAutoOutreachEnabled } from "../sellbird/sellbirdBridge.service.js";

const DEFAULT_PROVIDER_CATALOG = [
    { provider_key: "osm", category: "discovery", label: "OpenStreetMap (Overpass)", requires_secret: false },
    { provider_key: "serper", category: "discovery", label: "Serper Google Search", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "tavily", category: "discovery", label: "Tavily Web Search", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "tinyfish", category: "discovery", label: "TinyFish Web Search", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "dataforseo", category: "discovery", label: "DataForSEO SERP", requires_secret: true, secret_fields: ["login", "password"] },
    { provider_key: "apollo", category: "discovery", label: "Apollo.io B2B Search", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "hunter", category: "enrichment", label: "Hunter.io People & Domain Search", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "reoon", category: "verification", label: "Reoon Email Verifier", requires_secret: true, secret_fields: ["api_key"] },
    { provider_key: "zerobounce", category: "verification", label: "ZeroBounce Email Validation", requires_secret: true, secret_fields: ["api_key"] },
];

function prospectingBaseUrl() {
    return String(env.prospectingUrl || "http://127.0.0.1:8092").replace(/\/$/, "");
}

function serviceHeaders() {
    const headers = { "Content-Type": "application/json" };
    if (env.prospectingServiceSecret) {
        headers["X-Service-Secret"] = env.prospectingServiceSecret;
    }
    return headers;
}

export async function callPythonProspecting(path, payload, { timeoutMs = 120000 } = {}) {
    await ensureProspectingService();
    const res = await fetch(`${prospectingBaseUrl()}${path}`, {
        method: "POST",
        headers: serviceHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.detail || data.error || `Prospecting service error (${res.status})`);
        err.statusCode = res.status;
        throw err;
    }
    return data;
}

export async function getOutreachChannelReadiness(orgId) {
    const senderRows = await query(
        "SELECT COUNT(*) AS c FROM sender_accounts WHERE organization_id = ? AND status = 'active'",
        [Number(orgId)]
    ).catch(() => [{ c: 0 }]);
    const hasEmailAccount = Number(senderRows[0]?.c || 0) > 0 || Boolean(env.smtp?.user && env.smtp?.pass) || Boolean(env.resend?.apiKey);
    const plivo = new PlivoVoiceAdapter();
    const hasVoice = plivo.isConfigured();
    const hasWhatsapp = Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

    return {
        email: {
            configured: hasEmailAccount,
            status: hasEmailAccount ? "CONFIGURED" : "NEEDS_CREDENTIALS",
            missing: hasEmailAccount ? [] : ["Active Sender Account or SMTP/Resend credentials"],
        },
        voice: {
            configured: hasVoice,
            status: hasVoice ? "CONFIGURED" : "NOT_CONFIGURED",
            missing: hasVoice ? [] : plivo.getMissingConfiguration(),
        },
        whatsapp: {
            configured: hasWhatsapp,
            status: hasWhatsapp ? "CONFIGURED" : "NOT_CONFIGURED",
            missing: hasWhatsapp ? [] : ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"],
        },
    };
}

export function validateOutreachConfiguration(outreachConfig = {}, readiness = {}) {
    const channels = outreachConfig.channels || {};
    const sanitized = {
        ...outreachConfig,
        channels: {
            email: {
                enabled: Boolean(channels.email?.enabled && readiness.email?.configured),
                requested: Boolean(channels.email?.enabled),
                status: readiness.email?.configured ? "READY" : "NOT_CONFIGURED",
                daily_limit: Math.max(1, Math.min(Number(channels.email?.daily_limit || outreachConfig.daily_sending_limits?.email || 30), 500)),
            },
            voice: {
                enabled: Boolean(channels.voice?.enabled && readiness.voice?.configured),
                requested: Boolean(channels.voice?.enabled),
                status: readiness.voice?.configured ? "READY" : "NOT_CONFIGURED",
                daily_limit: Math.max(1, Math.min(Number(channels.voice?.daily_limit || outreachConfig.daily_sending_limits?.voice || 20), 200)),
            },
            whatsapp: {
                enabled: Boolean(channels.whatsapp?.enabled && readiness.whatsapp?.configured),
                requested: Boolean(channels.whatsapp?.enabled),
                status: readiness.whatsapp?.configured ? "READY" : "NOT_CONFIGURED",
                daily_limit: Math.max(1, Math.min(Number(channels.whatsapp?.daily_limit || outreachConfig.daily_sending_limits?.whatsapp || 20), 200)),
            },
        },
    };
    return sanitized;
}

export async function getOnboardingState(orgId) {
    const [profile, readiness, providers] = await Promise.all([
        ProspectingProfile.findByOrg(orgId),
        getOutreachChannelReadiness(orgId),
        listProviderConfigs(orgId),
    ]);
    const normalized = profile || {
        organization_id: Number(orgId),
        onboarding_completed: false,
        onboarding_step: 1,
        company_info: {},
        icp_config: {},
        signals_contact_config: {},
        outreach_config: {},
    };
    return {
        profile: normalized,
        onboardingCompleted: Boolean(normalized.onboarding_completed),
        onboardingStep: Number(normalized.onboarding_step || 1),
        channelReadiness: readiness,
        discoveryProviders: providers.filter((p) => p.category === "discovery"),
    };
}

export async function saveOnboardingStep(orgId, userId, stepNumber, body = {}) {
    const step = Number(stepNumber);
    if (![1, 2, 3, 4].includes(step)) {
        const err = new Error("Onboarding step must be between 1 and 4");
        err.statusCode = 400;
        throw err;
    }
    const payload = { onboarding_step: step };
    if (step === 1) payload.company_info = body.company_info || body;
    if (step === 2) payload.icp_config = body.icp_config || body;
    if (step === 3) payload.signals_contact_config = body.signals_contact_config || body;
    if (step === 4) payload.outreach_config = body.outreach_config || body;
    if (body.next_step !== undefined) {
        payload.onboarding_step = Math.max(1, Math.min(Number(body.next_step), 4));
    } else if (body.onboarding_step !== undefined) {
        payload.onboarding_step = Math.max(1, Math.min(Number(body.onboarding_step), 4));
    }
    return saveOnboardingState(orgId, userId, payload);
}

export function validateCompleteOnboarding(profile = {}) {
    const company = profile.company_info || {};
    const icp = profile.icp_config || {};
    const missing = [];
    if (!String(company.company_name || "").trim()) missing.push("Company Name");
    if (!String(company.product_name || "").trim()) missing.push("Product / Service Name");
    if (!Array.isArray(icp.target_industries) || icp.target_industries.length === 0) missing.push("Target Industries");
    if (!Array.isArray(icp.target_titles) || icp.target_titles.length === 0) missing.push("Target Job Titles");
    return missing;
}

const ENV_PROVIDER_PRIORITY = ["serper", "tavily", "apollo", "tinyfish", "dataforseo", "osm"];

function collectEnvProviderSecrets() {
    const out = {};
    if (process.env.SERPER_API_KEY) out.serper = { api_key: process.env.SERPER_API_KEY.trim() };
    if (process.env.TAVILY_API_KEY) out.tavily = { api_key: process.env.TAVILY_API_KEY.trim() };
    if (process.env.TINYFISH_API_KEY) out.tinyfish = { api_key: process.env.TINYFISH_API_KEY.trim() };
    if (process.env.DATAFORSEO_LOGIN && process.env.DATAFORSEO_PASSWORD) {
        out.dataforseo = { login: process.env.DATAFORSEO_LOGIN.trim(), password: process.env.DATAFORSEO_PASSWORD.trim() };
    }
    if (process.env.APOLLO_API_KEY) out.apollo = { api_key: process.env.APOLLO_API_KEY.trim() };
    if (process.env.HUNTER_API_KEY) out.hunter = { api_key: process.env.HUNTER_API_KEY.trim() };
    if (process.env.REOON_API_KEY) out.reoon = { api_key: process.env.REOON_API_KEY.trim() };
    if (process.env.ZEROBOUNCE_API_KEY) out.zerobounce = { api_key: process.env.ZEROBOUNCE_API_KEY.trim() };
    return out;
}

function resolveEffectiveDiscoveryProviders(configured = [], secretsMap = {}) {
    const base = Array.isArray(configured) && configured.length ? [...configured] : ["osm"];
    const envDiscovery = ENV_PROVIDER_PRIORITY.filter((key) => key !== "osm" && secretsMap[key]);
    const combined = [...envDiscovery, ...base];
    return [...new Set(combined)];
}

export async function autoStartOnboardingProspecting(orgId, userId, profile = null, options = {}) {
    let activeProfile = profile || await ProspectingProfile.findByOrg(orgId);
    if (!activeProfile) {
        const err = new Error("Onboarding profile must be saved before starting discovery");
        err.statusCode = 400;
        throw err;
    }
    const nextIcp = options.icp_config
        ? { ...(activeProfile.icp_config || {}), ...options.icp_config }
        : (activeProfile.icp_config || {});
    if (options.save_icp && options.icp_config) {
        const saved = await saveOnboardingState(orgId, userId, { icp_config: nextIcp, sync_playbook: false });
        if (saved?.profile) activeProfile = saved.profile;
    }
    const sigCfg = activeProfile.signals_contact_config || {};
    const requestedProviders = Array.isArray(options.discovery_providers) && options.discovery_providers.length
        ? options.discovery_providers
        : sigCfg.discovery_sources;
    const providers = resolveEffectiveDiscoveryProviders(requestedProviders, collectEnvProviderSecrets());
    const targetCount = Math.max(1, Math.min(Number(options.targetCount || options.target_count || sigCfg.target_companies || 10), 50));
    const minScore = Math.max(0, Math.min(Number(options.minScore ?? options.min_qualification_score ?? sigCfg.min_qualification_score ?? 60), 100));
    const tz = process.env.DEFAULT_CAMPAIGN_TIMEZONE || process.env.ASE_CALLING_TIMEZONE || "Asia/Kolkata";
    const stamp = new Intl.DateTimeFormat("en-IN", {
        timeZone: tz,
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
    }).format(new Date()).replace(/\b(am|pm)\b/gi, (m) => m.toUpperCase());
    const campaign = await createProspectingCampaign(orgId, userId, {
        name: options.name || `Auto Discovery ${stamp} IST`,
        dry_run: options.dry_run === true ? true : false,
        auto_import: options.auto_import === false ? false : true,
        target_count: targetCount,
        min_qualification_score: minScore,
        discovery_providers: providers,
        icp_snapshot: nextIcp,
        signals_snapshot: sigCfg,
        outreach_snapshot: activeProfile.outreach_config || {},
    });
    const started = await startProspectingCampaign(orgId, campaign.id, userId);
    return {
        campaignId: campaign.id,
        jobId: started.job?.id || null,
        status: started.campaign?.status || "RUNNING",
        queueMode: started.queueMode || "inline",
    };
}

export async function completeOnboardingState(orgId, userId, body = {}) {
    const existing = await ProspectingProfile.findByOrg(orgId);
    const mergedProfile = {
        company_info: body.company_info !== undefined ? body.company_info : (existing?.company_info || {}),
        icp_config: body.icp_config !== undefined ? body.icp_config : (existing?.icp_config || {}),
        signals_contact_config: body.signals_contact_config !== undefined ? body.signals_contact_config : (existing?.signals_contact_config || {}),
        outreach_config: body.outreach_config !== undefined ? body.outreach_config : (existing?.outreach_config || {}),
    };
    const missing = validateCompleteOnboarding(mergedProfile);
    if (missing.length) {
        const err = new Error(`Required onboarding fields missing: ${missing.join(", ")}`);
        err.statusCode = 400;
        err.missing = missing;
        throw err;
    }
    const saved = await saveOnboardingState(orgId, userId, {
        ...mergedProfile,
        onboarding_step: 4,
        onboarding_completed: true,
    });
    let prospectingRun = null;
    if (body.auto_start_prospecting !== false) {
        prospectingRun = await autoStartOnboardingProspecting(orgId, userId, saved.profile).catch((err) => ({
            status: "FAILED",
            error: err.message,
        }));
    }
    return {
        ...saved,
        prospectingRun,
    };
}

export async function saveOnboardingState(orgId, userId, body = {}) {
    const readiness = await getOutreachChannelReadiness(orgId);
    const nextOutreach = body.outreach_config !== undefined
        ? validateOutreachConfiguration(body.outreach_config, readiness)
        : undefined;

    const saved = await ProspectingProfile.upsert(orgId, userId, {
        onboarding_completed: body.onboarding_completed,
        onboarding_step: body.onboarding_step,
        company_info: body.company_info,
        icp_config: body.icp_config,
        signals_contact_config: body.signals_contact_config,
        outreach_config: nextOutreach,
    });

    if (body.company_info && body.sync_playbook !== false) {
        const existingPlaybook = await getOrgPlaybook(orgId).catch(() => null);
        if (!existingPlaybook || String(existingPlaybook.status).toUpperCase() === "DRAFT") {
            const c = body.company_info;
            const icp = body.icp_config || saved?.icp_config || {};
            await saveOrgPlaybook(orgId, {
                companyName: c.company_name || "",
                brandName: c.company_name || "",
                companyWebsite: c.company_website || "",
                companyDescription: c.product_description || "",
                productName: c.product_name || "",
                productDescription: c.product_description || "",
                pricing: c.product_pricing || "",
                valuePropositions: c.unique_value_proposition ? [c.unique_value_proposition] : [],
                painPoints: Array.isArray(c.problems_solved) ? c.problems_solved : [],
                targetIndustries: Array.isArray(icp.target_industries) ? icp.target_industries : [],
                targetRoles: Array.isArray(icp.target_titles) ? icp.target_titles : [],
                preferredCta: c.main_offer || "",
            }, "DRAFT").catch(() => {});
        }
    }

    return {
        profile: saved,
        onboardingCompleted: Boolean(saved?.onboarding_completed),
        onboardingStep: Number(saved?.onboarding_step || 1),
        channelReadiness: readiness,
    };
}

export async function analyzeOnboardingWebsite(websiteUrl, companyName = "") {
    return callPythonProspecting("/v1/analyze-website", {
        website_url: websiteUrl,
        company_name: companyName,
    }, { timeoutMs: 45000 });
}

export async function createProspectingCampaign(orgId, userId, data = {}) {
    const name = String(data.name || "").trim();
    if (!name) {
        const err = new Error("Campaign name is required");
        err.statusCode = 400;
        throw err;
    }
    const duplicate = await ProspectingCampaign.findActiveByName(orgId, name);
    if (duplicate) {
        const err = new Error(`An active or draft campaign named '${name}' already exists`);
        err.statusCode = 409;
        throw err;
    }
    const profile = await ProspectingProfile.findByOrg(orgId);
    return ProspectingCampaign.create(orgId, userId, {
        profile_id: profile?.id || null,
        name,
        status: "DRAFT",
        dry_run: data.dry_run !== false,
        target_count: data.target_count || 10,
        min_qualification_score: data.min_qualification_score ?? profile?.signals_contact_config?.min_qualification_score ?? 60,
        auto_import: Boolean(data.auto_import && data.dry_run === false),
        discovery_providers: data.discovery_providers?.length ? data.discovery_providers : ["osm"],
        icp_snapshot: data.icp_snapshot || profile?.icp_config || {},
        signals_snapshot: data.signals_snapshot || profile?.signals_contact_config || {},
        outreach_snapshot: data.outreach_snapshot || profile?.outreach_config || {},
    });
}

const PROSPECT_BACKLOG = 20;
const WRITABLE_VERIFICATION_STATUSES = new Set(["verified", "deliverable", "risky", "catch_all"]);
const PUBLIC_EMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "live.com", "proton.me", "protonmail.com"]);

export async function checkUnusableProspectBacklog(orgId) {
    try {
        const rows = await query(
            `SELECT
                SUM(CASE WHEN email_verification_status IN ('verified', 'deliverable', 'risky', 'catch_all') THEN 1 ELSE 0 END) AS usable_count,
                SUM(CASE WHEN email IS NULL OR email = '' OR email_verification_status IS NULL OR email_verification_status IN ('invalid', 'unknown', 'guess') THEN 1 ELSE 0 END) AS unusable_count
             FROM discovered_contacts
             WHERE organization_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 24 HOUR)`,
            [Number(orgId)]
        );
        const usable = Number(rows[0]?.usable_count || 0);
        const unusable = Number(rows[0]?.unusable_count || 0);
        return { paused: usable === 0 && unusable >= PROSPECT_BACKLOG, usable, unusable };
    } catch {
        return { paused: false, usable: 0, unusable: 0 };
    }
}

export async function startProspectingCampaign(orgId, campaignId, userId = null) {
    const campaign = await ProspectingCampaign.findById(campaignId, orgId);
    if (!campaign) {
        const err = new Error("Campaign not found");
        err.statusCode = 404;
        throw err;
    }
    if (campaign.status === "RUNNING") {
        return { campaign, alreadyRunning: true };
    }
    if (campaign.status === "CANCELLED") {
        const err = new Error("Cancelled campaigns cannot be restarted");
        err.statusCode = 409;
        throw err;
    }
    const backlog = await checkUnusableProspectBacklog(orgId);
    if (backlog.paused) {
        const msg = `Paused prospecting after ${backlog.unusable} unusable prospects in 24h without a verified/catch-all email. Add or refill an email verifier key (REOON_API_KEY / ZEROBOUNCE_API_KEY / HUNTER_API_KEY).`;
        const paused = await ProspectingCampaign.updateById(campaign.id, orgId, {
            status: "PAUSED",
            paused_at: new Date(),
            last_error: msg,
        });
        return { campaign: paused, paused: true, reason: "PROSPECT_BACKLOG", unusable: backlog.unusable };
    }

    const updated = await ProspectingCampaign.updateById(campaign.id, orgId, {
        status: "RUNNING",
        started_at: campaign.started_at || new Date(),
        paused_at: null,
        last_error: null,
    });

    const idempotencyKey = `camp:${campaign.id}:run:${Date.now()}`;
    const { job } = await ProspectingJob.createOrGet(orgId, campaign.id, {
        job_type: "PIPELINE_RUN",
        idempotency_key: idempotencyKey,
        status: "QUEUED",
        cursor_state: { stage: "DISCOVER" },
    });

    const queued = await addQueueJob(
        QUEUE_NAMES.PROSPECTING,
        JOB_NAMES.RUN_PROSPECTING,
        { organizationId: Number(orgId), campaignId: Number(campaign.id), jobId: Number(job.id), userId },
        { jobId: `prosp-camp-${campaign.id}-${job.id}` }
    );

    if (queued) {
        await ProspectingJob.updateById(job.id, orgId, { bullmq_job_id: String(queued.id) });
    } else {
        setImmediate(() => {
            executeCampaignPipeline(orgId, campaign.id, job.id, userId).catch((err) => {
                console.error(`[Prospecting] Inline campaign ${campaign.id} failed:`, err.message);
            });
        });
    }

    return { campaign: updated, job, queueMode: queued ? "bullmq" : "inline" };
}

export async function pauseProspectingCampaign(orgId, campaignId) {
    const campaign = await ProspectingCampaign.findById(campaignId, orgId);
    if (!campaign) {
        const err = new Error("Campaign not found");
        err.statusCode = 404;
        throw err;
    }
    return ProspectingCampaign.updateById(campaign.id, orgId, {
        status: "PAUSED",
        paused_at: new Date(),
    });
}

export async function resumeProspectingCampaign(orgId, campaignId, userId = null) {
    const campaign = await ProspectingCampaign.findById(campaignId, orgId);
    if (!campaign) {
        const err = new Error("Campaign not found");
        err.statusCode = 404;
        throw err;
    }
    if (campaign.status !== "PAUSED" && campaign.status !== "FAILED") {
        const err = new Error(`Campaign in status ${campaign.status} cannot be resumed`);
        err.statusCode = 409;
        throw err;
    }
    return startProspectingCampaign(orgId, campaignId, userId);
}

export async function cancelProspectingCampaign(orgId, campaignId) {
    const campaign = await ProspectingCampaign.findById(campaignId, orgId);
    if (!campaign) {
        const err = new Error("Campaign not found");
        err.statusCode = 404;
        throw err;
    }
    return ProspectingCampaign.updateById(campaign.id, orgId, {
        status: "CANCELLED",
        completed_at: new Date(),
    });
}

export async function executeCampaignPipeline(orgId, campaignId, jobId, userId = null) {
    const campaign = await ProspectingCampaign.findById(campaignId, orgId);
    if (!campaign || campaign.status === "PAUSED" || campaign.status === "CANCELLED") {
        if (jobId) {
            await ProspectingJob.updateById(jobId, orgId, { status: campaign?.status || "CANCELLED" }).catch(() => {});
        }
        return { skipped: true, status: campaign?.status || "MISSING" };
    }
    const backlog = await checkUnusableProspectBacklog(orgId);
    if (backlog.paused) {
        const msg = `Paused prospecting after ${backlog.unusable} unusable prospects in 24h without a verified/catch-all email. Add or refill an email verifier key (REOON_API_KEY / ZEROBOUNCE_API_KEY / HUNTER_API_KEY).`;
        await ProspectingCampaign.updateById(campaign.id, orgId, {
            status: "PAUSED",
            paused_at: new Date(),
            last_error: msg,
        }).catch(() => {});
        if (jobId) {
            await ProspectingJob.updateById(jobId, orgId, { status: "PAUSED", error_message: msg }).catch(() => {});
        }
        return { paused: true, reason: "PROSPECT_BACKLOG", unusable: backlog.unusable };
    }

    if (jobId) {
        await ProspectingJob.updateById(jobId, orgId, {
            status: "RUNNING",
            started_at: new Date(),
            attempts: 1,
        });
    }

    try {
        const [profile, suppressions, providers, existingDomainRows, existingLeadDomainRows] = await Promise.all([
            ProspectingProfile.findByOrg(orgId),
            Suppression.list(orgId, { limit: 1000 }).catch(() => []),
            ProspectingProviderConfig.list(orgId, true),
            query(
                "SELECT DISTINCT domain FROM discovered_companies WHERE organization_id = ? AND domain IS NOT NULL AND domain != ''",
                [Number(orgId)]
            ).catch(() => []),
            query(
                `SELECT DISTINCT LOWER(SUBSTRING_INDEX(email, '@', -1)) AS domain
                 FROM leads WHERE organization_id = ? AND email LIKE '%@%'
                 UNION
                 SELECT DISTINCT LOWER(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.company_domain'))) AS domain
                 FROM leads WHERE organization_id = ? AND JSON_EXTRACT(metadata, '$.company_domain') IS NOT NULL`,
                [Number(orgId), Number(orgId)]
            ).catch(() => []),
        ]);

        const suppressedDomains = suppressions
            .filter((s) => s.type === "DOMAIN")
            .map((s) => String(s.value || "").toLowerCase().trim())
            .filter(Boolean);

        const knownDomains = [...existingDomainRows, ...existingLeadDomainRows]
            .map((r) => String(r.domain || "").toLowerCase().trim().replace(/^www\./, ""))
            .filter((d) => d && !PUBLIC_EMAIL_DOMAINS.has(d));

        const baseIcp = Object.keys(campaign.icp_snapshot || {}).length ? campaign.icp_snapshot : (profile?.icp_config || {});
        const effectiveIcp = {
            ...baseIcp,
            excluded_companies: [
                ...new Set([
                    ...(Array.isArray(baseIcp.excluded_companies) ? baseIcp.excluded_companies : []),
                    ...knownDomains,
                ]),
            ],
        };

        const providerSecrets = collectEnvProviderSecrets();
        const providerSettings = {};
        for (const p of providers) {
            if (p.secrets && Object.keys(p.secrets).length) {
                providerSecrets[p.provider_key] = { ...(providerSecrets[p.provider_key] || {}), ...p.secrets };
            }
            if (p.settings && Object.keys(p.settings).length) providerSettings[p.provider_key] = p.settings;
        }
        const effectiveProviders = resolveEffectiveDiscoveryProviders(campaign.discovery_providers, providerSecrets);

        const result = await callPythonProspecting("/v1/pipeline/run", {
            organization_id: Number(orgId),
            campaign_id: Number(campaignId),
            company_info: profile?.company_info || {},
            icp_config: effectiveIcp,
            signals_contact_config: Object.keys(campaign.signals_snapshot || {}).length ? campaign.signals_snapshot : (profile?.signals_contact_config || {}),
            outreach_config: Object.keys(campaign.outreach_snapshot || {}).length ? campaign.outreach_snapshot : (profile?.outreach_config || {}),
            providers: effectiveProviders,
            provider_secrets: providerSecrets,
            provider_settings: providerSettings,
            suppressed_domains: suppressedDomains,
            target_count: campaign.target_count || 10,
            min_qualification_score: campaign.min_qualification_score ?? 60,
            dry_run: campaign.dry_run !== false,
            auto_import: false,
        }, { timeoutMs: 300000 });

        const latestCamp = await ProspectingCampaign.findById(campaignId, orgId);
        if (!latestCamp || latestCamp.status === "CANCELLED" || latestCamp.status === "PAUSED") {
            if (jobId) {
                await ProspectingJob.updateById(jobId, orgId, { status: latestCamp?.status || "CANCELLED" });
            }
            return { aborted: true, status: latestCamp?.status };
        }

        let importedCount = 0;
        let failedImportCount = 0;

        for (const entry of result.results || []) {
            const rawComp = entry.company || {};
            const prof = entry.profile || {};
            const resolvedCompanyPhone = rawComp.phone || prof.primary_phone || (Array.isArray(prof.published_phones) ? prof.published_phones[0] : null) || null;
            const { record: compRecord } = await DiscoveredCompany.upsert(orgId, campaignId, {
                ...rawComp,
                phone: resolvedCompanyPhone,
                profile_status: prof.status === "PROFILED" ? "PROFILED" : (prof.status === "FAILED" ? "FAILED" : "PENDING"),
                profile_data: prof,
                profiled_at: prof.status === "PROFILED" ? new Date() : null,
            });

            if (Array.isArray(entry.signals) && entry.signals.length) {
                await CompanySignal.createMany(orgId, campaignId, compRecord.id, entry.signals);
            }

            const contactByEmail = new Map();
            const contactByName = new Map();
            for (const c of entry.contacts || []) {
                const contactRec = await DiscoveredContact.upsert(orgId, campaignId, compRecord.id, c);
                if (contactRec.email) contactByEmail.set(contactRec.email.toLowerCase(), contactRec);
                if (contactRec.full_name) contactByName.set(contactRec.full_name.toLowerCase(), contactRec);
            }

            for (const qual of entry.qualifications || []) {
                const matchedContact = (qual.contact_email && contactByEmail.get(String(qual.contact_email).toLowerCase()))
                    || (qual.contact_name && contactByName.get(String(qual.contact_name).toLowerCase()))
                    || null;
                const savedQual = await ProspectQualification.upsert(orgId, {
                    campaign_id: campaignId,
                    company_id: compRecord.id,
                    contact_id: matchedContact?.id || null,
                    score: qual.score,
                    status: qual.status,
                    threshold_used: qual.threshold_used,
                    factor_scores: qual.factor_scores,
                    explanation: qual.explanation,
                    evidence: qual.evidence,
                    missing_info: qual.missing_info,
                });

                if (!campaign.dry_run && campaign.auto_import && savedQual.status === "QUALIFIED" && matchedContact?.email) {
                    const imp = await importQualificationToNova(orgId, savedQual.id, userId).catch((err) => ({ status: "FAILED", error: err.message }));
                    if (imp.status === "IMPORTED" || imp.status === "UPDATED") importedCount += 1;
                    if (imp.status === "FAILED") failedImportCount += 1;
                }
            }
        }

        const stats = {
            ...(result.summary || {}),
            leads_imported: importedCount,
            failed_imports: failedImportCount,
        };

        const lastError = Array.isArray(result.errors) && result.errors.length && !(result.results || []).length
            ? result.errors.join("; ")
            : null;

        await ProspectingCampaign.updateById(campaignId, orgId, {
            status: "COMPLETED",
            stats,
            last_error: lastError,
            completed_at: new Date(),
        });

        if (jobId) {
            await ProspectingJob.updateById(jobId, orgId, {
                status: "COMPLETED",
                result_summary: stats,
                completed_at: new Date(),
            });
        }

        return { ok: true, stats };
    } catch (error) {
        await ProspectingCampaign.updateById(campaignId, orgId, {
            status: "FAILED",
            last_error: error.message,
        }).catch(() => {});
        if (jobId) {
            await ProspectingJob.updateById(jobId, orgId, {
                status: "FAILED",
                error_message: error.message,
                completed_at: new Date(),
            }).catch(() => {});
        }
        throw error;
    }
}

export async function importQualificationToNova(orgId, qualificationId, actorUserId = null, options = {}) {
    const qual = await ProspectQualification.findById(qualificationId, orgId);
    if (!qual) {
        const err = new Error("Qualified prospect not found");
        err.statusCode = 404;
        throw err;
    }

    const company = await DiscoveredCompany.findById(qual.company_id, orgId);
    const contact = qual.contact_id ? (await DiscoveredContact.list(orgId, { companyId: qual.company_id })).find((c) => Number(c.id) === Number(qual.contact_id)) : null;
    const signals = await CompanySignal.list(orgId, { companyId: qual.company_id, limit: 20 });

    if (!contact?.email) {
        const err = new Error("Cannot import prospect to NOVA without a contact email address");
        err.statusCode = 400;
        throw err;
    }

    const verStatus = String(contact.email_verification_status || "").toLowerCase().trim();
    if (verStatus && !WRITABLE_VERIFICATION_STATUSES.has(verStatus)) {
        return { status: "SKIPPED", reason: "UNVERIFIED_OR_INVALID_EMAIL", verificationStatus: verStatus };
    }

    const companyDomain = String(company?.domain || (contact.email.includes("@") ? contact.email.split("@")[1] : ""))
        .toLowerCase()
        .trim()
        .replace(/^www\./, "");
    if (companyDomain && !PUBLIC_EMAIL_DOMAINS.has(companyDomain)) {
        const existingCompanyLead = await query(
            `SELECT id FROM leads
             WHERE organization_id = ?
               AND (
                 LOWER(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.company_domain'))) = ?
                 OR LOWER(SUBSTRING_INDEX(email, '@', -1)) = ?
               )
             LIMIT 1`,
            [Number(orgId), companyDomain, companyDomain]
        ).catch(() => []);
        if (existingCompanyLead.length > 0) {
            return {
                idempotentHit: true,
                status: "SKIPPED",
                reason: "COMPANY_ALREADY_IMPORTED",
                leadId: existingCompanyLead[0].id,
            };
        }
    }

    const rawIdem = options.idempotencyKey || `${orgId}:${qual.campaign_id || 0}:${qual.id}:${contact.email.toLowerCase()}`;
    const idempotencyKey = `prosp_${crypto.createHash("sha256").update(rawIdem).digest("hex").slice(0, 24)}`;

    const existingLog = await ProspectingImportLog.findByIdempotencyKey(orgId, idempotencyKey);
    if (existingLog && existingLog.nova_lead_id && ["IMPORTED", "UPDATED", "SKIPPED"].includes(existingLog.status)) {
        return { idempotentHit: true, log: existingLog, status: existingLog.status, leadId: existingLog.nova_lead_id };
    }

    const profile = await ProspectingProfile.findByOrg(orgId);
    const requireApproval = profile?.outreach_config?.approval_required_first_outreach !== false;
    const autoB2bOutreach = isSellbirdB2bAutoOutreachEnabled() && WRITABLE_VERIFICATION_STATUSES.has(verStatus);
    const grantEmailConsent = options.consentEmail === true || autoB2bOutreach;
    const resolvedPhone = contact.phone || company?.phone || company?.profile_data?.primary_phone || null;
    const grantVoiceConsent = options.consentVoice === true || (autoB2bOutreach && Boolean(resolvedPhone));

    const leadPayload = {
        source: "SELLBIRD_PROSPECTING",
        externalId: `prosp:${qual.campaign_id || 0}:${company?.domain || qual.company_id}:${contact.email.toLowerCase()}`,
        email: contact.email.toLowerCase(),
        name: contact.full_name || "",
        firstName: contact.first_name || "",
        lastName: contact.last_name || "",
        company: company?.name || "",
        phone: resolvedPhone,
        priority: Math.max(1, Math.min(Number(qual.score || 50), 100)),
        tags: ["sellbird_prospecting", company?.industry || "b2b"].filter(Boolean),
        emailConsent: grantEmailConsent
            ? { status: "GRANTED", source: autoB2bOutreach ? "api" : "form", actor_user_id: actorUserId }
            : { status: "UNKNOWN", source: "api" },
        voiceConsent: grantVoiceConsent
            ? { status: "GRANTED", source: "api", actor_user_id: actorUserId }
            : { status: "UNKNOWN", source: "api" },
        whatsappConsent: { status: "UNKNOWN", source: "api" },
        segmentAttributes: {
            industry: company?.industry || "",
            country: company?.country || "",
            companySize: company?.company_size || "",
            jobTitle: contact.job_title || "",
        },
        metadata: {
            prospecting_source: "sellbird_prospecting",
            prospecting_campaign_id: qual.campaign_id,
            prospecting_qualification_id: qual.id,
            company_website: company?.website || "",
            company_domain: company?.domain || "",
            company_city: company?.city || "",
            company_country: company?.country || "",
            contact_job_title: contact.job_title || "",
            contact_profile_url: contact.profile_url || "",
            email_verification_status: contact.email_verification_status || "unknown",
            phone_status: contact.phone_status || ((contact.phone || company?.phone || company?.profile_data?.primary_phone) ? "verified_website" : "missing"),
            buying_signals: signals.map((s) => ({
                type: s.signal_type,
                title: s.title,
                evidence: s.evidence,
                sourceUrl: s.source_url,
                observedAt: s.observed_at,
                verificationStatus: s.verification_status,
            })),
            qualification: {
                score: qual.score,
                status: qual.status,
                explanation: qual.explanation,
                factor_scores: qual.factor_scores,
            },
        },
    };

    try {
        const intakeResult = await LeadIntakeService.processLead(leadPayload, {
            organizationId: Number(orgId),
            userId: actorUserId,
            source: "SELLBIRD_PROSPECTING",
            phoneMode: "lenient",
            updateExisting: Boolean(options.updateExisting),
            matchDomain: false,
            autoEnroll: !requireApproval && grantEmailConsent,
        });

        const leadId = intakeResult?.lead?.id || null;
        const logStatus = intakeResult?.status === "created"
            ? "IMPORTED"
            : intakeResult?.status === "updated"
                ? "UPDATED"
                : "SKIPPED";

        await ProspectQualification.upsert(orgId, {
            ...qual,
            status: leadId ? "IMPORTED" : qual.status,
            nova_lead_id: leadId,
        });

        const log = await ProspectingImportLog.record(orgId, {
            campaign_id: qual.campaign_id,
            qualification_id: qual.id,
            company_id: qual.company_id,
            contact_id: qual.contact_id,
            idempotency_key: idempotencyKey,
            nova_lead_id: leadId,
            status: logStatus,
            payload_snapshot: leadPayload,
            response_snapshot: { status: intakeResult.status, leadId, reason: intakeResult.reason || null },
        });

        return { ok: true, status: logStatus, leadId, intake: intakeResult, log };
    } catch (error) {
        await ProspectingImportLog.record(orgId, {
            campaign_id: qual.campaign_id,
            qualification_id: qual.id,
            company_id: qual.company_id,
            contact_id: qual.contact_id,
            idempotency_key: idempotencyKey,
            status: "FAILED",
            payload_snapshot: leadPayload,
            error_message: error.message,
        }).catch(() => {});
        throw error;
    }
}

function maskSecretValue(val) {
    const str = String(val || "").trim();
    if (!str) return "";
    if (str.length <= 8) return "****";
    return `${str.slice(0, 4)}****${str.slice(-4)}`;
}

export async function listProviderConfigs(orgId) {
    const saved = await ProspectingProviderConfig.list(orgId, false);
    const byKey = new Map(saved.map((p) => [p.provider_key, p]));
    const envSecrets = collectEnvProviderSecrets();
    return DEFAULT_PROVIDER_CATALOG.map((item) => {
        const row = byKey.get(item.provider_key);
        const envEntry = envSecrets[item.provider_key] || null;
        const envKeys = envEntry ? Object.keys(envEntry) : [];
        const configuredSecretKeys = [...new Set([...(row?.configured_secret_keys || []), ...envKeys])];
        const envMasked = Object.fromEntries(envKeys.map((k) => [k, maskSecretValue(envEntry[k])]));
        const maskedSecrets = { ...envMasked, ...(row?.masked_secrets || {}) };
        const hasSecrets = configuredSecretKeys.length > 0;
        const enabled = row
            ? (row.enabled === false && !hasSecrets ? false : Boolean(row.enabled || hasSecrets))
            : (item.provider_key === "osm" || hasSecrets);
        return {
            ...item,
            enabled,
            settings: row?.settings || {},
            configured_secret_keys: configuredSecretKeys,
            masked_secrets: maskedSecrets,
            quota_limit: row?.quota_limit ?? null,
            quota_used: row?.quota_used ?? 0,
        };
    });
}

export async function saveProviderConfig(orgId, providerKey, body = {}) {
    const meta = DEFAULT_PROVIDER_CATALOG.find((p) => p.provider_key === providerKey);
    const category = body.category || meta?.category || "discovery";
    return ProspectingProviderConfig.upsert(orgId, providerKey, {
        category,
        enabled: body.enabled,
        settings: body.settings,
        secrets: body.secrets,
        quota_limit: body.quota_limit,
    });
}

export async function getOverview(orgId) {
    const [metrics, readiness, campaigns] = await Promise.all([
        getProspectingOverviewMetrics(orgId),
        getOutreachChannelReadiness(orgId),
        ProspectingCampaign.list(orgId, { limit: 10 }),
    ]);
    const envSecrets = collectEnvProviderSecrets();
    const activeProviders = resolveEffectiveDiscoveryProviders(["osm"], envSecrets);
    return { metrics, channelReadiness: readiness, recentCampaigns: campaigns, activeProviders };
}
