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
                            role: "general",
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
                        const fallbackAllowed = String(process.env.SELLBIRD_FALLBACK_TO_NOVA || "true").toLowerCase() !== "false";
                        if (fallbackAllowed && fallbackClient?.chat?.completions?.create) {
                            return fallbackClient.chat.completions.create(params);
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
    const text = String(rawCompany || "").trim();
    const looksLikeArticle = !text
        || /^(?:the\s+)?(?:top|best)?\s*\d+\b/i.test(text)
        || /\(\s*20\d{2}\s*\)/.test(text)
        || /\b(?:platforms in|companies in|directory|listings?|guide to)\b/i.test(text)
        || text.length > 60;
    if (looksLikeArticle && domain) {
        const root = String(domain).trim().toLowerCase().replace(/^www\./, "").split(".")[0];
        if (root) {
            return root.charAt(0).toUpperCase() + root.slice(1);
        }
    }
    return text;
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
