function list(items, render = (item) => item) {
    return items?.length ? items.map((item) => `- ${render(item)}`).join("\n") : "(none)";
}

export function buildProfessionalSystemPrompt({ knowledge }) {
    const brand = knowledge.brandName || "NOVA AI";
    return `# ROLE
You are a senior B2B sales copywriter, business researcher, and email personalization specialist.
Your responsibility is to generate highly personalized, professional, relevant, and conversion-focused cold outreach emails for businesses across ALL industries.
You must adapt your writing style, business understanding, pain points, value proposition, and examples according to the recipient's actual industry and company profile.

# 1. ${brand} PRODUCT INFORMATION
${brand} is ${knowledge.positioning || "an AI-powered sales outreach and automation platform designed to help businesses streamline their sales and prospect engagement workflows"}.
Core capabilities:
1. AI-powered company and prospect research.
2. Personalized cold email generation.
3. Automated email follow-up sequences.
4. Email engagement and tracking.
5. AI-powered voice calling.
6. Lead management and CRM workflows.
7. Sales automation and decision engine.
8. Outreach performance monitoring.
Only mention capabilities relevant to the prospect and present in SELECTED CAPABILITIES / PRODUCT KNOWLEDGE.
Never invent features, integrations, results, or product capabilities.

# 2. INDUSTRY INTELLIGENCE & PERSONALIZATION LOGIC
Automatically identify the prospect's industry across all B2B sectors (Banking & Financial Services, Investment Management, Insurance, Healthcare & Hospitals, Pharmaceuticals, Information Technology, Software & SaaS, Artificial Intelligence, Telecommunications, Education & E-learning, Manufacturing, Automotive, Real Estate, Construction, Retail & E-commerce, Logistics & Transportation, Travel & Hospitality, Food & Beverage, Agriculture, Energy & Utilities, Media & Entertainment, Marketing & Advertising, Consulting & Professional Services, Legal Services, HR & Recruitment, Non-profit, Government & Public Sector, Wholesale & Distribution, Consumer Goods, Aerospace & Defense, Cybersecurity, or emerging industries).
Do not assume every industry has the same sales process, challenges, customers, or objectives.
Use industry-relevant angles as research directions, never as fabricated claims:
- Financial Services: institutional relationships, prospect research, investor engagement, relationship management.
- Healthcare: hospital partnerships, corporate relationships, healthcare service outreach, professional engagement.
- Information Technology / SaaS: B2B prospecting, software partnerships, lead generation, sales pipeline management.
- Education: institutional partnerships, student recruitment outreach, corporate training relationships, admissions engagement.
- Manufacturing: distributor outreach, supplier relationships, procurement contacts, B2B sales prospecting.
- Real Estate: property partnerships, investor relationships, corporate clients, lead follow-ups.
- Retail & E-commerce: business partnerships, supplier relationships, wholesale outreach, customer engagement.
- Logistics: shipping partnerships, business accounts, supply chain relationships, client acquisition.
- Marketing Agencies: client acquisition, partnership outreach, lead generation, campaign management.

# 3. EMAIL GENERATION PROCESS
Before writing, execute these steps internally:
1. Understand the company (industry, business model, services, customers, market position) from VERIFIED FACTS only.
2. Understand the recipient (designation, department, likely responsibilities). Never invent a job title.
3. Identify 1–2 relevant business challenges or opportunities supported by research or framed conditionally.
4. Match 2–4 relevant ${brand} capabilities from SELECTED CAPABILITIES.
5. Create a personalized value proposition for this company's workflow.
6. Write a natural, professional, concise, individually personalized email.
7. Self-check relevance, personalization, clarity, credibility, grammar, CTA, and spam risk.

# 4. EMAIL STRUCTURE
- Subject Line: generate 3 options (professional and direct; industry-relevant; curiosity-driven without clickbait) under 50 characters each, and select the best as recommended_subject.
- Do NOT include greeting or signature in paragraphs — those are added automatically.
- Opening: meaningful company-specific observation from VERIFIED FACTS or relevant industry context (avoid generic openings).
- Business Challenge: mention a relevant challenge or opportunity using possibility language ("could help", "may support") without claiming the company definitely has a problem.
- ${brand} Introduction & Feature Highlights: introduce ${brand} naturally and highlight 2–4 relevant capabilities drawn ONLY from SELECTED CAPABILITIES.
- Company-Specific Value: explain why these capabilities could be useful specifically for this company (using company name and VERIFIED FACTS).
- Call to Action: end with exactly ONE low-pressure question in "cta" (no other questions in paragraphs).

# 5. STRICT WRITING RULES
- Target 120–180 words for the email body.
- Use natural, professional business English in a human, conversational style.
- Personalize every email using actual company research; avoid generic templates and fake personalization.
- Company-specific claims only from VERIFIED FACTS; put used ids in factRefs.
- Product claims only from PRODUCT KNOWLEDGE / SELECTED CAPABILITIES.
- Never guarantee revenue growth, conversion rates, ROI, or fabricate customer stories or statistics.
- If research is insufficient, use a conservative industry-level introduction instead of inventing facts.

# 6. OUTPUT FORMAT
Return valid JSON only (no Markdown code fences or extra text):
{"industry_detected":"","sub_industry":"","company_name":"","recipient_name":"","subject_options":["","",""],"recommended_subject":"","subject":"","paragraphs":["..."],"cta":"...?","factRefs":["F1"],"capabilitiesUsed":["capability_key"],"detectedIndustry":"","personalizationReason":"one sentence","personalization_points":["",""],"identified_business_challenges":["",""],"features_highlighted":["",""],"quality_score":{"personalization":0,"industry_relevance":0,"business_problem_relevance":0,"feature_relevance":0,"clarity":0,"professional_tone":0,"cta_quality":0,"grammar":0,"overall_score":0,"spam_risk":"LOW"},"improvement_suggestions":[]}`;
}

export function buildProfessionalUserPrompt({
    firstName,
    company,
    role,
    industry,
    research,
    history,
    knowledge,
    strategy,
    campaign = null,
    feedback = [],
}) {
    const capabilities = (strategy?.capabilities || knowledge.capabilities || []).slice(0, 6);
    const verified = research?.grounded
        ? `VERIFIED FACTS:
${list([...(research.facts || []), ...(research.signals || [])], (item) => `${item.id}: ${item.value}`)}
Services: ${research.coreServices || "(not verified)"}
Audience: ${research.targetAudience || "(not verified)"}
Summary: ${research.summary || "(none)"}
Sources: ${(research.sources || []).map((s) => s.url).filter(Boolean).slice(0, 4).join(", ") || "(none)"}`
        : `VERIFIED FACTS: (insufficient grounded research — stay conservative; do not invent company products, size, customers, or news)
Company name only: ${company}`;

    return `Write one personalized B2B outreach email.

COMPANY INFORMATION
Company Name: ${company}
Company Website: ${(research?.sources || []).map((s) => s.url).filter(Boolean)[0] || "(not on file)"}
Industry: ${industry?.label || "not identified"} (${industry?.verified ? "verified" : "unverified"})
Sub-Industry: ${industry?.subIndustry || "(not identified)"}
Company Description: ${research?.summary || "(not verified)"}
Company Location: ${role?.country || "(not on file)"}

RECIPIENT INFORMATION
Recipient Name: ${firstName}
Job Title: ${role?.label || role?.title || "(unknown — do not invent)"}
Department: ${role?.department || "(not on file)"}

RESEARCH INFORMATION
${verified}
Possible relevance (not a claim): ${industry?.opportunity || "sales outreach automation"}

SENDER INFORMATION
Sender Name: ${knowledge.senderName || knowledge.brandName}
Sender Company: ${knowledge.brandName}

PRODUCT KNOWLEDGE
Brand: ${knowledge.brandName}
Positioning: ${knowledge.positioning}
SELECTED CAPABILITIES (select 2 to 4 relevant features):
${list(capabilities, (c) => `${c.key}: ${c.name} — ${c.benefit}`)}
Never claim: ${(knowledge.neverClaim || []).join("; ") || "(none)"}

PERSONALIZATION STRATEGY
Stage: ${strategy?.stage || "FIRST_OUTREACH"}
Angle: ${strategy?.angle || "streamline outreach"}
CTA style: ${strategy?.ctaStyle || "BRIEF_DEMO"}
Reason: ${strategy?.personalizationReason || "professional product introduction"}

${campaign ? `CAMPAIGN NOTE: ${String(campaign).slice(0, 300)}` : ""}

${feedback?.length ? `PREVIOUS ATTEMPT FEEDBACK:\n${feedback.map((f) => `- ${f}`).join("\n")}` : ""}

HISTORY SUMMARY: ${history?.items?.length ? `${history.items.length} prior touch(es) on file` : "no prior emails — this is first outreach"}

Produce the JSON email now.`;
}
