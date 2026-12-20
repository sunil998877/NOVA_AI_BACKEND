import { query } from "../../config/db.js";
import { ProspectingProfile } from "../../models/prospecting.model.js";
import { autoStartOnboardingProspecting } from "./prospecting.service.js";

function isTestRun() {
    if (String(process.env.AUTO_PROSPECTING_FORCE_IN_TESTS || "").toLowerCase() === "true") {
        return false;
    }
    return process.env.NODE_ENV === "test" || typeof process.env.NODE_TEST_CONTEXT !== "undefined";
}

export function isAutoProspectingEnabled() {
    if (isTestRun()) return false;
    return String(process.env.AUTO_PROSPECTING_ENABLED || "false").toLowerCase() === "true";
}

function getSchedulerConfig() {
    const intervalMinutes = Math.max(5, Math.min(Number(process.env.AUTO_PROSPECTING_INTERVAL_MINUTES || 30), 1440));
    const batchSize = Math.max(1, Math.min(Number(process.env.AUTO_PROSPECTING_BATCH_SIZE || 10), 50));
    const maxBacklog = Math.max(5, Math.min(Number(process.env.AUTO_PROSPECTING_MAX_BACKLOG || 20), 200));
    const maxDailyRuns = Math.max(1, Math.min(Number(process.env.AUTO_PROSPECTING_MAX_DAILY_RUNS || 24), 100));
    return { intervalMinutes, batchSize, maxBacklog, maxDailyRuns };
}

export async function runAutoProspectingTick(deps = {}) {
    if (!isAutoProspectingEnabled() && !deps.force) {
        return { skipped: true, reason: "AUTO_PROSPECTING_DISABLED", results: [] };
    }
    const dbQuery = deps.query || query;
    const startFn = deps.autoStart || autoStartOnboardingProspecting;
    const findProfileFn = deps.findProfile || ((orgId) => ProspectingProfile.findByOrg(orgId));
    const cfg = getSchedulerConfig();

    const orgRows = await dbQuery(
        `SELECT organization_id FROM prospecting_profiles WHERE onboarding_completed = 1`
    ).catch(() => []);

    const results = [];
    for (const row of orgRows) {
        const orgId = Number(row.organization_id || 0);
        if (!orgId) continue;

        const activeRows = await dbQuery(
            `SELECT id FROM prospecting_campaigns
             WHERE organization_id = ? AND status IN ('RUNNING', 'QUEUED')
               AND created_at >= DATE_SUB(NOW(), INTERVAL 15 MINUTE)
             LIMIT 1`,
            [orgId]
        ).catch(() => []);
        if (activeRows.length > 0) {
            results.push({ orgId, action: "skipped", reason: "CAMPAIGN_ALREADY_RUNNING" });
            continue;
        }

        const dailyRows = await dbQuery(
            `SELECT COUNT(*) AS cnt FROM prospecting_campaigns
             WHERE organization_id = ? AND created_at >= CURDATE()`,
            [orgId]
        ).catch(() => [{ cnt: 0 }]);
        if (Number(dailyRows[0]?.cnt || 0) >= cfg.maxDailyRuns) {
            results.push({ orgId, action: "skipped", reason: "DAILY_RUN_CAP_REACHED" });
            continue;
        }

        const backlogRows = await dbQuery(
            `SELECT COUNT(*) AS cnt FROM leads
             WHERE organization_id = ?
               AND source = 'SELLBIRD_PROSPECTING'
               AND do_not_contact = 0
               AND last_contacted_at IS NULL
               AND status IN ('NEW', 'QUEUED')`,
            [orgId]
        ).catch(() => [{ cnt: 0 }]);
        const backlog = Number(backlogRows[0]?.cnt || 0);
        if (backlog >= cfg.maxBacklog) {
            results.push({ orgId, action: "paused", reason: "PROSPECT_BACKLOG_FULL", backlog });
            continue;
        }

        try {
            const profile = await findProfileFn(orgId);
            if (!profile) {
                results.push({ orgId, action: "skipped", reason: "PROFILE_NOT_FOUND" });
                continue;
            }
            const started = await startFn(orgId, null, profile, {
                targetCount: cfg.batchSize,
                auto_import: true,
            });
            results.push({
                orgId,
                action: "started",
                campaignId: started?.campaignId || started?.campaign?.id || null,
                backlog,
            });
        } catch (err) {
            results.push({ orgId, action: "error", error: err.message });
        }
    }

    return { skipped: false, results };
}

class AutoProspectingScheduler {
    constructor() {
        this.timer = null;
        this.startupTimer = null;
        this.inFlight = false;
    }

    start() {
        if (!isAutoProspectingEnabled()) return;
        if (this.timer || this.startupTimer) return;
        const { intervalMinutes } = getSchedulerConfig();
        const intervalMs = intervalMinutes * 60 * 1000;

        const runSafe = async () => {
            if (this.inFlight) return;
            this.inFlight = true;
            try {
                const res = await runAutoProspectingTick();
                for (const item of res.results || []) {
                    if (item.action === "started") {
                        console.log(`[AutoProspecting] org=${item.orgId} started campaign=${item.campaignId} backlog=${item.backlog}`);
                    } else if (item.action === "error") {
                        console.warn(`[AutoProspecting] org=${item.orgId} error=${item.error}`);
                    }
                }
            } catch (err) {
                console.warn(`[AutoProspecting] tick failed: ${err.message}`);
            } finally {
                this.inFlight = false;
            }
        };

        this.startupTimer = setTimeout(() => {
            this.startupTimer = null;
            runSafe();
        }, 15000);
        this.timer = setInterval(runSafe, intervalMs);
        console.log(`[AutoProspecting] 24/7 continuous scheduler active (every ${intervalMinutes}m)`);
    }

    stop() {
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

export const autoProspectingScheduler = new AutoProspectingScheduler();
