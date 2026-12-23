import test from "node:test";
import assert from "node:assert/strict";
import { getOpenAiClient } from "../controllers/OpenAI/client.js";
import {
    applySellbirdExactFormat,
    buildSellbirdComplianceFooter,
    buildSellbirdValidationFeedback,
    cleanLeadCompanyName,
    evaluateSellbirdDraftNeedsRegen,
    evaluateSellbirdGateLocal,
    isSellbirdB2bAutoOutreachEnabled,
} from "../services/sellbird/sellbirdBridge.service.js";
import { buildOfflineContext, generateSalesEmail, hasFirstOutreachBeenSent, recordSentOutreach, resolveLeadIdentity } from "../services/ase/emailEngine/salesEmailEngine.service.js";
import { storeOutreachDraft } from "../services/ase/leadEmailDrafter.service.js";
import { evaluateOutboundEmailApproval } from "../services/ase/emailApprovalEngine.service.js";
import { classifyReplyIntent } from "../services/ase/replyIntent.service.js";

test("sellbird bridge adapter activates via .env flags and restores native when disabled", () => {
    const prevEnabled = process.env.SELLBIRD_ENABLED;
    const prevUseAi = process.env.SELLBIRD_USE_FOR_AI;
    const prevForce = process.env.SELLBIRD_FORCE_IN_TESTS;
    try {
        process.env.SELLBIRD_FORCE_IN_TESTS = "true";
        process.env.SELLBIRD_ENABLED = "true";
        process.env.SELLBIRD_USE_FOR_AI = "true";
        const sellbirdClient = getOpenAiClient();
        assert.equal(Boolean(sellbirdClient?.__isSellbirdAdapter), true);

        process.env.SELLBIRD_ENABLED = "false";
        const nativeOrNull = getOpenAiClient();
        assert.equal(Boolean(nativeOrNull?.__isSellbirdAdapter), false);
    } finally {
        if (prevEnabled === undefined) delete process.env.SELLBIRD_ENABLED;
        else process.env.SELLBIRD_ENABLED = prevEnabled;
        if (prevUseAi === undefined) delete process.env.SELLBIRD_USE_FOR_AI;
        else process.env.SELLBIRD_USE_FOR_AI = prevUseAi;
        if (prevForce === undefined) delete process.env.SELLBIRD_FORCE_IN_TESTS;
        else process.env.SELLBIRD_FORCE_IN_TESTS = prevForce;
    }
});

test("sellbird gate holds foreign links and passes clean drafts", async () => {
    const dirty = evaluateSellbirdGateLocal({
        subject: "Follow up",
        body: "Please click https://untrusted.xyz/login and send gift card.",
        senderDomain: "evokeaisolutions.com",
        companyDomain: "acme.com",
        recipientDomain: "acme.com",
    });
    assert.equal(dirty.held, true);
    assert.ok(dirty.heldReasons.some((r) => r.startsWith("foreign_link:")));
    assert.ok(dirty.heldReasons.includes("payment_solicitation"));

    const prevEnabled = process.env.SELLBIRD_ENABLED;
    const prevUseGate = process.env.SELLBIRD_USE_FOR_GATE;
    const prevForce = process.env.SELLBIRD_FORCE_IN_TESTS;
    try {
        process.env.SELLBIRD_FORCE_IN_TESTS = "true";
        process.env.SELLBIRD_ENABLED = "true";
        process.env.SELLBIRD_USE_FOR_GATE = "true";
        const evaluation = await evaluateOutboundEmailApproval({
            lead: { id: 1, organization_id: 1, email: "alex@acme.com" },
            draft: {
                subject: "Quick question",
                text: "See https://malicious-site.biz/offer for details.",
                quality_score: 95,
                research_confidence: 90,
            },
            mode: "FULLY_AUTOMATED",
            options: { skipDispatchEligibility: true, enforceSendingHours: false },
        });
        assert.equal(evaluation.label, "HELD");
        assert.equal(evaluation.canAutoSend, false);
        assert.equal(evaluation.requiresHuman, true);
    } finally {
        if (prevEnabled === undefined) delete process.env.SELLBIRD_ENABLED;
        else process.env.SELLBIRD_ENABLED = prevEnabled;
        if (prevUseGate === undefined) delete process.env.SELLBIRD_USE_FOR_GATE;
        else process.env.SELLBIRD_USE_FOR_GATE = prevUseGate;
        if (prevForce === undefined) delete process.env.SELLBIRD_FORCE_IN_TESTS;
        else process.env.SELLBIRD_FORCE_IN_TESTS = prevForce;
    }
});

test("sellbird exact format strips Best regards, appends compliance footer, and STOP reply suppresses", () => {
    const prevBrand = process.env.SELLBIRD_COMPLIANCE_BRAND;
    const prevAddr = process.env.SELLBIRD_COMPLIANCE_ADDRESS;
    const prevOptOut = process.env.SELLBIRD_OPT_OUT_LINE;
    try {
        process.env.SELLBIRD_COMPLIANCE_BRAND = "NOVA AI";
        process.env.SELLBIRD_COMPLIANCE_ADDRESS = "123 Sector 17, Chandigarh";
        process.env.SELLBIRD_OPT_OUT_LINE = "Reply STOP if you would rather not hear from me again.";
        const formatted = applySellbirdExactFormat(
            "Hi Rohan,\n\nI saw PixelForge is hiring four SDRs.\n\nWant me to send five accounts?\n\nBest regards,\nNOVA AI"
        );
        assert.doesNotMatch(formatted, /Best regards/i);
        assert.match(formatted, /---\nNOVA AI · 123 Sector 17, Chandigarh\nReply STOP if you would rather not hear from me again\./);

        process.env.SELLBIRD_COMPLIANCE_ADDRESS = "";
        const footerNoAddr = buildSellbirdComplianceFooter({ sellerName: "NOVA AI" });
        assert.equal(footerNoAddr, "---\nNOVA AI\nReply STOP if you would rather not hear from me again.");

        const stopReply = classifyReplyIntent("STOP");
        assert.equal(stopReply.intent, "OPT_OUT");
        assert.equal(stopReply.route, "SUPPRESS");
        assert.equal(stopReply.outcome, "OUTCOME_DNC");

        assert.equal(cleanLeadCompanyName("https://openai.com/"), "Openai");
        assert.equal(cleanLeadCompanyName("[India] State of AI in Marketing"), "State of AI in Marketing");
        assert.equal(resolveLeadIdentity({ company: "https://openai.com/", email: "team@openai.com" }).company, "Openai");

        const prevEnabled = process.env.SELLBIRD_ENABLED;
        const prevForce = process.env.SELLBIRD_FORCE_IN_TESTS;
        const prevAuto = process.env.SELLBIRD_B2B_AUTO_OUTREACH;
        try {
            process.env.SELLBIRD_FORCE_IN_TESTS = "true";
            process.env.SELLBIRD_ENABLED = "true";
            process.env.SELLBIRD_B2B_AUTO_OUTREACH = "true";
            assert.equal(isSellbirdB2bAutoOutreachEnabled(), true);
            process.env.SELLBIRD_B2B_AUTO_OUTREACH = "false";
            assert.equal(isSellbirdB2bAutoOutreachEnabled(), false);
        } finally {
            if (prevEnabled === undefined) delete process.env.SELLBIRD_ENABLED;
            else process.env.SELLBIRD_ENABLED = prevEnabled;
            if (prevForce === undefined) delete process.env.SELLBIRD_FORCE_IN_TESTS;
            else process.env.SELLBIRD_FORCE_IN_TESTS = prevForce;
            if (prevAuto === undefined) delete process.env.SELLBIRD_B2B_AUTO_OUTREACH;
            else process.env.SELLBIRD_B2B_AUTO_OUTREACH = prevAuto;
        }
    } finally {
        if (prevBrand === undefined) delete process.env.SELLBIRD_COMPLIANCE_BRAND;
        else process.env.SELLBIRD_COMPLIANCE_BRAND = prevBrand;
        if (prevAddr === undefined) delete process.env.SELLBIRD_COMPLIANCE_ADDRESS;
        else process.env.SELLBIRD_COMPLIANCE_ADDRESS = prevAddr;
        if (prevOptOut === undefined) delete process.env.SELLBIRD_OPT_OUT_LINE;
        else process.env.SELLBIRD_OPT_OUT_LINE = prevOptOut;
    }
});

test("sellbird writer auto-regenerates when draft has UNSUPPORTED_NUMBER or fixable warnings and passes error feedback", async () => {
    const lead = {
        id: 77,
        organization_id: 1,
        company: "Contra",
        email: "hello@contra.com",
        industry: "Software",
        email_consent: { status: "GRANTED" },
        metadata: {
            email_verification_status: "verified",
        },
    };
    const rawResearch = {
        company: "Contra",
        domain: "contra.com",
        qualityStatus: "HIGH_CONFIDENCE",
        summary: "Contra operates a commission-free freelance marketplace connecting independent software and marketing specialists with client teams.",
        coreServices: "Freelance marketplace, independent software talent matching, project hiring platform",
        industry: "Software",
        sources: [{ url: "https://contra.com", title: "Contra" }],
        facts: [
            {
                field: "overview",
                value: "Contra operates a commission-free freelance marketplace connecting independent software and marketing specialists with client teams.",
                verificationStatus: "verified",
                sourceUrl: "https://contra.com",
            },
            {
                field: "services",
                value: "Independent software and engineering specialist directory for client teams hiring project talent.",
                verificationStatus: "verified",
                sourceUrl: "https://contra.com",
            },
        ],
    };
    const offline = buildOfflineContext({ lead, research: rawResearch, senderName: "NOVA AI" });
    const calls = [];
    const result = await generateSalesEmail(lead, {
        suppressed: false,
        knowledge: offline.knowledge,
        history: offline.history,
        orgRecent: [],
        research: rawResearch,
        attemptsLimit: 3,
        draftViaSellbirdFn: async (payload) => {
            calls.push(payload);
            if (calls.length === 1) {
                return {
                    ok: true,
                    subject: "contra punjab",
                    body: "Hi Contra team,\n\nYour directory lists specialists, and manual matching slows placements.\n\nWant me to send over 5 researched project matches?",
                    gate: { ok: true, held: false, held_reasons: [] },
                    style_problems: [],
                };
            }
            return {
                ok: true,
                subject: "contra marketplace outbound",
                body: "Hi Contra team,\n\nContra operates a commission-free freelance marketplace connecting independent software and marketing specialists with client teams, and manual outbound research slows new client hiring.\n\nWant me to send over five researched target accounts?",
                gate: { ok: true, held: false, held_reasons: [] },
                style_problems: [],
            };
        },
    });

    assert.equal(calls.length, 2);
    assert.ok(Array.isArray(calls[1].validation_feedback));
    assert.ok(calls[1].validation_feedback.some((line) => line.includes("UNSUPPORTED_NUMBER")));
    assert.equal(calls[1].previous_draft?.subject, "contra punjab");
    assert.equal(result.hard_gate.passed, true);
    assert.deepEqual(result.hard_gate.failures, []);
    assert.equal(result.attempts, 2);
    assert.equal(result.generation_status, "READY");
    assert.doesNotMatch(result.text, /\b5\b/);
    assert.match(result.text, /five researched target accounts/i);

    const regenNeeded = evaluateSellbirdDraftNeedsRegen({
        hardGatePassed: false,
        hardGateFailures: ["UNSUPPORTED_NUMBER"],
        warnings: ["WEAK_INDUSTRY_RELEVANCE", "RESEARCH_NOT_USED"],
        qualityScore: 59,
        researchGrounded: true,
    });
    assert.equal(regenNeeded.needsRegen, true);
    const feedbackLines = buildSellbirdValidationFeedback({
        hardGateFailures: ["UNSUPPORTED_NUMBER"],
        warnings: ["WEAK_INDUSTRY_RELEVANCE", "RESEARCH_NOT_USED"],
        qualityScore: 59,
        company: "Contra",
        industry: offline.industry,
        research: offline.research,
    });
    assert.ok(feedbackLines.some((line) => line.includes("UNSUPPORTED_NUMBER")));
    assert.ok(feedbackLines.some((line) => line.includes("WEAK_INDUSTRY_RELEVANCE")));
    assert.ok(feedbackLines.some((line) => line.includes("RESEARCH_NOT_USED")));
});

test("storeOutreachDraft never overwrites an already-sent first outreach email unless allowFollowUpDraft is set", async () => {
    const sentMeta = recordSentOutreach(
        {},
        {
            subject: "45% market share",
            text: "Hi Maruti team,\n\nSaw Maruti holds 45% share.\n\nWant five researched fleet accounts?\n\n---\nNOVA AI\nReply STOP if you would rather not hear from me again.",
            generator: "sellbird_claude",
            generation_status: "READY",
            approvalStatus: "pending",
        },
        { sentAt: "2026-12-18T09:20:39.000Z" }
    );
    assert.equal(sentMeta.outreach_status, "sent");
    assert.equal(sentMeta.outreach_email.sent_at, "2026-12-18T09:20:39.000Z");

    const sentLead = {
        id: 64,
        organization_id: 1,
        company: "Maruti Suzuki India Ltd",
        email: "sk88775638@gmail.com",
        attempt_counters: { email: 1, total: 1, voice: 0 },
        metadata: sentMeta,
    };
    assert.equal(hasFirstOutreachBeenSent(sentLead), true);

    const preserved = await storeOutreachDraft(sentLead);
    assert.equal(preserved.subject, "45% market share");
    assert.equal(preserved.sent_at, "2026-12-18T09:20:39.000Z");
    assert.equal(preserved.generator, "sellbird_claude");
});
