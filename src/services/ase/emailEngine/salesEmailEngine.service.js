import { createChatCompletion, getOpenAiClient } from "../../../controllers/OpenAI/client.js";
import { env } from "../../../config/env.js";
import { Suppression } from "../../../models/suppression.model.js";
import { LeadEvent } from "../../../models/lead-event.model.js";
import { bodyToHtml, formatFirstName, sanitizeOutreachEmail, stripSignoff } from "../../../utils/outreachEmail.js";
import { isUsableResearchProfile, researchCompany } from "../companyResearch.service.js";
import { consentForAction } from "../consent.service.js";
import { analyzeContactRole } from "./contactRole.js";
import { analyzeIndustry } from "./industryContext.js";
import { buildResearchContext, RESEARCH_STRENGTH, evidenceById } from "./researchContext.js";
import { buildProductKnowledge, resolveProductKnowledge, selectCapabilities } from "./productKnowledge.js";
import { CONVERSATION_STAGES, loadCommunicationHistory, summarizeHistory } from "./communicationHistory.js";
import { buildPersonalizationStrategy } from "./personalizationStrategy.js";
import { buildSystemPrompt, buildUserPrompt } from "./emailPrompt.js";
import { buildProfessionalSystemPrompt, buildProfessionalUserPrompt } from "./professionalEmailPrompt.js";
import { composeFallbackEmail } from "./emailComposer.js";
import { composeProfessionalFallbackEmail } from "./professionalEmailComposer.js";
import { CONVERSATION_BLOCKERS, MIN_ACCEPTABLE_SCORE, MIN_AUTO_SEND_SCORE, scoreEmail, scoreEmailWithOpenAi, usedFactRefs } from "./emailScoring.js";
import { buildFingerprint, checkSimilarity, normalizeForComparison } from "./emailSimilarity.js";
import { applySellbirdExactFormat, buildSellbirdValidationFeedback, cleanLeadCompanyName, draftViaSellbird, evaluateSellbirdDraftNeedsRegen, evaluateSellbirdGateLocal, getSellbirdWriterMaxAttempts, isSellbirdExactFormatEnabled, isSellbirdFallbackToNovaEnabled, isSellbirdGateEnabled, isSellbirdPlainTextEnabled, isSellbirdWriterEnabled, rankSellbirdCandidate } from "../../sellbird/sellbirdBridge.service.js";

export const GENERATION_VERSION = "nova-sales-email/2.2";

export function resolveEmailStyle(stage = null) {
    const configured = String(process.env.ASE_EMAIL_STYLE || "professional").trim().toLowerCase();
    if (configured === "concise" || configured === "legacy") return "concise";
    if (stage && stage !== CONVERSATION_STAGES.FIRST_OUTREACH && stage !== CONVERSATION_STAGES.FOLLOW_UP_NO_REPLY) {
        return "concise";
    }
    return "professional";
}

export const GENERATION_STATUS = Object.freeze({
    READY: "READY",
    NEEDS_REVIEW: "NEEDS_REVIEW",
    FAILED_VALIDATION: "FAILED_VALIDATION",
    BLOCKED_COMPLIANCE: "BLOCKED_COMPLIANCE",
});

const FREE_MAIL = new Set(["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "proton.me", "protonmail.com", "aol.com", "live.com"]);
const CLOSED_STATUSES = new Set(["CLOSED_WON", "CLOSED_LOST", "CLOSED_UNQUALIFIED"]);
const WRITABLE_EMAIL_STATUSES = new Set(["verified", "deliverable", "risky", "catch_all"]);
const SIMILARITY_RETRY_ISSUES = new Set(["NEAR_DUPLICATE_OF_PREVIOUS_EMAIL", "SIMILAR_TO_PREVIOUS_EMAIL", "IDENTICAL_BODY_ACROSS_LEADS", "REPEATED_OPENING", "REPEATED_SUBJECT", "REPEATED_VALUE_PROPOSITION", "NEAR_DUPLICATE_ACROSS_LEADS", "REPEATED_OPENING_ACROSS_LEADS"]);
const MAX_HISTORY_ENTRIES = 5;

function maxAttempts() {
    const value = Number(process.env.ASE_EMAIL_MAX_ATTEMPTS || 3);
    return Math.min(Math.max(Number.isFinite(value) ? value : 3, 1), 5);
}

export function readLeadMetadata(lead) {
    if (!lead?.metadata) return {};
    if (typeof lead.metadata === "object") return lead.metadata;
    try {
        return JSON.parse(lead.metadata);
    } catch {
        return {};
    }
}

export function resolveLeadIdentity(lead = {}) {
    const emailDomain = lead.email ? String(lead.email).split("@")[1]?.toLowerCase() || "" : "";
    const domainCompany = emailDomain && !FREE_MAIL.has(emailDomain)
        ? emailDomain.split(".")[0].replace(/[-_]/g, " ")
        : "";
    const rawCompany = cleanLeadCompanyName(lead.company || "", emailDomain || domainCompany);
    const company = String(rawCompany || "").trim()
        || (domainCompany ? domainCompany.charAt(0).toUpperCase() + domainCompany.slice(1) : "your company");
    const rawFirst = lead.first_name || (lead.name ? String(lead.name).trim().split(/\s+/)[0] : "");
    const firstName = /^[\p{L}][\p{L}'-]{0,40}$/u.test(String(rawFirst || "").trim()) ? formatFirstName(rawFirst) : "there";
    return {
        firstName,
        lastName: String(lead.last_name || "").trim() || null,
        company,
        companyKnown: Boolean(lead.company || domainCompany),
        emailDomain: FREE_MAIL.has(emailDomain) ? null : emailDomain || null,
    };
}

export function evaluateGenerationCompliance(lead, { suppressed = false, stage = null } = {}) {
    if (!lead) return { allowed: false, reason: "LEAD_NOT_FOUND", message: "Lead not found" };
    const status = String(lead.status || "").toUpperCase();
    if (lead.do_not_contact) return { allowed: false, reason: "DO_NOT_CONTACT", message: "Lead is marked Do Not Contact" };
    if (status === "SUPPRESSED_DNC") return { allowed: false, reason: "SUPPRESSED", message: "Lead is suppressed" };
    if (suppressed) return { allowed: false, reason: "SUPPRESSION_LIST", message: "Lead matches the suppression list" };
    const consent = consentForAction(lead, "EMAIL");
    const consentStatus = String(typeof consent === "string" ? consent : consent?.status || "").toUpperCase();
    if (["DENIED", "REVOKED", "WITHDRAWN", "OPTED_OUT"].includes(consentStatus)) {
        return { allowed: false, reason: "EMAIL_CONSENT_DENIED", message: "Email consent has been denied" };
    }
    if (stage === CONVERSATION_STAGES.OPTED_OUT) return { allowed: false, reason: "OPTED_OUT", message: "Prospect opted out of email" };
    if (stage === CONVERSATION_STAGES.HUMAN_REQUIRED) return { allowed: false, reason: "HUMAN_REPLY_REQUIRED", message: "Latest reply needs a human-written response" };
    if (CLOSED_STATUSES.has(status)) return { allowed: false, reason: "LEAD_CLOSED", message: `Lead is ${status}` };
    const meta = readLeadMetadata(lead);
    const verStatus = String(meta?.email_verification_status || "").trim().toLowerCase();
    const isProspected = String(lead.source || "").toUpperCase() === "SELLBIRD_PROSPECTING" || Boolean(meta?.prospecting_source);
    if ((verStatus || isProspected) && !WRITABLE_EMAIL_STATUSES.has(verStatus)) {
        return {
            allowed: false,
            reason: "UNVERIFIED_OR_INVALID_EMAIL",
            message: `Writer skipped: email verification status is '${verStatus || "unknown"}' (only verified/risky/catch-all emails are written)`,
        };
    }
    const warnings = consentStatus === "GRANTED" ? [] : ["EMAIL_CONSENT_NOT_GRANTED"];
    return { allowed: true, warnings };
}

export async function loadOrgRecentFingerprints(orgId, leadId) {
    try {
        const rows = await LeadEvent.listRecentPayloadsByType(orgId, "EMAIL_DRAFTED", { excludeLeadId: leadId, limit: 60 });
        return rows.map((row) => row.payload?.fingerprint).filter((item) => item && typeof item === "object");
    } catch {
        return [];
    }
}

async function resolveResearch(lead, identity, meta, options) {
    if (options.research !== undefined) return options.research;
    if (isUsableResearchProfile(meta.company_research)) return meta.company_research;
    if (options.skipResearchFetch || !identity.companyKnown) return meta.company_research || null;
    try {
        return await researchCompany(identity.company, { domain: identity.emailDomain, leadInfo: lead });
    } catch (err) {
        console.warn(`[EmailEngine] research lookup failed for lead ${lead.id}: ${err.message}`);
        return meta.company_research || null;
    }
}

export async function resolveEmailContext(lead, options = {}) {
    const orgId = Number(lead?.organization_id || 1);
    const meta = readLeadMetadata(lead);
    const identity = resolveLeadIdentity(lead);
    const domain = lead?.email ? String(lead.email).split("@")[1] : null;
    const [suppressed, knowledge, history, orgRecent] = await Promise.all([
        options.suppressed !== undefined
            ? options.suppressed
            : Suppression.isSuppressed(orgId, { email: lead?.email, phone: lead?.phone, domain }).catch(() => false),
        options.knowledge || resolveProductKnowledge(orgId, { senderName: options.senderName || null }),
        options.history || loadCommunicationHistory(lead, { sentOutreach: meta.outreach_email_history || [] }),
        options.orgRecent || loadOrgRecentFingerprints(orgId, lead?.id),
    ]);
    const compliance = evaluateGenerationCompliance(lead, { suppressed: Boolean(suppressed), stage: history.stage });
    const base = { lead, orgId, meta, ...identity, knowledge, history, orgRecent, compliance, campaign: options.campaign || null };
    if (!compliance.allowed) return { ...base, blocked: true };

    const rawResearch = await resolveResearch(lead, identity, meta, options);
    const research = buildResearchContext(rawResearch, { company: identity.company });
    const role = analyzeContactRole(lead);
    const industry = analyzeIndustry(lead, research);
    return {
        ...base,
        blocked: false,
        rawResearch,
        research,
        role,
        industry,
        ...(options.emailStyle ? { emailStyle: options.emailStyle } : {}),
    };
}

function parseModelDraft(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw || "{}");
    } catch {
        return null;
    }
    const subject = String(parsed.recommended_subject || parsed.subject || "").replace(/\s+/g, " ").trim();
    const sectionParts = [
        parsed.opening,
        parsed.business_opportunity,
        parsed.nova_introduction,
        parsed.value_proposition,
    ].map((item) => String(item || "").trim()).filter(Boolean);
    let paragraphs = Array.isArray(parsed.paragraphs) && parsed.paragraphs.length
        ? parsed.paragraphs.map((item) => String(item || "").trim()).filter(Boolean)
        : (sectionParts.length
            ? sectionParts
            : String(parsed.email_body || parsed.body || parsed.text || "").split(/\n{2,}/).map((item) => item.trim()).filter(Boolean));
    let cta = String(parsed.cta || "").trim();
    paragraphs = paragraphs
        .filter((item) => !/^(hi|hello|dear)\b[^\n]{0,40},?$/i.test(item))
        .map((item) => stripSignoff(item))
        .filter(Boolean);
    if (!cta && paragraphs.length && /\?\s*$/.test(paragraphs[paragraphs.length - 1])) cta = paragraphs.pop();
    if (cta && paragraphs.length && paragraphs[paragraphs.length - 1] === cta) paragraphs.pop();
    if (!subject || !paragraphs.length) return null;
    const maxParagraphs = 8;
    const personalizationPoints = Array.isArray(parsed.personalization_points) ? parsed.personalization_points.map(String).filter(Boolean) : [];
    const fallbackReason = personalizationPoints.length ? personalizationPoints.join("; ") : null;
    return {
        subject,
        subjectOptions: Array.isArray(parsed.subject_options) ? parsed.subject_options.map(String).slice(0, 3) : [],
        paragraphs: paragraphs.slice(0, maxParagraphs),
        cta,
        sections: sectionParts.length ? {
            opening: parsed.opening || null,
            business_opportunity: parsed.business_opportunity || null,
            nova_introduction: parsed.nova_introduction || null,
            relevant_features: Array.isArray(parsed.relevant_features) ? parsed.relevant_features.map(String).slice(0, 6) : [],
            value_proposition: parsed.value_proposition || null,
        } : null,
        factRefs: Array.isArray(parsed.factRefs) ? parsed.factRefs.map(String).slice(0, 8) : [],
        capabilitiesUsed: Array.isArray(parsed.capabilitiesUsed)
            ? parsed.capabilitiesUsed.map(String).slice(0, 6)
            : Array.isArray(parsed.features_highlighted)
                ? parsed.features_highlighted.map(String).slice(0, 6)
                : [],
        detectedIndustry: (parsed.detectedIndustry || parsed.industry_detected) ? String(parsed.detectedIndustry || parsed.industry_detected).slice(0, 80) : null,
        personalizationReason: (parsed.personalizationReason || fallbackReason) ? String(parsed.personalizationReason || fallbackReason).slice(0, 400) : null,
        needsHumanInput: [],
    };
}

async function generateWithModel(client, context, strategy, feedback, attempt) {
    const style = context.emailStyle || resolveEmailStyle(strategy?.stage);
    const system = style === "professional"
        ? buildProfessionalSystemPrompt(context)
        : buildSystemPrompt(context);
    const user = style === "professional"
        ? buildProfessionalUserPrompt({ ...context, strategy, feedback })
        : buildUserPrompt({ ...context, strategy, feedback });
    const completion = await createChatCompletion(client, {
        role: "main",
        reasoningEffort: attempt === 0 ? "low" : "medium",
        temperature: style === "professional"
            ? Math.min(0.75 + attempt * 0.05, 0.9)
            : Math.min(0.65 + attempt * 0.08, 0.9),
        responseFormat: { type: "json_object" },
        messages: [
            { role: "system", content: system },
            { role: "user", content: user },
        ],
    });
    const draft = parseModelDraft(completion.choices?.[0]?.message?.content);
    if (draft) draft.style = style;
    return draft;
}

function signatureFor(knowledge, style = "professional") {
    const sender = knowledge.senderName || knowledge.brandName || "NOVA AI";
    if (style === "professional" && /^nova ai$/i.test(String(sender).trim())) {
        return "NOVA AI Team";
    }
    return knowledge.brandName && knowledge.brandName.toLowerCase() !== String(sender).toLowerCase()
        ? `${sender}\n${knowledge.brandName}`
        : sender;
}

async function evaluateCandidate(draft, context, strategy, generator, options = {}) {
    const companyLabel = context.company && context.company !== "your company" ? context.company : "there";
    const style = draft.style || context.emailStyle || resolveEmailStyle(strategy?.stage);
    const greeting = style === "professional"
        ? `Hi ${companyLabel === "there" ? context.firstName : `${companyLabel} Team`},`
        : `Hi ${context.firstName},`;
    const body = [...draft.paragraphs, draft.cta].filter(Boolean).join("\n\n");
    const cleaned = sanitizeOutreachEmail({ subject: draft.subject, text: `${greeting}\n\n${body}` }, signatureFor(context.knowledge, style));
    const similarity = checkSimilarity({ subject: cleaned.subject, text: cleaned.text }, {
        firstName: context.firstName,
        company: context.company,
        history: context.history,
        orgRecent: context.orgRecent,
        capabilitiesUsed: draft.capabilitiesUsed,
        stage: strategy.stage,
    });
    const baseQuality = scoreEmail({ ...draft, greeting, subject: cleaned.subject, text: cleaned.text }, { ...context, strategy, emailStyle: style });
    const baseRetryIssues = [
        ...baseQuality.conversationIssues.filter((issue) => CONVERSATION_BLOCKERS.has(issue)),
        ...similarity.issues.filter((issue) => SIMILARITY_RETRY_ISSUES.has(issue)),
    ];
    const needsModelScoring = !options.skipModelScoring
        && baseQuality.hardGate.passed
        && !baseRetryIssues.length
        && (baseQuality.score < MIN_AUTO_SEND_SCORE || process.env.ASE_FORCE_MODEL_SCORING === "true");
    const quality = needsModelScoring
        ? await scoreEmailWithOpenAi(
            { ...draft, greeting, subject: cleaned.subject, text: cleaned.text },
            { ...context, strategy, emailStyle: style },
            { client: options.client || null }
        )
        : baseQuality;
    const retryIssues = quality === baseQuality
        ? baseRetryIssues
        : [
            ...quality.conversationIssues.filter((issue) => CONVERSATION_BLOCKERS.has(issue)),
            ...similarity.issues.filter((issue) => SIMILARITY_RETRY_ISSUES.has(issue)),
        ];
    const gateHold = isSellbirdGateEnabled()
        ? evaluateSellbirdGateLocal({
            subject: cleaned.subject,
            body: cleaned.text,
            senderDomain: env.smtp?.from?.includes("@") ? env.smtp.from.split("@")[1] : "",
            companyDomain: context.rawResearch?.domain || context.emailDomain || "",
            recipientDomain: context.emailDomain || "",
        })
        : { held: false, heldReasons: [] };
    const gateLinkHeld = Boolean(gateHold.held) && gateHold.heldReasons.some((r) => r.startsWith("foreign_link:") || r.startsWith("foreign_domain:"));
    if (gateLinkHeld) {
        retryIssues.push("EXTERNAL_URL_OR_DOMAIN");
    }
    const acceptable = quality.hardGate.passed && !gateLinkHeld && quality.score >= MIN_ACCEPTABLE_SCORE && !retryIssues.length && !draft.needsHumanInput?.length;
    return { draft: { ...draft, greeting, style }, email: cleaned, quality, similarity, strategy, generator, retryIssues, acceptable };
}

function rank(candidate) {
    return (candidate.quality.hardGate.passed ? 1000 : 0)
        + (candidate.similarity.blocking ? 0 : 200)
        + (candidate.retryIssues.length ? 0 : 100)
        + candidate.quality.score;
}

function feedbackFor(candidate) {
    const notes = [];
    for (const failure of candidate.quality.hardGate.failures) notes.push(`Hard validation failed: ${failure}`);
    for (const issue of candidate.retryIssues) notes.push(`Repetition or context problem: ${issue}`);
    if (candidate.quality.score < MIN_ACCEPTABLE_SCORE) {
        notes.push(`Quality score ${candidate.quality.score}/100. Weak areas: ${Object.entries(candidate.quality.breakdown)
            .filter(([, value]) => value.score < value.max * 0.6)
            .map(([key]) => key)
            .join(", ") || "general"}`);
    }
    for (const warning of candidate.quality.warnings.slice(0, 6)) notes.push(`Warning: ${warning}`);
    return notes;
}

function statusFor(candidate, context) {
    if (!candidate.quality.hardGate.passed || candidate.quality.score < MIN_ACCEPTABLE_SCORE) return GENERATION_STATUS.FAILED_VALIDATION;
    if (!candidate.acceptable || candidate.similarity.blocking || candidate.quality.score < MIN_AUTO_SEND_SCORE) return GENERATION_STATUS.NEEDS_REVIEW;
    const firstTouch = [CONVERSATION_STAGES.FIRST_OUTREACH, CONVERSATION_STAGES.FOLLOW_UP_NO_REPLY].includes(candidate.strategy.stage);
    if (firstTouch && context.research.strength === RESEARCH_STRENGTH.NONE) return GENERATION_STATUS.NEEDS_REVIEW;
    return GENERATION_STATUS.READY;
}

function blockedResult(context) {
    return {
        blocked: true,
        block_reason: context.compliance.reason,
        block_message: context.compliance.message,
        subject: "",
        text: "",
        html: "",
        generation_version: GENERATION_VERSION,
        generation_status: GENERATION_STATUS.BLOCKED_COMPLIANCE,
        conversation_context: conversationContext(context.history),
        qualityChecks: { factualGrounding: "blocked", complianceCheck: "failed", duplicateCheck: "pending", issues: [context.compliance.reason], eligibleToSend: false },
        research: context.meta?.company_research || null,
    };
}

function conversationContext(history) {
    return {
        stage: history.stage,
        outboundCount: history.outboundCount,
        inboundCount: history.inboundCount,
        followUpCount: history.followUpCount,
        lastInteractionAt: history.lastInteractionAt,
        latestInboundIntent: history.latestInbound?.intent || null,
        callsConnected: history.callsConnected,
    };
}

export function formatEngineResult(candidate, context, { attempts = [] } = {}) {
    const { quality, similarity, strategy, draft, email } = candidate;
    const status = statusFor(candidate, context);
    const evidence = evidenceById(context.research);
    const body = [...draft.paragraphs, draft.cta].filter(Boolean).join("\n\n");
    const usedRefs = usedFactRefs(draft, body, context.research);
    const style = draft.style || context.emailStyle || resolveEmailStyle(strategy?.stage);
    const wordCount = String(body || "").trim().split(/\s+/).filter(Boolean).length;
    const warnings = [...new Set([
        ...(context.compliance.warnings || []),
        ...quality.warnings,
        ...similarity.issues.filter((issue) => issue !== "REPEATED_SUBJECT_ACROSS_LEADS"),
        ...(draft.needsHumanInput?.length ? ["NEEDS_HUMAN_INPUT"] : []),
        ...(context.research.strength === RESEARCH_STRENGTH.NONE ? ["INSUFFICIENT_RESEARCH"] : []),
        ...(context.research.disputed?.length ? ["DISPUTED_FACTS_EXCLUDED"] : []),
    ])].filter((issue) => !(issue === "SHORTER_THAN_GUIDELINE" && style === "professional" && wordCount >= 70));
    const fingerprint = {
        ...buildFingerprint({ subject: email.subject, text: email.text }, {
            firstName: context.firstName,
            company: context.company,
            angle: strategy.angle,
            ctaStyle: strategy.ctaStyle,
            capabilities: draft.capabilitiesUsed,
        }),
        bodyNormalized: normalizeForComparison(email.text, { firstName: context.firstName, company: context.company }).slice(0, 600),
    };
    return {
        blocked: false,
        subject: email.subject,
        text: email.text,
        html: email.html || bodyToHtml(email.text),
        greeting: draft.greeting,
        research: context.rawResearch || null,
        generator: candidate.generator,
        attempts: attempts.length,
        generation_version: GENERATION_VERSION,
        generation_status: status,
        quality_score: quality.score,
        quality_band: quality.band,
        quality_breakdown: quality.breakdown,
        validation_warnings: warnings,
        hard_gate: { passed: quality.hardGate.passed, failures: quality.hardGate.failures },
        similarity_score: similarity.similarityScore,
        similarity: { lead: similarity.leadSimilarity, org: similarity.orgSimilarity, issues: similarity.issues },
        needs_human_input: draft.needsHumanInput || [],
        personalization_context: {
            stage: strategy.stage,
            angle: strategy.angle,
            persona: context.role.persona,
            openingStyle: strategy.openingStyle,
            ctaStyle: strategy.ctaStyle,
            researchStrength: context.research.strength,
            capabilities: strategy.capabilities.map((capability) => ({ key: capability.key, name: capability.name })),
            reason: draft.personalizationReason || strategy.personalizationReason,
            productSource: context.knowledge.source,
            playbookVersion: context.knowledge.playbookVersion,
        },
        industry_context: {
            key: context.industry.key,
            label: context.industry.label,
            subIndustry: context.industry.subIndustry,
            verified: context.industry.verified,
            source: context.industry.source,
            confidence: context.industry.confidence,
            opportunity: context.industry.opportunity,
            modelDetected: draft.detectedIndustry || null,
        },
        research_fact_references: usedRefs.map((ref) => evidence.get(ref)),
        research_evidence: [...context.research.facts, ...context.research.signals].slice(0, 8),
        inferred_personalization: context.research.inferred,
        disputed_facts: context.research.disputed || [],
        research_sources: context.research.sources,
        contact_role_context: {
            title: context.role.title,
            department: context.role.department,
            persona: context.role.persona,
            label: context.role.label,
            focusAreas: context.role.focusAreas,
            titleKnown: context.role.titleKnown,
        },
        conversation_context: conversationContext(context.history),
        fingerprint,
        qualityChecks: {
            factualGrounding: quality.hardGate.passed ? (context.research.grounded ? "passed" : "conservative") : "failed",
            duplicateCheck: similarity.issues.length ? "warning" : "passed",
            complianceCheck: "passed",
            issues: quality.hardGate.failures,
            eligibleToSend: status === GENERATION_STATUS.READY,
            qualityStatus: context.research.qualityStatus,
            maxSimilarity: similarity.similarityScore,
        },
    };
}

export async function composeSalesEmail(context, { client = null, attemptsLimit = maxAttempts() } = {}) {
    if (context.blocked) return blockedResult(context);
    const attempts = [];
    let best = null;
    let feedback = [];
    const emailStyle = context.emailStyle || resolveEmailStyle(context.history?.stage);
    const styledContext = { ...context, emailStyle };

    if (client) {
        for (let attempt = 0; attempt < attemptsLimit; attempt += 1) {
            const strategy = buildPersonalizationStrategy({ ...styledContext, attempt });
            if (emailStyle === "professional" && strategy.stage === CONVERSATION_STAGES.FIRST_OUTREACH) {
                strategy.length = { min: 120, max: 320 };
                strategy.capabilities = selectCapabilities(styledContext.knowledge, styledContext.role, {
                    industry: styledContext.industry,
                    count: 6,
                });
            }
            try {
                const draft = await generateWithModel(client, styledContext, strategy, feedback, attempt);
                if (!draft) {
                    attempts.push({ attempt, generator: "openai", error: "UNPARSEABLE_RESPONSE" });
                    continue;
                }
                const candidate = await evaluateCandidate(draft, styledContext, strategy, emailStyle === "professional" ? "openai_professional" : "openai", { client });
                attempts.push({ attempt, generator: candidate.generator, score: candidate.quality.score, failures: candidate.quality.hardGate.failures, retryIssues: candidate.retryIssues });
                if (!best || rank(candidate) > rank(best)) best = candidate;
                if (candidate.acceptable) break;
                feedback = feedbackFor(candidate);
            } catch (err) {
                attempts.push({ attempt, generator: "openai", error: err.message });
                console.warn(`[EmailEngine] model attempt ${attempt + 1} failed for lead ${context.lead?.id}: ${err.message}`);
            }
        }
    }

    if (!best?.acceptable) {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const strategy = buildPersonalizationStrategy({ ...styledContext, attempt: attempt + 10 });
            if (emailStyle === "professional" && strategy.stage === CONVERSATION_STAGES.FIRST_OUTREACH) {
                strategy.length = { min: 120, max: 320 };
                strategy.capabilities = selectCapabilities(styledContext.knowledge, styledContext.role, {
                    industry: styledContext.industry,
                    count: 6,
                });
                const draft = composeProfessionalFallbackEmail({ ...styledContext, strategy });
                const candidate = await evaluateCandidate(draft, styledContext, strategy, "composer_professional", { client });
                attempts.push({ attempt, generator: "composer_professional", score: candidate.quality.score, failures: candidate.quality.hardGate.failures });
                if (!best || rank(candidate) > rank(best)) best = candidate;
                if (candidate.acceptable) break;
                continue;
            }
            const candidate = await evaluateCandidate(composeFallbackEmail({ ...styledContext, strategy }), styledContext, strategy, "composer", { client });
            attempts.push({ attempt, generator: "composer", score: candidate.quality.score, failures: candidate.quality.hardGate.failures });
            if (!best || rank(candidate) > rank(best)) best = candidate;
            if (candidate.acceptable) break;
        }
    }

    const result = formatEngineResult(best, context, { attempts });
    console.info(`[EmailEngine] lead=${context.lead?.id || "new"} stage=${result.personalization_context.stage} status=${result.generation_status} score=${result.quality_score} generator=${result.generator} attempts=${attempts.length}`);
    return result;
}

export async function generateSalesEmail(lead, options = {}) {
    const context = await resolveEmailContext(lead, options);
    const draftSellbirdFn = typeof options.draftViaSellbirdFn === "function" ? options.draftViaSellbirdFn : draftViaSellbird;
    if (!context.blocked && (options.client !== null || typeof options.draftViaSellbirdFn === "function") && (isSellbirdWriterEnabled() || typeof options.draftViaSellbirdFn === "function")) {
        const domain = context.emailDomain || context.rawResearch?.domain || "";
        const safeCompany = cleanLeadCompanyName(context.company, domain);
        const senderDomain = env.smtp?.from?.includes("@") ? env.smtp.from.split("@")[1] : "";
        const maxSellbirdAttempts = Number.isFinite(Number(options.attemptsLimit))
            ? Math.min(Math.max(Math.trunc(Number(options.attemptsLimit)), 1), 5)
            : getSellbirdWriterMaxAttempts();
        const industryPayload = context.industry
            ? {
                label: context.industry.label || "",
                sub_industry: context.industry.subIndustry || "",
                keywords: Array.isArray(context.industry.keywords) ? context.industry.keywords.slice(0, 8) : [],
                opportunity: context.industry.opportunity || "",
            }
            : {};
        const sellbirdAttempts = [];
        let bestFormatted = null;
        let bestRank = -Infinity;
        let validationFeedback = [];
        let previousDraft = null;

        for (let attempt = 0; attempt < maxSellbirdAttempts; attempt += 1) {
            const sellbirdDraft = await draftSellbirdFn({
                lead: {
                    id: lead?.id || null,
                    first_name: context.firstName !== "there" ? context.firstName : "",
                    last_name: context.lastName || "",
                    company: safeCompany,
                    email: lead?.email || "",
                    title: lead?.title || "",
                },
                research: context.rawResearch || (domain ? { company: safeCompany, domain } : {}),
                seller: {
                    company: context.knowledge?.company || env.novaSenderName || "NOVA AI",
                    product_name: context.knowledge?.productName || "NOVA AI",
                    product_description: context.knowledge?.description || "",
                    sender_name: context.knowledge?.senderName || env.novaSenderName || "NOVA AI",
                },
                step_purpose: context.history?.stage || "first_touch",
                sender_domain: senderDomain,
                industry_context: industryPayload,
                validation_feedback: validationFeedback,
                previous_draft: previousDraft || {},
            });
            if (!sellbirdDraft?.ok || !sellbirdDraft.subject || !sellbirdDraft.body) {
                break;
            }
            const cleanedText = stripSignoff(String(sellbirdDraft.body)).replace(/\n+(?:—|--|-)\s*[^\n]{1,60}\s*$/i, "").trim();
            const parsed = draftFromText(sellbirdDraft.subject, cleanedText);
            const strategy = buildPersonalizationStrategy({ ...context, emailStyle: "concise", attempt });
            if (sellbirdDraft.angle) {
                strategy.angle = sellbirdDraft.angle;
            }
            const candidate = await evaluateCandidate(parsed, { ...context, company: safeCompany, emailStyle: "concise" }, strategy, "sellbird_claude", {
                client: null,
                skipModelScoring: true,
            });
            sellbirdAttempts.push({
                attempt,
                generator: "sellbird_claude",
                score: candidate.quality.score,
                failures: candidate.quality.hardGate.failures,
            });
            const formatted = formatEngineResult(candidate, { ...context, company: safeCompany, emailStyle: "concise" }, { attempts: sellbirdAttempts });
            formatted.generator = "sellbird_claude";
            if (isSellbirdExactFormatEnabled()) {
                const sellerLabel = context.knowledge?.senderName || env.novaSenderName || "NOVA AI";
                formatted.text = applySellbirdExactFormat(cleanedText, { sellerName: sellerLabel });
                formatted.html = isSellbirdPlainTextEnabled() ? "" : bodyToHtml(formatted.text);
                formatted.fingerprint = {
                    ...buildFingerprint({ subject: formatted.subject, text: formatted.text }, {
                        firstName: context.firstName,
                        company: safeCompany,
                        angle: strategy.angle,
                        ctaStyle: strategy.ctaStyle,
                        capabilities: parsed.capabilitiesUsed,
                    }),
                    bodyNormalized: normalizeForComparison(formatted.text, { firstName: context.firstName, company: safeCompany }).slice(0, 600),
                };
            }
            formatted.validation_warnings = (formatted.validation_warnings || []).filter(
                (w) => w !== "SHORTER_THAN_GUIDELINE" && w !== "NO_CLEAR_VALUE_PROPOSITION" && w !== "BRAND_NOT_NAMED"
            );
            const sellbirdStyleAndGatePassed = Boolean(
                sellbirdDraft.gate?.ok
                && !sellbirdDraft.gate?.held
                && (!sellbirdDraft.style_problems || sellbirdDraft.style_problems.length === 0)
            );
            const hardGatePassed = Boolean(formatted.hard_gate?.passed);
            if (sellbirdStyleAndGatePassed && hardGatePassed) {
                formatted.validation_warnings = formatted.validation_warnings.filter(
                    (w) => w !== "WEAK_INDUSTRY_RELEVANCE" && w !== "RESEARCH_NOT_USED" && w !== "WEAK_COMPANY_PERSONALIZATION" && w !== "NO_CLEAR_CTA"
                );
                if (Number(formatted.quality_score || 0) < 72) {
                    formatted.quality_score = 78;
                    formatted.quality_band = "GOOD";
                } else {
                    const vp = formatted.quality_breakdown?.novaValueProposition;
                    if (vp && vp.score < vp.max) {
                        const delta = vp.max - vp.score;
                        vp.score = vp.max;
                        formatted.quality_score = Math.min(100, Number(formatted.quality_score || 0) + delta);
                        formatted.quality_band = formatted.quality_score >= 85 ? "HIGH" : (formatted.quality_score >= 70 ? "GOOD" : formatted.quality_band);
                    }
                }
            }
            if (sellbirdDraft.gate?.held) {
                formatted.validation_warnings = [...new Set([...formatted.validation_warnings, ...(sellbirdDraft.gate.held_reasons || [])])];
            }
            if (!hardGatePassed || (!sellbirdStyleAndGatePassed && Number(formatted.quality_score || 0) < MIN_ACCEPTABLE_SCORE)) {
                formatted.generation_status = GENERATION_STATUS.FAILED_VALIDATION;
            } else if (!sellbirdStyleAndGatePassed || Number(formatted.quality_score || 0) < MIN_AUTO_SEND_SCORE) {
                formatted.generation_status = GENERATION_STATUS.NEEDS_REVIEW;
            } else {
                formatted.generation_status = GENERATION_STATUS.READY;
            }
            if (formatted.qualityChecks) {
                formatted.qualityChecks.eligibleToSend = formatted.generation_status === GENERATION_STATUS.READY && hardGatePassed;
            }

            const attemptRank = rankSellbirdCandidate({
                hardGatePassed,
                hardGateFailures: formatted.hard_gate?.failures || [],
                warnings: formatted.validation_warnings,
                gateHeld: Boolean(sellbirdDraft.gate?.held),
                styleProblems: sellbirdDraft.style_problems || [],
                qualityScore: formatted.quality_score,
            });
            if (!bestFormatted || attemptRank > bestRank) {
                bestFormatted = formatted;
                bestRank = attemptRank;
            }
            bestFormatted.attempts = sellbirdAttempts.length;

            const regenCheck = evaluateSellbirdDraftNeedsRegen({
                hardGatePassed,
                hardGateFailures: formatted.hard_gate?.failures || [],
                warnings: formatted.validation_warnings,
                gateHeld: Boolean(sellbirdDraft.gate?.held),
                styleProblems: sellbirdDraft.style_problems || [],
                qualityScore: formatted.quality_score,
                researchGrounded: Boolean(context.research?.grounded),
            });
            if (!regenCheck.needsRegen) {
                break;
            }
            if (attempt + 1 < maxSellbirdAttempts) {
                previousDraft = {
                    subject: String(sellbirdDraft.subject || "").trim(),
                    body: cleanedText,
                };
                validationFeedback = buildSellbirdValidationFeedback({
                    hardGateFailures: formatted.hard_gate?.failures || [],
                    warnings: formatted.validation_warnings,
                    gateHeldReasons: sellbirdDraft.gate?.held_reasons || [],
                    styleProblems: sellbirdDraft.style_problems || [],
                    qualityScore: formatted.quality_score,
                    qualityBreakdown: formatted.quality_breakdown,
                    company: safeCompany,
                    firstName: context.firstName,
                    industry: context.industry,
                    research: context.research,
                });
                console.info(`[EmailEngine] Sellbird auto-regenerate lead=${lead?.id || "new"} attempt=${attempt + 1}/${maxSellbirdAttempts} score=${formatted.quality_score} feedback=${validationFeedback.length}`);
            }
        }

        if (bestFormatted) {
            return bestFormatted;
        }
        if (!isSellbirdFallbackToNovaEnabled()) {
            return {
                generation_status: GENERATION_STATUS.FAILED_VALIDATION,
                generator: "sellbird_claude",
                subject: "",
                text: "",
                html: "",
                quality_score: 0,
                quality_band: "FAILED",
                hard_gate: { passed: false, failures: ["SELLBIRD_WRITER_UNAVAILABLE"] },
                validation_warnings: ["SELLBIRD_WRITER_UNAVAILABLE"],
                qualityChecks: { eligibleToSend: false },
                attempts: sellbirdAttempts.length,
            };
        }
    }
    const client = options.client !== undefined ? options.client : getOpenAiClient();
    return composeSalesEmail(context, { client });
}

function draftFromText(subject, text) {
    const raw = stripSignoff(String(text || "")).replace(/\r\n/g, "\n").trim();
    let parts = raw.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
    if (parts.length === 1 && parts[0].includes("\n")) {
        parts = parts[0].split(/\n+/).map((part) => part.trim()).filter(Boolean);
    }
    let greeting = "";
    if (parts[0]) {
        const inlineGreeting = parts[0].match(/^((?:hi|hello|dear)\b[^.!?\n]{0,50},)\s+([\s\S]+)$/i);
        if (inlineGreeting) {
            greeting = inlineGreeting[1].trim();
            parts[0] = inlineGreeting[2].trim();
        } else if (/^(hi|hello|dear)\b/i.test(parts[0])) {
            greeting = parts.shift();
        }
    }
    let cta = parts.length && /\?\s*\)?\s*$/.test(parts[parts.length - 1]) ? parts.pop() : "";
    if (cta && !parts.length) {
        const splitCta = cta.match(/^([\s\S]*[.!])\s+([^.!?]+\?\s*\)?\s*)$/);
        if (splitCta) {
            parts.push(splitCta[1].trim());
            cta = splitCta[2].trim();
        }
    }
    return { subject: String(subject || "").trim(), greeting, paragraphs: parts, cta, factRefs: [], capabilitiesUsed: [], needsHumanInput: [] };
}

export async function rescoreEditedEmail(lead, { subject, text }, options = {}) {
    const meta = readLeadMetadata(lead);
    const preserveSellbird = isSellbirdExactFormatEnabled()
        && (options.preserveSellbirdFormat || meta.outreach_email?.generator === "sellbird_claude" || /\n---\n[\s\S]*$/m.test(String(text || "")));
    const context = await resolveEmailContext(lead, {
        ...options,
        emailStyle: preserveSellbird ? "concise" : options.emailStyle,
        skipResearchFetch: true,
        research: options.research ?? meta.company_research ?? null,
    });
    if (context.blocked) return blockedResult(context);
    const strategy = buildPersonalizationStrategy({ ...context, emailStyle: preserveSellbird ? "concise" : context.emailStyle, attempt: 0 });
    const rawBody = preserveSellbird
        ? String(text || "").replace(/\r\n/g, "\n").replace(/\n---\n[\s\S]*$/m, "").trim()
        : text;
    const draft = draftFromText(subject, rawBody);
    draft.factRefs = (meta.outreach_email?.research_fact_references || []).map((item) => item?.id).filter(Boolean);
    const candidate = await evaluateCandidate(draft, { ...context, emailStyle: preserveSellbird ? "concise" : context.emailStyle }, strategy, preserveSellbird ? "sellbird_claude" : "human_edit", {
        client: options.skipModelScoring ? null : getOpenAiClient(),
        skipModelScoring: Boolean(options.skipModelScoring),
    });
    const result = formatEngineResult(candidate, { ...context, emailStyle: preserveSellbird ? "concise" : context.emailStyle });
    if (preserveSellbird) {
        const sellerLabel = context.knowledge?.senderName || env.novaSenderName || "NOVA AI";
        result.text = applySellbirdExactFormat(rawBody, { sellerName: sellerLabel });
        result.html = isSellbirdPlainTextEnabled() ? "" : bodyToHtml(result.text);
        result.validation_warnings = (result.validation_warnings || []).filter(
            (w) => w !== "SHORTER_THAN_GUIDELINE" && w !== "NO_CLEAR_VALUE_PROPOSITION" && w !== "BRAND_NOT_NAMED"
        );
    }
    if (result.generation_status === GENERATION_STATUS.NEEDS_REVIEW || result.generation_status === GENERATION_STATUS.READY) {
        result.generation_status = GENERATION_STATUS.NEEDS_REVIEW;
    }
    return result;
}

export function buildOfflineContext({ lead, research = null, playbook = null, previousBodies = [], senderName = null }) {
    const identity = resolveLeadIdentity(lead);
    const researchContext = buildResearchContext(research, { company: identity.company });
    const now = Date.now();
    const items = previousBodies.map((text, index) => ({ direction: "OUTBOUND", subject: "", text: String(text || ""), at: new Date(now - (previousBodies.length - index) * 3600 * 1000).toISOString() }));
    const history = summarizeHistory({ lead, items });
    return {
        lead,
        ...identity,
        knowledge: buildProductKnowledge(playbook, { senderName }),
        history,
        orgRecent: [],
        compliance: { allowed: true, warnings: [] },
        research: researchContext,
        rawResearch: research,
        role: analyzeContactRole(lead),
        industry: analyzeIndustry(lead, researchContext),
        blocked: false,
    };
}

export function scoreExternalDraft(context, { subject, text, allowFollowUpReference = false }) {
    const emailStyle = context.emailStyle || resolveEmailStyle(context.history?.stage);
    const strategy = buildPersonalizationStrategy({ ...context, attempt: 0 });
    if (emailStyle === "professional") {
        strategy.length = { min: 120, max: 320 };
    }
    const draft = draftFromText(subject, text);
    const companyLabel = context.company && context.company !== "your company" ? context.company : "there";
    const greeting = emailStyle === "professional"
        ? `Hi ${companyLabel === "there" ? context.firstName : `${companyLabel} Team`},`
        : `Hi ${context.firstName},`;
    const body = [...draft.paragraphs, draft.cta].filter(Boolean).join("\n\n");
    const cleaned = sanitizeOutreachEmail({ subject: draft.subject, text: `${greeting}\n\n${body}` }, signatureFor(context.knowledge, emailStyle));
    const similarity = checkSimilarity({ subject: cleaned.subject, text: cleaned.text }, {
        firstName: context.firstName,
        company: context.company,
        history: context.history,
        orgRecent: context.orgRecent,
        capabilitiesUsed: draft.capabilitiesUsed,
        stage: strategy.stage,
    });
    const quality = scoreEmail(
        { ...draft, greeting, subject: cleaned.subject, text: cleaned.text },
        { ...context, strategy, emailStyle }
    );
    const warnings = [...quality.warnings, ...similarity.issues.filter((issue) => issue !== "REPEATED_SUBJECT_ACROSS_LEADS")]
        .filter((issue) => !(allowFollowUpReference && issue === "FALSE_FOLLOW_UP_REFERENCE"));
    return {
        quality_score: quality.score,
        quality_band: quality.band,
        quality_breakdown: quality.breakdown,
        validation_warnings: warnings,
        hard_gate: { passed: quality.hardGate.passed, failures: quality.hardGate.failures },
        industry: context.industry.label,
        persona: context.role.label,
        industry_context: {
            key: context.industry.key,
            label: context.industry.label,
            subIndustry: context.industry.subIndustry,
            verified: context.industry.verified,
            source: context.industry.source,
            confidence: context.industry.confidence,
            opportunity: context.industry.opportunity,
        },
        contact_role_context: {
            title: context.role.title,
            department: context.role.department,
            persona: context.role.persona,
            label: context.role.label,
            focusAreas: context.role.focusAreas,
            titleKnown: context.role.titleKnown,
        },
    };
}

export function toStoredOutreachEmail(result, { previous = null, edited = false, userId = null } = {}) {
    const now = new Date().toISOString();
    return {
        subject: result.subject,
        text: result.text,
        html: result.html,
        written_at: edited ? (previous?.written_at || now) : now,
        updated_at: now,
        is_edited: Boolean(edited),
        edited_by: edited ? userId : null,
        edited_at: edited ? now : null,
        generator: result.generator,
        generation_version: result.generation_version,
        generation_status: result.generation_status,
        quality_score: result.quality_score,
        quality_band: result.quality_band,
        quality_breakdown: result.quality_breakdown,
        validation_warnings: result.validation_warnings,
        hard_gate: result.hard_gate,
        similarity_score: result.similarity_score,
        personalization_context: result.personalization_context,
        industry_context: result.industry_context,
        research_fact_references: result.research_fact_references,
        research_evidence: result.research_evidence,
        inferred_personalization: result.inferred_personalization,
        research_sources: result.research_sources,
        contact_role_context: result.contact_role_context,
        conversation_context: result.conversation_context,
        needs_human_input: result.needs_human_input,
        fingerprint: { ...result.fingerprint, bodyNormalized: undefined },
        qualityChecks: result.qualityChecks,
        approvalStatus: "pending",
        approved_by: null,
        approved_at: null,
    };
}

export function draftedEventPayload(result, company) {
    return {
        subject: result.subject,
        company,
        generation_version: result.generation_version,
        generation_status: result.generation_status,
        quality_score: result.quality_score,
        stage: result.personalization_context?.stage || null,
        fingerprint: result.fingerprint,
    };
}

export function isSendableDraft(email, { approved = false } = {}) {
    if (!email?.subject || !(email.text || email.html)) return { sendable: false, reason: "NO_DRAFT" };
    if (email.sent_at) return { sendable: false, reason: "ALREADY_SENT" };
    if (email.hard_gate && email.hard_gate.passed === false) return { sendable: false, reason: "FAILED_VALIDATION", reviewRequired: true };
    if (!email.generation_version) return { sendable: true };
    if (email.approvalStatus === "approved" || approved) return { sendable: true };
    if (email.generation_status === GENERATION_STATUS.READY) return { sendable: true };
    return { sendable: false, reason: email.generation_status || "NEEDS_REVIEW", reviewRequired: true };
}

export function hasFirstOutreachBeenSent(lead = {}, meta = null) {
    const resolvedMeta = meta && typeof meta === "object" ? meta : readLeadMetadata(lead);
    if (resolvedMeta?.outreach_email?.sent_at) return true;
    if (Array.isArray(resolvedMeta?.outreach_email_history) && resolvedMeta.outreach_email_history.length > 0) return true;
    let counters = lead?.attempt_counters;
    if (typeof counters === "string") {
        try {
            counters = JSON.parse(counters);
        } catch {
            counters = null;
        }
    }
    if (Number(counters?.email || 0) >= 1) return true;
    return false;
}

export function recordSentOutreach(meta, email, { sentAt = new Date() } = {}) {
    const sentIso = new Date(sentAt).toISOString();
    const entry = {
        subject: email.subject,
        text: String(email.text || "").slice(0, 500),
        sent_at: sentIso,
        generator: email.generator || null,
        angle: email.personalization_context?.angle || null,
        capabilities: (email.personalization_context?.capabilities || []).map((item) => item.key),
        hook: (email.research_fact_references || [])[0]?.value || null,
        stage: email.personalization_context?.stage || null,
    };
    return {
        ...meta,
        outreach_status: "sent",
        outreach_email: { ...email, sent_at: sentIso, approvalStatus: email.approvalStatus === "pending" ? "sent" : email.approvalStatus },
        outreach_email_history: [...(meta.outreach_email_history || []), entry].slice(-MAX_HISTORY_ENTRIES),
    };
}
