import JSON5 from "json5";
import { createChatCompletion, getOpenAiClient } from "../../../controllers/OpenAI/client.js";
import { tavilyProvider } from "../providers/tavily.provider.js";

export function parseModelJson(raw) {
    let text = String(raw || "").trim();
    if (!text) return {};
    if (text.startsWith("```")) {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        text = fenced ? fenced[1].trim() : text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
    }
    try {
        return JSON.parse(text);
    } catch { }
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start !== -1 && end > start) {
        const slice = text.slice(start, end + 1);
        try {
            return JSON.parse(slice);
        } catch { }
        try {
            return JSON5.parse(slice);
        } catch { }
    }
    return JSON5.parse(text);
}

const EXPECTED_REPORT_KEYS = [
    "company_name",
    "overview",
    "industry",
    "products",
    "services",
    "sources",
    "confidence",
];

function isValidSynthesizedReport(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const presentKeys = EXPECTED_REPORT_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(parsed, k));
    if (presentKeys.length < 3) return false;
    const hasOverview = typeof parsed.overview === "string" && parsed.overview.trim().length > 0 && parsed.overview.trim() !== "Not Found";
    const hasOfferings = (Array.isArray(parsed.products) && parsed.products.length > 0)
        || (Array.isArray(parsed.services) && parsed.services.length > 0);
    return hasOverview || hasOfferings;
}

function normalizeStringArray(arr) {
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.map((v) => String(v || "").trim()).filter(Boolean))];
}

function normalizeStructuredReport(parsed, { company, domain, evidencePages }) {
    const sources = Array.isArray(parsed.sources) && parsed.sources.length
        ? parsed.sources.map((s) => ({
            title: String(s?.title || "").trim(),
            url: String(s?.url || "").trim(),
            source_type: String(s?.source_type || "third_party").trim(),
            supports: normalizeStringArray(s?.supports),
            published_date: s?.published_date || null,
        })).filter((s) => s.url)
        : evidencePages.map((p) => ({
            title: p.title,
            url: p.url,
            source_type: p.sourceType,
            supports: [],
            published_date: p.publishedDate || null,
        }));

    const confidenceRaw = String(parsed?.confidence?.overall || "").toUpperCase();
    const confidenceLevel = ["HIGH", "MEDIUM", "LOW"].includes(confidenceRaw)
        ? confidenceRaw
        : (evidencePages.some((p) => p.hasExtractedContent) ? "MEDIUM" : "LOW");

    return {
        company_name: String(parsed.company_name || company || "").trim(),
        domain: domain || parsed.domain || null,
        overview: String(parsed.overview || "").trim() || "Not Found",
        industry: String(parsed.industry || "").trim() || "Not Found",
        business_category: String(parsed.business_category || "").trim() || "Not Found",
        products: normalizeStringArray(parsed.products),
        services: normalizeStringArray(parsed.services),
        target_audience: normalizeStringArray(parsed.target_audience),
        business_model: String(parsed.business_model || "").trim() || "Not Found",
        headquarters: String(parsed.headquarters || "").trim() || "Not Found",
        company_locations: normalizeStringArray(parsed.company_locations),
        employee_range: parsed.employee_range ? String(parsed.employee_range).trim() : null,
        founded_year: parsed.founded_year !== null && parsed.founded_year !== undefined && parsed.founded_year !== "" && Number.isFinite(Number(parsed.founded_year))
            ? Number(parsed.founded_year)
            : null,
        technology_stack: normalizeStringArray(parsed.technology_stack),
        recent_developments: normalizeStringArray(parsed.recent_developments),
        potential_challenges: normalizeStringArray(parsed.potential_challenges),
        business_opportunities: normalizeStringArray(parsed.business_opportunities),
        decision_maker_roles: normalizeStringArray(parsed.decision_maker_roles),
        sources,
        confidence: {
            overall: confidenceLevel,
            reason: String(parsed?.confidence?.reason || "").trim(),
        },
        missing_information: normalizeStringArray(parsed.missing_information),
    };
}

function buildFallbackReport({ company, domain, evidencePages }) {
    const primary = evidencePages[0] || {};
    return normalizeStructuredReport(
        {
            company_name: company,
            domain,
            overview: primary.extractedText ? primary.extractedText.slice(0, 350) : (primary.snippet || "Not Found"),
            confidence: {
                overall: evidencePages.some((p) => p.hasExtractedContent) ? "MEDIUM" : "LOW",
                reason: "Structured from extracted Tavily sources without OpenAI synthesis",
            },
            missing_information: ["OpenAI synthesis unavailable"],
        },
        { company, domain, evidencePages }
    );
}

export async function analyzeWithOpenAi(client, { company, domain, evidencePages }) {
    if (!client?.chat?.completions?.create || !evidencePages.length) {
        return buildFallbackReport({ company, domain, evidencePages });
    }

    const corpus = evidencePages
        .filter((p) => p.hasExtractedContent || p.snippet)
        .slice(0, 6)
        .map((p, idx) => [
            `[Source ${idx + 1}]`,
            `Title: ${p.title}`,
            `URL: ${p.url}`,
            `Type: ${p.sourceType}`,
            p.publishedDate ? `Published: ${p.publishedDate}` : null,
            `Content: ${(p.extractedText || p.snippet).slice(0, 2000)}`,
        ].filter(Boolean).join("\n"))
        .join("\n\n");

    const messages = [
        {
            role: "system",
            content:
                "You are a strict B2B company intelligence analyst. Use ONLY the provided extracted source content. " +
                "Never invent employee counts, revenue, headquarters, founded year, customers, or tech stack. " +
                "If information is not supported by the sources, use null for employee_range/founded_year, [] for arrays, and 'Not Found' for strings, and list the missing fields in missing_information. " +
                "Clearly separate verified facts from AI-inferred potential_challenges and business_opportunities. " +
                "Keep string fields concise and return raw JSON only without markdown fences.",
        },
        {
            role: "user",
            content: `Company: ${company}\nDomain: ${domain || "unknown"}\n\nSources:\n${corpus}\n\nReturn JSON with keys: company_name, domain, overview, industry, business_category, products, services, target_audience, business_model, headquarters, company_locations, employee_range, founded_year, technology_stack, recent_developments, potential_challenges, business_opportunities, decision_maker_roles, sources ([{title, url, source_type, supports, published_date}]), confidence ({overall, reason}), missing_information.`,
        },
    ];

    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            const response = await createChatCompletion(client, {
                role: "research",
                reasoningEffort: "low",
                temperature: 0,
                maxTokens: 2500,
                responseFormat: { type: "json_object" },
                messages,
            });
            const parsed = parseModelJson(response?.choices?.[0]?.message?.content || "");
            if (!isValidSynthesizedReport(parsed)) {
                throw new Error("Synthesized report missing expected fields");
            }
            return normalizeStructuredReport(parsed, { company, domain, evidencePages });
        } catch (err) {
            if (attempt === 0) {
                await new Promise((resolve) => setTimeout(resolve, 400));
                continue;
            }
            console.warn("[TavilyResearch] AI synthesis failed, using extracted fallback report:", err.message);
        }
    }
    return buildFallbackReport({ company, domain, evidencePages });
}

export async function runTavilyCompanyResearch({ company, domain = "" }, options = {}) {
    const gather = options.gatherEvidence || tavilyProvider.gatherCompanyEvidence;
    const evidence = await gather({ company, domain }, options);
    const extractedPages = (evidence.evidencePages || []).filter((p) => p.hasExtractedContent);

    if (!evidence.evidencePages.length || (!extractedPages.length && evidence.evidencePages.length < 2)) {
        return {
            ok: false,
            reason: "NO_EXTRACTED_EVIDENCE",
            evidence,
        };
    }

    const client = options.openAiClient !== undefined ? options.openAiClient : getOpenAiClient();
    const report = await analyzeWithOpenAi(client, {
        company: evidence.company,
        domain: evidence.domain,
        evidencePages: evidence.evidencePages,
    });

    const qualityStatus = report.confidence.overall === "HIGH"
        ? "HIGH_CONFIDENCE"
        : (report.confidence.overall === "MEDIUM" ? "ACCEPTABLE" : "PARTIAL_RESEARCH");

    const coreServices = [...report.products, ...report.services].slice(0, 8).join(", ");
    const facts = [
        ...(report.overview && report.overview !== "Not Found" ? [{
            field: "overview",
            value: report.overview,
            sourceUrl: report.sources[0]?.url || null,
            verificationStatus: "verified",
            evidenceExcerpt: report.overview.slice(0, 240),
        }] : []),
        ...(coreServices ? [{
            field: "coreServices",
            value: coreServices,
            sourceUrl: report.sources[0]?.url || null,
            verificationStatus: "verified",
            evidenceExcerpt: coreServices.slice(0, 240),
        }] : []),
        ...report.recent_developments.slice(0, 4).map((dev) => ({
            field: "recentDevelopment",
            value: dev,
            sourceUrl: report.sources.find((s) => s.source_type === "official_newsroom" || s.source_type === "news")?.url || report.sources[0]?.url || null,
            verificationStatus: "verified",
            evidenceExcerpt: dev.slice(0, 240),
        })),
    ];

    const profile = {
        company: report.company_name,
        domain: report.domain,
        summary: report.overview !== "Not Found" ? report.overview : null,
        industry: report.industry !== "Not Found" ? report.industry : "",
        coreServices,
        targetAudience: report.target_audience.join(", "),
        growthOpportunity: report.business_opportunities[0] || "",
        technologies: report.technology_stack,
        facts,
        sources: report.sources.map((s) => ({
            url: s.url,
            pageType: s.source_type,
            title: s.title,
            retrievedAt: new Date().toISOString(),
            excerpt: (s.supports || []).join("; ").slice(0, 240),
        })),
        source: "tavily_research",
        qualityStatus,
        qualityReasons: ["TAVILY_SEARCH_VERIFIED", "TAVILY_EXTRACT_VERIFIED", ...(report.domain ? ["DOMAIN_RESOLVED"] : [])],
        evidenceBacked: true,
        structuredReport: report,
        researchedAt: new Date().toISOString(),
    };

    return { ok: true, profile, report };
}

export const tavilyResearchService = {
    analyzeWithOpenAi,
    runTavilyCompanyResearch,
};
