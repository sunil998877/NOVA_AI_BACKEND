import { asyncHandler } from "../../utils/asyncHandler.js";
import {
    CompanySignal,
    DiscoveredCompany,
    DiscoveredContact,
    ProspectingCampaign,
    ProspectingImportLog,
    ProspectingJob,
    ProspectQualification,
} from "../../models/prospecting.model.js";
import { LeadIntakeService } from "../../services/leads/leadIntake.service.js";
import {
    analyzeOnboardingWebsite,
    autoStartOnboardingProspecting,
    cancelProspectingCampaign,
    completeOnboardingState,
    createProspectingCampaign,
    getOnboardingState,
    getOverview,
    importQualificationToNova,
    listProviderConfigs,
    pauseProspectingCampaign,
    resumeProspectingCampaign,
    saveOnboardingState,
    saveOnboardingStep,
    saveProviderConfig,
    startProspectingCampaign,
} from "../../services/prospecting/prospecting.service.js";

export const getProspectingOverview = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await getOverview(orgId);
    return res.status(200).json({ data });
});

export const getOnboarding = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await getOnboardingState(orgId);
    return res.status(200).json({ data });
});

export const getOnboardingStatus = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await getOnboardingState(orgId);
    return res.status(200).json({
        data: {
            onboardingCompleted: Boolean(data.onboardingCompleted),
            onboardingStep: Number(data.onboardingStep || 1),
        },
    });
});

export const saveOnboarding = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await saveOnboardingState(orgId, req.user.id, req.body || {});
    return res.status(200).json({ data });
});

export const patchOnboardingStep = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await saveOnboardingStep(orgId, req.user.id, req.params.stepNumber, req.body || {});
    return res.status(200).json({ data });
});

export const completeOnboarding = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await completeOnboardingState(orgId, req.user.id, req.body || {});
    return res.status(200).json({ data });
});

export const analyzeWebsite = asyncHandler(async (req, res) => {
    const websiteUrl = String(req.body?.website_url || req.body?.websiteUrl || "").trim();
    if (!websiteUrl) {
        return res.status(400).json({ error: "website_url is required" });
    }
    const result = await analyzeOnboardingWebsite(websiteUrl, String(req.body?.company_name || "").trim());
    return res.status(200).json({ data: result });
});

export const runAutoProspecting = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await autoStartOnboardingProspecting(orgId, req.user.id, null, req.body || {});
    return res.status(200).json({ data });
});

export const listCampaigns = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await ProspectingCampaign.list(orgId, {
        status: String(req.query.status || ""),
        limit: req.query.limit || 50,
        skip: req.query.skip || 0,
    });
    return res.status(200).json({ data: items });
});

export const createCampaign = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const campaign = await createProspectingCampaign(orgId, req.user.id, req.body || {});
    return res.status(201).json({ data: campaign });
});

export const getCampaignDetail = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const campaign = await ProspectingCampaign.findById(req.params.id, orgId);
    if (!campaign) return res.status(404).json({ error: "Campaign not found" });
    const jobs = await ProspectingJob.listByCampaign(orgId, campaign.id, 20);
    return res.status(200).json({ data: { campaign, jobs } });
});

export const startCampaign = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await startProspectingCampaign(orgId, req.params.id, req.user.id);
    return res.status(200).json({ data });
});

export const pauseCampaign = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await pauseProspectingCampaign(orgId, req.params.id);
    return res.status(200).json({ data });
});

export const resumeCampaign = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await resumeProspectingCampaign(orgId, req.params.id, req.user.id);
    return res.status(200).json({ data });
});

export const cancelCampaign = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await cancelProspectingCampaign(orgId, req.params.id);
    return res.status(200).json({ data });
});

export const listCompanies = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await DiscoveredCompany.list(orgId, {
        campaignId: req.query.campaignId ? Number(req.query.campaignId) : null,
        profileStatus: String(req.query.profileStatus || ""),
        q: String(req.query.q || ""),
        limit: req.query.limit || 50,
        skip: req.query.skip || 0,
    });
    return res.status(200).json({ data: data.items, total: data.total });
});

export const listSignals = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await CompanySignal.list(orgId, {
        campaignId: req.query.campaignId ? Number(req.query.campaignId) : null,
        companyId: req.query.companyId ? Number(req.query.companyId) : null,
        signalType: String(req.query.signalType || ""),
        limit: req.query.limit || 100,
    });
    return res.status(200).json({ data: items });
});

export const listContacts = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await DiscoveredContact.list(orgId, {
        campaignId: req.query.campaignId ? Number(req.query.campaignId) : null,
        companyId: req.query.companyId ? Number(req.query.companyId) : null,
        verificationStatus: String(req.query.verificationStatus || ""),
        limit: req.query.limit || 100,
    });
    return res.status(200).json({ data: items });
});

export const listQualifications = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await ProspectQualification.list(orgId, {
        campaignId: req.query.campaignId ? Number(req.query.campaignId) : null,
        status: String(req.query.status || ""),
        minScore: req.query.minScore !== undefined ? Number(req.query.minScore) : null,
        limit: req.query.limit || 100,
    });
    return res.status(200).json({ data: items });
});

export const importQualification = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await importQualificationToNova(orgId, req.params.id, req.user.id, {
        consentEmail: req.body?.consentEmail === true,
        updateExisting: Boolean(req.body?.updateExisting),
    });
    return res.status(200).json({ data });
});

export const listImports = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await ProspectingImportLog.list(orgId, {
        campaignId: req.query.campaignId ? Number(req.query.campaignId) : null,
        status: String(req.query.status || ""),
        limit: req.query.limit || 100,
    });
    return res.status(200).json({ data: items });
});

export const getProviders = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const items = await listProviderConfigs(orgId);
    return res.status(200).json({ data: items });
});

export const updateProvider = asyncHandler(async (req, res) => {
    const orgId = Number(req.user.organization_id || 1);
    const data = await saveProviderConfig(orgId, req.params.providerKey, req.body || {});
    return res.status(200).json({ data });
});

export const internalImportLead = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id);
    if (!orgId) {
        return res.status(401).json({ error: "Authenticated organization is required" });
    }
    const idempotencyKey = String(req.headers["idempotency-key"] || req.body?.idempotencyKey || "").trim();
    if (idempotencyKey) {
        const existing = await ProspectingImportLog.findByIdempotencyKey(orgId, idempotencyKey);
        if (existing && existing.nova_lead_id) {
            return res.status(200).json({ data: { idempotentHit: true, log: existing, leadId: existing.nova_lead_id } });
        }
    }
    const body = req.body || {};
    const company = body.company || {};
    const contact = body.contact || {};
    const leadData = {
        source: "SELLBIRD_PROSPECTING",
        campaignId: body.campaignId,
        externalId: body.externalId || (body.campaignId && contact.email ? `prosp:${body.campaignId}:${contact.email}` : undefined),
        email: contact.email || body.email,
        name: contact.name || body.name,
        firstName: contact.firstName,
        lastName: contact.lastName,
        company: company.name || body.companyName,
        phone: contact.phone || body.phone || null,
        priority: Number(body.qualification?.score || body.priority || 50),
        emailConsent: body.emailConsent || { status: "UNKNOWN", source: "api" },
        voiceConsent: body.voiceConsent || { status: "UNKNOWN", source: "api" },
        whatsappConsent: body.whatsappConsent || { status: "UNKNOWN", source: "api" },
        segmentAttributes: {
            industry: company.industry || "",
            country: company.country || "",
            companySize: company.companySize || "",
            jobTitle: contact.jobTitle || "",
        },
        metadata: {
            prospecting_source: body.source || "sellbird_prospecting",
            prospecting_campaign_id: body.campaignId || null,
            company_website: company.website || "",
            email_verification_status: contact.emailVerificationStatus || "unknown",
            buying_signals: Array.isArray(body.signals) ? body.signals : [],
            qualification: body.qualification || {},
        },
    };
    const result = await LeadIntakeService.processLead(leadData, {
        organizationId: orgId,
        userId: req.user.id || null,
        source: "SELLBIRD_PROSPECTING",
        updateExisting: Boolean(body.updateExisting),
        matchDomain: false,
        autoEnroll: false,
    });
    if (idempotencyKey) {
        await ProspectingImportLog.record(orgId, {
            campaign_id: body.campaignId ? Number(body.campaignId) : null,
            idempotency_key: idempotencyKey,
            nova_lead_id: result.lead?.id || null,
            status: result.status === "created" ? "IMPORTED" : result.status === "updated" ? "UPDATED" : "SKIPPED",
            payload_snapshot: body,
            response_snapshot: { status: result.status, leadId: result.lead?.id || null },
        });
    }
    return res.status(result.status === "created" ? 201 : 200).json({ data: result });
});
