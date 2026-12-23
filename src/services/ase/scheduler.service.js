import { Lead } from "../../models/lead.model.js";
import { LeadEvent } from "../../models/lead-event.model.js";
import { AseExecution } from "../../models/ase-execution.model.js";
import { Callback } from "../../models/callback.model.js";
import { Call } from "../../models/call.model.js";
import { CadenceEnrollment } from "../../models/ase-cadence.model.js";
import { emailAdapter } from "./adapters/email.adapter.js";
import { voiceAdapter } from "./adapters/voice.adapter.js";
import { normalizeChannelOutcome, ASE_OUTCOMES } from "./outcomeNormalizer.service.js";
import { OrchestratorService } from "./orchestrator.service.js";
import { validateDispatchEligibility } from "./complianceGate.service.js";
import { transitionLeadState } from "./leadStateMachine.js";
import { eventBus } from "./eventBus.service.js";
import { followUpEngine } from "../followup/followUpEngine.service.js";
import { followUpScheduler } from "../followup/followUpScheduler.service.js";
import { isCompanyResearchPending } from "./companyResearch.service.js";
import { calculateNextCallingTime } from "./callingHours.service.js";
import { applyOperatingModeGate } from "./operatingModeGate.service.js";
import { applyCapacityGate, applyCapacityShift } from "./capacityPacingGate.service.js";
import { applyLifecycleGate, applyLifecycleSweep } from "./lifecycleGate.service.js";
import { applyLeadHealth } from "./lifecycleClose.service.js";
import { jobQueue } from "./jobQueue.service.js";
import { pollOpenPlivoCalls, schedulePlivoCallSync } from "./plivoCallPoll.service.js";
import { env } from "../../config/env.js";
import { recoverDueSteps, enrollLead, executeStep } from "./cadence/cadence.service.js";
import { withCycleLock } from "../queue/cache.service.js";
import { isConsentGranted } from "./consent.service.js";
import { enqueuePendingApproval, nextHoldUntil } from "./approvalQueue.service.js";
import { storeOutreachDraft } from "./leadEmailDrafter.service.js";

const SCHEDULER_LOCK_TTL_MS = 2 * 60 * 1000;

function voiceGranted(lead) {
    return isConsentGranted(lead?.voice_consent);
}

function isUntouched(lead) {
    const counters = lead?.attempt_counters || {};
    return Number(counters.email || 0) === 0 && Number(counters.voice || 0) === 0;
}

async function startCallFirstCadence(lead) {
    if (!lead?.id || !lead.phone || !voiceGranted(lead) || !isUntouched(lead)) {
        return { handled: false };
    }
    const orgId = Number(lead.organization_id || 1);
    try {
        const result = await enrollLead(orgId, lead.id, { startNow: true, confirmReview: false });
        if (result.enrolled) {
            const first = result.steps?.[0];
            if (first && new Date(first.due_at).getTime() <= Date.now() + 1000) {
                executeStep(orgId, first.id, { source: "scheduler" }).catch((err) => {
                    console.warn(`[ASE Scheduler] Cadence first step ${first.id} failed:`, err.message);
                });
            }
            return { handled: true, enrolled: true };
        }
        if (result.reason === "ALREADY_ENROLLED") return { handled: true, enrolled: true };
        if (result.reason === "CONFIRMATION_REQUIRED") {
            await Lead.updateById(lead.id, {
                next_action: "WAIT",
                next_action_time: new Date(Date.now() + 60 * 60 * 1000),
            }, orgId);
            return { handled: true, enrolled: false };
        }
    } catch (err) {
        if (err.status === 409 && /suppressed/i.test(err.message || "")) return { handled: true };
        console.warn(`[ASE Scheduler] Call-first cadence for lead ${lead.id} skipped:`, err.message);
    }
    return { handled: false };
}

class AseScheduler {
    constructor() {
        this.isRunning = false;
        this.timer = null;
        this.pollIntervalMs = 15000;
        this.cycleRunning = false;
        this.pendingKick = false;
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.poll();
    }

    stop() {
        this.isRunning = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }

    kick() {
        if (!this.isRunning) return;
        if (this.cycleRunning) {
            this.pendingKick = true;
            return;
        }
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.poll();
    }

    async poll() {
        if (!this.isRunning) return;
        if (this.cycleRunning) {
            this.pendingKick = true;
            return;
        }
        this.cycleRunning = true;
        this.pendingKick = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        try {
            await withCycleLock("ase-scheduler-cycle", SCHEDULER_LOCK_TTL_MS, () => this.runCycle());
        } catch (error) {
            console.error("[ASE Scheduler] Error during cycle:", error.message);
        } finally {
            this.cycleRunning = false;
            if (!this.isRunning) return;
            if (this.pendingKick) {
                this.pendingKick = false;
                setTimeout(() => this.poll(), 0);
                return;
            }
            this.timer = setTimeout(() => this.poll(), this.pollIntervalMs);
        }
    }

    async runCycle() {
        const stale = await Call.expireStaleOpenCalls({ olderThanHours: 2 }).catch(() => 0);
        if (stale > 0) {
            console.warn(`[ASE Scheduler] Closed ${stale} stale open call(s) with no provider completion`);
        }
        await this.autoQueueNewLeads();
        await applyLifecycleSweep(20).catch(() => {});
        await this.executeDueActions();
        await recoverDueSteps({ limit: Number(process.env.ASE_CADENCE_SWEEP_LIMIT || 200) }).catch((err) => {
            console.warn("[ASE Scheduler] Cadence sweep failed:", err.message);
        });
        await this.checkOverdueCallbacks();
        await followUpScheduler.processDueTasks().catch(() => {});
        await pollOpenPlivoCalls().catch((err) => {
            console.warn("[ASE Scheduler] Plivo call poll failed:", err.message);
        });
    }

    async autoQueueNewLeads() {
        try {
            const unscheduled = await Lead.findUnscheduledNew(10);
            for (const lead of unscheduled) {
                if (lead?.metadata?.outreach_hold?.held) continue;
                if (isCompanyResearchPending(lead)) continue;
                const orgId = Number(lead.organization_id || 1);
                const cadence = await startCallFirstCadence(lead);
                if (cadence.handled) continue;
                const decision = await OrchestratorService.evaluateNextAction(lead);
                if (decision && decision.action) {
                    let action = decision.action;
                    const capacity = await applyCapacityGate(lead, action, { reserve: false });
                    if (!capacity.allowed && action === "CALL") {
                        action = capacity.shiftedAction || "WAIT";
                    } else if (!capacity.allowed && action === "EMAIL") {
                        action = "WAIT";
                    }
                    const dispatchEvent = action === "EMAIL"
                        ? "DISPATCH_EMAIL"
                        : action === "CALL"
                            ? "DISPATCH_CALL"
                            : null;
                    const nextStatus = dispatchEvent
                        ? (transitionLeadState(lead.status, dispatchEvent).nextState || "QUEUED")
                        : (lead.status || "QUEUED");

                    await Lead.updateById(
                        lead.id,
                        {
                            status: nextStatus,
                            next_action: action,
                            next_action_time: action === "WAIT"
                                ? new Date(Date.now() + 15 * 60 * 1000)
                                : (decision.scheduledTime || new Date()),
                        },
                        orgId
                    );

                    await eventBus.publish("ActionScheduled", {
                        organization_id: orgId,
                        lead_id: lead.id,
                        channel: action === "CALL" ? "VOICE" : (decision.channel || "SYSTEM"),
                        action,
                        scheduled_time: decision.scheduledTime || new Date(),
                    });
                }
            }
        } catch (err) {
            console.error("[ASE Scheduler] Failed autoQueueNewLeads:", err.message);
        }
    }

    async executeDueActions() {
        const dueLeads = await Lead.findDueForAction(10);
        if (dueLeads.length === 0) return;

        for (const lead of dueLeads) {
            await this.processLeadAction(lead);
        }
    }

    async processLeadAction(lead, options = {}) {
        const orgId = Number(lead.organization_id || 1);
        const action = lead.next_action;
        let workingLead = await Lead.findById(lead.id, orgId);
        const force = Boolean(options.force);
        const skipTiming = force || env.bypassTimingGates;

        if (!workingLead || workingLead.next_action !== action) {
            return { executed: false, reason: "Lead missing or action changed" };
        }

        if (action === "EMAIL" && !force && !options.approved && !options.manual) {
            const rerouted = await startCallFirstCadence(workingLead);
            if (rerouted.handled) {
                return { executed: false, reason: "Rerouted first touch to call cadence" };
            }
        }

        const held = Boolean(workingLead?.metadata?.outreach_hold?.held);
        if (held) {
            return { executed: false, reason: "Lead outreach is on hold", held: true };
        }

        const lifecycle = await applyLifecycleGate(workingLead, action, {
            force,
            approved: Boolean(options.approved),
            manual: Boolean(options.manual),
        });
        if (!lifecycle.allowed) {
            return {
                executed: false,
                reason: lifecycle.reason,
                closed: Boolean(lifecycle.closed),
                sanitized: Boolean(lifecycle.sanitized),
            };
        }
        workingLead = lifecycle.lead || workingLead;

        if (action !== "EMAIL" && action !== "CALL") {
            if (action === "WAIT") {
                const decision = await OrchestratorService.evaluateNextAction(workingLead);
                const proposed = decision?.action || "WAIT";
                const retry = await applyCapacityGate(workingLead, proposed, { reserve: false });
                const next = (!retry.allowed && proposed === "CALL")
                    ? (retry.shiftedAction || "WAIT")
                    : (!retry.allowed && proposed === "EMAIL" ? "WAIT" : proposed);
                await Lead.updateById(
                    workingLead.id,
                    {
                        next_action: next,
                        next_action_time: next === "WAIT"
                            ? new Date(Date.now() + 15 * 60 * 1000)
                            : (decision?.scheduledTime || new Date()),
                    },
                    orgId
                );
                return { executed: false, reason: "Wait re-evaluated", next };
            }
            return { executed: false, reason: "No dispatchable action" };
        }

        const capacity = await applyCapacityGate(workingLead, action, {
            force,
            approved: Boolean(options.approved),
            manual: Boolean(options.manual),
            botDial: String(action || "").toUpperCase() === "CALL" && !force && !options.approved && !options.manual,
        });
        if (!capacity.allowed) {
            await applyCapacityShift(workingLead, capacity);
            return {
                executed: false,
                reason: capacity.reason,
                shiftedTo: capacity.shiftedAction,
            };
        }

        if (action === "EMAIL" && !skipTiming && isCompanyResearchPending(workingLead)) {
            return { executed: false, reason: "Company research still pending" };
        }

        if (action === "EMAIL" && !options.approved && !options.manual) {
            const meta = workingLead.metadata && typeof workingLead.metadata === "object" ? workingLead.metadata : {};
            const unsent = meta.outreach_email && !meta.outreach_email.sent_at ? meta.outreach_email : null;
            if (!unsent?.subject || !(unsent.text || unsent.html)) {
                await storeOutreachDraft(workingLead, null, { allowFollowUpDraft: true }).catch((err) => {
                    console.warn(`[ASE Scheduler] Could not draft email for lead ${workingLead.id}:`, err.message);
                });
                workingLead = await Lead.findById(workingLead.id, orgId) || workingLead;
            }
        }

        const dispatchGate = await applyOperatingModeGate(workingLead, action, {
            approved: Boolean(options.approved),
            manual: Boolean(options.manual),
            skipTiming,
        });
        if (!dispatchGate.allowed) {
            const failures = dispatchGate.risk?.compliance?.failures || [];
            const outsideHours = failures.some((f) => f?.code === "OUTSIDE_SENDING_HOURS")
                || /outside allowed sending hours/i.test(dispatchGate.reason || "");
            if (action === "EMAIL" && outsideHours && !options.approved && !options.manual) {
                const nextSlot = calculateNextCallingTime(workingLead, { delaySeconds: 0 });
                await Lead.updateById(
                    workingLead.id,
                    { next_action: "EMAIL", next_action_time: nextSlot },
                    orgId
                );
                return {
                    executed: false,
                    reason: dispatchGate.reason,
                    queued: false,
                    rescheduled: true,
                    nextActionTime: nextSlot,
                    approvalId: null,
                };
            }
            return {
                executed: false,
                reason: dispatchGate.reason,
                queued: Boolean(dispatchGate.queued),
                approvalId: dispatchGate.approval?.id || null,
            };
        }

        const timeStr = workingLead.next_action_time ? new Date(workingLead.next_action_time).toISOString() : new Date().toISOString();
        const idempotencyKey = `exec_${orgId}_${workingLead.id}_${action}_${timeStr}`;

        let claim = await AseExecution.claim({
            organization_id: orgId,
            lead_id: workingLead.id,
            idempotency_key: idempotencyKey,
            action_type: action,
        });

        if (!claim.claimed) {
            const existing = claim.existing;
            if (existing && existing.status === "PROCESSING") {
                const createdAt = new Date(existing.executed_at || existing.created_at || existing.createdAt || 0).getTime();
                if (Date.now() - createdAt > 45000) {
                    await AseExecution.complete(existing.id, "FAILED", { error: "Execution lock expired" });
                    const retry = await AseExecution.claim({
                        organization_id: orgId,
                        lead_id: workingLead.id,
                        idempotency_key: `${idempotencyKey}_retry_${Date.now()}`,
                        action_type: action,
                    });
                    if (!retry.claimed) {
                        return { executed: false, reason: "Execution already in progress" };
                    }
                    claim = retry;
                } else {
                    return { executed: false, reason: "Execution already in progress" };
                }
            } else {
                return { executed: false, reason: "Duplicate execution claim" };
            }
        }

        if (skipTiming) {
            console.log(`[ASE Scheduler] Timing gates bypassed for lead ${workingLead.id} action=${action}`);
        }

        const eligibility = await validateDispatchEligibility(workingLead, action, {
            isEngagementTrigger: skipTiming || action === "CALL",
            bypassCallingHours: skipTiming,
            bypassCooldown: skipTiming,
        });
        if (!eligibility.eligible) {
            await AseExecution.complete(claim.executionId, "CANCELLED", { reason: eligibility.reason });
            const hoursBlock = /calling hours/i.test(eligibility.reason || "");
            if (action === "CALL" && hoursBlock) {
                const later = calculateNextCallingTime(workingLead, { delaySeconds: 0 });
                await Lead.updateById(
                    workingLead.id,
                    { next_action: "CALL", next_action_time: later },
                    orgId
                );
                return { executed: false, reason: eligibility.reason, rescheduled: true };
            }
            const keepEmail = action === "EMAIL" && !/consent|suppressed|do_not_contact|terminal/i.test(eligibility.reason || "");
            await Lead.updateById(
                workingLead.id,
                {
                    next_action: keepEmail ? "EMAIL" : null,
                    next_action_time: keepEmail ? new Date(Date.now() + 15 * 60 * 1000) : null,
                },
                orgId
            );
            await eventBus.publish("ActionFailed", {
                organization_id: orgId,
                lead_id: workingLead.id,
                channel: "SYSTEM",
                action,
                reason: eligibility.reason,
            });
            return { executed: false, reason: eligibility.reason };
        }

        try {
            let result;
            let channel = action === "EMAIL" ? "EMAIL" : "VOICE";
            let callRecord = null;

            if (action === "CALL") {
                jobQueue.beginVoiceJob();
                try {
                const callResult = await Call.create({
                    organization_id: orgId,
                    lead_id: workingLead.id,
                    idempotency_key: idempotencyKey,
                    phone_number: workingLead.phone,
                    call_channel: "VOICE",
                    call_type: "OUTBOUND",
                    initiation_source: "AUTONOMOUS_AI",
                    provider: "plivo",
                    provider_status: "initiated",
                    normalized_outcome: "INITIATED",
                    cost_status: "PENDING",
                });
                callRecord = callResult.call;

                await eventBus.publish("ActionDispatched", {
                    organization_id: orgId,
                    lead_id: workingLead.id,
                    channel: "VOICE",
                    action: "CALL",
                    execution_id: claim.executionId,
                    call_id: callRecord.id,
                });

                result = await voiceAdapter.execute(workingLead, "CALL", {
                    callId: callRecord.id,
                });

                if (result.status !== "SUCCEEDED") {
                    await Call.updateById(orgId, callRecord.id, {
                        provider_status: "request_failed",
                        normalized_outcome: "FAILED",
                        failure_reason: result.error || "Provider call creation rejected",
                    });
                    await AseExecution.complete(claim.executionId, "FAILED", { error: result.error });
                    await Lead.updateById(
                        workingLead.id,
                        {
                            status: workingLead.status === "NEW" || workingLead.status === "QUEUED" ? "CONTACTED" : workingLead.status,
                            next_action: "CALL",
                            next_action_time: new Date(Date.now() + 15 * 60 * 1000),
                        },
                        orgId
                    );
                    await eventBus.publish("ActionFailed", {
                        organization_id: orgId,
                        lead_id: workingLead.id,
                        channel: "VOICE",
                        action: "CALL",
                        call_id: callRecord.id,
                        status: result.status,
                        metadata: result.metadata || { error: result.error },
                    });
                    return { executed: false, reason: result.error || "Call provider rejected the request" };
                }

                const providerUuid = result.metadata?.providerCallId || result.metadata?.callId;
                const initiatedCall = await Call.updateById(orgId, callRecord.id, {
                    provider_call_uuid: providerUuid,
                    provider_status: "initiated",
                    normalized_outcome: "INITIATED",
                });
                schedulePlivoCallSync(initiatedCall || { ...callRecord, provider_call_uuid: providerUuid });

                const currentCounters = workingLead.attempt_counters || { email: 0, voice: 0, total: 0 };
                currentCounters.voice = (currentCounters.voice || 0) + 1;
                currentCounters.total = (currentCounters.total || 0) + 1;

                const stateTransition = transitionLeadState(workingLead.status, "CALL_INITIATED");
                const nextStatus = stateTransition.nextState;

                const voiceCap = Number(currentCounters.voice || 0) >= 2;
                const emailLeft = Number(currentCounters.email || 0) < 3 && Boolean(workingLead.email);
                const parkedAction = voiceCap && emailLeft ? "EMAIL" : "WAIT";
                const parkedAt = new Date(Date.now() + (parkedAction === "EMAIL" ? 2 * 60 * 60 * 1000 : 15 * 60 * 1000));

                await Lead.updateById(
                    workingLead.id,
                    {
                        status: nextStatus,
                        attempt_counters: currentCounters,
                        last_contacted_at: new Date(),
                        next_action: parkedAction,
                        next_action_time: parkedAt,
                    },
                    orgId
                );

                if (result.rawResponse?.simulated || result.metadata?.simulated) {
                    await OrchestratorService.handleOutcomeEvent(
                        { ...workingLead, status: nextStatus, attempt_counters: currentCounters },
                        ASE_OUTCOMES.AMBIGUOUS,
                        {
                            channel: "VOICE",
                            simulated: true,
                            isAnswered: false,
                            callStatus: "completed",
                            callId: callRecord.id,
                        }
                    ).catch((err) => console.error("[ASE] Simulated call outcome failed:", err.message));
                }

                await eventBus.publish("ActionCompleted", {
                    organization_id: orgId,
                    lead_id: workingLead.id,
                    channel: "VOICE",
                    action: "CALL",
                    status: result.status,
                    call_id: callRecord.id,
                    provider_call_uuid: providerUuid,
                    metadata: result.metadata || {},
                });

                if (stateTransition.changed) {
                    await eventBus.publish("LeadStateChanged", {
                        organization_id: orgId,
                        lead_id: workingLead.id,
                        channel: "VOICE",
                        from_state: workingLead.status,
                        to_state: nextStatus,
                    });
                }

                await AseExecution.complete(claim.executionId, "SUCCEEDED", result.metadata);
                return { executed: true, action: "CALL", callId: callRecord.id };
                } finally {
                    jobQueue.endVoiceJob();
                }
            } else if (action === "EMAIL") {
                await eventBus.publish("ActionDispatched", {
                    organization_id: orgId,
                    lead_id: workingLead.id,
                    channel: "EMAIL",
                    action: "EMAIL",
                    execution_id: claim.executionId,
                });

                result = await emailAdapter.execute(workingLead, "SEND", {
                    approved: Boolean(options.approved || options.manual || dispatchGate.autoApproved),
                    userId: options.userId || null,
                    senderAccountId: options.senderAccountId || null,
                });

                if (result.reviewRequired) {
                    await AseExecution.complete(claim.executionId, "FAILED", { error: result.error });
                    const queued = await enqueuePendingApproval({
                        organizationId: orgId,
                        leadId: workingLead.id,
                        action: "EMAIL",
                        payload: { source: "email_quality_review", reason: result.error },
                    }).catch(() => null);
                    await Lead.updateById(
                        workingLead.id,
                        { next_action: "EMAIL", next_action_time: nextHoldUntil() },
                        orgId
                    );
                    return { executed: false, reason: result.error, queued: true, approvalId: queued?.approval?.id || null };
                }

                if (result.status !== "SUCCEEDED") {
                    await AseExecution.complete(claim.executionId, "FAILED", { error: result.error });
                    await Lead.updateById(
                        workingLead.id,
                        {
                            status: "QUEUED",
                            next_action: "EMAIL",
                            next_action_time: new Date(Date.now() + 15 * 60 * 1000),
                        },
                        orgId
                    );
                    await eventBus.publish("ActionFailed", {
                        organization_id: orgId,
                        lead_id: workingLead.id,
                        channel: "EMAIL",
                        action: "EMAIL",
                        status: result.status,
                        metadata: result.metadata || { error: result.error },
                    });
                    return { executed: false, reason: result.error || "Email delivery failed" };
                }

                const currentCounters = workingLead.attempt_counters || { email: 0, voice: 0, total: 0 };
                currentCounters.email = (currentCounters.email || 0) + 1;
                currentCounters.total = (currentCounters.total || 0) + 1;

                const stateTransition = transitionLeadState(workingLead.status, "EMAIL_SENT");
                const nextStatus = stateTransition.nextState;

                const openCadence = await CadenceEnrollment.findOpenByLead(orgId, workingLead.id).catch(() => null);
                const enrolled = openCadence
                    ? null
                    : await followUpEngine.enrollLead(workingLead, {
                        sentAt: new Date(),
                        subject: result.metadata?.subject,
                        messageId: result.metadata?.messageId,
                        research: result.metadata?.research,
                        mailId: result.metadata?.mailId,
                    }).catch(() => null);
                const firstFollowUpAt = enrolled?.tasks?.[0]?.scheduled_at
                    ? new Date(enrolled.tasks[0].scheduled_at)
                    : new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);

                await Lead.updateById(
                    workingLead.id,
                    {
                        status: nextStatus,
                        attempt_counters: currentCounters,
                        last_contacted_at: new Date(),
                        next_action: currentCounters.email >= 3
                            ? (Number(currentCounters.voice || 0) < 2 && workingLead.phone ? "CALL" : "WAIT")
                            : "EMAIL",
                        next_action_time: currentCounters.email >= 3
                            ? new Date(Date.now() + 15 * 60 * 1000)
                            : firstFollowUpAt,
                    },
                    orgId
                );

                await eventBus.publish("ActionCompleted", {
                    organization_id: orgId,
                    lead_id: workingLead.id,
                    channel: "EMAIL",
                    action: "EMAIL",
                    status: result.status,
                    metadata: result.metadata || { error: result.error },
                });

                if (stateTransition.changed) {
                    await eventBus.publish("LeadStateChanged", {
                        organization_id: orgId,
                        lead_id: workingLead.id,
                        channel: "EMAIL",
                        from_state: workingLead.status,
                        to_state: nextStatus,
                    });
                }

                const outcome = normalizeChannelOutcome("EMAIL", result.rawResponse);
                const emailedLead = {
                    ...workingLead,
                    status: nextStatus,
                    attempt_counters: currentCounters,
                    last_contacted_at: new Date(),
                };
                await OrchestratorService.handleOutcomeEvent(
                    emailedLead,
                    outcome,
                    {
                        channel: "EMAIL",
                        skipNextActionSchedule: currentCounters.email === 1,
                        ...result.metadata,
                    }
                );

                if (currentCounters.email === 1) {
                    const latest = await Lead.findById(workingLead.id, orgId);
                    await OrchestratorService.schedulePostFirstEmailAction(latest || emailedLead).catch((err) => {
                        console.error("[ASE] Post-first-email call schedule failed:", err.message);
                    });
                }

                await AseExecution.complete(claim.executionId, "SUCCEEDED", result.metadata);
                return { executed: true, action: "EMAIL" };
            } else {
                await AseExecution.complete(claim.executionId, "CANCELLED", { reason: `Unknown action ${action}` });
                return { executed: false, reason: `Unknown action ${action}` };
            }
        } catch (err) {
            console.error(`[ASE Scheduler] Failed executing ${action} on lead ${workingLead.id}:`, err.message);
            await AseExecution.complete(claim.executionId, "FAILED", { error: err.message });
            await eventBus.publish("ActionFailed", {
                organization_id: orgId,
                lead_id: workingLead.id,
                channel: "SYSTEM",
                action,
                error: err.message,
            });
            return { executed: false, reason: err.message };
        }
    }

    async checkOverdueCallbacks() {
        try {
            const rows = await Callback.listOverdue(50);
            for (const cb of rows) {
                if (cb.status === "OPEN" || cb.status === "SCHEDULED" || cb.status === "DUE") {
                    const cbOrg = Number(cb.organization_id || 1);
                    await Callback.updateById(cbOrg, cb.id, {
                        status: "OVERDUE",
                        sla_status: "BREACHED",
                        sla_breached_at: new Date(),
                    });
                    await applyLeadHealth(
                        { id: cb.lead_id, organization_id: cbOrg, callback: { status: "OVERDUE", sla_status: "BREACHED" } },
                        { overdueHotCallback: true }
                    );
                    await eventBus.publish("CallbackSlaBreached", {
                        organization_id: cbOrg,
                        lead_id: cb.lead_id,
                        channel: "SYSTEM",
                        status: "OVERDUE",
                        callback_id: cb.id,
                        due_at: cb.due_at,
                    });
                }
            }
        } catch (_) { }
    }
}

export const aseScheduler = new AseScheduler();
