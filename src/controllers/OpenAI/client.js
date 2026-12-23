import OpenAI from "openai";
import { env } from "../../config/env.js";
import { createSellbirdOpenAiAdapter, isSellbirdAiEnabled } from "../../services/sellbird/sellbirdBridge.service.js";

let client;
let sellbirdAdapter;

export const getNativeOpenAiClient = () => {
    if (!env.openaiApiKey) return null;
    client ||= new OpenAI({
        apiKey: env.openaiApiKey,
        timeout: env.openaiTimeoutMs,
        maxRetries: 2,
    });
    return client;
};

export const getOpenAiClient = () => {
    const nativeClient = getNativeOpenAiClient();
    if (isSellbirdAiEnabled()) {
        sellbirdAdapter ||= createSellbirdOpenAiAdapter(nativeClient);
        return sellbirdAdapter;
    }
    return nativeClient;
};

export function isReasoningModel(model) {
    return /^gpt-[56]/i.test(String(model || "").trim());
}

export function getModelConfig(role = "main") {
    const cfg = env.openai || {};
    if (role === "scoring") {
        const model = String(process.env.OPENAI_SCORING_MODEL || cfg.scoringModel || "gpt-6-luna").trim();
        return { model, reasoningEffort: "low" };
    }
    if (role === "research") {
        const model = String(process.env.ASE_RESEARCH_MODEL || process.env.OPENAI_MODEL || cfg.researchModel || "gpt-6.2-sol").trim();
        return { model, reasoningEffort: "low" };
    }
    const model = String(process.env.OPENAI_MODEL || process.env.ASE_EMAIL_MODEL || cfg.model || "gpt-6.2-sol").trim();
    return { model, reasoningEffort: "medium" };
}

export function classifyOpenAiError(error) {
    const status = Number(error?.status || 0);
    const code = String(error?.code || error?.error?.code || "").toLowerCase();
    const msg = String(error?.message || "").toLowerCase();
    if (status === 401 || code === "invalid_api_key") return "INVALID_API_KEY";
    if (status === 404 || code === "model_not_found") return "UNSUPPORTED_MODEL";
    if (status === 402 || code === "insufficient_quota" || msg.includes("insufficient_quota")) return "INSUFFICIENT_CREDITS";
    if (status === 429) return "RATE_LIMITED";
    if (msg.includes("timeout") || error?.name === "APIConnectionTimeoutError") return "TIMEOUT";
    if (msg.includes("json")) return "INVALID_JSON";
    if (status >= 500 || msg.includes("network") || msg.includes("econn") || msg.includes("fetch")) return "NETWORK_ERROR";
    return "OPENAI_ERROR";
}

export function buildCompletionParams({
    model,
    role = "main",
    reasoningEffort = null,
    temperature = null,
    maxTokens = null,
    responseFormat = null,
    messages,
}) {
    const resolved = getModelConfig(role);
    const chosenModel = model || resolved.model;
    const reasoning = isReasoningModel(chosenModel);
    const params = {
        model: chosenModel,
        messages,
    };

    if (responseFormat) {
        params.response_format = responseFormat;
    }

    if (reasoning) {
        params.reasoning_effort = reasoningEffort || resolved.reasoningEffort;
        if (maxTokens) {
            params.max_completion_tokens = maxTokens;
        }
    } else {
        if (temperature !== null && temperature !== undefined) {
            params.temperature = temperature;
        }
        if (maxTokens) {
            params.max_tokens = maxTokens;
        }
    }

    return params;
}

export async function createChatCompletion(aiClient, options) {
    const params = buildCompletionParams(options);
    try {
        return await aiClient.chat.completions.create(params);
    } catch (error) {
        const category = classifyOpenAiError(error);
        console.error(`[OpenAI] model=${params.model} category=${category} message=${error?.message || "unknown"}`);
        throw Object.assign(error, { openAiCategory: category, openAiModel: params.model });
    }
}
