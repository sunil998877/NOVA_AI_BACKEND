import test from "node:test";
import assert from "node:assert/strict";
import { tavilyProvider } from "../modules/intelligence/providers/tavily.provider.js";
import { tavilyResearchService } from "../modules/intelligence/services/tavilyResearch.service.js";

test("buildCompanyQueries generates targeted deduplicated queries", () => {
    const queries = tavilyProvider.buildCompanyQueries("Microsoft", "https://www.microsoft.com/en-us");
    assert.ok(queries.length >= 4);
    assert.ok(queries[0].includes("site:microsoft.com"));
    assert.equal(new Set(queries).size, queries.length);
});

test("classifySourceType distinguishes official pages, filings, news, and wikipedia", () => {
    assert.equal(tavilyProvider.classifySourceType("https://www.microsoft.com/en-us/about", "microsoft.com"), "official_about");
    assert.equal(tavilyProvider.classifySourceType("https://azure.microsoft.com/products/ai", "microsoft.com"), "official_products");
    assert.equal(tavilyProvider.classifySourceType("https://news.microsoft.com/press", "microsoft.com"), "official_newsroom");
    assert.equal(tavilyProvider.classifySourceType("https://www.sec.gov/edgar/10k", "microsoft.com"), "regulatory_filing");
    assert.equal(tavilyProvider.classifySourceType("https://en.wikipedia.org/wiki/Microsoft", "microsoft.com"), "wikipedia");
});

test("tavilySearch retries on 429 rate limit and succeeds", async () => {
    let attempts = 0;
    const fakeFetch = async () => {
        attempts += 1;
        if (attempts === 1) {
            return { status: 429, ok: false, text: async () => "rate limit" };
        }
        return {
            status: 200,
            ok: true,
            json: async () => ({
                results: [{ url: "https://nvidia.com/about", title: "NVIDIA", content: "GPU computing", score: 0.9 }],
            }),
        };
    };

    const results = await tavilyProvider.tavilySearch("NVIDIA", {
        apiKey: "tvly-test-key",
        maxRetries: 2,
        skipCache: true,
        fetchImpl: fakeFetch,
    });

    assert.equal(attempts, 2);
    assert.equal(results.length, 1);
    assert.equal(results[0].url, "https://nvidia.com/about");
});

test("tavilyExtract blocks private SSRF addresses", async () => {
    let called = false;
    const results = await tavilyProvider.tavilyExtract(["http://127.0.0.1/secret", "http://169.254.169.254/latest"], {
        apiKey: "tvly-test-key",
        skipCache: true,
        fetchImpl: async () => {
            called = true;
            return { ok: true, status: 200, json: async () => ({ results: [] }) };
        },
    });
    assert.equal(called, false);
    assert.deepEqual(results, []);
});

test("runTavilyCompanyResearch fails cleanly when no extracted evidence is available", async () => {
    const result = await tavilyResearchService.runTavilyCompanyResearch(
        { company: "Obscura Private Co", domain: "obscura.example" },
        {
            gatherEvidence: async () => ({
                company: "Obscura Private Co",
                domain: "obscura.example",
                queriesExecuted: [],
                evidencePages: [{ url: "https://obscura.example", title: "Obscura", sourceType: "official_website", hasExtractedContent: false, snippet: "snippet only" }],
            }),
        }
    );

    assert.equal(result.ok, false);
    assert.equal(result.reason, "NO_EXTRACTED_EVIDENCE");
});

test("runTavilyCompanyResearch produces strict 20-field JSON schema and NOVA profile for diverse companies", async () => {
    const companies = [
        { company: "Microsoft", domain: "microsoft.com" },
        { company: "Amazon", domain: "amazon.com" },
        { company: "NVIDIA", domain: "nvidia.com" },
        { company: "Adobe", domain: "adobe.com" },
        { company: "Infosys", domain: "infosys.com" },
        { company: "Acme Local Logistics", domain: "acmelocal.in" },
    ];

    for (const item of companies) {
        const fakeOpenAi = {
            chat: {
                completions: {
                    create: async () => ({
                        choices: [
                            {
                                message: {
                                    content: JSON.stringify({
                                        company_name: item.company,
                                        domain: item.domain,
                                        overview: `${item.company} provides enterprise solutions.`,
                                        industry: "Technology",
                                        business_category: "B2B Software",
                                        products: ["Core Platform"],
                                        services: ["Cloud Services"],
                                        target_audience: ["Enterprise Teams"],
                                        business_model: "B2B Subscription",
                                        headquarters: item.company === "Acme Local Logistics" ? "Not Found" : "Global HQ",
                                        company_locations: [],
                                        employee_range: null,
                                        founded_year: null,
                                        technology_stack: [],
                                        recent_developments: [`${item.company} expanded AI offerings.`],
                                        potential_challenges: ["Manual outreach overhead"],
                                        business_opportunities: ["Automate outbound personalization"],
                                        decision_maker_roles: ["VP Sales"],
                                        sources: [
                                            {
                                                title: `${item.company} Official`,
                                                url: `https://${item.domain}/about`,
                                                source_type: "official_about",
                                                supports: ["overview"],
                                                published_date: null,
                                            },
                                        ],
                                        confidence: { overall: "HIGH", reason: "Official site extracted" },
                                        missing_information: ["employee_range", "founded_year"],
                                    }),
                                },
                            },
                        ],
                    }),
                },
            },
        };

        const res = await tavilyResearchService.runTavilyCompanyResearch(item, {
            openAiClient: fakeOpenAi,
            gatherEvidence: async () => ({
                company: item.company,
                domain: item.domain,
                queriesExecuted: ["q1"],
                evidencePages: [
                    {
                        url: `https://${item.domain}/about`,
                        title: `${item.company} Official`,
                        sourceType: "official_about",
                        publishedDate: null,
                        extractedText: `${item.company} provides enterprise solutions and cloud services.`,
                        snippet: "",
                        hasExtractedContent: true,
                    },
                ],
            }),
        });

        assert.equal(res.ok, true);
        assert.equal(res.report.company_name, item.company);
        assert.equal(res.report.domain, item.domain);
        assert.equal(res.report.employee_range, null);
        assert.equal(res.report.founded_year, null);
        assert.equal(res.profile.source, "tavily_research");
        assert.equal(res.profile.qualityStatus, "HIGH_CONFIDENCE");
        assert.ok(res.profile.facts.length >= 2);
        assert.ok(res.profile.sources.length >= 1);
    }
});

test("pickOfficialDomainFromCandidates rejects incidental substrings and ranks complete brand matches above partial matches", () => {
    assert.equal(
        tavilyProvider.pickOfficialDomainFromCandidates("AI", [
            { url: "https://mail-train.com/", title: "Mail Train Newsletter", score: 0.95 },
            { url: "https://open-ai.com/", title: "Open Platform", score: 0.9 },
        ]),
        ""
    );
    assert.equal(
        tavilyProvider.pickOfficialDomainFromCandidates("Nova AI", [
            { url: "https://mail-train.com/", title: "Mail Train AI Automation", score: 0.95 },
            { url: "https://supernovahosting.com/", title: "Supernova Hosting", score: 0.9 },
        ]),
        ""
    );
    assert.equal(
        tavilyProvider.pickOfficialDomainFromCandidates("Acme Cloud", [
            { url: "https://cloudflare.com/", title: "Cloudflare - Web Performance & Security", score: 0.98 },
            { url: "https://acme.com/", title: "Acme Cloud Enterprise Platform", score: 0.95 },
            { url: "https://acmecloud.com/about", title: "About Acme Cloud", score: 0.7 },
        ]),
        "acmecloud.com"
    );
    assert.equal(
        tavilyProvider.pickOfficialDomainFromCandidates("Manipal Payment", [
            { url: "https://www.mpimanipal.com/", title: "Manipal Payment and Identity Solutions Ltd.", score: 0.85 },
        ]),
        "mpimanipal.com"
    );
    assert.equal(
        tavilyProvider.pickOfficialDomainFromCandidates("HCL Technologies", [
            { url: "https://www.hcltech.com/", title: "HCLTech | Supercharging Progress", score: 0.9 },
        ]),
        "hcltech.com"
    );
});

test("analyzeWithOpenAi retries invalid report shapes and falls back to extracted report", async () => {
    let calls = 0;
    const fakeClient = {
        chat: {
            completions: {
                create: async () => {
                    calls += 1;
                    return {
                        choices: [{ message: { content: calls === 1 ? "[]" : JSON.stringify({ foo: "bar" }) } }],
                    };
                },
            },
        },
    };
    const report = await tavilyResearchService.analyzeWithOpenAi(fakeClient, {
        company: "Acme Robotics",
        domain: "acmerobotics.com",
        evidencePages: [
            {
                url: "https://acmerobotics.com/about",
                title: "Acme Robotics",
                sourceType: "official_about",
                publishedDate: null,
                extractedText: "Acme Robotics manufactures autonomous warehouse fulfillment robots.",
                snippet: "",
                hasExtractedContent: true,
            },
        ],
    });
    assert.equal(calls, 2);
    assert.ok(report.overview.includes("Acme Robotics manufactures autonomous warehouse fulfillment robots."));
    assert.ok(report.missing_information.includes("OpenAI synthesis unavailable"));
});
