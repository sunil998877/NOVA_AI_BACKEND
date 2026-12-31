import crypto from "crypto";
import net from "net";
import { env } from "../../../config/env.js";
import { getRedis } from "../../../config/redis.js";
import { fetchWithTimeout } from "../../../utils/fetch.js";
import { isBlockedAddress } from "./website.provider.js";

function isUnsafeHost(host) {
    const clean = String(host || "").toLowerCase().trim();
    if (!clean) return true;
    if (clean === "localhost" || clean.endsWith(".localhost") || clean === "metadata.google.internal" || clean === "metadata.google.com") {
        return true;
    }
    if (net.isIP(clean) !== 0) {
        return isBlockedAddress(clean);
    }
    return false;
}

const TAVILY_BASE_URL = "https://api.tavily.com";
const CACHE_TTL_SEC = 6 * 60 * 60;
const memoryCache = new Map();

const SOURCE_PRIORITY = Object.freeze({
    official_website: 1,
    official_about: 2,
    official_products: 3,
    official_newsroom: 4,
    regulatory_filing: 5,
    industry_publication: 6,
    news: 7,
    third_party: 8,
    wikipedia: 9,
});

const REGULATORY_HOSTS = /\b(sec\.gov|edgar|mca\.gov|companieshouse\.gov|sedar|asx\.com\.au)\b/i;
const NEWS_HOSTS = /\b(reuters\.com|bloomberg\.com|wsj\.com|ft\.com|cnbc\.com|techcrunch\.com|forbes\.com|businesswire\.com|prnewswire\.com|economictimes\.indiatimes\.com|moneycontrol\.com|livemint\.com|business-standard\.com)\b/i;
const INDUSTRY_HOSTS = /\b(g2\.com|gartner\.com|forrester\.com|crunchbase\.com|pitchbook\.com|venturebeat\.com|zdnet\.com|infoq\.com|theverge\.com)\b/i;
const SOCIAL_NOISE_HOSTS = /\b(facebook\.com|instagram\.com|tiktok\.com|pinterest\.com|youtube\.com|twitter\.com|x\.com)\b/i;
const NON_OFFICIAL_DIRECTORY_HOSTS = /\b(tavily\.com|linkedin\.com|wikipedia\.org|wikidata\.org|tracxn\.com|mergr\.com|prospeo\.io|zoominfo\.com|apollo\.io|rocketreach\.co|dnb\.com|zaubacorp\.com|tofler\.in|screener\.in|ambitionbox\.com|glassdoor\.com|glassdoor\.co\.in|indeed\.com|naukri\.com|justdial\.com|indiamart\.com|clutch\.co|trustpilot\.com|capterra\.com|unlistedzone\.com|multibagg\.ai|ipopremium\.in|reveliolabs\.com|akta\.pro|cbinsights\.com|owler\.com|signalhire\.com|lusha\.com|leadiq\.com|contactout\.com|indiratrade\.com|datanyze\.com|similarweb\.com|craft\.co|growjo\.com|lead411\.com|adapt\.io|seamless\.ai|kaspr\.io|cognism\.com|6sense\.com|bseindia\.com|nseindia\.com|tickertape\.in|trendlyne\.com|investing\.com|morningstar\.com|yahoo\.com|google\.com|reddit\.com|quora\.com|medium\.com|github\.com)\b/i;
const DIRECTORY_PROFILE_PATH = /^\/(company|companies|company-profile|company_profile|profiles|organization|organizations|org|stocks|shares|equity|c|d\/companies|directory|vendor|vendors|employer|employers)\//i;
const GENERIC_COMPANY_WORDS = new Set([
    "inc", "incorporated", "llc", "ltd", "limited", "pvt", "private", "corp", "corporation", "co", "company",
    "gmbh", "plc", "llp", "the", "and", "group", "technologies", "technology", "tech", "solutions", "software",
    "services", "systems", "labs", "global", "india", "international", "enterprises", "industries", "ai",
]);
const LEGAL_SUFFIX_WORDS = new Set([
    "inc", "incorporated", "llc", "ltd", "limited", "pvt", "private", "corp", "corporation", "co", "company",
    "gmbh", "plc", "llp", "the",
]);
const GENERIC_HOST_AFFIXES = new Set([
    ...GENERIC_COMPANY_WORDS,
    "system", "service", "solution", "lab", "enterprise", "industry", "app", "apps", "hq", "online", "official",
]);

function extractRegistrableHostParts(host) {
    const parts = String(host || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
    if (parts.length >= 3 && parts[parts.length - 1].length === 2 && /^(co|com|org|net|ac|gov|edu)$/.test(parts[parts.length - 2])) {
        return parts.slice(0, -2);
    }
    if (parts.length >= 2) {
        return parts.slice(0, -1);
    }
    return parts;
}

function tokenMatchesTitleWord(token, titleWords) {
    if (titleWords.has(token)) return true;
    if (token.length < 5) return false;
    for (const w of titleWords) {
        if (w.startsWith(token) && w.length <= token.length + 3) return true;
    }
    return false;
}

function tokenMatchesHost(token, hostJoined, hostSegments) {
    if (!token || !hostJoined) return false;
    if (hostJoined === token || hostSegments.includes(token)) return true;
    if (token.length <= 2) return false;
    if (hostJoined.startsWith(token)) return true;
    if (token.length >= 5 && hostJoined.endsWith(token)) return true;
    return token.length >= 5 && hostJoined.includes(token);
}

export function pickOfficialDomainFromCandidates(company, candidates = []) {
    const rawWords = String(company || "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 2);
    const filtered = rawWords.filter((w) => !GENERIC_COMPANY_WORDS.has(w));
    const tokens = filtered.length ? filtered : rawWords;
    if (!tokens.length) return "";

    const allowedAffixes = new Set([...GENERIC_HOST_AFFIXES, ...rawWords]);
    const fullJoined = tokens.join("");
    const coreWords = rawWords.filter((w) => !LEGAL_SUFFIX_WORDS.has(w));
    const initialsSet = new Set(
        [tokens, coreWords]
            .filter((arr) => arr.length >= 2)
            .map((arr) => arr.map((t) => t[0]).join(""))
            .filter((ini) => ini.length >= 3)
    );
    const eligible = [];

    for (const c of candidates) {
        if (!c?.url) continue;
        const type = classifySourceType(c.url, "");
        if (type === "wikipedia" || type === "news" || type === "industry_publication" || type === "regulatory_filing") {
            continue;
        }
        try {
            const parsed = new URL(c.url);
            const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
            if (!host || isUnsafeHost(host) || SOCIAL_NOISE_HOSTS.test(host) || NON_OFFICIAL_DIRECTORY_HOSTS.test(host)) {
                continue;
            }
            if (/\.pdf$/i.test(parsed.pathname)) continue;
            if (DIRECTORY_PROFILE_PATH.test(parsed.pathname)) continue;

            const hostLabels = extractRegistrableHostParts(host);
            const hostSegments = hostLabels.flatMap((part) => part.split(/[^a-z0-9]+/)).filter(Boolean);
            const hostJoined = hostSegments.join("");
            if (!hostJoined) continue;

            const titleWords = new Set(String(c.title || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
            const matchedHostTokens = tokens.filter((t) => tokenMatchesHost(t, hostJoined, hostSegments));
            const matchedTitleTokens = tokens.filter((t) => tokenMatchesTitleWord(t, titleWords));
            const titleMatchesAll = matchedTitleTokens.length === tokens.length;
            const titleMatchesBrand = matchedTitleTokens.length > 0;

            const exactHostMatch = fullJoined.length >= 2 && hostJoined === fullJoined;
            let completeHostMatch = exactHostMatch;
            if (!completeHostMatch) {
                if (tokens.length === 1) {
                    const only = tokens[0];
                    const segmentAffixOnly = hostSegments.includes(only)
                        && hostSegments.every((seg) => seg === only || allowedAffixes.has(seg));
                    const prefixRemainder = only.length >= 3 && hostJoined.startsWith(only) ? hostJoined.slice(only.length) : "";
                    const suffixRemainder = only.length >= 5 && hostJoined.endsWith(only) ? hostJoined.slice(0, -only.length) : "";
                    const joinedAffixOnly = (Boolean(prefixRemainder) && allowedAffixes.has(prefixRemainder))
                        || (Boolean(suffixRemainder) && allowedAffixes.has(suffixRemainder));
                    completeHostMatch = segmentAffixOnly || joinedAffixOnly;
                } else {
                    completeHostMatch = (fullJoined.length >= 4 && hostJoined.includes(fullJoined))
                        || matchedHostTokens.length === tokens.length;
                }
            }

            const initialsMatch = [...initialsSet].some((ini) => hostJoined === ini || hostSegments.includes(ini));
            const strongPartialHostMatch = !completeHostMatch && matchedHostTokens.length > 0 && (
                tokens.length === 1
                    ? (tokens[0].length >= 5 && titleMatchesAll)
                    : (matchedHostTokens.length >= 2 || titleMatchesAll)
            );

            const hostMatchesBrand = completeHostMatch || initialsMatch || strongPartialHostMatch;
            const isRootPage = parsed.pathname === "/" || parsed.pathname === "" || /^\/(en(-us|-in)?|about(-us)?|who-we-are|home)\/?$/i.test(parsed.pathname);

            if (!hostMatchesBrand && !(isRootPage && titleMatchesAll && tokens.some((t) => t.length >= 4))) continue;

            const matchRatio = matchedHostTokens.length / tokens.length;
            const rankScore =
                (exactHostMatch ? 220 : 0)
                + (completeHostMatch ? 160 : (initialsMatch ? 95 : (hostMatchesBrand ? 80 + matchRatio * 40 : 0)))
                + (titleMatchesAll ? 40 : (titleMatchesBrand ? 15 : 0))
                + (isRootPage ? 20 : 0)
                + Number(c.score || 0) * 10;
            eligible.push({ host, rankScore });
        } catch {
            continue;
        }
    }
    if (!eligible.length) return "";
    eligible.sort((a, b) => b.rankScore - a.rankScore);
    return eligible[0].host;
}

export function tavilyConfig() {
    const cfg = env.tavily || {};
    return {
        apiKey: String(process.env.TAVILY_API_KEY || cfg.apiKey || "").trim(),
        enabled: process.env.TAVILY_ENABLED !== "false" && cfg.enabled !== false,
        timeoutMs: Math.max(3000, Number(process.env.TAVILY_TIMEOUT_MS || cfg.timeoutMs || 15000)),
        maxRetries: Math.max(0, Math.min(4, Number(process.env.TAVILY_MAX_RETRIES ?? cfg.maxRetries ?? 2))),
    };
}

export function isTavilyConfigured() {
    const cfg = tavilyConfig();
    return Boolean(cfg.enabled && cfg.apiKey);
}

export function normalizeDomainHost(raw) {
    const cleaned = String(raw || "").trim().toLowerCase().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/^www\./, "");
    return cleaned.split(":")[0];
}

export function buildCompanyQueries(company, domain = "") {
    const name = String(company || "").trim();
    const host = normalizeDomainHost(domain);
    const scope = host ? `${name} (${host})` : name;
    const raw = [
        host ? `site:${host} about company overview products services` : `${name} official website company overview`,
        `${scope} products services target customers business model`,
        `${scope} headquarters locations founded year employee size`,
        `${scope} recent news developments announcements 2025 2026`,
        `${scope} technology stack architecture platform`,
    ];
    return [...new Set(raw.map((q) => q.trim()).filter(Boolean))];
}

export function classifySourceType(url, officialDomain = "") {
    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return "third_party";
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const path = parsed.pathname.toLowerCase();
    const official = normalizeDomainHost(officialDomain);

    if (host.includes("wikipedia.org")) return "wikipedia";
    if (official && (host === official || host.endsWith(`.${official}`))) {
        if (/\/(about|company|who-we-are|overview)/.test(path)) return "official_about";
        if (/\/(product|products|service|services|platform|solutions)/.test(path)) return "official_products";
        if (/\/(news|newsroom|press|blog|announcements)/.test(path)) return "official_newsroom";
        return "official_website";
    }
    if (REGULATORY_HOSTS.test(host)) return "regulatory_filing";
    if (INDUSTRY_HOSTS.test(host)) return "industry_publication";
    if (NEWS_HOSTS.test(host)) return "news";
    return "third_party";
}

function sourceScore(item, officialDomain) {
    const type = classifySourceType(item.url, officialDomain);
    const rank = SOURCE_PRIORITY[type] || 8;
    const relevance = Number(item.score || 0);
    return rank * 10 - relevance;
}

async function getCachedValue(key) {
    const redis = getRedis();
    if (redis) {
        try {
            const raw = await redis.get(key);
            if (raw) return JSON.parse(raw);
        } catch { }
    }
    const hit = memoryCache.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
        memoryCache.delete(key);
        return null;
    }
    return hit.value;
}

async function setCachedValue(key, value) {
    const redis = getRedis();
    if (redis) {
        try {
            await redis.set(key, JSON.stringify(value), "EX", CACHE_TTL_SEC);
        } catch { }
    }
    if (memoryCache.size >= 250) {
        memoryCache.delete(memoryCache.keys().next().value);
    }
    memoryCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_SEC * 1000 });
}

function hashKey(prefix, payload) {
    return `intel:${prefix}:${crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24)}`;
}

async function postTavily(endpoint, body, options = {}) {
    const cfg = { ...tavilyConfig(), ...options };
    if (!cfg.apiKey) {
        throw Object.assign(new Error("TAVILY_API_KEY is not configured"), { code: "TAVILY_NOT_CONFIGURED" });
    }

    const fetcher = options.fetchImpl || fetchWithTimeout;
    const url = `${TAVILY_BASE_URL}${endpoint}`;
    const payload = JSON.stringify({ ...body, api_key: cfg.apiKey });
    let lastError = null;

    for (let attempt = 0; attempt <= cfg.maxRetries; attempt += 1) {
        if (attempt > 0) {
            const backoffMs = Math.min(4000, 400 * (2 ** (attempt - 1)));
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
        }
        try {
            const res = await fetcher(
                url,
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${cfg.apiKey}`,
                    },
                    body: payload,
                },
                cfg.timeoutMs
            );

            if (res.status === 429 || res.status >= 500) {
                lastError = new Error(`Tavily HTTP ${res.status}`);
                continue;
            }
            if (!res.ok) {
                const text = await res.text().catch(() => "");
                throw new Error(`Tavily request failed (${res.status}): ${text.slice(0, 160)}`);
            }
            return await res.json();
        } catch (err) {
            lastError = err;
            if (attempt >= cfg.maxRetries) break;
        }
    }

    throw lastError || new Error("Tavily request failed");
}

export async function tavilySearch(queryText, options = {}) {
    const body = {
        query: String(queryText || "").trim(),
        search_depth: options.searchDepth || "basic",
        max_results: Math.min(10, Math.max(1, Number(options.maxResults || 5))),
        include_answer: false,
        include_raw_content: options.includeRawContent !== false,
        ...(options.includeDomains?.length ? { include_domains: options.includeDomains } : {}),
    };
    const cacheId = hashKey("tavily_search", body);
    if (!options.skipCache) {
        const cached = await getCachedValue(cacheId);
        if (cached) return cached;
    }
    const data = await postTavily("/search", body, options);
    const results = Array.isArray(data?.results) ? data.results : [];
    if (!options.skipCache) {
        await setCachedValue(cacheId, results);
    }
    return results;
}

export async function tavilyExtract(urls, options = {}) {
    const unique = [...new Set((urls || []).map((u) => String(u || "").trim()).filter(Boolean))]
        .filter((u) => {
            try {
                const parsed = new URL(u);
                return ["http:", "https:"].includes(parsed.protocol) && !isUnsafeHost(parsed.hostname);
            } catch {
                return false;
            }
        })
        .slice(0, 8);

    if (!unique.length) return [];
    const cacheId = hashKey("tavily_extract", unique);
    if (!options.skipCache) {
        const cached = await getCachedValue(cacheId);
        if (cached) return cached;
    }
    const data = await postTavily("/extract", { urls: unique }, options);
    const results = Array.isArray(data?.results) ? data.results : [];
    if (!options.skipCache) {
        await setCachedValue(cacheId, results);
    }
    return results;
}

export async function gatherCompanyEvidence({ company, domain = "" }, options = {}) {
    const queries = buildCompanyQueries(company, domain);
    const searchBatches = await Promise.all(
        queries.map((q) => tavilySearch(q, { ...options, maxResults: 4 }).catch(() => []))
    );

    const byUrl = new Map();
    for (const batch of searchBatches) {
        for (const item of batch) {
            const url = String(item?.url || "").trim();
            if (!url) continue;
            try {
                const host = new URL(url).hostname.toLowerCase();
                if (SOCIAL_NOISE_HOSTS.test(host) || isUnsafeHost(host)) continue;
            } catch {
                continue;
            }
            if (!byUrl.has(url)) {
                byUrl.set(url, item);
            }
        }
    }

    const candidates = [...byUrl.values()].sort(
        (a, b) => sourceScore(a, domain) - sourceScore(b, domain)
    );

    let resolvedDomain = normalizeDomainHost(domain);
    if (!resolvedDomain) {
        resolvedDomain = pickOfficialDomainFromCandidates(company, candidates);
    }

    const withRawCount = candidates.slice(0, 6).filter((c) => String(c.raw_content || "").trim().length > 200).length;
    const prioritizedUrls = withRawCount < 3
        ? candidates.filter((c) => !c.raw_content).slice(0, 4).map((c) => c.url)
        : [];
    const extracted = prioritizedUrls.length ? await tavilyExtract(prioritizedUrls, options).catch(() => []) : [];
    const extractMap = new Map(
        extracted.map((item) => [String(item?.url || "").trim(), String(item?.raw_content || item?.content || "").trim()])
    );

    const seenContentHashes = new Set();
    const evidencePages = [];

    for (const item of candidates.slice(0, 10)) {
        const rawText = extractMap.get(item.url) || String(item.raw_content || "");
        const text = rawText.replace(/\s+/g, " ").trim();
        if (!text && !item.content) continue;
        const fingerprint = crypto.createHash("sha256").update((text || item.content).slice(0, 600)).digest("hex");
        if (seenContentHashes.has(fingerprint)) continue;
        seenContentHashes.add(fingerprint);

        evidencePages.push({
            url: item.url,
            title: String(item.title || "").trim(),
            sourceType: classifySourceType(item.url, resolvedDomain),
            publishedDate: item.published_date || null,
            extractedText: text.slice(0, 4000),
            snippet: String(item.content || "").trim().slice(0, 600),
            hasExtractedContent: Boolean(text),
        });
    }

    return {
        company: String(company || "").trim(),
        domain: resolvedDomain || null,
        queriesExecuted: queries,
        evidencePages,
    };
}

export async function resolveOfficialDomain(company, options = {}) {
    const cleanName = String(company || "").replace(/[.,;]+$/g, "").trim();
    if (!cleanName || !isTavilyConfigured()) return "";
    const results = await tavilySearch(`${cleanName} official website`, {
        ...options,
        maxResults: 8,
        includeRawContent: false,
    }).catch(() => []);
    return pickOfficialDomainFromCandidates(cleanName, results);
}

export const tavilyProvider = {
    tavilyConfig,
    isTavilyConfigured,
    buildCompanyQueries,
    classifySourceType,
    pickOfficialDomainFromCandidates,
    tavilySearch,
    tavilyExtract,
    gatherCompanyEvidence,
    resolveOfficialDomain,
};
