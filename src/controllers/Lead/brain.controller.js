import crypto from "crypto";
import { Lead } from "../../models/lead.model.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { aseDecisionEngine } from "../../services/ase/brain/aseDecisionEngine.service.js";
import { modelEvaluationService } from "../../services/ase/brain/modelEvaluation.service.js";
import { getOperatingMode } from "../../services/ase/operatingMode.service.js";
import { getLeadApproval } from "../../services/ase/approvalQueue.service.js";
import { buildNbaCard } from "../../services/ase/nbaCard.service.js";
import { CACHE_KEYS } from "../../services/queue/queue.constants.js";
import { cacheGet, cacheSet } from "../../services/queue/cache.service.js";
export { getOperatingModeStatus, updateOperatingMode } from "../Ase/operating-mode.controller.js";

const DECISION_TTL_SEC = 45;
const DECISION_MEM_TTL_MS = 20_000;
const decisionMemCache = new Map();

function readLeadMeta(lead) {
    if (!lead?.metadata) return {};
    if (typeof lead.metadata === "object") return lead.metadata;
    try {
        return JSON.parse(lead.metadata);
    } catch {
        return {};
    }
}

function decisionVersionHash(lead, { operatingMode = null, pendingApproval = null, scope = "full" } = {}) {
    const meta = readLeadMeta(lead);
    const raw = JSON.stringify([
        scope,
        lead.status,
        lead.priority,
        lead.next_action,
        lead.next_action_time,
        lead.do_not_contact,
        lead.updatedAt || lead.updated_at || null,
        lead.attempt_counters,
        meta.outreach_status || null,
        meta.company_research_status || null,
        meta.email_opens || 0,
        meta.link_clicks || 0,
        operatingMode,
        pendingApproval?.id || null,
        pendingApproval?.status || null,
    ]);
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

async function readDecisionCache(key) {
    const mem = decisionMemCache.get(key);
    if (mem && mem.expiresAt > Date.now()) return mem.value;
    if (mem) decisionMemCache.delete(key);
    const redisHit = await cacheGet(key);
    if (redisHit) {
        if (decisionMemCache.size >= 200) {
            decisionMemCache.delete(decisionMemCache.keys().next().value);
        }
        decisionMemCache.set(key, { value: redisHit, expiresAt: Date.now() + DECISION_MEM_TTL_MS });
    }
    return redisHit || null;
}

async function writeDecisionCache(key, value) {
    if (decisionMemCache.size >= 200) {
        decisionMemCache.delete(decisionMemCache.keys().next().value);
    }
    decisionMemCache.set(key, { value, expiresAt: Date.now() + DECISION_MEM_TTL_MS });
    await cacheSet(key, value, DECISION_TTL_SEC).catch(() => { });
}

export const getLeadDecision = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const lead = await Lead.findById(req.params.id, orgId);

    if (!lead) {
        return res.status(404).json({ error: "Lead not found in your organization" });
    }

    const [operatingMode, pendingApproval] = await Promise.all([
        getOperatingMode(orgId).catch(() => "FULLY_AUTOMATED"),
        getLeadApproval(orgId, lead.id).catch(() => null),
    ]);
    const cacheKey = CACHE_KEYS.DECISION(
        orgId,
        lead.id,
        decisionVersionHash(lead, { operatingMode, pendingApproval, scope: "full" })
    );
    const cached = await readDecisionCache(cacheKey);
    if (cached?.decision) {
        return res.status(200).json({
            success: true,
            leadId: lead.id,
            decision: cached.decision,
            nba: cached.nba ?? null,
            cached: true,
        });
    }

    const decision = await aseDecisionEngine.evaluateLead(lead, { audit: false });
    const nba = await buildNbaCard(lead, decision, { operatingMode, pendingApproval }).catch(() => null);
    await writeDecisionCache(cacheKey, { decision, nba });
    return res.status(200).json({
        success: true,
        leadId: lead.id,
        decision,
        nba,
    });
});

export const getLeadConversionPrediction = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const lead = await Lead.findById(req.params.id, orgId);

    if (!lead) {
        return res.status(404).json({ error: "Lead not found in your organization" });
    }

    const cacheKey = CACHE_KEYS.DECISION(
        orgId,
        lead.id,
        decisionVersionHash(lead, { scope: "conv" })
    );
    const cached = await readDecisionCache(cacheKey);
    if (cached?.conversionPrediction) {
        return res.status(200).json({
            success: true,
            leadId: lead.id,
            conversionPrediction: cached.conversionPrediction,
            cached: true,
        });
    }

    const decision = await aseDecisionEngine.evaluateLead(lead, { audit: false });
    await writeDecisionCache(cacheKey, { conversionPrediction: decision.conversionPrediction });
    return res.status(200).json({
        success: true,
        leadId: lead.id,
        conversionPrediction: decision.conversionPrediction,
    });
});

export const getBrainStatus = asyncHandler(async (req, res) => {
    const status = aseDecisionEngine.getStatus();
    return res.status(200).json({
        success: true,
        status,
    });
});

export const updateBrainMode = asyncHandler(async (req, res) => {
    const { mode } = req.body;
    if (!mode) {
        return res.status(400).json({ error: "Mode parameter is required" });
    }

    try {
        const result = aseDecisionEngine.setMode(mode);
        return res.status(200).json({
            success: true,
            ...result,
        });
    } catch (err) {
        return res.status(400).json({ error: err.message });
    }
});

export const getBrainEvaluation = asyncHandler(async (req, res) => {
    const orgId = Number(req.user?.organization_id || 1);
    const report = await modelEvaluationService.getEvaluationReport(orgId);
    return res.status(200).json({
        success: true,
        report,
    });
});
