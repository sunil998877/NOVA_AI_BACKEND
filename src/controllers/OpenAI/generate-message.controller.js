import { Conversation } from "../../models/conversation.model.js";
import { Message } from "../../models/message.model.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { isSellbirdWriterEnabled } from "../../services/sellbird/sellbirdBridge.service.js";
import { getOpenAiClient } from "./client.js";

export const generateMessage = asyncHandler(async (req, res) => {
    const { prompt, conversationId } = req.body;
    if (!prompt) {
        return res.status(400).json({ error: "prompt is required" });
    }

    let conversation = null;
    if (conversationId) {
        try {
            conversation = await Conversation.findOwned(conversationId, req.user.id);
        } catch (_) { }
    }

    const client = getOpenAiClient();
    if (!client) {
        return res.status(500).json({ error: "OPENAI_API_KEY is not configured" });
    }

    const rawOrg = String(req.user.organization || "").trim();
    const cleanOrg = rawOrg.toLowerCase() === "independent" ? "" : rawOrg;

    const formatInstructions = isSellbirdWriterEnabled()
        ? 'If you generate an email draft, keep it concise (35–60 words), plain text (no bullets, no exclamation marks, no AI cliches like "hope this finds you well"), start with "Hello {{recipientName}}," and conclude with "{{senderName}}" (never include "Best regards"). NEVER place recipientName, full_name, or any recipient variable in the closing signature.'
        : 'If you generate an email draft, start with the greeting "Hello {{recipientName}}," and conclude with the closing signature "{{senderName}}" (never include "Best regards"). NEVER place recipientName, full_name, or any recipient variable in the closing signature.';

    const systemMessage = {
        role: "system",
        content: `You are NOVA, an expert email marketing copywriter. ${formatInstructions}`,
    };

    let aiMessages = [systemMessage];
    if (req.body.context && conversation) {
        const history = await Message.findByConversation(conversation.id);
        const tail = history
            .slice(-30)
            .filter((item) => item.role === "user" || item.role === "assistant");
        aiMessages = aiMessages.concat(
            tail.map((item) => ({ role: item.role, content: item.content }))
        );
    }
    aiMessages.push({ role: "user", content: prompt });

    const completion = await client.chat.completions.create({
        model: "gpt-4o-mini",
        messages: aiMessages,
    });

    const data = completion.choices[0]?.message?.content || "No response received.";

    if (conversation) {
        try {
            await Message.create({
                conversation_id: conversation.id,
                user_id: req.user.id,
                role: "user",
                content: prompt,
            });

            await Message.create({
                conversation_id: conversation.id,
                user_id: req.user.id,
                role: "assistant",
                content: data,
            });
        } catch (_) { }
    }

    return res.status(200).json({
        data,
        threadId: conversation?.thread_id || null,
        error: null,
    });
});
