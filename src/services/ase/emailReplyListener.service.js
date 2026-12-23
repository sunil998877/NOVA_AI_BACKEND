import dns from "dns";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { query } from "../../config/db.js";
import { env } from "../../config/env.js";
import { Lead } from "../../models/lead.model.js";
import { LeadEvent } from "../../models/lead-event.model.js";
import { FollowUpEnrollment } from "../../models/follow-up-enrollment.model.js";
import { OrchestratorService } from "./orchestrator.service.js";
import { normalizeChannelOutcome, ASE_OUTCOMES } from "./outcomeNormalizer.service.js";
import { classifyInteractionIntent } from "./brain/intentClassification.service.js";
import { getIo } from "../../socket/socketServer.js";
import { followUpEngine } from "../followup/followUpEngine.service.js";
import { haltOutreachForLead, haltOutreachForCompanyDomain } from "./outreachHalt.service.js";
import { withCycleLock } from "../queue/cache.service.js";
import { classifyInboundReply, recordInboundReply } from "./replyApproval.service.js";
import { REPLY_INTENTS, REPLY_ROUTES } from "../../schema/inbound-email.schema.js";
import { resolveAuthOptions } from "../email/smtpConnection.service.js";
import { senderAccountSchema } from "../../schema/sender-account.schema.js";
import { mapRow } from "../../models/mapRow.js";

function extractCleanReply(text) {
    if (!text) return "";
    const lines = text.split("\n");
    const clean = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (/^on\s.+wrote:?$/i.test(trimmed)) break;
        if (/^-{2,}\s*original message\s*-{2,}/i.test(trimmed)) break;
        if (trimmed.startsWith(">")) continue;
        clean.push(line);
    }
    const result = clean.join("\n").trim();
    return result || text.trim();
}

function extractEmailAddress(raw) {
    if (!raw) return "";
    const match = raw.match(/<([^>]+)>/);
    if (match && match[1]) {
        return match[1].toLowerCase().trim();
    }
    return raw.replace(/["']/g, "").toLowerCase().trim();
}

function isPlaceholder(value) {
    if (!value) return true;
    const lower = String(value).toLowerCase().trim();
    return (
        lower.includes("your-email") ||
        lower.includes("yourdomain") ||
        lower.includes("your_mailbox_password") ||
        lower.includes("placeholder") ||
        lower.includes("<redacted>")
    );
}

class EmailReplyListenerService {
    constructor() {
        this.pollIntervalMs = 15000;
        this.timer = null;
        this.isPolling = false;
        this.isRunning = false;
        this.consecutiveFailures = 0;
        this.lastErrorMessage = null;
        this.lastErrorLogTime = 0;
        this.currentClient = null;
        this.processedMessageIds = new Set();
    }

    getConfig() {
        const imapEnv = env.imap || {};
        const host = String(process.env.IMAP_HOST || imapEnv.host || (process.env.SMTP_HOST ? process.env.SMTP_HOST.replace(/^smtp\./i, "imap.") : "imap.hostinger.com")).trim();
        const port = Number(process.env.IMAP_PORT || imapEnv.port || 993);
        const secure = process.env.IMAP_SECURE !== "false" && imapEnv.secure !== false;
        const user = String(process.env.IMAP_USER || imapEnv.user || process.env.SMTP_USER || "").trim();
        const pass = String(process.env.IMAP_PASS || process.env.IMAP_PASSWORD || imapEnv.pass || process.env.SMTP_PASS || "").trim();
        const enabled = process.env.IMAP_ENABLED !== "false" && imapEnv.enabled !== false;
        return { host, port, secure, user, pass, enabled };
    }

    logError(category, message) {
        const now = Date.now();
        if (this.lastErrorMessage === message && now - this.lastErrorLogTime < 60000) {
            return;
        }
        this.lastErrorMessage = message;
        this.lastErrorLogTime = now;
        console.error(`[EmailReplyListener] [${category}] ${message}`);
    }

    logRecovery(host, port) {
        if (this.lastErrorMessage) {
            console.log(`[EmailReplyListener] IMAP connection restored to ${host}:${port}`);
            this.lastErrorMessage = null;
            this.lastErrorLogTime = 0;
        }
    }

    start() {
        if (this.isRunning) return;
        this.isRunning = true;
        this.scheduleNext(false, 1000);
    }

    stop() {
        this.isRunning = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (this.currentClient) {
            try {
                this.currentClient.logout().catch(() => {});
            } catch (_) {
                try {
                    this.currentClient.close();
                } catch (_) {}
            }
            this.currentClient = null;
        }
        this.isPolling = false;
    }

    scheduleNext(isError = false, overrideDelayMs = null) {
        if (!this.isRunning) return;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        let delayMs = this.pollIntervalMs;
        if (overrideDelayMs !== null) {
            delayMs = overrideDelayMs;
        } else if (isError) {
            this.consecutiveFailures++;
            delayMs = Math.min(300000, this.pollIntervalMs * Math.pow(1.5, Math.min(this.consecutiveFailures, 6)));
        } else {
            this.consecutiveFailures = 0;
        }

        this.timer = setTimeout(async () => {
            let hadError = false;
            try {
                const res = await withCycleLock("imap-reply-poll", 5 * 60 * 1000, () => this.pollInbox());
                hadError = !res?.lockHeld && !res?.success;
            } catch {
                hadError = true;
            } finally {
                this.scheduleNext(hadError);
            }
        }, delayMs);
    }

    async buildImapConfigFromAccount(account) {
        if (!account || account.status !== "active") return null;
        const host = String(account.imap_host || (account.host ? String(account.host).replace(/^smtp\./i, "imap.") : "")).trim();
        if (!host) return null;
        const port = Number(account.imap_port || 993);
        const secure = account.imap_secure !== undefined && account.imap_secure !== null ? Boolean(account.imap_secure) : port === 993;
        const authOptions = await resolveAuthOptions(account);
        if (account.auth_type === "oauth2") {
            if (!authOptions?.user || !authOptions?.accessToken) return null;
            return {
                host,
                port,
                secure,
                user: authOptions.user,
                auth: { user: authOptions.user, accessToken: authOptions.accessToken },
                organizationId: Number(account.organization_id || 1),
                senderAccountId: Number(account.id),
                isAccount: true,
            };
        }
        if (!authOptions?.user || !authOptions?.pass) return null;
        return {
            host,
            port,
            secure,
            user: authOptions.user,
            auth: { user: authOptions.user, pass: authOptions.pass },
            organizationId: Number(account.organization_id || 1),
            senderAccountId: Number(account.id),
            isAccount: true,
        };
    }

    async listActiveAccountMailboxes() {
        try {
            const rows = await query(
                `SELECT ${senderAccountSchema.columns} FROM ${senderAccountSchema.table} WHERE status = 'active' AND imap_host IS NOT NULL AND imap_host != ''`
            );
            const configs = [];
            for (const row of rows) {
                const account = mapRow(row);
                const cfg = await this.buildImapConfigFromAccount(account).catch(() => null);
                if (cfg) configs.push(cfg);
            }
            return configs;
        } catch {
            return [];
        }
    }

    async pollInbox() {
        if (this.isPolling || !this.isRunning) return { success: true };
        this.isPolling = true;

        let totalProcessed = 0;
        let globalResult = { success: true, skipped: true };

        try {
            const seenMailboxes = new Set();
            const config = this.getConfig();
            if (config.enabled && !isPlaceholder(config.user) && !isPlaceholder(config.pass)) {
                const key = `${config.host.toLowerCase()}:${config.port}:${config.user.toLowerCase()}`;
                seenMailboxes.add(key);
                globalResult = await this.pollSingleMailbox({
                    ...config,
                    auth: { user: config.user, pass: config.pass },
                    organizationId: Number(process.env.IMAP_ORGANIZATION_ID || env.imap?.organizationId || 0) || null,
                    senderAccountId: null,
                    isAccount: false,
                });
                totalProcessed += Number(globalResult?.processedCount || 0);
            } else if (config.enabled && (isPlaceholder(config.user) || isPlaceholder(config.pass))) {
                this.logError("CONFIG", "IMAP credentials not configured or using placeholders in Backend/.env");
                globalResult = { success: false, reason: "PLACEHOLDER_CREDENTIALS" };
            }

            const accountMailboxes = await this.listActiveAccountMailboxes();
            const groupedMailboxes = new Map();
            for (const mailbox of accountMailboxes) {
                const key = `${mailbox.host.toLowerCase()}:${mailbox.port}:${mailbox.user.toLowerCase()}`;
                if (seenMailboxes.has(key)) continue;
                const existing = groupedMailboxes.get(key);
                if (existing) {
                    if (mailbox.organizationId && !existing.organizationIds.includes(mailbox.organizationId)) {
                        existing.organizationIds.push(mailbox.organizationId);
                    }
                    continue;
                }
                groupedMailboxes.set(key, {
                    ...mailbox,
                    organizationIds: mailbox.organizationId ? [mailbox.organizationId] : [],
                });
            }
            for (const mailbox of groupedMailboxes.values()) {
                if (!this.isRunning) break;
                const key = `${mailbox.host.toLowerCase()}:${mailbox.port}:${mailbox.user.toLowerCase()}`;
                seenMailboxes.add(key);
                const accRes = await this.pollSingleMailbox(mailbox);
                totalProcessed += Number(accRes?.processedCount || 0);
            }

            return {
                success: Boolean(globalResult.success) || accountMailboxes.length > 0,
                processedCount: totalProcessed,
                reason: globalResult.reason,
            };
        } finally {
            this.isPolling = false;
        }
    }

    async pollSingleMailbox(config) {
        let resolvedHost = config.host;
        try {
            await dns.promises.lookup(resolvedHost, { family: 4 });
        } catch (_) {
            let altResolved = false;
            const alternatives = config.isAccount ? [] : ["imap.titan.email", "mail.hostinger.com"];
            for (const alt of alternatives) {
                try {
                    await dns.promises.lookup(alt, { family: 4 });
                    resolvedHost = alt;
                    altResolved = true;
                    break;
                } catch (_) {}
            }
            if (!altResolved) {
                this.logError("DNS", `Cannot resolve IMAP host '${config.host}'. Check internet connection or IMAP_HOST.`);
                return { success: false, reason: "DNS_RESOLUTION_FAILED" };
            }
        }

        const client = new ImapFlow({
            host: resolvedHost,
            port: config.port,
            secure: config.secure,
            auth: config.auth || {
                user: config.user,
                pass: config.pass,
            },
            logger: false,
            emitLogs: false,
            clientInfo: { name: "NovaAI", version: "1.0.0" },
            connectionTimeout: 15000,
            greetingTimeout: 10000,
            socketTimeout: 30000,
            tls: {
                rejectUnauthorized: false,
                servername: config.host,
            },
        });

        this.currentClient = client;
        client.on("error", (err) => {
            this.logError("CONNECTION", err?.message || "IMAP connection error");
        });
        let processedCount = 0;

        try {
            await client.connect();
            this.logRecovery(config.host, config.port);

            const listedBoxes = await client.list().catch(() => []);
            const junkFolders = listedBoxes
                .filter((box) => box?.path && (box.specialUse === "\\Junk" || /(^|[./])(junk|spam)$/i.test(box.path)))
                .map((box) => box.path);
            const foldersToScan = [...new Set(["INBOX", ...junkFolders])];

            for (const folder of foldersToScan) {
                const lock = await client.getMailboxLock(folder);
                try {
                    const searchSeqs = await client.search({ seen: false });
                    let targetSeqs = [];
                    if (Array.isArray(searchSeqs) && searchSeqs.length > 0) {
                        targetSeqs = searchSeqs.slice(-15).reverse();
                    } else if (client.mailbox?.exists > 0) {
                        const total = client.mailbox.exists;
                        const count = Math.min(5, total);
                        for (let i = 0; i < count; i++) {
                            targetSeqs.push(total - i);
                        }
                    }

                    for (const seq of targetSeqs) {
                        try {
                            const msg = await client.fetchOne(seq, { uid: true, envelope: true, source: true });
                            if (!msg) continue;

                            const parsed = await simpleParser(msg.source);
                            const messageId = parsed.messageId || `${msg.uid}_${parsed.date?.getTime() || Date.now()}`;
                            if (this.processedMessageIds.has(messageId)) {
                                continue;
                            }

                            const existingRows = await query(
                                "SELECT id FROM lead_events WHERE event_type = 'EMAIL_REPLY_RECEIVED' AND JSON_UNQUOTE(JSON_EXTRACT(payload, '$.messageId')) = ? LIMIT 1",
                                [messageId]
                            );
                            if (existingRows && existingRows.length > 0) {
                                this.processedMessageIds.add(messageId);
                                continue;
                            }

                            const fromAddress = extractEmailAddress(parsed.from?.value?.[0]?.address || parsed.from?.text || "");
                            const toAddress = extractEmailAddress(parsed.to?.value?.[0]?.address || parsed.to?.text || "");
                            const subject = parsed.subject || "";
                            const fullText = parsed.text || parsed.html || "";
                            const cleanBody = extractCleanReply(fullText);
                            const inReplyTo = parsed.inReplyTo || null;
                            const rawRefs = parsed.references;
                            const references = Array.isArray(rawRefs) ? rawRefs : (typeof rawRefs === "string" ? [rawRefs] : []);

                            const isNovaSent = Boolean(parsed.headers?.has("x-nova-delivery-id") || parsed.headers?.has("x-nova-sender-id"));
                            const isSelfReply = Boolean(inReplyTo || references.length || /^re:/i.test(subject));
                            if (fromAddress && !isNovaSent && (fromAddress !== config.user.toLowerCase() || isSelfReply)) {
                                const result = await this.handleIncomingReply({
                                    from: fromAddress,
                                    to: toAddress,
                                    subject,
                                    body: cleanBody,
                                    rawText: fullText,
                                    messageId,
                                    inReplyTo,
                                    references,
                                    date: parsed.date || new Date(),
                                    organizationId: config.organizationId || null,
                                    organizationIds: Array.isArray(config.organizationIds) ? config.organizationIds : null,
                                    senderAccountId: config.senderAccountId || null,
                                });
                                let processedAmbiguous = false;
                                if (result?.processed) {
                                    processedCount++;
                                    processedAmbiguous = Boolean(result.ambiguous);
                                }
                                if (processedAmbiguous) {
                                    continue;
                                }
                            }

                            this.processedMessageIds.add(messageId);
                            try {
                                await client.messageFlagsAdd({ uid: msg.uid }, ["\\Seen"]);
                            } catch {}
                        } catch (msgErr) {
                            this.logError("MESSAGE", `Error processing message: ${msgErr.message}`);
                        }
                    }
                } finally {
                    lock.release();
                }
            }

            try {
                await client.logout();
            } catch (_) {
                try {
                    client.close();
                } catch (_) {}
            }

            this.currentClient = null;
            return { success: true, processedCount };
        } catch (err) {
            const msg = String(err.message || "");
            if (msg.includes("Command failed") || err.authenticationFailed || err.responseStatus === "NO") {
                this.logError("AUTH", `Authentication failed for user '${config.user}'.`);
            } else if (err.code === "ENOTFOUND" || err.code === "EAI_AGAIN") {
                this.logError("DNS", `Could not resolve '${config.host}': ${err.message}`);
            } else if (err.code === "ETIMEDOUT" || err.code === "ECONNREFUSED") {
                this.logError("NETWORK", `Connection timeout/refused on ${config.host}:${config.port}: ${err.message}`);
            } else {
                this.logError("IMAP", `Connection error on ${config.host}:${config.port}: ${msg}`);
            }

            try {
                client.close();
            } catch (_) {}
            this.currentClient = null;
            return { success: false, error: msg };
        }
    }

    async handleIncomingReply({ from, to = null, subject, body, rawText, messageId, inReplyTo = null, references = [], date = null, organizationId = null, organizationIds = null, senderAccountId = null }) {
        const cleanFrom = extractEmailAddress(from);
        if (!cleanFrom) return null;
        const parsedDate = date ? new Date(date) : null;
        const receivedAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();

        const mailboxOrgId = Number(organizationId || process.env.IMAP_ORGANIZATION_ID || env.imap?.organizationId || 0) || null;
        const candidateOrgIds = Array.isArray(organizationIds) && organizationIds.length
            ? [...new Set(organizationIds.map(Number).filter((id) => Number.isFinite(id) && id > 0))]
            : (mailboxOrgId ? [mailboxOrgId] : [null]);

        const bounceSender = /^(mailer-daemon|postmaster|noreply-dsn|bounces?)@/i.test(cleanFrom);
        const bounceContent = /\b(delivery status notification|undeliverable|address not found|user unknown|mailbox unavailable|550 5\.1\.1|permanently failed)\b/i.test(`${subject || ""}\n${body || ""}`);
        if (bounceSender || bounceContent) {
            const targetEmails = [...new Set(
                String(body || "").match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []
            )].map((e) => e.toLowerCase()).filter((e) => e !== cleanFrom && !/^(mailer-daemon|postmaster)@/i.test(e));

            for (const candOrgId of candidateOrgIds) {
                for (const bouncedEmail of targetEmails) {
                    const bouncedLead = await Lead.findByEmail(bouncedEmail, candOrgId || 1).catch(() => null);
                    if (!bouncedLead) continue;
                    const bOrgId = Number(bouncedLead.organization_id || candOrgId || 1);
                    await haltOutreachForLead(bOrgId, bouncedLead.id, "Email bounced").catch(() => null);
                    await LeadEvent.create({
                        organization_id: bOrgId,
                        lead_id: bouncedLead.id,
                        channel: "EMAIL",
                        event_type: "EMAIL_BOUNCED",
                        status: "BOUNCED",
                        payload: { bouncedEmail, from: cleanFrom, subject, messageId },
                        idempotency_key: `bounced_${bOrgId}_${bouncedLead.id}_${messageId || Date.now()}`,
                    }).catch(() => null);
                    return { processed: true, bounced: true, leadId: bouncedLead.id, bouncedEmail };
                }
            }
        }

        let match = { lead: null, enrollment: null, ambiguous: false };
        let matchedOrgId = mailboxOrgId;
        let fallbackMatch = null;
        let fallbackOrgId = mailboxOrgId;
        for (const candidateOrgId of candidateOrgIds) {
            const candidateMatch = await followUpEngine.matchIncomingReply({
                from: cleanFrom,
                to,
                subject,
                messageId,
                inReplyTo,
                references,
                orgId: candidateOrgId,
            });
            if (candidateMatch.lead && String(candidateMatch.matchedBy || "").startsWith("HEADER_")) {
                match = candidateMatch;
                matchedOrgId = candidateMatch.organization_id || candidateOrgId || mailboxOrgId;
                break;
            }
            if (!fallbackMatch && (candidateMatch.ambiguous || candidateMatch.lead)) {
                fallbackMatch = candidateMatch;
                fallbackOrgId = candidateMatch.organization_id || candidateOrgId || mailboxOrgId;
            }
        }
        if (!match.lead && fallbackMatch) {
            match = fallbackMatch;
            matchedOrgId = fallbackOrgId;
        }

        if (match.ambiguous) {
            const cleanSubj = String(subject || "").replace(/^\s*((re|fw|fwd)\s*:\s*)+/i, "").trim().toLowerCase();
            if (cleanSubj && cleanFrom) {
                const subjRows = await query(
                    `SELECT fe.id AS enrollment_id, fe.lead_id, fe.organization_id
                     FROM follow_up_enrollments fe
                     INNER JOIN leads l ON l.id = fe.lead_id AND l.organization_id = fe.organization_id
                     WHERE LOWER(l.email) = ?
                       AND LOWER(TRIM(COALESCE(fe.initial_subject, ''))) = ?
                     ORDER BY fe.id DESC
                     LIMIT 1`,
                    [cleanFrom, cleanSubj]
                ).catch(() => []);
                if (subjRows && subjRows.length > 0) {
                    const hit = subjRows[0];
                    const resolvedLead = await Lead.findById(hit.lead_id, hit.organization_id).catch(() => null);
                    const resolvedEnr = await FollowUpEnrollment.findById(hit.enrollment_id, hit.organization_id).catch(() => null);
                    if (resolvedLead) {
                        match = {
                            lead: resolvedLead,
                            enrollment: resolvedEnr,
                            organization_id: Number(hit.organization_id),
                            matchedBy: "SUBJECT_DISAMBIGUATED",
                            ambiguous: false,
                        };
                        matchedOrgId = Number(hit.organization_id);
                    }
                }
            }
        }

        if (match.ambiguous) {
            const ambOrg = Number(match.organization_id || matchedOrgId || 0);
            const ambLead = match.candidateIds?.[0];
            if (!ambOrg || !ambLead) return { processed: true, ambiguous: true };
            await LeadEvent.create({
                organization_id: ambOrg,
                lead_id: ambLead,
                channel: "EMAIL",
                event_type: "REPLY_MATCH_AMBIGUOUS",
                status: "REVIEW_REQUIRED",
                payload: {
                    from: cleanFrom,
                    subject,
                    messageId,
                    candidateIds: match.candidateIds,
                    reason: match.reason,
                },
                idempotency_key: `ambiguous_reply_${messageId || Date.now()}`,
            });
            return { processed: true, ambiguous: true };
        }

        let lead = match.lead;
        if (!lead) {
            for (const candidateOrgId of candidateOrgIds) {
                if (!candidateOrgId) continue;
                lead = await Lead.findByEmail(candidateOrgId, cleanFrom);
                if (lead) break;
            }
        }
        if (!lead && !mailboxOrgId && (!Array.isArray(organizationIds) || organizationIds.length === 0)) {
            lead = await Lead.findByEmailAnyOrg(cleanFrom);
        }

        if (!lead) return null;
        const orgId = Number(lead.organization_id || matchedOrgId);
        if (!orgId) return null;
        lead = await Lead.findById(lead.id, orgId) || lead;

        const classification = classifyInteractionIntent(body, { channel: "EMAIL", subject });
        let replyClass = await classifyInboundReply(body, { subject });
        if (classification.intent === "unsubscribe_or_dnc" && replyClass.intent !== REPLY_INTENTS.OPT_OUT) {
            replyClass = { ...replyClass, intent: REPLY_INTENTS.OPT_OUT, route: REPLY_ROUTES.SUPPRESS, outcome: ASE_OUTCOMES.DNC };
        }
        const outcome = replyClass.intent === REPLY_INTENTS.OPT_OUT
            ? ASE_OUTCOMES.DNC
            : (replyClass.outcome || classification.outcome || normalizeChannelOutcome("EMAIL", {
                reply: body,
                transcript: body,
                subject,
            }));

        let enrollment = match.enrollment;
        if (!enrollment) {
            enrollment = await FollowUpEnrollment.findActiveByLeadId(lead.id, orgId);
        }

        const recorded = await recordInboundReply({
            lead,
            orgId,
            message: { messageId, from: cleanFrom, to, subject, body, inReplyTo, references, date: parsedDate },
            classification: replyClass,
            match,
            enrollment,
        });
        if (recorded.duplicate) {
            return { processed: true, duplicate: true, leadId: lead.id, outcome, inboundEmailId: recorded.inbound?.id || null };
        }
        messageId = recorded.messageId;

        let replyResult = null;
        try {
            replyResult = await followUpEngine.handleLeadReply(
                lead,
                {
                    outcome,
                    subject,
                    replyText: body,
                    messageId,
                    inReplyTo,
                    references,
                    date: receivedAt,
                    inboundEmailId: recorded.inbound?.id || null,
                    classification: replyClass,
                    senderAccountId: senderAccountId || null,
                },
                enrollment || null
            );
        } catch (err) {
            this.logError("FOLLOWUP", `Error handling follow-up lead reply: ${err.message}`);
        }

        await OrchestratorService.handleOutcomeEvent(lead, outcome, {
            channel: "EMAIL",
            replyText: body,
            subject,
            from: cleanFrom,
            messageId,
            receivedAt: receivedAt.toISOString(),
            intent: classification,
        });

        if (outcome === ASE_OUTCOMES.DNC) {
            await haltOutreachForLead(orgId, lead.id, "Prospect requested DNC by email reply").catch(() => {});
        }
        if (process.env.ASE_STOP_COMPANY_ON_REPLY !== "false") {
            await haltOutreachForCompanyDomain(orgId, lead.email || cleanFrom, {
                excludeLeadId: lead.id,
                reason: `Colleague ${lead.email || cleanFrom} replied`,
            }).catch(() => null);
        }

        const currentScore = Number(lead.priority || 50);
        const scoreBonus = outcome === ASE_OUTCOMES.INTERESTED ? 35 : (outcome === ASE_OUTCOMES.CALLBACK ? 25 : 10);
        const newScore = Math.min(100, currentScore + scoreBonus);

        await Lead.updateById(
            lead.id,
            {
                priority: newScore,
                last_contacted_at: new Date(),
            },
            orgId
        );

        await LeadEvent.create({
            organization_id: orgId,
            lead_id: lead.id,
            user_id: lead.user_id || null,
            channel: "EMAIL",
            event_type: "EMAIL_REPLY_RECEIVED",
            status: outcome,
            payload: {
                from: cleanFrom,
                to,
                subject,
                replyText: body,
                outcome,
                messageId,
                inReplyTo,
                matchedBy: match.matchedBy || "SENDER_EMAIL",
                receivedAt: receivedAt.toISOString(),
            },
            idempotency_key: `lead_${lead.id}_reply_${messageId || Date.now()}`,
        });

        const io = getIo();
        if (io) {
            io.to(`org:${orgId}`).emit("lead:reply_received", {
                leadId: lead.id,
                email: lead.email,
                name: lead.name,
                replyText: body,
                outcome,
                subject,
                matchedBy: match.matchedBy,
            });
            io.to(`org:${orgId}`).emit("lead:updated", { id: lead.id });
        }

        return {
            processed: true,
            leadId: lead.id,
            outcome,
            intent: replyClass.intent,
            inboundEmailId: recorded.inbound?.id || null,
            draftId: replyResult?.draft?.id || null,
            draftStatus: replyResult?.draft?.status || null,
            matchedBy: match.matchedBy,
        };
    }
}

export const emailReplyListener = new EmailReplyListenerService();
