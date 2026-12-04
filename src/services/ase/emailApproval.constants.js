export const EMAIL_RISK_DECISIONS = Object.freeze({
    AUTO_APPROVE: "AUTO_APPROVE",
    HUMAN_REVIEW: "HUMAN_REVIEW",
    BLOCK: "BLOCK",
});

export const EMAIL_RISK_TIERS = Object.freeze({
    LOW: "LOW_RISK",
    MEDIUM: "MEDIUM_RISK",
    HIGH: "HIGH_RISK",
});

export const EMAIL_APPROVAL_DECISIONS = Object.freeze({
    PENDING_REVIEW: "PENDING_REVIEW",
    AUTO_APPROVED: "AUTO_APPROVED",
    APPROVED: "APPROVED",
    REJECTED: "REJECTED",
    BLOCKED: "BLOCKED",
    SCHEDULED: "SCHEDULED",
    PROCESSING: "PROCESSING",
    SENT: "SENT",
    FAILED: "FAILED",
    CANCELLED: "CANCELLED",
});

export const EMAIL_APPROVAL_SOURCES = Object.freeze({
    POLICY: "policy_engine",
    AI: "ai",
    HUMAN: "human",
    COMPLIANCE: "compliance_gate",
});

function numEnv(name, fallback) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) ? n : fallback;
}

export function getEmailApprovalThresholds() {
    return {
        lowRiskMax: numEnv("ASE_EMAIL_AUTO_MAX_RISK", 20),
        mediumRiskMax: numEnv("ASE_EMAIL_MEDIUM_MAX_RISK", 50),
        autoMinQuality: numEnv("ASE_EMAIL_AUTO_MIN_QUALITY", 65),
        blockBelowQuality: numEnv("ASE_EMAIL_BLOCK_BELOW_QUALITY", 60),
        autoMinResearchConfidence: numEnv("ASE_EMAIL_AUTO_MIN_RESEARCH", 70),

        fullyAutoQueueMedium: String(process.env.ASE_EMAIL_FULLY_AUTO_QUEUE_MEDIUM || "false").toLowerCase() === "true",
    };
}

export const CONTENT_RISK_PATTERNS = Object.freeze([
    { code: "UNSUPPORTED_PRICING", pattern: /\b(discount|%\s*off|special price|guaranteed price)\b/i, weight: 25 },
    { code: "CONTRACTUAL_COMMITMENT", pattern: /\b(we (will|shall) (sign|commit|guarantee|contract)|binding agreement)\b/i, weight: 30 },
    { code: "GUARANTEE_OR_PROMISE", pattern: /\b(guarantee[sd]?|promise[sd]?|100%\s*(roi|results)|no[- ]risk)\b/i, weight: 28 },
    { code: "LEGAL_FINANCIAL_CLAIM", pattern: /\b(lawsuit|sec filing|irs|tax evasion|insider)\b/i, weight: 35 },
    { code: "AGGRESSIVE_LANGUAGE", pattern: /\b(last chance|final warning|or else|act now or)\b/i, weight: 18 },
    { code: "SENSITIVE_CONTENT", pattern: /\b(ssn|passport|bank account|password|wire transfer)\b/i, weight: 40 },
]);

export const QUALITY_WARNING_WEIGHTS = Object.freeze({
    INSUFFICIENT_RESEARCH: 22,
    WEAK_COMPANY_PERSONALIZATION: 14,
    WEAK_ROLE_RELEVANCE: 10,
    INDUSTRY_NOT_IDENTIFIED: 12,
    RESEARCH_NOT_USED: 16,
    INVALID_FACT_REFERENCE: 18,
    DUPLICATE_EMAIL: 30,
    REPETITIVE_COPY: 20,
    MISSING_JOB_TITLE: 4,
});
