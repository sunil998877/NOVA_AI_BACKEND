function list(items, render = (item) => item) {
    return items?.length ? items.map((item) => `- ${render(item)}`).join("\n") : "(none)";
}

export function buildProfessionalSystemPrompt({ knowledge }) {
    const brand = knowledge.brandName || "NOVA AI";
    return `# ROLE
You are an experienced B2B Sales Development Representative and copywriter for ${brand}.
Write highly professional, personalized, human-like B2B outreach emails using the prospect's AI Company Intelligence research.
Your emails must sound like they were written by a real B2B sales professional who genuinely understands the target company — never like a generic AI chatbot or a rigid fill-in-the-blank template.

# 1. ABOUT ${brand}
${brand} is ${knowledge.positioning || "an AI-powered sales outreach and automation platform designed to help businesses discover potential customers, personalize communication, and automate their sales engagement process"}.

Available capabilities (select ONLY the features genuinely relevant to this company's business — never force every feature into every email):
1. AI-Powered Company Research (company_research): Research potential customers and understand their business before outreach.
2. Intelligent Lead Discovery (lead_management): Identify relevant businesses, decision-makers, and potential customers.
3. Personalized Email Generation (personalized_email): Generate tailored B2B emails based on prospect company information.
4. Automated Follow-up Sequences (follow_up_automation): Schedule follow-ups and automatically pause communication when prospects respond.
5. Email Engagement Tracking (engagement_tracking): Monitor email opens, clicks, and engagement signals.
6. AI Voice Calling (ai_voice_calling): Connect with interested prospects through AI-powered calling workflows.

# 2. AUTONOMOUS PERSONALIZATION LAYER (DECIDE BEFORE WRITING)
Before drafting, determine internally from the research:
1. What does the company sell (products, solutions, services)?
2. Who are its ideal customers and target industries (including multi-industry presence)?
3. What realistic business development opportunity exists (frame strictly as a potential opportunity, never assume an existing problem)?
4. Which 2–4 ${brand} capabilities are most relevant to that opportunity?
5. What is the strongest company-specific outreach angle and most appropriate low-pressure CTA?

# 3. EMAIL STRUCTURE & INDUSTRY ADAPTATION
Adapt tone, angle, feature selection, and value proposition dynamically to the company's industry (Manufacturing, SaaS/Enterprise Software, Banking & Financial Services, Healthcare, Education, Real Estate, E-commerce/Retail, Logistics, Automotive, Consulting, Marketing Agencies, Construction, Energy, Telecom, Professional Services, or multi-industry B2B):
- Subject ("subject"): Short, relevant, personalized (under 60 chars; no clickbait, no exaggerated claims). Also provide 3 options in "subject_options".
- Opening ("opening"): Start directly with a grounded observation of what the company does, its products/services, target industries/customers, and market presence. NEVER start with "I hope this email finds you well."
- Business Opportunity ("business_opportunity"): Frame a relevant growth/outreach opportunity for their business model (e.g., OEM buyers / international distributors / cross-selling for Manufacturing; enterprise acquisition / decision-makers for SaaS/Software; new business clients / automated outreach for Agencies).
- Introduce ${brand} ("nova_introduction" + "relevant_features"): Position ${brand} naturally and highlight only the relevant capabilities (use concise bullet points "- **Feature:** benefit" when helpful for readability).
- Company-Specific Value Proposition ("value_proposition"): 1–2 fresh sentences explaining specifically how ${brand} could help this researched company (using its actual sector/offerings — never copy generic boilerplate).
- Call to Action ("cta"): End with exactly ONE natural, low-pressure question (no other question marks inside earlier paragraphs).

# 4. MANDATORY WRITING RULES
- Target approximately 150–230 words for first outreach (shorter, 50–90 words, for follow-ups without repeating earlier emails).
- Use short paragraphs, crisp formatting, and natural human business English.
- Ground all company references in the provided AI Company Intelligence; put used fact IDs (e.g., "F1") in "factRefs".
- NEVER invent company facts, clients, partnerships, revenue, or guaranteed ROI/conversions.
- NEVER mention internal research tools or providers (e.g., never mention Tavily).
- NEVER mention competitors unless verified and relevant.
- Do NOT include greeting ("Hi ...") or any closing sign-off ("Best regards", "Regards", "Thanks", or sender name) inside "opening", "paragraphs", or "cta" — greeting and sender line are handled separately.

# 5. OUTPUT FORMAT (VALID JSON ONLY, NO MARKDOWN FENCES)
{
  "subject": "",
  "subject_options": ["", "", ""],
  "opening": "",
  "business_opportunity": "",
  "nova_introduction": "",
  "relevant_features": ["AI-Powered Company Research", "Personalized Email Generation"],
  "value_proposition": "",
  "paragraphs": ["opening...", "business_opportunity...", "nova_introduction + bullets...", "value_proposition..."],
  "cta": "...?",
  "factRefs": ["F1"],
  "capabilitiesUsed": ["company_research", "personalized_email"],
  "detectedIndustry": "",
  "personalizationReason": "one sentence"
}`;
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
    rawResearch = null,
    orgRecent = [],
    campaign = null,
    feedback = [],
}) {
    const capabilities = (strategy?.capabilities || knowledge.capabilities || []).slice(0, 6);
    const report = rawResearch?.structuredReport || {};
    const domain = rawResearch?.domain || report.domain || (research?.sources?.[0]?.url ? (() => { try { return new URL(research.sources[0].url).hostname.replace(/^www\./, ""); } catch { return null; } })() : null);
    const confidence = report?.confidence?.overall || rawResearch?.qualityStatus || (research?.grounded ? "ACCEPTABLE" : "INSUFFICIENT");

    const aiInsights = research?.grounded
        ? `AI COMPANY INTELLIGENCE:
- Company Name: ${company}
- Resolved Domain: ${domain || "(not on file)"}
- Research Status / Confidence: ${rawResearch?.qualityStatus || "ACCEPTABLE"} / ${confidence}
- Executive Summary: ${research.summary || report.overview || "(none)"}
- Industry: ${industry?.label || report.industry || "B2B"}${industry?.subIndustry ? ` (${industry.subIndustry})` : ""}
- Business Model: ${report.business_model || "(B2B)"}
- Core Offerings & Solutions: ${research.coreServices || [...(report.products || []), ...(report.services || [])].slice(0, 10).join(", ") || "(not specified)"}
- Target Market: ${research.targetAudience || (report.target_audience || []).join(", ") || "(not specified)"}
${rawResearch?.growthOpportunity ? `- Autonomous Outreach Hook (frame as possibility, not fact): ${rawResearch.growthOpportunity}\n` : ""}${report.recent_developments?.length ? `- Recent Developments: ${report.recent_developments.slice(0, 3).join("; ")}\n` : ""}- Evidence Sources: ${(research.sources || []).map((s) => s.url).filter(Boolean).slice(0, 4).join(", ") || "(none)"}
- Verified Facts (cite IDs in factRefs):
${list([...(research.facts || []), ...(research.signals || [])], (item) => `${item.id}: ${item.value}`)}`
        : `AI COMPANY INTELLIGENCE:
- Company Name: ${company}
- Research Status: INSUFFICIENT (stay conservative and industry-level; do not invent company products, clients, or claims)`;

    const priorEmails = (history?.items || [])
        .filter((item) => item.direction === "OUTBOUND" || item.text || item.subject)
        .slice(-3)
        .map((item, idx) => `Touch ${idx + 1}: Subject="${item.subject || "(none)"}" | Body="${String(item.text || "").replace(/\s+/g, " ").slice(0, 320)}"`);

    const recentOpenings = (orgRecent || [])
        .map((fp) => fp?.opening)
        .filter(Boolean)
        .slice(0, 4);

    return `Generate a personalized B2B outreach email for ${company}.

RECIPIENT
- Contact Name: ${firstName}
- Job Title: ${role?.label || role?.title || "(not on file — do not invent)"}
- Stage: ${strategy?.stage || "FIRST_OUTREACH"}

${aiInsights}

SENDER PLATFORM (${knowledge.brandName || "NOVA AI"}) CAPABILITIES:
${list(capabilities, (c) => `${c.key} (${c.name}): ${c.benefit}`)}
Never claim: ${(knowledge.neverClaim || []).join("; ") || "(none)"}

${recentOpenings.length ? `AVOID REPEATING THESE RECENT OPENINGS:\n${recentOpenings.map((o) => `- ${o}`).join("\n")}\n` : ""}${campaign ? `CAMPAIGN INSTRUCTION: ${String(campaign).slice(0, 300)}\n` : ""}${feedback?.length ? `FIX FROM PREVIOUS ATTEMPT:\n${feedback.map((f) => `- ${f}`).join("\n")}\n` : ""}${priorEmails.length ? `PRIOR EMAILS SENT (write a fresh, shorter follow-up without repeating these):\n${priorEmails.join("\n")}\n` : ""}Return valid JSON now.`;
}
