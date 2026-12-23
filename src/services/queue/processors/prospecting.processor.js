import { executeCampaignPipeline } from "../../prospecting/prospecting.service.js";

export async function processProspectingJob(job) {
    const { organizationId, campaignId, jobId, userId } = job?.data || {};
    if (!organizationId || !campaignId) {
        return { skipped: true, reason: "MISSING_CAMPAIGN_CONTEXT" };
    }
    return executeCampaignPipeline(organizationId, campaignId, jobId || null, userId || null);
}
