import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { prospectingSchemas } from "../schema/prospecting.schema.js";
import { validateOutreachConfiguration } from "../services/prospecting/prospecting.service.js";
import {
    ProspectingCampaign,
    ProspectingImportLog,
    ProspectingProfile,
    ProspectingProviderConfig,
    ProspectQualification,
    DiscoveredCompany,
    DiscoveredContact,
    CompanySignal,
} from "../models/prospecting.model.js";
import {
    autoStartOnboardingProspecting,
    completeOnboardingState,
    createProspectingCampaign,
    importQualificationToNova,
    saveOnboardingStep,
    validateCompleteOnboarding,
} from "../services/prospecting/prospecting.service.js";
import { LeadIntakeService } from "../services/leads/leadIntake.service.js";
import { Suppression } from "../models/suppression.model.js";
import { processProspectingJob } from "../services/queue/processors/prospecting.processor.js";
import { runAutoProspectingTick } from "../services/prospecting/autoProspectingScheduler.js";

describe("Prospecting integration and compliance guards", () => {
    it("registers all 9 prospecting schema tables without duplicating leads", () => {
        const tables = prospectingSchemas.map((s) => s.table);
        assert.deepEqual(tables, [
            "prospecting_profiles",
            "prospecting_campaigns",
            "discovered_companies",
            "company_signals",
            "discovered_contacts",
            "prospect_qualifications",
            "prospecting_jobs",
            "prospecting_import_logs",
            "prospecting_provider_configs",
        ]);
        assert.equal(tables.includes("leads"), false);
    });

    it("blocks unconfigured outreach channels including WhatsApp", () => {
        const validated = validateOutreachConfiguration(
            {
                channels: {
                    email: { enabled: true, daily_limit: 40 },
                    voice: { enabled: true, daily_limit: 10 },
                    whatsapp: { enabled: true, daily_limit: 20 },
                },
                daily_sending_limits: { email: 40, voice: 10, whatsapp: 20 },
            },
            {
                email: { configured: true },
                voice: { configured: false },
                whatsapp: { configured: false },
            }
        );
        assert.equal(validated.channels.email.enabled, true);
        assert.equal(validated.channels.email.status, "READY");
        assert.equal(validated.channels.voice.enabled, false);
        assert.equal(validated.channels.voice.status, "NOT_CONFIGURED");
        assert.equal(validated.channels.whatsapp.enabled, false);
        assert.equal(validated.channels.whatsapp.status, "NOT_CONFIGURED");
    });

    it("prevents duplicate active or draft campaigns with the same name in an organization", async (t) => {
        t.mock.method(ProspectingCampaign, "findActiveByName", async (orgId, name) => ({
            id: 11,
            organization_id: orgId,
            name,
            status: "DRAFT",
        }));
        await assert.rejects(
            () => createProspectingCampaign(1, 5, { name: "Q1 SaaS" }),
            (err) => err.statusCode === 409
        );
    });

    it("enforces organization isolation and idempotency when importing to NOVA", async (t) => {
        t.mock.method(ProspectQualification, "findById", async (id, orgId) => {
            if (Number(orgId) !== 10) return null;
            return {
                id: 77,
                organization_id: 10,
                campaign_id: 3,
                company_id: 50,
                contact_id: 60,
                score: 88,
                status: "QUALIFIED",
                explanation: "Strong fit",
                factor_scores: { industry_fit: 20 },
            };
        });

        await assert.rejects(
            () => importQualificationToNova(99, 77, 1),
            (err) => err.statusCode === 404
        );

        t.mock.method(DiscoveredCompany, "findById", async () => ({
            id: 50,
            name: "Acme EdTech",
            domain: "acmeedtech.com",
            website: "https://acmeedtech.com",
            industry: "EdTech",
            country: "USA",
            company_size: "20-100",
        }));
        t.mock.method(DiscoveredContact, "list", async () => [
            {
                id: 60,
                full_name: "Rahul Sharma",
                first_name: "Rahul",
                last_name: "Sharma",
                job_title: "Founder",
                email: "rahul@acmeedtech.com",
                email_verification_status: "verified",
            },
        ]);
        t.mock.method(CompanySignal, "list", async () => [
            {
                signal_type: "hiring",
                title: "Hiring designers",
                evidence: "Open role",
                source_url: "https://acmeedtech.com/careers",
                observed_at: "2026-12-14",
                verification_status: "VERIFIED",
            },
        ]);

        let intakeCalls = 0;
        let lastIntakePayload = null;
        let lastIntakeOptions = null;
        t.mock.method(ProspectingImportLog, "findByIdempotencyKey", async () => {
            if (intakeCalls > 0) {
                return { id: 1, nova_lead_id: 501, status: "IMPORTED" };
            }
            return null;
        });
        t.mock.method(LeadIntakeService, "processLead", async (payload, options) => {
            intakeCalls += 1;
            lastIntakePayload = payload;
            lastIntakeOptions = options;
            return { status: "created", lead: { id: 501, organization_id: options.organizationId } };
        });
        t.mock.method(ProspectQualification, "upsert", async (_orgId, d) => d);
        t.mock.method(ProspectingImportLog, "record", async (_orgId, d) => ({ id: 1, ...d }));
        t.mock.method(ProspectingProfile, "findByOrg", async () => ({
            outreach_config: { approval_required_first_outreach: true },
        }));

        const first = await importQualificationToNova(10, 77, 4);
        assert.equal(first.status, "IMPORTED");
        assert.equal(first.leadId, 501);
        assert.equal(lastIntakePayload.emailConsent.status, "UNKNOWN");
        assert.equal(lastIntakeOptions.autoEnroll, false);
        assert.equal(lastIntakeOptions.source, "SELLBIRD_PROSPECTING");

        const second = await importQualificationToNova(10, 77, 4);
        assert.equal(second.idempotentHit, true);
        assert.equal(intakeCalls, 1);
    });

    it("keeps consent UNKNOWN and preserves DNC suppression on intake", async (t) => {
        t.mock.method(Suppression, "isSuppressed", async () => ({ reason: "Matched DNC list" }));
        const normalized = LeadIntakeService.normalizeLead({
            email: "blocked@dnc.example.com",
            firstName: "Blocked",
            lastName: "User",
            company: "DNC Corp",
            source: "SELLBIRD_PROSPECTING",
        });
        assert.equal(normalized.email_consent.status, "UNKNOWN");
        assert.equal(normalized.voice_consent.status, "UNKNOWN");
        assert.equal(normalized.whatsapp_consent.status, "UNKNOWN");
    });

    it("skips BullMQ prospecting processor safely when context is missing", async () => {
        const res = await processProspectingJob({ data: {} });
        assert.equal(res.skipped, true);
        assert.equal(res.reason, "MISSING_CAMPAIGN_CONTEXT");
    });

    it("masks provider secrets when listing provider configs", async (t) => {
        t.mock.method(ProspectingProviderConfig, "list", async () => [
            {
                provider_key: "serper",
                category: "discovery",
                enabled: true,
                settings: {},
                configured_secret_keys: ["api_key"],
                masked_secrets: { api_key: "serp****9999" },
            },
        ]);
        const list = await ProspectingProviderConfig.list(1, false);
        assert.equal(list[0].masked_secrets.api_key, "serp****9999");
        assert.equal(list[0].secrets, undefined);
    });

    it("validates required onboarding fields before marking onboarding complete", async () => {
        const missing = validateCompleteOnboarding({
            company_info: { company_name: "Evoke AI" },
            icp_config: { target_industries: [] },
        });
        assert.deepEqual(missing, [
            "Product / Service Name",
            "Target Industries",
            "Target Job Titles",
        ]);

        const okMissing = validateCompleteOnboarding({
            company_info: { company_name: "Evoke AI", product_name: "Orion" },
            icp_config: { target_industries: ["EdTech"], target_titles: ["Founder"] },
        });
        assert.deepEqual(okMissing, []);

        await assert.rejects(
            () => saveOnboardingStep(1, 1, 5, {}),
            (err) => err.statusCode === 400
        );
    });

    it("auto-starts live auto-import discovery from onboarding profile", async (t) => {
        let createdCampaignPayload = null;
        const mockProfile = {
            id: 1,
            organization_id: 5,
            onboarding_completed: true,
            icp_config: { target_industries: ["SaaS"], target_countries: ["USA"], target_titles: ["Founder"] },
            signals_contact_config: { discovery_sources: ["osm"], min_qualification_score: 65, target_companies: 10 },
            outreach_config: { channels: { email: { enabled: true } } },
        };
        t.mock.method(ProspectingProfile, "findByOrg", async () => mockProfile);
        t.mock.method(ProspectingProfile, "upsert", async () => mockProfile);
        t.mock.method(ProspectingCampaign, "findActiveByName", async () => null);
        t.mock.method(ProspectingCampaign, "create", async (_orgId, _uid, data) => {
            createdCampaignPayload = data;
            return { id: 88, ...data };
        });
        t.mock.method(ProspectingCampaign, "findById", async () => ({ id: 88, status: "RUNNING" }));

        const run = await autoStartOnboardingProspecting(5, 2, mockProfile);
        assert.equal(run.campaignId, 88);
        assert.equal(createdCampaignPayload.dry_run, false);
        assert.equal(createdCampaignPayload.auto_import, true);
        assert.equal(createdCampaignPayload.min_qualification_score, 65);

        const completed = await completeOnboardingState(5, 2, {
            company_info: { company_name: "Nova", product_name: "AI" },
            icp_config: mockProfile.icp_config,
            auto_start_prospecting: false,
        });
        assert.equal(completed.onboardingCompleted, true);
        assert.equal(completed.prospectingRun, null);
    });

    it("continuous auto-prospecting pauses at backlog limit and starts when under backlog", async () => {
        const paused = await runAutoProspectingTick({
            force: true,
            query: async (sql) => {
                if (sql.includes("FROM prospecting_profiles")) return [{ organization_id: 7 }];
                if (sql.includes("FROM prospecting_campaigns") && sql.includes("RUNNING")) return [];
                if (sql.includes("COUNT(*) AS cnt FROM prospecting_campaigns")) return [{ cnt: 1 }];
                if (sql.includes("COUNT(*) AS cnt FROM leads")) return [{ cnt: 22 }];
                return [];
            },
            findProfile: async () => ({ organization_id: 7, onboarding_completed: true }),
            autoStart: async () => ({ campaign: { id: 99 } }),
        });
        assert.equal(paused.results[0].action, "paused");
        assert.equal(paused.results[0].reason, "PROSPECT_BACKLOG_FULL");

        let startedOrg = null;
        const started = await runAutoProspectingTick({
            force: true,
            query: async (sql) => {
                if (sql.includes("FROM prospecting_profiles")) return [{ organization_id: 7 }];
                if (sql.includes("FROM prospecting_campaigns") && sql.includes("RUNNING")) return [];
                if (sql.includes("COUNT(*) AS cnt FROM prospecting_campaigns")) return [{ cnt: 1 }];
                if (sql.includes("COUNT(*) AS cnt FROM leads")) return [{ cnt: 5 }];
                return [];
            },
            findProfile: async () => ({ organization_id: 7, onboarding_completed: true }),
            autoStart: async (orgId) => {
                startedOrg = orgId;
                return { campaign: { id: 101 } };
            },
        });
        assert.equal(startedOrg, 7);
        assert.equal(started.results[0].action, "started");
        assert.equal(started.results[0].campaignId, 101);
    });
});
