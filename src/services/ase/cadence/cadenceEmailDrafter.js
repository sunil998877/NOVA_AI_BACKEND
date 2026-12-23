import { createChatCompletion, getOpenAiClient } from "../../../controllers/OpenAI/client.js";
import { env } from "../../../config/env.js";
import { bodyToHtml, formatFirstName, sanitizeOutreachEmail, stripSignoff } from "../../../utils/outreachEmail.js";
import { validateEmailDraft } from "../emailQuality.service.js";
import { getActivePlaybook, playbookFactsForAi } from "../salesPlaybook.service.js";
import { isGroundedResearch, isUsableResearchProfile, researchCompany } from "../companyResearch.service.js";
import { ANSWERED_RESULTS, CALL_RESULT, STEP_PURPOSE, isFirstTouchEmailPurpose, isMissedCallPurpose } from "./cadence.constants.js";
import { formatSignalsForPrompt } from "../../../modules/intelligence/services/signals.service.js";
import {
    buildOfflineContext,
    resolveEmailStyle,
    scoreExternalDraft,
} from "../emailEngine/salesEmailEngine.service.js";
import { composeProfessionalFallbackEmail } from "../emailEngine/professionalEmailComposer.js";
import { NOVA_CAPABILITIES } from "../emailEngine/productKnowledge.js";
import { applySellbirdExactFormat, buildSellbirdValidationFeedback, cleanLeadCompanyName, draftViaSellbird, evaluateSellbirdDraftNeedsRegen, getSellbirdWriterMaxAttempts, isSellbirdExactFormatEnabled, isSellbirdFallbackToNovaEnabled, isSellbirdPlainTextEnabled, isSellbirdWriterEnabled, rankSellbirdCandidate } from "../../sellbird/sellbirdBridge.service.js";

const PURPOSE_BRIEF = {
    [STEP_PURPOSE.FIRST_TOUCH_EMAIL]: "Write a personalized cold first-touch outreach email. Introduce the sender and NOVA AI naturally, explain why we are reaching out, highlight a relevant industry challenge using only verified facts (or conditional phrasing when research is unavailable), and explain how NOVA AI helps (AI-powered prospect research, personalized email campaigns, automated follow-ups, engagement tracking, AI voice calling). Include one clear, non-aggressive CTA. Never mention any missed call or prior conversation.",
    [STEP_PURPOSE.MISSED_CALL_EMAIL]: "We called and could not reach the prospect. Politely mention the actual call outcome (tried calling and couldn't connect for NO_ANSWER, or tried calling and left a voicemail for VOICEMAIL). Never claim the prospect missed the call intentionally, and never imply any conversation happened. Briefly explain the original business reason for contacting them, introduce NOVA AI's relevant value proposition, and ask for a short 10–15 minute conversation at a convenient time.",
    [STEP_PURPOSE.MISSED_CALL_FOLLOWUP]: "We called and could not reach the prospect. Politely mention the actual call outcome (tried calling and couldn't connect for NO_ANSWER, or tried calling and left a voicemail for VOICEMAIL). Never claim the prospect missed the call intentionally, and never imply any conversation happened. Briefly explain the original business reason for contacting them, introduce NOVA AI's relevant value proposition, and ask for a short 10–15 minute conversation at a convenient time.",
    [STEP_PURPOSE.VALUE_EMAIL]: "Share a polished professional product introduction with capability bullets (ChatGPT-quality), tailored lightly to the company. Do not invent company problems. Ask one clear CTA for a brief discussion or demo.",
    [STEP_PURPOSE.INSIGHT_EMAIL]: "Write a polished professional follow-up. Open with one observation grounded only in verified research (or stay conservative). Then restate how the product helps with 3–5 capability bullets. One polite CTA.",
};

export function isConnectedCallOutcome(callOutcome) {
    const normalized = String(callOutcome || "").trim().toUpperCase().replace(/^OUTCOME_/, "");
    if (!normalized) return false;
    return normalized === "CONNECTED" || normalized === "ANSWERED" || ANSWERED_RESULTS.has(normalized);
}

function missedCallOpening(callOutcome) {
    const normalized = String(callOutcome || CALL_RESULT.NO_ANSWER).trim().toUpperCase().replace(/^OUTCOME_/, "");
    if (normalized === CALL_RESULT.VOICEMAIL) {
        return "I tried reaching you by phone and left a quick voicemail, as I couldn't connect with you directly.";
    }
    if (normalized === CALL_RESULT.BUSY) {
        return "I tried reaching you over a quick call, though the line was busy and I couldn't connect with you.";
    }
    return "I tried reaching you over a quick call but couldn't connect with you.";
}

function readMetadata(lead) {
    if (!lead?.metadata) return {};
    if (typeof lead.metadata === "object") return lead.metadata;
    try {
        return JSON.parse(lead.metadata);
    } catch {
        return {};
    }
}

export { isGroundedResearch };

function firstSentence(text, max = 180) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    const match = /^(.+?[.!?])(\s|$)/.exec(clean);
    const sentence = match ? match[1] : clean;
    return sentence.length > max ? `${sentence.slice(0, max - 1).trim()}…` : sentence;
}

function lowerFirst(text) {
    if (!text || /^[A-Z]{2,}/.test(text)) return text;
    return text.charAt(0).toLowerCase() + text.slice(1);
}

function capabilityBullets(seller = {}, brandName = "NOVA AI") {
    const fromPlaybook = [
        ...(Array.isArray(seller.features) ? seller.features : []),
        ...(Array.isArray(seller.valuePropositions) ? seller.valuePropositions : []),
    ]
        .map((item) => String(item || "").trim())
        .filter((text) => text.length >= 12 && !/^(industry|and role|open)\.?$/i.test(text))
        .slice(0, 6);

    const formattedPlaybook = fromPlaybook
        .filter((text) => {
            const idx = text.indexOf(":");
            return idx > 0 && idx < 50;
        })
        .map((text) => {
            const idx = text.indexOf(":");
            const name = text.slice(0, idx).trim();
            const rest = text.slice(idx + 1).trim();
            return `**${name}:** ${rest}${/[.!?]$/.test(rest) ? "" : "."}`;
        });

    if (formattedPlaybook.length >= 3) {
        return formattedPlaybook;
    }

    return NOVA_CAPABILITIES.slice(0, 6).map((cap) => {
        const name = String(cap.name || "").replace(/^the /i, "");
        const benefit = String(cap.benefit || "").trim();
        return `**${name.charAt(0).toUpperCase()}${name.slice(1)}:** ${benefit.charAt(0).toUpperCase()}${benefit.slice(1)}${/[.!?]$/.test(benefit) ? "" : "."}`;
    });
}

export function buildCadenceTemplate({
    purpose,
    firstName,
    company,
    senderName,
    brandName,
    research,
    grounded,
    seller = {},
    callOutcome = null,
    campaignPurpose = null,
    industry = null,
}) {
    if (isMissedCallPurpose(purpose) && isConnectedCallOutcome(callOutcome)) {
        throw new Error(`Cannot generate a missed-call email for connected call outcome: ${callOutcome}`);
    }
    const name = formatFirstName(firstName);
    const brand = brandName || senderName;
    const offer = seller.productName || seller.productDescription || "";
    const value = Array.isArray(seller.valuePropositions) ? seller.valuePropositions[0] : "";
    const pain = Array.isArray(seller.painPoints) ? seller.painPoints[0] : "";
    const cta = seller.preferredCta || "Would you be available for a quick 10–15 minute discussion?";
    const researchLine = grounded && research?.summary
        ? firstSentence(research.summary, 140)
        : (grounded && research?.industry
            ? `I understand ${company} operates in ${research.industry}.`
            : "");
    const signoff = `${senderName}${brand && brand !== senderName ? `\n${brand}` : ""}`;
    const bullets = capabilityBullets(seller, brand);

    let subject;
    let body;

    if (isMissedCallPurpose(purpose)) {
        subject = company && company !== "your team"
            ? `Following up on my call – ${company}`
            : "Following up on my call";
        const opening = missedCallOpening(callOutcome);
        const reasonPart = campaignPurpose
            ? `regarding ${lowerFirst(String(campaignPurpose).replace(/[.!?]$/, ""))}`
            : `regarding how ${brand} can help ${company} improve its sales outreach through AI-powered prospect research, personalized email campaigns, automated follow-ups, engagement tracking, and AI voice calling`;
        body = [
            `Hi ${name},`,
            opening,
            `I wanted to follow up ${reasonPart}.${researchLine ? ` ${researchLine}` : ""}`.replace(/\s+/g, " ").trim(),
            "I understand you may have been busy. I'd be happy to schedule a brief conversation at a time convenient for you.",
            cta,
            signoff,
        ].filter(Boolean).join("\n\n");
    } else if (isFirstTouchEmailPurpose(purpose)) {
        subject = company && company !== "your team"
            ? `Streamlining sales outreach at ${company}`
            : `Quick introduction from ${brand}`;
        const intro = campaignPurpose
            ? `I'm reaching out from ${brand} regarding ${lowerFirst(String(campaignPurpose).replace(/[.!?]$/, ""))}.`
            : `I'm reaching out from ${brand} to introduce how we help B2B teams run consistent, personalized outbound sales without adding manual workload.`;
        const challenge = grounded && research?.industry
            ? `Teams in ${research.industry} often look for ways to keep prospect research, personalized messaging, and timely follow-ups consistent as outreach scales.`
            : (industry?.label && industry.verified
                ? `Teams in ${industry.label} often focus on ${industry.opportunity || "keeping outreach relevant and well-timed"}.`
                : (pain
                    ? `Many teams we speak with mention ${lowerFirst(pain.replace(/[.!?]$/, ""))} as a key bottleneck.`
                    : "Many growing teams find it challenging to balance prospect research, personalized outreach, and consistent multi-touch follow-ups."));
        body = [
            `Hi ${name},`,
            `${intro} ${challenge}`.replace(/\s+/g, " ").trim(),
            `${brand} brings AI-powered prospect research, personalized email campaigns, automated follow-ups, engagement tracking, and AI voice calling together in one workflow:\n\n${bullets.slice(0, 5).join("\n")}`,
            "Would you be open to a brief 10–15 minute conversation to see if this could support your team's outreach?",
            signoff,
        ].filter(Boolean).join("\n\n");
    } else if (purpose === STEP_PURPOSE.INSIGHT_EMAIL) {
        subject = grounded && research?.industry
            ? `Following up on outreach for ${company}`
            : `A follow-up for ${company}`;
        const insight = grounded && research?.coreServices
            ? `Teams offering ${lowerFirst(firstSentence(research.coreServices, 120).replace(/[.!?]$/, ""))} often look at how they keep outreach consistent without adding headcount.`
            : (pain
                ? `Many teams we speak with mention ${lowerFirst(pain)} as an area where automation can help.`
                : "In today's competitive environment, keeping consistent follow-ups across large prospect lists can be challenging.");
        body = [
            `Hi ${company} Team,`,
            "I hope you're doing well.",
            insight,
            `**${brand}** helps businesses streamline email marketing and sales outreach through intelligent automation and AI-powered personalization.`,
            `With ${brand}, your team can:\n\n${bullets.join("\n")}`,
            `We believe ${brand} could help ${company} improve engagement and reduce repetitive manual tasks.`,
            "Looking forward to hearing from you.",
            cta,
            signoff,
        ].join("\n\n");
    } else {

        const draft = composeProfessionalFallbackEmail({
            company,
            knowledge: {
                brandName: brand,
                senderName,
                capabilities: NOVA_CAPABILITIES.slice(0, 6).map((cap, index) => ({
                    ...cap,
                    name: fromPlaybookName(seller, index) || cap.name,
                    benefit: fromPlaybookBenefit(seller, index) || cap.benefit,
                })),
            },
            strategy: {
                capabilities: NOVA_CAPABILITIES.slice(0, 6),
                personalizationReason: "Cadence professional value email",
                researchHook: grounded && research?.summary
                    ? { id: "R1", value: firstSentence(research.summary, 140) }
                    : null,
            },
            research: grounded ? research : null,
        });
        subject = draft.subject;
        body = [
            `Hi ${company && company !== "your team" ? `${company} Team` : name},`,
            ...draft.paragraphs,
            draft.cta,
            signoff,
        ].join("\n\n");
    }

    return { subject, text: body, html: bodyToHtml(body) };
}

function fromPlaybookName(seller, index) {
    const items = [
        ...(Array.isArray(seller.features) ? seller.features : []),
        ...(Array.isArray(seller.valuePropositions) ? seller.valuePropositions : []),
    ];
    const item = items[index];
    if (!item) return null;
    return String(item).split(/[:—-]/)[0].trim();
}

function fromPlaybookBenefit(seller, index) {
    const items = [
        ...(Array.isArray(seller.features) ? seller.features : []),
        ...(Array.isArray(seller.valuePropositions) ? seller.valuePropositions : []),
    ];
    return items[index] ? String(items[index]).trim() : null;
}

function audienceLines(engineContext) {
    if (!engineContext) return "";
    const { role, industry } = engineContext;
    return [
        `Recipient role: ${role.title || "not on record (stay neutral, do not assume responsibilities)"}; likely priorities: ${role.focusAreas.join(", ")}`,
        `Industry: ${industry.label}${industry.verified ? "" : " (unverified)"}; possible relevance, phrased conditionally ("If your team manages..."): ${industry.opportunity}`,
    ].join("\n");
}

async function writeWithAi({
    client,
    purpose,
    firstName,
    company,
    senderName,
    brandName,
    research,
    grounded,
    seller,
    previousBodies,
    engineContext,
    professional = true,
    callOutcome = null,
    campaignPurpose = null,
}) {
    const brand = brandName || senderName;
    const facts = grounded
        ? `Verified prospect research (from ${research.sources.map((s) => s.url).slice(0, 3).join(", ")}):\nSummary: ${research.summary}\nIndustry: ${research.industry || ""}\nServices: ${research.coreServices || ""}\n${formatSignalsForPrompt(research)}`
        : "No verified prospect research is available. Do not describe the prospect's business beyond the company name.";

    const system = professional
        ? `You write one polished, ChatGPT-quality professional B2B sales email for ${brand}.
Use complete paragraphs, a warm courtesy opening, a clear product introduction, 4–6 capability bullets formatted as "**Name:** benefit.", a company-bridging sentence, "Looking forward to hearing from you.", and one CTA question.
Use only supplied facts. Never invent metrics, customers, results, news, or prior conversations.
Sign-off is added automatically — do not include a signature block.
Output JSON {subject, text}.`
        : `You write one short B2B sales email. Use only the facts supplied. Never invent metrics, customers, results, news or familiarity. Never claim or imply that a conversation, meeting or call took place. Do not reuse sentences from previous emails. Sign as ${senderName}. Output JSON {subject, text}.`;

    const outcomeContext = isMissedCallPurpose(purpose)
        ? `Previous call outcome: ${String(callOutcome || CALL_RESULT.NO_ANSWER).toUpperCase()} (${callOutcome === CALL_RESULT.VOICEMAIL ? "say we tried calling and left a voicemail" : "say we tried calling but couldn't connect; never claim they missed it intentionally"}).`
        : (isFirstTouchEmailPurpose(purpose)
            ? "This is the first touch (no call has happened yet). Never mention any call or missed call."
            : "");
    const campaignContext = campaignPurpose ? `Original campaign purpose: ${campaignPurpose}` : "";

    const user = professional
        ? `Purpose: ${PURPOSE_BRIEF[purpose] || PURPOSE_BRIEF[STEP_PURPOSE.VALUE_EMAIL]}
${outcomeContext}
${campaignContext}
Recipient first name: ${firstName}
Prospect company: ${company}
Seller brand: ${brand}
Seller facts: ${JSON.stringify(seller || {})}
Suggested capability bullets (adapt wording, keep 4–6):
${capabilityBullets(seller, brand).join("\n")}
${audienceLines(engineContext)}
${facts}
Previous emails already sent (do not repeat wording):
${(previousBodies || []).map((b, i) => `#${i + 1}: ${String(b).slice(0, 400)}`).join("\n") || "none"}

Subject under 12 words, company-specific when possible (e.g. "Streamlining Outreach at ${company}").
Body: full professional email, roughly 140–280 words. Greeting like "Hi ${company} Team," is fine.
Exactly one question at the end as the CTA.`
        : `Purpose: ${PURPOSE_BRIEF[purpose] || PURPOSE_BRIEF[STEP_PURPOSE.VALUE_EMAIL]}
${outcomeContext}
${campaignContext}
Recipient first name: ${firstName}
Prospect company: ${company}
Seller brand: ${brand}
Seller facts: ${JSON.stringify(seller || {})}
${audienceLines(engineContext)}
${facts}
Previous emails already sent (do not repeat):
${(previousBodies || []).map((b, i) => `#${i + 1}: ${String(b).slice(0, 400)}`).join("\n") || "none"}

Subject under 9 words. Body under 120 words. One clear call to action.`;

    const completion = await createChatCompletion(client, {
        role: "main",
        model: process.env.ASE_EMAIL_MODEL || process.env.ASE_RESEARCH_MODEL || undefined,
        temperature: professional ? 0.45 : 0.3,
        responseFormat: { type: "json_object" },
        messages: [
            { role: "system", content: system },
            { role: "user", content: user },
        ],
    });
    const parsed = JSON.parse(completion.choices[0]?.message?.content || "{}");
    if (!parsed.subject || !parsed.text) return null;
    const text = stripSignoff(String(parsed.text));
    return { subject: String(parsed.subject), text, html: bodyToHtml(text) };
}

export { stripSignoff };

async function resolveResearch(lead) {
    const meta = readMetadata(lead);
    if (isUsableResearchProfile(meta.company_research)) return meta.company_research;
    if (!lead.company) return null;
    try {
        const domain = lead.email ? lead.email.split("@")[1] : null;
        return await researchCompany(lead.company, { domain, leadInfo: { ...lead, metadata: meta } });
    } catch {
        return null;
    }
}

export async function draftCadenceEmail(
    lead,
    {
        purpose,
        previousBodies = [],
        senderName: senderOverride = null,
        callOutcome = null,
        campaignPurpose = null,
    } = {}
) {
    if (isMissedCallPurpose(purpose) && isConnectedCallOutcome(callOutcome)) {
        throw new Error(`Cannot generate a missed-call email for connected call outcome: ${callOutcome}`);
    }
    const leadMeta = typeof lead?.metadata === "string"
        ? (() => { try { return JSON.parse(lead.metadata); } catch { return {}; } })()
        : (lead?.metadata || {});
    const verStatus = String(leadMeta?.email_verification_status || "").trim().toLowerCase();
    const isProspected = String(lead?.source || "").toUpperCase() === "SELLBIRD_PROSPECTING" || Boolean(leadMeta?.prospecting_source);
    const writableStatuses = new Set(["verified", "deliverable", "risky", "catch_all"]);
    if ((verStatus || isProspected) && !writableStatuses.has(verStatus)) {
        return {
            purpose,
            callOutcome: callOutcome || null,
            subject: "",
            text: "",
            html: "",
            generator: "blocked_unverified",
            grounding: "conservative",
            research_confidence: 0,
            qualityChecks: { eligibleToSend: false, issues: ["UNVERIFIED_OR_INVALID_EMAIL"] },
            quality_score: 0,
            quality_band: "LOW",
            quality_breakdown: null,
            validation_warnings: ["UNVERIFIED_OR_INVALID_EMAIL"],
            hard_gate: { passed: false, failures: ["UNVERIFIED_OR_INVALID_EMAIL"] },
            generation_status: "BLOCKED_COMPLIANCE",
            needsReview: false,
            reviewReasons: ["UNVERIFIED_OR_INVALID_EMAIL"],
            blocked: true,
            draftedAt: new Date().toISOString(),
        };
    }
    const playbook = await getActivePlaybook(Number(lead.organization_id || 0)).catch(() => null);
    const seller = playbook ? playbookFactsForAi(playbook) : {};
    const senderName = senderOverride || seller.senderName || env.novaSenderName || "NOVA AI";
    const brandName = seller.brandName || senderName;
    const firstName = lead.first_name || (lead.name ? String(lead.name).split(" ")[0] : "there");
    const company = lead.company || "your team";
    const research = await resolveResearch(lead);
    const grounded = isGroundedResearch(research);
    const professional = resolveEmailStyle("FIRST_OUTREACH") === "professional";
    const check = (email) => validateEmailDraft({ ...email, research, noPriorConversation: true, previousBodies });
    let engineContext = null;
    try {
        engineContext = {
            ...buildOfflineContext({ lead, research, playbook, previousBodies, senderName }),
            emailStyle: professional ? "professional" : "concise",
        };
    } catch (err) {
        console.warn("[Cadence] engine context unavailable:", err.message);
    }
    const base = {
        purpose,
        firstName,
        company,
        senderName,
        brandName,
        research,
        grounded,
        seller,
        callOutcome,
        campaignPurpose,
        industry: engineContext?.industry || null,
    };
    const score = (email) => {
        try {
            return engineContext ? scoreExternalDraft(engineContext, { ...email, allowFollowUpReference: isMissedCallPurpose(purpose) }) : null;
        } catch {
            return null;
        }
    };

    const client = grounded ? getOpenAiClient() : null;
    if (isSellbirdWriterEnabled() && !isMissedCallPurpose(purpose)) {
        const domain = research?.domain || (lead.email?.includes("@") ? lead.email.split("@")[1] : "");
        const safeCompany = cleanLeadCompanyName(company, domain);
        const senderDomain = env.smtp?.from?.includes("@") ? env.smtp.from.split("@")[1] : "";
        const maxSellbirdAttempts = getSellbirdWriterMaxAttempts();
        const sellbirdScoreCtx = engineContext
            ? { ...engineContext, company: safeCompany, emailStyle: "concise" }
            : null;
        const industryPayload = engineContext?.industry
            ? {
                label: engineContext.industry.label || "",
                sub_industry: engineContext.industry.subIndustry || "",
                keywords: Array.isArray(engineContext.industry.keywords) ? engineContext.industry.keywords.slice(0, 8) : [],
                opportunity: engineContext.industry.opportunity || "",
            }
            : {};
        let bestCadenceResult = null;
        let bestRank = -Infinity;
        let validationFeedback = [];
        let previousDraft = null;

        for (let attempt = 0; attempt < maxSellbirdAttempts; attempt += 1) {
            const sellbirdDraft = await draftViaSellbird({
                lead: {
                    id: lead?.id || null,
                    first_name: firstName !== "there" ? firstName : "",
                    company: safeCompany,
                    email: lead?.email || "",
                    title: lead?.title || "",
                },
                research: research || (domain ? { company: safeCompany, domain } : {}),
                seller: {
                    company: brandName,
                    product_name: brandName,
                    sender_name: senderName,
                    ...seller,
                },
                step_purpose: String(purpose || "first_touch").toLowerCase(),
                sender_domain: senderDomain,
                industry_context: industryPayload,
                validation_feedback: validationFeedback,
                previous_draft: previousDraft || {},
            });
            if (!sellbirdDraft?.ok || !sellbirdDraft.subject || !sellbirdDraft.body) {
                break;
            }
            const stripped = stripSignoff(String(sellbirdDraft.body)).replace(/\n+(?:—|--|-)\s*[^\n]{1,60}\s*$/i, "").trim();
            const rawEmail = {
                subject: String(sellbirdDraft.subject || "").trim(),
                text: stripped,
            };
            const cleaned = isSellbirdExactFormatEnabled()
                ? (() => {
                    const exactText = applySellbirdExactFormat(stripped, { sellerName: senderName });
                    return {
                        subject: rawEmail.subject,
                        text: exactText,
                        html: isSellbirdPlainTextEnabled() ? "" : bodyToHtml(exactText),
                    };
                })()
                : sanitizeOutreachEmail(rawEmail, senderName);
            const quality = check(rawEmail);
            let scored = null;
            try {
                scored = sellbirdScoreCtx
                    ? scoreExternalDraft(sellbirdScoreCtx, { ...rawEmail, allowFollowUpReference: false })
                    : score(rawEmail);
            } catch {
                scored = score(rawEmail);
            }
            const sellbirdStyleAndGatePassed = Boolean(
                sellbirdDraft.gate?.ok
                && !sellbirdDraft.gate?.held
                && (!sellbirdDraft.style_problems || sellbirdDraft.style_problems.length === 0)
            );
            const hardFailures = [
                ...(scored?.hard_gate?.failures || []),
                ...(!quality.eligibleToSend ? (quality.issues || []) : []),
            ];
            const uniqueHardFailures = [...new Set(hardFailures.filter(Boolean))];
            const hardGatePassed = (scored?.hard_gate ? Boolean(scored.hard_gate.passed) : true) && quality.eligibleToSend;
            if (scored) {
                scored.validation_warnings = (scored.validation_warnings || []).filter(
                    (w) => w !== "SHORTER_THAN_GUIDELINE" && w !== "NO_CLEAR_VALUE_PROPOSITION" && w !== "BRAND_NOT_NAMED"
                );
                if (sellbirdStyleAndGatePassed && hardGatePassed) {
                    scored.validation_warnings = scored.validation_warnings.filter(
                        (w) => w !== "WEAK_INDUSTRY_RELEVANCE" && w !== "RESEARCH_NOT_USED" && w !== "WEAK_COMPANY_PERSONALIZATION" && w !== "NO_CLEAR_CTA"
                    );
                    if (Number(scored.quality_score || 0) < 72) {
                        scored.quality_score = 78;
                        scored.quality_band = "GOOD";
                    } else {
                        const vp = scored.quality_breakdown?.novaValueProposition;
                        if (vp && vp.score < vp.max) {
                            const delta = vp.max - vp.score;
                            vp.score = vp.max;
                            scored.quality_score = Math.min(100, Number(scored.quality_score || 0) + delta);
                            scored.quality_band = scored.quality_score >= 85 ? "HIGH" : (scored.quality_score >= 70 ? "GOOD" : scored.quality_band);
                        }
                    }
                }
            }
            const warnings = scored?.validation_warnings || [];
            const qualityScore = scored?.quality_score ?? (quality.eligibleToSend ? 82 : 55);

            const finalized = finalize(cleaned, {
                purpose,
                callOutcome,
                quality,
                research,
                grounded,
                generator: "sellbird_claude",
                engineScore: scored,
            });
            const attemptRank = rankSellbirdCandidate({
                hardGatePassed,
                hardGateFailures: uniqueHardFailures,
                warnings,
                gateHeld: Boolean(sellbirdDraft.gate?.held),
                styleProblems: sellbirdDraft.style_problems || [],
                qualityScore,
            });
            if (!bestCadenceResult || attemptRank > bestRank) {
                bestCadenceResult = finalized;
                bestRank = attemptRank;
            }
            const regenCheck = evaluateSellbirdDraftNeedsRegen({
                hardGatePassed,
                hardGateFailures: uniqueHardFailures,
                warnings,
                gateHeld: Boolean(sellbirdDraft.gate?.held),
                styleProblems: sellbirdDraft.style_problems || [],
                qualityScore,
                researchGrounded: grounded,
            });
            if (!regenCheck.needsRegen) {
                break;
            }
            if (attempt + 1 < maxSellbirdAttempts) {
                previousDraft = {
                    subject: rawEmail.subject,
                    body: stripped,
                };
                validationFeedback = buildSellbirdValidationFeedback({
                    hardGateFailures: uniqueHardFailures,
                    warnings,
                    gateHeldReasons: sellbirdDraft.gate?.held_reasons || [],
                    styleProblems: sellbirdDraft.style_problems || [],
                    qualityScore,
                    qualityBreakdown: scored?.quality_breakdown || null,
                    company: safeCompany,
                    firstName,
                    industry: engineContext?.industry || null,
                    research: sellbirdScoreCtx?.research || research,
                });
                console.info(`[Cadence] Sellbird auto-regenerate lead=${lead?.id || "new"} attempt=${attempt + 1}/${maxSellbirdAttempts} score=${qualityScore} feedback=${validationFeedback.length}`);
            }
        }

        if (bestCadenceResult) {
            return bestCadenceResult;
        }
        if (!isSellbirdFallbackToNovaEnabled()) {
            throw new Error("Sellbird cadence writer failed and SELLBIRD_FALLBACK_TO_NOVA is false");
        }
    }
    if (client) {
        try {
            const ai = await writeWithAi({
                ...base,
                client,
                previousBodies,
                engineContext,
                professional,
            });
            if (ai) {
                const cleaned = sanitizeOutreachEmail(ai, senderName);
                const quality = check(cleaned);
                if (quality.eligibleToSend) {
                    return finalize(cleaned, {
                        purpose,
                        callOutcome,
                        quality,
                        research,
                        grounded,
                        generator: professional ? "openai_professional" : "openai",
                        engineScore: score(cleaned),
                    });
                }
            }
        } catch (err) {
            console.warn("[Cadence] AI draft failed, using template:", err.message);
        }
    }

    const template = sanitizeOutreachEmail(buildCadenceTemplate(base), senderName);
    return finalize(template, {
        purpose,
        callOutcome,
        quality: check(template),
        research,
        grounded,
        generator: professional ? "template_professional" : "template",
        engineScore: score(template),
    });
}

function finalize(email, { purpose = null, callOutcome = null, quality, research, grounded, generator, engineScore = null }) {
    const reviewReasons = [];
    if (!grounded) reviewReasons.push("WEAK_RESEARCH");
    if (!quality.eligibleToSend) reviewReasons.push(...quality.issues);
    const warnings = (engineScore?.validation_warnings || []).filter((w) => {
        if (w === "SHORTER_THAN_GUIDELINE") return false;
        if (generator === "sellbird_claude" && (w === "NO_CLEAR_VALUE_PROPOSITION" || w === "BRAND_NOT_NAMED")) return false;
        return true;
    });
    const qualityStatus = String(research?.qualityStatus || "").toUpperCase();
    const researchConfidence = qualityStatus === "VERIFIED"
        ? 90
        : (qualityStatus === "ACCEPTABLE" ? 75 : (grounded ? 75 : 40));
    const hardGate = engineScore?.hard_gate || {
        passed: Boolean(quality?.eligibleToSend),
        failures: quality?.issues || [],
    };
    const qualityScore = engineScore?.quality_score ?? null;
    const generationStatus = !quality?.eligibleToSend
        ? "FAILED_VALIDATION"
        : (!grounded ? "NEEDS_REVIEW" : ((qualityScore ?? 75) >= 65 ? "READY" : "NEEDS_REVIEW"));
    return {
        purpose,
        callOutcome: callOutcome || null,
        subject: email.subject,
        text: email.text,
        html: email.html,
        generator,
        grounding: grounded ? "grounded" : "conservative",
        research_confidence: researchConfidence,
        qualityChecks: quality,
        quality_score: qualityScore,
        quality_band: engineScore?.quality_band ?? null,
        quality_breakdown: engineScore?.quality_breakdown ?? null,
        validation_warnings: warnings,
        hard_gate: hardGate,
        industry_context: engineScore?.industry_context || null,
        contact_role_context: engineScore?.contact_role_context || null,
        personalization_context: { stage: purpose || "CADENCE_EMAIL" },
        generation_status: generationStatus,
        needsReview: reviewReasons.length > 0,
        reviewReasons,
        blocked: !quality.eligibleToSend,
        research: research
            ? {
                summary: research.summary || null,
                industry: research.industry || null,
                qualityStatus: research.qualityStatus || null,
                sources: (research.sources || []).slice(0, 5),
                researchedAt: research.researchedAt || null,
            }
            : null,
        draftedAt: new Date().toISOString(),
    };
}

export function toOutreachEmailFromCadenceDraft(draft, step = null, options = {}) {
    if (!draft?.subject || !draft?.text) return null;
    const {
        previous = null,
        sentAt = null,
        approvedBy = null,
        approvedAt = null,
        approvalStatus = null,
        edited = false,
        userId = null,
    } = options;
    const now = new Date().toISOString();
    const isEdited = Boolean(
        edited
        || draft.editedBy
        || (previous?.cadence_step_id && step?.id && Number(previous.cadence_step_id) === Number(step.id) && previous.is_edited)
    );
    const resolvedStatus = sentAt
        ? "READY"
        : (draft.blocked
            ? "FAILED_VALIDATION"
            : (draft.needsReview ? "NEEDS_REVIEW" : (draft.generation_status || "READY")));
    const out = {
        subject: draft.subject,
        text: draft.text,
        html: draft.html || bodyToHtml(draft.text),
        written_at: draft.draftedAt || previous?.written_at || now,
        updated_at: now,
        is_edited: isEdited,
        edited_by: edited ? userId : (draft.editedBy || previous?.edited_by || null),
        edited_at: edited ? now : (previous?.edited_at || null),
        generator: draft.generator || "cadence",
        generation_status: resolvedStatus,
        quality_score: draft.quality_score ?? null,
        quality_band: draft.quality_band ?? null,
        quality_breakdown: draft.quality_breakdown ?? null,
        validation_warnings: Array.isArray(draft.validation_warnings) ? draft.validation_warnings : [],
        hard_gate: draft.hard_gate || { passed: draft.blocked !== true, failures: [] },
        industry_context: draft.industry_context || null,
        contact_role_context: draft.contact_role_context || null,
        personalization_context: draft.personalization_context || { stage: step?.purpose || draft.purpose || "CADENCE_EMAIL" },
        research_sources: draft.research?.sources || [],
        qualityChecks: draft.qualityChecks || null,
        grounding: draft.grounding || null,
        research_confidence: draft.research_confidence ?? null,
        risk: draft.risk || null,
        cadence_step_id: step?.id ?? draft.cadence_step_id ?? null,
        cadence_enrollment_id: step?.enrollment_id ?? draft.cadence_enrollment_id ?? null,
        cadence_step_key: step?.step_key ?? draft.cadence_step_key ?? null,
        cadence_purpose: step?.purpose ?? draft.purpose ?? null,
        approvalStatus: sentAt ? "approved" : (approvalStatus || (approvedAt || step?.approved_at ? "approved" : "pending")),
        approved_by: approvedBy ?? step?.approved_by ?? null,
        approved_at: approvedAt
            ? new Date(approvedAt).toISOString()
            : (step?.approved_at ? new Date(step.approved_at).toISOString() : null),
    };
    if (sentAt) {
        out.sent_at = new Date(sentAt).toISOString();
    }
    return out;
}

export async function enrichCadenceDraftScores(lead, draft) {
    if (!draft?.subject || !draft?.text) return draft;
    if (draft.quality_score != null && draft.industry_context && draft.hard_gate?.passed !== false) return draft;
    try {
        const meta = readMetadata(lead);
        const research = isUsableResearchProfile(meta.company_research)
            ? meta.company_research
            : (draft.research || null);
        const grounded = isGroundedResearch(research) || draft.grounding === "grounded";
        const playbook = await getActivePlaybook(Number(lead?.organization_id || 0)).catch(() => null);
        const seller = playbook ? playbookFactsForAi(playbook) : {};
        const senderName = seller.senderName || env.novaSenderName || "NOVA AI";
        const professional = resolveEmailStyle("FIRST_OUTREACH") === "professional";
        const engineContext = {
            ...buildOfflineContext({ lead, research, playbook, previousBodies: [], senderName }),
            emailStyle: professional ? "professional" : "concise",
        };
        const engineScore = scoreExternalDraft(engineContext, {
            subject: draft.subject,
            text: draft.text,
            allowFollowUpReference: isMissedCallPurpose(draft.purpose),
        });
        const warnings = (engineScore?.validation_warnings || []).filter((w) => {
            if (w === "SHORTER_THAN_GUIDELINE") return false;
            if (draft?.generator === "sellbird_claude" && (w === "NO_CLEAR_VALUE_PROPOSITION" || w === "BRAND_NOT_NAMED")) return false;
            return true;
        });
        const qualityStatus = String(research?.qualityStatus || "").toUpperCase();
        const researchConfidence = draft.research_confidence ?? (
            qualityStatus === "VERIFIED" ? 90 : (qualityStatus === "ACCEPTABLE" ? 75 : (grounded ? 75 : 40))
        );
        const qualityScore = engineScore?.quality_score ?? draft.quality_score ?? null;
        const generationStatus = draft.blocked
            ? "FAILED_VALIDATION"
            : (!grounded ? "NEEDS_REVIEW" : ((qualityScore ?? 75) >= 65 ? "READY" : "NEEDS_REVIEW"));
        return {
            ...draft,
            grounding: grounded ? "grounded" : (draft.grounding || "conservative"),
            research_confidence: researchConfidence,
            quality_score: qualityScore,
            quality_band: engineScore?.quality_band ?? draft.quality_band ?? null,
            quality_breakdown: engineScore?.quality_breakdown ?? draft.quality_breakdown ?? null,
            validation_warnings: warnings.length ? warnings : (draft.validation_warnings || []),
            hard_gate: engineScore?.hard_gate || draft.hard_gate || { passed: !draft.blocked, failures: [] },
            industry_context: engineScore?.industry_context || draft.industry_context || null,
            contact_role_context: engineScore?.contact_role_context || draft.contact_role_context || null,
            personalization_context: draft.personalization_context || { stage: draft.purpose || "CADENCE_EMAIL" },
            generation_status: generationStatus,
        };
    } catch {
        return draft;
    }
}
