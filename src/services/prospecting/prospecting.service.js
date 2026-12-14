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

const DEFAULT_PROVIDER_CATALOG = [
    { provider_key: "osm", category: "discovery", label: "OpenStreetMap (Overpass)", requires_secret: false },
    { provider_key: "serper", category: "discovery", label: "Serper Google Search", requires_secret: true, secret_fields: ["api_key"] },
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
    return saveOnboardingState(orgId, userId, {
        ...mergedProfile,
        onboarding_step: 4,
        onboarding_completed: true,
    });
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

    if (jobId) {
        await ProspectingJob.updateById(jobId, orgId, {
            status: "RUNNING",
            started_at: new Date(),
            attempts: 1,
        });
    }

    try {
        const [profile, suppressions, providers] = await Promise.all([
            ProspectingProfile.findByOrg(orgId),
            Suppression.list(orgId, { limit: 1000 }).catch(() => []),
            ProspectingProviderConfig.list(orgId, true),
        ]);

        const suppressedDomains = suppressions
            .filter((s) => s.type === "DOMAIN")
            .map((s) => String(s.value || "").toLowerCase().trim())
            .filter(Boolean);

        const providerSecrets = {};
        const providerSettings = {};
        for (const p of providers) {
            if (p.secrets && Object.keys(p.secrets).length) providerSecrets[p.provider_key] = p.secrets;
            if (p.settings && Object.keys(p.settings).length) providerSettings[p.provider_key] = p.settings;
        }

        const result = await callPythonProspecting("/v1/pipeline/run", {
            organization_id: Number(orgId),
            campaign_id: Number(campaignId),
            company_info: profile?.company_info || {},
            icp_config: Object.keys(campaign.icp_snapshot || {}).length ? campaign.icp_snapshot : (profile?.icp_config || {}),
            signals_contact_config: Object.keys(campaign.signals_snapshot || {}).length ? campaign.signals_snapshot : (profile?.signals_contact_config || {}),
            outreach_config: Object.keys(campaign.outreach_snapshot || {}).length ? campaign.outreach_snapshot : (profile?.outreach_config || {}),
            providers: campaign.discovery_providers?.length ? campaign.discovery_providers : ["osm"],
            provider_secrets: providerSecrets,
            provider_settings: providerSettings,
            suppressed_domains: suppressedDomains,
            target_count: campaign.target_count || 10,
            min_qualification_score: campaign.min_qualification_score ?? 60,
            dry_run: campaign.dry_run !== false,
            auto_import: false,
        }, { timeoutMs: 180000 });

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
            const { record: compRecord } = await DiscoveredCompany.upsert(orgId, campaignId, {
                ...rawComp,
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

        await ProspectingCampaign.updateById(campaignId, orgId, {
            status: "COMPLETED",
            stats,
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

    const rawIdem = options.idempotencyKey || `${orgId}:${qual.campaign_id || 0}:${qual.id}:${contact.email.toLowerCase()}`;
    const idempotencyKey = `prosp_${crypto.createHash("sha256").update(rawIdem).digest("hex").slice(0, 24)}`;

    const existingLog = await ProspectingImportLog.findByIdempotencyKey(orgId, idempotencyKey);
    if (existingLog && existingLog.nova_lead_id && ["IMPORTED", "UPDATED", "SKIPPED"].includes(existingLog.status)) {
        return { idempotentHit: true, log: existingLog, status: existingLog.status, leadId: existingLog.nova_lead_id };
    }

    const profile = await ProspectingProfile.findByOrg(orgId);
    const requireApproval = profile?.outreach_config?.approval_required_first_outreach !== false;

    const leadPayload = {
        source: "SELLBIRD_PROSPECTING",
        externalId: `prosp:${qual.campaign_id || 0}:${company?.domain || qual.company_id}:${contact.email.toLowerCase()}`,
        email: contact.email.toLowerCase(),
        name: contact.full_name || "",
        firstName: contact.first_name || "",
        lastName: contact.last_name || "",
        company: company?.name || "",
        phone: contact.phone || company?.phone || null,
        priority: Math.max(1, Math.min(Number(qual.score || 50), 100)),
        tags: ["sellbird_prospecting", company?.industry || "b2b"].filter(Boolean),
        emailConsent: options.consentEmail === true
            ? { status: "GRANTED", source: "form", actor_user_id: actorUserId }
            : { status: "UNKNOWN", source: "api" },
        voiceConsent: { status: "UNKNOWN", source: "api" },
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
            contact_job_title: contact.job_title || "",
            contact_profile_url: contact.profile_url || "",
            email_verification_status: contact.email_verification_status || "unknown",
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
            updateExisting: Boolean(options.updateExisting),
            matchDomain: false,
            autoEnroll: !requireApproval && options.consentEmail === true,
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

export async function listProviderConfigs(orgId) {
    const saved = await ProspectingProviderConfig.list(orgId, false);
    const byKey = new Map(saved.map((p) => [p.provider_key, p]));
    return DEFAULT_PROVIDER_CATALOG.map((item) => {
        const row = byKey.get(item.provider_key);
        return {
            ...item,
            enabled: row ? row.enabled : item.provider_key === "osm",
            settings: row?.settings || {},
            configured_secret_keys: row?.configured_secret_keys || [],
            masked_secrets: row?.masked_secrets || {},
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
    return { metrics, channelReadiness: readiness, recentCampaigns: campaigns };
}
