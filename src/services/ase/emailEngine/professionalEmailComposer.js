function upperFirst(value) {
    const text = String(value || "").trim();
    if (!text) return text;
    return text.charAt(0).toUpperCase() + text.slice(1);
}

export function composeProfessionalFallbackEmail({ company, knowledge, strategy, research = null }) {
    const brand = knowledge.brandName || "NOVA AI";
    const capabilities = (strategy?.capabilities || knowledge.capabilities || []).slice(0, 6);
    const bullets = capabilities.map((cap) => {
        const name = upperFirst(String(cap.name || "").replace(/^the /i, ""));
        const benefit = String(cap.benefit || "").trim();
        return `**${name}:** ${upperFirst(benefit)}${/[.!?]$/.test(benefit) ? "" : "."}`;
    });

    const factRefs = [];
    let companyBridge = `We believe ${brand} could help ${company} streamline outreach operations, improve engagement, and reduce repetitive manual tasks.`;
    if (research?.grounded && strategy?.researchHook?.value) {
        companyBridge = `Given ${company}'s focus around ${String(strategy.researchHook.value).replace(/\.$/, "")}, ${brand} could support more consistent, personalized outreach without adding headcount.`;
        if (strategy.researchHook.id) factRefs.push(strategy.researchHook.id);
    }

    const paragraphs = [
        "I hope you're doing well.",
        "In today's competitive business environment, managing large-scale outreach, identifying potential customers, and maintaining consistent follow-ups can be challenging.",
        `**${brand}** helps businesses streamline their email marketing and sales outreach through intelligent automation and AI-powered personalization.`,
        `With ${brand}, your team can:`,
        bullets.join("\n"),
        companyBridge,
        "Looking forward to hearing from you.",
    ].filter(Boolean);

    return {
        subject: `Streamlining Outreach at ${company}`.slice(0, 120),
        greeting: null,
        paragraphs,
        cta: "Would you be available for a brief discussion or product demonstration to explore how we could support your business operations?",
        factRefs,
        capabilitiesUsed: capabilities.map((cap) => cap.key),
        personalizationReason: strategy?.personalizationReason || "Professional product introduction with capability overview",
        needsHumanInput: [],
        style: "professional",
    };
}
