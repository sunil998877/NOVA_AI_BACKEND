import { asyncHandler } from "../../utils/asyncHandler.js";
import { isSellbirdWriterEnabled } from "../../services/sellbird/sellbirdBridge.service.js";
import { getOpenAiClient } from "./client.js";

export const generateFollowups = asyncHandler(async (req, res) => {
    const { subject, body } = req.body;
    if (!subject || !body) {
        return res.status(400).json({ error: "subject and body are required" });
    }

    const client = getOpenAiClient();
    if (!client) {
        return res.status(500).json({ error: "OPENAI_API_KEY is not configured" });
    }

    const systemRules = isSellbirdWriterEnabled()
        ? 'You write concise plain-text B2B follow-up emails (30 to 55 words each, lowercase 2 to 5 word subject, no bullets, no exclamation marks, no AI cliches, no "Best regards", one clear question). Write exactly 4 follow-up emails as valid JSON {"followups": [{"subject": "...", "body": "..."}]}. No extra commentary.'
        : 'You are NOVA. Write exactly 4 follow-up emails as JSON {"followups": [{"subject": "...", "body": "..."}]}. No extra commentary.';

    const completion = await client.chat.completions.create({
        model: "gpt-4o-mini",
        response_format: { type: "json_object" },
        messages: [
            {
                role: "system",
                content: systemRules,
            },
            {
                role: "user",
                content: `Original subject: ${subject}\nOriginal body:\n${body}`,
            },
        ],
    });

    const rawContent = String(completion.choices[0]?.message?.content || "[]").trim();
    const raw = rawContent.startsWith("```")
        ? rawContent.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
        : rawContent;
    let data;
    try {
        const parsed = JSON.parse(raw);
        data = Array.isArray(parsed)
            ? parsed
            : (Array.isArray(parsed.followups)
                ? parsed.followups
                : (Object.values(parsed).find(Array.isArray) || []));
        if (!Array.isArray(data) || data.length === 0) throw new Error("Follow-ups must be an array");
    } catch {
        return res.status(502).json({ error: "OpenAI returned invalid follow-up data" });
    }

    return res.status(200).json({ data, error: null });
});
