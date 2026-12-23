import { env } from "../../config/env.js";
import { ensureSellbirdService } from "./sellbirdServiceProcess.js";
import { stripSignoff } from "../../utils/outreachEmail.js";

const PAYMENT_SOLICITATION_PATTERNS = [
    /\b(?:wire transfer|bank transfer|routing number|account number|iban|swift code)\b/i,
    /\b(?:bitcoin|ethereum|usdt|crypto wallet|wallet address|gift card|zelle|venmo)\b/i,
];

const PROMPT_LEAK_MARKERS = [
    "<untrusted_data",
    "[/untrusted_data]",
    "sellbird/prompts",
    "sellbird/skills",
    "return valid json only",
];

const URL_RE = /https?:\/\/[^\s<>"')]+/gi;
const BARE_DOMAIN_RE = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|co|dev|app|us|uk|in|de|ca)\b(?:\/[^\s<>"')]*)?/gi;
const PHONE_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}/g;

function isTestRun() {
    if (String(process.env.SELLBIRD_FORCE_IN_TESTS || "").toLowerCase() === "true") {
        return false;
    }
    return process.env.NODE_ENV === "test" || typeof process.env.NODE_TEST_CONTEXT !== "undefined";
}

export function isSellbirdEnabled() {
    if (isTestRun()) return false;
    return String(process.env.SELLBIRD_ENABLED || "").toLowerCase() === "true";
}

export function isSellbirdAiEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_USE_FOR_AI || "true").toLowerCase() !== "false";
}

export function isSellbirdWriterEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_USE_FOR_WRITER || "false").toLowerCase() === "true";
}

export function isSellbirdResearchEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_USE_FOR_RESEARCH || "true").toLowerCase() !== "false";
}

export function isSellbirdGateEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_USE_FOR_GATE || "true").toLowerCase() !== "false";
}

export function isSellbirdExactFormatEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_EXACT_FORMAT || "false").toLowerCase() === "true";
}

export function isSellbirdPlainTextEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_PLAIN_TEXT_ONLY || "false").toLowerCase() === "true";
}

export function isSellbirdB2bAutoOutreachEnabled() {
    return isSellbirdEnabled() && String(process.env.SELLBIRD_B2B_AUTO_OUTREACH || "false").toLowerCase() === "true";
}

export function isSellbirdFallbackToNovaEnabled() {
    return String(process.env.SELLBIRD_FALLBACK_TO_NOVA || "true").toLowerCase() !== "false";
}

export function buildSellbirdComplianceFooter({ sellerName = "NOVA AI" } = {}) {
    const brand = String(process.env.SELLBIRD_COMPLIANCE_BRAND || sellerName || "NOVA AI").trim();
    const address = String(process.env.SELLBIRD_COMPLIANCE_ADDRESS || "").trim();
    const optOut = String(process.env.SELLBIRD_OPT_OUT_LINE ?? "Reply STOP if you would rather not hear from me again.").trim();
    const headerLine = address ? `${brand} · ${address}` : brand;
    return ["---", headerLine, optOut].filter(Boolean).join("\n");
}

export function applySellbirdExactFormat(body, { sellerName = "NOVA AI" } = {}) {
    const clean = stripSignoff(String(body || "").replace(/\r\n/g, "\n"))
        .replace(/\n+(?:—|--|-)\s*[^\n]{1,60}\s*$/i, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    if (!clean) return "";
    if (/\n---\n[\s\S]*$/i.test(clean)) return clean;
    const footer = buildSellbirdComplianceFooter({ sellerName });
    return footer ? `${clean}\n\n${footer}` : clean;
}

function sellbirdBaseUrl() {
    return String(process.env.SELLBIRD_SERVICE_URL || env.sellbird?.url || "http://127.0.0.1:8093").replace(/\/$/, "");
}

function sellbirdHeaders() {
    const headers = { "Content-Type": "application/json" };
    const secret = String(process.env.SELLBIRD_SERVICE_SECRET || env.sellbird?.serviceSecret || "").trim();
    if (secret) {
        headers["X-Service-Secret"] = secret;
    }
    return headers;
}

export async function callSellbird(path, payload, { timeoutMs } = {}) {
    await ensureSellbirdService();
    const effectiveTimeout = Number(timeoutMs || process.env.SELLBIRD_TIMEOUT_MS || env.sellbird?.timeoutMs || 90000);
    const res = await fetch(`${sellbirdBaseUrl()}${path}`, {
        method: "POST",
        headers: sellbirdHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(effectiveTimeout),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const err = new Error(data.detail || data.error || `Sellbird service error (${res.status})`);
        err.statusCode = res.status;
        throw err;
    }
    return data;
}

export function createSellbirdOpenAiAdapter(fallbackClient = null) {
    return {
        __isSellbirdAdapter: true,
        chat: {
            completions: {
                async create(params = {}) {
                    const expectJson = params?.response_format?.type === "json_object";
                    try {
                        const data = await callSellbird("/v1/ai/complete", {
                            messages: Array.isArray(params.messages) ? params.messages : [],
                            model: String(params.model || ""),
                            expect_json: expectJson,
                            role: String(params.sellbirdRole || "general"),
                        });
                        return {
                            id: `sellbird_${Date.now()}`,
                            object: "chat.completion",
                            model: data.model || "claude-code",
                            choices: data.choices || [
                                {
                                    index: 0,
                                    message: { role: "assistant", content: String(data.text || "") },
                                    finish_reason: "stop",
                                },
                            ],
                            usage: data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                        };
                    } catch (error) {
                        if (isSellbirdFallbackToNovaEnabled() && fallbackClient?.chat?.completions?.create) {
                            const { sellbirdRole: _unused, ...nativeParams } = params;
                            return fallbackClient.chat.completions.create(nativeParams);
                        }
                        throw error;
                    }
                },
            },
        },
    };
}

export async function researchViaSellbird({ companyName = "", domain = "", website = "", hiringKeywords = [] } = {}) {
    if (!isSellbirdResearchEnabled()) return null;
    try {
        const data = await callSellbird("/v1/research", {
            company_name: companyName || "",
            domain: domain || "",
            website: website || "",
            hiring_keywords: Array.isArray(hiringKeywords) ? hiringKeywords : [],
            use_ai: isSellbirdAiEnabled(),
        });
        return data?.ok && data?.research ? data.research : null;
    } catch {
        return null;
    }
}

export async function scoutScoreViaSellbird(payload = {}) {
    if (!isSellbirdEnabled()) return null;
    return callSellbird("/v1/agents/scout/score", payload);
}

export async function draftViaSellbird(payload = {}) {
    if (!isSellbirdEnabled()) return null;
    try {
        return await callSellbird("/v1/draft-email", payload);
    } catch {
        return null;
    }
}

export function cleanLeadCompanyName(rawCompany = "", domain = "") {
    const raw = String(rawCompany || "").trim();
    const isUrlLike = /^(?:https?:\/\/|www\.)/i.test(raw) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/i.test(raw);
    let effectiveDomain = String(domain || "").trim();
    if (isUrlLike && !effectiveDomain) {
        try {
            effectiveDomain = new URL(raw.startsWith("http") ? raw : `https://${raw}`).hostname;
        } catch {
            effectiveDomain = raw;
        }
    }
    const deBracketed = raw.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
    const looksLikeArticle = !deBracketed
        || isUrlLike
        || /^(?:the\s+)?(?:top|best)?\s*\d+\b/i.test(deBracketed)
        || /\(\s*20\d{2}\s*\)/.test(deBracketed)
        || /\b(?:platforms in|companies in|directory|listings?|guide to)\b/i.test(deBracketed)
        || deBracketed.length > 60;
    if (looksLikeArticle && effectiveDomain) {
        const root = effectiveDomain.toLowerCase().replace(/^www\./, "").split(".")[0];
        if (root) {
            return root.charAt(0).toUpperCase() + root.slice(1);
        }
    }
    return deBracketed || raw;
}

export async function handleReplyViaSellbird(payload = {}) {
    if (!isSellbirdEnabled()) return null;
    return callSellbird("/v1/handle-reply", payload);
}

export async function senderEvaluateViaSellbird(payload = {}) {
    if (!isSellbirdEnabled()) return null;
    return callSellbird("/v1/agents/sender/evaluate", payload);
}

export async function analystSummaryViaSellbird(payload = {}) {
    if (!isSellbirdEnabled()) return null;
    return callSellbird("/v1/agents/analyst/summary", payload);
}

function normDomain(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw) return "";
    let host = raw;
    if (raw.includes("://")) {
        try {
            host = new URL(raw).hostname || "";
        } catch {
            host = "";
        }
    }
    host = host.split(":")[0].replace(/^\.+|\.+$/g, "");
    return host.startsWith("www.") ? host.slice(4) : host;
}

function domainAllowed(host, allowedList) {
    const d = normDomain(host);
    if (!d) return true;
    for (const entry of allowedList) {
        const a = normDomain(entry);
        if (!a) continue;
        if (d === a || d.endsWith(`.${a}`)) return true;
    }
    return false;
}

function normPhone(value) {
    return String(value || "").replace(/\D/g, "");
}

export function evaluateSellbirdGateLocal({
    subject = "",
    body = "",
    senderDomain = "",
    companyDomain = "",
    recipientDomain = "",
    bookingUrl = "",
    allowedDomains = [],
    allowedPhones = [],
} = {}) {
    const combined = `${subject || ""}\n${body || ""}`;
    const low = combined.toLowerCase();
    const heldReasons = [];
    const permittedDomains = [
        senderDomain,
        companyDomain,
        recipientDomain,
        normDomain(bookingUrl),
        ...allowedDomains,
    ];

    for (const url of combined.match(URL_RE) || []) {
        const host = normDomain(url);
        if (host && !domainAllowed(host, permittedDomains)) {
            heldReasons.push(`foreign_link:${host}`);
        }
    }

    for (const bare of combined.match(BARE_DOMAIN_RE) || []) {
        const host = normDomain(bare.split("/")[0]);
        if (host && !domainAllowed(host, permittedDomains)) {
            heldReasons.push(`foreign_domain:${host}`);
        }
    }

    const permittedPhones = new Set(allowedPhones.map(normPhone).filter(Boolean));
    for (const phone of combined.match(PHONE_RE) || []) {
        const digits = normPhone(phone);
        if (digits.length >= 10 && !permittedPhones.has(digits)) {
            heldReasons.push(`unknown_phone:${digits.slice(-4)}`);
        }
    }

    for (const pattern of PAYMENT_SOLICITATION_PATTERNS) {
        if (pattern.test(combined)) {
            heldReasons.push("payment_solicitation");
            break;
        }
    }

    for (const marker of PROMPT_LEAK_MARKERS) {
        if (low.includes(marker)) {
            heldReasons.push("prompt_instruction_leak");
            break;
        }
    }

    const uniqueReasons = [...new Set(heldReasons)];
    return {
        held: uniqueReasons.length > 0,
        heldReasons: uniqueReasons,
    };
}

const NON_FIXABLE_SELLBIRD_WARNINGS = new Set([
    "EMAIL_CONSENT_NOT_GRANTED",
    "INSUFFICIENT_RESEARCH",
    "DISPUTED_FACTS_EXCLUDED",
    "INDUSTRY_NOT_IDENTIFIED",
    "SHORTER_THAN_GUIDELINE",
    "NO_CLEAR_VALUE_PROPOSITION",
    "BRAND_NOT_NAMED",
]);

export function getSellbirdWriterMaxAttempts() {
    const raw = Number(process.env.SELLBIRD_WRITER_MAX_ATTEMPTS || process.env.ASE_EMAIL_MAX_ATTEMPTS || 3);
    if (!Number.isFinite(raw)) return 3;
    return Math.min(Math.max(Math.trunc(raw), 1), 5);
}

export function extractFixableSellbirdWarnings(warnings = []) {
    return [...new Set((Array.isArray(warnings) ? warnings : []).map(String).filter((w) => w && !NON_FIXABLE_SELLBIRD_WARNINGS.has(w)))];
}

export function evaluateSellbirdDraftNeedsRegen({
    hardGatePassed = true,
    hardGateFailures = [],
    warnings = [],
    gateHeld = false,
    styleProblems = [],
    qualityScore = 100,
    researchGrounded = true,
} = {}) {
    const failures = Array.isArray(hardGateFailures) ? hardGateFailures.filter(Boolean) : [];
    const fixableWarnings = extractFixableSellbirdWarnings(warnings);
    const styles = Array.isArray(styleProblems) ? styleProblems.filter(Boolean) : [];
    const minScore = researchGrounded ? 65 : 60;
    const score = Number.isFinite(Number(qualityScore)) ? Number(qualityScore) : 0;
    const needsRegen = !hardGatePassed
        || failures.length > 0
        || Boolean(gateHeld)
        || styles.length > 0
        || fixableWarnings.length > 0
        || score < minScore;
    return {
        needsRegen,
        fixableWarnings,
        failures,
    };
}

export function rankSellbirdCandidate({
    hardGatePassed = true,
    hardGateFailures = [],
    warnings = [],
    gateHeld = false,
    styleProblems = [],
    qualityScore = 0,
} = {}) {
    const failures = Array.isArray(hardGateFailures) ? hardGateFailures.filter(Boolean) : [];
    const fixableWarnings = extractFixableSellbirdWarnings(warnings);
    const styles = Array.isArray(styleProblems) ? styleProblems.filter(Boolean) : [];
    const cleanHardGate = Boolean(hardGatePassed) && failures.length === 0;
    return (cleanHardGate ? 10000 : -failures.length * 1000)
        + (!gateHeld ? 5000 : 0)
        + (styles.length === 0 ? 1000 : -styles.length * 100)
        - (fixableWarnings.length * 150)
        + (Number(qualityScore) || 0);
}

function summarizeResearchHints(research = {}) {
    if (!research || typeof research !== "object") return "";
    const snippets = [];
    if (research.summary) snippets.push(String(research.summary).trim().slice(0, 180));
    if (research.coreServices) snippets.push(String(research.coreServices).trim().slice(0, 120));
    const factValues = [
        ...(Array.isArray(research.facts) ? research.facts : []),
        ...(Array.isArray(research.signals) ? research.signals : []),
        ...(Array.isArray(research.verified_facts) ? research.verified_facts : []),
    ]
        .map((item) => (typeof item === "string" ? item : item?.value || item?.detail || item?.title || ""))
        .map((v) => String(v || "").trim())
        .filter(Boolean)
        .slice(0, 3);
    snippets.push(...factValues);
    return [...new Set(snippets)].filter(Boolean).join(" | ").slice(0, 340);
}

function summarizeIndustryHints(industry = {}, research = {}) {
    const terms = [
        ...(Array.isArray(industry?.keywords) ? industry.keywords : []),
        ...(String(industry?.opportunity || "").toLowerCase().match(/[a-z][a-z0-9-]{4,}/g) || []).slice(0, 5),
        ...(String(research?.coreServices || "").toLowerCase().match(/[a-z][a-z0-9-]{4,}/g) || []).slice(0, 4),
    ]
        .map((t) => String(t || "").trim())
        .filter((t) => t.length >= 4);
    return [...new Set(terms)].slice(0, 8).join(", ");
}

export function buildSellbirdValidationFeedback({
    hardGateFailures = [],
    warnings = [],
    gateHeldReasons = [],
    styleProblems = [],
    qualityScore = 100,
    qualityBreakdown = null,
    company = "",
    firstName = "",
    industry = null,
    research = null,
} = {}) {
    const notes = [];
    const failures = [...new Set((Array.isArray(hardGateFailures) ? hardGateFailures : []).map(String).filter(Boolean))];
    const fixableWarnings = extractFixableSellbirdWarnings(warnings);
    const held = [...new Set((Array.isArray(gateHeldReasons) ? gateHeldReasons : []).map(String).filter(Boolean))];
    const styles = [...new Set((Array.isArray(styleProblems) ? styleProblems : []).map(String).filter(Boolean))];
    const researchHints = summarizeResearchHints(research);
    const industryHints = summarizeIndustryHints(industry, research);
    const industryLabel = industry?.label || industry?.subIndustry || "";

    for (const failure of failures) {
        if (failure === "UNSUPPORTED_NUMBER") {
            notes.push("ERROR UNSUPPORTED_NUMBER: Remove unverified numeric digits (like '5', '3', '10') from the body and CTA. Spell out small counts in words ('five', 'three', 'two') unless quoting an exact number from Research.");
        } else if (failure === "PLACEHOLDER_TEXT") {
            notes.push("ERROR PLACEHOLDER_TEXT: Remove all bracketed text, placeholders, template tokens, or raw URLs.");
        } else if (failure === "UNGROUNDED_COMPANY_CLAIM") {
            notes.push("ERROR UNGROUNDED_COMPANY_CLAIM: Verified public research is unavailable for this company; do not state factual claims about what the company builds, offers, or operates. Frame the email neutrally around general industry workflows.");
        } else if (failure === "UNSUPPORTED_COMPANY_CLAIM") {
            notes.push(`ERROR UNSUPPORTED_COMPANY_CLAIM: State company facts using ONLY exact words and facts present in Research${researchHints ? ` (${researchHints})` : ""}; do not extrapolate or invent company claims.`);
        } else if (failure === "ASSUMED_JOB_TITLE") {
            notes.push("ERROR ASSUMED_JOB_TITLE: Recipient role is unverified; do not assume or mention any job title (CEO, Founder, Director, Manager, etc.).");
        } else if (failure === "ASSERTED_PROSPECT_PROBLEM") {
            notes.push("ERROR ASSERTED_PROSPECT_PROBLEM: Do not assert 'your team struggles' or 'clearly you have problems'; describe operational trade-offs neutrally.");
        } else if (failure === "IMPLIES_PRIOR_CONVERSATION") {
            notes.push("ERROR IMPLIES_PRIOR_CONVERSATION: Do not imply any prior email, call, or conversation.");
        } else if (failure === "SUBJECT_TOO_LONG" || failure === "BODY_TOO_LONG") {
            notes.push(`ERROR ${failure}: Keep subject 2 to 5 lowercase words and body strictly under 55 words.`);
        } else {
            notes.push(`ERROR ${failure}: Remove any unverified statistics, pricing, guarantees, or unsupported claims so hard validation passes.`);
        }
    }

    if (held.length > 0) {
        notes.push(`ERROR GATE_HELD (${held.join(", ")}): Remove all external URLs, links, domain names, and phone numbers.`);
    }

    if (styles.length > 0) {
        notes.push(`ERROR STYLE_PROBLEMS (${styles.join(", ")}): Plain text only, lowercase 2 to 5 word subject (never 'quick question'), no dashes, no exclamation marks, no bullets, one question mark total, no AI cliches, no sign-off.`);
    }

    for (const warning of fixableWarnings) {
        if (warning === "RESEARCH_NOT_USED") {
            notes.push(`WARNING RESEARCH_NOT_USED: Reuse specific verified words and facts directly from Research in your observation sentence${researchHints ? ` (verified facts: ${researchHints})` : ""}.`);
        } else if (warning === "WEAK_INDUSTRY_RELEVANCE") {
            notes.push(`WARNING WEAK_INDUSTRY_RELEVANCE: Naturally include terminology relevant to ${industryLabel || "their verified industry"}${industryHints ? ` (for example: ${industryHints})` : ""}.`);
        } else if (warning === "WEAK_COMPANY_PERSONALIZATION") {
            notes.push(`WARNING WEAK_COMPANY_PERSONALIZATION: Mention ${company || "the company"} naturally and ground the opening sentence in their exact Research services or signals${researchHints ? ` (${researchHints})` : ""}.`);
        } else if (warning === "GREETING_NAME_MISMATCH") {
            notes.push(`WARNING GREETING_NAME_MISMATCH: Start the email with '${firstName && firstName !== "there" ? `Hi ${firstName},` : `Hi ${company || "there"}${company ? " team" : ""},`}'.`);
        } else if (warning === "WEAK_CTA" || warning === "MULTIPLE_QUESTIONS") {
            notes.push(`WARNING ${warning}: End with exactly one simple yes/no question offering a concrete free next step (only one '?' in the entire email).`);
        } else if (warning === "MARKETING_LANGUAGE") {
            notes.push("WARNING MARKETING_LANGUAGE: Remove hype or marketing buzzwords (innovative, powerful, seamless, cutting-edge, robust) and write plain conversational English.");
        } else if (warning === "FALSE_FOLLOW_UP_REFERENCE") {
            notes.push("WARNING FALSE_FOLLOW_UP_REFERENCE: Do not reference an earlier note or follow-up on a first outreach email.");
        } else if (warning.includes("DUPLICATE") || warning.includes("SIMILAR") || warning.includes("REPEATED")) {
            notes.push(`WARNING ${warning}: Pick a fresh angle and completely different phrasing so it does not repeat previous drafts.`);
        } else {
            notes.push(`WARNING ${warning}: Adjust wording to resolve ${warning}.`);
        }
    }

    if (Number(qualityScore) < 65 && qualityBreakdown && typeof qualityBreakdown === "object") {
        const weakAreas = Object.entries(qualityBreakdown)
            .filter(([key, val]) => key !== "novaValueProposition" && val && typeof val.score === "number" && typeof val.max === "number" && val.score < val.max * 0.6)
            .map(([key, val]) => `${key} (${val.score}/${val.max})`);
        if (weakAreas.length > 0) {
            notes.push(`LOW_QUALITY_SCORE (${qualityScore}/100): Strengthen ${weakAreas.join(", ")} using verified Research and Industry terms.`);
        }
    }

    return [...new Set(notes)];
}
