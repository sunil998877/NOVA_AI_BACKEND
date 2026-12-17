import test from "node:test";
import assert from "node:assert/strict";
import { getOpenAiClient } from "../controllers/OpenAI/client.js";
import {
    applySellbirdExactFormat,
    buildSellbirdComplianceFooter,
    evaluateSellbirdGateLocal,
    isSellbirdB2bAutoOutreachEnabled,
} from "../services/sellbird/sellbirdBridge.service.js";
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
